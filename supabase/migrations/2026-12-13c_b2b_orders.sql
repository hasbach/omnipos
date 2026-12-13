-- 006. One online order per buyer/seller transaction. No inventory or ledger posting here.
create table if not exists public.b2b_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(global_id),
  buyer_id uuid not null references public.tenants(global_id),
  relationship_id uuid not null references public.b2b_relationships(id),
  store_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revision integer not null default 1,
  state text not null check(state in ('submitted','confirmed','backordered','shipped',
    'rejected','cancelled','partial_cancel','expired')),
  terms jsonb not null,
  lines jsonb not null check(jsonb_typeof(lines)='array' and jsonb_array_length(lines) between 1 and 100),
  total_usd numeric not null check(total_usd>0),
  check(tenant_id<>buyer_id)
);
create index if not exists b2b_orders_relation on public.b2b_orders(relationship_id,created_at desc,id);
create table if not exists public.b2b_order_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(global_id),
  order_id uuid not null references public.b2b_orders(id),
  revision integer not null,
  action text not null,
  state text not null,
  happened_at timestamptz not null default now(),
  actor text not null check(actor in ('buyer','seller','system')),
  reason text,
  note text,
  quantities jsonb not null,
  remainder jsonb not null default '{}',
  request_id uuid,
  fingerprint text,
  unique(order_id,revision),
  unique(tenant_id,request_id)
);
alter table public.b2b_orders enable row level security;
alter table public.b2b_order_events enable row level security;
revoke all on public.b2b_orders,public.b2b_order_events from public,anon,authenticated;

-- Rebuild the complete quote in one query, including only orderable units. Never trust
-- the caller's store, tier, titles, prices, units, conversion factors or totals.
create or replace function public._b2b_quote(r public.b2b_relationships, requested jsonb, submitting boolean)
returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare
  shop public.stores%rowtype;
  entries jsonb;
  hours int;
  total numeric;
  n int;
  changed boolean;
begin
  if r.state<>'active' or not r.catalog_shared or auth.uid() is distinct from r.buyer_id
    then return jsonb_build_object('error','unavailable'); end if;
  if jsonb_typeof(requested) is distinct from 'object' then return jsonb_build_object('error','invalid'); end if;
  select count(*) into n from jsonb_each(requested);
  if n not between 1 and 100 or exists (
    select 1 from jsonb_each(requested) j
    where j.key !~ '^[a-f0-9]{32}$' or coalesce(j.value->>'qty','') !~ '^[1-9][0-9]{0,5}$'
  ) then return jsonb_build_object('error','invalid'); end if;
  select s.* into shop from public.stores s join public.tenants t on t.global_id=s.tenant_id
    where s.global_id=r.catalog_store and s.tenant_id=r.tenant_id and s.deleted_at is null
      and ((s.mode='wholesale' and s.status in ('draft','active')) or (s.mode='hybrid' and s.status='active'))
      and t.deleted_at is null and (t.online_license_type='lifetime' or t.online_license_expiry>now());
  if not found or (select count(distinct t.global_id) from public.tenants t
    join public.settings s on t.global_id=s.tenant_id and s.deleted_at is null
      and s.key='commerce_enabled' and s.value='1'
    where t.global_id in (r.tenant_id,r.buyer_id) and t.deleted_at is null)<>2 then
    return jsonb_build_object('error','unavailable');
  end if;
  hours := least(72,greatest(1,coalesce((public._store_public_settings(shop.settings)->>'order_expiry_hours')::int,24)));
  with matched as (
    select f.*, (j.value->>'qty')::int as qty, j.value->'price' as expected,
      coalesce((r.catalog_prices->>f.offer)::numeric,f.tier_price) as usd
    from public._b2b_offers(shop,r.price_level) f join jsonb_each(requested) j on f.offer=j.key
    where f.availability<>'out_of_stock'
  )
  select jsonb_agg(jsonb_build_object('offer',offer,'listing',listing,'title',title,'category',category,
      'unit',unit_name,'key',unit_key,'factor',factor,'base',base_unit,'minimum',minimum,
      'stock',availability,'price',usd,'ordered',qty,'confirmed',0,'shipped',0,'cancelled',0,'received',0)
      order by lower(title),offer), sum(round(usd*qty,4)),bool_or(expected is distinct from to_jsonb(usd))
    into entries,total,changed from matched where usd>0;
  if entries is null or jsonb_array_length(entries)<>n or (submitting and changed) then
    return jsonb_build_object('error','requote'); end if;
  if submitting and (total<=0 or total<coalesce(r.minimum_usd,0) or exists (
      select 1 from jsonb_to_recordset(entries) x(listing uuid,ordered int,factor numeric,minimum numeric)
        group by listing having sum(ordered*factor)<max(minimum)
    )) then return jsonb_build_object('error','below_minimum'); end if;
  return jsonb_build_object('lines',entries,'total',total,'hours',hours);
end $$;
revoke all on function public._b2b_quote(public.b2b_relationships,jsonb,boolean) from public,anon,authenticated;

-- The order row holds cumulative quantities. Each ship event is one immutable dispatch
-- with its own id and incremental quantities for the future receiving workflow.
create or replace function public.b2b_trade(cmd text,payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  me uuid := auth.uid();
  r public.b2b_relationships%rowtype;
  o public.b2b_orders%rowtype;
  prior public.b2b_order_events%rowtype;
  seller boolean;
  req uuid;
  sig text;
  why text := nullif(btrim(payload->>'reason'),'');
  memo text := nullif(btrim(payload->>'note'),'');
  requested jsonb := payload->'lines';
  snapshot jsonb;
  history jsonb;
  rows_json jsonb;
  line jsonb;
  updated jsonb := '[]';
  delta jsonb := '{}';
  remainder_map jsonb := '{}';
  item jsonb;
  qty int;
  available int;
  open_qty int := 0;
  processed int := 0;
  dispatched int := 0;
  cancelled int := 0;
  page_no int := coalesce((payload->>'page')::int,0);
begin
  if me is null or cmd is null or cmd not in ('list','detail','submit','repeat','confirm','reject','ship','cancel')
     or page_no not between 0 and 100000 or length(memo)>500 or
     why not in ('short_stock','partial','reduced','damaged','cancelled','substituted','backordered','other')
     or (why='other' and memo is null) then return jsonb_build_object('error','invalid'); end if;
  -- Serialize against revocation, price edits, concurrent register actions and retries.
  select * into r from public.b2b_relationships
    where id=(payload->>'id')::uuid and me in (tenant_id,buyer_id) for update;
  if not found then
    raise log 'B2B order access denied for %',me;
    return jsonb_build_object('error','unavailable');
  end if;
  seller := me=r.tenant_id;
  if cmd not in ('list','detail','repeat') then
    req := (payload->>'request')::uuid;
    if req is null then return jsonb_build_object('error','invalid'); end if;
    sig := md5(cmd||payload::text);
    select * into prior from public.b2b_order_events where tenant_id=me and request_id=req;
    if found then
      if prior.fingerprint<>sig then return jsonb_build_object('error','stale'); end if;
      return jsonb_build_object('order',prior.order_id,'state',prior.state,'revision',prior.revision,'replayed',true);
    end if;
  end if;

  -- Materialize expiration on next access. The deadline itself is fixed at submission.
  with expired as (
    update public.b2b_orders set state='expired',revision=revision+1
      where relationship_id=r.id and tenant_id=r.tenant_id and buyer_id=r.buyer_id
        and state='submitted' and expires_at<=clock_timestamp()
      returning *
  ) insert into public.b2b_order_events(tenant_id,order_id,revision,action,state,actor,quantities,happened_at)
    select tenant_id,id,revision,'expire',state,'system','{}',expires_at from expired;

  if cmd='list' then
    select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc,x.id),'[]'::jsonb) into rows_json
      from (select id,created_at,expires_at,state,revision,total_usd from public.b2b_orders
        where relationship_id=r.id and tenant_id=r.tenant_id and buyer_id=r.buyer_id
        order by created_at desc,id limit 11 offset page_no*10) x;
    return jsonb_build_object('orders',rows_json-10,'more',jsonb_array_length(rows_json)>10);
  end if;
  if cmd<>'submit' then
    select * into o from public.b2b_orders where id=(payload->>'order')::uuid and relationship_id=r.id
      and tenant_id=r.tenant_id and buyer_id=r.buyer_id for update;
    if not found then return jsonb_build_object('error','unavailable'); end if;
    if cmd='detail' then
      select jsonb_agg(jsonb_build_object('id',id,'action',action,'actor',actor,'date',happened_at,
        'reason',reason,'note',note,'quantities',quantities,'remainder',remainder,'state',state) order by revision)
        into history from public.b2b_order_events where order_id=o.id;
      return jsonb_build_object('id',o.id,'state',o.state,'revision',o.revision,'lines',o.lines,
        'created_at',o.created_at,'expires_at',o.expires_at,'terms',o.terms,'total_usd',o.total_usd,'history',history);
    end if;
  end if;

  if cmd in ('submit','repeat') then
    if seller then return jsonb_build_object('error','unavailable'); end if;
    if r.revision is distinct from (payload->>'revision')::int then return jsonb_build_object('error','stale'); end if;
    if cmd='repeat' then
      select jsonb_object_agg(e->>'offer',jsonb_build_object('qty',e->'ordered')) into requested
        from jsonb_array_elements(o.lines) e;
      return public._b2b_quote(r,requested,false);
    end if;
    snapshot := public._b2b_quote(r,requested,true);
    if snapshot ? 'error' then return snapshot; end if;
    insert into public.b2b_orders(tenant_id,buyer_id,relationship_id,store_id,expires_at,state,terms,lines,total_usd)
      values(r.tenant_id,r.buyer_id,r.id,r.catalog_store,now()+make_interval(hours=>(snapshot->>'hours')::int),
        'submitted',jsonb_build_object('level',r.price_level,'days',r.days,'credit',r.credit_usd,'minimum',r.minimum_usd),
        snapshot->'lines',(snapshot->>'total')::numeric) returning * into o;
    select jsonb_object_agg(e->>'offer',e->'ordered') into delta from jsonb_array_elements(o.lines) e;
  else
    if o.revision is distinct from (payload->>'revision')::int or o.state not in ('submitted','confirmed','backordered')
      then return jsonb_build_object('error','stale'); end if;
    if (not seller and (cmd<>'cancel' or o.state<>'submitted'))
      or (seller and cmd='cancel' and o.state='submitted')
      or (cmd in ('confirm','reject') and o.state<>'submitted')
      or (cmd='ship' and o.state='submitted')
      or (r.state<>'active' and cmd in ('confirm','ship'))
      then return jsonb_build_object('error','unavailable'); end if;
    if cmd in ('confirm','ship') and (jsonb_typeof(requested) is distinct from 'object'
      or (select count(*) from jsonb_each(requested))<>jsonb_array_length(o.lines))
      then return jsonb_build_object('error','invalid'); end if;
    if cmd in ('cancel','reject') and why is null then return jsonb_build_object('error','reason_required'); end if;
    for line in select value from jsonb_array_elements(o.lines) loop
      available := case when o.state='submitted' then (line->>'ordered')::int
        else (line->>'confirmed')::int-(line->>'shipped')::int-(line->>'cancelled')::int end;
      item := requested->(line->>'offer');
      if cmd in ('confirm','ship') then
        if coalesce(item->>'qty','') !~ '^[0-9]{1,6}$' then return jsonb_build_object('error','invalid'); end if;
        qty := (item->>'qty')::int;
        if qty>available then return jsonb_build_object('error','excess'); end if;
        if qty<available and why is null then return jsonb_build_object('error','reason_required'); end if;
        processed := processed+qty;
        if cmd='confirm' then
          line := line || jsonb_build_object('confirmed',qty);
        else
          line := line || jsonb_build_object('shipped',(line->>'shipped')::int+qty);
          if qty<available then
            remainder_map := remainder_map || jsonb_build_object(line->>'offer',item->>'rest');
            if item->>'rest'='cancel' then
              line := line || jsonb_build_object('cancelled',(line->>'cancelled')::int+available-qty);
            elsif item->>'rest'='backorder' then open_qty := open_qty+available-qty;
            else return jsonb_build_object('error','invalid'); end if;
          end if;
        end if;
      else
        qty := available;
        if cmd='cancel' then
          line := line || jsonb_build_object('cancelled',(line->>'cancelled')::int+available);
        end if;
      end if;
      delta := delta || jsonb_build_object(line->>'offer',qty);
      dispatched := dispatched+(line->>'shipped')::int;
      cancelled := cancelled+(line->>'cancelled')::int;
      updated := updated || jsonb_build_array(line);
    end loop;
    if cmd in ('confirm','ship') and processed=0 then return jsonb_build_object('error','empty_action'); end if;
    update public.b2b_orders set lines=updated,revision=revision+1,state=case
      when cmd='reject' then 'rejected'
      when cmd='cancel' and dispatched=0 then 'cancelled'
      when cmd='confirm' then 'confirmed'
      when open_qty>0 then 'backordered'
      when cancelled>0 then 'partial_cancel'
      else 'shipped' end
      where id=o.id returning * into o;
  end if;
  insert into public.b2b_order_events(tenant_id,order_id,revision,action,state,actor,reason,note,quantities,remainder,request_id,fingerprint)
    values(me,o.id,o.revision,cmd,o.state,case when seller then 'seller' else 'buyer' end,why,memo,delta,remainder_map,req,sig);
  return jsonb_build_object('order',o.id,'state',o.state,'revision',o.revision);
exception when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
  return jsonb_build_object('error','invalid');
  when unique_violation then return jsonb_build_object('error','stale');
end $$;
revoke all on function public.b2b_trade(text,jsonb) from public,anon;
grant execute on function public.b2b_trade(text,jsonb) to authenticated;

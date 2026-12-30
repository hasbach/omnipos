-- OmniPOS 1.18 - Online monitor for staff: PIN sign-in after the business sign-in, the whole catalogue,
-- and sales with units, split payment and the signed-in user. Idempotent, additive.
--
-- How it is enforced (not just hidden in the page)
--  * The browser is signed in with the BUSINESS account, so plain row level security would let any staff
--    member read every table. The monitor therefore starts with monitor_context(), which marks that browser's
--    auth session. A RESTRICTIVE policy then closes every tenant table to marked sessions, and only the
--    monitor_* functions below answer them. Registers (and older monitor builds) are never marked.
--  * monitor_login() checks the PIN here, locks a user after 5 wrong PINs, and returns a random token. Only
--    its hash is stored. Every monitor_* function takes the token and checks the user, that the user is still
--    active, and the role's permission as configured in Settings > Roles.
--  * Before this migration is applied, the new monitor falls back to the previous behaviour.

create table if not exists public.monitor_devices(
  auth_session uuid primary key,
  tenant_id uuid not null references public.tenants(global_id) on delete cascade,
  created_at timestamptz not null default now()
);
create table if not exists public.monitor_sessions(
  token_hash text primary key,
  tenant_id uuid not null references public.tenants(global_id) on delete cascade,
  user_id uuid not null references public.users(global_id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists idx_monitor_sessions_user on public.monitor_sessions(tenant_id,user_id);
create table if not exists public.monitor_pin_failures(
  user_id uuid primary key references public.users(global_id) on delete cascade,
  failures int not null default 0,
  locked_until timestamptz
);
-- A sale made on the monitor lowers the stock on ONE register (which then syncs the product as usual).
-- Lowering it only in the cloud was lost whenever a register pushed the same product afterwards.
create table if not exists public.monitor_stock_moves(
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(global_id) on delete cascade,
  product_id uuid not null references public.products(global_id) on delete cascade,
  transaction_id uuid not null,
  quantity numeric not null,
  created_at timestamptz not null default now(),
  register text,
  claimed_at timestamptz,
  applied_at timestamptz
);
create index if not exists idx_monitor_stock_moves_open on public.monitor_stock_moves(tenant_id) where applied_at is null;
create table if not exists public.monitor_registers(
  tenant_id uuid not null references public.tenants(global_id) on delete cascade,
  register text not null,
  can_read boolean not null default false,
  seen_at timestamptz not null default now(),
  primary key(tenant_id,register)
);
do $$ declare t text; begin
  foreach t in array array['monitor_devices','monitor_sessions','monitor_pin_failures','monitor_stock_moves','monitor_registers'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
  end loop;
end $$;

create or replace function public._monitor_closed() returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from public.monitor_devices d
    where d.auth_session=nullif(auth.jwt()->>'session_id','')::uuid)
$$;
revoke all on function public._monitor_closed() from public,anon;
grant execute on function public._monitor_closed() to authenticated;

-- Close every tenant table to marked browsers. (select ...) makes Postgres run the check once per query.
do $$ declare t text; begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and c.relrowsecurity
      and (c.relname in ('tenants','product_barcodes','transaction_items','payments')
        or exists(select from pg_attribute a where a.attrelid=c.oid and a.attname='tenant_id' and not a.attisdropped))
  loop
    execute format('drop policy if exists monitor_staff_closed on public.%I',t);
    execute format('create policy monitor_staff_closed on public.%I as restrictive for all to authenticated
      using (not (select public._monitor_closed())) with check (not (select public._monitor_closed()))',t);
  end loop;
end $$;

-- Newest value of a setting: registers replace settings rows, so the cloud can hold older copies of a key.
create or replace function public._monitor_setting(p_tenant uuid,p_key text) returns text
language sql stable security definer set search_path='' as $$
  select s.value from public.settings s where s.tenant_id=p_tenant and s.key=p_key and s.deleted_at is null
  order by s.updated_at desc nulls last,s.created_at desc nulls last,s.synced_at desc nulls last limit 1
$$;

-- Mirrors server/permissions.ts permissionsForRole for the permissions the monitor uses.
create or replace function public._monitor_permissions(p_tenant uuid,p_role text) returns text[]
language plpgsql stable security definer set search_path='' as $$
declare
  every text[]:=array['live_monitor.view','cash_flow.view','purchases.view','purchases.edit','purchases.scan','parties.view','reports.view'];
  defaults text[]:=case p_role
    when 'manager' then array['cash_flow.view','purchases.view','purchases.edit','purchases.scan','parties.view','reports.view']
    when 'accountant' then array['live_monitor.view','cash_flow.view','purchases.view','parties.view','reports.view']
    when 'staff' then array['parties.view','purchases.scan']
    when 'cashier' then array['purchases.scan']
    else '{}'::text[] end;
  stored jsonb;
  version int:=0;
  granted text[];
begin
  if p_role='admin' then return every; end if;
  begin
    stored:=public._monitor_setting(p_tenant,'role_permissions')::jsonb;
    version:=coalesce(public._monitor_setting(p_tenant,'role_permissions_version'),'0')::int;
  exception when others then stored:=null; end;
  if jsonb_typeof(stored->p_role) is distinct from 'array' then return defaults; end if;
  select coalesce(array_agg(x),'{}') into granted from jsonb_array_elements_text(stored->p_role) x where x=any(every);
  -- purchases.scan arrived with version 6; a map saved by an older register gets the role's default once.
  if version<6 and 'purchases.scan'=any(defaults) and not 'purchases.scan'=any(granted) then
    granted:=granted||'purchases.scan'::text;
  end if;
  return granted;
end $$;

create or replace function public._monitor_actor(p_token text,p_need text default null,
  out tenant uuid,out usr uuid,out user_name text,out role text,out permissions text[])
language plpgsql stable security definer set search_path='' as $$
begin
  select u.tenant_id,u.global_id,u.name,u.role into tenant,usr,user_name,role
  from public.monitor_sessions s join public.users u on u.global_id=s.user_id and u.tenant_id=s.tenant_id
  where s.token_hash=encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex')
    and s.tenant_id=auth.uid() and s.expires_at>now()
    and u.deleted_at is null and coalesce(u.active,1)<>0;
  if usr is null then raise exception 'monitor_signin'; end if;
  permissions:=public._monitor_permissions(tenant,role);
  if p_need is not null and not p_need=any(permissions) then raise exception 'monitor_denied'; end if;
end $$;

-- First call of the page: who the business is and which users can sign in. Never PINs.
create or replace function public.monitor_context() returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  t public.tenants;
  sid uuid:=nullif(auth.jwt()->>'session_id','')::uuid;
  shop jsonb;
begin
  select * into t from public.tenants x where x.global_id=auth.uid() and x.deleted_at is null;
  if t.global_id is null then return '{"error":"tenant"}'; end if;
  shop:=jsonb_build_object('global_id',t.global_id,'name',t.name,'email',t.email,
    'online_license_type',t.online_license_type,'online_license_expiry',t.online_license_expiry,
    'current_version',t.current_version,'synced_at',t.synced_at);
  if lower(t.email)='hasbach' then return jsonb_build_object('staff',false,'tenant',shop); end if;
  if sid is not null then
    insert into public.monitor_devices(auth_session,tenant_id) values(sid,t.global_id) on conflict do nothing;
  end if;
  return jsonb_build_object('staff',true,'tenant',shop,'users',coalesce((
    select jsonb_agg(jsonb_build_object('id',u.global_id,'name',u.name,'role',u.role) order by u.role<>'admin',u.name)
    from public.users u where u.tenant_id=t.global_id and u.deleted_at is null and coalesce(u.active,1)<>0),'[]'));
end $$;

create or replace function public.monitor_login(p_user uuid,p_pin text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  u public.users;
  f public.monitor_pin_failures;
  token text;
  until_time timestamptz;
begin
  select * into u from public.users x where x.global_id=p_user and x.tenant_id=auth.uid() and x.deleted_at is null;
  if u.global_id is null then return '{"error":"user"}'; end if;
  if coalesce(u.active,1)=0 then return '{"error":"disabled"}'; end if;
  insert into public.monitor_pin_failures(user_id) values(u.global_id) on conflict do nothing;
  select * into f from public.monitor_pin_failures x where x.user_id=u.global_id for update;
  if f.locked_until>now() then return jsonb_build_object('error','locked','until',f.locked_until); end if;
  if coalesce(u.pin,'')='' or u.pin is distinct from p_pin then
    f.failures:=f.failures+1;
    -- 5 wrong PINs lock the user for 5 minutes; each further wrong PIN doubles it, up to a day.
    if f.failures>=5 then until_time:=now()+least(interval '5 minutes'*power(2,f.failures-5),interval '1 day'); end if;
    update public.monitor_pin_failures set failures=f.failures,locked_until=until_time where user_id=u.global_id;
    if until_time is not null then return jsonb_build_object('error','locked','until',until_time); end if;
    return jsonb_build_object('error','pin','left',5-f.failures);
  end if;
  update public.monitor_pin_failures set failures=0,locked_until=null where user_id=u.global_id;
  delete from public.monitor_sessions where tenant_id=u.tenant_id and expires_at<now();
  token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  insert into public.monitor_sessions values(encode(sha256(convert_to(token,'UTF8')),'hex'),u.tenant_id,u.global_id,now(),now()+interval '12 hours');
  return jsonb_build_object('token',token,'user',jsonb_build_object('id',u.global_id,'name',u.name,'role',u.role),
    'permissions',to_jsonb(public._monitor_permissions(u.tenant_id,u.role)));
end $$;

create or replace function public.monitor_logout(p_token text) returns void
language sql security definer set search_path='' as $$
  delete from public.monitor_sessions where tenant_id=auth.uid() and token_hash=encode(sha256(convert_to(coalesce(p_token,''),'UTF8')),'hex')
$$;

-- What a signed-in user's screens need besides products. Also used to resume after a page reload.
create or replace function public.monitor_setup(p_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; scan boolean; begin
  select * into a from public._monitor_actor(p_token);
  scan:='purchases.scan'=any(a.permissions);
  return jsonb_build_object(
    'user',jsonb_build_object('id',a.usr,'name',a.user_name,'role',a.role),'permissions',to_jsonb(a.permissions),
    'customers',coalesce((select jsonb_agg(jsonb_build_object('id',s.global_id,'name',s.name,'phone',s.phone,'price_level',s.price_level,
        'local_rate',s.local_rate,'discount_percent',s.discount_percent) order by s.name<>'Walk-in Customer',s.name)
      from public.stakeholders s where s.tenant_id=a.tenant and s.type='customer' and s.deleted_at is null),'[]'),
    'suppliers',case when scan then coalesce((select jsonb_agg(jsonb_build_object('id',s.global_id,'name',s.name) order by s.name)
      from public.stakeholders s where s.tenant_id=a.tenant and s.type='supplier' and s.deleted_at is null),'[]') else '[]' end,
    'currencies',coalesce((select jsonb_agg(jsonb_build_object('code',c.code,'symbol',c.symbol,'rate',c.rate) order by c.is_default desc nulls last,c.local_id)
      from public.currencies c where c.tenant_id=a.tenant and c.deleted_at is null and c.rate>0),'[]'),
    'price_levels',coalesce(public._monitor_setting(a.tenant,'enable_price_levels'),'1')<>'0',
    'default_price_level',public._monitor_setting(a.tenant,'default_price_level'));
end $$;

-- A free line of a sale (price 0): the promotion that gave it. Registers and the monitor both write it.
alter table public.transaction_items add column if not exists promo_buy numeric;
alter table public.transaction_items add column if not exists promo_free numeric;

-- Promotions that run on sales made by the business itself, by product. They come with 2026-12-30c; without it, none.
create or replace function public._monitor_promos(p_tenant uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$ begin
  if to_regprocedure('public._promo_for(uuid,uuid,text,text)') is null then return '{}'; end if;
  return coalesce((select jsonb_object_agg(x.product_id,x.list) from (select m.product_id,jsonb_agg(jsonb_build_object(
      'unit_scope',m.unit_scope,'uom_id',m.uom_id,'buy',m.buy_qty,'free',m.free_qty,'starts_at',m.starts_at,'ends_at',m.ends_at) order by m.global_id) list
    from public.product_promotions m where m.tenant_id=p_tenant and m.deleted_at is null and m.active=1 and m.at_register=1
      and (m.ends_at is null or m.ends_at>now()) group by m.product_id) x),'{}');
end $$;

-- The catalogue in pages (keyset on the product id), so a shop with thousands of items gets all of them.
-- The page answers one JSON value: the API's 1000-row cap does not apply.
create or replace function public.monitor_catalog(p_token text,p_after uuid default null,p_limit int default 1000) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; n int:=least(greatest(coalesce(p_limit,1000),1),2000); page jsonb; promos jsonb; begin
  select * into a from public._monitor_actor(p_token);
  promos:=public._monitor_promos(a.tenant);
  with p as (select x.* from public.products x where x.tenant_id=a.tenant and x.deleted_at is null and coalesce(x.active,1)<>0
      and (p_after is null or x.global_id>p_after) order by x.global_id limit n)
  select coalesce(jsonb_agg(jsonb_build_object('id',p.global_id,'name',p.name,'barcode',p.barcode,'category',p.category,
    'unit',coalesce(nullif(trim(p.unit),''),'pcs'),'price',coalesce(p.price,0),'price_wholesale',p.price_wholesale,
    'price_super_wholesale',p.price_super_wholesale,'package_price',p.package_price,'units_per_package',p.units_per_package,
    'promos',coalesce(promos->(p.global_id::text),'[]'),'is_bundle',coalesce(p.is_bundle,0),'track',coalesce(p.track_inventory,1),
    'stock',case when coalesce(p.is_bundle,0)=1 then null else coalesce(p.stock,0)-coalesce((select sum(m.quantity)
      from public.monitor_stock_moves m where m.product_id=p.global_id and m.tenant_id=a.tenant and m.applied_at is null),0) end,
    'barcodes',coalesce((select jsonb_agg(b.barcode) from public.product_barcodes b
      where b.product_id=p.global_id and b.deleted_at is null),'[]'),
    'units',coalesce((select jsonb_agg(jsonb_build_object('id',u.global_id,'name',u.name,'factor',u.factor,'barcode',u.barcode,
        'price',u.price,'price_wholesale',u.price_wholesale,'price_super_wholesale',u.price_super_wholesale) order by u.sort_order,u.factor)
      from public.product_units u where u.product_id=p.global_id and u.tenant_id=a.tenant and u.deleted_at is null),'[]')
    ) order by p.global_id),'[]') into page from p;
  return jsonb_build_object('rows',page,
    'next',case when jsonb_array_length(page)=n then page->(n-1)->>'id' end);
end $$;

-- Prices: mirror of server/pricing.ts (tierUnitPrice, uomUnitPrice, saleLineUnitPrice).
create or replace function public._monitor_unit_price(p public.products,u public.product_units,p_level text) returns numeric
language sql immutable set search_path='' as $$
  select case
    when p_level='super_wholesale' then coalesce(case when u.price_super_wholesale>0 then u.price_super_wholesale end,
      case when p.price_super_wholesale>0 then p.price_super_wholesale*u.factor end,
      case when u.price_wholesale>0 then u.price_wholesale end,case when p.price_wholesale>0 then p.price_wholesale*u.factor end,u.price)
    when p_level='wholesale' then coalesce(case when u.price_wholesale>0 then u.price_wholesale end,
      case when p.price_wholesale>0 then p.price_wholesale*u.factor end,u.price)
    else u.price end
$$;
create or replace function public._monitor_base_total(p public.products,p_level text,p_quantity numeric) returns numeric
language plpgsql stable set search_path='' as $$
declare flat numeric; remaining numeric:=p_quantity; total numeric:=0; n numeric; u record; packs boolean:=false; begin
  if p_level='super_wholesale' then flat:=coalesce(case when p.price_super_wholesale>0 then p.price_super_wholesale end,case when p.price_wholesale>0 then p.price_wholesale end);
  elsif p_level='wholesale' then flat:=case when p.price_wholesale>0 then p.price_wholesale end; end if;
  if flat is not null then return flat*p_quantity; end if;
  for u in select x.factor,x.price from public.product_units x where x.product_id=p.global_id and x.tenant_id=p.tenant_id
    and x.deleted_at is null and x.factor>1 and x.factor=trunc(x.factor) and x.price>0 order by x.factor desc
  loop
    packs:=true; n:=floor(remaining/u.factor); total:=total+n*u.price; remaining:=remaining-n*u.factor;
  end loop;
  if not packs and p.package_price>0 and p.units_per_package>1 then
    n:=floor(remaining/p.units_per_package); total:=n*p.package_price; remaining:=remaining-n*p.units_per_package;
  end if;
  return total+remaining*coalesce(p.price,0);
end $$;

-- p_sale: {key, customer, items:[{product,unit,quantity,free}], payments:[{method,currency,amount}], total}
-- Prices, costs, rates, the discount and the user are all decided here. `total` is only compared: a price that
-- changed since the page loaded answers {error:'price', total} instead of charging something else. `free` = free items
-- of a promotion the page showed; more than the promotion gives answers {error:'promo', line}.
create or replace function public.monitor_sale(p_token text,p_sale jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
#variable_conflict use_column
declare
  a record;
  sale_key text:=p_sale->>'key';
  customer public.stakeholders;
  level text:='retail';
  item jsonb; prod public.products; unit public.product_units; comp record;
  qty numeric; pieces numeric; amount numeric; per_piece numeric; subtotal numeric:=0; total numeric;
  lines jsonb:='[]'; moves jsonb:='{}'; bundle_no int:=0; n int:=0;
  weight numeric; weights numeric; cost numeric;
  pay jsonb; method text; code text; rate numeric; value numeric; paid numeric:=0; credit numeric:=0; pays jsonb:='[]';
  local_code text; local_rate numeric; discount numeric:=0;
  gift numeric; deal_buy numeric; deal_free numeric;
  id uuid; seq int; prior record; available numeric; k text; direct boolean;
begin
  select * into a from public._monitor_actor(p_token);
  if sale_key is null or length(sale_key) not between 8 and 80 then return '{"error":"invalid"}'; end if;
  -- One sale at a time per business: the retry check, stock check and invoice number stay consistent.
  perform pg_advisory_xact_lock(hashtextextended('monitor_sale'||a.tenant::text,0));
  select t.global_id,t.total_amount,t.terminal_sequence into prior from public.transactions t
    where t.tenant_id=a.tenant and t.idempotency_key=sale_key;
  if found then return jsonb_build_object('id',prior.global_id,'total',prior.total_amount,'number',prior.terminal_sequence,'replayed',true); end if;
  if jsonb_typeof(p_sale->'items') is distinct from 'array' or jsonb_array_length(p_sale->'items') not between 1 and 300
    or jsonb_typeof(p_sale->'payments') is distinct from 'array' or jsonb_array_length(p_sale->'payments') not between 1 and 20
  then return '{"error":"invalid"}'; end if;

  if p_sale->>'customer' is null then
    select * into customer from public.stakeholders s where s.tenant_id=a.tenant and s.type='customer' and s.deleted_at is null
      and s.name='Walk-in Customer' order by s.created_at limit 1;
  else
    select * into customer from public.stakeholders s where s.global_id=(p_sale->>'customer')::uuid and s.tenant_id=a.tenant
      and s.type='customer' and s.deleted_at is null;
    if customer.global_id is null then return '{"error":"customer"}'; end if;
  end if;
  if coalesce(public._monitor_setting(a.tenant,'enable_price_levels'),'1')<>'0' then
    level:=coalesce(customer.price_level,public._monitor_setting(a.tenant,'default_price_level'),'retail');
    if level not in ('retail','wholesale','super_wholesale') then level:='retail'; end if;
  end if;

  for item in select x from jsonb_array_elements(p_sale->'items') x loop
    n:=n+1;
    qty:=(item->>'quantity')::numeric;
    if qty is null or qty<=0 or qty>1000000 then return jsonb_build_object('error','quantity','line',n); end if;
    select * into prod from public.products p where p.global_id=(item->>'product')::uuid and p.tenant_id=a.tenant
      and p.deleted_at is null and coalesce(p.active,1)<>0;
    if prod.global_id is null then return jsonb_build_object('error','product','line',n); end if;
    unit:=null;
    if item->>'unit' is not null then
      select * into unit from public.product_units u where u.global_id=(item->>'unit')::uuid and u.product_id=prod.global_id
        and u.tenant_id=a.tenant and u.deleted_at is null;
      if unit.global_id is null or coalesce(prod.is_bundle,0)=1 then return jsonb_build_object('error','unit','line',n); end if;
      amount:=public._monitor_unit_price(prod,unit,level)*qty; pieces:=qty*unit.factor;
    else
      amount:=public._monitor_base_total(prod,level,qty); pieces:=qty;
    end if;
    per_piece:=amount/pieces;
    if prod.min_price>0 and per_piece<prod.min_price and public._monitor_setting(a.tenant,'enforce_min_price')='1' then
      return jsonb_build_object('error','min_price','line',n); end if;
    subtotal:=subtotal+amount;

    if coalesce(prod.is_bundle,0)=1 then
      -- A bundle is stored as its components (server/bundles.ts): the price is shared by list value.
      bundle_no:=bundle_no+1;
      select sum(greatest(coalesce(c.price,0),0)*b.quantity),sum(b.quantity),sum(coalesce(c.cost,0)*b.quantity) into weights,weight,cost
        from public.product_bundle_items b join public.products c on c.global_id=b.component_id and c.tenant_id=a.tenant and c.deleted_at is null
        where b.bundle_id=prod.global_id and b.tenant_id=a.tenant and b.deleted_at is null;
      if weight is null then return jsonb_build_object('error','product','line',n); end if;
      if cost>0 and per_piece<cost-1e-9 and public._monitor_setting(a.tenant,'allow_below_cost')='0' then
        return jsonb_build_object('error','below_cost','line',n); end if;
      for comp in select c.*,b.quantity bq from public.product_bundle_items b join public.products c on c.global_id=b.component_id
          and c.tenant_id=a.tenant and c.deleted_at is null
        where b.bundle_id=prod.global_id and b.tenant_id=a.tenant and b.deleted_at is null order by b.sort_order
      loop
        lines:=lines||jsonb_build_object('product',comp.global_id,'quantity',comp.bq*qty,
          'price',per_piece*(case when weights>0 then greatest(coalesce(comp.price,0),0)*comp.bq/weights else comp.bq/weight end)/comp.bq,
          'cost',comp.cost,'bundle',prod.global_id,'bundle_name',prod.name,'bundle_qty',qty,'bundle_line',bundle_no);
        if coalesce(comp.track_inventory,1)<>0 then
          moves:=jsonb_set(moves,array[comp.global_id::text],to_jsonb(coalesce((moves->>comp.global_id::text)::numeric,0)+comp.bq*qty)); end if;
      end loop;
    else
      if prod.cost>0 and per_piece<prod.cost-1e-9 and public._monitor_setting(a.tenant,'allow_below_cost')='0' then
        return jsonb_build_object('error','below_cost','line',n); end if;
      lines:=lines||jsonb_build_object('product',prod.global_id,'quantity',pieces,'price',per_piece,'cost',prod.cost,
        'uom',unit.global_id,'uom_name',unit.name,'uom_factor',unit.factor,'uom_qty',case when unit.global_id is not null then qty end);
      if coalesce(prod.track_inventory,1)<>0 then
        moves:=jsonb_set(moves,array[prod.global_id::text],to_jsonb(coalesce((moves->>prod.global_id::text)::numeric,0)+pieces)); end if;
    end if;
    -- Free items of a promotion: their own line at price 0, with their cost and their stock.
    gift:=coalesce((item->>'free')::numeric,0);
    if gift<>0 then
      deal_buy:=null;
      if coalesce(prod.is_bundle,0)=0 and to_regprocedure('public._promo_for(uuid,uuid,text,text)') is not null then
        select m.buy,m.free into deal_buy,deal_free from public._promo_for(a.tenant,prod.global_id,coalesce(unit.global_id::text,'base'),'register') m;
      end if;
      if deal_buy is null or gift<0 or gift<>trunc(gift) or gift>public._promo_free(qty,deal_buy,deal_free) then
        return jsonb_build_object('error','promo','line',n); end if;
      lines:=lines||jsonb_build_object('product',prod.global_id,'quantity',gift*coalesce(unit.factor,1),'price',0,'cost',prod.cost,
        'uom',unit.global_id,'uom_name',unit.name,'uom_factor',unit.factor,'uom_qty',case when unit.global_id is not null then gift end,
        'promo_buy',deal_buy,'promo_free',deal_free);
      if coalesce(prod.track_inventory,1)<>0 then
        moves:=jsonb_set(moves,array[prod.global_id::text],to_jsonb((moves->>prod.global_id::text)::numeric+gift*coalesce(unit.factor,1))); end if;
    end if;
  end loop;

  if public._monitor_setting(a.tenant,'allow_negative_stock')='0' then
    for k in select jsonb_object_keys(moves) loop
      select p.stock-coalesce((select sum(m.quantity) from public.monitor_stock_moves m where m.product_id=p.global_id and m.applied_at is null),0),p.name
        into available,code from public.products p where p.global_id=k::uuid;
      if coalesce(available,0)<(moves->>k)::numeric-1e-9 then
        return jsonb_build_object('error','stock','name',code,'available',coalesce(available,0)); end if;
    end loop;
  end if;

  -- The customer's own standing discount, as the register applies it.
  if customer.name is distinct from 'Walk-in Customer' and customer.discount_percent>0 and customer.discount_percent<=100 then
    discount:=customer.discount_percent; end if;
  total:=round(subtotal*(1-discount/100),6);
  if abs(total-coalesce((p_sale->>'total')::numeric,-1))>0.01 then return jsonb_build_object('error','price','total',total); end if;

  -- The customer's own rate, else the business rate, for the local currency.
  select c.code,coalesce(case when customer.local_rate>0 then customer.local_rate end,c.rate) into local_code,local_rate
    from public.currencies c where c.tenant_id=a.tenant and c.deleted_at is null and upper(c.code)<>'USD' and c.rate>0
    order by c.is_default desc nulls last,c.local_id limit 1;
  for pay in select x from jsonb_array_elements(p_sale->'payments') x loop
    method:=pay->>'method'; code:=upper(coalesce(pay->>'currency','USD')); value:=(pay->>'amount')::numeric;
    if method not in ('cash','card','credit') or value is null or value<=0 then return '{"error":"payment"}'; end if;
    if code='USD' then rate:=1;
    elsif code=upper(local_code) then rate:=local_rate;
    else select c.rate into rate from public.currencies c where c.tenant_id=a.tenant and upper(c.code)=code and c.deleted_at is null and c.rate>0 limit 1; end if;
    if rate is null then return '{"error":"payment"}'; end if;
    if method='credit' then credit:=credit+value/rate; else paid:=paid+value/rate; end if;
    pays:=pays||jsonb_build_object('method',method,'currency',code,'rate',rate,'amount',value);
  end loop;
  if abs(paid+credit-total)>0.0101 then return jsonb_build_object('error','unpaid','total',total); end if;
  if credit>0.01 then
    if customer.global_id is null or customer.name='Walk-in Customer' then return '{"error":"credit_customer"}'; end if;
    if customer.credit_limit>0 and public._monitor_setting(a.tenant,'enforce_credit_limit')='1'
      and coalesce(customer.balance,0)-credit< -customer.credit_limit then return jsonb_build_object('error','credit_limit','limit',customer.credit_limit); end if;
  end if;

  select coalesce(max(t.terminal_sequence),0)+1 into seq from public.transactions t where t.tenant_id=a.tenant and t.terminal_id='MONITOR';
  insert into public.transactions(tenant_id,stakeholder_id,user_id,type,total_amount,currency,exchange_rate,discount_type,discount_value,
      status,terminal_id,terminal_sequence,price_level,local_rate,local_currency,idempotency_key)
    values(a.tenant,customer.global_id,a.usr,'sale',total,'USD',1,case when discount>0 then 'percentage' end,case when discount>0 then discount end,
      'completed','MONITOR',seq,level,local_rate,local_code,sale_key)
    returning global_id into id;
  for item in select x from jsonb_array_elements(lines) x loop
    insert into public.transaction_items(transaction_id,product_id,quantity,unit_price,unit_cost,uom_id,uom_name,uom_factor,uom_qty,
        bundle_id,bundle_name,bundle_qty,bundle_line,promo_buy,promo_free)
      values(id,(item->>'product')::uuid,(item->>'quantity')::numeric,(item->>'price')::numeric,(item->>'cost')::numeric,
        (item->>'uom')::uuid,item->>'uom_name',(item->>'uom_factor')::numeric,(item->>'uom_qty')::numeric,
        (item->>'bundle')::uuid,item->>'bundle_name',(item->>'bundle_qty')::numeric,(item->>'bundle_line')::int,
        (item->>'promo_buy')::numeric,(item->>'promo_free')::numeric);
  end loop;
  for pay in select x from jsonb_array_elements(pays) x loop
    insert into public.payments(transaction_id,amount,method,currency,exchange_rate)
      values(id,(pay->>'amount')::numeric,pay->>'method',pay->>'currency',(pay->>'rate')::numeric);
  end loop;
  -- A 1.18 register seen in the last 30 days takes the stock change itself; older ones need it done here.
  direct:=not exists(select from public.monitor_registers r where r.tenant_id=a.tenant and r.seen_at>now()-interval '30 days');
  for k in select jsonb_object_keys(moves) loop
    insert into public.monitor_stock_moves(tenant_id,product_id,transaction_id,quantity,applied_at)
      values(a.tenant,k::uuid,id,(moves->>k)::numeric,case when direct then now() end);
    if direct then update public.products p set stock=coalesce(p.stock,0)-(moves->>k)::numeric,updated_at=now() where p.global_id=k::uuid; end if;
  end loop;
  -- Registers derive the balance from the invoices; this keeps the cloud copy right until one syncs.
  if credit>0.01 then update public.stakeholders s set balance=coalesce(s.balance,0)-credit,updated_at=now() where s.global_id=customer.global_id; end if;
  return jsonb_build_object('id',id,'total',total,'number',seq,'change_stock',direct);
end $$;

-- Live figures. The browser gives its own day boundaries. Money figures need the same three permissions as
-- the desktop Live Monitor.
create or replace function public.monitor_live(p_token text,p_from timestamptz,p_to timestamptz) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; figures boolean; snap jsonb; day jsonb; begin
  select * into a from public._monitor_actor(p_token,'live_monitor.view');
  figures:='cash_flow.view'=any(a.permissions) and 'purchases.view'=any(a.permissions);
  if figures then
    select jsonb_build_object('summary',m.summary,'updated_at',m.updated_at) into snap from public.monitor_snapshot m where m.tenant_id=a.tenant;
    if snap is null and p_to-p_from<=interval '25 hours' then
      select jsonb_build_object(
        'rows',coalesce((select jsonb_agg(jsonb_build_object('type',t.type,'total_amount',t.total_amount,'user_id',t.user_id,'user_name',u.name,
            'cash',coalesce(p.cash,0),'paid',coalesce(p.paid,0)))
          from public.transactions t left join public.users u on u.global_id=t.user_id and u.tenant_id=a.tenant
          left join lateral (select sum(x.amount/coalesce(nullif(x.exchange_rate,0),1)) filter(where x.method='cash') cash,
              sum(x.amount/coalesce(nullif(x.exchange_rate,0),1)) filter(where x.method<>'credit') paid
            from public.payments x where x.transaction_id=t.global_id and x.deleted_at is null) p on true
          where t.tenant_id=a.tenant and t.deleted_at is null and coalesce(t.status,'') not in ('void','cancelled','canceled')
            and t.created_at>=p_from at time zone 'utc' and t.created_at<p_to at time zone 'utc'),'[]'),
        'flows',coalesce((select jsonb_agg(jsonb_build_object('type',c.type,'amount',c.amount/coalesce(nullif(c.exchange_rate,0),1)))
          from public.cash_flow c where c.tenant_id=a.tenant and c.deleted_at is null
            and c.created_at>=p_from at time zone 'utc' and c.created_at<p_to at time zone 'utc'),'[]')) into day;
    end if;
  end if;
  return jsonb_build_object('figures',figures,'snapshot',snap,'day',day,
    'register',(select jsonb_build_object('synced_at',t.synced_at,'current_version',t.current_version) from public.tenants t where t.global_id=a.tenant),
    'feed',coalesce((select jsonb_agg(x) from (select t.global_id,t.local_id,t.type,t.total_amount,t.currency,t.created_at,u.name user_name,s.name stakeholder_name
      from public.transactions t left join public.users u on u.global_id=t.user_id and u.tenant_id=a.tenant
      left join public.stakeholders s on s.global_id=t.stakeholder_id and s.tenant_id=a.tenant
      where t.tenant_id=a.tenant and t.deleted_at is null order by t.created_at desc limit 50) x),'[]'));
end $$;

do $$ declare f text; begin
  foreach f in array array['_monitor_promos(uuid)','_monitor_setting(uuid,text)','_monitor_permissions(uuid,text)','_monitor_actor(text,text)',
    '_monitor_unit_price(public.products,public.product_units,text)','_monitor_base_total(public.products,text,numeric)'] loop
    execute 'revoke all on function public.'||f||' from public,anon,authenticated';
  end loop;
  foreach f in array array['monitor_context()','monitor_login(uuid,text)','monitor_logout(text)','monitor_setup(text)',
    'monitor_catalog(text,uuid,integer)','monitor_sale(text,jsonb)','monitor_live(text,timestamptz,timestamptz)'] loop
    execute 'revoke all on function public.'||f||' from public,anon';
    execute 'grant execute on function public.'||f||' to authenticated';
  end loop;
end $$;

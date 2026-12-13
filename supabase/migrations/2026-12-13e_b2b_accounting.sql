-- 008. Forward only. Never create debt for receipts predating the rollout.
alter table public.b2b_relationships add column if not exists invoice_policy text not null
  default 'received' check(invoice_policy='received');

create table if not exists public.b2b_invoices (
  receipt uuid primary key references public.b2b_order_events(id),
  shipment uuid not null unique references public.b2b_order_events(id),
  tenant_id uuid not null references public.tenants(global_id),
  buyer_id uuid not null references public.tenants(global_id),
  relationship_id uuid not null references public.b2b_relationships(id),
  order_id uuid not null references public.b2b_orders(id),
  sale uuid not null unique default gen_random_uuid(),
  purchase uuid not null unique default gen_random_uuid(),
  customer uuid, supplier uuid,
  issued timestamptz not null, due timestamptz not null,
  lines jsonb not null, total numeric not null check(total>0),
  revision int not null default 1, check(tenant_id<>buyer_id)
);
create index if not exists b2b_invoice_rel on public.b2b_invoices(relationship_id,issued desc,receipt);
create table if not exists public.b2b_allocations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(global_id),
  receipt uuid not null references public.b2b_invoices(receipt),
  sale_payment uuid not null unique default gen_random_uuid(),
  purchase_payment uuid not null unique default gen_random_uuid(),
  amount numeric not null check(amount>0), method text not null check(method in ('cash','card')),
  note text, reported timestamptz not null default now(), decided timestamptz,
  status text not null default 'pending' check(status in ('pending','accepted','declined'))
);
create index if not exists b2b_alloc_receipt on public.b2b_allocations(receipt);
create unique index if not exists b2b_one_pending on public.b2b_allocations(receipt) where status='pending';
alter table public.b2b_invoices enable row level security;
alter table public.b2b_allocations enable row level security;
revoke all on public.b2b_invoices,public.b2b_allocations from public,anon,authenticated;

create or replace function public._b2b_policy() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  new.terms := new.terms || jsonb_build_object('policy',(select invoice_policy from public.b2b_relationships
    where id=new.relationship_id and tenant_id=new.tenant_id and buyer_id=new.buyer_id));
  return new;
end $$;
revoke all on function public._b2b_policy() from public,anon,authenticated;
create or replace trigger b2b_policy before insert on public.b2b_orders
  for each row execute function public._b2b_policy();

create or replace function public._b2b_invoice_receipt() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  o public.b2b_orders%rowtype;
  items jsonb;
  usd numeric;
begin
  select * into strict o from public.b2b_orders where id=new.order_id and buyer_id=new.tenant_id;
  select jsonb_agg(jsonb_build_object('offer',x->>'offer','title',x->>'title','unit',x->>'unit',
      'base',x->>'base','factor',x->'factor','price',x->'price','qty',new.quantities->(x->>'offer'))),
    sum((x->>'price')::numeric*(new.quantities->>(x->>'offer'))::int)
    into items,usd from jsonb_array_elements(o.lines) x where (new.quantities->>(x->>'offer'))::int>0;
  if coalesce(usd,0)=0 then return new; end if;
  insert into public.b2b_invoices(receipt,shipment,tenant_id,buyer_id,relationship_id,order_id,
    customer,supplier,issued,due,lines,total)
    select new.id,new.shipment_id,o.tenant_id,o.buyer_id,r.id,o.id,r.customer,r.supplier,new.happened_at,
      new.happened_at+make_interval(days=>coalesce((o.terms->>'days')::int,0)),items,round(usd,4)
    from public.b2b_relationships r where r.id=o.relationship_id and r.tenant_id=o.tenant_id and r.buyer_id=o.buyer_id;
  if not found then raise exception 'Missing invoice relationship'; end if;
  return new;
end $$;
revoke all on function public._b2b_invoice_receipt() from public,anon,authenticated;
create or replace trigger b2b_invoice_receipt after insert on public.b2b_order_events
  for each row when (new.action='receive') execute function public._b2b_invoice_receipt();

-- Parties, local invoice IDs and payment IDs are private to each side. No product IDs leave the POS.
create or replace function public.b2b_account(cmd text,payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  me uuid:=auth.uid();
  r public.b2b_relationships%rowtype;
  inv public.b2b_invoices%rowtype;
  seller boolean;
  target uuid:=(payload->>'receipt')::uuid;
  page_no int:=coalesce((payload->>'page')::int,0);
  val numeric;
  memo text:=nullif(trim(payload->>'note'),'');
  result jsonb;
begin
  if me is null or cmd is null or cmd not in ('list','post','report','accept','decline')
      or page_no not between 0 and 100000 then return jsonb_build_object('error','invalid'); end if;
  select * into r from public.b2b_relationships where id=(payload->>'id')::uuid and me in (tenant_id,buyer_id) for update;
  if not found then return jsonb_build_object('error','unavailable'); end if;
  seller:=me=r.tenant_id;
  if cmd<>'list' then
    select * into inv from public.b2b_invoices where receipt=target and relationship_id=r.id
      and tenant_id=r.tenant_id and buyer_id=r.buyer_id for update;
    if not found then return jsonb_build_object('error','unavailable'); end if;
    if cmd='post' then
      if inv.revision is distinct from (payload->>'revision')::int then return jsonb_build_object('error','stale'); end if;
      -- Bind a previously missing mapping once. The stock register retains its own request token.
      if not exists(select 1 from public.b2b_order_events where tenant_id=me and order_id=inv.order_id
          and id=case when seller then inv.shipment else inv.receipt end and request_id=(payload->>'token')::uuid)
        then return jsonb_build_object('error','origin'); end if;
      if (case when seller then coalesce(inv.customer,r.customer) else coalesce(inv.supplier,r.supplier) end) is null
        then return jsonb_build_object('error','party'); end if;
      if (case when seller then coalesce(inv.customer,r.customer) else coalesce(inv.supplier,r.supplier) end)
          is distinct from (payload->>'party')::uuid then return jsonb_build_object('error','stale'); end if;
      update public.b2b_invoices set customer=case when seller then coalesce(customer,r.customer) else customer end,
        supplier=case when not seller then coalesce(supplier,r.supplier) else supplier end where receipt=target;
    else
      if inv.revision is distinct from (payload->>'revision')::int then return jsonb_build_object('error','stale'); end if;
      if cmd='report' then
        if seller then return jsonb_build_object('error','unavailable'); end if;
        if coalesce(payload->>'amount','') !~ '^[0-9]{1,18}([.][0-9]{1,4})?$'
          or coalesce(payload->>'method','') not in ('cash','card') or length(memo)>250
          then return jsonb_build_object('error','invalid'); end if;
        val:=(payload->>'amount')::numeric;
        if val<=0 or val+(select coalesce(sum(amount),0) from public.b2b_allocations
          where receipt=target and status<>'declined')>inv.total then return jsonb_build_object('error','excess'); end if;
        insert into public.b2b_allocations(tenant_id,receipt,amount,method,note) values(me,target,val,payload->>'method',memo);
      else
        if not seller then return jsonb_build_object('error','unavailable'); end if;
        update public.b2b_allocations set status=case when cmd='accept' then 'accepted' else 'declined' end,
          decided=now() where id=(payload->>'payment')::uuid and receipt=target and status='pending' and tenant_id=r.buyer_id;
        if not found then return jsonb_build_object('error','stale'); end if;
      end if;
      update public.b2b_invoices set revision=revision+1 where receipt=target;
      return jsonb_build_object('receipt',target,'revision',inv.revision+1);
    end if;
  end if;
  with bills as (
    select i.*,i.total-coalesce((select sum(a.amount) from public.b2b_allocations a
      where a.receipt=i.receipt and a.status='accepted'),0) as outstanding
    from public.b2b_invoices i where i.relationship_id=r.id and i.tenant_id=r.tenant_id and i.buyer_id=r.buyer_id
  ), visible as (
    select * from bills where cmd='list' or receipt=target order by issued desc,receipt limit 20 offset
      case when cmd='list' then page_no*20 else 0 end
  )
  select jsonb_build_object('selling',seller,'policy',r.invoice_policy,'total',coalesce(sum(outstanding),0),
    'overdue',coalesce(sum(outstanding) filter(where due<now()),0),
    'aging',jsonb_build_array(
      coalesce(sum(outstanding) filter(where due<now() and due>=now()-interval '30 days'),0),
      coalesce(sum(outstanding) filter(where due<now()-interval '30 days' and due>=now()-interval '60 days'),0),
      coalesce(sum(outstanding) filter(where due<now()-interval '60 days' and due>=now()-interval '90 days'),0),
      coalesce(sum(outstanding) filter(where due<now()-interval '90 days'),0)),
    'more',count(*)>(page_no+1)*20,
    'invoices',coalesce((select jsonb_agg(jsonb_build_object(
      'receipt',v.receipt,'shipment',v.shipment,'order',v.order_id,'issued',v.issued,'due',v.due,
      'daysLate',greatest(0,floor(extract(epoch from now()-v.due)/86400)),
      'revision',v.revision,'amount',v.total,'remaining',v.outstanding,'lines',v.lines,
      'invoice',case when seller then v.sale else v.purchase end,
      'party',case when seller then v.customer else v.supplier end,
      'payments',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'amount',a.amount,'method',a.method,
        'status',a.status,'note',a.note,'reported',a.reported,'decided',a.decided,
        'local',case when seller then a.sale_payment else a.purchase_payment end) order by a.reported,a.id)
        from public.b2b_allocations a where a.receipt=v.receipt),'[]')) order by v.issued desc,v.receipt) from visible v),'[]'))
    into result from bills;
  return result;
exception when invalid_text_representation or numeric_value_out_of_range then return jsonb_build_object('error','invalid');
  when unique_violation then return jsonb_build_object('error','stale');
end $$;
revoke all on function public.b2b_account(text,jsonb) from public,anon;
grant execute on function public.b2b_account(text,jsonb) to authenticated;

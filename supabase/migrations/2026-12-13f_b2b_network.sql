-- 009. Descriptive roles are not authorization. No retroactive classification.
alter table public.b2b_profiles
  add column if not exists business_roles text[] not null default '{}'
    check (business_roles <@ array['manufacturer','importer','distributor','wholesaler','retailer','service','other']::text[]),
  add column if not exists role_revision integer not null default 1;
create index if not exists b2b_orders_work on public.b2b_orders(relationship_id,state,expires_at);
create index if not exists b2b_dispatch_order on public.b2b_order_events(order_id) where action='ship';

create or replace function public.b2b_network(cmd text,payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  me uuid:=auth.uid();
  profile public.b2b_profiles%rowtype;
  choices text[];
  partners jsonb;
begin
  if me is null or not exists (
    select 1 from public.tenants t join public.settings s on s.tenant_id=t.global_id
    where t.global_id=me and t.deleted_at is null and s.key='commerce_enabled'
      and s.value='1' and s.deleted_at is null
  ) then return jsonb_build_object('error','disabled'); end if;
  if cmd='roles' then
    if jsonb_typeof(payload->'roles') is distinct from 'array' or jsonb_array_length(payload->'roles')>7
      then return jsonb_build_object('error','invalid'); end if;
    select coalesce(array_agg(distinct role_name order by role_name),'{}') into choices
      from jsonb_array_elements_text(payload->'roles') v(role_name);
    if cardinality(choices)<>jsonb_array_length(payload->'roles') or array_position(choices,null) is not null
      then return jsonb_build_object('error','invalid'); end if;
    update public.b2b_profiles set business_roles=choices,role_revision=role_revision+1
      where tenant_id=me and role_revision=(payload->>'revision')::integer returning * into profile;
    if not found then return jsonb_build_object('error','stale'); end if;
  elsif cmd='view' then
    select * into profile from public.b2b_profiles where tenant_id=me;
    if not found then return jsonb_build_object('error','unavailable'); end if;
  else return jsonb_build_object('error','invalid'); end if;

  -- Only the caller's own direct, active relationships. Never return a partner's
  -- other counterparties, product IDs, costs, codes, stock or financial information.
  select coalesce(jsonb_object_agg(r.id,jsonb_build_object(
    'roles',p.business_roles,'submitted',work.submitted,'confirmed',work.confirmed,
    'backordered',work.backordered,'in_transit',work.in_transit)),'{}') into partners
  from public.b2b_relationships r
  join public.b2b_profiles p on p.tenant_id=case when r.tenant_id=me then r.buyer_id else r.tenant_id end
  join public.tenants t on t.global_id=p.tenant_id and t.deleted_at is null
  cross join lateral (
    select count(*) filter(where o.state='submitted' and o.expires_at>now()) submitted,
      count(*) filter(where o.state='confirmed') confirmed,
      count(*) filter(where o.state='backordered') backordered,
      coalesce(sum((select count(*) from public.b2b_order_events d
        where d.order_id=o.id and d.tenant_id=o.tenant_id and d.action='ship'
          and not exists(select 1 from public.b2b_order_events g where g.shipment_id=d.id and g.action='receive'))),0) in_transit
    from public.b2b_orders o where o.relationship_id=r.id and o.tenant_id=r.tenant_id and o.buyer_id=r.buyer_id
      and o.state in ('submitted','confirmed','backordered','partial_cancel','shipped')
  ) work
  where r.state='active' and me in (r.tenant_id,r.buyer_id);
  return jsonb_build_object('roles',profile.business_roles,'revision',profile.role_revision,'partners',partners);
exception when invalid_text_representation or numeric_value_out_of_range or check_violation or invalid_parameter_value
  then return jsonb_build_object('error','invalid');
end $$;
revoke all on function public.b2b_network(text,jsonb) from public,anon;
grant execute on function public.b2b_network(text,jsonb) to authenticated;

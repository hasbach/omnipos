-- 004. Shared state lives in Postgres only. Each side owns its own party mapping.
create table if not exists public.b2b_profiles (
  tenant_id uuid primary key references public.tenants(global_id) on delete cascade,
  code uuid not null unique default gen_random_uuid()
);
create table if not exists public.b2b_relationships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.b2b_profiles(tenant_id) on delete cascade, -- seller
  buyer_id uuid not null references public.b2b_profiles(tenant_id) on delete cascade,
  state text not null default 'pending' check(state in ('pending','active','rejected','closed')),
  price_level text check(price_level in ('retail','wholesale','super_wholesale')),
  credit_usd numeric(14,2) check(credit_usd between 0 and 999999999999.99),
  minimum_usd numeric(14,2) check(minimum_usd between 0 and 999999999999.99),
  days integer check(days between 0 and 365),
  customer uuid, supplier uuid,
  revision int not null default 1,
  changed_at timestamptz not null default now(),
  unique(tenant_id,buyer_id), check(tenant_id <> buyer_id)
);
create unique index if not exists b2b_customer on public.b2b_relationships(tenant_id,customer) where state='active';
create unique index if not exists b2b_supplier on public.b2b_relationships(buyer_id,supplier) where state='active';
alter table public.b2b_profiles enable row level security;
alter table public.b2b_relationships enable row level security;
revoke all on public.b2b_profiles,public.b2b_relationships from public,anon,authenticated;

create or replace function public.b2b_connections(cmd text, payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  me uuid := auth.uid();
  other_id uuid;
  r public.b2b_relationships%rowtype;
  is_seller boolean;
  party uuid;
  rows_json jsonb;
begin
  if me is null or not exists (
    select 1 from public.tenants t join public.settings s on s.tenant_id=t.global_id
    where t.global_id=me and t.deleted_at is null and s.key='commerce_enabled'
      and s.value='1' and s.deleted_at is null
  ) then return jsonb_build_object('error','disabled'); end if;

  if cmd='join' then
    insert into public.b2b_profiles(tenant_id) values(me) on conflict do nothing;
  elsif cmd='request' then
    select p.tenant_id into other_id from public.b2b_profiles p
      join public.tenants t on t.global_id=p.tenant_id and t.deleted_at is null
      join public.settings s on s.tenant_id=p.tenant_id and s.key='commerce_enabled'
        and s.value='1' and s.deleted_at is null
      where p.code=(payload->>'code')::uuid and p.tenant_id<>me;
    if other_id is null or not exists(select 1 from public.b2b_profiles where tenant_id=me)
      then return jsonb_build_object('error','invalid'); end if;
    insert into public.b2b_relationships as rel(tenant_id,buyer_id) values(other_id,me)
      on conflict(tenant_id,buyer_id) do update set state='pending', revision=rel.revision+1,
        price_level=null,credit_usd=null,minimum_usd=null,days=null,customer=null,supplier=null,changed_at=now()
        where rel.state in ('closed','rejected');
    if not found then return jsonb_build_object('error','duplicate'); end if;
  elsif cmd is distinct from 'list' then
    select * into r from public.b2b_relationships
      where id=(payload->>'id')::uuid and me in (tenant_id,buyer_id)
        and revision=(payload->>'revision')::int for update;
    if not found then return jsonb_build_object('error','stale'); end if;
    is_seller := r.tenant_id=me;
    if cmd='approve' and is_seller and r.state='pending' then
      if coalesce(payload->>'level','') not in ('retail','wholesale','super_wholesale')
        or coalesce(payload->>'days','') !~ '^[0-9]{1,3}$'
        or coalesce(payload->>'minimum','') !~ '^[0-9]{1,12}([.][0-9]{1,2})?$'
        or coalesce(payload->>'credit','') !~ '^[0-9]{1,12}([.][0-9]{1,2})?$'
        then return jsonb_build_object('error','terms'); end if;
      update public.b2b_relationships set state='active',price_level=payload->>'level',
        days=(payload->>'days')::int,credit_usd=(payload->>'credit')::numeric,
        minimum_usd=(payload->>'minimum')::numeric where id=r.id;
    elsif cmd='reject' and is_seller and r.state='pending' then
      update public.b2b_relationships set state='rejected' where id=r.id;
    elsif cmd='close' and (r.state='active' or (not is_seller and r.state='pending')) then
      update public.b2b_relationships set state='closed' where id=r.id;
    elsif cmd='link' and r.state='active' then
      party := (payload->>'party')::uuid;
      if not exists(select 1 from public.stakeholders where tenant_id=me and global_id=party
          and deleted_at is null and type=case when is_seller then 'customer' else 'supplier' end)
        then return jsonb_build_object('error','party'); end if;
      update public.b2b_relationships set customer=case when is_seller then party else customer end,
        supplier=case when not is_seller then party else supplier end where id=r.id;
    else return jsonb_build_object('error','stale');
    end if;
    update public.b2b_relationships set revision=revision+1,changed_at=now() where id=r.id;
  end if;

  select jsonb_agg(jsonb_build_object(
    'id',b.id,'revision',b.revision,'selling',b.tenant_id=me,'name',t.name,'state',b.state,
    'level',b.price_level,'days',b.days,'minimum',b.minimum_usd,'credit',b.credit_usd,
    'party',case when b.tenant_id=me then b.customer else b.supplier end
  ) order by b.changed_at desc,b.id) into rows_json
  from public.b2b_relationships b join public.tenants t
    on t.global_id=case when b.tenant_id=me then b.buyer_id else b.tenant_id end
    and t.deleted_at is null where me in (b.tenant_id,b.buyer_id);
  return jsonb_build_object('code',(select code from public.b2b_profiles where tenant_id=me),
    'connections',coalesce(rows_json,'[]'::jsonb));
exception
  when unique_violation then return jsonb_build_object('error','duplicate');
  when invalid_text_representation or numeric_value_out_of_range or check_violation
    then return jsonb_build_object('error','invalid');
end $$;
revoke all on function public.b2b_connections(text,jsonb) from public,anon;
grant execute on function public.b2b_connections(text,jsonb) to authenticated;

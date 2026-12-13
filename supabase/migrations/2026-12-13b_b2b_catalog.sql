-- 005: private, per-relationship USD catalogs. Requires 004 and the retail storefront migrations.
-- Public storefront functions and grants are deliberately untouched.
alter table public.b2b_relationships
  add column if not exists catalog_store uuid,
  add column if not exists catalog_shared boolean not null default false,
  add column if not exists catalog_prices jsonb not null default '{}';

create or replace function public._b2b_clear_catalog() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.state <> 'active' or old.state <> 'active' then
    new.catalog_store := null;
    new.catalog_shared := false;
    new.catalog_prices := '{}';
  end if;
  return new;
end $$;
revoke all on function public._b2b_clear_catalog() from public,anon,authenticated;
create or replace trigger b2b_clear_catalog before update of state on public.b2b_relationships
  for each row execute function public._b2b_clear_catalog();

-- Exactly one effective tier per unit. Match tierUnitPrice and uomUnitPrice in server/pricing.ts.
-- The opaque key binds any exception to this listing, product and pack size.
create or replace function public._b2b_offers(shop public.stores, tier text)
returns table (offer text, listing uuid, title text, category text, unit_key text, unit_name text,
  factor numeric, base_unit text, minimum numeric, availability text, tier_price numeric, position_no int)
language sql stable set search_path = pg_catalog, public as $$
  select md5(concat_ws(':',r.listing_id,p.global_id,v.k,trim_scale(v.f),r.unit)),
    r.listing_id,r.title,r.category,v.k,v.label,v.f,r.unit,r.min_quantity,r.stock_state,
    coalesce(
      case when tier='super_wholesale' and v.s > 0 then v.s end,
      case when tier='super_wholesale' and p.price_super_wholesale > 0 then p.price_super_wholesale*v.f end,
      case when tier in ('wholesale','super_wholesale') and v.w > 0 then v.w end,
      case when tier in ('wholesale','super_wholesale') and p.price_wholesale > 0 then p.price_wholesale*v.f end,
      v.retail
    ), r.sort_order
  from public._store_public_rows(shop.global_id,
    coalesce(public._store_public_settings(shop.settings)->>'hide_out_of_stock','0')='1') r
  join public.store_listings l on l.global_id=r.listing_id and l.tenant_id=shop.tenant_id
  join public.products p on p.global_id=r.product_id and p.tenant_id=shop.tenant_id
  cross join lateral (
    select 'base'::text,r.unit,1::numeric,r.price,null::numeric,null::numeric
    union all
    select u.global_id::text,u.name,u.factor,u.price,u.price_wholesale,u.price_super_wholesale
    from public.product_units u where u.product_id=p.global_id and u.tenant_id=shop.tenant_id
      and u.deleted_at is null and u.factor>0
  ) v(k,label,f,retail,w,s)
  cross join lateral (select public._store_orderable_keys(l.orderable_unit_ids)) allowed(keys)
  where allowed.keys is null or v.k=any(allowed.keys)
$$;
revoke all on function public._b2b_offers(public.stores,text) from public,anon,authenticated;

create or replace function public.b2b_catalog(cmd text, payload jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  me uuid := auth.uid();
  rel public.b2b_relationships%rowtype;
  shop public.stores%rowtype;
  selling boolean;
  requested uuid;
  prices jsonb;
  k text := payload->>'offer';
  term text := lower(btrim(coalesce(payload->>'search','')));
  page_no int := coalesce((payload->>'page')::int,0);
  items jsonb;
begin
  if me is null or cmd is null or cmd not in ('view','share','stop','price','reset')
    or page_no not between 0 and 100000 or length(term)>100 then
    return jsonb_build_object('error','invalid');
  end if;
  select * into rel from public.b2b_relationships
    where id=(payload->>'id')::uuid and me in (tenant_id,buyer_id) and state='active'
    for update;
  if not found then return jsonb_build_object('error','unavailable'); end if;
  selling := me=rel.tenant_id;
  if not selling and (cmd<>'view' or not rel.catalog_shared) then
    return jsonb_build_object('error','unavailable');
  end if;
  if rel.revision is distinct from (payload->>'revision')::int then
    return jsonb_build_object('error','stale');
  end if;
  -- Revocation is allowed even if the store was paused, removed or its license expired.
  if cmd='stop' then
    update public.b2b_relationships set catalog_shared=false,revision=revision+1,changed_at=now()
      where id=rel.id returning revision into rel.revision;
    return jsonb_build_object('shared',false,'revision',rel.revision,'items','[]'::jsonb);
  end if;
  if (select count(distinct t.global_id) from public.tenants t
      join public.settings s on s.tenant_id=t.global_id and s.deleted_at is null
        and s.key='commerce_enabled' and s.value='1'
      where t.global_id in (rel.tenant_id,rel.buyer_id) and t.deleted_at is null
        and (t.global_id=rel.buyer_id or t.online_license_type='lifetime' or t.online_license_expiry>now())) <> 2
    then return jsonb_build_object('error','unavailable'); end if;
  requested := case when selling then (payload->>'store')::uuid else rel.catalog_store end;
  select * into shop from public.stores where global_id=requested and tenant_id=rel.tenant_id
    and deleted_at is null and ((mode='wholesale' and status in ('draft','active'))
      or (mode='hybrid' and status='active'));
  if not found then return jsonb_build_object('error','unavailable'); end if;
  prices := case when rel.catalog_store=requested then rel.catalog_prices else '{}'::jsonb end;
  if cmd in ('price','reset') then
    if not exists(select 1 from public._b2b_offers(shop,rel.price_level) o where o.offer=k) then
      return jsonb_build_object('error','stale'); end if;
    if cmd='reset' then prices := prices - k;
    else
      if coalesce(payload->>'price','') !~ '^[0-9]{1,9}([.][0-9]{1,4})?$' or (payload->>'price')::numeric<=0
        then return jsonb_build_object('error','bad_price'); end if;
      prices := jsonb_set(prices,array[k],to_jsonb((payload->>'price')::numeric));
    end if;
  end if;
  if cmd<>'view' then
    update public.b2b_relationships set catalog_store=requested,catalog_prices=prices,
      catalog_shared=cmd='share' or (catalog_shared and catalog_store=requested),
      revision=revision+1,changed_at=now() where id=rel.id returning * into rel;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'offer',o.offer,'listing',o.listing,'title',o.title,'category',o.category,
      'unit',o.unit_name,'key',o.unit_key,'factor',o.factor,'base',o.base_unit,
      'minimum',o.minimum,'stock',o.availability,'price',o.usd)
      || case when selling then jsonb_build_object('custom',prices ? o.offer,'tier',o.tier_price)
              else '{}'::jsonb end order by o.position_no,lower(o.title),o.listing,o.factor,o.unit_key),'[]'::jsonb)
    into items from (
      select f.*,coalesce((prices->>f.offer)::numeric,f.tier_price) as usd
      from public._b2b_offers(shop,rel.price_level) f
      where (term='' or strpos(lower(concat_ws(' ',f.title,f.category,f.unit_name)),term)>0)
        and (selling or coalesce((prices->>f.offer)::numeric,f.tier_price)>0)
      order by f.position_no,lower(f.title),f.listing,f.factor,f.unit_key
      limit 26 offset page_no*25
    ) o;
  return jsonb_build_object('revision',rel.revision,'store',shop.name,
    'shared',rel.catalog_shared and rel.catalog_store=requested,'more',jsonb_array_length(items)>25,
    'items',items-25);
exception when invalid_text_representation or numeric_value_out_of_range then
  return jsonb_build_object('error','invalid');
end $$;
revoke all on function public.b2b_catalog(text,jsonb) from public,anon;
grant execute on function public.b2b_catalog(text,jsonb) to authenticated;

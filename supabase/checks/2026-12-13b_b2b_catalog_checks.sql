-- Read-only prerequisites for the private catalog. Expect true for all columns on an upgraded database.
select
  to_regprocedure('public.b2b_connections(text,jsonb)') is not null as connections,
  to_regprocedure('public._store_public_rows(uuid,boolean)') is not null as listings,
  to_regprocedure('public._store_orderable_keys(text)') is not null as units,
  to_regprocedure('public._store_public_settings(text)') is not null as settings,
  (select count(*)=4 from information_schema.columns where table_schema='public'
    and table_name in ('products','product_units')
    and column_name in ('price_wholesale','price_super_wholesale')) as tiers;

-- After applying 005. Expect true for every column.
select
  (select count(*)=3 from information_schema.columns where table_schema='public'
    and table_name='b2b_relationships' and column_name in ('catalog_store','catalog_shared','catalog_prices')) as columns_ready,
  exists(select 1 from pg_trigger where tgrelid='public.b2b_relationships'::regclass
    and tgname='b2b_clear_catalog' and tgenabled='O') as reset_enabled,
  not has_function_privilege('anon','public.b2b_catalog(text,jsonb)','execute') as anon_blocked,
  has_function_privilege('authenticated','public.b2b_catalog(text,jsonb)','execute') as signed_in,
  not exists(select 1 from (values ('anon'),('authenticated')) roles(role_name)
    cross join (values ('public._b2b_offers(public.stores,text)'),('public._b2b_clear_catalog()')) f(signature)
    where has_function_privilege(roles.role_name,f.signature,'execute')) as helpers_private,
  (select relrowsecurity from pg_class where oid='public.b2b_relationships'::regclass) as rls;

-- Phase 006 postflight. Every value must be true.
select
  to_regprocedure('public.b2b_catalog(text,jsonb)') is not null as catalog_ready,
  (select count(*)=2 and bool_and(relrowsecurity) from pg_class
    where oid in ('public.b2b_orders'::regclass,'public.b2b_order_events'::regclass)) as rls_enabled,
  not exists (select 1 from information_schema.role_table_grants
    where table_schema='public' and table_name in ('b2b_orders','b2b_order_events')
      and grantee in ('PUBLIC','anon','authenticated')) as tables_private,
  has_function_privilege('authenticated','public.b2b_trade(text,jsonb)','execute')
    and not has_function_privilege('anon','public.b2b_trade(text,jsonb)','execute') as rpc_access,
  not has_function_privilege('authenticated','public._b2b_quote(public.b2b_relationships,jsonb,boolean)','execute')
    and not has_function_privilege('anon','public._b2b_quote(public.b2b_relationships,jsonb,boolean)','execute') as quote_private;

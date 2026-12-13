select
  has_function_privilege('authenticated','public.b2b_account(text,jsonb)','execute') and
  not has_function_privilege('anon','public.b2b_account(text,jsonb)','execute') as account_access,
  (select count(*)=2 and bool_and(relrowsecurity) from pg_class where oid in
    ('public.b2b_invoices'::regclass,'public.b2b_allocations'::regclass)) as rls_enabled,
  not exists(select 1 from information_schema.role_table_grants where table_schema='public' and
    table_name in ('b2b_invoices','b2b_allocations') and grantee in ('PUBLIC','anon','authenticated')) as private_tables,
  (select count(*)=2 and bool_and(tgenabled='O') from pg_trigger where
    (tgname='b2b_policy' and tgrelid='public.b2b_orders'::regclass) or
    (tgname='b2b_invoice_receipt' and tgrelid='public.b2b_order_events'::regclass)) as triggers_enabled,
  not exists(select 1 from pg_proc where oid in ('public._b2b_policy()'::regprocedure,
    'public._b2b_invoice_receipt()'::regprocedure) and (has_function_privilege('anon',oid,'execute')
    or has_function_privilege('authenticated',oid,'execute'))) as private_helpers;

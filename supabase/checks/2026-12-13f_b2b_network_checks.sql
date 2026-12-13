select
  to_regprocedure('public.b2b_account(text,jsonb)') is not null as accounting_ready,
  has_function_privilege('authenticated','public.b2b_network(text,jsonb)','execute')
    and not has_function_privilege('anon','public.b2b_network(text,jsonb)','execute') as network_access,
  (select relrowsecurity from pg_class where oid='public.b2b_profiles'::regclass) as profile_rls,
  not exists(select 1 from information_schema.role_table_grants where table_schema='public'
    and table_name='b2b_profiles' and grantee in ('PUBLIC','anon','authenticated')) as private_profiles,
  (select count(*)=2 from information_schema.columns where table_schema='public' and table_name='b2b_profiles'
    and column_name in ('business_roles','role_revision') and is_nullable='NO') as profile_columns;

select
 has_function_privilege('authenticated','public.admin_manage_business(uuid,text,text,text)','execute')
 and not has_function_privilege('anon','public.admin_manage_business(uuid,text,text,text)','execute') as admin_access,
 (select relrowsecurity from pg_class where oid='public.monitor_snapshot'::regclass)
 and exists(select from pg_policies where tablename='monitor_snapshot' and schemaname='public' and policyname='own_monitor')
 and not has_table_privilege('anon','public.monitor_snapshot','select') as monitor_private,
 not has_table_privilege('authenticated','public.admin_image_cleanup','select')
 and not has_table_privilege('authenticated','public.admin_image_cleanup','insert')
 and not has_table_privilege('anon','public.admin_image_cleanup','select') as cleanup_private,
 (select count(*)=2 from pg_policies where schemaname='storage' and tablename='objects'
  and policyname in ('admin_list_store_images','admin_delete_store_images')) as scoped_storage,
 exists(select from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='monitor_snapshot') as realtime;

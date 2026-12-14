-- Owner-only monitor snapshot and super-admin maintenance. No tenant mutations on installation.
create table if not exists public.monitor_snapshot (
 tenant_id uuid primary key references public.tenants(global_id) on delete cascade,
 summary jsonb not null check(jsonb_typeof(summary)='object'),
 updated_at timestamptz not null default now()
);
alter table public.monitor_snapshot enable row level security;
revoke all on public.monitor_snapshot from public,anon,authenticated;
grant select,insert,update on public.monitor_snapshot to authenticated;
create policy own_monitor on public.monitor_snapshot to authenticated
 using(tenant_id=auth.uid()) with check(tenant_id=auth.uid());
do $$ begin
 if exists(select from pg_publication where pubname='supabase_realtime') then
   alter publication supabase_realtime add table public.monitor_snapshot;
 end if;
end $$;

-- Storage objects must be removed through the Storage API. Scope authorization to this
-- freshly authenticated admin session and one confirmed tenant prefix for five minutes.
create table public.admin_image_cleanup(session_id uuid primary key,target uuid not null,expires timestamptz not null);
alter table public.admin_image_cleanup enable row level security;
revoke all on public.admin_image_cleanup from public,anon,authenticated;
create function public.may_remove_store_image(object_name text) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select from public.admin_image_cleanup c join auth.sessions s on s.id=c.session_id
   where s.user_id=auth.uid() and c.session_id=(auth.jwt()->>'session_id')::uuid and c.expires>now()
    and split_part(object_name,'/',1)=c.target::text and public.is_super_admin())
$$;
revoke all on function public.may_remove_store_image(text) from public,anon;
grant execute on function public.may_remove_store_image(text) to authenticated;
create policy admin_delete_store_images on storage.objects for delete to authenticated
 using(bucket_id='store-images' and public.may_remove_store_image(name));
create policy admin_list_store_images on storage.objects for select to authenticated
 using(bucket_id='store-images' and public.may_remove_store_image(name));

create function public.admin_manage_business(target_id uuid,confirmed_email text,operation text,new_password text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 sid uuid:=(auth.jwt()->>'session_id')::uuid;
 hashed text;
 paths jsonb;
 tbl text;
begin
 if not public.is_super_admin() or not exists(
   select from auth.sessions s join auth.users u on u.id=s.user_id
   where s.id=sid and s.user_id=auth.uid() and u.email='hsalloum60+superadmin@gmail.com'
     and s.created_at>now()-interval '5 minutes'
     and exists(select from jsonb_array_elements(auth.jwt()->'amr') m where m->>'method'='password')
 ) then raise exception 'Fresh administrator sign-in required'; end if;
 if target_id=auth.uid() or not exists(
   select from public.tenants t where t.global_id=target_id and lower(t.email)=lower(trim(confirmed_email))
    and lower(t.email) not in ('hasbach','hsalloum60+superadmin@gmail.com') for update
 ) or exists(select from auth.users u where u.id=target_id and lower(u.email)<>lower(trim(confirmed_email)))
 then raise exception 'Tenant confirmation mismatch'; end if;

 if operation='password' then
   if new_password is null or length(trim(new_password))<12 or octet_length(new_password)>72 then
     raise exception 'Use 12 or more characters, at most 72 bytes';
   end if;
   hashed:=extensions.crypt(new_password,extensions.gen_salt('bf',12));
   update auth.users set encrypted_password=hashed,recovery_token='',recovery_sent_at=null,
     reauthentication_token='',updated_at=now() where id=target_id;
   if not found then raise exception 'Missing authentication account'; end if;
   update public.tenants set password=hashed,updated_at=now() where global_id=target_id;
   delete from auth.sessions where user_id=target_id;
   return '{"done":true}';
 end if;
 if operation is distinct from 'delete' then raise exception 'Invalid operation'; end if;
 if exists(select from storage.objects where owner_id=target_id::text and
    (bucket_id<>'store-images' or split_part(name,'/',1)<>target_id::text))
 then raise exception 'Review storage outside the store folder first'; end if;
 select jsonb_agg(name) into paths from (select name from storage.objects where bucket_id='store-images'
   and split_part(name,'/',1)=target_id::text limit 100) files;
 if paths is not null then
   insert into public.admin_image_cleanup values(sid,target_id,now()+interval '5 minutes')
   on conflict(session_id) do update set target=excluded.target,expires=excluded.expires;
   return jsonb_build_object('paths',paths);
 end if;
 delete from public.admin_image_cleanup where target=target_id or expires<now();
 -- Shared workflow links disappear. Counterparties retain their independent financial records.
 delete from public.b2b_allocations where receipt in (select receipt from public.b2b_invoices where target_id in (tenant_id,buyer_id));
 delete from public.b2b_invoices where target_id in (tenant_id,buyer_id);
 delete from public.b2b_order_events where order_id in (select id from public.b2b_orders where target_id in (tenant_id,buyer_id));
 delete from public.b2b_orders where target_id in (tenant_id,buyer_id);
 delete from public.b2b_relationships where target_id in (tenant_id,buyer_id);
 delete from public.b2b_profiles where tenant_id=target_id;
 delete from public.order_counters where store_id in (select global_id from public.stores where tenant_id=target_id);
 delete from public.transaction_items where transaction_id in (select global_id from public.transactions where tenant_id=target_id);
 delete from public.payments where transaction_id in (select global_id from public.transactions where tenant_id=target_id);
 delete from public.product_barcodes where product_id in (select global_id from public.products where tenant_id=target_id);
 foreach tbl in array array[
  'order_events','order_lines','orders','order_blocked_phones','store_preview_tokens','store_listings','stores',
  'or_action_queue','or_cycle_count_items','or_cycle_count_sessions','or_stock_anomalies','or_po_commitment_items',
  'or_po_commitments','or_owner_draw_items','or_owner_draws','or_cash_bucket_ledger','or_cash_buckets','or_supplier_profiles',
  'or_draw_policies','or_fixed_obligations','or_tenant_config','settlement_corrections','daily_reports','cashier_shifts',
  'cash_flow','cash_flow_categories','cash_accounts','transactions','product_bundle_items','product_units','products',
  'stakeholders','settings','currencies','users','monitor_snapshot']
 loop
   execute format('delete from public.%I where tenant_id=$1',tbl) using target_id;
 end loop;
 delete from public.tenants where global_id=target_id;
 delete from auth.users where id=target_id;
 return '{"done":true}';
end $$;
revoke all on function public.admin_manage_business(uuid,text,text,text) from public,anon;
grant execute on function public.admin_manage_business(uuid,text,text,text) to authenticated;

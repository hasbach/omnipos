-- OmniPOS 1.18 - Supplier invoices photographed on a phone or tablet (online monitor). Idempotent, additive.
-- Needs 2026-12-30a_monitor_staff.sql.
--
-- The phone stores the photo; ONE register of the business picks it up, reads it with the AI key saved on that
-- register (the key never leaves it) and stores what it read; the phone reviews and corrects it, then sends it to
-- the register's Purchases page. Stock and money only change when the purchase is received there, as today.
create table if not exists public.purchase_scans(
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(global_id) on delete cascade,
  user_id uuid,
  user_name text,
  status text not null default 'uploaded' check(status in ('uploaded','reading','read','failed','sent','done','discarded')),
  revision int not null default 1,
  media_type text not null,
  image text,
  result jsonb,
  review jsonb,
  error text,
  register text,
  claimed_at timestamptz,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_purchase_scans_tenant on public.purchase_scans(tenant_id,status,created_at);
alter table public.purchase_scans enable row level security;
revoke all on public.purchase_scans from public,anon,authenticated;

create or replace function public._scan_view(s public.purchase_scans) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_object('id',s.id,'status',s.status,'revision',s.revision,'user_name',s.user_name,'error',s.error,
    'created_at',s.created_at,'supplier',coalesce(s.review->>'supplier_name',s.result->>'supplier_name'),
    'total',coalesce(s.review->'total',s.result->'total'),'currency',coalesce(s.review->>'currency',s.result->>'currency'),
    'lines',jsonb_array_length(case when jsonb_typeof(coalesce(s.review,s.result)->'lines')='array' then coalesce(s.review,s.result)->'lines' else '[]' end))
$$;

create or replace function public.monitor_scan_add(p_token text,p_media_type text,p_image text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; s public.purchase_scans; begin
  select * into a from public._monitor_actor(p_token,'purchases.scan');
  if p_media_type not in ('image/jpeg','image/png','image/webp') or p_image is null or length(p_image)<100 or p_image !~ '^[A-Za-z0-9+/]+={0,2}$'
    then return '{"error":"file"}'; end if;
  if length(p_image)>4200000 then return '{"error":"size"}'; end if;
  if (select count(*) from public.purchase_scans x where x.tenant_id=a.tenant and x.status not in ('done','discarded'))>=40
    then return '{"error":"many"}'; end if;
  update public.purchase_scans x set image=null where x.tenant_id=a.tenant and x.image is not null
    and x.status in ('done','discarded') and x.updated_at<now()-interval '30 days';
  insert into public.purchase_scans(tenant_id,user_id,user_name,media_type,image)
    values(a.tenant,a.usr,a.user_name,p_media_type,p_image) returning * into s;
  return public._scan_view(s);
end $$;

create or replace function public.monitor_scans(p_token text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; begin
  select * into a from public._monitor_actor(p_token,'purchases.scan');
  return jsonb_build_object(
    'reader',(select max(r.seen_at) from public.monitor_registers r where r.tenant_id=a.tenant and r.can_read),
    'register',(select max(r.seen_at) from public.monitor_registers r where r.tenant_id=a.tenant),
    'scans',coalesce((select jsonb_agg(public._scan_view(x) order by x.created_at desc) from (select * from public.purchase_scans y
      where y.tenant_id=a.tenant and y.status<>'discarded' order by y.created_at desc limit 30) x),'[]'));
end $$;

create or replace function public.monitor_scan(p_token text,p_id uuid,p_image boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; s public.purchase_scans; begin
  select * into a from public._monitor_actor(p_token,'purchases.scan');
  select * into s from public.purchase_scans x where x.id=p_id and x.tenant_id=a.tenant;
  if s.id is null then return '{"error":"missing"}'; end if;
  return public._scan_view(s)||jsonb_build_object('result',s.result,'review',s.review,'media_type',s.media_type,
    'image',case when p_image then s.image end);
end $$;

-- Saves the reviewed invoice; p_send hands it to the register. Products and units must belong to the business.
create or replace function public.monitor_scan_save(p_token text,p_id uuid,p_revision int,p_review jsonb,p_send boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; s public.purchase_scans; line jsonb; clean jsonb:='[]'; n int:=0; q numeric; price numeric; begin
  select * into a from public._monitor_actor(p_token,'purchases.scan');
  select * into s from public.purchase_scans x where x.id=p_id and x.tenant_id=a.tenant for update;
  if s.id is null then return '{"error":"missing"}'; end if;
  if s.revision<>p_revision or s.status not in ('uploaded','read','failed') then return jsonb_build_object('error','changed','status',s.status); end if;
  if jsonb_typeof(p_review->'lines') is distinct from 'array' or jsonb_array_length(p_review->'lines') not between 1 and 500
    then return '{"error":"lines"}'; end if;
  if p_review->>'supplier' is not null and not exists(select from public.stakeholders p where p.global_id=(p_review->>'supplier')::uuid
    and p.tenant_id=a.tenant and p.type='supplier' and p.deleted_at is null) then return '{"error":"supplier"}'; end if;
  for line in select x from jsonb_array_elements(p_review->'lines') x loop
    n:=n+1; q:=(line->>'quantity')::numeric; price:=(line->>'unit_price')::numeric;
    if q is null or q<=0 or q>10000000 or price is null or price<0 or price>1e12 or length(coalesce(line->>'name',''))>300
      or trim(coalesce(line->>'name',''))='' then return jsonb_build_object('error','line','line',n); end if;
    if line->>'product' is not null and not exists(select from public.products p where p.global_id=(line->>'product')::uuid
      and p.tenant_id=a.tenant and p.deleted_at is null) then return jsonb_build_object('error','line','line',n); end if;
    if line->>'unit_id' is not null and not exists(select from public.product_units u where u.global_id=(line->>'unit_id')::uuid
      and u.product_id=(line->>'product')::uuid and u.tenant_id=a.tenant and u.deleted_at is null) then return jsonb_build_object('error','line','line',n); end if;
    clean:=clean||jsonb_build_object('name',line->>'name','barcode',left(line->>'barcode',80),'quantity',q,'unit',left(line->>'unit',60),
      'unit_price',price,'product',line->>'product','unit_id',line->>'unit_id');
  end loop;
  update public.purchase_scans x set revision=x.revision+1,updated_at=now(),error=null,
    status=case when p_send then 'sent' else 'read' end,
    review=jsonb_build_object('supplier',p_review->>'supplier','supplier_name',left(p_review->>'supplier_name',200),
      'invoice_number',left(coalesce(p_review->>'invoice_number',''),100),'invoice_date',left(coalesce(p_review->>'invoice_date',''),10),
      'currency',left(coalesce(p_review->>'currency','USD'),8),'discount',greatest(coalesce((p_review->>'discount')::numeric,0),0),
      'total',coalesce((p_review->>'total')::numeric,0),'lines',clean,'reviewed_by',a.user_name)
    where x.id=s.id returning * into s;
  return public._scan_view(s);
end $$;

create or replace function public.monitor_scan_discard(p_token text,p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a record; begin
  select * into a from public._monitor_actor(p_token,'purchases.scan');
  update public.purchase_scans x set status='discarded',image=null,revision=x.revision+1,updated_at=now()
    where x.id=p_id and x.tenant_id=a.tenant and x.status not in ('sent','done');
  return jsonb_build_object('done',found);
end $$;

-- ---- register side (the normal business session of the desktop app; never a monitor browser) ----
create or replace function public.register_inbox(p_register text,p_can_read boolean,p_applied uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
#variable_conflict use_column
declare me uuid:=auth.uid(); s public.purchase_scans; moves jsonb; begin
  if me is null or public._monitor_closed() or length(coalesce(p_register,'')) not between 8 and 80 then raise exception 'register only'; end if;
  insert into public.monitor_registers(tenant_id,register,can_read,seen_at) values(me,p_register,p_can_read,now())
    on conflict(tenant_id,register) do update set can_read=excluded.can_read,seen_at=now();
  update public.monitor_stock_moves m set applied_at=now() where m.tenant_id=me and m.register=p_register and m.id=any(p_applied) and m.applied_at is null;
  -- One register owns a stock change. Another may take it over only after two silent days.
  update public.monitor_stock_moves m set register=p_register,claimed_at=now() where m.id in (
    select x.id from public.monitor_stock_moves x where x.tenant_id=me and x.applied_at is null
      and (x.register is null or x.register=p_register or x.claimed_at<now()-interval '2 days')
    order by x.created_at limit 500 for update skip locked);
  select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'product',m.product_id,'sale',m.transaction_id,'quantity',m.quantity) order by m.created_at),'[]')
    into moves from public.monitor_stock_moves m where m.tenant_id=me and m.register=p_register and m.applied_at is null;
  if p_can_read then
    update public.purchase_scans x set status='failed',error='scan_provider_error',updated_at=now(),revision=x.revision+1
      where x.tenant_id=me and x.status='reading' and x.claimed_at<now()-interval '3 minutes' and x.attempts>=3;
    update public.purchase_scans x set status='reading',register=p_register,claimed_at=now(),attempts=x.attempts+1,updated_at=now()
      where x.id=(select y.id from public.purchase_scans y where y.tenant_id=me and (y.status='uploaded'
        or (y.status='reading' and y.claimed_at<now()-interval '3 minutes')) order by y.created_at limit 1 for update skip locked)
      returning * into s;
  end if;
  return jsonb_build_object('moves',moves,
    'scan',case when s.id is not null then jsonb_build_object('id',s.id,'media_type',s.media_type,'image',s.image) end,
    'waiting',(select count(*) from public.purchase_scans x where x.tenant_id=me and x.status in ('uploaded','reading')),
    'sent',(select count(*) from public.purchase_scans x where x.tenant_id=me and x.status='sent'));
end $$;

create or replace function public.register_scan_result(p_register text,p_id uuid,p_result jsonb,p_error text) returns void
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public._monitor_closed() then raise exception 'register only'; end if;
  update public.purchase_scans x set status=case when p_error is null then 'read' else 'failed' end,result=p_result,
    error=left(p_error,60),revision=x.revision+1,updated_at=now()
    where x.id=p_id and x.tenant_id=auth.uid() and x.status='reading' and x.register=p_register;
end $$;

create or replace function public.register_scans(p_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s public.purchase_scans; begin
  if auth.uid() is null or public._monitor_closed() then raise exception 'register only'; end if;
  if p_id is not null then
    select * into s from public.purchase_scans x where x.id=p_id and x.tenant_id=auth.uid() and x.status='sent';
    if s.id is null then return '{"error":"missing"}'; end if;
    return public._scan_view(s)||jsonb_build_object('review',s.review,'media_type',s.media_type,'image',s.image);
  end if;
  return jsonb_build_object('scans',coalesce((select jsonb_agg(public._scan_view(x) order by x.updated_at desc)
    from public.purchase_scans x where x.tenant_id=auth.uid() and x.status='sent'),'[]'));
end $$;

create or replace function public.register_scan_done(p_id uuid,p_discard boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public._monitor_closed() then raise exception 'register only'; end if;
  update public.purchase_scans x set status=case when p_discard then 'discarded' else 'done' end,
    image=case when p_discard then null else x.image end,revision=x.revision+1,updated_at=now()
    where x.id=p_id and x.tenant_id=auth.uid() and x.status='sent';
  return jsonb_build_object('done',found);
end $$;

do $$ declare f text; begin
  execute 'revoke all on function public._scan_view(public.purchase_scans) from public,anon,authenticated';
  foreach f in array array['monitor_scan_add(text,text,text)','monitor_scans(text)','monitor_scan(text,uuid,boolean)',
    'monitor_scan_save(text,uuid,integer,jsonb,boolean)','monitor_scan_discard(text,uuid)','register_inbox(text,boolean,uuid[])',
    'register_scan_result(text,uuid,jsonb,text)','register_scans(uuid)','register_scan_done(uuid,boolean)'] loop
    execute 'revoke all on function public.'||f||' from public,anon';
    execute 'grant execute on function public.'||f||' to authenticated';
  end loop;
end $$;

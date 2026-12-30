-- OmniPOS 1.18 - Promotions (buy 10, get 1 free), selling units per business, and the product details that let a
-- customer's register add a new item by itself. Idempotent, additive.
-- Needs the 2026-12-13* business-to-business files, 2026-10-23_retail_ordering_s2.sql and 2026-12-30a.
--
-- Free goods in a business order are ordinary order lines with price 0 (`free_of` = the paid line's offer), so
-- shipping, partial receiving, shortages and stock work on them unchanged, on 1.17 registers too. Invoices list
-- only the paid lines (1.17 refuses a zero price) and carry the free pieces inside them as `free`.

-- ---- products: what one piece of a product sold "by the box" contains ------------------------------
alter table public.products add column if not exists content_qty numeric;
alter table public.products add column if not exists content_unit text;
alter table public.products add column if not exists content_barcode text;
-- 1 = added by a supplier order and not checked by a person yet.
alter table public.products add column if not exists needs_review integer;

-- ---- synced tables ------------------------------------------------------------------------------------
create table if not exists public.product_promotions(
  global_id uuid primary key default gen_random_uuid(),
  local_id integer,
  tenant_id uuid references public.tenants(global_id),
  product_id uuid,
  unit_scope text not null default 'any',      -- any unit | base | unit (uom_id)
  uom_id uuid,
  buy_qty numeric not null,
  free_qty numeric not null,
  channel text not null default 'all',         -- all | b2b (marketplace) | store (online store) | none (not online)
  at_register integer not null default 0,      -- 1 = also sales the business makes itself (register, invoices, monitor)
  starts_at timestamptz,
  ends_at timestamptz,
  active integer not null default 1,
  created_at timestamp default now(),
  updated_at timestamp default now(),
  deleted_at timestamp,
  synced_at timestamptz not null default now()
);
alter table public.product_promotions add column if not exists at_register integer not null default 0;
create index if not exists idx_product_promotions_product on public.product_promotions(tenant_id,product_id);
create index if not exists idx_product_promotions_synced on public.product_promotions(tenant_id,synced_at,global_id);

-- Which of my products a supplier's item is, and how many of my pieces one of their units brings.
create table if not exists public.b2b_product_links(
  global_id uuid primary key default gen_random_uuid(),
  local_id integer,
  tenant_id uuid references public.tenants(global_id),
  relationship_id text not null,
  listing text not null,
  offer text not null,
  product_id uuid,
  pieces numeric,
  created_at timestamp default now(),
  updated_at timestamp default now(),
  deleted_at timestamp,
  synced_at timestamptz not null default now()
);
create index if not exists idx_b2b_product_links_synced on public.b2b_product_links(tenant_id,synced_at,global_id);

do $$ declare t text; begin
  foreach t in array array['product_promotions','b2b_product_links'] loop
    execute format('drop trigger if exists trg_%s_synced_at on public.%I',t,t);
    execute format('create trigger trg_%s_synced_at before insert or update on public.%I for each row execute function public.set_synced_at()',t,t);
    execute format('alter table public.%I enable row level security',t);
    execute format('drop policy if exists tenant_isolate on public.%I',t);
    execute format('create policy tenant_isolate on public.%I for all to authenticated
      using (tenant_id::text=auth.uid()::text) with check (tenant_id::text=auth.uid()::text)',t);
    execute format('drop policy if exists monitor_staff_closed on public.%I',t);
    execute format('create policy monitor_staff_closed on public.%I as restrictive for all to authenticated
      using (not (select public._monitor_closed())) with check (not (select public._monitor_closed()))',t);
  end loop;
end $$;

-- The change check (2026-11-26_product_bundles.sql) with the two new tables.
create or replace function public.sync_changed_tables(p_cursors jsonb) returns text[]
language plpgsql stable security invoker set search_path = public as $$
declare
  uid uuid := auth.uid();
  k text; v jsonb; c timestamptz; g text; hit boolean; out text[] := '{}';
  tenant_tables text[] := array[
    'products','product_units','product_bundle_items','product_promotions','b2b_product_links','stores','store_listings',
    'orders','order_lines','order_events','stakeholders','users','transactions','currencies','settings','cash_flow_categories',
    'cash_flow','daily_reports','cashier_shifts','settlement_corrections',
    'or_tenant_config','or_draw_policies','or_fixed_obligations','or_cash_buckets','or_cash_bucket_ledger',
    'or_supplier_profiles','or_owner_draws','or_owner_draw_items','or_po_commitments','or_po_commitment_items',
    'or_stock_anomalies','or_cycle_count_sessions','or_cycle_count_items','or_action_queue'];
begin
  if uid is null or p_cursors is null or jsonb_typeof(p_cursors) <> 'object' then return null; end if;
  for k in select jsonb_object_keys(p_cursors) loop
    v := p_cursors -> k;
    g := '';
    if jsonb_typeof(v) = 'null' then c := '-infinity'::timestamptz;
    elsif jsonb_typeof(v) = 'string' then
      c := (v #>> '{}')::timestamptz + interval '2 minutes';
      g := 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    elsif jsonb_typeof(v) = 'object' and jsonb_typeof(v -> 's') = 'string' then
      c := (v ->> 's')::timestamptz;
      g := coalesce(v ->> 'g', '');
    else out := out || k; continue; end if;
    if k = 'tenants' then
      select exists (select 1 from public.tenants
        where global_id = uid and (synced_at > c or (synced_at = c and global_id::text > g))) into hit;
    elsif k in ('transaction_items', 'payments') then
      execute format('select exists (select 1 from public.%I x join public.transactions t on t.global_id = x.transaction_id
        where x.synced_at >= $2 and (x.synced_at > $2 or x.global_id::text > $3) and t.tenant_id = $1)', k) into hit using uid, c, g;
    elsif k = 'product_barcodes' then
      select exists (select 1 from public.product_barcodes x join public.products p on p.global_id = x.product_id
        where x.synced_at >= c and (x.synced_at > c or x.global_id::text > g) and p.tenant_id = uid) into hit;
    elsif k = any (tenant_tables) then
      execute format('select exists (select 1 from public.%I where tenant_id = $1 and synced_at >= $2 and (synced_at > $2 or global_id::text > $3))', k)
        into hit using uid, c, g;
    else out := out || k; continue; end if;
    if hit then out := out || k; end if;
  end loop;
  return out;
end $$;
revoke all on function public.sync_changed_tables(jsonb) from public;
grant execute on function public.sync_changed_tables(jsonb) to authenticated;

-- ---- unit names ---------------------------------------------------------------------------------------
-- Same meaning, different spelling or language. Mirror of src/lib/unitKinds.ts: keep the lists in step.
create or replace function public._unit_kind(p text) returns text
language sql immutable set search_path='' as $$
  select case
    when k in ('','pc','pcs','piece','pieces','pce','pces','each','ea','unit','units','item','items','unite','unites','unité','unités','pièce','pièces','حبه','حبات','قطعه','قطع','وحده','وحدات') then 'piece'
    when k in ('box','boxes','bx','carton','cartons','ctn','case','cases','boite','boites','boîte','boîtes','caisse','caisses','كرتون','كرتونه','كراتين','صندوق','صناديق') then 'box'
    when k in ('pack','packs','packet','packets','pkt','pk','paquet','paquets','باكيت','باكيتات','رزمه','ربطه','حزمه') then 'pack'
    when k in ('dozen','dozens','dz','doz','douzaine','douzaines','دزينه','دزينات') then 'dozen'
    when k in ('pallet','pallets','palette','palettes','طبليه','باليت') then 'pallet'
    when k in ('bag','bags','sac','sacs','sachet','sachets','كيس','اكياس') then 'bag'
    when k in ('bottle','bottles','bouteille','bouteilles','قنينه','قناني','زجاجه') then 'bottle'
    when k in ('kg','kgs','kilo','kilos','kilogram','kilograms','kilogramme','kilogrammes','كغ','كلغ','كيلو','كيلوغرام') then 'kg'
    when k in ('g','gr','gram','grams','gramme','grammes','غ','غرام') then 'g'
    when k in ('l','lt','ltr','liter','liters','litre','litres','ل','ليتر','لتر') then 'l'
    when k in ('ml','مل') then 'ml'
    when k in ('m','meter','meters','metre','metres','mètre','mètres','م','متر') then 'm'
    else k end
  from (select translate(rtrim(lower(btrim(coalesce(p,''))),'.'),'ةأإآ','هااا') k) x
$$;
revoke all on function public._unit_kind(text) from public,anon,authenticated;

-- ---- promotions ---------------------------------------------------------------------------------------
-- The best running promotion for one unit of a product. p_channel: b2b, store or register.
create or replace function public._promo_for(p_tenant uuid,p_product uuid,p_unit text,p_channel text)
returns table(buy numeric,free numeric,ends timestamptz)
language sql stable security definer set search_path='' as $$
  select m.buy_qty,m.free_qty,m.ends_at from public.product_promotions m
  where m.tenant_id=p_tenant and m.product_id=p_product and m.deleted_at is null and m.active=1
    and m.buy_qty>0 and m.free_qty>0 and (case when p_channel='register' then m.at_register=1 else m.channel in ('all',p_channel) end)
    and (m.starts_at is null or m.starts_at<=now()) and (m.ends_at is null or m.ends_at>now())
    and (m.unit_scope='any' or (m.unit_scope='base' and p_unit='base') or (m.unit_scope='unit' and m.uom_id::text=p_unit))
  order by m.free_qty/m.buy_qty desc,m.buy_qty,m.global_id limit 1
$$;
revoke all on function public._promo_for(uuid,uuid,text,text) from public,anon,authenticated;

create or replace function public._promo_free(p_qty numeric,p_buy numeric,p_free numeric) returns numeric
language sql immutable set search_path='' as $$
  select case when p_buy>0 and p_free>0 and p_qty>0 then floor(p_qty/p_buy+1e-9)*p_free else 0 end
$$;
revoke all on function public._promo_free(numeric,numeric,numeric) from public,anon,authenticated;

-- ---- business catalogue: selling units --------------------------------------------------------------
-- A business may choose the kinds of unit it sells to other businesses by (setting b2b_units, a JSON list of unit
-- kinds). A listing's own choice of units wins, and a product that has none of the chosen units keeps all of its own.
create or replace function public._b2b_offers(shop public.stores, tier text)
returns table (offer text, listing uuid, title text, category text, unit_key text, unit_name text,
  factor numeric, base_unit text, minimum numeric, availability text, tier_price numeric, position_no int)
language sql stable set search_path = pg_catalog, public as $$
  with chosen as (
    select case when v ~ '^\s*\[' then array(select jsonb_array_elements_text(v::jsonb)) end kinds
    from (select public._monitor_setting(shop.tenant_id,'b2b_units') v) x
  ), offers as (
    select r.listing_id,r.title,r.category,r.unit,r.min_quantity,r.stock_state,r.sort_order,p.global_id product,
      p.price_super_wholesale,p.price_wholesale,v.*,allowed.keys,
      allowed.keys is null and cardinality(chosen.kinds)>0 filtering,
      public._unit_kind(v.label)=any(chosen.kinds) wanted
    from public._store_public_rows(shop.global_id,
      coalesce(public._store_public_settings(shop.settings)->>'hide_out_of_stock','0')='1') r
    join public.store_listings l on l.global_id=r.listing_id and l.tenant_id=shop.tenant_id
    join public.products p on p.global_id=r.product_id and p.tenant_id=shop.tenant_id
    cross join chosen
    cross join lateral (
      select 'base'::text,r.unit,1::numeric,r.price,null::numeric,null::numeric
      union all
      select u.global_id::text,u.name,u.factor,u.price,u.price_wholesale,u.price_super_wholesale
      from public.product_units u where u.product_id=p.global_id and u.tenant_id=shop.tenant_id
        and u.deleted_at is null and u.factor>0
    ) v(k,label,f,retail,w,s)
    cross join lateral (select public._store_orderable_keys(l.orderable_unit_ids)) allowed(keys)
    where allowed.keys is null or v.k=any(allowed.keys)
  )
  select md5(concat_ws(':',o.listing_id,o.product,o.k,trim_scale(o.f),o.unit)),
    o.listing_id,o.title,o.category,o.k,o.label,o.f,o.unit,o.min_quantity,o.stock_state,
    coalesce(
      case when tier='super_wholesale' and o.s > 0 then o.s end,
      case when tier='super_wholesale' and o.price_super_wholesale > 0 then o.price_super_wholesale*o.f end,
      case when tier in ('wholesale','super_wholesale') and o.w > 0 then o.w end,
      case when tier in ('wholesale','super_wholesale') and o.price_wholesale > 0 then o.price_wholesale*o.f end,
      o.retail
    ), o.sort_order
  from (select f.*,bool_or(coalesce(f.wanted,false)) over (partition by f.listing_id) some_wanted from offers f) o
  where not coalesce(o.filtering,false) or o.wanted or not o.some_wanted
$$;
revoke all on function public._b2b_offers(public.stores,text) from public,anon,authenticated;

-- The catalogue page, plus the promotion of each offer and what a box sold as one piece contains.
do $$ begin
  if to_regprocedure('public._b2b_catalog_005(text,jsonb)') is null then
    alter function public.b2b_catalog(text,jsonb) rename to _b2b_catalog_005;
  end if;
end $$;
revoke all on function public._b2b_catalog_005(text,jsonb) from public,anon,authenticated;
create or replace function public.b2b_catalog(cmd text,payload jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result jsonb; begin
  if public._monitor_closed() then return jsonb_build_object('error','unavailable'); end if;
  result := public._b2b_catalog_005(cmd,payload);
  if jsonb_typeof(result->'items')='array' and jsonb_array_length(result->'items')>0 then
    select result||jsonb_build_object('items',jsonb_agg(i.x
        ||case when m.buy is not null then jsonb_build_object('promo',jsonb_build_object('buy',m.buy,'free',m.free,'ends',m.ends)) else '{}' end
        ||case when i.x->>'key'='base' and p.content_qty>0 then jsonb_build_object('content',jsonb_build_object('qty',p.content_qty,'unit',coalesce(nullif(btrim(p.content_unit),''),'pcs'))) else '{}' end
        order by i.n))
      into result
      from jsonb_array_elements(result->'items') with ordinality i(x,n)
      left join public.store_listings l on l.global_id=(i.x->>'listing')::uuid
      left join public.products p on p.global_id=l.product_id and p.tenant_id=l.tenant_id
      left join lateral public._promo_for(l.tenant_id,l.product_id,i.x->>'key','b2b') m on true;
  end if;
  return result;
end $$;
revoke all on function public.b2b_catalog(text,jsonb) from public,anon;
grant execute on function public.b2b_catalog(text,jsonb) to authenticated;

-- ---- business orders: free lines and product details -----------------------------------------------
-- What the buyer's register needs to add an item it doesn't have. Never the seller's cost. The seller can turn it
-- off (setting b2b_share_details = 0): the item is then added with its name, unit and purchase price only.
create or replace function public._b2b_details(p_tenant uuid,p_listing uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('barcode',p.barcode,
    'barcodes',coalesce((select jsonb_agg(b.barcode order by b.barcode) from public.product_barcodes b
      where b.product_id=p.global_id and b.deleted_at is null and b.barcode is distinct from p.barcode),'[]'),
    'category',p.category,'description',l.description,'base',coalesce(p.unit,'pcs'),'retail',p.price,
    'content',case when p.content_qty>0 then jsonb_build_object('qty',p.content_qty,
      'unit',coalesce(nullif(btrim(p.content_unit),''),'pcs'),'barcode',nullif(btrim(p.content_barcode),'')) end,
    'units',coalesce((select jsonb_agg(jsonb_build_object('name',u.name,'factor',u.factor,'barcode',u.barcode,'retail',u.price) order by u.factor)
      from public.product_units u where u.product_id=p.global_id and u.tenant_id=p_tenant and u.deleted_at is null and u.factor>1),'[]'))
  from public.store_listings l join public.products p on p.global_id=l.product_id and p.tenant_id=l.tenant_id
  where l.global_id=p_listing and l.tenant_id=p_tenant
    and coalesce(public._monitor_setting(p_tenant,'b2b_share_details'),'1')<>'0'
$$;
revoke all on function public._b2b_details(uuid,uuid) from public,anon,authenticated;

do $$ begin
  if to_regprocedure('public._b2b_quote_006(public.b2b_relationships,jsonb,boolean)') is null then
    alter function public._b2b_quote(public.b2b_relationships,jsonb,boolean) rename to _b2b_quote_006;
  end if;
end $$;
revoke all on function public._b2b_quote_006(public.b2b_relationships,jsonb,boolean) from public,anon,authenticated;
create or replace function public._b2b_quote(r public.b2b_relationships,requested jsonb,submitting boolean) returns jsonb
language plpgsql set search_path=pg_catalog,public as $$
declare q jsonb; line jsonb; lines jsonb:='[]'; clean jsonb:=requested; promo record; gift numeric; k text; begin
  -- "Order again" asks for every line of the old order: its free lines are worked out again, never requested.
  if jsonb_typeof(requested)='object' then
    for k in select jsonb_object_keys(requested) loop clean:=clean-md5('free:'||k); end loop;
  end if;
  q:=public._b2b_quote_006(r,clean,submitting);
  if q ? 'error' then return q; end if;
  for line in select x from jsonb_array_elements(q->'lines') x loop
    promo:=null;
    select m.* into promo from public.store_listings l
      cross join lateral public._promo_for(l.tenant_id,l.product_id,line->>'key','b2b') m
      where l.global_id=(line->>'listing')::uuid and l.tenant_id=r.tenant_id;
    if promo.buy is not null then line:=line||jsonb_build_object('promo',jsonb_build_object('buy',promo.buy,'free',promo.free)); end if;
    if not submitting then lines:=lines||jsonb_build_array(line); continue; end if;
    lines:=lines||jsonb_build_array(line||jsonb_strip_nulls(jsonb_build_object('details',public._b2b_details(r.tenant_id,(line->>'listing')::uuid))));
    gift:=trunc(public._promo_free((line->>'ordered')::numeric,promo.buy,promo.free));
    if gift between 1 and 999999 then
      lines:=lines||jsonb_build_array((line-'promo')||jsonb_build_object('offer',md5('free:'||(line->>'offer')),'free_of',line->>'offer',
        'price',0,'minimum',null,'ordered',gift));
    end if;
  end loop;
  return q||jsonb_build_object('lines',lines);
end $$;
revoke all on function public._b2b_quote(public.b2b_relationships,jsonb,boolean) from public,anon,authenticated;

-- 100 ordered items may bring up to 100 free lines.
alter table public.b2b_orders drop constraint if exists b2b_orders_lines_check;
alter table public.b2b_orders add constraint b2b_orders_lines_check check(jsonb_typeof(lines)='array' and jsonb_array_length(lines) between 1 and 200);

create or replace function public._b2b_invoice_receipt() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
declare o public.b2b_orders%rowtype; items jsonb; usd numeric; gifts jsonb; begin
  select * into strict o from public.b2b_orders where id=new.order_id and buyer_id=new.tenant_id;
  select jsonb_agg(jsonb_build_object('offer',x->>'offer','title',x->>'title','unit',x->>'unit',
      'base',x->>'base','factor',x->'factor','price',x->'price','qty',new.quantities->(x->>'offer')) order by n),
    sum((x->>'price')::numeric*(new.quantities->>(x->>'offer'))::int)
    into items,usd from jsonb_array_elements(o.lines) with ordinality l(x,n)
    where (new.quantities->>(x->>'offer'))::int>0 and not x ? 'free_of';
  if coalesce(usd,0)=0 then return new; end if;
  -- Free goods received with this delivery, kept inside the first line: the document's total is unchanged.
  select jsonb_agg(jsonb_build_object('offer',x->>'offer','title',x->>'title','unit',x->>'unit','factor',x->'factor',
      'qty',new.quantities->(x->>'offer')) order by n) into gifts
    from jsonb_array_elements(o.lines) with ordinality l(x,n) where (new.quantities->>(x->>'offer'))::int>0 and x ? 'free_of';
  if gifts is not null then items:=jsonb_set(items,'{0,free}',gifts); end if;
  insert into public.b2b_invoices(receipt,shipment,tenant_id,buyer_id,relationship_id,order_id,customer,supplier,issued,due,lines,total)
    select new.id,new.shipment_id,o.tenant_id,o.buyer_id,r.id,o.id,r.customer,r.supplier,new.happened_at,
      new.happened_at+make_interval(days=>coalesce((o.terms->>'days')::int,0)),items,round(usd,4)
    from public.b2b_relationships r where r.id=o.relationship_id and r.tenant_id=o.tenant_id and r.buyer_id=o.buyer_id;
  if not found then raise exception 'Missing invoice relationship'; end if;
  return new;
end $$;
revoke all on function public._b2b_invoice_receipt() from public,anon,authenticated;

-- ---- online store ------------------------------------------------------------------------------------
alter table public.order_lines add column if not exists promo_buy numeric;
alter table public.order_lines add column if not exists promo_free numeric;
alter table public.order_lines add column if not exists free_qty numeric;

-- The promotion is fixed when the order is placed; confirming fewer items recounts the free ones.
create or replace function public._order_line_promo() returns trigger
language plpgsql security definer set search_path='' as $$
declare m record; begin
  if tg_op='INSERT' then
    select * into m from public._promo_for(new.tenant_id,new.product_id,new.unit_key,'store');
    new.promo_buy:=m.buy; new.promo_free:=m.free;
  end if;
  new.free_qty:=nullif(public._promo_free(coalesce(new.confirmed_qty,new.ordered_qty),new.promo_buy,new.promo_free),0);
  return new;
end $$;
revoke all on function public._order_line_promo() from public,anon,authenticated;
create or replace trigger order_line_promo before insert or update of confirmed_qty on public.order_lines
  for each row execute function public._order_line_promo();

do $$ begin
  if to_regprocedure('public._order_quote_s2(uuid,jsonb)') is null then
    alter function public._order_quote(uuid,jsonb) rename to _order_quote_s2;
  end if;
end $$;
revoke all on function public._order_quote_s2(uuid,jsonb) from public,anon,authenticated;
create or replace function public._order_quote(p_store uuid,p_lines jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare q jsonb; begin
  q:=public._order_quote_s2(p_store,p_lines);
  if jsonb_typeof(q->'lines')='array' and jsonb_array_length(q->'lines')>0 then
    select q||jsonb_build_object('lines',jsonb_agg(l.x||case when m.buy is null then '{}' else
        jsonb_build_object('free_qty',public._promo_free((l.x->>'qty')::numeric,m.buy,m.free)) end order by l.n)) into q
      from jsonb_array_elements(q->'lines') with ordinality l(x,n)
      left join lateral (select f.* from public.stores s cross join lateral
        public._promo_for(s.tenant_id,(l.x->>'product_id')::uuid,l.x->>'unit','store') f
        where s.global_id=p_store and (l.x->>'ok')::boolean) m on true;
  end if;
  return q;
end $$;
revoke all on function public._order_quote(uuid,jsonb) from public,anon,authenticated;

-- Status page of an order: the same as before plus the free pieces.
do $$ begin
  if to_regprocedure('public._order_public_s2(public.orders)') is null then
    alter function public._order_public(public.orders) rename to _order_public_s2;
  end if;
end $$;
revoke all on function public._order_public_s2(public.orders) from public,anon,authenticated;
create or replace function public._order_public(o public.orders) returns jsonb
language sql stable security definer set search_path='' as $$
  select x.j||jsonb_build_object('lines',coalesce((select jsonb_agg(l.v||jsonb_build_object('free_qty',
      (select nullif(d.free_qty,0) from public.order_lines d where d.order_id=o.global_id order by d.line_no offset l.n-1 limit 1)) order by l.n)
    from jsonb_array_elements(x.j->'lines') with ordinality l(v,n)),'[]'))
  from (select public._order_public_s2(o) j) x
$$;
revoke all on function public._order_public(public.orders) from public,anon,authenticated;

-- Running promotions of a public store, one row per unit that can be ordered. Prices and stock stay in the
-- existing catalogue calls, so an older storefront keeps working and a newer one works before this file is run.
create or replace function public.store_public_promotions(p_slug text,p_preview text default null)
returns table(listing_id uuid,unit text,buy_qty numeric,free_qty numeric,ends_at timestamptz)
language sql stable security definer set search_path='' as $$
  select r.listing_id,v.k,m.buy,m.free,m.ends
  from public._store_public_store(p_slug,p_preview) s
  cross join lateral public._store_public_rows(s.global_id,false) r
  join public.store_listings l on l.global_id=r.listing_id
  cross join lateral (select 'base' union all select u.global_id::text from public.product_units u
    where u.product_id=r.product_id and u.tenant_id=s.tenant_id and u.deleted_at is null) v(k)
  cross join lateral (select public._store_orderable_keys(l.orderable_unit_ids)) allowed(keys)
  cross join lateral public._promo_for(s.tenant_id,r.product_id,v.k,'store') m
  where (allowed.keys is null or v.k=any(allowed.keys))
    and exists(select from public.product_promotions x where x.tenant_id=s.tenant_id and x.product_id=r.product_id and x.deleted_at is null)
$$;
revoke all on function public.store_public_promotions(text,text) from public;
grant execute on function public.store_public_promotions(text,text) to anon,authenticated;

-- ---- the monitor's browser may not act on trading or online orders ----------------------------------
create or replace function public._monitor_no_write() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if public._monitor_closed() then raise exception 'monitor_denied'; end if;
  return coalesce(new,old);
end $$;
revoke all on function public._monitor_no_write() from public,anon,authenticated;
do $$ declare t text; begin
  foreach t in array array['b2b_profiles','b2b_relationships','b2b_orders','b2b_order_events','b2b_allocations','order_events'] loop
    execute format('create or replace trigger monitor_no_write before insert or update or delete on public.%I
      for each row execute function public._monitor_no_write()',t);
  end loop;
end $$;

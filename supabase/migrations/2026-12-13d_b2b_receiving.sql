-- 007. Keep the original lifecycle and require the inventory-aware path for dispatch.
alter table public.b2b_order_events add column if not exists shipment_id uuid references public.b2b_order_events(id);
alter table public.b2b_order_events add column if not exists shortages jsonb not null default '{}';
create unique index if not exists b2b_receipt_once on public.b2b_order_events(shipment_id) where shipment_id is not null;

do $$ begin
  if to_regprocedure('public._b2b_trade_006(text,jsonb)') is null then
    alter function public.b2b_trade(text,jsonb) rename to _b2b_trade_006;
  end if;
end $$;
revoke all on function public._b2b_trade_006(text,jsonb) from public,anon,authenticated;

create or replace function public.b2b_trade(cmd text,payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  result jsonb;
  receipts jsonb;
begin
  if cmd='ship' then return jsonb_build_object('error','upgrade'); end if;
  result := public._b2b_trade_006(cmd,payload);
  if cmd='detail' and result ? 'id' then
    select coalesce(jsonb_object_agg(shipment_id,jsonb_build_object('event',id,'shortages',shortages)),'{}')
      into receipts from public.b2b_order_events
      where order_id=(result->>'id')::uuid and action='receive' and shipment_id is not null;
    result := result || jsonb_build_object('receipts',receipts);
  end if;
  return result;
end $$;
revoke all on function public.b2b_trade(text,jsonb) from public,anon;
grant execute on function public.b2b_trade(text,jsonb) to authenticated;

create or replace function public.b2b_fulfill(cmd text,payload jsonb)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  me uuid := auth.uid();
  req uuid := (payload->>'request')::uuid;
  rel uuid := (payload->>'id')::uuid;
  oid_order uuid := (payload->>'order')::uuid;
  o public.b2b_orders%rowtype;
  dispatch public.b2b_order_events%rowtype;
  ev public.b2b_order_events%rowtype;
  result jsonb;
  sig text := md5(cmd||payload::text);
  memo text := nullif(trim(payload->>'note'),'');
  line jsonb;
  item jsonb;
  offer text;
  why text;
  sent int;
  qty int;
  updated jsonb := '[]';
  delta jsonb := '{}';
  missing jsonb := '{}';
begin
  if me is null or req is null or cmd is null or cmd not in ('ship','receive') or length(memo)>500
    then return jsonb_build_object('error','invalid'); end if;
  perform 1 from public.b2b_relationships where id=rel and me in (tenant_id,buyer_id) for update;
  if not found then return jsonb_build_object('error','unavailable'); end if;
  select * into o from public.b2b_orders where id=oid_order and relationship_id=rel
    and me=case when cmd='ship' then tenant_id else buyer_id end for update;
  if not found then return jsonb_build_object('error','unavailable'); end if;
  select * into ev from public.b2b_order_events where tenant_id=me and request_id=req;
  if found then
    if ev.fingerprint is distinct from sig or ev.order_id<>o.id or ev.action<>cmd then
      return jsonb_build_object('error','stale'); end if;
    return jsonb_build_object('order',o.id,'event',ev.id,'revision',ev.revision,'state',ev.state,'replayed',true);
  end if;
  if cmd='ship' then
    result := public._b2b_trade_006(cmd,payload);
    if result ? 'error' then return result; end if;
    select * into strict ev from public.b2b_order_events where tenant_id=me and request_id=req;
    return result || jsonb_build_object('event',ev.id);
  end if;
  -- A shipment can be counted after the relationship closes, including a total loss.
  if o.revision is distinct from (payload->>'revision')::int then return jsonb_build_object('error','stale'); end if;
  select * into dispatch from public.b2b_order_events where id=(payload->>'shipment')::uuid
    and action='ship' and order_id=o.id and tenant_id=o.tenant_id;
  if not found then return jsonb_build_object('error','unavailable'); end if;
  if exists(select 1 from public.b2b_order_events where shipment_id=dispatch.id) then
    return jsonb_build_object('error','stale'); end if;
  if jsonb_typeof(payload->'lines') is distinct from 'object' or
     (select count(*) from jsonb_each(payload->'lines'))<>jsonb_array_length(o.lines) then
    return jsonb_build_object('error','invalid'); end if;
  for line in select value from jsonb_array_elements(o.lines) loop
    offer := line->>'offer';
    item := payload->'lines'->offer;
    sent := (dispatch.quantities->>offer)::int;
    if sent is null or coalesce(item->>'qty','') !~ '^[0-9]{1,6}$' then
      return jsonb_build_object('error','invalid'); end if;
    qty := (item->>'qty')::int;
    if qty>sent or qty+(line->>'received')::int>(line->>'shipped')::int then
      return jsonb_build_object('error','excess'); end if;
    if qty<sent then
      why := item->>'reason';
      if why is null or why not in ('damaged','missing','rejected','other') or (why='other' and memo is null)
        then return jsonb_build_object('error','reason_required'); end if;
      missing := missing || jsonb_build_object(offer,jsonb_build_object('qty',sent-qty,'reason',why));
    end if;
    delta := delta || jsonb_build_object(offer,qty);
    updated := updated || jsonb_build_array(line || jsonb_build_object('received',(line->>'received')::int+qty));
  end loop;
  -- Keep the fulfillment state independent so that a backorder remains shippable.
  update public.b2b_orders set lines=updated,revision=revision+1 where id=o.id returning * into o;
  insert into public.b2b_order_events(tenant_id,order_id,revision,action,state,actor,note,quantities,
    shipment_id,shortages,request_id,fingerprint)
    values(me,o.id,o.revision,'receive',o.state,'buyer',memo,delta,dispatch.id,missing,req,sig) returning * into ev;
  return jsonb_build_object('order',o.id,'event',ev.id,'revision',o.revision,'state',o.state);
exception when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
  return jsonb_build_object('error','invalid');
  when unique_violation then return jsonb_build_object('error','stale');
end $$;
revoke all on function public.b2b_fulfill(text,jsonb) from public,anon;
grant execute on function public.b2b_fulfill(text,jsonb) to authenticated;

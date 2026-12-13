select
  has_function_privilege('authenticated','public.b2b_fulfill(text,jsonb)','execute')
  and not has_function_privilege('anon','public.b2b_fulfill(text,jsonb)','execute') as fulfillment_access,
  not has_function_privilege('authenticated','public._b2b_trade_006(text,jsonb)','execute')
  and not has_function_privilege('anon','public._b2b_trade_006(text,jsonb)','execute') as legacy_private,
  has_function_privilege('authenticated','public.b2b_trade(text,jsonb)','execute')
  and not has_function_privilege('anon','public.b2b_trade(text,jsonb)','execute') as orders_access,
  (select indisunique and indisvalid from pg_index where indexrelid='public.b2b_receipt_once'::regclass) as single_receipt,
  (select relrowsecurity from pg_class where oid='public.b2b_order_events'::regclass) as event_rls;

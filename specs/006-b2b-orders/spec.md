# 006 · Business orders

Production migration applied on 2026-12-13 after 004 and 005. All five database checks passed. Server and desktop release and two-shop validation remain pending.

## Workflow

In Settings → Online store → Business connections, open an active supplier’s private catalog. Enter whole sale units, review minimums and send the cart. Both businesses see the same order and event history. A repeat order replaces the cart using fresh offers and needs separate submission.

- The quote rechecks both commerce flags, the seller’s license, store, availability, unit prices, relationship revision, and minimums. Maximum 100 lines. The order keeps the submitted total and agreed terms. Credit is informational.
- Pending orders allow buyer cancellation, seller rejection or seller confirmation. The confirmation accepts up to the requested quantity per line. A reduction leaves the difference visible in the ordered and confirmed quantities. Only confirmed quantities can ship.
- Record one dispatch at a time. Each short line must explicitly carry a backorder or cancellation decision. Reductions, partial shipments, rejection and cancellation require a reason. Sellers may cancel outstanding quantities without changing prior dispatches.
- Pending orders expire at the store deadline (default 24 hours), recorded on next access. Closing a connection preserves history and cancellation or rejection, and blocks new commitments.
- No stock reservation, inventory movement, receiving, ledger entry or invoice occurs here. Receiving and accounting belong to phases 007 and 008.

## Access and retries

Authenticated businesses use b2b_trade. Both tables have RLS and no direct client grants. The server requires store management, party view/edit and order view. Writes require order management. Submit and repeat also require purchase edit. Local logs identify staff. The shared history identifies businesses.

The relationship lock serializes changes. Order revisions reject stale actions. A request ID protects retries of the same payload. The UI remembers IDs while mounted. After an interrupted submission or restart, refresh the list before sending again.

## Rollout and verification

1. Apply [the migration](../../supabase/migrations/2026-12-13c_b2b_orders.sql) in one transaction after 005.
2. Run [the read-only checks](../../supabase/checks/2026-12-13c_b2b_orders_checks.sql). All five fields should be true.
3. Release the updated server and desktop together. Test with two authorized shops and a third unrelated account. Submit ten units, confirm eight, ship five and backorder three, then cancel the outstanding three. Verify both histories match and the third account has no access.
4. Change the supplier price and repeat. Verify the new price appears before sending. Check unchanged inventory and balances. If rollout is paused, disable access to the RPC and preserve the order tables and event history.

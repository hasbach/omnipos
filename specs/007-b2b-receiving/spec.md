# 007 · Goods receiving and inventory

Production migration applied on 2026-12-13 after Phase 006. All five checks passed after commit. App release and two-shop validation are pending.

## Workflow

Open Settings → Online store → Business connections → View orders. Both sides can inspect shipment and receipt history.

- The seller records each dispatch separately. The register validates the listing and product against the offer key, checks available tracked stock across all units of each SKU and deducts the shipped base units. Confirmation alone reserves nothing.
- The buyer chooses **Count shipment**. The draft starts with shipped quantities. Set rejected or missing lines to zero. Every shortage requires a reason. Other requires a note. Select a tracked local product by name or barcode with a matching base unit for each positive count. Check the conversion and product before confirming. Product choices remain local.
- One final receipt per shipment records accepted quantities, individual shortages, the shared note and actor. Receive subsequent dispatches separately. Outstanding backorders remain shippable. Shipped goods can still be counted after relationship closure. Previous Phase 006 dispatches are eligible for receipt without retroactive seller deductions.
- No automatic acceptance, invoice, payment, costing change or balance entry. Phase 008 must avoid moving these quantities a second time. There is no receipt edit or reversal workflow in this phase.

## Posting and recovery

Stock actions require order management, product viewing and stock adjustment permissions in addition to connection access. Buyers need purchase edit. Bundles and untracked products are excluded.

Each POS saves a tenant-scoped job before requesting the cloud event. Cloud revisions, request IDs and one receipt per shipment protect replay. SQLite claims the returned event and writes products, stock adjustments and the audit entry together. Stock adjustments reference event and order IDs. The normal product sync transports updated stock. A second register must not replay another register's job.

If the cloud response is lost, refresh the order list on the originating register and choose **Retry saved action**. This resends the exact saved request. A pending dispatch blocks another local dispatch of the same product. Resolve pending jobs before tenant reset. If a product was deleted or its base unit changed during posting, restore the original product identity and unit before retrying. Cloud and local changes can be temporarily out of step. A lost register or concurrent edits on independent offline registers require stock reconciliation.

## Rollout

1. Apply [007](../../supabase/migrations/2026-12-13d_b2b_receiving.sql) in a single transaction after 006. It makes the previous trade function private and routes dispatch through the new function. Older clients can no longer dispatch. Do not reapply 006 over 007.
2. Run [the checks](../../supabase/checks/2026-12-13d_b2b_receiving_checks.sql) and confirm all five values are true. Release the matching server and desktop together.
3. With two test shops, ship two cartons of twelve. Verify seller stock drops by 24. Count one carton damaged and one accepted. Verify buyer stock rises by 12, both histories agree, repeated submission adds nothing, and invoice totals and balances stay unchanged. Verify a third shop cannot access the shipment.

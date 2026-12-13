# 009 · Supply-chain commerce

Production migration applied on 2026-12-13 after Phase 008. All five checks passed after commit. Server and desktop releases and live multi-business testing are pending.

## Working across businesses

Open Settings → Online store → Business connections. Each tenant joins with its own business code. Request access from a supplier, approve buyers and link the corresponding local supplier and customer records. Use two independent connections for reciprocal trade. A shop can buy from one partner and sell to another without exposing either partner to the other.

- **View activity and roles** shows submitted, confirmed and backordered orders and shipments awaiting receipt for active connections. Refresh after trading. Order and shipment counts use different units. A backordered order can also have an outstanding shipment.
- Choose zero or more roles from manufacturer, importer, distributor, wholesaler, retailer, service provider and other. Only active direct partners see them. Roles are descriptive. The existing permissions, licensing, commerce flag, relationship, catalog sharing and price terms continue to govern access.
- Filter connections by name, direction or active partner role. Each connection retains its own account, prices, orders and history. Filtering keeps open carts mounted. Refreshing the connections list resets the working view.
- **Received goods for resale** is available for a selected wholesale or hybrid store. The report groups completed B2B stock movements on this register by local SKU and base unit. It shows the current product stock separately because other sales, returns and adjustments can change it. Cumulative movements do not trace individual lots. Older registers that discarded completed movement details cannot reconstruct those totals.
- Create an unpublished draft against the existing local product. Review local units and prices in the product editor before publishing. Share the store only with intended buyers. A hybrid store can expose a published listing to retail customers. Existing listings, prices and stock are never overwritten by draft creation.

## Implementation and verification

[Migration](../../supabase/migrations/2026-12-13f_b2b_network.sql) adds role metadata and an authenticated network function to the existing Phase 004–008 model. Profiles start empty. Revision checks prevent concurrent role edits from overwriting each other. The function returns the caller's own roles and per-relationship activity, without exposing another business's connections, private codes, stock or financial details. The resale report runs locally and uses the existing store listing service.

1. Apply the migration in one transaction after Phase 008. Run the [five read-only checks](../../supabase/checks/2026-12-13f_b2b_network_checks.sql). All values must be true.
2. Release matching server and desktop versions together. Verify separate shops can operate as both buyer and supplier with disjoint business codes and independently configured prices. Check that unrelated accounts cannot view orders or invoices. End one connection and refresh to verify the other relationships still work.
3. Test the water example with a local product whose base unit is a carton. Order 100 at USD 3, ship 95 and accept 93. Check the invoice for USD 279 and stock increase of 93. Prepare the intermediary's own listing, set its price, publish and ship 20 onward. With zero opening stock and no other movements, 73 remain. Verify the upstream supplier cannot read the onward sale.

[PostgreSQL tests](../../tests/commerce-sql.test.ts) exercise five independent tenants with four successive relationships plus a reverse connection. [Register tests](../../tests/commerce-store.test.ts) exercise actual SQLite inventory, tenant isolation, draft creation and onward shipping with a simulated cloud endpoint.

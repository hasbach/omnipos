# 004 Business relationships

## Scope

A business can sell to one partner and buy from another, or trade in both directions with the same partner. Each direction has independent terms and needs separate approval. A code identifies a supplier for a request. It never grants access to prices, inventory, transactions or another tenant's customer records.

Commerce must be enabled and synced. In Settings → Online store → Business connections, staff with store.manage, parties.view and parties.edit choose Manage connections and create a business code once. The buyer enters the supplier's code. The supplier refreshes, independently verifies the buyer and approves or declines. A buyer may withdraw while pending. Either side may close an active relationship. A new request after closure or rejection clears old terms and links and requires new approval.

Terms record the seller's price level, minimum order in USD, credit ceiling in USD (zero means no B2B credit) and payment days. They do not override local POS pricing, credit limits, stock or balances. Phase 005 must validate active membership and terms on the server before sharing any private catalog data. Do not open wholesale stores publicly.

Each side explicitly selects an existing synced customer (seller) or supplier (buyer). This avoids merging accounts by phone or name. A missing record should be created through the existing customer or supplier screen and synced first. Link changes are private. Never use a stored party reference without rechecking tenant, role and deletion status.

## Deployment and verification

1. Run the additive migration in supabase/migrations/2026-12-13_b2b_connections.sql in staging. No service key is needed in the application. The RPC uses the authenticated tenant. The local server checks staff permissions.
2. Run node node_modules/tsx/dist/cli.mjs --test tests/b2b-connections.test.ts and the project regression suite. Verify the staging database has the same grants and tenant identity mapping as the fixture.
3. With two test tenants follow the flow above, including a concurrent decision from another register. Refresh after conflicts or timeouts. Check both sides see terms and only their own links. Check a third tenant sees neither relationship nor terms.
4. Disconnect the network and confirm the connection panel reports unavailability while ordinary POS still works. No cross-business decision is queued offline.
5. Before production, test the tenant reset workflow against shared data and establish retention rules. Closing a relationship retains its last terms until another request. No trading history or orders are created here.

This change introduces no local database migration. Reverting the UI and server leaves the cloud records intact. Existing wholesale storefront restrictions stay in force.

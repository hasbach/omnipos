# 008 · Business accounts

Production migration applied on 2026-12-13 after Phase 007. No outstanding legacy shipments were found. All five checks passed after commit. Desktop and server release and live two-shop validation are pending.

## Invoicing

Use Settings → Online store → Business connections → Business account. Link and sync each business’s customer or supplier before trading. Both parties see the same receipt reference, agreed USD prices, quantities, invoice amount, payment history, due date and outstanding amount.

The supported relationship policy is invoice on receipt. New orders snapshot the policy. Each new confirmed receipt with a positive accepted value creates one shared obligation with separate sale and purchase IDs. The due date uses the order's agreed number of days from receipt. A total loss creates no invoice. Shortages and unshipped quantities are excluded. No prior receipts are billed retroactively.

## Local accounting

1. On the register that dispatched the goods, open the supplier's customer account and choose **Post to local ledger**. On the receiving register, post the buyer's purchase in the same way.
2. Verify the local party, shared amount and unpaid balance. Each side uses its own stock event, product mapping and transaction ID. The cost of sales uses the dispatch snapshot. Purchase lines use accepted unit prices converted to base units. Posting records a local invoice on the posting date and preserves the original issue and due dates in its notes. No additional stock movement or weighted-average cost update occurs.
3. After a real USD cash or card payment, the buyer selects the invoice and reports the amount. The seller confirms receipt or declines the report. One pending report per invoice is supported. Only accepted amounts reduce shared debt. Split a payment across invoices by reporting each allocation separately. This feature does not transfer funds.
4. Refresh and post accepted payments on both original registers. Do not also record the same payment as an independent balance collection. The shared account updates before local posting. Local party balances can include unrelated activity. A settled invoice receives an archived payment and the balance baseline changes by the difference in invoice effect. Each side can retry posting safely.
5. Review the outstanding and overdue totals across all pages, with aging split at 30, 60 and 90 days. Refresh after any timeout. A stale revision or changed counterparty requires review.

Store, party, order, invoice, purchase and cash flow permissions are enforced by the server. Local ledger posting also requires invoice and purchase edit access. Shared invoices are protected against ordinary edit, deletion and refund paths. A coordinated return or reversal workflow, alternative invoicing policies, automatic acceptance, credit enforcement and payment gateways are outside this implementation.

## Rollout and checks

- Confirm Phase 007 is present. Reconcile any shipments from older builds first. Those registers did not retain the SKU and cost snapshots required for posting. Keep the original register and its local database available until all payments have been posted.
- Apply [the migration](../../supabase/migrations/2026-12-13e_b2b_accounting.sql) in a transaction. Run [the checks](../../supabase/checks/2026-12-13e_b2b_accounting_checks.sql) and verify all five values are true. Release the matching server and desktop together.
- Test with two linked shops. Dispatch three cases, accept two at USD 29.50 each and verify both sides show USD 59. Post both invoices, report USD 20, decline it and verify USD 59 remains. Re-report and accept it. Verify USD 39 remains on both sides and post locally. Settle the day and post the final USD 39 after confirmation. Both invoice balances should reach zero. Verify unchanged stock throughout accounting and no duplicate entries on retry. Confirm a third shop cannot read either account.
- Automated coverage is in [the database tests](../../tests/commerce-sql.test.ts) and [the server tests](../../tests/commerce-store.test.ts).

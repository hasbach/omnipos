# Supply chain demonstration

The seed in `scripts/demo-supply-chain.sql` is for four designated training tenants. Fill all four UUID placeholders from a verified tenant list before running it. Confirm which retail account is intended. Two accounts have the same display name. The script requires a fresh transaction history, no prior partner links, and no preassigned roles for each tenant. The existing retail storefront at Test Store stays separate from the training catalog. A second run aborts.

| Business | Role | Buys from | Purchase tier |
|---|---|---|---|
| Demo Business | Manufacturer | — | — |
| Test Store | Super wholesaler | Demo Business | Super wholesale |
| test2 store | Wholesaler | Test Store | Wholesale |
| my test store | Retailer | test2 store | Retail |

Super wholesale is a relationship price tier. Test Store has the wholesaler profile role. Each training store is a draft. The three wholesale catalogs are shared only with the next business in the table. The sample invoices are independent training history. They do not claim that a B2B shipment has already taken place.

## Walkthrough

1. Check both licenses, then sign in online on an updated register for each business. Use separate sessions. Wait for sync and check that the training products are present. Each business gets 120 products, a case of 12 for each product, and 600 documents over 30 days. The cash flow includes a $200 opening float and a $25 delivery charge.
2. From Test Store, open the private catalog of Demo Business. Choose a case of coffee, check the minimum and place an order above $10. Confirm the order at Demo Business, ship part, then receive it at Test Store. Verify the stock increase, outstanding quantity and matching invoice. Finish the remaining shipment.
3. Record a partial payment and verify the remaining balance on both accounts. Use received goods to prepare a resale draft. Repeat the order cycle downstream for the wholesaler and retailer. Keep any public storefront separate.
4. On the retailer register, ring up a cash sale, an on-account sale and a purchase under the signed-in operator. Compare the monitor against the invoices. Cash and credit split the sale by payment coverage. Card and store credit appear under other tenders. Refunds and purchases are separate. Cash flow in and out summarize cash-flow entries. Expected balances include cash tenders and use the most recent cash count for the drawer.
5. Transfer money from the drawer into a savings account. Check that the drawer falls and savings rises by the transfer amount, with no added sales. Wait for the updated register to publish its snapshot. The web monitor displays the register date and snapshot time. An older register can supply invoice history but cannot provide the expected account balances.

## Administration

The maintenance migration requires the earlier commerce migrations. Both dashboards prompt for a fresh super-admin login. Password changes update the cloud login and the mirrored bcrypt hash. A disconnected register retains its previous offline copy until it signs in online. Cloud session revocation does not instantly invalidate already issued access tokens.

Deletion requires the exact email. Storage cleanup precedes the database transaction, so a failure after file removal may require a retry and does not restore removed images. Independent partner invoices, offline databases and backups remain. Use a disposable tenant for deletion testing. Never give customers the super-admin credentials.

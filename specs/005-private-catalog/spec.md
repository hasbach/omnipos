# 005 Private wholesale catalog

## Seller and buyer

In Settings → Online store → Business connections, open an approved buyer. A supplier with a valid online license can preview the published products of their private wholesale store or an active hybrid store. A wholesale store remains closed to public visitors and can stay in draft. Both parties need commerce enabled and synced.

Preview before sharing. An exception applies only to the selected buyer, product listing and unit. Changing the pack size invalidates that price. The Share catalog action covers all published items, including future additions, regardless of the current search. Stop sharing blocks subsequent reads and keeps prices. Closing the relationship clears access and exceptions. A buyer must refresh connections after the supplier changes the relationship revision.

The buyer can search by product, category or unit and enter whole quantities across pages. The estimate combines packs and loose units when checking each product minimum. Closing the catalog or refreshing connections discards the estimate. No order, stock movement, invoice or credit posting occurs. Phase 006 must revalidate the relationship, unit, quantity, pricing, minimums and availability when submitting. Reordering from past B2B orders depends on that order history.

## Pricing and access

Prices are USD per selected unit. Use the buyer exception first, then the agreed POS tier. For super-wholesale, prefer the unit's super price, then the product super price times factor, then the equivalent wholesale steps, then retail for that unit. A nonpositive tier price is unset. Only a positive final price appears to the buyer. Never send the buyer the seller's tier breakdown, costs, exact stock or other customers' prices.

The app requires store.manage, parties.view and parties.edit. Changes require store.publish, and price changes also require products.edit. Supabase checks the authenticated business, relationship direction and revision. No private access is granted through a public slug. Viewing works online only. Revocation prevents subsequent reads and cannot erase an already downloaded view.

## Release checks

1. Use the first statement of supabase/checks/2026-12-13b_b2b_catalog_checks.sql to confirm prerequisites.
2. Apply supabase/migrations/2026-12-13b_b2b_catalog.sql in a transaction, then run the second check. Existing relationships default to private.
3. Validate with two test shops and a third unrelated account. Check a pack-specific exception, search, mixed-unit minimums, stopping sharing, closing and reapproval. Confirm the anonymous retail catalog still uses retail prices.
4. The application and migration can be rolled out separately. Older clients ignore the new fields. Until migration, catalog requests fail closed. Keep the tables and terms if reverting the client.

# Purchasing and receiving

## Manual supplier invoice

1. Choose **New purchase** in Purchases or Invoices. Enter any known supplier, lines, prices, discounts and reference. For an incomplete invoice, choose **Save draft & close**. Closing an edited new purchase using the editor's close control also saves it.
2. Find it under **Open purchases** on either page, independently of the posted invoice date filter. Choose **Continue**. Drafts belong to this business on the same POS server and survive a restart. Save before shutting down the application.
3. Verify quantities, units, prices, tax and planned payments. Choose **Finalize purchase**. The document is now read-only and **Awaiting receipt**. Close it if the shipment has not arrived.
4. When the goods arrive, choose **Review and receive**. If counts differ, **Reopen draft** to correct them, then finalize again. Manual receiving covers the whole reviewed invoice. Enter a separate purchase for a later shipment.
5. Choose **Mark received** and confirm once. This posts the purchase at receipt time, updates stock and purchase costs, applies the entered payments and updates the supplier balance. Only posted purchases go to the invoice list, reports and normal transaction sync.

To abandon an unposted draft, use **Discard draft** and confirm. A finalized document must first be reopened. Changes from another terminal invalidate stale copies. Refresh the list before continuing. Previously posted invoices keep the earlier edit and status controls.

## Connected businesses

Open **B2B Trading** in the desktop sidebar. Under **My suppliers**, use **Supplier catalogs** to order, **Purchase drafts** to resume a cart, **Purchase orders** for order history and **Incoming shipments** to receive goods. Under **My buyers**, use **Incoming orders** to confirm or reject orders, **Confirmed orders** to review them, and **Prepare shipments** to dispatch. **Backorders** shows deferred quantities. **All buyer orders** includes completed and cancelled orders.

**Connections & agreements** handles invitations, pricing, private catalog sharing and customer or supplier account links. The existing **Settings → Online store → Business connections** path remains available.

### Dashboard notifications

The desktop Overview and Trading dashboard show the following shortcuts. Pick a partner in an order queue, then open the order. Invoice alerts open the relevant document in the partner account.

| Shortcut | What it counts |
| --- | --- |
| Incoming orders | Buyer orders still awaiting your confirmation and within their expiry window |
| Incoming shipments | Individual shipments you have yet to receive, including partial deliveries |
| Prepare shipments | Confirmed and backordered orders you can dispatch |
| Overdue invoices | Unpaid invoices past their due time, including amounts owed to and by you |
| Payments awaiting confirmation | Payment reports from buyers awaiting your decision as supplier |

The sidebar total counts actions, so an overdue invoice with an unconfirmed payment can contribute twice. Open **Business accounts** for the full statement. Financial shortcuts require permission to view invoices, purchases and cash flow. The dashboard checks activity every 90 seconds while visible, after trading actions and when returning to the app after 30 seconds. Use **Refresh** for an immediate check. A dash indicates unavailable or loading data.

### Order and invoice handling

Use **Business connections** for orders placed through a private catalog. A submitted order is durable and visible to the trading partner. Confirmation does not reserve or move stock. Each seller dispatch reduces seller stock. The buyer counts each shipment separately. Only accepted quantities enter buyer stock. A positive accepted value creates a shared invoice. A full rejection creates none.

Choose **Post to local ledger** in the business account on the corresponding register to record the local invoice without moving stock again. Never duplicate that shipment as a manual purchase.

### Save and resume B2B work

- In **Business connections**, open a supplier catalog and enter quantities. The cart and order note save as you edit. Choose **Save & close** before leaving, then **Resume cart** on that connection. Review current offers and use **Use current price** for changed prices. Submit sends the order to the supplier. If submission fails, check the order list before changing the cart. An unchanged retry uses the same request ID.
- On the order, open an uncounted shipment. Check the prefilled quantities, match accepted items to inventory, enter reasons for shortages and add a note. You can save incomplete counts, including blank quantities. **Save & close** leaves stock and invoices untouched. Open the same order and choose **Resume count** to finish. A deleted or incompatible product needs a new match. **Receive** requires complete entries and confirmation.
- Drafts are private to the business and signed-in operator on this register. There is one cart per supplier connection and one count per shipment. They are stored in the local POS database and do not travel through GitHub or cloud sync. Wait for the saved message before shutting down. If another window changes a draft, reopen the screen. Discard removes the draft after confirmation.
- A successful submission clears its cart. A successful receipt clears counts for that shipment. If a receipt is pending, use the existing retry action to finish the original operation.

# Purchasing and receiving

## Manual supplier invoice

1. Choose **New purchase** in Purchases or Invoices. Enter any known supplier, lines, prices, discounts and reference. For an incomplete invoice, choose **Save draft & close**. Closing an edited new purchase using the editor's close control also saves it.
2. Find it under **Open purchases** on either page, independently of the posted invoice date filter. Choose **Continue**. Drafts belong to this business on the same POS server and survive a restart. Save before shutting down the application.
3. Verify quantities, units, prices, tax and planned payments. Choose **Finalize purchase**. The document is now read-only and **Awaiting receipt**. Close it if the shipment has not arrived.
4. When the goods arrive, choose **Review and receive**. If counts differ, **Reopen draft** to correct them, then finalize again. Manual receiving covers the whole reviewed invoice. Enter a separate purchase for a later shipment.
5. Choose **Mark received** and confirm once. This posts the purchase at receipt time, updates stock and purchase costs, applies the entered payments and updates the supplier balance. Only posted purchases go to the invoice list, reports and normal transaction sync.

To abandon an unposted draft, use **Discard draft** and confirm. A finalized document must first be reopened. Changes from another terminal invalidate stale copies. Refresh the list before continuing. Previously posted invoices keep the earlier edit and status controls.

## Connected businesses

Use **Business connections** for orders placed through a private catalog. A submitted order is durable and visible to the trading partner. Confirmation does not reserve or move stock. Each seller dispatch reduces seller stock. The buyer counts each shipment separately. Only accepted quantities enter buyer stock. A positive accepted value creates a shared invoice. A full rejection creates none.

Choose **Post to local ledger** in the business account on the corresponding register to record the local invoice without moving stock again. Never duplicate that shipment as a manual purchase. The unsubmitted catalog selection and unfinished shipment count are temporary. Return to a submitted order to start the count again.

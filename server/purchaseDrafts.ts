import { db } from './db.js';
import { ValidationError } from './errors.js';

// Local IDs (including units and cash accounts) only have meaning on this POS server.
// Keep unfinished documents out of the posting, sync and settlement tables.
export function setupPurchaseDrafts(app:any, authenticate:any, postTransaction:Function) {
  db.exec(`CREATE TABLE IF NOT EXISTS purchase_drafts(
    id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','finalized','received')),
    revision INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL, total REAL,
    transaction_id INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS purchase_queue ON purchase_drafts(tenant_id,state,updated_at)`);
  const find=db.prepare('SELECT * FROM purchase_drafts WHERE tenant_id=? AND id=?');
  const get=(tenant:number,id:number)=>{
    const row=find.get(tenant,id) as any;
    return row && {...row,data:JSON.parse(row.data)};
  };
  const stale=(res:any)=>res.status(409).json({error:'Purchase changed. Refresh and reopen it.'});
  app.get('/api/purchase-drafts',authenticate,(req:any,res:any)=>{
    res.json(db.prepare(`SELECT id,revision,state,updated_at,total,
      json_extract(data,'$.reference') reference,json_extract(data,'$.partyId') partyId,
      json_array_length(data,'$.lines') line_count
      FROM purchase_drafts WHERE tenant_id=? AND state!='received' ORDER BY updated_at DESC,id DESC`)
      .all(req.session.tenantId));
  });
  app.get('/api/purchase-drafts/:id',authenticate,(req:any,res:any)=>{
    const row=get(req.session.tenantId,Number(req.params.id));
    if(!row||row.state==='received')return res.status(404).json({error:'Purchase no longer pending.'});
    res.json(row);
  });
  app.post('/api/purchase-drafts',authenticate,(req:any,res:any)=>{
    const tenant=req.session.tenantId;
    const {id,revision,data}=req.body||{};
    if(!data||!Array.isArray(data.lines)||!Array.isArray(data.payments)||
      !data.lines.every((l:any)=>l && Number.isInteger(l.product_id)&&Number.isFinite(l.quantity)&&Number.isFinite(l.unit_price)&&typeof l.name==='string'&&l.discount)||
      !data.payments.every((p:any)=>p&&Number.isFinite(p.amount)&&typeof p.method==='string')||
      typeof data.reference!=='string'||typeof data.notes!=='string'||!data.globalDiscount||!data.globalTax||
      typeof data.entryCurrency!=='string'||!Number.isFinite(data.rate)||data.rate<=0)
      return res.status(400).json({error:'Invalid purchase draft.'});
    const json=JSON.stringify(data);
    if(id!=null){
      const result=db.prepare(`UPDATE purchase_drafts SET data=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE tenant_id=? AND id=? AND revision=? AND state='draft'`).run(json,tenant,id,revision);
      if(!result.changes)return stale(res);
      return res.json(get(tenant,id));
    }
    const created=db.prepare('INSERT INTO purchase_drafts(tenant_id,data) VALUES (?,?)').run(tenant,json);
    res.json(get(tenant,Number(created.lastInsertRowid)));
  });
  app.post('/api/purchase-drafts/:id/:action',authenticate,(req:any,res:any)=>{
    const tenant=req.session.tenantId;
    const row=get(tenant,Number(req.params.id));
    const action=req.params.action;
    if(!row)return res.status(404).json({error:'Purchase not found.'});
    if(action==='receive' && row.state==='received')
      return res.json({id:row.transaction_id,success:true,alreadyReceived:true});
    if(row.revision!==req.body?.revision||row.state==='received')return stale(res);
    if(action==='reopen' && row.state==='finalized'){
      db.prepare("UPDATE purchase_drafts SET state='draft',revision=revision+1,total=NULL,updated_at=CURRENT_TIMESTAMP WHERE tenant_id=? AND id=?").run(tenant,row.id);
      return res.json(get(tenant,row.id));
    }
    if(action==='discard' && row.state==='draft'){
      db.prepare("DELETE FROM purchase_drafts WHERE tenant_id=? AND id=? AND state='draft'").run(tenant,row.id);
      return res.json({success:true});
    }
    if(!((action==='finalize'&&row.state==='draft')||(action==='receive'&&row.state==='finalized')))return stale(res);
    const d=row.data;
    if(d.newPayAmount>0 || d.payments.some((p:any)=>!p.removed && (p.amount<=0 ||
      !Number.isFinite(p.exchange_rate)||p.exchange_rate<=0||typeof p.currency!=='string')))
      return res.status(400).json({error:'Check the pending payment, amounts and exchange rates.'});
    if(!Number.isInteger(d.partyId)||!db.prepare("SELECT 1 FROM stakeholders WHERE id=? AND tenant_id=? AND type='supplier' AND deleted_at IS NULL").get(d.partyId,tenant))
      return res.status(400).json({error:'Select an existing supplier.'});
    if(!d.lines.length||d.lines.some((l:any)=>l.quantity<=0 || l.unit_price<0 ||
      !['percentage','fixed'].includes(l.discount.type) || !Number.isFinite(l.discount.value) ||
      l.discount.value<0 || (l.discount.type==='percentage' && l.discount.value>100) ||
      !db.prepare("SELECT 1 FROM products WHERE id=? AND tenant_id=? AND deleted_at IS NULL").get(l.product_id,tenant) ||
      (l.uom_id!=null && !db.prepare('SELECT 1 FROM product_units WHERE id=? AND product_id=? AND tenant_id=? AND factor=? AND deleted_at IS NULL').get(l.uom_id,l.product_id,tenant,l.uom_factor))))
      return res.status(400).json({error:'Check purchase products, units, prices and quantities.'});
    // No invoice fields from the receipt request. The receiver can only post the reviewed content.
    req.body={type:'purchase',source:'backoffice',stakeholder_id:d.partyId,user_id:req.session.userId??req.body.user_id,
      terminalId:req.body.terminalId,currency:d.entryCurrency,exchange_rate:d.rate,notes:d.notes,reference:d.reference,
      discount:d.globalDiscount,tax:d.globalTax,price_level:d.priceLevel,
      items:d.lines.map((l:any)=>({id:l.product_id,uom_id:l.uom_id??undefined,quantity:l.quantity,price:l.unit_price,unit_price:l.unit_price,discount:l.discount})),
      payments:d.payments.filter((p:any)=>!p.removed).map((p:any)=>({amount:p.amount,method:p.method,currency:p.currency,exchange_rate:p.exchange_rate,account_id:p.account_id??undefined})),
      or_po_commitment_id:d.linkedPoId?Number(d.linkedPoId):undefined,or_po_final:d.linkedPoFinal};
    req.purchaseStage={action,id:row.id,revision:row.revision,total:row.total};
    return postTransaction(req,res);
  });
}

export function advancePurchase(tenant:number,stage:{id:number;revision:number;action:string;total:number},total:number,invoice?:number){
  const receive=stage.action==='receive';
  if(receive && Math.abs(stage.total-total)>0.005)
    throw new ValidationError('Purchase total changed. Reopen and review it.',409);
  const changed=db.prepare(`UPDATE purchase_drafts SET state=?,transaction_id=?,total=?,revision=revision+1,
    updated_at=CURRENT_TIMESTAMP,data=CASE WHEN ? THEN '{}' ELSE data END
    WHERE tenant_id=? AND id=? AND revision=? AND state=?`)
    .run(receive?'received':'finalized',invoice??null,total,Number(receive),tenant,stage.id,stage.revision,receive?'finalized':'draft');
  if(!changed.changes)throw new ValidationError('Purchase changed. Refresh and reopen it.',409);
}

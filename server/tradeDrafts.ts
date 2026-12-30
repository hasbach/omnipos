import { db } from './db.js';
import { ValidationError } from './errors.js';

const invalid = () => new ValidationError('Invalid draft',400,{code:'B2B_invalid'});
const conflict = () => new ValidationError('Draft changed',409,{code:'B2B_draft_conflict'});
const identifier = (x:unknown) => typeof x==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(x);
const token = (x:unknown) => typeof x==='string' && /^[a-f0-9]{32}$/.test(x);
const record = (x:any) => x && typeof x==='object' && !Array.isArray(x);
const where = 'tenant_id=? AND user_id=? AND relationship_id=? AND order_id=? AND shipment_id=?';

function validate(data:any,receipt:boolean) {
  if (!record(data) || typeof data.note!=='string' || data.note.length>500 || !record(data.lines)
      || Object.keys(data.lines).length>500 || JSON.stringify(data).length>500000) throw invalid();
  for (const [key,line] of Object.entries<any>(data.lines)) {
    if (!identifier(key) || !record(line)) throw invalid();
    if (receipt) {
      // Incomplete counts, matches and reasons are valid until Receive.
      if (typeof line.qty!=='string' || line.qty.length>24 || typeof line.product!=='string' || line.product.length>128
          || (line.pieces!==undefined && (typeof line.pieces!=='string' || line.pieces.length>24))
          || !['','damaged','missing','rejected','other'].includes(line.reason)) throw invalid();
    } else {
      const item = line.item;
      if (!Number.isSafeInteger(line.quantity) || line.quantity<1 || line.quantity>999999 || item?.offer!==key
          || !identifier(item.listing) || !Number.isFinite(item.price) || !Number.isFinite(item.factor)
          || typeof item.title!=='string' || typeof item.base!=='string' || typeof item.unit!=='string') throw invalid();
    }
  }
}

// Empty order and shipment identify the buyer's cart. User 0 is the owner session.
export function tradeDraft(tenant:number,user:number|null,input:any) {
  const {cmd,id,order='',shipment='',previous,version,data} = input ?? {};
  if (cmd==='carts') return db.prepare(`SELECT relationship_id AS id, count(*) AS items
    FROM b2b_drafts d, json_each(d.data,'$.lines') j
    WHERE d.tenant_id=? AND d.user_id=? AND d.order_id='' AND d.shipment_id=''
    GROUP BY relationship_id`).all(tenant,user ?? 0);
  if (!identifier(id) || (order!=='' || shipment!=='') && (!identifier(order) || !identifier(shipment))) throw invalid();
  const scope = [tenant,user ?? 0,id,order,shipment];
  return db.transaction(()=>{
    const row = db.prepare('SELECT version,data FROM b2b_drafts WHERE '+where).get(...scope) as
      {version:string;data:string}|undefined;
    if (cmd==='load') return {version:row?.version ?? null,data:row ? JSON.parse(row.data) : null};
    if (cmd!=='save' || !(previous===null || token(previous))) throw invalid();
    if (data===null) {
      if (row && row.version!==previous) throw conflict();
      db.prepare('DELETE FROM b2b_drafts WHERE '+where).run(...scope);
      return {version:null};
    }
    if (!token(version) || version===previous) throw invalid();
    validate(data,!!shipment);
    const json = JSON.stringify(data);
    if (row?.version===version && row.data===json) return {version}; // Lost save response.
    if ((row?.version ?? null)!==previous) throw conflict();
    db.prepare(`INSERT INTO b2b_drafts(tenant_id,user_id,relationship_id,order_id,shipment_id,version,data)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,user_id,relationship_id,order_id,shipment_id)
      DO UPDATE SET version=excluded.version,data=excluded.data`).run(...scope,version,json);
    return {version};
  })();
}

// The saved version doubles as the cloud idempotency key across closes and restarts.
// The ordinary trade/fulfillment endpoints still validate the actual order and inventory.
export function checkDraft(tenant:number,user:number|null,cmd:string,p:any) {
  const receiving = cmd==='receive';
  if (!token(p.request) || (receiving && (!identifier(p.order) || !identifier(p.shipment)))) throw invalid();
  if (!db.prepare('SELECT 1 FROM b2b_drafts WHERE '+where+' AND version=?')
      .get(tenant,user ?? 0,p.id,receiving?p.order:'',receiving?p.shipment:'',p.request)) throw conflict();
}

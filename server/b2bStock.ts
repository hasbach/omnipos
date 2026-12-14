import crypto from 'node:crypto';
import { db, logAction } from './db.js';
import { ValidationError } from './errors.js';
import { callRpc } from './cloudCall.js';
import { adjustProductStockCore } from './or/coreBridge.js';

type Action = 'ship' | 'receive';
type Move = { product:string; base:string; delta:number; offers:string[]; cost:number };
type Job = {
  tenant_id:number; user_id:number|null; order_id:string; relationship_id:string;
  operation:Action; client_key:string; request_id:string; body:string; moves:string; event_id:string|null;
};
type Line = { offer:string; listing:string; key:string; base:string; factor:number };
type Reply = { order:string; event:string; revision:number; state:string; error?:string; replayed?:boolean };
type Snapshot = { receipts?:object; id:string; revision:number; lines:Line[]; error?:string };
function reject(code:string):never {
  throw new ValidationError('Inventory action declined',409,{code:'B2B_'+code});
}

export const stockReset = new Set<number>();

export function pendingStock(tenant:number,id:string,order:string) {
  return db.prepare(`select operation,client_key from b2b_stock_jobs
    where tenant_id=? and relationship_id=? and order_id=? and event_id is null`).get(tenant,id,order);
}

function product(tenant:number,global:string,base:string) {
  const p = db.prepare(`select id,stock,cost from products where tenant_id=? and global_id=?
    and deleted_at is null and coalesce(track_inventory,1)=1 and coalesce(is_bundle,0)=0
    and lower(trim(coalesce(unit,'pcs')))=lower(trim(?))`).get(tenant,global,base) as {id:number;stock:number;cost:number}|undefined;
  if (!p) reject('mapping');
  return p;
}

function supplierProduct(tenant:number,line:Line) {
  const p = db.prepare(`select p.global_id from store_listings l
    join products p on p.id=l.product_id and p.tenant_id=l.tenant_id
    where l.tenant_id=? and l.global_id=? and l.deleted_at is null`).get(tenant,line.listing) as any;
  // Same binding as _b2b_offers. A reused listing must never debit a replacement SKU.
  if (!p?.global_id || crypto.createHash('md5').update(
    [line.listing,p.global_id,line.key,line.factor,line.base].join(':')).digest('hex') !== line.offer) reject('mapping');
  return p.global_id as string;
}

async function prepare(tenant:number,user:number|null,cmd:Action,p:any):Promise<Job> {
  const {id,order,revision,request,lines,reason,note,shipment} = p;
  const read = await callRpc<Snapshot>(tenant,'b2b_trade',{cmd:'detail',payload:{id,order}});
  if (!read.ok || !read.value) reject('offline');
  const detail = read.value;
  if (detail.error) reject(detail.error);
  if (!detail.receipts) reject('upgrade');
  if (detail.id!==order || detail.revision!==revision) reject('stale');
  if (!lines || Object.keys(lines).length!==detail.lines.length) reject('invalid');
  const grouped = new Map<string,Move>();
  const items:Record<string,object> = {};
  for (const line of detail.lines) {
    const x = lines[line.offer];
    if (!Number.isSafeInteger(x?.qty) || x.qty<0 || x.qty>999999) reject('invalid');
    items[line.offer] = cmd==='ship' ? {qty:x.qty,rest:x.rest} : {qty:x.qty,reason:x.reason};
    if (!x.qty) continue;
    const global = cmd==='ship' ? supplierProduct(tenant,line) : x.product;
    if (typeof global!=='string' || !global) reject('mapping');
    const sku = product(tenant,global,line.base);
    const move = grouped.get(global) ?? {product:global,base:line.base,delta:0,offers:[] as string[],cost:sku.cost??0};
    move.offers.push(line.offer);
    const amount = Math.round(x.qty*line.factor*1e6);
    if (!Number.isSafeInteger(amount) || amount<=0) reject('invalid');
    move.delta = (Math.round(move.delta*1e6)+(cmd==='ship'?-amount:amount))/1e6;
    if (cmd==='ship' && (sku.stock??0)+move.delta < -1e-8) reject('short_stock');
    grouped.set(global,move);
  }
  // Keep buyer mapping local. The server generates a separate cloud token per job.
  const token = crypto.randomUUID();
  const body = JSON.stringify({id,order,revision,shipment,lines:items,reason,note,request:token});
  const moves = JSON.stringify([...grouped.values()]);
  if (stockReset.has(tenant)) reject('offline');
  if (pendingStock(tenant,id,order)) reject('pending');
  if (cmd==='ship') {
    const unresolved = db.prepare("select moves from b2b_stock_jobs where tenant_id=? and operation='ship' and event_id is null")
      .all(tenant) as {moves:string}[];
    for (const row of unresolved) {
      if ((JSON.parse(row.moves) as Move[]).some(m=>grouped.has(m.product))) reject('busy_product');
    }
  }
  const inserted = db.prepare(`insert or ignore into b2b_stock_jobs
    (tenant_id,user_id,order_id,relationship_id,operation,client_key,request_id,body,moves)
    values (?,?,?,?,?,?,?,?,?)`).run(tenant,user,order,id,cmd,request,token,body,moves);
  if (!inserted.changes) reject('stale');
  return {tenant_id:tenant,user_id:user,order_id:order,relationship_id:id,operation:cmd,
    client_key:request,request_id:token,body,moves,event_id:null};
}

// The RPC and SQLite cannot share a transaction. Persist intent before sending and
// replay the exact same cloud payload after a timeout, including after a restart.
export async function fulfill(tenant:number,user:number|null,cmd:Action,p:any,notify:(ids:number[])=>void) {
  if (typeof p.order!=='string' || !p.request || p.request.length>64) reject('invalid');
  let job = db.prepare('select * from b2b_stock_jobs where tenant_id=? and client_key=?').get(tenant,p.request) as Job|undefined;
  if (job && (job.operation!==cmd || job.order_id!==p.order || job.relationship_id!==p.id)) reject('stale');
  if (job?.event_id) return {order:p.order,event:job.event_id,replayed:true};
  if (!job && pendingStock(tenant,p.id,p.order)) reject('pending');
  if (!job) job = await prepare(tenant,user,cmd,p);
  const {request_id,body,moves,user_id} = job;
  const response = await callRpc<Reply>(tenant,'b2b_fulfill',{cmd,payload:JSON.parse(body)},{timeoutMs:30000});
  if (!response.ok || !response.value) reject('pending');
  const result = response.value;
  if (result.error) {
    db.prepare('delete from b2b_stock_jobs where tenant_id=? and request_id=? and event_id is null').run(tenant,request_id);
    reject(result.error);
  }
  if (!result.event || result.order!==p.order) reject('pending');
  const changed:number[] = [];
  try {
    db.transaction(()=>{
      const claim = db.prepare(`update b2b_stock_jobs set event_id=?,body='{}'
        where tenant_id=? and request_id=? and event_id is null`).run(result.event,tenant,request_id);
      if (!claim.changes) return;
      // A completed shipment is no longer editable, even on recovery by another operator.
      if (cmd==='receive') db.prepare('DELETE FROM b2b_drafts WHERE tenant_id=? AND relationship_id=? AND order_id=? AND shipment_id=?')
        .run(tenant,p.id,p.order,JSON.parse(body).shipment ?? null);
      for (const move of JSON.parse(moves) as Move[]) {
        const sku = product(tenant,move.product,move.base);
        adjustProductStockCore({tenantId:tenant,userId:user_id,productId:sku.id,delta:move.delta,
          reason:'B2B '+cmd+' '+result.event+' / '+result.order});
        changed.push(sku.id);
      }
      logAction(tenant,user_id,'b2b_order_'+cmd,JSON.stringify({order:result.order,event:result.event,request_id,recoveredBy:user}));
    })();
  } catch { reject('pending'); }
  if (changed.length) notify(changed);
  return result;
}

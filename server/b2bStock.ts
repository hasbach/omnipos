import crypto from 'node:crypto';
import { db, logAction } from './db.js';
import { ValidationError } from './errors.js';
import { callRpc } from './cloudCall.js';
import { adjustProductStockCore } from './or/coreBridge.js';
import { applyPurchaseCost } from './costing.js';
import { updatePurchaseProductCost } from './purchaseCost.js';
import { addSupplierProduct, conversion, matchLine, ownProduct, remember, settleNewProduct, type SupplierLine } from './b2bProducts.js';

type Action = 'ship' | 'receive';
// `pieces`: MY base units in one of the supplier's units. `price`: paid for one of those units (0 = free goods).
type Part = { offer:string; qty:number; pieces:number; price:number };
type Move = { product:string; base:string; delta:number; offers:string[]; cost:number; parts?:Part[] };
type Job = {
  tenant_id:number; user_id:number|null; order_id:string; relationship_id:string;
  operation:Action; client_key:string; request_id:string; body:string; moves:string; event_id:string|null;
};
type Line = SupplierLine;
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
    [line.listing,p.global_id,line.key,line.factor,line.base].join(':')).digest('hex') !== (line.free_of ?? line.offer)) reject('mapping');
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
  const chosen = new Map<string,string>(); // offer -> product added for it during this request
  const learned:{line:Line;product:string;pieces:number}[] = [];
  for (const line of detail.lines) {
    const x = lines[line.offer];
    if (!Number.isSafeInteger(x?.qty) || x.qty<0 || x.qty>999999) reject('invalid');
    items[line.offer] = cmd==='ship' ? {qty:x.qty,rest:x.rest} : {qty:x.qty,reason:x.reason};
    if (!x.qty) continue;
    let global = cmd==='ship' ? supplierProduct(tenant,line) : x.product;
    if (typeof global!=='string' || !global) reject('mapping');
    let pieces = line.factor;
    if (cmd==='receive') {
      if (x.pieces!==undefined && x.pieces!==null && !(typeof x.pieces==='number' && x.pieces>0 && x.pieces<=1e6)) reject('pieces');
      if (global==='new') {
        global = chosen.get(line.listing) ?? matchLine(tenant,id,line).product ?? addSupplierProduct(tenant,user,id,line);
        chosen.set(line.listing,global);
      }
      if (!ownProduct(tenant,global)) reject('mapping');
      const known = matchLine(tenant,id,line);
      pieces = x.pieces ?? (known.product===global && known.sure ? known.pieces : null);
      if (!pieces) {
        const own = conversion(tenant,global,line);
        pieces = own?.sure ? own.pieces : 0;
      }
      if (!pieces) reject('pieces');
      learned.push({line,product:global,pieces});
    }
    const sku = cmd==='ship' ? product(tenant,global,line.base) : ownProduct(tenant,global)!;
    const move = grouped.get(global) ?? {product:global,base:cmd==='ship'?line.base:(sku as any).unit,delta:0,offers:[] as string[],cost:sku.cost??0,parts:[] as Part[]};
    move.offers.push(line.offer);
    move.parts!.push({offer:line.offer,qty:x.qty,pieces,price:line.free_of?0:line.price});
    const amount = Math.round(x.qty*pieces*1e6);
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
  // What the person said about this supplier's units is kept, whatever happens to this delivery - and a problem
  // here never stops the delivery itself.
  for (const {line,product:mine,pieces} of learned) {
    try { remember(tenant,id,line,mine,pieces); settleNewProduct(tenant,line,mine,pieces); }
    catch (e) { console.error('[b2b] supplier item not remembered:', e instanceof Error ? e.message : e); }
  }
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
        const sku = cmd==='ship' || !move.parts ? product(tenant,move.product,move.base) : ownProduct(tenant,move.product);
        if (!sku) reject('mapping');
        if (cmd==='receive' && move.parts) {
          // Free goods lower the cost of each piece: 10 boxes paid and 1 free is 11 boxes for the price of 10.
          const paid = move.parts.reduce((n,x)=>n+x.qty*x.price,0);
          if (paid>0 || (sku.stock??0)>0)
            updatePurchaseProductCost(tenant,sku.id,applyPurchaseCost(sku.stock??0,sku.cost,move.delta,paid/move.delta));
        }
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

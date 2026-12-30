import { db, logAction } from './db.js';
import { callRpc } from './cloudCall.js';
import { ValidationError } from './errors.js';
import { adjustStakeholderBaseline, recomputeStakeholderBalance, transactionBalanceEffect } from './balance.js';
import { effectiveLocalRate } from './localCurrency.js';
import { reserveSharedId } from './invoiceEdit.js';
import { stockReset } from './b2bStock.js';

type Allocation = {local:string;status:string;amount:number;method:string;decided:string};
type Gift = {offer:string;qty:number;factor:number;unit:string};
type Line = {offer:string;qty:number;factor:number;price:number;unit:string;free?:Gift[]};
type Bill = {revision:number;receipt:string;shipment:string;order:string;invoice:string;party:string|null;amount:number;remaining:number;
  issued:string;due:string;lines:Line[];payments:Allocation[]};
type Statement = {selling:boolean;invoices:Bill[];error?:string};
type Job = {operation:string;request_id:string;moves:string;order_id:string};
function fail(key:string):never {
  throw new ValidationError('Business account action declined',409,{code:'B2B_'+key});
}

function localInvoice(tenant:number,global:string) {
  return db.prepare(`select id,stakeholder_id,type,total_amount,reference,0 archived from transactions where tenant_id=? and global_id=?
    union all select id,stakeholder_id,type,total_amount,reference,1 archived from archived_transactions where tenant_id=? and global_id=?`)
    .get(tenant,global,tenant,global) as any;
}

function stockJob(tenant:number,id:string,event:string) {
  return db.prepare(`select request_id,operation,moves,order_id from b2b_stock_jobs
    where tenant_id=? and relationship_id=? and event_id=?`).get(tenant,id,event) as Job|undefined;
}

// Use the source register's saved SKU mapping and dispatch cost. No stock or WAC mutation here.
function record(tenant:number,user:number|null,selling:boolean,bill:Bill,job:Job) {
  if (stockReset.has(tenant) || job.order_id!==bill.order || job.operation!==(selling?'ship':'receive')) fail('origin');
  const type = selling?'sale':'purchase';
  const reference = 'B2B/'+bill.receipt;
  const party = db.prepare(`select id from stakeholders where tenant_id=? and global_id=? and type=?
    and name<>'Walk-in Customer' and deleted_at is null`).get(tenant,bill.party,selling?'customer':'supplier') as any;
  if (!party) fail('party');
  let tx = localInvoice(tenant,bill.invoice);
  const created = !tx;
  if (!tx) {
    const moves = JSON.parse(job.moves);
    const local = effectiveLocalRate(tenant,party.id);
    const seq = db.prepare(`select coalesce(max(n),0)+1 n from (
      select terminal_sequence n from transactions where tenant_id=? and terminal_id='B2B'
      union all select terminal_sequence from archived_transactions where tenant_id=? and terminal_id='B2B')`).get(tenant,tenant) as any;
    db.prepare(`insert into transactions
      (tenant_id,stakeholder_id,user_id,type,total_amount,currency,exchange_rate,status,terminal_id,terminal_sequence,
       reference,notes,local_rate,local_currency,global_id)
      values (?,?,?,?,?,'USD',1,'completed','B2B',?,?,?,?,?,?)`).run(tenant,party.id,user,type,bill.amount,seq.n,
        reference,'B2B '+bill.order+' / '+bill.issued+' / '+bill.due,local?.rate??null,local?.code??null,bill.invoice);
    tx = localInvoice(tenant,bill.invoice);
    const item = db.prepare(`insert into transaction_items
      (transaction_id,product_id,quantity,unit_price,unit_cost,uom_name,uom_factor,uom_qty) values (?,?,?,?,?,?,?,?)`);
    let total = 0;
    // My pieces in one of their units: 1 box ordered, 24 pieces in my stock (jobs before 1.18 kept the factor only).
    const piecesOf = (match:any,x:{offer:string;factor:number}) => match.parts?.find((p:any)=>p.offer===x.offer)?.pieces ?? x.factor;
    for (const x of bill.lines) {
      const match = moves.find((m:any)=>m.offers?.includes(x.offer));
      if (!match || !(x.qty>0 && x.price>0 && x.factor>0)) fail('mapping');
      const product = db.prepare('select id from products where tenant_id=? and global_id=?').get(tenant,match.product) as any;
      if (!product) fail('mapping');
      const pieces = piecesOf(match,x);
      const price = x.price/pieces;
      total += Math.round(x.price*x.qty*10000);
      item.run(tx.id,product.id,Math.round(x.qty*pieces*1e6)/1e6,price,selling?match.cost:price,x.unit,pieces,x.qty);
    }
    // Free goods of a promotion: on the invoice with price 0, so quantities, profit and returns are right.
    for (const x of bill.lines.flatMap(l=>l.free ?? [])) {
      const match = moves.find((m:any)=>m.offers?.includes(x.offer));
      const product = match && db.prepare('select id from products where tenant_id=? and global_id=?').get(tenant,match.product) as any;
      if (!product || !(x.qty>0)) fail('mapping');
      const pieces = piecesOf(match,x);
      item.run(tx.id,product.id,Math.round(x.qty*pieces*1e6)/1e6,0,selling?match.cost:0,x.unit,pieces,x.qty);
    }
    if (!Number.isSafeInteger(total) || total!==Math.round(bill.amount*10000)) fail('invalid');
  }
  if (tx.type!==type || tx.stakeholder_id!==party.id || tx.reference!==reference || Math.abs(tx.total_amount-bill.amount)>1e-7)
    fail('mismatch');
  const table = tx.archived?'archived_payments':'payments';
  const before = transactionBalanceEffect(type,tx.id,bill.amount,table);
  let applied = 0;
  for (const p of bill.payments.filter(p=>p.status==='accepted')) {
    if (!['cash','card'].includes(p.method) || !(p.amount>0) || !p.local) fail('invalid');
    if (db.prepare(`select 1 from ${table} where transaction_id=? and global_id=?`).get(tx.id,p.local)) continue;
    const id = tx.archived ? reserveSharedId('payments',table) : null;
    db.prepare(`insert into ${table}(id,transaction_id,amount,method,currency,exchange_rate,global_id,created_at)
      values (?,?,?,?,'USD',1,?,CURRENT_TIMESTAMP)`).run(id,tx.id,p.amount,p.method,p.local);
    applied++;
  }
  const after = transactionBalanceEffect(type,tx.id,bill.amount,table);
  if (Math.abs(after+bill.remaining)>1e-7) fail('mismatch');
  if (created || applied) {
    const ctx = {source:'b2b_account',reference_id:tx.id,user_id:user,note:reference};
    if (tx.archived) adjustStakeholderBaseline(party.id,tenant,after-before,ctx);
    else recomputeStakeholderBalance(party.id,tenant,ctx);
    logAction(tenant,user,'b2b_post',JSON.stringify({reference,order:bill.order,invoice:tx.id,created,applied}));
  }
  return {invoice:tx.id,created,applied};
}

export async function businessAccount(tenant:number,user:number|null,cmd:string,p:any) {
  // Summarize every page without posting invoices or loading local ledger rows.
  if (cmd==='alerts' && typeof p?.id==='string') {
    const result = new Map<string,{receipt:string;page:number;due:string;remaining:number;pending:boolean;overdue:boolean}>();
    const now=Date.now();
    for (let page=0; ; page++) {
      const reply=await callRpc<Statement & {more:boolean}>(tenant,'b2b_account',{cmd:'list',payload:{id:p.id,page}});
      if (!reply.ok || !reply.value) fail('offline');
      const value=reply.value;
      if (value.error) fail(value.error);
      for (const bill of value.invoices) {
        const pending=value.selling && bill.payments.some(payment=>payment.status==='pending');
        const overdue=bill.remaining>0 && Date.parse(bill.due)<now;
        if (pending || overdue) result.set(bill.receipt,{receipt:bill.receipt,page,due:bill.due,remaining:bill.remaining,pending,overdue});
      }
      if (!value.more) return [...result.values()];
      if (!value.invoices.length) fail('offline');
    }
  }
  if (!['list','post','report','accept','decline'].includes(cmd) || typeof p?.id!=='string') fail('invalid');
  const {id,page,receipt,revision,amount,method,note,payment} = p;
  const job = cmd==='post' && typeof p.event==='string' ? stockJob(tenant,id,p.event) : undefined;
  if (cmd==='post' && !job) fail('origin');
  if (cmd==='post' && (typeof p.party!=='string' || !Number.isSafeInteger(revision))) fail('party');
  const result = await callRpc<Statement>(tenant,'b2b_account',{cmd,payload:{
    id,page,receipt,revision,amount,method,note,payment,party:cmd==='post'?p.party:undefined,token:job?.request_id
  }},{timeoutMs:30000});
  if (!result.ok || !result.value) fail('offline');
  const value = result.value;
  if (value.error) fail(value.error);
  if (cmd==='list') return {...value,invoices:value.invoices.map(b=>{
    const tx = localInvoice(tenant,b.invoice);
    const event = value.selling?b.shipment:b.receipt;
    const current = tx && Math.abs(transactionBalanceEffect(tx.type,tx.id,tx.total_amount,
      tx.archived?'archived_payments':'payments')+b.remaining)<1e-7;
    return {...b,number:tx?.id,origin:!!stockJob(tenant,id,event),current:!!current};
  })};
  if (cmd==='post') {
    const bill = value.invoices[0];
    if (!bill || bill.receipt!==receipt || (value.selling?bill.shipment:bill.receipt)!==p.event) fail('origin');
    if (bill.revision!==revision || bill.party!==p.party) fail('stale');
    return db.transaction(()=>record(tenant,user,value.selling,bill,job!))();
  }
  logAction(tenant,user,'b2b_'+cmd,JSON.stringify({id,receipt,payment,revision,amount,method}));
  return value;
}

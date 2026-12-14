import type { Connection } from '../pages/settings/BusinessConnections';
import type { Detail, Header, Page } from '../pages/settings/TradeOrders';

export const tradingAccess = ['store.view','store.manage','parties.view','parties.edit','orders.view'];
export const financeAccess = ['invoices.view','purchases.view','cash_flow.view'];
export const alertKeys = ['incoming','shipments','overdue','payments'] as const;
export type AlertKey = typeof alertKeys[number];
export type Activity = { submitted:number; confirmed:number; backordered:number; in_transit:number };
export type InvoiceNotice = {receipt:string; page:number; due:string; remaining:number; pending:boolean; overdue:boolean};
export type ActivityMap = Record<string,Activity>;
export type Notices = Record<string,InvoiceNotice[]>;
export const canTrade = (can:(permission:string)=>boolean)=>tradingAccess.every(can);

export function tradingCounts(rows:Connection[],activity?:ActivityMap,notices?:Notices) {
  const totals={incoming:0,shipments:0,overdue:0,payments:0,confirmed:0,backorders:0};
  for(const row of rows) {
    const n=activity?.[row.id];
    if(n && row.state==='active') {
      if(row.selling) {
        totals.incoming+=n.submitted;
        totals.confirmed+=n.confirmed;
        totals.backorders+=n.backordered;
      } else totals.shipments+=n.in_transit;
    }
    for(const bill of notices?.[row.id]??[]) {
      if(bill.overdue) totals.overdue++;
      if(bill.pending && row.selling) totals.payments++;
    }
  }
  return totals;
}

export type Queue = 'sales'|'purchases'|'shipments'|'incoming'|'confirmed'|'dispatch'|'backorders';
export function queueMatches(queue:Queue,state:string) {
  switch(queue) {
    case 'sales':
    case 'purchases': return true;
    case 'incoming': return state==='submitted';
    case 'confirmed': return state==='confirmed';
    case 'dispatch': return state==='confirmed'||state==='backordered';
    case 'backorders': return state==='backordered';
    case 'shipments': return ['confirmed','backordered','partial_cancel','shipped'].includes(state);
  }
}

export type OrderEntry = Header & { awaiting?:number; recovery?:boolean };
// A partial dispatch can leave a backorder and more than one uncounted shipment.
export async function queueOrders(queue:Queue,list:(page:number)=>Promise<Page>,detail:(id:string)=>Promise<Detail>,
  stopped:()=>boolean) {
  const entries=new Map<string,OrderEntry>();
  for(let page=0;!stopped();page++) {
    const result=await list(page);
    for(const order of result.orders) {
      if(stopped()) return [];
      const recovery=result.pendingOrders?.includes(order.id);
      if(!queueMatches(queue,order.state) && !(recovery && ['shipments','dispatch'].includes(queue))) continue;
      if(queue==='shipments') {
        const snapshot=await detail(order.id);
        const awaiting=snapshot.history.filter(e=>e.action==='ship' && !snapshot.receipts?.[e.id]).length;
        if(awaiting || recovery) entries.set(order.id,{...order,awaiting,recovery});
      } else entries.set(order.id,{...order,recovery});
    }
    if(!result.more || !result.orders.length) break;
  }
  return [...entries.values()];
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTrade, tradingAccess, tradingCounts, queueOrders, queueMatches } from '../src/lib/trading.js';
import type { Detail, Header } from '../src/pages/settings/TradeOrders.js';
import type { Connection } from '../src/pages/settings/BusinessConnections.js';

const link=(id:string,selling:boolean,state='active')=>({id,selling,state} as Connection);

test('trading requires both partner and order access',()=>{
  for (const required of tradingAccess) assert.equal(canTrade(key=>key!==required),false);
  assert.equal(canTrade(()=>true),true);
});
test('dashboard separates buyer from seller actions and keeps open balances on ended connections',()=>{
  const rows=[link('a',true),link('b',false),link('c',false,'closed')];
  const stock={submitted:5,confirmed:2,backordered:3,in_transit:7};
  const invoice={receipt:'r',page:0,due:'',remaining:10,overdue:true,pending:true};
  const totals=tradingCounts(rows,{a:stock,b:stock,c:stock},{a:[invoice],b:[invoice],c:[invoice]});
  assert.deepEqual(totals,{incoming:5,shipments:7,overdue:3,payments:1,confirmed:2,backorders:3});
  assert.equal(tradingCounts(rows,{}).payments,0);
});
test('dispatch includes outstanding backorders and incoming excludes expired orders',()=>{
  assert.equal(queueMatches('incoming','expired'),false);
  assert.equal(queueMatches('incoming','submitted'),true);
  assert.equal(queueMatches('dispatch','confirmed'),true);
  assert.equal(queueMatches('dispatch','backordered'),true);
  assert.equal(queueMatches('dispatch','shipped'),false);
  assert.equal(queueMatches('sales','cancelled'),true);
});
test('partial shipments span multiple pages and count only unreceived shipments',async()=>{
  const header=(id:string,state:string)=>({id,state} as Header);
  const orders=await queueOrders('shipments',async p=>({
    orders:p?[header('b','backordered'),header('c','partial_cancel')]:[header('a','shipped'),header('d','submitted')],
    more:!p,pendingOrders:['a']
  }),async id=>{
    assert.notEqual(id,'d');
    return {history:['confirm','ship','ship','ship'].map((action,i)=>({action,id:String(i)})),
      receipts:id==='b'?{1:{}}:{1:{},2:{},3:{}}} as unknown as Detail;
  },()=>false);
  assert.deepEqual(orders.map(x=>[x.id,x.awaiting,x.recovery]),[['a',0,true],['b',2,false]]);
});

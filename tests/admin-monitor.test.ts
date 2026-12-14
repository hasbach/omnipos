import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestApp,seedTenant} from './helpers/testApp.js';

test('monitor separates purchases, refunds, converted cash, credit, savings and other tenants',async()=>{
 const app=await createTestApp();
 try {
  const db=app.db, tenantId=seedTenant(db,'Monitor A','monitor-a@example.org');
  const other=seedTenant(db,'Monitor B','monitor-b@example.org');
  const admin=(db.prepare("select id from users where tenant_id=? and role='admin'").get(tenantId) as any).id;
  function invoice(type:string,total:number,tenant=tenantId){
    return db.prepare("insert into transactions(tenant_id,type,total_amount,currency,exchange_rate,user_id) values (?,?,?,'USD',1,?)").run(tenant,type,total,tenant===tenantId?admin:null).lastInsertRowid;
  }
  const sale=invoice('sale',50);
  invoice('sale',20);invoice('purchase',300);invoice('refund',5);invoice('sale',500,other);
  db.prepare("insert into payments(transaction_id,method,amount,currency,exchange_rate) values (?,'cash',30000,'LBP',1000),(?,'card',5,'USD',1)").run(sale,sale);
  db.prepare("insert into archived_transactions(id,tenant_id,type,total_amount,currency,exchange_rate,created_at,deleted_at) values (801,?,'sale',500,'USD',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(tenantId);
  db.prepare("insert into archived_cash_flow(id,tenant_id,type,amount,currency,exchange_rate,created_at,deleted_at) values (801,?,'in',500,'USD',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)").run(tenantId);
  const safe=db.prepare("insert into cash_accounts(tenant_id,name,kind) values (?,'Vault','savings')").run(tenantId).lastInsertRowid;
  db.prepare("insert into cash_flow(tenant_id,type,amount,currency,exchange_rate,account_id,reason) values (?,'in',10,'USD',1,?,'deposit')").run(tenantId,safe);
  const staff=db.prepare("insert into users(tenant_id,name,role) values (?,'Staff','staff')").run(tenantId);
  const denied=await app.api('GET','/api/monitor/summary',{tenantId,userId:Number(staff.lastInsertRowid)});
  assert.equal(denied.status,403);
  const result=await app.api('GET','/api/monitor/summary',{tenantId,userId:admin});
  assert.equal(result.status,200,JSON.stringify(result.body));
  const m=result.body.summary;
  assert.deepEqual([m.sales,m.count,m.cash,m.credit,m.purchases,m.refunds,m.inflow,m.outflow],[70,2,30,35,300,5,10,0]);
  assert.equal(m.staff.length,1);assert.equal(m.staff[0].total,70);
  assert.equal(m.accounts.find((a:any)=>a.name==='Vault').balance_usd,10);
  assert.equal(m.accounts.find((a:any)=>a.kind==='drawer').balance_usd,30);
 }finally{await app.close()}
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTestApp,seedTenant,seedProduct} from './helpers/testApp.js';

test('manual purchase is resumable, validated on finalize, and posts exactly once on receipt',async()=>{
  const app=await createTestApp();
  try{
    const {db,api}=app;
    const tenantId=seedTenant(db,'Buyer','buyer-draft@example.com');
    const other=seedTenant(db,'Other','other-draft@example.com');
    const userId=db.prepare('select id from users where tenant_id=?').get(tenantId).id;
    const staff=Number(db.prepare("insert into users(tenant_id,name,role) values (?,'Worker','staff')").run(tenantId).lastInsertRowid);
    const partyId=Number(db.prepare("insert into stakeholders(tenant_id,name,type) values (?,'Factory','supplier')").run(tenantId).lastInsertRowid);
    const product_id=seedProduct(db,tenantId,{barcode:'P-123',name:'Tea',price:15,stock:0});
    const adjust={type:'percentage',value:0};
    const data={partyId,lines:[{product_id,name:'Tea',quantity:3,unit_price:10,discount:adjust}],reference:'Vendor-30',notes:'Check price',
      entryCurrency:'USD',rate:1,payments:[{method:'cash',currency:'USD',amount:12,exchange_rate:1}],globalTax:adjust,globalDiscount:adjust};
    const url='/api/purchase-drafts';
    const post=(path:string,body:any)=>api('POST',url+path,{tenantId,userId,body});
    const before=()=>[
      db.prepare('select stock from products where id=?').get(product_id).stock,
      db.prepare('select balance from stakeholders where id=?').get(partyId).balance,
      db.prepare('select count(*) n from transactions where tenant_id=?').get(tenantId).n,
      db.prepare('select count(*) n from payments p join transactions t on t.id=p.transaction_id where t.tenant_id=?').get(tenantId).n,
    ];
    const initial=before();
    assert.equal((await api('POST',url,{tenantId,userId:staff,body:{data}})).status,403);
    const saved=await post('',{data:{...data,partyId:'',lines:[]}});
    assert.equal(saved.status,200,JSON.stringify(saved.body));
    const id=saved.body.id;
    const path='/'+id;
    assert.equal((await post(path+'/finalize',{revision:1})).status,400);
    assert.equal((await post(path+'/receive',{revision:1})).status,409);
    assert.equal((await api('GET',url+path,{tenantId:other})).status,404);
    assert.deepEqual((await api('GET',url,{tenantId:other})).body,[]);
    const edited=await post('',{id,revision:1,data});
    assert.equal(edited.body.revision,2);
    assert.equal((await post('',{id,revision:1,data})).status,409);
    assert.deepEqual((await api('GET',url+path,{tenantId,userId})).body.data,data);
    const final=await post(path+'/finalize',{revision:2});
    assert.equal(final.status,200,JSON.stringify(final.body));
    assert.equal(final.body.total,30);
    assert.deepEqual(before(),initial);
    assert.equal((await post('',{id,revision:3,data})).status,409);
    assert.equal((await post(path+'/discard',{revision:3})).status,409);
    assert.equal((await post(path+'/reopen',{revision:3})).body.state,'draft');
    assert.equal((await post(path+'/finalize',{revision:4})).body.revision,5);
    assert.deepEqual(before(),initial);
    // A deletion on another terminal after finalization cannot redirect the invoice.
    db.prepare('update stakeholders set deleted_at=CURRENT_TIMESTAMP where id=?').run(partyId);
    assert.equal((await post(path+'/receive',{revision:5})).status,400);
    assert.deepEqual(before(),initial);
    db.prepare('update stakeholders set deleted_at=null where id=?').run(partyId);
    // Fail the last write to prove stock, invoice, payment and debt all roll back together.
    db.exec("create trigger fail_receipt before update on purchase_drafts when new.state='received' begin select raise(abort,'test rollback');end");
    assert.equal((await post(path+'/receive',{revision:5})).status,500);
    assert.deepEqual(before(),initial);
    db.exec("drop trigger fail_receipt");
    const receipt=await post(path+'/receive',{revision:5,items:[],payments:[]});
    assert.equal(receipt.status,200,JSON.stringify(receipt.body));
    assert.deepEqual(before(),[3,-18,1,1]);
    const invoice=db.prepare('select * from transactions where id=?').get(receipt.body.id);
    assert.equal(invoice.status,'received');
    assert.equal(invoice.reference,'Vendor-30');
    assert.equal((await post(path+'/receive',{revision:5})).body.id,invoice.id);
    assert.deepEqual(before(),[3,-18,1,1]);
    assert.deepEqual((await api('GET',url,{tenantId,userId})).body,[]);
    const second=await post('',{data});
    assert.equal((await post('/'+second.body.id+'/discard',{revision:1})).status,200);
    assert.deepEqual(before(),[3,-18,1,1]);
  }finally{await app.close()}
});

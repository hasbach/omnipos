import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';

test('four demo slots, repeat protection, catalog isolation and invoice reconciliation',async()=>{
 const db=new PGlite();
 const seed=readFileSync('scripts/demo-supply-chain.sql','utf8').replace('MANUFACTURER_TENANT_ID','00000000-0000-4000-8000-000000000001').replace('SUPER_WHOLESALER_TENANT_ID','00000000-0000-4000-8000-000000000002').replace('WHOLESALER_TENANT_ID','00000000-0000-4000-8000-000000000003').replace('RETAIL_TENANT_ID','aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa');
 const ids=seed.split('ids uuid[]:=array[')[1].split(']')[0];
 try{
 await db.exec(`
 create schema auth;create table auth.users(id uuid);
 create table tenants(global_id uuid,name text,deleted_at timestamp);
 insert into tenants select unnest(array[${ids}]::uuid[]),unnest(array['Demo Business','Test Store','test2 store','my test store']);
 insert into auth.users select global_id from tenants;
 create table users(global_id uuid default gen_random_uuid(),tenant_id uuid,deleted_at timestamp);
 insert into users(tenant_id) select global_id from tenants limit 3;
 create table b2b_profiles(tenant_id uuid primary key,business_roles text[],role_revision int default 1);
 create table b2b_relationships(tenant_id uuid,buyer_id uuid,state text,price_level text,credit_usd numeric,minimum_usd numeric,days int,customer uuid,supplier uuid,catalog_store uuid,catalog_shared boolean);
 create table settings(tenant_id uuid,key text,value text,updated_at timestamp,deleted_at timestamp);
 create table stores(global_id uuid default gen_random_uuid(),tenant_id uuid,name text,mode text,status text,settings text,default_language text,deleted_at timestamp);
 create table products(global_id uuid default gen_random_uuid(),tenant_id uuid,barcode text,name text,price numeric,price_wholesale numeric,price_super_wholesale numeric,cost numeric,stock numeric,reorder_point numeric,category text,currency text,unit text,active int,track_inventory int);
 create table product_units(tenant_id uuid,product_id uuid,name text,factor numeric,price numeric,price_wholesale numeric,price_super_wholesale numeric,sort_order int);
 create table store_listings(tenant_id uuid,store_id uuid,product_id uuid,published int,title text,images text,sort_order int,min_quantity numeric);
 create function _b2b_offers(stores,text) returns setof store_listings language sql as $$select * from store_listings where store_id=$1.global_id and tenant_id=$1.tenant_id and published=1$$;
 create table stakeholders(global_id uuid default gen_random_uuid(),tenant_id uuid,name text,type text,balance numeric,price_level text);
 create table transactions(global_id uuid default gen_random_uuid(),tenant_id uuid,stakeholder_id uuid,user_id uuid,type text,total_amount numeric,currency text,exchange_rate numeric,status text,terminal_id text,reference text,notes text,created_at timestamp);
 create table transaction_items(transaction_id uuid,product_id uuid,quantity numeric,unit_price numeric,unit_cost numeric,created_at timestamp);
 create table payments(transaction_id uuid,method text,amount numeric,currency text,exchange_rate numeric,created_at timestamp);
 create table cash_flow(tenant_id uuid,type text,amount numeric,currency text,exchange_rate numeric,reason text,created_at timestamp);
 `);
 await db.exec(`insert into stores(tenant_id,name,mode,status) select global_id,'Existing store','retail','active' from tenants where name='Test Store'`);
 const result=await db.exec(seed);
 assert.equal(result.at(-1)!.rows.length,4);
 const count=async(q:string)=>Number((await db.query<{n:string}>('select count(*) n from '+q)).rows[0].n);
 assert.equal(await count('transactions'),2400);
 assert.equal(await count('products'),480);
 assert.equal(await count('b2b_relationships where catalog_shared'),3);
 assert.equal(await count("stores where status='draft'"),4);
 assert.equal(await count("stores where status='active' and name='Existing store'"),1);
 assert.equal(await count("transactions t join transaction_items l on l.transaction_id=t.global_id join products p on p.global_id=l.product_id where p.tenant_id<>t.tenant_id or t.total_amount<>l.quantity*l.unit_price"),0);
 await assert.rejects(db.exec(seed),/Review demo baseline/);
 await db.exec('rollback');
 assert.equal(await count('transactions'),2400);
 }finally{await db.close()}
});

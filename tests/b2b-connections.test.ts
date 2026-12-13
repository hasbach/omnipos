import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('B2B connections require mutual consent and keep party links private', async () => {
  const db = new PGlite();
  try {
    const id = (i: number) => '00000000-0000-4000-8000-00000000000' + i;
    await db.exec(`
      create role anon; create role authenticated;
      create schema auth;
      create function auth.uid() returns uuid language sql as $$
        select current_setting('app.uid')::uuid
      $$;
      create table tenants(global_id uuid primary key, name text, deleted_at timestamp);
      create table settings(tenant_id uuid, key text, value text, deleted_at timestamp);
      create table stakeholders(global_id uuid, tenant_id uuid, type text, deleted_at timestamp);
      insert into tenants values ('${id(1)}','Seller'), ('${id(2)}','Buyer'), ('${id(3)}','Third'), ('${id(4)}','Off');
      insert into settings select global_id,'commerce_enabled','1' from tenants where name <> 'Off';
      insert into stakeholders values ('${id(5)}','${id(1)}','customer'), ('${id(6)}','${id(2)}','supplier'),
        ('${id(7)}','${id(2)}','customer');
    `);
    const sql = readFileSync(new URL('../supabase/migrations/2026-12-13_b2b_connections.sql', import.meta.url), 'utf8');
    await db.exec(sql);
    await db.exec(sql);
    const call = async (who: number, cmd: string, payload: any = {}) => {
      await db.exec(`set app.uid = '${id(who)}'; set role authenticated`);
      try {
        return (await db.query<{result:any}>('select public.b2b_connections($1,$2::jsonb) result',
          [cmd,JSON.stringify(payload)])).rows[0].result;
      } finally { await db.exec('reset role'); }
    };
    assert.equal((await call(4,'join')).error,'disabled');
    assert.equal((await call(1,'list')).code,null);
    const {code} = await call(1,'join');
    assert.equal((await call(1,'join')).code,code);
    await call(2,'join');
    assert.equal((await call(1,'request',{code})).error,'invalid');
    const pending = (await call(2,'request',{code})).connections[0];
    assert.equal(pending.name,'Seller');
    assert.equal((await call(2,'request',{code})).error,'duplicate');
    const terms = {...pending,level:'super_wholesale',days:30,credit:200,minimum:10.55};
    assert.equal((await call(2,'approve',terms)).error,'stale');
    assert.equal((await call(3,'approve',terms)).error,'stale');
    assert.equal((await call(1,'approve',{...terms,days:366})).error,'invalid');
    assert.equal((await call(1,'approve',{...terms,credit:-1})).error,'terms');
    const active = (await call(1,'approve',terms)).connections[0];
    assert.equal(active.state,'active');
    assert.equal(active.minimum,10.55);
    assert.equal((await call(1,'reject',pending)).error,'stale');
    assert.deepEqual((await call(3,'list')).connections,[]);
    assert.equal((await call(1,'link',{...active,party:id(7)})).error,'party');
    assert.equal((await call(2,'link',{...active,party:id(7)})).error,'party');
    assert.equal((await call(1,'link',{...active,party:id(5)})).connections[0].party,id(5));
    const buyer = (await call(2,'list')).connections[0];
    assert.equal(buyer.party,null);
    assert.equal((await call(2,'link',{...buyer,party:id(6)})).connections[0].party,id(6));
    const seller = (await call(1,'list')).connections[0];
    assert.equal(seller.party,id(5));
    assert.equal((await call(1,'close',seller)).connections[0].state,'closed');
    const again = (await call(2,'request',{code})).connections[0];
    assert.equal(again.party,null);
    assert.equal(again.credit,null);
    assert.equal((await call(1,'reject',again)).connections[0].state,'rejected');
    await db.exec('set role anon');
    await assert.rejects(db.query("select public.b2b_connections('list')"),/permission denied/);
    await db.exec('reset role; set role authenticated');
    await assert.rejects(db.query('select * from public.b2b_relationships'),/permission denied/);
  } finally { await db.close(); }
});

// Commerce foundation, Slice A — US5 stores (specs/001-commerce-domain-foundation,
// contracts/backoffice-api.md): CRUD, field rules, the cloud slug claim, status transitions, audit.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestApp, seedTenant } from "./helpers/testApp.js";

let app: Awaited<ReturnType<typeof createTestApp>>;
// Imported AFTER createTestApp so server/db.js is the test database, not the repo's pos.db.
let commerce: typeof import("../server/commerce.js");
let n = 0;

before(async () => {
  app = await createTestApp();
  commerce = await import("../server/commerce.js");
});
afterEach(() => commerce.__setSlugClaimer());
after(async () => { await app.close(); });

function setup(enabled = true) {
  n++;
  const tenantId = seedTenant(app.db, `Store Shop ${n}`, `store${n}-${Date.now()}@example.com`);
  const admin = (app.db.prepare("SELECT id FROM users WHERE tenant_id = ? AND role = 'admin'").get(tenantId) as any).id as number;
  if (enabled) app.db.prepare("INSERT INTO settings (tenant_id, key, value) VALUES (?, 'commerce_enabled', '1')").run(tenantId);
  const as = { tenantId, userId: admin };
  return { tenantId, admin, as };
}

const okClaimer = async () => ({ ok: true, code: "ok" });

test("order expiry defaults for new and legacy stores and validates integer bounds", async () => {
  const s = setup();
  const store = await newStore(s.as);
  assert.equal(store.settings.order_expiry_hours, 24);
  const legacyId = Number(app.db.prepare(
    "INSERT INTO stores (tenant_id, name, settings) VALUES (?, 'Legacy', ?)"
  ).run(s.tenantId, JSON.stringify({ ordering_mode: 'off' })).lastInsertRowid);
  const listed = await app.api("GET", "/api/commerce/stores", s.as);
  assert.equal(listed.body.find((row: any) => row.id === legacyId).settings.order_expiry_hours, 24);

  for (const hours of [1, 72]) {
    const r = await app.api("PUT", `/api/commerce/stores/${store.id}`, {
      ...s.as, body: { settings: { order_expiry_hours: hours } },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.settings.order_expiry_hours, hours);
  }
  for (const hours of [0, 73, 1.5, '12', null]) {
    for (const method of ['POST', 'PUT']) {
      const r = await app.api(method, method === 'POST' ? '/api/commerce/stores' : `/api/commerce/stores/${store.id}`, {
        ...s.as, body: { name: 'Shop', settings: { order_expiry_hours: hours } },
      });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'STORE_ORDER_EXPIRY_INVALID');
      assert.equal(r.body.field, 'settings.order_expiry_hours');
    }
  }
});

async function newStore(as: any, body: any = { name: "ABC Market" }) {
  const r = await app.api("POST", "/api/commerce/stores", { ...as, body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test("create: draft, no slug, default settings; listed; audited", async () => {
  const s = setup();
  const store = await newStore(s.as, { name: "  ABC Market  ", mode: "wholesale" });
  assert.equal(store.name, "ABC Market");
  assert.equal(store.status, "draft");
  assert.equal(store.slug, null);
  assert.equal(store.public_url, null);
  assert.equal(store.mode, "wholesale");
  assert.deepEqual(store.settings, {
    show_exact_stock: 0, hide_out_of_stock: 0, show_local_price: 1, category_order: [],
    // 003 ordering settings: off by default.
    order_expiry_hours: 24,
    ordering_mode: "off", pickup_enabled: 1, pickup_note: "", delivery_enabled: 0, delivery_note: "", min_order_usd: null,
  });
  assert.equal(store.tenant_id, undefined, "local tenant id is not exposed");
  assert.ok(store.global_id);

  const list = await app.api("GET", "/api/commerce/stores", s.as);
  assert.deepEqual(list.body.map((x: any) => x.id), [store.id]);
  const status = await app.api("GET", "/api/commerce/status", s.as);
  assert.equal(status.body.store.id, store.id);

  const log = app.db.prepare("SELECT details FROM user_logs WHERE tenant_id = ? AND action = 'store_create'").get(s.tenantId) as any;
  assert.equal(JSON.parse(log.details).after.name, "ABC Market");
});

test("writes need commerce on (COMMERCE_OFF), reads still work", async () => {
  const s = setup(false);
  const r = await app.api("POST", "/api/commerce/stores", { ...s.as, body: { name: "X" } });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "COMMERCE_OFF");
  assert.equal((await app.api("GET", "/api/commerce/stores", s.as)).status, 200);
});

test("field rules: name, mode, lengths, colour, email, language, settings", async () => {
  const s = setup();
  const bad = async (body: any, code: string, field: string) => {
    const r = await app.api("POST", "/api/commerce/stores", { ...s.as, body: { name: "Shop", ...body } });
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, code, JSON.stringify(body));
    assert.equal(r.body.field, field, JSON.stringify(body));
  };
  await bad({ name: "   " }, "STORE_NAME_INVALID", "name");
  await bad({ name: "x".repeat(81) }, "STORE_NAME_INVALID", "name");
  await bad({ mode: "b2b" }, "STORE_MODE_INVALID", "mode");
  await bad({ description: "d".repeat(1001) }, "STORE_FIELD_TOO_LONG", "description");
  await bad({ contact_phone: "1".repeat(31) }, "STORE_FIELD_TOO_LONG", "contact_phone");
  await bad({ contact_whatsapp: "1".repeat(31) }, "STORE_FIELD_TOO_LONG", "contact_whatsapp");
  await bad({ address: "a".repeat(301) }, "STORE_FIELD_TOO_LONG", "address");
  await bad({ primary_color: "red" }, "STORE_COLOR_INVALID", "primary_color");
  await bad({ contact_email: "not-an-email" }, "STORE_EMAIL_INVALID", "contact_email");
  await bad({ contact_whatsapp: "12345" }, "STORE_WHATSAPP_INVALID", "contact_whatsapp");
  await bad({ default_language: "de" }, "STORE_LANGUAGE_INVALID", "default_language");
  await bad({ settings: { unknown_key: 1 } }, "STORE_SETTINGS_INVALID", "settings.unknown_key");
  await bad({ settings: { show_exact_stock: "yes" } }, "STORE_SETTINGS_INVALID", "settings.show_exact_stock");
  await bad({ settings: { category_order: "Drinks" } }, "STORE_SETTINGS_INVALID", "settings.category_order");

  const ok = await newStore(s.as, {
    name: "Shop", description: "d".repeat(1000), contact_phone: "+961 1 234 567", contact_whatsapp: "071 315 744", primary_color: "#1A2B3C",
    contact_email: "shop@example.com", default_language: "ar", settings: { show_exact_stock: true, category_order: [" Drinks "] },
  });
  assert.equal(ok.contact_whatsapp, "+96171315744", "local numbers are saved as Lebanese international");
  assert.equal(ok.primary_color, "#1a2b3c");
  assert.equal(ok.default_language, "ar");
  assert.equal(ok.settings.show_exact_stock, 1);
  assert.deepEqual(ok.settings.category_order, ["Drinks"]);
});

test("update: partial, settings merge, slug/status ignored, audited with only the changed fields", async () => {
  const s = setup();
  const store = await newStore(s.as, { name: "Shop", settings: { hide_out_of_stock: 1 } });
  const r = await app.api("PUT", `/api/commerce/stores/${store.id}`, {
    ...s.as, body: { description: "Fresh fruit", settings: { show_exact_stock: 1 }, slug: "sneaky", status: "active" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.name, "Shop");
  assert.equal(r.body.description, "Fresh fruit");
  assert.equal(r.body.slug, null);
  assert.equal(r.body.status, "draft");
  assert.equal(r.body.settings.hide_out_of_stock, 1, "earlier setting kept");
  assert.equal(r.body.settings.show_exact_stock, 1);
  const log = app.db.prepare("SELECT details FROM user_logs WHERE tenant_id = ? AND action = 'store_update'").get(s.tenantId) as any;
  const d = JSON.parse(log.details);
  assert.equal(d.after.description, "Fresh fruit");
  assert.equal(d.after.name, undefined, "unchanged fields are not logged");
});

test("slug: format and reserved checked locally before any cloud call", async () => {
  const s = setup();
  const store = await newStore(s.as);
  let calls = 0;
  commerce.__setSlugClaimer(async () => { calls++; return { ok: true, code: "ok" }; });
  for (const slug of ["ab", "x".repeat(41), "-abc", "abc-", "ab--cd", "ab_cd", "café"]) {
    const r = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug } });
    assert.equal(r.body.code, "STORE_SLUG_INVALID", slug);
    assert.equal(r.body.field, "slug");
  }
  const reserved = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: "Admin" } });
  assert.equal(reserved.body.code, "STORE_SLUG_RESERVED");
  assert.equal(calls, 0);
});

test("slug: offline => STORE_SLUG_NEEDS_ONLINE and nothing saved; taken => STORE_SLUG_TAKEN; ok => saved lowercase + audited", async () => {
  const s = setup();
  const store = await newStore(s.as);
  // Default claimer, no cloud session in tests: offline.
  const offline = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: "abc-market" } });
  assert.equal(offline.status, 503);
  assert.equal(offline.body.code, "STORE_SLUG_NEEDS_ONLINE");
  assert.equal((app.db.prepare("SELECT slug FROM stores WHERE id = ?").get(store.id) as any).slug, null);

  commerce.__setSlugClaimer(async () => ({ ok: false, code: "taken" }));
  const taken = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: "abc-market" } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.code, "STORE_SLUG_TAKEN");

  let seen: any = null;
  commerce.__setSlugClaimer(async (tenantId, gid, slug) => { seen = { tenantId, gid, slug }; return { ok: true, code: "ok" }; });
  const ok = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: " ABC-Market " } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.slug, "abc-market");
  assert.equal(ok.body.public_url, "https://abc-market.myomnipos.com/");
  assert.deepEqual(seen, { tenantId: s.tenantId, gid: store.global_id, slug: "abc-market" });
  const log = app.db.prepare("SELECT details FROM user_logs WHERE tenant_id = ? AND action = 'store_slug_change'").get(s.tenantId) as any;
  assert.deepEqual(JSON.parse(log.details).after, { slug: "abc-market" });
});

test("status: active needs a slug; draft -> active <-> paused; paused -> draft refused", async () => {
  const s = setup();
  const store = await newStore(s.as);
  const status = (v: string) => app.api("POST", `/api/commerce/stores/${store.id}/status`, { ...s.as, body: { status: v } });

  const notReady = await status("active");
  assert.equal(notReady.status, 409);
  assert.equal(notReady.body.code, "STORE_NOT_READY");
  assert.equal((await status("paused")).body.code, "STORE_BAD_TRANSITION");

  commerce.__setSlugClaimer(okClaimer);
  await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: `shop-${n}` } });
  assert.equal((await status("active")).body.status, "active");
  assert.equal((await status("paused")).body.status, "paused");
  assert.equal((await status("draft")).body.code, "STORE_BAD_TRANSITION");
  assert.equal((await status("active")).body.status, "active");
  const logs = app.db.prepare("SELECT COUNT(*) c FROM user_logs WHERE tenant_id = ? AND action = 'store_status_change'").get(s.tenantId) as any;
  assert.equal(logs.c, 3);
});

test("delete: soft-deletes the store and its listings; gone from list and status", async () => {
  const s = setup();
  const store = await newStore(s.as);
  const pid = Number(app.db.prepare("INSERT INTO products (tenant_id, name, price, stock) VALUES (?, 'Tea', 2, 5)").run(s.tenantId).lastInsertRowid);
  await app.api("PUT", `/api/commerce/stores/${store.id}/listings/${pid}`, { ...s.as, body: { published: true } });
  const del = await app.api("DELETE", `/api/commerce/stores/${store.id}`, s.as);
  assert.equal(del.status, 200);
  assert.ok((app.db.prepare("SELECT deleted_at FROM stores WHERE id = ?").get(store.id) as any).deleted_at);
  assert.ok((app.db.prepare("SELECT deleted_at FROM store_listings WHERE store_id = ?").get(store.id) as any).deleted_at);
  assert.deepEqual((await app.api("GET", "/api/commerce/stores", s.as)).body, []);
  assert.equal((await app.api("GET", "/api/commerce/status", s.as)).body.store, null);
  assert.equal((await app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body: { name: "Y" } })).body.code, "STORE_NOT_FOUND");
});

test("B2B API uses the active tenant and returns only its own party options", async () => {
  const a = setup(), b = setup(), off = setup(false);
  const session = await import("../server/session.js");
  const endpoint = "/api/commerce/connections";
  const request = (shop: typeof a, cmd = "list", payload = {}) =>
    app.api("POST", endpoint, { ...shop.as, body: { cmd, payload } });
  const insert = app.db.prepare("INSERT INTO stakeholders(tenant_id,name,type,global_id) VALUES (?,?,'customer',?)");
  insert.run(a.tenantId,"Local","local-party");
  insert.run(b.tenantId,"Private","other-party");
  let calls = 0;
  session.__setClientFactory(() => ({
    auth: { setSession: async () => ({ data: {} }) },
    rpc: async (fn: string, args: any) => {
      calls++;
      if (fn === "b2b_trade") {
        assert.equal(args.cmd,"list");
        assert.deepEqual(JSON.parse(JSON.stringify(args.payload)),{id:"test",revision:1});
        return { data: { orders: [], more:false }, error:null };
      }
      if (fn === "b2b_catalog") {
        assert.equal(args.cmd,"view");
        assert.equal("level" in args.payload,false);
        assert.equal("tenant_id" in args.payload,false);
        return { data: { items: [], revision: 1 }, error: null };
      }
      assert.equal(fn,"b2b_connections");
      assert.equal(args.cmd,"list");
      return { data: { code: null, connections: [] }, error: null };
    }
  }) as any);
  try {
    await session.setActiveSession(a.tenantId,"test-global","shop@example.com",
      { access_token: "fixture", refresh_token: "fixture" });
    assert.equal((await request(off)).status,409);
    assert.equal((await request(b)).status,503);
    assert.equal((await request(a,"link",{party:"other-party"})).status,400);
    assert.equal((await request(a,"invalid")).status,400);
    const result = await request(a);
    assert.equal(result.status,200);
    assert.ok(result.body.parties.some((p:any) => p.global_id === "local-party"));
    assert.ok(result.body.parties.every((p:any) => p.global_id !== "other-party" && !("balance" in p)));
    assert.equal(calls,1);
    const catalog = "/api/commerce/catalog";
    const body = { cmd:"view",payload:{ id:"test",revision:1,level:"super_wholesale",tenant_id:b.tenantId } };
    assert.equal((await app.api("POST",catalog,{...b.as,body})).status,503);
    assert.equal((await app.api("POST",catalog,{...off.as,body})).status,409);
    assert.equal((await app.api("POST",catalog,{...a.as,body})).status,200);
    assert.equal(calls,2);
    const trade = "/api/commerce/trade";
    body.cmd = "list";
    assert.equal((await app.api("POST",trade,{...b.as,body})).status,503);
    assert.equal((await app.api("POST",trade,{...off.as,body})).status,409);
    assert.equal((await app.api("POST",trade,{...a.as,body})).status,200);
    body.cmd = "submit";
    assert.equal((await app.api("POST",trade,{...a.as,body})).status,400);
    assert.equal(calls,3);
  } finally {
    session.__resetSessionStateForTests();
    session.__setClientFactory();
  }
});

test("007: dispatch and receipt post only trusted base units once, with recovery after a lost reply", async () => {
  const a = setup(), b = setup();
  const session = await import("../server/session.js");
  const crypto = await import("node:crypto");
  const insert = app.db.prepare("insert into products(tenant_id,name,stock,price,global_id) values (?,'Water',50,1,?)");
  const sku = crypto.randomUUID(), other = crypto.randomUUID(), listing = crypto.randomUUID();
  const local = insert.run(a.tenantId,sku).lastInsertRowid;
  insert.run(b.tenantId,other);
  app.db.prepare("insert into store_listings(tenant_id,product_id,store_id,global_id) values (?,?,1,?)").run(a.tenantId,local,listing);
  const offer = crypto.createHash('md5').update([listing,sku,'base',12,'pcs'].join(':')).digest('hex');
  const order = crypto.randomUUID(), id = crypto.randomUUID();
  let revision=2, lost=true;
  const seen = new Map<string,any>();
  session.__setClientFactory(() => ({
    auth:{ setSession:async()=>({data:{}}) },
    rpc:async(fn:string,{cmd,payload}:any)=>{
      if (fn==='b2b_trade') return {data:{id:order,revision,receipts:{},lines:[{offer,listing,key:'base',factor:12,base:'pcs'}]}};
      assert.equal(fn,'b2b_fulfill');
      assert.equal('product' in payload.lines[offer],false);
      if (!seen.has(payload.request)) seen.set(payload.request,{order,revision:++revision,event:crypto.randomUUID()});
      if (lost) { lost=false; throw Error('response lost'); }
      return {data:seen.get(payload.request)};
    },
  }) as any);
  const post = (cmd:string,p:any) => app.api('POST','/api/commerce/trade',{...a.as,body:{cmd,payload:{order,id,revision,...p}}});
  const stock = (tenant:number) => (app.db.prepare('select stock from products where tenant_id=? and name=?').get(tenant,'Water') as any).stock;
  const action = (qty:number,product=sku) => ({request:crypto.randomUUID(),lines:{[offer]:{qty,product,factor:9999}}});
  try {
    await session.setActiveSession(a.tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
    assert.equal((await post('receive',action(1,other))).body.code,'B2B_mapping');
    assert.equal((await post('ship',action(5))).body.code,'B2B_short_stock');
    const dispatch = action(2);
    assert.equal((await post('ship',dispatch)).body.code,'B2B_pending');
    assert.equal(stock(a.tenantId),50);
    const pending = (await post('detail',{})).body.pending;
    assert.equal(pending.client_key,dispatch.request);
    assert.deepEqual((await post('list',{})).body.pendingOrders,[order]);
    assert.deepEqual((await post('list',{id:crypto.randomUUID()})).body.pendingOrders,[]);
    assert.equal((await post('ship',action(1))).body.code,'B2B_pending');
    assert.equal((await post('ship',{request:pending.client_key})).status,200);
    assert.equal(stock(a.tenantId),26);
    assert.equal((await post('ship',dispatch)).body.replayed,true);
    assert.equal(stock(a.tenantId),26);
    const shipment = crypto.randomUUID(), version = 'd'.repeat(32);
    const draft = (fields:object) => app.api('POST','/api/commerce/draft',{...a.as,body:{id,order,shipment,...fields}});
    const data = {note:'Check damage',lines:{[offer]:{qty:'1',product:sku,reason:'damaged'}}};
    assert.equal((await draft({cmd:'save',previous:null,version,data})).status,200);
    assert.deepEqual((await draft({cmd:'load'})).body.data,data);
    assert.equal(stock(a.tenantId),26);
    const receipt = {...action(1),shipment,request:version,draft:true};
    lost=true;
    assert.equal((await post('receive',receipt)).body.code,'B2B_pending');
    assert.deepEqual((await draft({cmd:'load'})).body.data,data);
    assert.equal(stock(a.tenantId),26);
    assert.equal((await post('receive',{request:version})).status,200);
    assert.equal((await draft({cmd:'load'})).body.data,null);
    assert.equal((await post('receive',{request:version})).body.replayed,true);
    assert.equal(stock(a.tenantId),38);
    assert.deepEqual((await post('list',{})).body.pendingOrders,[]);
    assert.equal(stock(b.tenantId),50);
    const ledger = app.db.prepare('select delta,reason,user_id from stock_adjustments where tenant_id=? order by id').all(a.tenantId) as any[];
    assert.deepEqual(ledger.map(x=>x.delta),[-24,12]);
    assert.ok(ledger.every(x=>x.reason.includes(order) && x.user_id===a.admin));
    assert.equal(seen.size,2);
    assert.equal((app.db.prepare('select count(*) n from transactions where tenant_id=?').get(a.tenantId) as any).n,0);
  } finally {
    session.__resetSessionStateForTests();
    session.__setClientFactory();
  }
});

test("008: shared credit invoices, posted once, payments on live and archived twins, no second stock move",async()=>{
  const session = await import("../server/session.js");
  const {randomUUID:uuid} = await import("node:crypto");
  const id=uuid(),order=uuid(),receipt=uuid(),shipment=uuid(),offer='unit';
  const shopA=setup(),shopB=setup();
  for (const [shop,selling] of [[shopA,true],[shopB,false]] as const) {
    const {tenantId}=shop;
    const party=uuid(),product=uuid(),invoice=uuid(),token=uuid(),event=selling?shipment:receipt;
    const lines=[{offer,price:29.5,qty:2,unit:'Case',factor:12}];
    const payments:any[]=[];
    const bill={revision:1,party,order,invoice,receipt,shipment,lines,payments,amount:59,remaining:59,issued:'2026-12-10',due:'2026-12-17'};
    app.db.prepare('insert into stakeholders(tenant_id,name,type,global_id) values (?,?,?,?)')
      .run(tenantId,'Partner',selling?'customer':'supplier',party);
    app.db.prepare("insert into products(tenant_id,name,stock,cost,price,global_id) values (?,'Water',27,2,3,?)").run(tenantId,product);
    app.db.prepare(`insert into b2b_stock_jobs(tenant_id,order_id,relationship_id,operation,client_key,request_id,body,moves,event_id)
      values (?,?,?,?,?,?,'{}',?,?)`).run(tenantId,order,id,selling?'ship':'receive',uuid(),token,JSON.stringify([{offers:[offer],product,cost:1.5}]),event);
    const balance=()=> (app.db.prepare('select balance from stakeholders where tenant_id=? and global_id=?').get(tenantId,party) as any).balance;
    const post=(e=event)=>app.api('POST','/api/commerce/account',{...shop.as,body:{cmd:'post',payload:{id,receipt,event:e,amount:1,party,revision:bill.revision}}});
    session.__setClientFactory(()=>({
      auth:{setSession:async()=>({data:{}})},
      rpc:async(fn:string,args:any)=>{
        assert.equal(fn,'b2b_account');
        assert.equal(args.payload.token,token);
        return {data:{selling,invoices:[bill]}};
      }
    }) as any);
    try {
      await session.setActiveSession(tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
      assert.equal((await post(uuid())).body.code,'B2B_origin');
      lines[0].offer='unmapped';
      assert.equal((await post()).body.code,'B2B_mapping');
      assert.equal(balance(),0);
      assert.equal(app.db.prepare('select id from transactions where tenant_id=? and global_id=?').get(tenantId,invoice),undefined);
      lines[0].offer=offer;
      const posted = await post();
      assert.equal(posted.status,200,JSON.stringify(posted.body));
      const tx=posted.body.invoice;
      assert.equal((await post()).body.created,false);
      assert.equal(balance(),-59);
      const item=app.db.prepare('select quantity,unit_price,unit_cost from transaction_items where transaction_id=?').get(tx) as any;
      assert.deepEqual(item,{quantity:24,unit_price:29.5/12,unit_cost:selling?1.5:29.5/12});
      assert.equal((await app.api('DELETE','/api/transactions/'+tx,shop.as)).status,409);
      payments.push({local:uuid(),amount:20,method:'cash',status:'accepted'});
      bill.remaining=38;
      assert.equal((await post()).body.code,'B2B_mismatch');
      assert.equal(balance(),-59);
      assert.equal(app.db.prepare('select id from payments where transaction_id=?').get(tx),undefined);
      bill.remaining=39;
      assert.equal((await post()).body.applied,1);
      assert.equal((await post()).body.applied,0);
      assert.equal(balance(),-39);
      session.__resetSessionStateForTests();
      const closed=await app.api('POST','/api/tenant/settlement',{...shop.as,body:{}});
      assert.equal(closed.status,200,JSON.stringify(closed.body));
      await session.setActiveSession(tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
      payments.push({local:uuid(),amount:38.99,method:'card',status:'accepted'});
      bill.remaining=0.01;
      const late = await post();
      assert.equal(late.body.applied,1,JSON.stringify(late.body));
      assert.ok(Math.abs(balance()+0.01)<1e-7);
      payments.push({local:uuid(),amount:0.01,method:'cash',status:'accepted'});
      bill.remaining=0;
      assert.equal((await post()).body.applied,1);
      assert.equal((await post()).body.applied,0);
      assert.ok(Math.abs(balance())<1e-7);
      assert.equal((app.db.prepare('select stock from products where tenant_id=? and global_id=?').get(tenantId,product) as any).stock,27);
      assert.equal((app.db.prepare('select count(*) n from archived_payments where transaction_id=?').get(tx) as any).n,3);
    } finally { session.__resetSessionStateForTests();session.__setClientFactory(); }
  }
});

test("009: middle shop can prepare its own received SKU for resale without leaking upstream data or reposting stock",async()=>{
  const s=setup(), other=setup(), off=setup(false);
  const session=await import('../server/session.js');
  const {randomUUID:uuid,createHash}=await import('node:crypto');
  const store=await newStore(s.as,{name:'Local wholesale',mode:'wholesale'});
  const foreign=await newStore(other.as,{name:'Other',mode:'hybrid'});
  const resale=(cmd:string,params:any={},as=s.as)=>app.api('POST','/api/commerce/resale',{...as,body:{cmd,store:store.global_id,...params}});
  const sku=uuid(),unrelated=uuid();
  const add=app.db.prepare("insert into products(tenant_id,name,stock,price,unit,global_id) values (?,'Local water',0,7,'carton',?)");
  const product=add.run(s.tenantId,sku).lastInsertRowid;
  add.run(s.tenantId,unrelated);
  assert.equal((await resale('view',{},off.as)).status,409);
  assert.equal((await resale('view',{store:foreign.global_id})).status,409);
  assert.equal((await resale('view',{},other.as)).status,409);
  assert.equal((await resale('draft',{product:unrelated})).status,409);
  const supplier=uuid(),buyer=uuid(),incoming=uuid(),outgoing=uuid();
  const upstreamKey='upstream-private';
  let downstream:any;
  session.__setClientFactory(()=>({
    auth:{setSession:async()=>({data:{}})},
    rpc:async(fn:string,{cmd,payload}:any)=>{
      if (fn==='b2b_network') {
        assert.deepEqual(payload,{roles:['distributor','wholesaler'],revision:1});
        return {data:{roles:payload.roles,revision:2,partners:{}}};
      }
      if (fn==='b2b_trade') return {data:{id:payload.order,revision:2,receipts:{},
        lines:[payload.order===incoming?{offer:upstreamKey,base:'carton',factor:1}:downstream]}};
      assert.equal(fn,'b2b_fulfill');
      assert.ok(!JSON.stringify(payload).includes(sku));
      return {data:{event:uuid(),order:payload.order,revision:3,state:'shipped'}};
    }
  }) as any);
  try {
    await session.setActiveSession(s.tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
    const roles=await app.api('POST','/api/commerce/network',{...s.as,body:{cmd:'roles',
      payload:{roles:['distributor','wholesaler'],revision:1,tenant_id:other.tenantId}}});
    assert.equal(roles.body.revision,2);
    const trade=(cmd:string,p:any)=>app.api('POST','/api/commerce/trade',{...s.as,body:{cmd,payload:{request:uuid(),revision:2,...p}}});
    assert.equal((await trade('receive',{id:supplier,order:incoming,shipment:uuid(),
      lines:{[upstreamKey]:{qty:93,reason:'damaged',product:sku}}})).status,200);
    const first=(await resale('view')).body;
    assert.equal(first.items.length,1);
    assert.equal(first.items[0].received,93);
    assert.equal(first.items[0].published,null);
    assert.equal((await resale('draft',{product:sku,published:true,price:1})).body.created,true);
    assert.equal((await resale('draft',{product:sku})).body.created,false);
    const listing=app.db.prepare('select global_id,published,title from store_listings where tenant_id=? and product_id=?').get(s.tenantId,product) as any;
    assert.equal(listing.published,0);
    assert.equal(listing.title,null);
    app.db.prepare("update store_listings set title='My water',published=1 where tenant_id=? and product_id=?").run(s.tenantId,product);
    assert.equal((await resale('draft',{product:sku})).body.created,false);
    const offer=createHash('md5').update([listing.global_id,sku,'base',1,'carton'].join(':')).digest('hex');
    downstream={offer,listing:listing.global_id,base:'carton',factor:1,key:'base'};
    assert.equal((await trade('ship',{id:buyer,order:outgoing,lines:{[offer]:{qty:20}}})).status,200);
    const report=(await resale('view',{search:'water'})).body;
    assert.equal(report.items.length,1);
    const x=report.items[0];
    assert.deepEqual([x.stock,x.received,x.dispatched,x.published],[73,93,20,1]);
    assert.ok(!JSON.stringify(report).includes(supplier));
    assert.equal((await resale('view',{store:foreign.global_id},other.as)).body.items.length,0);
    assert.equal((app.db.prepare('select price from products where tenant_id=? and id=?').get(s.tenantId,product) as any).price,7);
    assert.equal((app.db.prepare('select count(*) n from stock_adjustments where tenant_id=?').get(s.tenantId) as any).n,2);
  } finally {session.__resetSessionStateForTests();session.__setClientFactory();}
});

test("permissions: a cashier cannot create stores; every store route has a rule", async () => {
  const s = setup();
  const cashier = Number(app.db.prepare("INSERT INTO users (tenant_id, name, role, pin) VALUES (?, 'Cara', 'cashier', '5555')").run(s.tenantId).lastInsertRowid);
  const r = await app.api("POST", "/api/commerce/stores", { tenantId: s.tenantId, userId: cashier, body: { name: "X" } });
  assert.equal(r.status, 403);
  for (const [route,cmd] of [['resale','draft'],['resale','view'],['network','roles'],['network','view']]) {
    assert.equal((await app.api('POST','/api/commerce/'+route,{tenantId:s.tenantId,userId:cashier,body:{cmd}})).status,403);
  }
  for (const cmd of ['list','post','report','accept','decline']) {
    assert.equal((await app.api('POST','/api/commerce/account',{tenantId:s.tenantId,userId:cashier,body:{cmd}})).status,403);
  }
  const { findRule } = await import("../server/permissions.js");
  const connections = "/api/commerce/connections";
  assert.deepEqual(findRule("POST", connections)?.need, { allOf: ["store.manage", "parties.view", "parties.edit"] });
  const denied = await app.api("POST", connections, { tenantId: s.tenantId, userId: cashier, body: { cmd: "join" } });
  assert.equal(denied.status, 403);
  const catalog = "/api/commerce/catalog";
  for (const cmd of ["list","detail","submit","repeat","confirm","ship","receive","cancel","reject"]) {
    assert.equal((await app.api("POST","/api/commerce/trade",{tenantId:s.tenantId,userId:cashier,body:{cmd}})).status,403);
  }
  for (const cmd of ["view","price","share","reset","stop"]) {
    assert.equal((await app.api("POST",catalog,{tenantId:s.tenantId,userId:cashier,body:{cmd}})).status,403);
  }
  const need = findRule("POST",catalog)?.need;
  assert.ok(typeof need === "function");
  assert.deepEqual(need({body:{cmd:"price"}} as any),
    {allOf:["store.manage","parties.view","parties.edit","store.publish","products.edit"]});
  const routes: [string, string, string][] = [
    ["GET", "/api/commerce/stores", "store.view"],
    ["POST", "/api/commerce/stores", "store.manage"],
    ["PUT", "/api/commerce/stores/1", "store.manage"],
    ["POST", "/api/commerce/stores/1/slug", "store.manage"],
    ["POST", "/api/commerce/stores/1/status", "store.manage"],
    ["DELETE", "/api/commerce/stores/1", "store.manage"],
    ["GET", "/api/commerce/stores/1/listings", "store.view"],
    ["GET", "/api/commerce/products/1/listings", "store.view"],
    ["PUT", "/api/commerce/stores/1/listings/2", "store.publish"],
    ["POST", "/api/commerce/stores/1/listings/bulk", "store.publish"],
    ["DELETE", "/api/commerce/stores/1/listings/2", "store.publish"],
  ];
  for (const [m, u, need] of routes) assert.equal(findRule(m, u)?.need, need, `${m} ${u}`);
});

test("reserved addresses: the back office, the storefront and the cloud claim use the same list", async () => {
  const fs = await import("fs");
  const path = await import("path");
  const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "2026-10-19_storefront.sql"), "utf8");
  const m = sql.match(/v_slug = ANY \(ARRAY\[([^\]]+)\]\)/);
  assert.ok(m, "reserved array found in claim_store_slug");
  const cloud = m![1].split(",").map((x) => x.trim().replace(/^'|'$/g, "")).sort();
  assert.deepEqual(cloud, [...commerce.RESERVED_SLUGS].sort());
  const s = setup();
  const store = await newStore(s.as);
  for (const slug of ["mail", "cdn", "dashboard", "demo"]) {
    const r = await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug } });
    assert.equal(r.body.code, "STORE_SLUG_RESERVED", slug);
  }
});

test("wholesale stores can't be opened to the public; hybrid stores can", async () => {
  const s = setup();
  commerce.__setSlugClaimer(okClaimer);
  const ws = await newStore(s.as, { name: "Meat Wholesale", mode: "wholesale" });
  await app.api("POST", `/api/commerce/stores/${ws.id}/slug`, { ...s.as, body: { slug: `meat-${n}` } });
  const refused = await app.api("POST", `/api/commerce/stores/${ws.id}/status`, { ...s.as, body: { status: "active" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "STORE_MODE_NOT_PUBLIC");
  assert.equal(refused.body.field, "mode");
  assert.equal((app.db.prepare("SELECT status FROM stores WHERE id = ?").get(ws.id) as any).status, "draft");

  const t = setup();
  const hy = await newStore(t.as, { name: "Hybrid", mode: "hybrid" });
  await app.api("POST", `/api/commerce/stores/${hy.id}/slug`, { ...t.as, body: { slug: `hybrid-${n}` } });
  assert.equal((await app.api("POST", `/api/commerce/stores/${hy.id}/status`, { ...t.as, body: { status: "active" } })).body.status, "active");
});

test("status explains why a store is not public: commerce off, license, draft, paused, wholesale", async () => {
  const s = setup();
  commerce.__setSlugClaimer(okClaimer);
  const store = await newStore(s.as);
  const reason = async () => (await app.api("GET", "/api/commerce/status", s.as)).body.store;

  let st = await reason();
  assert.equal(st.publicly_visible, false);
  assert.equal(st.not_public_reason, "license", "seeded tenants have no online license");
  app.db.prepare("UPDATE tenants SET online_license_type = 'lifetime' WHERE id = ?").run(s.tenantId);
  assert.equal((await reason()).not_public_reason, "draft");

  await app.api("POST", `/api/commerce/stores/${store.id}/slug`, { ...s.as, body: { slug: `reason-${n}` } });
  await app.api("POST", `/api/commerce/stores/${store.id}/status`, { ...s.as, body: { status: "active" } });
  st = await reason();
  assert.equal(st.publicly_visible, true);
  assert.equal(st.not_public_reason, null);

  // Switching an open store to wholesale keeps it "active" but takes it off the public storefront.
  await app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body: { mode: "wholesale" } });
  st = await reason();
  assert.equal(st.status, "active");
  assert.equal(st.publicly_visible, false);
  assert.equal(st.not_public_reason, "wholesale");
  await app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body: { mode: "retail" } });

  await app.api("POST", `/api/commerce/stores/${store.id}/status`, { ...s.as, body: { status: "paused" } });
  assert.equal((await reason()).not_public_reason, "paused");
  app.db.prepare("UPDATE settings SET value = '0' WHERE tenant_id = ? AND key = 'commerce_enabled'").run(s.tenantId);
  assert.equal((await reason()).not_public_reason, "commerce_off");
});

// ---- 003 Slice 1: ordering settings (specs/003-retail-ordering/contracts/backoffice-api.md) -------------

test("003 ordering settings: defaults keep ordering off; stores created before 003 get the defaults too", async () => {
  const s = setup();
  const store = await newStore(s.as);
  assert.deepEqual(
    [store.settings.ordering_mode, store.settings.pickup_enabled, store.settings.pickup_note, store.settings.delivery_enabled, store.settings.delivery_note, store.settings.min_order_usd],
    ["off", 1, "", 0, "", null],
  );
  // A store row written before 003 (settings without the new keys).
  app.db.prepare("UPDATE stores SET settings = ? WHERE id = ?").run(JSON.stringify({ show_exact_stock: 1 }), store.id);
  const listed = (await app.api("GET", "/api/commerce/stores", s.as)).body.find((x: any) => x.id === store.id);
  assert.equal(listed.settings.ordering_mode, "off");
  assert.equal(listed.settings.show_exact_stock, 1);
});

test("003 ordering settings: WhatsApp mode needs a WhatsApp number and a way to receive the goods", async () => {
  const s = setup();
  const store = await newStore(s.as);
  const put = (body: any) => app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body });

  let r = await put({ settings: { ordering_mode: "whatsapp" } });
  assert.equal(r.status, 400);
  assert.deepEqual([r.body.code, r.body.field], ["STORE_ORDERING_NEEDS_WHATSAPP", "contact_whatsapp"]);

  r = await put({ contact_whatsapp: "71 315 744", settings: { ordering_mode: "whatsapp", pickup_enabled: false, delivery_enabled: false } });
  assert.deepEqual([r.body.code, r.body.field], ["STORE_ORDERING_NEEDS_FULFILMENT", "settings.pickup_enabled"]);

  r = await put({
    contact_whatsapp: "71 315 744",
    settings: { ordering_mode: "whatsapp", pickup_note: "  Back door after 4 pm ", delivery_enabled: true, delivery_note: "Hamra only", min_order_usd: 10.5 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    [r.body.settings.ordering_mode, r.body.settings.pickup_enabled, r.body.settings.pickup_note, r.body.settings.delivery_enabled, r.body.settings.delivery_note, r.body.settings.min_order_usd],
    ["whatsapp", 1, "Back door after 4 pm", 1, "Hamra only", 10.5],
  );

  // Clearing or breaking the number while WhatsApp ordering is on is refused; nothing saved.
  for (const wa of ["", "12345"]) {
    const bad = await put({ contact_whatsapp: wa });
    assert.equal(bad.status, 400, wa);
  }
  assert.equal((await put({ contact_whatsapp: "" })).body.code, "STORE_ORDERING_NEEDS_WHATSAPP");
  const still = (await app.api("GET", "/api/commerce/stores", s.as)).body.find((x: any) => x.id === store.id);
  assert.equal(still.contact_whatsapp, "+96171315744");
  // Turning ordering off first makes the number optional again.
  assert.equal((await put({ settings: { ordering_mode: "off" } })).status, 200);
  assert.equal((await put({ contact_whatsapp: "" })).status, 200);
});

test("003 ordering settings: online orders; field rules for notes and the minimum", async () => {
  const s = setup();
  const store = await newStore(s.as, { name: "Shop", contact_whatsapp: "70 123 456" });
  const put = (settings: any) => app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body: { settings } });
  const bad = async (settings: any, code: string, field: string) => {
    const r = await put(settings);
    assert.equal(r.status, 400, JSON.stringify(settings));
    assert.deepEqual([r.body.code, r.body.field], [code, field], JSON.stringify(settings));
  };
  assert.equal((await put({ ordering_mode: "online" })).status, 200);
  assert.equal((await app.api("PUT", `/api/commerce/stores/${store.id}`, { ...s.as, body: { contact_whatsapp: "" } })).status, 200);
  await bad({ pickup_enabled: false, delivery_enabled: false }, "STORE_ORDERING_NEEDS_FULFILMENT", "settings.pickup_enabled");
  await bad({ ordering_mode: "shop" }, "STORE_SETTINGS_INVALID", "settings.ordering_mode");
  await bad({ pickup_enabled: "yes" }, "STORE_SETTINGS_INVALID", "settings.pickup_enabled");
  await bad({ pickup_note: "x".repeat(201) }, "STORE_SETTINGS_INVALID", "settings.pickup_note");
  await bad({ delivery_note: 5 }, "STORE_SETTINGS_INVALID", "settings.delivery_note");
  await bad({ min_order_usd: -1 }, "STORE_SETTINGS_INVALID", "settings.min_order_usd");
  await bad({ min_order_usd: 100001 }, "STORE_SETTINGS_INVALID", "settings.min_order_usd");
  await bad({ min_order_usd: 1.234 }, "STORE_SETTINGS_INVALID", "settings.min_order_usd");
  await bad({ min_order_usd: "ten" }, "STORE_SETTINGS_INVALID", "settings.min_order_usd");
  assert.equal((await put({ min_order_usd: 0 })).body.settings.min_order_usd, null, "0 means no minimum");
  assert.equal((await put({ min_order_usd: null })).body.settings.min_order_usd, null);
  assert.equal((await put({ min_order_usd: 25 })).body.settings.min_order_usd, 25);
});

test("003 ordering settings: another tenant can't change them", async () => {
  const a = setup();
  const b = setup();
  const store = await newStore(a.as, { name: "Shop", contact_whatsapp: "70 123 456" });
  const r = await app.api("PUT", `/api/commerce/stores/${store.id}`, { ...b.as, body: { settings: { ordering_mode: "whatsapp" } } });
  assert.equal(r.status, 404);
  const mine = (await app.api("GET", "/api/commerce/stores", a.as)).body.find((x: any) => x.id === store.id);
  assert.equal(mine.settings.ordering_mode, "off");
});

test('B2B drafts stay private and isolated, reject stale writes and clear only on success',async()=>{
  const a=setup(), b=setup(), off=setup(false);
  const admin=Number(app.db.prepare("insert into users(tenant_id,name,role) values (?,'Two','admin')").run(a.tenantId).lastInsertRowid);
  const cashier=Number(app.db.prepare("insert into users(tenant_id,name,role) values (?,'Till','cashier')").run(a.tenantId).lastInsertRowid);
  const id='link',order='order',shipment='shipment',version='a'.repeat(32),next='b'.repeat(32);
  const draft=(fields:object,as=a.as)=>app.api('POST','/api/commerce/draft',{...as,body:{id,cmd:'load',...fields}});
  const data={note:'Check price',lines:{tea:{item:{offer:'tea',listing:'l',price:4,unit:'box',factor:4,base:'pcs',title:'Tea'},quantity:2}}};
  const save={cmd:'save',previous:null,version,data};
  assert.equal((await draft(save,off.as)).status,409);
  assert.equal((await draft(save,{...a.as,userId:cashier})).status,403);
  assert.equal((await draft(save)).status,200);
  assert.equal((await draft(save)).status,200);
  assert.deepEqual((await draft({})).body,{version,data});
  assert.deepEqual((await draft({cmd:'carts'})).body,[{id,items:1}]);
  assert.deepEqual((await draft({cmd:'carts'},b.as)).body,[]);
  assert.deepEqual((await draft({cmd:'carts'},{...a.as,userId:admin})).body,[]);
  assert.equal((await draft({},b.as)).body.data,null);
  assert.equal((await draft({},{...a.as,userId:admin})).body.data,null);
  assert.equal((await draft({id:'other'})).body.data,null);
  assert.equal((await draft({...save,version:next})).body.code,'B2B_draft_conflict');
  const count={lines:{tea:{qty:'',product:'',reason:''}},note:'Half counted'};
  assert.equal((await draft({...save,version:next,order,shipment,data:count})).status,200);
  assert.equal((await draft({order,shipment:'another'})).body.data,null);
  assert.deepEqual((await draft({order,shipment})).body.data,count);
  assert.equal((await draft({cmd:'save',order,shipment,previous:next,data:null})).status,200);
  assert.equal((await draft({order,shipment})).body.data,null);
  assert.equal((await draft({...save,version:next,previous:version,data:{...data,note:'x'.repeat(501)}})).status,400);
  const session=await import('../server/session.js');
  let accepted=false, calls=0;
  session.__setClientFactory(()=>({
    auth:{setSession:async()=>({data:{}})},
    rpc:async(fn:string,{cmd,payload}:any)=>{
      assert.equal(fn,'b2b_trade');
      if(cmd==='detail') return {data:{lines:[]}}; // after an order: which items are new here (1.18)
      calls++;
      assert.equal(payload.request,version);
      assert.equal(payload.draft,undefined);
      return {data:accepted?{order,revision:1}:{error:'requote'}};
    }
  }) as any);
  const submit=(request:string)=>app.api('POST','/api/commerce/trade',{...a.as,body:{cmd:'submit',
    payload:{id,draft:true,revision:1,request,lines:{tea:{qty:2,price:4}},note:data.note}}});
  try {
    await session.setActiveSession(a.tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
    assert.equal((await submit(next)).body.code,'B2B_draft_conflict');
    assert.equal(calls,0);
    assert.equal((await submit(version)).body.code,'B2B_requote');
    assert.deepEqual((await draft({})).body.data,data);
    accepted=true;
    assert.equal((await submit(version)).status,200);
    assert.equal((await draft({})).body.data,null);
    assert.equal((await submit(version)).status,409);
    assert.equal(calls,2);
    for(const table of ['transactions','stock_adjustments','b2b_stock_jobs'])
      assert.equal((app.db.prepare('select count(*) n from '+table+' where tenant_id=?').get(a.tenantId) as any).n,0);
  } finally {
    session.__resetSessionStateForTests();
    session.__setClientFactory();
  }
});

test('trading alerts scan invoice pages, suppress settled bills and scope payment decisions to sellers',async()=>{
  const a=setup(),off=setup(false);
  const session=await import('../server/session.js');
  const cashier=Number(app.db.prepare("insert into users(tenant_id,name,role) values (?,'Alerts','cashier')").run(a.tenantId).lastInsertRowid);
  const alerts=(id:string,as=a.as)=>app.api('POST','/api/commerce/account',{...as,body:{cmd:'alerts',payload:{id}}});
  const calls:number[]=[];
  const past=new Date(Date.now()-3600000).toISOString();
  const future=new Date(Date.now()+86400000).toISOString();
  session.__setClientFactory(()=>({
    auth:{setSession:async()=>({data:{}})},
    rpc:async(fn:string,{cmd,payload}:any)=>{
      assert.equal(fn,'b2b_account');
      assert.equal(cmd,'list');
      calls.push(payload.page);
      const bill={remaining:50,due:past,payments:[],lines:['private']};
      return {data:{selling:payload.id==='sell',more:payload.page===0,invoices:payload.page===0?
        [{...bill,receipt:'paid',remaining:0},{...bill,receipt:'late'},{...bill,receipt:'due',due:future}]:
        [{...bill,receipt:'pending',due:future,payments:[{status:'pending'}]},{...bill,receipt:'late'}]}};
    }
  }) as any);
  try {
    await session.setActiveSession(a.tenantId,'test-global','shop@example.com',{access_token:'x',refresh_token:'y'});
    assert.equal((await alerts('sell',{...a.as,userId:cashier})).status,403);
    assert.equal((await alerts('sell',off.as)).status,409);
    const result=await alerts('sell');
    assert.equal(result.status,200);
    assert.deepEqual(calls,[0,1]);
    assert.deepEqual(result.body.map((x:any)=>[x.receipt,x.pending,x.overdue,x.lines]),[['late',false,true,undefined],['pending',true,false,undefined]]);
    assert.deepEqual((await alerts('buy')).body.map((x:any)=>x.receipt),['late']);
  } finally {
    session.__resetSessionStateForTests();
    session.__setClientFactory();
  }
});

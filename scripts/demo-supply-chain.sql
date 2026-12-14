-- Run once in the SQL editor after confirming the four IDs. No auth, license or public storefront changes.
begin;
set local lock_timeout='5s';
set local timezone='UTC';
do $seed$
declare
 ids uuid[]:=array['MANUFACTURER_TENANT_ID','SUPER_WHOLESALER_TENANT_ID',
     'WHOLESALER_TENANT_ID','RETAIL_TENANT_ID']::uuid[];
 labels text[]:=array['demo business','test store','test2 store','my test store'];
 roles text[]:=array['manufacturer','wholesaler','wholesaler','retailer'];
 tiers text[]:=array['super_wholesale','wholesale','retail'];
 groups text[]:=array['Coffee','Tea','Olive oil','Honey','Rice','Pasta','Granola','Juice','Crackers','Dates','Chocolate','Lentils'];
 local_now timestamp:=now() at time zone 'Asia/Beirut';
 tid uuid; shop uuid; shops uuid[]:='{}'; cust uuid; supp uuid; item uuid; invoice uuid;
 staff uuid[]; pos int; product_no int; qty int; sku text; title text; kind text; amt numeric;
 price numeric; cost numeric; paid numeric; stamp timestamp; demo_customer uuid; demo_supplier uuid;
begin
 -- Stop on any account change, missing profile prerequisite, existing fixture or previously linked business.
 for i in 1..4 loop
   tid:=ids[i];
   perform 1 from public.tenants t join auth.users u on u.id=t.global_id
    where t.global_id=tid and lower(trim(t.name))=labels[i] and t.deleted_at is null for update of t;
   if not found or exists(select from public.products where tenant_id=tid and barcode like 'OMNIDEMO-%')
      or exists(select from public.b2b_relationships where tenant_id=tid or buyer_id=tid)
      or exists(select from public.b2b_profiles where tenant_id=tid and cardinality(business_roles)>0)
      or exists(select from public.transactions where tenant_id=tid)
      or exists(select from public.stores where tenant_id=tid and deleted_at is null and (i<>2 or mode is distinct from 'retail'))
   then raise exception 'Review demo baseline for slot %',i; end if;
 end loop;
 for i in 1..4 loop
   tid:=ids[i];
   update public.settings set value='1',updated_at=now(),deleted_at=null where tenant_id=tid and key='commerce_enabled';
   if not found then insert into public.settings(tenant_id,key,value) values(tid,'commerce_enabled','1'); end if;
   insert into public.b2b_profiles(tenant_id,business_roles) values(tid,array[roles[i]])
    on conflict(tenant_id) do update set business_roles=excluded.business_roles,role_revision=public.b2b_profiles.role_revision+1;
   insert into public.stores(tenant_id,name,mode,status,settings,default_language)
    values(tid,'Demo · '||(array['Factory','Super Wholesale','Wholesale','Retail'])[i],
       case when i=4 then 'retail' else 'wholesale' end,'draft','{}','en') returning global_id into shop;
   shops:=array_append(shops,shop);
   insert into public.stakeholders(tenant_id,name,type,balance) values(tid,'Demo · Cedar Market','customer',0) returning global_id into demo_customer;
   insert into public.stakeholders(tenant_id,name,type,balance) values(tid,'Demo · Valley Foods','supplier',0) returning global_id into demo_supplier;
   select array_agg(global_id order by global_id) into staff from public.users where tenant_id=tid and deleted_at is null;
   for j in 1..120 loop
     sku:='OMNIDEMO-'||i||'-'||lpad(j::text,3,'0');
     title:='Demo · '||groups[1+(j-1)%12]||' '||(100+100*((j-1)/12))||' g';
     price:=round((1.25+(j%17)*0.35)*(1+0.25*(i-1)),2);
     cost:=round(price*0.60,2);
     insert into public.products(tenant_id,barcode,name,price,price_wholesale,price_super_wholesale,cost,stock,reorder_point,category,currency,unit,active,track_inventory)
       values(tid,sku,title,price,round(price*0.9,2),round(price*0.8,2),cost,500,30,groups[1+(j-1)%12],'USD','pcs',1,1)
       returning global_id into item;
     insert into public.product_units(tenant_id,product_id,name,factor,price,price_wholesale,price_super_wholesale,sort_order)
       values(tid,item,'Case of 12',12,price*12,round(price*10.5,2),round(price*9.5,2),1);
     insert into public.store_listings(tenant_id,store_id,product_id,published,title,images,sort_order,min_quantity)
       values(tid,shop,item,1,title,'[]',j,case when i=1 then 12 when i=2 then 6 else 1 end);
   end loop;
   -- 30 rolling days, 20 documents/day. The first block is dated today at or before execution.
   for j in 0..599 loop
     pos:=j%20;
     stamp:=((local_now::date-(j/20))::timestamp+least(local_now::time-time '00:00',interval '18 hours')*((pos+1)/21.0)) at time zone 'Asia/Beirut' at time zone 'UTC';
     product_no:=1+((j*37+j/20)%120);
     select p.global_id,p.price,p.cost into strict item,price,cost from public.products p where p.tenant_id=tid
       and p.barcode='OMNIDEMO-'||i||'-'||lpad(product_no::text,3,'0');
     kind:=case when pos%5=0 then 'purchase' else 'sale' end;
     qty:=case when kind='purchase' then 24 else 1+(j%6) end;
     amt:=qty*case when kind='purchase' then cost else price end;
     paid:=case when pos in (3,7,13) then 0 when pos=9 then round(amt/2,2) else amt end;
     insert into public.transactions(tenant_id,stakeholder_id,user_id,type,total_amount,currency,exchange_rate,status,terminal_id,reference,notes,created_at)
       values(tid,case when kind='sale' then demo_customer else demo_supplier end,staff[1+j%nullif(cardinality(staff),0)],kind,amt,'USD',1,'completed',
          'OMNIDEMO-'||i,'OMNIDEMO-'||i||'-'||j,'Synthetic training invoice',stamp) returning global_id into invoice;
     insert into public.transaction_items(transaction_id,product_id,quantity,unit_price,unit_cost,created_at)
       values(invoice,item,qty,amt/qty,cost,stamp);
     if paid>0 then
       insert into public.payments(transaction_id,method,amount,currency,exchange_rate,created_at)
         values(invoice,case when pos=11 then 'card' else 'cash' end,paid,'USD',1,stamp);
     end if;
     update public.products set stock=stock+case when kind='purchase' then qty else -qty end where global_id=item;
     if amt>paid then update public.stakeholders set balance=balance-(amt-paid) where global_id=demo_customer;end if;
   end loop;
   insert into public.cash_flow(tenant_id,type,amount,currency,exchange_rate,reason,created_at)
    values(tid,'in',200,'USD',1,'Demo opening float',now() at time zone 'UTC'),
          (tid,'out',25,'USD',1,'Demo delivery charge',now() at time zone 'UTC');
 end loop;
 for i in 1..3 loop
   insert into public.stakeholders(tenant_id,name,type,price_level,balance) values(ids[i],'Demo · '||labels[i+1],'customer',tiers[i],0) returning global_id into cust;
   insert into public.stakeholders(tenant_id,name,type,balance) values(ids[i+1],'Demo · '||labels[i],'supplier',0) returning global_id into supp;
   insert into public.b2b_relationships(tenant_id,buyer_id,state,price_level,credit_usd,minimum_usd,days,customer,supplier,catalog_store,catalog_shared)
     values(ids[i],ids[i+1],'active',tiers[i],5000,10,14,cust,supp,shops[i],true);
   if (select count(*) from public.stores s cross join lateral public._b2b_offers(s,tiers[i]) where s.global_id=shops[i])<120
   then raise exception 'Missing private offers for slot %',i;end if;
 end loop;
end $seed$;
commit;
select t.name,count(*) invoices,count(*) filter(where x.type='sale') sales,count(*) filter(where x.type='purchase') purchases
 from public.transactions x join public.tenants t on t.global_id=x.tenant_id where x.terminal_id like 'OMNIDEMO-%' group by t.name;

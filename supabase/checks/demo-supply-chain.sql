-- Training network health check
with demo as (select distinct tenant_id from transactions where terminal_id like 'OMNIDEMO-%')
select concat(t.name,' ',p.business_roles,' products=',(select count(*) from products where tenant_id=t.global_id and barcode like 'OMNIDEMO-%'),
' lifetime=',t.local_license_type='lifetime' and t.online_license_type='lifetime',
' current sales=',(select sum(total_amount) from transactions where tenant_id=t.global_id and type='sale' and created_at>=date_trunc('day',now() at time zone 'Asia/Beirut') at time zone 'Asia/Beirut'),
' admin=',(select count(*) from users where tenant_id=t.global_id and role='admin' and deleted_at is null)) result
from demo d join tenants t on t.global_id=d.tenant_id join b2b_profiles p on p.tenant_id=d.tenant_id
union all select concat(a.name,' -> ',b.name,' ',r.price_level,' private offers=',(select count(*) from _b2b_offers(s,r.price_level))) from b2b_relationships r join demo d on d.tenant_id=r.tenant_id join tenants a on a.global_id=r.tenant_id join tenants b on b.global_id=r.buyer_id join stores s on s.global_id=r.catalog_store where r.state='active' and r.catalog_shared and s.mode='wholesale' and s.status='draft'
union all select concat('Invoice mismatches ',count(*)) from transactions t left join transaction_items i on t.global_id=i.transaction_id left join products p on p.global_id=i.product_id where t.terminal_id like 'OMNIDEMO-%' and (p.tenant_id is distinct from t.tenant_id or i.quantity*i.unit_price is distinct from t.total_amount)
union all select concat('Active retail listings ',count(*)) from stores s join store_listings l on l.store_id=s.global_id join demo d on d.tenant_id=s.tenant_id where s.mode='retail' and s.status='active';

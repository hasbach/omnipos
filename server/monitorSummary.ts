import { summarize } from '../src/lib/liveMonitorStats.js';
import { db } from './db.js';
import { listCashAccounts } from './cashAccounts.js';
import { computeRegisterSummary } from './settlement.js';
import type { ActiveSession } from './session.js';

// Invoice totals are already USD. Tender and cash-flow amounts are native currency.
export function monitorSummary(tenantId: number) {
  const rows = db.prepare(['', 'archived_'].map(prefix => `
    SELECT t.id,t.type,t.total_amount,t.user_id,u.name AS user_name,t.created_at AS created_at,
      s.name AS stakeholder_name,
      COALESCE(SUM(CASE WHEN p.method='cash' THEN p.amount / COALESCE(NULLIF(p.exchange_rate,0),1) END),0) AS cash,
      COALESCE(SUM(CASE WHEN p.method!='credit' THEN p.amount / COALESCE(NULLIF(p.exchange_rate,0),1) END),0) AS paid
    FROM ${prefix}transactions t
    LEFT JOIN ${prefix}payments p ON p.transaction_id=t.id AND p.deleted_at IS NULL
    LEFT JOIN users u ON u.id=t.user_id AND u.tenant_id=t.tenant_id
    LEFT JOIN stakeholders s ON s.id=t.stakeholder_id AND s.tenant_id=t.tenant_id
    WHERE t.tenant_id=? AND t.created_at>=datetime('now','localtime','start of day','utc')
      AND t.created_at<datetime('now','localtime','start of day','+1 day','utc')
      AND COALESCE(t.status,'') NOT IN ('void','cancelled','canceled')
      AND t.deleted_at IS NULL
    GROUP BY t.id`).join(' UNION ALL ')+' ORDER BY created_at DESC').all(tenantId,tenantId) as any[];
  const flows = db.prepare(['','archived_'].map(prefix=>`
    SELECT type, SUM(amount / COALESCE(NULLIF(exchange_rate,0),1)) AS amount
    FROM ${prefix}cash_flow WHERE tenant_id=? AND created_at>=datetime('now','localtime','start of day','utc')
      AND created_at<datetime('now','localtime','start of day','+1 day','utc')
      AND deleted_at IS NULL GROUP BY type`).join(' UNION ALL ')).all(tenantId,tenantId) as any[];
  const accounts = listCashAccounts(tenantId,false,true).map(({name,kind,balance_usd})=>({name,kind,balance_usd}));
  if(!accounts.some(a=>a.kind==='drawer')) accounts.unshift({name:'Cash Drawer',kind:'drawer',balance_usd:computeRegisterSummary(tenantId).expectedBalance});
  const stats = summarize(rows,flows);
  return { activities: rows.slice(0,50), summary: { ...stats, accounts, day: new Date().toLocaleDateString('sv-SE') } };
}

// Only publish the small aggregate. Local account IDs cannot safely be joined across registers.
let last = '', checked = 0, published = 0, busy=false, source='';
export async function publishMonitor(session: ActiveSession){
  const now=Date.now();
  if(busy || now-checked<15000) return;
  busy=true; checked=now;
  try {
    // Skip repeated scans of an unchanged register. Recalculate on day rollover and heartbeat.
    const {changes}=db.prepare('select total_changes() as changes').get() as {changes:number};
    const revision=[session.globalId,changes,new Date().toDateString()].join('/');
    if(revision===source && now-published<300000)return;
    const {summary}=monitorSummary(session.localId);
    const key=session.globalId+JSON.stringify(summary);
    if(key===last && now-published<300000){source=revision;return}
    const {error}=await session.client.from('monitor_snapshot').upsert({tenant_id:session.globalId,summary,updated_at:new Date().toISOString()});
    if(!error){last=key;published=now;source=revision}
  } catch(e){console.warn('Monitor refresh unavailable',e instanceof Error?e.message:'offline')}
  finally{busy=false}
}

import { localMidnight, summarize } from './liveMonitorStats';
import { supabase } from './supabase';

// Registers released before monitor snapshots still sync invoices. Never guess account
// balances from device-local account numbers. Page by UUID so a busy store isn't capped at 1000.
export async function cloudDay(tenant:string){
  const start=localMidnight(),end=new Date(start);
  end.setDate(end.getDate()+1);
  const rows=[],flows=[];
  for(const table of ['transactions','cash_flow']){
    let cursor='';
    for(;;){
      let query=supabase.from(table).select(table==='transactions'
        ? 'global_id,type,total_amount,status,user_id,users(name),payments(method,amount,exchange_rate,deleted_at)'
        : 'global_id,type,amount,exchange_rate')
        .eq('tenant_id',tenant).is('deleted_at',null)
        .gte('created_at',start.toISOString()).lt('created_at',end.toISOString()).order('global_id').limit(500);
      if(cursor)query=query.gt('global_id',cursor);
      const {data,error}=await query;
      if(error)throw error;
      for(const row of (data||[]) as any[]){
        cursor=row.global_id;
        if(table==='cash_flow'){
          flows.push({type:row.type,amount:Number(row.amount)/(Number(row.exchange_rate)||1)});
          continue;
        }
        if(['void','cancelled','canceled'].includes(row.status))continue;
        let cash=0,paid=0;
        for(const p of row.payments||[]){
          if(p.deleted_at||p.method==='credit')continue;
          const amount=Number(p.amount)/(Number(p.exchange_rate)||1);
          paid+=amount;
          if(p.method==='cash')cash+=amount;
        }
        rows.push({...row,user_name:row.users?.name,cash,paid});
      }
      if(!data||data.length<500)break;
    }
  }
  return {...summarize(rows,flows),accounts:[],day:start.toLocaleDateString('sv-SE')};
}

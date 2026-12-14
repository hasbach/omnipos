import React,{useEffect,useState} from 'react';
import {Button, Badge, useToast, useConfirm} from '../../components/ui';
import {api} from '../../lib/api';
import {useI18n} from '../../intl/index';
import {formatDateTime,formatMoney} from '../../lib/format';
import {postJson,type LineDraft,type PaymentDraft,type PaymentMethod} from './types';
import type {Stakeholder} from '../../types';

type Adjustment={type:'percentage'|'fixed';value:number};
export type PendingPurchase={
  id:number; revision:number; state:'draft'|'finalized'; total:number|null;
  data:{partyId:number|'';lines:LineDraft[];payments:PaymentDraft[];entryCurrency:string;rate:number;
    globalDiscount:Adjustment;globalTax:Adjustment;notes:string;reference:string;
    newPayAmount?:number;newPayMethod?:PaymentMethod;newPayCurrency?:string;newPayAccountId?:string;
    linkedPoId:string;linkedPoFinal:boolean;priceLevel:string};
};
type Row=Omit<PendingPurchase,'data'>&{partyId:number|'';reference:string;line_count:number;updated_at:string};

export function PurchaseQueue({open,suppliers,resume}:{open:boolean;suppliers:Stakeholder[];resume:(row:PendingPurchase)=>void}){
  const {t,lang}=useI18n();
  const toast=useToast();
  const confirm=useConfirm();
  const [rows,setRows]=useState<Row[]>([]);
  const [failed,setFailed]=useState(false);
  const [revision,refresh]=useState(0);
  useEffect(()=>{
    if(open)return;
    let active=true;
    const load=()=>api.get<Row[]>('/api/purchase-drafts').then(data=>{
      if(active){setRows(data);setFailed(false)}
    }).catch(()=>{if(active)setFailed(true)});
    void load();
    window.addEventListener('focus',load);
    return ()=>{active=false;window.removeEventListener('focus',load)};
  },[open,revision]);
  async function action(row:Row,discard=false){
    try{
      const url='/api/purchase-drafts/'+row.id;
      if(!discard){resume(await api.get<PendingPurchase>(url));return}
      if(!await confirm({title:t('pd_discard')+' #'+row.id+'?',description:t('pd_discard_hint'),confirmLabel:t('pd_discard'),variant:'danger'}))return;
      await postJson(url+'/discard',{revision:row.revision});
      refresh(n=>n+1);
    }catch(e:any){toast.error(e.message);refresh(n=>n+1)}
  }
  if(!rows.length&&!failed)return null;
  return <section className="rounded-xl border border-border bg-surface p-4 space-y-2">
    <div className="flex items-center justify-between"><h2 className="font-semibold">{t('pd_pending')} ({rows.length})</h2>
      <Button variant="ghost" size="sm" onClick={()=>refresh(n=>n+1)}>{t('pd_refresh')}</Button></div>
    {failed&&<p className="text-danger">{t('pd_failed')}</p>}
    <div className="max-h-64 overflow-auto">
      {rows.map(r=><div key={r.id} className="flex flex-wrap items-center gap-3 border-t border-border py-2 text-sm">
        <Badge variant={r.state==='draft'?'warning':'info'}>{t('pd_'+r.state)}</Badge>
        <div className="flex-1 min-w-40">
          <div className="font-semibold">#{r.id} · {suppliers.find(s=>s.id===r.partyId)?.name||t('pd_no_party')} {r.reference}</div>
          <div className="text-xs text-text-3">{formatDateTime(r.updated_at,lang)} · {r.line_count} {t('pd_lines')}</div>
        </div>
        {r.total!=null&&<strong>{formatMoney(r.total,{code:'USD',symbol:'$'})}</strong>}
        {r.state==='draft'&&<Button size="sm" variant="ghost" onClick={()=>action(r,true)}>{t('pd_discard')}</Button>}
        <Button size="sm" variant="secondary" onClick={()=>action(r)}>{t(r.state==='draft'?'pd_resume':'pd_review')}</Button>
      </div>)}
    </div>
  </section>
}

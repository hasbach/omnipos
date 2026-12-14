import React, { useState } from 'react';
import { Button, Field, Input, Select, useConfirm } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { usePermissions } from '../../lib/usePermissions';

type Payment = { id:string; amount:number; method:string; note?:string; status:string; reported:string; decided?:string };
type Bill = {
  receipt:string; shipment:string; order:string; revision:number; issued:string; due:string; daysLate:number;
  party:string|null; amount:number; remaining:number; number?:number; current:boolean; origin:boolean;
  lines:{offer:string;title:string;qty:number;unit:string;price:number}[];
  payments:Payment[];
};
type Statement = { selling:boolean; total:number; overdue:number; aging:number[]; invoices:Bill[]; more:boolean };
type Props = { initialPage?:number; receipt?:string; row:{ id:string; name:string; party:string|null }; parties:{ global_id:string; name:string }[] };
type Change = 'post'|'report'|'accept'|'decline';

export function BusinessAccount({row,parties,initialPage,receipt}:Props) {
  const {t,lang} = useI18n();
  const {can} = usePermissions();
  const confirm = useConfirm();
  const [data,setData] = useState<Statement>();
  const [page,setPage] = useState(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [message,setMessage] = useState('');
  const view=can('orders.view') && can('invoices.view') && can('purchases.view') && can('cash_flow.view');
  React.useEffect(()=>{ if(view && initialPage!==undefined) void run(initialPage); },[initialPage,view,receipt]);
  if (!view) return null;
  const write = can('cash_flow.add') && can('parties.edit');
  const post = write && can('invoices.edit') && can('purchases.edit');
  const l = (key:string)=>t('account_'+key);
  const money = (n:number)=>new Intl.NumberFormat(lang,{currency:'USD',style:'currency',maximumFractionDigits:4}).format(n);
  const date = (s:string)=>new Date(s).toLocaleDateString(lang);
  const partyFor = (bill:Bill)=>parties.find(p=>p.global_id===(bill.party??row.party));
  const rpc = <T,>(cmd:string,payload:object)=>api.post<T>('/api/commerce/account',{cmd,payload:{id:row.id,...payload}});

  async function run(next:number,action?:Change,bill?:Bill,form?:FormData,payment?:Payment) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    let saved = false;
    try {
      if (action && bill && data) {
        const amount = form?.get('amount') ?? payment?.amount;
        const method = String(form?.get('method') ?? payment?.method ?? '');
        const party = partyFor(bill);
        const details = action==='post'
          ? [party?.name,money(bill.amount),l('remaining')+' '+money(bill.remaining),l('post_note')]
          : [money(Number(amount)),l(method),l('record_only')];
        if (!await confirm({title:l(action)+' · '+row.name,description:['#'+bill.receipt.slice(0,8),...details].join(' · '),
          confirmLabel:l(action),variant:action==='decline'?'danger':'primary'})) return;
        await rpc(action,{receipt:bill.receipt,revision:bill.revision,
          ...(action==='post' ? {event:data.selling?bill.shipment:bill.receipt,party:party?.global_id}
            : action==='report' ? {amount,method,note:form?.get('note')} : {payment:payment?.id})});
        window.dispatchEvent(new Event('trading-change'));
        saved = true;
        setMessage(l(action==='post'?'posted':'saved'));
      }
      const result = await rpc<Statement>('list',{page:next});
      setData(result);
      setPage(next);
    } catch (e:any) {
      const code = e.code?.startsWith('B2B_')?e.code.slice(4):'offline';
      if (saved) setData(undefined);
      setError(['party','origin','invalid','mismatch','excess','offline'].includes(code)?l(code):code==='mapping'?t('trade_mapping'):t('b2b_'+code));
    } finally { setBusy(false); }
  }

  return <fieldset disabled={busy} className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto">{l('title')}</strong>
      {data && <Button size="sm" onClick={()=>setData(undefined)}>{t('b2b_hide')}</Button>}
      <Button size="sm" loading={busy} onClick={()=>run(data?page:0)}>{data?t('trade_refresh'):l('open')}</Button>
    </div>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {data && <>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg bg-surface-2 p-3">{l(data.selling?'receivable':'payable')}
          <div className="text-lg font-semibold tabular-nums">{money(data.total)}</div></div>
        <div className="rounded-lg bg-surface-2 p-3">{l('overdue')}
          <div className={'text-lg font-semibold tabular-nums '+(data.overdue?'text-danger':'')}>{money(data.overdue)}</div></div>
      </div>
      {data.overdue>0 && <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {data.aging.map((amount,i)=><div key={i}>
          <dt className="text-xs text-text-2"><bdi>{['1–30','31–60','61–90','90+'][i]}</bdi> {l('days_late')}</dt>
          <dd className="font-semibold tabular-nums">{money(amount)}</dd>
        </div>)}
      </dl>}
      <p className="text-xs text-text-2">{l('policy')} {l('local')}</p>
      {!data.invoices.length && <p>{l('empty')}</p>}
      {data.invoices.map(bill=>{
        const pending = bill.payments.find(p=>p.status==='pending');
        const party = partyFor(bill);
        return <details key={bill.receipt} open={receipt===bill.receipt || undefined} ref={node=>{
          if(node && receipt===bill.receipt && node.dataset.focused!=='1'){
            node.dataset.focused='1'; node.scrollIntoView?.({block:'nearest'});
          }
        }} className="min-w-0 border-t border-border pt-2">
          <summary className="cursor-pointer">
            <strong>#{bill.receipt.slice(0,8)}</strong> · {date(bill.issued)} · {money(bill.amount)} · {l('remaining')} {money(bill.remaining)}
            {bill.daysLate>0 && bill.remaining>0 && <span className="ms-2 text-danger">{bill.daysLate} {l('days_late')}</span>}
            {pending && <span className="ms-2">{l('pending')}</span>}
            {!bill.current && <span className="ms-2 font-semibold">{l('unposted')}</span>}
          </summary>
          <div className="mt-3 grid min-w-0 gap-2">
            <p>{t('trade_orders')} #{bill.order.slice(0,8)} · {l('due')} {date(bill.due)}</p>
            {bill.lines.map(x=><div key={x.offer} className="flex flex-wrap justify-between gap-2">
              <bdi>{x.title} · {x.qty} × {x.unit}</bdi><bdi>{money(x.price*x.qty)}</bdi>
            </div>)}
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-2 p-2">
              <span className="me-auto"><bdi>{party?.name}</bdi> {bill.number && '#'+bill.number} · {l(bill.current?'posted':'unposted')}</span>
              {!bill.current && (!bill.origin ? <span>{l('origin')}</span> : !party ? <span>{l('party')}</span> :
                post && <Button size="sm" onClick={()=>run(page,'post',bill)}>{l('post')}</Button>)}
            </div>
            {bill.payments.map(p=><div key={p.id} className="grid gap-1 border-t border-border pt-2">
              <p>{date(p.reported)} · {l(p.method)} · {money(p.amount)} · {l(p.status)} {p.decided && date(p.decided)}</p>
              {p.note && <bdi className="break-words">{p.note}</bdi>}
              {write && data.selling && p.status==='pending' && <div className="flex flex-wrap gap-2">
                <Button variant="primary" onClick={()=>run(page,'accept',bill,undefined,p)}>{l('accept')}</Button>
                <Button onClick={()=>run(page,'decline',bill,undefined,p)}>{l('decline')}</Button>
              </div>}
            </div>)}
            {write && !data.selling && !pending && bill.remaining>0 && <form key={bill.revision}
              className="flex flex-wrap items-end gap-2" onSubmit={e=>{
                e.preventDefault(); run(page,'report',bill,new FormData(e.currentTarget));
              }}>
              <Field label={l('amount')}><Input name="amount" type="number" required min="0.0001" max={bill.remaining} step="0.0001"/></Field>
              <Field label={l('method')}><Select name="method" options={['cash','card'].map(value=>({value,label:l(value)}))}/></Field>
              <Field label={t('trade_note')} className="grow"><Input name="note" maxLength={250}/></Field>
              <Button type="submit">{l('report')}</Button>
              <p className="w-full text-xs text-text-2">{l('record_only')}</p>
            </form>}
          </div>
        </details>;
      })}
      {(page>0 || data.more) && <div className="flex justify-between">
        <Button disabled={!page} onClick={()=>run(page-1)}>{t('b2b_prev')}</Button>
        {page+1}<Button disabled={!data.more} onClick={()=>run(page+1)}>{t('b2b_next')}</Button>
      </div>}
    </>}
  </fieldset>;
}

import React, { useState } from 'react';
import { Button, Field, Input, Select, useConfirm } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { useTradeDraft } from '../../lib/useTradeDraft';
import type { Detail } from './TradeOrders';

type Product = {
  global_id:string; name:string; barcodes:string[]; unit:string; track_inventory:number; is_bundle:number; deleted_at?:string;
};
type Count = { qty:string; product:string; reason:string };
type Props = { relationship:string; order:Detail; receive:boolean; submit:(data:FormData)=>void };
const productName = (p:Product) => [p.name,p.barcodes?.join(' / '),p.global_id.slice(-6)].filter(Boolean).join(' · ');
const sameUnit = (p:Product,base:string) => (p.unit??'pcs').trim().toLowerCase()===base.trim().toLowerCase();

function Match({products,base,offer,value,onChange}:{
  products:Product[];base:string;offer:string;value:string;onChange:(id:string)=>void
}) {
  const {t} = useI18n();
  const [query,setQuery] = useState('');
  const chosen = products.find(p=>p.global_id===value && sameUnit(p,base));
  const matches = products.filter(p=>p!==chosen && sameUnit(p,base) &&
    productName(p).toLowerCase().includes(query.trim().toLowerCase())).slice(0,40);
  if (chosen) matches.unshift(chosen);
  return <div className="grid min-w-0 grow gap-1">
    <Input placeholder={t('trade_lookup')} aria-label={t('trade_lookup')} value={query} onChange={e=>setQuery(e.target.value)}/>
    <Select required aria-label={t('trade_match')} name={'product-'+offer} value={chosen?.global_id ?? ''}
      onChange={e=>onChange(e.target.value)}
      options={[{value:'',label:t('trade_match')+' · '+base},...matches.map(p=>({value:p.global_id,label:productName(p)}))]}/>
    {value && !chosen && <span className="text-danger">{t('trade_mapping')}</span>}
  </div>;
}

export function Receipts(props:Props) {
  const {order} = props;
  const {t} = useI18n();
  const [selected,setSelected] = useState('');
  const shipments = order.history.filter(h=>h.action==='ship');
  if (!shipments.length || !order.receipts) return null;
  return <section className="grid min-w-0 gap-3">
    <strong>{t('trade_shipments')} · {shipments.filter(h=>order.receipts?.[h.id]).length}/{shipments.length} {t('trade_counted')}</strong>
    {shipments.map(h=><Shipment key={h.id} {...props} h={h} selected={selected} select={setSelected}/>)}
  </section>;
}

function Shipment({relationship,order,receive,submit,h,selected,select}:Props & {
  h:Detail['history'][number];selected:string;select:(id:string)=>void
}) {
  const { t,lang } = useI18n();
  const l = (key:string)=>t('trade_'+key);
  const ask = useConfirm();
  const receipt = order.receipts?.[h.id];
  const event = order.history.find(x=>x.id===receipt?.event);
  const allowed = receive && !receipt;
  const draft = useTradeDraft<Count>(allowed,relationship,order.id,h.id);
  const [products,setProducts] = useState<Product[]>([]);
  const [loading,setLoading] = useState(false);
  const [failed,setFailed] = useState(false);
  const editing = allowed && draft.ready && selected===h.id && !!draft.data;
  const lines = draft.data?.lines ?? {};
  const note = draft.data?.note ?? '';

  async function start() {
    select(h.id);
    setLoading(true);
    setFailed(false);
    try {
      const local = await api.get<Product[]>('/api/products');
      setProducts(local.filter(p=>p.global_id && !p.deleted_at && !p.is_bundle && p.track_inventory!==0));
      if (!draft.data) {
        const counts = Object.entries(h.quantities).filter(([,sent])=>sent>0)
          .map(([key,sent])=>[key,{qty:String(sent),product:'',reason:''}]);
        void draft.update({lines:Object.fromEntries(counts),note:''});
      }
    } catch { setFailed(true); select(''); }
    finally { setLoading(false); }
  }
  function change(key:string,patch:Partial<Count>) {
    void draft.update({lines:{...lines,[key]:{...lines[key],...patch}},note});
  }
  async function discard() {
    if (await ask({title:l('discard'),description:'#'+h.id.slice(0,8),confirmLabel:l('discard'),variant:'danger'})) {
      await draft.update(null);
      select('');
    }
  }
  return <form className="grid min-w-0 gap-2 rounded-lg border border-border p-3"
    onSubmit={e=>{
      e.preventDefault();
      if (!editing || loading || !draft.version || draft.status!=='saved') return;
      const form = new FormData(e.currentTarget);
      form.set('shipment',h.id);
      form.set('draft',draft.version);
      const chosen = new Set(form.values());
      for (const p of products) {
        if (chosen.has(p.global_id)) form.set('name-'+p.global_id,productName(p));
      }
      submit(form);
    }}>
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto">#{h.id.slice(0,8)} · {new Date(h.date).toLocaleString(lang)}</strong>
      <span>{l(receipt ? Object.keys(receipt.shortages).length?'discrepancy':'received' : 'uncounted')}</span>
      {allowed && !selected && <Button type="button" disabled={!draft.ready} onClick={start}>
        {l(draft.data?'resume_count':'inspect')}</Button>}
    </div>
    {allowed && draft.status!=='ready' && <span role="status" className="text-xs">{l('draft_'+draft.status)}</span>}
    {allowed && (draft.status==='error' || draft.status==='conflict') && <Button type="button" size="sm"
      onClick={()=>{ if (!draft.ready) select(''); draft.retry(); }}>{l(draft.ready?'retry':'refresh')}</Button>}
    {failed && <p role="alert">{t('b2b_offline')}</p>}
    {order.lines.map(x=>{
      const k=x.offer, sent=h.quantities[k], line=lines[k];
      if (!sent) return null;
      const qty=line?.qty ? Number(line.qty) : NaN;
      const shortage=receipt?.shortages[k];
      return <div key={k} className="grid min-w-0 gap-2 border-t border-border pt-2">
        <div><bdi>{x.title}</bdi> · {sent} × {x.unit} ({x.factor} {x.base})
          {event && <> · {l('received')} {event.quantities[k]}</>}
          {shortage && <strong className="ms-2 text-danger">{shortage.qty} · {l(shortage.reason)}</strong>}
        </div>
        {editing && !loading && <div className="flex flex-wrap items-end gap-2">
          <Field label={l('received')} className="w-28">
            <Input name={k} required type="number" min={0} max={sent} step={1} value={line?.qty ?? ''}
              onChange={e=>change(k,{qty:e.target.value})}/>
          </Field>
          {qty>0 && <>
            <span>+{Number((qty*x.factor).toFixed(6))} {x.base}</span>
            <Match products={products} base={x.base} offer={k} value={line.product} onChange={product=>change(k,{product})}/>
          </>}
          {qty<sent && <Field label={l('reason')}><Select name={'why-'+k} required value={line.reason}
            onChange={e=>change(k,{reason:e.target.value})}
            options={['','damaged','missing','rejected','other'].map(value=>({value,label:value?l(value):'—'}))}/></Field>}
        </div>}
      </div>;
    })}
    {event?.note && <p><bdi>{event.note}</bdi></p>}
    {editing && !loading && <>
      <p className="text-xs">{l('receipt_note')}</p>
      <Field label={l('note')}><Input name="note" maxLength={500} value={note} onChange={e=>void draft.update({lines,note:e.target.value})}/></Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={draft.status!=='saved'} variant="primary">{l('receive')}</Button>
        <Button type="button" onClick={async()=>{if(await draft.flush()) select('');}}>{l('save_close')}</Button>
        <Button type="button" onClick={discard}>{l('discard')}</Button>
      </div>
    </>}
  </form>;
}

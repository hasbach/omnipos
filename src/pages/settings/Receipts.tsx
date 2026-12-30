import React, { useState } from 'react';
import { Button, Combobox, Field, Input, Select, useConfirm } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { useTradeDraft } from '../../lib/useTradeDraft';
import { piecesFor } from '../../lib/unitKinds';
import type { Detail } from './TradeOrders';

type Product = {
  global_id:string; name:string; barcodes:string[]; unit:string; units?:{name:string;factor:number}[]; track_inventory:number; is_bundle:number; deleted_at?:string;
};
type Count = { qty:string; product:string; reason:string; pieces?:string };
/** Which of my products an item is (server/b2bProducts.ts). `how` 'new' = not in my list yet: receiving adds it. */
type Known = { product:string|null; name:string|null; unit:string|null; pieces:number|null; sure:boolean; how:'linked'|'barcode'|'name'|'new' };
type Props = { relationship:string; order:Detail; receive:boolean; submit:(data:FormData)=>void };
const productName = (p:Product) => [p.name,p.barcodes?.join(' / '),p.global_id.slice(-6)].filter(Boolean).join(' · ');

function Match({products,offer,value,known,onChange}:{
  products:Product[];offer:string;value:string;known?:Known;onChange:(id:string)=>void
}) {
  const {t} = useI18n();
  // The combobox draws at most its first rows; typing searches name, barcodes and all products.
  const options = [
    ...(known?.how==='new' ? [{value:'new',label:t('trade_new_item').replace('{name}',known.name??'')}] : []),
    ...products.map(p=>({value:p.global_id,label:p.name,secondary:p.barcodes?.[0],keywords:p.barcodes?.join(' ')})),
  ];
  return <div className="min-w-52 grow">
    <Combobox aria-label={t('trade_match')} placeholder={t('trade_match')} value={value} options={options} onChange={onChange}/>
    <input type="hidden" name={'product-'+offer} value={value}/>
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
  const [known,setKnown] = useState<Record<string,Known>>({});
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
      const [local,found] = await Promise.all([api.get<Product[]>('/api/products'),
        api.post<Record<string,Known>>('/api/commerce/match',{id:relationship,lines:order.lines.filter(x=>h.quantities[x.offer]>0)})]);
      setKnown(found);
      setProducts(local.filter(p=>p.global_id && !p.deleted_at && !p.is_bundle && p.track_inventory!==0));
      if (!draft.data) {
        const counts = Object.entries(h.quantities).filter(([,sent])=>sent>0)
          .map(([key,sent])=>[key,{qty:String(sent),reason:'',product:found[key]?.product ?? (found[key]?.how==='new'?'new':''),
            pieces:found[key]?.pieces?String(found[key].pieces):''}]);
        void draft.update({lines:Object.fromEntries(counts),note:''});
      }
    } catch { setFailed(true); select(''); }
    finally { setLoading(false); }
  }
  function change(key:string,patch:Partial<Count>) {
    void draft.update({lines:{...lines,[key]:{...lines[key],...patch}},note});
  }
  // Another product chosen by hand: work the pieces out again from its own units.
  function choose(key:string,product:string) {
    const line=order.lines.find(x=>x.offer===key)!, p=products.find(x=>x.global_id===product), k=known[key];
    const pieces=product==='new' || product===k?.product ? k?.pieces : p ? piecesFor({unit:line.unit,factor:line.factor,base:line.base,content:line.content ?? line.details?.content},p)?.pieces : null;
    change(key,{product,pieces:pieces?String(pieces):''});
  }
  async function discard() {
    if (await ask({title:l('discard'),description:'#'+h.id.slice(0,8),confirmLabel:l('discard'),variant:'danger'})) {
      await draft.update(null);
      select('');
    }
  }
  const mine = (product:string,k?:Known) => products.find(p=>p.global_id===product)?.unit || (product==='new' ? k?.unit : '') || 'pcs';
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
      form.set('name-new',l('new_short'));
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
          {x.free_of && <strong className="ms-2 text-success">{t('promo_free_goods')}</strong>}
          {event && <> · {l('received')} {event.quantities[k]}</>}
          {shortage && <strong className="ms-2 text-danger">{shortage.qty} · {l(shortage.reason)}</strong>}
        </div>
        {editing && !loading && <div className="flex flex-wrap items-end gap-2">
          <Field label={l('received')} className="w-28">
            <Input name={k} required type="number" min={0} max={sent} step={1} value={line?.qty ?? ''}
              onChange={e=>change(k,{qty:e.target.value})}/>
          </Field>
          {qty>0 && <>
            <Match products={products} offer={k} value={line.product} known={known[k]} onChange={product=>choose(k,product)}/>
            <Field label={l('pieces_in').replace('{unit}',x.unit).replace('{base}',mine(line.product,known[k]))} className="w-40">
              <Input name={'pieces-'+k} required type="number" min={0.000001} step="any" invalid={!(Number(line.pieces)>0)} value={line.pieces ?? ''}
                onChange={e=>change(k,{pieces:e.target.value})}/>
            </Field>
            <span className={'pb-2 text-sm font-semibold '+(Number(line.pieces)>0?'text-success':'text-danger')}>
              {Number(line.pieces)>0 ? '+'+Number((qty*Number(line.pieces)).toFixed(6))+' '+mine(line.product,known[k]) : l('pieces_ask')}</span>
            {known[k] && line.product===(known[k].product ?? 'new') && !known[k].sure && Number(line.pieces)>0 && <span className="pb-2 text-xs text-accent">{l('pieces_check')}</span>}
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

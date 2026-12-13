import React, { useState } from 'react';
import { Button, Field, Input, Select } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import type { Detail } from './TradeOrders';

type Product = {
  global_id:string; name:string; barcodes:string[]; unit:string; track_inventory:number; is_bundle:number; deleted_at?:string;
};
type Props = { order:Detail; receive:boolean; submit:(data:FormData)=>void };
const productName = (p:Product) => [p.name,p.barcodes?.join(' / '),p.global_id.slice(-6)].filter(Boolean).join(' · ');

function Match({products,base,offer}:{products:Product[];base:string;offer:string}) {
  const {t} = useI18n();
  const [query,setQuery] = useState('');
  const matches = products.filter(p=>(p.unit??'pcs').trim().toLowerCase()===base.trim().toLowerCase() &&
    productName(p).toLowerCase().includes(query.trim().toLowerCase())).slice(0,40);
  return <div className="grid min-w-0 grow gap-1">
    <Input placeholder={t('trade_lookup')} aria-label={t('trade_lookup')} value={query} onChange={e=>setQuery(e.target.value)}/>
    <Select key={query} required aria-label={t('trade_match')} name={'product-'+offer} defaultValue=""
      options={[{value:'',label:t('trade_match')+' · '+base},...matches.map(p=>({value:p.global_id,label:productName(p)}))]}/>
  </div>;
}

export function Receipts({order,receive,submit}:Props) {
  const { t,lang } = useI18n();
  const l = (key:string)=>t('trade_'+key);
  const [selected,setSelected] = useState('');
  const [products,setProducts] = useState<Product[]>([]);
  const [amounts,setAmounts] = useState<Record<string,number>>({});
  const [loading,setLoading] = useState(false);
  const [failed,setFailed] = useState(false);
  const shipments = order.history.filter(h=>h.action==='ship');
  if (!shipments.length || !order.receipts) return null;

  async function start(id:string,counts:Record<string,number>) {
    setLoading(true);
    setFailed(false);
    try {
      const local = await api.get<Product[]>('/api/products');
      setProducts(local.filter(p=>p.global_id && !p.deleted_at && !p.is_bundle && p.track_inventory!==0));
      setAmounts({...counts});
      setSelected(id);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }
  return <section className="grid min-w-0 gap-3">
    <strong>{l('shipments')} · {shipments.filter(h=>order.receipts?.[h.id]).length}/{shipments.length} {l('counted')}</strong>
    {failed && <p role="alert">{t('b2b_offline')}</p>}
    {shipments.map(h=>{
      const receipt = order.receipts?.[h.id];
      const event = order.history.find(x=>x.id===receipt?.event);
      const editing = selected===h.id && !receipt;
      return <form key={h.id} className="grid min-w-0 gap-2 rounded-lg border border-border p-3"
        onSubmit={e=>{
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          form.set('shipment',h.id);
          const chosen = new Set(form.values());
          for (const p of products) {
            if (chosen.has(p.global_id))
              form.set('name-'+p.global_id,productName(p));
          }
          submit(form);
        }}>
        <div className="flex flex-wrap items-center gap-2">
          <strong className="me-auto">#{h.id.slice(0,8)} · {new Date(h.date).toLocaleString(lang)}</strong>
          <span>{l(receipt ? Object.keys(receipt.shortages).length?'discrepancy':'received' : 'uncounted')}</span>
          {receive && !receipt && !selected && <Button disabled={loading} onClick={()=>start(h.id,h.quantities)}>{l('inspect')}</Button>}
        </div>
        {order.lines.map(x=>{
          const k = x.offer, sent = h.quantities[k], qty = amounts[k];
          if (!sent) return null;
          const shortage = receipt?.shortages[k];
          return <div key={k} className="grid min-w-0 gap-2 border-t border-border pt-2">
            <div><bdi>{x.title}</bdi> · {sent} × {x.unit} ({x.factor} {x.base})
              {event && <> · {l('received')} {event.quantities[k]}</>}
              {shortage && <strong className="ms-2 text-danger">{shortage.qty} · {l(shortage.reason)}</strong>}
            </div>
            {editing && <div className="flex flex-wrap items-end gap-2">
              <Field label={l('received')} className="w-28">
                <Input name={k} required type="number" min={0} max={sent} step={1} defaultValue={sent}
                  onChange={e=>setAmounts({...amounts,[k]:e.target.valueAsNumber})}/>
              </Field>
              {qty>0 && <>
                <span>+{Number((qty*x.factor).toFixed(6))} {x.base}</span>
                <Match products={products} base={x.base} offer={k}/>
              </>}
              {qty<sent && <Field label={l('reason')}><Select name={'why-'+k} required defaultValue=""
                options={['','damaged','missing','rejected','other'].map(value=>({value,label:value?l(value):'—'}))}/></Field>}
            </div>}
          </div>;
        })}
        {event?.note && <p><bdi>{event.note}</bdi></p>}
        {editing && <>
          <p className="text-xs">{l('receipt_note')}</p>
          <Field label={l('note')}><Input name="note" maxLength={500}/></Field>
          <div className="flex gap-2">
            <Button type="submit" variant="primary">{l('receive')}</Button>
            <Button type="button" onClick={()=>setSelected('')}>{l('discard')}</Button>
          </div>
        </>}
      </form>;
    })}
  </section>;
}

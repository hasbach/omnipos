import { Receipts } from './Receipts';
import React, { useRef, useState } from 'react';
import { Button, Field, Input, Select, useConfirm, useToast } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { usePermissions } from '../../lib/usePermissions';
import { promoFree } from '../../lib/unitKinds';
import { summarizeCatalog, type CatalogOffer, type Worksheet } from '../../lib/b2bCatalog';

export type Header = { id:string; state:string; revision:number; created_at:string; expires_at:string; total_usd:number };
type Line = CatalogOffer & { ordered:number; confirmed:number; shipped:number; cancelled:number; received:number;
  /** Free goods of a promotion: the paid line they belong to. */ free_of?:string;
  /** What the seller shares so that the item can be added to my products. */ details?:{ content?:{ qty:number; unit:string } | null } };
type Event = { id:string; action:string; actor:string; date:string; reason?:string; note?:string;
  quantities:Record<string,number>; remainder:Record<string,string> };
export type Detail = Header & {
  receipts?:Record<string,{event:string;shortages:Record<string,{qty:number;reason:string}>}>;
  pending?:{operation:'ship'|'receive';client_key:string};
  lines:Line[]; history:Event[]; terms:{ level:string; days:number; credit:number; minimum:number } };
export type Page = { pendingOrders?:string[]; orders:Header[]; more:boolean };
type Props = {
  row:{ id:string; revision:number; selling:boolean; name:string; minimum:number; state:string };
  initialOrder?:string;
  cart?:Worksheet;
  cartNote?:string;
  onNote?:(value:string)=>void;
  cartVersion?:string|null;
  cartReady?:boolean;
  lockCart?:(locked:boolean)=>void;
  replaceCart?:(lines:Worksheet)=>Promise<void>;
};
const reasons = ['short_stock','partial','reduced','damaged','cancelled','substituted','backordered','other'];
// Changing how many paid units are accepted or sent moves the free ones with them (they can still be typed over).
function followFree(form:HTMLFormElement|null,order:Detail,paid:Line,value:number,pending:boolean) {
  const gift = order.lines.find(x=>x.free_of===paid.offer);
  const input = gift && form?.elements.namedItem(gift.offer) as HTMLInputElement|null;
  if (!gift || !input || !paid.promo) return;
  const due = pending ? promoFree(value,paid.promo) : promoFree(paid.shipped+value,paid.promo)-gift.shipped;
  input.value = String(Math.max(0,Math.min(pending?gift.ordered:outstanding(gift),due)));
}
const outstanding = (x:Line) => x.confirmed - x.shipped - x.cancelled;

export function TradeOrders({row,initialOrder,cart = {},replaceCart,lockCart,cartNote,onNote,cartVersion,cartReady}:Props) {
  const { t,lang } = useI18n();
  const { can } = usePermissions();
  const ask = useConfirm();
  const toast = useToast();
  const [page,setPage] = useState(0);
  const [list,setList] = useState<Page>();
  const [order,setOrder] = useState<Detail>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const retry = useRef(new Map<string,string>());
  const view=can('orders.view');
  React.useEffect(()=>{ if(view && initialOrder) void run('detail',initialOrder); },[initialOrder,view]);
  if (!view) return null;
  const l = (key:string) => t('trade_'+key);
  const b = (key:string) => t('b2b_'+key);
  const money = (n:number) => new Intl.NumberFormat(lang,{style:'currency',currency:'USD',maximumFractionDigits:4}).format(n);
  const date = (s:string) => new Date(s).toLocaleString(lang);
  const active = row.state === 'active';
  const manage = can('orders.manage');
  const purchase = manage && !row.selling && active && can('purchases.edit') && replaceCart;
  const summary = summarizeCatalog(cart,row.minimum);
  const pending = order?.state === 'submitted';
  const open = order?.state === 'confirmed' || order?.state === 'backordered';
  const stock = manage && can('stock.adjust') && can('products.view');
  const receive = stock && !row.selling && can('purchases.edit');
  const edit = manage && row.selling && active && (pending || (open && stock && !!order?.receipts && !order?.pending));
  const stop = manage && !order?.pending && (pending || (open && row.selling));
  const action = pending ? 'confirm' : 'ship';
  const stopAction = pending && row.selling ? 'reject' : 'cancel';
  const rpc = <T,>(cmd:string,args:object) => api.post<T>('/api/commerce/trade',{cmd,payload:{id:row.id,...args}});

  async function run(cmd:string, target = order?.id, next = page, form?:FormData, recovery?:string) {
    if (busy) return;
    setBusy(true);
    lockCart?.(true);
    setError('');
    try {
      if (cmd === 'list') {
        setList(await rpc<Page>(cmd,{page:next}));
        setOrder(undefined);
        setPage(next);
        return;
      }
      if (cmd === 'detail') {
        setOrder(await rpc<Detail>(cmd,{order:target}));
        return;
      }
      const submit = cmd === 'submit';
      const note = String(form?.get('note') ?? '').trim();
      const reason = String(form?.get('reason') ?? '') || undefined;
      const shipment = form?.get('shipment') || undefined;
      const lines = cmd==='receive' && order ? Object.fromEntries(order.lines.map(({offer})=>[offer,{
        qty:Number(form?.get(offer)),product:form?.get('product-'+offer),reason:form?.get('why-'+offer),
        pieces:Number(form?.get('pieces-'+offer))||undefined
      }])) : submit ? Object.fromEntries(Object.entries(cart).map(([key,x]) =>
        [key,{qty:x.quantity,price:x.item.price}])) : cmd === action && order ?
        Object.fromEntries(order.lines.map(({offer}) => [offer,{
          qty:Number(form?.get(offer)),rest:form?.get('rest-'+offer)
        }])) : undefined;
      const preview = recovery ? l('retry') : submit ? money(summary.total) : order?.lines.filter(x =>
        lines?.[x.offer] && (cmd!=='receive' || form?.has(x.offer))).map(x =>
        x.title+' · '+x.unit+' × '+lines![x.offer].qty+
        (cmd==='receive' && lines![x.offer].qty ? ' → '+form?.get('name-'+form?.get('product-'+x.offer)) : '')+
        (cmd==='ship' && lines![x.offer].qty<outstanding(x) ? ' · '+l(String(form?.get('rest-'+x.offer))) : '')).join(', ');
      if (!await ask({title:l(cmd)+' · '+row.name,description:[preview,l(cmd==='repeat'?'replace':cmd==='ship'?'dispatch_note':cmd==='receive'?'receipt_note':'notice')].filter(Boolean).join(' — '),
        confirmLabel:l(cmd),variant:cmd==='cancel'||cmd==='reject'?'danger':'primary'})) return;
      if (cmd === 'repeat') {
        const fresh = await rpc<{lines:Line[]}>(cmd,{revision:row.revision,order:target});
        await replaceCart?.(Object.fromEntries(fresh.lines.map(item => [item.offer,{item,quantity:item.ordered}])));
        setOrder(undefined);
        return;
      }
      const payload = {revision:submit ? row.revision : order?.revision,order:submit ? undefined : target,lines,reason,note,shipment};
      const key = JSON.stringify([cmd,payload]);
      const draft = submit ? cartVersion : cmd==='receive' ? form?.get('draft') : null;
      const request = recovery ?? draft ?? retry.current.get(key) ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
        n => n.toString(16).padStart(2,'0')).join('');
      retry.current.set(key,String(request));
      const saved = await rpc<{order:string;added?:string[]}>(cmd,{...payload,request,draft:!!draft});
      retry.current.delete(key);
      window.dispatchEvent(new Event('trading-change'));
      if (submit) await replaceCart?.({});
      if (saved.added?.length) toast.success(t('trade_added_items').replace('{items}',saved.added.join(', ')));
      setOrder(undefined);
      setList(undefined);
      setPage(0);
      try { setOrder(await rpc<Detail>('detail',{order:saved.order})); }
      catch { setError(l('saved')); }
    } catch (e:any) {
      const code = e.code?.startsWith('B2B_') ? e.code.slice(4) : 'offline';
      if (code==='draft_conflict') { setError(l('draft_conflict')); return; }
      if (code==='pending' && target) {
        try { setOrder(await rpc<Detail>('detail',{order:target})); }
        catch { /* Keep the last confirmed snapshot available offline. */ }
      }
      setError(['pending','upgrade','busy_product','mapping','short_stock','invalid','unavailable','requote','pieces','below_minimum','excess','empty_action','reason_required'].includes(code) ? l(code) : b(code));
    } finally { setBusy(false); lockCart?.(false); }
  }

  const heading = (x:Header) => <span><bdi>#{x.id.slice(0,8)}</bdi> · {date(x.created_at)} · {l(x.state)} · {l('ordered')} {money(x.total_usd)}</span>;
  return <fieldset disabled={busy} className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
    {purchase && !!Object.keys(cart).length && <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{
      e.preventDefault();
      if (cartReady && cartVersion && !summary.short.size && !summary.remaining && Object.keys(cart).length<=100)
        run('submit',undefined,0,new FormData(e.currentTarget));
    }}>
      <Field label={l('note')} className="grow"><Input name="note" value={cartNote} onChange={e=>onNote?.(e.target.value)} maxLength={500}/></Field>
      <Button type="submit" variant="primary" disabled={!cartReady || !cartVersion || !!summary.short.size || !!summary.remaining || Object.keys(cart).length>100}>
        {l('submit')} · {money(summary.total)}</Button>
      {Object.keys(cart).length>100 && <p>{l('limit')}</p>}
    </form>}
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto">{l('orders')}</strong>
      {order && <Button size="sm" onClick={()=>run('detail')}>{l('refresh')}</Button>}
      <Button size="sm" onClick={()=>run('list')}>{l(order || !list?'list':'refresh')}</Button>
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {list && !order && <>
      {list.pendingOrders?.map(id=><Button key={id} onClick={()=>run('detail',id)}>
        {l('retry')} · #{id.slice(0,8)}</Button>)}
      {!list.orders.length && <p>{l('empty')}</p>}
      {list.orders.map(x=><button key={x.id} className="border-t border-border py-2 text-start hover:underline"
        onClick={()=>run('detail',x.id)}>{heading(x)}</button>)}
      {(page>0 || list.more) && <div className="flex justify-between">
        <Button disabled={!page} onClick={()=>run('list',undefined,page-1)}>{b('prev')}</Button>
        {page+1}<Button disabled={!list.more} onClick={()=>run('list',undefined,page+1)}>{b('next')}</Button>
      </div>}
    </>}
    {order?.pending && <div role="alert">
      {error!==l('pending') && <p>{l('pending')}</p>}
      {(order.pending.operation==='receive'?receive:stock) && <Button onClick={()=>run(order.pending!.operation,order.id,page,undefined,order.pending!.client_key)}>
        {l('retry')} · {l(order.pending.operation)}</Button>}
    </div>}
    {order && <form key={order.id+order.revision} className="grid min-w-0 gap-3" onSubmit={e=>{
      e.preventDefault();
      const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
      if (button?.value) run(button.value,order.id,page,new FormData(e.currentTarget));
    }}>
      <strong>{heading(order)}</strong>
      {pending && <p>{l('expires')} {date(order.expires_at)}</p>}
      <p className="text-xs">{b(order.terms.level)} · {b('days')} {order.terms.days} · {b('credit')} {money(order.terms.credit)}
        {' · '}{b('minimum')} {money(order.terms.minimum)}</p>
      {order.lines.map(x=><div key={x.offer} className="flex flex-wrap items-end gap-2 border-t border-border pt-2">
        <div className="grow">
          <strong><bdi>{x.title}</bdi> · {x.unit} · {x.free_of ? <span className="text-success">{t('promo_free_goods')}</span> : money(x.price)}</strong>
          {x.promo && <span className="ms-2 text-xs font-semibold text-success">{t('promo_line').replace('{buy}',String(x.promo.buy)).replace('{free}',String(x.promo.free))}</span>}
          <p className="text-xs">{(['ordered','confirmed','shipped','cancelled','received'] as const).map(k=>l(k)+' '+x[k]).join(' · ')}
            {open && <> · {l('remaining')} {outstanding(x)}</>}</p>
        </div>
        {edit && (pending || outstanding(x)>0) && <>
          <Field label={l(pending?'accept':'dispatch')} className="w-28">
            <Input name={x.offer} type="number" required min={0} step={1} max={pending?x.ordered:outstanding(x)} defaultValue={pending?x.ordered:0}
              onChange={e=>followFree(e.currentTarget.form,order,x,Number(e.currentTarget.value)||0,pending)}/>
          </Field>
          {!pending && <Field label={l('remaining')}><Select name={'rest-'+x.offer}
            options={['backorder','cancel'].map(value=>({value,label:l(value)}))}/></Field>}
        </>}
      </div>)}
      {(edit || stop) && <div className="flex flex-wrap items-end gap-2">
        <Field label={l('reason')}><Select name="reason" options={['',...reasons].map(value=>({value,label:value?l(value):'—'}))}/></Field>
        <Field label={l('note')} className="grow"><Input name="note" maxLength={500}/></Field>
        {edit && <Button type="submit" value={action} variant="primary">{l(action)}</Button>}
        {stop && <Button type="submit" formNoValidate value={stopAction}>{l(stopAction)}</Button>}
      </div>}
      <p className="text-xs text-text-2">{l('notice')}</p>
      {purchase && <Button type="button" onClick={()=>run('repeat')}>{l('repeat')}</Button>}
      <details><summary className="cursor-pointer">{l('history')}</summary>
        {order.history.map(h=><div key={h.id} className="mt-2 break-words border-t border-border py-2 text-xs">
          <strong>{date(h.date)} · {l(h.actor)} · {l(h.action)}</strong>
          <p>{h.reason && l(h.reason)} <bdi>{h.note}</bdi></p>
          {order.lines.map(x=>h.quantities[x.offer]!=null && <div key={x.offer}>{x.title} · {x.unit} × {h.quantities[x.offer]}
            {h.remainder?.[x.offer] && <> · {l(h.remainder[x.offer])}</>}</div>)}
        </div>)}
      </details>
    </form>}
    {order && <Receipts relationship={row.id} key={'receipts-'+order.id+order.revision} order={order} receive={receive && !order.pending}
      submit={form=>run('receive',order.id,page,form)}/>}
  </fieldset>;
}

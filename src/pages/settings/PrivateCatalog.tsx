import { useTradeDraft } from '../../lib/useTradeDraft';
import { TradeOrders } from './TradeOrders';
import React, { useState } from 'react';
import { Gift } from 'lucide-react';
import { Button, Field, Input, useConfirm } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { usePermissions } from '../../lib/usePermissions';
import { promoFree } from '../../lib/unitKinds';
import { summarizeCatalog, type CatalogOffer, type Worksheet } from '../../lib/b2bCatalog';

type Result = { revision: number; shared: boolean; store: string; items: CatalogOffer[]; more: boolean };
type Action = 'view' | 'share' | 'stop' | 'price' | 'reset';
type Props = {
  row: { state:string; id: string; revision: number; selling: boolean; name: string; minimum: number };
  store?: string;
  openCatalog?:boolean;
  initialOrder?:string;
  onRevision: (revision: number) => void;
};

export function PrivateCatalog({ row, store, onRevision, openCatalog, initialOrder }: Props) {
  const { t, lang } = useI18n();
  const { can } = usePermissions();
  const confirm = useConfirm();
  const label = (key: string) => t('b2b_' + key);
  const usd = (amount: number) => new Intl.NumberFormat(lang, {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4,
  }).format(amount);
  const publish = row.selling && can('store.publish');
  const [data, setData] = useState<Result>();
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const editable = !row.selling && can('orders.view') && can('orders.manage') && can('purchases.edit');
  const draft = useTradeDraft<Worksheet[string]>(editable,row.id);
  const lines = draft.data?.lines ?? {};
  const note = draft.data?.note ?? '';
  const hasCart = Object.keys(lines).length>0;
  const trade = (key:string)=>t('trade_'+key);
  async function close() {
    if (!draft.ready || await draft.flush()) clear();
  }
  async function discard() {
    if (await confirm({title:trade('discard_cart'),description:row.name,confirmLabel:trade('discard_cart'),variant:'danger'}))
      await draft.update(null);
  }
  const summary = summarizeCatalog(lines, row.minimum);
  const clear = () => { setData(undefined); setError(''); setQuery(''); };

  async function run(cmd: Action, nextPage = page, term = search, item?: CatalogOffer, price?: string) {
    if (busy) return;
    if (cmd !== 'view' && !await confirm({
      title: label(cmd === 'share' ? 'share_catalog' : cmd) + ' · ' + row.name,
      description: item ? [item.title, item.unit, usd(Number(price ?? item.tier))].join(' · ') : label(cmd + '_note'),
      confirmLabel: label(cmd === 'share' ? 'share_catalog' : cmd), variant: cmd === 'stop' ? 'danger' : 'primary',
    })) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.post<Result>('/api/commerce/catalog', { cmd, payload: {
        id: row.id, revision: row.revision, store: row.selling ? store : undefined,
        search: term, page: nextPage, offer: item?.offer, price,
      } });
      if (result.revision !== row.revision) onRevision(result.revision);
      if (cmd === 'stop') { clear(); return; }
      setData(result);
      setPage(nextPage);
      setSearch(term);
      setQuery(term);
      return true;
    } catch (e: any) {
      clear();
      setError(e.code?.startsWith('B2B_') ? e.code.slice(4) : 'offline');
    } finally { setBusy(false); }
  }

  React.useEffect(()=>{ if(openCatalog) void run('view',0,''); },[openCatalog,row.id]);

  function quantity(item: CatalogOffer, value: number) {
    const next = { ...lines };
    if (Number.isInteger(value) && value > 0 && value <= 999999) next[item.offer] = { item, quantity: value };
    else delete next[item.offer];
    void draft.update(Object.keys(next).length ? {lines:next,note} : null);
  }

  return <fieldset disabled={busy || locked} className="grid min-w-0 gap-3 rounded-lg border border-border bg-surface-2 p-3">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto">{label('catalog')}{data && <> · <bdi>{data.store}</bdi></>}</strong>
      {!data && <Button size="sm" loading={busy} onClick={() => run('view',0,'')}>{hasCart ? trade('resume_cart') : label(row.selling ? 'preview' : 'browse')}</Button>}
      {data && <Button size="sm" onClick={close}>{hasCart && editable ? trade('save_close') : label('hide')}</Button>}
      {publish && data && !data.shared && <Button size="sm" variant="primary" onClick={() => run('share')}>{label('share_catalog')}</Button>}
      {publish && (data?.shared || error === 'unavailable') && <Button size="sm" onClick={() => run('stop')}>{label('stop')}</Button>}
    </div>
    {editable && draft.status!=='ready' && <div className="flex flex-wrap items-center gap-2 text-xs">
      <span role="status">{trade('draft_'+draft.status)}</span>
      {(draft.status==='error' || draft.status==='conflict') && <Button type="button" size="sm"
        onClick={draft.retry}>{trade(draft.ready?'retry':'refresh')}</Button>}
      {hasCart && draft.ready && <Button size="sm" variant="ghost" onClick={discard}>{trade('discard_cart')}</Button>}
    </div>}
    {error && <p role="alert" className="text-danger">{label(error)}</p>}
    {data && <>
      <p className="text-xs text-text-2">{row.selling ? label(data.shared ? 'shared' : 'private') : editable ? label('estimate') : ''}</p>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); run('view',0,query.trim()); }}>
        <Input aria-label={label('search')} placeholder={label('search')} maxLength={100} value={query} onChange={e => setQuery(e.target.value)} />
        <Button type="submit">{label('find')}</Button>
      </form>
      {!data.items.length && <p>{label('empty')}</p>}
      {data.items.map(item => <div key={item.offer} className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
        <div className="min-w-0 grow">
          <div className="font-semibold"><bdi>{item.title}</bdi> · <bdi>{item.unit}</bdi>
            {item.factor !== 1 && <> ({item.factor} × <bdi>{item.base}</bdi>)</>}</div>
          <div className="text-xs text-text-3">{item.category && <><bdi>{item.category}</bdi> · </>}{t('commerce_stock_' + item.stock)}
            {!!item.minimum && <> · {label('min_qty')} {item.minimum} <bdi>{item.base}</bdi></>}
            {item.content && <> · {t('content_one').replace('{unit}',item.unit).replace('{n}',String(item.content.qty)).replace('{base}',item.content.unit)}</>}</div>
          {item.promo && <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-xs font-semibold text-success"><Gift size={12} aria-hidden="true"/>
            {t('promo_line').replace('{buy}',String(item.promo.buy)).replace('{free}',String(item.promo.free))}</span>}
        </div>
        <div className="font-semibold tabular-nums"><bdi>{usd(item.price)}</bdi>
          {(item.content || item.factor>1) && <div className="text-xs font-normal text-text-3"><bdi>{usd(item.price/(item.content?item.content.qty*item.factor:item.factor))}</bdi> / <bdi>{item.content?.unit ?? item.base}</bdi></div>}
          {item.custom && <div className="text-xs font-normal">{label('tier')} <bdi>{usd(item.tier!)}</bdi></div>}
        </div>
        {publish && can('products.edit') && <form key={data.revision} className="flex flex-wrap items-end gap-2"
          onSubmit={e => { e.preventDefault(); run('price',page,search,item,String(new FormData(e.currentTarget).get('usd'))); }}>
          <Field label={label('custom')} className="w-32">
            <Input name="usd" type="number" min="0.0001" max="999999999.9999" step="0.0001" required defaultValue={item.custom ? item.price : ''} />
          </Field>
          <Button type="submit" size="sm">{label('price')}</Button>
          {item.custom && <Button type="button" size="sm" onClick={() => run('reset',page,search,item)}>{label('reset')}</Button>}
        </form>}
        {!row.selling && <Field label={label('qty')} className="w-24">
          <Input type="number" min={0} max={999999} step={1} disabled={!draft.ready || item.stock==='out_of_stock'}
            value={lines[item.offer]?.quantity ?? ''} onChange={e => quantity(item,e.target.valueAsNumber)} />
        </Field>}
      </div>)}
      {(page > 0 || data.more) && <div className="flex items-center justify-between">
        <Button disabled={!page} onClick={() => run('view',page-1)}>{label('prev')}</Button>
        {page+1}
        <Button disabled={!data.more} onClick={() => run('view',page+1)}>{label('next')}</Button>
      </div>}
      {Object.keys(lines).length > 0 && <div className="grid gap-2 border-t border-border pt-3">
        {Object.values(lines).map(({item,quantity:q}) => <div key={item.offer} className="flex flex-wrap items-center gap-2">
          <span className="me-auto">{q} × <bdi>{item.title}</bdi> · <bdi>{item.unit}</bdi>
            {promoFree(q,item.promo)>0 && <strong className="ms-2 text-success">{t('promo_plus_free').replace('{n}',String(promoFree(q,item.promo)))}</strong>}
            {summary.short.has(item.listing) && <span className="ms-2 text-danger">{label('min_qty')} {item.minimum} {item.base}</span>}</span>
          <bdi>{usd(q*item.price)}</bdi>
          {data.items.filter(i=>i.offer===item.offer && i.price!==item.price).map(i=>
            <Button key={i.offer} size="sm" disabled={!draft.ready || i.stock==='out_of_stock'}
              onClick={()=>quantity(i,q)}>{trade('update_price')} · {usd(i.price)}</Button>)}
          <Button size="sm" disabled={!draft.ready} variant="ghost" onClick={() => quantity(item,0)}>{label('remove')}</Button>
        </div>)}
        <strong>{label('total')} <bdi>{usd(summary.total)}</bdi></strong>
        {summary.remaining > 0 && <span>{label('remaining')} <bdi>{usd(summary.remaining)}</bdi></span>}
      </div>}
    </>}
    <TradeOrders initialOrder={initialOrder} row={row} cart={data && draft.ready ? lines : {}} cartNote={note}
      cartVersion={draft.version} cartReady={draft.status==='saved'}
      onNote={value=>void draft.update({lines,note:value})} lockCart={setLocked} replaceCart={async fresh => {
      if (!Object.keys(fresh).length) draft.completed();
      else if (draft.ready && await run('view',0,'')) await draft.update({lines:fresh,note:''});
    }}/>
  </fieldset>;
}

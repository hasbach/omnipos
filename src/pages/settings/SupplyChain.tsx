import React, { useState } from 'react';
import { Button, Checkbox, Input, Select, useConfirm } from '../../components/ui';
import { api } from '../../lib/api';
import { usePermissions } from '../../lib/usePermissions';
import { useI18n } from '../../intl/index';

const roles = ['manufacturer','importer','distributor','wholesaler','retailer','service','other'];
const counters = ['submitted','confirmed','backordered','in_transit'] as const;
type Partner = { roles:string[] } & Record<typeof counters[number],number>;
type Profile = { roles:string[]; revision:number; partners:Record<string,Partner> };
type Row = {id:string; selling:boolean; name:string; state:string};

export function SupplyChain<T extends Row>({rows,store,children}: { store?:string;
  rows:T[]; children:(row:T)=>React.ReactNode;
}) {
  const { t } = useI18n();
  const l = (key:string)=>t('chain_'+key);
  const ask = useConfirm();
  const { can } = usePermissions();
  const [network,setNetwork] = useState<Profile>();
  const [selected,setSelected] = useState<string[]>([]);
  const [direction,setDirection] = useState('all');
  const [role,setRole] = useState('');
  const [search,setSearch] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [saved,setSaved] = useState(false);
  const visible = rows.filter(row=>
    (direction==='all' || (row.selling?'buyers':'suppliers')===direction) &&
    (!role || network?.partners[row.id]?.roles.includes(role)) &&
    row.name.toLowerCase().includes(search.trim().toLowerCase()));
  const changed = network && roles.some(r=>network.roles.includes(r)!==selected.includes(r));

  async function load(save=false) {
    if (busy) return;
    if (save && !await ask({title:l('save'),description:l('privacy')+' '+selected.map(l).join(' · '),
      confirmLabel:l('save'),variant:'primary'})) return;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result=await api.post<Profile>('/api/commerce/network',{
        cmd:save?'roles':'view',payload:save?{roles:selected,revision:network?.revision}:{}
      });
      setNetwork(result);
      setSelected(result.roles);
      setSaved(save);
    } catch(e:any) {
      setError(e.code==='B2B_stale'?l('stale'):l('offline'));
    } finally { setBusy(false); }
  }

  return <>
    {can('orders.view') && <fieldset disabled={busy} className="grid w-full min-w-0 gap-3 rounded-lg border border-border bg-surface-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="me-auto">{l('network')}</strong>
        <Button size="sm" loading={busy} onClick={()=>load()}>{l(network?'refresh':'view')}</Button>
      </div>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {network && <>
        <div className="grid gap-2 sm:grid-cols-2">
          {[false,true].map(selling=>{
            const links=rows.filter(r=>r.selling===selling && r.state==='active' && network.partners[r.id]);
            return <div key={String(selling)} className="rounded-lg border border-border bg-surface p-3">
              <strong>{l(selling?'buyers':'suppliers')} · {links.length}</strong>
              <dl className="mt-2 grid grid-cols-2 gap-2">
                {counters.map(key=><div key={key}>
                  <dt className="text-xs text-text-2">{l(key)}</dt>
                  <dd className="font-semibold tabular-nums">{links.reduce((n,r)=>n+network.partners[r.id][key],0)}</dd>
                </div>)}
              </dl>
            </div>;
          })}
        </div>
        <fieldset className="grid gap-2">
          <legend className="mb-1 font-semibold">{l('roles')}</legend>
          <p className="text-xs text-text-2">{l('privacy')}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {roles.map(r=><Checkbox key={r} label={l(r)} checked={selected.includes(r)}
              onChange={e=>{setSaved(false);setSelected(e.target.checked?[...selected,r]:selected.filter(x=>x!==r));}}/>)}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="primary" disabled={!changed} onClick={()=>load(true)}>{l('save')}</Button>
            {saved && <span role="status" className="text-success">{l('saved')}</span>}
          </div>
        </fieldset>
      </>}
    </fieldset>}
    {store && can('stock.view') && can('store.view') && can('products.view') && can('orders.view') && can('purchases.view') &&
      <Resale key={store} store={store}/>}
    {!!rows.length && <div className="grid w-full gap-2 sm:grid-cols-3">
      <Input aria-label={l('search')} placeholder={l('search')} value={search} onChange={e=>setSearch(e.target.value)}/>
      <Select aria-label={l('all')} options={['all','suppliers','buyers'].map(value=>({value,label:l(value)}))}
        value={direction} onChange={e=>setDirection(e.target.value)}/>
      {network && <Select aria-label={l('any_role')} value={role} onChange={e=>setRole(e.target.value)}
        options={['',...roles].map(value=>({value,label:l(value||'any_role')}))}/>}
    </div>}
    {!!rows.length && !visible.length && <p>{l('no_match')}</p>}
    {rows.map(row=>{
      const partner=row.state==='active'?network?.partners[row.id]:undefined;
      return <div className="w-full min-w-0" key={row.id} hidden={!visible.includes(row)}>
        {partner && <div className="mb-2 flex flex-wrap gap-2 text-xs">
          {partner.roles.map(r=><span key={r} className="rounded bg-primary-soft px-2 py-1 text-primary">{l(r)}</span>)}
          {counters.filter(k=>partner[k]>0).map(k=><span key={k} className="rounded bg-surface-2 px-2 py-1">{l(k)} · {partner[k]}</span>)}
        </div>}
        {children(row)}
      </div>;
    })}
  </>;
}

type Item = {product:string;name:string;unit:string;stock:number;received:number;dispatched:number;published:0|1|null};
type Page = {name:string;items:Item[];more:boolean};

function Resale({store}:{store:string}) {
  const {t,lang}=useI18n();
  const {can}=usePermissions();
  const ask=useConfirm();
  const l=(key:string)=>t('chain_'+key);
  const [data,setData]=useState<Page>();
  const [busy,setBusy]=useState(false);
  const [query,setQuery]=useState('');
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const [error,setError]=useState('');
  const [message,setMessage]=useState('');
  const quantity=new Intl.NumberFormat(lang,{maximumFractionDigits:6});

  async function load(next=page,term=search,item?:Item) {
    if (busy) return;
    if (item && !await ask({title:l('draft')+' · '+item.name,description:data?.name+' · '+l('draft_note'),
      confirmLabel:l('draft'),variant:'primary'})) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (item) {
        const result=await api.post<{created:boolean}>('/api/commerce/resale',{cmd:'draft',store,product:item.product});
        setMessage(l(result.created?'created':'exists'));
      }
      const result=await api.post<Page>('/api/commerce/resale',{cmd:'view',store,search:term,page:next});
      setData(result);setPage(next);setQuery(term);setSearch(term);
    } catch(e:any) {
      setError(e.code==='B2B_mapping'?t('trade_mapping'):l('failed'));
    } finally { setBusy(false); }
  }
  return <fieldset disabled={busy} className="grid w-full min-w-0 gap-3 rounded-lg border border-border p-3">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="me-auto">{l('resale')}{data && <> · <bdi>{data.name}</bdi></>}</strong>
      <Button size="sm" loading={busy} onClick={()=>load()}>{data?t('b2b_refresh'):l('review')}</Button>
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {message && <p role="status" className="text-success">{message}</p>}
    {data && <>
      <p className="text-xs text-text-2">{l('scope')}</p>
      <form className="flex gap-2" onSubmit={e=>{e.preventDefault();load(0,query.trim());}}>
        <Input placeholder={t('trade_lookup')} aria-label={t('trade_lookup')} value={query} maxLength={100} onChange={e=>setQuery(e.target.value)}/>
        <Button type="submit">{t('b2b_find')}</Button>
      </form>
      {!data.items.length && <p>{l('empty')}</p>}
      {data.items.map(x=><div key={x.product} className="flex flex-wrap items-center gap-3 border-t border-border pt-2">
        <div className="me-auto">
          <strong><bdi>{x.name}</bdi> · <bdi>{x.unit}</bdi></strong>
          <p className="text-xs tabular-nums">{(['received','dispatched','stock'] as const).map(k=>l(k)+' '+quantity.format(x[k])).join(' · ')}</p>
        </div>
        {x.published===null && can('store.publish')?
          <Button size="sm" onClick={()=>load(page,search,x)}>{l('draft')}</Button>:
          <span>{l(x.published===null?'unlisted':x.published?'published':'unpublished')}</span>}
      </div>)}
      {(page>0 || data.more) && <div className="flex items-center justify-between">
        <Button disabled={!page} onClick={()=>load(page-1)}>{t('b2b_prev')}</Button>
        {page+1}<Button disabled={!data.more} onClick={()=>load(page+1)}>{t('b2b_next')}</Button>
      </div>}
    </>}
  </fieldset>;
}

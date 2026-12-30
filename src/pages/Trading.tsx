import React,{useEffect,useState} from 'react';
import {Link,useParams,useSearchParams} from 'react-router-dom';
import {ArrowDownToLine, ArrowUpFromLine, BookOpen, Boxes, ChevronRight, Clock3, FileClock, Gift, Handshake,
  Inbox, LayoutDashboard, Package, PackageCheck, RefreshCw, ReceiptText, ShoppingCart, Wallet} from 'lucide-react';
import {Badge,Button,Input,Select} from '../components/ui';
import {useI18n} from '../intl/index';
import {useTrading} from '../hooks/useTrading';
import {api} from '../lib/api';
import {commerceApi,type Store} from '../lib/commerceApi';
import {NoAccess,usePermissions} from '../lib/usePermissions';
import {alertKeys,queueOrders,type Queue,type OrderEntry} from '../lib/trading';
import {BusinessConnections,type Connection} from './settings/BusinessConnections';
import {BusinessAccount} from './settings/BusinessAccount';
import {PrivateCatalog} from './settings/PrivateCatalog';
import {Promotions} from './trade/Promotions';
import {SellingUnits} from './trade/SellingUnits';
import {TradeOrders,type Detail,type Page} from './settings/TradeOrders';

const root='/dashboard/trading';
const path=(tab:string,id?:string,fields:Record<string,string>={})=>
  root+'/'+tab+(id?'?'+new URLSearchParams({partner:id,...fields}):'');
const icons={dashboard:LayoutDashboard,catalogs:BookOpen,drafts:ShoppingCart,purchases:ReceiptText,sales:ReceiptText,
  shipments:ArrowDownToLine,incoming:Inbox,confirmed:PackageCheck,dispatch:ArrowUpFromLine,backorders:Boxes,
  accounts:Wallet,overdue:FileClock,payments:Clock3,connections:Handshake,promotions:Gift,units:Package};
type Tab=keyof typeof icons;
const groups:{title:string;tabs:Tab[]}[]=[
  {title:'trading_suppliers',tabs:['catalogs','drafts','purchases','shipments']},
  {title:'trading_buyers',tabs:['incoming','confirmed','dispatch','backorders','sales','promotions','units']},
  {title:'trading_accounts',tabs:['accounts','overdue','payments']},
  {title:'trading_network',tabs:['connections']},
];
const tones={incoming:'bg-primary-soft text-primary',shipments:'bg-info-soft text-info',
  overdue:'bg-danger-soft text-danger',payments:'bg-accent-soft text-accent'};

export function TradingBadges({home=false}:{home?:boolean}) {
  const {t}=useI18n();
  const {allowed,disabled,directory,counts,finance,activity,notices,error,refresh,loading}=useTrading();
  if(!allowed || disabled || (home && !error && !directory?.connections.length)) return null;
  return <section className={home?'mb-5 grid gap-2':'grid gap-2'} aria-label={t('trading_title')}>
    {home && <div className="flex items-center gap-2">
      <Link to={root} className="text-sm font-semibold hover:text-primary">{t('trading_title')}</Link>
      <button type="button" onClick={refresh} disabled={loading} aria-label={t('trade_refresh')} className="text-text-3 hover:text-primary">
        <RefreshCw size={14} className={loading?'animate-spin':''}/>
      </button>
    </div>}
    <div className={'grid gap-3 sm:grid-cols-2 '+(finance?'xl:grid-cols-4':'')}>
      {alertKeys.map(key=>{
        const financial=key==='payments'||key==='overdue';
        if(financial && !finance) return null;
        const known=financial?!!notices:!!activity;
        const Icon=icons[key];
        return <Link key={key} to={path(key)} className="flex items-center gap-3 rounded-xl border border-border bg-surface p-3 transition-colors hover:border-primary">
          <span className={'rounded-lg p-2 '+(known && counts[key]?tones[key]:'bg-surface-2 text-text-3')}><Icon size={19}/></span>
          <span className="min-w-0 grow text-sm font-medium">{t('trading_'+key)}</span>
          <span className="text-xl font-bold tabular-nums">{known?counts[key]:'—'}</span>
        </Link>;
      })}
    </div>
    {activity && counts.confirmed+counts.backorders>0 && <Link to={path('dispatch')}
      className="flex w-fit items-center gap-2 text-sm font-semibold text-primary">
      <ArrowUpFromLine size={16}/>{t('trading_dispatch')}<Badge variant="primary">{counts.confirmed+counts.backorders}</Badge>
      <ChevronRight size={14} className="rtl:rotate-180"/>
    </Link>}
    {home && error && <p role="status" className="text-xs text-danger">{t('trading_unavailable')}</p>}
  </section>;
}

export default function Trading() {
  const {t,lang}=useI18n();
  const {can}=usePermissions();
  const {allowed,disabled,loading,error,refresh,at,finance,directory,counts,activity}=useTrading();
  const tab=(useParams()['*']||'dashboard') as Tab;
  const [params]=useSearchParams();
  const buyer=can('orders.manage') && can('purchases.edit');
  const visible=(key:Tab)=>!(key==='drafts' && !buyer) && (finance || !['accounts','payments','overdue'].includes(key));
  if(!allowed || !Object.prototype.hasOwnProperty.call(icons,tab) || !visible(tab)) return <NoAccess/>;
  const nav=(key:Tab)=>{
    const Icon=icons[key];
    const count=activity && (key==='dispatch'?counts.confirmed+counts.backorders:key==='confirmed'||key==='backorders'?counts[key]:0);
    return <Link key={key} to={path(key)} aria-current={tab===key?'page':undefined}
      className={'flex items-center gap-2 rounded-lg px-3 py-2 text-sm '+(tab===key?'bg-primary-soft font-semibold text-primary':'text-text-2 hover:bg-surface-2')}>
      <Icon className="shrink-0" size={16}/><span className="grow">{t('trading_'+key)}</span>
      {!!count && <Badge variant="primary">{count}</Badge>}
    </Link>;
  };
  return <div className="mx-auto grid max-w-7xl gap-5">
    <header className="flex flex-wrap items-center gap-3">
      <h1 className="me-auto text-2xl font-bold">{t('trading_title')}</h1>
      {at && <time className="text-xs text-text-3">{t('trading_updated')} {new Date(at).toLocaleTimeString(lang)}</time>}
      <Button size="sm" loading={loading} onClick={refresh}><RefreshCw size={15}/>{t('trade_refresh')}</Button>
    </header>
    {error && <p role="alert" className="text-sm text-danger">{t('trading_unavailable')}</p>}
    {disabled ? <Link className="text-primary" to="/dashboard/settings?section=onlinestore">{t('commerce_status_off')} · {t('commerce_enable')}</Link> : <>
      <TradingBadges/>
      <div className="grid items-start gap-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <nav className="grid gap-3 rounded-xl border border-border bg-surface p-3 sm:grid-cols-2 lg:grid-cols-1" aria-label={t('trading_title')}>
          {nav('dashboard')}
          {groups.map(g=>g.tabs.some(visible) && <div key={g.title}>
            <h3 className="px-3 pb-1 text-xs font-semibold uppercase tracking-wide text-text-3">{t(g.title)}</h3>
            {g.tabs.filter(visible).map(nav)}
          </div>)}
        </nav>
        <section className="grid min-w-0 gap-3">
          <h2 className="text-lg font-semibold">{t('trading_'+tab)}</h2>
          {(directory || tab==='promotions') && <Work key={tab+'?'+params.toString()} tab={tab} params={params}/>}
          {!directory && loading && <p role="status">{t('trading_loading')}</p>}
        </section>
      </div>
    </>}
  </div>;
}

function Connections() {
  const {directory}=useTrading();
  const [stores,setStores]=useState<Store[]>([]);
  const [store,choose]=useState('');
  const {t}=useI18n();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    commerceApi.stores().then(all=>{
      const options=all.filter(x=>x.mode!=='retail');
      setStores(options);choose(options[0]?.global_id??'');
    }).catch(()=>setFailed(true));
  },[]);
  return <>
    {failed && <p role="alert">{t('b2b_offline')}</p>}
    {stores.length>1 && <Select aria-label={t('set_nav_online_store')} value={store} onChange={e=>choose(e.target.value)}
      options={stores.map(x=>({label:x.name,value:x.global_id}))}/>}
    <BusinessConnections key={store} initial={directory} store={store||undefined} resale={!!store}/>
  </>;
}

function Work({tab,params}:{tab:Tab;params:URLSearchParams}) {
  const {t,lang}=useI18n();
  const {directory,notices,activity,at,finance,refresh,loading}=useTrading();
  const [search,find]=useState('');
  const [drafts,setDrafts]=useState<Record<string,number>>();
  const [failed,setFailed]=useState(false);
  const id=params.get('partner');
  const order=params.get('order')||undefined;
  useEffect(()=>{
    if(tab!=='drafts'||id) return;
    let live=true;
    api.post<{id:string;items:number}[]>('/api/commerce/draft',{cmd:'carts'}).then(rows=>{
      if(live) {setFailed(false);setDrafts(Object.fromEntries(rows.map(x=>[x.id,x.items])));}
    }).catch(()=>{if(live) setFailed(true);});
    return ()=>{live=false;};
  },[tab,id,at]);
  if(tab==='promotions') return <Promotions/>; // register promotions work without the internet too
  if(!directory) return null;
  if(tab==='connections') return <Connections/>;
  if(tab==='units') return <SellingUnits/>;
  const rows=directory.connections.filter(r=>r.state==='active'||r.state==='closed');
  const row=rows.find(r=>r.id===id);
  const accounts=tab==='accounts'||tab==='payments'||tab==='overdue';
  if(id && (tab==='dashboard'||!row)) return <p>{t('trade_unavailable')}</p>;
  if(row) {
    const receipt=params.get('receipt')||undefined;
    const page=Number(params.get('page')||0);
    const parties=directory.parties.filter(p=>p.type===(row.selling?'customer':'supplier'));
    return <>
      <div className="flex flex-wrap items-center gap-2">
        <Link to={path(tab)} className="text-sm font-medium text-primary">‹ {t('trading_'+tab)}</Link>
        <strong><bdi>{row.name}</bdi></strong>
        <Badge>{t(row.selling?'b2b_selling':'b2b_buying')}</Badge>
      </div>
      {accounts ? <BusinessAccount row={row} parties={parties} initialPage={Number.isSafeInteger(page)&&page>=0?page:0} receipt={receipt}/> :
        order || tab==='catalogs'||tab==='drafts' ?
          row.selling || row.state==='closed' ? <TradeOrders row={row} initialOrder={order}/> :
          <PrivateCatalog row={row} initialOrder={order} openCatalog={!order} onRevision={refresh}/> :
          <OrderList row={row} queue={tab as Queue}/>}
    </>;
  }
  if(tab==='drafts' && !drafts) return <p>{t(failed?'b2b_offline':'trading_loading')}</p>;
  if((tab==='payments'||tab==='overdue')&&!notices) return <p>{t(loading?'trading_loading':'trading_unavailable')}</p>;
  const matches=rows.filter(r=>r.name.toLowerCase().includes(search.trim().toLowerCase()));
  const entries:React.ReactNode[]=[];
  function entry(r:Connection,to:string,description:string,badge?:number) {
    entries.push(<Link key={to} to={to} className="flex items-center gap-3 rounded-xl border border-border bg-surface p-4 hover:border-primary">
      {r.selling?<ArrowUpFromLine size={18}/>:<ArrowDownToLine size={18}/>}
      <div className="min-w-0 grow"><strong className="text-sm"><bdi>{r.name}</bdi></strong>
        <p className="text-xs text-text-2">{t(r.selling?'b2b_selling':'b2b_buying')} · {description}</p></div>
      {!!badge && <Badge variant="primary">{badge}</Badge>}<ChevronRight className="rtl:rotate-180" size={16}/>
    </Link>);
  }
  for(const r of matches) {
    const n=activity?.[r.id];
    if(tab==='overdue'||tab==='payments') {
      for(const bill of notices?.[r.id]??[]) {
        if(tab==='payments'?!(r.selling&&bill.pending):!bill.overdue) continue;
        const amount=new Intl.NumberFormat(lang,{style:'currency',currency:'USD',maximumFractionDigits:4}).format(bill.remaining);
        entry(r,path(tab,r.id,{receipt:bill.receipt,page:String(bill.page)}),
          '#'+bill.receipt.slice(0,8)+' · '+t('account_due')+' '+new Date(bill.due).toLocaleDateString(lang)+' · '+t('account_remaining')+' '+amount);
      }
    } else if(tab==='accounts') entry(r,path(tab,r.id),t(r.selling?'account_receivable':'account_payable'));
    else if(tab==='dashboard') {
      if(r.state==='active') entry(r,path(r.selling?'dispatch':'catalogs',r.id),t(r.selling?'trading_dispatch':'b2b_browse'));
    } else if(tab==='catalogs'||tab==='drafts') {
      if(!r.selling && r.state==='active' && (tab==='catalogs'||drafts?.[r.id]))
        entry(r,path(tab,r.id),t(tab==='drafts'?'trade_resume_cart':'b2b_browse'),drafts?.[r.id]);
    } else if(tab==='purchases'||tab==='sales') {
      if(r.selling===(tab==='sales')) entry(r,path(tab,r.id),t('trade_list'));
    } else if(r.selling===(tab!=='shipments')) {
      const count=n && (tab==='incoming'?n.submitted:tab==='shipments'?n.in_transit:
        tab==='confirmed'?n.confirmed:tab==='backorders'?n.backordered:n.confirmed+n.backordered);
      if(count!==0 && r.state==='active') entry(r,path(tab,r.id),t('trading_'+tab),count);
    }
  }
  return <>
    {tab==='dashboard' && <div className="flex flex-wrap gap-2">
      <Link className="rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-on-primary" to={path('catalogs')}>{t('trading_catalogs')}</Link>
      <Link className="rounded-lg border border-border px-3 py-2 text-sm" to={path('connections')}>{t('trading_connections')}</Link>
      {finance && <Link className="rounded-lg border border-border px-3 py-2 text-sm" to={path('accounts')}>{t('trading_accounts')}</Link>}
    </div>}
    {!!rows.length && <Input placeholder={t('chain_search')} aria-label={t('chain_search')} value={search} onChange={e=>find(e.target.value)}/>}
    {entries.length?entries:<p className="rounded-xl border border-dashed border-border p-6 text-sm text-text-2">
      {t(search?'chain_no_match':'trading_empty')}</p>}
  </>;
}

function OrderList({row,queue}:{row:Connection;queue:Queue}) {
  const {t,lang}=useI18n();
  const {at}=useTrading();
  const [orders,setOrders]=useState<OrderEntry[]>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    let stopped=false;
    const rpc=<T,>(cmd:string,payload:object)=>api.post<T>('/api/commerce/trade',{cmd,payload:{id:row.id,...payload}});
    queueOrders(queue,page=>rpc<Page>('list',{page}),order=>rpc<Detail>('detail',{order}),()=>stopped)
      .then(result=>{if(!stopped){setOrders(result);setFailed(false);}})
      .catch(()=>{if(!stopped)setFailed(true);});
    return ()=>{stopped=true;};
  },[queue,row.id,at]);
  if(failed) return <p role="alert">{t('b2b_offline')}</p>;
  if(!orders) return <p role="status">{t('trading_loading')}</p>;
  if(!orders.length) return <p>{t('trading_empty')}</p>;
  return <>{orders.map(o=><Link key={o.id} to={path(queue,row.id,{order:o.id})}
    className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface p-4 text-sm hover:border-primary">
    <strong>#{o.id.slice(0,8)}</strong><span>{new Date(o.created_at).toLocaleDateString(lang)}</span>
    <Badge>{t('trade_'+o.state)}</Badge>
    {!!o.awaiting && <Badge variant="warning">{o.awaiting} · {t('trade_uncounted')}</Badge>}
    {o.recovery && <span className="text-danger">{t('trade_retry')}</span>}
    <bdi className="ms-auto">{new Intl.NumberFormat(lang,{style:'currency',currency:'USD',maximumFractionDigits:4}).format(o.total_usd)}</bdi>
    <ChevronRight className="rtl:rotate-180" size={16}/>
  </Link>)}</>;
}

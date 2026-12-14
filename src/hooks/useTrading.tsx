import React, {createContext,useContext,useEffect,useState} from 'react';
import {api} from '../lib/api';
import {commerceApi} from '../lib/commerceApi';
import {usePermissions} from '../lib/usePermissions';
import {canTrade,financeAccess,tradingCounts,type ActivityMap,type Notices,type InvoiceNotice} from '../lib/trading';
import type {Directory} from '../pages/settings/BusinessConnections';

type Snapshot = {directory?:Directory; activity?:ActivityMap; notices?:Notices; disabled?:boolean; error?:boolean; at?:number};
function useSnapshot(allowed:boolean,finance:boolean,scope:string) {
  const [value,setValue]=useState<Snapshot & {scope?:string}>({});
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    if(!allowed) return;
    let live=true, running=false, queued=false, last=0;
    async function load() {
      if(!live) return;
      if(running) {queued=true;return;}
      running=true;
      setLoading(true);
      try {
        const status=await commerceApi.status();
        if(!live) return;
        if(!status.enabled) {setValue({scope,disabled:true});return;}
        const directory=await api.post<Directory>('/api/commerce/connections',{cmd:'list'});
        if(!live) return;
        const rows=directory.connections.filter(r=>r.state==='active'||r.state==='closed');
        // Do not block navigation or orders while longer account histories load.
        setValue(old=>old.scope===scope && old.directory?old:{scope,directory});
        const network=async()=>{
          const activity=rows.some(r=>r.state==='active')
            ? (await api.post<{partners:ActivityMap}>('/api/commerce/network',{cmd:'view'})).partners : {};
          if(live) setValue(old=>({...old,directory,activity}));
          return activity;
        };
        async function accounts() {
          const notices:Notices={};
          // Limit concurrent cloud calls even for a distributor with many buyers.
          for(let i=0;i<rows.length && live;i+=3) {
            await Promise.all(rows.slice(i,i+3).map(async r=>{
              notices[r.id]=await api.post<InvoiceNotice[]>('/api/commerce/account',{cmd:'alerts',payload:{id:r.id}});
            }));
          }
          return notices;
        }
        const [orders,bills]=await Promise.allSettled([network(),finance?accounts():undefined]);
        if(!live) return;
        setValue({directory,scope,at:Date.now(),
          activity:orders.status==='fulfilled'?orders.value:undefined,
          notices:bills.status==='fulfilled'?bills.value:undefined,
          error:orders.status==='rejected'||bills.status==='rejected'});
      } catch {
        // Keep an open form mounted on a transient outage. Never display unknown counts as zero.
        if(live) setValue(old=>({scope,directory:old.scope===scope?old.directory:undefined,error:true}));
      } finally {
        last=Date.now();running=false;
        if(live) {
          setLoading(false);
          if(queued) {queued=false;void load();}
        }
      }
    }
    const refresh=()=>void load();
    const focus=()=>{if(!document.hidden && Date.now()-last>=30000) refresh();};
    const timer=window.setInterval(focus,90000);
    window.addEventListener('trading-change',refresh);
    window.addEventListener('focus',focus);
    document.addEventListener('visibilitychange',focus);
    refresh();
    return ()=>{
      live=false;
      window.clearInterval(timer);
      window.removeEventListener('trading-change',refresh);
      window.removeEventListener('focus',focus);
      document.removeEventListener('visibilitychange',focus);
    };
  },[allowed,scope,finance]);
  const current:Snapshot=allowed && scope===value.scope ? value : {};
  const counts=tradingCounts(current.directory?.connections??[],current.activity,current.notices);
  return {...current,counts,finance,allowed,loading,refresh:()=>window.dispatchEvent(new Event('trading-change'))};
}
const TradingContext=createContext<ReturnType<typeof useSnapshot>|null>(null);
export function TradingProvider({tenant,children}:{tenant?:number;children:React.ReactNode}) {
  const {can,ready,user}=usePermissions();
  const finance=financeAccess.every(can);
  const value=useSnapshot(ready && !!tenant && canTrade(can),finance,[tenant,user?.id??0,finance].join('/'));
  return <TradingContext.Provider value={value}>{children}</TradingContext.Provider>;
}
export function useTrading() {
  const value=useContext(TradingContext);
  if(!value) throw Error('Missing TradingProvider');
  return value;
}

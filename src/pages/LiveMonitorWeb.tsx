import { cloudDay } from '../lib/monitorFallback';
import React, { useState, useEffect } from 'react';
import { Zap, Globe, WifiOff } from 'lucide-react';
import { registerSync, MONITOR_STALE_MS } from '../lib/registerHealth';
import { motion, AnimatePresence } from 'motion/react';
import { supabase } from '../lib/supabase';
import { Tenant } from '../types';
import { useI18n } from '../intl/index';
import { formatMoney, formatDateTime, partyDisplayName } from '../lib/format';
import { MonitorFigures, type Figures } from '../components/MonitorFigures';
import { localMidnight, normalizeCloudTimestamp, summarize } from '../lib/liveMonitorStats';
import { monitorApi } from '../lib/monitorApi';

/** `staff`: a user signed in with a PIN. The cloud then answers what their role may see; without it (cloud not
 *  updated yet) the page reads the tables directly, as before 1.18. */
export default function LiveMonitorWeb({ tenant, staff }: { tenant: Tenant; staff?: { token: string; onError: (e: unknown) => boolean } }) {
  const { t, lang } = useI18n();
  const [activities, setActivities] = useState<any[]>([]);
  const [stats,setStats]=useState<Figures>();
  const [failed,setFailed]=useState(false);
  const [updated,setUpdated]=useState<string>();
  const [figures,setFigures]=useState(true);

  // Register heartbeat (src/lib/registerHealth.ts): warn when the figures below may be stale because
  // no register has reached the cloud for a while.
  const [heartbeat, setHeartbeat] = useState<{ synced_at?: string | null; current_version?: string | null }>({
    synced_at: tenant.synced_at, current_version: tenant.current_version,
  });

  useEffect(() => {
    let version=0, lastFallback=0;
    setStats(undefined);setActivities([]);setUpdated(undefined);
    const refresh=async()=>{
      if(document.hidden)return;
      const current=++version;
      try {
        if(staff){
          const from=localMidnight(),to=new Date(from);
          to.setDate(to.getDate()+1);
          const live=await monitorApi.live(staff.token,from,to);
          if(current!==version)return;
          if(live.register)setHeartbeat(live.register);
          setFigures(live.figures);
          setActivities(live.feed.map((tx:any)=>({...tx,created_at:normalizeCloudTimestamp(tx.created_at),user_name:tx.user_name||t('web_unknown_user','Unknown')})));
          if(live.snapshot){setStats(live.snapshot.summary);setUpdated(live.snapshot.updated_at);}
          else if(live.day){setStats({...summarize(live.day.rows,live.day.flows),accounts:[],day:from.toLocaleDateString('sv-SE')});setUpdated(undefined);}
          setFailed(false);
          return;
        }
        const [register,feed,snapshot]=await Promise.all([
          supabase.from('tenants').select('synced_at,current_version').eq('global_id',tenant.global_id).single(),
          supabase.from('transactions').select('local_id,global_id,type,total_amount,currency,created_at,users(name),stakeholders(name)')
            .eq('tenant_id',tenant.global_id).is('deleted_at',null).order('created_at',{ascending:false}).limit(50),
          supabase.from('monitor_snapshot').select('summary,updated_at').eq('tenant_id',tenant.global_id).single()
        ]);
        if(current!==version)return;
        if(register.data)setHeartbeat(register.data);
        if(feed.data)setActivities(feed.data.map((tx:any)=>({...tx,created_at:normalizeCloudTimestamp(tx.created_at),
          user_name:tx.users?.name||t('web_unknown_user','Unknown'),stakeholder_name:tx.stakeholders?.name})));
        if(snapshot.data){
          setStats(snapshot.data.summary);setUpdated(snapshot.data.updated_at);
        }else if(Date.now()-lastFallback>=60000){
          const daily=await cloudDay(tenant.global_id);
          if(current!==version)return;
          lastFallback=Date.now();
          setStats(daily);setUpdated(undefined);
        }
        setFailed(!!(snapshot.error||register.error||feed.error));
      }catch(e){if(current===version&&!staff?.onError(e))setFailed(true)}
    };
    void refresh();
    const timer=setInterval(refresh,staff?20000:30000);
    let debounce:ReturnType<typeof setTimeout>;
    const schedule=()=>{clearTimeout(debounce);debounce=setTimeout(refresh,750)};
    document.addEventListener('visibilitychange',schedule);
    const channel=staff?null:supabase.channel('monitor-'+tenant.global_id)
      .on('postgres_changes',{event:'*',schema:'public',table:'transactions',filter:'tenant_id=eq.'+tenant.global_id},schedule)
      .on('postgres_changes',{event:'*',schema:'public',table:'monitor_snapshot',filter:'tenant_id=eq.'+tenant.global_id},schedule)
      .subscribe();
    return ()=>{version++;clearInterval(timer);clearTimeout(debounce);document.removeEventListener('visibilitychange',schedule);if(channel)supabase.removeChannel(channel)};
  }, [tenant.global_id,staff?.token]);

  const isOnlineExpired = tenant.email !== 'hasbach' && (tenant.online_license_type !== 'lifetime' && (!tenant.online_license_expiry || new Date(tenant.online_license_expiry) < new Date()));

  if (isOnlineExpired) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-12 text-center space-y-6">
        <div className="w-20 h-20 bg-orange-500/10 text-orange-500 rounded-full flex items-center justify-center">
          <Globe size={40} />
        </div>
        <div className="max-w-md space-y-2">
          <h2 className="text-2xl font-black uppercase tracking-tight">{t('web_online_monitor_expired', 'Online Monitor Expired')}</h2>
          <p className="opacity-50 text-sm">{t('web_online_monitor_expired_body', 'Your online monitoring subscription has expired. Please renew to access real-time terminal tracking.')}</p>
        </div>
      </div>
    );
  }

  const regSync = registerSync(heartbeat, MONITOR_STALE_MS);

  return (
    <div className="space-y-5 sm:space-y-8 max-w-7xl mx-auto">
      {regSync.kind === 'stale' && (
        <div role="alert" data-testid="register-stale" className="flex items-start gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400 p-4 text-sm font-medium">
          <WifiOff size={18} className="shrink-0 mt-0.5" />
          <span>{t('web_register_stale', 'The register has not synced since {time}. Figures here may be out of date — check the register PC and its internet connection.').replace('{time}', formatDateTime(regSync.lastAt, lang))}</span>
        </div>
      )}
      {figures&&<MonitorFigures data={stats} updated={updated} failed={failed}/>}
      {/* Activity Feed */}
      <div className="bg-app-surface border border-app-border rounded-2xl sm:rounded-[40px] overflow-hidden shadow-xl">
        <div className="p-4 sm:p-8 border-b border-app-border flex flex-wrap items-center justify-between gap-2 bg-app-bg/10">
          <div className="flex items-center gap-3">
            <div className="w-3 h-3 bg-emerald-500 rounded-full animate-pulse shrink-0" />
            <h2 className="font-black uppercase tracking-widest text-xs">{t('web_live_cloud_feed', 'Live Cloud Feed')}</h2>
          </div>
          <span className="text-[10px] font-bold opacity-30 uppercase">{t('web_showing_last_50', 'Showing last 50 events')}</span>
        </div>
        <div className="divide-y divide-app-border/5">
          <AnimatePresence initial={false}>
            {activities.length > 0 ? (
              activities.map((activity) => (
                <motion.div 
                  key={activity.global_id || activity.local_id}
                  initial={{ opacity: 0, x: -20 }}
                  animate={{ opacity: 1, x: 0 }}
                  className="p-4 sm:p-6 flex items-center justify-between gap-3 hover:bg-app-bg/20 transition-colors group"
                >
                  <div className="flex items-center gap-3 sm:gap-6 min-w-0 flex-1">
                    <div className={`w-10 h-10 sm:w-12 sm:h-12 shrink-0 rounded-xl sm:rounded-2xl flex items-center justify-center font-black text-lg sm:text-xl ${
                      activity.type === 'sale' ? 'bg-emerald-500/10 text-emerald-600' : 
                      activity.type === 'refund' ? 'bg-red-500/10 text-red-600' : 'bg-blue-500/10 text-blue-600'
                    }`}>
                      {activity.type === 'sale' ? '$' : activity.type === 'refund' ? 'R' : 'P'}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <p className="font-black uppercase tracking-tight text-sm sm:text-base">
                          {activity.type === 'sale' ? t('web_type_sale', 'Sale') : activity.type === 'refund' ? t('web_type_refund', 'Refund') : activity.type === 'purchase' ? t('web_type_purchase', 'Purchase') : activity.type}
                        </p>
                        <span className="text-[10px] font-bold opacity-30">{formatDateTime(activity.created_at, lang)}</span>
                      </div>
                      <p className="text-xs font-bold opacity-50 truncate">
                        {t('web_processed_by', 'Processed by')} <span className="text-app-ink">{activity.user_name}</span>
                        {activity.stakeholder_name && <> {t('web_for', 'for')} <span className="text-app-ink">{partyDisplayName(activity.stakeholder_name, t)}</span></>}
                      </p>
                    </div>
                  </div>
                  <div className="text-end shrink-0">
                    <p className={`text-base sm:text-xl font-black font-mono ${activity.type === 'refund' ? 'text-red-500' : 'text-app-ink'}`}>
                      {activity.type === 'refund' ? '-' : ''}{formatMoney(activity.total_amount, { code: 'USD', symbol: '$' })}
                    </p>
                    <p className="text-[10px] font-black uppercase opacity-30 tracking-widest">{activity.currency}</p>
                  </div>
                </motion.div>
              ))
            ) : (
              <div className="p-20 text-center opacity-20">
                <Zap size={48} className="mx-auto mb-4" strokeWidth={1} />
                <p className="font-black uppercase tracking-widest">{t('web_waiting_for_activity', 'Waiting for activity...')}</p>
              </div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}

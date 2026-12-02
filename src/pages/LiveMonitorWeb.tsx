import React, { useState, useEffect } from 'react';
import { Zap, Globe, WifiOff } from 'lucide-react';
import { registerSync, MONITOR_STALE_MS } from '../lib/registerHealth';
import { motion, AnimatePresence } from 'motion/react';
import { supabase } from '../lib/supabase';
import { Tenant } from '../types';
import { useI18n } from '../intl/index';
import { formatMoney, formatDateTime, partyDisplayName } from '../lib/format';

// Normalize a timestamp coming from Supabase/Postgres into a value `new Date()` parses as UTC.
// PostgREST returns timestamptz as e.g. "2026-07-13T07:00:00+00:00" (offset, no "Z"), while the
// realtime payload can be the raw "2026-07-13 07:00:00" (space, no timezone at all). Blindly
// appending "Z" to the first form produced "...+00:00Z" — an Invalid Date — which silently
// dropped every row from the "today" filter and showed Sales Today as $0.
function normalizeCloudTimestamp(raw: string | null | undefined): string {
  if (!raw) return raw as string;
  const s = String(raw);
  // Already carries timezone info ("Z" or a numeric offset like +00:00 / -05:00): keep as-is.
  if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) return s.replace(' ', 'T');
  // No timezone: the value is stored as UTC, so mark it as such.
  return `${s.replace(' ', 'T')}Z`;
}

export default function LiveMonitorWeb({ tenant }: { tenant: Tenant }) {
  const { t, lang } = useI18n();
  const [activities, setActivities] = useState<any[]>([]);
  const [stats, setStats] = useState({
    todayTotal: 0,
    todayCount: 0,
    activeUsers: new Set<string>(),
  });

  // Register heartbeat (src/lib/registerHealth.ts): warn when the figures below may be stale because
  // no register has reached the cloud for a while.
  const [heartbeat, setHeartbeat] = useState<{ synced_at?: string | null; current_version?: string | null }>({
    synced_at: tenant.synced_at, current_version: tenant.current_version,
  });

  useEffect(() => {
    let lastFetchAt = 0;
    const fetchTodayData = async () => {
      lastFetchAt = Date.now();
      supabase.from('tenants').select('synced_at, current_version').eq('global_id', tenant.global_id).single()
        .then(({ data }) => { if (data) setHeartbeat(data as any); }, () => {});
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      
      const { data, error } = await supabase
        .from('transactions')
        .select(`
          local_id, global_id, type, total_amount, currency, created_at,
          users ( name ),
          stakeholders ( name )
        `)
        .eq('tenant_id', tenant.global_id)
        .order('created_at', { ascending: false })
        .limit(1000);

      if (error) {
        console.error('Error fetching data:', error);
        return;
      }

      if (data) {
        const formatted = data.map((tx: any) => ({
          ...tx,
          created_at: normalizeCloudTimestamp(tx.created_at),
          user_name: tx.users?.name || t('web_unknown_user', 'Unknown'),
          stakeholder_name: tx.stakeholders?.name
        }));
        setActivities(formatted.slice(0, 50));

        // Filter for "Today's Stats"
        const todaysTransactions = formatted.filter((t: any) => new Date(t.created_at) >= today);
        const total = todaysTransactions.reduce((acc: number, t: any) => acc + t.total_amount, 0);
        const users = new Set(todaysTransactions.map((t: any) => t.user_name));
        setStats({
          todayTotal: total,
          todayCount: todaysTransactions.length,
          activeUsers: users as Set<string>
        });
      }
    };

    fetchTodayData();

    // No timer polling (it would burn Supabase egress while nobody looks): live updates arrive over
    // the realtime channel below. A hidden tab/PWA can miss events, so refresh once when it becomes
    // visible again, at most every MIN_REFRESH_MS.
    const MIN_REFRESH_MS = 30_000;
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetchAt >= MIN_REFRESH_MS) fetchTodayData();
    };
    document.addEventListener('visibilitychange', onVisibility);

    // Subscribe to Real-time Inserts
    const channel = supabase.channel('monitor-transactions')
      .on('postgres_changes', { 
        event: 'INSERT', 
        schema: 'public', 
        table: 'transactions',
        filter: `tenant_id=eq.${tenant.global_id}`
      }, async (payload) => {
        const newTx = payload.new;
        
        // Fetch user and stakeholder names for the new tx since payload only has FKs
        const { data: user } = await supabase.from('users').select('name').eq('global_id', newTx.user_id).single();
        const { data: stakeholder } = newTx.stakeholder_id ? await supabase.from('stakeholders').select('name').eq('global_id', newTx.stakeholder_id).single() : { data: null };

        const formattedTx = {
          ...newTx,
          created_at: normalizeCloudTimestamp(newTx.created_at),
          user_name: user?.name || t('web_unknown_user', 'Unknown'),
          stakeholder_name: stakeholder?.name
        };

        // A sale just arrived from a register, so it is syncing right now.
        setHeartbeat(prev => ({ ...prev, synced_at: new Date().toISOString() }));
        setActivities(prev => [formattedTx, ...prev].slice(0, 50));
        setStats(prev => ({
          todayTotal: prev.todayTotal + newTx.total_amount,
          todayCount: prev.todayCount + 1,
          activeUsers: new Set([...Array.from(prev.activeUsers), formattedTx.user_name])
        }));
      })
      .subscribe();

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      supabase.removeChannel(channel);
    };
  }, [tenant.global_id]);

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
      {/* Real-time Stats */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-6">
        <div className="p-5 sm:p-8 bg-app-surface border border-app-border rounded-2xl sm:rounded-3xl shadow-sm min-w-0">
          <p className="text-[10px] font-black uppercase opacity-50 tracking-widest mb-1">{t('web_sales_today', 'Sales Today')}</p>
          <p className="text-2xl sm:text-4xl font-black font-mono truncate">{formatMoney(stats.todayTotal, { code: 'USD', symbol: '$' })}</p>
        </div>
        <div className="p-5 sm:p-8 bg-app-surface border border-app-border rounded-2xl sm:rounded-3xl shadow-sm min-w-0">
          <p className="text-[10px] font-black uppercase opacity-50 tracking-widest mb-1">{t('web_transactions', 'Transactions')}</p>
          <p className="text-2xl sm:text-4xl font-black font-mono truncate">{stats.todayCount}</p>
        </div>
        <div className="p-5 sm:p-8 bg-app-surface border border-app-border rounded-2xl sm:rounded-3xl shadow-sm min-w-0">
          <p className="text-[10px] font-black uppercase opacity-50 tracking-widest mb-1">{t('web_active_staff', 'Active Staff')}</p>
          <p className="text-2xl sm:text-4xl font-black font-mono truncate">{stats.activeUsers.size}</p>
        </div>
      </div>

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

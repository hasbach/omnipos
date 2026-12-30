import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShoppingCart, Activity, Banknote, Globe, ScanLine, UserRound } from 'lucide-react';
import { motion } from 'motion/react';
import { supabase } from './lib/supabase';
import LiveMonitorWeb from './pages/LiveMonitorWeb';
import OnlineSale from './pages/OnlineSale';
import SuperAdminWeb from './pages/SuperAdminWeb';
import { Tenant } from './types';
import { I18nProvider, useI18n } from './intl/index';
import type { Language } from './i18n';
import { ConfirmProvider } from './components/ui';
import StaffLogin from './pages/monitor/StaffLogin';
import MonitorSale, { type CatalogState } from './pages/monitor/MonitorSale';
import ScanInvoice from './pages/monitor/ScanInvoice';
import { monitorApi, MonitorError, savedToken, saveToken, type MonitorContext, type MonitorProduct, type MonitorSetup } from './lib/monitorApi';

// Columns only — deliberately excludes `password` (the bcrypt hash) so it's never
// transmitted to the browser at all, let alone stored anywhere client-side.
const TENANT_COLUMNS = 'global_id, local_id, name, email, local_license_type, local_license_expiry, online_license_type, online_license_expiry, current_version, available_version, scheduled_update_at, created_at, updated_at, synced_at';

// 'hasbach' is the app-wide identity string for the super-admin tenant (checked throughout
// the codebase as tenant.email === 'hasbach'), but it isn't a valid email address, so Supabase
// Auth can't use it directly. Translate it to the real address backing that Auth user.
const SUPER_ADMIN_LOGIN = 'hasbach';
const SUPER_ADMIN_AUTH_EMAIL = 'hsalloum60+superadmin@gmail.com';

const LANGUAGE_OPTIONS: { value: Language; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'ar', label: 'العربية' },
  { value: 'fr', label: 'Français' },
];

function LanguageSwitch() {
  const { lang, setLang } = useI18n();
  return (
    <div className="flex items-center gap-1 bg-app-bg border border-app-border rounded-lg px-2 py-1.5">
      <Globe size={13} className="opacity-40" />
      <select
        className="bg-transparent text-xs font-bold uppercase outline-none"
        value={lang}
        onChange={(e) => setLang(e.target.value as Language)}
      >
        {LANGUAGE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </div>
  );
}

type View = 'monitor' | 'sale' | 'scan';

/** The product list is loaded once per signed-in user and shared by the sale and scan pages. */
function useCatalog(token: string | null, wanted: boolean, onError: (e: unknown) => boolean): CatalogState {
  const [products, setProducts] = useState<MonitorProduct[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const run = useRef(0);
  const loadedFor = useRef<string | null>(null);
  const reload = useCallback(() => {
    if (!token) return;
    const current = ++run.current, first = loadedFor.current !== token;
    loadedFor.current = token;
    setLoading(true);
    // The first time the list fills page by page; later the old list stays until the new one is complete.
    monitorApi.catalog(token, (rows) => { if (first && current === run.current) setProducts(rows); })
      .then((rows) => { if (current === run.current) { setProducts(rows); setFailed(false); } })
      .catch((e) => { if (current === run.current && !onError(e)) setFailed(true); })
      .finally(() => { if (current === run.current) setLoading(false); });
  }, [token, onError]);
  useEffect(() => { if (!token) { run.current++; loadedFor.current = null; setProducts([]); } }, [token]);
  useEffect(() => { if (token && wanted && loadedFor.current !== token) reload(); }, [token, wanted, reload]);
  return useMemo(() => ({ products, loading, failed, reload }), [products, loading, failed, reload]);
}

function MonitorAppInner() {
  const { t } = useI18n();
  const [tenant, setTenant] = useState<Tenant | null>(null);
  // null: this cloud has no staff sign-in yet (migration 2026-12-30a not run): the page works as before 1.18.
  const [context, setContext] = useState<MonitorContext | null>(null);
  const [staff, setStaff] = useState<{ token: string; setup: MonitorSetup } | null>(null);
  const [notice, setNotice] = useState('');
  const [view, setView] = useState<View>('monitor');
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [authForm, setAuthForm] = useState({ email: '', password: '' });
  const [authError, setAuthError] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const account = useRef<string | null>(null);

  const leaveStaff = useCallback((message = '') => { saveToken(null); setStaff(null); setNotice(message); }, []);
  /** true = the error ended the staff sign-in and is dealt with. */
  const onStaffError = useCallback((e: unknown) => {
    if (!(e instanceof MonitorError) || (e.code !== 'monitor_signin' && e.code !== 'monitor_denied')) return false;
    leaveStaff(e.code === 'monitor_signin' ? t('mon_signed_out', 'You were signed out. Choose your name again.') : t('mon_denied', 'Your role no longer allows this. Ask your manager.'));
    return true;
  }, [leaveStaff, t]);
  const catalog = useCatalog(staff?.token || null, view !== 'monitor', onStaffError);

  const firstView = (permissions: string[]): View => (permissions.includes('live_monitor.view') ? 'monitor' : 'sale');
  const enterStaff = async (token: string) => {
    const setup = await monitorApi.setup(token);
    saveToken(token);
    setNotice('');
    setView(firstView(setup.permissions));
    setStaff({ token, setup });
  };
  const reloadSetup = async () => {
    if (!staff) return;
    try { const setup = await monitorApi.setup(staff.token); setStaff({ token: staff.token, setup }); } catch (e) { onStaffError(e); }
  };

  const openAccount = async (userId: string) => {
    if (account.current === userId) return;
    account.current = userId;
    try {
      const answer = await monitorApi.context();
      if ('error' in answer) { account.current = null; setTenant(null); return; }
      if (answer.staff) {
        const token = savedToken();
        if (token) await enterStaff(token).catch((e) => { if (!onStaffError(e)) leaveStaff(); });
        setContext(answer);
        setTenant(answer.tenant as Tenant);
        return;
      }
    } catch (e) {
      if (!(e instanceof MonitorError) || e.code !== 'not_ready') { account.current = null; setAuthError(t('web_network_error', 'Network error connecting to cloud')); return; }
    }
    setContext(null);
    const { data, error } = await supabase.from('tenants').select(TENANT_COLUMNS).eq('global_id', userId).single();
    if (error || !data) { account.current = null; setTenant(null); return; }
    setTenant(data as any as Tenant);
  };

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (session?.user) await openAccount(session.user.id);
    }).finally(() => setIsAuthLoading(false));

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) return;
      account.current = null;
      leaveStaff();
      setTenant(null);
    });

    return () => listener.subscription.unsubscribe();
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setIsProcessing(true);

    try {
      const loginEmail = authForm.email.trim().toLowerCase() === SUPER_ADMIN_LOGIN
        ? SUPER_ADMIN_AUTH_EMAIL
        : authForm.email;

      const { data, error } = await supabase.auth.signInWithPassword({
        email: loginEmail,
        password: authForm.password,
      });

      if (error || !data.user) {
        setAuthError(t('web_invalid_credentials', 'Invalid email or password'));
        setIsProcessing(false);
        return;
      }

      await openAccount(data.user.id);
    } catch (err) {
      setAuthError(t('web_network_error', 'Network error connecting to cloud'));
    } finally {
      setIsProcessing(false);
    }
  };

  const switchUser = () => {
    if (staff) void monitorApi.logout(staff.token).catch(() => {});
    leaveStaff();
  };

  const handleLogout = async () => {
    if (staff) await monitorApi.logout(staff.token).catch(() => {});
    leaveStaff();
    account.current = null;
    // 'local': only this browser. The default 'global' would also sign out every register.
    await supabase.auth.signOut({ scope: 'local' });
    setTenant(null);
  };

  if (isAuthLoading) return <div className="h-screen bg-app-bg text-app-ink flex items-center justify-center font-mono">{t('web_loading_system', 'LOADING SYSTEM...')}</div>;

  if (!tenant) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-app-bg p-4 text-app-ink">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="w-full max-w-md bg-app-surface border border-app-border rounded-2xl shadow-2xl overflow-hidden"
        >
          <div className="p-8 border-b border-app-border bg-app-ink text-app-bg flex flex-col items-center gap-4">
            <div className="p-3 bg-app-bg text-app-ink rounded-xl">
              <ShoppingCart size={32} />
            </div>
            <div className="text-center">
              <h1 className="text-2xl font-bold tracking-tight uppercase">{t('web_live_monitor_title', 'OmniPOS Live Monitor')}</h1>
              <p className="text-xs opacity-50 font-mono mt-1">{t('web_remote_dashboard', 'REMOTE DASHBOARD PWA')}</p>
            </div>
          </div>

          <div className="p-8">
            <div className="flex justify-end mb-4">
              <LanguageSwitch />
            </div>
            <form onSubmit={handleLogin} className="flex flex-col gap-4">
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase opacity-50 ml-1">{t('web_business_email', 'Business Email')}</label>
                <input
                  required
                  type="text"
                  placeholder={t('web_email_placeholder', 'name@company.com')}
                  className="w-full px-4 py-3 bg-app-bg border border-app-border rounded-xl outline-none focus:border-app-ink transition-all"
                  value={authForm.email}
                  onChange={e => setAuthForm({ ...authForm, email: e.target.value })}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase opacity-50 ml-1">{t('web_password', 'Password')}</label>
                <input
                  required
                  type="password"
                  placeholder="••••••••"
                  className="w-full px-4 py-3 bg-app-bg border border-app-border rounded-xl outline-none focus:border-app-ink transition-all"
                  value={authForm.password}
                  onChange={e => setAuthForm({ ...authForm, password: e.target.value })}
                />
              </div>

              <a className="block text-sm underline" href="mailto:hsalloum60@gmail.com?subject=OmniPOS%20account%20help">{t('account_help','Forgot password? Contact the super admin')}</a>
            {authError && (
                <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-lg text-red-500 text-xs text-center">
                  {authError}
                </div>
              )}

              <button
                disabled={isProcessing}
                type="submit"
                className="w-full bg-app-ink text-app-bg py-4 rounded-xl font-bold uppercase tracking-widest mt-4 hover:opacity-90 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {isProcessing ? t('web_connecting', 'Connecting...') : t('web_access_monitor', 'Access Monitor')}
              </button>
            </form>
          </div>
        </motion.div>
      </div>
    );
  }

  if (tenant.email === 'hasbach') {
    return (
      <div className="h-screen w-screen bg-app-bg text-app-ink flex flex-col overflow-hidden">
        <header className="flex items-center justify-between gap-2 p-3 sm:p-4 border-b border-app-border bg-app-surface">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="p-2 bg-app-ink text-app-bg rounded-lg shrink-0">
              <ShoppingCart size={16} />
            </div>
            <div className="min-w-0">
              <h1 className="font-bold text-sm uppercase truncate" title={tenant.name}>{tenant.name}</h1>
              <p className="text-[10px] opacity-50 font-mono tracking-widest truncate">{t('web_super_admin', 'SUPER ADMIN')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <LanguageSwitch />
            <button onClick={handleLogout} className="shrink-0 whitespace-nowrap text-xs font-bold uppercase opacity-70 hover:opacity-100 px-3 py-1.5 sm:px-4 sm:py-2 border border-app-border rounded-lg cursor-pointer">
              {t('web_logout', 'Logout')}
            </button>
          </div>
        </header>
        <main className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-8">
          <SuperAdminWeb />
        </main>
      </div>
    );
  }

  const may = (permission: string) => !!staff?.setup.permissions.includes(permission);
  const tabs: { value: View; label: string; icon: React.ReactNode }[] = [
    ...(!context || may('live_monitor.view') ? [{ value: 'monitor' as const, label: t('web_live_monitor_tab', 'Live Monitor'), icon: <Activity size={14} /> }] : []),
    { value: 'sale', label: t('web_make_a_sale', 'Make a Sale'), icon: <Banknote size={14} /> },
    ...(may('purchases.scan') ? [{ value: 'scan' as const, label: t('msc_tab', 'Scan invoice'), icon: <ScanLine size={14} /> }] : []),
  ];

  return (
    <div className="h-dvh w-screen bg-app-bg text-app-ink flex flex-col overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-2 p-3 sm:p-4 border-b border-app-border bg-app-surface">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="p-2 bg-app-ink text-app-bg rounded-lg shrink-0">
            <ShoppingCart size={16} />
          </div>
          <div className="min-w-0">
            <h1 className="font-bold text-sm uppercase truncate" title={tenant.name}>{tenant.name}</h1>
            <p className="text-[10px] opacity-50 font-mono tracking-widest truncate">{t('web_live_monitor_badge', 'LIVE MONITOR')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0 md:order-3">
          <LanguageSwitch />
          {staff ? (
            <button type="button" onClick={switchUser} title={t('mon_switch', 'Switch user')} className="flex max-w-36 items-center gap-1.5 rounded-lg border border-app-border px-3 py-1.5 text-xs font-bold cursor-pointer hover:border-app-ink sm:max-w-52 sm:py-2">
              <UserRound size={14} className="shrink-0" /><span className="truncate">{staff.setup.user.name}</span><span className="sr-only">{t('mon_switch', 'Switch user')}</span>
            </button>
          ) : (
            <button onClick={handleLogout} className="shrink-0 whitespace-nowrap text-xs font-bold uppercase opacity-70 hover:opacity-100 px-3 py-1.5 sm:px-4 sm:py-2 border border-app-border rounded-lg cursor-pointer">
              {t('web_logout', 'Logout')}
            </button>
          )}
        </div>
        {(staff || !context) && <nav className="w-full md:w-auto md:order-2 flex items-center bg-app-bg border border-app-border rounded-lg p-1">
          {tabs.map((tab) => (
            <button key={tab.value} type="button" aria-current={view === tab.value ? 'page' : undefined} onClick={() => setView(tab.value)}
              className={`flex-1 md:flex-initial min-w-0 justify-center px-2 sm:px-3 py-2 rounded-md text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${view === tab.value ? 'bg-app-ink text-app-bg' : 'opacity-60 hover:opacity-100'}`}>
              {tab.icon} <span className="truncate">{tab.label}</span>
            </button>
          ))}
        </nav>}
      </header>
      <main className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-8">
        {context && !staff ? <StaffLogin users={context.users} notice={notice} onSignedIn={(token) => { enterStaff(token).catch((e) => { if (!onStaffError(e)) setNotice(t('web_network_error', 'Network error connecting to cloud')); }); }} />
          : view === 'monitor' ? <LiveMonitorWeb tenant={tenant} staff={staff ? { token: staff.token, onError: onStaffError } : undefined} />
          : !staff ? <OnlineSale tenant={tenant} />
          : null}
        {/* Both stay mounted: a half-made sale or review is still there after looking at another page. */}
        {staff && <div hidden={view !== 'sale'}><MonitorSale token={staff.token} setup={staff.setup} catalog={catalog} onError={onStaffError} reloadSetup={reloadSetup} /></div>}
        {staff && may('purchases.scan') && view === 'scan' && <ScanInvoice token={staff.token} setup={staff.setup} catalog={catalog} onError={onStaffError} />}
      </main>
    </div>
  );
}

export default function MonitorApp() {
  return (
    <I18nProvider>
      <ConfirmProvider>
        <MonitorAppInner />
      </ConfirmProvider>
    </I18nProvider>
  );
}

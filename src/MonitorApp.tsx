import React, { useState, useEffect } from 'react';
import { ShoppingCart, Activity, Banknote, Globe } from 'lucide-react';
import { motion } from 'motion/react';
import { supabase } from './lib/supabase';
import LiveMonitorWeb from './pages/LiveMonitorWeb';
import OnlineSale from './pages/OnlineSale';
import SuperAdminWeb from './pages/SuperAdminWeb';
import { Tenant } from './types';
import { I18nProvider, useI18n } from './intl/index';
import type { Language } from './i18n';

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

function MonitorAppInner() {
  const { t } = useI18n();
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [view, setView] = useState<'monitor' | 'sale'>('monitor');
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [authForm, setAuthForm] = useState({ email: '', password: '' });
  const [authError, setAuthError] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);

  const fetchTenantForSession = async (userId: string) => {
    const { data, error } = await supabase
      .from('tenants')
      .select(TENANT_COLUMNS)
      .eq('global_id', userId)
      .single();

    if (error || !data) {
      setTenant(null);
      return;
    }
    setTenant(data as any as Tenant);
  };

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session?.user) {
        fetchTenantForSession(session.user.id).finally(() => setIsAuthLoading(false));
      } else {
        setIsAuthLoading(false);
      }
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user) {
        fetchTenantForSession(session.user.id);
      } else {
        setTenant(null);
      }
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

      await fetchTenantForSession(data.user.id);
    } catch (err) {
      setAuthError(t('web_network_error', 'Network error connecting to cloud'));
    } finally {
      setIsProcessing(false);
    }
  };

  const handleLogout = async () => {
    // 'local': only this browser. The default 'global' would also sign out every register.
    await supabase.auth.signOut({ scope: 'local' });
    setTenant(null);
  };

  if (isAuthLoading) return <div className="h-screen bg-app-bg text-white flex items-center justify-center font-mono">{t('web_loading_system', 'LOADING SYSTEM...')}</div>;

  if (!tenant) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-app-bg p-4 text-white">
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

  return (
    <div className="h-screen w-screen bg-app-bg text-app-ink flex flex-col overflow-hidden">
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
          <button onClick={handleLogout} className="shrink-0 whitespace-nowrap text-xs font-bold uppercase opacity-70 hover:opacity-100 px-3 py-1.5 sm:px-4 sm:py-2 border border-app-border rounded-lg cursor-pointer">
            {t('web_logout', 'Logout')}
          </button>
        </div>
        <div className="w-full md:w-auto md:order-2 flex items-center bg-app-bg border border-app-border rounded-lg p-1">
          <button
            onClick={() => setView('monitor')}
            className={`flex-1 md:flex-initial justify-center px-3 py-1.5 rounded-md text-xs font-bold uppercase flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${view === 'monitor' ? 'bg-app-ink text-app-bg' : 'opacity-50 hover:opacity-100'}`}
          >
            <Activity size={12} /> {t('web_live_monitor_tab', 'Live Monitor')}
          </button>
          <button
            onClick={() => setView('sale')}
            className={`flex-1 md:flex-initial justify-center px-3 py-1.5 rounded-md text-xs font-bold uppercase flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${view === 'sale' ? 'bg-app-ink text-app-bg' : 'opacity-50 hover:opacity-100'}`}
          >
            <Banknote size={12} /> {t('web_make_a_sale', 'Make a Sale')}
          </button>
        </div>
      </header>
      <main className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-8">
        {view === 'monitor' ? <LiveMonitorWeb tenant={tenant} /> : <OnlineSale tenant={tenant} />}
      </main>
    </div>
  );
}

export default function MonitorApp() {
  return (
    <I18nProvider>
      <MonitorAppInner />
    </I18nProvider>
  );
}

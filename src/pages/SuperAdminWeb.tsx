import { TenantMaintenance } from '../components/TenantMaintenance';
import React, { useState, useEffect } from 'react';
import {
  Users,
  Shield,
  CheckCircle2,
  XCircle,
  Save,
  RefreshCw,
  Globe,
  Monitor,
  Zap,
  WifiOff,
} from 'lucide-react';
import { motion } from 'motion/react';
import { supabase } from '../lib/supabase';
import { useI18n } from '../intl/index';
import { formatDate, formatDateTime } from '../lib/format';
import { registerSync, ADMIN_STALE_MS } from '../lib/registerHealth';

// Web counterpart to src/components/SuperAdminDashboard.tsx (desktop). That version reads/
// writes a local SQLite database via local Express endpoints, which only ever reflects
// whatever tenant data has synced to that specific machine. This version talks to Supabase
// directly, so it can see every tenant regardless of which machine registered them —
// gated by the "Super admin read all tenants" RLS policy and the admin_update_tenant_license
// RPC (see supabase_super_admin.sql), both scoped to the hasbach account only.
//
// Deliberately excluded here: the desktop dashboard's "System-Wide Update" push button —
// that broadcasts over a local WebSocket to LAN-connected terminals, which has no meaning
// from a standalone web app with no connection to any specific business's local network.

interface AdminTenant {
  global_id: string;
  name: string;
  email: string;
  local_license_type: 'year' | 'lifetime';
  local_license_expiry?: string;
  online_license_type: 'monthly' | 'lifetime';
  online_license_expiry?: string;
  or_license_type?: 'none' | 'monthly' | 'year' | 'lifetime';
  or_license_expiry?: string;
  created_at?: string;
  synced_at?: string | null;
  current_version?: string | null;
}

// "Last sync" from the register heartbeat (src/lib/registerHealth.ts); red when no register of this
// business reached the cloud for ADMIN_STALE_MS.
function SyncLine({ tenant }: { tenant: AdminTenant }) {
  const { t, lang } = useI18n();
  const s = registerSync(tenant, ADMIN_STALE_MS);
  if (s.kind === 'unknown') {
    return (
      <p className="text-[10px] opacity-40 mt-1">
        {t('sa_last_sync_unknown', 'Last sync: unknown (register on v{version})').replace('{version}', tenant.current_version || '?')}
      </p>
    );
  }
  return (
    <p className={`text-[10px] mt-1 flex items-center gap-1.5 ${s.kind === 'stale' ? 'text-red-500 font-bold' : 'opacity-60'}`}>
      {s.kind === 'stale' && <WifiOff size={12} />}
      {t('sa_last_sync', 'Last sync: {time}').replace('{time}', formatDateTime(s.lastAt, lang))}
      {s.kind === 'stale' && <span className="uppercase">· {t('sa_sync_stale', 'Not syncing')}</span>}
    </p>
  );
}

export default function SuperAdminWeb() {
  const { t, lang } = useI18n();
  const [tenants, setTenants] = useState<AdminTenant[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<AdminTenant>>({});
  const [saving, setSaving] = useState(false);

  const fetchTenants = async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('tenants')
        .select('global_id, name, email, local_license_type, local_license_expiry, online_license_type, online_license_expiry, or_license_type, or_license_expiry, created_at, synced_at, current_version')
        .order('created_at', { ascending: false });

      if (!error && data) setTenants(data as AdminTenant[]);
    } catch (err) {
      console.error('Fetch tenants error:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTenants();
  }, []);

  const handleEdit = (tenant: AdminTenant) => {
    setEditingId(tenant.global_id);
    setEditForm(tenant);
  };

  const handleSave = async (globalId: string) => {
    setSaving(true);
    try {
      const { error } = await supabase.rpc('admin_update_tenant_license', {
        p_tenant_id: globalId,
        p_local_license_type: editForm.local_license_type,
        p_local_license_expiry: editForm.local_license_expiry || null,
        p_online_license_type: editForm.online_license_type,
        p_online_license_expiry: editForm.online_license_expiry || null,
        p_or_license_type: editForm.or_license_type || 'none',
        p_or_license_expiry: editForm.or_license_expiry || null,
      });

      if (!error) {
        setEditingId(null);
        fetchTenants();
      } else {
        alert(t('web_failed_to_save', 'Failed to save: {message}').replace('{message}', error.message));
      }
    } catch (err) {
      console.error('Save license error:', err);
    } finally {
      setSaving(false);
    }
  };

  const isExpired = (expiry?: string) => {
    if (!expiry) return false;
    return new Date(expiry) < new Date();
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <RefreshCw className="animate-spin opacity-20" size={32} />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      <header className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-black tracking-tighter uppercase flex items-center gap-3">
            <Shield className="text-app-ink" /> {t('web_super_admin_control', 'Super Admin Control')}
          </h1>
          <p className="opacity-50 font-medium">{t('web_manage_licenses', 'Manage business licenses and subscriptions.')}</p>
        </div>
        <button
          onClick={fetchTenants}
          className="p-3 bg-app-surface border border-app-border rounded-xl hover:bg-app-bg transition-all"
        >
          <RefreshCw size={20} />
        </button>
      </header>

      <div className="grid gap-4">
        {tenants.map(tenant => (
          <motion.div
            key={tenant.global_id}
            layout
            className="bg-app-surface border border-app-border rounded-2xl p-6 shadow-sm hover:shadow-md transition-all"
          >
            <div className="flex justify-between items-start">
              <div className="flex gap-4">
                <div className="w-12 h-12 bg-app-ink/5 rounded-xl flex items-center justify-center">
                  <Users className="opacity-40" />
                </div>
                <div>
                  <h3 className="font-black uppercase text-lg">{tenant.name}</h3>
                  <p className="text-xs opacity-50 font-mono">{tenant.email}</p>
                  <SyncLine tenant={tenant} />
                </div>
              </div>

              {editingId === tenant.global_id ? (
                <button
                  onClick={() => handleSave(tenant.global_id)}
                  disabled={saving}
                  className="px-4 py-2 bg-app-ink text-app-bg rounded-lg font-bold uppercase text-[10px] flex items-center gap-2 disabled:opacity-50"
                >
                  <Save size={14} /> {saving ? t('web_saving', 'Saving...') : t('web_save_changes', 'Save Changes')}
                </button>
              ) : (
                <button
                  onClick={() => handleEdit(tenant)}
                  className="px-4 py-2 bg-app-bg border border-app-border rounded-lg font-bold uppercase text-[10px]"
                >
                  {t('web_edit_license', 'Edit License')}
                </button>
              )}
            </div>

            <TenantMaintenance tenant={tenant} refresh={fetchTenants}/>
            <div className="grid md:grid-cols-3 gap-6 mt-6">
              {/* Local Software License */}
              <div className="space-y-3 p-4 bg-app-bg/50 rounded-xl border border-app-border">
                <div className="flex items-center gap-2 text-[10px] font-black uppercase opacity-40">
                  <Monitor size={14} /> {t('web_local_software', 'Local Software')}
                </div>

                {editingId === tenant.global_id ? (
                  <div className="space-y-3">
                    <select
                      className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                      value={editForm.local_license_type}
                      onChange={e => setEditForm({ ...editForm, local_license_type: e.target.value as any })}
                    >
                      <option value="year">{t('web_yearly', 'Yearly')}</option>
                      <option value="lifetime">{t('web_lifetime', 'Lifetime')}</option>
                    </select>
                    {editForm.local_license_type === 'year' && (
                      <input
                        type="date"
                        className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                        value={editForm.local_license_expiry?.split('T')[0] || ''}
                        onChange={e => setEditForm({ ...editForm, local_license_expiry: e.target.value })}
                      />
                    )}
                  </div>
                ) : (
                  <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                      <span className="font-black uppercase text-sm">{tenant.local_license_type === 'year' ? t('web_yearly', 'Yearly') : t('web_lifetime', 'Lifetime')}</span>
                      {tenant.local_license_type === 'year' && (
                        <span className="text-[10px] opacity-50">
                          {t('web_expires', 'Exp: {date}').replace('{date}', tenant.local_license_expiry ? formatDate(tenant.local_license_expiry, lang) : t('web_not_available', 'N/A'))}
                        </span>
                      )}
                    </div>
                    {tenant.local_license_type === 'lifetime' || !isExpired(tenant.local_license_expiry) ? (
                      <CheckCircle2 className="text-green-500" size={18} />
                    ) : (
                      <XCircle className="text-red-500" size={18} />
                    )}
                  </div>
                )}
              </div>

              {/* Online Monitor License */}
              <div className="space-y-3 p-4 bg-app-bg/50 rounded-xl border border-app-border">
                <div className="flex items-center gap-2 text-[10px] font-black uppercase opacity-40">
                  <Globe size={14} /> {t('web_online_monitor', 'Online Monitor')}
                </div>

                {editingId === tenant.global_id ? (
                  <div className="space-y-3">
                    <select
                      className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                      value={editForm.online_license_type}
                      onChange={e => setEditForm({ ...editForm, online_license_type: e.target.value as any })}
                    >
                      <option value="monthly">{t('web_monthly', 'Monthly')}</option>
                      <option value="lifetime">{t('web_lifetime', 'Lifetime')}</option>
                    </select>
                    {editForm.online_license_type === 'monthly' && (
                      <input
                        type="date"
                        className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                        value={editForm.online_license_expiry?.split('T')[0] || ''}
                        onChange={e => setEditForm({ ...editForm, online_license_expiry: e.target.value })}
                      />
                    )}
                  </div>
                ) : (
                  <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                      <span className="font-black uppercase text-sm">{tenant.online_license_type === 'monthly' ? t('web_monthly', 'Monthly') : t('web_lifetime', 'Lifetime')}</span>
                      {tenant.online_license_type === 'monthly' && (
                        <span className="text-[10px] opacity-50">
                          {t('web_expires', 'Exp: {date}').replace('{date}', tenant.online_license_expiry ? formatDate(tenant.online_license_expiry, lang) : t('web_not_available', 'N/A'))}
                        </span>
                      )}
                    </div>
                    {tenant.online_license_type === 'lifetime' || !isExpired(tenant.online_license_expiry) ? (
                      <CheckCircle2 className="text-green-500" size={18} />
                    ) : (
                      <XCircle className="text-red-500" size={18} />
                    )}
                  </div>
                )}
              </div>

              {/* OmniPulse OR Paid Add-On License */}
              <div className="space-y-3 p-4 bg-app-bg/50 rounded-xl border border-app-border">
                <div className="flex items-center gap-2 text-[10px] font-black uppercase opacity-40">
                  <Zap size={14} /> {t('sa_or_addon', 'OmniPulse OR (Add-On)')}
                </div>

                {editingId === tenant.global_id ? (
                  <div className="space-y-3">
                    <select
                      className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                      value={editForm.or_license_type || 'none'}
                      onChange={e => setEditForm({ ...editForm, or_license_type: e.target.value as any })}
                    >
                      <option value="none">{t('sa_none', 'Inactive')}</option>
                      <option value="monthly">{t('web_monthly', 'Monthly')}</option>
                      <option value="year">{t('web_yearly', 'Yearly')}</option>
                      <option value="lifetime">{t('web_lifetime', 'Lifetime')}</option>
                    </select>
                    {(editForm.or_license_type === 'monthly' || editForm.or_license_type === 'year') && (
                      <input
                        type="date"
                        className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                        value={editForm.or_license_expiry?.split('T')[0] || ''}
                        onChange={e => setEditForm({ ...editForm, or_license_expiry: e.target.value })}
                      />
                    )}
                  </div>
                ) : (
                  <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                      <span className="font-black uppercase text-sm">
                        {!tenant.or_license_type || tenant.or_license_type === 'none'
                          ? t('sa_none', 'Inactive')
                          : tenant.or_license_type === 'lifetime'
                            ? t('web_lifetime', 'Lifetime')
                            : tenant.or_license_type === 'year'
                              ? t('web_yearly', 'Yearly')
                              : t('web_monthly', 'Monthly')}
                      </span>
                      {(tenant.or_license_type === 'monthly' || tenant.or_license_type === 'year') && (
                        <span className="text-[10px] opacity-50">
                          {t('web_expires', 'Exp: {date}').replace('{date}', tenant.or_license_expiry ? formatDate(tenant.or_license_expiry, lang) : t('web_not_available', 'N/A'))}
                        </span>
                      )}
                    </div>
                    {tenant.or_license_type && tenant.or_license_type !== 'none' && (tenant.or_license_type === 'lifetime' || (tenant.or_license_expiry && !isExpired(tenant.or_license_expiry))) ? (
                      <CheckCircle2 className="text-green-500" size={18} />
                    ) : (
                      <XCircle className="text-red-500 opacity-50" size={18} />
                    )}
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
}

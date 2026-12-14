import { TenantMaintenance } from '../components/TenantMaintenance';
import React, { useState, useEffect } from 'react';
import { 
  Users, 
  Shield, 
  Calendar, 
  Clock, 
  CheckCircle2, 
  XCircle, 
  Save, 
  RefreshCw,
  Globe,
  Monitor,
  Zap
} from 'lucide-react';
import { motion } from 'motion/react';
import { useI18n } from '../intl/index';
import { formatDate } from '../lib/format';

// Tenants now come from the cloud (all businesses), keyed by their global_id UUID rather than
// a local integer id — so a super-admin on any machine sees every tenant, not just the few
// mirrored into this install's local database.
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
}

export default function SuperAdminDashboard() {
  const { t, lang } = useI18n();
  const [tenants, setTenants] = useState<AdminTenant[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<AdminTenant>>({});

  const fetchTenants = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/tenants');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) setTenants(data);
      }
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
    try {
      const res = await fetch(`/api/admin/tenants/${globalId}/license`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(editForm)
      });
      if (res.ok) {
        setEditingId(null);
        fetchTenants();
      }
    } catch (err) {
      console.error('Save license error:', err);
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
    <div className="space-y-6 p-6 h-full overflow-y-auto">
      <header className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-black tracking-tighter uppercase flex items-center gap-3">
            <Shield className="text-app-ink" /> {t('sa_control', 'Super Admin Control')}
          </h1>
          <p className="opacity-50 font-medium">{t('sa_manage_licenses', 'Manage business licenses and subscriptions.')}</p>
        </div>
        <button 
          onClick={fetchTenants}
          className="p-3 bg-app-surface border border-app-border rounded-xl hover:bg-app-bg transition-all"
        >
          <RefreshCw size={20} />
        </button>
      </header>

      {/* System Update Trigger */}
      <div className="p-8 bg-app-ink text-app-bg rounded-3xl space-y-6 shadow-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 p-8 opacity-10">
          <RefreshCw size={120} />
        </div>
        <div className="relative z-10 space-y-4">
          <div className="flex items-center gap-3">
            <Zap className="text-yellow-400" />
            <h2 className="text-xl font-black uppercase tracking-tight">{t('sa_system_wide_update', 'System-Wide Update')}</h2>
          </div>
          <p className="text-sm opacity-70 max-w-md">{t('sa_push_update_desc', 'Push a new version to all connected terminals. This will notify all business owners to install or schedule the update.')}</p>

          <div className="flex gap-4 items-end">
            <div className="space-y-2">
              <p className="text-[10px] font-black uppercase opacity-50">{t('sa_target_version', 'Target Version')}</p>
              <input
                type="text"
                placeholder={t('sa_version_placeholder', 'e.g. 2.6.0')}
                className="bg-white/10 border border-white/20 rounded-xl px-4 py-2 text-sm outline-none focus:border-white transition-all"
                id="update-version-input"
              />
            </div>
            <button
              onClick={async () => {
                const input = document.getElementById('update-version-input') as HTMLInputElement;
                if (!input.value) return alert(t('sa_enter_version', 'Please enter a version number'));
                if (confirm(t('sa_confirm_push', 'Are you sure you want to push version {version} to ALL tenants?').replace('{version}', input.value))) {
                  try {
                    const res = await fetch('/api/admin/tenants/trigger-update', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ version: input.value })
                    });
                    if (res.ok) {
                      alert(t('sa_update_pushed', 'Update pushed successfully!'));
                      input.value = '';
                    }
                  } catch (err) {
                    console.error(err);
                  }
                }
              }}
              className="px-8 py-2 bg-white text-app-ink rounded-xl font-black uppercase text-[10px] tracking-widest hover:bg-yellow-400 transition-all"
            >
              {t('sa_push_update', 'Push Update')}
            </button>
          </div>
        </div>
      </div>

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
                </div>
              </div>
              
              {editingId === tenant.global_id ? (
                <button 
                  onClick={() => handleSave(tenant.global_id)}
                  className="px-4 py-2 bg-app-ink text-app-bg rounded-lg font-bold uppercase text-[10px] flex items-center gap-2"
                >
                  <Save size={14} /> {t('sa_save_changes', 'Save Changes')}
                </button>
              ) : (
                <button
                  onClick={() => handleEdit(tenant)}
                  className="px-4 py-2 bg-app-bg border border-app-border rounded-lg font-bold uppercase text-[10px]"
                >
                  {t('sa_edit_license', 'Edit License')}
                </button>
              )}
            </div>

            <TenantMaintenance tenant={tenant} refresh={fetchTenants}/>
            <div className="grid md:grid-cols-3 gap-6 mt-6">
              {/* Local Software License */}
              <div className="space-y-3 p-4 bg-app-bg/50 rounded-xl border border-app-border">
                <div className="flex items-center gap-2 text-[10px] font-black uppercase opacity-40">
                  <Monitor size={14} /> {t('sa_local_software', 'Local Software')}
                </div>

                {editingId === tenant.global_id ? (
                  <div className="space-y-3">
                    <select
                      className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                      value={editForm.local_license_type}
                      onChange={e => setEditForm({...editForm, local_license_type: e.target.value as any})}
                    >
                      <option value="year">{t('sa_yearly', 'Yearly')}</option>
                      <option value="lifetime">{t('sa_lifetime', 'Lifetime')}</option>
                    </select>
                    {editForm.local_license_type === 'year' && (
                      <input
                        type="date"
                        className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                        value={editForm.local_license_expiry?.split('T')[0] || ''}
                        onChange={e => setEditForm({...editForm, local_license_expiry: e.target.value})}
                      />
                    )}
                  </div>
                ) : (
                  <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                      <span className="font-black uppercase text-sm">{tenant.local_license_type === 'year' ? t('sa_yearly', 'Yearly') : t('sa_lifetime', 'Lifetime')}</span>
                      {tenant.local_license_type === 'year' && (
                        <span className="text-[10px] opacity-50">
                          {t('sa_expires', 'Exp: {date}').replace('{date}', tenant.local_license_expiry ? formatDate(tenant.local_license_expiry, lang) : t('sa_not_available', 'N/A'))}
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
                  <Globe size={14} /> {t('sa_online_monitor', 'Online Monitor')}
                </div>

                {editingId === tenant.global_id ? (
                  <div className="space-y-3">
                    <select
                      className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                      value={editForm.online_license_type}
                      onChange={e => setEditForm({...editForm, online_license_type: e.target.value as any})}
                    >
                      <option value="monthly">{t('sa_monthly', 'Monthly')}</option>
                      <option value="lifetime">{t('sa_lifetime', 'Lifetime')}</option>
                    </select>
                    {editForm.online_license_type === 'monthly' && (
                      <input
                        type="date"
                        className="w-full bg-app-surface border border-app-border rounded-lg p-2 text-xs"
                        value={editForm.online_license_expiry?.split('T')[0] || ''}
                        onChange={e => setEditForm({...editForm, online_license_expiry: e.target.value})}
                      />
                    )}
                  </div>
                ) : (
                  <div className="flex justify-between items-center">
                    <div className="flex items-center gap-2">
                      <span className="font-black uppercase text-sm">{tenant.online_license_type === 'monthly' ? t('sa_monthly', 'Monthly') : t('sa_lifetime', 'Lifetime')}</span>
                      {tenant.online_license_type === 'monthly' && (
                        <span className="text-[10px] opacity-50">
                          {t('sa_expires', 'Exp: {date}').replace('{date}', tenant.online_license_expiry ? formatDate(tenant.online_license_expiry, lang) : t('sa_not_available', 'N/A'))}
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
                      <option value="monthly">{t('sa_monthly', 'Monthly')}</option>
                      <option value="year">{t('sa_yearly', 'Yearly')}</option>
                      <option value="lifetime">{t('sa_lifetime', 'Lifetime')}</option>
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
                            ? t('sa_lifetime', 'Lifetime')
                            : tenant.or_license_type === 'year'
                              ? t('sa_yearly', 'Yearly')
                              : t('sa_monthly', 'Monthly')}
                      </span>
                      {(tenant.or_license_type === 'monthly' || tenant.or_license_type === 'year') && (
                        <span className="text-[10px] opacity-50">
                          {t('sa_expires', 'Exp: {date}').replace('{date}', tenant.or_license_expiry ? formatDate(tenant.or_license_expiry, lang) : t('sa_not_available', 'N/A'))}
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

import React, { useEffect, useState } from 'react';
import { Package } from 'lucide-react';
import { Button, Checkbox, Switch, useToast } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { SELLING_KINDS } from '../../lib/unitKinds';
import { usePermissions } from '../../lib/usePermissions';

// What each kind of business usually sells by: a starting point, every box can be ticked or cleared after.
const USUAL: Record<string, string[]> = {
  manufacturer: ['box', 'pallet'], importer: ['box', 'pallet'], distributor: ['box', 'pack'], wholesaler: ['box', 'pack', 'dozen'], retailer: ['piece', 'pack'],
};

/** Which units other businesses can order from me, and whether my product details travel with the order. */
export function SellingUnits() {
  const { t } = useI18n();
  const { can } = usePermissions();
  const toast = useToast();
  const [kinds, setKinds] = useState<string[]>();
  const [share, setShare] = useState(true);
  const [busy, setBusy] = useState(false);
  const edit = can('settings.manage');
  const u = (key: string) => t('sunit_' + key);
  useEffect(() => {
    api.get<Record<string, string>>('/api/settings').then((s) => {
      let list: unknown = [];
      try { list = JSON.parse(s.b2b_units || '[]'); } catch { /* all units */ }
      setKinds(Array.isArray(list) ? list.map(String) : []);
      setShare(s.b2b_share_details !== '0');
    }).catch(() => setKinds([]));
  }, []);
  if (!kinds) return null;
  const save = async () => {
    setBusy(true);
    try { await api.post('/api/settings', { b2b_units: kinds.length ? JSON.stringify(kinds) : '', b2b_share_details: share ? '1' : '0' }); toast.success(u('saved')); }
    catch (e: any) { toast.error(e.message); } finally { setBusy(false); }
  };
  return (
    <fieldset disabled={!edit || busy} className="grid gap-4 rounded-xl border border-border bg-surface p-4">
      <div><h3 className="flex items-center gap-2 font-semibold"><Package size={16} aria-hidden="true" /> {u('title')}</h3><p className="text-xs text-text-3">{u('help')}</p></div>
      <div className="flex flex-wrap items-center gap-2"><span className="text-xs text-text-3">{u('usual')}</span>
        {Object.entries(USUAL).map(([role, list]) => <Button key={role} size="sm" variant="secondary" onClick={() => setKinds(list)}>{t('chain_' + role)}</Button>)}
        <Button size="sm" variant="ghost" onClick={() => setKinds([])}>{u('all')}</Button></div>
      <div className="flex flex-wrap gap-x-5 gap-y-3">{SELLING_KINDS.map((k) => <Checkbox key={k} label={u('kind_' + k)} checked={kinds.includes(k)}
        onChange={(e) => setKinds(e.target.checked ? [...kinds, k] : kinds.filter((x) => x !== k))} />)}</div>
      <p className="text-xs text-text-2">{kinds.length ? u('chosen') : u('none_chosen')}</p>
      <div className="grid gap-1 border-t border-border pt-4"><Switch checked={share} disabled={!edit} onChange={setShare} label={u('share')} />
        <p className="text-xs text-text-3">{u('share_help')}</p></div>
      {edit ? <div><Button variant="primary" loading={busy} onClick={save}>{u('save')}</Button></div> : <p className="text-xs text-text-3">{u('ask_admin')}</p>}
    </fieldset>
  );
}
export default SellingUnits;

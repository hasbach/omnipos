import React, { useCallback, useEffect, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { Button, useConfirm, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { useI18n } from '../../intl/index';
import type { MonitorScan } from './PurchaseScan';

interface Row { id: string; user_name: string | null; created_at: string; supplier: string | null; total: number | null; currency: string | null; lines: number }

/** Supplier invoices photographed and checked on the online monitor, waiting to become purchases here. */
export function MonitorScans({ open, onOpen }: { open: boolean; onOpen: (scan: MonitorScan) => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState('');
  const load = useCallback(() => { api.get<{ scans: Row[] }>('/api/monitor-scans').then((r) => setRows(r.scans)).catch(() => { /* offline: nothing to show */ }); }, []);
  useEffect(() => {
    if (open) return;
    load();
    const onSync = (e: Event) => { if ((e as CustomEvent).detail?.type === 'MONITOR_SCANS') load(); };
    window.addEventListener('pos-sync', onSync);
    return () => window.removeEventListener('pos-sync', onSync);
  }, [open, load]);
  if (!rows.length) return null;

  const act = async (row: Row, discard: boolean) => {
    if (discard && !await confirm({ title: t('msc_discard_register_ask'), confirmLabel: t('msc_discard_register'), variant: 'danger' })) return;
    setBusy(row.id);
    try {
      if (discard) await api.post(`/api/monitor-scans/${row.id}/done`, { discard: true });
      else onOpen(await api.get<MonitorScan>(`/api/monitor-scans/${row.id}`));
    } catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); load(); }
  };
  return (
    <section className="rounded-xl border border-border bg-surface p-4 space-y-2">
      <h2 className="flex items-center gap-2 font-semibold"><Smartphone size={16} aria-hidden="true" /> {t('msc_from_monitor')} ({rows.length})</h2>
      <div className="max-h-64 overflow-auto">
        {rows.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-3 border-t border-border py-2 text-sm">
            <div className="flex-1 min-w-40">
              <div className="font-semibold">{r.supplier || t('msc_invoice')}</div>
              <div className="text-xs text-text-3">{formatDateTime(r.created_at, lang)} · {r.user_name} · {t('msc_lines').replace('{n}', String(r.lines))}</div>
            </div>
            {!!r.total && <strong className="num">{r.total} {r.currency}</strong>}
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => act(r, true)}>{t('msc_discard_register')}</Button>
            <Button size="sm" variant="secondary" loading={busy === r.id} disabled={!!busy} onClick={() => act(r, false)}>{t('msc_open')}</Button>
          </div>
        ))}
      </div>
    </section>
  );
}

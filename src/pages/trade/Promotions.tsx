import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Edit2, Gift, Plus, Trash2 } from 'lucide-react';
import { Badge, Button, Combobox, Field, IconButton, Input, NumberInput, Select, Switch, useConfirm, useToast } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { api } from '../../lib/api';
import { translateServerError } from '../../lib/serverErrors';
import { usePermissions } from '../../lib/usePermissions';
import type { Product } from '../../types';

export interface Promotion {
  id: number; product_id: number; product_name: string; base_unit: string; unit_scope: 'any' | 'base' | 'unit'; uom_id: number | null; unit_name: string | null;
  buy_qty: number; free_qty: number; channel: 'all' | 'b2b' | 'store' | 'none'; at_register: number; starts_at: string | null; ends_at: string | null; active: number;
}
type Draft = { id?: number; product_id: number | null; unit: string; buy_qty: number; free_qty: number; channel: Promotion['channel']; at_register: boolean; from: string; to: string; active: boolean };

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('sv-SE') : '');
/** Last day included: the end is stored as the start of the next day. */
const lastDay = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - 1000).toLocaleDateString('sv-SE') : '');
const start = (date: string, next = 0) => { if (!date) return null; const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + next); return d.toISOString(); };

export function promotionState(p: Promotion, now = Date.now()): 'off' | 'soon' | 'ended' | 'running' {
  if (!p.active) return 'off';
  if (p.starts_at && Date.parse(p.starts_at) > now) return 'soon';
  if (p.ends_at && Date.parse(p.ends_at) <= now) return 'ended';
  return 'running';
}

/** Buy N, get M free. With `productId` it shows and edits that product's promotions only (product editor). */
export function Promotions({ productId }: { productId?: number }) {
  const { t, lang } = useI18n();
  const { can } = usePermissions();
  const toast = useToast();
  const confirm = useConfirm();
  const [rows, setRows] = useState<Promotion[]>();
  const [products, setProducts] = useState<Product[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = can('store.publish');
  const p = (key: string, vars: Record<string, string | number> = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), t('promo_' + key));

  const load = useCallback(() => { api.get<Promotion[]>('/api/commerce/promotions', productId ? { product_id: productId } : undefined).then(setRows).catch(() => setRows([])); }, [productId]);
  useEffect(load, [load]);
  useEffect(() => { api.get<Product[]>('/api/products').then((all) => setProducts(all.filter((x) => !x.is_bundle))).catch(() => {}); }, []);

  const byId = useMemo(() => new Map(products.map((x) => [x.id, x])), [products]);
  const chosen = draft?.product_id ? byId.get(draft.product_id) : undefined;
  const fresh = (): Draft => ({ product_id: productId ?? null, unit: 'any', buy_qty: 10, free_qty: 1, channel: 'all', at_register: true, from: '', to: '', active: true });

  const save = async () => {
    if (!draft) return;
    if (!draft.product_id) { toast.error(p('need_product')); return; }
    if (draft.channel === 'none' && !draft.at_register) { toast.error(p('need_place')); return; }
    setBusy(true);
    try {
      await api.post('/api/commerce/promotions', {
        id: draft.id, product_id: draft.product_id, unit_scope: draft.unit === 'any' || draft.unit === 'base' ? draft.unit : 'unit', uom_id: Number(draft.unit) || null,
        buy_qty: draft.buy_qty, free_qty: draft.free_qty, channel: draft.channel, at_register: draft.at_register, starts_at: start(draft.from), ends_at: start(draft.to, 1), active: draft.active,
      });
      toast.success(p('saved'));
      setDraft(null);
      load();
    } catch (e: any) { toast.error(translateServerError(e, t) || e.message); }
    finally { setBusy(false); }
  };
  const remove = async (row: Promotion) => {
    if (!await confirm({ title: p('delete_ask', { product: row.product_name }), confirmLabel: p('delete'), variant: 'danger' })) return;
    try { await api.del(`/api/commerce/promotions/${row.id}`); load(); } catch (e: any) { toast.error(e.message); }
  };
  const unitOf = (r: Promotion) => (r.unit_scope === 'any' ? p('any_unit') : r.unit_scope === 'base' ? r.base_unit : r.unit_name || '—');
  const tone = { running: 'success', soon: 'info', ended: 'neutral', off: 'neutral' } as const;

  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-start gap-3">
        <div className="me-auto min-w-0">{!!productId && <h3 className="flex items-center gap-2 font-semibold"><Gift size={16} aria-hidden="true" /> {p('title')}</h3>}
          <p className="text-xs text-text-3">{p('help')}</p></div>
        {edit && !draft && <Button size="sm" variant="primary" onClick={() => setDraft(fresh())}><Plus size={15} /> {p('add')}</Button>}
      </div>
      {draft && (
        <form className="grid gap-3 rounded-xl border border-border bg-surface-2 p-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {!productId && <Field label={p('product')} required><Combobox value={String(draft.product_id || '')} autoFocus placeholder={p('product')}
            options={products.map((x) => ({ value: String(x.id), label: x.name, secondary: x.barcode || undefined }))}
            onChange={(v) => setDraft({ ...draft, product_id: Number(v) || null, unit: 'any' })} /></Field>}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={p('buy')} required><NumberInput aria-label={p('buy')} min={1} step={1} value={draft.buy_qty} onChange={(v) => setDraft({ ...draft, buy_qty: v })} /></Field>
            <Field label={p('free')} required><NumberInput aria-label={p('free')} min={1} step={1} value={draft.free_qty} onChange={(v) => setDraft({ ...draft, free_qty: v })} /></Field>
            <Field label={p('unit')}><Select aria-label={p('unit')} value={draft.unit} onChange={(e) => setDraft({ ...draft, unit: e.target.value })} options={[
              { value: 'any', label: p('any_unit') }, { value: 'base', label: chosen?.unit || p('piece') },
              ...(chosen?.units || []).map((u) => ({ value: String(u.id), label: `${u.name} ×${u.factor}` }))]} /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={p('online')}><Select aria-label={p('online')} value={draft.channel} onChange={(e) => setDraft({ ...draft, channel: e.target.value as Draft['channel'] })}
              options={(['all', 'b2b', 'store', 'none'] as const).map((value) => ({ value, label: p('in_' + value) }))} /></Field>
            <Field label={p('from')} helper={p('from_help')}><Input type="date" aria-label={p('from')} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></Field>
            <Field label={p('to')} helper={p('to_help')}><Input type="date" aria-label={p('to')} value={draft.to} min={draft.from || undefined} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></Field>
          </div>
          <div className="rounded-lg border border-border bg-surface px-3 py-2">
            <Switch checked={draft.at_register} label={p('at_register')} onChange={(at_register) => setDraft({ ...draft, at_register })} />
            <p className="mt-1 text-xs text-text-3">{p('at_register_help')}</p>
          </div>
          <p className="rounded-lg bg-primary-soft px-3 py-2 text-sm font-medium text-primary">{p('example', { buy: draft.buy_qty || 0, free: draft.free_qty || 0, double: (draft.buy_qty || 0) * 2, gift: (draft.free_qty || 0) * 2 })}</p>
          <div className="flex flex-wrap items-center gap-3">
            <div className="me-auto"><Switch checked={draft.active} label={p('active')} onChange={(active) => setDraft({ ...draft, active })} /></div>
            <Button type="button" variant="secondary" onClick={() => setDraft(null)}>{p('cancel')}</Button>
            <Button type="submit" variant="primary" loading={busy}>{p('save')}</Button>
          </div>
        </form>
      )}
      {rows && !rows.length && !draft && <p className="rounded-xl border border-dashed border-border p-6 text-sm text-text-2">{p('empty')}</p>}
      {rows?.map((r) => {
        const state = promotionState(r);
        return <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface p-3">
          <div className="me-auto min-w-0">
            {!productId && <strong className="text-sm"><bdi>{r.product_name}</bdi></strong>}
            <p className="text-sm">{p('line', { buy: r.buy_qty, free: r.free_qty })} · <bdi>{unitOf(r)}</bdi></p>
            <p className="text-xs text-text-3">{[r.at_register ? p('register') : '', r.channel !== 'none' || !r.at_register ? p('in_' + r.channel) : ''].filter(Boolean).join(' + ')}{r.starts_at ? ` · ${p('from')} ${new Date(r.starts_at).toLocaleDateString(lang)}` : ''}{r.ends_at ? ` · ${p('to')} ${new Date(Date.parse(r.ends_at) - 1000).toLocaleDateString(lang)}` : ''}</p>
          </div>
          <Badge variant={tone[state]}>{p('state_' + state)}</Badge>
          {edit && <><IconButton size="sm" aria-label={p('edit')} onClick={() => setDraft({ id: r.id, product_id: r.product_id, unit: r.unit_scope === 'unit' ? String(r.uom_id) : r.unit_scope, buy_qty: r.buy_qty, free_qty: r.free_qty,
            channel: r.channel, at_register: !!r.at_register, from: day(r.starts_at), to: lastDay(r.ends_at), active: !!r.active })}><Edit2 size={14} /></IconButton>
            <IconButton size="sm" variant="danger" aria-label={p('delete')} onClick={() => remove(r)}><Trash2 size={14} /></IconButton></>}
        </div>;
      })}
    </section>
  );
}
export default Promotions;

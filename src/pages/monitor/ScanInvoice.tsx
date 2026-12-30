import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Camera, CheckCircle2, ImagePlus, Loader2, Plus, Send, Trash2 } from 'lucide-react';
import { Badge, Button, Combobox, Field, Input, Select, useConfirm, type BadgeVariant } from '../../components/ui';
import { useI18n } from '../../intl/index';
import { formatDateTime, formatMoney } from '../../lib/format';
import { resizeInvoicePhoto } from '../../lib/imageResize';
import { guessLine, type ReviewLine } from '../../lib/invoiceMatch';
import { monitorApi, type MonitorSetup, type ScanRow } from '../../lib/monitorApi';
import type { CatalogState } from './MonitorSale';

interface Review { supplier: string; supplier_name: string; invoice_number: string; invoice_date: string; currency: string; discount: number; total: number; lines: ReviewLine[] }
const VARIANT: Record<ScanRow['status'], BadgeVariant> = { uploaded: 'neutral', reading: 'info', read: 'warning', failed: 'danger', sent: 'primary', done: 'success', discarded: 'neutral' };
const emptyLine = (): ReviewLine => ({ name: '', quantity: 1, unit_price: 0, product: null, unit_id: null, confirmed: true });
const money2 = (n: number) => Math.round(n * 100) / 100;

export default function ScanInvoice({ token, setup, catalog, onError }: { token: string; setup: MonitorSetup; catalog: CatalogState; onError: (e: unknown) => boolean }) {
  const { t, lang } = useI18n();
  const cameraRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [list, setList] = useState<{ reader: string | null; register: string | null; scans: ScanRow[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setList(await monitorApi.scans(token)); } catch (e) { if (!onError(e)) setError(t('web_network_error', 'Network error connecting to cloud')); }
  }, [token]);
  const waiting = !!list?.scans.some((s) => s.status === 'uploaded' || s.status === 'reading');
  useEffect(() => {
    if (openId) return;
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, waiting ? 5000 : 20000);
    return () => clearInterval(timer);
  }, [load, openId, waiting]);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setError('');
    try {
      for (const file of [...files]) {
        const photo = await resizeInvoicePhoto(file);
        const r = await monitorApi.scanAdd(token, photo.mediaType, photo.data);
        if (r.error) { setError(r.error === 'many' ? t('msc_many', 'There are 40 invoices waiting. Finish or delete some first.') : t('msc_file', 'This photo cannot be used. Take it again, or choose a JPEG, PNG or WebP picture.')); break; }
      }
      await load();
    } catch (e: any) {
      if (!onError(e)) setError(/^PHOTO/.test(e?.message || e?.code || '') ? t('msc_file', 'This photo cannot be used. Take it again, or choose a JPEG, PNG or WebP picture.') : t('msc_upload_failed', 'The photo was not sent. Check the connection and try again.'));
    } finally { setBusy(false); }
  };

  if (openId) return <ReviewForm token={token} id={openId} setup={setup} catalog={catalog} onError={onError} onClose={() => { setOpenId(null); }} />;

  const status = (s: ScanRow) => ({
    uploaded: t('msc_st_uploaded', 'Waiting to be read'), reading: t('msc_st_reading', 'Reading…'), read: t('msc_st_read', 'Check it'),
    failed: t('msc_st_failed', 'Could not be read'), sent: t('msc_st_sent', 'Sent to the register'), done: t('msc_st_done', 'Added to purchases'), discarded: '',
  }[s.status]);
  const readerSeen = list?.reader && Date.now() - Date.parse(list.reader) < 15 * 60_000;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div className="rounded-2xl border border-app-border bg-app-surface p-5 space-y-4">
        <div><h2 className="text-xl font-bold">{t('msc_title', 'Scan a supplier invoice')}</h2>
          <p className="mt-1 text-sm text-text-2">{t('msc_intro', 'Photograph the paper invoice. The items are read for you, you check them, then they go to Purchases on the register.')}</p></div>
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" aria-label={t('msc_take', 'Take a photo')} onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
        <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" multiple className="hidden" aria-label={t('msc_choose', 'Choose a picture')} onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
        <div className="grid gap-2 sm:grid-cols-2">
          <button type="button" disabled={busy} onClick={() => cameraRef.current?.click()} className="flex h-14 items-center justify-center gap-2 rounded-2xl bg-app-ink font-bold text-app-bg cursor-pointer disabled:opacity-50">{busy ? <Loader2 className="animate-spin" size={20} /> : <Camera size={20} />} {busy ? t('msc_sending', 'Sending…') : t('msc_take', 'Take a photo')}</button>
          <button type="button" disabled={busy} onClick={() => fileRef.current?.click()} className="flex h-14 items-center justify-center gap-2 rounded-2xl border border-app-border font-bold cursor-pointer disabled:opacity-50"><ImagePlus size={20} /> {t('msc_choose', 'Choose a picture')}</button>
        </div>
        {error && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm text-danger">{error}</p>}
        {list && !readerSeen && <p role="status" className="rounded-xl bg-accent-soft p-3 text-sm text-accent">{list.reader
          ? t('msc_reader_away', 'The register that reads invoices is off or offline. Photos wait for it, or open one and type it yourself.')
          : t('msc_no_reader', 'No register can read photos yet. On the main register, open Settings and add the Anthropic API key for invoice scanning. Until then you can open a photo and type it yourself.')}</p>}
      </div>
      {list && !list.scans.length && <p className="py-8 text-center text-sm text-text-3">{t('msc_empty', 'No invoices scanned yet.')}</p>}
      <ul className="space-y-2">
        {list?.scans.map((s) => {
          const open = ['read', 'failed', 'uploaded'].includes(s.status);
          return <li key={s.id}><button type="button" disabled={!open} onClick={() => setOpenId(s.id)}
            className="flex w-full items-center gap-3 rounded-2xl border border-app-border bg-app-surface p-4 text-start enabled:cursor-pointer enabled:hover:border-app-ink">
            <span className="min-w-0 flex-1"><span className="block truncate font-bold">{s.supplier || t('msc_invoice', 'Supplier invoice')}</span>
              <span className="block text-xs text-text-3">{formatDateTime(s.created_at, lang)} · {s.user_name}{s.lines ? ` · ${t('msc_lines', '{n} items').replace('{n}', String(s.lines))}` : ''}</span></span>
            {!!s.total && <span className="num shrink-0 text-sm font-bold">{s.total} {s.currency}</span>}
            <Badge variant={VARIANT[s.status]}>{s.status === 'reading' && <Loader2 size={12} className="animate-spin" />}{status(s)}</Badge>
          </button></li>;
        })}
      </ul>
    </div>
  );
}

function ReviewForm({ token, id, setup, catalog, onError, onClose }: { token: string; id: string; setup: MonitorSetup; catalog: CatalogState; onError: (e: unknown) => boolean; onClose: () => void }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [scan, setScan] = useState<any>(null);
  const [form, setForm] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [zoom, setZoom] = useState(false);
  const products = catalog.products;
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const options = useMemo(() => products.filter((p) => !p.is_bundle).map((p) => ({ value: p.id, label: p.name, secondary: p.barcode || undefined, keywords: [...(p.barcodes || []), ...p.units.map((u) => u.barcode || '')].join(' ') })), [products]);

  const load = useCallback(async () => {
    try {
      const s = await monitorApi.scan(token, id, true);
      if (s.error) { setError(t('msc_gone', 'This invoice is no longer here.')); return; }
      setScan(s);
      const from = s.review || s.result;
      const named = String(from?.supplier_name || '').trim().toLowerCase();
      setForm({
        supplier: s.review?.supplier || (named && setup.suppliers.find((x) => x.name.trim().toLowerCase() === named)?.id) || '', supplier_name: from?.supplier_name || '',
        invoice_number: from?.invoice_number || '', invoice_date: from?.invoice_date || new Date().toLocaleDateString('sv-SE'),
        currency: from?.currency || 'USD', discount: Number(from?.discount) || 0, total: Number(from?.total) || 0,
        lines: s.review ? s.review.lines.map((l: any) => ({ ...l, quantity: Number(l.quantity), unit_price: Number(l.unit_price), confirmed: true }))
          : s.result ? s.result.lines.map((l: any) => guessLine(l, products)) : [emptyLine()],
      });
    } catch (e) { if (!onError(e)) setError(t('web_network_error', 'Network error connecting to cloud')); }
  }, [token, id, products.length === 0]);
  useEffect(() => { if (!catalog.loading) void load(); }, [load, catalog.loading]);

  if (sent) return <div className="mx-auto flex max-w-sm flex-col items-center gap-3 py-12 text-center">
    <CheckCircle2 size={64} className="text-success" /><h2 className="text-2xl font-bold">{t('msc_sent_title', 'Sent to the register')}</h2>
    <p className="text-sm text-text-2">{t('msc_sent_body', 'It waits in Purchases on the register. Stock and the supplier account change when it is confirmed there.')}</p>
    <button type="button" autoFocus onClick={onClose} className="mt-2 h-12 w-full rounded-xl bg-app-ink font-bold text-app-bg cursor-pointer">{t('msc_done', 'Done')}</button></div>;
  if (!scan || !form) return <div className="flex flex-col items-center gap-4 py-16">{error ? <p role="alert">{error}</p> : <Loader2 className="animate-spin" />}<Button variant="secondary" onClick={onClose}>{t('msc_back', 'Back')}</Button></div>;

  const set = (v: Partial<Review>) => { setError(''); setForm({ ...form, ...v }); };
  const patch = (i: number, v: Partial<ReviewLine>) => set({ lines: form.lines.map((l, x) => (x === i ? { ...l, ...v } : l)) });
  const sum = money2(form.lines.reduce((n, l) => n + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0) - form.discount);
  const byHand = !scan.result;
  const off = !byHand && form.total > 0 && Math.abs(sum - form.total) > Math.max(0.01, form.total * 0.0005);
  const codes = [...new Set(['USD', ...setup.currencies.map((c) => c.code), form.currency])];
  const missing = form.lines.filter((l) => !l.product).length;

  const save = async (send: boolean) => {
    setBusy(true);
    setError('');
    try {
      const lines = form.lines.map((l) => ({ name: l.name || byId.get(l.product || '')?.name || '', barcode: l.barcode || null, quantity: l.quantity, unit: l.unit || null, unit_price: l.unit_price, product: l.product, unit_id: l.unit_id }));
      const r = await monitorApi.scanSave(token, id, scan.revision, { ...form, supplier: form.supplier || null, total: byHand || send ? sum : form.total, lines }, send);
      if (r.error === 'line') setError(t('msc_err_line', 'Check line {n}: name, quantity and price.').replace('{n}', String(r.line)));
      else if (r.error === 'changed') { setError(t('msc_err_changed', 'Someone else changed this invoice. It was loaded again.')); await load(); }
      else if (r.error) setError(t('msc_err_save', 'The invoice could not be saved.'));
      else if (send) setSent(true); else onClose();
    } catch (e) { if (!onError(e)) setError(t('web_network_error', 'Network error connecting to cloud')); }
    finally { setBusy(false); }
  };
  const discard = async () => {
    if (!await confirm({ title: t('msc_discard_ask', 'Delete this invoice photo?'), confirmLabel: t('msc_discard', 'Delete'), variant: 'danger' })) return;
    try { await monitorApi.scanDiscard(token, id); onClose(); } catch (e) { onError(e); }
  };
  const photo = scan.image && `data:${scan.media_type};base64,${scan.image}`;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex items-center gap-2"><button type="button" onClick={onClose} aria-label={t('msc_back', 'Back')} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-app-border cursor-pointer"><ArrowLeft size={18} className="rtl:rotate-180" /></button>
        <h2 className="min-w-0 flex-1 truncate text-lg font-bold">{byHand ? t('msc_type', 'Type the invoice') : t('msc_check', 'Check the invoice')}</h2>
        <Button variant="danger" onClick={discard}><Trash2 size={15} /> {t('msc_discard', 'Delete')}</Button></div>
      {scan.status === 'failed' && <p role="status" className="rounded-xl bg-accent-soft p-3 text-sm text-accent">{t('msc_failed_hint', 'The photo could not be read. Type the items below, or delete it and take a sharper photo.')}</p>}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        {photo && <button type="button" onClick={() => setZoom(!zoom)} aria-label={t('msc_zoom', 'Enlarge the photo')} className={zoom ? 'fixed inset-0 z-50 overflow-auto bg-black p-2 cursor-zoom-out' : 'lg:sticky lg:top-0 lg:self-start cursor-zoom-in'}>
          <img src={photo} alt={t('msc_photo', 'Photo of the invoice')} className={zoom ? 'min-w-full max-w-none' : 'max-h-60 w-full rounded-2xl border border-app-border bg-app-surface object-contain lg:max-h-[75vh]'} /></button>}
        <div className="min-w-0 space-y-4">
          <div className="grid gap-3 rounded-2xl border border-app-border bg-app-surface p-4 sm:grid-cols-2">
            <Field label={t('scan_supplier', 'Supplier')}><Combobox value={form.supplier} onChange={(v) => set({ supplier: v })} clearable placeholder={form.supplier_name || t('msc_supplier_later', 'Choose, or leave for the register')} options={setup.suppliers.map((s) => ({ value: s.id, label: s.name }))} /></Field>
            <Field label={t('scan_reference', 'Supplier invoice number')}><Input value={form.invoice_number} onChange={(e) => set({ invoice_number: e.target.value })} /></Field>
            <Field label={t('scan_date', 'Invoice date')}><Input type="date" value={form.invoice_date} onChange={(e) => set({ invoice_date: e.target.value })} /></Field>
            <Field label={t('mon_currency', 'Currency')}><Select value={form.currency} onChange={(e) => set({ currency: e.target.value })} options={codes.map((c) => ({ value: c, label: c }))} /></Field>
          </div>
          {missing > 0 && !byHand && <p className="text-sm text-text-2">{t('msc_missing', 'Items without a product: {n}. Choose one, or leave them: the register asks again.').replace('{n}', String(missing))}</p>}
          <ul className="space-y-3" data-testid="scan-lines">
            {form.lines.map((l, i) => {
              const product = byId.get(l.product || '');
              return <li key={i} className={`space-y-3 rounded-2xl border bg-app-surface p-4 ${l.product && l.confirmed ? 'border-app-border' : 'border-accent'}`}>
                <div className="flex items-start gap-2">
                  {byHand ? <span className="flex-1 text-sm font-bold">{t('msc_item', 'Item {n}').replace('{n}', String(i + 1))}</span>
                    : <span className="min-w-0 flex-1 text-sm font-bold">{l.name}{l.unit ? <span className="font-medium text-text-3"> · {l.unit}</span> : null}{l.barcode ? <span className="num block text-xs font-medium text-text-3">{l.barcode}</span> : null}</span>}
                  <button type="button" onClick={() => set({ lines: form.lines.filter((_, x) => x !== i) })} aria-label={t('mon_remove', 'Remove {name}').replace('{name}', l.name || String(i + 1))} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-danger cursor-pointer"><Trash2 size={15} /></button></div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                  <Field className="col-span-2 sm:col-span-1" label={t('scan_product', 'Product')} helper={l.product && !l.confirmed ? t('msc_guess', 'Suggested: check it') : undefined}>
                    <Combobox value={l.product || ''} onChange={(v) => patch(i, { product: v || null, unit_id: null, confirmed: true, name: l.name || byId.get(v)?.name || '' })} clearable options={options} placeholder={t('msc_choose_product', 'Choose a product')} /></Field>
                  <Field className="col-span-2 sm:col-span-1" label={t('scan_unit', 'Unit')}><Select disabled={!product} value={l.unit_id || ''} onChange={(e) => patch(i, { unit_id: e.target.value || null })}
                    options={[{ value: '', label: product?.unit || t('scan_base_unit', 'Base piece') }, ...(product?.units || []).map((u) => ({ value: u.id, label: `${u.name} ×${u.factor}` }))]} /></Field>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <Field label={t('scan_quantity', 'Quantity')}><Input type="number" inputMode="decimal" min="0" step="any" value={l.quantity || ''} onChange={(e) => patch(i, { quantity: Number(e.target.value) })} /></Field>
                  <Field label={t('msc_price', 'Unit price')}><Input type="number" inputMode="decimal" min="0" step="any" value={l.unit_price || ''} onChange={(e) => patch(i, { unit_price: Number(e.target.value) })} /></Field>
                  <Field label={t('web_total', 'Total')}><p className="num flex h-9 items-center font-bold">{formatMoney(l.quantity * l.unit_price || 0, undefined, { hideCurrency: true })}</p></Field>
                </div>
              </li>;
            })}
          </ul>
          <button type="button" onClick={() => set({ lines: [...form.lines, emptyLine()] })} className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-app-border text-sm font-bold cursor-pointer"><Plus size={16} /> {t('msc_add', 'Add an item')}</button>
          <div className="space-y-3 rounded-2xl border border-app-border bg-app-surface p-4">
            <Field label={t('msc_discount', 'Invoice discount')}><Input type="number" inputMode="decimal" min="0" step="any" value={form.discount || ''} onChange={(e) => set({ discount: Number(e.target.value) || 0 })} /></Field>
            <p className="flex justify-between text-lg font-bold"><span>{t('web_total', 'Total')}</span><span className="num">{formatMoney(sum, undefined, { hideCurrency: true })} {form.currency}</span></p>
            {off && <p role="alert" className="rounded-xl bg-accent-soft p-3 text-sm text-accent">{t('msc_off', 'The invoice says {n}. Check the quantities and prices.').replace('{n}', `${form.total} ${form.currency}`)}</p>}
            {error && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm text-danger">{error}</p>}
            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <button type="button" disabled={busy || !form.lines.length} onClick={() => save(true)} className="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-app-ink font-bold text-app-bg cursor-pointer disabled:opacity-50">{busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />} {t('msc_send', 'Send to the register')}</button>
              <button type="button" disabled={busy || !form.lines.length} onClick={() => save(false)} className="h-12 rounded-xl border border-app-border px-5 font-bold cursor-pointer disabled:opacity-50">{t('msc_later', 'Finish later')}</button></div>
          </div>
        </div>
      </div>
    </div>
  );
}

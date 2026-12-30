// Dev only (scripts/preview-server.ts): the storefront rendered from the desktop's local demo database, so the
// whole flow — publish in the back office, look at the store — works on one PC without the cloud.
// Mirrors the cloud public catalog (supabase/migrations/2026-10-19_storefront.sql): same gates (open,
// retail/hybrid, commerce on), same visible-listing rule and the same field allow-list.
import { isCommerceEnabled, listListings, listStores } from '../server/commerce.js';
import { listPromotions } from '../server/promotions.js';
import { normalizeStore, type DataSource, type ListingPage, type ListingQuery, type PublicListing, type PublicPromotion, type PublicStore } from '../storefront/src/data.js';

/** 003 unit keys ("base" / unit global ids) as the cloud reads them: only a non-empty array of strings restricts. */
function orderableKeys(v: unknown): string[] | null {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

type LocalListing = PublicListing & { barcode: string | null; sort_order: number };

export class LocalDbSource implements DataSource {
  constructor(private db: any, private tenantId: number,
    /** Is `token` a valid owner preview token for the store with this global id? */
    private previewOk: (storeGlobalId: string, token: string) => boolean = () => false) {}

  private openStore(address: string, preview?: string | null) {
    const store = listStores(this.tenantId).find((s: any) => s.slug && s.slug === address.toLowerCase());
    if (!store || !isCommerceEnabled(this.tenantId)) return null;
    const previewing = !!preview && this.previewOk(store.global_id, preview);
    if (!previewing && (store.status !== 'active' || store.mode === 'wholesale')) return null;
    return { ...store, previewing };
  }

  private visible(store: any): LocalListing[] {
    const out: LocalListing[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = listListings(this.tenantId, store.id, { published: '1', limit: 500, offset });
      for (const v of page.rows as any[]) {
        // Same rule as the cloud's visible-listing query: the store gate (open / preview) is checked separately.
        if (!v.visible && v.unavailable_reason !== 'store_not_active') continue;
        if (store.settings.hide_out_of_stock === 1 && v.stock_state === 'out_of_stock') continue;
        out.push({
          listing_id: v.global_id, title: v.display_title, description: v.description, images: v.images || [],
          category: v.category, price: Number(v.price) || 0, price_lbp: v.price_lbp ?? null, unit: v.unit || 'pcs',
          units: (v.units || []).map((u: any) => ({ unit_id: String(u.key ?? u.id), name: u.name, factor: u.factor, price: u.price, price_lbp: u.price_lbp ?? null })),
          stock_state: v.stock_state, stock: store.settings.show_exact_stock === 1 ? (v.product?.stock ?? null) : null,
          min_quantity: v.min_quantity ?? null, barcode: v.product?.barcode ?? null, sort_order: v.sort_order ?? 0,
          base_orderable: v.base_orderable ?? (() => { const k = orderableKeys(v.orderable_unit_keys); return !k || k.includes('base'); })(),
        });
      }
      if (offset + 500 >= page.total) break;
    }
    return out;
  }

  private strip(l: LocalListing): PublicListing {
    const { barcode: _b, sort_order: _s, ...pub } = l;
    return pub;
  }

  async getStore(address: string, preview?: string | null): Promise<PublicStore | null> {
    const s = this.openStore(address, preview);
    if (!s) return null;
    const order: string[] = Array.isArray(s.settings.category_order) ? s.settings.category_order : [];
    const counts = new Map<string, number>();
    for (const l of this.visible(s)) if (l.category) counts.set(l.category, (counts.get(l.category) || 0) + 1);
    const categories = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => {
      const pa = order.indexOf(a.name), pb = order.indexOf(b.name);
      if (pa !== pb) return (pa < 0 ? Infinity : pa) - (pb < 0 ? Infinity : pb);
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    const cur = this.db.prepare("SELECT code, symbol, rate FROM currencies WHERE tenant_id = ? AND deleted_at IS NULL AND upper(code) <> 'USD' ORDER BY id LIMIT 1").get(this.tenantId) as any;
    return {
      slug: s.slug, name: s.name, description: s.description, mode: s.mode, logo_path: s.logo_path, cover_path: s.cover_path,
      primary_color: s.primary_color, contact_phone: s.contact_phone, contact_whatsapp: s.contact_whatsapp, contact_email: s.contact_email,
      address: s.address, default_language: s.default_language,
      show_local_price: s.settings.show_local_price === 1, hide_out_of_stock: s.settings.hide_out_of_stock === 1, show_exact_stock: s.settings.show_exact_stock === 1,
      local_currency_code: cur?.code ?? null, local_currency_symbol: cur?.symbol ?? null, local_rate: cur ? Number(cur.rate) : null,
      categories, is_preview: s.previewing,
      // 003 ordering settings, with the same defaults and clean-up as the cloud (store_public_get).
      ...(({ ordering_mode, pickup_enabled, pickup_note, delivery_enabled, delivery_note, min_order_usd }) =>
        ({ ordering_mode, pickup_enabled, pickup_note, delivery_enabled, delivery_note, min_order_usd }))(normalizeStore({
        slug: s.slug, ordering_mode: s.settings.ordering_mode,
        pickup_enabled: s.settings.pickup_enabled === undefined ? true : [1, '1', true].includes(s.settings.pickup_enabled),
        pickup_note: String(s.settings.pickup_note ?? '').trim().slice(0, 200),
        delivery_enabled: [1, '1', true].includes(s.settings.delivery_enabled),
        delivery_note: String(s.settings.delivery_note ?? '').trim().slice(0, 200),
        min_order_usd: typeof s.settings.min_order_usd === 'number' ? s.settings.min_order_usd : null,
      })),
    };
  }

  async listListings(address: string, q: ListingQuery, preview?: string | null): Promise<ListingPage> {
    const s = this.openStore(address, preview);
    if (!s) return { rows: [], total: 0 };
    const search = (q.search || '').trim().toLowerCase().slice(0, 60);
    const rows = this.visible(s)
      .filter((l) => !q.category || l.category === q.category)
      .filter((l) => !search || l.title.toLowerCase().includes(search) || (l.barcode || '').toLowerCase().includes(search))
      .sort((a, b) => a.sort_order - b.sort_order || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    return { rows: rows.slice(q.offset, q.offset + q.limit).map((l) => this.strip(l)), total: rows.length };
  }

  async getListing(address: string, listingId: string, preview?: string | null): Promise<PublicListing | null> {
    const s = this.openStore(address, preview);
    if (!s) return null;
    const l = this.visible(s).find((x) => x.listing_id === listingId);
    return l ? this.strip(l) : null;
  }

  /** Same choice as the cloud's _promo_for: the most generous running promotion of the unit. */
  async promotions(address: string, preview?: string | null): Promise<PublicPromotion[]> {
    const s = this.openStore(address, preview);
    if (!s) return [];
    const now = new Date().toISOString();
    const running = (listPromotions(this.tenantId) as any[]).filter((p) => p.active && ['all', 'store'].includes(p.channel) && (!p.starts_at || p.starts_at <= now) && (!p.ends_at || p.ends_at > now));
    const products = new Map((this.db.prepare('SELECT global_id, product_id FROM store_listings WHERE tenant_id = ? AND store_id = ? AND deleted_at IS NULL').all(this.tenantId, s.id) as any[]).map((l) => [l.global_id, l.product_id]));
    return this.visible(s).flatMap((l) => {
      const mine = running.filter((p) => p.product_id === products.get(l.listing_id));
      return [{ key: 'base', name: l.unit }, ...l.units.map((u) => ({ key: u.unit_id, name: u.name }))].flatMap((u) => {
        const best = mine.filter((p) => p.unit_scope === 'any' || (p.unit_scope === 'base' && u.key === 'base') || (p.unit_scope === 'unit' && u.key !== 'base' && p.unit_name === u.name))
          .sort((a, b) => b.free_qty / b.buy_qty - a.free_qty / a.buy_qty || a.buy_qty - b.buy_qty)[0];
        return best ? [{ listing_id: l.listing_id, unit: u.key, buy_qty: best.buy_qty, free_qty: best.free_qty }] : [];
      });
    });
  }
}

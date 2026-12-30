import React, { useState, useEffect, useRef, useCallback, useMemo, useDeferredValue } from 'react';
import Fuse from 'fuse.js';
import type { OrderSaleDraft } from '../lib/ordersApi';
import { Product, CartItem, Stakeholder, Transaction, Payment, Discount, Tenant, cartLineKey } from '../types';
import { useTheme } from './useTheme';
import { getTerminalId } from '../lib/terminal';
import { useI18n } from '../intl/index';
import { useOrderNotifications } from './useOrderNotifications';
import { useToast } from '../components/ui/ToastProvider';
import { useConfirm } from '../components/ui/ConfirmDialog';
import {
  PriceLevel,
  normalizeLevel,
  saleLineUnitPrice,
  saleLineUnitPriceLbp,
  uomUnitPrice,
  uomUnitPriceLbp,
  groupBundleLines,
} from '../lib/pricing';
import { bundleAvailability } from '../lib/bundles';
import { dealFor, giftsFor, giftsToReturn } from '../lib/promotions';
import { useSettings } from '../lib/useSettings';
import { translateServerError } from '../lib/serverErrors';
import { formatDateTime, partyDisplayName, discountLabel } from '../lib/format';
import { orderLocal, formatLocal, effectiveLocalCurrency } from '../lib/orderTotals';
import { findExactBarcodeMatches } from '../lib/productSearch';
import { beep, installBeepUnlock, setBeepEnabled } from '../lib/beep';
import { createCoalescedRefresh, applyStockPatch, type StockPatch } from '../lib/posRefresh';

export const CURRENCIES = [
  { code: 'USD', symbol: '$', rate: 1 },
  { code: 'EUR', symbol: '€', rate: 0.92 },
  { code: 'LBP', symbol: 'LL', rate: 89500 },
];

// One open sale in the POS. The active sale's authoritative data is the live state in usePos.
export interface SaleTab {
  id: string;
  number: number;
  orderGlobalId?: string;
  orderNumber?: string;
  cart: CartItem[];
  stakeholderId: number;
  globalDiscount: Discount;
  payments: any[];
  priceLevel: PriceLevel;
  priceLevelManual: boolean;
  createdAt: number;
}

const EMPTY_CUSTOMER_FORM = { name: '', phone: '', email: '', address: '' };

// Set once the POS has asked for an update check in this app run (the POS unmounts on every lock).
let posUpdateCheckDone = false;

export function usePos(tenant: any, setTenant: any, currentUser: any, setCurrentUser: any, users: any, setUsers: any, handleLogout?: any) {
  // Read terminal identity from URL (?terminalId=POS+1) injected by Electron on launch
  const terminalId = getTerminalId();
  const { t: t18n, lang, dir, setLang } = useI18n();
  const toast = useToast();
  useOrderNotifications();
  const confirm = useConfirm();

  // Interpolating translate helper: t('key', 'English fallback {var}', { var: 5 })
  const t = useCallback((key: string, fallback?: string, vars?: Record<string, any>) => {
    let s = t18n(key, fallback);
    if (vars) {
      for (const k of Object.keys(vars)) {
        s = s.replace(new RegExp(`\\{${k}\\}`, 'g'), String(vars[k]));
      }
    }
    return s;
  }, [t18n]);

  const [products, setProducts] = useState<Product[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [stakeholders, setStakeholders] = useState<Stakeholder[]>([]);
  const [selectedStakeholder, setSelectedStakeholder] = useState<number>(1); // Default to Walk-in
  // Stakeholder ids are per-database: the Walk-in Customer is not always id 1, so find it by name.
  const walkInId: number = (stakeholders.find((s: any) => s.name === 'Walk-in Customer') as any)?.id ?? 1;
  // Selected party is the walk-in (or an id this tenant doesn't have, which the server maps to walk-in).
  const isWalkIn = selectedStakeholder === walkInId || !stakeholders.some((s: any) => s.id === selectedStakeholder);
  // Once the list is loaded, move the default selection (1) onto this tenant's real walk-in row.
  useEffect(() => {
    if (stakeholders.length > 0 && selectedStakeholder === 1 && walkInId !== 1 && !stakeholders.some((s: any) => s.id === 1)) {
      setSelectedStakeholder(walkInId);
    }
  }, [stakeholders, selectedStakeholder, walkInId]);
  const [barcodeInput, setBarcodeInput] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  // Currencies configured by this tenant in Settings (with symbol/rate/is_default). Starts as the
  // built-in fallback and is replaced once /api/currencies loads. Rates stay relative to USD (the
  // internal accounting base), so all the totalUSD math below is unchanged.
  const [currencies, setCurrencies] = useState<any[]>(CURRENCIES);
  const currencyInitRef = useRef(false);
  const [selectedCurrency, setSelectedCurrency] = useState(CURRENCIES[2]); // Default to LBP
  const [showCheckout, setShowCheckout] = useState(false);
  const [payments, setPayments] = useState<any[]>([]);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'card' | 'credit' | 'store_credit'>('cash');
  // Credit/store-credit only make sense for a real customer: whenever the selection is Walk-in (including
  // after a checkout resets to Walk-in, or switching to a Walk-in sale tab) fall back to cash.
  useEffect(() => {
    if (isWalkIn && (paymentMethod === 'credit' || paymentMethod === 'store_credit')) setPaymentMethod('cash');
  }, [isWalkIn, paymentMethod]);
  const [paymentCurrencyState, setPaymentCurrency] = useState(CURRENCIES[0]);
  // Refund method for the POS refund modal: 'cash' pays back in cash; 'credit' keeps the amount on
  // the customer's account (payments: [] submitted, matching store_credit/credit semantics
  // server-side — never available for the tenant's Walk-in customer).
  const [refundMethod, setRefundMethod] = useState<'cash' | 'credit'>('cash');
  const [showAddCustomerModal, setShowAddCustomerModal] = useState(false);
  const [newCustomerForm, setNewCustomerForm] = useState(EMPTY_CUSTOMER_FORM);
  const [editingCustomerId, setEditingCustomerId] = useState<number | null>(null);
  const [isPriceChecker, setIsPriceChecker] = useState(false);
  const [isDarkMode, setIsDarkMode] = useTheme();
  const [globalDiscount, setGlobalDiscount] = useState<Discount>({ type: 'percentage', value: 0 });
  const [showReceiptDialog, setShowReceiptDialog] = useState(true);
  const [lastTransaction, setLastTransaction] = useState<any>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [suggestions, setSuggestions] = useState<Product[]>([]);
  // Last line added/incremented by addToCart; the nonce makes repeat scans of the same line re-trigger.
  const [lastAdded, setLastAdded] = useState<{ key: string; nonce: number } | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 12;
  const [customerSearchTerm, setCustomerSearchTerm] = useState('');
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const [showDailyHistory, setShowDailyHistory] = useState(false);
  const [dailyTransactions, setDailyTransactions] = useState<any[]>([]);
  const [historyDate, setHistoryDate] = useState(new Date().toISOString().split('T')[0]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [selectedHistoryTransaction, setSelectedHistoryTransaction] = useState<any>(null);
  const [showRefundModal, setShowRefundModal] = useState(false);
  const [refundQuantities, setRefundQuantities] = useState<Record<number, number>>({});
  const [showDebtModal, setShowDebtModal] = useState(false);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [updateVersion, setUpdateVersion] = useState('');
  const [updateStatus, setUpdateStatus] = useState<'idle'|'checking'|'available'|'downloading'|'downloaded'|'error'>('idle');
  const [updateProgress, setUpdateProgress] = useState(0);
  const [isUpdating, setIsUpdating] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);

  // Tenant Settings (full map, incl. default_price_level / allow_price_override / enforce_min_price /
  // enforce_credit_limit) — used to mirror the server's pricing + guardrail decisions client-side.
  const [settings, setSettings] = useState<Record<string, string>>({});
  const allowPriceOverride = settings.allow_price_override === '1';
  const enforceMinPrice = settings.enforce_min_price === '1';
  // enable_price_levels: '1' (or missing) = on, '0' = off — hides the level selector/tier badges
  // and forces every sale to retail pricing (see CartPanel/PosHeader/ProductGrid).
  const { priceLevelsEnabled, allowBelowCost, allowNegativeStock, hideOutOfStock } = useSettings();

  // Price level (Retail / Wholesale / Super wholesale) for the CURRENT sale. Defaults from the
  // selected customer's own price_level, else the tenant's configured default, but the cashier can
  // change it per sale via the header selector.
  const [priceLevel, setPriceLevelState] = useState<PriceLevel>('retail');
  const priceLevelManualRef = useRef(false);
  const setPriceLevel = useCallback((level: PriceLevel) => {
    priceLevelManualRef.current = true;
    setPriceLevelState(level);
  }, []);

  const barcodeRef = useRef<HTMLInputElement>(null);
  const customerDropdownRef = useRef<HTMLDivElement>(null);

  // --- Multiple open sales (sale tabs) ------------------------------------------------------------
  // The ACTIVE sale always lives in the regular live state above (cart, selectedStakeholder, ...) so
  // the rest of the POS is unaware of tabs. saleTabs holds the parked sales; its entry for the active
  // tab may be stale — the live state is authoritative for it (see snapshotActive / saleTabsView).
  const makeEmptyTab = (number: number, priceLevelDefault: PriceLevel): SaleTab => ({
    id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    number,
    cart: [],
    stakeholderId: walkInId,
    globalDiscount: { type: 'percentage', value: 0 },
    payments: [],
    priceLevel: priceLevelDefault,
    priceLevelManual: false,
    createdAt: Date.now(),
  });
  const initialTabRef = useRef<SaleTab | null>(null);
  if (!initialTabRef.current) initialTabRef.current = makeEmptyTab(1, 'retail');
  const [saleTabs, setSaleTabs] = useState<SaleTab[]>(() => [initialTabRef.current!]);
  const [activeTabId, setActiveTabId] = useState<string>(initialTabRef.current.id);
  const saleTabsRef = useRef<SaleTab[]>(saleTabs);
  const activeTabIdRef = useRef<string>(activeTabId);
  const [saleTabsHydrated, setSaleTabsHydrated] = useState(false);
  // Set just before setSelectedStakeholder while loading a tab so the stakeholder->price-level
  // defaulting effect applies the restored level instead of re-defaulting it.
  const restoringTabRef = useRef<{ priceLevel: PriceLevel; manual: boolean } | null>(null);
  // Set alongside it: the customer change comes from loading a tab, not from the cashier picking one.
  const skipLoyaltyRef = useRef(false);
  // Tab whose checkout just succeeded; it is closed once the success screen is dismissed.
  const finishedTabIdRef = useRef<string | null>(null);
  // Latest live sale values, for snapshotting from callbacks that may hold stale closures.
  const liveSaleRef = useRef<any>(null);
  liveSaleRef.current = { cart, selectedStakeholder, globalDiscount, payments, priceLevel };

  const commitTabs = (tabs: SaleTab[], activeId: string) => {
    saleTabsRef.current = tabs;
    activeTabIdRef.current = activeId;
    setSaleTabs(tabs);
    setActiveTabId(activeId);
  };

  const snapshotActive = (): SaleTab => {
    const live = liveSaleRef.current;
    const base = saleTabsRef.current.find(x => x.id === activeTabIdRef.current) || saleTabsRef.current[0];
    return {
      ...base,
      cart: live.cart,
      stakeholderId: live.selectedStakeholder,
      globalDiscount: live.globalDiscount,
      payments: live.payments,
      priceLevel: live.priceLevel,
      priceLevelManual: priceLevelManualRef.current,
    };
  };

  // Level a fresh walk-in sale starts at (mirrors the stakeholder->price-level effect).
  const defaultLevelForWalkIn = (): PriceLevel => {
    if (!priceLevelsEnabled) return 'retail';
    const walkIn = stakeholders.find((x: any) => x.id === walkInId) as any;
    return normalizeLevel(walkIn?.price_level || settings.default_price_level);
  };

  // Load a sale into the live state (and clear transient per-sale UI).
  const loadSale = (s: Pick<SaleTab, 'cart' | 'stakeholderId' | 'globalDiscount' | 'payments' | 'priceLevel' | 'priceLevelManual'>) => {
    setCart(s.cart);
    setGlobalDiscount(s.globalDiscount);
    setPayments(s.payments);
    if (s.stakeholderId !== liveSaleRef.current.selectedStakeholder) {
      // The defaulting effect will run for this change; hand it the level to restore.
      restoringTabRef.current = { priceLevel: s.priceLevel, manual: s.priceLevelManual };
      skipLoyaltyRef.current = true; // keep the tab's own discount (see the loyalty effect)
      setSelectedStakeholder(s.stakeholderId);
    } else {
      // Same customer id => the effect won't run, so apply the level directly.
      restoringTabRef.current = null;
      priceLevelManualRef.current = s.priceLevelManual;
      setPriceLevelState(s.priceLevel);
    }
    setBarcodeInput('');
    setSuggestions([]);
    setLastTransaction(null);
    setShowCheckout(false);
    setTimeout(() => barcodeRef.current?.focus(), 0);
  };

  // Drop a finished (already empty) tab that isn't the one being switched to, if any.
  const withoutFinished = (tabs: SaleTab[], keepId: string) => {
    const fin = finishedTabIdRef.current;
    if (fin && fin !== keepId && tabs.length > 1) {
      finishedTabIdRef.current = null;
      return tabs.filter(x => x.id !== fin);
    }
    return tabs;
  };

  const newSaleTab = () => {
    const tabs = saleTabsRef.current.map(x => (x.id === activeTabIdRef.current ? snapshotActive() : x));
    const fresh = makeEmptyTab(Math.max(...tabs.map(x => x.number)) + 1, defaultLevelForWalkIn());
    commitTabs(withoutFinished([...tabs, fresh], fresh.id), fresh.id);
    loadSale(fresh);
  };

  const switchSaleTab = (id: string) => {
    if (id === activeTabIdRef.current) return;
    const target = saleTabsRef.current.find(x => x.id === id);
    if (!target) return;
    const tabs = saleTabsRef.current.map(x => (x.id === activeTabIdRef.current ? snapshotActive() : x));
    commitTabs(withoutFinished(tabs, id), id);
    loadSale(target);
  };

  const newSaleTabFromOrder = (draft: OrderSaleDraft) => {
    const existing = saleTabsRef.current.find(tab => tab.orderGlobalId === draft.order_global_id);
    if (existing) {
      switchSaleTab(existing.id);
      return;
    }
    const skipped = draft.skipped.map(line => `${line.line_no}: ${line.product_name}`);
    const orderCart: CartItem[] = [];
    draft.lines.forEach(line => {
      const product = products.find(product => product.id === line.product_id);
      if (!product) {
        skipped.push(t('orders_missing_product', undefined, { id: line.product_id }));
        return;
      }
      const unit = (product.units || []).find(unit => unit.id === line.uom_id);
      // Without a local factor, a missing non-base unit cannot be converted safely.
      if (line.uom_id != null && !unit) {
        skipped.push(product.name);
        return;
      }
      orderCart.push({
        ...product,
        line_key: cartLineKey(product.id, unit ? unit.id : null),
        order_promo: line.promo,
        uom_id: unit ? unit.id : null,
        uom_name: unit ? unit.name : null,
        uom_factor: unit ? unit.factor : null,
        quantity: line.quantity,
        unit_price: line.unit_price,
      });
    });
    const tabs = saleTabsRef.current.map(tab => (
      tab.id === activeTabIdRef.current ? snapshotActive() : tab
    ));
    const fresh: SaleTab = {
      ...makeEmptyTab(Math.max(...tabs.map(tab => tab.number)) + 1, defaultLevelForWalkIn()),
      orderGlobalId: draft.order_global_id,
      orderNumber: draft.number,
      stakeholderId: draft.stakeholder_id,
      cart: orderCart,
    };
    commitTabs(withoutFinished([...tabs, fresh], fresh.id), fresh.id);
    loadSale(fresh);
    if (skipped.length) {
      toast.info(t('orders_skipped_lines', undefined, { lines: skipped.join(', ') }), { duration: 10000 });
    }
    if (draft.converted.length) {
      toast.info(t('orders_converted_lines', undefined, {
        lines: draft.converted.map(line => line.line_no).join(', '),
      }), { duration: 10000 });
    }
  };

  // Remove a tab (no confirmation) and land on its neighbour if it was the active one.
  const removeTab = (id: string) => {
    const tabs = saleTabsRef.current.map(x => (x.id === activeTabIdRef.current ? snapshotActive() : x));
    if (tabs.length <= 1) {
      // Never zero tabs: closing the last one just clears it.
      const cleared: SaleTab = {
        ...tabs[0], orderGlobalId: undefined, orderNumber: undefined,
        cart: [], stakeholderId: walkInId, globalDiscount: { type: 'percentage', value: 0 },
        payments: [], priceLevel: defaultLevelForWalkIn(), priceLevelManual: false,
      };
      commitTabs([cleared], cleared.id);
      loadSale(cleared);
      return;
    }
    const idx = tabs.findIndex(x => x.id === id);
    const rest = tabs.filter(x => x.id !== id);
    if (id !== activeTabIdRef.current) {
      commitTabs(rest, activeTabIdRef.current);
      return;
    }
    const next = rest[Math.min(Math.max(idx - 1, 0), rest.length - 1)];
    commitTabs(rest, next.id);
    loadSale(next);
  };

  const closeSaleTab = async (id: string) => {
    const tab = saleTabsRef.current.find(x => x.id === id);
    if (!tab) return;
    const count = id === activeTabIdRef.current ? liveSaleRef.current.cart.length : tab.cart.length;
    if (count > 0) {
      const ok = await confirm({
        title: t('pos_tab_discard_title', 'Discard this sale?'),
        description: t('pos_tab_discard_desc', 'Its {n} items will be removed.', { n: count }),
        confirmLabel: t('pos_tab_discard', 'Discard'),
        variant: 'danger',
      });
      if (!ok) return;
    }
    if (finishedTabIdRef.current === id) finishedTabIdRef.current = null;
    removeTab(id);
  };

  // "Void order": throw away the whole current sale (lines, discount, payments, customer) after a
  // confirmation, keeping its tab open and empty for the next sale. Nothing was recorded yet, so
  // there is nothing to reverse on the server.
  const voidSale = async () => {
    const live = liveSaleRef.current;
    if (!live.cart.length) return;
    const ok = await confirm({
      title: t('pos_void_title', 'Void this order?'),
      description: t('pos_void_desc', 'All {n} items, the discount and the selected customer will be cleared.', { n: live.cart.length }),
      confirmLabel: t('pos_void_confirm', 'Void order'),
      variant: 'danger',
    });
    if (!ok) return;
    const id = activeTabIdRef.current;
    const cleared: SaleTab = {
      ...snapshotActive(), orderGlobalId: undefined, orderNumber: undefined,
      cart: [], stakeholderId: walkInId, globalDiscount: { type: 'percentage', value: 0 },
      payments: [], priceLevel: defaultLevelForWalkIn(), priceLevelManual: false,
    };
    commitTabs(saleTabsRef.current.map(x => (x.id === id ? cleared : x)), id);
    loadSale(cleared);
  };

  // Called when the post-checkout screen is dismissed: closes the just-finished (empty) tab without
  // confirmation and lands on its neighbour. Idempotent; a lone tab simply stays as the fresh sale.
  const finishSaleTab = () => {
    const id = finishedTabIdRef.current;
    if (!id) return;
    finishedTabIdRef.current = null;
    if (saleTabsRef.current.length > 1 && saleTabsRef.current.some(x => x.id === id)) removeTab(id);
  };

  // Keyboard handlers / handleCheckout hold older closures; route them through the latest functions.
  const tabActionsRef = useRef({ newSaleTab, switchSaleTab, finishSaleTab });
  tabActionsRef.current = { newSaleTab, switchSaleTab, finishSaleTab };

  // Tabs as shown in the UI: the active one reflects the live sale.
  const saleTabsView = useMemo(() => saleTabs.map(x => {
    const isActive = x.id === activeTabId;
    const lines = isActive ? cart : x.cart;
    const sid = isActive ? selectedStakeholder : x.stakeholderId;
    const s = sid !== 1 ? (stakeholders.find((y: any) => y.id === sid) as any) : null;
    return {
      ...x,
      number: x.orderNumber ?? x.number,
      cart: lines,
      stakeholderId: sid,
      lineCount: lines.length,
      customerName: s ? partyDisplayName(s.name, t) : '',
    };
  }), [saleTabs, activeTabId, cart, selectedStakeholder, stakeholders, t]);

  // Persist parked sales so a reload/crash doesn't lose them.
  const tabsStorageKey = tenant?.tenantId != null ? `omnipos.saleTabs.${tenant.tenantId}.${terminalId}` : null;
  useEffect(() => {
    if (!tabsStorageKey || saleTabsHydrated) return;
    try {
      const raw = localStorage.getItem(tabsStorageKey);
      const data = raw ? JSON.parse(raw) : null;
      const valid = data && Array.isArray(data.tabs) && data.tabs.length > 0 && data.tabs.every((x: any) =>
        x && typeof x.id === 'string' && typeof x.number === 'number' && Array.isArray(x.cart)
        && typeof x.stakeholderId === 'number' && Array.isArray(x.payments) && x.globalDiscount
        && typeof x.globalDiscount.value === 'number');
      const active = valid ? data.tabs.find((x: any) => x.id === data.activeTabId) : null;
      if (valid && active) {
        const tabs: SaleTab[] = data.tabs.map((x: any) => ({ ...x, priceLevel: normalizeLevel(x.priceLevel), priceLevelManual: !!x.priceLevelManual }));
        const act = tabs.find(x => x.id === active.id)!;
        commitTabs(tabs, act.id);
        loadSale(act);
      }
    } catch { /* ignore corrupt or unavailable storage */ }
    setSaleTabsHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabsStorageKey]);
  useEffect(() => {
    if (!tabsStorageKey || !saleTabsHydrated) return;
    try {
      const tabs = saleTabs.map(x => (x.id === activeTabId
        ? { ...x, cart, stakeholderId: selectedStakeholder, globalDiscount, payments, priceLevel, priceLevelManual: priceLevelManualRef.current }
        : x));
      localStorage.setItem(tabsStorageKey, JSON.stringify({ activeTabId, tabs }));
    } catch { /* storage unavailable */ }
  }, [tabsStorageKey, saleTabsHydrated, saleTabs, activeTabId, cart, selectedStakeholder, globalDiscount, payments, priceLevel]);

  // Post-sale refreshes. A sale used to reload products, stakeholders and users twice on the selling
  // register (its own fetchData plus the WS events it broadcasts). These shared, coalesced refreshes
  // collapse the local and WS triggers into one request each.
  // Stock deltas received while a full product load is in flight; re-applied on top of its result,
  // which may have been read before those changes were committed.
  const lateStockRef = useRef<Map<number, StockPatch> | null>(null);
  const productsRefresh = useMemo(() => createCoalescedRefresh(async () => {
    lateStockRef.current = new Map();
    try {
      const res = await fetch('/api/products');
      if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
      const list = await res.json();
      if (!Array.isArray(list)) return;
      const late = lateStockRef.current;
      setProducts(late && late.size ? applyStockPatch(list, [...late.values()]) : list);
    } finally {
      lateStockRef.current = null;
    }
  }), []);
  const stakeholdersRefresh = useMemo(() => createCoalescedRefresh(async () => {
    const res = await fetch('/api/stakeholders');
    if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
    const list = await res.json();
    if (Array.isArray(list)) setStakeholders(list);
  }), []);
  useEffect(() => () => { productsRefresh.cancel(); stakeholdersRefresh.cancel(); }, [productsRefresh, stakeholdersRefresh]);
  // After a local stock-changing write: the server's PRODUCTS_UPDATED event carries the new stock, so
  // only reload the catalog when that event can't arrive (socket down).
  const refreshProductsUnlessLive = useCallback(() => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) productsRefresh.schedule();
  }, [productsRefresh]);

  useEffect(() => {
    if (!tenant) return;

    // Real-time Sync via WebSocket
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${window.location.host}`);
    socketRef.current = socket;

    socket.onopen = () => {
      socket.send(JSON.stringify({
        type: 'IDENTIFY',
        tenantId: tenant.tenantId,
        terminalId,
        isMonitor: false
      }));
    };

    socket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        console.log('Sync Event:', data.type);

        switch (data.type) {
          case 'ORDERS_UPDATED':
            window.dispatchEvent(new CustomEvent('pos-sync', { detail: data }));
            break;
          case 'PRODUCTS_UPDATED':
            if (Array.isArray(data.stock)) {
              // Stock/cost change (sale, refund, purchase, deleted invoice, stock correction): patch in place.
              const patches = data.stock as StockPatch[];
              const late = lateStockRef.current;
              if (late) for (const p of patches) late.set(Number(p.id), p);
              setProducts(prev => applyStockPatch(prev, patches));
            } else {
              productsRefresh.schedule();
            }
            break;
          case 'TRANSACTIONS_UPDATED':
            // Every sale/refund/edit changes a customer's derived balance — refresh them too, or the
            // cart's "previous balance" and the store-credit amount go stale.
            stakeholdersRefresh.schedule();
            break;
          case 'STAKEHOLDERS_UPDATED':
            stakeholdersRefresh.schedule();
            break;
          case 'SETTINGS_UPDATED':
            fetchSettings();
            fetchCurrencies();
            break;
          case 'UPDATE_AVAILABLE':
            setUpdateVersion(data.version);
            setShowUpdateModal(true);
            break;
        }
      } catch (err) {
        console.error('WS Error:', err);
      }
    };

    socket.onclose = () => {
      console.log('Sync Disconnected. Retrying in 5s...');
    };

    return () => socket.close();
  }, [tenant]);

  useEffect(() => {
    if (!tenant) return;

    // Check for scheduled updates
    const checkScheduledUpdate = () => {
      if (tenant.scheduled_update_at) {
        const scheduledTime = new Date(tenant.scheduled_update_at).getTime();
        const now = new Date().getTime();
        if (now >= scheduledTime) {
          handleInstallUpdate();
        }
      }
    };

    const interval = setInterval(checkScheduledUpdate, 60000); // Check every minute
    checkScheduledUpdate(); // Check immediately

    return () => clearInterval(interval);
  }, [tenant]);

  const handleInstallUpdate = () => {
    // Tell the main process to install. If the installer is not downloaded yet (the popup opens as
    // soon as an update is available), the main process downloads it first, then quits and installs;
    // progress arrives through onUpdateStatus.
    if (window.electronAPI?.installUpdate) {
      setIsUpdating(true);
      if (updateStatus !== 'downloaded') { setUpdateProgress(0); setUpdateStatus('downloading'); }
      window.electronAPI.installUpdate();
    } else {
      // Browser fallback: call old API route
      fetch('/api/tenant/install-update', { method: 'POST' }).then(() => window.location.reload());
    }
  };

  const handleCheckForUpdates = async () => {
    if (window.electronAPI?.checkForUpdates) {
      setUpdateStatus('checking');
      await window.electronAPI.checkForUpdates();
    }
  };

  const handleDownloadUpdate = async () => {
    if (window.electronAPI?.downloadUpdate) {
      setUpdateStatus('downloading');
      await window.electronAPI.downloadUpdate();
    }
  };

  const [scheduleForm, setScheduleForm] = useState({ date: new Date().toISOString().split('T')[0], time: '02:00' });

  const handleScheduleUpdate = async () => {
    const scheduledAt = `${scheduleForm.date}T${scheduleForm.time}:00`;
    try {
      const res = await fetch('/api/tenant/schedule-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduled_at: scheduledAt })
      });
      if (res.ok) {
        setShowUpdateModal(false);
      }
    } catch (err) {
      console.error('Scheduling failed:', err);
    }
  };

  // Listen to real electron-updater events forwarded from main process via IPC
  useEffect(() => {
    if (!window.electronAPI?.onUpdateStatus) return;
    const cleanup = window.electronAPI.onUpdateStatus((data: any) => {
      switch (data.event) {
        case 'checking':
          setUpdateStatus('checking');
          break;
        case 'available':
          setUpdateStatus('available');
          setUpdateVersion(data.version || '');
          setShowUpdateModal(true);
          break;
        case 'not-available':
        case 'none-published':
          setUpdateStatus('idle');
          break;
        case 'progress':
          setUpdateStatus('downloading');
          setUpdateProgress(data.percent || 0);
          break;
        case 'downloaded':
          setUpdateStatus('downloaded');
          setUpdateVersion(data.version || '');
          setShowUpdateModal(true);
          break;
        case 'error':
          setUpdateStatus('error');
          console.error('Updater error:', data.message);
          // An install that was waiting on the download failed: leave the "installing" state so the
          // popup is usable again instead of spinning forever.
          setIsUpdating(prev => {
            if (prev) toast.error(t('pos_update_failed', 'The update could not be downloaded. Check the internet connection and try again.'));
            return false;
          });
          break;
      }
    });
    // The launch-time check (10 s after start) normally runs while the lock screen is still up, before this
    // listener exists, so its result was lost and the update offer never showed. Check again once per app
    // run now that the POS is open (unpackaged builds skip the check in the main process).
    if (!posUpdateCheckDone && window.electronAPI.checkForUpdates) {
      posUpdateCheckDone = true;
      window.electronAPI.checkForUpdates().catch(() => {});
    }
    return cleanup;
  }, []);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (customerDropdownRef.current && !customerDropdownRef.current.contains(event.target as Node)) {
        setShowCustomerDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const fetchSettings = useCallback(() => {
    fetch('/api/settings')
      .then(res => {
        if (!res.ok) return null;
        const contentType = res.headers.get("content-type");
        if (!contentType || !contentType.includes("application/json")) return null;
        return res.json();
      })
      .then(settingsMap => {
        if (!settingsMap) return;
        setSettings(settingsMap);
        if (settingsMap.language) setLang(settingsMap.language as any);
        setShowReceiptDialog(settingsMap.show_receipt_dialog !== '0');
        // Missing key = on.
        setBeepEnabled(settingsMap.pos_scan_beep !== '0');
      })
      .catch(err => console.error('Settings fetch error:', err));
  }, [setLang]);

  // Scan beeps: unlock the shared AudioContext on the first click / key press on the POS.
  useEffect(() => { installBeepUnlock(); }, []);

  // Load this tenant's configured currencies and, on first load, default the display + payment
  // currency to the one marked default in Settings (e.g. LBP). Falls back to USD, then the first
  // entry, if none is flagged. Subsequent refetches (Settings changes) refresh the list/rates but
  // don't yank the currency out from under an in-progress sale.
  const fetchCurrencies = useCallback(() => {
    fetch('/api/currencies')
      .then(res => (res.ok ? res.json() : null))
      .then((rows: any[] | null) => {
        if (!rows || rows.length === 0) return;
        const list = rows.map(c => ({ code: c.code, symbol: c.symbol, rate: c.rate, is_default: c.is_default }));
        setCurrencies(list);
        if (!currencyInitRef.current) {
          currencyInitRef.current = true;
          const def = list.find(c => c.is_default) || list.find(c => c.code === 'USD') || list[0];
          if (def) {
            setSelectedCurrency(def);
            setPaymentCurrency(def);
          }
        }
      })
      .catch(err => {
        // Until this succeeds, selectedCurrency/paymentCurrency stay on the hardcoded USD/LBP
        // placeholder rate — a real sale could go through at that stale guessed rate instead of
        // the tenant's configured one. Retry rather than leaving the terminal stuck on it for
        // the rest of the session over a single transient failure.
        console.error('Currencies fetch error, retrying shortly:', err);
        setTimeout(() => fetchCurrencies(), 5000);
      });
  }, []);



  const fetchDailyHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await fetch(`/api/reports/daily-sales?date=${historyDate}`);
      if (res.ok) {
        const data = await res.json();
        setDailyTransactions(data);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoadingHistory(false);
    }
  }, [historyDate]);

  useEffect(() => {
    if (showDailyHistory) {
      fetchDailyHistory();
    }
  }, [showDailyHistory, fetchDailyHistory]);

  /** Refund quantity of one line. Returning paid items also suggests taking back the free ones they earned. */
  const setRefundQty = (itemId: number, quantity: number) => setRefundQuantities((prev) => {
    const lines: any[] = selectedHistoryTransaction?.refund_lines || [];
    const next = { ...prev, [itemId]: quantity };
    return lines.find((l) => l.item_id === itemId)?.promo_buy ? next : { ...next, ...giftsToReturn(lines, next) };
  });

  const handleRefund = async () => {
    if (!selectedHistoryTransaction) return;

    // One entry per ORIGINAL LINE (a product sold as pieces and as a carton are separate lines).
    // Quantities are in the line's unit; the server converts to pieces from the original line.
    const refundLines: any[] = selectedHistoryTransaction.refund_lines || [];
    const itemsToRefund = refundLines
      .filter((l: any) => refundQuantities[l.item_id] > 0)
      .map((l: any) => ({
        id: l.product_id,
        original_item_id: l.item_id,
        uom_id: l.uom_id ?? undefined,
        quantity: refundQuantities[l.item_id],
        price: l.unit_price,
        discount: { type: l.discount_type, value: l.discount_value },
        unit_refund: l.unit_refund,
      }));

    if (itemsToRefund.length === 0) {
      toast.error(t('pos_select_at_least_one_item', 'Please select at least one item to refund.'));
      return;
    }

    setIsProcessing(true);
    try {
      // The refund amount actually charged back must come from the server's own math (per-unit
      // refund after the ORIGINAL invoice's whole-invoice discount/tax, via chargedFactor) -- the
      // /refundable lines were fetched when the refund dialog opened; refetch right before submitting
      // so the cash payment we send matches exactly what the server will total.
      const refundableRes = await fetch(`/api/transactions/${selectedHistoryTransaction.id}/refundable`);
      if (!refundableRes.ok) {
        const err = await refundableRes.json().catch(() => ({}));
        throw new Error(err.error || t('pos_refund_failed', 'Failed to process refund.'));
      }
      const refundable = await refundableRes.json();
      const unitRefundByItem: Record<number, number> = {};
      for (const line of refundable.lines || []) unitRefundByItem[line.item_id] = line.unit_refund;

      const totalRefund = itemsToRefund.reduce((sum: number, item: any) => {
        const unitRefund = unitRefundByItem[item.original_item_id] ?? item.unit_refund ?? 0;
        return sum + unitRefund * item.quantity;
      }, 0);

      // 'cash' pays the customer back in cash; 'credit' keeps the amount on their account
      // (payments: [] — the refund's balance effect then credits their balance instead).
      const isWalkInRefund = !selectedHistoryTransaction.stakeholder_id
        || stakeholders.find((s: any) => s.id === selectedHistoryTransaction.stakeholder_id)?.name === 'Walk-in Customer';
      const effectiveMethod = isWalkInRefund ? 'cash' : refundMethod;

      const res = await fetch('/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stakeholder_id: selectedHistoryTransaction.stakeholder_id,
          user_id: currentUser?.id || 1,
          type: 'refund',
          terminalId: getTerminalId(),
          original_transaction_id: selectedHistoryTransaction.id,
          items: itemsToRefund.map(({ unit_refund: _u, ...rest }: any) => rest),
          total_amount: totalRefund,
          currency: selectedHistoryTransaction.currency,
          exchange_rate: selectedHistoryTransaction.exchange_rate,
          payments: effectiveMethod === 'credit' ? [] : [{
            amount: totalRefund,
            method: 'cash',
            currency: selectedHistoryTransaction.currency,
            exchange_rate: selectedHistoryTransaction.exchange_rate
          }]
        })
      });

      if (res.ok) {
        setShowRefundModal(false);
        setSelectedHistoryTransaction(null);
        fetchDailyHistory();
        // A refund kept on account changes the customer's balance (store credit) — reload it now so
        // the next sale shows the right "previous balance" and can use the credit.
        stakeholdersRefresh.schedule();
        toast.success(t('pos_refund_success', 'Refund processed successfully.'));
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(translateServerError(err, t) || t('pos_refund_failed', 'Failed to process refund.'));
      }
    } catch (err: any) {
      console.error(err);
      toast.error(translateServerError(err, t) || t('pos_refund_failed', 'Failed to process refund.'));
    } finally {
      setIsProcessing(false);
    }
  };

  const fetchData = useCallback(async () => {
    try {
      const [pRes, sRes, uRes] = await Promise.all([
        fetch('/api/products'),
        fetch('/api/stakeholders'),
        fetch('/api/users')
      ]);

      if (pRes.ok) setProducts(await pRes.json());
      if (sRes.ok) setStakeholders(await sRes.json());
      if (uRes.ok) {
        const userData = await uRes.json();
        setUsers(userData);
      }
    } catch (err) {
      console.error('Fetch data failed:', err);
    }
  }, [currentUser]);

  // Initial load when tenant is available
  useEffect(() => {
    if (tenant) {
      fetchData();
      fetchSettings();
      fetchCurrencies();
    }
  }, [tenant, fetchData, fetchSettings, fetchCurrencies]);

  // Default the price level from the selected customer's own price_level, else the tenant's
  // configured default_price_level, whenever the customer (or those settings) change. The cashier
  // can still override it per sale via setPriceLevel (header selector) — but switching customer
  // resets the "manual" flag so the NEXT customer change re-defaults again.
  useEffect(() => {
    // A sale-tab load sets restoringTabRef right before changing the customer: apply the tab's own
    // level once instead of re-defaulting it.
    if (restoringTabRef.current) {
      const r = restoringTabRef.current;
      restoringTabRef.current = null;
      priceLevelManualRef.current = priceLevelsEnabled ? r.manual : false;
      setPriceLevelState(priceLevelsEnabled ? r.priceLevel : 'retail');
      return;
    }
    if (!priceLevelsEnabled) {
      priceLevelManualRef.current = false;
      setPriceLevelState('retail');
      return;
    }
    const s = stakeholders.find((x: any) => x.id === selectedStakeholder);
    priceLevelManualRef.current = false;
    setPriceLevelState(normalizeLevel(s?.price_level || settings.default_price_level));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedStakeholder, stakeholders.length, settings.default_price_level, priceLevelsEnabled]);

  // Loyalty: a customer's standing discount (stakeholders.discount_percent) becomes the sale's global
  // discount when the customer is picked, and is removed again when the customer changes — unless the
  // cashier replaced it by hand (then it no longer carries the `auto` marker). A sale-tab load restores
  // that tab's own discount instead (skipLoyaltyRef).
  const loyaltyCustomerRef = useRef<number | null>(null);
  useEffect(() => {
    if (stakeholders.length === 0) return;
    if (loyaltyCustomerRef.current === selectedStakeholder) return;
    loyaltyCustomerRef.current = selectedStakeholder;
    if (skipLoyaltyRef.current) { skipLoyaltyRef.current = false; return; }
    const s = stakeholders.find((x: any) => x.id === selectedStakeholder) as any;
    const pct = selectedStakeholder !== walkInId && s?.type !== 'supplier' ? Number(s?.discount_percent) || 0 : 0;
    setGlobalDiscount(prev => {
      if (pct > 0) return { type: 'percentage', value: Math.min(100, pct), auto: true };
      return prev.auto ? { type: 'percentage', value: 0 } : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedStakeholder, stakeholders.length]);

  // --- Stock guard (allow_negative_stock off) ------------------------------------------------
  // Stock is in base pieces; a cart line consumes quantity x (uom_factor || 1) of its product, and a
  // bundle line consumes quantity x (pieces per bundle) of each of its products.
  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const bundleTracksStock = (p: any) => Number.isFinite(bundleAvailability(p, productsById));
  const stockLimited = (p: any) => !allowNegativeStock && (p.is_bundle ? bundleTracksStock(p) : p.track_inventory !== 0);
  const liveStock = (p: any) => Math.max(0, Number(productsById.get(p.id)?.stock ?? p.stock ?? 0));
  const formatQty = (n: number) => String(Math.floor(n * 1000) / 1000);
  const piecesInCart = (productId: number, excludeKey?: string) =>
    cart.reduce((sum, i: any) => {
      if (i.line_key === excludeKey) return sum;
      if (i.is_bundle) return sum + i.quantity * ((i.bundle_items || []).find((b: any) => b.component_id === productId)?.quantity || 0);
      return i.id === productId ? sum + i.quantity * (i.uom_factor || 1) : sum;
    }, 0);
  /** Bundles this line may hold given everything else in the cart. */
  const bundlesLeft = (line: any, excludeKey?: string) =>
    bundleAvailability(line, productsById, (cid) => piecesInCart(cid, excludeKey));
  /** Max quantity (in the line's unit) this line may hold given the other lines of the same product. */
  const maxLineQty = (line: any, factor = line.uom_factor || 1) =>
    line.is_bundle
      ? bundlesLeft(line, line.line_key)
      : Math.max(0, Math.floor(((liveStock(line) - piecesInCart(line.id, line.line_key)) / factor) * 1000) / 1000);
  /** Clamp a requested quantity for a line; toasts when it had to be reduced. */
  const clampLineQty = (line: any, desired: number): number => {
    if (!stockLimited(line) || desired <= line.quantity) return desired;
    const max = maxLineQty(line);
    if (desired <= max + 1e-9) return desired;
    if (line.is_bundle) toast.error(t('bundle_only_n_available', 'Only {n} of this bundle available', { n: String(max) }));
    else toast.error(t('pos_only_n_in_stock', 'Only {n} pcs in stock', { n: formatQty(liveStock(line)) }));
    beep('error');
    return Math.max(line.quantity, max);
  };

  // --- Promotions (buy 10, get 1 free) --------------------------------------------------------
  // The cart holds paid lines only. The free ones are worked out from them on every render, so they follow a changed
  // quantity, unit or removed line by themselves. A sale from an online order gives what that order promised, and
  // the register's own promotions stay out of it: nothing is free twice.
  const [promoClock, setPromoClock] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setPromoClock(Date.now()), 30000); return () => clearInterval(timer); }, []);
  const fromOrder = !!saleTabs.find((x) => x.id === activeTabId)?.orderGlobalId;
  const gifts = useMemo(() => giftsFor(
    cart.map((l) => ({ product: l.id, uom: l.uom_id ?? null, quantity: l.quantity, factor: l.uom_factor, gift: l.gift })),
    (_line, i) => (fromOrder ? cart[i].order_promo ?? null : dealFor((productsById.get(cart[i].id) ?? cart[i]).promos, cart[i].uom_id, promoClock)),
    // Not enough stock: the paid items come first, and only what is left is given for free.
    (line, given) => { const p = productsById.get(line.product); return p && stockLimited(p) ? liveStock(p) - piecesInCart(p.id) - given : Infinity; },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [cart, productsById, fromOrder, promoClock, allowNegativeStock]);
  /** What the sale contains: the paid lines with their free lines. Shown, sent and printed; `cart` is what is edited. */
  const saleLines = useMemo<CartItem[]>(() => {
    const after = new Map(gifts.map((g) => [g.after, g]));
    return cart.flatMap((line, i) => {
      const g = after.get(i);
      if (!g || !(g.quantity > 0)) return [line];
      const { discount: _d, gift: _g, order_promo: _o, ...same } = line;
      return [line, { ...same, line_key: line.line_key + '#promo', quantity: g.quantity, unit_price: 0, promo: true, promo_buy: g.buy, promo_free: g.free }];
    });
  }, [cart, gifts]);
  /** By paid line: the free items it earned and how many are given. */
  const promoOf = useMemo(() => new Map(gifts.map((g) => [cart[g.after]?.line_key, g])), [cart, gifts]);
  /** 0 = the cashier takes the free items off this sale; null = give what the promotion says. */
  const setGift = (lineKey: string, gift: number | null) => {
    const key = lineKey.replace(/#promo$/, '');
    setCart(prev => prev.map(item => (item.line_key === key ? { ...item, gift } : item)));
  };

  const findUnit = (product: Product, uomId?: number | null) =>
    uomId != null ? (product.units || []).find(u => u.id === uomId) : undefined;

  /**
   * Adds one unit of the product in the given unit of measure (null/undefined = base piece).
   * Plays the success beep when the line was added / incremented and the error beep when it was refused;
   * callers must not beep again for the same scan.
   */
  const addToCart = (product: Product, uomId?: number | null) => {
    if (product.active === 0) {
      toast.error(t('err_product_disabled', 'This product is disabled.'));
      beep('error');
      return;
    }
    const unit = findUnit(product, uomId);
    const key = cartLineKey(product.id, unit ? unit.id : null);
    // allow_negative_stock off: a bundle needs one more bundle's worth of each tracked product.
    if (product.is_bundle && stockLimited(product)) {
      if (bundlesLeft(product) < 1) {
        toast.error(t('bundle_only_n_available', 'Only {n} of this bundle available', { n: String(bundlesLeft(product, cartLineKey(product.id, null))) }));
        beep('error');
        return;
      }
    } else if (stockLimited(product)) {
      const stock = liveStock(product);
      if (piecesInCart(product.id) + (unit ? unit.factor : 1) > stock + 1e-9) {
        toast.error(t('pos_only_n_in_stock', 'Only {n} pcs in stock', { n: formatQty(stock) }));
        beep('error');
        return;
      }
    }
    beep('success');
    setLastAdded(prev => ({ key, nonce: (prev?.nonce || 0) + 1 }));
    setCart(prev => {
      const existing = prev.find(item => item.line_key === key);
      if (existing) {
        return prev.map(item =>
          item.line_key === key ? { ...item, quantity: item.quantity + 1 } : item
        );
      }
      return [...prev, {
        ...product,
        line_key: key,
        uom_id: unit ? unit.id : null,
        uom_name: unit ? unit.name : null,
        uom_factor: unit ? unit.factor : null,
        quantity: 1,
      }];
    });
  };

  const handleBarcodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // Scanners may append whitespace / CR.
    const code = barcodeInput.trim();
    if (!code) return;

    // Resolve locally first: an exact barcode / extra barcode / unit barcode hit adds immediately.
    const local = findExactBarcodeMatches(sellableProducts || products, code);
    if (local.length === 1) {
      const product: any = local[0];
      const mu = (product.units || []).find((u: any) => u.barcode && String(u.barcode).trim() === code);
      addToCart(product, mu ? mu.id : null);
      setBarcodeInput('');
      setSuggestions([]);
      return;
    }

    try {
      const res = await fetch(`/api/products/${encodeURIComponent(code)}`);
      if (res.ok) {
        const product = await res.json();
        // addToCart beeps (success or error) for this scan, including the disabled-product case.
        // A unit barcode (carton/pack) adds that unit; scanning it twice = 2 cartons.
        addToCart(product, product.matched_uom_id ?? null);
        setBarcodeInput('');
        setSuggestions([]);
      } else {
        beep('error');
        const err = await res.json().catch(() => ({}));
        if (err?.code === 'PRODUCT_DISABLED') {
          toast.error(translateServerError(err, t));
          setBarcodeInput('');
          setSuggestions([]);
        } else if (res.status === 404 || err?.code === 'NOT_FOUND' || !err?.error) {
          toast.error(t('product_not_found', 'Product Not Found'));
          // Keep a typed search editable, but select it so the next scan replaces it instead of
          // being appended to the unknown code.
          barcodeRef.current?.select();
        } else {
          toast.error(translateServerError(err, t));
          barcodeRef.current?.select();
        }
      }
    } catch (err) {
      // Network / server down: the scan was read but nothing was added.
      console.error(err);
      beep('error');
      toast.error(t('pos_scan_lookup_failed', 'Could not look up this item. Check the connection and scan again.'));
      barcodeRef.current?.select();
    }
  };

  const handleSuggestionClick = (product: Product, uomId?: number | null) => {
    addToCart(product, uomId ?? null);
    setBarcodeInput('');
    setSuggestions([]);
    barcodeRef.current?.focus();
  };

  const updateQuantity = (lineKey: string, delta: number) => {
    const line = cart.find(i => i.line_key === lineKey);
    const clamped = line && delta > 0 ? clampLineQty(line, line.quantity + delta) : null;
    // "+" on a line: success when the full quantity went in (clampLineQty already beeped the error otherwise).
    if (line && clamped != null && clamped >= line.quantity + delta - 1e-9) beep('success');
    setCart(prev => prev.map(item => {
      if (item.line_key === lineKey) {
        const newQty = clamped != null ? clamped : Math.max(0, item.quantity + delta);
        return { ...item, quantity: newQty };
      }
      return item;
    }).filter(item => item.quantity > 0));
  };

  const setItemQuantity = (lineKey: string, qty: number) => {
    const line = cart.find(i => i.line_key === lineKey);
    const next = line ? clampLineQty(line, Math.max(0, qty)) : Math.max(0, qty);
    setCart(prev => prev.map(item => item.line_key === lineKey ? { ...item, quantity: Math.max(0, next) } : item)
      .filter(item => item.quantity > 0));
  };

  // A fixed discount typed in the local currency (`local` = its code + the amount as typed) is kept as
  // unrounded USD in `value` (the accounting base the server works in) so it comes to exactly the typed
  // local amount: 5,000 LL stays 5,000 LL instead of becoming $0.05 = 4,475 LL.
  const applyItemDiscount = (lineKey: string, type: 'percentage' | 'fixed', value: number, local?: { currency: string; amount: number }) => {
    setCart(prev => prev.map(item => {
      if (item.line_key === lineKey) {
        return { ...item, discount: type === 'fixed' && local ? { type, value, currency: local.currency, amount: local.amount } : { type, value } };
      }
      return item;
    }));
  };

  // Manual per-line price override (only meaningful when Settings → allow_price_override is on).
  // Stored in USD PER UNIT OF THE LINE'S UOM on the cart item ('unit_price'), same field the server accepts on checkout.
  const setItemPriceOverride = (lineKey: string, unitPriceUsd: number | null) => {
    setCart(prev => prev.map(item => {
      if (item.line_key !== lineKey) return item;
      const next: any = { ...item };
      if (unitPriceUsd === null) {
        delete next.unit_price;
      } else {
        next.unit_price = unitPriceUsd;
      }
      return next;
    }));
  };

  /** Switch a line to another unit of measure (null = base piece); merges into an existing line of that unit. */
  const setItemUnit = (lineKey: string, uomId: number | null) => {
    // Stock guard: a bigger unit multiplies the pieces this line consumes.
    let qtyOverride: number | null = null;
    const cur = cart.find(i => i.line_key === lineKey);
    if (cur && stockLimited(cur)) {
      const newFactor = findUnit(cur, uomId)?.factor || 1;
      const max = maxLineQty(cur, newFactor);
      if (cur.quantity > max + 1e-9) {
        toast.error(t('pos_only_n_in_stock', 'Only {n} pcs in stock', { n: formatQty(liveStock(cur)) }));
        beep('error');
        if (max <= 0) return;
        qtyOverride = max;
      }
    }
    setCart(prev => {
      const line = prev.find(i => i.line_key === lineKey);
      if (!line) return prev;
      const unit = findUnit(line, uomId);
      const newKey = cartLineKey(line.id, unit ? unit.id : null);
      if (newKey === lineKey) return prev;
      const moved: any = {
        ...line,
        line_key: newKey,
        uom_id: unit ? unit.id : null,
        uom_name: unit ? unit.name : null,
        uom_factor: unit ? unit.factor : null,
      };
      delete moved.unit_price; // a per-unit override no longer applies to another unit
      delete moved.gift;
      const movedQty = qtyOverride ?? line.quantity;
      moved.quantity = movedQty;
      const target = prev.find(i => i.line_key === newKey);
      if (target) {
        return prev
          .filter(i => i.line_key !== lineKey)
          .map(i => i.line_key === newKey ? { ...i, quantity: i.quantity + movedQty } : i);
      }
      return prev.map(i => i.line_key === lineKey ? moved : i);
    });
  };

  // --- Currency + tier-aware pricing ------------------------------------------------------
  // Resolution order per line: 1) cashier's manual override (item.unit_price, USD, only ever set
  // when allow_price_override is on) 2) the tier/package price resolved by src/lib/pricing.ts for
  // the active price_level — this MUST match what the server computes (server/pricing.ts mirrors
  // this file 1:1) so what the cashier sees is exactly what gets charged and recorded.
  const activeCode = selectedCurrency?.code || 'USD';
  const activeRate = selectedCurrency?.rate || 1;
  const usesLocalPrice = (code: string) => code !== 'USD';
  const localCurrency = currencies.find((c: any) => c.code !== 'USD');
  const localCode = localCurrency?.code || 'LBP';
  const lbpRate = localCurrency?.rate || activeRate || 89500;
  // For discountLabel(): show a fixed discount back in the local currency when it was typed in it.
  const discountLocal = localCurrency ? { symbol: localCurrency.symbol, code: localCurrency.code, rates: [localCurrency.rate] } : null;

  const cartUnit = (item: any) => (item.uom_id != null ? (item.units || []).find((u: any) => u.id === item.uom_id) : undefined);

  // A fixed discount in the currency `code`: `value` is USD (x rate), except that one typed in this very
  // local currency uses the amount exactly as typed.
  const fixedDiscountIn = (d: Discount, code: string, rate: number) =>
    (d.currency && d.currency === code && d.amount != null ? d.amount : d.value * rate);

  // Price of ONE unit of the line's UoM (one piece for base lines; base lines get the automatic pack break).
  const unitPriceUSD = useCallback((item: any, qty: number): number => {
    if (item.unit_price != null && Number.isFinite(item.unit_price)) return item.unit_price;
    const unit = cartUnit(item);
    if (unit) return uomUnitPrice(item, unit, priceLevel);
    return saleLineUnitPrice(item, priceLevel, qty, item.units);
  }, [priceLevel]);

  const unitPriceIn = useCallback((item: any, code: string, qty: number, rate: number): number => {
    if (item.unit_price != null && Number.isFinite(item.unit_price)) {
      return usesLocalPrice(code) ? item.unit_price * rate : item.unit_price;
    }
    const unit = cartUnit(item);
    if (unit) {
      return usesLocalPrice(code) ? uomUnitPriceLbp(item, unit, priceLevel, rate) : uomUnitPrice(item, unit, priceLevel);
    }
    return usesLocalPrice(code)
      ? saleLineUnitPriceLbp(item, priceLevel, qty, rate, item.units)
      : saleLineUnitPrice(item, priceLevel, qty, item.units);
  }, [priceLevel]);

  // Item line total in a given currency, honouring tier/package pricing and the per-item discount.
  const itemTotalIn = useCallback((item: any, code: string, rate: number) => {
    const unit = unitPriceIn(item, code, item.quantity, rate);
    const base = unit * item.quantity;
    if (!item.discount || item.discount.value === 0) return base;
    if (item.discount.type === 'percentage') return base * (1 - item.discount.value / 100);
    return Math.max(0, base - fixedDiscountIn(item.discount, code, rate));
  }, [unitPriceIn]);

  const applyGlobalDiscount = (subtotal: number, rate: number, code: string) => {
    if (globalDiscount.value === 0) return subtotal;
    if (globalDiscount.type === 'percentage') return subtotal * (1 - globalDiscount.value / 100);
    return Math.max(0, subtotal - fixedDiscountIn(globalDiscount, code, rate));
  };

  // USD line total (accounting base), derived from the active-currency price so what we store
  // matches what we charge.
  const calculateItemTotal = (item: CartItem) => itemTotalIn(item as any, activeCode, activeRate) / activeRate;
  // Local-currency line total straight from the resolved LBP price (for the green "LL" line).
  const calculateItemTotalLBP = (item: CartItem) => itemTotalIn(item as any, localCode, lbpRate);

  // allow_below_cost off: per-piece price after the line's own discount must not be under the product
  // cost (the invoice-level discount is ignored, same as the server). Returns the cost per unit of the
  // line's UoM when the line is below cost, else null.
  const belowCostOf = (item: any): number | null => {
    if (allowBelowCost) return null;
    const cost = Number(item.cost) || 0;
    if (cost <= 0 || !(item.quantity > 0)) return null;
    const factor = item.uom_factor || 1;
    const perPiece = itemTotalIn(item, 'USD', 1) / (item.quantity * factor);
    return perPiece < cost - 1e-9 ? cost * factor : null;
  };

  const subtotalActive = cart.reduce((sum, item) => sum + itemTotalIn(item as any, activeCode, activeRate), 0);
  const totalActive = applyGlobalDiscount(subtotalActive, activeRate, activeCode);

  const subtotalUSD = subtotalActive / activeRate;
  const totalUSD = totalActive / activeRate;

  // The secondary "LL" figures always sum the resolved LBP prices (matching the per-item LBP lines),
  // so they stay consistent whether the active currency is LBP or USD.
  const subtotalLBPraw = cart.reduce((sum, item) => sum + itemTotalIn(item as any, localCode, lbpRate), 0);
  const subtotalLBP = Math.round(subtotalLBPraw);
  const totalLBP = Math.round(applyGlobalDiscount(subtotalLBPraw, lbpRate, localCode));

  // --- Credit limit -------------------------------------------------------------------------
  const selectedStakeholderObj = stakeholders.find((s: any) => s.id === selectedStakeholder) as any;
  // The selected customer's own local-currency rate (when set) replaces the global one for payment
  // entry / conversion ONLY — product LBP prices and cart LL totals keep using the global rate.
  const effectiveLocal = effectiveLocalCurrency(currencies, !isWalkIn ? selectedStakeholderObj : null);
  const paymentCurrencies = currencies.map((c: any) => (effectiveLocal && c.code === effectiveLocal.code ? { ...c, rate: effectiveLocal.rate } : c));
  const paymentCurrency = paymentCurrencies.find((c: any) => c.code === paymentCurrencyState?.code) || paymentCurrencyState;
  const creditLimit = selectedStakeholderObj?.credit_limit && selectedStakeholderObj.credit_limit > 0
    ? selectedStakeholderObj.credit_limit
    : 0;
  // Balance sign convention: negative = customer owes us. Headroom before hitting the limit.
  const availableCredit = creditLimit > 0 ? creditLimit + (selectedStakeholderObj?.balance || 0) : null;
  // Positive balance = store credit this customer can use to pay for the sale (POS payment modal's
  // "Use account balance" button); never available for the Walk-in customer.
  const availableStoreCredit = !isWalkIn && (selectedStakeholderObj?.balance || 0) > 0
    ? selectedStakeholderObj.balance
    : 0;

  // Previous balance · This sale · New balance (live), per the Cart/customer area spec. Real money
  // paid so far excludes credit and store_credit (neither is money) — see server/balance.ts
  // unpaidNonCredit / stakeholderTxEffect, mirrored here.
  const prevBalanceUSD = selectedStakeholderObj?.balance ?? 0;
  const realMoneyPaidUSD = payments
    .filter((p: any) => p.method !== 'credit' && p.method !== 'store_credit')
    .reduce((sum: number, p: any) => sum + p.amount / (p.exchange_rate || 1), 0);
  const thisSaleEffectUSD = -(totalUSD - realMoneyPaidUSD);
  const newBalanceUSD = prevBalanceUSD + thisSaleEffectUSD;

  const payCode = paymentCurrency?.code;
  const payRate = paymentCurrency?.rate ?? 1;
  useEffect(() => {
    if (showCheckout && !lastTransaction && cart.length > 0) {
      // Calculate remaining balance
      const paidUSD = payments.reduce((sum, p) => sum + (p.amount / p.exchange_rate), 0);
      const remainingUSD = totalUSD - paidUSD;
      if (remainingUSD > 0) {
        // Whole units for LBP-like currencies (rate > 100), cents otherwise.
        setPaymentAmount((remainingUSD * payRate).toFixed(payRate > 100 ? 0 : 2));
      }
    }
    // Depend on the primitive code/rate, NOT the paymentCurrency object (a fresh object every render
    // for the local currency) — otherwise the field is reset on every keystroke while typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCheckout, totalUSD, lastTransaction, payments, payCode, payRate, cart.length]);

  const openAddCustomer = () => {
    setEditingCustomerId(null);
    setNewCustomerForm(EMPTY_CUSTOMER_FORM);
    setShowAddCustomerModal(true);
  };

  const openEditCustomer = (s: Stakeholder) => {
    setEditingCustomerId(s.id);
    setNewCustomerForm({ name: s.name || '', phone: s.phone || '', email: s.email || '', address: s.address || '' });
    setShowAddCustomerModal(true);
  };

  const closeCustomerModal = () => {
    setShowAddCustomerModal(false);
    setEditingCustomerId(null);
    setNewCustomerForm(EMPTY_CUSTOMER_FORM);
  };

  // One form for both adding and editing a customer (editingCustomerId set = edit).
  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsProcessing(true);
    try {
      if (editingCustomerId !== null) {
        const existing = stakeholders.find(s => s.id === editingCustomerId);
        // No `balance` in the body: the PUT treats a sent balance as a manual override of the
        // derived balance, and this form only edits contact details.
        const res = await fetch(`/api/stakeholders/${editingCustomerId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...newCustomerForm, type: existing?.type || 'customer' })
        });
        if (res.ok) {
          setStakeholders(prev => prev.map(s => s.id === editingCustomerId ? { ...s, ...newCustomerForm } : s));
          closeCustomerModal();
        } else {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          toast.error(translateServerError(err, t) || t('pos_unknown_error', 'Unknown error'));
        }
        return;
      }
      const res = await fetch('/api/stakeholders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...newCustomerForm, type: 'customer', balance: 0 })
      });
      if (res.ok) {
        const data = await res.json();
        const newCustomer = { ...newCustomerForm, id: data.id, type: 'customer' as const, balance: 0 };
        setStakeholders(prev => [...prev, newCustomer]);
        setSelectedStakeholder(data.id);
        closeCustomerModal();
        setShowCustomerDropdown(false);
      } else {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        toast.error(translateServerError(err, t) || t('pos_unknown_error', 'Unknown error'));
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsProcessing(false);
    }
  };

  useEffect(() => {
    if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN && tenant) {
      socketRef.current.send(JSON.stringify({
        type: 'CART_UPDATE',
        cart: saleLines.map((l) => (l.promo ? { ...l, price: 0 } : l)),
        user: currentUser?.name || tenant.name,
        total: totalUSD
      }));
    }
  }, [saleLines, totalUSD, tenant, currentUser]);

  const totalSelected = totalUSD * selectedCurrency.rate;

  // POS catalog + search: never disabled products; optionally hide tracked products with no stock.
  // Memoized so unrelated state changes (cart edits, payment keystrokes) don't rebuild the catalog
  // lists or the grid's Fuse index; a stable sellableProducts also lets productSearch cache its index.
  const sellableProducts = useMemo(() => products.filter(p =>
    p.active !== 0 && !(hideOutOfStock && p.track_inventory !== 0 && (p.stock ?? 0) <= 0)), [products, hideOutOfStock]);

  const categories = useMemo(() => ['All', ...new Set(sellableProducts.map(p => p.category))], [sellableProducts]);

  const categoryProducts = useMemo(() => (selectedCategory !== 'All'
    ? sellableProducts.filter(p => p.category === selectedCategory)
    : sellableProducts), [sellableProducts, selectedCategory]);

  // The grid filter may lag typing by a frame; the input itself stays responsive.
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const hasGridSearch = !!deferredSearchTerm;
  const gridFuse = useMemo(() => (hasGridSearch
    ? new Fuse(categoryProducts, {
      keys: ['name', 'barcode', 'barcodes', 'units.barcode'],
      threshold: 0.3,
    })
    : null), [categoryProducts, hasGridSearch]);

  const filteredProducts = useMemo(() => (gridFuse && deferredSearchTerm
    ? gridFuse.search(deferredSearchTerm).map(r => r.item)
    : categoryProducts), [gridFuse, deferredSearchTerm, categoryProducts]);

  const totalPages = Math.ceil(filteredProducts.length / itemsPerPage);
  const paginatedProducts = filteredProducts.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  const handleCheckout = useCallback(async (paymentsArg: any[]) => {
    const costly = cart.find(i => belowCostOf(i) != null);
    if (costly) {
      toast.error(t('pos_below_cost_blocked', '"{name}" is priced below its cost. Raise the price or remove the discount to continue.', { name: costly.name }));
      return;
    }
    // Credit-limit heads-up before submitting — the server is authoritative and will reject with
    // {code:'CREDIT_LIMIT'} if this check is stale or the setting changed server-side, but warning
    // up front saves the cashier a round trip.
    if (selectedStakeholderObj && creditLimit > 0) {
      const paidUSD = paymentsArg.filter(p => p.method !== 'credit' && p.method !== 'store_credit').reduce((sum, p) => sum + p.amount / p.exchange_rate, 0);
      const prospective = (selectedStakeholderObj.balance || 0) - (totalUSD - paidUSD);
      if (prospective < -creditLimit) {
        const proceed = await confirm({
          title: t('pos_credit_limit_reached', 'Credit Limit Reached'),
          description: t('pos_credit_limit_warning', "This sale would exceed the customer's credit limit."),
          confirmLabel: t('pos_complete_transaction', 'Complete Transaction'),
          variant: 'danger',
        });
        if (!proceed) return;
      }
    }

    setIsProcessing(true);
    const checkoutTabId = activeTabIdRef.current;
    const orderGlobalId = saleTabsRef.current.find(tab => tab.id === checkoutTabId)?.orderGlobalId;
    const transaction: any = {
      order_global_id: orderGlobalId,
      stakeholder_id: selectedStakeholder,
      user_id: currentUser?.id || 1,
      items: saleLines.map(({ units: _units, image_url: _img, promos: _promos, gift: _gift, order_promo: _op, ...c }: any) => c),
      total_amount: totalUSD,
      currency: 'USD',
      exchange_rate: 1,
      price_currency: activeCode, // the currency the cart was priced in; the server mirrors that pricing
      // `auto` (loyalty marker) is client-only.
      discount: globalDiscount.value > 0 ? (({ auto: _auto, ...d }) => d)(globalDiscount) : undefined,
      terminalId,
      price_level: priceLevelsEnabled ? priceLevel : 'retail',
      payments: paymentsArg
    };

    try {
      const res = await fetch('/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(transaction)
      });
      if (res.ok) {
        const data = await res.json();
        finishedTabIdRef.current = activeTabIdRef.current;
        if (orderGlobalId) {
          // The order is completed: a lone tab is reused for the next sale, so drop the link now.
          commitTabs(saleTabsRef.current.map(tab => (
            tab.id === checkoutTabId ? { ...tab, orderGlobalId: undefined, orderNumber: undefined } : tab
          )), activeTabIdRef.current);
        }
        setCart([]);
        setGlobalDiscount({ type: 'percentage', value: 0 }); // a sale's discount must not carry into the next sale
        setPayments([]); // Reset split payments
        setPaymentMethod('cash'); // Don't carry credit/card into the next sale
        setSelectedStakeholder(walkInId); // Reset to Walk-in default customer
        stakeholdersRefresh.schedule(); // the sale changed the customer's balance
        refreshProductsUnlessLive(); // new stock arrives with the sale's PRODUCTS_UPDATED event

        if (showReceiptDialog) {
          setLastTransaction({
            ...transaction,
            // Resolved per-line figures for the browser-print fallback (unit name, qty in the line's
            // unit, price per unit and the line total after discount).
            items: saleLines.map((c: any) => ({
              ...c,
              display_qty: c.quantity,
              display_unit_price: unitPriceUSD(c, c.quantity),
              line_total: calculateItemTotal(c),
            })),
            id: data.id,
            created_at: new Date().toISOString(),
            balance_before: data.balance_before,
            balance_after: data.balance_after,
          });
          setShowCheckout(true);
        } else {
          // Skip the post-checkout confirmation screen; go straight back to a fresh sale.
          setLastTransaction(null);
          setShowCheckout(false);
          // Next tick: let the cleared sale render first so the tab switch snapshots fresh state.
          setTimeout(() => tabActionsRef.current.finishSaleTab(), 0);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        if (err.code === 'ORDER_NEEDS_ONLINE' && orderGlobalId) {
          const sellWithoutOrder = await confirm({
            title: t('orders_sell_without'),
            description: t('orders_no_connection'),
            confirmLabel: t('orders_sell_without'),
          });
          if (sellWithoutOrder) {
            const tabs = saleTabsRef.current.map(tab => {
              const snapshot = tab.id === activeTabIdRef.current ? snapshotActive() : tab;
              return tab.id === checkoutTabId
                ? { ...snapshot, orderGlobalId: undefined, orderNumber: undefined }
                : snapshot;
            });
            commitTabs(tabs, activeTabIdRef.current);
            // Without the order the server prices lines normally, so drop the order prices too: the
            // cart then shows the shop's current prices, which is what the plain sale will charge.
            setCart(prev => prev.map(({ unit_price: _orderPrice, order_promo: _orderPromo, gift: _gift, ...line }) => line as CartItem));
            toast.info(t('orders_pay_again'));
          }
        } else {
          if (err.code === 'PROMO_CHANGED') productsRefresh.schedule(); // the free lines are worked out again
          toast.error(translateServerError(err, t) || t('pos_transaction_failed', 'Failed to process transaction.'));
        }
      }
    } catch (err) {
      console.error(err);
      toast.error(t('pos_network_error', 'Network error while processing payment.'));
    } finally {
      setIsProcessing(false);
    }
  }, [allowBelowCost, selectedStakeholder, selectedStakeholderObj, creditLimit, cart, saleLines, totalUSD, globalDiscount, stakeholdersRefresh, refreshProductsUnlessLive, setShowCheckout, currentUser, showReceiptDialog, terminalId, priceLevel, confirm, t, toast]);

  const handleQuickCash = useCallback(() => {
    if (cart.length > 0 && !isProcessing) {
      handleCheckout([{
        amount: totalUSD,
        method: 'cash',
        currency: 'USD',
        exchange_rate: 1
      }]);
    }
  }, [cart, isProcessing, handleCheckout, totalUSD]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // A modal opened over the POS (e.g. Balance Payment) owns the keyboard: F3 must not quick-cash the cart behind it.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (e.key === 'F1') {
        e.preventDefault();
        setLastTransaction(null);
        setPaymentCurrency(selectedCurrency);
        setShowCheckout(true);
      }
      if (e.key === 'F2') {
        e.preventDefault();
        barcodeRef.current?.focus();
      }
      if (e.key === 'F3') {
        e.preventDefault();
        handleQuickCash();
      }
      if (e.key === 'Escape') {
        setShowCheckout(false);
        tabActionsRef.current.finishSaleTab();
      }
      // Sale tabs: Alt+N = new sale, Alt+1..9 = jump to the nth sale.
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.code === 'KeyN') {
          e.preventDefault();
          tabActionsRef.current.newSaleTab();
        } else if (/^Digit[1-9]$/.test(e.code)) {
          e.preventDefault();
          const tab = saleTabsRef.current[Number(e.code.slice(5)) - 1];
          if (tab) tabActionsRef.current.switchSaleTab(tab.id);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleQuickCash]);

  const printReceipt = async (transaction: any) => {
    // Prefer sending a real ESC/POS job to a configured receipt printer; only fall back
    // to the plain browser-print window if no printer is configured or the print fails.
    if (transaction.id) {
      try {
        const printersRes = await fetch('/api/printers');
        const printers = printersRes.ok ? await printersRes.json() : [];
        const receiptPrinter = Array.isArray(printers)
          ? printers.find((p: any) => p.type === 'receipt' && p.is_default && p.enabled)
          : null;

        if (receiptPrinter) {
          const openDrawer = Array.isArray(transaction.payments) && transaction.payments.some((p: any) => p.method === 'cash');
          const printRes = await fetch('/api/print/receipt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transactionId: transaction.id, printerId: receiptPrinter.id, openDrawer })
          });
          if (printRes.ok) return;
          const errBody = await printRes.json().catch(() => null);
          console.error('Thermal receipt print failed, falling back to browser print:', errBody?.error);
          toast.error(`Receipt printer "${receiptPrinter.name}" failed to print (${errBody?.error || 'unknown error'}). Falling back to a basic print.`);
        }
      } catch (err) {
        console.error('Thermal receipt print error, falling back to browser print:', err);
      }
    }

    // This fallback only fires when no receipt printer is configured (or the direct print
    // failed above), but it still needs to show the tenant's own business info — not a
    // hardcoded vendor name — so it fetches the same settings the ESC/POS path reads.
    let printSettings: any = {};
    try {
      const settingsRes = await fetch('/api/settings');
      if (settingsRes.ok) printSettings = await settingsRes.json();
    } catch { /* fall through and print with the defaults below */ }

    const width = 32;
    const center = (text: string) => {
      const tt = text.slice(0, width);
      const pad = Math.max(0, width - tt.length);
      const left = Math.floor(pad / 2);
      return ' '.repeat(left) + tt + ' '.repeat(pad - left);
    };

    const customer = stakeholders.find(s => s.id === transaction.stakeholder_id);
    const stakeholder = partyDisplayName(customer?.name, t);
    const lines = [
      "================================",
      center(printSettings.store_name || 'Unnamed Business'),
      ...(printSettings.business_address ? [center(printSettings.business_address)] : []),
      ...(printSettings.business_phone ? [center(printSettings.business_phone)] : []),
      "================================",
      `Date: ${formatDateTime(transaction.created_at, lang)}`,
      `Receipt: ${(() => {
        const termNo = transaction.terminal_id && transaction.terminal_sequence
          ? `${transaction.terminal_id}-${String(transaction.terminal_sequence).padStart(4, '0')}`
          : null;
        return termNo && transaction.id != null
          ? `#${transaction.id} (${termNo})`
          : termNo ?? `#${transaction.id || 'N/A'}`;
      })()}`,
      `Customer: ${stakeholder}`,
      ...(customer?.address ? [`Address: ${customer.address}`] : []),
      "--------------------------------",
      "Item            Qty     Price   ",
    ];

    // A reprint (GET /api/transactions/:id) has one row per bundle component: print each sold bundle
    // as one line with its products under it. A fresh checkout passes the cart, where a bundle is
    // already one line (its products listed from bundle_items).
    const fmtQty = (n: number) => String(Math.round(n * 1000) / 1000);
    const receiptRows: any[] = [];
    for (const entry of groupBundleLines(transaction.items as any[])) {
      if (entry.kind === 'item') { receiptRows.push(entry.row); continue; }
      const first: any = entry.components[0]?.row;
      receiptRows.push({
        name: entry.bundle_name, quantity: entry.bundle_qty, unit_price: entry.unit_price,
        line_total: entry.unit_price * entry.bundle_qty,
        discount: first?.discount_value ? (first.discount_type === 'percentage'
          ? { type: 'percentage', value: first.discount_value }
          : { type: 'fixed', value: entry.unit_price * entry.bundle_qty - entry.line_total }) : undefined,
        bundle_contents: entry.components.map((c: any) => `${fmtQty(c.row.quantity)} x ${c.row.name || c.row.product_name || ''}`),
      });
    }
    receiptRows.forEach((item: any) => {
      const qtyN = item.display_qty ?? item.quantity;
      const unitN = item.display_unit_price ?? item.unit_price ?? item.price ?? 0;
      const uomLabel = item.uom_name ? ` - ${item.uom_name}${item.uom_factor > 1 ? ` x${item.uom_factor}` : ''}` : '';
      const name = `${item.name}${uomLabel}`.padEnd(15).substring(0, 15);
      const qty = qtyN.toString().padStart(5);
      const price = `$${(item.line_total ?? unitN * qtyN).toFixed(2)}`.padStart(8);
      lines.push(`${name} ${qty} ${price}`);
      if (item.uom_name && (item.name + uomLabel).length > 15) lines.push(`  ${uomLabel.replace(/^ - /, '')}`);
      const contents: string[] = item.bundle_contents
        || (item.is_bundle ? (item.bundle_items || []).map((b: any) => `${fmtQty(b.quantity * qtyN)} x ${b.name || ''}`) : []);
      for (const c of contents) lines.push(`  ${c}`.slice(0, width));
      if (item.promo_buy) lines.push(`  ${t('promo_free_goods', 'Free')} (${t('promo_line', 'Buy {buy}, get {free} free', { buy: item.promo_buy, free: item.promo_free })})`);
      if (item.discount?.value > 0) {
        lines.push(`  (Discount: -${discountLabel(item.discount, discountLocal)})`);
      }
    });

    lines.push("--------------------------------");
    lines.push(`TOTAL:            $${transaction.total_amount.toFixed(2)}`);
    const lbpTotal = orderLocal(transaction.total_amount, transaction, currencies);
    if (lbpTotal) lines.push(`                  ${formatLocal(lbpTotal.amount, lbpTotal.currency)}`);

    if (transaction.discount?.value > 0) {
      lines.push(`Global Discount:   ${discountLabel(transaction.discount, discountLocal)}`);
    }

    if (printSettings.receipt_show_payments !== '0' && Array.isArray(transaction.payments) && transaction.payments.length > 0) {
      lines.push("--------------------------------");
      transaction.payments.forEach((pay: any) => {
        lines.push(`${String(pay.method || '').toUpperCase().padEnd(16)} ${Number(pay.amount || 0).toFixed(2)} ${pay.currency || 'USD'}`);
      });
    }

    // Previous balance / This invoice / New balance — only for a real (non-Walk-in) customer, and
    // only when the transaction carries the fields to compute them: balance_before/balance_after
    // fresh off checkout, or stakeholder_balance/balance_effect from a re-fetched GET /api/transactions/:id.
    if (printSettings.receipt_show_balance !== '0' && customer && customer.name !== 'Walk-in Customer') {
      let balanceBefore: number | null = null;
      let balanceAfter: number | null = null;
      if (transaction.balance_before != null || transaction.balance_after != null) {
        balanceBefore = transaction.balance_before ?? null;
        balanceAfter = transaction.balance_after ?? null;
      } else if (transaction.stakeholder_balance != null && transaction.balance_effect != null) {
        balanceAfter = transaction.stakeholder_balance;
        balanceBefore = transaction.stakeholder_balance - transaction.balance_effect;
      }
      if (balanceBefore != null && balanceAfter != null) {
        const balLabel = (v: number) => `$${Math.abs(v).toFixed(2)} ${v < 0 ? 'Due' : v > 0 ? 'Credit' : ''}`.trim();
        lines.push("--------------------------------");
        lines.push(`Previous balance: ${balLabel(balanceBefore)}`);
        lines.push(`This invoice:     $${transaction.total_amount.toFixed(2)}`);
        lines.push(`New balance:      ${balLabel(balanceAfter)}`);
      }
    }

    lines.push("================================",
               center(printSettings.receipt_footer || 'Thank you for shopping with us!'),
               "================================");

    const receiptText = lines.join('\n');
    // Names and addresses are free text, so escape them; `unicode-bidi: plaintext` gives each
    // line its own direction, so an Arabic address prints right-to-left like on the thermal path.
    const escaped = receiptText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const receiptHtml = `<pre style="font-family: monospace; font-size: 12px; margin: 0; unicode-bidi: plaintext; white-space: pre-wrap;">${escaped}</pre>`;

    // Print silently (no Windows dialog) to the OS default printer, same as the direct ESC/POS
    // path above — a print dialog here was the actual reported bug, not a missing architecture.
    // Electron's print() callback can simply never fire when the machine has no printer at all
    // (confirmed in testing — it hangs rather than failing fast), so this races it against a
    // timeout instead of leaving the cashier stuck mid-checkout with no feedback.
    if (window.electronAPI?.printSilent) {
      try {
        const timeout = new Promise<{ success: false; error: string }>(resolve =>
          setTimeout(() => resolve({ success: false, error: 'Printing timed out' }), 8000)
        );
        const result = await Promise.race([window.electronAPI.printSilent(receiptHtml), timeout]);
        if (!result?.success) {
          toast.error(`Could not print the receipt automatically (${result?.error || 'no printer available'}). Configure a receipt printer under Settings → Printers.`);
        }
      } catch (err) {
        console.error('Silent print error:', err);
        toast.error('Could not print the receipt automatically. Configure a receipt printer under Settings → Printers.');
      }
      return;
    }

    // Not running inside the Electron shell (e.g. a plain browser tab) — no silent-print
    // channel available, so fall back to the browser's own print dialog as a last resort.
    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (printWindow) {
      printWindow.document.write(receiptHtml);
      printWindow.document.close();
      printWindow.focus();
      printWindow.print();
      printWindow.close();
    }
  };


  const handleReceiveDebt = async (amount: number, method: 'cash' | 'card' | 'credit', currency: any) => {
    if (!tenant || !selectedStakeholder) return;
    setIsProcessing(true);
    try {
      const res = await fetch('/api/stakeholders/settle-balance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stakeholder_id: selectedStakeholder,
          amount: amount,
          method: method,
          currency: currency.code,
          exchange_rate: currency.rate
        })
      });
      if (res.ok) {
        setShowDebtModal(false);
        stakeholdersRefresh.schedule(); // Refresh stakeholders balance
        toast.success(t('pos_debt_received', 'Payment received successfully.'));
      } else {
        toast.error(t('pos_debt_failed', 'Failed to process payment.'));
      }
    } catch (err) {
      console.error(err);
      toast.error(t('pos_network_error', 'Network error while processing payment.'));
    } finally {
      setIsProcessing(false);
    }
  };

  return {
    saleTabs: saleTabsView,
    activeTabId,
    newSaleTab,
    newSaleTabFromOrder,
    switchSaleTab,
    closeSaleTab,
    finishSaleTab,
    products,
    setProducts,
    cart: saleLines,
    promoOf,
    setGift,
    fromOrder,
    stakeholders,
    setStakeholders,
    selectedStakeholder,
    setSelectedStakeholder,
    selectedStakeholderObj,
    isWalkIn,
    barcodeInput,
    setBarcodeInput,
    isProcessing,
    setIsProcessing,
    currencies,
    selectedCurrency,
    setSelectedCurrency,
    showCheckout,
    setShowCheckout,
    payments,
    setPayments,
    paymentAmount,
    setPaymentAmount,
    paymentMethod,
    setPaymentMethod,
    paymentCurrency,
    paymentCurrencies,
    effectiveLocal,
    setPaymentCurrency,
    showAddCustomerModal,
    setShowAddCustomerModal,
    newCustomerForm,
    setNewCustomerForm,
    isPriceChecker,
    setIsPriceChecker,
    globalDiscount,
    setGlobalDiscount,
    lastTransaction,
    setLastTransaction,
    searchTerm,
    setSearchTerm,
    selectedCategory,
    setSelectedCategory,
    suggestions,
    setSuggestions,
    lastAdded,
    currentPage,
    setCurrentPage,
    lang,
    dir,
    isDarkMode,
    setIsDarkMode,
    customerSearchTerm,
    setCustomerSearchTerm,
    showCustomerDropdown,
    setShowCustomerDropdown,
    showDailyHistory,
    setShowDailyHistory,
    dailyTransactions,
    setDailyTransactions,
    historyDate,
    setHistoryDate,
    loadingHistory,
    setLoadingHistory,
    selectedHistoryTransaction,
    setSelectedHistoryTransaction,
    showRefundModal,
    setShowRefundModal,
    refundQuantities,
    setRefundQuantities,
    setRefundQty,
    showDebtModal,
    setShowDebtModal,
    showUpdateModal,
    setShowUpdateModal,
    updateVersion,
    setUpdateVersion,
    isUpdating,
    setIsUpdating,
    updateStatus,
    updateProgress,
    scheduleForm,
    setScheduleForm,
    fetchDailyHistory,
    fetchData,
    fetchSettings,
    settings,
    priceLevel,
    setPriceLevel,
    allowPriceOverride,
    enforceMinPrice,
    allowBelowCost,
    allowNegativeStock,
    hideOutOfStock,
    belowCostOf,
    sellableProducts,
    creditLimit,
    availableCredit,
    priceLevelsEnabled,
    availableStoreCredit,
    prevBalanceUSD,
    thisSaleEffectUSD,
    newBalanceUSD,
    refundMethod,
    setRefundMethod,
    setItemPriceOverride,
    setItemQuantity,
    handleCheckout,
    handleQuickCash,

    voidSale,
    localCurrency,
    discountLocal,
    handleInstallUpdate,
    handleCheckForUpdates,
    handleDownloadUpdate,
    handleScheduleUpdate,
    handleRefund,
    handleReceiveDebt,
    handleBarcodeSubmit,
    handleCreateCustomer,
    editingCustomerId,
    openAddCustomer,
    openEditCustomer,
    closeCustomerModal,
    addToCart,
    handleSuggestionClick,
    updateQuantity,
    applyItemDiscount,
    calculateItemTotal,
    calculateItemTotalLBP,
    unitPriceUSD,
    setItemUnit,
    totalUSD,
    filteredProducts,
    printReceipt,
    subtotalUSD,
    subtotalLBP,
    totalLBP,
    totalSelected,
    categories,
    totalPages,
    paginatedProducts,
    t,
    socketRef,
    barcodeRef,
    customerDropdownRef,
    tenant,
    users,
    currentUser,
    setCurrentUser,
    setTenant,
    terminalId,
    handleLogout
  };
}

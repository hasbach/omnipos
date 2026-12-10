import { useCallback, useEffect, useRef } from 'react';
import { searchProducts, looksLikeBarcode, MAX_SUGGESTIONS } from '../lib/productSearch';

/**
 * Drives the POS search-box suggestions. Barcode-like (and too-short) input is resolved
 * synchronously, so scanner input behaves exactly as before; text queries, whose fuzzy name search
 * is the expensive part, are debounced so a burst of keystrokes runs one search instead of one per
 * key. A debounced search is dropped if the input changed meanwhile (cleared by a scan, a picked
 * suggestion, ...), so it can never resurrect a stale list.
 */
export function useProductSuggest(products: any[], input: string, setSuggestions: (s: any[]) => void, delayMs = 100) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef(input);
  inputRef.current = input;
  const latest = useRef({ products, setSuggestions });
  latest.current = { products, setSuggestions };

  const cancel = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
  }, []);
  useEffect(() => cancel, [cancel]);

  const run = (val: string) => latest.current.setSuggestions(searchProducts(latest.current.products, val, MAX_SUGGESTIONS));

  /** Call from the input's onChange with the new value. */
  const onQueryChange = (val: string) => {
    cancel();
    const q = val.trim();
    if (q.length < 2 || looksLikeBarcode(q)) { run(val); return; }
    timer.current = setTimeout(() => {
      timer.current = null;
      if (inputRef.current === val) run(val);
    }, delayMs);
  };

  /** Run a pending debounced search now. Returns true if one was pending. */
  const flush = () => {
    if (!timer.current) return false;
    cancel();
    run(inputRef.current);
    return true;
  };

  return { onQueryChange, flush };
}

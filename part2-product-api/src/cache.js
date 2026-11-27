// Tiny in-memory TTL cache for GET /api/products (bonus: caching frequently read operations).
// Cleared on every write through this API and on every products/update webhook, so staleness is
// bounded by the TTL only for changes made elsewhere that haven't reached us by webhook yet.
const TTL_MS = Number(process.env.PRODUCT_CACHE_TTL_MS ?? 30_000);
const store = new Map();

export const cache = {
  get(key) {
    const hit = store.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expires) { store.delete(key); return undefined; }
    return hit.value;
  },
  set(key, value) {
    if (TTL_MS <= 0) return;
    if (store.size > 500) store.clear();
    store.set(key, { value, expires: Date.now() + TTL_MS });
  },
  clear() { store.clear(); },
};

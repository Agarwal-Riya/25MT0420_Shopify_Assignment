// A small fake of the Shopify Admin API used by the tests. It implements just the operations this app
// sends, keeps products in memory, and can be told to fail the next N calls (THROTTLED, 429, 500, 401)
// so retry/backoff behaviour can be tested deterministically.
import express from 'express';

export function startFakeShopify() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  const state = {
    tokenRequests: 0,
    validTokens: new Set(),
    graphqlCalls: [], // { name, query, variables, token }
    failures: [], // queued failures: { op?: name, type: 'THROTTLED'|'429'|'500'|'401'|'NETWORK' }
    products: new Map(),
    inventory: new Map(), // `${itemId}|${locationId}` -> available
    tracked: new Map(), // itemId -> bool
    idempotency: new Map(), // key -> response
    seq: 1000,
  };

  app.post('/admin/oauth/access_token', (req, res) => {
    state.tokenRequests++;
    if (req.body.grant_type !== 'client_credentials' || req.body.client_secret !== 'test-secret') {
      return res.status(400).json({ error: 'invalid_client' });
    }
    const token = `tok_${state.tokenRequests}`;
    state.validTokens.add(token);
    res.json({ access_token: token, scope: 'read_products,write_products,read_inventory,write_inventory,read_locations', expires_in: 86399 });
  });

  app.post('/admin/api/:version/graphql.json', (req, res) => {
    const { query, variables = {} } = req.body;
    const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    const token = req.get('X-Shopify-Access-Token');
    state.graphqlCalls.push({ name, query, variables, token, version: req.params.version });

    const failIdx = state.failures.findIndex((f) => !f.op || f.op === name);
    if (failIdx >= 0) {
      const f = state.failures.splice(failIdx, 1)[0];
      if (f.type === 'THROTTLED') {
        return res.json({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: { cost: { requestedQueryCost: 52, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 50, restoreRate: 100 } } } });
      }
      if (f.type === '429') return res.status(429).set('Retry-After', '0').json({ errors: 'Too many requests' });
      if (f.type === '500') return res.status(500).json({ errors: 'Internal' });
      if (f.type === '401') { state.validTokens.clear(); }
      if (f.type === 'NETWORK') return req.socket.destroy();
    }
    if (!state.validTokens.has(token) && token !== 'static-token') return res.status(401).json({ errors: '[API] Invalid API key or access token' });

    const handler = handlers[name];
    if (!handler) return res.json({ errors: [{ message: `fake: unknown operation ${name}` }] });
    res.json({ data: handler(variables, query), extensions: { cost: { actualQueryCost: 10, throttleStatus: { currentlyAvailable: 1990, restoreRate: 100 } } } });
  });

  const nextId = () => ++state.seq;
  const view = (p) => ({
    ...p,
    variantsCount: { count: p.variants.length },
    totalInventory: p.variants.reduce((s, v) => s + (state.inventory.get(`${v.inventoryItem.id}|gid://shopify/Location/1`) ?? 0), 0),
    variants: { nodes: p.variants.map((v) => ({ ...v, inventoryQuantity: state.inventory.get(`${v.inventoryItem.id}|gid://shopify/Location/1`) ?? 0, inventoryItem: { id: v.inventoryItem.id, tracked: state.tracked.get(v.inventoryItem.id) ?? false } })) },
  });

  const handlers = {
    ShopInfo: () => ({ shop: { name: 'Fake Shop', myshopifyDomain: 'fake-shop.myshopify.com' }, currentAppInstallation: { accessScopes: [{ handle: 'read_products' }] } }),
    DefaultLocation: () => ({ locations: { nodes: [{ id: 'gid://shopify/Location/1', name: 'Warehouse' }] } }),
    ListProducts: ({ first, after, query }) => {
      let list = [...state.products.values()].reverse();
      const status = /status:(\w+)/.exec(query || '')?.[1];
      if (status) list = list.filter((p) => p.status === status.toUpperCase());
      const start = after ? Number(after.replace('cursor_', '')) : 0;
      const page = list.slice(start, start + first);
      return { products: { nodes: page.map(view), pageInfo: { hasNextPage: start + first < list.length, endCursor: page.length ? `cursor_${start + page.length}` : null } } };
    },
    GetProduct: ({ id }) => ({ product: state.products.has(id) ? view(state.products.get(id)) : null }),
    CreateProduct: ({ input }) => {
      if (input.title === 'FAIL') return { productSet: { product: null, userErrors: [{ field: ['input', 'title'], message: 'Title is invalid', code: 'INVALID' }] } };
      const id = `gid://shopify/Product/${nextId()}`;
      const variants = input.variants.map((v) => {
        const itemId = `gid://shopify/InventoryItem/${nextId()}`;
        state.tracked.set(itemId, Boolean(v.inventoryItem?.tracked));
        for (const q of v.inventoryQuantities || []) state.inventory.set(`${itemId}|${q.locationId}`, q.quantity);
        return {
          id: `gid://shopify/ProductVariant/${nextId()}`,
          title: v.optionValues.map((o) => o.name).join(' / '),
          sku: v.sku ?? null, price: String(v.price), compareAtPrice: v.compareAtPrice ?? null,
          selectedOptions: v.optionValues.map((o) => ({ name: o.optionName, value: o.name })),
          inventoryItem: { id: itemId },
        };
      });
      const p = { id, legacyResourceId: id.split('/').pop(), title: input.title, handle: input.title.toLowerCase().replace(/\W+/g, '-'),
        description: (input.descriptionHtml || '').replace(/<[^>]+>/g, ''), descriptionHtml: input.descriptionHtml || '', status: input.status,
        vendor: input.vendor || '', productType: input.productType || '', tags: input.tags || [], createdAt: '2026-11-27T10:00:00Z', updatedAt: '2026-11-27T10:00:00Z', variants };
      state.products.set(id, p);
      return { productSet: { product: view(p), userErrors: [] } };
    },
    UpdateProduct: ({ product }) => {
      const p = state.products.get(product.id);
      if (!p) return { productUpdate: { product: null, userErrors: [{ field: ['id'], message: 'Product does not exist' }] } };
      for (const [k, v] of Object.entries(product)) if (v !== undefined && k !== 'id') p[k] = v;
      return { productUpdate: { product: { id: p.id }, userErrors: [] } };
    },
    UpdateVariants: ({ productId, variants }) => {
      const p = state.products.get(productId);
      for (const v of variants) {
        const pv = p.variants.find((x) => x.id === v.id);
        if (v.price !== undefined) pv.price = v.price;
        if (v.compareAtPrice !== undefined) pv.compareAtPrice = v.compareAtPrice;
        if (v.inventoryItem?.sku !== undefined) pv.sku = v.inventoryItem.sku;
      }
      return { productVariantsBulkUpdate: { productVariants: variants.map((v) => ({ id: v.id })), userErrors: [] } };
    },
    InventoryLevel: ({ inventoryItemId, locationId }) => {
      const key = `${inventoryItemId}|${locationId}`;
      return { inventoryItem: { id: inventoryItemId, tracked: state.tracked.get(inventoryItemId) ?? false,
        inventoryLevel: state.inventory.has(key) ? { id: `lvl_${key}`, quantities: [{ name: 'available', quantity: state.inventory.get(key) }] } : null } };
    },
    TrackInventory: ({ id }) => { state.tracked.set(id, true); return { inventoryItemUpdate: { inventoryItem: { id, tracked: true }, userErrors: [] } }; },
    ActivateInventory: ({ inventoryItemId, locationId }) => {
      state.inventory.set(`${inventoryItemId}|${locationId}`, 0);
      return { inventoryActivate: { inventoryLevel: { id: 'x', quantities: [{ name: 'available', quantity: 0 }] }, userErrors: [] } };
    },
    SetInventory: ({ input, idempotencyKey }, query) => {
      if (!/@idempotent\(key: \$idempotencyKey\)/.test(query)) return { inventorySetQuantities: { userErrors: [{ message: 'idempotency key required' }] } };
      if (state.idempotency.has(idempotencyKey)) return state.idempotency.get(idempotencyKey);
      for (const q of input.quantities) {
        if (!('changeFromQuantity' in q)) return { inventorySetQuantities: { userErrors: [{ message: 'changeFromQuantity is required' }] } };
        const cur = state.inventory.get(`${q.inventoryItemId}|${q.locationId}`) ?? 0;
        if (q.changeFromQuantity !== null && q.changeFromQuantity !== cur) {
          return { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ field: ['input'], message: 'The quantity was changed', code: 'CHANGE_FROM_QUANTITY_STALE' }] } };
        }
      }
      const changes = input.quantities.map((q) => {
        const key = `${q.inventoryItemId}|${q.locationId}`;
        const before = state.inventory.get(key) ?? 0;
        state.inventory.set(key, q.quantity);
        return { name: 'available', delta: q.quantity - before, quantityAfterChange: q.quantity, item: { id: q.inventoryItemId }, location: { id: q.locationId } };
      });
      const out = { inventorySetQuantities: { inventoryAdjustmentGroup: { reason: input.reason, referenceDocumentUri: input.referenceDocumentUri, changes }, userErrors: [] } };
      state.idempotency.set(idempotencyKey, out);
      return out;
    },
  };

  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ url: `http://localhost:${server.address().port}`, state, close: () => new Promise((r) => server.close(r)) }));
  });
}

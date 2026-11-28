import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import request from 'supertest';
import { startFakeShopify } from './fake-shopify.js';

const PORT = 55000 + Math.floor(Math.random() * 1000);
const SECRET = 'test-secret';
const KEY = 'test-api-key';
let pg; let shopify; let app; let pool;

before(async () => {
  shopify = await startFakeShopify();
  pg = new EmbeddedPostgres({ databaseDir: path.join(os.tmpdir(), `p2-${process.pid}-${Date.now()}`), user: 'postgres', password: 'pw', port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise(); await pg.start(); await pg.createDatabase('p2');
  Object.assign(process.env, {
    DATABASE_URL: `postgres://postgres:pw@localhost:${PORT}/p2`, DATABASE_SSL: 'false',
    SHOPIFY_SHOP: 'fake-shop', SHOPIFY_CLIENT_ID: 'cid', SHOPIFY_CLIENT_SECRET: SECRET,
    SHOPIFY_BASE_URL: shopify.url, SHOPIFY_BACKOFF_MS: '5', API_KEY: KEY, PRODUCT_CACHE_TTL_MS: '30000',
  });
  ({ pool } = await import('../src/db.js'));
  const fs = await import('node:fs');
  await pool.query(fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  app = (await import('../src/app.js')).createApp();
});

after(async () => { await pool?.end(); await pg?.stop(); await shopify?.close(); });

beforeEach(async () => {
  shopify.state.failures.length = 0;
  shopify.state.graphqlCalls.length = 0;
  (await import('../src/cache.js')).cache.clear();
});

const api = () => ({
  get: (u) => request(app).get(u).set('X-API-Key', KEY),
  post: (u, b) => request(app).post(u).set('X-API-Key', KEY).send(b),
  put: (u, b) => request(app).put(u).set('X-API-Key', KEY).send(b),
});

const tee = {
  title: 'Organic Cotton Tee', description: 'Soft tee.\n\nMade in India <3', vendor: 'PEP', productType: 'Apparel',
  tags: 'cotton, summer', status: 'ACTIVE',
  variants: [
    { options: { Size: 'S', Colour: 'Black' }, price: '499.00', compareAtPrice: '699.00', sku: 'TEE-S-BLK', inventoryQuantity: 10 },
    { options: { Size: 'M', Colour: 'Black' }, price: '499.00', sku: 'TEE-M-BLK', inventoryQuantity: 5 },
  ],
};

// ---------- auth on our API ----------
test('product endpoints require X-API-Key', async () => {
  await request(app).get('/api/products').expect(401);
  await request(app).get('/api/products').set('X-API-Key', 'wrong').expect(401);
});

// ---------- POST ----------
test('POST validates payloads (400) before calling Shopify', async () => {
  const cases = [
    {},
    { ...tee, title: '' },
    { ...tee, variants: [] },
    { ...tee, variants: [{ ...tee.variants[0], price: '-1' }] },
    { ...tee, variants: [{ ...tee.variants[0], compareAtPrice: '100.00' }] },
    { ...tee, variants: [tee.variants[0], { price: '1.00' }] },
    { ...tee, variants: [tee.variants[0], tee.variants[0]] },
    { ...tee, status: 'LIVE' },
  ];
  for (const body of cases) {
    const res = await api().post('/api/products', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.ok(Array.isArray(res.body.details));
  }
  assert.equal(shopify.state.graphqlCalls.length, 0);
});

test('POST creates product, options, variants and starting inventory at a location via productSet', async () => {
  const res = await api().post('/api/products', tee).expect(201);
  const call = shopify.state.graphqlCalls.find((c) => c.name === 'CreateProduct');
  assert.equal(call.version, '2026-10');
  const input = call.variables.input;
  assert.deepEqual(input.productOptions.map((o) => [o.name, o.values.map((v) => v.name)]), [['Size', ['S', 'M']], ['Colour', ['Black']]]);
  assert.equal(input.descriptionHtml, '<p>Soft tee.</p><p>Made in India &lt;3</p>');
  assert.deepEqual(input.tags, ['cotton', 'summer']);
  assert.deepEqual(input.variants[0].inventoryQuantities, [{ locationId: 'gid://shopify/Location/1', name: 'available', quantity: 10 }]);
  assert.deepEqual(input.variants[0].inventoryItem, { tracked: true });
  assert.equal(res.body.product.variants.length, 2);
  assert.equal(res.body.product.variants[0].inventoryQuantity, 10);
  assert.equal(res.body.locationId, 'gid://shopify/Location/1');
});

test('POST without options creates a single default variant', async () => {
  const res = await api().post('/api/products', { title: 'Gift Card Box', variants: [{ price: 99 }] }).expect(201);
  assert.equal(res.body.product.variants[0].title, 'Default Title');
  assert.equal(res.body.product.status, 'DRAFT');
});

test('Shopify userErrors become 422 with details', async () => {
  const res = await api().post('/api/products', { ...tee, title: 'FAIL' });
  assert.equal(res.status, 422);
  assert.equal(res.body.details[0].message, 'Title is invalid');
});

// ---------- GET ----------
test('GET lists with cursor pagination, status filter, and caches reads', async () => {
  await api().post('/api/products', { title: 'Draft thing', status: 'DRAFT', variants: [{ price: '1.00' }] }).expect(201);
  const p1 = await api().get('/api/products?limit=1&status=active').expect(200);
  assert.equal(p1.body.products.length, 1);
  assert.equal(p1.body.products[0].status, 'ACTIVE');
  assert.equal(p1.headers['x-cache'], 'MISS');
  const listCall = shopify.state.graphqlCalls.find((c) => c.name === 'ListProducts');
  assert.equal(listCall.variables.query, 'status:ACTIVE');
  assert.equal(listCall.variables.first, 1);
  const again = await api().get('/api/products?limit=1&status=active');
  assert.equal(again.headers['x-cache'], 'HIT');
  const all = await api().get('/api/products?limit=2').expect(200);
  assert.ok(all.body.pageInfo.hasNextPage);
  const next = await api().get(`/api/products?limit=2&cursor=${encodeURIComponent(all.body.pageInfo.nextCursor)}`).expect(200);
  assert.ok(next.body.products.length >= 1);
  assert.notEqual(next.body.products[0].id, all.body.products[0].id);
  const p = all.body.products.find((x) => x.variants.length);
  for (const k of ['id', 'title', 'description', 'status', 'vendor', 'variants']) assert.ok(k in p, k);
  for (const k of ['id', 'price', 'compareAtPrice', 'sku']) assert.ok(k in p.variants[0], k);
});

test('GET rejects bad query params', async () => {
  await api().get('/api/products?limit=500').expect(400);
  await api().get('/api/products?status=live').expect(400);
});

// ---------- PUT ----------
async function createTee() {
  const res = await api().post('/api/products', tee).expect(201);
  return res.body.product;
}

test('PUT updates product fields, variant pricing and inventory (inventorySetQuantities, CAS, idempotency key)', async () => {
  const p = await createTee();
  const v = p.variants[0];
  const res = await api().put(`/api/products/${p.legacyId}`, {
    title: 'Organic Cotton Tee v2', status: 'DRAFT',
    variants: [{ id: v.id, price: '549.00', compareAtPrice: null, sku: 'TEE-S-BLK-2' }],
    inventory: [{ variantId: v.id.split('/').pop(), quantity: 25 }],
  }).expect(200);
  assert.deepEqual(res.body.applied, ['product fields', 'variant pricing', 'inventory']);
  assert.equal(res.body.product.title, 'Organic Cotton Tee v2');
  assert.equal(res.body.product.variants[0].price, '549.00');
  assert.equal(res.body.product.variants[0].sku, 'TEE-S-BLK-2');
  assert.equal(res.body.product.variants[0].inventoryQuantity, 25);
  assert.equal(res.body.inventoryChanges[0].delta, 15);
  const set = shopify.state.graphqlCalls.find((c) => c.name === 'SetInventory');
  assert.equal(set.variables.input.quantities[0].changeFromQuantity, 10);
  assert.equal(set.variables.input.name, 'available');
  assert.ok(set.variables.idempotencyKey);
  assert.match(set.query, /@idempotent\(key: \$idempotencyKey\)/);
});

test('PUT inventory: a stale expectedQuantity gives 409 and changes nothing', async () => {
  const p = await createTee();
  const res = await api().put(`/api/products/${p.legacyId}`, { inventory: [{ variantId: p.variants[1].id, quantity: 1, expectedQuantity: 999 }] });
  assert.equal(res.status, 409);
  const after = await api().put(`/api/products/${p.legacyId}`, { inventory: [{ variantId: p.variants[1].id, quantity: 7, expectedQuantity: 5 }] }).expect(200);
  assert.equal(after.body.product.variants[1].inventoryQuantity, 7);
});

test('PUT inventory at a location where the item is not stocked activates it first', async () => {
  const p = await createTee();
  await api().put(`/api/products/${p.legacyId}`, { inventory: [{ variantId: p.variants[0].id, quantity: 3, locationId: 2 }] }).expect(200);
  assert.ok(shopify.state.graphqlCalls.some((c) => c.name === 'ActivateInventory' && c.variables.locationId === 'gid://shopify/Location/2'));
});

test('PUT: unknown product 404, foreign variant 422, empty body 400, gid in path works', async () => {
  await api().put('/api/products/999999', { title: 'x' }).expect(404);
  const p = await createTee();
  await api().put(`/api/products/${p.legacyId}`, { variants: [{ id: 'gid://shopify/ProductVariant/1', price: '1.00' }] }).expect(422);
  await api().put(`/api/products/${p.legacyId}`, {}).expect(400);
  await api().put(`/api/products/${encodeURIComponent(p.id)}`, { vendor: 'New Vendor' }).expect(200);
});

// ---------- resilience ----------
test('THROTTLED and 429 are retried (also for mutations); 5xx retried for queries', async () => {
  shopify.state.failures.push({ op: 'ListProducts', type: 'THROTTLED' }, { op: 'ListProducts', type: '429' }, { op: 'ListProducts', type: '500' });
  await api().get('/api/products?limit=3').expect(200);
  assert.equal(shopify.state.graphqlCalls.filter((c) => c.name === 'ListProducts').length, 4);
  shopify.state.failures.push({ op: 'CreateProduct', type: 'THROTTLED' });
  await api().post('/api/products', { ...tee, title: 'Throttled tee' }).expect(201);
});

test('a 5xx on productSet is NOT retried (could duplicate the product) and is reported as 502', async () => {
  const before = shopify.state.products.size;
  shopify.state.failures.push({ op: 'CreateProduct', type: '500' });
  const res = await api().post('/api/products', { ...tee, title: 'Maybe tee' });
  assert.equal(res.status, 502);
  assert.equal(shopify.state.graphqlCalls.filter((c) => c.name === 'CreateProduct').length, 1);
  assert.equal(shopify.state.products.size, before);
});

test('inventorySetQuantities is retried after a 5xx with the SAME idempotency key', async () => {
  const p = await createTee();
  shopify.state.failures.push({ op: 'SetInventory', type: '500' });
  await api().put(`/api/products/${p.legacyId}`, { inventory: [{ variantId: p.variants[0].id, quantity: 4 }] }).expect(200);
  const sets = shopify.state.graphqlCalls.filter((c) => c.name === 'SetInventory');
  assert.equal(sets.length, 2);
  assert.equal(sets[0].variables.idempotencyKey, sets[1].variables.idempotencyKey);
});

test('network failure on a query is retried', async () => {
  shopify.state.failures.push({ op: 'ListProducts', type: 'NETWORK' });
  await api().get('/api/products?limit=2&q=tee').expect(200);
});

test('client-credentials token is cached and refreshed once after a 401', async () => {
  const before = shopify.state.tokenRequests;
  await api().get('/api/products?limit=4').expect(200);
  assert.equal(shopify.state.tokenRequests, before, 'cached token reused');
  shopify.state.failures.push({ op: 'ListProducts', type: '401' });
  await api().get('/api/products?limit=5').expect(200);
  assert.equal(shopify.state.tokenRequests, before + 1);
});

// ---------- webhook ----------
function sign(body) { return crypto.createHmac('sha256', SECRET).update(body).digest('base64'); }
function webhook(payload, { id = crypto.randomUUID(), eventId = crypto.randomUUID(), topic = 'products/update', shop = 'fake-shop.myshopify.com', hmac } = {}) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return request(app).post('/api/webhooks/products-update')
    .set('Content-Type', 'application/json')
    .set('X-Shopify-Hmac-Sha256', hmac ?? sign(raw))
    .set('X-Shopify-Topic', topic).set('X-Shopify-Shop-Domain', shop)
    .set('X-Shopify-Webhook-Id', id).set('X-Shopify-Event-Id', eventId)
    .set('X-Shopify-Triggered-At', '2026-11-27T10:00:00Z').set('X-Shopify-API-Version', '2026-10')
    .send(raw);
}
const productPayload = (over = {}) => ({
  id: 8123456789, admin_graphql_api_id: 'gid://shopify/Product/8123456789', title: 'Tee', status: 'active', vendor: 'PEP',
  updated_at: '2026-11-27T15:30:00+05:30', variants: [{ id: 1, sku: 'A', price: '10.00', inventory_quantity: 3 }], ...over,
});

test('webhook: invalid HMAC is 401 and nothing is stored', async () => {
  await webhook(productPayload(), { hmac: 'bm9wZQ==' }).expect(401);
  await webhook(productPayload(), { hmac: '' }).expect(401);
  // HMAC is over the raw bytes: re-serialising the JSON (extra spaces) breaks it.
  const raw = JSON.stringify(productPayload());
  await webhook(JSON.stringify(productPayload(), null, 2), { hmac: sign(raw) }).expect(401);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM pm_webhook_deliveries');
  assert.equal(rows[0].n, 0);
});

test('webhook: valid delivery recorded once; retries and duplicate events are ignored', async () => {
  const payload = productPayload();
  const first = await webhook(payload, { id: 'wh-1', eventId: 'ev-1' }).expect(200);
  assert.equal(first.body.duplicate, false);
  const retry = await webhook(payload, { id: 'wh-1', eventId: 'ev-1' }).expect(200);
  assert.equal(retry.body.duplicate, true);
  const otherSub = await webhook(payload, { id: 'wh-2', eventId: 'ev-1' }).expect(200);
  assert.equal(otherSub.body.duplicate, true);
  const sameChange = await webhook(payload, { id: 'wh-3', eventId: 'ev-3' }).expect(200);
  assert.equal(sameChange.body.duplicate, true);
  await webhook(productPayload({ updated_at: '2026-11-27T15:31:00+05:30' }), { id: 'wh-4', eventId: 'ev-4' }).expect(200);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM pm_product_update_events WHERE product_id = 8123456789');
  assert.equal(rows[0].n, 2);
  const list = await api().get('/api/product-events?productId=8123456789').expect(200);
  assert.equal(list.body.events.length, 2);
});

test('webhook: wrong topic 400, wrong shop 403, bad payload 400, missing webhook id 400', async () => {
  await webhook(productPayload(), { topic: 'orders/create' }).expect(400);
  await webhook(productPayload(), { shop: 'other.myshopify.com' }).expect(403);
  await webhook(productPayload({ id: 'abc' })).expect(400);
  await webhook('not json').expect(400);
  await webhook(productPayload(), { id: '' }).expect(400);
});

test('base URL describes the service instead of 404', async () => {
  const res = await request(app).get('/').expect(200);
  assert.match(res.body.service, /Product Management API/);
});

test('health reports database and API version', async () => {
  const res = await request(app).get('/health').expect(200);
  assert.equal(res.body.shopifyApiVersion, '2026-10');
});

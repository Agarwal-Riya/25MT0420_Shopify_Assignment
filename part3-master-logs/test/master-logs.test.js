import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import EmbeddedPostgres from 'embedded-postgres';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { startFakeShopify } from './fake-shopify.js';

const PORT = 56000 + Math.floor(Math.random() * 1000);
const APP_SECRET = 'app-client-secret';
const DEPLOY_SECRET = 'deploy-secret-123';
let pg; let pool; let app; let shopify; let worker; let admin; let viewer; let storeA; let storeB;

before(async () => {
  shopify = await startFakeShopify();
  pg = new EmbeddedPostgres({ databaseDir: path.join(os.tmpdir(), `p3-${process.pid}-${Date.now()}`), user: 'postgres', password: 'pw', port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise(); await pg.start(); await pg.createDatabase('p3');
  Object.assign(process.env, {
    DATABASE_URL: `postgres://postgres:pw@localhost:${PORT}/p3`, DATABASE_SSL: 'false', JWT_SECRET: 'x'.repeat(40),
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), SHOPIFY_APP_CLIENT_SECRET: APP_SECRET, SHOPIFY_BASE_URL: shopify.url,
    DEPLOY_WEBHOOK_SECRET: DEPLOY_SECRET, WORKER_ENABLED: 'false', WORKER_BACKOFF_MS: '0', WORKER_MAX_ATTEMPTS: '3',
    PUBLIC_URL: 'https://logs.example.com', DEPLOY_WINDOW: 'Mon-Fri 10:00-19:00', ALLOW_DEMO_STORES: 'true',
  });
  ({ pool } = await import('../src/db.js'));
  await pool.query(fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  worker = await import('../src/processing/worker.js');
  app = (await import('../src/app.js')).createApp();
  const hash = await bcrypt.hash('pw-123456', 4);
  await pool.query("INSERT INTO ml_users (username, display_name, password_hash, role) VALUES ('admin','Admin',$1,'admin'), ('viewer','Viewer',$1,'viewer')", [hash]);
  storeA = (await pool.query("INSERT INTO ml_stores (store_name, shop_domain, auth_method) VALUES ('Store A','store-a.myshopify.com','none') RETURNING id")).rows[0].id;
  storeB = (await pool.query("INSERT INTO ml_stores (store_name, shop_domain, auth_method) VALUES ('Store B','store-b.myshopify.com','none') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO ml_user_stores (user_id, store_id) SELECT id, $1 FROM ml_users WHERE username = 'viewer'", [storeA]);
  admin = request.agent(app); viewer = request.agent(app);
  await admin.post('/api/auth/login').send({ username: 'admin', password: 'pw-123456' }).expect(200);
  await viewer.post('/api/auth/login').send({ username: 'viewer', password: 'pw-123456' }).expect(200);
});
after(async () => { await pool?.end(); await pg?.stop(); await shopify?.close(); });
beforeEach(async () => {
  await pool.query('TRUNCATE ml_activities, ml_snapshots, ml_deliveries RESTART IDENTITY CASCADE');
  shopify.state.events = []; shopify.state.eventsFail = false;
});

function hook(topic, payload, { shop = 'store-a.myshopify.com', id = crypto.randomUUID(), eventId = crypto.randomUUID(), secret = APP_SECRET, triggeredAt = '2026-11-27T10:00:00Z' } = {}) {
  const raw = JSON.stringify(payload);
  return request(app).post('/api/webhooks/shopify').set('Content-Type', 'application/json')
    .set('X-Shopify-Topic', topic).set('X-Shopify-Shop-Domain', shop).set('X-Shopify-Webhook-Id', id).set('X-Shopify-Event-Id', eventId)
    .set('X-Shopify-Triggered-At', triggeredAt).set('X-Shopify-Hmac-Sha256', crypto.createHmac('sha256', secret).update(raw).digest('base64')).send(raw);
}
const product = (o = {}) => ({ id: 1001, admin_graphql_api_id: 'gid://shopify/Product/1001', title: 'Scrub', status: 'active', vendor: 'mC', updated_at: '2026-11-27T10:00:00Z', created_at: '2026-11-27T10:00:00Z',
  variants: [{ id: 1, title: '100g', sku: 'S1', price: '399.00', compare_at_price: null, inventory_quantity: 5 }], ...o });
const activities = async () => (await pool.query('SELECT * FROM ml_activities ORDER BY id')).rows;

test('webhook verification: unknown store, bad signature, missing id are rejected; nothing queued', async () => {
  await hook('products/update', product(), { shop: 'nope.myshopify.com' }).expect(401);
  await hook('products/update', product(), { secret: 'wrong' }).expect(401);
  await hook('products/update', product(), { id: '' }).expect(400);
  const { rows } = await pool.query('SELECT count(*)::int n FROM ml_deliveries');
  assert.equal(rows[0].n, 0);
});

test('verified delivery is queued once; redelivery is a duplicate; unsupported topics are acknowledged', async () => {
  const r1 = await hook('products/update', product(), { id: 'w1' }).expect(200);
  assert.ok(r1.body.queued);
  const r2 = await hook('products/update', product(), { id: 'w1' }).expect(200);
  assert.equal(r2.body.duplicate, true);
  const r3 = await hook('orders/create', { id: 5 }).expect(200);
  assert.equal(r3.body.ignored, true);
});

test('create -> update -> out-of-order -> delete: snapshots give before/after values', async () => {
  await hook('products/create', product()).expect(200);
  await hook('products/update', product({ updated_at: '2026-11-27T10:05:00Z', title: 'Scrub v2', variants: [{ id: 1, title: '100g', sku: 'S1', price: '449.00', inventory_quantity: 5 }] })).expect(200);
  await hook('products/update', product({ updated_at: '2026-11-27T10:01:00Z', title: 'Stale' })).expect(200); // older -> out of order
  await hook('products/delete', { id: 1001 }, { triggeredAt: '2026-11-27T10:10:00Z' }).expect(200);
  await worker.runOnce();
  const [c, u, ooo, d] = await activities();
  assert.equal(c.action, 'created'); assert.equal(c.diff_status, 'created'); assert.equal(c.updated_values.title, 'Scrub');
  assert.equal(u.diff_status, 'computed');
  assert.deepEqual(u.changed_fields.sort(), ['title', 'variants.1.price']);
  assert.equal(u.previous_values['variants.1.price'], '399.00');
  assert.equal(u.updated_values['variants.1.price'], '449.00');
  assert.match(u.description, /price of variant "100g": 399.00 → 449.00/);
  assert.equal(ooo.diff_status, 'out_of_order'); assert.ok(ooo.flags.includes('out_of_order'));
  const snap = (await pool.query("SELECT snapshot FROM ml_snapshots WHERE resource_id = '1001'")).rows[0].snapshot;
  assert.equal(snap.title, 'Scrub v2', 'stale update did not overwrite the snapshot');
  assert.equal(d.action, 'deleted'); assert.equal(d.resource_name, 'Scrub v2'); assert.equal(d.previous_values.title, 'Scrub v2');
  for (const a of [c, u, ooo, d]) { assert.equal(a.actor_type, 'unknown'); assert.ok(a.flags.includes('unknown_actor')); }
  assert.equal(d.event_timestamp_utc.toISOString(), '2026-11-27T10:10:00.000Z');
});

test('first update without a baseline is labelled, not guessed', async () => {
  await hook('collections/update', { id: 7, admin_graphql_api_id: 'gid://shopify/Collection/7', title: 'Best', updated_at: '2026-11-27T10:00:00Z' }).expect(200);
  await worker.runOnce();
  const [a] = await activities();
  assert.equal(a.diff_status, 'no_baseline');
  assert.equal(a.previous_values, null);
  assert.match(a.description, /previous values unavailable/);
});

test('two deliveries of the same Shopify event (same event id) create one activity', async () => {
  await hook('products/update', product(), { id: 'a', eventId: 'same-event' }).expect(200);
  await hook('products/update', product(), { id: 'b', eventId: 'same-event' }).expect(200);
  await worker.runOnce();
  assert.equal((await activities()).length, 1);
});

test('discount status change becomes activated; theme publish flagged outside deploy window', async () => {
  const gid = 'gid://shopify/DiscountAutomaticNode/9';
  await hook('discounts/create', { admin_graphql_api_id: gid, title: 'WINTER', status: 'SCHEDULED', updated_at: '2026-11-27T10:00:00Z' }, { shop: 'store-b.myshopify.com' });
  await hook('discounts/update', { admin_graphql_api_id: gid, title: 'WINTER', status: 'ACTIVE', updated_at: '2026-11-27T10:02:00Z' }, { shop: 'store-b.myshopify.com' });
  // Saturday 23:00 IST
  await hook('themes/publish', { id: 5, name: 'Dawn', role: 'main', updated_at: '2026-11-28T17:30:00Z' }, { shop: 'store-b.myshopify.com' });
  await worker.runOnce();
  const [, upd, theme] = await activities();
  assert.equal(upd.action, 'activated');
  assert.equal(theme.action, 'published');
  assert.ok(theme.flags.includes('outside_deploy_window'));
});

test('signed CI/CD deployment events are recorded with pipeline attribution; bad signature or payload rejected', async () => {
  const body = JSON.stringify({ delivery_id: 'gha-run-123', shop_domain: 'store-b.myshopify.com', theme_id: 5, theme_name: 'Dawn', status: 'succeeded',
    commit_sha: 'abcdef1234567', commit_message: 'Fix header', triggered_by: 'Agarwal-Riya', branch: 'main', pipeline: 'GitHub Actions',
    files_changed: ['sections/header.liquid'], deployed_at: '2026-11-27T06:00:00Z' });
  const sig = `sha256=${crypto.createHmac('sha256', DEPLOY_SECRET).update(body).digest('hex')}`;
  await request(app).post('/api/webhooks/deployments').set('Content-Type', 'application/json').set('X-Deploy-Signature', 'sha256=00').send(body).expect(401);
  await request(app).post('/api/webhooks/deployments').set('Content-Type', 'application/json').set('X-Deploy-Signature', sig).send(body).expect(202);
  await request(app).post('/api/webhooks/deployments').set('Content-Type', 'application/json').set('X-Deploy-Signature', sig).send(body).expect(200);
  const bad = '{"delivery_id":"x"}';
  await request(app).post('/api/webhooks/deployments').set('Content-Type', 'application/json')
    .set('X-Deploy-Signature', `sha256=${crypto.createHmac('sha256', DEPLOY_SECRET).update(bad).digest('hex')}`).send(bad).expect(400);
  await worker.runOnce();
  const [a] = await activities();
  assert.equal(a.actor_type, 'deployment_pipeline');
  assert.equal(a.actor_name, 'GitHub Actions (triggered by Agarwal-Riya)');
  assert.equal(a.action, 'deployed');
  assert.match(a.description, /Deployed commit abcdef1 "Fix header" from main to Theme "Dawn" \(1 file\)/);
});

test('actor enrichment from the Shopify Events API (staff / app / failure -> unknown)', async () => {
  const conn = await admin.post('/api/stores/connect').send({ store_name: 'Real', shop_domain: 'real-store', client_id: 'cid-123', client_secret: 'good-secret' }).expect(201);
  shopify.state.events = [{ id: 'gid://shopify/BasicEvent/1', createdAt: '2026-11-27T10:00:20Z', message: 'Riya updated product', subjectId: 'gid://shopify/Product/1001', attributeToApp: false, attributeToUser: true, author: 'Riya Agarwal' }];
  await hook('products/update', product(), { shop: 'real-store.myshopify.com' }).expect(200);
  await worker.runOnce();
  let [a] = await activities();
  assert.equal(a.actor_type, 'staff'); assert.equal(a.actor_name, 'Riya Agarwal'); assert.equal(a.actor_source, 'shopify_events_api');
  assert.equal(a.metadata.actor_evidence.match, 'time-window correlation');

  shopify.state.events = [{ id: 'e2', createdAt: '2026-11-27T10:06:00Z', message: 'x', subjectId: 'gid://shopify/Product/1001', attributeToApp: true, attributeToUser: false, appTitle: 'Matrixify' }];
  await hook('products/update', product({ updated_at: '2026-11-27T10:06:00Z', title: 'by app' }), { shop: 'real-store.myshopify.com' }).expect(200);
  await worker.runOnce();
  a = (await activities())[1];
  assert.equal(a.actor_type, 'app'); assert.equal(a.actor_name, 'Matrixify');

  shopify.state.eventsFail = true;
  await hook('products/update', product({ updated_at: '2026-11-27T10:09:00Z', title: 'x' }), { shop: 'real-store.myshopify.com' }).expect(200);
  await worker.runOnce();
  a = (await activities())[2];
  assert.equal(a.actor_type, 'unknown'); assert.match(a.metadata.actor_note, /lookup failed/);
  assert.equal(conn.body.store.shop_domain, 'real-store.myshopify.com');
});

test('connecting a store: credentials verified then encrypted; webhooks registered; admin only', async () => {
  await viewer.post('/api/stores/connect').send({ store_name: 'X', shop_domain: 'x', access_token: 'shpat_whatever_123' }).expect(403);
  await admin.post('/api/stores/connect').send({ store_name: 'Bad', shop_domain: 'bad-store', client_id: 'cid-123', client_secret: 'wrong-secret' }).expect(422);
  await admin.post('/api/stores/connect').send({ store_name: 'Bad', shop_domain: 'evil.com' }).expect(400);
  const before = shopify.state.subscriptions.length;
  const r = await admin.post('/api/stores/connect').send({ store_name: 'Second', shop_domain: 'second-store.myshopify.com', client_id: 'cid-123', client_secret: 'good-secret' }).expect(201);
  assert.equal(r.body.webhooks.uri, 'https://logs.example.com/api/webhooks/shopify');
  assert.ok(r.body.webhooks.results.every((x) => x.ok));
  assert.ok(shopify.state.subscriptions.length - before >= 10);
  assert.ok(!JSON.stringify(r.body).includes('shpat_fake_token_123456'), 'token never returned');
  const { rows: [s] } = await pool.query("SELECT * FROM ml_stores WHERE shop_domain = 'second-store.myshopify.com'");
  assert.ok(s.access_token_enc.startsWith('v1:') && !s.access_token_enc.includes('shpat'));
  assert.ok(!s.client_secret_enc.includes('good-secret'));
  const dis = await admin.post(`/api/stores/${s.id}/disconnect`).expect(200);
  assert.ok(dis.body.webhook_subscriptions_removed >= 10);
  const { rows: [after] } = await pool.query('SELECT * FROM ml_stores WHERE id = $1', [s.id]);
  assert.equal(after.installation_status, 'disconnected'); assert.equal(after.access_token_enc, null);
});

test('tenant authorization: a viewer only sees permitted stores, everywhere', async () => {
  await hook('products/update', product(), { shop: 'store-a.myshopify.com' });
  await hook('products/update', product({ id: 2002, title: 'B product' }), { shop: 'store-b.myshopify.com' });
  await worker.runOnce();
  const all = await admin.get('/api/activities').expect(200);
  assert.equal(all.body.total, 2);
  const mine = await viewer.get('/api/activities').expect(200);
  assert.equal(mine.body.total, 1); assert.equal(mine.body.items[0].store_id, storeA);
  const sneaky = await viewer.get(`/api/activities?store_id=${storeB}`).expect(200);
  assert.equal(sneaky.body.total, 0);
  const bId = all.body.items.find((x) => x.store_id === storeB).id;
  await viewer.get(`/api/activities/${bId}`).expect(404);
  await admin.get(`/api/activities/${bId}`).expect(200);
  const sum = await viewer.get('/api/activities/summary').expect(200);
  assert.equal(sum.body.total, 1);
  const csv = await viewer.get('/api/activities/export').expect(200);
  assert.ok(!csv.text.includes('B product'));
  const stores = await viewer.get('/api/stores').expect(200);
  assert.deepEqual(stores.body.stores.map((s) => s.id), [storeA]);
  await viewer.get('/api/deliveries').expect(403);
  await request(app).get('/api/activities').expect(401);
});

test('filters (category, actor type, search, IST date range), pagination, CSV export', async () => {
  for (let i = 0; i < 5; i++) await hook('products/update', product({ id: 3000 + i, title: `Item ${i}`, updated_at: `2026-11-27T0${i}:00:00Z` }));
  await hook('collections/update', { id: 9, title: '=HYPERLINK("x")', updated_at: '2026-11-27T05:00:00Z' });
  await worker.runOnce();
  assert.equal((await admin.get('/api/activities?category=collections')).body.total, 1);
  assert.equal((await admin.get('/api/activities?actor_type=unknown')).body.total, 6);
  assert.equal((await admin.get('/api/activities?q=item 3')).body.total, 1);
  assert.equal((await admin.get('/api/activities?q=3003')).body.total, 1);
  // 2026-11-27 07:30 IST = 02:00 UTC  -> items 2,3,4 + collection (05:00)
  assert.equal((await admin.get('/api/activities?from=2026-11-27T07:30')).body.total, 4);
  const p1 = await admin.get('/api/activities?limit=4&page=1'); const p2 = await admin.get('/api/activities?limit=4&page=2');
  assert.equal(p1.body.items.length, 4); assert.equal(p2.body.items.length, 2); assert.equal(p1.body.pages, 2);
  await admin.get('/api/activities?category=orders').expect(400);
  await admin.get('/api/activities?from=yesterday').expect(400);
  const csv = await admin.get('/api/activities/export?category=collections').expect(200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const [header, row] = csv.text.replace('﻿', '').trim().split('\r\n');
  assert.match(header, /^event_time_ist,event_time_utc/);
  assert.match(row, /,"'=HYPERLINK\(""x""\)",/); // formula neutralised
  assert.match(row, /Unknown \/ not supplied by event source/);
});

test('processing failures retry with backoff, then go to dead-letter; admin can retry', async () => {
  await hook('products/update', product({ updated_at: 'not-a-date' }), { triggeredAt: 'also-bad' }).expect(200);
  for (let i = 0; i < 3; i++) await worker.runOnce();
  const { rows: [d] } = await pool.query('SELECT * FROM ml_deliveries');
  assert.equal(d.processing_status, 'dead'); assert.equal(d.retry_count, 3); assert.ok(d.error_summary);
  const list = await admin.get('/api/deliveries?status=dead').expect(200);
  assert.equal(list.body.deliveries.length, 1);
  await admin.post(`/api/deliveries/${d.id}/retry`).expect(200);
  await admin.post(`/api/deliveries/${d.id}/retry`).expect(409);
});

test('summary and health', async () => {
  await hook('products/update', product());
  await worker.runOnce();
  const s = await admin.get('/api/activities/summary').expect(200);
  assert.equal(s.body.total, 1); assert.equal(s.body.unknown_actor_pct, 100);
  const h = await request(app).get('/health').expect(200);
  assert.equal(h.body.database, 'ok');
});

test('retention purge removes old activities', async () => {
  await hook('products/update', product({ updated_at: '2020-01-01T00:00:00Z' }));
  await worker.runOnce();
  await worker.purgeExpired();
  assert.equal((await activities()).length, 0);
});

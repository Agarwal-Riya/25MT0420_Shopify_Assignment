// npm run simulate -- <baseUrl> <adminUser> <adminPassword>
// Exercises the real ingestion path end to end without a Shopify store: creates two demo stores
// (requires ALLOW_DEMO_STORES=true on the server) and sends correctly signed webhooks, including a
// duplicate delivery, an out-of-order delivery and a signed CI/CD deployment event.
import crypto from 'node:crypto';

const [base = 'http://localhost:3000', user = 'admin', password = process.env.ADMIN_PASSWORD] = process.argv.slice(2);
const deploySecret = process.env.DEPLOY_WEBHOOK_SECRET;
const stores = [
  { store_name: 'mCaffeine (demo)', shop_domain: 'mcaffeine-demo.myshopify.com', webhook_secret: crypto.randomBytes(24).toString('hex') },
  { store_name: 'HYPHEN (demo)', shop_domain: 'hyphen-demo.myshopify.com', webhook_secret: crypto.randomBytes(24).toString('hex') },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password }) });
if (!login.ok) { console.error('login failed', login.status, await login.text()); process.exit(1); }
const cookie = login.headers.get('set-cookie').split(';')[0];
for (const s of stores) {
  const r = await fetch(`${base}/api/stores/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(s) });
  if (!r.ok) { console.error('demo store failed (is ALLOW_DEMO_STORES=true?)', r.status, await r.text()); process.exit(1); }
}

async function send(store, topic, payload, { webhookId = crypto.randomUUID(), eventId = crypto.randomUUID(), triggeredAt = new Date().toISOString() } = {}) {
  const body = JSON.stringify(payload);
  const r = await fetch(`${base}/api/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Shopify-Topic': topic, 'X-Shopify-Shop-Domain': store.shop_domain,
      'X-Shopify-Webhook-Id': webhookId, 'X-Shopify-Event-Id': eventId, 'X-Shopify-Triggered-At': triggeredAt,
      'X-Shopify-API-Version': '2026-10', 'X-Shopify-Hmac-Sha256': crypto.createHmac('sha256', store.webhook_secret).update(body).digest('base64'),
    },
    body,
  });
  console.log(`${store.shop_domain.padEnd(30)} ${topic.padEnd(24)} -> ${r.status} ${await r.text()}`);
}

const at = (minAgo) => new Date(Date.now() - minAgo * 60_000).toISOString();
const [mc, hy] = stores;
const product = (o) => ({ id: 8800000001, admin_graphql_api_id: 'gid://shopify/Product/8800000001', title: 'Coffee Body Scrub 100g', status: 'active', vendor: 'mCaffeine', product_type: 'Body', handle: 'coffee-body-scrub', tags: 'coffee, scrub', body_html: '<p>Arabica coffee scrub.</p>', options: [{ name: 'Size', values: ['100g', '250g'] }], variants: [{ id: 501, title: '100g', sku: 'MC-SCRUB-100', price: '399.00', compare_at_price: '499.00', inventory_quantity: 120 }, { id: 502, title: '250g', sku: 'MC-SCRUB-250', price: '699.00', compare_at_price: null, inventory_quantity: 40 }], created_at: at(30), updated_at: at(30), ...o });

await send(mc, 'products/create', product({}));
await sleep(300);
await send(mc, 'products/update', product({ updated_at: at(20), variants: [{ id: 501, title: '100g', sku: 'MC-SCRUB-100', price: '449.00', compare_at_price: '499.00', inventory_quantity: 120 }, product({}).variants[1]] }), { webhookId: 'sim-dup-1', eventId: 'sim-evt-1' });
await send(mc, 'products/update', product({}), { webhookId: 'sim-dup-1', eventId: 'sim-evt-1' }); // same delivery again -> duplicate
await sleep(300);
await send(mc, 'products/update', product({ updated_at: at(10), title: 'Coffee Body Scrub 100g – New', status: 'draft', variants: [{ id: 501, title: '100g', sku: 'MC-SCRUB-100', price: '449.00', compare_at_price: '499.00', inventory_quantity: 95 }, product({}).variants[1]] }));
await sleep(300);
await send(mc, 'products/update', product({ updated_at: at(25), title: 'Stale title (late delivery)' })); // older than current state -> out_of_order
await send(mc, 'inventory_levels/update', { inventory_item_id: 9901, location_id: 77, available: 60, updated_at: at(9) });
await sleep(200);
await send(mc, 'inventory_levels/update', { inventory_item_id: 9901, location_id: 77, available: 55, updated_at: at(8) });
await send(mc, 'collections/update', { id: 300001, admin_graphql_api_id: 'gid://shopify/Collection/300001', title: 'Best Sellers', handle: 'best-sellers', body_html: '<p>Top picks</p>', sort_order: 'best-selling', updated_at: at(7) });
await send(hy, 'discounts/create', { admin_graphql_api_id: 'gid://shopify/DiscountAutomaticNode/7001', title: 'WINTER20', status: 'SCHEDULED', created_at: at(6), updated_at: at(6) });
await sleep(300);
await send(hy, 'discounts/update', { admin_graphql_api_id: 'gid://shopify/DiscountAutomaticNode/7001', title: 'WINTER20', status: 'ACTIVE', created_at: at(6), updated_at: at(5) });
await send(hy, 'themes/publish', { id: 140001, admin_graphql_api_id: 'gid://shopify/OnlineStoreTheme/140001', name: 'Dawn – Winter 2026', role: 'main', previewable: true, created_at: at(60), updated_at: at(4) });
await send(hy, 'products/delete', { id: 8800000999 });

if (deploySecret) {
  const body = JSON.stringify({
    delivery_id: `gha-${crypto.randomUUID()}`, shop_domain: hy.shop_domain, theme_id: 140001, theme_name: 'Dawn – Winter 2026', environment: 'production', status: 'succeeded',
    commit_sha: crypto.randomBytes(20).toString('hex'), commit_message: 'Fix sticky header on mobile', commit_author: { name: 'Riya Agarwal', username: 'Agarwal-Riya' },
    triggered_by: 'Agarwal-Riya', branch: 'main', repository: 'Agarwal-Riya/hyphen-theme', run_url: 'https://github.com/Agarwal-Riya/hyphen-theme/actions/runs/1',
    pipeline: 'GitHub Actions', files_changed: ['sections/header.liquid', 'assets/base.css'], deployed_at: at(2),
  });
  const r = await fetch(`${base}/api/webhooks/deployments`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Deploy-Signature': `sha256=${crypto.createHmac('sha256', deploySecret).update(body).digest('hex')}` }, body });
  console.log(`${hy.shop_domain.padEnd(30)} ${'deployment'.padEnd(24)} -> ${r.status} ${await r.text()}`);
} else console.log('(DEPLOY_WEBHOOK_SECRET not set locally: skipped the CI/CD deployment event)');
console.log('\nDone. Open the dashboard to see the activity.');

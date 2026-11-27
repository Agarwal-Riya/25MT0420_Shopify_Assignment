// npm run shopify:register-webhook -- https://your-app.onrender.com
// Subscribes PRODUCTS_UPDATE to <url>/api/webhooks/products-update for this store (shop-specific subscription).
import { shopifyGraphql } from '../src/shopify/client.js';
import { WEBHOOK_SUBSCRIPTION_CREATE } from '../src/shopify/operations.js';

const base = (process.argv[2] || process.env.PUBLIC_URL || '').replace(/\/$/, '');
if (!/^https:\/\//.test(base)) {
  console.error('Usage: npm run shopify:register-webhook -- https://your-public-url');
  process.exit(1);
}
const uri = `${base}/api/webhooks/products-update`;
const data = await shopifyGraphql(WEBHOOK_SUBSCRIPTION_CREATE, { topic: 'PRODUCTS_UPDATE', webhookSubscription: { uri } }, { name: 'webhookSubscriptionCreate', idempotent: false });
const r = data.webhookSubscriptionCreate;
if (r.userErrors.length) { console.error(r.userErrors); process.exitCode = 1; } else console.log('Subscribed:', r.webhookSubscription);

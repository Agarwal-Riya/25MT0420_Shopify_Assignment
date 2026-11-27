// npm run webhook:send-test -- http://localhost:3000 [webhookId]
// Sends a correctly signed products/update delivery, like Shopify would. Run it twice with the same
// webhookId to see the duplicate protection.
import crypto from 'node:crypto';
import { config } from '../src/config.js';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const webhookId = process.argv[3] || crypto.randomUUID();
const body = JSON.stringify({
  id: 9000000001, admin_graphql_api_id: 'gid://shopify/Product/9000000001', title: 'Test Tee', status: 'active',
  vendor: 'PEP', product_type: 'Apparel', handle: 'test-tee', tags: 'test', updated_at: new Date().toISOString(),
  variants: [{ id: 1, sku: 'TEST-1', price: '499.00', compare_at_price: null, inventory_quantity: 7 }],
});
const res = await fetch(`${base}/api/webhooks/products-update`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Shopify-Topic': 'products/update',
    'X-Shopify-Shop-Domain': config.shopify.shopDomain,
    'X-Shopify-Webhook-Id': webhookId,
    'X-Shopify-Event-Id': `evt-${webhookId}`,
    'X-Shopify-Triggered-At': new Date().toISOString(),
    'X-Shopify-API-Version': config.shopify.apiVersion,
    'X-Shopify-Hmac-Sha256': crypto.createHmac('sha256', config.shopify.clientSecret).update(body).digest('base64'),
  },
  body,
});
console.log(res.status, await res.text(), `(webhookId ${webhookId})`);

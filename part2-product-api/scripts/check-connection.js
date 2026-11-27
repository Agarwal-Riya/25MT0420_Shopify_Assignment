// npm run shopify:check — verifies credentials, API version and granted scopes against the real store.
import { shopifyGraphql } from '../src/shopify/client.js';
import { SHOP_QUERY } from '../src/shopify/operations.js';
import { config } from '../src/config.js';

const NEEDED = ['read_products', 'write_products', 'read_inventory', 'write_inventory', 'read_locations'];
try {
  const data = await shopifyGraphql(SHOP_QUERY, {}, { name: 'shop' });
  const scopes = data.currentAppInstallation.accessScopes.map((s) => s.handle);
  console.log(`Connected to ${data.shop.name} (${data.shop.myshopifyDomain}) using Admin API ${config.shopify.apiVersion}`);
  console.log(`Granted scopes: ${scopes.join(', ')}`);
  const missing = NEEDED.filter((s) => !scopes.includes(s) && !scopes.includes(s.replace('read_', 'write_')));
  console.log(missing.length ? `MISSING scopes: ${missing.join(', ')}` : 'All required scopes granted.');
} catch (err) {
  console.error('Connection failed:', err.message);
  process.exitCode = 1;
}

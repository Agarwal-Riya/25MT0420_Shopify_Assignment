// Configuration from environment variables only. A local .env file is loaded if present (never committed).
try { process.loadEnvFile(); } catch { /* no .env file: fine in production */ }

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}

export const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';

export const config = {
  isProduction: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT || 3000),
  databaseUrl: required('DATABASE_URL'),
  databaseSsl: process.env.DATABASE_SSL === 'true',
  // Our own API is protected with a shared key so the product endpoints aren't open to the internet.
  apiKey: process.env.API_KEY || null,
  shopify: {
    // e.g. "my-dev-store" or "my-dev-store.myshopify.com"
    shopDomain: normaliseShop(required('SHOPIFY_SHOP')),
    apiVersion: SHOPIFY_API_VERSION,
    // Dev Dashboard app (2026+): client credentials grant. The client secret also signs webhooks.
    clientId: process.env.SHOPIFY_CLIENT_ID || null,
    clientSecret: required('SHOPIFY_CLIENT_SECRET'),
    // Optional: a static Admin API token (legacy custom apps created before 2026). Takes precedence if set.
    staticAccessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || null,
    defaultLocationId: process.env.SHOPIFY_LOCATION_ID || null,
    // Overridable in tests to point at a fake Shopify.
    baseUrl: process.env.SHOPIFY_BASE_URL || null,
  },
};

if (!config.shopify.staticAccessToken && !config.shopify.clientId) {
  throw new Error('Set SHOPIFY_CLIENT_ID (+ SHOPIFY_CLIENT_SECRET) or SHOPIFY_ADMIN_ACCESS_TOKEN');
}
if (config.isProduction && !config.apiKey) {
  throw new Error('API_KEY is required in production so the product endpoints are not public');
}

export function normaliseShop(shop) {
  const s = shop.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return s.endsWith('.myshopify.com') ? s : `${s}.myshopify.com`;
}

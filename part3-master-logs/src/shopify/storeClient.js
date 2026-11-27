// Per-store Admin API access. Each connected store has its own (encrypted) credentials.
// Dev Dashboard apps use the client credentials grant (token ~24 h, refreshed on demand);
// a static token from a legacy custom app is also accepted.
import { config } from '../config.js';
import { query } from '../db.js';
import { decrypt, encrypt, fingerprint } from '../crypto.js';
import { log } from '../logger.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const shopBase = (domain) => config.shopify.baseUrlOverride || `https://${domain}`;

export async function requestClientCredentialsToken(domain, clientId, clientSecret) {
  const res = await fetch(`${shopBase(domain)}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`token request failed (${body.error || res.status})`);
  }
  return { token: body.access_token, expiresIn: Number(body.expires_in) || 86399, scope: body.scope };
}

async function tokenFor(store) {
  if (store.auth_method === 'static_token') return decrypt(store.access_token_enc);
  if (store.auth_method !== 'client_credentials') throw new Error('store has no API credentials');
  const fresh = store.access_token_enc && store.token_expires_at && new Date(store.token_expires_at).getTime() - Date.now() > 60_000;
  if (fresh) return decrypt(store.access_token_enc);
  const t = await requestClientCredentialsToken(store.shop_domain, store.client_id, decrypt(store.client_secret_enc));
  await query(
    `UPDATE ml_stores SET access_token_enc = $1, token_expires_at = now() + make_interval(secs => $2), token_reference = $3 WHERE id = $4`,
    [encrypt(t.token), t.expiresIn, fingerprint(t.token), store.id]);
  store.access_token_enc = encrypt(t.token);
  store.token_expires_at = new Date(Date.now() + t.expiresIn * 1000);
  return t.token;
}

// Queries only (safe to retry). Retries THROTTLED/429/5xx/network a few times with backoff.
export async function storeGraphql(store, gql, variables = {}, { attempts = 3 } = {}) {
  let refreshed = false;
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${shopBase(store.shop_domain)}/admin/api/${config.shopify.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await tokenFor(store) },
        body: JSON.stringify({ query: gql, variables }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401 && store.auth_method === 'client_credentials' && !refreshed) {
        store.token_expires_at = null; refreshed = true; i--; continue;
      }
      if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}`), { retry: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.errors?.some((e) => e.extensions?.code === 'THROTTLED')) throw Object.assign(new Error('THROTTLED'), { retry: true, wait: 2000 });
      if (body.errors?.length) throw new Error(body.errors[0].message);
      return body.data;
    } catch (err) {
      const retryable = err.retry || err.name === 'TimeoutError' || err.name === 'TypeError';
      if (!retryable || i >= attempts) throw err;
      log.warn('store graphql retry', { store: store.shop_domain, attempt: i, error: err.message });
      await sleep(err.wait || 500 * 2 ** (i - 1));
    }
  }
}

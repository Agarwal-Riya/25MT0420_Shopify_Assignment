// Access tokens for the Admin API.
// Apps created in the Shopify Dev Dashboard (the only option for new custom apps since 1 Jan 2026)
// get tokens through the client credentials grant: POST /admin/oauth/access_token with the app's
// client id + secret. Tokens last ~24 h (expires_in = 86399) and there is no refresh token, so we
// cache the token and request a new one shortly before expiry, or immediately if Shopify returns 401.
import { config } from '../config.js';
import { log } from '../logger.js';
import { ShopifyAuthError, ShopifyUnavailableError } from '../errors.js';

const REFRESH_EARLY_MS = 60_000;
let cached = null; // { token, expiresAt }
let inflight = null;

export function shopBaseUrl() {
  return config.shopify.baseUrl || `https://${config.shopify.shopDomain}`;
}

export async function getAccessToken() {
  if (config.shopify.staticAccessToken) return config.shopify.staticAccessToken;
  if (cached && Date.now() < cached.expiresAt - REFRESH_EARLY_MS) return cached.token;
  inflight ??= requestToken().finally(() => { inflight = null; });
  return inflight;
}

export function invalidateToken() {
  cached = null;
}

export function usesClientCredentials() {
  return !config.shopify.staticAccessToken;
}

async function requestToken() {
  let res;
  try {
    res = await fetch(`${shopBaseUrl()}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: config.shopify.clientId,
        client_secret: config.shopify.clientSecret,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new ShopifyUnavailableError(`Could not reach Shopify to get an access token (${err.name}).`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    // e.g. shop_not_permitted (store not in the same organisation), app not installed, wrong secret.
    log.error('shopify token request failed', { status: res.status, error: body.error, description: body.error_description });
    throw new ShopifyAuthError(`Shopify refused the token request (${body.error || res.status}). Is the app installed on ${config.shopify.shopDomain}?`);
  }
  cached = { token: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 86399) * 1000 };
  log.info('shopify access token obtained', { scopes: body.scope, expiresInSec: body.expires_in });
  return cached.token;
}

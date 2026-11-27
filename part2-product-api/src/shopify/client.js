// Minimal Admin GraphQL client with the failure handling the brief asks for:
//  - THROTTLED (cost-based rate limit) and HTTP 429: wait as long as Shopify says, then retry.
//    Throttled requests are not executed, so retrying is safe even for mutations.
//  - 5xx / network errors / timeouts: retried with exponential backoff + jitter, but ONLY when the
//    operation is safe to repeat (queries, or mutations carrying an @idempotent key). A non-idempotent
//    mutation that timed out may already have run, so we report it instead of risking a duplicate.
//  - 401: the cached token is dropped and a new one requested once.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { log } from '../logger.js';
import { getAccessToken, invalidateToken, shopBaseUrl, usesClientCredentials } from './auth.js';
import { ShopifyAuthError, ShopifyThrottledError, ShopifyUnavailableError, ShopifyError } from '../errors.js';

const MAX_ATTEMPTS = Number(process.env.SHOPIFY_MAX_ATTEMPTS || 5);
const TIMEOUT_MS = 20_000;
const BASE_BACKOFF_MS = Number(process.env.SHOPIFY_BACKOFF_MS ?? 500);
const MAX_WAIT_MS = 10_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt) => Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * BASE_BACKOFF_MS);

export function graphqlUrl() {
  return `${shopBaseUrl()}/admin/api/${config.shopify.apiVersion}/graphql.json`;
}

/**
 * @param {string} queryText GraphQL document
 * @param {object} variables
 * @param {{ name: string, idempotent?: boolean }} opts  idempotent defaults to true for queries
 */
export async function shopifyGraphql(queryText, variables = {}, { name, idempotent } = {}) {
  const isMutation = /^\s*mutation\b/.test(queryText);
  const safeToRetry = idempotent ?? !isMutation;
  let refreshedToken = false;

  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    let res;
    try {
      res = await fetch(graphqlUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Shopify-Access-Token': await getAccessToken(),
        },
        body: JSON.stringify({ query: queryText, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof ShopifyError) throw err; // token request failed
      log.warn('shopify network error', { op: name, attempt, error: err.name });
      if (safeToRetry && attempt < MAX_ATTEMPTS) { await sleep(backoff(attempt)); continue; }
      throw new ShopifyUnavailableError(safeToRetry
        ? 'Shopify could not be reached after several attempts.'
        : `Shopify did not answer the ${name} request; it may or may not have been applied. Check before retrying.`);
    }

    if (res.status === 401 && usesClientCredentials() && !refreshedToken) {
      invalidateToken(); refreshedToken = true; attempt--; continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new ShopifyAuthError(`Shopify returned ${res.status} for ${name}. Check the app is installed and has the required scopes.`);
    }
    if (res.status === 429) {
      const wait = Math.min(Number(res.headers.get('retry-after') || 1) * 1000, MAX_WAIT_MS);
      log.warn('shopify 429', { op: name, attempt, waitMs: wait });
      if (attempt < MAX_ATTEMPTS) { await sleep(wait); continue; }
      throw new ShopifyThrottledError(Math.ceil(wait / 1000));
    }
    if (res.status >= 500) {
      log.warn('shopify 5xx', { op: name, attempt, status: res.status });
      if (safeToRetry && attempt < MAX_ATTEMPTS) { await sleep(backoff(attempt)); continue; }
      throw new ShopifyUnavailableError(`Shopify returned ${res.status} for ${name}.`);
    }
    if (!res.ok) throw new ShopifyUnavailableError(`Unexpected HTTP ${res.status} from Shopify for ${name}.`);

    const body = await res.json();
    const cost = body.extensions?.cost;
    const throttled = body.errors?.find((e) => e.extensions?.code === 'THROTTLED');
    if (throttled) {
      const available = cost?.throttleStatus?.currentlyAvailable ?? 0;
      const restoreRate = cost?.throttleStatus?.restoreRate || 50;
      const needed = cost?.requestedQueryCost ?? 100;
      const wait = Math.min(Math.max(1000, Math.ceil(((needed - available) / restoreRate) * 1000)), MAX_WAIT_MS);
      log.warn('shopify throttled', { op: name, attempt, waitMs: wait, needed, available });
      if (attempt < MAX_ATTEMPTS) { await sleep(wait); continue; }
      throw new ShopifyThrottledError(Math.ceil(wait / 1000));
    }
    if (body.errors?.length) {
      const codes = body.errors.map((e) => e.extensions?.code).filter(Boolean);
      log.error('shopify graphql errors', { op: name, codes, messages: body.errors.map((e) => e.message).slice(0, 3) });
      if (codes.includes('ACCESS_DENIED')) throw new ShopifyAuthError(`The app is missing an access scope needed for ${name}.`);
      throw new ShopifyUnavailableError(`Shopify returned an error for ${name}: ${body.errors[0].message}`);
    }
    log.info('shopify call', {
      op: name, attempt, ms: Date.now() - started,
      cost: cost?.actualQueryCost, available: cost?.throttleStatus?.currentlyAvailable,
    });
    return body.data;
  }
}

export const newIdempotencyKey = () => crypto.randomUUID();

import { log } from './logger.js';

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

// Errors coming back from Shopify, mapped to the status *our* API should return.
export class ShopifyError extends HttpError {}
export class ShopifyUserError extends ShopifyError {
  constructor(operation, userErrors) {
    super(422, `Shopify rejected the ${operation} request.`, userErrors.map((e) => ({ field: e.field, message: e.message, code: e.code })));
  }
}
export class ShopifyNotFoundError extends ShopifyError {
  constructor(what) { super(404, `${what} not found in Shopify.`); }
}
export class ShopifyThrottledError extends ShopifyError {
  constructor(retryAfterSec) { super(503, 'Shopify is rate-limiting requests. Try again shortly.'); this.retryAfterSec = retryAfterSec; }
}
export class ShopifyAuthError extends ShopifyError {
  constructor(message) { super(502, message || 'Could not authenticate with Shopify. Check the app credentials and scopes.'); }
}
export class ShopifyUnavailableError extends ShopifyError {
  constructor(message) { super(502, message || 'Shopify could not be reached. Try again.'); }
}

export function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON.' });
  if (err instanceof HttpError) {
    if (err.status >= 500) log.error(err.message, { reqId: req.id, status: err.status, details: err.details });
    if (err instanceof ShopifyThrottledError && err.retryAfterSec) res.setHeader('Retry-After', String(err.retryAfterSec));
    return res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
  }
  log.error('unhandled error', { reqId: req.id, path: req.path, error: err?.message, stack: err?.stack });
  res.status(500).json({ error: `Internal error (reference ${req.id}).` });
}

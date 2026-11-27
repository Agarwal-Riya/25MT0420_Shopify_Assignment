import { log } from './logger.js';

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

export function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON.' });
  if (err instanceof HttpError) {
    if (err.status >= 500) log.error(err.message, { reqId: req.id });
    return res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
  }
  log.error('unhandled error', { reqId: req.id, path: req.path, error: err?.message, stack: err?.stack });
  res.status(500).json({ error: `Internal error (reference ${req.id}).` });
}

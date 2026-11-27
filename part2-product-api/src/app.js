import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db.js';
import { log } from './logger.js';
import { HttpError, errorHandler } from './errors.js';
import { productsRouter } from './routes/products.js';
import { webhooksRouter } from './routes/webhooks.js';
import { eventsRouter } from './routes/events.js';

function requireApiKey(req, res, next) {
  if (!config.apiKey) return next(); // allowed only outside production (see config.js)
  const given = req.get('X-API-Key') || '';
  const a = Buffer.from(given); const b = Buffer.from(config.apiKey);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return next(new HttpError(401, 'Missing or invalid X-API-Key.'));
  next();
}

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use((req, res, next) => {
    req.id = crypto.randomUUID().slice(0, 8);
    res.setHeader('X-Request-Id', req.id);
    const t = Date.now();
    res.on('finish', () => {
      if (req.path === '/health') return;
      log.info('request', { reqId: req.id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - t });
    });
    next();
  });

  // Webhooks are mounted BEFORE express.json(): HMAC must be computed over the exact raw bytes.
  app.use('/api/webhooks', webhooksRouter);

  app.use(express.json({ limit: '1mb' }));
  app.get('/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'ok', shopifyApiVersion: config.shopify.apiVersion, shop: config.shopify.shopDomain });
    } catch {
      res.status(503).json({ status: 'error', database: 'unreachable' });
    }
  });
  app.use('/api/products', requireApiKey, productsRouter);
  app.use('/api/product-events', requireApiKey, eventsRouter);
  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use(errorHandler);
  return app;
}

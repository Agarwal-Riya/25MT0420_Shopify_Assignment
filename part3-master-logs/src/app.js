import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { pool } from './db.js';
import { log } from './logger.js';
import { errorHandler, HttpError } from './errors.js';
import { authRouter, requireUser } from './auth.js';
import { ingestRouter } from './ingest/routes.js';
import { activitiesRouter } from './routes/activities.js';
import { storesRouter, deliveriesRouter } from './routes/stores.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use((req, res, next) => {
    req.id = crypto.randomUUID().slice(0, 8);
    const t = Date.now();
    res.on('finish', () => {
      if (req.path === '/health' || req.path.endsWith('/stream')) return;
      log.info('request', { reqId: req.id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - t });
    });
    next();
  });
  // Raw-body routes first: signatures are computed over the exact bytes received.
  app.use('/api/webhooks', ingestRouter);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.get('/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      const { rows: [q] } = await pool.query(
        "SELECT count(*) FILTER (WHERE processing_status IN ('pending','failed'))::int AS backlog, count(*) FILTER (WHERE processing_status = 'dead')::int AS dead FROM ml_deliveries");
      res.json({ status: 'ok', database: 'ok', queue: q });
    } catch {
      res.status(503).json({ status: 'error', database: 'unreachable' });
    }
  });
  app.use('/api/auth', authRouter);
  app.use('/api/stores', requireUser, storesRouter);
  app.use('/api/activities', requireUser, activitiesRouter);
  app.use('/api/deliveries', requireUser, deliveriesRouter);
  app.use('/api', (req, res, next) => next(new HttpError(404, 'Not found.')));
  app.use(express.static(path.join(here, '..', 'public')));
  app.use(errorHandler);
  return app;
}

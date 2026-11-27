// Ingestion. Both endpoints verify the signature over the RAW body, store the delivery, and answer
// immediately; processing happens in the worker. Storing first keeps us inside Shopify's 5-second
// timeout and means a processing bug never loses an event (it can be retried from the dead-letter list).
import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { decrypt, hmacBase64, safeEqual } from '../crypto.js';
import { log } from '../logger.js';
import { SUPPORTED_TOPICS } from '../processing/normalize.js';
import { kick } from '../processing/worker.js';
import crypto from 'node:crypto';

export const ingestRouter = express.Router();
const raw = express.raw({ type: '*/*', limit: '5mb' });

// POST /api/webhooks/shopify — one endpoint for every topic and every store.
ingestRouter.post('/shopify', raw, async (req, res) => {
  const shop = (req.get('X-Shopify-Shop-Domain') || '').toLowerCase();
  const topic = req.get('X-Shopify-Topic') || '';
  const webhookId = req.get('X-Shopify-Webhook-Id');

  // Identify the tenant from the header, then prove the header is genuine with that tenant's secret.
  const { rows: [store] } = shop
    ? await query('SELECT id, shop_domain, webhook_secret_enc, installation_status FROM ml_stores WHERE shop_domain = $1', [shop])
    : { rows: [] };
  const secret = store ? (store.webhook_secret_enc ? decrypt(store.webhook_secret_enc) : config.shopify.appClientSecret) : null;
  if (!store || !secret || !Buffer.isBuffer(req.body) || !safeEqual(hmacBase64(secret, req.body), req.get('X-Shopify-Hmac-Sha256'))) {
    log.warn('shopify webhook rejected', { reqId: req.id, shop, topic, reason: !store ? 'unknown store' : 'bad signature' });
    return res.status(401).json({ error: 'Webhook could not be verified.' });
  }
  if (!webhookId) return res.status(400).json({ error: 'Missing X-Shopify-Webhook-Id.' });
  if (!SUPPORTED_TOPICS[topic]) {
    log.info('unsupported topic acknowledged', { shop, topic });
    return res.status(200).json({ ok: true, ignored: true });
  }
  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
    if (!payload || typeof payload !== 'object') throw new Error('not an object');
  } catch {
    return res.status(400).json({ error: 'Payload is not valid JSON.' });
  }

  const triggeredAt = req.get('X-Shopify-Triggered-At');
  const r = await query(
    `INSERT INTO ml_deliveries (store_id, source, topic, delivery_id, event_id, triggered_at, payload)
     VALUES ($1, 'shopify_webhook', $2, $3, $4, $5, $6)
     ON CONFLICT (source, delivery_id) DO NOTHING RETURNING id`,
    [store.id, topic, webhookId, req.get('X-Shopify-Event-Id') || null,
      triggeredAt && !Number.isNaN(Date.parse(triggeredAt)) ? triggeredAt : null, payload]);
  if (!r.rowCount) return res.status(200).json({ ok: true, duplicate: true });
  kick();
  res.status(200).json({ ok: true, queued: r.rows[0].id });
});

// POST /api/webhooks/deployments — called by CI/CD after a theme deploy (see docs/ci-github-actions.yml).
// Signed like GitHub webhooks: X-Deploy-Signature: sha256=<hex HMAC of raw body with DEPLOY_WEBHOOK_SECRET>.
const deploymentSchema = z.object({
  delivery_id: z.string().min(8).max(100),
  shop_domain: z.string().min(3).max(255),
  theme_id: z.union([z.string(), z.number()]).optional(),
  theme_name: z.string().max(255).optional(),
  environment: z.string().max(50).optional(),
  status: z.enum(['succeeded', 'failed']),
  commit_sha: z.string().regex(/^[0-9a-f]{7,40}$/i),
  commit_message: z.string().max(5000).optional(),
  commit_author: z.object({ name: z.string().max(255).optional(), username: z.string().max(255).optional() }).optional(),
  triggered_by: z.string().max(255).optional(),
  branch: z.string().max(255).optional(),
  repository: z.string().max(255).optional(),
  run_url: z.string().url().max(1000).optional(),
  pipeline: z.string().max(100).optional(),
  files_changed: z.array(z.string().max(500)).max(2000).optional(),
  deployed_at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'deployed_at must be an ISO timestamp'),
});

ingestRouter.post('/deployments', raw, async (req, res) => {
  if (!config.deployWebhookSecret) return res.status(503).json({ error: 'Deployment ingestion is not configured.' });
  const expected = `sha256=${crypto.createHmac('sha256', config.deployWebhookSecret).update(req.body || '').digest('hex')}`;
  if (!Buffer.isBuffer(req.body) || !safeEqual(expected, req.get('X-Deploy-Signature'))) {
    log.warn('deployment webhook rejected: bad signature', { reqId: req.id });
    return res.status(401).json({ error: 'Signature could not be verified.' });
  }
  let p;
  try {
    p = deploymentSchema.parse(JSON.parse(req.body.toString('utf8')));
  } catch (err) {
    return res.status(400).json({ error: 'Invalid deployment payload.', details: err.issues?.map((i) => ({ field: i.path.join('.'), message: i.message })) });
  }
  const shop = p.shop_domain.toLowerCase();
  const { rows: [store] } = await query('SELECT id FROM ml_stores WHERE shop_domain = $1', [shop]);
  if (!store) return res.status(404).json({ error: `Store ${shop} is not connected.` });
  const r = await query(
    `INSERT INTO ml_deliveries (store_id, source, topic, delivery_id, triggered_at, payload)
     VALUES ($1, 'deployment_pipeline', 'deployment', $2, $3, $4)
     ON CONFLICT (source, delivery_id) DO NOTHING RETURNING id`,
    [store.id, p.delivery_id, p.deployed_at, { ...p, shop_domain: shop }]);
  if (!r.rowCount) return res.status(200).json({ ok: true, duplicate: true });
  kick();
  res.status(202).json({ ok: true, queued: r.rows[0].id });
});

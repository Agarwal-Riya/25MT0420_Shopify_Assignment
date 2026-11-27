// POST /api/webhooks/products-update
// 1. Verify the HMAC over the *raw* body with the app's client secret (before parsing anything).
// 2. Validate headers and payload.
// 3. Record the delivery and the business event in one transaction; duplicates are skipped by
//    unique keys (webhook id, event id, and product+updated_at), and we still answer 200 so
//    Shopify stops retrying.
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db.js';
import { log } from '../logger.js';
import { cache } from '../cache.js';

export const webhooksRouter = express.Router();

export function verifyShopifyHmac(rawBody, headerValue, secret) {
  if (!headerValue || !Buffer.isBuffer(rawBody)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  let received;
  try { received = Buffer.from(headerValue, 'base64'); } catch { return false; }
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

const payloadSchema = z.object({
  id: z.number().int().positive(),
  admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  vendor: z.string().nullable().optional(),
  product_type: z.string().nullable().optional(),
  handle: z.string().nullable().optional(),
  tags: z.string().nullable().optional(),
  updated_at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'updated_at must be a timestamp'),
  variants: z.array(z.object({
    id: z.number(),
    sku: z.string().nullable().optional(),
    price: z.union([z.string(), z.number()]).nullable().optional(),
    compare_at_price: z.union([z.string(), z.number()]).nullable().optional(),
    inventory_quantity: z.number().nullable().optional(),
  }).passthrough()).optional().default([]),
}).passthrough();

webhooksRouter.post('/products-update', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const hmac = req.get('X-Shopify-Hmac-Sha256');
  if (!verifyShopifyHmac(req.body, hmac, config.shopify.clientSecret)) {
    log.warn('webhook rejected: bad hmac', { reqId: req.id, shop: req.get('X-Shopify-Shop-Domain') });
    return res.status(401).json({ error: 'Invalid webhook signature.' });
  }

  const topic = req.get('X-Shopify-Topic');
  const shop = (req.get('X-Shopify-Shop-Domain') || '').toLowerCase();
  const webhookId = req.get('X-Shopify-Webhook-Id');
  const eventId = req.get('X-Shopify-Event-Id') || null;
  if (topic !== 'products/update') return res.status(400).json({ error: `Unexpected topic ${topic}.` });
  if (shop !== config.shopify.shopDomain) return res.status(403).json({ error: 'Webhook is for a different shop.' });
  if (!webhookId) return res.status(400).json({ error: 'Missing X-Shopify-Webhook-Id.' });

  let payload;
  try {
    payload = payloadSchema.parse(JSON.parse(req.body.toString('utf8')));
  } catch (err) {
    // Signed by Shopify but not what we expect: 400 is logged by Shopify; record why for debugging.
    log.warn('webhook payload invalid', { reqId: req.id, webhookId, error: err.message?.slice(0, 300) });
    return res.status(400).json({ error: 'Invalid product payload.' });
  }

  // Keep only product-level, non-personal fields (no customer data exists in this topic, but we
  // still don't store the full payload by default).
  const summary = {
    handle: payload.handle ?? null,
    product_type: payload.product_type ?? null,
    tags: payload.tags ?? null,
    variants: payload.variants.map((v) => ({
      id: v.id, sku: v.sku ?? null, price: v.price ?? null, compare_at_price: v.compare_at_price ?? null, inventory_quantity: v.inventory_quantity ?? null,
    })),
  };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const delivery = await client.query(
      `INSERT INTO pm_webhook_deliveries (webhook_id, event_id, topic, shop_domain, api_version, triggered_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (webhook_id) DO NOTHING`,
      [webhookId, eventId, topic, shop, req.get('X-Shopify-API-Version') || null, req.get('X-Shopify-Triggered-At') || null]);
    if (delivery.rowCount === 0) {
      await client.query('ROLLBACK');
      log.info('webhook duplicate delivery ignored', { reqId: req.id, webhookId });
      return res.status(200).json({ ok: true, duplicate: true, reason: 'webhook_id already processed' });
    }
    const event = await client.query(
      `INSERT INTO pm_product_update_events
         (webhook_id, event_id, shop_domain, product_id, product_gid, title, status, vendor, variant_count, product_updated_at, summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT DO NOTHING RETURNING id`,
      [webhookId, eventId, shop, payload.id, payload.admin_graphql_api_id, payload.title ?? null, payload.status ?? null,
        payload.vendor ?? null, payload.variants.length, payload.updated_at, summary]);
    await client.query('COMMIT');
    cache.clear();
    if (event.rowCount === 0) {
      log.info('webhook duplicate event ignored', { reqId: req.id, webhookId, eventId, productId: payload.id });
      return res.status(200).json({ ok: true, duplicate: true, reason: 'same event already recorded' });
    }
    log.info('product update recorded', { reqId: req.id, webhookId, productId: payload.id, eventRowId: event.rows[0].id });
    res.status(200).json({ ok: true, duplicate: false, id: event.rows[0].id });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err; // 500 -> Shopify retries later, which is what we want for a transient DB failure
  } finally {
    client.release();
  }
});

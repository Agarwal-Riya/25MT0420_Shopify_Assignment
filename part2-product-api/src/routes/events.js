// GET /api/product-events — read back what the webhook recorded (for testing and the demo).
import express from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { parse } from '../validation.js';

export const eventsRouter = express.Router();

eventsRouter.get('/', async (req, res) => {
  const q = parse(z.object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    productId: z.coerce.number().int().positive().optional(),
  }), req.query);
  const { rows } = await query(
    `SELECT id, webhook_id, event_id, shop_domain, product_id, product_gid, title, status, vendor, variant_count,
            product_updated_at, received_at, summary
       FROM pm_product_update_events
      WHERE ($1::bigint IS NULL OR product_id = $1)
      ORDER BY received_at DESC LIMIT $2`, [q.productId ?? null, q.limit]);
  res.json({ events: rows });
});

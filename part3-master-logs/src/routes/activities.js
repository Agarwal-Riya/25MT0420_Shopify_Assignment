import express from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { HttpError } from '../errors.js';
import { activityBus } from '../processing/worker.js';
import { canSeeStore } from '../auth.js';

export const activitiesRouter = express.Router();

const CATEGORIES = ['products', 'inventory', 'collections', 'discounts', 'themes', 'apps'];
const ACTOR_TYPES = ['staff', 'collaborator', 'app', 'api_integration', 'deployment_pipeline', 'unknown'];
const list = (allowed) => z.string().optional().transform((s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined))
  .refine((a) => !a || a.every((x) => allowed === null || allowed.includes(x)), 'Unknown value');

// Dates: ISO with offset, or a datetime-local value ("2026-11-27T14:30") which is read as IST.
const istDate = z.string().optional().transform((s, ctx) => {
  if (!s) return undefined;
  const v = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(s) ? `${s.length === 10 ? `${s}T00:00` : s}+05:30` : s;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) { ctx.addIssue({ code: 'custom', message: 'Invalid date' }); return z.NEVER; }
  return d.toISOString();
});

export const filterSchema = z.object({
  store_id: z.coerce.number().int().positive().optional(),
  from: istDate,
  to: istDate,
  category: list(CATEGORIES),
  action: list(null),
  actor_type: list(ACTOR_TYPES),
  flag: z.enum(['unknown_actor', 'out_of_order', 'outside_deploy_window']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

function parseFilters(req) {
  const r = filterSchema.safeParse(req.query);
  if (!r.success) throw new HttpError(400, 'Invalid filters.', r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  return r.data;
}

// Builds the WHERE clause. Tenant scoping is always applied first and cannot be widened by filters.
export function buildWhere(f, allowedStoreIds) {
  const where = []; const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (allowedStoreIds !== null) where.push(`a.store_id = ANY(${p(allowedStoreIds)}::int[])`);
  if (f.store_id) where.push(`a.store_id = ${p(f.store_id)}`);
  if (f.from) where.push(`a.event_timestamp_utc >= ${p(f.from)}`);
  if (f.to) where.push(`a.event_timestamp_utc <= ${p(f.to)}`);
  if (f.category) where.push(`a.category = ANY(${p(f.category)})`);
  if (f.action) where.push(`a.action = ANY(${p(f.action)})`);
  if (f.actor_type) where.push(`a.actor_type = ANY(${p(f.actor_type)})`);
  if (f.flag) where.push(`${p(f.flag)} = ANY(a.flags)`);
  if (f.q) {
    const like = p(`%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const exact = p(f.q);
    where.push(`(a.resource_name ILIKE ${like} OR a.description ILIKE ${like} OR a.resource_id = ${exact} OR a.actor_name ILIKE ${like})`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

const SELECT = `
  SELECT a.*, s.store_name, s.shop_domain,
         EXTRACT(EPOCH FROM (a.received_at_utc - a.event_timestamp_utc))::int AS delay_seconds
    FROM ml_activities a JOIN ml_stores s ON s.id = a.store_id`;

activitiesRouter.get('/', async (req, res) => {
  const f = parseFilters(req);
  const { sql, params } = buildWhere(f, req.allowedStoreIds);
  const offset = (f.page - 1) * f.limit;
  const [{ rows }, { rows: [{ total }] }] = await Promise.all([
    query(`${SELECT} ${sql} ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT ${f.limit} OFFSET ${offset}`, params),
    query(`SELECT count(*)::int AS total FROM ml_activities a ${sql}`, params),
  ]);
  res.json({ items: rows, page: f.page, limit: f.limit, total, pages: Math.max(1, Math.ceil(total / f.limit)) });
});

activitiesRouter.get('/summary', async (req, res) => {
  const f = parseFilters(req);
  const { sql, params } = buildWhere(f, req.allowedStoreIds);
  const group = (col) => query(`SELECT ${col} AS key, count(*)::int AS n FROM ml_activities a ${sql} GROUP BY 1 ORDER BY 2 DESC`, params);
  const [total, byCategory, byActor, byAction, byStore, last24h] = await Promise.all([
    query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE a.actor_type = 'unknown')::int AS unknown,
                  count(*) FILTER (WHERE 'outside_deploy_window' = ANY(a.flags))::int AS outside_window,
                  max(EXTRACT(EPOCH FROM (a.received_at_utc - a.event_timestamp_utc)))::int AS max_delay_seconds
             FROM ml_activities a ${sql}`, params),
    group('a.category'), group('a.actor_type'), group('a.action'),
    query(`SELECT s.store_name AS key, count(*)::int AS n FROM ml_activities a JOIN ml_stores s ON s.id = a.store_id ${sql} GROUP BY 1 ORDER BY 2 DESC`, params),
    query(`SELECT count(*)::int AS n FROM ml_activities a ${sql ? `${sql} AND` : 'WHERE'} a.event_timestamp_utc > now() - interval '24 hours'`, params),
  ]);
  const queue = await query(
    `SELECT processing_status AS key, count(*)::int AS n FROM ml_deliveries
      WHERE ($1::int[] IS NULL OR store_id = ANY($1::int[])) AND processing_status IN ('pending','processing','failed','dead')
      GROUP BY 1`, [req.allowedStoreIds]);
  const t = total.rows[0];
  res.json({
    total: t.n,
    unknown_actor: t.unknown,
    unknown_actor_pct: t.n ? Math.round((t.unknown / t.n) * 100) : 0,
    outside_deploy_window: t.outside_window,
    max_delay_seconds: t.max_delay_seconds,
    last_24h: last24h.rows[0].n,
    by_category: byCategory.rows, by_actor_type: byActor.rows, by_action: byAction.rows, by_store: byStore.rows,
    queue: Object.fromEntries(queue.rows.map((r) => [r.key, r.n])),
  });
});

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  let s = Array.isArray(v) ? v.join('|') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const ist = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }) : '');

activitiesRouter.get('/export', async (req, res) => {
  const f = parseFilters(req);
  const { sql, params } = buildWhere(f, req.allowedStoreIds);
  const { rows } = await query(`${SELECT} ${sql} ORDER BY a.event_timestamp_utc DESC, a.id DESC LIMIT 10000`, params);
  const cols = [
    ['event_time_ist', (r) => ist(r.event_timestamp_utc)], ['event_time_utc', (r) => r.event_timestamp_utc?.toISOString()],
    ['received_time_ist', (r) => ist(r.received_at_utc)], ['delay_seconds', (r) => r.delay_seconds],
    ['store', (r) => r.store_name], ['shop_domain', (r) => r.shop_domain], ['category', (r) => r.category], ['action', (r) => r.action],
    ['resource_type', (r) => r.resource_type], ['resource_id', (r) => r.resource_id], ['resource_name', (r) => r.resource_name],
    ['description', (r) => r.description], ['actor_type', (r) => r.actor_type],
    ['actor_name', (r) => r.actor_name || (r.actor_type === 'unknown' ? 'Unknown / not supplied by event source' : '')],
    ['actor_source', (r) => r.actor_source], ['source', (r) => r.source], ['surface', (r) => r.surface],
    ['changed_fields', (r) => r.changed_fields], ['diff_status', (r) => r.diff_status], ['flags', (r) => r.flags],
  ];
  const lines = [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map(([, fn]) => csvCell(fn(r))).join(','))];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="activity-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

// Server-Sent Events: pushes {id, store_id} for each new activity the user is allowed to see.
activitiesRouter.get('/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 5000\n\n');
  const onActivity = (a) => { if (canSeeStore(req, a.store_id)) res.write(`event: activity\ndata: ${JSON.stringify(a)}\n\n`); };
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  activityBus.on('activity', onActivity);
  req.on('close', () => { clearInterval(ping); activityBus.off('activity', onActivity); });
});

activitiesRouter.get('/:id', async (req, res) => {
  if (!/^\d{1,18}$/.test(req.params.id)) throw new HttpError(404, 'Activity not found.');
  const { rows: [a] } = await query(
    `${SELECT.replace('FROM ml_activities a', `, d.topic AS delivery_topic, d.delivery_id AS webhook_delivery_id, d.retry_count, d.received_at AS delivery_received_at
       FROM ml_activities a LEFT JOIN ml_deliveries d ON d.id = a.delivery_id`)} WHERE a.id = $1`, [req.params.id]);
  // Same 404 whether it doesn't exist or belongs to a store the user can't see.
  if (!a || !canSeeStore(req, a.store_id)) throw new HttpError(404, 'Activity not found.');
  res.json({ activity: a });
});

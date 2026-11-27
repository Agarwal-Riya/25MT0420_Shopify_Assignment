// Queue worker. Deliveries are stored by the ingestion endpoints and processed here, asynchronously:
// normalize -> resolve actor -> diff against the last snapshot -> write activity -> mark done.
// Failures are retried with exponential backoff; after WORKER_MAX_ATTEMPTS a delivery is "dead"
// (dead-letter) and visible/retryable from the admin API. Claiming uses FOR UPDATE SKIP LOCKED, so
// several worker processes can run side by side without double-processing.
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { pool, query, tx } from '../db.js';
import { log } from '../logger.js';
import { normalizeShopify, normalizeDeployment } from './normalize.js';
import { diffSnapshots, summarizeChanges } from './diff.js';
import { resolveActor, UNKNOWN_ACTOR } from './actor.js';
import { outsideWindow, HIGH_RISK } from './flags.js';

export const activityBus = new EventEmitter();
activityBus.setMaxListeners(1000);

const NOUN = { product: 'Product', collection: 'Collection', discount: 'Discount', theme: 'Theme', inventory_level: 'Inventory', app: 'App' };

function flat(snapshot) {
  return diffSnapshots({}, snapshot || {}).updated;
}

function describe(draft, diffStatus, diff, name, prevSnapshot) {
  const noun = NOUN[draft.resourceType] || draft.resourceType;
  const label = name ? `${noun} "${name}"` : `${noun} ${draft.resourceId ?? ''}`.trim();
  if (draft.resourceType === 'inventory_level') {
    if (diffStatus === 'computed' && diff.changed.length) return `${label}: available ${diff.previous.available ?? '∅'} → ${diff.updated.available ?? '∅'}`;
    if (diffStatus === 'out_of_order') return `${label}: older inventory update arrived late (ignored for current state)`;
    return `${label}: available is now ${draft.snapshot?.available ?? 'unknown'} (previous value not recorded yet)`;
  }
  if (draft.category === 'apps') return 'App uninstalled from this store. Shopify stops sending its webhooks.';
  if (draft.action === 'deployed' || draft.action === 'deploy_failed') {
    const x = draft.extra;
    const msg = x.commit_message ? ` "${String(x.commit_message).split('\n')[0].slice(0, 80)}"` : '';
    const verb = draft.action === 'deployed' ? 'Deployed' : 'Failed to deploy';
    return `${verb} commit ${String(x.commit_sha).slice(0, 7)}${msg} from ${x.branch || 'unknown branch'} to ${label}`
      + (x.files_changed?.length ? ` (${x.files_changed.length} file${x.files_changed.length === 1 ? '' : 's'})` : '');
  }
  switch (diffStatus) {
    case 'created': return `${label} created`;
    case 'deleted': return `${label} deleted`;
    case 'out_of_order': return `${label} ${draft.action}: this update arrived after a newer one, so it was logged but not used as the current state`;
    case 'no_baseline': return `${label} ${draft.action} (first event seen for it: previous values unavailable, baseline captured now)`;
    case 'computed':
      if (draft.action === 'published') return `${label} published (now the live theme)`;
      if (!diff.changed.length) return `${label} ${draft.action} (no change to tracked fields)`;
      return `${label} ${draft.action}: ${summarizeChanges(diff.changed, diff.previous, diff.updated, { ...prevSnapshot, ...draft.snapshot })}`;
    default:
      return `${label} ${draft.action}`;
  }
}

async function notifySlack(activity, storeName) {
  if (!config.slackWebhookUrl || !HIGH_RISK(activity)) return;
  try {
    await fetch(config.slackWebhookUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `:rotating_light: [${storeName}] ${activity.description} — actor: ${activity.actor_name || 'Unknown / not supplied by event source'}` }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) { log.warn('slack alert failed', { error: err.message }); }
}

export async function processDelivery(d) {
  const { rows: [store] } = await query('SELECT * FROM ml_stores WHERE id = $1', [d.store_id]);
  if (!store) throw new Error(`store ${d.store_id} not found`);

  const draft = d.source === 'deployment_pipeline'
    ? normalizeDeployment(d.payload)
    : normalizeShopify(d.topic, d.payload, { triggeredAt: d.triggered_at, receivedAt: d.received_at });
  if (!draft) {
    await query("UPDATE ml_deliveries SET processing_status = 'ignored', processed_at = now(), locked_at = NULL WHERE id = $1", [d.id]);
    return null;
  }

  // Actor first (may call Shopify): never inside the DB transaction.
  let actor;
  if (d.source === 'deployment_pipeline') {
    const x = draft.extra;
    const who = x.triggered_by || x.commit_author?.name || null;
    actor = {
      actor_type: 'deployment_pipeline',
      actor_name: `${draft.surface}${who ? ` (triggered by ${who})` : ''}`,
      actor_id: who,
      actor_source: 'deployment_metadata',
      evidence: { commit_author: x.commit_author, triggered_by: x.triggered_by },
    };
  } else if (draft.category === 'apps') {
    actor = { ...UNKNOWN_ACTOR, note: 'Uninstall events do not identify who uninstalled the app.' };
  } else {
    actor = await resolveActor(store, draft);
  }

  const activity = await tx(async (c) => {
    let prev = null;
    if (draft.resourceId) {
      const r = await c.query(
        'SELECT * FROM ml_snapshots WHERE store_id = $1 AND resource_type = $2 AND resource_id = $3 FOR UPDATE',
        [store.id, draft.resourceType, draft.resourceId]);
      prev = r.rows[0] || null;
    }

    let diffStatus; let diff = { changed: [], previous: null, updated: null }; let writeSnapshot = Boolean(draft.snapshot);
    const flags = [];
    const isOlder = prev?.source_updated_at && draft.sourceUpdatedAt && new Date(draft.sourceUpdatedAt) < new Date(prev.source_updated_at);

    if (draft.category === 'apps') {
      diffStatus = 'not_available'; writeSnapshot = false;
    } else if (draft.action === 'deleted') {
      diffStatus = 'deleted';
      if (prev && !prev.deleted) diff = { changed: [], previous: flat(prev.snapshot), updated: null };
    } else if (isOlder) {
      diffStatus = 'out_of_order'; writeSnapshot = false; flags.push('out_of_order');
    } else if (prev && !prev.deleted) {
      diffStatus = 'computed';
      diff = diffSnapshots(prev.snapshot, draft.snapshot);
    } else if (draft.action === 'created') {
      diffStatus = 'created';
      diff = { changed: [], previous: null, updated: flat(draft.snapshot) };
    } else {
      diffStatus = 'no_baseline';
      diff = { changed: [], previous: null, updated: flat(draft.snapshot) };
    }

    // Discount status changes are reported as activation / deactivation.
    let action = draft.action;
    if (draft.resourceType === 'discount' && diffStatus === 'computed' && diff.changed.includes('status')) {
      action = String(diff.updated.status).toUpperCase() === 'ACTIVE' ? 'activated' : 'deactivated';
    }

    // A late (out-of-order) delivery carries stale values; keep showing the resource's current name.
    const currentName = prev?.snapshot?.title || prev?.snapshot?.name || null;
    const name = (isOlder ? currentName : null) || draft.resourceName || currentName;
    if (actor.actor_type === 'unknown') flags.push('unknown_actor');
    if (draft.category === 'themes' && outsideWindow(draft.eventTime, config.deployWindow)) flags.push('outside_deploy_window');

    if (draft.action === 'deleted' && draft.resourceId) {
      await c.query(
        `INSERT INTO ml_snapshots (store_id, resource_type, resource_id, snapshot, source_updated_at, deleted)
         VALUES ($1, $2, $3, COALESCE($4::jsonb, '{}'::jsonb), $5, TRUE)
         ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE SET deleted = TRUE, source_updated_at = EXCLUDED.source_updated_at, updated_at = now()`,
        [store.id, draft.resourceType, draft.resourceId, prev?.snapshot ? JSON.stringify(prev.snapshot) : null, draft.sourceUpdatedAt]);
    } else if (writeSnapshot && draft.resourceId) {
      await c.query(
        `INSERT INTO ml_snapshots (store_id, resource_type, resource_id, snapshot, source_updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (store_id, resource_type, resource_id) DO UPDATE
           SET snapshot = EXCLUDED.snapshot, source_updated_at = EXCLUDED.source_updated_at, deleted = FALSE, updated_at = now()`,
        [store.id, draft.resourceType, draft.resourceId, JSON.stringify(draft.snapshot), draft.sourceUpdatedAt]);
    }

    const description = describe({ ...draft, action }, diffStatus, diff, name, prev?.snapshot);
    const sourceEventId = d.source === 'deployment_pipeline' ? d.delivery_id : (d.event_id || d.delivery_id);
    const ins = await c.query(
      `INSERT INTO ml_activities
         (store_id, delivery_id, source_event_id, source, surface, resource_type, resource_id, resource_name, category, action,
          description, actor_id, actor_name, actor_type, actor_source, changed_fields, previous_values, updated_values,
          diff_status, flags, event_timestamp_utc, received_at_utc, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       ON CONFLICT (store_id, source, source_event_id) DO NOTHING
       RETURNING *`,
      [store.id, d.id, sourceEventId, d.source, draft.surface, draft.resourceType, draft.resourceId, name, draft.category, action,
        description, actor.actor_id, actor.actor_name, actor.actor_type, actor.actor_source, diff.changed,
        diff.previous ? JSON.stringify(diff.previous) : null, diff.updated ? JSON.stringify(diff.updated) : null,
        diffStatus, flags, draft.eventTime, d.received_at,
        JSON.stringify({ topic: d.topic, webhook_delivery_id: d.delivery_id, shopify_event_id: d.event_id, triggered_at: d.triggered_at,
          actor_note: actor.note ?? null, actor_evidence: actor.evidence ?? null, ...(Object.keys(draft.extra).length ? { deployment: draft.extra } : {}) })]);

    await c.query("UPDATE ml_deliveries SET processing_status = 'done', processed_at = now(), locked_at = NULL, error_summary = NULL WHERE id = $1", [d.id]);
    await c.query('UPDATE ml_stores SET last_event_at = GREATEST(COALESCE(last_event_at, $2), $2) WHERE id = $1', [store.id, d.received_at]);
    if (draft.category === 'apps') {
      await c.query("UPDATE ml_stores SET installation_status = 'uninstalled', disconnected_at = now() WHERE id = $1", [store.id]);
    }
    return ins.rows[0] || null; // null: a different delivery of the same event was already recorded
  });

  if (activity) {
    activityBus.emit('activity', { id: activity.id, store_id: activity.store_id });
    notifySlack(activity, store.store_name);
  }
  return activity;
}

async function claimBatch(limit = 10) {
  const { rows } = await query(
    `UPDATE ml_deliveries SET processing_status = 'processing', locked_at = now()
      WHERE id IN (
        SELECT id FROM ml_deliveries
         WHERE processing_status IN ('pending', 'failed') AND next_attempt_at <= now()
         ORDER BY id
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limit]);
  return rows;
}

async function markFailed(d, err) {
  const attempts = d.retry_count + 1;
  const dead = attempts >= config.worker.maxAttempts;
  const delayMs = config.worker.baseBackoffMs * 2 ** (attempts - 1);
  await query(
    `UPDATE ml_deliveries SET processing_status = $2, retry_count = $3, locked_at = NULL,
            next_attempt_at = now() + make_interval(secs => $4), error_summary = $5
      WHERE id = $1`,
    [d.id, dead ? 'dead' : 'failed', attempts, delayMs / 1000, String(err.message).slice(0, 500)]);
  log[dead ? 'error' : 'warn'](dead ? 'delivery moved to dead-letter' : 'delivery failed, will retry', {
    deliveryId: d.id, topic: d.topic, attempts, error: err.message,
  });
}

export async function runOnce() {
  // Recover deliveries left "processing" by a crashed worker.
  await query("UPDATE ml_deliveries SET processing_status = 'failed', locked_at = NULL WHERE processing_status = 'processing' AND locked_at < now() - interval '5 minutes'");
  let processed = 0;
  for (;;) {
    const batch = await claimBatch();
    if (!batch.length) return processed;
    for (const d of batch) {
      try {
        await processDelivery(d);
      } catch (err) {
        await markFailed(d, err);
      }
      processed++;
    }
  }
}

export async function purgeExpired() {
  const a = await query('DELETE FROM ml_activities WHERE event_timestamp_utc < now() - make_interval(days => $1)', [config.retentionDays]);
  const p = await query(
    `UPDATE ml_deliveries SET payload = NULL WHERE payload IS NOT NULL AND processing_status IN ('done', 'ignored')
       AND received_at < now() - make_interval(days => $1)`, [config.payloadRetentionDays]);
  if (a.rowCount || p.rowCount) log.info('retention purge', { activitiesDeleted: a.rowCount, payloadsCleared: p.rowCount });
}

let timer = null; let running = false; let kicked = false; let lastPurge = 0;
export function kick() {
  if (!config.worker.enabled) return; // e.g. tests, or a separate worker process handles the queue
  kicked = true;
  if (!running) setImmediate(loop);
}
async function loop() {
  if (running) return;
  running = true;
  try {
    do {
      kicked = false;
      await runOnce();
      if (Date.now() - lastPurge > 3600_000) { lastPurge = Date.now(); await purgeExpired(); }
    } while (kicked);
  } catch (err) {
    log.error('worker loop error', { error: err.message });
  } finally {
    running = false;
  }
}
export function startWorker() {
  if (!config.worker.enabled || timer) return;
  timer = setInterval(loop, config.worker.pollMs);
  timer.unref();
  log.info('worker started', { pollMs: config.worker.pollMs });
}
export function stopWorker() { clearInterval(timer); timer = null; }
export { pool };

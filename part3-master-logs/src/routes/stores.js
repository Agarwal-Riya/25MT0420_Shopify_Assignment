import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { encrypt, fingerprint, decrypt } from '../crypto.js';
import { HttpError } from '../errors.js';
import { requireAdmin, canSeeStore } from '../auth.js';
import { requestClientCredentialsToken, storeGraphql } from '../shopify/storeClient.js';
import { WEBHOOK_TOPIC_ENUMS } from '../processing/normalize.js';
import { log } from '../logger.js';

export const storesRouter = express.Router();

const PUBLIC_FIELDS = `id, store_name, shop_domain, installation_status, auth_method, token_reference, granted_scopes,
  connected_at, disconnected_at, last_event_at, (webhook_secret_enc IS NOT NULL) AS has_own_webhook_secret`;

storesRouter.get('/', async (req, res) => {
  const { rows } = await query(
    `SELECT ${PUBLIC_FIELDS},
            (SELECT count(*)::int FROM ml_activities a WHERE a.store_id = s.id) AS activity_count
       FROM ml_stores s WHERE ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY store_name`, [req.allowedStoreIds]);
  res.json({ stores: rows });
});

const connectSchema = z.object({
  store_name: z.string().trim().min(1).max(100),
  shop_domain: z.string().trim().toLowerCase()
    .transform((s) => s.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .transform((s) => (s.endsWith('.myshopify.com') ? s : `${s}.myshopify.com`))
    .refine((s) => /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(s), 'Must be a *.myshopify.com domain'),
  client_id: z.string().trim().min(5).max(200).optional(),
  client_secret: z.string().trim().min(5).max(500).optional(),
  access_token: z.string().trim().min(10).max(500).optional(),
  webhook_secret: z.string().trim().min(5).max(500).optional(),
  register_webhooks: z.boolean().default(true),
}).refine((b) => (b.client_id && b.client_secret) || b.access_token, 'Provide client_id + client_secret (Dev Dashboard app) or access_token (legacy custom app).');

const SHOP_QUERY = `query { shop { name myshopifyDomain } currentAppInstallation { accessScopes { handle } } }`;
const SUBSCRIBE = `mutation Sub($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) { webhookSubscription { id topic } userErrors { field message } } }`;
const LIST_SUBS = `query { webhookSubscriptions(first: 100) { nodes { id topic uri } } }`;
const UNSUBSCRIBE = `mutation Del($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } } }`;

export async function registerWebhooks(store) {
  if (!config.publicUrl.startsWith('https://')) return { skipped: 'PUBLIC_URL (https) is not configured, so Shopify has nowhere to send webhooks.' };
  const uri = `${config.publicUrl}/api/webhooks/shopify`;
  const results = [];
  for (const topic of WEBHOOK_TOPIC_ENUMS) {
    try {
      const d = await storeGraphql(store, SUBSCRIBE, { topic, sub: { uri } }, { attempts: 1 });
      const errs = d.webhookSubscriptionCreate.userErrors;
      results.push({ topic, ok: !errs.length || errs.some((e) => /taken|already/i.test(e.message)), error: errs[0]?.message });
    } catch (err) {
      results.push({ topic, ok: false, error: err.message });
    }
  }
  return { uri, results };
}

// POST /api/stores/connect — register (or re-connect) a store. Credentials are verified against
// Shopify before anything is saved, then encrypted.
storesRouter.post('/connect', requireAdmin, async (req, res) => {
  const r = connectSchema.safeParse(req.body ?? {});
  if (!r.success) throw new HttpError(400, 'Invalid store details.', r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  const b = r.data;

  let token; let expiresIn = null; let authMethod;
  try {
    if (b.client_id) {
      const t = await requestClientCredentialsToken(b.shop_domain, b.client_id, b.client_secret);
      token = t.token; expiresIn = t.expiresIn; authMethod = 'client_credentials';
    } else {
      token = b.access_token; authMethod = 'static_token';
    }
  } catch (err) {
    throw new HttpError(422, `Shopify did not accept these credentials: ${err.message}. Is the app installed on ${b.shop_domain} and in the same organization?`);
  }
  const probe = { shop_domain: b.shop_domain, auth_method: 'static_token', access_token_enc: encrypt(token) };
  let shopInfo;
  try {
    shopInfo = await storeGraphql(probe, SHOP_QUERY);
  } catch (err) {
    throw new HttpError(422, `Connected, but the Admin API call failed: ${err.message}`);
  }
  const scopes = shopInfo.currentAppInstallation.accessScopes.map((s) => s.handle);

  const { rows: [store] } = await query(
    `INSERT INTO ml_stores (store_name, shop_domain, installation_status, auth_method, client_id, client_secret_enc,
                            access_token_enc, token_expires_at, token_reference, webhook_secret_enc, granted_scopes)
     VALUES ($1, $2, 'connected', $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(secs => $7::int) END, $8, $9, $10)
     ON CONFLICT (shop_domain) DO UPDATE SET store_name = EXCLUDED.store_name, installation_status = 'connected',
       auth_method = EXCLUDED.auth_method, client_id = EXCLUDED.client_id, client_secret_enc = EXCLUDED.client_secret_enc,
       access_token_enc = EXCLUDED.access_token_enc, token_expires_at = EXCLUDED.token_expires_at,
       token_reference = EXCLUDED.token_reference, webhook_secret_enc = EXCLUDED.webhook_secret_enc,
       granted_scopes = EXCLUDED.granted_scopes, disconnected_at = NULL
     RETURNING *`,
    [b.store_name, b.shop_domain, authMethod, b.client_id ?? null, b.client_secret ? encrypt(b.client_secret) : null,
      encrypt(token), expiresIn, fingerprint(token), b.webhook_secret ? encrypt(b.webhook_secret) : null, scopes]);
  log.info('store connected', { storeId: store.id, shop: store.shop_domain, authMethod, tokenRef: store.token_reference });

  const webhooks = b.register_webhooks ? await registerWebhooks(store) : { skipped: 'register_webhooks=false' };
  const { rows: [pub] } = await query(`SELECT ${PUBLIC_FIELDS} FROM ml_stores WHERE id = $1`, [store.id]);
  res.status(201).json({ store: pub, shop: shopInfo.shop, webhooks });
});

// POST /api/stores/demo — creates a store without Shopify credentials, for the simulator and demos.
// Disabled unless ALLOW_DEMO_STORES=true. Webhooks for it must be signed with the given webhook_secret.
storesRouter.post('/demo', requireAdmin, async (req, res) => {
  if (process.env.ALLOW_DEMO_STORES !== 'true') throw new HttpError(404, 'Not found.');
  const b = z.object({ store_name: z.string().min(1).max(100), shop_domain: z.string().regex(/^[a-z0-9-]+\.myshopify\.com$/), webhook_secret: z.string().min(16) }).safeParse(req.body ?? {});
  if (!b.success) throw new HttpError(400, 'Invalid demo store.', b.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  const { rows: [store] } = await query(
    `INSERT INTO ml_stores (store_name, shop_domain, auth_method, webhook_secret_enc) VALUES ($1, $2, 'none', $3)
     ON CONFLICT (shop_domain) DO UPDATE SET store_name = EXCLUDED.store_name, webhook_secret_enc = EXCLUDED.webhook_secret_enc,
       installation_status = 'connected' RETURNING id, store_name, shop_domain`,
    [b.data.store_name, b.data.shop_domain, encrypt(b.data.webhook_secret)]);
  res.status(201).json({ store });
});

storesRouter.post('/:id/register-webhooks', requireAdmin, async (req, res) => {
  const { rows: [store] } = await query('SELECT * FROM ml_stores WHERE id = $1', [Number(req.params.id) || 0]);
  if (!store) throw new HttpError(404, 'Store not found.');
  res.json(await registerWebhooks(store));
});

// Disconnect: remove our webhook subscriptions (best effort), wipe credentials, keep history.
storesRouter.post('/:id/disconnect', requireAdmin, async (req, res) => {
  const { rows: [store] } = await query('SELECT * FROM ml_stores WHERE id = $1', [Number(req.params.id) || 0]);
  if (!store) throw new HttpError(404, 'Store not found.');
  let removed = 0; let warning = null;
  if (store.auth_method !== 'none' && store.access_token_enc) {
    try {
      const subs = await storeGraphql(store, LIST_SUBS);
      for (const s of subs.webhookSubscriptions.nodes.filter((n) => config.publicUrl && n.uri?.startsWith(config.publicUrl))) {
        await storeGraphql(store, UNSUBSCRIBE, { id: s.id }, { attempts: 1 });
        removed++;
      }
    } catch (err) { warning = `Could not remove webhook subscriptions: ${err.message}`; }
  }
  await query(
    `UPDATE ml_stores SET installation_status = 'disconnected', disconnected_at = now(), access_token_enc = NULL,
            client_secret_enc = NULL, token_expires_at = NULL, auth_method = 'none' WHERE id = $1`, [store.id]);
  res.json({ ok: true, webhook_subscriptions_removed: removed, warning });
});

export const deliveriesRouter = express.Router();

deliveriesRouter.get('/', requireAdmin, async (req, res) => {
  const status = ['pending', 'failed', 'dead', 'done', 'ignored'].includes(req.query.status) ? req.query.status : 'dead';
  const { rows } = await query(
    `SELECT d.id, d.store_id, s.store_name, d.source, d.topic, d.delivery_id, d.event_id, d.received_at, d.processing_status,
            d.retry_count, d.next_attempt_at, d.error_summary
       FROM ml_deliveries d JOIN ml_stores s ON s.id = d.store_id
      WHERE d.processing_status = $1 ORDER BY d.id DESC LIMIT 200`, [status]);
  res.json({ deliveries: rows });
});

deliveriesRouter.post('/:id/retry', requireAdmin, async (req, res) => {
  const { rowCount } = await query(
    `UPDATE ml_deliveries SET processing_status = 'pending', retry_count = 0, next_attempt_at = now(), error_summary = NULL
      WHERE id = $1 AND processing_status IN ('dead', 'failed')`, [Number(req.params.id) || 0]);
  if (!rowCount) throw new HttpError(409, 'Only failed or dead deliveries can be retried.');
  (await import('../processing/worker.js')).kick();
  res.json({ ok: true });
});

export { canSeeStore, decrypt };

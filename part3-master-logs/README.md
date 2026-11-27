# Part 3: Centralized Master Logs (MVP)

A multi-store activity log. Connected Shopify stores (and a CI/CD pipeline) send events. They're verified, queued, normalized, compared with the previous state, and shown in one dashboard with store, category, action, actor (or explicitly unknown) and IST timestamps.

**Architecture, walkthrough answers and coverage limits:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## What's implemented

- **Stores:** connect / list / disconnect / re-register webhooks. Credentials are verified with Shopify, then stored AES-256-GCM encrypted. Tokens are never returned or logged; only a fingerprint is shown.
- **Ingestion:**
  - One endpoint for all Shopify topics and all stores, with HMAC over the raw body using that store's secret.
  - A signed CI/CD deployment endpoint.
  - Deduplication on webhook id and event id.
- **Queue:** a Postgres-backed queue with retries, exponential backoff and a dead-letter state (with retry from the UI). Stale "processing" rows are recovered.
- **Event types:** products (create, update, delete), inventory levels, collections (create, update, delete), discounts (create, update, delete, plus activated / deactivated), themes (create, update, publish, delete), CI/CD deployments, and app uninstalled.
- **Before/after values:**
  - Taken from per-resource snapshots, shown as a field-level diff.
  - Out-of-order deliveries are flagged and don't overwrite newer state.
  - The first event for a resource is labelled "no baseline" rather than guessed.
- **Actors:** `unknown` unless a source supplies one. Hints come from the Shopify Events API (labelled as correlation) and from CI metadata.
- **Dashboard:**
  - Filters: store, IST date range, category, action, actor type, flag, and search by name / id / description.
  - Pagination, detail view with diff, summary tiles, CSV export, live updates over Server-Sent Events.
  - Flags for theme changes outside the deployment window. Optional Slack alerts for high-risk events.
- **Access control:** admin vs viewer. Viewers see only the stores granted to them, everywhere (tested).
- **Retention:** activities purged after `RETENTION_DAYS`, raw payloads cleared after `PAYLOAD_RETENTION_DAYS`.

**Shopify Admin API version:** `2026-10` · **Scopes:** `read_products`, `read_inventory`, `read_discounts`, `read_themes` (Events API lookups use `read_products`).

## Run locally

```bash
npm install
cp .env.example .env    # fill in DATABASE_URL, JWT_SECRET, ENCRYPTION_KEY, ADMIN_PASSWORD, DEPLOY_WEBHOOK_SECRET; ALLOW_DEMO_STORES=true
npm run migrate && npm run seed && npm run dev
npm run simulate -- http://localhost:3000 admin <ADMIN_PASSWORD>   # sends signed demo events for two stores
npm test                                                             # 14 tests, temporary Postgres
```

## Connect a real development store

1. Use the same Dev Dashboard app as Part 2 (or create one) with the scopes above. Release a version and install it on the store.
2. Deploy this service and set `PUBLIC_URL` (the Render URL) and `SHOPIFY_APP_CLIENT_SECRET` (the app's client secret).
3. In the dashboard, open **Stores → Connect a store** and enter the store name, `your-store.myshopify.com`, the client ID and the client secret. The app verifies them and subscribes the 15 webhook topics to `PUBLIC_URL/api/webhooks/shopify`.
4. Change a product price in Shopify Admin. The activity appears in the dashboard within seconds, live.

## API

All `/api/*` routes except the webhooks need a dashboard session (cookie from `/api/auth/login`).

| Method & path | Purpose |
|---|---|
| `POST /api/auth/login` · `POST /api/auth/logout` · `GET /api/auth/me` | Session |
| `POST /api/stores/connect` (admin) | `{store_name, shop_domain, client_id, client_secret}` or `{…, access_token}`. Verifies, encrypts, subscribes webhooks. |
| `GET /api/stores` | Stores the user may see |
| `POST /api/stores/:id/register-webhooks` · `POST /api/stores/:id/disconnect` (admin) | Manage subscriptions / disconnect |
| `POST /api/webhooks/shopify` | Shopify deliveries (HMAC) |
| `POST /api/webhooks/deployments` | CI/CD events (`X-Deploy-Signature: sha256=…`), see `docs/ci-github-actions.yml` |
| `GET /api/activities` | Filters: `store_id, from, to` (ISO, or `YYYY-MM-DDTHH:mm` read as IST), `category, action, actor_type` (comma lists), `flag, q, page, limit` |
| `GET /api/activities/:id` | Detail with changed fields, before/after, delivery info |
| `GET /api/activities/summary` | Counts by category / actor / action / store, unknown-actor %, queue status |
| `GET /api/activities/export` | CSV of the filtered list (IST and UTC columns; formula-injection safe) |
| `GET /api/activities/stream` | Server-Sent Events for new activities (tenant-filtered) |
| `GET /api/deliveries?status=dead` · `POST /api/deliveries/:id/retry` (admin) | Dead-letter |
| `GET /health` | Database and queue backlog |

The Postman collection is in `postman/`. Redacted sample payloads are in `docs/sample-payloads/`.

## Database

`db/schema.sql`. The main tables:
- `ml_stores`: tenants and encrypted credentials
- `ml_deliveries`: inbox / queue / dead-letter
- `ml_activities`: normalized log
- `ml_snapshots`: last known state, for diffs
- `ml_users` and `ml_user_stores`: dashboard users and store-level access

PostgreSQL was chosen for transactions (snapshot update and activity insert happen atomically), `SKIP LOCKED` for a reliable queue without extra infrastructure, JSONB for variable before/after values, and good indexed filtering.

## Known limitations

See the "What can't be captured" section of the architecture doc. In short:
- Actor identity is partial.
- Pages, blogs, menus and settings aren't implemented.
- Theme file diffs come only from Git.
- The first change to a resource has no "before".
- Missed events (while disconnected) need a reconciliation job (roadmap).

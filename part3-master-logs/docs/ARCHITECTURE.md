# Master Logs: architecture and walkthrough

## Prototype vs. production

| Layer | Prototype (this repo) | Production proposal |
|---|---|---|
| Connected stores | `ml_stores`. Each store is connected on its own with a Dev Dashboard app (client credentials) or a legacy token. Credentials are AES-256-GCM encrypted. | Same model. Use OAuth (authorization code / token exchange) for stores outside the organization. Keep the encryption key in a KMS, not an env var. |
| Event ingestion | `POST /api/webhooks/shopify` (all topics, all stores) and `POST /api/webhooks/deployments` (CI/CD) | Shopify can deliver straight to **Amazon EventBridge** or **Google Pub/Sub** (`uri: arn:…` / `pubsub://…`), which removes the HTTP endpoint as a single point of failure. |
| Queue | `ml_deliveries` used as a Postgres queue: `FOR UPDATE SKIP LOCKED`, retries with backoff, dead-letter state | SQS / Pub/Sub with a dead-letter queue. Separate worker deployment, autoscaled on queue depth. |
| Processing | Worker: verify → normalize → resolve actor → diff with snapshot → write activity | Same steps, run as idempotent consumers. Actor enrichment becomes its own retryable step. |
| Database | Postgres (`ml_*` tables) | Postgres with `ml_activities` partitioned by month. Read replica for the dashboard. Cold archive (S3/Parquet) after the retention period. |
| Dashboard / API | Express + vanilla JS. Filters, detail, summary, CSV, live updates over SSE | Same API, plus SSO (Google Workspace / Okta) and per-store roles. |

```mermaid
flowchart LR
  subgraph Shopify["Connected Shopify stores (N)"]
    S1[Store A] & S2[Store B]
  end
  CI[GitHub Actions / CI<br/>theme deploys]
  S1 & S2 -- "webhooks: products, collections,<br/>discounts, themes, inventory, app" --> IN
  CI -- "signed deployment event" --> IN
  subgraph App["Master Logs service"]
    IN["Ingestion<br/>verify HMAC on raw body<br/>store delivery (dedupe on webhook id)<br/>answer 200 fast"]
    Q[("ml_deliveries<br/>queue + dead-letter")]
    W["Worker<br/>normalize → actor → diff → write"]
    API["Dashboard API<br/>tenant-scoped queries, CSV, SSE"]
    IN --> Q --> W
  end
  W -- "events query (actor hints)" --> S1 & S2
  W --> DB[("Postgres<br/>stores · activities · snapshots · users")]
  API --> DB
  UI[Dashboard browser] <--> API
  W -. "SSE notify" .-> API
```

## Request journey: a merchant edits a product price

1. A staff member changes a price in Shopify Admin. Shopify sends `products/update` to `/api/webhooks/shopify` with `X-Shopify-Shop-Domain`, `X-Shopify-Webhook-Id`, `X-Shopify-Event-Id`, `X-Shopify-Triggered-At` and `X-Shopify-Hmac-Sha256`.
2. **Ingestion** looks the store up by domain, computes the HMAC-SHA256 of the raw bytes with that store's secret (the shared app client secret by default), and compares it in constant time. A failure, or an unknown store, gets 401. On success the delivery is inserted into `ml_deliveries`. `UNIQUE(source, delivery_id)` turns a redelivery into a no-op, and the response is a 200 within milliseconds, inside Shopify's 5-second limit.
3. The **worker** claims the delivery (`SKIP LOCKED`) and works through it:
   - **Normalize:** topic → category / action / resource. It keeps only audit-relevant fields (title, status, vendor, tags, description excerpt, variants' price / compare-at / SKU / inventory).
   - **Actor:** the webhook has no actor, so it's `unknown` unless the Events API supplies one (see below).
   - **Diff:** it loads the last snapshot (`FOR UPDATE`), then:
     - If the payload's `updated_at` is older than the snapshot, the delivery is **out of order**. It's logged and flagged but doesn't overwrite the snapshot.
     - Otherwise it computes field-level before/after values (`variants.<id>.price: 399.00 → 449.00`) and saves the new snapshot.
   - **Write:** inserts the activity with `UNIQUE(store_id, source, source_event_id)`, so two deliveries of one Shopify event (two subscriptions share an Event-Id) produce one record. It then marks the delivery `done` and emits an SSE notification.
4. Errors (database down, a bug) put the delivery in `failed` with exponential backoff. After `WORKER_MAX_ATTEMPTS` it becomes `dead`, shown on the **Dead-letter** page with a Retry button. Nothing is lost, because the verified payload is stored.
5. The **dashboard** queries `/api/activities` with filters. A viewer's allowed store ids are always added to the `WHERE` clause. Times are stored as UTC `timestamptz` and shown in IST. Event time and received time are separate fields, so the delay is visible.

## Event types implemented

| Category | Topics | Before/after |
|---|---|---|
| Products | `products/create`, `products/update`, `products/delete` | Yes, from snapshots (title, status, vendor, type, tags, description excerpt, options, per-variant price / compare-at / SKU / inventory). Deletes show the last known values. |
| Inventory | `inventory_levels/update` | `available` per item × location |
| Collections | `collections/create`, `collections/update`, `collections/delete` | Title, handle, description, sort order, published_at, and smart-collection rules when the payload includes them |
| Discounts | `discounts/create`, `discounts/update`, `discounts/delete` | Title and status. A status change is reported as **activated / deactivated**. |
| Themes and code | `themes/create`, `themes/update`, `themes/publish`, `themes/delete`, plus CI/CD deployment events | Theme name and role. For deployments: commit, branch, author, run URL, files changed. |
| Apps | `app/uninstalled` (marks the store uninstalled) | n/a |

Proposed next (not implemented): pages and blogs/articles (via Events API polling or the online-store topics where available), navigation menus, store settings (`shop/update`), staff, and other apps. Each needs its own event source. See "What can't be captured" below.

## Actor identification

Ordinary resource webhooks **do not say who made the change**, so this system never fills in the store owner. Every activity starts as `unknown`, shown as "Unknown / not supplied by event source", and is improved only by a real source:

- **Shopify Events API (supplement):** for products and collections, the worker queries `events(query: "subject_type:PRODUCT AND created_at:>=…")` and looks for an event on the same resource (`subjectId` = the product's gid) within ±2 minutes. `attributeToApp` with `appTitle` gives actor type **app**. `attributeToUser` with `author` gives **staff**, or "Staff member (name not supplied)" when Shopify doesn't give a name. The match is stored with its evidence and labelled **time-window correlation**: it's a strong hint, not proof. If the lookup fails, the actor stays unknown and the reason is recorded.
- **CI/CD events:** these carry the commit author and the account that triggered the run. The actor type is **deployment_pipeline**, and the person is shown as "triggered by".
- **Our own apps:** changes made through the Part 2 product API could post an `api_integration` event to the same deployment-style endpoint (planned).

Limits: Shopify doesn't expose collaborator accounts as a separate actor type through these APIs, and many event types have no `author`. Staff identity therefore stays partial by design, and the dashboard shows the gap instead of hiding it.

## Theme and code changes: three different paths

| Path | What we can see | Source |
|---|---|---|
| Theme editor (customize) / code editor in Admin | That a theme changed (`themes/update`), its name and role, and when. **Not** which files changed, and not who. | Shopify webhooks |
| Theme asset changes via API / CLI | Same webhook. A full file diff would need snapshotting theme files through the Admin API (`theme.files`) on each update. That's the proposed production supplement, not built here. | Webhooks + Admin API polling |
| Git → CI/CD → `shopify theme push` | Commit SHA, message, author, branch, run URL and **the list of files changed**. The complete source diff lives in Git. | Signed deployment events (`docs/ci-github-actions.yml`) |

The prototype doesn't claim to see every code edit or the full before/after source.

## Walkthrough answers (brief section 3.11)

1. **Onboard / authenticate / disconnect stores.** Each store installs our Dev Dashboard app. An admin enters the client id and secret (client credentials grant: same organization only) or a legacy token. We verify against `shop` and `currentAppInstallation.accessScopes` *before* saving, encrypt everything, keep only a token fingerprint for display, and register webhook subscriptions. Disconnect deletes our subscriptions, wipes the credentials and keeps the history. `app/uninstalled` marks the store automatically. For stores outside the organization, production would use OAuth.
2. **Verify, deduplicate, process.** HMAC over the raw body with a constant-time compare. Store, then process (the queue). Dedupe on `X-Shopify-Webhook-Id` (retries) and `X-Shopify-Event-Id` (multiple subscriptions). Activities are unique per store / source / event id.
3. **Late / out-of-order events.** Shopify doesn't guarantee order. We compare the resource's `updated_at` with the snapshot's. Older events are recorded with an `out_of_order` flag and never overwrite newer state. Event time and received time are stored separately, and the dashboard shows the delay.
4. **No user identity in the webhook.** Show "unknown", then correlate with the Events API (labelled as correlation), CI metadata, or our own instrumentation. Never assume the owner.
5. **Git/CI vs Admin theme changes.** Separate sources (table above). A CI event and a `themes/update` close together in time can be linked in the UI (proposed).
6. **Scaling.**
   - *Ingestion:* stateless, so scale it horizontally, or deliver straight to EventBridge / Pub/Sub.
   - *Processing:* workers scale on queue depth, and `SKIP LOCKED` lets them run in parallel safely.
   - *Storage:* partition activities by month, with composite indexes `(store_id, event_time)`.
   - *Dashboard:* read replica. Offset pagination becomes keyset (cursor) pagination at large volumes.
   - *Shopify API:* actor lookups are rate-limit aware (retries on THROTTLED), and can be batched per store.
7. **Retention and access.**
   - Activities are kept for `RETENTION_DAYS` (default 365, which matches Shopify's own 1-year event retention). Raw payloads are cleared after `PAYLOAD_RETENTION_DAYS` (30).
   - We don't subscribe to customer or order topics, so no customer PII is collected. Staff names are stored only when Shopify supplies them.
   - Admins see all stores. Viewers see only stores granted in `ml_user_stores`; this applies to the list, detail, summary, CSV export and live stream. Exports are limited to authenticated users and their stores.
   - Production adds SSO and an audit of who exported what.

## What can't be captured (honest coverage)

- **Who** changed a resource: partial at best (above).
- Collection **product assignments**: `collections/update` doesn't list membership. The supplement is the `collection.products` count or a diff via the Admin API.
- **Pages, blogs, menus, store settings, staff permissions:** no equivalent resource webhooks are used here. They would need Events API polling, `shop/update`, or are not observable to an app at all (e.g. staff permission changes).
- **Theme file diffs** from the Admin code editor: not available from the webhook.
- Events that happen while a store is disconnected, or after 8 failed deliveries (Shopify removes the subscription), are missed. A periodic reconciliation job comparing `updated_at` through the Admin API would backfill them (roadmap).

-- Master Logs schema (tables prefixed ml_ so they can share a database with other parts). Idempotent.
-- All timestamps are TIMESTAMPTZ (stored in UTC); the dashboard converts to Asia/Kolkata for display.

CREATE TABLE IF NOT EXISTS ml_stores (
  id                   SERIAL PRIMARY KEY,
  store_name           TEXT NOT NULL,
  shop_domain          TEXT NOT NULL UNIQUE,
  installation_status  TEXT NOT NULL DEFAULT 'connected'
                       CHECK (installation_status IN ('connected', 'disconnected', 'uninstalled', 'error')),
  auth_method          TEXT NOT NULL CHECK (auth_method IN ('client_credentials', 'static_token', 'none')),
  client_id            TEXT,
  -- Credentials are encrypted with AES-256-GCM (src/crypto.js); token_reference is a non-secret
  -- fingerprint so operators can tell tokens apart without seeing them.
  client_secret_enc    TEXT,
  access_token_enc     TEXT,
  token_expires_at     TIMESTAMPTZ,
  token_reference      TEXT,
  webhook_secret_enc   TEXT, -- NULL = the shared app secret (same Dev Dashboard app installed on many stores)
  granted_scopes       TEXT[],
  connected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  disconnected_at      TIMESTAMPTZ,
  last_event_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ml_users (
  id             SERIAL PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  display_name   TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tenant authorization: a viewer only sees activity for stores listed here. Admins see all stores.
CREATE TABLE IF NOT EXISTS ml_user_stores (
  user_id   INTEGER NOT NULL REFERENCES ml_users(id) ON DELETE CASCADE,
  store_id  INTEGER NOT NULL REFERENCES ml_stores(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, store_id)
);

-- Inbox / queue. Every verified delivery is stored first and processed asynchronously by the worker,
-- so the webhook endpoint answers Shopify within its 5-second limit. UNIQUE(source, delivery_id)
-- makes redelivery harmless. Status flow: pending -> processing -> done | failed (retry) -> dead.
CREATE TABLE IF NOT EXISTS ml_deliveries (
  id                 BIGSERIAL PRIMARY KEY,
  store_id           INTEGER NOT NULL REFERENCES ml_stores(id),
  source             TEXT NOT NULL CHECK (source IN ('shopify_webhook', 'deployment_pipeline')),
  topic              TEXT NOT NULL,
  delivery_id        TEXT NOT NULL,
  event_id           TEXT,
  triggered_at       TIMESTAMPTZ,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  processing_status  TEXT NOT NULL DEFAULT 'pending'
                     CHECK (processing_status IN ('pending', 'processing', 'done', 'failed', 'dead', 'ignored')),
  retry_count        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at          TIMESTAMPTZ,
  processed_at       TIMESTAMPTZ,
  error_summary      TEXT,
  payload            JSONB,
  UNIQUE (source, delivery_id)
);
CREATE INDEX IF NOT EXISTS ml_deliveries_queue_idx ON ml_deliveries (processing_status, next_attempt_at);

-- Normalized activity records shown in the dashboard.
CREATE TABLE IF NOT EXISTS ml_activities (
  id                   BIGSERIAL PRIMARY KEY,
  store_id             INTEGER NOT NULL REFERENCES ml_stores(id),
  delivery_id          BIGINT REFERENCES ml_deliveries(id),
  source_event_id      TEXT NOT NULL,
  source               TEXT NOT NULL,           -- shopify_webhook | deployment_pipeline
  surface              TEXT,                    -- e.g. "Shopify Admin or API (not distinguishable)", "GitHub Actions"
  resource_type        TEXT NOT NULL,
  resource_id          TEXT,
  resource_name        TEXT,
  category             TEXT NOT NULL,           -- products | collections | discounts | themes | apps | inventory
  action               TEXT NOT NULL,           -- created | updated | deleted | published | deployed | ...
  description          TEXT NOT NULL,
  actor_id             TEXT,
  actor_name           TEXT,
  actor_type           TEXT NOT NULL DEFAULT 'unknown'
                       CHECK (actor_type IN ('staff', 'collaborator', 'app', 'api_integration', 'deployment_pipeline', 'unknown')),
  actor_source         TEXT NOT NULL DEFAULT 'none', -- where attribution came from: none | shopify_events_api | deployment_metadata
  changed_fields       TEXT[] NOT NULL DEFAULT '{}',
  previous_values      JSONB,
  updated_values       JSONB,
  diff_status          TEXT NOT NULL,           -- computed | no_baseline | not_available | out_of_order | deleted | created
  flags                TEXT[] NOT NULL DEFAULT '{}',
  event_timestamp_utc  TIMESTAMPTZ NOT NULL,    -- when it happened (from the source)
  received_at_utc      TIMESTAMPTZ NOT NULL,    -- when we received it
  processed_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata             JSONB NOT NULL DEFAULT '{}',
  UNIQUE (store_id, source, source_event_id)
);
CREATE INDEX IF NOT EXISTS ml_activities_store_time_idx ON ml_activities (store_id, event_timestamp_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS ml_activities_time_idx ON ml_activities (event_timestamp_utc DESC, id DESC);
CREATE INDEX IF NOT EXISTS ml_activities_category_idx ON ml_activities (category, action);
CREATE INDEX IF NOT EXISTS ml_activities_resource_idx ON ml_activities (store_id, resource_type, resource_id);

-- Last known state of each resource, so the next webhook can be diffed against it (before/after values).
CREATE TABLE IF NOT EXISTS ml_snapshots (
  store_id           INTEGER NOT NULL REFERENCES ml_stores(id),
  resource_type      TEXT NOT NULL,
  resource_id        TEXT NOT NULL,
  snapshot           JSONB NOT NULL,
  source_updated_at  TIMESTAMPTZ,
  deleted            BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, resource_type, resource_id)
);

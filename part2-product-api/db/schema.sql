-- Part 2 schema (tables prefixed pm_ so they can share a database with other parts). Idempotent.

-- One row per webhook delivery received. The primary key on Shopify's X-Shopify-Webhook-Id is what
-- makes retried deliveries harmless: the second INSERT conflicts and is skipped.
CREATE TABLE IF NOT EXISTS pm_webhook_deliveries (
  webhook_id    TEXT PRIMARY KEY,
  event_id      TEXT,
  topic         TEXT NOT NULL,
  shop_domain   TEXT NOT NULL,
  api_version   TEXT,
  triggered_at  TIMESTAMPTZ,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The business record: "product X was updated at time T". Unique per (product, updated_at) and per
-- Shopify event id, so neither a retry nor a second subscription to the same topic creates a duplicate.
CREATE TABLE IF NOT EXISTS pm_product_update_events (
  id                  BIGSERIAL PRIMARY KEY,
  webhook_id          TEXT NOT NULL UNIQUE REFERENCES pm_webhook_deliveries(webhook_id),
  event_id            TEXT UNIQUE,
  shop_domain         TEXT NOT NULL,
  product_id          BIGINT NOT NULL,
  product_gid         TEXT NOT NULL,
  title               TEXT,
  status              TEXT,
  vendor              TEXT,
  variant_count       INTEGER,
  product_updated_at  TIMESTAMPTZ NOT NULL,
  -- Only non-personal product fields are kept (see routes/webhooks.js).
  summary             JSONB NOT NULL,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shop_domain, product_id, product_updated_at)
);

CREATE INDEX IF NOT EXISTS pm_product_update_events_product_idx ON pm_product_update_events (product_id, product_updated_at DESC);

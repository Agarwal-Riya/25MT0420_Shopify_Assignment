# Part 2: Shopify Product Management API

Node.js 22 + Express 5 backend for one development store, using the **Shopify Admin GraphQL API, version `2026-10`** (latest stable). It covers product listing, creation, updates (including inventory) and a verified, idempotent `products/update` webhook.

## Endpoints

All `/api/products*` and `/api/product-events` requests need the header `X-API-Key: <API_KEY>`. The webhook is authenticated by Shopify's HMAC instead.

| Endpoint | Behaviour |
|---|---|
| `GET /api/products?limit=10&status=active&cursor=…&q=tee&vendor=Acme` | Returns id, title, description (text + HTML), status, vendor, type, tags, inventory and variants (id, title, SKU, price, compare-at price, inventory, options). Cursor pagination: pass back `pageInfo.nextCursor`. `limit` is 1–25 to keep the query cost well under 1,000 points. `status` is `active`, `draft` or `archived`. `q` is a title search and `vendor` an exact vendor (bonus: search with filters). Responses are cached for 30 s (`X-Cache: HIT/MISS`), and the cache is cleared on any write or webhook. |
| `POST /api/products` | Body: `title`, `description` or `descriptionHtml`, `vendor`, `productType`, `tags`, `status`, `locationId?`, `variants[]` with `options` (e.g. `{"Size":"M"}`), `price`, `compareAtPrice`, `sku`, `inventoryQuantity`. Creates the product, options, all variants and starting stock at a location in **one `productSet` call**. 201 → product. |
| `PUT /api/products/:id` | `:id` is numeric or a URL-encoded gid. Body: any of `title, description, vendor, productType, tags, status`; `variants[]` `{id, price, compareAtPrice, sku}`; `inventory[]` `{variantId, quantity, locationId?, expectedQuantity?}`. The response lists the steps `applied`, plus the inventory changes (delta, quantity after). |
| `POST /api/webhooks/products-update` | Verifies the HMAC over the raw body, validates topic, shop and payload, and records the event once (see below). |
| `GET /api/product-events?productId=` | Reads back the recorded webhook events |
| `GET /health` | Database check, API version, shop |

Errors are JSON `{error, details?}`:
- **400:** validation, with per-field details.
- **401:** missing or invalid API key, or an invalid webhook signature.
- **404:** product not found.
- **409:** inventory changed concurrently.
- **422:** Shopify `userErrors` or a variant that isn't on this product.
- **502/503:** Shopify unreachable or rate-limited (503 includes `Retry-After`).

## GraphQL operations

All are in [`src/shopify/operations.js`](src/shopify/operations.js):

`ListProducts` (`products`), `GetProduct`, `DefaultLocation` (`locations`), `CreateProduct` (`productSet`), `UpdateProduct` (`productUpdate`), `UpdateVariants` (`productVariantsBulkUpdate`), `InventoryLevel` (`inventoryItem.inventoryLevel`), `TrackInventory` (`inventoryItemUpdate`), `ActivateInventory` (`inventoryActivate @idempotent`), `SetInventory` (`inventorySetQuantities @idempotent`), `ShopInfo`, `RegisterWebhook` (`webhookSubscriptionCreate`).

## Inventory: why it isn't "just a product field"

In Shopify, each variant has an **InventoryItem**. Stock is an **InventoryLevel** = inventory item × **location**, with named quantities (`available`, `on_hand`, …). So `PUT` does this:

1. Reads the variant's inventory item and its current `available` at the chosen location (default: `SHOPIFY_LOCATION_ID`, or the store's first active location).
2. Turns tracking on if needed (`inventoryItemUpdate`). If the item isn't stocked at that location yet, it calls `inventoryActivate` first.
3. Calls `inventorySetQuantities` with `name: "available"`, `reason: "correction"` and a `referenceDocumentUri` pointing at our request id. Two version-specific details:
   - **`changeFromQuantity`** (compare-and-set): mandatory since 2026-04. It's the caller's `expectedQuantity` if given, otherwise the value we just read. If someone else changed the stock in between, Shopify refuses and we return **409**.
   - **`@idempotent(key: …)`**: required since 2026-04. One key per logical change, reused on retries, so a retried request can't apply twice.

`inventorySetQuantities` (absolute) fits "set the stock to N". If another system owns the stock, `inventoryAdjustQuantities` (deltas) is the better choice.

## Authentication, scopes and secrets

- **App type:** apps created in the **Dev Dashboard** (the only option for new custom apps since 1 Jan 2026) get tokens through the **client credentials grant**: `POST https://{shop}/admin/oauth/access_token` with `grant_type=client_credentials`, client id and client secret. Tokens last about 24 h (`expires_in: 86399`) and there's no refresh token. `src/shopify/auth.js` caches the token, renews it 60 s before expiry, and fetches a fresh one once if Shopify returns 401. A static token from a legacy custom app also works (`SHOPIFY_ADMIN_ACCESS_TOKEN`).
- **Scopes (minimum):** `read_products`, `write_products`, `read_inventory`, `write_inventory`, `read_locations`. `npm run shopify:check` prints the granted scopes and anything missing.
- **Secrets:** environment variables only (`.env.example` lists the names). Logs go through a redactor that drops token, secret, key and HMAC fields. Webhook payloads are stored as a product summary only.

## Reliability

- **Throttling:** a GraphQL `THROTTLED` response waits `(requestedCost − currentlyAvailable) / restoreRate` seconds. HTTP 429 honours `Retry-After`. Both retry, even for mutations, because throttled requests are never executed.
- **Transient errors** (5xx, network, timeouts) use exponential backoff with jitter, up to 5 attempts, **but only for safe operations**: queries, field-setting mutations (`productUpdate`, `productVariantsBulkUpdate`), and inventory mutations protected by an idempotency key. `productSet` is not retried after an ambiguous failure, because it could create the product twice. The API returns 502 and says the create may or may not have happened.
- **Multi-step updates:** `PUT` touches three Shopify resources, which can't share one transaction. Steps run in order. If one fails, the error says which earlier steps were already applied.

## Webhook: verification and duplicate protection

1. Mounted **before** the JSON parser. The HMAC-SHA256 of the raw bytes, keyed with the app's **client secret**, is compared in constant time with `X-Shopify-Hmac-Sha256`. A mismatch gets 401.
2. `X-Shopify-Topic` must be `products/update` and `X-Shopify-Shop-Domain` must be our store. The payload is validated with zod.
3. In one transaction:
   - Insert into `pm_webhook_deliveries` (PK = `X-Shopify-Webhook-Id`). A conflict means a retry → 200 `duplicate: true`.
   - Insert into `pm_product_update_events`, which is unique on Shopify **event id** (one merchant action delivered to two subscriptions) and on **product + `updated_at`** (the same change). A conflict → 200 `duplicate: true`.

   We always answer 200 for duplicates so Shopify stops retrying. Database errors return 500 so Shopify *does* retry later.

## Setup

```bash
npm install
cp .env.example .env           # fill in, see below
npm run migrate
npm run shopify:check          # verifies credentials and scopes against the store
npm run dev                    # http://localhost:3000
npm test                       # 20 tests: real Postgres + a fake Shopify (throttling, retries, CAS, idempotency, HMAC, dedupe)
```

`.env` needs `DATABASE_URL`, `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` and `API_KEY`.

**Receiving real webhooks:** deploy (Render), then run `npm run shopify:register-webhook -- https://<your-app>.onrender.com`. Edit a product in Shopify Admin and check `GET /api/product-events`. Without a deployment, `npm run webhook:send-test -- http://localhost:3000 same-id` sends a correctly signed delivery. Send it twice with the same id to see the duplicate response.

**Testing:** import `postman/shopify-product-api.postman_collection.json`, set `baseUrl`, `apiKey` and `shopifyClientSecret`, then run **Create product** first (it stores the product and variant ids for the update requests). The webhook request signs itself in a pre-request script.

## Folder structure

```
src/
  app.js, server.js, config.js, db.js, logger.js, errors.js, cache.js, validation.js
  shopify/  auth.js (token), client.js (GraphQL + retries), operations.js (all GraphQL), products.js (service)
  routes/   products.js, webhooks.js, events.js
db/schema.sql · scripts/ (migrate, check, register webhook, send test webhook) · test/ · postman/
```

## Known limitations

- Variants beyond 10 per product are counted (`variantsCount`) but not listed by `GET /api/products`. `GET` by id isn't exposed, though the service reads up to 100 variants internally.
- `tags` in `PUT` replaces the whole tag list, which is Shopify's behaviour.
- Bulk operations and a background retry queue are not implemented in Part 2. Part 3 has a full queue with dead-letter handling.

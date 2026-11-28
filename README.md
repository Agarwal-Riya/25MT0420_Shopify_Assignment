# Shopify Technical Assignment

**Riya Agarwal** · Admission no. 25MT0420 · GitHub [Agarwal-Riya](https://github.com/Agarwal-Riya)

| Part | Folder | Status |
|---|---|---|
| 1. Theme section: products / collections / articles / pages slider | [`part1-theme/`](part1-theme/README.md) | Complete. Theme Check clean, slider tested in headless Chrome. |
| 2. Product management API (Node.js + GraphQL Admin API) | [`part2-product-api/`](part2-product-api/README.md) | Complete. 20 automated tests, Postman collection. |
| 3. Centralized master logs (multi-store) | [`part3-master-logs/`](part3-master-logs/README.md) · [architecture](part3-master-logs/docs/ARCHITECTURE.md) | MVP: 15 webhook topics + CI/CD events, dashboard, 14 tests |

## Live demo

| What | URL | Access |
|---|---|---|
| Development store (Part 1 section on the home page) | https://riya-pep-dev.myshopify.com | Storefront password shared in the submission email |
| Part 2 product API | https://pep-shopify-product-api.onrender.com/health | `X-API-Key` shared in the submission email |
| Part 3 Master Logs dashboard | https://pep-shopify-master-logs.onrender.com | user `admin`, password shared in the submission email |

The free Render services sleep when idle. The first request can take about 50 seconds.

**Screenshots** are in [`screenshots/`](screenshots/):
- Part 1: all four content types, desktop and mobile, slider before and after clicking ›
- Part 3: activity list, change detail with before/after values, connected store

**Shopify Admin API version:** `2026-10` (latest stable), set by `SHOPIFY_API_VERSION`.
**Auth:** Dev Dashboard app with the **client credentials grant**. Since 1 Jan 2026, new custom apps can't be created in the store admin.

| Scope | Used by |
|---|---|
| `read_products`, `write_products` | Part 2 list / create / update; Part 3 product and collection webhooks and Events API lookups |
| `read_inventory`, `write_inventory` | Part 2 inventory; Part 3 `inventory_levels/update` |
| `read_locations` | Part 2 default location |
| `read_discounts` | Part 3 discount webhooks |
| `read_themes` | Part 3 theme webhooks |

No credentials are committed. Each Node project has a `.env.example` with variable names only.

## Setup guide

### 1. Development store and app (Shopify Dev Dashboard)
1. Go to **dev.shopify.com**, then **Stores → Create store** and pick a **development store**.
2. Add test content:
   - 4–6 products: images, prices, one with a compare-at price, one sold out.
   - 2–3 collections.
   - A blog with 3 articles that have images.
   - 3 pages: About, Contact, FAQ.
3. Go to **Apps → Create app**, name it e.g. "PEP Assignment", then open **Versions → Create version**:
   - **Access scopes:** paste the scopes from the table above.
   - **App URL:** `https://shopify.dev/apps/default-app-home`
   - **Release** the version.
4. On the app's page, click **Install app** and choose your development store. The store and app must be in the same organization.
5. From the app's **Settings**, copy the **Client ID** and **Client secret** into environment variables. Never commit them.

### 2. Part 1: theme
Follow [`part1-theme/README.md`](part1-theme/README.md): add the files in **Edit code**, create the two metafield definitions, add the section with each content type, and take desktop and mobile screenshots.

### 3. Parts 2 and 3: deploy (Render free tier + Postgres)
Both services can use the same Postgres database, because tables are prefixed `pm_` and `ml_`. A Supabase or Neon free database works; use the Supabase **Session pooler** URI.

- **Render → New → Blueprint** with this repo uses [`render.yaml`](render.yaml), which creates both services. Alternatively, create two **Web Services** with **Root Directory** `part2-product-api` and `part3-master-logs`, build `npm ci --omit=dev`, start `npm start`, and health check `/health`.
- **Part 2 env:** `DATABASE_URL`, `DATABASE_SSL=true`, `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `API_KEY`, `NODE_ENV=production`.
- **Part 3 env:**
  - `DATABASE_URL`, `DATABASE_SSL=true`, `NODE_ENV=production`
  - `PUBLIC_URL` = its own Render URL
  - `JWT_SECRET` and `ENCRYPTION_KEY`: both random 64-hex
  - `SHOPIFY_APP_CLIENT_SECRET` = the app's client secret
  - `DEPLOY_WEBHOOK_SECRET`
  - `ADMIN_USERNAME`, `ADMIN_PASSWORD`
  - `ALLOW_DEMO_STORES=true`, only while demoing with the simulator
- **Part 2 webhook:** run `npm run shopify:register-webhook -- https://<part2>.onrender.com` locally with the Part 2 `.env`.
- **Part 3 store:** log in to the dashboard, go to **Stores → Connect a store**, and enter the store domain, client ID and secret. The 15 webhook topics are subscribed automatically.

### 4. Demo script
- **Part 2 (Postman):** run *Create product* → *Update inventory* (watch the `delta`) → *stale expectedQuantity* (409). Then edit the product in Shopify Admin, and `GET /api/product-events` shows the webhook recorded once.
- **Part 3:**
  1. Change a product price and a discount's status in Shopify Admin. Both appear in the dashboard within seconds, with before/after values. The actor is "Unknown / not supplied by event source", or a correlated staff/app name.
  2. Run `npm run simulate` to show two stores, a duplicate delivery, an out-of-order delivery and a CI/CD deployment.

## Assumptions

- **One store** for Part 2, configured by env. Part 3 is multi-store by design.
- **Webhook signatures** use the app's client secret, as Shopify documents for HTTPS webhooks.
- **Part 3 coverage:**
  - Implemented: product, inventory, collection, discount, theme and app-uninstall events, plus CI/CD events.
  - Proposed, not implemented: pages, blogs, navigation, settings and staff. See the architecture doc for why each needs a different source.
- **Actor identity:** never assumed. "Unknown" is shown unless a source supplies it.

## Repository layout

```
part1-theme/        sections/, snippets/, assets/, templates/index.json.example, dev-preview/ (render + browser tests)
part2-product-api/  Node API, db/schema.sql, postman/, test/
part3-master-logs/  Node service + dashboard (public/), db/schema.sql, docs/ (architecture, CI workflow, sample payloads), postman/, test/
render.yaml         Render blueprint for parts 2 and 3
```

## AI use

Built with Claude in one session. I set the direction and reviewed and tested the work, including deploying and checking it on a real store. The full transcript is submitted alongside this repository.

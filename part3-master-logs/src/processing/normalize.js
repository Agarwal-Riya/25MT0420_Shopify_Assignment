// Turns a raw delivery (Shopify webhook or deployment event) into a normalized activity draft plus
// the snapshot of the resource's new state (used to compute before/after values next time).
// Only fields that matter for an audit trail are kept in snapshots: no customer or personal data.

const MAX_TEXT = 500;
const trimText = (s) => (typeof s === 'string' && s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s ?? null);
const stripHtml = (s) => (typeof s === 'string' ? s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : s ?? null);

// Webhook topics this prototype handles (X-Shopify-Topic values).
export const SUPPORTED_TOPICS = {
  'products/create': { category: 'products', resource: 'product', action: 'created' },
  'products/update': { category: 'products', resource: 'product', action: 'updated' },
  'products/delete': { category: 'products', resource: 'product', action: 'deleted' },
  'inventory_levels/update': { category: 'inventory', resource: 'inventory_level', action: 'inventory_changed' },
  'collections/create': { category: 'collections', resource: 'collection', action: 'created' },
  'collections/update': { category: 'collections', resource: 'collection', action: 'updated' },
  'collections/delete': { category: 'collections', resource: 'collection', action: 'deleted' },
  'discounts/create': { category: 'discounts', resource: 'discount', action: 'created' },
  'discounts/update': { category: 'discounts', resource: 'discount', action: 'updated' },
  'discounts/delete': { category: 'discounts', resource: 'discount', action: 'deleted' },
  'themes/create': { category: 'themes', resource: 'theme', action: 'created' },
  'themes/update': { category: 'themes', resource: 'theme', action: 'updated' },
  'themes/publish': { category: 'themes', resource: 'theme', action: 'published' },
  'themes/delete': { category: 'themes', resource: 'theme', action: 'deleted' },
  'app/uninstalled': { category: 'apps', resource: 'app', action: 'uninstalled' },
};

// GraphQL enum names used when registering subscriptions.
export const WEBHOOK_TOPIC_ENUMS = Object.keys(SUPPORTED_TOPICS).map((t) => t.replace('/', '_').toUpperCase());

function productSnapshot(p) {
  return {
    title: p.title ?? null,
    status: p.status ?? null,
    vendor: p.vendor ?? null,
    product_type: p.product_type ?? null,
    handle: p.handle ?? null,
    tags: p.tags ?? null,
    description: trimText(stripHtml(p.body_html)),
    options: (p.options || []).map((o) => `${o.name}: ${(o.values || []).join(', ')}`),
    image_count: Array.isArray(p.images) ? p.images.length : undefined,
    variants: Object.fromEntries((p.variants || []).map((v) => [String(v.id), {
      title: v.title ?? null,
      sku: v.sku ?? null,
      price: v.price ?? null,
      compare_at_price: v.compare_at_price ?? null,
      inventory_quantity: v.inventory_quantity ?? null,
    }])),
  };
}

function collectionSnapshot(c) {
  return {
    title: c.title ?? null,
    handle: c.handle ?? null,
    description: trimText(stripHtml(c.body_html)),
    sort_order: c.sort_order ?? null,
    published_at: c.published_at ?? null,
    // Present for smart (automated) collections only.
    ...(c.rules ? { rules: c.rules.map((r) => `${r.column} ${r.relation} ${r.condition}`), disjunctive: c.disjunctive ?? null } : {}),
  };
}

const discountSnapshot = (d) => ({ title: d.title ?? null, status: d.status ?? null });

const themeSnapshot = (t) => ({ name: t.name ?? null, role: t.role ?? null, theme_store_id: t.theme_store_id ?? null, previewable: t.previewable ?? null });

const gidTail = (gid) => (typeof gid === 'string' ? gid.split('/').pop() : null);

/**
 * @returns {{ category, action, resourceType, resourceId, resourceName, snapshot, sourceUpdatedAt,
 *             eventTime, surface, describe(diff) , extra }}
 */
export function normalizeShopify(topic, payload, { triggeredAt, receivedAt }) {
  const meta = SUPPORTED_TOPICS[topic];
  if (!meta) return null;
  const fallbackTime = triggeredAt || receivedAt;
  const base = {
    category: meta.category,
    action: meta.action,
    resourceType: meta.resource,
    surface: 'Shopify Admin or Admin API (webhook does not say which)',
    extra: {},
  };

  switch (meta.resource) {
    case 'product': {
      const deleted = meta.action === 'deleted';
      return {
        ...base,
        resourceId: String(payload.id),
        resourceName: payload.title ?? null,
        snapshot: deleted ? null : productSnapshot(payload),
        sourceUpdatedAt: deleted ? fallbackTime : payload.updated_at || fallbackTime,
        eventTime: deleted ? fallbackTime : (meta.action === 'created' ? payload.created_at : payload.updated_at) || fallbackTime,
        gid: payload.admin_graphql_api_id || `gid://shopify/Product/${payload.id}`,
      };
    }
    case 'inventory_level': {
      return {
        ...base,
        resourceId: `${payload.inventory_item_id}@${payload.location_id}`,
        resourceName: `Inventory item ${payload.inventory_item_id} at location ${payload.location_id}`,
        snapshot: { available: payload.available ?? null },
        sourceUpdatedAt: payload.updated_at || fallbackTime,
        eventTime: payload.updated_at || fallbackTime,
        gid: null,
      };
    }
    case 'collection': {
      const deleted = meta.action === 'deleted';
      return {
        ...base,
        resourceId: String(payload.id),
        resourceName: payload.title ?? null,
        snapshot: deleted ? null : collectionSnapshot(payload),
        sourceUpdatedAt: deleted ? fallbackTime : payload.updated_at || fallbackTime,
        eventTime: deleted ? fallbackTime : payload.updated_at || fallbackTime,
        gid: payload.admin_graphql_api_id || `gid://shopify/Collection/${payload.id}`,
      };
    }
    case 'discount': {
      const deleted = meta.action === 'deleted';
      return {
        ...base,
        resourceId: gidTail(payload.admin_graphql_api_id) ?? String(payload.id ?? ''),
        resourceName: payload.title ?? null,
        snapshot: deleted ? null : discountSnapshot(payload),
        sourceUpdatedAt: payload.updated_at || fallbackTime,
        eventTime: (deleted ? payload.deleted_at : payload.updated_at) || fallbackTime,
        gid: payload.admin_graphql_api_id ?? null,
      };
    }
    case 'theme': {
      const deleted = meta.action === 'deleted';
      return {
        ...base,
        resourceId: String(payload.id),
        resourceName: payload.name ?? null,
        snapshot: deleted ? null : themeSnapshot(payload),
        sourceUpdatedAt: payload.updated_at || fallbackTime,
        eventTime: (meta.action === 'created' ? payload.created_at : payload.updated_at) || fallbackTime,
        gid: payload.admin_graphql_api_id ?? null,
        surface: 'Shopify Admin, theme editor, CLI or API (webhook does not say which)',
      };
    }
    case 'app':
      return {
        ...base,
        resourceId: 'master-logs-app',
        resourceName: 'Master Logs app',
        snapshot: null,
        sourceUpdatedAt: fallbackTime,
        eventTime: fallbackTime,
        gid: null,
      };
    default:
      return null;
  }
}

// Deployment events from CI/CD (e.g. a GitHub Actions step after `shopify theme push`).
export function normalizeDeployment(p) {
  return {
    category: 'themes',
    action: p.status === 'failed' ? 'deploy_failed' : 'deployed',
    resourceType: 'theme',
    resourceId: p.theme_id ? String(p.theme_id) : null,
    resourceName: p.theme_name || (p.theme_id ? `Theme ${p.theme_id}` : 'Unknown theme'),
    snapshot: { commit_sha: p.commit_sha, branch: p.branch ?? null, repository: p.repository ?? null },
    sourceUpdatedAt: p.deployed_at,
    eventTime: p.deployed_at,
    surface: p.pipeline || 'CI/CD pipeline',
    gid: null,
    extra: {
      commit_sha: p.commit_sha,
      commit_message: p.commit_message ?? null,
      branch: p.branch ?? null,
      repository: p.repository ?? null,
      run_url: p.run_url ?? null,
      environment: p.environment ?? null,
      files_changed: Array.isArray(p.files_changed) ? p.files_changed.slice(0, 200) : [],
      commit_author: p.commit_author ?? null,
      triggered_by: p.triggered_by ?? null,
    },
  };
}

// Every GraphQL query and mutation the app sends to the Shopify Admin API (version in config.js, 2026-10).

const VARIANT_FIELDS = `
  id
  title
  sku
  price
  compareAtPrice
  inventoryQuantity
  selectedOptions { name value }
`;

const PRODUCT_FIELDS = `
  id
  legacyResourceId
  title
  handle
  description
  descriptionHtml
  status
  vendor
  productType
  tags
  createdAt
  updatedAt
  totalInventory
  variantsCount { count }
`;

// Cursor pagination. Variants are capped per product to keep the query cost well under the
// 1,000-point single-query limit (25 products x 10 variants); variantsCount tells the client if more exist.
export const PRODUCTS_QUERY = `
query ListProducts($first: Int!, $after: String, $query: String) {
  products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ${PRODUCT_FIELDS}
      variants(first: 10) { nodes { ${VARIANT_FIELDS} } }
    }
  }
}`;

export const PRODUCT_QUERY = `
query GetProduct($id: ID!) {
  product(id: $id) {
    ${PRODUCT_FIELDS}
    variants(first: 100) {
      nodes {
        ${VARIANT_FIELDS}
        inventoryItem { id tracked }
      }
    }
  }
}`;

export const DEFAULT_LOCATION_QUERY = `
query DefaultLocation {
  locations(first: 1, query: "active:true") { nodes { id name } }
}`;

// Creates the product, its options, all variants and their starting stock at a location in one
// atomic call. productCreate alone only makes the first variant; productSet is Shopify's supported
// way to create a product with its full variant set.
export const PRODUCT_SET_MUTATION = `
mutation CreateProduct($input: ProductSetInput!) {
  productSet(synchronous: true, input: $input) {
    product {
      ${PRODUCT_FIELDS}
      variants(first: 100) { nodes { ${VARIANT_FIELDS} inventoryItem { id tracked } } }
    }
    userErrors { field message code }
  }
}`;

export const PRODUCT_UPDATE_MUTATION = `
mutation UpdateProduct($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product { id }
    userErrors { field message }
  }
}`;

// Price, compare-at price and SKU live on the variant / its inventory item, not on the product.
export const VARIANTS_BULK_UPDATE_MUTATION = `
mutation UpdateVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price compareAtPrice sku }
    userErrors { field message code }
  }
}`;

// Inventory is a separate resource: InventoryItem (one per variant) x Location = InventoryLevel.
export const INVENTORY_LEVEL_QUERY = `
query InventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
  inventoryItem(id: $inventoryItemId) {
    id
    tracked
    inventoryLevel(locationId: $locationId) {
      id
      quantities(names: ["available"]) { name quantity }
    }
  }
}`;

export const INVENTORY_ITEM_TRACK_MUTATION = `
mutation TrackInventory($id: ID!) {
  inventoryItemUpdate(id: $id, input: { tracked: true }) {
    inventoryItem { id tracked }
    userErrors { field message }
  }
}`;

// Stocks an item at a location it isn't stocked at yet. @idempotent is required from 2026-04.
export const INVENTORY_ACTIVATE_MUTATION = `
mutation ActivateInventory($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
  inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: 0) @idempotent(key: $idempotencyKey) {
    inventoryLevel { id quantities(names: ["available"]) { name quantity } }
    userErrors { field message }
  }
}`;

// Absolute set with compare-and-set: changeFromQuantity is the quantity we expect Shopify to have now
// (required since 2026-04; null would opt out, which we don't do). The idempotency key makes retries safe.
export const INVENTORY_SET_MUTATION = `
mutation SetInventory($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup {
      reason
      referenceDocumentUri
      changes { name delta quantityAfterChange item { id } location { id } }
    }
    userErrors { field message code }
  }
}`;

export const SHOP_QUERY = `
query ShopInfo {
  shop { name myshopifyDomain }
  currentAppInstallation { accessScopes { handle } }
}`;

export const WEBHOOK_SUBSCRIPTION_CREATE = `
mutation RegisterWebhook($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
    webhookSubscription { id topic uri }
    userErrors { field message }
  }
}`;

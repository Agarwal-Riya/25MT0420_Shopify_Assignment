// Product operations against the Shopify Admin GraphQL API.
import { shopifyGraphql, newIdempotencyKey } from './client.js';
import * as ops from './operations.js';
import { config } from '../config.js';
import { HttpError, ShopifyNotFoundError, ShopifyUserError } from '../errors.js';
import { log } from '../logger.js';

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function descriptionHtml(input) {
  if (input.descriptionHtml !== undefined) return input.descriptionHtml;
  if (input.description !== undefined) return input.description.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  return undefined;
}
// Values inside Shopify search syntax are quoted; quotes and backslashes are escaped.
const searchValue = (v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function mapProduct(p) {
  return {
    id: p.id,
    legacyId: p.legacyResourceId,
    title: p.title,
    handle: p.handle,
    description: p.description,
    descriptionHtml: p.descriptionHtml,
    status: p.status,
    vendor: p.vendor,
    productType: p.productType,
    tags: p.tags,
    totalInventory: p.totalInventory,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    variantsCount: p.variantsCount?.count ?? p.variants?.nodes?.length,
    variants: (p.variants?.nodes || []).map((v) => ({
      id: v.id,
      title: v.title,
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      inventoryQuantity: v.inventoryQuantity,
      options: Object.fromEntries((v.selectedOptions || []).map((o) => [o.name, o.value])),
      ...(v.inventoryItem ? { inventoryItemId: v.inventoryItem.id, inventoryTracked: v.inventoryItem.tracked } : {}),
    })),
  };
}

// ---------- GET /api/products ----------
export async function listProducts({ limit, cursor, status, q, vendor }) {
  const terms = [];
  if (status) terms.push(`status:${status}`);
  if (vendor) terms.push(`vendor:${searchValue(vendor)}`);
  if (q) terms.push(`title:${searchValue(`*${q}*`)}`);
  const data = await shopifyGraphql(ops.PRODUCTS_QUERY,
    { first: limit, after: cursor || null, query: terms.join(' AND ') || null },
    { name: 'products' });
  return {
    products: data.products.nodes.map(mapProduct),
    pageInfo: { hasNextPage: data.products.pageInfo.hasNextPage, nextCursor: data.products.pageInfo.endCursor },
  };
}

export async function getProduct(id) {
  const data = await shopifyGraphql(ops.PRODUCT_QUERY, { id }, { name: 'product' });
  if (!data.product) throw new ShopifyNotFoundError('Product');
  return data.product;
}

let defaultLocation = null;
export async function getDefaultLocationId() {
  if (config.shopify.defaultLocationId) return config.shopify.defaultLocationId;
  if (defaultLocation) return defaultLocation;
  const data = await shopifyGraphql(ops.DEFAULT_LOCATION_QUERY, {}, { name: 'locations' });
  defaultLocation = data.locations.nodes[0]?.id;
  if (!defaultLocation) throw new HttpError(422, 'The store has no active location to hold inventory.');
  return defaultLocation;
}

// ---------- POST /api/products ----------
export async function createProduct(input) {
  const locationId = input.locationId || await getDefaultLocationId();

  // Options: either the caller's ({"Size":"M"}) or Shopify's implicit "Title / Default Title".
  const hasOptions = Boolean(input.variants[0].options);
  const optionNames = hasOptions ? Object.keys(input.variants[0].options) : ['Title'];
  const productOptions = optionNames.map((name, i) => ({
    name,
    position: i + 1,
    values: [...new Set(input.variants.map((v) => (hasOptions ? v.options[name] : 'Default Title')))].map((value) => ({ name: value })),
  }));

  const productSet = {
    title: input.title,
    descriptionHtml: descriptionHtml(input),
    vendor: input.vendor,
    productType: input.productType,
    tags: input.tags,
    status: input.status,
    productOptions,
    variants: input.variants.map((v, i) => ({
      position: i + 1,
      optionValues: optionNames.map((name) => ({ optionName: name, name: hasOptions ? v.options[name] : 'Default Title' })),
      price: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      sku: v.sku,
      inventoryItem: { tracked: true },
      // Starting stock at a specific location; later changes go through inventorySetQuantities.
      inventoryQuantities: [{ locationId, name: 'available', quantity: v.inventoryQuantity }],
    })),
  };

  // Not idempotent: if Shopify times out we don't blindly retry (could create the product twice).
  const data = await shopifyGraphql(ops.PRODUCT_SET_MUTATION, { input: productSet }, { name: 'productSet', idempotent: false });
  const r = data.productSet;
  if (r.userErrors?.length) throw new ShopifyUserError('productSet', r.userErrors);
  return { product: mapProduct(r.product), locationId };
}

// ---------- PUT /api/products/:id ----------
// Three separate Shopify resources, three mutations:
//   product fields  -> productUpdate
//   variant prices  -> productVariantsBulkUpdate (price/compareAtPrice on the variant, SKU on its inventory item)
//   stock           -> inventorySetQuantities on (inventory item, location), compare-and-set + idempotency key
// They can't be wrapped in one transaction, so the response reports which steps were applied.
export async function updateProduct(productId, input, { requestId } = {}) {
  const current = await getProduct(productId);
  const variantsById = new Map(current.variants.nodes.map((v) => [v.id, v]));
  const applied = [];

  const fail = (err) => {
    if (applied.length) err.details = [...(err.details || []), { note: `Already applied before this error: ${applied.join(', ')}` }];
    throw err;
  };

  // Check every referenced variant belongs to this product before changing anything.
  for (const v of [...(input.variants || []), ...(input.inventory || []).map((i) => ({ id: i.variantId }))]) {
    if (!variantsById.has(v.id)) throw new HttpError(422, `Variant ${v.id} does not belong to product ${productId}.`);
  }

  // 1. Product fields
  const productFields = {
    title: input.title,
    descriptionHtml: descriptionHtml(input),
    vendor: input.vendor,
    productType: input.productType,
    tags: input.tags,
    status: input.status,
  };
  if (Object.values(productFields).some((v) => v !== undefined)) {
    try {
      // productUpdate sets the given fields to the given values, so a repeat is harmless: safe to retry.
      const data = await shopifyGraphql(ops.PRODUCT_UPDATE_MUTATION, { product: { id: productId, ...productFields } }, { name: 'productUpdate', idempotent: true });
      if (data.productUpdate.userErrors?.length) throw new ShopifyUserError('productUpdate', data.productUpdate.userErrors);
      applied.push('product fields');
    } catch (err) { fail(err); }
  }

  // 2. Variant pricing / SKU
  if (input.variants?.length) {
    const variants = input.variants.map((v) => ({
      id: v.id,
      ...(v.price !== undefined ? { price: v.price } : {}),
      ...(v.compareAtPrice !== undefined ? { compareAtPrice: v.compareAtPrice } : {}),
      ...(v.sku !== undefined ? { inventoryItem: { sku: v.sku } } : {}),
    }));
    try {
      const data = await shopifyGraphql(ops.VARIANTS_BULK_UPDATE_MUTATION, { productId, variants }, { name: 'productVariantsBulkUpdate', idempotent: true });
      if (data.productVariantsBulkUpdate.userErrors?.length) throw new ShopifyUserError('productVariantsBulkUpdate', data.productVariantsBulkUpdate.userErrors);
      applied.push('variant pricing');
    } catch (err) { fail(err); }
  }

  // 3. Inventory
  const inventoryChanges = [];
  if (input.inventory?.length) {
    const defaultLoc = input.inventory.some((i) => !i.locationId) ? await getDefaultLocationId() : null;
    const quantities = [];
    try {
      for (const item of input.inventory) {
        const inventoryItemId = variantsById.get(item.variantId).inventoryItem.id;
        const locationId = item.locationId || defaultLoc;
        const level = await shopifyGraphql(ops.INVENTORY_LEVEL_QUERY, { inventoryItemId, locationId }, { name: 'inventoryLevel' });
        if (!level.inventoryItem.tracked) {
          const t = await shopifyGraphql(ops.INVENTORY_ITEM_TRACK_MUTATION, { id: inventoryItemId }, { name: 'inventoryItemUpdate', idempotent: true });
          if (t.inventoryItemUpdate.userErrors?.length) throw new ShopifyUserError('inventoryItemUpdate', t.inventoryItemUpdate.userErrors);
        }
        let currentQty = level.inventoryItem.inventoryLevel?.quantities?.find((q) => q.name === 'available')?.quantity;
        if (!level.inventoryItem.inventoryLevel) {
          // Not stocked at this location yet: activate it there (with 0), then set the quantity.
          const a = await shopifyGraphql(ops.INVENTORY_ACTIVATE_MUTATION, { inventoryItemId, locationId, idempotencyKey: newIdempotencyKey() }, { name: 'inventoryActivate', idempotent: true });
          if (a.inventoryActivate.userErrors?.length) throw new ShopifyUserError('inventoryActivate', a.inventoryActivate.userErrors);
          currentQty = 0;
        }
        quantities.push({
          inventoryItemId,
          locationId,
          quantity: item.quantity,
          // Caller's expectation if given, else what we just read: protects against a concurrent change
          // between our read and Shopify applying the write.
          changeFromQuantity: item.expectedQuantity ?? currentQty ?? 0,
        });
      }
      const idempotencyKey = newIdempotencyKey(); // one key for this logical change, reused on retries
      const data = await shopifyGraphql(ops.INVENTORY_SET_MUTATION, {
        input: {
          name: 'available',
          reason: 'correction',
          referenceDocumentUri: `product-api://requests/${requestId || idempotencyKey}`,
          quantities,
        },
        idempotencyKey,
      }, { name: 'inventorySetQuantities', idempotent: true });
      const r = data.inventorySetQuantities;
      if (r.userErrors?.length) {
        const stale = r.userErrors.some((e) => /CHANGE_FROM_QUANTITY_STALE|COMPARE_QUANTITY_STALE/.test(e.code || '') || /changeFromQuantity|compare/i.test(e.message));
        if (stale) throw new HttpError(409, 'Inventory changed in Shopify since it was read. Re-read the current quantity and retry.', r.userErrors);
        throw new ShopifyUserError('inventorySetQuantities', r.userErrors);
      }
      // Shopify reports one change per affected quantity name (e.g. "available" and "on_hand").
      inventoryChanges.push(...(r.inventoryAdjustmentGroup?.changes || []).map((c) => ({
        name: c.name, inventoryItemId: c.item?.id, locationId: c.location?.id, delta: c.delta,
        ...(c.quantityAfterChange !== null && c.quantityAfterChange !== undefined ? { quantityAfterChange: c.quantityAfterChange } : {}),
      })));
      applied.push('inventory');
    } catch (err) { fail(err); }
  }

  log.info('product updated', { productId, applied });
  const fresh = await getProduct(productId);
  return { product: mapProduct(fresh), applied, inventoryChanges };
}

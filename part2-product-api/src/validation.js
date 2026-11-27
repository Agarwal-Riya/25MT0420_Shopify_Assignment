// Request payload validation (zod). Shopify would reject some of these too, but validating here gives
// clear 400s, keeps junk out of Shopify, and avoids spending API rate-limit budget on bad requests.
import { z } from 'zod';
import { HttpError } from './errors.js';

const money = z.union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,9}(\.\d{1,2})?$/.test(v), 'Must be a non-negative amount with at most 2 decimals, e.g. "19.99"');

const gidOrNumber = (type) => z.union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+$/.test(v) || new RegExp(`^gid://shopify/${type}/\\d+$`).test(v), `Must be a ${type} id (number or gid://shopify/${type}/…)`)
  .transform((v) => (/^\d+$/.test(v) ? `gid://shopify/${type}/${v}` : v));

const status = z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']);
const tags = z.union([z.array(z.string().trim().min(1).max(255)).max(250), z.string()])
  .transform((t) => (Array.isArray(t) ? t : t.split(',').map((s) => s.trim()).filter(Boolean)));

const text = (max) => z.string().trim().min(1).max(max);

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(25).default(10),
  cursor: z.string().max(500).optional(),
  status: z.string().transform((s) => s.toUpperCase()).pipe(status).optional(),
  q: z.string().trim().max(100).optional(),
  vendor: z.string().trim().max(255).optional(),
});

const createVariant = z.object({
  // e.g. { "Size": "M", "Colour": "Black" }. Omit for a product with a single default variant.
  options: z.record(text(255), text(255)).optional(),
  price: money,
  compareAtPrice: money.nullable().optional(),
  sku: z.string().trim().max(255).optional(),
  inventoryQuantity: z.number().int().min(0).max(1_000_000).default(0),
});

export const createProductSchema = z.object({
  title: text(255),
  description: z.string().max(50_000).optional(), // plain text; HTML-escaped
  descriptionHtml: z.string().max(100_000).optional(),
  vendor: z.string().trim().max(255).optional(),
  productType: z.string().trim().max(255).optional(),
  tags: tags.optional(),
  status: status.default('DRAFT'),
  locationId: gidOrNumber('Location').optional(),
  variants: z.array(createVariant).min(1).max(100),
}).superRefine((p, ctx) => {
  if (!Array.isArray(p.variants) || !p.variants.length || p.variants.some((v) => !v || typeof v !== 'object')) return;
  const optionKeys = p.variants.map((v) => JSON.stringify(Object.keys(v.options || {}).sort()));
  if (new Set(optionKeys).size > 1) {
    ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Every variant must use the same option names.' });
  }
  if (!p.variants[0].options && p.variants.length > 1) {
    ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Multiple variants need options (e.g. {"Size": "M"}).' });
  }
  const combos = p.variants.map((v) => JSON.stringify(Object.entries(v.options || {}).sort()));
  if (new Set(combos).size !== combos.length) {
    ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Two variants have the same option values.' });
  }
  if (p.variants[0].options && Object.keys(p.variants[0].options).length > 3) {
    ctx.addIssue({ code: 'custom', path: ['variants'], message: 'Shopify allows at most 3 options.' });
  }
  p.variants.forEach((v, i) => {
    if (v.compareAtPrice && Number(v.compareAtPrice) <= Number(v.price)) {
      ctx.addIssue({ code: 'custom', path: ['variants', i, 'compareAtPrice'], message: 'Compare-at price must be higher than the price.' });
    }
  });
});

export const updateProductSchema = z.object({
  title: text(255).optional(),
  description: z.string().max(50_000).optional(),
  descriptionHtml: z.string().max(100_000).optional(),
  vendor: z.string().trim().max(255).optional(),
  productType: z.string().trim().max(255).optional(),
  tags: tags.optional(),
  status: status.optional(),
  variants: z.array(z.object({
    id: gidOrNumber('ProductVariant'),
    price: money.optional(),
    compareAtPrice: money.nullable().optional(),
    sku: z.string().trim().max(255).optional(),
  })).max(100).optional(),
  inventory: z.array(z.object({
    variantId: gidOrNumber('ProductVariant'),
    quantity: z.number().int().min(0).max(1_000_000),
    locationId: gidOrNumber('Location').optional(),
    // Optional optimistic concurrency from the caller: only apply if Shopify still has this quantity.
    expectedQuantity: z.number().int().min(-1_000_000).max(1_000_000).optional(),
  })).max(100).optional(),
}).refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to update.');

export const productIdParam = gidOrNumber('Product');

export function parse(schema, data) {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  throw new HttpError(400, 'Invalid request.', r.error.issues.map((i) => ({ field: i.path.join('.') || null, message: i.message })));
}

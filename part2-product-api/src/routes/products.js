import express from 'express';
import { listProducts, createProduct, updateProduct } from '../shopify/products.js';
import { parse, listQuerySchema, createProductSchema, updateProductSchema, productIdParam } from '../validation.js';
import { cache } from '../cache.js';

export const productsRouter = express.Router();

// GET /api/products?limit=10&status=active&cursor=...&q=shirt&vendor=Acme
productsRouter.get('/', async (req, res) => {
  const q = parse(listQuerySchema, req.query);
  const key = JSON.stringify(q);
  const hit = cache.get(key);
  if (hit) { res.setHeader('X-Cache', 'HIT'); return res.json(hit); }
  const result = await listProducts(q);
  cache.set(key, result);
  res.setHeader('X-Cache', 'MISS');
  res.json(result);
});

// POST /api/products
productsRouter.post('/', async (req, res) => {
  const input = parse(createProductSchema, req.body ?? {});
  const result = await createProduct(input);
  cache.clear();
  res.status(201).json(result);
});

// PUT /api/products/:id   (numeric id or gid://shopify/Product/…; URL-encode a gid)
productsRouter.put('/:id', async (req, res) => {
  const id = parse(productIdParam, req.params.id);
  const input = parse(updateProductSchema, req.body ?? {});
  const result = await updateProduct(id, input, { requestId: req.id });
  cache.clear();
  res.json(result);
});

import { Liquid, Drop } from 'liquidjs';
import fs from 'node:fs';
const T = '/home/claude/shopify-assignment/part1-theme';
const engine = new Liquid({ root: [`${T}/sections`, `${T}/snippets`], partials: [`${T}/snippets`], extname: '.liquid', strictFilters: true });
engine.registerTag('schema', { parse(tok, remain) { this.tpls = []; let t; while ((t = remain.shift())) { if (t.name === 'endschema') return; } }, render() { return ''; } });
const kw = (args) => Object.fromEntries(args.filter(Array.isArray));
engine.registerFilter('asset_url', (s) => `/assets/${s}`);
engine.registerFilter('stylesheet_tag', (u) => `<link rel="stylesheet" href="${u}">`);
engine.registerFilter('image_url', (img, ...a) => `${img.src}&width=${kw(a).width}`);
engine.registerFilter('image_tag', (url, ...a) => { const o = kw(a); const base = url.split('&width')[0];
  return `<img src="${url}" srcset="${o.widths.split(',').map((w) => `${base}&width=${w.trim()} ${w.trim()}w`).join(', ')}" sizes="${o.sizes}" loading="${o.loading}" alt="${o.alt}" class="${o.class}" width="1200" height="1200">`; });
engine.registerFilter('money', (c) => `₹${(c / 100).toFixed(2)}`);
engine.registerFilter('placeholder_svg_tag', (n, cls) => `<svg class="${cls}" data-placeholder="${n}" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`);
engine.registerFilter('time_tag', (d) => `<time datetime="${d}">${new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</time>`);
engine.registerFilter('pluralize', (n, a, b) => (n === 1 ? a : b));
class Color extends Drop { constructor(h, a = 1) { super(); this.h = h; this.alpha = a; } valueOf() { return this.h; } toString() { return this.h; } }
const img = (seed, alt = '') => ({ src: `https://picsum.photos/seed/${seed}/600/600?x=1`, alt });
const products = [
  { title: 'Coffee Body Scrub', url: '/products/a', featured_image: img('a', 'Jar of coffee scrub'), price: 49900, compare_at_price: 69900, price_varies: false, available: true, vendor: 'mCaffeine', metafields: { custom: { highlight: { value: 'With Arabica coffee' } } } },
  { title: 'Body Wash 200ml', url: '/products/b', featured_image: img('b'), price: 29900, compare_at_price: null, price_varies: true, available: true, vendor: 'mCaffeine', metafields: { custom: {} } },
  { title: 'No image product <script>', url: '/products/c', featured_image: null, price: 19900, compare_at_price: 0, available: true, vendor: 'HYPHEN', metafields: { custom: {} } },
  { title: 'Sunscreen SPF50', url: '/products/d', featured_image: img('d'), price: 39900, available: false, vendor: 'HYPHEN', metafields: { custom: {} } },
  ...[5, 6, 7, 8, 9, 10].map((i) => ({ title: `Product ${i}`, url: `/products/${i}`, featured_image: img(`p${i}`), price: 10000 * i, available: true, vendor: 'PEP', metafields: { custom: {} } })),
];
const collection = { title: 'Best sellers', url: '/collections/best', products };
const collections = ['Face', 'Body', 'Hair', 'Gifts', 'New'].map((t, i) => ({ title: t, url: `/collections/${t.toLowerCase()}`, featured_image: i === 2 ? null : img(`c${i}`), description: `<p>All our ${t.toLowerCase()} care favourites, carefully made.</p>`, products_count: i + 1, metafields: { custom: i === 0 ? { tagline: { value: 'Glow-up essentials' } } : {} } }));
const blog = { url: '/blogs/journal', articles: [1, 2, 3, 4, 5].map((i) => ({ title: `Journal post ${i}`, url: `/blogs/journal/${i}`, image: i === 4 ? null : img(`b${i}`), published_at: `2026-11-${10 + i}T10:00:00Z`, excerpt: i === 1 ? '<p>Short excerpt.</p>' : '', content: '<p>Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ut enim ad minim veniam.</p>' })) };
const pages = [{ title: 'About us', url: '/pages/about', content: '<p>We are PEP Brands.</p>', metafields: { custom: {} } }, { title: 'Contact', url: '/pages/contact', content: '<p>Write to us any time.</p>', metafields: { custom: { featured_image: { value: img('pg') } } } }, { title: 'FAQ', url: '/pages/faq', content: '<p>Answers to common questions.</p>', metafields: { custom: {} } }];
const base = { heading: 'Featured', subheading: '<p>Hand-picked for you.</p>', max_items: 8, cta_text: 'Shop now', cta_url: '/collections/all', show_view_all: true, view_all_label: 'View all', view_all_url: '', items_per_row_desktop: 4, mobile_items_per_view: '1.5', card_spacing: 16, image_ratio: 'square', enable_slider: true, show_arrows: true, background_color: new Color('rgba(0,0,0,0)', 0), text_color: new Color('rgba(0,0,0,0)', 0), show_vendor: true, show_product_highlight: true, show_collection_description: true, show_article_date: true, show_article_excerpt: true };
const scenarios = [
  { id: 'p1', settings: { ...base, content_type: 'products', product_source: 'collection', collection, heading: 'Best sellers' } },
  { id: 'p2', settings: { ...base, content_type: 'products', product_source: 'manual', product_list: products.slice(0, 3), heading: 'Picked (3 items, no overflow on desktop)', background_color: new Color('#1d1d1f'), text_color: new Color('#ffffff'), card_spacing: 24 } },
  { id: 'c1', settings: { ...base, content_type: 'collections', collection_list: collections, heading: 'Shop by category', image_ratio: 'portrait', items_per_row_desktop: 5 } },
  { id: 'a1', settings: { ...base, content_type: 'articles', blog, heading: 'From the journal', image_ratio: 'landscape', items_per_row_desktop: 3, mobile_items_per_view: '1.25' } },
  { id: 'g1', settings: { ...base, content_type: 'pages', heading: 'Good to know (slider off)', enable_slider: false, show_view_all: true, cta_text: '' }, blocks: pages.map((page, i) => ({ type: 'page', settings: { page, image: i === 0 ? img('about') : null, description: i === 0 ? 'Our story since 2016.' : '' }, shopify_attributes: `data-block-id="b${i}"` })) },
  { id: 'e1', settings: { ...base, content_type: 'articles', blog: null, heading: 'Empty (storefront: hidden)' } },
];
let out = '';
for (const sc of scenarios) {
  const html = await engine.renderFile('multi-content-listing', { section: { id: sc.id, settings: sc.settings, blocks: sc.blocks || [] }, routes: { collections_url: '/collections', all_products_collection_url: '/collections/all' }, request: { design_mode: false }, collections });
  out += `<div id="shopify-section-${sc.id}" class="shopify-section">${html}</div>\n`;
}
const editor = await engine.renderFile('multi-content-listing', { section: { id: 'ed', settings: { ...base, content_type: 'products', product_source: 'collection', collection: null }, blocks: [] }, routes: {}, request: { design_mode: true }, collections: [] });
fs.mkdirSync('preview/assets', { recursive: true });
fs.copyFileSync(`${T}/assets/section-multi-content-listing.css`, 'preview/assets/section-multi-content-listing.css');
fs.copyFileSync(`${T}/assets/multi-content-listing.js`, 'preview/assets/multi-content-listing.js');
fs.writeFileSync('preview/index.html', `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html{font-size:62.5%}body{margin:0;font:1.5rem/1.5 system-ui,sans-serif;color:#121212}h2{font-size:2.6rem}</style></head><body>${out}<hr><div id="editor">${editor}</div></body></html>`);
console.log('rendered', out.length, 'chars; empty section output length:', (await engine.renderFile('multi-content-listing', { section: { id: 'z', settings: scenarios[5].settings, blocks: [] }, routes: {}, request: { design_mode: false } })).trim().length > 200 ? 'NOT EMPTY' : 'only css/js tags');

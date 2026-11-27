# Part 1: Multi-content listing section

A reusable theme section that shows **products, collections, blog articles or pages** in a responsive, swipeable, horizontally scrolling row (or a wrapping grid when the slider is off).

## Files

| File | Purpose |
|---|---|
| `sections/multi-content-listing.liquid` | Markup, data selection and schema (settings, `page` blocks, preset) |
| `snippets/mcl-card-product.liquid` | Image, title, price, compare-at price (when on sale), sold-out / sale badge, optional vendor and `custom.highlight` metafield |
| `snippets/mcl-card-collection.liquid` | Image, title, description (from the `custom.tagline` metafield, falling back to the collection description), product count |
| `snippets/mcl-card-article.liquid` | Featured image, title, published date (`time_tag`), excerpt (falling back to the start of the content) |
| `snippets/mcl-card-page.liquid` | Title, image (block image → `custom.featured_image` page metafield → placeholder), description (block text → start of page content) |
| `snippets/mcl-image.liquid` | Responsive `image_tag` with `srcset`/`sizes`; eager for the first visible row, lazy for the rest |
| `snippets/mcl-card-placeholder.liquid` | Placeholder cards shown **only in the theme editor** when nothing is selected |
| `assets/section-multi-content-listing.css` | All styles, scoped under `.mcl*`. Per-instance values come from CSS variables on the section root. |
| `assets/multi-content-listing.js` | `<mcl-slider>` custom element, vanilla JS with no dependencies |
| `templates/index.json.example` | Example of how a JSON template references the section (see below) |

## Install

1. Online Store → Themes → **⋯ → Edit code** on a copy of Dawn (or any Online Store 2.0 theme).
2. Create each file above with the same name and paste in its contents: Sections → *Add a new section*, Snippets → *Add a new snippet*, Assets → *Add a new asset*.
   With Shopify CLI instead: copy the folders into the theme and run `shopify theme push --unpublished`.
3. Customize → **Add section → Multi-content listing**. It's available on every template except the header and footer groups.

## Settings

| Group | Settings |
|---|---|
| Content | Type: Products / Collections / Blog articles / Pages. Products source: a collection **or** picked products. Collections list (empty = all collections). Blog. **Maximum items** (2–24). Pages are added as **Page blocks**, one per page. |
| Heading | Heading, subheading (rich text), CTA button text + URL, show "View all" toggle, label and optional URL. The default "View all" goes to the collection, all collections, all products, or the blog. |
| Layout | Desktop items per row (2–6). Tablet uses min(desktop, 3). Mobile items per view: 1, 1¼, 1½ or 2 (fractions show part of the next card as a swipe hint). Card spacing (0–48 px), image shape. **Enable slider**, **Show navigation arrows**. |
| Colours | Background and text colour. Unset or transparent = inherit from the theme. |
| Cards | Vendor, product highlight metafield, collection description, article date and excerpt toggles |

## How the requirements are met

- **No hardcoded content.** Everything comes from settings or Liquid objects (`collection.products`, `product_list`, `collection_list` or the global `collections`, `blog.articles`, `page` blocks).
- **Missing data.** Missing images render `placeholder_svg_tag`. Optional fields (compare-at price, excerpt, description, metafields) are only output when present. An empty section renders nothing on the storefront but shows placeholder cards in the editor.
- **Responsive, no page overflow.** The track is a CSS grid with `grid-auto-flow: column`, `overflow-x: auto` and `scroll-snap`. The section root has `overflow: clip`. Tested at 375 / 820 / 1280 px: the document width equals the viewport.
- **Swipe and controls.** Native touch scrolling. The arrows scroll by one page of *fully visible* cards with `behavior: smooth` (or `auto` under `prefers-reduced-motion`). Buttons are disabled at the start and end (with 2 px tolerance). Arrows are hidden entirely when nothing overflows. RTL-safe.
- **Multiple instances.** Each `<mcl-slider>` only queries inside itself. Listeners are added in `connectedCallback` and removed in `disconnectedCallback`, so theme-editor re-renders don't stack handlers. The `customElements.get` guard handles the script tag repeating per instance.
- **Accessibility.**
  - Real `<button>`s with labels and `aria-controls`. The track is a labelled, focusable `role="list"`, so arrow keys scroll it natively.
  - Each card is an `<article>` with a heading. The title link is stretched over the card, so the card is announced once with a clear name.
  - Alt text uses the image's alt or the item title. Prices have visually hidden "Sale price" / "Regular price" labels. Focus doesn't get stranded on a newly disabled arrow.
- **Performance.**
  - `image_url` + `image_tag` with widths 240–1200 and a `sizes` value matching the layout, so mobile downloads only what it shows.
  - `loading="lazy"` beyond the first visible row; intrinsic width and height prevent layout shift.
  - One small CSS file and one small JS file, loaded with `defer`. No library, no app.

## Admin setup: metafields and dynamic sources

1. **Product metafield:** Settings → Custom data → Products → **Add definition**: name *Highlight*, namespace and key `custom.highlight`, type *Single line text*. Open a test product and set e.g. "With Arabica coffee". The product card shows it in italics.
2. **Collection metafield:** Settings → Custom data → Collections → **Add definition**: *Tagline*, `custom.tagline`, single line text. Set it on a test collection. The collection card uses it instead of the long description.
3. Optional **page metafield** `custom.featured_image` (type *File*, image) gives pages a card image.
4. **Dynamic sources:**
   - On a *product* template, add the section and click the **dynamic source** icon next to *Heading*. Connect it to e.g. `product.metafields.custom.highlight`, or to the product title, as in "More like {product title}".
   - On a *collection* template, connect the **Products: collection** setting to the current collection, or to a collection-reference metafield. That turns the section into a "related collection" slider without code.
   - Text, rich text, URL, collection and product settings all accept dynamic sources.

## Templates and template JSON

Online Store 2.0 templates are JSON files. Each section instance has an id under `"sections"` with its `"type"` (the section file name), `"settings"`, `"blocks"` and `"block_order"`, and `"order"` controls the sequence. `templates/index.json.example` shows three instances of this section on one page: products, articles, and pages with blocks. Because the schema only disables the section in the header and footer groups, it can be added to any JSON template (home, product, collection, page, blog, article). Each instance is independent, because its settings live in its own entry in the template JSON.

## Unavailable, unpublished or non-renderable content

- Products and collections that aren't published to the Online Store channel, deleted pages, and blogs without articles don't come back from Liquid. Every loop skips `blank` items, so a removed resource leaves no empty card.
- `item_count` is calculated from what can actually render. If it's zero, the section renders nothing for shoppers (no empty heading) and shows placeholders only in the editor (`request.design_mode`).
- Sold-out products stay visible with a **Sold out** badge, a merchandising choice. To hide them, add `{% unless item.available %}{% continue %}{% endunless %}`.
- Pages have no native image: block image, then metafield, then placeholder.

## Maintainability

- Small snippets per card type, with documented parameters.
- Every class is prefixed `mcl`; there's no global CSS or JS state.
- Settings carry `info` hints for merchants.
- `shopify theme check` reports 0 offenses (the recommended checks were run with `@shopify/theme-check-node`).

## Testing done

- **Theme Check:** 0 offenses.
- **Rendering:** the real Liquid files were rendered with mock store data (`dev-preview/render-preview.mjs`, using LiquidJS with Shopify filters stubbed). This covered all four content types, the empty state and editor placeholders, missing images, HTML in titles (escaped), sale and sold-out products, and the slider-off grid.
- **Headless Chrome tests** (`dev-preview/slider_test.py`):
  - Arrow disabled states at start, middle and end; one click scrolls exactly one page.
  - Two instances stay independent; there's no page-level overflow at 375 px.
  - Keyboard operation works on the buttons and the focused track.
  - After three simulated section re-renders, one click still moves exactly one page (no duplicate handlers). No JS errors.
- **Still to do on the real store:** screenshots or a recording of all four content types at desktop and mobile widths.

## Known limitations

- Pages are picked with blocks, because there is no page-list setting.
- Articles come from one blog per instance.
- Tablet items per view are derived (min(desktop, 3)) rather than set separately.
- UI strings ("Sold out", "View all" default, arrow labels) are English and not yet in the theme's locale files.

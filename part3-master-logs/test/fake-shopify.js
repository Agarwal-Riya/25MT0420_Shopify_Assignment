// Minimal fake Shopify for Part 3 tests: token endpoint, shop info, webhook subscriptions, events.
import express from 'express';

export function startFakeShopify() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  const state = { events: [], subscriptions: [], eventsFail: false, calls: [] };
  app.post('/admin/oauth/access_token', (req, res) => {
    if (req.body.client_secret !== 'good-secret') return res.status(400).json({ error: 'invalid_client' });
    res.json({ access_token: 'shpat_fake_token_123456', scope: 'read_products,read_themes', expires_in: 86399 });
  });
  app.post('/admin/api/:v/graphql.json', (req, res) => {
    if (req.get('X-Shopify-Access-Token') !== 'shpat_fake_token_123456') return res.status(401).json({});
    const q = req.body.query; const v = req.body.variables || {};
    state.calls.push(q.match(/(query|mutation)\s*(\w*)/)?.[0]);
    if (/ResourceEvents/.test(q)) {
      if (state.eventsFail) return res.status(500).json({});
      return res.json({ data: { events: { nodes: state.events } } });
    }
    if (/webhookSubscriptionCreate/.test(q)) {
      state.subscriptions.push({ id: `gid://shopify/WebhookSubscription/${state.subscriptions.length + 1}`, topic: v.topic, uri: v.sub.uri });
      return res.json({ data: { webhookSubscriptionCreate: { webhookSubscription: { id: 'x', topic: v.topic }, userErrors: [] } } });
    }
    if (/webhookSubscriptions\(/.test(q)) return res.json({ data: { webhookSubscriptions: { nodes: state.subscriptions } } });
    if (/webhookSubscriptionDelete/.test(q)) {
      state.subscriptions = state.subscriptions.filter((s) => s.id !== v.id);
      return res.json({ data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: v.id, userErrors: [] } } });
    }
    if (/shop \{/.test(q)) return res.json({ data: { shop: { name: 'Fake Store', myshopifyDomain: 'fake.myshopify.com' }, currentAppInstallation: { accessScopes: [{ handle: 'read_products' }, { handle: 'read_themes' }] } } });
    res.json({ errors: [{ message: 'unknown op' }] });
  });
  return new Promise((r) => { const s = app.listen(0, () => r({ url: `http://localhost:${s.address().port}`, state, close: () => new Promise((c) => s.close(c)) })); });
}

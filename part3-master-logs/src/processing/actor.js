// Actor attribution. Shopify resource webhooks do NOT say who made a change. We never assume the
// store owner: attribution is "unknown" unless a source actually supplies it.
//
// Supplement (best effort): the Admin API `events` query records activity on products and
// collections with attributeToApp / attributeToUser / appTitle / author. We look for an event on
// the same resource within a short window of the webhook's timestamp. A match is a *correlation*,
// labelled as such, not proof. Collaborators can't be told apart from staff through this API.
import { config } from '../config.js';
import { storeGraphql } from '../shopify/storeClient.js';
import { log } from '../logger.js';

export const UNKNOWN_ACTOR = { actor_type: 'unknown', actor_name: null, actor_id: null, actor_source: 'none' };
const WINDOW_MS = 120_000;
const SUBJECT_TYPES = { product: 'PRODUCT', collection: 'COLLECTION' };

const EVENTS_QUERY = `
query ResourceEvents($query: String!) {
  events(first: 20, reverse: true, query: $query) {
    nodes {
      id
      createdAt
      message
      ... on BasicEvent { action subjectId subjectType appTitle attributeToApp attributeToUser author }
    }
  }
}`;

export async function resolveActor(store, draft) {
  const subjectType = SUBJECT_TYPES[draft.resourceType];
  if (!config.shopify.enrichActors || !subjectType || !draft.gid || store.auth_method === 'none') {
    return { ...UNKNOWN_ACTOR, note: 'Event source does not identify the actor.' };
  }
  const t = new Date(draft.eventTime).getTime();
  const since = new Date(t - WINDOW_MS).toISOString();
  try {
    const data = await storeGraphql(store, EVENTS_QUERY, { query: `subject_type:${subjectType} AND created_at:>='${since}'` });
    const candidates = (data.events?.nodes || [])
      .filter((e) => e.subjectId === draft.gid && Math.abs(new Date(e.createdAt).getTime() - t) <= WINDOW_MS)
      .sort((a, b) => Math.abs(new Date(a.createdAt) - t) - Math.abs(new Date(b.createdAt) - t));
    const e = candidates[0];
    if (!e) return { ...UNKNOWN_ACTOR, note: 'No matching Shopify event found for this change.' };
    const evidence = { event_id: e.id, event_message: e.message, event_created_at: e.createdAt, match: 'time-window correlation' };
    if (e.attributeToApp) {
      return { actor_type: 'app', actor_name: e.appTitle || 'App (name not supplied)', actor_id: null, actor_source: 'shopify_events_api', evidence };
    }
    if (e.attributeToUser) {
      return { actor_type: 'staff', actor_name: e.author || null, actor_id: null, actor_source: 'shopify_events_api', evidence,
        note: e.author ? undefined : 'Shopify says an admin user made this change but did not supply who.' };
    }
    return { ...UNKNOWN_ACTOR, evidence, note: 'Matching Shopify event has no actor attribution.' };
  } catch (err) {
    log.warn('actor lookup failed', { store: store.shop_domain, error: err.message });
    return { ...UNKNOWN_ACTOR, note: `Actor lookup failed (${err.message}); left as unknown.` };
  }
}

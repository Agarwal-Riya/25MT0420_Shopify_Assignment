// Master Logs dashboard: plain JavaScript, rendered with textContent (activity text comes from
// external systems, so it is never inserted as HTML). Times are shown in IST (Asia/Kolkata).

const app = document.getElementById('app');
const nav = document.getElementById('nav');
const userbox = document.getElementById('userbox');
const liveBadge = document.getElementById('live');
let me = null;
let stores = [];
let stream = null;
let state = { filters: {}, page: 1 };

const UNKNOWN = 'Unknown / not supplied by event source';
const CATEGORIES = ['products', 'inventory', 'collections', 'discounts', 'themes', 'apps'];
const ACTOR_TYPES = ['staff', 'app', 'api_integration', 'deployment_pipeline', 'collaborator', 'unknown'];
const ACTIONS = ['created', 'updated', 'deleted', 'published', 'activated', 'deactivated', 'inventory_changed', 'deployed', 'deploy_failed', 'uninstalled'];
const DIFF_TEXT = {
  computed: 'Before/after values compared with the last recorded state of this resource.',
  created: 'New resource: there is no "before". The values below are its initial state.',
  no_baseline: 'First event received for this resource, so there is no earlier state to compare with. Previous values are unavailable (not guessed). The state was recorded now, so the next change will show a full diff.',
  out_of_order: 'This delivery is older than the state already recorded (Shopify does not guarantee delivery order). It is logged, but not used as the current state, and no diff is shown.',
  deleted: 'Resource deleted. Shopify only sends the id; the "before" values come from the last recorded state, if any.',
  not_available: 'This event source does not carry field values.',
};

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const render = (...n) => app.replaceChildren(...n.flat().filter(Boolean));
function toast(msg, err) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = `toast${err ? ' error' : ''}`; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000);
}
async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.endsWith('/login')) { me = null; location.hash = '#/login'; }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}
const ist = (d, withSeconds = true) => (d ? `${new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}), hour12: true })} IST` : '—');
const label = (s) => String(s || '').replace(/_/g, ' ');
function actorCell(a) {
  if (a.actor_type === 'unknown') return h('span', { class: 'actor-unknown', title: 'Shopify resource webhooks do not identify who made the change.' }, UNKNOWN);
  return h('span', {}, a.actor_name || 'Name not supplied', h('div', { class: 'small muted' }, label(a.actor_type), a.actor_source === 'shopify_events_api' ? ' · via Shopify Events (correlated)' : ''));
}
const fmtDelay = (s) => (s === null || s === undefined ? '—' : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

// ---------- routing ----------
window.addEventListener('hashchange', route);
async function route() {
  if (!me) {
    try { me = (await api('GET', '/api/auth/me')).user; } catch { me = null; }
  }
  renderChrome();
  if (!me) return renderLogin();
  if (!stores.length) { try { stores = (await api('GET', '/api/stores')).stores; } catch { /* shown later */ } }
  startStream();
  const m = /^#\/activity\/(\d+)$/.exec(location.hash);
  if (m) return renderDetail(m[1]);
  if (location.hash === '#/stores') return renderStores();
  if (location.hash === '#/deliveries' && me.role === 'admin') return renderDeliveries();
  return renderActivities();
}

function renderChrome() {
  nav.replaceChildren();
  userbox.replaceChildren();
  if (!me) return;
  const link = (href, text) => h('a', { href, class: (location.hash || '#/') === href ? 'active' : '' }, text);
  nav.append(link('#/', 'Activity'), link('#/stores', 'Stores'), me.role === 'admin' ? link('#/deliveries', 'Dead-letter') : null);
  userbox.append(`${me.display_name} (${me.role})`, h('button', { onclick: async () => { await api('POST', '/api/auth/logout').catch(() => {}); me = null; stores = []; stream?.close(); stream = null; liveBadge.hidden = true; location.hash = '#/login'; route(); } }, 'Log out'));
}

function renderLogin() {
  const err = h('div');
  const f = h('form', { class: 'card login', onsubmit: async (e) => {
    e.preventDefault(); err.replaceChildren();
    try {
      me = (await api('POST', '/api/auth/login', { username: f.u.value, password: f.p.value })).user;
      location.hash = '#/'; route();
    } catch (e2) { err.append(h('div', { class: 'notice error' }, e2.message)); }
  } }, h('h1', {}, 'Master Logs'), h('p', { class: 'muted' }, 'Central activity log for connected Shopify stores.'), err,
  h('label', { for: 'u' }, 'Username'), h('input', { id: 'u', name: 'u', autocomplete: 'username', required: true }), h('div', { style: 'height:8px' }),
  h('label', { for: 'p' }, 'Password'), h('input', { id: 'p', name: 'p', type: 'password', autocomplete: 'current-password', required: true }), h('div', { style: 'height:12px' }),
  h('button', { class: 'primary', type: 'submit' }, 'Sign in'));
  render(f);
  f.u.focus();
}

// ---------- live updates (Server-Sent Events) ----------
let pendingNew = 0;
function startStream() {
  if (stream || !window.EventSource) return;
  stream = new EventSource('/api/activities/stream');
  stream.onopen = () => { liveBadge.hidden = false; };
  stream.onerror = () => { liveBadge.hidden = true; };
  stream.addEventListener('activity', () => {
    if ((location.hash || '#/') === '#/' && state.page === 1) { clearTimeout(startStream.t); startStream.t = setTimeout(() => loadActivities(true), 400); }
    else { pendingNew++; }
  });
}

// ---------- activity list ----------
function query(extra = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...state.filters, ...extra })) if (v !== '' && v !== undefined && v !== null) p.set(k, v);
  return p.toString();
}

function renderActivities() {
  const f = state.filters;
  const sel = (name, options, labelText, fmt = label) => h('div', {}, h('label', { for: `f-${name}` }, labelText),
    h('select', { id: `f-${name}`, name }, h('option', { value: '' }, 'All'), options.map(([v, t]) => h('option', { value: v, selected: String(f[name] ?? '') === String(v) }, fmt(t)))));
  const form = h('form', { class: 'card filters', onsubmit: (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    state.filters = Object.fromEntries([...fd.entries()].filter(([, v]) => v !== ''));
    state.page = 1;
    loadActivities();
  } },
  sel('store_id', stores.map((s) => [s.id, s.store_name]), 'Store', (x) => x),
  sel('category', CATEGORIES.map((c) => [c, c]), 'Category'),
  sel('action', ACTIONS.map((c) => [c, c]), 'Action'),
  sel('actor_type', ACTOR_TYPES.map((c) => [c, c]), 'Actor type'),
  h('div', {}, h('label', { for: 'f-from' }, 'From (IST)'), h('input', { id: 'f-from', name: 'from', type: 'datetime-local', value: f.from || '' })),
  h('div', {}, h('label', { for: 'f-to' }, 'To (IST)'), h('input', { id: 'f-to', name: 'to', type: 'datetime-local', value: f.to || '' })),
  h('div', { class: 'wide' }, h('label', { for: 'f-q' }, 'Search resource name, id or description'), h('input', { id: 'f-q', name: 'q', value: f.q || '', placeholder: 'e.g. Coffee scrub, 8800000001' })),
  sel('flag', [['unknown_actor', 'unknown actor'], ['out_of_order', 'out of order'], ['outside_deploy_window', 'outside deploy window']], 'Flag', (x) => x),
  h('div', { class: 'row' },
    h('button', { class: 'primary', type: 'submit' }, 'Apply'),
    h('button', { type: 'button', onclick: () => { state = { filters: {}, page: 1 }; renderActivities(); } }, 'Reset'),
    h('a', { class: 'btn', href: '#', onclick: (e) => { e.preventDefault(); window.location = `/api/activities/export?${query()}`; } }, 'Export CSV')));

  render(h('div', { class: 'row' }, h('h1', {}, 'Store activity'), h('span', { class: 'spacer' }), h('span', { class: 'muted small' }, 'All times in IST (Asia/Kolkata)')),
    h('div', { id: 'tiles', class: 'tiles' }), form, h('div', { id: 'list', class: 'card' }, h('p', { class: 'muted' }, 'Loading…')));
  loadActivities();
}

async function loadActivities(highlightNew = false) {
  const list = document.getElementById('list');
  const tiles = document.getElementById('tiles');
  if (!list) return;
  pendingNew = 0;
  try {
    const q = query({ page: state.page, limit: 25 });
    const [data, sum] = await Promise.all([api('GET', `/api/activities?${q}`), api('GET', `/api/activities/summary?${query()}`)]);
    const top = (arr) => (arr[0] ? `${label(arr[0].key)} (${arr[0].n})` : '—');
    tiles.replaceChildren(
      h('div', { class: 'tile' }, h('div', { class: 'v' }, sum.total), h('div', { class: 'l' }, 'Activities (filtered)')),
      h('div', { class: 'tile' }, h('div', { class: 'v' }, sum.last_24h), h('div', { class: 'l' }, 'Last 24 hours')),
      h('div', { class: `tile ${sum.unknown_actor_pct > 0 ? 'warn' : ''}` }, h('div', { class: 'v' }, `${sum.unknown_actor_pct}%`), h('div', { class: 'l' }, 'Unknown actor (not supplied by source)')),
      h('div', { class: 'tile' }, h('div', { class: 'v' }, top(sum.by_category)), h('div', { class: 'l' }, 'Top category')),
      h('div', { class: `tile ${sum.outside_deploy_window ? 'warn' : ''}` }, h('div', { class: 'v' }, sum.outside_deploy_window), h('div', { class: 'l' }, 'Theme changes outside deploy window')),
      h('div', { class: `tile ${sum.queue?.dead ? 'warn' : ''}` }, h('div', { class: 'v' }, `${sum.queue?.pending || 0} / ${sum.queue?.dead || 0}`), h('div', { class: 'l' }, 'Queue pending / dead-letter')),
    );
    if (!data.items.length) { list.replaceChildren(h('p', { class: 'muted' }, 'No activity matches these filters.')); return; }
    const seen = new Set(JSON.parse(sessionStorage.getItem('seen') || '[]'));
    list.replaceChildren(
      h('table', {},
        h('thead', {}, h('tr', {}, ['Time (IST)', 'Store', 'Category', 'Action', 'Resource', 'Description', 'Actor', 'Source'].map((t, i) => h('th', { class: i === 7 ? 'hide-sm' : null }, t)))),
        h('tbody', {}, data.items.map((a) => h('tr', {
          class: `clickable ${highlightNew && !seen.has(a.id) ? 'new' : ''}`, tabindex: 0,
          onclick: () => { location.hash = `#/activity/${a.id}`; }, onkeydown: (e) => { if (e.key === 'Enter') location.hash = `#/activity/${a.id}`; },
        },
        h('td', { class: 'time' }, ist(a.event_timestamp_utc, false)),
        h('td', {}, a.store_name, h('div', { class: 'small muted' }, a.shop_domain)),
        h('td', {}, h('span', { class: `pill ${a.category}` }, a.category)),
        h('td', {}, label(a.action)),
        h('td', {}, a.resource_name || '—', h('div', { class: 'small muted' }, `${label(a.resource_type)} ${a.resource_id ?? ''}`)),
        h('td', {}, a.description, h('div', {}, (a.flags || []).filter((x) => x !== 'unknown_actor').map((x) => h('span', { class: 'flag' }, label(x))))),
        h('td', {}, actorCell(a)),
        h('td', { class: 'hide-sm small' }, a.surface || label(a.source)))))),
      h('div', { class: 'pager' },
        h('span', { class: 'muted' }, `${data.total} results · page ${data.page} of ${data.pages}`),
        h('button', { disabled: data.page <= 1, onclick: () => { state.page--; loadActivities(); } }, '← Prev'),
        h('button', { disabled: data.page >= data.pages, onclick: () => { state.page++; loadActivities(); } }, 'Next →')));
    sessionStorage.setItem('seen', JSON.stringify(data.items.map((a) => a.id)));
  } catch (e) {
    list.replaceChildren(h('div', { class: 'notice error' }, e.message));
  }
}

// ---------- detail ----------
async function renderDetail(id) {
  render(h('p', { class: 'muted' }, 'Loading…'));
  let a;
  try { a = (await api('GET', `/api/activities/${id}`)).activity; } catch (e) {
    return render(h('a', { href: '#/' }, '← Back'), h('div', { class: 'notice error' }, e.status === 404 ? 'Activity not found, or it belongs to a store you cannot access.' : e.message));
  }
  const meta = a.metadata || {};
  const dep = meta.deployment;
  const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v ?? '—')]));
  const fields = a.changed_fields?.length ? a.changed_fields : Object.keys(a.updated_values || a.previous_values || {});
  const diffRows = fields.map((k) => h('tr', {},
    h('td', {}, k),
    h('td', { class: a.previous_values ? 'before' : '' }, a.previous_values ? String(a.previous_values[k] ?? '∅') : 'Not available'),
    h('td', { class: a.updated_values ? 'after' : '' }, a.updated_values ? String(a.updated_values[k] ?? '∅') : 'Not available')));

  render(
    h('a', { href: '#/' }, '← All activity'),
    h('h1', { style: 'margin-top:8px' }, a.description),
    h('div', { class: 'row', style: 'margin-bottom:12px' }, h('span', { class: `pill ${a.category}` }, a.category), h('span', { class: 'pill' }, label(a.action)), (a.flags || []).map((x) => h('span', { class: 'flag' }, label(x)))),
    h('div', { class: 'grid2' },
      h('div', { class: 'card' }, h('h2', {}, 'What and where'), kv([
        ['Store', `${a.store_name} (${a.shop_domain})`],
        ['Resource', `${label(a.resource_type)} · ${a.resource_name || '—'}`],
        ['Resource ID', a.resource_id],
        ['Category / action', `${a.category} / ${label(a.action)}`],
        ['Source', label(a.source)],
        ['Surface', a.surface],
      ])),
      h('div', { class: 'card' }, h('h2', {}, 'Who and when'), kv([
        ['Actor', actorCell(a)],
        ['Actor type', label(a.actor_type)],
        ['Attribution source', a.actor_source === 'none' ? 'None: the event source does not identify the actor' : label(a.actor_source)],
        meta.actor_note ? ['Attribution note', meta.actor_note] : null,
        meta.actor_evidence?.event_message ? ['Matched Shopify event', `${meta.actor_evidence.event_message} (${ist(meta.actor_evidence.event_created_at)}, ${meta.actor_evidence.match})`] : null,
        ['Event time', ist(a.event_timestamp_utc)],
        ['Received', ist(a.received_at_utc)],
        ['Processed', ist(a.processed_at_utc)],
        ['Delay (received − event)', fmtDelay(a.delay_seconds)],
      ]))),
    dep ? h('div', { class: 'card' }, h('h2', {}, 'Deployment'), kv([
      ['Commit', dep.commit_sha], ['Message', dep.commit_message], ['Branch', dep.branch], ['Repository', dep.repository],
      ['Commit author', dep.commit_author ? `${dep.commit_author.name || ''} ${dep.commit_author.username ? `(@${dep.commit_author.username})` : ''}` : null],
      ['Triggered by', dep.triggered_by], ['Environment', dep.environment],
      ['Run', dep.run_url ? h('a', { href: dep.run_url, target: '_blank', rel: 'noopener noreferrer' }, dep.run_url) : null],
      ['Files changed', dep.files_changed?.length ? h('div', {}, dep.files_changed.map((f) => h('div', { class: 'small' }, f))) : null],
    ])) : null,
    h('div', { class: 'card' }, h('h2', {}, 'Changes'),
      h('div', { class: `notice ${a.diff_status === 'computed' ? 'info' : 'warn'}` }, DIFF_TEXT[a.diff_status] || a.diff_status),
      fields.length ? h('table', { class: 'diff' }, h('thead', {}, h('tr', {}, h('th', {}, 'Field'), h('th', {}, 'Before'), h('th', {}, 'After'))), h('tbody', {}, diffRows))
        : h('p', { class: 'muted' }, a.diff_status === 'computed' ? 'No tracked field changed (e.g. only untracked attributes were updated).' : 'No field values to show.')),
    h('div', { class: 'card' }, h('h2', {}, 'Delivery'), kv([
      ['Webhook topic', meta.topic], ['X-Shopify-Webhook-Id', meta.webhook_delivery_id], ['X-Shopify-Event-Id', meta.shopify_event_id],
      ['Triggered at (header)', meta.triggered_at ? ist(meta.triggered_at) : null], ['Processing attempts', (a.retry_count ?? 0) + 1],
    ])),
  );
}

// ---------- stores ----------
async function renderStores() {
  render(h('p', { class: 'muted' }, 'Loading…'));
  try { stores = (await api('GET', '/api/stores')).stores; } catch (e) { return render(h('div', { class: 'notice error' }, e.message)); }
  const result = h('div');
  const form = me.role === 'admin' ? h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(form).entries());
    const body = { store_name: fd.store_name, shop_domain: fd.shop_domain };
    if (fd.client_id) { body.client_id = fd.client_id; body.client_secret = fd.client_secret; } else body.access_token = fd.access_token;
    result.replaceChildren(h('div', { class: 'notice info' }, 'Verifying credentials with Shopify…'));
    try {
      const r = await api('POST', '/api/stores/connect', body);
      const ok = r.webhooks.results?.filter((x) => x.ok).length ?? 0;
      result.replaceChildren(h('div', { class: 'notice info' }, `Connected ${r.shop.name}. `, r.webhooks.skipped ? `Webhooks not registered: ${r.webhooks.skipped}` : `${ok}/${r.webhooks.results.length} webhook topics subscribed to ${r.webhooks.uri}.`));
      form.reset(); renderStoresTable();
    } catch (e2) { result.replaceChildren(h('div', { class: 'notice error' }, e2.message)); }
  } },
  h('h2', {}, 'Connect a store'),
  h('p', { class: 'small muted' }, 'Dev Dashboard app: enter its Client ID and Client secret (the app must be installed on the store and belong to the same organization). Legacy custom app: enter its Admin API access token instead. Credentials are verified with Shopify, then stored encrypted.'),
  h('div', { class: 'filters' },
    h('div', {}, h('label', {}, 'Store name'), h('input', { name: 'store_name', required: true, placeholder: 'mCaffeine' })),
    h('div', {}, h('label', {}, 'Shop domain'), h('input', { name: 'shop_domain', required: true, placeholder: 'my-store.myshopify.com' })),
    h('div', {}, h('label', {}, 'Client ID'), h('input', { name: 'client_id', autocomplete: 'off' })),
    h('div', {}, h('label', {}, 'Client secret'), h('input', { name: 'client_secret', type: 'password', autocomplete: 'off' })),
    h('div', {}, h('label', {}, 'or Admin API token'), h('input', { name: 'access_token', type: 'password', autocomplete: 'off' })),
    h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Connect'))), result) : null;
  render(h('h1', {}, 'Connected stores'), h('div', { id: 'stores', class: 'card' }), form);
  renderStoresTable();
}

function renderStoresTable() {
  const box = document.getElementById('stores');
  if (!box) return;
  if (!stores.length) { box.replaceChildren(h('p', { class: 'muted' }, 'No stores connected yet.')); return; }
  box.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, ['Store', 'Status', 'Auth', 'Token ref', 'Connected', 'Last event', 'Activities', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, stores.map((s) => h('tr', {},
      h('td', {}, s.store_name, h('div', { class: 'small muted' }, s.shop_domain)),
      h('td', {}, label(s.installation_status)),
      h('td', { class: 'small' }, label(s.auth_method), s.granted_scopes?.length ? h('div', { class: 'muted' }, s.granted_scopes.join(', ')) : null),
      h('td', { class: 'small muted' }, s.token_reference || '—'),
      h('td', { class: 'time small' }, ist(s.connected_at, false)),
      h('td', { class: 'time small' }, ist(s.last_event_at, false)),
      h('td', {}, s.activity_count),
      h('td', {}, me.role === 'admin' && s.installation_status === 'connected' && s.auth_method !== 'none' ? h('div', { class: 'row' },
        h('button', { onclick: async () => { try { const r = await api('POST', `/api/stores/${s.id}/register-webhooks`); toast(r.skipped || `${r.results.filter((x) => x.ok).length} topics subscribed`); } catch (e) { toast(e.message, true); } } }, 'Re-register webhooks'),
        h('button', { class: 'danger', onclick: async () => { if (!confirm(`Disconnect ${s.store_name}? History is kept.`)) return; try { await api('POST', `/api/stores/${s.id}/disconnect`); renderStores(); } catch (e) { toast(e.message, true); } } }, 'Disconnect')) : null))))));
}

// ---------- dead-letter ----------
async function renderDeliveries() {
  render(h('p', { class: 'muted' }, 'Loading…'));
  const { deliveries } = await api('GET', '/api/deliveries?status=dead');
  render(h('h1', {}, 'Dead-letter queue'),
    h('p', { class: 'muted' }, 'Deliveries that failed processing after every retry. They were verified and stored, so nothing is lost; retry once the cause is fixed.'),
    h('div', { class: 'card' }, deliveries.length ? h('table', {},
      h('thead', {}, h('tr', {}, ['Received', 'Store', 'Topic', 'Attempts', 'Error', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, deliveries.map((d) => h('tr', {},
        h('td', { class: 'time' }, ist(d.received_at, false)), h('td', {}, d.store_name), h('td', {}, d.topic), h('td', {}, d.retry_count),
        h('td', { class: 'small' }, d.error_summary),
        h('td', {}, h('button', { onclick: async () => { await api('POST', `/api/deliveries/${d.id}/retry`); toast('Queued for retry'); renderDeliveries(); } }, 'Retry'))))))
      : h('p', { class: 'muted' }, 'Empty. Every delivery was processed.')));
}

route();

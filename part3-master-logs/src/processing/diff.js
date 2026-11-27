// Field-level diff between two snapshots. Nested objects are flattened to dotted paths, and variant
// maps keyed by id become "variants.<id>.price", so the dashboard can show readable before/after rows.

function flatten(obj, prefix = '', out = {}) {
  if (obj === null || obj === undefined) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, path, out);
    else out[path] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}

export function diffSnapshots(before, after) {
  const a = flatten(before);
  const b = flatten(after);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changed = [];
  const previous = {};
  const updated = {};
  for (const k of keys) {
    const x = a[k] ?? null; const y = b[k] ?? null;
    if (String(x) !== String(y)) {
      changed.push(k);
      previous[k] = x;
      updated[k] = y;
    }
  }
  return { changed, previous, updated };
}

// Human labels for common paths (variant paths get the variant title from the snapshot).
export function labelFor(path, snapshot) {
  const m = /^variants\.(\d+)\.(\w+)$/.exec(path);
  if (m) {
    const title = snapshot?.variants?.[m[1]]?.title;
    const field = m[2].replace(/_/g, ' ');
    return `${field} of variant "${title && title !== 'Default Title' ? title : m[1]}"`;
  }
  return path.replace(/_/g, ' ');
}

export function summarizeChanges(changed, previous, updated, snapshot, max = 3) {
  const parts = changed.slice(0, max).map((k) => {
    const label = labelFor(k, snapshot);
    const from = previous[k]; const to = updated[k];
    const short = (v) => {
      if (v === null || v === undefined || v === '') return '∅';
      const s = String(v);
      return s.length > 40 ? `${s.slice(0, 40)}…` : s;
    };
    return `${label}: ${short(from)} → ${short(to)}`;
  });
  if (changed.length > max) parts.push(`+${changed.length - max} more`);
  return parts.join('; ');
}

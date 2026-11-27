// Approved deployment window check ("Mon-Fri 10:00-19:00", interpreted in IST).
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function parseWindow(spec) {
  const m = /^(\w{3})-(\w{3})\s+(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec((spec || '').trim());
  if (!m) return null;
  return { from: DAYS.indexOf(m[1]), to: DAYS.indexOf(m[2]), start: +m[3] * 60 + +m[4], end: +m[5] * 60 + +m[6] };
}

export function outsideWindow(dateUtc, spec) {
  const w = parseWindow(spec);
  if (!w) return false;
  const ist = new Date(new Date(dateUtc).getTime() + 330 * 60_000); // UTC+05:30, no DST
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const dayOk = w.from <= w.to ? day >= w.from && day <= w.to : day >= w.from || day <= w.to;
  return !(dayOk && mins >= w.start && mins < w.end);
}

export const HIGH_RISK = (a) => (a.category === 'themes' && ['published', 'deleted', 'deployed'].includes(a.action))
  || a.action === 'deleted' || a.category === 'apps';

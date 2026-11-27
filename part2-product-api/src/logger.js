// One JSON line per event with an ISO timestamp. Secrets/tokens are never passed in;
// redact() is a safety net for objects that might contain them.
const SECRET_KEYS = /token|secret|password|authorization|hmac|api[-_]?key/i;

export function redact(value, depth = 0) {
  if (depth > 5 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[redacted]' : redact(v, depth + 1)]));
}

function write(level, msg, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...redact(fields) });
  (level === 'error' || level === 'warn' ? console.error : console.log)(line);
}

export const log = {
  info: (m, f) => write('info', m, f),
  warn: (m, f) => write('warn', m, f),
  error: (m, f) => write('error', m, f),
};

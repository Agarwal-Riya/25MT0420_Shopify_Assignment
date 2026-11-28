// AES-256-GCM encryption for store credentials at rest. The key lives only in the environment;
// the database holds "v1:<iv>:<tag>:<ciphertext>" strings that are useless without it.
import crypto from 'node:crypto';
import { config } from './config.js';

// Accepts 64 hex chars or base64 for 32 bytes. Stray whitespace/quotes (common when pasting into a
// dashboard) are removed. Any other value of at least 32 characters is stretched to 32 bytes with
// SHA-256, so a long random passphrase works too. Shorter values are refused at startup (config.js).
let cachedKey = null;
export function deriveKey(rawValue) {
  const raw = String(rawValue || '').trim().replace(/^["']|["']$/g, '').trim();
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(raw)) return Buffer.from(raw, 'base64');
  if (raw.length >= 32) return crypto.createHash('sha256').update(raw, 'utf8').digest();
  throw new Error('ENCRYPTION_KEY must be 64 hex characters (or at least 32 random characters)');
}
function key() {
  cachedKey ??= deriveKey(config.encryptionKey);
  return cachedKey;
}

export function encrypt(plain) {
  if (plain === null || plain === undefined) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function decrypt(value) {
  if (!value) return null;
  const [v, iv, tag, data] = value.split(':');
  if (v !== 'v1') throw new Error('unknown ciphertext version');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// Non-secret fingerprint for logs/UI: lets you tell tokens apart without revealing them.
export const fingerprint = (secret) => `sha256:${crypto.createHash('sha256').update(secret).digest('hex').slice(0, 10)}`;

export function hmacBase64(secret, raw) {
  return crypto.createHmac('sha256', secret).update(raw).digest('base64');
}

export function safeEqual(a, b) {
  const x = Buffer.from(a || ''); const y = Buffer.from(b || '');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

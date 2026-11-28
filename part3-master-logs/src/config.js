try { process.loadEnvFile(); } catch { /* no .env: fine in production */ }

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}

const isProduction = process.env.NODE_ENV === 'production';

export const config = {
  isProduction,
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  databaseUrl: required('DATABASE_URL'),
  databaseSsl: process.env.DATABASE_SSL === 'true',
  jwtSecret: required('JWT_SECRET'),
  // 32 bytes, hex or base64: encrypts store credentials at rest.
  encryptionKey: required('ENCRYPTION_KEY'),
  shopify: {
    apiVersion: process.env.SHOPIFY_API_VERSION || '2026-10',
    // Client secret of the Dev Dashboard app installed on the connected stores. Shopify signs every
    // webhook with it. A store connected with its own app can override this with its own secret.
    appClientSecret: process.env.SHOPIFY_APP_CLIENT_SECRET || null,
    baseUrlOverride: process.env.SHOPIFY_BASE_URL || null, // tests only
    enrichActors: process.env.ACTOR_ENRICHMENT !== 'false',
  },
  deployWebhookSecret: process.env.DEPLOY_WEBHOOK_SECRET || null,
  // e.g. "Mon-Fri 10:00-18:00" (IST). Theme/code changes outside it are flagged.
  deployWindow: process.env.DEPLOY_WINDOW || 'Mon-Fri 10:00-19:00',
  slackWebhookUrl: process.env.SLACK_WEBHOOK_URL || null,
  retentionDays: Number(process.env.RETENTION_DAYS || 365),
  payloadRetentionDays: Number(process.env.PAYLOAD_RETENTION_DAYS || 30),
  worker: {
    enabled: process.env.WORKER_ENABLED !== 'false',
    pollMs: Number(process.env.WORKER_POLL_MS || 2000),
    maxAttempts: Number(process.env.WORKER_MAX_ATTEMPTS || 5),
    baseBackoffMs: Number(process.env.WORKER_BACKOFF_MS || 5000),
  },
};

if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
// Fail at startup (visible in deploy logs) rather than on the first "Connect store".
if (String(config.encryptionKey).trim().replace(/^["']|["']$/g, '').trim().length < 32) {
  throw new Error('ENCRYPTION_KEY is too short: use 64 hex characters (node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))")');
}

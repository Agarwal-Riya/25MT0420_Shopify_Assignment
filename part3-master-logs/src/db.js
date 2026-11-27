import pg from 'pg';
import { config } from './config.js';
import { log } from './logger.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
  max: 8,
  connectionTimeoutMillis: 5000,
});
pool.on('error', (err) => log.error('postgres pool error', { error: err.message }));
export const query = (t, p) => pool.query(t, p);

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

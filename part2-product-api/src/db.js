import pg from 'pg';
import { config } from './config.js';
import { log } from './logger.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
  max: 5,
  connectionTimeoutMillis: 5000,
});
pool.on('error', (err) => log.error('postgres pool error', { error: err.message }));

export const query = (text, params) => pool.query(text, params);

import fs from 'node:fs';
import { pool } from '../src/db.js';
import { log } from '../src/logger.js';

try {
  await pool.query(fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  log.info('migration complete');
} catch (err) {
  log.error('migration failed', { error: err.message });
  process.exitCode = 1;
} finally {
  await pool.end();
}

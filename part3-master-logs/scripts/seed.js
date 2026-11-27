// Creates the admin user (ADMIN_USERNAME / ADMIN_PASSWORD) and, optionally, a viewer limited to the
// stores in VIEWER_STORE_DOMAINS (comma-separated) to demonstrate tenant-level access control.
import bcrypt from 'bcryptjs';
import { pool } from '../src/db.js';

const optional = process.argv.includes('--if-configured');
const { ADMIN_USERNAME = 'admin', ADMIN_PASSWORD, VIEWER_USERNAME, VIEWER_PASSWORD, VIEWER_STORE_DOMAINS } = process.env;
if (!ADMIN_PASSWORD) {
  if (optional) process.exit(0);
  console.error('Set ADMIN_PASSWORD (and optionally VIEWER_USERNAME/VIEWER_PASSWORD/VIEWER_STORE_DOMAINS).');
  process.exit(1);
}
const upsert = async (u, pw, role) => (await pool.query(
  `INSERT INTO ml_users (username, display_name, password_hash, role) VALUES ($1, $1, $2, $3)
   ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role RETURNING id`,
  [u.toLowerCase(), await bcrypt.hash(pw, 12), role])).rows[0].id;
try {
  await upsert(ADMIN_USERNAME, ADMIN_PASSWORD, 'admin');
  if (VIEWER_USERNAME && VIEWER_PASSWORD) {
    const id = await upsert(VIEWER_USERNAME, VIEWER_PASSWORD, 'viewer');
    await pool.query('DELETE FROM ml_user_stores WHERE user_id = $1', [id]);
    for (const d of (VIEWER_STORE_DOMAINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      await pool.query('INSERT INTO ml_user_stores (user_id, store_id) SELECT $1, id FROM ml_stores WHERE shop_domain = $2 ON CONFLICT DO NOTHING', [id, d]);
    }
  }
  console.log('seeded users');
} catch (err) { console.error(err.message); process.exitCode = 1; } finally { await pool.end(); }

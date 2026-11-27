// Dashboard login + tenant authorization.
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { HttpError } from './errors.js';

const COOKIE = 'ml_session';
const DUMMY = bcrypt.hashSync('dummy-password-for-timing', 10);

export async function requireUser(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) return next(new HttpError(401, 'Please log in.'));
  try {
    const { sub } = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    const { rows: [u] } = await query('SELECT id, username, display_name, role FROM ml_users WHERE id = $1', [sub]);
    if (!u) return next(new HttpError(401, 'Please log in.'));
    req.user = u;
    req.allowedStoreIds = await allowedStoreIds(u);
    next();
  } catch {
    next(new HttpError(401, 'Session expired. Please log in again.'));
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return next(new HttpError(403, 'Admins only.'));
  next();
}

// null = all stores (admin). Otherwise the explicit list of store ids the user may see.
export async function allowedStoreIds(user) {
  if (user.role === 'admin') return null;
  const { rows } = await query('SELECT store_id FROM ml_user_stores WHERE user_id = $1', [user.id]);
  return rows.map((r) => r.store_id);
}

export function canSeeStore(req, storeId) {
  return req.allowedStoreIds === null || req.allowedStoreIds.includes(Number(storeId));
}

export const authRouter = express.Router();

authRouter.post('/login', async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const { rows: [u] } = await query('SELECT * FROM ml_users WHERE lower(username) = $1', [username]);
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY);
  if (!u || !ok) throw new HttpError(401, 'Wrong username or password.');
  res.cookie(COOKIE, jwt.sign({ sub: u.id }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '12h' }), {
    httpOnly: true, sameSite: 'strict', secure: config.isProduction, maxAge: 12 * 3600 * 1000,
  });
  res.json({ user: { id: u.id, username: u.username, display_name: u.display_name, role: u.role } });
});

authRouter.post('/logout', (req, res) => {
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.isProduction });
  res.json({ ok: true });
});

authRouter.get('/me', requireUser, (req, res) => res.json({ user: req.user, allowed_store_ids: req.allowedStoreIds }));

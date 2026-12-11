import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { createSession, requireAuth } from '../lib/auth.js';
import { HttpError } from '../lib/errors.js';

export const authRouter = Router();

const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isProd ? 30 : 1000, standardHeaders: 'draft-8', legacyHeaders: false });

const credentials = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email({ message: 'Enter a valid email address.' })),
  password: z.string().min(8, 'Password must be at least 8 characters.').max(200),
});

// A real hash, so login for unknown emails takes as long as for known ones.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 10);

authRouter.post('/signup', limiter, async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const hash = await bcrypt.hash(password, config.BCRYPT_COST);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [email, hash],
  );
  if (!rows[0]) throw new HttpError(409, 'An account with this email already exists. Sign in instead.');
  const token = await createSession(rows[0].id);
  res.status(201).json({ token, user: { id: rows[0].id, email } });
});

authRouter.post('/login', limiter, async (req, res) => {
  const { email, password } = credentials.extend({ password: z.string().min(1).max(200) }).parse(req.body);
  const { rows } = await pool.query<{ id: string; password_hash: string }>(`SELECT id, password_hash FROM users WHERE email = $1`, [email]);
  const ok = await bcrypt.compare(password, rows[0]?.password_hash ?? DUMMY_HASH);
  if (!rows[0] || !ok) throw new HttpError(401, 'Email or password is incorrect.');
  const token = await createSession(rows[0].id);
  res.json({ token, user: { id: rows[0].id, email } });
});

authRouter.post('/logout', requireAuth, async (req, res) => {
  await pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [req.tokenHash]);
  res.status(204).end();
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const { rows } = await pool.query<{ id: string; email: string }>(`SELECT id, email FROM users WHERE id = $1`, [req.userId]);
  if (!rows[0]) throw new HttpError(401, 'Please sign in.');
  res.json({ user: rows[0] });
});

/** Deletes the account and, via ON DELETE CASCADE, every document, chunk, chat and session. */
authRouter.delete('/me', requireAuth, limiter, async (req, res) => {
  const { password } = z.object({ password: z.string().min(1) }).parse(req.body);
  const { rows } = await pool.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [req.userId]);
  if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) throw new HttpError(401, 'Password is incorrect.');
  await pool.query(`DELETE FROM users WHERE id = $1`, [req.userId]);
  res.status(204).end();
});

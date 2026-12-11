import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { HttpError } from './errors.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
      tokenHash?: string;
    }
  }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function createSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [hashToken(token), userId, config.SESSION_DAYS],
  );
  return token;
}

/**
 * Bearer-token auth. Tokens are random, stored only as SHA-256 hashes,
 * expire, and are revoked on logout/account deletion.
 */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw new HttpError(401, 'Please sign in.');
  const tokenHash = hashToken(token);
  const { rows } = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()`,
    [tokenHash],
  );
  if (!rows[0]) throw new HttpError(401, 'Your session has expired. Please sign in again.');
  req.userId = rows[0].user_id;
  req.tokenHash = tokenHash;
  next();
}

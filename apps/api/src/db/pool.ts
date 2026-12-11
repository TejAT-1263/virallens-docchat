import pg from 'pg';
import { config } from '../config.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  ssl: /sslmode=require|supabase|render\.com|neon\.tech/.test(config.DATABASE_URL)
    ? { rejectUnauthorized: false }
    : undefined,
});

export type Db = pg.PoolClient;

/**
 * Run `fn` inside a transaction that is scoped to one user.
 *
 * The transaction switches to the unprivileged `docchat_app` role and sets
 * `app.user_id`, so Postgres row-level security filters every read and rejects
 * every write that does not belong to this user — even if a query forgets its
 * `WHERE user_id = ...`. Both settings are LOCAL and vanish at COMMIT/ROLLBACK,
 * so pooled connections never carry one user's identity into another request.
 */
export async function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE docchat_app');
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Owner-privileged transaction. Only for auth, migrations and the job claimer. */
export async function withAdmin<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

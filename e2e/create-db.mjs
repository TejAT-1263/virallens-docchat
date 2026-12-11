// Creates the e2e database if it doesn't exist. Run before the API starts
// (Playwright launches web servers before globalSetup, so it can't live there).
import pg from 'pg';

const url = process.env.DATABASE_URL;
const name = url.split('/').pop();
const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, '/postgres') });
await admin.connect();
const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}"`);
await admin.end();

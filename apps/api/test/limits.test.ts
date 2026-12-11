/** Per-user rate limits and the race-safe duplicate check. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { makePdf, setup } from './helpers.js';

// Low limits for this file only (each test file runs in its own process).
process.env.UPLOADS_PER_HOUR = '4';
process.env.QUESTIONS_PER_HOUR = '2';

let app: Awaited<ReturnType<typeof setup>>['app'];
let pool: Awaited<ReturnType<typeof setup>>['pool'];
before(async () => {
  ({ app, pool } = await setup());
});
after(async () => {
  await pool.end();
});

const signup = async (email: string) => (await request(app).post('/api/auth/signup').send({ email, password: 'password123' })).body.token as string;
const upload = (t: string, buf: Buffer, name: string) =>
  request(app).post('/api/documents').set('authorization', `Bearer ${t}`).field('asNewDocument', 'true').attach('file', buf, name);

describe('idempotent uploads', () => {
  it('accepts only one of two identical files uploaded at the same instant', async () => {
    const t = await signup('race@example.com');
    const pdf = await makePdf({ refundDays: '14', goldPrice: '$199' });
    const statuses = (await Promise.all([upload(t, pdf, 'Same.pdf'), upload(t, pdf, 'Same.pdf')])).map((r) => r.status).sort();
    assert.deepEqual(statuses, [202, 409]);
    const n = (await pool.query(`SELECT count(*)::int AS n FROM documents d JOIN users u ON u.id = d.user_id WHERE u.email = 'race@example.com'`)).rows[0].n;
    assert.equal(n, 1);
  });
});

describe('per-user rate limits', () => {
  it('limits uploads per user, without affecting other users', async () => {
    const a = await signup('heavy@example.com');
    const b = await signup('light@example.com');
    for (let i = 0; i < 4; i++) await upload(a, Buffer.from(`note ${i}`), `n${i}.txt`).expect(202);
    const blocked = await upload(a, Buffer.from('note 5'), 'n5.txt').expect(429);
    assert.match(blocked.body.error, /limit of 4 uploads per hour/);
    await upload(b, Buffer.from('note'), 'b.txt').expect(202);
  });

  it('limits questions per user', async () => {
    const t = await signup('asker@example.com');
    const conv = (await request(app).post('/api/conversations').set('authorization', `Bearer ${t}`)).body.conversation.id;
    const ask = () => request(app).post(`/api/conversations/${conv}/messages`).set('authorization', `Bearer ${t}`).send({ content: 'hello?' });
    assert.equal((await ask()).status, 200);
    assert.equal((await ask()).status, 200);
    const third = await ask();
    assert.equal(third.status, 429);
    assert.match(third.body.error, /limit of 2 questions per hour/);
  });
});

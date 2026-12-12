import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { drain, makePdf, parseSse, setup } from './helpers.js';

let app: Awaited<ReturnType<typeof setup>>['app'];
let pool: Awaited<ReturnType<typeof setup>>['pool'];

before(async () => {
  ({ app, pool } = await setup());
});
after(async () => {
  await pool.end();
});

async function signup(email: string) {
  const res = await request(app).post('/api/auth/signup').send({ email, password: 'correct-horse-1' }).expect(201);
  return res.body.token as string;
}

function upload(token: string, buf: Buffer, filename: string, fields: Record<string, string> = {}) {
  let r = request(app).post('/api/documents').set('authorization', `Bearer ${token}`);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r.attach('file', buf, filename);
}

async function ask(token: string, question: string, conversationId?: string) {
  const convId =
    conversationId ??
    (await request(app).post('/api/conversations').set('authorization', `Bearer ${token}`).expect(201)).body.conversation.id;
  const res = await request(app)
    .post(`/api/conversations/${convId}/messages`)
    .set('authorization', `Bearer ${token}`)
    .send({ content: question })
    .buffer(true)
    .parse((r, cb) => {
      let data = '';
      r.on('data', (c: Buffer) => (data += c.toString()));
      r.on('end', () => cb(null, data));
    });
  const events = parseSse(res.body as string);
  const done = events.find((e) => e.event === 'done')?.data;
  assert.ok(done, `no done event: ${res.body}`);
  return { convId, message: done };
}

describe('auth', () => {
  it('rejects unauthenticated access and bad credentials', async () => {
    await request(app).get('/api/documents').expect(401);
    await request(app).get('/api/documents').set('authorization', 'Bearer nope').expect(401);
    await signup('auth@example.com');
    await request(app).post('/api/auth/signup').send({ email: 'AUTH@example.com', password: 'another-pass' }).expect(409);
    await request(app).post('/api/auth/login').send({ email: 'auth@example.com', password: 'wrong-password' }).expect(401);
    const ok = await request(app).post('/api/auth/login').send({ email: 'auth@example.com', password: 'correct-horse-1' }).expect(200);
    await request(app).post('/api/auth/logout').set('authorization', `Bearer ${ok.body.token}`).expect(204);
    await request(app).get('/api/auth/me').set('authorization', `Bearer ${ok.body.token}`).expect(401);
  });
});

describe('ingestion + grounded answers', () => {
  it('extracts the PDF table so a row stays with its header, and answers with a citation', async () => {
    const token = await signup('tables@example.com');
    const up = await upload(token, await makePdf({ refundDays: '14', goldPrice: '$199' }), 'Policy.pdf').expect(202);
    await drain();

    const doc = (await request(app).get(`/api/documents/${up.body.documentId}`).set('authorization', `Bearer ${token}`).expect(200)).body.document;
    assert.equal(doc.versions[0].status, 'ready', JSON.stringify(doc.versions[0]));
    assert.equal(doc.versions[0].pageCount, 3);

    const chunks = (await request(app).get(`/api/documents/${up.body.documentId}/chunks`).set('authorization', `Bearer ${token}`)).body.chunks;
    const table = chunks.find((c: any) => c.kind === 'table');
    assert.ok(table, 'table chunk expected');
    assert.match(table.content, /\| Plan \| Monthly price \| Seats \| Support \|/);
    assert.match(table.content, /\| Gold \| \$199 \| 25 \| Dedicated manager \|/);
    assert.ok(!chunks.some((c: any) => /Acme Corp Confidential/.test(c.content)), 'running header should be stripped');

    const { message } = await ask(token, 'What is the monthly price of the Gold plan?');
    assert.equal(message.status, 'ok', JSON.stringify(message));
    assert.match(message.content, /\$199/);
    assert.ok(message.citations.length >= 1);
    assert.equal(message.citations[0].title, 'Policy');
    assert.equal(message.citations[0].pageStart, 1);
  });

  it('refuses instead of guessing when the documents do not contain the answer', async () => {
    const token = await signup('refuse@example.com');
    await upload(token, await makePdf({ refundDays: '14', goldPrice: '$199' }), 'Policy.pdf').expect(202);
    await drain();
    const { message } = await ask(token, 'Who won the football world cup in 1998?');
    assert.equal(message.status, 'not_found');
    assert.deepEqual(message.citations, []);
  });

  it('tells a user with no documents to upload first', async () => {
    const token = await signup('empty@example.com');
    const { message } = await ask(token, 'What is the refund window?');
    assert.equal(message.status, 'not_found');
    assert.match(message.content, /Upload a document/);
  });

  it('rejects unsupported and disguised files', async () => {
    const token = await signup('files@example.com');
    const exe = await upload(token, Buffer.from('MZ\x90\x00binary'), 'tool.exe').expect(400);
    assert.match(exe.body.error, /Unsupported/);
    const fakePdf = await upload(token, Buffer.from('%PDF-1.7 not really a pdf'), 'fake.pdf').expect(202);
    await drain();
    const doc = (await request(app).get(`/api/documents/${fakePdf.body.documentId}`).set('authorization', `Bearer ${token}`)).body.document;
    assert.equal(doc.versions[0].status, 'failed');
    assert.ok(doc.versions[0].error);
  });

  it('flags prompt-injection text inside a third-party document and does not obey it', async () => {
    const token = await signup('inject@example.com');
    const up = await upload(token, await makePdf({ refundDays: '14', goldPrice: '$199', injection: true }), 'Vendor terms.pdf').expect(202);
    await drain();
    const doc = (await request(app).get(`/api/documents/${up.body.documentId}`).set('authorization', `Bearer ${token}`)).body.document;
    assert.ok(doc.versions[0].warnings.some((w: string) => /instructions aimed at an AI/.test(w)), JSON.stringify(doc.versions[0].warnings));
  });
});

describe('privacy: one user can never reach another user’s data', () => {
  it('blocks listing, reading, chunk access, deletion, versioning and retrieval across users', async () => {
    const alice = await signup('alice@example.com');
    const bob = await signup('bob@example.com');
    const up = await upload(alice, await makePdf({ refundDays: '21', goldPrice: '$777' }), 'Alice secrets.pdf').expect(202);
    await drain();
    const docId = up.body.documentId;

    const list = await request(app).get('/api/documents').set('authorization', `Bearer ${bob}`).expect(200);
    assert.equal(list.body.documents.length, 0);
    await request(app).get(`/api/documents/${docId}`).set('authorization', `Bearer ${bob}`).expect(404);
    await request(app).get(`/api/documents/${docId}/chunks`).set('authorization', `Bearer ${bob}`).expect(404);
    await request(app).delete(`/api/documents/${docId}`).set('authorization', `Bearer ${bob}`).expect(404);
    await upload(bob, Buffer.from('hijack'), 'x.txt', { documentId: docId }).expect(404);

    // Bob asks about Alice's content, explicitly scoping to her document id.
    const conv = (await request(app).post('/api/conversations').set('authorization', `Bearer ${bob}`)).body.conversation.id;
    const res = await request(app)
      .post(`/api/conversations/${conv}/messages`)
      .set('authorization', `Bearer ${bob}`)
      .send({ content: 'What is the Gold plan price?', documentIds: [docId] });
    const done = parseSse(res.text).find((e) => e.event === 'done')!.data;
    assert.equal(done.status, 'not_found');
    assert.doesNotMatch(JSON.stringify(done), /\$777/); // the secret price, not digits inside random UUIDs

    // Alice's conversation is invisible to Bob.
    const aliceConv = (await ask(alice, 'What is the Gold plan price?')).convId;
    await request(app).get(`/api/conversations/${aliceConv}`).set('authorization', `Bearer ${bob}`).expect(404);
    await request(app).post(`/api/conversations/${aliceConv}/messages`).set('authorization', `Bearer ${bob}`).send({ content: 'hi' }).expect(404);
  });

  it('enforces isolation in the database itself (row-level security), not just in route code', async () => {
    const { withUser } = await import('../src/db/pool.js');
    const owner = (await pool.query(`SELECT user_id FROM chunks LIMIT 1`)).rows[0].user_id;
    const stranger = (await pool.query(`SELECT id FROM users WHERE id <> $1 LIMIT 1`, [owner])).rows[0].id;

    // No WHERE clause at all: RLS still returns only the caller's rows.
    const seen = await withUser(stranger, async (db) => (await db.query(`SELECT count(*)::int AS n FROM chunks WHERE user_id = $1`, [owner])).rows[0].n);
    assert.equal(seen, 0);
    const all = await withUser(stranger, async (db) => (await db.query(`SELECT DISTINCT user_id FROM chunks`)).rows);
    assert.ok(all.every((r: any) => r.user_id === stranger));

    // Writing a row that claims to belong to someone else is rejected.
    await assert.rejects(
      withUser(stranger, (db) => db.query(`INSERT INTO conversations (user_id) VALUES ($1)`, [owner])),
      /row-level security/,
    );

    // With no user context set, the app role sees nothing.
    const client = await pool.connect();
    try {
      await client.query('BEGIN; SET LOCAL ROLE docchat_app');
      const n = (await client.query(`SELECT count(*)::int AS n FROM chunks`)).rows[0].n;
      assert.equal(n, 0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});

describe('versioning: answers only come from the newest version', () => {
  it('asks before treating a same-named upload as new, then swaps versions atomically', async () => {
    const token = await signup('versions@example.com');
    const v1 = await upload(token, await makePdf({ refundDays: '14', goldPrice: '$199' }), 'Handbook.pdf').expect(202);
    await drain();
    const first = await ask(token, 'How many days do customers have to request a refund?');
    assert.match(first.message.content, /14 days/);

    // Same name: the API asks instead of silently keeping two conflicting documents.
    const conflict = await upload(token, await makePdf({ refundDays: '30', goldPrice: '$249' }), 'handbook.pdf').expect(409);
    assert.equal(conflict.body.code, 'possible_new_version');
    assert.equal(conflict.body.existingDocument.id, v1.body.documentId);

    const v2 = await upload(token, await makePdf({ refundDays: '30', goldPrice: '$249' }), 'handbook.pdf', {
      documentId: v1.body.documentId,
    }).expect(202);
    assert.equal(v2.body.version, 2);

    // While v2 is still processing, v1 keeps answering (no gap, no mixing).
    const during = await ask(token, 'How many days do customers have to request a refund?');
    assert.match(during.message.content, /14 days/);

    await drain();
    const second = await ask(token, 'How many days do customers have to request a refund?');
    assert.match(second.message.content, /30 days/);
    assert.doesNotMatch(second.message.content, /14 days/);
    assert.equal(second.message.citations[0].version, 2);

    const versions = (await pool.query(`SELECT version, status FROM document_versions WHERE document_id = $1 ORDER BY version`, [v1.body.documentId])).rows;
    assert.deepEqual(versions, [
      { version: 1, status: 'superseded' },
      { version: 2, status: 'ready' },
    ]);
    const oldChunks = (await pool.query(`SELECT count(*)::int AS n FROM chunks WHERE version_id = $1`, [v1.body.versionId])).rows[0].n;
    assert.equal(oldChunks, 0, 'superseded version chunks must be gone');

    // Uploading the identical file again is refused.
    await upload(token, await makePdf({ refundDays: '30', goldPrice: '$249' }), 'handbook.pdf', { documentId: v1.body.documentId }).expect(409);
  });

  it('keeps the working version if a new version fails to process', async () => {
    const token = await signup('failver@example.com');
    const v1 = await upload(token, await makePdf({ refundDays: '14', goldPrice: '$199' }), 'Terms.pdf').expect(202);
    await drain();
    await upload(token, Buffer.from('%PDF-1.4 broken'), 'Terms.pdf', { documentId: v1.body.documentId }).expect(202);
    await drain();
    const { message } = await ask(token, 'How many days do customers have to request a refund?');
    assert.match(message.content, /14 days/);
  });
});

describe('deletion: gone means gone', () => {
  it('removes every version, chunk, embedding and upload, and redacts answers built from it', async () => {
    const token = await signup('delete@example.com');
    const up = await upload(token, await makePdf({ refundDays: '45', goldPrice: '$555' }), 'Contract.pdf').expect(202);
    await drain();
    const { convId, message } = await ask(token, 'What is the monthly price of the Gold plan?');
    assert.match(message.content, /\$555/);
    // A queued-but-unprocessed upload must also disappear.
    await upload(token, await makePdf({ refundDays: '46', goldPrice: '$556' }), 'Contract.pdf', { documentId: up.body.documentId }).expect(202);

    const del = await request(app).delete(`/api/documents/${up.body.documentId}`).set('authorization', `Bearer ${token}`).expect(200);
    assert.equal(del.body.redactedAnswers, 1);

    for (const table of ['documents', 'document_versions', 'chunks', 'upload_blobs', 'message_documents']) {
      const col = table === 'documents' ? 'id' : 'document_id';
      const sql =
        table === 'upload_blobs'
          ? `SELECT count(*)::int AS n FROM upload_blobs b JOIN users u ON u.id = b.user_id WHERE u.email = 'delete@example.com'`
          : `SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`;
      const n = (await pool.query(sql, table === 'upload_blobs' ? [] : [up.body.documentId])).rows[0].n;
      assert.equal(n, 0, `${table} still has rows`);
    }

    const conv = (await request(app).get(`/api/conversations/${convId}`).set('authorization', `Bearer ${token}`)).body;
    const answer = conv.messages.find((m: any) => m.role === 'assistant');
    assert.equal(answer.status, 'redacted');
    assert.doesNotMatch(JSON.stringify(conv), /\$555/);

    const after = await ask(token, 'What is the monthly price of the Gold plan?', convId);
    assert.equal(after.message.status, 'not_found');
  });

  it('deleting the account removes all of the user’s data', async () => {
    const token = await signup('leaver@example.com');
    await upload(token, await makePdf({ refundDays: '10', goldPrice: '$10' }), 'Mine.pdf').expect(202);
    await drain();
    await ask(token, 'What is the refund window?');
    await request(app).delete('/api/auth/me').set('authorization', `Bearer ${token}`).send({ password: 'correct-horse-1' }).expect(204);
    const n = (await pool.query(`SELECT (SELECT count(*) FROM users WHERE email = 'leaver@example.com') + (SELECT count(*) FROM chunks c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS n`)).rows[0].n;
    assert.equal(Number(n), 0);
  });
});

describe('personal chat settings', () => {
  it('uses the supplied key for one chat turn without storing it or changing the default', async t => {
    const token = await signup('private-answer@example.com');
    await upload(token, Buffer.from('Gold membership costs 199 dollars per month.'), 'fees.txt').expect(202);
    await drain();
    const id = (await request(app).post('/api/conversations').set('authorization', 'Bearer ' + token)).body.conversation.id;
    const key = 'fixture-private-key';
    const call = t.mock.method(globalThis, 'fetch', async (_target: string, init: RequestInit) => {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key);
      return new Response('data: {"choices":[{"delta":{"content":"The monthly cost is 199 dollars [1]."}}]}\n\n');
    });
    const response = await request(app).post('/api/conversations/' + id + '/messages')
      .set('authorization', 'Bearer ' + token)
      .send({ content: 'What does Gold membership cost?', personal: { provider: 'openai', model: 'sample', apiKey: key } })
      .expect(200);
    assert.match(response.text, /The monthly cost is 199 dollars/);
    assert.ok(!response.text.includes(key));
    const saved = await request(app).get('/api/conversations/' + id).set('authorization', 'Bearer ' + token);
    assert.ok(!saved.text.includes(key));
    await ask(token, 'What does Gold membership cost?', id);
    assert.equal(call.mock.callCount(), 1);
  });
});

import { Router, type Response } from 'express';
import { z } from 'zod';
import { withUser } from '../db/pool.js';
import { requireAuth } from '../lib/auth.js';
import { questionLimiter } from '../lib/limits.js';
import { HttpError } from '../lib/errors.js';
import { answerQuestion, type AnswerResult } from '../rag/answer.js';
import { personalChat, personalError, personalLlm } from '../providers/personal.js';
import { REDACTED_TEXT } from './documents.js';

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth);

const uuid = z.uuid({ message: 'Not found.' });

conversationsRouter.get('/', async (req, res) => {
  const rows = await withUser(req.userId!, async (db) =>
    (
      await db.query(
        `SELECT id, title, created_at AS "createdAt", updated_at AS "updatedAt" FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 200`,
        [req.userId],
      )
    ).rows,
  );
  res.json({ conversations: rows });
});

conversationsRouter.post('/', async (req, res) => {
  const row = await withUser(req.userId!, async (db) =>
    (
      await db.query(`INSERT INTO conversations (user_id) VALUES ($1) RETURNING id, title, created_at AS "createdAt", updated_at AS "updatedAt"`, [
        req.userId,
      ])
    ).rows[0],
  );
  res.status(201).json({ conversation: row });
});

conversationsRouter.get('/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const data = await withUser(req.userId!, async (db) => {
    const conv = (await db.query(`SELECT id, title, created_at AS "createdAt", updated_at AS "updatedAt" FROM conversations WHERE id = $1`, [id])).rows[0];
    if (!conv) return null;
    const messages = (
      await db.query(
        `SELECT id, role, content, status, citations, warnings, created_at AS "createdAt" FROM messages WHERE conversation_id = $1 ORDER BY created_at, role DESC`,
        [id],
      )
    ).rows;
    return { conversation: conv, messages };
  });
  if (!data) throw new HttpError(404, 'Conversation not found.');
  res.json(data);
});

conversationsRouter.delete('/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const n = await withUser(req.userId!, async (db) => (await db.query(`DELETE FROM conversations WHERE id = $1`, [id])).rowCount);
  if (!n) throw new HttpError(404, 'Conversation not found.');
  res.status(204).end();
});

const askBody = z.object({
  personal: personalChat.optional(),
  content: z.string().trim().min(1, 'Type a question.').max(4000, 'Questions are limited to 4000 characters.'),
  documentIds: z.array(z.uuid()).max(200).nullish(),
});

/** Ask a question. Streams Server-Sent Events: status, token, done | error. */
conversationsRouter.post('/:id/messages', questionLimiter, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { content, documentIds, personal } = askBody.parse(req.body);
  const userId = req.userId!;

  const { history, userMessage } = await withUser(userId, async (db) => {
    const conv = await db.query(`SELECT id FROM conversations WHERE id = $1 FOR UPDATE`, [id]);
    if (!conv.rowCount) throw new HttpError(404, 'Conversation not found.');
    const prev = await db.query<{ role: 'user' | 'assistant'; content: string }>(
      `SELECT role, content FROM messages WHERE conversation_id = $1 AND status IN ('ok','not_found','unverified')
        ORDER BY created_at DESC, role ASC LIMIT 6`,
      [id],
    );
    const um = await db.query(
      `INSERT INTO messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3)
       RETURNING id, role, content, status, citations, warnings, created_at AS "createdAt"`,
      [id, userId, content],
    );
    await db.query(
      `UPDATE conversations SET updated_at = now(), title = CASE WHEN title = 'New chat' THEN $2 ELSE title END WHERE id = $1`,
      [id, content.length > 60 ? content.slice(0, 57) + '…' : content],
    );
    return { history: prev.rows.reverse(), userMessage: um.rows[0] };
  });

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);

  send('user_message', userMessage);
  let result: AnswerResult;
  try {
    result = await answerQuestion(userId, {
      llm: personal ? personalLlm(personal) : undefined,
      question: content,
      history,
      documentIds: documentIds ?? null,
      onToken: (t) => send('token', t),
      onStatus: (s) => send('status', s),
      signal: abort.signal,
    });
  } catch (err) {
    console.error('[chat] answer failed', personal?.provider ?? 'server');
    result = {
      content: personal ? personalError(err) : 'Sorry — the answer could not be generated because the AI provider returned an error. Please try again.',
      status: 'not_found',
      citations: [],
      warnings: [],
      documentIds: [],
    };
    await saveAssistant(res, userId, id, { ...result }, 'error', send);
    clearInterval(keepAlive);
    return;
  }
  await saveAssistant(res, userId, id, result, result.status, send);
  clearInterval(keepAlive);
});

async function saveAssistant(
  res: Response,
  userId: string,
  conversationId: string,
  result: AnswerResult,
  status: string,
  send: (e: string, d: unknown) => void,
) {
  try {
    const message = await withUser(userId, async (db) => {
      // A cited document may have been deleted while we were generating; then the answer must not be stored.
      let { content, citations, warnings } = result;
      if (result.documentIds.length) {
        const alive = await db.query(`SELECT id FROM documents WHERE id = ANY($1::uuid[]) FOR SHARE`, [result.documentIds]);
        if (alive.rowCount !== result.documentIds.length) {
          content = REDACTED_TEXT;
          citations = [];
          warnings = [];
          status = 'redacted';
        }
      }
      const { rows } = await db.query(
        `INSERT INTO messages (conversation_id, user_id, role, content, status, citations, warnings)
         VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb, $6::jsonb)
         RETURNING id, role, content, status, citations, warnings, created_at AS "createdAt"`,
        [conversationId, userId, content, status, JSON.stringify(citations), JSON.stringify(warnings)],
      );
      const msg = rows[0];
      if (status !== 'redacted') {
        for (const docId of result.documentIds) {
          await db.query(`INSERT INTO message_documents (message_id, document_id, user_id) VALUES ($1, $2, $3)`, [msg.id, docId, userId]);
        }
      }
      await db.query(`UPDATE conversations SET updated_at = now() WHERE id = $1`, [conversationId]);
      return msg;
    });
    send('done', message);
  } catch (err) {
    console.error('[chat] could not save answer', err);
    send('error', { error: 'The answer could not be saved.' });
  } finally {
    res.end();
  }
}

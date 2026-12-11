import { createHash } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { withUser } from '../db/pool.js';
import { requireAuth } from '../lib/auth.js';
import { uploadLimiter } from '../lib/limits.js';
import { HttpError } from '../lib/errors.js';
import { detectKind, MIME } from '../ingest/parse.js';
import { IngestError } from '../ingest/types.js';

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

const uuid = z.uuid({ message: 'Not found.' });

const DOC_SELECT = `
  SELECT d.id, d.title, d.created_at AS "createdAt", d.updated_at AS "updatedAt", d.current_version_id AS "currentVersionId",
         COALESCE((SELECT json_agg(json_build_object(
                    'id', v.id, 'version', v.version, 'filename', v.filename, 'mimeType', v.mime_type,
                    'sizeBytes', v.size_bytes, 'status', v.status, 'error', v.error, 'pageCount', v.page_count,
                    'chunkCount', v.chunk_count, 'summary', v.summary, 'warnings', v.warnings,
                    'createdAt', v.created_at, 'processedAt', v.processed_at) ORDER BY v.version DESC)
                   FROM document_versions v WHERE v.document_id = d.id), '[]'::json) AS versions
    FROM documents d`;

documentsRouter.get('/', async (req, res) => {
  const docs = await withUser(req.userId!, async (db) => (await db.query(`${DOC_SELECT} WHERE d.user_id = $1 ORDER BY d.updated_at DESC`, [req.userId])).rows);
  res.json({ documents: docs });
});

documentsRouter.get('/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const doc = await withUser(req.userId!, async (db) => (await db.query(`${DOC_SELECT} WHERE d.id = $1`, [id])).rows[0]);
  if (!doc) throw new HttpError(404, 'Document not found.');
  res.json({ document: doc });
});

/** What we actually extracted — lets users check table parsing and see what's inside a file they didn't write. */
documentsRouter.get('/:id/chunks', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const chunks = await withUser(req.userId!, async (db) => {
    // Same answer as GET /:id for a document that isn't yours: not found, not an empty list.
    if (!(await db.query(`SELECT 1 FROM documents WHERE id = $1`, [id])).rowCount) throw new HttpError(404, 'Document not found.');
    const { rows } = await db.query(
      `SELECT c.id, c.chunk_index AS "index", c.kind, c.page_start AS "pageStart", c.page_end AS "pageEnd", c.heading, c.content
         FROM chunks c JOIN documents d ON d.current_version_id = c.version_id
        WHERE d.id = $1 ORDER BY c.chunk_index LIMIT 2000`,
      [id],
    );
    return rows;
  });
  res.json({ chunks });
});

const uploadBody = z.object({
  documentId: uuid.optional(),
  asNewDocument: z.enum(['true', 'false']).optional(),
});

documentsRouter.post('/', uploadLimiter, upload.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) throw new HttpError(400, 'Choose a file to upload.');
  const body = uploadBody.parse(req.body ?? {});
  const filename = cleanFilename(file.originalname);

  let kind;
  try {
    kind = detectKind(filename, file.buffer);
  } catch (err) {
    if (err instanceof IngestError) throw new HttpError(400, err.message);
    throw err;
  }
  const sha256 = createHash('sha256').update(file.buffer).digest('hex');
  const title = filename.replace(/\.[^.]+$/, '').slice(0, 200) || filename;

  const result = await withUser(req.userId!, async (db) => {
    // Serialise this user's uploads: two identical files sent at the same instant
    // would otherwise both pass the duplicate check before either is saved.
    // Transaction-scoped, so it is released at COMMIT/ROLLBACK; other users are unaffected.
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [req.userId]);
    let documentId = body.documentId;
    if (documentId) {
      const { rows } = await db.query<{ id: string; sha256: string | null }>(
        `SELECT d.id, v.sha256 FROM documents d LEFT JOIN document_versions v ON v.id = d.current_version_id WHERE d.id = $1 FOR UPDATE OF d`,
        [documentId],
      );
      if (!rows[0]) throw new HttpError(404, 'Document not found.');
      if (rows[0].sha256 === sha256) throw new HttpError(409, 'This file is identical to the current version.', { code: 'identical' });
      const pending = await db.query(
        `SELECT 1 FROM document_versions WHERE document_id = $1 AND sha256 = $2 AND status IN ('queued','processing')`,
        [documentId, sha256],
      );
      if (pending.rowCount) throw new HttpError(409, 'This file is already being processed as a new version.', { code: 'identical' });
    } else {
      const dup = await db.query<{ id: string; title: string }>(
        // Same bytes as a live version, or as an upload still queued/processing.
        `SELECT d.id, d.title FROM document_versions v JOIN documents d ON d.id = v.document_id
          WHERE v.sha256 = $1 AND (v.id = d.current_version_id OR v.status IN ('queued','processing')) LIMIT 1`,
        [sha256],
      );
      if (dup.rows[0]) {
        throw new HttpError(409, `You already uploaded this exact file as “${dup.rows[0].title}”.`, { code: 'duplicate', existingDocument: dup.rows[0] });
      }
      if (body.asNewDocument !== 'true') {
        // Same name as an existing document: probably a newer version. Ask rather than guess —
        // silently keeping both would let answers come from the outdated one.
        const same = await db.query<{ id: string; title: string }>(
          `SELECT id, title FROM documents WHERE lower(title) = lower($1) LIMIT 1`,
          [title],
        );
        if (same.rows[0]) {
          throw new HttpError(409, `You already have a document called “${same.rows[0].title}”. Is this a new version of it?`, {
            code: 'possible_new_version',
            existingDocument: same.rows[0],
          });
        }
      }
      const ins = await db.query<{ id: string }>(`INSERT INTO documents (user_id, title) VALUES ($1, $2) RETURNING id`, [req.userId, title]);
      documentId = ins.rows[0]!.id;
    }

    const { rows } = await db.query<{ id: string; version: number }>(
      `INSERT INTO document_versions (document_id, user_id, version, filename, mime_type, size_bytes, sha256, status)
       VALUES ($1, $2, COALESCE((SELECT max(version) FROM document_versions WHERE document_id = $1), 0) + 1, $3, $4, $5, $6, 'queued')
       RETURNING id, version`,
      [documentId, req.userId, filename, MIME[kind], file.size, sha256],
    );
    await db.query(`INSERT INTO upload_blobs (version_id, user_id, data) VALUES ($1, $2, $3)`, [rows[0]!.id, req.userId, file.buffer]);
    await db.query(`UPDATE documents SET updated_at = now() WHERE id = $1`, [documentId]);
    return { documentId: documentId!, versionId: rows[0]!.id, version: rows[0]!.version };
  });

  res.status(202).json(result);
});

/**
 * Hard delete. Removes the document, every version, every chunk/embedding and
 * any pending upload, and redacts chat answers that were built from it, all in
 * one transaction. Nothing is soft-deleted.
 */
documentsRouter.delete('/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const redacted = await withUser(req.userId!, async (db) => {
    const exists = await db.query(`SELECT 1 FROM documents WHERE id = $1 FOR UPDATE`, [id]);
    if (!exists.rowCount) throw new HttpError(404, 'Document not found.');
    const r = await db.query(
      `UPDATE messages SET content = $2, citations = '[]'::jsonb, warnings = '[]'::jsonb, status = 'redacted'
        WHERE id IN (SELECT message_id FROM message_documents WHERE document_id = $1)`,
      [id, REDACTED_TEXT],
    );
    await db.query(`DELETE FROM documents WHERE id = $1`, [id]);
    return r.rowCount ?? 0;
  });
  res.json({ deleted: true, redactedAnswers: redacted });
});

/** Remove a failed or superseded version's record (the current version can't be removed on its own). */
documentsRouter.delete('/:id/versions/:versionId', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const versionId = uuid.parse(req.params.versionId);
  await withUser(req.userId!, async (db) => {
    const { rows } = await db.query<{ current_version_id: string | null }>(
      `SELECT d.current_version_id FROM documents d JOIN document_versions v ON v.document_id = d.id WHERE d.id = $1 AND v.id = $2 FOR UPDATE OF d`,
      [id, versionId],
    );
    if (!rows[0]) throw new HttpError(404, 'Version not found.');
    if (rows[0].current_version_id === versionId) throw new HttpError(400, 'This is the current version. Delete the whole document instead.');
    await db.query(`DELETE FROM document_versions WHERE id = $1`, [versionId]);
  });
  res.status(204).end();
});

export const REDACTED_TEXT = 'This answer was removed because a document it was based on has been deleted.';

function cleanFilename(name: string): string {
  // Multer/busboy decode non-ASCII filenames as latin1; recover UTF-8 when that's what was sent.
  let n = name;
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  if (!utf8.includes('�') && utf8 !== name) n = utf8;
  n = n.split(/[\\/]/).pop() ?? n;
  // eslint-disable-next-line no-control-regex
  n = n.replace(/[\u0000-\u001f]/g, '').trim();
  return n.slice(0, 200) || 'document';
}

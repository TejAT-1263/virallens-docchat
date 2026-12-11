import { config } from '../config.js';
import { pool, withAdmin, withUser } from '../db/pool.js';
import { embedAll, getEmbedder } from '../providers/index.js';
import { chunkBlocks, embeddingText } from './chunk.js';
import { detectKind, parseDocument } from './parse.js';
import { reviewDocument } from './review.js';
import { IngestError } from './types.js';

const MAX_CHUNKS = 6000;

export const toVector = (v: number[]) => `[${v.join(',')}]`;

/** Claim one queued version (owner connection, across users) and process it as that user. */
export async function processNextJob(): Promise<boolean> {
  const job = await withAdmin(async (db) => {
    const { rows } = await db.query<{ id: string; user_id: string }>(
      `UPDATE document_versions SET status = 'processing'
        WHERE id = (SELECT id FROM document_versions WHERE status = 'queued'
                    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, user_id`,
    );
    return rows[0];
  });
  if (!job) return false;
  await processVersion(job.user_id, job.id);
  return true;
}

export async function processVersion(userId: string, versionId: string): Promise<void> {
  try {
    const loaded = await withUser(userId, async (db) => {
      const { rows } = await db.query<{ filename: string; title: string; data: Buffer }>(
        `SELECT v.filename, d.title, b.data
           FROM document_versions v
           JOIN documents d ON d.id = v.document_id
           JOIN upload_blobs b ON b.version_id = v.id
          WHERE v.id = $1`,
        [versionId],
      );
      return rows[0];
    });
    if (!loaded) return; // deleted while queued

    const kind = detectKind(loaded.filename, loaded.data);
    const parsed = await parseDocument(kind, loaded.data, config.MAX_PAGES);
    let chunks = chunkBlocks(parsed.blocks);
    const warnings = [...parsed.warnings];
    if (chunks.length > MAX_CHUNKS) {
      warnings.push(`This document is very large; only the first ${MAX_CHUNKS} sections were indexed.`);
      chunks = chunks.slice(0, MAX_CHUNKS);
    }
    if (chunks.length === 0) throw new IngestError('No readable text was found in this file.');

    const embeddings = await embedAll(
      chunks.map((c) => embeddingText(loaded.title, c)),
      'document',
    );
    const review = await reviewDocument(loaded.title, parsed.blocks);
    warnings.unshift(...review.warnings);
    const embeddingModel = getEmbedder().id;

    await withUser(userId, async (db) => {
      // Lock the version + document so a concurrent delete/upload can't interleave.
      const { rows } = await db.query<{ document_id: string; version: number; current_version: number | null; current_version_id: string | null }>(
        `SELECT v.document_id, v.version, cv.version AS current_version, d.current_version_id
           FROM document_versions v
           JOIN documents d ON d.id = v.document_id
           LEFT JOIN document_versions cv ON cv.id = d.current_version_id
          WHERE v.id = $1
          FOR UPDATE OF v, d`,
        [versionId],
      );
      const v = rows[0];
      if (!v) return; // deleted during processing; FK cascade already removed everything

      for (let i = 0; i < chunks.length; i += 200) {
        const slice = chunks.slice(i, i + 200);
        const params: unknown[] = [];
        const values = slice.map((c, j) => {
          const idx = i + j;
          params.push(userId, v.document_id, versionId, idx, c.kind, c.pageStart, c.pageEnd, c.heading, c.content, toVector(embeddings[idx]!), embeddingModel);
          const b = params.length - 11;
          return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10}::vector,$${b + 11})`;
        });
        await db.query(
          `INSERT INTO chunks (user_id, document_id, version_id, chunk_index, kind, page_start, page_end, heading, content, embedding, embedding_model)
           VALUES ${values.join(',')}`,
          params,
        );
      }

      const isNewest = v.current_version === null || v.version > v.current_version;
      await db.query(
        `UPDATE document_versions
            SET status = $2, page_count = $3, chunk_count = $4, summary = $5, warnings = $6::jsonb, processed_at = now(), error = NULL
          WHERE id = $1`,
        [versionId, isNewest ? 'ready' : 'superseded', parsed.pageCount, chunks.length, review.summary, JSON.stringify(warnings)],
      );

      if (isNewest) {
        // Atomic switch: the old version's chunks disappear in the same transaction
        // the new ones become visible, so no answer can ever mix the two.
        if (v.current_version_id) {
          await db.query(`DELETE FROM chunks WHERE version_id = $1`, [v.current_version_id]);
          await db.query(`UPDATE document_versions SET status = 'superseded' WHERE id = $1`, [v.current_version_id]);
        }
        await db.query(`UPDATE documents SET current_version_id = $2, updated_at = now() WHERE id = $1`, [v.document_id, versionId]);
      } else {
        await db.query(`DELETE FROM chunks WHERE version_id = $1`, [versionId]);
      }
      // The raw file is not kept once indexed (data minimisation).
      await db.query(`DELETE FROM upload_blobs WHERE version_id = $1`, [versionId]);
    });
  } catch (err) {
    const message =
      err instanceof IngestError ? err.message : `Processing failed: ${(err as Error).message ?? 'unknown error'}`.slice(0, 500);
    if (!(err instanceof IngestError)) console.error(`[worker] version ${versionId} failed`, err);
    await withUser(userId, async (db) => {
      await db.query(`UPDATE document_versions SET status = 'failed', error = $2, processed_at = now() WHERE id = $1`, [versionId, message]);
      await db.query(`DELETE FROM upload_blobs WHERE version_id = $1`, [versionId]);
    }).catch((e) => console.error('[worker] could not record failure', e));
  }
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export async function recoverStuckJobs(): Promise<void> {
  // A crash mid-processing leaves rows in 'processing'; requeue those that still have their upload.
  await pool.query(
    `UPDATE document_versions v SET status = 'queued'
      WHERE status = 'processing' AND EXISTS (SELECT 1 FROM upload_blobs b WHERE b.version_id = v.id)`,
  );
  await pool.query(
    `UPDATE document_versions v SET status = 'failed', error = 'Processing was interrupted. Please upload the file again.'
      WHERE status IN ('processing','queued') AND NOT EXISTS (SELECT 1 FROM upload_blobs b WHERE b.version_id = v.id)`,
  );
}

export function startWorker(): void {
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      while (await processNextJob()) {
        /* drain the queue */
      }
    } catch (err) {
      console.error('[worker] tick failed', err);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, config.WORKER_POLL_MS);
  void tick();
}

export function stopWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Re-embed every chunk whose embedding_model differs from the configured
 * embedding provider (e.g. after switching EMBEDDING_PROVIDER).
 * Chunk text is kept, so the original files are not needed.
 */
import { pool } from '../db/pool.js';
import { embedAll, getEmbedder } from '../providers/index.js';
import { embeddingText } from './chunk.js';
import { toVector } from './worker.js';

async function main() {
  const model = getEmbedder().id;
  let total = 0;
  for (;;) {
    const { rows } = await pool.query<{
      id: string;
      title: string;
      kind: 'text' | 'table';
      page_start: number | null;
      page_end: number | null;
      heading: string | null;
      content: string;
    }>(
      `SELECT c.id, d.title, c.kind, c.page_start, c.page_end, c.heading, c.content
         FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.embedding_model <> $1 LIMIT 200`,
      [model],
    );
    if (!rows.length) break;
    const vectors = await embedAll(
      rows.map((r) =>
        embeddingText(r.title, { kind: r.kind, pageStart: r.page_start, pageEnd: r.page_end, heading: r.heading, content: r.content }),
      ),
      'document',
    );
    for (let i = 0; i < rows.length; i++) {
      await pool.query(`UPDATE chunks SET embedding = $2::vector, embedding_model = $3 WHERE id = $1`, [rows[i]!.id, toVector(vectors[i]!), model]);
    }
    total += rows.length;
    console.log(`[reindex] ${total} chunks re-embedded`);
  }
  console.log(`[reindex] done; all chunks use ${model}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

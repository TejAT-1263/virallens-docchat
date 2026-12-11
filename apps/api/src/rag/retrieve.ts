import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { toVector } from '../ingest/worker.js';
import { embedAll, getEmbedder } from '../providers/index.js';
import { STOP } from '../providers/mock.js';

export interface RetrievedChunk {
  id: string;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  kind: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  content: string;
  similarity: number;
  keywordRank: number | null;
  score: number;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  bestSimilarity: number;
  keywordHits: number;
  searchedDocuments: number;
  staleEmbeddings: boolean;
}

const CANDIDATES = 40;
const RRF_K = 60;

/**
 * Hybrid retrieval over the user's CURRENT document versions only.
 * - Vector search catches paraphrases ("time off" ~ "annual leave").
 * - Keyword search (Postgres full-text) catches exact identifiers, codes and
 *   numbers that embeddings blur ("clause 14.2", "SKU-4471").
 * Results are fused with Reciprocal Rank Fusion.
 * Runs inside withUser(), so RLS restricts it to the caller's rows regardless.
 */
export async function retrieve(db: Db, question: string, documentIds: string[] | null): Promise<RetrievalResult> {
  const embeddingModel = getEmbedder().id;
  const scope = documentIds?.length ? documentIds : null;

  const { rows: docRows } = await db.query<{ n: string; stale: boolean }>(
    `SELECT count(*) AS n,
            bool_or(EXISTS (SELECT 1 FROM chunks c WHERE c.version_id = d.current_version_id AND c.embedding_model <> $2)) AS stale
       FROM documents d
      WHERE d.current_version_id IS NOT NULL AND ($1::uuid[] IS NULL OR d.id = ANY($1::uuid[]))`,
    [scope, embeddingModel],
  );
  const searchedDocuments = Number(docRows[0]?.n ?? 0);
  const staleEmbeddings = Boolean(docRows[0]?.stale);
  if (searchedDocuments === 0) return { chunks: [], bestSimilarity: 0, keywordHits: 0, searchedDocuments, staleEmbeddings };

  const [qVec] = await embedAll([question], 'query');
  const scopeSql = `c.version_id IN (SELECT current_version_id FROM documents d
                                      WHERE d.current_version_id IS NOT NULL AND ($1::uuid[] IS NULL OR d.id = ANY($1::uuid[])))`;

  const vector = await db.query<{ id: string; sim: number }>(
    `SELECT c.id, 1 - (c.embedding <=> $2::vector) AS sim
       FROM chunks c
      WHERE ${scopeSql} AND c.embedding_model = $3
      ORDER BY c.embedding <=> $2::vector
      LIMIT ${CANDIDATES}`,
    [scope, toVector(qVec!), embeddingModel],
  );

  // OR-of-terms query: natural-language questions rarely match with AND semantics.
  const terms = keywordTerms(question);
  const keyword = terms.length
    ? await db.query<{ id: string; rank: number }>(
        `SELECT c.id, ts_rank_cd(c.tsv, q) AS rank
           FROM chunks c, to_tsquery('english', $2) q
          WHERE ${scopeSql} AND c.tsv @@ q
          ORDER BY rank DESC
          LIMIT ${CANDIDATES}`,
        [scope, terms.map((t) => `'${t}'`).join(' | ')],
      )
    : { rows: [] as Array<{ id: string; rank: number }> };

  const fused = new Map<string, { score: number; sim: number | null; kw: number | null }>();
  vector.rows.forEach((r, i) => fused.set(r.id, { score: 1 / (RRF_K + i + 1), sim: Number(r.sim), kw: null }));
  keyword.rows.forEach((r, i) => {
    const e = fused.get(r.id) ?? { score: 0, sim: null, kw: null };
    e.score += 1 / (RRF_K + i + 1);
    e.kw = i + 1;
    fused.set(r.id, e);
  });

  const top = [...fused.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, config.RETRIEVAL_TOP_K);
  if (!top.length) return { chunks: [], bestSimilarity: 0, keywordHits: 0, searchedDocuments, staleEmbeddings };

  const { rows } = await db.query<{
    id: string;
    document_id: string;
    version_id: string;
    version: number;
    title: string;
    kind: 'text' | 'table';
    page_start: number | null;
    page_end: number | null;
    heading: string | null;
    content: string;
    sim: number;
  }>(
    `SELECT c.id, c.document_id, c.version_id, v.version, d.title, c.kind, c.page_start, c.page_end, c.heading, c.content,
            1 - (c.embedding <=> $2::vector) AS sim
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN document_versions v ON v.id = c.version_id
      WHERE c.id = ANY($1::uuid[]) AND c.embedding_model = $3`,
    [top.map(([id]) => id), toVector(qVec!), embeddingModel],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chunks: RetrievedChunk[] = [];
  for (const [id, f] of top) {
    const r = byId.get(id);
    if (!r) continue;
    chunks.push({
      id,
      documentId: r.document_id,
      versionId: r.version_id,
      version: r.version,
      title: r.title,
      kind: r.kind,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      heading: r.heading,
      content: r.content,
      similarity: Number(r.sim),
      keywordRank: f.kw,
      score: f.score,
    });
  }
  return {
    chunks,
    bestSimilarity: Math.max(0, ...chunks.map((c) => c.similarity)),
    keywordHits: keyword.rows.length,
    searchedDocuments,
    staleEmbeddings,
  };
}

/** Raw words (no stemming — Postgres applies the english stemmer), keeping codes like "14.2" or "sku-4471". */
export function keywordTerms(question: string): string[] {
  const words = question.toLowerCase().match(/[a-z0-9][a-z0-9.\-]*[a-z0-9]|[a-z0-9]/g) ?? [];
  return [...new Set(words.filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w))))].slice(0, 24);
}

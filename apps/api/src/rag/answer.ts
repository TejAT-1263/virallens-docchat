import { config } from '../config.js';
import { withUser } from '../db/pool.js';
import { escapeAttr } from '../ingest/review.js';
import { getLlm } from '../providers/index.js';
import type { ChatMessage } from '../providers/types.js';
import { ANSWER_SYSTEM, NOT_FOUND_MARKER, STANDALONE_SYSTEM } from './prompts.js';
import { retrieve, type RetrievedChunk } from './retrieve.js';

export type AnswerStatus = 'ok' | 'not_found' | 'unverified';

export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  kind: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  snippet: string;
}

export interface AnswerResult {
  content: string;
  status: AnswerStatus;
  citations: Citation[];
  warnings: string[];
  documentIds: string[];
}

export interface AnswerOptions {
  question: string;
  history: ChatMessage[];
  documentIds: string[] | null;
  onToken?: (t: string) => void;
  onStatus?: (s: string) => void;
  signal?: AbortSignal;
}

export async function answerQuestion(userId: string, opts: AnswerOptions): Promise<AnswerResult> {
  const llm = getLlm();

  // 1. Make follow-ups ("what about the second plan?") searchable on their own.
  let searchQuery = opts.question;
  if (opts.history.length > 0) {
    opts.onStatus?.('Understanding your question…');
    try {
      const transcript = opts.history
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1200)}`)
        .join('\n');
      const rewritten = await llm.complete({
        system: STANDALONE_SYSTEM,
        messages: [{ role: 'user', content: `Conversation:\n${transcript}\n\nLatest question: ${opts.question}` }],
        maxTokens: 200,
        signal: opts.signal,
      });
      if (rewritten.trim() && rewritten.length < 1000) searchQuery = rewritten.trim();
    } catch {
      /* fall back to the raw question */
    }
  }

  // 2. Retrieve from current versions only.
  opts.onStatus?.('Searching your documents…');
  // Short user-scoped transaction; the slow LLM call below holds no DB connection.
  const r = await withUser(userId, (db) => retrieve(db, searchQuery, opts.documentIds));
  const warnings: string[] = [];
  if (r.staleEmbeddings) warnings.push('Some documents were indexed with a different embedding model and were not searched. Run `npm run reindex`.');

  if (r.searchedDocuments === 0) {
    return {
      content: opts.documentIds?.length
        ? 'None of the selected documents are ready yet, so there is nothing to search.'
        : 'You have no processed documents yet. Upload a document first, then ask about it.',
      status: 'not_found',
      citations: [],
      warnings,
      documentIds: [],
    };
  }

  // 3. Refuse before generation when nothing is even loosely relevant.
  if (!r.chunks.length || (r.bestSimilarity < config.minSimilarity && r.keywordHits === 0)) {
    return notFound('I could not find anything relevant to this question in your documents.', warnings);
  }

  // 4. Grounded generation.
  opts.onStatus?.('Writing answer…');
  const sources = r.chunks;
  const prompt = buildPrompt(opts.question, searchQuery, sources);
  let raw = '';
  let buffered = '';
  let decided = false;
  for await (const token of llm.stream({
    system: ANSWER_SYSTEM,
    messages: [...opts.history.slice(-4), { role: 'user', content: prompt }],
    maxTokens: 1500,
    signal: opts.signal,
  })) {
    raw += token;
    if (!decided) {
      buffered += token;
      const trimmed = buffered.trimStart();
      if (trimmed.length < NOT_FOUND_MARKER.length && NOT_FOUND_MARKER.startsWith(trimmed)) continue;
      decided = true;
      if (!trimmed.startsWith(NOT_FOUND_MARKER)) opts.onToken?.(buffered);
      continue;
    }
    if (!raw.trimStart().startsWith(NOT_FOUND_MARKER)) opts.onToken?.(token);
  }

  const text = raw.trim();
  if (text.startsWith(NOT_FOUND_MARKER) || !text) {
    const why = text.slice(NOT_FOUND_MARKER.length).trim();
    return notFound(why ? `I couldn't find this in your documents. ${why}` : "I couldn't find this in your documents.", warnings);
  }
  return verify(text, sources, opts.question, warnings);
}

function notFound(content: string, warnings: string[]): AnswerResult {
  return { content, status: 'not_found', citations: [], warnings, documentIds: [] };
}

export function buildPrompt(question: string, searchQuery: string, sources: RetrievedChunk[]): string {
  const blocks = sources
    .map((s, i) => {
      const pages = s.pageStart ? (s.pageEnd && s.pageEnd !== s.pageStart ? `${s.pageStart}-${s.pageEnd}` : `${s.pageStart}`) : 'n/a';
      // Neutralise any closing tags inside document text so it can't break out of its <source> block.
      const body = s.content.replace(/<\/?(source|sources|question)\b/gi, (m) => m.replace('<', '‹'));
      return `<source id="${i + 1}" document="${escapeAttr(s.title)}" version="${s.version}" pages="${pages}"${s.heading ? ` section="${escapeAttr(s.heading)}"` : ''} type="${s.kind}">\n${body}\n</source>`;
    })
    .join('\n');
  const interpreted = searchQuery !== question ? `\n<interpreted_question>${searchQuery}</interpreted_question>` : '';
  return `<sources>\n${blocks}\n</sources>\n\n<question>${question}</question>${interpreted}\n\nAnswer the question using only the sources above, citing them like [1].`;
}

const CITE_RE = /\[(\d{1,2})\](?!\()/g;

/**
 * Post-generation checks. The model is told to cite and to copy figures
 * exactly; here we check that it did, instead of trusting it:
 *  - citations must point at sources that exist (invalid ones are removed),
 *  - an answer with no valid citation is marked unverified,
 *  - every number in a cited sentence must literally appear in the cited source(s).
 */
export function verify(text: string, sources: RetrievedChunk[], question: string, warnings: string[]): AnswerResult {
  const used = new Set<number>();
  let invalid = 0;
  const content = text.replace(CITE_RE, (m, d: string) => {
    const n = Number(d);
    if (n >= 1 && n <= sources.length) {
      used.add(n);
      return m;
    }
    invalid++;
    return '';
  });
  if (invalid) warnings.push('The answer referenced sources that do not exist; those references were removed.');

  let status: AnswerStatus = 'ok';
  if (used.size === 0) {
    status = 'unverified';
    warnings.push('This answer does not cite any passage from your documents. Treat it with caution.');
  }

  const norm = (s: string) => s.replace(/(\d),(?=\d{3}\b)/g, '$1');
  const questionNums = new Set(numbersIn(norm(question)));
  const unmatched = new Set<string>();
  const sentences = content.split(/(?<=[.!?])\s+|\n+/);
  for (const sentence of sentences) {
    const cites = [...sentence.matchAll(CITE_RE)].map((m) => Number(m[1]));
    if (!cites.length) continue;
    const pool = norm(cites.map((n) => sources[n - 1]?.content ?? '').join('\n'));
    const body = norm(sentence.replace(CITE_RE, '').replace(/^\s*(\d+[.)]|[-*•])\s+/, ''));
    for (const num of numbersIn(body)) {
      if (questionNums.has(num) || pool.includes(num)) continue;
      unmatched.add(num);
    }
  }
  if (unmatched.size) {
    status = 'unverified';
    warnings.push(
      `These figures could not be found in the cited passages: ${[...unmatched].slice(0, 6).join(', ')}. Check the sources before relying on them.`,
    );
  }

  const citations: Citation[] = [...used]
    .sort((a, b) => a - b)
    .map((n) => {
      const s = sources[n - 1]!;
      return {
        n,
        chunkId: s.id,
        documentId: s.documentId,
        versionId: s.versionId,
        version: s.version,
        title: s.title,
        kind: s.kind,
        pageStart: s.pageStart,
        pageEnd: s.pageEnd,
        heading: s.heading,
        snippet: s.content.slice(0, 2500),
      };
    });

  return {
    content: content.replace(/[ \t]+\n/g, '\n').trim(),
    status,
    citations,
    warnings,
    documentIds: [...new Set(citations.map((c) => c.documentId))],
  };
}

/** Numbers worth checking: anything with 2+ digits, decimals, or percentages. */
function numbersIn(s: string): string[] {
  return (s.match(/\d+(?:\.\d+)?%?/g) ?? [])
    .map((n) => n.replace(/%$/, ''))
    .filter((n) => n.length >= 2 || n.includes('.'));
}

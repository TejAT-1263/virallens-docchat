import type { Block, Chunk } from './types.js';

export const TARGET_CHARS = 1400;
export const MAX_CHARS = 2200;
const OVERLAP_CHARS = 250;

/**
 * Structure-aware chunking.
 * - Text: paragraphs are packed up to ~TARGET_CHARS, never crossing a heading,
 *   with a short sentence-level overlap so a fact split across a boundary is
 *   still retrievable.
 * - Tables: never mixed with prose. Split by whole rows, and every piece
 *   repeats the header row and caption, so a row like "| Gold | 30 days |"
 *   always travels with "| Plan | Refund window |".
 */
export function chunkBlocks(blocks: Block[]): Chunk[] {
  const chunks: Chunk[] = [];
  let heading: string | null = null;
  let buf: string[] = [];
  let bufLen = 0;
  let pStart: number | null = null;
  let pEnd: number | null = null;

  const flush = (carryOverlap: boolean) => {
    if (!buf.length) return;
    const content = buf.join('\n\n');
    chunks.push({ kind: 'text', pageStart: pStart, pageEnd: pEnd, heading, content });
    if (carryOverlap) {
      const tail = overlapTail(content);
      buf = tail ? [tail] : [];
      bufLen = tail.length;
      pStart = pEnd;
    } else {
      buf = [];
      bufLen = 0;
      pStart = null;
    }
  };

  for (const block of blocks) {
    if (block.kind === 'heading') {
      flush(false);
      heading = block.text.slice(0, 200);
      continue;
    }
    if (block.kind === 'table') {
      flush(false);
      for (const c of chunkTable(block.rows, block.caption, block.page, heading)) chunks.push(c);
      continue;
    }
    for (const piece of splitLong(block.text)) {
      if (bufLen + piece.length > TARGET_CHARS && bufLen > 0) flush(true);
      if (pStart === null) pStart = block.page;
      pEnd = block.page;
      buf.push(piece);
      bufLen += piece.length + 2;
    }
  }
  flush(false);
  return chunks.filter((c) => c.content.trim().length > 0);
}

function chunkTable(rows: string[][], caption: string | undefined, page: number | null, heading: string | null): Chunk[] {
  if (!rows.length) return [];
  // A loop, not Math.max(...rows): spreading 200k rows overflows the call stack.
  let width = 0;
  for (const r of rows) width = Math.max(width, r.length);
  // Body cells that are blank are written out as "(blank)": with "| 20,00,000 |  | 90 days |" a
  // small model read the neighbouring value as the missing one.
  const cell = (v: string | undefined, isHeader: boolean) => {
    const t = (v ?? '').replace(/\|/g, '/');
    return !isHeader && !t.trim() ? '(blank)' : t;
  };
  const fmt = (r: string[], isHeader = false) => '| ' + Array.from({ length: width }, (_, i) => cell(r[i], isHeader)).join(' | ') + ' |';
  const header = fmt(rows[0]!, true);
  const sep = '|' + ' --- |'.repeat(width);
  const title = caption ? `Table: ${caption}` : 'Table';
  const preamble = `${title}\n${header}\n${sep}`;

  const out: Chunk[] = [];
  let body: string[] = [];
  let len = preamble.length;
  const push = () => {
    out.push({ kind: 'table', pageStart: page, pageEnd: page, heading, content: [preamble, ...body].join('\n') });
    body = [];
    len = preamble.length;
  };
  for (const row of rows.slice(1)) {
    const line = fmt(row);
    if (len + line.length > MAX_CHARS && body.length) push();
    body.push(line);
    len += line.length + 1;
  }
  if (body.length || out.length === 0) push();
  return out;
}

function splitLong(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const sentences = text.split(/(?<=[.!?;:])\s+/);
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && cur.length + s.length + 1 > TARGET_CHARS) {
      out.push(cur);
      cur = '';
    }
    if (s.length > MAX_CHARS) {
      for (let i = 0; i < s.length; i += TARGET_CHARS) out.push(s.slice(i, i + TARGET_CHARS));
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

function overlapTail(content: string): string {
  const sentences = content.split(/(?<=[.!?])\s+/);
  let tail = '';
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = sentences[i] + (tail ? ' ' + tail : '');
    if (next.length > OVERLAP_CHARS) break;
    tail = next;
  }
  return tail;
}

/** Text that is embedded (not stored): adds document + section context to each chunk. */
export function embeddingText(title: string, chunk: Chunk): string {
  const where = chunk.pageStart ? ` (page ${chunk.pageStart})` : '';
  return `Document: ${title}${where}\n${chunk.heading ? `Section: ${chunk.heading}\n` : ''}${chunk.content}`;
}

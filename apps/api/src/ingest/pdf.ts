import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextItem } from 'pdfjs-dist/types/src/display/api.js';
import { IngestError, type Block, type ParsedDocument } from './types.js';

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
}

interface Cell {
  text: string;
  x0: number;
  x1: number;
}

interface Line {
  y: number;
  size: number;
  cells: Cell[];
  text: string;
}

/**
 * Layout-aware PDF text extraction.
 *
 * pdf.js gives positioned text fragments, not lines or tables. We rebuild
 * lines from y-coordinates, split each line into cells wherever there is a
 * column-sized horizontal gap, and treat runs of multi-cell lines as tables.
 * The point is that a table row's values stay together (and get the header
 * row attached at chunking time) instead of being flattened into a word soup
 * where "Plan B" and "$1,200" end up in different chunks.
 */
export async function parsePdf(data: Uint8Array, maxPages: number): Promise<ParsedDocument> {
  let doc;
  try {
    doc = await getDocument({
      data,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'PasswordException') throw new IngestError('This PDF is password-protected. Remove the password and upload it again.');
    throw new IngestError(`This file could not be read as a PDF (${(err as Error).message}).`);
  }

  const warnings: string[] = [];
  const pageCount = doc.numPages;
  const pagesToRead = Math.min(pageCount, maxPages);
  if (pageCount > maxPages) warnings.push(`Only the first ${maxPages} of ${pageCount} pages were indexed.`);

  const pageLines: Line[][] = [];
  for (let p = 1; p <= pagesToRead; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of content.items) {
      const it = raw as TextItem;
      if (typeof it.str !== 'string' || !it.str.trim()) continue;
      const size = Math.abs(it.height || it.transform[3] || it.transform[0] || 10);
      items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, size });
    }
    pageLines.push(buildLines(items));
    page.cleanup();
  }
  await doc.destroy();

  const repeated = findRepeatedHeadersFooters(pageLines);
  const emptyPages: number[] = [];
  const blocks: Block[] = [];
  const allSizes = pageLines.flat().map((l) => l.size).sort((a, b) => a - b);
  const bodySize = allSizes[Math.floor(allSizes.length / 2)] ?? 10;

  pageLines.forEach((lines, i) => {
    const pageNo = i + 1;
    // Only the top two and bottom two lines can be running headers/footers.
    const kept = lines.filter((l, idx) => {
      const atEdge = idx < 2 || idx >= lines.length - 2;
      return !(atEdge && repeated.has(normalizeForRepeat(l.text)));
    });
    if (kept.reduce((n, l) => n + l.text.length, 0) < 20) emptyPages.push(pageNo);
    for (const b of linesToBlocks(kept, pageNo, bodySize)) blocks.push(b);
  });
  joinPageSpanningTables(blocks);

  let totalChars = 0;
  for (const b of blocks) totalChars += b.kind === 'table' ? b.rows.reduce((n, r) => n + r.join(' ').length, 0) : b.text.length;
  if (totalChars < 50) {
    throw new IngestError(
      'No selectable text was found. This looks like a scanned or image-only PDF; OCR is not supported in this version.',
    );
  }
  if (emptyPages.length > 0) {
    warnings.push(
      `${emptyPages.length} page(s) had no extractable text and may be scanned images that cannot be searched: ${formatPages(emptyPages)}.`,
    );
  }
  const tables = blocks.filter((b) => b.kind === 'table').length;
  if (tables > 0) warnings.push(`${tables} table(s) detected. Complex tables (merged or multi-line cells) may be split imperfectly; check citations for figures.`);

  return { format: 'pdf', pageCount, blocks, warnings };
}

function buildLines(items: Item[]): Line[] {
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const groups: Item[][] = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    const ref = g?.[0];
    if (g && ref && Math.abs(ref.y - it.y) <= Math.max(2, Math.min(ref.size, it.size) * 0.5)) g.push(it);
    else groups.push([it]);
  }
  return groups.map((g) => {
    g.sort((a, b) => a.x - b.x);
    let size = 0;
    for (const i of g) size = Math.max(size, i.size);
    const cells: Cell[] = [];
    let cur: Cell | null = null;
    for (const it of g) {
      const gap = cur ? it.x - cur.x1 : 0;
      if (!cur || gap > Math.max(8, size * 1.2)) {
        if (cur) cells.push(cur);
        cur = { text: it.str, x0: it.x, x1: it.x + it.w };
      } else {
        const needsSpace = gap > size * 0.12 && !cur.text.endsWith(' ') && !it.str.startsWith(' ');
        cur.text += (needsSpace ? ' ' : '') + it.str;
        cur.x1 = Math.max(cur.x1, it.x + it.w);
      }
    }
    if (cur) cells.push(cur);
    const clean = cells.map((c) => ({ ...c, text: c.text.replace(/\s+/g, ' ').trim() })).filter((c) => c.text);
    return { y: g[0]!.y, size, cells: clean, text: clean.map((c) => c.text).join(' ') };
  });
}

interface Column {
  x0: number;
  x1: number;
}

/**
 * Column spans for a table: the union of every cell's horizontal extent,
 * merged where they overlap. Left-, right- and centre-aligned columns all
 * produce one span per column, so a cell is later placed by WHERE it is on
 * the page, not by how many cells came before it on the line. (Placing by
 * order is what shifted values left when a cell was empty.)
 */
function columnSpans(lines: Line[]): Column[] {
  const spans = lines
    .flatMap((l) => l.cells.map((c) => ({ x0: c.x0, x1: c.x1 })))
    .sort((a, b) => a.x0 - b.x0);
  const cols: Column[] = [];
  for (const s of spans) {
    const last = cols[cols.length - 1];
    if (last && s.x0 <= last.x1 + 2) last.x1 = Math.max(last.x1, s.x1);
    else cols.push({ ...s });
  }
  return cols;
}

function columnOf(cell: Cell, cols: Column[]): number {
  let best = 0;
  let bestScore = -Infinity;
  cols.forEach((c, i) => {
    const overlap = Math.min(cell.x1, c.x1) - Math.max(cell.x0, c.x0);
    const score = overlap > 0 ? overlap : -Math.abs((cell.x0 + cell.x1) / 2 - (c.x0 + c.x1) / 2);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

function placeCells(line: Line, cols: Column[]): string[] {
  const row = cols.map(() => '');
  for (const cell of line.cells) {
    const i = columnOf(cell, cols);
    row[i] = row[i] ? `${row[i]} ${cell.text}` : cell.text;
  }
  return row;
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * Two columns where nearly every cell is a phrase of several words is
 * two-column prose (an article or report layout), not a table.
 */
function looksLikeProseColumns(rows: string[][]): boolean {
  if (rows[0]?.length !== 2 || rows.length < 3) return false;
  const cells = rows.flat().filter(Boolean);
  const wordy = cells.filter((c) => wordCount(c) >= 4).length;
  return wordy / cells.length >= 0.8 && rows.every((r) => wordCount(r[0] ?? '') >= 3);
}

function linesToBlocks(lines: Line[], page: number, bodySize: number): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let prev: Line | null = null;

  const flushPara = () => {
    if (para.length) blocks.push({ kind: 'text', page, text: joinLines(para) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    // Table: a run of lines that each split into 2+ cells…
    if (line.cells.length >= 2) {
      let j = i;
      while (j < lines.length && lines[j]!.cells.length >= 2) j++;
      const core = lines.slice(i, j);
      const isTable = core.length >= 3 || (core.length === 2 && core.every((l) => l.cells.length >= 3));
      if (isTable) {
        const cols = columnSpans(core);
        const gaps = core.slice(1).map((l, k) => core[k]!.y - l.y).sort((a, b) => a - b);
        const rowGap = gaps[Math.floor(gaps.length / 2)] ?? line.size * 1.5;
        const rows: string[][] = core.map((l) => placeCells(l, cols));
        let last = core[core.length - 1]!;

        // …extended by wrapped-cell continuation lines (first column empty, sitting
        // close under the previous row) and by further multi-cell rows.
        while (j < lines.length) {
          const next = lines[j]!;
          const gap = last.y - next.y;
          const row = placeCells(next, cols);
          const fitsColumns = next.cells.every((c) => {
            const col = cols[columnOf(c, cols)]!;
            return Math.min(c.x1, col.x1) - Math.max(c.x0, col.x0) > 0;
          });
          const isContinuation =
            fitsColumns && !row[0] && gap <= Math.max(rowGap, next.size * 1.6) && row.filter(Boolean).length <= Math.ceil(cols.length / 2);
          if (isContinuation) {
            const prevRow = rows[rows.length - 1]!;
            row.forEach((t, k) => {
              if (t) prevRow[k] = prevRow[k] ? `${prevRow[k]} ${t}` : t;
            });
          } else if (next.cells.length >= 2 && fitsColumns && gap <= rowGap * 2.5) {
            rows.push(row);
          } else break;
          last = next;
          j++;
        }

        const lastPara = para[para.length - 1];
        const caption = lastPara && lastPara.length < 120 ? lastPara : undefined;
        if (looksLikeProseColumns(rows)) {
          flushPara();
          blocks.push({ kind: 'text', page, text: joinLines(rows.map((r) => r[0]!).filter(Boolean)) });
          blocks.push({ kind: 'text', page, text: joinLines(rows.map((r) => r[1]!).filter(Boolean)) });
        } else {
          if (caption) para.pop();
          flushPara();
          blocks.push({ kind: 'table', page, rows, caption });
        }
        i = j - 1;
        prev = last;
        continue;
      }
    }

    const isHeading = line.size >= bodySize * 1.18 && line.text.length < 120;
    const bigGap = prev !== null && prev.y - line.y > Math.max(line.size, prev.size) * 1.8;
    if (isHeading) {
      flushPara();
      const lastBlock = blocks[blocks.length - 1];
      // Merge multi-line headings.
      if (lastBlock?.kind === 'heading' && prev && prev.size >= bodySize * 1.18 && !bigGap) lastBlock.text += ' ' + line.text;
      else blocks.push({ kind: 'heading', page, text: line.text });
    } else {
      if (bigGap) flushPara();
      para.push(line.text);
    }
    prev = line;
  }
  flushPara();
  return blocks;
}

/**
 * A table that starts a page right after a table that ended the previous page,
 * with the same number of columns, is the same table continued. If the new
 * page does not repeat the header row, copy it over, so rows on page 2 still
 * travel with "Employee | Department | Salary".
 */
export function joinPageSpanningTables(blocks: Block[]): Block[] {
  for (let i = 1; i < blocks.length; i++) {
    const cur = blocks[i]!;
    const before = blocks[i - 1]!;
    if (cur.kind !== 'table' || before.kind !== 'table') continue;
    if (cur.page === null || before.page === null || cur.page !== before.page + 1) continue;
    if (cur.rows[0]?.length !== before.rows[0]?.length) continue;
    const header = before.rows[0]!;
    const sameHeader = cur.rows[0]!.every((c, k) => c.toLowerCase() === (header[k] ?? '').toLowerCase());
    if (!sameHeader) cur.rows = [header, ...cur.rows];
    cur.caption = before.caption ? `${before.caption} (continued from page ${before.page})` : `Continued from page ${before.page}`;
  }
  return blocks;
}

function joinLines(lines: string[]): string {
  let out = '';
  for (const l of lines) {
    if (!out) out = l;
    else if (/[a-z]-$/.test(out) && /^[a-z]/.test(l)) out = out.slice(0, -1) + l;
    else out += ' ' + l;
  }
  return out;
}

/**
 * Key used to spot running headers/footers. Only page-number-like lines
 * ("Page 3 of 40", "- 12 -", "3/40") may differ by their digits; anything else
 * must repeat word for word, so "Invoice 1001" vs "Invoice 1002" is content.
 */
const normalizeForRepeat = (s: string) => {
  const t = s.toLowerCase().replace(/\s+/g, ' ').trim();
  const pageLike = /\bpage\b|^[-–—\s]*\d+[-–—\s]*$|\b\d+\s*(of|\/)\s*\d+\b/.test(t);
  return pageLike ? t.replace(/\d+/g, '#') : t;
};

/** Running headers/footers ("Confidential — Page 3 of 40") add noise to every chunk. */
function findRepeatedHeadersFooters(pages: Line[][]): Set<string> {
  const result = new Set<string>();
  if (pages.length < 3) return result;
  const counts = new Map<string, number>();
  for (const lines of pages) {
    const edge = new Set([...lines.slice(0, 2), ...lines.slice(-2)].map((l) => normalizeForRepeat(l.text)));
    for (const key of edge) if (key.length > 0 && key.length < 150) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  for (const [key, n] of counts) if (n >= threshold) result.add(key);
  return result;
}

function formatPages(pages: number[]): string {
  return pages.length > 15 ? `${pages.slice(0, 15).join(', ')} and ${pages.length - 15} more` : pages.join(', ');
}

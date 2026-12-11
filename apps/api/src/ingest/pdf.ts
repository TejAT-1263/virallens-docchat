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

interface Line {
  y: number;
  size: number;
  cells: string[];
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
    const kept = lines.filter((l) => !repeated.has(normalizeForRepeat(l.text)));
    if (kept.reduce((n, l) => n + l.text.length, 0) < 20) emptyPages.push(pageNo);
    blocks.push(...linesToBlocks(kept, pageNo, bodySize));
  });

  const totalChars = blocks.reduce((n, b) => n + (b.kind === 'table' ? b.rows.flat().join(' ').length : b.text.length), 0);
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
    const size = Math.max(...g.map((i) => i.size));
    const cells: string[] = [];
    let cur = '';
    let prevEnd: number | null = null;
    for (const it of g) {
      const gap = prevEnd === null ? 0 : it.x - prevEnd;
      if (prevEnd !== null && gap > Math.max(8, size * 1.2)) {
        cells.push(cur.trim());
        cur = it.str;
      } else if (prevEnd !== null && gap > size * 0.12 && !cur.endsWith(' ') && !it.str.startsWith(' ')) {
        cur += ' ' + it.str;
      } else {
        cur += it.str;
      }
      prevEnd = it.x + it.w;
    }
    cells.push(cur.trim());
    const clean = cells.map((c) => c.replace(/\s+/g, ' ')).filter(Boolean);
    return { y: g[0]!.y, size, cells: clean, text: clean.join(' ') };
  });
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

    // Table: a run of lines that each split into 2+ cells.
    if (line.cells.length >= 2) {
      let j = i;
      while (j < lines.length && lines[j]!.cells.length >= 2) j++;
      const run = lines.slice(i, j);
      const isTable = run.length >= 3 || (run.length === 2 && run.every((l) => l.cells.length >= 3));
      if (isTable) {
        const lastPara = para[para.length - 1];
        const caption = lastPara && lastPara.length < 120 ? lastPara : undefined;
        if (caption) para.pop();
        flushPara();
        blocks.push({ kind: 'table', page, rows: run.map((l) => l.cells), caption });
        i = j - 1;
        prev = lines[j - 1] ?? null;
        continue;
      }
    }

    const isHeading = line.size >= bodySize * 1.18 && line.text.length < 120;
    const bigGap = prev !== null && prev.y - line.y > Math.max(line.size, prev.size) * 1.8;
    if (isHeading) {
      flushPara();
      const last = blocks[blocks.length - 1];
      // Merge multi-line headings.
      if (last?.kind === 'heading' && prev && prev.size >= bodySize * 1.18 && !bigGap) last.text += ' ' + line.text;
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

function joinLines(lines: string[]): string {
  let out = '';
  for (const l of lines) {
    if (!out) out = l;
    else if (/[a-z]-$/.test(out) && /^[a-z]/.test(l)) out = out.slice(0, -1) + l;
    else out += ' ' + l;
  }
  return out;
}

const normalizeForRepeat = (s: string) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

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

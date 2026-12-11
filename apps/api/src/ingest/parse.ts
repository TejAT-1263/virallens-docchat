import mammoth from 'mammoth';
import { parse as parseHtml, type HTMLElement } from 'node-html-parser';
import { parsePdf } from './pdf.js';
import { IngestError, type Block, type ParsedDocument } from './types.js';

export type FileKind = 'pdf' | 'docx' | 'text' | 'markdown' | 'csv';

/** Decide the format from the bytes, not just the client-supplied name/MIME type. */
export function detectKind(filename: string, data: Buffer): FileKind {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (data[0] === 0x50 && data[1] === 0x4b) {
    if (ext === 'docx') return 'docx';
    throw new IngestError('Unsupported file type. Supported: PDF, DOCX, TXT, Markdown, CSV.');
  }
  if (['txt', 'md', 'markdown', 'csv', 'text'].includes(ext)) {
    if (data.includes(0)) throw new IngestError('This file looks binary, not text.');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw new IngestError('Text files must be UTF-8 encoded.');
    }
    return ext === 'csv' ? 'csv' : ext === 'txt' || ext === 'text' ? 'text' : 'markdown';
  }
  if (ext === 'doc') throw new IngestError('Legacy .doc files are not supported. Save it as .docx or PDF.');
  throw new IngestError('Unsupported file type. Supported: PDF, DOCX, TXT, Markdown, CSV.');
}

export const MIME: Record<FileKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  text: 'text/plain',
  markdown: 'text/markdown',
  csv: 'text/csv',
};

export async function parseDocument(kind: FileKind, data: Buffer, maxPages: number): Promise<ParsedDocument> {
  switch (kind) {
    case 'pdf':
      return parsePdf(new Uint8Array(data), maxPages);
    case 'docx':
      return parseDocx(data);
    case 'csv':
      return parseCsvDoc(data.toString('utf8'));
    case 'text':
    case 'markdown':
      return parseText(data.toString('utf8'), kind);
  }
}

async function parseDocx(data: Buffer): Promise<ParsedDocument> {
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: data })).value;
  } catch (err) {
    throw new IngestError(`This file could not be read as a Word document (${(err as Error).message}).`);
  }
  const root = parseHtml(html);
  const blocks: Block[] = [];
  const walk = (el: HTMLElement) => {
    for (const child of el.childNodes) {
      if (!('tagName' in child) || !child.tagName) continue;
      const node = child as HTMLElement;
      const tag = node.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) blocks.push({ kind: 'heading', page: null, text: clean(node.text) });
      else if (tag === 'p') pushText(blocks, clean(node.text));
      else if (tag === 'ul' || tag === 'ol') {
        for (const li of node.querySelectorAll('li')) pushText(blocks, '• ' + clean(li.text));
      } else if (tag === 'table') {
        const rows = node
          .querySelectorAll('tr')
          .map((tr) => tr.querySelectorAll('td,th').map((c) => clean(c.text)))
          .filter((r) => r.some(Boolean));
        if (rows.length) blocks.push({ kind: 'table', page: null, rows });
      } else walk(node);
    }
  };
  walk(root);
  return finish({ format: 'docx', pageCount: null, blocks, warnings: [] });
}

function parseText(text: string, format: 'text' | 'markdown'): ParsedDocument {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) pushText(blocks, clean(para.join(' ')));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = format === 'markdown' ? line.match(/^#{1,6}\s+(.*)$/) : null;
    if (heading) {
      flush();
      blocks.push({ kind: 'heading', page: null, text: clean(heading[1]!) });
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) {
        const cells = lines[i]!.trim().slice(1, -1).split('|').map((c) => clean(c));
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      blocks.push({ kind: 'table', page: null, rows });
    } else if (!line.trim()) flush();
    else para.push(line.trim());
  }
  flush();
  return finish({ format, pageCount: null, blocks, warnings: [] });
}

function parseCsvDoc(text: string): ParsedDocument {
  const rows = parseCsv(text).filter((r) => r.some((c) => c.trim()));
  return finish({ format: 'csv', pageCount: null, blocks: rows.length ? [{ kind: 'table', page: null, rows }] : [], warnings: [] });
}

/** RFC-4180-ish CSV: quoted fields, escaped quotes, newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field.trim());
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field || row.length) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows;
}

function finish(doc: ParsedDocument): ParsedDocument {
  const chars = doc.blocks.reduce((n, b) => n + (b.kind === 'table' ? b.rows.flat().join(' ').length : b.text.length), 0);
  if (chars < 10) throw new IngestError('No readable text was found in this file.');
  return doc;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

function pushText(blocks: Block[], text: string) {
  if (text) blocks.push({ kind: 'text', page: null, text });
}

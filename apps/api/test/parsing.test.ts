/**
 * Regression tests for PDF layouts that broke the first version of the parser
 * (found by adversarial testing; see "Known issues" in the README).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import './helpers.js';
import { chunkBlocks } from '../src/ingest/chunk.js';
import { parseCsv } from '../src/ingest/parse.js';
import { parsePdf } from '../src/ingest/pdf.js';

async function pdf(build: (addPage: () => PDFPage, font: PDFFont) => void) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  build(() => doc.addPage([612, 792]), font);
  const parsed = await parsePdf(new Uint8Array(await doc.save()), 2000);
  return { parsed, chunks: chunkBlocks(parsed.blocks) };
}

const draw = (page: PDFPage, font: PDFFont, rows: string[][], x0: number, y0: number, colW: number, rowH = 18) =>
  rows.forEach((r, i) => r.forEach((c, j) => c && page.drawText(c, { x: x0 + j * colW, y: y0 - i * rowH, size: 10, font })));

describe('PDF table parsing', () => {
  it('keeps values in the right column when a cell is empty', async () => {
    const { chunks } = await pdf((add, f) =>
      draw(add(), f, [['Plan', 'Price', 'Seats', 'Discount'], ['Basic', '$19', '1', '5%'], ['Silver', '$49', '', '10%'], ['Gold', '', '25', '15%']], 50, 700, 120),
    );
    const table = chunks.find((c) => c.kind === 'table')!.content;
    // Blank cells are written out: a small model misread "| 20,00,000 |  | 90 days |" as the
    // missing value being 20,00,000 (README issue 23).
    assert.match(table, /\| Silver \| \$49 \| \(blank\) \| 10% \|/);
    assert.match(table, /\| Gold \| \(blank\) \| 25 \| 15% \|/);
  });

  it('places right-aligned numbers in their column', async () => {
    const { chunks } = await pdf((add, f) => {
      const page = add();
      const rows = [['Item', 'Q1', 'Q2'], ['Revenue', '1,250,000', '980,500'], ['Costs', '400', '7,250,000']];
      rows.forEach((r, i) => {
        page.drawText(r[0]!, { x: 50, y: 700 - i * 18, size: 10, font: f });
        [1, 2].forEach((j) => page.drawText(r[j]!, { x: 250 + j * 120 - f.widthOfTextAtSize(r[j]!, 10), y: 700 - i * 18, size: 10, font: f }));
      });
    });
    assert.match(chunks.find((c) => c.kind === 'table')!.content, /\| Costs \| 400 \| 7,250,000 \|/);
  });

  it('reads two-column prose as two paragraphs, not a table', async () => {
    const { chunks } = await pdf((add, f) => {
      const page = add();
      ['The company was founded in 1998 in Pune', 'by two engineers who wanted to make', 'accounting simple for small firms.'].forEach((t, i) =>
        page.drawText(t, { x: 50, y: 700 - i * 14, size: 10, font: f }),
      );
      ['In 2019 the board approved a merger', 'with Delta Ltd, which doubled the', 'headcount to 400 employees.'].forEach((t, i) =>
        page.drawText(t, { x: 320, y: 700 - i * 14, size: 10, font: f }),
      );
    });
    assert.ok(chunks.every((c) => c.kind === 'text'));
    assert.match(chunks[0]!.content, /founded in 1998 in Pune by two engineers who wanted to make accounting simple/);
    assert.match(chunks[0]!.content, /approved a merger with Delta Ltd, which doubled the headcount to 400/);
  });

  it('keeps a wrapped cell inside its row', async () => {
    const { chunks } = await pdf((add, f) => {
      const p = add();
      const t = (s: string, x: number, y: number) => p.drawText(s, { x, y, size: 10, font: f });
      t('Clause', 50, 700); t('Obligation', 150, 700); t('Penalty', 420, 700);
      t('4.1', 50, 682); t('Supplier must deliver within', 150, 682); t('2% per day', 420, 682);
      t('ten business days of the order', 150, 670);
      t('4.2', 50, 652); t('Buyer pays within 30 days', 150, 652); t('1.5% per month', 420, 652);
    });
    const table = chunks.find((c) => c.kind === 'table')!.content;
    assert.match(table, /\| 4\.1 \| Supplier must deliver within ten business days of the order \| 2% per day \|/);
    assert.match(table, /\| 4\.2 \| Buyer pays within 30 days \| 1\.5% per month \|/);
  });

  it('carries the header row onto the next page when a table continues', async () => {
    const { chunks } = await pdf((add, f) => {
      const p1 = add();
      const p2 = add();
      draw(p1, f, [['Employee', 'Department', 'Salary'], ['Asha', 'Sales', '52,000'], ['Ravi', 'Finance', '61,000']], 50, 120, 150);
      draw(p2, f, [['Meera', 'Legal', '70,500'], ['John', 'Support', '45,250'], ['Zara', 'IT', '66,000']], 50, 740, 150);
    });
    const page2 = chunks.find((c) => c.kind === 'table' && c.pageStart === 2)!.content;
    assert.match(page2, /\| Employee \| Department \| Salary \|\n\| --- \| --- \| --- \|\n\| Meera \| Legal \| 70,500 \|/);
    assert.match(page2, /Continued from page 1/);
  });

  it('removes running headers/footers only at page edges, never repeated body lines', async () => {
    const { chunks } = await pdf((add, f) => {
      for (let i = 1; i <= 4; i++) {
        const p = add();
        p.drawText('Acme Confidential', { x: 50, y: 760, size: 9, font: f });
        p.drawText(`Invoice ${1000 + i} for services rendered in March.`, { x: 50, y: 700, size: 10, font: f });
        p.drawText(`Total: ${i * 1250}`, { x: 50, y: 680, size: 10, font: f });
        p.drawText(`Notes for invoice ${1000 + i}: paid by bank transfer.`, { x: 50, y: 660, size: 10, font: f });
        p.drawText(`Page ${i} of 4`, { x: 500, y: 30, size: 9, font: f });
      }
    });
    const all = chunks.map((c) => c.content).join('\n');
    assert.doesNotMatch(all, /Acme Confidential|Page \d of 4/);
    for (let i = 1; i <= 4; i++) assert.match(all, new RegExp(`Total: ${i * 1250}`));
  });
});

describe('large inputs', () => {
  it('chunks a 200,000-row CSV without overflowing the call stack', () => {
    const lines = ['order_id,amount'];
    for (let i = 0; i < 200_000; i++) lines.push(`ORD-${i},${i}.00`);
    const rows = parseCsv(lines.join('\n'));
    const chunks = chunkBlocks([{ kind: 'table', page: null, rows }]);
    assert.ok(chunks.length > 100);
    assert.ok(chunks.every((c) => c.content.includes('| order_id | amount |')));
  });
});

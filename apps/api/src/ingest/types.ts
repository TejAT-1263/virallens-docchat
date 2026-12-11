export type Block =
  | { kind: 'heading'; page: number | null; text: string }
  | { kind: 'text'; page: number | null; text: string }
  | { kind: 'table'; page: number | null; rows: string[][]; caption?: string };

export interface ParsedDocument {
  format: 'pdf' | 'docx' | 'text' | 'markdown' | 'csv';
  pageCount: number | null;
  blocks: Block[];
  warnings: string[];
}

export interface Chunk {
  kind: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  content: string;
}

export class IngestError extends Error {}

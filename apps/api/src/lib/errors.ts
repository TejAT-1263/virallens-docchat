import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { ZodError } from 'zod';
import { config } from '../config.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, ...err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: err.issues[0]?.message ?? 'Invalid request.' });
    return;
  }
  if (err instanceof MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `Files must be ${config.MAX_UPLOAD_MB} MB or smaller.` : err.message;
    res.status(400).json({ error: msg });
    return;
  }
  // Malformed UUIDs in URLs etc.
  if ((err as { code?: string }).code === '22P02') {
    res.status(404).json({ error: 'Not found.' });
    return;
  }
  // Body parser failures may carry the raw request, including personal keys.
  const type = (err as { type?: string })?.type;
  if (type === 'entity.parse.failed' || type === 'entity.too.large') {
    res.status(type === 'entity.too.large' ? 413 : 400).json({ error: 'Invalid request body.' });
    return;
  }
  console.error('[api] request failed', err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ error: 'Something went wrong on our side.' });
}

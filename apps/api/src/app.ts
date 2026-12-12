import { chatModels } from './providers/personal.js';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { errorHandler } from './lib/errors.js';
import { getEmbedder, getLlm } from './providers/index.js';
import { authRouter } from './routes/auth.js';
import { conversationsRouter } from './routes/conversations.js';
import { documentsRouter } from './routes/documents.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: config.WEB_ORIGIN.split(',').map((s) => s.trim()),
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      allowedHeaders: ['authorization', 'content-type'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      llm: { provider: getLlm().name, model: getLlm().model },
      chatModels,
      embeddings: getEmbedder().id,
      demoMode: config.llmProvider === 'mock',
      maxUploadMb: config.MAX_UPLOAD_MB,
      accepted: ['.pdf', '.docx', '.txt', '.md', '.csv'],
    });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/documents', documentsRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });
  app.use(errorHandler);
  return app;
}

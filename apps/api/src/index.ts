import { createApp } from './app.js';
import { assertProviderKeys, config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';
import { recoverStuckJobs, startWorker, stopWorker } from './ingest/worker.js';

async function main() {
  assertProviderKeys();
  await migrate();
  await recoverStuckJobs();
  startWorker();
  const server = createApp().listen(config.PORT, () => {
    console.log(`[api] listening on :${config.PORT}  llm=${config.llmProvider} embeddings=${config.embeddingProvider}`);
    if (config.llmProvider === 'mock') console.warn('[api] DEMO MODE: no LLM API key configured; answers are extractive only.');
  });
  const shutdown = () => {
    stopWorker();
    server.close(() => void pool.end());
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[api] failed to start:', err.message ?? err);
  process.exit(1);
});

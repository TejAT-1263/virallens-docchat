import { defineConfig } from '@playwright/test';

/**
 * End-to-end test: real browser, real Next.js build, real API and Postgres.
 * The API runs with the offline mock AI providers so the test is deterministic
 * and needs no API key. Requires Postgres with pgvector (E2E_DATABASE_URL).
 * Run: npm run build -w apps/web && npm run e2e
 */
const DB = process.env.E2E_DATABASE_URL ?? 'postgres://postgres@localhost:5432/docchat_e2e';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://localhost:3100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // CHROME_PATH lets the test use an installed Chrome where Playwright's own browser can't be downloaded.
    launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
  },
  webServer: [
    {
      command: 'node e2e/create-db.mjs && npx tsx apps/api/src/index.ts',
      url: 'http://localhost:4100/health',
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PORT: '4100',
        DATABASE_URL: DB,
        WEB_ORIGIN: 'http://localhost:3100',
        LLM_PROVIDER: 'mock',
        EMBEDDING_PROVIDER: 'mock',
        WORKER_POLL_MS: '200',
      },
    },
    {
      // The web app must be built with NEXT_PUBLIC_API_URL=http://localhost:4100 (see the e2e script).
      command: 'npm run start -w apps/web -- -p 3100',
      url: 'http://localhost:3100/login',
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});

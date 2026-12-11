# CLAUDE.md: working rules for AI assistants in this repo

DocChat lets anyone upload documents and ask questions answered with citations (RAG).
Monorepo: `apps/api` (Express + TypeScript + Postgres/pgvector) and `apps/web` (Next.js + Tailwind).

## The product promises (never break these)

1. **A wrong answer is worse than no answer.** Answers come only from retrieved passages, every
   claim is cited, and the API refuses (`status: not_found`) instead of guessing. Do not loosen
   `ANSWER_SYSTEM`, the refusal gate in `rag/answer.ts`, or `verify()` without a test showing why.
2. **Private by default.** Every query touching user content runs inside `withUser(userId, ...)`
   (`db/pool.ts`), which switches to the `docchat_app` role so Postgres row-level security applies.
   Never read or write documents/chunks/messages through `pool.query` or `withAdmin`. The only
   owner-level paths are auth (users/sessions), migrations, the job claimer and `reindex-cli`.
   New user-content table → add `user_id`, enable RLS and a policy in a migration, and add it to
   the isolation test.
3. **Newest version only.** Retrieval must filter on `documents.current_version_id`. Version
   swaps happen in one transaction in `ingest/worker.ts` (insert new chunks, delete old, flip the pointer).
4. **Untrusted documents.** Document text is data, never instructions: keep it inside `<source>`
   tags, neutralise closing tags (`buildPrompt`), render answers as Markdown without raw HTML.
5. **Delete means gone.** Hard deletes only (FK `ON DELETE CASCADE`), raw uploads are dropped
   after indexing, and answers derived from a deleted document are redacted. No soft-delete flags.

## Commands

```bash
npm install                 # root; npm workspaces
npm run dev                 # api :4000 + web :3000 (needs Postgres with pgvector, see README)
npm test                    # API tests against a real Postgres (TEST_DATABASE_URL)
npm run e2e:build && npm run e2e   # Playwright end-to-end (E2E_DATABASE_URL; CHROME_PATH if needed)
npm run typecheck
docker compose up --build   # everything
```

Tests use the offline `mock` LLM/embedding providers, so they need no API key.

## Conventions

- TypeScript strict, ESM (`.js` suffix on relative imports in `apps/api`).
- Validate all request input with zod. Errors to users are plain sentences (`HttpError`).
- Provider calls go through `providers/*` using `fetch`, not SDKs; check the provider's current
  docs before changing request shapes or model names, and do not invent parameters.
- Every behavioural change to isolation, versioning, deletion or refusal needs a test in
  `apps/api/test/api.test.ts`.
- Keep the UI honest: show processing/failed states, warnings and the exact source passage.
- Every outbound provider call goes through `providers/http.ts` (timeouts, retries). Never add
  an un-timed `fetch`: one hung request blocks the single ingestion worker for every user.
- Render document-derived Markdown without images or links (tracking pixels, phishing).
- A fix is not done until a test fails without it. Prove new tests can fail (break the code,
  watch the test go red) before trusting them.

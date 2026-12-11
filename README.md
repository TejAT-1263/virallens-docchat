# DocChat: chat with your documents

Sign up, upload your documents (PDF, Word, text, Markdown, CSV) and ask questions in plain language.
Every answer cites the exact passages it came from. If the answer is not in your documents, it tells
you so instead of guessing.

Built from scratch with retrieval-augmented generation: TypeScript throughout, Next.js + Tailwind
frontend, Express API, Postgres + pgvector.

---

## Run it

### One command (Docker)

```bash
cp .env.example .env        # add ONE provider key (OpenAI, Gemini, or Anthropic + an embedding provider)
docker compose up --build   # → http://localhost:3000
```

With no key at all the app still starts in **demo mode**: answers are plain extracts of the best
matching passages (no LLM), clearly labelled in the UI. Useful to check the flow; use a real key to evaluate answer quality.

**Fully local / offline (Ollama):**

```bash
# in .env: LLM_PROVIDER=ollama  EMBEDDING_PROVIDER=ollama
docker compose --profile ollama up --build
docker compose exec ollama ollama pull llama3.1:8b
docker compose exec ollama ollama pull nomic-embed-text
```

### Providers

| Setting in `.env` | Answers | Embeddings |
| --- | --- | --- |
| `OPENAI_API_KEY` | OpenAI (`gpt-4.1-mini`) | OpenAI (`text-embedding-3-small`, 768-d) |
| `GEMINI_API_KEY` | Gemini (`gemini-2.5-flash`) | Gemini (`gemini-embedding-001`, 768-d) |
| `ANTHROPIC_API_KEY` + `LLM_PROVIDER=anthropic` + an embedding key | Claude (`claude-sonnet-5-5`) | OpenAI / Gemini / Ollama (Anthropic has no embeddings API) |
| `LLM_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama` | `llama3.1:8b` | `nomic-embed-text` |

Every model name is overridable (`OPENAI_CHAT_MODEL`, `GEMINI_CHAT_MODEL`, …). Model names change
often, so check the defaults against each provider's current model list. If you switch embedding
provider after uploading, run `npm run reindex -w apps/api`: chunk text is stored, so original files are not needed.

### Local development (without Docker)

Needs Node 20+ and Postgres 16 with the `pgvector` extension.

```bash
npm install
cp .env.example .env    # set DATABASE_URL and a provider key
npm run dev             # API on :4000 (runs migrations on start), web on :3000
npm test                # API test suite (needs Postgres; uses offline mock providers)
```

Tests create and reset a `docchat_test` database (`TEST_DATABASE_URL` to override).

### Deploy

`render.yaml` is a Render Blueprint (API + web as Docker services + managed Postgres). After the
first deploy set `WEB_ORIGIN` on the API and `NEXT_PUBLIC_API_URL` on the web service to each
other's public URLs, then redeploy the web service (the API URL is baked in at build time). Any
Postgres with pgvector works (Neon, Supabase, …). The migration creates a role (`docchat_app`),
so the database user needs `CREATEROLE`, which managed providers' default owner users normally have.

Try it with `samples/v1/Acme customer policy.pdf`, then upload `samples/v2/Acme customer policy.pdf`
to see versioning.

---

## How it works

```
Upload ─► validate bytes ─► queue ─► worker: parse ─► chunk ─► embed ─► review ─► atomic swap
                                       (layout-aware)  (tables     (summary +
                                                         keep        AI-instruction
                                                         headers)    scan)
Question ─► rewrite follow-up ─► hybrid search over CURRENT versions ─► relevance gate
          ─► grounded prompt ─► stream ─► verify citations + numbers ─► save + link to documents
```

**Ingestion** (`apps/api/src/ingest`)

1. The upload is checked by content, not just extension (`%PDF-`, DOCX zip, UTF-8 text). The raw
   bytes sit in `upload_blobs` only until processing finishes, then they are deleted.
2. A background worker (Postgres queue, `FOR UPDATE SKIP LOCKED`) parses the file.
   - **PDF**: pdf.js gives positioned text fragments. I rebuild lines from y-coordinates, split
     lines into cells at column-sized gaps, and treat runs of multi-cell lines as **tables**.
     Running headers/footers repeated across pages are removed, headings are detected by font size,
     and hyphenation is repaired. Pages with no text (scans) are reported, not silently skipped.
   - **DOCX** via mammoth (tables kept as rows), **Markdown** tables, **CSV** as a table.
3. **Chunking** follows structure: prose is packed to ~1,400 characters without crossing a
   heading, with a short overlap. Tables are never mixed with prose and are split **by whole row,
   repeating the header row and caption in every piece**, so "Gold | $199" always travels with
   "Plan | Monthly price".
4. Chunks are embedded with the document title, page and section prepended (contextual embedding).
5. A review step writes a 2–3 sentence summary and flags text that looks like instructions to an
   AI ("ignore previous instructions…"), using regex heuristics plus the LLM. This is for
   documents written by other people.
6. **Atomic version swap**: in one transaction the new chunks are inserted, the previous version's
   chunks are deleted, and `documents.current_version_id` flips. Answers never mix versions, and
   if the new version fails to parse the old one keeps working.

**Answering** (`apps/api/src/rag`)

1. Follow-ups ("and the Gold plan?") are rewritten into standalone questions for retrieval.
2. **Hybrid retrieval** over the user's current versions only: pgvector cosine similarity
   (paraphrases) + Postgres full-text search (exact codes, clause numbers, figures), fused with
   Reciprocal Rank Fusion, top 8.
3. **Relevance gate**: if nothing is even loosely relevant (low similarity and no keyword hit),
   the API answers "not found" without calling the LLM.
4. **Grounded prompt** (`prompts.ts`): sources inside `<source id document version pages>` tags,
   marked as untrusted data; the model must cite every claim, copy figures exactly, say
   `NOT_FOUND:` when the answer is missing, and point out conflicts.
5. **Verification after generation** (`verify()` in `answer.ts`): invalid citation numbers are
   stripped; an answer with no citations is marked *unverified*; **every number in a cited
   sentence must literally appear in the cited source**, or the answer is flagged with the
   unmatched figures. The UI shows these warnings above the answer.
6. The answer is stored with its citations (document, version, pages, passage) and linked to the
   documents it used, so deleting a document can redact it.

---

## What the users told us, and what I did about it

| What users said | What the product does |
| --- | --- |
| "A wrong answer is worse than no answer, and I need to see where each answer came from." | Answers only from retrieved passages, a citation on every claim, clickable sources showing the exact passage (tables rendered as tables), page and version. Refusal gate before the LLM, `NOT_FOUND` contract in the prompt, citation and **number verification** after it. Unverified answers are visibly flagged. |
| "My documents are private. Nobody else should ever see them, or anything taken from them." | Isolation is enforced by **Postgres row-level security**, not only by `WHERE` clauses: every user-content query runs as a restricted role with `app.user_id` set for that transaction. A forgotten filter returns nothing instead of someone else's data. Tests cover cross-user reads, writes, chunk access, retrieval and chats. Raw files aren't kept after indexing. |
| "I often upload a newer version. I can't have answers coming from the old one." | Documents have versions. Same-named uploads ask "new version or separate document?" instead of guessing. Retrieval only sees `current_version_id`, the swap is atomic, old chunks are deleted, old answers get an "based on an older version" badge. Identical re-uploads are rejected. |
| "My files are long PDFs full of tables, not neat text." | Layout-aware PDF parsing that rebuilds table rows, row-wise table chunking with repeated headers, keyword search for exact figures, and number verification. Up to 500 pages / 25 MB (configurable). An **"Extracted text"** view shows exactly what the system can see, so bad extraction is visible. |
| "Half my documents were written by other people. I don't always know what's in them." | Each document gets a summary at upload, and text that tries to instruct an AI is flagged with the page and treated as data only (prompt-hardening + closing-tag neutralisation). |
| "When I delete something, I expect it to be gone." | Hard delete in one transaction: document, all versions, chunks, embeddings and pending uploads (FK cascades). Chat answers built from it are **redacted**, including answers still being generated when the delete happens. Account deletion removes everything. No soft deletes. |

---

## Decisions and trade-offs

- **Row-level security as the privacy backstop.** App-level filtering is one missed `WHERE`
  away from a leak. RLS costs a `SET LOCAL ROLE` per request and makes migrations slightly more
  involved; in exchange isolation is a database property that tests can prove.
  **This is the decision I'd defend hardest.**
- **Refuse, and check the answer, instead of trusting the model.** A deterministic number check is
  cheap and catches the most damaging failure for table-heavy documents (a mis-copied figure).
  Trade-off: it can flag a correct answer that reformats a number (e.g. "1.5M" vs "1,500,000").
  I'd rather show a "verify this" warning than hide a wrong figure.
- **Postgres for everything** (users, queue, vectors, full-text). One system to secure, back up
  and delete from, transactional version swaps and deletes. Trade-off: exact (non-ANN) vector
  search per user, which is fine for thousands of chunks per user but not millions (see risks).
- **Hybrid search over pure vectors.** Embeddings blur identifiers like "clause 14.2" or
  "SKU-4471"; full-text catches them.
- **No raw file retention.** Less to leak and simpler deletes. Trade-off: no "open the original
  PDF at page 7" viewer; citations show the extracted passage instead.
- **Ask, don't guess, on same-named uploads.** Auto-versioning by filename would be wrong when two
  different documents share a name; never versioning would leave stale copies answering.
- **Bearer tokens in localStorage** rather than cookies, because the web and API live on different
  origins when deployed and third-party cookies are increasingly blocked. Tokens are random,
  hashed at rest, expiring and revocable. Trade-off: an XSS bug could read the token, mitigated by
  never rendering raw HTML from documents or answers.
- **fetch-based provider adapters instead of SDKs**: one small interface, four providers, plus
  an offline mock that keeps the test suite deterministic and key-free.

## What I chose not to build (yet), and why

- **OCR for scanned PDFs.** It needs a heavy dependency or a paid API, and OCR errors on numbers are
  exactly what users can't afford. For now scanned pages are detected and reported clearly instead
  of silently producing empty answers.
- **Vision/LLM-based table extraction.** It would handle merged and multi-line cells better, but it is
  slow and expensive per page. The heuristic parser plus the "Extracted text" view and number
  verification was the better first trade.
- **Sharing/teams, SSO, email verification and password reset.** These are important for a real launch but
  don't touch the core question of whether the answers can be trusted. Email needs a provider.
- **Original-file viewer with highlighted passages.** It conflicts with not retaining raw files; would
  revisit with encrypted object storage.
- **Reranker model.** RRF hybrid search was good enough on my tests; a cross-encoder reranker is the next
  quality lever.
- **Rename/merge documents, conversation search, exports.** These are nice to have.

## Biggest risks

1. **Parsing quality on unseen PDFs.** Complex layouts (multi-column pages, merged cells,
   tables spanning pages, rotated text) can still produce wrong rows. A wrong row produces a
   confidently cited wrong answer. Mitigations: extraction warnings, the "Extracted text" view,
   number verification. The real fix is an evaluation set of real customer documents.
2. **Hallucinations that pass verification.** The model can cite a real passage but misread it
   (e.g. pick the wrong row). The number check only proves the figure exists in the source, not
   that it belongs to the right row.
3. **Relevance threshold calibration.** `MIN_SIMILARITY` defaults are per embedding model and
   not calibrated on real data; too high refuses good questions, too low lets the LLM see noise
   (the prompt's `NOT_FOUND` rule is the second line of defence).
4. **Third-party data processing.** Document text is sent to the configured LLM/embedding
   provider. Customers with strict confidentiality needs should run the Ollama setup or have a DPA
   with the provider.
5. **Scale.** Exact vector search, an in-process worker, and synchronous parsing of 500-page PDFs on
   the API host. Next steps: HNSW index with iterative scans, a separate worker service, and per-user
   quotas and rate limits on uploads and questions (to control cost and abuse).
6. **Prompt injection** is reduced, not solved: a sufficiently clever document can still bias
   an answer, which is why sources are always shown.

## Tests

`npm test` runs 22 tests against a real Postgres with offline providers, covering:

- cross-user isolation through the API **and** directly at the database (RLS blocks reads with no
  `WHERE`, rejects writes for another user, and returns nothing without a user context)
- version swap: the old version keeps answering while the new one processes, then only the new one
  answers, old chunks are gone, and a failed new version doesn't break the old one
- deletion: no rows left in any table, answers redacted, account deletion
- refusal when the answer isn't in the documents, PDF table extraction, file-type spoofing,
  prompt-injection detection, citation and number verification, CSV parsing, chunking

---

## AI setup

- **Tools:** Claude (Claude Code-style agent) for scaffolding, implementation and tests; I
  reviewed and directed the design decisions above.
- **`CLAUDE.md`** (repo root) lists the five product promises the assistant must not break
  (privacy via `withUser`, newest-version-only retrieval, refusal over guessing, untrusted documents,
  hard deletes), plus commands and conventions. It turned the user quotes into rules
  the AI checks its changes against.
- **Main prompts** are in `apps/api/src/rag/prompts.ts` (answering, follow-up rewriting,
  document review).

**One place the AI was wrong, and how I caught it:** for the keyword half of hybrid search, the
AI reused a tokenizer from the mock provider that crudely stems words ("pricing" → "pric")
and passed those stems to Postgres `to_tsquery`, which applies its *own* English stemmer. The
double-stemmed terms silently fail to match ("pric" ≠ "price"). Nothing errors; keyword search just
quietly stops helping, which hurts exactly the questions about codes and figures that matter
most for these users. I caught it while reviewing the retrieval code against how Postgres
full-text search normalises terms, replaced it with a raw-word extractor that keeps identifiers
like `14.2` and `SKU-4471`, and added a unit test for it (`keywordTerms`).

## Project structure

```
apps/api/
  migrations/001_init.sql      schema + row-level security
  src/db/pool.ts               withUser() / withAdmin()
  src/ingest/                  parse (pdf.ts, parse.ts), chunk.ts, review.ts, worker.ts
  src/rag/                     retrieve.ts (hybrid), answer.ts (gate, stream, verify), prompts.ts
  src/providers/               openai, anthropic, gemini, ollama, mock
  src/routes/                  auth, documents, conversations (SSE)
  test/                        integration + unit tests
apps/web/
  components/Workspace.tsx     chat, conversations, source viewer
  components/DocumentsPanel.tsx upload, versions, warnings, extracted text, delete
samples/                       two versions of a policy PDF with a table
```

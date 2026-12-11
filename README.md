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
5. **Checks after generation** (`verify()` in `answer.ts`): invalid citation numbers are
   stripped; an answer with no citations is marked *unverified*; multi-digit numbers in a cited
   sentence must literally appear in the cited source, or the answer is flagged with the
   unmatched figures. This is a tripwire for mis-copied figures, **not proof that an answer is
   right** (see [Known issues](#known-issues-found-by-stress-testing)). The real safeguard is
   that every claim links to its exact source passage.
6. The answer is stored with its citations (document, version, pages, passage) and linked to the
   documents it used, so deleting a document can redact it.

---

## What the users told us, and what I did about it

| What users said | What the product does |
| --- | --- |
| "A wrong answer is worse than no answer, and I need to see where each answer came from." | Answers only from retrieved passages, a citation on every claim, clickable sources showing the exact passage (tables rendered as tables), page and version. Refusal gate before the LLM, `NOT_FOUND` contract in the prompt, a check for mis-copied figures after it. Flagged answers are visibly marked. |
| "My documents are private. Nobody else should ever see them, or anything taken from them." | Isolation is enforced by **Postgres row-level security**, not only by `WHERE` clauses: every user-content query runs as a restricted role with `app.user_id` set for that transaction. A forgotten filter returns nothing instead of someone else's data. Tests cover cross-user reads, writes, chunk access, retrieval and chats. Raw files aren't kept after indexing. |
| "I often upload a newer version. I can't have answers coming from the old one." | Documents have versions. Same-named uploads ask "new version or separate document?" instead of guessing. Retrieval only sees `current_version_id`, the swap is atomic, old chunks are deleted, old answers get an "based on an older version" badge. Identical re-uploads are rejected. |
| "My files are long PDFs full of tables, not neat text." | Layout-aware PDF parsing that rebuilds table rows, row-wise table chunking with repeated headers, keyword search for exact figures, and a figure check on answers. Up to 500 pages / 25 MB (configurable). An **"Extracted text"** view shows exactly what the system can see, so bad extraction is visible. |
| "Half my documents were written by other people. I don't always know what's in them." | Each document gets a summary at upload, and text that tries to instruct an AI is flagged with the page and treated as data only (prompt-hardening + closing-tag neutralisation). |
| "When I delete something, I expect it to be gone." | Hard delete in one transaction: document, all versions, chunks, embeddings and pending uploads (FK cascades). Chat answers built from it are **redacted**, including answers still being generated when the delete happens. Account deletion removes everything. No soft deletes. |

---

## Decisions and trade-offs

- **Row-level security as the privacy backstop.** App-level filtering is one missed `WHERE`
  away from a leak. RLS costs a `SET LOCAL ROLE` per request and makes migrations slightly more
  involved; in exchange isolation is a database property that tests can prove.
  **This is the decision I'd defend hardest.**
- **Refuse, and check the answer, instead of trusting the model.** A deterministic figure check is
  cheap and catches one damaging failure (a mis-copied multi-digit number). Stress testing showed
  its limits: it can't judge meaning, so it complements the visible sources rather than replacing
  them. Trade-off: it flags some correct answers (arithmetic, "1.5M" vs "1,500,000"). I'd rather
  show a "verify this" warning than hide a wrong figure.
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

## Known issues found by stress testing

I ran about 50 adversarial tests (hostile PDF layouts, broken files, races, cross-user attacks,
deliberately wrong answers fed to the checker, hanging providers and the real local model).
Privacy held in every case. These are the failures found, most dangerous first. None is fixed
yet; each one gets a regression test when it is.

| # | Issue | Effect |
| --- | --- | --- |
| 1 | Empty table cells shift later values left a column | `Silver \| $49 \| (blank) \| 10%` is read as "seats = 10%": a **cited, confident, wrong answer** the checker can't catch |
| 2 | Ollama's default context is 4,096 tokens; longer prompts are cut from the start | Rules and the top source silently disappear (measured: answers correct at ~4.5k estimated tokens, lost at ~6.8k) |
| 3 | The figure check misses wrong numbers in uncited sentences, single digits ("7 days" vs 5), numbers echoed from the question, numbers from the wrong cited source, invented facts and negations | Some wrong answers are shown as "ok" |
| 4 | Two-column prose is detected as a table | Sentences are chopped across fake rows |
| 5 | A table continuing on the next page loses its header | The first row on the new page becomes a fake header |
| 6 | Wrapped (multi-line) table cells break out of their row | The overflow text is glued onto the next row |
| 7 | Header/footer removal deletes any line repeated with different numbers, anywhere on the page | Lines like "Total: 1,234" can vanish; a 1,000-page PDF was rejected as "scanned" |
| 8 | No timeout on provider calls | One hung request freezes all uploads (single worker) and leaves the chat spinner running |
| 9 | Very large CSVs (200,000 rows) crash chunking | "Maximum call stack size exceeded" |
| 10 | Markdown images in a document render in the Source view | Viewing a source can make the browser contact a third-party server |

Smaller: simultaneous duplicate uploads both succeed; `[1, 2]` / `(Source 1)` citations aren't
recognised; a refusal not starting with `NOT_FOUND:` shows as an odd unverified answer; correct
arithmetic is flagged; Hindi words are ignored by keyword search; a 500-page PDF peaks around
660 MB of memory; Latin-1 text files are rejected.

## Tests

`npm test` runs 22 tests against a real Postgres with offline providers, covering:

- cross-user isolation through the API **and** directly at the database (RLS blocks reads with no
  `WHERE`, rejects writes for another user, and returns nothing without a user context)
- version swap: the old version keeps answering while the new one processes, then only the new one
  answers, old chunks are gone, and a failed new version doesn't break the old one
- deletion: no rows left in any table, answers redacted, account deletion
- refusal when the answer isn't in the documents, PDF table extraction, file-type spoofing,
  prompt-injection detection, the answer checker, CSV parsing, chunking

To check the tests aren't vacuous: comment out `SET LOCAL ROLE docchat_app` in
`apps/api/src/db/pool.ts` and run `npm test`. 7 tests fail (isolation, versioning, deletion).

---

## AI setup

- **Tools:** Claude as a coding agent for implementation, tests and adversarial testing. I set
  the design, wrote the rules it works under, and decided what to accept.
- **[`CLAUDE.md`](CLAUDE.md)** turns the six user quotes into five product promises the agent
  must not break (privacy only through `withUser`/row-level security, newest version only,
  refuse rather than guess, documents are untrusted data, hard deletes), plus commands and
  conventions. Every change is checked against it, and each promise has a test.
- **My main prompts are in [`docs/AI_PROMPTS.md`](docs/AI_PROMPTS.md):** the build prompt
  (requirements as invariants with tests), a proof prompt (break the privacy guard and show the
  tests fail), the adversarial stress-test prompt, and an honesty pass on the docs.
- **The product's own LLM prompts** are in `apps/api/src/rag/prompts.ts`.

### Where the AI was wrong, and how I caught it

**The AI told me the answer checker catches hallucinated numbers. It doesn't, not reliably.**
The AI wrote `verify()`, its tests passed, and the README it drafted described the checker as
if it guaranteed correct figures. I didn't accept "tests pass" as proof, so I had it attack its
own code: feed the checker 15 deliberately wrong or awkward answers and report which wrong ones
come back as "ok". **7 of the wrong answers passed.** A wrong figure in a sentence without a
citation isn't checked. Single digits are skipped entirely, so "7 days" passes when the source
says 5. A wrong number the user typed in the question is ignored. Its own unit tests only
covered the cases it was designed for.

The same session found a worse bug in the AI's PDF table parser: **empty cells shift values
into the wrong column**, which produces exactly the cited, confident, wrong answer the users
fear, and which no answer check can catch, because the wrong value really is in the source.

What I changed as a result: I corrected the README's claims, listed every failure in
[Known issues](#known-issues-found-by-stress-testing) instead of hiding them, and made
adversarial testing part of my process (prompt 3 in `docs/AI_PROMPTS.md`).

A smaller one, caught in code review: for keyword search the AI reused a helper that crudely
stems words ("pricing" → "pric") and passed the stems to Postgres `to_tsquery`, which stems
again, so terms silently stopped matching. I replaced it with a raw-word extractor that keeps
identifiers like `14.2` and `SKU-4471`, with a unit test (`keywordTerms`).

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
docs/AI_PROMPTS.md             the prompts I used to build and attack the project
```

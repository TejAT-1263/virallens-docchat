# DocChat: chat with your documents

[![CI](https://github.com/TejAT-1263/virallens-docchat/actions/workflows/ci.yml/badge.svg)](https://github.com/TejAT-1263/virallens-docchat/actions/workflows/ci.yml)

Sign up, upload your documents (PDF, Word, text, Markdown, CSV) and ask questions in plain language.
Open citations to check the supporting passages. DocChat can decline questions with too little evidence
and flags answers with missing citations or unsupported figures.

Built from scratch with retrieval-augmented generation: TypeScript throughout, Next.js + Tailwind
frontend, Express API, Postgres + pgvector.

---

## Run it

### One command with Docker Compose

From the repository root with Docker Compose v2.24 or later, run

```bash
docker compose up --build
```

Open [localhost:3000](http://localhost:3000), create an account and upload a file. Wait for the
green version badge before asking a question. No `.env` file is required. Without a provider,
DocChat shows matching passages in **extractive demo mode**. The [sample files](demo/) include
two versions of a refund policy. Ask “What is the refund window for the Monthly plan?” before
and after replacing the first version.

### Add an API key in the app

After signing in, open **AI settings** in the sidebar. In demo mode you can also click
**Add an API key** at the top. Choose OpenAI, Google Gemini or Anthropic Claude, check that
your account has access to the model ID, paste your provider key and select **Use in this tab**.
Ask a question to test it. Change the model ID if your provider requires a different one.

- The personal key is kept in page memory. **Clear key**, sign out or refresh to return to
  the server default. Selecting a different provider clears the input so a key cannot carry over.
- The browser sends the key to the DocChat API with each question. The API uses it for that
  request only, with the selected provider's official endpoint. The app does not save personal
  keys in the database, local storage or session storage. Use a trusted server over HTTPS or localhost.
- The provider receives your question, relevant excerpts and, for follow-ups, recent chat context.
  Provider charges may apply. Personal keys affect answers and question rewriting only.
  Upload review and search embeddings keep their server settings. A default installation still
  uses local hashed search vectors. Switching personal keys requires no reindexing.

### Local Ollama

For local generation **and** embedding search, use one of the following setups before uploading.
This is the configuration used in the video. Leave personal keys cleared and any cloud fallback unset.

#### Run Ollama on your Mac

1. Install and start [Ollama](https://ollama.com/download/mac). If it is already running, skip
   `ollama serve`. Otherwise run that command in a separate terminal.
2. Download the two models and verify they appear in the list.

   ```bash
   ollama pull llama3.2:3b
   ollama pull nomic-embed-text
   ollama list
   ```

3. In the repository root, create or edit `.env`. Keep any other settings you need.

   ```dotenv
   LLM_PROVIDER=ollama
   EMBEDDING_PROVIDER=ollama
   OLLAMA_URL=http://host.docker.internal:11434
   OLLAMA_CHAT_MODEL=llama3.2:3b
   OLLAMA_EMBEDDING_MODEL=nomic-embed-text
   ```

4. Run `docker compose up -d --build`. Verify that the API container can reach both models.

   ```bash
   docker compose exec api node -e 'fetch(process.env.OLLAMA_URL+"/api/tags").then(r=>r.json()).then(r=>console.log(r.models.map(m=>m.name)))'
   docker compose logs --tail 10 api
   ```

   Look for both model names and `llm=ollama embeddings=ollama`. If the host is unreachable
   from Docker, use the container setup below. If running the API directly on the Mac instead,
   use `OLLAMA_URL=http://localhost:11434`.

#### Run Ollama inside Docker

Use the same four provider and model settings as above, but set
`OLLAMA_URL=http://ollama:11434` in `.env`. Stop any host process using port 11434 first.
Wait for both downloads to finish before starting the app.

```bash
docker compose --profile ollama up -d ollama
docker compose exec ollama ollama pull llama3.2:3b
docker compose exec ollama ollama pull nomic-embed-text
docker compose exec ollama ollama list
docker compose --profile ollama up -d --build
```

If you changed the **server embedding model** after uploading, reindex your existing documents
once with `docker compose exec api node dist/ingest/reindex-cli.js`. This sends stored chunk
text to the configured embedding provider. You do not need to upload the files again.

### Server-wide providers

To configure shared defaults, copy `.env.example` to `.env` if needed and edit it locally. Keep keys out of Git.

| Setting in `.env` | Answers | Embeddings |
| --- | --- | --- |
| `OPENAI_API_KEY` | OpenAI (`gpt-4.1-mini`) | OpenAI (`text-embedding-3-small`, 768-d) |
| `GEMINI_API_KEY` | Gemini (`gemini-3.5-flash-lite`) | Gemini (`gemini-embedding-001`, 768-d) |
| `ANTHROPIC_API_KEY` + `LLM_PROVIDER=anthropic` + an embedding key | Claude (`claude-sonnet-5-5`) | OpenAI / Gemini / Ollama (Anthropic has no embeddings API) |
| `LLM_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama` | `llama3.1:8b` | `nomic-embed-text` |

Every model name is overridable (`OPENAI_CHAT_MODEL`, `GEMINI_CHAT_MODEL`, …). Model names change
often, so check the defaults against each provider's current model list. If you switch embedding
provider after uploading, run `npm run reindex -w apps/api`: chunk text is stored, so original files are not needed.

### Local development (without Docker)

Needs Node 22.13+ and Postgres 16 with the `pgvector` extension.

```bash
npm install
cp .env.example .env    # set DATABASE_URL and a provider key
npm run dev             # API on :4000 (runs migrations on start), web on :3000
npm test                # API test suite (needs Postgres; uses offline mock providers)
npm run e2e:build && npm run e2e   # Playwright end-to-end test in a real browser
```

Tests create and reset a `docchat_test` database (`TEST_DATABASE_URL` to override); the
end-to-end test uses `docchat_e2e` (`E2E_DATABASE_URL`). Where Playwright can't download its own
browser, set `CHROME_PATH` to an installed Chrome. CI runs all of this on every push to `main` and on
every pull request (`.github/workflows/ci.yml`).

### Configuration

Everything is set through environment variables (see `.env.example`); the defaults are sensible.

| Variable | Default | What it does |
| --- | --- | --- |
| `LLM_PROVIDER`, `EMBEDDING_PROVIDER` | detected from keys | Which provider answers / embeds |
| `LLM_FALLBACK_PROVIDER` | none | Second LLM, used only if the first fails before streaming any text |
| `PROVIDER_TIMEOUT_MS` | 90000 | Max wait for a provider's response, and max silence mid-stream |
| `OLLAMA_NUM_CTX` | 8192 | Context window requested from Ollama (its default silently truncates long prompts) |
| `MAX_CONTEXT_CHARS` | 14000 | Characters of source passages per prompt |
| `RETRIEVAL_TOP_K` | 8 | Passages retrieved per question |
| `MIN_SIMILARITY` | per embedding model | Below this (and with no keyword hit) the app refuses without calling the LLM |
| `UPLOADS_PER_HOUR`, `QUESTIONS_PER_HOUR` | 60, 200 | Per-user rate limits |
| `MAX_UPLOAD_MB`, `MAX_PAGES` | 25, 500 | Upload limits |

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
   - **PDF**: pdf.js gives positioned text fragments, not lines or tables. I rebuild lines from
     y-coordinates and split them into cells at column-sized gaps. A run of multi-cell lines is a
     **table**: its column spans come from the union of every cell's horizontal extent, and each
     cell is placed by *where* it sits on the page, so an empty cell stays empty instead of
     pulling later values left. Wrapped cells are merged back into their row, a table continuing
     on the next page gets its header row copied over, and two columns of long phrases are read
     as two-column prose, not a table. Running headers/footers are removed only at the top and
     bottom of pages (only page-number-like lines may differ by their digits). Headings are
     detected by font size and hyphenation is repaired. Pages with no text (scans) are reported,
     not silently skipped.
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

1. Follow-ups and corrections ("and the Gold plan?", "is that refundable?", "I meant the phone number")
   are rewritten into standalone questions
   for retrieval. Complete questions are searched exactly as written, and earlier messages are not
   sent to the answering step (both lessons from testing with a small local model; see below).
2. **Hybrid retrieval** over the user's current versions only: pgvector cosine similarity
   (paraphrases) + Postgres full-text search (exact codes, clause numbers, figures), fused with
   Reciprocal Rank Fusion, top 8.
3. **Relevance gate**: if nothing is even loosely relevant (low similarity and no keyword hit),
   the API answers "not found" without calling the LLM.
4. **Grounded prompt** (`prompts.ts`): the best passages that fit `MAX_CONTEXT_CHARS`, inside
   `<source id document version pages>` tags and marked as untrusted data; the model must cite
   every claim, copy figures exactly, say `NOT_FOUND:` when the answer is missing, and point out
   conflicts. Provider calls time out instead of hanging, and an optional fallback provider takes
   over if the first one fails before streaming anything.
5. **Checks after generation** (`verify()` in `answer.ts`): citation styles models actually use
   (`[1, 2]`, `[1-3]`, `(Source 1)`) are normalised; invalid citation numbers are stripped; an
   answer with no citations is marked *unverified*; and every number in the answer (including
   single digits and numbers the user typed) must appear as a whole number in the passage its
   sentence cites, or the answer is flagged with the unmatched figures. This is a tripwire for
   wrong figures, **not proof that an answer is right**: it checks numbers, not meaning (see
   [Stress testing](#stress-testing-what-broke-and-what-i-fixed)). The real safeguard is that
   every claim links to its exact source passage.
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
  cheap and catches the most damaging failure for these users: a wrong number. It can't judge
  meaning, so it complements the visible sources rather than replacing them. Trade-off: it flags
  some correct answers (arithmetic, "1.5M" vs "1,500,000"). I'd rather show a "verify this"
  warning than hide a wrong figure.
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
- **pgvector instead of Pinecone.** Vectors live next to the documents they belong to, so
  row-level security, version swaps and deletes cover them in the same transaction; there is no
  second system to keep in sync or to forget during a delete. I'd move to a dedicated vector
  database (Pinecone, or pgvector with HNSW on its own instance) once a single tenant has millions
  of chunks or search latency matters more than transactional deletes.
- **Server-sent events instead of WebSockets** for streaming answers. Streaming is one-way
  (server to browser), SSE is plain HTTP through any proxy, and a `fetch` stream carries the auth
  header. WebSockets would earn their keep for two-way features such as live collaboration.
- **A separate Express API instead of Next.js API routes / Server Actions.** Auth, isolation,
  the ingestion worker and streaming all live in one long-running Node process with one database
  pool and one place to enforce `withUser`. The worker needs a persistent process, which
  serverless route handlers don't give you. Trade-off: two services to deploy, and the web app
  doesn't use Server Components for data fetching.
- **Rate limits in memory, keyed by user.** Simple and enough for one API instance; with several
  instances the counters must move to Postgres or Redis.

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

1. **Parsing quality on unseen PDFs.** The table parser is heuristic. I fixed the layouts that broke
   it in testing (empty cells, two columns, wrapped cells, page-spanning tables), but merged cells,
   nested headers, rotated pages and tables drawn with very small gaps can still produce wrong
   rows, and a wrong row produces a confidently cited wrong answer. Mitigations: extraction
   warnings, the "Extracted text" view, the figure check. The real fix is an evaluation set of
   real customer documents.
2. **Wrong answers that pass the checks.** The model can cite a real passage but use the wrong row
   or flip a negation. The figure check proves a number is in the cited passage, not that it
   belongs to the right row.
3. **Relevance threshold calibration.** `MIN_SIMILARITY` defaults are per embedding model and
   not calibrated on real data; too high refuses good questions, too low lets the LLM see noise
   (the prompt's `NOT_FOUND` rule is the second line of defence).
4. **Third-party data processing.** Document text is sent to the configured LLM/embedding
   provider. Customers with strict confidentiality needs should run the Ollama setup or have a DPA
   with the provider.
5. **Scale and memory.** Exact vector search (measured at about 170 ms over 50,000 chunks), one
   in-process worker, and PDF parsing on the API host. A 500-page PDF peaked at about 660 MB of
   memory, too much for a 512 MB cloud instance. Next steps: HNSW index with iterative scans, a
   separate worker service, and a shared store for rate limits.
6. **Prompt injection** is reduced, not solved: a sufficiently clever document can still bias
   an answer, which is why sources are always shown.

## Stress testing: what broke and what I fixed

I ran about 50 adversarial tests: hostile PDF layouts, broken files, races, cross-user attacks,
deliberately wrong answers fed to the checker, hanging providers, and the real local model.
Privacy held in every case. Everything below was found that way; each fix has a regression test.

| # | Issue found | Status |
| --- | --- | --- |
| 1 | Empty table cells shifted later values one column left (`Silver \| $49 \| (blank) \| 10%` read as "seats = 10%"), a cited, confident, wrong answer | **Fixed**: cells placed by position (`parsing.test.ts`) |
| 2 | Ollama's 4,096-token default context silently cut the start of long prompts (rules + best source) | **Fixed**: `num_ctx` 8192 and a prompt budget. Verified on an 8 GB M1: prompts of ~6.8k and ~9.1k estimated tokens that failed before now answer correctly |
| 3 | The figure check missed wrong numbers in uncited sentences, single digits ("7 days" vs 5), numbers echoed from the question, and partial matches ("$19" inside "$199") | **Mostly fixed** (`unit.test.ts`). Of the 9 deliberately wrong answers, 2 were caught before and 6 are now; the 3 still missed are about meaning (a correct number from the wrong row, an invented fact, a flipped negation) and are listed under risks |
| 4 | Two-column prose read as a table | **Fixed** |
| 5 | A table continuing on the next page lost its header | **Fixed** |
| 6 | Wrapped (multi-line) cells broke out of their row | **Fixed** |
| 7 | Header/footer removal deleted repeated numbered lines anywhere on a page ("Total: 1,234"); a 1,000-page PDF was rejected as "scanned" | **Fixed**: page edges only |
| 8 | No timeout on provider calls: one hung request froze all uploads and left the chat spinner running | **Fixed**: timeouts for responses and stalled streams, optional fallback provider (`providers.test.ts`, against a real hanging HTTP server) |
| 9 | A 200,000-row CSV crashed chunking ("Maximum call stack size exceeded") | **Fixed** |
| 10 | Images in a document rendered in the Source view, letting a document's author track when it was opened | **Fixed**: shown as text |
| 11 | Two identical uploads at the same instant (or seconds apart, while the first was still processing) both succeeded | **Fixed**: per-user advisory lock, duplicates include queued uploads (`limits.test.ts`) |
| 12 | `[1, 2]` and `(Source 1)` citations not recognised; a refusal with a preamble shown as an odd answer | **Fixed** |
| 13 | Found by running the real app with `llama3.2:3b`: in a chat, a complete follow-on question was "rewritten" with the previous topic bolted on ("…request a refund after the monthly price of the Gold plan is $199?"), so it was refused with a reason about the previous question | **Fixed**: only questions that refer back are rewritten, and chat history is no longer sent to the answering step (`conversation.test.ts`, with a stub model that pollutes rewrites the same way) |
| 14 | Found with a real cover letter: the phone number was in the only passage the model saw, but "I meant the phone number" wasn't treated as a follow-up, and later clarifications were rewritten back into the earlier question ("number written"), so it kept answering "85–90%" or "not found" | **Fixed**: corrections ("I meant…", "no,", "I'm talking about…") count as follow-ups; the rewriting prompt favours the user's latest message and never copies earlier answers; the rewritten question becomes the question in the prompt. Replayed the same chat live: every correction now answers "+91 94271-17760 [1]" |
| 15 | Real-model QA sweep: the AI-instruction scan flagged normal handbook and contract text ("employees must…") as instructions aimed at an AI | **Fixed**: a flag is kept only if the quote is verbatim in the document and actually addresses an AI or matches an injection pattern (`conversation.test.ts`) |
| 16 | The model cited the right passage under the wrong number, or wrote "the document does not state X" with no citation | **Fixed**: citations are repaired to the passage that contains the figure; an uncited "not stated" answer becomes a proper refusal (`unit.test.ts`) |
| 17 | "what about maternity?" after a sick-leave question was rewritten as a question about both | **Fixed**: the rewriting prompt says the new item replaces the old one, with examples |
| 18 | A 3B model sometimes repeated the same phrase until the timeout (88 s for "address of the Pune office") | **Fixed**: a repetition guard stops the stream and keeps the answer up to the loop, with a warning; it also handles streams that stop mid-word (`conversation.test.ts`) |
| 19 | After the loop guard stopped reading, the app released the stream but never closed the connection, so Ollama kept generating and the next question waited until the 90 s timeout | **Fixed**: the request is cancelled when a stream is abandoned or aborted (`providers.test.ts`, against a real streaming server that records the hang-up) |
| 20 | A phone number written without a label (a cover letter's sign-off) was found for "phone number" but refused for "mobile number" and "How can I call the applicant?", 3 times out of 3 | **Fixed** in two steps. Answer rule 9 says synonyms name the same fact and a phone-format number beside a name is that person's number (grounding and refusal rules unchanged, pinned by `unit.test.ts`). The live sweep showed the 3B model still refusing "mobile number" with several documents loaded, so `withSynonyms()` now adds "phone number" to such questions before search and answer; stray `[R1]`-style citations are read as `[1]`. The sweep checks the user's one-document case, five phrasings, and fax, landline and email questions that must still be refused |
| 21 | `GET /api/documents/:id/chunks` answered another user's document ID with 200 and an empty list (row-level security hid the rows, so nothing leaked) where every other endpoint says 404 | **Fixed**: 404, like the rest (`api.test.ts`, fails without the fix) |
| 22 | A correct answer ("14 new enterprise clients [1]") was marked unverified because the source writes "fourteen" | **Fixed**: for the figure check, number words 0–99 in a source count as digits; a different number is still flagged (`unit.test.ts`) |
| 23 | Demo rehearsal: asked for the G4 maximum salary (a blank cell), the 3B model answered "Rs 20,00,000", the G4 minimum, 2 times out of 2. The figure check passed it because that number is in the passage | **Fixed**: blank table cells are written as `(blank)` instead of an empty gap between pipes; afterwards 3 of 3 rehearsals said the cell is blank. The lesson: the figure check catches invented numbers, not misread ones, so the input has to be unambiguous (`parsing.test.ts`, fails without the fix) |

**Real-model QA sweep.** `qa/live_sweep.py` (in the repo, standard-library Python) runs the checks against the Docker build with
`llama3.2:3b` and `nomic-embed-text`: seven realistic documents (PDF handbook with tables across
pages, invoice with Indian number formats, DOCX contract, CSV, Markdown resume, two-column
newsletter, a vendor file with a hidden prompt injection), single questions, refusals, multi-turn
corrections, versioning, deletion and cross-user isolation. Results by run: 73, 77, 79, 79, then
**80/80** (average answer 4.0 s). Two early "failures" were mistakes in my expectations, not the app,
and were corrected openly. A browser test (Chrome, 14 checks: upload, Details and extracted text,
cited answer, Source view, follow-up, refusal, injection badge, delete redaction, no console errors,
no third-party requests) passes. The sweep was later rebuilt into `qa/` with about 110 checks (a
cover letter with an unlabelled phone number, synonym and over-reach questions, scoping to one
document, more refusals); it found issues 20–23 (23 during the demo rehearsal, `demo/rehearse.py`). Run it with `python3 qa/live_sweep.py` after
`docker compose up`. These runs are evidence for these documents and this model, not a guarantee
for every document.

Still open, by choice or for later: correct arithmetic and "1.5M"-style figures are flagged as
"verify" (safe direction); Hindi and other non-Latin words are ignored by keyword search and the
model may answer in English; Latin-1 text files are rejected; a 500-page PDF peaks around 660 MB.

## Tests

`npm test` runs 62 tests against a real Postgres with offline providers, and `npm run e2e` drives
a real browser through the whole journey. CI runs both on every push to `main` and on every pull request. Covered:

- cross-user isolation through the API **and** directly at the database (RLS blocks reads with no
  `WHERE`, rejects writes for another user, and returns nothing without a user context)
- version swap: the old version keeps answering while the new one processes, then only the new one
  answers, old chunks are gone, and a failed new version doesn't break the old one
- deletion: no rows left in any table, answers redacted, account deletion
- refusal when the answer isn't in the documents, PDF table extraction, file-type spoofing,
  prompt-injection detection, the answer checker, CSV parsing, chunking
- the hostile PDF layouts from stress testing (`parsing.test.ts`)
- provider timeouts and fallback against a real hanging HTTP server (`providers.test.ts`)
- simultaneous duplicate uploads and per-user rate limits (`limits.test.ts`)
- multi-turn chats: complete questions are not rewritten and history doesn't leak into answers (`conversation.test.ts`)
- end to end in Chromium (`e2e/journey.spec.ts`): sign up, upload, summary and AI-instruction
  warning, cited answer and source passage, refusal, new version, isolation between accounts,
  delete with redaction, and no requests to third-party hosts

To check the tests aren't vacuous: comment out `SET LOCAL ROLE docchat_app` in
`apps/api/src/db/pool.ts` and run `npm test`; isolation, versioning and deletion tests fail.
Likewise, disabling answer redaction on delete makes the end-to-end test fail.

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

What I did about it: fixed the parser (cells placed by position) and the checker (uncited
sentences, single digits, numbers from the question, whole-number matching), added a regression
test for every case, corrected the README's claims, and listed the limits that remain
([Stress testing](#stress-testing-what-broke-and-what-i-fixed)). Adversarial testing is now part
of my process (prompt 3 in `docs/AI_PROMPTS.md`).

The fixes needed checking too. The first fix for header/footer removal still deleted real lines
("Invoice 1001", "Invoice 1002" at the top of each page); the regression test caught it. The
first stalled-stream timeout let the cancelled stream look *finished*, so half an answer would
have been treated as complete; the test against a real hanging server caught it. And two tests
were flaky for reasons that had nothing to do with the product: a test PDF embedded the current
time, and an assertion matched "777" inside a random UUID. I traced both instead of re-running
until green.

The mock model used in tests can hide behaviour that only a real model shows. Running the full
app in Docker against `llama3.2:3b` found one more bug that 43 passing tests had missed: in a
multi-turn chat, the question-rewriting step dragged the previous topic into complete questions,
and the answering step leaned on earlier answers. I reproduced it with a stub model that behaves
the same way, confirmed the new test fails on the old code, and fixed it (issue 13 above).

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
  src/providers/               openai, anthropic, gemini, ollama, mock, fallback; http.ts (timeouts, retries)
  src/routes/                  auth, documents, conversations (SSE)
  src/lib/                     auth, errors, per-user rate limits
  test/                        integration + unit tests
apps/web/
  components/Workspace.tsx     chat, conversations, source viewer
  components/DocumentsPanel.tsx upload, versions, warnings, extracted text, delete
samples/                       two versions of a policy PDF with a table
demo/                          the demo video's files + rehearse.py (runs the video's scenes)
qa/                            live_sweep.py: ~110 checks against a real model, with its documents
docs/AI_PROMPTS.md             the prompts I used to build and attack the project
e2e/                           Playwright end-to-end test
.github/workflows/ci.yml       CI: type-check, API tests, build, end-to-end
```

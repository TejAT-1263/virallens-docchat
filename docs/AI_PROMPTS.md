# AI prompts I used

I used Claude as a coding agent. These are the prompts that shaped the project, in the order I
used them. The standing rules live in [`CLAUDE.md`](../CLAUDE.md); the prompts the product itself
sends to the LLM are in [`apps/api/src/rag/prompts.ts`](../apps/api/src/rag/prompts.ts).

The pattern throughout: **turn the user quotes into invariants first, make the AI prove its work
with tests it can't fake, then attack the result as if I were the reviewer.**

---

## 1. Build prompt: requirements as invariants, not features

```text
Build "chat with your documents" end to end from the attached brief.
Stack: Next.js + Tailwind frontend, Express + TypeScript API, Postgres + pgvector.
No RAG frameworks (no LangChain/LlamaIndex) and no provider SDKs: plain fetch adapters for
OpenAI, Anthropic, Gemini and Ollama behind one interface, plus an offline mock for tests.

Before writing code, translate each user quote in the brief into a rule the system must
enforce, and tell me where in the code each rule will be enforced:
- "A wrong answer is worse than no answer" -> refuse instead of guessing; every claim cited.
- "Nobody else should ever see them" -> isolation enforced by the DATABASE (row-level
  security), not only by WHERE clauses in route code.
- "Newer version ... can't have answers from the old one" -> retrieval sees only the current
  version; the swap is a single transaction.
- "Long PDFs full of tables" -> table rows must stay together with their header row.
- "Written by other people" -> document text is untrusted data, never instructions.
- "When I delete something, it's gone" -> hard deletes, including answers derived from it.

Write these rules into CLAUDE.md so every later change is checked against them.
For each rule, write an integration test against a real Postgres that would FAIL if the rule
were broken. Don't tell me something works; show me the test output.
```

## 2. Proof prompt: show me the tests aren't fake

```text
Prove the isolation tests actually test isolation. Disable the single line that enforces
row-level security (SET LOCAL ROLE in withUser), run the suite, and show me which tests fail.
Then restore it and show all tests passing. If nothing fails, the tests are worthless and
need rewriting.
```

Result: 7 tests failed with the guard off, all passed with it back on.

## 3. Adversarial prompt: attack it like a reviewer would

This one found the most bugs.

```text
Act as the hostile reviewer who will test this with documents I've never seen.
Do not read the code and reassure me. Generate the inputs and RUN them, then report each
case as: what you attacked, the exact input, the raw output, PASS/FAIL, and severity.

Attack every layer:
1. PDF layouts: two-column prose, tables with EMPTY cells, a table continuing onto the next
   page, wrapped multi-line cells, right-aligned numbers, repeated numbered lines.
2. Broken/hostile files: empty, truncated, password-protected, scanned image-only, a zip
   renamed .docx, Latin-1 text, HTML+script as .txt, path-traversal/emoji filenames,
   .exe disguised, over the size limit, a 1,000-page PDF, a 200,000-row CSV.
   Measure processing time, memory, and how long the server stops responding.
3. Races and cross-user attacks: the same file uploaded twice at once, two new versions at
   once, delete while processing, user B touching user A's documents/versions/chats by ID,
   SQL injection in IDs, a token reused after logout.
4. The answer checker: feed verify() deliberately WRONG answers (wrong number, wrong number in
   an uncited sentence, a number the user typed, single digits, right number/wrong source,
   invented facts, flipped negation) and CORRECT-but-awkward ones (arithmetic, "$1.5M",
   "[1, 2]" citations). List every wrong answer that comes back as "ok".
5. Operations: the AI provider hanging during upload and during an answer, failing mid-stream,
   hostile question strings, non-English questions, search latency at 50,000 chunks.
6. Rendering: can document text run script, open a javascript: link, or make the browser
   contact a third-party server when a source is viewed?
7. The real local model: negation, arithmetic, conflicting sources, false premises,
   injection hidden in a table cell, and whether long prompts get silently truncated.

Prioritise failures that produce a CONFIDENT, CITED, WRONG answer above everything else.
Do not fix anything yet; I decide what gets fixed.
```

## 4. Honesty prompt: make the docs match reality

```text
Compare every claim in the README against what the stress test actually showed. Remove or
qualify anything the tests disproved, list known issues plainly, and don't describe anything
as working that you haven't run.
```

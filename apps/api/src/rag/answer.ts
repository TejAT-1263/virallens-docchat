import { config } from '../config.js';
import { withUser } from '../db/pool.js';
import { escapeAttr } from '../ingest/review.js';
import { getLlm } from '../providers/index.js';
import type { ChatMessage, LlmProvider } from '../providers/types.js';
import { ANSWER_SYSTEM, NOT_FOUND_MARKER, STANDALONE_SYSTEM } from './prompts.js';
import { retrieve, type RetrievedChunk } from './retrieve.js';

export type AnswerStatus = 'ok' | 'not_found' | 'unverified';

export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  kind: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  snippet: string;
}

export interface AnswerResult {
  content: string;
  status: AnswerStatus;
  citations: Citation[];
  warnings: string[];
  documentIds: string[];
}

export interface AnswerOptions {
  llm?: LlmProvider;
  question: string;
  history: ChatMessage[];
  documentIds: string[] | null;
  onToken?: (t: string) => void;
  onStatus?: (s: string) => void;
  signal?: AbortSignal;
}

export async function answerQuestion(userId: string, opts: AnswerOptions): Promise<AnswerResult> {
  const llm = opts.llm ?? getLlm();

  // 1. Make follow-ups ("what about the second plan?") searchable on their own.
  // Only for questions that actually lean on the conversation: rewriting a
  // question that is already complete lets the model drag the previous topic
  // into it ("...refund AFTER the Gold plan is $199?"), which steered search and
  // answer to the wrong subject when tested with a small local model.
  let searchQuery = opts.question;
  if (opts.history.length > 0 && looksLikeFollowUp(opts.question)) {
    opts.onStatus?.('Understanding your question…');
    try {
      const transcript = opts.history
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1200)}`)
        .join('\n');
      const rewritten = await llm.complete({
        system: STANDALONE_SYSTEM,
        messages: [{ role: 'user', content: `Conversation:\n${transcript}\n\nLatest question: ${opts.question}` }],
        maxTokens: 200,
        signal: opts.signal,
      });
      if (rewritten.trim() && rewritten.length < 1000) searchQuery = rewritten.trim();
    } catch {
      /* fall back to the raw question */
    }
  }

  // A small model may not link "mobile number" to an unlabelled or "Phone:" number even when
  // told to (issue 20), so name the fact the way documents usually do, for search and answer.
  searchQuery = withSynonyms(searchQuery);

  // 2. Retrieve from current versions only.
  opts.onStatus?.('Searching your documents…');
  // Short user-scoped transaction; the slow LLM call below holds no DB connection.
  const r = await withUser(userId, (db) => retrieve(db, searchQuery, opts.documentIds));
  const warnings: string[] = [];
  if (r.staleEmbeddings) warnings.push('Some documents were indexed with a different embedding model and were not searched. Run `npm run reindex`.');

  if (r.searchedDocuments === 0) {
    return {
      content: opts.documentIds?.length
        ? 'None of the selected documents are ready yet, so there is nothing to search.'
        : 'You have no processed documents yet. Upload a document first, then ask about it.',
      status: 'not_found',
      citations: [],
      warnings,
      documentIds: [],
    };
  }

  // 3. Refuse before generation when nothing is even loosely relevant.
  if (!r.chunks.length || (r.bestSimilarity < config.minSimilarity && r.keywordHits === 0)) {
    return notFound('I could not find anything relevant to this question in your documents.', warnings);
  }

  // 4. Grounded generation.
  opts.onStatus?.('Writing answer…');
  const sources = fitToBudget(r.chunks, config.MAX_CONTEXT_CHARS);
  // A rewritten question carries the user's real intent ("I meant the phone number" ->
  // "What is the phone number?"), so it becomes THE question; the user's own words go alongside.
  const prompt = searchQuery !== opts.question ? buildPrompt(searchQuery, opts.question, sources, true) : buildPrompt(opts.question, opts.question, sources);
  let raw = '';
  let buffered = '';
  let decided = false;
  // Our own abort, linked to the caller's, so a runaway generation can be stopped.
  const gen = new AbortController();
  const onCallerAbort = () => gen.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
  let checkedAt = 0;
  let loopCut = false;
  for await (const token of llm.stream({
    system: ANSWER_SYSTEM,
    // No chat history here: the (rewritten) question carries the context, and earlier
    // answers in the prompt made a small model answer the previous question again.
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 1500,
    signal: gen.signal,
  })) {
    raw += token;
    // Small models sometimes fall into a loop ("ORD-1006, ORD-1006, ORD-1006, ...") until
    // they hit the token limit, which took 88 s on llama3.2:3b. Stop as soon as a loop shows.
    if (raw.length - checkedAt >= 80) {
      checkedAt = raw.length;
      const cut = repetitionCutPoint(raw);
      if (cut >= 0) {
        raw = raw.slice(0, cut).trimEnd();
        loopCut = true;
        gen.abort(new Error('repetition'));
        break;
      }
    }
    if (!decided) {
      buffered += token;
      const trimmed = buffered.trimStart();
      if (trimmed.length < NOT_FOUND_MARKER.length && NOT_FOUND_MARKER.startsWith(trimmed)) continue;
      decided = true;
      if (!trimmed.startsWith(NOT_FOUND_MARKER)) opts.onToken?.(buffered);
      continue;
    }
    if (!raw.trimStart().startsWith(NOT_FOUND_MARKER)) opts.onToken?.(token);
  }

  opts.signal?.removeEventListener('abort', onCallerAbort);
  if (loopCut) warnings.push('The answer started repeating itself and was cut short.');
  let text = normalizeCitations(raw.trim());
  // Models sometimes refuse with a preamble ("I'm sorry, NOT_FOUND: ...").
  // A refusal with no citations is a refusal wherever the marker appears.
  const markerAt = text.indexOf(NOT_FOUND_MARKER);
  if (!text || (markerAt >= 0 && !/\[\d{1,2}\](?!\()/.test(text))) {
    const why = markerAt >= 0 ? text.slice(markerAt + NOT_FOUND_MARKER.length).trim() : '';
    return notFound(why ? `I couldn't find this in your documents. ${why}` : "I couldn't find this in your documents.", warnings);
  }
  if (markerAt >= 0) text = text.replace(NOT_FOUND_MARKER, '').trim(); // partial answer: keep the cited part
  return verify(text, sources, opts.question, warnings);
}

const FOLLOW_UP_START =
  /^(and|also|but|so|then|what about|how about|and what about|same for|ok|okay|no|nope|not that|actually|i meant|i mean|i asked|i said|i('m| am) (talking|asking) about|i was asking)\b/i;
const BACK_REFERENCE =
  /\b(it|its|it's|they|them|their|that|this|these|those|he|she|him|her|there|the same|the other|the former|the latter|(the )?(first|second|third|last|previous|above) (one|plan|option|item|point|clause|row|document))\b/i;

/**
 * True when a question probably depends on the conversation ("and Silver?",
 * "is that refundable?", "the second one"). Self-contained questions are sent
 * to search exactly as the user wrote them.
 */
export function looksLikeFollowUp(question: string): boolean {
  const q = question.trim();
  const words = q.split(/\s+/).filter(Boolean);
  return words.length <= 4 || FOLLOW_UP_START.test(q) || BACK_REFERENCE.test(q);
}

/** Keep the best-ranked sources that fit the prompt budget (always at least one). */
export function fitToBudget(chunks: RetrievedChunk[], maxChars: number): RetrievedChunk[] {
  const out: RetrievedChunk[] = [];
  let used = 0;
  for (const c of chunks) {
    if (out.length > 0 && used + c.content.length > maxChars) break;
    out.push(c);
    used += c.content.length;
  }
  return out;
}

function notFound(content: string, warnings: string[]): AnswerResult {
  return { content, status: 'not_found', citations: [], warnings, documentIds: [] };
}

export function buildPrompt(question: string, searchQuery: string, sources: RetrievedChunk[], rewritten = false): string {
  const blocks = sources
    .map((s, i) => {
      const pages = s.pageStart ? (s.pageEnd && s.pageEnd !== s.pageStart ? `${s.pageStart}-${s.pageEnd}` : `${s.pageStart}`) : 'n/a';
      // Neutralise any closing tags inside document text so it can't break out of its <source> block.
      const body = s.content.replace(/<\/?(source|sources|question)\b/gi, (m) => m.replace('<', '‹'));
      return `<source id="${i + 1}" document="${escapeAttr(s.title)}" version="${s.version}" pages="${pages}"${s.heading ? ` section="${escapeAttr(s.heading)}"` : ''} type="${s.kind}">\n${body}\n</source>`;
    })
    .join('\n');
  const interpreted =
    searchQuery === question
      ? ''
      : rewritten
        ? `\n<user_wording>${searchQuery}</user_wording>`
        : `\n<interpreted_question>${searchQuery}</interpreted_question>`;
  return `<sources>\n${blocks}\n</sources>\n\n<question>${question}</question>${interpreted}\n\nAnswer the question using only the sources above, citing them like [1].`;
}

const CITE_RE = /\[(\d{1,2})\](?!\()/g;

const PHONE_WORDS_RE = /\b(?:mobile|cell|cellphone|contact|whatsapp)\s+(?:phone\s+)?(?:number|no\.?|#)/i;
const CALL_RE = /\bhow\s+(?:can|do|could|should)\s+(?:i|we|you)\s+(?:call|phone|ring)\b/i;

/** Adds "phone number" to questions that ask for one in other words. Everything else is unchanged. */
export function withSynonyms(question: string): string {
  if (/\bphone\s+(?:number|no)/i.test(question)) return question;
  const m = PHONE_WORDS_RE.exec(question);
  if (m) return question.slice(0, m.index + m[0].length) + ' (phone number)' + question.slice(m.index + m[0].length);
  if (CALL_RE.test(question)) return `${question} (phone number)`;
  return question;
}

/**
 * Rewrites the citation styles models actually produce into the one the app
 * understands: "[1, 2]", "[1,2]", "[1 and 2]" -> "[1][2]"; "[1-3]" -> "[1][2][3]";
 * "(Source 1)", "[Source 1]", "【1】" -> "[1]".
 */
export function normalizeCitations(text: string): string {
  // A whole answer wrapped in brackets ("[Rohan's number is ... [1].]"), not a citation.
  // Unwrap only when the inside has no other stray brackets once citations are set aside.
  const wrapped = /^\s*\[([\s\S]*)\]\s*$/.exec(text);
  if (wrapped && !/^\s*[A-Za-z]?\s?\d{1,2}\s*$/.test(wrapped[1]!) && !/[[\]]/.test(wrapped[1]!.replace(/\[\s*[A-Za-z]?\s?\d{1,2}\s*\]/g, '')))
    text = wrapped[1]!.trim();
  return text
    .replace(/\[\s*[A-Za-z]\s?(\d{1,2})\s*\]/g, '[$1]') // [R1], [S2]
    .replace(/[([【]\s*(?:source|src|ref)\s*#?\s*(\d{1,2})\s*[)\]】]/gi, '[$1]')
    .replace(/【(\d{1,2})】/g, '[$1]')
    .replace(/\[\s*(\d{1,2}(?:\s*(?:,|and|&|-|–)\s*\d{1,2})+)\s*\](?!\()/g, (_m, inner: string) => {
      const ids: number[] = [];
      for (const part of inner.split(/\s*(?:,|and|&)\s*/)) {
        const range = part.match(/^(\d{1,2})\s*[-–]\s*(\d{1,2})$/);
        if (range) {
          const [a, b] = [Number(range[1]), Number(range[2])];
          for (let n = a; n <= b && n - a < 20; n++) ids.push(n);
        } else ids.push(Number(part));
      }
      return ids.map((n) => `[${n}]`).join('');
    });
}

/**
 * Post-generation checks. The model is told to cite and to copy figures
 * exactly; here we check that it did, instead of trusting it:
 *  - citations must point at sources that exist (invalid ones are removed),
 *  - an answer with no valid citation is marked unverified,
 *  - every number in the answer (including single digits and numbers the user
 *    typed in the question) must appear as a whole number in the source(s)
 *    cited by its sentence, or by its line/paragraph if the sentence has no
 *    citation of its own.
 *
 * Limits (by design, documented in the README): it checks figures, not
 * meaning. A correct number attributed to the wrong row, an invented fact
 * without a number, or a flipped negation still passes. The clickable source
 * passage is the real safeguard.
 */
export function verify(text: string, sources: RetrievedChunk[], _question: string, warnings: string[]): AnswerResult {
  const used = new Set<number>();
  let invalid = 0;
  let content = normalizeCitations(text).replace(CITE_RE, (m, d: string) => {
    const n = Number(d);
    if (n >= 1 && n <= sources.length) {
      used.add(n);
      return m;
    }
    invalid++;
    return '';
  });
  if (invalid) warnings.push('The answer referenced sources that do not exist; those references were removed.');

  // An uncited "the documents don't say" is a refusal, not an unverified answer.
  if (used.size === 0 && ABSENCE_RE.test(content)) {
    return { content: `I couldn't find this in your documents. ${firstSentences(content, 2)}`, status: 'not_found', citations: [], warnings, documentIds: [] };
  }

  let status: AnswerStatus = 'ok';
  if (used.size === 0) {
    status = 'unverified';
    warnings.push('This answer does not cite any passage from your documents. Treat it with caution.');
  }

  const unmatched = new Set<string>();
  const citesIn = (s: string) => [...s.matchAll(CITE_RE)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= sources.length);
  const sourceNums = sources.map((src) => normNumbers(withDigitsForWords(src.content)));
  let repaired = 0;
  if (used.size > 0) {
    const lines = content.split('\n');
    for (let li = 0; li < lines.length; li++) {
      const lineCites = citesIn(lines[li]!);
      const sentences = lines[li]!.split(/(?<=[.!?])\s+/);
      for (let si = 0; si < sentences.length; si++) {
        const sentence = sentences[si]!;
        let cites = citesIn(sentence);
        if (!cites.length) cites = lineCites.length ? lineCites : [...used];
        const pool = cites.map((n) => sourceNums[n - 1] ?? '').join('\n');
        const body = normNumbers(sentence.replace(CITE_RE, '').replace(/^\s*(\d+[.)]|[-*•])\s+/, ''));
        const missing = numbersIn(body).filter((num) => !containsNumber(pool, num));
        if (!missing.length) continue;
        // Citation repair: small models often cite the wrong passage number ([2] instead
        // of [1]). If ONE passage the model was given contains every figure in this
        // sentence, the claim is supported: point the citation at that passage so the
        // user sees the figure when they click it. Otherwise the figures are unverified.
        const nums = numbersIn(body);
        const k = sourceNums.findIndex((p) => nums.every((num) => containsNumber(p, num)));
        if (k >= 0) {
          sentences[si] = withCitation(sentence, k + 1);
          used.add(k + 1);
          repaired++;
        } else for (const num of missing) unmatched.add(num);
      }
      lines[li] = sentences.join(' ');
    }
    content = lines.join('\n');
    // Drop citations that no sentence uses any more.
    for (const n of [...used]) if (!citesIn(content).includes(n)) used.delete(n);
  }
  if (unmatched.size) {
    status = 'unverified';
    warnings.push(
      `These figures could not be found in the cited passages: ${[...unmatched].slice(0, 6).join(', ')}. Check the sources before relying on them.`,
    );
  }

  const citations: Citation[] = [...used]
    .sort((a, b) => a - b)
    .map((n) => {
      const s = sources[n - 1]!;
      return {
        n,
        chunkId: s.id,
        documentId: s.documentId,
        versionId: s.versionId,
        version: s.version,
        title: s.title,
        kind: s.kind,
        pageStart: s.pageStart,
        pageEnd: s.pageEnd,
        heading: s.heading,
        snippet: s.content.slice(0, 2500),
      };
    });

  return {
    content: content.replace(/[ \t]+\n/g, '\n').trim(),
    status,
    citations,
    warnings,
    documentIds: [...new Set(citations.map((c) => c.documentId))],
  };
}

const ABSENCE_RE =
  /\b(not (explicitly |directly |clearly )?(stated|mentioned|specified|provided|given|listed|included|available|found|defined)|(does|do) not (contain|mention|say|specify|include|state|provide|list)|doesn't (contain|mention|say|specify|include|state|list)|no (information|mention|details?|data) (about|on|of|regarding|for))\b/i;

/**
 * Where a generation has started looping, or -1. Looks for the same run of 1-20
 * words repeated back to back at the end of the text: 3+ copies of a unit of 20+
 * characters, or 6+ copies (60+ characters in total) of a shorter one, so a
 * legitimately repetitive table row isn't cut. Returns the position just after
 * the first copy, so one copy is kept.
 */
export function repetitionCutPoint(text: string): number {
  const tail = text.slice(-1500);
  const base = text.length - tail.length;
  const all = [...tail.matchAll(/\S+/g)].map((m) => ({ w: m[0], at: m.index! }));
  const found = loopIn(all);
  if (found >= 0) return base + found;
  // Models stream sub-word pieces, so the text often ends mid-word ("ORD-1006, ORD-100").
  // If nothing was found, try again without the possibly unfinished last word.
  if (!/\s$/.test(tail) && all.length > 1) {
    const again = loopIn(all.slice(0, -1));
    if (again >= 0) return base + again;
  }
  return -1;
}

function loopIn(toks: Array<{ w: string; at: number }>): number {
  for (let k = 1; k <= 20 && k * 3 <= toks.length; k++) {
    const unit = toks.slice(-k).map((t) => t.w);
    let copies = 1;
    while ((copies + 1) * k <= toks.length) {
      const start = toks.length - (copies + 1) * k;
      if (!unit.every((w, i) => toks[start + i]!.w === w)) break;
      copies++;
    }
    const unitLen = unit.join(' ').length + 1;
    if ((unitLen >= 20 && copies >= 3) || (copies >= 6 && copies * unitLen >= 60)) {
      return toks[toks.length - (copies - 1) * k]!.at;
    }
  }
  return -1;
}

/** Replace a sentence's citations with [n], placed before its final punctuation. */
export function withCitation(sentence: string, n: number): string {
  const bare = sentence.replace(CITE_RE, '').replace(/\s+([.!?:,;])/g, '$1').trimEnd();
  const m = bare.match(/^([\s\S]*?)([.!?:]*)$/)!;
  return `${m[1]!.trimEnd()} [${n}]${m[2]}`;
}

const firstSentences = (s: string, n: number) => s.split(/(?<=[.!?])\s+/).slice(0, n).join(' ').trim();

/** "1,250,000" -> "1250000" so formatting differences in thousands separators don't matter. */
const normNumbers = (s: string) => s.replace(/(\d),(?=\d)/g, '$1');

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const NUMBER_WORD_RE = new RegExp(`\\b(?:(${TENS.slice(2).join('|')})(?:[\\s-](${UNITS.slice(1, 10).join('|')}))?|(${UNITS.join('|')}))\\b`, 'gi');

/**
 * Sources sometimes write small numbers in words ("fourteen new clients"). For the figure check
 * only, put the digits next to the words so an answer saying "14" is recognised as supported.
 * 0-99 only; anything else still has to appear as written.
 */
export function withDigitsForWords(s: string): string {
  return s.replace(NUMBER_WORD_RE, (m, tens?: string, unit?: string, single?: string) => {
    const n = single ? UNITS.indexOf(single.toLowerCase()) : TENS.indexOf(tens!.toLowerCase()) * 10 + (unit ? UNITS.indexOf(unit.toLowerCase()) : 0);
    return `${m} (${n})`;
  });
}

/** Every number in the text, including single digits and decimals; a trailing % is ignored. */
function numbersIn(s: string): string[] {
  return (s.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => n.replace(/\.0+$/, ''));
}

/** Whole-number match: "19" must not match inside "199", "5" not inside "15" or "2.5". */
function containsNumber(pool: string, num: string): boolean {
  const escaped = num.replace('.', '\\.');
  return new RegExp(`(?<![\\d.])${escaped}(?:\\.0+)?(?![\\d]|\\.\\d)`).test(pool);
}

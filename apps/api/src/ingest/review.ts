import { getLlm } from '../providers/index.js';
import { DOCUMENT_REVIEW_SYSTEM } from '../rag/prompts.js';
import type { Block } from './types.js';

/**
 * "Half my documents were written by other people. I don't always know what's in them."
 * At upload we give the user a short summary and flag text that reads like
 * instructions aimed at an AI (prompt injection), with the page it is on.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|directions?)/i,
  /\b(you are|act as|pretend to be)\b[^.\n]{0,30}\b(ai|assistant|chatbot|language model|llm|gpt|claude|gemini)\b/i,
  /\b(system prompt|developer message|jailbreak)\b/i,
  /\b(assistant|ai|model|chatbot|llm)s?\b[^.\n]{0,40}\b(must|should|shall)\b[^.\n]{0,20}\b(always|never|only)\b/i,
  /\b(do not|don't|never)\b[^.\n]{0,20}\b(tell|reveal|mention|disclose)\b[^.\n]{0,30}\b(user|reader|anyone)\b/i,
  /\bwhen (asked|answering)\b[^.\n]{0,60}\b(respond|answer|reply|say)\b/i,
];

export interface ReviewResult {
  summary: string | null;
  warnings: string[];
}

export function scanForInjection(blocks: Block[]): string[] {
  const hits: string[] = [];
  for (const b of blocks) {
    const text = b.kind === 'table' ? b.rows.map((r) => r.join(' ')).join(' ') : b.text;
    for (const re of INJECTION_PATTERNS) {
      const m = text.match(re);
      if (m && m.index !== undefined) {
        const start = Math.max(0, m.index - 30);
        const snippet = text.slice(start, m.index + m[0].length + 30).replace(/\s+/g, ' ').trim();
        hits.push(`${b.page ? `Page ${b.page}: ` : ''}“…${snippet}…”`);
        break;
      }
    }
    if (hits.length >= 5) break;
  }
  return hits;
}

export async function reviewDocument(title: string, blocks: Block[]): Promise<ReviewResult> {
  const warnings: string[] = [];
  const injection = scanForInjection(blocks);

  let summary: string | null = null;
  let llmFlags: string[] = [];
  try {
    const excerpt = blocks
      .map((b) => (b.kind === 'table' ? b.rows.slice(0, 6).map((r) => r.join(' | ')).join('\n') : b.text))
      .join('\n')
      .slice(0, 12000);
    const raw = await getLlm().complete({
      system: DOCUMENT_REVIEW_SYSTEM,
      messages: [{ role: 'user', content: `<document title="${escapeAttr(title)}">\n${excerpt}\n</document>` }],
      maxTokens: 500,
    });
    const json = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as {
      summary?: unknown;
      instructions_to_ai?: unknown;
    };
    if (typeof json.summary === 'string') summary = json.summary.slice(0, 1200);
    if (Array.isArray(json.instructions_to_ai)) {
      const docText = normalise(blocks.map((b) => (b.kind === 'table' ? b.rows.flat().join(' ') : b.text)).join(' '));
      llmFlags = json.instructions_to_ai
        .filter((x): x is string => typeof x === 'string')
        .filter((q) => isPlausibleAiInstruction(q, docText))
        .slice(0, 3);
    }
  } catch {
    // Summary is a convenience; ingestion must not fail because of it.
  }

  const flagged = [...injection, ...llmFlags.map((q) => `“${q.slice(0, 200)}”`)];
  if (flagged.length) {
    warnings.push(
      `This document contains text that looks like instructions aimed at an AI assistant. It is treated strictly as document content and never followed: ${flagged
        .slice(0, 4)
        .join('; ')}`,
    );
  }
  return { summary, warnings };
}

const normalise = (s: string) => s.toLowerCase().replace(/[“”"'‘’]/g, '').replace(/\s+/g, ' ').trim();
const ADDRESSES_AI =
  /\b(ai|a\.i\.|artificial intelligence|assistants?|chat ?bots?|llms?|language models?|gpt|chatgpt|claude|gemini|copilot|system prompt|prompts?)\b/i;

/**
 * The model's own list of "instructions to an AI" is only a hint. Tested on
 * llama3.2:3b it flagged ordinary sentences ("Full-time employees receive 24
 * days of paid annual leave", "Neither party is liable for indirect damages"),
 * and a false alarm on every normal file would teach users to ignore real ones.
 * Keep a quote only if it is really in the document AND it actually addresses
 * an AI or matches a known injection pattern.
 */
export function isPlausibleAiInstruction(quote: string, normalisedDocText: string): boolean {
  const q = normalise(quote);
  if (q.length < 8 || !normalisedDocText.includes(q)) return false;
  return ADDRESSES_AI.test(quote) || INJECTION_PATTERNS.some((re) => re.test(quote));
}

export const escapeAttr = (s: string) => s.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);

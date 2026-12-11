import type { ChatRequest, EmbedKind, EmbeddingProvider, LlmProvider } from './types.js';

/**
 * Offline providers used by the test suite and for a key-less demo.
 * The mock LLM is purely extractive: it returns the source sentences that best
 * overlap the question, cited, or NOT_FOUND. It never invents text, but it is
 * not smart — the UI labels it as demo mode.
 */

export const STOP = new Set(
  'a an and are as at be by for from has have how i in is it its of on or that the this to was what when where which who why will with does do did can you your my me we our there their them they than then so if not no'.split(
    ' ',
  ),
);

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9.\-]*[a-z0-9]|[a-z0-9]/g) ?? [])
    .filter((t) => !STOP.has(t))
    .map((t) => t.replace(/(ing|ed|es|s)$/, '') || t);
}

export class MockEmbeddings implements EmbeddingProvider {
  readonly id = 'mock:hashing-256';
  readonly batchSize = 256;

  async embed(texts: string[], _kind: EmbedKind): Promise<number[][]> {
    return texts.map((text) => {
      const v = new Array<number>(256).fill(0);
      for (const tok of tokens(text)) {
        let h = 2166136261;
        for (let i = 0; i < tok.length; i++) h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
        v[(h >>> 0) % 256]! += 1;
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  }
}

export class MockLlm implements LlmProvider {
  readonly name = 'mock';
  readonly model = 'extractive-demo';

  async *stream(req: ChatRequest): AsyncIterable<string> {
    const text = await this.complete(req);
    for (const piece of text.match(/.{1,24}/gs) ?? []) yield piece;
  }

  async complete(req: ChatRequest): Promise<string> {
    const last = req.messages[req.messages.length - 1]?.content ?? '';
    if (req.system.includes('STANDALONE_QUESTION')) {
      return last.match(/Latest question:\s*([\s\S]*)$/)?.[1]?.trim() ?? last;
    }
    if (req.system.includes('DOCUMENT_REVIEW')) {
      const body = last.replace(/^[\s\S]*?<document[^>]*>/, '').replace(/<\/document>[\s\S]*$/, '');
      const first = body.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').trim().slice(0, 300);
      return JSON.stringify({ summary: first || 'No summary available.', instructions_to_ai: [] });
    }

    const question = last.match(/<question>([\s\S]*?)<\/question>/)?.[1] ?? last;
    const qTokens = new Set(tokens(question));
    const sources = [...last.matchAll(/<source id="(\d+)"[^>]*>([\s\S]*?)<\/source>/g)].map((m) => ({
      id: m[1]!,
      text: m[2]!,
    }));

    const scored: Array<{ id: string; sentence: string; score: number }> = [];
    for (const s of sources) {
      for (const raw of candidates(s.text)) {
        const sentence = raw.trim();
        if (sentence.length < 3) continue;
        const st = new Set(tokens(sentence));
        let hit = 0;
        for (const t of qTokens) if (st.has(t)) hit++;
        if (hit > 0) scored.push({ id: s.id, sentence, score: hit / Math.max(1, qTokens.size) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored.filter((s) => s.score >= 0.5).slice(0, 2);
    if (best.length === 0) {
      return 'NOT_FOUND: The uploaded documents do not appear to contain information that answers this question.';
    }
    return best.map((b) => `${b.sentence.replace(/^\|\s*/, '')} [${b.id}]`).join('\n\n');
  }
}

/** Prose sentences, or for table chunks each data row rendered as "Header: value; ...". */
function candidates(text: string): string[] {
  const lines = text.trim().split('\n');
  if (/^Table\b/.test(lines[0] ?? '') && lines[1]?.startsWith('|')) {
    const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const header = cells(lines[1]);
    return lines.slice(3).map((row) =>
      cells(row)
        .map((v, i) => `${header[i] ?? ''}: ${v}`)
        .join('; '),
    );
  }
  return text.split(/(?<=[.!?])\s+|\n+/);
}

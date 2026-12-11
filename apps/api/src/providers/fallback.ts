import type { ChatRequest, LlmProvider } from './types.js';

/**
 * Uses a second LLM provider when the first one fails (outage, rate limit,
 * timeout) BEFORE it has streamed any text. Once text has reached the user we
 * never switch mid-answer, because splicing two models' output would produce
 * an answer neither model wrote. A user abort is never retried.
 */
export class FallbackLlm implements LlmProvider {
  readonly name: string;
  readonly model: string;

  constructor(
    private primary: LlmProvider,
    private fallback: LlmProvider,
    private log: (msg: string) => void = (m) => console.warn(m),
  ) {
    this.name = primary.name;
    this.model = primary.model;
  }

  get fallbackLabel(): string {
    return `${this.fallback.name} · ${this.fallback.model}`;
  }

  async *stream(req: ChatRequest): AsyncIterable<string> {
    let started = false;
    try {
      for await (const token of this.primary.stream(req)) {
        started = true;
        yield token;
      }
      return;
    } catch (err) {
      if (started || req.signal?.aborted) throw err;
      this.log(`[llm] ${this.primary.name} failed (${(err as Error).message}); using fallback ${this.fallback.name}`);
    }
    yield* this.fallback.stream(req);
  }

  async complete(req: ChatRequest): Promise<string> {
    try {
      return await this.primary.complete(req);
    } catch (err) {
      if (req.signal?.aborted) throw err;
      this.log(`[llm] ${this.primary.name} failed (${(err as Error).message}); using fallback ${this.fallback.name}`);
      return this.fallback.complete(req);
    }
  }
}

import { collect, lines, postJson, readJson } from './http.js';
import type { ChatRequest, EmbedKind, EmbeddingProvider, LlmProvider } from './types.js';

export class OllamaLlm implements LlmProvider {
  readonly name = 'ollama';
  constructor(
    private baseUrl: string,
    readonly model: string,
    private numCtx: number,
  ) {}

  async *stream(req: ChatRequest): AsyncIterable<string> {
    const res = await postJson(
      `${this.baseUrl}/api/chat`,
      {
        model: this.model,
        stream: true,
        // Ollama's default context window (4,096 tokens here) silently drops the START of longer
        // prompts: the rules and the best-ranked source. Set it explicitly.
        options: { temperature: req.temperature ?? 0, num_predict: req.maxTokens ?? 1200, num_ctx: this.numCtx },
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      },
      {},
      req.signal,
    );
    for await (const line of lines(res)) {
      const evt = JSON.parse(line);
      if (evt.error) throw new Error(`Ollama error: ${evt.error}`);
      if (evt.message?.content) yield evt.message.content as string;
      if (evt.done) return;
    }
  }

  complete(req: ChatRequest): Promise<string> {
    return collect(this.stream(req));
  }
}

export class OllamaEmbeddings implements EmbeddingProvider {
  readonly id: string;
  readonly batchSize = 32;
  constructor(
    private baseUrl: string,
    private model: string,
  ) {
    this.id = `ollama:${model}`;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<number[][]> {
    // nomic-embed-text expects task prefixes; harmless for other models.
    const prefix = this.model.includes('nomic') ? (kind === 'query' ? 'search_query: ' : 'search_document: ') : '';
    const res = await postJson(`${this.baseUrl}/api/embed`, { model: this.model, input: texts.map((t) => prefix + t) }, {});
    const json = await readJson<{ embeddings: number[][] }>(res);
    return json.embeddings;
  }
}

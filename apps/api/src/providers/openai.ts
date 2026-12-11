import { collect, postJson, readJson, sseData } from './http.js';
import type { ChatRequest, EmbedKind, EmbeddingProvider, LlmProvider } from './types.js';

export class OpenAiLlm implements LlmProvider {
  readonly name = 'openai';
  constructor(
    private apiKey: string,
    readonly model: string,
    private baseUrl: string,
  ) {}

  async *stream(req: ChatRequest): AsyncIterable<string> {
    const res = await postJson(
      `${this.baseUrl}/chat/completions`,
      {
        model: this.model,
        stream: true,
        temperature: req.temperature ?? 0,
        max_tokens: req.maxTokens ?? 1200,
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      },
      { authorization: `Bearer ${this.apiKey}` },
      req.signal,
    );
    for await (const data of sseData(res)) {
      if (data === '[DONE]') return;
      const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta) yield delta;
    }
  }

  complete(req: ChatRequest): Promise<string> {
    return collect(this.stream(req));
  }
}

export class OpenAiEmbeddings implements EmbeddingProvider {
  readonly id: string;
  readonly batchSize = 96;
  constructor(
    private apiKey: string,
    private model: string,
    private baseUrl: string,
    private dimensions: number,
  ) {
    this.id = `openai:${model}:${dimensions}`;
  }

  async embed(texts: string[], _kind: EmbedKind): Promise<number[][]> {
    const res = await postJson(
      `${this.baseUrl}/embeddings`,
      { model: this.model, input: texts, dimensions: this.dimensions },
      { authorization: `Bearer ${this.apiKey}` },
    );
    const json = await readJson<{ data: Array<{ index: number; embedding: number[] }> }>(res);
    return json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}

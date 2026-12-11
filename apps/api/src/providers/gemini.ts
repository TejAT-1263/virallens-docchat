import { collect, postJson, readJson, sseData } from './http.js';
import type { ChatRequest, EmbedKind, EmbeddingProvider, LlmProvider } from './types.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class GeminiLlm implements LlmProvider {
  readonly name = 'gemini';
  constructor(
    private apiKey: string,
    readonly model: string,
  ) {}

  async *stream(req: ChatRequest): AsyncIterable<string> {
    const res = await postJson(
      `${BASE}/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`,
      {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: { temperature: req.temperature ?? 0, maxOutputTokens: req.maxTokens ?? 1200 },
      },
      { 'x-goog-api-key': this.apiKey },
      req.signal,
    );
    for await (const data of sseData(res)) {
      const parts = JSON.parse(data)?.candidates?.[0]?.content?.parts as Array<{ text?: string; thought?: boolean }> | undefined;
      for (const p of parts ?? []) if (p.text && !p.thought) yield p.text;
    }
  }

  complete(req: ChatRequest): Promise<string> {
    return collect(this.stream(req));
  }
}

export class GeminiEmbeddings implements EmbeddingProvider {
  readonly id: string;
  readonly batchSize = 50;
  constructor(
    private apiKey: string,
    private model: string,
    private dimensions: number,
  ) {
    this.id = `gemini:${model}:${dimensions}`;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<number[][]> {
    const res = await postJson(
      `${BASE}/models/${encodeURIComponent(this.model)}:batchEmbedContents`,
      {
        requests: texts.map((text) => ({
          model: `models/${this.model}`,
          content: { parts: [{ text }] },
          taskType: kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
          outputDimensionality: this.dimensions,
        })),
      },
      { 'x-goog-api-key': this.apiKey },
    );
    const json = await readJson<{ embeddings: Array<{ values: number[] }> }>(res);
    return json.embeddings.map((e) => e.values);
  }
}

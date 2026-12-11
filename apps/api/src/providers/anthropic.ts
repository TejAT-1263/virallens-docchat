import { collect, postJson, sseData } from './http.js';
import type { ChatRequest, LlmProvider } from './types.js';

/** Anthropic has no embeddings API; pair it with another EMBEDDING_PROVIDER. */
export class AnthropicLlm implements LlmProvider {
  readonly name = 'anthropic';
  constructor(
    private apiKey: string,
    readonly model: string,
  ) {}

  async *stream(req: ChatRequest): AsyncIterable<string> {
    const res = await postJson(
      'https://api.anthropic.com/v1/messages',
      {
        model: this.model,
        stream: true,
        max_tokens: req.maxTokens ?? 1200,
        temperature: req.temperature ?? 0,
        system: req.system,
        messages: req.messages,
      },
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      req.signal,
    );
    for await (const data of sseData(res)) {
      const evt = JSON.parse(data);
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') yield evt.delta.text as string;
      if (evt.type === 'error') throw new Error(`Anthropic stream error: ${evt.error?.message ?? 'unknown'}`);
    }
  }

  complete(req: ChatRequest): Promise<string> {
    return collect(this.stream(req));
  }
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  stream(req: ChatRequest): AsyncIterable<string>;
  complete(req: ChatRequest): Promise<string>;
}

export type EmbedKind = 'query' | 'document';

export interface EmbeddingProvider {
  /** Stored on each chunk; changing it means chunks must be re-embedded. */
  readonly id: string;
  readonly batchSize: number;
  embed(texts: string[], kind: EmbedKind): Promise<number[][]>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

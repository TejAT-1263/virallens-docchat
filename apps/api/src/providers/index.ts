import { config } from '../config.js';
import { AnthropicLlm } from './anthropic.js';
import { GeminiEmbeddings, GeminiLlm } from './gemini.js';
import { MockEmbeddings, MockLlm } from './mock.js';
import { OllamaEmbeddings, OllamaLlm } from './ollama.js';
import { OpenAiEmbeddings, OpenAiLlm } from './openai.js';
import type { EmbeddingProvider, LlmProvider } from './types.js';

let llm: LlmProvider | undefined;
let embedder: EmbeddingProvider | undefined;

export function getLlm(): LlmProvider {
  if (llm) return llm;
  switch (config.llmProvider) {
    case 'openai':
      return (llm = new OpenAiLlm(config.OPENAI_API_KEY!, config.OPENAI_CHAT_MODEL, config.OPENAI_BASE_URL));
    case 'anthropic':
      return (llm = new AnthropicLlm(config.ANTHROPIC_API_KEY!, config.ANTHROPIC_MODEL));
    case 'gemini':
      return (llm = new GeminiLlm(config.GEMINI_API_KEY!, config.GEMINI_CHAT_MODEL));
    case 'ollama':
      return (llm = new OllamaLlm(config.OLLAMA_URL, config.OLLAMA_CHAT_MODEL));
    case 'mock':
      return (llm = new MockLlm());
  }
}

export function getEmbedder(): EmbeddingProvider {
  if (embedder) return embedder;
  switch (config.embeddingProvider) {
    case 'openai':
      return (embedder = new OpenAiEmbeddings(
        config.OPENAI_API_KEY!,
        config.OPENAI_EMBEDDING_MODEL,
        config.OPENAI_BASE_URL,
        config.EMBEDDING_DIMENSIONS,
      ));
    case 'gemini':
      return (embedder = new GeminiEmbeddings(config.GEMINI_API_KEY!, config.GEMINI_EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS));
    case 'ollama':
      return (embedder = new OllamaEmbeddings(config.OLLAMA_URL, config.OLLAMA_EMBEDDING_MODEL));
    case 'mock':
      return (embedder = new MockEmbeddings());
  }
}

/** Test hook. */
export function setProviders(p: { llm?: LlmProvider; embedder?: EmbeddingProvider }): void {
  if (p.llm) llm = p.llm;
  if (p.embedder) embedder = p.embedder;
}

export async function embedAll(texts: string[], kind: 'query' | 'document'): Promise<number[][]> {
  const e = getEmbedder();
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += e.batchSize) {
    out.push(...(await e.embed(texts.slice(i, i + e.batchSize), kind)));
  }
  return out;
}

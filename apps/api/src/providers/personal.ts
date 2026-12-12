import { z } from 'zod';
import { config } from '../config.js';
import { AnthropicLlm } from './anthropic.js';
import { GeminiLlm } from './gemini.js';
import { OpenAiLlm } from './openai.js';
import { ProviderError, type LlmProvider } from './types.js';

export const chatModels = {
  openai: config.OPENAI_CHAT_MODEL,
  gemini: config.GEMINI_CHAT_MODEL,
  anthropic: config.ANTHROPIC_MODEL,
};

export const personalChat = z.object({
  provider: z.enum(['openai', 'gemini', 'anthropic']),
  apiKey: z.string().trim().regex(/^[!-~]{8,1024}$/, 'Enter a valid API key without spaces.'),
  model: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/, 'Check the model ID.'),
}).strict();

// Keep credentials off the shared provider cache. Never route personal keys
// through a server-defined proxy, custom base URL or fallback provider.
export function personalLlm({ provider, apiKey, model }: z.infer<typeof personalChat>): LlmProvider {
  switch (provider) {
    case 'openai': return new OpenAiLlm(apiKey, model, 'https://api.openai.com/v1');
    case 'gemini': return new GeminiLlm(apiKey, model);
    case 'anthropic': return new AnthropicLlm(apiKey, model);
  }
}

export function personalError(error: unknown): string {
  const status = error instanceof ProviderError ? error.status : undefined;
  if (status === 401 || status === 403) return 'Check your API key and model access in AI settings.';
  if (status === 429) return 'Your provider reached a rate or usage limit. Check your quota or try again later.';
  return 'Could not generate an answer. Check the model ID, key and connection in AI settings.';
}

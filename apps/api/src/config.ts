import { z } from 'zod';

const LLM_PROVIDERS = ['openai', 'anthropic', 'gemini', 'ollama', 'mock'] as const;
const EMBEDDING_PROVIDERS = ['openai', 'gemini', 'ollama', 'mock'] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];
export type EmbeddingProviderName = (typeof EMBEDDING_PROVIDERS)[number];

const env = z
  .object({
    NODE_ENV: z.string().default('development'),
    PORT: z.coerce.number().default(4000),
    DATABASE_URL: z.string().default('postgres://postgres:postgres@localhost:5432/docchat'),
    WEB_ORIGIN: z.string().default('http://localhost:3000'),

    LLM_PROVIDER: z.enum(LLM_PROVIDERS).optional(),
    EMBEDDING_PROVIDER: z.enum(EMBEDDING_PROVIDERS).optional(),

    OPENAI_API_KEY: z.string().optional(),
    OPENAI_BASE_URL: z.string().default('https://api.openai.com/v1'),
    OPENAI_CHAT_MODEL: z.string().default('gpt-4.1-mini'),
    OPENAI_EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),

    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),

    GEMINI_API_KEY: z.string().optional(),
    GEMINI_CHAT_MODEL: z.string().default('gemini-2.5-flash'),
    GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),

    OLLAMA_URL: z.string().default('http://localhost:11434'),
    OLLAMA_CHAT_MODEL: z.string().default('llama3.1:8b'),
    OLLAMA_EMBEDDING_MODEL: z.string().default('nomic-embed-text'),

    EMBEDDING_DIMENSIONS: z.coerce.number().default(768),
    // Below this cosine similarity, AND with no keyword hit, we refuse without calling the LLM.
    // Calibrate per embedding model (see README).
    MIN_SIMILARITY: z.coerce.number().optional(),

    MAX_UPLOAD_MB: z.coerce.number().default(25),
    MAX_PAGES: z.coerce.number().default(500),
    RETRIEVAL_TOP_K: z.coerce.number().default(8),
    WORKER_POLL_MS: z.coerce.number().default(1000),
    SESSION_DAYS: z.coerce.number().default(30),
    BCRYPT_COST: z.coerce.number().default(12),
  })
  .parse(process.env);

function pickLlm(): LlmProviderName {
  if (env.LLM_PROVIDER) return env.LLM_PROVIDER;
  if (env.OPENAI_API_KEY) return 'openai';
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.GEMINI_API_KEY) return 'gemini';
  return 'mock';
}

function pickEmbedding(): EmbeddingProviderName {
  if (env.EMBEDDING_PROVIDER) return env.EMBEDDING_PROVIDER;
  if (env.OPENAI_API_KEY) return 'openai';
  if (env.GEMINI_API_KEY) return 'gemini';
  if (env.LLM_PROVIDER === 'ollama') return 'ollama';
  return 'mock';
}

const llmProvider = pickLlm();
const embeddingProvider = pickEmbedding();

const defaultMinSimilarity: Record<EmbeddingProviderName, number> = {
  openai: 0.2,
  gemini: 0.4,
  ollama: 0.35,
  mock: 0.08,
};

export const config = {
  ...env,
  llmProvider,
  embeddingProvider,
  minSimilarity: env.MIN_SIMILARITY ?? defaultMinSimilarity[embeddingProvider],
  isProd: env.NODE_ENV === 'production',
};

export function assertProviderKeys(): void {
  const need: Array<[boolean, string]> = [
    [llmProvider === 'openai' || embeddingProvider === 'openai', 'OPENAI_API_KEY'],
    [llmProvider === 'anthropic', 'ANTHROPIC_API_KEY'],
    [llmProvider === 'gemini' || embeddingProvider === 'gemini', 'GEMINI_API_KEY'],
  ];
  for (const [required, key] of need) {
    if (required && !process.env[key]) {
      throw new Error(`${key} is required for the selected provider (LLM=${llmProvider}, embeddings=${embeddingProvider}).`);
    }
  }
}

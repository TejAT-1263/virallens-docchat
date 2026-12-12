export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');

const TOKEN_KEY = 'docchat.token';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData)) headers.set('content-type', 'application/json');
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { ...init, headers });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check that the API is running.');
  }
  if (res.status === 401 && token) {
    setToken(null);
    if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) window.location.href = '/login';
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? `Request failed (${res.status})`, body);
  return body as T;
}

// ---- Types shared with the API -------------------------------------------

export type VersionStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'superseded';

export interface DocVersion {
  id: string;
  version: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: VersionStatus;
  error: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  summary: string | null;
  warnings: string[];
  createdAt: string;
  processedAt: string | null;
}

export interface Doc {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  currentVersionId: string | null;
  versions: DocVersion[];
}

export interface Citation {
  n: number;
  chunkId: string;
  documentId: string;
  versionId: string;
  version: number;
  title: string;
  kind: 'text' | 'table';
  pageStart: number | null;
  pageEnd: number | null;
  heading: string | null;
  snippet: string;
}

export type MessageStatus = 'ok' | 'not_found' | 'unverified' | 'redacted' | 'error';

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: MessageStatus;
  citations: Citation[];
  warnings: string[];
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type Provider = 'openai' | 'gemini' | 'anthropic';
export interface PersonalChat {
  provider: Provider;
  apiKey: string;
  model: string;
}

export interface AppConfig {
  chatModels: Record<Provider, string>;
  llm: { provider: string; model: string };
  embeddings: string;
  demoMode: boolean;
  maxUploadMb: number;
  accepted: string[];
}

/** POST a question and consume the Server-Sent Events stream. */
export async function askStream(
  conversationId: string,
  content: string,
  documentIds: string[] | null,
  handlers: {
    onUserMessage: (m: Message) => void;
    onStatus: (s: string) => void;
    onToken: (t: string) => void;
    onDone: (m: Message) => void;
    onError: (e: string) => void;
  },
  signal?: AbortSignal,
  personal?: PersonalChat,
) {
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${getToken() ?? ''}` },
      redirect: 'error',
      body: JSON.stringify({ content, documentIds, personal }),
      signal,
    });
  } catch {
    handlers.onError('Cannot reach the server.');
    return;
  }
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    handlers.onError(body.error ?? `Request failed (${res.status})`);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const event = block.match(/^event: (.*)$/m)?.[1];
      const data = block.match(/^data: (.*)$/m)?.[1];
      if (!event || data === undefined) continue;
      const parsed = JSON.parse(data);
      if (event === 'user_message') handlers.onUserMessage(parsed);
      else if (event === 'status') handlers.onStatus(parsed);
      else if (event === 'token') handlers.onToken(parsed);
      else if (event === 'done') handlers.onDone(parsed);
      else if (event === 'error') handlers.onError(parsed.error);
    }
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function pagesLabel(c: { pageStart: number | null; pageEnd: number | null }): string | null {
  if (!c.pageStart) return null;
  return c.pageEnd && c.pageEnd !== c.pageStart ? `pp. ${c.pageStart}–${c.pageEnd}` : `p. ${c.pageStart}`;
}

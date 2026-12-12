import { config } from '../config.js';
import { ProviderError } from './types.js';

/**
 * POST JSON to an AI provider.
 *
 * - Retries 429 and 5xx responses and network errors with exponential backoff.
 * - Times out if the provider sends no response headers within PROVIDER_TIMEOUT_MS.
 *   Without this, one hung request would block the single ingestion worker forever.
 * - Never retries a timeout or a caller abort (a hung provider would otherwise
 *   cost 3× the timeout).
 * Reading the body has its own timeouts: see readJson() and lines().
 */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal?: AbortSignal,
  retries = 2,
): Promise<Response> {
  const host = new URL(url).host;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal?.reason);
    // Stays attached for the life of the response: cancelling mid-stream (user left, or
    // the loop guard fired) must close the HTTP request, or the model keeps generating
    // and blocks the next request behind it.
    signal?.addEventListener('abort', onAbort, { once: true });
    let keepListener = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error('timeout'));
    }, config.PROVIDER_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        keepListener = true;
        return res;
      }
      const text = await res.text().catch(() => '');
      // Retry rate limits and transient server errors; fail fast on everything else.
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new ProviderError(`${host} returned ${res.status}: ${text.slice(0, 300)}`, res.status);
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) throw new ProviderError(`${host} did not respond within ${config.PROVIDER_TIMEOUT_MS / 1000}s`);
      lastErr = err;
      if (err instanceof ProviderError || signal?.aborted || attempt >= retries) break;
      await sleep(500 * 2 ** attempt);
    } finally {
      if (!keepListener) signal?.removeEventListener('abort', onAbort);
    }
  }
  if (lastErr instanceof ProviderError) throw lastErr;
  if (signal?.aborted) throw lastErr;
  throw new ProviderError(`Request to ${host} failed: ${(lastErr as Error)?.message ?? lastErr}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Rejects if `p` does not settle within `ms`, running `onTimeout` first. */
function withTimeout<T>(p: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject BEFORE cancelling: cancelling resolves the pending read as "done",
      // which would otherwise win the race and make a stalled stream look finished.
      reject(new ProviderError(`${what} (no data for ${ms / 1000}s)`));
      onTimeout?.();
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Parse a JSON body, failing instead of hanging if the provider stalls mid-body. */
export async function readJson<T>(res: Response): Promise<T> {
  return withTimeout(res.json() as Promise<T>, config.PROVIDER_TIMEOUT_MS, 'AI provider stopped sending its response', () => {
    void res.body?.cancel().catch(() => {});
  });
}

/** Yields the `data:` payloads of a server-sent-events response. */
export async function* sseData(res: Response): AsyncIterable<string> {
  for await (const line of lines(res)) {
    if (line.startsWith('data:')) yield line.slice(5).trimStart();
  }
}

/**
 * Yields non-empty lines of a streamed response body (also used for NDJSON).
 * Fails if no bytes arrive for PROVIDER_TIMEOUT_MS (a stream that stalls
 * mid-answer would otherwise leave the chat spinner running forever).
 */
export async function* lines(res: Response): AsyncIterable<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await withTimeout(reader.read(), config.PROVIDER_TIMEOUT_MS, 'AI provider stopped streaming', () => {
        void reader.cancel().catch(() => {});
      });
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.trim()) yield line;
      }
    }
    finished = true;
  } finally {
    // Leaving early (consumer stopped reading, loop guard, error): close the connection
    // so the provider stops generating. Releasing the lock alone leaves it running.
    if (!finished) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
  if (buf.trim()) yield buf;
}

export async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const t of stream) out += t;
  return out;
}

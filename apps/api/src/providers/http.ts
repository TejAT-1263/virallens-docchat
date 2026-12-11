import { ProviderError } from './types.js';

export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal?: AbortSignal,
  retries = 2,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal,
      });
      if (res.ok) return res;
      const text = await res.text().catch(() => '');
      // Retry rate limits and transient server errors; fail fast on everything else.
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new ProviderError(`${new URL(url).host} returned ${res.status}: ${text.slice(0, 300)}`, res.status);
    } catch (err) {
      lastErr = err;
      if (err instanceof ProviderError || signal?.aborted || attempt >= retries) break;
      await sleep(500 * 2 ** attempt);
    }
  }
  if (lastErr instanceof ProviderError) throw lastErr;
  throw new ProviderError(`Request to ${new URL(url).host} failed: ${(lastErr as Error)?.message ?? lastErr}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Yields the `data:` payloads of a server-sent-events response. */
export async function* sseData(res: Response): AsyncIterable<string> {
  for await (const line of lines(res)) {
    if (line.startsWith('data:')) yield line.slice(5).trimStart();
  }
}

/** Yields non-empty lines of a streamed response body (also used for NDJSON). */
export async function* lines(res: Response): AsyncIterable<string> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.trim()) yield line;
    }
  }
  if (buf.trim()) yield buf;
}

export async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const t of stream) out += t;
  return out;
}

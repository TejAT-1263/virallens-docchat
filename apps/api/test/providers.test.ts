/**
 * AI provider failure handling: timeouts against a real (local) HTTP server
 * that hangs, the fallback provider, and ingestion not getting stuck.
 * PROVIDER_TIMEOUT_MS is 1.5 s in tests (see helpers.ts).
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import './helpers.js';
import { collect } from '../src/providers/http.js';
import { FallbackLlm } from '../src/providers/fallback.js';
import { MockLlm } from '../src/providers/mock.js';
import { OpenAiEmbeddings, OpenAiLlm } from '../src/providers/openai.js';
import type { ChatRequest, LlmProvider } from '../src/providers/types.js';

let server: Server;
let base = '';
let endlessClosed = 0;

before(async () => {
  server = createServer((req, res) => {
    if (req.url?.includes('/hang/')) return; // accept the request, never answer
    if (req.url?.includes('/endless/')) {
      // A model that never stops generating; count when the client hangs up.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const t = setInterval(() => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'loop ' } }] })}\n\n`), 20);
      res.on('close', () => {
        clearInterval(t);
        endlessClosed++;
      });
      return;
    }
    if (req.url?.includes('/stall/')) {
      // Start a streamed answer, send one token, then go silent.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'The answer is' } }] })}\n\n`);
      return;
    }
    res.writeHead(503).end('overloaded');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const req: ChatRequest = { system: 's', messages: [{ role: 'user', content: 'q' }] };

describe('provider timeouts', () => {
  it('gives up on a provider that never responds instead of hanging forever', async () => {
    const t0 = Date.now();
    await assert.rejects(collect(new OpenAiLlm('k', 'm', `${base}/hang/v1`).stream(req)), /did not respond within 1\.5s/);
    assert.ok(Date.now() - t0 < 4000, 'a timeout must not be retried');
  });

  it('fails a stream that stalls halfway through an answer', async () => {
    await assert.rejects(collect(new OpenAiLlm('k', 'm', `${base}/stall/v1`).stream(req)), /stopped streaming/);
  });

  it('times out embeddings too, so a document upload cannot stay "processing" forever', async () => {
    await assert.rejects(new OpenAiEmbeddings('k', 'm', `${base}/hang/v1`, 768).embed(['x'], 'document'), /did not respond/);
  });
});

describe('fallback provider', () => {
  const failing = (afterTokens: string[] = []): LlmProvider => ({
    name: 'primary',
    model: 'p',
    async *stream() {
      for (const t of afterTokens) yield t;
      throw new Error('503 overloaded');
    },
    async complete() {
      throw new Error('503 overloaded');
    },
  });

  it('switches to the fallback when the primary fails before answering', async () => {
    const fb = new FallbackLlm(failing(), new MockLlm(), () => {});
    const out = await collect(fb.stream({ system: 's', messages: [{ role: 'user', content: 'hello' }] }));
    assert.match(out, /NOT_FOUND/); // the mock's answer, proving the fallback ran
  });

  it('never splices two models: an error after tokens were sent is surfaced, not retried', async () => {
    const fb = new FallbackLlm(failing(['The answer ']), new MockLlm(), () => {});
    await assert.rejects(collect(fb.stream(req)), /503/);
  });

  it('does not fall back when the user cancelled', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const fb = new FallbackLlm(failing(), new MockLlm(), () => {});
    await assert.rejects(collect(fb.stream({ ...req, signal: ctrl.signal })), /503/);
  });
});

describe('cancelling a stream stops the provider', () => {
  const waitFor = async (cond: () => boolean, ms = 3000) => {
    const t0 = Date.now();
    while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20));
    return cond();
  };

  it('closes the connection when the consumer stops reading (e.g. the loop guard)', async () => {
    const before = endlessClosed;
    for await (const _ of new OpenAiLlm('k', 'm', `${base}/endless/v1`).stream(req)) break;
    assert.ok(await waitFor(() => endlessClosed > before), 'the provider kept generating after we stopped reading');
  });

  it('closes the connection when the request is aborted mid-stream (e.g. the user left)', async () => {
    const before = endlessClosed;
    const ctrl = new AbortController();
    let n = 0;
    await assert.rejects(async () => {
      for await (const _ of new OpenAiLlm('k', 'm', `${base}/endless/v1`).stream({ ...req, signal: ctrl.signal })) {
        if (++n === 2) ctrl.abort();
      }
    });
    assert.ok(await waitFor(() => endlessClosed > before), 'the provider kept generating after the abort');
  });
});

describe('personal answer keys', () => {
  it('routes simultaneous keys only to the selected vendor and leaves the shared model alone', async (t) => {
    const { personalChat, personalLlm } = await import('../src/providers/personal.js');
    const { getLlm } = await import('../src/providers/index.js');
    const original = getLlm();
    const fixtures = [
      ['openai', 'api.openai.com', 'authorization', { choices: [{ delta: { content: 'openai' } }] }],
      ['gemini', 'generativelanguage.googleapis.com', 'x-goog-api-key', { candidates: [{ content: { parts: [{ text: 'gemini' }] } }] }],
      ['anthropic', 'api.anthropic.com', 'x-api-key', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'anthropic' } }],
    ] as const;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const [provider, , header, payload] = fixtures.find(f => f[1] === new URL(url).host)!;
      assert.equal(new Headers(init.headers).get(header), (provider === 'openai' ? 'Bearer ' : '') + 'fixture-' + provider);
      assert.equal(init.redirect, 'error');
      assert.ok(!String(init.body).includes('fixture-'));
      assert.ok(!url.includes('fixture-'));
      return new Response('data: ' + JSON.stringify(payload) + '\n\n');
    });
    await Promise.all(fixtures.map(async ([provider]) => {
      const llm = personalLlm(personalChat.parse({ provider, apiKey: 'fixture-' + provider, model: 'sample' }));
      assert.equal(await llm.complete(req), provider);
    }));
    assert.equal(getLlm(), original);
  });

  it('rejects custom destinations and unsafe credentials, and hides provider errors', async () => {
    const { personalChat, personalError } = await import('../src/providers/personal.js');
    const { ProviderError } = await import('../src/providers/types.js');
    const data = { provider: 'openai', apiKey: 'example-key', model: 'sample' };
    for (const change of [{ provider: 'custom' }, { baseUrl: 'https://example.org' }, { apiKey: 'a\nb' }, { model: '../path' }]) {
      assert.equal(personalChat.safeParse({ ...data, ...change }).success, false);
    }
    assert.doesNotMatch(personalError(new ProviderError('example-key', 401)), /example-key/);
  });
});

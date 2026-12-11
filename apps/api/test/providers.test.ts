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

before(async () => {
  server = createServer((req, res) => {
    if (req.url?.includes('/hang/')) return; // accept the request, never answer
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

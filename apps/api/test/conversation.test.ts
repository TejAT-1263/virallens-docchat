/**
 * Multi-turn conversations. Found by running the real app against llama3.2:3b:
 * a complete follow-on question was "rewritten" with the previous topic
 * dragged in, and earlier answers in the prompt made the model answer the
 * previous question again. This stub LLM reproduces that behaviour.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { drain, makePdf, parseSse, setup } from './helpers.js';
import { looksLikeFollowUp } from '../src/rag/answer.js';
import { MockLlm } from '../src/providers/mock.js';
import { setProviders } from '../src/providers/index.js';
import type { ChatRequest } from '../src/providers/types.js';

class PollutingLlm extends MockLlm {
  calls: ChatRequest[] = [];
  /** When set, rewrites return this (a well-behaved rewrite) instead of polluting. */
  rewriteTo: string | null = null;
  /** When set, the document review "flags" these quotes, like llama3.2:3b flagged normal sentences. */
  reviewFlags: string[] | null = null;
  override async complete(req: ChatRequest): Promise<string> {
    this.calls.push(req);
    if (req.system.includes('DOCUMENT_REVIEW') && this.reviewFlags) {
      return JSON.stringify({ summary: 'A policy.', instructions_to_ai: this.reviewFlags });
    }
    if (req.system.includes('STANDALONE_QUESTION') && this.rewriteTo) return this.rewriteTo;
    if (req.system.includes('STANDALONE_QUESTION')) {
      const latest = req.messages[0]!.content.match(/Latest question:\s*([\s\S]*)$/)![1]!.trim();
      // What the 3B model did: keep the question but bolt the previous topic on.
      return `${latest.replace(/\?$/, '')} after the monthly price of the Gold plan is $199?`;
    }
    return super.complete(req);
  }
  /** When set, the answer starts normally and then repeats forever (a degenerate loop). */
  loopForever = false;
  override async *stream(req: ChatRequest): AsyncIterable<string> {
    this.calls.push(req);
    if (this.loopForever) {
      yield 'The Pune office is at Baner Road [1]. Pune also appears in orders ';
      for (;;) {
        if (req.signal?.aborted) throw new Error('aborted');
        // Sub-word pieces, like a real model streams them.
        for (const piece of ['ORD', '-10', '06', ', ']) yield piece;
        await new Promise((r) => setImmediate(r));
      }
    }
    yield* super.stream(req);
  }
}

let app: Awaited<ReturnType<typeof setup>>['app'];
let pool: Awaited<ReturnType<typeof setup>>['pool'];
const llm = new PollutingLlm();

before(async () => {
  ({ app, pool } = await setup());
  setProviders({ llm });
});
after(async () => {
  await pool.end();
});

describe('follow-up detection', () => {
  it('treats complete questions as standalone and references back as follow-ups', () => {
    assert.equal(looksLikeFollowUp('How many days do customers have to request a refund?'), false);
    assert.equal(looksLikeFollowUp('What is the monthly price of the Gold plan?'), false);
    assert.equal(looksLikeFollowUp('And what about Silver?'), true);
    assert.equal(looksLikeFollowUp('Is that refundable?'), true);
    assert.equal(looksLikeFollowUp('What does the second one cost?'), true);
    assert.equal(looksLikeFollowUp('Silver?'), true);
    // Corrections and clarifications (found with a real cover letter: "I meant the phone number").
    assert.equal(looksLikeFollowUp('I meant the phone number'), true);
    assert.equal(looksLikeFollowUp("No, I'm talking about the number we can call"), true);
    assert.equal(looksLikeFollowUp('I am talking about the number on which we can make a call'), true);
    assert.equal(looksLikeFollowUp('Actually the refund window'), true);
  });
});

describe('multi-turn answers', () => {
  it('does not drag the previous topic into a complete follow-on question', async () => {
    const t = (await request(app).post('/api/auth/signup').send({ email: 'turns@example.com', password: 'password123' })).body.token;
    const H = { authorization: `Bearer ${t}` };
    await request(app).post('/api/documents').set(H).attach('file', await makePdf({ refundDays: '14', goldPrice: '$199' }), 'Policy.pdf').expect(202);
    await drain();
    const conv = (await request(app).post('/api/conversations').set(H)).body.conversation.id;
    const ask = async (q: string) =>
      parseSse((await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: q })).text).find((e) => e.event === 'done')!.data;

    await ask('What is the monthly price of the Gold plan?');
    llm.calls = [];
    const second = await ask('How many days do customers have to request a refund?');

    assert.ok(!llm.calls.some((c) => c.system.includes('STANDALONE_QUESTION')), 'a complete question must not be rewritten');
    const answerCall = llm.calls.find((c) => !c.system.includes('STANDALONE_QUESTION'))!;
    assert.equal(answerCall.messages.length, 1, 'earlier messages must not be sent to the answering step');
    assert.doesNotMatch(answerCall.messages[0]!.content, /<interpreted_question>/);
    assert.match(second.content, /14 days/);
  });

  it('still rewrites a real follow-up for search', async () => {
    llm.calls = [];
    const t = (await request(app).post('/api/auth/login').send({ email: 'turns@example.com', password: 'password123' })).body.token;
    const H = { authorization: `Bearer ${t}` };
    const conv = (await request(app).post('/api/conversations').set(H)).body.conversation.id;
    await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: 'What is the monthly price of the Gold plan?' });
    llm.calls = [];
    await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: 'And what about Silver?' });
    assert.ok(llm.calls.some((c) => c.system.includes('STANDALONE_QUESTION')), 'a follow-up is rewritten');
  });

  it('answers the clarified question when the user corrects themselves', async () => {
    const t = (await request(app).post('/api/auth/login').send({ email: 'turns@example.com', password: 'password123' })).body.token;
    const H = { authorization: `Bearer ${t}` };
    const conv = (await request(app).post('/api/conversations').set(H)).body.conversation.id;
    await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: 'What number is written in the policy?' });
    llm.calls = [];
    llm.rewriteTo = 'How many days do customers have to request a refund?';
    const done = parseSse(
      (await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: 'I meant the refund window' })).text,
    ).find((e) => e.event === 'done')!.data;
    llm.rewriteTo = null;
    const answerCall = llm.calls.find((c) => !c.system.includes('STANDALONE_QUESTION'))!;
    const prompt = answerCall.messages[0]!.content;
    assert.match(prompt, /<question>How many days do customers have to request a refund\?<\/question>/, 'the clarified question is the question');
    assert.match(prompt, /<user_wording>I meant the refund window<\/user_wording>/);
    assert.match(done.content, /14 days/);
  });

  it('does not warn about AI instructions when the model flags an ordinary sentence', async () => {
    const t = (await request(app).post('/api/auth/login').send({ email: 'turns@example.com', password: 'password123' })).body.token;
    const H = { authorization: `Bearer ${t}` };
    llm.reviewFlags = ['Customers may request a refund within 21 days of purchase.'];
    const up = await request(app)
      .post('/api/documents')
      .set(H)
      .field('asNewDocument', 'true')
      .attach('file', await makePdf({ refundDays: '21', goldPrice: '$299' }), 'Plain policy.pdf')
      .expect(202);
    await drain();
    llm.reviewFlags = null;
    const v = (await request(app).get(`/api/documents/${up.body.documentId}`).set(H)).body.document.versions[0];
    assert.equal(v.status, 'ready');
    assert.ok(!v.warnings.some((w: string) => /instructions aimed at an AI/.test(w)), JSON.stringify(v.warnings));
  });

  it('stops a model that loops forever and keeps the useful part', async () => {
    const t = (await request(app).post('/api/auth/login').send({ email: 'turns@example.com', password: 'password123' })).body.token;
    const H = { authorization: `Bearer ${t}` };
    const conv = (await request(app).post('/api/conversations').set(H)).body.conversation.id;
    llm.loopForever = true;
    const t0 = Date.now();
    const done = parseSse(
      (await request(app).post(`/api/conversations/${conv}/messages`).set(H).send({ content: 'Where is the Pune office?' })).text,
    ).find((e) => e.event === 'done')!.data;
    llm.loopForever = false;
    assert.ok(Date.now() - t0 < 5000, 'returns quickly instead of running until the token limit');
    assert.match(done.content, /Baner Road/);
    assert.ok((done.content.match(/ORD-1006/g) ?? []).length <= 1, done.content);
    assert.ok(done.warnings.some((w: string) => /repeating itself/.test(w)));
  });
});

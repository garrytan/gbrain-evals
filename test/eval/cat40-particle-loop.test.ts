/**
 * Cat 40's particle-1 branch (eval/runner/cat40/loop.ts particleLoop; plan GST-605 Phase 3, unit U8), keyless: the
 * scripted provider in cat40-loop-driver.ts answers every request, and no test reaches a network.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OMITTED_TOOL_RESULT, ProviderError, TRUNCATED_TOOL_SUFFIX, attemptReceipt, effectiveMaxOutputTokens, estimateCompatInputTokens, isContextOverflow, parseReportedInputTokens, priceUsage, provider, runAgent, runAgentText, trimCompatMessagesToBudget, type Arm, type ProviderAttempt } from '../../eval/runner/cat40/loop.ts';
import { PROSE_ANSWER_TOOL } from '../../eval/runner/systems/file-agent.ts';
import { drive, DRIVER_ARM, type DriverFault, type DriverRequest } from './cat40-loop-driver.ts';

const ROOT = join(import.meta.dir, '../..');
const FIXTURE = JSON.parse(readFileSync(join(ROOT, 'test/eval/fixtures/cat40-loop-bodies.json'), 'utf8')) as Record<string, DriverRequest[]>;
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'PARTICLE_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_OPENAI_BASE_URL'] as const;
let saved: Record<string, string | undefined> = {};
let delays: number[] = [];
const realSetTimeout = globalThis.setTimeout;
const realRandom = Math.random;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', PARTICLE_API_KEY: 'test-key', GEMINI_API_KEY: 'test-gemini-key' });
  delete process.env.PARTICLE_BASE_URL;
  delete process.env.GEMINI_OPENAI_BASE_URL;
  delays = [];
  // Record every backoff wait and run it at once; a fixed jitter makes the default backoff exact.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms ?? 0); fn(); return 0; }) as unknown as typeof setTimeout;
  Math.random = () => 0.5;
});
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  Math.random = realRandom;
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const bodies = (requests: DriverRequest[]) => requests.map(r => JSON.parse(r.body) as Record<string, any>);
const rateLimited = (headers?: Record<string, string>): DriverFault => ({ status: 429, headers });

describe('Anthropic and OpenAI loops are unchanged', () => {
  test('claude-opus-5-5 and gpt-6.1-sol request bodies are byte-identical to main\'s, with and without the file agent\'s effort', async () => {
    for (const [name, p, model, cfg] of [
      ['anthropic', 'anthropic', 'claude-opus-5-5', {}],
      ['openai', 'openai', 'gpt-6.1-sol', {}],
      ['anthropic-file-agent', 'anthropic', 'claude-opus-5-5', { effort: 'medium', submitTool: PROSE_ANSWER_TOOL, maxToolChars: null }],
      ['openai-file-agent', 'openai', 'gpt-6.1-sol', { effort: 'medium', submitTool: PROSE_ANSWER_TOOL, maxToolChars: null }],
    ] as const) {
      const { run, requests } = await drive(p, model, cfg);
      expect(run.stop).toBe('submitted');
      expect(requests).toEqual(FIXTURE[name]);
    }
  });

  test('their retry timing is the exponential backoff, and a Retry-After header does not change it', async () => {
    for (const [p, model] of [['anthropic', 'claude-opus-5-5'], ['openai', 'gpt-6.1-sol']] as const) {
      delays = [];
      const { run, attempts } = await drive(p, model, {}, { faults: [rateLimited({ 'retry-after': '30' }), { status: 503 }] });
      expect(run.stop).toBe('submitted');
      expect(delays).toEqual([2000 + 500, 4000 + 500]);
      expect(attempts.map(a => a.status)).toEqual(['error', 'error', 'ok', 'ok', 'ok']);
      expect(attempts.every(a => a.retry_after_ms === undefined)).toBe(true);
    }
  });

  test('a non-retryable status ends the run after one attempt, as before', async () => {
    const { run, attempts } = await drive('anthropic', 'claude-opus-5-5', {}, { faults: [{ status: 400, body: 'bad request' }] });
    expect(run.stop).toBe('error');
    expect(run.error).toContain('provider error 400');
    expect(attempts).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test('every attempt carries its turn and what the request sent', async () => {
    const { attempts } = await drive('openai', 'gpt-6.1-sol', { effort: 'medium' });
    expect(attempts.map(a => a.turn)).toEqual([1, 2, 3]);
    expect(attempts[0].request).toEqual({ effort_sent: 'medium', effort_effective: 'medium', output_limit_field: 'max_output_tokens', output_limit: 16_000, temperature_sent: null, seed_sent: null });
    const a = await drive('anthropic', 'claude-opus-5-5');
    expect(a.attempts[0].request).toMatchObject({ effort_sent: null, output_limit_field: 'max_tokens', output_limit: 8192 });
  });
});

describe('particleLoop', () => {
  test('provider() routes particle-1, and its usage is priced at the ledger\'s Particle rates', () => {
    expect(provider('particle-1')).toBe('particle');
    expect(priceUsage('particle-1', { input: 1_000_000, cache_read: 1_000_000, cache_write: 0, output: 1_000_000, requests: 1 })).toBeCloseTo(0.25 + 0.03 + 1.0, 10);
  });

  test('Chat Completions with tools, the nudge, tool results and one prompt cache key per conversation', async () => {
    process.env.PARTICLE_BASE_URL = 'http://127.0.0.1:9/slot-1/particle/v1';
    const { run, requests, attempts } = await drive('particle', 'particle-1');
    expect(run.stop).toBe('submitted');
    expect(run.final?.answer).toBe('42');
    expect(run.turns).toBe(3);
    expect(requests.map(r => r.url)).toEqual(Array(3).fill('http://127.0.0.1:9/slot-1/particle/v1/chat/completions'));
    expect(requests[0].headerNames).toEqual(['authorization', 'content-type']);
    const [b1, b2, b3] = bodies(requests);
    expect(Object.keys(b1)).toEqual(['model', 'messages', 'tools', 'tool_choice', 'reasoning_effort', 'max_completion_tokens', 'prompt_cache_key']);
    expect(b1).toMatchObject({ model: 'particle-1', tool_choice: 'auto', reasoning_effort: 'high', max_completion_tokens: 16_000 });
    expect(b1.temperature).toBeUndefined();
    expect(b1.seed).toBeUndefined();
    expect(b1.messages).toEqual([{ role: 'system', content: 'You answer from the knowledge base.' }, { role: 'user', content: 'What is a?' }]);
    expect(b1.tools.map((t: any) => t.function.name)).toEqual(['lookup', 'submit_answer']);
    expect(b1.tools[0]).toEqual({ type: 'function', function: { name: 'lookup', description: 'Look up a key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } } });
    const key = createHash('sha256').update('cat40\u0000particle-1\u0000You answer from the knowledge base.\u0000What is a?').digest('hex').slice(0, 32);
    expect([b1, b2, b3].map(b => b.prompt_cache_key)).toEqual([key, key, key]);
    expect(b2.messages.slice(2)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"key":"a"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'value of a' },
    ]);
    expect(b3.messages.slice(4)).toEqual([{ role: 'assistant', content: 'The value is known.' }, { role: 'user', content: 'Please call submit_answer now with your final answer.' }]);
    expect(JSON.stringify(b3)).not.toContain('reasoning_content');
    expect(run.usage).toEqual({ input: 3 * 200 + 6, output: 900, cache_read: 2400, cache_write: 0, requests: 3 });
    expect(run.usd).toBeCloseTo(priceUsage('particle-1', run.usage), 12);
    expect(run.unparseable_tool_turns).toBeUndefined();
    expect(attempts.map(a => a.turn)).toEqual([1, 2, 3]);
    expect(attempts[0].request).toEqual({ effort_sent: 'high', effort_effective: 'high', output_limit_field: 'max_completion_tokens', output_limit: 16_000, temperature_sent: null, seed_sent: null });
  });

  test('a passed effort and output limit are sent, and the effective level is recorded', async () => {
    const { requests, attempts } = await drive('particle', 'particle-1', { effort: 'medium', maxOutputTokens: 20_000 });
    expect(bodies(requests)[0]).toMatchObject({ reasoning_effort: 'medium', max_completion_tokens: 20_000 });
    expect(attempts[0].request).toMatchObject({ effort_sent: 'medium', effort_effective: 'high', output_limit: 20_000 });
  });

  test('a fake 429, 429, 200 gives three onAttempt calls; Retry-After is waited, capped at 120 s, and recorded', async () => {
    const { run, attempts } = await drive('particle', 'particle-1', {}, { faults: [rateLimited({ 'retry-after': '30' }), rateLimited({ 'retry-after': '600' })] });
    expect(run.stop).toBe('submitted');
    const turn1 = attempts.filter(a => a.turn === 1);
    expect(turn1.map(a => a.status)).toEqual(['error', 'error', 'ok']);
    expect(turn1.map(a => a.retry_after_ms)).toEqual([30_000, 120_000, undefined]);
    expect(delays).toEqual([30_000, 120_000]);
  });

  test('a Retry-After shorter than the backoff, or 0, waits the backoff', async () => {
    const { attempts } = await drive('particle', 'particle-1', {}, { faults: [rateLimited({ 'retry-after': '0' }), rateLimited({ 'retry-after': '1' }), rateLimited({ 'retry-after': '0' })] });
    expect(attempts.filter(a => a.turn === 1).map(a => a.retry_after_ms)).toEqual([0, 1000, 0, undefined]);
    expect(delays).toEqual([2500, 4500, 8500]);
  });

  test('six failed attempts end the turn without a wait after the last one', async () => {
    const attempts: ProviderAttempt[] = [];
    const { run } = await drive('particle', 'particle-1', { onAttempt: a => attempts.push(a) }, { faults: Array.from({ length: 6 }, () => rateLimited({ 'retry-after': '1' })) });
    expect(run.stop).toBe('error');
    expect(attempts).toHaveLength(6);
    expect(delays).toEqual([2500, 4500, 8500, 16_500, 32_500]);
  });

  test('without a Retry-After header the backoff is the other branches\'', async () => {
    await drive('particle', 'particle-1', {}, { faults: [{ status: 503 }] });
    expect(delays).toEqual([2500]);
  });

  test('a credit 402 records its attempt, then stops the run with the budget stop', async () => {
    const attempts: ProviderAttempt[] = [];
    const err = await drive('particle', 'particle-1', { onAttempt: a => attempts.push(a) }, { faults: [{ status: 402, body: '{"error":{"message":"Insufficient credits"}}' }] }).then(() => null, e => e);
    expect(err?.name).toBe('BudgetExceededError');
    expect(err?.message).toStartWith('budget: Particle credit exhausted');
    expect(err?.status).toBe(402);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: 'error', response: null, turn: 1, retry_after_ms: null });
    expect(delays).toEqual([]);
  });

  test('a metering proxy\'s 402 stays a budget stop, not credit exhaustion', async () => {
    const err = await drive('particle', 'particle-1', {}, { faults: [{ status: 402, body: '{"error":"metering proxy: lease exhausted"}' }] }).then(() => null, e => e);
    expect(err?.name).toBe('BudgetExceededError');
    expect(err?.message).toStartWith('budget: the metering proxy refused');
  });

  test('a context-length 400 is a context overflow on Hard runs', async () => {
    const { run } = await drive('particle', 'particle-1', { classifyStops: true }, { faults: [{ status: 400, body: '{"error":{"message":"This model\'s maximum context length is 1048576 tokens"}}' }] });
    expect(run.stop).toBe('context_overflow');
  });

  // Value: protects=a particle turn answered 2xx without a message is billed once (issue #280); fails_when=postJson retries the 2xx as a server error, up to 6 sends a turn, or the run lacks timed_out so a caller asks the question again; why_new=postJson throws a compat 2xx without a message at once with its 2xx status, which compatMayHaveBilled reads; seam=none; no_claim=whether Particle bills an answer without a message
  test('a 2xx without choices[0].message is sent once, its usage kept on the error attempt, and ends the run with timed_out, on Hard runs too (#280)', async () => {
    const empty = { id: 'x', model: 'particle-ai/particle-1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    const { run, attempts, requests } = await drive('particle', 'particle-1', {}, { faults: [{ status: 200, body: JSON.stringify(empty) }] });
    expect([run.stop, run.timed_out, requests.length]).toEqual(['error', true, 1]);
    expect(run.usage).toEqual({ input: 10, output: 5, cache_read: 0, cache_write: 0, requests: 1 });
    expect(attempts).toEqual([expect.objectContaining({ status: 'error', response: empty, turn: 1 })]);
    expect(attempts[0].error).toContain('provider error 200: particle answered 200 without choices[0].message');
    const hard = await drive('particle', 'particle-1', { classifyStops: true }, { faults: [{ status: 200, body: JSON.stringify(empty) }] });
    expect([hard.run.stop, hard.run.timed_out, hard.requests.length]).toEqual(['error', true, 1]);
    expect(delays).toEqual([]);
  });

  // Value: protects=a particle turn answered 2xx with a body that is not JSON is sent once (issue #280); fails_when=postJson retries it as a server error; why_new=any compat 2xx without a message ends the turn; seam=none; no_claim=which gateways answer 200 with HTML
  test('a 2xx whose body is not JSON is recorded and never sent again (#280)', async () => {
    const { run, attempts, requests } = await drive('particle', 'particle-1', {}, { faults: [{ status: 200, body: '<html>bad gateway</html>' }] });
    expect([run.stop, run.timed_out, requests.length]).toEqual(['error', true, 1]);
    expect(attempts).toEqual([expect.objectContaining({ status: 'error', response: null, turn: 1, retry_after_ms: null })]);
    expect(attempts[0].error).toContain('with a body that is not JSON: <html>bad gateway</html>');
    expect(delays).toEqual([]);
  });

  test('a network failure or a body that is not JSON leaves an attempt on the other branches too, and still ends the run at once', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const html = (async () => new Response('<html>bad gateway</html>', { status: 200 })) as unknown as typeof fetch;
    for (const [p, model] of [['anthropic', 'claude-opus-5-5'], ['openai', 'gpt-6.1-sol']] as const) {
      for (const [fetchImpl, error] of [[down, 'network: fetch failed'], [html, '200 with a body that is not JSON: <html>bad gateway</html>']] as const) {
        const attempts: ProviderAttempt[] = [];
        const { run } = await drive(p, model, { fetchImpl, onAttempt: a => attempts.push(a) });
        expect(run.stop).toBe('error');
        expect(attempts).toEqual([expect.objectContaining({ status: 'error', response: null, error, turn: 1 })]);
      }
    }
    expect(delays).toEqual([]);
  });

  test('a JSON null body: the other branches record it and fail at once as before, and Particle records it and never sends it again (#280)', async () => {
    const nullBody = (async () => new Response('null', { status: 200 })) as unknown as typeof fetch;
    for (const [p, model] of [['anthropic', 'claude-opus-5-5'], ['openai', 'gpt-6.1-sol']] as const) {
      const attempts: ProviderAttempt[] = [];
      const { run } = await drive(p, model, { fetchImpl: nullBody, onAttempt: a => attempts.push(a) });
      expect(run.stop).toBe('error');
      expect(attempts).toEqual([expect.objectContaining({ status: 'ok', response: null, turn: 1 })]);
    }
    expect(delays).toEqual([]);
    const { run, attempts, requests } = await drive('particle', 'particle-1', {}, { faults: [{ status: 200, body: 'null' }] });
    expect([run.stop, run.timed_out, requests.length]).toEqual(['error', true, 1]);
    expect(attempts[0].error).toContain('answered 200 without choices[0].message: null');
    expect(delays).toEqual([]);
  });

  test('a body that fails to read is recorded as an attempt and ends the run as an error', async () => {
    const attempts: ProviderAttempt[] = [];
    const broken = new ReadableStream({ start(c) { c.error(new Error('socket reset')); } });
    const fetchImpl = (async () => new Response(broken, { status: 200 })) as unknown as typeof fetch;
    const { run } = await drive('particle', 'particle-1', { fetchImpl, onAttempt: a => attempts.push(a) });
    expect(run.stop).toBe('error');
    expect(attempts).toEqual([expect.objectContaining({ status: 'error', response: null, error: 'network: reading the 200 body failed: socket reset', retry_after_ms: null, turn: 1 })]);
  });

  test('a network failure is recorded as an attempt and ends the run as an error', async () => {
    const attempts: ProviderAttempt[] = [];
    const fetchImpl = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    const { run } = await drive('particle', 'particle-1', { fetchImpl, onAttempt: a => attempts.push(a) });
    expect(run.stop).toBe('error');
    expect(attempts).toEqual([expect.objectContaining({ status: 'error', response: null, error: 'network: fetch failed', retry_after_ms: null, turn: 1 })]);
  });

  test('a tool call whose arguments do not parse runs with {} and its turn is counted', async () => {
    const { run, requests } = await drive('particle', 'particle-1', {}, { badArgs: true });
    expect(run.stop).toBe('submitted');
    expect(run.unparseable_tool_turns).toBe(1);
    expect(bodies(requests)[1].messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'value of undefined' });
  });

  test('a missing key or an unlisted host refuses before any request', async () => {
    delete process.env.PARTICLE_API_KEY;
    const missing = await drive('particle', 'particle-1');
    expect(missing.run.stop).toBe('error');
    expect(missing.run.error).toContain('PARTICLE_API_KEY is not set');
    expect(missing.requests).toHaveLength(0);
    process.env.PARTICLE_API_KEY = 'test-key';
    process.env.PARTICLE_BASE_URL = 'https://particle.example.com/v1';
    const err = await drive('particle', 'particle-1').then(() => null, e => e);
    expect(err?.name).toBe('BudgetExceededError');
    expect(err?.message).toContain('cannot price particle.example.com');
  });

  test('runAgentText refuses particle-1: it never judges', async () => {
    await expect(runAgentText('particle-1', 's', 'u')).rejects.toThrow('never judges');
  });
});

describe('attemptReceipt', () => {
  test('one usage receipt per attempt for every provider, with Particle\'s request and response metadata', async () => {
    const ids = { lane: 'test', role: 'reader' as const, question_id: 'q', replicate: 0, attempt: 0 };
    const particle = await drive('particle', 'particle-1', {}, { faults: [rateLimited({ 'retry-after': '1' })] });
    const [fail, ok] = particle.attempts.map((a, i) => attemptReceipt('particle-1', a, { ...ids, attempt: i }));
    expect(fail).toMatchObject({ schema: 'usage-receipt/v1', model: 'particle:particle-1', status: 'error', response_model: null, usage: null, usage_raw: null, turn: 1, retry_after_ms: 1000 });
    expect(fail.request).toMatchObject({ effort_sent: 'high', output_limit: 16_000 });
    expect(fail.response_meta).toEqual({ metadata: null, weight_version: null, service_tier: null, system_fingerprint: null, non_default_tier: null, truncated: null });
    expect(ok).toMatchObject({ status: 'ok', response_model: 'particle-ai/particle-1', finish: 'tool_use', finish_raw: 'tool_calls', answer: '[tool_use lookup] {"key":"a"}', turn: 1 });
    expect(ok.usage).toEqual({ convention: 'openai-chat', input_total: 1001, input_uncached: 201, cache_read: 800, cache_write: 0, output_total: 300, reasoning: 250 });
    expect(ok.response_meta).toMatchObject({ weight_version: 'default', service_tier: 'default', system_fingerprint: 'fp_driver', non_default_tier: false, truncated: false });
    const anthropic = (await drive('anthropic', 'claude-opus-5-5')).attempts.map(a => attemptReceipt('claude-opus-5-5', a, ids));
    expect(anthropic[0]).toMatchObject({ model: 'anthropic:claude-opus-5-5', response_model: 'claude-opus-5-5', finish: 'tool_use', answer: '[tool_use lookup] {"key":"a"}', retry_after_ms: null });
    expect(anthropic[0].usage).toMatchObject({ convention: 'anthropic', input_total: 171, cache_read: 50, cache_write: 20 });
    expect(anthropic[0].response_meta).toBeUndefined();
    const openai = (await drive('openai', 'gpt-6.1-sol')).attempts.map(a => attemptReceipt('gpt-6.1-sol', a, ids));
    expect(openai[1]).toMatchObject({ model: 'openai:gpt-6.1-sol', finish_raw: 'completed', answer: 'The value is known.' });
    expect(openai[1].usage).toMatchObject({ convention: 'openai-responses', input_total: 102, cache_read: 40 });
  });
});

describe('geminiLoop (gemini-4-neon against a local keyless mock server)', () => {
  test('provider() routes gemini-4-neon, prices at $3/$15/$0.15, completes a multi-turn tool call echoing extra_content and omitting prompt_cache_key, and runAgentText refuses it', async () => {
    expect(provider('gemini-4-neon')).toBe('gemini');
    expect(priceUsage('gemini-4-neon', { input: 1_000_000, cache_read: 1_000_000, cache_write: 0, output: 1_000_000, requests: 1 })).toBeCloseTo(3 + 0.15 + 15, 10);
    await expect(runAgentText('gemini-4-neon', 's', 'u')).rejects.toThrow('not a Cat 40 claims judge');

    const seen: Array<{ path: string; auth: string | null; body: Record<string, any> }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.json() as Record<string, any>;
        seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body });
        const turn = seen.length;
        if (turn === 1) {
          return Response.json({
            id: 'gem-1',
            model: 'gemini-4-neon',
            choices: [{
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_gem_1',
                  type: 'function',
                  function: { name: 'lookup', arguments: '{"key":"a"}' },
                  extra_content: { google: { thought_signature: 'sig_turn_1' } },
                }],
              },
            }],
            usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 200 } },
          });
        }
        return Response.json({
          id: 'gem-2',
          model: 'gemini-4-neon',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call_gem_2',
                type: 'function',
                function: { name: 'submit_answer', arguments: '{"answer":"42","sources":["a"],"notes":""}' },
              }],
            },
          }],
          usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1480, prompt_tokens_details: { cached_tokens: 400 } },
        });
      },
    });
    try {
      process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1beta/openai`;
      const attempts: ProviderAttempt[] = [];
      const run = await runAgent({
        model: 'gemini-4-neon',
        system: 'You answer from the knowledge base.',
        user: 'What is a?',
        arm: DRIVER_ARM,
        effort: 'medium',
        onAttempt: a => attempts.push(a),
      });
      expect(run.stop).toBe('submitted');
      expect(run.final?.answer).toBe('42');
      expect(run.turns).toBe(2);
      expect(seen.map(s => [s.path, s.auth])).toEqual([
        ['/v1beta/openai/chat/completions', 'Bearer test-gemini-key'],
        ['/v1beta/openai/chat/completions', 'Bearer test-gemini-key'],
      ]);
      for (const s of seen) {
        expect(s.body.prompt_cache_key).toBeUndefined();
        expect(s.body.reasoning_effort).toBe('medium');
        expect(s.body.max_completion_tokens).toBe(32_768);
      }
      expect(seen[1]!.body.messages[2].tool_calls[0].extra_content).toEqual({ google: { thought_signature: 'sig_turn_1' } });
      expect(run.usage).toEqual({ input: 800 + 800, output: 500 + 280, cache_read: 200 + 400, cache_write: 0, requests: 2 });
      expect(run.usd).toBeCloseTo(priceUsage('gemini-4-neon', run.usage), 12);
      const rec = attemptReceipt('gemini-4-neon', attempts[0]!, { lane: 'test', role: 'reader', question_id: 'q1', replicate: 0, attempt: 0 });
      expect(rec).toMatchObject({ model: 'gemini:gemini-4-neon', response_model: 'gemini-4-neon', status: 'ok', finish: 'tool_use', finish_raw: 'tool_calls', turn: 1 });
      expect(rec.request).toMatchObject({ effort_sent: 'medium', effort_effective: 'medium', output_limit: 32_768 });
      expect(rec.response_meta).toMatchObject({ truncated: false });
    } finally {
      server.stop(true);
    }
  });

  test('refuses judge-only Gemini models before making any request and accounts billed non-2xx JSON usage once', async () => {
    let calls = 0;
    const neverCalled = (async () => { calls++; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    for (const judgeOnly of ['gemini-4-argon', 'gemini-3.8-flash']) {
      const refused = await runAgent({ model: judgeOnly, system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: neverCalled });
      expect(refused.stop).toBe('error');
      expect(refused.turns).toBe(0);
      expect(refused.usage.requests).toBe(0);
      expect(refused.error).toContain('not registered as a gemini agent model in COMPAT_PROVIDERS');
    }
    expect(calls).toBe(0);

    let hit = 0;
    const flaky = (async () => {
      hit++;
      if (hit === 1) {
        return new Response(JSON.stringify({
          error: { message: 'overloaded after thinking' },
          usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1420, prompt_tokens_details: { cached_tokens: 200 } },
        }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
      }
      return Response.json({
        id: 'gem-retry-ok',
        model: 'gemini-4-neon',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"ok","sources":["a"],"notes":""}' } }] } }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1250, prompt_tokens_details: { cached_tokens: 200 } },
      });
    }) as unknown as typeof fetch;
    const attempts: ProviderAttempt[] = [];
    const run = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: flaky, onAttempt: a => attempts.push(a) });
    expect([run.stop, run.timed_out, hit]).toEqual(['error', true, 1]);
    expect(run.usage).toEqual({ input: 800, output: 420, cache_read: 200, cache_write: 0, requests: 1 });
    expect(run.usd).toBeCloseTo(priceUsage('gemini-4-neon', run.usage), 12);
    expect(attempts).toHaveLength(1);
    const errRec = attemptReceipt('gemini-4-neon', attempts[0]!, { lane: 'test', role: 'reader', question_id: 'q-err', replicate: 0, attempt: 0 });
    expect(errRec.status).toBe('error');
    expect(errRec.usage).toEqual({ convention: 'openai-chat', input_total: 1000, input_uncached: 800, cache_read: 200, cache_write: 0, output_total: 420, reasoning: 400 });

    hit = 0;
    const hardBilled = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: flaky, classifyStops: true });
    expect([hardBilled.stop, hardBilled.timed_out, hit]).toEqual(['harness_error', true, 1]);

    let unbilled504Hits = 0;
    const unbilled504 = (async () => {
      unbilled504Hits++;
      return new Response(JSON.stringify({ error: { message: 'gateway timeout' } }), { status: 504, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const hard504 = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: unbilled504, classifyStops: true });
    expect([hard504.stop, hard504.timed_out, unbilled504Hits]).toEqual(['harness_error', true, 1]);

    let unbilledHits = 0;
    const unbilled503 = (async () => {
      unbilledHits++;
      return new Response(JSON.stringify({ error: { message: 'temporarily unavailable' } }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
    }) as unknown as typeof fetch;
    const hardUnbilled = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: unbilled503, classifyStops: true });
    expect([hardUnbilled.stop, hardUnbilled.timed_out, unbilledHits]).toEqual(['harness_error', undefined, 6]);

    let oaHits = 0;
    const oaFlaky = (async () => {
      oaHits++;
      if (oaHits === 1) {
        return new Response(JSON.stringify({
          error: { message: 'overloaded after work' },
          usage: { input_tokens: 500, output_tokens: 40, input_tokens_details: { cached_tokens: 100 } },
        }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return Response.json({
        id: 'resp_ok',
        model: 'gpt-6.2-sol',
        status: 'completed',
        output: [{ type: 'function_call', call_id: 'c1', name: 'submit_answer', arguments: '{"answer":"ok","sources":["a"],"notes":""}' }],
        usage: { input_tokens: 600, output_tokens: 50, input_tokens_details: { cached_tokens: 100 } },
      });
    }) as unknown as typeof fetch;
    const oaAttempts: ProviderAttempt[] = [];
    const oaRun = await runAgent({ model: 'gpt-6.2-sol', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: oaFlaky, onAttempt: a => oaAttempts.push(a) });
    expect(oaRun.stop).toBe('submitted');
    expect(oaHits).toBe(2);
    expect(oaAttempts).toHaveLength(2);
    expect(oaRun.usage).toEqual({ input: 400 + 500, output: 40 + 50, cache_read: 100 + 100, cache_write: 0, requests: 2 });
    expect(oaRun.usd).toBeCloseTo(priceUsage('gpt-6.2-sol', oaRun.usage), 12);
  });

  test('gemini-4-neon completes with compatKeyInjected after GEMINI_API_KEY is stripped, and fails closed without compatKeyInjected', async () => {
    const { keyedFetch } = await import('../../eval/runner/refresh-barrier/agent.ts');
    const savedKey = process.env.GEMINI_API_KEY;
    const savedBase = process.env.GEMINI_OPENAI_BASE_URL;
    const seenAuth: Array<string | null> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        seenAuth.push(req.headers.get('authorization'));
        return Response.json({
          id: 'gem-keyed-1',
          model: 'gemini-4-neon',
          choices: [{
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"done","sources":["a"],"notes":""}' } }],
            },
          }],
          usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
        });
      },
    });
    try {
      delete process.env.GEMINI_API_KEY;
      process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1beta/openai`;
      const missing = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: keyedFetch('gemini', 'dummy-injected-key') });
      expect(missing.stop).toBe('error');
      expect(missing.error).toMatch(/GEMINI_API_KEY is not set/);
      const untagged = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: globalThis.fetch, compatKeyInjected: true });
      expect(untagged.stop).toBe('error');
      expect(untagged.error).toMatch(/compatKeyInjected requires keyedFetch\('gemini'/);
      const wrongProv = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: keyedFetch('openai', 'sk-openai-secret'), compatKeyInjected: true });
      expect(wrongProv.stop).toBe('error');
      expect(wrongProv.error).toMatch(/compatKeyInjected requires keyedFetch\('gemini'/);
      expect(seenAuth).toEqual([]);
      const ok = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: keyedFetch('gemini', 'dummy-injected-key'), compatKeyInjected: true });
      expect(ok.stop).toBe('submitted');
      expect(seenAuth).toEqual(['Bearer dummy-injected-key']);
    } finally {
      server.stop(true);
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
      if (savedBase === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = savedBase;
    }
  });

  test('effectiveMaxOutputTokens, isContextOverflow, and parseReportedInputTokens reflect gemini-4-neon 32,768 floor and anchored input-token 400 wordings', () => {
    expect(effectiveMaxOutputTokens('gemini-4-neon')).toBe(32_768);
    expect(effectiveMaxOutputTokens('gemini-4-neon', 8192)).toBe(32_768);
    expect(effectiveMaxOutputTokens('particle-1')).toBe(16_000);
    expect(effectiveMaxOutputTokens('claude-opus-5-5')).toBe(8192);
    const gemCompat400 = new ProviderError(400, JSON.stringify([{ error: { code: 400, message: 'The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1109137.', status: 'INVALID_ARGUMENT' } }]));
    const gemNative400 = new ProviderError(400, JSON.stringify({ error: { code: 400, message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048576).', status: 'INVALID_ARGUMENT' } }));
    const outputLimit400 = new ProviderError(400, JSON.stringify({ error: { message: 'max_completion_tokens exceeds the maximum number of tokens allowed (65536).' } }));
    expect(isContextOverflow(gemCompat400)).toBe(true);
    expect(isContextOverflow(gemNative400)).toBe(true);
    expect(isContextOverflow(outputLimit400)).toBe(false);
    expect(isContextOverflow(new ProviderError(400, 'invalid schema'))).toBe(false);
    expect(parseReportedInputTokens(gemCompat400.body)).toBe(1_109_137);
    expect(parseReportedInputTokens(gemNative400.body)).toBe(1_196_265);
  });

  test('trimCompatMessagesToBudget leaves in-budget transcripts untouched, omits older tool outputs preserving extra_content and tool_call_id, and truncates oversized latest outputs safely', () => {
    const tools = [{ type: 'function' as const, function: { name: 'get', description: 'get doc', parameters: { type: 'object' } } }];
    const sig = { google: { thought_signature: 'sig_keep_me' } };
    const small = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'get', arguments: '{}' }, extra_content: sig }] },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'short result' },
    ];
    const noOp = trimCompatMessagesToBudget(small, tools, 10_000);
    expect(noOp.trimmed).toBe(false);
    expect(small[3]!.content).toBe('short result');

    const msgs = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'get', arguments: '{"id":1}' }, extra_content: sig }] },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'A'.repeat(4500) },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c2', type: 'function' as const, function: { name: 'get', arguments: '{"id":2}' }, extra_content: sig }] },
      { role: 'tool' as const, tool_call_id: 'c2', content: 'B'.repeat(4500) },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c3', type: 'function' as const, function: { name: 'get', arguments: '{"id":3}' }, extra_content: sig }] },
      { role: 'tool' as const, tool_call_id: 'c3', content: 'C'.repeat(600) },
    ];
    const res = trimCompatMessagesToBudget(msgs, tools, 2500);
    expect(res.trimmed).toBe(true);
    expect(res.omittedTools).toBeGreaterThanOrEqual(1);
    expect(res.estimatedTokens).toBeLessThanOrEqual(res.safeLimit);
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: OMITTED_TOOL_RESULT });
    expect(msgs[7]!.content).toBe('C'.repeat(600));
    expect(msgs[2]!.tool_calls![0]!.extra_content).toEqual(sig);
    expect(msgs[6]!.tool_calls![0]!.extra_content).toEqual(sig);

    const hugeLatest = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'q' },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'get', arguments: '{}' }, extra_content: sig }] },
      { role: 'tool' as const, tool_call_id: 'c1', content: '😀'.repeat(3000) },
    ];
    const trunc = trimCompatMessagesToBudget(hugeLatest, tools, 2000);
    expect(trunc.trimmed).toBe(true);
    expect(trunc.truncatedTools).toBe(1);
    expect(trunc.estimatedTokens).toBeLessThanOrEqual(trunc.safeLimit);
    expect(hugeLatest[3]!.content!.endsWith(TRUNCATED_TOOL_SUFFIX)).toBe(true);
    expect(estimateCompatInputTokens(hugeLatest, tools)).toBeLessThanOrEqual(trunc.safeLimit);
    const prefix = hugeLatest[3]!.content!.slice(0, -TRUNCATED_TOOL_SUFFIX.length);
    expect(Buffer.from(prefix, 'utf8').toString('utf8')).toBe(prefix);
  });

  test('compatLoop trims before crossing context_tokens, recovers once from a 400 Gemini overflow, and stops without retrying untrimmable turn-1 overflows', async () => {
    const bigArm: Arm = {
      name: 'big-docs',
      systemHint: () => 'Use get_doc.',
      tools: () => [{ name: 'get_doc', description: 'Return a large document', input_schema: { type: 'object', properties: { n: { type: 'number' } } } }],
      call: async (_name, args) => `doc-${String(args.n)}:${'X'.repeat(6000)}`,
      writeTools: () => [],
    };
    const sig = { google: { thought_signature: 'sig_ctx' } };
    const sentBodies: Array<Record<string, any>> = [];
    let step = 0;
    const preTrimFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sentBodies.push(body);
      step++;
      if (step <= 2) {
        return Response.json({
          id: `gem-pre-${step}`, model: 'gemini-4-neon',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `tc_${step}`, type: 'function', function: { name: 'get_doc', arguments: JSON.stringify({ n: step }) }, extra_content: sig }] } }],
          usage: { prompt_tokens: step === 1 ? 100 : 2100, completion_tokens: 20, total_tokens: step === 1 ? 140 : 2140 },
        });
      }
      return Response.json({
        id: 'gem-pre-final', model: 'gemini-4-neon',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_sub', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"ok","sources":["doc-2"],"notes":""}' } }] } }],
        usage: { prompt_tokens: 1800, completion_tokens: 30, total_tokens: 1850 },
      });
    }) as unknown as typeof fetch;
    // Default (compactContext omitted/false) preserves whole tool outputs for cross-family AGENT_ARM_PARITY.
    let parityHits = 0;
    const parityBodies: Array<Record<string, any>> = [];
    const parityFetch = (async (_url: string, init: RequestInit) => {
      parityBodies.push(JSON.parse(String(init.body)));
      parityHits++;
      if (parityHits === 1) {
        return Response.json({
          id: 'gem-p1', model: 'gemini-4-neon',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'pc_1', type: 'function', function: { name: 'get_doc', arguments: '{"n":1}' }, extra_content: sig }] } }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 240 },
        });
      }
      return new Response(JSON.stringify([{ error: { code: 400, message: 'The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1109137.', status: 'INVALID_ARGUMENT' } }]), { status: 400, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const parityRun = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'q', arm: bigArm, fetchImpl: parityFetch, classifyStops: true, compatContextTokens: 1500 });
    expect([parityRun.stop, parityHits]).toEqual(['context_overflow', 2]);
    expect(parityBodies[1]!.messages[3]!.content).toBe(`doc-1:${'X'.repeat(6000)}`);

    // Opt-in compactContext: pre-send trimming omits older already-delivered tool output while keeping its run.tools record intact.
    const preTrimRun = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'q', arm: bigArm, fetchImpl: preTrimFetch, classifyStops: true, compactContext: true, compatContextTokens: 3500 });
    expect(preTrimRun.stop).toBe('submitted');
    expect(preTrimRun.final?.answer).toBe('ok');
    expect(sentBodies).toHaveLength(3);
    const finalMsgs = sentBodies[2]!.messages as Array<Record<string, any>>;
    expect(finalMsgs[3]).toEqual({ role: 'tool', tool_call_id: 'tc_1', content: OMITTED_TOOL_RESULT });
    expect(finalMsgs[2]!.tool_calls[0].extra_content).toEqual(sig);
    expect(preTrimRun.tools[0]!.truncated).toBe(false);
    expect(preTrimRun.tools[0]!.result).toBe(`doc-1:${'X'.repeat(6000)}`);

    // Reactive 400 recovery: provider rejects turn 2 with Gemini's exact 1M wording even though estimate was under limit;
    // because doc-1 had not yet been accepted by the model, run.tools[0] updates to match the shortened first-delivered payload.
    let reactiveHits = 0;
    const reactiveBodies: Array<Record<string, any>> = [];
    const reactiveFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      reactiveBodies.push(body);
      reactiveHits++;
      if (reactiveHits === 1) {
        return Response.json({
          id: 'gem-r1', model: 'gemini-4-neon',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc_1', type: 'function', function: { name: 'get_doc', arguments: '{"n":1}' }, extra_content: sig }] } }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 240 },
        });
      }
      if (reactiveHits === 2) {
        return new Response(JSON.stringify([{ error: { code: 400, message: 'The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1109137.', status: 'INVALID_ARGUMENT' } }]), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return Response.json({
        id: 'gem-r3', model: 'gemini-4-neon',
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'rc_2', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"recovered","sources":["doc-1"],"notes":""}' } }] } }],
        usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 540 },
      });
    }) as unknown as typeof fetch;
    const reactiveRun = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'q', arm: bigArm, fetchImpl: reactiveFetch, classifyStops: true, compactContext: true });
    expect(reactiveRun.stop).toBe('submitted');
    expect(reactiveRun.final?.answer).toBe('recovered');
    expect(reactiveHits).toBe(3);
    expect(reactiveBodies[2]!.messages[3]!.content).not.toBe(reactiveBodies[1]!.messages[3]!.content);
    expect(reactiveBodies[2]!.messages[2]!.tool_calls[0].extra_content).toEqual(sig);
    expect(reactiveRun.tools[0]!.truncated).toBe(true);
    expect(reactiveRun.tools[0]!.result).toBe(reactiveBodies[2]!.messages[3]!.content);

    // Untrimmable turn-1 overflow stops once as context_overflow without retrying.
    let turn1Hits = 0;
    const turn1OverflowFetch = (async () => {
      turn1Hits++;
      return new Response(JSON.stringify([{ error: { code: 400, message: 'The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1109137.', status: 'INVALID_ARGUMENT' } }]), { status: 400, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const turn1Run = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'q', arm: DRIVER_ARM, fetchImpl: turn1OverflowFetch, classifyStops: true, compactContext: true });
    expect([turn1Run.stop, turn1Hits, turn1Run.timed_out]).toEqual(['context_overflow', 1, undefined]);
  });

  test('client TimeoutError and AbortError preserve stop error, timed_out true, and single-send invariant so Hard retries never replay a possibly-billed call', async () => {
    for (const err of [new DOMException('The operation timed out.', 'TimeoutError'), new DOMException('Aborted', 'AbortError')]) {
      let hits = 0;
      const timeoutFetch = (async () => { hits++; throw err; }) as unknown as typeof fetch;
      const hard = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: timeoutFetch, classifyStops: true });
      expect([hard.stop, hard.timed_out, hits]).toEqual(['error', true, 1]);
      hits = 0;
      const v1 = await runAgent({ model: 'gemini-4-neon', system: 's', user: 'u', arm: DRIVER_ARM, fetchImpl: timeoutFetch, classifyStops: false });
      expect([v1.stop, v1.timed_out, hits]).toEqual(['error', true, 1]);
    }
  });
});

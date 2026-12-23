/**
 * The gpt-4o suspension at call time (eval/runner/suspended-models.ts): the shared chat client and the ledger's request
 * pricing refuse a gpt-4o call, and a gpt-5.4-mini one, bound for a provider's real host, with no exception; a paid call
 * on a model that is only out of date is sent with one warning; the metering proxy refuses the harness's own gpt-4o calls;
 * the memory-qa runners have no gpt-4o fallback; and the messy-company generator prices
 * gemini-4-argon as the ledger does. Keyless: refused calls stop before fetch, and the allowed path hits a stub.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetExceededError, BudgetRun, CHAT_PRICE_OVERRIDES, closeLedgers, initLedger, installPaidRequestGuard, priceRequest } from '../../eval/runner/budget-ledger.ts';
import { ChatClient } from '../../eval/runner/memory-qa/qa-v2.ts';
import { parseRunArgs } from '../../eval/runner/memory-qa/run.ts';
import { parseRunArgs as parseSystemsArgs } from '../../eval/runner/memory-qa/run-systems.ts';
import { suspendedCallProblem, warnIfSuperseded } from '../../eval/runner/suspended-models.ts';
import { NEWEST_ID } from '../../eval/runner/frontier-models.ts';
import { MeteringProxy } from '../../eval/runner/metering-proxy.ts';
import { PRICES as MESSY_PRICES } from '../../eval/generators/messy-company/llm.ts';

const tmp = mkdtempSync(join(tmpdir(), 'suspended-model-calls-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
const realFetch = globalThis.fetch;
const ledger = (name: string) => { const path = join(tmp, name); initLedger({ ledgerPath: path }); return path; };
const body = (model: string) => ({ model, messages: [{ role: 'user', content: 'Q?' }], max_tokens: 16 });

describe('suspended models at call time', () => {
  test('gpt-4o in any snapshot or prefix, and gpt-5.4-mini, are refused; current models pass', () => {
    for (const m of ['gpt-4o', 'openai:gpt-4o-2024-08-06', 'gpt-4o-mini', 'openrouter:openai/gpt-4o', 'gpt-5.4-mini', 'openai:gpt-5.4-mini']) expect(suspendedCallProblem(m)).toBeTruthy();
    for (const m of ['gpt-6.2-sol', 'openai:gpt-4.1-mini', 'anthropic:claude-opus-5-5', 'particle:particle-1']) expect(suspendedCallProblem(m)).toBeNull();
  });

  test('a model that is only out of date gets one warning per process; the newest and unlisted families get none', () => {
    const lines: string[] = [];
    for (const m of ['anthropic:claude-opus-4-1', 'anthropic:claude-opus-4-1', NEWEST_ID.opus, NEWEST_ID.gpt, NEWEST_ID.gemini, 'xai:grok-4.7', 'openai:text-embedding-3-small']) warnIfSuperseded(m, l => { if (l.includes('is not one of the newest models')) lines.push(l); });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('claude-opus-4-1 is not one of the newest models');
  });

  test('a paid run\'s request guard refuses a suspended model before it reserves or sends, without marking the run exhausted; pricing still answers for reports', async () => {
    let sent = 0;
    const run = BudgetRun.open({ runner: 'suspended-model-test', budgetUsd: 1, ledgerPath: ledger('ledger.sqlite') });
    const guard = installPaidRequestGuard(run, { fetchImpl: (async () => { sent++; return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } }); }) as unknown as typeof fetch });
    try {
      for (const m of ['gpt-4o', 'gpt-4o-mini-2024-07-18', 'gpt-5.4-mini']) {
        await expect(fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', body: JSON.stringify(body(m)) })).rejects.toThrow(BudgetExceededError);
      }
      expect(sent).toBe(0);
      expect(guard.exhausted).toBe(false);
      expect(priceRequest('https://api.openai.com/v1/chat/completions', body('gpt-4o-2024-08-06'))).toMatchObject({ model: 'gpt-4o-2024-08-06' });
    } finally { guard.uninstall(); }
  });

  test('the metering proxy refuses the harness\'s own gpt-4o calls and still forwards a compared system\'s', async () => {
    let sent = 0;
    const lease = BudgetRun.openLease({ runId: 'suspended-proxy', leaseUsd: 1, ledgerPath: join(tmp, 'ledger-proxy.sqlite') });
    const fetchImpl = (async () => { sent++; return Response.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }); }) as unknown as typeof fetch;
    const proxy = new MeteringProxy({ fetchImpl, policy: { lease, env: { OPENAI_API_KEY: 'keyless-test' } } });
    proxy.start();
    const post = (slot: string) => realFetch(`http://127.0.0.1:${proxy.port}/${slot}/openai/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body('gpt-4o-2024-08-06'), max_completion_tokens: 16 }) });
    try {
      const refused = await post('judge');
      expect([refused.status, await refused.text()]).toEqual([403, expect.stringContaining('suspended')]);
      expect(sent).toBe(0);
      expect((await post('ext-extract-first')).status).toBe(200);
      expect(sent).toBe(1);
    } finally { proxy.stop(); }
  });

  test('the shared chat client refuses a suspended model bound for the real host before any fetch, and still talks to a stub', async () => {
    const saved = { url: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY };
    const realFetch = globalThis.fetch;
    let fetched = 0;
    try {
      delete process.env.OPENAI_BASE_URL;
      globalThis.fetch = (async () => { fetched++; throw new Error('no fetch expected'); }) as unknown as typeof fetch;
      await expect(new ChatClient(join(tmp, 'real'), () => 0).chat('openai:gpt-4o', 'Q?', { maxTokens: 16, replicate: 0 })).rejects.toThrow('suspended');
      expect(fetched).toBe(0);
      globalThis.fetch = realFetch;
      const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ model: 'gpt-4o', choices: [{ message: { content: 'stub' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });
      try {
        Object.assign(process.env, { OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, OPENAI_API_KEY: 'keyless-test' });
        expect(await new ChatClient(join(tmp, 'stub'), () => 0).chat('openai:gpt-4o', 'Q?', { maxTokens: 16, replicate: 0 })).toMatchObject({ text: 'stub', cached: false });
      } finally { server.stop(true); }
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of [['OPENAI_BASE_URL', saved.url], ['OPENAI_API_KEY', saved.key]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('memory-qa runners have no gpt-4o fallback: a benchmark without a default pair needs --reader and --judge to read', () => {
    for (const parse of [parseRunArgs, parseSystemsArgs]) {
      expect(() => parse(['--benchmark', 'no-default-bench', '--output', join(tmp, 'o'), '--qa', 'reader'])).toThrow('--reader is required');
      expect(() => parse(['--benchmark', 'no-default-bench', '--output', join(tmp, 'o'), '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol'])).toThrow('--judge is required');
      const a = parse(['--benchmark', 'no-default-bench', '--output', join(tmp, 'o'), '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'anthropic:claude-opus-5-5']);
      expect([a.qa.reader, a.qa.judge]).toEqual(['openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5']);
      expect(parse(['--benchmark', 'no-default-bench', '--output', join(tmp, 'o')]).qa.reader).not.toContain('gpt-4o');
    }
  });

  test('the messy-company generator prices gemini-4-argon at the ledger rate, so its stop line counts real spend', () => {
    const ledger = CHAT_PRICE_OVERRIDES['gemini:gemini-4-argon'];
    expect([MESSY_PRICES['gemini:gemini-4-argon'].input, MESSY_PRICES['gemini:gemini-4-argon'].output]).toEqual([ledger.input, ledger.output]);
  });
});

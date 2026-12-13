/**
 * Verified upstream binding in memory-qa resume identity (GST-4290):
 * both eval/runner/memory-qa/run.ts and eval/runner/memory-qa/run-systems.ts bind the verified
 * provider upstream into runConfigHash and run-config.json, so resuming an existing --output with
 * a different upstream (for example a paid run reusing a rehearsal output) fails closed visibly,
 * while same-upstream resumes succeed (including across verified proxy port restarts).
 * Keyless: all provider calls hit local loopback servers or mocked fetch; no real API call is sent.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { loadCorpus } from '../../eval/runner/memory-qa/corpus.ts';
import { chatUpstream, directUpstreamIdentity, resolveRunnerUpstream } from '../../eval/runner/memory-qa/qa-cache.ts';
import * as memoryQa from '../../eval/runner/memory-qa/run.ts';
import * as systems from '../../eval/runner/memory-qa/run-systems.ts';
import { keylessKeys, keylessUpstream, MeteringProxy } from '../../eval/runner/metering-proxy.ts';
import { allowSuspendedExceptions } from '../support/suspended-exception.ts';

allowSuspendedExceptions('memory-qa fixture reader and judge');

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mqa-resume-upstream-'));
  dirs.push(d);
  return d;
};

const ENV_KEYS = [
  'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  'PARTICLE_API_KEY', 'PARTICLE_BASE_URL',
  'GEMINI_API_KEY', 'GEMINI_OPENAI_BASE_URL', 'GEMINI_BASE_URL', 'GOOGLE_GENERATIVE_AI_BASE_URL',
  'VOYAGE_API_KEY', 'VOYAGE_BASE_URL', 'OPENROUTER_BASE_URL',
  'SHOOTOUT_KEYLESS_UPSTREAM', 'SHOOTOUT_PROXY', 'SHOOTOUT_CELL_TOKEN', 'SHOOTOUT_PROXY_CONTROL_TOKEN',
  'GBRAIN_EVALS_QA_CACHE',
] as const;

const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
const realFetch = globalThis.fetch;

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, {
    OPENAI_API_KEY: 'test-key',
    ANTHROPIC_API_KEY: 'test-key',
    PARTICLE_API_KEY: 'test-key',
    GEMINI_API_KEY: 'test-key',
    GBRAIN_EVALS_QA_CACHE: join(tmp(), 'qa-cache'),
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  closeLedgers();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function paidArgs(budgetUsd = 2) {
  const ledger = join(tmp(), 'ledger.sqlite');
  initLedger({ ledgerPath: ledger });
  const run = BudgetRun.open({ runner: 'test', budgetUsd, estimateUsd: 0.05, ledgerPath: ledger });
  closeLedgers();
  return ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledger];
}

const CHAT_OK = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  model: 'particle-ai/particle-1',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'yes' } }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
};

describe('verified upstream identity resolution', () => {
  test('distinguishes paid, keyless-env-only, base-URL overrides, and verified vs unverified proxies', async () => {
    expect(directUpstreamIdentity({})).toBe('paid');
    expect(directUpstreamIdentity({ OPENAI_BASE_URL: '' })).toBe('paid');
    expect(directUpstreamIdentity({ SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:9' })).toBe('keyless-env-only');
    const loop = (port: number, suffix = '') => `http://127.0.0.1:${port}${suffix}`;
    const stub = directUpstreamIdentity({ OPENAI_BASE_URL: loop(9001, '/v1') });
    expect(stub).toMatch(/^upstream-[0-9a-f]{16}$/);
    expect(directUpstreamIdentity({ OPENAI_BASE_URL: loop(9001, '/v1/') })).toBe(stub);
    expect(directUpstreamIdentity({ OPENAI_BASE_URL: loop(9002, '/v1') })).not.toBe(stub);
    const keylessStub = directUpstreamIdentity({ SHOOTOUT_KEYLESS_UPSTREAM: loop(9), OPENAI_BASE_URL: loop(9001, '/v1') });
    expect(keylessStub).toMatch(/^keyless-upstream-[0-9a-f]{16}$/);
    expect(keylessStub).not.toBe(stub);

    const paidStatus = async () => Response.json({ mode: 'lease', keyless: false, paid: true, upstream_sha256: null });
    const keylessStatus = async () => Response.json({ mode: 'lease', keyless: true, paid: false, upstream_sha256: 'aaaa1111bbbb2222' });
    const customA = async () => Response.json({ mode: 'lease', keyless: false, paid: false, upstream_sha256: '1111111111111111' });
    const customB = async () => Response.json({ mode: 'lease', keyless: false, paid: false, upstream_sha256: '2222222222222222' });
    const notFound = async () => new Response('not found', { status: 404 });
    const contradictory = async () => Response.json({ mode: 'lease', keyless: true, paid: true });

    expect(await resolveRunnerUpstream('http://127.0.0.1:4001', {}, paidStatus)).toBe('proxy:paid');
    expect(await resolveRunnerUpstream('http://127.0.0.1:4002', {}, paidStatus)).toBe('proxy:paid');
    expect(await resolveRunnerUpstream('http://127.0.0.1:4001', {}, keylessStatus)).toBe('proxy:keyless');
    expect(await resolveRunnerUpstream('http://127.0.0.1:4002', {}, keylessStatus)).toBe('proxy:keyless');

    const uA = await resolveRunnerUpstream('http://127.0.0.1:4001', {}, customA);
    const uB = await resolveRunnerUpstream('http://127.0.0.1:4001', {}, customB);
    const u404 = await resolveRunnerUpstream('http://127.0.0.1:4001', {}, notFound);
    expect(uA).toBe('proxy:custom-1111111111111111');
    expect(uB).toBe('proxy:custom-2222222222222222');
    expect(uA).not.toBe(uB);
    expect(u404).toBe('proxy:unverified');
    let tries = 0;
    const flakyPaid = async () => (++tries === 1 ? Promise.reject(new Error('transient')) : paidStatus());
    expect(await resolveRunnerUpstream('http://127.0.0.1:4001', {}, flakyPaid)).toBe('proxy:paid');
    expect(tries).toBe(2);
    await expect(resolveRunnerUpstream('http://127.0.0.1:4001', {}, contradictory)).rejects.toThrow(/contradictory upstream status/);
  });
});

describe('memory-qa/run.ts resume upstream binding', () => {
  test('runConfigHash and runConfigPreimage bind upstream so rehearsal and paid hashes differ', () => {
    const gut = resolveGbrainUnderTest(null);
    const corpus = loadCorpus('fixture');
    const a = memoryQa.parseRunArgs(['--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'particle:particle-1', '--judge', 'gemini:gemini-4-neon', '--output', join(tmp(), 'out')]);
    const hPaid = memoryQa.runConfigHash(a, gut, corpus, null, 'paid');
    const hStub = memoryQa.runConfigHash(a, gut, corpus, null, 'upstream-0123456789abcdef');
    expect(hPaid).not.toBe(hStub);
    expect(memoryQa.runConfigPreimage(a, gut, corpus, null, 'paid').upstream).toBe('paid');
    expect(memoryQa.runConfigPreimage(a, gut, corpus, null, 'upstream-0123456789abcdef').upstream).toBe('upstream-0123456789abcdef');
  });

  test('same-upstream resume succeeds, while reusing a rehearsal output on a different or paid upstream fails closed visibly', async () => {
    let failSecond = true;
    let particleCalls = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith('/particle/')) {
          particleCalls++;
          if (particleCalls === 2 && failSecond) {
            return new Response(JSON.stringify({ error: { message: 'credit exhausted' } }), { status: 402, headers: { 'content-type': 'application/json' } });
          }
        }
        return Response.json(CHAT_OK);
      },
    });
    const out = join(tmp(), 'run-out');
    const argv = ['--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'particle:particle-1', '--judge', 'gemini:gemini-4-neon', '--limit', '2', ...paidArgs(), '--output', out];
    try {
      process.env.PARTICLE_BASE_URL = `http://127.0.0.1:${server.port}/particle/v1`;
      process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/gemini/v1beta/openai`;
      const first = await memoryQa.runArm(memoryQa.parseRunArgs(argv));
      expect(first.receipt.run_status).toBe('partial');
      expect(first.receipt.summary).toMatchObject({ stopped: 'budget', qa_rows: 1 });
      const recordedConfig = JSON.parse(readFileSync(join(out, 'run-config.json'), 'utf8')) as { upstream: string };
      expect(recordedConfig.upstream).toMatch(/^upstream-[0-9a-f]{16}$/);
      const rowsBefore = readFileSync(join(out, 'rows.ndjson'), 'utf8');

      // Mismatched upstream (paid: base URL overrides cleared) must fail closed before touching rows.ndjson or making any request.
      delete process.env.PARTICLE_BASE_URL;
      delete process.env.GEMINI_OPENAI_BASE_URL;
      await expect(memoryQa.runArm(memoryQa.parseRunArgs(argv))).rejects.toThrow(
        new RegExp(`holds rows from a different run configuration \\(upstream mismatch: recorded ${recordedConfig.upstream}, current paid\\)`),
      );
      expect(readFileSync(join(out, 'rows.ndjson'), 'utf8')).toBe(rowsBefore);

      // Same upstream resumes cleanly and finishes the stopped second question.
      process.env.PARTICLE_BASE_URL = `http://127.0.0.1:${server.port}/particle/v1`;
      process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/gemini/v1beta/openai`;
      failSecond = false;
      const resumed = await memoryQa.runArm(memoryQa.parseRunArgs(argv));
      expect(resumed.receipt.run_status).toBe('complete');
      expect(resumed.receipt.summary).toMatchObject({ qa_rows: 2 });
    } finally {
      server.stop(true);
    }
  });

  test('fails closed on a legacy run-config.json lacking upstream and refuses stale SHOOTOUT_KEYLESS_UPSTREAM without base URL overrides', async () => {
    const out = join(tmp(), 'legacy-out');
    const argv = ['--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'particle:particle-1', '--judge', 'gemini:gemini-4-neon', '--limit', '1', ...paidArgs(), '--output', out];
    const gut = resolveGbrainUnderTest(null);
    const corpus = loadCorpus('fixture');
    const parsed = memoryQa.parseRunArgs(argv);
    const fakeLegacyHash = memoryQa.runConfigHash(parsed, gut, corpus, null, 'upstream-legacy');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'run-config.json'), JSON.stringify({ run_config_hash: fakeLegacyHash, benchmark: 'fixture', shard: { index: 0, count: 1 } }));
    await expect(memoryQa.runArm(parsed)).rejects.toThrow(/upstream mismatch: recorded unverified \(legacy run-config\.json\), current paid/);

    // Fresh output with stale SHOOTOUT_KEYLESS_UPSTREAM and no base URL overrides refuses before writing run-config.json.
    process.env.SHOOTOUT_KEYLESS_UPSTREAM = 'http://127.0.0.1:9';
    const staleOut = join(tmp(), 'stale-env-out');
    await expect(memoryQa.runArm(memoryQa.parseRunArgs([
      '--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'particle:particle-1', '--judge', 'gemini:gemini-4-neon', '--limit', '1', ...paidArgs(), '--output', staleOut,
    ]))).rejects.toThrow(/SHOOTOUT_KEYLESS_UPSTREAM is set without any provider base URL override/);
    expect(existsSync(join(staleOut, 'run-config.json'))).toBe(false);
  });
});

describe('memory-qa/run-systems.ts resume upstream binding', () => {
  test('keyless MeteringProxy resumes across a new proxy port, while a paid MeteringProxy reusing that output fails closed visibly', async () => {
    const stub = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return Response.json(CHAT_OK);
      },
    });
    const stubUrl = `http://127.0.0.1:${stub.port}`;
    const mkProxy = (paidMode: boolean) => {
      const ledger = join(tmp(), `proxy-${paidMode ? 'paid' : 'keyless'}.sqlite`);
      const lease = BudgetRun.openLease({ runId: `lease-${paidMode ? 'paid' : 'keyless'}-${Math.random().toString(16).slice(2, 8)}`, leaseUsd: 2, ledgerPath: ledger, runner: 'test' });
      return new MeteringProxy({
        hostname: '127.0.0.1',
        port: 0,
        upstream: paidMode ? {} : keylessUpstream(stubUrl),
        policy: { lease, env: paidMode ? { OPENAI_API_KEY: 'paid-placeholder', ANTHROPIC_API_KEY: 'paid-placeholder', GEMINI_API_KEY: 'paid-placeholder' } : keylessKeys(), usageLog: join(tmp(), 'usage.ndjson') },
        fetchImpl: (paidMode ? () => { throw new Error('paid proxy must never send during refused resume'); } : fetch) as unknown as typeof fetch,
      });
    };

    const keylessProxy1 = mkProxy(false);
    const keylessProxy2 = mkProxy(false);
    const paidProxy = mkProxy(true);
    keylessProxy1.start();
    keylessProxy2.start();
    paidProxy.start();
    const out = join(tmp(), 'sys-out');
    try {
      expect(keylessProxy1.status()).toMatchObject({ keyless: true, paid: false });
      expect(paidProxy.status()).toMatchObject({ keyless: false, paid: true });

      // 1) Initial rehearsal run behind keylessProxy1.
      const first = await systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${keylessProxy1.port}`, '--output', out,
      ]));
      expect(first.receipt.run_status).toBe('complete');
      expect(first.receipt.upstream_identity).toBe('proxy:keyless');
      expect(JSON.parse(readFileSync(join(out, 'run-config.json'), 'utf8')).upstream).toBe('proxy:keyless');
      const rowsBefore = readFileSync(join(out, 'rows.ndjson'), 'utf8');

      // 2) Same verified upstream on a DIFFERENT ephemeral port (keylessProxy2) resumes cleanly.
      const resumed = await systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${keylessProxy2.port}`, '--output', out,
      ]));
      expect(resumed.receipt.run_status).toBe('complete');
      expect((resumed.receipt as { attempts_this_run?: number }).attempts_this_run).toBe(0);

      // 3) Paid proxy reusing the rehearsal --output fails closed visibly before sending any request or altering rows.
      await expect(systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${paidProxy.port}`, '--output', out,
      ]))).rejects.toThrow(/holds rows from a different run configuration \(upstream mismatch: recorded proxy:keyless, current proxy:paid\)/);
      expect(readFileSync(join(out, 'rows.ndjson'), 'utf8')).toBe(rowsBefore);

      // 4) Direct paid run reusing the keyless proxy --output also fails closed visibly.
      await expect(systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', ...paidArgs(), '--output', out,
      ]))).rejects.toThrow(/holds rows from a different run configuration \(upstream mismatch: recorded proxy:keyless, current paid\)/);

      // 5) Stale SHOOTOUT_KEYLESS_UPSTREAM alongside a verified paid proxy fails closed before creating any output.
      process.env.SHOOTOUT_KEYLESS_UPSTREAM = stubUrl;
      const freshPaidOut = join(tmp(), 'paid-with-stale-keyless-env');
      await expect(systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${paidProxy.port}`, '--output', freshPaidOut,
      ]))).rejects.toThrow(/SHOOTOUT_KEYLESS_UPSTREAM is set while the metering proxy reports paid upstreams/);
      expect(existsSync(join(freshPaidOut, 'run-config.json'))).toBe(false);

      // 6) Stale SHOOTOUT_KEYLESS_UPSTREAM on a direct paid run-systems call also refuses before writing run-config.json or manifest.json.
      const directStaleOut = join(tmp(), 'direct-paid-with-stale-keyless-env');
      await expect(systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', ...paidArgs(), '--output', directStaleOut,
      ]))).rejects.toThrow(/SHOOTOUT_KEYLESS_UPSTREAM is set without any provider base URL override/);
      expect(existsSync(join(directStaleOut, 'run-config.json'))).toBe(false);
      expect(existsSync(join(directStaleOut, 'manifest.json'))).toBe(false);
    } finally {
      keylessProxy1.stop();
      keylessProxy2.stop();
      paidProxy.stop();
      stub.stop(true);
    }
  });

  test('same-port keyless vs paid proxies isolate QA cache, unverified proxies refuse resume, and orphan rows without run-config.json fail closed', async () => {
    const stub = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(CHAT_OK) });
    const stubUrl = `http://127.0.0.1:${stub.port}`;
    const sharedCache = join(tmp(), 'shared-qa-cache');
    process.env.GBRAIN_EVALS_QA_CACHE = sharedCache;

    // 1) Keyless proxy and paid proxy reusing the EXACT same loopback port must never share QA cache entries.
    const l1 = BudgetRun.openLease({ runId: 'same-port-keyless', leaseUsd: 2, ledgerPath: join(tmp(), 'sp1.sqlite'), runner: 'test' });
    const kp = new MeteringProxy({ hostname: '127.0.0.1', port: 0, upstream: keylessUpstream(stubUrl), policy: { lease: l1, env: keylessKeys(), usageLog: join(tmp(), 'u1.ndjson') }, fetchImpl: fetch });
    kp.start();
    const reusedPort = kp.port;
    try {
      const rKeyless = await systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${reusedPort}`, '--output', join(tmp(), 'sp-keyless-out'),
      ]));
      expect(rKeyless.receipt.run_status).toBe('complete');
      expect(existsSync(join(sharedCache, 'proxy_keyless'))).toBe(true);
    } finally {
      kp.stop();
    }
    let paidFetchCalls = 0;
    const l2 = BudgetRun.openLease({ runId: 'same-port-paid', leaseUsd: 2, ledgerPath: join(tmp(), 'sp2.sqlite'), runner: 'test' });
    const pp = new MeteringProxy({
      hostname: '127.0.0.1',
      port: reusedPort,
      upstream: {},
      policy: { lease: l2, env: { OPENAI_API_KEY: 'paid-placeholder', ANTHROPIC_API_KEY: 'paid-placeholder', GEMINI_API_KEY: 'paid-placeholder' }, usageLog: join(tmp(), 'u2.ndjson') },
      fetchImpl: (async () => { paidFetchCalls++; return Response.json(CHAT_OK); }) as unknown as typeof fetch,
    });
    pp.start();
    try {
      const rPaid = await systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${reusedPort}`, '--output', join(tmp(), 'sp-paid-out'),
      ]));
      expect(rPaid.receipt.run_status).toBe('complete');
      expect(paidFetchCalls).toBeGreaterThan(0);
      expect(existsSync(join(sharedCache, 'proxy_paid'))).toBe(true);
    } finally {
      pp.stop();
      stub.stop(true);
    }

    // 2) An unverified proxy (404 /__proxy/status) cannot authorize resume on the same --output.
    const unverifiedServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/__proxy/bind' || path === '/__proxy/unbind') return Response.json({ ok: true });
        if (path === '/__proxy/finalize') return Response.json({ usd: 0, requests: 1, unpriced: 0, byModel: {} });
        if (path.endsWith('/chat/completions')) return Response.json(CHAT_OK);
        return new Response('not found', { status: 404 });
      },
    });
    const unvOut = join(tmp(), 'unverified-proxy-out');
    try {
      const first = await systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${unverifiedServer.port}`, '--output', unvOut,
      ]));
      expect(first.receipt.upstream_identity).toBe('proxy:unverified');
      // Unverified proxies isolate QA cache per output hash under the cache root (never shared proxy_unverified and never inside --output).
      expect(existsSync(join(sharedCache, 'proxy_unverified'))).toBe(false);
      expect(existsSync(join(unvOut, '.unverified-qa-cache'))).toBe(false);
      const unvHash = createHash('sha256').update(resolve(unvOut)).digest('hex').slice(0, 12);
      expect(existsSync(join(sharedCache, `unverified-${unvHash}`))).toBe(true);
      await expect(systems.runArm(systems.parseRunArgs([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
        '--limit', '1', '--provider-proxy', `http://127.0.0.1:${unverifiedServer.port}`, '--output', unvOut,
      ]))).rejects.toThrow(/cannot resume with an unverified --provider-proxy/);
    } finally {
      unverifiedServer.stop(true);
    }

    // 3) Lease-cell runs (SHOOTOUT_PROXY + base URLs, no --provider-proxy) resolve port-independent verified identity across lease ports.
    const leaseStub = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(CHAT_OK) });
    const lLease1 = BudgetRun.openLease({ runId: 'lease-port-1', leaseUsd: 2, ledgerPath: join(tmp(), 'lp1.sqlite'), runner: 'test' });
    const lLease2 = BudgetRun.openLease({ runId: 'lease-port-2', leaseUsd: 2, ledgerPath: join(tmp(), 'lp2.sqlite'), runner: 'test' });
    const mp1 = new MeteringProxy({
      hostname: '127.0.0.1', port: 0, upstream: { openai: `http://127.0.0.1:${leaseStub.port}`, gemini: `http://127.0.0.1:${leaseStub.port}` },
      policy: { lease: lLease1, env: {}, usageLog: join(tmp(), 'ulp1.ndjson') },
    });
    const mp2 = new MeteringProxy({
      hostname: '127.0.0.1', port: 0, upstream: { openai: `http://127.0.0.1:${leaseStub.port}`, gemini: `http://127.0.0.1:${leaseStub.port}` },
      policy: { lease: lLease2, env: {}, usageLog: join(tmp(), 'ulp2.ndjson') },
    });
    mp1.start();
    mp2.start();
    try {
      expect(mp1.port).not.toBe(mp2.port);
      const id1 = await resolveRunnerUpstream(null, { SHOOTOUT_PROXY: `http://127.0.0.1:${mp1.port}`, OPENAI_BASE_URL: `http://127.0.0.1:${mp1.port}/cell/openai/v1` });
      const id2 = await resolveRunnerUpstream(null, { SHOOTOUT_PROXY: `http://127.0.0.1:${mp2.port}`, OPENAI_BASE_URL: `http://127.0.0.1:${mp2.port}/cell/openai/v1` });
      expect(id1).toMatch(/^proxy:custom-[0-9a-f]{16}$/);
      expect(id2).toBe(id1);
      // Mixed routing (OPENAI_BASE_URL on proxy + another provider pointed elsewhere) binds the extra override so it never aliases pure proxy:paid.
      const mixed = await resolveRunnerUpstream(null, {
        SHOOTOUT_PROXY: `http://127.0.0.1:${mp1.port}`,
        OPENAI_BASE_URL: `http://127.0.0.1:${mp1.port}/cell/openai/v1`,
        PARTICLE_BASE_URL: 'http://127.0.0.1:9999/v1',
      });
      expect(mixed).not.toBe(id1);
      expect(mixed).toMatch(/^proxy:custom-[0-9a-f]{16}\+ext-[0-9a-f]{16}$/);
      // Whitespace-only SHOOTOUT_KEYLESS_UPSTREAM never selects the keyless cache folder.
      expect(chatUpstream({ SHOOTOUT_KEYLESS_UPSTREAM: '   ' })).toBe('paid');
    } finally {
      mp1.stop();
      mp2.stop();
      leaseStub.stop(true);
    }

    // 4) Orphan rows.ndjson / attempts.ndjson (top-level, retrievals/, and arms/<id>/) without run-config.json fail closed.
    const orphanRunOut = join(tmp(), 'orphan-run-out');
    mkdirSync(orphanRunOut, { recursive: true });
    writeFileSync(join(orphanRunOut, 'rows.ndjson'), JSON.stringify({ id: 'q1', qa_score: 1 }) + '\n');
    await expect(memoryQa.runArm(memoryQa.parseRunArgs([
      '--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'particle:particle-1', '--judge', 'gemini:gemini-4-neon',
      '--limit', '1', ...paidArgs(), '--output', orphanRunOut,
    ]))).rejects.toThrow(/without run-config\.json; refusing to adopt rows/);
    expect(existsSync(join(orphanRunOut, 'run-config.json'))).toBe(false);

    const orphanSysOut = join(tmp(), 'orphan-sys-out');
    mkdirSync(orphanSysOut, { recursive: true });
    writeFileSync(join(orphanSysOut, 'attempts.ndjson'), JSON.stringify({ id: 'q1', attempt: 1, outcome: 'scored' }) + '\n');
    await expect(systems.runArm(systems.parseRunArgs([
      '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
      '--limit', '1', ...paidArgs(), '--output', orphanSysOut,
    ]))).rejects.toThrow(/without run-config\.json; refusing to adopt rows/);
    expect(existsSync(join(orphanSysOut, 'run-config.json'))).toBe(false);

    const orphanArmOut = join(tmp(), 'orphan-arm-out');
    mkdirSync(join(orphanArmOut, 'arms', 'arm-1'), { recursive: true });
    writeFileSync(join(orphanArmOut, 'arms', 'arm-1', 'attempts.ndjson'), JSON.stringify({ id: 'q1', attempt: 1, outcome: 'scored' }) + '\n');
    await expect(systems.runArm(systems.parseRunArgs([
      '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
      '--limit', '1', ...paidArgs(), '--output', orphanArmOut,
    ]))).rejects.toThrow(/without run-config\.json; refusing to adopt rows/);
    expect(existsSync(join(orphanArmOut, 'run-config.json'))).toBe(false);

    const orphanRetOut = join(tmp(), 'orphan-ret-out');
    mkdirSync(join(orphanRetOut, 'retrievals'), { recursive: true });
    writeFileSync(join(orphanRetOut, 'retrievals', 'rows.ndjson'), JSON.stringify({ id: 'q1' }) + '\n');
    await expect(systems.runArm(systems.parseRunArgs([
      '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'gemini:gemini-4-neon',
      '--limit', '1', ...paidArgs(), '--output', orphanRetOut,
    ]))).rejects.toThrow(/without run-config\.json; refusing to adopt rows/);
    expect(existsSync(join(orphanRetOut, 'run-config.json'))).toBe(false);

    // 5) stub-proxy.ts answers /__proxy/status with verified keyless metadata so e2-keyless-gate / keyless-gate replays verify cleanly.
    const stubPort = 18000 + (process.pid % 10000);
    const stubProc = Bun.spawn(['bun', 'eval/runner/budgeted-delivery/stub-proxy.ts', '--port', String(stubPort)], {
      stdout: 'ignore', stderr: 'ignore',
    });
    try {
      let stubStatus: string | null = null;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${stubPort}/__proxy/status`, { signal: AbortSignal.timeout(500) });
          if (r.ok) { stubStatus = await resolveRunnerUpstream(`http://127.0.0.1:${stubPort}`, {}); break; }
        } catch { /* wait for startup */ }
        await Bun.sleep(50);
      }
      expect(stubStatus).toBe('proxy:keyless');
    } finally {
      stubProc.kill('SIGTERM');
      await stubProc.exited;
    }
  });
});

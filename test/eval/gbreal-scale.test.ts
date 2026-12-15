/**
 * Offline unit tests for GBREAL-279732 real-GBrain scaling harness.
 * Zero network calls, zero Docker/PG dependencies, $0.00 API spend.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  WarmGbrainMcpClient,
  assertNonDegradedVoyageQuery,
  buildIsolatedChildEnv,
  formatGbrainHitsToContext,
  parseGbrainSearchPayload,
  runGbrainCli,
  runGbrainCliAsync,
} from '../../eval/suites/gbreal-scale/gbrain-client.ts';
import {
  JSON_PARSE_FAILED_TOKEN,
  computeModelCallCostUsd,
  executeLeasedModelCall,
  parseStructuredAnswer,
  runLiveLlmPreflights,
} from '../../eval/suites/gbreal-scale/live-llm.ts';
import { runGbrealSelftest } from '../../eval/suites/gbreal-scale/selftest.ts';
import { computeRetrievalCeilingSummary } from '../../eval/suites/gbreal-scale/stats.ts';
import type { RetrievalPacketReceipt } from '../../eval/suites/gbreal-scale/types.ts';
import { VoyageMeteringProxy } from '../../eval/suites/gbreal-scale/voyage-proxy.ts';
import { ABSTAIN_TOKEN } from '../../eval/suites/learn-scale/generator.ts';
import { AtomicFailClosedLease } from '../../eval/suites/learn-scale/ledger.ts';

describe('gbreal-scale offline harness', () => {
  test('keyless planted-bug selftest passes 100% offline with zero network calls', async () => {
    const res = await runGbrealSelftest();
    expect(res.ok).toBe(true);
    expect(res.checksPassed).toBe(res.checksTotal);
    expect(res.checksTotal).toBeGreaterThanOrEqual(8);
  }, 30_000);

  test('parseStructuredAnswer returns unmatchable sentinel (never ABSTAIN_TOKEN) on malformed JSON', () => {
    const bad = parseStructuredAnswer('Sorry, I cannot answer that.');
    expect(bad.jsonParseFailed).toBe(true);
    expect(bad.answerToken).toBe(JSON_PARSE_FAILED_TOKEN);
    expect(bad.answerToken).not.toBe(ABSTAIN_TOKEN);

    const fenced = parseStructuredAnswer('```json\n{"answer":"42ms","cited_event_ids":["ev-abc-001"]}\n```');
    expect(fenced.jsonParseFailed).toBe(false);
    expect(fenced.jsonRecovered).toBe(true);
    expect(fenced.answerToken).toBe('42ms');
    expect(fenced.citedEventIds).toEqual(['ev-abc-001']);
  });

  test('computeModelCallCostUsd prices Anthropic 1.25x cache writes and OpenAI long-context tiers accurately', () => {
    const anthropicWriteUsd = computeModelCallCostUsd('anthropic/claude-opus-5-5', {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 1_000_000,
    });
    // claude-opus-5-5 base input is $4/MTok -> 1.25x cache write = $5.00/MTok
    expect(anthropicWriteUsd).toBeCloseTo(5.0, 6);

    const openaiLongUsd = computeModelCallCostUsd('openai/gpt-6.3-astra', {
      inputTokens: 300_000,
      outputTokens: 10_000,
      cacheReadTokens: 0,
    });
    // >272k input triggers longContext rates ($16/MTok in, $60/MTok out): 4.80 + 0.60 = 5.40
    expect(openaiLongUsd).toBeCloseTo(5.4, 6);
  });

  test('executeLeasedModelCall accounts Gemini thinking tokens from total_tokens - prompt_tokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbreal-llm-test-'));
    const lease = new AtomicFailClosedLease({
      leaseId: 'test-gemini-thinking',
      leaseCeilingUsd: 5,
      statePath: join(dir, 'lease.sqlite'),
    });
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = ['fake', 'gemini', 'test', 'value'].join('_');
    try {
      const res = await executeLeasedModelCall({
        lease,
        callId: 'gemini-think-1',
        cellKey: 'test',
        model: 'google/gemini-4-neon',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        fetcher: async () =>
          new Response(
            JSON.stringify({
              model: 'gemini-4-neon',
              choices: [{ message: { content: '{"answer":"42ms","cited_event_ids":[]}' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 520 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      expect(res.infraError).toBe(false);
      expect(res.inputTokens).toBe(100);
      expect(res.outputTokens).toBe(420);
      expect(res.reasoningTokens).toBe(380);
      expect(res.actualCostUsd).toBeGreaterThan(
        computeModelCallCostUsd('google/gemini-4-neon', { inputTokens: 100, outputTokens: 40, cacheReadTokens: 0 }),
      );
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(res.actualCostUsd, 8);
      expect(lease.snapshot().activeReservedUsd).toBe(0);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
      lease.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('executeLeasedModelCall checks missing API key before reserving and fails closed on missing usage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbreal-llm-fc-'));
    const lease = new AtomicFailClosedLease({
      leaseId: 'test-fc',
      leaseCeilingUsd: 5,
      statePath: join(dir, 'lease.sqlite'),
    });
    const prevOpenAi = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await expect(
        executeLeasedModelCall({
          lease,
          callId: 'missing-key',
          cellKey: 'test',
          model: 'openai/gpt-6.3-astra',
          systemPrompt: 'sys',
          userPrompt: 'usr',
        }),
      ).rejects.toThrow(/OPENAI_API_KEY/);
      expect(lease.snapshot().settledActualUsd).toBe(0);
      expect(lease.snapshot().activeReservedUsd).toBe(0);

      process.env.OPENAI_API_KEY = ['fake', 'openai', 'test', 'value'].join('_');
      const res = await executeLeasedModelCall({
        lease,
        callId: 'missing-usage',
        cellKey: 'test',
        model: 'openai/gpt-6.3-astra',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxRetries: 0,
        fetcher: async () =>
          new Response(JSON.stringify({ model: 'gpt-6.3-astra', output_text: '{"answer":"x"}', status: 'completed' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      expect(res.infraError).toBe(true);
      expect(res.infraErrorCode).toBe('MISSING_USAGE');
      expect(res.actualCostUsd).toBeGreaterThan(0);
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(res.actualCostUsd, 8);
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      lease.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('VoyageMeteringProxy rejects non-object JSON, unknown paths, unpriced models, and upstream timeouts fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbreal-vproxy-'));
    const lease = new AtomicFailClosedLease({
      leaseId: 'test-vproxy',
      leaseCeilingUsd: 1,
      statePath: join(dir, 'lease.sqlite'),
    });
    let upstreamCount = 0;
    const proxy = new VoyageMeteringProxy({
      lease,
      upstreamTimeoutMs: 50,
      mockUpstream: async (_url, init) => {
        upstreamCount += 1;
        await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
        return new Response('{}', { status: 200 });
      },
    });
    const baseUrl = proxy.start();
    try {
      const rNull = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      expect(rNull.status).toBe(400);

      const rPath = await fetch(`${baseUrl}/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'voyage-4', input: ['a'] }),
      });
      expect(rPath.status).toBe(404);

      const rModel = await fetch(`${baseUrl}/rerank`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'unknown-reranker', query: 'q', documents: ['d'] }),
      });
      expect(rModel.status).toBe(400);
      expect(upstreamCount).toBe(0);
      expect(lease.snapshot().settledActualUsd).toBe(0);

      // Upstream timeout -> HTTP 502 + fail-closed worst-case charge + 0 stranded reservations
      const rTimeout = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'voyage-4', input: ['timeout-check'] }),
      });
      expect(rTimeout.status).toBe(502);
      expect(upstreamCount).toBe(1);
      expect(lease.snapshot().settledActualUsd).toBeGreaterThan(0);
      expect(lease.snapshot().activeReservedUsd).toBe(0);
    } finally {
      proxy.stop();
      lease.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('VoyageMeteringProxy charges full reservation fail-closed on HTTP 200 missing or malformed usage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbreal-vproxy-missing-'));
    const lease = new AtomicFailClosedLease({
      leaseId: 'test-vproxy-missing-usage',
      leaseCeilingUsd: 1,
      statePath: join(dir, 'lease.sqlite'),
    });
    let callNum = 0;
    const proxy = new VoyageMeteringProxy({
      lease,
      mockUpstream: async () => {
        callNum += 1;
        if (callNum === 1) {
          return new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not-json{{{', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const baseUrl = proxy.start();
    try {
      const r1 = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'voyage-4', input: ['missing-usage-check'] }),
      });
      expect(r1.status).toBe(200);
      const e1 = proxy.getEntries()[0]!;
      expect(e1.actualTokens).toBe(0);
      expect(e1.actualUsd).toBe(e1.reservedUsd);
      expect(e1.error).toBe('MISSING_USAGE');
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(e1.reservedUsd, 8);
      expect(lease.snapshot().activeReservedUsd).toBe(0);

      const r2 = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'voyage-4', input: ['malformed-usage-check'] }),
      });
      expect(r2.status).toBe(200);
      const e2 = proxy.getEntries()[1]!;
      expect(e2.actualTokens).toBe(0);
      expect(e2.actualUsd).toBe(e2.reservedUsd);
      expect(e2.error).toBe('MALFORMED_USAGE_JSON');
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(e1.reservedUsd + e2.reservedUsd, 8);
      expect(lease.snapshot().activeReservedUsd).toBe(0);
    } finally {
      proxy.stop();
      lease.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('executeLeasedModelCall charges HTTP 503 fail-closed, does not retry length-truncated empty 200, and preflight validates all keys pre-dispatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbreal-llm-503-'));
    const lease = new AtomicFailClosedLease({
      leaseId: 'test-503-len',
      leaseCeilingUsd: 10,
      statePath: join(dir, 'lease.sqlite'),
    });
    const saved = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    process.env.OPENAI_API_KEY = ['fake', 'openai', 'k'].join('_');
    process.env.GEMINI_API_KEY = ['fake', 'gemini', 'k'].join('_');
    delete process.env.ANTHROPIC_API_KEY;
    try {
      // Preflight with 1 missing key must abort pre-dispatch with $0.00 spend and 0 HTTP calls
      let preflightHttpCalls = 0;
      await expect(
        runLiveLlmPreflights(lease, {
          fetcher: async () => {
            preflightHttpCalls += 1;
            return new Response('{}', { status: 200 });
          },
        }),
      ).rejects.toThrow(/ANTHROPIC_API_KEY/);
      expect(preflightHttpCalls).toBe(0);
      expect(lease.snapshot().settledActualUsd).toBe(0);
      expect(lease.snapshot().activeReservedUsd).toBe(0);

      // HTTP 503 charges reservation fail-closed (never $0)
      const r503 = await executeLeasedModelCall({
        lease,
        callId: 'http-503',
        cellKey: 'test',
        model: 'openai/gpt-6.3-astra',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxRetries: 0,
        fetcher: async () => new Response('service unavailable', { status: 503 }),
      });
      expect(r503.infraError).toBe(true);
      expect(r503.actualCostUsd).toBeGreaterThan(0);
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(r503.actualCostUsd, 8);

      // Length-truncated empty 200 is NOT classified as infraError and NOT retried
      let lenCalls = 0;
      const rLen = await executeLeasedModelCall({
        lease,
        callId: 'len-empty-200',
        cellKey: 'test',
        model: 'google/gemini-4-neon',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxRetries: 3,
        retryDelayMs: 1,
        fetcher: async () => {
          lenCalls += 1;
          return new Response(
            JSON.stringify({
              model: 'gemini-4-neon',
              choices: [{ message: { content: '' }, finish_reason: 'length' }],
              usage: { prompt_tokens: 100, completion_tokens: 0, total_tokens: 500 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      expect(lenCalls).toBe(1);
      expect(rLen.retries).toBe(0);
      expect(rLen.stopReason).toBe('length');
      expect(rLen.empty200).toBe(false);
      expect(rLen.infraError).toBe(false);
      expect(lease.snapshot().activeReservedUsd).toBe(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      lease.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildIsolatedChildEnv pins GBRAIN_HOME, strips ambient creds/DB vars, and runGbrainCli redacts URL passwords', () => {
    const keys = [
      'VOYAGE_API_KEY',
      'OPENAI_API_KEY',
      'GBRAIN_HOME',
      'GBRAIN_DATABASE_URL',
      'GBRAIN_DECIDE_SLOTS',
      'TYPESAFE_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY',
      'DATABASE_URL',
    ] as const;
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    for (const k of keys) process.env[k] = ['dummy', k.toLowerCase(), 'val'].join('_');
    try {
      const clean = buildIsolatedChildEnv('/tmp/isolated-home');
      expect(clean.HOME).toBe('/tmp/isolated-home');
      expect(clean.GBRAIN_HOME).toBe('/tmp/isolated-home');
      for (const k of keys) {
        if (k === 'GBRAIN_HOME') continue;
        expect(clean[k]).toBeUndefined();
      }

      const testProxyUrl = ['http://', '127.0.0.1', ':9999', '/v1'].join('');
      const explicit = buildIsolatedChildEnv('/tmp/voyage-home', { VOYAGE_BASE_URL: testProxyUrl });
      expect(explicit.VOYAGE_BASE_URL).toBe(testProxyUrl);
      expect(explicit.GBRAIN_HOME).toBe('/tmp/voyage-home');
      expect(explicit.VOYAGE_API_KEY).toBeUndefined();

      // runGbrainCli must redact basic-auth passwords in thrown error messages
      const secretWord = ['pg', 'secret', '999'].join('_');
      const fakePgUrl = ['postgres://', 'evaluser:', secretWord, '@127.0.0.1:54329/db'].join('');
      let caughtMsg = '';
      try {
        runGbrainCli('/nonexistent-gbrain-dir', '/tmp/isolated-home-err', ['init', '--url', fakePgUrl]);
      } catch (e) {
        caughtMsg = e instanceof Error ? e.message : String(e);
      }
      expect(caughtMsg.length).toBeGreaterThan(0);
      expect(caughtMsg).not.toContain(secretWord);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('gbrain-client allowlists only keyword_candidates_incomplete, rejects unrecognized payloads, and enforces first-hit context cap', () => {
    expect(() =>
      assertNonDegradedVoyageQuery(
        { vectorEnabled: true, degraded: [{ stage: 'keyword_candidates_incomplete', reason: 'candidate_budget' }], expansionApplied: false, rawMeta: {} },
        'ok-task',
      ),
    ).not.toThrow();
    expect(() =>
      assertNonDegradedVoyageQuery(
        { vectorEnabled: true, degraded: [{ stage: 'voyage', reason: 'http_402' }], expansionApplied: false, rawMeta: {} },
        'bad-voyage',
      ),
    ).toThrow(/Silent Voyage degradation/);
    expect(() =>
      assertNonDegradedVoyageQuery(
        { vectorEnabled: true, degraded: ['reranker_skipped' as unknown as { stage?: string }], expansionApplied: false, rawMeta: {} },
        'bad-str',
      ),
    ).toThrow(/Unrecognized Voyage degradation/);
    expect(() => parseGbrainSearchPayload(JSON.stringify({ detail: 'unexpected error shape' }))).toThrow(/Unrecognized GBrain MCP search payload/);

    const huge = formatGbrainHitsToContext([{ rank: 1, slug: 'ev-1', title: null, score: 1, supersededBy: null, chunkText: 'x'.repeat(200) }], 20);
    expect(huge.contextText.length).toBeLessThanOrEqual(60);
  });

  test('retrieval ceiling summary separates history-dependent recall/MRR/inversions from abstention tasks', () => {
    const packets: RetrievalPacketReceipt[] = [
      {
        arm: 'gbrain-v060844-query-voyage',
        taskId: 't1',
        scale: 100,
        densityRegime: 'fixed-relevant',
        family: 'current_fact',
        cutoffSeq: 97,
        cutoffIso: '2026-01-01T00:48:30.000Z',
        query: 'q1',
        hits: [],
        meta: { vectorEnabled: true, degraded: [], expansionApplied: false, rawMeta: {} },
        accessedEventIds: ['ev-1'],
        maxAccessedSeq: 10,
        contextText: 'ev-1',
        contextChars: 4,
        contextEstTokens: 2,
        retrievalLatencyMs: 42,
        voyageQueryEmbedTokens: 20,
        voyageRerankTokens: 300,
        voyageQueryUsd: 0.000016,
        rawResponseSha256: 'abc',
        requiredSourceEventIds: ['ev-1'],
        allRequiredRetrieved: true,
        anyRequiredRetrieved: true,
        top1RequiredRetrieved: true,
        bestRequiredRank: 1,
        reciprocalRank: 1,
        supersessionRankInversion: false,
        disallowedHitCount: 0,
        canaryHitCount: 0,
      },
      {
        arm: 'gbrain-v060844-query-voyage',
        taskId: 't2',
        scale: 100,
        densityRegime: 'fixed-relevant',
        family: 'conflicting_lesson',
        cutoffSeq: 97,
        cutoffIso: '2026-01-01T00:48:30.000Z',
        query: 'q2',
        hits: [],
        meta: { vectorEnabled: true, degraded: [], expansionApplied: false, rawMeta: {} },
        accessedEventIds: ['ev-old', 'ev-2'],
        maxAccessedSeq: 20,
        contextText: 'ev-old ev-2',
        contextChars: 11,
        contextEstTokens: 4,
        retrievalLatencyMs: 88,
        voyageQueryEmbedTokens: 20,
        voyageRerankTokens: 300,
        voyageQueryUsd: 0.000016,
        rawResponseSha256: 'def',
        requiredSourceEventIds: ['ev-2'],
        allRequiredRetrieved: true,
        anyRequiredRetrieved: true,
        top1RequiredRetrieved: false,
        bestRequiredRank: 2,
        reciprocalRank: 0.5,
        supersessionRankInversion: true,
        disallowedHitCount: 0,
        canaryHitCount: 0,
      },
      {
        arm: 'gbrain-v060844-query-voyage',
        taskId: 't3',
        scale: 100,
        densityRegime: 'fixed-relevant',
        family: 'deleted_source',
        cutoffSeq: 97,
        cutoffIso: '2026-01-01T00:48:30.000Z',
        query: 'q3',
        hits: [],
        meta: { vectorEnabled: true, degraded: [], expansionApplied: false, rawMeta: {} },
        accessedEventIds: [],
        maxAccessedSeq: 0,
        contextText: '',
        contextChars: 0,
        contextEstTokens: 0,
        retrievalLatencyMs: 30,
        voyageQueryEmbedTokens: 20,
        voyageRerankTokens: 0,
        voyageQueryUsd: 0.000001,
        rawResponseSha256: 'ghi',
        requiredSourceEventIds: [],
        allRequiredRetrieved: false,
        anyRequiredRetrieved: false,
        top1RequiredRetrieved: false,
        bestRequiredRank: null,
        reciprocalRank: 0,
        supersessionRankInversion: false,
        disallowedHitCount: 0,
        canaryHitCount: 0,
      },
    ];
    const sum = computeRetrievalCeilingSummary(packets, {
      arm: 'gbrain-v060844-query-voyage',
      scale: 100,
      densityRegime: 'fixed-relevant',
    });
    expect(sum.historyDependentN).toBe(2);
    expect(sum.abstentionN).toBe(1);
    expect(sum.allRequiredRecallAt6Pct).toBe(100);
    expect(sum.top1RequiredHitPct).toBe(50);
    expect(sum.mrr).toBe(0.75);
    expect(sum.supersessionRankInversionCount).toBe(1);
    expect(sum.supersessionRankInversionRatePct).toBe(50);
    expect(sum.disallowedHitTotal).toBe(0);
  });

  test('buildIsolatedChildEnv resolves relative and ..-containing homeDir paths to absolute GBRAIN_HOME', () => {
    const relPath = './rel-gbrain-work/../gbrain-home-abs';
    const expectedAbs = resolve(relPath);
    const clean = buildIsolatedChildEnv(relPath);
    expect(clean.HOME).toBe(expectedAbs);
    expect(clean.GBRAIN_HOME).toBe(expectedAbs);
    expect(clean.GBRAIN_HOME?.startsWith('/')).toBe(true);
    expect(clean.GBRAIN_HOME?.includes('..')).toBe(false);
  });

  test('runGbrainCli err.output, runGbrainCliAsync, and WarmGbrainMcpClient exit errors redact URL passwords', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbreal-redact-'));
    try {
      const stubDir = join(tmp, 'stub-gbrain');
      const homeDir = join(tmp, 'home');
      mkdirSync(join(stubDir, 'src'), { recursive: true });
      const secretWord = ['pg', 'pw', 'redact', '777'].join('_');
      const fakeUrl = ['postgres://', 'evaluser:', secretWord, '@127.0.0.1:54329/db'].join('');
      writeFileSync(
        join(stubDir, 'src/cli.ts'),
        'console.log(' + JSON.stringify('stdout url ' + fakeUrl) + ');\n' +
          'console.error(' + JSON.stringify('stderr url ' + fakeUrl) + ');\n' +
          'process.exit(1);\n',
        'utf8',
      );

      let caught: unknown = null;
      try {
        runGbrainCli(stubDir, homeDir, ['init']);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      const errObj = caught as { message: string; stack?: string; stdout?: unknown; stderr?: unknown; output?: unknown };
      expect(errObj.message).not.toContain(secretWord);
      expect(String(errObj.stderr ?? '')).not.toContain(secretWord);
      expect(String(errObj.stdout ?? '')).not.toContain(secretWord);
      expect(JSON.stringify(errObj.output ?? [])).not.toContain(secretWord);
      expect(JSON.stringify(errObj.output ?? [])).toContain('***');

      const asyncRes = await runGbrainCliAsync(stubDir, homeDir, ['init']);
      expect(asyncRes.exitCode).toBe(1);
      expect(asyncRes.stdout).not.toContain(secretWord);
      expect(asyncRes.stderr).not.toContain(secretWord);
      expect(asyncRes.stderr).toContain('***');

      const mcp = new WarmGbrainMcpClient(stubDir, homeDir);
      let mcpErrMsg = '';
      try {
        await mcp.start();
      } catch (e) {
        mcpErrMsg = e instanceof Error ? e.message : String(e);
      }
      expect(mcpErrMsg.length).toBeGreaterThan(0);
      expect(mcpErrMsg).not.toContain(secretWord);
      expect(mcpErrMsg).toContain('***');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('executeLeasedModelCall aborts stalled response body reads and charges SQLite lease fail-closed', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbreal-stall-'));
    const savedOpenAi = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = ['dummy', 'openai', 'stall', 'key'].join('_');
    const lease = new AtomicFailClosedLease({
      leaseId: 'gbreal-test-stall',
      leaseCeilingUsd: 5.0,
      statePath: join(tmp, 'lease.sqlite'),
    });
    try {
      let signalAborted = false;
      const stallingFetcher = async (_url: string, init: RequestInit): Promise<Response> => {
        init.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        return {
          ok: true,
          status: 200,
          text: () => new Promise<string>(() => {}),
        } as unknown as Response;
      };

      const res = await executeLeasedModelCall({
        lease,
        callId: 'stall-body-1',
        cellKey: 'test',
        model: 'openai/gpt-6.3-astra',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxRetries: 0,
        retryDelayMs: 1,
        timeoutMs: 40,
        fetcher: stallingFetcher,
      });

      expect(signalAborted).toBe(true);
      expect(res.infraError).toBe(true);
      expect(res.infraErrorCode).toBe('AbortError');
      const snap = lease.snapshot();
      expect(snap.activeReservedUsd).toBe(0);
      expect(snap.settledActualUsd).toBeGreaterThan(0);
    } finally {
      lease.close();
      if (savedOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAi;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

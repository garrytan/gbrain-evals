/**
 * Offline unit tests for GBREAL-279732 real-GBrain scaling harness.
 * Zero network calls, zero Docker/PG dependencies, $0.00 API spend.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIsolatedChildEnv } from '../../eval/suites/gbreal-scale/gbrain-client.ts';
import {
  JSON_PARSE_FAILED_TOKEN,
  computeModelCallCostUsd,
  executeLeasedModelCall,
  parseStructuredAnswer,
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

  test('buildIsolatedChildEnv strips ambient LLM and Voyage keys unless explicitly passed', () => {
    const prevV = process.env.VOYAGE_API_KEY;
    const prevO = process.env.OPENAI_API_KEY;
    process.env.VOYAGE_API_KEY = ['dummy', 'voyage', 'ambient'].join('_');
    process.env.OPENAI_API_KEY = ['dummy', 'openai', 'ambient'].join('_');
    try {
      const clean = buildIsolatedChildEnv('/tmp/isolated-home');
      expect(clean.HOME).toBe('/tmp/isolated-home');
      expect(clean.VOYAGE_API_KEY).toBeUndefined();
      expect(clean.OPENAI_API_KEY).toBeUndefined();

      const testProxyUrl = ['http://', '127.0.0.1', ':9999', '/v1'].join('');
      const explicit = buildIsolatedChildEnv('/tmp/voyage-home', { VOYAGE_BASE_URL: testProxyUrl });
      expect(explicit.VOYAGE_BASE_URL).toBe(testProxyUrl);
      expect(explicit.VOYAGE_API_KEY).toBeUndefined();
    } finally {
      if (prevV === undefined) delete process.env.VOYAGE_API_KEY;
      else process.env.VOYAGE_API_KEY = prevV;
      if (prevO === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevO;
    }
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
});

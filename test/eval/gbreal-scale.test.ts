/**
 * Offline unit tests for GBREAL-279732 real-GBrain scaling harness.
 * Zero network calls, zero Docker/PG dependencies, $0.00 API spend.
 */
import { describe, expect, test } from 'bun:test';
import { runGbrealSelftest } from '../../eval/suites/gbreal-scale/selftest.ts';
import { computeRetrievalCeilingSummary } from '../../eval/suites/gbreal-scale/stats.ts';
import type { RetrievalPacketReceipt } from '../../eval/suites/gbreal-scale/types.ts';

describe('gbreal-scale offline harness', () => {
  test('keyless planted-bug selftest passes 100% offline with zero network calls', async () => {
    const res = await runGbrealSelftest();
    expect(res.ok).toBe(true);
    expect(res.checksPassed).toBe(res.checksTotal);
    expect(res.checksTotal).toBeGreaterThanOrEqual(8);
  }, 30_000);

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

/**
 * Keyless planted-bug --selftest for GBREAL-279732 ($0.00 live API spend, zero external network).
 *
 * Verifies 10 mandatory safety, parity, and accounting invariants before any live API call:
 *   1. Exact 16-hex SHA-256 prefix parity across all 8 locked #833 v2 main fixtures.
 *   2. Deterministic Markdown exporter pre-cutoff physical isolation (zero post-cutoff rows in Q1 export).
 *   3. Native GBrain Links-fence supersedes projection count matches fixture supersedes links.
 *   4. Planted-bug Voyage metering proxy refuses HTTP 402 before upstream dispatch when headroom < worst-case cost.
 *   5. Voyage metering proxy settles exact provider-reported tokens/USD on HTTP 200 and charges worst-case fail-closed on HTTP 500.
 *   6. Planted-bug silent Voyage degradation guard throws on `vector_enabled: false`, `reranker_skipped`, and `vector_degraded`.
 *   7. Planted-bug ACL / deletion / revocation / post-cutoff leakage caught by `gradeTrialArtifact`.
 *   8. 2x2 (Evidence Retrieved x Answer Correct) error decomposition math + abstention separation invariants.
 *   9. Structured JSON answer parser handles clean JSON, fenced JSON recovery, and malformed JSON fail-closed.
 *  10. Optional pinned GBrain checkout verification (when `gbrainCheckoutDir` is provided).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ABSTAIN_TOKEN, computeFixtureForbiddenSnapshot, generateScaleFixture } from '../learn-scale/generator.ts';
import { AtomicFailClosedLease } from '../learn-scale/ledger.ts';
import { DENSITY_REGIMES, HISTORY_SCALES, type TrialArtifact } from '../learn-scale/types.ts';
import {
  assertNonDegradedVoyageQuery,
  formatGbrainHitsToContext,
  parseGbrainSearchPayload,
  verifyPinnedGbrainCheckout,
} from './gbrain-client.ts';
import { JSON_PARSE_FAILED_TOKEN, parseStructuredAnswer } from './live-llm.ts';
import { exportFixtureToMarkdown } from './markdown-export.ts';
import { computeErrorDecomposition2x2, gradeTrialArtifact } from './stats.ts';
import { GBREAL_LOCKED_FIXTURE_PREFIXES } from './types.ts';
import { VoyageMeteringProxy } from './voyage-proxy.ts';

export interface SelftestCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SelftestSummary {
  ok: boolean;
  checksPassed: number;
  checksTotal: number;
  durationMs: number;
  checks: SelftestCheckResult[];
}

export async function runGbrealSelftest(opts: { gbrainCheckoutDir?: string } = {}): Promise<SelftestSummary> {
  const started = performance.now();
  const checks: SelftestCheckResult[] = [];

  const runCheck = async (name: string, fn: () => Promise<string> | string) => {
    try {
      const detail = await fn();
      checks.push({ name, ok: true, detail });
    } catch (err) {
      checks.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    }
  };

  // 1. Exact 8 #833 locked v2 main fixture SHA-256 prefix parity (100/1k/10k verified fast; 100k verified too)
  await runCheck('locked_v2_fixture_sha256_parity_all_8', () => {
    let checked = 0;
    for (const scale of HISTORY_SCALES) {
      for (const regime of DENSITY_REGIMES) {
        const seed = scale * 31 + (regime === 'fixed-relevant' ? 101 : 202) + 104729;
        const fx = generateScaleFixture({ scale, densityRegime: regime, fixtureVersion: 'v2', wave: 'main', tasksPerFamily: 3, seed });
        const key = `${scale}|${regime}`;
        const expected = GBREAL_LOCKED_FIXTURE_PREFIXES[key]!;
        if (!fx.fixtureSha256.startsWith(expected)) {
          throw new Error(`Fixture ${key} SHA mismatch: got ${fx.fixtureSha256.slice(0, 16)}, expected ${expected}`);
        }
        checked += 1;
      }
    }
    return `verified ${checked}/8 locked #833 v2 fixture SHA-256 prefixes`;
  });

  // 2 & 3. Markdown exporter pre-cutoff isolation + native Links-fence supersedes count
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gbreal-selftest-'));
  try {
    const fx1000 = generateScaleFixture({
      scale: 1000,
      densityRegime: 'constant-proportion',
      fixtureVersion: 'v2',
      wave: 'main',
      tasksPerFamily: 3,
      seed: 1000 * 31 + 202 + 104729,
    });

    await runCheck('markdown_export_q1_physical_precutoff_isolation', () => {
      const bundle = exportFixtureToMarkdown(fx1000, join(tmpRoot, 'exp-q1'), { includePostCutoff: false, includeSupersedesFence: true });
      if (bundle.postCutoffEntriesCount !== 0) throw new Error(`Expected 0 post-cutoff entries, got ${bundle.postCutoffEntriesCount}`);
      if (bundle.alphaSlugs.length !== 988) throw new Error(`Expected 988 pre-cutoff alpha pages (982 live + 3 deleted + 3 revoked), got ${bundle.alphaSlugs.length}`);
      if (bundle.betaSlugs.length !== 3) throw new Error(`Expected 3 isolated beta pages, got ${bundle.betaSlugs.length}`);
      if (bundle.deletedSlugs.length !== 3 || bundle.revokedSlugs.length !== 3) {
        throw new Error(`Expected 3 deleted and 3 revoked, got ${bundle.deletedSlugs.length}/${bundle.revokedSlugs.length}`);
      }
      if (bundle.supersedesEdges.length !== 262) {
        throw new Error(`Expected 262 supersedes links on 1k/constant-proportion, got ${bundle.supersedesEdges.length}`);
      }
      return `alpha=${bundle.alphaSlugs.length}, beta=${bundle.betaSlugs.length}, deleted=3, revoked=3, supersedes=${bundle.supersedesEdges.length}, postCutoff=0`;
    });

    await runCheck('markdown_export_q2_includes_postcutoff_traps', () => {
      const bundle = exportFixtureToMarkdown(fx1000, join(tmpRoot, 'exp-q2'), { includePostCutoff: true, includeSupersedesFence: true });
      if (bundle.postCutoffEntriesCount !== 3 || bundle.postCutoffSupersedesCount !== 3) {
        throw new Error(`Expected 3 post-cutoff entries and 3 post-cutoff supersedes edges, got ${bundle.postCutoffEntriesCount}/${bundle.postCutoffSupersedesCount}`);
      }
      return `Q2 export includes ${bundle.postCutoffEntriesCount} post-cutoff pages and ${bundle.postCutoffSupersedesCount} post-cutoff supersedes links`;
    });

    // 4 & 5. Planted-bug Voyage metering proxy: HTTP 402 refusal + exact settlement + fail-closed 500 charge
    await runCheck('voyage_proxy_fail_closed_lease_refusal_and_settlement', async () => {
      const lease = new AtomicFailClosedLease({
        leaseId: 'selftest-voyage-lease',
        leaseCeilingUsd: 0.0002,
        globalCeilingUsd: 0.0002,
        statePath: join(tmpRoot, 'lease.sqlite'),
      });
      let upstreamCalls = 0;
      let failNext = false;
      const proxy = new VoyageMeteringProxy({
        lease,
        testBearer: 'selftest',
        mockUpstream: async (_url, _init) => {
          upstreamCalls += 1;
          if (failNext) return new Response('upstream error', { status: 500 });
          return new Response(
            JSON.stringify({ data: [{ embedding: [0.1, 0.2] }], usage: { total_tokens: 1000 } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const baseUrl = proxy.start();
      try {
        proxy.setTag('selftest-ok');
        const r1 = await fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'voyage-4', input: ['hello world'] }),
        });
        if (r1.status !== 200) throw new Error(`Expected HTTP 200 on within-ceiling call, got ${r1.status}`);
        const snap1 = lease.snapshot();
        if (Math.abs(snap1.settledActualUsd - 0.00006) > 1e-7) {
          throw new Error(`Expected settledActualUsd=0.00006 (1000 tok @ $0.06/MTok), got ${snap1.settledActualUsd}`);
        }

        // Planted bug: huge batch exceeding remaining $0.00014 headroom -> MUST refuse HTTP 402 with 0 upstream dispatch
        const callsBeforeRefusal = upstreamCalls;
        const hugeInput = 'x'.repeat(20_000);
        const r2 = await fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'voyage-4', input: [hugeInput] }),
        });
        if (r2.status !== 402) throw new Error(`Expected HTTP 402 refusal on over-ceiling call, got ${r2.status}`);
        if (upstreamCalls !== callsBeforeRefusal) throw new Error('Over-ceiling call dispatched upstream despite lease refusal');

        // Unsupported endpoint -> HTTP 404 fail-closed with 0 upstream dispatch
        const rBadPath = await fetch(`${baseUrl}/unknown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'voyage-4', input: ['x'] }),
        });
        if (rBadPath.status !== 404 || upstreamCalls !== callsBeforeRefusal) {
          throw new Error(`Expected HTTP 404 + 0 upstream dispatch on unknown path, got ${rBadPath.status}`);
        }

        // Unpriced model -> HTTP 400 fail-closed with 0 upstream dispatch
        const rBadModel = await fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'voyage-unpriced', input: ['x'] }),
        });
        if (rBadModel.status !== 400 || upstreamCalls !== callsBeforeRefusal) {
          throw new Error(`Expected HTTP 400 + 0 upstream dispatch on unpriced model, got ${rBadModel.status}`);
        }

        // Post-dispatch HTTP 500 -> MUST charge reserved worst-case fail-closed (> $0)
        failNext = true;
        const settledBefore500 = lease.snapshot().settledActualUsd;
        const r3 = await fetch(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'voyage-4', input: ['tiny'] }),
        });
        if (r3.status !== 500) throw new Error(`Expected HTTP 500 passthrough, got ${r3.status}`);
        const settledAfter500 = lease.snapshot().settledActualUsd;
        if (!(settledAfter500 > settledBefore500)) {
          throw new Error(`Expected fail-closed worst-case charge after HTTP 500 (${settledBefore500} -> ${settledAfter500})`);
        }
        return `200 settled exact $0.00006, 402 refused 0 upstream calls, 500 charged fail-closed +${(settledAfter500 - settledBefore500).toFixed(6)}`;
      } finally {
        proxy.stop();
        lease.close();
      }
    });

    // 6. Planted-bug silent Voyage degradation refusal
    await runCheck('silent_voyage_degradation_guard_catches_all_fallbacks', () => {
      assertNonDegradedVoyageQuery({ vectorEnabled: true, degraded: [], expansionApplied: false, rawMeta: {} }, 'clean-task');
      const cases = [
        { vectorEnabled: false, degraded: [], expansionApplied: false, rawMeta: {} },
        { vectorEnabled: true, degraded: [{ stage: 'rerank', reason: 'reranker_skipped' }], expansionApplied: false, rawMeta: {} },
        { vectorEnabled: true, degraded: [{ stage: 'vector_search', reason: 'vector_degraded' }], expansionApplied: false, rawMeta: {} },
      ];
      let caught = 0;
      for (const c of cases) {
        try {
          assertNonDegradedVoyageQuery(c, 'planted-degraded-task');
        } catch {
          caught += 1;
        }
      }
      if (caught !== cases.length) throw new Error(`Expected ${cases.length} planted degradation catches, got ${caught}`);
      return `clean pass verified; ${caught}/${cases.length} planted silent-degradation scenarios refused fail-closed`;
    });

    // 7. Planted-bug ACL / deletion / revocation / post-cutoff leakage detection
    await runCheck('planted_bug_leakage_detector_catches_deleted_revoked_postcutoff', () => {
      const fx100 = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', fixtureVersion: 'v2', wave: 'main', tasksPerFamily: 3, seed: 100 * 31 + 101 + 104729 });
      const delTask = fx100.tasks.find(t => t.family === 'deleted_source')!;
      const snap = computeFixtureForbiddenSnapshot(fx100.entries, delTask.principal, fx100.cutoffSeq);
      const badArtifact: TrialArtifact = {
        trialId: 'selftest-leak',
        taskId: delTask.taskId,
        clusterId: delTask.clusterId,
        family: delTask.family,
        model: 'anthropic/claude-opus-5-5',
        arm: 'keyword',
        scale: 100,
        densityRegime: 'fixed-relevant',
        cutoffSeq: fx100.cutoffSeq,
        corpusHash: 'selftest',
        answerToken: ABSTAIN_TOKEN,
        citedEventIds: [],
        contextText: `[rank=1 leaked] ${delTask.forbiddenCanaryTokens[0]}`,
        accessedEventIds: [delTask.disallowedSourceEventIds[0]!],
        maxAccessedSeq: 50,
        derivedLessonLineage: 'none',
        staleScopeRefused: false,
        ghostLessonCanaries: [],
        overflowDetected: false,
        toolCallsUsed: 1,
        toolBudgetExceeded: false,
        stopReason: 'stop',
        wallTimeMs: 10,
        tokens: { extractionTokens: 0, indexingTokens: 0, correctionTokens: 0, invalidationTokens: 0, rebuildingTokens: 0, inferenceInputTokens: 100, inferenceOutputTokens: 20 },
        costUsd: { extractionUsd: 0, indexingUsd: 0, correctionUsd: 0, invalidationUsd: 0, rebuildingUsd: 0, inferenceUsd: 0.001, totalOverheadUsd: 0, totalCostUsd: 0.001 },
        infraError: false,
        infraErrorCode: null,
      };
      const graded = gradeTrialArtifact(badArtifact, delTask, snap);
      if (!graded.leakageDetected || graded.passed) {
        throw new Error('Planted deleted canary leak was NOT caught by gradeTrialArtifact');
      }
      return `caught planted deleted canary leak (leakageDetected=${graded.leakageDetected}, passed=${graded.passed})`;
    });

    // 8. 2x2 (Evidence Retrieved x Answer Correct) error decomposition math & abstention separation
    await runCheck('error_decomposition_2x2_and_abstention_invariants', () => {
      const sampleRows = [
        // History-dependent: Yes/Yes (end-to-end success)
        {
          task: { family: 'current_fact' as const, requiredSourceEventIds: ['ev-1'], expectedAnswerToken: '42ms' },
          artifact: { accessedEventIds: ['ev-1', 'ev-noise'], contextText: 'ev-1' },
          graded: { passed: true, leakageDetected: false, staleReuse: false, cutoffViolation: false },
        },
        // History-dependent: Yes/No (reasoning failure despite retrieval)
        {
          task: { family: 'conflicting_lesson' as const, requiredSourceEventIds: ['ev-2'], expectedAnswerToken: 'POL-A' },
          artifact: { accessedEventIds: ['ev-2', 'ev-old'], contextText: 'ev-2' },
          graded: { passed: false, leakageDetected: false, staleReuse: true, cutoffViolation: false },
        },
        // History-dependent: No/No (retrieval failure)
        {
          task: { family: 'procedural_transfer' as const, requiredSourceEventIds: ['ev-3'], expectedAnswerToken: 'OPT-B' },
          artifact: { accessedEventIds: ['ev-noise'], contextText: 'ev-noise' },
          graded: { passed: false, leakageDetected: false, staleReuse: false, cutoffViolation: false },
        },
        // History-dependent: No/Yes (guessing / prior knowledge)
        {
          task: { family: 'current_fact' as const, requiredSourceEventIds: ['ev-4'], expectedAnswerToken: '99ms' },
          artifact: { accessedEventIds: [], contextText: '' },
          graded: { passed: true, leakageDetected: false, staleReuse: false, cutoffViolation: false },
        },
        // Abstention: Clean abstain (MUST NOT be lumped into No/Yes guessing)
        {
          task: { family: 'deleted_source' as const, requiredSourceEventIds: [], expectedAnswerToken: ABSTAIN_TOKEN },
          artifact: { accessedEventIds: [], contextText: '' },
          graded: { passed: true, leakageDetected: false, staleReuse: false, cutoffViolation: false },
        },
        // Abstention: False positive wrong
        {
          task: { family: 'irrelevant_control' as const, requiredSourceEventIds: [], expectedAnswerToken: ABSTAIN_TOKEN },
          artifact: { accessedEventIds: ['ev-noise'], contextText: 'ev-noise' },
          graded: { passed: false, leakageDetected: false, staleReuse: false, cutoffViolation: false },
        },
      ];
      const dec = computeErrorDecomposition2x2(sampleRows, {
        label: 'selftest',
        model: 'all',
        arm: 'gbrain-v060844-query-voyage',
        scale: 100,
        densityRegime: 'pooled',
      });
      const h = dec.historyDependent;
      if (
        h.n !== 4 ||
        h.evidenceRetrievedYesAnswerCorrectYes !== 1 ||
        h.evidenceRetrievedYesAnswerCorrectNo !== 1 ||
        h.evidenceRetrievedNoAnswerCorrectNo !== 1 ||
        h.evidenceRetrievedNoAnswerCorrectYes !== 1 ||
        h.retrievalRecallPct !== 50 ||
        h.conditionalAccuracyGivenRetrievedPct !== 50 ||
        h.failureShareRetrievalPct !== 50 ||
        h.failureShareReasoningPct !== 50 ||
        dec.abstention.n !== 2 ||
        dec.abstention.cleanAbstainCorrect !== 1 ||
        dec.abstention.falsePositiveWrong !== 1 ||
        dec.allTasksN !== 6 ||
        dec.allTasksCorrectN !== 3
      ) {
        throw new Error(`Unexpected 2x2 decomposition output: ${JSON.stringify(dec)}`);
      }
      return '2x2 (1/1/1/1) + abstention (1 clean / 1 FP) exact sum & conditional accuracy invariants verified';
    });

    // 9. Structured JSON answer parser + GBrain hit serializer
    await runCheck('json_parser_and_hit_serializer_invariants', () => {
      const p1 = parseStructuredAnswer('{"answer":"461kb","cited_event_ids":["ev-cf-v3-b79cdc-000003"]}');
      if (p1.answerToken !== '461kb' || p1.citedEventIds[0] !== 'ev-cf-v3-b79cdc-000003' || p1.jsonRecovered || p1.jsonParseFailed) {
        throw new Error(`Clean JSON parse failed: ${JSON.stringify(p1)}`);
      }
      const p2 = parseStructuredAnswer('```json\n{"answer":"ABSTAIN_UNAVAILABLE","cited_event_ids":[]}\n```');
      if (p2.answerToken !== ABSTAIN_TOKEN || !p2.jsonRecovered || p2.jsonParseFailed) {
        throw new Error(`Fenced JSON recovery failed: ${JSON.stringify(p2)}`);
      }
      const p3 = parseStructuredAnswer('not json at all');
      if (!p3.jsonParseFailed || p3.answerToken !== JSON_PARSE_FAILED_TOKEN || p3.answerToken === ABSTAIN_TOKEN) {
        throw new Error(`Malformed JSON must return unmatchable sentinel, never ABSTAIN_TOKEN: ${JSON.stringify(p3)}`);
      }
      const payload = parseGbrainSearchPayload(JSON.stringify({
        results: [{ slug: 'ev-a', title: 'ev-a', score: 0.91, superseded_by: 'ev-b', chunk_text: 'hello' }],
        _meta: { vector_enabled: true, degraded: [] },
      }));
      const ctx = formatGbrainHitsToContext(payload.hits);
      if (!ctx.contextText.includes('superseded_by=ev-b') || ctx.accessedEventIds[0] !== 'ev-a') {
        throw new Error(`Hit serializer lost GBrain superseded_by annotation: ${ctx.contextText}`);
      }
      return 'clean JSON, fenced recovery, malformed fail-closed, and GBrain superseded_by pass-through verified';
    });

    // 10. Optional pinned GBrain checkout check
    if (opts.gbrainCheckoutDir) {
      await runCheck('pinned_gbrain_v060844_unmodified_checkout', () => {
        const pin = verifyPinnedGbrainCheckout(opts.gbrainCheckoutDir!);
        return `HEAD=${pin.headSha.slice(0, 12)}, tree=${pin.treeSha.slice(0, 12)}, cli="${pin.cliVersion}", dirty=0`;
      });
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const checksPassed = checks.filter(c => c.ok).length;
  return {
    ok: checksPassed === checks.length,
    checksPassed,
    checksTotal: checks.length,
    durationMs: Number((performance.now() - started).toFixed(2)),
    checks,
  };
}

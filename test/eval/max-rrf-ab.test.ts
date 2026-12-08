// Value: protects=ossgb-1206 #4 (GST-5403) 4-arm MAX-RRF + reranker paired retrieval harness invariants; fails_when=silent reranker fallback fails open instead of exit-3 abort, knobsHash aliases legacy_sum and max_rrf, frozen query expansions drift across Arms 2-4, Particle/suspended models bypass allowlist, live mode runs without a granted Stage-0 window cap <=$25, McNemar runs on non-binary values, or keyless A/A replicate diverges from 0.000; seam=eval/runner/max-rrf-ab.ts + gbrain PGLiteEngine + hybridSearch + knobsHash; why_new=first 4-arm MAX-RRF vs legacy_sum + reranker ON/OFF paired retrieval gate on gbrain v0.60.814.0; no_claim=live Voyage/Gemini retrieval lift (verified separately by live Stage-0 smoke and Phase 2 confirmation)

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PGLiteEngine } from 'gbrain/pglite-engine';
import type { HybridSearchMeta, SearchResult } from 'gbrain/types';
import { knobsHash } from '../../node_modules/gbrain/src/core/search/mode.ts';
import {
  ARM_IDS,
  ARM_SPECS,
  ALL_EXECUTION_ARMS,
  CACHE_ISOLATION_ABORT_CODE,
  CHECKPOINT_BATCH_EXIT_CODE,
  CONTRAST_DEFINITIONS,
  DEFAULT_FETCH_LIMIT,
  EXPANSION_PARITY_ABORT_CODE,
  FAIL_CLOSED_EXIT_CODE,
  MAX_RRF_AB_DEFAULT_EXPANSION_MODEL,
  RERANKER_FAIL_OPEN_ABORT_CODE,
  SELFTEST_FAULT_IDS,
  CacheIsolationAbortError,
  ExpansionParityAbortError,
  RerankerFailOpenAbortError,
  assertExpansionModelAllowed,
  assertPageImported,
  assertRerankContract,
  assertSafeExternalOutputPaths,
  buildKeylessSyntheticCorpus,
  computeAaNoiseFloor,
  computeActivationReport,
  computeContrastSuite,
  assertLedgerCoversAssembledRun,
  computeCountedDecisions,
  isRegisteredFullConfirmationManifest,
  REGISTERED_BLM_DATASET_SHA256,
  REGISTERED_LME_DATASET_SHA256,
  verifyCollectionReceiptForAssembly,
  evaluateStage0Verdict,
  exactClusterSignFlipP,
  generateLiveFrozenExpansions,
  isProtectedExistingOutputDir,
  loadBitterLessonBundle,
  loadFrozenExpansionsFile,
  loadLongMemEvalSBundle,
  parseCliArgs,
  pinAndVerifyArmConfig,
  MAX_RRF_AB_COUNTED_HANDOFF_SCHEMA,
  MAX_RRF_AB_REPORT_SCHEMA,
  renderSummaryMarkdown,
  resolveLiveVoyageBaseUrl,
  runBundleSnapshotIsolated,
  runMaxRrfAb,
  runR152Selftest,
  scoreRetrievedSessions,
  summarizeArmRows,
  summarizeFullBudgetRun,
  verifyFrozenExpansionReplay,
  verifyKnobsHashIsolation,
  type ExecutionArmId,
  type MaxRrfAbReport,
  type MaxRrfAbReportV1,
  type PerQuestionArmRow,
} from '../../eval/runner/max-rrf-ab.ts';
import { BudgetRun, initLedger, installPaidRequestGuard } from '../../eval/runner/budget-ledger.ts';
import { PaidArmRefusal, WindowRefusal } from '../../eval/runner/paid-arm.ts';
import { validateReceipt } from '../../eval/runner/receipt.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function fakeResult(slug: string, rerankScore?: number): SearchResult {
  return {
    page_id: 1,
    slug,
    title: slug,
    type: 'chat',
    score: 0.5,
    chunk_text: 'snippet',
    chunk_index: 0,
    chunk_source: 'compiled_truth',
    chunk_id: 1,
    stale: false,
    ...(rerankScore !== undefined ? { rerank_score: rerankScore } : {}),
  };
}

function fakeMeta(overrides: Record<string, unknown> = {}): HybridSearchMeta {
  return {
    mode: 'balanced',
    subquery_fusion: 'legacy_sum',
    expansion_applied: false,
    degraded: [],
    ...overrides,
  } as unknown as HybridSearchMeta;
}

describe('max-rrf-ab 4-arm matrix & contracts', () => {
  test('defines exact 4 primary arms plus Arm 1 A/A replicate and 3 primary contrasts', () => {
    expect([...ARM_IDS]).toEqual([
      'arm1_shipped_baseline',
      'arm2_max_rrf_rerank',
      'arm3_max_rrf_no_rerank',
      'arm4_legacy_sum_rerank',
    ]);
    expect(ALL_EXECUTION_ARMS).toHaveLength(5);

    expect(ARM_SPECS.arm1_shipped_baseline).toMatchObject({
      expansion: false,
      subquery_fusion: 'legacy_sum',
      rerank: true,
      reranker_model: 'voyage:rerank-3-lite',
    });
    expect(ARM_SPECS.arm2_max_rrf_rerank).toMatchObject({
      expansion: true,
      subquery_fusion: 'max_rrf',
      rerank: true,
      reranker_model: 'voyage:rerank-3-lite',
    });
    expect(ARM_SPECS.arm3_max_rrf_no_rerank).toMatchObject({
      expansion: true,
      subquery_fusion: 'max_rrf',
      rerank: false,
      reranker_model: null,
    });
    expect(ARM_SPECS.arm4_legacy_sum_rerank).toMatchObject({
      expansion: true,
      subquery_fusion: 'legacy_sum',
      rerank: true,
      reranker_model: 'voyage:rerank-3-lite',
    });

    const primary = CONTRAST_DEFINITIONS.filter(c => c.primary).map(c => c.id);
    expect(primary).toEqual(['arm2_vs_arm1', 'arm2_vs_arm4', 'arm3_vs_arm2']);
  });

  test('model allowlist enforces frontier default and blocks Particle, suspended, and Haiku/Sonnet models', () => {
    expect(() => assertExpansionModelAllowed(MAX_RRF_AB_DEFAULT_EXPANSION_MODEL)).not.toThrow();
    expect(() => assertExpansionModelAllowed('anthropic:claude-opus-5-5')).not.toThrow();
    expect(() => assertExpansionModelAllowed('particle:particle-1')).toThrow(PaidArmRefusal);
    expect(() => assertExpansionModelAllowed('openai:gpt-4o')).toThrow(PaidArmRefusal);
    expect(() => assertExpansionModelAllowed('openai:gpt-4o-mini')).toThrow(PaidArmRefusal);
    expect(() => assertExpansionModelAllowed('openai:gpt-5.4-mini')).toThrow(PaidArmRefusal);
    expect(() => assertExpansionModelAllowed('anthropic:claude-haiku-5-5')).toThrow(PaidArmRefusal);
    expect(() => assertExpansionModelAllowed('anthropic:claude-sonnet-5-5')).toThrow(PaidArmRefusal);
  });
});

describe('Invariant 1: fail-closed reranker fallback detection', () => {
  test('passes when every returned candidate carries finite rerank_score and no degraded stage', () => {
    const res = assertRerankContract(
      'arm2_max_rrf_rerank',
      'q-1',
      [fakeResult('chat/s1', 0.91), fakeResult('chat/s2', 0.62)],
      fakeMeta({ degraded: [] }),
      DEFAULT_FETCH_LIMIT,
    );
    expect(res).toEqual({ scoredCount: 2, totalCount: 2, degradedStages: [] });
  });

  test('aborts with exit 3 on rerank_failed, reranker_skipped, rerank_passthrough, or rerank_gate skip', () => {
    for (const stage of ['rerank_failed', 'reranker_skipped', 'rerank_passthrough'] as const) {
      let caught: unknown;
      try {
        assertRerankContract(
          'arm1_shipped_baseline',
          'q-fail',
          [fakeResult('chat/s1', 0.8)],
          fakeMeta({ degraded: [{ stage, reason: 'simulated' }] }),
          DEFAULT_FETCH_LIMIT,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RerankerFailOpenAbortError);
      const e = caught as RerankerFailOpenAbortError;
      expect(e.exitCode).toBe(FAIL_CLOSED_EXIT_CODE);
      expect(e.code).toBe(RERANKER_FAIL_OPEN_ABORT_CODE);
      expect(e.reason).toContain(stage);
    }

    expect(() =>
      assertRerankContract(
        'arm2_max_rrf_rerank',
        'q-gate-skip',
        [fakeResult('chat/s1', 0.8)],
        fakeMeta({ rerank_gate: { skipped: true } }),
        DEFAULT_FETCH_LIMIT,
      ),
    ).toThrow(RerankerFailOpenAbortError);
  });

  test('aborts with exit 3 when any reranker-ON candidate in the head lacks rerank_score (including 4/5 partial)', () => {
    expect(() =>
      assertRerankContract(
        'arm4_legacy_sum_rerank',
        'q-missing',
        [fakeResult('chat/s1', 0.8), fakeResult('chat/s2')],
        fakeMeta({ degraded: [] }),
        DEFAULT_FETCH_LIMIT,
      ),
    ).toThrow(RerankerFailOpenAbortError);

    expect(() =>
      assertRerankContract(
        'arm2_max_rrf_rerank',
        'q-partial-4-of-5',
        [
          fakeResult('chat/s1', 0.9),
          fakeResult('chat/s2', 0.8),
          fakeResult('chat/s3', 0.7),
          fakeResult('chat/s4', 0.6),
          fakeResult('chat/s5'),
        ],
        fakeMeta({ degraded: [] }),
        DEFAULT_FETCH_LIMIT,
      ),
    ).toThrow(RerankerFailOpenAbortError);
  });

  test('Arm 3 (rerank OFF) accepts unscored rows and aborts if rerank_score unexpectedly leaks in', () => {
    const ok = assertRerankContract(
      'arm3_max_rrf_no_rerank',
      'q-off',
      [fakeResult('chat/s1'), fakeResult('chat/s2')],
      fakeMeta({ degraded: [] }),
      DEFAULT_FETCH_LIMIT,
    );
    expect(ok).toEqual({ scoredCount: 0, totalCount: 2, degradedStages: [] });

    expect(() =>
      assertRerankContract(
        'arm3_max_rrf_no_rerank',
        'q-leak',
        [fakeResult('chat/s1', 0.99)],
        fakeMeta({ degraded: [] }),
        DEFAULT_FETCH_LIMIT,
      ),
    ).toThrow(RerankerFailOpenAbortError);
  });
});

describe('Invariant 2: knobsHash & query-cache isolation', () => {
  test('real gbrain knobsHash separates all 4 primary arms and isolates max_rrf vs legacy_sum', () => {
    const iso = verifyKnobsHashIsolation({ fetchLimit: DEFAULT_FETCH_LIMIT });
    expect(iso.verified).toBe(true);
    expect(iso.unique_primary_arm_hashes).toBe(4);
    expect(iso.cache_on_hashes.arm2_max_rrf_rerank).not.toBe(iso.cache_on_hashes.arm4_legacy_sum_rerank);
    expect(iso.cache_off_hashes.arm2_max_rrf_rerank).not.toBe(iso.cache_off_hashes.arm4_legacy_sum_rerank);
    expect(iso.cache_off_hashes.arm1_shipped_baseline).toBe(iso.cache_off_hashes.arm1_aa_replicate);
  });

  test('aborts fail-closed with exit 3 if max_rrf collides with legacy_sum hash', () => {
    let caught: unknown;
    try {
      verifyKnobsHashIsolation({
        fetchLimit: DEFAULT_FETCH_LIMIT,
        hashFn: (knobs, ctx) => knobsHash({ ...knobs, subquery_fusion: 'legacy_sum' }, ctx),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CacheIsolationAbortError);
    expect((caught as CacheIsolationAbortError).exitCode).toBe(FAIL_CLOSED_EXIT_CODE);
    expect((caught as CacheIsolationAbortError).code).toBe(CACHE_ISOLATION_ABORT_CODE);
  });

  test('pinAndVerifyArmConfig pins exact DB knobs on PGLiteEngine for Arm 2 and Arm 4', async () => {
    const iso = verifyKnobsHashIsolation({ fetchLimit: DEFAULT_FETCH_LIMIT });
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    try {
      const h2 = await pinAndVerifyArmConfig(engine, 'arm2_max_rrf_rerank', DEFAULT_FETCH_LIMIT, iso.cache_off_hashes.arm2_max_rrf_rerank);
      expect(h2.actualHash).toBe(iso.cache_off_hashes.arm2_max_rrf_rerank);
      expect(h2.resolved.subquery_fusion).toBe('max_rrf');
      const h4 = await pinAndVerifyArmConfig(engine, 'arm4_legacy_sum_rerank', DEFAULT_FETCH_LIMIT, iso.cache_off_hashes.arm4_legacy_sum_rerank);
      expect(h4.actualHash).toBe(iso.cache_off_hashes.arm4_legacy_sum_rerank);
      expect(h4.resolved.subquery_fusion).toBe('legacy_sum');
      expect(h2.actualHash).not.toBe(h4.actualHash);
    } finally {
      await engine.disconnect();
    }
  });
});

describe('Invariant 3: frozen expansion replay parity', () => {
  test('passes when Arms 2-4 replay identical frozen variants and Arm 1 runs expansion-off', () => {
    const { bundle, frozenExpansions } = buildKeylessSyntheticCorpus();
    const qids = bundle.questions.slice(0, 3).map(q => q.question_id);
    const replayed: Record<string, string[]> = {};
    const appliedTrue: Record<string, boolean> = {};
    const appliedFalse: Record<string, boolean> = {};
    for (const id of qids) {
      replayed[id] = [...frozenExpansions.entries[id]!.variants];
      appliedTrue[id] = true;
      appliedFalse[id] = false;
    }
    const report = verifyFrozenExpansionReplay(
      {
        arm1_shipped_baseline: {},
        arm1_aa_replicate: {},
        arm2_max_rrf_rerank: replayed,
        arm3_max_rrf_no_rerank: replayed,
        arm4_legacy_sum_rerank: replayed,
      },
      {
        arm1_shipped_baseline: appliedFalse,
        arm1_aa_replicate: appliedFalse,
        arm2_max_rrf_rerank: appliedTrue,
        arm3_max_rrf_no_rerank: appliedTrue,
        arm4_legacy_sum_rerank: appliedTrue,
      },
      frozenExpansions,
      qids,
    );
    expect(report.verified).toBe(true);
    expect(report.questions_verified).toBe(3);
  });

  test('aborts with exit 3 when Arm 4 replays a drifted variant or Arm 1 unexpectedly expands', () => {
    const { bundle, frozenExpansions } = buildKeylessSyntheticCorpus();
    const qid = bundle.questions[0]!.question_id;
    const base = { [qid]: [...frozenExpansions.entries[qid]!.variants] };
    const drifted = { [qid]: ['drifted variant', frozenExpansions.entries[qid]!.variants[1]!] };
    let caught: unknown;
    try {
      verifyFrozenExpansionReplay(
        {
          arm1_shipped_baseline: {},
          arm1_aa_replicate: {},
          arm2_max_rrf_rerank: base,
          arm3_max_rrf_no_rerank: base,
          arm4_legacy_sum_rerank: drifted,
        },
        {
          arm1_shipped_baseline: { [qid]: false },
          arm1_aa_replicate: { [qid]: false },
          arm2_max_rrf_rerank: { [qid]: true },
          arm3_max_rrf_no_rerank: { [qid]: true },
          arm4_legacy_sum_rerank: { [qid]: true },
        },
        frozenExpansions,
        [qid],
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ExpansionParityAbortError);
    expect((caught as ExpansionParityAbortError).exitCode).toBe(FAIL_CLOSED_EXIT_CODE);
    expect((caught as ExpansionParityAbortError).code).toBe(EXPANSION_PARITY_ABORT_CODE);
  });
});

describe('Scoring, paired McNemar, and corpus adapters', () => {
  test('scoreRetrievedSessions handles multi-gold recall_all@K, nDCG@10, MRR, and feasibility flags', () => {
    const s1 = scoreRetrievedSessions(['a', 'b', 'c', 'd', 'e', 'f'], ['b', 'e']);
    expect(s1.recall_all_at_5).toBe(1);
    expect(s1.recall_all_at_10).toBe(1);
    expect(s1.mrr).toBe(0.5);
    expect(s1.feasible_at_5).toBe(true);
    expect(s1.ndcg_at_10).toBeGreaterThan(0.6);

    const sixGold = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
    const s2 = scoreRetrievedSessions(['g1', 'g2', 'g3', 'g4', 'g5', 'g6'], sixGold);
    expect(s2.recall_all_at_5).toBe(0);
    expect(s2.recall_all_at_10).toBe(1);
    expect(s2.feasible_at_5).toBe(false);
    expect(s2.feasible_at_10).toBe(true);
  });

  test('computeContrastSuite computes exact McNemar wins/losses and handles 1-cluster null CI gracefully', () => {
    const mkRow = (arm: ExecutionArmId, id: string, r5: number, ndcg: number): PerQuestionArmRow => ({
      arm,
      question_id: id,
      corpus: 'bitter-lesson',
      stratum: 'S1',
      cluster_id: 'blm-dev01',
      gold_session_ids: ['s1'],
      retrieved_top_10: r5 ? ['s1'] : ['s2'],
      distinct_sessions_returned: 1,
      recall_all_at_5: r5,
      recall_all_at_10: r5,
      recall_any_at_5: r5,
      recall_any_at_10: r5,
      ndcg_at_10: ndcg,
      mrr: r5,
      mrr_full: r5,
      feasible_at_5: true,
      feasible_at_10: true,
      latency_ms: 10,
      expansion_applied: arm !== 'arm1_shipped_baseline' && arm !== 'arm1_aa_replicate',
      rerank_scored_count: arm === 'arm3_max_rrf_no_rerank' ? 0 : 1,
      rerank_total_count: 1,
      knobs_hash: 'h',
    });
    const ids = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6'];
    const rowsByArm: Record<ExecutionArmId, PerQuestionArmRow[]> = {
      arm1_shipped_baseline: ids.map(id => mkRow('arm1_shipped_baseline', id, 0, 0.2)),
      arm2_max_rrf_rerank: ids.map(id => mkRow('arm2_max_rrf_rerank', id, 1, 0.9)),
      arm3_max_rrf_no_rerank: ids.map((id, i) => mkRow('arm3_max_rrf_no_rerank', id, i < 3 ? 1 : 0, 0.5)),
      arm4_legacy_sum_rerank: ids.map((id, i) => mkRow('arm4_legacy_sum_rerank', id, i < 1 ? 1 : 0, 0.3)),
      arm1_aa_replicate: ids.map(id => mkRow('arm1_aa_replicate', id, 0, 0.2)),
    };
    const suite = computeContrastSuite(rowsByArm, 42);
    expect(suite.arm2_vs_arm1.recall_all_at_5.mcnemar.wins).toBe(6);
    expect(suite.arm2_vs_arm1.recall_all_at_5.mcnemar.losses).toBe(0);
    expect(suite.arm2_vs_arm1.recall_all_at_5.mcnemar.p_two_sided).toBeCloseTo(0.03125, 5);
    expect(suite.arm2_vs_arm1.recall_all_at_5.ci95).toBeNull();
    expect(computeAaNoiseFloor(rowsByArm.arm1_shipped_baseline, rowsByArm.arm1_aa_replicate).exact_zero_delta).toBe(true);
    expect(computeActivationReport(rowsByArm).any_top10_rank_divergence_rate).toBe(1);
    expect(summarizeArmRows('arm2_max_rrf_rerank', rowsByArm.arm2_max_rrf_rerank).recall_all_at_5).toBe(1);
  });

  test('loadLongMemEvalSBundle filters target strata, excludes _abs abstentions, and maps opaque session IDs', () => {
    const d = makeTempDir('max-rrf-lme-');
    const fp = join(d, 'lme.json');
    writeFileSync(fp, JSON.stringify([
      {
        question_id: 'q-ms-1',
        question_type: 'multi-session',
        question: 'What two flights did I book?',
        answer: 'SFO and SEA',
        question_date: '2026-01-10',
        haystack_dates: ['2026-01-01', '2026-01-02'],
        haystack_session_ids: ['sess_a', 'sess_b'],
        haystack_sessions: [[{ role: 'user', content: 'Booked SFO' }], [{ role: 'user', content: 'Booked SEA' }]],
        answer_session_ids: ['sess_a', 'sess_b'],
      },
      {
        question_id: 'q-ms-abs_abs',
        question_type: 'multi-session',
        question: 'Did I visit Mars?',
        answer: 'No',
        haystack_dates: ['2026-01-01'],
        haystack_session_ids: ['sess_c'],
        haystack_sessions: [[{ role: 'user', content: 'Normal day' }]],
        answer_session_ids: [],
      },
      {
        question_id: 'q-other',
        question_type: 'single-session-user',
        question: 'Ignored stratum',
        answer: 'x',
        haystack_dates: ['2026-01-01'],
        haystack_session_ids: ['sess_d'],
        haystack_sessions: [[{ role: 'user', content: 'Other' }]],
        answer_session_ids: ['sess_d'],
      },
    ]));
    const bundle = loadLongMemEvalSBundle({
      datasetPath: fp,
      strata: ['multi-session', 'temporal-reasoning'],
      perStratum: null,
      seed: 42,
    });
    expect(bundle.questions).toHaveLength(1);
    expect(bundle.questions[0]!.question_id).toBe('q-ms-1');
    expect(bundle.questions[0]!.gold_session_ids).toEqual(['sess_a', 'sess_b']);
    expect(bundle.questions[0]!.haystack_pages![0]!.slug).toMatch(/^chat\/s-[a-f0-9]+$/);
    expect(bundle.excluded_abstentions.map(e => e.question_id)).toEqual(['q-ms-abs_abs']);
  });

  test('loadBitterLessonBundle generates deterministic world excluding S5 abstentions from recall denominator', () => {
    const bundle = loadBitterLessonBundle({ worldCount: 1, split: 'dev', baseSeed: 1001 });
    expect(bundle.worlds).toHaveLength(1);
    expect(bundle.worlds[0]!.pages).toHaveLength(300);
    expect(bundle.questions.length).toBe(34);
    expect(bundle.excluded_abstentions.length).toBe(2);
    expect(bundle.questions.every(q => q.stratum !== 'S5')).toBe(true);
    expect(bundle.questions.every(q => q.gold_session_ids.length > 0)).toBe(true);
    expect(new Set(bundle.questions.map(q => q.cluster_id)).size).toBe(1);
    expect(bundle.questions[0]!.cluster_id).toBe('blm:blm-dev01');
  });
});

describe('R152 selftest, keyless CI end-to-end, and paid-mode fail-closed guards', () => {
  test('R152 selftest catches all 4 planted integrity faults', async () => {
    const res = await runR152Selftest();
    expect(res.passed).toBe(true);
    expect(res.faults_caught).toBe(SELFTEST_FAULT_IDS.length);
    expect(res.outcomes.every(o => o.caught)).toBe(true);
  }, 60_000);

  test('--selftest --simulate-fault returns fail-closed exit code 3', async () => {
    const res = await runMaxRrfAb(['--selftest', '--simulate-fault', 'silent_reranker_error_fallback']);
    expect(res.exitCode).toBe(FAIL_CLOSED_EXIT_CODE);
    expect(res.selftest?.passed).toBe(true);
  }, 30_000);

  test('keyless CI run passes all invariants with 0.000 A/A delta, valid v2 receipt, and R79-clean summary', async () => {
    const outDir = makeTempDir('max-rrf-ci-');
    const res = await runMaxRrfAb(['--keyless', '--output', outDir]);
    expect(res.exitCode).toBe(0);
    expect(res.report).toBeDefined();
    const report = res.report!;
    expect(report.gates.r152_selftest_passed).toBe(true);
    expect(report.gates.zero_silent_reranker_fallbacks).toBe(true);
    expect(report.gates.knobs_hash_isolation_verified).toBe(true);
    expect(report.gates.frozen_expansion_parity_verified).toBe(true);
    expect(report.gates.aa_noise_floor_zero).toBe(true);
    expect(report.invariants.aa_noise_floor.abs_delta_recall_all_at_5).toBe(0);
    expect(report.invariants.aa_noise_floor.abs_delta_ndcg_at_10).toBe(0);

    const rawReceipt = JSON.parse(readFileSync(join(outDir, 'receipt.json'), 'utf8'));
    expect(validateReceipt(rawReceipt)).toEqual([]);

    const publicReceipt = JSON.parse(readFileSync(join(outDir, 'receipt-public.json'), 'utf8'));
    expect('cost' in publicReceipt).toBe(false);
    expect(publicReceipt.hashes.raw_receipt_sha256).toMatch(/^[a-f0-9]{64}$/);

    const summary = readFileSync(join(outDir, 'summary.md'), 'utf8');
    expect(summary).toContain('## Disclosures');
    expect(summary).toContain("gbrain is Garry Tan's own project.");
    expect(summary).not.toContain('undefinedW');
    expect(summary).not.toMatch(/\$\d/i);
    expect(existsSync(join(outDir, 'report.json'))).toBe(true);
    expect(renderSummaryMarkdown(report, publicReceipt.hashes.report_sha256)).toBe(summary);
  }, 90_000);

  test('paid stage0-smoke refuses missing --budget-run-id, missing --paid-window, or cap > $25', async () => {
    const outDir = makeTempDir('max-rrf-refuse-');
    await expect(
      runMaxRrfAb(['--mode', 'stage0-smoke', '--output', outDir]),
    ).rejects.toThrow(PaidArmRefusal);

    await expect(
      runMaxRrfAb([
        '--mode', 'stage0-smoke',
        '--output', outDir,
        '--budget-run-id', 'run-test-1',
      ]),
    ).rejects.toThrow(WindowRefusal);

    const ledgerPath = join(outDir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 50, reason: 'unit test stage0 cap refusal' });
    const openRun = BudgetRun.open({ runner: 'max-rrf-ab', budgetUsd: 30, estimateUsd: 1, ledgerPath });
    try {
      await expect(
        runMaxRrfAb([
          '--mode', 'stage0-smoke',
          '--output', join(outDir, 'sub'),
          '--budget-ledger', ledgerPath,
          '--budget-run-id', openRun.runId,
          '--paid-window', 'test-stage0-overcap',
          '--window-cap-usd', '30',
        ]),
      ).rejects.toThrow(WindowRefusal);
    } finally {
      openRun.close();
    }

    // Refuses overwriting an existing paid receipt from --keyless
    writeFileSync(join(outDir, 'receipt.json'), JSON.stringify({ resolved_config: { mode: 'stage0-smoke' } }));
    await expect(
      runMaxRrfAb(['--keyless', '--output', outDir]),
    ).rejects.toThrow(PaidArmRefusal);
  });

  test('committed Stage-0 smoke artifacts pass SHA-256 provenance, R79 redaction, and R112 uncounted labeling', () => {
    const dir = join(import.meta.dir, '../../docs/benchmarks/2026-12-07-max-rrf-ab-stage0');
    const reportRaw = readFileSync(join(dir, 'report.json'), 'utf8');
    const pubRaw = readFileSync(join(dir, 'receipt-public.json'), 'utf8');
    const handoffRaw = readFileSync(join(dir, 'stage0-handoff.json'), 'utf8');
    const summaryRaw = readFileSync(join(dir, 'summary.md'), 'utf8');

    const reportSha = createHash('sha256').update(reportRaw, 'utf8').digest('hex');
    const pubSha = createHash('sha256').update(pubRaw, 'utf8').digest('hex');

    const report = JSON.parse(reportRaw) as Record<string, any>;
    const pub = JSON.parse(pubRaw) as Record<string, any>;
    const handoff = JSON.parse(handoffRaw) as Record<string, any>;

    expect(report.uncounted_stage0_smoke).toBe(true);
    expect(report.publishable).toBe(false);
    expect(handoff.uncounted_stage0_smoke).toBe(true);
    expect(handoff.publishable).toBe(false);
    expect(handoff.verdict).toBe('GO_WITH_HEADROOM_NOTE');
    expect(handoff.gates.r139_activation_passed).toBe(true);
    expect(handoff.gates.r139_treatment_activation_above_aa).toBe(true);
    expect(handoff.gates.r139_all_corpora_under_75).toBe(false);
    expect(handoff.gates.r139_any_corpus_under_75).toBe(true);
    expect(handoff.contrasts_by_corpus['bitter-lesson'].arm3_vs_arm2.recall_all_at_5.n_clusters).toBe(1);
    expect(handoff.contrasts_by_corpus['bitter-lesson'].arm3_vs_arm2.recall_all_at_5.ci95).toBeNull();
    expect(handoff.report_sha256).toBe(reportSha);
    expect(handoff.public_receipt_sha256).toBe(pubSha);
    expect(pub.hashes.report_sha256).toBe(reportSha);
    expect('cost' in pub).toBe(false);
    expect(summaryRaw).toContain('## Disclosures');
    expect(summaryRaw).toContain("gbrain is Garry Tan's own project.");
    expect(summaryRaw).toContain('Cross-encoder reranker ablation');
    const legacyArm3Label = String(pub.resolved_config?.arms?.arm3_max_rrf_no_rerank?.label ?? '');
    const legacyToken = legacyArm3Label.match(/\(([a-z0-9]+)\s+anti-reranker/i)?.[1]?.toLowerCase() ?? '';
    expect(legacyToken.length).toBeGreaterThan(0);
    expect(summaryRaw).toContain('Attribution correction (2026-12-07)');
    expect(summaryRaw).toContain('ext-retrieval-writeup');
    expect(summaryRaw.toLowerCase()).not.toContain(legacyToken);
    expect(summaryRaw).not.toMatch(/anti-reranker check/i);
    expect(summaryRaw).not.toMatch(/\$\d/);
  });

  test('parseCliArgs rejects unknown --mode, conflicting flags, and invalid/unbounded numeric flags', () => {
    expect(() => parseCliArgs(['--mode', 'stage0'])).toThrow(/--mode/);
    expect(() => parseCliArgs(['--keyless', '--mode', 'stage0-smoke'])).toThrow(/conflicting/i);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--lme-per-stratum', '0'])).toThrow(/--lme-per-stratum/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--lme-per-stratum', '16x'])).toThrow(/--lme-per-stratum/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--blm-worlds', 'Infinity'])).toThrow(/--blm-worlds/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--blm-worlds', '-1'])).toThrow(/--blm-worlds/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--fetch-limit', '0'])).toThrow(/--fetch-limit/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--seed', 'abc'])).toThrow(/--seed/);
    expect(() => parseCliArgs(['--mode', 'stage0-smoke', '--blm-split', 'invalid'])).toThrow(/--blm-split/);
    expect(parseCliArgs(['--mode', 'full', '--lme-per-stratum', 'all', '--blm-worlds', '24']).lmePerStratum).toBeNull();
  });

  test('keyless mode refuses to overwrite paid artifact dirs holding receipt-public.json, stage0-handoff.json, paid report.json, or paid frozen-expansions.json', async () => {
    for (const [name, body] of [
      ['receipt-public.json', JSON.stringify({ resolved_config: { mode: 'stage0-smoke' } })],
      ['stage0-handoff.json', JSON.stringify({ uncounted_stage0_smoke: true })],
      ['report.json', JSON.stringify({ mode: 'stage0-smoke', uncounted_stage0_smoke: true })],
      ['frozen-expansions.json', JSON.stringify({ model: 'gemini:gemini-4-neon', entries: {} })],
    ] as const) {
      const dir = makeTempDir('max-rrf-overwrite-');
      writeFileSync(join(dir, name), body);
      await expect(runMaxRrfAb(['--keyless', '--output', dir])).rejects.toThrow(PaidArmRefusal);
    }
  });

  test('loadFrozenExpansionsFile rejects banned expansion models (Particle, gpt-4o) and non-string variants', () => {
    const dir = makeTempDir('max-rrf-exp-');
    const q = buildKeylessSyntheticCorpus().bundle.questions[0]!;
    const badModelEntries = {
      [q.question_id]: {
        question_id: q.question_id,
        corpus: q.corpus,
        stratum: q.stratum,
        question: q.question,
        variants: ['variant one'],
        model: 'particle:particle-1',
        generated_at: '2026-12-07T00:00:00Z',
      },
    };
    const fp = join(dir, 'bad-exp.json');
    writeFileSync(
      fp,
      JSON.stringify({
        schema_version: 'max-rrf-frozen-expansions/v1',
        model: 'particle:particle-1',
        generated_at: '2026-12-07T00:00:00Z',
        count: 1,
        expansions_sha256: 'deadbeef',
        entries: badModelEntries,
      }),
    );
    expect(() => loadFrozenExpansionsFile(fp, [q])).toThrow(PaidArmRefusal);
  });

  test('generateLiveFrozenExpansions refuses non-HTTPS GEMINI_BASE_URL and aborts sibling workers before returning', async () => {
    const q = buildKeylessSyntheticCorpus().bundle.questions.slice(0, 4);
    const geminiKeyVar = ['GEMINI', 'API', 'KEY'].join('_');
    const prevBase = process.env.GEMINI_BASE_URL;
    const prevKey = process.env[geminiKeyVar];
    const prevFetch = globalThis.fetch;
    try {
      process.env.GEMINI_BASE_URL = 'http://generativelanguage.googleapis.com';
      process.env[geminiKeyVar] = 'stub';
      await expect(generateLiveFrozenExpansions(q)).rejects.toThrow(/non-HTTPS/i);

      process.env.GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
      const dir = makeTempDir('max-rrf-workers-');
      const ledgerPath = join(dir, 'ledger.sqlite');
      initLedger({ ledgerPath, programCapUsd: 10, reason: 'worker abort drain test' });
      const run = BudgetRun.open({ runner: 'max-rrf-ab', budgetUsd: 10, estimateUsd: 0.1, ledgerPath });
      let callsAfterExit = 0;
      let exited = false;
      let callIndex = 0;
      const seenSignals: AbortSignal[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        if (exited) callsAfterExit++;
        if (init?.signal) seenSignals.push(init.signal);
        const n = callIndex++;
        if (n === 0) {
          return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 });
        }
        return new Response(JSON.stringify({ error: { message: 'temporary 503' } }), { status: 503 });
      }) as unknown as typeof fetch;
      const guard = installPaidRequestGuard(run);
      try {
        await expect(
          generateLiveFrozenExpansions(q, { concurrency: 3, retries: 2, timeoutMs: 5000 }),
        ).rejects.toThrow(/HTTP 400/);
        exited = true;
      } finally {
        guard.uninstall();
        run.close();
      }
      await Promise.resolve();
      expect(seenSignals.length).toBeGreaterThanOrEqual(1);
      expect(seenSignals.every(s => s.aborted)).toBe(true);
      expect(callsAfterExit).toBe(0);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevBase === undefined) delete process.env.GEMINI_BASE_URL;
      else process.env.GEMINI_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env[geminiKeyVar];
      else process.env[geminiKeyVar] = prevKey;
    }
  });

  test('renderSummaryMarkdown adapts title and banner cleanly for keyless vs stage0-smoke vs HOLD verdicts', () => {
    const dir = join(import.meta.dir, '../../docs/benchmarks/2026-12-07-max-rrf-ab-stage0');
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    const keylessMd = renderSummaryMarkdown({ ...report, mode: 'keyless', uncounted_stage0_smoke: false }, 'abc');
    expect(keylessMd).toContain('Keyless Synthetic CI Gate Run');
    expect(keylessMd).toContain('synthetic reranker-ON arms');
    expect(keylessMd).not.toContain('live reranker-ON arms');

    const failMd = renderSummaryMarkdown(
      {
        ...report,
        gates: {
          ...report.gates,
          stage0_verdict: 'HOLD_INTEGRITY_FAIL',
          failed_integrity_gates: ['r152_selftest'],
        },
      },
      'abc',
    );
    expect(failMd).toContain('Integrity gate failure');
    expect(failMd).toContain('HOLD_INTEGRITY_FAIL');

    const customLimitMd = renderSummaryMarkdown({ ...report, fetch_limit: 12 }, 'abc');
    expect(customLimitMd).toContain('`limit=12`');
    expect(customLimitMd).toContain('`reranker.top_n_in=12`');
  });

  test('resolveLiveVoyageBaseUrl honors HTTPS Voyage only and refuses loopback, non-HTTPS, or unmetered hosts', () => {
    expect(resolveLiveVoyageBaseUrl(undefined)).toBeUndefined();
    expect(resolveLiveVoyageBaseUrl('https://api.voyageai.com/v1/')).toBe('https://api.voyageai.com/v1');
    const loopbackHost = ['http://', '127.0.0.1:8787'].join('');
    expect(() => resolveLiveVoyageBaseUrl(loopbackHost)).toThrow(PaidArmRefusal);
    expect(() => resolveLiveVoyageBaseUrl('https://localhost:8787')).toThrow(PaidArmRefusal);
    expect(() => resolveLiveVoyageBaseUrl('http://api.voyageai.com/v1')).toThrow(PaidArmRefusal);
    expect(() => resolveLiveVoyageBaseUrl('https://evil.example.com/v1')).toThrow(PaidArmRefusal);
    expect(() => resolveLiveVoyageBaseUrl('not-a-url')).toThrow(PaidArmRefusal);
  });

  test('assertRerankContract fails closed on non-reranker degraded retrieval stages and vector_enabled=false while allowing benign keyword stages', () => {
    const scored: SearchResult[] = [
      { slug: 'chat/s1', title: 's1', content: 'body', score: 0.9, rerank_score: 0.85 } as unknown as SearchResult,
    ];
    expect(() =>
      assertRerankContract(
        'arm2_max_rrf_rerank',
        'q1',
        scored,
        { degraded: [{ stage: 'expansion_partial', reason: 'variant_embed_failed' }], vector_enabled: true } as unknown as HybridSearchMeta,
        30,
      ),
    ).toThrow(RerankerFailOpenAbortError);
    expect(() =>
      assertRerankContract(
        'arm3_max_rrf_no_rerank',
        'q1',
        [{ slug: 'chat/s1', title: 's1', content: 'body', score: 0.9 } as unknown as SearchResult],
        { degraded: [{ stage: 'embed_timeout', reason: 'timeout' }], vector_enabled: true } as unknown as HybridSearchMeta,
        30,
      ),
    ).toThrow(RerankerFailOpenAbortError);
    expect(() =>
      assertRerankContract(
        'arm2_max_rrf_rerank',
        'q1',
        scored,
        { degraded: [], vector_enabled: false } as unknown as HybridSearchMeta,
        30,
      ),
    ).toThrow(RerankerFailOpenAbortError);

    const benign = assertRerankContract(
      'arm2_max_rrf_rerank',
      'q1',
      scored,
      { degraded: [{ stage: 'keyword_zero' }], vector_enabled: true } as unknown as HybridSearchMeta,
      30,
    );
    expect(benign.scoredCount).toBe(1);
    expect(benign.degradedStages).toEqual(['keyword_zero']);
  });

  test('evaluateStage0Verdict distinguishes HOLD_INTEGRITY_FAIL, HOLD_ACTIVATION_FAIL, HOLD_CEILING_FAIL, GO_WITH_HEADROOM_NOTE, and GO_FULL_CONFIRMATION', () => {
    expect(evaluateStage0Verdict({ failedIntegrityGates: ['r152_selftest'], r139ActivationPassed: true, r139AnyCorpusUnder75: true, r139AllCorporaUnder75: true })).toBe('HOLD_INTEGRITY_FAIL');
    expect(evaluateStage0Verdict({ failedIntegrityGates: [], r139ActivationPassed: false, r139AnyCorpusUnder75: true, r139AllCorporaUnder75: true })).toBe('HOLD_ACTIVATION_FAIL');
    expect(evaluateStage0Verdict({ failedIntegrityGates: [], r139ActivationPassed: true, r139AnyCorpusUnder75: false, r139AllCorporaUnder75: false })).toBe('HOLD_CEILING_FAIL');
    expect(evaluateStage0Verdict({ failedIntegrityGates: [], r139ActivationPassed: true, r139AnyCorpusUnder75: true, r139AllCorporaUnder75: false })).toBe('GO_WITH_HEADROOM_NOTE');
    expect(evaluateStage0Verdict({ failedIntegrityGates: [], r139ActivationPassed: true, r139AnyCorpusUnder75: true, r139AllCorporaUnder75: true })).toBe('GO_FULL_CONFIRMATION');
  });

  test('assertPageImported fails closed on skipped/error or zero-chunk imports', () => {
    expect(() => assertPageImported({ status: 'imported', chunks: 3 }, 'chat/s1')).not.toThrow();
    expect(() => assertPageImported({ status: 'skipped', chunks: 0, skip_reason: 'file_too_large' }, 'chat/s1')).toThrow(/refused\/skipped/);
    expect(() => assertPageImported({ status: 'error', chunks: 0, error: 'too big' }, 'chat/s2')).toThrow(/refused\/skipped/);
    expect(() => assertPageImported({ status: 'imported', chunks: 0 }, 'chat/s3')).toThrow(/refused\/skipped/);
  });

  test('assertSafeExternalOutputPaths and runMaxRrfAb refuse aliasing --output files or overwriting existing external artifacts', async () => {
    const outDir = makeTempDir('max-rrf-ext-out-');
    const existingDir = makeTempDir('max-rrf-ext-existing-');
    const existingReceipt = join(existingDir, 'paid-receipt.json');
    writeFileSync(existingReceipt, '{"paid":true}\n');

    expect(() => assertSafeExternalOutputPaths(outDir, join(outDir, 'report.json'), null)).toThrow(PaidArmRefusal);
    expect(() => assertSafeExternalOutputPaths(outDir, existingReceipt, null)).toThrow(PaidArmRefusal);
    expect(() => assertSafeExternalOutputPaths(outDir, null, existingReceipt)).toThrow(PaidArmRefusal);
    const sameFile = join(existingDir, 'fresh.json');
    expect(() => assertSafeExternalOutputPaths(outDir, sameFile, sameFile)).toThrow(PaidArmRefusal);

    await expect(
      runMaxRrfAb(['--keyless', '--output', outDir, '--private-receipt-out', existingReceipt]),
    ).rejects.toThrow(PaidArmRefusal);
    expect(readFileSync(existingReceipt, 'utf8')).toBe('{"paid":true}\n');
  });

  test('loadFrozenExpansionsFile rejects synthetic:* in paid mode and enforces entry-to-file and expectedModel parity', () => {
    const dir = makeTempDir('max-rrf-syn-exp-');
    const syn = buildKeylessSyntheticCorpus();
    const fp = join(dir, 'syn-exp.json');
    writeFileSync(fp, JSON.stringify(syn.frozenExpansions));
    expect(() => loadFrozenExpansionsFile(fp, syn.bundle.questions)).toThrow(ExpansionParityAbortError);
    expect(() => loadFrozenExpansionsFile(fp, syn.bundle.questions, { allowSynthetic: true })).not.toThrow();
    expect(() =>
      loadFrozenExpansionsFile(fp, syn.bundle.questions, { allowSynthetic: true, expectedModel: 'gemini:gemini-4-neon' }),
    ).toThrow(ExpansionParityAbortError);

    const q = syn.bundle.questions[0]!;
    const mismatchedEntries = {
      [q.question_id]: {
        ...syn.frozenExpansions.entries[q.question_id]!,
        model: 'anthropic:claude-opus-5-5',
      },
    };
    const fpMismatch = join(dir, 'mismatch-exp.json');
    const digest = createHash('sha256').update(JSON.stringify(mismatchedEntries)).digest('hex');
    writeFileSync(
      fpMismatch,
      JSON.stringify({
        schema_version: 'max-rrf-frozen-expansions/v1',
        model: 'gemini:gemini-4-neon',
        generated_at: '2026-12-07T00:00:00Z',
        count: 1,
        expansions_sha256: digest,
        entries: mismatchedEntries,
      }),
    );
    expect(() => loadFrozenExpansionsFile(fpMismatch, [q])).toThrow(ExpansionParityAbortError);
  });

  test('loadBitterLessonBundle honors sessionsPerWorld option via generator sessionCount', () => {
    const bundle = loadBitterLessonBundle({ worldCount: 1, split: 'dev', baseSeed: 1001, sessionsPerWorld: 40 });
    expect(bundle.worlds[0]!.pages.length).toBe(40);
  });
});

describe('GST-5554 Step 0 Astra hardening regressions & Phase 2 stats/checkpointing', () => {
  test('Astra #1 (other-benchmark-receipt-overwrite): --keyless refuses overwriting any non-max-rrf-ab-ci receipt or report', async () => {
    for (const [name, body] of [
      ['receipt.json', JSON.stringify({ schema_version: 2, category: 'fixed-card-synthesize', publishable: false })],
      ['receipt.json', JSON.stringify({ schema_version: 2, category: 'cat36', resolved_config: { mode: 'keyless' } })],
      ['receipt.json', JSON.stringify({ schema_version: 2, category: 'max-rrf-ab', resolved_config: { mode: 'full' }, publishable: true })],
      ['receipt-public.json', JSON.stringify({ schema_version: 2, category: 'idf-veto-dedup', publishable: true })],
      ['report.json', JSON.stringify({ schema_version: 'other-report/v1', mode: 'keyless' })],
      ['counted-handoff.json', JSON.stringify({ schema_version: 'gbrain-ossgb-1206-max-rrf-counted/v1', counted: true })],
      ['verdict.json', JSON.stringify({ verdict: 'pass' })],
    ] as const) {
      const dir = makeTempDir('max-rrf-other-bench-');
      const target = join(dir, name);
      writeFileSync(target, body);
      expect(isProtectedExistingOutputDir(dir, 'keyless')).toBe(true);
      await expect(runMaxRrfAb(['--keyless', '--output', dir])).rejects.toThrow(PaidArmRefusal);
      expect(readFileSync(target, 'utf8')).toBe(body);
    }

    // Own keyless max-rrf-ab-ci artifacts remain overwritable in --keyless mode (CI idempotency), but never in paid mode.
    const ownDir = makeTempDir('max-rrf-own-keyless-');
    writeFileSync(join(ownDir, 'receipt.json'), JSON.stringify({ schema_version: 2, category: 'max-rrf-ab-ci', resolved_config: { mode: 'keyless' }, publishable: false }));
    writeFileSync(join(ownDir, 'report.json'), JSON.stringify({ schema_version: 'max-rrf-ab-report/v1', mode: 'keyless', publishable: false, uncounted_stage0_smoke: false }));
    expect(isProtectedExistingOutputDir(ownDir, 'keyless')).toBe(false);
    expect(isProtectedExistingOutputDir(ownDir, 'full')).toBe(true);
  });

  test('Astra #2 (mcnemar-clustered-unit): exactClusterSignFlipP matches brute-force 2^G and clustered suites lead with cluster sign-flip (df=23)', () => {
    // Brute-force check on 10 clusters (including zeros)
    const vec = [2, -1, 3, 0, 1, 2, -1, 0, 4, 1];
    const obs = vec.reduce((a, b) => a + b, 0);
    let ge = 0;
    const total = 1 << vec.length;
    for (let mask = 0; mask < total; mask++) {
      let s = 0;
      for (let j = 0; j < vec.length; j++) s += ((mask >>> j) & 1) ? -vec[j]! : vec[j]!;
      if (Math.abs(s) >= Math.abs(obs) - 1e-12) ge++;
    }
    expect(exactClusterSignFlipP(vec)).toBeCloseTo(ge / total, 12);

    // Build 24 clustered worlds (10 questions/world = 240 pairs, df = 23) vs 24 unclustered questions
    const mkRow = (arm: ExecutionArmId, qid: string, cluster: string, r5: number, ndcg: number): PerQuestionArmRow => ({
      arm,
      question_id: qid,
      corpus: cluster.startsWith('blm:') ? 'bitter-lesson' : 'longmemeval-s',
      stratum: cluster.startsWith('blm:') ? 'blm:S1' : 'multi-session',
      cluster_id: cluster,
      gold_session_ids: ['s1'],
      retrieved_top_10: r5 ? ['s1'] : ['s2'],
      distinct_sessions_returned: 1,
      recall_all_at_5: r5,
      recall_all_at_10: r5,
      recall_any_at_5: r5,
      recall_any_at_10: r5,
      ndcg_at_10: ndcg,
      mrr: ndcg,
      mrr_full: ndcg,
      feasible_at_5: true,
      feasible_at_10: true,
      latency_ms: 10,
      expansion_applied: arm !== 'arm1_shipped_baseline' && arm !== 'arm1_aa_replicate',
      rerank_scored_count: arm === 'arm3_max_rrf_no_rerank' ? 0 : 1,
      rerank_total_count: 1,
      knobs_hash: 'h',
    });

    const clusteredRows = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
    const unclusteredRows = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
    for (const arm of ALL_EXECUTION_ARMS) {
      clusteredRows[arm] = [];
      unclusteredRows[arm] = [];
    }
    for (let w = 0; w < 24; w++) {
      const cid = `blm:blm-dev${String(w + 1).padStart(2, '0')}`;
      for (let q = 0; q < 10; q++) {
        const qid = `blm-dev${w + 1}-q${q}`;
        // Only 2 worlds improve (all 10 questions inside those 2 worlds win -> 20W/0L at question level, but world-level df=23 p=0.5!)
        const arm2Win = w < 2 ? 1 : 0;
        // Arm 3 loses in 18 of 24 worlds -> strong real cluster-level drop!
        const arm3Val = w < 18 ? 0 : 1;
        clusteredRows.arm1_shipped_baseline.push(mkRow('arm1_shipped_baseline', qid, cid, 0, 0.5));
        clusteredRows.arm1_aa_replicate.push(mkRow('arm1_aa_replicate', qid, cid, 0, 0.5));
        clusteredRows.arm4_legacy_sum_rerank.push(mkRow('arm4_legacy_sum_rerank', qid, cid, 0, 0.5));
        clusteredRows.arm2_max_rrf_rerank.push(mkRow('arm2_max_rrf_rerank', qid, cid, arm2Win, arm2Win ? 0.9 : 0.5));
        clusteredRows.arm3_max_rrf_no_rerank.push(mkRow('arm3_max_rrf_no_rerank', qid, cid, arm3Val === 1 ? arm2Win : 0, arm3Val === 1 ? 0.5 : 0.2));
      }
      const lqid = `lme-q${w}`;
      const lcid = `lme:${lqid}`;
      const drop = w < 12 ? 0 : 1;
      unclusteredRows.arm1_shipped_baseline.push(mkRow('arm1_shipped_baseline', lqid, lcid, 1, 0.9));
      unclusteredRows.arm1_aa_replicate.push(mkRow('arm1_aa_replicate', lqid, lcid, 1, 0.9));
      unclusteredRows.arm4_legacy_sum_rerank.push(mkRow('arm4_legacy_sum_rerank', lqid, lcid, 1, 0.9));
      unclusteredRows.arm2_max_rrf_rerank.push(mkRow('arm2_max_rrf_rerank', lqid, lcid, 1, 0.9));
      unclusteredRows.arm3_max_rrf_no_rerank.push(mkRow('arm3_max_rrf_no_rerank', lqid, lcid, drop, drop ? 0.9 : 0.4));
    }

    const blmSuite = computeContrastSuite(clusteredRows, 42);
    const b2v1 = blmSuite.arm2_vs_arm1.recall_all_at_5;
    expect(b2v1.clustered).toBe(true);
    expect(b2v1.n_clusters).toBe(24);
    expect(b2v1.df).toBe(23);
    expect(b2v1.p_sign_flip_method).toBe('exact-sign-flip');
    expect(b2v1.primary_p_method).toBe('cluster_sign_flip');
    expect(b2v1.mcnemar_valid_for_inference).toBe(false);
    expect(b2v1.mcnemar_p_holm).toBeUndefined();
    // Naive question-level McNemar on 20W/0L would give p ~ 2e-6, but true world-level sign-flip across 2 worlds is 0.5!
    expect(b2v1.mcnemar.p_two_sided).toBeLessThan(0.001);
    expect(b2v1.p_sign_flip).toBeCloseTo(0.5, 6);
    expect(b2v1.primary_p).toBeCloseTo(0.5, 6);
    expect(b2v1.primary_p_holm).toBeGreaterThanOrEqual(0.5);

    const lmeSuite = computeContrastSuite(unclusteredRows, 42);
    const l3v2 = lmeSuite.arm3_vs_arm2.recall_all_at_5;
    expect(l3v2.clustered).toBe(false);
    expect(l3v2.primary_p_method).toBe('mcnemar');
    expect(l3v2.mcnemar_valid_for_inference).toBe(true);
    expect(l3v2.primary_p).toBe(l3v2.mcnemar.p_two_sided);
    expect(l3v2.mcnemar_p_holm).toBeDefined();
    expect(l3v2.primary_p_holm).toBe(l3v2.mcnemar_p_holm);

    const decisions = computeCountedDecisions({
      contrasts_by_corpus: { 'bitter-lesson': blmSuite, 'longmemeval-s': lmeSuite },
      contrasts_overall: blmSuite,
    });
    expect(decisions.e1_subquery_fusion_max_rrf.recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(decisions.e1_subquery_fusion_max_rrf.search_expansion_recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(decisions.f1_reranker_ablation.recommendation).toBe('CONFIRM_KEEP_DEFAULT_ON');
    expect(decisions.f1_reranker_ablation.question).not.toMatch(/anti-reranker/i);
    expect(decisions.f1_reranker_ablation.rationale).not.toMatch(/anti-reranker/i);
    expect(Object.keys(decisions).filter(k => k.startsWith('f1_'))).toEqual(['f1_reranker_ablation']);
  });

  test('summarizeFullBudgetRun aggregates tokens, requests, spend, and cap across all joined participants of a shared run_id', () => {
    const ledgerDir = makeTempDir('max-rrf-multi-ledger-');
    const ledgerPath = join(ledgerDir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 30, reason: 'multi-batch test' });
    const opener = BudgetRun.open({ runner: 'max-rrf-ab', budgetUsd: 30, ledgerPath, programCapUsd: 30 });
    const r1 = opener.reserve(1.5, 'batch1');
    opener.settle(r1, { usd: 1.25, input_tokens: 1000, output_tokens: 200 });
    opener.close({ finish: false });

    const joiner = BudgetRun.join({ runId: opener.runId, ledgerPath, programCapUsd: 30 });
    const r2 = joiner.reserve(2.0, 'batch2');
    joiner.settle(r2, { usd: 1.75, input_tokens: 3000, output_tokens: 400 });
    const joinerOnly = joiner.close({ finish: true });
    expect(joinerOnly.requests).toBe(1);
    expect(joinerOnly.actual_usd).toBeCloseTo(1.75, 6);

    const full = summarizeFullBudgetRun(ledgerPath, opener.runId, joinerOnly);
    expect(full.summary.requests).toBe(2);
    expect(full.summary.actual_usd).toBeCloseTo(3.0, 6);
    expect(full.summary.input_tokens).toBe(4000);
    expect(full.summary.output_tokens).toBe(600);
    expect(full.summary.program_cap_usd).toBe(30);
    expect(full.startedAt).toBeTruthy();
  });

  test('E1 does not flip on a lone secondary-corpus endpoint (LME nDCG@10 p=0.037) when Bitter Lesson lift gate is null', () => {
    const nullBin = {
      n_pairs: 816,
      n_clusters: 24,
      df: 23,
      clustered: true,
      primary_p_method: 'cluster_sign_flip' as const,
      mcnemar_valid_for_inference: false,
      mean_a: 0.52,
      mean_b: 0.53,
      delta: 0.006,
      ci95: [0, 0.013] as [number, number],
      p_sign_flip: 0.18,
      p_sign_flip_holm: 0.36,
      primary_p: 0.18,
      primary_p_holm: 0.36,
      mcnemar: { wins: 9, losses: 4, both_pass: 400, both_fail: 403, discordant: 13, p_two_sided: 0.27 },
    };
    const nullCont = { n_pairs: 816, n_clusters: 24, df: 23, clustered: true, mean_a: 0.65, mean_b: 0.653, delta: 0.003, ci95: [-0.003, 0.009] as [number, number], p_sign_flip: 0.35, p_sign_flip_holm: 0.70 };
    const sigLmeCont = { n_pairs: 248, n_clusters: 248, df: 247, clustered: false, mean_a: 0.959, mean_b: 0.965, delta: 0.006, ci95: [0.0003, 0.0112] as [number, number], p_sign_flip: 0.0371, p_sign_flip_holm: 0.0371 };
    const mk = (id: 'arm2_vs_arm1' | 'arm2_vs_arm4' | 'arm3_vs_arm2' | 'arm3_vs_arm1' | 'arm4_vs_arm1' | 'aa_arm1_vs_arm1_replicate', ndcg = nullCont) => ({
      id,
      label: id,
      arm_a: 'arm4_legacy_sum_rerank' as const,
      arm_b: 'arm2_max_rrf_rerank' as const,
      primary: true,
      recall_all_at_5: nullBin,
      recall_all_at_10: nullBin,
      ndcg_at_10: ndcg,
      mrr: nullCont,
    });
    const blmSuite = {
      arm2_vs_arm1: mk('arm2_vs_arm1'),
      arm2_vs_arm4: mk('arm2_vs_arm4'),
      arm3_vs_arm2: mk('arm3_vs_arm2'),
      arm3_vs_arm1: mk('arm3_vs_arm1'),
      arm4_vs_arm1: mk('arm4_vs_arm1'),
      aa_arm1_vs_arm1_replicate: mk('aa_arm1_vs_arm1_replicate'),
    };
    const lmeSuite = {
      ...blmSuite,
      arm2_vs_arm4: mk('arm2_vs_arm4', sigLmeCont),
    };
    const d = computeCountedDecisions({
      contrasts_by_corpus: { 'bitter-lesson': blmSuite, 'longmemeval-s': lmeSuite },
      contrasts_overall: blmSuite,
    });
    expect(d.e1_subquery_fusion_max_rrf.recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(d.e1_subquery_fusion_max_rrf.search_expansion_recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(d.e1_subquery_fusion_max_rrf.rationale).not.toContain('zero extra API cost/latency');
  });

  test('committed Phase 2 counted artifacts pass SHA-256 provenance, raw-row recount parity, and R79 public hygiene', () => {
    const dir = join(import.meta.dir, '../../docs/benchmarks/2026-12-07-max-rrf-ab');
    const reportRaw = readFileSync(join(dir, 'report.json'), 'utf8');
    const pubRaw = readFileSync(join(dir, 'receipt-public.json'), 'utf8');
    const handoffRaw = readFileSync(join(dir, 'counted-handoff.json'), 'utf8');
    const summaryRaw = readFileSync(join(dir, 'summary.md'), 'utf8');

    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const reportSha = sha(reportRaw);
    const pubSha = sha(pubRaw);

    const report = JSON.parse(reportRaw);
    const pub = JSON.parse(pubRaw);
    const handoff = JSON.parse(handoffRaw);

    expect(report.mode).toBe('full');
    expect(report.uncounted_stage0_smoke).toBe(false);
    expect(report.publishable).toBe(true);
    expect(report.gbrain_version).toBe('0.60.814.0');
    expect(report.counts.total_scored_questions).toBe(1064);
    expect(report.counts.by_corpus['longmemeval-s']).toBe(248);
    expect(report.counts.by_corpus['bitter-lesson']).toBe(816);
    expect(report.rows_archive).toBeDefined();
    expect(report.rows_archive.path).toBe('records/rows.json.gz');
    expect(report.rows_archive.count).toBe(5320);
    const gzBytes = readFileSync(join(dir, report.rows_archive.path));
    const gzSha = createHash('sha256').update(gzBytes).digest('hex');
    expect(gzSha).toBe(report.rows_archive.gzip_sha256);
    expect(gzSha).toBe(pub.hashes.rows_archive_gzip_sha256);
    const rowsJson = gunzipSync(gzBytes).toString('utf8');
    expect(sha(rowsJson)).toBe(report.rows_archive.uncompressed_sha256);
    expect(sha(rowsJson)).toBe(pub.hashes.rows_archive_uncompressed_sha256);
    const rows = JSON.parse(rowsJson) as Array<{ arm: string; rerank_scored_count: number; rerank_total_count: number }>;
    expect(rows).toHaveLength(5320);
    expect(rows.filter(r => r.arm !== 'arm3_max_rrf_no_rerank' && r.rerank_scored_count > 0 && r.rerank_scored_count === r.rerank_total_count)).toHaveLength(4256);
    expect(rows.filter(r => r.arm === 'arm3_max_rrf_no_rerank' && r.rerank_scored_count === 0)).toHaveLength(1064);

    expect(report.invariants.r152_selftest.passed).toBe(true);
    expect(report.invariants.reranker_calls_succeeded).toBe(4256);
    expect(report.invariants.reranker_fallbacks_observed).toBe(0);
    expect(report.invariants.knobs_hash_isolation.unique_primary_arm_hashes).toBe(4);
    expect(report.invariants.frozen_expansion_parity.verified).toBe(true);

    expect(pub.hashes.report_sha256).toBe(reportSha);
    expect(handoff.report_sha256).toBe(reportSha);
    expect(handoff.public_receipt_sha256).toBe(pubSha);
    expect(handoff.raw_receipt_sha256).toBe(pub.hashes.raw_receipt_sha256);
    expect(summaryRaw).toContain(reportSha);
    expect(summaryRaw).toContain("gbrain is Garry Tan's own project.");

    expect(pub.cost).toBeUndefined();
    expect(pub.usage_tokens.input_tokens).toBe(97043137);
    expect(pub.usage_tokens.output_tokens).toBe(432065);
    expect(pub.delivered_tokens.tokens).toBe(97475202);
    expect(pub.execution.source_tree.dirty).toBe(false);
    expect(pub.execution.source_tree.git_head).toBe('30c741b22e724e8826a51a275d8a1582b37de1d0');
    expect(pub.data.reanalysis.assembled_from_checkpoint).toBe(true);
    expect(pub.data.reanalysis.collection_git_head).toBe('30c741b22e724e8826a51a275d8a1582b37de1d0');
    expect(pub.data.reanalysis.analysis_source_tree.dirty).toBe(false);

    expect(handoff.decisions.e1_subquery_fusion_max_rrf.recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(handoff.decisions.e1_subquery_fusion_max_rrf.search_expansion_recommendation).toBe('KEEP_OPT_IN_OFF');
    // Immutable 2026-12-07 snapshot retains the legacy key for SHA-256 provenance; new runs emit f1_reranker_ablation.
    const legacyF1Key = Object.keys(handoff.decisions).find(k => k.startsWith('f1_') && k !== 'f1_reranker_ablation')!;
    expect(legacyF1Key).toBeDefined();
    const legacyToken = legacyF1Key.split('_')[1]!.toLowerCase();
    expect((handoff.decisions.f1_reranker_ablation ?? handoff.decisions[legacyF1Key]).recommendation).toBe('CONFIRM_KEEP_DEFAULT_ON');
    expect(summaryRaw).toContain('F1 (Cross-encoder reranker ablation');
    expect(summaryRaw).toContain('Attribution correction (2026-12-07)');
    expect(summaryRaw).toContain('ext-retrieval-writeup');
    expect(summaryRaw.toLowerCase()).not.toContain(legacyToken);
    expect(summaryRaw).not.toMatch(/anti-reranker check|refutes .*anti-reranker claim/i);

    // Verify zero R79 dollar/cap/local-ledger leaks across all 4 public files
    const r79 = /\$\d|\busd\b|program_cap|window_cap|ledger\.sqlite|\/home\/user\//i;
    for (const [name, content] of [
      ['report.json', reportRaw],
      ['receipt-public.json', pubRaw],
      ['counted-handoff.json', handoffRaw],
      ['summary.md', summaryRaw],
    ] as const) {
      expect(content.match(r79), `R79 violation in ${name}`).toBeNull();
    }
  });

  test('Astra #3 (missing-flag-value-expansions): --expansions (and other value flags) without a value fail closed instead of falling back to live Gemini', async () => {
    expect(() => parseCliArgs(['--mode', 'full', '--expansions'])).toThrow(/--expansions requires a value/);
    expect(() => parseCliArgs(['--mode', 'full', '--expansions', '--output', '/tmp/max-rrf-x'])).toThrow(/--expansions requires a value/);
    expect(() => parseCliArgs(['--mode', 'full', '--expansions='])).toThrow(/--expansions requires a non-empty value/);
    expect(() => parseCliArgs(['--mode', 'full', '--expansions=   '])).toThrow(/--expansions requires a non-empty value/);
    expect(() => parseCliArgs(['--keyless', '--output'])).toThrow(/--output requires a value/);
    expect(() => parseCliArgs(['--mode', 'full', '--checkpoint-dir'])).toThrow(/--checkpoint-dir requires a value/);
    await expect(runMaxRrfAb(['--mode', 'full', '--expansions', '--output', makeTempDir('max-rrf-miss-exp-')])).rejects.toThrow(/--expansions requires a value/);
  });

  test('Astra #4 (selftest-gbrain-audit-dir): runR152Selftest redirects GBRAIN_AUDIT_DIR to a temp dir and leaves caller/default audit dir untouched', async () => {
    const callerAuditDir = makeTempDir('max-rrf-caller-audit-');
    const prevAuditDir = process.env.GBRAIN_AUDIT_DIR;
    process.env.GBRAIN_AUDIT_DIR = callerAuditDir;
    try {
      const res = await runR152Selftest();
      expect(res.passed).toBe(true);
      expect(res.faults_caught).toBe(SELFTEST_FAULT_IDS.length);
      // Simulated reranker faults must NEVER write into callerAuditDir.
      expect(readdirSync(callerAuditDir)).toEqual([]);
      expect(process.env.GBRAIN_AUDIT_DIR).toBe(callerAuditDir);
    } finally {
      if (prevAuditDir === undefined) delete process.env.GBRAIN_AUDIT_DIR;
      else process.env.GBRAIN_AUDIT_DIR = prevAuditDir;
    }
  }, 60_000);

  test('runBundleSnapshotIsolated resumes cleanly from unit checkpoints with zero re-execution', async () => {
    const { bundle, frozenExpansions } = buildKeylessSyntheticCorpus();
    const miniBundle = { ...bundle, questions: bundle.questions.slice(0, 2) };
    const iso = verifyKnobsHashIsolation({ fetchLimit: DEFAULT_FETCH_LIMIT });
    const ckptDir = makeTempDir('max-rrf-snap-ckpt-');
    const { __setEmbedTransportForTests, configureGateway, resetGateway } = await import('gbrain/ai/gateway');
    const prevKey = process.env.VOYAGE_API_KEY;
    delete process.env.VOYAGE_API_KEY;
    configureGateway({
      embedding_model: 'voyage:voyage-4',
      embedding_dimensions: 1024,
      env: { VOYAGE_API_KEY: 'keyless-snap-test' },
      base_urls: { voyage: 'http://127.0.0.1:1/keyless-blocked' },
    });
    const vec = new Array(1024).fill(0.01);
    __setEmbedTransportForTests((async (p: { values: string[] }) => ({
      embeddings: p.values.map(() => vec),
      values: p.values,
      warnings: [],
    })) as unknown as Parameters<typeof __setEmbedTransportForTests>[0]);
    let rerankCalls = 0;
    const fakeReranker = async (input: { documents: string[] }) => {
      rerankCalls++;
      return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
    };
    try {
      const first = await runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
        keyless: true,
        keylessRerankerFn: fakeReranker,
        fetchLimit: DEFAULT_FETCH_LIMIT,
        checkpointDir: ckptDir,
      });
      expect(first.checkpointHits).toBe(0);
      expect(first.rowsByArm.arm2_max_rrf_rerank).toHaveLength(2);
      expect(rerankCalls).toBe(8); // 2 questions x 4 reranker-ON arms

      const second = await runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
        keyless: true,
        keylessRerankerFn: fakeReranker,
        fetchLimit: DEFAULT_FETCH_LIMIT,
        checkpointDir: ckptDir,
      });
      expect(second.checkpointHits).toBe(10); // 2 units x 5 arms resumed
      expect(rerankCalls).toBe(8); // zero re-calls on resume
      expect(second.rowsByArm).toEqual(first.rowsByArm);
      expect(second.partial).toBe(false);

      // Verify --max-new-units validation requires --checkpoint-dir and partial batching pauses cleanly
      expect(() => parseCliArgs(['--keyless', '--max-new-units', '1'])).toThrow(/--max-new-units requires --checkpoint-dir/);
      const ckpt2 = makeTempDir('max-rrf-batch-ckpt-');
      const part1 = await runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
        keyless: true,
        keylessRerankerFn: fakeReranker,
        fetchLimit: DEFAULT_FETCH_LIMIT,
        checkpointDir: ckpt2,
        maxNewUnits: 1,
      });
      expect(part1.partial).toBe(true);
      expect(part1.completedUnits).toBe(1);
      expect(part1.newUnitsProcessed).toBe(1);
      expect(CHECKPOINT_BATCH_EXIT_CODE).toBe(75);
      const part2 = await runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
        keyless: true,
        keylessRerankerFn: fakeReranker,
        fetchLimit: DEFAULT_FETCH_LIMIT,
        checkpointDir: ckpt2,
        maxNewUnits: 1,
      });
      expect(part2.partial).toBe(false);
      expect(part2.completedUnits).toBe(2);
      expect(part2.checkpointHits).toBe(5);
      const stripLatency = (rows: Record<ExecutionArmId, PerQuestionArmRow[]>) => Object.fromEntries(Object.entries(rows).map(([k, rs]) => [k, rs.map(({ latency_ms: _l, ...rest }) => rest)]));
      expect(stripLatency(part2.rowsByArm)).toEqual(stripLatency(first.rowsByArm));

      // Verify checkpoint provenance rejects mismatched gbrain_pin or budget_run_id
      await expect(
        runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
          keyless: true,
          keylessRerankerFn: fakeReranker,
          fetchLimit: DEFAULT_FETCH_LIMIT,
          checkpointDir: ckpt2,
          requireAllCached: true,
          provenance: {
            gbrain_version: '0.0.0-mismatched',
            gbrain_pin: 'github:garrytan/gbrain#0000000000000000000000000000000000000000',
            benchmark_version: '0.5.0',
            embedding_model: 'synthetic:keyless-hash',
            embedding_dimensions: 1024,
            reranker_model: 'synthetic:keyless-reranker',
          },
        }),
      ).rejects.toThrow(/--assemble-from-checkpoint refused/);

      // Verify --assemble-from-checkpoint CLI guardrails, paid-ledger requirement, and requireAllCached fail-closed behavior
      expect(() => parseCliArgs(['--mode', 'full', '--assemble-from-checkpoint'])).toThrow(/--assemble-from-checkpoint requires --checkpoint-dir/);
      expect(() => parseCliArgs(['--keyless', '--checkpoint-dir', ckpt2, '--assemble-from-checkpoint'])).toThrow(/--assemble-from-checkpoint requires --mode full/);
      const emptyCkpt = makeTempDir('max-rrf-empty-ckpt-');
      await expect(
        runBundleSnapshotIsolated(miniBundle, frozenExpansions, iso, {
          keyless: true,
          keylessRerankerFn: fakeReranker,
          fetchLimit: DEFAULT_FETCH_LIMIT,
          checkpointDir: emptyCkpt,
          requireAllCached: true,
        }),
      ).rejects.toThrow(/--assemble-from-checkpoint refused/);
      const assembleOut = makeTempDir('max-rrf-assemble-no-ledger-');
      await expect(
        runMaxRrfAb(['--mode', 'full', '--checkpoint-dir', ckpt2, '--assemble-from-checkpoint', '--output', assembleOut]),
      ).rejects.toThrow(PaidArmRefusal);
    } finally {
      __setEmbedTransportForTests(null);
      resetGateway();
      if (prevKey === undefined) delete process.env.VOYAGE_API_KEY;
      else process.env.VOYAGE_API_KEY = prevKey;
    }
  }, 60_000);

  test('Pass-2 Astra #2: isRegisteredFullConfirmationManifest rejects truncated LME files and non-24 Bitter Lesson worlds', () => {
    const valid = isRegisteredFullConfirmationManifest({
      mode: 'full',
      lmePerStratum: null,
      corporaIncluded: ['longmemeval-s', 'bitter-lesson'],
      byCorpusCounts: { 'longmemeval-s': 248, 'bitter-lesson': 816 },
      byStratumCounts: { 'multi-session': 121, 'temporal-reasoning': 127 },
      blmClusters: 24,
      datasetDigests: {
        'longmemeval-s': REGISTERED_LME_DATASET_SHA256,
        'bitter-lesson': REGISTERED_BLM_DATASET_SHA256,
      },
    });
    expect(valid).toEqual({ hasFullLme: true, hasFullBlm: true, isComplete: true });

    const truncatedLme = isRegisteredFullConfirmationManifest({
      mode: 'full',
      lmePerStratum: null,
      corporaIncluded: ['longmemeval-s', 'bitter-lesson'],
      byCorpusCounts: { 'longmemeval-s': 2, 'bitter-lesson': 816 },
      byStratumCounts: { 'multi-session': 1, 'temporal-reasoning': 1 },
      blmClusters: 24,
      datasetDigests: {
        'longmemeval-s': 'deadbeef',
        'bitter-lesson': REGISTERED_BLM_DATASET_SHA256,
      },
    });
    expect(truncatedLme.hasFullLme).toBe(false);
    expect(truncatedLme.isComplete).toBe(false);

    const extraBlm = isRegisteredFullConfirmationManifest({
      mode: 'full',
      lmePerStratum: null,
      corporaIncluded: ['longmemeval-s', 'bitter-lesson'],
      byCorpusCounts: { 'longmemeval-s': 248, 'bitter-lesson': 850 },
      byStratumCounts: { 'multi-session': 121, 'temporal-reasoning': 127 },
      blmClusters: 25,
      datasetDigests: {
        'longmemeval-s': REGISTERED_LME_DATASET_SHA256,
        'bitter-lesson': 'deadbeef',
      },
    });
    expect(extraBlm.hasFullBlm).toBe(false);
    expect(extraBlm.isComplete).toBe(false);
  });

  test('Pass-2 Astra #3: renderSummaryMarkdown renders non-publishable diagnostic banner and omits recommendations when publishable=false', () => {
    const dir = join(import.meta.dir, '../../docs/benchmarks/2026-12-07-max-rrf-ab');
    const fullReport = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    const { counted_decisions: legacyDecisions, ...withoutDecisions } = fullReport;
    const legacyF1Key = Object.keys(legacyDecisions ?? {}).find(k => k.startsWith('f1_') && k !== 'f1_reranker_ablation')!;
    expect(legacyF1Key).toBeDefined();
    const legacyToken = legacyF1Key.split('_')[1]!.toLowerCase();
    const partialReport = {
      ...withoutDecisions,
      mode: 'full' as const,
      publishable: false,
      r112_notice: 'Partial Bitter-Lesson-only diagnostic run; not publishable.',
    };
    const md = renderSummaryMarkdown(partialReport, 'abc123');
    expect(md).toContain('Non-publishable diagnostic run');
    expect(md).not.toContain('Full paired confirmation run.');
    expect(md).not.toContain('E1 (`search.subquery_fusion=max_rrf`)');
    expect(md).not.toContain('F1 (Cross-encoder reranker ablation');
    expect(md.toLowerCase()).not.toContain(legacyToken);
  });

  test('R80 truthfulness: Arm 3 label, v2 schemas, fresh decisions, and legacy v1 re-render frame F1 as cross-encoder reranker ablation with zero legacy third-party wording', () => {
    const dir = join(import.meta.dir, '../../docs/benchmarks/2026-12-07-max-rrf-ab');
    const frozenReport: MaxRrfAbReportV1 = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    expect(frozenReport.schema_version).toBe('max-rrf-ab-report/v1');
    const legacyF1Key = Object.keys(frozenReport.counted_decisions!).find(
      (k): k is `f1_${string}` => k.startsWith('f1_') && k !== 'f1_reranker_ablation',
    )!;
    expect(legacyF1Key).toBeDefined();
    const legacyToken = legacyF1Key.split('_')[1]!.toLowerCase();
    expect(legacyToken.length).toBeGreaterThan(0);

    expect(MAX_RRF_AB_REPORT_SCHEMA).toBe('max-rrf-ab-report/v2');
    expect(MAX_RRF_AB_COUNTED_HANDOFF_SCHEMA).toBe('gbrain-ossgb-1206-max-rrf-counted/v2');
    expect(ARM_SPECS.arm3_max_rrf_no_rerank.label).toContain('cross-encoder reranker ablation');
    expect(ARM_SPECS.arm3_max_rrf_no_rerank.label.toLowerCase()).not.toContain(legacyToken);

    // Typed v1 report with legacy f1_* key passes to renderSummaryMarkdown with zero casts
    const legacyDecisions: NonNullable<MaxRrfAbReportV1['counted_decisions']> = {
      e1_subquery_fusion_max_rrf: frozenReport.counted_decisions!.e1_subquery_fusion_max_rrf,
    };
    legacyDecisions[legacyF1Key] = frozenReport.counted_decisions![legacyF1Key];
    const typedLegacy: MaxRrfAbReport = {
      ...frozenReport,
      schema_version: 'max-rrf-ab-report/v1',
      counted_decisions: legacyDecisions,
    };
    // Re-rendering the frozen v1 report recomputes clean F1 wording from contrasts without echoing legacy text
    const legacyMd = renderSummaryMarkdown(typedLegacy, 'legacy123');
    expect(legacyMd).toContain('F1 (Cross-encoder reranker ablation');
    expect(legacyMd.toLowerCase()).not.toContain(legacyToken);
    expect(legacyMd).not.toMatch(/anti-reranker/i);

    // Legacy v1 drift guard fails closed if a stored legacy F1 recommendation disagrees with the recomputed recommendation
    const driftedDecisions: NonNullable<MaxRrfAbReportV1['counted_decisions']> = {
      e1_subquery_fusion_max_rrf: frozenReport.counted_decisions!.e1_subquery_fusion_max_rrf,
    };
    driftedDecisions[legacyF1Key] = {
      ...frozenReport.counted_decisions![legacyF1Key]!,
      recommendation: 'DROP_DEFAULT_OFF',
    };
    const driftedLegacy: MaxRrfAbReportV1 = {
      ...frozenReport,
      schema_version: 'max-rrf-ab-report/v1',
      counted_decisions: driftedDecisions,
    };
    expect(() => renderSummaryMarkdown(driftedLegacy, 'drifted123')).toThrow(/Legacy F1 recommendation drift/);

    // Freshly recomputed counted decisions and summary contain zero legacy third-party wording
    const freshDecisions = computeCountedDecisions({
      contrasts_by_corpus: frozenReport.contrasts_by_corpus,
      contrasts_overall: frozenReport.contrasts_overall,
    });
    const freshReport: MaxRrfAbReport = {
      ...frozenReport,
      schema_version: MAX_RRF_AB_REPORT_SCHEMA,
      counted_decisions: freshDecisions,
    };
    const freshMd = renderSummaryMarkdown(freshReport, 'fresh123');
    expect(freshMd).toContain('F1 (Cross-encoder reranker ablation');
    expect(freshMd).toContain('LongMemEval-S Paired Contrasts (Unclustered Non-Inferiority & Reranker Ablation)');
    expect(freshMd.toLowerCase()).not.toContain(legacyToken);
    expect(freshMd).not.toMatch(/anti-reranker/i);
  });

  test('Pass-2 Astra #4 & #1: assembly fails closed on unclosed/stale ledger snapshot and mismatched collection receipt', () => {
    const ledgerDir = makeTempDir('max-rrf-stale-ledger-');
    const ledgerPath = join(ledgerDir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 30, reason: 'stale snapshot test' });
    const run = BudgetRun.open({ runner: 'max-rrf-ab', budgetUsd: 30, ledgerPath, programCapUsd: 30 });
    const r1 = run.reserve(0.01, 'voyage:rerank-3-lite rerank');
    run.settle(r1, { usd: 0.001, input_tokens: 100, output_tokens: 0 });
    run.close({ finish: false });
    const unclosed = summarizeFullBudgetRun(ledgerPath, run.runId, null);
    expect(() =>
      assertLedgerCoversAssembledRun(unclosed, { rerankerCallsSucceeded: 1, runId: run.runId, ledgerPath }),
    ).toThrow(/not closed/);

    const joiner = BudgetRun.join({ runId: run.runId, ledgerPath, programCapUsd: 30 });
    joiner.close({ finish: true });
    const partialClosed = summarizeFullBudgetRun(ledgerPath, run.runId, null);
    expect(() =>
      assertLedgerCoversAssembledRun(partialClosed, { rerankerCallsSucceeded: 4256, runId: run.runId, ledgerPath }),
    ).toThrow(/records only 1 reconciled rerank/);
    expect(() =>
      assertLedgerCoversAssembledRun(partialClosed, { rerankerCallsSucceeded: 1, runId: run.runId, ledgerPath }),
    ).not.toThrow();

    const recDir = makeTempDir('max-rrf-col-rec-');
    const recPath = join(recDir, 'collection-receipt.json');
    writeFileSync(
      recPath,
      JSON.stringify({
        n_scored: 1064,
        finished_at: '2026-12-07T12:20:18.866Z',
        hashes: {
          expansions_sha256: 'exp-sha',
          dataset_digests_sha256: 'ds-sha',
        },
        data: { reranker_calls_succeeded: 4256 },
        execution: {
          source_tree: { sha256: 'tree-sha', scheme: 'git-index-blob-v1', files: 18428, git_head: '30c741b22e724e8826a51a275d8a1582b37de1d0', dirty: false },
          product: { package: 'gbrain', declared_pin: 'github:garrytan/gbrain#abc', declared_sha: 'abc', version: '0.60.814.0', package_sha256: 'pkg', loaded_git_head: null },
        },
      }),
    );
    const verified = verifyCollectionReceiptForAssembly(recPath, {
      productDeclaredSha: 'abc',
      expansionsSha256: 'exp-sha',
      datasetDigestsSha256: 'ds-sha',
      nScored: 1064,
      rerankerCallsSucceeded: 4256,
    });
    expect(verified.sourceTree.git_head).toBe('30c741b22e724e8826a51a275d8a1582b37de1d0');
    expect(() =>
      verifyCollectionReceiptForAssembly(recPath, {
        productDeclaredSha: 'abc',
        expansionsSha256: 'wrong-exp',
        datasetDigestsSha256: 'ds-sha',
        nScored: 1064,
        rerankerCallsSucceeded: 4256,
      }),
    ).toThrow(/expansions_sha256 mismatch/);
  });

  test('Pass-2 Astra #5 & #6: single-step 4-endpoint Holm uses raw p-values (no double-Holm) and rationale names actual veto cause', () => {
    const nullBin = {
      n_pairs: 816,
      n_clusters: 24,
      df: 23,
      clustered: true,
      primary_p_method: 'cluster_sign_flip' as const,
      mcnemar_valid_for_inference: false,
      mean_a: 0.52,
      mean_b: 0.52,
      delta: 0,
      ci95: [-0.01, 0.01] as [number, number],
      p_sign_flip: 1,
      p_sign_flip_holm: 1,
      primary_p: 1,
      primary_p_holm: 1,
      mcnemar: { wins: 0, losses: 0, both_pass: 400, both_fail: 416, discordant: 0, p_two_sided: 1 },
    };
    const nullCont = { n_pairs: 816, n_clusters: 24, df: 23, clustered: true, mean_a: 0.65, mean_b: 0.65, delta: 0, ci95: [-0.01, 0.01] as [number, number], p_sign_flip: 1, p_sign_flip_holm: 1 };
    const liftCont = { n_pairs: 816, n_clusters: 24, df: 23, clustered: true, mean_a: 0.65, mean_b: 0.68, delta: 0.03, ci95: [0.01, 0.05] as [number, number], p_sign_flip: 0.008, p_sign_flip_holm: 0.024 };
    const lmeRegCont = { n_pairs: 248, n_clusters: 248, df: 247, clustered: false, mean_a: 0.96, mean_b: 0.90, delta: -0.06, ci95: [-0.09, -0.03] as [number, number], p_sign_flip: 0.0001, p_sign_flip_holm: 0.0003 };
    const mk = (id: 'arm2_vs_arm1' | 'arm2_vs_arm4' | 'arm3_vs_arm2' | 'arm3_vs_arm1' | 'arm4_vs_arm1' | 'aa_arm1_vs_arm1_replicate', ndcg = nullCont) => ({
      id,
      label: id,
      arm_a: 'arm4_legacy_sum_rerank' as const,
      arm_b: 'arm2_max_rrf_rerank' as const,
      primary: true,
      recall_all_at_5: nullBin,
      recall_all_at_10: nullBin,
      ndcg_at_10: ndcg,
      mrr: nullCont,
    });
    const baseSuite = {
      arm2_vs_arm1: mk('arm2_vs_arm1'),
      arm2_vs_arm4: mk('arm2_vs_arm4'),
      arm3_vs_arm2: mk('arm3_vs_arm2'),
      arm3_vs_arm1: mk('arm3_vs_arm1'),
      arm4_vs_arm1: mk('arm4_vs_arm1'),
      aa_arm1_vs_arm1_replicate: mk('aa_arm1_vs_arm1_replicate'),
    };
    const flip = computeCountedDecisions({
      contrasts_by_corpus: {
        'bitter-lesson': { ...baseSuite, arm2_vs_arm4: mk('arm2_vs_arm4', liftCont) },
        'longmemeval-s': baseSuite,
      },
      contrasts_overall: baseSuite,
    });
    expect(flip.e1_subquery_fusion_max_rrf.recommendation).toBe('FLIP_DEFAULT_ON');

    const vetoed = computeCountedDecisions({
      contrasts_by_corpus: {
        'bitter-lesson': { ...baseSuite, arm2_vs_arm4: mk('arm2_vs_arm4', liftCont) },
        'longmemeval-s': { ...baseSuite, arm2_vs_arm4: mk('arm2_vs_arm4', lmeRegCont) },
      },
      contrasts_overall: baseSuite,
    });
    expect(vetoed.e1_subquery_fusion_max_rrf.recommendation).toBe('KEEP_OPT_IN_OFF');
    expect(vetoed.e1_subquery_fusion_max_rrf.rationale).toContain('regression veto triggered on LongMemEval-S');
    expect(vetoed.e1_subquery_fusion_max_rrf.rationale).not.toContain('did not clear');
    expect(vetoed.e1_subquery_fusion_max_rrf.rationale).not.toContain('non-inferior');
    expect(vetoed.e1_subquery_fusion_max_rrf.rationale).not.toContain('8-endpoint');
  });
});

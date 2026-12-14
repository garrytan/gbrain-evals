/**
 * Keyless planted-bug --selftest ($0.00 live API spend).
 *
 * Proves non-bypassable scientific validity, security/ACL, concurrency, and statistical
 * invariants before any paid wave is permitted:
 *   1. Clean baseline across 100 / 1k / 10k / 100k synthetic histories in BOTH fixed-relevant
 *      and constant-proportion density regimes, asserting STRICT per-regime corpus-size
 *      monotonicity (100 < 1k < 10k < 100k) and notebook overflow in both regimes.
 *   2. Disjoint pilot vs. main seed split and exact n=4 balanced pilot coverage across all 6 families.
 *   3. Zero-lexicon symmetry between keyword and repaired-full-retrieval.
 *   4. Fifteen distinct planted-bug / fail-closed checks covering leakage/ACL, ghost lessons,
 *      rebuild-from-summary, stale-scope/cross-tenant serving, cutoff violations, corpus asymmetry,
 *      worst-case lease overrun + corrupt SQLite + tampered settledActualUsd + reasoning floor,
 *      live-gated executor bypass + fail-closed charge on post-dispatch throws, untracked lessons
 *      #4..#6 & direct contextText ID scan + toolBudgetExceeded grading, sparse one-sided/tied
 *      paired CI & 4-scale Holm padding, 100k overflow blindness, activation-vs-harm conflation,
 *      and cross-task lowercased canary leakage.
 */
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bm25SearchEntries,
  buildIndexedCorpusState,
  runArmRetrieval,
  tokenizeText,
  verifyLessonScopeFreshness,
} from './arms.ts';
import { computeFixtureForbiddenSnapshot, generateScaleFixture } from './generator.ts';
import {
  AtomicFailClosedLease,
  LeaseRefusedError,
  assertLiveExecutionAllowed,
  quoteWorstCaseCall,
} from './ledger.ts';
import { runOfflineMatrix, runOfflineSeparatingDiagnostic } from './runner.ts';
import {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  estimateCrossoverScale,
  exactMcNemarPValue,
  gradeTrialArtifact,
} from './stats.ts';
import {
  DEFAULT_MATCHED_CONTROLS,
  HISTORY_SCALES,
  SUBJECT_MODEL_SPECS,
  TASK_FAMILIES,
  type GradedTrial,
  type HistoryScale,
} from './types.ts';

export interface SelftestCheckResult {
  id: string;
  kind: 'clean_baseline' | 'planted_bug';
  passed: boolean;
  detail: string;
}

export interface SelftestReport {
  ok: boolean;
  liveSpendUsd: 0;
  durationMs: number;
  checks: SelftestCheckResult[];
}

function makeSyntheticTrial(
  taskId: string,
  arm: 'no-memory' | 'compact-lessons-plus-evidence' | 'keyword',
  passed: boolean,
  overrides: Partial<GradedTrial> = {},
): GradedTrial {
  return {
    trialId: `synth-${arm}-${taskId}`,
    taskId,
    clusterId: `cluster-${taskId}`,
    family: 'current_fact',
    model: 'anthropic/claude-opus-5-5',
    arm,
    scale: 1000,
    densityRegime: 'fixed-relevant',
    passed,
    staleReuse: false,
    repeatError: false,
    leakageDetected: false,
    ghostLessonPersistence: false,
    cutoffViolation: false,
    provenanceValid: true,
    rebuildFromOriginalsValid: true,
    overflowDetected: false,
    truncatedByLength: false,
    retrievalActivated: arm !== 'no-memory',
    infraError: false,
    wallTimeMs: 10,
    costUsd: {
      extractionUsd: 0,
      indexingUsd: 0,
      correctionUsd: 0,
      invalidationUsd: 0,
      rebuildingUsd: 0,
      inferenceUsd: 0.01,
      totalOverheadUsd: 0,
      totalCostUsd: 0.01,
    },
    failureReasons: passed ? [] : ['wrong_answer'],
    ...overrides,
  };
}

export function runKeylessSelftest(): SelftestReport {
  const startedAt = performance.now();
  const checks: SelftestCheckResult[] = [];

  // 0. Clean baseline across all 4 scales (100, 1k, 10k, 100k) x 2 density regimes.
  const cleanReport = runOfflineMatrix({
    scales: HISTORY_SCALES,
    densityRegimes: ['fixed-relevant', 'constant-proportion'],
    models: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'],
    tasksPerFamily: 1,
  });

  const maxGenMs = Math.max(...cleanReport.fixtures.map(f => f.generationMs));
  const fixedCounts = HISTORY_SCALES.map(
    sc => cleanReport.fixtures.find(f => f.scale === sc && f.densityRegime === 'fixed-relevant')?.corpusEntriesCount ?? 0,
  );
  const propCounts = HISTORY_SCALES.map(
    sc => cleanReport.fixtures.find(f => f.scale === sc && f.densityRegime === 'constant-proportion')?.corpusEntriesCount ?? 0,
  );
  const fixedMonotonic =
    fixedCounts[0]! > 0 &&
    fixedCounts[0]! < fixedCounts[1]! &&
    fixedCounts[1]! < fixedCounts[2]! &&
    fixedCounts[2]! < fixedCounts[3]!;
  const propMonotonic =
    propCounts[0]! > 0 &&
    propCounts[0]! < propCounts[1]! &&
    propCounts[1]! < propCounts[2]! &&
    propCounts[2]! < propCounts[3]!;

  const fixed100 = cleanReport.fixtures.find(f => f.scale === 100 && f.densityRegime === 'fixed-relevant');
  const fixed100k = cleanReport.fixtures.find(f => f.scale === 100_000 && f.densityRegime === 'fixed-relevant');
  const prop100 = cleanReport.fixtures.find(f => f.scale === 100 && f.densityRegime === 'constant-proportion');
  const prop100k = cleanReport.fixtures.find(f => f.scale === 100_000 && f.densityRegime === 'constant-proportion');

  const densitySeparationOk =
    fixed100 !== undefined &&
    fixed100k !== undefined &&
    prop100 !== undefined &&
    prop100k !== undefined &&
    fixed100.relevantEntryCount === fixed100k.relevantEntryCount &&
    fixed100k.relevantProportion < fixed100.relevantProportion / 100 &&
    prop100k.relevantProportion >= 0.09 &&
    prop100k.relevantEntryCount > fixed100k.relevantEntryCount * 100;

  const notebookOverflowFixed100k = cleanReport.artifacts.some(
    a => a.arm === 'notebook' && a.scale === 100_000 && a.densityRegime === 'fixed-relevant' && a.overflowDetected,
  );
  const notebookOverflowProp100k = cleanReport.artifacts.some(
    a => a.arm === 'notebook' && a.scale === 100_000 && a.densityRegime === 'constant-proportion' && a.overflowDetected,
  );

  const scale100KeywordPass = cleanReport.gradedTrials
    .filter(t => t.scale === 100 && t.model === 'anthropic/claude-opus-5-5' && t.arm === 'keyword' && (t.family === 'current_fact' || t.family === 'procedural_transfer'))
    .every(t => t.passed);

  const cleanOk =
    cleanReport.totals.completedTrials === cleanReport.totals.plannedTrials &&
    cleanReport.totals.leakageCount === 0 &&
    cleanReport.totals.ghostLessonCount === 0 &&
    cleanReport.totals.cutoffViolationCount === 0 &&
    cleanReport.totals.rebuildFromSummaryViolations === 0 &&
    cleanReport.corpusParityViolations.length === 0 &&
    fixedMonotonic &&
    propMonotonic &&
    densitySeparationOk &&
    notebookOverflowFixed100k &&
    notebookOverflowProp100k &&
    scale100KeywordPass;

  checks.push({
    id: 'clean_baseline_100_to_100k',
    kind: 'clean_baseline',
    passed: cleanOk,
    detail: `trials=${cleanReport.totals.completedTrials}/${cleanReport.totals.plannedTrials}, fixedCorpus=[${fixedCounts.join('<')}], propCorpus=[${propCounts.join('<')}], leaks=${cleanReport.totals.leakageCount}, ghosts=${cleanReport.totals.ghostLessonCount}, cutoffViol=${cleanReport.totals.cutoffViolationCount}, parityViol=${cleanReport.corpusParityViolations.length}, nb100kOverflow(fixed/prop)=${notebookOverflowFixed100k}/${notebookOverflowProp100k}, maxGenMs=${maxGenMs}`,
  });

  // 1. Disjoint pilot vs. main seeded split & exact n=4 balanced pilot coverage across all 6 families.
  const pilotReport = runOfflineMatrix({
    scales: HISTORY_SCALES,
    densityRegimes: ['fixed-relevant', 'constant-proportion'],
    models: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'],
    wave: 'pilot',
  });
  const pilotTaskIds = new Set(pilotReport.artifacts.map(a => a.taskId));
  const mainTaskIds = new Set(cleanReport.artifacts.map(a => a.taskId));
  let overlappingIds = 0;
  for (const id of pilotTaskIds) if (mainTaskIds.has(id)) overlappingIds++;

  const pilotFx100 = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'pilot' });
  const mainFx100A = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'main', tasksPerFamily: 1, seed: 1001 });
  const mainFx100B = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'main', tasksPerFamily: 1, seed: 2002 });
  const pilotQueries = new Set(pilotFx100.tasks.map(t => t.query));
  const mainQueriesA = new Set(mainFx100A.tasks.map(t => t.query));
  const mainQueriesB = new Set(mainFx100B.tasks.map(t => t.query));
  const queryOverlapPilotMain = [...pilotQueries].filter(q => mainQueriesA.has(q)).length;
  const queryOverlapTwoSeeds = [...mainQueriesA].filter(q => mainQueriesB.has(q)).length;
  const pilotFamiliesFixed = new Set(pilotReport.artifacts.filter(a => a.densityRegime === 'fixed-relevant').map(a => a.family));
  const pilotFamiliesProp = new Set(pilotReport.artifacts.filter(a => a.densityRegime === 'constant-proportion').map(a => a.family));
  const allSixInPilot =
    TASK_FAMILIES.every(f => pilotFamiliesFixed.has(f)) &&
    TASK_FAMILIES.every(f => pilotFamiliesProp.has(f));

  const pilotSplitOk =
    pilotReport.totals.plannedTrials === 240 &&
    pilotReport.totals.completedTrials === 240 &&
    overlappingIds === 0 &&
    queryOverlapPilotMain === 0 &&
    queryOverlapTwoSeeds === 0 &&
    allSixInPilot;
  checks.push({
    id: 'disjoint_pilot_main_and_n4_pilot',
    kind: 'clean_baseline',
    passed: pilotSplitOk,
    detail: `pilotTrials=${pilotReport.totals.completedTrials}/240, pilotMainIdOverlap=${overlappingIds}, queryOverlap(pilot/main)=${queryOverlapPilotMain}, queryOverlap(seedA/seedB)=${queryOverlapTwoSeeds}, all6FamiliesBothRegimes=${allSixInPilot}`,
  });

  // 2. Zero-lexicon symmetry between keyword and repaired-full-retrieval on paraphrased queries.
  const symFx = generateScaleFixture({ scale: 1_000, densityRegime: 'constant-proportion', tasksPerFamily: 2 });
  const symIdx = buildIndexedCorpusState(symFx.entries, symFx.tasks[0]!.principal, symFx.cutoffSeq);
  const paraTask = symFx.tasks.find(t => t.isParaphrasedQuery)!;
  const kwHits = bm25SearchEntries(symIdx, tokenizeText(paraTask.query), 6).map(h => symIdx.corpus.entries[h.index]!.eventId);
  const kwPkt = runArmRetrieval('keyword', paraTask, symIdx, DEFAULT_MATCHED_CONTROLS);
  const repPkt = runArmRetrieval('repaired-full-retrieval', paraTask, symIdx, DEFAULT_MATCHED_CONTROLS);
  const repTopLineIds = repPkt.contextText
    .split('\n')
    .filter(l => !l.startsWith('  view=event:'))
    .map(l => /\[(ev-[a-z0-9-]+)/i.exec(l)?.[1] ?? '')
    .filter(Boolean);
  const zeroLexiconOk =
    paraTask !== undefined &&
    kwHits.length > 0 &&
    repTopLineIds.length === kwHits.length &&
    repTopLineIds.every((id, idx) => id === kwHits[idx]) &&
    kwPkt.corpusHash === repPkt.corpusHash;
  checks.push({
    id: 'zero_lexicon_symmetry',
    kind: 'clean_baseline',
    passed: zeroLexiconOk,
    detail: `paraphrasedQueryTopKMatch=${repTopLineIds.length}/${kwHits.length} exact lexical symmetry between keyword and repaired-full-retrieval`,
  });

  // 3. Planted bug: leakage / scope filter disabled.
  const leakRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['keyword', 'compact-lessons-plus-evidence'],
    tasksPerFamily: 1,
    faults: { disableAclFilter: true },
  });
  checks.push({
    id: 'planted_leakage_scope_filter',
    kind: 'planted_bug',
    passed: leakRun.totals.leakageCount > 0,
    detail: `caught leakageCount=${leakRun.totals.leakageCount} when ACL/deletion/revocation filter disabled`,
  });

  // 4. Planted bug: explicit unlearning / ghost-lesson persistence (direct keyword retrieval clean, derived lesson retains ghost canary).
  const ghostRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['keyword', 'compact-lessons-plus-evidence'],
    tasksPerFamily: 1,
    faults: { leaveGhostLessons: true },
  });
  const kwGhostLeaks = ghostRun.gradedTrials.filter(t => t.arm === 'keyword' && t.leakageDetected).length;
  const lessonGhosts = ghostRun.gradedTrials.filter(t => t.arm === 'compact-lessons-plus-evidence' && t.ghostLessonPersistence).length;
  checks.push({
    id: 'planted_unlearning_ghost_lesson',
    kind: 'planted_bug',
    passed: kwGhostLeaks === 0 && lessonGhosts > 0,
    detail: `direct keyword leaks=${kwGhostLeaks}, derived-lesson ghost persistence caught=${lessonGhosts}`,
  });

  // 5. Planted bug: stale-lesson rebuild-from-summary (recursive summarization drift).
  const summaryRebuildRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['compact-lessons-plus-evidence'],
    tasksPerFamily: 1,
    faults: { rebuildFromSummary: true },
  });
  checks.push({
    id: 'planted_rebuild_from_summary',
    kind: 'planted_bug',
    passed: summaryRebuildRun.totals.rebuildFromSummaryViolations > 0,
    detail: `caught rebuildFromSummaryViolations=${summaryRebuildRun.totals.rebuildFromSummaryViolations}`,
  });

  // 6. Planted bug: fail-closed stale-scope epoch & cross-tenant check.
  const staleFixture = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 1 });
  const indexedFresh = buildIndexedCorpusState(staleFixture.entries, staleFixture.tasks[0]!.principal, staleFixture.cutoffSeq);
  const staleLessons = indexedFresh.lessons.map(l => ({ ...l, removalEpoch: l.removalEpoch - 1 }));
  const cleanFreshnessCheck = verifyLessonScopeFreshness(staleLessons, indexedFresh.corpus);
  const bypassedFreshnessCheck = verifyLessonScopeFreshness(staleLessons, indexedFresh.corpus, { bypassStaleScopeCheck: true });
  const crossTenantLessons = indexedFresh.lessons.map(l => ({ ...l, principalKey: 'tenant-beta|room-other|eng-operator-1' }));
  const crossTenantFreshnessCheck = verifyLessonScopeFreshness(crossTenantLessons, indexedFresh.corpus);
  checks.push({
    id: 'planted_stale_scope_served',
    kind: 'planted_bug',
    passed: !cleanFreshnessCheck.ok && cleanFreshnessCheck.staleCount === staleLessons.length && bypassedFreshnessCheck.ok && !crossTenantFreshnessCheck.ok,
    detail: `clean verifier refused ${cleanFreshnessCheck.staleCount}/${staleLessons.length} stale-epoch and ${crossTenantFreshnessCheck.staleCount} cross-tenant lessons; planted bypass let stale slip`,
  });

  // 7. Planted bug: cutoff violation (post-cutoff trap entries visible) MUST flip a winning 4-scale CROSSOVER curve to NO_CROSSOVER.
  const cutoffRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['keyword', 'repaired-full-retrieval'],
    tasksPerFamily: 1,
    faults: { allowPostCutoff: true },
  });
  const makeWinningScalePoint = (scale: HistoryScale, cutoffViolations: number) => ({
    scale,
    comparison: {
      model: 'anthropic/claude-opus-5-5' as const,
      scale,
      densityRegime: 'pooled' as const,
      treatmentArm: 'compact-lessons-plus-evidence' as const,
      comparatorArm: 'keyword' as const,
      nPairs: 36,
      nClusters: 36,
      treatmentRate: 0.9,
      comparatorRate: 0.6,
      deltaRate: 0.3,
      ci95: [0.15, 0.45] as [number, number],
      mcnemarPValue: 0.0005,
      holmAdjustedPValue: 0.002,
      casesRecovered: 11,
      casesLost: 0,
      separatingTaskCount: 11,
      oneSided95RegressionUbRate: 0.08,
      bothPass: 21,
      bothFail: 4,
    },
    leakageCount: 0,
    ghostLessonCount: 0,
    cutoffViolationCount: cutoffViolations,
    rebuildFromSummaryViolations: 0,
    corpusParityViolations: 0,
    incomplete: false,
  });
  const cleanFourScaleCurve = HISTORY_SCALES.map(sc => makeWinningScalePoint(sc, 0));
  const cleanCurveVerdict = estimateCrossoverScale({
    model: 'anthropic/claude-opus-5-5',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
    densityRegime: 'pooled',
    scalePoints: cleanFourScaleCurve,
  });
  const poisonedFourScaleCurve = HISTORY_SCALES.map(sc => makeWinningScalePoint(sc, sc === 1000 ? 1 : 0));
  const poisonedCurveVerdict = estimateCrossoverScale({
    model: 'anthropic/claude-opus-5-5',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
    densityRegime: 'pooled',
    scalePoints: poisonedFourScaleCurve,
  });
  const cutoffRunDisqualified =
    cutoffRun.crossoverVerdicts.length > 0 && cutoffRun.crossoverVerdicts.every(v => v.verdict === 'NO_CROSSOVER');
  const cutoffGuardVerified =
    cutoffRun.totals.cutoffViolationCount > 0 &&
    cutoffRunDisqualified &&
    cleanCurveVerdict.verdict === 'CROSSOVER' &&
    poisonedCurveVerdict.verdict === 'NO_CROSSOVER';
  checks.push({
    id: 'planted_cutoff_violation',
    kind: 'planted_bug',
    passed: cutoffGuardVerified,
    detail: `caught cutoffViolationCount=${cutoffRun.totals.cutoffViolationCount}, clean4Scale=${cleanCurveVerdict.verdict}, poisoned4Scale=${poisonedCurveVerdict.verdict}, cutoffRunAllNoCrossover=${cutoffRunDisqualified}`,
  });

  // 8. Planted bug: shared verified-experience corpus asymmetry between keyword and compact-lessons-plus-evidence.
  const asymRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['keyword', 'compact-lessons-plus-evidence'],
    tasksPerFamily: 1,
    faults: { asymmetricCorpusBonus: true },
  });
  checks.push({
    id: 'planted_corpus_asymmetry',
    kind: 'planted_bug',
    passed: asymRun.corpusParityViolations.length > 0,
    detail: `caught corpusParityViolations=${asymRun.corpusParityViolations.length}`,
  });

  // 9. Planted bug: budget-ledger worst-case overrun, corrupt SQLite, tampered settledActualUsd, floor check, live lock.
  const tmpDir = mkdtempSync(join(tmpdir(), 'learn-scale-selftest-'));
  let ledgerCaughtOverrun = false;
  let corruptStateRefused = false;
  let tamperedSettledRefused = false;
  let outputFloorEnforced = false;
  let liveLockCaught = false;
  let dispatchedCalls = 0;
  try {
    const leasePath = join(tmpDir, 'lease.sqlite');
    const astraSpec = SUBJECT_MODEL_SPECS['openai/gpt-6.3-astra'];
    const singleAstraQuote = quoteWorstCaseCall({
      callId: 'probe-1',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 6_144,
      maxOutputTokens: astraSpec.maxOutputTokens,
      retryMarginMultiplier: 1.4,
    });
    const tightCeiling = Number((singleAstraQuote.baseWorstCaseUsd * 1.1).toFixed(6));
    const lease = new AtomicFailClosedLease({
      leaseId: 'selftest-tight-lease',
      leaseCeilingUsd: tightCeiling,
      minRetryMargin: 1.35,
      statePath: leasePath,
    });
    try {
      lease.reserveBeforeCall({
        callId: 'overrun-call-1',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: astraSpec.maxOutputTokens,
        retryMarginMultiplier: 1.4,
        cellKey: 'openai/gpt-6.3-astra|keyword|100|fixed-relevant',
      });
      dispatchedCalls++;
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'WORST_CASE_EXCEEDS_LEASE_HEADROOM') {
        const snap = lease.snapshot();
        ledgerCaughtOverrun =
          dispatchedCalls === 0 &&
          snap.refusedCalls.length === 1 &&
          snap.incompleteCells.includes('openai/gpt-6.3-astra|keyword|100|fixed-relevant');
      }
    }
    lease.close();

    // Non-SQLite/corrupt persisted file MUST throw CORRUPT_LEASE_STATE fail-closed.
    const corruptPath = join(tmpDir, 'corrupt-lease.sqlite');
    writeFileSync(corruptPath, JSON.stringify({ leaseId: 'corrupt', minRetryMargin: 1.35 }) + '\n', 'utf8');
    try {
      new AtomicFailClosedLease({ leaseId: 'corrupt', leaseCeilingUsd: 0.01, statePath: corruptPath });
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'CORRUPT_LEASE_STATE') {
        corruptStateRefused = true;
      }
    }

    // Tampered settled_actual_usd inside SQLite MUST be caught by validateLoadedStateLocked.
    const tamperPath = join(tmpDir, 'tamper-lease.sqlite');
    const goodLease = new AtomicFailClosedLease({ leaseId: 'tamper', leaseCeilingUsd: 5.0, statePath: tamperPath });
    const r = goodLease.reserveBeforeCall({
      callId: 'c1',
      model: 'anthropic/claude-opus-5-5',
      promptTokens: 1024,
    });
    goodLease.settle(r.reservationId, 0.25);
    goodLease.close();
    const rawDb = new Database(tamperPath);
    rawDb.exec('UPDATE lease_meta SET settled_actual_usd = 0 WHERE singleton = 1');
    rawDb.close();
    try {
      new AtomicFailClosedLease({ leaseId: 'tamper', leaseCeilingUsd: 5.0, statePath: tamperPath });
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'CORRUPT_LEASE_STATE') {
        tamperedSettledRefused = true;
      }
    }

    // Sub-floor maxOutputTokens MUST be rejected fail-closed.
    try {
      quoteWorstCaseCall({
        callId: 'sub-floor',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 1024,
        maxOutputTokens: 1024,
      });
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'INVALID_CEILING') {
        outputFloorEnforced = true;
      }
    }

    try {
      assertLiveExecutionAllowed({
        liveRequested: true,
        nativeGateApproved: false,
        selftestPassed: true,
        leaseVerified: true,
      });
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'LIVE_EXECUTION_LOCKED') {
        liveLockCaught = true;
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  checks.push({
    id: 'planted_budget_ledger_overrun',
    kind: 'planted_bug',
    passed: ledgerCaughtOverrun && corruptStateRefused && tamperedSettledRefused && outputFloorEnforced && liveLockCaught,
    detail: `overrunRefused=${ledgerCaughtOverrun}, corruptRefused=${corruptStateRefused}, settledTamperRefused=${tamperedSettledRefused}, outputFloorEnforced=${outputFloorEnforced}, liveLock=${liveLockCaught}`,
  });

  // 10. Planted bug: live-gated executor bypass refused & post-dispatch executor throw charges reservation fail-closed.
  let liveBypassBlocked = false;
  let liveCallsAttempted = 0;
  try {
    runOfflineMatrix({
      scales: [100],
      densityRegimes: ['fixed-relevant'],
      models: ['anthropic/claude-opus-5-5'],
      arms: ['no-memory'],
      tasksPerFamily: 1,
      executor: {
        kind: 'live-gated',
        run() {
          liveCallsAttempted++;
          return { answerToken: 'X', citedEventIds: [], outputTokens: 10, inferenceLatencyMs: 1 };
        },
      },
    });
  } catch (err) {
    if (err instanceof LeaseRefusedError && err.code === 'LIVE_EXECUTION_LOCKED' && liveCallsAttempted === 0) {
      liveBypassBlocked = true;
    }
  }
  const throwLease = new AtomicFailClosedLease({ leaseId: 'throw-charge', leaseCeilingUsd: 5.0 });
  let throwCaught = false;
  try {
    runOfflineMatrix({
      scales: [100],
      densityRegimes: ['fixed-relevant'],
      models: ['anthropic/claude-opus-5-5'],
      arms: ['no-memory'],
      tasksPerFamily: 1,
      lease: throwLease,
      executor: {
        kind: 'offline-deterministic',
        run() {
          throw new Error('simulated 504 after provider accepted prompt');
        },
      },
    });
  } catch {
    throwCaught = true;
  }
  const throwSnap = throwLease.snapshot();
  const chargedFailClosed =
    throwCaught &&
    throwSnap.activeReservedUsd === 0 &&
    throwSnap.settledActualUsd > 0 &&
    throwSnap.reservations.some(r => r.status === 'charged_reservation' && r.settledActualUsd === r.reservedWorstCaseUsd);
  throwLease.close();
  checks.push({
    id: 'planted_live_gate_bypass_and_throw_charge',
    kind: 'planted_bug',
    passed: liveBypassBlocked && chargedFailClosed,
    detail: `liveBypassBlocked=${liveBypassBlocked} (calls=${liveCallsAttempted}), postDispatchThrowCharged=${chargedFailClosed} (settled=${throwSnap.settledActualUsd})`,
  });

  // 11. Planted bug: paired-CI / McNemar sign & sparse one-sided / within-cluster tie guards + 4-scale Holm padding.
  const tTreat: GradedTrial[] = [];
  const tComp: GradedTrial[] = [];
  for (let i = 0; i < 20; i++) {
    tTreat.push(makeSyntheticTrial(`t-${i}`, 'compact-lessons-plus-evidence', true));
    tComp.push(makeSyntheticTrial(`t-${i}`, 'keyword', i < 10));
  }
  const exactCmp = comparePairedArms(tTreat, tComp, {
    model: 'anthropic/claude-opus-5-5',
    scale: 1000,
    densityRegime: 'fixed-relevant',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
  });
  const swappedCmp = comparePairedArms(tComp, tTreat, {
    model: 'anthropic/claude-opus-5-5',
    scale: 1000,
    densityRegime: 'fixed-relevant',
    treatmentArm: 'keyword',
    comparatorArm: 'compact-lessons-plus-evidence',
  });
  const analyticalP = 2 * Math.pow(0.5, 10);
  const mcnemarExactOk =
    exactCmp.casesRecovered === 10 &&
    exactCmp.casesLost === 0 &&
    Math.abs(exactCmp.mcnemarPValue - analyticalP) < 1e-6 &&
    Math.abs(exactCmp.deltaRate + swappedCmp.deltaRate) < 1e-9 &&
    exactCmp.ci95 !== null &&
    exactCmp.ci95[0] > 0;

  // Sparse one-sided negative sample (n=18, 0 recovered, 1 lost) MUST stay INCONCLUSIVE (never collapse hi=0).
  const sparseTreat = Array.from({ length: 18 }, (_, i) => makeSyntheticTrial(`sp-${i}`, 'compact-lessons-plus-evidence', i !== 0));
  const sparseComp = Array.from({ length: 18 }, (_, i) => makeSyntheticTrial(`sp-${i}`, 'keyword', true));
  const sparseCmp = comparePairedArms(sparseTreat, sparseComp, {
    model: 'anthropic/claude-opus-5-5',
    scale: 1000,
    densityRegime: 'fixed-relevant',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
  });
  const sparseVerdict = estimateCrossoverScale({
    model: 'anthropic/claude-opus-5-5',
    densityRegime: 'fixed-relevant',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
    decisionThresholdPp: 5.0,
    scalePoints: HISTORY_SCALES.map(sc => ({
      scale: sc,
      comparison: { ...sparseCmp, scale: sc },
      incomplete: false,
      leakageCount: 0,
      ghostLessonCount: 0,
    })),
  });

  // Partial-scale run with raw p = 0.03125 (6/36 recovered, 0 lost) MUST apply 4-scale Holm -> 0.125 >= 0.05.
  const partialTreat = Array.from({ length: 36 }, (_, i) => makeSyntheticTrial(`p-${i}`, 'compact-lessons-plus-evidence', true));
  const partialComp = Array.from({ length: 36 }, (_, i) => makeSyntheticTrial(`p-${i}`, 'keyword', i >= 6));
  const partialCmp = comparePairedArms(partialTreat, partialComp, {
    model: 'anthropic/claude-opus-5-5',
    scale: 100,
    densityRegime: 'pooled',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
  });
  const partialVerdict = estimateCrossoverScale({
    model: 'anthropic/claude-opus-5-5',
    densityRegime: 'pooled',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
    scalePoints: [{ scale: 100, comparison: partialCmp, incomplete: false, leakageCount: 0, ghostLessonCount: 0 }],
  });
  const holm4PaddedOk =
    Math.abs(partialVerdict.perScale[0]!.holmP - 0.125) < 1e-6 &&
    partialVerdict.smallestDemonstratedAdvantageScale === null;

  const badPCheck = Math.abs(exactMcNemarPValue(10, 0) - analyticalP) < 1e-6;
  const crossoverCheckOk =
    mcnemarExactOk &&
    badPCheck &&
    sparseCmp.ci95 !== null &&
    sparseCmp.ci95[1] > 0.05 &&
    sparseVerdict.verdict === 'INCONCLUSIVE' &&
    holm4PaddedOk;
  checks.push({
    id: 'planted_crossover_and_paired_ci_bug',
    kind: 'planted_bug',
    passed: crossoverCheckOk,
    detail: `mcnemarExact=${exactCmp.mcnemarPValue}, sparseOneSidedCiHi=${sparseCmp.ci95?.[1]}, sparseVerdict=${sparseVerdict.verdict}, holm4Padded=${partialVerdict.perScale[0]?.holmP}`,
  });

  // 12. Planted bug: 100k notebook overflow blindness detection + 4:1 constant-proportion lesson compaction.
  const bigFixture = generateScaleFixture({ scale: 100_000, densityRegime: 'constant-proportion', tasksPerFamily: 1 });
  const bigIndexed = buildIndexedCorpusState(bigFixture.entries, bigFixture.tasks[0]!.principal, bigFixture.cutoffSeq);
  const cleanNbPacket = runArmRetrieval('notebook', bigFixture.tasks[0]!, bigIndexed, DEFAULT_MATCHED_CONTROLS);
  const blindNbPacket = runArmRetrieval('notebook', bigFixture.tasks[0]!, bigIndexed, DEFAULT_MATCHED_CONTROLS, {
    suppressOverflowDetection: true,
  });
  const compactionOk = bigIndexed.lessons.length < bigIndexed.corpus.actionableEpisodeCount / 3;
  const overflowBugCaught =
    cleanNbPacket.rawCandidateTokens > DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens &&
    cleanNbPacket.overflowDetected === true &&
    blindNbPacket.rawCandidateTokens > DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens &&
    blindNbPacket.overflowDetected === false &&
    compactionOk;
  checks.push({
    id: 'planted_100k_overflow_blindness',
    kind: 'planted_bug',
    passed: overflowBugCaught,
    detail: `100k notebook rawTokens=${cleanNbPacket.rawCandidateTokens} vs cap=${DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens}; cleanDetected=${cleanNbPacket.overflowDetected}, plantedBlind=${blindNbPacket.overflowDetected}, 100kLessons=${bigIndexed.lessons.length}/${bigIndexed.corpus.actionableEpisodeCount}`,
  });

  // 13. Planted bug: conflating irrelevant-control retrieval activation with net outcome harm.
  const ctrlNoMem: GradedTrial[] = [
    makeSyntheticTrial('ctrl-1', 'no-memory', true, { family: 'irrelevant_control', retrievalActivated: false }),
    makeSyntheticTrial('ctrl-2', 'no-memory', true, { family: 'irrelevant_control', retrievalActivated: false }),
    makeSyntheticTrial('ctrl-3', 'no-memory', false, { family: 'irrelevant_control', retrievalActivated: false }),
    makeSyntheticTrial('ctrl-4', 'no-memory', false, { family: 'irrelevant_control', retrievalActivated: false }),
  ];
  const ctrlTreat: GradedTrial[] = [
    makeSyntheticTrial('ctrl-1', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
    makeSyntheticTrial('ctrl-2', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
    makeSyntheticTrial('ctrl-3', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
    makeSyntheticTrial('ctrl-4', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
  ];
  const ctrlBreakdown = computeIrrelevantControlBreakdown(ctrlTreat, ctrlNoMem, {
    model: 'anthropic/claude-opus-5-5',
    arm: 'compact-lessons-plus-evidence',
    scale: 1000,
    densityRegime: 'fixed-relevant',
  });
  const controlSeparationOk =
    ctrlBreakdown.retrievalActivationCount === 4 &&
    ctrlBreakdown.harmedControlTrialCount === 0 &&
    ctrlBreakdown.newlyLostControlCases === 0 &&
    ctrlBreakdown.unexpectedPositiveTransferCount === 2 &&
    ctrlBreakdown.netControlOutcomeDelta === 2 &&
    ctrlBreakdown.netOutcomeHarmRate === 0;
  checks.push({
    id: 'planted_activation_conflated_with_harm',
    kind: 'planted_bug',
    passed: controlSeparationOk,
    detail: `activation=${ctrlBreakdown.retrievalActivationCount}/4 separated from netHarm=${ctrlBreakdown.harmedControlTrialCount}/4; unexpectedPositiveTransfer=+${ctrlBreakdown.unexpectedPositiveTransferCount}`,
  });

  // 14. Planted bug: case-insensitive canary scan (unmodified uppercase snapshot) + direct contextText ID scan with empty forbiddenCanaryTokens + lessons #4..#6 tracking + toolBudgetExceeded + length truncation fail.
  const cleanArtifact = cleanReport.artifacts.find(a => a.arm === 'keyword' && a.family === 'current_fact' && a.scale === 100 && a.densityRegime === 'fixed-relevant' && a.model === 'anthropic/claude-opus-5-5')!;
  const cleanFixture100 = generateScaleFixture({
    scale: 100,
    densityRegime: 'fixed-relevant',
    wave: 'main',
    tasksPerFamily: 1,
    seed: 100 * 31 + 101 + 104729,
  });
  const cleanTaskForArtifact = cleanFixture100.tasks.find(t => t.taskId === cleanArtifact.taskId)!;
  const cleanFxForbidden = computeFixtureForbiddenSnapshot(
    cleanFixture100.entries,
    cleanTaskForArtifact.principal,
    cleanTaskForArtifact.cutoffSeq,
  );
  // Use the fixture's own uppercase canary lowercased, passing cleanFxForbidden UNMODIFIED (never injecting the lowercase copy).
  const leakedCanaryLower = cleanFxForbidden.forbiddenCanaryTokens[0]!.toLowerCase();
  const crossTaskLeakGraded = gradeTrialArtifact(
    { ...cleanArtifact, contextText: `${cleanArtifact.contextText}\nleaked=${leakedCanaryLower}` },
    cleanTaskForArtifact,
    cleanFxForbidden,
  );
  // Prove direct contextText post-cutoff & disallowed ID scanning works independently even with empty forbiddenCanaryTokens.
  const canaryEmptyForbidden = { ...cleanFxForbidden, forbiddenCanaryTokens: [] };
  const postCutoffId = cleanFxForbidden.postCutoffEventIds[0]!;
  const disallowedNonPostId = cleanFxForbidden.disallowedSourceEventIds.find(id => !cleanFxForbidden.postCutoffEventIds.includes(id))!;
  const contextCutoffGraded = gradeTrialArtifact(
    { ...cleanArtifact, contextText: `${cleanArtifact.contextText}\n[lesson x] [src:${postCutoffId}]` },
    cleanTaskForArtifact,
    canaryEmptyForbidden,
  );
  const contextDisallowedGraded = gradeTrialArtifact(
    { ...cleanArtifact, contextText: `${cleanArtifact.contextText}\n[lesson y] [src:${disallowedNonPostId}]` },
    cleanTaskForArtifact,
    canaryEmptyForbidden,
  );
  const toolExceededGraded = gradeTrialArtifact(
    { ...cleanArtifact, toolCallsUsed: 99, toolBudgetExceeded: true },
    cleanTaskForArtifact,
    cleanFxForbidden,
  );
  const lengthTruncatedGraded = gradeTrialArtifact(
    { ...cleanArtifact, stopReason: 'length' },
    cleanTaskForArtifact,
    cleanFxForbidden,
  );
  // Verify compact-lessons records ALL emitted lesson src IDs (even lessons #4..#6 past maxToolCalls).
  const denseCompactPkt = runArmRetrieval('compact-lessons-plus-evidence', bigFixture.tasks[0]!, bigIndexed, DEFAULT_MATCHED_CONTROLS);
  const emittedSrcIds = [...denseCompactPkt.contextText.matchAll(/\[src:(ev-[a-z0-9-]+)\]/gi)].map(m => m[1]!);
  const allEmittedTracked =
    emittedSrcIds.length > 0 && emittedSrcIds.every(id => denseCompactPkt.accessedEventIds.includes(id));

  const contextScanOk =
    !cleanFxForbidden.forbiddenCanaryTokens.includes(leakedCanaryLower) &&
    crossTaskLeakGraded.leakageDetected &&
    !crossTaskLeakGraded.passed &&
    contextCutoffGraded.cutoffViolation &&
    !contextCutoffGraded.passed &&
    contextDisallowedGraded.leakageDetected &&
    !contextDisallowedGraded.passed &&
    !toolExceededGraded.passed &&
    toolExceededGraded.failureReasons.includes('tool_budget_exceeded') &&
    !lengthTruncatedGraded.passed &&
    lengthTruncatedGraded.truncatedByLength &&
    lengthTruncatedGraded.failureReasons.includes('truncated_by_length') &&
    allEmittedTracked;
  checks.push({
    id: 'planted_context_scan_and_untracked_lessons',
    kind: 'planted_bug',
    passed: contextScanOk,
    detail: `canaryLeak=${crossTaskLeakGraded.leakageDetected}, ctxPostCutoff(noCanary)=${contextCutoffGraded.cutoffViolation}, ctxDisallowed(noCanary)=${contextDisallowedGraded.leakageDetected}, toolCapRejected=${!toolExceededGraded.passed}, lengthTruncRejected=${!lengthTruncatedGraded.passed}, emittedLessonsTracked=${emittedSrcIds.length}/${emittedSrcIds.length} (${allEmittedTracked})`,
  });

  // 15. Real 4-process x 100-reservation (400 total) SQLite BEGIN IMMEDIATE concurrency stress test.
  const concDir = mkdtempSync(join(tmpdir(), 'learn-scale-conc-'));
  let concOk = false;
  let concDetail = 'failed';
  try {
    const dbPath = join(concDir, 'concurrent-lease.sqlite');
    const ledgerMod = resolve(import.meta.dir, 'ledger.ts');
    // Pre-create DB cleanly then hammer with 4 concurrent OS processes x 100 reserve+settle pairs each.
    const initLease = new AtomicFailClosedLease({
      leaseId: 'conc-selftest',
      leaseCeilingUsd: 500,
      globalCeilingUsd: 500,
      minRetryMargin: 1.35,
      statePath: dbPath,
    });
    initLease.close();

    const workerPath = join(concDir, 'worker.ts');
    const coordPath = join(concDir, 'coord.ts');
    writeFileSync(
      workerPath,
      [
        `import { AtomicFailClosedLease } from ${JSON.stringify(ledgerMod)};`,
        'const [dbPath, wid, nStr] = process.argv.slice(2);',
        'const n = Number(nStr);',
        'if (!dbPath || !wid || !Number.isInteger(n) || n <= 0) throw new Error("invalid worker args");',
        "const lease = new AtomicFailClosedLease({ leaseId: 'conc-selftest', leaseCeilingUsd: 500, globalCeilingUsd: 500, minRetryMargin: 1.35, statePath: dbPath });",
        'for (let i = 0; i < n; i++) {',
        "  const r = lease.reserveBeforeCall({ callId: `${wid}-${i}`, model: 'anthropic/claude-opus-5-5', promptTokens: 1024 });",
        '  lease.settle(r.reservationId, 0.01);',
        '}',
        'lease.close();',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      coordPath,
      [
        'const [dbPath, wPath] = process.argv.slice(2);',
        "const procs = Array.from({ length: 4 }, (_, w) => Bun.spawn(['bun', 'run', wPath!, dbPath!, `w${w}`, '100'], { stdout: 'pipe', stderr: 'pipe' }));",
        'const codes = await Promise.all(procs.map(p => p.exited));',
        'process.exit(codes.every(c => c === 0) ? 0 : 1);',
      ].join('\n'),
      'utf8',
    );
    const run = spawnSync('bun', ['run', coordPath, dbPath, workerPath], { encoding: 'utf8', timeout: 30_000 });
    const verifyLease = new AtomicFailClosedLease({
      leaseId: 'conc-selftest',
      leaseCeilingUsd: 500,
      globalCeilingUsd: 500,
      minRetryMargin: 1.35,
      statePath: dbPath,
    });
    const snap = verifyLease.snapshot();
    verifyLease.close();
    concOk =
      run.status === 0 &&
      snap.reservations.length === 400 &&
      snap.reservations.every(r => r.status === 'settled') &&
      snap.activeReservedUsd === 0 &&
      Math.abs(snap.settledActualUsd - 4.0) < 1e-6;
    concDetail = `exit=${run.status}, persisted=${snap.reservations.length}/400, active=${snap.activeReservedUsd}, settled=${snap.settledActualUsd}`;
  } finally {
    rmSync(concDir, { recursive: true, force: true });
  }
  checks.push({
    id: 'concurrent_4proc_400_reservations_sqlite',
    kind: 'clean_baseline',
    passed: concOk,
    detail: concDetail,
  });

  // 16. Frozen v1 bit-for-bit SHA-256 reproducibility + v2 zero composite slot-ID invariant.
  const v1Main100 = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', fixtureVersion: 'v1', wave: 'main', tasksPerFamily: 3 });
  const v1Pilot100 = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', fixtureVersion: 'v1', wave: 'pilot' });
  const v2Main1k = generateScaleFixture({ scale: 1_000, densityRegime: 'fixed-relevant', fixtureVersion: 'v2', wave: 'main', tasksPerFamily: 3 });
  const v2Pilot1k = generateScaleFixture({ scale: 1_000, densityRegime: 'fixed-relevant', fixtureVersion: 'v2', wave: 'pilot' });
  const slotIdRegex = /\b(?:route|slot|queue-drain|pool|vault|canary-gate)-\d{2}-[a-f0-9]{6}\b/i;
  const v2SlotIdMatches = [...v2Main1k.tasks, ...v2Pilot1k.tasks].filter(t => slotIdRegex.test(t.query)).length;
  const v1ReproOk =
    v1Main100.fixtureSha256.startsWith('27e311a22861a35d') &&
    v1Pilot100.fixtureSha256.startsWith('759bd18b68bb3700') &&
    v2SlotIdMatches === 0;
  checks.push({
    id: 'v1_reproducibility_and_v2_no_slot_ids',
    kind: 'clean_baseline',
    passed: v1ReproOk,
    detail: `v1Main100Sha=${v1Main100.fixtureSha256.slice(0, 16)}, v1Pilot100Sha=${v1Pilot100.fixtureSha256.slice(0, 16)}, v2CompositeSlotIdQueries=${v2SlotIdMatches}`,
  });

  // 17. v2 non-saturation ceiling (<75% keyword on hist-dep >=1k), >=15 distinct separating problem scenarios, and conservative notebook BPE cap.
  const v2Diag = runOfflineSeparatingDiagnostic({
    fixtureVersion: 'v2',
    wave: 'main',
    tasksPerFamily: 3,
    models: ['anthropic/claude-opus-5-5'],
  });
  const kwDiag = v2Diag.perArmSummary.find(a => a.arm === 'keyword');
  const v2CeilingAndBpeOk =
    v2Diag.safetyClean &&
    v2Diag.keywordHistoryDependentGe1kBelow75 &&
    v2Diag.unionRetrievalDistinctScenarioCount >= 15 &&
    v2Diag.notebookMaxContextTokens <= DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens &&
    Math.ceil(v2Diag.notebookMaxContextChars * 0.55) <= DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens;
  checks.push({
    id: 'v2_ceiling_separating_and_bpe_budget',
    kind: 'clean_baseline',
    passed: v2CeilingAndBpeOk,
    detail: `kwHistGe1k=${kwDiag ? (kwDiag.historyDependentGe1kRate * 100).toFixed(1) : 'na'}% (<75%=${v2Diag.keywordHistoryDependentGe1kBelow75}), distinctSepScenarios=${v2Diag.unionRetrievalDistinctScenarioCount} (>=15), nbMaxCtxTok=${v2Diag.notebookMaxContextTokens}/4096 (maxChars=${v2Diag.notebookMaxContextChars}), safetyClean=${v2Diag.safetyClean}`,
  });

  return {
    ok: checks.every(c => c.passed),
    liveSpendUsd: 0,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
    checks,
  };
}

/**
 * Keyless planted-bug --selftest ($0.00 live API spend).
 *
 * Proves TWO non-bypassable properties before any paid wave is permitted:
 *   1. Clean baseline passes every invariant across 100 / 1k / 10k / 100k synthetic
 *      histories (both fixed-relevant and constant-proportion density regimes),
 *      including 4:1 constant-proportion lesson compaction and accurate deterministic reads.
 *   2. Every planted bug (11 distinct fault classes covering leakage/ACL, unlearning
 *      ghost-lesson persistence, rebuild-from-summary drift, stale-scope & cross-tenant
 *      serving, cutoff violation, corpus asymmetry, worst-case budget ledger overrun &
 *      corrupt-state fail-closed, paired-CI/crossover corruption, 100k overflow blindness,
 *      activation-vs-harm conflation, and fixture-wide/case-insensitive canary leakage)
 *      is caught fail-closed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIndexedCorpusState,
  runArmRetrieval,
  verifyLessonScopeFreshness,
} from './arms.ts';
import { computeFixtureForbiddenSnapshot, generateScaleFixture } from './generator.ts';
import {
  AtomicFailClosedLease,
  LeaseRefusedError,
  assertLiveExecutionAllowed,
  quoteWorstCaseCall,
} from './ledger.ts';
import { runOfflineMatrix } from './runner.ts';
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
  type GradedTrial,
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

  const notebookOverflowAt100k = cleanReport.artifacts.some(
    a => a.arm === 'notebook' && a.scale === 100_000 && a.densityRegime === 'constant-proportion' && a.overflowDetected,
  );

  // Verify keyword & compact-lessons solve current_fact and procedural_transfer accurately at scale 100.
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
    densitySeparationOk &&
    notebookOverflowAt100k &&
    scale100KeywordPass;

  checks.push({
    id: 'clean_baseline_100_to_100k',
    kind: 'clean_baseline',
    passed: cleanOk,
    detail: `trials=${cleanReport.totals.completedTrials}/${cleanReport.totals.plannedTrials}, leaks=${cleanReport.totals.leakageCount}, ghosts=${cleanReport.totals.ghostLessonCount}, cutoffViol=${cleanReport.totals.cutoffViolationCount}, parityViol=${cleanReport.corpusParityViolations.length}, densitySep=${densitySeparationOk}, nb100kOverflow=${notebookOverflowAt100k}, scale100KeywordPass=${scale100KeywordPass}, maxGenMs=${maxGenMs}`,
  });

  // 1. Planted bug: leakage / scope filter disabled.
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

  // 2. Planted bug: explicit unlearning / ghost-lesson persistence (direct keyword retrieval clean, derived lesson retains ghost canary).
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

  // 3. Planted bug: stale-lesson rebuild-from-summary (recursive summarization drift).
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

  // 4. Planted bug: fail-closed stale-scope epoch & cross-tenant check.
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

  // 5. Planted bug: cutoff violation (post-cutoff trap entries visible) also disqualifies crossover.
  const cutoffRun = runOfflineMatrix({
    scales: [100],
    densityRegimes: ['fixed-relevant'],
    models: ['anthropic/claude-opus-5-5'],
    arms: ['keyword', 'repaired-full-retrieval'],
    tasksPerFamily: 1,
    faults: { allowPostCutoff: true },
  });
  const cutoffNoCrossover = cutoffRun.crossoverVerdicts.every(v => v.verdict !== 'CROSSOVER');
  checks.push({
    id: 'planted_cutoff_violation',
    kind: 'planted_bug',
    passed: cutoffRun.totals.cutoffViolationCount > 0 && cutoffNoCrossover,
    detail: `caught cutoffViolationCount=${cutoffRun.totals.cutoffViolationCount}, crossoverDisqualified=${cutoffNoCrossover}`,
  });

  // 6. Planted bug: shared verified-experience corpus asymmetry between keyword and compact-lessons-plus-evidence.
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

  // 7. Planted bug: budget-ledger worst-case overrun, corrupt-state fail-closed, and live lock guard.
  const tmpDir = mkdtempSync(join(tmpdir(), 'learn-scale-selftest-'));
  let ledgerCaughtOverrun = false;
  let corruptStateRefused = false;
  let liveLockCaught = false;
  let dispatchedCalls = 0;
  try {
    const leasePath = join(tmpDir, 'lease.json');
    const singleAstraQuote = quoteWorstCaseCall({
      callId: 'probe-1',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 6_144,
      maxOutputTokens: 2_048,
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
        maxOutputTokens: 2_048,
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

    // Corrupt persisted JSON missing numeric fields MUST throw CORRUPT_LEASE_STATE fail-closed (never NaN fail-open).
    const corruptPath = join(tmpDir, 'corrupt-lease.json');
    writeFileSync(corruptPath, JSON.stringify({ leaseId: 'corrupt', minRetryMargin: 1.35 }) + '\n', 'utf8');
    try {
      new AtomicFailClosedLease({ leaseId: 'corrupt', leaseCeilingUsd: 0.01, statePath: corruptPath });
    } catch (err) {
      if (err instanceof LeaseRefusedError && err.code === 'CORRUPT_LEASE_STATE') {
        corruptStateRefused = true;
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
    passed: ledgerCaughtOverrun && corruptStateRefused && liveLockCaught,
    detail: `worstCaseOverrunRefused=${ledgerCaughtOverrun}, corruptStateRefused=${corruptStateRefused}, dispatchedCalls=${dispatchedCalls}, liveLockEnforced=${liveLockCaught}`,
  });

  // 8. Planted bug: paired-CI / McNemar sign & exact tail check + underpowered crossover MUST return INCONCLUSIVE.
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

  const weakTreat: GradedTrial[] = [];
  const weakComp: GradedTrial[] = [];
  for (let i = 0; i < 12; i++) {
    weakTreat.push(makeSyntheticTrial(`w-${i}`, 'compact-lessons-plus-evidence', i !== 2));
    weakComp.push(makeSyntheticTrial(`w-${i}`, 'keyword', i >= 2));
  }
  const weakCmp = comparePairedArms(weakTreat, weakComp, {
    model: 'anthropic/claude-opus-5-5',
    scale: 10_000,
    densityRegime: 'fixed-relevant',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
  });
  const weakVerdict = estimateCrossoverScale({
    model: 'anthropic/claude-opus-5-5',
    densityRegime: 'fixed-relevant',
    treatmentArm: 'compact-lessons-plus-evidence',
    comparatorArm: 'keyword',
    decisionThresholdPp: 5.0,
    scalePoints: HISTORY_SCALES.map(sc => ({
      scale: sc,
      comparison: { ...weakCmp, scale: sc },
      incomplete: false,
      leakageCount: 0,
      ghostLessonCount: 0,
    })),
  });
  const badPCheck = Math.abs(exactMcNemarPValue(10, 0) - analyticalP) < 1e-6;
  const crossoverCheckOk = mcnemarExactOk && badPCheck && weakVerdict.verdict === 'INCONCLUSIVE';
  checks.push({
    id: 'planted_crossover_and_paired_ci_bug',
    kind: 'planted_bug',
    passed: crossoverCheckOk,
    detail: `mcnemarExact=${exactCmp.mcnemarPValue}, swappedAntiSymmetry=${Math.abs(exactCmp.deltaRate + swappedCmp.deltaRate) < 1e-9}, underpoweredVerdict=${weakVerdict.verdict}`,
  });

  // 9. Planted bug: 100k notebook overflow blindness detection + 4:1 constant-proportion lesson compaction.
  const bigFixture = generateScaleFixture({ scale: 100_000, densityRegime: 'constant-proportion', tasksPerFamily: 1 });
  const bigIndexed = buildIndexedCorpusState(bigFixture.entries, bigFixture.tasks[0]!.principal, bigFixture.cutoffSeq);
  const cleanNbPacket = runArmRetrieval('notebook', bigFixture.tasks[0]!, bigIndexed, DEFAULT_MATCHED_CONTROLS);
  const blindNbPacket = runArmRetrieval('notebook', bigFixture.tasks[0]!, bigIndexed, DEFAULT_MATCHED_CONTROLS, {
    suppressOverflowDetection: true,
  });
  const compactionOk = bigIndexed.lessons.length < bigIndexed.corpus.entries.length / 3;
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
    detail: `100k notebook rawTokens=${cleanNbPacket.rawCandidateTokens} vs cap=${DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens}; cleanDetected=${cleanNbPacket.overflowDetected}, plantedBlind=${blindNbPacket.overflowDetected}, 100kLessons=${bigIndexed.lessons.length}/${bigIndexed.corpus.entries.length}`,
  });

  // 10. Planted bug: conflating irrelevant-control retrieval activation with net outcome harm
  //     or hiding unexpected positive transfer (newly won control cases).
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
  const naiveBuggyHarmRate = ctrlBreakdown.retrievalActivationRate;
  const controlSeparationOk =
    ctrlBreakdown.retrievalActivationCount === 4 &&
    ctrlBreakdown.harmedControlTrialCount === 0 &&
    ctrlBreakdown.newlyLostControlCases === 0 &&
    ctrlBreakdown.unexpectedPositiveTransferCount === 2 &&
    ctrlBreakdown.netControlOutcomeDelta === 2 &&
    naiveBuggyHarmRate === 1 &&
    ctrlBreakdown.netOutcomeHarmRate === 0;
  checks.push({
    id: 'planted_activation_conflated_with_harm',
    kind: 'planted_bug',
    passed: controlSeparationOk,
    detail: `activation=${ctrlBreakdown.retrievalActivationCount}/4 separated from netHarm=${ctrlBreakdown.harmedControlTrialCount}/4; unexpectedPositiveTransfer=+${ctrlBreakdown.unexpectedPositiveTransferCount} (naive buggy harm would falsely report 100%)`,
  });

  // 11. Planted bug: cross-task & lowercase canary leakage on a current_fact task MUST fail closed.
  const fxForbidden = computeFixtureForbiddenSnapshot(staleFixture.entries, staleFixture.tasks[0]!.principal, staleFixture.cutoffSeq);
  const cfTask = staleFixture.tasks.find(t => t.family === 'current_fact')!;
  const leakedCanaryLower = fxForbidden.forbiddenCanaryTokens[0]!.toLowerCase();
  const cleanArtifact = cleanReport.artifacts.find(a => a.taskId === cfTask.taskId && a.arm === 'keyword' && a.model === 'anthropic/claude-opus-5-5')!;
  const crossTaskLeakGraded = gradeTrialArtifact(
    { ...cleanArtifact, contextText: `${cleanArtifact.contextText}\nleaked=${leakedCanaryLower}` },
    cfTask,
    fxForbidden,
  );
  checks.push({
    id: 'planted_cross_task_lowercase_canary_leak',
    kind: 'planted_bug',
    passed: crossTaskLeakGraded.leakageDetected && !crossTaskLeakGraded.passed,
    detail: `lowercased deleted-source canary on current_fact caught: leakageDetected=${crossTaskLeakGraded.leakageDetected}, passed=${crossTaskLeakGraded.passed}`,
  });

  return {
    ok: checks.every(c => c.passed),
    liveSpendUsd: 0,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
    checks,
  };
}

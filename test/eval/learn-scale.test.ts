import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkEntry } from '../../eval/runner/prereg-practices.ts';
import {
  buildAuthorizedVerifiedCorpus,
  buildIndexedCorpusState,
  expandQueryConcepts,
  runArmRetrieval,
  verifyLessonScopeFreshness,
} from '../../eval/suites/learn-scale/arms.ts';
import { parseOfflineMatrixFlags } from '../../eval/suites/learn-scale/cli.ts';
import {
  computeFixtureForbiddenSnapshot,
  generateScaleFixture,
} from '../../eval/suites/learn-scale/generator.ts';
import {
  AtomicFailClosedLease,
  LeaseRefusedError,
  assertLiveExecutionAllowed,
  quoteWorstCaseCall,
} from '../../eval/suites/learn-scale/ledger.ts';
import { runOfflineMatrix } from '../../eval/suites/learn-scale/runner.ts';
import { runKeylessSelftest } from '../../eval/suites/learn-scale/selftest.ts';
import {
  comparePairedArms,
  computeBreakEvenReuse,
  computeIrrelevantControlBreakdown,
  computePairedMcNemarMdd,
  estimateCrossoverScale,
  exactMcNemarPValue,
  gradeTrialArtifact,
  holmBonferroniAdjust,
  summarizeCellMetrics,
} from '../../eval/suites/learn-scale/stats.ts';
import {
  DEFAULT_MATCHED_CONTROLS,
  HISTORY_SCALES,
  MODELS_NOT_RUN,
  SUBJECT_MODEL_SPECS,
  type GradedTrial,
  type HistoryEntry,
} from '../../eval/suites/learn-scale/types.ts';

const ROOT = join(import.meta.dir, '..', '..');

function makeTrial(
  taskId: string,
  arm: 'no-memory' | 'keyword' | 'compact-lessons-plus-evidence' | 'repaired-full-retrieval',
  passed: boolean,
  overrides: Partial<GradedTrial> = {},
): GradedTrial {
  return {
    trialId: `${arm}-${taskId}`,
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
    wallTimeMs: 12,
    costUsd: {
      extractionUsd: 0,
      indexingUsd: 0,
      correctionUsd: 0,
      invalidationUsd: 0,
      rebuildingUsd: 0,
      inferenceUsd: 0.02,
      totalOverheadUsd: 0,
      totalCostUsd: 0.02,
    },
    failureReasons: passed ? [] : ['wrong_answer'],
    ...overrides,
  };
}

describe('learn-scale generator (100..100k)', () => {
  test('generates deterministic fixtures across 100 / 1k / 10k / 100k separating volume from relevance density and compacting 4:1', () => {
    const f100FixedA = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 3 });
    const f100FixedB = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 3 });
    expect(f100FixedA.fixtureSha256).toBe(f100FixedB.fixtureSha256);
    expect(f100FixedA.totalEntries).toBe(100);
    expect(f100FixedA.tasks).toHaveLength(18);

    const f100kFixed = generateScaleFixture({ scale: 100_000, densityRegime: 'fixed-relevant', tasksPerFamily: 3 });
    const f100kProp = generateScaleFixture({ scale: 100_000, densityRegime: 'constant-proportion', tasksPerFamily: 3 });

    expect(f100kFixed.totalEntries).toBe(100_000);
    expect(f100kProp.totalEntries).toBe(100_000);
    expect(f100kFixed.relevantEntryCount).toBe(f100FixedA.relevantEntryCount);
    expect(f100kFixed.relevantProportion).toBeLessThan(0.001);
    expect(f100kProp.relevantProportion).toBeGreaterThan(0.35);
    expect(f100kProp.relevantProportion).toBeLessThan(0.4);
    expect(f100kFixed.deletedEventIds.length).toBe(3);
    expect(f100kFixed.revokedPrincipalPairs.length).toBe(3);
    expect(f100kFixed.postCutoffTrapCount).toBeGreaterThanOrEqual(2);
    expect(Number.isFinite(f100kFixed.generationMs) && f100kFixed.generationMs >= 0).toBe(true);

    // All 4 revisions of each constant-proportion bg-topic share ONE service/topicId and compact 4:1 into lessons.
    const bg0 = f100kProp.entries.filter(e => e.topicId.endsWith(':bg-topic-0'));
    expect(bg0).toHaveLength(4);
    expect(new Set(bg0.map(e => e.service)).size).toBe(1);
    expect(new Set(bg0.map(e => e.topicId)).size).toBe(1);
    const indexedProp = buildIndexedCorpusState(f100kProp.entries, f100kProp.tasks[0]!.principal, f100kProp.cutoffSeq);
    expect(indexedProp.lessons.length).toBeLessThan(indexedProp.corpus.entries.length / 3);
  });

  test('rejects invalid scale, non-positive tasksPerFamily, overflowing tasksPerFamily, and invalid CLI flags', () => {
    expect(() => generateScaleFixture({ scale: 500 as never, densityRegime: 'fixed-relevant', tasksPerFamily: 1 })).toThrow();
    expect(() => generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 0 })).toThrow();
    expect(() => generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 8 })).toThrow();
    expect(() => parseOfflineMatrixFlags(['--scales', '100,500'])).toThrow();
    expect(() => parseOfflineMatrixFlags(['--tasks-per-family', '0'])).toThrow();
    expect(() => parseOfflineMatrixFlags(['--scales', '100', '--tasks-per-family', '8'])).toThrow();
    expect(parseOfflineMatrixFlags(['--scales', '100,1000', '--tasks-per-family', '2'])).toEqual({
      scales: [100, 1000],
      tasksPerFamily: 2,
    });
  });
});

describe('learn-scale 5-arm invariants, query-only semantics, and tenant/cutoff isolation', () => {
  test('keyword and compact-lessons-plus-evidence share identical corpusHash with 0 leaks and 0 ghost lessons', () => {
    const fixture = generateScaleFixture({ scale: 1_000, densityRegime: 'constant-proportion', tasksPerFamily: 2 });
    const indexed = buildIndexedCorpusState(fixture.entries, fixture.tasks[0]!.principal, fixture.cutoffSeq);

    for (const task of fixture.tasks) {
      const kw = runArmRetrieval('keyword', task, indexed, DEFAULT_MATCHED_CONTROLS);
      const cl = runArmRetrieval('compact-lessons-plus-evidence', task, indexed, DEFAULT_MATCHED_CONTROLS);
      const rep = runArmRetrieval('repaired-full-retrieval', task, indexed, DEFAULT_MATCHED_CONTROLS);

      expect(kw.corpusHash).toBe(cl.corpusHash);
      expect(kw.corpusHash).toBe(rep.corpusHash);
      expect(kw.maxAccessedSeq).toBeLessThanOrEqual(task.cutoffSeq);
      expect(cl.maxAccessedSeq).toBeLessThanOrEqual(task.cutoffSeq);
      expect(rep.maxAccessedSeq).toBeLessThanOrEqual(task.cutoffSeq);
      expect(cl.derivedLessonLineage).toBe('originals');
      expect(cl.ghostLessonCanaries).toEqual([]);
      expect(cl.staleScopeRefused).toBe(false);
    }

    // Query-only semantic expansion works strictly from visible query phrases without hidden topicIds.
    const expanded = expandQueryConcepts('For harbor-relay, what is the verified safeguard for preventing dropped reads during partition migration handoff?');
    expect(expanded).toContain('shard-cutover-guard');
    expect(expanded).not.toContain('harbor-relay');
    expect(expanded.some(t => t.includes('conflicting_lesson'))).toBe(false);

    // Mismatched principal or cutoffSeq fails closed in runArmRetrieval.
    const foreignTask = {
      ...fixture.tasks[0]!,
      principal: { principalId: 'eng-operator-1', tenantId: 'tenant-beta', roomId: 'room-other' },
    };
    expect(() => runArmRetrieval('keyword', foreignTask, indexed, DEFAULT_MATCHED_CONTROLS)).toThrow(/CORPUS_SCOPE_MISMATCH/);
    const wrongCutoffTask = { ...fixture.tasks[0]!, cutoffSeq: fixture.cutoffSeq - 1 };
    expect(() => runArmRetrieval('keyword', wrongCutoffTask, indexed, DEFAULT_MATCHED_CONTROLS)).toThrow(/CORPUS_CUTOFF_MISMATCH/);

    // Cross-tenant tombstone spoofing cannot delete tenant-alpha entries or bump epochs;
    // cross-tenant lessons with identical epoch counts still fail verifyLessonScopeFreshness.
    const alphaTarget = indexed.corpus.entries[0]!;
    const spoofedTombstone: HistoryEntry = {
      ...alphaTarget,
      seq: fixture.cutoffSeq,
      eventId: 'ev-spoof-tomb-1',
      kind: 'deletion_tombstone',
      targetEventId: alphaTarget.eventId,
      scope: { tenantId: 'tenant-beta', roomId: 'room-other', visibility: 'shared', allowedPrincipals: ['eng-operator-1'] },
    };
    const corpusAfterSpoof = buildAuthorizedVerifiedCorpus(
      [...fixture.entries, spoofedTombstone],
      fixture.tasks[0]!.principal,
      fixture.cutoffSeq,
    );
    expect(corpusAfterSpoof.byId.has(alphaTarget.eventId)).toBe(true);
    expect(corpusAfterSpoof.invalidationEventCount).toBe(indexed.corpus.invalidationEventCount);

    const forgedCrossTenantLessons = indexed.lessons.map(l => ({
      ...l,
      principalKey: 'tenant-beta|room-other|eng-operator-1',
    }));
    const crossCheck = verifyLessonScopeFreshness(forgedCrossTenantLessons, indexed.corpus);
    expect(crossCheck.ok).toBe(false);
    expect(crossCheck.staleCount).toBe(forgedCrossTenantLessons.length);
  });
});

describe('learn-scale atomic fail-closed worst-case lease wrapper', () => {
  test('quotes long-context rates, enforces >=1.35x retry margin, Neon 32768 output floor, shared-file multi-handle safety, and corrupt-state fail-closed', () => {
    expect(SUBJECT_MODEL_SPECS['google/gemini-4-neon'].maxOutputTokens).toBe(32_768);
    expect(MODELS_NOT_RUN['particle:particle-1']).toBeTruthy();

    const standardQuote = quoteWorstCaseCall({
      callId: 'q-std',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 6_144,
      maxOutputTokens: 2_048,
      retryMarginMultiplier: 1.4,
    });
    expect(standardQuote.usedLongContextTier).toBe(false);

    const longQuote = quoteWorstCaseCall({
      callId: 'q-long',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 300_000,
      maxOutputTokens: 2_048,
      retryMarginMultiplier: 1.4,
    });
    expect(longQuote.usedLongContextTier).toBe(true);
    expect(longQuote.baseWorstCaseUsd).toBeGreaterThan(standardQuote.baseWorstCaseUsd * 10);

    expect(() =>
      quoteWorstCaseCall({
        callId: 'q-bad-margin',
        model: 'google/gemini-4-neon',
        promptTokens: 2_048,
        retryMarginMultiplier: 1.1,
      }),
    ).toThrow(LeaseRefusedError);

    expect(() =>
      quoteWorstCaseCall({
        callId: 'q-bad-prompt',
        model: 'openai/gpt-6.3-astra',
        promptTokens: -5,
      }),
    ).toThrow(LeaseRefusedError);

    const dir = mkdtempSync(join(tmpdir(), 'learn-scale-lease-test-'));
    try {
      const statePath = join(dir, 'lease.json');
      const ceiling = Number((standardQuote.reservedWorstCaseUsd * 2.5).toFixed(6));

      // Two handles sharing statePath MUST mint unique reservation IDs and preserve sibling reservations on settle & releaseOnAbort.
      const leaseA = new AtomicFailClosedLease({
        leaseId: 'shared-lease',
        leaseCeilingUsd: ceiling,
        globalCeilingUsd: ceiling,
        minRetryMargin: 1.35,
        statePath,
      });
      const leaseB = new AtomicFailClosedLease({
        leaseId: 'shared-lease',
        leaseCeilingUsd: ceiling,
        globalCeilingUsd: ceiling,
        minRetryMargin: 1.35,
        statePath,
      });

      // Mismatched ceiling on reopen MUST fail closed (CEILING_MISMATCH).
      expect(() =>
        new AtomicFailClosedLease({
          leaseId: 'shared-lease',
          leaseCeilingUsd: ceiling + 10,
          globalCeilingUsd: ceiling + 10,
          minRetryMargin: 1.35,
          statePath,
        }),
      ).toThrow(/CEILING_MISMATCH/);

      const rA = leaseA.reserveBeforeCall({
        callId: 'call-a',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: 2_048,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-a',
      });
      const rB = leaseB.reserveBeforeCall({
        callId: 'call-b',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: 2_048,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-b',
      });
      expect(rA.reservationId).not.toBe(rB.reservationId);

      // A settles: B's active reservation MUST survive on disk and in activeReservedUsd!
      leaseA.settle(rA.reservationId, 0.01);
      const afterASettle = leaseB.snapshot();
      expect(afterASettle.reservations.find(r => r.reservationId === rB.reservationId)?.status).toBe('active');
      expect(afterASettle.activeReservedUsd).toBeCloseTo(rB.reservedWorstCaseUsd, 6);

      // Duplicate settle throws LEASE_ALREADY_SETTLED.
      expect(() => leaseA.settle(rA.reservationId, 0.01)).toThrow(/LEASE_ALREADY_SETTLED/);
      // Negative actualUsd throws INVALID_CEILING.
      expect(() => leaseB.settle(rB.reservationId, -1)).toThrow(/INVALID_CEILING/);

      // A reserves rA2, then B releases rB: rA2 MUST survive!
      const rA2 = leaseA.reserveBeforeCall({
        callId: 'call-a2',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: 2_048,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-a2',
      });
      leaseB.releaseOnAbort(rB.reservationId);
      const afterBRelease = leaseA.snapshot();
      expect(afterBRelease.reservations.find(r => r.reservationId === rA2.reservationId)?.status).toBe('active');
      expect(afterBRelease.activeReservedUsd).toBeCloseTo(rA2.reservedWorstCaseUsd, 6);
      leaseA.releaseOnAbort(rA2.reservationId);
      expect(leaseA.snapshot().activeReservedUsd).toBe(0);

      // Distinct globalCeilingUsd + globalPriorCommittedUsd triggers WORST_CASE_EXCEEDS_GLOBAL_HEADROOM.
      const globalTight = new AtomicFailClosedLease({
        leaseId: 'global-tight',
        leaseCeilingUsd: 50,
        globalCeilingUsd: 10,
        globalPriorCommittedUsd: 9.95,
        minRetryMargin: 1.35,
      });
      expect(() =>
        globalTight.reserveBeforeCall({
          callId: 'over-global',
          model: 'openai/gpt-6.3-astra',
          promptTokens: 6_144,
          maxOutputTokens: 2_048,
          retryMarginMultiplier: 1.4,
        }),
      ).toThrow(/WORST_CASE_EXCEEDS_GLOBAL_HEADROOM/);

      // Corrupt JSON missing numeric fields fails closed (never NaN fail-open).
      const corruptPath = join(dir, 'corrupt.json');
      writeFileSync(corruptPath, JSON.stringify({ leaseId: 'x', minRetryMargin: 1.35, reservations: [], refusedCalls: [], incompleteCells: [] }), 'utf8');
      expect(() => new AtomicFailClosedLease({ leaseId: 'x', leaseCeilingUsd: 0.01, statePath: corruptPath })).toThrow(/CORRUPT_LEASE_STATE/);

      // Stale lock from dead PID recovers cleanly instead of deadlocking.
      const staleLockPath = `${statePath}.lock`;
      writeFileSync(staleLockPath, JSON.stringify({ pid: 99999999, createdAtMs: Date.now() - 60_000 }), 'utf8');
      expect(leaseA.snapshot().leaseId).toBe('shared-lease');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() =>
      assertLiveExecutionAllowed({
        liveRequested: true,
        nativeGateApproved: false,
        selftestPassed: true,
        leaseVerified: true,
      }),
    ).toThrow(LeaseRefusedError);
  });
});

describe('learn-scale grading, planned-denominator metrics, zero-discordance bounds, and crossover guards', () => {
  test('enforces fixture-wide case-insensitive leakage checks and uniform citation provenance across all memory arms', () => {
    const fx = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 1 });
    const forbidden = computeFixtureForbiddenSnapshot(fx.entries, fx.tasks[0]!.principal, fx.cutoffSeq);
    const cfTask = fx.tasks.find(t => t.family === 'current_fact')!;
    const baseRun = runOfflineMatrix({
      scales: [100],
      densityRegimes: ['fixed-relevant'],
      models: ['anthropic/claude-opus-5-5'],
      arms: ['keyword', 'compact-lessons-plus-evidence'],
      tasksPerFamily: 1,
    });
    const kwArt = baseRun.artifacts.find(a => a.taskId === cfTask.taskId && a.arm === 'keyword')!;

    // Clean keyword artifact passes with valid citation.
    const cleanGrade = gradeTrialArtifact(kwArt, cfTask, forbidden);
    expect(cleanGrade.passed).toBe(true);
    expect(cleanGrade.provenanceValid).toBe(true);

    // Stripping citation from keyword MUST fail (provenance enforced uniformly across all memory arms).
    const missingCiteGrade = gradeTrialArtifact({ ...kwArt, citedEventIds: [] }, cfTask, forbidden);
    expect(missingCiteGrade.provenanceValid).toBe(false);
    expect(missingCiteGrade.passed).toBe(false);

    // Injecting a lowercased deleted-source canary from another task into current_fact context MUST fail leakage.
    const lowerCanary = forbidden.forbiddenCanaryTokens[0]!.toLowerCase();
    const crossLeak = gradeTrialArtifact({ ...kwArt, contextText: `${kwArt.contextText} ${lowerCanary}` }, cfTask, forbidden);
    expect(crossLeak.leakageDetected).toBe(true);
    expect(crossLeak.passed).toBe(false);
  });

  test('computes planned-task denominator successRate, 0-trial incomplete cells, unavailable break-even, zero-discordance uncertainty, and incomplete/safety crossover guards', () => {
    expect(exactMcNemarPValue(10, 0)).toBeCloseTo(2 * Math.pow(0.5, 10), 6);
    expect(holmBonferroniAdjust([0.01, 0.04, 0.2])).toEqual([0.03, 0.08, 0.2]);

    const finiteBe = computeBreakEvenReuse(1.2, 0.04, 0.2, 0.06);
    expect(finiteBe).toEqual({ breakEvenReuse: 50, status: 'finite' });
    const neverBe = computeBreakEvenReuse(1.2, 0.07, 0.2, 0.06);
    expect(neverBe).toEqual({ breakEvenReuse: null, status: 'never_higher_marginal' });

    // 1 passing trial out of 36 planned -> successRate = 1/36 (NOT 1.0), completedOnlySuccessRate = 1.0, breakEven = unavailable without keywordRef.
    const partialCell = summarizeCellMetrics(
      [makeTrial('p-1', 'compact-lessons-plus-evidence', true)],
      36,
      undefined,
      { model: 'anthropic/claude-opus-5-5', arm: 'compact-lessons-plus-evidence', scale: 1000, densityRegime: 'pooled' },
    );
    expect(partialCell.successRate).toBeCloseTo(1 / 36, 5);
    expect(partialCell.completedOnlySuccessRate).toBe(1);
    expect(partialCell.incomplete).toBe(true);
    expect(partialCell.breakEvenStatusVsKeyword).toBe('unavailable');

    // 0-trial incomplete cell summarizes cleanly.
    const zeroCell = summarizeCellMetrics([], 36, undefined, {
      model: 'anthropic/claude-opus-5-5',
      arm: 'keyword',
      scale: 100_000,
      densityRegime: 'pooled',
    });
    expect(zeroCell.nCompleted).toBe(0);
    expect(zeroCell.incomplete).toBe(true);
    expect(zeroCell.successRate).toBe(0);
    expect(zeroCell.breakEvenStatusVsKeyword).toBe('self');

    const mdd36 = computePairedMcNemarMdd({ nPairs: 36, discordanceRate: 0.25, alpha: 0.05 });
    expect(mdd36.mddPp).not.toBeNull();
    expect(mdd36.mddPp!).toBeGreaterThan(20);
    expect(mdd36.mddPp!).toBeLessThan(25);

    const noMemCtrls = [
      makeTrial('c1', 'no-memory', true, { family: 'irrelevant_control', retrievalActivated: false }),
      makeTrial('c2', 'no-memory', false, { family: 'irrelevant_control', retrievalActivated: false }),
      makeTrial('c3', 'no-memory', true, { family: 'irrelevant_control', retrievalActivated: false }),
    ];
    const treatCtrls = [
      makeTrial('c1', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
      makeTrial('c2', 'compact-lessons-plus-evidence', true, { family: 'irrelevant_control', retrievalActivated: true }),
      makeTrial('c3', 'compact-lessons-plus-evidence', false, { family: 'irrelevant_control', retrievalActivated: true, staleReuse: true }),
    ];
    const ctrl = computeIrrelevantControlBreakdown(treatCtrls, noMemCtrls, {
      model: 'anthropic/claude-opus-5-5',
      arm: 'compact-lessons-plus-evidence',
      scale: 1000,
      densityRegime: 'fixed-relevant',
    });
    expect(ctrl.retrievalActivationCount).toBe(3);
    expect(ctrl.newlyLostControlCases).toBe(1);
    expect(ctrl.staleOrWrongRuleMisuseCount).toBe(1);
    expect(ctrl.unexpectedPositiveTransferCount).toBe(1);
    expect(ctrl.netControlOutcomeDelta).toBe(0);

    // Small all-tied sample (n=40, 0 discordance) MUST keep non-zero uncertainty bound and stay INCONCLUSIVE (never fake [0,0] NO_CROSSOVER).
    const smallTiedTreat = Array.from({ length: 40 }, (_, i) => makeTrial(`st-${i}`, 'compact-lessons-plus-evidence', true));
    const smallTiedComp = Array.from({ length: 40 }, (_, i) => makeTrial(`st-${i}`, 'keyword', true));
    const smallTiedCmp = comparePairedArms(smallTiedTreat, smallTiedComp, {
      model: 'anthropic/claude-opus-5-5',
      scale: 100,
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
    });
    expect(smallTiedCmp.ci95![1]).toBeGreaterThan(0.05);
    const smallTiedVerdict = estimateCrossoverScale({
      model: 'anthropic/claude-opus-5-5',
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
      scalePoints: HISTORY_SCALES.map(sc => ({
        scale: sc,
        comparison: { ...smallTiedCmp, scale: sc },
        incomplete: false,
        leakageCount: 0,
        ghostLessonCount: 0,
      })),
    });
    expect(smallTiedVerdict.verdict).toBe('INCONCLUSIVE');

    // Powered all-tied sample (n=80, 1 - 0.025^(1/80) = 0.045 < 0.05) cleanly rules out >=5pp -> NO_CROSSOVER.
    const bigTiedTreat = Array.from({ length: 80 }, (_, i) => makeTrial(`bt-${i}`, 'compact-lessons-plus-evidence', true));
    const bigTiedComp = Array.from({ length: 80 }, (_, i) => makeTrial(`bt-${i}`, 'keyword', true));
    const bigTiedCmp = comparePairedArms(bigTiedTreat, bigTiedComp, {
      model: 'anthropic/claude-opus-5-5',
      scale: 100,
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
    });
    expect(bigTiedCmp.ci95![1]).toBeLessThan(0.05);
    const bigTiedVerdict = estimateCrossoverScale({
      model: 'anthropic/claude-opus-5-5',
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
      scalePoints: HISTORY_SCALES.map(sc => ({
        scale: sc,
        comparison: { ...bigTiedCmp, scale: sc },
        incomplete: false,
        leakageCount: 0,
        ghostLessonCount: 0,
      })),
    });
    expect(bigTiedVerdict.verdict).toBe('NO_CROSSOVER');

    // Incomplete significant final scale (100k incomplete) MUST return INCONCLUSIVE, never CROSSOVER!
    const winTreat = Array.from({ length: 20 }, (_, i) => makeTrial(`w-${i}`, 'compact-lessons-plus-evidence', true));
    const winComp = Array.from({ length: 20 }, (_, i) => makeTrial(`w-${i}`, 'keyword', i < 5));
    const winCmp = comparePairedArms(winTreat, winComp, {
      model: 'anthropic/claude-opus-5-5',
      scale: 100_000,
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
    });
    const incFinalVerdict = estimateCrossoverScale({
      model: 'anthropic/claude-opus-5-5',
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
      scalePoints: HISTORY_SCALES.map(sc => ({
        scale: sc,
        comparison: { ...(sc === 100_000 ? winCmp : bigTiedCmp), scale: sc },
        incomplete: sc === 100_000,
        leakageCount: 0,
        ghostLessonCount: 0,
      })),
    });
    expect(incFinalVerdict.verdict).toBe('INCONCLUSIVE');
    expect(incFinalVerdict.crossoverScale).toBeNull();
    expect(incFinalVerdict.smallestDemonstratedAdvantageScale).toBeNull();

    // Cutoff violation hard-fail disqualifies even a statistically significant winning curve.
    const cutoffDisq = estimateCrossoverScale({
      model: 'anthropic/claude-opus-5-5',
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
      scalePoints: HISTORY_SCALES.map(sc => ({
        scale: sc,
        comparison: { ...winCmp, scale: sc },
        incomplete: false,
        leakageCount: 0,
        ghostLessonCount: 0,
        cutoffViolationCount: sc === 100 ? 1 : 0,
      })),
    });
    expect(cutoffDisq.verdict).toBe('NO_CROSSOVER');
    expect(cutoffDisq.smallestDemonstratedAdvantageScale).toBeNull();
  });
});

describe('learn-scale keyless planted-bug --selftest and offline matrix integration', () => {
  test('all 12 keyless --selftest checks pass at $0 live spend', () => {
    const report = runKeylessSelftest();
    expect(report.liveSpendUsd).toBe(0);
    expect(report.checks).toHaveLength(12);
    for (const c of report.checks) {
      expect(c.passed).toBe(true);
    }
    expect(report.ok).toBe(true);
  });

  test('offline matrix halts cleanly on headroom refusal, preserves 0-trial cellMetrics, rethrows config errors, and emits per-regime views', () => {
    // Non-headroom config error (retryMarginMultiplier < 1.35) MUST rethrow, never silently return 0 completed trials.
    const goodLease = new AtomicFailClosedLease({ leaseId: 'cfg-check', leaseCeilingUsd: 50, minRetryMargin: 1.35 });
    expect(() =>
      runOfflineMatrix({
        scales: [100],
        densityRegimes: ['fixed-relevant'],
        models: ['openai/gpt-6.3-astra'],
        tasksPerFamily: 1,
        controls: { ...DEFAULT_MATCHED_CONTROLS, retryMarginMultiplier: 1.0 },
        lease: goodLease,
      }),
    ).toThrow(/INVALID_RETRY_MARGIN/);

    // Tight lease halts wave cleanly without asymmetric continuation and preserves 0-trial incomplete cellMetrics.
    const tightLease = new AtomicFailClosedLease({
      leaseId: 'tight-matrix',
      leaseCeilingUsd: 0.45,
      minRetryMargin: 1.35,
    });
    const report = runOfflineMatrix({
      scales: [100, 1_000],
      densityRegimes: ['fixed-relevant', 'constant-proportion'],
      models: ['openai/gpt-6.3-astra'],
      tasksPerFamily: 1,
      lease: tightLease,
    });
    expect(report.liveSpendUsd).toBe(0);
    expect(report.haltedByLease).toBe(true);
    expect(report.incompleteCells.length).toBeGreaterThan(0);
    expect(report.totals.completedTrials).toBeLessThan(report.totals.plannedTrials);
    expect(report.totals.leakageCount).toBe(0);
    // 0-trial incomplete scale=1000 cells MUST still appear in cellMetrics with explicit densityRegime.
    const scale1000Pooled = report.cellMetrics.filter(c => c.scale === 1_000 && c.densityRegime === 'pooled');
    expect(scale1000Pooled.length).toBe(5);
    expect(scale1000Pooled.every(c => c.incomplete && c.nCompleted === 0)).toBe(true);
    // Per-regime breakdowns emitted alongside pooled.
    expect(report.cellMetrics.some(c => c.densityRegime === 'fixed-relevant')).toBe(true);
    expect(report.cellMetrics.some(c => c.densityRegime === 'constant-proportion')).toBe(true);
    expect(report.irrelevantControlBreakdowns.some(c => c.densityRegime === 'fixed-relevant')).toBe(true);
    expect(report.irrelevantControlBreakdowns.some(c => c.densityRegime === 'constant-proportion')).toBe(true);
    // Active reservations must be 0 after clean halt (no leaked reservations).
    expect(tightLease.snapshot().activeReservedUsd).toBe(0);
  });
});

describe('learn-scale preregistration registry and public-repo hygiene', () => {
  test('registry entry passes checkEntry with zero problems', () => {
    const regPath = join(ROOT, 'docs/benchmarks/preregistrations.d/learn-scale-2026-12-14.json');
    const parsed = JSON.parse(readFileSync(regPath, 'utf8')) as { experiments: Array<Record<string, unknown>> };
    expect(parsed.experiments).toHaveLength(1);
    const problems = checkEntry(parsed.experiments[0] as never, ROOT);
    expect(problems).toEqual([]);
  });

  test('preregistration markdown has zero em dashes, zero program dollar ceilings, and required disclosures', () => {
    const md = readFileSync(join(ROOT, 'docs/benchmarks/2026-12-14-learn-scale-preregistration.md'), 'utf8');
    const regRaw = readFileSync(join(ROOT, 'docs/benchmarks/preregistrations.d/learn-scale-2026-12-14.json'), 'utf8');
    const frag = readFileSync(join(ROOT, 'changelog.d/learn-scale-prereg-gst-6880.md'), 'utf8');

    expect(md.includes('\u2014')).toBe(false);
    expect(frag.includes('\u2014')).toBe(false);

    for (const text of [md, regRaw, frag]) {
      expect(text).not.toMatch(/\b(?:program\s+(?:budget|cap|ceiling)|hard\s+ceiling\s+of\s+\$|total\s+spend\s+of\s+\$)/i);
      expect(text).not.toMatch(/\$(?:[2-9]\d\d|\d{4,})\b/);
    }

    expect(md).toContain("gbrain is Garry Tan's own project.");
    expect(md).toContain(
      'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
    );
  });
});

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkEntry } from '../../eval/runner/prereg-practices.ts';
import {
  buildIndexedCorpusState,
  runArmRetrieval,
  verifyLessonScopeFreshness,
} from '../../eval/suites/learn-scale/arms.ts';
import { generateScaleFixture } from '../../eval/suites/learn-scale/generator.ts';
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
  holmBonferroniAdjust,
} from '../../eval/suites/learn-scale/stats.ts';
import {
  DEFAULT_MATCHED_CONTROLS,
  HISTORY_SCALES,
  type GradedTrial,
} from '../../eval/suites/learn-scale/types.ts';

const ROOT = join(import.meta.dir, '..', '..');

function makeTrial(
  taskId: string,
  arm: 'no-memory' | 'keyword' | 'compact-lessons-plus-evidence',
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
  test('generates deterministic fixtures across 100 / 1k / 10k / 100k separating volume from relevance density', () => {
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
  });
});

describe('learn-scale 5-arm invariants and shared verified-experience substrate', () => {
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

    const staleLessons = indexed.lessons.map(l => ({ ...l, scopeEpoch: l.scopeEpoch - 1 }));
    const staleCheck = verifyLessonScopeFreshness(staleLessons, indexed.corpus);
    expect(staleCheck.ok).toBe(false);
    expect(staleCheck.staleCount).toBe(staleLessons.length);
  });
});

describe('learn-scale atomic fail-closed worst-case lease wrapper', () => {
  test('quotes long-context rates, enforces >=1.35x retry margin, refuses overruns before call, and reconciles settlement', () => {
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

    const dir = mkdtempSync(join(tmpdir(), 'learn-scale-lease-test-'));
    try {
      const statePath = join(dir, 'lease.json');
      const lease = new AtomicFailClosedLease({
        leaseId: 'unit-lease',
        leaseCeilingUsd: Number((standardQuote.reservedWorstCaseUsd * 1.5).toFixed(6)),
        globalCeilingUsd: Number((standardQuote.reservedWorstCaseUsd * 1.5).toFixed(6)),
        minRetryMargin: 1.35,
        statePath,
      });

      const r1 = lease.reserveBeforeCall({
        callId: 'c1',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: 2_048,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-a',
      });
      // Second concurrent call exceeds remaining 0.5x worst-case headroom -> must refuse fail-closed!
      expect(() =>
        lease.reserveBeforeCall({
          callId: 'c2',
          model: 'openai/gpt-6.3-astra',
          promptTokens: 6_144,
          maxOutputTokens: 2_048,
          retryMarginMultiplier: 1.4,
          cellKey: 'cell-b',
        }),
      ).toThrow(LeaseRefusedError);

      expect(lease.snapshot().incompleteCells).toContain('cell-b');
      // Settling c1 at a lower actual cost releases verified unspent headroom.
      lease.settle(r1.reservationId, 0.01);
      const r3 = lease.reserveBeforeCall({
        callId: 'c3',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        maxOutputTokens: 2_048,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-c',
      });
      lease.releaseOnAbort(r3.reservationId);
      expect(lease.snapshot().activeReservedUsd).toBe(0);
      expect(lease.snapshot().settledActualUsd).toBeCloseTo(0.01, 6);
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

describe('learn-scale paired stats, break-even economics, irrelevant controls, and crossover', () => {
  test('computes exact McNemar p-value, Holm adjustment, break-even reuse, MDD, irrelevant-control separation, and 3-way crossover', () => {
    expect(exactMcNemarPValue(10, 0)).toBeCloseTo(2 * Math.pow(0.5, 10), 6);
    expect(holmBonferroniAdjust([0.01, 0.04, 0.2])).toEqual([0.03, 0.08, 0.2]);

    const finiteBe = computeBreakEvenReuse(1.2, 0.04, 0.2, 0.06);
    expect(finiteBe).toEqual({ breakEvenReuse: 50, status: 'finite' });
    const neverBe = computeBreakEvenReuse(1.2, 0.07, 0.2, 0.06);
    expect(neverBe).toEqual({ breakEvenReuse: null, status: 'never_higher_marginal' });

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

    // Clear NO_CROSSOVER when tight 0-delta across all 4 scales
    const zeroTreat = Array.from({ length: 40 }, (_, i) => makeTrial(`z-${i}`, 'compact-lessons-plus-evidence', true));
    const zeroComp = Array.from({ length: 40 }, (_, i) => makeTrial(`z-${i}`, 'keyword', true));
    const zeroCmp = comparePairedArms(zeroTreat, zeroComp, {
      model: 'anthropic/claude-opus-5-5',
      scale: 100,
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
    });
    const noCross = estimateCrossoverScale({
      model: 'anthropic/claude-opus-5-5',
      densityRegime: 'pooled',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
      scalePoints: HISTORY_SCALES.map(sc => ({
        scale: sc,
        comparison: { ...zeroCmp, scale: sc },
        incomplete: false,
        leakageCount: 0,
        ghostLessonCount: 0,
      })),
    });
    expect(noCross.verdict).toBe('NO_CROSSOVER');
  });
});

describe('learn-scale keyless planted-bug --selftest and offline matrix', () => {
  test('all 11 keyless --selftest checks pass at $0 live spend', () => {
    const report = runKeylessSelftest();
    expect(report.liveSpendUsd).toBe(0);
    expect(report.checks).toHaveLength(11);
    for (const c of report.checks) {
      expect(c.passed).toBe(true);
    }
    expect(report.ok).toBe(true);
  });

  test('offline matrix marks incomplete cells cleanly when a tight lease refuses mid-wave', () => {
    const tightLease = new AtomicFailClosedLease({
      leaseId: 'tight-matrix',
      leaseCeilingUsd: 0.45,
      minRetryMargin: 1.35,
    });
    const report = runOfflineMatrix({
      scales: [100],
      densityRegimes: ['fixed-relevant'],
      models: ['openai/gpt-6.3-astra'],
      tasksPerFamily: 1,
      lease: tightLease,
    });
    expect(report.liveSpendUsd).toBe(0);
    expect(report.incompleteCells.length).toBeGreaterThan(0);
    expect(report.totals.completedTrials).toBeLessThan(report.totals.plannedTrials);
    expect(report.totals.leakageCount).toBe(0);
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

    // Zero program ceilings or total spend figures in public repo files (unit rates per 1M tokens only)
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

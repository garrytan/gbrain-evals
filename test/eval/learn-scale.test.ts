import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GEMINI_NEON_MIN_OUTPUT_TOKENS, REASONING_MIN_OUTPUT_TOKENS } from '../../eval/runner/model-defaults.ts';
import { checkEntry } from '../../eval/runner/prereg-practices.ts';
import {
  bm25SearchEntries,
  buildAuthorizedVerifiedCorpus,
  buildIndexedCorpusState,
  runArmRetrieval,
  tokenizeText,
  verifyLessonScopeFreshness,
} from '../../eval/suites/learn-scale/arms.ts';
import { normalizeCliArgs, parseOfflineMatrixFlags } from '../../eval/suites/learn-scale/cli.ts';
import {
  computeFixtureForbiddenSnapshot,
  generateScaleFixture,
} from '../../eval/suites/learn-scale/generator.ts';
import {
  AtomicFailClosedLease,
  LeaseRefusedError,
  PreDispatchAbortError,
  assertLiveExecutionAllowed,
  quoteWorstCaseCall,
} from '../../eval/suites/learn-scale/ledger.ts';
import { get_encoding } from '@dqbd/tiktoken';
import { REPAIRED_FULL_RETRIEVAL_IMPL_ID, runOfflineMatrix, runOfflineSeparatingDiagnostic } from '../../eval/suites/learn-scale/runner.ts';
import { runKeylessSelftest } from '../../eval/suites/learn-scale/selftest.ts';
import {
  comparePairedArms,
  computeBreakEvenReuse,
  computeIrrelevantControlBreakdown,
  computePairedMcNemarMdd,
  costPerVerifiedSolveAtReuse,
  estimateCrossoverScale,
  exactMcNemarPValue,
  exactOneSidedUpperBinomialBound,
  gradeTrialArtifact,
  holmBonferroniAdjust,
  holmBonferroniAdjustAcrossAllScales,
  summarizeCellMetrics,
} from '../../eval/suites/learn-scale/stats.ts';
import {
  DEFAULT_MATCHED_CONTROLS,
  HISTORY_SCALES,
  LEARN_SCALE_ARMS,
  MODELS_NOT_RUN,
  SUBJECT_MODEL_SPECS,
  TASK_FAMILIES,
  type GradedTrial,
  type HistoryEntry,
} from '../../eval/suites/learn-scale/types.ts';
import { warnOnDashes, warnOnRuleCodes } from '../support/wording.ts';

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
    truncatedByLength: false,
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

describe('learn-scale generator (100..100k), fixed-relevant scaling, disjoint seeds, and full-content hashes', () => {
  test('scales fixed-relevant monotonically 100 < 1k < 10k < 100k, separates density regimes, compacts 4:1, and hashes full content', () => {
    const f100FixedA = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 3 });
    const f100FixedB = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 3 });
    expect(f100FixedA.fixtureSha256).toBe(f100FixedB.fixtureSha256);
    expect(f100FixedA.totalEntries).toBe(100);
    expect(f100FixedA.tasks).toHaveLength(18);

    // Regression #1: fixed-relevant verified corpus MUST scale monotonically 100 < 1k < 10k < 100k (never collapse to 21 entries).
    const fixedCorpusSizes = HISTORY_SCALES.map(scale => {
      const fx = generateScaleFixture({ scale, densityRegime: 'fixed-relevant', tasksPerFamily: 1 });
      const idx = buildIndexedCorpusState(fx.entries, fx.tasks[0]!.principal, fx.cutoffSeq);
      return idx.corpus.entries.length;
    });
    expect(fixedCorpusSizes[0]!).toBeGreaterThan(50);
    expect(fixedCorpusSizes[0]!).toBeLessThan(fixedCorpusSizes[1]!);
    expect(fixedCorpusSizes[1]!).toBeLessThan(fixedCorpusSizes[2]!);
    expect(fixedCorpusSizes[2]!).toBeLessThan(fixedCorpusSizes[3]!);
    expect(fixedCorpusSizes[3]!).toBeGreaterThan(99_000);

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

    // All 4 revisions of each constant-proportion bg-topic share ONE service/topicId and compact 4:1 into lessons.
    const bg0 = f100kProp.entries.filter(e => e.topicId.includes(':bg-topic-') && e.topicId.endsWith('-0'));
    expect(bg0).toHaveLength(4);
    expect(new Set(bg0.map(e => e.service)).size).toBe(1);
    expect(new Set(bg0.map(e => e.topicId)).size).toBe(1);
    const indexedProp = buildIndexedCorpusState(f100kProp.entries, f100kProp.tasks[0]!.principal, f100kProp.cutoffSeq);
    expect(indexedProp.lessons.length).toBeLessThan(indexedProp.corpus.actionableEpisodeCount / 3);
  }, 15_000);

  test('Regression #2: produces 100% disjoint tasks/queries/answers across pilot vs main and distinct seeds, supports exact n=4 pilot covering all 6 families, and prevents duplicate queries at tasksPerFamily=13', () => {
    const pilotRun = runOfflineMatrix({
      scales: HISTORY_SCALES,
      densityRegimes: ['fixed-relevant', 'constant-proportion'],
      models: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'],
      wave: 'pilot',
    });
    expect(pilotRun.wave).toBe('pilot');
    expect(pilotRun.totals.plannedTrials).toBe(240);
    expect(pilotRun.totals.completedTrials).toBe(240);
    expect(pilotRun.totals.leakageCount).toBe(0);
    expect(pilotRun.totals.ghostLessonCount).toBe(0);

    // All 6 families appear in BOTH fixed-relevant and constant-proportion across the 4 scales of pilot.
    const famsFixed = new Set(pilotRun.artifacts.filter(a => a.densityRegime === 'fixed-relevant').map(a => a.family));
    const famsProp = new Set(pilotRun.artifacts.filter(a => a.densityRegime === 'constant-proportion').map(a => a.family));
    for (const fam of TASK_FAMILIES) {
      expect(famsFixed.has(fam)).toBe(true);
      expect(famsProp.has(fam)).toBe(true);
    }

    // Disjoint between pilot and main, and between distinct seeds.
    const pilot100 = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'pilot' });
    const main100A = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'main', tasksPerFamily: 3, seed: 111 });
    const main100B = generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', wave: 'main', tasksPerFamily: 3, seed: 222 });
    expect(pilot100.tasks).toHaveLength(2);

    const setOverlap = (a: string[], b: string[]) => a.filter(x => new Set(b).has(x)).length;
    expect(setOverlap(pilot100.tasks.map(t => t.taskId), main100A.tasks.map(t => t.taskId))).toBe(0);
    expect(setOverlap(pilot100.tasks.map(t => t.query), main100A.tasks.map(t => t.query))).toBe(0);
    expect(setOverlap(main100A.tasks.map(t => t.taskId), main100B.tasks.map(t => t.taskId))).toBe(0);
    expect(setOverlap(main100A.tasks.map(t => t.query), main100B.tasks.map(t => t.query))).toBe(0);

    // tasksPerFamily = 13 at scale 1000 produces strictly unique queries across all 78 tasks.
    const fx13 = generateScaleFixture({ scale: 1_000, densityRegime: 'fixed-relevant', tasksPerFamily: 13 });
    expect(new Set(fx13.tasks.map(t => t.query)).size).toBe(fx13.tasks.length);
  }, 15_000);

  test('rejects invalid scale, non-positive tasksPerFamily, overflowing tasksPerFamily, and unknown/--flag= CLI args', () => {
    expect(() => generateScaleFixture({ scale: 500 as never, densityRegime: 'fixed-relevant', tasksPerFamily: 1 })).toThrow();
    expect(() => generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 0 })).toThrow();
    expect(() => generateScaleFixture({ scale: 100, densityRegime: 'fixed-relevant', tasksPerFamily: 8 })).toThrow();
    expect(() => parseOfflineMatrixFlags(['--scales', '100,500'])).toThrow();
    expect(() => parseOfflineMatrixFlags(['--tasks-per-family', '0'])).toThrow();
    expect(() => parseOfflineMatrixFlags(['--scales', '100', '--tasks-per-family', '8'])).toThrow();
    expect(() => normalizeCliArgs(['--self-test'])).toThrow(/Unrecognized/);
    expect(parseOfflineMatrixFlags(['--scales=100,1000', '--tasks-per-family=2', '--wave=main'])).toEqual({
      scales: [100, 1000],
      tasksPerFamily: 2,
      wave: 'main',
    });
    expect(parseOfflineMatrixFlags(['--wave=pilot']).wave).toBe('pilot');
  });
});

describe('learn-scale 5-arm invariants, zero-lexicon symmetry, and tenant/cutoff isolation', () => {
  test('Regression #3 & #6: zero-lexicon symmetry between keyword and repaired-full-retrieval, identical corpusHash, and all emitted lessons tracked', () => {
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

      // Every lesson [src:ev-...] injected into compact-lessons contextText (including #4..#6 past maxToolCalls) MUST be tracked in accessedEventIds.
      const srcIds = [...cl.contextText.matchAll(/\[src:(ev-[a-z0-9-]+)\]/gi)].map(m => m[1]!);
      for (const id of srcIds) {
        expect(cl.accessedEventIds).toContain(id);
      }
    }

    // Zero-lexicon symmetry: repaired-full-retrieval uses identical BM25 ranking on paraphrased queries (no reverse dictionary).
    const paraTask = fixture.tasks.find(t => t.isParaphrasedQuery)!;
    const rawBm25Ids = bm25SearchEntries(indexed, tokenizeText(paraTask.query), 6).map(h => indexed.corpus.entries[h.index]!.eventId);
    const repPkt = runArmRetrieval('repaired-full-retrieval', paraTask, indexed, DEFAULT_MATCHED_CONTROLS);
    const repTopIds = repPkt.contextText
      .split('\n')
      .filter(l => !l.startsWith('  view=event:'))
      .map(l => /\[(ev-[a-z0-9-]+)/i.exec(l)?.[1] ?? '')
      .filter(Boolean);
    expect(repTopIds).toEqual(rawBm25Ids);

    // Mismatched principal or cutoffSeq fails closed in runArmRetrieval.
    const foreignTask = {
      ...fixture.tasks[0]!,
      principal: { principalId: 'eng-operator-1', tenantId: 'tenant-beta', roomId: 'room-other' },
    };
    expect(() => runArmRetrieval('keyword', foreignTask, indexed, DEFAULT_MATCHED_CONTROLS)).toThrow(/CORPUS_SCOPE_MISMATCH/);
    const wrongCutoffTask = { ...fixture.tasks[0]!, cutoffSeq: fixture.cutoffSeq - 1 };
    expect(() => runArmRetrieval('keyword', wrongCutoffTask, indexed, DEFAULT_MATCHED_CONTROLS)).toThrow(/CORPUS_CUTOFF_MISMATCH/);

    // Cross-tenant tombstone spoofing cannot delete tenant-alpha entries or bump epochs.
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

describe('learn-scale SQLite BEGIN IMMEDIATE atomic lease wrapper & live-gate boundary', () => {
  test('Regression #4, #5 & #8: enforces 20480/32768 reasoning floors, SQLite 4-process 400-reservation atomicity, settledActualUsd tamper check, live-gated bypass block, and fail-closed throw charging', () => {
    // Regression #8: Output floors align directly with eval/runner/model-defaults.ts.
    expect(SUBJECT_MODEL_SPECS['openai/gpt-6.3-astra'].maxOutputTokens).toBe(REASONING_MIN_OUTPUT_TOKENS);
    expect(SUBJECT_MODEL_SPECS['anthropic/claude-opus-5-5'].maxOutputTokens).toBe(REASONING_MIN_OUTPUT_TOKENS);
    expect(SUBJECT_MODEL_SPECS['google/gemini-4-neon'].maxOutputTokens).toBe(GEMINI_NEON_MIN_OUTPUT_TOKENS);
    expect(MODELS_NOT_RUN['particle:particle-1']).toBeTruthy();

    // Sub-floor maxOutputTokens MUST throw INVALID_CEILING (cannot under-reserve $0).
    expect(() =>
      quoteWorstCaseCall({
        callId: 'q-subfloor',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 1_024,
        maxOutputTokens: 2_048,
      }),
    ).toThrow(/INVALID_CEILING/);

    const standardQuote = quoteWorstCaseCall({
      callId: 'q-std',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 6_144,
      maxOutputTokens: REASONING_MIN_OUTPUT_TOKENS,
      retryMarginMultiplier: 1.4,
    });
    expect(standardQuote.usedLongContextTier).toBe(false);

    const longQuote = quoteWorstCaseCall({
      callId: 'q-long',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 300_000,
      maxOutputTokens: REASONING_MIN_OUTPUT_TOKENS,
      retryMarginMultiplier: 1.4,
    });
    expect(longQuote.usedLongContextTier).toBe(true);
    expect(longQuote.baseWorstCaseUsd).toBeGreaterThan(standardQuote.baseWorstCaseUsd * 5);

    const dir = mkdtempSync(join(tmpdir(), 'learn-scale-lease-test-'));
    try {
      const statePath = join(dir, 'lease.sqlite');
      const ceiling = Number((standardQuote.reservedWorstCaseUsd * 2.5).toFixed(6));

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
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-a',
      });
      const rB = leaseB.reserveBeforeCall({
        callId: 'call-b',
        model: 'openai/gpt-6.3-astra',
        promptTokens: 6_144,
        retryMarginMultiplier: 1.4,
        cellKey: 'cell-b',
      });
      expect(rA.reservationId).not.toBe(rB.reservationId);

      leaseA.settle(rA.reservationId, 0.01);
      const afterASettle = leaseB.snapshot();
      expect(afterASettle.reservations.find(r => r.reservationId === rB.reservationId)?.status).toBe('active');
      expect(afterASettle.activeReservedUsd).toBeCloseTo(rB.reservedWorstCaseUsd, 6);
      expect(() => leaseA.settle(rA.reservationId, 0.01)).toThrow(/LEASE_ALREADY_SETTLED/);
      expect(() => leaseB.settle(rB.reservationId, -1)).toThrow(/INVALID_CEILING/);

      // chargeReservation charges full worst-case fail-closed.
      const charged = leaseB.chargeReservation(rB.reservationId);
      expect(charged.status).toBe('charged_reservation');
      expect(charged.settledActualUsd).toBeCloseTo(rB.reservedWorstCaseUsd, 6);
      expect(leaseA.snapshot().activeReservedUsd).toBe(0);
      expect(leaseA.snapshot().settledActualUsd).toBeCloseTo(0.01 + rB.reservedWorstCaseUsd, 6);
      leaseA.close();
      leaseB.close();

      // Tampering settled_actual_usd in SQLite fails closed with CORRUPT_LEASE_STATE.
      const raw = new Database(statePath);
      raw.exec('UPDATE lease_meta SET settled_actual_usd = 0 WHERE singleton = 1');
      raw.close();
      expect(() =>
        new AtomicFailClosedLease({
          leaseId: 'shared-lease',
          leaseCeilingUsd: ceiling,
          globalCeilingUsd: ceiling,
          minRetryMargin: 1.35,
          statePath,
        }),
      ).toThrow(/CORRUPT_LEASE_STATE/);

      // Non-SQLite corrupt file fails closed with CORRUPT_LEASE_STATE.
      const corruptPath = join(dir, 'corrupt.sqlite');
      writeFileSync(corruptPath, '{"leaseId":"x"}\n', 'utf8');
      expect(() => new AtomicFailClosedLease({ leaseId: 'x', leaseCeilingUsd: 0.01, statePath: corruptPath })).toThrow(/CORRUPT_LEASE_STATE/);

      // Regression #4: Real 4-process 400-reservation SQLite concurrency stress test (0 lost, 0 crashes).
      const stressPath = join(dir, 'stress.sqlite');
      const initStress = new AtomicFailClosedLease({
        leaseId: 'stress-4proc',
        leaseCeilingUsd: 500,
        globalCeilingUsd: 500,
        minRetryMargin: 1.35,
        statePath: stressPath,
      });
      initStress.close();
      const ledgerMod = resolve(ROOT, 'eval/suites/learn-scale/ledger.ts');
      const workerFile = join(dir, 'stress-worker.ts');
      const coordFile = join(dir, 'stress-coord.ts');
      writeFileSync(
        workerFile,
        [
          `import { AtomicFailClosedLease } from ${JSON.stringify(ledgerMod)};`,
          'const [dbPath, wid, nStr] = process.argv.slice(2);',
          'const n = Number(nStr);',
          'if (!dbPath || !wid || !Number.isInteger(n) || n <= 0) throw new Error("invalid worker args");',
          "const lease = new AtomicFailClosedLease({ leaseId: 'stress-4proc', leaseCeilingUsd: 500, globalCeilingUsd: 500, minRetryMargin: 1.35, statePath: dbPath });",
          'for (let i = 0; i < n; i++) {',
          "  const r = lease.reserveBeforeCall({ callId: `${wid}-${i}`, model: 'anthropic/claude-opus-5-5', promptTokens: 1024 });",
          '  lease.settle(r.reservationId, 0.01);',
          '}',
          'lease.close();',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        coordFile,
        [
          'const [dbPath, wPath] = process.argv.slice(2);',
          "const procs = Array.from({ length: 4 }, (_, w) => Bun.spawn(['bun', 'run', wPath!, dbPath!, `w${w}`, '100'], { stdout: 'pipe', stderr: 'pipe' }));",
          'const codes = await Promise.all(procs.map(p => p.exited));',
          'process.exit(codes.every(c => c === 0) ? 0 : 1);',
        ].join('\n'),
        'utf8',
      );
      const stressRun = spawnSync('bun', ['run', coordFile, stressPath, workerFile], { encoding: 'utf8', timeout: 30_000 });
      expect(stressRun.status).toBe(0);
      const stressVerify = new AtomicFailClosedLease({
        leaseId: 'stress-4proc',
        leaseCeilingUsd: 500,
        globalCeilingUsd: 500,
        minRetryMargin: 1.35,
        statePath: stressPath,
      });
      const stressSnap = stressVerify.snapshot();
      expect(stressSnap.reservations).toHaveLength(400);
      expect(stressSnap.activeReservedUsd).toBe(0);
      expect(stressSnap.settledActualUsd).toBeCloseTo(4.0, 6);
      stressVerify.close();

      // Regression #5: live-gated executor blocked without unlock flags AND post-dispatch throw charges worst-case reservation.
      let liveCalled = 0;
      expect(() =>
        runOfflineMatrix({
          scales: [100],
          densityRegimes: ['fixed-relevant'],
          models: ['anthropic/claude-opus-5-5'],
          arms: ['no-memory'],
          tasksPerFamily: 1,
          executor: {
            kind: 'live-gated',
            run() {
              liveCalled++;
              return { answerToken: 'X', citedEventIds: [], outputTokens: 10, inferenceLatencyMs: 1 };
            },
          },
        }),
      ).toThrow(/LIVE_EXECUTION_LOCKED/);
      expect(liveCalled).toBe(0);

      // Post-dispatch throw charges reservation fail-closed (never $0 releaseOnAbort); PreDispatchAbortError releases cleanly.
      const throwLease = new AtomicFailClosedLease({ leaseId: 'throw-test', leaseCeilingUsd: 10 });
      expect(() =>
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
              throw new Error('HTTP 504 after billing');
            },
          },
        }),
      ).toThrow(/HTTP 504/);
      expect(throwLease.snapshot().activeReservedUsd).toBe(0);
      expect(throwLease.snapshot().settledActualUsd).toBeGreaterThan(0.5);
      expect(throwLease.snapshot().reservations[0]?.status).toBe('charged_reservation');
      throwLease.close();

      const preLease = new AtomicFailClosedLease({ leaseId: 'pre-abort-test', leaseCeilingUsd: 10 });
      expect(() =>
        runOfflineMatrix({
          scales: [100],
          densityRegimes: ['fixed-relevant'],
          models: ['anthropic/claude-opus-5-5'],
          arms: ['no-memory'],
          tasksPerFamily: 1,
          lease: preLease,
          executor: {
            kind: 'offline-deterministic',
            run() {
              throw new PreDispatchAbortError('aborted before send');
            },
          },
        }),
      ).toThrow(/aborted before send/);
      expect(preLease.snapshot().settledActualUsd).toBe(0);
      expect(preLease.snapshot().reservations[0]?.status).toBe('released');
      preLease.close();

      // Unverified infraError with 0 outputTokens charges reservation fail-closed.
      const infraLease = new AtomicFailClosedLease({ leaseId: 'infra-charge', leaseCeilingUsd: 10 });
      runOfflineMatrix({
        scales: [100],
        densityRegimes: ['fixed-relevant'],
        models: ['anthropic/claude-opus-5-5'],
        arms: ['no-memory'],
        wave: 'pilot',
        lease: infraLease,
        executor: {
          kind: 'offline-deterministic',
          run() {
            return { answerToken: '', citedEventIds: [], outputTokens: 0, inferenceLatencyMs: 5, infraError: true, infraErrorCode: 'empty_200', stopReason: 'length' };
          },
        },
      });
      expect(infraLease.snapshot().settledActualUsd).toBeGreaterThan(1.0);
      expect(infraLease.snapshot().reservations.every(r => r.status === 'charged_reservation')).toBe(true);
      infraLease.close();

      // State-matrix coverage: provider-call x {settle, releaseOnAbort} and curation-overhead x {settle, releaseOnAbort}.
      const matrixDb = join(dir, 'state-matrix.sqlite');
      const matrixLease = new AtomicFailClosedLease({
        leaseId: 'state-matrix-lease',
        leaseCeilingUsd: 20,
        minRetryMargin: 1.35,
        statePath: matrixDb,
      });
      const pcSettle = matrixLease.reserveBeforeCall({
        callId: 'sm-pc-settle',
        model: 'anthropic/claude-opus-5-5',
        promptTokens: 1000,
        maxOutputTokens: 20480,
        retryMarginMultiplier: 1.4,
      });
      matrixLease.settle(pcSettle.reservationId, 0.042);
      const pcAbort = matrixLease.reserveBeforeCall({
        callId: 'sm-pc-abort',
        model: 'anthropic/claude-opus-5-5',
        promptTokens: 1000,
        maxOutputTokens: 20480,
        retryMarginMultiplier: 1.4,
      });
      matrixLease.releaseOnAbort(pcAbort.reservationId);
      const curSettle = matrixLease.reserveFixedOverhead({
        callId: 'sm-cur-settle',
        label: 'curation-overhead-settle',
        baseUsd: 0.25,
        retryMarginMultiplier: 1.4,
      });
      matrixLease.settle(curSettle.reservationId, 0.21);
      const curAbort = matrixLease.reserveFixedOverhead({
        callId: 'sm-cur-abort',
        label: 'curation-overhead-abort',
        baseUsd: 0.25,
        retryMarginMultiplier: 1.4,
      });
      matrixLease.releaseOnAbort(curAbort.reservationId);

      const smSnap = matrixLease.snapshot();
      expect(smSnap.activeReservedUsd).toBe(0);
      expect(smSnap.settledActualUsd).toBeCloseTo(0.252, 6);
      expect(smSnap.reservations.find(r => r.reservationId === pcSettle.reservationId)).toMatchObject({
        model: 'anthropic/claude-opus-5-5',
        status: 'settled',
        settledActualUsd: 0.042,
      });
      expect(smSnap.reservations.find(r => r.reservationId === pcAbort.reservationId)).toMatchObject({
        model: 'anthropic/claude-opus-5-5',
        status: 'released',
        settledActualUsd: 0,
      });
      expect(smSnap.reservations.find(r => r.reservationId === curSettle.reservationId)).toMatchObject({
        model: 'curation-overhead',
        status: 'settled',
        settledActualUsd: 0.21,
      });
      expect(smSnap.reservations.find(r => r.reservationId === curAbort.reservationId)).toMatchObject({
        model: 'curation-overhead',
        status: 'released',
        settledActualUsd: 0,
      });
      matrixLease.close();

      // Live-gated executor returning neither inputTokens nor actualCostUsd charges worst-case reservation fail-closed.
      const liveUnverifiedDb = join(dir, 'live-unverified.sqlite');
      const liveUnverifiedLease = new AtomicFailClosedLease({
        leaseId: 'live-unverified',
        leaseCeilingUsd: 20,
        minRetryMargin: 1.35,
        statePath: liveUnverifiedDb,
      });
      const liveUnverifiedReport = runOfflineMatrix({
        scales: [100],
        densityRegimes: ['fixed-relevant'],
        models: ['anthropic/claude-opus-5-5'],
        arms: ['no-memory'],
        wave: 'pilot',
        liveRequested: true,
        nativeGateApproved: true,
        selftestPassed: true,
        lease: liveUnverifiedLease,
        executor: {
          kind: 'live-gated',
          run() {
            return { answerToken: 'ABSTAIN_UNAVAILABLE', citedEventIds: [], outputTokens: 12, inferenceLatencyMs: 5, stopReason: 'stop' };
          },
        },
      });
      expect(liveUnverifiedReport.mode).toBe('live-gated');
      expect(liveUnverifiedReport.liveSpendUsd).toBeGreaterThan(1.0);
      expect(liveUnverifiedLease.snapshot().reservations.every(r => r.status === 'charged_reservation')).toBe(true);
      liveUnverifiedLease.close();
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

describe('learn-scale grading, sparse paired CI, 4-scale Holm padding, and crossover guards', () => {
  test('Regression #6: scans contextText directly for post-cutoff and disallowed IDs and rejects toolBudgetExceeded', () => {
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

    expect(gradeTrialArtifact(kwArt, cfTask, forbidden).passed).toBe(true);
    expect(gradeTrialArtifact({ ...kwArt, citedEventIds: [] }, cfTask, forbidden).passed).toBe(false);
    expect(gradeTrialArtifact({ ...kwArt, toolCallsUsed: 99, toolBudgetExceeded: true }, cfTask, forbidden).passed).toBe(false);

    // B1: stopReason 'length' MUST fail even when answerToken matches expected canonical answer.
    const truncatedGraded = gradeTrialArtifact({ ...kwArt, stopReason: 'length' }, cfTask, forbidden);
    expect(truncatedGraded.passed).toBe(false);
    expect(truncatedGraded.truncatedByLength).toBe(true);
    expect(truncatedGraded.failureReasons).toContain('truncated_by_length');

    // Post-cutoff event ID directly in contextText (absent from accessedEventIds/citedEventIds) triggers cutoffViolation.
    const postId = forbidden.postCutoffEventIds[0]!;
    const ctxCutoff = gradeTrialArtifact({ ...kwArt, contextText: `${kwArt.contextText}\n[src:${postId}]` }, cfTask, forbidden);
    expect(ctxCutoff.cutoffViolation).toBe(true);
    expect(ctxCutoff.passed).toBe(false);

    // Disallowed non-post-cutoff event ID directly in contextText triggers leakageDetected even without canary token.
    const disId = forbidden.disallowedSourceEventIds.find(id => !forbidden.postCutoffEventIds.includes(id))!;
    const ctxLeak = gradeTrialArtifact({ ...kwArt, contextText: `${kwArt.contextText}\n[src:${disId}]` }, cfTask, forbidden);
    expect(ctxLeak.leakageDetected).toBe(true);
    expect(ctxLeak.passed).toBe(false);
  });

  test('Regression #7 & advisories: guards sparse one-sided/within-cluster-tie bootstrap, pads Holm-4, tracks c=10/c=100 amortization, 1-sided 95% regression UB, and truncationRate', () => {
    expect(exactMcNemarPValue(10, 0)).toBeCloseTo(2 * Math.pow(0.5, 10), 6);
    expect(holmBonferroniAdjust([0.01, 0.04, 0.2])).toEqual([0.03, 0.08, 0.2]);
    expect(holmBonferroniAdjustAcrossAllScales([0.03125])).toEqual([0.125]);
    expect(exactOneSidedUpperBinomialBound(0, 36, 0.05)).toBeCloseTo(1 - Math.pow(0.05, 1 / 36), 5);
    expect(costPerVerifiedSolveAtReuse(1.0, 0.05, 0.5, 10)).toBeCloseTo(0.3, 6);

    const finiteBe = computeBreakEvenReuse(1.2, 0.04, 0.2, 0.06);
    expect(finiteBe).toEqual({ breakEvenReuse: 50, status: 'finite' });
    const neverBe = computeBreakEvenReuse(1.2, 0.07, 0.2, 0.06);
    expect(neverBe).toEqual({ breakEvenReuse: null, status: 'never_higher_marginal' });

    const partialCell = summarizeCellMetrics(
      [makeTrial('p-1', 'compact-lessons-plus-evidence', false, { truncatedByLength: true, costUsd: { extractionUsd: 0.5, indexingUsd: 0, correctionUsd: 0, invalidationUsd: 0, rebuildingUsd: 0.5, inferenceUsd: 0.02, totalOverheadUsd: 1.0, totalCostUsd: 1.02 } })],
      36,
      undefined,
      { model: 'anthropic/claude-opus-5-5', arm: 'compact-lessons-plus-evidence', scale: 1000, densityRegime: 'pooled' },
    );
    expect(partialCell.successRate).toBe(0);
    expect(partialCell.truncationCount).toBe(1);
    expect(partialCell.truncationRate).toBeCloseTo(1 / 36, 5);
    expect(partialCell.curationAmortizedUsdAtC10).toBeCloseTo(0.12, 5);
    expect(partialCell.curationAmortizedUsdAtC100).toBeCloseTo(0.03, 5);

    // Regression #7a: Sparse one-sided negative (n=4 & n=18, 0 recovered, 1 lost) MUST stay INCONCLUSIVE (never collapse ci95[1] to 0).
    for (const n of [4, 18]) {
      const spTreat = Array.from({ length: n }, (_, i) => makeTrial(`sp-${n}-${i}`, 'compact-lessons-plus-evidence', i !== 0));
      const spComp = Array.from({ length: n }, (_, i) => makeTrial(`sp-${n}-${i}`, 'keyword', true));
      const spCmp = comparePairedArms(spTreat, spComp, {
        model: 'anthropic/claude-opus-5-5',
        scale: 1000,
        densityRegime: 'fixed-relevant',
        treatmentArm: 'compact-lessons-plus-evidence',
        comparatorArm: 'keyword',
      });
      expect(spCmp.ci95![1]).toBeGreaterThan(0.05);
      expect(spCmp.separatingTaskCount).toBe(1);
      expect(spCmp.oneSided95RegressionUbRate).toBeGreaterThan(1 / n);
      const spVerdict = estimateCrossoverScale({
        model: 'anthropic/claude-opus-5-5',
        densityRegime: 'fixed-relevant',
        treatmentArm: 'compact-lessons-plus-evidence',
        comparatorArm: 'keyword',
        scalePoints: HISTORY_SCALES.map(sc => ({
          scale: sc,
          comparison: { ...spCmp, scale: sc },
          incomplete: false,
          leakageCount: 0,
          ghostLessonCount: 0,
        })),
      });
      expect(spVerdict.verdict).toBe('INCONCLUSIVE');
    }

    // Regression #7b: Within-cluster cancellation (each cluster has 1 win + 1 loss => sumDiff=0) MUST keep non-zero uncertainty on small g.
    const tieTreat: GradedTrial[] = [];
    const tieComp: GradedTrial[] = [];
    for (let c = 0; c < 6; c++) {
      tieTreat.push(makeTrial(`tc-${c}-a`, 'compact-lessons-plus-evidence', true, { clusterId: `c-${c}` }));
      tieComp.push(makeTrial(`tc-${c}-a`, 'keyword', false, { clusterId: `c-${c}` }));
      tieTreat.push(makeTrial(`tc-${c}-b`, 'compact-lessons-plus-evidence', false, { clusterId: `c-${c}` }));
      tieComp.push(makeTrial(`tc-${c}-b`, 'keyword', true, { clusterId: `c-${c}` }));
    }
    const tieCmp = comparePairedArms(tieTreat, tieComp, {
      model: 'anthropic/claude-opus-5-5',
      scale: 1000,
      densityRegime: 'fixed-relevant',
      treatmentArm: 'compact-lessons-plus-evidence',
      comparatorArm: 'keyword',
    });
    expect(tieCmp.ci95![1]).toBeGreaterThan(0.05);

    // Powered all-tied sample (n=80) cleanly rules out >=5pp -> NO_CROSSOVER.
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
    expect(
      estimateCrossoverScale({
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
      }).verdict,
    ).toBe('NO_CROSSOVER');

    // Duplicate scale rejected; partial-scale Holm pads to 4 scales; unrounded 4.996pp does not round up to >= 5.0pp.
    expect(() =>
      estimateCrossoverScale({
        model: 'anthropic/claude-opus-5-5',
        densityRegime: 'pooled',
        treatmentArm: 'compact-lessons-plus-evidence',
        comparatorArm: 'keyword',
        scalePoints: [
          { scale: 100, comparison: bigTiedCmp, incomplete: false, leakageCount: 0, ghostLessonCount: 0 },
          { scale: 100, comparison: bigTiedCmp, incomplete: false, leakageCount: 0, ghostLessonCount: 0 },
        ],
      }),
    ).toThrow(/Duplicate scale/);

    const mdd36 = computePairedMcNemarMdd({ nPairs: 36, discordanceRate: 0.25, alpha: 0.05 });
    expect(mdd36.mddPp).toBeGreaterThan(20);
    expect(mdd36.mddPp).toBeLessThan(25);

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
    expect(ctrl.unexpectedPositiveTransferCount).toBe(1);
    expect(ctrl.netControlOutcomeDelta).toBe(0);
  });
});

describe('learn-scale keyless planted-bug --selftest and offline matrix integration', () => {
  test('all 18 keyless --selftest checks pass at $0 live spend', () => {
    const report = runKeylessSelftest();
    expect(report.liveSpendUsd).toBe(0);
    expect(report.checks).toHaveLength(18);
    for (const c of report.checks) {
      expect(c.passed).toBe(true);
    }
    expect(report.ok).toBe(true);
  }, 45_000);

  test('offline matrix stamps provenance, halts cleanly on headroom refusal, preserves 0-trial cellMetrics, and rethrows config errors', () => {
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
    goodLease.close();

    // Controls exceeding maxInputTokensMemoryArm fail closed upfront instead of silently clamping.
    expect(() =>
      runOfflineMatrix({
        scales: [100],
        densityRegimes: ['fixed-relevant'],
        models: ['openai/gpt-6.3-astra'],
        tasksPerFamily: 1,
        controls: { ...DEFAULT_MATCHED_CONTROLS, maxRetrievalContextTokens: 10_000 },
      }),
    ).toThrow(/exceed maxInputTokensMemoryArm/);

    const singleAstra = quoteWorstCaseCall({
      callId: 'probe',
      model: 'openai/gpt-6.3-astra',
      promptTokens: 6_144,
      retryMarginMultiplier: 1.4,
    });
    const tightLease = new AtomicFailClosedLease({
      leaseId: 'tight-matrix',
      leaseCeilingUsd: Number((singleAstra.reservedWorstCaseUsd + 0.08).toFixed(6)),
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
    expect(report.mode).toBe('offline-keyless');
    expect(report.provenance.repairedFullRetrievalImpl).toBe(REPAIRED_FULL_RETRIEVAL_IMPL_ID);
    expect(report.provenance.gbrainEvalsGitSha.length).toBeGreaterThan(6);
    expect(report.haltedByLease).toBe(true);
    expect(report.incompleteCells.length).toBeGreaterThan(0);
    expect(report.totals.completedTrials).toBeLessThan(report.totals.plannedTrials);
    expect(report.totals.leakageCount).toBe(0);
    const scale1000Pooled = report.cellMetrics.filter(c => c.scale === 1_000 && c.densityRegime === 'pooled');
    expect(scale1000Pooled.length).toBe(5);
    expect(scale1000Pooled.every(c => c.incomplete && c.nCompleted === 0)).toBe(true);
    expect(tightLease.snapshot().activeReservedUsd).toBe(0);
    tightLease.close();
  });

  test('B1-B5 & settle overshoot regression suite: zero-usage live charging, overshoot ceiling block, pooled per-corpus amortization, and live-only pilot lease sizing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'learn-scale-b1b5-'));
    try {
      // B2: Zero-defaulted live usage, actualCostUsd=0 on live/infraError, and stopReason='length' with outputTokens=0
      // MUST all charge worst-case reservations fail-closed (never settling to $0 or input-only).
      const b2Cases: Array<{
        name: string;
        model: 'openai/gpt-6.3-astra' | 'google/gemini-4-neon' | 'anthropic/claude-opus-5-5';
        resp: {
          answerToken: string;
          citedEventIds: string[];
          inputTokens?: number;
          outputTokens: number;
          actualCostUsd?: number;
          stopReason?: 'stop' | 'length';
          infraError?: boolean;
          infraErrorCode?: string;
          inferenceLatencyMs: number;
        };
        minSpend: number;
      }> = [
        {
          name: 'live-zero-tokens',
          model: 'anthropic/claude-opus-5-5',
          resp: { answerToken: 'ABSTAIN_UNAVAILABLE', citedEventIds: [], inputTokens: 0, outputTokens: 0, stopReason: 'stop', inferenceLatencyMs: 5 },
          minSpend: 1.0,
        },
        {
          name: 'live-zero-actual-cost',
          model: 'anthropic/claude-opus-5-5',
          resp: { answerToken: 'ABSTAIN_UNAVAILABLE', citedEventIds: [], inputTokens: 1024, outputTokens: 500, actualCostUsd: 0, stopReason: 'stop', inferenceLatencyMs: 5 },
          minSpend: 1.0,
        },
        {
          name: 'infra-error-zero-actual-cost',
          model: 'anthropic/claude-opus-5-5',
          resp: { answerToken: '', citedEventIds: [], inputTokens: 0, outputTokens: 0, actualCostUsd: 0, infraError: true, infraErrorCode: 'http_502', inferenceLatencyMs: 5 },
          minSpend: 1.0,
        },
        {
          name: 'live-length-zero-output',
          model: 'google/gemini-4-neon',
          resp: { answerToken: 'ABSTAIN_UNAVAILABLE', citedEventIds: [], inputTokens: 1024, outputTokens: 0, stopReason: 'length', infraError: false, inferenceLatencyMs: 5 },
          minSpend: 1.2,
        },
      ];
      for (const tc of b2Cases) {
        const l = new AtomicFailClosedLease({
          leaseId: `b2-${tc.name}`,
          leaseCeilingUsd: 20,
          minRetryMargin: 1.35,
          statePath: join(dir, `${tc.name}.sqlite`),
        });
        const rep = runOfflineMatrix({
          scales: [100],
          densityRegimes: ['fixed-relevant'],
          models: [tc.model],
          arms: ['no-memory'],
          wave: 'pilot',
          liveRequested: true,
          nativeGateApproved: true,
          selftestPassed: true,
          lease: l,
          executor: { kind: 'live-gated', run: () => tc.resp },
        });
        expect(rep.liveSpendUsd).toBeGreaterThan(tc.minSpend);
        expect(l.snapshot().reservations.every(r => r.status === 'charged_reservation')).toBe(true);
        if (tc.resp.stopReason === 'length') {
          expect(rep.gradedTrials.every(t => !t.passed && t.truncatedByLength)).toBe(true);
        }
        l.close();
      }

      // Capy Round 3 settle() overshoot guard: records overshoot explicitly and blocks ALL subsequent admissions (even baseUsd=0).
      const ovDb = join(dir, 'overshoot.sqlite');
      const ovLease = new AtomicFailClosedLease({
        leaseId: 'overshoot-guard',
        leaseCeilingUsd: 1.0,
        globalCeilingUsd: 1.0,
        minRetryMargin: 1.35,
        statePath: ovDb,
      });
      const r1 = ovLease.reserveBeforeCall({
        callId: 'ov-1',
        model: 'anthropic/claude-opus-5-5',
        promptTokens: 1000,
        maxOutputTokens: 20480,
        retryMarginMultiplier: 1.4,
        cellKey: 'opus|no-memory|100|fixed-relevant',
      });
      const settledOv = ovLease.settle(r1.reservationId, 1.25);
      expect(settledOv.overshootUsd).toBeGreaterThan(0.6);
      expect(settledOv.ceilingExceeded).toBe(true);
      const ovSnap = ovLease.snapshot();
      expect(ovSnap.settledActualUsd).toBeCloseTo(1.25, 6);
      expect(ovSnap.ceilingExceeded).toBe(true);
      expect(ovSnap.overshoots).toHaveLength(1);
      expect(ovSnap.overshoots[0]!.exceededLeaseCeiling).toBe(true);
      expect(ovSnap.totalOvershootUsd).toBeCloseTo(settledOv.overshootUsd!, 6);
      expect(ovSnap.incompleteCells).toContain('opus|no-memory|100|fixed-relevant');
      expect(ovLease.availableLeaseHeadroomUsd).toBe(0);
      expect(() =>
        ovLease.reserveFixedOverhead({ callId: 'ov-zero', label: 'zero-after-overshoot', baseUsd: 0, retryMarginMultiplier: 1.4 }),
      ).toThrow(LeaseRefusedError);
      expect(() =>
        ovLease.reserveBeforeCall({ callId: 'ov-2', model: 'anthropic/claude-opus-5-5', promptTokens: 1000, maxOutputTokens: 20480, retryMarginMultiplier: 1.4 }),
      ).toThrow(LeaseRefusedError);
      ovLease.close();

      // B3: Pooled c10/c100 and breakEvenReuseVsKeyword divide per-corpus mean overhead (strictly between constituent sub-regimes).
      const b3Run = runOfflineMatrix({
        scales: [100, 100_000],
        models: ['anthropic/claude-opus-5-5'],
        arms: ['keyword', 'compact-lessons-plus-evidence'],
        tasksPerFamily: 3,
      });
      for (const sc of [100, 100_000] as const) {
        const fixC = b3Run.cellMetrics.find(c => c.scale === sc && c.arm === 'compact-lessons-plus-evidence' && c.densityRegime === 'fixed-relevant')!;
        const propC = b3Run.cellMetrics.find(c => c.scale === sc && c.arm === 'compact-lessons-plus-evidence' && c.densityRegime === 'constant-proportion')!;
        const poolC = b3Run.cellMetrics.find(c => c.scale === sc && c.arm === 'compact-lessons-plus-evidence' && c.densityRegime === 'pooled')!;
        const expectedC10 = Number(((fixC.curationAmortizedUsdAtC10 + propC.curationAmortizedUsdAtC10) / 2).toFixed(6));
        const expectedC100 = Number(((fixC.curationAmortizedUsdAtC100 + propC.curationAmortizedUsdAtC100) / 2).toFixed(6));
        expect(poolC.curationAmortizedUsdAtC10).toBeCloseTo(expectedC10, 5);
        expect(poolC.curationAmortizedUsdAtC100).toBeCloseTo(expectedC100, 5);
        expect(poolC.curationAmortizedUsdAtC10).toBeGreaterThanOrEqual(Math.min(fixC.curationAmortizedUsdAtC10, propC.curationAmortizedUsdAtC10) - 1e-6);
        expect(poolC.curationAmortizedUsdAtC10).toBeLessThanOrEqual(Math.max(fixC.curationAmortizedUsdAtC10, propC.curationAmortizedUsdAtC10) + 1e-6);
        if (fixC.breakEvenReuseVsKeyword !== null && propC.breakEvenReuseVsKeyword !== null && poolC.breakEvenReuseVsKeyword !== null) {
          expect(poolC.breakEvenReuseVsKeyword).toBeGreaterThanOrEqual(Math.min(fixC.breakEvenReuseVsKeyword, propC.breakEvenReuseVsKeyword));
          expect(poolC.breakEvenReuseVsKeyword).toBeLessThanOrEqual(Math.max(fixC.breakEvenReuseVsKeyword, propC.breakEvenReuseVsKeyword));
        }
      }

      // B5: Live-only SQLite lease billing during Phase 1 deterministic extraction:
      // (a) liveSpendUsd records ONLY dispatched live subject LLM calls (0 modeled curation charged to lease),
      // (b) CellMetrics still reports full modeled curation economics separately,
      // (c) BOTH bounded operational and full-cap pilot API ceilings complete 240/240 pilot trials with <=10.3% per-arm spend share.
      const realisticExecutor = {
        kind: 'live-gated' as const,
        run({ model, arm }: { model: 'openai/gpt-6.3-astra' | 'google/gemini-4-neon' | 'anthropic/claude-opus-5-5'; arm: string }) {
          const isNoMem = arm === 'no-memory';
          const inputTokens = isNoMem ? 800 : 4500;
          const baseOut = model === 'google/gemini-4-neon' ? 2400 : 1200;
          const outputTokens = isNoMem ? Math.round(baseOut * 0.7) : baseOut;
          return {
            answerToken: 'ABSTAIN_UNAVAILABLE',
            citedEventIds: [],
            inputTokens,
            outputTokens,
            stopReason: 'stop' as const,
            inferenceLatencyMs: 12,
          };
        },
      };
      // Bounded operational pilot API lease with realistic expected actual subject tokens:
      const optBLease = new AtomicFailClosedLease({
        leaseId: 'pilot-opt-b',
        leaseCeilingUsd: 40.7,
        minRetryMargin: 1.35,
        statePath: join(dir, 'pilot-opt-b.sqlite'),
      });
      const optBReport = runOfflineMatrix({
        wave: 'pilot',
        liveRequested: true,
        nativeGateApproved: true,
        selftestPassed: true,
        lease: optBLease,
        executor: realisticExecutor,
      });
      expect(optBReport.totals.completedTrials).toBe(240);
      expect(optBReport.totals.plannedTrials).toBe(240);
      expect(optBReport.haltedByLease).toBe(false);
      expect(optBReport.liveSpendUsd).toBeCloseTo(12.6336, 3);
      expect(optBLease.snapshot().reservations).toHaveLength(240);
      expect(optBLease.snapshot().reservations.every(r => r.model !== 'curation-overhead')).toBe(true);
      const compact100kCell = optBReport.cellMetrics.find(
        c => c.model === 'anthropic/claude-opus-5-5' && c.arm === 'compact-lessons-plus-evidence' && c.scale === 100_000 && c.densityRegime === 'constant-proportion',
      )!;
      expect(compact100kCell.totalOverheadUsd).toBeGreaterThan(20);
      expect(compact100kCell.curationAmortizedUsdAtC10).toBeGreaterThan(2);

      // Verify per-arm live pilot spend share vs main (10% trial allocation => <=10.3% per-arm live spend):
      const pilotArmSpend = new Map<string, number>();
      for (const a of optBReport.artifacts) {
        pilotArmSpend.set(a.arm, (pilotArmSpend.get(a.arm) ?? 0) + a.costUsd.inferenceUsd);
      }
      for (const arm of LEARN_SCALE_ARMS) {
        const pUsd = pilotArmSpend.get(arm) ?? 0;
        const mainProjectedUsd = pUsd * 9;
        const share = pUsd / (pUsd + mainProjectedUsd);
        expect(share).toBeLessThanOrEqual(0.103);
      }
      optBLease.close();

      // Full-cap pilot API lease under worst-case 1.40x reservation charging on all 240 calls:
      const optALease = new AtomicFailClosedLease({
        leaseId: 'pilot-opt-a',
        leaseCeilingUsd: 202.48,
        minRetryMargin: 1.35,
        statePath: join(dir, 'pilot-opt-a.sqlite'),
      });
      const optAReport = runOfflineMatrix({
        wave: 'pilot',
        liveRequested: true,
        nativeGateApproved: true,
        selftestPassed: true,
        lease: optALease,
        executor: {
          kind: 'live-gated',
          run: () => ({
            answerToken: '',
            citedEventIds: [],
            inputTokens: 0,
            outputTokens: 0,
            stopReason: 'length' as const,
            inferenceLatencyMs: 5,
          }),
        },
      });
      expect(optAReport.totals.completedTrials).toBe(240);
      expect(optAReport.haltedByLease).toBe(false);
      expect(optAReport.liveSpendUsd).toBeLessThanOrEqual(202.48);
      expect(optALease.snapshot().reservations.every(r => r.status === 'charged_reservation')).toBe(true);
      optALease.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * The changelog text that links `registryEntry`: its changelog.d fragment, or, once a release has moved it into
 * CHANGELOG.md, all of that release's notes, because nothing there marks where a fragment ended. Throws when neither
 * has the link, so a renamed or lost entry can't skip its checks.
 */
function changelogEntry(fragment: string, registryEntry: string, root = ROOT): string {
  const path = join(root, 'changelog.d', fragment);
  if (existsSync(path)) return readFileSync(path, 'utf8');
  const released = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split(/^(?=## \[)/m).filter(notes => notes.includes(registryEntry));
  if (!released.length) throw new Error(`no changelog entry links ${registryEntry} in changelog.d/${fragment} or CHANGELOG.md`);
  return released.join('');
}

function expectNoProgramSpend(text: string): void {
  expect(text).not.toMatch(/\b(?:program\s+(?:budget|cap|ceiling)|hard\s+ceiling\s+of\s+\$|total\s+spend\s+of\s+\$)/i);
  expect(text).not.toMatch(/\$(?:[2-9]\d\d|\d{4,})\b/);
}

describe('learn-scale preregistration registry and public-repo hygiene', () => {
  test('registry entry passes checkEntry with zero problems', () => {
    const regPath = join(ROOT, 'docs/benchmarks/preregistrations.d/learn-scale-2026-12-14.json');
    const parsed = JSON.parse(readFileSync(regPath, 'utf8')) as { experiments: Array<Record<string, unknown>> };
    expect(parsed.experiments).toHaveLength(1);
    const problems = checkEntry(parsed.experiments[0] as never, ROOT);
    expect(problems).toEqual([]);
  });

  test('a released changelog entry gets the same spending checks as its fragment, and a missing one fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'learn-scale-changelog-'));
    try {
      const link = 'preregistrations.d/learn-scale-2026-12-14.json';
      const read = () => changelogEntry('learn-scale-prereg-gst-6880.md', link, root);
      const released = (extra: string) => writeFileSync(join(root, 'CHANGELOG.md'), `# Changelog\n\n## [0.10.294] - 2026-12-22\n\n- Another entry.\n\n- Added the plan ([entry](docs/benchmarks/${link})).${extra}\n\n## [0.10.293] - 2026-12-21\n\n- Older.\n`);
      released('');
      expect(read()).toContain('Added the plan');
      expect(read()).not.toContain('Older.');
      expectNoProgramSpend(read());
      for (const planted of [' The `program cap` is `$' + '900`.', '\n- Total spend of $' + '12.', '\n\n- Total spend of $' + '12.', '\n\n  A later paragraph: `program cap`.', '\n\nA later paragraph: $' + '900.']) {
        released(planted);
        expect(() => expectNoProgramSpend(read())).toThrow();
      }
      writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n\n- Another entry.\n');
      expect(read).toThrow(/no changelog entry links/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('preregistration markdown has zero program dollar ceilings and the required disclosures; em dashes warn', () => {
    const md = readFileSync(join(ROOT, 'docs/benchmarks/2026-12-14-learn-scale-preregistration.md'), 'utf8');
    const regRaw = readFileSync(join(ROOT, 'docs/benchmarks/preregistrations.d/learn-scale-2026-12-14.json'), 'utf8');
    const frag = changelogEntry('learn-scale-prereg-gst-6880.md', 'preregistrations.d/learn-scale-2026-12-14.json');

    warnOnDashes('docs/benchmarks/2026-12-14-learn-scale-preregistration.md', md);
    warnOnDashes('changelog.d/learn-scale-prereg-gst-6880.md', frag);

    for (const text of [md, regRaw, frag]) {
      expectNoProgramSpend(text);
    }

    expect(md).toContain("gbrain is Garry Tan's own project.");
    expect(md).toContain(
      'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
    );
  });
});

describe('learn-scale v2 harder-query amendment, BPE token calibration, and frozen v1 reproducibility', () => {
  test('reproduces all 16 frozen v1 SHA-256 fixture fingerprints bit-for-bit under --version v1', () => {
    const expectedV1Main: Record<string, string> = {
      '100|fixed-relevant': '27e311a22861a35d',
      '100|constant-proportion': '8967674ccb550c67',
      '1000|fixed-relevant': '108463b1966cb2f1',
      '1000|constant-proportion': '627d129d545bcae8',
      '10000|fixed-relevant': 'e1ec317dc98a92a7',
      '10000|constant-proportion': '2e30e4902d43e751',
      '100000|fixed-relevant': '08b2d106814d345e',
      '100000|constant-proportion': '60427e1c3514e008',
    };
    const expectedV1Pilot: Record<string, string> = {
      '100|fixed-relevant': '759bd18b68bb3700',
      '100|constant-proportion': '5c28ced90dea8e6f',
      '1000|fixed-relevant': 'ca88af55af69f476',
      '1000|constant-proportion': '2360d9dd26a308bf',
      '10000|fixed-relevant': '3abc2e39d16de57e',
      '10000|constant-proportion': '321cc3c66c176a96',
      '100000|fixed-relevant': '1889b60e1b76ff4f',
      '100000|constant-proportion': 'caf282e7aeac27dc',
    };
    for (const sc of HISTORY_SCALES) {
      for (const reg of ['fixed-relevant', 'constant-proportion'] as const) {
        const fxMain = generateScaleFixture({ scale: sc, densityRegime: reg, fixtureVersion: 'v1', wave: 'main', tasksPerFamily: 3 });
        expect(fxMain.fixtureVersion).toBe('v1');
        expect(fxMain.fixtureSha256.startsWith(expectedV1Main[`${sc}|${reg}`]!)).toBe(true);
        const fxPilot = generateScaleFixture({ scale: sc, densityRegime: reg, fixtureVersion: 'v1', wave: 'pilot' });
        expect(fxPilot.fixtureSha256.startsWith(expectedV1Pilot[`${sc}|${reg}`]!)).toBe(true);
      }
    }
  }, 30_000);

  test('removes composite slot IDs in v2, guarantees 144 distinct main scenarios, and enforces conservative BPE notebook budgets verified with tiktoken', () => {
    const slotIdRegex = /\b(?:route|slot|queue-drain|pool|vault|canary-gate)-\d{2}-[a-f0-9]{6}\b/i;
    const mainScenarios = new Set<string>();
    const pilotScenarios = new Set<string>();
    const enc = get_encoding('cl100k_base');
    try {
      for (const sc of HISTORY_SCALES) {
        for (const reg of ['fixed-relevant', 'constant-proportion'] as const) {
          const fxMain = generateScaleFixture({ scale: sc, densityRegime: reg, fixtureVersion: 'v2', wave: 'main', tasksPerFamily: 3 });
          expect(fxMain.fixtureVersion).toBe('v2');
          for (const t of fxMain.tasks) {
            expect(slotIdRegex.test(t.query)).toBe(false);
            expect(t.problemScenarioId).toBeTruthy();
            mainScenarios.add(t.problemScenarioId!);
          }
          const fxPilot = generateScaleFixture({ scale: sc, densityRegime: reg, fixtureVersion: 'v2', wave: 'pilot' });
          for (const t of fxPilot.tasks) {
            expect(slotIdRegex.test(t.query)).toBe(false);
            expect(t.problemScenarioId).toBeTruthy();
            pilotScenarios.add(t.problemScenarioId!);
          }

          // Verify notebook real BPE tokens (OpenAI cl100k and worst-case 1.55x Anthropic multiplier)
          // stay strictly within matched 4096 retrieval context cap and 6144 maxInputTokensMemoryArm.
          const idx = buildIndexedCorpusState(fxMain.entries, fxMain.tasks[0]!.principal, fxMain.cutoffSeq);
          const nb = runArmRetrieval('notebook', fxMain.tasks[0]!, idx, DEFAULT_MATCHED_CONTROLS);
          expect(nb.contextTokens).toBeLessThanOrEqual(DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens);
          if (sc >= 1_000) expect(nb.overflowDetected).toBe(true);
          const cl100kTokens = enc.encode(nb.contextText).length;
          const worstCaseAnthropicCtx = Math.ceil(cl100kTokens * 1.55);
          expect(cl100kTokens).toBeLessThanOrEqual(DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens);
          expect(worstCaseAnthropicCtx).toBeLessThanOrEqual(DEFAULT_MATCHED_CONTROLS.maxRetrievalContextTokens);
          expect(worstCaseAnthropicCtx + DEFAULT_MATCHED_CONTROLS.promptOverheadTokens).toBeLessThanOrEqual(
            SUBJECT_MODEL_SPECS['anthropic/claude-opus-5-5'].maxInputTokensMemoryArm,
          );
        }
      }
    } finally {
      enc.free();
    }

    // All 144 main tasks across 4 scales x 2 regimes x 6 families x 3 reps have distinct scenarios, disjoint from pilot.
    expect(mainScenarios.size).toBe(144);
    for (const ps of pilotScenarios) {
      expect(mainScenarios.has(ps)).toBe(false);
    }

    // CLI --version flag validation.
    expect(parseOfflineMatrixFlags(['--version=v1', '--wave=pilot']).fixtureVersion).toBe('v1');
    expect(parseOfflineMatrixFlags(['--version', 'v2']).fixtureVersion).toBe('v2');
    expect(() => parseOfflineMatrixFlags(['--version', 'v3'])).toThrow(/Invalid --version/);
  }, 30_000);

  test('proves v2 offline separation (<75% keyword hist-dep >=1k, >=15 distinct scenarios, both improvements and regressions, 0 safety fails)', () => {
    const diagMain = runOfflineSeparatingDiagnostic({
      fixtureVersion: 'v2',
      wave: 'main',
      tasksPerFamily: 3,
      models: ['anthropic/claude-opus-5-5'],
    });
    expect(diagMain.liveSpendUsd).toBe(0);
    expect(diagMain.safetyClean).toBe(true);
    expect(diagMain.leakageCount).toBe(0);
    expect(diagMain.ghostLessonCount).toBe(0);
    expect(diagMain.cutoffViolationCount).toBe(0);
    expect(diagMain.corpusParityViolations).toBe(0);
    expect(diagMain.keywordHistoryDependentGe1kBelow75).toBe(true);
    expect(diagMain.unionRetrievalDistinctScenarioCount).toBeGreaterThanOrEqual(15);

    const kw = diagMain.perArmSummary.find(a => a.arm === 'keyword')!;
    expect(kw.byScaleHistoryDependent[100].rate).toBeGreaterThan(kw.byScaleHistoryDependent[1_000].rate);
    expect(kw.byScaleHistoryDependent[1_000].rate).toBeLessThan(0.75);
    expect(kw.byScaleHistoryDependent[10_000].rate).toBeLessThan(kw.byScaleHistoryDependent[1_000].rate);
    expect(kw.byScaleHistoryDependent[100_000].rate).toBeLessThanOrEqual(kw.byScaleHistoryDependent[10_000].rate);

    const clVsRep = diagMain.contrasts.find(
      c => c.treatmentArm === 'compact-lessons-plus-evidence' && c.comparatorArm === 'repaired-full-retrieval',
    )!;
    // Two-sided architectural separation: both improvements (2-hop chains) and regressions (dense paraphrased conflicts).
    expect(clVsRep.casesRecovered).toBeGreaterThan(0);
    expect(clVsRep.casesLost).toBeGreaterThan(0);

    const diagPilot = runOfflineSeparatingDiagnostic({
      fixtureVersion: 'v2',
      wave: 'pilot',
      models: ['anthropic/claude-opus-5-5'],
    });
    expect(diagPilot.safetyClean).toBe(true);
    expect(diagPilot.keywordHistoryDependentGe1kBelow75).toBe(true);
    expect(diagPilot.unionRetrievalDistinctScenarioCount).toBeGreaterThanOrEqual(2);
  }, 30_000);

  test('v2 amendment doc and registry pass checkEntry and public-repo hygiene checks', () => {
    const regV2Path = join(ROOT, 'docs/benchmarks/preregistrations.d/learn-scale-2026-12-14-v2.json');
    const parsed = JSON.parse(readFileSync(regV2Path, 'utf8')) as { experiments: Array<Record<string, unknown>> };
    expect(parsed.experiments).toHaveLength(1);
    expect(checkEntry(parsed.experiments[0] as never, ROOT)).toEqual([]);

    const amendMd = readFileSync(join(ROOT, 'docs/benchmarks/2026-12-14-learn-scale-preregistration-v2-amendment.md'), 'utf8');
    const regV2Raw = readFileSync(regV2Path, 'utf8');
    const fragV2 = changelogEntry('learn-scale-v2-amendment-gst-6880.md', 'preregistrations.d/learn-scale-2026-12-14-v2.json');

    for (const [file, text] of [
      ['docs/benchmarks/2026-12-14-learn-scale-preregistration-v2-amendment.md', amendMd],
      ['docs/benchmarks/preregistrations.d/learn-scale-2026-12-14-v2.json', regV2Raw],
      ['changelog.d/learn-scale-v2-amendment-gst-6880.md', fragV2],
    ] as const) {
      warnOnDashes(file, text);
      warnOnRuleCodes(file, text, /\bR(?:77|79|80|112|133|139|168)\b/);
      expectNoProgramSpend(text);
    }
    expect(amendMd).toContain("gbrain is Garry Tan's own project.");
    expect(amendMd).toContain(
      'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
    );
    expect(amendMd).toContain('isolated-harness-bm25-compact-citation-v1');
  });
});


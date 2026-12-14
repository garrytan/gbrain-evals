#!/usr/bin/env bun
/**
 * Network-disabled $0 offline recount and verification script for
 * docs/benchmarks/2026-12-14-learn-scale-v2.md.
 *
 * Re-reads frozen compressed trial records (records/trials.jsonl.gz), verifies
 * SHA-256 integrity, regenerates all 8 locked v2 main fixtures, re-grades every
 * trial via gradeTrialArtifact(), recomputes all cell metrics, paired CIs,
 * exact McNemar p-values, 4-scale Holm adjustments, break-even reuse counts,
 * and crossover verdicts, and asserts exact parity with report.json.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { computeFixtureForbiddenSnapshot, generateScaleFixture } from '../../../eval/suites/learn-scale/generator.ts';
import {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  estimateCrossoverScale,
  gradeTrialArtifact,
  holmBonferroniAdjustAcrossAllScales,
  summarizeCellMetrics,
} from '../../../eval/suites/learn-scale/stats.ts';
import {
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  HISTORY_SCALES,
  LEARN_SCALE_ARMS,
  type DensityRegime,
  type FixtureForbiddenSnapshot,
  type GradedTrial,
  type HistoryScale,
  type LearnScaleArm,
  type PairedArmComparison,
  type ScaleTask,
  type TrialArtifact,
} from '../../../eval/suites/learn-scale/types.ts';

interface FrozenTrialRow {
  half: 1 | 2;
  problemScenarioId: string | null;
  responseModel: string | null;
  finishRaw: string | null;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  retries: number;
  empty200: boolean;
  jsonRecovered: boolean;
  jsonParseFailed: boolean;
  rawTextPreview: string;
  artifact: TrialArtifact;
  graded: GradedTrial;
}

const DIR = import.meta.dir;
const report = JSON.parse(readFileSync(join(DIR, 'report.json'), 'utf8')) as Record<string, any>;
const gzBuf = readFileSync(join(DIR, 'records/trials.jsonl.gz'));
const actualRecordsSha256 = createHash('sha256').update(gzBuf).digest('hex');
if (actualRecordsSha256 !== report.recordsArtifact.sha256) {
  throw new Error(`records/trials.jsonl.gz SHA-256 mismatch: ${actualRecordsSha256} !== ${report.recordsArtifact.sha256}`);
}

const rows: FrozenTrialRow[] = gunzipSync(gzBuf)
  .toString('utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line) as FrozenTrialRow);

if (rows.length !== 2160) {
  throw new Error(`Expected 2160 frozen trials, found ${rows.length}`);
}

// 1. Regenerate all 8 locked v2 main fixtures and verify SHA-256 fingerprints
const taskById = new Map<string, { task: ScaleTask; forbidden: FixtureForbiddenSnapshot }>();
const scenarioIds = new Set<string>();
for (const scale of HISTORY_SCALES) {
  for (const densityRegime of DENSITY_REGIMES) {
    const fx = generateScaleFixture({
      scale,
      densityRegime,
      fixtureVersion: 'v2',
      wave: 'main',
      tasksPerFamily: 3,
      seed: scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202) + 104729,
    });
    const expectedFixture = (report.fixtures as Array<{ scale: number; densityRegime: string; fixtureSha256: string }>).find(
      f => f.scale === scale && f.densityRegime === densityRegime,
    );
    if (!expectedFixture || fx.fixtureSha256 !== expectedFixture.fixtureSha256) {
      throw new Error(`Fixture SHA mismatch for ${scale}|${densityRegime}`);
    }
    const forbidden = computeFixtureForbiddenSnapshot(fx.entries, fx.tasks[0]!.principal, fx.cutoffSeq);
    for (const task of fx.tasks) {
      taskById.set(task.taskId, { task, forbidden });
      if (task.problemScenarioId) scenarioIds.add(task.problemScenarioId);
    }
  }
}
if (scenarioIds.size !== 144) {
  throw new Error(`Expected 144 unique problemScenarioIds, got ${scenarioIds.size}`);
}

// 2. Re-grade every frozen trial offline via gradeTrialArtifact()
const regraded: GradedTrial[] = [];
for (const row of rows) {
  const ref = taskById.get(row.artifact.taskId);
  if (!ref) throw new Error(`Unknown taskId in frozen records: ${row.artifact.taskId}`);
  const fresh = gradeTrialArtifact(row.artifact, ref.task, ref.forbidden);
  if (JSON.stringify(fresh) !== JSON.stringify(row.graded)) {
    throw new Error(`Regrade mismatch on ${row.artifact.trialId}`);
  }
  regraded.push(fresh);
}

// 3. Recompute all cellMetrics and assert exact parity with report.json
const cellRegimeViews: Array<DensityRegime | 'pooled'> = ['pooled', ...DENSITY_REGIMES];
const recomputedCells = [];
for (const regimeView of cellRegimeViews) {
  const expectedN = regimeView === 'pooled' ? 36 : 18;
  for (const model of EVAL_SUBJECT_MODELS) {
    for (const scale of HISTORY_SCALES) {
      const kwTrials = regraded.filter(
        t => t.model === model && t.scale === scale && t.arm === 'keyword' && (regimeView === 'pooled' || t.densityRegime === regimeView),
      );
      const kwSummary = summarizeCellMetrics(kwTrials, expectedN, undefined, { model, arm: 'keyword', scale, densityRegime: regimeView });
      for (const arm of LEARN_SCALE_ARMS) {
        const cellTrials = regraded.filter(
          t => t.model === model && t.scale === scale && t.arm === arm && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        recomputedCells.push(
          summarizeCellMetrics(
            cellTrials,
            expectedN,
            {
              totalOverheadUsd: kwSummary.totalOverheadUsd,
              meanInferenceUsdPerTask: kwSummary.meanInferenceUsdPerTask,
              meanOverheadPerCorpusUsd: kwSummary.totalOverheadUsd / Math.max(1, new Set(kwTrials.map(t => t.densityRegime)).size),
            },
            { model, arm, scale, densityRegime: regimeView },
          ),
        );
      }
    }
  }
}
if (JSON.stringify(recomputedCells) !== JSON.stringify(report.cellMetrics)) {
  throw new Error('cellMetrics mismatch between offline recount and report.json');
}

// 4. Recompute all pairedComparisons and crossoverVerdicts and assert exact parity
const primaryPairs: Array<[LearnScaleArm, LearnScaleArm]> = [
  ['compact-lessons-plus-evidence', 'keyword'],
  ['repaired-full-retrieval', 'keyword'],
  ['compact-lessons-plus-evidence', 'repaired-full-retrieval'],
  ['keyword', 'notebook'],
];
const recomputedPaired: PairedArmComparison[] = [];
const recomputedVerdicts = [];
for (const model of EVAL_SUBJECT_MODELS) {
  for (const regimeView of cellRegimeViews) {
    for (const [treatArm, compArm] of primaryPairs) {
      const scalePoints = [];
      const rawCmps: PairedArmComparison[] = [];
      for (const scale of HISTORY_SCALES) {
        const treat = regraded.filter(
          t => t.model === model && t.scale === scale && t.arm === treatArm && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        const comp = regraded.filter(
          t => t.model === model && t.scale === scale && t.arm === compArm && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        const cmp = comparePairedArms(treat, comp, {
          model,
          scale,
          densityRegime: regimeView,
          treatmentArm: treatArm,
          comparatorArm: compArm,
        });
        rawCmps.push(cmp);
        const expectedN = regimeView === 'pooled' ? 36 : 18;
        scalePoints.push({
          scale,
          comparison: cmp,
          incomplete: treat.length < expectedN || comp.length < expectedN,
          leakageCount: treat.filter(t => t.leakageDetected).length,
          ghostLessonCount: treat.filter(t => t.ghostLessonPersistence).length,
          cutoffViolationCount: treat.filter(t => t.cutoffViolation).length,
          rebuildFromSummaryCount: treat.filter(t => !t.rebuildFromOriginalsValid).length,
          corpusParityViolationCount: 0,
        });
      }
      const holmPs = holmBonferroniAdjustAcrossAllScales(rawCmps.map(c => c.mcnemarPValue));
      for (let i = 0; i < rawCmps.length; i++) {
        rawCmps[i]!.holmAdjustedPValue = holmPs[i]!;
        recomputedPaired.push(rawCmps[i]!);
      }
      if (compArm === 'keyword') {
        recomputedVerdicts.push(
          estimateCrossoverScale({
            model,
            densityRegime: regimeView,
            treatmentArm: treatArm,
            comparatorArm: compArm,
            decisionThresholdPp: 5.0,
            scalePoints,
          }),
        );
      }
    }
  }
}
if (JSON.stringify(recomputedPaired) !== JSON.stringify(report.pairedComparisons)) {
  throw new Error('pairedComparisons mismatch between offline recount and report.json');
}
if (JSON.stringify(recomputedVerdicts) !== JSON.stringify(report.crossoverVerdicts)) {
  throw new Error('crossoverVerdicts mismatch between offline recount and report.json');
}

// 5. Recompute irrelevant-control breakdowns and assert exact parity
const recomputedIrrel = [];
for (const regimeView of cellRegimeViews) {
  for (const model of EVAL_SUBJECT_MODELS) {
    for (const scale of HISTORY_SCALES) {
      const noMem = regraded.filter(
        t => t.model === model && t.scale === scale && t.arm === 'no-memory' && (regimeView === 'pooled' || t.densityRegime === regimeView),
      );
      for (const arm of LEARN_SCALE_ARMS) {
        const armTrials = regraded.filter(
          t => t.model === model && t.scale === scale && t.arm === arm && (regimeView === 'pooled' || t.densityRegime === regimeView),
        );
        recomputedIrrel.push(computeIrrelevantControlBreakdown(armTrials, noMem, { model, arm, scale, densityRegime: regimeView }));
      }
    }
  }
}
if (JSON.stringify(recomputedIrrel) !== JSON.stringify(report.irrelevantControlBreakdowns)) {
  throw new Error('irrelevantControlBreakdowns mismatch between offline recount and report.json');
}

// 6. Verify notebook real BPE bounds <= 6144 across all 432 notebook trials
const nbOver = rows.filter(r => r.artifact.arm === 'notebook' && r.artifact.tokens.inferenceInputTokens > 6144);
if (nbOver.length !== 0) {
  throw new Error(`Found ${nbOver.length} notebook trials exceeding 6144 real provider input tokens`);
}

const passedCount = regraded.filter(t => t.passed).length;
console.log(
  `recount PASS: 2160/2160 trials regraded (passed=${passedCount}/2160), 8/8 fixture SHAs verified, 144/144 unique scenarios, 180/180 cells + 144 paired comparisons + 18 crossover verdicts + 180 irrelevant-control breakdowns exact match, 0/432 notebook BPE breaches, recordsSha256=${actualRecordsSha256.slice(0, 16)}`,
);

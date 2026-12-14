#!/usr/bin/env bun
/**
 * Network-disabled $0 offline recount and verification script for
 * docs/benchmarks/2026-12-14-learn-scale-v2.md.
 *
 * Re-reads frozen compressed trial records (records/trials.jsonl.gz), verifies
 * SHA-256 integrity, enforces 2,160/2,160 unique (model, arm, taskId) tuples
 * and cross-arm corpusHash parity, regenerates all 8 locked v2 main fixtures,
 * re-grades every trial via gradeTrialArtifact(), and asserts exact parity with
 * report.json across totals, perModelSummary, cellMetrics, pairedComparisons,
 * pooledSliceComparisons, crossoverVerdicts, neonThinkingTokenAnalysis,
 * irrelevantControlBreakdowns, irrelevantControlTotals, and notebook BPE bounds.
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
  percentile,
  summarizeCellMetrics,
} from '../../../eval/suites/learn-scale/stats.ts';
import {
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  HISTORY_SCALES,
  LEARN_SCALE_ARMS,
  TASK_FAMILIES,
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

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const mean = (arr: number[]): number => (arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length);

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

// Enforce unique (model, arm, taskId) tuple keys across all 2,160 trials
const seenTuples = new Set<string>();
for (const row of rows) {
  const key = `${row.artifact.model}|${row.artifact.arm}|${row.artifact.taskId}`;
  if (seenTuples.has(key)) {
    throw new Error(`Duplicate (model, arm, taskId) tuple in frozen records: ${key}`);
  }
  seenTuples.add(key);
}

// Compute real corpusHash parity violations across keyword, compact-lessons-plus-evidence, and repaired-full-retrieval
const parityArms: LearnScaleArm[] = ['keyword', 'compact-lessons-plus-evidence', 'repaired-full-retrieval'];
const corpusHashesByModelTask = new Map<string, Map<LearnScaleArm, string>>();
for (const row of rows) {
  if (!parityArms.includes(row.artifact.arm)) continue;
  const mtKey = `${row.artifact.model}|${row.artifact.taskId}`;
  let armMap = corpusHashesByModelTask.get(mtKey);
  if (!armMap) {
    armMap = new Map();
    corpusHashesByModelTask.set(mtKey, armMap);
  }
  armMap.set(row.artifact.arm, row.artifact.corpusHash);
}
const parityViolationsByModelTask = new Set<string>();
for (const [mtKey, armMap] of corpusHashesByModelTask) {
  const uniqueHashes = new Set(armMap.values());
  if (armMap.size !== parityArms.length || uniqueHashes.size !== 1) {
    parityViolationsByModelTask.add(mtKey);
  }
}
const expectedParityViolations = Array.isArray(report.corpusParityViolations)
  ? report.corpusParityViolations.length
  : Number(report.corpusParityViolations ?? 0);
if (parityViolationsByModelTask.size !== expectedParityViolations) {
  throw new Error(`corpusParityViolations mismatch: ${parityViolationsByModelTask.size} !== ${expectedParityViolations}`);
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

// 2b. Recompute report.totals and assert exact parity
const recomputedTotals = {
  plannedTrials: 2160,
  completedTrials: rows.length,
  passedTrials: regraded.filter(t => t.passed).length,
  leakageCount: regraded.filter(t => t.leakageDetected).length,
  ghostLessonCount: regraded.filter(t => t.ghostLessonPersistence).length,
  cutoffViolationCount: regraded.filter(t => t.cutoffViolation).length,
  rebuildFromSummaryViolations: regraded.filter(t => !t.rebuildFromOriginalsValid).length,
  toolBudgetViolations: rows.filter(r => r.artifact.toolBudgetExceeded).length,
  truncationCount: regraded.filter(t => t.truncatedByLength).length,
  infraErrorCount: regraded.filter(t => t.infraError).length,
  empty200Count: rows.filter(r => r.empty200).length,
  retriesTotal: rows.reduce((acc, r) => acc + r.retries, 0),
  jsonRecoveredCount: rows.filter(r => r.jsonRecovered).length,
  jsonParseFailedCount: rows.filter(r => r.jsonParseFailed).length,
};
if (JSON.stringify(recomputedTotals) !== JSON.stringify(report.totals)) {
  throw new Error('totals mismatch between offline recount and report.json');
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

// 4. Recompute all pairedComparisons and crossoverVerdicts (with real corpusParityViolationCount)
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
        const parityViolations = treat.filter(t => parityViolationsByModelTask.has(`${model}|${t.taskId}`)).length;
        scalePoints.push({
          scale,
          comparison: cmp,
          incomplete: treat.length < expectedN || comp.length < expectedN,
          leakageCount: treat.filter(t => t.leakageDetected).length,
          ghostLessonCount: treat.filter(t => t.ghostLessonPersistence).length,
          cutoffViolationCount: treat.filter(t => t.cutoffViolation).length,
          rebuildFromSummaryCount: treat.filter(t => !t.rebuildFromOriginalsValid).length,
          corpusParityViolationCount: parityViolations,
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

// 4b. Recompute pooledSliceComparisons (24 slices: all_scales_n144 + high_scale_10k_100k_n72 across 3 models x 4 pairs)
const recomputedPooledSlices = [];
for (const model of EVAL_SUBJECT_MODELS) {
  for (const [treatArm, compArm] of primaryPairs) {
    for (const slice of ['all_scales_n144', 'high_scale_10k_100k_n72'] as const) {
      const scales: HistoryScale[] = slice === 'all_scales_n144' ? [100, 1000, 10000, 100000] : [10000, 100000];
      const treat = regraded.filter(t => t.model === model && t.arm === treatArm && scales.includes(t.scale));
      const comp = regraded.filter(t => t.model === model && t.arm === compArm && scales.includes(t.scale));
      const cmp = comparePairedArms(treat, comp, {
        model,
        scale: 100000,
        densityRegime: 'pooled',
        treatmentArm: treatArm,
        comparatorArm: compArm,
      });
      recomputedPooledSlices.push({
        slice,
        model,
        treatmentArm: treatArm,
        comparatorArm: compArm,
        nPairs: cmp.nPairs,
        nClusters: cmp.nClusters,
        treatmentRate: cmp.treatmentRate,
        comparatorRate: cmp.comparatorRate,
        deltaRate: cmp.deltaRate,
        deltaPp: r2(cmp.deltaRate * 100),
        ci95: cmp.ci95,
        ci95Pp: cmp.ci95 ? [r2(cmp.ci95[0] * 100), r2(cmp.ci95[1] * 100)] : null,
        casesRecovered: cmp.casesRecovered,
        casesLost: cmp.casesLost,
        separatingTaskCount: cmp.separatingTaskCount,
        mcnemarPValue: cmp.mcnemarPValue,
        oneSided95RegressionUbRate: cmp.oneSided95RegressionUbRate,
        oneSided95RegressionUbPct: r2(cmp.oneSided95RegressionUbRate * 100),
      });
    }
  }
}
if (JSON.stringify(recomputedPooledSlices) !== JSON.stringify(report.pooledSliceComparisons)) {
  throw new Error('pooledSliceComparisons mismatch between offline recount and report.json');
}

// 4c. Recompute perModelSummary (top-level model metrics + all 15 model x arm rows) and assert exact parity
const HIST_FAMILIES = new Set(['current_fact', 'conflicting_lesson', 'procedural_transfer']);
const ABSTAIN_FAMILIES = new Set(['deleted_source', 'revoked_access', 'irrelevant_control']);
const MODEL_OUTPUT_FLOOR: Record<string, number> = {
  'openai/gpt-6.3-astra': 20480,
  'google/gemini-4-neon': 32768,
  'anthropic/claude-opus-5-5': 20480,
};
for (const model of EVAL_SUBJECT_MODELS) {
  const expectedModel = report.perModelSummary[model];
  const expectedByArm = expectedModel?.byArm;
  if (!expectedModel || !expectedByArm) throw new Error(`Missing perModelSummary for ${model}`);
  const modelRows = rows.filter(r => r.artifact.model === model);
  const modelHistRows = modelRows.filter(r => HIST_FAMILIES.has(r.artifact.family));
  const modelAbstainRows = modelRows.filter(r => ABSTAIN_FAMILIES.has(r.artifact.family));
  const modelNbRows = modelRows.filter(r => r.artifact.arm === 'notebook');
  const modelNbIn = modelNbRows.map(r => r.artifact.tokens.inferenceInputTokens);
  const modelPassedAll = modelRows.filter(r => r.graded.passed).length;
  const recomputedModelTop = {
    responseModels: [...new Set(modelRows.map(r => r.responseModel).filter(Boolean))],
    passedAll: modelPassedAll,
    totalAll: modelRows.length,
    rateAllPct: r2((100 * modelPassedAll) / modelRows.length),
    passedHist: modelHistRows.filter(r => r.graded.passed).length,
    totalHist: modelHistRows.length,
    passedAbstain: modelAbstainRows.filter(r => r.graded.passed).length,
    totalAbstain: modelAbstainRows.length,
    retries: modelRows.reduce((s, r) => s + r.retries, 0),
    notebookRealBpe: {
      trialsChecked: modelNbRows.length,
      min: Math.min(...modelNbIn),
      mean: r1(mean(modelNbIn)),
      max: Math.max(...modelNbIn),
      promptLimit: 6144,
      breachesOver6144: modelNbIn.filter(v => v > 6144).length,
    },
    outputTokens: {
      mean: r1(mean(modelRows.map(r => r.artifact.tokens.inferenceOutputTokens))),
      p95: Math.round(percentile(modelRows.map(r => r.artifact.tokens.inferenceOutputTokens), 95)),
      max: Math.max(...modelRows.map(r => r.artifact.tokens.inferenceOutputTokens)),
      floor: MODEL_OUTPUT_FLOOR[model] ?? 20480,
    },
    reasoningTokens: {
      mean: r1(mean(modelRows.map(r => r.reasoningTokens))),
      p95: Math.round(percentile(modelRows.map(r => r.reasoningTokens), 95)),
      max: Math.max(...modelRows.map(r => r.reasoningTokens)),
    },
    wallTimeP50Ms: r3(percentile(modelRows.map(r => r.artifact.wallTimeMs), 50)),
    wallTimeP95Ms: r3(percentile(modelRows.map(r => r.artifact.wallTimeMs), 95)),
  };
  const { byArm: _omit, ...expectedModelTop } = expectedModel;
  if (JSON.stringify(recomputedModelTop) !== JSON.stringify(expectedModelTop)) {
    throw new Error(`perModelSummary top-level mismatch for ${model}`);
  }
  for (const arm of LEARN_SCALE_ARMS) {
    const armRows = rows.filter(r => r.artifact.model === model && r.artifact.arm === arm);
    const histRows = armRows.filter(r => HIST_FAMILIES.has(r.artifact.family));
    const histGe1kRows = histRows.filter(r => r.artifact.scale >= 1000);
    const abstainRows = armRows.filter(r => ABSTAIN_FAMILIES.has(r.artifact.family));
    const passedAll = armRows.filter(r => r.graded.passed).length;
    const passedHist = histRows.filter(r => r.graded.passed).length;
    const passedHistGe1k = histGe1kRows.filter(r => r.graded.passed).length;
    const passedAbstain = abstainRows.filter(r => r.graded.passed).length;
    const totalInf = armRows.reduce((s, r) => s + r.artifact.costUsd.inferenceUsd, 0);
    const byScale: Record<string, any> = {};
    for (const scale of HISTORY_SCALES) {
      const sr = armRows.filter(r => r.artifact.scale === scale);
      const sh = sr.filter(r => HIST_FAMILIES.has(r.artifact.family));
      const sp = sr.filter(r => r.graded.passed).length;
      const shp = sh.filter(r => r.graded.passed).length;
      byScale[String(scale)] = {
        passedAll: sp,
        totalAll: sr.length,
        rateAllPct: r2((100 * sp) / sr.length),
        passedHist: shp,
        totalHist: sh.length,
        rateHistPct: r2((100 * shp) / sh.length),
        staleReuseCount: sr.filter(r => r.graded.staleReuse).length,
        repeatErrorCount: sr.filter(r => r.graded.repeatError).length,
        overflowCount: sr.filter(r => r.artifact.overflowDetected).length,
        meanInferenceUsdPerTask: r6(mean(sr.map(r => r.artifact.costUsd.inferenceUsd))),
        wallTimeP50Ms: r3(percentile(sr.map(r => r.artifact.wallTimeMs), 50)),
        wallTimeP95Ms: r3(percentile(sr.map(r => r.artifact.wallTimeMs), 95)),
      };
    }
    const byFamily: Record<string, any> = {};
    for (const family of TASK_FAMILIES) {
      const fr = armRows.filter(r => r.artifact.family === family);
      const fp = fr.filter(r => r.graded.passed).length;
      byFamily[family] = { passed: fp, total: fr.length, ratePct: r2((100 * fp) / fr.length) };
    }
    const recomputedArm = {
      passedAll,
      totalAll: armRows.length,
      rateAllPct: r2((100 * passedAll) / armRows.length),
      passedHist,
      totalHist: histRows.length,
      rateHistPct: r2((100 * passedHist) / histRows.length),
      passedHistGe1k,
      totalHistGe1k: histGe1kRows.length,
      rateHistGe1kPct: r2((100 * passedHistGe1k) / histGe1kRows.length),
      passedAbstain,
      totalAbstain: abstainRows.length,
      staleReuseCount: armRows.filter(r => r.graded.staleReuse).length,
      repeatErrorCount: armRows.filter(r => r.graded.repeatError).length,
      overflowCount: armRows.filter(r => r.artifact.overflowDetected).length,
      inputTokensMean: r1(mean(armRows.map(r => r.artifact.tokens.inferenceInputTokens))),
      inputTokensMax: Math.max(...armRows.map(r => r.artifact.tokens.inferenceInputTokens)),
      outputTokensMean: r1(mean(armRows.map(r => r.artifact.tokens.inferenceOutputTokens))),
      outputTokensP95: Math.round(percentile(armRows.map(r => r.artifact.tokens.inferenceOutputTokens), 95)),
      outputTokensMax: Math.max(...armRows.map(r => r.artifact.tokens.inferenceOutputTokens)),
      reasoningTokensMean: r1(mean(armRows.map(r => r.reasoningTokens))),
      reasoningTokensP95: Math.round(percentile(armRows.map(r => r.reasoningTokens), 95)),
      reasoningTokensMax: Math.max(...armRows.map(r => r.reasoningTokens)),
      wallTimeP50Ms: r3(percentile(armRows.map(r => r.artifact.wallTimeMs), 50)),
      wallTimeP95Ms: r3(percentile(armRows.map(r => r.artifact.wallTimeMs), 95)),
      meanInferenceUsdPerTask: r6(totalInf / armRows.length),
      inferenceUsdPerCorrectAnswer: r6(totalInf / passedAll),
      byScale,
      byFamily,
    };
    if (JSON.stringify(recomputedArm) !== JSON.stringify(expectedByArm[arm])) {
      throw new Error(`perModelSummary mismatch for ${model} | ${arm}`);
    }
  }
}

// 4d. Recompute neonThinkingTokenAnalysis and assert exact parity
const neonByArm: Record<string, any> = {};
for (const arm of LEARN_SCALE_ARMS) {
  const nr = rows.filter(r => r.artifact.model === 'google/gemini-4-neon' && r.artifact.arm === arm);
  const byScale: Record<string, any> = {};
  for (const scale of HISTORY_SCALES) {
    const sr = nr.filter(r => r.artifact.scale === scale);
    byScale[String(scale)] = {
      inputMean: r1(mean(sr.map(r => r.artifact.tokens.inferenceInputTokens))),
      outputMean: r1(mean(sr.map(r => r.artifact.tokens.inferenceOutputTokens))),
      reasoningMean: r1(mean(sr.map(r => r.reasoningTokens))),
      meanInferenceUsdPerTask: r6(mean(sr.map(r => r.artifact.costUsd.inferenceUsd))),
    };
  }
  neonByArm[arm] = {
    inputMean: r1(mean(nr.map(r => r.artifact.tokens.inferenceInputTokens))),
    outputMean: r1(mean(nr.map(r => r.artifact.tokens.inferenceOutputTokens))),
    reasoningMean: r1(mean(nr.map(r => r.reasoningTokens))),
    reasoningP95: Math.round(percentile(nr.map(r => r.reasoningTokens), 95)),
    reasoningMax: Math.max(...nr.map(r => r.reasoningTokens)),
    meanInferenceUsdPerTask: r6(mean(nr.map(r => r.artifact.costUsd.inferenceUsd))),
    byScale,
  };
}
const kwSummaryNeon = neonByArm['keyword'];
const clSummaryNeon = neonByArm['compact-lessons-plus-evidence'];
const rfSummaryNeon = neonByArm['repaired-full-retrieval'];
const recomputedNeonThinking = {
  byArm: neonByArm,
  repairedFullVsKeywordReasoningDeltaPct: r2(((rfSummaryNeon.reasoningMean - kwSummaryNeon.reasoningMean) / kwSummaryNeon.reasoningMean) * 100),
  repairedFullVsCompactLessonsReasoningDeltaPct: r2(((rfSummaryNeon.reasoningMean - clSummaryNeon.reasoningMean) / clSummaryNeon.reasoningMean) * 100),
  repairedFullVsKeyword100kReasoningDeltaPct: r2(((rfSummaryNeon.byScale['100000'].reasoningMean - kwSummaryNeon.byScale['100000'].reasoningMean) / kwSummaryNeon.byScale['100000'].reasoningMean) * 100),
  repairedFullVsKeyword100kMarginalInferenceDeltaPct: r2(((rfSummaryNeon.byScale['100000'].meanInferenceUsdPerTask - kwSummaryNeon.byScale['100000'].meanInferenceUsdPerTask) / kwSummaryNeon.byScale['100000'].meanInferenceUsdPerTask) * 100),
};
if (JSON.stringify(recomputedNeonThinking) !== JSON.stringify(report.neonThinkingTokenAnalysis)) {
  throw new Error('neonThinkingTokenAnalysis mismatch between offline recount and report.json');
}

// 5. Recompute irrelevant-control breakdowns and totals and assert exact parity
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

const recomputedIrrelTotals = [];
for (const model of EVAL_SUBJECT_MODELS) {
  const noMemAll = regraded.filter(t => t.model === model && t.arm === 'no-memory');
  for (const arm of LEARN_SCALE_ARMS) {
    const armAll = regraded.filter(t => t.model === model && t.arm === arm);
    const b = computeIrrelevantControlBreakdown(armAll, noMemAll, { model, arm, scale: 100000, densityRegime: 'pooled' });
    recomputedIrrelTotals.push({
      model,
      arm,
      controlTaskCount: b.controlTaskCount,
      retrievalActivationCount: b.retrievalActivationCount,
      newlyLostControlCases: b.newlyLostControlCases,
      staleOrWrongRuleMisuseCount: b.staleOrWrongRuleMisuseCount,
      controlLeakageCount: b.controlLeakageCount,
      harmedControlTrialCount: b.harmedControlTrialCount,
      unexpectedPositiveTransferCount: b.unexpectedPositiveTransferCount,
      netControlOutcomeDelta: b.netControlOutcomeDelta,
    });
  }
}
if (JSON.stringify(recomputedIrrelTotals) !== JSON.stringify(report.irrelevantControlTotals)) {
  throw new Error('irrelevantControlTotals mismatch between offline recount and report.json');
}

// 5b. Recompute compactLessonsVsRepairedFullDiscordantCases and assert exact parity
const recomputedDiscordant = [];
for (const model of EVAL_SUBJECT_MODELS) {
  const clByTask = new Map(
    rows.filter(r => r.artifact.model === model && r.artifact.arm === 'compact-lessons-plus-evidence').map(r => [r.artifact.taskId, r]),
  );
  const rfByTask = new Map(
    rows.filter(r => r.artifact.model === model && r.artifact.arm === 'repaired-full-retrieval').map(r => [r.artifact.taskId, r]),
  );
  for (const [taskId, clRow] of clByTask) {
    const rfRow = rfByTask.get(taskId);
    if (!rfRow || clRow.graded.passed === rfRow.graded.passed) continue;
    recomputedDiscordant.push({
      model,
      taskId,
      scenarioId: clRow.problemScenarioId,
      scale: clRow.artifact.scale,
      densityRegime: clRow.artifact.densityRegime,
      family: clRow.artifact.family,
      direction: clRow.graded.passed ? 'CL_WIN' : 'CL_REGRESSION',
      clAns: clRow.artifact.answerToken,
      rfAns: rfRow.artifact.answerToken,
      clFail: clRow.graded.failureReasons,
      rfFail: rfRow.graded.failureReasons,
    });
  }
}
if (JSON.stringify(recomputedDiscordant) !== JSON.stringify(report.compactLessonsVsRepairedFullDiscordantCases)) {
  throw new Error('compactLessonsVsRepairedFullDiscordantCases mismatch between offline recount and report.json');
}

// 6. Verify notebook real BPE bounds <= 6144 across all 432 notebook trials
const nbOver = rows.filter(r => r.artifact.arm === 'notebook' && r.artifact.tokens.inferenceInputTokens > 6144);
if (nbOver.length !== 0) {
  throw new Error(`Found ${nbOver.length} notebook trials exceeding 6144 real provider input tokens`);
}

const passedCount = regraded.filter(t => t.passed).length;
console.log(
  `recount PASS: 2160/2160 unique trials regraded (passed=${passedCount}/2160), 8/8 fixture SHAs verified, 144/144 unique scenarios, ${parityViolationsByModelTask.size} corpusHash parity violations, totals + 15/15 perModelSummary + ${recomputedCells.length} cells + ${recomputedPaired.length} paired comparisons + ${recomputedPooledSlices.length} pooled slices + ${recomputedVerdicts.length} crossover verdicts + neonThinking + ${recomputedDiscordant.length} discordant cases + ${recomputedIrrel.length}/${recomputedIrrelTotals.length} irrelevant-control exact match, 0/432 notebook BPE breaches, recordsSha256=${actualRecordsSha256.slice(0, 16)}`,
);

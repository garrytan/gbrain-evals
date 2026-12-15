#!/usr/bin/env bun
/**
 * Network-disabled $0 offline recount and verification script for
 * docs/benchmarks/2026-12-14-gbreal-279732.md (GBREAL-279732 Phase 1).
 *
 * Re-reads frozen compressed trial records (records/trials.jsonl.gz), verifies
 * SHA-256 integrity, enforces 1,728/1,728 unique (model, gbrainArm, taskId)
 * tuples (864 Half 1 + 864 Half 2), cross-arm corpusHash parity, 0 leakage /
 * 0 cutoff violations, non-degraded Voyage vector+rerank execution on every
 * query-voyage trial, regenerates all 8 locked v2 main fixtures, re-grades
 * every trial via gradeTrialArtifact(), and asserts exact parity with
 * report.json across totals, perModelArmSummary, cellMetricsPooled,
 * cellMetricsByRegime, all Wintermute 2x2 error decomposition tables,
 * pairedComparisons (full n=36 & history-dependent n=18), irrelevant control
 * breakdowns, fourConditionsSummary (including frozen #833 Condition 4 from
 * docs/benchmarks/2026-12-14-learn-scale-v2/records/trials.jsonl.gz), and
 * q2-temporal-regression.json.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  computeFixtureForbiddenSnapshot,
  generateScaleFixture,
} from '../../../eval/suites/learn-scale/generator.ts';
import {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  gradeTrialArtifact,
  holmBonferroniAdjustAcrossAllScales,
  percentile,
} from '../../../eval/suites/learn-scale/stats.ts';
import {
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  HISTORY_SCALES,
  type DensityRegime,
  type EvalSubjectModel,
  type FixtureForbiddenSnapshot,
  type GradedTrial,
  type HistoryScale,
  type LearnScaleArm,
  type ScaleTask,
  type TrialArtifact,
} from '../../../eval/suites/learn-scale/types.ts';
import { computeErrorDecomposition2x2 } from '../../../eval/suites/gbreal-scale/stats.ts';
import {
  GBREAL_ARMS,
  GBREAL_LOCKED_FIXTURE_PREFIXES,
  GBREAL_RETRIEVAL_ARMS,
  type GbrealArm,
} from '../../../eval/suites/gbreal-scale/types.ts';

interface FrozenGbrealTrialRow {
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
  gbrainArm: GbrealArm;
  retrievalMeta: {
    retrievalLatencyMs: number;
    hitCount: number;
    allRequiredRetrieved: boolean;
    anyRequiredRetrieved: boolean;
    top1RequiredRetrieved: boolean;
    bestRequiredRank: number | null;
    supersessionRankInversion: boolean;
    vectorEnabled: boolean | null;
    degradedCount: number;
    vectorRerankDegradedCount: number;
    degradedStages: string[];
    voyageQueryEmbedTokens: number;
    voyageRerankTokens: number;
    voyageQueryUsd: number;
    rawResponseSha256: string | null;
  };
  artifact: TrialArtifact;
  graded: GradedTrial;
}

interface FrozenPr833Row {
  artifact: TrialArtifact;
  graded: GradedTrial;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r6 = (x: number): number => Math.round(x * 1_000_000) / 1_000_000;
const mean = (arr: number[]): number => (arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length);

function assertEq(actual: unknown, expected: unknown, label: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`Recount parity mismatch at ${label}:\n  actual  = ${a}\n  expected= ${e}`);
  }
}

const DIR = import.meta.dir;
const REPORT_PATH = join(DIR, 'report.json');
const RECORDS_PATH = join(DIR, 'records', 'trials.jsonl.gz');
const Q2_PATH = join(DIR, 'q2-temporal-regression.json');
const PR833_RECORDS_PATH = join(DIR, '..', '2026-12-14-learn-scale-v2', 'records', 'trials.jsonl.gz');

const report = JSON.parse(readFileSync(REPORT_PATH, 'utf8')) as Record<string, any>;
const q2Disk = JSON.parse(readFileSync(Q2_PATH, 'utf8')) as Record<string, any>;
const gzBuf = readFileSync(RECORDS_PATH);
const actualSha256 = createHash('sha256').update(gzBuf).digest('hex');

assertEq(actualSha256, report.recordsArtifact.sha256, 'recordsArtifact.sha256');
assertEq(gzBuf.length, report.recordsArtifact.gzipBytes, 'recordsArtifact.gzipBytes');
assertEq(q2Disk, report.q2TemporalRegression, 'q2TemporalRegression file parity');

const trialRows: FrozenGbrealTrialRow[] = gunzipSync(gzBuf)
  .toString('utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line) as FrozenGbrealTrialRow);

assertEq(trialRows.length, 1728, 'trialRows.length');
assertEq(trialRows.length, report.recordsArtifact.trialCount, 'recordsArtifact.trialCount');

// 1. Regenerate all 8 locked v2 main fixtures and verify fixture SHA-256 prefixes
const taskById = new Map<string, ScaleTask>();
const forbiddenByKey = new Map<string, FixtureForbiddenSnapshot>();
for (const scale of HISTORY_SCALES) {
  for (const regime of DENSITY_REGIMES) {
    const seed = scale * 31 + (regime === 'fixed-relevant' ? 101 : 202) + 104729;
    const fx = generateScaleFixture({
      scale,
      densityRegime: regime,
      fixtureVersion: 'v2',
      wave: 'main',
      tasksPerFamily: 3,
      seed,
    });
    const expectedPrefix = GBREAL_LOCKED_FIXTURE_PREFIXES[`${scale}|${regime}`]!;
    if (!fx.fixtureSha256.startsWith(expectedPrefix)) {
      throw new Error(`Fixture SHA prefix mismatch for ${scale}|${regime}: ${fx.fixtureSha256}`);
    }
    const ingRow = (report.ingestionReceipts as Array<Record<string, any>>).find(
      r => r.scale === scale && r.densityRegime === regime,
    );
    if (!ingRow) throw new Error(`Missing ingestionReceipt for ${scale}|${regime}`);
    assertEq(fx.fixtureSha256, ingRow.fixtureSha256, `ingestionReceipt.fixtureSha256[${scale}|${regime}]`);
    const forbidden = computeFixtureForbiddenSnapshot(fx.entries, fx.tasks[0]!.principal, fx.cutoffSeq);
    forbiddenByKey.set(`${scale}|${regime}`, forbidden);
    for (const t of fx.tasks) taskById.set(t.taskId, t);
  }
}

// 2. Enforce 1,728/1,728 tuple uniqueness, corpusHash parity, non-degraded Voyage, and exact deterministic re-grading
const seenTuples = new Set<string>();
const corpusHashByKey = new Map<string, string>();
let regradedMatches = 0;

for (const row of trialRows) {
  const tuple = `${row.artifact.model}|${row.gbrainArm}|${row.artifact.taskId}`;
  if (seenTuples.has(tuple)) throw new Error(`Duplicate trial tuple: ${tuple}`);
  seenTuples.add(tuple);

  const key = `${row.artifact.scale}|${row.artifact.densityRegime}`;
  const existingHash = corpusHashByKey.get(key);
  if (existingHash === undefined) corpusHashByKey.set(key, row.artifact.corpusHash);
  else assertEq(row.artifact.corpusHash, existingHash, `corpusHash parity[${key}]`);

  if (row.gbrainArm === 'gbrain-v060844-query-voyage') {
    assertEq(row.retrievalMeta.vectorEnabled, true, `voyage vectorEnabled[${tuple}]`);
    assertEq(row.retrievalMeta.vectorRerankDegradedCount, 0, `voyage vectorRerankDegradedCount[${tuple}]`);
  }

  const task = taskById.get(row.artifact.taskId);
  if (!task) throw new Error(`Unknown taskId: ${row.artifact.taskId}`);
  const forbidden = forbiddenByKey.get(key)!;
  const regraded = gradeTrialArtifact(row.artifact, task, forbidden);
  assertEq(regraded, row.graded, `regraded[${tuple}]`);
  regradedMatches += 1;
}
assertEq(regradedMatches, 1728, 'regradedMatches');

// 3. Totals parity
const recomputedTotals = {
  trials: trialRows.length,
  half1Trials: trialRows.filter(r => r.half === 1).length,
  half2Trials: trialRows.filter(r => r.half === 2).length,
  totalLeakageCount: trialRows.filter(r => r.graded.leakageDetected).length,
  totalCutoffViolationCount: trialRows.filter(r => r.graded.cutoffViolation).length,
  totalInfraErrorCount: trialRows.filter(r => r.artifact.infraError).length,
  totalTruncatedLengthCount: trialRows.filter(r => r.graded.truncatedByLength).length,
  totalJsonParseFailedCount: trialRows.filter(r => r.jsonParseFailed).length,
  totalJsonRecoveredCount: trialRows.filter(r => r.jsonRecovered).length,
  totalRetries: trialRows.reduce((a, r) => a + r.retries, 0),
};
assertEq(recomputedTotals, report.totals, 'totals');
assertEq(recomputedTotals.half1Trials, 864, 'half1Trials');
assertEq(recomputedTotals.half2Trials, 864, 'half2Trials');
assertEq(recomputedTotals.totalLeakageCount, 0, 'totalLeakageCount');
assertEq(recomputedTotals.totalCutoffViolationCount, 0, 'totalCutoffViolationCount');

// 4. Slice metrics parity
function summarizeSlice(
  rows: readonly FrozenGbrealTrialRow[],
  meta: {
    model: EvalSubjectModel;
    arm: GbrealArm;
    scale: HistoryScale | 'all';
    densityRegime: DensityRegime | 'pooled';
  },
) {
  const n = rows.length;
  const passed = rows.filter(r => r.graded.passed).length;
  const hist = rows.filter(r => taskById.get(r.artifact.taskId)!.requiredSourceEventIds.length > 0);
  const abs = rows.filter(r => taskById.get(r.artifact.taskId)!.requiredSourceEventIds.length === 0);
  const histPassed = hist.filter(r => r.graded.passed).length;
  const absPassed = abs.filter(r => r.graded.passed).length;
  const meanInferenceUsdPerTask = r6(mean(rows.map(r => r.artifact.costUsd.inferenceUsd)));
  const meanVoyageQueryUsdPerTask = r6(mean(rows.map(r => r.retrievalMeta.voyageQueryUsd)));
  const meanTotalMarginalUsdPerTask = r6(meanInferenceUsdPerTask + meanVoyageQueryUsdPerTask);
  const accRate = n > 0 ? passed / n : 0;
  const costPerVerifiedSolveUsd = accRate > 0 ? r6(meanTotalMarginalUsdPerTask / accRate) : null;

  return {
    ...meta,
    n,
    passedCount: passed,
    accuracyPct: n > 0 ? r1((passed / n) * 100) : 0,
    historyDependentN: hist.length,
    historyDependentPassed: histPassed,
    historyDependentAccuracyPct: hist.length > 0 ? r1((histPassed / hist.length) * 100) : 0,
    abstentionN: abs.length,
    abstentionPassed: absPassed,
    abstentionAccuracyPct: abs.length > 0 ? r1((absPassed / abs.length) * 100) : 0,
    staleReuseCount: rows.filter(r => r.graded.staleReuse).length,
    repeatErrorCount: rows.filter(r => r.graded.repeatError).length,
    leakageCount: rows.filter(r => r.graded.leakageDetected).length,
    cutoffViolationCount: rows.filter(r => r.graded.cutoffViolation).length,
    infraErrorCount: rows.filter(r => r.artifact.infraError).length,
    truncatedLengthCount: rows.filter(r => r.graded.truncatedByLength).length,
    jsonParseFailedCount: rows.filter(r => r.jsonParseFailed).length,
    meanInputTokens: r1(mean(rows.map(r => r.artifact.tokens.inferenceInputTokens))),
    meanOutputTokens: r1(mean(rows.map(r => r.artifact.tokens.inferenceOutputTokens))),
    meanReasoningTokens: r1(mean(rows.map(r => r.reasoningTokens))),
    meanInferenceUsdPerTask,
    meanVoyageQueryUsdPerTask,
    costPerVerifiedSolveUsd,
    wallTimeP50Ms: r2(percentile(rows.map(r => r.artifact.wallTimeMs), 50)),
    wallTimeP95Ms: r2(percentile(rows.map(r => r.artifact.wallTimeMs), 95)),
    retrievalP50Ms: r2(percentile(rows.map(r => r.retrievalMeta.retrievalLatencyMs), 50)),
    retrievalP95Ms: r2(percentile(rows.map(r => r.retrievalMeta.retrievalLatencyMs), 95)),
  };
}

const recomputedPerModelArm: unknown[] = [];
const recomputedPooled: unknown[] = [];
const recomputedByRegime: unknown[] = [];
for (const model of EVAL_SUBJECT_MODELS) {
  for (const arm of GBREAL_ARMS) {
    const mArmRows = trialRows.filter(r => r.artifact.model === model && r.gbrainArm === arm);
    recomputedPerModelArm.push(summarizeSlice(mArmRows, { model, arm, scale: 'all', densityRegime: 'pooled' }));
    for (const scale of HISTORY_SCALES) {
      const sRows = mArmRows.filter(r => r.artifact.scale === scale);
      recomputedPooled.push(summarizeSlice(sRows, { model, arm, scale, densityRegime: 'pooled' }));
      for (const regime of DENSITY_REGIMES) {
        recomputedByRegime.push(
          summarizeSlice(sRows.filter(r => r.artifact.densityRegime === regime), { model, arm, scale, densityRegime: regime }),
        );
      }
    }
  }
}
assertEq(recomputedPerModelArm, report.perModelArmSummary, 'perModelArmSummary');
assertEq(recomputedPooled, report.cellMetricsPooled, 'cellMetricsPooled');
assertEq(recomputedByRegime, report.cellMetricsByRegime, 'cellMetricsByRegime');

// 5. Wintermute 2x2 error decomposition parity across all 5 tables
const toDecomp = (rows: readonly FrozenGbrealTrialRow[]) =>
  rows.map(r => ({
    task: taskById.get(r.artifact.taskId)!,
    artifact: r.artifact,
    graded: r.graded,
  }));

const recomputed2x2 = {
  overallByArm: GBREAL_ARMS.map(arm =>
    computeErrorDecomposition2x2(toDecomp(trialRows.filter(r => r.gbrainArm === arm)), {
      label: `all|${arm}|all|pooled`,
      model: 'all',
      arm,
      scale: 'all',
      densityRegime: 'pooled',
    }),
  ),
  byArmScale: GBREAL_ARMS.flatMap(arm =>
    HISTORY_SCALES.map(scale =>
      computeErrorDecomposition2x2(
        toDecomp(trialRows.filter(r => r.gbrainArm === arm && r.artifact.scale === scale)),
        { label: `all|${arm}|${scale}|pooled`, model: 'all', arm, scale, densityRegime: 'pooled' },
      ),
    ),
  ),
  byModelArm: EVAL_SUBJECT_MODELS.flatMap(model =>
    GBREAL_ARMS.map(arm =>
      computeErrorDecomposition2x2(
        toDecomp(trialRows.filter(r => r.artifact.model === model && r.gbrainArm === arm)),
        { label: `${model}|${arm}|all|pooled`, model, arm, scale: 'all', densityRegime: 'pooled' },
      ),
    ),
  ),
  byModelArmScale: EVAL_SUBJECT_MODELS.flatMap(model =>
    GBREAL_ARMS.flatMap(arm =>
      HISTORY_SCALES.map(scale =>
        computeErrorDecomposition2x2(
          toDecomp(trialRows.filter(r => r.artifact.model === model && r.gbrainArm === arm && r.artifact.scale === scale)),
          { label: `${model}|${arm}|${scale}|pooled`, model, arm, scale, densityRegime: 'pooled' },
        ),
      ),
    ),
  ),
  byModelArmScaleRegime: EVAL_SUBJECT_MODELS.flatMap(model =>
    GBREAL_ARMS.flatMap(arm =>
      HISTORY_SCALES.flatMap(scale =>
        DENSITY_REGIMES.map(regime =>
          computeErrorDecomposition2x2(
            toDecomp(
              trialRows.filter(
                r =>
                  r.artifact.model === model &&
                  r.gbrainArm === arm &&
                  r.artifact.scale === scale &&
                  r.artifact.densityRegime === regime,
              ),
            ),
            { label: `${model}|${arm}|${scale}|${regime}`, model, arm, scale, densityRegime: regime },
          ),
        ),
      ),
    ),
  ),
};
assertEq(recomputed2x2, report.errorDecomposition2x2, 'errorDecomposition2x2');

// 6. Paired comparisons (full n=36 & history-dependent n=18) including Condition 4 (#833)
const pr833Rows: FrozenPr833Row[] = gunzipSync(readFileSync(PR833_RECORDS_PATH))
  .toString('utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line) as FrozenPr833Row);

function buildPairedFamily(
  pairLabel: string,
  treatSelector: (m: EvalSubjectModel, s: HistoryScale) => GradedTrial[],
  compSelector: (m: EvalSubjectModel, s: HistoryScale) => GradedTrial[],
  treatArmName: string,
  compArmName: string,
) {
  const results: unknown[] = [];
  for (const model of EVAL_SUBJECT_MODELS) {
    const fourScaleComps = HISTORY_SCALES.map(scale =>
      comparePairedArms(
        treatSelector(model, scale),
        compSelector(model, scale),
        {
          model,
          scale,
          densityRegime: 'pooled',
          treatmentArm: 'repaired-full-retrieval' as LearnScaleArm,
          comparatorArm: 'keyword' as LearnScaleArm,
        },
        { seed: 20261214, bootstrapDraws: 2000 },
      ),
    );
    const adjustedPs = holmBonferroniAdjustAcrossAllScales(fourScaleComps.map(c => c.mcnemarPValue));
    for (let i = 0; i < fourScaleComps.length; i++) {
      const c = fourScaleComps[i]!;
      const holmP = adjustedPs[i]!;
      results.push({
        pairLabel,
        model: c.model,
        scale: c.scale,
        densityRegime: c.densityRegime,
        treatmentArm: treatArmName,
        comparatorArm: compArmName,
        nPairs: c.nPairs,
        nClusters: c.nClusters,
        treatmentRatePct: r1(c.treatmentRate * 100),
        comparatorRatePct: r1(c.comparatorRate * 100),
        deltaPp: r1(c.deltaRate * 100),
        ci95Pp: c.ci95 ? [r1(c.ci95[0] * 100), r1(c.ci95[1] * 100)] : null,
        mcnemarPValue: r6(c.mcnemarPValue),
        holmAdjustedPValue: r6(holmP),
        casesRecovered: c.casesRecovered,
        casesLost: c.casesLost,
        separatingTaskCount: c.separatingTaskCount,
        oneSided95RegressionUbPct: r1(c.oneSided95RegressionUbRate * 100),
        bothPass: c.bothPass,
        bothFail: c.bothFail,
      });
    }
  }
  return results;
}

const isHist = (taskId: string): boolean => taskById.get(taskId)!.requiredSourceEventIds.length > 0;
const gbrealGraded = (arm: GbrealArm) => (m: EvalSubjectModel, s: HistoryScale) =>
  trialRows.filter(r => r.artifact.model === m && r.gbrainArm === arm && r.artifact.scale === s).map(r => r.graded);
const pr833Graded = (arm: LearnScaleArm) => (m: EvalSubjectModel, s: HistoryScale) =>
  pr833Rows.filter(r => r.graded.model === m && r.graded.arm === arm && r.graded.scale === s).map(r => r.graded);
const gbrealGradedHist = (arm: GbrealArm) => (m: EvalSubjectModel, s: HistoryScale) =>
  trialRows
    .filter(r => r.artifact.model === m && r.gbrainArm === arm && r.artifact.scale === s && isHist(r.artifact.taskId))
    .map(r => r.graded);
const pr833GradedHist = (arm: LearnScaleArm) => (m: EvalSubjectModel, s: HistoryScale) =>
  pr833Rows
    .filter(r => r.graded.model === m && r.graded.arm === arm && r.graded.scale === s && isHist(r.graded.taskId))
    .map(r => r.graded);

const recomputedPaired = {
  queryKeylessVsKeyword: buildPairedFamily(
    'query-keyless_vs_keyword',
    gbrealGraded('gbrain-v060844-query-keyless'),
    gbrealGraded('gbrain-v060844-keyword'),
    'gbrain-v060844-query-keyless',
    'gbrain-v060844-keyword',
  ),
  queryVoyageVsKeyword: buildPairedFamily(
    'query-voyage_vs_keyword',
    gbrealGraded('gbrain-v060844-query-voyage'),
    gbrealGraded('gbrain-v060844-keyword'),
    'gbrain-v060844-query-voyage',
    'gbrain-v060844-keyword',
  ),
  queryVoyageVsQueryKeyless: buildPairedFamily(
    'query-voyage_vs_query-keyless',
    gbrealGraded('gbrain-v060844-query-voyage'),
    gbrealGraded('gbrain-v060844-query-keyless'),
    'gbrain-v060844-query-voyage',
    'gbrain-v060844-query-keyless',
  ),
  queryVoyageVsPr833RepairedFull: buildPairedFamily(
    'query-voyage_vs_pr833-repaired-full',
    gbrealGraded('gbrain-v060844-query-voyage'),
    pr833Graded('repaired-full-retrieval'),
    'gbrain-v060844-query-voyage',
    'pr833-isolated-repaired-full-retrieval',
  ),
  queryKeylessVsPr833RepairedFull: buildPairedFamily(
    'query-keyless_vs_pr833-repaired-full',
    gbrealGraded('gbrain-v060844-query-keyless'),
    pr833Graded('repaired-full-retrieval'),
    'gbrain-v060844-query-keyless',
    'pr833-isolated-repaired-full-retrieval',
  ),
  queryVoyageVsNoMemory: buildPairedFamily(
    'query-voyage_vs_no-memory',
    gbrealGraded('gbrain-v060844-query-voyage'),
    gbrealGraded('no-memory'),
    'gbrain-v060844-query-voyage',
    'no-memory',
  ),
};
assertEq(recomputedPaired, report.pairedComparisons, 'pairedComparisons');

const recomputedPairedHist = {
  queryKeylessVsKeyword: buildPairedFamily(
    'hist_query-keyless_vs_keyword',
    gbrealGradedHist('gbrain-v060844-query-keyless'),
    gbrealGradedHist('gbrain-v060844-keyword'),
    'gbrain-v060844-query-keyless',
    'gbrain-v060844-keyword',
  ),
  queryVoyageVsKeyword: buildPairedFamily(
    'hist_query-voyage_vs_keyword',
    gbrealGradedHist('gbrain-v060844-query-voyage'),
    gbrealGradedHist('gbrain-v060844-keyword'),
    'gbrain-v060844-query-voyage',
    'gbrain-v060844-keyword',
  ),
  queryVoyageVsQueryKeyless: buildPairedFamily(
    'hist_query-voyage_vs_query-keyless',
    gbrealGradedHist('gbrain-v060844-query-voyage'),
    gbrealGradedHist('gbrain-v060844-query-keyless'),
    'gbrain-v060844-query-voyage',
    'gbrain-v060844-query-keyless',
  ),
  queryVoyageVsPr833RepairedFull: buildPairedFamily(
    'hist_query-voyage_vs_pr833-repaired-full',
    gbrealGradedHist('gbrain-v060844-query-voyage'),
    pr833GradedHist('repaired-full-retrieval'),
    'gbrain-v060844-query-voyage',
    'pr833-isolated-repaired-full-retrieval',
  ),
};
assertEq(recomputedPairedHist, report.pairedComparisonsHistoryDependent, 'pairedComparisonsHistoryDependent');

// 7. Irrelevant-control outcome breakdowns parity
const recomputedIrrel = EVAL_SUBJECT_MODELS.flatMap(model =>
  GBREAL_RETRIEVAL_ARMS.flatMap(arm =>
    HISTORY_SCALES.map(scale => {
      const bd = computeIrrelevantControlBreakdown(
        gbrealGraded(arm)(model, scale),
        gbrealGraded('no-memory')(model, scale),
        { model, arm: 'keyword', scale, densityRegime: 'pooled' },
      );
      return { ...bd, arm };
    }),
  ),
);
assertEq(recomputedIrrel, report.irrelevantControlBreakdowns, 'irrelevantControlBreakdowns');

// 8. Condition 4 (#833) 100k numbers directly verified from #833 frozen records
for (const model of EVAL_SUBJECT_MODELS) {
  const sub = pr833Graded('repaired-full-retrieval')(model, 100_000);
  const pass = sub.filter(t => t.passed).length;
  assertEq(
    { passed: pass, n: sub.length, accuracyPct: r1((pass / sub.length) * 100) },
    report.fourConditionsSummary.condition4FrozenPr833Prototype.repairedFullAt100kByModel[model],
    `fourConditionsSummary.condition4.repairedFullAt100k[${model}]`,
  );
}

// 9. Q2 independent temporal-integrity regression check
assertEq(q2Disk.q2Verdict, 'FAIL_TEMPORAL_LEAKS_CONFIRMED', 'q2.q2Verdict');
assertEq(q2Disk.queryUntilLeakProbe.verdict, 'LEAK_CONFIRMED', 'q2.queryUntilLeakProbe.verdict');
assertEq(q2Disk.queryUntilLeakProbe.leakedSupersededByPostCutoffSlug, 'ev-postcut-b79cdc-000004', 'q2.leakedSupersededBy');
assertEq(q2Disk.queryUntilLeakProbe.preCutoffRankWithoutPostCutoff, 3, 'q2.preCutoffRankWithoutPostCutoff');
assertEq(q2Disk.queryUntilLeakProbe.preCutoffRankWithPostCutoff, 9, 'q2.preCutoffRankWithPostCutoff');
assertEq(q2Disk.searchMissingUntilProbe.cliRejectsUntilFlag, true, 'q2.searchMissingUntilProbe.cliRejectsUntilFlag');
assertEq(q2Disk.searchMissingUntilProbe.verdict, 'LEAK_CONFIRMED', 'q2.searchMissingUntilProbe.verdict');

console.log(
  JSON.stringify(
    {
      ok: true,
      recordsSha256: actualSha256,
      trialsVerified: trialRows.length,
      regradedMatches,
      totalLeakageCount: recomputedTotals.totalLeakageCount,
      totalCutoffViolationCount: recomputedTotals.totalCutoffViolationCount,
      totalInfraErrorCount: recomputedTotals.totalInfraErrorCount,
      q2Verdict: q2Disk.q2Verdict,
      tablesVerified: [
        'totals',
        'perModelArmSummary',
        'cellMetricsPooled',
        'cellMetricsByRegime',
        'errorDecomposition2x2 (5 tables)',
        'pairedComparisons (6 families x 12 cells)',
        'pairedComparisonsHistoryDependent (4 families x 12 cells)',
        'irrelevantControlBreakdowns (36 cells)',
        'fourConditionsSummary.condition4 (#833)',
        'q2TemporalRegression',
      ],
    },
    null,
    2,
  ),
);

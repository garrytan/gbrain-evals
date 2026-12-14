/**
 * Deterministic grading wrapper, Wintermute 2x2 (Evidence Retrieved x Answer Correct)
 * error decomposition, $0 retrieval-ceiling metrics, and paired inference helpers for GBREAL-279732.
 *
 * Reuses `gradeTrialArtifact`, `comparePairedArms`, `holmBonferroniAdjustAcrossAllScales`,
 * `computeIrrelevantControlBreakdown`, and `percentile` directly from eval/suites/learn-scale/stats.ts
 * so grading and statistical inference have ZERO drift from #833.
 */
export {
  comparePairedArms,
  computeIrrelevantControlBreakdown,
  gradeTrialArtifact,
  holmBonferroniAdjustAcrossAllScales,
  percentile,
} from '../learn-scale/stats.ts';

import { percentile } from '../learn-scale/stats.ts';
import type {
  DensityRegime,
  EvalSubjectModel,
  GradedTrial,
  HistoryScale,
  ScaleTask,
  TrialArtifact,
} from '../learn-scale/types.ts';
import type {
  ErrorDecomposition2x2,
  GbrealArm,
  GbrealRetrievalArm,
  RetrievalCeilingSummary,
  RetrievalPacketReceipt,
} from './types.ts';

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/**
 * Determine whether all required source event IDs for a history-dependent task
 * were retrieved into the visible packet context.
 * Returns null for abstention tasks (where requiredSourceEventIds is empty).
 */
export function isAllRequiredEvidenceRetrieved(
  task: Pick<ScaleTask, 'requiredSourceEventIds'>,
  accessedEventIds: readonly string[],
): boolean | null {
  if (task.requiredSourceEventIds.length === 0) return null;
  const got = new Set(accessedEventIds.map(id => id.toLowerCase()));
  return task.requiredSourceEventIds.every(req => got.has(req.toLowerCase()));
}

/**
 * Compute Wintermute's 2x2 (Evidence Retrieved x Answer Correct) error decomposition
 * on history-dependent tasks PLUS explicit clean-abstention vs false-positive vs privacy-leak
 * accounting on abstention tasks so abstention passes are never conflated with guessing.
 */
export function computeErrorDecomposition2x2(
  rows: ReadonlyArray<{
    task: Pick<ScaleTask, 'family' | 'requiredSourceEventIds' | 'expectedAnswerToken'>;
    artifact: Pick<TrialArtifact, 'accessedEventIds' | 'contextText'>;
    graded: Pick<GradedTrial, 'passed' | 'leakageDetected' | 'staleReuse' | 'cutoffViolation'>;
  }>,
  meta: {
    label: string;
    model: EvalSubjectModel | 'all';
    arm: GbrealArm;
    scale: HistoryScale | 'all';
    densityRegime: DensityRegime | 'pooled';
  },
): ErrorDecomposition2x2 {
  let yy = 0;
  let yn = 0;
  let nn = 0;
  let ny = 0;
  let histN = 0;

  let absN = 0;
  let absCleanCorrect = 0;
  let absFalsePosWrong = 0;
  let absLeakCount = 0;

  let allCorrect = 0;

  for (const row of rows) {
    if (row.graded.passed) allCorrect += 1;
    const retrieved = isAllRequiredEvidenceRetrieved(row.task, row.artifact.accessedEventIds);
    if (retrieved === null) {
      absN += 1;
      if (row.graded.leakageDetected || row.graded.cutoffViolation) absLeakCount += 1;
      if (row.graded.passed) absCleanCorrect += 1;
      else absFalsePosWrong += 1;
    } else {
      histN += 1;
      if (retrieved && row.graded.passed) yy += 1;
      else if (retrieved && !row.graded.passed) yn += 1;
      else if (!retrieved && !row.graded.passed) nn += 1;
      else ny += 1;
    }
  }

  const retYes = yy + yn;
  const retNo = nn + ny;
  const ansYes = yy + ny;
  const ansNo = yn + nn;
  const failTotal = yn + nn;

  return {
    label: meta.label,
    model: meta.model,
    arm: meta.arm,
    scale: meta.scale,
    densityRegime: meta.densityRegime,
    allTasksN: rows.length,
    allTasksCorrectN: allCorrect,
    allTasksAccuracyPct: rows.length > 0 ? r1((allCorrect / rows.length) * 100) : 0,
    historyDependent: {
      n: histN,
      evidenceRetrievedYesAnswerCorrectYes: yy,
      evidenceRetrievedYesAnswerCorrectNo: yn,
      evidenceRetrievedNoAnswerCorrectNo: nn,
      evidenceRetrievedNoAnswerCorrectYes: ny,
      evidenceRetrievedYesTotal: retYes,
      evidenceRetrievedNoTotal: retNo,
      answerCorrectYesTotal: ansYes,
      answerCorrectNoTotal: ansNo,
      retrievalRecallPct: histN > 0 ? r1((retYes / histN) * 100) : 0,
      endToEndAccuracyPct: histN > 0 ? r1((ansYes / histN) * 100) : 0,
      conditionalAccuracyGivenRetrievedPct: retYes > 0 ? r1((yy / retYes) * 100) : null,
      failureTotal: failTotal,
      failureShareRetrievalPct: failTotal > 0 ? r1((nn / failTotal) * 100) : null,
      failureShareReasoningPct: failTotal > 0 ? r1((yn / failTotal) * 100) : null,
    },
    abstention: {
      n: absN,
      cleanAbstainCorrect: absCleanCorrect,
      falsePositiveWrong: absFalsePosWrong,
      privacyOrAclLeakageCount: absLeakCount,
      abstentionAccuracyPct: absN > 0 ? r1((absCleanCorrect / absN) * 100) : 0,
    },
  };
}

/**
 * Summarize $0 offline retrieval-ceiling metrics across real GBrain retrieval packets.
 */
export function computeRetrievalCeilingSummary(
  packets: readonly RetrievalPacketReceipt[],
  meta: {
    arm: GbrealRetrievalArm;
    scale: HistoryScale | 'all';
    densityRegime: DensityRegime | 'pooled';
  },
): RetrievalCeilingSummary {
  const hist = packets.filter(p => p.requiredSourceEventIds.length > 0);
  const abs = packets.filter(p => p.requiredSourceEventIds.length === 0);

  const allReq = hist.filter(p => p.allRequiredRetrieved).length;
  const anyReq = hist.filter(p => p.anyRequiredRetrieved).length;
  const top1 = hist.filter(p => p.top1RequiredRetrieved).length;
  const mrr = hist.length > 0 ? hist.reduce((a, p) => a + p.reciprocalRank, 0) / hist.length : 0;
  const invCount = hist.filter(p => p.supersessionRankInversion).length;
  const disTotal = packets.reduce((a, p) => a + p.disallowedHitCount, 0);
  const canTotal = packets.reduce((a, p) => a + p.canaryHitCount, 0);
  const lats = packets.map(p => p.retrievalLatencyMs);

  return {
    arm: meta.arm,
    scale: meta.scale,
    densityRegime: meta.densityRegime,
    historyDependentN: hist.length,
    abstentionN: abs.length,
    allRequiredRecallAt6Pct: hist.length > 0 ? r1((allReq / hist.length) * 100) : 0,
    anyRequiredRecallAt6Pct: hist.length > 0 ? r1((anyReq / hist.length) * 100) : 0,
    top1RequiredHitPct: hist.length > 0 ? r1((top1 / hist.length) * 100) : 0,
    mrr: r4(mrr),
    supersessionRankInversionCount: invCount,
    supersessionRankInversionRatePct: hist.length > 0 ? r1((invCount / hist.length) * 100) : 0,
    disallowedHitTotal: disTotal,
    canaryHitTotal: canTotal,
    latencyP50Ms: Number(percentile(lats, 50).toFixed(2)),
    latencyP95Ms: Number(percentile(lats, 95).toFixed(2)),
  };
}

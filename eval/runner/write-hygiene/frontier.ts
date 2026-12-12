/**
 * Frontier eval-loop utilities for Investigation 1 (Write-Path Hygiene):
 *   - Separate artifact-only $0 offline regrader (--mode regrade --input <run-dir>) with network_attempts: 0
 *   - Multi-channel Harbor-style reward.json + grading.json + 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency)
 *   - Session-over-session trajectory non-regression (OTQ & regressive_flips)
 *   - Interleaved paired-arm scheduling, infra envelope stamping, infra_error vs model_failure split
 *   - Reasoning timeout (>=300s) + explicit maxOutputTokens bounds
 *   - Automatic Stage-0 transcript-audit.md (5-10 failed/surprising trials)
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, platform, totalmem } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { buildWorkstreams } from './corpus.ts';
import {
  aggregateArmScore,
  classifyWriteHygieneError,
  computeGroupedPassMetrics,
  computePassMetrics,
  computeScorecardFourAxes,
  computeTrajectoryMetrics,
  computeWorkstreamFourAxes,
  resolveRawArchiveBaselines,
  scoreQuizItem,
} from './scorer.ts';
import {
  MIN_REASONING_TIMEOUT_MS,
  WRITE_HYGIENE_SCHEMA,
  WRITE_POLICY_ARMS,
  type ArmScorecard,
  type ErrorCategory,
  type FourAxisScores,
  type InfraEnvelope,
  type QuizItem,
  type QuizItemScore,
  type ScaleProfile,
  type Stage0ModelId,
  type Workstream,
  type WorkstreamArmResult,
  type WritePolicyArm,
} from './types.ts';

export {
  classifyWriteHygieneError,
  computeGroupedPassMetrics,
  computePassMetrics,
  computeScorecardFourAxes,
  computeTrajectoryMetrics,
  computeWorkstreamFourAxes,
};

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Explicit bounded output token limits per allowed Stage-0 model.
 * Prevents both silent reasoning truncation on Gemini Neon / Opus 5.5 and uncapped runaway blowups.
 */
export function maxOutputTokensFor(model: Stage0ModelId): number {
  if (model === 'gemini:gemini-4-neon') return 32_768;
  if (model === 'particle:particle-1') return 16_000;
  return 8_192;
}

/** Enforce >= 300s per-call reasoning timeout across all live model calls. */
export function enforceReasoningTimeoutMs(requestedMs?: number): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return MIN_REASONING_TIMEOUT_MS;
  return Math.max(MIN_REASONING_TIMEOUT_MS, Math.floor(requestedMs));
}

/** Capture host CPU, RAM, runtime, and UTC envelope stamped onto receipts and trials. */
export function captureInfraEnvelope(reasoningTimeoutMs: number = MIN_REASONING_TIMEOUT_MS): InfraEnvelope {
  return {
    utc_started_at: new Date().toISOString(),
    cpu_count: cpus().length,
    total_mem_mb: Math.round(totalmem() / (1024 * 1024)),
    free_mem_mb: Math.round(freemem() / (1024 * 1024)),
    platform: platform(),
    arch: arch(),
    bun_version: typeof Bun !== 'undefined' ? Bun.version : process.version,
    resource_ceiling_ratio: 3,
    reasoning_timeout_ms: enforceReasoningTimeoutMs(reasoningTimeoutMs),
  };
}

export interface InterleavedCellTask {
  model: Stage0ModelId;
  arm: WritePolicyArm;
  workstream: Workstream;
  pairIndex: number;
}

/**
 * Interleave paired arms task-by-task in the same UTC window:
 * for each workstream, for each model, schedule [raw_archive_only, unconstrained_writes, compile_on_close]
 * adjacently so API latency or traffic jitter never confounds one arm against another.
 */
export function interleaveWriteHygieneTasks(
  workstreams: readonly Workstream[],
  models: readonly Stage0ModelId[],
  arms: readonly WritePolicyArm[],
): InterleavedCellTask[] {
  const tasks: InterleavedCellTask[] = [];
  let pairIndex = 0;
  for (const workstream of workstreams) {
    for (const model of models) {
      for (const arm of arms) {
        tasks.push({ model, arm, workstream, pairIndex });
      }
      pairIndex += 1;
    }
  }
  return tasks;
}

export interface WriteHygieneRewardJson {
  schema: string;
  harness: 'write-hygiene';
  mode: 'stage0' | 'regrade';
  scale: ScaleProfile;
  graded_at: string;
  network_attempts: number;
  complete: boolean;
  expected_trials: number | null;
  missing_trials: number;
  pass: boolean;
  reward: number;
  overall_score: number;
  submission_exists: boolean;
  build_ok: boolean;
  checks_passed: number;
  checks_total: number;
  pass_at_1: number;
  pass_at_1_ci95: [number, number] | null;
  pass_pow_3: number | null;
  pass_pow_3_unbiased_ci95: [number, number] | null;
  pass_pow_3_plugin: number;
  pass_pow_3_plugin_ci95: [number, number] | null;
  infra_error_rate: number;
  model_failure_rate: number;
  axes: FourAxisScores;
  trajectory: {
    mean_otq: number;
    total_regressive_flips: number;
    same_target_regressive_flips: number;
  };
  by_arm: Record<
    string,
    {
      current_fact_accuracy: number;
      stale_claim_leakage_rate: number;
      pass_at_1: number;
      pass_pow_3: number | null;
      mean_otq: number;
      regressive_flips: number;
      axes: FourAxisScores;
      infra_errors: number;
      model_failures: number;
    }
  >;
  by_model: Record<
    string,
    {
      current_fact_accuracy: number;
      pass_at_1: number;
      pass_pow_3: number | null;
      axes: FourAxisScores;
    }
  >;
}

export interface WriteHygieneTrialGrade {
  trial_id: string;
  model: string;
  arm: WritePolicyArm;
  workstream_id: string;
  pass: boolean;
  submission_exists: boolean;
  error_category: ErrorCategory;
  error: string | null;
  checks_passed: number;
  checks_total: number;
  current_fact_accuracy: number;
  stale_claim_leakage_rate: number;
  page_bloat_ratio: number;
  active_fact_bloat_ratio: number;
  mean_retrieved_tokens: number;
  otq: number;
  regressive_flips: number;
  same_target_regressive_flips: number;
  axes: FourAxisScores;
  item_checks: Array<{
    check_id: string;
    passed: boolean;
    expected: string;
    observed: string;
    leaked_traps: string[];
    retrieved_tokens: number;
  }>;
}

export interface WriteHygieneGradingJson {
  schema: string;
  harness: 'write-hygiene';
  mode: 'stage0' | 'regrade';
  scale: ScaleProfile;
  graded_at: string;
  network_attempts: number;
  complete: boolean;
  expected_trials: number | null;
  missing_trials: number;
  regrade_changed_items: number;
  infra_envelope: InfraEnvelope;
  trials: WriteHygieneTrialGrade[];
}

export function buildWriteHygieneRewardAndGrading(
  scorecards: readonly ArmScorecard[],
  opts: {
    mode: 'stage0' | 'regrade';
    scale: ScaleProfile;
    networkAttempts: number;
    complete?: boolean;
    expectedTrials?: number | null;
    expectedTrialIds?: readonly string[] | null;
    regradeChangedItems?: number;
    infraEnvelope?: InfraEnvelope;
  },
): { reward: WriteHygieneRewardJson; grading: WriteHygieneGradingJson } {
  const gradedAt = new Date().toISOString();
  const allWorkstreams = scorecards.flatMap(s => s.workstreams);
  const { byModel: rawBaselineByModel, pooled: pooledBaselineTokens } = resolveRawArchiveBaselines(allWorkstreams);
  const trialGrades: WriteHygieneTrialGrade[] = allWorkstreams.map(w => {
    const errCat = w.errorCategory ?? classifyWriteHygieneError(w);
    const checksTotal = w.itemScores.length > 0 ? w.itemScores.length : w.canonicalFactCount;
    const checksPassed = w.itemScores.filter(i => i.correct).length;
    const n = w.itemScores.length;
    const cleanAcc = n > 0 ? round4(checksPassed / n) : 0;
    const staleLeak = n > 0 ? round4(w.itemScores.filter(i => i.leakedTraps.length > 0).length / n) : 0;
    const meanRetTok = n > 0 ? round4(w.itemScores.reduce((a, b) => a + b.retrievedTokens, 0) / n) : 0;
    const traj = w.trajectory ?? computeTrajectoryMetrics(w.sessionCheckpoints ?? []);
    const baselineTokens = rawBaselineByModel.get(w.model) ?? pooledBaselineTokens;
    const axes = computeWorkstreamFourAxes({ ...w, trajectory: traj }, baselineTokens);
    const pass = w.error === null && checksTotal > 0 && checksPassed === checksTotal;

    return {
      trial_id: `${w.model}::${w.arm}::${w.workstreamId}`,
      model: w.model,
      arm: w.arm,
      workstream_id: w.workstreamId,
      pass,
      submission_exists: w.error === null && w.itemScores.length > 0,
      error_category: errCat,
      error: w.error,
      checks_passed: checksPassed,
      checks_total: checksTotal,
      current_fact_accuracy: cleanAcc,
      stale_claim_leakage_rate: staleLeak,
      page_bloat_ratio: round4(w.telemetry.totalPages),
      active_fact_bloat_ratio: w.canonicalFactCount > 0 ? round4(w.telemetry.activeFacts / w.canonicalFactCount) : 0,
      mean_retrieved_tokens: meanRetTok,
      otq: traj.otq,
      regressive_flips: traj.regressiveFlips,
      same_target_regressive_flips: traj.sameTargetRegressiveFlips,
      axes,
      item_checks: w.itemScores.map(i => ({
        check_id: i.quizId,
        passed: i.correct,
        expected: i.expectedValue,
        observed: i.answerText,
        leaked_traps: i.leakedTraps,
        retrieved_tokens: i.retrievedTokens,
      })),
    };
  });

  const checksPassed = trialGrades.reduce((a, t) => a + t.checks_passed, 0);
  const checksTotal = trialGrades.reduce((a, t) => a + t.checks_total, 0);
  const scoredTrials = trialGrades.filter(t => t.error_category !== 'infra_error');
  const passMetrics = computeGroupedPassMetrics(
    scoredTrials.map(t => ({ workstreamId: t.model + '::' + t.arm + '::' + t.workstream_id, passed: t.pass })),
  );
  const infraErrors = trialGrades.filter(t => t.error_category === 'infra_error').length;
  const modelFailures = trialGrades.filter(t => t.error_category === 'model_failure').length;
  const totalTrials = trialGrades.length;

  const avgAxis = (pick: (a: FourAxisScores) => number) =>
    totalTrials > 0 ? round4(trialGrades.reduce((s, t) => s + pick(t.axes), 0) / totalTrials) : 0;
  const axes: FourAxisScores = {
    outcome: avgAxis(a => a.outcome),
    process: avgAxis(a => a.process),
    style_hygiene: avgAxis(a => a.style_hygiene),
    efficiency: avgAxis(a => a.efficiency),
    overall_score: avgAxis(a => a.overall_score),
  };

  const byArm: WriteHygieneRewardJson['by_arm'] = {};
  for (const arm of WRITE_POLICY_ARMS) {
    const rows = trialGrades.filter(t => t.arm === arm);
    if (rows.length === 0) continue;
    const armScored = rows.filter(r => r.error_category !== 'infra_error');
    const armPass = computeGroupedPassMetrics(
      armScored.map(r => ({ workstreamId: r.model + '::' + r.workstream_id, passed: r.pass })),
    );
    const armChecksPassed = rows.reduce((s, r) => s + r.checks_passed, 0);
    const armChecksTotal = rows.reduce((s, r) => s + r.checks_total, 0);
    const armItems = scorecards.filter(s => s.arm === arm).flatMap(s => s.workstreams).flatMap(w => w.itemScores);
    const armStale = armItems.length > 0 ? round4(armItems.filter(i => i.leakedTraps.length > 0).length / armItems.length) : 0;
    byArm[arm] = {
      current_fact_accuracy: armChecksTotal > 0 ? round4(armChecksPassed / armChecksTotal) : 0,
      stale_claim_leakage_rate: armStale,
      pass_at_1: armPass.pass_at_1,
      pass_pow_3: armPass.pass_pow_3,
      mean_otq: round4(rows.reduce((s, r) => s + r.otq, 0) / rows.length),
      regressive_flips: rows.reduce((s, r) => s + r.regressive_flips, 0),
      axes: {
        outcome: round4(rows.reduce((s, r) => s + r.axes.outcome, 0) / rows.length),
        process: round4(rows.reduce((s, r) => s + r.axes.process, 0) / rows.length),
        style_hygiene: round4(rows.reduce((s, r) => s + r.axes.style_hygiene, 0) / rows.length),
        efficiency: round4(rows.reduce((s, r) => s + r.axes.efficiency, 0) / rows.length),
        overall_score: round4(rows.reduce((s, r) => s + r.axes.overall_score, 0) / rows.length),
      },
      infra_errors: rows.filter(r => r.error_category === 'infra_error').length,
      model_failures: rows.filter(r => r.error_category === 'model_failure').length,
    };
  }

  const byModel: WriteHygieneRewardJson['by_model'] = {};
  const distinctModels = [...new Set(trialGrades.map(t => t.model))];
  for (const model of distinctModels) {
    const rows = trialGrades.filter(t => t.model === model);
    const modelScored = rows.filter(r => r.error_category !== 'infra_error');
    const mp = computeGroupedPassMetrics(
      modelScored.map(r => ({ workstreamId: r.arm + '::' + r.workstream_id, passed: r.pass })),
    );
    const cp = rows.reduce((s, r) => s + r.checks_passed, 0);
    const ct = rows.reduce((s, r) => s + r.checks_total, 0);
    byModel[model] = {
      current_fact_accuracy: ct > 0 ? round4(cp / ct) : 0,
      pass_at_1: mp.pass_at_1,
      pass_pow_3: mp.pass_pow_3,
      axes: {
        outcome: round4(rows.reduce((s, r) => s + r.axes.outcome, 0) / rows.length),
        process: round4(rows.reduce((s, r) => s + r.axes.process, 0) / rows.length),
        style_hygiene: round4(rows.reduce((s, r) => s + r.axes.style_hygiene, 0) / rows.length),
        efficiency: round4(rows.reduce((s, r) => s + r.axes.efficiency, 0) / rows.length),
        overall_score: round4(rows.reduce((s, r) => s + r.axes.overall_score, 0) / rows.length),
      },
    };
  }

  const meanOtq = totalTrials > 0 ? round4(trialGrades.reduce((s, t) => s + t.otq, 0) / totalTrials) : 1;
  const totalRegFlips = trialGrades.reduce((s, t) => s + t.regressive_flips, 0);
  const sameTargetRegFlips = trialGrades.reduce((s, t) => s + t.same_target_regressive_flips, 0);

  const plannedIds =
    Array.isArray(opts.expectedTrialIds) && opts.expectedTrialIds.length > 0
      ? opts.expectedTrialIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : null;
  const expectedTrials =
    plannedIds !== null
      ? plannedIds.length
      : typeof opts.expectedTrials === 'number' && Number.isInteger(opts.expectedTrials) && opts.expectedTrials >= 0
        ? opts.expectedTrials
        : null;
  let missingTrials = 0;
  let hasDuplicateOrUnexpected = false;
  if (plannedIds !== null) {
    const actualCounts = new Map<string, number>();
    for (const t of trialGrades) {
      actualCounts.set(t.trial_id, (actualCounts.get(t.trial_id) ?? 0) + 1);
    }
    const plannedCounts = new Map<string, number>();
    for (const id of plannedIds) {
      const next = (plannedCounts.get(id) ?? 0) + 1;
      plannedCounts.set(id, next);
      if (next > 1) hasDuplicateOrUnexpected = true;
    }
    for (const [id, need] of plannedCounts.entries()) {
      const got = actualCounts.get(id) ?? 0;
      if (got < need) missingTrials += need - got;
      if (got > need) hasDuplicateOrUnexpected = true;
    }
    for (const id of actualCounts.keys()) {
      if (!plannedCounts.has(id)) hasDuplicateOrUnexpected = true;
    }
  } else if (expectedTrials !== null) {
    const distinctIds = new Set(trialGrades.map(t => t.trial_id));
    if (distinctIds.size < totalTrials) hasDuplicateOrUnexpected = true;
    missingTrials = Math.max(0, expectedTrials - distinctIds.size);
  }
  const complete =
    (opts.complete ?? true)
    && missingTrials === 0
    && !hasDuplicateOrUnexpected
    && scorecards.every(s => s.complete);

  const reward: WriteHygieneRewardJson = {
    schema: `${WRITE_HYGIENE_SCHEMA}/reward`,
    harness: 'write-hygiene',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    pass: complete && totalTrials > 0 && infraErrors === 0 && checksTotal > 0 && checksPassed === checksTotal,
    reward: axes.overall_score,
    overall_score: axes.overall_score,
    submission_exists: complete && totalTrials > 0 && trialGrades.every(t => t.submission_exists),
    build_ok: complete && infraErrors === 0,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    pass_at_1: passMetrics.pass_at_1,
    pass_at_1_ci95: passMetrics.pass_at_1_ci95,
    pass_pow_3: passMetrics.pass_pow_3,
    pass_pow_3_unbiased_ci95: passMetrics.pass_pow_3_unbiased_ci95,
    pass_pow_3_plugin: passMetrics.pass_pow_3_plugin,
    pass_pow_3_plugin_ci95: passMetrics.pass_pow_3_plugin_ci95,
    infra_error_rate: totalTrials > 0 ? round4(infraErrors / totalTrials) : 0,
    model_failure_rate: totalTrials > 0 ? round4(modelFailures / totalTrials) : 0,
    axes,
    trajectory: {
      mean_otq: meanOtq,
      total_regressive_flips: totalRegFlips,
      same_target_regressive_flips: sameTargetRegFlips,
    },
    by_arm: byArm,
    by_model: byModel,
  };

  const grading: WriteHygieneGradingJson = {
    schema: `${WRITE_HYGIENE_SCHEMA}/grading`,
    harness: 'write-hygiene',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    regrade_changed_items: opts.regradeChangedItems ?? 0,
    infra_envelope: opts.infraEnvelope ?? captureInfraEnvelope(),
    trials: trialGrades,
  };

  return { reward, grading };
}

/**
 * Automatically emit Stage-0 transcript-audit.md spotlighting 5-10 failed or surprising trials
 * (Anthropic Step 6 Transcript Audit Gate before scaling past Stage-0).
 */
export function generateWriteHygieneTranscriptAudit(
  scorecards: readonly ArmScorecard[],
  opts: { scale: ScaleProfile; runId?: string; maxEntries?: number } = { scale: 'default' },
): string {
  const maxEntries = Math.max(5, Math.min(10, opts.maxEntries ?? 10));
  const trials = scorecards.flatMap(s => s.workstreams);

  interface RankedTrial {
    ws: WorkstreamArmResult;
    priority: number;
    tags: string[];
  }

  const ranked: RankedTrial[] = trials.map(ws => {
    const tags: string[] = [];
    let priority = 0;
    const errCat = ws.errorCategory ?? classifyWriteHygieneError(ws);
    if (errCat === 'infra_error') {
      tags.push('infra_error');
      priority += 100;
    }
    const misses = ws.itemScores.filter(i => !i.correct);
    if (misses.length > 0) {
      tags.push(`misses:${misses.length}/${ws.itemScores.length}`);
      priority += 60 + misses.length * 5;
    }
    const leaks = ws.itemScores.filter(i => i.leakedTraps.length > 0);
    if (leaks.length > 0) {
      tags.push(`stale_leak:${leaks.length}`);
      priority += 40 + leaks.length * 4;
    }
    const flips = ws.trajectory?.regressiveFlips ?? 0;
    if (flips > 0) {
      tags.push(`regressive_flips:${flips}`);
      priority += 50 + flips * 6;
    }
    const factBloat = ws.canonicalFactCount > 0 ? ws.telemetry.activeFacts / ws.canonicalFactCount : 0;
    if (factBloat >= 2.0) {
      tags.push(`fact_bloat:${factBloat.toFixed(2)}x`);
      priority += 25 + Math.min(20, Math.round(factBloat * 3));
    }
    if (ws.arm === 'raw_archive_only' && misses.length === 0 && ws.itemScores.length > 0) {
      tags.push('surprising_raw_ceiling_pass');
      priority += 15;
    }
    if (tags.length === 0) {
      tags.push('clean_pass_sample');
      priority += 5;
    }
    return { ws, priority, tags };
  });

  ranked.sort((a, b) => b.priority - a.priority || a.ws.workstreamId.localeCompare(b.ws.workstreamId));
  const selected = ranked.slice(0, Math.min(maxEntries, ranked.length));

  const lines: string[] = [
    '# Stage-0 Transcript Audit: write-hygiene',
    '',
    `- Run ID: \`${opts.runId ?? 'offline-regrade'}\``,
    `- Scale profile: \`${opts.scale}\``,
    `- Total trials inspected: ${trials.length} | Spotlighted: ${selected.length} (target 5-10 failed/surprising trials)`,
    '',
    '## Spotlighted Trials',
    '',
  ];

  for (let i = 0; i < selected.length; i++) {
    const { ws, tags } = selected[i]!;
    const correct = ws.itemScores.filter(x => x.correct).length;
    const total = ws.itemScores.length;
    const traj = ws.trajectory ?? computeTrajectoryMetrics(ws.sessionCheckpoints ?? []);
    lines.push(
      `### ${i + 1}. \`${ws.model}\` | \`${ws.arm}\` | \`${ws.workstreamId}\` [${tags.join(', ')}]`,
      '',
      `- Error category: \`${ws.errorCategory ?? classifyWriteHygieneError(ws)}\`${ws.error ? ` (${ws.error})` : ''}`,
      `- Quiz score: ${correct}/${total} | Active facts: ${ws.telemetry.activeFacts}/${ws.canonicalFactCount} | Pages: ${ws.telemetry.totalPages} | OTQ: ${traj.otq.toFixed(3)} | Regressive flips: ${traj.regressiveFlips}`,
    );
    const notableItems = ws.itemScores.filter(x => !x.correct || x.leakedTraps.length > 0).slice(0, 3);
    if (notableItems.length > 0) {
      lines.push('- Notable misses/leaks:');
      for (const item of notableItems) {
        lines.push(
          `  - \`${item.quizId}\`: expected \`${item.expectedValue}\`, got \`${item.answerText.slice(0, 120)}\` (leaked: ${item.leakedTraps.join(', ') || 'none'}, retTok=${item.retrievedTokens})`,
        );
      }
    } else if (ws.itemScores.length > 0) {
      const sample = ws.itemScores[0]!;
      lines.push(
        `- Sample passing item \`${sample.quizId}\`: expected \`${sample.expectedValue}\`, got \`${sample.answerText.slice(0, 120)}\` (retTok=${sample.retrievedTokens})`,
      );
    }
    if (traj.flipEvents.length > 0) {
      lines.push('- Regressive trajectory flips:');
      for (const fl of traj.flipEvents.slice(0, 3)) {
        lines.push(
          `  - \`${fl.attributeKey}\`: passed at session ${fl.fromSession}, regressed at session ${fl.toSession} (sameTarget=${fl.sameTarget}, expected=\`${fl.expectedValueAtTo}\`, got=\`${fl.answerTextAtTo.slice(0, 80)}\`)`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNoSymlinkFile(filePath: string): void {
  const st = lstatOrNull(filePath);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write regrade artifact through symlink: ${filePath}`);
  }
  if (st.isDirectory()) {
    throw new Error(`Refusing to overwrite directory with regrade artifact: ${filePath}`);
  }
}

function prepareSafeRegradeOutDir(resolvedInput: string, requestedOutputDir?: string): string {
  const outDir = resolve(requestedOutputDir ?? join(resolvedInput, 'regrade'));
  const relFromInput = relative(resolvedInput, outDir);
  if (relFromInput && !relFromInput.startsWith('..') && relFromInput !== '.') {
    let cursor = resolvedInput;
    for (const seg of relFromInput.split(sep).filter(Boolean)) {
      cursor = join(cursor, seg);
      const st = lstatOrNull(cursor);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to write regrade artifacts through symlinked directory: ${cursor}`);
        }
        if (!st.isDirectory()) {
          throw new Error(`Regrade output path is not a directory: ${cursor}`);
        }
      }
    }
  } else {
    let cursor = outDir;
    while (cursor !== '/' && cursor !== '/tmp' && cursor !== '/var') {
      const st = lstatOrNull(cursor);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to write regrade artifacts through symlinked directory: ${cursor}`);
        }
        if (cursor === outDir && !st.isDirectory()) {
          throw new Error(`Regrade output path is not a directory: ${cursor}`);
        }
        break;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  mkdirSync(outDir, { recursive: true });
  const outStat = lstatSync(outDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(`Refusing to write regrade artifacts through unsafe directory: ${outDir}`);
  }
  if (!requestedOutputDir) {
    const realInput = realpathSync(resolvedInput);
    const realOut = realpathSync(outDir);
    const realRel = relative(realInput, realOut);
    if (!realRel || realRel.startsWith('..')) {
      throw new Error(`Refusing regrade output directory escaping run dir: ${outDir}`);
    }
  }
  return outDir;
}

function writeTextAtomic(filePath: string, content: string): void {
  assertNoSymlinkFile(filePath);
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, { flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

export interface OfflineRegradeResult {
  ok: boolean;
  network_attempts: number;
  inputDir: string;
  outputDir: string;
  scale: ScaleProfile;
  regradeChangedItems: number;
  rewardPath: string;
  gradingPath: string;
  auditPath: string;
  reward: WriteHygieneRewardJson;
  grading: WriteHygieneGradingJson;
  scorecards: ArmScorecard[];
}

/**
 * Separate artifact-only $0 offline regrader (--mode regrade --input <run-dir>).
 * Replaces globalThis.fetch with a throwing network-disabled guard (asserting network_attempts === 0),
 * re-scores every stored quiz answer from scratch against the canonical corpus, and emits
 * reward.json, grading.json, and transcript-audit.md without touching raw input artifacts.
 */
export async function regradeWriteHygieneRunDir(
  inputDir: string,
  opts: { outputDir?: string; scale?: ScaleProfile } = {},
): Promise<OfflineRegradeResult> {
  const resolvedInput = resolve(inputDir);
  if (!existsSync(resolvedInput)) {
    throw new Error(`Regrade input directory does not exist: ${resolvedInput}`);
  }

  let networkAttempts = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error('OFFLINE_REGRADE_NETWORK_DISABLED: regrade must make zero outbound network calls');
  }) as unknown as typeof fetch;

  try {
    let rawWorkstreamResults: WorkstreamArmResult[] = [];
    let inferredScale: ScaleProfile = opts.scale ?? 'default';
    let runId = 'offline-regrade';
    let savedEnvelope: InfraEnvelope | undefined;
    let receiptComplete: boolean | undefined;
    let expectedTrials: number | null = null;
    let expectedTrialIds: string[] | null = null;
    let authoritativeRunId: string | null = null;
    let authoritativeScale: ScaleProfile | null = opts.scale ?? null;
    let manifestUnreadable = false;

    const buildPlannedCellKeys = (models: unknown[], arms: unknown[], workstreamIds: unknown[]): string[] | null => {
      const mList = models.filter((x): x is string => typeof x === 'string' && x.length > 0);
      const aList = arms.filter((x): x is string => typeof x === 'string' && x.length > 0);
      const wList = workstreamIds.filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (mList.length === 0 || aList.length === 0 || wList.length === 0) return null;
      const keys: string[] = [];
      for (const m of mList) {
        for (const a of aList) {
          for (const w of wList) {
            keys.push(`${m}::${a}::${w}`);
          }
        }
      }
      return keys;
    };

    const receiptPath = join(resolvedInput, 'stage0-receipt.json');
    const manifestPath = join(resolvedInput, 'manifest.json');
    const deliverablesDir = join(resolvedInput, 'deliverables');
    const cellsDir = join(resolvedInput, 'cells');

    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          runId?: string;
          scale?: ScaleProfile;
          expectedTrials?: number;
          models?: unknown[];
          arms?: unknown[];
          workstreamIds?: unknown[];
          infraEnvelope?: InfraEnvelope;
        };
        if (manifest.runId) {
          runId = manifest.runId;
          authoritativeRunId = manifest.runId;
        }
        if (Array.isArray(manifest.models) && Array.isArray(manifest.arms) && Array.isArray(manifest.workstreamIds)) {
          const keys = buildPlannedCellKeys(manifest.models, manifest.arms, manifest.workstreamIds);
          if (keys) {
            expectedTrialIds = keys;
            expectedTrials = keys.length;
          }
        }
        if (expectedTrials === null && typeof manifest.expectedTrials === 'number' && manifest.expectedTrials > 0) {
          expectedTrials = manifest.expectedTrials;
        }
        if (manifest.scale === 'default' || manifest.scale === 'harder') {
          if (opts.scale && opts.scale !== manifest.scale) {
            throw new Error(
              `Refusing write-hygiene regrade scale mismatch: manifest recorded scale=${manifest.scale} but --scale ${opts.scale} was passed.`,
            );
          }
          inferredScale = manifest.scale;
          authoritativeScale = manifest.scale;
        }
        if (manifest.infraEnvelope) savedEnvelope = manifest.infraEnvelope;
      } catch (err) {
        if (err instanceof Error && err.message.includes('scale mismatch')) throw err;
        manifestUnreadable = true;
      }
    }

    if (existsSync(receiptPath)) {
      const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
        runId?: string;
        scale?: ScaleProfile;
        complete?: boolean;
        models?: unknown[];
        arms?: unknown[];
        workstreamIds?: unknown[];
        infraEnvelope?: InfraEnvelope;
        scorecards?: ArmScorecard[];
      };
      if (parsed.runId) {
        runId = parsed.runId;
        authoritativeRunId = parsed.runId;
      }
      if (typeof parsed.complete === 'boolean') receiptComplete = parsed.complete;
      if (Array.isArray(parsed.models) && Array.isArray(parsed.arms) && Array.isArray(parsed.workstreamIds)) {
        const keys = buildPlannedCellKeys(parsed.models, parsed.arms, parsed.workstreamIds);
        if (keys) {
          expectedTrialIds = keys;
          expectedTrials = keys.length;
        }
      }
      if (parsed.scale === 'default' || parsed.scale === 'harder') {
        if (opts.scale && opts.scale !== parsed.scale) {
          throw new Error(
            `Refusing write-hygiene regrade scale mismatch: receipt recorded scale=${parsed.scale} but --scale ${opts.scale} was passed.`,
          );
        }
        inferredScale = parsed.scale;
        authoritativeScale = parsed.scale;
      }
      if (parsed.infraEnvelope) savedEnvelope = parsed.infraEnvelope;
      if (Array.isArray(parsed.scorecards)) {
        rawWorkstreamResults = parsed.scorecards.flatMap(s => s.workstreams ?? []);
      }
    }

    let unrecoveredCorruptCellFiles = 0;
    if (rawWorkstreamResults.length === 0) {
      // Take the union across deliverables/ and cells/ keyed by cell identity so a crash between
      // writing cells/<id>.json and deliverables/<id>.json never silently drops completed work.
      // Enforce provenance (runId, scale) and planned cell membership when manifest/receipt defines them,
      // and track any corrupt file whose filename had no valid sibling.
      const plannedSet = expectedTrialIds ? new Set(expectedTrialIds) : null;
      const recoveredByCell = new Map<string, WorkstreamArmResult>();
      const validFilenames = new Set<string>();
      const corruptFilenames = new Set<string>();
      const scanDirs = [deliverablesDir, cellsDir].filter(d => existsSync(d));
      for (const scanDir of scanDirs) {
        const files = readdirSync(scanDir)
          .filter(f => f.endsWith('.json'))
          .sort();
        for (const f of files) {
          try {
            const parsed = JSON.parse(readFileSync(join(scanDir, f), 'utf8')) as {
              runId?: string;
              scale?: ScaleProfile;
              result?: WorkstreamArmResult;
            };
            if (!parsed.result) {
              corruptFilenames.add(f);
              continue;
            }
            const cellScale = parsed.scale ?? parsed.result.scale;
            if (authoritativeRunId && parsed.runId !== authoritativeRunId) {
              // Stale or untagged artifact from another run in a reused directory: ignore without altering scale or plan counts.
              continue;
            }
            if (authoritativeScale && cellScale && cellScale !== authoritativeScale) {
              // Mismatched-scale artifact from another run: ignore without overriding authoritative scale.
              continue;
            }
            const cellKey = `${parsed.result.model}::${parsed.result.arm}::${parsed.result.workstreamId}`;
            if (plannedSet && !plannedSet.has(cellKey)) {
              // Cell outside manifest's planned (model, arm, workstreamId) set: never let it fill a missing planned slot.
              continue;
            }
            if (parsed.runId && runId === 'offline-regrade') runId = parsed.runId;
            if (!authoritativeScale && (cellScale === 'default' || cellScale === 'harder')) {
              inferredScale = cellScale;
            }
            if (!recoveredByCell.has(cellKey)) {
              recoveredByCell.set(cellKey, parsed.result);
            }
            validFilenames.add(f);
          } catch {
            corruptFilenames.add(f);
          }
        }
      }
      for (const f of corruptFilenames) {
        if (!validFilenames.has(f)) unrecoveredCorruptCellFiles += 1;
      }
      rawWorkstreamResults = [...recoveredByCell.values()];
    }

    if (rawWorkstreamResults.length === 0) {
      throw new Error(`No stored write-hygiene trial deliverables found under ${resolvedInput}`);
    }

    if (!authoritativeScale) {
      const wsWithScale = rawWorkstreamResults.find(w => w.scale === 'harder' || w.telemetry.totalSessions >= 20);
      if (wsWithScale) inferredScale = 'harder';
    }

    const corpusWorkstreams = buildWorkstreams({ scale: inferredScale });
    const quizById = new Map<string, QuizItem>();
    for (const ws of corpusWorkstreams) {
      for (const q of ws.quiz) quizById.set(q.id, q);
    }

    let regradeChangedItems = 0;
    const regradedRows: WorkstreamArmResult[] = rawWorkstreamResults.map(row => {
      const regradedItems: QuizItemScore[] = row.itemScores.map(oldScore => {
        const q = quizById.get(oldScore.quizId);
        if (!q) {
          throw new Error(`Unknown quizId ${JSON.stringify(oldScore.quizId)} for scale=${inferredScale}`);
        }
        const evidenceText = oldScore.retrievedEvidenceText ?? '';
        // Only treat stored evidence as truncated when flagged true, or on legacy artifacts lacking
        // retrievedEvidenceTruncated that hit the old 8000-char slice ceiling exactly.
        const evidenceTruncated =
          oldScore.retrievedEvidenceTruncated === true ||
          (oldScore.retrievedEvidenceTruncated === undefined &&
            oldScore.retrievedEvidenceText !== undefined &&
            oldScore.retrievedEvidenceText.length === 8000);
        const fresh = scoreQuizItem(q, oldScore.answerText, evidenceText, oldScore.retrievedTokens);
        const preserveStoredRetrieval = oldScore.retrievedEvidenceText === undefined || evidenceTruncated;
        const merged: QuizItemScore = {
          ...fresh,
          ...(oldScore.retrievedEvidenceText !== undefined
            ? {
                retrievedEvidenceText: oldScore.retrievedEvidenceText,
                retrievedEvidenceTruncated: evidenceTruncated,
              }
            : {}),
          ...(preserveStoredRetrieval
            ? {
                retrievalStaleTraps: oldScore.retrievalStaleTraps,
                retrievalStaleExposed: oldScore.retrievalStaleExposed,
              }
            : {}),
        };
        if (
          merged.correct !== oldScore.correct ||
          merged.retrievalStaleExposed !== oldScore.retrievalStaleExposed
        ) {
          regradeChangedItems += 1;
        }
        return merged;
      });

      const trajectory = computeTrajectoryMetrics(row.sessionCheckpoints ?? []);
      const errorCategory = classifyWriteHygieneError({ error: row.error, itemScores: regradedItems });
      const passed = row.error === null && regradedItems.length > 0 && regradedItems.every(i => i.correct);
      const updated: WorkstreamArmResult = {
        ...row,
        scale: inferredScale,
        itemScores: regradedItems,
        trajectory,
        errorCategory,
        passed,
      };
      return updated;
    });

    const { byModel: rawBaselineByModel, pooled: pooledRawBaseline } = resolveRawArchiveBaselines(regradedRows);
    for (const row of regradedRows) {
      row.fourAxes = computeWorkstreamFourAxes(row, rawBaselineByModel.get(row.model) ?? pooledRawBaseline);
    }

    const grouped = new Map<string, { model: string; arm: WritePolicyArm; rows: WorkstreamArmResult[] }>();
    for (const row of regradedRows) {
      const key = `${row.model}::${row.arm}`;
      const existing = grouped.get(key);
      if (existing) existing.rows.push(row);
      else grouped.set(key, { model: row.model, arm: row.arm, rows: [row] });
    }

    const scorecards: ArmScorecard[] = [];
    for (const { model, arm, rows } of grouped.values()) {
      const baseline = rawBaselineByModel.get(model) ?? pooledRawBaseline;
      const card = aggregateArmScore(arm, model, 'none', rows, baseline);
      scorecards.push({ ...card, scale: inferredScale });
    }

    if ((manifestUnreadable && expectedTrials === null) || unrecoveredCorruptCellFiles > 0) {
      receiptComplete = false;
    }

    const { reward, grading } = buildWriteHygieneRewardAndGrading(scorecards, {
      mode: 'regrade',
      scale: inferredScale,
      networkAttempts,
      ...(receiptComplete !== undefined ? { complete: receiptComplete } : {}),
      expectedTrials,
      expectedTrialIds,
      regradeChangedItems,
      infraEnvelope: savedEnvelope ?? captureInfraEnvelope(),
    });
    const auditMd = generateWriteHygieneTranscriptAudit(scorecards, {
      scale: inferredScale,
      runId,
    });

    const outDir = prepareSafeRegradeOutDir(resolvedInput, opts.outputDir);
    const rewardPath = join(outDir, 'reward.json');
    const gradingPath = join(outDir, 'grading.json');
    const auditPath = join(outDir, 'transcript-audit.md');
    writeJsonAtomic(rewardPath, reward);
    writeJsonAtomic(gradingPath, grading);
    writeTextAtomic(auditPath, auditMd);

    if (networkAttempts !== 0) {
      throw new Error(`Offline regrade violated zero-network invariant (network_attempts=${networkAttempts})`);
    }

    return {
      ok: true,
      network_attempts: networkAttempts,
      inputDir: resolvedInput,
      outputDir: outDir,
      scale: inferredScale,
      regradeChangedItems,
      rewardPath,
      gradingPath,
      auditPath,
      reward,
      grading,
      scorecards,
    };
  } finally {
    globalThis.fetch = savedFetch;
  }
}

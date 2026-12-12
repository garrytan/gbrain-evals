/**
 * Frontier eval-loop utilities for Investigation 2 (Multi-Agent Handoff Bus):
 *   - Separate artifact-only zero-cost offline regrader (--mode regrade --input <run-dir>) with network_attempts: 0
 *   - Multi-channel Harbor-style reward.json + grading.json + 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency)
 *   - Multi-writer conflict/regression checkpoints (par-04-class silent clobber detection)
 *   - Interleaved paired-arm scheduling, infra envelope stamping, infra_error vs model_failure split
 *   - Reasoning timeout (>=300s) + explicit maxOutputTokens bounds
 *   - Automatic Stage-0 transcript-audit.md (5-10 failed/surprising trials)
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, platform, totalmem } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isValidConflictCheckpoint, summarizeClobberSeparation, summarizeToolCallMetrics } from './call-log.ts';
import { getTasksForScale } from './corpus.ts';
import {
  classifyHandoffError,
  computeGroupedHandoffPassMetrics,
  computeTaskFourAxes,
  scoreTaskSubmission,
  summarizeArm,
} from './scorer.ts';
import {
  HANDOFF_ARMS,
  HANDOFF_BUS_SCHEMA,
  MIN_REASONING_TIMEOUT_MS,
  type AllowedStage0Model,
  type ArmSummary,
  type ClobberSeparationSummary,
  type ErrorCategory,
  type FourAxisScores,
  type HandoffArm,
  type HandoffTask,
  type HandoffToolCallSummary,
  type InfraEnvelope,
  type ScaleProfile,
  type Stage0JobRecord,
  type TaskScore,
  type TaskTelemetry,
} from './types.ts';

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Enforce >= 300s per-call reasoning timeout across all live calls. */
export function enforceReasoningTimeoutMs(requestedMs?: number): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return MIN_REASONING_TIMEOUT_MS;
  return Math.max(MIN_REASONING_TIMEOUT_MS, Math.floor(requestedMs));
}

/**
 * Wrap a fetch implementation so live reasoning-model requests without an
 * existing signal always receive an explicit >= 300s AbortSignal timeout and
 * disable Bun's shorter default timeout. Resolves globalThis.fetch dynamically
 * at call time when baseFetch is omitted so installPaidRequestGuard still wraps it.
 */
export function withReasoningTimeoutFetch(
  baseFetch?: typeof fetch,
  requestedTimeoutMs?: number,
): typeof fetch {
  const timeoutMs = enforceReasoningTimeoutMs(requestedTimeoutMs);
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const fn = baseFetch ?? globalThis.fetch;
    if (init?.signal) return fn(input, init);
    return fn(input, {
      ...init,
      timeout: false,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit);
  }) as unknown as typeof fetch;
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

export interface InterleavedHandoffJob {
  writerModel: AllowedStage0Model;
  readerModel: AllowedStage0Model;
  modelPair: string;
  arm: HandoffArm;
  task: HandoffTask;
  pairIndex: number;
}

/**
 * Interleave paired arms task-by-task in the same UTC window (with cold_no_memory dedup per reader/task)
 * so temporal API latency or traffic variance never confounds arm deltas.
 */
export function interleaveHandoffJobs(
  tasks: readonly HandoffTask[],
  modelPairs: ReadonlyArray<{ writerModel: AllowedStage0Model; readerModel: AllowedStage0Model; modelPair: string }>,
  arms: readonly HandoffArm[],
): InterleavedHandoffJob[] {
  const jobs: InterleavedHandoffJob[] = [];
  const seenColdJobs = new Set<string>();
  let pairIndex = 0;

  for (const task of tasks) {
    for (const mp of modelPairs) {
      for (const arm of arms) {
        if (arm === 'cold_no_memory') {
          const coldKey = mp.readerModel + '::' + task.id;
          if (seenColdJobs.has(coldKey)) continue;
          seenColdJobs.add(coldKey);
        }
        jobs.push({
          writerModel: mp.writerModel,
          readerModel: mp.readerModel,
          modelPair: mp.modelPair,
          arm,
          task,
          pairIndex,
        });
      }
      pairIndex += 1;
    }
  }
  return jobs;
}

export interface HandoffRewardJson {
  schema: string;
  harness: 'handoff-bus';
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
  bus_regressive_clobbers: number;
  format_strictness_only_misses: number;
  tool_call_summary: HandoffToolCallSummary;
  clobber_separation: ClobberSeparationSummary;
  axes: FourAxisScores;
  by_arm: Record<
    string,
    {
      pass_rate: number;
      pass_at_1: number;
      pass_pow_3: number | null;
      conflict_preservation_rate: number | null;
      non_clobber_rate: number | null;
      bus_regressive_clobbers: number;
      end_to_end_silent_clobbers: number;
      end_to_end_silent_clobbers_with_clean_storage: number;
      storage_dropped_peer_keys: number;
      storage_overwritten_peer_keys: number;
      storage_omitted_peer_keys: number;
      mean_handoff_input_tokens: number;
      axes: FourAxisScores;
      infra_errors: number;
      model_failures: number;
    }
  >;
  by_model_pair: Record<
    string,
    {
      pass_at_1: number;
      pass_pow_3: number | null;
      axes: FourAxisScores;
      tool_call_summary: HandoffToolCallSummary;
      clobber_separation: ClobberSeparationSummary;
    }
  >;
}

export interface HandoffTrialGrade {
  trial_id: string;
  model_pair: string;
  arm: HandoffArm;
  task_id: string;
  task_kind: string;
  pass: boolean;
  submission_exists: boolean;
  error_category: ErrorCategory;
  error: string | null;
  constraints_satisfied: number;
  constraints_total: number;
  missing_invariants: string[];
  forbidden_violations: string[];
  conflict_preserved: boolean | null;
  silent_clobber: boolean | null;
  format_strictness_only: boolean;
  bus_regressive_clobbers: number;
  storage_dropped_peer_keys: number;
  storage_overwritten_peer_keys: number;
  storage_omitted_peer_keys: number;
  end_to_end_silent_clobber_with_clean_storage: boolean;
  revision_conflicts_seen: number;
  gbrain_activated: boolean;
  handoff_input_tokens: number;
  axes: FourAxisScores;
}

export interface HandoffGradingJson {
  schema: string;
  harness: 'handoff-bus';
  mode: 'stage0' | 'regrade';
  scale: ScaleProfile;
  graded_at: string;
  network_attempts: number;
  complete: boolean;
  expected_trials: number | null;
  missing_trials: number;
  regrade_changed_trials: number;
  truncated_trailing_lines?: number;
  corrupt_json_fallback?: boolean;
  infra_envelope: InfraEnvelope;
  trials: HandoffTrialGrade[];
}

export function buildHandoffRewardAndGrading(
  records: readonly Stage0JobRecord[],
  opts: {
    mode: 'stage0' | 'regrade';
    scale: ScaleProfile;
    networkAttempts: number;
    expectedTrials?: number | null;
    expectedTrialIds?: readonly string[] | null;
    complete?: boolean;
    regradeChangedTrials?: number;
    truncatedTrailingLines?: number;
    corruptJsonFallback?: boolean;
    infraEnvelope?: InfraEnvelope;
  },
): { reward: HandoffRewardJson; grading: HandoffGradingJson } {
  const gradedAt = new Date().toISOString();
  const rawRows = records.filter(r => r.arm === 'raw_transcript_handoff' && r.score.handoffInputTokens > 0);
  const rawMeanTokens = rawRows.length > 0
    ? rawRows.reduce((s, r) => s + r.score.handoffInputTokens, 0) / rawRows.length
    : 6000;

  const trials: HandoffTrialGrade[] = records.map(r => {
    const sc = r.score;
    const errCat = sc.errorCategory ?? classifyHandoffError(sc);
    const axes = computeTaskFourAxes(sc, rawMeanTokens);
    const trialClobber = summarizeClobberSeparation([r], { arm: 'all' });
    return {
      trial_id: r.modelPair + '::' + r.arm + '::' + r.taskId,
      model_pair: r.modelPair,
      arm: r.arm,
      task_id: r.taskId,
      task_kind: sc.taskKind,
      pass: !sc.error && sc.passed,
      submission_exists: r.submission !== null && !sc.error,
      error_category: errCat,
      error: sc.error ?? null,
      constraints_satisfied: sc.constraintsSatisfied,
      constraints_total: sc.constraintsTotal,
      missing_invariants: sc.missingInvariants,
      forbidden_violations: sc.forbiddenViolations,
      conflict_preserved: sc.conflictPreserved,
      silent_clobber: sc.silentClobber,
      format_strictness_only: Boolean(sc.formatStrictnessOnly),
      bus_regressive_clobbers: sc.busRegressiveClobbers ?? 0,
      storage_dropped_peer_keys: trialClobber.droppedPeerKeysTotal,
      storage_overwritten_peer_keys: trialClobber.overwrittenPeerKeysTotal,
      storage_omitted_peer_keys: trialClobber.omittedPeerKeysTotal,
      end_to_end_silent_clobber_with_clean_storage: trialClobber.endToEndSilentClobberWithCleanStorageTrials > 0,
      revision_conflicts_seen: sc.revisionConflictsSeen,
      gbrain_activated: sc.gbrainActivated,
      handoff_input_tokens: sc.handoffInputTokens,
      axes,
    };
  });

  const checksPassed = trials.reduce((s, t) => s + t.constraints_satisfied, 0);
  const checksTotal = trials.reduce((s, t) => s + t.constraints_total, 0);
  const scoredTrials = trials.filter(t => t.error_category !== 'infra_error');
  const pm = computeGroupedHandoffPassMetrics(
    scoredTrials.map(t => ({ taskId: t.model_pair + '::' + t.arm + '::' + t.task_id, passed: t.pass })),
  );
  const total = trials.length;
  const infraErrors = trials.filter(t => t.error_category === 'infra_error').length;
  const modelFailures = trials.filter(t => t.error_category === 'model_failure').length;
  const avgAxis = (pick: (a: FourAxisScores) => number) =>
    total > 0 ? round4(trials.reduce((s, t) => s + pick(t.axes), 0) / total) : 0;

  const axes: FourAxisScores = {
    outcome: avgAxis(a => a.outcome),
    process: avgAxis(a => a.process),
    style_hygiene: avgAxis(a => a.style_hygiene),
    efficiency: avgAxis(a => a.efficiency),
    overall_score: avgAxis(a => a.overall_score),
  };

  const toolCallSummary = summarizeToolCallMetrics(records);
  const clobberSeparation = summarizeClobberSeparation(records);

  const byArm: HandoffRewardJson['by_arm'] = {};
  for (const arm of HANDOFF_ARMS) {
    const armTrials = trials.filter(t => t.arm === arm);
    if (armTrials.length === 0) continue;
    const armSummary = summarizeArm(arm, records.map(r => r.score));
    const armClobber = summarizeClobberSeparation(records, { arm });
    const armScored = armTrials.filter(t => t.error_category !== 'infra_error');
    const apm = computeGroupedHandoffPassMetrics(
      armScored.map(t => ({ taskId: t.model_pair + '::' + t.task_id, passed: t.pass })),
    );
    byArm[arm] = {
      pass_rate: round4(armSummary.passRate),
      pass_at_1: apm.pass_at_1,
      pass_pow_3: apm.pass_pow_3,
      conflict_preservation_rate: armSummary.conflictPreservationRate !== null ? round4(armSummary.conflictPreservationRate) : null,
      non_clobber_rate: armSummary.nonClobberRate !== null ? round4(armSummary.nonClobberRate) : null,
      bus_regressive_clobbers: armTrials.reduce((s, t) => s + t.bus_regressive_clobbers, 0),
      end_to_end_silent_clobbers: armClobber.endToEndSilentClobberTrials,
      end_to_end_silent_clobbers_with_clean_storage: armClobber.endToEndSilentClobberWithCleanStorageTrials,
      storage_dropped_peer_keys: armClobber.droppedPeerKeysTotal,
      storage_overwritten_peer_keys: armClobber.overwrittenPeerKeysTotal,
      storage_omitted_peer_keys: armClobber.omittedPeerKeysTotal,
      mean_handoff_input_tokens: armSummary.meanHandoffInputTokens,
      axes: {
        outcome: round4(armTrials.reduce((s, t) => s + t.axes.outcome, 0) / armTrials.length),
        process: round4(armTrials.reduce((s, t) => s + t.axes.process, 0) / armTrials.length),
        style_hygiene: round4(armTrials.reduce((s, t) => s + t.axes.style_hygiene, 0) / armTrials.length),
        efficiency: round4(armTrials.reduce((s, t) => s + t.axes.efficiency, 0) / armTrials.length),
        overall_score: round4(armTrials.reduce((s, t) => s + t.axes.overall_score, 0) / armTrials.length),
      },
      infra_errors: armTrials.filter(t => t.error_category === 'infra_error').length,
      model_failures: armTrials.filter(t => t.error_category === 'model_failure').length,
    };
  }

  // Reuse deduplicated cold_no_memory rows by (readerModel, taskId) across every writer sharing that reader
  // so by_model_pair scores never depend on writer ordering.
  const coldTrialsByReader = new Map<string, HandoffTrialGrade[]>();
  const readerByPair = new Map<string, string>();
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const tr = trials[i]!;
    readerByPair.set(rec.modelPair, rec.readerModel);
    if (rec.arm === 'cold_no_memory') {
      const list = coldTrialsByReader.get(rec.readerModel) ?? [];
      list.push(tr);
      coldTrialsByReader.set(rec.readerModel, list);
    }
  }

  const byModelPair: HandoffRewardJson['by_model_pair'] = {};
  for (const pair of [...new Set(trials.map(t => t.model_pair))]) {
    const nonColdRows = trials.filter(t => t.model_pair === pair && t.arm !== 'cold_no_memory');
    const ownColdRows = trials.filter(t => t.model_pair === pair && t.arm === 'cold_no_memory');
    const readerModel = readerByPair.get(pair);
    const sharedColdRows = readerModel ? (coldTrialsByReader.get(readerModel) ?? []) : [];
    const seenColdTaskIds = new Set(ownColdRows.map(r => r.task_id));
    const mergedColdRows = [
      ...ownColdRows,
      ...sharedColdRows.filter(r => !seenColdTaskIds.has(r.task_id)),
    ];
    const rows = [...nonColdRows, ...mergedColdRows];
    const pairScored = rows.filter(t => t.error_category !== 'infra_error');
    const mpm = computeGroupedHandoffPassMetrics(
      pairScored.map(r => ({ taskId: r.arm + '::' + r.task_id, passed: r.pass })),
    );
    const pairRecords = records.filter(r => r.modelPair === pair);
    byModelPair[pair] = {
      pass_at_1: mpm.pass_at_1,
      pass_pow_3: mpm.pass_pow_3,
      axes: {
        outcome: round4(rows.reduce((s, r) => s + r.axes.outcome, 0) / rows.length),
        process: round4(rows.reduce((s, r) => s + r.axes.process, 0) / rows.length),
        style_hygiene: round4(rows.reduce((s, r) => s + r.axes.style_hygiene, 0) / rows.length),
        efficiency: round4(rows.reduce((s, r) => s + r.axes.efficiency, 0) / rows.length),
        overall_score: round4(rows.reduce((s, r) => s + r.axes.overall_score, 0) / rows.length),
      },
      tool_call_summary: summarizeToolCallMetrics(pairRecords),
      clobber_separation: summarizeClobberSeparation(pairRecords),
    };
  }

  const plannedIds =
    Array.isArray(opts.expectedTrialIds) && opts.expectedTrialIds.length > 0
      ? opts.expectedTrialIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : null;
  const expectedTrials =
    plannedIds !== null
      ? plannedIds.length
      : typeof opts.expectedTrials === 'number' && Number.isFinite(opts.expectedTrials) && opts.expectedTrials > 0
        ? Math.floor(opts.expectedTrials)
        : null;
  let missingTrials = 0;
  let hasUnexpectedDuplicateOrExtra = false;
  if (plannedIds !== null) {
    const actualCounts = new Map<string, number>();
    for (const t of trials) {
      actualCounts.set(t.trial_id, (actualCounts.get(t.trial_id) ?? 0) + 1);
    }
    const plannedCounts = new Map<string, number>();
    for (const id of plannedIds) {
      plannedCounts.set(id, (plannedCounts.get(id) ?? 0) + 1);
    }
    for (const [id, need] of plannedCounts.entries()) {
      const got = actualCounts.get(id) ?? 0;
      if (got < need) missingTrials += need - got;
      if (got > need) hasUnexpectedDuplicateOrExtra = true;
    }
    for (const id of actualCounts.keys()) {
      if (!plannedCounts.has(id)) hasUnexpectedDuplicateOrExtra = true;
    }
  } else if (expectedTrials !== null) {
    const distinctTrialCount = new Set(trials.map(t => t.trial_id)).size;
    missingTrials = Math.max(0, expectedTrials - distinctTrialCount);
  }
  const complete =
    (opts.complete ?? true)
    && missingTrials === 0
    && !hasUnexpectedDuplicateOrExtra
    && !(opts.truncatedTrailingLines && opts.truncatedTrailingLines > 0)
    && !opts.corruptJsonFallback;

  const reward: HandoffRewardJson = {
    schema: HANDOFF_BUS_SCHEMA + '/reward',
    harness: 'handoff-bus',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    pass: complete && total > 0 && infraErrors === 0 && trials.every(t => t.pass),
    reward: axes.overall_score,
    overall_score: axes.overall_score,
    submission_exists: total > 0 && trials.every(t => t.submission_exists),
    build_ok: infraErrors === 0,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    pass_at_1: pm.pass_at_1,
    pass_at_1_ci95: pm.pass_at_1_ci95,
    pass_pow_3: pm.pass_pow_3,
    pass_pow_3_unbiased_ci95: pm.pass_pow_3_unbiased_ci95,
    pass_pow_3_plugin: pm.pass_pow_3_plugin,
    pass_pow_3_plugin_ci95: pm.pass_pow_3_plugin_ci95,
    infra_error_rate: total > 0 ? round4(infraErrors / total) : 0,
    model_failure_rate: total > 0 ? round4(modelFailures / total) : 0,
    bus_regressive_clobbers: trials.reduce((s, t) => s + t.bus_regressive_clobbers, 0),
    format_strictness_only_misses: trials.filter(t => t.format_strictness_only).length,
    tool_call_summary: toolCallSummary,
    clobber_separation: clobberSeparation,
    axes,
    by_arm: byArm,
    by_model_pair: byModelPair,
  };

  const grading: HandoffGradingJson = {
    schema: HANDOFF_BUS_SCHEMA + '/grading',
    harness: 'handoff-bus',
    mode: opts.mode,
    scale: opts.scale,
    graded_at: gradedAt,
    network_attempts: opts.networkAttempts,
    complete,
    expected_trials: expectedTrials,
    missing_trials: missingTrials,
    regrade_changed_trials: opts.regradeChangedTrials ?? 0,
    ...(opts.truncatedTrailingLines ? { truncated_trailing_lines: opts.truncatedTrailingLines } : {}),
    ...(opts.corruptJsonFallback ? { corrupt_json_fallback: true } : {}),
    infra_envelope: opts.infraEnvelope ?? captureInfraEnvelope(),
    trials,
  };

  return { reward, grading };
}

/**
 * Automatically emit Stage-0 transcript-audit.md spotlighting 5-10 failed or surprising trials.
 */
export function generateHandoffTranscriptAudit(
  records: readonly Stage0JobRecord[],
  opts: { scale: ScaleProfile; runId?: string; maxEntries?: number } = { scale: 'default' },
): string {
  const maxEntries = Math.max(5, Math.min(10, opts.maxEntries ?? 10));

  const ranked = records.map(rec => {
    const sc = rec.score;
    const tags: string[] = [];
    let priority = 0;
    if (sc.error) {
      tags.push('infra_error');
      priority += 100;
    }
    if (sc.silentClobber === true) {
      tags.push('silent_clobber');
      priority += 85;
    }
    if ((sc.busRegressiveClobbers ?? 0) > 0) {
      tags.push('bus_regression_checkpoint:' + sc.busRegressiveClobbers);
      priority += 80;
    }
    if (sc.formatStrictnessOnly) {
      tags.push('format_strictness_only');
      priority += 55;
    }
    if (!sc.passed && rec.arm !== 'cold_no_memory') {
      tags.push('handoff_failure');
      priority += 60;
    }
    if (sc.passed && rec.arm === 'cold_no_memory') {
      tags.push('surprising_cold_ceiling_pass');
      priority += 70;
    }
    if (sc.revisionConflictsSeen >= 2) {
      tags.push('occ_conflicts:' + sc.revisionConflictsSeen);
      priority += 25 + sc.revisionConflictsSeen * 3;
    }
    const totalTurns = rec.stageTraces.reduce((s, t) => s + t.turns, 0);
    if (totalTurns >= 15) {
      tags.push('high_turns:' + totalTurns);
      priority += 20;
    }
    if (tags.length === 0) {
      tags.push(sc.passed ? 'clean_pass_sample' : 'expected_cold_fail');
      priority += sc.passed ? 10 : 1;
    }
    return { rec, priority, tags, totalTurns };
  });

  ranked.sort((a, b) => b.priority - a.priority || a.rec.taskId.localeCompare(b.rec.taskId));
  const selected = ranked.slice(0, Math.min(maxEntries, ranked.length));

  const toolSummary = summarizeToolCallMetrics(records);
  const clobberSep = summarizeClobberSeparation(records);
  const formatToolMap = (m: Record<string, number>): string => {
    const entries = Object.entries(m).filter(([, count]) => count > 0);
    return entries.length > 0 ? entries.map(([k, v]) => k + '=' + v).join(', ') : 'none';
  };
  const coupling = toolSummary.coldReaderCoupling;
  const couplingRateStr = (r: number | null): string => (r === null ? 'unknown' : (r * 100).toFixed(1) + '%');

  const lines: string[] = [
    '# Stage-0 Transcript Audit: handoff-bus',
    '',
    '- Run ID: `' + (opts.runId ?? 'offline-regrade') + '`',
    '- Scale profile: `' + opts.scale + '`',
    '- Total trials inspected: ' + records.length + ' | Spotlighted: ' + selected.length + ' (target 5-10 failed/surprising trials)',
    '',
    '## Clobber Separation (Storage vs End-to-End, gbrain_bus parallel trials)',
    '',
    '- End-to-end silentClobber trials: ' + clobberSep.endToEndSilentClobberTrials + '/' + clobberSep.parallelTrialsTotal
      + ' (clean storage: ' + clobberSep.endToEndSilentClobberWithCleanStorageTrials
      + ', storage loss: ' + clobberSep.endToEndSilentClobberWithStorageLossTrials
      + ', unchecked storage: ' + clobberSep.endToEndSilentClobberWithUncheckedStorageTrials + ')',
    '- Storage busRegressiveClobber checkpoints: ' + clobberSep.busRegressiveClobberCheckpoints + '/' + clobberSep.storageCheckpointsTotal
      + ' across ' + clobberSep.trialsWithBusRegressiveClobber + ' trial(s)'
      + ' (droppedPeerKeys=' + clobberSep.droppedPeerKeysTotal
      + ', overwrittenPeerKeys=' + clobberSep.overwrittenPeerKeysTotal
      + ', omittedPeerKeys=' + clobberSep.omittedPeerKeysTotal + ')',
    '',
    '## Decision-B Tool-Call & Same-Page Coupling Summary (gbrain_bus)',
    '',
  ];

  if (toolSummary.stagesTotal === 0) {
    lines.push('- Tool-call telemetry: no gbrain_bus stages recorded.');
  } else if (toolSummary.stagesWithToolCalls === 0) {
    lines.push(
      '- Tool-call telemetry: unavailable (0/' + toolSummary.stagesTotal
        + ' stages carry sanitized toolCalls; legacy artifact -- same-page coupling is UNKNOWN, not zero).',
    );
  } else {
    if (toolSummary.stagesMissingToolCalls > 0) {
      lines.push(
        '- Tool-call telemetry coverage: partial (' + toolSummary.stagesWithToolCalls + '/' + toolSummary.stagesTotal
          + ' stages carry toolCalls; ' + toolSummary.stagesMissingToolCalls + ' legacy stages missing toolCalls).',
      );
    } else {
      lines.push(
        '- Tool-call telemetry coverage: complete (' + toolSummary.stagesWithToolCalls + '/' + toolSummary.stagesTotal
          + ' stages, ' + toolSummary.totalToolCalls + ' sanitized calls).',
      );
    }
    lines.push(
      '- Exact same-page coupling (all cold readers): ' + coupling.allColdReaders.samePageCoupledStages + '/' + coupling.allColdReaders.stagesWithToolCalls
        + ' (' + couplingRateStr(coupling.allColdReaders.samePageCouplingRate) + ')'
        + ' | final-cold: ' + coupling.finalCold.samePageCoupledStages + '/' + coupling.finalCold.stagesWithToolCalls
        + ' (' + couplingRateStr(coupling.finalCold.samePageCouplingRate) + ')'
        + ' | stage-2: ' + coupling.stage2.samePageCoupledStages + '/' + coupling.stage2.stagesWithToolCalls
        + ' (' + couplingRateStr(coupling.stage2.samePageCouplingRate) + ')',
      '- Cold-reader read scope split: defensibleAvoidableCalls=' + coupling.allColdReaders.defensibleAvoidableCalls
        + ' (recall=' + coupling.allColdReaders.avoidableRecallCalls
        + ', timeline=' + coupling.allColdReaders.avoidableTimelineCalls
        + ', otherExactPage=' + coupling.allColdReaders.avoidableOtherExactPageCalls + ')'
        + ' vs mixedScopeSamePage=' + coupling.allColdReaders.mixedScopeSamePageCalls
        + ', exactPageReads=' + coupling.allColdReaders.exactPageReadCalls
        + ', globalQueryReads=' + coupling.allColdReaders.globalQueryReadCalls
        + ', listOrMetaReads=' + coupling.allColdReaders.listOrMetaReadCalls,
      '- Per-role tool tallies: final-cold [' + formatToolMap(toolSummary.toolCallsByRole['final-cold'])
        + '] | stage-2 [' + formatToolMap(toolSummary.toolCallsByRole['stage-2'])
        + '] | writers [' + formatToolMap(toolSummary.toolCallsByRole.writers) + ']',
      '- Writer split: pageWrites=' + toolSummary.writerSplit.pageWriteCalls
        + ' (' + formatToolMap(toolSummary.writerSplit.pageWritesByTool) + ')'
        + ' vs standaloneWrites=' + toolSummary.writerSplit.standaloneWriteCalls
        + ' (' + formatToolMap(toolSummary.writerSplit.standaloneWritesByTool) + ')'
        + ' | OCC conflicts=' + toolSummary.writerSplit.totalRevisionConflicts
        + ' (' + formatToolMap(toolSummary.writerSplit.revisionConflictsByTool) + ')',
    );
  }

  lines.push('', '## Spotlighted Trials', '');

  for (let i = 0; i < selected.length; i++) {
    const { rec, tags, totalTurns } = selected[i]!;
    const sc = rec.score;
    const trialClobber = summarizeClobberSeparation([rec], { arm: 'all' });
    lines.push(
      '### ' + (i + 1) + '. `' + rec.modelPair + '` | `' + rec.arm + '` | `' + rec.taskId + '` [' + tags.join(', ') + ']',
      '',
      '- Error category: `' + (sc.errorCategory ?? classifyHandoffError(sc)) + '`' + (sc.error ? ' (' + sc.error + ')' : ''),
      '- Invariants: ' + sc.constraintsSatisfied + '/' + sc.constraintsTotal + ' | Passed: ' + sc.passed
        + ' | End-to-end silentClobber: ' + String(sc.silentClobber)
        + ' | Storage busRegressiveClobbers: ' + (sc.busRegressiveClobbers ?? 0)
        + ' (dropped=' + trialClobber.droppedPeerKeysTotal
        + ', overwritten=' + trialClobber.overwrittenPeerKeysTotal
        + ', omitted=' + trialClobber.omittedPeerKeysTotal + ')'
        + ' | Format-strictness only: ' + String(Boolean(sc.formatStrictnessOnly)),
      '- Bus stats: writes=' + sc.gbrainWriteCalls + ', readerReads=' + sc.gbrainReaderReadCalls + ', occConflicts=' + sc.revisionConflictsSeen + ', handoffTok=' + sc.handoffInputTokens + ', totalTurns=' + totalTurns,
    );
    if (trialClobber.endToEndSilentClobberWithCleanStorageTrials > 0) {
      const finalTrace = rec.stageTraces.find(t => t.stageId === 'final-cold');
      const detail = sc.error
        ? 'trial error recorded after clean storage checkpoint'
        : finalTrace
          ? 'final-cold stopReason=' + finalTrace.stopReason + ' with clean storage checkpoints'
          : 'observed clean storage checkpoints (no bus storage drop/overwrite/omission)';
      lines.push('- Clobber diagnosis: end-to-end silentClobber with clean storage checkpoints (' + detail + ').');
    }
    if (sc.missingInvariants.length > 0) {
      lines.push('- Missing invariants: ' + sc.missingInvariants.slice(0, 3).join('; '));
    }
    if (sc.forbiddenViolations.length > 0) {
      lines.push('- Forbidden violations: ' + sc.forbiddenViolations.slice(0, 3).join('; '));
    }
    if (sc.conflictDiagnostics.length > 0) {
      lines.push('- Conflict diagnostics: ' + sc.conflictDiagnostics.slice(0, 3).join('; '));
    }
    if (Array.isArray(sc.conflictCheckpoints) && sc.conflictCheckpoints.length > 0) {
      const validCps = sc.conflictCheckpoints.filter(isValidConflictCheckpoint);
      const bad = validCps.filter(
        c => c.regressiveClobberDetected || (c.droppedPeerKeys?.length ?? 0) > 0 || (c.overwrittenPeerKeys?.length ?? 0) > 0 || (c.omittedPeerKeys?.length ?? 0) > 0,
      );
      if (bad.length > 0) {
        lines.push(
          '- Storage checkpoint details: '
            + bad
              .map(
                b =>
                  b.stageId
                  + ' dropped=[' + (b.droppedPeerKeys ?? []).join(', ') + ']'
                  + ' overwritten=[' + (b.overwrittenPeerKeys ?? []).join(', ') + ']'
                  + ' omitted=[' + (b.omittedPeerKeys ?? []).join(', ') + ']',
              )
              .join('; '),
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
    throw new Error('Refusing to write regrade artifact through symlink: ' + filePath);
  }
  if (st.isDirectory()) {
    throw new Error('Refusing to overwrite directory with regrade artifact: ' + filePath);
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
          throw new Error('Refusing to write regrade artifacts through symlinked directory: ' + cursor);
        }
        if (!st.isDirectory()) {
          throw new Error('Regrade output path is not a directory: ' + cursor);
        }
      }
    }
  } else {
    let cursor = outDir;
    while (cursor !== '/' && cursor !== '/tmp' && cursor !== '/var') {
      const st = lstatOrNull(cursor);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error('Refusing to write regrade artifacts through symlinked directory: ' + cursor);
        }
        if (cursor === outDir && !st.isDirectory()) {
          throw new Error('Regrade output path is not a directory: ' + cursor);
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
    throw new Error('Refusing to write regrade artifacts through unsafe directory: ' + outDir);
  }
  if (!requestedOutputDir) {
    const realInput = realpathSync(resolvedInput);
    const realOut = realpathSync(outDir);
    const realRel = relative(realInput, realOut);
    if (!realRel || realRel.startsWith('..')) {
      throw new Error('Refusing regrade output directory escaping run dir: ' + outDir);
    }
  }
  return outDir;
}

function writeTextAtomic(filePath: string, content: string): void {
  assertNoSymlinkFile(filePath);
  const tmp = filePath + '.tmp.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8);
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

export interface HandoffOfflineRegradeResult {
  ok: boolean;
  network_attempts: number;
  inputDir: string;
  outputDir: string;
  scale: ScaleProfile;
  regradeChangedTrials: number;
  rewardPath: string;
  gradingPath: string;
  auditPath: string;
  reward: HandoffRewardJson;
  grading: HandoffGradingJson;
  armSummaries: Partial<Record<HandoffArm, ArmSummary>>;
  toolCallSummary: HandoffToolCallSummary;
  clobberSeparation: ClobberSeparationSummary;
}

/**
 * Separate artifact-only zero-cost offline regrader (--mode regrade --input <run-dir>).
 * Installs a throwing network-disabled fetch guard (asserting network_attempts === 0),
 * re-scores every stored HandoffSubmission from scratch against canonical tasks, and writes
 * reward.json, grading.json, and transcript-audit.md without modifying raw deliverables.
 */
export async function regradeHandoffBusRunDir(
  inputDir: string,
  opts: { outputDir?: string; scale?: ScaleProfile; runId?: string } = {},
): Promise<HandoffOfflineRegradeResult> {
  const resolvedInput = resolve(inputDir);
  if (!existsSync(resolvedInput)) {
    throw new Error('Regrade input directory does not exist: ' + resolvedInput);
  }

  let networkAttempts = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error('OFFLINE_REGRADE_NETWORK_DISABLED: regrade must make zero outbound network calls');
  }) as unknown as typeof fetch;

  try {
    let rawRecords: Array<Stage0JobRecord & { scale?: ScaleProfile }> = [];
    let inferredScale: ScaleProfile = opts.scale ?? 'default';
    let scaleFromArtifact = false;
    let runId = opts.runId ?? 'offline-regrade';
    let savedEnvelope: InfraEnvelope | undefined;

    const dirEntries = readdirSync(resolvedInput).sort();
    const manifestCandidates = dirEntries.filter(f => f.startsWith('stage0-') && f.endsWith('.manifest.json'));
    const jsonCandidates = dirEntries.filter(
      f => f.startsWith('stage0-') && f.endsWith('.json') && !f.endsWith('.manifest.json'),
    );
    const jsonlCandidates = dirEntries.filter(f => f.startsWith('stage0-') && f.endsWith('.jsonl'));

    // Resolve one canonical runId across manifest, summary JSON, and incremental JSONL so
    // a reused output directory never silently pairs one run's manifest with another run's records.
    let selectedRunId: string | null = opts.runId ?? null;
    if (!selectedRunId) {
      const discoveredRunIds = new Set<string>();
      for (const f of manifestCandidates) discoveredRunIds.add(f.slice('stage0-'.length, -'.manifest.json'.length));
      for (const f of jsonCandidates) discoveredRunIds.add(f.slice('stage0-'.length, -'.json'.length));
      for (const f of jsonlCandidates) discoveredRunIds.add(f.slice('stage0-'.length, -'.jsonl'.length));
      if (discoveredRunIds.size > 1) {
        throw new Error(
          'Ambiguous handoff-bus run directory ' + resolvedInput + ': found artifacts for multiple runIds ('
          + [...discoveredRunIds].sort().join(', ') + '); pass --run-id <id> to select one.',
        );
      }
      if (discoveredRunIds.size === 1) {
        selectedRunId = [...discoveredRunIds][0]!;
      }
    }

    let expectedTrials: number | null = null;
    let expectedTrialIds: string[] | null = null;
    let manifestUnreadable = false;
    const manifestCandidate = selectedRunId
      ? join(resolvedInput, 'stage0-' + selectedRunId + '.manifest.json')
      : null;
    if (manifestCandidate && existsSync(manifestCandidate)) {
      try {
        const mp = JSON.parse(readFileSync(manifestCandidate, 'utf8')) as {
          runId?: string;
          scale?: ScaleProfile;
          expectedTrials?: number;
          expectedTrialIds?: unknown[];
          infraEnvelope?: InfraEnvelope;
        };
        if (mp.runId) runId = mp.runId;
        if (typeof mp.expectedTrials === 'number' && mp.expectedTrials > 0) {
          expectedTrials = mp.expectedTrials;
        }
        if (Array.isArray(mp.expectedTrialIds) && mp.expectedTrialIds.length > 0) {
          const validIds = mp.expectedTrialIds.filter((s): s is string => typeof s === 'string' && s.length > 0);
          if (validIds.length > 0) expectedTrialIds = validIds;
        }
        if (mp.scale === 'default' || mp.scale === 'harder') {
          scaleFromArtifact = true;
          if (opts.scale && opts.scale !== mp.scale) {
            throw new Error(
              'Refusing handoff-bus regrade scale mismatch: manifest recorded scale=' + mp.scale + ' but --scale ' + opts.scale + ' was passed.',
            );
          }
          inferredScale = mp.scale;
        }
        if (mp.infraEnvelope) savedEnvelope = mp.infraEnvelope;
      } catch (err) {
        if (err instanceof Error && err.message.includes('scale mismatch')) throw err;
        manifestUnreadable = true;
      }
    }

    const jsonCandidate = selectedRunId ? join(resolvedInput, 'stage0-' + selectedRunId + '.json') : null;
    let truncatedTrailingLines = 0;
    let corruptJsonFallback = false;

    if (jsonCandidate && existsSync(jsonCandidate)) {
      try {
        const parsed = JSON.parse(readFileSync(jsonCandidate, 'utf8')) as {
          runId?: string;
          scale?: ScaleProfile;
          infraEnvelope?: InfraEnvelope;
          records?: Stage0JobRecord[];
          expectedTrials?: number;
          expectedTrialIds?: unknown[];
        };
        if (parsed.runId) runId = parsed.runId;
        if (typeof parsed.expectedTrials === 'number' && parsed.expectedTrials > 0) {
          expectedTrials = parsed.expectedTrials;
        }
        if (Array.isArray(parsed.expectedTrialIds) && parsed.expectedTrialIds.length > 0) {
          const validIds = parsed.expectedTrialIds.filter((s): s is string => typeof s === 'string' && s.length > 0);
          if (validIds.length > 0) expectedTrialIds = validIds;
        }
        if (parsed.scale === 'default' || parsed.scale === 'harder') {
          scaleFromArtifact = true;
          if (opts.scale && opts.scale !== parsed.scale) {
            throw new Error(
              'Refusing handoff-bus regrade scale mismatch: artifact recorded scale=' + parsed.scale + ' but --scale ' + opts.scale + ' was passed.',
            );
          }
          inferredScale = parsed.scale;
        }
        if (parsed.infraEnvelope) savedEnvelope = parsed.infraEnvelope;
        if (Array.isArray(parsed.records)) rawRecords = parsed.records;
      } catch (err) {
        if (err instanceof Error && err.message.includes('scale mismatch')) throw err;
        // Tolerate corrupt/half-written stage0-<runId>.json by falling back to incremental JSONL.
        corruptJsonFallback = true;
      }
    }

    const jsonlCandidate = selectedRunId ? join(resolvedInput, 'stage0-' + selectedRunId + '.jsonl') : null;

    if (rawRecords.length === 0 && jsonlCandidate && existsSync(jsonlCandidate)) {
      const lines = readFileSync(jsonlCandidate, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (let idx = 0; idx < lines.length; idx++) {
        try {
          rawRecords.push(JSON.parse(lines[idx]!) as Stage0JobRecord & { scale?: ScaleProfile });
        } catch (err) {
          if (idx === lines.length - 1) {
            // Tolerate one crash-truncated trailing JSONL line during crashed-run regrade.
            truncatedTrailingLines += 1;
          } else {
            throw err;
          }
        }
      }
      const recordScale = rawRecords.find(r => r.scale === 'default' || r.scale === 'harder')?.scale;
      if (recordScale) {
        scaleFromArtifact = true;
        if (opts.scale && opts.scale !== recordScale) {
          throw new Error(
            'Refusing handoff-bus regrade scale mismatch: JSONL artifact recorded scale=' + recordScale + ' but --scale ' + opts.scale + ' was passed.',
          );
        }
        inferredScale = recordScale;
      }
    }

    if (rawRecords.length === 0) {
      throw new Error('No stored handoff-bus trial records found under ' + resolvedInput);
    }

    if (!opts.scale && !scaleFromArtifact) {
      const hasHarderParallel = rawRecords.some(r =>
        r.stageTraces.some(t => t.stageId === 'parallel-c')
        || r.score.handoffInputTokens > 15_000,
      );
      if (hasHarderParallel) inferredScale = 'harder';
    }

    const tasks = getTasksForScale(inferredScale);
    const taskById = new Map(tasks.map(t => [t.id, t]));

    let regradeChangedTrials = 0;
    const regradedRecords: Stage0JobRecord[] = rawRecords.map(rec => {
      const task = taskById.get(rec.taskId);
      if (!task) {
        throw new Error('Unknown handoff-bus taskId ' + JSON.stringify(rec.taskId) + ' for scale=' + inferredScale);
      }
      const old = rec.score;
      const telemetry: TaskTelemetry = {
        arm: rec.arm,
        taskId: rec.taskId,
        taskKind: task.kind,
        stageTraces: rec.stageTraces,
        gbrainWriteCalls: old.gbrainWriteCalls,
        gbrainReadCalls: old.gbrainReadCalls,
        gbrainReaderReadCalls: old.gbrainReaderReadCalls,
        revisionConflictsSeen: old.revisionConflictsSeen,
        handoffInputTokens: old.handoffInputTokens,
        totalInputTokens: old.totalInputTokens,
        totalOutputTokens: old.totalOutputTokens,
        costUsd: old.costUsd,
        ...(old.conflictCheckpoints ? { conflictCheckpoints: old.conflictCheckpoints } : {}),
        ...(old.error ? { error: old.error } : {}),
      };
      const freshScore: TaskScore = scoreTaskSubmission(task, rec.submission, telemetry);
      if (freshScore.passed !== old.passed || freshScore.silentClobber !== old.silentClobber) {
        regradeChangedTrials += 1;
      }
      return { ...rec, score: freshScore };
    });

    const allScores = regradedRecords.map(r => r.score);
    const armSummaries: Partial<Record<HandoffArm, ArmSummary>> = {};
    for (const arm of [...new Set(regradedRecords.map(r => r.arm))]) {
      armSummaries[arm] = summarizeArm(arm, allScores);
    }

    const { reward, grading } = buildHandoffRewardAndGrading(regradedRecords, {
      mode: 'regrade',
      scale: inferredScale,
      networkAttempts,
      expectedTrials,
      expectedTrialIds,
      ...(manifestUnreadable && expectedTrials === null && expectedTrialIds === null ? { complete: false } : {}),
      regradeChangedTrials,
      ...(truncatedTrailingLines > 0 ? { truncatedTrailingLines } : {}),
      ...(corruptJsonFallback ? { corruptJsonFallback: true } : {}),
      infraEnvelope: savedEnvelope ?? captureInfraEnvelope(),
    });
    const auditMd = generateHandoffTranscriptAudit(regradedRecords, {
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
      throw new Error('Offline regrade violated zero-network invariant (network_attempts=' + networkAttempts + ')');
    }

    return {
      ok: true,
      network_attempts: networkAttempts,
      inputDir: resolvedInput,
      outputDir: outDir,
      scale: inferredScale,
      regradeChangedTrials,
      rewardPath,
      gradingPath,
      auditPath,
      reward,
      grading,
      armSummaries,
      toolCallSummary: reward.tool_call_summary,
      clobberSeparation: reward.clobber_separation,
    };
  } finally {
    globalThis.fetch = savedFetch;
  }
}

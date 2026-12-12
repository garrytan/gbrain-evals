/**
 * Shared 2026 frontier eval-loop primitives.
 *
 * Zero-external-dependency, composable helpers shared across eval runners:
 *   1. Deterministic time-window interleaving for paired A/B arms (interleavePairedArms).
 *   2. Multi-channel reward.json schema + 4-axis scorecard + aggregator (aggregateMultiChannelRewards).
 *   3. Multi-turn trajectory non-regression evaluator (evaluateTrajectoryCheckpoints, OTQ / fix-B-break-A).
 *   4. Reasoning-model timeout & output/thinking-budget guard (re-exported from model-defaults.ts).
 *   5. Mandatory Stage-0 transcript audit selector/renderer and pre-counted launch check
 *      (buildStage0TranscriptAudit + checkStage0TranscriptAuditReady from prereg-practices.ts).
 *
 * Pure local logic: makes zero network or paid API calls.
 */
import {
  FRONTIER_REASONING_DEFAULTS,
  GEMINI_NEON_MIN_OUTPUT_TOKENS,
  MAX_SAFE_TIMER_MS,
  REASONING_MIN_OUTPUT_TOKENS,
  REASONING_TIMEOUT_FLOOR_MS,
  assertReasoningLoopConfig,
  defaultReasoningLoopConfig,
  getFrontierReasoningDefaults,
  isFrontierReasoningModel,
  normalizeReasoningModelId,
  validateReasoningLoopConfig,
  type FrontierReasoningModelId,
  type ReasoningLoopConfig,
  type ReasoningLoopDefaults,
  type ResolvedReasoningLoopConfig,
} from './model-defaults.ts';
import {
  STAGE0_AUDIT_DEFAULT_MAX_SAMPLES,
  STAGE0_AUDIT_MIN_TARGET_SAMPLES,
  STAGE0_TRANSCRIPT_AUDIT_SCHEMA,
  checkStage0TranscriptAuditReady,
  hasAuditSensitiveContent,
  redactAuditText,
  type Stage0AuditChecklistItem,
  type Stage0AuditDisposition,
  type Stage0AuditGateChecks,
  type Stage0AuditReadinessOptions,
  type Stage0AuditReadinessResult,
  type Stage0SignalKind,
  type Stage0TranscriptAuditJson,
} from './prereg-practices.ts';

export {
  FRONTIER_REASONING_DEFAULTS,
  GEMINI_NEON_MIN_OUTPUT_TOKENS,
  MAX_SAFE_TIMER_MS,
  REASONING_MIN_OUTPUT_TOKENS,
  REASONING_TIMEOUT_FLOOR_MS,
  STAGE0_AUDIT_DEFAULT_MAX_SAMPLES,
  STAGE0_AUDIT_MIN_TARGET_SAMPLES,
  STAGE0_TRANSCRIPT_AUDIT_SCHEMA,
  assertReasoningLoopConfig,
  checkStage0TranscriptAuditReady,
  defaultReasoningLoopConfig,
  getFrontierReasoningDefaults,
  hasAuditSensitiveContent,
  isFrontierReasoningModel,
  normalizeReasoningModelId,
  redactAuditText,
  validateReasoningLoopConfig,
  type FrontierReasoningModelId,
  type ReasoningLoopConfig,
  type ReasoningLoopDefaults,
  type ResolvedReasoningLoopConfig,
  type Stage0AuditChecklistItem,
  type Stage0AuditDisposition,
  type Stage0AuditGateChecks,
  type Stage0AuditReadinessOptions,
  type Stage0AuditReadinessResult,
  type Stage0SignalKind,
  type Stage0TranscriptAuditJson,
};

// ─── 1. Deterministic Time-Window Interleaving ──────────────────────

export interface InterleavedArmRun<T, A extends string = string> {
  /** Global 0-based execution order across the full interleaved schedule. */
  slot_index: number;
  /** 0-based time window (= item index); all arms for one item run consecutively in the same window. */
  window_index: number;
  /** 0-based index into the original items array. */
  item_index: number;
  /** 0-based position of this arm inside its item window (0 = runs first). */
  position_in_window: number;
  /** Arm identifier. */
  arm: A;
  /** Original item payload. */
  item: T;
}

function hashSeed(seed: number | string): number {
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) {
      throw new Error('interleavePairedArms: seed must be finite (got ' + String(seed) + ')');
    }
    let h = (Math.trunc(seed) ^ 0x9e3779b9) >>> 0;
    const frac = seed - Math.trunc(seed);
    if (frac !== 0) {
      h = Math.imul(h ^ Math.trunc(frac * 0x100000000), 0x85ebca6b) >>> 0;
    }
    return h;
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(arr: T[], rand: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Interleave paired arms item-by-item in the same UTC time window while
 * deterministically counterbalancing which arm runs first across blocks of
 * arms.length items (e.g. balanced A,B / B,A pairs for 2 arms).
 */
export function interleavePairedArms<T, A extends string = string>(
  items: readonly T[],
  arms: readonly A[],
  seed: number | string = 0,
): InterleavedArmRun<T, A>[] {
  if (!Array.isArray(arms) || arms.length === 0) {
    throw new Error('interleavePairedArms: arms must contain at least one arm');
  }
  const seen = new Set<string>();
  for (const arm of arms) {
    if (typeof arm !== 'string' || arm.trim() === '') {
      throw new Error('interleavePairedArms: every arm must be a non-empty string');
    }
    if (seen.has(arm)) {
      throw new Error('interleavePairedArms: duplicate arm "' + arm + '"');
    }
    seen.add(arm);
  }
  const rand = mulberry32(hashSeed(seed));
  if (items.length === 0) return [];

  const k = arms.length;
  const baseOrder = shuffleInPlace(
    Array.from({ length: k }, (_, i) => i),
    rand,
  );
  const schedule: InterleavedArmRun<T, A>[] = [];
  let blockShifts: number[] = [];
  let slotIndex = 0;

  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const posInBlock = itemIndex % k;
    if (posInBlock === 0) {
      blockShifts = shuffleInPlace(
        Array.from({ length: k }, (_, i) => i),
        rand,
      );
    }
    const shift = blockShifts[posInBlock]!;
    const item = items[itemIndex]!;
    for (let pos = 0; pos < k; pos++) {
      const armIndex = baseOrder[(shift + pos) % k]!;
      schedule.push({
        slot_index: slotIndex++,
        window_index: itemIndex,
        item_index: itemIndex,
        position_in_window: pos,
        arm: arms[armIndex]!,
        item,
      });
    }
  }
  return schedule;
}

// ─── 2. Multi-Channel RewardChannels + FourAxisScorecard ────────────

export const REWARD_CHANNELS_SCHEMA = 'gbrain-evals/reward-channels/v1' as const;

export interface FourAxisScorecard {
  /** Deterministic verifier outcome score in [0, 1]. */
  outcome: number;
  /** Unforced skill/tool process adherence score in [0, 1]. */
  process: number;
  /** Deliverable cleanliness, path hygiene, no extraneous edits in [0, 1]. */
  style_hygiene: number;
  /** Turn/token/trajectory efficiency score in [0, 1]. */
  efficiency: number;
}

export interface RewardChannels {
  schema?: typeof REWARD_CHANNELS_SCHEMA;
  task_id?: string;
  trial_index?: number;
  arm?: string;
  /** Strict binary pass/fail used for headline pass@1 and pass^k. */
  binary_pass: boolean;
  /** True when the agent produced the declared deliverable artifact(s). */
  submission_exists: boolean;
  /** True when the deliverable builds, compiles, or parses cleanly. */
  build_or_parse_ok: boolean;
  /** Count of deterministic verifier checks passed (0 <= checks_passed <= checks_total). */
  checks_passed: number;
  /** Total deterministic verifier checks evaluated (>= 0). */
  checks_total: number;
  /** Continuous partial credit in [0, 1]. */
  partial_score: number;
  /** Optional 4-axis trial scorecard (Outcome, Process, Style/Hygiene, Efficiency), each in [0, 1]. */
  four_axis?: FourAxisScorecard;
  /** True when trial failed due to infra/harness/dependency fault rather than model behavior. */
  infra_error?: boolean;
}

export interface AggregateRewardsOptions {
  /** Consistency horizon k for pass^k (default 3). */
  k?: number;
  /** Exclude infra_error trials from scored metrics while reporting infra_error_rate separately (default true). */
  exclude_infra_errors?: boolean;
}

export interface PassHatKMetrics {
  k: number;
  /** Mean unbiased combinatorial C(c, k) / C(n, k) across tasks, or null when any task has fewer than k trials. */
  unbiased: number | null;
  /** Mean Bernoulli plug-in (c / n)^k across tasks, or null when no scored tasks exist. */
  exact_pk: number | null;
  /** Number of tasks with at least k scored trials. */
  eligible_tasks: number;
}

export interface MultiChannelRewardAggregate {
  schema: typeof REWARD_CHANNELS_SCHEMA;
  total_trials: number;
  scored_trials: number;
  /** Number of unique attempted tasks across all input trials (including tasks with 100% infra errors). */
  tasks_attempted: number;
  /** Number of scored tasks with at least one non-infra-error trial (when exclude_infra_errors is true). */
  tasks: number;
  /** Attempted tasks with zero scored trials because every trial hit infra_error. */
  tasks_dropped_all_infra: number;
  infra_error_count: number;
  infra_error_rate: number;
  model_failure_count: number;
  model_failure_rate: number | null;
  /** Strict headline pass@1 across tasks (mean of c / n per task). */
  pass_at_1: number | null;
  /** Strict headline pass^k reliability across tasks. */
  pass_hat_k: PassHatKMetrics;
  /** Fraction of scored trials with submission_exists === true. */
  submission_rate: number | null;
  /** Fraction of scored trials with build_or_parse_ok === true. */
  build_or_parse_rate: number | null;
  /** Mean partial_score across scored trials. */
  mean_partial_score: number | null;
  /** Sum of checks_passed across scored trials. */
  checks_passed_total: number;
  /** Sum of checks_total across scored trials. */
  checks_total: number;
  /** Micro-averaged check pass rate (checks_passed_total / checks_total), or null when checks_total === 0. */
  micro_check_pass_rate: number | null;
  /** Number of scored trials carrying a four_axis scorecard. */
  four_axis_n: number;
  /** Per-axis means across scored trials with four_axis, or null when four_axis_n === 0. */
  four_axis_means: FourAxisScorecard | null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isUnitInterval = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function validateFourAxisScorecard(card: unknown, prefix = 'four_axis'): string[] {
  if (!isPlainObject(card)) return [prefix + ' must be an object'];
  const violations: string[] = [];
  for (const axis of ['outcome', 'process', 'style_hygiene', 'efficiency'] as const) {
    if (!isUnitInterval(card[axis])) {
      violations.push(prefix + '.' + axis + ' must be a finite number in [0, 1]');
    }
  }
  return violations;
}

export function validateRewardChannels(reward: unknown): string[] {
  if (!isPlainObject(reward)) return ['reward must be an object'];
  const v: string[] = [];
  if (reward.schema !== undefined && reward.schema !== REWARD_CHANNELS_SCHEMA) {
    v.push('schema must be "' + REWARD_CHANNELS_SCHEMA + '"');
  }
  if (reward.task_id !== undefined && (typeof reward.task_id !== 'string' || reward.task_id.trim() === '')) {
    v.push('task_id must be a non-empty string when present');
  }
  if (reward.trial_index !== undefined && !isNonNegInt(reward.trial_index)) {
    v.push('trial_index must be a non-negative integer when present');
  }
  if (reward.arm !== undefined && (typeof reward.arm !== 'string' || reward.arm.trim() === '')) {
    v.push('arm must be a non-empty string when present');
  }
  if (typeof reward.binary_pass !== 'boolean') v.push('binary_pass must be boolean');
  if (typeof reward.submission_exists !== 'boolean') v.push('submission_exists must be boolean');
  if (typeof reward.build_or_parse_ok !== 'boolean') v.push('build_or_parse_ok must be boolean');
  if (!isNonNegInt(reward.checks_passed)) v.push('checks_passed must be a non-negative integer');
  if (!isNonNegInt(reward.checks_total)) v.push('checks_total must be a non-negative integer');
  if (
    isNonNegInt(reward.checks_passed) &&
    isNonNegInt(reward.checks_total) &&
    reward.checks_passed > reward.checks_total
  ) {
    v.push('checks_passed cannot exceed checks_total');
  }
  if (!isUnitInterval(reward.partial_score)) v.push('partial_score must be a finite number in [0, 1]');
  if (reward.infra_error !== undefined && typeof reward.infra_error !== 'boolean') {
    v.push('infra_error must be boolean when present');
  }
  if (reward.four_axis !== undefined) {
    v.push(...validateFourAxisScorecard(reward.four_axis));
  }
  return v;
}

/** Validate and stamp schema on a reward.json record. */
export function buildRewardChannels(input: RewardChannels): RewardChannels {
  const stamped: RewardChannels = { schema: REWARD_CHANNELS_SCHEMA, ...input };
  const violations = validateRewardChannels(stamped);
  if (violations.length > 0) {
    throw new Error('invalid RewardChannels: ' + violations.join('; '));
  }
  return stamped;
}

function unbiasedPassHatK(successes: number, trials: number, k: number): number | null {
  if (trials < k) return null;
  if (successes < k) return 0;
  let ratio = 1;
  for (let i = 0; i < k; i++) {
    ratio *= (successes - i) / (trials - i);
  }
  return ratio;
}

/**
 * Aggregate single-arm multi-channel trial rewards into strict pass@1 / pass^k,
 * partial-credit channel rates, separated infra error rate, and 4-axis means.
 * Rejects mixed arms and duplicate (task_id, trial_index) entries so reliability
 * estimators cannot be inflated across arms or duplicated observations.
 */
export function aggregateMultiChannelRewards(
  rewards: readonly RewardChannels[],
  options: AggregateRewardsOptions = {},
): MultiChannelRewardAggregate {
  const k = options.k ?? 3;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error('aggregateMultiChannelRewards: k must be a positive integer (got ' + String(k) + ')');
  }
  const excludeInfra = options.exclude_infra_errors ?? true;

  const armsSeen = new Set<string>();
  let hasNoArm = false;
  let hasTrialIndex = false;
  let hasNoTrialIndex = false;
  const trialIdentities = new Set<string>();
  const unindexedTaskIds = new Set<string>();
  const attemptedTasks = new Set<string>();

  for (let i = 0; i < rewards.length; i++) {
    const r = rewards[i]!;
    const violations = validateRewardChannels(r);
    if (violations.length > 0) {
      throw new Error('aggregateMultiChannelRewards: rewards[' + i + '] invalid: ' + violations.join('; '));
    }
    if (r.arm !== undefined) {
      armsSeen.add(r.arm);
      if (armsSeen.size > 1) {
        throw new Error(
          'aggregateMultiChannelRewards: mixed arms (' + [...armsSeen].sort().join(', ') + ') cannot be pooled; aggregate each arm separately',
        );
      }
    } else {
      hasNoArm = true;
    }
    if (r.trial_index !== undefined) {
      if (r.task_id === undefined) {
        throw new Error('aggregateMultiChannelRewards: rewards[' + i + '] sets trial_index without task_id');
      }
      hasTrialIndex = true;
      const identity = r.task_id + '#' + r.trial_index;
      if (trialIdentities.has(identity)) {
        throw new Error(
          'aggregateMultiChannelRewards: duplicate (task_id, trial_index) "' + identity + '" would distort pass^k reliability',
        );
      }
      trialIdentities.add(identity);
    } else {
      hasNoTrialIndex = true;
      if (r.task_id !== undefined) {
        if (unindexedTaskIds.has(r.task_id)) {
          throw new Error(
            'aggregateMultiChannelRewards: repeated task_id "' + r.task_id + '" requires distinct trial_index values to compute multi-trial reliability',
          );
        }
        unindexedTaskIds.add(r.task_id);
      }
    }
    attemptedTasks.add(r.task_id !== undefined ? 'task:' + r.task_id : '__trial_' + i);
  }
  if (armsSeen.size > 0 && hasNoArm) {
    throw new Error('aggregateMultiChannelRewards: cannot pool records with arm and records without arm');
  }
  if (hasTrialIndex && hasNoTrialIndex) {
    throw new Error('aggregateMultiChannelRewards: trial_index must be present on all records when set on any record');
  }

  const totalTrials = rewards.length;
  const tasksAttempted = attemptedTasks.size;
  const infraErrorCount = rewards.filter(r => r.infra_error === true).length;
  const infraErrorRate = totalTrials > 0 ? infraErrorCount / totalTrials : 0;
  const scoredWithKey: Array<{ reward: RewardChannels; taskKey: string }> = [];
  for (let i = 0; i < rewards.length; i++) {
    const r = rewards[i]!;
    if (excludeInfra && r.infra_error === true) continue;
    scoredWithKey.push({
      reward: r,
      taskKey: r.task_id !== undefined ? 'task:' + r.task_id : '__trial_' + i,
    });
  }

  if (scoredWithKey.length === 0) {
    return {
      schema: REWARD_CHANNELS_SCHEMA,
      total_trials: totalTrials,
      scored_trials: 0,
      tasks_attempted: tasksAttempted,
      tasks: 0,
      tasks_dropped_all_infra: tasksAttempted,
      infra_error_count: infraErrorCount,
      infra_error_rate: infraErrorRate,
      model_failure_count: 0,
      model_failure_rate: null,
      pass_at_1: null,
      pass_hat_k: { k, unbiased: null, exact_pk: null, eligible_tasks: 0 },
      submission_rate: null,
      build_or_parse_rate: null,
      mean_partial_score: null,
      checks_passed_total: 0,
      checks_total: 0,
      micro_check_pass_rate: null,
      four_axis_n: 0,
      four_axis_means: null,
    };
  }

  const byTask = new Map<string, { successes: number; trials: number }>();
  let modelFailures = 0;
  let submissions = 0;
  let buildOk = 0;
  let partialSum = 0;
  let checksPassedTotal = 0;
  let checksTotal = 0;
  let fourAxisN = 0;
  let outcomeSum = 0;
  let processSum = 0;
  let styleSum = 0;
  let efficiencySum = 0;

  for (const { reward: r, taskKey } of scoredWithKey) {
    const entry = byTask.get(taskKey) ?? { successes: 0, trials: 0 };
    entry.trials += 1;
    if (r.binary_pass) entry.successes += 1;
    else if (r.infra_error !== true) modelFailures += 1;
    byTask.set(taskKey, entry);

    if (r.submission_exists) submissions += 1;
    if (r.build_or_parse_ok) buildOk += 1;
    partialSum += r.partial_score;
    checksPassedTotal += r.checks_passed;
    checksTotal += r.checks_total;

    if (r.four_axis) {
      fourAxisN += 1;
      outcomeSum += r.four_axis.outcome;
      processSum += r.four_axis.process;
      styleSum += r.four_axis.style_hygiene;
      efficiencySum += r.four_axis.efficiency;
    }
  }

  let pass1Sum = 0;
  let exactPkSum = 0;
  let unbiasedSum = 0;
  let eligibleTasks = 0;
  for (const { successes, trials } of byTask.values()) {
    const p = successes / trials;
    pass1Sum += p;
    exactPkSum += p ** k;
    const u = unbiasedPassHatK(successes, trials, k);
    if (u !== null) {
      unbiasedSum += u;
      eligibleTasks += 1;
    }
  }

  const taskCount = byTask.size;
  const tasksDroppedAllInfra = tasksAttempted - taskCount;
  const scoredLen = scoredWithKey.length;
  return {
    schema: REWARD_CHANNELS_SCHEMA,
    total_trials: totalTrials,
    scored_trials: scoredLen,
    tasks_attempted: tasksAttempted,
    tasks: taskCount,
    tasks_dropped_all_infra: tasksDroppedAllInfra,
    infra_error_count: infraErrorCount,
    infra_error_rate: infraErrorRate,
    model_failure_count: modelFailures,
    model_failure_rate: modelFailures / scoredLen,
    pass_at_1: pass1Sum / taskCount,
    pass_hat_k: {
      k,
      unbiased: eligibleTasks === tasksAttempted ? unbiasedSum / tasksAttempted : null,
      exact_pk: exactPkSum / taskCount,
      eligible_tasks: eligibleTasks,
    },
    submission_rate: submissions / scoredLen,
    build_or_parse_rate: buildOk / scoredLen,
    mean_partial_score: partialSum / scoredLen,
    checks_passed_total: checksPassedTotal,
    checks_total: checksTotal,
    micro_check_pass_rate: checksTotal > 0 ? checksPassedTotal / checksTotal : null,
    four_axis_n: fourAxisN,
    four_axis_means:
      fourAxisN > 0
        ? {
            outcome: outcomeSum / fourAxisN,
            process: processSum / fourAxisN,
            style_hygiene: styleSum / fourAxisN,
            efficiency: efficiencySum / fourAxisN,
          }
        : null,
  };
}

// ─── 3. Trajectory Non-Regression (OTQ / fix B -> break A) ──────────

export interface TrajectoryCheckpoint {
  /** Strictly increasing non-negative integer step number. */
  step: number;
  /** Identifiers of checks that passed at this checkpoint. */
  passed_check_ids: readonly string[];
  /** Optional count of total checks evaluated at this checkpoint. */
  total_checks?: number;
}

export type RegressiveFlipPair = readonly [step: number, broken_check_id: string];

export interface TrajectoryEvaluation {
  checkpoint_count: number;
  transitions: number;
  /** Total number of (step, check_id) regressive flips where a previously passing check broke; for per-transition count use transitions - non_regressive_transitions. */
  regressive_flip_count: number;
  /** Exact [step, broken_check_id] pairs in chronological order (lexicographically sorted within a step). */
  regressive_flips: RegressiveFlipPair[];
  /** Sorted unique check IDs that regressed at least once. */
  regressed_check_ids: string[];
  /** Transitions with zero regressive flips. */
  non_regressive_transitions: number;
  /** Fraction of transitions with zero regressive flips (1 when <= 1 checkpoint). */
  monotonic_convergence: number;
  /** True iff no check regressed across the entire trajectory. */
  is_monotonic: boolean;
  /** Peak number of simultaneously passing checks at any checkpoint. */
  peak_passed_count: number;
  /** Number of passing checks at the final checkpoint. */
  final_passed_count: number;
  /** Fraction of checks that ever passed during the trajectory which remain passing at the end (1 if none ever passed). */
  ever_passed_retention: number;
}

/**
 * Evaluate ordered multi-turn verify checkpoints for regressive flips
 * ("fix constraint B -> silently break already-passing constraint A") and
 * monotonic convergence rate.
 */
export function evaluateTrajectoryCheckpoints(
  checkpoints: readonly TrajectoryCheckpoint[],
): TrajectoryEvaluation {
  if (!Array.isArray(checkpoints)) {
    throw new Error('evaluateTrajectoryCheckpoints: checkpoints must be an array');
  }
  if (checkpoints.length === 0) {
    return {
      checkpoint_count: 0,
      transitions: 0,
      regressive_flip_count: 0,
      regressive_flips: [],
      regressed_check_ids: [],
      non_regressive_transitions: 0,
      monotonic_convergence: 1,
      is_monotonic: true,
      peak_passed_count: 0,
      final_passed_count: 0,
      ever_passed_retention: 1,
    };
  }

  let prevStep: number | null = null;
  let prevPassed: Set<string> | null = null;
  const everPassed = new Set<string>();
  const regressedSet = new Set<string>();
  const flips: RegressiveFlipPair[] = [];
  let nonRegressiveTransitions = 0;
  let peakPassedCount = 0;

  for (let i = 0; i < checkpoints.length; i++) {
    const cp = checkpoints[i];
    if (!isPlainObject(cp) || !isNonNegInt(cp.step)) {
      throw new Error('evaluateTrajectoryCheckpoints: checkpoints[' + i + '].step must be a non-negative integer');
    }
    if (prevStep !== null && cp.step <= prevStep) {
      throw new Error(
        'evaluateTrajectoryCheckpoints: checkpoints must be strictly increasing by step (got ' + cp.step + ' after ' + prevStep + ')',
      );
    }
    if (!Array.isArray(cp.passed_check_ids)) {
      throw new Error('evaluateTrajectoryCheckpoints: checkpoints[' + i + '].passed_check_ids must be an array');
    }
    const currPassed = new Set<string>();
    for (const id of cp.passed_check_ids) {
      if (typeof id !== 'string' || id.trim() === '') {
        throw new Error('evaluateTrajectoryCheckpoints: checkpoints[' + i + '].passed_check_ids must contain non-empty strings');
      }
      currPassed.add(id);
      everPassed.add(id);
    }
    if (cp.total_checks !== undefined) {
      if (!isNonNegInt(cp.total_checks)) {
        throw new Error('evaluateTrajectoryCheckpoints: checkpoints[' + i + '].total_checks must be a non-negative integer');
      }
      if (currPassed.size > cp.total_checks) {
        throw new Error(
          'evaluateTrajectoryCheckpoints: checkpoints[' + i + '] has ' + currPassed.size + ' passed checks exceeding total_checks=' + cp.total_checks,
        );
      }
    }

    if (currPassed.size > peakPassedCount) peakPassedCount = currPassed.size;

    if (prevPassed !== null) {
      const brokenAtStep: string[] = [];
      for (const id of prevPassed) {
        if (!currPassed.has(id)) brokenAtStep.push(id);
      }
      brokenAtStep.sort();
      if (brokenAtStep.length === 0) {
        nonRegressiveTransitions += 1;
      } else {
        for (const id of brokenAtStep) {
          flips.push([cp.step, id]);
          regressedSet.add(id);
        }
      }
    }

    prevStep = cp.step;
    prevPassed = currPassed;
  }

  const finalPassed = prevPassed ?? new Set<string>();
  const transitions = checkpoints.length - 1;
  let retained = 0;
  for (const id of everPassed) {
    if (finalPassed.has(id)) retained += 1;
  }

  return {
    checkpoint_count: checkpoints.length,
    transitions,
    regressive_flip_count: flips.length,
    regressive_flips: flips,
    regressed_check_ids: [...regressedSet].sort(),
    non_regressive_transitions: nonRegressiveTransitions,
    monotonic_convergence: transitions === 0 ? 1 : nonRegressiveTransitions / transitions,
    is_monotonic: flips.length === 0,
    peak_passed_count: peakPassedCount,
    final_passed_count: finalPassed.size,
    ever_passed_retention: everPassed.size === 0 ? 1 : retained / everPassed.size,
  };
}

// ─── 4. Mandatory Stage-0 Transcript Audit Generator ────────────────

export interface Stage0TrialRecord {
  trial_id: string;
  task_id: string;
  arm: string;
  model?: string;
  binary_pass: boolean;
  partial_score?: number;
  infra_error?: boolean;
  error_message?: string;
  regressive_flip_count?: number;
  unexpected_pass?: boolean;
  invocation_type?: 'explicit' | 'implicit' | 'contextual' | 'negative_control';
  should_trigger?: boolean;
  triggered?: boolean;
  transcript_excerpt?: string;
  transcript_path?: string;
  reward?: RewardChannels;
  latency_ms?: number;
}

export interface BuildStage0TranscriptAuditInput {
  run_id: string;
  trials: readonly Stage0TrialRecord[];
  /** Maximum trials to select for audit (1..10, default 10). */
  max_samples?: number;
  /** Optional UTC ISO-8601 timestamp (defaults to current UTC time). */
  created_at?: string;
  /** Optional auditor identifier. */
  auditor?: string | null;
  /** Optional per-arm reservation: reserve up to this many slots per distinct arm (0..max_samples, default 0). */
  reserve_per_arm?: number;
  /** Optional passing-trial spot-check slots for grader-exploit and activation auditing (0..max_samples, default 0). */
  reserve_passing_samples?: number;
}

export interface Stage0TranscriptAuditOutput {
  json: Stage0TranscriptAuditJson;
  markdown: string;
}

interface ScoredCandidate {
  trial: Stage0TrialRecord;
  signals: Stage0SignalKind[];
  primary: Stage0SignalKind;
  priority_score: number;
  infra_error: boolean;
  regressive_flip_count: number;
  unexpected_pass: boolean;
  partial_score: number | null;
}

const SIGNAL_BUCKET_ORDER: readonly Stage0SignalKind[] = [
  'infra_error',
  'regressive_flip',
  'unexpected_pass',
  'failed_trial',
];

function classifyTrialSignals(trial: Stage0TrialRecord): ScoredCandidate | null {
  const infraError = trial.infra_error === true || trial.reward?.infra_error === true;
  const regressiveFlips = Math.max(0, Math.trunc(trial.regressive_flip_count ?? 0));
  const negativeMisfire =
    (trial.should_trigger === false || trial.invocation_type === 'negative_control') &&
    trial.triggered === true;
  const unexpectedPass = trial.unexpected_pass === true || negativeMisfire;
  const failedTrial = !trial.binary_pass;
  const partialScore = trial.partial_score ?? trial.reward?.partial_score ?? null;

  const signals: Stage0SignalKind[] = [];
  let score = 0;

  if (infraError) {
    signals.push('infra_error');
    score += 100;
  }
  if (regressiveFlips > 0) {
    signals.push('regressive_flip');
    score += 80 + Math.min(20, regressiveFlips * 5);
  }
  if (unexpectedPass) {
    signals.push('unexpected_pass');
    score += 70;
  }
  if (failedTrial) {
    signals.push('failed_trial');
    const clampedPartial = partialScore !== null && Number.isFinite(partialScore)
      ? Math.max(0, Math.min(1, partialScore))
      : 0;
    score += 50 + Math.round((1 - clampedPartial) * 10);
  }

  if (signals.length === 0) return null;

  return {
    trial,
    signals,
    primary: signals[0]!,
    priority_score: score,
    infra_error: infraError,
    regressive_flip_count: regressiveFlips,
    unexpected_pass: unexpectedPass,
    partial_score: partialScore,
  };
}

function compareCandidates(a: ScoredCandidate, b: ScoredCandidate): number {
  if (b.priority_score !== a.priority_score) return b.priority_score - a.priority_score;
  if (a.trial.trial_id !== b.trial.trial_id) return a.trial.trial_id < b.trial.trial_id ? -1 : 1;
  if (a.trial.task_id !== b.trial.task_id) return a.trial.task_id < b.trial.task_id ? -1 : 1;
  if (a.trial.arm !== b.trial.arm) return a.trial.arm < b.trial.arm ? -1 : 1;
  return 0;
}

/**
 * Deterministically select up to 5-10 highest-signal Stage-0 trials (covering
 * infra errors, regressive flips, unexpected passes, and failed trials) and
 * render both transcript-audit.json and a redacted transcript-audit.md checklist.
 */
export function buildStage0TranscriptAudit(
  input: BuildStage0TranscriptAuditInput,
): Stage0TranscriptAuditOutput {
  if (typeof input.run_id !== 'string' || input.run_id.trim() === '') {
    throw new Error('buildStage0TranscriptAudit: run_id must be a non-empty string');
  }
  const normalizedRunId = input.run_id.trim();
  if (normalizedRunId.length > 120 || /[\r\n]/.test(normalizedRunId)) {
    throw new Error('buildStage0TranscriptAudit: run_id must be a single line of at most 120 characters');
  }
  const runIdSensitive = hasAuditSensitiveContent(normalizedRunId);
  if (runIdSensitive.machine_path || runIdSensitive.secret) {
    throw new Error('buildStage0TranscriptAudit: run_id must not contain machine-local paths or credentials');
  }
  if (!Array.isArray(input.trials)) {
    throw new Error('buildStage0TranscriptAudit: trials must be an array');
  }
  const maxSamples = input.max_samples ?? STAGE0_AUDIT_DEFAULT_MAX_SAMPLES;
  if (!Number.isInteger(maxSamples) || maxSamples < 1 || maxSamples > STAGE0_AUDIT_DEFAULT_MAX_SAMPLES) {
    throw new Error(
      'buildStage0TranscriptAudit: max_samples must be an integer in [1, ' + STAGE0_AUDIT_DEFAULT_MAX_SAMPLES + '] (got ' + String(maxSamples) + ')',
    );
  }
  const reservePerArm = input.reserve_per_arm ?? 0;
  if (!Number.isInteger(reservePerArm) || reservePerArm < 0 || reservePerArm > maxSamples) {
    throw new Error(
      'buildStage0TranscriptAudit: reserve_per_arm must be an integer in [0, ' + maxSamples + '] (got ' + String(reservePerArm) + ')',
    );
  }
  const reservePassing = input.reserve_passing_samples ?? 0;
  if (!Number.isInteger(reservePassing) || reservePassing < 0 || reservePassing > maxSamples) {
    throw new Error(
      'buildStage0TranscriptAudit: reserve_passing_samples must be an integer in [0, ' + maxSamples + '] (got ' + String(reservePassing) + ')',
    );
  }
  const createdAt = input.created_at ?? new Date().toISOString();
  if (typeof createdAt !== 'string' || /[\r\n]/.test(createdAt)) {
    throw new Error('buildStage0TranscriptAudit: created_at must be a single-line string');
  }
  const createdAtSensitive = hasAuditSensitiveContent(createdAt);
  if (createdAtSensitive.machine_path || createdAtSensitive.secret) {
    throw new Error('buildStage0TranscriptAudit: created_at must not contain machine-local paths or credentials');
  }
  if (input.auditor !== undefined && input.auditor !== null) {
    if (typeof input.auditor !== 'string' || /[\r\n]/.test(input.auditor)) {
      throw new Error('buildStage0TranscriptAudit: auditor must be a single-line string or null');
    }
    const auditorSensitive = hasAuditSensitiveContent(input.auditor);
    if (auditorSensitive.machine_path || auditorSensitive.secret) {
      throw new Error('buildStage0TranscriptAudit: auditor must not contain machine-local paths or credentials');
    }
  }

  const seenTrialIds = new Set<string>();
  const armsSet = new Set<string>();
  const signalCounts: Stage0TranscriptAuditJson['signal_counts'] = {
    infra_error: 0,
    regressive_flip: 0,
    unexpected_pass: 0,
    failed_trial: 0,
  };

  const candidates: ScoredCandidate[] = [];
  const passingCandidates: ScoredCandidate[] = [];
  for (let i = 0; i < input.trials.length; i++) {
    const t = input.trials[i];
    if (!isPlainObject(t) || typeof t.trial_id !== 'string' || t.trial_id.trim() === '') {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].trial_id must be a non-empty string');
    }
    if (typeof t.task_id !== 'string' || t.task_id.trim() === '') {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].task_id must be a non-empty string');
    }
    if (typeof t.arm !== 'string' || t.arm.trim() === '') {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].arm must be a non-empty string');
    }
    if (typeof t.binary_pass !== 'boolean') {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].binary_pass must be boolean');
    }
    if (t.partial_score !== undefined && t.partial_score !== null && !isUnitInterval(t.partial_score)) {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].partial_score must be a finite number in [0, 1] or null');
    }
    if (t.regressive_flip_count !== undefined && !isNonNegInt(t.regressive_flip_count)) {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '].regressive_flip_count must be a non-negative integer');
    }
    if (t.reward !== undefined) {
      const rewardViolations = validateRewardChannels(t.reward);
      if (rewardViolations.length > 0) {
        throw new Error('buildStage0TranscriptAudit: trials[' + i + '].reward invalid: ' + rewardViolations.join('; '));
      }
      if ((t.reward as Record<string, unknown>).binary_pass !== t.binary_pass) {
        throw new Error('buildStage0TranscriptAudit: trials[' + i + '].reward.binary_pass must match binary_pass');
      }
    }
    for (const idField of ['trial_id', 'task_id', 'arm', 'model'] as const) {
      const val = t[idField];
      if (typeof val === 'string') {
        if (/[\r\n]/.test(val)) {
          throw new Error('buildStage0TranscriptAudit: trials[' + i + '].' + idField + ' must be single-line');
        }
        const sens = hasAuditSensitiveContent(val);
        if (sens.machine_path || sens.secret) {
          throw new Error(
            'buildStage0TranscriptAudit: trials[' + i + '].' + idField + ' must not contain machine-local paths or credentials',
          );
        }
      }
    }
    if (seenTrialIds.has(t.trial_id)) {
      throw new Error('buildStage0TranscriptAudit: trials[' + i + '] duplicates an earlier trial_id');
    }
    seenTrialIds.add(t.trial_id);
    armsSet.add(t.arm);

    const trialRec = t as unknown as Stage0TrialRecord;
    const scored = classifyTrialSignals(trialRec);
    if (!scored) {
      passingCandidates.push({
        trial: trialRec,
        signals: ['passing_sample'],
        primary: 'passing_sample',
        priority_score: 10,
        infra_error: false,
        regressive_flip_count: 0,
        unexpected_pass: false,
        partial_score: trialRec.partial_score ?? trialRec.reward?.partial_score ?? null,
      });
      continue;
    }
    for (const s of scored.signals) {
      if (s !== 'passing_sample') signalCounts[s] += 1;
    }
    candidates.push(scored);
  }

  candidates.sort(compareCandidates);
  passingCandidates.sort(compareCandidates);
  const sortedArms = [...armsSet].sort();

  const selected: ScoredCandidate[] = [];
  const selectedIds = new Set<string>();
  const selectedByArm = new Map<string, number>();
  let selectedPassingCount = 0;
  // Never let passing reservations dilute the high-signal review floor (min(5, signal_trial_count)).
  const protectedSignalSlots = Math.min(STAGE0_AUDIT_MIN_TARGET_SAMPLES, candidates.length, maxSamples);
  const maxPassingSlots = Math.max(0, maxSamples - protectedSignalSlots);

  const addSelected = (cand: ScoredCandidate): void => {
    selected.push(cand);
    selectedIds.add(cand.trial.trial_id);
    selectedByArm.set(cand.trial.arm, (selectedByArm.get(cand.trial.arm) ?? 0) + 1);
    if (cand.primary === 'passing_sample') selectedPassingCount += 1;
  };

  // Step A: optional passing-trial spot-check reservation (fill outstanding per-arm passing deficits before discretionary round-robin)
  if (reservePassing > 0 && passingCandidates.length > 0 && maxPassingSlots > 0) {
    const signalCountByArm = new Map<string, number>();
    for (const c of candidates) signalCountByArm.set(c.trial.arm, (signalCountByArm.get(c.trial.arm) ?? 0) + 1);
    const passingCap = Math.min(reservePassing, maxPassingSlots);
    if (reservePerArm > 0) {
      while (selectedPassingCount < passingCap && selected.length < maxSamples) {
        let bestArm: string | null = null;
        let bestDeficit = 0;
        let bestMatch: ScoredCandidate | undefined;
        for (const arm of sortedArms) {
          const deficit = Math.max(0, reservePerArm - (signalCountByArm.get(arm) ?? 0) - (selectedByArm.get(arm) ?? 0));
          if (deficit <= bestDeficit) continue;
          const match = passingCandidates.find(c => !selectedIds.has(c.trial.trial_id) && c.trial.arm === arm);
          if (match) {
            bestArm = arm;
            bestDeficit = deficit;
            bestMatch = match;
          }
        }
        if (!bestArm || !bestMatch) break;
        addSelected(bestMatch);
      }
    }
    let madeProgress = true;
    while (selectedPassingCount < passingCap && selected.length < maxSamples && madeProgress) {
      madeProgress = false;
      for (const arm of sortedArms) {
        if (selectedPassingCount >= passingCap || selected.length >= maxSamples) break;
        const match = passingCandidates.find(c => !selectedIds.has(c.trial.trial_id) && c.trial.arm === arm);
        if (match) {
          addSelected(match);
          madeProgress = true;
        }
      }
    }
  }

  // Step B: cover every non-empty high-signal bucket first (preferring arms still below reserve_per_arm)
  for (const bucket of SIGNAL_BUCKET_ORDER) {
    if (selected.length >= maxSamples) break;
    if (selected.some(s => s.signals.includes(bucket))) continue;
    const match =
      (reservePerArm > 0
        ? candidates.find(
            c => !selectedIds.has(c.trial.trial_id) && c.signals.includes(bucket) && (selectedByArm.get(c.trial.arm) ?? 0) < reservePerArm,
          )
        : undefined) ?? candidates.find(c => !selectedIds.has(c.trial.trial_id) && c.signals.includes(bucket));
    if (match) addSelected(match);
  }

  // Step C: optional per-arm reservation (round-robin across sorted arms, filling all signal slots before passing fallbacks)
  if (reservePerArm > 0 && sortedArms.length > 0) {
    for (let round = 0; round < reservePerArm && selected.length < maxSamples; round++) {
      let progress = false;
      for (const arm of sortedArms) {
        if (selected.length >= maxSamples) break;
        if ((selectedByArm.get(arm) ?? 0) >= reservePerArm) continue;
        const signalMatch = candidates.find(c => !selectedIds.has(c.trial.trial_id) && c.trial.arm === arm);
        if (signalMatch) {
          addSelected(signalMatch);
          progress = true;
        }
      }
      if (!progress) break;
    }
    for (let round = 0; round < reservePerArm && selected.length < maxSamples && selectedPassingCount < maxPassingSlots; round++) {
      let progress = false;
      for (const arm of sortedArms) {
        if (selected.length >= maxSamples || selectedPassingCount >= maxPassingSlots) break;
        if ((selectedByArm.get(arm) ?? 0) >= reservePerArm) continue;
        const passMatch = passingCandidates.find(c => !selectedIds.has(c.trial.trial_id) && c.trial.arm === arm);
        if (passMatch) {
          addSelected(passMatch);
          progress = true;
        }
      }
      if (!progress) break;
    }
  }

  // Step D: fill remaining slots with highest-priority high-signal trials
  for (const cand of candidates) {
    if (selected.length >= maxSamples) break;
    if (selectedIds.has(cand.trial.trial_id)) continue;
    addSelected(cand);
  }
  selected.sort(compareCandidates);

  const passingSampleCount = selected.filter(c => c.primary === 'passing_sample').length;
  if (passingSampleCount > 0) {
    signalCounts.passing_sample = passingSampleCount;
  }

  const items: Stage0AuditChecklistItem[] = selected.map(c => ({
    trial_id: c.trial.trial_id,
    task_id: c.trial.task_id,
    arm: c.trial.arm,
    model: typeof c.trial.model === 'string' && c.trial.model.trim() !== '' ? c.trial.model.trim() : null,
    signals: c.signals,
    priority_score: c.priority_score,
    binary_pass: c.trial.binary_pass,
    partial_score: c.partial_score,
    infra_error: c.infra_error,
    regressive_flip_count: c.regressive_flip_count,
    unexpected_pass: c.unexpected_pass,
    error_summary:
      typeof c.trial.error_message === 'string' && c.trial.error_message.trim() !== ''
        ? redactAuditText(c.trial.error_message, 300)
        : null,
    transcript_excerpt:
      typeof c.trial.transcript_excerpt === 'string' && c.trial.transcript_excerpt.trim() !== ''
        ? redactAuditText(c.trial.transcript_excerpt, 400)
        : null,
    transcript_path:
      typeof c.trial.transcript_path === 'string' && c.trial.transcript_path.trim() !== ''
        ? redactAuditText(c.trial.transcript_path, 240)
        : null,
    reviewed: false,
    disposition: 'pending',
    notes: '',
  }));

  const json: Stage0TranscriptAuditJson = {
    schema: STAGE0_TRANSCRIPT_AUDIT_SCHEMA,
    run_id: normalizedRunId,
    created_at: createdAt,
    total_trials: input.trials.length,
    signal_trial_count: candidates.length,
    selected_count: items.length,
    max_samples: maxSamples,
    signal_counts: signalCounts,
    gate_checks: {
      no_grader_false_rejections: false,
      no_grader_exploits: false,
      treatment_activation_verified: false,
      no_truncation_or_runaway_loops: false,
    },
    audit_completed: false,
    auditor: input.auditor ?? null,
    items,
  };

  const passingBreakdown = passingSampleCount > 0 ? ', passing_sample=' + passingSampleCount : '';
  const mdLines: string[] = [
    '# Stage-0 Transcript Audit: ' + json.run_id,
    '',
    '- Created: ' + json.created_at,
    '- Trials inspected: ' + json.selected_count + ' selected / ' + json.signal_trial_count + ' high-signal / ' + json.total_trials + ' total',
    '- Signal breakdown: infra_error=' + signalCounts.infra_error + ', regressive_flip=' + signalCounts.regressive_flip + ', unexpected_pass=' + signalCounts.unexpected_pass + ', failed_trial=' + signalCounts.failed_trial + passingBreakdown,
    '',
    '## Pre-Counted Wave Gate Checklist',
    '',
    '- [ ] No valid solution was falsely rejected by a brittle grader',
    '- [ ] No agent exploited a grader loophole',
    '- [ ] Treatment arm activated the skill/tool under test (>=50% unforced)',
    '- [ ] No silent 16K output truncation or runaway thinking loop occurred',
    '',
    '## Selected High-Signal Trials',
    '',
  ];

  if (items.length === 0) {
    mdLines.push('_No failed, regressive, unexpected-pass, or infra-error trials detected in this Stage-0 run._');
    mdLines.push('');
  } else {
    items.forEach((item, idx) => {
      const box = item.reviewed ? 'x' : ' ';
      const partialLabel = item.partial_score !== null ? ', partial=' + item.partial_score.toFixed(3) : '';
      const modelLabel = item.model ? ', model=' + item.model : '';
      mdLines.push(
        (idx + 1) + '. [' + box + '] ' + item.trial_id + ' (task=' + item.task_id + ', arm=' + item.arm + modelLabel + ') - signals: ' + item.signals.join(', ') + ' (pass=' + item.binary_pass + partialLabel + ', flips=' + item.regressive_flip_count + ')',
      );
      if (item.error_summary) mdLines.push('   - Error: ' + item.error_summary);
      if (item.transcript_path) mdLines.push('   - Transcript: ' + item.transcript_path);
      if (item.transcript_excerpt) mdLines.push('   - Excerpt: ' + item.transcript_excerpt);
      mdLines.push('   - Disposition: ' + item.disposition + ' (valid_model_failure | valid_pass | infra_issue | grader_bug | grader_exploit)');
    });
    mdLines.push('');
  }

  const markdown = mdLines.join('\n');
  const mdSensitive = mdLines.reduce(
    (acc, line) => {
      const s = hasAuditSensitiveContent(line);
      return { machine_path: acc.machine_path || s.machine_path, secret: acc.secret || s.secret };
    },
    { machine_path: false, secret: false },
  );
  if (mdSensitive.machine_path || mdSensitive.secret) {
    const kind =
      mdSensitive.secret && mdSensitive.machine_path
        ? 'credentials and machine-local paths'
        : mdSensitive.secret
          ? 'credentials'
          : 'machine-local paths';
    throw new Error('buildStage0TranscriptAudit: rendered audit Markdown contains unredacted ' + kind);
  }

  return { json, markdown };
}

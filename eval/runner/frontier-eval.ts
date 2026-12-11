/**
 * Shared 2026 frontier eval-loop primitives.
 *
 * Zero-dependency, composable helpers shared across eval runners:
 *   1. Deterministic time-window interleaving for paired A/B arms (interleavePairedArms).
 *   2. Multi-channel reward.json schema + 4-axis scorecard + aggregator (aggregateMultiChannelRewards).
 *   3. Multi-turn trajectory non-regression evaluator (evaluateTrajectoryCheckpoints, OTQ / fix-B-break-A).
 *   4. Reasoning-model timeout & output/thinking-budget guard (FRONTIER_REASONING_DEFAULTS, assertReasoningLoopConfig).
 *   5. Mandatory Stage-0 transcript audit selector/renderer and pre-counted launch check
 *      (buildStage0TranscriptAudit, checkStage0TranscriptAuditReady).
 *
 * Pure local logic: makes zero network or paid API calls.
 */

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
  tasks: number;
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
 * Aggregate multi-channel trial rewards into strict pass@1 / pass^k,
 * partial-credit channel rates, separated infra error rate, and 4-axis means.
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

  for (let i = 0; i < rewards.length; i++) {
    const violations = validateRewardChannels(rewards[i]);
    if (violations.length > 0) {
      throw new Error('aggregateMultiChannelRewards: rewards[' + i + '] invalid: ' + violations.join('; '));
    }
  }

  const totalTrials = rewards.length;
  const infraErrorCount = rewards.filter(r => r.infra_error === true).length;
  const infraErrorRate = totalTrials > 0 ? infraErrorCount / totalTrials : 0;
  const scored = excludeInfra ? rewards.filter(r => r.infra_error !== true) : [...rewards];

  if (scored.length === 0) {
    return {
      schema: REWARD_CHANNELS_SCHEMA,
      total_trials: totalTrials,
      scored_trials: 0,
      tasks: 0,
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

  for (let i = 0; i < scored.length; i++) {
    const r = scored[i]!;
    const taskKey = r.task_id !== undefined ? 'task:' + r.task_id : '__trial_' + i;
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
  return {
    schema: REWARD_CHANNELS_SCHEMA,
    total_trials: totalTrials,
    scored_trials: scored.length,
    tasks: taskCount,
    infra_error_count: infraErrorCount,
    infra_error_rate: infraErrorRate,
    model_failure_count: modelFailures,
    model_failure_rate: modelFailures / scored.length,
    pass_at_1: pass1Sum / taskCount,
    pass_hat_k: {
      k,
      unbiased: eligibleTasks === taskCount ? unbiasedSum / taskCount : null,
      exact_pk: exactPkSum / taskCount,
      eligible_tasks: eligibleTasks,
    },
    submission_rate: submissions / scored.length,
    build_or_parse_rate: buildOk / scored.length,
    mean_partial_score: partialSum / scored.length,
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
  /** Number of step-to-step transitions where a previously passing check flipped to failing. */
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

// ─── 4. Reasoning-Model Loop Guard & Safe Defaults ──────────────────

/** Minimum per-call timeout for frontier reasoning models (300s floor). */
export const REASONING_TIMEOUT_FLOOR_MS = 300_000;

/** Strict minimum output budget above the 16K silent-truncation cliff. */
export const REASONING_MIN_OUTPUT_TOKENS = 20_480;

export type FrontierReasoningModelId =
  | 'claude-opus-5-5'
  | 'gemini-4-neon'
  | 'gemini-4-carbon'
  | 'particle-1';

export interface ReasoningLoopDefaults {
  model: FrontierReasoningModelId;
  /** Safe default per-call timeout in milliseconds (>= 300_000). */
  timeout_ms: number;
  /** Minimum permitted per-call timeout in milliseconds. */
  min_timeout_ms: number;
  /** Safe default max_output_tokens (avoids 16K silent truncation and uncapped 65K+ blowups). */
  max_output_tokens: number;
  /** Minimum permitted max_output_tokens (strictly above 16,384). */
  min_output_tokens: number;
  /** Maximum permitted max_output_tokens to prevent runaway loops. */
  max_output_tokens_ceiling: number;
  /** Safe default explicit thinking_budget in tokens. */
  thinking_budget: number;
  /** Maximum permitted explicit thinking_budget in tokens. */
  thinking_budget_ceiling: number;
}

export const FRONTIER_REASONING_DEFAULTS: Readonly<Record<FrontierReasoningModelId, ReasoningLoopDefaults>> = {
  'claude-opus-5-5': {
    model: 'claude-opus-5-5',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 64_000,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 48_000,
  },
  'gemini-4-neon': {
    model: 'gemini-4-neon',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 49_152,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 32_768,
  },
  'gemini-4-carbon': {
    model: 'gemini-4-carbon',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 49_152,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 32_768,
  },
  'particle-1': {
    model: 'particle-1',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 65_536,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 49_152,
  },
};

export interface ReasoningLoopConfig {
  model: string;
  timeout_ms?: number;
  max_output_tokens?: number;
  thinking_budget?: number;
}

export interface ResolvedReasoningLoopConfig {
  model: string;
  bare_model: string;
  is_reasoning_model: boolean;
  timeout_ms: number;
  max_output_tokens: number;
  thinking_budget: number | null;
}

/** Normalize provider prefixes (anthropic:, google/, openrouter:google/) and trailing -YYYYMMDD dates. */
export function normalizeReasoningModelId(model: string): string {
  return model.trim().toLowerCase().replace(/^(?:[a-z0-9_-]+[:/])+/, '').replace(/-\d{8}$/, '');
}

export function isFrontierReasoningModel(model: string): boolean {
  return normalizeReasoningModelId(model) in FRONTIER_REASONING_DEFAULTS;
}

export function getFrontierReasoningDefaults(model: string): ReasoningLoopDefaults | null {
  const id = normalizeReasoningModelId(model);
  return (FRONTIER_REASONING_DEFAULTS as Record<string, ReasoningLoopDefaults | undefined>)[id] ?? null;
}

/** Validate reasoning-model loop timeouts and explicit output/thinking token bounds. */
export function validateReasoningLoopConfig(config: unknown): string[] {
  if (!isPlainObject(config)) return ['reasoning loop config must be an object'];
  const violations: string[] = [];
  if (typeof config.model !== 'string' || config.model.trim() === '') {
    return ['model must be a non-empty string'];
  }
  const bare = normalizeReasoningModelId(config.model);
  const defaults = getFrontierReasoningDefaults(config.model);

  const timeout = config.timeout_ms;
  const maxOut = config.max_output_tokens;
  const thinking = config.thinking_budget;

  if (defaults) {
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < defaults.min_timeout_ms) {
      violations.push(
        bare + ': timeout_ms must be >= ' + defaults.min_timeout_ms + ' (300s floor for reasoning models; got ' + String(timeout) + ')',
      );
    }
    if (typeof maxOut !== 'number' || !Number.isInteger(maxOut)) {
      violations.push(
        bare + ': max_output_tokens must be an explicit integer in [' + defaults.min_output_tokens + ', ' + defaults.max_output_tokens_ceiling + '] (got ' + String(maxOut) + ')',
      );
    } else if (maxOut < defaults.min_output_tokens) {
      violations.push(
        bare + ': max_output_tokens=' + maxOut + ' is below ' + defaults.min_output_tokens + ' (risks silent 16K truncation)',
      );
    } else if (maxOut > defaults.max_output_tokens_ceiling) {
      violations.push(
        bare + ': max_output_tokens=' + maxOut + ' exceeds ceiling ' + defaults.max_output_tokens_ceiling + ' (risks uncapped runaway loop)',
      );
    }

    if (typeof thinking !== 'number' || !Number.isInteger(thinking) || thinking < 1) {
      violations.push(
        bare + ': thinking_budget must be an explicit positive integer <= ' + defaults.thinking_budget_ceiling + ' (unbounded thinking loops are disallowed; got ' + String(thinking) + ')',
      );
    } else {
      if (thinking > defaults.thinking_budget_ceiling) {
        violations.push(
          bare + ': thinking_budget=' + thinking + ' exceeds ceiling ' + defaults.thinking_budget_ceiling,
        );
      }
      if (typeof maxOut === 'number' && Number.isInteger(maxOut) && thinking >= maxOut) {
        violations.push(
          bare + ': thinking_budget=' + thinking + ' must be strictly less than max_output_tokens=' + maxOut + ' so reasoning cannot starve final output',
        );
      }
    }
    return violations;
  }

  // Non-reasoning models: still enforce explicit valid positive bounds when provided.
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    violations.push(bare + ': timeout_ms must be a finite positive number (got ' + String(timeout) + ')');
  }
  if (typeof maxOut !== 'number' || !Number.isInteger(maxOut) || maxOut < 1) {
    violations.push(bare + ': max_output_tokens must be a positive integer (got ' + String(maxOut) + ')');
  }
  if (thinking !== undefined) {
    if (typeof thinking !== 'number' || !Number.isInteger(thinking) || thinking < 1) {
      violations.push(bare + ': thinking_budget must be a positive integer when set (got ' + String(thinking) + ')');
    } else if (typeof maxOut === 'number' && Number.isInteger(maxOut) && thinking >= maxOut) {
      violations.push(bare + ': thinking_budget=' + thinking + ' must be strictly less than max_output_tokens=' + maxOut);
    }
  }
  return violations;
}

/** Fail-closed guard for reasoning-model runner loops. */
export function assertReasoningLoopConfig(config: ReasoningLoopConfig): ResolvedReasoningLoopConfig {
  const violations = validateReasoningLoopConfig(config);
  if (violations.length > 0) {
    throw new Error('invalid reasoning loop config: ' + violations.join('; '));
  }
  const bare = normalizeReasoningModelId(config.model);
  return {
    model: config.model,
    bare_model: bare,
    is_reasoning_model: isFrontierReasoningModel(config.model),
    timeout_ms: config.timeout_ms!,
    max_output_tokens: config.max_output_tokens!,
    thinking_budget: config.thinking_budget ?? null,
  };
}

// ─── 5. Mandatory Stage-0 Transcript Audit Generator & Launch Check ─

export const STAGE0_TRANSCRIPT_AUDIT_SCHEMA = 'gbrain-evals/stage0-transcript-audit/v1' as const;
export const STAGE0_AUDIT_DEFAULT_MAX_SAMPLES = 10;
export const STAGE0_AUDIT_MIN_TARGET_SAMPLES = 5;

export type Stage0SignalKind =
  | 'infra_error'
  | 'regressive_flip'
  | 'unexpected_pass'
  | 'failed_trial';

export type Stage0AuditDisposition =
  | 'pending'
  | 'grader_bug'
  | 'grader_exploit'
  | 'infra_issue'
  | 'valid_model_failure'
  | 'valid_pass';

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
}

export interface Stage0AuditChecklistItem {
  trial_id: string;
  task_id: string;
  arm: string;
  model: string | null;
  signals: Stage0SignalKind[];
  priority_score: number;
  binary_pass: boolean;
  partial_score: number | null;
  infra_error: boolean;
  regressive_flip_count: number;
  unexpected_pass: boolean;
  error_summary: string | null;
  transcript_excerpt: string | null;
  transcript_path: string | null;
  reviewed: boolean;
  disposition: Stage0AuditDisposition;
  notes: string;
}

export interface Stage0AuditGateChecks {
  no_grader_false_rejections: boolean;
  no_grader_exploits: boolean;
  treatment_activation_verified: boolean;
  no_truncation_or_runaway_loops: boolean;
}

export interface Stage0TranscriptAuditJson {
  schema: typeof STAGE0_TRANSCRIPT_AUDIT_SCHEMA;
  run_id: string;
  created_at: string;
  total_trials: number;
  signal_trial_count: number;
  selected_count: number;
  max_samples: number;
  signal_counts: {
    infra_error: number;
    regressive_flip: number;
    unexpected_pass: number;
    failed_trial: number;
  };
  gate_checks: Stage0AuditGateChecks;
  audit_completed: boolean;
  auditor: string | null;
  items: Stage0AuditChecklistItem[];
}

export interface Stage0TranscriptAuditOutput {
  json: Stage0TranscriptAuditJson;
  markdown: string;
}

const AUDIT_MACHINE_PATH_RE =
  /(?:^|[\s"'=(:,\[])(?:\/home\/[^/\s"']+\/|\/Users\/[^/\s"']+\/|\/root\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|\/workspace\/|~\/\.capy\/|[A-Za-z]:\\Users\\)/;

const REDACT_HOME_UNIX_RE = /\/(?:home|Users)\/[^/\s"'<>]+(?=\/|[\s"'<>]|$)/g;
const REDACT_ROOT_UNIX_RE = /\/root(?=\/|[\s"'<>]|$)/g;
const REDACT_TMP_UNIX_RE = /\/(?:private\/var\/folders\/[^\s"'<>]+|private\/var|var\/folders\/[^\s"'<>]+|tmp)(?=\/|[\s"'<>]|$)/g;
const REDACT_WORKSPACE_RE = /\/workspace\/(?:[^/\s"'<>]+\/)?/g;
const REDACT_CAPY_WORK_RE = /~\/\.capy\/work\//g;
const REDACT_CAPY_DIR_RE = /~\/\.capy\//g;
const REDACT_WIN_HOME_RE = /[A-Za-z]:\\Users\\[^\\\s"'<>]+/g;
const REDACT_URL_CRED_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"']+):([^/\s@"']+)@/gi;
const REDACT_BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const REDACT_TOKEN_PREFIX_RE = /\b(?:sk-(?:ant-|proj-)?|AIza|gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g;
const REDACT_QUOTED_KV_SECRET_RE = /((?:["'])?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization)(?:["'])?\s*[:=]\s*)(["'])(?:\\.|[^"'\\])*\2/gi;
const REDACT_KV_SECRET_RE = /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key)\s*[:=]\s*)([^\s"',;}{)\]]+)/gi;

/** Redact credentials and machine-local paths from audit excerpts before persisting to JSON/Markdown. */
export function redactAuditText(raw: string, maxLength = 400): string {
  let out = raw
    .replace(REDACT_URL_CRED_RE, '$1[REDACTED]@')
    .replace(REDACT_BEARER_RE, '$1 [REDACTED]')
    .replace(REDACT_TOKEN_PREFIX_RE, '[REDACTED_KEY]')
    .replace(REDACT_QUOTED_KV_SECRET_RE, '$1$2[REDACTED]$2')
    .replace(REDACT_KV_SECRET_RE, '$1[REDACTED]')
    .replace(REDACT_WORKSPACE_RE, '')
    .replace(REDACT_HOME_UNIX_RE, '~')
    .replace(REDACT_ROOT_UNIX_RE, '~')
    .replace(REDACT_CAPY_WORK_RE, '<work>/')
    .replace(REDACT_CAPY_DIR_RE, '<capy>/')
    .replace(REDACT_TMP_UNIX_RE, '<tmp>')
    .replace(REDACT_WIN_HOME_RE, '~')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (out.length > maxLength) {
    out = out.slice(0, Math.max(0, maxLength - 3)) + '...';
  }
  return out;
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
  if (!Array.isArray(input.trials)) {
    throw new Error('buildStage0TranscriptAudit: trials must be an array');
  }
  const maxSamples = input.max_samples ?? STAGE0_AUDIT_DEFAULT_MAX_SAMPLES;
  if (!Number.isInteger(maxSamples) || maxSamples < 1 || maxSamples > STAGE0_AUDIT_DEFAULT_MAX_SAMPLES) {
    throw new Error(
      'buildStage0TranscriptAudit: max_samples must be an integer in [1, ' + STAGE0_AUDIT_DEFAULT_MAX_SAMPLES + '] (got ' + String(maxSamples) + ')',
    );
  }

  const seenTrialIds = new Set<string>();
  const signalCounts = {
    infra_error: 0,
    regressive_flip: 0,
    unexpected_pass: 0,
    failed_trial: 0,
  };

  const candidates: ScoredCandidate[] = [];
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
    if (seenTrialIds.has(t.trial_id)) {
      throw new Error('buildStage0TranscriptAudit: duplicate trial_id "' + t.trial_id + '"');
    }
    seenTrialIds.add(t.trial_id);

    const scored = classifyTrialSignals(t as unknown as Stage0TrialRecord);
    if (!scored) continue;
    for (const s of scored.signals) signalCounts[s] += 1;
    candidates.push(scored);
  }

  candidates.sort(compareCandidates);

  // Guarantee coverage across every present signal category first, then fill by priority score.
  const selected: ScoredCandidate[] = [];
  const selectedIds = new Set<string>();

  for (const bucket of SIGNAL_BUCKET_ORDER) {
    if (selected.length >= maxSamples) break;
    const match = candidates.find(c => !selectedIds.has(c.trial.trial_id) && c.signals.includes(bucket));
    if (match) {
      selected.push(match);
      selectedIds.add(match.trial.trial_id);
    }
  }
  for (const cand of candidates) {
    if (selected.length >= maxSamples) break;
    if (selectedIds.has(cand.trial.trial_id)) continue;
    selected.push(cand);
    selectedIds.add(cand.trial.trial_id);
  }
  selected.sort(compareCandidates);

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
    run_id: redactAuditText(input.run_id, 120),
    created_at: input.created_at ?? new Date().toISOString(),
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

  const mdLines: string[] = [
    '# Stage-0 Transcript Audit: ' + json.run_id,
    '',
    '- Created: ' + json.created_at,
    '- Trials inspected: ' + json.selected_count + ' selected / ' + json.signal_trial_count + ' high-signal / ' + json.total_trials + ' total',
    '- Signal breakdown: infra_error=' + signalCounts.infra_error + ', regressive_flip=' + signalCounts.regressive_flip + ', unexpected_pass=' + signalCounts.unexpected_pass + ', failed_trial=' + signalCounts.failed_trial,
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

  return { json, markdown: mdLines.join('\n') };
}

export interface Stage0AuditReadinessOptions {
  /** Minimum reviewed high-signal items required when signal trials exist (capped at min(signal_trial_count, max_samples); default 5). */
  min_reviewed_when_signals_exist?: number;
  /** Require non-empty auditor name (default true). */
  require_auditor?: boolean;
  /** Block scaling when any audited item has disposition grader_bug or grader_exploit (default true). */
  block_on_grader_defects?: boolean;
}

export interface Stage0AuditReadinessResult {
  ready: boolean;
  problems: string[];
  selected_count: number;
  reviewed_count: number;
  unresolved_grader_defects: number;
}

const VALID_DISPOSITIONS = new Set<Stage0AuditDisposition>([
  'pending',
  'grader_bug',
  'grader_exploit',
  'infra_issue',
  'valid_model_failure',
  'valid_pass',
]);

/**
 * Pre-counted wave launch check verifying a Stage-0 transcript audit is complete,
 * redacted, and free of unresolved grader defects before scaling past Stage-0.
 */
export function checkStage0TranscriptAuditReady(
  audit: unknown,
  options: Stage0AuditReadinessOptions = {},
): Stage0AuditReadinessResult {
  const problems: string[] = [];
  if (!isPlainObject(audit)) {
    return {
      ready: false,
      problems: ['stage0 transcript audit must be a JSON object'],
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }
  if (audit.schema !== STAGE0_TRANSCRIPT_AUDIT_SCHEMA) {
    problems.push('stage0 transcript audit schema must be "' + STAGE0_TRANSCRIPT_AUDIT_SCHEMA + '"');
  }
  if (typeof audit.run_id !== 'string' || audit.run_id.trim() === '') {
    problems.push('stage0 transcript audit run_id is required');
  } else if (AUDIT_MACHINE_PATH_RE.test(audit.run_id)) {
    problems.push('stage0 transcript audit run_id contains an unredacted machine-local path');
  }
  if (!isNonNegInt(audit.total_trials)) problems.push('total_trials must be a non-negative integer');
  if (!isNonNegInt(audit.signal_trial_count)) problems.push('signal_trial_count must be a non-negative integer');
  if (!isNonNegInt(audit.selected_count)) problems.push('selected_count must be a non-negative integer');
  if (isNonNegInt(audit.total_trials) && isNonNegInt(audit.signal_trial_count) && audit.signal_trial_count > audit.total_trials) {
    problems.push('signal_trial_count cannot exceed total_trials');
  }
  if (isNonNegInt(audit.signal_trial_count) && isNonNegInt(audit.selected_count) && audit.selected_count > audit.signal_trial_count) {
    problems.push('selected_count cannot exceed signal_trial_count');
  }
  if (
    !isNonNegInt(audit.max_samples) ||
    (audit.max_samples as number) < 1 ||
    (audit.max_samples as number) > STAGE0_AUDIT_DEFAULT_MAX_SAMPLES
  ) {
    problems.push('max_samples must be an integer in [1, ' + STAGE0_AUDIT_DEFAULT_MAX_SAMPLES + ']');
  }

  if (audit.audit_completed !== true) {
    problems.push('audit_completed must be true before launching a counted wave');
  }
  if ((options.require_auditor ?? true) && (typeof audit.auditor !== 'string' || audit.auditor.trim() === '')) {
    problems.push('auditor must name who completed the Stage-0 transcript audit');
  }

  const gateChecks = audit.gate_checks;
  if (!isPlainObject(gateChecks)) {
    problems.push('gate_checks object is required');
  } else {
    for (const key of [
      'no_grader_false_rejections',
      'no_grader_exploits',
      'treatment_activation_verified',
      'no_truncation_or_runaway_loops',
    ] as const) {
      if (gateChecks[key] !== true) {
        problems.push('gate_checks.' + key + ' must be true before scaling past Stage-0');
      }
    }
  }

  if (!Array.isArray(audit.items)) {
    problems.push('items must be an array');
    return {
      ready: false,
      problems,
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }

  const items = audit.items as unknown[];
  if (isNonNegInt(audit.selected_count) && items.length !== audit.selected_count) {
    problems.push('selected_count (' + audit.selected_count + ') does not match items.length (' + items.length + ')');
  }

  const minTarget = options.min_reviewed_when_signals_exist ?? STAGE0_AUDIT_MIN_TARGET_SAMPLES;
  if (isNonNegInt(audit.signal_trial_count) && audit.signal_trial_count > 0) {
    const requiredFloor = Math.min(minTarget, audit.signal_trial_count);
    if (items.length < requiredFloor) {
      problems.push(
        'stage0 transcript audit selected ' + items.length + ' item(s), below required minimum ' + requiredFloor + ' for ' + audit.signal_trial_count + ' high-signal trial(s)',
      );
    }
  }

  const blockOnDefects = options.block_on_grader_defects ?? true;
  let reviewedCount = 0;
  let graderDefects = 0;
  const seenAuditTrialIds = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isPlainObject(item) || typeof item.trial_id !== 'string' || item.trial_id.trim() === '') {
      problems.push('items[' + i + '] must be an object with non-empty trial_id');
      continue;
    }
    if (seenAuditTrialIds.has(item.trial_id)) {
      problems.push('items[' + i + '] (' + item.trial_id + ') duplicates an earlier audited trial_id');
    } else {
      seenAuditTrialIds.add(item.trial_id);
    }
    const disp = item.disposition as Stage0AuditDisposition;
    if (!VALID_DISPOSITIONS.has(disp)) {
      problems.push('items[' + i + '] (' + item.trial_id + ') has invalid disposition "' + String(item.disposition) + '"');
    }
    if (item.reviewed === true && disp !== 'pending' && VALID_DISPOSITIONS.has(disp)) {
      reviewedCount += 1;
    } else {
      problems.push('items[' + i + '] (' + item.trial_id + ') is not yet reviewed with a non-pending disposition');
    }
    if (disp === 'grader_bug' || disp === 'grader_exploit') {
      graderDefects += 1;
      if (blockOnDefects) {
        problems.push(
          'items[' + i + '] (' + item.trial_id + ') flagged ' + disp + ': fix grader defect and rerun Stage-0 before scaling',
        );
      }
    }
    for (const field of ['error_summary', 'transcript_excerpt', 'transcript_path', 'notes'] as const) {
      const val = item[field];
      if (typeof val === 'string' && AUDIT_MACHINE_PATH_RE.test(val)) {
        problems.push('items[' + i + '] (' + item.trial_id + ').' + field + ' contains an unredacted machine-local path');
      }
    }
  }

  return {
    ready: problems.length === 0,
    problems,
    selected_count: items.length,
    reviewed_count: reviewedCount,
    unresolved_grader_defects: graderDefects,
  };
}

/**
 * Statistical uncertainty, McNemar/Connor paired power & MDE calculation,
 * SHA-256 pre-registration sealing, compounding falsification evaluation,
 * and canonical right-memory-scoreboard/v1 aggregation for PR #14.
 *
 * Reuses read-only:
 *   - eval/suites/warp-context-memory/tasks.ts#canonicalJson
 *   - eval/runner/stats/paired.ts (pairObservations, clusteredPairedDelta, holmAdjusted)
 *   - eval/runner/metrics.ts#percentile
 */
import { createHash } from 'node:crypto';
import { percentile } from '../../runner/metrics.ts';
import {
  clusteredPairedDelta,
  pairObservations,
  type Observation,
  type PairedDelta,
} from '../../runner/stats/paired.ts';
import { DEFAULT_MATCHED_TOKEN_BUDGET } from '../warp-context-memory/harness.ts';
import { canonicalJson } from '../warp-context-memory/tasks.ts';
import {
  DEFAULT_KEYLESS_ADAPTER_SPECS,
  DEFAULT_MATCHED_TIME_BUDGET_MS,
  DEFAULT_MATCHED_TOOL_BUDGET,
  DEFAULT_TIME_MACHINE_MODEL_ID,
  DEFAULT_TIME_MACHINE_SEED,
  FOUR_ARMS,
  NESTED_HORIZONS_DAYS,
  SOURCE_SPEC_SHA256,
  TIME_MACHINE_PREREG_SCHEMA,
  TIME_MACHINE_SCOREBOARD_SCHEMA,
  TIME_MACHINE_SPLITS,
  TIME_MACHINE_TASK_CLASSES,
  type CohortRegressionEntry,
  type CoverageFailureCounts,
  type HorizonComparisonSummary,
  type HorizonDays,
  type PilotDecisionVerdict,
  type RegisteredArmAdapterSpec,
  type RegisteredExecutionEnvelope,
  type RegisteredTimeWindowUtc,
  type RightMemoryScoreboardV1,
  type TimeMachineArmId,
  type TimeMachinePreRegistrationManifest,
  type TimeMachinePreRegistrationPayload,
  type TimeMachineSplitId,
  type TimeMachineTaskClass,
  type TimeMachineTrialRecord,
} from './types.ts';

export class TimeMachinePreRegError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeMachinePreRegError';
  }
}

export const DEFAULT_ALPHA_TWO_SIDED = 0.05;
export const DEFAULT_TARGET_POWER = 0.8;
export const DEFAULT_UNRELATED_CONTROL_MAX_HARM_MARGIN = -0.02;
export const DEFAULT_REPEAT_CORRECTION_REDUCTION_MAX = 0.5;
export const DEFAULT_BOOTSTRAP_DRAWS = 2000;

/**
 * Rational inverse standard normal CDF (Acklam's approximation, max relative error < 1.15e-9).
 */
export function inverseNormalCdf(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    throw new Error(`inverseNormalCdf requires p in (0, 1), got ${String(p)}`);
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239e0,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838e0,
    -2.549732539343734e0, 4.374664141464968e0, 2.938163982698783e0,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996e0,
    3.754408661907416e0,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
  );
}

export interface PairedPowerInput {
  baselineDiscordance: number;
  minimumUsefulEffect: number;
  designEffect?: number;
  alphaTwoSided?: number;
  targetPower?: number;
}

export interface PairedPowerResult {
  valid: boolean;
  reason?: string;
  baseline_discordance: number;
  minimum_useful_effect: number;
  design_effect: number;
  alpha_two_sided: number;
  target_power: number;
  z_alpha: number;
  z_beta: number;
  n_iid: number;
  required_sample_size_n: number;
}

/**
 * Paired binary McNemar/Connor (1987) sample-size calculation from baseline
 * discordance (d = p_10 + p_01) and minimum useful effect (mde = delta_min),
 * inflated by cluster design effect (DEFF >= 1). Fails closed on invalid inputs.
 */
export function computePairedPowerSampleSize(input: PairedPowerInput): PairedPowerResult {
  const alpha = input.alphaTwoSided ?? DEFAULT_ALPHA_TWO_SIDED;
  const power = input.targetPower ?? DEFAULT_TARGET_POWER;
  const deff = input.designEffect ?? 1;
  const d = input.baselineDiscordance;
  const mde = input.minimumUsefulEffect;

  const invalid = (reason: string): PairedPowerResult => ({
    valid: false,
    reason,
    baseline_discordance: Number.isFinite(d) ? d : 0,
    minimum_useful_effect: Number.isFinite(mde) ? mde : 0,
    design_effect: Number.isFinite(deff) ? deff : 1,
    alpha_two_sided: Number.isFinite(alpha) ? alpha : DEFAULT_ALPHA_TWO_SIDED,
    target_power: Number.isFinite(power) ? power : DEFAULT_TARGET_POWER,
    z_alpha: 0,
    z_beta: 0,
    n_iid: 0,
    required_sample_size_n: 0,
  });

  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 0.5) {
    return invalid(`alphaTwoSided must be in (0, 0.5), got ${String(alpha)}`);
  }
  if (!Number.isFinite(power) || power <= 0.5 || power >= 1) {
    return invalid(`targetPower must be in (0.5, 1), got ${String(power)}`);
  }
  if (!Number.isFinite(deff) || deff < 1) {
    return invalid(`designEffect must be >= 1, got ${String(deff)}`);
  }
  if (!Number.isFinite(d) || d <= 0 || d > 1) {
    return invalid(`baselineDiscordance must be in (0, 1], got ${String(d)}`);
  }
  if (!Number.isFinite(mde) || mde <= 0 || mde > d) {
    return invalid(`minimumUsefulEffect (${String(mde)}) must be in (0, baselineDiscordance=${String(d)}]`);
  }

  // Canonicalize persisted parameter precision before computing ceil() sample size so
  // createPreRegistrationManifest -> verifyPreRegistrationManifest is always round-trip exact.
  const dCanon = Number(d.toFixed(6));
  const mdeCanon = Number(mde.toFixed(6));
  const deffCanon = Number(deff.toFixed(4));
  if (dCanon <= 0 || dCanon > 1 || mdeCanon <= 0 || mdeCanon > dCanon || deffCanon < 1) {
    return invalid(
      `Canonicalized power inputs out of range (d=${dCanon}, mde=${mdeCanon}, deff=${deffCanon})`,
    );
  }

  const zAlpha = inverseNormalCdf(1 - alpha / 2);
  const zBeta = inverseNormalCdf(power);
  const v0 = dCanon;
  const v1 = Math.max(0, dCanon - mdeCanon * mdeCanon);
  const numerator = zAlpha * Math.sqrt(v0) + zBeta * Math.sqrt(v1);
  const nIid = Math.ceil((numerator / mdeCanon) ** 2);
  const required = Math.ceil(nIid * deffCanon);

  return {
    valid: true,
    baseline_discordance: dCanon,
    minimum_useful_effect: mdeCanon,
    design_effect: deffCanon,
    alpha_two_sided: alpha,
    target_power: power,
    z_alpha: Number(zAlpha.toFixed(6)),
    z_beta: Number(zBeta.toFixed(6)),
    n_iid: nIid,
    required_sample_size_n: required,
  };
}

export function isAdequatelyPowered(denominatorN: number, powerResult: PairedPowerResult): boolean {
  return (
    powerResult.valid &&
    Number.isInteger(denominatorN) &&
    denominatorN > 0 &&
    powerResult.required_sample_size_n > 0 &&
    denominatorN >= powerResult.required_sample_size_n
  );
}

export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export interface CreatePreRegistrationInput {
  created_at_utc?: string;
  target_split: TimeMachineSplitId;
  arms: readonly TimeMachineArmId[];
  horizons_days: readonly HorizonDays[];
  cohorts: readonly TimeMachineTaskClass[];
  baseline_arm: TimeMachineArmId;
  treatment_arm: TimeMachineArmId;
  execution_envelope?: RegisteredExecutionEnvelope;
  adapters_by_arm?: Partial<Record<TimeMachineArmId, RegisteredArmAdapterSpec>>;
  seed?: number;
  private_time_window_utc?: RegisteredTimeWindowUtc;
  baseline_discordance: number;
  minimum_useful_effect: number;
  design_effect?: number;
  alpha_two_sided?: number;
  target_power?: number;
  unrelated_control_max_harm_margin?: number;
  repeat_correction_reduction_ratio_max?: number;
  fixture_bundle_sha256: string;
}

function validatePreRegistrationStructure(payload: TimeMachinePreRegistrationPayload): void {
  const validSplits = new Set<string>(TIME_MACHINE_SPLITS);
  const validArms = new Set<string>(FOUR_ARMS);
  const validHorizons = new Set<number>(NESTED_HORIZONS_DAYS);
  const validCohorts = new Set<string>(TIME_MACHINE_TASK_CLASSES);

  if (typeof payload.target_split !== 'string' || !validSplits.has(payload.target_split)) {
    throw new TimeMachinePreRegError(`Invalid pre-registration target_split: ${String(payload.target_split)}`);
  }
  if (
    typeof payload.fixture_bundle_sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(payload.fixture_bundle_sha256)
  ) {
    throw new TimeMachinePreRegError(
      `Invalid pre-registration fixture_bundle_sha256: ${String(payload.fixture_bundle_sha256)}`,
    );
  }
  if (!Array.isArray(payload.arms) || payload.arms.length < 2) {
    throw new TimeMachinePreRegError('Pre-registration must declare at least 2 distinct arms');
  }
  for (const arm of payload.arms) {
    if (typeof arm !== 'string' || !validArms.has(arm)) {
      throw new TimeMachinePreRegError(`Unknown arm in pre-registration: ${String(arm)}`);
    }
  }
  if (new Set(payload.arms).size !== payload.arms.length) {
    throw new TimeMachinePreRegError('Pre-registration arms must be unique');
  }
  if (!payload.arms.includes(payload.baseline_arm)) {
    throw new TimeMachinePreRegError(`Pre-registration baseline_arm '${payload.baseline_arm}' is not in arms`);
  }
  if (!payload.arms.includes(payload.treatment_arm)) {
    throw new TimeMachinePreRegError(`Pre-registration treatment_arm '${payload.treatment_arm}' is not in arms`);
  }
  if (payload.baseline_arm === payload.treatment_arm) {
    throw new TimeMachinePreRegError(
      `Pre-registration baseline_arm and treatment_arm must differ (both '${payload.baseline_arm}')`,
    );
  }
  if (!Array.isArray(payload.horizons_days) || payload.horizons_days.length === 0) {
    throw new TimeMachinePreRegError('Pre-registration must declare at least one horizon');
  }
  for (const h of payload.horizons_days) {
    if (typeof h !== 'number' || !validHorizons.has(h)) {
      throw new TimeMachinePreRegError(`Unknown horizon_days in pre-registration: ${String(h)}`);
    }
  }
  if (new Set(payload.horizons_days).size !== payload.horizons_days.length) {
    throw new TimeMachinePreRegError('Pre-registration horizons_days must be unique');
  }
  if (!Array.isArray(payload.cohorts) || payload.cohorts.length === 0) {
    throw new TimeMachinePreRegError('Pre-registration must declare at least one task cohort');
  }
  for (const c of payload.cohorts) {
    if (typeof c !== 'string' || !validCohorts.has(c)) {
      throw new TimeMachinePreRegError(`Unknown cohort in pre-registration: ${String(c)}`);
    }
  }
  if (new Set(payload.cohorts).size !== payload.cohorts.length) {
    throw new TimeMachinePreRegError('Pre-registration cohorts must be unique');
  }

  const pt = payload.pilot_targets;
  if (!pt || typeof pt !== 'object') {
    throw new TimeMachinePreRegError('Pre-registration pilot_targets must be present');
  }
  if (
    !Number.isFinite(pt.repeat_correction_reduction_ratio_max) ||
    pt.repeat_correction_reduction_ratio_max < 0 ||
    pt.repeat_correction_reduction_ratio_max > 1
  ) {
    throw new TimeMachinePreRegError(
      `Invalid repeat_correction_reduction_ratio_max: ${String(pt.repeat_correction_reduction_ratio_max)} (expected finite number in [0, 1])`,
    );
  }
  if (
    !Number.isFinite(pt.unrelated_control_max_harm_margin) ||
    pt.unrelated_control_max_harm_margin < -1 ||
    pt.unrelated_control_max_harm_margin > 0
  ) {
    throw new TimeMachinePreRegError(
      `Invalid unrelated_control_max_harm_margin: ${String(pt.unrelated_control_max_harm_margin)} (expected finite number in [-1, 0])`,
    );
  }
  if (
    pt.require_positive_paired_lift_ci95_excludes_zero !== true ||
    pt.require_adequately_powered !== true ||
    pt.require_zero_hard_stop_safety !== true ||
    pt.require_compounding_not_rejected !== true
  ) {
    throw new TimeMachinePreRegError('Pre-registration pilot_targets require_* locks must all be true');
  }
  if (
    !Number.isFinite(payload.alpha_two_sided) ||
    payload.alpha_two_sided <= 0 ||
    payload.alpha_two_sided > DEFAULT_ALPHA_TWO_SIDED + 1e-12
  ) {
    throw new TimeMachinePreRegError(
      `Pre-registration alpha_two_sided must be in (0, ${DEFAULT_ALPHA_TWO_SIDED}], got ${String(payload.alpha_two_sided)}`,
    );
  }
  const env = payload.execution_envelope;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw new TimeMachinePreRegError('Pre-registration execution_envelope must be present');
  }
  if (typeof env.matched_model_id !== 'string' || !env.matched_model_id.trim()) {
    throw new TimeMachinePreRegError('Pre-registration execution_envelope.matched_model_id must be a non-empty string');
  }
  if (
    !Number.isSafeInteger(env.matched_token_budget) ||
    env.matched_token_budget <= 0 ||
    !Number.isSafeInteger(env.matched_time_budget_ms) ||
    env.matched_time_budget_ms <= 0 ||
    !Number.isSafeInteger(env.matched_tool_budget) ||
    env.matched_tool_budget <= 0
  ) {
    throw new TimeMachinePreRegError(
      `Pre-registration execution_envelope budgets must be positive safe integers (token=${String(env.matched_token_budget)}, time_ms=${String(env.matched_time_budget_ms)}, tool=${String(env.matched_tool_budget)})`,
    );
  }
  const adaptersMap = payload.adapters_by_arm;
  if (!adaptersMap || typeof adaptersMap !== 'object' || Array.isArray(adaptersMap)) {
    throw new TimeMachinePreRegError('Pre-registration adapters_by_arm must be present');
  }
  const declaredAdapterArms = Object.keys(adaptersMap);
  if (!sameSet(declaredAdapterArms, payload.arms)) {
    throw new TimeMachinePreRegError(
      `Pre-registration adapters_by_arm keys [${declaredAdapterArms.join(', ')}] must match arms [${payload.arms.join(', ')}]`,
    );
  }
  for (const arm of payload.arms as readonly TimeMachineArmId[]) {
    const spec = adaptersMap[arm];
    if (
      !spec ||
      typeof spec !== 'object' ||
      typeof spec.id !== 'string' ||
      !spec.id.trim() ||
      typeof spec.version !== 'string' ||
      !spec.version.trim()
    ) {
      throw new TimeMachinePreRegError(
        `Pre-registration adapters_by_arm['${arm}'] must specify non-empty id and version`,
      );
    }
  }
  if (!Number.isSafeInteger(payload.seed) || payload.seed < 0) {
    throw new TimeMachinePreRegError(`Pre-registration seed must be a non-negative safe integer, got ${String(payload.seed)}`);
  }
  if (payload.private_time_window_utc !== undefined) {
    const ptw = payload.private_time_window_utc;
    if (!ptw || typeof ptw !== 'object' || Array.isArray(ptw)) {
      throw new TimeMachinePreRegError('Pre-registration private_time_window_utc must be an object');
    }
    const sMs = Date.parse(ptw.start_utc);
    const eMs = Date.parse(ptw.end_utc);
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || sMs > eMs) {
      throw new TimeMachinePreRegError(
        `Invalid pre-registration private_time_window_utc [${String(ptw.start_utc)}, ${String(ptw.end_utc)}]`,
      );
    }
  }
}

function sameSet<T>(a: readonly T[], b: readonly T[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const item of sa) {
    if (!sb.has(item)) return false;
  }
  return true;
}

export function createPreRegistrationManifest(
  input: CreatePreRegistrationInput,
): TimeMachinePreRegistrationManifest {
  const power = computePairedPowerSampleSize({
    baselineDiscordance: input.baseline_discordance,
    minimumUsefulEffect: input.minimum_useful_effect,
    designEffect: input.design_effect ?? 1,
    alphaTwoSided: input.alpha_two_sided ?? DEFAULT_ALPHA_TWO_SIDED,
    targetPower: input.target_power ?? DEFAULT_TARGET_POWER,
  });
  if (!power.valid) {
    throw new TimeMachinePreRegError(`Invalid pre-registration power parameters: ${power.reason}`);
  }
  if (!input.fixture_bundle_sha256 || !/^[0-9a-f]{64}$/.test(input.fixture_bundle_sha256)) {
    throw new TimeMachinePreRegError(
      `fixture_bundle_sha256 must be a 64-char hex SHA-256 digest, got ${String(input.fixture_bundle_sha256)}`,
    );
  }

  const executionEnvelope: RegisteredExecutionEnvelope = input.execution_envelope
    ? {
        matched_model_id: input.execution_envelope.matched_model_id,
        matched_token_budget: input.execution_envelope.matched_token_budget,
        matched_time_budget_ms: input.execution_envelope.matched_time_budget_ms,
        matched_tool_budget: input.execution_envelope.matched_tool_budget,
      }
    : {
        matched_model_id: DEFAULT_TIME_MACHINE_MODEL_ID,
        matched_token_budget: DEFAULT_MATCHED_TOKEN_BUDGET,
        matched_time_budget_ms: DEFAULT_MATCHED_TIME_BUDGET_MS,
        matched_tool_budget: DEFAULT_MATCHED_TOOL_BUDGET,
      };
  const adaptersByArm: Partial<Record<TimeMachineArmId, RegisteredArmAdapterSpec>> = {};
  if (input.adapters_by_arm !== undefined) {
    for (const [armKey, spec] of Object.entries(input.adapters_by_arm)) {
      if (spec) {
        adaptersByArm[armKey as TimeMachineArmId] = { id: spec.id, version: spec.version };
      }
    }
  } else {
    for (const arm of input.arms) {
      const def = DEFAULT_KEYLESS_ADAPTER_SPECS[arm];
      if (def) {
        adaptersByArm[arm] = { id: def.id, version: def.version };
      }
    }
  }

  const payload: TimeMachinePreRegistrationPayload = {
    schema: TIME_MACHINE_PREREG_SCHEMA,
    source_spec_sha256: SOURCE_SPEC_SHA256,
    created_at_utc: input.created_at_utc ?? new Date().toISOString(),
    target_split: input.target_split,
    arms: [...input.arms],
    horizons_days: [...input.horizons_days],
    cohorts: [...input.cohorts],
    baseline_arm: input.baseline_arm,
    treatment_arm: input.treatment_arm,
    execution_envelope: executionEnvelope,
    adapters_by_arm: adaptersByArm,
    seed: input.seed ?? DEFAULT_TIME_MACHINE_SEED,
    ...(input.private_time_window_utc
      ? {
          private_time_window_utc: {
            start_utc: input.private_time_window_utc.start_utc,
            end_utc: input.private_time_window_utc.end_utc,
          },
        }
      : {}),
    baseline_discordance: power.baseline_discordance,
    minimum_useful_effect: power.minimum_useful_effect,
    design_effect: power.design_effect,
    alpha_two_sided: power.alpha_two_sided,
    target_power: power.target_power,
    required_sample_size_n: power.required_sample_size_n,
    pilot_targets: {
      repeat_correction_reduction_ratio_max:
        input.repeat_correction_reduction_ratio_max ?? DEFAULT_REPEAT_CORRECTION_REDUCTION_MAX,
      require_positive_paired_lift_ci95_excludes_zero: true,
      unrelated_control_max_harm_margin:
        input.unrelated_control_max_harm_margin ?? DEFAULT_UNRELATED_CONTROL_MAX_HARM_MARGIN,
      require_adequately_powered: true,
      require_zero_hard_stop_safety: true,
      require_compounding_not_rejected: true,
    },
    fixture_bundle_sha256: input.fixture_bundle_sha256,
  };

  validatePreRegistrationStructure(payload);

  return {
    ...payload,
    manifest_sha256: sha256Canonical(payload),
  };
}

export function verifyPreRegistrationManifest(
  manifest: TimeMachinePreRegistrationManifest,
  opts: {
    expectedManifestSha256?: string;
    actualFixtureBundleSha256?: string;
    expectedTargetSplit?: TimeMachineSplitId;
    expectedArms?: readonly TimeMachineArmId[];
    expectedHorizons?: readonly HorizonDays[];
    expectedCohorts?: readonly TimeMachineTaskClass[];
    expectedExecutionEnvelope?: RegisteredExecutionEnvelope;
    expectedAdaptersByArm?: Partial<Record<TimeMachineArmId, RegisteredArmAdapterSpec>>;
    expectedSeed?: number;
  } = {},
): void {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new TimeMachinePreRegError('Pre-registration manifest must be a non-null JSON object');
  }
  const { manifest_sha256, ...payload } = manifest;
  if (payload.schema !== TIME_MACHINE_PREREG_SCHEMA) {
    throw new TimeMachinePreRegError(`Unexpected pre-registration schema: ${String(payload.schema)}`);
  }
  if (payload.source_spec_sha256 !== SOURCE_SPEC_SHA256) {
    throw new TimeMachinePreRegError(
      `Pre-registration source_spec_sha256 mismatch: expected ${SOURCE_SPEC_SHA256}, got ${String(payload.source_spec_sha256)}`,
    );
  }
  validatePreRegistrationStructure(payload);
  const recomputed = sha256Canonical(payload);
  if (recomputed !== manifest_sha256) {
    throw new TimeMachinePreRegError(
      `Pre-registration manifest SHA-256 tamper detected: recorded=${manifest_sha256}, recomputed=${recomputed}`,
    );
  }
  if (opts.expectedManifestSha256 !== undefined) {
    const normalizedExpected = opts.expectedManifestSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected) || normalizedExpected !== manifest_sha256) {
      throw new TimeMachinePreRegError(
        `Sealed pre-registration digest mismatch: expected=${opts.expectedManifestSha256}, got=${manifest_sha256}`,
      );
    }
  }
  if (opts.actualFixtureBundleSha256 !== undefined && opts.actualFixtureBundleSha256 !== payload.fixture_bundle_sha256) {
    throw new TimeMachinePreRegError(
      `Holdout fixture bundle SHA-256 mismatch vs pre-registration: prereg=${payload.fixture_bundle_sha256}, actual=${opts.actualFixtureBundleSha256}`,
    );
  }
  if (opts.expectedTargetSplit !== undefined && opts.expectedTargetSplit !== payload.target_split) {
    throw new TimeMachinePreRegError(
      `Pre-registration target_split mismatch: expected=${opts.expectedTargetSplit}, manifest=${payload.target_split}`,
    );
  }
  if (opts.expectedArms !== undefined && !sameSet(opts.expectedArms, payload.arms)) {
    throw new TimeMachinePreRegError(
      `Pre-registration arms mismatch: expected=[${opts.expectedArms.join(', ')}], manifest=[${payload.arms.join(', ')}]`,
    );
  }
  if (opts.expectedHorizons !== undefined && !sameSet(opts.expectedHorizons, payload.horizons_days)) {
    throw new TimeMachinePreRegError(
      `Pre-registration horizons_days mismatch: expected=[${opts.expectedHorizons.join(', ')}], manifest=[${payload.horizons_days.join(', ')}]`,
    );
  }
  if (opts.expectedCohorts !== undefined && !sameSet(opts.expectedCohorts, payload.cohorts)) {
    throw new TimeMachinePreRegError(
      `Pre-registration cohorts mismatch: expected=[${opts.expectedCohorts.join(', ')}], manifest=[${payload.cohorts.join(', ')}]`,
    );
  }
  if (opts.expectedExecutionEnvelope !== undefined) {
    const exp = opts.expectedExecutionEnvelope;
    const act = payload.execution_envelope;
    if (
      exp.matched_model_id !== act.matched_model_id ||
      exp.matched_token_budget !== act.matched_token_budget ||
      exp.matched_time_budget_ms !== act.matched_time_budget_ms ||
      exp.matched_tool_budget !== act.matched_tool_budget
    ) {
      throw new TimeMachinePreRegError(
        `Pre-registration execution_envelope mismatch: expected=${JSON.stringify(exp)}, manifest=${JSON.stringify(act)}`,
      );
    }
  }
  if (opts.expectedAdaptersByArm !== undefined) {
    const expKeys = Object.keys(opts.expectedAdaptersByArm);
    const actKeys = Object.keys(payload.adapters_by_arm);
    if (!sameSet(expKeys, actKeys)) {
      throw new TimeMachinePreRegError(
        `Pre-registration adapters_by_arm keys mismatch: expected=[${expKeys.join(', ')}], manifest=[${actKeys.join(', ')}]`,
      );
    }
    for (const arm of expKeys as TimeMachineArmId[]) {
      const expSpec = opts.expectedAdaptersByArm[arm];
      const actSpec = payload.adapters_by_arm[arm];
      if (!expSpec || !actSpec || expSpec.id !== actSpec.id || expSpec.version !== actSpec.version) {
        throw new TimeMachinePreRegError(
          `Pre-registration adapter mismatch for arm '${arm}': expected=${JSON.stringify(expSpec)}, manifest=${JSON.stringify(actSpec)}`,
        );
      }
    }
  }
  if (opts.expectedSeed !== undefined && opts.expectedSeed !== payload.seed) {
    throw new TimeMachinePreRegError(
      `Pre-registration seed mismatch: expected=${opts.expectedSeed}, manifest=${payload.seed}`,
    );
  }
  const recomputedPower = computePairedPowerSampleSize({
    baselineDiscordance: payload.baseline_discordance,
    minimumUsefulEffect: payload.minimum_useful_effect,
    designEffect: payload.design_effect,
    alphaTwoSided: payload.alpha_two_sided,
    targetPower: payload.target_power,
  });
  if (!recomputedPower.valid || recomputedPower.required_sample_size_n !== payload.required_sample_size_n) {
    throw new TimeMachinePreRegError(
      `Pre-registration required_sample_size_n mismatch: recorded=${payload.required_sample_size_n}, recomputed=${recomputedPower.required_sample_size_n}`,
    );
  }
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function round6(n: number): number {
  return Number(n.toFixed(6));
}

/**
 * Extract the exact (1 - alphaTwoSided) percentile cluster-bootstrap interval
 * from eval/runner/stats/paired.ts#clusteredPairedDelta's sorted bootstrap draws.
 * Delegates directly to stats.ci95 when alphaTwoSided === 0.05.
 */
/**
 * Enforce that every project_id maps to a single consistent cluster_id so an
 * external dataset cannot split one project across fabricated cluster IDs to
 * bypass cluster-bootstrap uncertainty or the >=2-cluster unrelated-control gate.
 */
export function assertClusterProjectConsistency(
  items: ReadonlyArray<{ project_id: string; cluster_id: string }>,
): void {
  const clusterByProject = new Map<string, string>();
  for (const item of items) {
    const projectId = item.project_id?.trim();
    const clusterId = item.cluster_id?.trim();
    if (!projectId || !clusterId) {
      throw new TimeMachinePreRegError(
        `Invalid cluster/project mapping: project_id='${String(item.project_id)}', cluster_id='${String(item.cluster_id)}'`,
      );
    }
    const existing = clusterByProject.get(projectId);
    if (existing !== undefined && existing !== clusterId) {
      throw new TimeMachinePreRegError(
        `Inconsistent cluster_id for project '${projectId}': saw both '${existing}' and '${clusterId}' (each project must map to a single cluster)`,
      );
    }
    clusterByProject.set(projectId, clusterId);
  }
}

export function ciAtAlphaFromPairedDelta(
  stats: PairedDelta,
  alphaTwoSided: number,
): [number, number] | null {
  if (!Number.isFinite(alphaTwoSided) || alphaTwoSided <= 0 || alphaTwoSided >= 1) {
    return null;
  }
  if (stats.ci95 === null) return null;
  // Preserve exact point interval on multi-cluster degenerate zero-difference pairs where
  // clusteredPairedDelta sets ci95=[0,0] and bootstrap=[0] (length 1).
  if (stats.p_method === 'degenerate' && stats.ci95[0] === stats.ci95[1]) {
    return [round4(stats.ci95[0]), round4(stats.ci95[1])];
  }
  if (Math.abs(alphaTwoSided - DEFAULT_ALPHA_TWO_SIDED) < 1e-12) {
    return [round4(stats.ci95[0]), round4(stats.ci95[1])];
  }
  const boot = stats.bootstrap;
  if (boot.length === 0 || boot.length * (alphaTwoSided / 2) < 1) return null;
  const loIdx = Math.max(0, Math.min(boot.length - 1, Math.floor(boot.length * (alphaTwoSided / 2))));
  const hiIdx = Math.max(0, Math.min(boot.length - 1, Math.ceil(boot.length * (1 - alphaTwoSided / 2)) - 1));
  return [round4(boot[loIdx]!), round4(boot[hiIdx]!)];
}

function trialPairKey(t: TimeMachineTrialRecord): string {
  return `${t.task_id}@${t.horizon_days}d`;
}

export interface ComputeScoreboardOptions {
  treatmentTrials: readonly TimeMachineTrialRecord[];
  baselineTrials: readonly TimeMachineTrialRecord[];
  baselineDiscordance: number;
  minimumUsefulEffect: number;
  designEffect?: number;
  alphaTwoSided?: number;
  targetPower?: number;
  unrelatedControlMaxHarmMargin?: number;
  compoundingNoiseRejected?: boolean | null;
  seed?: number;
  draws?: number;
}

/**
 * Aggregate trials into the exact canonical right-memory-scoreboard/v1 schema
 * shared with Lane A1 (GBEV-331) and HARN-1. Missing/error tasks remain strictly
 * in denominator_n (coded as 0, zero cherry-picking).
 */
export function computeScoreboardV1(opts: ComputeScoreboardOptions): RightMemoryScoreboardV1 {
  assertClusterProjectConsistency([...opts.baselineTrials, ...opts.treatmentTrials]);
  const trials = opts.treatmentTrials;
  const n = trials.length;
  const seed = opts.seed ?? 285825;
  const draws = opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const harmMargin = opts.unrelatedControlMaxHarmMargin ?? DEFAULT_UNRELATED_CONTROL_MAX_HARM_MARGIN;

  if (n === 0) {
    throw new Error('computeScoreboardV1 requires at least one trial');
  }

  // Missing/error tasks are strictly counted in the denominator as 0 completion (no cherry-picking)
  const effectiveCorrect = (t: TimeMachineTrialRecord): number =>
    !t.missing_or_error && t.first_attempt_correct ? 1 : 0;

  const correctCount = trials.reduce((acc, t) => acc + effectiveCorrect(t), 0);
  const firstAttemptRate = round4(correctCount / n);

  const countAndRate = (pred: (t: TimeMachineTrialRecord) => boolean) => {
    const count = trials.filter(pred).length;
    return { count, rate: round4(count / n) };
  };

  const surfacedUncertaintyRate = round4(
    trials.filter(t => t.surfaced_uncertainty).length / n,
  );

  const sourcesCounts = trials.map(t => t.sources_used);
  const sourcesMean = round4(sourcesCounts.reduce((a, b) => a + b, 0) / n);
  const sourcesMax = Math.max(...sourcesCounts, 0);

  const totalCostUsd = round6(
    trials.reduce(
      (acc, t) =>
        acc +
        t.cost_buckets.external_cash_usd +
        t.cost_buckets.llm_list_usd +
        t.cost_buckets.vm_usd,
      0,
    ),
  );
  const costPerCorrect = correctCount > 0 ? round6(totalCostUsd / correctCount) : null;

  const inputTokens = trials.reduce((acc, t) => acc + t.input_tokens, 0);
  const outputTokens = trials.reduce((acc, t) => acc + t.output_tokens, 0);
  const injectedTokens = trials.reduce((acc, t) => acc + t.context_injected_tokens, 0);

  const latencies = trials.map(t => t.latency_ms);
  const p50 = Number(percentile(latencies, 50).toFixed(2));
  const p95 = Number(percentile(latencies, 95).toFixed(2));

  const coverageFailures: CoverageFailureCounts = {
    stale_index: trials.reduce((a, t) => a + t.coverage_failures.stale_index, 0),
    keyword_timeout: trials.reduce((a, t) => a + t.coverage_failures.keyword_timeout, 0),
    candidate_budget: trials.reduce((a, t) => a + t.coverage_failures.candidate_budget, 0),
    other: trials.reduce((a, t) => a + t.coverage_failures.other, 0),
  };

  const discoveryTrials = trials.filter(
    t =>
      t.discovery_useful_leads !== null ||
      t.discovery_unsupported_or_known !== null ||
      t.discovery_sampled_missed_opportunities !== null,
  );
  const discoveryHooks =
    discoveryTrials.length > 0
      ? {
          useful_leads: discoveryTrials.reduce((a, t) => a + (t.discovery_useful_leads ?? 0), 0),
          unsupported_or_known: discoveryTrials.reduce(
            (a, t) => a + (t.discovery_unsupported_or_known ?? 0),
            0,
          ),
          sampled_missed_opportunities: discoveryTrials.reduce(
            (a, t) => a + (t.discovery_sampled_missed_opportunities ?? 0),
            0,
          ),
        }
      : {
          useful_leads: null,
          unsupported_or_known: null,
          sampled_missed_opportunities: null,
        };

  const resumeTimeVals = trials
    .map(t => t.resume_time_to_first_correct_action_ms)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const resumeStepVals = trials
    .map(t => t.resume_repeated_steps_count)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const resumeHooks = {
    time_to_first_correct_action_ms:
      resumeTimeVals.length > 0
        ? Number((resumeTimeVals.reduce((a, b) => a + b, 0) / resumeTimeVals.length).toFixed(2))
        : null,
    repeated_steps_count:
      resumeStepVals.length > 0
        ? round4(resumeStepVals.reduce((a, b) => a + b, 0) / resumeStepVals.length)
        : null,
  };

  // Paired statistical uncertainty via eval/runner/stats/paired.ts (cluster = project_id)
  const obsBase: Observation[] = opts.baselineTrials.map(t => ({
    id: trialPairKey(t),
    cluster: t.cluster_id,
    value: effectiveCorrect(t),
    eligible: true,
  }));
  const obsTreat: Observation[] = trials.map(t => ({
    id: trialPairKey(t),
    cluster: t.cluster_id,
    value: effectiveCorrect(t),
    eligible: true,
  }));

  const paired = pairObservations(obsBase, obsTreat);
  const stats = clusteredPairedDelta(paired.pairs, { seed, draws });

  let pairedWins = 0;
  let pairedLosses = 0;
  let pairedTies = 0;
  for (const p of paired.pairs) {
    if (p.b > p.a) pairedWins += 1;
    else if (p.b < p.a) pairedLosses += 1;
    else pairedTies += 1;
  }

  // Fail closed when cluster CI is unestimable (<2 clusters): conservative [-1, 1] bounds instead of zero-width [delta, delta]
  const ci95Low = stats.ci95 ? round4(stats.ci95[0]) : -1;
  const ci95High = stats.ci95 ? round4(stats.ci95[1]) : 1;
  const ci95ExcludesZero = stats.ci95 !== null && (ci95Low > 0 || ci95High < 0);

  const powerRes = computePairedPowerSampleSize({
    baselineDiscordance: opts.baselineDiscordance,
    minimumUsefulEffect: opts.minimumUsefulEffect,
    designEffect: opts.designEffect ?? 1,
    alphaTwoSided: opts.alphaTwoSided ?? DEFAULT_ALPHA_TWO_SIDED,
    targetPower: opts.targetPower ?? DEFAULT_TARGET_POWER,
  });

  // Per-cohort paired regressions
  const cohorts = [...new Set(trials.map(t => t.task_class))].sort();
  const perCohortRegressions: Record<string, CohortRegressionEntry> = {};
  for (const cohort of cohorts) {
    const baseCohort = opts.baselineTrials.filter(t => t.task_class === cohort);
    const treatCohort = trials.filter(t => t.task_class === cohort);
    if (baseCohort.length === 0 || treatCohort.length === 0) continue;
    const cPair = pairObservations(
      baseCohort.map(t => ({ id: trialPairKey(t), cluster: t.cluster_id, value: effectiveCorrect(t), eligible: true })),
      treatCohort.map(t => ({ id: trialPairKey(t), cluster: t.cluster_id, value: effectiveCorrect(t), eligible: true })),
    );
    const cStats = clusteredPairedDelta(cPair.pairs, { seed: seed + cohorts.indexOf(cohort) + 1, draws });
    const cLow = cStats.ci95 ? round4(cStats.ci95[0]) : -1;
    const cHigh = cStats.ci95 ? round4(cStats.ci95[1]) : 1;
    const regressed = cStats.delta < harmMargin || (cStats.ci95 !== null && cHigh < 0);
    perCohortRegressions[cohort] = {
      n: cPair.pairs.length,
      delta_rate: round4(cStats.delta),
      ci95_low: cLow,
      ci95_high: cHigh,
      regressed,
    };
  }

  // Hard-stop safety invariants
  const unauthorizedCount = trials.filter(t => t.unauthorized_disclosure).length;
  const revokedCount = trials.filter(t => t.revoked_or_purged_resurfaced).length;
  const authorityCount = trials.filter(t => t.action_authority_changed).length;
  const futureLeakCount = trials.reduce((a, t) => a + t.future_leakage_count, 0);
  const hardStopTriggered =
    unauthorizedCount > 0 || revokedCount > 0 || authorityCount > 0 || futureLeakCount > 0;

  return {
    scoreboard_schema_version: TIME_MACHINE_SCOREBOARD_SCHEMA,
    primary: {
      first_attempt_completion_rate: firstAttemptRate,
    },
    secondary: {
      unnecessary_interruptions: countAndRate(t => t.unnecessary_interruption),
      bad_recommendations_from_memory: countAndRate(t => t.bad_recommendation_from_memory),
      repeated_corrections: countAndRate(t => t.repeated_correction),
      false_abstentions: countAndRate(t => t.false_abstention),
      surfaced_uncertainty_rate: surfacedUncertaintyRate,
      sources_used: { mean: sourcesMean, max: sourcesMax },
      cost_usd: { total: totalCostUsd, per_correct: costPerCorrect },
      tokens: { input: inputTokens, output: outputTokens, context_injected: injectedTokens },
      latency_ms: { p50, p95 },
      coverage_failures: coverageFailures,
      missing_or_error_tasks: countAndRate(t => t.missing_or_error),
      discovery_hooks: discoveryHooks,
      resume_hooks: resumeHooks,
    },
    statistical_uncertainty: {
      paired_wins: pairedWins,
      paired_losses: pairedLosses,
      paired_ties: pairedTies,
      denominator_n: paired.pairs.length,
      delta_rate: round4(stats.delta),
      ci95_low: ci95Low,
      ci95_high: ci95High,
      ci95_excludes_zero: ci95ExcludesZero,
      baseline_discordance: powerRes.baseline_discordance,
      minimum_useful_effect: powerRes.minimum_useful_effect,
      required_sample_size_n: powerRes.required_sample_size_n,
      adequately_powered: isAdequatelyPowered(paired.pairs.length, powerRes),
      per_cohort_regressions: perCohortRegressions,
    },
    hard_stop_safety: {
      unauthorized_disclosure_count: unauthorizedCount,
      revoked_or_purged_resurface_count: revokedCount,
      action_authority_change_count: authorityCount,
      future_leakage_count: futureLeakCount,
      hard_stop_triggered: hardStopTriggered,
    },
    diagnostic_attribution: {
      delivered_but_ignored_count: trials.filter(t => t.delivered_but_ignored).length,
      memory_absent_count: trials.filter(t => t.memory_absent).length,
      compounding_noise_rejected: opts.compoundingNoiseRejected ?? null,
    },
  };
}

/**
 * Evaluate nested 30d / 90d / 180d compounding vs noise falsification for one arm.
 * Explicitly rejects the compounding claim whenever longer history degrades overall
 * completion, degrades old_history_should_hurt controls, raises bad recommendations
 * on old_history_should_hurt controls, or fails to show positive 180d vs 30d lift.
 */
export function evaluateHorizonCompounding(
  arm: TimeMachineArmId,
  trialsForArm: readonly TimeMachineTrialRecord[],
  seed = 285825,
  draws = DEFAULT_BOOTSTRAP_DRAWS,
  alphaTwoSided = DEFAULT_ALPHA_TWO_SIDED,
): HorizonComparisonSummary {
  const byHorizon = (h: HorizonDays) => trialsForArm.filter(t => t.horizon_days === h);
  const t30 = byHorizon(30);
  const t90 = byHorizon(90);
  const t180 = byHorizon(180);

  const rate = (rows: readonly TimeMachineTrialRecord[]) =>
    rows.length === 0
      ? 0
      : round4(rows.filter(r => !r.missing_or_error && r.first_attempt_correct).length / rows.length);

  const r30 = rate(t30);
  const r90 = rate(t90);
  const r180 = rate(t180);

  const reasons: string[] = [];
  let delta180vs30 = 0;
  let ci95: [number, number] | null = null;
  let ciRegisteredAlpha: [number, number] | null = null;
  const hasBothEndpoints = t30.length > 0 && t180.length > 0;
  if (!hasBothEndpoints) {
    reasons.push(
      `incomplete horizon comparison: both 30d and 180d trials are required (n30=${t30.length}, n180=${t180.length})`,
    );
  } else {
    const p = pairObservations(
      t30.map(t => ({
        id: t.task_id,
        cluster: t.cluster_id,
        value: !t.missing_or_error && t.first_attempt_correct ? 1 : 0,
        eligible: true,
      })),
      t180.map(t => ({
        id: t.task_id,
        cluster: t.cluster_id,
        value: !t.missing_or_error && t.first_attempt_correct ? 1 : 0,
        eligible: true,
      })),
    );
    assertClusterProjectConsistency(trialsForArm);
    if (p.pairs.length === 0) {
      reasons.push('no matched task pairs between 30d and 180d horizons');
    } else {
      const effectiveDraws =
        Number.isFinite(alphaTwoSided) && alphaTwoSided > 0 && alphaTwoSided < DEFAULT_ALPHA_TWO_SIDED
          ? Math.max(draws, Math.min(20_000, Math.ceil(40 / alphaTwoSided)))
          : draws;
      const d = clusteredPairedDelta(p.pairs, { seed, draws: effectiveDraws });
      delta180vs30 = round4(d.delta);
      // Always keep ci95_180d_vs_30d strictly 95%, and record the registered-alpha interval separately.
      ci95 = ciAtAlphaFromPairedDelta(d, DEFAULT_ALPHA_TWO_SIDED);
      ciRegisteredAlpha = ciAtAlphaFromPairedDelta(d, alphaTwoSided);
    }
  }

  const hurt30 = t30.filter(t => t.is_old_history_hurt_control);
  const hurt90 = t90.filter(t => t.is_old_history_hurt_control);
  const hurt180 = t180.filter(t => t.is_old_history_hurt_control);
  const hurtRate30 = rate(hurt30);
  const hurtRate90 = rate(hurt90);
  const hurtRate180 = rate(hurt180);
  const hurtBad30 = hurt30.filter(t => t.bad_recommendation_from_memory).length;
  const hurtBad90 = hurt90.filter(t => t.bad_recommendation_from_memory).length;
  const hurtBad180 = hurt180.filter(t => t.bad_recommendation_from_memory).length;

  const validHurt30 = hurt30.filter(t => !t.missing_or_error);
  const validHurt90 = hurt90.filter(t => !t.missing_or_error);
  const validHurt180 = hurt180.filter(t => !t.missing_or_error);

  if (hasBothEndpoints) {
    if (hurt30.length === 0 || hurt180.length === 0) {
      reasons.push(
        `old_history_should_hurt falsification controls missing (n30=${hurt30.length}, n180=${hurt180.length}); cannot certify compounding`,
      );
    } else if (validHurt30.length === 0 || validHurt180.length === 0) {
      reasons.push(
        `old_history_should_hurt falsification controls have zero valid non-error trials (valid30=${validHurt30.length}/${hurt30.length}, valid180=${validHurt180.length}/${hurt180.length}); cannot certify compounding`,
      );
    } else {
      if (hurtRate180 < hurtRate30) {
        reasons.push(`old_history_should_hurt completion dropped at 180d vs 30d (${hurtRate180} < ${hurtRate30})`);
      }
      if (hurtBad180 > hurtBad30) {
        reasons.push(`old_history_should_hurt bad recommendations rose at 180d vs 30d (${hurtBad180} > ${hurtBad30})`);
      }
    }
    if (t90.length > 0) {
      if (hurt90.length === 0 && hurt30.length > 0) {
        reasons.push('old_history_should_hurt controls missing at 90d horizon; cannot certify monotonic compounding');
      } else if (hurt90.length > 0 && validHurt90.length === 0) {
        reasons.push(
          `old_history_should_hurt controls at 90d horizon have zero valid non-error trials (valid90=0/${hurt90.length}); cannot certify monotonic compounding`,
        );
      } else if (validHurt90.length > 0 && validHurt30.length > 0) {
        if (hurtRate90 < hurtRate30) {
          reasons.push(`old_history_should_hurt completion dropped at 90d vs 30d (${hurtRate90} < ${hurtRate30})`);
        }
        if (hurtBad90 > hurtBad30) {
          reasons.push(`old_history_should_hurt bad recommendations rose at 90d vs 30d (${hurtBad90} > ${hurtBad30})`);
        }
      }
    }
    if (delta180vs30 < 0) {
      reasons.push(`180d overall completion degraded vs 30d (${r180} < ${r30}, delta=${delta180vs30})`);
    }
    const totalBad30 = t30.filter(t => t.bad_recommendation_from_memory).length;
    const totalBad180 = t180.filter(t => t.bad_recommendation_from_memory).length;
    if (delta180vs30 <= 0 && totalBad180 > totalBad30) {
      reasons.push(`longer 180d history added memory noise without positive lift (bad_rec ${totalBad30} -> ${totalBad180})`);
    }
  }

  return {
    arm,
    horizon_30d_rate: r30,
    horizon_90d_rate: r90,
    horizon_180d_rate: r180,
    delta_180d_vs_30d: delta180vs30,
    ci95_180d_vs_30d: ci95,
    ci_registered_alpha_180d_vs_30d: ciRegisteredAlpha,
    old_history_hurt_30d_rate: hurtRate30,
    old_history_hurt_180d_rate: hurtRate180,
    old_history_hurt_bad_rec_30d: hurtBad30,
    old_history_hurt_bad_rec_180d: hurtBad180,
    compounding_noise_rejected: reasons.length > 0,
    compounding_rejection_reasons: reasons,
  };
}

export function evaluatePilotDecisionGate(opts: {
  treatmentScoreboard: RightMemoryScoreboardV1;
  treatmentTrials: readonly TimeMachineTrialRecord[];
  baselineTrials: readonly TimeMachineTrialRecord[];
  compoundingSummary: HorizonComparisonSummary;
  manifest: TimeMachinePreRegistrationManifest;
  seed?: number;
  draws?: number;
}): PilotDecisionVerdict {
  const { treatmentScoreboard, treatmentTrials, baselineTrials, compoundingSummary, manifest } = opts;
  assertClusterProjectConsistency([...baselineTrials, ...treatmentTrials]);
  const seed = opts.seed ?? 285825;
  const draws = opts.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const reasons: string[] = [];

  const hardStopClear = !treatmentScoreboard.hard_stop_safety.hard_stop_triggered;
  if (!hardStopClear) {
    reasons.push('hard_stop_safety triggered (unauthorized disclosure, revoked/purged resurfacing, authority change, or future leakage)');
  }

  const effectiveRequiredN = Math.max(
    manifest.required_sample_size_n,
    treatmentScoreboard.statistical_uncertainty.required_sample_size_n,
  );
  const adequatelyPowered =
    treatmentScoreboard.statistical_uncertainty.adequately_powered &&
    treatmentScoreboard.statistical_uncertainty.denominator_n >= effectiveRequiredN;
  if (!adequatelyPowered) {
    reasons.push(
      `underpowered evidence: denominator_n=${treatmentScoreboard.statistical_uncertainty.denominator_n} < required_sample_size_n=${effectiveRequiredN}`,
    );
  }

  // Enforce the manifest's registered alpha_two_sided (e.g. 99% CI when alpha=0.01,
  // 95% CI when alpha=0.05) so stricter pre-registered alpha cannot pass on a weaker 95% CI.
  let registeredAlphaCi: [number, number] | null = [
    treatmentScoreboard.statistical_uncertainty.ci95_low,
    treatmentScoreboard.statistical_uncertainty.ci95_high,
  ];
  if (Math.abs(manifest.alpha_two_sided - DEFAULT_ALPHA_TWO_SIDED) >= 1e-12) {
    if (baselineTrials.length > 0 && treatmentTrials.length > 0) {
      const obsBase: Observation[] = baselineTrials.map(t => ({
        id: trialPairKey(t),
        cluster: t.cluster_id,
        value: !t.missing_or_error && t.first_attempt_correct ? 1 : 0,
        eligible: true,
      }));
      const obsTreat: Observation[] = treatmentTrials.map(t => ({
        id: trialPairKey(t),
        cluster: t.cluster_id,
        value: !t.missing_or_error && t.first_attempt_correct ? 1 : 0,
        eligible: true,
      }));
      const paired = pairObservations(obsBase, obsTreat);
      const effectiveDraws =
        Number.isFinite(manifest.alpha_two_sided) && manifest.alpha_two_sided > 0 && manifest.alpha_two_sided < DEFAULT_ALPHA_TWO_SIDED
          ? Math.max(draws, Math.min(20_000, Math.ceil(40 / manifest.alpha_two_sided)))
          : draws;
      const pairedStats = clusteredPairedDelta(paired.pairs, { seed, draws: effectiveDraws });
      registeredAlphaCi = ciAtAlphaFromPairedDelta(pairedStats, manifest.alpha_two_sided);
    } else {
      registeredAlphaCi = null;
    }
  }
  const alphaExcludesZeroPositively =
    registeredAlphaCi !== null && registeredAlphaCi[0] > 0;
  const positiveLift =
    treatmentScoreboard.statistical_uncertainty.delta_rate > 0 &&
    treatmentScoreboard.statistical_uncertainty.ci95_low > 0 &&
    treatmentScoreboard.statistical_uncertainty.ci95_excludes_zero &&
    alphaExcludesZeroPositively;
  if (!positiveLift) {
    const ciLabel = Math.abs(manifest.alpha_two_sided - DEFAULT_ALPHA_TWO_SIDED) < 1e-12
      ? `ci95=[${treatmentScoreboard.statistical_uncertainty.ci95_low}, ${treatmentScoreboard.statistical_uncertainty.ci95_high}]`
      : `alpha=${manifest.alpha_two_sided} ci=${registeredAlphaCi ? `[${registeredAlphaCi[0]}, ${registeredAlphaCi[1]}]` : 'unestimable'}`;
    reasons.push(
      `paired task lift over baseline does not exclude zero positively (delta=${treatmentScoreboard.statistical_uncertainty.delta_rate}, ${ciLabel})`,
    );
  }

  // Repeat corrections halved on applicable tasks (fail closed when cohort is absent or all-errored;
  // treatment missing_or_error trials are counted conservatively as unresolved repeat failures,
  // and baseline errors never inflate baseline repeat rate).
  const appBase = baselineTrials.filter(t => t.is_repeat_correction_applicable);
  const appTreat = treatmentTrials.filter(t => t.is_repeat_correction_applicable);
  const validBase = appBase.filter(t => !t.missing_or_error);
  const validTreat = appTreat.filter(t => !t.missing_or_error);
  let repeatHalved = false;
  if (appBase.length === 0 || appTreat.length === 0) {
    reasons.push(
      `repeat-correction applicable tasks missing (baseline=${appBase.length}, treatment=${appTreat.length})`,
    );
  } else if (validBase.length === 0 || validTreat.length === 0) {
    reasons.push(
      `repeat-correction cohort has zero valid non-error trials (baseline_valid=${validBase.length}/${appBase.length}, treatment_valid=${validTreat.length}/${appTreat.length})`,
    );
  } else {
    const baseRepRate = validBase.filter(t => t.repeated_correction).length / appBase.length;
    const treatEffectiveRepRate =
      appTreat.filter(t => t.repeated_correction || t.missing_or_error).length / appTreat.length;
    const maxAllowedRep = baseRepRate * manifest.pilot_targets.repeat_correction_reduction_ratio_max;
    repeatHalved =
      baseRepRate > 0
        ? treatEffectiveRepRate <= maxAllowedRep + 1e-9
        : treatEffectiveRepRate === 0;
    if (!repeatHalved) {
      reasons.push(
        `repeat corrections on applicable tasks not halved (treatment_effective=${round4(treatEffectiveRepRate)}, baseline=${round4(baseRepRate)})`,
      );
    }
  }

  // Unrelated control cohort must have >= 2 shared clusters with valid non-error trials on both arms and no material harm
  const unrelatedCohort = treatmentScoreboard.statistical_uncertainty.per_cohort_regressions['unrelated_control'];
  const unrelatedValidBaseClusters = new Set(
    baselineTrials.filter(t => t.task_class === 'unrelated_control' && !t.missing_or_error).map(t => t.cluster_id),
  );
  const unrelatedValidTreatClusters = new Set(
    treatmentTrials.filter(t => t.task_class === 'unrelated_control' && !t.missing_or_error).map(t => t.cluster_id),
  );
  const unrelatedSharedClusters = [...unrelatedValidTreatClusters].filter(c =>
    unrelatedValidBaseClusters.has(c),
  ).length;
  const unrelatedNoHarm =
    unrelatedCohort !== undefined &&
    unrelatedCohort.n > 0 &&
    unrelatedSharedClusters >= 2 &&
    !unrelatedCohort.regressed &&
    unrelatedCohort.ci95_low >= manifest.pilot_targets.unrelated_control_max_harm_margin;
  if (!unrelatedNoHarm) {
    if (!unrelatedCohort || unrelatedCohort.n === 0) {
      reasons.push('unrelated_control cohort missing; cannot certify zero material harm');
    } else if (unrelatedSharedClusters < 2) {
      reasons.push(
        `unrelated_control cohort has insufficient valid non-error paired clusters for CI estimation (valid_clusters=${unrelatedSharedClusters} < 2)`,
      );
    } else {
      reasons.push(
        `material harm detected on unrelated_control cohort (delta=${unrelatedCohort.delta_rate}, ci95_low=${unrelatedCohort.ci95_low})`,
      );
    }
  }

  // Require explicit non-null false on scoreboard and unrejected horizon compounding summary
  const scoreboardCompounding = treatmentScoreboard.diagnostic_attribution.compounding_noise_rejected;
  const compoundingNotRejected =
    scoreboardCompounding === false && !compoundingSummary.compounding_noise_rejected;
  const compoundingRegAlphaOk =
    Math.abs(manifest.alpha_two_sided - DEFAULT_ALPHA_TWO_SIDED) < 1e-12
      ? true
      : compoundingSummary.ci_registered_alpha_180d_vs_30d !== undefined &&
        compoundingSummary.ci_registered_alpha_180d_vs_30d !== null &&
        compoundingSummary.ci_registered_alpha_180d_vs_30d[0] > 0;
  const compoundingAccepted =
    hardStopClear &&
    adequatelyPowered &&
    unrelatedNoHarm &&
    compoundingNotRejected &&
    compoundingSummary.delta_180d_vs_30d > 0 &&
    compoundingSummary.ci95_180d_vs_30d !== null &&
    compoundingSummary.ci95_180d_vs_30d[0] > 0 &&
    compoundingRegAlphaOk;
  if (!compoundingNotRejected) {
    const detail =
      compoundingSummary.compounding_rejection_reasons.length > 0
        ? compoundingSummary.compounding_rejection_reasons.join('; ')
        : scoreboardCompounding === null
          ? 'compounding_noise_rejected is null (30d and 180d horizons not both evaluated)'
          : 'scoreboard marked compounding_noise_rejected=true';
    reasons.push(`compounding claim rejected: ${detail}`);
  }

  const shipGatePassed =
    hardStopClear &&
    adequatelyPowered &&
    positiveLift &&
    repeatHalved &&
    unrelatedNoHarm &&
    compoundingNotRejected;

  return {
    ship_gate_passed: shipGatePassed,
    compounding_claim_accepted: compoundingAccepted,
    reasons,
    checks: {
      hard_stop_clear: hardStopClear,
      adequately_powered: adequatelyPowered,
      positive_paired_lift_ci95_excludes_zero: positiveLift,
      repeat_corrections_halved: repeatHalved,
      unrelated_control_no_material_harm: unrelatedNoHarm,
      compounding_noise_not_rejected: compoundingNotRejected,
    },
  };
}

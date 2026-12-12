/**
 * Offline unit tests for Track A shared frontier eval-loop core:
 *   - Receipt v2 backward-compatible runtime_env provenance (eval/runner/receipt.ts)
 *   - Deterministic time-window interleaving (interleavePairedArms)
 *   - Multi-channel RewardChannels + FourAxisScorecard + aggregateMultiChannelRewards
 *   - Trajectory non-regression evaluation (OTQ / fix B -> break A)
 *   - Reasoning-model loop guards & defaults (FRONTIER_REASONING_DEFAULTS / model-defaults.ts)
 *   - Mandatory Stage-0 transcript audit generator & pre-counted launch gates
 *     (eval/runner/frontier-eval.ts, eval/runner/eval-hygiene.ts, eval/runner/prereg-practices.ts)
 *
 * Keyless: $0 paid API calls, zero network, zero host/path leaks.
 */

import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BENCHMARK_VERSION,
  MACHINE_LOCAL_PATH,
  RECEIPT_SCHEMA_VERSION,
  RESOURCE_ISOLATIONS,
  captureRuntimeEnv,
  loadReceipt,
  upgradeReceipt,
  validateReceipt,
  validateRuntimeEnv,
  validateStoredReceipt,
  writeReceipt,
  type Receipt,
  type RuntimeEnvProvenance,
} from '../../eval/runner/receipt.ts';
import {
  FRONTIER_REASONING_DEFAULTS,
  GEMINI_NEON_MIN_OUTPUT_TOKENS,
  MAX_SAFE_TIMER_MS,
  REASONING_MIN_OUTPUT_TOKENS,
  REASONING_TIMEOUT_FLOOR_MS,
  REWARD_CHANNELS_SCHEMA,
  STAGE0_TRANSCRIPT_AUDIT_SCHEMA,
  aggregateMultiChannelRewards,
  assertReasoningLoopConfig,
  buildRewardChannels,
  buildStage0TranscriptAudit,
  checkStage0TranscriptAuditReady,
  evaluateTrajectoryCheckpoints,
  getFrontierReasoningDefaults,
  hasAuditSensitiveContent,
  interleavePairedArms,
  isFrontierReasoningModel,
  normalizeReasoningModelId,
  redactAuditText,
  validateFourAxisScorecard,
  validateReasoningLoopConfig,
  validateRewardChannels,
  type RewardChannels,
  type Stage0TrialRecord,
} from '../../eval/runner/frontier-eval.ts';
import { COMPAT_PROVIDERS } from '../../eval/runner/providers/openai-compatible.ts';
import {
  FRONTIER_REASONING_DEFAULTS as MODEL_DEFAULTS_REASONING,
  assertReasoningLoopConfig as modelDefaultsAssertReasoning,
  defaultReasoningLoopConfig,
  getFrontierReasoningDefaults as modelDefaultsGetReasoning,
} from '../../eval/runner/model-defaults.ts';
import {
  checkStage0TranscriptAuditReady as hygieneCheckStage0Audit,
  formatEvalHygieneMarkdown,
  runEvalHygienePreflight,
  type AbNewVsBaselineRunConfig,
} from '../../eval/runner/eval-hygiene.ts';
import {
  checkEntry,
  checkStage0TranscriptAuditFile,
  checkStage0TranscriptAuditReady as preregCheckStage0Audit,
  type PracticeEntry,
} from '../../eval/runner/prereg-practices.ts';

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: 'cat-frontier-test',
    run_status: 'completed',
    verdict: 'pass',
    n_total: 10,
    n_scored: 10,
    completion_rate: 1,
    errors: [],
    publishable: true,
    gbrain_version: '0.60.835.0',
    gbrain_pin: 'github:garrytan/gbrain#v0.60.835.0',
    started_at: '2026-12-11T00:00:00Z',
    finished_at: '2026-12-11T00:01:00Z',
    ...overrides,
  };
}

function makeValidRuntimeEnv(overrides: Partial<RuntimeEnvProvenance> = {}): RuntimeEnvProvenance {
  return {
    cpu_count: 4,
    total_mem_mb: 16384,
    free_mem_mb: 8192,
    loadavg_1m: 0.75,
    platform: 'linux',
    arch: 'x64',
    utc_iso: '2026-12-11T15:30:00.000Z',
    resource_isolation: 'shared_host',
    ...overrides,
  };
}

function makeReward(overrides: Partial<RewardChannels> = {}): RewardChannels {
  return {
    task_id: 'task-1',
    binary_pass: true,
    submission_exists: true,
    build_or_parse_ok: true,
    checks_passed: 4,
    checks_total: 4,
    partial_score: 1,
    ...overrides,
  };
}

// ─── 1. Receipt v2 runtime_env provenance ────────────────────────────

describe('receipt v2 runtime_env provenance', () => {
  test('writeReceipt populates runtime_env automatically with default shared_host and zero host/home leaks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frontier-receipt-'));
    try {
      const path = join(dir, 'receipt.json');
      writeReceipt(path, makeReceipt());
      const loaded = loadReceipt(path);
      const env = loaded.runtime_env!;
      expect(env).toBeDefined();
      // gstack-timing-ok: verifies hardware cpu_count integer invariant, not elapsed CPU time
      expect(Number.isInteger(env.cpu_count) && env.cpu_count >= 1).toBe(true);
      expect(env.total_mem_mb).toBeGreaterThanOrEqual(0);
      expect(env.free_mem_mb).toBeGreaterThanOrEqual(0);
      expect(env.free_mem_mb).toBeLessThanOrEqual(env.total_mem_mb);
      expect(env.loadavg_1m).toBeGreaterThanOrEqual(0);
      expect(env.platform).toBe(process.platform);
      expect(env.arch).toBe(process.arch);
      expect(env.utc_iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(env.resource_isolation).toBe('shared_host');

      const serialized = JSON.stringify(env);
      expect(MACHINE_LOCAL_PATH.test(serialized)).toBe(false);
      expect(serialized).not.toContain(homedir());
      const host = hostname();
      if (host.length > 4 && host !== 'linux' && host !== 'darwin') {
        expect(serialized).not.toContain(host);
      }
      const user = userInfo().username;
      if (user.length > 4 && user !== 'linux' && user !== 'darwin') {
        expect(serialized).not.toContain(user);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('writeReceipt supports resource_isolation overrides and resource_floor / resource_ceiling_mult metadata', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frontier-receipt-opts-'));
    try {
      for (const iso of RESOURCE_ISOLATIONS) {
        const path = join(dir, iso + '.json');
        writeReceipt(path, makeReceipt(), {
          resource_isolation: iso,
          resource_floor: { cpu_count: 4, mem_mb: 8192 },
          resource_ceiling_mult: 3,
        });
        const loaded = loadReceipt(path);
        expect(loaded.runtime_env?.resource_isolation).toBe(iso);
        expect(loaded.runtime_env?.resource_floor).toEqual({ cpu_count: 4, mem_mb: 8192 });
        expect(loaded.runtime_env?.resource_ceiling_mult).toBe(3);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('backward compatibility: validateReceipt and validateStoredReceipt accept older v1 and v2 receipts without runtime_env', () => {
    const legacyV1: Receipt = { ...makeReceipt(), schema_version: 1 };
    expect(validateReceipt(legacyV1)).toEqual([]);
    expect(validateStoredReceipt(legacyV1)).toEqual([]);

    const olderV2 = upgradeReceipt(makeReceipt());
    expect(olderV2.runtime_env).toBeUndefined();
    expect(validateReceipt(olderV2)).toEqual([]);
    expect(validateStoredReceipt(olderV2)).toEqual([]);

    const withRuntimeEnv = upgradeReceipt(makeReceipt({ runtime_env: captureRuntimeEnv({ resource_isolation: 'vm' }) }));
    expect(validateReceipt(withRuntimeEnv)).toEqual([]);
    expect(validateStoredReceipt(withRuntimeEnv)).toEqual([]);
  });

  test('validateReceipt and writeReceipt reject malformed runtime_env and forbidden host/path fields', () => {
    expect(validateRuntimeEnv(null)).toEqual(['runtime_env must be an object']);
    expect(validateRuntimeEnv([])).toEqual(['runtime_env must be an object']);

    const badCases: Array<[string, Record<string, unknown>, string]> = [
      ['zero cpu_count', { ...makeValidRuntimeEnv(), cpu_count: 0 }, 'cpu_count'],
      ['fractional cpu_count', { ...makeValidRuntimeEnv(), cpu_count: 2.5 }, 'cpu_count'],
      ['free > total mem', { ...makeValidRuntimeEnv(), total_mem_mb: 4096, free_mem_mb: 5000 }, 'free_mem_mb cannot exceed'],
      ['negative loadavg', { ...makeValidRuntimeEnv(), loadavg_1m: -0.1 }, 'loadavg_1m'],
      ['bad utc_iso', { ...makeValidRuntimeEnv(), utc_iso: '2026-12-11 10:00:00' }, 'utc_iso'],
      ['bad resource_isolation', { ...makeValidRuntimeEnv(), resource_isolation: 'bare_metal' }, 'resource_isolation'],
      ['empty resource_floor', { ...makeValidRuntimeEnv(), resource_floor: {} }, 'resource_floor'],
      ['zero floor cpu', { ...makeValidRuntimeEnv(), resource_floor: { cpu_count: 0 } }, 'resource_floor.cpu_count'],
      ['ceiling < 1', { ...makeValidRuntimeEnv(), resource_ceiling_mult: 0.5 }, 'resource_ceiling_mult'],
      ['hostname leak', { ...makeValidRuntimeEnv(), hostname: 'box-01' }, 'hostname'],
      ['undeclared extra field', { ...makeValidRuntimeEnv(), box_note: 'private' }, 'undeclared field'],
      ['undeclared field inside resource_floor', { ...makeValidRuntimeEnv(), resource_floor: { cpu_count: 4, hostname: 'box-01', cwd: '/home/dev/app' } }, 'resource_floor contains undeclared field'],
      ['home path leak', { ...makeValidRuntimeEnv(), platform: '/home/dev/linux' }, 'platform'],
    ];

    for (const [label, env, expectedSubstring] of badCases) {
      const violations = validateReceipt(makeReceipt({ runtime_env: env as unknown as RuntimeEnvProvenance }));
      expect([label, violations.some(v => v.includes(expectedSubstring))]).toEqual([label, true]);
    }

    const dir = mkdtempSync(join(tmpdir(), 'frontier-receipt-bad-'));
    try {
      const badReceipt = makeReceipt({
        runtime_env: { ...makeValidRuntimeEnv(), resource_isolation: 'invalid' as never },
      });
      expect(() => writeReceipt(join(dir, 'bad.json'), badReceipt)).toThrow(/invalid receipt/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── 2. Deterministic Time-Window Interleaving ──────────────────────

describe('interleavePairedArms', () => {
  test('is 100% deterministic for a given seed and varies across distinct seeds', () => {
    const items = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8'];
    const arms = ['bare', 'treatment'] as const;

    const a1 = interleavePairedArms(items, arms, 20261211);
    const a2 = interleavePairedArms(items, arms, 20261211);
    expect(a1).toEqual(a2);

    const str1 = interleavePairedArms(items, arms, 'exp-stage0-seed');
    const str2 = interleavePairedArms(items, arms, 'exp-stage0-seed');
    expect(str1).toEqual(str2);

    // Collect order signatures across several seeds to verify seed sensitivity
    const signatures = new Set(
      [1, 2, 3, 4, 5, 6, 7, 8].map(s => interleavePairedArms(items, arms, s).map(x => x.arm).join(',')),
    );
    expect(signatures.size).toBeGreaterThan(2);
  });

  test('keeps paired arms adjacent per item window and counterbalances A,B / B,A in every 2-item block', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ id: 'item-' + i }));
    const schedule = interleavePairedArms(items, ['control', 'treatment'] as const, 42);
    expect(schedule).toHaveLength(24);

    let controlFirst = 0;
    let treatmentFirst = 0;
    for (let i = 0; i < items.length; i++) {
      const slot0 = schedule[2 * i]!;
      const slot1 = schedule[2 * i + 1]!;
      expect(slot0.window_index).toBe(i);
      expect(slot1.window_index).toBe(i);
      expect(slot0.item_index).toBe(i);
      expect(slot1.item_index).toBe(i);
      expect(slot0.position_in_window).toBe(0);
      expect(slot1.position_in_window).toBe(1);
      expect(slot0.item).toBe(items[i]);
      expect(slot1.item).toBe(items[i]);
      expect(new Set([slot0.arm, slot1.arm])).toEqual(new Set(['control', 'treatment']));
      if (slot0.arm === 'control') controlFirst += 1;
      else treatmentFirst += 1;
    }
    expect(controlFirst).toBe(6);
    expect(treatmentFirst).toBe(6);

    // Every pair of consecutive windows (2b, 2b+1) alternates first arm
    for (let b = 0; b < 6; b++) {
      const firstOfEven = schedule[4 * b]!.arm;
      const firstOfOdd = schedule[4 * b + 2]!.arm;
      expect(firstOfEven).not.toBe(firstOfOdd);
    }
  });

  test('balances 3-arm schedules across Latin-square blocks and handles empty items / invalid inputs', () => {
    const items = [1, 2, 3, 4, 5, 6];
    const schedule = interleavePairedArms(items, ['a', 'b', 'c'] as const, 'tri-arm');
    expect(schedule).toHaveLength(18);
    const firstCounts: Record<string, number> = { a: 0, b: 0, c: 0 };
    for (const entry of schedule) {
      if (entry.position_in_window === 0) firstCounts[entry.arm]! += 1;
    }
    expect(firstCounts).toEqual({ a: 2, b: 2, c: 2 });

    expect(interleavePairedArms([], ['a', 'b'], 1)).toEqual([]);
    expect(() => interleavePairedArms(['x'], [], 1)).toThrow(/at least one arm/);
    expect(() => interleavePairedArms(['x'], ['a', 'a'], 1)).toThrow(/duplicate arm/);
    expect(() => interleavePairedArms(['x'], ['a', '  '], 1)).toThrow(/non-empty string/);
    expect(() => interleavePairedArms(['x'], ['a', 'b'], Number.NaN)).toThrow(/seed must be finite/);
  });
});

// ─── 3. Multi-Channel RewardChannels + FourAxisScorecard ────────────

describe('RewardChannels + FourAxisScorecard + aggregateMultiChannelRewards', () => {
  test('aggregates pass@1, unbiased and exact pass^3, partial credit, 4-axis means, and separates infra errors', () => {
    const rewards: RewardChannels[] = [
      // Task T1: 3/3 pass -> pass@1=1, unbiased pass^3=1, exact p^3=1
      buildRewardChannels(makeReward({
        task_id: 'T1', trial_index: 0, binary_pass: true, checks_passed: 4, checks_total: 4, partial_score: 1.0,
        four_axis: { outcome: 1.0, process: 1.0, style_hygiene: 0.9, efficiency: 0.8 },
      })),
      buildRewardChannels(makeReward({
        task_id: 'T1', trial_index: 1, binary_pass: true, checks_passed: 4, checks_total: 4, partial_score: 1.0,
        four_axis: { outcome: 1.0, process: 0.8, style_hygiene: 0.9, efficiency: 0.8 },
      })),
      buildRewardChannels(makeReward({
        task_id: 'T1', trial_index: 2, binary_pass: true, checks_passed: 4, checks_total: 4, partial_score: 1.0,
        four_axis: { outcome: 1.0, process: 0.9, style_hygiene: 1.0, efficiency: 0.8 },
      })),
      // Task T2: 2/3 pass -> pass@1=2/3, unbiased pass^3=0, exact p^3=8/27
      buildRewardChannels(makeReward({
        task_id: 'T2', trial_index: 0, binary_pass: true, checks_passed: 4, checks_total: 4, partial_score: 1.0,
        four_axis: { outcome: 1.0, process: 0.7, style_hygiene: 0.8, efficiency: 0.6 },
      })),
      buildRewardChannels(makeReward({
        task_id: 'T2', trial_index: 1, binary_pass: true, checks_passed: 4, checks_total: 4, partial_score: 1.0,
      })),
      buildRewardChannels(makeReward({
        task_id: 'T2', trial_index: 2, binary_pass: false, submission_exists: true, build_or_parse_ok: false,
        checks_passed: 2, checks_total: 4, partial_score: 0.5,
      })),
      // Infra error on T2 (excluded from scored rates by default, reported separately)
      buildRewardChannels(makeReward({
        task_id: 'T2', trial_index: 3, binary_pass: false, submission_exists: false, build_or_parse_ok: false,
        checks_passed: 0, checks_total: 4, partial_score: 0, infra_error: true,
      })),
    ];

    const agg = aggregateMultiChannelRewards(rewards, { k: 3 });
    expect(agg.schema).toBe(REWARD_CHANNELS_SCHEMA);
    expect(agg.total_trials).toBe(7);
    expect(agg.scored_trials).toBe(6);
    expect(agg.tasks).toBe(2);
    expect(agg.infra_error_count).toBe(1);
    expect(agg.infra_error_rate).toBeCloseTo(1 / 7, 8);
    expect(agg.model_failure_count).toBe(1);
    expect(agg.model_failure_rate).toBeCloseTo(1 / 6, 8);
    expect(agg.pass_at_1).toBeCloseTo((1 + 2 / 3) / 2, 8);
    expect(agg.pass_hat_k.k).toBe(3);
    expect(agg.pass_hat_k.eligible_tasks).toBe(2);
    expect(agg.pass_hat_k.unbiased).toBeCloseTo((1 + 0) / 2, 8);
    expect(agg.pass_hat_k.exact_pk).toBeCloseTo((1 + (2 / 3) ** 3) / 2, 8);
    expect(agg.submission_rate).toBeCloseTo(1.0, 8);
    expect(agg.build_or_parse_rate).toBeCloseTo(5 / 6, 8);
    expect(agg.mean_partial_score).toBeCloseTo(5.5 / 6, 8);
    expect(agg.checks_passed_total).toBe(22);
    expect(agg.checks_total).toBe(24);
    expect(agg.micro_check_pass_rate).toBeCloseTo(22 / 24, 8);
    expect(agg.four_axis_n).toBe(4);
    expect(agg.four_axis_means?.outcome).toBeCloseTo(1.0, 8);
    expect(agg.four_axis_means?.process).toBeCloseTo((1.0 + 0.8 + 0.9 + 0.7) / 4, 8);
    expect(agg.four_axis_means?.style_hygiene).toBeCloseTo((0.9 + 0.9 + 1.0 + 0.8) / 4, 8);
    expect(agg.four_axis_means?.efficiency).toBeCloseTo((0.8 + 0.8 + 0.8 + 0.6) / 4, 8);
  });

  test('handles empty, all-infra-error, and single-trial (< k) sets cleanly without NaN', () => {
    const empty = aggregateMultiChannelRewards([]);
    expect(empty.pass_at_1).toBeNull();
    expect(empty.pass_hat_k.unbiased).toBeNull();
    expect(empty.mean_partial_score).toBeNull();
    expect(empty.four_axis_means).toBeNull();

    const allInfra = aggregateMultiChannelRewards([makeReward({ binary_pass: false, infra_error: true })]);
    expect(allInfra.infra_error_count).toBe(1);
    expect(allInfra.infra_error_rate).toBe(1);
    expect(allInfra.scored_trials).toBe(0);
    expect(allInfra.pass_at_1).toBeNull();

    // Even when exclude_infra_errors is false, infra errors are NOT double-counted as model failures
    const includedInfra = aggregateMultiChannelRewards(
      [
        makeReward({ task_id: 'T1', binary_pass: false, infra_error: true }),
        makeReward({ task_id: 'T2', binary_pass: false, infra_error: false }),
      ],
      { exclude_infra_errors: false },
    );
    expect(includedInfra.infra_error_count).toBe(1);
    expect(includedInfra.model_failure_count).toBe(1);

    const singleTrial = aggregateMultiChannelRewards([makeReward({ task_id: 'T1' })], { k: 3 });
    expect(singleTrial.pass_at_1).toBe(1);
    expect(singleTrial.pass_hat_k.unbiased).toBeNull();
    expect(singleTrial.pass_hat_k.exact_pk).toBe(1);
  });

  test('rejects malformed RewardChannels and FourAxisScorecard inputs', () => {
    expect(validateRewardChannels(null)).toEqual(['reward must be an object']);
    expect(validateRewardChannels(makeReward({ checks_passed: 5, checks_total: 4 }))).toContain('checks_passed cannot exceed checks_total');
    expect(validateRewardChannels(makeReward({ partial_score: 1.2 }))).toContain('partial_score must be a finite number in [0, 1]');
    expect(validateFourAxisScorecard({ outcome: 1, process: -0.1, style_hygiene: 0.5, efficiency: Number.NaN })).toHaveLength(2);
    expect(() => buildRewardChannels(makeReward({ partial_score: -0.1 }))).toThrow(/invalid RewardChannels/);
    expect(() => aggregateMultiChannelRewards([makeReward()], { k: 0 })).toThrow(/k must be a positive integer/);
    expect(() => aggregateMultiChannelRewards([makeReward({ checks_passed: 9, checks_total: 3 })])).toThrow(/rewards\[0\] invalid/);
    // All-infra-error task must not vanish and make unbiased pass^k look like 100%
    const partialCoverage = aggregateMultiChannelRewards(
      [
        makeReward({ task_id: 'T1', trial_index: 0, binary_pass: true }),
        makeReward({ task_id: 'T1', trial_index: 1, binary_pass: true }),
        makeReward({ task_id: 'T1', trial_index: 2, binary_pass: true }),
        makeReward({ task_id: 'T2', trial_index: 0, binary_pass: false, infra_error: true }),
        makeReward({ task_id: 'T2', trial_index: 1, binary_pass: false, infra_error: true }),
        makeReward({ task_id: 'T2', trial_index: 2, binary_pass: false, infra_error: true }),
      ],
      { k: 3 },
    );
    expect(partialCoverage.tasks_attempted).toBe(2);
    expect(partialCoverage.tasks).toBe(1);
    expect(partialCoverage.tasks_dropped_all_infra).toBe(1);
    expect(partialCoverage.pass_hat_k.eligible_tasks).toBe(1);
    expect(partialCoverage.pass_hat_k.unbiased).toBeNull();

    // Reject mixed arms (including armed + armless), duplicate (task_id, trial_index), and partial trial_index
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: 'T1', trial_index: 0, arm: 'bare' }),
      makeReward({ task_id: 'T1', trial_index: 1, arm: 'treatment' }),
    ])).toThrow(/mixed arms/);
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: 'T1', trial_index: 0, arm: 'bare' }),
      makeReward({ task_id: 'T1', trial_index: 1 }),
    ])).toThrow(/records with arm and records without arm/);
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: 'T1', trial_index: 0, arm: 'treatment' }),
      makeReward({ task_id: 'T1', trial_index: 0, arm: 'treatment' }),
    ])).toThrow(/duplicate \(task_id, trial_index\)/);
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: 'T1', trial_index: 0 }),
      makeReward({ task_id: 'T1' }),
    ])).toThrow(/trial_index must be present on all records/);
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: undefined, trial_index: 0 }),
    ])).toThrow(/trial_index without task_id/);
    expect(() => aggregateMultiChannelRewards([
      makeReward({ task_id: 'T1', binary_pass: true }),
      makeReward({ task_id: 'T1', binary_pass: true }),
      makeReward({ task_id: 'T1', binary_pass: true }),
    ], { k: 3 })).toThrow(/requires distinct trial_index/);
  });
});

// ─── 4. Trajectory Non-Regression (OTQ / fix B -> break A) ──────────

describe('evaluateTrajectoryCheckpoints', () => {
  test('detects classic fix-B-break-A regressions and oscillating checks accurately', () => {
    const res = evaluateTrajectoryCheckpoints([
      { step: 1, passed_check_ids: ['check-a', 'check-b'], total_checks: 4 },
      // Fixing check-c silently breaks check-a
      { step: 2, passed_check_ids: ['check-b', 'check-c'], total_checks: 4 },
      // Still broken at step 3 (not a second flip for check-a), check-d now passes
      { step: 3, passed_check_ids: ['check-b', 'check-c', 'check-d'], total_checks: 4 },
      // Recovery of check-a, but breaks check-b and check-d simultaneously
      { step: 4, passed_check_ids: ['check-a', 'check-c'], total_checks: 4 },
    ]);

    expect(res.checkpoint_count).toBe(4);
    expect(res.transitions).toBe(3);
    expect(res.regressive_flip_count).toBe(3);
    expect(res.regressive_flips).toEqual([
      [2, 'check-a'],
      [4, 'check-b'],
      [4, 'check-d'],
    ]);
    expect(res.regressed_check_ids).toEqual(['check-a', 'check-b', 'check-d']);
    expect(res.non_regressive_transitions).toBe(1);
    expect(res.monotonic_convergence).toBeCloseTo(1 / 3, 8);
    expect(res.is_monotonic).toBe(false);
    expect(res.peak_passed_count).toBe(3);
    expect(res.final_passed_count).toBe(2);
    expect(res.ever_passed_retention).toBeCloseTo(2 / 4, 8);
  });

  test('reports 1.0 monotonic_convergence on strictly non-regressive trajectories and empty/single snapshots', () => {
    const clean = evaluateTrajectoryCheckpoints([
      { step: 0, passed_check_ids: [] },
      { step: 1, passed_check_ids: ['A'] },
      { step: 2, passed_check_ids: ['A', 'B'] },
      { step: 3, passed_check_ids: ['A', 'B', 'C'] },
    ]);
    expect(clean.regressive_flip_count).toBe(0);
    expect(clean.regressive_flips).toEqual([]);
    expect(clean.monotonic_convergence).toBe(1);
    expect(clean.is_monotonic).toBe(true);
    expect(clean.ever_passed_retention).toBe(1);

    expect(evaluateTrajectoryCheckpoints([]).monotonic_convergence).toBe(1);
    expect(evaluateTrajectoryCheckpoints([{ step: 1, passed_check_ids: ['A'] }]).monotonic_convergence).toBe(1);
  });

  test('rejects out-of-order steps, duplicate steps, empty check IDs, or passed > total_checks', () => {
    expect(() => evaluateTrajectoryCheckpoints([
      { step: 2, passed_check_ids: ['A'] },
      { step: 2, passed_check_ids: ['A'] },
    ])).toThrow(/strictly increasing/);
    expect(() => evaluateTrajectoryCheckpoints([
      { step: 3, passed_check_ids: ['A'] },
      { step: 1, passed_check_ids: ['A'] },
    ])).toThrow(/strictly increasing/);
    expect(() => evaluateTrajectoryCheckpoints([{ step: 1, passed_check_ids: [''] }])).toThrow(/non-empty strings/);
    expect(() => evaluateTrajectoryCheckpoints([{ step: 1, passed_check_ids: ['A', 'B'], total_checks: 1 }])).toThrow(/exceeding total_checks/);
  });
});

// ─── 5. Reasoning-Model Guard & model-defaults.ts wiring ────────────

describe('assertReasoningLoopConfig & FRONTIER_REASONING_DEFAULTS', () => {
  test('accepts safe defaults for all four frontier reasoning models with or without provider prefix/date', () => {
    const models = [
      'claude-opus-5-5',
      'anthropic:claude-opus-5-5-20261101',
      'gemini-4-neon',
      'google/gemini-4-neon',
      'gemini:gemini-4-neon',
      'gemini-4-carbon',
      'openrouter:google/gemini-4-carbon',
      'particle-1',
      'particle:particle-1',
    ];
    for (const model of models) {
      expect(isFrontierReasoningModel(model)).toBe(true);
      const defaults = getFrontierReasoningDefaults(model);
      expect(defaults).not.toBeNull();
      expect(defaults!.timeout_ms).toBeGreaterThanOrEqual(REASONING_TIMEOUT_FLOOR_MS);
      expect(defaults!.max_output_tokens).toBeGreaterThan(16_384);
      expect(defaults!.thinking_budget).toBeLessThan(defaults!.max_output_tokens);

      const cfg = defaultReasoningLoopConfig(model);
      expect(cfg).not.toBeNull();
      const resolved = assertReasoningLoopConfig(cfg!);
      expect(resolved.is_reasoning_model).toBe(true);
      expect(resolved.timeout_ms).toBeGreaterThanOrEqual(300_000);
      expect(modelDefaultsAssertReasoning(cfg!)).toEqual(resolved);
    }
    expect(MODEL_DEFAULTS_REASONING).toBe(FRONTIER_REASONING_DEFAULTS);
    expect(modelDefaultsGetReasoning('gemini:gemini-4-neon')).toEqual(FRONTIER_REASONING_DEFAULTS['gemini-4-neon']);
    expect(normalizeReasoningModelId('openrouter:google/gemini-4-carbon-20261201')).toBe('gemini-4-carbon');
    // Vertex @version and -latest aliases must not bypass frontier reasoning floors, and prototype keys must not match
    expect(normalizeReasoningModelId('claude-opus-5-5@20261101')).toBe('claude-opus-5-5');
    expect(normalizeReasoningModelId('anthropic/claude-opus-5-5-latest')).toBe('claude-opus-5-5');
    expect(isFrontierReasoningModel('claude-opus-5-5@20261101')).toBe(true);
    expect(isFrontierReasoningModel('anthropic/claude-opus-5-5-latest')).toBe(true);
    expect(validateReasoningLoopConfig({ model: 'claude-opus-5-5@20261101', timeout_ms: 1_000, max_output_tokens: 4_096 }).length).toBeGreaterThan(0);
    expect(isFrontierReasoningModel('constructor')).toBe(false);
    expect(getFrontierReasoningDefaults('constructor')).toBeNull();
    expect(isFrontierReasoningModel('toString')).toBe(false);
    expect(normalizeReasoningModelId('google/gemini-4-neon:thinking')).toBe('gemini-4-neon');
    expect(normalizeReasoningModelId('anthropic/claude-opus-5-5:beta')).toBe('claude-opus-5-5');
    expect(normalizeReasoningModelId('gemini-4-neon-preview')).toBe('gemini-4-neon');
    expect(validateReasoningLoopConfig({ model: 'google/gemini-4-neon:thinking', timeout_ms: 30_000, max_output_tokens: 8_000 }).length).toBeGreaterThan(0);
  });

  test('rejects <300s timeouts, 16K silent truncation, uncapped 65K+ outputs, missing thinking_budget, and thinking >= output', () => {
    // 120s timeout (the exact Wave 3A Carbon timeout abort bug)
    expect(() => assertReasoningLoopConfig({
      model: 'google/gemini-4-carbon',
      timeout_ms: 120_000,
      max_output_tokens: 24_576,
      thinking_budget: 16_384,
    })).toThrow(/300000/);

    // 16K silent truncation cliff
    expect(() => assertReasoningLoopConfig({
      model: 'gemini:gemini-4-neon',
      timeout_ms: 300_000,
      max_output_tokens: 16_384,
      thinking_budget: 8_192,
    })).toThrow(/16K truncation/);

    // Uncapped 65K blowup on Neon/Carbon
    expect(() => assertReasoningLoopConfig({
      model: 'gemini-4-neon',
      timeout_ms: 300_000,
      max_output_tokens: 65_536,
      thinking_budget: 16_384,
    })).toThrow(/exceeds ceiling/);

    // Missing thinking_budget (unbounded thinking loop)
    expect(() => assertReasoningLoopConfig({
      model: 'claude-opus-5-5',
      timeout_ms: 300_000,
      max_output_tokens: 24_576,
    })).toThrow(/thinking_budget/);

    // thinking_budget === max_output_tokens (starves final output -> empty JSON)
    expect(() => assertReasoningLoopConfig({
      model: 'particle:particle-1',
      timeout_ms: 300_000,
      max_output_tokens: 24_576,
      thinking_budget: 24_576,
    })).toThrow(/strictly less than max_output_tokens/);

    expect(REASONING_MIN_OUTPUT_TOKENS).toBeGreaterThan(16_384);
    expect(validateReasoningLoopConfig(null)).toEqual(['reasoning loop config must be an object']);

    // Non-reasoning model passes with smaller timeout while still validating positive numbers
    const nonReasoning = assertReasoningLoopConfig({ model: 'gpt-6-luna', timeout_ms: 60_000, max_output_tokens: 4_096 });
    expect(nonReasoning.is_reasoning_model).toBe(false);
    expect(defaultReasoningLoopConfig('gpt-6-luna')).toBeNull();
  });

  test('aligns gemini-4-neon output floor with 32768 and rejects timeout_ms above 32-bit timer max', () => {
    const providerNeonFloor = COMPAT_PROVIDERS.gemini!.models['gemini-4-neon']!.output_floor;
    expect(providerNeonFloor).toBe(32_768);
    expect(GEMINI_NEON_MIN_OUTPUT_TOKENS).toBe(providerNeonFloor);
    expect(FRONTIER_REASONING_DEFAULTS['gemini-4-neon'].min_output_tokens).toBe(providerNeonFloor);
    expect(FRONTIER_REASONING_DEFAULTS['gemini-4-neon'].max_output_tokens).toBe(providerNeonFloor);

    // 24K is below Neon's 32,768 floor; 32,768 passes
    expect(() => assertReasoningLoopConfig({
      model: 'gemini:gemini-4-neon',
      timeout_ms: 300_000,
      max_output_tokens: 24_576,
      thinking_budget: 16_384,
    })).toThrow(/below 32768/);
    expect(assertReasoningLoopConfig({
      model: 'gemini:gemini-4-neon',
      timeout_ms: 300_000,
      max_output_tokens: 32_768,
      thinking_budget: 16_384,
    }).max_output_tokens).toBe(32_768);

    // 32-bit signed timer upper bound (2_147_483_647ms accepted, above rejected for reasoning and non-reasoning)
    expect(MAX_SAFE_TIMER_MS).toBe(2_147_483_647);
    expect(assertReasoningLoopConfig({
      model: 'claude-opus-5-5',
      timeout_ms: MAX_SAFE_TIMER_MS,
      max_output_tokens: 24_576,
      thinking_budget: 16_384,
    }).timeout_ms).toBe(MAX_SAFE_TIMER_MS);
    expect(assertReasoningLoopConfig({
      model: 'gpt-6-luna',
      timeout_ms: MAX_SAFE_TIMER_MS,
      max_output_tokens: 4_096,
    }).timeout_ms).toBe(MAX_SAFE_TIMER_MS);

    expect(() => assertReasoningLoopConfig({
      model: 'claude-opus-5-5',
      timeout_ms: MAX_SAFE_TIMER_MS + 1,
      max_output_tokens: 24_576,
      thinking_budget: 16_384,
    })).toThrow(/32-bit timer max/);
    expect(() => assertReasoningLoopConfig({
      model: 'gemini-4-neon',
      timeout_ms: MAX_SAFE_TIMER_MS + 0.5,
      max_output_tokens: 32_768,
      thinking_budget: 16_384,
    })).toThrow(/32-bit timer max/);
    expect(() => assertReasoningLoopConfig({
      model: 'gpt-6-luna',
      timeout_ms: MAX_SAFE_TIMER_MS + 1,
      max_output_tokens: 4_096,
    })).toThrow(/32-bit timer max/);
  });
});

// ─── 6. Stage-0 Transcript Audit Generator & Launch Gates ───────────

describe('buildStage0TranscriptAudit & checkStage0TranscriptAuditReady', () => {
  test('deterministically selects 5-10 highest-signal trials covering every signal category and redacts secrets & paths', () => {
    // Assemble synthetic credential-shaped strings from joined parts (never literal tokens in source).
    const syntheticApiKey = ['sk', 'ant', 'syntheticTestKey99887766'].join('-');
    const syntheticBearer = ['Bear', 'er ', 'tok_synthetic_998877665544'].join('');
    const syntheticDbUrl = ['post', 'gres://', 'evaluser', ':', 'evalpass99', '@db.example:5432/mem'].join('');

    const trials: Stage0TrialRecord[] = [
      // Clean passes (should NOT be selected)
      { trial_id: 'pass-1', task_id: 't01', arm: 'treatment', binary_pass: true, partial_score: 1 },
      { trial_id: 'pass-2', task_id: 't02', arm: 'treatment', binary_pass: true, partial_score: 1 },
      // Infra error with synthetic secret + home/workspace/capy paths
      {
        trial_id: 'infra-1',
        task_id: 't03',
        arm: 'treatment',
        model: 'gemini:gemini-4-neon',
        binary_pass: false,
        infra_error: true,
        error_message: 'HTTP 502 with ' + syntheticBearer + ' key=' + syntheticApiKey + ' db=' + syntheticDbUrl,
        transcript_excerpt: 'Reading /home/alice/.capy/work/run/trace.jsonl and /workspace/gbrain-evals/eval/runner/foo.ts',
        transcript_path: '/Users/bob/runs/stage0/infra-1.jsonl',
      },
      // Regressive flip trial
      {
        trial_id: 'regress-1',
        task_id: 't04',
        arm: 'treatment',
        binary_pass: false,
        partial_score: 0.5,
        regressive_flip_count: 2,
        transcript_excerpt: 'Fixed check-b but broke check-a in /tmp/sandbox/out.json',
      },
      // Unexpected pass (negative control misfire)
      {
        trial_id: 'unexp-1',
        task_id: 't05',
        arm: 'treatment',
        binary_pass: true,
        invocation_type: 'negative_control',
        should_trigger: false,
        triggered: true,
      },
      // Regular failed trials (8 of them -> total 11 signal trials, capped at max_samples=8)
      ...Array.from({ length: 8 }, (_, idx): Stage0TrialRecord => ({
        trial_id: 'fail-' + String(idx + 1).padStart(2, '0'),
        task_id: 't' + String(10 + idx),
        arm: idx % 2 === 0 ? 'bare' : 'treatment',
        binary_pass: false,
        partial_score: idx / 10,
      })),
    ];

    const out1 = buildStage0TranscriptAudit({
      run_id: 'stage0-track-a-smoke',
      trials,
      max_samples: 8,
      created_at: '2026-12-11T16:00:00.000Z',
    });
    const out2 = buildStage0TranscriptAudit({
      run_id: 'stage0-track-a-smoke',
      trials,
      max_samples: 8,
      created_at: '2026-12-11T16:00:00.000Z',
    });

    expect(out1).toEqual(out2);
    expect(out1.json.schema).toBe(STAGE0_TRANSCRIPT_AUDIT_SCHEMA);
    expect(out1.json.total_trials).toBe(13);
    expect(out1.json.signal_trial_count).toBe(11);
    expect(out1.json.selected_count).toBe(8);
    expect(out1.json.signal_counts).toEqual({
      infra_error: 1,
      regressive_flip: 1,
      unexpected_pass: 1,
      failed_trial: 10,
    });

    const selectedIds = new Set(out1.json.items.map(i => i.trial_id));
    expect(selectedIds.has('infra-1')).toBe(true);
    expect(selectedIds.has('regress-1')).toBe(true);
    expect(selectedIds.has('unexp-1')).toBe(true);
    expect(selectedIds.has('pass-1')).toBe(false);

    // Zero secret or machine-local path leaks in BOTH json and markdown
    const serialized = JSON.stringify(out1.json) + '\n' + out1.markdown;
    expect(serialized).not.toContain(syntheticApiKey);
    expect(serialized).not.toContain('tok_synthetic_998877665544');
    expect(serialized).not.toContain('evalpass99');
    expect(serialized).not.toContain('/home/alice');
    expect(serialized).not.toContain('/Users/bob');
    expect(serialized).not.toContain('/workspace/gbrain-evals');
    expect(serialized).not.toContain('~/.capy/');
    expect(serialized).not.toContain('/tmp/sandbox');
    expect(MACHINE_LOCAL_PATH.test(serialized)).toBe(false);
    expect(out1.markdown).toContain('# Stage-0 Transcript Audit: stage0-track-a-smoke');
    expect(out1.markdown).toContain('## Pre-Counted Wave Gate Checklist');

    // Direct redactAuditText check on Windows home path & JSON-quoted opaque credentials (while preserving *_tokens counts)
    expect(redactAuditText('Error reading C:\\Users\\devbox\\secret.txt')).toBe('Error reading ~\\secret.txt');
    const opaqueVal = ['opaque', 'Secret', 'Value9876'].join('_');
    const jsonLog = '{"api_key": "' + opaqueVal + '", "authorization": "Custom ' + opaqueVal + '", "output_tokens": 24576}';
    const redactedJsonLog = redactAuditText(jsonLog);
    expect(redactedJsonLog).not.toContain(opaqueVal);
    expect(redactedJsonLog).toContain('"api_key": "[REDACTED]"');
    expect(redactedJsonLog).toContain('"authorization": "[REDACTED]"');
    expect(redactedJsonLog).toContain('"output_tokens": 24576');

    // Audit JSON + Markdown both strip JSON-quoted opaque credentials
    const jsonLogAudit = buildStage0TranscriptAudit({
      run_id: 'json-log-redaction',
      trials: [{
        trial_id: 'j-1',
        task_id: 't-j1',
        arm: 'treatment',
        binary_pass: false,
        error_message: jsonLog,
        transcript_excerpt: jsonLog,
      }],
      max_samples: 5,
      created_at: '2026-12-11T16:30:00.000Z',
    });
    const combinedJsonLog = JSON.stringify(jsonLogAudit.json) + '\n' + jsonLogAudit.markdown;
    expect(combinedJsonLog).not.toContain(opaqueVal);
    expect(combinedJsonLog).toContain('"output_tokens": 24576');

    // Apostrophe inside double-quoted credential, escaped JSON quotes, unquoted Authorization & *-key headers, and linear speed on 40K alphanumeric runs
    const apostrophePwd = ['it', 's', opaqueVal].join("'");
    expect(redactAuditText('{"password": "' + apostrophePwd + '"}')).toBe('{"password": "[REDACTED]"}');
    expect(redactAuditText('{\"password\": \"' + opaqueVal + '\"}')).toBe('{\"password\": \"[REDACTED]\"}');
    expect(redactAuditText('Authorization: ' + opaqueVal + ' x-particle-key: ' + opaqueVal)).not.toContain(opaqueVal);
    // Non-Bearer Authorization schemes (e.g. GitHub token + fine-grained PAT) must redact the entire header value
    const syntheticPat = ['github', 'pat', '11ABCDEF1234567890'].join('_');
    const redactedAuthPat = redactAuditText('Authorization: token ' + syntheticPat);
    expect(redactedAuthPat).toBe('Authorization: [REDACTED]');
    expect(redactedAuthPat).not.toContain(syntheticPat);
    expect(redactAuditText('leaked ' + syntheticPat)).toBe('leaked [REDACTED_KEY]');
    // Quoted key + unquoted value and prefixed token value (no double brackets)
    const syntheticPrefixedKey = ['sk', 'ant', 'test1234567890'].join('-');
    expect(redactAuditText('api_key=' + syntheticPrefixedKey)).toBe('api_key=[REDACTED_KEY]');
    expect(redactAuditText('{"token":' + opaqueVal + '}')).toBe('{"token":[REDACTED]}');
    // Voyage (pa-), Google (AQ.), AWS (AKIA), PEM block, *_KEY env assignments, and Cookie headers
    const syntheticVoyage = ['pa', '1234567890abcdefghij1234567890ab'].join('-');
    const syntheticGoogleAq = ['AQ', 'Ab8RN6L1234567890abcdef'].join('.');
    const syntheticAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const syntheticPem = ['-----BEGIN ', 'PRIVATE KEY-----\nabc123\n-----END ', 'PRIVATE KEY-----'].join('');
    expect(redactAuditText('err ' + syntheticVoyage)).toBe('err [REDACTED_KEY]');
    expect(redactAuditText('err ' + syntheticGoogleAq)).toBe('err [REDACTED_KEY]');
    expect(redactAuditText('err ' + syntheticAws)).toBe('err [REDACTED_KEY]');
    expect(redactAuditText(syntheticPem)).toBe('[REDACTED_KEY]');
    expect(redactAuditText('OPENAI_KEY=' + opaqueVal + ' Cookie: ' + opaqueVal)).toBe('OPENAI_KEY=[REDACTED] Cookie: [REDACTED]');
    // Multiline Authorization header boundary stays valid after newline flattening, and ordinary prose / URLs are preserved
    expect(redactAuditText('Authorization: ' + opaqueVal + '\nrequest failed')).toBe('Authorization: [REDACTED]; request failed');
    expect(redactAuditText('Authorization: [REDACTED]\nrequest failed')).toBe('Authorization: [REDACTED]; request failed');
    expect(redactAuditText('Basic understanding of token generation at https://example.com/home/page')).toBe(
      'Basic understanding of token generation at https://example.com/home/page',
    );
    // Truncating near [REDACTED] must never leave a partial marker that fails readiness
    const nearCutoff = 'x'.repeat(390) + ' token=' + opaqueVal;
    const truncatedAudit = buildStage0TranscriptAudit({
      run_id: 'truncation-safe',
      trials: [{
        trial_id: 'tr-1',
        task_id: 'tk-1',
        arm: 'treatment',
        binary_pass: false,
        transcript_excerpt: nearCutoff,
      }],
      max_samples: 5,
      created_at: '2026-12-11T16:30:00.000Z',
    }).json;
    const reviewedTrunc = {
      ...truncatedAudit,
      audit_completed: true,
      auditor: 'alice',
      gate_checks: {
        no_grader_false_rejections: true,
        no_grader_exploits: true,
        treatment_activation_verified: true,
        no_truncation_or_runaway_loops: true,
      },
      items: truncatedAudit.items.map(it => ({ ...it, reviewed: true, disposition: 'valid_model_failure' as const })),
    };
    expect(checkStage0TranscriptAuditReady(reviewedTrunc, { expected_run_id: 'truncation-safe' }).ready).toBe(true);
    // Unsafe identifiers (machine paths, URL credentials) and malformed numeric fields rejected by builder without echoing raw secrets
    const urlCredId = ['https://dev', opaqueVal + '@internal.example/task'].join(':');
    expect(() => buildStage0TranscriptAudit({
      run_id: 'safe-run',
      trials: [{ trial_id: '/home/dev/transcripts/t1', task_id: 'tk-1', arm: 'treatment', binary_pass: false }],
    })).toThrow(/trials\[0\]\.trial_id must not contain machine-local paths or credentials/);
    let caughtUrlMsg = '';
    try {
      buildStage0TranscriptAudit({
        run_id: 'safe-run',
        trials: [{ trial_id: urlCredId, task_id: 'tk-1', arm: 'treatment', binary_pass: false }],
      });
    } catch (e) {
      caughtUrlMsg = e instanceof Error ? e.message : String(e);
    }
    expect(caughtUrlMsg).toContain('trials[0].trial_id');
    expect(caughtUrlMsg).not.toContain(opaqueVal);
    expect(() => buildStage0TranscriptAudit({
      run_id: 'r'.repeat(130),
      trials: [{ trial_id: 't1', task_id: 'tk1', arm: 'treatment', binary_pass: false }],
    })).toThrow(/at most 120 characters/);
    expect(() => buildStage0TranscriptAudit({
      run_id: 'safe-run',
      trials: [{ trial_id: 't1', task_id: 'tk1', arm: 'treatment', binary_pass: false, partial_score: '0.5' as unknown as number }],
    })).toThrow(/trials\[0\]\.partial_score/);
    expect(() => buildStage0TranscriptAudit({
      run_id: 'safe-run',
      trials: [{ trial_id: 't1', task_id: 'tk1', arm: 'treatment', binary_pass: false, regressive_flip_count: Number.NaN }],
    })).toThrow(/trials\[0\]\.regressive_flip_count/);
    const t0 = performance.now();
    redactAuditText('a'.repeat(40_000));
    // gstack-timing-ok: O(N) regex non-backtracking regression bound on 40k alphanumeric input
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test('checkStage0TranscriptAuditReady blocks unreviewed audits, grader bugs, and leaked paths; passes completed clean audits', () => {
    const trials: Stage0TrialRecord[] = Array.from({ length: 6 }, (_, i) => ({
      trial_id: 'trial-' + (i + 1),
      task_id: 'task-' + (i + 1),
      arm: 'treatment',
      binary_pass: false,
      partial_score: 0.2,
    }));
    const built = buildStage0TranscriptAudit({
      run_id: 'stage0-ready-test',
      trials,
      max_samples: 5,
      created_at: '2026-12-11T16:00:00.000Z',
    });

    // Fresh unreviewed audit must fail closed
    const unreviewed = checkStage0TranscriptAuditReady(built.json);
    expect(unreviewed.ready).toBe(false);
    expect(unreviewed.problems.some(p => p.includes('audit_completed'))).toBe(true);
    expect(unreviewed.problems.some(p => p.includes('auditor'))).toBe(true);
    expect(unreviewed.problems.some(p => p.includes('gate_checks.no_grader_false_rejections'))).toBe(true);

    // Complete audit with all items reviewed and valid dispositions
    const completed = structuredClone(built.json);
    completed.audit_completed = true;
    completed.auditor = 'eval-lead';
    completed.gate_checks = {
      no_grader_false_rejections: true,
      no_grader_exploits: true,
      treatment_activation_verified: true,
      no_truncation_or_runaway_loops: true,
    };
    for (const item of completed.items) {
      item.reviewed = true;
      item.disposition = 'valid_model_failure';
      item.notes = 'Verified expected model reasoning miss.';
    }
    const readyRes = checkStage0TranscriptAuditReady(completed);
    expect(readyRes).toEqual({
      ready: true,
      problems: [],
      selected_count: 5,
      reviewed_count: 5,
      unresolved_grader_defects: 0,
    });

    // Flagging a grader_bug blocks scaling
    const withGraderBug = structuredClone(completed);
    withGraderBug.items[0]!.disposition = 'grader_bug';
    const defectRes = checkStage0TranscriptAuditReady(withGraderBug);
    expect(defectRes.ready).toBe(false);
    expect(defectRes.unresolved_grader_defects).toBe(1);
    expect(defectRes.problems.some(p => p.includes('grader_bug'))).toBe(true);

    // Leaked machine path in notes blocks scaling
    const withPathLeak = structuredClone(completed);
    withPathLeak.items[0]!.notes = 'Saw output at /home/dev/out.json';
    const leakRes = checkStage0TranscriptAuditReady(withPathLeak);
    expect(leakRes.ready).toBe(false);
    expect(leakRes.problems.some(p => p.includes('machine-local path'))).toBe(true);

    // Duplicate trial_id blocks scaling
    const withDup = structuredClone(completed);
    withDup.items[1]!.trial_id = withDup.items[0]!.trial_id;
    expect(checkStage0TranscriptAuditReady(withDup).ready).toBe(false);

    // max_samples=1 cannot lower the 5-review launch floor when 6 failed trials exist
    const underSampled = buildStage0TranscriptAudit({
      run_id: 'stage0-undersampled',
      trials,
      max_samples: 1,
      created_at: '2026-12-11T16:30:00.000Z',
    }).json;
    underSampled.audit_completed = true;
    underSampled.auditor = 'eval-lead';
    underSampled.gate_checks = {
      no_grader_false_rejections: true,
      no_grader_exploits: true,
      treatment_activation_verified: true,
      no_truncation_or_runaway_loops: true,
    };
    underSampled.items[0]!.reviewed = true;
    underSampled.items[0]!.disposition = 'valid_model_failure';
    const underRes = checkStage0TranscriptAuditReady(underSampled);
    expect(underRes.ready).toBe(false);
    expect(underRes.problems.some(p => p.includes('below required minimum 5'))).toBe(true);

    // Empty Stage-0 run (total_trials === 0) cannot unlock a counted wave
    const emptyStage0 = buildStage0TranscriptAudit({ run_id: 'empty-s0', trials: [], created_at: '2026-12-11T16:30:00.000Z' }).json;
    emptyStage0.audit_completed = true;
    emptyStage0.auditor = 'eval-lead';
    emptyStage0.gate_checks = { ...completed.gate_checks };
    expect(checkStage0TranscriptAuditReady(emptyStage0).problems.some(p => p.includes('total_trials must be >= 1'))).toBe(true);

    // Hand-written credential or backtick-wrapped path in notes fails readiness
    const withSecretNote = structuredClone(completed);
    withSecretNote.items[0]!.notes = 'saw ' + ['api', 'key'].join('_') + '=' + ['raw', 'Val9876'].join('');
    expect(checkStage0TranscriptAuditReady(withSecretNote).problems.some(p => p.includes('unredacted credential'))).toBe(true);

    const withBacktickPath = structuredClone(completed);
    withBacktickPath.items[0]!.notes = 'checked `/home/dev/trace.jsonl`';
    expect(checkStage0TranscriptAuditReady(withBacktickPath).problems.some(p => p.includes('machine-local path'))).toBe(true);

    // expected_run_id binding & min_reviewed_when_signals_exist validation
    expect(checkStage0TranscriptAuditReady(completed, { expected_run_id: 'other-run' }).problems.some(p => p.includes('expected_run_id'))).toBe(true);
    expect(checkStage0TranscriptAuditReady(completed, { expected_run_id: 'stage0-ready-test' }).ready).toBe(true);
    expect(checkStage0TranscriptAuditReady(completed, { min_reviewed_when_signals_exist: 0 }).ready).toBe(false);
  });

  test('integrates cleanly with eval-hygiene.ts preflight and prereg-practices.ts checkEntry without breaking existing behavior', async () => {
    expect(hygieneCheckStage0Audit).toBe(checkStage0TranscriptAuditReady);
    expect(preregCheckStage0Audit).toBe(checkStage0TranscriptAuditReady);

    const trials: Stage0TrialRecord[] = Array.from({ length: 5 }, (_, i) => ({
      trial_id: 's0-' + i,
      task_id: 't-' + i,
      arm: 'gbrain-treatment',
      binary_pass: false,
      partial_score: 0.25,
    }));
    const pendingAudit = buildStage0TranscriptAudit({
      run_id: 'hygiene-s0',
      trials,
      max_samples: 5,
      created_at: '2026-12-11T16:00:00.000Z',
    }).json;

    const readyAudit = structuredClone(pendingAudit);
    readyAudit.audit_completed = true;
    readyAudit.auditor = 'eval-lead';
    readyAudit.gate_checks = {
      no_grader_false_rejections: true,
      no_grader_exploits: true,
      treatment_activation_verified: true,
      no_truncation_or_runaway_loops: true,
    };
    for (const item of readyAudit.items) {
      item.reviewed = true;
      item.disposition = 'valid_model_failure';
    }

    const abConfig: AbNewVsBaselineRunConfig = {
      run_id: 'ab-s0-check',
      mode: 'ab-new-vs-baseline',
      baseline: {
        id: 'gbrain-baseline',
        role: 'baseline',
        gbrain_enabled: true,
        gbrain_ref: 'v0.60.835.0',
        config_label: 'baseline',
        memory_probe_required: true,
        model: 'claude-opus-5-5',
      },
      treatment: {
        id: 'gbrain-treatment',
        role: 'treatment',
        gbrain_enabled: true,
        gbrain_ref: 'candidate',
        config_label: 'treatment',
        memory_probe_required: true,
        model: 'claude-opus-5-5',
      },
    };
    const healthyProbe = {
      now: () => 1_700_000_000_000,
      probe: async () => ({ ok: true, ready: true, warms_agent_process: true, server_version: '0.60.835.0', advertised_tools: ['query'] }),
    };

    const failPreflight = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: pendingAudit,
    });
    expect(failPreflight.report.passed).toBe(false);
    expect(failPreflight.report.stage0_transcript_audit?.ready).toBe(false);
    expect(failPreflight.report.errors.some(e => e.includes('STAGE0_TRANSCRIPT_AUDIT_NOT_READY'))).toBe(true);
    expect(formatEvalHygieneMarkdown(failPreflight.report)).toContain('Stage-0 Transcript Audit | FAIL');

    const passPreflight = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: readyAudit,
    });
    expect(passPreflight.report.passed).toBe(true);
    expect(passPreflight.report.stage0_transcript_audit?.ready).toBe(true);
    expect(formatEvalHygieneMarkdown(passPreflight.report)).toContain('Stage-0 Transcript Audit | PASS');

    // requireStage0TranscriptAudit fails closed when audit is omitted
    const missingRequired = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      requireStage0TranscriptAudit: true,
    });
    expect(missingRequired.report.passed).toBe(false);
    expect(missingRequired.report.errors.some(e => e.includes('STAGE0_TRANSCRIPT_AUDIT_NOT_READY'))).toBe(true);

    // Overridden grader defect reports exact unresolved count in Markdown (never hardcoded 0)
    const overriddenAudit = structuredClone(readyAudit);
    overriddenAudit.items[0]!.disposition = 'grader_bug';
    const overridePreflight = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: overriddenAudit,
      stage0AuditOptions: { block_on_grader_defects: false },
    });
    expect(overridePreflight.report.passed).toBe(true);
    expect(formatEvalHygieneMarkdown(overridePreflight.report)).toContain('1 unresolved grader defect(s) (override active)');

    // prereg-practices integration: optional stage0_transcript_audit file or inline object
    const dir = mkdtempSync(join(tmpdir(), 'prereg-s0-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      const auditRel = 'docs/benchmarks/2026-12-11-demo/transcript-audit.json';
      const auditAbs = join(dir, auditRel);
      mkdirSync(dirname(auditAbs), { recursive: true });
      writeFileSync(auditAbs, JSON.stringify(readyAudit, null, 2));

      expect(checkStage0TranscriptAuditFile(auditAbs).ready).toBe(true);
      expect(checkStage0TranscriptAuditFile(join(dir, 'missing.json')).ready).toBe(false);

      const passEntry = JSON.parse(
        readFileSync(join(import.meta.dir, 'fixtures/prereg-practices/pass-counted.json'), 'utf8'),
      ) as PracticeEntry;

      // Without stage0_transcript_audit, existing entries remain valid
      expect(checkEntry(passEntry, dir)).toEqual([]);

      // Readiness check catches unredacted Authorization: token PAT, partial [REDACTED] + trailing PAT, unsafe identifiers, and inconsistent signal_counts
      const pat = ['github', 'pat', '11XYZ9876543210'].join('_');
      const authLeak = checkStage0TranscriptAuditReady({
        ...readyAudit,
        items: readyAudit.items.map((it, idx) =>
          idx === 0 ? { ...it, transcript_excerpt: 'Authorization: [REDACTED] ' + pat } : it,
        ),
      });
      expect(authLeak.ready).toBe(false);
      expect(authLeak.problems.some(p => p.includes('unredacted credential'))).toBe(true);

      // Sanitized multiline Authorization excerpt + ordinary prose auditor notes pass cleanly
      const sanitizedMultiline = checkStage0TranscriptAuditReady({
        ...readyAudit,
        items: readyAudit.items.map((it, idx) =>
          idx === 0
            ? {
                ...it,
                transcript_excerpt: redactAuditText('Authorization: [REDACTED]\nrequest failed'),
                notes: 'Basic understanding of token generation verified',
              }
            : it,
        ),
      });
      expect(sanitizedMultiline.ready).toBe(true);

      // Run-id mismatch never echoes a sensitive run_id verbatim in diagnostics
      const sensitiveRunMismatch = checkStage0TranscriptAuditReady(
        { ...readyAudit, run_id: 'run-' + pat },
        { expected_run_id: readyAudit.run_id },
      );
      expect(sensitiveRunMismatch.ready).toBe(false);
      expect(sensitiveRunMismatch.problems.join('\n')).not.toContain(pat);

      // Truncated selected item missing evidence fields (task_id, arm, binary_pass, signals) must not count as reviewed
      const missingEvidence = checkStage0TranscriptAuditReady({
        ...readyAudit,
        items: readyAudit.items.map((it, idx) =>
          idx === 0 ? ({ trial_id: it.trial_id, reviewed: true, disposition: 'valid_model_failure' } as unknown as typeof it) : it,
        ),
      });
      expect(missingEvidence.ready).toBe(false);
      expect(missingEvidence.reviewed_count).toBe(readyAudit.items.length - 1);
      expect(missingEvidence.problems.some(p => p.includes('.task_id'))).toBe(true);
      expect(missingEvidence.problems.some(p => p.includes('.signals'))).toBe(true);

      const idLeak = checkStage0TranscriptAuditReady({
        ...readyAudit,
        items: readyAudit.items.map((it, idx) =>
          idx === 0 ? { ...it, trial_id: '/home/dev/run/t1', task_id: 'https://u:' + pat + '@h/x' } : it,
        ),
      });
      expect(idLeak.ready).toBe(false);
      expect(idLeak.problems.some(p => p.includes('items[0].trial_id contains an unredacted machine-local path'))).toBe(true);
      expect(idLeak.problems.some(p => p.includes('items[0].task_id contains an unredacted credential'))).toBe(true);
      expect(idLeak.problems.join('\n')).not.toContain('/home/dev/run/t1');

      const staleSignalCounts = checkStage0TranscriptAuditReady({
        ...readyAudit,
        signal_trial_count: 0,
        selected_count: 0,
        items: [],
        signal_counts: { infra_error: 0, regressive_flip: 0, unexpected_pass: 0, failed_trial: 5 },
      });
      expect(staleSignalCounts.ready).toBe(false);
      expect(staleSignalCounts.problems.some(p => p.includes('cannot exceed signal_trial_count'))).toBe(true);

      const zeroBucketSum = checkStage0TranscriptAuditReady({
        ...readyAudit,
        signal_counts: { infra_error: 0, regressive_flip: 0, unexpected_pass: 0, failed_trial: 0 },
      });
      expect(zeroBucketSum.ready).toBe(false);
      expect(zeroBucketSum.problems.some(p => p.includes('sum of signal_counts'))).toBe(true);

      // With ready stage0_transcript_audit path + bound stage0_run_id, passes
      expect(checkEntry({ ...passEntry, stage0_run_id: readyAudit.run_id, stage0_transcript_audit: auditRel }, dir)).toEqual([]);

      // Missing stage0_run_id or cross-campaign mismatch fails closed on both file and inline audit
      const missingRunId = checkEntry({ ...passEntry, stage0_transcript_audit: auditRel }, dir);
      expect(missingRunId.some(p => p.includes('stage0_run_id is required'))).toBe(true);
      const wrongRunIdFile = checkEntry({ ...passEntry, stage0_run_id: 'other-campaign-s0', stage0_transcript_audit: auditRel }, dir);
      expect(wrongRunIdFile.some(p => p.includes('does not match expected_run_id'))).toBe(true);
      const wrongRunIdInline = checkEntry({ ...passEntry, stage0_run_id: 'other-campaign-s0', stage0_transcript_audit: readyAudit }, dir);
      expect(wrongRunIdInline.some(p => p.includes('does not match expected_run_id'))).toBe(true);

      // With pending inline stage0_transcript_audit, fails closed
      const pendingProblems = checkEntry({ ...passEntry, stage0_run_id: pendingAudit.run_id, stage0_transcript_audit: pendingAudit }, dir);
      expect(pendingProblems.some(p => p.includes('stage0_transcript_audit'))).toBe(true);

      // Path traversal / absolute paths / symlinks escaping repo root / directories rejected
      const badPathProblems = checkEntry({ ...passEntry, stage0_run_id: readyAudit.run_id, stage0_transcript_audit: '/tmp/transcript-audit.json' }, dir);
      expect(badPathProblems.some(p => p.includes('repo-relative'))).toBe(true);
      const dirPathProblems = checkEntry({ ...passEntry, stage0_run_id: readyAudit.run_id, stage0_transcript_audit: 'docs/benchmarks/2026-12-11-demo' }, dir);
      expect(dirPathProblems.some(p => p.includes('regular file'))).toBe(true);

      const outsideDir = mkdtempSync(join(tmpdir(), 'prereg-outside-'));
      try {
        const outsideAudit = join(outsideDir, 'outside-audit.json');
        writeFileSync(outsideAudit, JSON.stringify(readyAudit, null, 2));
        const symlinkRel = 'docs/benchmarks/2026-12-11-demo/escaped-link.json';
        symlinkSync(outsideAudit, join(dir, symlinkRel));
        const symlinkProblems = checkEntry({ ...passEntry, stage0_run_id: readyAudit.run_id, stage0_transcript_audit: symlinkRel }, dir);
        expect(symlinkProblems.some(p => p.includes('outside the repository root'))).toBe(true);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('redacts multi-cookie headers, file:/// URLs, and colon-prefixed paths, and enforces strict audit schema and preflight run_id binding', async () => {
    const sidVal = ['sid', 'tok998877'].join('_');
    const csrfVal = ['csrf', 'val445566'].join('_');
    const cookieHeader = ['Cook', 'ie: sid='].join('') + sidVal + '; csrf=' + csrfVal + '; theme=dark';
    const setCookieHeader = ['Set-Cook', 'ie: sid='].join('') + sidVal + '; Path=/; HttpOnly; Secure';

    // Multi-cookie header redaction across semicolons and multiline flattening
    const redactedCookie = redactAuditText(cookieHeader);
    expect(redactedCookie).toBe('Cookie: [REDACTED]');
    expect(redactedCookie).not.toContain(sidVal);
    expect(redactedCookie).not.toContain(csrfVal);
    expect(hasAuditSensitiveContent(redactedCookie).secret).toBe(false);

    const redactedSetCookie = redactAuditText(setCookieHeader);
    expect(redactedSetCookie).toBe('Set-Cookie: [REDACTED]');
    expect(hasAuditSensitiveContent(redactedSetCookie).secret).toBe(false);

    const redactedMultilineCookie = redactAuditText(cookieHeader + '\nrequest failed');
    expect(redactedMultilineCookie).toBe('Cookie: [REDACTED], request failed');
    expect(hasAuditSensitiveContent(redactedMultilineCookie).secret).toBe(false);
    expect(hasAuditSensitiveContent(redactAuditText('Cookie: [REDACTED]\nrequest failed')).secret).toBe(false);

    // AUDIT_RAW_SECRET_CHECKS mirror detects raw multi-cookie and partially redacted Cookie headers
    expect(hasAuditSensitiveContent(cookieHeader).secret).toBe(true);
    expect(hasAuditSensitiveContent('Cookie: [REDACTED]; csrf=' + csrfVal).secret).toBe(true);
    expect(hasAuditSensitiveContent('Set-Cookie: [REDACTED]; extra=' + csrfVal).secret).toBe(true);
    expect(hasAuditSensitiveContent('{"cookie": "[REDACTED]"}').secret).toBe(false);
    expect(hasAuditSensitiveContent('{\"cookie\": \"[REDACTED]\"}').secret).toBe(false);
    expect(hasAuditSensitiveContent('Cookie: [REDACTED]...').secret).toBe(false);
    expect(hasAuditSensitiveContent('Cookie: [REDACTED]...' + csrfVal).secret).toBe(true);

    // file:/// stack-trace URLs and colon-prefixed paths redacted while preserving ordinary web URLs
    expect(redactAuditText('at run (file:///home/alice/repo/eval/foo.ts:12:3)')).toBe('at run (~/repo/eval/foo.ts:12:3)');
    expect(redactAuditText('at file://localhost/Users/bob/app.ts:1:1')).toBe('at ~/app.ts:1:1');
    expect(redactAuditText('at file:///workspace/gbrain-evals/eval/runner/x.ts:5:2')).toBe('at eval/runner/x.ts:5:2');
    expect(redactAuditText('at file:///tmp/sandbox/run.ts:8:1')).toBe('at <tmp>/sandbox/run.ts:8:1');
    expect(redactAuditText('at file:///C:/Users/devbox/app.ts:9:4')).toBe('at ~/app.ts:9:4');
    expect(redactAuditText('open:/home/alice/trace.jsonl')).toBe('open:~/trace.jsonl');
    expect(redactAuditText('open:/Users/bob/trace.jsonl')).toBe('open:~/trace.jsonl');
    expect(redactAuditText('open:/tmp/sandbox/out.json')).toBe('open:<tmp>/sandbox/out.json');
    expect(redactAuditText('open:/workspace/gbrain-evals/eval/a.ts')).toBe('open:eval/a.ts');
    expect(redactAuditText('https://example.com/home/page')).toBe('https://example.com/home/page');

    expect(hasAuditSensitiveContent('at file:///home/alice/app.ts:1:1').machine_path).toBe(true);
    expect(hasAuditSensitiveContent('at file:///workspace/gbrain-evals/a.ts:1:1').machine_path).toBe(true);
    expect(hasAuditSensitiveContent('open:/home/alice/a.ts').machine_path).toBe(true);
    expect(hasAuditSensitiveContent('at file:///C:/Users/devbox/a.ts:1:1').machine_path).toBe(true);
    expect(hasAuditSensitiveContent('at ~/app.ts:1:1').machine_path).toBe(false);
    expect(hasAuditSensitiveContent('open:~/a.ts').machine_path).toBe(false);

    // Builder redacts file:/// URLs, colon paths, and multi-cookie headers, and scans rendered Markdown
    const built = buildStage0TranscriptAudit({
      run_id: 'hardening-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 5,
      trials: [
        {
          trial_id: 'h-1',
          task_id: 'tk-1',
          arm: 'treatment',
          binary_pass: false,
          error_message: cookieHeader + '\n' + 'at run (file:///home/alice/repo/eval/foo.ts:12:3)',
          transcript_excerpt: 'open:/home/alice/trace.jsonl ' + setCookieHeader,
          transcript_path: 'file:///Users/bob/runs/h-1.jsonl',
        },
        ...Array.from({ length: 4 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'h-' + (i + 2),
          task_id: 'tk-' + (i + 2),
          arm: 'treatment',
          binary_pass: false,
        })),
      ],
    });
    expect(hasAuditSensitiveContent(built.markdown)).toEqual({ machine_path: false, secret: false });
    expect(built.markdown).not.toContain(sidVal);
    expect(built.markdown).not.toContain(csrfVal);
    expect(built.markdown).not.toContain('/home/alice');
    expect(built.markdown).not.toContain('/Users/bob');

    // Unsafe created_at or auditor rejected by builder
    expect(() => buildStage0TranscriptAudit({
      run_id: 'hardening-s0',
      created_at: 'open:/home/alice/now',
      trials: [{ trial_id: 't1', task_id: 'k1', arm: 'bare', binary_pass: false }],
    })).toThrow(/created_at must not contain machine-local paths or credentials/);
    expect(() => buildStage0TranscriptAudit({
      run_id: 'hardening-s0',
      auditor: 'file:///home/alice/auditor',
      trials: [{ trial_id: 't1', task_id: 'k1', arm: 'bare', binary_pass: false }],
    })).toThrow(/auditor must not contain machine-local paths or credentials/);

    const readyAudit = structuredClone(built.json);
    readyAudit.audit_completed = true;
    readyAudit.auditor = 'eval-lead';
    readyAudit.gate_checks = {
      no_grader_false_rejections: true,
      no_grader_exploits: true,
      treatment_activation_verified: true,
      no_truncation_or_runaway_loops: true,
    };
    for (const item of readyAudit.items) {
      item.reviewed = true;
      item.disposition = 'valid_model_failure';
    }
    expect(checkStage0TranscriptAuditReady(readyAudit, { expected_run_id: 'hardening-s0' }).ready).toBe(true);

    // Partial cookie leak in item excerpt rejected by readiness check
    const cookieLeak = structuredClone(readyAudit);
    cookieLeak.items[0]!.transcript_excerpt = 'Cookie: [REDACTED]; csrf=' + csrfVal;
    expect(checkStage0TranscriptAuditReady(cookieLeak).problems.some(p => p.includes('unredacted credential'))).toBe(true);

    // Strict schema: reject undeclared top-level, nested, and per-item keys without echoing sensitive key names
    const topExtra = checkStage0TranscriptAuditReady({ ...readyAudit, raw_headers: cookieHeader });
    expect(topExtra.ready).toBe(false);
    expect(topExtra.problems.some(p => p.includes('undeclared key "raw_headers"'))).toBe(true);

    const itemExtra = checkStage0TranscriptAuditReady({
      ...readyAudit,
      items: readyAudit.items.map((it, idx) => (idx === 0 ? { ...it, raw_headers: cookieHeader } : it)),
    });
    expect(itemExtra.ready).toBe(false);
    expect(itemExtra.problems.some(p => p.includes('undeclared key "raw_headers"'))).toBe(true);

    const signalCountsExtra = checkStage0TranscriptAuditReady({
      ...readyAudit,
      signal_counts: { ...readyAudit.signal_counts, debug_blob: 1 },
    });
    expect(signalCountsExtra.ready).toBe(false);
    expect(signalCountsExtra.problems.some(p => p.includes('signal_counts contains undeclared key'))).toBe(true);

    const gateChecksExtra = checkStage0TranscriptAuditReady({
      ...readyAudit,
      gate_checks: { ...readyAudit.gate_checks, extra_flag: true },
    });
    expect(gateChecksExtra.ready).toBe(false);
    expect(gateChecksExtra.problems.some(p => p.includes('gate_checks contains undeclared key'))).toBe(true);

    const sensitiveKeyName = '/home/alice/secret_headers';
    const sensitiveKeyRes = checkStage0TranscriptAuditReady({ ...readyAudit, [sensitiveKeyName]: 1 });
    expect(sensitiveKeyRes.ready).toBe(false);
    expect(sensitiveKeyRes.problems.join('\n')).toContain('[redacted-key]');
    expect(sensitiveKeyRes.problems.join('\n')).not.toContain('/home/alice');

    const objectSmuggle = checkStage0TranscriptAuditReady({
      ...readyAudit,
      items: readyAudit.items.map((it, idx) =>
        idx === 0 ? ({ ...it, error_summary: { raw: cookieHeader } } as unknown as typeof it) : it,
      ),
    });
    expect(objectSmuggle.ready).toBe(false);
    expect(objectSmuggle.problems.some(p => p.includes('.error_summary must be a string or null'))).toBe(true);

    // Mandatory expected_run_id in runEvalHygienePreflight whenever requireStage0TranscriptAudit: true
    const abConfig: AbNewVsBaselineRunConfig = {
      run_id: 'ab-s0-binding',
      mode: 'ab-new-vs-baseline',
      baseline: {
        id: 'gbrain-baseline',
        role: 'baseline',
        gbrain_enabled: true,
        gbrain_ref: 'v0.60.838.0',
        config_label: 'baseline',
        memory_probe_required: true,
        model: 'claude-opus-5-5',
      },
      treatment: {
        id: 'gbrain-treatment',
        role: 'treatment',
        gbrain_enabled: true,
        gbrain_ref: 'candidate',
        config_label: 'treatment',
        memory_probe_required: true,
        model: 'claude-opus-5-5',
      },
    };
    const healthyProbe = {
      now: () => 1_700_000_000_000,
      probe: async () => ({ ok: true, ready: true, warms_agent_process: true, server_version: '0.60.838.0', advertised_tools: ['query'] }),
    };

    const missingRunIdBinding = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: readyAudit,
      requireStage0TranscriptAudit: true,
    });
    expect(missingRunIdBinding.report.passed).toBe(false);
    expect(missingRunIdBinding.report.stage0_transcript_audit?.ready).toBe(false);
    expect(missingRunIdBinding.report.errors.some(e => e.includes('expected_run_id is required'))).toBe(true);

    const blankRunIdBinding = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: readyAudit,
      requireStage0TranscriptAudit: true,
      stage0AuditOptions: { expected_run_id: '   ' },
    });
    expect(blankRunIdBinding.report.passed).toBe(false);
    expect(blankRunIdBinding.report.errors.some(e => e.includes('expected_run_id is required'))).toBe(true);

    const mismatchedRunIdBinding = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: readyAudit,
      requireStage0TranscriptAudit: true,
      stage0AuditOptions: { expected_run_id: 'wrong-stage0-run' },
    });
    expect(mismatchedRunIdBinding.report.passed).toBe(false);
    expect(mismatchedRunIdBinding.report.errors.some(e => e.includes('does not match expected_run_id'))).toBe(true);

    const matchedRunIdBinding = await runEvalHygienePreflight({
      config: abConfig,
      expectedMode: 'ab-new-vs-baseline',
      memoryProbes: { 'gbrain-baseline': healthyProbe, 'gbrain-treatment': healthyProbe },
      stage0TranscriptAudit: readyAudit,
      requireStage0TranscriptAudit: true,
      stage0AuditOptions: { expected_run_id: ' hardening-s0 ' },
    });
    expect(matchedRunIdBinding.report.passed).toBe(true);
    expect(matchedRunIdBinding.report.stage0_transcript_audit?.ready).toBe(true);
  });

  test('validates nested trial.reward via validateRewardChannels and supports per-arm and passing-trial audit slot reservations', () => {
    // Malformed nested reward fails closed
    expect(() => buildStage0TranscriptAudit({
      run_id: 'bad-reward-s0',
      trials: [
        {
          trial_id: 'r-1',
          task_id: 'tk-1',
          arm: 'treatment',
          binary_pass: false,
          reward: makeReward({ checks_passed: 9, checks_total: 4 }),
        },
      ],
    })).toThrow(/trials\[0\]\.reward invalid:.*checks_passed cannot exceed checks_total/);

    expect(() => buildStage0TranscriptAudit({
      run_id: 'bad-reward-s0-2',
      trials: [
        {
          trial_id: 'r-2',
          task_id: 'tk-2',
          arm: 'treatment',
          binary_pass: true,
          reward: makeReward({ partial_score: 1.5 }),
        },
      ],
    })).toThrow(/trials\[0\]\.reward invalid:.*partial_score/);

    // Invalid reservation options fail closed
    expect(() => buildStage0TranscriptAudit({
      run_id: 'bad-opts',
      max_samples: 5,
      reserve_per_arm: 6,
      trials: [{ trial_id: 't1', task_id: 'k1', arm: 'bare', binary_pass: false }],
    })).toThrow(/reserve_per_arm/);
    expect(() => buildStage0TranscriptAudit({
      run_id: 'bad-opts',
      max_samples: 5,
      reserve_passing_samples: -1,
      trials: [{ trial_id: 't1', task_id: 'k1', arm: 'bare', binary_pass: false }],
    })).toThrow(/reserve_passing_samples/);

    // Valid nested reward propagates infra_error and partial_score
    const rewardPropagated = buildStage0TranscriptAudit({
      run_id: 'valid-reward-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      trials: [
        {
          trial_id: 'rw-1',
          task_id: 'tk-1',
          arm: 'treatment',
          binary_pass: false,
          reward: makeReward({ binary_pass: false, infra_error: true, partial_score: 0.25 }),
        },
      ],
    });
    expect(rewardPropagated.json.items[0]!.infra_error).toBe(true);
    expect(rewardPropagated.json.items[0]!.partial_score).toBe(0.25);

    // reserve_per_arm prevents one high-failure arm from crowding out another arm
    const skewedTrials: Stage0TrialRecord[] = [
      ...Array.from({ length: 6 }, (_, i): Stage0TrialRecord => ({
        trial_id: 'bare-infra-' + i,
        task_id: 'tk-b' + i,
        arm: 'bare',
        binary_pass: false,
        infra_error: true,
      })),
      { trial_id: 'treat-fail-1', task_id: 'tk-t1', arm: 'treatment', binary_pass: false, partial_score: 0.9 },
      { trial_id: 'treat-fail-2', task_id: 'tk-t2', arm: 'treatment', binary_pass: false, partial_score: 0.8 },
      { trial_id: 'treat-pass-1', task_id: 'tk-t3', arm: 'treatment', binary_pass: true, partial_score: 1 },
      { trial_id: 'bare-pass-1', task_id: 'tk-b9', arm: 'bare', binary_pass: true, partial_score: 1 },
    ];
    const withoutPerArm = buildStage0TranscriptAudit({
      run_id: 'skewed-default',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 5,
      trials: skewedTrials,
    });
    expect(withoutPerArm.json.items.every(i => i.arm === 'bare')).toBe(true);

    const withPerArm = buildStage0TranscriptAudit({
      run_id: 'skewed-per-arm',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 5,
      reserve_per_arm: 2,
      trials: skewedTrials,
    });
    expect(withPerArm.json.selected_count).toBe(5);
    expect(withPerArm.json.items.filter(i => i.arm === 'bare').length).toBe(3);
    expect(withPerArm.json.items.filter(i => i.arm === 'treatment').length).toBe(2);
    expect(withPerArm.json.signal_counts.passing_sample).toBeUndefined();

    // reserve_passing_samples reserves passing spot-checks across arms while protecting the 5-high-signal floor
    const withPassing = buildStage0TranscriptAudit({
      run_id: 'with-passing-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 7,
      reserve_per_arm: 2,
      reserve_passing_samples: 2,
      trials: skewedTrials,
    });
    expect(withPassing.json.selected_count).toBe(7);
    expect(withPassing.json.signal_counts.passing_sample).toBe(2);
    expect(withPassing.json.items.filter(i => i.signals.includes('passing_sample')).map(i => i.trial_id).sort()).toEqual([
      'bare-pass-1',
      'treat-pass-1',
    ]);
    expect(withPassing.markdown).toContain('passing_sample=2');

    const reviewedWithPassing = structuredClone(withPassing.json);
    reviewedWithPassing.audit_completed = true;
    reviewedWithPassing.auditor = 'eval-lead';
    reviewedWithPassing.gate_checks = {
      no_grader_false_rejections: true,
      no_grader_exploits: true,
      treatment_activation_verified: true,
      no_truncation_or_runaway_loops: true,
    };
    for (const item of reviewedWithPassing.items) {
      item.reviewed = true;
      item.disposition = item.signals.includes('passing_sample') ? 'valid_pass' : 'valid_model_failure';
    }
    expect(checkStage0TranscriptAuditReady(reviewedWithPassing, { expected_run_id: 'with-passing-s0' }).ready).toBe(true);

    // Flagging a passing spot-check as grader_exploit still blocks scaling
    const exploitPass = structuredClone(reviewedWithPassing);
    const passIdx = exploitPass.items.findIndex(i => i.signals.includes('passing_sample'));
    exploitPass.items[passIdx]!.disposition = 'grader_exploit';
    expect(checkStage0TranscriptAuditReady(exploitPass).ready).toBe(false);

    // Passing reservations never dilute the 5-high-signal review floor (builder caps passing slots; readiness rejects diluted audits)
    const floorProtected = buildStage0TranscriptAudit({
      run_id: 'floor-protected-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 5,
      reserve_passing_samples: 4,
      trials: [
        ...Array.from({ length: 5 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'f-' + i,
          task_id: 'tf-' + i,
          arm: 'treatment',
          binary_pass: false,
        })),
        ...Array.from({ length: 5 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'p-' + i,
          task_id: 'tp-' + i,
          arm: 'treatment',
          binary_pass: true,
        })),
      ],
    });
    expect(floorProtected.json.selected_count).toBe(5);
    expect(floorProtected.json.signal_counts.passing_sample).toBeUndefined();
    expect(floorProtected.json.items.every(i => !i.signals.includes('passing_sample'))).toBe(true);

    const dilutedAudit = structuredClone(reviewedWithPassing);
    const oneSignal = dilutedAudit.items.find(i => !i.signals.includes('passing_sample'))!;
    const twoPassing = dilutedAudit.items.filter(i => i.signals.includes('passing_sample'));
    dilutedAudit.items = [
      oneSignal,
      ...twoPassing,
      { ...twoPassing[0]!, trial_id: 'extra-pass-1' },
      { ...twoPassing[1]!, trial_id: 'extra-pass-2' },
    ];
    dilutedAudit.selected_count = 5;
    dilutedAudit.signal_counts.passing_sample = 4;
    dilutedAudit.total_trials = 12;
    const dilutedRes = checkStage0TranscriptAuditReady(dilutedAudit, { expected_run_id: 'with-passing-s0' });
    expect(dilutedRes.ready).toBe(false);
    expect(dilutedRes.problems.some(p => p.includes('high-signal item(s), below required minimum 5'))).toBe(true);

    // Tampered passing_sample count or passing_sample on a failed trial is rejected
    const badPassCount = structuredClone(reviewedWithPassing);
    badPassCount.signal_counts.passing_sample = 1;
    expect(checkStage0TranscriptAuditReady(badPassCount).problems.some(p => p.includes('passing_sample item count'))).toBe(true);

    const badPassItem = structuredClone(reviewedWithPassing);
    badPassItem.items[passIdx]!.binary_pass = false;
    expect(checkStage0TranscriptAuditReady(badPassItem).problems.some(p => p.includes('clean passing trial'))).toBe(true);

    // passing_sample rejects unexpected_pass or regressive_flip_count > 0, and high-signal labels must match recorded evidence
    const badPassFlip = structuredClone(reviewedWithPassing);
    badPassFlip.items[passIdx]!.regressive_flip_count = 1;
    expect(checkStage0TranscriptAuditReady(badPassFlip).problems.some(p => p.includes('clean passing trial'))).toBe(true);

    const badPassUnexp = structuredClone(reviewedWithPassing);
    badPassUnexp.items[passIdx]!.unexpected_pass = true;
    expect(checkStage0TranscriptAuditReady(badPassUnexp).problems.some(p => p.includes('clean passing trial'))).toBe(true);

    const forgedFailLabel = structuredClone(reviewedWithPassing);
    forgedFailLabel.items[passIdx]!.signals = ['failed_trial'];
    forgedFailLabel.signal_counts.passing_sample = 1;
    const forgedFailRes = checkStage0TranscriptAuditReady(forgedFailLabel);
    expect(forgedFailRes.ready).toBe(false);
    expect(forgedFailRes.problems.some(p => p.includes('failed_trial signal must have binary_pass === false'))).toBe(true);

    // Feasible joint reservation: arm B (only passing trial) gets the sole passing slot ahead of arm A (5 failures + 1 pass)
    const feasibleJoint = buildStage0TranscriptAudit({
      run_id: 'feasible-joint-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 6,
      reserve_per_arm: 1,
      reserve_passing_samples: 1,
      trials: [
        ...Array.from({ length: 5 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'a-fail-' + i,
          task_id: 'ta-' + i,
          arm: 'arm-a',
          binary_pass: false,
        })),
        { trial_id: 'a-pass-1', task_id: 'ta-p1', arm: 'arm-a', binary_pass: true, partial_score: 1 },
        { trial_id: 'b-pass-1', task_id: 'tb-p1', arm: 'arm-b', binary_pass: true, partial_score: 1 },
      ],
    });
    expect(feasibleJoint.json.selected_count).toBe(6);
    expect(feasibleJoint.json.items.some(i => i.arm === 'arm-b' && i.trial_id === 'b-pass-1')).toBe(true);
    expect(feasibleJoint.json.items.filter(i => i.arm === 'arm-a').length).toBe(5);

    // All-passing Stage-0 run with reserve_passing_samples > 0 selects passing spot-checks and passes readiness when reviewed
    const allPassing = buildStage0TranscriptAudit({
      run_id: 'all-passing-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 5,
      reserve_passing_samples: 2,
      trials: [
        { trial_id: 'p1', task_id: 'k1', arm: 'bare', binary_pass: true, partial_score: 1 },
        { trial_id: 'p2', task_id: 'k2', arm: 'treatment', binary_pass: true, partial_score: 1 },
        { trial_id: 'p3', task_id: 'k3', arm: 'treatment', binary_pass: true, partial_score: 1 },
      ],
    });
    expect(allPassing.json.signal_trial_count).toBe(0);
    expect(allPassing.json.selected_count).toBe(2);
    expect(allPassing.json.signal_counts.passing_sample).toBe(2);
    const reviewedAllPass = structuredClone(allPassing.json);
    reviewedAllPass.audit_completed = true;
    reviewedAllPass.auditor = 'eval-lead';
    reviewedAllPass.gate_checks = { ...reviewedWithPassing.gate_checks };
    for (const item of reviewedAllPass.items) {
      item.reviewed = true;
      item.disposition = 'valid_pass';
    }
    expect(checkStage0TranscriptAuditReady(reviewedAllPass, { expected_run_id: 'all-passing-s0' }).ready).toBe(true);

    // Regression #1: parser errors ending in "token:" do not cross-match the next Markdown line
    const tokenDiag = buildStage0TranscriptAudit({
      run_id: 'diag-token-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      trials: [
        {
          trial_id: 'diag-1',
          task_id: 't-diag',
          arm: 'arm-a',
          binary_pass: false,
          error_message: 'SyntaxError: Unexpected token:',
          transcript_excerpt: 'Parse failed near token:',
        },
      ],
    });
    expect(tokenDiag.markdown).toContain('SyntaxError: Unexpected token:');
    expect(hasAuditSensitiveContent('Error: SyntaxError: Unexpected token:\n- Disposition: pending')).toEqual({
      machine_path: false,
      secret: false,
    });

    // Regression #2: reject trial.reward.binary_pass contradicting trial.binary_pass
    expect(() =>
      buildStage0TranscriptAudit({
        run_id: 'contradict-reward-s0',
        created_at: '2026-12-12T00:00:00.000Z',
        trials: [
          {
            trial_id: 'c-1',
            task_id: 'tc-1',
            arm: 'arm-a',
            binary_pass: true,
            reward: {
              submission_exists: true,
              build_or_parse_ok: true,
              checks_passed: 0,
              checks_total: 1,
              binary_pass: false,
              partial_score: 0,
            },
          },
        ],
      }),
    ).toThrow(/reward\.binary_pass must match binary_pass/);

    // Regression #3: fill outstanding per-arm passing deficits before discretionary round-robin
    const multiDeficit = buildStage0TranscriptAudit({
      run_id: 'multi-deficit-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 7,
      reserve_per_arm: 2,
      reserve_passing_samples: 2,
      trials: [
        ...Array.from({ length: 5 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'ma-fail-' + i,
          task_id: 'tma-' + i,
          arm: 'arm-a',
          binary_pass: false,
        })),
        { trial_id: 'ma-pass-1', task_id: 'tma-p1', arm: 'arm-a', binary_pass: true, partial_score: 1 },
        { trial_id: 'mb-pass-1', task_id: 'tmb-p1', arm: 'arm-b', binary_pass: true, partial_score: 1 },
        { trial_id: 'mb-pass-2', task_id: 'tmb-p2', arm: 'arm-b', binary_pass: true, partial_score: 1 },
      ],
    });
    expect(multiDeficit.json.items.filter(i => i.arm === 'arm-a').length).toBe(5);
    expect(multiDeficit.json.items.filter(i => i.arm === 'arm-b').length).toBe(2);

    // Regression #4: signal bucket coverage is guaranteed even when reserve_per_arm fills max_samples
    const bucketFirst = buildStage0TranscriptAudit({
      run_id: 'bucket-first-s0',
      created_at: '2026-12-12T00:00:00.000Z',
      max_samples: 6,
      reserve_per_arm: 3,
      trials: [
        ...Array.from({ length: 3 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'bf-a-infra-' + i,
          task_id: 'tbfa-' + i,
          arm: 'arm-a',
          binary_pass: false,
          infra_error: true,
        })),
        ...Array.from({ length: 3 }, (_, i): Stage0TrialRecord => ({
          trial_id: 'bf-b-infra-' + i,
          task_id: 'tbfb-' + i,
          arm: 'arm-b',
          binary_pass: false,
          infra_error: true,
        })),
        { trial_id: 'bf-b-unexp', task_id: 'tbfb-u', arm: 'arm-b', binary_pass: true, unexpected_pass: true },
      ],
    });
    expect(bucketFirst.json.items.filter(i => i.arm === 'arm-a').length).toBe(3);
    expect(bucketFirst.json.items.filter(i => i.arm === 'arm-b').length).toBe(3);
    expect(bucketFirst.json.items.some(i => i.signals.includes('unexpected_pass'))).toBe(true);
  });
});

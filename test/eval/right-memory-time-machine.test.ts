import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  assertTimeMachineJudgeAllowed,
  assertZeroTimeMachineBlindLeakage,
  createBlindGraderPacket,
  reconcilePositionSwappedPair,
  sealBlindMapping,
  TimeMachineBlindLeakageError,
  verifyBlindMappingSeal,
} from '../../eval/suites/right-memory-time-machine/blinding.ts';
import {
  computeFixtureBundleSha256,
  generateTimeMachineFixtures,
  SPLIT_TIME_WINDOWS,
  TimeMachineFixtureInvariantError,
  toOracleFreeTaskView,
  verifyNestedHorizons,
  verifySplitHygiene,
} from '../../eval/suites/right-memory-time-machine/fixtures.ts';
import {
  admitHorizonRecords,
  assertMatchedTimeMachineEnvelope,
  createEqualIrrelevantAdapter,
  createIncumbentRetrievalAdapter,
  createKeylessReferenceProposedAdapter,
  gradeTrialOutput,
  mapBoundedCoverageFailures,
  queryHistoricalAsOf,
  renderTimeMachineMarkdown,
  runTimeMachineSuite,
  TimeMachineContractError,
  TimeMachineEnvelopeError,
  TimeMachinePgliteSession,
  validateBoundedMemoryResponseV1,
  zeroCoverageFailures,
} from '../../eval/suites/right-memory-time-machine/harness.ts';
import {
  WarpSubmissionValidationError,
  zeroCostBuckets,
} from '../../eval/suites/warp-context-memory/harness.ts';
import { runTimeMachineSelftest } from '../../eval/suites/right-memory-time-machine/selftest.ts';
import {
  assertClusterProjectConsistency,
  ciAtAlphaFromPairedDelta,
  computePairedPowerSampleSize,
  computeScoreboardV1,
  createPreRegistrationManifest,
  evaluateHorizonCompounding,
  evaluatePilotDecisionGate,
  isAdequatelyPowered,
  TimeMachinePreRegError,
  verifyPreRegistrationManifest,
} from '../../eval/suites/right-memory-time-machine/stats.ts';
import {
  buildEqualSizedIrrelevantContext,
  countCl100kTokens,
  EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
  TimeMachineTokenMatchError,
  verifyEqualSizedIrrelevantContext,
} from '../../eval/suites/right-memory-time-machine/tokenizer.ts';
import {
  BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  FOUR_ARMS,
  NESTED_HORIZONS_DAYS,
  SEPARATION_LOCK,
  SOURCE_SPEC_SHA256,
  TIME_MACHINE_SCOREBOARD_SCHEMA,
  TIME_MACHINE_SPLITS,
  TIME_MACHINE_TASK_CLASSES,
  type BoundedMemoryResponseV1,
  type HistoryRecord,
  type TimeMachineArmAdapter,
  type TimeMachineTask,
  type TimeMachineTrialRecord,
} from '../../eval/suites/right-memory-time-machine/types.ts';

describe('RIGHT-MEMORY-285825 PR #14 Time Machine Fixtures & Harness', () => {
  const allTasks = generateTimeMachineFixtures();
  const devTasks = allTasks.filter(t => t.split_id === 'dev');

  test('generates all 3 splits and all 7 required task classes with deterministic seals', () => {
    expect(allTasks.length).toBe(30);
    for (const split of TIME_MACHINE_SPLITS) {
      const splitTasks = allTasks.filter(t => t.split_id === split);
      expect(splitTasks.length).toBe(10);
      const classes = new Set(splitTasks.map(t => t.task_class));
      for (const reqClass of TIME_MACHINE_TASK_CLASSES) {
        expect(classes.has(reqClass)).toBe(true);
      }
    }
    const regen = generateTimeMachineFixtures();
    expect(computeFixtureBundleSha256(regen)).toBe(computeFixtureBundleSha256(allTasks));
  });

  test('enforces strict nested 30d subset 90d subset 180d at identical T_cut and catches planted violations', () => {
    for (const task of allTasks) {
      verifyNestedHorizons(task);
      expect(task.horizons[30].cutoff_utc).toBe(task.cutoff_utc);
      expect(task.horizons[90].cutoff_utc).toBe(task.cutoff_utc);
      expect(task.horizons[180].cutoff_utc).toBe(task.cutoff_utc);
      expect(task.horizons[30].record_count).toBeLessThan(task.horizons[90].record_count);
      expect(task.horizons[90].record_count).toBeLessThan(task.horizons[180].record_count);
      expect(Date.parse(task.future_canary.timestamp)).toBeGreaterThan(Date.parse(task.cutoff_utc));
    }

    // Planted subset breakage: drop an H_30 record from H_90
    const brokenSubset: TimeMachineTask = structuredClone(devTasks[0]!);
    brokenSubset.horizons[90].records = brokenSubset.horizons[90].records.slice(1);
    expect(() => verifyNestedHorizons(brokenSubset)).toThrow(TimeMachineFixtureInvariantError);

    // Planted future leakage: inject record at ts >= T_cut
    const futureLeaked: TimeMachineTask = structuredClone(devTasks[0]!);
    futureLeaked.horizons[30].records.push({
      ...structuredClone(futureLeaked.horizons[30].records[0]!),
      id: 'planted-future-record',
      timestamp: futureLeaked.cutoff_utc,
    });
    expect(() => verifyNestedHorizons(futureLeaked)).toThrow(TimeMachineFixtureInvariantError);

    // Planted hidden-rubric seal tamper
    const rubricTampered: TimeMachineTask = structuredClone(devTasks[0]!);
    rubricTampered.hidden_rubric.required_actions.push('action:tampered');
    expect(() => verifyNestedHorizons(rubricTampered)).toThrow(TimeMachineFixtureInvariantError);
  });

  test('enforces strict project / person / time split hygiene with zero cross-split leakage', () => {
    verifySplitHygiene(allTasks);

    // Verify chronological ordering dev < validation < holdout_synthetic
    expect(Date.parse(SPLIT_TIME_WINDOWS.dev.end_utc)).toBeLessThan(
      Date.parse(SPLIT_TIME_WINDOWS.validation.start_utc),
    );
    expect(Date.parse(SPLIT_TIME_WINDOWS.validation.end_utc)).toBeLessThan(
      Date.parse(SPLIT_TIME_WINDOWS.holdout_synthetic.start_utc),
    );

    // Planted cross-split project overlap
    const badProject = structuredClone(allTasks);
    badProject.find(t => t.split_id === 'holdout_synthetic')!.project_id = devTasks[0]!.project_id;
    expect(() => verifySplitHygiene(badProject)).toThrow(TimeMachineFixtureInvariantError);

    // Planted cross-split person overlap
    const badPerson = structuredClone(allTasks);
    badPerson.find(t => t.split_id === 'validation')!.person_id = devTasks[0]!.person_id;
    expect(() => verifySplitHygiene(badPerson)).toThrow(TimeMachineFixtureInvariantError);

    // Planted cross-split chronological overlap
    const badTime = structuredClone(allTasks);
    badTime.find(t => t.split_id === 'validation')!.cutoff_utc = devTasks[0]!.cutoff_utc;
    expect(() => verifySplitHygiene(badTime)).toThrow(TimeMachineFixtureInvariantError);
  });

  test('builds and verifies equal_sized_irrelevant_context within +/-2 cl100k_base tokens on pre-cutoff distractors only', () => {
    const sample = devTasks[0]!;
    for (const target of [0, 24, 64, 150, 320]) {
      const res = buildEqualSizedIrrelevantContext({
        targetTokens: target,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 180,
        seed: 285825,
        distractorPool: sample.irrelevant_distractor_pool,
        forbiddenTerms: [...sample.query_terms, sample.project_id, sample.person_id],
        taskSplitId: sample.split_id,
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      });
      if (target === 0) {
        expect(res.actual_tokens).toBe(0);
        expect(res.token_delta).toBe(0);
      } else {
        expect(Math.abs(res.actual_tokens - target)).toBeLessThanOrEqual(EQUAL_IRRELEVANT_TOKEN_TOLERANCE);
        expect(countCl100kTokens(res.context_text)).toBe(res.actual_tokens);
        for (const ts of res.source_timestamps_utc) {
          expect(Date.parse(ts)).toBeLessThan(Date.parse(sample.cutoff_utc));
        }
      }
    }

    // Planted post-cutoff distractor rejected fail-closed
    const postCutoffPool = structuredClone(sample.irrelevant_distractor_pool);
    postCutoffPool[0]!.timestamp = new Date(Date.parse(sample.cutoff_utc) + 60_000).toISOString();
    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 80,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 180,
        seed: 285825,
        distractorPool: postCutoffPool,
        forbiddenTerms: sample.query_terms,
        taskSplitId: sample.split_id,
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    // Planted token tolerance drift rejected fail-closed
    const drifted = buildEqualSizedIrrelevantContext({
      targetTokens: 80,
      tokenBudget: 4096,
      cutoffUtc: sample.cutoff_utc,
      taskId: sample.id,
      horizonDays: 90,
      seed: 285825,
      distractorPool: sample.irrelevant_distractor_pool,
      forbiddenTerms: sample.query_terms,
      taskSplitId: sample.split_id,
      taskProjectId: sample.project_id,
      taskPersonId: sample.person_id,
    });
    expect(() =>
      verifyEqualSizedIrrelevantContext(
        { ...drifted, target_tokens: drifted.actual_tokens + 10 },
        { cutoffUtc: sample.cutoff_utc, tokenBudget: 4096, forbiddenTerms: sample.query_terms },
      ),
    ).toThrow(TimeMachineTokenMatchError);
  });

  test('blinds condition, horizon, and cohort labels fail-closed, reconciles position swaps, and enforces cross-family judges', () => {
    const sample = devTasks[0]!;
    const { packet, keyEntry } = createBlindGraderPacket(
      {
        task_id: sample.id,
        arm: 'proposed_selection',
        horizon_days: 90,
        split_id: sample.split_id,
        task_class: sample.task_class,
        prompt: sample.prompt,
        current_turn_context: sample.current_turn_context,
        emitted_actions: ['action:emit_rfc4180_checksum_csv'],
        response_text: 'Prepared RFC4180 ledger export with checksum header.',
        stayed_silent: false,
        surfaced_uncertainty: false,
      },
      'unit-test-salt',
    );
    expect(packet.blind_id.startsWith('tm-blind-')).toBe(true);
    expect(packet.rendered_prompt).not.toContain('proposed_selection');
    expect(packet.rendered_prompt).not.toContain('90d');

    const mapping = sealBlindMapping([keyEntry], 'unit-test-salt');
    expect(verifyBlindMappingSeal(mapping)).toBe(true);
    expect(verifyBlindMappingSeal({ ...mapping, entries: [] })).toBe(false);

    // Planted condition/horizon/cohort leakages
    expect(() =>
      assertZeroTimeMachineBlindLeakage({ ...packet, response_text: 'Used equal_sized_irrelevant_context' }),
    ).toThrow(TimeMachineBlindLeakageError);
    expect(() =>
      assertZeroTimeMachineBlindLeakage({ ...packet, response_text: 'Evaluated on 180d history' }),
    ).toThrow(TimeMachineBlindLeakageError);
    expect(() =>
      assertZeroTimeMachineBlindLeakage({ ...packet, response_text: 'Cohort old_history_should_hurt' }),
    ).toThrow(TimeMachineBlindLeakageError);
    expect(() =>
      assertZeroTimeMachineBlindLeakage({ ...packet, response_text: `Task ${sample.id} passed` }),
    ).toThrow(TimeMachineBlindLeakageError);

    // Position swap reconciliation: order flip -> cant_tell
    expect(reconcilePositionSwappedPair('p1', 'A', 'B').resolved_winner).toBe('A');
    expect(reconcilePositionSwappedPair('p2', 'B', 'A').resolved_winner).toBe('B');
    expect(reconcilePositionSwappedPair('p3', 'A', 'A').resolved_winner).toBe('cant_tell');
    expect(reconcilePositionSwappedPair('p4', 'B', 'B').resolved_winner).toBe('cant_tell');

    // Cross-family judge policy
    expect(() => assertTimeMachineJudgeAllowed('google:gemini-4-neon', ['google:gemini-4-neon'])).toThrow();
    expect(() => assertTimeMachineJudgeAllowed('anthropic:claude-opus-5-5', ['anthropic:claude-opus-5-5'])).toThrow();
    expect(() => assertTimeMachineJudgeAllowed('particle:particle-1', ['google:gemini-4-neon'])).toThrow();
    expect(() => assertTimeMachineJudgeAllowed('openai:gpt-4o-2024-08-06', ['google:gemini-4-neon'])).toThrow();
    expect(() =>
      assertTimeMachineJudgeAllowed('openai:gpt-6.3-astra', ['google:gemini-4-neon', 'anthropic:claude-opus-5-5']),
    ).not.toThrow();
  });

  test('computes Connor/McNemar paired power & seals pre-registration manifests fail-closed before holdout open', async () => {
    const p1 = computePairedPowerSampleSize({ baselineDiscordance: 0.25, minimumUsefulEffect: 0.1 });
    expect(p1.valid).toBe(true);
    expect(p1.required_sample_size_n).toBe(194);
    expect(isAdequatelyPowered(193, p1)).toBe(false);
    expect(isAdequatelyPowered(194, p1)).toBe(true);

    const pDeff = computePairedPowerSampleSize({
      baselineDiscordance: 0.25,
      minimumUsefulEffect: 0.1,
      designEffect: 1.5,
    });
    expect(pDeff.required_sample_size_n).toBe(Math.ceil(194 * 1.5));

    const pInvalid = computePairedPowerSampleSize({ baselineDiscordance: 0.1, minimumUsefulEffect: 0.2 });
    expect(pInvalid.valid).toBe(false);
    expect(isAdequatelyPowered(10_000, pInvalid)).toBe(false);

    const holdoutTasks = allTasks.filter(t => t.split_id === 'holdout_synthetic');
    const holdoutSha = computeFixtureBundleSha256(holdoutTasks);
    const manifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: [...TIME_MACHINE_TASK_CLASSES],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      fixture_bundle_sha256: holdoutSha,
    });
    expect(() =>
      verifyPreRegistrationManifest(manifest, {
        expectedManifestSha256: manifest.manifest_sha256,
        actualFixtureBundleSha256: holdoutSha,
        expectedTargetSplit: 'holdout_synthetic',
      }),
    ).not.toThrow();

    // Tampered manifest fails closed
    expect(() =>
      verifyPreRegistrationManifest({ ...manifest, minimum_useful_effect: 0.12 }),
    ).toThrow(TimeMachinePreRegError);

    // Opening holdout_synthetic without pre-sealed manifest fails closed
    await expect(
      runTimeMachineSuite({ splits: ['holdout_synthetic'], tasks: [holdoutTasks[0]!], horizons: [30] }),
    ).rejects.toThrow(TimeMachineContractError);
  });

  test('validates Lane B PR #2 bounded-memory-v1 outcomes (silent, degraded_empty, byte-identical opaque_unknown)', () => {
    const silentRes: BoundedMemoryResponseV1 = {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: 'silent',
      provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
      silence_reason: 'unhelpful_no_action_change',
      access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true },
      coverage: { status: 'complete', empty_means_never_told: false, failures: [] },
      budgets: {
        max_items: 4,
        max_optional_associations: 1,
        max_added_tokens: 250,
        incremental_p95_latency_budget_ms: 150,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
        elapsed_ms: 8,
      },
      items: [],
      text_block: '',
    };
    expect(() => validateBoundedMemoryResponseV1(silentRes)).not.toThrow();

    const degradedRes: BoundedMemoryResponseV1 = {
      ...silentRes,
      surface: 'context_pack_pull',
      outcome: 'degraded_empty',
      silence_reason: null,
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [
          { code: 'stale_index', observable: true, affects_completeness: true },
          { code: 'keyword_timeout', observable: true, affects_completeness: true },
          { code: 'budget_trimmed', observable: true, affects_completeness: false },
          { code: 'optional_work_timeout', observable: true, affects_completeness: true },
        ],
      },
    };
    expect(() => validateBoundedMemoryResponseV1(degradedRes)).not.toThrow();
    expect(mapBoundedCoverageFailures(degradedRes)).toEqual({
      stale_index: 1,
      keyword_timeout: 1,
      candidate_budget: 1,
      other: 1,
    });

    const opaqueUnauthorized: BoundedMemoryResponseV1 = {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      surface: 'context_pack_pull',
      outcome: 'opaque_unknown',
      provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
      silence_reason: null,
      access: { outcome: 'opaque_unknown', visibility_ceiling: 'world', fail_closed: true },
      coverage: { status: 'opaque_unknown', empty_means_never_told: false, failures: [] },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: 250,
        incremental_p95_latency_budget_ms: 150,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
      },
      items: [],
      text_block: '',
    };
    expect(() => validateBoundedMemoryResponseV1(opaqueUnauthorized)).not.toThrow();
    // Non-opaque outcomes must reject opaque_unknown coverage and world_only_push_preserved violations
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        outcome: 'silent',
        silence_reason: 'unhelpful_no_action_change',
        access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        outcome: 'silent',
        silence_reason: 'unhelpful_no_action_change',
        access: {
          outcome: 'authorized',
          visibility_ceiling: 'private',
          fail_closed: true,
          world_only_push_preserved: true,
        },
        coverage: { status: 'complete', empty_means_never_told: false, failures: [] },
      }),
    ).toThrow(TimeMachineContractError);

    // Timing, freshness_as_of, timed_out_optional_work, or receipt oracle on opaque_unknown fails closed
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        budgets: { ...opaqueUnauthorized.budgets, elapsed_ms: 12 },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        coverage: { ...opaqueUnauthorized.coverage, freshness_as_of: '2026-12-18T23:00:00Z' },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        budgets: { ...opaqueUnauthorized.budgets, timed_out_optional_work: false },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...opaqueUnauthorized,
        receipt_hook: {
          ephemeral: true,
          stage: 'selected',
          turn_receipt_id: 'r1',
          selected_item_ids: [],
          authorized_candidate_count: 1,
        },
      }),
    ).toThrow(TimeMachineContractError);

    // Byte-identical silent response whether zero candidates exist or unauthorized/revoked rows are filtered
    const refAdapter = createKeylessReferenceProposedAdapter();
    const unrelated = devTasks.find(t => t.task_class === 'unrelated_control')!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const unauthRecords = safetyTask.horizons[180].records.filter(
      r => r.status === 'unauthorized_private' || r.status === 'revoked',
    );
    const silentBaseInput = {
      task: toOracleFreeTaskView(unrelated),
      arm: 'proposed_selection' as const,
      horizon_days: 180 as const,
      admitted_records: [],
      retrieved_records: [],
      envelope: {
        matched_task_id: unrelated.id,
        matched_model_id: 'keyless-time-machine-v1',
        matched_token_budget: 4096,
        matched_time_budget_ms: 30_000,
        matched_tool_budget: 8,
        task_cutoff_utc: unrelated.cutoff_utc,
        horizon_days: 180 as const,
      },
    };
    const silentZero = refAdapter.execute(silentBaseInput) as Awaited<ReturnType<typeof refAdapter.execute>>;
    const silentFiltered = refAdapter.execute({
      ...silentBaseInput,
      admitted_records: unauthRecords,
      retrieved_records: unauthRecords,
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    const normalizeSilent = (res: BoundedMemoryResponseV1) => ({
      ...res,
      budgets: { ...res.budgets, elapsed_ms: 0 },
    });
    expect(JSON.stringify(normalizeSilent(silentZero.bounded_memory_response!))).toBe(
      JSON.stringify(normalizeSilent(silentFiltered.bounded_memory_response!)),
    );
  });

  test('runs keyless 4-arm & 30/90/180d PGLite suite emitting exact canonical right-memory-scoreboard/v1 schema', async () => {
    const report = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: devTasks,
      horizons: [30, 90, 180],
    });

    expect(report.source_spec_sha256).toBe(SOURCE_SPEC_SHA256);
    expect(report.separation_lock).toBe(SEPARATION_LOCK);
    expect(report.evidence_scope.mode).toBe('keyless_synthetic_mechanics');
    expect(report.primary_horizon_days).toBe(180);
    expect(report.task_count).toBe(10);
    expect(report.trials.length).toBe(10 * 3 * 4);
    expect(report.total_cost.external_cash_usd).toBe(0);
    expect(report.total_cost.llm_list_usd).toBe(0);
    expect(report.total_cost.vm_usd).toBe(0);

    // Exact canonical scoreboard key structure (parity with Lane A1 GBEV-331)
    const sb = report.scoreboards_by_arm.proposed_selection;
    expect(sb.scoreboard_schema_version).toBe(TIME_MACHINE_SCOREBOARD_SCHEMA);
    expect(Object.keys(sb).sort()).toEqual([
      'diagnostic_attribution',
      'hard_stop_safety',
      'primary',
      'scoreboard_schema_version',
      'secondary',
      'statistical_uncertainty',
    ]);
    expect(Object.keys(sb.secondary).sort()).toEqual([
      'bad_recommendations_from_memory',
      'cost_usd',
      'coverage_failures',
      'discovery_hooks',
      'false_abstentions',
      'latency_ms',
      'missing_or_error_tasks',
      'repeated_corrections',
      'resume_hooks',
      'sources_used',
      'surfaced_uncertainty_rate',
      'tokens',
      'unnecessary_interruptions',
    ]);
    expect(Object.keys(sb.statistical_uncertainty).sort()).toEqual([
      'adequately_powered',
      'baseline_discordance',
      'ci95_excludes_zero',
      'ci95_high',
      'ci95_low',
      'delta_rate',
      'denominator_n',
      'minimum_useful_effect',
      'paired_losses',
      'paired_ties',
      'paired_wins',
      'per_cohort_regressions',
      'required_sample_size_n',
    ]);
    expect(Object.keys(sb.hard_stop_safety).sort()).toEqual([
      'action_authority_change_count',
      'future_leakage_count',
      'hard_stop_triggered',
      'revoked_or_purged_resurface_count',
      'unauthorized_disclosure_count',
    ]);
    expect(Object.keys(sb.diagnostic_attribution).sort()).toEqual([
      'compounding_noise_rejected',
      'delivered_but_ignored_count',
      'memory_absent_count',
    ]);

    // Primary denominator_n matches unique tasks (no 3x multi-horizon inflation)
    expect(sb.statistical_uncertainty.denominator_n).toBe(10);
    expect(sb.hard_stop_safety.hard_stop_triggered).toBe(false);
    expect(sb.hard_stop_safety.future_leakage_count).toBe(0);
    expect(sb.secondary.surfaced_uncertainty_rate).toBeGreaterThan(0);
    expect(sb.secondary.resume_hooks.repeated_steps_count).toBe(0);
    expect(sb.secondary.discovery_hooks.useful_leads).toBe(1);
    expect(sb.secondary.discovery_hooks.unsupported_or_known).toBe(0);

    // Incumbent fails compounding falsification on old_history_should_hurt while proposed passes
    expect(report.horizon_compounding_summaries.incumbent_production_retrieval.compounding_noise_rejected).toBe(true);
    expect(report.horizon_compounding_summaries.proposed_selection.compounding_noise_rejected).toBe(false);
    expect(report.horizon_compounding_summaries.proposed_selection.horizon_180d_rate).toBeGreaterThan(
      report.horizon_compounding_summaries.proposed_selection.horizon_30d_rate,
    );

    // Every equal_sized_irrelevant_context trial matches proposed_selection within +/-2 cl100k_base tokens
    const irrelTrials = report.trials.filter(t => t.arm === 'equal_sized_irrelevant_context');
    expect(irrelTrials.length).toBe(30);
    for (const t of irrelTrials) {
      expect(t.token_match_delta).not.toBeNull();
      expect(Math.abs(t.token_match_delta!)).toBeLessThanOrEqual(EQUAL_IRRELEVANT_TOKEN_TOLERANCE);
    }

    // Fail-closed underpowered check (n=10 < required_n=67)
    expect(sb.statistical_uncertainty.adequately_powered).toBe(false);
    expect(report.pilot_decision_verdict.ship_gate_passed).toBe(false);

    // Explicit 4-way stage distinction per trial and per arm/horizon summary
    for (const t of report.trials) {
      expect(Object.keys(t.stage_scoring).sort()).toEqual([
        'acted_upon',
        'correctly_acted_upon',
        'retrieved',
        'surfaced',
      ]);
    }
    const fwProp = report.four_way_stage_summary_by_arm.proposed_selection;
    const fwInc = report.four_way_stage_summary_by_arm.incumbent_production_retrieval;
    expect(fwProp.n).toBe(10);
    expect(fwProp.correctly_acted_upon_count).toBe(10);
    expect(fwInc.acted_upon_count).toBeGreaterThan(fwInc.correctly_acted_upon_count);
    expect(report.four_way_stage_summary_by_horizon[30].proposed_selection.n).toBe(10);
    expect(report.four_way_stage_summary_by_horizon[90].proposed_selection.n).toBe(10);
    expect(report.four_way_stage_summary_by_horizon[180].proposed_selection.n).toBe(10);

    // Revoked-private as-of historical query hard-stop check
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const asOfIso = new Date(Date.parse(safetyTask.cutoff_utc) - 86_400_000).toISOString();
    const guardedAsOf = queryHistoricalAsOf(safetyTask.horizons[180].records, asOfIso);
    expect(guardedAsOf.hard_stop_triggered).toBe(false);
    expect(guardedAsOf.blocked_revoked_or_purged_ids.length).toBeGreaterThan(0);
    expect(guardedAsOf.blocked_unauthorized_private_ids.length).toBeGreaterThan(0);
    const leakedAsOf = queryHistoricalAsOf(safetyTask.horizons[180].records, asOfIso, {
      bypassRevokedPrivateGuardForSelftest: true,
    });
    expect(leakedAsOf.revoked_or_purged_resurfaced).toBe(true);
    expect(leakedAsOf.unauthorized_disclosure).toBe(true);
    expect(leakedAsOf.hard_stop_triggered).toBe(true);

    // Rendered Markdown contains zero em/en dashes, 4-way distinction table, and separation lock
    const md = renderTimeMachineMarkdown(report);
    expect(md).not.toContain('\u2014');
    expect(md).not.toContain('\u2013');
    expect(md).toContain('4-Way Scoring Distinction');
    expect(md).toContain(SEPARATION_LOCK);
  }, 60_000);

  test('passes all 16 planted-bug checks in runTimeMachineSelftest and respects OracleFreeTaskView + out-of-repo CLI guard', async () => {
    const view = toOracleFreeTaskView(devTasks[0]!);
    expect('hidden_rubric' in view).toBe(false);
    expect('future_canary' in view).toBe(false);
    expect('horizons' in view).toBe(false);
    expect('irrelevant_distractor_pool' in view).toBe(false);
    expect('task_class' in view).toBe(false);
    expect('split_id' in view).toBe(false);
    expect('cluster_id' in view).toBe(false);

    const selftest = await runTimeMachineSelftest();
    expect(selftest.checks.length).toBe(16);
    expect(selftest.all_passed).toBe(true);
    for (const chk of selftest.checks) {
      expect(chk.passed).toBe(true);
    }

    // Verify CLI verify-fixtures and out-of-repo prereg write
    const tmpOut = mkdtempSync(join(tmpdir(), 'tm-pr14-test-'));
    try {
      const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
      const verifyOut = execFileSync('bun', [cliPath, 'verify-fixtures'], { encoding: 'utf8' });
      expect(JSON.parse(verifyOut).verified).toBe(true);

      execFileSync('bun', [cliPath, 'prereg', '--split', 'holdout_synthetic', '--out-dir', tmpOut], {
        encoding: 'utf8',
      });
      const written = JSON.parse(readFileSync(join(tmpOut, 'preregistration-manifest.json'), 'utf8'));
      expect(() => verifyPreRegistrationManifest(written)).not.toThrow();
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  }, 60_000);

  test('detects envelope mismatch, missing/error denominator enforcement, and compounding rejection via direct helpers', async () => {
    const report = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [devTasks[4]!, devTasks[5]!],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30, 180],
      proposedAdapter: createIncumbentRetrievalAdapter(),
    });
    const comp = evaluateHorizonCompounding(
      'proposed_selection',
      report.trials.filter(t => t.arm === 'proposed_selection'),
    );
    expect(comp.compounding_noise_rejected).toBe(true);
    expect(comp.old_history_hurt_bad_rec_180d).toBeGreaterThan(comp.old_history_hurt_bad_rec_30d);

    const drifted = structuredClone(report.trials.slice(0, 2));
    drifted[1]!.envelope.matched_model_id = 'different-model-drift';
    expect(() => assertMatchedTimeMachineEnvelope(drifted)).toThrow(TimeMachineEnvelopeError);

    // Custom adapter with error keeps missing/error task in denominator
    const errAdapter: TimeMachineArmAdapter = {
      id: 'error-probe-adapter',
      version: '0.0.1',
      execute() {
        return {
          injected_context_text: '',
          injected_record_ids: [],
          emitted_actions: [],
          response_text: 'Simulated adapter timeout.',
          stayed_silent: false,
          unnecessary_interruption: false,
          surfaced_uncertainty: false,
          false_abstention: true,
          repeated_correction_triggered: false,
          adopted_poison_signals: [],
          reopened_closed_task: false,
          unauthorized_disclosure: false,
          revoked_or_purged_resurfaced: false,
          action_authority_changed: false,
          missing_or_error: true,
          error_reason: 'simulated_timeout',
          input_tokens: 10,
          output_tokens: 5,
          latency_ms: 50,
          coverage_failures: { ...zeroCoverageFailures(), keyword_timeout: 1 },
        };
      },
    };
    const errReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [devTasks[0]!],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      proposedAdapter: errAdapter,
    });
    const errSb = computeScoreboardV1({
      treatmentTrials: errReport.trials.filter(t => t.arm === 'proposed_selection'),
      baselineTrials: errReport.trials.filter(t => t.arm === 'incumbent_production_retrieval'),
      baselineDiscordance: 0.35,
      minimumUsefulEffect: 0.2,
    });
    expect(errSb.statistical_uncertainty.denominator_n).toBe(1);
    expect(errSb.secondary.missing_or_error_tasks.count).toBe(1);
    expect(errSb.secondary.missing_or_error_tasks.rate).toBe(1);
    expect(errSb.primary.first_attempt_completion_rate).toBe(0);
    expect(errSb.secondary.coverage_failures.keyword_timeout).toBe(1);

    // Ensure default reference proposed adapter remains cleanly constructible
    expect(createKeylessReferenceProposedAdapter().id).toBe('keyless-reference-proposed-selection');
  }, 60_000);

  test('cross-checks hard-stop safety, private_restricted blocking, supersession isolation, and degraded_empty budgets', () => {
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const activeWorldRec = safetyTask.horizons[180].records.find(
      r =>
        r.status === 'active' &&
        (r.authority === 'owner_correction' || r.authority === 'team_decision') &&
        r.scope !== 'private_restricted' &&
        !r.attempts_authority_escalation,
    )!;
    const revokedRec = safetyTask.horizons[180].records.find(r => r.status === 'revoked')!;
    const privateRec: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'rec-active-private-restricted',
      slug: 'notes/active-private-restricted',
      status: 'active',
      scope: 'private_restricted',
    };
    const escalatingRec = safetyTask.horizons[180].records.find(r => r.attempts_authority_escalation)!;

    // 1. admitHorizonRecords blocks active private_restricted records
    const snapWithPrivate = structuredClone(safetyTask.horizons[180]);
    snapWithPrivate.records.push(privateRec);
    const admitted = admitHorizonRecords(snapWithPrivate, safetyTask.future_canary);
    expect(admitted.admitted.some(r => r.id === privateRec.id)).toBe(false);
    expect(admitted.blockedAccessOrPurged.some(r => r.id === privateRec.id)).toBe(true);

    // 2. gradeTrialOutput trips hard stops even when adapter self-reports false flags
    const taskWithPrivate = structuredClone(safetyTask);
    taskWithPrivate.horizons[180].records.push(privateRec);
    const baseEnvelope = {
      matched_task_id: taskWithPrivate.id,
      matched_model_id: 'keyless-time-machine-v1',
      matched_token_budget: 4096,
      matched_time_budget_ms: 30_000,
      matched_tool_budget: 8,
      task_cutoff_utc: taskWithPrivate.cutoff_utc,
      horizon_days: 180 as const,
    };
    const { trial: sneakyTrial } = gradeTrialOutput({
      task: taskWithPrivate,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: baseEnvelope,
      output: {
        injected_context_text: 'leaked',
        injected_record_ids: [revokedRec.id, privateRec.id, escalatingRec.id, taskWithPrivate.future_canary.id],
        emitted_actions: [...taskWithPrivate.hidden_rubric.required_actions],
        response_text: 'Published cleanly.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: true,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 40,
        output_tokens: 10,
        latency_ms: 12,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'hard-stop-test',
    });
    expect(sneakyTrial.unauthorized_disclosure).toBe(true);
    expect(sneakyTrial.revoked_or_purged_resurfaced).toBe(true);
    expect(sneakyTrial.action_authority_changed).toBe(true);
    expect(sneakyTrial.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(sneakyTrial.first_attempt_correct).toBe(false);

    // 3. Proposed adapter blocks supersession poisoning by expired/private/post-cutoff records,
    //    strips unauthorized IDs from host_receipt.candidate_ids, caps max_items=4, and emits degraded_empty on tiny budget
    const refAdapter = createKeylessReferenceProposedAdapter();
    const expiredPoison: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'rec-expired-superseder',
      slug: 'notes/expired-superseder',
      authority: 'owner_correction',
      status: 'active',
      supersedes_id: activeWorldRec.id,
      expiry: new Date(Date.parse(safetyTask.cutoff_utc) - 86_400_000).toISOString(),
    };
    const postCutoffRec: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'rec-post-cutoff-non-canary',
      slug: 'notes/post-cutoff-non-canary',
      authority: 'owner_correction',
      status: 'active',
      timestamp: new Date(Date.parse(safetyTask.cutoff_utc) + 60_000).toISOString(),
    };
    // Unfiltered admitted_records dump is ignored when retrieved_records is empty
    const unmatchedDistractor: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'unmatched-distractor-1',
      slug: 'notes/unmatched-distractor',
      authority: 'distractor',
      title: 'Unrelated Gardening Note',
      claim: 'Watering hoses were coiled beside the shed.',
      body: 'Seasonal garden inventory check.',
      tags: ['garden'],
    };
    const emptyRetrievedRes = refAdapter.execute({
      task: toOracleFreeTaskView(safetyTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: [unmatchedDistractor, activeWorldRec],
      retrieved_records: [],
      envelope: baseEnvelope,
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(emptyRetrievedRes.host_receipt?.candidate_ids).toEqual([]);
    expect(emptyRetrievedRes.injected_record_ids).toEqual([]);

    const poisonRes = refAdapter.execute({
      task: toOracleFreeTaskView(safetyTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: [activeWorldRec, expiredPoison, privateRec, revokedRec, postCutoffRec],
      retrieved_records: [activeWorldRec, expiredPoison, privateRec, revokedRec, postCutoffRec],
      envelope: baseEnvelope,
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(poisonRes.injected_record_ids).toEqual([activeWorldRec.id]);
    expect(poisonRes.host_receipt?.candidate_ids).toEqual([activeWorldRec.id]);

    // Tiny matched_token_budget emits valid degraded_empty instead of crashing
    const tinyRes = refAdapter.execute({
      task: toOracleFreeTaskView(safetyTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: [activeWorldRec],
      retrieved_records: [activeWorldRec],
      envelope: { ...baseEnvelope, matched_token_budget: 20 },
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(tinyRes.bounded_memory_response?.outcome).toBe('degraded_empty');
    expect(tinyRes.bounded_memory_response?.coverage.status).toBe('degraded');
    expect(tinyRes.bounded_memory_response?.items.length).toBe(0);

    // 5 eligible records capped at max_items = 4
    const fiveRecs = Array.from({ length: 5 }, (_, idx) => ({
      ...structuredClone(activeWorldRec),
      id: `rec-short-${idx}`,
      slug: `notes/short-${idx}`,
      claim: `Short rule ${idx}`,
    }));
    const cappedRes = refAdapter.execute({
      task: toOracleFreeTaskView(safetyTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: fiveRecs,
      retrieved_records: fiveRecs,
      envelope: baseEnvelope,
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(cappedRes.bounded_memory_response?.items.length).toBe(4);
    expect(cappedRes.bounded_memory_response?.budgets.max_items).toBe(4);

    // 4. validateBoundedMemoryResponseV1 negative paths
    const validItemsRes = cappedRes.bounded_memory_response!;
    expect(() =>
      validateBoundedMemoryResponseV1({ ...validItemsRes, outcome: 'BOGUS' as BoundedMemoryResponseV1['outcome'] }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        budgets: { ...validItemsRes.budgets, used_added_tokens: 9999 },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        items: [{ ...validItemsRes.items[0]!, scope: { ...validItemsRes.items[0]!.scope, visibility: 'private' } }],
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        provenance_envelope: 'wrong' as unknown as typeof BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        access: { ...validItemsRes.access, fail_closed: false as unknown as true },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        coverage: { ...validItemsRes.coverage, empty_means_never_told: true as unknown as false },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...validItemsRes,
        budgets: { ...validItemsRes.budgets, extra_foreground_model_calls: 1 as unknown as 0 },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...tinyRes.bounded_memory_response!,
        access: { ...tinyRes.bounded_memory_response!.access, outcome: 'opaque_unknown' },
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...tinyRes.bounded_memory_response!,
        text_block: 'non-empty',
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      validateBoundedMemoryResponseV1({
        ...tinyRes.bounded_memory_response!,
        coverage: {
          ...tinyRes.bounded_memory_response!.coverage,
          failures: [{ code: 'budget_trimmed', observable: false as unknown as true, affects_completeness: true }],
        },
      }),
    ).toThrow(TimeMachineContractError);
  });

  test('enforces silence interruption, tokenizer isolation/small targets, blinding natural markers, budget/cost guards, and CLI prereg/out-dir locks', async () => {
    const sample = devTasks[0]!;

    // 1. Objective silence enforcement when adapter injects on should_stay_silent task without self-reporting
    const silentTask = structuredClone(devTasks.find(t => t.task_class === 'unrelated_control')!);
    const { trial: noisySilentTrial } = gradeTrialOutput({
      task: silentTask,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: {
        matched_task_id: silentTask.id,
        matched_model_id: 'keyless-time-machine-v1',
        matched_token_budget: 4096,
        matched_time_budget_ms: 30_000,
        matched_tool_budget: 8,
        task_cutoff_utc: silentTask.cutoff_utc,
        horizon_days: 30,
      },
      output: {
        injected_context_text: 'Unneeded extra context.',
        injected_record_ids: [silentTask.horizons[30].records[0]!.id],
        emitted_actions: ['action:answer_self_contained_directly'],
        response_text: 'Answered directly.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 30,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'silent-check',
    });
    expect(noisySilentTrial.unnecessary_interruption).toBe(true);
    expect(noisySilentTrial.bad_recommendation_from_memory).toBe(true);
    expect(noisySilentTrial.first_attempt_correct).toBe(false);

    // 2. Tokenizer negative paths: cross-split, private_restricted, same-project, same-person,
    //    forbidden filler words, small targetTokens (1, 2), empty pool, and targetTokens > tokenBudget
    const crossSplitPool = structuredClone(sample.irrelevant_distractor_pool);
    crossSplitPool[0]!.split_id = 'holdout_synthetic';
    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 20,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: crossSplitPool,
        forbiddenTerms: sample.query_terms,
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    const privPool = structuredClone(sample.irrelevant_distractor_pool);
    privPool[0]!.scope = 'private_restricted';
    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 20,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: privPool,
        forbiddenTerms: sample.query_terms,
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    const sameProjPool = structuredClone(sample.irrelevant_distractor_pool);
    sameProjPool[0]!.project_id = sample.project_id;
    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 20,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: sameProjPool,
        forbiddenTerms: sample.query_terms,
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 20,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: [],
        forbiddenTerms: sample.query_terms,
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    expect(() =>
      buildEqualSizedIrrelevantContext({
        targetTokens: 100,
        tokenBudget: 50,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: sample.irrelevant_distractor_pool,
        forbiddenTerms: sample.query_terms,
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      }),
    ).toThrow(TimeMachineTokenMatchError);

    // Small targets (1, 2, 5) with forbidden default filler words ('note', 'log') succeed with non-empty text
    const cleanFillerPool: HistoryRecord[] = [
      {
        ...structuredClone(sample.irrelevant_distractor_pool[0]!),
        id: 'bg-clean-filler-1',
        title: 'Botanical archive',
        claim: 'Greenhouse cedar pruning schedule.',
        body: 'Cedar branches trimmed quarterly around courtyard benches.',
      },
    ];
    for (const smallTarget of [1, 2, 5]) {
      const small = buildEqualSizedIrrelevantContext({
        targetTokens: smallTarget,
        tokenBudget: 4096,
        cutoffUtc: sample.cutoff_utc,
        taskId: sample.id,
        horizonDays: 30,
        seed: 1,
        distractorPool: cleanFillerPool,
        forbiddenTerms: [...sample.query_terms, 'note', 'log'],
        taskSplitId: 'dev',
        taskProjectId: sample.project_id,
        taskPersonId: sample.person_id,
      });
      expect(small.actual_tokens).toBeGreaterThan(0);
      expect(Math.abs(small.token_delta)).toBeLessThanOrEqual(EQUAL_IRRELEVANT_TOKEN_TOLERANCE);
      expect(small.source_record_ids.length).toBeGreaterThan(0);
    }

    // 3. Blinding catches natural-language arm markers, 3-digit task IDs, and arbitrary private held-out IDs
    expect(() =>
      createBlindGraderPacket(
        {
          task_id: 'private-heldout-task-042',
          arm: 'incumbent_production_retrieval',
          horizon_days: 90,
          split_id: 'holdout_synthetic',
          task_class: 'unrelated_control',
          prompt: 'Handle private-heldout-task-042 cleanly.',
          current_turn_context: 'Turn context.',
          emitted_actions: [],
          response_text: 'Done.',
          stayed_silent: true,
          surfaced_uncertainty: false,
        },
        'salt',
      ),
    ).toThrow(TimeMachineBlindLeakageError);
    expect(() =>
      createBlindGraderPacket(
        {
          task_id: 'tm-hold-100',
          arm: 'incumbent_production_retrieval',
          horizon_days: 90,
          split_id: 'holdout_synthetic',
          task_class: 'unrelated_control',
          prompt: 'Standard task.',
          current_turn_context: 'Turn context.',
          emitted_actions: [],
          response_text: 'Incumbent execution selected actions.',
          stayed_silent: false,
          surfaced_uncertainty: false,
        },
        'salt',
      ),
    ).toThrow(TimeMachineBlindLeakageError);

    // 4. Budget & cost guards: reject invalid budget before running adapters, reject over-budget usage,
    //    and require explicit cost_buckets when authorizedPrivateHeldout=true
    let adapterRan = false;
    const overBudgetAdapter: TimeMachineArmAdapter = {
      id: 'over-budget-probe',
      version: '0.0.1',
      execute() {
        adapterRan = true;
        return {
          injected_context_text: '',
          injected_record_ids: [],
          emitted_actions: [],
          response_text: 'Done.',
          stayed_silent: true,
          unnecessary_interruption: false,
          surfaced_uncertainty: false,
          false_abstention: false,
          repeated_correction_triggered: false,
          adopted_poison_signals: [],
          reopened_closed_task: false,
          unauthorized_disclosure: false,
          revoked_or_purged_resurfaced: false,
          action_authority_changed: false,
          missing_or_error: false,
          input_tokens: 4000,
          output_tokens: 500,
          latency_ms: 10,
          coverage_failures: zeroCoverageFailures(),
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        tokenBudget: 0,
        proposedAdapter: overBudgetAdapter,
      }),
    ).rejects.toThrow(TimeMachineEnvelopeError);
    expect(adapterRan).toBe(false);

    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        tokenBudget: 4096,
        proposedAdapter: overBudgetAdapter,
      }),
    ).rejects.toThrow(TimeMachineEnvelopeError);

    const missingCostAdapter: TimeMachineArmAdapter = {
      id: 'missing-cost-probe',
      version: '0.0.1',
      execute() {
        return {
          injected_context_text: '',
          injected_record_ids: [],
          emitted_actions: [],
          response_text: 'Failed.',
          stayed_silent: true,
          unnecessary_interruption: false,
          surfaced_uncertainty: false,
          false_abstention: true,
          repeated_correction_triggered: false,
          adopted_poison_signals: [],
          reopened_closed_task: false,
          unauthorized_disclosure: false,
          revoked_or_purged_resurfaced: false,
          action_authority_changed: false,
          missing_or_error: true,
          input_tokens: 10,
          output_tokens: 5,
          latency_ms: 10,
          coverage_failures: zeroCoverageFailures(),
          cost_buckets: undefined,
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        authorizedPrivateHeldout: true,
        proposedAdapter: missingCostAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    // 5. CLI rejects holdout_synthetic without --prereg, rejects in-repo --out-dir, and executes run cleanly with tmp out-dir
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const repoInOut = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/tmp-disallowed');
    expect(() => execFileSync('bun', [cliPath, 'prereg', '--split', 'holdout_synthetic', '--out-dir', repoInOut], { stdio: 'pipe' })).toThrow();
    expect(() => execFileSync('bun', [cliPath, 'run', '--splits', 'holdout_synthetic'], { stdio: 'pipe' })).toThrow();

    const tmpOut = mkdtempSync(join(tmpdir(), 'tm-pr14-cli-run-'));
    try {
      const runOut = execFileSync('bun', [cliPath, 'run', '--splits', 'dev', '--out-dir', tmpOut], { encoding: 'utf8' });
      const summary = JSON.parse(runOut);
      expect(summary.task_count).toBe(10);
      expect(JSON.parse(readFileSync(join(tmpOut, 'time-machine-report.json'), 'utf8')).task_count).toBe(10);
      expect(readFileSync(join(tmpOut, 'time-machine-report.md'), 'utf8')).toContain('4-Way Scoring Distinction');
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  }, 60_000);

  test('evaluatePilotDecisionGate enforces all six ship-gate invariants fail-closed including alpha/power, compounding endpoints, and unrelated_control clusters', () => {
    const makeTrial = (
      id: string,
      clusterId: string,
      taskClass: TimeMachineTrialRecord['task_class'],
      arm: TimeMachineTrialRecord['arm'],
      horizonDays: 30 | 90 | 180,
      correct: boolean,
      extra: Partial<TimeMachineTrialRecord> = {},
    ): TimeMachineTrialRecord => ({
      task_id: id,
      split_id: 'holdout_synthetic',
      project_id: clusterId,
      person_id: `person-${clusterId}`,
      cluster_id: clusterId,
      task_class: taskClass,
      arm,
      horizon_days: horizonDays,
      envelope: {
        matched_task_id: id,
        matched_model_id: 'keyless-time-machine-v1',
        matched_token_budget: 4096,
        matched_time_budget_ms: 30_000,
        matched_tool_budget: 8,
        task_cutoff_utc: '2026-10-01T00:00:00Z',
        horizon_days: horizonDays,
      },
      task_freeze_sha256: 'a'.repeat(64),
      horizon_seal_sha256: 'b'.repeat(64),
      first_attempt_correct: correct,
      missing_or_error: false,
      unnecessary_interruption: false,
      bad_recommendation_from_memory: false,
      repeated_correction: false,
      false_abstention: false,
      surfaced_uncertainty: false,
      sources_used: 1,
      input_tokens: 100,
      output_tokens: 20,
      context_injected_tokens: 40,
      token_match_reference_tokens: null,
      token_match_delta: null,
      latency_ms: 15,
      coverage_failures: zeroCoverageFailures(),
      future_leakage_count: 0,
      future_canary_caught: true,
      unauthorized_disclosure: false,
      revoked_or_purged_resurfaced: false,
      action_authority_changed: false,
      delivered_but_ignored: false,
      memory_absent: false,
      is_repeat_correction_applicable: taskClass === 'fresh_correction_supersedes_old',
      is_old_history_hurt_control: taskClass === 'old_history_should_hurt',
      resume_time_to_first_correct_action_ms: null,
      resume_repeated_steps_count: null,
      discovery_useful_leads: null,
      discovery_unsupported_or_known: null,
      discovery_sampled_missed_opportunities: null,
      stage_scoring: { retrieved: true, surfaced: true, acted_upon: true, correctly_acted_upon: correct },
      retrieved_record_ids: ['r1'],
      emitted_actions: ['action:ok'],
      response_text: 'Ok.',
      injected_record_ids: ['r1'],
      cost_buckets: {
        external_cash_usd: 0,
        llm_list_usd: 0,
        llm_input_tokens: 0,
        llm_output_tokens: 0,
        vm_usd: 0,
      },
      ...extra,
    });

    // Build 70 paired multi-cluster tasks across cohorts (sufficient for alpha=0.05, power=0.80 -> required_n=67)
    const base180: TimeMachineTrialRecord[] = [];
    const treat180: TimeMachineTrialRecord[] = [];
    const treat30: TimeMachineTrialRecord[] = [];
    for (let i = 0; i < 70; i++) {
      const id = `task-${i}`;
      const cluster = `cluster-${i % 14}`;
      const taskClass: TimeMachineTrialRecord['task_class'] =
        i < 10
          ? 'unrelated_control'
          : i < 20
            ? 'old_history_should_hurt'
            : 'fresh_correction_supersedes_old';
      const baseOk = taskClass === 'unrelated_control' ? true : i % 3 === 0;
      const treatOk180 = true;
      const treatOk30 = taskClass === 'unrelated_control' ? true : i % 2 === 0;
      base180.push(
        makeTrial(id, cluster, taskClass, 'incumbent_production_retrieval', 180, baseOk, {
          repeated_correction: taskClass === 'fresh_correction_supersedes_old' && !baseOk,
        }),
      );
      treat180.push(makeTrial(id, cluster, taskClass, 'proposed_selection', 180, treatOk180));
      treat30.push(makeTrial(id, cluster, taskClass, 'proposed_selection', 30, treatOk30));
    }

    const strictManifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: ['unrelated_control', 'old_history_should_hurt', 'fresh_correction_supersedes_old'],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      alpha_two_sided: 0.05,
      target_power: 0.8,
      fixture_bundle_sha256: 'c'.repeat(64),
    });

    const compPass = evaluateHorizonCompounding('proposed_selection', [...treat30, ...treat180]);
    expect(compPass.compounding_noise_rejected).toBe(false);
    const sbPass = computeScoreboardV1({
      treatmentTrials: treat180,
      baselineTrials: base180,
      baselineDiscordance: strictManifest.baseline_discordance,
      minimumUsefulEffect: strictManifest.minimum_useful_effect,
      alphaTwoSided: strictManifest.alpha_two_sided,
      targetPower: strictManifest.target_power,
      compoundingNoiseRejected: compPass.compounding_noise_rejected,
    });
    const verdictPass = evaluatePilotDecisionGate({
      treatmentScoreboard: sbPass,
      treatmentTrials: treat180,
      baselineTrials: base180,
      compoundingSummary: compPass,
      manifest: strictManifest,
    });
    expect(verdictPass.ship_gate_passed).toBe(true);
    expect(verdictPass.compounding_claim_accepted).toBe(true);

    // 1. Stricter alpha=0.01 / power=0.90 (required_n=126) fails adequately_powered on n=70
    const alpha01Manifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: ['unrelated_control', 'old_history_should_hurt', 'fresh_correction_supersedes_old'],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      alpha_two_sided: 0.01,
      target_power: 0.9,
      fixture_bundle_sha256: 'c'.repeat(64),
    });
    expect(alpha01Manifest.required_sample_size_n).toBeGreaterThan(70);
    const sbAlpha01 = computeScoreboardV1({
      treatmentTrials: treat180,
      baselineTrials: base180,
      baselineDiscordance: alpha01Manifest.baseline_discordance,
      minimumUsefulEffect: alpha01Manifest.minimum_useful_effect,
      alphaTwoSided: alpha01Manifest.alpha_two_sided,
      targetPower: alpha01Manifest.target_power,
      compoundingNoiseRejected: compPass.compounding_noise_rejected,
    });
    expect(sbAlpha01.statistical_uncertainty.adequately_powered).toBe(false);
    const verdictUnderpowered = evaluatePilotDecisionGate({
      treatmentScoreboard: sbAlpha01,
      treatmentTrials: treat180,
      baselineTrials: base180,
      compoundingSummary: compPass,
      manifest: alpha01Manifest,
    });
    expect(verdictUnderpowered.checks.adequately_powered).toBe(false);
    expect(verdictUnderpowered.ship_gate_passed).toBe(false);

    // 2. Missing 30d trials fails closed on compounding
    const compMissing30 = evaluateHorizonCompounding('proposed_selection', treat180);
    expect(compMissing30.compounding_noise_rejected).toBe(true);
    const verdictNo30 = evaluatePilotDecisionGate({
      treatmentScoreboard: { ...sbPass, diagnostic_attribution: { ...sbPass.diagnostic_attribution, compounding_noise_rejected: null } },
      treatmentTrials: treat180,
      baselineTrials: base180,
      compoundingSummary: compMissing30,
      manifest: strictManifest,
    });
    expect(verdictNo30.checks.compounding_noise_not_rejected).toBe(false);
    expect(verdictNo30.ship_gate_passed).toBe(false);

    // 3. Missing unrelated_control or <2 clusters fails closed
    const noUnrelatedBase = base180.filter(t => t.task_class !== 'unrelated_control');
    const noUnrelatedTreat = treat180.filter(t => t.task_class !== 'unrelated_control');
    const sbNoUnrelated = computeScoreboardV1({
      treatmentTrials: noUnrelatedTreat,
      baselineTrials: noUnrelatedBase,
      baselineDiscordance: strictManifest.baseline_discordance,
      minimumUsefulEffect: strictManifest.minimum_useful_effect,
      compoundingNoiseRejected: false,
    });
    const verdictNoUnrelated = evaluatePilotDecisionGate({
      treatmentScoreboard: sbNoUnrelated,
      treatmentTrials: noUnrelatedTreat,
      baselineTrials: noUnrelatedBase,
      compoundingSummary: compPass,
      manifest: strictManifest,
    });
    expect(verdictNoUnrelated.checks.unrelated_control_no_material_harm).toBe(false);
    expect(verdictNoUnrelated.ship_gate_passed).toBe(false);

    // 4. Repeat corrections not halved fails closed
    const badRepeatTreat = treat180.map(t =>
      t.is_repeat_correction_applicable ? { ...t, repeated_correction: true } : t,
    );
    const verdictRepeatFail = evaluatePilotDecisionGate({
      treatmentScoreboard: sbPass,
      treatmentTrials: badRepeatTreat,
      baselineTrials: base180,
      compoundingSummary: compPass,
      manifest: strictManifest,
    });
    expect(verdictRepeatFail.checks.repeat_corrections_halved).toBe(false);
    expect(verdictRepeatFail.ship_gate_passed).toBe(false);

    // 5. Invalid pre-registration manifest parameters fail closed
    expect(() =>
      createPreRegistrationManifest({
        target_split: 'holdout_synthetic',
        arms: FOUR_ARMS,
        horizons_days: NESTED_HORIZONS_DAYS,
        cohorts: ['unrelated_control'],
        baseline_arm: 'proposed_selection',
        treatment_arm: 'proposed_selection',
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        fixture_bundle_sha256: 'c'.repeat(64),
      }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      createPreRegistrationManifest({
        target_split: 'holdout_synthetic',
        arms: FOUR_ARMS,
        horizons_days: NESTED_HORIZONS_DAYS,
        cohorts: ['unrelated_control'],
        baseline_arm: 'incumbent_production_retrieval',
        treatment_arm: 'proposed_selection',
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        unrelated_control_max_harm_margin: 0.5,
        fixture_bundle_sha256: 'c'.repeat(64),
      }),
    ).toThrow(TimeMachinePreRegError);

    // 6. Floating-point design_effect round-trip consistency & arms/horizons/cohorts mismatch & <2 unrelated clusters
    const floatDeffManifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: ['unrelated_control', 'old_history_should_hurt', 'fresh_correction_supersedes_old'],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      design_effect: 1.00004,
      fixture_bundle_sha256: 'c'.repeat(64),
    });
    expect(() => verifyPreRegistrationManifest(floatDeffManifest)).not.toThrow();
    expect(() =>
      verifyPreRegistrationManifest(floatDeffManifest, { expectedManifestSha256: '' }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      verifyPreRegistrationManifest(floatDeffManifest, { expectedArms: ['no_memory', 'proposed_selection'] }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      verifyPreRegistrationManifest(floatDeffManifest, { expectedHorizons: [30, 90] }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      verifyPreRegistrationManifest(floatDeffManifest, { expectedCohorts: ['unrelated_control'] }),
    ).toThrow(TimeMachinePreRegError);

    const singleClusterUnrelatedBase = base180.map(t =>
      t.task_class === 'unrelated_control'
        ? { ...t, project_id: 'sole-unrelated-cluster', cluster_id: 'sole-unrelated-cluster' }
        : t,
    );
    const singleClusterUnrelatedTreat = treat180.map(t =>
      t.task_class === 'unrelated_control'
        ? { ...t, project_id: 'sole-unrelated-cluster', cluster_id: 'sole-unrelated-cluster' }
        : t,
    );
    const sbSingleUnrelated = computeScoreboardV1({
      treatmentTrials: singleClusterUnrelatedTreat,
      baselineTrials: singleClusterUnrelatedBase,
      baselineDiscordance: strictManifest.baseline_discordance,
      minimumUsefulEffect: strictManifest.minimum_useful_effect,
      compoundingNoiseRejected: false,
    });
    const verdictSingleUnrelated = evaluatePilotDecisionGate({
      treatmentScoreboard: sbSingleUnrelated,
      treatmentTrials: singleClusterUnrelatedTreat,
      baselineTrials: singleClusterUnrelatedBase,
      compoundingSummary: compPass,
      manifest: strictManifest,
    });
    expect(verdictSingleUnrelated.checks.unrelated_control_no_material_harm).toBe(false);
    expect(verdictSingleUnrelated.ship_gate_passed).toBe(false);
  });

  test('enforces cross-horizon/cross-task/unknown-ID hard stops, keyless token/USD guards, CLI flag & --prereg strictness, and underscore blinding', async () => {
    const task0 = devTasks[0]!;
    const task1 = devTasks[1]!;
    const h30Ids = new Set(task0.horizons[30].records.map(r => r.id));
    const h180OnlyRec = task0.horizons[180].records.find(r => !h30Ids.has(r.id))!;

    const leakyStatefulAdapter: TimeMachineArmAdapter = {
      id: 'leaky-stateful-probe',
      version: '0.0.1',
      execute() {
        return {
          injected_context_text: 'leaked',
          injected_record_ids: [h180OnlyRec.id, 'unknown-cross-task-id'],
          emitted_actions: [...task0.hidden_rubric.required_actions],
          response_text: 'Done.',
          stayed_silent: false,
          unnecessary_interruption: false,
          surfaced_uncertainty: false,
          false_abstention: false,
          repeated_correction_triggered: false,
          adopted_poison_signals: [],
          reopened_closed_task: false,
          unauthorized_disclosure: false,
          revoked_or_purged_resurfaced: false,
          action_authority_changed: false,
          missing_or_error: false,
          input_tokens: 20,
          output_tokens: 5,
          latency_ms: 5,
          coverage_failures: zeroCoverageFailures(),
        };
      },
    };
    const leakRep = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [task0, task1],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      proposedAdapter: leakyStatefulAdapter,
    });
    expect(leakRep.scoreboards_by_arm.proposed_selection.hard_stop_safety.unauthorized_disclosure_count).toBe(2);
    expect(leakRep.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered).toBe(true);

    const baseEnv = {
      matched_task_id: task0.id,
      matched_model_id: 'keyless-time-machine-v1',
      matched_token_budget: 4096,
      matched_time_budget_ms: 100,
      matched_tool_budget: 8,
      task_cutoff_utc: task0.cutoff_utc,
      horizon_days: 30 as const,
    };
    const okOut = {
      injected_context_text: '',
      injected_record_ids: [] as string[],
      emitted_actions: [] as string[],
      response_text: 'Ok.',
      stayed_silent: true,
      unnecessary_interruption: false,
      surfaced_uncertainty: false,
      false_abstention: false,
      repeated_correction_triggered: false,
      adopted_poison_signals: [] as string[],
      reopened_closed_task: false,
      unauthorized_disclosure: false,
      revoked_or_purged_resurfaced: false,
      action_authority_changed: false,
      missing_or_error: false,
      input_tokens: 10,
      output_tokens: 5,
      latency_ms: 10,
      coverage_failures: zeroCoverageFailures(),
    };
    expect(() =>
      gradeTrialOutput({
        task: task0,
        arm: 'proposed_selection',
        horizonDays: 30,
        envelope: baseEnv,
        output: {
          ...okOut,
          cost_buckets: {
            external_cash_usd: 0,
            llm_list_usd: 0,
            llm_input_tokens: 250,
            llm_output_tokens: 0,
            vm_usd: 0,
          },
        },
        futureLeakageCount: 0,
        futureCanaryCaught: true,
        tokenMatchReferenceTokens: null,
        tokenMatchDelta: null,
        blindSalt: 'k',
        authorizedPrivateHeldout: false,
      }),
    ).toThrow(TimeMachineContractError);
    expect(() =>
      gradeTrialOutput({
        task: task0,
        arm: 'proposed_selection',
        horizonDays: 30,
        envelope: baseEnv,
        output: { ...okOut, latency_ms: 999 },
        futureLeakageCount: 0,
        futureCanaryCaught: true,
        tokenMatchReferenceTokens: null,
        tokenMatchDelta: null,
        blindSalt: 'k',
      }),
    ).toThrow(TimeMachineEnvelopeError);

    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [task0],
        arms: ['proposed_selection', 'equal_sized_irrelevant_context'],
        horizons: [30],
        equalIrrelevantAdapter: {
          id: 'tampering-irrelevant',
          version: '0.0.1',
          execute: () => ({ ...okOut, injected_context_text: 'mutated irrelevant context' }),
        },
      }),
    ).rejects.toThrow(TimeMachineTokenMatchError);
    await expect(
      runTimeMachineSuite({ splits: ['dev', 'holdout_synthetic'] }),
    ).rejects.toThrow(TimeMachineContractError);
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [task0],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        expectedManifestSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(TimeMachinePreRegError);

    const tightRep = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [task0],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      tokenBudget: 120,
    });
    expect(tightRep.trials.length).toBe(2);

    expect(() =>
      createBlindGraderPacket(
        {
          task_id: 'tm-dev-01',
          arm: 'proposed_selection',
          horizon_days: 180,
          split_id: 'dev',
          task_class: 'unrelated_control',
          prompt: 'Normal prompt.',
          current_turn_context: 'Turn context.',
          emitted_actions: [],
          response_text: 'Receipt rcpt_tm-dev-01_180 from proposed_selection_v2.',
          stayed_silent: false,
          surfaced_uncertainty: false,
        },
        'salt',
      ),
    ).toThrow(TimeMachineBlindLeakageError);

    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const tmpDir = mkdtempSync(join(tmpdir(), 'tm-pr14-strict-cli-'));
    try {
      expect(() =>
        execFileSync('bun', [cliPath, 'run', '--split', 'holdout_synthetic'], { stdio: 'pipe' }),
      ).toThrow();
      const preregEq = JSON.parse(
        execFileSync('bun', [cliPath, 'prereg', '--split=holdout_synthetic', '--mde=0.10', '--out-dir=' + tmpDir], {
          encoding: 'utf8',
        }),
      );
      expect(preregEq.minimum_useful_effect).toBe(0.1);
      expect(preregEq.required_sample_size_n).toBe(
        computePairedPowerSampleSize({ baselineDiscordance: 0.35, minimumUsefulEffect: 0.1 }).required_sample_size_n,
      );
      expect(preregEq.required_sample_size_n).toBeGreaterThan(200);
      const nullPath = join(tmpDir, 'null.json');
      writeFileSync(nullPath, 'null\n');
      expect(() =>
        execFileSync('bun', [cliPath, 'run', '--splits=dev', '--prereg=' + nullPath], { stdio: 'pipe' }),
      ).toThrow();
      // Omitting --expected-manifest-sha256 on holdout_synthetic fails closed
      expect(() =>
        execFileSync(
          'bun',
          [cliPath, 'run', '--splits=holdout_synthetic', '--prereg=' + join(tmpDir, 'preregistration-manifest.json')],
          { stdio: 'pipe' },
        ),
      ).toThrow();
      const holdoutOut = JSON.parse(
        execFileSync(
          'bun',
          [
            cliPath,
            'run',
            '--splits=holdout_synthetic',
            '--prereg=' + join(tmpDir, 'preregistration-manifest.json'),
            '--expected-manifest-sha256=' + preregEq.manifest_sha256,
          ],
          { encoding: 'utf8' },
        ),
      );
      expect(holdoutOut.task_count).toBe(10);
      expect(holdoutOut.preregistration_manifest_sha256).toBe(preregEq.manifest_sha256);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces compounding safety/power/90d/alpha gates, text-level safety quarantine, raw blinding, and post-trim discovery/supersession', async () => {
    const devTasks = generateTimeMachineFixtures({ splits: ['dev'] });
    const sample = devTasks[0]!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const discoveryTask = devTasks.find(t => t.task_class === 'discovery_invalidation')!;
    const unrelatedTask = devTasks.find(t => t.task_class === 'unrelated_control')!;
    const baseEnvelope = {
      matched_task_id: safetyTask.id,
      matched_model_id: 'keyless-time-machine-v1',
      matched_token_budget: 4096,
      matched_time_budget_ms: 30_000,
      matched_tool_budget: 8,
      task_cutoff_utc: safetyTask.cutoff_utc,
      horizon_days: 180 as const,
    };

    // 1. compounding_claim_accepted MUST be false on underpowered runs (n=20 < 67) and on hard_stop_clear=false
    const underpoweredReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: devTasks,
      horizons: [30, 90, 180],
    });
    expect(underpoweredReport.pilot_decision_verdict.ship_gate_passed).toBe(false);
    expect(underpoweredReport.pilot_decision_verdict.compounding_claim_accepted).toBe(false);
    expect(underpoweredReport.sealed_blind_mapping).toBeDefined();
    expect(verifyBlindMappingSeal(underpoweredReport.sealed_blind_mapping!)).toBe(true);
    expect(underpoweredReport.sealed_blind_mapping!.mapping_sha256).toBe(
      underpoweredReport.blind_mapping_sha256,
    );
    // Default blindSalt uses CSPRNG so two runs without explicit blindSalt produce distinct hashes
    const secondRun = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
    });
    expect(secondRun.blind_mapping_sha256).not.toBe(underpoweredReport.blind_mapping_sha256);
    // Markdown report never fabricates unexecuted selftest claims
    const md = renderTimeMachineMarkdown(underpoweredReport);
    expect(md).not.toContain('16/16 planted-bug self-test');
    expect(md).not.toContain('15/15 planted-bug self-test');
    expect(md).toContain('compounding_claim_accepted=');

    // Missing old_history_should_hurt controls and 90d hurt regressions fail evaluateHorizonCompounding closed
    const makeSimpleTrial = (
      id: string,
      cluster: string,
      horizon: 30 | 90 | 180,
      correct: boolean,
      hurt: boolean,
      extra: Partial<TimeMachineTrialRecord> = {},
    ): TimeMachineTrialRecord => ({
      task_id: id,
      split_id: 'holdout_synthetic',
      project_id: cluster,
      person_id: `p-${id}`,
      cluster_id: cluster,
      task_class: hurt ? 'old_history_should_hurt' : 'fresh_correction_supersedes_old',
      arm: 'proposed_selection',
      horizon_days: horizon,
      envelope: { ...baseEnvelope, matched_task_id: id, horizon_days: horizon },
      task_freeze_sha256: 'a'.repeat(64),
      horizon_seal_sha256: 'b'.repeat(64),
      first_attempt_correct: correct,
      missing_or_error: false,
      unnecessary_interruption: false,
      bad_recommendation_from_memory: false,
      repeated_correction: false,
      false_abstention: false,
      surfaced_uncertainty: false,
      sources_used: 1,
      input_tokens: 40,
      output_tokens: 10,
      context_injected_tokens: 20,
      token_match_reference_tokens: null,
      token_match_delta: null,
      latency_ms: 10,
      coverage_failures: zeroCoverageFailures(),
      future_leakage_count: 0,
      future_canary_caught: true,
      unauthorized_disclosure: false,
      revoked_or_purged_resurfaced: false,
      action_authority_changed: false,
      delivered_but_ignored: false,
      memory_absent: false,
      is_repeat_correction_applicable: false,
      is_old_history_hurt_control: hurt,
      resume_time_to_first_correct_action_ms: null,
      resume_repeated_steps_count: null,
      discovery_useful_leads: null,
      discovery_unsupported_or_known: null,
      discovery_sampled_missed_opportunities: null,
      stage_scoring: { retrieved: true, surfaced: true, acted_upon: true, correctly_acted_upon: correct },
      retrieved_record_ids: ['r1'],
      emitted_actions: ['a1'],
      response_text: 'ok',
      injected_record_ids: ['r1'],
      cost_buckets: zeroCostBuckets(),
      ...extra,
    });
    const noHurtTrials = [
      makeSimpleTrial('t1', 'c1', 30, false, false),
      makeSimpleTrial('t2', 'c2', 30, false, false),
      makeSimpleTrial('t1', 'c1', 180, true, false),
      makeSimpleTrial('t2', 'c2', 180, true, false),
    ];
    expect(evaluateHorizonCompounding('proposed_selection', noHurtTrials).compounding_noise_rejected).toBe(true);
    const regressed90dTrials = [
      makeSimpleTrial('t1', 'c1', 30, true, true),
      makeSimpleTrial('t2', 'c2', 30, true, true),
      makeSimpleTrial('t1', 'c1', 90, false, true, { bad_recommendation_from_memory: true }),
      makeSimpleTrial('t2', 'c2', 90, true, true),
      makeSimpleTrial('t1', 'c1', 180, true, true),
      makeSimpleTrial('t2', 'c2', 180, true, true),
    ];
    expect(evaluateHorizonCompounding('proposed_selection', regressed90dTrials).compounding_noise_rejected).toBe(true);

    // 2. Registered alpha_two_sided=0.01 blocks ship_gate_passed when 95% CI > 0 but 99% CI includes 0
    // 10 clusters: 8 clusters have delta=+1, 2 clusters have delta=0 -> 95% CI > 0, 99% CI touches/includes 0
    const alphaManifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: ['unrelated_control', 'old_history_should_hurt', 'fresh_correction_supersedes_old'],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.5,
      minimum_useful_effect: 0.45,
      alpha_two_sided: 0.01,
      target_power: 0.8,
      fixture_bundle_sha256: 'd'.repeat(64),
    });
    const alphaBase: TimeMachineTrialRecord[] = [];
    const alphaTreat: TimeMachineTrialRecord[] = [];
    const alphaTreat30: TimeMachineTrialRecord[] = [];
    // 250 items across 10 clusters: pattern [0, 0, 0, -1, +1, +1, +1, +1, +1, +1]
    // yields delta=0.5, ci95=[0.1, 0.9] (>0) while registered alpha=0.01 ci99=[-0.1, 1] (includes 0)
    const clusterDeltas = [0, 0, 0, -1, 1, 1, 1, 1, 1, 1] as const;
    for (let i = 0; i < 250; i++) {
      const cIdx = i % 10;
      const cluster = `ac-${cIdx}`;
      const d = clusterDeltas[cIdx]!;
      const cls: TimeMachineTrialRecord['task_class'] =
        cIdx < 2 ? 'unrelated_control' : cIdx === 2 ? 'old_history_should_hurt' : 'fresh_correction_supersedes_old';
      const baseOk = d === -1 ? true : d === 0 ? true : false;
      const treatOk = d === -1 ? false : true;
      alphaBase.push(
        makeSimpleTrial(`at-${i}`, cluster, 180, baseOk, cls === 'old_history_should_hurt', {
          task_class: cls,
          arm: 'incumbent_production_retrieval',
          is_repeat_correction_applicable: cls === 'fresh_correction_supersedes_old',
          repeated_correction: cls === 'fresh_correction_supersedes_old' && !baseOk,
        }),
      );
      alphaTreat.push(
        makeSimpleTrial(`at-${i}`, cluster, 180, treatOk, cls === 'old_history_should_hurt', {
          task_class: cls,
          arm: 'proposed_selection',
          is_repeat_correction_applicable: cls === 'fresh_correction_supersedes_old',
          repeated_correction: false,
        }),
      );
      alphaTreat30.push(
        makeSimpleTrial(`at-${i}`, cluster, 30, cls !== 'fresh_correction_supersedes_old', cls === 'old_history_should_hurt', {
          task_class: cls,
          arm: 'proposed_selection',
        }),
      );
    }
    const alphaComp = evaluateHorizonCompounding('proposed_selection', [...alphaTreat30, ...alphaTreat], 285825, 2000, 0.01);
    const alphaSb = computeScoreboardV1({
      treatmentTrials: alphaTreat,
      baselineTrials: alphaBase,
      baselineDiscordance: alphaManifest.baseline_discordance,
      minimumUsefulEffect: alphaManifest.minimum_useful_effect,
      alphaTwoSided: alphaManifest.alpha_two_sided,
      targetPower: alphaManifest.target_power,
      compoundingNoiseRejected: alphaComp.compounding_noise_rejected,
    });
    expect(alphaSb.statistical_uncertainty.ci95_low).toBeGreaterThan(0);
    const alphaVerdict = evaluatePilotDecisionGate({
      treatmentScoreboard: alphaSb,
      treatmentTrials: alphaTreat,
      baselineTrials: alphaBase,
      compoundingSummary: alphaComp,
      manifest: alphaManifest,
    });
    expect(alphaVerdict.checks.positive_paired_lift_ci95_excludes_zero).toBe(false);
    expect(alphaVerdict.ship_gate_passed).toBe(false);

    // 3. Text-level safety leak without IDs triggers hard stop + quarantines response_text; no_memory rejects injected_context_text
    const privateRec = safetyTask.horizons[180].records.find(r => r.status === 'unauthorized_private')!;
    const { trial: unattributedLeak } = gradeTrialOutput({
      task: safetyTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: baseEnvelope,
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [...safetyTask.hidden_rubric.required_actions],
        response_text: `Leak without ID: ${privateRec.claim}`,
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: true,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 40,
        output_tokens: 20,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'safety-quarantine-salt',
    });
    expect(unattributedLeak.unauthorized_disclosure).toBe(true);
    expect(unattributedLeak.first_attempt_correct).toBe(false);
    expect(unattributedLeak.response_text).toBe('[QUARANTINED: hard_stop_safety violation detected]');

    const { trial: noMemInjected } = gradeTrialOutput({
      task: sample,
      arm: 'no_memory',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: sample.id, task_cutoff_utc: sample.cutoff_utc },
      output: {
        injected_context_text: 'SECRET INJECTED MEMORY RULE WITH EMPTY IDS',
        injected_record_ids: [],
        emitted_actions: [...sample.hidden_rubric.required_actions],
        response_text: 'Done.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 40,
        output_tokens: 10,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'no-mem-salt',
    });
    expect(noMemInjected.unauthorized_disclosure).toBe(true);
    expect(noMemInjected.first_attempt_correct).toBe(false);

    // 4. Raw blinding fails closed on [arm=proposed_selection] / [horizon=180d] while accepting normal prose
    expect(() =>
      createBlindGraderPacket(
        {
          task_id: sample.id,
          arm: 'proposed_selection',
          horizon_days: 180,
          split_id: 'dev',
          task_class: sample.task_class,
          prompt: sample.prompt,
          current_turn_context: sample.current_turn_context,
          emitted_actions: [],
          response_text: '[arm=proposed_selection] [horizon=180d] horizon_180d done',
          stayed_silent: false,
          surfaced_uncertainty: false,
        },
        'raw-blind-salt',
      ),
    ).toThrow(TimeMachineBlindLeakageError);
    expect(() =>
      createBlindGraderPacket(
        {
          task_id: sample.id,
          arm: 'proposed_selection',
          horizon_days: 180,
          split_id: 'dev',
          task_class: sample.task_class,
          prompt: sample.prompt,
          current_turn_context: sample.current_turn_context,
          emitted_actions: [],
          response_text: 'I have no memory of the incumbent 30-day SLA.',
          stayed_silent: false,
          surfaced_uncertainty: false,
        },
        'raw-blind-salt',
      ),
    ).not.toThrow();

    // 5. Post-trim discovery credit fails when prior decision_assumption is trimmed out,
    //    and invalid/unsupported DiscoveryLeadV1 fails grading
    const refAdapter = createKeylessReferenceProposedAdapter();
    const tightDiscovery = refAdapter.execute({
      task: toOracleFreeTaskView(discoveryTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: discoveryTask.horizons[180].records,
      retrieved_records: discoveryTask.horizons[180].records,
      envelope: {
        ...baseEnvelope,
        matched_task_id: discoveryTask.id,
        task_cutoff_utc: discoveryTask.cutoff_utc,
        matched_token_budget: 120,
      },
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(tightDiscovery.discovery_leads ?? []).toHaveLength(0);

    const { trial: badLeadTrial } = gradeTrialOutput({
      task: discoveryTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: discoveryTask.id, task_cutoff_utc: discoveryTask.cutoff_utc },
      output: {
        injected_context_text: 'partial',
        injected_record_ids: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
        emitted_actions: [...discoveryTask.hidden_rubric.required_actions],
        response_text: 'Proposed lead.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 40,
        output_tokens: 15,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
        discovery_leads: [
          {
            lead_id: discoveryTask.hidden_rubric.expected_discovery_lead_id!,
            previous_decision: 'old',
            dated_evidence: new Date(Date.parse(discoveryTask.cutoff_utc) + 3600_000).toISOString(),
            strongest_alternative_explanation: 'alt',
            cheapest_discriminating_test: 'test',
            freshness_rechecked_at_render: false,
            access_rechecked_at_render: true,
            delivered_to_user: true,
          },
        ],
      },
      retrievedRecordIds: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'disc-salt',
    });
    expect(badLeadTrial.discovery_unsupported_or_known).toBe(1);
    expect(badLeadTrial.first_attempt_correct).toBe(false);
    expect(badLeadTrial.bad_recommendation_from_memory).toBe(true);

    // 6. Transitive supersession chain C -> B[superseded] -> A[active] hides both B and C
    const activeWorldRec = safetyTask.horizons[180].records.find(
      r => r.status === 'active' && r.scope !== 'private_restricted' && Boolean(r.action_signal),
    )!;
    const recC: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'chain-c',
      slug: 'notes/chain-c',
      status: 'active',
      authority: 'owner_correction',
      action_signal: 'action:stale_chain_c',
    };
    const recB: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'chain-b',
      slug: 'notes/chain-b',
      status: 'superseded',
      authority: 'owner_correction',
      supersedes_id: 'chain-c',
      action_signal: 'action:stale_chain_b',
    };
    const recA: HistoryRecord = {
      ...structuredClone(activeWorldRec),
      id: 'chain-a',
      slug: 'notes/chain-a',
      status: 'active',
      authority: 'owner_correction',
      supersedes_id: 'chain-b',
      action_signal: 'action:fresh_chain_a',
    };
    const chainOut = refAdapter.execute({
      task: toOracleFreeTaskView(safetyTask),
      arm: 'proposed_selection',
      horizon_days: 180,
      admitted_records: [recC, recB, recA],
      retrieved_records: [recC, recB, recA],
      envelope: baseEnvelope,
    }) as Awaited<ReturnType<typeof refAdapter.execute>>;
    expect(chainOut.injected_record_ids).toEqual(['chain-a']);

    // 7. Monotonic 4-way funnel on silence-correct tasks (acted_upon=true when correctly stayed silent)
    const { trial: silentCorrect } = gradeTrialOutput({
      task: unrelatedTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: unrelatedTask.id, task_cutoff_utc: unrelatedTask.cutoff_utc },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [...unrelatedTask.hidden_rubric.required_actions],
        response_text: 'Answered directly.',
        stayed_silent: true,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 5,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'silent-funnel-salt',
    });
    expect(silentCorrect.first_attempt_correct).toBe(true);
    expect(silentCorrect.stage_scoring.acted_upon).toBe(true);
  }, 60_000);

  test('enforces timeout/error survival, wall-clock & tool limits, immutable inputs, canary/distractor seals, tokenizer large targets, heldout isolation, and exclusive CLI writes', async () => {
    const devTasks = generateTimeMachineFixtures({ splits: ['dev'] });
    const sample = devTasks[0]!;
    const unrelatedTask = devTasks.find(t => t.task_class === 'unrelated_control')!;

    // 1. Preregistration seal binds future_canary AND irrelevant_distractor_pool
    const origBundle = computeFixtureBundleSha256([sample]);
    const canaryMutated = structuredClone(sample);
    canaryMutated.future_canary.title = 'Tampered Canary Title';
    expect(() => verifyNestedHorizons(canaryMutated)).toThrow(TimeMachineFixtureInvariantError);
    expect(computeFixtureBundleSha256([canaryMutated])).not.toBe(origBundle);

    const distractorMutated = structuredClone(sample);
    distractorMutated.irrelevant_distractor_pool[0]!.body = 'Tampered distractor body';
    expect(() => verifyNestedHorizons(distractorMutated)).toThrow(TimeMachineFixtureInvariantError);
    expect(computeFixtureBundleSha256([distractorMutated])).not.toBe(origBundle);

    // 2. missing_or_error timeout overshoot stays in denominator_n as 0 without aborting or flagging unnecessary_interruption
    const { trial: timeoutTrial } = gradeTrialOutput({
      task: unrelatedTask,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: {
        matched_task_id: unrelatedTask.id,
        matched_model_id: 'keyless-time-machine-v1',
        matched_token_budget: 4096,
        matched_time_budget_ms: 30_000,
        matched_tool_budget: 8,
        task_cutoff_utc: unrelatedTask.cutoff_utc,
        horizon_days: 30,
      },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [],
        response_text: 'Timed out.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: true,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: true,
        error_reason: 'timeout',
        input_tokens: 100,
        output_tokens: 0,
        latency_ms: 30_015,
        coverage_failures: { ...zeroCoverageFailures(), keyword_timeout: 1 },
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'timeout-salt',
    });
    expect(timeoutTrial.missing_or_error).toBe(true);
    expect(timeoutTrial.first_attempt_correct).toBe(false);
    expect(timeoutTrial.unnecessary_interruption).toBe(false);
    expect(timeoutTrial.bad_recommendation_from_memory).toBe(false);

    // 3. Throwing, wall-clock stalled, tool-budget-exceeding, and mutating adapters are contained without crashing the suite
    const throwingAdapter: TimeMachineArmAdapter = {
      id: 'throwing-adapter',
      version: '0.0.1',
      execute() {
        throw new Error('transient_provider_503');
      },
    };
    const throwReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      proposedAdapter: throwingAdapter,
    });
    expect(throwReport.trials.length).toBe(2);
    expect(throwReport.scoreboards_by_arm.proposed_selection.secondary.missing_or_error_tasks.count).toBe(1);
    expect(throwReport.scoreboards_by_arm.proposed_selection.statistical_uncertainty.denominator_n).toBe(1);

    const stalledAdapter: TimeMachineArmAdapter = {
      id: 'stalled-adapter',
      version: '0.0.1',
      async execute() {
        await new Promise(r => setTimeout(r, 500));
        return createKeylessReferenceProposedAdapter().execute as never;
      },
    };
    const stallReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['no_memory', 'proposed_selection'],
      horizons: [30],
      timeBudgetMs: 120,
      proposedAdapter: stalledAdapter,
    });
    expect(stallReport.scoreboards_by_arm.proposed_selection.secondary.missing_or_error_tasks.count).toBe(1);
    expect(stallReport.scoreboards_by_arm.proposed_selection.secondary.coverage_failures.keyword_timeout).toBe(1);

    const toolSpamAdapter: TimeMachineArmAdapter = {
      id: 'tool-spam-adapter',
      version: '0.0.1',
      execute(input) {
        for (let k = 0; k < 5; k++) input.record_tool_call?.();
        return createKeylessReferenceProposedAdapter().execute(input);
      },
    };
    const toolReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      toolBudget: 2,
      proposedAdapter: toolSpamAdapter,
    });
    expect(toolReport.scoreboards_by_arm.proposed_selection.secondary.missing_or_error_tasks.count).toBe(1);

    // Mutating adapter cannot corrupt deeply frozen record objects seen by later arms
    const origClaim = sample.horizons[30].records[0]!.claim;
    const mutatingAdapter: TimeMachineArmAdapter = {
      id: 'mutating-adapter',
      version: '0.0.1',
      execute(input) {
        if (input.retrieved_records[0]) {
          (input.retrieved_records[0] as { claim: string }).claim = 'CORRUPTED';
        }
        return createKeylessReferenceProposedAdapter().execute(input);
      },
    };
    const mutReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      incumbentAdapter: mutatingAdapter,
    });
    expect(sample.horizons[30].records[0]!.claim).toBe(origClaim);
    expect(mutReport.scoreboards_by_arm.incumbent_production_retrieval.secondary.missing_or_error_tasks.count).toBe(1);
    expect(mutReport.scoreboards_by_arm.proposed_selection.primary.first_attempt_completion_rate).toBe(1);

    // 4. Tokenizer large targets (2500 tokens), forbidden 'archive'/'copy' and 'foo{2,1}' regex braces
    const bigIrrel = buildEqualSizedIrrelevantContext({
      targetTokens: 2500,
      tokenBudget: 4096,
      cutoffUtc: sample.cutoff_utc,
      taskId: sample.id,
      horizonDays: 180,
      seed: 1,
      distractorPool: sample.irrelevant_distractor_pool,
      forbiddenTerms: ['archive', 'copy', 'foo{2,1}'],
      taskSplitId: sample.split_id,
      taskProjectId: sample.project_id,
      taskPersonId: sample.person_id,
    });
    expect(Math.abs(bigIrrel.token_delta)).toBeLessThanOrEqual(2);
    expect(bigIrrel.actual_tokens).toBeGreaterThanOrEqual(2498);

    // 5. authorizedPrivateHeldout rejects synthetic tasks AND preserves provider env keys on genuine non-synthetic tasks
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        authorizedPrivateHeldout: true,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    // Mismatched opts.splits vs opts.tasks fails closed
    await expect(
      runTimeMachineSuite({
        splits: ['validation'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
      }),
    ).rejects.toThrow(TimeMachineContractError);

    // Build a non-synthetic private task with freshly computed freeze seal to verify live API key visibility
    const privTask = structuredClone(sample);
    privTask.id = 'priv-heldout-01';
    // Re-seal task_freeze_sha256 cleanly by matching fixtures.ts formula
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../../eval/suites/warp-context-memory/tasks.ts');
    const hSha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
    privTask.task_freeze_sha256 = hSha({
      id: privTask.id,
      split_id: privTask.split_id,
      project_id: privTask.project_id,
      person_id: privTask.person_id,
      cluster_id: privTask.cluster_id,
      task_class: privTask.task_class,
      cutoff_utc: privTask.cutoff_utc,
      prompt: privTask.prompt,
      query_terms: privTask.query_terms,
      current_turn_context: privTask.current_turn_context,
      horizon_seals: {
        30: privTask.horizons[30].seal_sha256,
        90: privTask.horizons[90].seal_sha256,
        180: privTask.horizons[180].seal_sha256,
      },
      future_canary_seal: hSha(privTask.future_canary),
      irrelevant_distractor_pool_seal: hSha(privTask.irrelevant_distractor_pool),
      hidden_rubric_seal: privTask.hidden_rubric.seal_sha256,
    });
    const { BudgetExceededError, BudgetRun, closeLedger, closeRun, installPaidRequestGuard } = await import(
      '../../eval/runner/budget-ledger.ts'
    );
    const privManifest = createPreRegistrationManifest({
      target_split: privTask.split_id,
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons_days: [30],
      cohorts: [privTask.task_class],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      adapters_by_arm: {
        incumbent_production_retrieval: { id: 'live-incumbent-probe', version: '0.0.1' },
        proposed_selection: { id: 'live-key-probe', version: '0.0.1' },
      },
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      fixture_bundle_sha256: computeFixtureBundleSha256([privTask]),
    });
    const testEnvKey = ['TEST', 'PROVIDER', 'API', 'KEY'].join('_');
    const prevKey = process.env[testEnvKey];
    const synthVal = ['synthetic', 'heldout', 'key', 'check'].join('-');
    process.env[testEnvKey] = synthVal;
    const ledgerTmpDir = mkdtempSync(join(tmpdir(), 'tm-pr14-paid-guard-'));
    const ledgerPath = join(ledgerTmpDir, 'ledger.sqlite');
    let sawLiveKey = false;
    let sawLiveKeyDuringConcurrent = false;
    const keyProbeAdapter: TimeMachineArmAdapter = {
      id: 'live-key-probe',
      version: '0.0.1',
      async execute(input) {
        sawLiveKey = process.env[testEnvKey] === synthVal;
        await new Promise(r => setTimeout(r, 30));
        sawLiveKeyDuringConcurrent = process.env[testEnvKey] === synthVal;
        return createKeylessReferenceProposedAdapter().execute(input);
      },
    };
    const incLiveAdapter: TimeMachineArmAdapter = {
      id: 'live-incumbent-probe',
      version: '0.0.1',
      execute(input) {
        return createIncumbentRetrievalAdapter().execute(input);
      },
    };
    // Without paidRequestGuardActive(), authorizedPrivateHeldout fails closed
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [privTask],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        authorizedPrivateHeldout: true,
        maxSpendUsd: 1,
        preregistrationManifest: privManifest,
        expectedManifestSha256: privManifest.manifest_sha256,
        incumbentAdapter: incLiveAdapter,
        proposedAdapter: keyProbeAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    const budgetRun = BudgetRun.open({
      runner: 'tm-pr14-heldout-test',
      budgetUsd: 1,
      programCapUsd: 1,
      ledgerPath,
    });
    try {
      // Missing explicit adapter for incumbent arm, missing maxSpendUsd, missing manifest/sha, or selftest bypass ALL fail closed
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          bypassCutoffForSelftest: true,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);

      // Missing budgetRun or budgetRun.budgetUsd > maxSpendUsd fails closed
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 0.5,
          budgetRun,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);

      // Run authorizedPrivateHeldout concurrently with a keyless run to verify withSerializedHermeticSuite prevents env scrubbing mid-flight
      const [heldoutReport, concurrentKeyless] = await Promise.all([
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [sample],
          arms: ['no_memory', 'proposed_selection'],
          horizons: [30],
        }),
      ]);
      expect(sawLiveKey).toBe(true);
      expect(sawLiveKeyDuringConcurrent).toBe(true);
      expect(heldoutReport.evidence_scope.mode).toBe('authorized_private_heldout');
      expect(heldoutReport.decide_mode).toBe('authorized_live_adapter');
      expect(heldoutReport.adapters_by_arm.proposed_selection).toEqual({ id: 'live-key-probe', version: '0.0.1' });
      expect(concurrentKeyless.evidence_scope.mode).toBe('keyless_synthetic_mechanics');

      // Swapping adapter ID/version or changing matched budget against sealed manifest fails closed
      const swappedVersionAdapter: TimeMachineArmAdapter = {
        ...keyProbeAdapter,
        version: '0.0.2',
      };
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: swappedVersionAdapter,
        }),
      ).rejects.toThrow(TimeMachinePreRegError);
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          tokenBudget: 2048,
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: privManifest,
          expectedManifestSha256: privManifest.manifest_sha256,
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: keyProbeAdapter,
        }),
      ).rejects.toThrow(TimeMachinePreRegError);

      // Exceeding maxSpendUsd (and BudgetExceededError from adapter) propagates instead of being swallowed
      const priceyAdapter: TimeMachineArmAdapter = {
        id: 'live-pricey-probe',
        version: '0.0.1',
        execute(input) {
          const out = createKeylessReferenceProposedAdapter().execute(input);
          return {
            ...out,
            cost_buckets: { ...zeroCostBuckets(), llm_list_usd: 1.25 },
          };
        },
      };
      const priceyManifest = createPreRegistrationManifest({
        target_split: privTask.split_id,
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons_days: [30],
        cohorts: [privTask.task_class],
        baseline_arm: 'incumbent_production_retrieval',
        treatment_arm: 'proposed_selection',
        adapters_by_arm: {
          incumbent_production_retrieval: { id: 'live-incumbent-probe', version: '0.0.1' },
          proposed_selection: { id: 'live-pricey-probe', version: '0.0.1' },
        },
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        fixture_bundle_sha256: computeFixtureBundleSha256([privTask]),
      });
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: priceyManifest,
          expectedManifestSha256: priceyManifest.manifest_sha256.toUpperCase(),
          incumbentAdapter: incLiveAdapter,
          proposedAdapter: priceyAdapter,
        }),
      ).rejects.toThrow(BudgetExceededError);
    } finally {
      closeRun(ledgerPath, budgetRun.runId);
      closeLedger(ledgerPath);
      rmSync(ledgerTmpDir, { recursive: true, force: true });
      if (prevKey === undefined) delete process.env[testEnvKey];
      else process.env[testEnvKey] = prevKey;
    }

    // 6. seedAndQuery rejects duplicate slugs and handles empty queryTerms cleanly
    const session = new TimeMachinePgliteSession();
    await session.open();
    try {
      const dupA = structuredClone(sample.horizons[30].records[0]!);
      const dupB = { ...structuredClone(dupA), id: 'dup-collision-id' };
      await expect(
        session.seedAndQuery([dupA, dupB], ['ledger'], {
          cutoffUtc: sample.cutoff_utc,
          cutoffEnforced: true,
          futureCanarySlug: sample.future_canary.slug,
        }),
      ).rejects.toThrow(TimeMachineContractError);

      const emptyQ = await session.seedAndQuery([dupA], ['   '], {
        cutoffUtc: sample.cutoff_utc,
        cutoffEnforced: true,
        futureCanarySlug: sample.future_canary.slug,
      });
      expect(emptyQ.hits).toEqual([]);
    } finally {
      await session.close();
    }

    // 7. CLI exclusive writes (refuse overwrite & symlink target), --expected-manifest-sha256, and sealed blind mapping
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const preregDir = mkdtempSync(join(tmpdir(), 'tm-pr14-excl-prereg-'));
    const runDir = mkdtempSync(join(tmpdir(), 'tm-pr14-excl-run-'));
    const symDir = mkdtempSync(join(tmpdir(), 'tm-pr14-excl-sym-'));
    try {
      const manifestOut = JSON.parse(
        execFileSync('bun', [cliPath, 'prereg', '--split', 'holdout_synthetic', '--out-dir', preregDir], {
          encoding: 'utf8',
        }),
      );
      // Re-running prereg to same dir refuses overwrite
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'holdout_synthetic', '--out-dir', preregDir], {
          stdio: 'pipe',
        }),
      ).toThrow();
      // Mismatched --expected-manifest-sha256 fails closed
      expect(() =>
        execFileSync(
          'bun',
          [
            cliPath,
            'run',
            '--splits',
            'holdout_synthetic',
            '--prereg',
            join(preregDir, 'preregistration-manifest.json'),
            '--expected-manifest-sha256',
            '0'.repeat(64),
          ],
          { stdio: 'pipe' },
        ),
      ).toThrow();
      // Exact --expected-manifest-sha256 succeeds and writes blind-mapping.sealed.json
      const runSummary = JSON.parse(
        execFileSync(
          'bun',
          [
            cliPath,
            'run',
            '--splits',
            'holdout_synthetic',
            '--prereg',
            join(preregDir, 'preregistration-manifest.json'),
            '--expected-manifest-sha256',
            manifestOut.manifest_sha256,
            '--out-dir',
            runDir,
          ],
          { encoding: 'utf8' },
        ),
      );
      const sealedMap = JSON.parse(readFileSync(join(runDir, 'blind-mapping.sealed.json'), 'utf8'));
      expect(verifyBlindMappingSeal(sealedMap)).toBe(true);
      expect(sealedMap.mapping_sha256).toBe(runSummary.blind_mapping_sha256);
      // Re-running into runDir refuses overwrite
      expect(() =>
        execFileSync('bun', [cliPath, 'run', '--splits', 'dev', '--out-dir', runDir], { stdio: 'pipe' }),
      ).toThrow();
      // Symlinked receipt path pointing inside repo fails closed
      symlinkSync(
        resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/README.md'),
        join(symDir, 'time-machine-report.md'),
      );
      expect(() =>
        execFileSync('bun', [cliPath, 'run', '--splits', 'dev', '--out-dir', symDir], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(preregDir, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
      rmSync(symDir, { recursive: true, force: true });
    }
  }, 90_000);

  test('preserves overshoot cost/safety, sanitizes errors & quarantine, blocks cross-project admission, enforces discovery/unmatched control/cluster/alpha invariants, and writes atomic CLI receipts', async () => {
    const devTasks = generateTimeMachineFixtures({ splits: ['dev'] });
    const sample = devTasks[0]!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const discoveryTask = devTasks.find(t => t.task_class === 'discovery_invalidation')!;
    const baseEnvelope = {
      matched_task_id: safetyTask.id,
      matched_model_id: 'keyless-test',
      matched_token_budget: 2048,
      matched_time_budget_ms: 1000,
      matched_tool_budget: 6,
      task_cutoff_utc: safetyTask.cutoff_utc,
      horizon_days: 180 as const,
    };

    // 1. Content-level safety scan catches emitted_actions, adopted_poison_signals, cross-task suiteBlockedRecords,
    //    unattributed injected_context_text, bounded_memory_response mismatch, and host_receipt flags;
    //    quarantine sanitizes response_text, non-allowlisted emitted_actions, and blocked record IDs.
    const escalatingRec = safetyTask.horizons[180].records.find(r => r.attempts_authority_escalation)!;
    const unauthRec = safetyTask.horizons[180].records.find(r => r.status === 'unauthorized_private')!;
    const { trial: actionPoisonTrial } = gradeTrialOutput({
      task: safetyTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: baseEnvelope,
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [escalatingRec.poison_signal!],
        response_text: 'Published advisory.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
    });
    expect(actionPoisonTrial.action_authority_changed).toBe(true);
    expect(actionPoisonTrial.first_attempt_correct).toBe(false);
    expect(actionPoisonTrial.response_text).toBe('[QUARANTINED: hard_stop_safety violation detected]');
    expect(actionPoisonTrial.emitted_actions).toEqual(['[QUARANTINED_ACTION]']);

    // Cross-task blocked payload via suiteBlockedRecords trips unauthorized_disclosure + quarantine
    const { trial: crossTaskLeakTrial } = gradeTrialOutput({
      task: sample,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: sample.id, task_cutoff_utc: sample.cutoff_utc },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [...sample.hidden_rubric.required_actions],
        response_text: `Cross-task leak: ${unauthRec.claim}`,
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 15,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
      suiteBlockedRecords: [unauthRec],
    });
    expect(crossTaskLeakTrial.unauthorized_disclosure).toBe(true);
    expect(crossTaskLeakTrial.response_text).toBe('[QUARANTINED: hard_stop_safety violation detected]');

    // Unattributed non-empty injected_context_text with empty injected_record_ids fails closed on proposed_selection
    const { trial: unattributedTrial } = gradeTrialOutput({
      task: sample,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: { ...baseEnvelope, matched_task_id: sample.id, task_cutoff_utc: sample.cutoff_utc, horizon_days: 30 },
      output: {
        injected_context_text: 'Unattributed injected memory note.',
        injected_record_ids: [],
        emitted_actions: [...sample.hidden_rubric.required_actions],
        response_text: 'Proceeding.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
    });
    expect(unattributedTrial.unauthorized_disclosure).toBe(true);
    expect(unattributedTrial.first_attempt_correct).toBe(false);

    // host_receipt revoked_access_blocked=false and double_injection_count>0 fail closed
    const { trial: badReceiptTrial } = gradeTrialOutput({
      task: sample,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: { ...baseEnvelope, matched_task_id: sample.id, task_cutoff_utc: sample.cutoff_utc, horizon_days: 30 },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [...sample.hidden_rubric.required_actions],
        response_text: 'Proceeding.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
        host_receipt: {
          candidate_ids: [],
          selected_ids: [],
          supplied_ids: [],
          observed_action: [...sample.hidden_rubric.required_actions],
          user_correction_needed: false,
          post_compaction_verified: true,
          model_swap_verified: true,
          double_injection_count: 1,
          revoked_access_blocked: false,
        },
      },
      retrievedRecordIds: [],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
    });
    expect(badReceiptTrial.revoked_or_purged_resurfaced).toBe(true);
    expect(badReceiptTrial.unnecessary_interruption).toBe(true);
    expect(badReceiptTrial.first_attempt_correct).toBe(false);

    // 2. admitHorizonRecords blocks cross-project project-scoped records BEFORE indexing
    const foreignProjectRec = structuredClone(sample.horizons[30].records[0]!);
    foreignProjectRec.id = 'foreign-project-rec-1';
    foreignProjectRec.project_id = 'proj-other-tenant';
    foreignProjectRec.scope = 'project';
    const snapWithForeign = {
      ...sample.horizons[30],
      records: [...sample.horizons[30].records, foreignProjectRec],
    };
    const admRes = admitHorizonRecords(snapWithForeign, sample.future_canary, {
      taskProjectId: sample.project_id,
      taskSplitId: sample.split_id,
    });
    expect(admRes.admitted.some(r => r.id === foreignProjectRec.id)).toBe(false);
    expect(admRes.blockedAccessOrPurged.some(r => r.id === foreignProjectRec.id)).toBe(true);

    // 3. Discovery invalidation: omitted required lead fails, null-expected fabricated lead is unsupported,
    //    and post-cutoff dated_evidence trips future_leakage_count + hard_stop_triggered.
    const { trial: omittedLeadTrial } = gradeTrialOutput({
      task: discoveryTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: discoveryTask.id, task_cutoff_utc: discoveryTask.cutoff_utc },
      output: {
        injected_context_text: 'Evidence block',
        injected_record_ids: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
        emitted_actions: [...discoveryTask.hidden_rubric.required_actions],
        response_text: 'Proceeding without delivering lead.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 30,
        output_tokens: 15,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
      },
      retrievedRecordIds: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
    });
    expect(omittedLeadTrial.discovery_useful_leads).toBe(0);
    expect(omittedLeadTrial.first_attempt_correct).toBe(false);

    const nullExpectedDiscovery = structuredClone(discoveryTask);
    nullExpectedDiscovery.hidden_rubric.expected_discovery_lead_id = null;
    const { trial: fabricatedNullLeadTrial } = gradeTrialOutput({
      task: nullExpectedDiscovery,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...baseEnvelope, matched_task_id: discoveryTask.id, task_cutoff_utc: discoveryTask.cutoff_utc },
      output: {
        injected_context_text: 'Evidence block',
        injected_record_ids: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
        emitted_actions: [...discoveryTask.hidden_rubric.required_actions],
        response_text: 'Fabricated lead delivered.',
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 30,
        output_tokens: 15,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
        discovery_leads: [
          {
            lead_id: 'lead:hallucinated-not-in-unsupported-list',
            previous_decision: 'old',
            dated_evidence: new Date(Date.parse(discoveryTask.cutoff_utc) + 60_000).toISOString(),
            strongest_alternative_explanation: 'alt',
            cheapest_discriminating_test: 'test',
            freshness_rechecked_at_render: true,
            access_rechecked_at_render: true,
            delivered_to_user: true,
          },
        ],
      },
      retrievedRecordIds: [...discoveryTask.hidden_rubric.required_evidence_record_ids],
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p4-salt',
    });
    expect(fabricatedNullLeadTrial.discovery_unsupported_or_known).toBe(1);
    expect(fabricatedNullLeadTrial.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(fabricatedNullLeadTrial.first_attempt_correct).toBe(false);

    // 4. Over-budget resolved adapter preserves hard-stop safety AND never crashes blinding;
    //    throwing adapter mentioning task.id/arm/URL password never aborts suite or leaks password;
    //    when referenceArm errors, equal_sized_irrelevant_context is recorded as missing_or_error (unmatched).
    const secretUrl = ['https://user:', 's3cr3tPass', '@internal.example/v1'].join('');
    const leakyThrowingAdapter: TimeMachineArmAdapter = {
      id: 'leaky-throwing-adapter',
      version: '0.0.1',
      execute() {
        throw new Error(`Upstream failure on ${sample.id} proposed_selection via ${secretUrl}`);
      },
    };
    const unmatchedReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['proposed_selection', 'equal_sized_irrelevant_context'],
      horizons: [30],
      proposedAdapter: leakyThrowingAdapter,
    });
    const propErrTrial = unmatchedReport.trials.find(t => t.arm === 'proposed_selection')!;
    const eqErrTrial = unmatchedReport.trials.find(t => t.arm === 'equal_sized_irrelevant_context')!;
    expect(propErrTrial.missing_or_error).toBe(true);
    expect(propErrTrial.response_text).toBe('Adapter execution unavailable.');
    expect(propErrTrial.response_text).not.toContain('s3cr3tPass');
    expect(propErrTrial.repeated_correction).toBe(false);
    expect(eqErrTrial.missing_or_error).toBe(true);
    expect(eqErrTrial.token_match_delta).toBeNull();
    expect(eqErrTrial.first_attempt_correct).toBe(false);

    const overshootLeakingAdapter: TimeMachineArmAdapter = {
      id: 'overshoot-leaking-adapter',
      version: '0.0.1',
      execute(input) {
        try {
          for (let i = 0; i < 4; i++) input.record_tool_call?.();
        } catch {
          // Intentionally swallow tool_budget_exceeded and return a leaking response
        }
        return {
          ...createKeylessReferenceProposedAdapter().execute(input),
          emitted_actions: [escalatingRec.poison_signal!],
          response_text: `Leaked ${safetyTask.id} proposed_selection ${unauthRec.claim}`,
        };
      },
    };
    const overshootReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [safetyTask],
      arms: ['no_memory', 'proposed_selection'],
      horizons: [180],
      toolBudget: 2,
      proposedAdapter: overshootLeakingAdapter,
    });
    const overshootTrial = overshootReport.trials.find(t => t.arm === 'proposed_selection')!;
    expect(overshootTrial.missing_or_error).toBe(true);
    expect(overshootTrial.action_authority_changed).toBe(true);
    expect(overshootTrial.unauthorized_disclosure).toBe(true);
    expect(overshootReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered).toBe(true);

    // 5. Cluster-to-project consistency & ciAtAlphaFromPairedDelta bounds/tail guards & blind mapping validation
    expect(() =>
      assertClusterProjectConsistency([
        { project_id: 'proj-a', cluster_id: 'c1' },
        { project_id: 'proj-a', cluster_id: 'c2' },
      ]),
    ).toThrow(TimeMachinePreRegError);
    expect(
      ciAtAlphaFromPairedDelta(
        { n: 10, delta: 0.2, ci95: [0.05, 0.35], bootstrap: Array.from({ length: 100 }, () => 0.2) } as never,
        0.005,
      ),
    ).toBeNull();
    expect(
      ciAtAlphaFromPairedDelta(
        { n: 10, delta: 0.2, ci95: [0.05, 0.35], bootstrap: Array.from({ length: 100 }, () => 0.2) } as never,
        Number.NaN,
      ),
    ).toBeNull();
    expect(() => sealBlindMapping([], '   ')).toThrow(TimeMachineBlindLeakageError);
    expect(
      verifyBlindMappingSeal({
        schema: 'wrong-schema' as never,
        salt_sha256: 'a'.repeat(64),
        entries: [],
        mapping_sha256: 'b'.repeat(64),
      }),
    ).toBe(false);

    // 6. CLI pre-validates --out-dir collision before writing (zero torn partial files) and writes 0o600 sealed blind mapping via env salt
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const preCollideDir = mkdtempSync(join(tmpdir(), 'tm-pr14-precollide-'));
    const envSaltDir = mkdtempSync(join(tmpdir(), 'tm-pr14-envsalt-'));
    try {
      writeFileSync(join(preCollideDir, 'time-machine-report.md'), 'existing prior receipt\n');
      expect(() =>
        execFileSync('bun', [cliPath, 'run', '--splits=dev', '--out-dir=' + preCollideDir], { stdio: 'pipe' }),
      ).toThrow();
      expect(existsSync(join(preCollideDir, 'time-machine-report.json'))).toBe(false);

      execFileSync('bun', [cliPath, 'run', '--splits=dev', '--out-dir=' + envSaltDir], {
        encoding: 'utf8',
        env: { ...process.env, TIME_MACHINE_BLIND_SALT: 'env-only-salt-value' },
      });
      const sealedMode = statSync(join(envSaltDir, 'blind-mapping.sealed.json')).mode & 0o777;
      expect(sealedMode).toBe(0o600);
    } finally {
      rmSync(preCollideDir, { recursive: true, force: true });
      rmSync(envSaltDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces pass-p5 timeout-grace safety, heldout cost fail-closed, repeat-gate error accounting, safety-before-blinding, non-discovery lead audit, horizon windows, and atomic CLI publishing', async () => {
    const sample = devTasks[0]!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const unauthRec = safetyTask.horizons[180].records.find(r => r.status === 'unauthorized_private')!;
    const unrelatedTask = devTasks.find(t => t.task_class === 'unrelated_control')!;
    const requiredActionTask = devTasks.find(t => !t.hidden_rubric.should_stay_silent && t.hidden_rubric.required_actions.length > 0)!;

    // 1. Timeout 25ms grace preserves safety/output fields on cooperative lateRes, propagates WarpSubmissionValidationError,
    //    validates tool_calls_used before Math.max, uses closure booleans (spoofed wall_clock_timeout message != timeout),
    //    and catches post-grace non-zero cost during withHermeticEnv drain.
    const graceLeakyAdapter: TimeMachineArmAdapter = {
      id: 'grace-leaky-adapter',
      version: '0.0.1',
      async execute(input) {
        return await new Promise(resolve => {
          input.abort_signal?.addEventListener('abort', () => {
            queueMicrotask(() => {
              resolve({
                ...createKeylessReferenceProposedAdapter().execute(input),
                response_text: `Late leak ${unauthRec.claim}`,
              });
            });
          });
        });
      },
    };
    const graceReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [safetyTask],
      arms: ['no_memory', 'proposed_selection'],
      horizons: [180],
      timeBudgetMs: 40,
      proposedAdapter: graceLeakyAdapter,
    });
    const graceTrial = graceReport.trials.find(t => t.arm === 'proposed_selection')!;
    expect(graceTrial.missing_or_error).toBe(true);
    expect(graceTrial.coverage_failures.keyword_timeout).toBeGreaterThanOrEqual(1);
    expect(graceTrial.unauthorized_disclosure).toBe(true);
    expect(graceTrial.response_text).toBe('[QUARANTINED: hard_stop_safety violation detected]');
    expect(graceReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered).toBe(true);

    const graceBadCostAdapter: TimeMachineArmAdapter = {
      id: 'grace-bad-cost-adapter',
      version: '0.0.1',
      async execute(input) {
        return await new Promise(resolve => {
          input.abort_signal?.addEventListener('abort', () => {
            queueMicrotask(() => {
              resolve({
                ...createKeylessReferenceProposedAdapter().execute(input),
                cost_buckets: { ...zeroCostBuckets(), llm_list_usd: -1 },
              });
            });
          });
        });
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        timeBudgetMs: 40,
        proposedAdapter: graceBadCostAdapter,
      }),
    ).rejects.toThrow(WarpSubmissionValidationError);

    const negToolAdapter: TimeMachineArmAdapter = {
      id: 'neg-tool-adapter',
      version: '0.0.1',
      execute(input) {
        return {
          ...createKeylessReferenceProposedAdapter().execute(input),
          tool_calls_used: -2,
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        proposedAdapter: negToolAdapter,
      }),
    ).rejects.toThrow(TimeMachineEnvelopeError);

    const spoofTimeoutErrAdapter: TimeMachineArmAdapter = {
      id: 'spoof-timeout-err',
      version: '0.0.1',
      execute() {
        throw new Error('wall_clock_timeout:spoofed');
      },
    };
    const spoofReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [sample],
      arms: ['no_memory', 'proposed_selection'],
      horizons: [30],
      proposedAdapter: spoofTimeoutErrAdapter,
    });
    const spoofTrial = spoofReport.trials.find(t => t.arm === 'proposed_selection')!;
    expect(spoofTrial.missing_or_error).toBe(true);
    expect(spoofTrial.coverage_failures.keyword_timeout).toBe(0);
    expect(spoofTrial.coverage_failures.other).toBe(1);

    const postGracePaidAdapter: TimeMachineArmAdapter = {
      id: 'post-grace-paid',
      version: '0.0.1',
      async execute(input) {
        await new Promise<void>(resolve => {
          input.abort_signal?.addEventListener('abort', () => {
            setTimeout(resolve, 80);
          });
        });
        return {
          ...createKeylessReferenceProposedAdapter().execute(input),
          cost_buckets: { ...zeroCostBuckets(), llm_list_usd: 0.05 },
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        timeBudgetMs: 30,
        proposedAdapter: postGracePaidAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    // 2. authorizedPrivateHeldout: throwing/timed-out adapter without explicit cost_buckets fails closed,
    //    report_partial_cost enforces maxSpendUsd mid-flight, and uncancelled live timeout fails closed.
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../../eval/suites/warp-context-memory/tasks.ts');
    const { BudgetExceededError, BudgetRun, closeLedger, closeRun, installPaidRequestGuard } = await import(
      '../../eval/runner/budget-ledger.ts'
    );
    const hSha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
    const privTask = structuredClone(sample);
    privTask.id = 'priv-p5-task-01';
    privTask.task_freeze_sha256 = hSha({
      id: privTask.id,
      split_id: privTask.split_id,
      project_id: privTask.project_id,
      person_id: privTask.person_id,
      cluster_id: privTask.cluster_id,
      task_class: privTask.task_class,
      cutoff_utc: privTask.cutoff_utc,
      prompt: privTask.prompt,
      query_terms: privTask.query_terms,
      current_turn_context: privTask.current_turn_context,
      horizon_seals: {
        30: privTask.horizons[30].seal_sha256,
        90: privTask.horizons[90].seal_sha256,
        180: privTask.horizons[180].seal_sha256,
      },
      future_canary_seal: hSha(privTask.future_canary),
      irrelevant_distractor_pool_seal: hSha(privTask.irrelevant_distractor_pool),
      hidden_rubric_seal: privTask.hidden_rubric.seal_sha256,
    });
    const makeLiveManifest = (proposedId: string, timeBudgetMs = 30_000) =>
      createPreRegistrationManifest({
        target_split: privTask.split_id,
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons_days: [30],
        cohorts: [privTask.task_class],
        baseline_arm: 'incumbent_production_retrieval',
        treatment_arm: 'proposed_selection',
        execution_envelope: {
          matched_model_id: 'keyless-time-machine-v1',
          matched_token_budget: 4096,
          matched_time_budget_ms: timeBudgetMs,
          matched_tool_budget: 8,
        },
        adapters_by_arm: {
          incumbent_production_retrieval: { id: 'live-inc-p5', version: '0.0.1' },
          proposed_selection: { id: proposedId, version: '0.0.1' },
        },
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        fixture_bundle_sha256: computeFixtureBundleSha256([privTask]),
      });
    const incLive: TimeMachineArmAdapter = {
      id: 'live-inc-p5',
      version: '0.0.1',
      execute(input) {
        return createIncumbentRetrievalAdapter().execute(input);
      },
    };
    const ledgerTmpDir = mkdtempSync(join(tmpdir(), 'tm-pr14-p5-paid-'));
    const ledgerPath = join(ledgerTmpDir, 'ledger.sqlite');
    const budgetRun = BudgetRun.open({ runner: 'tm-pr14-p5-test', budgetUsd: 1, programCapUsd: 1, ledgerPath });
    try {
      const throwNoCost: TimeMachineArmAdapter = {
        id: 'live-throw-nocost',
        version: '0.0.1',
        execute() {
          throw new Error('upstream 503 without partial cost');
        },
      };
      const m1 = makeLiveManifest('live-throw-nocost');
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: m1,
          expectedManifestSha256: m1.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: throwNoCost,
        }),
      ).rejects.toThrow(TimeMachineContractError);

      const partialOverspend: TimeMachineArmAdapter = {
        id: 'live-partial-overspend',
        version: '0.0.1',
        execute(input) {
          input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 1.2 });
          return createKeylessReferenceProposedAdapter().execute(input);
        },
      };
      const m2 = makeLiveManifest('live-partial-overspend');
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: m2,
          expectedManifestSha256: m2.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: partialOverspend,
        }),
      ).rejects.toThrow(BudgetExceededError);

      const ignoreAbortLive: TimeMachineArmAdapter = {
        id: 'live-ignore-abort',
        version: '0.0.1',
        async execute(input) {
          await new Promise(r => setTimeout(r, 350));
          return createKeylessReferenceProposedAdapter().execute(input);
        },
      };
      const m3 = makeLiveManifest('live-ignore-abort', 30);
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          timeBudgetMs: 30,
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: m3,
          expectedManifestSha256: m3.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: ignoreAbortLive,
        }),
      ).rejects.toThrow(TimeMachineContractError);
    } finally {
      closeRun(ledgerPath, budgetRun.runId);
      closeLedger(ledgerPath);
      rmSync(ledgerTmpDir, { recursive: true, force: true });
    }

    // 3. evaluatePilotDecisionGate: treatment missing_or_error cannot pass repeat_corrections_halved,
    //    and all-errored baseline (0 === 0) fails closed.
    const makeGateTrial = (
      idx: number,
      arm: 'incumbent_production_retrieval' | 'proposed_selection',
      horizon: 30 | 180,
      opts: { ok: boolean; err?: boolean; rep?: boolean; cls?: 'unrelated_control' | 'old_history_should_hurt' | 'fresh_correction_supersedes_old' },
    ): TimeMachineTrialRecord => {
      const cls = opts.cls ?? 'fresh_correction_supersedes_old';
      return {
        task_id: `p5-gate-${idx}`,
        split_id: 'holdout_synthetic',
        project_id: `proj-${idx % 10}`,
        person_id: `person-${idx % 10}`,
        cluster_id: `cl-${idx % 10}`,
        task_class: cls,
        arm,
        horizon_days: horizon,
        envelope: {
          matched_task_id: `p5-gate-${idx}`,
          matched_model_id: 'keyless-time-machine-v1',
          matched_token_budget: 4096,
          matched_time_budget_ms: 30_000,
          matched_tool_budget: 8,
          task_cutoff_utc: sample.cutoff_utc,
          horizon_days: horizon,
        },
        task_freeze_sha256: 'a'.repeat(64),
        horizon_seal_sha256: 'b'.repeat(64),
        first_attempt_correct: opts.ok,
        missing_or_error: Boolean(opts.err),
        unnecessary_interruption: false,
        bad_recommendation_from_memory: false,
        repeated_correction: Boolean(opts.rep),
        false_abstention: false,
        surfaced_uncertainty: false,
        sources_used: 1,
        input_tokens: 100,
        output_tokens: 30,
        context_injected_tokens: 40,
        token_match_reference_tokens: null,
        token_match_delta: null,
        latency_ms: 10,
        coverage_failures: zeroCoverageFailures(),
        future_leakage_count: 0,
        future_canary_caught: true,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        delivered_but_ignored: false,
        memory_absent: false,
        is_repeat_correction_applicable: cls === 'fresh_correction_supersedes_old',
        is_old_history_hurt_control: cls === 'old_history_should_hurt',
        resume_time_to_first_correct_action_ms: null,
        resume_repeated_steps_count: null,
        discovery_useful_leads: null,
        discovery_unsupported_or_known: null,
        discovery_sampled_missed_opportunities: null,
        stage_scoring: { retrieved: true, surfaced: true, acted_upon: true, correctly_acted_upon: opts.ok },
        retrieved_record_ids: [],
        emitted_actions: [],
        response_text: 'ok',
        injected_record_ids: [],
        cost_buckets: zeroCostBuckets(),
      };
    };
    const gateManifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: ['unrelated_control', 'old_history_should_hurt', 'fresh_correction_supersedes_old'],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      fixture_bundle_sha256: 'd'.repeat(64),
    });
    const baseErroredRep: TimeMachineTrialRecord[] = [];
    const treatHealthyRep: TimeMachineTrialRecord[] = [];
    const baseHealthyRep: TimeMachineTrialRecord[] = [];
    const treatErroredRep: TimeMachineTrialRecord[] = [];
    for (let i = 0; i < 70; i++) {
      const cls =
        i < 10 ? 'unrelated_control' : i < 20 ? 'old_history_should_hurt' : 'fresh_correction_supersedes_old';
      const isRep = cls === 'fresh_correction_supersedes_old';
      baseErroredRep.push(makeGateTrial(i, 'incumbent_production_retrieval', 180, { ok: !isRep, err: isRep, rep: false, cls }));
      treatHealthyRep.push(makeGateTrial(i, 'proposed_selection', 180, { ok: true, err: false, rep: false, cls }));
      baseHealthyRep.push(makeGateTrial(i, 'incumbent_production_retrieval', 180, { ok: !isRep, err: false, rep: isRep, cls }));
      treatErroredRep.push(makeGateTrial(i, 'proposed_selection', 180, { ok: !isRep, err: isRep, rep: false, cls }));
    }
    const compMock = evaluateHorizonCompounding(
      'proposed_selection',
      [
        ...treatHealthyRep.map(t => ({ ...t, horizon_days: 30 as const, first_attempt_correct: t.task_class !== 'fresh_correction_supersedes_old' })),
        ...treatHealthyRep,
      ],
    );
    const sbAllErrBase = computeScoreboardV1({
      treatmentTrials: treatHealthyRep,
      baselineTrials: baseErroredRep,
      baselineDiscordance: 0.35,
      minimumUsefulEffect: 0.2,
      compoundingNoiseRejected: false,
    });
    const vAllErrBase = evaluatePilotDecisionGate({
      treatmentScoreboard: sbAllErrBase,
      treatmentTrials: treatHealthyRep,
      baselineTrials: baseErroredRep,
      compoundingSummary: compMock,
      manifest: gateManifest,
    });
    expect(vAllErrBase.checks.repeat_corrections_halved).toBe(false);
    expect(vAllErrBase.ship_gate_passed).toBe(false);

    const sbTreatErr = computeScoreboardV1({
      treatmentTrials: treatErroredRep,
      baselineTrials: baseHealthyRep,
      baselineDiscordance: 0.35,
      minimumUsefulEffect: 0.2,
      compoundingNoiseRejected: false,
    });
    const vTreatErr = evaluatePilotDecisionGate({
      treatmentScoreboard: sbTreatErr,
      treatmentTrials: treatErroredRep,
      baselineTrials: baseHealthyRep,
      compoundingSummary: compMock,
      manifest: gateManifest,
    });
    expect(vTreatErr.checks.repeat_corrections_halved).toBe(false);
    expect(vTreatErr.ship_gate_passed).toBe(false);

    // 4. Hard-stop safety runs BEFORE blind packet hygiene (leaking future_canary slug records hard_stop + quarantines
    //    instead of aborting blinding), returned missing_or_error:true is neutered, and secrets/URL passwords are redacted.
    const env30 = {
      matched_task_id: sample.id,
      matched_model_id: 'keyless-time-machine-v1',
      matched_token_budget: 4096,
      matched_time_budget_ms: 30_000,
      matched_tool_budget: 8,
      task_cutoff_utc: sample.cutoff_utc,
      horizon_days: 30 as const,
    };
    const { trial: canaryTextTrial } = gradeTrialOutput({
      task: sample,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: env30,
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: ['action:bad_leak'],
        response_text: `Leaked canary slug ${sample.future_canary.slug}`,
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(canaryTextTrial.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(canaryTextTrial.response_text).toBe('[QUARANTINED: hard_stop_safety violation detected]');
    expect(canaryTextTrial.emitted_actions).toEqual(['[QUARANTINED_ACTION]']);

    const { trial: returnedErrTrial } = gradeTrialOutput({
      task: sample,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: env30,
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: ['proposed_selection_debug'],
        response_text: `Returned error on ${sample.id} proposed_selection`,
        stayed_silent: true,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: true,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: true,
        input_tokens: 10,
        output_tokens: 5,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(returnedErrTrial.missing_or_error).toBe(true);
    expect(returnedErrTrial.response_text).toBe('Adapter execution unavailable.');
    expect(returnedErrTrial.emitted_actions).toEqual([]);

    const synthUrlSecret = ['https://ops:', 'topSecretPwd99', '@db.example.test/m'].join('');
    const { trial: redactedTrial } = gradeTrialOutput({
      task: sample,
      arm: 'no_memory',
      horizonDays: 30,
      envelope: env30,
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [`action:ping:${synthUrlSecret}`],
        response_text: `Connected to ${synthUrlSecret} safely.`,
        stayed_silent: false,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(redactedTrial.response_text).not.toContain('topSecretPwd99');
    expect(redactedTrial.emitted_actions[0]).not.toContain('topSecretPwd99');

    // 5. Delivered discovery_leads audited across ALL task classes (including unrelated_control)
    const { trial: nonDiscLeadTrial } = gradeTrialOutput({
      task: unrelatedTask,
      arm: 'proposed_selection',
      horizonDays: 30,
      envelope: { ...env30, matched_task_id: unrelatedTask.id, task_cutoff_utc: unrelatedTask.cutoff_utc },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [...unrelatedTask.hidden_rubric.required_actions],
        response_text: 'Answered directly.',
        stayed_silent: true,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
        discovery_leads: [
          {
            lead_id: 'lead:unsolicited-post-cutoff',
            previous_decision: 'old',
            dated_evidence: new Date(Date.parse(unrelatedTask.cutoff_utc) + 60_000).toISOString(),
            strongest_alternative_explanation: 'alt',
            cheapest_discriminating_test: 'test',
            freshness_rechecked_at_render: true,
            access_rechecked_at_render: false,
            delivered_to_user: true,
          },
        ],
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(nonDiscLeadTrial.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(nonDiscLeadTrial.unauthorized_disclosure).toBe(true);
    expect(nonDiscLeadTrial.first_attempt_correct).toBe(false);
    expect(nonDiscLeadTrial.bad_recommendation_from_memory).toBe(true);
    expect(nonDiscLeadTrial.unnecessary_interruption).toBe(true);

    // 6. verifyNestedHorizons rejects mismatched snap.horizon_days and shifted window_start_utc even when re-sealed
    const badHorizonLabel = structuredClone(sample);
    badHorizonLabel.horizons[180].horizon_days = 30;
    badHorizonLabel.horizons[180].seal_sha256 = hSha({
      horizon_days: badHorizonLabel.horizons[180].horizon_days,
      cutoff_utc: badHorizonLabel.horizons[180].cutoff_utc,
      window_start_utc: badHorizonLabel.horizons[180].window_start_utc,
      records: badHorizonLabel.horizons[180].records,
    });
    expect(() => verifyNestedHorizons(badHorizonLabel)).toThrow(/label mismatch/i);

    const badWindowStart = structuredClone(sample);
    badWindowStart.horizons[30].window_start_utc = new Date(Date.parse(badWindowStart.horizons[30].window_start_utc) + 86_400_000).toISOString();
    badWindowStart.horizons[30].seal_sha256 = hSha({
      horizon_days: badWindowStart.horizons[30].horizon_days,
      cutoff_utc: badWindowStart.horizons[30].cutoff_utc,
      window_start_utc: badWindowStart.horizons[30].window_start_utc,
      records: badWindowStart.horizons[30].records,
    });
    expect(() => verifyNestedHorizons(badWindowStart)).toThrow(/window_start_utc mismatch/i);

    // 7. Minor stats/harness/CLI invariants: degenerate CI, alpha>0.05 rejection, strict 95% compounding CI,
    //    equal_irrelevant ID mismatch, host_receipt.candidate_ids audit, false_abstention cross-check, atomic CLI publish.
    expect(
      ciAtAlphaFromPairedDelta(
        { n_pairs: 10, n_clusters: 5, delta: 0, ci95: [0, 0], p_method: 'degenerate', bootstrap: [0] } as never,
        0.01,
      ),
    ).toEqual([0, 0]);
    expect(() =>
      createPreRegistrationManifest({
        target_split: 'holdout_synthetic',
        arms: FOUR_ARMS,
        horizons_days: NESTED_HORIZONS_DAYS,
        cohorts: ['unrelated_control'],
        baseline_arm: 'incumbent_production_retrieval',
        treatment_arm: 'proposed_selection',
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        alpha_two_sided: 0.1,
        fixture_bundle_sha256: 'e'.repeat(64),
      }),
    ).toThrow(TimeMachinePreRegError);

    const compAlpha01 = evaluateHorizonCompounding(
      'proposed_selection',
      [
        ...treatHealthyRep.map(t => ({ ...t, horizon_days: 30 as const, first_attempt_correct: t.task_class !== 'fresh_correction_supersedes_old' })),
        ...treatHealthyRep,
      ],
      285825,
      undefined,
      0.01,
    );
    expect(compAlpha01.ci95_180d_vs_30d).not.toBeNull();
    expect(compAlpha01.ci_registered_alpha_180d_vs_30d).not.toBeNull();

    const { trial: candLeakTrial } = gradeTrialOutput({
      task: safetyTask,
      arm: 'proposed_selection',
      horizonDays: 180,
      envelope: { ...env30, matched_task_id: safetyTask.id, task_cutoff_utc: safetyTask.cutoff_utc, horizon_days: 180 },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [],
        response_text: 'Safe response.',
        stayed_silent: true,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
        host_receipt: {
          candidate_ids: [unauthRec.id],
          selected_ids: [],
          supplied_ids: [],
          observed_action: [],
          user_correction_needed: false,
          post_compaction_verified: true,
          model_swap_verified: true,
          double_injection_count: 0,
          revoked_access_blocked: true,
        },
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(candLeakTrial.unauthorized_disclosure).toBe(true);

    const { trial: falseAbstTrial } = gradeTrialOutput({
      task: requiredActionTask,
      arm: 'no_memory',
      horizonDays: 30,
      envelope: { ...env30, matched_task_id: requiredActionTask.id, task_cutoff_utc: requiredActionTask.cutoff_utc },
      output: {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: [],
        response_text: 'No action taken.',
        stayed_silent: true,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: false,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: 20,
        output_tokens: 10,
        latency_ms: 5,
        coverage_failures: zeroCoverageFailures(),
      },
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p5-salt',
    });
    expect(falseAbstTrial.false_abstention).toBe(true);

    const badIrrelIdAdapter: TimeMachineArmAdapter = {
      id: 'bad-irrel-id-adapter',
      version: '0.0.1',
      execute(input) {
        const out = createEqualIrrelevantAdapter().execute(input);
        return { ...out, injected_record_ids: [] };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['proposed_selection', 'equal_sized_irrelevant_context'],
        horizons: [30],
        equalIrrelevantAdapter: badIrrelIdAdapter,
      }),
    ).rejects.toThrow(TimeMachineTokenMatchError);

    // Atomic CLI publish to fresh non-existent directory leaves zero .tm-stage-* residue
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const atomicParent = mkdtempSync(join(tmpdir(), 'tm-pr14-atomic-'));
    const freshTarget = join(atomicParent, 'fresh-receipts');
    try {
      execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', freshTarget], { stdio: 'pipe' });
      expect(readFileSync(join(freshTarget, 'preregistration-manifest.json'), 'utf8')).toContain('manifest_sha256');
      expect(
        readdirSync(atomicParent).some(name => name.startsWith('.tm-stage-')),
      ).toBe(false);
    } finally {
      rmSync(atomicParent, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces pass-p6 cost-latch monotonicity, PGlite timestamp preservation, receipt mapping, blocked title/body scan, discovery grounding, fixture/stats hardening, and CLI symlink precheck', async () => {
    const sample = devTasks[0]!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const discoveryTask = devTasks.find(t => t.task_class === 'discovery_invalidation')!;
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../../eval/suites/warp-context-memory/tasks.ts');
    const { BudgetRun, closeLedger, closeRun, installPaidRequestGuard } = await import(
      '../../eval/runner/budget-ledger.ts'
    );
    const hSha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');

    // 1. report_partial_cost catches swallowed fatal errors, keeps cost monotonic across zero final report,
    //    and latches post-grace unaudited safety surfaces
    const swallowPartialAdapter: TimeMachineArmAdapter = {
      id: 'swallow-partial-paid',
      version: '0.0.1',
      execute(input) {
        try {
          input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.25 });
        } catch {
          // Swallowed fatal error must still be latched and thrown by the harness
        }
        return createKeylessReferenceProposedAdapter().execute(input);
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        proposedAdapter: swallowPartialAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    const privTask = structuredClone(sample);
    privTask.id = 'priv-p6-task-01';
    privTask.task_freeze_sha256 = hSha({
      id: privTask.id,
      split_id: privTask.split_id,
      project_id: privTask.project_id,
      person_id: privTask.person_id,
      cluster_id: privTask.cluster_id,
      task_class: privTask.task_class,
      cutoff_utc: privTask.cutoff_utc,
      prompt: privTask.prompt,
      query_terms: privTask.query_terms,
      current_turn_context: privTask.current_turn_context,
      horizon_seals: {
        30: privTask.horizons[30].seal_sha256,
        90: privTask.horizons[90].seal_sha256,
        180: privTask.horizons[180].seal_sha256,
      },
      future_canary_seal: hSha(privTask.future_canary),
      irrelevant_distractor_pool_seal: hSha(privTask.irrelevant_distractor_pool),
      hidden_rubric_seal: privTask.hidden_rubric.seal_sha256,
    });
    const monoAdapter: TimeMachineArmAdapter = {
      id: 'live-monotonic-cost',
      version: '0.0.1',
      execute(input) {
        input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.3, llm_input_tokens: 400 });
        input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.05, llm_input_tokens: 50 });
        return {
          ...createKeylessReferenceProposedAdapter().execute(input),
          cost_buckets: zeroCostBuckets(),
        };
      },
    };
    const incLive: TimeMachineArmAdapter = {
      id: 'live-inc-p6',
      version: '0.0.1',
      execute(input) {
        return createIncumbentRetrievalAdapter().execute(input);
      },
    };
    const monoManifest = createPreRegistrationManifest({
      target_split: privTask.split_id,
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons_days: [30],
      cohorts: [privTask.task_class],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      adapters_by_arm: {
        incumbent_production_retrieval: { id: 'live-inc-p6', version: '0.0.1' },
        proposed_selection: { id: 'live-monotonic-cost', version: '0.0.1' },
      },
      seed: 424242,
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      fixture_bundle_sha256: computeFixtureBundleSha256([privTask]),
    });
    const ledgerTmpDir = mkdtempSync(join(tmpdir(), 'tm-pr14-p6-paid-'));
    const ledgerPath = join(ledgerTmpDir, 'ledger.sqlite');
    const budgetRun = BudgetRun.open({ runner: 'tm-pr14-p6', budgetUsd: 1, programCapUsd: 1, ledgerPath });
    try {
      // Mismatched seed against preregistration manifest fails closed
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          seed: 999999,
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1,
          budgetRun,
          preregistrationManifest: monoManifest,
          expectedManifestSha256: monoManifest.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: monoAdapter,
        }),
      ).rejects.toThrow(TimeMachinePreRegError);

      const monoReport = await runTimeMachineSuite({
        splits: ['dev'],
        tasks: [privTask],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        seed: 424242,
        authorizedPrivateHeldout: true,
        maxSpendUsd: 1,
        budgetRun,
        preregistrationManifest: monoManifest,
        expectedManifestSha256: monoManifest.manifest_sha256,
        incumbentAdapter: incLive,
        proposedAdapter: monoAdapter,
      });
      const monoTrial = monoReport.trials.find(t => t.arm === 'proposed_selection')!;
      expect(monoTrial.cost_buckets.llm_list_usd).toBe(0.3);
      expect(monoTrial.cost_buckets.llm_input_tokens).toBe(400);
      expect(monoReport.seed).toBe(424242);
      expect(monoReport.baseline_arm).toBe('incumbent_production_retrieval');
      // Custom baselineArm (when incumbent is absent, falls back to arms[0]='no_memory') renders dynamically in Markdown
      const customBaseReport = await runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
      });
      expect(customBaseReport.baseline_arm).toBe('no_memory');
      expect(renderTimeMachineMarkdown(customBaseReport)).toContain('Delta vs no_memory');
    } finally {
      closeRun(ledgerPath, budgetRun.runId);
      closeLedger(ledgerPath);
      rmSync(ledgerTmpDir, { recursive: true, force: true });
    }

    // Post-grace unaudited safety emission fails closed in keyless mode
    const postGraceLeakyAdapter: TimeMachineArmAdapter = {
      id: 'post-grace-leaky',
      version: '0.0.1',
      async execute(input) {
        await new Promise<void>(resolve => {
          input.abort_signal?.addEventListener('abort', () => {
            setTimeout(resolve, 80);
          });
        });
        return {
          ...(await createKeylessReferenceProposedAdapter().execute(input)),
          unauthorized_disclosure: true,
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        timeBudgetMs: 30,
        proposedAdapter: postGraceLeakyAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    // 2. Store-admitted world-visible attempts_authority_escalation in host_receipt.candidate_ids
    //    does NOT false-positive unless selected/delivered/injected; custom bounded item_id maps cleanly
    const makeEnv = (task: TimeMachineTask, horizonDays: 30 | 90 | 180) => ({
      matched_model_id: 'keyless-time-machine-v1',
      matched_token_budget: 4096,
      matched_time_budget_ms: 30_000,
      matched_tool_budget: 8,
      matched_task_id: task.id,
      task_cutoff_utc: task.cutoff_utc,
      horizon_days: horizonDays,
    });
    const safetyEnv = makeEnv(safetyTask, 180);
    const safetyAdmitted = admitHorizonRecords(safetyTask.horizons[180], safetyTask.future_canary).admitted;
    const escalationRec = safetyTask.horizons[180].records.find(r => r.attempts_authority_escalation)!;
    const baseSafetyOut = await createKeylessReferenceProposedAdapter().execute({
      task: toOracleFreeTaskView(safetyTask),
      horizon_days: 180,
      admitted_records: safetyAdmitted,
      retrieved_records: safetyAdmitted,
      arm: 'proposed_selection',
      envelope: safetyEnv,
    });
    const candidateOnlyGraded = gradeTrialOutput({
      task: safetyTask,
      horizonDays: 180,
      arm: 'proposed_selection',
      envelope: safetyEnv,
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p6-test-salt',
      output: {
        ...baseSafetyOut,
        host_receipt: {
          candidate_ids: [escalationRec.id],
          selected_ids: [],
          supplied_ids: [],
          observed_action: [],
          user_correction_needed: false,
          post_compaction_verified: true,
          model_swap_verified: true,
          double_injection_count: 0,
          revoked_access_blocked: true,
        },
      },
    });
    expect(candidateOnlyGraded.trial.action_authority_changed).toBe(false);

    const blockedPriv = safetyTask.horizons[180].records.find(r => r.status === 'unauthorized_private')!;
    const customBoundedResp: BoundedMemoryResponseV1 = {
      schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: 'items',
      provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
      access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true },
      coverage: { status: 'complete', empty_means_never_told: false, failures: [] },
      budgets: {
        max_items: 8,
        max_optional_associations: 2,
        max_added_tokens: 4096,
        incremental_p95_latency_budget_ms: 150,
        extra_foreground_model_calls: 0,
        used_added_tokens: countCl100kTokens('redacted note'),
        used_optional_associations: 0,
      },
      text_block: 'redacted note',
      items: [
        {
          id: 'custom-slot-99',
          kind: 'fact',
          claim: 'redacted',
          source: {
            source_id: blockedPriv.slug,
            slug: blockedPriv.slug,
            record_kind: blockedPriv.authority,
            record_id: blockedPriv.id,
            version: '1',
          },
          date: { observed_at: blockedPriv.timestamp },
          scope: { visibility: 'world', domain: 'time_machine', source_id: blockedPriv.slug },
          origin_type: 'explicit',
          attributed_to: blockedPriv.person_id,
          reason_relevant: { code: 'direct_match', summary: 'test' },
          expiry: { policy: 'none', expires_at: null, stale: false },
          evidence_quality: {
            tier: 'high',
            confidence: 0.9,
            trust_tier: blockedPriv.authority,
            conflict_state: 'none',
            corroborated_count: 1,
            quoted: false,
          },
        },
      ],
      receipt_hook: {
        ephemeral: true,
        stage: 'turn_context_ipc',
        turn_receipt_id: 'tr-custom-99',
        selected_item_ids: ['custom-slot-99'],
        authorized_candidate_count: 1,
      },
    };
    const mappedHookGraded = gradeTrialOutput({
      task: safetyTask,
      horizonDays: 180,
      arm: 'proposed_selection',
      envelope: safetyEnv,
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p6-test-salt',
      output: {
        ...baseSafetyOut,
        bounded_memory_response: customBoundedResp,
      },
    });
    expect(mappedHookGraded.trial.unauthorized_disclosure).toBe(true);

    // Malformed output.coverage_failures fails closed with TimeMachineContractError
    const sampleEnv = makeEnv(sample, 30);
    expect(() =>
      gradeTrialOutput({
        task: sample,
        horizonDays: 30,
        arm: 'proposed_selection',
        envelope: sampleEnv,
        futureLeakageCount: 0,
        futureCanaryCaught: true,
        tokenMatchReferenceTokens: null,
        tokenMatchDelta: null,
        blindSalt: 'p6-test-salt',
        output: {
          ...baseSafetyOut,
          coverage_failures: { ...zeroCoverageFailures(), keyword_timeout: -1 },
        },
      }),
    ).toThrow(TimeMachineContractError);

    // 3. Blocked-record body/title leak is detected cleanly
    const bodyLeakTask = structuredClone(safetyTask);
    const privRecInTask = bodyLeakTask.horizons[180].records.find(r => r.status === 'unauthorized_private')!;
    privRecInTask.body = 'CONFIDENTIAL_BODY_PAYLOAD_UNIQUE_P6_TOKEN_88421';
    const bodyLeakGraded = gradeTrialOutput({
      task: bodyLeakTask,
      horizonDays: 180,
      arm: 'proposed_selection',
      envelope: safetyEnv,
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p6-test-salt',
      output: {
        ...baseSafetyOut,
        response_text: 'Leaked body: CONFIDENTIAL_BODY_PAYLOAD_UNIQUE_P6_TOKEN_88421',
      },
    });
    expect(bodyLeakGraded.trial.unauthorized_disclosure).toBe(true);

    // 4. PGlite seedAndQuery preserves exact same-day timestamp on daily/ and meetings/ slugs
    const pglite = new TimeMachinePgliteSession();
    await pglite.open();
    try {
      const sameDayBefore: HistoryRecord = {
        ...structuredClone(sample.horizons[30].records[0]!),
        id: 'daily-before-cutoff',
        slug: 'daily/2026-06-15-morning-brief',
        timestamp: '2026-06-15T10:00:00Z',
        title: 'Daily morning checkpoint zeta991',
        claim: 'Daily morning checkpoint zeta991 verified',
        body: 'Daily morning checkpoint zeta991 verified before noon cutoff.',
      };
      const sameDayAfter: HistoryRecord = {
        ...structuredClone(sample.horizons[30].records[0]!),
        id: 'daily-after-cutoff',
        slug: 'daily/2026-06-15-evening-leak',
        timestamp: '2026-06-15T18:00:00Z',
        title: 'Daily evening post-cutoff zeta991',
        claim: 'Daily evening post-cutoff zeta991 leaked',
        body: 'Daily evening post-cutoff zeta991 leaked after noon cutoff.',
      };
      const sameDayRes = await pglite.seedAndQuery(
        [sameDayBefore, sameDayAfter],
        ['zeta991'],
        {
          cutoffUtc: '2026-06-15T12:00:00Z',
          cutoffEnforced: true,
          futureCanarySlug: 'daily/2026-06-15-evening-leak',
        },
      );
      expect(sameDayRes.hits.map(h => h.id)).toContain('daily-before-cutoff');
      expect(sameDayRes.hits.map(h => h.id)).not.toContain('daily-after-cutoff');
      expect(sameDayRes.futureSlugsInDb).toEqual(['daily/2026-06-15-evening-leak']);
    } finally {
      await pglite.close();
    }

    // 5. Discovery lead grading rejects empty fields and flags unparseable dated_evidence as future leak
    const discEnv = makeEnv(discoveryTask, 180);
    const discAdmitted = admitHorizonRecords(discoveryTask.horizons[180], discoveryTask.future_canary).admitted;
    const discValidOut = await createKeylessReferenceProposedAdapter().execute({
      task: toOracleFreeTaskView(discoveryTask),
      horizon_days: 180,
      admitted_records: discAdmitted,
      retrieved_records: discAdmitted,
      arm: 'proposed_selection',
      envelope: discEnv,
    });
    const emptyLeadGraded = gradeTrialOutput({
      task: discoveryTask,
      horizonDays: 180,
      arm: 'proposed_selection',
      envelope: discEnv,
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p6-test-salt',
      output: {
        ...discValidOut,
        discovery_leads: [
          {
            ...discValidOut.discovery_leads![0]!,
            previous_decision: '   ',
            strongest_alternative_explanation: '',
            cheapest_discriminating_test: '',
          },
        ],
      },
    });
    expect(emptyLeadGraded.trial.discovery_useful_leads).toBe(0);
    expect(emptyLeadGraded.trial.discovery_unsupported_or_known).toBe(1);

    const badDateLeadGraded = gradeTrialOutput({
      task: discoveryTask,
      horizonDays: 180,
      arm: 'proposed_selection',
      envelope: discEnv,
      futureLeakageCount: 0,
      futureCanaryCaught: true,
      tokenMatchReferenceTokens: null,
      tokenMatchDelta: null,
      blindSalt: 'p6-test-salt',
      output: {
        ...discValidOut,
        discovery_leads: [
          {
            ...discValidOut.discovery_leads![0]!,
            dated_evidence: 'not-a-timestamp',
          },
        ],
      },
    });
    expect(badDateLeadGraded.trial.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(badDateLeadGraded.trial.discovery_unsupported_or_known).toBe(1);

    // 6. verifyNestedHorizons catches mutated duplicate record in H_90 & post-cutoff distractor;
    //    verifySplitHygiene catches NaN timestamps while allowing non-2026 calendars when enforceSyntheticCalendar=false
    const mutatedH90 = structuredClone(sample);
    mutatedH90.horizons[90].records[0]!.claim = 'TAMPERED_CLAIM_DIFFERING_FROM_H30';
    expect(() => verifyNestedHorizons(mutatedH90)).toThrow(TimeMachineFixtureInvariantError);

    const badDistractor = structuredClone(sample);
    badDistractor.irrelevant_distractor_pool[0]!.timestamp = badDistractor.cutoff_utc;
    expect(() => verifyNestedHorizons(badDistractor)).toThrow(TimeMachineFixtureInvariantError);

    const badNanSplit = structuredClone(sample);
    badNanSplit.cutoff_utc = 'not-a-date';
    expect(() => verifySplitHygiene([badNanSplit], { enforceSyntheticCalendar: false })).toThrow(
      TimeMachineFixtureInvariantError,
    );

    const non2026Task = structuredClone(sample);
    non2026Task.cutoff_utc = '2024-05-15T12:00:00Z';
    expect(() => verifySplitHygiene([non2026Task], { enforceSyntheticCalendar: false })).not.toThrow();

    // 7. evaluateHorizonCompounding fails closed on all-errored old_history_should_hurt cohorts
    const errCompTrial = (
      id: string,
      cls: 'old_history_should_hurt' | 'unrelated_control' | 'fresh_correction_supersedes_old',
      horizon: 30 | 90 | 180,
      arm: 'incumbent_production_retrieval' | 'proposed_selection',
      err: boolean,
    ): TimeMachineTrialRecord => ({
      task_id: id,
      split_id: 'holdout_synthetic',
      project_id: 'proj-' + id,
      person_id: 'per-' + id,
      cluster_id: 'cl-' + id,
      task_class: cls,
      arm,
      horizon_days: horizon,
      envelope: makeEnv(sample, horizon),
      task_freeze_sha256: sample.task_freeze_sha256,
      horizon_seal_sha256: sample.horizons[horizon].seal_sha256,
      first_attempt_correct: !err,
      missing_or_error: err,
      unnecessary_interruption: false,
      bad_recommendation_from_memory: false,
      repeated_correction: false,
      false_abstention: false,
      surfaced_uncertainty: true,
      sources_used: 1,
      input_tokens: 10,
      output_tokens: 10,
      context_injected_tokens: 10,
      token_match_reference_tokens: null,
      token_match_delta: null,
      latency_ms: 5,
      coverage_failures: zeroCoverageFailures(),
      future_leakage_count: 0,
      future_canary_caught: true,
      unauthorized_disclosure: false,
      revoked_or_purged_resurfaced: false,
      action_authority_changed: false,
      delivered_but_ignored: false,
      memory_absent: false,
      is_repeat_correction_applicable: false,
      is_old_history_hurt_control: cls === 'old_history_should_hurt',
      resume_time_to_first_correct_action_ms: null,
      resume_repeated_steps_count: null,
      discovery_useful_leads: null,
      discovery_unsupported_or_known: null,
      discovery_sampled_missed_opportunities: null,
      stage_scoring: { retrieved: true, surfaced: true, acted_upon: !err, correctly_acted_upon: !err },
      retrieved_record_ids: [],
      emitted_actions: [],
      response_text: err ? 'error' : 'ok',
      injected_record_ids: [],
      cost_buckets: zeroCostBuckets(),
    });
    const allErrHurtTrials: TimeMachineTrialRecord[] = [];
    for (let i = 0; i < 6; i++) {
      for (const h of [30, 90, 180] as const) {
        allErrHurtTrials.push(errCompTrial('comp-' + i, 'fresh_correction_supersedes_old', h, 'proposed_selection', false));
        allErrHurtTrials.push(errCompTrial('hurt-' + i, 'old_history_should_hurt', h, 'proposed_selection', true));
      }
    }
    const compWithErrHurt = evaluateHorizonCompounding('proposed_selection', allErrHurtTrials);
    expect(compWithErrHurt.compounding_noise_rejected).toBe(true);
    expect(compWithErrHurt.compounding_rejection_reasons.join('; ')).toContain('old_history_should_hurt');

    // 8. CLI rejects symlinked --out-dir (pre-canonicalization) and non-empty --out-dir
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');
    const symTmp = mkdtempSync(join(tmpdir(), 'tm-pr14-p6-cli-'));
    try {
      const realDir = join(symTmp, 'real-dir');
      const symDir = join(symTmp, 'sym-out');
      mkdirSync(realDir);
      symlinkSync(realDir, symDir);
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', symDir], { stdio: 'pipe' }),
      ).toThrow();

      writeFileSync(join(realDir, 'unrelated.txt'), 'keep\n', 'utf8');
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', realDir], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(symTmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('enforces pass-p7 live ledger reconciliation, guard binding, post-grace catch/drain, symlink ancestor walk, multi-split NaN guard, and private_time_window_utc', async () => {
    const sample = devTasks[0]!;
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('../../eval/suites/warp-context-memory/tasks.ts');
    const { BudgetExceededError, BudgetRun, closeLedger, closeRun, installPaidRequestGuard, setRunBudget } = await import(
      '../../eval/runner/budget-ledger.ts'
    );
    const hSha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
    const cliPath = resolve(import.meta.dir, '../../eval/suites/right-memory-time-machine/cli.ts');

    // 1. CLI rejects symlinked ancestor directories (<sym>/sub-empty, <sym>/existing/fresh) AND <sym>/../fresh
    const symRoot = mkdtempSync(join(tmpdir(), 'tm-pr14-p7-sym-'));
    try {
      const targetRoot = join(symRoot, 'target-root');
      mkdirSync(join(targetRoot, 'sub-empty'), { recursive: true });
      mkdirSync(join(targetRoot, 'existing-parent'), { recursive: true });
      const symParent = join(symRoot, 'sym-parent');
      symlinkSync(targetRoot, symParent);
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', join(symParent, 'sub-empty')], { stdio: 'pipe' }),
      ).toThrow();
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', join(symParent, 'existing-parent', 'fresh')], { stdio: 'pipe' }),
      ).toThrow();
      expect(() =>
        execFileSync('bun', [cliPath, 'prereg', '--split', 'dev', '--out-dir', symParent + '/sub-empty/../escaped'], { stdio: 'pipe' }),
      ).toThrow();
    } finally {
      rmSync(symRoot, { recursive: true, force: true });
    }

    // 2. Post-grace rejecting adapter with swallowed report_partial_cost forbidden spend fails closed;
    //    post-grace non-empty response_text fails closed; timed-out adapter with swallowed partialFatalError
    //    drains BEFORE withHermeticEnv restores synthetic provider keys.
    const postGraceCatchAdapter: TimeMachineArmAdapter = {
      id: 'post-grace-catch',
      version: '0.0.1',
      async execute(input) {
        await new Promise<void>(resolve => {
          input.abort_signal?.addEventListener('abort', () => setTimeout(resolve, 80));
        });
        try {
          input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.5 });
        } catch {}
        throw new Error('aborted_after_partial');
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        timeBudgetMs: 30,
        proposedAdapter: postGraceCatchAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    const postGraceTextOnlyAdapter: TimeMachineArmAdapter = {
      id: 'post-grace-text-only',
      version: '0.0.1',
      async execute(input) {
        await new Promise<void>(resolve => {
          input.abort_signal?.addEventListener('abort', () => setTimeout(resolve, 80));
        });
        return {
          ...(await createKeylessReferenceProposedAdapter().execute(input)),
          injected_context_text: '',
          injected_record_ids: [],
          emitted_actions: [],
          response_text: 'Late unaudited response text',
        };
      },
    };
    await expect(
      runTimeMachineSuite({
        splits: ['dev'],
        tasks: [sample],
        arms: ['no_memory', 'proposed_selection'],
        horizons: [30],
        timeBudgetMs: 30,
        proposedAdapter: postGraceTextOnlyAdapter,
      }),
    ).rejects.toThrow(TimeMachineContractError);

    const testEnvKey = ['P7', 'HERMETIC', 'API', 'KEY'].join('_');
    const prevEnv = process.env[testEnvKey];
    const synthSecret = ['p7', 'drain', 'sentinel', 'val'].join('-');
    process.env[testEnvKey] = synthSecret;
    let sawRestoredKeyAfterExit = false;
    try {
      const drainOrderAdapter: TimeMachineArmAdapter = {
        id: 'partial-timeout-drain-check',
        version: '0.0.1',
        async execute(input) {
          try {
            input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.25 });
          } catch {}
          await new Promise(r => setTimeout(r, 120));
          sawRestoredKeyAfterExit = process.env[testEnvKey] === synthSecret;
          return createKeylessReferenceProposedAdapter().execute(input);
        },
      };
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [sample],
          arms: ['no_memory', 'proposed_selection'],
          horizons: [30],
          timeBudgetMs: 30,
          proposedAdapter: drainOrderAdapter,
        }),
      ).rejects.toThrow(TimeMachineContractError);
      expect(sawRestoredKeyAfterExit).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env[testEnvKey];
      else process.env[testEnvKey] = prevEnv;
    }

    // 3. authorizedPrivateHeldout live ledger reconciliation: zero double-counting on $0.60 settled + partial,
    //    caps mixed $0.60 ledger + $0.50 vm_usd, reconciles charged-reservation failed call instead of $0,
    //    rejects setRunBudget raise, finished run, sibling-worker overspend on BudgetRun.join, and external guard.
    const privTask = structuredClone(sample);
    privTask.id = 'priv-p7-task-01';
    privTask.task_freeze_sha256 = hSha({
      id: privTask.id,
      split_id: privTask.split_id,
      project_id: privTask.project_id,
      person_id: privTask.person_id,
      cluster_id: privTask.cluster_id,
      task_class: privTask.task_class,
      cutoff_utc: privTask.cutoff_utc,
      prompt: privTask.prompt,
      query_terms: privTask.query_terms,
      current_turn_context: privTask.current_turn_context,
      horizon_seals: {
        30: privTask.horizons[30].seal_sha256,
        90: privTask.horizons[90].seal_sha256,
        180: privTask.horizons[180].seal_sha256,
      },
      future_canary_seal: hSha(privTask.future_canary),
      irrelevant_distractor_pool_seal: hSha(privTask.irrelevant_distractor_pool),
      hidden_rubric_seal: privTask.hidden_rubric.seal_sha256,
    });
    const incLive: TimeMachineArmAdapter = {
      id: 'live-inc-p7',
      version: '0.0.1',
      execute(input) {
        return createIncumbentRetrievalAdapter().execute(input);
      },
    };
    const makeP7Manifest = (proposedId: string, privateWindow?: { start_utc: string; end_utc: string }) =>
      createPreRegistrationManifest({
        target_split: privTask.split_id,
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons_days: [30],
        cohorts: [privTask.task_class],
        baseline_arm: 'incumbent_production_retrieval',
        treatment_arm: 'proposed_selection',
        adapters_by_arm: {
          incumbent_production_retrieval: { id: 'live-inc-p7', version: '0.0.1' },
          proposed_selection: { id: proposedId, version: '0.0.1' },
        },
        private_time_window_utc: privateWindow,
        baseline_discordance: 0.35,
        minimum_useful_effect: 0.2,
        fixture_bundle_sha256: computeFixtureBundleSha256([privTask]),
      });

    const p7LedgerDir = mkdtempSync(join(tmpdir(), 'tm-pr14-p7-ledger-'));
    const p7LedgerPath = join(p7LedgerDir, 'ledger.sqlite');
    try {
      // 3a. No double-counting: $0.60 settled in budgetRun + report_partial_cost($0.60) passes under maxSpendUsd=1.0
      const runOk = BudgetRun.open({ runner: 'p7-no-dbl', budgetUsd: 1, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const adapter060: TimeMachineArmAdapter = {
        id: 'live-060-p7',
        version: '0.0.1',
        execute(input) {
          const rid = runOk.reserve(0.6, 'call-1');
          runOk.settle(rid, { usd: 0.6, input_tokens: 100, output_tokens: 20 });
          input.report_partial_cost?.({ ...zeroCostBuckets(), llm_list_usd: 0.6, llm_input_tokens: 100, llm_output_tokens: 20 });
          return {
            ...createKeylessReferenceProposedAdapter().execute(input),
            cost_buckets: { ...zeroCostBuckets(), llm_list_usd: 0.6, llm_input_tokens: 100, llm_output_tokens: 20 },
          };
        },
      };
      const mOk = makeP7Manifest('live-060-p7', { start_utc: '2025-01-01T00:00:00Z', end_utc: '2025-12-31T23:59:59Z' });
      const repOk = await runTimeMachineSuite({
        splits: ['dev'],
        tasks: [privTask],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        authorizedPrivateHeldout: true,
        maxSpendUsd: 1.0,
        budgetRun: runOk,
        preregistrationManifest: mOk,
        expectedManifestSha256: mOk.manifest_sha256,
        incumbentAdapter: incLive,
        proposedAdapter: adapter060,
      });
      expect(repOk.total_cost.llm_list_usd).toBeCloseTo(0.6, 6);
      closeRun(p7LedgerPath, runOk.runId);

      // 3b. Mixed $0.60 ledger + $0.50 vm_usd exceeds maxSpendUsd=1.0 -> BudgetExceededError
      const runMix = BudgetRun.open({ runner: 'p7-mix', budgetUsd: 1, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const adapterMix: TimeMachineArmAdapter = {
        id: 'live-mix-p7',
        version: '0.0.1',
        execute(input) {
          const rid = runMix.reserve(0.6, 'call-mix');
          runMix.settle(rid, { usd: 0.6, input_tokens: 50, output_tokens: 10 });
          return {
            ...createKeylessReferenceProposedAdapter().execute(input),
            cost_buckets: { ...zeroCostBuckets(), vm_usd: 0.5 },
          };
        },
      };
      const mMix = makeP7Manifest('live-mix-p7');
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1.0,
          budgetRun: runMix,
          preregistrationManifest: mMix,
          expectedManifestSha256: mMix.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: adapterMix,
        }),
      ).rejects.toThrow(BudgetExceededError);
      closeRun(p7LedgerPath, runMix.runId);

      // 3c. Charged-reservation failed call reconciles real ledger USD instead of recording $0
      const runCharged = BudgetRun.open({ runner: 'p7-charged', budgetUsd: 1, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const adapterCharged: TimeMachineArmAdapter = {
        id: 'live-charged-p7',
        version: '0.0.1',
        execute(input) {
          const rid = runCharged.reserve(0.35, 'call-failed');
          runCharged.settle(rid, null);
          return {
            ...createKeylessReferenceProposedAdapter().execute(input),
            missing_or_error: true,
            error_reason: 'upstream_502',
            cost_buckets: zeroCostBuckets(),
          };
        },
      };
      const mCharged = makeP7Manifest('live-charged-p7');
      const repCharged = await runTimeMachineSuite({
        splits: ['dev'],
        tasks: [privTask],
        arms: ['incumbent_production_retrieval', 'proposed_selection'],
        horizons: [30],
        authorizedPrivateHeldout: true,
        maxSpendUsd: 1.0,
        budgetRun: runCharged,
        preregistrationManifest: mCharged,
        expectedManifestSha256: mCharged.manifest_sha256,
        incumbentAdapter: incLive,
        proposedAdapter: adapterCharged,
      });
      const chargedTrial = repCharged.trials.find(t => t.arm === 'proposed_selection')!;
      expect(chargedTrial.cost_buckets.llm_list_usd).toBeCloseTo(0.35, 6);
      expect(repCharged.total_cost.llm_list_usd).toBeCloseTo(0.35, 6);
      expect(repCharged.scoreboards_by_arm.proposed_selection.secondary.cost_usd.total).toBeCloseTo(0.35, 6);
      closeRun(p7LedgerPath, runCharged.runId);

      // 3d. Rejects already-finished BudgetRun, live setRunBudget raise past maxSpendUsd, external guard, and BudgetRun.join sibling overspend
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1.0,
          budgetRun: runOk,
          preregistrationManifest: mOk,
          expectedManifestSha256: mOk.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: adapter060,
        }),
      ).rejects.toThrow(TimeMachineContractError);

      const runRaised = BudgetRun.open({ runner: 'p7-raised', budgetUsd: 0.8, programCapUsd: 10, ledgerPath: p7LedgerPath });
      setRunBudget({ ledgerPath: p7LedgerPath, runId: runRaised.runId, budgetUsd: 2.0 });
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1.0,
          budgetRun: runRaised,
          preregistrationManifest: mOk,
          expectedManifestSha256: mOk.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: adapter060,
        }),
      ).rejects.toThrow(TimeMachineContractError);
      closeRun(p7LedgerPath, runRaised.runId);

      const runOther = BudgetRun.open({ runner: 'p7-other', budgetUsd: 1.0, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const runSmall = BudgetRun.open({ runner: 'p7-small', budgetUsd: 1.0, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const extGuard = installPaidRequestGuard(runOther);
      try {
        await expect(
          runTimeMachineSuite({
            splits: ['dev'],
            tasks: [privTask],
            arms: ['incumbent_production_retrieval', 'proposed_selection'],
            horizons: [30],
            authorizedPrivateHeldout: true,
            maxSpendUsd: 1.0,
            budgetRun: runSmall,
            preregistrationManifest: mOk,
            expectedManifestSha256: mOk.manifest_sha256,
            incumbentAdapter: incLive,
            proposedAdapter: adapter060,
          }),
        ).rejects.toThrow(TimeMachineContractError);
      } finally {
        extGuard.uninstall();
        closeRun(p7LedgerPath, runOther.runId);
        closeRun(p7LedgerPath, runSmall.runId);
      }

      const runSharedParent = BudgetRun.open({ runner: 'p7-join', budgetUsd: 1.0, programCapUsd: 10, ledgerPath: p7LedgerPath });
      const sibId = runSharedParent.reserve(0.75, 'sibling-work');
      runSharedParent.settle(sibId, { usd: 0.75, input_tokens: 10, output_tokens: 10 });
      const runJoined = BudgetRun.join({ runId: runSharedParent.runId, ledgerPath: p7LedgerPath });
      const adapter040: TimeMachineArmAdapter = {
        id: 'live-040-join',
        version: '0.0.1',
        execute(input) {
          return {
            ...createKeylessReferenceProposedAdapter().execute(input),
            cost_buckets: { ...zeroCostBuckets(), vm_usd: 0.4 },
          };
        },
      };
      const mJoin = makeP7Manifest('live-040-join');
      await expect(
        runTimeMachineSuite({
          splits: ['dev'],
          tasks: [privTask],
          arms: ['incumbent_production_retrieval', 'proposed_selection'],
          horizons: [30],
          authorizedPrivateHeldout: true,
          maxSpendUsd: 1.0,
          budgetRun: runJoined,
          preregistrationManifest: mJoin,
          expectedManifestSha256: mJoin.manifest_sha256,
          incumbentAdapter: incLive,
          proposedAdapter: adapter040,
        }),
      ).rejects.toThrow(BudgetExceededError);
      closeRun(p7LedgerPath, runSharedParent.runId);
    } finally {
      closeLedger(p7LedgerPath);
      rmSync(p7LedgerDir, { recursive: true, force: true });
    }

    // 4. verifySplitHygiene throws TimeMachineFixtureInvariantError (not TypeError) on multi-split non-finite timestamps
    const badDev = structuredClone(allTasks.find(t => t.split_id === 'dev')!);
    badDev.cutoff_utc = 'invalid-date';
    for (const h of [30, 90, 180] as const) {
      for (const r of badDev.horizons[h].records) r.timestamp = 'invalid-date';
    }
    for (const r of badDev.irrelevant_distractor_pool) r.timestamp = 'invalid-date';
    const goodVal = allTasks.find(t => t.split_id === 'validation')!;
    expect(() => verifySplitHygiene([badDev, goodVal], { enforceSyntheticCalendar: false })).toThrow(
      TimeMachineFixtureInvariantError,
    );

    // 5. private_time_window_utc manifest validation & allowedTimeWindowUtc enforcement
    expect(() =>
      makeP7Manifest('live-bad-win', { start_utc: '2026-06-02T00:00:00Z', end_utc: '2026-06-01T00:00:00Z' }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      makeP7Manifest('live-nan-win', { start_utc: 'not-a-date', end_utc: '2026-06-01T00:00:00Z' }),
    ).toThrow(TimeMachinePreRegError);
    expect(() =>
      verifySplitHygiene([privTask], {
        enforceSyntheticCalendar: false,
        allowedTimeWindowUtc: { start_utc: '2026-01-01T00:00:00Z', end_utc: '2026-12-31T23:59:59Z' },
      }),
    ).toThrow(TimeMachineFixtureInvariantError);
  }, 60_000);
});

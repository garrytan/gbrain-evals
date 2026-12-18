import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  assertMatchedTimeMachineEnvelope,
  createIncumbentRetrievalAdapter,
  createKeylessReferenceProposedAdapter,
  mapBoundedCoverageFailures,
  queryHistoricalAsOf,
  renderTimeMachineMarkdown,
  runTimeMachineSuite,
  TimeMachineContractError,
  TimeMachineEnvelopeError,
  validateBoundedMemoryResponseV1,
  zeroCoverageFailures,
} from '../../eval/suites/right-memory-time-machine/harness.ts';
import { runTimeMachineSelftest } from '../../eval/suites/right-memory-time-machine/selftest.ts';
import {
  computePairedPowerSampleSize,
  computeScoreboardV1,
  createPreRegistrationManifest,
  evaluateHorizonCompounding,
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
  type TimeMachineArmAdapter,
  type TimeMachineTask,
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
    const opaqueNonexistent: BoundedMemoryResponseV1 = structuredClone(opaqueUnauthorized);
    expect(() => validateBoundedMemoryResponseV1(opaqueUnauthorized)).not.toThrow();
    expect(JSON.stringify(opaqueUnauthorized)).toBe(JSON.stringify(opaqueNonexistent));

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

  test('passes all 15 planted-bug checks in runTimeMachineSelftest and respects OracleFreeTaskView + out-of-repo CLI guard', async () => {
    const view = toOracleFreeTaskView(devTasks[0]!);
    expect('hidden_rubric' in view).toBe(false);
    expect('future_canary' in view).toBe(false);
    expect('horizons' in view).toBe(false);
    expect('irrelevant_distractor_pool' in view).toBe(false);

    const selftest = await runTimeMachineSelftest();
    expect(selftest.checks.length).toBe(15);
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
});

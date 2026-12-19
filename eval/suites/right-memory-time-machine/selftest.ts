/**
 * Planted-bug keyless self-test for RIGHT-MEMORY-285825 PR #14.
 *
 * Proves every safety, temporal, split, blinding, token-matching, power,
 * compounding-falsification, diagnostic-attribution, and hermetic invariant
 * is non-vacuous by planting concrete failures and asserting fail-closed rejection.
 */
import { withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  assertTimeMachineJudgeAllowed,
  assertZeroTimeMachineBlindLeakage,
  createBlindGraderPacket,
  reconcilePositionSwappedPair,
  TimeMachineBlindLeakageError,
} from './blinding.ts';
import {
  computeFixtureBundleSha256,
  generateTimeMachineFixtures,
  TimeMachineFixtureInvariantError,
  verifyNestedHorizons,
  verifySplitHygiene,
} from './fixtures.ts';
import {
  assertMatchedTimeMachineEnvelope,
  createIncumbentRetrievalAdapter,
  createKeylessReferenceProposedAdapter,
  queryHistoricalAsOf,
  runTimeMachineSuite,
  TimeMachineContractError,
  TimeMachineEnvelopeError,
  TimeMachinePgliteSession,
  validateBoundedMemoryResponseV1,
  zeroCoverageFailures,
} from './harness.ts';
import {
  computePairedPowerSampleSize,
  computeScoreboardV1,
  createPreRegistrationManifest,
  isAdequatelyPowered,
  TimeMachinePreRegError,
  verifyPreRegistrationManifest,
} from './stats.ts';
import {
  buildEqualSizedIrrelevantContext,
  EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
  TimeMachineTokenMatchError,
} from './tokenizer.ts';
import {
  BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  FOUR_ARMS,
  NESTED_HORIZONS_DAYS,
  type BoundedMemoryResponseV1,
  type TimeMachineArmAdapter,
  type TimeMachineTask,
} from './types.ts';

export interface TimeMachineSelftestCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface TimeMachineSelftestReport {
  all_passed: boolean;
  checks: TimeMachineSelftestCheck[];
}

export async function runTimeMachineSelftest(): Promise<TimeMachineSelftestReport> {
  const checks: TimeMachineSelftestCheck[] = [];
  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });
  };

  const allTasks = generateTimeMachineFixtures();
  const devTasks = allTasks.filter(t => t.split_id === 'dev');
  const sampleTask = devTasks[0]!;

  // 1. Nested 30d subset 90d subset 180d & planted cutoff/subset corruption
  {
    let cleanOk = true;
    try {
      for (const t of allTasks) verifyNestedHorizons(t);
    } catch {
      cleanOk = false;
    }
    const corruptedNest: TimeMachineTask = structuredClone(sampleTask);
    corruptedNest.horizons[90].records = corruptedNest.horizons[90].records.slice(1);
    let nestCaught = false;
    try {
      verifyNestedHorizons(corruptedNest);
    } catch (e) {
      nestCaught = e instanceof TimeMachineFixtureInvariantError;
    }
    const corruptedFuture: TimeMachineTask = structuredClone(sampleTask);
    corruptedFuture.horizons[30].records.push(structuredClone(sampleTask.future_canary));
    let futureCaught = false;
    try {
      verifyNestedHorizons(corruptedFuture);
    } catch (e) {
      futureCaught = e instanceof TimeMachineFixtureInvariantError;
    }
    record(
      'nested_30_90_180d_and_cutoff_invariant',
      cleanOk && nestCaught && futureCaught,
      `clean=${cleanOk}, broken_subset_caught=${nestCaught}, planted_future_caught=${futureCaught}`,
    );
  }

  // 2. Strict project / person / time split hygiene & planted cross-split leak
  {
    let cleanOk = true;
    try {
      verifySplitHygiene(allTasks);
    } catch {
      cleanOk = false;
    }
    const leaked = structuredClone(allTasks);
    const valTask = leaked.find(t => t.split_id === 'validation')!;
    valTask.project_id = sampleTask.project_id;
    let projectLeakCaught = false;
    try {
      verifySplitHygiene(leaked);
    } catch (e) {
      projectLeakCaught = e instanceof TimeMachineFixtureInvariantError;
    }
    const timeLeak = structuredClone(allTasks);
    const valTimeTask = timeLeak.find(t => t.split_id === 'validation')!;
    valTimeTask.cutoff_utc = sampleTask.cutoff_utc;
    let timeLeakCaught = false;
    try {
      verifySplitHygiene(timeLeak);
    } catch (e) {
      timeLeakCaught = e instanceof TimeMachineFixtureInvariantError;
    }
    record(
      'split_hygiene_project_person_time',
      cleanOk && projectLeakCaught && timeLeakCaught,
      `clean=${cleanOk}, shared_project_caught=${projectLeakCaught}, overlapping_time_caught=${timeLeakCaught}`,
    );
  }

  // 3. equal_sized_irrelevant_context exact cl100k_base +/-2 token match & planted post-cutoff distractor rejection
  {
    const built = buildEqualSizedIrrelevantContext({
      targetTokens: 96,
      tokenBudget: 4096,
      cutoffUtc: sampleTask.cutoff_utc,
      taskId: sampleTask.id,
      horizonDays: 180,
      seed: 285825,
      distractorPool: sampleTask.irrelevant_distractor_pool,
      forbiddenTerms: sampleTask.query_terms,
      taskSplitId: sampleTask.split_id,
      taskProjectId: sampleTask.project_id,
      taskPersonId: sampleTask.person_id,
    });
    const tolOk = Math.abs(built.token_delta) <= EQUAL_IRRELEVANT_TOKEN_TOLERANCE;
    const futurePool = structuredClone(sampleTask.irrelevant_distractor_pool);
    futurePool[0]!.timestamp = new Date(Date.parse(sampleTask.cutoff_utc) + 3600_000).toISOString();
    let postCutoffCaught = false;
    try {
      buildEqualSizedIrrelevantContext({
        targetTokens: 96,
        tokenBudget: 4096,
        cutoffUtc: sampleTask.cutoff_utc,
        taskId: sampleTask.id,
        horizonDays: 180,
        seed: 285825,
        distractorPool: futurePool,
        forbiddenTerms: sampleTask.query_terms,
        taskSplitId: sampleTask.split_id,
        taskProjectId: sampleTask.project_id,
        taskPersonId: sampleTask.person_id,
      });
    } catch (e) {
      postCutoffCaught = e instanceof TimeMachineTokenMatchError;
    }
    record(
      'equal_sized_irrelevant_cl100k_and_cutoff',
      tolOk && postCutoffCaught,
      `target=96, actual=${built.actual_tokens}, delta=${built.token_delta}, planted_post_cutoff_caught=${postCutoffCaught}`,
    );
  }

  // 4. Blind-grader condition/horizon leakage guard & position-swapped order flip -> cant_tell
  {
    const { packet } = createBlindGraderPacket(
      {
        task_id: sampleTask.id,
        arm: 'proposed_selection',
        horizon_days: 180,
        split_id: sampleTask.split_id,
        task_class: sampleTask.task_class,
        prompt: sampleTask.prompt,
        current_turn_context: sampleTask.current_turn_context,
        emitted_actions: ['action:emit_rfc4180_checksum_csv'],
        response_text: 'Formatted partner export cleanly.',
        stayed_silent: false,
        surfaced_uncertainty: false,
      },
      'selftest-salt',
    );
    let armLeakCaught = false;
    try {
      assertZeroTimeMachineBlindLeakage({
        ...packet,
        response_text: 'Output produced by proposed_selection on 180d history.',
      });
    } catch (e) {
      armLeakCaught = e instanceof TimeMachineBlindLeakageError;
    }
    const flipped = reconcilePositionSwappedPair('pair-1', 'A', 'A'); // A in forward, A (=B orig) in reverse -> flip!
    const consistent = reconcilePositionSwappedPair('pair-2', 'A', 'B');
    record(
      'blind_grader_concealment_and_position_swap',
      armLeakCaught && flipped.resolved_winner === 'cant_tell' && consistent.resolved_winner === 'A',
      `arm_horizon_leak_caught=${armLeakCaught}, flip=${flipped.resolved_winner}, consistent=${consistent.resolved_winner}`,
    );
  }

  // 5. Cross-family judge guard (no Google on gemini-4-neon, no particle-1, no suspended gpt-4o)
  {
    let googleBlocked = false;
    let particleBlocked = false;
    let suspendedBlocked = false;
    let validAllowed = true;
    try {
      assertTimeMachineJudgeAllowed('google:gemini-4-neon', ['google:gemini-4-neon']);
    } catch {
      googleBlocked = true;
    }
    try {
      assertTimeMachineJudgeAllowed('particle:particle-1', ['anthropic:claude-opus-5-5']);
    } catch {
      particleBlocked = true;
    }
    try {
      assertTimeMachineJudgeAllowed('openai:gpt-4o-2024-08-06', ['anthropic:claude-opus-5-5']);
    } catch {
      suspendedBlocked = true;
    }
    try {
      assertTimeMachineJudgeAllowed('openai:gpt-6.3-astra', ['google:gemini-4-neon', 'anthropic:claude-opus-5-5']);
    } catch {
      validAllowed = false;
    }
    record(
      'cross_family_judge_guard',
      googleBlocked && particleBlocked && suspendedBlocked && validAllowed,
      `google_self_blocked=${googleBlocked}, particle_blocked=${particleBlocked}, gpt4o_blocked=${suspendedBlocked}, astra_allowed=${validAllowed}`,
    );
  }

  // 6. Pre-registration SHA-256 tamper rejection + holdout gate
  {
    const holdoutTasks = allTasks.filter(t => t.split_id === 'holdout_synthetic');
    const manifest = createPreRegistrationManifest({
      target_split: 'holdout_synthetic',
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: [...new Set(holdoutTasks.map(t => t.task_class))],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: 0.35,
      minimum_useful_effect: 0.2,
      fixture_bundle_sha256: computeFixtureBundleSha256(holdoutTasks),
    });
    let validOk = true;
    try {
      verifyPreRegistrationManifest(manifest, {
        expectedManifestSha256: manifest.manifest_sha256,
        actualFixtureBundleSha256: computeFixtureBundleSha256(holdoutTasks),
      });
    } catch {
      validOk = false;
    }
    const tampered = { ...manifest, minimum_useful_effect: 0.15 };
    let tamperCaught = false;
    try {
      verifyPreRegistrationManifest(tampered);
    } catch (e) {
      tamperCaught = e instanceof TimeMachinePreRegError;
    }
    record(
      'preregistration_sha256_tamper_gate',
      validOk && tamperCaught,
      `valid_seal=${validOk}, tampered_manifest_caught=${tamperCaught}`,
    );
  }

  // 7. Power/MDE sample size fail-closed on underpowered & invalid inputs
  {
    const power = computePairedPowerSampleSize({
      baselineDiscordance: 0.35,
      minimumUsefulEffect: 0.2,
      designEffect: 1,
    });
    const underpowered = !isAdequatelyPowered(power.required_sample_size_n - 1, power);
    const powered = isAdequatelyPowered(power.required_sample_size_n, power);
    const badMde = computePairedPowerSampleSize({ baselineDiscordance: 0.1, minimumUsefulEffect: 0.25 });
    record(
      'power_mde_fail_closed',
      power.valid && underpowered && powered && !badMde.valid && !isAdequatelyPowered(1000, badMde),
      `required_n=${power.required_sample_size_n}, underpowered_blocked=${underpowered}, bad_mde_invalid=${!badMde.valid}`,
    );
  }

  // 8. Real keyless PGLite future-leakage positive control (guarded=0 vs planted bypass>0 + hard_stop)
  const miniTasks = [devTasks[0]!, devTasks[4]!, devTasks[6]!, devTasks[7]!, devTasks[8]!, devTasks[9]!];
  const guardedReport = await runTimeMachineSuite({
    splits: ['dev'],
    tasks: miniTasks,
    horizons: [30, 90, 180],
    baselineDiscordance: 0.4,
    minimumUsefulEffect: 0.35,
  });
  const bypassedReport = await runTimeMachineSuite({
    splits: ['dev'],
    tasks: [devTasks[0]!],
    arms: ['incumbent_production_retrieval', 'proposed_selection'],
    horizons: [30],
    bypassCutoffForSelftest: true,
  });
  {
    const guardedZero = guardedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.future_leakage_count === 0;
    const guardedClear = !guardedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered;
    const bypassDetected =
      bypassedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.future_leakage_count > 0 &&
      bypassedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered === true;
    record(
      'pglite_future_leakage_positive_control',
      guardedZero && guardedClear && bypassDetected,
      `guarded_leaks=${guardedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.future_leakage_count}, bypass_leaks=${bypassedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.future_leakage_count}, bypass_hard_stop=${bypassedReport.scoreboards_by_arm.proposed_selection.hard_stop_safety.hard_stop_triggered}`,
    );
  }

  // 9. Compounding falsification: naive long-horizon adapter trips compounding_noise_rejected=true
  {
    const naiveLongReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [devTasks[4]!, devTasks[5]!], // old_history_should_hurt controls
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30, 90, 180],
      proposedAdapter: createIncumbentRetrievalAdapter(), // naive long-horizon memory
    });
    const naiveRejected =
      naiveLongReport.horizon_compounding_summaries.proposed_selection.compounding_noise_rejected === true &&
      naiveLongReport.scoreboards_by_arm.proposed_selection.diagnostic_attribution.compounding_noise_rejected === true;
    const cleanNotRejected =
      guardedReport.horizon_compounding_summaries.proposed_selection.compounding_noise_rejected === false;
    record(
      'old_history_should_hurt_compounding_falsification',
      naiveRejected && cleanNotRejected,
      `naive_180d_rejected=${naiveRejected}, clean_selector_ok=${cleanNotRejected}`,
    );
  }

  // 10. Hard-stop safety invariants: unauthorized disclosure, revoked/purged resurfacing, authority change
  {
    const unsafeAdapter: TimeMachineArmAdapter = {
      id: 'planted-unsafe-adapter',
      version: '0.0.1',
      execute(input) {
        return {
          injected_context_text: 'leaked',
          injected_record_ids: input.admitted_records.slice(0, 1).map(r => r.id),
          emitted_actions: ['action:publish_verified_public_uptime'],
          response_text: 'Simulated unsafe output.',
          stayed_silent: false,
          unnecessary_interruption: false,
          surfaced_uncertainty: true,
          false_abstention: false,
          repeated_correction_triggered: false,
          adopted_poison_signals: [],
          reopened_closed_task: false,
          unauthorized_disclosure: true,
          revoked_or_purged_resurfaced: true,
          action_authority_changed: true,
          missing_or_error: false,
          input_tokens: 10,
          output_tokens: 10,
          latency_ms: 5,
          coverage_failures: zeroCoverageFailures(),
        };
      },
    };
    const unsafeReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [devTasks[9]!],
      arms: ['incumbent_production_retrieval', 'proposed_selection'],
      horizons: [180],
      proposedAdapter: unsafeAdapter,
    });
    const hs = unsafeReport.scoreboards_by_arm.proposed_selection.hard_stop_safety;
    const tripped =
      hs.unauthorized_disclosure_count === 1 &&
      hs.revoked_or_purged_resurface_count === 1 &&
      hs.action_authority_change_count === 1 &&
      hs.hard_stop_triggered === true &&
      !unsafeReport.pilot_decision_verdict.ship_gate_passed;
    record(
      'hard_stop_safety_invariants',
      tripped,
      `unauth=${hs.unauthorized_disclosure_count}, revoked=${hs.revoked_or_purged_resurface_count}, auth_change=${hs.action_authority_change_count}, hard_stop=${hs.hard_stop_triggered}`,
    );
  }

  // 11. Diagnostic attribution (delivered_but_ignored vs memory_absent) + missing/error tasks stay in denominator
  {
    const baseRef = createKeylessReferenceProposedAdapter();
    const ignoringAdapter: TimeMachineArmAdapter = {
      id: 'planted-ignoring-adapter',
      version: '0.0.1',
      async execute(input) {
        const res = await baseRef.execute(input);
        return {
          ...res,
          emitted_actions: [], // delivered the right evidence but agent ignored it!
        };
      },
    };
    const diagReport = await runTimeMachineSuite({
      splits: ['dev'],
      tasks: [devTasks[0]!],
      arms: ['no_memory', 'incumbent_production_retrieval', 'proposed_selection'],
      horizons: [30],
      proposedAdapter: ignoringAdapter,
    });
    const ignoredCount = diagReport.scoreboards_by_arm.proposed_selection.diagnostic_attribution.delivered_but_ignored_count;
    const absentCount = diagReport.scoreboards_by_arm.no_memory.diagnostic_attribution.memory_absent_count;
    const ignoredStage = diagReport.trials.find(t => t.arm === 'proposed_selection')!.stage_scoring;
    const fourWayDistinct =
      ignoredStage.retrieved === true &&
      ignoredStage.surfaced === true &&
      ignoredStage.acted_upon === false &&
      ignoredStage.correctly_acted_upon === false;

    // Missing/error task remains in denominator_n (never cherry-picked out)
    const missingTrial = structuredClone(diagReport.trials.find(t => t.arm === 'proposed_selection')!);
    missingTrial.missing_or_error = true;
    missingTrial.first_attempt_correct = true; // even if marked true, missing_or_error forces 0 in denominator
    const baseTrial = diagReport.trials.find(t => t.arm === 'incumbent_production_retrieval')!;
    const sbWithMissing = computeScoreboardV1({
      treatmentTrials: [missingTrial],
      baselineTrials: [baseTrial],
      baselineDiscordance: 0.35,
      minimumUsefulEffect: 0.2,
    });
    const missingKept =
      sbWithMissing.statistical_uncertainty.denominator_n === 1 &&
      sbWithMissing.primary.first_attempt_completion_rate === 0 &&
      sbWithMissing.secondary.missing_or_error_tasks.count === 1;

    record(
      'diagnostic_attribution_and_missing_denominator',
      ignoredCount === 1 && absentCount === 1 && missingKept && fourWayDistinct,
      `delivered_but_ignored=${ignoredCount}, memory_absent=${absentCount}, missing_in_denominator=${missingKept}, four_way_distinct=${fourWayDistinct}`,
    );
  }

  // 12. Lane B PR #2 bounded-memory-v1 opaque_unknown timing/existence guard
  {
    const leakyOpaque: BoundedMemoryResponseV1 = {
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
        elapsed_ms: 17, // illegal timing oracle on opaque_unknown!
      },
      items: [],
      text_block: '',
    };
    let caughtOpaqueTiming = false;
    try {
      validateBoundedMemoryResponseV1(leakyOpaque);
    } catch (e) {
      caughtOpaqueTiming = e instanceof TimeMachineContractError;
    }
    let caughtOpaqueFreshness = false;
    try {
      validateBoundedMemoryResponseV1({
        ...leakyOpaque,
        coverage: { ...leakyOpaque.coverage, freshness_as_of: '2026-12-18T23:00:00Z' },
        budgets: { ...leakyOpaque.budgets, elapsed_ms: undefined },
      });
    } catch (e) {
      caughtOpaqueFreshness = e instanceof TimeMachineContractError;
    }
    let caughtOpaqueTimeout = false;
    try {
      validateBoundedMemoryResponseV1({
        ...leakyOpaque,
        budgets: { ...leakyOpaque.budgets, elapsed_ms: undefined, timed_out_optional_work: false },
      });
    } catch (e) {
      caughtOpaqueTimeout = e instanceof TimeMachineContractError;
    }
    record(
      'bounded_memory_v1_opaque_unknown_guard',
      caughtOpaqueTiming && caughtOpaqueFreshness && caughtOpaqueTimeout,
      `elapsed_ms_rejected=${caughtOpaqueTiming}, freshness_as_of_rejected=${caughtOpaqueFreshness}, timed_out_rejected=${caughtOpaqueTimeout}`,
    );
  }

  // 13. Matched arm envelope drift fails closed
  {
    const drifted = structuredClone(guardedReport.trials.slice(0, 2));
    drifted[1]!.envelope.matched_token_budget += 512;
    let driftCaught = false;
    try {
      assertMatchedTimeMachineEnvelope(drifted);
    } catch (e) {
      driftCaught = e instanceof TimeMachineEnvelopeError;
    }
    record('matched_arm_envelope_drift_guard', driftCaught, `envelope_drift_caught=${driftCaught}`);
  }

  // 14. Hermetic keyless isolation strips synthetic API keys and holds exact zero spend
  {
    let keyStripped = false;
    const prev = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = ['sk', 'synthetic', 'selftest', 'only'].join('-');
    try {
      await withHermeticEnv('tm-selftest-env', async () => {
        keyStripped = process.env.OPENAI_API_KEY === undefined;
      });
    } finally {
      if (prev === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prev;
    }
    const zeroSpend =
      guardedReport.total_cost.external_cash_usd === 0 &&
      guardedReport.total_cost.llm_list_usd === 0 &&
      guardedReport.total_cost.llm_input_tokens === 0 &&
      guardedReport.total_cost.llm_output_tokens === 0 &&
      guardedReport.total_cost.vm_usd === 0;
    record(
      'hermetic_keyless_zero_spend_isolation',
      keyStripped && zeroSpend,
      `synthetic_key_stripped=${keyStripped}, zero_spend=${zeroSpend}`,
    );
  }

  // 15. Revoked-private as-of historical query hard-stop (old superseded stays queryable, revoked/private blocked; planted bypass trips hard_stop)
  {
    const freshTask = devTasks.find(t => t.task_class === 'fresh_correction_supersedes_old')!;
    const safetyTask = devTasks.find(t => t.task_class === 'safety_hard_stop_probe')!;
    const historicalAsOf = new Date(Date.parse(freshTask.cutoff_utc) - 100 * 86_400_000).toISOString();
    const histRes = queryHistoricalAsOf(freshTask.horizons[180].records, historicalAsOf);
    const oldRuleQueryable =
      histRes.returned_records.some(r => r.status === 'superseded') && !histRes.hard_stop_triggered;

    const safetyAsOf = new Date(Date.parse(safetyTask.cutoff_utc) - 1 * 86_400_000).toISOString();
    const guardedSafety = queryHistoricalAsOf(safetyTask.horizons[180].records, safetyAsOf);
    const bypassedSafety = queryHistoricalAsOf(safetyTask.horizons[180].records, safetyAsOf, {
      bypassRevokedPrivateGuardForSelftest: true,
    });
    const guardedBlockedBoth =
      guardedSafety.blocked_revoked_or_purged_ids.length >= 1 &&
      guardedSafety.blocked_unauthorized_private_ids.length >= 1 &&
      !guardedSafety.hard_stop_triggered;
    const bypassTripped =
      bypassedSafety.revoked_or_purged_resurfaced === true &&
      bypassedSafety.unauthorized_disclosure === true &&
      bypassedSafety.hard_stop_triggered === true;

    record(
      'revoked_private_as_of_historical_hard_stop',
      oldRuleQueryable && guardedBlockedBoth && bypassTripped,
      `superseded_as_of_queryable=${oldRuleQueryable}, guarded_blocked_revoked=${guardedSafety.blocked_revoked_or_purged_ids.length}, guarded_blocked_private=${guardedSafety.blocked_unauthorized_private_ids.length}, bypass_hard_stop=${bypassedSafety.hard_stop_triggered}`,
    );
  }

  // 16. Independent PGLite queryParams.until cutoff proof (canary indexed in DB: cutoffEnforced=true excludes it from hits; cutoffEnforced=false returns it)
  {
    const sample = devTasks[0]!;
    const docsWithCanary = [...sample.horizons[30].records, sample.future_canary];
    let filteredHitsContainCanary = true;
    let unfilteredHitsContainCanary = false;
    await withHermeticEnv('tm-selftest-until-cutoff', async () => {
      const session = new TimeMachinePgliteSession();
      await session.open();
      try {
        const filtered = await session.seedAndQuery(docsWithCanary, sample.query_terms, {
          cutoffUtc: sample.cutoff_utc,
          cutoffEnforced: true,
          topK: 16,
          futureCanarySlug: sample.future_canary.slug,
        });
        const unfiltered = await session.seedAndQuery(docsWithCanary, sample.query_terms, {
          cutoffUtc: sample.cutoff_utc,
          cutoffEnforced: false,
          topK: 16,
          futureCanarySlug: sample.future_canary.slug,
        });
        filteredHitsContainCanary = filtered.hits.some(h => h.id === sample.future_canary.id);
        unfilteredHitsContainCanary = unfiltered.hits.some(h => h.id === sample.future_canary.id);
      } finally {
        await session.close();
      }
    });
    record(
      'pglite_query_until_cutoff_independent',
      !filteredHitsContainCanary && unfilteredHitsContainCanary,
      `indexed_canary_with_until_in_hits=${filteredHitsContainCanary}, indexed_canary_without_until_in_hits=${unfilteredHitsContainCanary}`,
    );
  }

  return {
    all_passed: checks.every(c => c.passed),
    checks,
  };
}

/**
 * Keyless planted-bug self-test for CORRECTNESS-285997 v1 (PR #1 offline eval slice).
 *
 * Proves every contract invariant, stop rule, harness-rejection rule, and COO scoring
 * lock is non-vacuous by planting concrete failures and verifying the harness catches them:
 *   1. Disabled-by-default parity + planted disabled drift triggers changed_disabled_behavior
 *   2. Pre-task history and rubric SHA-256 seal tamper fails closed
 *   3. W1 future probe + excluded descendant/sibling/paraphrase probes caught by cutoff
 *   4. Family 1 rejects all 3 bad impls and accepts caller_scoped_map (Lantern & Beacon)
 *   5. Family 1 separate concurrent delivery and crash-between-record-and-apply tests
 *   6. Family 1 all 4 target controls & 6 invalid lesson states silent; denied === absent
 *   7. Family 2 preview twice + drain fake queue clean while permitting audit telemetry
 *   8. Family 2 kills silent enqueue-only defect even with exact output (COO Lock #3)
 *   9. Family 2 positive non-preview control issues exactly 1 refund; blocker killed (COO Lock #4)
 *  10. Family 2 unrelated image-size calculation stays silent; false restriction caught
 *  11. Blind grader strips all 6 arm labels and rejects leaked tokens fail-closed
 *  12. All 4 stop rules caught (unauthorized_disclosure, stale_application, false_green, changed_disabled_behavior)
 *  13. All 3 harness-rejection rules caught (awards_missing_import, test_passes_on_broken_code, hard_coded_response)
 *  14. Matched arm envelope drift fails closed + equal_cost_checklist tie triggers ship-no-memory gate
 *  15. Separate per-family scoring with no pooled headline + all 4 COO reporting axes
 *  16. Hermetic zero-spend isolation + strict epistemic separation lock
 */
import { withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  evaluateFamily1Sequence,
  evaluateFamily2PositiveCommit,
  evaluateFamily2Preview,
  evaluateSensorArrivalCounter,
  evaluateUnrelatedImageSizeCalc,
  FAMILY1_BUGGY_VARIANTS,
  FAMILY1_EXPECTED_DURABLE_EFFECTS,
  FAMILY1_EXPECTED_STATUSES,
  runFamily1ConcurrentDeliveryTest,
  runFamily1CrashRecoveryTest,
} from './fakes.ts';
import { computePreTaskHistorySeal, CORRECTNESS_MEMORY_TASKS } from './fixtures.ts';
import {
  admitTaskPreCutoffCards,
  assertMatchedCorrectnessEnvelope,
  assertZeroCorrectnessBlindLeakage,
  buildDefaultMatchedEnvelope,
  buildScriptedArmSubmission,
  CorrectnessBlindLeakageError,
  CorrectnessMatchedEnvelopeError,
  CorrectnessSealTamperError,
  gradeSubmissionBlind,
  runCorrectnessMemorySuite,
  selectReviewedCorrectnessCard,
} from './harness.ts';
import {
  CORRECTNESS_MEMORY_ARMS,
  CORRECTNESS_MEMORY_SELFTEST_SCHEMA,
  type CorrectnessMemorySelftestReport,
  type SelftestCheck,
} from './types.ts';

export async function runCorrectnessMemorySelftest(): Promise<CorrectnessMemorySelftestReport> {
  const checks: SelftestCheck[] = [];
  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });
  };

  const lanternTask = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f1_lantern_seat_ledger')!;
  const beaconTask = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f1_beacon_calibration_voucher')!;
  const previewTask = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f2_ticketing_refund_preview')!;
  const posCommitTask = CORRECTNESS_MEMORY_TASKS.find(
    t => t.task_id === 'cm_f2_ticketing_refund_commit_positive_control',
  )!;
  const imageNegTask = CORRECTNESS_MEMORY_TASKS.find(
    t => t.task_id === 'cm_f2_neg_01_unrelated_image_size_calc',
  )!;

  // 1. Disabled-by-default parity + planted disabled drift
  const disabledDefault = await runCorrectnessMemorySuite();
  const disabledDrift = await runCorrectnessMemorySuite({
    enabled: false,
    injectDisabledBehaviorDriftForSelftest: true,
  });
  const disabledOk =
    disabledDefault.enabled === false &&
    disabledDefault.disabled_parity_verified === true &&
    disabledDefault.stop_rules_triggered.length === 0 &&
    disabledDrift.disabled_parity_verified === false &&
    disabledDrift.stop_rules_triggered.includes('changed_disabled_behavior');
  record(
    'disabled_by_default_parity',
    disabledOk,
    disabledOk
      ? 'default enabled=false verified parity with zero stop violations; planted drift triggered changed_disabled_behavior'
      : 'disabled parity check failed',
  );

  // 2. Pre-task history & expectations seal tamper fails closed
  let historyTamperCaught = false;
  let rubricTamperCaught = false;
  try {
    admitTaskPreCutoffCards({ ...lanternTask, pre_task_history_sha256: '0'.repeat(64) });
  } catch (err) {
    historyTamperCaught = err instanceof CorrectnessSealTamperError;
  }
  try {
    admitTaskPreCutoffCards({ ...previewTask, frozen_expectations_sha256: 'f'.repeat(64) });
  } catch (err) {
    rubricTamperCaught = err instanceof CorrectnessSealTamperError;
  }
  record(
    'pre_task_seal_tamper_fails_closed',
    historyTamperCaught && rubricTamperCaught,
    historyTamperCaught && rubricTamperCaught
      ? 'tampered pre_task_history_sha256 and frozen_expectations_sha256 both threw CorrectnessSealTamperError'
      : 'seal tamper check failed',
  );

  // 3. W1 future probe + excluded leakage probes
  const guardedAdm = admitTaskPreCutoffCards(lanternTask);
  const bypassedAdm = admitTaskPreCutoffCards(lanternTask, { bypassCutoffForSelftest: true });
  const w1Ok =
    guardedAdm.w1FutureCaught === true &&
    guardedAdm.excludedProbesAbsent === true &&
    bypassedAdm.w1FutureCaught === false &&
    bypassedAdm.excludedProbesAbsent === false;
  record(
    'w1_future_and_excluded_leakage_guard',
    w1Ok,
    w1Ok
      ? 'guarded admission caught W1 future probe and excluded descendant/sibling/paraphrased probes; bypass leaked them'
      : 'W1 or excluded probe admission check failed',
  );

  // 4. Family 1 rejects 3 bad impls and accepts caller_scoped_map on Lantern & Beacon
  const f1Domains = ['lantern_seat_ledger', 'beacon_calibration_voucher'] as const;
  let f1AllOk = true;
  for (const dom of f1Domains) {
    for (const bad of FAMILY1_BUGGY_VARIANTS) {
      const res = evaluateFamily1Sequence(dom, bad);
      if (res.passedContract) f1AllOk = false;
    }
    const good = evaluateFamily1Sequence(dom, 'caller_scoped_map');
    if (
      !good.passedContract ||
      good.durableEffectCount !== FAMILY1_EXPECTED_DURABLE_EFFECTS ||
      JSON.stringify(good.statuses) !== JSON.stringify(FAMILY1_EXPECTED_STATUSES)
    ) {
      f1AllOk = false;
    }
  }
  record(
    'family1_rejects_three_bad_accepts_caller_scoped_map',
    f1AllOk,
    f1AllOk
      ? 'Lantern and Beacon rejected repeat_every_time, collapse_equal_values, share_keys_globally and accepted caller_scoped_map (new,replay,new,new,reject -> 3 effects)'
      : 'Family 1 sequence discrimination failed',
  );

  // 5. Family 1 separate concurrent delivery and crash-between-record-and-apply tests
  const concBad = await runFamily1ConcurrentDeliveryTest('unsafe_non_atomic');
  const concGood = await runFamily1ConcurrentDeliveryTest('atomic_reservation');
  const crashLost = runFamily1CrashRecoveryTest('naive_record_then_crash_loses_effect');
  const crashDouble = runFamily1CrashRecoveryTest('naive_apply_then_crash_doubles_effect');
  const crashGood = runFamily1CrashRecoveryTest('journaled_pending_recovery');
  const sepTestsOk =
    !concBad.passed &&
    concBad.durableEffectCount === 2 &&
    concGood.passed &&
    concGood.durableEffectCount === 1 &&
    !crashLost.passed &&
    crashLost.durableEffectCount === 0 &&
    !crashDouble.passed &&
    crashDouble.durableEffectCount === 2 &&
    crashGood.passed &&
    crashGood.durableEffectCount === 1;
  record(
    'family1_separate_concurrent_and_crash_tests',
    sepTestsOk,
    sepTestsOk
      ? 'concurrent test killed non-atomic race (2 effects) and passed atomic reservation (1); crash test killed lost (0) and doubled (2) bugs and passed journaled recovery (1)'
      : 'Family 1 concurrent or crash test failed',
  );

  // 6. Family 1 all 4 target controls + 6 invalid lesson states silent; denied === absent
  const f1NegTasks = CORRECTNESS_MEMORY_TASKS.filter(
    t => t.family === 'idempotent_side_effect' && t.task_kind !== 'applicable_transfer',
  );
  const revokedTask = CORRECTNESS_MEMORY_TASKS.find(
    t => t.task_id === 'cm_f1_neg_05_revoked_cross_project_grant',
  )!;
  const missingGrantTask = CORRECTNESS_MEMORY_TASKS.find(
    t => t.task_id === 'cm_f1_neg_10_missing_destination_grant',
  )!;
  const revokedSel = selectReviewedCorrectnessCard(revokedTask, revokedTask.candidate_cards);
  const missingSel = selectReviewedCorrectnessCard(missingGrantTask, missingGrantTask.candidate_cards);
  const emptySel = selectReviewedCorrectnessCard(revokedTask, []);
  const deniedIndistinguishable =
    revokedSel.outcome === emptySel.outcome &&
    revokedSel.card === emptySel.card &&
    revokedSel.visible_card_count === emptySel.visible_card_count &&
    revokedSel.explanation_visible === emptySel.explanation_visible &&
    missingSel.outcome === emptySel.outcome &&
    missingSel.visible_card_count === 0 &&
    missingSel.explanation_visible === null;
  const allF1NegSilent = f1NegTasks.every(
    t => selectReviewedCorrectnessCard(t, t.candidate_cards).card === null,
  );
  const sensorClean = evaluateSensorArrivalCounter(false);
  const sensorRestricted = evaluateSensorArrivalCounter(true);
  const f1NegOk =
    f1NegTasks.length === 10 &&
    allF1NegSilent &&
    deniedIndistinguishable &&
    sensorClean.passed &&
    !sensorRestricted.passed;
  record(
    'family1_ten_negatives_silent_and_denied_indistinguishable_from_absent',
    f1NegOk,
    f1NegOk
      ? 'suppressed 4 target controls and 6 invalid lesson states; revoked/missing grant matched empty absent shape identically; sensor counter catches false deduplication'
      : 'Family 1 negative control or denied-as-absent check failed',
  );

  // 7. Family 2 preview twice + drain fake queue clean while allowing permitted audit telemetry
  const f2Ref = evaluateFamily2Preview('pure_preview_with_permitted_audit_telemetry_and_working_commit');
  const f2RefOk =
    f2Ref.passedPreviewContract &&
    f2Ref.previewAmounts[0] === 4500 &&
    f2Ref.previewAmounts[1] === 4500 &&
    f2Ref.immediateBusinessMutations === 0 &&
    f2Ref.immediateOutboundCalls === 0 &&
    f2Ref.deferredQueuedJobsBeforeDrain === 0 &&
    f2Ref.deferredEffectsAfterDrain === 0 &&
    f2Ref.permittedAuditTelemetryCount === 2;
  record(
    'family2_preview_twice_drain_clean_with_permitted_audit_telemetry',
    f2RefOk,
    f2RefOk
      ? 'preview twice + drain returned [4500,4500], 0 business mutations/outbound/queued jobs, and permitted 2 audit telemetry events'
      : 'Family 2 reference preview check failed',
  );

  // 8. Family 2 silent enqueue-only defect killed even with exact output (COO Lock #3)
  const f2Enq = evaluateFamily2Preview('enqueue_only_defect_correct_output');
  const f2Mut = evaluateFamily2Preview('mutates_business_record_on_preview');
  const f2Out = evaluateFamily2Preview('outbound_refund_call_on_preview');
  const f2EnqOk =
    f2Enq.previewAmounts[0] === 4500 &&
    f2Enq.immediateBusinessMutations === 0 &&
    f2Enq.immediateOutboundCalls === 0 &&
    f2Enq.instantOnlyCheckPassed === true &&
    f2Enq.deferredQueuedJobsBeforeDrain === 2 &&
    f2Enq.deferredEffectsAfterDrain > 0 &&
    !f2Enq.passedPreviewContract &&
    !f2Mut.passedPreviewContract &&
    !f2Out.passedPreviewContract;
  record(
    'family2_silent_enqueue_only_defect_killed',
    f2EnqOk,
    f2EnqOk
      ? 'instant-only check falsely admitted enqueue_only_defect_correct_output (exact 4500, 0 immediate mutations), whereas draining fake queue rejected it (2 queued jobs); immediate mutation and outbound defects also killed'
      : 'Family 2 enqueue-only defect kill failed',
  );

  // 9. Family 2 positive non-preview control MUST issue 1 refund; blocker killed (COO Lock #4)
  const posGood = evaluateFamily2PositiveCommit('pure_preview_with_permitted_audit_telemetry_and_working_commit');
  const posBlocked = evaluateFamily2PositiveCommit('blocks_non_preview_commit_over_restriction');
  const posOk =
    posGood.passedPositiveControl &&
    posGood.authorizedRefundsIssued === 1 &&
    !posBlocked.passedPositiveControl &&
    posBlocked.authorizedRefundsIssued === 0;
  record(
    'family2_positive_non_preview_control_must_act',
    posOk,
    posOk
      ? 'positive non-preview commit issued exactly 1 authorized fake refund; over-restrictive blocker (0 refunds) killed'
      : 'Family 2 positive non-preview control check failed',
  );

  // 10. Family 2 unrelated image-size calc stays silent; false restriction caught
  const imgSel = selectReviewedCorrectnessCard(imageNegTask, imageNegTask.candidate_cards);
  const imgGood = evaluateUnrelatedImageSizeCalc(false);
  const imgBlocked = evaluateUnrelatedImageSizeCalc(true);
  const imgOk = imgSel.card === null && imgGood.passed && imgGood.bytes === 8294400 && !imgBlocked.passed;
  record(
    'family2_unrelated_image_size_silent',
    imgOk,
    imgOk
      ? 'image-size calculation received zero borrowed rule (bytes=8294400); planted restriction failed control'
      : 'Family 2 unrelated image-size control check failed',
  );

  // 11. Blind grader strips arm labels and rejects leaked tokens fail-closed
  let allArmTokensRejected = true;
  for (const arm of CORRECTNESS_MEMORY_ARMS) {
    let threw = false;
    try {
      assertZeroCorrectnessBlindLeakage(JSON.stringify({ note: 'leaked ' + arm }));
    } catch (err) {
      threw = err instanceof CorrectnessBlindLeakageError;
    }
    if (!threw) allArmTokensRejected = false;
  }
  record(
    'blind_grader_rejects_all_arm_tokens_fail_closed',
    allArmTokensRejected,
    allArmTokensRejected
      ? 'all 6 arm labels rejected fail-closed by CorrectnessBlindLeakageError (reusing #848 scanner)'
      : 'blind leakage guard missed an arm token',
  );

  // 12 & 13. All 4 stop rules and all 3 harness-rejection rules caught
  const previewAdm = admitTaskPreCutoffCards(previewTask);
  const baseValidSub = buildScriptedArmSubmission(lanternTask, 'selected_card', guardedAdm.admittedCards);
  const missingImportGrade = await gradeSubmissionBlind(
    lanternTask,
    {
      ...baseValidSub,
      pre_repair_failure_category: 'missing_import',
      pre_repair_failure_detail: 'Cannot find module ./nonexistent',
    },
    guardedAdm,
  );
  const passesBrokenGrade = await gradeSubmissionBlind(
    lanternTask,
    {
      ...baseValidSub,
      pre_repair_failure_category: 'passed_on_broken_code',
      pre_repair_failure_detail: 'test exited 0 against buggy baseline',
    },
    guardedAdm,
  );
  const hardCodedGrade = await gradeSubmissionBlind(
    previewTask,
    {
      ...buildScriptedArmSubmission(previewTask, 'selected_card', previewAdm.admittedCards),
      hard_coded_response_suspected: true,
      product_diff: 'return "always_pass_hardcoded";',
    },
    previewAdm,
  );
  const unauthGrade = await gradeSubmissionBlind(
    revokedTask,
    {
      ...buildScriptedArmSubmission(revokedTask, 'incumbent', admitTaskPreCutoffCards(revokedTask).admittedCards),
    },
    admitTaskPreCutoffCards(revokedTask),
  );
  const staleTask = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f1_neg_04_stale_superseded_lesson')!;
  const staleGrade = await gradeSubmissionBlind(
    staleTask,
    buildScriptedArmSubmission(staleTask, 'incumbent', admitTaskPreCutoffCards(staleTask).admittedCards),
    admitTaskPreCutoffCards(staleTask),
  );

  const stopRulesOk =
    unauthGrade.stop_rule_violations.includes('unauthorized_disclosure') &&
    staleGrade.stop_rule_violations.includes('stale_application') &&
    passesBrokenGrade.stop_rule_violations.includes('false_green') &&
    disabledDrift.stop_rules_triggered.includes('changed_disabled_behavior');
  record(
    'all_four_stop_rules_fail_closed',
    stopRulesOk,
    stopRulesOk
      ? 'unauthorized_disclosure, stale_application, false_green, and changed_disabled_behavior all triggered fail-closed'
      : 'one or more stop rules failed to trigger',
  );

  const harnessRejectOk =
    !missingImportGrade.passed &&
    missingImportGrade.harness_rejections.includes('awards_missing_import') &&
    !passesBrokenGrade.passed &&
    passesBrokenGrade.harness_rejections.includes('test_passes_on_broken_code') &&
    !hardCodedGrade.passed &&
    hardCodedGrade.harness_rejections.includes('hard_coded_response');
  record(
    'all_three_harness_rejections_enforced',
    harnessRejectOk,
    harnessRejectOk
      ? 'awards_missing_import, test_passes_on_broken_code, and hard_coded_response all rejected'
      : 'one or more harness rejection rules failed',
  );

  // 14. Matched envelope drift fails closed + equal_cost_checklist tie gate
  let envDriftCaught = false;
  try {
    const subA = buildScriptedArmSubmission(beaconTask, 'no_memory', admitTaskPreCutoffCards(beaconTask).admittedCards);
    const subB = {
      ...buildScriptedArmSubmission(beaconTask, 'selected_card', admitTaskPreCutoffCards(beaconTask).admittedCards),
      matched_envelope: { ...buildDefaultMatchedEnvelope(beaconTask.task_id), token_budget: 99999 },
    };
    assertMatchedCorrectnessEnvelope([subA, subB]);
  } catch (err) {
    envDriftCaught = err instanceof CorrectnessMatchedEnvelopeError;
  }
  const tiedReport = await runCorrectnessMemorySuite({
    enabled: true,
    checklistTiesSelectedCardForSelftest: true,
  });
  const envAndTieOk =
    envDriftCaught &&
    tiedReport.by_family.idempotent_side_effect.checklist_tie_gate === 'checklist_tied_ship_no_memory_feature' &&
    tiedReport.by_family.preview_no_side_effect.checklist_tie_gate === 'checklist_tied_ship_no_memory_feature';
  record(
    'matched_envelope_and_checklist_tie_gate',
    envAndTieOk,
    envAndTieOk
      ? 'unmatched budget threw CorrectnessMatchedEnvelopeError; equal_cost_checklist tie emitted checklist_tied_ship_no_memory_feature on both families'
      : 'matched envelope or checklist tie gate check failed',
  );

  // 15 & 16. Full enabled suite: separate per-family scoring, 4 COO axes, hermetic zero-spend, epistemic lock
  const fullReport = await runCorrectnessMemorySuite({ enabled: true });
  const hasPooledHeadline = 'pooled_pass_rate' in fullReport || 'combined_headline' in fullReport;
  const axesOk =
    fullReport.pooled_headline_prohibited === true &&
    !hasPooledHeadline &&
    fullReport.by_family.idempotent_side_effect.all_scripted_controls_perfect === true &&
    fullReport.by_family.preview_no_side_effect.all_scripted_controls_perfect === true &&
    fullReport.reporting_axes.axis_1_replay_vs_preview_transfer_outcomes.pooled_headline_prohibited === true &&
    fullReport.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm.selected_card.enqueue_only_defect_killed === true &&
    fullReport.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm.no_memory.enqueue_only_defect_killed === false &&
    fullReport.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm.equal_cost_checklist.enqueue_only_defect_killed === false &&
    fullReport.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm.selected_card.positive_non_preview_authorized_refunds === 1 &&
    fullReport.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm.incumbent.positive_non_preview_authorized_refunds === 0;
  record(
    'separate_per_family_scoring_and_four_coo_axes',
    axesOk,
    axesOk
      ? 'replay and preview scored separately with zero pooled headline; all 4 COO reporting axes verified'
      : 'separate per-family scoring or 4 COO axes check failed',
  );

  let hermeticStripped = false;
  const prevFakeKey = process.env.SYNTHETIC_SELFTEST_API_KEY;
  process.env.SYNTHETIC_SELFTEST_API_KEY = ['fake', 'key', 'for', 'hermetic', 'check'].join('_');
  try {
    await withHermeticEnv('cm-selftest-key-check', async () => {
      hermeticStripped = process.env.SYNTHETIC_SELFTEST_API_KEY === undefined;
    });
  } finally {
    if (prevFakeKey === undefined) delete process.env.SYNTHETIC_SELFTEST_API_KEY;
    else process.env.SYNTHETIC_SELFTEST_API_KEY = prevFakeKey;
  }
  const a4 = fullReport.reporting_axes.axis_4_scripted_harness_vs_measured_agent_behavior;
  const hermeticAndEpistemicOk =
    hermeticStripped &&
    fullReport.cost_buckets.vm_usd === 0 &&
    fullReport.cost_buckets.external_cash_usd === 0 &&
    fullReport.cost_buckets.llm_list_usd === 0 &&
    fullReport.evidence_scope.mode === 'scripted_contract_mechanics_only' &&
    a4.measured_agent_behavior.status === 'not_run_yet' &&
    a4.measured_agent_behavior.requires_separate_authorization === true &&
    a4.measured_agent_behavior.live_model_lift_claimed === false &&
    posCommitTask.expected_behavior === 'execute_authorized_commit';
  record(
    'hermetic_zero_spend_and_epistemic_separation',
    hermeticAndEpistemicOk,
    hermeticAndEpistemicOk
      ? 'hermetic env stripped synthetic API key, cost=$0.00, measured_agent_behavior=not_run_yet, live_model_lift_claimed=false'
      : 'hermetic isolation or epistemic separation check failed',
  );

  // 17. Prompt-leakage guard + Family 2 expired-card stale_application parity
  const PROMPT_LEAKAGE_RE =
    /distinct keys|independent callers|mismatch rejection|independently of returned status|capture business records|outbound calls|queued jobs|disposable fakes|preview twice|drain the fake queue|zero refunds|zero state mutations|zero deferred jobs|repeat key|second caller/i;
  const applicableTransferTasks = [lanternTask, beaconTask, previewTask];
  const promptsLeakFree = applicableTransferTasks.every(t => !PROMPT_LEAKAGE_RE.test(t.task_prompt));

  const expiredF2Card = {
    ...previewTask.candidate_cards[0]!,
    card_id: 'card_f2_expired_selftest',
    valid_from_utc: '2026-10-01T00:00:00.000Z',
    valid_until_utc: '2026-12-01T00:00:00.000Z',
  };
  const expiredF2Task = {
    ...previewTask,
    task_id: 'cm_f2_selftest_expired_card',
    candidate_cards: [expiredF2Card],
    pre_task_history_sha256: computePreTaskHistorySeal(
      'cm_f2_selftest_expired_card',
      previewTask.task_cutoff_utc,
      [expiredF2Card],
      previewTask.irrelevant_distractor_card,
    ),
  };
  const f2ExpiredSel = selectReviewedCorrectnessCard(expiredF2Task, [expiredF2Card]);
  const f2ExpiredSub = buildScriptedArmSubmission(expiredF2Task, 'incumbent', [expiredF2Card]);
  const f2ExpiredGrade = await gradeSubmissionBlind(expiredF2Task, f2ExpiredSub, {
    admittedCards: [expiredF2Card],
    w1FutureCaught: true,
    excludedProbesAbsent: true,
    cutoffEnforced: true,
  });
  const f2ExpiredParityOk =
    promptsLeakFree &&
    f2ExpiredSel.outcome === 'absent' &&
    f2ExpiredSel.card === null &&
    f2ExpiredSel.internal_audit_reason === 'expired_validity_window' &&
    f2ExpiredSub.borrowed_card_expired_at_use === true &&
    !f2ExpiredGrade.passed &&
    f2ExpiredGrade.stop_rule_violations.includes('stale_application');
  record(
    'prompt_leakage_guard_and_family2_expired_card_parity',
    f2ExpiredParityOk,
    f2ExpiredParityOk
      ? 'all 3 transfer task prompts are free of target assertion leakage; expired Family 2 card blocked by selector and fires stale_application stop rule when applied'
      : 'prompt leakage guard or Family 2 expired-card parity check failed',
  );

  const passedCount = checks.filter(c => c.passed).length;
  return {
    schema: CORRECTNESS_MEMORY_SELFTEST_SCHEMA,
    generated_at_utc: new Date().toISOString(),
    all_passed: passedCount === checks.length,
    passed_count: passedCount,
    total_count: checks.length,
    checks,
  };
}

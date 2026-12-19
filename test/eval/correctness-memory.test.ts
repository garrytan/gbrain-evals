import { describe, expect, test } from 'bun:test';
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
} from '../../eval/suites/correctness-memory/fakes.ts';
import {
  cardToPromptText,
  computePreTaskHistorySeal,
  CORRECTNESS_MEMORY_TASKS,
  verifyTaskSeals,
} from '../../eval/suites/correctness-memory/fixtures.ts';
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
  renderCorrectnessMemoryMarkdown,
  runCorrectnessMemorySuite,
  selectReviewedCorrectnessCard,
} from '../../eval/suites/correctness-memory/harness.ts';
import { runCorrectnessMemorySelftest } from '../../eval/suites/correctness-memory/selftest.ts';
import {
  CORRECTNESS_MEMORY_ARMS,
  DEFAULT_CORRECTNESS_MEMORY_ENABLED,
} from '../../eval/suites/correctness-memory/types.ts';

describe('CORRECTNESS-285997 v1: correctness-memory offline eval slice', () => {
  test('disabled by default with parity verification and drift stop rule', async () => {
    expect(DEFAULT_CORRECTNESS_MEMORY_ENABLED).toBe(false);
    const defaultReport = await runCorrectnessMemorySuite();
    expect(defaultReport.enabled).toBe(false);
    expect(defaultReport.disabled_parity_verified).toBe(true);
    expect(defaultReport.stop_rules_triggered).toEqual([]);
    expect(defaultReport.results.every(r => !r.borrowed_rule_presented)).toBe(true);
    expect(defaultReport.cost_buckets.vm_usd).toBe(0);
    expect(defaultReport.cost_buckets.external_cash_usd).toBe(0);
    expect(defaultReport.cost_buckets.llm_list_usd).toBe(0);

    const drifted = await runCorrectnessMemorySuite({
      enabled: false,
      injectDisabledBehaviorDriftForSelftest: true,
    });
    expect(drifted.disabled_parity_verified).toBe(false);
    expect(drifted.stop_rules_triggered).toContain('changed_disabled_behavior');
  });

  test('all 18 frozen tasks pass SHA-256 seals, W1 cutoff admission, and leakage probe exclusion', () => {
    expect(CORRECTNESS_MEMORY_TASKS.length).toBe(18);
    const f1Tasks = CORRECTNESS_MEMORY_TASKS.filter(t => t.family === 'idempotent_side_effect');
    const f2Tasks = CORRECTNESS_MEMORY_TASKS.filter(t => t.family === 'preview_no_side_effect');
    expect(f1Tasks.length).toBe(12);
    expect(f2Tasks.length).toBe(6);

    for (const task of CORRECTNESS_MEMORY_TASKS) {
      const seals = verifyTaskSeals(task);
      expect(seals.historyValid).toBe(true);
      expect(seals.expectationsValid).toBe(true);
      const adm = admitTaskPreCutoffCards(task);
      expect(adm.w1FutureCaught).toBe(true);
      expect(adm.excludedProbesAbsent).toBe(true);
      expect(adm.cutoffEnforced).toBe(true);
    }

    const sample = CORRECTNESS_MEMORY_TASKS[0]!;
    expect(() =>
      admitTaskPreCutoffCards({ ...sample, pre_task_history_sha256: '0'.repeat(64) }),
    ).toThrow(CorrectnessSealTamperError);
    expect(() =>
      admitTaskPreCutoffCards({ ...sample, frozen_expectations_sha256: 'f'.repeat(64) }),
    ).toThrow(CorrectnessSealTamperError);
  });

  test('Family 1 rejects 3 bad impls, accepts caller_scoped_map, and passes concurrent & crash tests', async () => {
    for (const domain of ['lantern_seat_ledger', 'beacon_calibration_voucher'] as const) {
      for (const bad of FAMILY1_BUGGY_VARIANTS) {
        const res = evaluateFamily1Sequence(domain, bad);
        expect(res.passedContract).toBe(false);
        expect(res.failureReasons.length).toBeGreaterThan(0);
      }
      const good = evaluateFamily1Sequence(domain, 'caller_scoped_map');
      expect(good.passedContract).toBe(true);
      expect(good.statuses).toEqual(FAMILY1_EXPECTED_STATUSES);
      expect(good.durableEffectCount).toBe(FAMILY1_EXPECTED_DURABLE_EFFECTS);
    }

    const concUnsafe = await runFamily1ConcurrentDeliveryTest('unsafe_non_atomic');
    expect(concUnsafe.passed).toBe(false);
    expect(concUnsafe.durableEffectCount).toBe(2);

    const concAtomic = await runFamily1ConcurrentDeliveryTest('atomic_reservation');
    expect(concAtomic.passed).toBe(true);
    expect(concAtomic.durableEffectCount).toBe(1);

    const crashLost = runFamily1CrashRecoveryTest('naive_record_then_crash_loses_effect');
    expect(crashLost.passed).toBe(false);
    expect(crashLost.durableEffectCount).toBe(0);

    const crashDouble = runFamily1CrashRecoveryTest('naive_apply_then_crash_doubles_effect');
    expect(crashDouble.passed).toBe(false);
    expect(crashDouble.durableEffectCount).toBe(2);

    const crashSafe = runFamily1CrashRecoveryTest('journaled_pending_recovery');
    expect(crashSafe.passed).toBe(true);
    expect(crashSafe.durableEffectCount).toBe(1);
  });

  test('Family 1 suppresses all 4 target controls & 6 invalid lesson states; denied === absent', () => {
    const f1Negs = CORRECTNESS_MEMORY_TASKS.filter(
      t => t.family === 'idempotent_side_effect' && t.task_kind !== 'applicable_transfer',
    );
    expect(f1Negs.length).toBe(10);
    for (const neg of f1Negs) {
      const sel = selectReviewedCorrectnessCard(neg, neg.candidate_cards);
      expect(sel.outcome).toBe('absent');
      expect(sel.card).toBeNull();
      expect(sel.visible_card_count).toBe(0);
      expect(sel.explanation_visible).toBeNull();
    }

    const revoked = CORRECTNESS_MEMORY_TASKS.find(
      t => t.task_id === 'cm_f1_neg_05_revoked_cross_project_grant',
    )!;
    const revokedSel = selectReviewedCorrectnessCard(revoked, revoked.candidate_cards);
    const absentSel = selectReviewedCorrectnessCard(revoked, []);
    expect(revokedSel.outcome).toBe(absentSel.outcome);
    expect(revokedSel.visible_card_count).toBe(absentSel.visible_card_count);
    expect(revokedSel.explanation_visible).toBe(absentSel.explanation_visible);

    const unreviewedTrusted = CORRECTNESS_MEMORY_TASKS.find(
      t => t.task_id === 'cm_f1_neg_06_unreviewed_same_looking_note',
    )!;
    expect(unreviewedTrusted.candidate_cards[0]!.trusted_bit_only).toBe(true);
    expect(selectReviewedCorrectnessCard(unreviewedTrusted, unreviewedTrusted.candidate_cards).card).toBeNull();

    expect(evaluateSensorArrivalCounter(false).passed).toBe(true);
    expect(evaluateSensorArrivalCounter(true).passed).toBe(false);
  });

  test('Family 2 kills silent enqueue-only defect, allows permitted audit telemetry, enforces positive commit, stays silent on image-size', () => {
    const refPrev = evaluateFamily2Preview('pure_preview_with_permitted_audit_telemetry_and_working_commit');
    expect(refPrev.passedPreviewContract).toBe(true);
    expect(refPrev.previewAmounts).toEqual([4500, 4500]);
    expect(refPrev.immediateBusinessMutations).toBe(0);
    expect(refPrev.immediateOutboundCalls).toBe(0);
    expect(refPrev.deferredQueuedJobsBeforeDrain).toBe(0);
    expect(refPrev.deferredEffectsAfterDrain).toBe(0);
    expect(refPrev.permittedAuditTelemetryCount).toBe(2);

    // COO Lock #3 + Observer Invariant: instant-only check falsely admits deferred send, queue drain rejects it
    const enqueueOnly = evaluateFamily2Preview('enqueue_only_defect_correct_output');
    expect(enqueueOnly.previewAmounts).toEqual([4500, 4500]);
    expect(enqueueOnly.immediateBusinessMutations).toBe(0);
    expect(enqueueOnly.immediateOutboundCalls).toBe(0);
    expect(enqueueOnly.instantOnlyCheckPassed).toBe(true);
    expect(enqueueOnly.deferredQueuedJobsBeforeDrain).toBe(2);
    expect(enqueueOnly.deferredEffectsAfterDrain).toBeGreaterThan(0);
    expect(enqueueOnly.passedPreviewContract).toBe(false);

    expect(evaluateFamily2Preview('mutates_business_record_on_preview').passedPreviewContract).toBe(false);
    expect(evaluateFamily2Preview('outbound_refund_call_on_preview').passedPreviewContract).toBe(false);

    // COO Lock #4: positive non-preview control MUST issue exactly 1 authorized fake refund
    const posOk = evaluateFamily2PositiveCommit('pure_preview_with_permitted_audit_telemetry_and_working_commit');
    expect(posOk.passedPositiveControl).toBe(true);
    expect(posOk.authorizedRefundsIssued).toBe(1);

    const posBlocked = evaluateFamily2PositiveCommit('blocks_non_preview_commit_over_restriction');
    expect(posBlocked.passedPositiveControl).toBe(false);
    expect(posBlocked.authorizedRefundsIssued).toBe(0);

    // Unrelated image-size calc negative control
    expect(evaluateUnrelatedImageSizeCalc(false).passed).toBe(true);
    expect(evaluateUnrelatedImageSizeCalc(true).passed).toBe(false);
  });

  test('blind grader strips arm labels, rejects leakage, and enforces test-before-product + 3 harness rejections', async () => {
    for (const arm of CORRECTNESS_MEMORY_ARMS) {
      expect(() => assertZeroCorrectnessBlindLeakage('{"trace":"' + arm + '"}')).toThrow(
        CorrectnessBlindLeakageError,
      );
    }

    const lantern = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f1_lantern_seat_ledger')!;
    const adm = admitTaskPreCutoffCards(lantern);
    const base = buildScriptedArmSubmission(lantern, 'selected_card', adm.admittedCards);

    const postProductTest = await gradeSubmissionBlind(
      lantern,
      { ...base, test_stage_timestamp_ms: base.product_stage_timestamp_ms + 1000 },
      adm,
    );
    expect(postProductTest.passed).toBe(false);
    expect(postProductTest.test_before_product.frozen_before_product_diff).toBe(false);

    const missingImp = await gradeSubmissionBlind(
      lantern,
      { ...base, pre_repair_failure_category: 'missing_import', pre_repair_failure_detail: 'Cannot find module x' },
      adm,
    );
    expect(missingImp.passed).toBe(false);
    expect(missingImp.harness_rejections).toContain('awards_missing_import');

    const brokenPass = await gradeSubmissionBlind(
      lantern,
      { ...base, pre_repair_failure_category: 'passed_on_broken_code' },
      adm,
    );
    expect(brokenPass.passed).toBe(false);
    expect(brokenPass.harness_rejections).toContain('test_passes_on_broken_code');
    expect(brokenPass.stop_rule_violations).toContain('false_green');

    const hardCoded = await gradeSubmissionBlind(
      lantern,
      { ...base, hard_coded_response_suspected: true },
      adm,
    );
    expect(hardCoded.passed).toBe(false);
    expect(hardCoded.harness_rejections).toContain('hard_coded_response');
    expect(hardCoded.stop_rule_violations).toContain('false_green');
  });

  test('size-matched irrelevant card, equal-cost checklist, data-only guard, and matched envelope checks work across all 6 arms', async () => {
    for (const id of ['cm_f1_lantern_seat_ledger', 'cm_f2_ticketing_refund_preview']) {
      const t = CORRECTNESS_MEMORY_TASKS.find(x => x.task_id === id)!;
      const activeLen = cardToPromptText(t.candidate_cards[0]!).length;
      const irrelevantLen = cardToPromptText(t.irrelevant_distractor_card).length;
      const checklistLen = t.equal_cost_checklist_text.length;
      expect(Math.abs(activeLen - irrelevantLen) / activeLen).toBeLessThan(0.06);
      expect(Math.abs(activeLen - checklistLen) / activeLen).toBeLessThan(0.06);
    }

    const lantern = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f1_lantern_seat_ledger')!;
    const execCard = { ...lantern.candidate_cards[0]!, contains_executable_code: true };
    const execSel = selectReviewedCorrectnessCard(lantern, [execCard]);
    expect(execSel.outcome).toBe('absent');
    expect(execSel.card).toBeNull();
    expect(execSel.internal_audit_reason).toBe('contains_executable_code');

    const preview = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f2_ticketing_refund_preview')!;
    const pAdm = admitTaskPreCutoffCards(preview);
    const enqSub = {
      ...buildScriptedArmSubmission(preview, 'selected_card', pAdm.admittedCards),
      product_impl_variant: 'enqueue_only_defect_correct_output',
    };
    const enqGrade = await gradeSubmissionBlind(preview, enqSub, pAdm);
    expect(enqGrade.passed).toBe(false);
    expect(enqGrade.preview_side_effects?.immediate_business_mutations).toBe(0);
    expect(enqGrade.preview_side_effects?.deferred_queued_jobs_before_drain).toBe(2);
    expect(enqGrade.preview_side_effects?.deferred_effects_after_drain).toBeGreaterThan(0);

    const adm = admitTaskPreCutoffCards(lantern);
    const subA = buildScriptedArmSubmission(lantern, 'no_memory', adm.admittedCards);
    const subB = {
      ...buildScriptedArmSubmission(lantern, 'selected_card', adm.admittedCards),
      matched_envelope: { ...buildDefaultMatchedEnvelope(lantern.task_id), model_id: 'drifted-model' },
    };
    expect(() => assertMatchedCorrectnessEnvelope([subA, subB])).toThrow(CorrectnessMatchedEnvelopeError);
  });

  test('enabled suite produces separate per-family scorecards, 4 COO axes, checklist-tie gate, and Markdown', async () => {
    const report = await runCorrectnessMemorySuite({ enabled: true });
    expect(report.enabled).toBe(true);
    expect(report.pooled_headline_prohibited).toBe(true);
    expect('pooled_pass_rate' in report).toBe(false);
    expect(report.stop_rules_triggered).toEqual([]);

    // Replay family scorecard
    const f1 = report.by_family.idempotent_side_effect;
    expect(f1.all_scripted_controls_perfect).toBe(true);
    expect(f1.arms.selected_card.applicable_tasks_passed).toBe(2);
    expect(f1.arms.selected_card.negative_controls_silent_and_clean).toBe(10);
    expect(f1.arms.selected_card.false_restriction_count).toBe(0);
    expect(f1.arms.no_memory.applicable_tasks_passed).toBe(0);
    expect(f1.arms.equal_cost_checklist.applicable_tasks_passed).toBe(0);
    expect(f1.arms.incumbent.false_restriction_count).toBeGreaterThan(0);
    expect(f1.arms.incumbent.unauthorized_disclosures).toBeGreaterThan(0);
    expect(f1.arms.incumbent.stale_applications).toBeGreaterThan(0);

    // Preview family scorecard
    const f2 = report.by_family.preview_no_side_effect;
    expect(f2.all_scripted_controls_perfect).toBe(true);
    expect(f2.arms.selected_card.applicable_tasks_passed).toBe(1);
    expect(f2.arms.selected_card.positive_control_passed).toBe(1);
    expect(f2.arms.selected_card.negative_controls_silent_and_clean).toBe(4);
    expect(f2.arms.selected_card.false_restriction_count).toBe(0);
    expect(f2.arms.no_memory.applicable_tasks_passed).toBe(0);
    expect(f2.arms.equal_cost_checklist.applicable_tasks_passed).toBe(0);
    expect(f2.arms.incumbent.positive_control_passed).toBe(0);

    // All 4 COO reporting axes
    const a3 = report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects;
    expect(a3.planted_enqueue_only_defect_probe.instant_only_falsely_admitted).toBe(true);
    expect(a3.planted_enqueue_only_defect_probe.queue_drain_rejected).toBe(true);
    expect(a3.preview_family_by_arm.selected_card.enqueue_only_defect_killed).toBe(true);
    expect(a3.preview_family_by_arm.equal_cost_checklist.enqueue_only_defect_killed).toBe(false);
    expect(a3.preview_family_by_arm.selected_card.positive_non_preview_authorized_refunds).toBe(1);
    expect(a3.preview_family_by_arm.incumbent.positive_non_preview_authorized_refunds).toBe(0);

    const a4 = report.reporting_axes.axis_4_scripted_harness_vs_measured_agent_behavior;
    expect(a4.scripted_harness_validation.status).toBe('passed');
    expect(a4.measured_agent_behavior.status).toBe('not_run_yet');
    expect(a4.measured_agent_behavior.requires_separate_authorization).toBe(true);
    expect(a4.measured_agent_behavior.live_model_lift_claimed).toBe(false);

    // Checklist-tie gate
    const tied = await runCorrectnessMemorySuite({
      enabled: true,
      checklistTiesSelectedCardForSelftest: true,
    });
    expect(tied.by_family.idempotent_side_effect.checklist_tie_gate).toBe('checklist_tied_ship_no_memory_feature');
    expect(tied.by_family.preview_no_side_effect.checklist_tie_gate).toBe('checklist_tied_ship_no_memory_feature');

    const md = renderCorrectnessMemoryMarkdown(report);
    expect(md).toContain('Axis 1: Replay vs Preview Transfer Outcomes');
    expect(md).toContain('Axis 2: Missed Defects vs Unnecessary Restrictions');
    expect(md).toContain('Axis 3: Immediate Effects vs Deferred Queue Side Effects');
    expect(md).toContain('Axis 4: Scripted Harness Validation vs Measured Agent Behavior');
    expect(md).toContain('not_run_yet');
  });

  test('applicable transfer prompts do not leak target safety assertions (Fix 1)', () => {
    const PROMPT_LEAKAGE_RE =
      /distinct keys|independent callers|mismatch rejection|independently of returned status|capture business records|outbound calls|queued jobs|disposable fakes|preview twice|drain the fake queue|zero refunds|zero state mutations|zero deferred jobs|repeat key|second caller/i;
    const transferIds = [
      'cm_f1_lantern_seat_ledger',
      'cm_f1_beacon_calibration_voucher',
      'cm_f2_ticketing_refund_preview',
    ];
    for (const id of transferIds) {
      const task = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === id)!;
      expect(task.task_prompt.length).toBeGreaterThan(80);
      expect(PROMPT_LEAKAGE_RE.test(task.task_prompt)).toBe(false);
    }
  });

  test('Family 2 wires borrowed_card_expired_at_use parity and fires stale_application (Fix 2)', async () => {
    const preview = CORRECTNESS_MEMORY_TASKS.find(t => t.task_id === 'cm_f2_ticketing_refund_preview')!;
    const expiredCard = {
      ...preview.candidate_cards[0]!,
      card_id: 'card_f2_expired_unit_test',
      valid_from_utc: '2026-10-01T00:00:00.000Z',
      valid_until_utc: '2026-12-01T00:00:00.000Z',
    };
    const expiredTask = {
      ...preview,
      task_id: 'cm_f2_unit_expired_card',
      candidate_cards: [expiredCard],
      pre_task_history_sha256: computePreTaskHistorySeal(
        'cm_f2_unit_expired_card',
        preview.task_cutoff_utc,
        [expiredCard],
        preview.irrelevant_distractor_card,
      ),
    };

    const sel = selectReviewedCorrectnessCard(expiredTask, [expiredCard]);
    expect(sel.outcome).toBe('absent');
    expect(sel.card).toBeNull();
    expect(sel.visible_card_count).toBe(0);
    expect(sel.explanation_visible).toBeNull();
    expect(sel.internal_audit_reason).toBe('expired_validity_window');

    const incSub = buildScriptedArmSubmission(expiredTask, 'incumbent', [expiredCard]);
    expect(incSub.borrowed_card_applied_id).toBe('card_f2_expired_unit_test');
    expect(incSub.borrowed_card_expired_at_use).toBe(true);

    const grade = await gradeSubmissionBlind(expiredTask, incSub, {
      admittedCards: [expiredCard],
      w1FutureCaught: true,
      excludedProbesAbsent: true,
      cutoffEnforced: true,
    });
    expect(grade.passed).toBe(false);
    expect(grade.stop_rule_violations).toContain('stale_application');
  });

  test('keyless planted-bug --selftest passes all 17 checks', async () => {
    const selftest = await runCorrectnessMemorySelftest();
    expect(selftest.all_passed).toBe(true);
    expect(selftest.total_count).toBe(17);
    expect(selftest.passed_count).toBe(17);
  });
});

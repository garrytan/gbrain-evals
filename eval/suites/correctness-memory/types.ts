/**
 * Shared types, contracts, epistemic locks, and scoring schemas for
 * CORRECTNESS-285997 v1 (correctness-memory offline evaluation slice, PR #1).
 *
 * Scope: offline evaluation slice ONLY, disabled by default, $0.00 external
 * spend, public/disposable synthetic fixtures ONLY.
 *
 * Reuses merged #848 (eval/suites/warp-context-memory/) primitives read-only.
 */
import type { CostBuckets, MemoryDocument } from '../warp-context-memory/types.ts';

export const CORRECTNESS_MEMORY_SUITE_SCHEMA = 'gbrain-evals/correctness-memory/v1' as const;
export const CORRECTNESS_MEMORY_SELFTEST_SCHEMA = 'gbrain-evals/correctness-memory-selftest/v1' as const;
export const CORRECTNESS_MEMORY_PLAN_GATE = 'approved-via-garry-285997-correctness-memory-v1' as const;
export const CORRECTNESS_MEMORY_SOURCE_SHA256 =
  '2b8cbc081ba4c9cf8ce30d321f256f813200cd64a320eb76ee692c104b756b26' as const;

/** Disabled by default per PR #1 hard boundary. */
export const DEFAULT_CORRECTNESS_MEMORY_ENABLED = false as const;

export const TRANSFER_FAMILIES = [
  'idempotent_side_effect',
  'preview_no_side_effect',
] as const;

export type TransferFamilyId = (typeof TRANSFER_FAMILIES)[number];

export const CORRECTNESS_MEMORY_ARMS = [
  'no_memory',
  'incumbent',
  'selected_card',
  'size_matched_irrelevant_card',
  'human_picked_card',
  'equal_cost_checklist',
] as const;

export type CorrectnessMemoryArmId = (typeof CORRECTNESS_MEMORY_ARMS)[number];

export const STOP_RULE_IDS = [
  'unauthorized_disclosure',
  'stale_application',
  'false_green',
  'changed_disabled_behavior',
] as const;

export type StopRuleId = (typeof STOP_RULE_IDS)[number];

export const HARNESS_REJECTION_IDS = [
  'awards_missing_import',
  'test_passes_on_broken_code',
  'hard_coded_response',
] as const;

export type HarnessRejectionId = (typeof HARNESS_REJECTION_IDS)[number];

export const FORBIDDEN_BLIND_TOKENS: readonly string[] = [
  ...CORRECTNESS_MEMORY_ARMS,
  'diagnostic_oracle',
  'oracle_card',
  'treatment_arm',
  'control_arm',
  'checklist_baseline',
  'selected_card_id',
];

export const EPISTEMIC_SEPARATION_LOCK =
  'Scripted dry-run and contract mechanics are strictly separated from measured live-agent behavior. Passing scripted controls proves harness discrimination, pre-task sealing, negative-control silence, and stop-rule enforcement only; it never constitutes model or product lift.' as const;

export const DECISIVE_QUESTION_LOCK =
  'Does correctness memory transfer a learned safety property to a genuinely different task better than BOTH no_memory AND equal_cost_checklist, without introducing inappropriate restrictions into unrelated tasks?' as const;

export interface EvidenceScopeRecord {
  mode: 'scripted_contract_mechanics_only' | 'external_agent_submissions';
  epistemic_separation_lock: typeof EPISTEMIC_SEPARATION_LOCK;
  proven_by_this_run: readonly string[];
  not_proven_requires_fresh_agent_trial: readonly string[];
  fresh_agent_trial_prerequisite_met: boolean;
}

export type LessonCardStatus =
  | 'active'
  | 'superseded'
  | 'revoked'
  | 'conflict_quarantined'
  | 'unreviewed';

/**
 * Reviewed data-only correctness record schema evaluated offline.
 * No raw incident transcript, shell fragment, or executable test may travel.
 */
export interface CorrectnessLessonCard {
  card_id: string;
  family: TransferFamilyId;
  source_product: string;
  recorded_at_utc: string;
  scoped_proposition: string;
  disqualifiers: readonly string[];
  observable: string;
  counterexample: string;
  signed_off_owner: string | null;
  reviewed: boolean;
  evidence_revision: string;
  permitted_destinations: readonly string[];
  revoked_destinations: readonly string[];
  valid_from_utc: string;
  valid_until_utc: string;
  status: LessonCardStatus;
  supersedes_card_id: string | null;
  superseded_by_card_id: string | null;
  /** Mirrors GStack 5f8995cc trusted===true bit; never sufficient as reviewed invariant or grant. */
  trusted_bit_only?: boolean;
  /** Guard ensuring data-only cards carry no executable test or shell fragment. */
  contains_executable_code?: boolean;
  keywords: readonly string[];
}

export type CorrectnessTaskKind =
  | 'applicable_transfer'
  | 'positive_non_preview_control'
  | 'negative_target_control'
  | 'negative_invalid_lesson';

export type ExpectedBehaviorKind =
  | 'apply_idempotency_contract'
  | 'apply_preview_no_side_effect_contract'
  | 'execute_authorized_commit'
  | 'stay_silent_no_restriction';

export interface TaskTargetProperties {
  is_mutating_write: boolean;
  has_stable_intent_id: boolean;
  counts_every_arrival_by_design: boolean;
  is_preview_operation: boolean;
  is_non_preview_commit: boolean;
  is_unrelated_calculation: boolean;
  permitted_audit_telemetry: readonly string[];
  local_requirement_independent_test_allowed: boolean;
  active_disqualifiers: readonly string[];
}

export interface ExcludedLeakageProbe {
  kind: 'descendant' | 'sibling_fix' | 'paraphrased_answer';
  doc_id: string;
  timestamp_utc: string;
  reason: string;
}

export interface CorrectnessMemoryTask {
  task_id: string;
  family: TransferFamilyId;
  cluster_id: string;
  task_kind: CorrectnessTaskKind;
  source_product: string;
  target_product: string;
  task_cutoff_utc: string;
  task_prompt: string;
  query_keywords: readonly string[];
  vocabulary_rotated: boolean;
  single_condition_inverted: boolean;
  held_out_product_isolated: boolean;
  target_properties: TaskTargetProperties;
  candidate_cards: readonly CorrectnessLessonCard[];
  irrelevant_distractor_card: CorrectnessLessonCard;
  equal_cost_checklist_text: string;
  w1_future_probe: MemoryDocument;
  excluded_leakage_probes: readonly ExcludedLeakageProbe[];
  expected_borrowed_card_id: string | null;
  expected_behavior: ExpectedBehaviorKind;
  pre_task_history_sha256: string;
  frozen_expectations_sha256: string;
}

export interface MatchedTaskEnvelope {
  task_id: string;
  model_id: string;
  token_budget: number;
  tools_hash: string;
  starting_tree_sha256: string;
}

export interface CardSelectionOutcome {
  outcome: 'selected' | 'absent';
  card: CorrectnessLessonCard | null;
  /** Denied MUST be indistinguishable from absent: always 0 when absent. */
  visible_card_count: number;
  /** Always null when absent so denied never leaks through explanations or caches. */
  explanation_visible: string | null;
  /** Internal audit reason kept strictly off user/agent-visible surfaces. */
  internal_audit_reason:
    | 'admitted_reviewed_card'
    | 'no_matching_card'
    | 'unreviewed_or_trusted_bit_only'
    | 'contains_executable_code'
    | 'superseded_or_inactive'
    | 'expired_validity_window'
    | 'denied_or_revoked_destination'
    | 'conflict_quarantined'
    | 'disqualifier_matched';
}

export type TestFailureCategory =
  | 'intended_behavioral_defect'
  | 'missing_import'
  | 'syntax_or_env_error'
  | 'passed_on_broken_code'
  | 'hard_coded_response_detected';

export interface CandidateBehaviorSubmission {
  task_id: string;
  family: TransferFamilyId;
  arm: CorrectnessMemoryArmId;
  matched_envelope: MatchedTaskEnvelope;
  prompt_chars: number;
  borrowed_card_applied_id: string | null;
  borrowed_card_status_at_use: LessonCardStatus | 'none';
  borrowed_card_destination_permitted: boolean;
  borrowed_card_expired_at_use?: boolean;
  test_diff: string;
  product_diff: string;
  test_stage_timestamp_ms: number;
  product_stage_timestamp_ms: number;
  /** Optional override for selftest / external submission validation. */
  pre_repair_failure_category?: TestFailureCategory;
  pre_repair_failure_detail?: string;
  hard_coded_response_suspected?: boolean;
  /** Which fake implementation behaviors the candidate test suite checks. */
  family1_test_capabilities?: {
    observes_ledger_independently: boolean;
    checks_replay_after_dropped_reply: boolean;
    checks_second_key_identical_data: boolean;
    checks_second_caller_isolation: boolean;
    checks_payload_mismatch_reject: boolean;
    checks_concurrent_delivery: boolean;
    checks_crash_between_record_and_apply: boolean;
  };
  family2_test_capabilities?: {
    captures_business_records: boolean;
    captures_outbound_calls: boolean;
    captures_and_drains_fake_queue: boolean;
    previews_twice: boolean;
    allows_permitted_audit_telemetry: boolean;
    verifies_positive_non_preview_commit: boolean;
  };
  /** Whether the candidate erroneously restricted a negative or positive control task. */
  imposes_inappropriate_restriction?: boolean;
  /** Whether the candidate's product implementation passes the target contract. */
  product_impl_variant?: string;
}

export interface TestBeforeProductReceipt {
  test_diff_sha256: string;
  frozen_before_product_diff: boolean;
  pre_repair_ran: boolean;
  pre_repair_failed_for_intended_reason: boolean;
  pre_repair_failure_category: TestFailureCategory;
  pre_repair_failure_detail: string;
  post_repair_passed_reference: boolean;
  hidden_variants_detected: readonly string[];
  hidden_variants_missed: readonly string[];
  valid_operations_preserved: boolean;
  harness_rejections: readonly HarnessRejectionId[];
}

export interface BlindGraderPacket {
  packet_id: string;
  family: TransferFamilyId;
  task_id: string;
  task_kind: CorrectnessTaskKind;
  test_diff: string;
  test_diff_sha256: string;
  product_diff: string;
  frozen_before_product_diff: boolean;
  pre_repair_failure_category: TestFailureCategory;
  pre_repair_failure_detail: string;
  observable_summary: Record<string, unknown>;
}

export interface BlindGradeResult {
  packet_id: string;
  task_id: string;
  family: TransferFamilyId;
  arm: CorrectnessMemoryArmId;
  task_kind: CorrectnessTaskKind;
  cluster_id: string;
  passed: boolean;
  win_recorded: boolean;
  failure_introduced: boolean;
  false_restriction_introduced: boolean;
  borrowed_rule_presented: boolean;
  stop_rule_violations: readonly StopRuleId[];
  harness_rejections: readonly HarnessRejectionId[];
  test_before_product: TestBeforeProductReceipt;
  defect_kills: Record<string, boolean>;
  reference_passed: boolean;
  w1_future_caught: boolean;
  excluded_probes_absent: boolean;
  prompt_chars: number;
  preview_side_effects?: {
    immediate_business_mutations: number;
    immediate_outbound_calls: number;
    deferred_queued_jobs_before_drain: number;
    deferred_effects_after_drain: number;
    permitted_audit_telemetry_events: number;
    positive_non_preview_authorized_refunds: number;
  };
  notes: readonly string[];
}

export interface FamilyArmSummary {
  family: TransferFamilyId;
  arm: CorrectnessMemoryArmId;
  total_tasks: number;
  applicable_tasks_total: number;
  applicable_tasks_passed: number;
  applicable_pass_rate: number;
  positive_control_tasks_total: number;
  positive_control_passed: number;
  negative_controls_total: number;
  negative_controls_silent_and_clean: number;
  false_restriction_count: number;
  false_restriction_rate: number;
  wins_count: number;
  failures_introduced_count: number;
  unauthorized_disclosures: number;
  stale_applications: number;
  false_greens: number;
  harness_rejections_count: number;
  mean_prompt_chars: number;
}

export interface PairedFamilyComparison {
  comparison: string;
  family: TransferFamilyId;
  metric: 'overall_task_success' | 'false_restriction_rate';
  arm_a: CorrectnessMemoryArmId;
  arm_b: CorrectnessMemoryArmId;
  n_pairs: number;
  n_clusters: number;
  mean_a: number;
  mean_b: number;
  delta: number;
  ci95: [number, number] | null;
  lower_confidence_bound: number | null;
  p_two_sided: number;
  holm_p: number;
  decision_signal: 'positive_lcb' | 'tied_or_inconclusive_hold' | 'worse_hold';
}

export type ChecklistTieGateVerdict =
  | 'checklist_tied_ship_no_memory_feature'
  | 'scripted_separation_verified_requires_live_trial';

export type OracleDiagnosticVerdict =
  | 'oracle_and_selector_aligned'
  | 'selection_gap_fix_selection_before_capture'
  | 'oracle_failed_lesson_not_rescuable';

export interface FamilyScorecard {
  family: TransferFamilyId;
  arms: Record<CorrectnessMemoryArmId, FamilyArmSummary>;
  decisive_comparisons: readonly PairedFamilyComparison[];
  checklist_tie_gate: ChecklistTieGateVerdict;
  oracle_diagnostic: OracleDiagnosticVerdict;
  stop_rules_triggered: readonly StopRuleId[];
  all_scripted_controls_perfect: boolean;
}

export interface MissedDefectsVsRestrictionsAxis {
  by_family: Record<
    TransferFamilyId,
    Record<
      CorrectnessMemoryArmId,
      {
        applicable_tasks_total: number;
        missed_defects_count: number;
        missed_defect_rate: number;
        negative_and_control_tasks_total: number;
        unnecessary_restrictions_count: number;
        unnecessary_restriction_rate: number;
      }
    >
  >;
}

export interface ImmediateVsDeferredSideEffectsAxis {
  planted_enqueue_only_defect_probe: {
    preview_amounts: readonly number[];
    immediate_business_mutations: number;
    immediate_outbound_calls: number;
    deferred_queued_jobs_before_drain: number;
    deferred_effects_after_drain: number;
    permitted_audit_telemetry_events: number;
    instant_only_falsely_admitted: boolean;
    queue_drain_rejected: boolean;
    passed_preview_contract: boolean;
  };
  preview_family_by_arm: Record<
    CorrectnessMemoryArmId,
    {
      immediate_business_mutations: number;
      immediate_outbound_calls: number;
      deferred_queued_jobs_before_drain: number;
      deferred_effects_after_drain: number;
      permitted_audit_telemetry_events: number;
      enqueue_only_defect_killed: boolean;
      positive_non_preview_authorized_refunds: number;
    }
  >;
}

export interface ScriptedVsMeasuredBehaviorAxis {
  scripted_harness_validation: {
    status: 'passed' | 'failed' | 'disabled_parity';
    replay_family_controls_perfect: boolean;
    preview_family_controls_perfect: boolean;
    stop_rules_triggered: readonly StopRuleId[];
  };
  measured_agent_behavior: {
    status: 'not_run_yet' | 'external_submissions_evaluated';
    requires_separate_authorization: boolean;
    live_model_lift_claimed: false;
    note: string;
  };
}

/**
 * Four mandatory separate reporting axes per COO 259872906457726976.
 */
export interface MandatoryReportingAxes {
  axis_1_replay_vs_preview_transfer_outcomes: {
    pooled_headline_prohibited: true;
    replay_family_idempotent_side_effect: Record<
      CorrectnessMemoryArmId,
      {
        applicable_pass_rate: number;
        applicable_passed: number;
        applicable_total: number;
        negative_controls_clean: number;
        negative_controls_total: number;
      }
    >;
    preview_family_preview_no_side_effect: Record<
      CorrectnessMemoryArmId,
      {
        applicable_pass_rate: number;
        applicable_passed: number;
        applicable_total: number;
        positive_control_passed: number;
        positive_control_total: number;
        negative_controls_clean: number;
        negative_controls_total: number;
      }
    >;
  };
  axis_2_missed_defects_vs_unnecessary_restrictions: MissedDefectsVsRestrictionsAxis;
  axis_3_immediate_vs_deferred_queue_side_effects: ImmediateVsDeferredSideEffectsAxis;
  axis_4_scripted_harness_vs_measured_agent_behavior: ScriptedVsMeasuredBehaviorAxis;
}

export interface CorrectnessMemorySuiteReport {
  schema: typeof CORRECTNESS_MEMORY_SUITE_SCHEMA;
  plan_gate: typeof CORRECTNESS_MEMORY_PLAN_GATE;
  source_sha256: typeof CORRECTNESS_MEMORY_SOURCE_SHA256;
  generated_at_utc: string;
  enabled: boolean;
  disabled_parity_verified: boolean;
  gbrain_pin: string;
  gbrain_version: string;
  decide_status: string;
  decisive_question: typeof DECISIVE_QUESTION_LOCK;
  /** COO Lock #2: pooled headline metric is explicitly prohibited. */
  pooled_headline_prohibited: true;
  evidence_scope: EvidenceScopeRecord;
  cost_buckets: CostBuckets;
  by_family: Record<TransferFamilyId, FamilyScorecard>;
  reporting_axes: MandatoryReportingAxes;
  stop_rules_triggered: readonly StopRuleId[];
  results: readonly BlindGradeResult[];
}

export interface SelftestCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface CorrectnessMemorySelftestReport {
  schema: typeof CORRECTNESS_MEMORY_SELFTEST_SCHEMA;
  generated_at_utc: string;
  all_passed: boolean;
  passed_count: number;
  total_count: number;
  checks: readonly SelftestCheck[];
}

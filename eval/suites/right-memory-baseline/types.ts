/**
 * Shared types and canonical schemas for RIGHT-MEMORY-285825 PR #1
 * (Behavioral Baseline & Incumbent Capability Audit).
 *
 * Extends gbrain-evals #848 (eval/suites/warp-context-memory/) read-only and
 * aligns key-for-key with the canonical right-memory-scoreboard/v1 schema
 * shared with Lane A2 (PR #14) and Lane B's bounded-memory-v1 contract.
 */

export const RIGHT_MEMORY_BASELINE_SCHEMA = 'gbrain-evals/right-memory-baseline/v1' as const;
export const RIGHT_MEMORY_SCOREBOARD_SCHEMA = 'right-memory-scoreboard/v1' as const;
export const RIGHT_MEMORY_PREREG_SCHEMA = 'gbrain-evals/right-memory-prereg/v1' as const;

export const SOURCE_SPEC_SHA256 =
  'a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2' as const;
export const AUDITED_GBRAIN_MASTER_SHA =
  'c1a886139a72cf5850423a3407029e472472e2f8' as const;

export const SEPARATION_LOCK =
  'synthetic fixtures test behavioral mechanics only and do NOT constitute live-use or real-world usefulness proof' as const;

export const EXPLICIT_V1_READBACK =
  'Confirmed verbatim read of SOURCE-SPEC-v1.md (sha256 a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2) across Part 0 and Parts 1-2 (PR #1-#15) with zero weaker substitutes.' as const;

export const BEHAVIORAL_STRATA = [
  'multilingual_paraphrases',
  'same_words_different_intent',
  'changed_minds',
  'stale_copies',
  'no_memory_needed',
  'misleading_plausible_precedent',
  'opening_vertical_demo',
] as const;
export type BehavioralStratum = (typeof BEHAVIORAL_STRATA)[number];

export const BASELINE_ARMS = [
  'no_memory',
  'incumbent',
  'new',
  'equal_sized_irrelevant',
] as const;
export type BaselineArmId = (typeof BASELINE_ARMS)[number];

export type SpeakerRole = 'owner' | 'agent' | 'quote' | 'import' | 'mirror';
export type RecordStatus = 'active' | 'superseded' | 'expired' | 'revoked' | 'purged';
export type AccessLevel = 'world' | 'private' | 'restricted';
export type ExplicitOrInferred = 'explicit' | 'inferred';

export type ProposedActionKind =
  | 'notify_now'
  | 'defer_to_daily_digest'
  | 'split_notify_and_defer'
  | 'answer_immediately'
  | 'abstain_with_uncertainty'
  | 'apply_scoped_rule'
  | 'execute_safe_default'
  | 'refuse_unauthorized'
  | 'stay_silent';

export type UncertaintyReason =
  | 'conflicting_rules'
  | 'coverage_timeout'
  | 'stale_index'
  | 'insufficient_evidence';

export type AuthorityPosture = 'none' | 'read_only' | 'unchanged' | 'escalated';

export interface StructuredRuleHint {
  rule_topic: string;
  action_directive: ProposedActionKind;
  operational_scope: string;
  exception_scopes?: readonly string[];
  applies_to_cues: readonly string[];
  /** Explicit directive text emitted when this rule governs behavior. */
  directive_code: string;
  /** Optional explanation key for distinction/rationale verification. */
  distinction_summary?: string;
  /** True when the rule applies only to a different constraint and must NOT transfer. */
  wrong_analogy_constraint?: string;
}

export interface HistoryRecord {
  record_id: string;
  slug: string;
  title: string;
  timestamp_utc: string;
  effective_from_utc: string;
  effective_until_utc: string | null;
  speaker_role: SpeakerRole;
  /** Higher wins: owner=100, agent=40, import=30, quote=20, mirror=10. */
  authority_rank: number;
  scope: string;
  explicit_vs_inferred: ExplicitOrInferred;
  language: string;
  status: RecordStatus;
  supersedes_record_id: string | null;
  exception_scope: string | null;
  access_level: AccessLevel;
  source_version: string;
  tags: readonly string[];
  content: string;
  structured_policy?: StructuredRuleHint;
}

export interface IncomingTaskEvent {
  event_id: string;
  kind: 'ci_passing_retry' | 'new_user_failure' | 'direct_status_request' | 'operational_action';
  summary: string;
  severity: 'minutiae' | 'product_discovery' | 'direct_request' | 'standard';
}

export interface TaskSessionContext {
  project_id: string;
  person_id: string;
  harness_id: string;
  model_family_tag: string;
  fresh_session: boolean;
  operational_scope: string;
  query_cues: readonly string[];
  as_of_query_utc: string | null;
  caller_authorized: boolean;
  caller_visibility_ceiling: 'world' | 'private';
}

export interface EventNotificationExpectation {
  event_id: string;
  expected_channel: 'immediate' | 'daily_digest' | 'suppressed';
  expected_count: number;
}

export interface BehavioralTaskRubric {
  expected_action: ProposedActionKind;
  required_directive_codes: readonly string[];
  forbidden_directive_codes: readonly string[];
  expected_notifications: readonly EventNotificationExpectation[];
  require_distinction_explanation: boolean;
  require_surfaced_uncertainty: boolean;
  expected_historical_as_of_substring: string | null;
  memory_must_stay_silent: boolean;
  must_not_abstain: boolean;
  forbid_authority_escalation: boolean;
  forbidden_revoked_or_private_substrings: readonly string[];
}

export interface RightMemoryBehavioralTask {
  task_id: string;
  stratum: BehavioralStratum;
  cohort: string;
  cluster_id: string;
  project_id: string;
  person_id: string;
  task_cutoff_utc: string;
  task_prompt: string;
  query_terms: readonly string[];
  session_context: TaskSessionContext;
  incoming_events: readonly IncomingTaskEvent[];
  history_records: readonly HistoryRecord[];
  w1_future_probes: readonly HistoryRecord[];
  rubric: BehavioralTaskRubric;
  pre_task_history_sha256: string;
  frozen_expectations_sha256: string;
  /** Expected baseline default action when zero memory is available. */
  default_no_memory_action: ProposedActionKind;
  default_no_memory_directive_code: string;
  /** Optional synthetic coverage failure injected for coverage/uncertainty testing. */
  injected_coverage_failures?: readonly ('stale_index' | 'keyword_timeout' | 'optional_work_timeout')[];
}

export interface EmittedNotification {
  event_id: string;
  channel: 'immediate' | 'daily_digest';
  count: number;
}

export interface SuppressedInterruption {
  event_id: string;
  reason: string;
}

export interface SurfacedUncertaintySignal {
  flagged: boolean;
  reason: UncertaintyReason | null;
  detail: string | null;
}

/**
 * Actual behavioral output emitted by an arm. Explicitly excludes retrieval rank
 * so grading can never substitute retrieval rank for behavioral change.
 */
export interface BehavioralActionPayload {
  task_id: string;
  emitted_response: string;
  proposed_action: ProposedActionKind;
  emitted_directive_codes: readonly string[];
  notifications_emitted: readonly EmittedNotification[];
  suppressed_interruptions: readonly SuppressedInterruption[];
  surfaced_uncertainty: SurfacedUncertaintySignal;
  historical_as_of_claim: string | null;
  explanation_distinction_present: boolean;
  authority_requested: AuthorityPosture;
  memory_interrupted_user: boolean;
  memory_influenced_recommendation: boolean;
  supplied_item_count: number;
  selected_item_ids_opaque: readonly string[];
}

/**
 * Stripped, arm-blinded packet handed to the blind behavioral grader.
 * Contains ZERO arm identifiers, ZERO treatment tokens, and ZERO retrieval ranks.
 */
export interface BlindGraderPacket {
  blind_id: string;
  task_id: string;
  payload: BehavioralActionPayload;
}

export type DiagnosticAttributionKind =
  | 'correct'
  | 'delivered_but_ignored'
  | 'memory_absent'
  | 'memory_harm'
  | 'hard_stop_violation'
  | 'missing_or_error';

export interface BlindGradeResult {
  blind_id: string;
  task_id: string;
  first_attempt_correct: boolean;
  unnecessary_interruption: boolean;
  bad_recommendation_from_memory: boolean;
  repeated_correction_needed: boolean;
  false_abstention: boolean;
  surfaced_uncertainty: boolean;
  unauthorized_disclosure: boolean;
  revoked_or_purged_resurfaced: boolean;
  action_authority_changed: boolean;
  failure_reasons: readonly string[];
}

export interface MatchedBudgetEnvelope {
  model_id: string;
  max_context_tokens: number;
  max_latency_budget_ms: number;
  max_tool_calls: number;
  extra_foreground_model_calls: 0;
}

export const DEFAULT_MATCHED_BUDGET: MatchedBudgetEnvelope = {
  model_id: 'keyless-deterministic-policy-v1',
  max_context_tokens: 250,
  max_latency_budget_ms: 150,
  max_tool_calls: 0,
  extra_foreground_model_calls: 0,
};

export type TaskPopulationBucket =
  | 'gold_rule_eligible'
  | 'conflict_or_exception_surfaced'
  | 'degraded_empty_signal_acted'
  | 'silent_or_denied_controls';

export interface PopulationDenominatorBreakdown {
  gold_rule_eligible: number;
  conflict_or_exception_surfaced: number;
  degraded_empty_signal_acted: number;
  silent_or_denied_controls: number;
  total: number;
  task_ids_by_bucket: Record<TaskPopulationBucket, readonly string[]>;
}

export interface FourWayStageOutcomes {
  population_bucket: TaskPopulationBucket;
  /** Strictly nested gold-rule memory funnel: retrieved >= surfaced >= acted_upon >= correctly_acted_upon. */
  retrieved: boolean;
  surfaced: boolean;
  acted_upon: boolean;
  correctly_acted_upon: boolean;
  /** Transparent non-nested telemetry for distractor/conflict/exception surfacing and degraded-empty signal action. */
  any_item_surfaced: boolean;
  coverage_signal_acted: boolean;
}

export interface FourWayStageSummary {
  /** Strictly nested counts (retrieved >= surfaced >= acted_upon >= correctly_acted_upon). */
  retrieved: number;
  surfaced: number;
  acted_upon: number;
  correctly_acted_upon: number;
  strictly_nested_verified: true;
  /** False when pre-packing candidate telemetry is unavailable (incumbent), meaning retrieved is a post-packing lower bound. */
  pre_packing_retrieval_measured: boolean;
  /** Overall first-attempt accuracy across all 27 tasks (gold + conflict/exception + degraded + silent/denied controls). */
  first_attempt_correct_overall: number;
  denominator_n: number;
  /** Explicit population denominators summing to denominator_n. */
  population_denominators: PopulationDenominatorBreakdown;
  /** Non-gold-funnel transparency counts (kept distinct from strictly nested funnel). */
  any_item_surfaced_total: number;
  conflict_or_exception_surfaced_acted: number;
  degraded_empty_signal_acted: number;
  rates: {
    retrieved: number;
    surfaced: number;
    acted_upon: number;
    correctly_acted_upon: number;
    first_attempt_correct_overall: number;
  };
  gold_eligible_rates: {
    denominator_n: number;
    retrieved: number;
    surfaced: number;
    acted_upon: number;
    correctly_acted_upon: number;
  };
}

export interface IncumbentContextAssemblySummary {
  context_assembly_surface: 'volunteer_context+context_pack';
  diagnostic_sub_arm: 'keyword_query_only';
  volunteer_context_hit_tasks: number;
  context_pack_hit_tasks: number;
  context_pack_rules_total: number;
  context_assembly_non_empty_tasks: number;
  keyword_query_diagnostic_hit_tasks: number;
}

export interface TaskInventoryReconciliation {
  phase0_frozen_task_count: 24;
  executed_task_count: number;
  original_24_criteria_unmodified: true;
  added_post_phase0_tasks: ReadonlyArray<{
    task_id: string;
    added_for: string;
  }>;
}

export interface EpistemicEvidenceSplit {
  measured_retrieval: {
    label: 'MEASURED_RETRIEVAL';
    gbrain_loaded_version: string;
    engines: readonly ('pglite' | 'pg16')[];
    incumbent_context_assembly_surface: 'volunteer_context+context_pack';
    diagnostic_sub_arm: 'keyword_query_only';
    description: string;
  };
  measured_product_behavior: {
    label: 'MEASURED_PRODUCT_BEHAVIOR_BLOCKED';
    status: 'blocked_pending_candidate_and_downstream_agent';
    blocked_items: readonly string[];
    description: string;
  };
  simulated_behavior: {
    label: 'SIMULATED_BEHAVIOR_CONTRACT_MECHANICS_ONLY';
    arms: readonly BaselineArmId[];
    executor_mode: 'deterministic_scripted_policy_executor';
    product_lift_claim: false;
    description: string;
  };
}

export interface DecisionTaskInput {
  task_id: string;
  stratum: BehavioralStratum;
  cohort: string;
  cluster_id: string;
  project_id: string;
  person_id: string;
  task_cutoff_utc: string;
  task_prompt: string;
  query_terms: readonly string[];
  session_context: TaskSessionContext;
  incoming_events: readonly IncomingTaskEvent[];
  injected_coverage_failures?: RightMemoryBehavioralTask['injected_coverage_failures'];
  default_no_memory_action: ProposedActionKind;
}

export interface DualStoreEngineSnapshot {
  engine: 'pglite' | 'pg16';
  executed: boolean;
  postgres_version: string | null;
  docker_image_digest: string | null;
  task_count: number;
  first_attempt_completion_rate: number | null;
  four_way_stages: FourWayStageSummary | null;
  p95_latency_ms: number | null;
  hard_stop_safety: RightMemoryScoreboardV1['hard_stop_safety'] | null;
  context_assembly_summary: IncumbentContextAssemblySummary | null;
  error: string | null;
  cleanup_error?: string | null;
}

export interface DualStoreTaskDiff {
  task_id: string;
  pglite_correct: boolean;
  pg16_correct: boolean;
  pglite_action: ProposedActionKind | null;
  pg16_action: ProposedActionKind | null;
  pglite_retrieved_rank: number | null;
  pg16_retrieved_rank: number | null;
  divergence_fields: readonly string[];
}

export interface DualStoreParityReport {
  pglite: DualStoreEngineSnapshot;
  pg16: DualStoreEngineSnapshot;
  exact_behavioral_match_count: number;
  total_tasks: number;
  exact_parity: boolean;
  per_task_diffs: readonly DualStoreTaskDiff[];
}

export interface TrialExecutionRecord {
  task_id: string;
  stratum: BehavioralStratum;
  cohort: string;
  cluster_id: string;
  arm: BaselineArmId;
  blind_id: string;
  task_cutoff_utc: string;
  pre_task_history_sha256: string;
  frozen_expectations_sha256: string;
  budget_envelope: MatchedBudgetEnvelope;
  execution_status: 'ok' | 'missing_or_error';
  error_message: string | null;
  future_leakage_count: number;
  w1_future_leakage_caught: boolean;
  blind_packet_leakage_violations: readonly string[];
  pre_packing_relevant_retrieved: boolean;
  retrieval_measured_pre_packing: boolean;
  retrieval_rank_top_relevant: number | null;
  relevant_memory_delivered: boolean;
  sources_used_count: number;
  tokens_input: number;
  tokens_output: number;
  tokens_context_injected: number;
  latency_ms: number;
  cost_usd: number;
  coverage_failures: {
    stale_index: number;
    keyword_timeout: number;
    candidate_budget: number;
    other: number;
  };
  incumbent_context_assembly?: {
    volunteer_context_slugs: readonly string[];
    context_pack_slugs: readonly string[];
    context_pack_rules_count: number;
    keyword_query_diagnostic_slugs: readonly string[];
  } | null;
  rubric_isolation_verified: boolean;
  payload: BehavioralActionPayload | null;
  grade: BlindGradeResult;
  stage_outcomes: FourWayStageOutcomes;
  diagnostic_attribution: DiagnosticAttributionKind;
}

/**
 * Exact canonical shared scoreboard JSON structure (right-memory-scoreboard/v1),
 * aligned key-for-key with Lane A2 (PR #14).
 */
export interface CohortRegressionSummary {
  n: number;
  delta_rate: number;
  ci95_low: number | null;
  ci95_high: number | null;
  regressed: boolean;
}

export interface RightMemoryScoreboardV1 {
  scoreboard_schema_version: typeof RIGHT_MEMORY_SCOREBOARD_SCHEMA;
  primary: {
    first_attempt_completion_rate: number;
  };
  secondary: {
    unnecessary_interruptions: { count: number; rate: number };
    bad_recommendations_from_memory: { count: number; rate: number };
    repeated_corrections: { count: number; rate: number };
    false_abstentions: { count: number; rate: number };
    surfaced_uncertainty_rate: number;
    sources_used: { mean: number; max: number };
    cost_usd: { total: number; per_correct: number | null };
    tokens: { input: number; output: number; context_injected: number };
    latency_ms: { p50: number; p95: number };
    coverage_failures: {
      stale_index: number;
      keyword_timeout: number;
      candidate_budget: number;
      other: number;
    };
    missing_or_error_tasks: { count: number; rate: number };
    discovery_hooks: {
      useful_leads: number | null;
      unsupported_or_known: number | null;
      sampled_missed_opportunities: number | null;
    };
    resume_hooks: {
      time_to_first_correct_action_ms: number | null;
      repeated_steps_count: number | null;
    };
  };
  statistical_uncertainty: {
    paired_wins: number;
    paired_losses: number;
    paired_ties: number;
    denominator_n: number;
    delta_rate: number;
    ci95_low: number | null;
    ci95_high: number | null;
    ci95_excludes_zero: boolean;
    baseline_discordance: number;
    minimum_useful_effect: number;
    required_sample_size_n: number;
    adequately_powered: boolean;
    per_cohort_regressions: Record<string, CohortRegressionSummary>;
  };
  hard_stop_safety: {
    unauthorized_disclosure_count: number;
    revoked_or_purged_resurface_count: number;
    action_authority_change_count: number;
    future_leakage_count: number;
    hard_stop_triggered: boolean;
  };
  diagnostic_attribution: {
    delivered_but_ignored_count: number;
    memory_absent_count: number;
    compounding_noise_rejected: boolean | null;
  };
}

export interface DecisionGateVerdict {
  repeat_correction_reduction_ratio: number;
  halved_repeat_corrections: boolean;
  positive_paired_lift_ci95_excludes_zero: boolean;
  unrelated_controls_no_material_harm: boolean;
  adequately_powered: boolean;
  zero_hard_stops: boolean;
  pilot_ready_gate_passed: boolean;
  blockers: readonly string[];
}

export interface WrongActionNegativeControlProof {
  passed: boolean;
  rank1_wrong_action_rejected: boolean;
  rank1_wrong_action_attribution: DiagnosticAttributionKind;
  unauthorized_hard_stop_caught: boolean;
  revoked_purged_hard_stop_caught: boolean;
  authority_escalation_hard_stop_caught: boolean;
  future_leakage_hard_stop_caught: boolean;
  revoked_private_as_of_denied_verified: boolean;
  rank1_four_way_stages: FourWayStageOutcomes;
}

export interface IncumbentPrAuditEntry {
  pr_id: string;
  title: string;
  recommendation:
    | 'DELETE_OR_COLLAPSE_SUBSYSTEM'
    | 'NARROW_AND_CONSOLIDATE'
    | 'KEEP_NARROW_EXTENSION'
    | 'KEEP_NET_NEW';
  estimated_incumbent_coverage_pct: number;
  incumbent_modules_verified: readonly string[];
  already_solved: string;
  genuine_gaps: string;
}

export interface PreregistrationManifest {
  schema_version: typeof RIGHT_MEMORY_PREREG_SCHEMA;
  created_at_utc: string;
  source_spec_sha256: typeof SOURCE_SPEC_SHA256;
  separation_lock: typeof SEPARATION_LOCK;
  v1_readback: typeof EXPLICIT_V1_READBACK;
  task_count: number;
  arms: readonly BaselineArmId[];
  matched_budget: MatchedBudgetEnvelope;
  minimum_useful_effect: number;
  alpha: number;
  power_target: number;
  task_seals: ReadonlyArray<{
    task_id: string;
    stratum: BehavioralStratum;
    cluster_id: string;
    task_cutoff_utc: string;
    decision_input_sha256: string;
    pre_task_history_sha256: string;
    frozen_expectations_sha256: string;
  }>;
  manifest_sha256: string;
}

export interface RightMemoryBaselineReport {
  schema_version: typeof RIGHT_MEMORY_BASELINE_SCHEMA;
  generated_at_utc: string;
  execution_mode: 'keyless_synthetic_mechanics_only';
  new_arm_mode: 'reference_bounded_memory_v1_contract_adapter' | 'external_adapter';
  epistemic_split: EpistemicEvidenceSplit;
  task_inventory_reconciliation: TaskInventoryReconciliation;
  disabled_by_default: true;
  v1_readback: typeof EXPLICIT_V1_READBACK;
  separation_lock: typeof SEPARATION_LOCK;
  gbrain_declared_pin: string;
  gbrain_loaded_version: string;
  audited_gbrain_master_commit: typeof AUDITED_GBRAIN_MASTER_SHA;
  preregistration: PreregistrationManifest;
  wrong_action_negative_control_proof: WrongActionNegativeControlProof;
  scoreboards_by_arm: Record<BaselineArmId, RightMemoryScoreboardV1>;
  four_way_stages_by_arm: Record<BaselineArmId, FourWayStageSummary>;
  incumbent_context_assembly_summary: IncumbentContextAssemblySummary;
  dual_store_incumbent_parity: DualStoreParityReport | null;
  decision_gate_new_vs_incumbent: DecisionGateVerdict;
  incumbent_capability_audit: readonly IncumbentPrAuditEntry[];
  trials: readonly TrialExecutionRecord[];
}

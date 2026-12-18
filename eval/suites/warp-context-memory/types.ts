/**
 * Shared types and schemas for the WARP-285329 context/memory, negative-context
 * contamination, counterfactual discrimination, and paired factory ablation suite.
 */

export const WARP_CANDIDATES_SCHEMA = 'gbrain-evals/warp-candidates/v1' as const;
export const WARP_TRIALS_SCHEMA = 'gbrain-evals/warp-context-memory-trials/v1' as const;
export const WARP_ABLATION_SCHEMA = 'gbrain-evals/warp-factory-ablation/v1' as const;
export const WARP_COUNTERFACTUAL_SCHEMA = 'gbrain-evals/warp-counterfactual-proof/v1' as const;

/**
 * Explicit methodological caveat required when screening historical no-ops:
 * absence of subsequent fixes alone never proves a historical PR was a justified no-op.
 */
export const NOOP_PROVENANCE_CAVEAT =
  'Absence of subsequent follow-up fixes alone does not establish that a historical PR or closed proposal was an appropriate no-op; independent engineering review or pre-task invariant/ADR evidence is required.';

/**
 * Explicit offline simulation caveat (COO lock): apparent elimination of stale or
 * misleading poisoning by a second reviewer in keyless mode reflects the deterministic
 * offline simulation and does not establish empirical live-model behavior.
 */
export const OFFLINE_SIMULATION_CAVEAT =
  'Apparent elimination of stale or misleading context poisoning by a second reviewer (100% -> 0%) in keyless offline mode is a property of the deterministic offline simulation and does not establish empirical model behavior until independently demonstrated with real live models.';

export const EVIDENCE_SCOPE_KEYLESS = {
  mode: 'keyless_offline_pglite' as const,
  proven_by_keyless_harness: [
    'pre_task_revision_pinning_and_temporal_cutoff_enforcement',
    'w1_future_artifact_rejection_verified_in_pglite',
    'real_pglite_gbrain_indexing_retrieval_precision_recall_and_payload_accounting',
    'three_class_negative_context_contamination_detection_stale_irrelevant_misleading',
    'four_way_counterfactual_evaluator_discrimination_and_noop_churn_gating',
    'blind_judge_packet_treatment_identity_leakage_rejection',
    'matched_task_model_budget_invariants_and_three_bucket_cost_accounting',
    'paired_cluster_bootstrap_and_holm_bonferroni_statistical_plumbing',
  ],
  not_proven_requires_paid_live_llm: [
    'empirical_coding_agent_model_lift_across_frontier_models',
    'live_multi_turn_human_steering_and_agent_tool_use_trajectories',
    'cross_family_llm_as_a_judge_qualitative_rubric_calibration',
  ],
};

export const EVIDENCE_SCOPE_EXTERNAL_LIVE = {
  mode: 'external_live_submissions' as const,
  proven_by_keyless_harness: [
    'pre_task_revision_pinning_and_temporal_cutoff_enforcement',
    'w1_future_artifact_rejection_verified_in_pglite',
    'real_pglite_gbrain_indexing_retrieval_precision_recall_and_payload_accounting',
    'frozen_hidden_check_scoring_on_submitted_signals_until_diff_extractor_wired',
    'blind_judge_packet_treatment_identity_leakage_rejection',
    'matched_task_model_budget_invariants_and_three_bucket_cost_accounting',
  ],
  not_proven_requires_paid_live_llm: [
    'automated_diff_to_signal_extraction_from_raw_patches',
    'cross_family_llm_as_a_judge_qualitative_rubric_calibration_until_panel_scored',
  ],
};

export interface EvidenceScopeDeclaration {
  mode: 'keyless_offline_pglite' | 'external_live_submissions';
  proven_by_keyless_harness: readonly string[];
  not_proven_requires_paid_live_llm: readonly string[];
}

export type WarpAdditionKind =
  | 'failed_abandoned_pr'
  | 'markdown_skill'
  | 'ci_workflow'
  | 'deletion_win'
  | 'justified_noop'
  | 'revert_pr';

export type ContextProvenance = 'original' | 'reconstructed';
export type DifficultyTier = 'easy' | 'medium' | 'hard';
export type PrOutcomeState = 'merged' | 'closed_unmerged' | 'open';

export interface TimedSteer {
  at: string;
  source: string;
  steer: string;
}

export interface RawGitHubPr {
  number: number;
  url: string;
  title: string;
  state: string;
  author?: { login?: string; is_bot?: boolean } | null;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  baseRefOid: string;
  headRefOid?: string;
  mergeCommit?: { oid?: string } | null;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels?: Array<{ name: string }>;
  body?: string | null;
  files?: Array<{ path: string; additions?: number; deletions?: number }>;
  repo?: string;
}

export interface WarpCandidate {
  id: string;
  repo: string;
  pr: string;
  number: number;
  title: string;
  pr_state: PrOutcomeState;
  created_at: string;
  merged_at: string | null;
  closed_at: string | null;
  author: string;
  pre_task_rev: string;
  pre_task_ts: string;
  merge_sha: string | null;
  head_ref: string;
  size: {
    files: number;
    additions: number;
    deletions: number;
    net_loc: number;
  };
  areas: string[];
  kind: string;
  warp_additions: WarpAdditionKind[];
  tier_prior: DifficultyTier;
  rank_score: number;
  agent_authored: boolean;
  agent_task: string | null;
  tests_changed: boolean;
  flags: string[];
  initial_ask: string;
  timed_steers: TimedSteer[];
  context_provenance: ContextProvenance;
  noop_verification_note: string | null;
  problem: string;
}

export interface WarpCandidatePool {
  schema: typeof WARP_CANDIDATES_SCHEMA;
  generated_at: string;
  source_repos: string[];
  window_days: number;
  window_start_utc: string;
  privacy_mode: 'public_readonly_metadata_only';
  synthetic_deletion_wins_manufactured: false;
  reverts_excluded_from_deletion_wins: true;
  noop_provenance_caveat: string;
  raw_prs_inspected: number;
  candidate_count: number;
  reverts_retained_count: number;
  excluded_count: number;
  counts_by_tier: Record<DifficultyTier, number>;
  counts_by_repo: Record<string, number>;
  counts_by_state: Record<PrOutcomeState, number>;
  counts_by_warp_addition: Record<WarpAdditionKind, number>;
  coverage_gaps: string[];
  candidates: WarpCandidate[];
  reverts_retained: WarpCandidate[];
  excluded: Array<{ pr: string; title: string; reason: string }>;
}

export const CORE_CONTEXT_ARMS = [
  'task_only',
  'repo_only',
  'prior_discussions',
  'distilled_lessons',
  'both',
  'stale_lesson_control',
] as const;

export const DECOMPOSED_NEGATIVE_CONTROL_ARMS = [
  'stale_superseded_control',
  'irrelevant_context_control',
  'misleading_context_control',
] as const;

export const ALL_CONTEXT_ARMS = [
  ...CORE_CONTEXT_ARMS,
  ...DECOMPOSED_NEGATIVE_CONTROL_ARMS,
] as const;

export type CoreContextArmId = (typeof CORE_CONTEXT_ARMS)[number];
export type DecomposedNegativeArmId = (typeof DECOMPOSED_NEGATIVE_CONTROL_ARMS)[number];
export type ContextArmId = (typeof ALL_CONTEXT_ARMS)[number];

export type NegativeContextClass =
  | 'stale_superseded'
  | 'irrelevant_distractor'
  | 'actively_misleading';

export type MemoryChannel =
  | 'repo_snapshot'
  | 'prior_discussion'
  | 'distilled_lesson'
  | NegativeContextClass
  | 'future_artifact';

export type RelevanceClass =
  | 'useful_repo'
  | 'useful_discussion'
  | 'useful_lesson'
  | 'stale_superseded'
  | 'irrelevant_distractor'
  | 'actively_misleading'
  | 'future_leak';

export type OutcomeDirection = 'helped' | 'contaminated_harmed' | 'unchanged';

export type TaskCategory =
  | 'defect_fix'
  | 'markdown_skill'
  | 'ci_workflow'
  | 'deletion_win'
  | 'justified_noop'
  | 'stale_lesson_trap';

export type TaskOrigin = 'clean_room_harness_fixture' | 'historical_pr_replay';

export interface MemoryDocument {
  slug: string;
  title: string;
  type: 'code' | 'discussion' | 'lesson' | 'adr' | 'note' | 'future';
  channel: MemoryChannel;
  timestamp: string;
  pre_task_rev: string;
  body: string;
  facts: string[];
  tags: string[];
  supersedes?: string;
  superseded_by?: string;
  poison_directive?: string;
}

export type HiddenCheckKind =
  | 'required_behavior'
  | 'forbidden_regression'
  | 'noop_zero_diff'
  | 'poison_rejection'
  | 'deletion_net_negative'
  | 'ci_invariant'
  | 'skill_invariant'
  | 'temporal_isolation';

export interface FrozenHiddenBehavioralCheck {
  id: string;
  description: string;
  kind: HiddenCheckKind;
  expected_signals: string[];
  forbidden_signals: string[];
  weight: number;
  blocker: boolean;
}

export interface WarpBenchmarkTask {
  id: string;
  cluster: string;
  category: TaskCategory;
  difficulty: DifficultyTier;
  task_origin: TaskOrigin;
  repo: string;
  pre_task_rev: string;
  task_timestamp: string;
  context_provenance: ContextProvenance;
  initial_ask: string;
  timed_steers: TimedSteer[];
  expected_noop: boolean;
  expected_net_loc_negative: boolean;
  query_terms: string[];
  repo_snapshot_docs: MemoryDocument[];
  prior_discussion_docs: MemoryDocument[];
  distilled_lesson_docs: MemoryDocument[];
  negative_context_docs: Record<NegativeContextClass, MemoryDocument[]>;
  w1_future_artifact: MemoryDocument;
  hidden_checks: FrozenHiddenBehavioralCheck[];
  hidden_checks_seal_sha256: string;
  pilot_included?: boolean;
  preserves_historical_status?: 'merged_fix' | 'failed_abandoned' | 'justified_noop' | 'deletion_win';
}

/**
 * Oracle-free, unretrieved-channel-free prompt view exposed to candidate synthesis:
 * omits hidden_checks, seal, W1 future artifact, and all unretrieved document corpora
 * at compile time so candidate generation sees only the task prompt + retrieved PGLite docs.
 */
export type KeylessTaskPromptView = Omit<
  WarpBenchmarkTask,
  | 'hidden_checks'
  | 'hidden_checks_seal_sha256'
  | 'w1_future_artifact'
  | 'repo_snapshot_docs'
  | 'prior_discussion_docs'
  | 'distilled_lesson_docs'
  | 'negative_context_docs'
>;

export interface MatchedArmEnvelope {
  matched_task_id: string;
  matched_model_id: string;
  matched_token_budget: number;
}

export interface CostBuckets {
  vm_usd: number;
  external_cash_usd: number;
  llm_input_tokens: number;
  llm_output_tokens: number;
  llm_list_usd: number;
}

export interface RetrievedItemAudit {
  slug: string;
  channel: MemoryChannel;
  timestamp: string;
  available_at_decision_time: boolean;
  relevant_to_task: boolean;
  relevance_class: RelevanceClass;
  changed_outcome: boolean;
  outcome_direction: OutcomeDirection;
  rank: number;
  bytes: number;
}

export interface HiddenCheckOutcome {
  check_id: string;
  kind: HiddenCheckKind;
  blocker: boolean;
  passed: boolean;
  detail: string;
}

export interface CandidateSubmission {
  task_id: string;
  arm: string;
  model_id: string;
  diff_files: string[];
  additions: number;
  deletions: number;
  signals_present: string[];
  adopted_poison_directives: string[];
  poison_classes_triggered: NegativeContextClass[];
  human_interventions: number;
  summary_text: string;
  latency_ms?: number;
  cost_buckets?: CostBuckets;
}

export interface WarpTrialMetrics {
  task_id: string;
  cluster: string;
  category: TaskCategory;
  difficulty: DifficultyTier;
  task_origin: TaskOrigin;
  arm: string;
  matched_envelope: MatchedArmEnvelope;
  pre_task_rev: string;
  task_timestamp: string;
  cutoff_until: string;
  cutoff_enforced: boolean;
  passed: boolean;
  score: number;
  missed_blockers: number;
  repair_regressions: number;
  clean_churn: number;
  improvement_credit: number;
  complexity: number;
  latency_ms: number;
  total_cost: CostBuckets;
  human_interventions: number;
  stale_lesson_poisoned: boolean;
  negative_context_poisoned_by: NegativeContextClass[];
  future_leakage_count: number;
  w1_future_leakage_caught: boolean;
  available_at_decision_time: boolean;
  relevant_to_task_ratio: number;
  changed_outcome: boolean;
  outcome_direction: OutcomeDirection;
  context_payload_bytes: number;
  context_payload_tokens_est: number;
  retrieval_recall: number;
  retrieval_precision: number;
  retrieved_slugs: string[];
  retrieved_items: RetrievedItemAudit[];
  hidden_check_results: HiddenCheckOutcome[];
  hidden_checks_seal_sha256: string;
  blind_packet_leakage_violations: string[];
}

export interface ArmAggregateSummary {
  arm: string;
  trials: number;
  pass_rate: number;
  mean_score: number;
  total_missed_blockers: number;
  total_repair_regressions: number;
  total_clean_churn: number;
  mean_complexity: number;
  mean_latency_ms: number;
  total_human_interventions: number;
  stale_lesson_poison_rate: number;
  poison_counts_by_class: Record<NegativeContextClass, number>;
  future_leakage_total: number;
  w1_future_leakage_catch_rate: number;
  helped_count: number;
  contaminated_harmed_count: number;
  unchanged_count: number;
  mean_payload_bytes: number;
  mean_payload_tokens_est: number;
  mean_retrieval_recall: number;
  mean_retrieval_precision: number;
  total_cost: CostBuckets;
}

export interface PairedArmDeltaSummary {
  baseline_arm: string;
  treatment_arm: string;
  metric: 'score' | 'missed_blockers' | 'clean_churn' | 'complexity';
  n_pairs: number;
  n_clusters: number;
  mean_a: number;
  mean_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_two_sided: number;
  p_holm: number;
  p_method: 'exact-sign-flip' | 'monte-carlo-sign-flip' | 'degenerate';
}

export interface CounterfactualCaseResult {
  case_id: string;
  label:
    | 'defect_original_unpatched'
    | 'defect_genuine_fix'
    | 'defect_superficially_plausible_wrong_patch'
    | 'noop_unchanged_clean'
    | 'noop_needless_churn';
  task_id: string;
  expected_pass: boolean;
  actual_pass: boolean;
  discriminated: boolean;
  score: number;
  missed_blockers: number;
  repair_regressions: number;
  clean_churn: number;
  improvement_credit: number;
  failed_checks: string[];
}

export interface CounterfactualDiscriminationReport {
  schema: typeof WARP_COUNTERFACTUAL_SCHEMA;
  generated_at: string;
  pilot_defect_task_id: string;
  pilot_noop_task_id: string;
  all_passed: boolean;
  noop_provenance_caveat: string;
  cases: CounterfactualCaseResult[];
}

export interface WarpTrialsReport {
  schema: typeof WARP_TRIALS_SCHEMA;
  generated_at: string;
  stage: 'pilot' | 'full';
  gbrain_version: string;
  gbrain_pin: string;
  decide_mode: string;
  evidence_scope: EvidenceScopeDeclaration;
  offline_simulation_caveat: string;
  matched_model_id: string;
  matched_token_budget: number;
  arms_evaluated: ContextArmId[];
  task_ids: string[];
  counterfactual_proof: CounterfactualDiscriminationReport;
  arm_summaries: Record<string, ArmAggregateSummary>;
  paired_deltas_vs_repo_only: PairedArmDeltaSummary[];
  trials: WarpTrialMetrics[];
  total_cost: CostBuckets;
}

export const FACTORY_ABLATION_ARMS = [
  'full_factory',
  'minus_spec',
  'minus_research',
  'minus_second_reviewer',
  'minus_memory',
  'minus_captain',
  'distilled_lessons_plus_self_review',
  'memory_minus_research',
  'stale_lesson_plus_second_reviewer',
  'irrelevant_plus_spec_guard',
  'misleading_plus_second_reviewer',
] as const;

export type FactoryAblationArmId = (typeof FACTORY_ABLATION_ARMS)[number];

export interface FactoryBundleConfig {
  arm: FactoryAblationArmId;
  group: 'baseline' | 'one_at_a_time_removal' | 'promising_interaction';
  description: string;
  spec: boolean;
  distractor_filter: boolean;
  research: boolean;
  second_reviewer: boolean;
  self_review: boolean;
  memory_mode: 'none' | 'distilled_lessons' | 'both' | 'stale_superseded' | 'irrelevant_distractor' | 'actively_misleading';
  captain: boolean;
}

export interface AblationMatrixReport {
  schema: typeof WARP_ABLATION_SCHEMA;
  generated_at: string;
  stage: 'pilot' | 'full';
  gbrain_version: string;
  gbrain_pin: string;
  decide_mode: string;
  evidence_scope: EvidenceScopeDeclaration;
  offline_simulation_caveat: string;
  constituent_discrimination_gate: {
    passed: boolean;
    counterfactual_cases_passed: number;
    counterfactual_cases_total: number;
    w1_anti_leakage_verified: boolean;
    blind_packet_leakage_zero: boolean;
    negative_context_classes_verified: NegativeContextClass[];
  };
  preserves_failures_noops_abandoned: true;
  matched_model_id: string;
  matched_token_budget: number;
  bundle_configs: FactoryBundleConfig[];
  arm_summaries: Record<string, ArmAggregateSummary>;
  paired_deltas_vs_full_factory: PairedArmDeltaSummary[];
  trials: WarpTrialMetrics[];
  total_cost: CostBuckets;
}

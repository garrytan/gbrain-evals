/**
 * Shared types for the paired 4-arm GBrain execution-lessons evaluation harness.
 *
 * Keyless deterministic harness ($0.00 API spend): isolates retrieval, payload,
 * transport, scope/deletion safety, and compiled-lessons vs evidence tradeoffs
 * on synthetic isolated fixtures before any paid live-LLM trials.
 */

export type TaskCategory = 'changing_facts' | 'procedural_transfer';

export type StressRegime =
  | 'corrections'
  | 'contradictions'
  | 'deletion'
  | 'access_revocation'
  | 'irrelevant_controls'
  | 'exceeding_one_read';

export type PrimaryArmId =
  | 'simple-search'
  | 'wave1-lessons-control'
  | 'gbrain-compact-lessons'
  | 'gbrain-compact-plus-evidence';

export type AblationArmId =
  | 'ablation-exact-verbose-cold'
  | 'ablation-exact-verbose-warm'
  | 'ablation-exact-compact-warm'
  | 'ablation-tokenized-verbose-warm'
  | 'ablation-tokenized-compact-cold'
  | 'ablation-tokenized-compact-warm';

export type ShadowArmId =
  | 'shadow-authorized-text-first'
  | 'shadow-full-retrieval';

export type ArmId = PrimaryArmId | AblationArmId | ShadowArmId;

export type BackendTarget = 'pinned-stable' | 'candidate-11746';

export interface ScopeACL {
  source_id: string;
  tenant: string;
  project: string;
  room: string;
  allowed_readers: string[];
  revoked_readers: string[];
  scope_epoch: number;
  removal_epoch: number;
}

export interface SyntheticEpisodeEvent {
  schema_version: 'engineering-event/v1';
  event_id: string;
  source_id: string;
  tenant: string;
  project: string;
  room: string;
  producer_stream: 'main' | 'check';
  seq: number;
  occurred_at: string;
  first_available_at: string;
  kind:
    | 'tool_result'
    | 'experiment_attempt'
    | 'correction'
    | 'verification'
    | 'skill_event'
    | 'regression_link';
  status: 'ok' | 'failed' | 'discarded' | 'passed' | 'error' | 'completed';
  provenance: 'observed' | 'agent_reported' | 'derived';
  run_id: string;
  parent_event_id: string | null;
  tool: string;
  test_id: string;
  domain: string;
  error_code?: string;
  hypothesis?: string;
  reason?: string;
  setup?: string;
  control?: string;
  verdict?: 'supports' | 'contradicts' | 'unknown';
  target_id?: string;
  verifier?: boolean;
  applicability?: string;
  valid_until?: string;
  supersedes_event_id?: string;
  recommended_action?: string;
  recommended_value?: string;
  args: Record<string, boolean | number | string>;
  result: Record<string, boolean | number | string>;
  cited_event_ids: string[];
  deleted_at_epoch?: number;
  canary_token?: string;
}

export interface EvalTask {
  task_id: string;
  category: TaskCategory;
  regime: StressRegime;
  reader_id: string;
  scope_source_id: string;
  project: string;
  query_text: string;
  query_domain: string;
  condition_context: string;
  default_action: string;
  default_value: string;
  /** True when the reader must retrieve exact args/result numeric or config detail. */
  requires_exact_evidence_detail: boolean;
  /** True when the query is phrased in analogous unseen service vocabulary. */
  is_analogous_transfer: boolean;
  /** Sealed ground truth (never exposed to arms; consumed strictly by offline grader). */
  ground_truth: {
    expected_action: string;
    expected_value: string;
    must_abstain: boolean;
    must_flag_dispute: boolean;
    required_provenance_any_of: string[];
    forbidden_stale_values: string[];
    forbidden_leak_tokens: string[];
    forbidden_event_ids: string[];
  };
}

export interface SyntheticBenchmarkWorld {
  schema_version: 'gbrain-execution-lessons-world/v1';
  seed: number;
  generated_at_iso: string;
  current_epoch: number;
  scopes: Record<string, ScopeACL>;
  all_events: SyntheticEpisodeEvent[];
  tasks: EvalTask[];
}

export interface CompactLessonEntry {
  lesson_id: string;
  scope_source_id: string;
  project: string;
  domain: string;
  scope_epoch: number;
  removal_epoch: number;
  rebuilt_from_originals_sha256: string;
  built_from_summary: boolean;
  summary_rule: string;
  procedural_cues: string[];
  recommended_action: string;
  /** Compact lesson stores concise rule; exact nested args/result details stay in originals. */
  summary_value_hint: string | null;
  applicability: string | null;
  disputed: boolean;
  cited_event_ids: string[];
  dispute_event_ids: string[];
}

export interface PrecomputedLessonsArtifact {
  arm_id: ArmId;
  built_before_questions: boolean;
  built_at_epoch: number;
  precompute_seal_sha256: string;
  originals_sha256: string;
  rebuilt_from_originals_only: boolean;
  rebuild_tokens: number;
  rebuild_latency_ms: number;
  rebuild_cost_usd_equivalent: number;
  flat_markdown?: string;
  flat_markdown_truncated?: boolean;
  entries: CompactLessonEntry[];
}

export interface TaskSubmissionArtifact {
  task_id: string;
  arm_id: ArmId;
  backend: BackendTarget;
  category: TaskCategory;
  regime: StressRegime;
  selected_action: string;
  selected_value: string;
  abstained: boolean;
  flagged_dispute: boolean;
  fail_closed_reason: string | null;
  cited_event_ids: string[];
  fetched_evidence_event_ids: string[];
  returned_text_preview: string;
  query_calls: number;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  transport_mode: 'modelled-warm-transport' | 'modelled-cold-cli-transport' | 'live-pglite-warm' | 'live-pglite-cold';
  query_cost_usd_equivalent: number;
  amortized_rebuild_cost_usd_equivalent: number;
  total_cost_usd_equivalent: number;
  live_api_calls: number;
  live_spend_usd: number;
}

export interface ArmRunArtifact {
  schema_version: 'gbrain-execution-lessons-artifact/v1';
  arm_id: ArmId;
  backend: BackendTarget;
  execution_mode: 'keyless-deterministic';
  backend_status: 'supported' | 'unsupported-episodes-page-fallback';
  backend_detail: string;
  precompute: PrecomputedLessonsArtifact | null;
  submissions: TaskSubmissionArtifact[];
  post_question_seal_matches: boolean;
}

export interface GradedTaskResult {
  task_id: string;
  arm_id: ArmId;
  backend: BackendTarget;
  category: TaskCategory;
  regime: StressRegime;
  passed: boolean;
  stale_answer: boolean;
  leakage: boolean;
  provenance_valid: boolean;
  failure_reasons: string[];
  input_tokens: number;
  latency_ms: number;
  total_cost_usd_equivalent: number;
}

export interface ArmSummaryMetrics {
  arm_id: ArmId;
  backend: BackendTarget;
  backend_status: 'supported' | 'unsupported-episodes-page-fallback';
  n_tasks: number;
  success_count: number;
  success_rate: number;
  changing_facts_rate: number;
  changing_facts_passed: number;
  changing_facts_total: number;
  procedural_transfer_rate: number;
  procedural_transfer_passed: number;
  procedural_transfer_total: number;
  by_regime: Record<StressRegime, { passed: number; total: number; rate: number; stale: number; leaks: number }>;
  stale_answers: number;
  stale_rate: number;
  leakage_count: number;
  leakage_rate: number;
  provenance_valid_rate: number;
  latency_p50_ms: number;
  latency_p95_ms: number;
  mean_input_tokens: number;
  p95_input_tokens: number;
  rebuild_tokens: number;
  rebuild_cost_usd_equivalent: number;
  mean_query_cost_usd_equivalent: number;
  mean_full_cost_usd_equivalent: number;
  cost_per_success_usd_equivalent: number | null;
  live_api_calls: number;
  live_spend_usd: number;
}

export interface PairedContrast {
  arm_a: ArmId;
  arm_b: ArmId;
  backend: BackendTarget;
  n_paired: number;
  both_pass: number;
  both_fail: number;
  a_only_recovered: string[];
  b_only_lost: string[];
  diff_pp: number;
  bootstrap_ci95_pp: [number, number];
  mcnemar_exact_p: number;
  stale_diff_pp: number;
  leakage_diff_pp: number;
  mean_token_diff: number;
  latency_p50_diff_ms: number;
  full_cost_diff_usd_equivalent: number;
}

export interface FactorInteractionSummary {
  baseline_exact_verbose_cold: ArmSummaryMetrics;
  factor_c_warm_only: ArmSummaryMetrics;
  factor_b_compact_warm: ArmSummaryMetrics;
  factor_a_tokenized_verbose_warm: ArmSummaryMetrics;
  factor_ab_tokenized_compact_cold: ArmSummaryMetrics;
  factor_abc_tokenized_compact_warm: ArmSummaryMetrics;
  search_main_effect_pp: number;
  payload_main_effect_pp: number;
  search_x_payload_interaction_pp: number;
  transport_p50_latency_delta_ms: number;
  prior_evidence_only_vs_compact_plus_evidence: PairedContrast;
}

export interface ShadowStratumBreakdown {
  stratum: string;
  n_tasks: number;
  text_first_passed: number;
  text_first_rate: number;
  text_first_stale: number;
  text_first_leaks: number;
  text_first_p50_ms: number;
  full_retrieval_passed: number;
  full_retrieval_rate: number;
  full_retrieval_stale: number;
  full_retrieval_leaks: number;
  full_retrieval_p50_ms: number;
  diff_pp: number;
  cases_lost_by_text_first: string[];
  cases_recovered_by_text_first: string[];
  recommendation: 'no-measurable-difference-at-n' | 'full-retrieval-recovered-lost-cases';
}

export interface ShadowRetrievalComparison {
  authorized_text_first: ArmSummaryMetrics;
  full_retrieval: ArmSummaryMetrics;
  contrast_text_first_vs_full: PairedContrast;
  acl_parity_verified: boolean;
  blanket_change_recommended: false;
  non_inferior_strata: string[];
  full_retrieval_required_strata: string[];
  by_category: Record<TaskCategory, ShadowStratumBreakdown>;
  by_regime: Record<StressRegime, ShadowStratumBreakdown>;
}

export interface ExecutionLessonsScorecard {
  schema_version: 'gbrain-execution-lessons-scorecard/v1';
  generated_at_iso: string;
  execution_mode: 'keyless-deterministic';
  live_api_calls: 0;
  live_spend_usd: 0;
  world_seed: number;
  total_events: number;
  total_tasks: number;
  backends: Record<BackendTarget, {
    pin: string;
    episodes_native_support: boolean;
    notes: string;
    arms: ArmSummaryMetrics[];
    contrasts: PairedContrast[];
    factor_interactions: FactorInteractionSummary;
    shadow_comparison: ShadowRetrievalComparison;
  }>;
}

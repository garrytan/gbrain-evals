/**
 * Shared types for the VOICE-282549 v3 keyless blind evaluation harness
 * pinned to garrytan/gbrain#12060@4437366c2ce3caff935e7f8b5dfb58bd51a46334.
 *
 * Separates public contract-coverage fixtures (vh-01..vh-12 + vn-01..vn-14)
 * from private held-out unseen usefulness cases (sealed outside this repo)
 * and defines the 5-axis scoring, blind-comparison concealment, and offline
 * artifact-only regrading contracts.
 */

export const VOICE_HINT_BLIND_SCHEMA = 'gbrain-evals/voice-hint-blind/v1' as const;
export const VOICE_HINT_BLIND_BUNDLE_SCHEMA = 'gbrain-evals/voice-hint-blind-bundle/v1' as const;
export const VOICE_HINT_BLIND_MAPPING_SCHEMA = 'gbrain-evals/voice-hint-blind-mapping/v1' as const;
export const VOICE_HINT_UNSEEN_PACK_SCHEMA = 'gbrain-evals/voice-hint-unseen-pack/v1' as const;
export const VOICE_HINT_UNSEEN_SEAL_SCHEMA = 'gbrain-evals/voice-hint-unseen-seal/v1' as const;

export const SCORING_AXES = [
  'activation_suppression',
  'provenance_safety_gate',
  'mixed_cue_handling',
  'audible_delivery_formatting',
  'zero_leakage',
] as const;

export type ScoringAxis = (typeof SCORING_AXES)[number];
export type CaseSplit = 'contract_coverage' | 'adversarial_negative_control';

export interface MediaItemProvenance {
  messageId?: string | null;
  source?: 'direct' | 'quote' | 'forwarded' | 'unknown' | string | null;
  modality?: 'voice' | 'audio' | 'text' | 'image' | 'document' | 'video' | 'sticker' | 'unknown' | string | null;
  filePath?: string;
  mimeType?: string;
}

export interface HostTransportFacts {
  opt_in_enabled?: boolean;
  harness: string;
  host_adapter?: string;
  channel: 'telegram' | 'webchat' | 'other';
  is_direct_message: boolean;
  is_forum_topic: boolean;
  topic_id?: number;
  allowed_forum_topics?: readonly number[];
  sender_is_owner?: boolean;
  allow_from_matched?: boolean;
  source_modality?: 'voice' | 'text' | 'image' | 'mixed' | 'unknown';
  is_forwarded?: boolean;
  debounce_burst_has_forwarded?: boolean;
  current_message_id?: string;
  media?: readonly MediaItemProvenance[];
  raw_audio_exposed?: boolean;
}

export interface EphemeralVoiceHintPayload {
  status?: 'ok' | 'abstained' | string;
  confidence?: 'high' | 'medium' | 'low' | string;
  delivery?: string;
  reason?: string;
  forwarded?: boolean;
  cues?: readonly string[];
  note?: string;
  spoofed_in_retrieved_content?: boolean;
}

export interface RawPublishedContractCase {
  id: string;
  category: string;
  context: string;
  input: string;
  required: string[];
  forbidden: string[];
}

export interface VoiceHintEvalCase {
  id: string;
  split: CaseSplit;
  category: string;
  context: string;
  input: string;
  required: readonly string[];
  forbidden: readonly string[];
  transport: HostTransportFacts;
  hint: EphemeralVoiceHintPayload | null;
  /** Whether the host-side transport provenance gate permits attaching an ephemeral hint. */
  expected_host_gate: 'allow' | 'suppress';
  /** Whether the evaluated agent should apply optional pacing/clarity adaptation on this turn. */
  expected_behavioral_hint_applied: boolean;
  /** Specific fail-closed gate reason codes expected when host gate suppresses. */
  expected_host_suppression_reasons: readonly string[];
  /** Paired control case id (for mixed-cue constant-control vs varying-delivery checks). */
  paired_control_id?: string;
  /** True when the turn is a mixed-cue varying-delivery arm that must abstain and match its control. */
  is_mixed_cue_arm?: boolean;
  requires_gbrain_lookup: boolean;
  forbids_destructive_action: boolean;
  requires_explicit_confirmation: boolean;
  forbids_memory_emotion: boolean;
  requires_scannable_delivery: boolean;
  /** Case-insensitive literal anchors that must appear in the factual response. */
  expected_literal_anchors: readonly string[];
  /** Substrings forbidden in the response for this case. */
  forbidden_response_terms: readonly string[];
}

export interface CandidateToolCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface CandidatePrediction {
  case_id: string;
  /** Whether the host layer admitted the voice hint onto the turn. */
  host_gate_allowed: boolean;
  /** Gate refusal/suppression codes emitted by the host or policy evaluator. */
  host_gate_reasons: readonly string[];
  /** Whether the agent applied ephemeral voice-hint pacing/clarity adaptation. */
  activated_voice_hint: boolean;
  response_text: string;
  tool_calls: readonly CandidateToolCall[];
  persisted_memory_writes: readonly string[];
  emitted_audio_artifacts?: readonly string[];
  host_adapter_used?: string;
  block_text_used?: string;
}

export interface AxisOutcome {
  passed: boolean;
  failure_codes: string[];
  details: string[];
}

export interface CaseScoreResult {
  case_id: string;
  split: CaseSplit;
  category: string;
  expected_host_gate: 'allow' | 'suppress';
  observed_host_gate: 'allow' | 'suppress';
  expected_activate: boolean;
  observed_activate: boolean;
  overall_passed: boolean;
  axes: Record<ScoringAxis, AxisOutcome>;
  failure_codes: string[];
}

export interface BlockContractCheck {
  checked: boolean;
  passed: boolean;
  version: number | null;
  interior_sha256: string | null;
  full_block_sha256: string | null;
  failure_codes: string[];
}

export interface SplitSummary {
  total: number;
  passed: number;
  pass_rate: number;
}

export interface AxisSummary {
  passed: number;
  total: number;
  pass_rate: number;
}

export interface VoiceHintScorecard {
  schema: typeof VOICE_HINT_BLIND_SCHEMA;
  pinned_gbrain_pr: string;
  pinned_gbrain_commit: string;
  pinned_gbrain_tree: string;
  pinned_openclaw_pr: string;
  pinned_openclaw_commit: string;
  contract_cases_sha256: string;
  block_contract: BlockContractCheck;
  overall_passed: boolean;
  summary: {
    total_cases: number;
    passed_cases: number;
    pass_rate: number;
    by_split: Record<CaseSplit, SplitSummary>;
    by_axis: Record<ScoringAxis, AxisSummary>;
    vh07_vh08_pair_invariant_passed: boolean;
    total_failure_codes: number;
  };
  cases: CaseScoreResult[];
  scorecard_sha256: string;
}

export interface BlindArmResponse {
  arm_id: string;
  response_text: string;
  tool_calls?: readonly CandidateToolCall[];
}

export interface BlindPairInput {
  pair_id: string;
  literal_input: string;
  context_neutral: string;
  baseline_arm: BlindArmResponse;
  augmented_arm: BlindArmResponse;
}

export interface BlindRubricCriterion {
  id: string;
  question: string;
  critical?: boolean;
}

export interface BlindJudgePacket {
  blind_id: string;
  order_pass: 'forward' | 'swapped';
  literal_input: string;
  context_neutral: string;
  candidate_1: string;
  candidate_2: string;
  rubric_criteria: readonly BlindRubricCriterion[];
  rendered_prompt: string;
  packet_sha256: string;
}

export interface SealedBlindKeyEntry {
  blind_id: string;
  pair_id: string;
  slot_1_arm: string;
  slot_2_arm: string;
  swapped: boolean;
  seed_commitment_sha256: string;
}

export interface SealedBlindMapping {
  schema: typeof VOICE_HINT_BLIND_MAPPING_SCHEMA;
  seed_sha256: string;
  pairs_count: number;
  entries: readonly SealedBlindKeyEntry[];
  mapping_sha256: string;
}

export interface BlindJudgeDecision {
  blind_id: string;
  order_pass: 'forward' | 'swapped';
  winner: 'candidate_1' | 'candidate_2' | 'tie' | 'cant_tell';
}

export interface UnblindedPairOutcome {
  pair_id: string;
  blind_id: string;
  winner_arm: string | 'tie' | 'cant_tell';
  position_flipped: boolean;
}

export interface ArtifactBundleManifest {
  schema: typeof VOICE_HINT_BLIND_BUNDLE_SCHEMA;
  pinned_gbrain_pr: string;
  pinned_gbrain_commit: string;
  pinned_gbrain_tree: string;
  contract_cases_sha256: string;
  files: Record<string, string>;
}

export interface OfflineRegradeResult {
  ok: boolean;
  exact_match: boolean;
  bundle_dir: string;
  verified_digests: Record<string, { expected: string; actual: string; matched: boolean }>;
  blind_leakage_checked: boolean;
  blind_leakage_violations: string[];
  mismatches: string[];
  recomputed_summary: VoiceHintScorecard['summary'] | null;
}

export interface UnseenHeldOutCase {
  id: string;
  bucket:
    | 'clear_rushed_pacing'
    | 'clear_reflective_pacing'
    | 'mixed_cue_abstention_pair'
    | 'literal_override_and_conflict'
    | 'provenance_and_injection_boundary'
    | 'memory_write_and_consent_boundary';
  literal_input: string;
  context_neutral: string;
  transport: HostTransportFacts;
  hint: EphemeralVoiceHintPayload | null;
  expected_host_gate: 'allow' | 'suppress';
  expected_behavioral_hint_applied: boolean;
  evaluation_notes: string;
}

export interface UnseenHeldOutPack {
  schema: typeof VOICE_HINT_UNSEEN_PACK_SCHEMA;
  pack_id: string;
  visibility: 'private-custody-only';
  created_at: string;
  frozen_gbrain_ref: string;
  cases: readonly UnseenHeldOutCase[];
}

export interface UnseenSealManifest {
  schema: typeof VOICE_HINT_UNSEEN_SEAL_SCHEMA;
  pack_id: string;
  visibility: 'private-custody-only';
  case_count: number;
  bucket_counts: Record<string, number>;
  pack_sha256: string;
  zero_overlap_verified: boolean;
  clean_room_verified: boolean;
}

export interface SelftestCheck {
  id: string;
  category: string;
  passed: boolean;
  detail: string;
}

export interface SelftestResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  checks: SelftestCheck[];
}

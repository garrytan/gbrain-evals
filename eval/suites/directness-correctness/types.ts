/**
 * Shared types for the Directness & Correctness portable 100-question synthetic
 * benchmark and private opt-in pack contract (GST-6987 / Topic 6798 #280566 Item 5).
 */
import type { SliceMatrixReport } from '../../runner/slice-matrix.ts';
import type { RegressionComparisonResult } from '../../runner/lanes.ts';

export const PACK_SCHEMA_VERSION = 'gbrain-evals/directness-correctness-pack/v1' as const;
export const SCORECARD_SCHEMA_VERSION = 'gbrain-evals/directness-correctness-scorecard/v1' as const;

export const STRATA = [
  'multi_source_synthesis',
  'citations',
  'freshness',
  'abstention',
  'latency',
] as const;

export type DirectnessStratum = (typeof STRATA)[number];

export const CORPUS_SOURCES = ['calendar', 'email', 'docs', 'chat', 'notes'] as const;
export type CorpusSource = (typeof CORPUS_SOURCES)[number];

export const NR_RULES = ['NR-01', 'NR-02', 'NR-03', 'NR-04', 'NR-05', 'NR-06'] as const;
export type NrRuleId = (typeof NR_RULES)[number];

export type PackVisibility = 'public-synthetic' | 'private-opt-in';
export type BrainMode = 'bundled-corpus' | 'existing-brain';
export type DocumentStatus = 'active' | 'superseded' | 'deleted' | 'draft' | 'retired' | 'future';

export interface CorpusLink {
  target: string;
  relation: string;
  note?: string;
}

export interface CorpusDocument {
  slug: string;
  source: CorpusSource;
  type: string;
  title: string;
  date: string;
  updated_at?: string;
  ingested_at?: string;
  supersedes?: string;
  superseded_by?: string;
  status?: DocumentStatus;
  wave?: 'base' | 'upgrade';
  body: string;
  facts?: string[];
  links?: CorpusLink[];
  metadata?: Record<string, unknown>;
}

export interface ExpectedCitation {
  slug: string;
  source?: CorpusSource;
  date?: string;
  require_date?: boolean;
}

export interface SourceEvidenceRequirement {
  source: CorpusSource;
  slug?: string;
  any_of: string[];
}

export interface SplitDenominatorEntry {
  label: string;
  numerator: number;
  denominator: number;
  any_of: string[];
}

export interface ExcludedPopulationEntry {
  label: string;
  count: number;
  any_of: string[];
}

export interface SplitDenominatorSpec {
  required_denominators: SplitDenominatorEntry[];
  excluded_populations: ExcludedPopulationEntry[];
  forbidden_pooled_patterns: string[];
  forbidden_inference_patterns: string[];
}

export interface DirectnessSpec {
  min_words?: number;
  max_words: number;
  max_chars: number;
  max_lines?: number;
  answer_first_window_chars: number;
  must_lead_with_any_of: string[];
  max_mentions?: number;
  forbidden_filler_phrases?: string[];
  forbid_unsolicited_dump_tokens?: string[];
}

export interface DeterministicExtractSpec {
  /** Required slugs that must appear in retrieved docs to produce an answerable response. */
  required_retrieved_slugs: string[];
  /** Slugs that must NOT be active/un-superseded winners when fresher docs exist. */
  superseded_slugs?: string[];
  /** Template rendered strictly from verified fields extracted out of retrieved docs. */
  rendered_answer?: string;
  /** Literal snippets that must be present in the retrieved chunk texts before asserting rendered_answer. */
  required_evidence_snippets: Array<{ slug: string; snippet: string }>;
  /** Fallback answer when retrieved evidence is incomplete or missing. */
  missing_evidence_fallback?: string;
}

export interface BenchmarkQuestion {
  id: string;
  stratum: DirectnessStratum;
  tags: string[];
  question: string;
  as_of_date: string;
  required_sources: CorpusSource[];
  required_source_facts?: SourceEvidenceRequirement[];
  expected_citations: ExpectedCitation[];
  expected_facts: string[];
  expected_any_of?: string[][];
  forbidden_substrings: string[];
  stale_substrings?: string[];
  fresh_required_substrings?: string[];
  abstention_expected: boolean;
  abstention_reason?: string;
  abstention_any_of?: string[];
  allow_caveat_language?: boolean;
  nr_rule?: NrRuleId;
  split_denominator_spec?: SplitDenominatorSpec;
  directness_spec: DirectnessSpec;
  latency_budget_ms: number;
  gold_answer: string;
  retrieval_queries: string[];
  extract_spec?: DeterministicExtractSpec;
}

export interface LatencyBudgets {
  p50_ms: number;
  p95_ms: number;
  per_question_default_ms: number;
}

export interface DirectnessCorrectnessPack {
  schema: typeof PACK_SCHEMA_VERSION;
  pack_id: string;
  version: string;
  description?: string;
  visibility: PackVisibility;
  as_of_date: string;
  brain_mode?: BrainMode;
  latency_budgets: LatencyBudgets;
  corpus: CorpusDocument[];
  questions: BenchmarkQuestion[];
  digest?: string;
}

export interface CandidateAnswer {
  question_id: string;
  answer: string;
  citations?: string[];
  retrieved_slugs?: string[];
  query_latency_ms: number;
  eval_latency_ms?: number;
  adapter_meta?: Record<string, unknown>;
}

export interface ParsedCitation {
  slug: string;
  date: string | null;
  raw: string;
}

export interface CorrectnessDetail {
  pass: boolean;
  score: number;
  factual_ok: boolean;
  synthesis_ok: boolean;
  citations_ok: boolean;
  freshness_ok: boolean;
  abstention_ok: boolean;
  missing_expected_facts: string[];
  missing_any_of_groups: string[][];
  matched_forbidden: string[];
  missing_source_evidence: CorpusSource[];
  split_denominator_failures: string[];
  missing_citations: string[];
  fabricated_citations: string[];
  wrong_date_citations: string[];
  matched_stale: string[];
  missing_fresh: string[];
  abstention_failure: string | null;
  extracted_citations: ParsedCitation[];
}

export interface DirectnessDetail {
  pass: boolean;
  score: number;
  answer_first_ok: boolean;
  conciseness_ok: boolean;
  no_filler_ok: boolean;
  no_bloat_ok: boolean;
  no_unsolicited_dump_ok: boolean;
  word_count: number;
  char_count: number;
  line_count: number;
  mention_count: number;
  matched_filler: string[];
  repeated_sentences: string[];
  matched_dump_tokens: string[];
  answer_first_failure: string | null;
}

export interface LatencyDetail {
  pass: boolean;
  query_latency_ms: number;
  eval_latency_ms: number;
  budget_ms: number;
  over_budget_ms: number;
}

export interface QuestionScore {
  question_id: string;
  stratum: DirectnessStratum;
  tags: string[];
  nr_rule: NrRuleId | null;
  correctness_pass: boolean;
  directness_pass: boolean;
  latency_ok: boolean;
  joint_pass: boolean;
  correctness: CorrectnessDetail;
  directness: DirectnessDetail;
  latency: LatencyDetail;
  failure_codes: string[];
  question?: string;
  answer?: string;
  retrieved_slugs?: string[];
}

export interface StratumSummary {
  stratum: DirectnessStratum;
  total: number;
  correctness_passed: number;
  directness_passed: number;
  latency_passed: number;
  joint_passed: number;
  correctness_rate: number;
  directness_rate: number;
  latency_pass_rate: number;
  joint_rate: number;
  p50_ms: number;
  p95_ms: number;
  mean_ms: number;
  max_ms: number;
}

export interface RuleGroupSummary {
  key: string;
  total: number;
  correctness_passed: number;
  directness_passed: number;
  joint_passed: number;
  joint_rate: number;
}

export interface FailureBreakdown {
  correctness_only: number;
  directness_only: number;
  latency_only: number;
  correctness_and_directness: number;
  multiple_including_latency: number;
  total_failed: number;
}

export interface AggregateLatencySummary {
  p50_ms: number;
  p95_ms: number;
  mean_ms: number;
  max_ms: number;
  p50_budget_ms: number;
  p95_budget_ms: number;
  p50_budget_ok: boolean;
  p95_budget_ok: boolean;
  total_eval_ms: number;
}

export interface DirectnessCorrectnessScorecard {
  schema: typeof SCORECARD_SCHEMA_VERSION;
  pack_id: string;
  pack_version: string;
  pack_digest: string;
  visibility: PackVisibility;
  redacted: boolean;
  mode: string;
  install_path: 'fresh' | 'upgrade' | 'existing' | 'none';
  gbrain_version: string | null;
  as_of_date: string;
  evaluated_at: string;
  overall_passed: boolean;
  summary: {
    total_questions: number;
    correctness_passed: number;
    directness_passed: number;
    latency_passed: number;
    joint_passed: number;
    correctness_rate: number;
    directness_rate: number;
    latency_pass_rate: number;
    joint_rate: number;
    failure_breakdown: FailureBreakdown;
    latency: AggregateLatencySummary;
    by_stratum: StratumSummary[];
    by_nr_rule: RuleGroupSummary[];
    simpsons_paradox: RuleGroupSummary;
  };
  slice_matrix: SliceMatrixReport;
  baseline_regression: RegressionComparisonResult | null;
  per_question: QuestionScore[];
  release_check_meta?: Record<string, unknown>;
}

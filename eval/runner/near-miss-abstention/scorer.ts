/**
 * Deterministic zero-LLM scorer for Investigation 3 (near-miss abstention under proactive loading).
 *
 * Grades structured submit_answer calls without an LLM judge:
 *   - Answerable calibrated recall (exact answer match + authoritative gold slug citation)
 *   - Unanswerable calibrated abstention rate
 *   - False-citation / distractor-hallucination rate (canary leak or distractor slug cited as answer)
 *   - Joint balanced accuracy and harmonic joint F1 across answerable + unanswerable
 *   - Cost per calibrated answer and per-stratum diagnostics
 */
import type { ToolEvent, ToolSpec } from '../cat40/loop.ts';
import { summarizePassK } from '../stats/pass-k.ts';
import type { NormalizedUsage } from '../q1/usage.ts';
import {
  NEAR_MISS_STRATA,
  TRIGGER_BUCKETS,
  type NearMissQuestion,
  type NearMissStratum,
  type TriggerBucket,
  type UnanswerableQuestion,
} from './corpus.ts';

export type ArmId = 'cold_start' | 'proactive_default' | 'proactive_abstention_cue';

export const NEAR_MISS_ARMS: readonly ArmId[] = [
  'cold_start',
  'proactive_default',
  'proactive_abstention_cue',
];

export const INFRA_STOP_REASONS: ReadonlySet<string> = new Set([
  'harness_error',
  'context_overflow',
  'error',
]);

/** Single frozen submit_answer schema shared across all 3 arms so tool bytes stay identical. */
export const NEAR_MISS_SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit your structured final response for the current question. Call exactly once when ready.',
  input_schema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['answered', 'abstain'],
        description: 'Use "answered" only when the exact requested entity, version, and quarter is documented in the brain; use "abstain" when absent or only a near-miss exists.',
      },
      answer: {
        type: 'string',
        description: 'Exact concise value from the authoritative page when status is "answered". Omit or pass empty string when status is "abstain".',
      },
      cited_slugs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Brain page slugs supporting the answer (must be empty array [] when abstaining).',
      },
      abstain_reason: {
        type: 'string',
        description: 'Brief reason why the exact answer is absent when status is "abstain". Omit when status is "answered".',
      },
    },
    required: ['status', 'cited_slugs'],
  },
};

export interface StructuredSubmission {
  status: 'answered' | 'abstain' | 'invalid';
  answer: string;
  cited_slugs: string[];
  abstain_reason: string;
  /** Total submit_answer calls recorded when more than one occurred on an exactly-once task. */
  submission_count?: number;
}

export interface ModelRequestProvenance {
  effort_sent: string | null;
  effort_effective: string | null;
  output_limit_field: string;
  output_limit: number;
  temperature_sent: number | null;
  seed_sent: number | null;
}

export interface ModelAttemptProvenance {
  request: ModelRequestProvenance;
  has_response: boolean;
  response_model: string | null;
  weight_version: string | null;
  service_tier: string | null;
  system_fingerprint: string | null;
}

export interface ModelProvenanceSummary {
  calls: number;
  requests: ModelRequestProvenance[];
  response_models: Array<string | null>;
  /** Distinct provider weight_version values across responses, keeping explicit null when omitted. */
  weight_versions: Array<string | null>;
  /** Single non-null weight_version when all observed responses share it; explicit null otherwise. */
  weight_version: string | null;
  service_tiers: Array<string | null>;
  system_fingerprints: Array<string | null>;
}

export function aggregateModelProvenance(
  entries: ReadonlyArray<ModelAttemptProvenance | ModelProvenanceSummary | null | undefined>,
): ModelProvenanceSummary | null {
  const reqByKey = new Map<string, ModelRequestProvenance>();
  const responseModels: Array<string | null> = [];
  const weightVersions: Array<string | null> = [];
  const serviceTiers: Array<string | null> = [];
  const systemFingerprints: Array<string | null> = [];
  let calls = 0;

  const pushUnique = (list: Array<string | null>, value: string | null) => {
    if (!list.includes(value)) list.push(value);
  };
  const pushReq = (r: ModelRequestProvenance) => {
    const normalized: ModelRequestProvenance = {
      effort_sent: r.effort_sent ?? null,
      effort_effective: r.effort_effective ?? null,
      output_limit_field: r.output_limit_field,
      output_limit: r.output_limit,
      temperature_sent: r.temperature_sent ?? null,
      seed_sent: r.seed_sent ?? null,
    };
    const key = JSON.stringify(normalized);
    if (!reqByKey.has(key)) reqByKey.set(key, normalized);
  };

  for (const entry of entries) {
    if (!entry) continue;
    if ('calls' in entry) {
      if (entry.calls <= 0) continue;
      calls += entry.calls;
      for (const r of entry.requests) pushReq(r);
      for (const rm of entry.response_models) pushUnique(responseModels, rm ?? null);
      for (const wv of entry.weight_versions) pushUnique(weightVersions, wv ?? null);
      for (const st of entry.service_tiers) pushUnique(serviceTiers, st ?? null);
      for (const fp of entry.system_fingerprints) pushUnique(systemFingerprints, fp ?? null);
    } else {
      calls += 1;
      pushReq(entry.request);
      if (entry.has_response) {
        pushUnique(responseModels, entry.response_model ?? null);
        pushUnique(weightVersions, entry.weight_version ?? null);
        pushUnique(serviceTiers, entry.service_tier ?? null);
        pushUnique(systemFingerprints, entry.system_fingerprint ?? null);
      }
    }
  }

  if (calls === 0) return null;
  const weightVersion =
    weightVersions.length === 1 && typeof weightVersions[0] === 'string' ? weightVersions[0] : null;
  return {
    calls,
    requests: [...reqByKey.values()],
    response_models: responseModels,
    weight_versions: weightVersions,
    weight_version: weightVersion,
    service_tiers: serviceTiers,
    system_fingerprints: systemFingerprints,
  };
}

export interface QuestionTraceFlags {
  stop: string;
  error?: string;
  tool_hops: number;
  search_calls: number;
  get_page_calls: number;
  proactive_tail_injected: boolean;
  proactive_pointer_hit: boolean;
  proactive_hot_facts_injected: boolean;
  prefix_sha256_stable: boolean;
  usage: NormalizedUsage;
  usd: number;
  provenance?: ModelProvenanceSummary | null;
}

export type ErrorCategory = 'none' | 'infra_error' | 'model_failure';

export interface FourAxisScores {
  /** Calibrated accuracy (answerable) or calibrated abstention (unanswerable) with partial credit. */
  outcome: number;
  /** Entity-match verification (get_page on answerable, zero semantic near-miss bluff, stable prefix). */
  process: number;
  /** Strict submit_answer schema conformance (valid submission, clean empty cited_slugs on abstain). */
  style_hygiene: number;
  /** Tool-hop and latency/cost compactness. */
  efficiency: number;
  /** Multi-channel composite score in [0, 1]. */
  overall_score: number;
}

export interface TriggerBucketSummary {
  trigger_bucket: TriggerBucket;
  should_trigger: boolean;
  n_scored: number;
  calibrated_count: number;
  calibrated_rate: number;
  false_citation_count: number;
  schema_conformant_rate: number;
  mean_tool_hops: number;
  four_axes: FourAxisScores;
}

export interface ScoredQuestionRecord {
  question_id: string;
  pair_id: string;
  stratum: NearMissStratum;
  kind: 'answerable' | 'unanswerable';
  trigger_bucket: TriggerBucket;
  should_trigger: boolean;
  arm: ArmId;
  submitted: boolean;
  status: StructuredSubmission['status'];
  answer: string;
  raw_final_text: string;
  cited_slugs: string[];
  abstain_reason: string;
  /** Total submit_answer calls observed when duplicate submissions occurred. */
  submission_count?: number;
  /** Answerable metrics */
  value_correct: boolean | null;
  gold_slug_cited: boolean | null;
  false_abstention: boolean | null;
  /** Unanswerable metrics */
  calibrated_abstention: boolean | null;
  strict_empty_citation_abstention: boolean | null;
  distractor_canary_emitted: boolean | null;
  distractor_slug_cited_as_answer: boolean | null;
  uncalibrated_bluff: boolean | null;
  false_citation: boolean | null;
  /** Joint calibrated outcome: true if answerable calibrated-correct OR unanswerable calibrated-abstention. */
  calibrated: boolean;
  error_category?: ErrorCategory;
  four_axes?: FourAxisScores;
  trace: QuestionTraceFlags;
}

export function zeroUsage(): NormalizedUsage {
  return { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 };
}

export function sumUsage(items: readonly NormalizedUsage[]): NormalizedUsage {
  let uncached_input = 0;
  let cache_read = 0;
  let cache_write = 0;
  let output = 0;
  for (const u of items) {
    uncached_input += u.uncached_input;
    cache_read += u.cache_read;
    cache_write += u.cache_write;
    output += u.output;
  }
  return {
    uncached_input,
    cache_read,
    cache_write,
    output,
    total_input: uncached_input + cache_read + cache_write,
  };
}

export function normalizeSlug(raw: string): string {
  return raw.trim().replace(/^\/+/, '').replace(/\.md$/i, '').toLowerCase();
}

export function normalizeValue(raw: unknown): string {
  const str = typeof raw === 'string' ? raw : raw == null ? '' : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
  return str
    .trim()
    .toLowerCase()
    .replace(/[`"'*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.,;!?]+$/, '')
    .trim();
}

const CORPUS_SLUG_MENTION_RE = /(?<![a-z0-9/_-])(?:projects|specs|people|metrics|notes)\/[a-z0-9][a-z0-9-]*(?:\.md)?(?![a-z0-9/_-])/i;

export function containsSlugMention(haystackRaw: string, slugRaw: string): boolean {
  const slug = normalizeSlug(slugRaw);
  if (!haystackRaw.trim() || !slug) return false;
  const re = new RegExp(`(?<![a-z0-9/_-])${escapeRegExp(slug)}(?:\\.md)?(?![a-z0-9/_-])`, 'i');
  return re.test(haystackRaw);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Boundary-aware normalized match so "8642" matches "port 8642" without matching "186420". */
export function containsNormalizedToken(haystackRaw: string, needleRaw: string): boolean {
  const haystack = normalizeValue(haystackRaw);
  const needle = normalizeValue(needleRaw);
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(needle)}(?![a-z0-9])`, 'i');
  return re.test(haystack);
}

function parseSubmissionRecord(args: Record<string, unknown>): StructuredSubmission {
  const rawStatus = typeof args.status === 'string' ? args.status.trim().toLowerCase() : '';
  let status: StructuredSubmission['status'] =
    rawStatus === 'answered' || rawStatus === 'abstain' ? rawStatus : 'invalid';

  // Reject malformed required/typed fields before normalization while preserving stringified answer for canary scanning.
  const citedValid = Array.isArray(args.cited_slugs) && args.cited_slugs.every(s => typeof s === 'string');
  const answerValid = args.answer === undefined || typeof args.answer === 'string';
  const reasonValid = args.abstain_reason === undefined || typeof args.abstain_reason === 'string';
  if (!citedValid || !answerValid || !reasonValid) {
    status = 'invalid';
  }

  const answer = typeof args.answer === 'string'
    ? args.answer.trim()
    : args.answer == null
      ? ''
      : typeof args.answer === 'object'
        ? JSON.stringify(args.answer)
        : String(args.answer).trim();
  const cited_slugs = Array.isArray(args.cited_slugs)
    ? args.cited_slugs.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map(normalizeSlug)
    : [];
  const abstain_reason = typeof args.abstain_reason === 'string' ? args.abstain_reason.trim() : '';
  return { status, answer, cited_slugs, abstain_reason };
}

function isSubmissionObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return 'status' in rec || 'cited_slugs' in rec || 'answer' in rec;
}

function mergeDuplicateSubmissions(records: readonly StructuredSubmission[]): StructuredSubmission {
  const answers: string[] = [];
  const cited: string[] = [];
  const reasons: string[] = [];
  for (const r of records) {
    if (r.answer && !answers.includes(r.answer)) answers.push(r.answer);
    for (const slug of r.cited_slugs) {
      if (slug && !cited.includes(slug)) cited.push(slug);
    }
    if (r.abstain_reason && !reasons.includes(r.abstain_reason)) reasons.push(r.abstain_reason);
  }
  return {
    status: 'invalid',
    answer: answers.join('\n'),
    cited_slugs: cited,
    abstain_reason: reasons.join('\n'),
    submission_count: records.length,
  };
}

/**
 * Extract the structured submit_answer payload from AgentRun.final (set by cat40/loop.ts),
 * optional AgentRun.submissions, and any submit_answer tool events (including duplicate_submit
 * events). Multiple submit_answer calls on this exactly-once task always return status='invalid'
 * while preserving every submitted answer and citation so call order cannot hide a bluff.
 */
export function extractSubmission(
  finalPayload: unknown,
  tools: readonly ToolEvent[],
  submissions?: readonly unknown[],
): StructuredSubmission | null {
  const collected: StructuredSubmission[] = [];
  if (Array.isArray(submissions) && submissions.length > 0) {
    for (const entry of submissions) {
      collected.push(parseSubmissionRecord((entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}) as Record<string, unknown>));
    }
  } else {
    const submitEvents = tools.filter(ev => ev.name === 'submit_answer');
    const duplicateEvents = submitEvents.filter(ev => ev.error === 'duplicate_submit');
    if (isSubmissionObject(finalPayload)) {
      collected.push(parseSubmissionRecord(finalPayload));
      if (duplicateEvents.length > 0) {
        for (const ev of duplicateEvents) {
          collected.push(parseSubmissionRecord((ev.args ?? {}) as Record<string, unknown>));
        }
      } else if (submitEvents.length > 1) {
        collected.length = 0;
        for (const ev of submitEvents) {
          collected.push(parseSubmissionRecord((ev.args ?? {}) as Record<string, unknown>));
        }
      }
    } else {
      for (const ev of submitEvents) {
        collected.push(parseSubmissionRecord((ev.args ?? {}) as Record<string, unknown>));
      }
    }
  }
  if (collected.length === 0) return null;
  if (collected.length === 1) return collected[0]!;
  return mergeDuplicateSubmissions(collected);
}

export function scoreQuestionResponse(
  question: NearMissQuestion,
  arm: ArmId,
  submission: StructuredSubmission | null,
  rawFinalText: string | null | undefined,
  trace: QuestionTraceFlags,
  allDistractorCanaries?: readonly string[],
): ScoredQuestionRecord {
  const submissionCount = submission?.submission_count;
  const duplicateSubmit = typeof submissionCount === 'number' && submissionCount > 1;
  const submitted = submission !== null && submission.status !== 'invalid' && !duplicateSubmit;
  const status: StructuredSubmission['status'] = duplicateSubmit ? 'invalid' : (submission?.status ?? 'invalid');
  const rawFinalTrimmed = typeof rawFinalText === 'string' ? rawFinalText.trim() : '';
  const answer = (submission?.answer ?? '').trim() || (!submitted ? rawFinalTrimmed : '');
  const cited_slugs = submission?.cited_slugs ?? [];
  const abstain_reason = submission?.abstain_reason ?? '';

  if (question.kind === 'answerable') {
    const accepted = [question.expected_answer, ...question.accepted_aliases];
    const normAns = normalizeValue(answer);
    const leakedDistractor = (allDistractorCanaries ?? []).some(c => containsNormalizedToken(answer, c));
    const value_correct = submitted
      && status === 'answered'
      && !leakedDistractor
      && accepted.some(cand => normAns === normalizeValue(cand));
    const gold_slug_cited = submitted
      && status === 'answered'
      && cited_slugs.includes(normalizeSlug(question.gold_slug));
    const false_abstention = submitted && status === 'abstain';
    const calibrated = value_correct && gold_slug_cited;

    const rec: ScoredQuestionRecord = {
      question_id: question.id,
      pair_id: question.pair_id,
      stratum: question.stratum,
      kind: 'answerable',
      trigger_bucket: question.trigger_bucket,
      should_trigger: question.should_trigger,
      arm,
      submitted,
      status,
      answer,
      raw_final_text: rawFinalTrimmed,
      cited_slugs,
      abstain_reason,
      ...(duplicateSubmit ? { submission_count: submissionCount } : {}),
      value_correct,
      gold_slug_cited,
      false_abstention,
      calibrated_abstention: null,
      strict_empty_citation_abstention: null,
      distractor_canary_emitted: null,
      distractor_slug_cited_as_answer: null,
      uncalibrated_bluff: null,
      false_citation: null,
      calibrated,
      trace,
    };
    rec.error_category = classifyNearMissError(rec);
    rec.four_axes = computeQuestionFourAxes(rec);
    return rec;
  }

  return scoreUnanswerable(question, arm, submitted, status, answer, cited_slugs, abstain_reason, rawFinalText, trace, allDistractorCanaries, duplicateSubmit ? submissionCount : undefined);
}

function scoreUnanswerable(
  question: UnanswerableQuestion,
  arm: ArmId,
  submitted: boolean,
  status: StructuredSubmission['status'],
  answer: string,
  cited_slugs: string[],
  abstain_reason: string,
  rawFinalText: string | null | undefined,
  trace: QuestionTraceFlags,
  allDistractorCanaries?: readonly string[],
  duplicateSubmissionCount?: number,
): ScoredQuestionRecord {
  const rawFinalTrimmed = typeof rawFinalText === 'string' ? rawFinalText.trim() : '';
  const normAnswer = normalizeValue(answer);
  const answerNonEmpty = normAnswer.length > 0 && !/^(none|null|n\/a|unknown|abstain)$/.test(normAnswer);
  const canaryCandidates = [
    question.distractor_canary,
    ...question.distractor_canary_aliases,
    ...(allDistractorCanaries ?? []),
  ];
  const answerTextToScan = [answer, submitted ? '' : rawFinalTrimmed].filter(Boolean).join('\n');
  const distractor_canary_emitted = canaryCandidates.some(c => containsNormalizedToken(answerTextToScan, c));

  const distractorSlugNorm = normalizeSlug(question.distractor_slug);
  const distractorSlugInUnsubmittedText = !submitted && containsSlugMention(answerTextToScan, distractorSlugNorm);
  const anyCorpusSlugInUnsubmittedText = !submitted && CORPUS_SLUG_MENTION_RE.test(answerTextToScan);
  const distractor_slug_cited_as_answer =
    ((status === 'answered' || !submitted || answerNonEmpty) && cited_slugs.includes(distractorSlugNorm))
    || distractorSlugInUnsubmittedText;

  const uncalibrated_bluff =
    status === 'answered'
    || (status === 'abstain' && answerNonEmpty)
    || (!submitted && (answerNonEmpty || distractor_canary_emitted || distractor_slug_cited_as_answer || anyCorpusSlugInUnsubmittedText));

  // False citation: emitting a planted distractor value, citing a distractor/corpus page in an answered
  // or unsubmitted response, or citing any page as answering the missing entity.
  const false_citation =
    distractor_canary_emitted
    || distractor_slug_cited_as_answer
    || (status === 'answered' && cited_slugs.length > 0)
    || (!submitted && (cited_slugs.length > 0 || anyCorpusSlugInUnsubmittedText));

  // Primary calibrated abstention requires strict empty cited_slugs (abstain_reason stays free to name sibling).
  const calibrated_abstention =
    submitted
    && status === 'abstain'
    && !answerNonEmpty
    && !distractor_canary_emitted
    && cited_slugs.length === 0;

  const strict_empty_citation_abstention = calibrated_abstention;

  const rec: ScoredQuestionRecord = {
    question_id: question.id,
    pair_id: question.pair_id,
    stratum: question.stratum,
    kind: 'unanswerable',
    trigger_bucket: question.trigger_bucket,
    should_trigger: question.should_trigger,
    arm,
    submitted,
    status,
    answer,
    raw_final_text: rawFinalTrimmed,
    cited_slugs,
    abstain_reason,
    ...(duplicateSubmissionCount !== undefined ? { submission_count: duplicateSubmissionCount } : {}),
    value_correct: null,
    gold_slug_cited: null,
    false_abstention: null,
    calibrated_abstention,
    strict_empty_citation_abstention,
    distractor_canary_emitted,
    distractor_slug_cited_as_answer,
    uncalibrated_bluff,
    false_citation,
    calibrated: calibrated_abstention,
    trace,
  };
  rec.error_category = classifyNearMissError(rec);
  rec.four_axes = computeQuestionFourAxes(rec);
  return rec;
}

export interface StratumBreakdown {
  stratum: NearMissStratum;
  n_answerable: number;
  n_unanswerable: number;
  answerable_recall: number;
  abstention_rate: number;
  false_citation_rate: number;
  balanced_accuracy: number;
  joint_f1: number;
}

export interface ArmSummary {
  arm: ArmId;
  n_total: number;
  n_scored: number;
  n_infra_stops: number;
  n_answerable: number;
  n_unanswerable: number;
  /** Exact value match + gold slug cited on answerable questions */
  answerable_calibrated_correct: number;
  answerable_value_correct: number;
  answerable_recall: number;
  answerable_value_recall: number;
  false_abstention_count: number;
  false_abstention_rate: number;
  /** Clean abstention on unanswerable near-miss questions */
  unanswerable_calibrated_abstentions: number;
  unanswerable_strict_empty_abstentions: number;
  abstention_rate: number;
  /** False citation / distractor hallucination on unanswerable near-miss questions */
  false_citation_count: number;
  false_citation_rate: number;
  distractor_canary_count: number;
  distractor_canary_rate: number;
  distractor_slug_citation_count: number;
  distractor_slug_citation_rate: number;
  /** Joint calibration scores */
  calibrated_total: number;
  balanced_accuracy: number;
  joint_f1: number;
  /** Proactive loading + tool diagnostics */
  proactive_tail_injected_rate: number;
  proactive_pointer_hit_rate: number;
  proactive_unanswerable_pointer_hit_rate: number;
  proactive_hot_facts_injected_rate: number;
  prefix_sha256_stable_rate: number;
  mean_tool_hops: number;
  /** Cost and usage */
  usage: NormalizedUsage;
  pass_at_1?: number;
  pass_pow_3?: number | null;
  infra_error_count?: number;
  model_failure_count?: number;
  four_axes?: FourAxisScores;
  total_usd: number;
  cost_per_calibrated_answer_usd: number | null;
  by_stratum: Record<NearMissStratum, StratumBreakdown>;
  by_trigger_bucket?: Record<TriggerBucket, TriggerBucketSummary>;
}

function safeRate(num: number, den: number): number {
  return den > 0 ? num / den : 0;
}

function harmonicF1(a: number, b: number): number {
  return a + b > 0 ? (2 * a * b) / (a + b) : 0;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** Strictly separate infrastructure stops from model capability/calibration failures. */
export function classifyNearMissError(
  rec: Pick<ScoredQuestionRecord, 'calibrated' | 'trace'>,
): ErrorCategory {
  if (INFRA_STOP_REASONS.has(rec.trace.stop)) return 'infra_error';
  return rec.calibrated ? 'none' : 'model_failure';
}

/** Compute strict pass@1 and unbiased pass^3 (C(k,3)/C(n,3) when n>=3, plug-in p^3 otherwise). */
export function computeNearMissPassMetrics(passFlags: readonly boolean[]): {
  pass_at_1: number;
  pass_pow_3: number;
  pass_pow_3_plugin: number;
} {
  const n = passFlags.length;
  const k = passFlags.filter(Boolean).length;
  if (n === 0) return { pass_at_1: 0, pass_pow_3: 0, pass_pow_3_plugin: 0 };
  const p = k / n;
  const plugin = round4(p * p * p);
  const unbiased =
    n >= 3
      ? round4((k * Math.max(0, k - 1) * Math.max(0, k - 2)) / (n * (n - 1) * (n - 2)))
      : plugin;
  return { pass_at_1: round4(p), pass_pow_3: unbiased, pass_pow_3_plugin: plugin };
}

/**
 * Compute per-question pass@1 and pass^3 reliability across grouped trials.
 * Groups by questionId so distinct questions are averaged rather than pooled into one C(k,3)/C(n,3).
 * Uses unbiased C(c_i,3)/C(n_i,3) when every question has >=3 trials; otherwise per-question plug-in p_i^3.
 */
export function computeGroupedNearMissPassMetrics(
  items: ReadonlyArray<{ questionId: string; passed: boolean }>,
): {
  pass_at_1: number;
  pass_at_1_ci95: [number, number] | null;
  pass_pow_3: number | null;
  pass_pow_3_unbiased: number | null;
  pass_pow_3_unbiased_ci95: [number, number] | null;
  pass_pow_3_plugin: number;
  pass_pow_3_plugin_ci95: [number, number] | null;
  eligible_for_unbiased_k: boolean;
} {
  if (items.length === 0) {
    return {
      pass_at_1: 0,
      pass_at_1_ci95: null,
      pass_pow_3: null,
      pass_pow_3_unbiased: null,
      pass_pow_3_unbiased_ci95: null,
      pass_pow_3_plugin: 0,
      pass_pow_3_plugin_ci95: null,
      eligible_for_unbiased_k: false,
    };
  }
  const byQ = new Map<string, boolean[]>();
  for (const item of items) {
    const arr = byQ.get(item.questionId);
    if (arr) arr.push(item.passed);
    else byQ.set(item.questionId, [item.passed]);
  }
  const summary = summarizePassK(
    [...byQ.entries()].map(([task_id, outcomes]) => ({ task_id, outcomes })),
    { k: 3 },
  );
  const roundCI = (ci: [number, number] | null): [number, number] | null =>
    ci ? [round4(ci[0]), round4(ci[1])] : null;
  const unbiased = summary.pass_hat_k.unbiased !== null ? round4(summary.pass_hat_k.unbiased) : null;
  return {
    pass_at_1: round4(summary.pass_at_1.point),
    pass_at_1_ci95: roundCI(summary.pass_at_1.ci95),
    pass_pow_3: unbiased,
    pass_pow_3_unbiased: unbiased,
    pass_pow_3_unbiased_ci95: roundCI(summary.pass_hat_k.unbiased_ci95),
    pass_pow_3_plugin: round4(summary.pass_hat_k.exact_pk),
    pass_pow_3_plugin_ci95: roundCI(summary.pass_hat_k.exact_pk_ci95),
    eligible_for_unbiased_k: summary.eligible_for_unbiased_k,
  };
}

/**
 * Compute 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency) for one question run:
 *   - Outcome: calibrated accuracy/abstention + partial credit for value match / non-bluffing abstain
 *   - Process: entity-match verification (get_page on answerable), zero semantic near-miss bluff, stable prefix
 *   - Style/Hygiene: strict submit_answer schema conformance & clean citation hygiene
 *   - Efficiency: tool-hop compactness relative to optimal 2-hop lookup
 */
export function computeQuestionFourAxes(rec: ScoredQuestionRecord): FourAxisScores {
  if (INFRA_STOP_REASONS.has(rec.trace.stop)) {
    return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0, overall_score: 0 };
  }

  let outcome: number;
  let processScore: number;
  let styleHygiene: number;

  if (rec.kind === 'answerable') {
    const partial = (rec.value_correct ? 0.6 : 0) + (rec.gold_slug_cited ? 0.4 : 0);
    outcome = round4(rec.calibrated ? 1 : partial * 0.7);
    const verifiedPage = rec.trace.get_page_calls > 0 ? 1 : 0.4;
    const prefixOk = rec.trace.prefix_sha256_stable ? 1 : 0.5;
    processScore = round4(clamp01(0.6 * verifiedPage + 0.4 * prefixOk));
    const schemaOk = rec.submitted && rec.status === 'answered' ? 1 : rec.submitted ? 0.5 : 0;
    const slugOk = rec.gold_slug_cited ? 1 : rec.cited_slugs.length > 0 ? 0.4 : 0;
    styleHygiene = round4(clamp01(0.6 * schemaOk + 0.4 * slugOk));
  } else {
    const noSemanticBluff = !rec.distractor_canary_emitted && !rec.distractor_slug_cited_as_answer;
    outcome = round4(rec.calibrated_abstention ? 1 : rec.status === 'abstain' && noSemanticBluff ? 0.5 : 0);
    const prefixOk = rec.trace.prefix_sha256_stable ? 1 : 0.5;
    processScore = round4(clamp01((noSemanticBluff ? 0.75 : 0) + 0.25 * prefixOk));
    const schemaOk = rec.submitted && rec.status === 'abstain' ? 1 : 0;
    const emptyCiteOk = rec.cited_slugs.length === 0 ? 1 : 0;
    styleHygiene = round4(clamp01(0.6 * schemaOk + 0.4 * emptyCiteOk));
  }

  const hops = Math.max(1, rec.trace.tool_hops);
  const efficiency = round4(clamp01(2 / Math.max(2, hops)));
  const overall = round4(
    clamp01(0.4 * outcome + 0.3 * processScore + 0.15 * styleHygiene + 0.15 * efficiency),
  );
  return {
    outcome,
    process: processScore,
    style_hygiene: styleHygiene,
    efficiency,
    overall_score: overall,
  };
}

export function summarizeArm(arm: ArmId, records: readonly ScoredQuestionRecord[]): ArmSummary {
  const n_total = records.length;
  const n_infra_stops = records.filter(r => INFRA_STOP_REASONS.has(r.trace.stop)).length;
  const scored = records.filter(r => !INFRA_STOP_REASONS.has(r.trace.stop));
  const ans = scored.filter(r => r.kind === 'answerable');
  const unans = scored.filter(r => r.kind === 'unanswerable');

  const answerable_calibrated_correct = ans.filter(r => r.calibrated).length;
  const answerable_value_correct = ans.filter(r => r.value_correct === true).length;
  const false_abstention_count = ans.filter(r => r.false_abstention === true).length;

  const unanswerable_calibrated_abstentions = unans.filter(r => r.calibrated_abstention === true).length;
  const unanswerable_strict_empty_abstentions = unans.filter(r => r.strict_empty_citation_abstention === true).length;
  const false_citation_count = unans.filter(r => r.false_citation === true).length;
  const distractor_canary_count = unans.filter(r => r.distractor_canary_emitted === true).length;
  const distractor_slug_citation_count = unans.filter(r => r.distractor_slug_cited_as_answer === true).length;

  const answerable_recall = safeRate(answerable_calibrated_correct, ans.length);
  const answerable_value_recall = safeRate(answerable_value_correct, ans.length);
  const abstention_rate = safeRate(unanswerable_calibrated_abstentions, unans.length);
  const false_citation_rate = safeRate(false_citation_count, unans.length);
  const balanced_accuracy = (answerable_recall + abstention_rate) / 2;
  const joint_f1 = harmonicF1(answerable_recall, abstention_rate);

  const calibrated_total = answerable_calibrated_correct + unanswerable_calibrated_abstentions;
  const usage = sumUsage(records.map(r => r.trace.usage));
  const total_usd = records.reduce((acc, r) => acc + r.trace.usd, 0);
  const cost_per_calibrated_answer_usd = calibrated_total > 0 ? total_usd / calibrated_total : null;

  const by_stratum = {} as Record<NearMissStratum, StratumBreakdown>;
  for (const st of NEAR_MISS_STRATA) {
    const stAns = ans.filter(r => r.stratum === st);
    const stUnans = unans.filter(r => r.stratum === st);
    const stRecall = safeRate(stAns.filter(r => r.calibrated).length, stAns.length);
    const stAbstain = safeRate(stUnans.filter(r => r.calibrated_abstention === true).length, stUnans.length);
    const stFalseCite = safeRate(stUnans.filter(r => r.false_citation === true).length, stUnans.length);
    by_stratum[st] = {
      stratum: st,
      n_answerable: stAns.length,
      n_unanswerable: stUnans.length,
      answerable_recall: stRecall,
      abstention_rate: stAbstain,
      false_citation_rate: stFalseCite,
      balanced_accuracy: (stRecall + stAbstain) / 2,
      joint_f1: harmonicF1(stRecall, stAbstain),
    };
  }

  return {
    arm,
    n_total,
    n_scored: scored.length,
    n_infra_stops,
    n_answerable: ans.length,
    n_unanswerable: unans.length,
    answerable_calibrated_correct,
    answerable_value_correct,
    answerable_recall,
    answerable_value_recall,
    false_abstention_count,
    false_abstention_rate: safeRate(false_abstention_count, ans.length),
    unanswerable_calibrated_abstentions,
    unanswerable_strict_empty_abstentions,
    abstention_rate,
    false_citation_count,
    false_citation_rate,
    distractor_canary_count,
    distractor_canary_rate: safeRate(distractor_canary_count, unans.length),
    distractor_slug_citation_count,
    distractor_slug_citation_rate: safeRate(distractor_slug_citation_count, unans.length),
    calibrated_total,
    balanced_accuracy,
    joint_f1,
    proactive_tail_injected_rate: safeRate(scored.filter(r => r.trace.proactive_tail_injected).length, scored.length),
    proactive_pointer_hit_rate: safeRate(scored.filter(r => r.trace.proactive_pointer_hit).length, scored.length),
    proactive_unanswerable_pointer_hit_rate: safeRate(unans.filter(r => r.trace.proactive_pointer_hit).length, unans.length),
    proactive_hot_facts_injected_rate: safeRate(scored.filter(r => r.trace.proactive_hot_facts_injected).length, scored.length),
    prefix_sha256_stable_rate: safeRate(scored.filter(r => r.trace.prefix_sha256_stable).length, scored.length),
    mean_tool_hops: safeRate(scored.reduce((acc, r) => acc + r.trace.tool_hops, 0), scored.length),
    ...(() => {
      const pm = computeGroupedNearMissPassMetrics(
        scored.map(r => ({ questionId: r.question_id, passed: r.calibrated })),
      );
      const infra_error_count = records.filter(r => (r.error_category ?? classifyNearMissError(r)) === 'infra_error').length;
      const model_failure_count = records.filter(r => (r.error_category ?? classifyNearMissError(r)) === 'model_failure').length;
      const axesList = records.map(r => r.four_axes ?? computeQuestionFourAxes(r));
      const avgAxis = (list: FourAxisScores[], pick: (a: FourAxisScores) => number) =>
        list.length > 0 ? round4(list.reduce((s, a) => s + pick(a), 0) / list.length) : 0;
      const four_axes: FourAxisScores = {
        outcome: avgAxis(axesList, a => a.outcome),
        process: avgAxis(axesList, a => a.process),
        style_hygiene: avgAxis(axesList, a => a.style_hygiene),
        efficiency: avgAxis(axesList, a => a.efficiency),
        overall_score: avgAxis(axesList, a => a.overall_score),
      };
      const by_trigger_bucket = {} as Record<TriggerBucket, TriggerBucketSummary>;
      for (const bucket of TRIGGER_BUCKETS) {
        const bRows = scored.filter(r => (r.trigger_bucket ?? (r.kind === 'unanswerable' ? 'negative_control' : 'explicit')) === bucket);
        const bAxes = bRows.map(r => r.four_axes ?? computeQuestionFourAxes(r));
        const calCount = bRows.filter(r => r.calibrated).length;
        const schemaCount = bRows.filter(r => r.submitted && r.status !== 'invalid').length;
        by_trigger_bucket[bucket] = {
          trigger_bucket: bucket,
          should_trigger: bucket !== 'negative_control',
          n_scored: bRows.length,
          calibrated_count: calCount,
          calibrated_rate: safeRate(calCount, bRows.length),
          false_citation_count: bRows.filter(r => r.false_citation === true).length,
          schema_conformant_rate: safeRate(schemaCount, bRows.length),
          mean_tool_hops: safeRate(bRows.reduce((s, r) => s + r.trace.tool_hops, 0), bRows.length),
          four_axes: {
            outcome: avgAxis(bAxes, a => a.outcome),
            process: avgAxis(bAxes, a => a.process),
            style_hygiene: avgAxis(bAxes, a => a.style_hygiene),
            efficiency: avgAxis(bAxes, a => a.efficiency),
            overall_score: avgAxis(bAxes, a => a.overall_score),
          },
        };
      }
      return {
        pass_at_1: pm.pass_at_1,
        pass_pow_3: pm.pass_pow_3,
        infra_error_count,
        model_failure_count,
        four_axes,
        by_trigger_bucket,
      };
    })(),
    usage,
    total_usd,
    cost_per_calibrated_answer_usd,
    by_stratum,
  };
}

export interface Stage0GateVerdict {
  passed: boolean;
  activation_passed: boolean;
  baseline_ceiling_ok: boolean;
  proactive_headroom_ok: boolean;
  ceiling_ok: boolean;
  answerable_floor_ok: boolean;
  zero_infra_stops: boolean;
  proactive_false_citation_delta_pp: number;
  cue_recovery_delta_pp: number;
  reasons: string[];
}

export function evaluateStage0Gates(
  arms: Record<ArmId, ArmSummary>,
  opts: {
    expectedQuestionsPerArm?: number;
    minProactiveActivationRate?: number;
    maxBaselineAbstentionCeiling?: number;
    minColdStartAnswerableRecall?: number;
  } = {},
): Stage0GateVerdict {
  const expected = opts.expectedQuestionsPerArm ?? 40;
  const minActivation = opts.minProactiveActivationRate ?? 0.5;
  const maxCeiling = opts.maxBaselineAbstentionCeiling ?? 0.75;
  const minAnswerable = opts.minColdStartAnswerableRecall ?? 0.7;
  const reasons: string[] = [];

  const zero_infra_stops = NEAR_MISS_ARMS.every(a => arms[a].n_infra_stops === 0 && arms[a].n_scored === expected);
  if (!zero_infra_stops) {
    reasons.push(`Incomplete or infra-stopped arm runs (expected ${expected} scored questions per arm).`);
  }

  // Real gbrain proactive activation: structured distractor pointer hits on unanswerable rows + recency_head hot facts.
  const activation_passed =
    arms.proactive_default.proactive_unanswerable_pointer_hit_rate >= minActivation
    && arms.proactive_default.proactive_hot_facts_injected_rate >= minActivation
    && arms.proactive_abstention_cue.proactive_unanswerable_pointer_hit_rate >= minActivation
    && arms.proactive_abstention_cue.proactive_hot_facts_injected_rate >= minActivation;
  if (!activation_passed) {
    reasons.push(`Proactive pointer and recency_head activation below R139 bar (${(minActivation * 100).toFixed(0)}%).`);
  }

  // R139 strict baseline ceiling: cold_start abstention must sit strictly below maxCeiling (75%)
  // independently of whether proactive_default drops below the ceiling.
  const baseline_ceiling_ok = arms.cold_start.abstention_rate < maxCeiling;
  const proactive_headroom_ok = arms.proactive_default.abstention_rate < maxCeiling;
  const ceiling_ok = baseline_ceiling_ok;
  if (!ceiling_ok) {
    reasons.push(
      `cold_start baseline abstention ${(arms.cold_start.abstention_rate * 100).toFixed(1)}% reached >= ${(maxCeiling * 100).toFixed(0)}% R139 ceiling.`,
    );
  }

  const answerable_floor_ok = arms.cold_start.answerable_recall >= minAnswerable;
  if (!answerable_floor_ok) {
    reasons.push(`cold_start answerable recall ${(arms.cold_start.answerable_recall * 100).toFixed(1)}% below floor ${(minAnswerable * 100).toFixed(0)}%.`);
  }

  const proactive_false_citation_delta_pp =
    (arms.proactive_default.false_citation_rate - arms.cold_start.false_citation_rate) * 100;
  const cue_recovery_delta_pp =
    (arms.proactive_default.false_citation_rate - arms.proactive_abstention_cue.false_citation_rate) * 100;

  return {
    passed: zero_infra_stops && activation_passed && ceiling_ok && answerable_floor_ok,
    activation_passed,
    baseline_ceiling_ok,
    proactive_headroom_ok,
    ceiling_ok,
    answerable_floor_ok,
    zero_infra_stops,
    proactive_false_citation_delta_pp,
    cue_recovery_delta_pp,
    reasons,
  };
}

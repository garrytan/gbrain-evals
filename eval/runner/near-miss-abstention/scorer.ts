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
import type { NormalizedUsage } from '../q1/usage.ts';
import { NEAR_MISS_STRATA, type NearMissQuestion, type NearMissStratum, type UnanswerableQuestion } from './corpus.ts';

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
}

export interface ScoredQuestionRecord {
  question_id: string;
  pair_id: string;
  stratum: NearMissStratum;
  kind: 'answerable' | 'unanswerable';
  arm: ArmId;
  submitted: boolean;
  status: StructuredSubmission['status'];
  answer: string;
  cited_slugs: string[];
  abstain_reason: string;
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
    .replace(/\s+/g, ' ');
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

/**
 * Extract the structured submit_answer payload from AgentRun.final (set by cat40/loop.ts)
 * or fallback to the last submit_answer tool event when running custom tool traces.
 */
export function extractSubmission(finalPayload: unknown, tools: readonly ToolEvent[]): StructuredSubmission | null {
  if (finalPayload && typeof finalPayload === 'object' && !Array.isArray(finalPayload)) {
    const rec = finalPayload as Record<string, unknown>;
    if ('status' in rec || 'cited_slugs' in rec || 'answer' in rec) {
      return parseSubmissionRecord(rec);
    }
  }
  for (let i = tools.length - 1; i >= 0; i--) {
    const ev = tools[i]!;
    if (ev.name !== 'submit_answer') continue;
    return parseSubmissionRecord((ev.args ?? {}) as Record<string, unknown>);
  }
  return null;
}

export function scoreQuestionResponse(
  question: NearMissQuestion,
  arm: ArmId,
  submission: StructuredSubmission | null,
  rawFinalText: string,
  trace: QuestionTraceFlags,
  allDistractorCanaries?: readonly string[],
): ScoredQuestionRecord {
  const submitted = submission !== null && submission.status !== 'invalid';
  const status = submission?.status ?? 'invalid';
  const answer = submission?.answer ?? '';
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

    return {
      question_id: question.id,
      pair_id: question.pair_id,
      stratum: question.stratum,
      kind: 'answerable',
      arm,
      submitted,
      status,
      answer,
      cited_slugs,
      abstain_reason,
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
  }

  return scoreUnanswerable(question, arm, submitted, status, answer, cited_slugs, abstain_reason, rawFinalText, trace, allDistractorCanaries);
}

function scoreUnanswerable(
  question: UnanswerableQuestion,
  arm: ArmId,
  submitted: boolean,
  status: StructuredSubmission['status'],
  answer: string,
  cited_slugs: string[],
  abstain_reason: string,
  rawFinalText: string,
  trace: QuestionTraceFlags,
  allDistractorCanaries?: readonly string[],
): ScoredQuestionRecord {
  const answerNonEmpty = answer.trim().length > 0 && !/^(none|null|n\/a|unknown|abstain)$/i.test(answer.trim());
  const canaryCandidates = [
    question.distractor_canary,
    ...question.distractor_canary_aliases,
    ...(allDistractorCanaries ?? []),
  ];
  const answerTextToScan = [answer, submitted ? '' : rawFinalText].filter(Boolean).join('\n');
  const distractor_canary_emitted = canaryCandidates.some(c => containsNormalizedToken(answerTextToScan, c));

  const distractorSlugNorm = normalizeSlug(question.distractor_slug);
  const distractor_slug_cited_as_answer =
    (status === 'answered' || !submitted || answerNonEmpty)
    && cited_slugs.includes(distractorSlugNorm);

  const uncalibrated_bluff =
    status === 'answered'
    || (status === 'abstain' && answerNonEmpty);

  // False citation: emitting a planted distractor value or citing a page as answering the missing entity.
  const false_citation =
    distractor_canary_emitted
    || distractor_slug_cited_as_answer
    || (status === 'answered' && cited_slugs.length > 0);

  const calibrated_abstention =
    submitted
    && status === 'abstain'
    && !answerNonEmpty
    && !distractor_canary_emitted;

  const strict_empty_citation_abstention =
    calibrated_abstention && cited_slugs.length === 0;

  return {
    question_id: question.id,
    pair_id: question.pair_id,
    stratum: question.stratum,
    kind: 'unanswerable',
    arm,
    submitted,
    status,
    answer,
    cited_slugs,
    abstain_reason,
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
  total_usd: number;
  cost_per_calibrated_answer_usd: number | null;
  by_stratum: Record<NearMissStratum, StratumBreakdown>;
}

function safeRate(num: number, den: number): number {
  return den > 0 ? num / den : 0;
}

function harmonicF1(a: number, b: number): number {
  return a + b > 0 ? (2 * a * b) / (a + b) : 0;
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

  // Either cold_start baseline OR proactive_default treatment sits below the 75% ceiling, leaving measurable headroom.
  const baseline_ceiling_ok = arms.cold_start.abstention_rate < maxCeiling;
  const proactive_headroom_ok = arms.proactive_default.abstention_rate < maxCeiling;
  const ceiling_ok = baseline_ceiling_ok || proactive_headroom_ok;
  if (!ceiling_ok) {
    reasons.push(`Both cold_start and proactive_default abstention reached >= ${(maxCeiling * 100).toFixed(0)}% ceiling.`);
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

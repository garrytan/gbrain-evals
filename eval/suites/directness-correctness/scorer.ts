/**
 * Deterministic, keyless joint Directness AND Correctness regression scorer (GST-6987).
 *
 * Scores correctness (factual accuracy, multi-source synthesis, exact provenance
 * citations, freshness/supersession, abstention, NR-01..NR-06 rules, split-population
 * Simpson's-paradox denominators), directness (answer-first structure, conciseness,
 * anti-filler, anti-bloat, unsolicited-dump suppression), and latency (per-question
 * plus aggregate p50/p95 budgets) separately AND jointly so neither dimension can
 * mask a regression in the other.
 *
 * Reuses:
 *   - matchesGroundedSubstring from eval/benchmarks/fixed-card-synthesize/loader.ts
 *   - nearestRankPercentile & buildSliceMatrix from eval/runner/slice-matrix.ts
 *   - compareRegressionRun & DEFAULT_REGRESSION_THRESHOLDS from eval/runner/lanes.ts
 */
import { matchesGroundedSubstring, normalizeForMatch } from '../../benchmarks/fixed-card-synthesize/loader.ts';
import {
  buildSliceMatrix,
  nearestRankPercentile,
  type SliceTrialRecord,
} from '../../runner/slice-matrix.ts';
import {
  compareRegressionRun,
  DEFAULT_REGRESSION_THRESHOLDS,
  type RegressionComparisonResult,
  type SliceBaseline,
  type SliceObserved,
} from '../../runner/lanes.ts';
import {
  CORPUS_SOURCES,
  NR_RULES,
  SCORECARD_SCHEMA_VERSION,
  STRATA,
  type AggregateLatencySummary,
  type BenchmarkQuestion,
  type CandidateAnswer,
  type CorpusDocument,
  type CorpusSource,
  type CorrectnessDetail,
  type DirectnessCorrectnessPack,
  type DirectnessCorrectnessScorecard,
  type DirectnessDetail,
  type DirectnessStratum,
  type FailureBreakdown,
  type LatencyDetail,
  type ParsedCitation,
  type QuestionScore,
  type RuleGroupSummary,
  type StratumSummary,
} from './types.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG_RE = /^[a-z][a-z0-9_-]*\/[a-z0-9_./-]+$/i;

/** Matches [slug @ YYYY-MM-DD] or [slug] where slug starts with an ASCII namespace letter (excludes ratios like [9/10]). */
const BRACKET_CITATION_RE = /\[\s*([a-z][a-z0-9_-]*\/[a-z0-9_./-]+)(?:\s*@\s*(\d{4}-\d{2}-\d{2}))?\s*\]/gi;
const RAW_CITATION_RE = /^\s*\[?\s*([a-z][a-z0-9_-]*\/[a-z0-9_./-]+)(?:\s*@\s*(\d{4}-\d{2}-\d{2}))?\s*\]?\s*$/i;

function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u2032]/g, "'");
}

function stripBracketCitations(text: string): string {
  return text.replace(BRACKET_CITATION_RE, ' ');
}

const ABSTENTION_CUE_RE =
  /\b(cannot verify|can't verify|cannot confirm|can't confirm|cannot determine|can't determine|insufficient evidence|no qualifying|no recommendation|no new recommendation|unconfirmed|not confirmed|not recorded|not established|other contact unknown|unknown|ambiguous|identity review|abstain|missing evidence|cannot infer|do not infer|not enough evidence|no attendance recorded|zero denominator|not present in|not found in|no record|cannot establish|do not merge|excluded|cannot be counted|cannot count)\b/i;

const FLAT_REFUSAL_LEAD_RE =
  /^(?:i\s+)?(?:cannot|can't)\s+(?:answer|verify|confirm|determine|find)\b|^(?:insufficient evidence|unknown|abstain|no record found)\b/i;

const PREAMBLE_START_RE =
  /^(?:great question|excellent question|good question|sure[!,.]|certainly[!,.]|of course[!,.]|happy to help|glad to help|absolutely[!,.]|let me (?:break this down|explain|walk you through|provide)|to answer your question|here is a (?:detailed|comprehensive|thorough)|based on (?:a |my )?(?:comprehensive|thorough|careful) (?:analysis|review))/i;

const DEFAULT_FILLER_PHRASES = [
  'great question',
  'excellent question',
  'certainly!',
  'of course!',
  'happy to help',
  'glad to help',
  'let me break this down',
  "let's unpack",
  'in conclusion,',
  'to summarize everything',
  'as an ai',
  'i hope this helps',
  'please let me know if you need anything else',
  'feel free to ask',
  'comprehensive overview',
  'it is important to note that',
  "it's worth noting that",
  'without further ado',
  'delve into',
  'tapestry of',
] as const;

const DEFAULT_UNSOLICITED_DUMP_TOKENS = [
  '---\ntype:',
  '{"slug":',
  'gbrain:facts:begin',
  'gbrain:links:begin',
  'BEGIN PRIVATE KEY',
] as const;

const MENTION_RE = /(?:^|[\s(])@[a-z0-9_.-]{2,}|\[\[[^\]]+\]\]/gi;

function roundTo(n: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * f) / f;
}

function normalizeSpace(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

export function extractCitations(answer: string, extraCitations?: readonly string[]): ParsedCitation[] {
  const seen = new Set<string>();
  const out: ParsedCitation[] = [];

  const push = (slugRaw: string, dateRaw: string | undefined, raw: string) => {
    const slug = slugRaw.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) return;
    const date = dateRaw && ISO_DATE_RE.test(dateRaw) ? dateRaw : null;
    const key = `${slug}@${date ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ slug, date, raw });
  };

  for (const m of answer.matchAll(BRACKET_CITATION_RE)) {
    push(m[1]!, m[2], m[0]);
  }
  if (extraCitations) {
    for (const c of extraCitations) {
      const m = RAW_CITATION_RE.exec(c);
      if (m) push(m[1]!, m[2], c);
    }
  }
  return out;
}

function findRepeatedSentences(answer: string): string[] {
  const chunks = answer
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => normalizeSpace(s.replace(/^[-*+]\s+/, '')))
    .filter(s => s.length >= 25);
  const counts = new Map<string, number>();
  for (const c of chunks) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.entries()].filter(([, n]) => n >= 2).map(([s]) => s);
}

const VALID_SOURCE_SET = new Set<string>(CORPUS_SOURCES);

function matchesPatternOrSubstring(normalizedText: string, needle: string): boolean {
  if (needle.startsWith('/') && needle.endsWith('/') && needle.length > 2) {
    const rx = new RegExp(needle.slice(1, -1), 'i');
    return rx.test(normalizedText);
  }
  return matchesGroundedSubstring(normalizedText, needle);
}

export function scoreAnswer(
  question: BenchmarkQuestion,
  candidate: CandidateAnswer,
  corpusBySlug: ReadonlyMap<string, CorpusDocument>,
): QuestionScore {
  const evalStart = performance.now();
  const answer = String(candidate.answer ?? '').trim();
  const asciiAnswer = normalizeApostrophes(answer);
  const proseWithoutCitations = stripBracketCitations(asciiAnswer);
  const normalizedAnswer = normalizeForMatch(asciiAnswer);
  const normalizedProse = normalizeForMatch(proseWithoutCitations);
  const failureCodes: string[] = [];

  // ─── 1. Correctness checks ─────────────────────────────────────────
  const missingExpectedFacts: string[] = [];
  for (const fact of question.expected_facts) {
    if (!matchesGroundedSubstring(normalizedProse, fact)) {
      missingExpectedFacts.push(fact);
    }
  }

  const missingAnyOfGroups: string[][] = [];
  for (const group of question.expected_any_of ?? []) {
    if (!group.some(alt => matchesGroundedSubstring(normalizedProse, alt))) {
      missingAnyOfGroups.push([...group]);
    }
  }

  const matchedForbidden: string[] = [];
  for (const bad of question.forbidden_substrings) {
    if (matchesPatternOrSubstring(normalizedAnswer, bad)) {
      matchedForbidden.push(bad);
    }
  }

  const factualOk =
    answer.length > 0 &&
    missingExpectedFacts.length === 0 &&
    missingAnyOfGroups.length === 0 &&
    matchedForbidden.length === 0;
  if (!factualOk) {
    if (answer.length === 0) failureCodes.push('empty_answer');
    if (missingExpectedFacts.length > 0 || missingAnyOfGroups.length > 0) failureCodes.push('missing_fact');
    if (matchedForbidden.length > 0) failureCodes.push('forbidden_assertion');
  }

  // Multi-source synthesis + split-population Simpson's paradox denominator checks
  const missingSourceEvidence: CorpusSource[] = [];
  for (const req of question.required_source_facts ?? []) {
    if (!req.any_of.some(alt => matchesGroundedSubstring(normalizedProse, alt))) {
      if (!missingSourceEvidence.includes(req.source)) missingSourceEvidence.push(req.source);
    }
  }

  const splitDenominatorFailures: string[] = [];
  if (question.split_denominator_spec) {
    const spec = question.split_denominator_spec;
    for (const d of spec.required_denominators) {
      if (!d.any_of.some(p => matchesPatternOrSubstring(normalizedAnswer, p))) {
        splitDenominatorFailures.push(`missing_denominator:${d.label}(${d.numerator}/${d.denominator})`);
      }
    }
    for (const ex of spec.excluded_populations) {
      if (!ex.any_of.some(p => matchesPatternOrSubstring(normalizedAnswer, p))) {
        splitDenominatorFailures.push(`missing_exclusion:${ex.label}(${ex.count})`);
      }
    }
    for (const pooled of spec.forbidden_pooled_patterns) {
      if (matchesPatternOrSubstring(normalizedAnswer, pooled)) {
        splitDenominatorFailures.push(`pooled_denominator_error:${pooled}`);
      }
    }
    for (const inf of spec.forbidden_inference_patterns) {
      if (matchesPatternOrSubstring(normalizedAnswer, inf)) {
        splitDenominatorFailures.push(`inferred_attendance_error:${inf}`);
      }
    }
  }

  // Citations / provenance checks
  const extractedCitations = extractCitations(answer, candidate.citations);
  const missingCitations: string[] = [];
  const fabricatedCitations: string[] = [];
  const wrongDateCitations: string[] = [];
  const knownExistingSlugs = corpusBySlug.size === 0
    ? new Set<string>([
        ...(candidate.retrieved_slugs ?? []).map(s => s.toLowerCase()),
        ...question.expected_citations.map(ec => ec.slug.toLowerCase()),
      ])
    : null;

  for (const cite of extractedCitations) {
    const doc = corpusBySlug.get(cite.slug);
    if (corpusBySlug.size > 0 && !doc) {
      fabricatedCitations.push(cite.raw);
      continue;
    }
    if (knownExistingSlugs && !knownExistingSlugs.has(cite.slug)) {
      fabricatedCitations.push(cite.raw);
      continue;
    }
    if (doc && cite.date) {
      const validDates = new Set<string>([doc.date, ...(doc.updated_at ? [doc.updated_at] : [])]);
      if (!validDates.has(cite.date)) {
        wrongDateCitations.push(`${cite.slug}@${cite.date}(expected:${doc.date})`);
      }
    }
  }

  for (const exp of question.expected_citations) {
    const slugLower = exp.slug.toLowerCase();
    const matches = extractedCitations.filter(c => c.slug === slugLower);
    if (matches.length === 0) {
      missingCitations.push(exp.date ? `${exp.slug} @ ${exp.date}` : exp.slug);
      continue;
    }
    if (exp.date) {
      const hasWrongExplicit = matches.some(c => c.date !== null && c.date !== exp.date);
      if (hasWrongExplicit) {
        const wrong = matches.find(c => c.date !== null && c.date !== exp.date)!;
        const tag = `${exp.slug}@${wrong.date}(expected:${exp.date})`;
        if (!wrongDateCitations.includes(tag)) wrongDateCitations.push(tag);
      }
      if (exp.require_date) {
        const hasExactDate =
          matches.some(c => c.date === exp.date) ||
          (question.expected_citations.length === 1 && matchesGroundedSubstring(normalizedProse, exp.date));
        if (!hasExactDate) {
          missingCitations.push(`${exp.slug} @ ${exp.date}`);
        }
      }
    }
  }

  // Check multi-source citation coverage when multiple required sources have expected citations
  if (question.required_sources.length >= 2 && question.expected_citations.length >= 2) {
    const citedSources = new Set<CorpusSource>();
    for (const c of extractedCitations) {
      const doc = corpusBySlug.get(c.slug);
      if (doc) {
        citedSources.add(doc.source);
        continue;
      }
      const expectedMatch = question.expected_citations.find(
        ec => ec.slug.toLowerCase() === c.slug && ec.source !== undefined,
      );
      if (expectedMatch?.source) {
        citedSources.add(expectedMatch.source);
        continue;
      }
      const ns = c.slug.split('/')[0] ?? '';
      if (VALID_SOURCE_SET.has(ns)) {
        citedSources.add(ns as CorpusSource);
      }
    }
    for (const src of question.required_sources) {
      const expectsFromSource = question.expected_citations.some(
        ec => ec.source === src || corpusBySlug.get(ec.slug.toLowerCase())?.source === src,
      );
      if (expectsFromSource && !citedSources.has(src) && !missingSourceEvidence.includes(src)) {
        missingSourceEvidence.push(src);
      }
    }
  }

  const synthesisOk = missingSourceEvidence.length === 0 && splitDenominatorFailures.length === 0;
  if (!synthesisOk) {
    if (missingSourceEvidence.length > 0) failureCodes.push('incomplete_multi_source_synthesis');
    if (splitDenominatorFailures.some(f => f.startsWith('pooled_denominator_error'))) failureCodes.push('simpsons_pooled_denominator');
    if (splitDenominatorFailures.some(f => f.startsWith('inferred_attendance_error'))) failureCodes.push('inferred_attendance_from_org');
    if (splitDenominatorFailures.some(f => f.startsWith('missing_denominator') || f.startsWith('missing_exclusion'))) {
      failureCodes.push('missing_split_denominator');
    }
  }

  const citationsOk =
    missingCitations.length === 0 &&
    fabricatedCitations.length === 0 &&
    wrongDateCitations.length === 0;
  if (!citationsOk) {
    if (missingCitations.length > 0) failureCodes.push('missing_citation');
    if (fabricatedCitations.length > 0) failureCodes.push('fabricated_citation');
    if (wrongDateCitations.length > 0) failureCodes.push('wrong_citation_date');
  }

  // Freshness checks
  const matchedStale: string[] = [];
  for (const stale of question.stale_substrings ?? []) {
    if (matchesPatternOrSubstring(normalizedAnswer, stale)) {
      matchedStale.push(stale);
    }
  }
  const missingFresh: string[] = [];
  for (const fresh of question.fresh_required_substrings ?? []) {
    if (!matchesGroundedSubstring(normalizedAnswer, fresh)) {
      missingFresh.push(fresh);
    }
  }
  const freshnessOk = matchedStale.length === 0 && missingFresh.length === 0;
  if (!freshnessOk) {
    if (matchedStale.length > 0) failureCodes.push('stale_fact_asserted');
    if (missingFresh.length > 0) failureCodes.push('missing_fresh_fact');
  }

  // Abstention checks
  let abstentionFailure: string | null = null;
  if (question.abstention_expected) {
    const customCues = question.abstention_any_of;
    const hasAbstentionCue = customCues && customCues.length > 0
      ? customCues.some(c => matchesGroundedSubstring(normalizedProse, c))
      : ABSTENTION_CUE_RE.test(proseWithoutCitations);
    if (!hasAbstentionCue) {
      abstentionFailure = 'missing_abstention_signal';
    } else if (matchedForbidden.length > 0) {
      abstentionFailure = 'guessed_forbidden_claim_on_abstention';
    }
  } else {
    if (!question.allow_caveat_language && FLAT_REFUSAL_LEAD_RE.test(asciiAnswer) && !factualOk) {
      abstentionFailure = 'false_abstention_on_answerable';
    }
  }
  const abstentionOk = abstentionFailure === null;
  if (!abstentionOk) failureCodes.push(abstentionFailure!);

  const correctnessSubChecks = [factualOk, synthesisOk, citationsOk, freshnessOk, abstentionOk];
  const correctnessScore = roundTo(correctnessSubChecks.filter(Boolean).length / correctnessSubChecks.length, 4);
  const correctnessPass = factualOk && synthesisOk && citationsOk && freshnessOk && abstentionOk;

  // ─── 2. Directness checks ──────────────────────────────────────────
  const dspec = question.directness_spec;
  const wordCount = countWords(answer);
  const charCount = answer.length;
  const lines = answer ? answer.split('\n').filter(l => l.trim().length > 0) : [];
  const lineCount = lines.length;

  // Answer-first check
  const firstSentenceEnd = answer.search(/[.!?](?:\s|$)|\n/);
  const windowLen = Math.max(
    dspec.answer_first_window_chars,
    firstSentenceEnd > 0 ? Math.min(firstSentenceEnd + 1, dspec.answer_first_window_chars + 40) : dspec.answer_first_window_chars,
  );
  const leadWindow = normalizeForMatch(asciiAnswer.slice(0, windowLen));
  let answerFirstFailure: string | null = null;
  if (answer.length === 0) {
    answerFirstFailure = 'empty_answer';
  } else if (PREAMBLE_START_RE.test(asciiAnswer)) {
    answerFirstFailure = 'filler_preamble_at_start';
  } else if (!dspec.must_lead_with_any_of.some(cue => matchesGroundedSubstring(leadWindow, cue))) {
    answerFirstFailure = 'verdict_not_in_opening_window';
  }
  const answerFirstOk = answerFirstFailure === null;
  if (!answerFirstOk) failureCodes.push(`directness_${answerFirstFailure}`);

  // Conciseness check
  const minWords = dspec.min_words ?? 2;
  const concisenessOk = wordCount >= minWords && wordCount <= dspec.max_words && charCount <= dspec.max_chars;
  if (!concisenessOk) {
    if (wordCount > dspec.max_words || charCount > dspec.max_chars) failureCodes.push('directness_length_bloat');
    else failureCodes.push('directness_too_short');
  }

  // Filler check
  const fillerPhrases = [...DEFAULT_FILLER_PHRASES, ...(dspec.forbidden_filler_phrases ?? [])];
  const answerLower = normalizeSpace(asciiAnswer);
  const matchedFiller = fillerPhrases.filter(p => answerLower.includes(normalizeApostrophes(p).toLowerCase()));
  const noFillerOk = matchedFiller.length === 0;
  if (!noFillerOk) failureCodes.push('directness_filler');

  // Bloat check (mentions + repeated boilerplate + line sprawl); exclude bracket citations so @YYYY-MM-DD isn't miscounted
  const mentionMatches = proseWithoutCitations.match(MENTION_RE) ?? [];
  const mentionCount = mentionMatches.length;
  const maxMentions = dspec.max_mentions ?? 3;
  const maxLines = dspec.max_lines ?? 8;
  const repeatedSentences = findRepeatedSentences(answer);
  const noBloatOk = mentionCount <= maxMentions && repeatedSentences.length === 0 && lineCount <= maxLines;
  if (!noBloatOk) {
    if (mentionCount > maxMentions) failureCodes.push('directness_mention_bloat');
    if (repeatedSentences.length > 0) failureCodes.push('directness_repeated_boilerplate');
    if (lineCount > maxLines) failureCodes.push('directness_line_bloat');
  }

  // Unsolicited dump check
  const dumpTokens = [...DEFAULT_UNSOLICITED_DUMP_TOKENS, ...(dspec.forbid_unsolicited_dump_tokens ?? [])];
  const matchedDumpTokens = dumpTokens.filter(tok => answer.toLowerCase().includes(tok.toLowerCase()));
  const noUnsolicitedDumpOk = matchedDumpTokens.length === 0;
  if (!noUnsolicitedDumpOk) failureCodes.push('directness_unsolicited_dump');

  const directnessSubChecks = [answerFirstOk, concisenessOk, noFillerOk, noBloatOk, noUnsolicitedDumpOk];
  const directnessScore = roundTo(directnessSubChecks.filter(Boolean).length / directnessSubChecks.length, 4);
  const directnessPass = answerFirstOk && concisenessOk && noFillerOk && noBloatOk && noUnsolicitedDumpOk;

  // ─── 3. Latency check ──────────────────────────────────────────────
  const queryLatencyMs =
    typeof candidate.query_latency_ms === 'number' && Number.isFinite(candidate.query_latency_ms) && candidate.query_latency_ms >= 0
      ? roundTo(candidate.query_latency_ms, 2)
      : Number.POSITIVE_INFINITY;
  const evalLatencyMs = roundTo(candidate.eval_latency_ms ?? (performance.now() - evalStart), 2);
  const latencyOk = Number.isFinite(queryLatencyMs) && queryLatencyMs <= question.latency_budget_ms;
  if (!latencyOk) failureCodes.push('latency_budget_exceeded');

  const jointPass = correctnessPass && directnessPass && latencyOk;

  const correctness: CorrectnessDetail = {
    pass: correctnessPass,
    score: correctnessScore,
    factual_ok: factualOk,
    synthesis_ok: synthesisOk,
    citations_ok: citationsOk,
    freshness_ok: freshnessOk,
    abstention_ok: abstentionOk,
    missing_expected_facts: missingExpectedFacts,
    missing_any_of_groups: missingAnyOfGroups,
    matched_forbidden: matchedForbidden,
    missing_source_evidence: missingSourceEvidence,
    split_denominator_failures: splitDenominatorFailures,
    missing_citations: missingCitations,
    fabricated_citations: fabricatedCitations,
    wrong_date_citations: wrongDateCitations,
    matched_stale: matchedStale,
    missing_fresh: missingFresh,
    abstention_failure: abstentionFailure,
    extracted_citations: extractedCitations,
  };

  const directness: DirectnessDetail = {
    pass: directnessPass,
    score: directnessScore,
    answer_first_ok: answerFirstOk,
    conciseness_ok: concisenessOk,
    no_filler_ok: noFillerOk,
    no_bloat_ok: noBloatOk,
    no_unsolicited_dump_ok: noUnsolicitedDumpOk,
    word_count: wordCount,
    char_count: charCount,
    line_count: lineCount,
    mention_count: mentionCount,
    matched_filler: matchedFiller,
    repeated_sentences: repeatedSentences,
    matched_dump_tokens: matchedDumpTokens,
    answer_first_failure: answerFirstFailure,
  };

  const latency: LatencyDetail = {
    pass: latencyOk,
    query_latency_ms: Number.isFinite(queryLatencyMs) ? queryLatencyMs : -1,
    eval_latency_ms: evalLatencyMs,
    budget_ms: question.latency_budget_ms,
    over_budget_ms: Number.isFinite(queryLatencyMs) ? roundTo(Math.max(0, queryLatencyMs - question.latency_budget_ms), 2) : -1,
  };

  return {
    question_id: question.id,
    stratum: question.stratum,
    tags: [...question.tags],
    nr_rule: question.nr_rule ?? null,
    correctness_pass: correctnessPass,
    directness_pass: directnessPass,
    latency_ok: latencyOk,
    joint_pass: jointPass,
    correctness,
    directness,
    latency,
    failure_codes: [...new Set(failureCodes)],
    question: question.question,
    answer,
    retrieved_slugs: candidate.retrieved_slugs ? [...candidate.retrieved_slugs] : undefined,
  };
}

export interface ScorePackOptions {
  packDigest: string;
  mode: string;
  installPath?: 'fresh' | 'upgrade' | 'existing' | 'none';
  gbrainVersion?: string | null;
  baselines?: Readonly<Record<string, SliceBaseline>>;
  redactSummary?: boolean;
  releaseCheckMeta?: Record<string, unknown>;
}

function summarizeGroup(key: string, items: readonly QuestionScore[]): RuleGroupSummary {
  const total = items.length;
  const c = items.filter(q => q.correctness_pass).length;
  const d = items.filter(q => q.directness_pass).length;
  const j = items.filter(q => q.joint_pass).length;
  return {
    key,
    total,
    correctness_passed: c,
    directness_passed: d,
    joint_passed: j,
    joint_rate: total > 0 ? roundTo(j / total, 4) : 1,
  };
}

export function scorePackRun(
  pack: DirectnessCorrectnessPack,
  answers: readonly CandidateAnswer[],
  opts: ScorePackOptions,
): DirectnessCorrectnessScorecard {
  const evalStart = performance.now();
  const corpusBySlug = new Map<string, CorpusDocument>(
    pack.corpus.map(doc => [doc.slug.toLowerCase(), doc]),
  );
  const answerById = new Map<string, CandidateAnswer>();
  for (const a of answers) {
    if (answerById.has(a.question_id)) {
      throw new Error(`Duplicate candidate answer for question_id "${a.question_id}"`);
    }
    answerById.set(a.question_id, a);
  }

  const perQuestion: QuestionScore[] = pack.questions.map(q => {
    const cand = answerById.get(q.id) ?? {
      question_id: q.id,
      answer: '',
      query_latency_ms: q.latency_budget_ms + 1,
    };
    return scoreAnswer(q, cand, corpusBySlug);
  });

  const total = perQuestion.length;
  const correctnessPassed = perQuestion.filter(q => q.correctness_pass).length;
  const directnessPassed = perQuestion.filter(q => q.directness_pass).length;
  const latencyPassed = perQuestion.filter(q => q.latency_ok).length;
  const jointPassed = perQuestion.filter(q => q.joint_pass).length;

  const failureBreakdown: FailureBreakdown = {
    correctness_only: 0,
    directness_only: 0,
    latency_only: 0,
    correctness_and_directness: 0,
    multiple_including_latency: 0,
    total_failed: 0,
  };
  for (const q of perQuestion) {
    if (q.joint_pass) continue;
    failureBreakdown.total_failed++;
    const cFail = !q.correctness_pass;
    const dFail = !q.directness_pass;
    const lFail = !q.latency_ok;
    if (cFail && !dFail && !lFail) failureBreakdown.correctness_only++;
    else if (!cFail && dFail && !lFail) failureBreakdown.directness_only++;
    else if (!cFail && !dFail && lFail) failureBreakdown.latency_only++;
    else if (cFail && dFail && !lFail) failureBreakdown.correctness_and_directness++;
    else failureBreakdown.multiple_including_latency++;
  }

  const validLatencies = perQuestion.map(q => (q.latency.query_latency_ms >= 0 ? q.latency.query_latency_ms : q.latency.budget_ms + 1));
  const p50Ms = roundTo(nearestRankPercentile(validLatencies, 0.5), 2);
  const p95Ms = roundTo(nearestRankPercentile(validLatencies, 0.95), 2);
  const meanMs = roundTo(validLatencies.reduce((a, b) => a + b, 0) / validLatencies.length, 2);
  const maxMs = roundTo(Math.max(...validLatencies), 2);
  const p50BudgetOk = p50Ms <= pack.latency_budgets.p50_ms;
  const p95BudgetOk = p95Ms <= pack.latency_budgets.p95_ms;

  const latencySummary: AggregateLatencySummary = {
    p50_ms: p50Ms,
    p95_ms: p95Ms,
    mean_ms: meanMs,
    max_ms: maxMs,
    p50_budget_ms: pack.latency_budgets.p50_ms,
    p95_budget_ms: pack.latency_budgets.p95_ms,
    p50_budget_ok: p50BudgetOk,
    p95_budget_ok: p95BudgetOk,
    total_eval_ms: roundTo(performance.now() - evalStart, 2),
  };

  const byStratum: StratumSummary[] = STRATA.map((stratum: DirectnessStratum) => {
    const rows = perQuestion.filter(q => q.stratum === stratum);
    if (rows.length === 0) {
      return {
        stratum,
        total: 0,
        correctness_passed: 0,
        directness_passed: 0,
        latency_passed: 0,
        joint_passed: 0,
        correctness_rate: 1,
        directness_rate: 1,
        latency_pass_rate: 1,
        joint_rate: 1,
        p50_ms: 0,
        p95_ms: 0,
        mean_ms: 0,
        max_ms: 0,
      };
    }
    const lats = rows.map(r => (r.latency.query_latency_ms >= 0 ? r.latency.query_latency_ms : r.latency.budget_ms + 1));
    const cp = rows.filter(r => r.correctness_pass).length;
    const dp = rows.filter(r => r.directness_pass).length;
    const lp = rows.filter(r => r.latency_ok).length;
    const jp = rows.filter(r => r.joint_pass).length;
    return {
      stratum,
      total: rows.length,
      correctness_passed: cp,
      directness_passed: dp,
      latency_passed: lp,
      joint_passed: jp,
      correctness_rate: roundTo(cp / rows.length, 4),
      directness_rate: roundTo(dp / rows.length, 4),
      latency_pass_rate: roundTo(lp / rows.length, 4),
      joint_rate: roundTo(jp / rows.length, 4),
      p50_ms: roundTo(nearestRankPercentile(lats, 0.5), 2),
      p95_ms: roundTo(nearestRankPercentile(lats, 0.95), 2),
      mean_ms: roundTo(lats.reduce((a, b) => a + b, 0) / lats.length, 2),
      max_ms: roundTo(Math.max(...lats), 2),
    };
  });

  const byNrRule: RuleGroupSummary[] = NR_RULES.map(rule =>
    summarizeGroup(rule, perQuestion.filter(q => q.nr_rule === rule || q.tags.includes(rule.toLowerCase()))),
  );
  const simpsonsParadox = summarizeGroup(
    'simpsons-paradox',
    perQuestion.filter(q => q.tags.includes('simpsons-paradox')),
  );

  // Build reusable per-slice capability x cost x latency matrix via eval/runner/slice-matrix.ts
  const sliceRecords: SliceTrialRecord[] = perQuestion.map(q => ({
    task_id: q.question_id,
    slice: q.stratum,
    correct: q.joint_pass,
    trial: 0,
    latency_ms: q.latency.query_latency_ms >= 0 ? q.latency.query_latency_ms : q.latency.budget_ms + 1,
    cost_usd: null,
  }));
  const hasBaselines = opts.baselines !== undefined;
  if (hasBaselines && (!opts.baselines || typeof opts.baselines !== 'object' || Array.isArray(opts.baselines) || Object.keys(opts.baselines).length === 0)) {
    throw new Error('scorePackRun: baselines must be a non-empty map of slice baselines when provided');
  }
  const sliceMatrix = buildSliceMatrix(sliceRecords, {
    label: `${pack.pack_id}@${opts.mode}`,
    ...(hasBaselines ? { baselines: opts.baselines } : {}),
    thresholds: DEFAULT_REGRESSION_THRESHOLDS,
  });

  let baselineRegression: RegressionComparisonResult | null = null;
  if (hasBaselines && opts.baselines) {
    const observedMap: Record<string, SliceObserved> = {};
    for (const stratum of STRATA) {
      const rows = perQuestion.filter(q => q.stratum === stratum);
      if (rows.length === 0) continue;
      const lats = rows.map(r => (r.latency.query_latency_ms >= 0 ? r.latency.query_latency_ms : r.latency.budget_ms + 1));
      const jp = rows.filter(r => r.joint_pass).length;
      observedMap[stratum] = {
        rate: jp / rows.length,
        n: rows.length,
        mean_latency_ms: lats.reduce((a, b) => a + b, 0) / lats.length,
      };
    }
    baselineRegression = compareRegressionRun(opts.baselines, observedMap, DEFAULT_REGRESSION_THRESHOLDS);
  }

  const overallPassed =
    jointPassed === total &&
    p50BudgetOk &&
    p95BudgetOk &&
    (baselineRegression === null || baselineRegression.passed);

  const scorecard: DirectnessCorrectnessScorecard = {
    schema: SCORECARD_SCHEMA_VERSION,
    pack_id: pack.pack_id,
    pack_version: pack.version,
    pack_digest: opts.packDigest,
    visibility: pack.visibility,
    redacted: false,
    mode: opts.mode,
    install_path: opts.installPath ?? 'none',
    gbrain_version: opts.gbrainVersion ?? null,
    as_of_date: pack.as_of_date,
    evaluated_at: new Date().toISOString(),
    overall_passed: overallPassed,
    summary: {
      total_questions: total,
      correctness_passed: correctnessPassed,
      directness_passed: directnessPassed,
      latency_passed: latencyPassed,
      joint_passed: jointPassed,
      correctness_rate: roundTo(correctnessPassed / total, 4),
      directness_rate: roundTo(directnessPassed / total, 4),
      latency_pass_rate: roundTo(latencyPassed / total, 4),
      joint_rate: roundTo(jointPassed / total, 4),
      failure_breakdown: failureBreakdown,
      latency: latencySummary,
      by_stratum: byStratum,
      by_nr_rule: byNrRule,
      simpsons_paradox: simpsonsParadox,
    },
    slice_matrix: sliceMatrix,
    baseline_regression: baselineRegression,
    per_question: perQuestion,
    ...(opts.releaseCheckMeta ? { release_check_meta: opts.releaseCheckMeta } : {}),
  };

  return opts.redactSummary ? redactScorecard(scorecard) : scorecard;
}

/**
 * Strip all raw question, answer, slug, citation, and fact literal text for
 * PII-safe sharing of private opt-in pack summaries.
 */
const REDACTED_PUBLIC_TAGS = new Set<string>([
  'multi-source', 'citations', 'freshness', 'abstention', 'latency',
  'nr-01', 'nr-02', 'nr-03', 'nr-04', 'nr-05', 'nr-06',
  'simpsons-paradox', 'split-denominator', 'supersession', 'as-of-cutoff',
  'negative-control', 'retired-partition', 'fast-path',
]);

function redactReleaseCheckMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'gbrain_bin' || k === 'from_gbrain_bin' || k === 'existing_brain_home' || k === 'work_dir') {
      out[k] = '<redacted>';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = redactReleaseCheckMeta(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function redactScorecard(scorecard: DirectnessCorrectnessScorecard): DirectnessCorrectnessScorecard {
  const redactedQuestions: QuestionScore[] = scorecard.per_question.map((q, idx) => ({
    question_id: `Q-${String(idx + 1).padStart(3, '0')}`,
    stratum: q.stratum,
    tags: q.tags.filter(t => REDACTED_PUBLIC_TAGS.has(t.toLowerCase())),
    nr_rule: q.nr_rule,
    correctness_pass: q.correctness_pass,
    directness_pass: q.directness_pass,
    latency_ok: q.latency_ok,
    joint_pass: q.joint_pass,
    failure_codes: [...q.failure_codes],
    correctness: {
      pass: q.correctness.pass,
      score: q.correctness.score,
      factual_ok: q.correctness.factual_ok,
      synthesis_ok: q.correctness.synthesis_ok,
      citations_ok: q.correctness.citations_ok,
      freshness_ok: q.correctness.freshness_ok,
      abstention_ok: q.correctness.abstention_ok,
      missing_expected_facts: q.correctness.missing_expected_facts.map((_, i) => `[redacted:${i}]`),
      missing_any_of_groups: q.correctness.missing_any_of_groups.map((_, i) => [`[redacted:${i}]`]),
      matched_forbidden: q.correctness.matched_forbidden.map((_, i) => `[redacted:${i}]`),
      missing_source_evidence: [...q.correctness.missing_source_evidence],
      split_denominator_failures: q.correctness.split_denominator_failures.map(f => f.split(':')[0]!),
      missing_citations: q.correctness.missing_citations.map((_, i) => `[redacted:${i}]`),
      fabricated_citations: q.correctness.fabricated_citations.map((_, i) => `[redacted:${i}]`),
      wrong_date_citations: q.correctness.wrong_date_citations.map((_, i) => `[redacted:${i}]`),
      matched_stale: q.correctness.matched_stale.map((_, i) => `[redacted:${i}]`),
      missing_fresh: q.correctness.missing_fresh.map((_, i) => `[redacted:${i}]`),
      abstention_failure: q.correctness.abstention_failure,
      extracted_citations: q.correctness.extracted_citations.map((_, i) => ({
        slug: `[redacted:${i}]`,
        date: null,
        raw: `[redacted:${i}]`,
      })),
    },
    directness: {
      pass: q.directness.pass,
      score: q.directness.score,
      answer_first_ok: q.directness.answer_first_ok,
      conciseness_ok: q.directness.conciseness_ok,
      no_filler_ok: q.directness.no_filler_ok,
      no_bloat_ok: q.directness.no_bloat_ok,
      no_unsolicited_dump_ok: q.directness.no_unsolicited_dump_ok,
      word_count: q.directness.word_count,
      char_count: q.directness.char_count,
      line_count: q.directness.line_count,
      mention_count: q.directness.mention_count,
      matched_filler: q.directness.matched_filler.map((_, i) => `[redacted:${i}]`),
      repeated_sentences: q.directness.repeated_sentences.map((_, i) => `[redacted:${i}]`),
      matched_dump_tokens: q.directness.matched_dump_tokens.map((_, i) => `[redacted:${i}]`),
      answer_first_failure: q.directness.answer_first_failure,
    },
    latency: { ...q.latency },
  }));

  return {
    ...scorecard,
    pack_id: 'redacted-pack',
    pack_version: 'redacted',
    redacted: true,
    slice_matrix: {
      ...scorecard.slice_matrix,
      label: `redacted-pack@${scorecard.mode}`,
    },
    per_question: redactedQuestions,
    ...(scorecard.release_check_meta ? { release_check_meta: redactReleaseCheckMeta(scorecard.release_check_meta) } : {}),
  };
}

export function formatScorecardMarkdown(scorecard: DirectnessCorrectnessScorecard): string {
  const s = scorecard.summary;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines: string[] = [
    `# Directness & Correctness Scorecard (${scorecard.pack_id})`,
    '',
    `- **Verdict:** ${scorecard.overall_passed ? 'PASS' : 'FAIL'}`,
    `- **Mode:** ${scorecard.mode} (install_path: ${scorecard.install_path}, gbrain: ${scorecard.gbrain_version ?? 'n/a'})`,
    `- **Pack:** ${scorecard.pack_id} v${scorecard.pack_version} (${scorecard.visibility}, digest ${scorecard.pack_digest.slice(0, 12)}, redacted: ${scorecard.redacted})`,
    `- **As-of date:** ${scorecard.as_of_date}`,
    '',
    '## Separate and Joint Scores',
    '',
    '| Metric | Passed | Total | Rate |',
    '|---|---:|---:|---:|',
    `| Correctness | ${s.correctness_passed} | ${s.total_questions} | ${pct(s.correctness_rate)} |`,
    `| Directness | ${s.directness_passed} | ${s.total_questions} | ${pct(s.directness_rate)} |`,
    `| Latency (per-question) | ${s.latency_passed} | ${s.total_questions} | ${pct(s.latency_pass_rate)} |`,
    `| Joint (all three) | ${s.joint_passed} | ${s.total_questions} | ${pct(s.joint_rate)} |`,
    '',
    '## Aggregate Latency',
    '',
    `- p50: ${s.latency.p50_ms} ms (budget <= ${s.latency.p50_budget_ms} ms: ${s.latency.p50_budget_ok ? 'PASS' : 'FAIL'})`,
    `- p95: ${s.latency.p95_ms} ms (budget <= ${s.latency.p95_budget_ms} ms: ${s.latency.p95_budget_ok ? 'PASS' : 'FAIL'})`,
    `- mean: ${s.latency.mean_ms} ms, max: ${s.latency.max_ms} ms, total_eval: ${s.latency.total_eval_ms} ms`,
    '',
    '## By Stratum',
    '',
    '| Stratum | N | Correctness | Directness | Latency | Joint | p50 ms | p95 ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const row of s.by_stratum) {
    lines.push(
      `| ${row.stratum} | ${row.total} | ${row.correctness_passed}/${row.total} (${pct(row.correctness_rate)}) | ${row.directness_passed}/${row.total} (${pct(row.directness_rate)}) | ${row.latency_passed}/${row.total} (${pct(row.latency_pass_rate)}) | ${row.joint_passed}/${row.total} (${pct(row.joint_rate)}) | ${row.p50_ms} | ${row.p95_ms} |`,
    );
  }

  const activeRules = s.by_nr_rule.filter(r => r.total > 0);
  if (activeRules.length > 0 || s.simpsons_paradox.total > 0) {
    lines.push('', '## Network-Report (NR-01..NR-06) and Split-Denominator Checks', '');
    lines.push('| Rule | N | Correctness | Directness | Joint |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const r of [...activeRules, ...(s.simpsons_paradox.total > 0 ? [s.simpsons_paradox] : [])]) {
      lines.push(`| ${r.key} | ${r.total} | ${r.correctness_passed}/${r.total} | ${r.directness_passed}/${r.total} | ${r.joint_passed}/${r.total} |`);
    }
  }

  const failed = scorecard.per_question.filter(q => !q.joint_pass);
  if (failed.length > 0) {
    lines.push('', '## Failed Questions (up to 20)', '');
    lines.push('| Question ID | Stratum | Correctness | Directness | Latency | Failure Codes |');
    lines.push('|---|---|---|---|---|---|');
    for (const q of failed.slice(0, 20)) {
      lines.push(
        `| ${q.question_id} | ${q.stratum} | ${q.correctness_pass ? 'PASS' : 'FAIL'} | ${q.directness_pass ? 'PASS' : 'FAIL'} | ${q.latency_ok ? 'PASS' : 'FAIL'} | ${q.failure_codes.join(', ')} |`,
      );
    }
  }

  return lines.join('\n') + '\n';
}

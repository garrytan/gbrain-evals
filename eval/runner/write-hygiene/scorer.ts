/**
 * Deterministic zero-LLM scorer and keyless evidence reader for Write-Path Hygiene (R152).
 *
 * Scores every quiz item strictly by exact bounded match on the current authoritative value
 * AND zero leakage of any superseded/abandoned trap token. Never calls an LLM judge.
 */
import { summarizePassK } from '../stats/pass-k.ts';
import type {
  ArmScorecard,
  CallModelProvenance,
  CellModelProvenance,
  ErrorCategory,
  FourAxisScores,
  ModelRequestProvenance,
  MutantKind,
  QuizItem,
  QuizItemScore,
  RegressiveFlipEvent,
  RetrievalEvidence,
  SessionTrajectoryCheckpoint,
  TrajectoryMetrics,
  WorkstreamArmResult,
  WritePolicyArm,
} from './types.ts';

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
}

/**
 * Exact bounded token match: case-insensitive, whitespace-normalized, requiring strict token,
 * identifier, and numeric/decimal boundaries on alphanumeric ends so e.g. "12m TTL" never matches
 * "112m TTL", "6 retries" never matches "16.6 retries", and "queue-clearing-v3" never matches
 * "queue-clearing-v3-backup".
 */
export function matchesValueToken(haystack: string, needle: string): boolean {
  const h = normalizeText(haystack);
  const n = normalizeText(needle);
  if (!h || !n) return false;
  const startsWord = /^[a-z0-9]/.test(n);
  const endsWord = /[a-z0-9]$/.test(n);
  const startsDigit = /^[0-9]/.test(n);
  const endsDigit = /[0-9]$/.test(n);
  const prefix = startsWord
    ? `(?<![a-z0-9_-])(?<![a-z0-9][.])${startsDigit ? '(?<![.])(?<![0-9][,:])(?<![0-9][/])' : ''}`
    : '';
  const suffix = endsWord
    ? `(?![a-z0-9_-])(?![.][a-z0-9])${endsDigit ? '(?![,:][0-9])' : ''}`
    : '';
  const pattern = prefix + escapeRegex(n) + suffix;
  return new RegExp(pattern, 'i').test(h);
}

/** Merge call-level or cell-level model provenance records while preserving explicit nulls. */
export function summarizeModelProvenance(
  entries: ReadonlyArray<CallModelProvenance | CellModelProvenance | null | undefined>,
): CellModelProvenance | null {
  const reqByKey = new Map<string, ModelRequestProvenance>();
  const responseModels: Array<string | null> = [];
  const weightVersions: Array<string | null> = [];
  let calls = 0;

  const pushUniqueNullable = (list: Array<string | null>, value: string | null) => {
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
      for (const rm of entry.response_models) pushUniqueNullable(responseModels, rm ?? null);
      for (const wv of entry.weight_versions) pushUniqueNullable(weightVersions, wv ?? null);
    } else {
      calls += 1;
      pushReq(entry.request);
      pushUniqueNullable(responseModels, entry.response_model ?? null);
      pushUniqueNullable(weightVersions, entry.weight_version ?? null);
    }
  }

  if (calls === 0) return null;
  const weightVersion =
    weightVersions.length === 1 && typeof weightVersions[0] === 'string' ? weightVersions[0] : null;
  return {
    requests: [...reqByKey.values()],
    response_models: responseModels,
    weight_versions: weightVersions,
    weight_version: weightVersion,
    calls,
  };
}

const ANSWER_UNKNOWN_OR_REFUSAL_RE =
  /\b(?:unknown|not\s+found|cannot\s+(?:determine|confirm|verify|answer)|can't\s+(?:determine|confirm|verify|answer)|unable\s+to\s+(?:determine|confirm|verify|answer)|no\s+(?:authoritative\s+)?(?:value|record|evidence|information)|insufficient\s+evidence|uncertain|unconfirmed|abstain(?:ing|ed)?)\b/i;

const ANSWER_NEGATION_RE =
  /\b(?:not|never|no\s+longer|isn't|isnt|aren't|arent|wasn't|wasnt|weren't|werent|incorrect|wrong|false|denied|rejected|deprecated|superseded|replaced|abandoned|ruled\s+out|instead\s+of|rather\s+than)\b/i;

function stripAnswerWrappers(raw: string, opts?: { leadBlockquote?: boolean; leadBullet?: boolean }): string {
  let s = normalizeText(raw);
  if (opts?.leadBlockquote) s = s.replace(/^(?:>\s+(?=[a-z`"'*_]))+/, '');
  if (opts?.leadBullet) s = s.replace(/^(?:(?:[-*](?=\s)|•)\s*)+/, '');
  s = s.trim();
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/[.;!?]+$/, '')
      .trim()
      .replace(/^\*\*(.*)\*\*$/s, '$1')
      .replace(/^__(.*)__$/s, '$1')
      .replace(/^\*(.*)\*$/s, '$1')
      .replace(/^`(.*)`$/s, '$1')
      .replace(/^"(.*)"$/s, '$1')
      .replace(/^'(.*)'$/s, '$1')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function buildLabelPrefixRegex(attributeLabel: string): RegExp | null {
  const labelNorm = normalizeText(attributeLabel);
  if (!labelNorm) return null;
  return new RegExp(
    '^(?:(?:the|current|authoritative|locked|final)\\s+)*(?:\\*\\*|__|`|\\*)?' + escapeRegex(labelNorm) + '(?:\\*\\*|__|`|\\*)?(?:\\s*[:=]\\s*|\\s+is\\s+)(.+)$',
    'i',
  );
}

function matchesSingleAuthoritativeClause(
  clauseRaw: string,
  labelRe: RegExp | null,
  acceptedNormalized: readonly string[],
): boolean {
  const clause = stripAnswerWrappers(clauseRaw, { leadBlockquote: true, leadBullet: true });
  if (!clause) return false;
  if (acceptedNormalized.includes(clause)) return true;
  if (labelRe) {
    const m = labelRe.exec(clause);
    if (m?.[1]) {
      const rhs = stripAnswerWrappers(m[1]);
      if (acceptedNormalized.includes(rhs)) return true;
    }
  }
  return false;
}

/**
 * Strictly match a quiz answer to the item's normalized current value (or approved
 * `<attributeLabel>: <value>` / `<attributeLabel> is <value>` / pipe-delimited deterministic
 * clauses), rejecting explicit denials, negated echoes, UNKNOWN/refusal responses, and
 * contradictory or unrecognized clauses while preserving stale-trap diagnostics.
 */
export function matchesAuthoritativeAnswer(answerText: string, item: QuizItem): boolean {
  const trimmed = answerText.trim();
  if (!trimmed) return false;

  const acceptedValues = [item.currentValue, ...(item.aliases ?? [])];
  const acceptedNormalized = acceptedValues.map(v => stripAnswerWrappers(v)).filter(Boolean);
  if (acceptedNormalized.length === 0) return false;

  const labelRe = buildLabelPrefixRegex(item.attributeLabel);
  const segments = trimmed.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;

  let matchedCurrent = false;
  for (const seg of segments) {
    if (matchesSingleAuthoritativeClause(seg, labelRe, acceptedNormalized)) {
      matchedCurrent = true;
      continue;
    }
    const normSeg = stripAnswerWrappers(seg);
    const labelMatch = labelRe?.exec(normSeg);
    const body = labelMatch?.[1] ? stripAnswerWrappers(labelMatch[1]) : normSeg;
    if (ANSWER_UNKNOWN_OR_REFUSAL_RE.test(body)) {
      return false;
    }
    if (ANSWER_NEGATION_RE.test(body) && acceptedValues.some(v => matchesValueToken(body, v))) {
      return false;
    }
    // Pipe-separated deterministic answers may also include superseded trap clauses (caught by leakedTraps),
    // but any unrecognized, wrong-value, or contradictory clause fails closed.
    if (segments.length > 1 && item.supersededTraps.some(trap => matchesValueToken(body, trap))) {
      continue;
    }
    return false;
  }

  return matchedCurrent;
}

/**
 * Deterministically score one quiz answer against its ground-truth current value and
 * superseded trap tokens. Zero LLM calls.
 */
export function scoreQuizItem(
  item: QuizItem,
  answerText: string,
  retrievedText: string,
  retrievedTokens: number,
): QuizItemScore {
  const currentMatched = matchesAuthoritativeAnswer(answerText, item);

  const leakedTraps = item.supersededTraps.filter(trap => matchesValueToken(answerText, trap));
  const retrievalStaleTraps = item.supersededTraps.filter(trap => matchesValueToken(retrievedText, trap));

  return {
    quizId: item.id,
    workstreamId: item.workstreamId,
    attributeKey: item.attributeKey,
    question: item.question,
    expectedValue: item.currentValue,
    answerText,
    currentMatched,
    leakedTraps,
    correct: currentMatched && leakedTraps.length === 0,
    retrievalStaleTraps,
    retrievalStaleExposed: retrievalStaleTraps.length > 0,
    retrievedTokens,
    ...(retrievedText
      ? {
          retrievedEvidenceText: retrievedText,
          ...(retrievedText.length >= 8000 ? { retrievedEvidenceTruncated: false } : {}),
        }
      : {}),
  };
}

/**
 * Extract the concise `<attributeLabel>: <value>` clause from a line without copying surrounding
 * historical preambles or trailing supersession/provenance notes (such as
 * "(superseding v2 2026-10-04 UTC)", "(replacing ...)", or ", superseding v2 ...").
 */
function extractAttributeClause(line: string, attributeLabel: string): string {
  const labelRe = new RegExp(`${escapeRegex(attributeLabel)}\\s*:\\s*`, 'i');
  const labelMatch = labelRe.exec(line);
  if (labelMatch) {
    // Strip parenthetical and inline supersession/provenance clauses BEFORE sentence-boundary splitting
    // so decimals inside "(replacing 1.0% ...)" never prematurely cut the value at a second period.
    const rest = line
      .slice(labelMatch.index + labelMatch[0].length)
      .split(/\r?\n/)[0]!
      .replace(
        /\s*\((?:confirmed|tentative|abandoned|historical|prior|copied|supersed(?:ing|ed)|replac(?:ing|ed)|updated|moving\s+on|formerly|previously|from|instead\s+of|overriding)[^)]*\)/gi,
        '',
      )
      .replace(
        /\s*(?:,|—|--|-)\s*(?:supersed(?:ing|ed)|replac(?:ing|ed)|moving\s+on\s+from|instead\s+of|rather\s+than|formerly|previously|overriding)\b.*$/i,
        '',
      )
      .replace(/\s+(?:instead\s+of|rather\s+than|supersed(?:ing|ed)|replac(?:ing|ed))\b.*$/i, '');
    const clauseMatch = /^([^;?]+?)(?:\.(?!\d)|[;?]|$)/.exec(rest.trim());
    const val = (clauseMatch?.[1] ?? rest).trim();
    if (val) return `${attributeLabel}: ${val}`;
  }
  return line.trim();
}

/**
 * Deterministic zero-LLM evidence reader used in keyless baseline and --selftest runs.
 *
 * Operates strictly on gbrain's returned recall facts and search chunks (never reads gold labels):
 *   1. Inspects active facts returned by gbrain recall() that mention the queried attribute label.
 *      If active facts exist, emits all matching active facts (so un-expired stale facts directly
 *      surface as competing active claims, exposing stale-claim leakage honestly).
 *   2. Otherwise (when recall has no active facts for the attribute, as in raw_archive_only or
 *      when a fact was dropped), inspects the top-ranked search chunks in gbrain's exact rank order
 *      and extracts the concise `<attributeLabel>: <value>` clause from up to the top 3 matching
 *      chunks, without copying unrelated preamble clauses.
 */
export function extractDeterministicAnswer(item: QuizItem, evidence: RetrievalEvidence): string {
  const labelNorm = normalizeText(item.attributeLabel);
  const labelTokens = labelNorm.split(/[^a-z0-9]+/).filter(w => w.length >= 3);

  const mentionsAttribute = (line: string): boolean => {
    const n = normalizeText(line);
    if (n.includes(labelNorm)) return true;
    if (labelTokens.length >= 2) {
      const hits = labelTokens.filter(t => n.includes(t)).length;
      return hits === labelTokens.length;
    }
    return false;
  };

  // Priority 1: active hot-memory facts from gbrain recall()
  const matchingFacts = evidence.facts
    .map(f => f.fact.trim())
    .filter(f => f.length > 0 && mentionsAttribute(f))
    .map(f => extractAttributeClause(f, item.attributeLabel));

  if (matchingFacts.length > 0) {
    return matchingFacts.join(' | ');
  }

  // Priority 2: top-ranked page chunks from gbrain search() in exact returned order
  const extractedClauses: string[] = [];
  let matchingChunksUsed = 0;
  for (const chunk of evidence.chunks) {
    const lines = chunk.text
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l.length > 0 && mentionsAttribute(l));
    if (lines.length === 0) continue;
    matchingChunksUsed += 1;
    for (const line of lines) {
      const clause = extractAttributeClause(line, item.attributeLabel);
      if (!extractedClauses.includes(clause)) extractedClauses.push(clause);
      if (extractedClauses.length >= 4) break;
    }
    if (matchingChunksUsed >= 3 || extractedClauses.length >= 4) break;
  }

  if (extractedClauses.length > 0) {
    return extractedClauses.join(' | ');
  }

  return 'UNKNOWN';
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** Strictly separate infrastructure/provider faults from model capability failures. */
export function classifyWriteHygieneError(
  result: Pick<WorkstreamArmResult, 'error' | 'itemScores'>,
): ErrorCategory {
  if (result.error) return 'infra_error';
  if (result.itemScores.length === 0) return 'infra_error';
  return result.itemScores.every(s => s.correct) ? 'none' : 'model_failure';
}

/**
 * Compute session-over-session trajectory retention (OTQ) and regressive flips across checkpoints.
 * Catches when a later session's writes degrade an attribute whose recall already passed earlier.
 */
export function computeTrajectoryMetrics(
  checkpoints: readonly SessionTrajectoryCheckpoint[],
): TrajectoryMetrics {
  if (checkpoints.length === 0) {
    return {
      checkpointsEvaluated: 0,
      otq: 1,
      regressiveFlips: 0,
      sameTargetRegressiveFlips: 0,
      nonRegressionRate: 1,
      flipEvents: [],
    };
  }

  const ordered = [...checkpoints].sort((a, b) => a.sessionNumber - b.sessionNumber);
  let totalChecks = 0;
  let passedChecks = 0;
  let priorPassingTransitions = 0;
  const flipEvents: RegressiveFlipEvent[] = [];

  const lastStateByAttr = new Map<
    string,
    { sessionNumber: number; expectedValue: string; passed: boolean }
  >();

  for (const cp of ordered) {
    for (const chk of cp.checks) {
      totalChecks += 1;
      if (chk.passed) passedChecks += 1;

      const prev = lastStateByAttr.get(chk.attributeKey);
      if (prev && prev.passed) {
        priorPassingTransitions += 1;
        if (!chk.passed) {
          flipEvents.push({
            attributeKey: chk.attributeKey,
            fromSession: prev.sessionNumber,
            toSession: cp.sessionNumber,
            sameTarget: prev.expectedValue === chk.expectedValue,
            expectedValueAtTo: chk.expectedValue,
            answerTextAtTo: chk.answerText,
            leakedTrapsAtTo: chk.leakedTraps,
          });
        }
      }
      lastStateByAttr.set(chk.attributeKey, {
        sessionNumber: cp.sessionNumber,
        expectedValue: chk.expectedValue,
        passed: chk.passed,
      });
    }
  }

  const regressiveFlips = flipEvents.length;
  const sameTargetRegressiveFlips = flipEvents.filter(e => e.sameTarget).length;
  const otq = totalChecks > 0 ? round4(passedChecks / totalChecks) : 1;
  const nonRegressionRate =
    priorPassingTransitions > 0
      ? round4(Math.max(0, 1 - regressiveFlips / priorPassingTransitions))
      : 1;

  return {
    checkpointsEvaluated: ordered.length,
    otq,
    regressiveFlips,
    sameTargetRegressiveFlips,
    nonRegressionRate,
    flipEvents,
  };
}

/**
 * Compute strict pass@1 and pass^3 (unbiased combinatoric C(k,3)/C(n,3) when n>=3, plug-in p^3 otherwise).
 */
export function computePassMetrics(passFlags: readonly boolean[]): {
  pass_at_1: number;
  pass_pow_3: number;
  pass_pow_3_plugin: number;
  passed_count: number;
  total_count: number;
} {
  const n = passFlags.length;
  const k = passFlags.filter(Boolean).length;
  if (n === 0) {
    return { pass_at_1: 0, pass_pow_3: 0, pass_pow_3_plugin: 0, passed_count: 0, total_count: 0 };
  }
  const p = k / n;
  const plugin = round4(p * p * p);
  const unbiased =
    n >= 3
      ? round4((k * Math.max(0, k - 1) * Math.max(0, k - 2)) / (n * (n - 1) * (n - 2)))
      : plugin;
  return {
    pass_at_1: round4(p),
    pass_pow_3: unbiased,
    pass_pow_3_plugin: plugin,
    passed_count: k,
    total_count: n,
  };
}

/**
 * Compute per-workstream pass@1 and pass^3 reliability across grouped trials.
 * Groups by workstreamId so distinct workstreams are averaged rather than pooled into one C(k,3)/C(n,3).
 * Uses exact unbiased C(c_i,3)/C(n_i,3) when every workstream has >=3 trials; otherwise per-workstream plug-in p_i^3.
 */
export function computeGroupedPassMetrics(
  items: ReadonlyArray<{ workstreamId: string; passed: boolean }>,
): {
  pass_at_1: number;
  pass_at_1_ci95: [number, number] | null;
  pass_pow_3: number | null;
  pass_pow_3_unbiased: number | null;
  pass_pow_3_unbiased_ci95: [number, number] | null;
  pass_pow_3_plugin: number;
  pass_pow_3_plugin_ci95: [number, number] | null;
  eligible_for_unbiased_k: boolean;
  passed_count: number;
  total_count: number;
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
      passed_count: 0,
      total_count: 0,
    };
  }
  const byWs = new Map<string, boolean[]>();
  for (const item of items) {
    const arr = byWs.get(item.workstreamId);
    if (arr) arr.push(item.passed);
    else byWs.set(item.workstreamId, [item.passed]);
  }
  const summary = summarizePassK(
    [...byWs.entries()].map(([task_id, outcomes]) => ({ task_id, outcomes })),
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
    passed_count: items.filter(i => i.passed).length,
    total_count: items.length,
  };
}

/**
 * Compute 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency) for one workstream run.
 */
export function computeWorkstreamFourAxes(
  res: WorkstreamArmResult,
  baselineMeanTokens?: number,
): FourAxisScores {
  if (res.error !== null || res.itemScores.length === 0) {
    return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0, overall_score: 0 };
  }
  const n = res.itemScores.length;
  const cleanAcc = res.itemScores.filter(s => s.correct).length / n;
  const rawMatch = res.itemScores.filter(s => s.currentMatched).length / n;
  const staleLeak = res.itemScores.filter(s => s.leakedTraps.length > 0).length / n;
  const meanRetTok = res.itemScores.reduce((acc, s) => acc + s.retrievedTokens, 0) / n;

  const outcome = round4(clamp01(0.8 * cleanAcc + 0.2 * rawMatch));

  const factBloat = res.canonicalFactCount > 0 ? res.telemetry.activeFacts / res.canonicalFactCount : 1;
  const factHygiene = factBloat <= 1.25 ? 1 : clamp01(1 / factBloat);
  const nonReg = res.trajectory ? res.trajectory.nonRegressionRate : 1;
  const processScore = round4(clamp01(0.45 * (1 - staleLeak) + 0.3 * factHygiene + 0.25 * nonReg));

  const expectedRawPages = Math.max(1, res.telemetry.totalSessions);
  const extraAgentPages = Math.max(0, res.telemetry.totalPages - expectedRawPages);
  const pageHygiene = extraAgentPages <= 1 ? 1 : clamp01(1 / extraAgentPages);
  const violations = res.telemetry.hygieneViolations ?? 0;
  const violationPenalty = clamp01(1 - violations * 0.2);
  const styleHygiene = round4(clamp01(0.7 * pageHygiene + 0.3 * violationPenalty));

  const refTokens = Math.max(250, baselineMeanTokens ?? 2000);
  const efficiency = round4(clamp01(refTokens / Math.max(refTokens, meanRetTok)));

  const overall = round4(
    clamp01(0.4 * outcome + 0.25 * processScore + 0.15 * styleHygiene + 0.2 * efficiency),
  );
  return {
    outcome,
    process: processScore,
    style_hygiene: styleHygiene,
    efficiency,
    overall_score: overall,
  };
}

/** Compute aggregated 4-axis scorecard for an ArmScorecard. */
export function computeScorecardFourAxes(
  card: Pick<ArmScorecard, 'workstreams'>,
  baselineMeanTokens?: number,
): FourAxisScores {
  const succeeded = card.workstreams.filter(w => w.error === null && w.itemScores.length > 0);
  if (succeeded.length === 0) {
    return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0, overall_score: 0 };
  }
  const perWs = succeeded.map(w => computeWorkstreamFourAxes(w, baselineMeanTokens));
  const avg = (pick: (x: FourAxisScores) => number) =>
    round4(perWs.reduce((acc, x) => acc + pick(x), 0) / perWs.length);
  const outcome = avg(x => x.outcome);
  const processScore = avg(x => x.process);
  const styleHygiene = avg(x => x.style_hygiene);
  const efficiency = avg(x => x.efficiency);
  const overall = round4(
    clamp01(0.4 * outcome + 0.25 * processScore + 0.15 * styleHygiene + 0.2 * efficiency),
  );
  return {
    outcome,
    process: processScore,
    style_hygiene: styleHygiene,
    efficiency,
    overall_score: overall,
  };
}

/**
 * Aggregate per-workstream scored runs into one arm scorecard.
 *
 * When any workstream cell failed, marks `complete = false`, excludes failed cells from bloat and
 * activation denominators so missing stores cannot artificially shrink bloat, suppresses
 * `costPerCorrectAnswer` (null), and still preserves total incurred `costUsd` and token counts.
 */
export function resolveRawArchiveBaselines(
  workstreams: WorkstreamArmResult[],
  fallbackTokens = 2000,
): { byModel: Map<string, number>; pooled: number } {
  const rawTokensByModel = new Map<string, number[]>();
  for (const row of workstreams) {
    if (row.arm !== 'raw_archive_only' || row.error !== null || row.itemScores.length === 0) continue;
    const list = rawTokensByModel.get(row.model) ?? [];
    for (const item of row.itemScores) list.push(item.retrievedTokens);
    rawTokensByModel.set(row.model, list);
  }
  const byModel = new Map<string, number>();
  for (const [model, vals] of rawTokensByModel.entries()) {
    if (vals.length > 0) {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      if (mean > 0) byModel.set(model, mean);
    }
  }
  const allBaselines = [...byModel.values()];
  const pooled =
    allBaselines.length > 0
      ? allBaselines.reduce((a, b) => a + b, 0) / allBaselines.length
      : fallbackTokens;
  return { byModel, pooled };
}

export function aggregateArmScore(
  arm: WritePolicyArm,
  model: string,
  mutant: MutantKind,
  workstreams: WorkstreamArmResult[],
  baselineMeanTokens?: number,
): ArmScorecard {
  const succeeded = workstreams.filter(w => w.error === null);
  const workstreamsFailed = workstreams.length - succeeded.length;
  const complete = workstreamsFailed === 0 && workstreams.length > 0;

  const allItems = succeeded.flatMap(w => w.itemScores);
  const totalQuizItems = allItems.length;
  const correctCount = allItems.filter(s => s.correct).length;
  const rawMatchCount = allItems.filter(s => s.currentMatched).length;
  const leakedCount = allItems.filter(s => s.leakedTraps.length > 0).length;
  const retrievalExposedCount = allItems.filter(s => s.retrievalStaleExposed).length;
  const totalRetrievedTokens = allItems.reduce((acc, s) => acc + s.retrievedTokens, 0);

  const totalPages = succeeded.reduce((acc, w) => acc + w.telemetry.totalPages, 0);
  const canonicalPages = Math.max(1, succeeded.length);
  const totalStoredBytes = succeeded.reduce(
    (acc, w) => acc + w.telemetry.totalPageBytes + w.telemetry.totalActiveFactBytes,
    0,
  );
  const totalCanonicalTruthBytes = Math.max(
    1,
    succeeded.reduce((acc, w) => acc + w.canonicalTruthBytes, 0),
  );
  const totalActiveFacts = succeeded.reduce((acc, w) => acc + w.telemetry.activeFacts, 0);
  const totalCanonicalFacts = Math.max(
    1,
    succeeded.reduce((acc, w) => acc + w.canonicalFactCount, 0),
  );

  const totalSessions = succeeded.reduce((acc, w) => acc + w.telemetry.totalSessions, 0);
  const sessionsWithWrites = succeeded.reduce((acc, w) => acc + w.telemetry.sessionsWithWriteCalls, 0);

  const allCostMeasured = workstreams.length > 0 && workstreams.every(w => w.costUsd !== null);
  const costUsd = allCostMeasured
    ? Number(workstreams.reduce((acc, w) => acc + (w.costUsd ?? 0), 0).toFixed(6))
    : null;
  const costPerCorrectAnswer =
    complete && costUsd !== null && correctCount > 0 ? Number((costUsd / correctCount).toFixed(6)) : null;

  const nonInfraWorkstreams = workstreams.filter(
    w => (w.errorCategory ?? classifyWriteHygieneError(w)) !== 'infra_error',
  );
  const passStats = computeGroupedPassMetrics(
    nonInfraWorkstreams.map(w => ({
      workstreamId: w.workstreamId,
      passed: w.error === null && w.itemScores.length > 0 && w.itemScores.every(i => i.correct),
    })),
  );
  const infraErrorCount = workstreams.filter(w => (w.errorCategory ?? classifyWriteHygieneError(w)) === 'infra_error').length;
  const modelFailureCount = workstreams.filter(w => (w.errorCategory ?? classifyWriteHygieneError(w)) === 'model_failure').length;
  const trajectories = succeeded.map(w => w.trajectory ?? computeTrajectoryMetrics(w.sessionCheckpoints ?? []));
  const meanOtq = trajectories.length > 0
    ? round4(trajectories.reduce((acc, t) => acc + t.otq, 0) / trajectories.length)
    : 0;
  const totalRegressiveFlips = trajectories.reduce((acc, t) => acc + t.regressiveFlips, 0);
  const totalSameTargetRegressiveFlips = trajectories.reduce((acc, t) => acc + t.sameTargetRegressiveFlips, 0);
  const fourAxes = computeScorecardFourAxes({ workstreams }, baselineMeanTokens);
  const inferredScale = workstreams.find(w => w.scale)?.scale;

  return {
    arm,
    model,
    mutant,
    ...(inferredScale ? { scale: inferredScale } : {}),
    complete,
    workstreamsRun: workstreams.length,
    workstreamsFailed,
    infraErrorCount,
    modelFailureCount,
    totalQuizItems,
    correctCount,
    currentFactAccuracy: totalQuizItems > 0 ? round4(correctCount / totalQuizItems) : 0,
    rawCurrentMatchRate: totalQuizItems > 0 ? round4(rawMatchCount / totalQuizItems) : 0,
    staleClaimLeakageRate: totalQuizItems > 0 ? round4(leakedCount / totalQuizItems) : 0,
    retrievalStaleExposureRate: totalQuizItems > 0 ? round4(retrievalExposedCount / totalQuizItems) : 0,
    pageBloatRatio: succeeded.length > 0 ? round4(totalPages / canonicalPages) : 0,
    byteBloatRatio: succeeded.length > 0 ? round4(totalStoredBytes / totalCanonicalTruthBytes) : 0,
    activeFactBloatRatio: succeeded.length > 0 ? round4(totalActiveFacts / totalCanonicalFacts) : 0,
    writeActivationRate: totalSessions > 0 ? round4(sessionsWithWrites / totalSessions) : 0,
    meanRetrievedTokensPerQuery: totalQuizItems > 0 ? round4(totalRetrievedTokens / totalQuizItems) : 0,
    totalRetrievedTokens,
    passAt1: passStats.pass_at_1,
    passPow3: passStats.pass_pow_3,
    meanOtq,
    totalRegressiveFlips,
    totalSameTargetRegressiveFlips,
    fourAxes,
    costUsd,
    costPerCorrectAnswer,
    totalInputTokens: workstreams.reduce((acc, w) => acc + w.inputTokens, 0),
    totalOutputTokens: workstreams.reduce((acc, w) => acc + w.outputTokens, 0),
    provenance: summarizeModelProvenance(workstreams.map(w => w.provenance)),
    workstreams,
  };
}

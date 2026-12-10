/**
 * Deterministic zero-LLM scorer and keyless evidence reader for Write-Path Hygiene (R152).
 *
 * Scores every quiz item strictly by exact bounded match on the current authoritative value
 * AND zero leakage of any superseded/abandoned trap token. Never calls an LLM judge.
 */
import type {
  ArmScorecard,
  MutantKind,
  QuizItem,
  QuizItemScore,
  RetrievalEvidence,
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
 * Exact bounded token match: case-insensitive, whitespace-normalized, requiring non-alphanumeric
 * boundaries on alphanumeric ends so e.g. "12m TTL" never matches "112m TTL" and "4 retries" never
 * matches "14 retries".
 */
export function matchesValueToken(haystack: string, needle: string): boolean {
  const h = normalizeText(haystack);
  const n = normalizeText(needle);
  if (!h || !n) return false;
  const startsWord = /^[a-z0-9]/.test(n);
  const endsWord = /[a-z0-9]$/.test(n);
  const prefix = startsWord ? '(?<![a-z0-9])' : '';
  const suffix = endsWord ? '(?![a-z0-9])' : '';
  const pattern = prefix + escapeRegex(n) + suffix;
  return new RegExp(pattern, 'i').test(h);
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
  const acceptedValues = [item.currentValue, ...(item.aliases ?? [])];
  const currentMatched = acceptedValues.some(v => matchesValueToken(answerText, v));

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
  };
}

/**
 * Extract the concise `<attributeLabel>: <value>` clause from a line without copying surrounding
 * historical preambles (such as "superseding prior v2 (...). Locked <label>: <value>.").
 */
function extractAttributeClause(line: string, attributeLabel: string): string {
  const re = new RegExp(`${escapeRegex(attributeLabel)}\\s*:\\s*([^\\n;?.]+(?:\\.\\d+[^\\n;?.]*)?)`, 'i');
  const m = re.exec(line);
  if (m && m[1]) {
    const val = m[1].trim().replace(/\s*\((?:confirmed|tentative|abandoned|historical|prior|copied)[^)]*\)\s*$/i, '').trim();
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

/**
 * Aggregate per-workstream scored runs into one arm scorecard.
 *
 * When any workstream cell failed, marks `complete = false`, excludes failed cells from bloat and
 * activation denominators so missing stores cannot artificially shrink bloat, suppresses
 * `costPerCorrectAnswer` (null), and still preserves total incurred `costUsd` and token counts.
 */
export function aggregateArmScore(
  arm: WritePolicyArm,
  model: string,
  mutant: MutantKind,
  workstreams: WorkstreamArmResult[],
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

  return {
    arm,
    model,
    mutant,
    complete,
    workstreamsRun: workstreams.length,
    workstreamsFailed,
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
    costUsd,
    costPerCorrectAnswer,
    totalInputTokens: workstreams.reduce((acc, w) => acc + w.inputTokens, 0),
    totalOutputTokens: workstreams.reduce((acc, w) => acc + w.outputTokens, 0),
    workstreams,
  };
}

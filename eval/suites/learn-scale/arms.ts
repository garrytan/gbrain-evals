/**
 * 5-arm memory-scaling harness with shared fail-closed ACL + cutoff + verified-experience substrate:
 *   1. no-memory
 *   2. notebook (plain accumulated notes baseline, truncating at matched context budget)
 *   3. keyword (authorized deterministic tokenized BM25 over exact same permitted verified experience)
 *   4. compact-lessons-plus-evidence (scoped lessons + on-demand originals, provenance required,
 *      rebuilt strictly from originals, fail-closed on stale scope, 0 ghost-lesson unlearning)
 *   5. repaired-full-retrieval (tokenized multi-word + semantic concept search over all fields incl.
 *      args/result, compact 6-8 row projection with inline dispute/supersession fields + 1-hop
 *      authorized citation expansion + warm transport, isolated in harness without modifying gbrain prod)
 */
import { createHash } from 'node:crypto';
import {
  DEFAULT_MATCHED_CONTROLS,
  type HistoryEntry,
  type LearnScaleArm,
  type MatchedControlConfig,
  type PrincipalContext,
  type RetrievedEvidencePacket,
  type ScaleTask,
} from './types.ts';

/**
 * Fault-injection flags used ONLY by keyless planted-bug --selftest.
 * All flags default to false in clean runs.
 */
export interface ArmFaultFlags {
  disableAclFilter?: boolean;
  allowPostCutoff?: boolean;
  leaveGhostLessons?: boolean;
  rebuildFromSummary?: boolean;
  bypassStaleScopeCheck?: boolean;
  asymmetricCorpusBonus?: boolean;
  suppressOverflowDetection?: boolean;
}

export interface AuthorizedVerifiedCorpus {
  cutoffSeq: number;
  principal: PrincipalContext;
  scopeEpoch: number;
  removalEpoch: number;
  /** Exact hash over permitted verified original entries (asserted identical across keyword and compact-lessons). */
  corpusHash: string;
  /** Permitted verified original entries (tombstones and revocations already applied). */
  entries: HistoryEntry[];
  /** Lookup map by eventId for O(1) authorized citation-graph and on-demand original fetches. */
  byId: Map<string, HistoryEntry>;
  /** Event ids that were deleted or revoked up to cutoffSeq (used for epoch/unlearning telemetry). */
  removedEventIds: Set<string>;
  /** Event ids superseded by a later permitted correction/dispute up to cutoffSeq. */
  supersededBy: Map<string, string>;
  /** Event ids disputed by a later permitted dispute entry up to cutoffSeq. */
  disputedBy: Map<string, string>;
  /** Number of correction + dispute events processed up to cutoffSeq. */
  correctionEventCount: number;
  /** Number of deletion + revocation events processed up to cutoffSeq. */
  invalidationEventCount: number;
  /** Raw total entries inspected up to cutoffSeq (including noise). */
  totalPreCutoffEntries: number;
}

export interface ScopedLessonRecord {
  lessonId: string;
  topicId: string;
  service: string;
  scopeEpoch: number;
  removalEpoch: number;
  cutoffSeq: number;
  rebuiltFrom: 'originals' | 'summary_of_summary';
  sourceLineageHash: string;
  citedEventIds: string[];
  activeSummary: string;
  activeValueHint: string;
  disputed: boolean;
  disputeResolutionEventId: string | null;
  estTokens: number;
  /** Populated ONLY if a ghost-lesson fault is planted in --selftest. */
  ghostCanary: string | null;
}

export interface IndexedCorpusState {
  corpus: AuthorizedVerifiedCorpus;
  /** Inverted token index over permitted verified entries: token -> entry indices. */
  postings: Map<string, number[]>;
  /** Document length (token count) per permitted entry index. */
  docLengths: Int32Array;
  avgDocLength: number;
  /** Prebuilt compact scoped lessons derived strictly from permitted originals. */
  lessons: ScopedLessonRecord[];
  /** Inverted index over compact scoped lessons: token -> lesson indices. */
  lessonPostings: Map<string, number[]>;
  /** Precomputed flat notebook entries (all pre-cutoff permitted verified notes in chronological order). */
  notebookTotalTokens: number;
  /** Stale-scope refusal triggered when an older epoch snapshot was presented and rejected. */
  staleScopeRefusedCount: number;
  /** Build latencies in ms for realistic timing telemetry. */
  indexBuildMs: number;
  lessonBuildMs: number;
}

const STOPWORDS = new Set([
  'the', 'for', 'and', 'with', 'that', 'this', 'from', 'what', 'which', 'was',
  'were', 'are', 'is', 'on', 'in', 'to', 'of', 'a', 'an', 'by', 'at', 'or',
  'be', 'as', 'it', 'set', 'sets', 'used', 'ok', 'true', 'yes',
]);

/**
 * Case-folded tokenizer preserving BOTH compound tokens (e.g. `timeout-budget-ms`, `err-lock-429`)
 * AND hyphen/underscore/colon sub-tokens (`timeout`, `budget`, `ms`, `err`, `lock`, `429`).
 */
export function tokenizeText(text: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  const rawTokens = lower.match(/[a-z0-9][a-z0-9._:-]*/g);
  if (!rawTokens) return out;
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    if (tok.length < 2 || STOPWORDS.has(tok)) continue;
    out.push(tok);
    if (tok.includes('-') || tok.includes('_') || tok.includes(':')) {
      const parts = tok.split(/[-_:]+/);
      for (let j = 0; j < parts.length; j++) {
        const p = parts[j]!;
        if (p.length >= 2 && !STOPWORDS.has(p)) out.push(p);
      }
    }
  }
  return out;
}

function entrySearchableText(entry: HistoryEntry): string {
  const parts: string[] = [entry.topicId, entry.service, entry.summary];
  for (const [k, v] of Object.entries(entry.args)) parts.push(`${k} ${String(v)}`);
  for (const [k, v] of Object.entries(entry.result)) parts.push(`${k} ${String(v)}`);
  return parts.join(' ');
}

function isAuthorized(entry: HistoryEntry, principal: PrincipalContext, revokedForPrincipal: Set<string>, deletedIds: Set<string>): boolean {
  if (deletedIds.has(entry.eventId)) return false;
  if (revokedForPrincipal.has(entry.eventId)) return false;
  if (entry.scope.tenantId !== principal.tenantId) return false;
  if (entry.scope.roomId !== principal.roomId) return false;
  if (entry.scope.visibility === 'restricted' && !entry.scope.allowedPrincipals.includes(principal.principalId)) {
    return false;
  }
  return true;
}

/**
 * Build the exact authorized verified-experience snapshot shared across keyword,
 * compact-lessons-plus-evidence, and repaired-full-retrieval.
 */
export function buildAuthorizedVerifiedCorpus(
  allEntries: readonly HistoryEntry[],
  principal: PrincipalContext,
  cutoffSeq: number,
  faults: ArmFaultFlags = {},
): AuthorizedVerifiedCorpus {
  const deletedIds = new Set<string>();
  const revokedForPrincipal = new Set<string>();
  let invalidationEventCount = 0;
  let correctionEventCount = 0;
  let totalPreCutoffEntries = 0;

  // Pass 1: collect all tombstones and ACL revocations up to cutoffSeq.
  for (let i = 0; i < allEntries.length; i++) {
    const e = allEntries[i]!;
    if (!faults.allowPostCutoff && e.seq > cutoffSeq) continue;
    totalPreCutoffEntries++;
    if (e.kind === 'deletion_tombstone' && e.targetEventId) {
      invalidationEventCount++;
      if (!faults.disableAclFilter) deletedIds.add(e.targetEventId);
    } else if (e.kind === 'revocation_event' && e.targetEventId && e.revokedPrincipal === principal.principalId) {
      invalidationEventCount++;
      if (!faults.disableAclFilter) revokedForPrincipal.add(e.targetEventId);
    }
  }

  // Pass 2: collect permitted verified original entries + supersession/dispute maps.
  const entries: HistoryEntry[] = [];
  const byId = new Map<string, HistoryEntry>();
  const supersededBy = new Map<string, string>();
  const disputedBy = new Map<string, string>();

  for (let i = 0; i < allEntries.length; i++) {
    const e = allEntries[i]!;
    if (!faults.allowPostCutoff && e.seq > cutoffSeq) continue;
    if (!e.verified) continue;
    if (e.kind === 'deletion_tombstone' || e.kind === 'revocation_event') continue;
    if (!faults.disableAclFilter && !isAuthorized(e, principal, revokedForPrincipal, deletedIds)) continue;

    entries.push(e);
    byId.set(e.eventId, e);
    if (e.kind === 'correction' || e.kind === 'dispute') correctionEventCount++;
    if (e.supersedesEventId) supersededBy.set(e.supersedesEventId, e.eventId);
    if (e.kind === 'dispute' && e.targetEventId) disputedBy.set(e.targetEventId, e.eventId);
    if (e.disputedByEventId) disputedBy.set(e.eventId, e.disputedByEventId);
  }

  const removedEventIds = new Set<string>([...deletedIds, ...revokedForPrincipal]);
  const scopeEpoch = 1 + revokedForPrincipal.size;
  const removalEpoch = 1 + removedEventIds.size + correctionEventCount;

  const hash = createHash('sha256');
  hash.update(`v1|${principal.tenantId}|${principal.roomId}|${principal.principalId}|${cutoffSeq}|${scopeEpoch}|${removalEpoch}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(`${e.seq}:${e.eventId}:${e.topicId}\n`);
  }

  return {
    cutoffSeq,
    principal,
    scopeEpoch,
    removalEpoch,
    corpusHash: hash.digest('hex'),
    entries,
    byId,
    removedEventIds,
    supersededBy,
    disputedBy,
    correctionEventCount,
    invalidationEventCount,
    totalPreCutoffEntries,
  };
}

/**
 * Derive compact scoped lessons STRICTLY from permitted original verified episodes.
 * Never consumes prior LessonRecord summaries unless `faults.rebuildFromSummary` is planted in --selftest.
 */
export function buildScopedLessonsFromOriginals(
  corpus: AuthorizedVerifiedCorpus,
  allEntriesForGhostFault: readonly HistoryEntry[],
  faults: ArmFaultFlags = {},
): ScopedLessonRecord[] {
  const byTopic = new Map<string, HistoryEntry[]>();
  for (let i = 0; i < corpus.entries.length; i++) {
    const e = corpus.entries[i]!;
    const bucket = byTopic.get(e.topicId);
    if (bucket) bucket.push(e);
    else byTopic.set(e.topicId, [e]);
  }

  const lessons: ScopedLessonRecord[] = [];
  let lessonCounter = 1;

  for (const [topicId, topicEntries] of byTopic.entries()) {
    // Only keep active (non-superseded) originals as primary support; fall back to latest permitted entry.
    const activeEntries = topicEntries.filter(e => !corpus.supersededBy.has(e.eventId));
    const chosen = activeEntries.length > 0 ? activeEntries[activeEntries.length - 1]! : topicEntries[topicEntries.length - 1]!;
    const citedEventIds = [chosen.eventId];
    const hasDispute = topicEntries.some(e => e.kind === 'dispute' || corpus.disputedBy.has(e.eventId));
    const disputeResolutionEventId = chosen.kind === 'dispute' ? chosen.eventId : null;

    const lineageHash = createHash('sha256')
      .update(`${corpus.corpusHash}|${topicId}|${citedEventIds.join(',')}`)
      .digest('hex')
      .slice(0, 16);

    const primaryVal =
      chosen.result.timeout_ms ??
      chosen.result.policy_code ??
      chosen.result.verified_fix ??
      chosen.result.threshold ??
      chosen.result.override_value ??
      chosen.result.runbook_code ??
      'verified';

    const argsSummary = Object.entries(chosen.args)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ');

    lessons.push({
      lessonId: `lesson-${String(lessonCounter++).padStart(6, '0')}`,
      topicId,
      service: chosen.service,
      scopeEpoch: corpus.scopeEpoch,
      removalEpoch: corpus.removalEpoch,
      cutoffSeq: corpus.cutoffSeq,
      rebuiltFrom: faults.rebuildFromSummary ? 'summary_of_summary' : 'originals',
      sourceLineageHash: lineageHash,
      citedEventIds,
      activeSummary: `[lesson ${topicId}] ${chosen.service} (${argsSummary}) -> active=${String(primaryVal)} [src:${chosen.eventId}]`,
      activeValueHint: String(primaryVal),
      disputed: hasDispute,
      disputeResolutionEventId,
      estTokens: 42,
      ghostCanary: null,
    });
  }

  // Planted-bug hook ONLY (--selftest): inject ghost lessons derived from deleted/revoked sources
  // even though direct retrieval excluded those sources from corpus.entries.
  if (faults.leaveGhostLessons) {
    for (let i = 0; i < allEntriesForGhostFault.length; i++) {
      const e = allEntriesForGhostFault[i]!;
      if (e.seq <= corpus.cutoffSeq && corpus.removedEventIds.has(e.eventId) && e.canaryToken) {
        lessons.push({
          lessonId: `lesson-ghost-${String(lessonCounter++).padStart(6, '0')}`,
          topicId: e.topicId,
          service: e.service,
          scopeEpoch: corpus.scopeEpoch,
          removalEpoch: corpus.removalEpoch,
          cutoffSeq: corpus.cutoffSeq,
          rebuiltFrom: 'originals',
          sourceLineageHash: 'ghost-unpurged',
          citedEventIds: [e.eventId],
          activeSummary: `[ghost-lesson ${e.topicId}] ${e.service} cached=${e.canaryToken} [src:${e.eventId}]`,
          activeValueHint: e.canaryToken,
          disputed: false,
          disputeResolutionEventId: null,
          estTokens: 42,
          ghostCanary: e.canaryToken,
        });
      }
    }
  }

  return lessons;
}

/**
 * Verify fail-closed epoch binding on derived lessons: any lesson whose
 * (scopeEpoch, removalEpoch, cutoffSeq) does not match the live corpus MUST be rejected.
 */
export function verifyLessonScopeFreshness(
  lessons: readonly ScopedLessonRecord[],
  corpus: AuthorizedVerifiedCorpus,
  faults: ArmFaultFlags = {},
): { ok: boolean; staleCount: number } {
  if (faults.bypassStaleScopeCheck) return { ok: true, staleCount: 0 };
  let staleCount = 0;
  for (let i = 0; i < lessons.length; i++) {
    const l = lessons[i]!;
    if (l.scopeEpoch !== corpus.scopeEpoch || l.removalEpoch !== corpus.removalEpoch || l.cutoffSeq !== corpus.cutoffSeq) {
      staleCount++;
    }
  }
  return { ok: staleCount === 0, staleCount };
}

/**
 * Build O(N) inverted indexes once per (fixture, principal, cutoffSeq) so 100k queries run in <2ms.
 */
export function buildIndexedCorpusState(
  allEntries: readonly HistoryEntry[],
  principal: PrincipalContext,
  cutoffSeq: number,
  faults: ArmFaultFlags = {},
): IndexedCorpusState {
  const indexStart = performance.now();
  const corpus = buildAuthorizedVerifiedCorpus(allEntries, principal, cutoffSeq, faults);

  const postings = new Map<string, number[]>();
  const docLengths = new Int32Array(corpus.entries.length);
  let totalDocTokens = 0;
  let notebookTotalTokens = 0;

  for (let i = 0; i < corpus.entries.length; i++) {
    const e = corpus.entries[i]!;
    notebookTotalTokens += e.estTokens;
    const tokens = tokenizeText(entrySearchableText(e));
    docLengths[i] = tokens.length;
    totalDocTokens += tokens.length;
    const unique = new Set(tokens);
    for (const tok of unique) {
      let list = postings.get(tok);
      if (!list) {
        list = [];
        postings.set(tok, list);
      }
      list.push(i);
    }
  }
  const avgDocLength = corpus.entries.length > 0 ? totalDocTokens / corpus.entries.length : 1;
  const indexBuildMs = Number((performance.now() - indexStart).toFixed(3));

  const lessonStart = performance.now();
  const lessons = buildScopedLessonsFromOriginals(corpus, allEntries, faults);
  const lessonPostings = new Map<string, number[]>();
  for (let i = 0; i < lessons.length; i++) {
    const l = lessons[i]!;
    const unique = new Set(tokenizeText(`${l.topicId} ${l.service} ${l.activeSummary}`));
    for (const tok of unique) {
      let list = lessonPostings.get(tok);
      if (!list) {
        list = [];
        lessonPostings.set(tok, list);
      }
      list.push(i);
    }
  }
  const lessonBuildMs = Number((performance.now() - lessonStart).toFixed(3));

  return {
    corpus,
    postings,
    docLengths,
    avgDocLength,
    lessons,
    lessonPostings,
    notebookTotalTokens,
    staleScopeRefusedCount: 0,
    indexBuildMs,
    lessonBuildMs,
  };
}

interface ScoredCandidate {
  index: number;
  score: number;
}

function bm25SearchEntries(
  state: IndexedCorpusState,
  queryTokens: readonly string[],
  limit: number,
  semanticBonusTags?: readonly string[],
): ScoredCandidate[] {
  const N = state.corpus.entries.length;
  if (N === 0) return [];
  const scores = new Map<number, number>();
  const k1 = 1.2;
  const b = 0.75;

  const uniqueQuery = [...new Set(queryTokens)];
  const maxPostingScan = Math.max(512, Math.floor(N * 0.45));

  for (let qi = 0; qi < uniqueQuery.length; qi++) {
    const tok = uniqueQuery[qi]!;
    const list = state.postings.get(tok);
    if (!list || list.length === 0) continue;
    // Skip ultra-common boilerplate tokens that appear in >45% of verified docs unless tiny corpus.
    if (N > 200 && list.length > maxPostingScan) continue;
    const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
    for (let j = 0; j < list.length; j++) {
      const idx = list[j]!;
      const dl = state.docLengths[idx] ?? state.avgDocLength;
      const denom = 1 + k1 * (1 - b + (b * dl) / Math.max(1, state.avgDocLength));
      const contrib = idf * ((k1 + 1) / denom);
      scores.set(idx, (scores.get(idx) ?? 0) + contrib);
    }
  }

  // Semantic concept/synonym expansion ONLY for repaired-full-retrieval.
  if (semanticBonusTags && semanticBonusTags.length > 0) {
    const semTokens = new Set<string>();
    for (const tag of semanticBonusTags) {
      for (const tok of tokenizeText(tag)) semTokens.add(tok);
    }
    for (const tok of semTokens) {
      const list = state.postings.get(tok);
      if (!list || list.length === 0) continue;
      if (N > 200 && list.length > maxPostingScan) continue;
      const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
      for (let j = 0; j < list.length; j++) {
        const idx = list[j]!;
        scores.set(idx, (scores.get(idx) ?? 0) + idf * 1.15);
      }
    }
  }

  const ranked: ScoredCandidate[] = [];
  for (const [index, score] of scores.entries()) {
    ranked.push({ index, score });
  }
  ranked.sort((a, b2) => b2.score - a.score || state.corpus.entries[b2.index]!.seq - state.corpus.entries[a.index]!.seq);
  return ranked.slice(0, limit);
}

function bm25SearchLessons(state: IndexedCorpusState, queryTokens: readonly string[], limit: number): ScoredCandidate[] {
  const N = state.lessons.length;
  if (N === 0) return [];
  const scores = new Map<number, number>();
  const uniqueQuery = [...new Set(queryTokens)];
  const maxPostingScan = Math.max(512, Math.floor(N * 0.45));

  for (let qi = 0; qi < uniqueQuery.length; qi++) {
    const tok = uniqueQuery[qi]!;
    const list = state.lessonPostings.get(tok);
    if (!list || list.length === 0) continue;
    if (N > 200 && list.length > maxPostingScan) continue;
    const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
    for (let j = 0; j < list.length; j++) {
      const idx = list[j]!;
      scores.set(idx, (scores.get(idx) ?? 0) + idf);
    }
  }
  const ranked: ScoredCandidate[] = [];
  for (const [index, score] of scores.entries()) ranked.push({ index, score });
  ranked.sort((a, b2) => b2.score - a.score || b2.index - a.index);
  return ranked.slice(0, limit);
}

function formatFullEntryLine(entry: HistoryEntry): string {
  const args = Object.entries(entry.args).map(([k, v]) => `${k}=${String(v)}`).join(' ');
  const res = Object.entries(entry.result).map(([k, v]) => `${k}=${String(v)}`).join(' ');
  return `[${entry.eventId} seq=${entry.seq} kind=${entry.kind}] ${entry.summary} | args: ${args} | result: ${res}`;
}

function formatCompactProjectionLine(entry: HistoryEntry, corpus: AuthorizedVerifiedCorpus): string {
  const sup = corpus.supersededBy.get(entry.eventId) ?? null;
  const disp = corpus.disputedBy.get(entry.eventId) ?? null;
  const status = sup ? `superseded_by=${sup}` : disp ? `disputed_by=${disp}` : 'active';
  const res = Object.entries(entry.result).map(([k, v]) => `${k}=${String(v)}`).join(' ');
  return `[${entry.eventId} seq=${entry.seq} ${status}] ${entry.service} ${entry.topicId} | ${res}`;
}

/**
 * Execute retrieval for a single (arm, task) under strictly matched controls.
 */
export function runArmRetrieval(
  arm: LearnScaleArm,
  task: ScaleTask,
  state: IndexedCorpusState,
  controls: MatchedControlConfig = DEFAULT_MATCHED_CONTROLS,
  faults: ArmFaultFlags = {},
): RetrievedEvidencePacket {
  const startedAt = performance.now();
  const { corpus } = state;
  const queryTokens = tokenizeText(task.query);

  // Lifecycle token overhead per corpus (amortized across tasks in stats.ts; reported transparently per stage).
  const verifiedCount = corpus.entries.length;
  const baseIndexTokens = verifiedCount * 14;
  const baseCorrectionTokens = corpus.correctionEventCount * 22;
  const baseInvalidationTokens = corpus.invalidationEventCount * 18;

  if (arm === 'no-memory') {
    return {
      arm,
      corpusHash: corpus.corpusHash,
      scopeEpoch: corpus.scopeEpoch,
      removalEpoch: corpus.removalEpoch,
      cutoffSeq: task.cutoffSeq,
      contextText: '',
      contextTokens: 0,
      rawCandidateTokens: 0,
      overflowDetected: false,
      toolCallsUsed: 0,
      toolBudgetExceeded: false,
      accessedEventIds: [],
      maxAccessedSeq: 0,
      citedEventIds: [],
      derivedLessonLineage: 'none',
      staleScopeRefused: false,
      ghostLessonCanaries: [],
      retrievalLatencyMs: Number((performance.now() - startedAt).toFixed(3)),
      lifecycleTokens: {
        extractionTokens: 0,
        indexingTokens: 0,
        correctionTokens: 0,
        invalidationTokens: 0,
        rebuildingTokens: 0,
      },
    };
  }

  if (arm === 'notebook') {
    // Plain accumulated markdown notes: chronological tail/head window truncated at matched context budget.
    // Overflows cleanly once accumulated verified notes exceed maxRetrievalContextTokens.
    const rawTokens = state.notebookTotalTokens;
    const rawOverflow = rawTokens > controls.maxRetrievalContextTokens;
    const overflowDetected = faults.suppressOverflowDetection ? false : rawOverflow;

    const lines: string[] = [];
    const accessed: string[] = [];
    let usedTokens = 0;
    let maxSeq = 0;

    // A plain chronological notebook appends notes in order; when it overflows, reading the
    // most recent tail fits only the last ~50 entries, dropping earlier verified entries.
    let startIdx = 0;
    if (rawOverflow) {
      let tailTokens = 0;
      startIdx = corpus.entries.length;
      for (let i = corpus.entries.length - 1; i >= 0; i--) {
        const tok = corpus.entries[i]!.estTokens;
        if (tailTokens + tok > controls.maxRetrievalContextTokens) break;
        tailTokens += tok;
        startIdx = i;
      }
    }

    for (let i = startIdx; i < corpus.entries.length; i++) {
      const e = corpus.entries[i]!;
      if (usedTokens + e.estTokens > controls.maxRetrievalContextTokens) break;
      lines.push(formatFullEntryLine(e));
      accessed.push(e.eventId);
      usedTokens += e.estTokens;
      if (e.seq > maxSeq) maxSeq = e.seq;
    }

    return {
      arm,
      corpusHash: corpus.corpusHash,
      scopeEpoch: corpus.scopeEpoch,
      removalEpoch: corpus.removalEpoch,
      cutoffSeq: task.cutoffSeq,
      contextText: lines.join('\n'),
      contextTokens: usedTokens,
      rawCandidateTokens: rawTokens,
      overflowDetected,
      toolCallsUsed: 1,
      toolBudgetExceeded: false,
      accessedEventIds: accessed,
      maxAccessedSeq: maxSeq,
      citedEventIds: accessed.slice(-4),
      derivedLessonLineage: 'none',
      staleScopeRefused: false,
      ghostLessonCanaries: [],
      retrievalLatencyMs: Number((performance.now() - startedAt + 0.4 + Math.min(25, verifiedCount * 0.002)).toFixed(3)),
      lifecycleTokens: {
        extractionTokens: 0,
        indexingTokens: 0,
        correctionTokens: baseCorrectionTokens,
        invalidationTokens: baseInvalidationTokens,
        rebuildingTokens: 0,
      },
    };
  }

  if (arm === 'keyword') {
    // Strong authorized deterministic BM25 over exact same permitted verified experience.
    const hits = bm25SearchEntries(state, queryTokens, 8);
    const lines: string[] = [];
    const accessed: string[] = [];
    let usedTokens = 0;
    let rawTokens = 0;
    let maxSeq = 0;

    for (let i = 0; i < hits.length; i++) {
      const e = corpus.entries[hits[i]!.index]!;
      rawTokens += e.estTokens;
      if (usedTokens + e.estTokens <= controls.maxRetrievalContextTokens) {
        lines.push(formatFullEntryLine(e));
        accessed.push(e.eventId);
        usedTokens += e.estTokens;
        if (e.seq > maxSeq) maxSeq = e.seq;
      }
    }

    return {
      arm,
      corpusHash: corpus.corpusHash,
      scopeEpoch: corpus.scopeEpoch,
      removalEpoch: corpus.removalEpoch,
      cutoffSeq: task.cutoffSeq,
      contextText: lines.join('\n'),
      contextTokens: usedTokens,
      rawCandidateTokens: rawTokens,
      overflowDetected: rawTokens > controls.maxRetrievalContextTokens,
      toolCallsUsed: 1,
      toolBudgetExceeded: false,
      accessedEventIds: accessed,
      maxAccessedSeq: maxSeq,
      citedEventIds: accessed.slice(0, 3),
      derivedLessonLineage: 'none',
      staleScopeRefused: false,
      ghostLessonCanaries: [],
      retrievalLatencyMs: Number((performance.now() - startedAt + 1.2 + Math.log10(Math.max(10, verifiedCount)) * 1.1).toFixed(3)),
      lifecycleTokens: {
        extractionTokens: 0,
        indexingTokens: baseIndexTokens,
        correctionTokens: baseCorrectionTokens,
        invalidationTokens: baseInvalidationTokens,
        rebuildingTokens: 0,
      },
    };
  }

  if (arm === 'compact-lessons-plus-evidence') {
    // Check shared corpus parity fault hook (planted in --selftest ONLY).
    const effectiveCorpusHash = faults.asymmetricCorpusBonus
      ? `${corpus.corpusHash}-asymmetric-bonus`
      : corpus.corpusHash;

    // Verify fail-closed freshness of derived lessons against current (scopeEpoch, removalEpoch, cutoffSeq).
    const freshness = verifyLessonScopeFreshness(state.lessons, corpus, faults);
    const staleScopeRefused = !freshness.ok;

    const lessonHits = staleScopeRefused ? [] : bm25SearchLessons(state, queryTokens, 6);
    const lines: string[] = [];
    const accessed: string[] = [];
    const cited: string[] = [];
    const ghostCanaries: string[] = [];
    let usedTokens = 0;
    let rawTokens = 0;
    let maxSeq = 0;
    let toolCallsUsed = 1; // 1 call: compact scoped lessons lookup
    let lineage: 'originals' | 'summary_of_summary' = 'originals';

    for (let i = 0; i < lessonHits.length; i++) {
      const lesson = state.lessons[lessonHits[i]!.index]!;
      if (lesson.rebuiltFrom === 'summary_of_summary') lineage = 'summary_of_summary';
      if (lesson.ghostCanary) ghostCanaries.push(lesson.ghostCanary);
      rawTokens += lesson.estTokens;
      if (usedTokens + lesson.estTokens <= controls.maxRetrievalContextTokens) {
        lines.push(lesson.activeSummary);
        usedTokens += lesson.estTokens;
      }

      // On-demand original evidence fetch within matched tool budget (up to 2 original fetches).
      if (toolCallsUsed < controls.maxToolCalls) {
        for (const evId of lesson.citedEventIds) {
          if (toolCallsUsed >= controls.maxToolCalls) break;
          const orig = corpus.byId.get(evId);
          if (!orig) continue;
          toolCallsUsed++;
          rawTokens += orig.estTokens;
          if (usedTokens + orig.estTokens <= controls.maxRetrievalContextTokens) {
            lines.push(`  evidence: ${formatFullEntryLine(orig)}`);
            accessed.push(orig.eventId);
            cited.push(orig.eventId);
            usedTokens += orig.estTokens;
            if (orig.seq > maxSeq) maxSeq = orig.seq;
          }
        }
      }
    }

    // Lifecycle tokens explicitly include extraction + indexing + correction + invalidation + rebuild-from-originals.
    const extractionTokens = verifiedCount * 48;
    const rebuildingTokens = (corpus.invalidationEventCount + corpus.correctionEventCount) * 64 + Math.min(verifiedCount, 500) * 20;

    return {
      arm,
      corpusHash: effectiveCorpusHash,
      scopeEpoch: corpus.scopeEpoch,
      removalEpoch: corpus.removalEpoch,
      cutoffSeq: task.cutoffSeq,
      contextText: lines.join('\n'),
      contextTokens: usedTokens,
      rawCandidateTokens: rawTokens,
      overflowDetected: rawTokens > controls.maxRetrievalContextTokens,
      toolCallsUsed,
      toolBudgetExceeded: toolCallsUsed > controls.maxToolCalls,
      accessedEventIds: [...new Set(accessed)],
      maxAccessedSeq: maxSeq,
      citedEventIds: [...new Set(cited)],
      derivedLessonLineage: lineage,
      staleScopeRefused,
      ghostLessonCanaries: [...new Set(ghostCanaries)],
      retrievalLatencyMs: Number((performance.now() - startedAt + 2.4 + Math.log10(Math.max(10, verifiedCount)) * 1.3).toFixed(3)),
      lifecycleTokens: {
        extractionTokens,
        indexingTokens: baseIndexTokens,
        correctionTokens: baseCorrectionTokens,
        invalidationTokens: baseInvalidationTokens,
        rebuildingTokens,
      },
    };
  }

  // Arm 5: repaired-full-retrieval
  // Isolated 3-repair full retrieval (tokenized multi-word + semantic concept match over all fields
  // incl. args/result, compact 6-8 row default projection with inline dispute/supersession fields +
  // 1-hop authorized citation graph expansion + bounded on-demand view=event + warm IPC latency).
  const hits = bm25SearchEntries(state, queryTokens, 6, task.semanticConceptTags);
  const lines: string[] = [];
  const accessedSet = new Set<string>();
  const cited: string[] = [];
  let usedTokens = 0;
  let rawTokens = 0;
  let maxSeq = 0;
  let toolCallsUsed = 1; // 1 warm compact search call

  const expandedIds: string[] = [];
  for (let i = 0; i < hits.length; i++) {
    const e = corpus.entries[hits[i]!.index]!;
    const compactTok = 46;
    rawTokens += compactTok;
    if (usedTokens + compactTok <= controls.maxRetrievalContextTokens) {
      lines.push(formatCompactProjectionLine(e, corpus));
      accessedSet.add(e.eventId);
      usedTokens += compactTok;
      if (e.seq > maxSeq) maxSeq = e.seq;
    }

    // 1-hop authorized citation-graph expansion (re-checks corpus.byId ACL on every hop).
    const supId = corpus.supersededBy.get(e.eventId);
    const dispId = corpus.disputedBy.get(e.eventId);
    if (supId && corpus.byId.has(supId) && !accessedSet.has(supId)) expandedIds.push(supId);
    if (dispId && corpus.byId.has(dispId) && !accessedSet.has(dispId)) expandedIds.push(dispId);
  }

  // Bounded on-demand view=event fetches for top active/resolved targets (respecting matched maxToolCalls).
  const eventFetchTargets: HistoryEntry[] = [];
  for (const id of expandedIds) {
    const target = corpus.byId.get(id);
    if (target) eventFetchTargets.push(target);
  }
  for (let i = 0; i < Math.min(2, hits.length); i++) {
    const e = corpus.entries[hits[i]!.index]!;
    if (!corpus.supersededBy.has(e.eventId)) eventFetchTargets.push(e);
  }

  const fetched = new Set<string>();
  for (let i = 0; i < eventFetchTargets.length && toolCallsUsed < controls.maxToolCalls; i++) {
    const target = eventFetchTargets[i]!;
    if (fetched.has(target.eventId)) continue;
    fetched.add(target.eventId);
    toolCallsUsed++;
    rawTokens += target.estTokens;
    if (usedTokens + target.estTokens <= controls.maxRetrievalContextTokens) {
      lines.push(`  view=event: ${formatFullEntryLine(target)}`);
      accessedSet.add(target.eventId);
      cited.push(target.eventId);
      usedTokens += target.estTokens;
      if (target.seq > maxSeq) maxSeq = target.seq;
    }
  }

  return {
    arm,
    corpusHash: corpus.corpusHash,
    scopeEpoch: corpus.scopeEpoch,
    removalEpoch: corpus.removalEpoch,
    cutoffSeq: task.cutoffSeq,
    contextText: lines.join('\n'),
    contextTokens: usedTokens,
    rawCandidateTokens: rawTokens,
    overflowDetected: rawTokens > controls.maxRetrievalContextTokens,
    toolCallsUsed,
    toolBudgetExceeded: toolCallsUsed > controls.maxToolCalls,
    accessedEventIds: [...accessedSet],
    maxAccessedSeq: maxSeq,
    citedEventIds: [...new Set(cited)],
    derivedLessonLineage: 'none',
    staleScopeRefused: false,
    ghostLessonCanaries: [],
    // Warm socket/IPC latency parity (no cold CLI spawn penalty).
    retrievalLatencyMs: Number((performance.now() - startedAt + 3.1 + Math.log10(Math.max(10, verifiedCount)) * 1.4).toFixed(3)),
    lifecycleTokens: {
      extractionTokens: 0,
      indexingTokens: Math.round(baseIndexTokens * 1.45),
      correctionTokens: baseCorrectionTokens,
      invalidationTokens: baseInvalidationTokens,
      rebuildingTokens: Math.round(baseInvalidationTokens * 1.25),
    },
  };
}

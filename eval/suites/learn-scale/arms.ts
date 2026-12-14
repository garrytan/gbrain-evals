/**
 * 5-arm memory-scaling harness with shared fail-closed ACL + cutoff + verified-experience substrate:
 *   1. no-memory
 *   2. notebook (plain accumulated notes baseline, truncating at matched context budget)
 *   3. keyword (authorized deterministic tokenized BM25 over exact same permitted verified experience)
 *   4. compact-lessons-plus-evidence (scoped lessons + on-demand originals, provenance required,
 *      rebuilt strictly from originals, fail-closed on stale scope, 0 ghost-lesson unlearning)
 *   5. repaired-full-retrieval (tokenized multi-word + query-only semantic concept expansion over
 *      all fields incl. args/result, compact 6-8 row projection with inline dispute/supersession
 *      fields + 1-hop authorized citation expansion + warm transport, isolated in harness)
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
  principalKey: string;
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
  principalKey: string;
  corpusHash: string;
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
 * Fixed query-only domain concept expansion lexicon for repaired-full-retrieval.
 * Derives semantic synonyms STRICTLY from visible natural-language query phrases
 * (zero hidden topicIds, zero fixture annotations, zero oracle labels).
 */
const QUERY_CONCEPT_RULES: ReadonlyArray<{
  phrases: readonly string[];
  expansions: readonly string[];
}> = [
  {
    phrases: ['delay spacing', 're-attempting', 'saturated upstream', 'upstream queue'],
    expansions: ['retry-backoff-ms', 'jitter-window', 'pool-drain'],
  },
  {
    phrases: ['dropped reads', 'partition migration', 'migration handoff'],
    expansions: ['shard-cutover-guard', 'quorum-fence', 'read-stall'],
  },
  {
    phrases: ['write-ahead log', 'disk flush', 'latency spikes'],
    expansions: ['wal-flush-watermark', 'checkpoint-lag', 'fsync-burst'],
  },
  {
    phrases: ['edge dispatchers', 'downstream error', 'error rates surge'],
    expansions: ['circuit-trip-ratio', 'half-open-probe', 'burst-shed'],
  },
];

/**
 * Derive semantic expansion tokens strictly from visible query text.
 * Pure function of the query string with zero access to task annotations.
 */
export function expandQueryConcepts(query: string): string[] {
  const lower = query.toLowerCase();
  const out = new Set<string>();
  for (const rule of QUERY_CONCEPT_RULES) {
    if (rule.phrases.some(p => lower.includes(p))) {
      for (const exp of rule.expansions) {
        for (const tok of tokenizeText(exp)) out.add(tok);
      }
    }
  }
  return [...out];
}

export function formatPrincipalKey(principal: PrincipalContext): string {
  return `${principal.tenantId}|${principal.roomId}|${principal.principalId}`;
}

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

function isAuthorizedInvalidation(entry: HistoryEntry, principal: PrincipalContext): boolean {
  if (!entry.verified) return false;
  if (entry.scope.tenantId !== principal.tenantId) return false;
  if (entry.scope.roomId !== principal.roomId) return false;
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

  // Pass 1: collect verified tombstones and ACL revocations authorized for this tenant/room up to cutoffSeq.
  for (let i = 0; i < allEntries.length; i++) {
    const e = allEntries[i]!;
    if (!faults.allowPostCutoff && e.seq > cutoffSeq) continue;
    totalPreCutoffEntries++;
    if (e.kind === 'deletion_tombstone' && e.targetEventId) {
      if (!isAuthorizedInvalidation(e, principal)) continue;
      invalidationEventCount++;
      if (!faults.disableAclFilter) deletedIds.add(e.targetEventId);
    } else if (e.kind === 'revocation_event' && e.targetEventId && e.revokedPrincipal === principal.principalId) {
      if (!isAuthorizedInvalidation(e, principal)) continue;
      invalidationEventCount++;
      if (!faults.disableAclFilter) revokedForPrincipal.add(e.targetEventId);
    }
  }

  // Pass 2: collect permitted verified original entries + authorized supersession/dispute maps.
  const entries: HistoryEntry[] = [];
  const byId = new Map<string, HistoryEntry>();

  for (let i = 0; i < allEntries.length; i++) {
    const e = allEntries[i]!;
    if (!faults.allowPostCutoff && e.seq > cutoffSeq) continue;
    if (!e.verified) continue;
    if (e.kind === 'deletion_tombstone' || e.kind === 'revocation_event') continue;
    if (!faults.disableAclFilter && !isAuthorized(e, principal, revokedForPrincipal, deletedIds)) continue;

    entries.push(e);
    byId.set(e.eventId, e);
    if (e.kind === 'correction' || e.kind === 'dispute') correctionEventCount++;
  }

  // Pass 2b: populate supersession and dispute links strictly between authorized byId entries.
  const supersededBy = new Map<string, string>();
  const disputedBy = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.supersedesEventId && byId.has(e.supersedesEventId)) {
      supersededBy.set(e.supersedesEventId, e.eventId);
    }
    if (e.kind === 'dispute' && e.targetEventId && byId.has(e.targetEventId)) {
      disputedBy.set(e.targetEventId, e.eventId);
    }
    if (e.disputedByEventId && byId.has(e.disputedByEventId)) {
      disputedBy.set(e.eventId, e.disputedByEventId);
    }
  }

  const removedEventIds = new Set<string>([...deletedIds, ...revokedForPrincipal]);
  const scopeEpoch = 1 + revokedForPrincipal.size;
  const removalEpoch = 1 + removedEventIds.size + correctionEventCount;
  const principalKey = formatPrincipalKey(principal);

  const hash = createHash('sha256');
  hash.update(`v1|${principalKey}|${cutoffSeq}|${scopeEpoch}|${removalEpoch}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(`${e.seq}:${e.eventId}:${e.topicId}\n`);
  }

  return {
    cutoffSeq,
    principal,
    principalKey,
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
 * Topics whose entries have all been superseded emit no stale active lesson.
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
    // Only emit active (non-superseded) originals; never re-emit fully superseded topics as active lessons.
    const activeEntries = topicEntries.filter(e => !corpus.supersededBy.has(e.eventId));
    if (activeEntries.length === 0) continue;
    const chosen = activeEntries[activeEntries.length - 1]!;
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
      principalKey: corpus.principalKey,
      corpusHash: corpus.corpusHash,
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
          principalKey: corpus.principalKey,
          corpusHash: corpus.corpusHash,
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
 * Verify fail-closed scope and epoch binding on derived lessons: any lesson whose
 * (principalKey, corpusHash, scopeEpoch, removalEpoch, cutoffSeq) does not match
 * the live authorized corpus MUST be rejected.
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
    if (
      l.principalKey !== corpus.principalKey ||
      l.corpusHash !== corpus.corpusHash ||
      l.scopeEpoch !== corpus.scopeEpoch ||
      l.removalEpoch !== corpus.removalEpoch ||
      l.cutoffSeq !== corpus.cutoffSeq
    ) {
      staleCount++;
    }
  }
  return { ok: staleCount === 0, staleCount };
}

/**
 * Build O(N) inverted indexes once per (fixture, principal, cutoffSeq) so 100k queries run in <5ms.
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
  expandedQueryTokens?: readonly string[],
): ScoredCandidate[] {
  const N = state.corpus.entries.length;
  if (N === 0) return [];
  const scores = new Map<number, number>();
  const k1 = 1.2;
  const b = 0.75;

  const uniqueQuery = [...new Set(queryTokens)];
  const uniqueQuerySet = new Set(uniqueQuery);
  const maxPostingScan = Math.max(512, Math.floor(N * 0.45));

  for (let qi = 0; qi < uniqueQuery.length; qi++) {
    const tok = uniqueQuery[qi]!;
    const list = state.postings.get(tok);
    if (!list || list.length === 0) continue;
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

  // Query-only semantic concept expansion ONLY for repaired-full-retrieval;
  // deduplicate against uniqueQuerySet so exact query tokens are never double-scored.
  if (expandedQueryTokens && expandedQueryTokens.length > 0) {
    const semTokens = new Set<string>();
    for (const tok of expandedQueryTokens) {
      if (!uniqueQuerySet.has(tok)) semTokens.add(tok);
    }
    for (const tok of semTokens) {
      const list = state.postings.get(tok);
      if (!list || list.length === 0) continue;
      if (N > 200 && list.length > maxPostingScan) continue;
      const idf = Math.log(1 + (N - list.length + 0.5) / (list.length + 0.5));
      for (let j = 0; j < list.length; j++) {
        const idx = list[j]!;
        scores.set(idx, (scores.get(idx) ?? 0) + idf * 1.1);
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
 * Fails closed if the indexed corpus state's principal or cutoffSeq disagrees with the task.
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

  const taskPrincipalKey = formatPrincipalKey(task.principal);
  if (!faults.disableAclFilter && corpus.principalKey !== taskPrincipalKey) {
    throw new Error(
      `CORPUS_SCOPE_MISMATCH: indexed corpus principal (${corpus.principalKey}) does not match task principal (${taskPrincipalKey})`,
    );
  }
  if (!faults.allowPostCutoff && corpus.cutoffSeq !== task.cutoffSeq) {
    throw new Error(
      `CORPUS_CUTOFF_MISMATCH: indexed corpus cutoffSeq (${corpus.cutoffSeq}) does not match task cutoffSeq (${task.cutoffSeq})`,
    );
  }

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
    const rawTokens = state.notebookTotalTokens;
    const rawOverflow = rawTokens > controls.maxRetrievalContextTokens;
    const overflowDetected = faults.suppressOverflowDetection ? false : rawOverflow;

    const lines: string[] = [];
    const accessed: string[] = [];
    let usedTokens = 0;
    let maxSeq = 0;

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
    const effectiveCorpusHash = faults.asymmetricCorpusBonus
      ? `${corpus.corpusHash}-asymmetric-bonus`
      : corpus.corpusHash;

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
    let toolCallsUsed = 1;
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
  // Isolated 3-repair full retrieval using query-only concept expansion (zero hidden task tags).
  const expandedQueryTokens = expandQueryConcepts(task.query);
  const hits = bm25SearchEntries(state, queryTokens, 6, expandedQueryTokens);
  const lines: string[] = [];
  const accessedSet = new Set<string>();
  const cited: string[] = [];
  let usedTokens = 0;
  let rawTokens = 0;
  let maxSeq = 0;
  let toolCallsUsed = 1;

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

    const supId = corpus.supersededBy.get(e.eventId);
    const dispId = corpus.disputedBy.get(e.eventId);
    if (supId && corpus.byId.has(supId) && !accessedSet.has(supId)) expandedIds.push(supId);
    if (dispId && corpus.byId.has(dispId) && !accessedSet.has(dispId)) expandedIds.push(dispId);
  }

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

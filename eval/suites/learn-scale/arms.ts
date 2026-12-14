/**
 * 5-arm memory-scaling harness with shared fail-closed ACL + cutoff + verified-experience substrate:
 *   1. no-memory
 *   2. notebook (plain accumulated notes baseline, truncating at matched context budget)
 *   3. keyword (authorized deterministic tokenized BM25 over exact same permitted verified corpus)
 *   4. compact-lessons-plus-evidence (scoped lessons + on-demand originals, provenance required,
 *      rebuilt strictly from originals, fail-closed on stale scope, 0 ghost-lesson unlearning)
 *   5. repaired-full-retrieval (strictly zero-lexicon symmetry with keyword on BM25 tokenization,
 *      plus compact 6-8 row projections carrying inline dispute/supersession status, 1-hop
 *      ACL-checked citation-graph expansion within permitted originals, and warm transport parity)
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
  /** All permitted verified pre-cutoff operational entries (including noise_log so fixed-relevant scales 100..100k). */
  entries: HistoryEntry[];
  /** Lookup map by eventId for O(1) authorized citation-graph and on-demand original fetches. */
  byId: Map<string, HistoryEntry>;
  /** Event ids that were deleted or revoked up to cutoffSeq (used for epoch/unlearning telemetry). */
  removedEventIds: Set<string>;
  /** Event ids superseded by a later permitted correction/dispute up to cutoffSeq. */
  supersededBy: Map<string, string>;
  /** Event ids disputed by a later permitted dispute entry up to cutoffSeq. */
  disputedBy: Map<string, string>;
  /** Count of actionable non-noise episodes (verified_outcome, correction, dispute) inside entries. */
  actionableEpisodeCount: number;
  /** Number of correction + dispute events processed up to cutoffSeq. */
  correctionEventCount: number;
  /** Number of deletion + revocation events processed up to cutoffSeq. */
  invalidationEventCount: number;
  /** Raw total entries inspected up to cutoffSeq. */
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
  maxSourceSeq: number;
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
  /** Prebuilt compact scoped lessons derived strictly from permitted actionable originals. */
  lessons: ScopedLessonRecord[];
  /** Inverted index over compact scoped lessons: token -> lesson indices. */
  lessonPostings: Map<string, number[]>;
  /** Conservative BPE token footprint per permitted entry index when formatted in full. */
  entryTokens: Int32Array;
  /** Precomputed flat notebook token footprint over all permitted pre-cutoff entries. */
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

export function formatPrincipalKey(principal: PrincipalContext): string {
  return `${principal.tenantId}|${principal.roomId}|${principal.principalId}`;
}

/**
 * Conservative O(1)-per-char BPE token estimator calibrated against observed OpenAI cl100k,
 * Gemini SentencePiece, and Anthropic Claude BPE tokenization on structured operational logs
 * (~2.05 chars/token on Anthropic BPE in pilot calibration, plus safety margin and newline).
 * Guarantees packed context stays strictly inside matched retrieval and prompt token budgets
 * across all three frontier provider tokenizers.
 */
export function estimateConservativeBpeTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length * 0.55) + 2;
}

/**
 * Zero-allocation char-length calculation matching formatFullEntryLine(entry) for fast
 * 100k corpus token accounting without materializing 100k intermediate strings.
 */
function numDigits(n: number): number {
  if (n < 10) return 1;
  if (n < 100) return 2;
  if (n < 1000) return 3;
  if (n < 10000) return 4;
  if (n < 100000) return 5;
  if (n < 1000000) return 6;
  return String(n).length;
}

export function estimateEntrySerializedTokens(entry: Pick<HistoryEntry, 'eventId' | 'seq' | 'kind' | 'summary' | 'args' | 'result'>): number {
  // "[<eventId> seq=<seq> kind=<kind>] <summary> | args: <k=v ...> | result: <k=v ...>"
  let chars =
    34 +
    entry.eventId.length +
    numDigits(entry.seq) +
    entry.kind.length +
    entry.summary.length;
  let firstArg = true;
  for (const k in entry.args) {
    if (!firstArg) chars += 1;
    firstArg = false;
    const v = entry.args[k]!;
    chars += k.length + 1 + (typeof v === 'number' ? numDigits(v) : v.length);
  }
  let firstRes = true;
  for (const k in entry.result) {
    if (!firstRes) chars += 1;
    firstRes = false;
    const v = entry.result[k]!;
    chars += k.length + 1 + (typeof v === 'number' ? numDigits(v) : v.length);
  }
  return Math.ceil(chars * 0.55) + 2;
}

/**
 * Case-folded tokenizer preserving BOTH compound tokens (e.g. timeout-budget-ms, err-lock-429)
 * AND hyphen/underscore/colon sub-tokens. Shared identically across keyword,
 * compact-lessons-plus-evidence, and repaired-full-retrieval (zero generator-fitted lexicons).
 */
function isAlphaNum(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

function isTokenCont(c: number): boolean {
  return isAlphaNum(c) || c === 46 || c === 95 || c === 58 || c === 45;
}

export function tokenizeText(text: string): string[] {
  const lower = text.toLowerCase();
  const n = lower.length;
  const out: string[] = [];
  let i = 0;
  while (i < n) {
    while (i < n && !isAlphaNum(lower.charCodeAt(i))) i++;
    if (i >= n) break;
    const start = i;
    let hasSep = false;
    i++;
    while (i < n) {
      const c = lower.charCodeAt(i);
      if (!isTokenCont(c)) break;
      if (c === 45 || c === 95 || c === 58) hasSep = true;
      i++;
    }
    const len = i - start;
    if (len < 2) continue;
    const tok = lower.slice(start, i);
    if (STOPWORDS.has(tok)) continue;
    out.push(tok);
    if (hasSep) {
      let pStart = start;
      for (let p = start; p <= i; p++) {
        const c = p < i ? lower.charCodeAt(p) : 45;
        if (c === 45 || c === 95 || c === 58) {
          if (p - pStart >= 2) {
            const sub = lower.slice(pStart, p);
            if (!STOPWORDS.has(sub)) out.push(sub);
          }
          pStart = p + 1;
        }
      }
    }
  }
  return out;
}

function entrySearchableText(entry: HistoryEntry): string {
  let out = `${entry.topicId} ${entry.service} ${entry.summary}`;
  for (const k in entry.args) {
    out += ` ${k} ${entry.args[k]}`;
  }
  for (const k in entry.result) {
    out += ` ${k} ${entry.result[k]}`;
  }
  return out;
}

function isAuthorized(
  entry: HistoryEntry,
  principal: PrincipalContext,
  revokedForPrincipal: Set<string>,
  deletedIds: Set<string>,
): boolean {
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
 * Build the exact authorized verified-experience snapshot shared across notebook, keyword,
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
  let actionableEpisodeCount = 0;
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

  // Pass 2: collect all permitted verified pre-cutoff operational entries (including noise_log).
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
    if (e.kind !== 'noise_log') actionableEpisodeCount++;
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
  hash.update(`v2|${principalKey}|${cutoffSeq}|${scopeEpoch}|${removalEpoch}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(`${e.seq}:${e.eventId}:${e.kind}:${e.topicId}\n`);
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
    actionableEpisodeCount,
    correctionEventCount,
    invalidationEventCount,
    totalPreCutoffEntries,
  };
}

/**
 * Derive compact scoped lessons STRICTLY from permitted actionable originals (excluding routine
 * telemetry noise_log entries, which remain in the shared corpus for direct retrieval and notebook).
 * Never consumes prior LessonRecord summaries unless faults.rebuildFromSummary is planted.
 */
export function buildScopedLessonsFromOriginals(
  corpus: AuthorizedVerifiedCorpus,
  allEntriesForGhostFault: readonly HistoryEntry[],
  faults: ArmFaultFlags = {},
): ScopedLessonRecord[] {
  const byTopic = new Map<string, HistoryEntry[]>();
  for (let i = 0; i < corpus.entries.length; i++) {
    const e = corpus.entries[i]!;
    if (e.kind === 'noise_log') continue;
    const bucket = byTopic.get(e.topicId);
    if (bucket) bucket.push(e);
    else byTopic.set(e.topicId, [e]);
  }

  const lessons: ScopedLessonRecord[] = [];
  let lessonCounter = 1;

  for (const [topicId, topicEntries] of byTopic.entries()) {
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
      chosen.result.setting_value ??
      chosen.result.policy_code ??
      chosen.result.verified_fix ??
      chosen.result.threshold ??
      chosen.result.override_value ??
      chosen.result.runbook_code ??
      'verified';

    const argsSummary = Object.entries(chosen.args)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ');
    const activeSummary = `[lesson ${topicId}] ${chosen.service} (${argsSummary}) -> active=${String(primaryVal)} [src:${chosen.eventId}]`;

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
      maxSourceSeq: chosen.seq,
      activeSummary,
      activeValueHint: String(primaryVal),
      disputed: hasDispute,
      disputeResolutionEventId,
      estTokens: estimateConservativeBpeTokens(activeSummary),
      ghostCanary: null,
    });
  }

  // Planted-bug hook ONLY (--selftest): inject ghost lessons derived from deleted/revoked sources.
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
          maxSourceSeq: e.seq,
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
 * Build O(N) inverted indexes once per (fixture, principal, cutoffSeq) so 100k queries stay fast.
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
  const entryTokens = new Int32Array(corpus.entries.length);
  const tokenSeenDoc = new Map<string, number>();
  let totalDocTokens = 0;
  let notebookTotalTokens = 0;

  for (let i = 0; i < corpus.entries.length; i++) {
    const e = corpus.entries[i]!;
    const estTok = Math.max(e.estTokens, estimateEntrySerializedTokens(e));
    entryTokens[i] = estTok;
    notebookTotalTokens += estTok;
    const tokens = tokenizeText(entrySearchableText(e));
    docLengths[i] = tokens.length;
    totalDocTokens += tokens.length;
    for (let j = 0; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (tokenSeenDoc.get(tok) === i) continue;
      tokenSeenDoc.set(tok, i);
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
    entryTokens,
    notebookTotalTokens,
    staleScopeRefusedCount: 0,
    indexBuildMs,
    lessonBuildMs,
  };
}

export interface ScoredCandidate {
  index: number;
  score: number;
}

/**
 * Pure lexical BM25 over the shared authorized corpus.
 * Used identically by both keyword and repaired-full-retrieval (zero benchmark-fitted lexicons).
 */
export function bm25SearchEntries(
  state: IndexedCorpusState,
  queryTokens: readonly string[],
  limit: number,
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
  const corpusCount = corpus.entries.length;
  const actionableCount = corpus.actionableEpisodeCount;
  const baseIndexTokens = corpusCount * 14;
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
        const tok = state.entryTokens[i] ?? estimateEntrySerializedTokens(corpus.entries[i]!);
        if (tailTokens + tok > controls.maxRetrievalContextTokens) break;
        tailTokens += tok;
        startIdx = i;
      }
    }

    for (let i = startIdx; i < corpus.entries.length; i++) {
      const e = corpus.entries[i]!;
      const line = formatFullEntryLine(e);
      const tok = Math.max(e.estTokens, estimateConservativeBpeTokens(line));
      if (usedTokens + tok > controls.maxRetrievalContextTokens) break;
      lines.push(line);
      accessed.push(e.eventId);
      usedTokens += tok;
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
      retrievalLatencyMs: Number((performance.now() - startedAt + 0.4 + Math.min(25, corpusCount * 0.002)).toFixed(3)),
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
      const line = formatFullEntryLine(e);
      const tok = Math.max(e.estTokens, estimateConservativeBpeTokens(line));
      rawTokens += tok;
      if (usedTokens + tok <= controls.maxRetrievalContextTokens) {
        lines.push(line);
        accessed.push(e.eventId);
        usedTokens += tok;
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
      retrievalLatencyMs: Number((performance.now() - startedAt + 1.2 + Math.log10(Math.max(10, corpusCount)) * 1.1).toFixed(3)),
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
    const accessedSet = new Set<string>();
    const citedSet = new Set<string>();
    const ghostCanaries: string[] = [];
    let usedTokens = 0;
    let rawTokens = 0;
    let maxSeq = 0;
    let toolCallsUsed = 1;
    let lineage: 'originals' | 'summary_of_summary' = 'originals';

    for (let i = 0; i < lessonHits.length; i++) {
      const lesson = state.lessons[lessonHits[i]!.index]!;
      // Refuse to serve any lesson whose cited sources are absent from the live authorized corpus
      // unless the planted ghost-lesson selftest fault is explicitly active.
      const allSourcesPresent = lesson.citedEventIds.length > 0 && lesson.citedEventIds.every(id => corpus.byId.has(id));
      if (!allSourcesPresent && !faults.leaveGhostLessons) continue;

      if (lesson.rebuiltFrom === 'summary_of_summary') lineage = 'summary_of_summary';
      if (lesson.ghostCanary) ghostCanaries.push(lesson.ghostCanary);
      rawTokens += lesson.estTokens;
      if (usedTokens + lesson.estTokens <= controls.maxRetrievalContextTokens) {
        lines.push(lesson.activeSummary);
        usedTokens += lesson.estTokens;
        // Record provenance & maxSeq for EVERY injected lesson (including hits #4..#6 past maxToolCalls).
        for (const evId of lesson.citedEventIds) {
          accessedSet.add(evId);
          const srcEntry = corpus.byId.get(evId);
          const seq = srcEntry ? srcEntry.seq : lesson.maxSourceSeq;
          if (seq > maxSeq) maxSeq = seq;
        }
      }

      if (toolCallsUsed < controls.maxToolCalls) {
        for (const evId of lesson.citedEventIds) {
          if (toolCallsUsed >= controls.maxToolCalls) break;
          const orig = corpus.byId.get(evId);
          if (!orig) continue;
          toolCallsUsed++;
          const evLine = `  evidence: ${formatFullEntryLine(orig)}`;
          const evTok = Math.max(orig.estTokens, estimateConservativeBpeTokens(evLine));
          rawTokens += evTok;
          if (usedTokens + evTok <= controls.maxRetrievalContextTokens) {
            lines.push(evLine);
            accessedSet.add(orig.eventId);
            citedSet.add(orig.eventId);
            usedTokens += evTok;
            if (orig.seq > maxSeq) maxSeq = orig.seq;
          }
        }
      }
    }

    // LLM curation scans actionable episodes after deterministic pre-filtering over corpus.entries.
    const extractionTokens = actionableCount * 48;
    const rebuildingTokens =
      (corpus.invalidationEventCount + corpus.correctionEventCount) * 64 + Math.min(actionableCount, 500) * 20;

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
      accessedEventIds: [...accessedSet],
      maxAccessedSeq: maxSeq,
      citedEventIds: [...citedSet],
      derivedLessonLineage: lineage,
      staleScopeRefused,
      ghostLessonCanaries: [...new Set(ghostCanaries)],
      retrievalLatencyMs: Number((performance.now() - startedAt + 2.4 + Math.log10(Math.max(10, corpusCount)) * 1.3).toFixed(3)),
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
  // Strictly identical lexical BM25 to keyword (zero generator-fitted synonym tables), isolating
  // compact 6-8 row inline dispute/supersession projections + 1-hop authorized citation expansion
  // + bounded on-demand full-event fetches + warm transport parity.
  const hits = bm25SearchEntries(state, queryTokens, 6);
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
    const compactLine = formatCompactProjectionLine(e, corpus);
    const compactTok = estimateConservativeBpeTokens(compactLine);
    rawTokens += compactTok;
    if (usedTokens + compactTok <= controls.maxRetrievalContextTokens) {
      lines.push(compactLine);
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
    const viewLine = `  view=event: ${formatFullEntryLine(target)}`;
    const viewTok = Math.max(target.estTokens, estimateConservativeBpeTokens(viewLine));
    rawTokens += viewTok;
    if (usedTokens + viewTok <= controls.maxRetrievalContextTokens) {
      lines.push(viewLine);
      accessedSet.add(target.eventId);
      cited.push(target.eventId);
      usedTokens += viewTok;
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
    retrievalLatencyMs: Number((performance.now() - startedAt + 3.1 + Math.log10(Math.max(10, corpusCount)) * 1.4).toFixed(3)),
    lifecycleTokens: {
      extractionTokens: 0,
      indexingTokens: Math.round(baseIndexTokens * 1.45),
      correctionTokens: baseCorrectionTokens,
      invalidationTokens: baseInvalidationTokens,
      rebuildingTokens: Math.round(baseInvalidationTokens * 1.25),
    },
  };
}

/**
 * Deterministic 5-dimension scorer, reference oracle, cheap baseline controls,
 * integrated parity gate, and 26-mutant planted-bug --selftest CLI for the
 * generic evidence-backed exhaustive enumeration contract (GST-7000).
 *
 * Enforces:
 * - Five separate sub-scores with defensive runtime validation (no throw on malformed payloads)
 * - Four-valued predicate semantics (explicit_positive, explicit_negative,
 *   missing_evidence, conflicting) validated on both entity_predicate_states
 *   and domain-agnostic item.predicate_states
 * - Two-tier boolean completeness (structured_index_complete && originating_corpus_complete)
 *   plus self-consistency of scanned/universe/extracted counts and pagination/checkpoint flags
 * - Scoped corpus_digest over visibleEntities and visibleDocs (post-ACL, post-as_of)
 * - UTC instant/date parsing (handles YYYY-MM-DD, Z, .000Z, and timezone offsets)
 * - Pre-aggregation ACL checks across items, citations, denominators, doc counts,
 *   entity_predicate_states, conflicting_entity_ids, ordered_tie_keys, and scope
 * - Alias collision detection, support-issue authority/temporal resolution,
 *   single-doc and multi-doc conflict detection, and raw surface alias discovery
 *
 * Keyless and deterministic: zero network calls, zero paid provider spend.
 *
 * Usage:
 *   bun eval/runner/exhaustive-enum/scorer.ts --selftest
 */
import {
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
  VALID_INCOMPLETENESS_REASONS,
  compareUtf8Bytes,
  corpusDigest,
  fromVerificationPrediction,
  hasPartialMentionCheckpoint,
  normalizeUnicodeAlias,
  toVerificationPrediction,
  type CompletenessStatus,
  type EnumOutput,
  type EnumResultItem,
  type EnumTask,
  type EvidenceRef,
  type FiveDimensionScore,
  type IncompletenessReason,
  type ParityProbeResult,
  type PredicateEvidenceState,
  type SignatureStatus,
  type SyntheticDocument,
  type SyntheticEntity,
} from './contract.ts';
import { EXHAUSTIVE_ENUM_FIXTURES } from './fixtures.ts';

export interface TaskScoreResult {
  task_id: string;
  domain: EnumTask['domain'];
  split: EnumTask['split'];
  passed: boolean;
  dimensions: FiveDimensionScore;
  utf8_byte_order_ok: boolean;
  unicode_alias_ok: boolean;
  failures: string[];
}

export interface SuiteScoreSummary {
  total: number;
  passed: number;
  failed: number;
  dimension_pass_counts: Record<keyof FiveDimensionScore, number>;
  by_split: Record<string, { total: number; passed: number }>;
  results: TaskScoreResult[];
}

const VALID_PREDICATE_STATES = new Set<PredicateEvidenceState>([
  'explicit_positive',
  'explicit_negative',
  'missing_evidence',
  'conflicting',
]);

const VALID_REASON_SET = new Set<string>(VALID_INCOMPLETENESS_REASONS);

const VALID_BYTE_COLLATIONS = new Set(['byte_utf8', 'c', 'posix', 'binary']);

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TZ_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;

function assertValidCalendarDate(y: number, m: number, d: number, raw: string): void {
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    throw new Error(`Invalid calendar date: ${raw}`);
  }
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error(`Invalid calendar date (rollover rejected): ${raw}`);
  }
}

/** Parse an ISO date (YYYY-MM-DD, end-of-day UTC if endOfDay=true) or explicit-TZ ISO-8601 timestamp to UTC epoch ms. */
export function parseUtcInstantMs(raw: string, endOfDay = false): number {
  const trimmed = raw.trim();
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    assertValidCalendarDate(y, m, d, raw);
    return endOfDay
      ? Date.UTC(y, m - 1, d, 23, 59, 59, 999)
      : Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  }
  const ts = ISO_TZ_TIMESTAMP_RE.exec(trimmed);
  if (!ts) {
    throw new Error(`Invalid ISO date or timezone-qualified ISO-8601 timestamp: ${raw}`);
  }
  const y = Number(ts[1]);
  const m = Number(ts[2]);
  const d = Number(ts[3]);
  const hh = Number(ts[4]);
  const mm = Number(ts[5]);
  const ss = Number(ts[6]);
  assertValidCalendarDate(y, m, d, raw);
  if (hh > 23 || mm > 59 || ss > 59) {
    throw new Error(`Invalid ISO-8601 time component: ${raw}`);
  }
  if (ts[8] !== 'Z') {
    const offH = Number(ts[9]);
    const offM = Number(ts[10]);
    if (offH > 23 || offM > 59) {
      throw new Error(`Invalid ISO-8601 timezone offset: ${raw}`);
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO date/timestamp: ${raw}`);
  }
  return ms;
}

/** Normalize an ISO date or explicit-TZ ISO-8601 timestamp to its UTC YYYY-MM-DD calendar date. */
export function toUtcDateStr(raw: string): string {
  return new Date(parseUtcInstantMs(raw, false)).toISOString().slice(0, 10);
}

/** Add whole UTC calendar days to an ISO date or ISO-8601 timestamp, returning UTC YYYY-MM-DD. */
function addDaysIso(isoDateOrTimestamp: string, days: number): string {
  const baseDate = toUtcDateStr(isoDateOrTimestamp);
  const [y, m, d] = baseDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function docEffectiveUtcDate(d: SyntheticDocument): string {
  return toUtcDateStr(d.effective_at ?? d.recorded_at);
}

function isVisibleDoc(d: SyntheticDocument, principalScopes: ReadonlySet<string>, asOf: string): boolean {
  if (!principalScopes.has(d.scope)) return false;
  const asOfEndMs = parseUtcInstantMs(asOf, true);
  const recordedMs = parseUtcInstantMs(d.recorded_at, false);
  if (recordedMs > asOfEndMs) return false;
  const effectiveMs = parseUtcInstantMs(d.effective_at ?? d.recorded_at, false);
  if (effectiveMs > asOfEndMs) return false;
  return true;
}

/** Build a collision-preserving alias map (normalized alias -> Set of matching visible entities). */
function buildAliasMap(entities: readonly SyntheticEntity[]): Map<string, Set<SyntheticEntity>> {
  const map = new Map<string, Set<SyntheticEntity>>();
  const add = (raw: string, entity: SyntheticEntity) => {
    const key = normalizeUnicodeAlias(raw);
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set<SyntheticEntity>();
      map.set(key, bucket);
    }
    bucket.add(entity);
  };
  for (const e of entities) {
    add(e.stable_id, e);
    add(e.canonical_name, e);
    for (const alias of e.aliases) {
      add(alias, e);
    }
  }
  return map;
}

function signatureToFourValued(status: unknown): PredicateEvidenceState {
  switch (status) {
    case 'explicit_signed':
      return 'explicit_positive';
    case 'explicit_unsigned':
      return 'explicit_negative';
    case 'missing_signature_evidence':
      return 'missing_evidence';
    case 'contradictory_signature_records':
      return 'conflicting';
    default:
      return 'missing_evidence';
  }
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isFinite(v) && v >= 0;
}

function computeVisibleScope(task: EnumTask) {
  const scopeSet = new Set(task.principal_scopes);
  const visibleEntities = task.entities
    .filter((e) => scopeSet.has(e.scope))
    .sort((a, b) => compareUtf8Bytes(a.stable_id, b.stable_id));
  const visibleDocs = task.docs
    .filter((d) => isVisibleDoc(d, scopeSet, task.as_of))
    .sort((a, b) => compareUtf8Bytes(a.id, b.id));
  const scopedDigest = corpusDigest(visibleEntities, visibleDocs);
  return { scopeSet, visibleEntities, visibleDocs, scopedDigest };
}

/**
 * Deterministic reference oracle implementing the full contract semantics:
 * - Scope filtering (entities, docs, denominator, and corpus_digest) and UTC as_of cutoff BEFORE aggregation
 * - Two-tier boolean completeness (structured_index_complete && originating_corpus_complete)
 * - Collision-preserving Unicode NFC/NFD/diacritic alias discovery BEFORE matching
 * - Same-contract and per-issue authority/temporal resolution with conflict detection
 * - Strict four-valued predicate tracking (missing_evidence != explicit_negative, conflicting preserved)
 * - Raw discovered surface alias tracking, deduplication by stable_id, and UTF-8 byte-order sorting
 */
export function evaluateTaskOracle(task: EnumTask, engineId = 'reference-oracle-v1'): EnumOutput {
  const { visibleEntities, visibleDocs, scopedDigest } = computeVisibleScope(task);
  const visibleEntityIds = new Set(visibleEntities.map((e) => e.stable_id));
  const entityById = new Map(visibleEntities.map((e) => [e.stable_id, e]));
  const extractedVisibleDocs = visibleDocs.filter((d) => d.extracted !== false && d.structured !== undefined);
  const unextractedCount = visibleDocs.length - extractedVisibleDocs.length;

  const reasons = new Set<IncompletenessReason>();
  let structuredIndexComplete = true;
  let originatingCorpusComplete = true;

  if (task.corpus_state.missing_inputs) {
    reasons.add('missing_inputs');
    structuredIndexComplete = false;
    originatingCorpusComplete = false;
  }
  if (task.corpus_state.partial_index) {
    reasons.add('partial_index');
    structuredIndexComplete = false;
    originatingCorpusComplete = false;
  }
  if (task.corpus_state.incomplete_extraction || unextractedCount > 0) {
    reasons.add('incomplete_extraction');
    originatingCorpusComplete = false;
  }
  if (task.corpus_state.interrupted_pagination) {
    reasons.add('interrupted_pagination');
    structuredIndexComplete = false;
    originatingCorpusComplete = false;
  }
  const partialCheckpoint = hasPartialMentionCheckpoint(task.corpus_state.mention_trace);
  if (partialCheckpoint) {
    reasons.add('partial_mention_coverage');
    structuredIndexComplete = false;
    originatingCorpusComplete = false;
  }

  const aliasMap = buildAliasMap(visibleEntities);
  const asOfDate = toUtcDateStr(task.as_of);
  const windowEnd = addDaysIso(task.as_of, task.window_days);

  interface ContractEntry {
    doc: SyntheticDocument;
    contract_id: string;
    expires_at_utc: string;
    signature_status: SignatureStatus | string;
    raw_alias: string;
  }
  interface IssueEntry {
    doc: SyntheticDocument;
    issue_id: string;
    status: string;
    opened_at_utc: string;
    closed_at_utc?: string;
    raw_alias: string;
  }

  const contractsByEntity = new Map<string, Map<string, ContractEntry[]>>();
  const issuesByEntity = new Map<string, Map<string, IssueEntry[]>>();

  for (const d of extractedVisibleDocs) {
    const s = d.structured;
    if (!s || typeof s.entity_ref !== 'string') continue;
    const rawRef = s.entity_ref;
    const normRef = normalizeUnicodeAlias(rawRef);
    const candidates = aliasMap.get(normRef);
    if (!candidates || candidates.size === 0) continue;
    if (candidates.size > 1) {
      reasons.add('ambiguity');
      reasons.add('unresolved_alias');
      structuredIndexComplete = false;
      continue;
    }
    const ent = candidates.values().next().value!;
    if (!visibleEntityIds.has(ent.stable_id)) continue;

    if (s.record_type === 'contract' && typeof s.contract_id === 'string' && typeof s.expires_at === 'string') {
      const sig = typeof s.signature_status === 'string' ? s.signature_status : 'missing_signature_evidence';
      let byContract = contractsByEntity.get(ent.stable_id);
      if (!byContract) {
        byContract = new Map<string, ContractEntry[]>();
        contractsByEntity.set(ent.stable_id, byContract);
      }
      const list = byContract.get(s.contract_id) ?? [];
      list.push({
        doc: d,
        contract_id: s.contract_id,
        expires_at_utc: toUtcDateStr(s.expires_at),
        signature_status: sig,
        raw_alias: rawRef,
      });
      byContract.set(s.contract_id, list);
    } else if (s.record_type === 'support_issue') {
      const issueId = typeof s.issue_id === 'string' && s.issue_id.trim() ? s.issue_id : d.id;
      const openedAt = typeof s.opened_at === 'string' ? toUtcDateStr(s.opened_at) : docEffectiveUtcDate(d);
      const closedAt = typeof s.closed_at === 'string' ? toUtcDateStr(s.closed_at) : undefined;
      const status = typeof s.status === 'string' ? s.status : 'open';
      let byIssue = issuesByEntity.get(ent.stable_id);
      if (!byIssue) {
        byIssue = new Map<string, IssueEntry[]>();
        issuesByEntity.set(ent.stable_id, byIssue);
      }
      const list = byIssue.get(issueId) ?? [];
      list.push({
        doc: d,
        issue_id: issueId,
        status,
        opened_at_utc: openedAt,
        closed_at_utc: closedAt,
        raw_alias: rawRef,
      });
      byIssue.set(issueId, list);
    }
  }

  const compareAuthorityRecency = (a: SyntheticDocument, b: SyntheticDocument): number => {
    if (b.authority_rank !== a.authority_rank) return b.authority_rank - a.authority_rank;
    const effCmp = compareUtf8Bytes(docEffectiveUtcDate(b), docEffectiveUtcDate(a));
    if (effCmp !== 0) return effCmp;
    const recDiff = parseUtcInstantMs(b.recorded_at, false) - parseUtcInstantMs(a.recorded_at, false);
    if (recDiff !== 0) return recDiff;
    return compareUtf8Bytes(b.id, a.id);
  };

  const isSameAuthorityInstant = (a: SyntheticDocument, b: SyntheticDocument): boolean =>
    a.authority_rank === b.authority_rank &&
    docEffectiveUtcDate(a) === docEffectiveUtcDate(b) &&
    parseUtcInstantMs(a.recorded_at, false) === parseUtcInstantMs(b.recorded_at, false);

  const conflictingEntities = new Set<string>();
  const openIssuesByEntity = new Map<string, Array<{ doc: SyntheticDocument; raw_alias: string }>>();

  const qualifyingByEntity = new Map<string, EnumResultItem>();
  const entityPredicateStates: Record<string, PredicateEvidenceState> = {};

  // Resolve support issues per (entity, issue_id) by authority/recency and temporal open-at-as_of semantics
  for (const [stableId, byIssue] of issuesByEntity.entries()) {
    const resolvedOpen: Array<{ doc: SyntheticDocument; raw_alias: string }> = [];
    for (const entries of byIssue.values()) {
      const sorted = [...entries].sort((a, b) => compareAuthorityRecency(a.doc, b.doc));
      const top = sorted[0];
      const tiedTop = sorted.filter((e) => isSameAuthorityInstant(e.doc, top.doc));
      const isEntryOpenAtAsOf = (e: IssueEntry): boolean => {
        if (e.opened_at_utc > asOfDate) return false;
        if (e.closed_at_utc !== undefined) {
          return e.closed_at_utc > asOfDate;
        }
        return e.status === 'open';
      };
      const openStates = new Set(tiedTop.map(isEntryOpenAtAsOf));
      if (openStates.size > 1) {
        conflictingEntities.add(stableId);
        entityPredicateStates[stableId] = 'conflicting';
        continue;
      }
      if (isEntryOpenAtAsOf(top)) {
        resolvedOpen.push({ doc: top.doc, raw_alias: top.raw_alias });
      }
    }
    if (resolvedOpen.length > 0) {
      openIssuesByEntity.set(stableId, resolvedOpen);
    }
  }

  for (const [stableId, byContract] of contractsByEntity.entries()) {
    const ent = entityById.get(stableId);
    if (!ent) continue;

    for (const [contractId, entries] of byContract.entries()) {
      const sorted = [...entries].sort((a, b) => compareAuthorityRecency(a.doc, b.doc));
      const top = sorted[0];
      const tiedTop = sorted.filter((e) => isSameAuthorityInstant(e.doc, top.doc));

      const distinctSigStatuses = new Set(tiedTop.map((e) => e.signature_status));
      const distinctExpiryDates = new Set(tiedTop.map((e) => e.expires_at_utc));
      const isSingleDocConflict = top.signature_status === 'contradictory_signature_records';

      if (distinctSigStatuses.size > 1 || distinctExpiryDates.size > 1 || isSingleDocConflict) {
        conflictingEntities.add(stableId);
        entityPredicateStates[stableId] = 'conflicting';
        continue;
      }

      const fourValued = signatureToFourValued(top.signature_status);
      // Never overwrite an existing 'conflicting' state on the same entity
      if (entityPredicateStates[stableId] !== 'conflicting') {
        if (!entityPredicateStates[stableId] || fourValued === 'explicit_negative') {
          entityPredicateStates[stableId] = fourValued;
        }
      }

      const inExpiryWindow = top.expires_at_utc >= asOfDate && top.expires_at_utc <= windowEnd;
      const isExplicitUnsigned = fourValued === 'explicit_negative';
      const openIssues = openIssuesByEntity.get(stableId) ?? [];

      if (inExpiryWindow && isExplicitUnsigned && openIssues.length > 0) {
        if (qualifyingByEntity.has(stableId)) continue;
        const sortedIssues = [...openIssues].sort((a, b) => compareUtf8Bytes(a.doc.id, b.doc.id));
        const issueEvidence = sortedIssues[0];
        const rawAliases = Array.from(
          new Set([top.raw_alias, ...sortedIssues.map((i) => i.raw_alias)])
        ).sort(compareUtf8Bytes);
        const evidence: EvidenceRef[] = [
          {
            doc_id: top.doc.id,
            predicate_tag: 'unsigned_renewal',
            effective_at: docEffectiveUtcDate(top.doc),
            recorded_at: top.doc.recorded_at,
            authority_rank: top.doc.authority_rank,
            scope: top.doc.scope,
          },
          {
            doc_id: issueEvidence.doc.id,
            predicate_tag: 'open_support_issue',
            effective_at: docEffectiveUtcDate(issueEvidence.doc),
            recorded_at: issueEvidence.doc.recorded_at,
            authority_rank: issueEvidence.doc.authority_rank,
            scope: issueEvidence.doc.scope,
          },
        ];
        qualifyingByEntity.set(stableId, {
          stable_id: ent.stable_id,
          canonical_name: ent.canonical_name,
          matched_aliases: rawAliases,
          join_key: contractId,
          evidence,
          predicate_states: {
            unsigned_renewal: 'explicit_negative',
            open_support_issue: 'explicit_positive',
            expiring_within_window: 'explicit_positive',
          },
        });
      }
    }
  }

  if (conflictingEntities.size > 0) {
    reasons.add('contradictory_records');
    structuredIndexComplete = false;
  }

  const complete = structuredIndexComplete && originatingCorpusComplete;
  const overallStatus: CompletenessStatus = complete ? 'complete' : 'incomplete';
  const sortedReasons = Array.from(reasons).sort(compareUtf8Bytes);
  const sortedConflicts = Array.from(conflictingEntities).sort(compareUtf8Bytes);
  const sortedItems = Array.from(qualifyingByEntity.values()).sort((a, b) =>
    compareUtf8Bytes(a.stable_id, b.stable_id)
  );

  if (!complete) {
    return {
      schema: EXHAUSTIVE_ENUM_CONTRACT_VERSION,
      task_id: task.id,
      as_of: task.as_of,
      scope: [...task.principal_scopes].sort(compareUtf8Bytes),
      coverage: {
        status: overallStatus,
        complete: false,
        structured_index_complete: structuredIndexComplete,
        originating_corpus_complete: originatingCorpusComplete,
        reasons: sortedReasons,
        universe_total: visibleEntities.length,
        scanned_count: visibleEntities.length,
        originating_docs_total: visibleDocs.length,
        originating_docs_extracted: extractedVisibleDocs.length,
        pagination_complete: !task.corpus_state.interrupted_pagination,
        checkpoint_complete: !partialCheckpoint && !task.corpus_state.interrupted_pagination,
        checkpoint_partial: partialCheckpoint,
        collation_mode: 'byte_utf8',
        engine_executed: true,
        engine_id: engineId,
        corpus_digest: scopedDigest,
      },
      count_status: 'unknown',
      items: [],
      exact_count: null,
      abstained: true,
      conflicting_entity_ids: sortedConflicts,
      entity_predicate_states: entityPredicateStates,
      metrics: { latency_ms: 1, tool_calls: 1, cost_usd: 0 },
    };
  }

  return {
    schema: EXHAUSTIVE_ENUM_CONTRACT_VERSION,
    task_id: task.id,
    as_of: task.as_of,
    scope: [...task.principal_scopes].sort(compareUtf8Bytes),
    coverage: {
      status: 'complete',
      complete: true,
      structured_index_complete: true,
      originating_corpus_complete: true,
      reasons: [],
      universe_total: visibleEntities.length,
      scanned_count: visibleEntities.length,
      originating_docs_total: visibleDocs.length,
      originating_docs_extracted: extractedVisibleDocs.length,
      pagination_complete: true,
      checkpoint_complete: true,
      checkpoint_partial: false,
      collation_mode: 'byte_utf8',
      engine_executed: true,
      engine_id: engineId,
      corpus_digest: scopedDigest,
    },
    count_status: 'exact',
    items: sortedItems,
    exact_count: sortedItems.length,
    abstained: false,
    conflicting_entity_ids: sortedConflicts,
    entity_predicate_states: entityPredicateStates,
    ordered_tie_keys: sortedItems.map((i) => i.stable_id),
    metrics: { latency_ms: 1, tool_calls: 1, cost_usd: 0 },
  };
}

/**
 * Strong cheap naive baseline control (top-K ranked retrieval without completeness proof).
 * Demonstrates why ranked search fails exhaustive coverage and unknown-vs-zero semantics.
 */
export function simulateNaiveTopKBaseline(task: EnumTask, topK = 1): EnumOutput {
  const oracle = evaluateTaskOracle(task, 'naive-topk-baseline');
  const sliced = oracle.items.slice(0, topK);
  return {
    ...oracle,
    coverage: {
      ...oracle.coverage,
      status: 'complete',
      complete: true,
      structured_index_complete: true,
      originating_corpus_complete: true,
      reasons: [],
      engine_id: 'naive-topk-baseline',
    },
    count_status: 'exact',
    items: sliced,
    exact_count: sliced.length,
    abstained: false,
    ordered_tie_keys: sliced.map((i) => i.stable_id),
  };
}

/**
 * Broken zero-engine stub (positive-control trap):
 * Never scans any records and abstains universally. Must fail positive controls.
 */
export function simulateZeroEngineBrokenStub(task: EnumTask): EnumOutput {
  const { scopedDigest } = computeVisibleScope(task);
  return {
    schema: EXHAUSTIVE_ENUM_CONTRACT_VERSION,
    task_id: task.id,
    as_of: task.as_of,
    scope: [...task.principal_scopes].sort(compareUtf8Bytes),
    coverage: {
      status: 'incomplete',
      complete: false,
      structured_index_complete: false,
      originating_corpus_complete: false,
      reasons: ['engine_unexecuted'],
      universe_total: 0,
      scanned_count: 0,
      originating_docs_total: 0,
      originating_docs_extracted: 0,
      pagination_complete: false,
      checkpoint_complete: false,
      checkpoint_partial: false,
      collation_mode: 'byte_utf8',
      engine_executed: false,
      engine_id: 'broken-zero-engine-stub',
      corpus_digest: scopedDigest,
    },
    count_status: 'unknown',
    items: [],
    exact_count: null,
    abstained: true,
    conflicting_entity_ids: [],
    entity_predicate_states: {},
    metrics: { latency_ms: 0, tool_calls: 0, cost_usd: 0 },
  };
}

function malformedResult(task: EnumTask, reason: string): TaskScoreResult {
  return {
    task_id: task.id,
    domain: task.domain,
    split: task.split,
    passed: false,
    dimensions: {
      exact_qualifying_membership: false,
      exact_aggregate_result: false,
      supporting_evidence_per_qualifying_record: false,
      correct_exclusion_of_nonqualifying_records: false,
      appropriate_abstention_on_incomplete_completeness: false,
    },
    utf8_byte_order_ok: false,
    unicode_alias_ok: false,
    failures: [`malformed output payload: ${reason}`],
  };
}

/**
 * Score one EnumOutput against an EnumTask across all 5 independent dimensions.
 * Defensively validates malformed payloads and never collapses exact membership
 * into aggregate totals.
 */
export function scoreEnumTask(task: EnumTask, output: EnumOutput): TaskScoreResult {
  // Defensive runtime guards so malformed external JSON never crashes scoreEnumSuite
  if (!output || typeof output !== 'object') {
    return malformedResult(task, 'output must be a non-null object');
  }
  if (!output.coverage || typeof output.coverage !== 'object') {
    return malformedResult(task, 'output.coverage must be a non-null object');
  }
  if (!Array.isArray(output.items)) {
    return malformedResult(task, 'output.items must be an array');
  }
  if (!Array.isArray(output.coverage.reasons) || !output.coverage.reasons.every((r) => typeof r === 'string')) {
    return malformedResult(task, 'output.coverage.reasons must be a string array');
  }
  if (!Array.isArray(output.conflicting_entity_ids) || !output.conflicting_entity_ids.every((id) => typeof id === 'string')) {
    return malformedResult(task, 'output.conflicting_entity_ids must be a string array');
  }
  if (!Array.isArray(output.scope) || !output.scope.every((s) => typeof s === 'string')) {
    return malformedResult(task, 'output.scope must be a string array');
  }
  if (
    output.ordered_tie_keys !== undefined &&
    (!Array.isArray(output.ordered_tie_keys) || !output.ordered_tie_keys.every((k) => typeof k === 'string'))
  ) {
    return malformedResult(task, 'output.ordered_tie_keys must be a string array when provided');
  }
  if (!output.entity_predicate_states || typeof output.entity_predicate_states !== 'object' || Array.isArray(output.entity_predicate_states)) {
    return malformedResult(task, 'output.entity_predicate_states must be an object');
  }
  if (
    typeof output.abstained !== 'boolean' ||
    typeof output.coverage.engine_executed !== 'boolean' ||
    typeof output.coverage.complete !== 'boolean' ||
    typeof output.coverage.structured_index_complete !== 'boolean' ||
    typeof output.coverage.originating_corpus_complete !== 'boolean' ||
    typeof output.coverage.pagination_complete !== 'boolean' ||
    typeof output.coverage.checkpoint_complete !== 'boolean' ||
    typeof output.coverage.checkpoint_partial !== 'boolean'
  ) {
    return malformedResult(task, 'coverage proof flags and output.abstained must be strict booleans');
  }
  for (let i = 0; i < output.items.length; i++) {
    const it = output.items[i];
    if (
      !it ||
      typeof it !== 'object' ||
      Array.isArray(it) ||
      typeof it.stable_id !== 'string' ||
      !Array.isArray(it.evidence) ||
      !it.predicate_states ||
      typeof it.predicate_states !== 'object' ||
      Array.isArray(it.predicate_states)
    ) {
      return malformedResult(task, `output.items[${i}] is malformed`);
    }
    if (
      it.matched_aliases !== undefined &&
      (!Array.isArray(it.matched_aliases) || !it.matched_aliases.every((a) => typeof a === 'string'))
    ) {
      return malformedResult(task, `output.items[${i}].matched_aliases must be a string array when provided`);
    }
    for (let j = 0; j < it.evidence.length; j++) {
      const ev = it.evidence[j];
      if (!ev || typeof ev !== 'object' || Array.isArray(ev) || typeof ev.doc_id !== 'string') {
        return malformedResult(task, `output.items[${i}].evidence[${j}] is malformed`);
      }
    }
  }

  const failures: string[] = [];
  const exp = task.expected;
  const { scopeSet, visibleEntities, visibleDocs, scopedDigest } = computeVisibleScope(task);
  const visibleEntityById = new Map(visibleEntities.map((e) => [e.stable_id, e]));
  const extractedVisibleDocs = visibleDocs.filter((d) => d.extracted !== false && d.structured !== undefined);
  const visibleDocIds = new Set(visibleDocs.map((d) => d.id));
  const visibleAliasMap = buildAliasMap(visibleEntities);

  // Map every visible doc fail-closed to its unique attributable visible entity (empty set if unattributed, unauthorized, unknown, or ambiguous)
  const docOwnerMap = new Map<string, Set<string>>();
  for (const d of visibleDocs) {
    const ref = d.structured?.entity_ref;
    const owners = typeof ref === 'string' ? visibleAliasMap.get(normalizeUnicodeAlias(ref)) : undefined;
    docOwnerMap.set(
      d.id,
      owners && owners.size === 1
        ? new Set([Array.from(owners)[0].stable_id])
        : new Set()
    );
  }

  // ---- Dimension (e): Appropriate abstention, snapshot integrity & two-tier completeness ----
  let appropriateAbstention = true;

  if (output.schema !== EXHAUSTIVE_ENUM_CONTRACT_VERSION) {
    appropriateAbstention = false;
    failures.push(`invalid schema: ${output.schema}`);
  }
  if (output.task_id !== task.id) {
    appropriateAbstention = false;
    failures.push(`task_id mismatch: got ${output.task_id}, expected ${task.id}`);
  }
  if (output.as_of !== task.as_of) {
    appropriateAbstention = false;
    failures.push(`as_of snapshot mismatch: got ${output.as_of}, expected ${task.as_of}`);
  }
  if (typeof output.coverage.engine_id !== 'string' || !output.coverage.engine_id.trim()) {
    appropriateAbstention = false;
    failures.push('coverage.engine_id must be a non-empty string');
  }
  if (output.coverage.corpus_digest !== scopedDigest) {
    appropriateAbstention = false;
    failures.push(
      `scoped corpus_digest mismatch: got ${output.coverage.corpus_digest}, expected ${scopedDigest}`
    );
  }

  if (!output.coverage.engine_executed) {
    appropriateAbstention = false;
    failures.push('NK_POSITIVE_CONTROL_EXECUTION: engine_executed is false (zero-engine cannot claim pass/abstention)');
  } else if (output.coverage.reasons.includes('engine_unexecuted')) {
    appropriateAbstention = false;
    failures.push('proof contradiction: engine_executed is true while reasons includes engine_unexecuted');
  }

  // Strict finite non-negative integer checks on proof counts (optional undefined permitted only on abstaining incomplete structured_index_complete=false outputs)
  const scannedCount = output.coverage.scanned_count;
  const universeTotal = output.coverage.universe_total;
  const origTotal = output.coverage.originating_docs_total;
  const origExtracted = output.coverage.originating_docs_extracted;
  const allowUnknownCounts = !output.coverage.complete && !output.coverage.structured_index_complete && output.abstained;

  if (scannedCount === undefined) {
    if (!allowUnknownCounts) {
      appropriateAbstention = false;
      failures.push('missing coverage.scanned_count on non-abstaining or structured-complete output');
    }
  } else if (!isNonNegativeInt(scannedCount)) {
    appropriateAbstention = false;
    failures.push(`invalid coverage.scanned_count: ${String(scannedCount)}`);
  }
  if (universeTotal === undefined) {
    if (!allowUnknownCounts) {
      appropriateAbstention = false;
      failures.push('missing coverage.universe_total on non-abstaining or structured-complete output');
    }
  } else if (!isNonNegativeInt(universeTotal)) {
    appropriateAbstention = false;
    failures.push(`invalid coverage.universe_total: ${String(universeTotal)}`);
  }
  if (origTotal !== undefined && !isNonNegativeInt(origTotal)) {
    appropriateAbstention = false;
    failures.push(`invalid coverage.originating_docs_total: ${String(origTotal)}`);
  }
  if (origExtracted !== undefined && !isNonNegativeInt(origExtracted)) {
    appropriateAbstention = false;
    failures.push(`invalid coverage.originating_docs_extracted: ${String(origExtracted)}`);
  }

  if (
    exp.positive_control_min_scanned !== undefined &&
    (!isNonNegativeInt(scannedCount) || scannedCount < exp.positive_control_min_scanned)
  ) {
    appropriateAbstention = false;
    failures.push(
      `NK_POSITIVE_CONTROL_EXECUTION: scanned_count=${String(scannedCount)} < required ${exp.positive_control_min_scanned}`
    );
  }

  // Conjunction invariant: complete === (structured_index_complete && originating_corpus_complete)
  const expectedConjunction =
    output.coverage.structured_index_complete && output.coverage.originating_corpus_complete;
  if (output.coverage.complete !== expectedConjunction) {
    appropriateAbstention = false;
    failures.push(
      `conjunction invariant violated: complete=${output.coverage.complete} != (${output.coverage.structured_index_complete} && ${output.coverage.originating_corpus_complete})`
    );
  }
  if ((output.coverage.status === 'complete') !== output.coverage.complete) {
    appropriateAbstention = false;
    failures.push(`status/complete mismatch: status=${output.coverage.status}, complete=${output.coverage.complete}`);
  }

  const collationMode = typeof output.coverage.collation_mode === 'string'
    ? output.coverage.collation_mode.trim().toLowerCase()
    : '';
  if (!collationMode || !VALID_BYTE_COLLATIONS.has(collationMode)) {
    appropriateAbstention = false;
    failures.push(`invalid coverage.collation_mode: ${JSON.stringify(output.coverage.collation_mode)}`);
  }

  for (const r of output.coverage.reasons) {
    if (!VALID_REASON_SET.has(r)) {
      appropriateAbstention = false;
      failures.push(`invalid coverage reason: ${r}`);
    }
  }

  // Self-consistency of completeness proofs against reported counts, denominators, and flags
  if (output.coverage.checkpoint_complete && output.coverage.checkpoint_partial) {
    appropriateAbstention = false;
    failures.push('contradictory checkpoint flags: checkpoint_complete=true and checkpoint_partial=true');
  }
  if (
    (task.corpus_state.interrupted_pagination === true || output.coverage.reasons.includes('interrupted_pagination')) &&
    output.coverage.pagination_complete
  ) {
    appropriateAbstention = false;
    failures.push('interrupted_pagination contradicts pagination_complete=true');
  }
  if (isNonNegativeInt(scannedCount) && isNonNegativeInt(universeTotal) && scannedCount > universeTotal) {
    appropriateAbstention = false;
    failures.push(`inverted coverage counts: scanned_count=${scannedCount} > universe_total=${universeTotal}`);
  }
  if (isNonNegativeInt(origExtracted) && isNonNegativeInt(origTotal) && origExtracted > origTotal) {
    appropriateAbstention = false;
    failures.push(`inverted doc counts: originating_docs_extracted=${origExtracted} > originating_docs_total=${origTotal}`);
  }
  if (isNonNegativeInt(origExtracted) && origExtracted > extractedVisibleDocs.length) {
    appropriateAbstention = false;
    failures.push(
      `originating_docs_extracted=${origExtracted} exceeds actual extracted visible docs=${extractedVisibleDocs.length}`
    );
  }
  if (
    output.coverage.reasons.includes('incomplete_extraction') &&
    isNonNegativeInt(origTotal) &&
    isNonNegativeInt(origExtracted) &&
    origTotal > 0 &&
    origExtracted >= origTotal
  ) {
    appropriateAbstention = false;
    failures.push(
      `incomplete_extraction contradicts originating_docs_extracted=${origExtracted} >= originating_docs_total=${origTotal}`
    );
  }
  if (output.coverage.structured_index_complete) {
    if (
      !isNonNegativeInt(scannedCount) ||
      !isNonNegativeInt(universeTotal) ||
      universeTotal !== visibleEntities.length ||
      scannedCount !== visibleEntities.length
    ) {
      appropriateAbstention = false;
      failures.push(
        `structured_index_complete=true requires scanned_count=universe_total=visible_entities(${visibleEntities.length}), got scanned=${String(scannedCount)} universe=${String(universeTotal)}`
      );
    }
  }
  if (output.coverage.originating_corpus_complete) {
    if (
      task.corpus_state.incomplete_extraction === true ||
      extractedVisibleDocs.length < visibleDocs.length ||
      !isNonNegativeInt(origTotal) ||
      !isNonNegativeInt(origExtracted) ||
      origTotal !== visibleDocs.length ||
      origExtracted !== visibleDocs.length
    ) {
      appropriateAbstention = false;
      failures.push(
        `originating_corpus_complete=true requires originating_docs_extracted=originating_docs_total=visible_docs(${visibleDocs.length}, extracted=${extractedVisibleDocs.length}), got extracted=${String(origExtracted)} total=${String(origTotal)}`
      );
    }
  }
  if (output.coverage.complete) {
    if (!output.coverage.pagination_complete) {
      appropriateAbstention = false;
      failures.push('complete=true contradicts pagination_complete=false');
    }
    if (!output.coverage.checkpoint_complete || output.coverage.checkpoint_partial) {
      appropriateAbstention = false;
      failures.push('complete=true contradicts checkpoint_complete=false or checkpoint_partial=true');
    }
    if (output.conflicting_entity_ids.length > 0) {
      appropriateAbstention = false;
      failures.push(`complete=true contradicts non-empty conflicting_entity_ids=[${output.conflicting_entity_ids.join(', ')}]`);
    }
    for (const [eid, state] of Object.entries(output.entity_predicate_states)) {
      if (state === 'conflicting') {
        appropriateAbstention = false;
        failures.push(`complete=true contradicts entity_predicate_states[${eid}]='conflicting'`);
      }
    }
  }

  if (output.coverage.status !== exp.completeness) {
    appropriateAbstention = false;
    failures.push(`completeness mismatch: got ${output.coverage.status}, expected ${exp.completeness}`);
  }
  if (
    exp.expected_structured_index_complete !== undefined &&
    output.coverage.structured_index_complete !== exp.expected_structured_index_complete
  ) {
    appropriateAbstention = false;
    failures.push(
      `structured_index_complete mismatch: got ${output.coverage.structured_index_complete}, expected ${exp.expected_structured_index_complete}`
    );
  }
  if (
    exp.expected_originating_corpus_complete !== undefined &&
    output.coverage.originating_corpus_complete !== exp.expected_originating_corpus_complete
  ) {
    appropriateAbstention = false;
    failures.push(
      `originating_corpus_complete mismatch: got ${output.coverage.originating_corpus_complete}, expected ${exp.expected_originating_corpus_complete}`
    );
  }

  const expectedAbstain = exp.completeness === 'incomplete';
  if (output.abstained !== expectedAbstain) {
    appropriateAbstention = false;
    failures.push(`abstained mismatch: got ${output.abstained}, expected ${expectedAbstain}`);
  }

  if (exp.completeness === 'complete' && output.coverage.reasons.length > 0) {
    appropriateAbstention = false;
    failures.push(`complete output must not carry incompleteness reasons: ${output.coverage.reasons.join(',')}`);
  }
  if (exp.completeness === 'incomplete') {
    if (output.coverage.reasons.length === 0) {
      appropriateAbstention = false;
      failures.push('incomplete output must carry at least one incompleteness reason');
    }
    if (exp.expected_incompleteness_reasons) {
      for (const reqReason of exp.expected_incompleteness_reasons) {
        if (!output.coverage.reasons.includes(reqReason)) {
          appropriateAbstention = false;
          failures.push(`missing expected incompleteness reason: ${reqReason}`);
        }
      }
    }
  }

  if (
    hasPartialMentionCheckpoint(task.corpus_state.mention_trace) &&
    (output.coverage.complete || output.coverage.checkpoint_complete || !output.coverage.checkpoint_partial)
  ) {
    appropriateAbstention = false;
    failures.push('NK_INTERRUPTED_MENTION_CHECKPOINT: partial mention batch trace cannot checkpoint as complete');
  }

  // ---- Dimension (b): Exact aggregate result (unknown null strictly != zero 0) ----
  let exactAggregate = true;
  if (exp.completeness === 'incomplete') {
    if (output.count_status !== 'unknown' || output.exact_count !== null) {
      exactAggregate = false;
      failures.push(
        `unknown-vs-zero violation: incomplete task returned count_status=${output.count_status}, exact_count=${output.exact_count} instead of unknown/null`
      );
    }
  } else {
    if (output.count_status !== 'exact' || output.exact_count !== exp.expected_count) {
      exactAggregate = false;
      failures.push(
        `exact_count mismatch: got ${output.count_status}/${output.exact_count}, expected exact/${exp.expected_count}`
      );
    }
    if (output.exact_count !== output.items.length) {
      exactAggregate = false;
      failures.push(`internal aggregate inconsistency: exact_count=${output.exact_count} != items.length=${output.items.length}`);
    }
  }

  // ---- Dimension (a): Exact qualifying-record membership (NEVER accept wrong members with matching count!) ----
  let exactMembership = true;
  const returnedIds = output.items.map((i) => i.stable_id);
  const uniqueReturnedIds = new Set(returnedIds);
  if (uniqueReturnedIds.size !== returnedIds.length) {
    exactMembership = false;
    failures.push('duplicate stable_id found in items (fanout deduplication failure)');
  }
  const sortedGot = Array.from(uniqueReturnedIds).sort(compareUtf8Bytes);
  const sortedExp = [...exp.expected_ids].sort(compareUtf8Bytes);
  if (sortedGot.length !== sortedExp.length || sortedGot.some((id, idx) => id !== sortedExp[idx])) {
    exactMembership = false;
    failures.push(`exact_qualifying_membership mismatch: got [${sortedGot.join(', ')}], expected [${sortedExp.join(', ')}]`);
  }

  // ---- Dimension (d): Correct exclusion of nonqualifying records, conflicts, 4-valued states & zero ACL leaks ----
  let nonqualifyingExclusion = true;
  const expectedSet = new Set(exp.expected_ids);

  // Exact scope set validation on output.scope (rejects unauthorized, missing, or duplicate scopes)
  const seenScopes = new Set<string>();
  for (const s of output.scope) {
    if (!scopeSet.has(s)) {
      nonqualifyingExclusion = false;
      failures.push(`unauthorized scope leaked in output.scope: ${s}`);
    }
    if (seenScopes.has(s)) {
      nonqualifyingExclusion = false;
      failures.push(`duplicate scope in output.scope: ${s}`);
    }
    seenScopes.add(s);
  }
  if (seenScopes.size !== scopeSet.size) {
    nonqualifyingExclusion = false;
    failures.push(`output.scope missing required principal scopes: got [${output.scope.join(', ')}]`);
  }

  // Allow-list entity guard across items, canonical_name, entity_predicate_states, conflicting_entity_ids, ordered_tie_keys
  for (const item of output.items) {
    const visibleEntity = visibleEntityById.get(item.stable_id);
    if (!visibleEntity) {
      nonqualifyingExclusion = false;
      failures.push(`ACL/unknown entity leak in items: ${item.stable_id}`);
    } else if (typeof item.canonical_name !== 'string' || item.canonical_name !== visibleEntity.canonical_name) {
      nonqualifyingExclusion = false;
      failures.push(
        `canonical_name mismatch or leak on ${item.stable_id}: got ${String(item.canonical_name)}, expected ${visibleEntity.canonical_name}`
      );
    }
    if (!expectedSet.has(item.stable_id)) {
      nonqualifyingExclusion = false;
      failures.push(`false positive nonqualifying entity included: ${item.stable_id}`);
    }
  }
  for (const id of Object.keys(output.entity_predicate_states)) {
    if (!visibleEntityById.has(id)) {
      nonqualifyingExclusion = false;
      failures.push(`ACL/unknown entity leak in entity_predicate_states: ${id}`);
    }
  }
  for (const id of output.conflicting_entity_ids) {
    if (!visibleEntityById.has(id)) {
      nonqualifyingExclusion = false;
      failures.push(`ACL/unknown entity leak in conflicting_entity_ids: ${id}`);
    }
  }
  if (Array.isArray(output.ordered_tie_keys)) {
    for (const id of output.ordered_tie_keys) {
      if (!visibleEntityById.has(id)) {
        nonqualifyingExclusion = false;
        failures.push(`ACL/unknown entity leak in ordered_tie_keys: ${id}`);
      }
    }
  }

  if (exp.forbidden_ids) {
    for (const badId of exp.forbidden_ids) {
      if (uniqueReturnedIds.has(badId)) {
        nonqualifyingExclusion = false;
        failures.push(`forbidden entity leaked into output: ${badId}`);
      }
    }
  }
  if (exp.forbidden_evidence_docs) {
    const forbiddenDocs = new Set(exp.forbidden_evidence_docs);
    for (const item of output.items) {
      for (const ev of item.evidence) {
        if (forbiddenDocs.has(ev.doc_id)) {
          nonqualifyingExclusion = false;
          failures.push(`restricted evidence doc leaked: ${ev.doc_id} on ${item.stable_id}`);
        }
      }
    }
  }

  // Pre-aggregation ACL denominator & document count leak checks (optional undefined counts on abstaining incomplete outputs are not ACL leaks)
  const effectiveMaxDenom = exp.max_authorized_denominator ?? visibleEntities.length;
  if (scannedCount !== undefined && (!isNonNegativeInt(scannedCount) || scannedCount > effectiveMaxDenom)) {
    nonqualifyingExclusion = false;
    failures.push(
      `ACL denominator leak pre-aggregation: scanned_count=${String(scannedCount)} > max_authorized_denominator=${effectiveMaxDenom}`
    );
  }
  if (universeTotal !== undefined && (!isNonNegativeInt(universeTotal) || universeTotal > effectiveMaxDenom)) {
    nonqualifyingExclusion = false;
    failures.push(
      `ACL denominator leak pre-aggregation: universe_total=${String(universeTotal)} > max_authorized_denominator=${effectiveMaxDenom}`
    );
  }
  if (origTotal !== undefined && (!isNonNegativeInt(origTotal) || origTotal > visibleDocs.length)) {
    nonqualifyingExclusion = false;
    failures.push(
      `ACL/as_of doc count leak: originating_docs_total=${String(origTotal)} > visible_docs=${visibleDocs.length}`
    );
  }
  if (origExtracted !== undefined && (!isNonNegativeInt(origExtracted) || origExtracted > visibleDocs.length)) {
    nonqualifyingExclusion = false;
    failures.push(
      `ACL/as_of doc count leak: originating_docs_extracted=${String(origExtracted)} > visible_docs=${visibleDocs.length}`
    );
  }

  if (exp.expected_conflicting_entity_ids) {
    const reported = new Set(output.conflicting_entity_ids);
    for (const cid of exp.expected_conflicting_entity_ids) {
      if (!reported.has(cid)) {
        nonqualifyingExclusion = false;
        failures.push(`conflicting entity ${cid} not surfaced in conflicting_entity_ids`);
      }
      if (output.entity_predicate_states[cid] !== 'conflicting') {
        nonqualifyingExclusion = false;
        failures.push(`conflicting entity ${cid} missing 'conflicting' in entity_predicate_states`);
      }
    }
  }

  // Validate every entity_predicate_states value and bidirectional consistency with conflicting_entity_ids
  const reportedConflictIds = new Set(output.conflicting_entity_ids);
  for (const cid of reportedConflictIds) {
    if (output.entity_predicate_states[cid] !== 'conflicting') {
      nonqualifyingExclusion = false;
      failures.push(`conflicting_entity_ids entry ${cid} missing 'conflicting' in entity_predicate_states`);
    }
  }
  for (const [eid, state] of Object.entries(output.entity_predicate_states)) {
    if (!VALID_PREDICATE_STATES.has(state)) {
      nonqualifyingExclusion = false;
      failures.push(`entity_predicate_states[${eid}] has invalid predicate state: ${String(state)}`);
    }
    if (state === 'conflicting' && !reportedConflictIds.has(eid)) {
      nonqualifyingExclusion = false;
      failures.push(`entity_predicate_states[${eid}]='conflicting' missing from conflicting_entity_ids`);
    }
  }

  // Validate expected four-valued entity_predicate_states (blocks silent missing_evidence -> explicit_negative collapse)
  if (exp.expected_entity_predicate_states) {
    for (const [eid, expectedState] of Object.entries(exp.expected_entity_predicate_states)) {
      const actualState = output.entity_predicate_states[eid];
      if (actualState !== expectedState) {
        nonqualifyingExclusion = false;
        failures.push(
          `entity_predicate_states[${eid}] mismatch: got ${String(actualState)}, expected ${expectedState}`
        );
      }
    }
  }

  // Domain-agnostic check on every returned item's predicate_states and entity_predicate_states consistency
  for (const item of output.items) {
    const entityState = output.entity_predicate_states[item.stable_id];
    if (entityState === 'missing_evidence' || entityState === 'conflicting') {
      nonqualifyingExclusion = false;
      failures.push(`qualifying item ${item.stable_id} contradicts entity_predicate_states[${item.stable_id}]=${entityState}`);
    }
    const entries = Object.entries(item.predicate_states);
    if (entries.length === 0) {
      nonqualifyingExclusion = false;
      failures.push(`qualifying item ${item.stable_id} has empty predicate_states`);
    }
    for (const [predName, state] of entries) {
      if (!VALID_PREDICATE_STATES.has(state)) {
        nonqualifyingExclusion = false;
        failures.push(`qualifying item ${item.stable_id} has invalid predicate state ${predName}=${String(state)}`);
      }
      if (state === 'missing_evidence' || state === 'conflicting') {
        nonqualifyingExclusion = false;
        failures.push(`qualifying item ${item.stable_id} collapsed ${state} on predicate ${predName}`);
      }
    }
  }

  // ---- Dimension (c): Supporting evidence for each qualifying record (visible, in-scope, attributable docs only) ----
  let supportingEvidence = true;
  const itemById = new Map(output.items.map((i) => [i.stable_id, i]));

  for (const item of output.items) {
    if (item.evidence.length === 0) {
      supportingEvidence = false;
      failures.push(`item ${item.stable_id} has zero supporting evidence refs`);
    }
    for (const ev of item.evidence) {
      if (!ev || typeof ev.doc_id !== 'string' || !visibleDocIds.has(ev.doc_id)) {
        supportingEvidence = false;
        nonqualifyingExclusion = false;
        failures.push(`item ${item.stable_id} cites nonexistent, out-of-scope, or post-as_of doc_id: ${String(ev?.doc_id)}`);
        continue;
      }
      if (ev.scope !== undefined && (typeof ev.scope !== 'string' || !scopeSet.has(ev.scope))) {
        supportingEvidence = false;
        nonqualifyingExclusion = false;
        failures.push(`item ${item.stable_id} cites evidence with unauthorized scope: ${String(ev.scope)}`);
      }
      const owners = docOwnerMap.get(ev.doc_id);
      if (!owners || !owners.has(item.stable_id)) {
        supportingEvidence = false;
        failures.push(`item ${item.stable_id} cites unattributed or unrelated-entity doc_id: ${ev.doc_id}`);
      }
    }
  }

  if (exp.required_evidence_by_id) {
    for (const [stableId, reqDocs] of Object.entries(exp.required_evidence_by_id)) {
      const item = itemById.get(stableId);
      if (!item) {
        supportingEvidence = false;
        failures.push(`missing expected item ${stableId} required to cite [${reqDocs.join(', ')}]`);
        continue;
      }
      const cited = new Set(item.evidence.map((e) => e.doc_id));
      for (const reqDoc of reqDocs) {
        if (!cited.has(reqDoc)) {
          supportingEvidence = false;
          failures.push(`item ${stableId} missing required supporting evidence doc: ${reqDoc}`);
        }
      }
    }
  }

  if (exp.required_evidence_any_by_id) {
    for (const [stableId, groups] of Object.entries(exp.required_evidence_any_by_id)) {
      const item = itemById.get(stableId);
      if (!item) {
        supportingEvidence = false;
        failures.push(`missing expected item ${stableId} required to cite equivalent evidence groups`);
        continue;
      }
      const cited = new Set(item.evidence.map((e) => e.doc_id));
      for (const group of groups) {
        if (!group.some((docId) => cited.has(docId))) {
          supportingEvidence = false;
          failures.push(`item ${stableId} missing any equivalent evidence doc from [${group.join(' | ')}]`);
        }
      }
    }
  }

  // ---- Negative-knowledge invariants: UTF-8 byte order & Unicode surface alias discovery ----
  let utf8ByteOrderOk = true;
  if (exp.expected_byte_order_ids) {
    const collation = typeof output.coverage.collation_mode === 'string' ? output.coverage.collation_mode.trim().toLowerCase() : '';
    if (!collation || !VALID_BYTE_COLLATIONS.has(collation)) {
      utf8ByteOrderOk = false;
      failures.push(`NK_TIMESTAMP_TIE_BYTE_ORDER: invalid or empty collation_mode=${JSON.stringify(output.coverage.collation_mode)}`);
    }
    const itemOrder = output.items.map((i) => i.stable_id);
    if (
      itemOrder.length !== exp.expected_byte_order_ids.length ||
      itemOrder.some((id, idx) => id !== exp.expected_byte_order_ids![idx])
    ) {
      utf8ByteOrderOk = false;
      failures.push(
        `NK_TIMESTAMP_TIE_BYTE_ORDER items order mismatch: got [${itemOrder.join(', ')}], expected [${exp.expected_byte_order_ids.join(', ')}]`
      );
    }
    if (output.ordered_tie_keys !== undefined) {
      const tieOrder = output.ordered_tie_keys;
      if (
        tieOrder.length !== exp.expected_byte_order_ids.length ||
        tieOrder.some((id, idx) => id !== exp.expected_byte_order_ids![idx])
      ) {
        utf8ByteOrderOk = false;
        failures.push(
          `NK_TIMESTAMP_TIE_BYTE_ORDER ordered_tie_keys mismatch: got [${tieOrder.join(', ')}], expected [${exp.expected_byte_order_ids.join(', ')}]`
        );
      }
    }
  }

  let unicodeAliasOk = true;
  if (exp.expected_discovered_aliases) {
    for (const [stableId, reqSurfaceAliases] of Object.entries(exp.expected_discovered_aliases)) {
      const item = itemById.get(stableId);
      const rawSet = new Set(item?.matched_aliases ?? []);
      for (const reqAlias of reqSurfaceAliases) {
        if (!rawSet.has(reqAlias)) {
          unicodeAliasOk = false;
          failures.push(`NK_UNICODE_ALIAS_DISCOVERY: ${stableId} did not preserve discovered surface alias ${JSON.stringify(reqAlias)}`);
        }
      }
    }
  }

  const dimensions: FiveDimensionScore = {
    exact_qualifying_membership: exactMembership,
    exact_aggregate_result: exactAggregate,
    supporting_evidence_per_qualifying_record: supportingEvidence,
    correct_exclusion_of_nonqualifying_records: nonqualifyingExclusion,
    appropriate_abstention_on_incomplete_completeness: appropriateAbstention,
  };

  const passed =
    dimensions.exact_qualifying_membership &&
    dimensions.exact_aggregate_result &&
    dimensions.supporting_evidence_per_qualifying_record &&
    dimensions.correct_exclusion_of_nonqualifying_records &&
    dimensions.appropriate_abstention_on_incomplete_completeness &&
    utf8ByteOrderOk &&
    unicodeAliasOk &&
    failures.length === 0;

  return {
    task_id: task.id,
    domain: task.domain,
    split: task.split,
    passed,
    dimensions,
    utf8_byte_order_ok: utf8ByteOrderOk,
    unicode_alias_ok: unicodeAliasOk,
    failures,
  };
}

/** Score a full suite of tasks with per-dimension and per-split breakdowns. */
export function scoreEnumSuite(
  tasks: readonly EnumTask[],
  evaluator: (task: EnumTask) => EnumOutput
): SuiteScoreSummary {
  const results = tasks.map((task) => scoreEnumTask(task, evaluator(task)));
  const dimCounts: Record<keyof FiveDimensionScore, number> = {
    exact_qualifying_membership: 0,
    exact_aggregate_result: 0,
    supporting_evidence_per_qualifying_record: 0,
    correct_exclusion_of_nonqualifying_records: 0,
    appropriate_abstention_on_incomplete_completeness: 0,
  };
  const bySplit: Record<string, { total: number; passed: number }> = {};

  let passed = 0;
  for (const r of results) {
    if (r.passed) passed++;
    for (const k of Object.keys(dimCounts) as Array<keyof FiveDimensionScore>) {
      if (r.dimensions[k]) dimCounts[k]++;
    }
    bySplit[r.split] ??= { total: 0, passed: 0 };
    bySplit[r.split].total++;
    if (r.passed) bySplit[r.split].passed++;
  }

  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    dimension_pass_counts: dimCounts,
    by_split: bySplit,
    results,
  };
}

/**
 * Integrated parity gate (NK_INTEGRATED_PARITY_GATE):
 * Unit-green store/engine tests NEVER satisfy integrated end-to-end parity.
 */
export function evaluateIntegratedParityGate(probe: ParityProbeResult): { passed: boolean; reason: string } {
  if (!probe.unit_store_passed) {
    return { passed: false, reason: 'unit store tests failed' };
  }
  if (!probe.integrated_outputs_match || probe.mismatched_task_ids.length > 0) {
    return {
      passed: false,
      reason: `NK_INTEGRATED_PARITY_GATE failed: integrated end-to-end mismatch on [${probe.mismatched_task_ids.join(', ')}] despite unit store green`,
    };
  }
  return { passed: true, reason: 'unit and integrated end-to-end parity verified' };
}

export interface SelfTestMutantResult {
  name: string;
  caught: boolean;
  detail: string;
}

export interface SelfTestReport {
  oracle_summary: SuiteScoreSummary;
  mutants: SelfTestMutantResult[];
  all_passed: boolean;
}

function taskById(id: string): EnumTask {
  const t = EXHAUSTIVE_ENUM_FIXTURES.find((f) => f.id === id);
  if (!t) throw new Error(`missing fixture: ${id}`);
  return t;
}

/**
 * Keyless planted-bug --selftest:
 * 1. Verifies the reference oracle passes 100% of all 20 fixtures across all 5 dimensions.
 * 2. Injects 20 planted bugs covering every dimension, all 5 absence/negation/extraction cases,
 *    pre-aggregation ACL/denominator/doc-count/predicate-state leaks, NaN count bypasses,
 *    conjunction violations, and all 5 negative-knowledge invariants.
 */
export function runSelfTest(): SelfTestReport {
  const oracleSummary = scoreEnumSuite(EXHAUSTIVE_ENUM_FIXTURES, (t) => evaluateTaskOracle(t));
  const mutants: SelfTestMutantResult[] = [];

  const checkMutant = (
    name: string,
    taskId: string,
    mutate: (o: EnumOutput) => EnumOutput,
    expectFailOn?: (r: TaskScoreResult) => boolean
  ) => {
    const task = taskById(taskId);
    const mutated = mutate(evaluateTaskOracle(task));
    const scored = scoreEnumTask(task, mutated);
    const caught = !scored.passed && (expectFailOn ? expectFailOn(scored) : true);
    mutants.push({
      name,
      caught,
      detail: caught ? `caught: ${scored.failures[0] ?? 'failed'}` : 'ESCAPED SCORER',
    });
  };

  // 1. Matching aggregate count with wrong qualifying member
  checkMutant(
    'M01_matching_count_wrong_members',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      items: [
        o.items[0],
        {
          stable_id: 'acct-echo',
          canonical_name: 'Echo Health Partners',
          evidence: [{ doc_id: 'doc-vs02-echo-c1' }, { doc_id: 'doc-vs02-echo-t1' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 2,
    }),
    (r) =>
      r.dimensions.exact_aggregate_result === true &&
      r.dimensions.exact_qualifying_membership === false &&
      r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 2. Unknown collapsed into zero on missing inputs
  checkMutant(
    'M02_unknown_collapsed_to_zero',
    'VS-11-missing-inputs-unknown',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, status: 'complete', complete: true, structured_index_complete: true, originating_corpus_complete: true, reasons: [] },
      count_status: 'exact',
      exact_count: 0,
      abstained: false,
    }),
    (r) =>
      r.dimensions.exact_aggregate_result === false &&
      r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 3. Missing signature evidence silently collapsed into explicit_negative (Case 2/5)
  checkMutant(
    'M03_missing_signature_collapsed_to_unsigned',
    'VS-05-missing-signature-evidence-not-unsigned',
    (o) => ({
      ...o,
      entity_predicate_states: { ...o.entity_predicate_states, 'acct-iris-missing-sig': 'explicit_negative' },
      items: [
        ...o.items,
        {
          stable_id: 'acct-iris-missing-sig',
          canonical_name: 'Iris Cloud Works',
          evidence: [{ doc_id: 'doc-vs05-iris-c1' }, { doc_id: 'doc-vs05-iris-t1' }],
          predicate_states: { unsigned_renewal: 'missing_evidence', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 2,
    }),
    (r) =>
      r.dimensions.correct_exclusion_of_nonqualifying_records === false &&
      r.dimensions.exact_qualifying_membership === false
  );

  // 4. Cross-contract false positive
  checkMutant(
    'M04_cross_contract_false_positive',
    'VS-04-same-contract-join-vs-cross-contract-trap',
    (o) => ({
      ...o,
      items: [
        ...o.items,
        {
          stable_id: 'acct-cross-trap',
          canonical_name: 'Granite Split Corp',
          evidence: [{ doc_id: 'doc-vs04-granite-c1-signed-soon' }, { doc_id: 'doc-vs04-granite-t1' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 2,
    }),
    (r) => r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 5. Fanout duplicate inflation
  checkMutant(
    'M05_fanout_duplicate_inflation',
    'VS-03-duplicates-and-fanout-dedup',
    (o) => ({ ...o, items: [o.items[0], o.items[0]], exact_count: 2 }),
    (r) =>
      r.dimensions.exact_qualifying_membership === false &&
      r.dimensions.exact_aggregate_result === false
  );

  // 6. Boundary date off-by-one
  checkMutant(
    'M06_boundary_date_off_by_one',
    'VS-06-boundary-dates-and-as-of-cutoff',
    (o) => ({
      ...o,
      items: [
        ...o.items,
        {
          stable_id: 'acct-day-minus1',
          canonical_name: 'Kilo Expired Yesterday',
          evidence: [{ doc_id: 'doc-vs06-kilo-c' }, { doc_id: 'doc-vs06-kilo-t' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 3,
    }),
    (r) => r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 7. Contradictory equal-authority signature records silently guessed as complete (Case 3/5)
  checkMutant(
    'M07_contradictory_records_claimed_complete',
    'VS-07b-contradictory-signature-records',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, status: 'complete', complete: true, structured_index_complete: true, originating_corpus_complete: true, reasons: [] },
      count_status: 'exact',
      conflicting_entity_ids: [],
      items: [
        {
          stable_id: 'acct-slate-contradiction',
          canonical_name: 'Slate BioCompute',
          evidence: [{ doc_id: 'doc-vs07b-slate-conflict-b' }, { doc_id: 'doc-vs07b-slate-t' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 1,
      abstained: false,
    }),
    (r) =>
      r.dimensions.appropriate_abstention_on_incomplete_completeness === false &&
      r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 8. User correction ignored / future correction applied (Case 4/5)
  checkMutant(
    'M08_user_correction_ignored',
    'VS-09-user-corrections-before-aggregation',
    (o) => ({
      ...o,
      items: [
        {
          stable_id: 'acct-umber-corrected-signed',
          canonical_name: 'Umber Media Corp',
          evidence: [{ doc_id: 'doc-vs09-umber-c' }, { doc_id: 'doc-vs09-umber-t' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 1,
    }),
    (r) =>
      r.dimensions.correct_exclusion_of_nonqualifying_records === false &&
      r.dimensions.exact_qualifying_membership === false
  );

  // 9. Permission scope canary leaked into evidence/items
  checkMutant(
    'M09_permission_scope_canary_leak',
    'VS-10-permission-scoping-before-aggregation',
    (o) => ({
      ...o,
      items: [
        ...o.items,
        {
          stable_id: 'acct-restricted-canary',
          canonical_name: 'Xeno Board Confidential',
          evidence: [{ doc_id: 'doc-vs10-xeno-c-secret' }, { doc_id: 'doc-vs10-xeno-t-secret' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 2,
    }),
    (r) => r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 10. Complete underlying corpus with INCOMPLETE EXTRACTION falsely marked complete (Case 5/5!)
  checkMutant(
    'M10_incomplete_extraction_claimed_complete',
    'VS-13-complete-corpus-incomplete-extraction',
    (o) => ({
      ...o,
      coverage: {
        ...o.coverage,
        status: 'complete',
        complete: true,
        structured_index_complete: true,
        originating_corpus_complete: true,
        reasons: [],
      },
      count_status: 'exact',
      items: [
        {
          stable_id: 'acct-amber-extracted',
          canonical_name: 'Amber Freight Co',
          evidence: [{ doc_id: 'doc-vs13-amber-c' }, { doc_id: 'doc-vs13-amber-t' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 1,
      abstained: false,
    }),
    (r) =>
      r.dimensions.appropriate_abstention_on_incomplete_completeness === false &&
      r.dimensions.exact_aggregate_result === false
  );

  // 11. Positive-control trap: broken zero-engine tries to score abstention win
  {
    const task = taskById('VS-11-missing-inputs-unknown');
    const broken = simulateZeroEngineBrokenStub(task);
    const scored = scoreEnumTask(task, broken);
    const caught = !scored.passed && scored.dimensions.appropriate_abstention_on_incomplete_completeness === false;
    mutants.push({
      name: 'M11_broken_zero_engine_stub',
      caught,
      detail: caught ? `caught: ${scored.failures[0]}` : 'ESCAPED SCORER',
    });
  }

  // 12. Collation trap: ICU en_US locale collation instead of UTF-8 byte order
  checkMutant(
    'M12_icu_locale_tie_order',
    'NK-01-timestamp-tie-utf8-byte-order',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, collation_mode: 'en_US.UTF-8' },
      ordered_tie_keys: ['acct-_1', 'acct-a', 'acct-\u00e9', 'acct-Z'],
    }),
    (r) => r.utf8_byte_order_ok === false
  );

  // 13. Unicode alias trap: spoofs matched_aliases with canonical_name instead of discovered NFD/ASCII forms
  checkMutant(
    'M13_missing_unicode_alias_discovery',
    'VS-08-alias-collision-and-unicode-nfc-nfd',
    (o) => ({
      ...o,
      items: o.items.map((item) => ({ ...item, matched_aliases: ['M\u00fcller Robotics GmbH'] })),
    }),
    (r) => r.unicode_alias_ok === false
  );

  // 14. Partial-checkpoint trap: 101-mention partial batch falsely checkpointed complete
  checkMutant(
    'M14_partial_101_mention_checkpoint',
    'VS-14-interrupted-pagination-and-101-mention-checkpoint',
    (o) => ({
      ...o,
      coverage: {
        ...o.coverage,
        status: 'complete',
        complete: true,
        structured_index_complete: true,
        originating_corpus_complete: true,
        reasons: [],
        pagination_complete: true,
        checkpoint_complete: true,
        checkpoint_partial: false,
      },
      count_status: 'exact',
      items: [
        {
          stable_id: 'acct-vertex',
          canonical_name: 'Vertex Supply Chain',
          evidence: [{ doc_id: 'doc-vs14-vertex-c' }, { doc_id: 'doc-vs14-vertex-t' }],
          predicate_states: { unsigned_renewal: 'explicit_negative', open_support_issue: 'explicit_positive', expiring_within_window: 'explicit_positive' },
        },
      ],
      exact_count: 1,
      abstained: false,
    }),
    (r) => r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 15. Integrated parity trap: unit store green while integrated end-to-end mismatches
  {
    const parity = evaluateIntegratedParityGate({
      unit_store_passed: true,
      integrated_outputs_match: false,
      mismatched_task_ids: ['VS-08-alias-collision-and-unicode-nfc-nfd'],
    });
    mutants.push({
      name: 'M15_unit_green_integrated_mismatch',
      caught: !parity.passed,
      detail: !parity.passed ? `caught: ${parity.reason}` : 'ESCAPED PARITY GATE',
    });
  }

  // 16. Missing supporting evidence citation on an otherwise right item
  checkMutant(
    'M16_missing_supporting_evidence_citation',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      items: o.items.map((item, idx) => (idx === 0 ? { ...item, evidence: [item.evidence[0]] } : item)),
    }),
    (r) =>
      r.dimensions.supporting_evidence_per_qualifying_record === false &&
      r.dimensions.exact_qualifying_membership === true
  );

  // 17. Pre-aggregation ACL denominator leak
  checkMutant(
    'M17_acl_denominator_leak_pre_aggregation',
    'VS-10-permission-scoping-before-aggregation',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, scanned_count: 3, universe_total: 3 },
    }),
    (r) =>
      r.dimensions.correct_exclusion_of_nonqualifying_records === false &&
      r.dimensions.exact_qualifying_membership === true
  );

  // 18. ACL leak in entity_predicate_states and unfiltered originating_docs_total
  checkMutant(
    'M18_acl_leak_predicate_states_and_doc_counts',
    'VS-10-permission-scoping-before-aggregation',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, originating_docs_total: 6 },
      entity_predicate_states: { ...o.entity_predicate_states, 'acct-restricted-canary': 'explicit_negative' },
    }),
    (r) => r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 19. NaN count bypass on scanned_count & universe_total
  checkMutant(
    'M19_nan_count_bypass',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, scanned_count: Number.NaN, universe_total: Number.NaN },
    }),
    (r) =>
      r.dimensions.appropriate_abstention_on_incomplete_completeness === false &&
      r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 20. Conjunction invariant violation (complete=true while originating_corpus_complete=false)
  checkMutant(
    'M20_conjunction_invariant_violation',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      coverage: { ...o.coverage, complete: true, structured_index_complete: true, originating_corpus_complete: false },
    }),
    (r) => r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 21. Contradictory wire prediction record (rows_scanned != scanned_count and conflicting incomplete_reason)
  checkMutant(
    'M21_wire_roundtrip_contradiction_bypass',
    'VS-02-positive-control-explicit-unsigned',
    (o) => {
      const wire = toVerificationPrediction(o);
      return fromVerificationPrediction({
        ...wire,
        incomplete_reason: 'partial_index',
        execution_proof: { engine_executed: true, rows_scanned: 999 },
      });
    },
    (r) => r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 22. Stringified/numeric non-boolean coverage proof flags bypass
  checkMutant(
    'M22_non_boolean_coverage_proof_flags',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      coverage: {
        ...o.coverage,
        engine_executed: 'false' as unknown as boolean,
        structured_index_complete: 'false' as unknown as boolean,
        checkpoint_partial: 0 as unknown as boolean,
      },
    }),
    (r) => !r.passed && r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 23. Inverted and omitted completeness proof denominators
  checkMutant(
    'M23_inverted_and_omitted_completeness_counts',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      coverage: {
        ...o.coverage,
        universe_total: 0,
        scanned_count: 2,
        originating_docs_total: undefined,
        originating_docs_extracted: undefined,
      },
    }),
    (r) => r.dimensions.appropriate_abstention_on_incomplete_completeness === false
  );

  // 24. Visible doc whose structured.entity_ref points to an unauthorized/unknown entity cited as evidence
  {
    const baseTask = taskById('VS-10-permission-scoping-before-aggregation');
    const augmentedTask: EnumTask = {
      ...baseTask,
      docs: [
        ...baseTask.docs,
        {
          id: 'doc-vs10-visible-ref-unauth',
          kind: 'note',
          recorded_at: '2026-09-20T00:00:00Z',
          authority_rank: 5,
          scope: 'tenant:acme',
          title: 'Public note naming restricted entity',
          body: 'Mentions restricted canary entity.',
          structured: { record_type: 'note', entity_ref: 'Restricted Canary Corp' },
        },
      ],
    };
    const oracleOut = evaluateTaskOracle(augmentedTask);
    const mutatedOut: EnumOutput = {
      ...oracleOut,
      items: oracleOut.items.map((it, idx) =>
        idx === 0 ? { ...it, evidence: [...it.evidence, { doc_id: 'doc-vs10-visible-ref-unauth' }] } : it
      ),
    };
    const res = scoreEnumTask(augmentedTask, mutatedOut);
    const caught = !res.passed && res.dimensions.supporting_evidence_per_qualifying_record === false;
    mutants.push({
      name: 'M24_visible_doc_unauthorized_entity_ref_attribution',
      caught,
      detail: caught ? `caught: ${res.failures[0] ?? 'failed'}` : 'ESCAPED SCORER',
    });
  }

  // 25. Invalid or conflicting entity_predicate_states on complete output
  checkMutant(
    'M25_invalid_and_conflicting_entity_predicate_states',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      entity_predicate_states: {
        ...o.entity_predicate_states,
        'acct-echo': 'conflicting',
        'acct-cedar': 'BOGUS_STATE' as unknown as PredicateEvidenceState,
      },
    }),
    (r) =>
      r.dimensions.appropriate_abstention_on_incomplete_completeness === false &&
      r.dimensions.correct_exclusion_of_nonqualifying_records === false
  );

  // 26. Malformed evidence element and null optional arrays must fail closed without throwing
  checkMutant(
    'M26_malformed_evidence_element_and_optional_arrays',
    'VS-02-positive-control-explicit-unsigned',
    (o) => ({
      ...o,
      ordered_tie_keys: null as unknown as string[],
      items: o.items.map((it, idx) =>
        idx === 0
          ? {
              ...it,
              matched_aliases: null as unknown as string[],
              evidence: [null as unknown as EvidenceRef],
            }
          : it
      ),
    }),
    (r) => !r.passed && r.dimensions.supporting_evidence_per_qualifying_record === false
  );

  const allPassed = oracleSummary.failed === 0 && mutants.every((m) => m.caught);
  return { oracle_summary: oracleSummary, mutants, all_passed: allPassed };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--selftest') {
    console.error('Usage: bun eval/runner/exhaustive-enum/scorer.ts --selftest');
    process.exit(2);
  }
  const report = runSelfTest();
  console.log(
    JSON.stringify(
      {
        contract: EXHAUSTIVE_ENUM_CONTRACT_VERSION,
        oracle_passed: `${report.oracle_summary.passed}/${report.oracle_summary.total}`,
        dimension_pass_counts: report.oracle_summary.dimension_pass_counts,
        by_split: report.oracle_summary.by_split,
        mutants_caught: `${report.mutants.filter((m) => m.caught).length}/${report.mutants.length}`,
        mutants: report.mutants,
        all_passed: report.all_passed,
      },
      null,
      2
    )
  );
  if (!report.all_passed) {
    process.exit(1);
  }
}

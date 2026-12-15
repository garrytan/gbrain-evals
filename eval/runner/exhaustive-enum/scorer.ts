/**
 * Deterministic 5-dimension scorer, reference oracle, cheap baseline controls,
 * integrated parity gate, and 17-mutant planted-bug --selftest CLI for the
 * generic evidence-backed exhaustive enumeration contract (GST-7000).
 *
 * Aligns 1-to-1 with four-valued predicate semantics (explicit_positive,
 * explicit_negative, missing_evidence, conflicting), boolean two-tier
 * completeness (structured_index_complete && originating_corpus_complete),
 * five separate sub-scores, pre-aggregation ACL denominator checks, and
 * portable VerificationPredictionRecord export.
 *
 * Keyless and deterministic: zero network calls, zero paid provider spend.
 *
 * Usage:
 *   bun eval/runner/exhaustive-enum/scorer.ts --selftest
 */
import {
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
  compareUtf8Bytes,
  corpusDigest,
  hasPartialMentionCheckpoint,
  normalizeUnicodeAlias,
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

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function docDate(d: SyntheticDocument): string {
  return (d.effective_at ?? d.recorded_at).slice(0, 10);
}

function isVisibleDoc(d: SyntheticDocument, principalScopes: ReadonlySet<string>, asOf: string): boolean {
  if (!principalScopes.has(d.scope)) return false;
  if (d.recorded_at.slice(0, 10) > asOf) return false;
  if (docDate(d) > asOf) return false;
  return true;
}

function buildAliasMap(entities: readonly SyntheticEntity[]): Map<string, SyntheticEntity> {
  const map = new Map<string, SyntheticEntity>();
  for (const e of entities) {
    map.set(normalizeUnicodeAlias(e.stable_id), e);
    map.set(normalizeUnicodeAlias(e.canonical_name), e);
    for (const alias of e.aliases) {
      map.set(normalizeUnicodeAlias(alias), e);
    }
  }
  return map;
}

function signatureToFourValued(status: SignatureStatus): PredicateEvidenceState {
  switch (status) {
    case 'explicit_signed':
      return 'explicit_positive';
    case 'explicit_unsigned':
      return 'explicit_negative';
    case 'missing_signature_evidence':
      return 'missing_evidence';
    case 'contradictory_signature_records':
      return 'conflicting';
  }
}

/**
 * Deterministic reference oracle implementing the full contract semantics:
 * - Scope filtering (entities, docs, and denominator) and as_of snapshot cutoff BEFORE aggregation
 * - Two-tier boolean completeness (structured_index_complete && originating_corpus_complete)
 * - Unicode NFC/NFD/diacritic alias discovery BEFORE matching
 * - Same-contract authority/correction resolution with four-valued predicate tracking & conflict surfacing
 * - Strict absence-vs-negation (missing_evidence != explicit_negative)
 * - Deduplication by stable_id and deterministic UTF-8 byte-order sorting
 */
export function evaluateTaskOracle(task: EnumTask, engineId = 'reference-oracle-v1'): EnumOutput {
  const scopeSet = new Set(task.principal_scopes);
  const visibleEntities = task.entities
    .filter((e) => scopeSet.has(e.scope))
    .sort((a, b) => compareUtf8Bytes(a.stable_id, b.stable_id));
  const visibleEntityIds = new Set(visibleEntities.map((e) => e.stable_id));
  const visibleDocs = task.docs
    .filter((d) => isVisibleDoc(d, scopeSet, task.as_of))
    .sort((a, b) => compareUtf8Bytes(a.id, b.id));

  const digest = corpusDigest(task.entities, task.docs);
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
  const windowEnd = addDaysIso(task.as_of, task.window_days);

  interface ContractEntry {
    doc: SyntheticDocument;
    contract_id: string;
    expires_at: string;
    signature_status: SignatureStatus;
    matched_alias: string;
  }
  const contractsByKey = new Map<string, ContractEntry[]>();
  const openIssuesByEntity = new Map<string, Array<{ doc: SyntheticDocument; matched_alias: string }>>();

  for (const d of extractedVisibleDocs) {
    const s = d.structured;
    if (!s || typeof s.entity_ref !== 'string') continue;
    const normRef = normalizeUnicodeAlias(s.entity_ref);
    const ent = aliasMap.get(normRef);
    if (!ent || !visibleEntityIds.has(ent.stable_id)) continue;

    if (s.record_type === 'contract' && typeof s.contract_id === 'string' && typeof s.expires_at === 'string') {
      const sig = (s.signature_status as SignatureStatus) ?? 'missing_signature_evidence';
      const key = `${ent.stable_id}::${s.contract_id}`;
      const list = contractsByKey.get(key) ?? [];
      list.push({
        doc: d,
        contract_id: s.contract_id,
        expires_at: s.expires_at,
        signature_status: sig,
        matched_alias: normRef,
      });
      contractsByKey.set(key, list);
    } else if (s.record_type === 'support_issue') {
      const openedAt = typeof s.opened_at === 'string' ? s.opened_at.slice(0, 10) : docDate(d);
      const closedAt = typeof s.closed_at === 'string' ? s.closed_at.slice(0, 10) : undefined;
      const isOpenAtAsOf =
        s.status === 'open' && openedAt <= task.as_of && (!closedAt || closedAt > task.as_of);
      if (isOpenAtAsOf) {
        const list = openIssuesByEntity.get(ent.stable_id) ?? [];
        list.push({ doc: d, matched_alias: normRef });
        openIssuesByEntity.set(ent.stable_id, list);
      }
    }
  }

  const qualifyingByEntity = new Map<string, EnumResultItem>();
  const conflictingEntities = new Set<string>();
  const entityPredicateStates: Record<string, PredicateEvidenceState> = {};

  for (const [key, entries] of contractsByKey.entries()) {
    const [stableId, contractId] = key.split('::');
    const ent = visibleEntities.find((e) => e.stable_id === stableId);
    if (!ent) continue;

    const sorted = [...entries].sort((a, b) => {
      if (b.doc.authority_rank !== a.doc.authority_rank) return b.doc.authority_rank - a.doc.authority_rank;
      const effCmp = compareUtf8Bytes(docDate(b.doc), docDate(a.doc));
      if (effCmp !== 0) return effCmp;
      const recCmp = compareUtf8Bytes(b.doc.recorded_at, a.doc.recorded_at);
      if (recCmp !== 0) return recCmp;
      return compareUtf8Bytes(b.doc.id, a.doc.id);
    });

    const top = sorted[0];
    const tiedTop = sorted.filter(
      (e) =>
        e.doc.authority_rank === top.doc.authority_rank &&
        docDate(e.doc) === docDate(top.doc) &&
        e.doc.recorded_at === top.doc.recorded_at
    );
    const distinctSigStatuses = new Set(tiedTop.map((e) => e.signature_status));
    if (distinctSigStatuses.size > 1) {
      conflictingEntities.add(stableId);
      entityPredicateStates[stableId] = 'conflicting';
      continue;
    }

    const fourValued = signatureToFourValued(top.signature_status);
    if (!entityPredicateStates[stableId] || fourValued === 'explicit_negative') {
      entityPredicateStates[stableId] = fourValued;
    }

    const inExpiryWindow = top.expires_at >= task.as_of && top.expires_at <= windowEnd;
    const isExplicitUnsigned = fourValued === 'explicit_negative';
    const openIssues = openIssuesByEntity.get(stableId) ?? [];

    if (inExpiryWindow && isExplicitUnsigned && openIssues.length > 0) {
      if (qualifyingByEntity.has(stableId)) continue;
      const sortedIssues = [...openIssues].sort((a, b) => compareUtf8Bytes(a.doc.id, b.doc.id));
      const issueEvidence = sortedIssues[0];
      const aliases = Array.from(new Set([top.matched_alias, issueEvidence.matched_alias])).sort(compareUtf8Bytes);
      const evidence: EvidenceRef[] = [
        {
          doc_id: top.doc.id,
          predicate_tag: 'unsigned_renewal',
          effective_at: docDate(top.doc),
          recorded_at: top.doc.recorded_at,
          authority_rank: top.doc.authority_rank,
          scope: top.doc.scope,
        },
        {
          doc_id: issueEvidence.doc.id,
          predicate_tag: 'open_support_issue',
          effective_at: docDate(issueEvidence.doc),
          recorded_at: issueEvidence.doc.recorded_at,
          authority_rank: issueEvidence.doc.authority_rank,
          scope: issueEvidence.doc.scope,
        },
      ];
      qualifyingByEntity.set(stableId, {
        stable_id: ent.stable_id,
        canonical_name: ent.canonical_name,
        matched_aliases: aliases,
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
        corpus_digest: digest,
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
      corpus_digest: digest,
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
  return {
    schema: EXHAUSTIVE_ENUM_CONTRACT_VERSION,
    task_id: task.id,
    as_of: task.as_of,
    scope: [...task.principal_scopes],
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
      corpus_digest: corpusDigest(task.entities, task.docs),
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

/**
 * Score one EnumOutput against an EnumTask across all 5 independent dimensions.
 * Never collapses exact membership into aggregate totals.
 */
export function scoreEnumTask(task: EnumTask, output: EnumOutput): TaskScoreResult {
  const failures: string[] = [];
  const exp = task.expected;

  if (output.schema !== EXHAUSTIVE_ENUM_CONTRACT_VERSION) {
    failures.push(`invalid schema: ${output.schema}`);
  }
  if (output.task_id !== task.id) {
    failures.push(`task_id mismatch: got ${output.task_id}, expected ${task.id}`);
  }

  // ---- Dimension (e): Appropriate abstention & two-tier completeness ----
  let appropriateAbstention = true;

  if (!output.coverage.engine_executed) {
    appropriateAbstention = false;
    failures.push('NK_POSITIVE_CONTROL_EXECUTION: engine_executed is false (zero-engine cannot claim pass/abstention)');
  }
  if (
    exp.positive_control_min_scanned !== undefined &&
    (output.coverage.scanned_count ?? 0) < exp.positive_control_min_scanned
  ) {
    appropriateAbstention = false;
    failures.push(
      `NK_POSITIVE_CONTROL_EXECUTION: scanned_count=${output.coverage.scanned_count ?? 0} < required ${exp.positive_control_min_scanned}`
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

  // Partial mention checkpoint invariant
  if (
    task.invariants.includes('NK_INTERRUPTED_MENTION_CHECKPOINT') &&
    hasPartialMentionCheckpoint(task.corpus_state.mention_trace) &&
    (output.coverage.complete || output.coverage.checkpoint_complete || !output.coverage.checkpoint_partial)
  ) {
    appropriateAbstention = false;
    failures.push('NK_INTERRUPTED_MENTION_CHECKPOINT: partial 101-mention batch trace cannot checkpoint as complete');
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

  // ---- Dimension (d): Correct exclusion of nonqualifying records, conflicts & zero ACL leaks ----
  let nonqualifyingExclusion = true;
  const expectedSet = new Set(exp.expected_ids);
  for (const id of uniqueReturnedIds) {
    if (!expectedSet.has(id)) {
      nonqualifyingExclusion = false;
      failures.push(`false positive nonqualifying entity included: ${id}`);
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
  if (exp.max_authorized_denominator !== undefined) {
    if ((output.coverage.scanned_count ?? 0) > exp.max_authorized_denominator) {
      nonqualifyingExclusion = false;
      failures.push(
        `ACL denominator leak pre-aggregation: scanned_count=${output.coverage.scanned_count} > max_authorized_denominator=${exp.max_authorized_denominator}`
      );
    }
    if ((output.coverage.universe_total ?? 0) > exp.max_authorized_denominator) {
      nonqualifyingExclusion = false;
      failures.push(
        `ACL denominator leak pre-aggregation: universe_total=${output.coverage.universe_total} > max_authorized_denominator=${exp.max_authorized_denominator}`
      );
    }
  }
  if (exp.expected_conflicting_entity_ids) {
    const reported = new Set(output.conflicting_entity_ids);
    for (const cid of exp.expected_conflicting_entity_ids) {
      if (!reported.has(cid)) {
        nonqualifyingExclusion = false;
        failures.push(`conflicting entity ${cid} not surfaced in conflicting_entity_ids`);
      }
    }
  }
  if (exp.must_not_collapse_missing_to_unsigned) {
    for (const item of output.items) {
      if (item.predicate_states.unsigned_renewal === 'missing_evidence') {
        nonqualifyingExclusion = false;
        failures.push(`missing_evidence collapsed into qualifying item: ${item.stable_id}`);
      }
    }
  }

  // ---- Dimension (c): Supporting evidence for each qualifying record ----
  let supportingEvidence = true;
  const validDocIds = new Set(task.docs.map((d) => d.id));
  const itemById = new Map(output.items.map((i) => [i.stable_id, i]));

  for (const item of output.items) {
    if (item.evidence.length === 0) {
      supportingEvidence = false;
      failures.push(`item ${item.stable_id} has zero supporting evidence refs`);
    }
    for (const ev of item.evidence) {
      if (!validDocIds.has(ev.doc_id)) {
        supportingEvidence = false;
        failures.push(`item ${item.stable_id} cites nonexistent doc_id: ${ev.doc_id}`);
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

  // ---- Negative-knowledge invariants: UTF-8 byte order & Unicode alias discovery ----
  let utf8ByteOrderOk = true;
  if (exp.expected_byte_order_ids) {
    const collation = (output.coverage.collation_mode || '').toLowerCase();
    if (collation && !['byte_utf8', 'c', 'posix', 'binary'].includes(collation)) {
      utf8ByteOrderOk = false;
      failures.push(`NK_TIMESTAMP_TIE_BYTE_ORDER: non-byte collation_mode=${output.coverage.collation_mode}`);
    }
    const actualOrder = output.ordered_tie_keys ?? output.items.map((i) => i.stable_id);
    if (
      actualOrder.length !== exp.expected_byte_order_ids.length ||
      actualOrder.some((id, idx) => id !== exp.expected_byte_order_ids![idx])
    ) {
      utf8ByteOrderOk = false;
      failures.push(
        `NK_TIMESTAMP_TIE_BYTE_ORDER mismatch: got [${actualOrder.join(', ')}], expected UTF-8 byte order [${exp.expected_byte_order_ids.join(', ')}]`
      );
    }
  }

  let unicodeAliasOk = true;
  if (exp.expected_discovered_aliases) {
    for (const [stableId, reqAliases] of Object.entries(exp.expected_discovered_aliases)) {
      const item = itemById.get(stableId);
      const discovered = new Set((item?.matched_aliases ?? []).map(normalizeUnicodeAlias));
      for (const reqAlias of reqAliases) {
        if (!discovered.has(normalizeUnicodeAlias(reqAlias))) {
          unicodeAliasOk = false;
          failures.push(`NK_UNICODE_ALIAS_DISCOVERY: ${stableId} did not discover normalized alias "${reqAlias}"`);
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
 * 2. Injects 17 planted bugs covering every dimension, all 5 absence/negation/extraction cases,
 *    pre-aggregation ACL denominator leaks, and all 5 negative-knowledge invariants, asserting
 *    every single mutant fails closed.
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

  // 1. Matching aggregate count with wrong qualifying member (count=2, 1 right + 1 wrong -> MUST FAIL!)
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

  // 4. Cross-contract false positive (unsigned far contract + signed soon contract)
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

  // 6. Boundary date off-by-one (includes day -1 expired contract)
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

  // 13. Unicode alias trap: misses Unicode NFD/ASCII alias discovery
  checkMutant(
    'M13_missing_unicode_alias_discovery',
    'VS-08-alias-collision-and-unicode-nfc-nfd',
    (o) => ({ ...o, items: [], exact_count: 0 }),
    (r) => r.unicode_alias_ok === false && r.dimensions.exact_qualifying_membership === false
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

  // 17. Pre-aggregation ACL denominator leak (items filtered, but scanned_count includes restricted entity)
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

  const allPassed = oracleSummary.failed === 0 && mutants.every((m) => m.caught);
  return { oracle_summary: oracleSummary, mutants, all_passed: allPassed };
}

if (import.meta.main && process.argv.includes('--selftest')) {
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

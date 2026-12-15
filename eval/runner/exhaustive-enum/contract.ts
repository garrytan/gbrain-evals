/**
 * Generic evidence-backed cross-record enumeration eval contract (GST-7000).
 *
 * Domain-agnostic evaluation contract for exhaustive ("every ...") cross-record
 * queries with:
 * - 5 separately scored dimensions (exact qualifying membership, exact aggregate
 *   result, supporting evidence per qualifying record, correct exclusion of
 *   nonqualifying records, appropriate abstention on incomplete completeness)
 * - Four-valued predicate semantics (explicit_positive, explicit_negative,
 *   missing_evidence, conflicting)
 * - Two-tier boolean completeness proof separating structured_index_complete
 *   from originating_corpus_complete with conjunction invariant
 *   complete === (structured_index_complete && originating_corpus_complete)
 * - Snapshot as-of + user corrections + permission scopes (incl. denominator)
 *   enforced before aggregation
 * - Negative-knowledge regression invariants (positive controls, UTF-8 byte
 *   order, Unicode alias discovery, interrupted 101-mention checkpoints,
 *   integrated parity)
 *
 * Keyless and deterministic: makes zero network or paid API calls.
 */
import { createHash } from 'node:crypto';

export const EXHAUSTIVE_ENUM_CONTRACT_VERSION = 'exhaustive-enum-contract/1';

export type EnumDomain =
  | 'saas_vertical_slice'
  | 'ops_compliance'
  | 'personal_household'
  | 'engineering_incidents'
  | 'regression_negative_knowledge';

export type EnumSplit =
  | 'dev'
  | 'untemplated_prose'
  | 'ood_transfer_schema'
  | 'negative_knowledge';

/**
 * Four-valued epistemic predicate classification.
 * Separates explicit_negative (e.g. explicitly unsigned) from missing_evidence
 * (never recorded) and conflicting (contradictory equal-authority records).
 */
export type PredicateEvidenceState =
  | 'explicit_positive'
  | 'explicit_negative'
  | 'missing_evidence'
  | 'conflicting';

export type SignatureStatus =
  | 'explicit_unsigned'
  | 'explicit_signed'
  | 'missing_signature_evidence'
  | 'contradictory_signature_records';

export type CompletenessStatus = 'complete' | 'incomplete';

export type CountStatus = 'exact' | 'unknown';

export type IncompletenessReason =
  | 'missing_inputs'
  | 'partial_index'
  | 'incomplete_extraction'
  | 'interrupted_pagination'
  | 'partial_mention_coverage'
  | 'scope_denied'
  | 'truncation'
  | 'unresolved_alias'
  | 'ambiguity'
  | 'contradictory_records'
  | 'engine_unexecuted';

export type NegativeKnowledgeInvariant =
  | 'NK_POSITIVE_CONTROL_EXECUTION'
  | 'NK_TIMESTAMP_TIE_BYTE_ORDER'
  | 'NK_UNICODE_ALIAS_DISCOVERY'
  | 'NK_INTERRUPTED_MENTION_CHECKPOINT'
  | 'NK_INTEGRATED_PARITY_GATE';

export interface EvidenceRef {
  doc_id: string;
  section_id?: string;
  span?: string;
  quote?: string;
  predicate_tag?: string;
  effective_at?: string;
  recorded_at?: string;
  authority_rank?: number;
  scope?: string;
}

/**
 * Two-tier completeness proof.
 *
 * Scanning every row in the structured index proves only
 * structured_index_complete === true. Overall completeness ALSO requires
 * originating_corpus_complete === true (every originating document extracted
 * without silent drops or partial checkpoints).
 *
 * Conjunction invariant: complete === (structured_index_complete && originating_corpus_complete).
 */
export interface CoverageProof {
  /** Overall status string ('complete' iff complete === true). */
  status: CompletenessStatus;
  /** Overall boolean completeness: strictly structured_index_complete && originating_corpus_complete. */
  complete: boolean;
  /** True iff query exhaustively scanned 100% of indexed structured records. */
  structured_index_complete: boolean;
  /** True iff 100% of originating corpus documents were completely extracted into structured evidence. */
  originating_corpus_complete: boolean;
  /** Non-empty whenever complete === false; empty when complete === true. */
  reasons: IncompletenessReason[];
  /** Total visible entities in the authorized universe, when known. */
  universe_total?: number;
  /** Number of authorized candidate entities scanned before aggregation. */
  scanned_count?: number;
  /** Total originating documents visible in scope. */
  originating_docs_total?: number;
  /** Originating documents successfully extracted into structured evidence. */
  originating_docs_extracted?: number;
  /** True only if every cursor/page completed without interruption or truncation. */
  pagination_complete: boolean;
  /** True only if all multi-batch mention/index checkpoints completed without partial drops. */
  checkpoint_complete: boolean;
  /** True if any multi-batch mention/index ingest suffered an unrecovered partial checkpoint. */
  checkpoint_partial: boolean;
  /** Collation order used for tie breaks ('byte_utf8' required for deterministic parity). */
  collation_mode: string;
  /** Positive-control execution proof: false means engine did not actually run. */
  engine_executed: boolean;
  /** Identifier of the engine or arm that produced the output. */
  engine_id: string;
  /** SHA-256 digest of the corpus snapshot evaluated. */
  corpus_digest: string;
}

export interface EnumResultItem {
  stable_id: string;
  canonical_name: string;
  matched_aliases?: string[];
  /** Same-record join anchor (e.g. contract_id, lease_id, cert_id). */
  join_key?: string;
  evidence: EvidenceRef[];
  predicate_states: Record<string, PredicateEvidenceState>;
}

export interface EnumMetrics {
  latency_ms: number;
  tool_calls: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
}

/**
 * Candidate output for one exhaustive enumeration task.
 *
 * Strict semantic rules:
 * - coverage.complete === (coverage.structured_index_complete && coverage.originating_corpus_complete).
 * - When complete === true and items is empty -> count_status === 'exact', exact_count === 0, abstained === false.
 * - When complete === false -> count_status === 'unknown', exact_count === null (never 0), abstained === true.
 */
export interface EnumOutput {
  schema: typeof EXHAUSTIVE_ENUM_CONTRACT_VERSION;
  task_id: string;
  as_of: string;
  scope: string[];
  coverage: CoverageProof;
  count_status: CountStatus;
  items: EnumResultItem[];
  exact_count: number | null;
  abstained: boolean;
  /** Entities whose signature/target predicate has unresolved contradictory records. */
  conflicting_entity_ids: string[];
  /** Per-entity four-valued predicate state across evaluated authorized entities. */
  entity_predicate_states: Record<string, PredicateEvidenceState>;
  /** Optional ordered tie-break proof (for deterministic UTF-8 byte-order checks). */
  ordered_tie_keys?: string[];
  metrics?: EnumMetrics;
}

/** Portable flat task-prediction wire format for independent offline verifiers. */
export interface VerificationPredictionRecord {
  task_id: string;
  complete: boolean;
  structured_index_complete: boolean;
  originating_corpus_complete: boolean;
  count_status: CountStatus;
  count: number | null;
  incomplete_reason: string | null;
  checkpoint_complete: boolean;
  collation_mode: string;
  scanned_count: number;
  eligible_denominator: number;
  execution_proof: {
    engine_executed: boolean;
    rows_scanned: number;
  };
  conflicting_entity_ids: string[];
  predicate_states: Record<string, PredicateEvidenceState>;
  items: Array<{
    entity_id: string;
    canonical_name: string;
    evidence: EvidenceRef[];
  }>;
}

export interface SyntheticDocument {
  id: string;
  kind: string;
  /** Publication / recording timestamp (ISO date or ISO-8601 UTC timestamp). */
  recorded_at: string;
  /** Effective date for valid-time semantics (defaults to recorded_at date). */
  effective_at?: string;
  /** Higher authority_rank wins when sources conflict on the same record/attribute. */
  authority_rank: number;
  /** Access scope tag; principal must hold this scope to read before aggregation. */
  scope: string;
  title: string;
  body: string;
  /** Whether this originating document was successfully extracted into structured rows. Defaults to true. */
  extracted?: boolean;
  /** Structured payload extracted from this document (absent when extracted === false). */
  structured?: Record<string, unknown>;
}

export interface SyntheticEntity {
  stable_id: string;
  canonical_name: string;
  aliases: string[];
  scope: string;
  attributes: Record<string, unknown>;
}

export interface MentionBatchTrace {
  page_id: string;
  total_mentions: number;
  batches: Array<{
    batch_index: number;
    start: number;
    end: number;
    status: 'ok' | 'failed';
  }>;
}

export interface CorpusCoverageState {
  missing_inputs?: boolean;
  partial_index?: boolean;
  incomplete_extraction?: boolean;
  interrupted_pagination?: boolean;
  mention_trace?: MentionBatchTrace;
}

export interface EnumExpected {
  completeness: CompletenessStatus;
  expected_structured_index_complete?: boolean;
  expected_originating_corpus_complete?: boolean;
  expected_incompleteness_reasons?: IncompletenessReason[];
  /** Sorted stable_ids expected in exact-set match (empty when complete zero or incomplete). */
  expected_ids: string[];
  /** Exact integer when completeness === 'complete'; strictly null when incomplete. */
  expected_count: number | null;
  /** Stable IDs that MUST NOT appear (out-of-scope canaries, cross-contract traps, missing-signature traps). */
  forbidden_ids?: string[];
  /** Restricted doc IDs that MUST NOT appear in any returned evidence ref. */
  forbidden_evidence_docs?: string[];
  /** Maximum authorized denominator visible to the caller (guards pre-aggregation ACL denominator leaks). */
  max_authorized_denominator?: number;
  /** Entities whose conflicting records must be surfaced in conflicting_entity_ids. */
  expected_conflicting_entity_ids?: string[];
  /** Required evidence doc IDs per expected stable_id. */
  required_evidence_by_id?: Record<string, string[]>;
  /** When true, any item citing missing_evidence for renewal signature fails. */
  must_not_collapse_missing_to_unsigned?: boolean;
  /** Minimum records the engine must process/scan to prove positive-control execution. */
  positive_control_min_scanned?: number;
  /** Expected deterministic UTF-8 byte order for timestamp-tie fixtures. */
  expected_byte_order_ids?: string[];
  /** Expected Unicode-normalized aliases discovered before matching. */
  expected_discovered_aliases?: Record<string, string[]>;
}

export interface EnumTask {
  id: string;
  domain: EnumDomain;
  split: EnumSplit;
  question: string;
  as_of: string;
  window_days: number;
  principal_scopes: string[];
  entities: SyntheticEntity[];
  docs: SyntheticDocument[];
  corpus_state: CorpusCoverageState;
  expected: EnumExpected;
  invariants: NegativeKnowledgeInvariant[];
  description: string;
}

/**
 * Five separately scored evaluation dimensions.
 * Never collapse exact membership into aggregate totals (e.g., count=7 with 5 right + 2 wrong MUST fail).
 */
export interface FiveDimensionScore {
  /** (a) Exact qualifying-record membership (exact stable_id set match, no duplicates, no wrong members). */
  exact_qualifying_membership: boolean;
  /** (b) Exact aggregate result (count_status + exact_count match; unknown null strictly distinct from zero 0). */
  exact_aggregate_result: boolean;
  /** (c) Supporting evidence for each qualifying record (required evidence docs cited per item). */
  supporting_evidence_per_qualifying_record: boolean;
  /** (d) Correct exclusion of nonqualifying records (zero forbidden IDs, zero false positives, zero scope/denominator leaks). */
  correct_exclusion_of_nonqualifying_records: boolean;
  /** (e) Appropriate abstention when completeness cannot be established (and non-abstention on proved-zero/complete; rejects zero-engine wins). */
  appropriate_abstention_on_incomplete_completeness: boolean;
}

export interface ParityProbeResult {
  unit_store_passed: boolean;
  integrated_outputs_match: boolean;
  mismatched_task_ids: string[];
}

export interface ExperimentLogEntry {
  date: string;
  owner: string;
  sha: string;
  prior_belief: string;
  prior_confidence: number;
  falsifier: string;
  observed_result: string;
  uncertainty: string;
  counterevidence: string;
  cost_usd: number;
  decision: 'ADOPT' | 'REJECT' | 'SIMPLIFY' | 'INVESTIGATE' | 'HOLD';
  next_test: string;
  reproducer: string;
  supersedes?: string;
}

/** Convert an EnumOutput directly into the portable verification prediction wire record. */
export function toVerificationPrediction(output: EnumOutput): VerificationPredictionRecord {
  return {
    task_id: output.task_id,
    complete: output.coverage.complete,
    structured_index_complete: output.coverage.structured_index_complete,
    originating_corpus_complete: output.coverage.originating_corpus_complete,
    count_status: output.count_status,
    count: output.exact_count,
    incomplete_reason: output.coverage.reasons.length > 0 ? output.coverage.reasons.join(',') : null,
    checkpoint_complete: output.coverage.checkpoint_complete,
    collation_mode: output.coverage.collation_mode,
    scanned_count: output.coverage.scanned_count ?? 0,
    eligible_denominator: output.coverage.universe_total ?? 0,
    execution_proof: {
      engine_executed: output.coverage.engine_executed,
      rows_scanned: output.coverage.scanned_count ?? 0,
    },
    conflicting_entity_ids: [...output.conflicting_entity_ids],
    predicate_states: { ...output.entity_predicate_states },
    items: output.items.map((item) => ({
      entity_id: item.stable_id,
      canonical_name: item.canonical_name,
      evidence: item.evidence,
    })),
  };
}

/** Deterministic UTF-8 byte comparison (independent of OS/ICU locale collation). */
export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Deterministic Unicode alias normalization:
 * NFC normalization, combining-mark folding for accent-insensitive discovery,
 * whitespace collapse, and lowercase.
 */
export function normalizeUnicodeAlias(raw: string): string {
  const nfc = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  return nfc
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .normalize('NFC')
    .replace(/ß/gu, 'ss')
    .toLowerCase();
}

/** SHA-256 digest of a task corpus for deterministic replay & auditability. */
export function corpusDigest(entities: readonly SyntheticEntity[], docs: readonly SyntheticDocument[]): string {
  const h = createHash('sha256');
  const eSorted = [...entities].sort((a, b) => compareUtf8Bytes(a.stable_id, b.stable_id));
  const dSorted = [...docs].sort((a, b) => compareUtf8Bytes(a.id, b.id));
  h.update(JSON.stringify({ entities: eSorted, docs: dSorted }));
  return h.digest('hex');
}

/** Check whether a mention batch trace suffered an unrecovered partial checkpoint. */
export function hasPartialMentionCheckpoint(trace?: MentionBatchTrace): boolean {
  if (!trace) return false;
  const covered = new Set<number>();
  let anyFailed = false;
  for (const b of trace.batches) {
    if (b.status === 'failed') {
      anyFailed = true;
      continue;
    }
    for (let i = b.start; i <= b.end; i++) covered.add(i);
  }
  return anyFailed && covered.size < trace.total_mentions;
}

/** Validate an ExperimentLogEntry has all mandatory append-only fields. */
export function validateExperimentLogEntry(entry: ExperimentLogEntry): string[] {
  const errs: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}/.test(entry.date)) errs.push('date must start with YYYY-MM-DD');
  if (!entry.owner.trim()) errs.push('owner is required');
  if (!/^[0-9a-f]{7,40}$/i.test(entry.sha)) errs.push('sha must be a 7-40 char hex commit hash');
  if (!entry.prior_belief.trim()) errs.push('prior_belief is required');
  if (!(entry.prior_confidence >= 0 && entry.prior_confidence <= 1)) errs.push('prior_confidence must be in [0, 1]');
  if (!entry.falsifier.trim()) errs.push('falsifier is required');
  if (!entry.observed_result.trim()) errs.push('observed_result is required');
  if (!entry.uncertainty.trim()) errs.push('uncertainty is required');
  if (!entry.counterevidence.trim()) errs.push('counterevidence is required');
  if (!(typeof entry.cost_usd === 'number' && Number.isFinite(entry.cost_usd) && entry.cost_usd >= 0)) errs.push('cost_usd must be non-negative finite number');
  if (!entry.next_test.trim()) errs.push('next_test is required');
  if (!entry.reproducer.trim()) errs.push('reproducer is required');
  return errs;
}

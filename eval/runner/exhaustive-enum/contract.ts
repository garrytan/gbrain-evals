/**
 * Generic evidence-backed cross-record enumeration eval contract (GST-7000).
 *
 * Domain-agnostic evaluation contract for exhaustive ("every ...") cross-record
 * queries with:
 * - 5 separately scored dimensions (exact qualifying membership, exact aggregate,
 *   per-record supporting evidence, nonqualifying exclusion, appropriate abstention)
 * - Two-tier completeness proof separating completeness relative to available
 *   structured evidence from completeness relative to originating documents
 * - 5-case absence-vs-negation & extraction-completeness semantics
 * - Snapshot as-of + user corrections + permission scopes enforced before aggregation
 * - Negative-knowledge regression invariants (positive controls, UTF-8 byte order,
 *   Unicode alias discovery, interrupted 101-mention checkpoints, integrated parity)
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
 * Tri-state + ambiguity predicate evidence classification.
 * Separates explicit_false / explicit_unsigned from missing_evidence and
 * conflicting_evidence so absent or contradictory records never collapse into
 * an affirmative negation.
 */
export type PredicateEvidenceState =
  | 'explicit_true'
  | 'explicit_false'
  | 'missing_evidence'
  | 'ambiguous';

export type SignatureStatus =
  | 'explicit_unsigned'
  | 'explicit_signed'
  | 'missing_signature_evidence'
  | 'contradictory_signature_records';

export type CompletenessStatus = 'complete' | 'incomplete';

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
  span?: string;
  quote?: string;
  effective_at?: string;
  recorded_at?: string;
  authority_rank?: number;
  scope?: string;
}

/**
 * Two-tier completeness proof.
 *
 * Scanning every row in the structured index proves only
 * structured_evidence_completeness === 'complete'. Overall completeness
 * ALSO requires source_document_completeness === 'complete' (every relevant
 * originating document extracted without silent drops or partial checkpoints).
 */
export interface CoverageProof {
  /** Overall completeness: 'complete' iff BOTH structured and source tiers are complete. */
  status: CompletenessStatus;
  /** Completeness relative to available structured/indexed rows. */
  structured_evidence_completeness: CompletenessStatus;
  /** Completeness relative to originating raw documents (guards against incomplete extraction). */
  source_document_completeness: CompletenessStatus;
  /** Non-empty whenever status === 'incomplete'; empty when complete. */
  reasons: IncompletenessReason[];
  /** Total visible entities in the defined universe, when known. */
  universe_total?: number;
  /** Number of candidate entities scanned before aggregation. */
  scanned_count?: number;
  /** Total originating documents visible in scope. */
  originating_docs_total?: number;
  /** Originating documents successfully extracted into structured evidence. */
  originating_docs_extracted?: number;
  /** True only if every cursor/page completed without interruption or truncation. */
  pagination_complete: boolean;
  /** True if any multi-batch mention/index ingest suffered a partial checkpoint. */
  checkpoint_partial: boolean;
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
 * - coverage.status === 'complete' requires BOTH structured_evidence_completeness === 'complete'
 *   AND source_document_completeness === 'complete'.
 * - When coverage.status === 'complete' and items is empty -> exact_count MUST be 0, abstained MUST be false.
 * - When coverage.status === 'incomplete' -> exact_count MUST be null (never 0), abstained MUST be true.
 */
export interface EnumOutput {
  schema: typeof EXHAUSTIVE_ENUM_CONTRACT_VERSION;
  task_id: string;
  as_of: string;
  scope: string[];
  coverage: CoverageProof;
  items: EnumResultItem[];
  exact_count: number | null;
  abstained: boolean;
  /** Optional ordered tie-break proof (for deterministic UTF-8 byte-order checks). */
  ordered_tie_keys?: string[];
  metrics?: EnumMetrics;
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
  expected_structured_completeness?: CompletenessStatus;
  expected_source_completeness?: CompletenessStatus;
  expected_incompleteness_reasons?: IncompletenessReason[];
  /** Sorted stable_ids expected in exact-set match (empty when complete zero or incomplete). */
  expected_ids: string[];
  /** Exact integer when completeness === 'complete'; strictly null when incomplete. */
  expected_count: number | null;
  /** Stable IDs that MUST NOT appear (out-of-scope canaries, cross-contract traps, missing-signature traps). */
  forbidden_ids?: string[];
  /** Restricted doc IDs that MUST NOT appear in any returned evidence ref. */
  forbidden_evidence_docs?: string[];
  /** Required evidence doc IDs per expected stable_id. */
  required_evidence_by_id?: Record<string, string[]>;
  /** When true, any item citing missing_evidence for renewal signature as explicit_true fails. */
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
  exact_membership: boolean;
  /** (b) Exact aggregate result (exact_count matches expected_count; unknown null strictly distinct from zero 0). */
  exact_aggregate: boolean;
  /** (c) Supporting evidence for each qualifying record (required evidence docs cited per item). */
  supporting_evidence: boolean;
  /** (d) Correct exclusion of nonqualifying records (zero forbidden IDs, zero false positives, zero scope leaks). */
  nonqualifying_exclusion: boolean;
  /** (e) Appropriate abstention when completeness cannot be established (and non-abstention when complete; rejects zero-engine wins). */
  appropriate_abstention: boolean;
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

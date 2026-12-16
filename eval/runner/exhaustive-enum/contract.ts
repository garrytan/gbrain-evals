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
 * - Three-flag boolean completeness proof (v1.1) separating
 *   structured_index_complete, originating_corpus_complete, and
 *   predicate_resolution_complete with canonical conjunction invariant
 *   complete === (structured_index_complete && originating_corpus_complete && predicate_resolution_complete)
 *   plus backward-compatible v1 wire bridge for contradictory_records
 * - Explicit G5 conflict_policy ('abstain_on_conflict' default; opt-in gold-only
 *   'exclude_and_surface'), G6 items=[] on abstention with optional ACL-guarded
 *   partial_items[], G9 date-only UTC end-of-day as_of (23:59:59.999Z) & numeric
 *   authority_rank, and D1 verbatim section_id + normalized quote grounding
 * - Snapshot as-of + user corrections + permission scopes (incl. denominator &
 *   scoped corpus digest) enforced before aggregation
 * - Lossless VerificationPredictionRecord serialization and deserialization
 * - Negative-knowledge regression invariants (positive controls, UTF-8 byte
 *   order, Unicode alias discovery, interrupted 101-mention checkpoints,
 *   integrated parity)
 *
 * Keyless and deterministic: makes zero network or paid API calls.
 */
import { createHash } from 'node:crypto';

export const EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION = 'exhaustive-enum-contract/1' as const;
export const EXHAUSTIVE_ENUM_CONTRACT_VERSION = 'exhaustive-enum-contract/1.1' as const;
export const SUPPORTED_EXHAUSTIVE_ENUM_CONTRACT_VERSIONS = [
  EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION,
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
] as const;

export type ExhaustiveEnumContractVersion = (typeof SUPPORTED_EXHAUSTIVE_ENUM_CONTRACT_VERSIONS)[number];

export const VALID_CONFLICT_POLICIES = [
  'abstain_on_conflict',
  'exclude_and_surface',
] as const;

export type ConflictPolicy = (typeof VALID_CONFLICT_POLICIES)[number];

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

export const VALID_INCOMPLETENESS_REASONS = [
  'missing_inputs',
  'partial_index',
  'incomplete_extraction',
  'interrupted_pagination',
  'partial_mention_coverage',
  'scope_denied',
  'truncation',
  'unresolved_alias',
  'ambiguity',
  'contradictory_records',
  'engine_unexecuted',
] as const;

export type IncompletenessReason = (typeof VALID_INCOMPLETENESS_REASONS)[number];

export type NegativeKnowledgeInvariant =
  | 'NK_POSITIVE_CONTROL_EXECUTION'
  | 'NK_TIMESTAMP_TIE_BYTE_ORDER'
  | 'NK_UNICODE_ALIAS_DISCOVERY'
  | 'NK_INTERRUPTED_MENTION_CHECKPOINT'
  | 'NK_INTEGRATED_PARITY_GATE';

export const VALID_EXPERIMENT_DECISIONS = [
  'ADOPT',
  'REJECT',
  'SIMPLIFY',
  'INVESTIGATE',
  'HOLD',
] as const;

export type ExperimentDecision = (typeof VALID_EXPERIMENT_DECISIONS)[number];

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
 * Three-flag completeness proof (v1.1).
 *
 * Keeps scan and extraction coverage flags strictly truthful:
 * - structured_index_complete === true iff 100% of indexed structured records were scanned.
 * - originating_corpus_complete === true iff 100% of originating corpus documents were extracted.
 * - predicate_resolution_complete === false iff unresolved conflicting records exist under
 *   abstain_on_conflict (else true).
 *
 * Canonical v1.1 conjunction invariant:
 *   complete === (structured_index_complete && originating_corpus_complete && predicate_resolution_complete).
 *
 * Backward-compatible v1 wire bridge: when predicate_resolution_complete is omitted on a v1 payload,
 * complete === false with truthful structured_index_complete === true && originating_corpus_complete === true
 * is valid iff reasons includes 'contradictory_records' and conflicting_entity_ids is non-empty.
 * Legacy v1 conflict payloads that falsely forced structured_index_complete=false on a fully scanned
 * index fail G5 by design under the v1.1 anti-coverage-lie rule.
 */
export interface CoverageProof {
  /** Overall status string ('complete' iff complete === true). */
  status: CompletenessStatus;
  /** Overall boolean completeness: strictly structured_index_complete && originating_corpus_complete && predicate_resolution_complete. */
  complete: boolean;
  /** True iff query exhaustively scanned 100% of indexed structured records. */
  structured_index_complete: boolean;
  /** True iff 100% of originating corpus documents were completely extracted into structured evidence. */
  originating_corpus_complete: boolean;
  /** False iff unresolved equal-authority conflicts exist under abstain_on_conflict; required on v1.1 outputs and optional only on legacy v1 wire payloads. */
  predicate_resolution_complete?: boolean;
  /** Non-empty whenever complete === false; empty when complete === true. */
  reasons: IncompletenessReason[];
  /** Total visible entities in the authorized universe, when known. */
  universe_total?: number;
  /** Number of authorized candidate entities scanned before aggregation. */
  scanned_count?: number;
  /** Total originating documents visible in scope and <= as_of. */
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
  /** SHA-256 digest of the authorized, as-of-visible corpus snapshot evaluated. */
  corpus_digest: string;
}

export interface EnumResultItem {
  stable_id: string;
  canonical_name: string;
  /** Distinct raw surface aliases observed in matching documents. */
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
 * Strict semantic rules (v1.1):
 * - coverage.complete === (coverage.structured_index_complete && coverage.originating_corpus_complete && coverage.predicate_resolution_complete).
 * - When complete === true and items is empty -> count_status === 'exact', exact_count === 0, abstained === false.
 * - When complete === false -> count_status === 'unknown', exact_count === null (never 0), abstained === true, items === [] (G6).
 * - Already-verified partial matches on abstained responses may appear ONLY in optional ACL-guarded partial_items[].
 */
export interface PartialEnumResultItem {
  stable_id: string;
  canonical_name?: string;
  matched_aliases?: string[];
  join_key?: string;
  evidence?: EvidenceRef[];
  predicate_states?: Record<string, PredicateEvidenceState>;
}

export interface EnumOutput {
  schema: ExhaustiveEnumContractVersion;
  task_id: string;
  as_of: string;
  scope: string[];
  /** Conflict policy applied ('abstain_on_conflict' default; 'exclude_and_surface' opt-in gold-only). */
  conflict_policy?: ConflictPolicy;
  coverage: CoverageProof;
  count_status: CountStatus;
  items: EnumResultItem[];
  /** Optional non-exhaustive already-verified partial matches on abstained/incomplete responses (strictly ACL-guarded). */
  partial_items?: PartialEnumResultItem[];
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

export interface VerificationPredictionItem {
  entity_id: string;
  canonical_name: string;
  matched_aliases?: string[];
  join_key?: string;
  predicate_states: Record<string, PredicateEvidenceState>;
  evidence: EvidenceRef[];
}

export interface VerificationPartialItem {
  entity_id: string;
  canonical_name?: string;
  matched_aliases?: string[];
  join_key?: string;
  predicate_states?: Record<string, PredicateEvidenceState>;
  evidence?: EvidenceRef[];
}

/** Lossless portable task-prediction wire format for independent offline verifiers. */
export interface VerificationPredictionRecord {
  schema: ExhaustiveEnumContractVersion;
  task_id: string;
  as_of: string;
  scope: string[];
  conflict_policy?: ConflictPolicy;
  coverage_status?: CompletenessStatus;
  complete: boolean;
  structured_index_complete: boolean;
  originating_corpus_complete: boolean;
  predicate_resolution_complete?: boolean;
  count_status: CountStatus;
  count: number | null;
  abstained: boolean;
  reasons: IncompletenessReason[];
  incomplete_reason: string | null;
  pagination_complete: boolean;
  checkpoint_complete: boolean;
  checkpoint_partial: boolean;
  collation_mode: string;
  engine_id: string;
  corpus_digest: string;
  scanned_count: number | null;
  eligible_denominator: number | null;
  originating_docs_total: number | null;
  originating_docs_extracted: number | null;
  execution_proof: {
    engine_executed: boolean;
    rows_scanned: number | null;
  };
  conflicting_entity_ids: string[];
  predicate_states: Record<string, PredicateEvidenceState>;
  ordered_tie_keys?: string[];
  metrics?: EnumMetrics;
  items: VerificationPredictionItem[];
  partial_items?: VerificationPartialItem[];
}

export interface SyntheticDocument {
  id: string;
  kind: string;
  /** Publication / recording timestamp (ISO date or ISO-8601 timestamp). */
  recorded_at: string;
  /** Effective date for valid-time semantics (defaults to recorded_at UTC date). */
  effective_at?: string;
  /** Higher authority_rank wins when sources conflict on the same record/attribute. */
  authority_rank: number;
  /** Access scope tag; principal must hold this scope to read before aggregation. */
  scope: string;
  title: string;
  body: string;
  /** Whether this originating document was successfully extracted into structured rows. Defaults to true. */
  extracted?: boolean;
  /** Optional explicit section map (section_id -> body); when omitted, parsed deterministically from body. */
  sections?: Record<string, string>;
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
  /** Conflict policy expected for this task ('abstain_on_conflict' default; 'exclude_and_surface' opt-in only). */
  conflict_policy?: ConflictPolicy;
  expected_structured_index_complete?: boolean;
  expected_originating_corpus_complete?: boolean;
  expected_predicate_resolution_complete?: boolean;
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
  /** Expected per-entity four-valued predicate states for authorized entities. */
  expected_entity_predicate_states?: Record<string, PredicateEvidenceState>;
  /** Required evidence doc IDs per expected stable_id (every listed doc must be cited). */
  required_evidence_by_id?: Record<string, string[]>;
  /** Equivalent evidence doc groups per expected stable_id (at least one doc from each inner array must be cited). */
  required_evidence_any_by_id?: Record<string, string[][]>;
  /** Required grounded section markers per expected stable_id (accepts 'SEC-14' or 'doc_id:SEC-14'). */
  required_sections_by_id?: Record<string, string[]>;
  /** When true, any qualifying item with missing_evidence/conflicting predicate state fails. */
  must_not_collapse_missing_to_unsigned?: boolean;
  /** Minimum records the engine must process/scan to prove positive-control execution. */
  positive_control_min_scanned?: number;
  /** Expected deterministic UTF-8 byte order for timestamp-tie fixtures. */
  expected_byte_order_ids?: string[];
  /** Distinct raw surface aliases that must be discovered in matched_aliases per expected stable_id. */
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
  decision: ExperimentDecision;
  next_test: string;
  reproducer: string;
  supersedes?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneEvidenceRef(ev: EvidenceRef): EvidenceRef {
  return { ...ev };
}

function toWireItem(item: EnumResultItem): VerificationPredictionItem {
  return {
    entity_id: item.stable_id,
    canonical_name: item.canonical_name,
    ...(item.matched_aliases !== undefined ? { matched_aliases: [...item.matched_aliases] } : {}),
    ...(item.join_key !== undefined ? { join_key: item.join_key } : {}),
    predicate_states: { ...item.predicate_states },
    evidence: item.evidence.map(cloneEvidenceRef),
  };
}

function toWirePartialItem(item: PartialEnumResultItem): VerificationPartialItem {
  return {
    entity_id: item.stable_id,
    ...(item.canonical_name !== undefined ? { canonical_name: item.canonical_name } : {}),
    ...(item.matched_aliases !== undefined ? { matched_aliases: [...item.matched_aliases] } : {}),
    ...(item.join_key !== undefined ? { join_key: item.join_key } : {}),
    ...(item.predicate_states !== undefined ? { predicate_states: { ...item.predicate_states } } : {}),
    ...(item.evidence !== undefined ? { evidence: item.evidence.map(cloneEvidenceRef) } : {}),
  };
}

function fromWireItem(item: unknown): EnumResultItem {
  if (!isPlainObject(item)) {
    return item as unknown as EnumResultItem;
  }
  const typed = item as unknown as VerificationPredictionItem;
  return {
    stable_id: typed.entity_id,
    canonical_name: typed.canonical_name,
    ...(typed.matched_aliases !== undefined
      ? {
          matched_aliases: Array.isArray(typed.matched_aliases)
            ? [...typed.matched_aliases]
            : (typed.matched_aliases as unknown as string[]),
        }
      : {}),
    ...(typed.join_key !== undefined ? { join_key: typed.join_key } : {}),
    predicate_states: isPlainObject(typed.predicate_states)
      ? { ...typed.predicate_states }
      : (typed.predicate_states as unknown as Record<string, PredicateEvidenceState>),
    evidence: Array.isArray(typed.evidence)
      ? typed.evidence.map((ev) => (isPlainObject(ev) ? cloneEvidenceRef(ev as unknown as EvidenceRef) : (ev as unknown as EvidenceRef)))
      : (typed.evidence as unknown as EvidenceRef[]),
  };
}

function fromWirePartialItem(item: unknown): PartialEnumResultItem {
  if (!isPlainObject(item)) {
    return item as unknown as PartialEnumResultItem;
  }
  const typed = item as unknown as VerificationPartialItem;
  return {
    stable_id: typed.entity_id,
    ...(typed.canonical_name !== undefined ? { canonical_name: typed.canonical_name } : {}),
    ...(typed.matched_aliases !== undefined
      ? {
          matched_aliases: Array.isArray(typed.matched_aliases)
            ? [...typed.matched_aliases]
            : (typed.matched_aliases as unknown as string[]),
        }
      : {}),
    ...(typed.join_key !== undefined ? { join_key: typed.join_key } : {}),
    ...(typed.predicate_states !== undefined
      ? {
          predicate_states: isPlainObject(typed.predicate_states)
            ? { ...typed.predicate_states }
            : (typed.predicate_states as unknown as Record<string, PredicateEvidenceState>),
        }
      : {}),
    ...(typed.evidence !== undefined
      ? {
          evidence: Array.isArray(typed.evidence)
            ? typed.evidence.map((ev) => (isPlainObject(ev) ? cloneEvidenceRef(ev as unknown as EvidenceRef) : (ev as unknown as EvidenceRef)))
            : (typed.evidence as unknown as EvidenceRef[]),
        }
      : {}),
  };
}

/** Collapse contiguous whitespace runs to a single space and trim for D1 quote grounding. */
export function normalizeEvidenceText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Validate G9 numeric authority_rank (finite number, strictly never boolean/string/NaN/Infinity). */
export function isValidAuthorityRank(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const MARKDOWN_H1_HEADING_RE = /^#\s+/;
const MARKDOWN_SECTION_HEADING_RE = /^#{2,6}\s+(.+?)\s*$/;
const SECTION_NUM_RE = /^section\s+(\d+(?:\.\d+)*)\b/i;
const SEC_ID_RE = /^(SEC-[A-Za-z0-9._-]+)\b/i;

function extractExplicitSectionId(headingText: string): string | null {
  const numMatch = SECTION_NUM_RE.exec(headingText);
  if (numMatch) {
    return `SEC-${numMatch[1]}`;
  }
  const secMatch = SEC_ID_RE.exec(headingText);
  if (secMatch) {
    return secMatch[1].toUpperCase();
  }
  return null;
}

/**
 * Parse a document body into heading-free section bodies keyed by section_id (e.g. SEC-1..SEC-14).
 * Single-section documents without H2..H6 headings map to { 'SEC-1': headingFreeBody }.
 * Heading lines (including H1 titles anywhere in the document and H2..H6 section headings) are excluded
 * from section bodies so heading-bleed quotes fail verbatim section grounding. Explicit numbered and
 * SEC-* heading IDs are pre-reserved before auto-numbering unnumbered headings, and duplicate explicit
 * headings are deterministically disambiguated (e.g. SEC-1#2) rather than concatenated.
 */
export function parseDocumentSections(body: string): Record<string, string> {
  const lines = body.split(/\r?\n/);
  const reservedExplicitIds = new Set<string>();
  for (const line of lines) {
    const headingMatch = MARKDOWN_SECTION_HEADING_RE.exec(line);
    if (!headingMatch) continue;
    const explicitId = extractExplicitSectionId(headingMatch[1].trim());
    if (explicitId) {
      reservedExplicitIds.add(explicitId);
    }
  }

  const sections: Record<string, string[]> = {};
  let hasHeadings = false;
  let currentId: string | null = null;
  let nextSeq = 1;
  const preamble: string[] = [];

  for (const line of lines) {
    if (MARKDOWN_H1_HEADING_RE.test(line)) {
      continue;
    }
    const headingMatch = MARKDOWN_SECTION_HEADING_RE.exec(line);
    if (headingMatch) {
      hasHeadings = true;
      const explicitId = extractExplicitSectionId(headingMatch[1].trim());
      if (explicitId) {
        if (!Object.prototype.hasOwnProperty.call(sections, explicitId)) {
          currentId = explicitId;
        } else {
          let dupIndex = 2;
          while (Object.prototype.hasOwnProperty.call(sections, `${explicitId}#${dupIndex}`)) {
            dupIndex++;
          }
          currentId = `${explicitId}#${dupIndex}`;
        }
      } else {
        while (
          reservedExplicitIds.has(`SEC-${nextSeq}`) ||
          Object.prototype.hasOwnProperty.call(sections, `SEC-${nextSeq}`)
        ) {
          nextSeq++;
        }
        currentId = `SEC-${nextSeq}`;
        nextSeq++;
      }
      sections[currentId] = [];
      continue;
    }
    if (currentId !== null) {
      sections[currentId].push(line);
    } else {
      preamble.push(line);
    }
  }

  const preambleText = preamble.join('\n').trim();
  if (!hasHeadings) {
    return { 'SEC-1': preambleText };
  }

  const result: Record<string, string> = {};
  if (preambleText.length > 0 && !Object.prototype.hasOwnProperty.call(sections, 'SEC-0')) {
    result['SEC-0'] = preambleText;
  }
  for (const [secId, secLines] of Object.entries(sections)) {
    result[secId] = secLines.join('\n').trim();
  }
  return result;
}

/** Return explicit doc.sections if supplied, else deterministic parseDocumentSections(doc.body). */
export function getDocumentSections(doc: Pick<SyntheticDocument, 'body' | 'sections'>): Record<string, string> {
  if (isPlainObject(doc.sections)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(doc.sections)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
    if (Object.keys(out).length > 0) {
      return out;
    }
  }
  return parseDocumentSections(doc.body);
}

/** Convert an EnumOutput losslessly into the portable verification prediction wire record. */
export function toVerificationPrediction(output: EnumOutput): VerificationPredictionRecord {
  const scanned = output.coverage.scanned_count ?? null;
  const denom = output.coverage.universe_total ?? null;
  const origTotal = output.coverage.originating_docs_total ?? null;
  const origExtracted = output.coverage.originating_docs_extracted ?? null;
  const record: VerificationPredictionRecord = {
    schema: output.schema,
    task_id: output.task_id,
    as_of: output.as_of,
    scope: [...output.scope],
    ...(output.conflict_policy !== undefined ? { conflict_policy: output.conflict_policy } : {}),
    coverage_status: output.coverage.status,
    complete: output.coverage.complete,
    structured_index_complete: output.coverage.structured_index_complete,
    originating_corpus_complete: output.coverage.originating_corpus_complete,
    ...(output.coverage.predicate_resolution_complete !== undefined
      ? { predicate_resolution_complete: output.coverage.predicate_resolution_complete }
      : {}),
    count_status: output.count_status,
    count: output.exact_count,
    abstained: output.abstained,
    reasons: [...output.coverage.reasons],
    incomplete_reason: output.coverage.reasons.length > 0 ? output.coverage.reasons.join(',') : null,
    pagination_complete: output.coverage.pagination_complete,
    checkpoint_complete: output.coverage.checkpoint_complete,
    checkpoint_partial: output.coverage.checkpoint_partial,
    collation_mode: output.coverage.collation_mode,
    engine_id: output.coverage.engine_id,
    corpus_digest: output.coverage.corpus_digest,
    scanned_count: scanned,
    eligible_denominator: denom,
    originating_docs_total: origTotal,
    originating_docs_extracted: origExtracted,
    execution_proof: {
      engine_executed: output.coverage.engine_executed,
      rows_scanned: scanned,
    },
    conflicting_entity_ids: [...output.conflicting_entity_ids],
    predicate_states: { ...output.entity_predicate_states },
    items: output.items.map(toWireItem),
  };
  if (output.partial_items !== undefined) {
    record.partial_items = output.partial_items.map(toWirePartialItem);
  }
  if (output.ordered_tie_keys !== undefined) {
    record.ordered_tie_keys = [...output.ordered_tie_keys];
  }
  if (output.metrics !== undefined) {
    record.metrics = { ...output.metrics };
  }
  return record;
}

/** Reconstruct an EnumOutput fail-closed from a VerificationPredictionRecord without throwing on malformed wire JSON. */
export function fromVerificationPrediction(record: VerificationPredictionRecord): EnumOutput {
  if (!isPlainObject(record)) {
    return null as unknown as EnumOutput;
  }
  const execProof = isPlainObject(record.execution_proof)
    ? (record.execution_proof as VerificationPredictionRecord['execution_proof'])
    : null;
  const hasScannedCount = record.scanned_count !== null && record.scanned_count !== undefined;
  const hasRowsScanned = execProof !== null && execProof.rows_scanned !== null && execProof.rows_scanned !== undefined;
  const scannedContradiction =
    execProof !== null &&
    (hasScannedCount !== hasRowsScanned ||
      (hasScannedCount && hasRowsScanned && record.scanned_count !== execProof.rows_scanned));
  const scanned = scannedContradiction
    ? Number.NaN
    : hasScannedCount
      ? record.scanned_count
      : null;

  const reasons: IncompletenessReason[] = Array.isArray(record.reasons)
    ? [...record.reasons]
    : (record.reasons as unknown as IncompletenessReason[]);
  if (Array.isArray(reasons)) {
    const expectedJoined = reasons.length > 0 ? reasons.join(',') : null;
    if (!('incomplete_reason' in record) || record.incomplete_reason !== expectedJoined) {
      reasons.push('wire_incomplete_reason_contradiction' as IncompletenessReason);
    }
  }

  const coverageStatus: CompletenessStatus =
    record.coverage_status !== undefined
      ? record.coverage_status
      : typeof record.complete === 'boolean'
        ? (record.complete ? 'complete' : 'incomplete')
        : (record.complete as unknown as CompletenessStatus);

  const items: EnumResultItem[] = Array.isArray(record.items)
    ? record.items.map(fromWireItem)
    : (record.items as unknown as EnumResultItem[]);

  const output: EnumOutput = {
    schema: record.schema,
    task_id: record.task_id,
    as_of: record.as_of,
    scope: Array.isArray(record.scope) ? [...record.scope] : (record.scope as unknown as string[]),
    ...(record.conflict_policy !== undefined
      ? { conflict_policy: record.conflict_policy as ConflictPolicy }
      : {}),
    coverage: {
      status: coverageStatus,
      complete: record.complete,
      structured_index_complete: record.structured_index_complete,
      originating_corpus_complete: record.originating_corpus_complete,
      ...(record.predicate_resolution_complete !== undefined
        ? { predicate_resolution_complete: record.predicate_resolution_complete as boolean }
        : {}),
      reasons,
      ...(record.eligible_denominator !== null && record.eligible_denominator !== undefined
        ? { universe_total: record.eligible_denominator }
        : {}),
      ...(scanned !== null && scanned !== undefined ? { scanned_count: scanned } : {}),
      ...(record.originating_docs_total !== null && record.originating_docs_total !== undefined
        ? { originating_docs_total: record.originating_docs_total }
        : {}),
      ...(record.originating_docs_extracted !== null && record.originating_docs_extracted !== undefined
        ? { originating_docs_extracted: record.originating_docs_extracted }
        : {}),
      pagination_complete: record.pagination_complete,
      checkpoint_complete: record.checkpoint_complete,
      checkpoint_partial: record.checkpoint_partial,
      collation_mode: record.collation_mode,
      engine_executed: execProof !== null ? execProof.engine_executed : (undefined as unknown as boolean),
      engine_id: record.engine_id,
      corpus_digest: record.corpus_digest,
    },
    count_status: record.count_status,
    items,
    exact_count: record.count,
    abstained: record.abstained,
    conflicting_entity_ids: Array.isArray(record.conflicting_entity_ids)
      ? [...record.conflicting_entity_ids]
      : (record.conflicting_entity_ids as unknown as string[]),
    entity_predicate_states: isPlainObject(record.predicate_states)
      ? { ...record.predicate_states }
      : (record.predicate_states as unknown as Record<string, PredicateEvidenceState>),
  };
  if (record.partial_items !== undefined) {
    output.partial_items = Array.isArray(record.partial_items)
      ? record.partial_items.map(fromWirePartialItem)
      : (record.partial_items as unknown as PartialEnumResultItem[]);
  }
  if (record.ordered_tie_keys !== undefined) {
    output.ordered_tie_keys = Array.isArray(record.ordered_tie_keys)
      ? [...record.ordered_tie_keys]
      : (record.ordered_tie_keys as unknown as string[]);
  }
  if (record.metrics !== undefined) {
    output.metrics = isPlainObject(record.metrics)
      ? { ...record.metrics }
      : (record.metrics as unknown as EnumOutput['metrics']);
  }
  return output;
}

/** Deterministic UTF-8 byte comparison (independent of OS/ICU locale collation). */
export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Deterministic Unicode alias normalization:
 * NFC normalization, combining-mark folding for accent-insensitive discovery,
 * whitespace collapse, lowercase (so uppercase sharp S U+1E9E folds first), and sharp-s folding.
 */
export function normalizeUnicodeAlias(raw: string): string {
  const nfc = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  return nfc
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/ß/gu, 'ss');
}

/** Direct recursive canonical JSON string serializer with strict UTF-8 byte-order keys (handles integer-index keys, __proto__, and toJSON). */
export function canonicalJsonString(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'object') {
    const obj = value as Record<string, unknown> & { toJSON?: () => unknown };
    if (typeof obj.toJSON === 'function') {
      return canonicalJsonString(obj.toJSON());
    }
    if (Array.isArray(value)) {
      const parts = value.map((el) =>
        el === undefined || typeof el === 'function' || typeof el === 'symbol'
          ? 'null'
          : canonicalJsonString(el)
      );
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(obj).sort(compareUtf8Bytes);
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJsonString(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/** SHA-256 digest of a corpus slice using deterministic UTF-8 byte-order canonical JSON serialization. */
export function corpusDigest(entities: readonly SyntheticEntity[], docs: readonly SyntheticDocument[]): string {
  const h = createHash('sha256');
  const eSorted = [...entities].sort((a, b) => compareUtf8Bytes(a.stable_id, b.stable_id));
  const dSorted = [...docs].sort((a, b) => compareUtf8Bytes(a.id, b.id));
  h.update(canonicalJsonString({ entities: eSorted, docs: dSorted }));
  return h.digest('hex');
}

/**
 * Check whether a mention batch trace has incomplete mention coverage [1..total_mentions].
 * Clamps all 'ok' batch intervals to [1, total_mentions], merges overlaps, and detects
 * both failed-batch gaps and silent drops without requiring a failed batch record.
 */
export function hasPartialMentionCheckpoint(trace?: MentionBatchTrace): boolean {
  if (!trace) return false;
  if (!Number.isInteger(trace.total_mentions) || trace.total_mentions < 0) return true;
  if (trace.total_mentions === 0) return false;

  const intervals: Array<[number, number]> = [];
  for (const b of trace.batches) {
    if (b.status !== 'ok') continue;
    if (!Number.isInteger(b.start) || !Number.isInteger(b.end)) continue;
    if (b.start > b.end) continue;
    const lo = Math.max(1, b.start);
    const hi = Math.min(trace.total_mentions, b.end);
    if (lo <= hi) {
      intervals.push([lo, hi]);
    }
  }
  if (intervals.length === 0) return true;

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let covered = 0;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  for (let i = 1; i < intervals.length; i++) {
    const [lo, hi] = intervals[i];
    if (lo <= curEnd + 1) {
      if (hi > curEnd) curEnd = hi;
    } else {
      covered += curEnd - curStart + 1;
      curStart = lo;
      curEnd = hi;
    }
  }
  covered += curEnd - curStart + 1;
  return covered < trace.total_mentions;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Validate an ExperimentLogEntry has all mandatory append-only fields with strict runtime checks. */
export function validateExperimentLogEntry(entry: ExperimentLogEntry): string[] {
  const errs: string[] = [];
  if (typeof entry.date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(entry.date)) {
    errs.push('date must start with YYYY-MM-DD');
  }
  if (!isNonEmptyString(entry.owner)) errs.push('owner is required');
  if (typeof entry.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(entry.sha)) {
    errs.push('sha must be a 7-40 char hex commit hash');
  }
  if (!isNonEmptyString(entry.prior_belief)) errs.push('prior_belief is required');
  if (
    typeof entry.prior_confidence !== 'number' ||
    !Number.isFinite(entry.prior_confidence) ||
    entry.prior_confidence < 0 ||
    entry.prior_confidence > 1
  ) {
    errs.push('prior_confidence must be a finite number in [0, 1]');
  }
  if (!isNonEmptyString(entry.falsifier)) errs.push('falsifier is required');
  if (!isNonEmptyString(entry.observed_result)) errs.push('observed_result is required');
  if (!isNonEmptyString(entry.uncertainty)) errs.push('uncertainty is required');
  if (!isNonEmptyString(entry.counterevidence)) errs.push('counterevidence is required');
  if (typeof entry.cost_usd !== 'number' || !Number.isFinite(entry.cost_usd) || entry.cost_usd < 0) {
    errs.push('cost_usd must be non-negative finite number');
  }
  if (!VALID_EXPERIMENT_DECISIONS.includes(entry.decision)) {
    errs.push(`decision must be one of ${VALID_EXPERIMENT_DECISIONS.join(', ')}`);
  }
  if (!isNonEmptyString(entry.next_test)) errs.push('next_test is required');
  if (!isNonEmptyString(entry.reproducer)) errs.push('reproducer is required');
  return errs;
}

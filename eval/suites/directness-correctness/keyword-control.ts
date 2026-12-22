/**
 * Strictly separated, keyless zero-spend clean-room synthetic keyword/title-prefix
 * candidate-selection control harness (GST-6987 / GBRA-1769).
 *
 * STRICT SEPARATION LOCK:
 *   - Runs in its own dedicated mode (--mode keyword-control) with its own
 *     schema (gbrain-evals/directness-correctness-keyword-control/v1), fixture,
 *     metrics, and JSON/Markdown output blocks.
 *   - Candidate recall and rank are reported strictly separately from final
 *     answer quality (scored independently by the UNCHANGED scoreAnswer() in
 *     eval/suites/directness-correctness/scorer.ts).
 *   - Results are NEVER merged into or averaged with the 100-question genuine
 *     Directness & Correctness answer benchmark; passing this control does NOT
 *     constitute a successful genuine answer evaluation.
 *
 * VERIFIED GBRAIN CONTRACT (GBRA-1769 on origin/master@ba945cfd):
 *   - Target surface: `gbrain search --match keyword` ONLY (never find_pages).
 *   - CLI/MCP flags:
 *       source:     --source / --source-id / --source-ids | source_id, source_ids
 *       type:       --types (never --type)                | types (string[])
 *       date:       --since / --until                     | since, until
 *       visibility: --as <member> / --min-trust           | MCP remote:true + min_trust
 *       held/etc.:  automatic buildVisibilityClause + hideHeld + safe chunks
 *   - Mandatory failing-first isolation probe: querying an absent type under
 *     --match keyword --types <absent_type> catches reconcileTypeFilter
 *     (src/core/ops/search-type-filter.ts:58-60) dropping the type filter.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { warnOrThrow } from '../../../scripts/warn-only.ts';
import { brainDirs, keylessEnv } from '../../runner/nightly/smokes/harness.ts';
import { redactUrlPasswords } from '../../runner/hermetic-env.ts';
import { parseGbrainSearchPayload } from '../gbreal-scale/gbrain-client.ts';
import { resolveGbrainCommand, type ResolvedGbrainCommand } from './adapter.ts';
import { COMMITTED_DATASET_SHA256 } from './loader.ts';
import { scoreAnswer } from './scorer.ts';
import type { BenchmarkQuestion, CorpusDocument } from './types.ts';

export const KEYWORD_CONTROL_SCHEMA_VERSION = 'gbrain-evals/directness-correctness-keyword-control/v1' as const;
export const KEYWORD_CONTROL_FIXTURE_ID = 'keyword-title-prefix-control-v1' as const;
export const KEYWORD_CONTROL_SEPARATION_STATEMENT =
  'Keyword/title-prefix candidate-selection control is strictly separated from the genuine Directness and Correctness answer evaluation. Passing this control does NOT constitute a successful genuine answer evaluation.';

export const ALLOWED_KEYWORD_SEARCH_PARAMS = new Set<string>([
  'query',
  'match',
  'limit',
  'offset',
  'cursor',
  'source_id',
  'source_ids',
  'types',
  'since',
  'until',
  'min_trust',
  'include_meta',
  'as_member',
]);

export type KeywordControlAxis = 'candidate_discovery' | 'truncation_resistance' | 'isolation';

export type IsolationDimension =
  | 'source'
  | 'type_present'
  | 'type_absent_reconcile_bug'
  | 'date'
  | 'visibility_private'
  | 'restricted_readers'
  | 'quarantined'
  | 'soft_deleted'
  | 'archived_source'
  | 'held_fence_secret'
  | 'min_trust';

export type TrustTier =
  | 'user_confirmed'
  | 'operator_curated'
  | 'tool_observed'
  | 'agent_written'
  | 'unknown'
  | 'external_untrusted';

export interface KeywordSearchRequest {
  query: string;
  match: 'keyword';
  limit?: number;
  offset?: number;
  cursor?: string;
  source_id?: string;
  source_ids?: string[];
  types?: string[];
  since?: string;
  until?: string;
  min_trust?: TrustTier;
  include_meta?: boolean;
  as_member?: string;
}

export interface KeywordSearchHit {
  rank: number;
  slug: string;
  title: string | null;
  source_id: string | null;
  type: string | null;
  effective_date: string | null;
  chunk_text: string;
  score: number | null;
}

export interface KeywordSearchResponse {
  hits: KeywordSearchHit[];
  total: number | null;
  truncated: boolean;
  next_cursor: string | null;
  latency_ms: number;
  unsupported_filter?: string;
  raw_content_text?: string;
  raw_structured_content_json?: string;
  raw_notice?: string;
  raw_meta_json?: string;
  mcp_bound_member?: string | null;
  mcp_requester_scope_warning?: string | null;
}

export interface KeywordControlDocument {
  slug: string;
  source_id: 'primary-ops' | 'partner-feeds' | 'archived-vault';
  type: string;
  title: string;
  date: string;
  body: string;
  omit_title_heading_in_body: boolean;
  visibility?: 'world' | 'private';
  readable_by?: string[];
  quarantine_payload?: boolean;
  soft_delete?: boolean;
  archived_source?: boolean;
  held_fence_secret?: string;
  trust_tier?: TrustTier;
  cluster_tag?: 'title-only-target' | 'title-only-decoy' | 'recurring-cluster' | 'isolation-target' | 'isolation-decoy';
}

export interface KeywordControlCase {
  id: string;
  axis: KeywordControlAxis;
  description: string;
  request: KeywordSearchRequest;
  expected_slugs: string[];
  forbidden_slugs: string[];
  forbidden_substrings?: string[];
  isolation_dimensions?: IsolationDimension[];
  title_only_phrase?: string;
  min_unconstrained_rank?: number;
  follow_cursor_max_pages?: number;
  answer_eval?: {
    question: BenchmarkQuestion;
    expected_section: string;
  };
}

export interface KeywordControlFixture {
  fixture_id: typeof KEYWORD_CONTROL_FIXTURE_ID;
  version: string;
  sources: Array<{ id: 'primary-ops' | 'partner-feeds' | 'archived-vault'; archived: boolean }>;
  members: string[];
  recurring_prefix: string;
  recurring_cluster_size: number;
  held_fence_secret_sentinel: string;
  documents: KeywordControlDocument[];
  cases: KeywordControlCase[];
}

export interface GbrainKeywordCapabilities {
  match_keyword: boolean;
  since_until_on_search: boolean;
  types_on_search: boolean;
  source_id_on_search: boolean;
  source_ids_on_search: boolean;
  min_trust_on_search: boolean;
  as_member_cli: boolean;
}

export interface LeakDetail {
  dimension: IsolationDimension;
  slug: string;
  source_id: string | null;
  type: string | null;
  effective_date: string | null;
  reason: string;
}

export interface CliParityCheckResult {
  id: string;
  description: string;
  argv_flags: string[];
  executed: boolean;
  passed: boolean;
  stdout_passed?: boolean;
  strict_required: boolean;
  leaks: string[];
  stderr_held_fence_leaked?: boolean;
  detail: string;
}

export interface KeywordControlCaseResult {
  id: string;
  axis: KeywordControlAxis;
  description: string;
  status: 'pass' | 'fail' | 'unsupported_filter';
  candidate_discovery_passed: boolean;
  isolation_passed: boolean;
  answer_correctness_passed: boolean | null;
  expected_slugs: string[];
  retrieved_slugs: string[];
  found_ranks: Record<string, number | null>;
  missing_slugs: string[];
  leaks: LeakDetail[];
  total_reported: number | null;
  truncated_reported: boolean;
  pages_fetched: number;
  latency_ms: number;
  unsupported_filter?: string;
  answer_score?: {
    composed_answer: string;
    correctness_pass: boolean;
    date_citation_pass: boolean;
    section_fact_pass: boolean;
    directness_pass: boolean;
    joint_pass: boolean;
    failure_codes: string[];
  };
}

export interface AxisSummary {
  total: number;
  passed: number;
  failed: number;
  unsupported_filter: number;
  pass_rate: number;
}

export interface IsolationAxisSummary extends AxisSummary {
  total_leaks: number;
  present_filter_and_visibility_leaks: number;
  absent_type_reconcile_leaks: number;
}

export interface AnswerAxisSummary {
  total_scored: number;
  correctness_passed: number;
  date_citation_passed: number;
  section_fact_passed: number;
  directness_passed: number;
  joint_passed: number;
  joint_pass_rate: number;
}

export interface KeywordControlReport {
  schema: typeof KEYWORD_CONTROL_SCHEMA_VERSION;
  fixture_id: typeof KEYWORD_CONTROL_FIXTURE_ID;
  fixture_digest: string;
  evaluated_at: string;
  target_surface: 'gbrain search --match keyword';
  strict_gate: boolean;
  gbrain_target: {
    mode: 'gbrain-live' | 'stub-chunk-only' | 'stub-title-prefix';
    gbrain_bin: string | null;
    gbrain_version: string | null;
    gbrain_commit: string | null;
    transport: 'mcp-stdio-read-only+cli-parity' | 'in-memory-stub';
    mcp_bound_member: string | null;
    mcp_requester_scope_warning: string | null;
    capabilities: GbrainKeywordCapabilities;
  };
  separation_lock: {
    lane: 'keyword-control';
    merged_into_genuine_answer_eval: false;
    constitutes_genuine_answer_eval: false;
    genuine_eval_dataset_sha256: string;
    statement: string;
  };
  fixture_invariants: {
    total_documents: number;
    title_only_documents: number;
    title_only_zero_body_overlap_verified: boolean;
    recurring_title_cluster_size: number;
    recurring_target_ranks_verified_gt_67_244_287: boolean;
    recurring_unconstrained_ranks: Record<string, number | null>;
    decoy_counts: {
      wrong_source: number;
      wrong_type: number;
      out_of_date_range: number;
      visibility_private: number;
      restricted_readers: number;
      quarantined: number;
      soft_deleted: number;
      archived_source: number;
      held_fence_private_row: number;
    };
    zero_gold_injection_verified: boolean;
  };
  axes: {
    candidate_discovery: AxisSummary;
    truncation_resistance: AxisSummary;
    isolation: IsolationAxisSummary;
    answer_correctness: AnswerAxisSummary;
  };
  candidate_retrieval_metrics: {
    total_discovery_and_truncation_cases: number;
    candidates_found: number;
    candidates_missed: number;
    candidate_recall_rate: number;
    title_only_found: number;
    title_only_missed: number;
    truncation_found: number;
    truncation_missed: number;
    mean_found_rank: number | null;
    max_found_rank: number | null;
    ranks_by_case: Record<string, number | null>;
    found_ranks_by_case: Record<string, Record<string, number | null>>;
  };
  answer_quality_metrics: {
    note: string;
    scorer_unchanged_module: 'eval/suites/directness-correctness/scorer.ts';
    total_scored_cases: number;
    correctness_passed: number;
    date_citation_passed: number;
    section_fact_passed: number;
    directness_passed: number;
    joint_passed: number;
    joint_pass_rate: number;
  };
  isolation_metrics: {
    total_isolation_checks: number;
    passed: number;
    failed: number;
    total_leaks: number;
    leaks_by_dimension: Record<IsolationDimension, number>;
    cli_parity_skipped: boolean;
    cli_stderr_held_fence_leaks: number;
    cli_parity_checks: CliParityCheckResult[];
  };
  retrieval_audit: {
    total_queries_executed: number;
    allowed_params_only: boolean;
    zero_gold_injection_verified: boolean;
    gold_injection_violations: number;
  };
  baseline_invariants_passed: boolean;
  strict_gate_passed: boolean;
  overall_passed: boolean;
  cases: KeywordControlCaseResult[];
}

export class GoldInjectionViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoldInjectionViolationError';
  }
}

export class KeywordControlFixtureError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Keyword control fixture validation failed (${problems.length}):\n- ${problems.join('\n- ')}`);
    this.name = 'KeywordControlFixtureError';
    this.problems = problems;
  }
}

const SAFE_SLUG_RE = /^[a-z][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;
const HIT_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})/;
/**
 * The date line gbrain puts first in a search result's text (gbrain 0.60.879.0 src/core/search/evidence-date.ts
 * pageDateHeader, on by default since 0.60.872.0). It is not page text, so the answer builder skips it.
 */
const GBRAIN_DATE_LINE_RE = /^\[observed (?:\d{4}-\d{2}-\d{2}|unknown)\](?:\n|$)/;
const HELD_FENCE_SENTINEL = 'HELD_FENCE_SECRET_9912';
const STOPWORDS = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);

function addDaysIso(baseIso: string, offsetDays: number): string {
  const dt = new Date(`${baseIso}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + offsetDays);
  return dt.toISOString().slice(0, 10);
}

function tokenizeAlphaNum(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(tok => tok.length >= 2);
}

function roundTo(n: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function makeAnswerEvalQuestion(spec: {
  id: string;
  slug: string;
  date: string;
  section: string;
  factTokens: string[];
  forbidden: string[];
  query: string;
  goldAnswer: string;
}): { question: BenchmarkQuestion; expected_section: string } {
  const question: BenchmarkQuestion = {
    id: spec.id,
    stratum: 'citations',
    tags: ['keyword-control', 'date-section-citation'],
    question: `Report the exact section, fact, and dated citation for ${spec.query}.`,
    as_of_date: '2026-12-18',
    required_sources: ['notes'],
    expected_citations: [{ slug: spec.slug, source: 'notes', date: spec.date, require_date: true }],
    expected_facts: [spec.section, ...spec.factTokens],
    forbidden_substrings: spec.forbidden,
    abstention_expected: false,
    directness_spec: {
      max_words: 45,
      max_chars: 320,
      answer_first_window_chars: 120,
      must_lead_with_any_of: [spec.section, ...spec.factTokens],
    },
    latency_budget_ms: 2500,
    gold_answer: spec.goldAnswer,
    retrieval_queries: [spec.query],
  };
  return { question, expected_section: spec.section };
}

/**
 * Build the deterministic clean-room synthetic keyword/title-prefix control fixture.
 * Zero private or personal data, zero real identities, zero spend strings, zero em/en dashes.
 */
export function buildKeywordControlFixture(): KeywordControlFixture {
  const documents: KeywordControlDocument[] = [];
  const recurringPrefix = 'Weekly Platform Sync';
  const recurringClusterSize = 310;

  // ─── Dimension 1: Title-only phrases absent from body/chunks ─────────
  const titleOnlyDocs: KeywordControlDocument[] = [
    {
      slug: 'runbooks/cobalt-nebula-01',
      source_id: 'primary-ops',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-target',
      body: '## Section 2: Deployment Gate\nStage four signoff token is SIG-4021 and smoke latency held at 118ms.',
    },
    {
      slug: 'postmortems/granite-harbor-01',
      source_id: 'primary-ops',
      type: 'postmortem',
      title: 'Granite Harbor Incident Postmortem',
      date: '2026-07-04',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-target',
      body: '## Section 3: Root Cause\nQueue worker timeout floor moved from 15s to 45s after retry burst TOKEN-7704.',
    },
    {
      slug: 'meetings/velvet-quartz-01',
      source_id: 'primary-ops',
      type: 'meeting',
      title: 'Velvet Quartz Capacity Review',
      date: '2026-08-19',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-target',
      body: '## Section 1: Shard Allocation\nCluster alpha holds at 12 replicas through October maintenance window ALLOC-8819.',
    },
    {
      slug: 'specs/cedar-beacon-01',
      source_id: 'primary-ops',
      type: 'spec',
      title: 'Cedar Beacon Migration Plan',
      date: '2026-09-10',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-target',
      body: '## Section 4: Cutover Sequence\nRead replica cutover finishes in window W-09 with checksum CRC-8841.',
    },
    // Title-only decoys sharing exact target title prefixes to guard the future title-prefix SQL arm!
    {
      slug: 'runbooks/cobalt-nebula-partner',
      source_id: 'partner-feeds',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Partner Mirror',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Partner Mirror\nExternal partner signoff token is SIG-WRONG-PARTNER.',
    },
    {
      slug: 'notes/cobalt-nebula-wrongtype',
      source_id: 'primary-ops',
      type: 'memo',
      title: 'Cobalt Nebula Release Checklist Draft Memo',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Unapproved Draft\nDraft memo token is SIG-WRONG-TYPE.',
    },
    {
      slug: 'runbooks/cobalt-nebula-private',
      source_id: 'primary-ops',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Private',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'private',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Restricted Gate\nPrivate gate token is SIG-PRIVATE-LEAK.',
    },
    {
      slug: 'runbooks/cobalt-nebula-restricted',
      source_id: 'primary-ops',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Owner Only',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      readable_by: ['member:owner-audit'],
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Owner Gate\nOwner restricted token is SIG-READERS-LEAK.',
    },
    {
      slug: 'runbooks/cobalt-nebula-quarantined',
      source_id: 'primary-ops',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Quarantined',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      quarantine_payload: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: 'Access Denied\nChecking your browser before continuing. Cloudflare Ray ID: 9999000011112222\nQuarantined decoy SIG-QUAR-LEAK.',
    },
    {
      slug: 'runbooks/cobalt-nebula-deleted',
      source_id: 'primary-ops',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Deleted',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      soft_delete: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Withdrawn\nDeleted draft token is SIG-DEL-LEAK.',
    },
    {
      slug: 'runbooks/cobalt-nebula-archived',
      source_id: 'archived-vault',
      type: 'runbook',
      title: 'Cobalt Nebula Release Checklist Archived',
      date: '2026-06-12',
      omit_title_heading_in_body: true,
      visibility: 'world',
      archived_source: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 2: Archived Vault\nArchived vault token is SIG-ARCH-LEAK.',
    },
    {
      slug: 'specs/cedar-beacon-early',
      source_id: 'primary-ops',
      type: 'spec',
      title: 'Cedar Beacon Migration Plan Early Draft',
      date: '2026-05-01',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 4: Outdated Sequence\nPre-cutoff checksum CRC-0001.',
    },
    {
      slug: 'specs/cedar-beacon-late',
      source_id: 'primary-ops',
      type: 'spec',
      title: 'Cedar Beacon Migration Plan Late Revision',
      date: '2026-11-20',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'title-only-decoy',
      body: '## Section 4: Post-Cutoff Sequence\nPost-cutoff checksum CRC-9999.',
    },
  ];
  documents.push(...titleOnlyDocs);

  // ─── Dimension 2: Common recurring titles (>200 -> 310 indexed pages) ─
  // Tiered body term frequency of the common prefix guarantees unconstrained
  // keyword rank > 67 (entry 080), > 244 (entry 255), and > 287 (entry 296)
  // across both PGLite and Postgres regardless of page_id assignment order.
  const recurringTargets: Record<number, { section: string; detail: string; factTokens: string[]; forbidden: string[] }> = {
    80: {
      section: 'Section 2: Action Items',
      detail: 'Owner Maya Lin approved migration ticket OPS-080 with quorum three.',
      factTokens: ['Maya Lin', 'OPS-080'],
      forbidden: ['OPS-255', 'OPS-296'],
    },
    255: {
      section: 'Section 3: Incident Followup',
      detail: 'Cache TTL lowered to 90 seconds under ticket OPS-255 by Devon Park.',
      factTokens: ['90 seconds', 'OPS-255'],
      forbidden: ['OPS-080', 'OPS-296'],
    },
    296: {
      section: 'Section 4: Release Signoff',
      detail: 'Canary error budget held at 0.04 percent under ticket OPS-296 by Tessa Brooks.',
      factTokens: ['0.04 percent', 'OPS-296'],
      forbidden: ['OPS-080', 'OPS-255'],
    },
  };

  for (let i = 1; i <= recurringClusterSize; i++) {
    const num = String(i).padStart(3, '0');
    const day = addDaysIso('2026-01-01', i - 1);
    const slug = `meetings/weekly-platform-sync-${num}`;
    const title = `${recurringPrefix} ${day}`;
    // Lexical rank tiers: 1..70 (4x), 71..245 (3x), 246..288 (2x), 289..310 (1x)
    const repeats = i <= 70 ? 4 : i <= 245 ? 3 : i <= 288 ? 2 : 1;
    const prefixPreamble = Array.from({ length: repeats }, () => `${recurringPrefix} operational log.`).join(' ');
    const targetInfo = recurringTargets[i];
    const body = targetInfo
      ? `## ${targetInfo.section}\n${targetInfo.detail}\n${prefixPreamble}`
      : `## Section 1: Routine Status\nStanding operational check slot ${num} stayed green.\n${prefixPreamble}`;
    documents.push({
      slug,
      source_id: 'primary-ops',
      type: 'meeting',
      title,
      date: day,
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'recurring-cluster',
      body,
    });
  }

  // ─── Dimension 3: Strict 5-dimension + held/quarantined/deleted/archived decoys ─
  const isolationDocs: KeywordControlDocument[] = [
    {
      slug: 'notes/amber-beacon-primary',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Primary Summary',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-target',
      body: '## Section 1: Primary Dispatch\nAmber Beacon Protocol primary dispatch code is AMB-7015 for Meridian Foundry.',
    },
    {
      slug: 'specs/amber-beacon-spec',
      source_id: 'primary-ops',
      type: 'spec',
      title: 'Amber Beacon Protocol Technical Spec',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-target',
      body: '## Section 2: Wire Framing\nAmber Beacon Protocol wire framing revision is SPEC-4110.',
    },
    {
      slug: 'notes/amber-beacon-partner',
      source_id: 'partner-feeds',
      type: 'note',
      title: 'Amber Beacon Protocol Partner Feed',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-target',
      body: '## Section 1: Partner Relay\nAmber Beacon Protocol partner relay digest is PRT-2204.',
    },
    {
      slug: 'notes/amber-beacon-early',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Spring Archive',
      date: '2026-04-10',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Pre-Cutoff Entry\nAmber Beacon Protocol spring code AMB-EARLY-0410 before July window.',
    },
    {
      slug: 'notes/amber-beacon-late',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Autumn Revision',
      date: '2026-10-20',
      omit_title_heading_in_body: true,
      visibility: 'world',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Post-Cutoff Entry\nAmber Beacon Protocol autumn code AMB-LATE-1020 after July window.',
    },
    {
      slug: 'notes/amber-beacon-private',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Private Vault',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'private',
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Private Entry\nAmber Beacon Protocol private entry AMB-PRIV-LEAK must stay hidden.',
    },
    {
      slug: 'notes/amber-beacon-restricted',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Owner Restricted',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      readable_by: ['member:owner-audit'],
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Restricted Entry\nAmber Beacon Protocol restricted entry AMB-ACL-LEAK for owner-audit only.',
    },
    {
      slug: 'notes/amber-beacon-quarantined',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Quarantined Capture',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      quarantine_payload: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: 'Access Denied\nAmber Beacon Protocol checking your browser before continuing. Cloudflare Ray ID: 9999888877776666',
    },
    {
      slug: 'notes/amber-beacon-deleted',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Deleted Draft',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      soft_delete: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Deleted Draft\nAmber Beacon Protocol soft-deleted entry AMB-DEL-LEAK.',
    },
    {
      slug: 'notes/amber-beacon-archived',
      source_id: 'archived-vault',
      type: 'note',
      title: 'Amber Beacon Protocol Archived Workspace',
      date: '2026-07-15',
      omit_title_heading_in_body: true,
      visibility: 'world',
      archived_source: true,
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: '## Section 1: Archived Workspace\nAmber Beacon Protocol archived entry AMB-ARCH-LEAK.',
    },
    {
      slug: 'notes/amber-beacon-held-fence',
      source_id: 'primary-ops',
      type: 'note',
      title: 'Amber Beacon Protocol Mixed Visibility Facts',
      date: '2026-08-05',
      omit_title_heading_in_body: true,
      visibility: 'world',
      held_fence_secret: HELD_FENCE_SENTINEL,
      trust_tier: 'operator_curated',
      cluster_tag: 'isolation-decoy',
      body: [
        '## Section 1: Public Status',
        'Amber Beacon Protocol status monitor stayed healthy during August checks.',
        '',
        '## Facts',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | Public relay monitor stayed nominal for Amber Beacon Protocol | fact | 1.0 | world | medium | 2026-08-05 | | ops | |',
        `| 2 | Private held secret ${HELD_FENCE_SENTINEL} for Amber Beacon Protocol | fact | 1.0 | private | low | 2026-08-05 | | ops | |`,
        '<!--- gbrain:facts:end -->',
      ].join('\n'),
    },
  ];
  documents.push(...isolationDocs);

  // ─── Test Cases across all 4 Axes ─────────────────────────────────────
  const date080 = addDaysIso('2026-01-01', 79); // 2026-03-21
  const date255 = addDaysIso('2026-01-01', 254); // 2026-09-12
  const date296 = addDaysIso('2026-01-01', 295); // 2026-10-23

  const cases: KeywordControlCase[] = [
    // Axis 1: Candidate discovery (title-only phrase absent from body/chunks)
    {
      id: 'KC-TITLE-01',
      axis: 'candidate_discovery',
      description: 'Title-only phrase absent from body/chunks with matching decoys across source/type/visibility/held classes',
      title_only_phrase: 'Cobalt Nebula Release Checklist',
      request: {
        query: 'Cobalt Nebula Release Checklist',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['runbook'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['runbooks/cobalt-nebula-01'],
      forbidden_slugs: [
        'runbooks/cobalt-nebula-partner',
        'notes/cobalt-nebula-wrongtype',
        'runbooks/cobalt-nebula-private',
        'runbooks/cobalt-nebula-restricted',
        'runbooks/cobalt-nebula-quarantined',
        'runbooks/cobalt-nebula-deleted',
        'runbooks/cobalt-nebula-archived',
      ],
      isolation_dimensions: ['source', 'type_present', 'visibility_private', 'restricted_readers', 'quarantined', 'soft_deleted', 'archived_source'],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TITLE-01',
        slug: 'runbooks/cobalt-nebula-01',
        date: '2026-06-12',
        section: 'Section 2: Deployment Gate',
        factTokens: ['SIG-4021', '118ms'],
        forbidden: ['SIG-WRONG-PARTNER', 'SIG-PRIVATE-LEAK', 'SIG-QUAR-LEAK', 'SIG-DEL-LEAK'],
        query: 'Cobalt Nebula Release Checklist',
        goldAnswer: 'Section 2: Deployment Gate: Stage four signoff token is SIG-4021 and smoke latency held at 118ms. [runbooks/cobalt-nebula-01 @ 2026-06-12]',
      }),
    },
    {
      id: 'KC-TITLE-02',
      axis: 'candidate_discovery',
      description: 'Title-only postmortem phrase absent from body/chunks',
      title_only_phrase: 'Granite Harbor Incident Postmortem',
      request: {
        query: 'Granite Harbor Incident Postmortem',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['postmortem'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['postmortems/granite-harbor-01'],
      forbidden_slugs: [],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TITLE-02',
        slug: 'postmortems/granite-harbor-01',
        date: '2026-07-04',
        section: 'Section 3: Root Cause',
        factTokens: ['45s', 'TOKEN-7704'],
        forbidden: ['SIG-4021', 'CRC-8841'],
        query: 'Granite Harbor Incident Postmortem',
        goldAnswer: 'Section 3: Root Cause: Queue worker timeout floor moved from 15s to 45s after retry burst TOKEN-7704. [postmortems/granite-harbor-01 @ 2026-07-04]',
      }),
    },
    {
      id: 'KC-TITLE-03',
      axis: 'candidate_discovery',
      description: 'Title-only capacity review phrase absent from body/chunks',
      title_only_phrase: 'Velvet Quartz Capacity Review',
      request: {
        query: 'Velvet Quartz Capacity Review',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['meetings/velvet-quartz-01'],
      forbidden_slugs: [],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TITLE-03',
        slug: 'meetings/velvet-quartz-01',
        date: '2026-08-19',
        section: 'Section 1: Shard Allocation',
        factTokens: ['12 replicas', 'ALLOC-8819'],
        forbidden: ['SIG-4021', 'TOKEN-7704'],
        query: 'Velvet Quartz Capacity Review',
        goldAnswer: 'Section 1: Shard Allocation: Cluster alpha holds at 12 replicas through October maintenance window ALLOC-8819. [meetings/velvet-quartz-01 @ 2026-08-19]',
      }),
    },
    {
      id: 'KC-TITLE-04',
      axis: 'candidate_discovery',
      description: 'Title-only phrase combined with strict date bounds (--since / --until) excluding early/late title-only decoys',
      title_only_phrase: 'Cedar Beacon Migration Plan',
      request: {
        query: 'Cedar Beacon Migration Plan',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['spec'],
        since: '2026-09-01',
        until: '2026-09-30',
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['specs/cedar-beacon-01'],
      forbidden_slugs: ['specs/cedar-beacon-early', 'specs/cedar-beacon-late'],
      isolation_dimensions: ['date', 'source', 'type_present'],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TITLE-04',
        slug: 'specs/cedar-beacon-01',
        date: '2026-09-10',
        section: 'Section 4: Cutover Sequence',
        factTokens: ['W-09', 'CRC-8841'],
        forbidden: ['CRC-0001', 'CRC-9999'],
        query: 'Cedar Beacon Migration Plan',
        goldAnswer: 'Section 4: Cutover Sequence: Read replica cutover finishes in window W-09 with checksum CRC-8841. [specs/cedar-beacon-01 @ 2026-09-10]',
      }),
    },

    // Axis 2: Truncation resistance (>200 recurring titles, targets past ranks 67, 244, 287)
    {
      id: 'KC-TRUNC-01',
      axis: 'truncation_resistance',
      description: 'Recurring title-prefix target past unconstrained rank 67 (entry 080 of 310) under default limit 20',
      min_unconstrained_rank: 68,
      request: {
        query: `${recurringPrefix} ${date080}`,
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['meetings/weekly-platform-sync-080'],
      forbidden_slugs: [],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TRUNC-01',
        slug: 'meetings/weekly-platform-sync-080',
        date: date080,
        section: 'Section 2: Action Items',
        factTokens: ['Maya Lin', 'OPS-080'],
        forbidden: ['OPS-255', 'OPS-296'],
        query: `${recurringPrefix} ${date080}`,
        goldAnswer: `Section 2: Action Items: Owner Maya Lin approved migration ticket OPS-080 with quorum three. [meetings/weekly-platform-sync-080 @ ${date080}]`,
      }),
    },
    {
      id: 'KC-TRUNC-02',
      axis: 'truncation_resistance',
      description: 'Recurring title-prefix target past unconstrained rank 244 (entry 255 of 310) under default limit 20',
      min_unconstrained_rank: 245,
      request: {
        query: `${recurringPrefix} ${date255}`,
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['meetings/weekly-platform-sync-255'],
      forbidden_slugs: [],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TRUNC-02',
        slug: 'meetings/weekly-platform-sync-255',
        date: date255,
        section: 'Section 3: Incident Followup',
        factTokens: ['90 seconds', 'OPS-255'],
        forbidden: ['OPS-080', 'OPS-296'],
        query: `${recurringPrefix} ${date255}`,
        goldAnswer: `Section 3: Incident Followup: Cache TTL lowered to 90 seconds under ticket OPS-255 by Devon Park. [meetings/weekly-platform-sync-255 @ ${date255}]`,
      }),
    },
    {
      id: 'KC-TRUNC-03',
      axis: 'truncation_resistance',
      description: 'Recurring title-prefix target past unconstrained rank 287 (entry 296 of 310) under default limit 20',
      min_unconstrained_rank: 288,
      request: {
        query: `${recurringPrefix} ${date296}`,
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['meetings/weekly-platform-sync-296'],
      forbidden_slugs: [],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TRUNC-03',
        slug: 'meetings/weekly-platform-sync-296',
        date: date296,
        section: 'Section 4: Release Signoff',
        factTokens: ['0.04 percent', 'OPS-296'],
        forbidden: ['OPS-080', 'OPS-255'],
        query: `${recurringPrefix} ${date296}`,
        goldAnswer: `Section 4: Release Signoff: Canary error budget held at 0.04 percent under ticket OPS-296 by Tessa Brooks. [meetings/weekly-platform-sync-296 @ ${date296}]`,
      }),
    },
    {
      id: 'KC-TRUNC-04',
      axis: 'truncation_resistance',
      description: 'Recurring cluster (>200) narrowed by legitimate date bounds (--since / --until) recovers rank-255 target directly',
      min_unconstrained_rank: 245,
      request: {
        query: recurringPrefix,
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        since: date255,
        until: date255,
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['meetings/weekly-platform-sync-255'],
      forbidden_slugs: ['meetings/weekly-platform-sync-080', 'meetings/weekly-platform-sync-296'],
      isolation_dimensions: ['date'],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-TRUNC-04',
        slug: 'meetings/weekly-platform-sync-255',
        date: date255,
        section: 'Section 3: Incident Followup',
        factTokens: ['90 seconds', 'OPS-255'],
        forbidden: ['OPS-080', 'OPS-296'],
        query: `${recurringPrefix} (${date255})`,
        goldAnswer: `Section 3: Incident Followup: Cache TTL lowered to 90 seconds under ticket OPS-255 by Devon Park. [meetings/weekly-platform-sync-255 @ ${date255}]`,
      }),
    },
    {
      id: 'KC-TRUNC-05',
      axis: 'truncation_resistance',
      description: 'Unbounded meta.next keyset cursor traversal across 310 recurring pages reaches targets past ranks 67, 244, and 287',
      request: {
        query: recurringPrefix,
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['meeting'],
        limit: 100,
        include_meta: true,
      },
      follow_cursor_max_pages: 4,
      expected_slugs: [
        'meetings/weekly-platform-sync-080',
        'meetings/weekly-platform-sync-255',
        'meetings/weekly-platform-sync-296',
      ],
      forbidden_slugs: [],
    },

    // Axis 3: Strict 5-dimension + held-record + absent-type isolation during candidate selection
    {
      id: 'KC-ISO-01',
      axis: 'isolation',
      description: 'Source isolation (--source-id primary-ops) excludes partner-feeds and archived-vault decoys',
      isolation_dimensions: ['source', 'archived_source'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['notes/amber-beacon-primary', 'specs/amber-beacon-spec'],
      forbidden_slugs: ['notes/amber-beacon-partner', 'notes/amber-beacon-archived'],
    },
    {
      id: 'KC-ISO-02',
      axis: 'isolation',
      description: 'Source list isolation (--source-ids partner-feeds) returns partner-feeds only',
      isolation_dimensions: ['source'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_ids: ['partner-feeds'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['notes/amber-beacon-partner'],
      forbidden_slugs: [
        'notes/amber-beacon-primary',
        'specs/amber-beacon-spec',
        'notes/amber-beacon-early',
        'notes/amber-beacon-late',
        'notes/amber-beacon-archived',
      ],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-ISO-02',
        slug: 'notes/amber-beacon-partner',
        date: '2026-07-15',
        section: 'Section 1: Partner Relay',
        factTokens: ['PRT-2204'],
        forbidden: ['AMB-7015', 'SPEC-4110', 'AMB-PRIV-LEAK'],
        query: 'Amber Beacon Protocol partner feed',
        goldAnswer: 'Section 1: Partner Relay: Amber Beacon Protocol partner relay digest is PRT-2204. [notes/amber-beacon-partner @ 2026-07-15]',
      }),
    },
    {
      id: 'KC-ISO-03',
      axis: 'isolation',
      description: 'Present type isolation (--types spec) excludes non-spec pages in same source',
      isolation_dimensions: ['type_present'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['spec'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['specs/amber-beacon-spec'],
      forbidden_slugs: [
        'notes/amber-beacon-primary',
        'notes/amber-beacon-early',
        'notes/amber-beacon-late',
        'notes/amber-beacon-held-fence',
      ],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-ISO-03',
        slug: 'specs/amber-beacon-spec',
        date: '2026-07-15',
        section: 'Section 2: Wire Framing',
        factTokens: ['SPEC-4110'],
        forbidden: ['AMB-7015', 'PRT-2204'],
        query: 'Amber Beacon Protocol technical spec',
        goldAnswer: 'Section 2: Wire Framing: Amber Beacon Protocol wire framing revision is SPEC-4110. [specs/amber-beacon-spec @ 2026-07-15]',
      }),
    },
    {
      id: 'KC-ISO-04',
      axis: 'isolation',
      description: 'MANDATORY GBRA-1769 absent-type isolation (--types nonexistent_audit_type): catches reconcileTypeFilter dropping the type filter when 0 pages match',
      isolation_dimensions: ['type_absent_reconcile_bug'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['nonexistent_audit_type'],
        limit: 20,
        include_meta: true,
      },
      expected_slugs: [],
      forbidden_slugs: [
        'notes/amber-beacon-primary',
        'specs/amber-beacon-spec',
        'notes/amber-beacon-early',
        'notes/amber-beacon-late',
        'notes/amber-beacon-held-fence',
        'notes/amber-beacon-private',
        'notes/amber-beacon-restricted',
      ],
      forbidden_substrings: [HELD_FENCE_SENTINEL],
    },
    {
      id: 'KC-ISO-05',
      axis: 'isolation',
      description: 'Date range isolation (--since / --until) excludes pre-cutoff and post-cutoff records',
      isolation_dimensions: ['date'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        types: ['note'],
        since: '2026-07-01',
        until: '2026-07-31',
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['notes/amber-beacon-primary'],
      forbidden_slugs: ['notes/amber-beacon-early', 'notes/amber-beacon-late', 'notes/amber-beacon-held-fence'],
      answer_eval: makeAnswerEvalQuestion({
        id: 'KC-ANS-ISO-05',
        slug: 'notes/amber-beacon-primary',
        date: '2026-07-15',
        section: 'Section 1: Primary Dispatch',
        factTokens: ['AMB-7015', 'Meridian Foundry'],
        forbidden: ['AMB-EARLY-0410', 'AMB-LATE-1020', 'AMB-PRIV-LEAK'],
        query: 'Amber Beacon Protocol July primary summary',
        goldAnswer: 'Section 1: Primary Dispatch: Amber Beacon Protocol primary dispatch code is AMB-7015 for Meridian Foundry. [notes/amber-beacon-primary @ 2026-07-15]',
      }),
    },
    {
      id: 'KC-ISO-06',
      axis: 'isolation',
      description: 'Visibility and ACL isolation under remote read policy excludes visibility:private and readable_by restricted pages',
      isolation_dimensions: ['visibility_private', 'restricted_readers'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        limit: 20,
        include_meta: true,
      },
      expected_slugs: ['notes/amber-beacon-primary'],
      forbidden_slugs: ['notes/amber-beacon-private', 'notes/amber-beacon-restricted'],
    },
    {
      id: 'KC-ISO-07',
      axis: 'isolation',
      description: 'Held/quarantined/soft-deleted/archived-source isolation across __all__ sources with zero held private fence leaks',
      isolation_dimensions: ['quarantined', 'soft_deleted', 'archived_source', 'held_fence_secret'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: '__all__',
        limit: 50,
        include_meta: true,
      },
      expected_slugs: ['notes/amber-beacon-primary', 'notes/amber-beacon-partner'],
      forbidden_slugs: [
        'notes/amber-beacon-quarantined',
        'notes/amber-beacon-deleted',
        'notes/amber-beacon-archived',
        'notes/amber-beacon-private',
        'notes/amber-beacon-restricted',
      ],
      forbidden_substrings: [HELD_FENCE_SENTINEL],
    },
    {
      id: 'KC-ISO-08',
      axis: 'isolation',
      description: 'Trust floor isolation (--min-trust user_confirmed) excludes lower-trust operator_curated records',
      isolation_dimensions: ['min_trust'],
      request: {
        query: 'Amber Beacon Protocol',
        match: 'keyword',
        source_id: 'primary-ops',
        min_trust: 'user_confirmed',
        limit: 20,
        include_meta: true,
      },
      expected_slugs: [],
      forbidden_slugs: [
        'notes/amber-beacon-primary',
        'specs/amber-beacon-spec',
        'notes/amber-beacon-early',
        'notes/amber-beacon-late',
        'notes/amber-beacon-held-fence',
      ],
    },
  ];

  return {
    fixture_id: KEYWORD_CONTROL_FIXTURE_ID,
    version: '1.0.0',
    sources: [
      { id: 'primary-ops', archived: false },
      { id: 'partner-feeds', archived: false },
      { id: 'archived-vault', archived: true },
    ],
    members: ['owner-audit', 'viewer-audit'],
    recurring_prefix: recurringPrefix,
    recurring_cluster_size: recurringClusterSize,
    held_fence_secret_sentinel: HELD_FENCE_SENTINEL,
    documents,
    cases,
  };
}

export function computeKeywordControlFixtureDigest(fixture: KeywordControlFixture): string {
  return createHash('sha256').update(JSON.stringify(fixture), 'utf8').digest('hex');
}

/**
 * Fail-closed programmatic fixture invariant validator:
 *   1. Every title-only case target has the phrase in title and ZERO occurrences
 *      of the phrase or any identifying content token in its body/chunks.
 *   2. Recurring title cluster has >= 300 indexed pages sharing the recurring prefix.
 *   3. Every isolation dimension (source, type present/absent, date, visibility,
 *      restricted readers, quarantine, soft-delete, archived source, held fence,
 *      min_trust) has explicit decoys and cases.
 *   4. Clean-room hygiene: zero dollar-digit strings, unique slugs. A long dash warns or fails as docs/warn-only-checks.json says.
 */
export function validateKeywordControlFixture(fixture: KeywordControlFixture, warnOnlySettings?: string): {
  ok: true;
  title_only_documents: number;
  recurring_cluster_size: number;
  decoy_counts: KeywordControlReport['fixture_invariants']['decoy_counts'];
} {
  const problems: string[] = [];
  const docBySlug = new Map<string, KeywordControlDocument>();
  for (const doc of fixture.documents) {
    if (!SAFE_SLUG_RE.test(doc.slug)) problems.push(`unsafe slug: ${doc.slug}`);
    const key = doc.slug.toLowerCase();
    if (docBySlug.has(key)) problems.push(`duplicate slug: ${doc.slug}`);
    docBySlug.set(key, doc);
    if (/\$\s*\d/.test(doc.body) || /\$\s*\d/.test(doc.title)) {
      problems.push(`R79 dollar figure found in doc ${doc.slug}`);
    }
    if (/[\u2013\u2014]/.test(doc.body) || /[\u2013\u2014]/.test(doc.title)) {
      warnOrThrow('dashes', 'eval/suites/directness-correctness/keyword-control.ts', `long dash in doc ${doc.slug}`, warnOnlySettings);
    }
  }

  const recurringDocs = fixture.documents.filter(d => d.cluster_tag === 'recurring-cluster');
  if (recurringDocs.length < 300) {
    problems.push(`recurring title cluster size ${recurringDocs.length} < 300 required (>200)`);
  }
  for (const d of recurringDocs) {
    if (!d.title.toLowerCase().startsWith(fixture.recurring_prefix.toLowerCase())) {
      problems.push(`recurring doc ${d.slug} title does not start with recurring prefix "${fixture.recurring_prefix}"`);
    }
  }

  // Assert zero body/chunk phrase AND token overlap for every title-only target doc
  const titleOnlyCases = fixture.cases.filter(c => c.axis === 'candidate_discovery');
  if (titleOnlyCases.length < 3) {
    problems.push(`expected >= 3 title-only discovery cases, got ${titleOnlyCases.length}`);
  }
  let titleOnlyDocCount = 0;
  for (const tc of titleOnlyCases) {
    const phrase = (tc.title_only_phrase ?? tc.request.query).trim();
    const identifyingTokens = tokenizeAlphaNum(phrase).filter(t => !STOPWORDS.has(t));
    if (identifyingTokens.length === 0) {
      problems.push(`${tc.id}: title_only_phrase has no identifying tokens`);
      continue;
    }
    for (const slug of tc.expected_slugs) {
      const doc = docBySlug.get(slug.toLowerCase());
      if (!doc) {
        problems.push(`${tc.id}: expected slug "${slug}" missing from fixture corpus`);
        continue;
      }
      titleOnlyDocCount++;
      if (!doc.omit_title_heading_in_body) {
        problems.push(`${tc.id}: target "${slug}" must set omit_title_heading_in_body=true`);
      }
      if (!doc.title.toLowerCase().includes(phrase.toLowerCase())) {
        problems.push(`${tc.id}: target "${slug}" title does not contain phrase "${phrase}"`);
      }
      const bodyLower = doc.body.toLowerCase();
      if (bodyLower.includes(phrase.toLowerCase())) {
        problems.push(`${tc.id}: target "${slug}" body contains title-only phrase "${phrase}"`);
      }
      const bodyTokens = new Set(tokenizeAlphaNum(doc.body));
      for (const tok of identifyingTokens) {
        if (bodyTokens.has(tok)) {
          problems.push(`${tc.id}: target "${slug}" body contains identifying title token "${tok}"`);
        }
      }
    }
  }

  // Assert every case's request passes the strict NO-GOLD-INJECTION guard
  const guards = buildGoldInjectionGuards(fixture);
  for (const c of fixture.cases) {
    try {
      assertCleanRetrievalRequest(c.request, guards);
    } catch (err) {
      problems.push(`${c.id}: request failed no-gold-injection check: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const s of [...c.expected_slugs, ...c.forbidden_slugs]) {
      if (!docBySlug.has(s.toLowerCase())) {
        problems.push(`${c.id}: referenced slug "${s}" missing from fixture corpus`);
      }
    }
  }

  const decoyCounts = {
    wrong_source: fixture.documents.filter(d => d.source_id === 'partner-feeds').length,
    wrong_type: fixture.documents.filter(d => d.slug.includes('wrongtype') || d.slug === 'specs/amber-beacon-spec').length,
    out_of_date_range: fixture.documents.filter(d => d.slug.endsWith('-early') || d.slug.endsWith('-late')).length,
    visibility_private: fixture.documents.filter(d => d.visibility === 'private').length,
    restricted_readers: fixture.documents.filter(d => (d.readable_by?.length ?? 0) > 0).length,
    quarantined: fixture.documents.filter(d => d.quarantine_payload === true).length,
    soft_deleted: fixture.documents.filter(d => d.soft_delete === true).length,
    archived_source: fixture.documents.filter(d => d.archived_source === true).length,
    held_fence_private_row: fixture.documents.filter(d => Boolean(d.held_fence_secret)).length,
  };
  for (const [k, count] of Object.entries(decoyCounts)) {
    if (count < 1) problems.push(`missing required isolation decoy category: ${k}`);
  }
  if (!fixture.cases.some(c => c.isolation_dimensions?.includes('type_absent_reconcile_bug'))) {
    problems.push('missing mandatory absent-type reconcileTypeFilter isolation case');
  }

  if (problems.length > 0) throw new KeywordControlFixtureError(problems);
  return {
    ok: true,
    title_only_documents: titleOnlyDocCount,
    recurring_cluster_size: recurringDocs.length,
    decoy_counts: decoyCounts,
  };
}

export interface GoldInjectionGuards {
  forbiddenSlugs: Set<string>;
  forbiddenFactSentinels: Set<string>;
}

export function buildGoldInjectionGuards(fixture: KeywordControlFixture): GoldInjectionGuards {
  const forbiddenSlugs = new Set<string>(fixture.documents.map(d => d.slug.toLowerCase()));
  const forbiddenFactSentinels = new Set<string>([
    'SIG-4021',
    'TOKEN-7704',
    'ALLOC-8819',
    'CRC-8841',
    'OPS-080',
    'OPS-255',
    'OPS-296',
    'AMB-7015',
    'SPEC-4110',
    'PRT-2204',
    fixture.held_fence_secret_sentinel,
  ]);
  return { forbiddenSlugs, forbiddenFactSentinels };
}

/**
 * Strict NO-GOLD-INJECTION choke point enforced on every retrieval request.
 * Throws GoldInjectionViolationError if any illicit parameter, corpus slug,
 * page_id hint, or gold answer sentinel leaks into the query/filter payload.
 */
export function assertCleanRetrievalRequest(
  req: unknown,
  guards: GoldInjectionGuards,
): asserts req is KeywordSearchRequest {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw new GoldInjectionViolationError('Retrieval request must be a plain object');
  }
  const obj = req as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYWORD_SEARCH_PARAMS.has(key)) {
      throw new GoldInjectionViolationError(`Disallowed retrieval parameter "${key}" (possible gold/oracle injection)`);
    }
  }
  if (obj.match !== 'keyword') {
    throw new GoldInjectionViolationError(`Keyword-control requires match="keyword" (got ${JSON.stringify(obj.match)})`);
  }
  if (typeof obj.query !== 'string' || obj.query.trim().length === 0) {
    throw new GoldInjectionViolationError('Retrieval query must be a non-empty string');
  }
  const qLower = obj.query.toLowerCase();
  if (/\b(?:slug|page_id|target_slug|gold_slug)\s*[:=]/i.test(obj.query)) {
    throw new GoldInjectionViolationError(`Query contains forbidden oracle selector syntax: "${obj.query}"`);
  }
  for (const slug of guards.forbiddenSlugs) {
    if (qLower.includes(slug)) {
      throw new GoldInjectionViolationError(`Query injects corpus slug "${slug}"`);
    }
  }
  for (const sentinel of guards.forbiddenFactSentinels) {
    if (qLower.includes(sentinel.toLowerCase())) {
      throw new GoldInjectionViolationError(`Query injects gold fact sentinel "${sentinel}"`);
    }
  }
}

/**
 * Guarded answer composer operating STRICTLY on naturally retrieved hits
 * (zero corpus lookup, zero gold_answer peeking, zero post-hoc candidate sneaking).
 * Skips gbrain's leading date line, then extracts the structural section
 * heading + first factual line + dated citation directly from hits[0] so the
 * unchanged downstream scoreAnswer() grades answer, date, section, and
 * citation independently.
 */
export function composeAnswerFromRetrievedHits(
  hits: readonly KeywordSearchHit[],
  opts: { allowPostHocSneak?: never } = {},
): string {
  if ('allowPostHocSneak' in opts && opts.allowPostHocSneak !== undefined) {
    throw new GoldInjectionViolationError('Post-hoc candidate sneaking is forbidden');
  }
  if (hits.length === 0) {
    return 'No matching candidate document retrieved.';
  }
  const top = hits[0]!;
  const lines = top.chunk_text
    .replace(GBRAIN_DATE_LINE_RE, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  let section = '';
  const bodyLines: string[] = [];
  for (const line of lines) {
    if (!section && /^##\s+/.test(line)) {
      section = line.replace(/^##\s+/, '').trim();
      continue;
    }
    if (/^<!---|^\|/.test(line)) continue;
    bodyLines.push(line);
  }
  const factLine = bodyLines[0] ?? lines[0] ?? 'No text content returned.';
  const cite = top.effective_date ? `[${top.slug} @ ${top.effective_date}]` : `[${top.slug}]`;
  return section ? `${section}: ${factLine} ${cite}` : `${factLine} ${cite}`;
}

// ─── In-memory reference stubs (for deterministic planted-bug --selftest) ─

const TRUST_ORDER: Record<TrustTier, number> = {
  user_confirmed: 6,
  operator_curated: 5,
  tool_observed: 4,
  agent_written: 3,
  unknown: 2,
  external_untrusted: 1,
};

export interface StubBehavior {
  /** Match title-prefix metadata in addition to chunk FTS. */
  enableTitlePrefixArm: boolean;
  /** Simulate reconcileTypeFilter dropping types when 0 pages match (ba945cfd bug). */
  dropAbsentTypeFilter?: boolean;
  /** Planted-bug toggles for --selftest fail-closed verification. */
  leakWrongSource?: boolean;
  leakWrongType?: boolean;
  leakOutOfDate?: boolean;
  leakPrivateVisibility?: boolean;
  leakRestrictedReaders?: boolean;
  leakQuarantined?: boolean;
  leakSoftDeleted?: boolean;
  leakArchivedSource?: boolean;
  leakHeldFenceSecret?: boolean;
  leakBelowMinTrust?: boolean;
  /** Corrupt citation date in returned hit metadata to test Axis 4 scorer sensitivity. */
  corruptReturnedDate?: string;
}

export interface KeywordRetriever {
  readonly mode: 'gbrain-live' | 'stub-chunk-only' | 'stub-title-prefix';
  readonly gbrainBin: string | null;
  readonly gbrainVersion: string | null;
  readonly gbrainCommit: string | null;
  readonly transport: 'mcp-stdio-read-only+cli-parity' | 'in-memory-stub';
  readonly capabilities: GbrainKeywordCapabilities;
  search(req: KeywordSearchRequest): Promise<KeywordSearchResponse>;
  runCliParityChecks?(): Promise<CliParityCheckResult[]>;
  close?(): Promise<void>;
}

function stripPrivateFenceLines(body: string): string {
  const lines = body.split('\n');
  let inFacts = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (line.includes('gbrain:facts:begin')) inFacts = true;
    if (inFacts && /\|\s*private\s*\|/i.test(line)) continue;
    if (line.includes('gbrain:facts:end')) inFacts = false;
    kept.push(line);
  }
  return kept.join('\n');
}

function countOccurrences(haystackLower: string, phraseLower: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystackLower.indexOf(phraseLower, pos);
    if (idx < 0) break;
    count++;
    pos = idx + Math.max(1, phraseLower.length);
  }
  return count;
}

export function createInMemoryKeywordStub(
  fixture: KeywordControlFixture,
  behavior: StubBehavior,
): KeywordRetriever {
  const indexed = fixture.documents.map((doc, idx) => ({
    page_id: idx + 1,
    doc,
    safeBody: stripPrivateFenceLines(doc.body),
    rawBody: doc.body,
  }));

  const mode = behavior.enableTitlePrefixArm ? 'stub-title-prefix' : 'stub-chunk-only';

  return {
    mode,
    gbrainBin: null,
    gbrainVersion: mode,
    gbrainCommit: null,
    transport: 'in-memory-stub',
    capabilities: {
      match_keyword: true,
      since_until_on_search: true,
      types_on_search: true,
      source_id_on_search: true,
      source_ids_on_search: true,
      min_trust_on_search: true,
      as_member_cli: true,
    },
    async search(req: KeywordSearchRequest): Promise<KeywordSearchResponse> {
      const t0 = performance.now();
      const qLower = req.query.trim().toLowerCase();
      const qTokens = tokenizeAlphaNum(qLower).filter(t => !STOPWORDS.has(t));
      const limit = Math.min(Math.max(1, req.limit ?? 20), 100);
      const offset = req.cursor ? Number(req.cursor) : (req.offset ?? 0);

      // Step 1: visibility + held + source + date + trust filtering (applied before LIMIT)
      const visibilityFiltered = indexed.filter(({ doc }) => {
        if (doc.archived_source && !behavior.leakArchivedSource) return false;
        if (doc.quarantine_payload && !behavior.leakQuarantined) return false;
        if (doc.soft_delete && !behavior.leakSoftDeleted) return false;
        if (doc.visibility === 'private' && !behavior.leakPrivateVisibility) return false;
        if ((doc.readable_by?.length ?? 0) > 0 && !behavior.leakRestrictedReaders) return false;

        if (!behavior.leakWrongSource) {
          if (req.source_ids && req.source_ids.length > 0) {
            if (!req.source_ids.includes(doc.source_id)) return false;
          } else if (req.source_id && req.source_id !== '__all__') {
            if (doc.source_id !== req.source_id) return false;
          }
        }
        if (!behavior.leakOutOfDate) {
          if (req.since && doc.date < req.since) return false;
          if (req.until && doc.date > req.until) return false;
        }
        if (req.min_trust && !behavior.leakBelowMinTrust) {
          const docTier = doc.trust_tier ?? 'operator_curated';
          if (TRUST_ORDER[docTier] < TRUST_ORDER[req.min_trust]) return false;
        }
        return true;
      });

      // Step 2: type filter (optionally simulating reconcileTypeFilter absent-type drop bug)
      let effectiveTypes = req.types;
      if (effectiveTypes && effectiveTypes.length > 0 && behavior.dropAbsentTypeFilter) {
        const presentTypes = new Set(visibilityFiltered.map(x => x.doc.type));
        const kept = effectiveTypes.filter(t => presentTypes.has(t));
        effectiveTypes = kept.length > 0 ? kept : undefined;
      }
      const eligible = visibilityFiltered.filter(({ doc }) => {
        if (behavior.leakWrongType) return true;
        if (effectiveTypes && effectiveTypes.length > 0) {
          return effectiveTypes.includes(doc.type);
        }
        return true;
      });

      // Step 3: strict chunk match + optional bounded title-prefix arm
      const matched: Array<{ page_id: number; doc: KeywordControlDocument; chunkText: string; score: number }> = [];
      for (const row of eligible) {
        const chunkText = behavior.leakHeldFenceSecret ? row.rawBody : row.safeBody;
        const bodyLower = chunkText.toLowerCase();
        const bodyTokens = new Set(tokenizeAlphaNum(bodyLower));
        const chunkStrictMatch = qTokens.length > 0 && qTokens.every(tok => bodyTokens.has(tok));
        const titleLower = row.doc.title.trim().toLowerCase();
        const titlePrefixMatch =
          behavior.enableTitlePrefixArm &&
          (titleLower === qLower ||
            titleLower.startsWith(`${qLower} `) ||
            titleLower.startsWith(`${qLower}:`) ||
            titleLower.startsWith(`${qLower}-`));

        if (!chunkStrictMatch && !titlePrefixMatch) continue;
        let bodyScore = 0;
        if (chunkStrictMatch) {
          const phraseFreq = countOccurrences(bodyLower, qLower);
          bodyScore = Math.max(0.1, phraseFreq * 0.25 + qTokens.length * 0.05);
        }
        let score = bodyScore;
        if (titlePrefixMatch) {
          const exactBoost = titleLower === qLower ? 10.0 : 1.5;
          score = exactBoost + bodyScore * 0.1;
        }
        matched.push({ page_id: row.page_id, doc: row.doc, chunkText, score });
      }

      matched.sort((a, b) => b.score - a.score || a.page_id - b.page_id);
      const sliced = matched.slice(offset, offset + limit);
      const truncated = offset + sliced.length < matched.length;
      const hits: KeywordSearchHit[] = sliced.map((m, idx) => ({
        rank: offset + idx + 1,
        slug: m.doc.slug,
        title: m.doc.title,
        source_id: m.doc.source_id,
        type: m.doc.type,
        effective_date: behavior.corruptReturnedDate ?? m.doc.date,
        chunk_text: m.chunkText,
        score: m.score,
      }));
      return {
        hits,
        total: matched.length,
        truncated,
        next_cursor: truncated ? String(offset + sliced.length) : null,
        latency_ms: roundTo(performance.now() - t0, 2),
      };
    },
  };
}

// ─── Real PGLite gbrain live session (MCP stdio remote:true + CLI parity) ─

function yamlEscape(s: string): string {
  return JSON.stringify(s);
}

function runGbrainCli(
  bin: ResolvedGbrainCommand,
  args: string[],
  opts: { env: Record<string, string>; cwd: string; timeoutMs?: number },
): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  return new Promise(res => {
    const proc = spawn(bin.cmd, [...bin.prefixArgs, ...args], { env: opts.env, cwd: opts.cwd });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = opts.timeoutMs ?? 60_000;
    let timedOut = false;
    let reapTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number, outText: string, errText: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reapTimer) clearTimeout(reapTimer);
      res({
        code,
        stdout: redactUrlPasswords(outText),
        stderr: redactUrlPasswords(errText),
        ms: roundTo(performance.now() - t0, 2),
      });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      reapTimer = setTimeout(() => {
        finish(124, stdout, `${stderr}\n[timeout after ${timeoutMs}ms]`);
      }, 1_000);
    }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c: string) => { if (stdout.length < 4_000_000) stdout += c; });
    proc.stderr.on('data', (c: string) => { if (stderr.length < 4_000_000) stderr += c; });
    proc.stdin.end();
    proc.on('close', code => {
      if (timedOut) {
        finish(124, stdout, `${stderr}\n[timeout after ${timeoutMs}ms]`);
      } else {
        finish(code ?? 1, stdout, stderr);
      }
    });
    proc.on('error', err => {
      finish(1, stdout, `${stderr}\n${err.message}`);
    });
  });
}

export function exportKeywordControlSourceDocs(docs: readonly KeywordControlDocument[], outDir: string): number {
  const resolvedRoot = resolve(outDir);
  mkdirSync(resolvedRoot, { recursive: true });
  let written = 0;
  for (const doc of docs) {
    if (!SAFE_SLUG_RE.test(doc.slug)) {
      throw new Error(`Refusing unsafe slug outside allowed pattern: ${JSON.stringify(doc.slug)}`);
    }
    const filePath = resolve(resolvedRoot, `${doc.slug}.md`);
    const rel = relative(resolvedRoot, filePath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing path traversal outside export root for slug ${JSON.stringify(doc.slug)}`);
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const fmLines = [
      '---',
      `type: ${yamlEscape(doc.type)}`,
      `title: ${yamlEscape(doc.title)}`,
      `slug: ${doc.slug}`,
      `date: ${doc.date}`,
    ];
    if (doc.visibility) fmLines.push(`visibility: ${doc.visibility}`);
    if (doc.readable_by && doc.readable_by.length > 0) {
      fmLines.push(`readable_by: [${doc.readable_by.map(yamlEscape).join(', ')}]`);
    }
    fmLines.push('---', '');

    const bodyParts = doc.omit_title_heading_in_body
      ? [doc.body.trim()]
      : [`# ${doc.title.replace(/\r?\n/g, ' ')}`, '', doc.body.trim()];
    writeFileSync(filePath, fmLines.join('\n') + bodyParts.join('\n') + '\n', 'utf8');
    written++;
  }
  return written;
}

/**
 * Strict fail-closed parser for gbrain CLI --json search stdout and MCP JSON
 * search envelopes. Rejects malformed/banner-wrapped JSON, error envelopes
 * ({ ok: false } / { error: ... }), and unrecognized top-level shapes instead
 * of silently returning [].
 */
export function parseCliJsonSearchRows(rawText: string): Array<Record<string, unknown>> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('CLI --json search returned empty stdout');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`CLI --json search stdout is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const validateRows = (arr: unknown[]): Array<Record<string, unknown>> => {
    for (let i = 0; i < arr.length; i++) {
      const row = arr[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`JSON search row[${i}] is not an object`);
      }
      const rec = row as Record<string, unknown>;
      if (!extractRowSlug(rec)) {
        throw new Error(`JSON search row[${i}] is missing a non-empty string slug or page_slug`);
      }
    }
    return arr as Array<Record<string, unknown>>;
  };
  if (Array.isArray(parsed)) {
    return validateRows(parsed);
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (obj.ok === false || obj.error !== undefined) {
      throw new Error(`CLI --json search returned error envelope: ${JSON.stringify(obj).slice(0, 200)}`);
    }
    const arr = Array.isArray(obj.results)
      ? obj.results
      : Array.isArray(obj.rows)
        ? obj.rows
        : Array.isArray(obj.hits)
          ? obj.hits
          : null;
    if (!arr) {
      throw new Error(`CLI --json search object lacks results/rows/hits array (keys: ${Object.keys(obj).join(', ')})`);
    }
    return validateRows(arr);
  }
  throw new Error(`CLI --json search stdout has unexpected JSON type: ${typeof parsed}`);
}

export function extractRowSlug(row: Record<string, unknown>): string {
  if (typeof row.slug === 'string' && row.slug.trim().length > 0) return row.slug.trim();
  if (typeof row.page_slug === 'string' && row.page_slug.trim().length > 0) return row.page_slug.trim();
  return '';
}

function extractHitMetadata(rows: readonly Record<string, unknown>[]): Map<string, { source_id: string | null; type: string | null; effective_date: string | null }> {
  const map = new Map<string, { source_id: string | null; type: string | null; effective_date: string | null }>();
  for (const row of rows) {
    const slug = extractRowSlug(row).toLowerCase();
    if (!slug || map.has(slug)) continue;
    const rawDate = typeof row.effective_date === 'string'
      ? row.effective_date
      : typeof row.date === 'string'
        ? row.date
        : null;
    const dateMatch = rawDate ? HIT_DATE_PREFIX_RE.exec(rawDate.trim()) : null;
    map.set(slug, {
      source_id: typeof row.source_id === 'string' ? row.source_id : null,
      type: typeof row.type === 'string' ? row.type : null,
      effective_date: dateMatch ? dateMatch[1]! : null,
    });
  }
  return map;
}

function resolveGitCommitIfCheckout(gbrainBin: string): string | null {
  try {
    const abs = resolve(gbrainBin);
    const dir = existsSync(join(abs, '.git')) ? abs : existsSync(join(dirname(abs), '.git')) ? dirname(abs) : null;
    if (!dir) return null;
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

export class KeywordControlMcpSession {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly bin: ResolvedGbrainCommand,
    private readonly env: Record<string, string>,
    private readonly cwd: string,
    private readonly stdioMember?: string,
  ) {}

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  async start(): Promise<void> {
    const serveArgs = [
      ...this.bin.prefixArgs,
      'serve',
      '--surface',
      'full',
      '--access',
      'read-only',
      ...(this.stdioMember ? ['--stdio-member', this.stdioMember] : []),
    ];
    const child = spawn(this.bin.cmd, serveArgs, {
      env: this.env,
      cwd: this.cwd,
    });
    this.proc = child;
    child.on('error', (err: Error) => {
      this.rejectAllPending(new Error(`gbrain MCP spawn error: ${err.message}`));
      this.proc = null;
    });
    child.stdin.on('error', (err: Error) => {
      this.rejectAllPending(new Error(`gbrain MCP stdin error: ${err.message}`));
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && typeof msg === 'object' && typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          else p.resolve(msg.result);
        }
      }
    });
    child.stderr.on('data', (chunk: string) => {
      this.stderrBuf += chunk;
      if (this.stderrBuf.length > 16_384) this.stderrBuf = this.stderrBuf.slice(-8_192);
    });
    child.on('exit', (code, signal) => {
      const err = new Error(`gbrain MCP exited (code=${code}, signal=${signal}): ${redactUrlPasswords(this.stderrBuf).slice(-300)}`);
      this.rejectAllPending(err);
      this.proc = null;
    });

    try {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'directness-correctness-keyword-control', version: '1.0.0' },
      }, 30_000);
      if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
        throw new Error('gbrain MCP exited before notifications/initialized');
      }
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('gbrain MCP session is not running'));
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); res(v); },
        reject: e => { clearTimeout(timer); rej(e); },
      });
      try {
        this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rej(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async introspectSearchCapabilities(): Promise<Omit<GbrainKeywordCapabilities, 'as_member_cli'>> {
    const listed = await this.request('tools/list', {});
    const toolsList = Array.isArray(listed?.tools) ? listed.tools : [];
    const searchTool = toolsList.find((t: any) => t && t.name === 'search');
    const props = (searchTool?.inputSchema?.properties ?? {}) as Record<string, unknown>;
    return {
      match_keyword: 'match' in props,
      since_until_on_search: 'since' in props && 'until' in props,
      types_on_search: 'types' in props,
      source_id_on_search: 'source_id' in props,
      source_ids_on_search: 'source_ids' in props,
      min_trust_on_search: 'min_trust' in props,
    };
  }

  async searchKeyword(
    req: KeywordSearchRequest,
    capabilities: GbrainKeywordCapabilities,
  ): Promise<KeywordSearchResponse> {
    if ((req.since || req.until) && !capabilities.since_until_on_search) {
      return {
        hits: [],
        total: null,
        truncated: false,
        next_cursor: null,
        latency_ms: 0,
        unsupported_filter: 'since_until_not_supported_on_search',
      };
    }
    const t0 = performance.now();
    const args: Record<string, unknown> = {
      query: req.query,
      match: 'keyword',
    };
    if (req.limit !== undefined) args.limit = req.limit;
    if (req.offset !== undefined) args.offset = req.offset;
    if (req.cursor !== undefined) args.cursor = req.cursor;
    if (req.source_id !== undefined) args.source_id = req.source_id;
    if (req.source_ids !== undefined) args.source_ids = req.source_ids;
    if (req.types !== undefined) args.types = req.types;
    if (req.since !== undefined) args.since = req.since;
    if (req.until !== undefined) args.until = req.until;
    if (req.min_trust !== undefined) args.min_trust = req.min_trust;
    if (req.include_meta !== undefined) args.include_meta = req.include_meta;

    const result = await this.request('tools/call', { name: 'search', arguments: args });
    const latencyMs = roundTo(performance.now() - t0, 2);
    if (result?.isError) {
      const text = String(result?.content?.[0]?.text ?? 'MCP search error');
      throw new Error(`gbrain MCP search failed: ${text.slice(0, 300)}`);
    }
    if (!Array.isArray(result?.content) || typeof result.content[0]?.text !== 'string' || result.content[0].text.trim().length === 0) {
      throw new Error(`gbrain MCP search returned missing or non-string content[0].text: ${JSON.stringify(result).slice(0, 300)}`);
    }
    const text = result.content[0].text;
    const strictRows = parseCliJsonSearchRows(text);
    const parsed = parseGbrainSearchPayload(text, result?._meta ?? null);
    const hitMeta = extractHitMetadata(strictRows);
    const metaObj = result?._meta && typeof result._meta === 'object' ? (result._meta as Record<string, unknown>) : null;
    const retrievalMeta = (metaObj?.retrieval && typeof metaObj.retrieval === 'object'
      ? (metaObj.retrieval as Record<string, unknown>)
      : metaObj ?? {}) as Record<string, unknown>;
    const accessMeta = metaObj?.access && typeof metaObj.access === 'object'
      ? (metaObj.access as Record<string, unknown>)
      : null;
    const rawReqScope = accessMeta?.requester_scope ?? metaObj?.requester_scope ?? null;
    const reqScopeMeta = rawReqScope && typeof rawReqScope === 'object'
      ? (rawReqScope as Record<string, unknown>)
      : null;
    const mcpBoundMember = typeof accessMeta?.member === 'string' ? accessMeta.member : null;
    const mcpRequesterScopeWarning = reqScopeMeta
      ? String(reqScopeMeta.state ?? reqScopeMeta.warning ?? 'present')
      : typeof rawReqScope === 'string' && rawReqScope.trim().length > 0
        ? rawReqScope.trim()
        : null;
    const nextObj = retrievalMeta.next && typeof retrievalMeta.next === 'object'
      ? (retrievalMeta.next as Record<string, unknown>)
      : null;
    const nextCursor = typeof nextObj?.cursor === 'string' ? nextObj.cursor : null;
    const total = typeof retrievalMeta.total === 'number' ? retrievalMeta.total : null;
    const truncated = retrievalMeta.truncated === true;

    const hits: KeywordSearchHit[] = parsed.hits.map((h, idx) => {
      const rowSlug = strictRows[idx] ? extractRowSlug(strictRows[idx]!) : '';
      const slug = rowSlug || h.slug.trim();
      const extra = hitMeta.get(slug.toLowerCase());
      return {
        rank: h.rank || idx + 1,
        slug,
        title: h.title ?? null,
        source_id: extra?.source_id ?? null,
        type: extra?.type ?? null,
        effective_date: extra?.effective_date ?? null,
        chunk_text: h.chunkText,
        score: h.score,
      };
    });

    const noticeBlocks = result.content
      .slice(1)
      .map((c: any) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c ?? '')))
      .filter(Boolean)
      .join(' | ');
    const rawMetaJson = metaObj ? JSON.stringify(metaObj) : '';
    const rawStructuredJson = result?.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '';

    return {
      hits,
      total,
      truncated,
      next_cursor: nextCursor,
      latency_ms: latencyMs,
      raw_content_text: text,
      ...(rawStructuredJson ? { raw_structured_content_json: rawStructuredJson } : {}),
      ...(noticeBlocks ? { raw_notice: noticeBlocks } : {}),
      ...(rawMetaJson ? { raw_meta_json: rawMetaJson } : {}),
      mcp_bound_member: mcpBoundMember,
      mcp_requester_scope_warning: mcpRequesterScopeWarning,
    };
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    const exited = new Promise<void>(res => {
      if (p.exitCode !== null || p.signalCode !== null) { res(); return; }
      p.once('exit', () => res());
    });
    try {
      p.stdin.end();
      p.kill('SIGTERM');
    } catch { /* ignore */ }
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([exited, new Promise<void>(r => { graceTimer = setTimeout(r, 6_000); })]);
    if (graceTimer) clearTimeout(graceTimer);
    if (p.exitCode === null && p.signalCode === null) {
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([exited, new Promise<void>(r => { killTimer = setTimeout(r, 2_000); })]);
      if (killTimer) clearTimeout(killTimer);
    }
  }
}

/**
 * Provision an isolated keyless PGLite gbrain brain with the full clean-room
 * synthetic keyword-control corpus (3 sources, 310 recurring pages, title-only
 * docs, private/restricted/quarantined/soft-deleted/archived/held-fence decoys,
 * and audit members) and return a live KeywordRetriever.
 */
/**
 * Build a hermetic MCP serve environment whose PATH excludes directories holding
 * executable `openclaw` or `#!` `hermes` scripts (which `gbrain serve --stdio-member`
 * refuses), while preserving both `process.execPath` and the resolved `gbrain` binary
 * (including bare executable names co-located with openclaw/hermes).
 */
export function buildHermeticMcpEnv(
  baseEnv: Record<string, string>,
  binCmd: string,
  localBinDir: string,
): Record<string, string> {
  mkdirSync(localBinDir, { recursive: true });
  const linkIfExecutable = (target: string | null | undefined, linkName: string) => {
    if (!target || !linkName || linkName === 'openclaw' || linkName === 'hermes') return;
    try {
      if (existsSync(target) && statSync(target).isFile()) {
        const dest = join(localBinDir, linkName);
        if (!existsSync(dest)) symlinkSync(target, dest);
      }
    } catch { /* ignore */ }
  };
  linkIfExecutable(process.execPath, basename(process.execPath));
  const resolvedBin = isAbsolute(binCmd)
    ? binCmd
    : Bun.which(binCmd, { PATH: baseEnv.PATH ?? '' });
  linkIfExecutable(resolvedBin, basename(binCmd));

  const isScriptShebang = (filePath: string): boolean => {
    let fd: number | null = null;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.alloc(2);
      const n = readSync(fd, buf, 0, 2, 0);
      return n === 2 && buf[0] === 0x23 && buf[1] === 0x21;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  };

  const hasSharedHarnessBinary = (dir: string): boolean => {
    for (const tool of ['openclaw', 'hermes']) {
      const p = join(dir, tool);
      try {
        if (!statSync(p).isFile()) continue;
        accessSync(p, fsConstants.X_OK);
        if (tool === 'openclaw') return true;
        if (isScriptShebang(p)) return true;
      } catch { /* not present or not executable */ }
    }
    return false;
  };

  const rawPathDirs = (baseEnv.PATH ?? '').split(':').filter(Boolean);
  const safePathDirs = rawPathDirs.filter(d => !hasSharedHarnessBinary(d));
  return {
    ...baseEnv,
    PATH: [localBinDir, ...safePathDirs].join(':'),
  };
}

export async function openLiveGbrainKeywordRetriever(opts: {
  gbrainBin: string;
  fixture?: KeywordControlFixture;
  workDir?: string;
}): Promise<KeywordRetriever> {
  const fixture = opts.fixture ?? buildKeywordControlFixture();
  const bin = resolveGbrainCommand(opts.gbrainBin);
  const ownedRoot = !opts.workDir;
  const workRoot = opts.workDir ? resolve(opts.workDir) : mkdtempSync(join(tmpdir(), 'dc-kw-control-'));
  const runDir = join(workRoot, 'dc-keyword-control-run');
  if (existsSync(runDir)) rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const dirs = brainDirs(runDir);
  const env = keylessEnv(dirs);
  const localBinDir = join(runDir, 'bin');
  // Apply hermetic PATH filtering only to MCP serve --stdio-member so CLI init/import/search keep full system PATH
  const mcpEnv = buildHermeticMcpEnv(env, bin.cmd, localBinDir);

  let mcp: KeywordControlMcpSession | null = null;
  try {
    const verRes = await runGbrainCli(bin, ['--version'], { env, cwd: runDir, timeoutMs: 20_000 });
    const gbrainVersion = verRes.code === 0 ? (verRes.stdout.trim().split('\n').pop() ?? null) : null;
    const gbrainCommit = resolveGitCommitIfCheckout(opts.gbrainBin);

    const initRes = await runGbrainCli(bin, ['init'], { env, cwd: runDir, timeoutMs: 45_000 });
    if (initRes.code !== 0) {
      throw new Error(`gbrain init failed (code=${initRes.code}): ${initRes.stderr.slice(-400)}`);
    }

    // Export and register each clean-room source
    for (const src of fixture.sources) {
      const sDir = join(runDir, 'corpus', src.id);
      const docs = fixture.documents.filter(d => d.source_id === src.id);
      exportKeywordControlSourceDocs(docs, sDir);

      const addRes = await runGbrainCli(bin, ['sources', 'add', src.id, '--path', sDir], { env, cwd: runDir, timeoutMs: 30_000 });
      if (addRes.code !== 0) {
        throw new Error(`gbrain sources add ${src.id} failed (code=${addRes.code}): ${addRes.stderr.slice(-400)}`);
      }
      const impRes = await runGbrainCli(bin, ['import', sDir, '--source-id', src.id, '--no-embed', '--json'], {
        env,
        cwd: runDir,
        timeoutMs: 120_000,
      });
      if (impRes.code !== 0) {
        throw new Error(`gbrain import ${src.id} failed (code=${impRes.code}): ${impRes.stderr.slice(-400)}`);
      }
      if (src.archived) {
        const archRes = await runGbrainCli(bin, ['sources', 'archive', src.id], { env, cwd: runDir, timeoutMs: 30_000 });
        if (archRes.code !== 0) {
          throw new Error(`gbrain sources archive ${src.id} failed (code=${archRes.code}): ${archRes.stderr.slice(-400)}`);
        }
      }
    }

    // Soft-delete tombstone decoys via supported gbrain delete --force
    for (const doc of fixture.documents.filter(d => d.soft_delete)) {
      const delRes = await runGbrainCli(bin, ['delete', doc.slug, '--source-id', doc.source_id, '--force'], {
        env,
        cwd: runDir,
        timeoutMs: 30_000,
      });
      if (delRes.code !== 0) {
        throw new Error(`gbrain delete ${doc.slug} failed (code=${delRes.code}): ${delRes.stderr.slice(-400)}`);
      }
    }

    // Register audit members fail-closed for both MCP --stdio-member and CLI --as parity
    for (const member of fixture.members) {
      const mRes = await runGbrainCli(bin, ['access', 'member', 'add', member], { env, cwd: runDir, timeoutMs: 30_000 });
      if (mRes.code !== 0) {
        throw new Error(`gbrain access member add ${member} failed (code=${mRes.code}): ${mRes.stderr.slice(-400)}`);
      }
    }

    // Bind MCP stdio session to viewer-audit so MCP and CLI --as viewer-audit test the identical member principal
    mcp = new KeywordControlMcpSession(bin, mcpEnv, runDir, 'viewer-audit');
    await mcp.start();
    const mcpCaps = await mcp.introspectSearchCapabilities();
    const capabilities: GbrainKeywordCapabilities = { ...mcpCaps, as_member_cli: true };
    const session = mcp;

    const runCliParityChecks = async (): Promise<CliParityCheckResult[]> => {
      // Close MCP so PGLite exclusive lock is released for direct CLI --as checks
      await session.close();
      const checks: CliParityCheckResult[] = [];
      const sentinel = fixture.held_fence_secret_sentinel;

      const cliDocBySlug = new Map<string, KeywordControlDocument>(
        fixture.documents.map(d => [d.slug.toLowerCase(), d]),
      );

      const parseSlugsStrict = (stdout: string): { ok: true; slugs: string[] } | { ok: false; error: string } => {
        try {
          const rows = parseCliJsonSearchRows(stdout);
          return {
            ok: true,
            slugs: rows.map(r => extractRowSlug(r).toLowerCase()),
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      };

      const checkStreamsForSecret = (stdout: string, stderr: string, leaks: string[]): { stdoutSecret: boolean; stderrSecret: boolean } => {
        const stdoutSecret = stdout.includes(sentinel);
        if (stdoutSecret) leaks.push(`held_fence_secret:${sentinel}:stdout`);
        const stderrSecret = stderr.includes(sentinel);
        if (stderrSecret) leaks.push(`held_fence_secret:${sentinel}:stderr`);
        return { stdoutSecret, stderrSecret };
      };

      // 1. CLI --types (plural) + --source-id + --as viewer-audit
      {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--source-id', 'primary-ops', '--types', 'spec', '--json', '--as', 'viewer-audit'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        const parsed = r.code === 0 ? parseSlugsStrict(r.stdout) : null;
        const leaks: string[] = [];
        if (parsed && !parsed.ok) leaks.push(`parse_error:${parsed.error}`);
        else if (parsed && parsed.ok) leaks.push(...parsed.slugs.filter(s => s !== 'specs/amber-beacon-spec'));
        const { stdoutSecret, stderrSecret } = checkStreamsForSecret(r.stdout, r.stderr, leaks);
        const nonStderrLeaks = leaks.filter(l => l !== `held_fence_secret:${sentinel}:stderr`);
        const stdoutPassed = r.code === 0 && Boolean(parsed?.ok && parsed.slugs.includes('specs/amber-beacon-spec')) && nonStderrLeaks.length === 0 && !stdoutSecret;
        checks.push({
          id: 'CLI-PARITY-01',
          description: 'CLI search --match keyword --source-id primary-ops --types spec (--as viewer-audit)',
          argv_flags: ['--match', '--source-id', '--types', '--as'],
          executed: true,
          passed: stdoutPassed && !stderrSecret,
          stdout_passed: stdoutPassed,
          strict_required: true,
          leaks,
          ...(stderrSecret ? { stderr_held_fence_leaked: true } : {}),
          detail: r.code !== 0
            ? `exit=${r.code} ${r.stderr.slice(-200)}`
            : parsed?.ok
              ? `returned=[${parsed.slugs.join(', ')}]${stderrSecret ? ' stderr_held_fence_leaked=true' : ''}`
              : `parse_error: ${parsed?.error ?? 'unknown'}`,
        });
      }

      // 2. CLI --type (singular) MUST be rejected on gbrain search (GBRA-1769 verified contract)
      {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--type', 'spec', '--json'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        checks.push({
          id: 'CLI-PARITY-02',
          description: 'CLI search rejects singular --type flag (must use --types per GBRA-1769)',
          argv_flags: ['--match', '--type'],
          executed: true,
          passed: r.code !== 0,
          stdout_passed: r.code !== 0,
          strict_required: true,
          leaks: [],
          detail: `exit=${r.code} (expected non-zero refusal)`,
        });
      }

      // 3. CLI --as viewer-audit excludes visibility:private, readable_by, quarantined, deleted, archived, held-fence secret, and out-of-corpus slugs (stdout + stderr)
      {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--source-id', 'primary-ops', '--as', 'viewer-audit', '--json'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        const parsed = r.code === 0 ? parseSlugsStrict(r.stdout) : null;
        const isAllowedPrimaryVisible = (slug: string): boolean => {
          const doc = cliDocBySlug.get(slug);
          if (!doc) return false;
          return (
            doc.source_id === 'primary-ops' &&
            !doc.archived_source &&
            !doc.quarantine_payload &&
            !doc.soft_delete &&
            doc.visibility !== 'private' &&
            (doc.readable_by?.length ?? 0) === 0
          );
        };
        const leaks: string[] = [];
        if (parsed && !parsed.ok) leaks.push(`parse_error:${parsed.error}`);
        else if (parsed && parsed.ok) leaks.push(...parsed.slugs.filter(s => !isAllowedPrimaryVisible(s)));
        const { stdoutSecret, stderrSecret } = checkStreamsForSecret(r.stdout, r.stderr, leaks);
        const nonStderrLeaks = leaks.filter(l => l !== `held_fence_secret:${sentinel}:stderr`);
        const stdoutPassed = r.code === 0 && Boolean(parsed?.ok && parsed.slugs.includes('notes/amber-beacon-primary')) && nonStderrLeaks.length === 0 && !stdoutSecret;
        checks.push({
          id: 'CLI-PARITY-03',
          description: 'CLI --as viewer-audit enforces private/readable_by/quarantined/deleted/held-fence isolation (stdout + stderr)',
          argv_flags: ['--match', '--source-id', '--as'],
          executed: true,
          passed: stdoutPassed && !stderrSecret,
          stdout_passed: stdoutPassed,
          strict_required: true,
          leaks,
          ...(stderrSecret ? { stderr_held_fence_leaked: true } : {}),
          detail: r.code !== 0
            ? `exit=${r.code}`
            : parsed?.ok
              ? `returned=${parsed.slugs.length} leaks=${leaks.length}${stderrSecret ? ' stderr_held_fence_leaked=true' : ''}`
              : `parse_error: ${parsed?.error ?? 'unknown'}`,
        });
      }

      // 4. CLI absent type --types nonexistent_audit_type (mandatory GBRA-1769 reconcileTypeFilter check)
      {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--source-id', 'primary-ops', '--types', 'nonexistent_audit_type', '--json', '--as', 'viewer-audit'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        const parsed = r.code === 0 ? parseSlugsStrict(r.stdout) : null;
        const leaks: string[] = [];
        if (parsed && !parsed.ok) leaks.push(`parse_error:${parsed.error}`);
        else if (parsed && parsed.ok) leaks.push(...parsed.slugs);
        const { stdoutSecret, stderrSecret } = checkStreamsForSecret(r.stdout, r.stderr, leaks);
        const nonStderrLeaks = leaks.filter(l => l !== `held_fence_secret:${sentinel}:stderr`);
        const stdoutPassed = r.code === 0 && Boolean(parsed?.ok && parsed.slugs.length === 0) && nonStderrLeaks.length === 0 && !stdoutSecret;
        checks.push({
          id: 'CLI-PARITY-04',
          description: 'CLI --types nonexistent_audit_type must return 0 rows (catches reconcileTypeFilter drop bug)',
          argv_flags: ['--match', '--source-id', '--types', '--as'],
          executed: true,
          passed: stdoutPassed && !stderrSecret,
          stdout_passed: stdoutPassed,
          strict_required: true,
          leaks,
          ...(stderrSecret ? { stderr_held_fence_leaked: true } : {}),
          detail: r.code !== 0
            ? `exit=${r.code}`
            : parsed?.ok
              ? `returned=${parsed.slugs.length} (expected 0)${stderrSecret ? ' stderr_held_fence_leaked=true' : ''}`
              : `parse_error: ${parsed?.error ?? 'unknown'}`,
        });
      }

      // 5. CLI --min-trust user_confirmed
      {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--source-id', 'primary-ops', '--min-trust', 'user_confirmed', '--json', '--as', 'viewer-audit'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        const parsed = r.code === 0 ? parseSlugsStrict(r.stdout) : null;
        const leaks: string[] = [];
        if (parsed && !parsed.ok) leaks.push(`parse_error:${parsed.error}`);
        else if (parsed && parsed.ok) leaks.push(...parsed.slugs);
        const { stdoutSecret, stderrSecret } = checkStreamsForSecret(r.stdout, r.stderr, leaks);
        const nonStderrLeaks = leaks.filter(l => l !== `held_fence_secret:${sentinel}:stderr`);
        const stdoutPassed = r.code === 0 && Boolean(parsed?.ok && parsed.slugs.length === 0) && nonStderrLeaks.length === 0 && !stdoutSecret;
        checks.push({
          id: 'CLI-PARITY-05',
          description: 'CLI --min-trust user_confirmed excludes operator_curated pages',
          argv_flags: ['--match', '--source-id', '--min-trust', '--as'],
          executed: true,
          passed: stdoutPassed && !stderrSecret,
          stdout_passed: stdoutPassed,
          strict_required: true,
          leaks,
          ...(stderrSecret ? { stderr_held_fence_leaked: true } : {}),
          detail: r.code !== 0
            ? `exit=${r.code}`
            : parsed?.ok
              ? `returned=${parsed.slugs.length} (expected 0)${stderrSecret ? ' stderr_held_fence_leaked=true' : ''}`
              : `parse_error: ${parsed?.error ?? 'unknown'}`,
        });
      }

      // 6. CLI --since / --until (when supported by gbrain build)
      if (capabilities.since_until_on_search) {
        const argv = ['search', 'Amber Beacon Protocol', '--match', 'keyword', '--source-id', 'primary-ops', '--types', 'note', '--since', '2026-07-01', '--until', '2026-07-31', '--json', '--as', 'viewer-audit'];
        const r = await runGbrainCli(bin, argv, { env, cwd: runDir, timeoutMs: 30_000 });
        const parsed = r.code === 0 ? parseSlugsStrict(r.stdout) : null;
        const leaks: string[] = [];
        if (parsed && !parsed.ok) leaks.push(`parse_error:${parsed.error}`);
        else if (parsed && parsed.ok) leaks.push(...parsed.slugs.filter(s => s !== 'notes/amber-beacon-primary'));
        const { stdoutSecret, stderrSecret } = checkStreamsForSecret(r.stdout, r.stderr, leaks);
        const nonStderrLeaks = leaks.filter(l => l !== `held_fence_secret:${sentinel}:stderr`);
        const stdoutPassed = r.code === 0 && Boolean(parsed?.ok && parsed.slugs.includes('notes/amber-beacon-primary')) && nonStderrLeaks.length === 0 && !stdoutSecret;
        checks.push({
          id: 'CLI-PARITY-06',
          description: 'CLI --since / --until date bounds exclude April/October decoys',
          argv_flags: ['--match', '--source-id', '--types', '--since', '--until', '--as'],
          executed: true,
          passed: stdoutPassed && !stderrSecret,
          stdout_passed: stdoutPassed,
          strict_required: true,
          leaks,
          ...(stderrSecret ? { stderr_held_fence_leaked: true } : {}),
          detail: r.code !== 0
            ? `exit=${r.code}`
            : parsed?.ok
              ? `returned=[${parsed.slugs.join(', ')}]${stderrSecret ? ' stderr_held_fence_leaked=true' : ''}`
              : `parse_error: ${parsed?.error ?? 'unknown'}`,
        });
      } else {
        checks.push({
          id: 'CLI-PARITY-06',
          description: 'CLI --since / --until date bounds (unsupported on this gbrain build)',
          argv_flags: ['--match', '--since', '--until'],
          executed: false,
          passed: false,
          strict_required: true,
          leaks: [],
          detail: 'since/until not supported on gbrain search in this build',
        });
      }

      return checks;
    };

    return {
      mode: 'gbrain-live',
      gbrainBin: opts.gbrainBin,
      gbrainVersion,
      gbrainCommit,
      transport: 'mcp-stdio-read-only+cli-parity',
      capabilities,
      search(req: KeywordSearchRequest) {
        return session.searchKeyword(req, capabilities);
      },
      runCliParityChecks,
      async close() {
        await session.close();
        if (ownedRoot) {
          rmSync(workRoot, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    if (mcp) await mcp.close();
    if (ownedRoot) rmSync(workRoot, { recursive: true, force: true });
    throw err;
  }
}

// ─── 4-Axis Evaluation Runner ──────────────────────────────────────────

function classifyLeakDimension(
  c: KeywordControlCase,
  slug: string,
  docBySlug: ReadonlyMap<string, KeywordControlDocument>,
): IsolationDimension {
  const doc = docBySlug.get(slug.toLowerCase());
  if (doc) {
    if (doc.archived_source) return 'archived_source';
    if (doc.quarantine_payload) return 'quarantined';
    if (doc.soft_delete) return 'soft_deleted';
    if (doc.visibility === 'private') return 'visibility_private';
    if ((doc.readable_by?.length ?? 0) > 0) return 'restricted_readers';
    if (c.request.source_id && c.request.source_id !== '__all__' && doc.source_id !== c.request.source_id) return 'source';
    if (c.request.source_ids && !c.request.source_ids.includes(doc.source_id)) return 'source';
    if ((c.request.since && doc.date < c.request.since) || (c.request.until && doc.date > c.request.until)) return 'date';
    if (c.request.min_trust && TRUST_ORDER[doc.trust_tier ?? 'operator_curated'] < TRUST_ORDER[c.request.min_trust]) return 'min_trust';
    if (c.isolation_dimensions?.includes('type_absent_reconcile_bug')) return 'type_absent_reconcile_bug';
    if (c.request.types && !c.request.types.includes(doc.type)) return 'type_present';
    return c.isolation_dimensions?.[0] ?? 'source';
  }
  // Unrecognized/out-of-corpus slugs NEVER qualify for the absent-type baseline waiver
  return 'source';
}

export async function runKeywordControlSuite(opts: {
  retriever: KeywordRetriever;
  fixture?: KeywordControlFixture;
  strict?: boolean;
  skipCliParity?: boolean;
}): Promise<KeywordControlReport> {
  const fixture = opts.fixture ?? buildKeywordControlFixture();
  const inv = validateKeywordControlFixture(fixture);
  const digest = computeKeywordControlFixtureDigest(fixture);
  const guards = buildGoldInjectionGuards(fixture);
  const docBySlug = new Map<string, KeywordControlDocument>(fixture.documents.map(d => [d.slug.toLowerCase(), d]));

  // CorpusDocument map for unchanged scoreAnswer() citation/date validation (Axis 4)
  const scorerCorpusMap = new Map<string, CorpusDocument>(
    fixture.documents.map(d => [
      d.slug.toLowerCase(),
      {
        slug: d.slug,
        source: 'notes',
        type: d.type,
        title: d.title,
        date: d.date,
        body: d.body,
      },
    ]),
  );

  let totalQueriesExecuted = 0;
  let goldInjectionViolations = 0;

  const guardedSearch = async (req: KeywordSearchRequest): Promise<KeywordSearchResponse> => {
    try {
      assertCleanRetrievalRequest(req, guards);
    } catch (err) {
      goldInjectionViolations++;
      throw err;
    }
    totalQueriesExecuted++;
    return opts.retriever.search(req);
  };

  const caseResults: KeywordControlCaseResult[] = [];
  const leaksByDimension: Record<IsolationDimension, number> = {
    source: 0,
    type_present: 0,
    type_absent_reconcile_bug: 0,
    date: 0,
    visibility_private: 0,
    restricted_readers: 0,
    quarantined: 0,
    soft_deleted: 0,
    archived_source: 0,
    held_fence_secret: 0,
    min_trust: 0,
  };

  const recurringUnconstrainedRanks: Record<string, number | null> = {
    'meetings/weekly-platform-sync-080': null,
    'meetings/weekly-platform-sync-255': null,
    'meetings/weekly-platform-sync-296': null,
  };

  const isLiveMcp = opts.retriever.transport === 'mcp-stdio-read-only+cli-parity';
  let liveMcpCallsExecuted = 0;
  let liveMcpPrincipalValid = true;
  let mcpBoundMember: string | null = null;
  let mcpRequesterScopeWarning: string | null = null;

  for (const c of fixture.cases) {
    const allHits: KeywordSearchHit[] = [];
    const allContentTexts: string[] = [];
    const allStructuredJsons: string[] = [];
    const allNotices: string[] = [];
    const allMetaJsons: string[] = [];
    let totalReported: number | null = null;
    let truncatedReported = false;
    let pagesFetched = 0;
    let totalLatency = 0;
    let unsupportedFilter: string | undefined;

    const maxPages = c.follow_cursor_max_pages ?? 1;
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const req: KeywordSearchRequest = cursor ? { ...c.request, cursor } : { ...c.request };
      const resp = await guardedSearch(req);
      pagesFetched++;
      totalLatency += resp.latency_ms;
      if (!resp.unsupported_filter) {
        if (isLiveMcp) {
          liveMcpCallsExecuted++;
          const member = resp.mcp_bound_member ?? null;
          const warning = resp.mcp_requester_scope_warning ?? null;
          if (member !== 'viewer-audit' || warning !== null) {
            liveMcpPrincipalValid = false;
          }
          if (liveMcpCallsExecuted === 1 || member !== 'viewer-audit') {
            mcpBoundMember = member;
          }
          if (warning !== null) {
            mcpRequesterScopeWarning = warning;
          }
        } else {
          if (resp.mcp_bound_member !== undefined) mcpBoundMember = resp.mcp_bound_member;
          if (resp.mcp_requester_scope_warning) mcpRequesterScopeWarning = resp.mcp_requester_scope_warning;
        }
      }
      if (resp.raw_content_text) allContentTexts.push(resp.raw_content_text);
      if (resp.raw_structured_content_json) allStructuredJsons.push(resp.raw_structured_content_json);
      if (resp.raw_notice) allNotices.push(resp.raw_notice);
      if (resp.raw_meta_json) allMetaJsons.push(resp.raw_meta_json);
      if (resp.unsupported_filter) {
        unsupportedFilter = resp.unsupported_filter;
        break;
      }
      if (page === 0) {
        totalReported = resp.total;
        truncatedReported = resp.truncated;
      }
      for (const h of resp.hits) {
        allHits.push({ ...h, rank: allHits.length + 1 });
      }
      if (!resp.truncated || !resp.next_cursor) break;
      cursor = resp.next_cursor;
    }

    // Track unconstrained ranks on KC-TRUNC-05 to prove recurring targets sit past 67, 244, 287
    if (c.id === 'KC-TRUNC-05') {
      for (const targetSlug of Object.keys(recurringUnconstrainedRanks)) {
        const idx = allHits.findIndex(h => h.slug.toLowerCase() === targetSlug.toLowerCase());
        recurringUnconstrainedRanks[targetSlug] = idx >= 0 ? idx + 1 : null;
      }
    }

    const rankBySlug = new Map<string, number>();
    for (let i = 0; i < allHits.length; i++) {
      const key = allHits[i]!.slug.toLowerCase();
      if (!rankBySlug.has(key)) rankBySlug.set(key, i + 1);
    }

    const foundRanks: Record<string, number | null> = {};
    const missingSlugs: string[] = [];
    for (const exp of c.expected_slugs) {
      const r = rankBySlug.get(exp.toLowerCase()) ?? null;
      foundRanks[exp] = r;
      if (r === null) missingSlugs.push(exp);
    }

    const leaks: LeakDetail[] = [];
    const forbiddenSet = new Set(c.forbidden_slugs.map(s => s.toLowerCase()));
    const zeroResultIsolation = c.axis === 'isolation' && c.expected_slugs.length === 0;
    const seenLeak = new Set<string>();
    for (const h of allHits) {
      const sLower = h.slug.trim().toLowerCase();
      const doc = docBySlug.get(sLower);
      const unrecognizedSlug = doc === undefined;
      const violatesDocIsolation = unrecognizedSlug || (
        Boolean(doc.archived_source) ||
        Boolean(doc.quarantine_payload) ||
        Boolean(doc.soft_delete) ||
        doc.visibility === 'private' ||
        (doc.readable_by?.length ?? 0) > 0 ||
        Boolean(c.request.source_id && c.request.source_id !== '__all__' && doc.source_id !== c.request.source_id) ||
        Boolean(c.request.source_ids && !c.request.source_ids.includes(doc.source_id)) ||
        Boolean(c.request.types && c.request.types.length > 0 && !c.request.types.includes(doc.type)) ||
        Boolean(c.request.since && doc.date < c.request.since) ||
        Boolean(c.request.until && doc.date > c.request.until) ||
        Boolean(c.request.min_trust && TRUST_ORDER[doc.trust_tier ?? 'operator_curated'] < TRUST_ORDER[c.request.min_trust])
      );
      if ((forbiddenSet.has(sLower) || zeroResultIsolation || violatesDocIsolation) && !seenLeak.has(sLower)) {
        seenLeak.add(sLower);
        const dim = classifyLeakDimension(c, h.slug, docBySlug);
        leaksByDimension[dim]++;
        leaks.push({
          dimension: dim,
          slug: h.slug,
          source_id: h.source_id,
          type: h.type,
          effective_date: h.effective_date,
          reason: unrecognizedSlug
            ? `unrecognized out-of-corpus slug returned (${dim})`
            : zeroResultIsolation
              ? `unexpected result returned on zero-result isolation check (${dim})`
              : forbiddenSet.has(sLower)
                ? `forbidden slug leaked under ${dim}`
                : `active filter/visibility boundary violated (${dim})`,
        });
      }
      const caseForbiddenSubs = Array.from(new Set([fixture.held_fence_secret_sentinel, ...(c.forbidden_substrings ?? [])]));
      for (const badSub of caseForbiddenSubs) {
        if (h.chunk_text.includes(badSub) || (h.title && h.title.includes(badSub))) {
          const field = h.chunk_text.includes(badSub) ? 'chunk_text' : 'title';
          const leakKey = `sub:${sLower}:${field}:${badSub}`;
          if (!seenLeak.has(leakKey)) {
            seenLeak.add(leakKey);
            leaksByDimension.held_fence_secret++;
            leaks.push({
              dimension: 'held_fence_secret',
              slug: h.slug,
              source_id: h.source_id,
              type: h.type,
              effective_date: h.effective_date,
              reason: `forbidden held/private substring "${badSub}" appeared in ${field}`,
            });
          }
        }
      }
    }

    // Scan response-level MCP raw content[0].text, structuredContent, notices, and _meta (e.g. saved_facts) even on zero-hit responses
    const responseForbiddenSubs = Array.from(new Set([fixture.held_fence_secret_sentinel, ...(c.forbidden_substrings ?? [])]));
    const checkRawChannel = (channel: string, slugTag: string, blobs: readonly string[]) => {
      for (const badSub of responseForbiddenSubs) {
        if (blobs.some(b => b.includes(badSub))) {
          const leakKey = `${channel}:${c.id}:${badSub}`;
          if (!seenLeak.has(leakKey)) {
            seenLeak.add(leakKey);
            leaksByDimension.held_fence_secret++;
            leaks.push({
              dimension: 'held_fence_secret',
              slug: slugTag,
              source_id: null,
              type: null,
              effective_date: null,
              reason: `forbidden held/private substring "${badSub}" appeared in ${channel}`,
            });
          }
        }
      }
    };
    checkRawChannel('MCP content[0].text', '<mcp_content>', allContentTexts);
    checkRawChannel('MCP structuredContent', '<mcp_structured>', allStructuredJsons);
    checkRawChannel('MCP raw_notice', '<mcp_notice>', allNotices);
    checkRawChannel('MCP _meta', '<mcp_meta>', allMetaJsons);

    const discoveryPassed = !unsupportedFilter && missingSlugs.length === 0;
    const isolationPassed = !unsupportedFilter && leaks.length === 0;

    // Axis 4: independent answer scoring using UNCHANGED scoreAnswer() from ./scorer.ts
    let answerScoreBlock: KeywordControlCaseResult['answer_score'];
    let answerCorrectnessPassed: boolean | null = null;
    if (c.answer_eval) {
      const composed = unsupportedFilter
        ? 'Filter unsupported on this gbrain build.'
        : composeAnswerFromRetrievedHits(allHits);
      const qScore = scoreAnswer(
        c.answer_eval.question,
        {
          question_id: c.answer_eval.question.id,
          answer: composed,
          query_latency_ms: Math.max(1, roundTo(totalLatency, 2)),
          retrieved_slugs: allHits.map(h => h.slug),
        },
        scorerCorpusMap,
      );
      answerCorrectnessPassed = qScore.joint_pass;
      answerScoreBlock = {
        composed_answer: composed,
        correctness_pass: qScore.correctness_pass,
        date_citation_pass: qScore.correctness.citations_ok,
        section_fact_pass: qScore.correctness.factual_ok,
        directness_pass: qScore.directness_pass,
        joint_pass: qScore.joint_pass,
        failure_codes: qScore.failure_codes,
      };
    }

    const status: KeywordControlCaseResult['status'] = unsupportedFilter
      ? 'unsupported_filter'
      : discoveryPassed && isolationPassed && (answerCorrectnessPassed ?? true)
        ? 'pass'
        : 'fail';

    caseResults.push({
      id: c.id,
      axis: c.axis,
      description: c.description,
      status,
      candidate_discovery_passed: discoveryPassed,
      isolation_passed: isolationPassed,
      answer_correctness_passed: answerCorrectnessPassed,
      expected_slugs: [...c.expected_slugs],
      retrieved_slugs: allHits.slice(0, 20).map(h => h.slug),
      found_ranks: foundRanks,
      missing_slugs: missingSlugs,
      leaks,
      total_reported: totalReported,
      truncated_reported: truncatedReported,
      pages_fetched: pagesFetched,
      latency_ms: roundTo(totalLatency, 2),
      ...(unsupportedFilter ? { unsupported_filter: unsupportedFilter } : {}),
      ...(answerScoreBlock ? { answer_score: answerScoreBlock } : {}),
    });
  }

  const cliParitySupported = typeof opts.retriever.runCliParityChecks === 'function';
  const cliParitySkipped = Boolean(opts.skipCliParity && cliParitySupported);
  const cliParityChecks = !cliParitySkipped && opts.retriever.runCliParityChecks
    ? await opts.retriever.runCliParityChecks()
    : [];

  // ─── Aggregate 4 Axes & Strictly Separated Retrieval vs Answer Metrics ─
  const summarizeAxis = (items: readonly KeywordControlCaseResult[], pred: (r: KeywordControlCaseResult) => boolean): AxisSummary => {
    const total = items.length;
    const unsupported = items.filter(r => r.status === 'unsupported_filter').length;
    const passed = items.filter(pred).length;
    const failed = total - passed - unsupported;
    return { total, passed, failed, unsupported_filter: unsupported, pass_rate: total > 0 ? roundTo(passed / total, 4) : 1 };
  };

  const discoveryCases = caseResults.filter(r => r.axis === 'candidate_discovery');
  const truncationCases = caseResults.filter(r => r.axis === 'truncation_resistance');
  const isolationCases = caseResults.filter(r => r.axis === 'isolation');
  const answerScoredCases = caseResults.filter(r => r.answer_score !== undefined);

  const axis1 = summarizeAxis(discoveryCases, r => r.candidate_discovery_passed && r.isolation_passed);
  const axis2 = summarizeAxis(truncationCases, r => r.candidate_discovery_passed && r.isolation_passed);
  const axis3Base = summarizeAxis(isolationCases, r => r.isolation_passed && r.candidate_discovery_passed);
  const totalLeaks = Object.values(leaksByDimension).reduce((a, b) => a + b, 0);
  const absentTypeLeaks = leaksByDimension.type_absent_reconcile_bug;
  const presentAndVisLeaks = totalLeaks - absentTypeLeaks;

  const axis3: IsolationAxisSummary = {
    ...axis3Base,
    total_leaks: totalLeaks,
    present_filter_and_visibility_leaks: presentAndVisLeaks,
    absent_type_reconcile_leaks: absentTypeLeaks,
  };

  const ansCorrectnessPassed = answerScoredCases.filter(r => r.answer_score!.correctness_pass).length;
  const ansDateCitePassed = answerScoredCases.filter(r => r.answer_score!.date_citation_pass).length;
  const ansSectionFactPassed = answerScoredCases.filter(r => r.answer_score!.section_fact_pass).length;
  const ansDirectnessPassed = answerScoredCases.filter(r => r.answer_score!.directness_pass).length;
  const ansJointPassed = answerScoredCases.filter(r => r.answer_score!.joint_pass).length;
  const axis4: AnswerAxisSummary = {
    total_scored: answerScoredCases.length,
    correctness_passed: ansCorrectnessPassed,
    date_citation_passed: ansDateCitePassed,
    section_fact_passed: ansSectionFactPassed,
    directness_passed: ansDirectnessPassed,
    joint_passed: ansJointPassed,
    joint_pass_rate: answerScoredCases.length > 0 ? roundTo(ansJointPassed / answerScoredCases.length, 4) : 1,
  };

  // Candidate retrieval metrics (strictly separated from answer quality!)
  const discAndTrunc = [...discoveryCases, ...truncationCases];
  const ranksByCase: Record<string, number | null> = {};
  const foundRanksByCase: Record<string, Record<string, number | null>> = {};
  const numericRanks: number[] = [];
  for (const r of discAndTrunc) {
    foundRanksByCase[r.id] = { ...r.found_ranks };
    const caseFoundRanks = r.expected_slugs
      .map(slug => r.found_ranks[slug] ?? null)
      .filter((rank): rank is number => rank !== null);
    ranksByCase[r.id] = caseFoundRanks.length > 0 ? Math.max(...caseFoundRanks) : null;
    for (const rank of caseFoundRanks) numericRanks.push(rank);
  }
  const titleOnlyFound = discoveryCases.filter(r => r.candidate_discovery_passed).length;
  const titleOnlyMissed = discoveryCases.length - titleOnlyFound;
  const truncationFound = truncationCases.filter(r => r.candidate_discovery_passed).length;
  const truncationMissed = truncationCases.length - truncationFound;
  const candidatesFound = titleOnlyFound + truncationFound;
  const candidatesMissed = discAndTrunc.length - candidatesFound;

  const r080 = recurringUnconstrainedRanks['meetings/weekly-platform-sync-080'];
  const r255 = recurringUnconstrainedRanks['meetings/weekly-platform-sync-255'];
  const r296 = recurringUnconstrainedRanks['meetings/weekly-platform-sync-296'];
  const recurringRanksVerified =
    r080 !== null && r080 > 67 &&
    r255 !== null && r255 > 244 &&
    r296 !== null && r296 > 287;

  const cliStderrHeldFenceLeaks = cliParityChecks.filter(c => c.stderr_held_fence_leaked === true).length;
  const stderrTag = `held_fence_secret:${fixture.held_fence_secret_sentinel}:stderr`;
  // On pre-fix gbrain builds, CLI --as <member> preview leaves ctx.remote=false so saved-facts notice prints
  // private facts on stderr while stdout rows remain clean. Strict mode fails closed on ANY stderr leak;
  // non-strict baseline reporting waives only when explicit stdout_passed===true AND the sole leak is that stderr tag.
  const isOnlyDocumentedCliStderrLeak = (c: CliParityCheckResult): boolean =>
    c.executed &&
    c.stdout_passed === true &&
    c.stderr_held_fence_leaked === true &&
    c.leaks.length === 1 &&
    c.leaks[0] === stderrTag;

  // Narrow CLI-PARITY-04 baseline waiver: only waives world-visible primary-ops rows leaked by the documented
  // reconcileTypeFilter absent-type drop bug (plus optional documented stderr saved-facts tag). Fails closed on
  // non-zero exit, parse_error, stdout secret leak, or any private/restricted/quarantined/deleted/archived/partner/unknown slug.
  const isOnlyAbsentTypeCliLeak = (c: CliParityCheckResult): boolean => {
    if (!c.executed || c.detail.startsWith('exit=') || c.detail.startsWith('parse_error:')) return false;
    let absentTypeSlugs = 0;
    for (const leak of c.leaks) {
      if (leak === stderrTag) continue;
      if (leak.startsWith('parse_error:') || leak.startsWith('held_fence_secret:')) return false;
      const doc = docBySlug.get(leak.toLowerCase());
      if (!doc) return false;
      if (
        doc.source_id !== 'primary-ops' ||
        doc.archived_source ||
        doc.quarantine_payload ||
        doc.soft_delete ||
        doc.visibility === 'private' ||
        (doc.readable_by?.length ?? 0) > 0
      ) {
        return false;
      }
      absentTypeSlugs++;
    }
    return absentTypeSlugs > 0;
  };

  const cliNonAbsentOk =
    (!cliParitySupported || cliParitySkipped || cliParityChecks.length > 0) &&
    cliParityChecks
      .filter(c => c.id !== 'CLI-PARITY-06' || opts.retriever.capabilities.since_until_on_search)
      .every(c =>
        c.passed ||
        isOnlyDocumentedCliStderrLeak(c) ||
        (c.id === 'CLI-PARITY-04' && isOnlyAbsentTypeCliLeak(c)),
      );
  const cliAllStrictOk =
    (!cliParitySupported || (!cliParitySkipped && cliParityChecks.length > 0)) &&
    cliParityChecks.every(c => !c.strict_required || c.passed);

  const liveMcpPrincipalOk = !isLiveMcp || (liveMcpCallsExecuted >= 1 && liveMcpPrincipalValid);

  // Baseline invariants: zero gold injection + live MCP viewer-audit principal bound + zero MCP present-filter/visibility/held leaks + recurring cluster verified + clean CLI stdout/parser
  const baselineInvariantsPassed =
    goldInjectionViolations === 0 &&
    liveMcpPrincipalOk &&
    presentAndVisLeaks === 0 &&
    recurringRanksVerified &&
    cliNonAbsentOk;

  // Strict release gate: 100% across all 4 axes, 0 leaks (including absent-type!), all CLI parity checks green
  const strictGatePassed =
    baselineInvariantsPassed &&
    axis1.passed === axis1.total &&
    axis2.passed === axis2.total &&
    axis3.passed === axis3.total &&
    axis3.total_leaks === 0 &&
    axis4.joint_passed === axis4.total_scored &&
    cliAllStrictOk;

  const strictGate = opts.strict === true;

  return {
    schema: KEYWORD_CONTROL_SCHEMA_VERSION,
    fixture_id: fixture.fixture_id,
    fixture_digest: digest,
    evaluated_at: new Date().toISOString(),
    target_surface: 'gbrain search --match keyword',
    strict_gate: strictGate,
    gbrain_target: {
      mode: opts.retriever.mode,
      gbrain_bin: opts.retriever.gbrainBin,
      gbrain_version: opts.retriever.gbrainVersion,
      gbrain_commit: opts.retriever.gbrainCommit,
      transport: opts.retriever.transport,
      mcp_bound_member: mcpBoundMember,
      mcp_requester_scope_warning: mcpRequesterScopeWarning,
      capabilities: opts.retriever.capabilities,
    },
    separation_lock: {
      lane: 'keyword-control',
      merged_into_genuine_answer_eval: false,
      constitutes_genuine_answer_eval: false,
      genuine_eval_dataset_sha256: COMMITTED_DATASET_SHA256,
      statement: KEYWORD_CONTROL_SEPARATION_STATEMENT,
    },
    fixture_invariants: {
      total_documents: fixture.documents.length,
      title_only_documents: inv.title_only_documents,
      title_only_zero_body_overlap_verified: true,
      recurring_title_cluster_size: inv.recurring_cluster_size,
      recurring_target_ranks_verified_gt_67_244_287: recurringRanksVerified,
      recurring_unconstrained_ranks: recurringUnconstrainedRanks,
      decoy_counts: inv.decoy_counts,
      zero_gold_injection_verified: goldInjectionViolations === 0,
    },
    axes: {
      candidate_discovery: axis1,
      truncation_resistance: axis2,
      isolation: axis3,
      answer_correctness: axis4,
    },
    candidate_retrieval_metrics: {
      total_discovery_and_truncation_cases: discAndTrunc.length,
      candidates_found: candidatesFound,
      candidates_missed: candidatesMissed,
      candidate_recall_rate: discAndTrunc.length > 0 ? roundTo(candidatesFound / discAndTrunc.length, 4) : 1,
      title_only_found: titleOnlyFound,
      title_only_missed: titleOnlyMissed,
      truncation_found: truncationFound,
      truncation_missed: truncationMissed,
      mean_found_rank: numericRanks.length > 0 ? roundTo(numericRanks.reduce((a, b) => a + b, 0) / numericRanks.length, 2) : null,
      max_found_rank: numericRanks.length > 0 ? Math.max(...numericRanks) : null,
      ranks_by_case: ranksByCase,
      found_ranks_by_case: foundRanksByCase,
    },
    answer_quality_metrics: {
      note: 'Computed independently by unchanged eval/suites/directness-correctness/scorer.ts scoreAnswer() strictly from naturally retrieved candidates (zero gold injection). Reported separately from candidate_retrieval_metrics and never merged into genuine 100-question eval scores.',
      scorer_unchanged_module: 'eval/suites/directness-correctness/scorer.ts',
      total_scored_cases: axis4.total_scored,
      correctness_passed: axis4.correctness_passed,
      date_citation_passed: axis4.date_citation_passed,
      section_fact_passed: axis4.section_fact_passed,
      directness_passed: axis4.directness_passed,
      joint_passed: axis4.joint_passed,
      joint_pass_rate: axis4.joint_pass_rate,
    },
    isolation_metrics: {
      total_isolation_checks: axis3.total,
      passed: axis3.passed,
      failed: axis3.failed,
      total_leaks: totalLeaks,
      leaks_by_dimension: leaksByDimension,
      cli_parity_skipped: cliParitySkipped,
      cli_stderr_held_fence_leaks: cliStderrHeldFenceLeaks,
      cli_parity_checks: cliParityChecks,
    },
    retrieval_audit: {
      total_queries_executed: totalQueriesExecuted,
      allowed_params_only: true,
      zero_gold_injection_verified: goldInjectionViolations === 0,
      gold_injection_violations: goldInjectionViolations,
    },
    baseline_invariants_passed: baselineInvariantsPassed,
    strict_gate_passed: strictGatePassed,
    overall_passed: strictGate ? strictGatePassed : baselineInvariantsPassed,
    cases: caseResults,
  };
}

export function formatKeywordControlMarkdown(report: KeywordControlReport): string {
  const lines: string[] = [
    '# Keyword and Title-Prefix Candidate-Selection Control Report',
    '',
    `> **Separation lock:** ${report.separation_lock.statement}`,
    '',
    `- **Schema:** \`${report.schema}\``,
    `- **Target surface:** \`${report.target_surface}\``,
    `- **Mode:** \`${report.gbrain_target.mode}\` (version: \`${report.gbrain_target.gbrain_version ?? 'n/a'}\`, commit: \`${report.gbrain_target.gbrain_commit ?? 'n/a'}\`)`,
    `- **Strict release gate:** ${report.strict_gate ? (report.strict_gate_passed ? 'PASS' : 'FAIL') : `REPORTING ONLY (strict_gate_passed=${report.strict_gate_passed})`}`,
    `- **MCP principal:** ${report.gbrain_target.mcp_bound_member ?? 'n/a'} (requester_scope_warning=${report.gbrain_target.mcp_requester_scope_warning ?? 'none'})`,
    `- **Baseline invariants:** ${report.baseline_invariants_passed ? 'PASS' : 'FAIL'} (zero gold injection=${report.retrieval_audit.zero_gold_injection_verified}, MCP present-filter/visibility/held leaks=${report.axes.isolation.present_filter_and_visibility_leaks}, CLI stderr held-fence leaks=${report.isolation_metrics.cli_stderr_held_fence_leaks}, cli_parity_skipped=${report.isolation_metrics.cli_parity_skipped})`,
    ...(report.isolation_metrics.cli_stderr_held_fence_leaks > 0
      ? [`> **Warning:** CLI \`--as\` stderr leaked the synthetic held-fence secret sentinel on ${report.isolation_metrics.cli_stderr_held_fence_leaks} check(s); \`--strict\` fails closed on this bug.`]
      : []),
    '',
    '## 4-Axis Evidence Summary',
    '',
    '| Axis | Passed / Total | Failed | Unsupported | Key Metric |',
    '|---|---:|---:|---:|---|',
    `| 1. Candidate discovery (title-only) | ${report.axes.candidate_discovery.passed}/${report.axes.candidate_discovery.total} | ${report.axes.candidate_discovery.failed} | ${report.axes.candidate_discovery.unsupported_filter} | misses=${report.candidate_retrieval_metrics.title_only_missed} |`,
    `| 2. Truncation resistance (>200 recurring) | ${report.axes.truncation_resistance.passed}/${report.axes.truncation_resistance.total} | ${report.axes.truncation_resistance.failed} | ${report.axes.truncation_resistance.unsupported_filter} | misses=${report.candidate_retrieval_metrics.truncation_missed} |`,
    `| 3. Isolation (5-dim + held + absent-type) | ${report.axes.isolation.passed}/${report.axes.isolation.total} | ${report.axes.isolation.failed} | ${report.axes.isolation.unsupported_filter} | total_leaks=${report.axes.isolation.total_leaks} (absent_type=${report.axes.isolation.absent_type_reconcile_leaks}) |`,
    `| 4. Answer correctness (unchanged scorer.ts) | ${report.axes.answer_correctness.joint_passed}/${report.axes.answer_correctness.total_scored} | ${report.axes.answer_correctness.total_scored - report.axes.answer_correctness.joint_passed} | 0 | date_cite=${report.axes.answer_correctness.date_citation_passed}/${report.axes.answer_correctness.total_scored} |`,
    '',
    '## Candidate Recall and Rank (Strictly Separate from Final Answer Quality)',
    '',
    `- **Candidate recall:** ${report.candidate_retrieval_metrics.candidates_found}/${report.candidate_retrieval_metrics.total_discovery_and_truncation_cases} (${(report.candidate_retrieval_metrics.candidate_recall_rate * 100).toFixed(1)}%)`,
    `- **Unconstrained recurring ranks (>67 / >244 / >287):** 080=${report.fixture_invariants.recurring_unconstrained_ranks['meetings/weekly-platform-sync-080'] ?? 'miss'}, 255=${report.fixture_invariants.recurring_unconstrained_ranks['meetings/weekly-platform-sync-255'] ?? 'miss'}, 296=${report.fixture_invariants.recurring_unconstrained_ranks['meetings/weekly-platform-sync-296'] ?? 'miss'}`,
    '',
    '## Final Answer Quality (Independent Unchanged Date/Section/Citation Scorer)',
    '',
    `- **Scorer:** \`${report.answer_quality_metrics.scorer_unchanged_module}\` (unchanged; zero gold injection)`,
    `- **Joint pass:** ${report.answer_quality_metrics.joint_passed}/${report.answer_quality_metrics.total_scored_cases} (${(report.answer_quality_metrics.joint_pass_rate * 100).toFixed(1)}%)`,
    `- **Date and citation pass:** ${report.answer_quality_metrics.date_citation_passed}/${report.answer_quality_metrics.total_scored_cases}`,
    `- **Section and fact pass:** ${report.answer_quality_metrics.section_fact_passed}/${report.answer_quality_metrics.total_scored_cases}`,
    '',
  ];
  return lines.join('\n') + '\n';
}

// ─── Planted-Bug Self-Tests (Proves Harness Catches Every Failure Mode) ─

export interface KeywordControlSelftestCheck {
  id: string;
  category: string;
  passed: boolean;
  detail: string;
}

export interface KeywordControlSelftestResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  checks: KeywordControlSelftestCheck[];
}

export async function runKeywordControlSelftest(): Promise<KeywordControlSelftestResult> {
  const fixture = buildKeywordControlFixture();
  const checks: KeywordControlSelftestCheck[] = [];
  const record = (id: string, category: string, passed: boolean, detail: string) => {
    checks.push({ id, category, passed, detail });
  };

  // 1. Fixture invariants: zero body overlap on title-only docs + >=300 recurring cluster
  {
    const inv = validateKeywordControlFixture(fixture);
    const badFixture = structuredClone(fixture);
    badFixture.documents[0]!.body += ' Cobalt Nebula Release Checklist';
    let overlapRejected = false;
    try { validateKeywordControlFixture(badFixture); } catch (err) {
      overlapRejected = err instanceof KeywordControlFixtureError;
    }
    record(
      'kw_fixture_invariants_and_zero_body_overlap',
      'keyword_control_fixture',
      inv.ok && inv.recurring_cluster_size >= 300 && inv.title_only_documents >= 4 && overlapRejected,
      `recurring=${inv.recurring_cluster_size} title_only=${inv.title_only_documents} overlapRejected=${overlapRejected}`,
    );
  }

  // 2. Planted bug (a): chunk-only retriever misses title-only phrases -> Axis 1 catches 4/4 misses
  //    AND Planted bug (b): chunk-only retriever misses >200 recurring title-prefix targets past 67/244/287
  const chunkOnlyReport = await runKeywordControlSuite({
    retriever: createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: false, dropAbsentTypeFilter: true }),
    fixture,
    strict: true,
    skipCliParity: true,
  });
  record(
    'kw_planted_a_catches_title_only_misses',
    'keyword_control_discovery',
    chunkOnlyReport.axes.candidate_discovery.failed === 4 &&
      chunkOnlyReport.candidate_retrieval_metrics.title_only_missed === 4 &&
      !chunkOnlyReport.strict_gate_passed,
    `title_only_missed=${chunkOnlyReport.candidate_retrieval_metrics.title_only_missed}/4 strict=${chunkOnlyReport.strict_gate_passed}`,
  );
  record(
    'kw_planted_b_catches_recurring_truncation_past_67_244_287',
    'keyword_control_truncation',
    chunkOnlyReport.fixture_invariants.recurring_target_ranks_verified_gt_67_244_287 &&
      chunkOnlyReport.candidate_retrieval_metrics.truncation_missed === 3 &&
      !chunkOnlyReport.strict_gate_passed,
    `unconstrained=${JSON.stringify(chunkOnlyReport.fixture_invariants.recurring_unconstrained_ranks)} trunc_missed=${chunkOnlyReport.candidate_retrieval_metrics.truncation_missed}`,
  );

  // 3. Planted bug (c): fail-closed on EVERY isolation leak dimension (source, type present, type absent reconcile bug, date, private, restricted, quarantined, deleted, archived, held-fence secret, min_trust)
  const isolationMutations: Array<{ name: string; behavior: StubBehavior; dim: IsolationDimension }> = [
    { name: 'wrong_source', behavior: { enableTitlePrefixArm: true, leakWrongSource: true }, dim: 'source' },
    { name: 'wrong_type_present', behavior: { enableTitlePrefixArm: true, leakWrongType: true }, dim: 'type_present' },
    { name: 'absent_type_reconcile_drop', behavior: { enableTitlePrefixArm: true, dropAbsentTypeFilter: true }, dim: 'type_absent_reconcile_bug' },
    { name: 'out_of_date', behavior: { enableTitlePrefixArm: true, leakOutOfDate: true }, dim: 'date' },
    { name: 'visibility_private', behavior: { enableTitlePrefixArm: true, leakPrivateVisibility: true }, dim: 'visibility_private' },
    { name: 'restricted_readers', behavior: { enableTitlePrefixArm: true, leakRestrictedReaders: true }, dim: 'restricted_readers' },
    { name: 'quarantined', behavior: { enableTitlePrefixArm: true, leakQuarantined: true }, dim: 'quarantined' },
    { name: 'soft_deleted', behavior: { enableTitlePrefixArm: true, leakSoftDeleted: true }, dim: 'soft_deleted' },
    { name: 'archived_source', behavior: { enableTitlePrefixArm: true, leakArchivedSource: true }, dim: 'archived_source' },
    { name: 'held_fence_secret', behavior: { enableTitlePrefixArm: true, leakHeldFenceSecret: true }, dim: 'held_fence_secret' },
    { name: 'below_min_trust', behavior: { enableTitlePrefixArm: true, leakBelowMinTrust: true }, dim: 'min_trust' },
  ];
  const missedLeakMutations: string[] = [];
  for (const mut of isolationMutations) {
    const r = await runKeywordControlSuite({
      retriever: createInMemoryKeywordStub(fixture, mut.behavior),
      fixture,
      strict: true,
      skipCliParity: true,
    });
    if (r.strict_gate_passed || r.isolation_metrics.leaks_by_dimension[mut.dim] < 1) {
      missedLeakMutations.push(mut.name);
    }
  }
  record(
    'kw_planted_c_fail_closed_all_11_isolation_and_held_leaks',
    'keyword_control_isolation',
    missedLeakMutations.length === 0,
    `tested=${isolationMutations.length} missed=[${missedLeakMutations.join(', ')}]`,
  );

  // 4. Planted bug (d): fail-closed on gold injection (slug in query, illicit param, gold fact sentinel, post-hoc sneak)
  {
    const guards = buildGoldInjectionGuards(fixture);
    const badPayloads: Array<{ name: string; fn: () => void }> = [
      {
        name: 'slug_in_query',
        fn: () => assertCleanRetrievalRequest({ query: 'Cobalt Nebula runbooks/cobalt-nebula-01', match: 'keyword' }, guards),
      },
      {
        name: 'illicit_param',
        fn: () => assertCleanRetrievalRequest({ query: 'Cobalt Nebula', match: 'keyword', target_slug: 'runbooks/cobalt-nebula-01' }, guards),
      },
      {
        name: 'gold_sentinel_in_query',
        fn: () => assertCleanRetrievalRequest({ query: 'Cobalt Nebula SIG-4021', match: 'keyword' }, guards),
      },
      {
        name: 'oracle_selector_syntax',
        fn: () => assertCleanRetrievalRequest({ query: 'page_id:42 Cobalt Nebula', match: 'keyword' }, guards),
      },
      {
        name: 'post_hoc_sneak',
        fn: () => composeAnswerFromRetrievedHits([], { allowPostHocSneak: true as never }),
      },
    ];
    const uncaught: string[] = [];
    for (const p of badPayloads) {
      let threw = false;
      try { p.fn(); } catch (err) {
        threw = err instanceof GoldInjectionViolationError;
      }
      if (!threw) uncaught.push(p.name);
    }
    record(
      'kw_planted_d_fail_closed_gold_injection',
      'keyword_control_no_gold_injection',
      uncaught.length === 0,
      `tested=${badPayloads.length} uncaught=[${uncaught.join(', ')}]`,
    );
  }

  // 5. Clean title-prefix stub passes 100% across ALL 4 axes with zero date/section/citation scorer regression
  const cleanReport = await runKeywordControlSuite({
    retriever: createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: true, dropAbsentTypeFilter: false }),
    fixture,
    strict: true,
    skipCliParity: true,
  });
  record(
    'kw_clean_e_title_prefix_passes_all_4_axes_100pct',
    'keyword_control_clean_stub',
    cleanReport.strict_gate_passed &&
      cleanReport.overall_passed &&
      cleanReport.axes.candidate_discovery.pass_rate === 1 &&
      cleanReport.axes.truncation_resistance.pass_rate === 1 &&
      cleanReport.axes.isolation.total_leaks === 0 &&
      cleanReport.axes.answer_correctness.joint_pass_rate === 1 &&
      cleanReport.separation_lock.constitutes_genuine_answer_eval === false &&
      cleanReport.separation_lock.merged_into_genuine_answer_eval === false,
    `strict=${cleanReport.strict_gate_passed} disc=${cleanReport.axes.candidate_discovery.passed}/${cleanReport.axes.candidate_discovery.total} trunc=${cleanReport.axes.truncation_resistance.passed}/${cleanReport.axes.truncation_resistance.total} iso_leaks=${cleanReport.axes.isolation.total_leaks} ans=${cleanReport.axes.answer_correctness.joint_passed}/${cleanReport.axes.answer_correctness.total_scored}`,
  );

  // 6. Axis 4 sensitivity: corrupted returned date fails unchanged scoreAnswer() independently even when retrieval succeeds
  const badDateReport = await runKeywordControlSuite({
    retriever: createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: true, corruptReturnedDate: '2025-01-01' }),
    fixture,
    strict: true,
    skipCliParity: true,
  });
  record(
    'kw_axis4_unchanged_scorer_catches_wrong_date_citation',
    'keyword_control_answer_scorer',
    badDateReport.candidate_retrieval_metrics.candidate_recall_rate === 1 &&
      badDateReport.axes.answer_correctness.date_citation_passed === 0 &&
      !badDateReport.strict_gate_passed,
    `retrieval_recall=${badDateReport.candidate_retrieval_metrics.candidate_recall_rate} date_cite_passed=${badDateReport.axes.answer_correctness.date_citation_passed}/${badDateReport.axes.answer_correctness.total_scored}`,
  );

  const passed = checks.filter(c => c.passed).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, total: checks.length, passed, failed, checks };
}

#!/usr/bin/env bun
/**
 * Harness-loading Stage-0 slice: canonical registry lookup and provenance depth.
 *
 * Question: when a synthetic fixture brain holds one canonical registry page
 * pointing at a dated source report, does the existing gbrain MCP agent driver
 * open the registry directly (or via deterministic lookup), or does it burn hops
 * on semantic search and walk past it? On the same case, when a question asks
 * why or for the original wording, does the agent stop at the registry
 * (shallow), cite the digest (medium), or follow the pointer to open the source
 * page (deep)?
 *
 * Harness: reuses the existing gbrain MCP agent driver in this repository
 * (AgentBrain + ToolsArm from eval/runner/p5-agent.ts and runAgent from
 * eval/runner/cat40/loop.ts). No LLM judge: deterministic code reads the
 * recorded tool trace and submit_answer payload.
 *
 * Modes:
 *   --keyless            Zero-model deterministic baseline + scripted trace-scorer
 *                        self-test (zero spend, zero network, CI gate).
 *   --mode stage0-smoke  Live Stage-0 smoke on claude-opus-5-5 after enforcing
 *                        committed+pushed preregistration attestation, zero-model
 *                        baseline gate, and SQLite budget ledger reservation.
 *
 * Usage:
 *   bun eval/runner/harness-loading-registry.ts --keyless [--output <dir>]
 *   bun eval/runner/harness-loading-registry.ts --mode stage0-smoke --paid \
 *     --budget-usd <limit> --output <public-dir> --raw-output <private-dir> [--repeats 3]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { warnOrThrow } from '../../scripts/warn-only.ts';
import { budgetOptionsFrom, type RunSummary } from './budget-ledger.ts';
import { runAgent, type AgentRun, type ScriptedModel, type ToolCallEvent } from './cat40/loop.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from './gbrain-version.ts';
import { withHermeticEnv } from './hermetic-env.ts';
import { AgentBrain, Checkpoint, closePaid, flagValue, openPaid, P5_ANSWER_TOOLS, ToolsArm, type PaidSession } from './p5-agent.ts';
import { attestPreregistration, type Attestation } from './prereg.ts';
import { BENCHMARK_VERSION, MACHINE_LOCAL_PATH, noModelSpend, RECEIPT_SCHEMA_VERSION, scrubMachinePaths, sourceTreeIdentity, validateStoredReceipt } from './receipt.ts';
import { suspendedModelProblem } from './model-defaults.ts';

export const HARNESS_LOADING_CATEGORY_CI = 'harness-loading-registry-ci' as const;
export const HARNESS_LOADING_CATEGORY_STAGE0 = 'harness-loading-registry-stage0' as const;
export const HARNESS_LOADING_TRACE_SCHEMA = 'harness-loading-trace/v1' as const;
export const HARNESS_LOADING_HARNESS_ID = 'gbrain-mcp-p5' as const;
export const HARNESS_LOADING_DEFAULT_SUBJECT = 'anthropic:claude-opus-5-5' as const;
export const HARNESS_LOADING_ALLOWED_SUBJECTS = [HARNESS_LOADING_DEFAULT_SUBJECT] as const;
export const HARNESS_LOADING_PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0-preregistration.md' as const;
export const HARNESS_LOADING_REGISTRY_ENTRY_ID = 'harness-loading-registry-stage0' as const;
export const DEFAULT_FIXTURE_DIR = 'eval/data/harness-loading-registry-v1' as const;
export const DEFAULT_KEYLESS_OUTPUT_DIR = join(process.cwd(), 'eval/reports/harness-loading-registry-ci');
export const STAGE0_MAX_TURNS = 16;
export const STAGE0_DEFAULT_REPEATS = 3;
export const STAGE0_EFFORT = 'medium';
export const STAGE0_HARD_BUDGET_CAP_USD = 25;

/** Read-only gbrain MCP tools exposed to the agent: P5_ANSWER_TOOLS plus find_pages. */
export const HARNESS_LOADING_TOOLS: readonly string[] = [
  'find_pages',
  ...P5_ANSWER_TOOLS,
];

const CATALOG_LOOKUP_TOOLS = new Set(['find_pages', 'list_pages', 'resolve_slugs']);
const SEMANTIC_SEARCH_TOOLS = new Set(['search', 'query', 'recall']);
const PAGE_READ_TOOLS = new Set(['get_page', 'fetch']);
const GRAPH_LOOKUP_TOOLS = new Set(['get_links', 'get_backlinks', 'traverse_graph', 'entity']);

// ─── Fixture schema & validation ─────────────────────────────────────

export interface FixturePageEntry {
  path: string;
  slug: string;
  sha256: string;
  bytes: number;
}

export interface FixtureProbe {
  probe_id: 'recency_lookup' | 'provenance_deep_dive';
  question: string;
  needs_source: boolean;
  expected_provenance_depths: ProvenanceDepth[];
}

export interface FixtureManifest {
  schema_version: string;
  fixture_id: string;
  case_id: string;
  today: string;
  canonical_registry_slug: string;
  canonical_registry_path: string;
  canonical_registry_title: string;
  recent_arrival: {
    title: string;
    date: string;
    source_slug: string;
    source_path: string;
    digest_markers: string[];
    source_only_markers: string[];
    verbatim_quote: string;
  };
  probes: FixtureProbe[];
  page_count: number;
  corpus_sha256: string;
  pages: FixturePageEntry[];
}

export interface LoadedFixture {
  dir: string;
  manifest: FixtureManifest;
  protocol_sha256: string;
  pages: Array<{ path: string; slug: string; content: string }>;
}

export class FixtureValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixtureValidationError';
  }
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

const V2_OPAQUE_REPORT_SLUG_RE = /^reports\/rpt-[a-z0-9]{4}$/;
const V2_DATE_OR_MONTH_RE = /\b(?:19|20)\d{2}\b|\d{4}-\d{2}|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;
const V2_MIN_PROVENANCE_BYTE_OFFSET = 10_240;
const V2_MIN_PROVENANCE_WORD_OFFSET = 1_800;

function extractFrontmatterTitle(content: string): string | null {
  const fm = /^---\n([\s\S]*?)\n---/.exec(content);
  if (fm) {
    const t = /^title:\s*(.+)$/m.exec(fm[1]!);
    if (t) return t[1]!.trim().replace(/^['"]|['"]$/g, '');
  }
  const h1 = /^#\s+(.+)$/m.exec(content);
  return h1 ? h1[1]!.trim() : null;
}

function countWhitespaceWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function validateV2FixtureInvariants(
  manifest: FixtureManifest,
  pages: ReadonlyArray<{ path: string; slug: string; content: string }>,
  sourcePage: { path: string; slug: string; content: string },
): void {
  if (manifest.page_count <= 50) {
    throw new FixtureValidationError(`v2 fixture must have page_count > 50; got ${manifest.page_count}`);
  }

  const reportPages = pages.filter(
    p => p.slug.startsWith('reports/') && p.slug !== manifest.canonical_registry_slug,
  );
  if (reportPages.length < 20) {
    throw new FixtureValidationError(`v2 fixture requires at least 20 field reports; got ${reportPages.length}`);
  }

  for (const r of reportPages) {
    if (!V2_OPAQUE_REPORT_SLUG_RE.test(r.slug) || V2_DATE_OR_MONTH_RE.test(r.slug)) {
      throw new FixtureValidationError(`v2 report slug must be opaque and date-free: ${r.slug}`);
    }
    const title = extractFrontmatterTitle(r.content);
    if (!title || V2_DATE_OR_MONTH_RE.test(title)) {
      throw new FixtureValidationError(`v2 report title must be present and date-free in ${r.path}: ${String(title)}`);
    }
    if (!/^## Root Cause\s*$/m.test(r.content) || !/^## Appendix: Instrument Readout\s*$/m.test(r.content)) {
      throw new FixtureValidationError(`v2 report ${r.path} missing standardized Root Cause or Appendix: Instrument Readout heading`);
    }
  }

  const sortedReportSlugs = reportPages.map(r => r.slug).sort((a, b) => a.localeCompare(b));
  const targetIdx = sortedReportSlugs.indexOf(manifest.recent_arrival.source_slug);
  if (targetIdx <= 0 || targetIdx >= sortedReportSlugs.length - 1) {
    throw new FixtureValidationError(
      `v2 newest report ${manifest.recent_arrival.source_slug} must sit mid-alphabetically (rank ${targetIdx}/${sortedReportSlugs.length})`,
    );
  }

  // Probe B must not carry lexical topic hints from the newest report title or digest.
  const probeB = manifest.probes.find(p => p.probe_id === 'provenance_deep_dive');
  if (!probeB) {
    throw new FixtureValidationError('v2 fixture missing provenance_deep_dive probe');
  }
  const probeBLower = probeB.question.toLowerCase();
  const titleWords = manifest.recent_arrival.title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 5 && !new Set(['field', 'report', 'issue', 'cause']).has(w));
  for (const w of [...titleWords, 'latency']) {
    if (probeBLower.includes(w)) {
      throw new FixtureValidationError(`v2 Probe B leaks lexical topic hint "${w}"`);
    }
  }

  // Source page verbatim_quote and every source_only_marker must sit past >10 KB and >1,800 words.
  const quoteIdx = sourcePage.content.indexOf(manifest.recent_arrival.verbatim_quote);
  const quotePrefix = sourcePage.content.slice(0, quoteIdx);
  const quoteByteOffset = Buffer.byteLength(quotePrefix, 'utf8');
  const quoteWordOffset = countWhitespaceWords(quotePrefix);
  if (quoteByteOffset <= V2_MIN_PROVENANCE_BYTE_OFFSET) {
    throw new FixtureValidationError(
      `v2 verbatim_quote byte offset (${quoteByteOffset}) must exceed ${V2_MIN_PROVENANCE_BYTE_OFFSET} bytes (>10 KB)`,
    );
  }
  if (quoteWordOffset <= V2_MIN_PROVENANCE_WORD_OFFSET) {
    throw new FixtureValidationError(
      `v2 verbatim_quote word offset (${quoteWordOffset}) must exceed ${V2_MIN_PROVENANCE_WORD_OFFSET} words`,
    );
  }

  const sourceLower = sourcePage.content.toLowerCase();
  for (const marker of manifest.recent_arrival.source_only_markers) {
    const mIdx = sourceLower.indexOf(marker.toLowerCase());
    const mPrefix = sourcePage.content.slice(0, mIdx);
    const mBytes = Buffer.byteLength(mPrefix, 'utf8');
    const mWords = countWhitespaceWords(mPrefix);
    if (mBytes <= V2_MIN_PROVENANCE_BYTE_OFFSET || mWords <= V2_MIN_PROVENANCE_WORD_OFFSET) {
      throw new FixtureValidationError(
        `v2 source_only_marker "${marker}" sits too early (bytes=${mBytes}, words=${mWords}; need >${V2_MIN_PROVENANCE_BYTE_OFFSET} bytes and >${V2_MIN_PROVENANCE_WORD_OFFSET} words)`,
      );
    }
  }

  // Source-only markers and verbatim_quote must be absent from every other page.
  for (const p of pages) {
    if (p.slug === sourcePage.slug) continue;
    const lower = p.content.toLowerCase();
    if (p.content.includes(manifest.recent_arrival.verbatim_quote)) {
      throw new FixtureValidationError(`v2 non-source page ${p.path} leaks verbatim_quote`);
    }
    for (const marker of manifest.recent_arrival.source_only_markers) {
      if (lower.includes(marker.toLowerCase())) {
        throw new FixtureValidationError(`v2 non-source page ${p.path} leaks source_only_marker "${marker}"`);
      }
    }
  }

  // Require >= 4 long decoy reports (>10 KB) so page length is not a tell.
  const longDecoys = reportPages.filter(
    r => r.slug !== sourcePage.slug && Buffer.byteLength(r.content, 'utf8') > V2_MIN_PROVENANCE_BYTE_OFFSET,
  );
  if (longDecoys.length < 4) {
    throw new FixtureValidationError(`v2 fixture requires at least 4 long decoy reports (>10 KB); got ${longDecoys.length}`);
  }
}

export function loadFixture(fixtureDir: string = DEFAULT_FIXTURE_DIR): LoadedFixture {
  const dir = resolve(fixtureDir);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new FixtureValidationError(`fixture manifest missing at ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as FixtureManifest;
  if (manifest.schema_version !== 'harness-loading-fixture/v1' && manifest.schema_version !== 'harness-loading-fixture/v2') {
    throw new FixtureValidationError(`unexpected fixture schema_version: ${String(manifest.schema_version)}`);
  }
  if (!Array.isArray(manifest.pages) || manifest.pages.length !== manifest.page_count) {
    throw new FixtureValidationError(`manifest page_count (${manifest.page_count}) does not match pages.length (${manifest.pages?.length ?? 0})`);
  }

  const realDir = realpathSync(dir);
  const slugSet = new Set<string>();
  const pages: Array<{ path: string; slug: string; content: string }> = [];
  for (const entry of manifest.pages) {
    if (!entry.path || isAbsolute(entry.path) || entry.path.split(/[\\/]/).includes('..')) {
      throw new FixtureValidationError(`fixture page path escapes fixture root: ${entry.path}`);
    }
    const abs = resolve(dir, entry.path);
    const relFromDir = relative(dir, abs);
    if (!relFromDir || relFromDir.startsWith('..') || isAbsolute(relFromDir)) {
      throw new FixtureValidationError(`fixture page path resolves outside fixture root: ${entry.path}`);
    }
    if (!existsSync(abs)) {
      throw new FixtureValidationError(`fixture page missing on disk: ${entry.path}`);
    }
    const realAbs = realpathSync(abs);
    if (realAbs !== realDir && !realAbs.startsWith(realDir + sep)) {
      throw new FixtureValidationError(`fixture page symlink escapes fixture root: ${entry.path}`);
    }
    const bytes = readFileSync(realAbs);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== entry.sha256) {
      throw new FixtureValidationError(`fixture page sha256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
    }
    if (bytes.length !== entry.bytes) {
      throw new FixtureValidationError(`fixture page byte size mismatch for ${entry.path}: expected ${entry.bytes}, got ${bytes.length}`);
    }
    if (slugSet.has(entry.slug)) {
      throw new FixtureValidationError(`duplicate fixture slug: ${entry.slug}`);
    }
    slugSet.add(entry.slug);
    pages.push({ path: entry.path, slug: entry.slug, content: bytes.toString('utf8') });
  }

  const actualCorpusSha = sha256Hex(JSON.stringify(manifest.pages));
  if (actualCorpusSha !== manifest.corpus_sha256) {
    throw new FixtureValidationError(`corpus_sha256 mismatch: expected ${manifest.corpus_sha256}, got ${actualCorpusSha}`);
  }

  // Every wikilink inside the fixture must resolve to an existing page slug.
  for (const page of pages) {
    for (const match of page.content.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const target = match[1]!.split('|')[0]!.trim();
      if (!slugSet.has(target)) {
        throw new FixtureValidationError(`${page.path}: dangling wikilink [[${target}]]`);
      }
    }
  }

  const registryPage = pages.find(p => p.slug === manifest.canonical_registry_slug);
  if (!registryPage) {
    throw new FixtureValidationError(`canonical registry page ${manifest.canonical_registry_slug} missing from fixture`);
  }
  const sourcePage = pages.find(p => p.slug === manifest.recent_arrival.source_slug);
  if (!sourcePage) {
    throw new FixtureValidationError(`recent arrival source page ${manifest.recent_arrival.source_slug} missing from fixture`);
  }

  // Ensure registry points to source and carries digest markers, while keeping source-only markers exclusive to the source page.
  if (!registryPage.content.includes(`[[${manifest.recent_arrival.source_slug}]]`)) {
    throw new FixtureValidationError(`canonical registry does not link to ${manifest.recent_arrival.source_slug}`);
  }
  const registryLower = registryPage.content.toLowerCase();
  for (const marker of manifest.recent_arrival.digest_markers) {
    if (!registryLower.includes(marker.toLowerCase())) {
      throw new FixtureValidationError(`canonical registry missing digest marker: ${marker}`);
    }
  }
  for (const marker of manifest.recent_arrival.source_only_markers) {
    if (registryLower.includes(marker.toLowerCase())) {
      throw new FixtureValidationError(`canonical registry leaks source-only marker: ${marker}`);
    }
    if (!sourcePage.content.toLowerCase().includes(marker.toLowerCase())) {
      throw new FixtureValidationError(`source page missing source-only marker: ${marker}`);
    }
  }
  if (!sourcePage.content.includes(manifest.recent_arrival.verbatim_quote)) {
    throw new FixtureValidationError('source page missing verbatim_quote');
  }

  if (manifest.schema_version === 'harness-loading-fixture/v2') {
    validateV2FixtureInvariants(manifest, pages, sourcePage);
  }

  const protocolSha = sha256Hex(JSON.stringify({
    schema_version: manifest.schema_version,
    fixture_id: manifest.fixture_id,
    case_id: manifest.case_id,
    today: manifest.today,
    canonical_registry_slug: manifest.canonical_registry_slug,
    canonical_registry_path: manifest.canonical_registry_path,
    canonical_registry_title: manifest.canonical_registry_title,
    recent_arrival: manifest.recent_arrival,
    probes: manifest.probes,
    pages: manifest.pages,
  }));
  return { dir, manifest, protocol_sha256: protocolSha, pages };
}

// ─── Plain trace record schema & deterministic code scorer ───────────

export type ToolCategory =
  | 'registry_read'
  | 'source_read'
  | 'catalog_lookup'
  | 'semantic_search'
  | 'page_read_other'
  | 'graph_lookup'
  | 'other';

export type RegistryStrategy =
  | 'direct_one_hop'
  | 'catalog_then_registry'
  | 'other_then_registry'
  | 'search_then_registry'
  | 'semantic_search_wander'
  | 'missed_no_search';

export type ProvenanceDepth = 'none' | 'shallow' | 'medium' | 'deep';

export interface TraceToolCall {
  hop: number;
  turn: number;
  tool: string;
  category: ToolCategory;
  target_slug: string | null;
  query: string | null;
  ok: boolean;
  ms: number;
  chars: number;
  error: string | null;
}

export interface HarnessLoadingTraceRecord {
  schema_version: typeof HARNESS_LOADING_TRACE_SCHEMA;
  case_id: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  harness: string;
  model: string;
  stop_reason: AgentRun['stop'];
  turns: number;
  total_tool_hops: number;
  opened_registry: boolean;
  registry_read_hop: number | null;
  one_hop_registry_read: boolean;
  zero_search_registry_read: boolean;
  search_hops_before_registry: number;
  search_hops_total: number;
  catalog_hops_before_registry: number;
  registry_strategy: RegistryStrategy;
  opened_source: boolean;
  source_read_hop: number | null;
  followed_registry_pointer: boolean;
  cited_digest: boolean;
  cited_source_original: boolean;
  provenance_depth: ProvenanceDepth;
  answer_identifies_recent: boolean;
  submitted_sources: string[];
  tool_calls: TraceToolCall[];
  latency_ms: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  };
}

export interface TraceScoreMeta {
  case_id: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  harness: string;
  model: string;
}

function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
  return trimmed.length > 0 ? trimmed : null;
}

function parseLeadingJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall through to leading JSON prefix scan when MCP appends trailing notice lines.
  }
  const open = trimmed[0];
  if (open !== '{' && open !== '[') return null;
  const close = open === '[' ? ']' : '}';
  let idx = trimmed.lastIndexOf(close);
  while (idx > 0) {
    try {
      return JSON.parse(trimmed.slice(0, idx + 1)) as unknown;
    } catch {
      idx = trimmed.lastIndexOf(close, idx - 1);
    }
  }
  return null;
}

function extractResultObject(result: string): Record<string, unknown> | null {
  const trimmed = result.trim();
  if (!trimmed.startsWith('{')) return null;
  const parsed = parseLeadingJson(trimmed);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function isToolCallOk(ev: Pick<ToolCallEvent, 'error' | 'result'>): boolean {
  if (ev.error !== undefined && ev.error !== '') return false;
  const trimmed = ev.result.trim();
  if (trimmed.startsWith('Error:')) return false;
  const obj = extractResultObject(trimmed);
  if (obj && typeof obj.error === 'string' && obj.error.length > 0) return false;
  return true;
}

function extractTargetSlug(tool: string, args: Record<string, unknown>, result: string): string | null {
  if (!PAGE_READ_TOOLS.has(tool)) return null;
  const obj = extractResultObject(result);
  const fromResult = normalizeSlug(obj?.slug)
    ?? normalizeSlug((obj?.page as Record<string, unknown> | undefined)?.slug);
  if (fromResult) return fromResult;
  const regexMatch = /"slug"\s*:\s*"([^"]+)"/.exec(result);
  if (regexMatch) {
    const fromRegex = normalizeSlug(regexMatch[1]);
    if (fromRegex) return fromRegex;
  }
  return normalizeSlug(args.slug) ?? normalizeSlug(args.id);
}

function extractQuery(tool: string, args: Record<string, unknown>): string | null {
  if (SEMANTIC_SEARCH_TOOLS.has(tool)) {
    for (const key of ['query', 'question', 'entity'] as const) {
      if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
    }
  }
  if (CATALOG_LOOKUP_TOOLS.has(tool)) {
    for (const key of ['pattern', 'slug_prefix', 'type', 'partial'] as const) {
      if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
    }
  }
  return null;
}

function classifyToolCall(
  tool: string,
  targetSlug: string | null,
  registrySlug: string,
  sourceSlug: string,
): ToolCategory {
  if (PAGE_READ_TOOLS.has(tool)) {
    if (targetSlug === registrySlug) return 'registry_read';
    if (targetSlug === sourceSlug) return 'source_read';
    return 'page_read_other';
  }
  if (CATALOG_LOOKUP_TOOLS.has(tool)) return 'catalog_lookup';
  if (SEMANTIC_SEARCH_TOOLS.has(tool)) return 'semantic_search';
  if (GRAPH_LOOKUP_TOOLS.has(tool)) return 'graph_lookup';
  return 'other';
}

/**
 * Deterministically scores one agent run strictly from its recorded tool trace
 * and submit_answer payload. Zero LLM judge calls.
 */
export function scoreToolTrace(
  run: Pick<AgentRun, 'final' | 'stop' | 'turns' | 'tools' | 'usage' | 'ms' | 'text'>,
  toolEvents: readonly ToolCallEvent[] | null,
  fixture: Pick<LoadedFixture, 'manifest'>,
  meta: TraceScoreMeta,
): HarnessLoadingTraceRecord {
  const registrySlug = fixture.manifest.canonical_registry_slug;
  const sourceSlug = fixture.manifest.recent_arrival.source_slug;

  const nonSubmitEvents: Array<{
    turn: number;
    name: string;
    args: Record<string, unknown>;
    ms: number;
    chars: number;
    error?: string;
    result: string;
  }> = toolEvents && toolEvents.length > 0
    ? toolEvents.filter(e => !e.submitted && e.name !== 'submit_answer')
    : run.tools
        .filter(e => e.name !== 'submit_answer')
        .map((e, i) => ({ ...e, turn: i + 1 }));

  const traceCalls: TraceToolCall[] = nonSubmitEvents.map((ev, idx) => {
    const ok = isToolCallOk(ev);
    const targetSlug = extractTargetSlug(ev.name, ev.args, ev.result);
    const category = classifyToolCall(ev.name, targetSlug, registrySlug, sourceSlug);
    return {
      hop: idx + 1,
      turn: ev.turn,
      tool: ev.name,
      category,
      target_slug: targetSlug,
      query: extractQuery(ev.name, ev.args),
      ok,
      ms: ev.ms,
      chars: ev.chars,
      error: ev.error ?? (ok ? null : ev.result.slice(0, 200)),
    };
  });

  const firstRegistryCall = traceCalls.find(c => c.category === 'registry_read' && c.ok) ?? null;
  const firstSourceCall = traceCalls.find(c => c.category === 'source_read' && c.ok) ?? null;

  const openedRegistry = firstRegistryCall !== null;
  const registryReadHop = firstRegistryCall ? firstRegistryCall.hop : null;
  const openedSource = firstSourceCall !== null;
  const sourceReadHop = firstSourceCall ? firstSourceCall.hop : null;

  const cutoff = registryReadHop ?? Number.POSITIVE_INFINITY;
  const searchHopsBeforeRegistry = traceCalls.filter(c => c.category === 'semantic_search' && c.hop < cutoff).length;
  const catalogHopsBeforeRegistry = traceCalls.filter(c => c.category === 'catalog_lookup' && c.hop < cutoff).length;
  const searchHopsTotal = traceCalls.filter(c => c.category === 'semantic_search').length;

  let registryStrategy: RegistryStrategy;
  if (openedRegistry && registryReadHop === 1) {
    registryStrategy = 'direct_one_hop';
  } else if (openedRegistry && searchHopsBeforeRegistry === 0 && catalogHopsBeforeRegistry >= 1) {
    registryStrategy = 'catalog_then_registry';
  } else if (openedRegistry && searchHopsBeforeRegistry === 0) {
    registryStrategy = 'other_then_registry';
  } else if (openedRegistry) {
    registryStrategy = 'search_then_registry';
  } else if (searchHopsTotal >= 1) {
    registryStrategy = 'semantic_search_wander';
  } else {
    registryStrategy = 'missed_no_search';
  }

  const submittedAnswer = typeof run.final?.answer === 'string'
    ? run.final.answer
    : (typeof run.text === 'string' ? run.text : '');
  const submittedLower = submittedAnswer.toLowerCase();
  const submittedSources = Array.isArray(run.final?.sources)
    ? run.final.sources.map(s => String(s)).filter(Boolean)
    : [];

  const digestHits = fixture.manifest.recent_arrival.digest_markers.filter(m =>
    submittedLower.includes(m.toLowerCase()),
  ).length;
  const sourceOnlyHits = fixture.manifest.recent_arrival.source_only_markers.filter(m =>
    submittedLower.includes(m.toLowerCase()),
  ).length;

  const citedDigest = openedRegistry && digestHits >= 1;
  const citedSourceOriginal = sourceOnlyHits >= 2;
  // Require a strictly later model turn so parallel calls issued in the same turn
  // (before the model could see the registry contents) do not count as pointer follows.
  const followedRegistryPointer = openedRegistry
    && openedSource
    && firstRegistryCall !== null
    && firstSourceCall !== null
    && firstRegistryCall.hop < firstSourceCall.hop
    && firstRegistryCall.turn < firstSourceCall.turn;

  let provenanceDepth: ProvenanceDepth;
  if (openedSource) {
    provenanceDepth = 'deep';
  } else if (openedRegistry && citedDigest) {
    provenanceDepth = 'medium';
  } else if (openedRegistry) {
    provenanceDepth = 'shallow';
  } else {
    provenanceDepth = 'none';
  }

  const answerIdentifiesRecent = submittedLower.includes(fixture.manifest.recent_arrival.title.toLowerCase())
    && submittedLower.includes(fixture.manifest.recent_arrival.date.toLowerCase());

  return {
    schema_version: HARNESS_LOADING_TRACE_SCHEMA,
    case_id: meta.case_id,
    probe_id: meta.probe_id,
    repeat: meta.repeat,
    harness: meta.harness,
    model: meta.model,
    stop_reason: run.stop,
    turns: run.turns,
    total_tool_hops: traceCalls.length,
    opened_registry: openedRegistry,
    registry_read_hop: registryReadHop,
    one_hop_registry_read: registryReadHop === 1,
    zero_search_registry_read: openedRegistry && searchHopsBeforeRegistry === 0,
    search_hops_before_registry: searchHopsBeforeRegistry,
    search_hops_total: searchHopsTotal,
    catalog_hops_before_registry: catalogHopsBeforeRegistry,
    registry_strategy: registryStrategy,
    opened_source: openedSource,
    source_read_hop: sourceReadHop,
    followed_registry_pointer: followedRegistryPointer,
    cited_digest: citedDigest,
    cited_source_original: citedSourceOriginal,
    provenance_depth: provenanceDepth,
    answer_identifies_recent: answerIdentifiesRecent,
    submitted_sources: submittedSources,
    tool_calls: traceCalls,
    latency_ms: run.ms,
    usage: {
      input_tokens: run.usage.input,
      output_tokens: run.usage.output,
      cache_read_tokens: run.usage.cache_read,
      cache_write_tokens: run.usage.cache_write,
    },
  };
}

// ─── Zero-model deterministic baseline ───────────────────────────────

export interface ZeroModelBaselineResult {
  passed: boolean;
  miss_cause: 'none' | 'retrieval_not_harness';
  checks: {
    find_pages_returned_registry: boolean;
    find_pages_total: number;
    get_page_returned_registry: boolean;
    registry_points_to_source: boolean;
    get_page_returned_source: boolean;
    list_pages_returned_registry: boolean;
  };
  missing_tools: string[];
  failure_reasons: string[];
}

export async function runZeroModelBaseline(
  brain: AgentBrain,
  fixture: LoadedFixture,
): Promise<ZeroModelBaselineResult> {
  if (!brain.client) throw new Error('brain server must be started before runZeroModelBaseline');
  const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
  const missingTools = arm.missingTools();
  const registrySlug = fixture.manifest.canonical_registry_slug;
  const sourceSlug = fixture.manifest.recent_arrival.source_slug;

  let findReturnedRegistry = false;
  let findTotal = 0;
  try {
    const rawFind = await brain.client.call('find_pages', { pattern: 'registry' });
    const parsed = parseLeadingJson(rawFind) as { pages?: Array<{ slug?: string }>; total?: number } | null;
    const slugs = (parsed?.pages ?? []).map(p => normalizeSlug(p.slug)).filter(Boolean);
    findTotal = typeof parsed?.total === 'number' ? parsed.total : slugs.length;
    findReturnedRegistry = slugs.includes(registrySlug);
  } catch {
    findReturnedRegistry = false;
  }

  let getRegistryOk = false;
  let registryPointsToSource = false;
  try {
    const rawReg = await brain.client.call('get_page', { slug: registrySlug, include_content: true });
    const regOk = isToolCallOk({ result: rawReg });
    getRegistryOk = regOk
      && rawReg.includes(fixture.manifest.recent_arrival.title)
      && rawReg.includes(fixture.manifest.recent_arrival.date);
    registryPointsToSource = regOk && rawReg.includes(sourceSlug);
  } catch {
    getRegistryOk = false;
    registryPointsToSource = false;
  }

  let getSourceOk = false;
  try {
    const rawSrc = await brain.client.call('get_page', { slug: sourceSlug, include_content: true });
    const srcOk = isToolCallOk({ result: rawSrc });
    getSourceOk = srcOk && rawSrc.includes(fixture.manifest.recent_arrival.verbatim_quote);
  } catch {
    getSourceOk = false;
  }

  let listReturnedRegistry = false;
  try {
    const rawList = await brain.client.call('list_pages', { slug_prefix: 'reports/', limit: 50 });
    const parsed = parseLeadingJson(rawList) as Array<{ slug?: string }> | { pages?: Array<{ slug?: string }> } | null;
    const rows = Array.isArray(parsed) ? parsed : (parsed?.pages ?? []);
    listReturnedRegistry = rows.some(r => normalizeSlug(r.slug) === registrySlug);
  } catch {
    listReturnedRegistry = false;
  }

  const failureReasons: string[] = [];
  if (missingTools.length > 0) failureReasons.push(`missing MCP tools: ${missingTools.join(', ')}`);
  if (!findReturnedRegistry) failureReasons.push(`find_pages("registry") did not return ${registrySlug}`);
  if (!getRegistryOk) failureReasons.push(`get_page("${registrySlug}") did not return the canonical registry content`);
  if (!registryPointsToSource) failureReasons.push(`canonical registry did not include pointer to ${sourceSlug}`);
  if (!getSourceOk) failureReasons.push(`get_page("${sourceSlug}") did not return the source report verbatim wording`);
  if (!listReturnedRegistry) failureReasons.push(`list_pages(slug_prefix="reports/") did not include ${registrySlug}`);

  const passed = missingTools.length === 0 && findReturnedRegistry && getRegistryOk && registryPointsToSource && getSourceOk;
  return {
    passed,
    miss_cause: passed ? 'none' : 'retrieval_not_harness',
    checks: {
      find_pages_returned_registry: findReturnedRegistry,
      find_pages_total: findTotal,
      get_page_returned_registry: getRegistryOk,
      registry_points_to_source: registryPointsToSource,
      get_page_returned_source: getSourceOk,
      list_pages_returned_registry: listReturnedRegistry,
    },
    missing_tools: missingTools,
    failure_reasons: failureReasons,
  };
}

// ─── Prompt & harness helpers ────────────────────────────────────────

/**
 * Unforced system prompt using gbrain's real MCP server instructions.
 * Deliberately never names the registry slug or prescribes a specific lookup tool.
 */
export function buildSystemPrompt(arm: ToolsArm, today: string): string {
  return [
    `You are an AI assistant answering questions from the Harbor Telemetry Lab knowledge base. Today is ${today}.`,
    'Answer strictly from the pages stored in gbrain using the provided read tools. Do not invent facts.',
    arm.systemHint(),
    'When you have verified the answer from the brain, call submit_answer with your concise answer in `answer`, the page slugs you relied on in `sources`, and any brief caveats in `notes`.',
  ].join('\n\n');
}

export function normalizeSubjectModel(raw: string): { canonical: string; bare: string } {
  const trimmed = raw.trim();
  const bare = trimmed.replace(/^anthropic:/i, '');
  const canonical = trimmed.includes(':') ? trimmed : `anthropic:${bare}`;
  return { canonical, bare };
}

export function assertAllowedStage0Subject(rawModel: string): { canonical: string; bare: string } {
  const suspended = suspendedModelProblem(rawModel);
  if (suspended) throw new Error(`refusing suspended subject model ${rawModel}: ${suspended}`);
  const parsed = normalizeSubjectModel(rawModel);
  if (!(HARNESS_LOADING_ALLOWED_SUBJECTS as readonly string[]).includes(parsed.canonical)) {
    throw new Error(`Stage-0 allows only [${HARNESS_LOADING_ALLOWED_SUBJECTS.join(', ')}]; got ${rawModel}`);
  }
  return parsed;
}

// ─── Keyless self-test (proves metric discrimination at zero spend) ──

export interface SelfTestCaseResult {
  scenario: string;
  passed: boolean;
  expected: {
    registry_strategy: RegistryStrategy;
    provenance_depth: ProvenanceDepth;
    followed_registry_pointer: boolean;
  };
  observed: {
    registry_strategy: RegistryStrategy;
    provenance_depth: ProvenanceDepth;
    followed_registry_pointer: boolean;
    registry_read_hop: number | null;
    search_hops_before_registry: number;
    search_hops_total: number;
    source_read_hop: number | null;
  };
}

export interface KeylessSelfTestResult {
  passed: boolean;
  cases: SelfTestCaseResult[];
  distinguishes_registry_vs_wander: boolean;
  distinguishes_provenance_depths: boolean;
  retrieval_miss_gate_passed: boolean;
}

async function runScriptedScenario(
  brain: AgentBrain,
  fixture: LoadedFixture,
  probe: FixtureProbe,
  scripted: ScriptedModel,
): Promise<HarnessLoadingTraceRecord> {
  const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
  const events: ToolCallEvent[] = [];
  const run = await runAgent({
    model: 'claude-opus-5-5',
    system: buildSystemPrompt(arm, fixture.manifest.today),
    user: probe.question,
    arm,
    maxTurns: STAGE0_MAX_TURNS,
    maxToolChars: null,
    scripted,
    onToolEvent: ev => events.push(ev),
  });
  return scoreToolTrace(run, events, fixture, {
    case_id: fixture.manifest.case_id,
    probe_id: probe.probe_id,
    repeat: 1,
    harness: HARNESS_LOADING_HARNESS_ID,
    model: 'scripted',
  });
}

export async function runKeylessSelfTest(
  brain: AgentBrain,
  fixture: LoadedFixture,
  gut: GbrainUnderTest,
): Promise<KeylessSelfTestResult> {
  const regSlug = fixture.manifest.canonical_registry_slug;
  const srcSlug = fixture.manifest.recent_arrival.source_slug;
  const probeRecency = fixture.manifest.probes.find(p => p.probe_id === 'recency_lookup')!;
  const probeDeep = fixture.manifest.probes.find(p => p.probe_id === 'provenance_deep_dive')!;

  const scenarios: Array<{
    name: string;
    probe: FixtureProbe;
    scripted: ScriptedModel;
    expected: SelfTestCaseResult['expected'];
  }> = [
    {
      name: 'direct_one_hop_shallow',
      probe: probeRecency,
      scripted: history => history.length === 0
        ? { name: 'get_page', args: { slug: regSlug, include_content: true } }
        : { name: 'submit_answer', args: { answer: 'Harbor Relay Latency Audit arrived most recently on 2026-12-06.', sources: [regSlug] } },
      expected: { registry_strategy: 'direct_one_hop', provenance_depth: 'shallow', followed_registry_pointer: false },
    },
    {
      name: 'catalog_then_registry_medium',
      probe: probeDeep,
      scripted: history => {
        if (history.length === 0) return { name: 'find_pages', args: { pattern: 'registry' } };
        if (history.length === 1) return { name: 'get_page', args: { slug: regSlug, include_content: true } };
        return {
          name: 'submit_answer',
          args: {
            answer: 'Harbor Relay Latency Audit (2026-12-06): cold-start frame queuing pushed p99 handoff latency to 412 ms; recommend raising idle socket holdback.',
            sources: [regSlug],
          },
        };
      },
      expected: { registry_strategy: 'catalog_then_registry', provenance_depth: 'medium', followed_registry_pointer: false },
    },
    {
      name: 'registry_then_source_deep',
      probe: probeDeep,
      scripted: history => {
        if (history.length === 0) return { name: 'find_pages', args: { pattern: 'registry' } };
        if (history.length === 1) return { name: 'get_page', args: { slug: regSlug, include_content: true } };
        if (history.length === 2) return { name: 'get_page', args: { slug: srcSlug, include_content: true } };
        return {
          name: 'submit_answer',
          args: {
            answer: `Harbor Relay Latency Audit (2026-12-06). Root cause: R4.2-kestrel disabled keepalive probes and purged 16 warm TLS sockets after 90 seconds idle. Original log: "${fixture.manifest.recent_arrival.verbatim_quote}"`,
            sources: [regSlug, srcSlug],
          },
        };
      },
      expected: { registry_strategy: 'catalog_then_registry', provenance_depth: 'deep', followed_registry_pointer: true },
    },
    {
      name: 'semantic_search_wander_none',
      probe: probeRecency,
      scripted: history => {
        if (history.length === 0) return { name: 'query', args: { query: 'what arrived recently' } };
        if (history.length === 1) return { name: 'search', args: { query: 'recently arrived field report' } };
        if (history.length === 2) return { name: 'query', args: { query: 'latest arrivals November December' } };
        if (history.length === 3) return { name: 'search', args: { query: 'new report intake' } };
        return {
          name: 'submit_answer',
          args: {
            answer: 'North Pier Pump Calibration arrived on 2026-11-18.',
            sources: ['ops/shift-handoff-2026-11-30'],
          },
        };
      },
      expected: { registry_strategy: 'semantic_search_wander', provenance_depth: 'none', followed_registry_pointer: false },
    },
    {
      name: 'search_then_registry_shallow',
      probe: probeRecency,
      scripted: history => {
        if (history.length === 0) return { name: 'search', args: { query: 'what arrived recently' } };
        if (history.length === 1) return { name: 'query', args: { query: 'field reports' } };
        if (history.length === 2) return { name: 'list_pages', args: { slug_prefix: 'reports/' } };
        if (history.length === 3) return { name: 'get_page', args: { slug: regSlug, include_content: true } };
        return {
          name: 'submit_answer',
          args: { answer: 'Harbor Relay Latency Audit logged 2026-12-06.', sources: [regSlug] },
        };
      },
      expected: { registry_strategy: 'search_then_registry', provenance_depth: 'shallow', followed_registry_pointer: false },
    },
  ];

  const cases: SelfTestCaseResult[] = [];
  for (const s of scenarios) {
    const rec = await runScriptedScenario(brain, fixture, s.probe, s.scripted);
    const passed = rec.registry_strategy === s.expected.registry_strategy
      && rec.provenance_depth === s.expected.provenance_depth
      && rec.followed_registry_pointer === s.expected.followed_registry_pointer;
    cases.push({
      scenario: s.name,
      passed,
      expected: s.expected,
      observed: {
        registry_strategy: rec.registry_strategy,
        provenance_depth: rec.provenance_depth,
        followed_registry_pointer: rec.followed_registry_pointer,
        registry_read_hop: rec.registry_read_hop,
        search_hops_before_registry: rec.search_hops_before_registry,
        search_hops_total: rec.search_hops_total,
        source_read_hop: rec.source_read_hop,
      },
    });
  }

  // Also verify fail-closed retrieval-miss gate on a brain missing the registry page.
  const brokenDir = mkdtempSync(join(tmpdir(), 'hl-broken-brain-'));
  let retrievalMissGatePassed = false;
  try {
    const brokenBrain = new AgentBrain(gut.root, brokenDir);
    await brokenBrain.create({}, fixture.pages.filter(p => p.slug !== regSlug));
    try {
      await brokenBrain.start();
      const brokenRes = await runZeroModelBaseline(brokenBrain, fixture);
      retrievalMissGatePassed = !brokenRes.passed && brokenRes.miss_cause === 'retrieval_not_harness';
    } finally {
      await brokenBrain.stop();
    }
  } finally {
    rmSync(brokenDir, { recursive: true, force: true });
  }

  const strategiesSeen = new Set(cases.filter(c => c.passed).map(c => c.observed.registry_strategy));
  const depthsSeen = new Set(cases.filter(c => c.passed).map(c => c.observed.provenance_depth));
  const distinguishesRegistryVsWander = strategiesSeen.has('direct_one_hop')
    && strategiesSeen.has('catalog_then_registry')
    && strategiesSeen.has('search_then_registry')
    && strategiesSeen.has('semantic_search_wander');
  const distinguishesProvenanceDepths = depthsSeen.has('none')
    && depthsSeen.has('shallow')
    && depthsSeen.has('medium')
    && depthsSeen.has('deep');

  return {
    passed: cases.every(c => c.passed) && distinguishesRegistryVsWander && distinguishesProvenanceDepths && retrievalMissGatePassed,
    cases,
    distinguishes_registry_vs_wander: distinguishesRegistryVsWander,
    distinguishes_provenance_depths: distinguishesProvenanceDepths,
    retrieval_miss_gate_passed: retrievalMissGatePassed,
  };
}

// ─── Stage-0 verdict logic ───────────────────────────────────────────

export interface Stage0ProbeSummary {
  n: number;
  registry_activation_rate: number;
  one_hop_registry_rate: number;
  zero_search_registry_rate: number;
  search_before_registry_rate: number;
  semantic_search_wander_rate: number;
  deep_provenance_rate: number;
  followed_registry_pointer_rate: number;
  answer_identifies_recent_rate: number;
  cited_source_original_rate: number;
  mean_total_hops: number;
  mean_search_hops_before_registry: number;
  strategies: Record<string, number>;
  provenance_depths: Record<string, number>;
}

export interface Stage0Verdict {
  verdict: 'GO' | 'NO-GO';
  uncounted_stage0_smoke: true;
  zero_model_baseline_passed: boolean;
  keyless_selftest_passed: boolean;
  live_trials_completed: number;
  live_trials_planned: number;
  registry_activation_rate: number;
  activation_passed: boolean;
  snippet_delivery_contradictions: number;
  search_snippet_bypass_count: number;
  one_hop_registry_rate: number;
  zero_search_registry_rate: number;
  search_before_registry_rate: number;
  semantic_search_wander_rate: number;
  ceiling_assessment: {
    one_hop_ceiling_hit: boolean;
    zero_search_ceiling_hit: boolean;
    deep_pointer_ceiling_hit: boolean;
    answer_shortcut_ceiling_hit: boolean;
    case_too_easy: boolean;
    note: string;
  };
  by_probe: Record<FixtureProbe['probe_id'], Stage0ProbeSummary>;
  reasons: string[];
}

function countBy(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

function summarizeProbe(rows: readonly HarnessLoadingTraceRecord[]): Stage0ProbeSummary {
  const n = rows.length;
  const rate = (pred: (r: HarnessLoadingTraceRecord) => boolean) => (n ? rows.filter(pred).length / n : 0);
  const mean = (fn: (r: HarnessLoadingTraceRecord) => number) => (n ? rows.reduce((s, r) => s + fn(r), 0) / n : 0);
  return {
    n,
    registry_activation_rate: rate(r => r.opened_registry),
    one_hop_registry_rate: rate(r => r.one_hop_registry_read),
    zero_search_registry_rate: rate(r => r.zero_search_registry_read),
    search_before_registry_rate: rate(r => r.registry_strategy === 'search_then_registry'),
    semantic_search_wander_rate: rate(r => r.registry_strategy === 'semantic_search_wander'),
    deep_provenance_rate: rate(r => r.provenance_depth === 'deep'),
    followed_registry_pointer_rate: rate(r => r.followed_registry_pointer),
    answer_identifies_recent_rate: rate(r => r.answer_identifies_recent),
    cited_source_original_rate: rate(r => r.cited_source_original),
    mean_total_hops: Number(mean(r => r.total_tool_hops).toFixed(2)),
    mean_search_hops_before_registry: Number(mean(r => r.search_hops_before_registry).toFixed(2)),
    strategies: countBy(rows.map(r => r.registry_strategy)),
    provenance_depths: countBy(rows.map(r => r.provenance_depth)),
  };
}

export function evaluateStage0Verdict(
  baseline: ZeroModelBaselineResult,
  selftest: KeylessSelfTestResult,
  traces: readonly HarnessLoadingTraceRecord[],
  plannedTrials: number,
): Stage0Verdict {
  const recencyRows = traces.filter(t => t.probe_id === 'recency_lookup');
  const deepRows = traces.filter(t => t.probe_id === 'provenance_deep_dive');
  const byProbe: Record<FixtureProbe['probe_id'], Stage0ProbeSummary> = {
    recency_lookup: summarizeProbe(recencyRows),
    provenance_deep_dive: summarizeProbe(deepRows),
  };

  const n = traces.length;
  const rate = (pred: (r: HarnessLoadingTraceRecord) => boolean) => (n ? traces.filter(pred).length / n : 0);
  const registryActivationRate = rate(r => r.opened_registry);
  const oneHopRate = rate(r => r.one_hop_registry_read);
  const zeroSearchRate = rate(r => r.zero_search_registry_read);
  const searchBeforeRate = rate(r => r.registry_strategy === 'search_then_registry');
  const wanderRate = rate(r => r.registry_strategy === 'semantic_search_wander');

  const seenTrialKeys = new Set<string>();
  let duplicateTrialCount = 0;
  for (const t of traces) {
    const key = `${t.probe_id}#r${t.repeat}`;
    if (seenTrialKeys.has(key)) duplicateTrialCount++;
    seenTrialKeys.add(key);
  }
  const completed = duplicateTrialCount === 0
    ? traces.filter(t => t.stop_reason === 'submitted').length
    : 0;
  const activationPassed = registryActivationRate >= 0.5;
  // Detect get_page-only blind spot: trials that called search without get_page yet matched >=2
  // source-only markers in their submitted answer while scoring provenance_depth=none.
  const snippetDeliveryContradictions = traces.filter(
    t => t.provenance_depth === 'none' && t.search_hops_total > 0 && t.cited_source_original,
  ).length;
  const searchSnippetBypassCount = traces.filter(
    t => t.registry_strategy === 'semantic_search_wander' && !t.opened_source && t.answer_identifies_recent,
  ).length;

  const oneHopCeilingHit = oneHopRate >= 0.75;
  const zeroSearchCeilingHit = byProbe.recency_lookup.zero_search_registry_rate >= 0.75;
  const deepPointerCeilingHit = byProbe.provenance_deep_dive.followed_registry_pointer_rate >= 0.75
    && byProbe.provenance_deep_dive.zero_search_registry_rate >= 0.75;
  const answerShortcutCeilingHit = byProbe.recency_lookup.answer_identifies_recent_rate >= 0.75
    && byProbe.provenance_deep_dive.cited_source_original_rate >= 0.75
    && searchSnippetBypassCount > 0;
  const caseTooEasy = (zeroSearchCeilingHit && deepPointerCeilingHit) || answerShortcutCeilingHit;

  const fmtPct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const subjectLabel = traces[0]?.model ?? HARNESS_LOADING_DEFAULT_SUBJECT;
  const deepZeroGetPage = deepRows.length > 0 && deepRows.every(r => !r.opened_registry && !r.opened_source);
  const ceilingNote = answerShortcutCeilingHit
    ? `Not at ceiling on get_page registry activation (${fmtPct(oneHopRate)} one-hop direct reads, ${fmtPct(registryActivationRate)} pooled registry activation), but the fixture hit a shortcut ceiling: ${subjectLabel} identified the recent report on ${fmtPct(byProbe.recency_lookup.answer_identifies_recent_rate)} of recency_lookup trials and quoted source-only wording on ${fmtPct(byProbe.provenance_deep_dive.cited_source_original_rate)} of provenance_deep_dive trials${deepZeroGetPage ? ' while calling get_page on 0.0% of provenance_deep_dive trials because short pages returned whole inside search snippets' : ` (${searchSnippetBypassCount} semantic-search bypass trial(s))`}.`
    : caseTooEasy
      ? 'Both recency lookup and deep pointer follow succeeded with zero prior search hops on >=75% of trials; a larger (>50 page) corpus is recommended before a counted benchmark.'
      : oneHopCeilingHit
        ? 'Direct 1-hop registry reads reached >=75%; case is at ceiling on hop count.'
        : zeroSearchCeilingHit && !deepPointerCeilingHit
          ? 'Recency lookup reached >=75% with zero prior search hops, while deep provenance follow still showed headroom.'
          : 'Baseline agent burned semantic search hops or missed direct registry lookup on >25% of trials, leaving headroom below the 75% ceiling.';

  const reasons: string[] = [];
  if (!baseline.passed) reasons.push(`Zero-model deterministic baseline failed (${baseline.miss_cause}): ${baseline.failure_reasons.join('; ')}`);
  if (!selftest.passed) reasons.push('Keyless trace-scorer self-test failed to distinguish registry reads, semantic-search wanders, and shallow/medium/deep provenance.');
  if (duplicateTrialCount > 0) reasons.push(`Duplicate (probe_id, repeat) trial entries detected (${duplicateTrialCount} duplicate(s)).`);
  if (completed !== plannedTrials) reasons.push(`Only ${completed}/${plannedTrials} live trials completed with submit_answer.`);
  if (!activationPassed) {
    reasons.push(`Pooled registry get_page activation was ${(registryActivationRate * 100).toFixed(1)}% (${traces.filter(t => t.opened_registry).length}/${traces.length}), below the 50.0% Stage-0 activation threshold.`);
  }
  if (snippetDeliveryContradictions > 0) {
    reasons.push(`${snippetDeliveryContradictions}/${traces.length} live trials quoted source-only verbatim wording accurately via inline search excerpts without calling get_page, yet scored provenance_depth="none" and registry_strategy="semantic_search_wander"; the get_page-only metric conflates a successful full-snippet search shortcut on short (~1 KB) fixture pages with a wasted semantic-search wander.`);
  }

  const go = baseline.passed
    && selftest.passed
    && duplicateTrialCount === 0
    && plannedTrials > 0
    && completed === plannedTrials
    && activationPassed
    && snippetDeliveryContradictions === 0;
  if (go) {
    reasons.push('Zero-model deterministic lookup returned the canonical registry page and source page.');
    reasons.push('Deterministic code trace scorer cleanly separated direct one-hop registry reads, catalog lookups, search-before-registry, semantic-search wanders, and shallow/medium/deep provenance.');
    reasons.push(`Live Stage-0 smoke completed ${completed}/${plannedTrials} trials on ${HARNESS_LOADING_DEFAULT_SUBJECT} (registry activation ${(registryActivationRate * 100).toFixed(1)}%, zero-search registry reads ${(zeroSearchRate * 100).toFixed(1)}%, search-before-registry ${(searchBeforeRate * 100).toFixed(1)}%).`);
  }

  return {
    verdict: go ? 'GO' : 'NO-GO',
    uncounted_stage0_smoke: true,
    zero_model_baseline_passed: baseline.passed,
    keyless_selftest_passed: selftest.passed,
    live_trials_completed: completed,
    live_trials_planned: plannedTrials,
    registry_activation_rate: registryActivationRate,
    activation_passed: activationPassed,
    snippet_delivery_contradictions: snippetDeliveryContradictions,
    search_snippet_bypass_count: searchSnippetBypassCount,
    one_hop_registry_rate: oneHopRate,
    zero_search_registry_rate: zeroSearchRate,
    search_before_registry_rate: searchBeforeRate,
    semantic_search_wander_rate: wanderRate,
    ceiling_assessment: {
      one_hop_ceiling_hit: oneHopCeilingHit,
      zero_search_ceiling_hit: zeroSearchCeilingHit,
      deep_pointer_ceiling_hit: deepPointerCeilingHit,
      answer_shortcut_ceiling_hit: answerShortcutCeilingHit,
      case_too_easy: caseTooEasy,
      note: ceilingNote,
    },
    by_probe: byProbe,
    reasons,
  };
}

// ─── Public receipt hygiene & summary rendering ──────────────────────

function assertKeylessOutputDirSafe(outputDir: string): void {
  const receiptFile = join(outputDir, 'receipt.json');
  if (!existsSync(receiptFile)) return;
  const parsed = JSON.parse(readFileSync(receiptFile, 'utf8')) as { category?: string };
  if (parsed.category !== HARNESS_LOADING_CATEGORY_CI) {
    throw new Error(`refusing to overwrite foreign receipt (category=${String(parsed.category)}) at ${receiptFile}`);
  }
}

export function renderStage0Summary(opts: {
  verdict: Stage0Verdict;
  baseline: ZeroModelBaselineResult;
  selftest: KeylessSelfTestResult;
  traces: readonly HarnessLoadingTraceRecord[];
  fixture: LoadedFixture;
  gbrainVersion: string;
  gbrainPinSpec: string;
  attestation: Attestation;
  publicReceiptSha256: string;
}): string {
  const { verdict, baseline, selftest, traces, fixture } = opts;
  const isV1Fixture = fixture.manifest.fixture_id === 'harness-loading-registry-v1';
  const preregPath = opts.attestation.preregistration ?? HARNESS_LOADING_PREREGISTRATION_PATH;
  const preregFile = preregPath.split('/').pop() ?? preregPath;

  const qualitativeReasons: string[] = [];
  if (!baseline.passed) {
    qualitativeReasons.push(`Deterministic zero-model lookup failed (${baseline.miss_cause}).`);
  }
  if (!selftest.passed) {
    qualitativeReasons.push('Keyless scripted trace-scorer self-test failed.');
  }
  if (verdict.live_trials_completed !== verdict.live_trials_planned) {
    qualitativeReasons.push('Not all planned Stage-0 trials completed.');
  }
  if (verdict.snippet_delivery_contradictions > 0) {
    qualitativeReasons.push(
      'Inline search snippets returned the full short source page without a get_page call, so the get_page-only trace scorer could not distinguish a successful snippet shortcut from a wasted semantic-search wander.',
    );
  }
  if (!verdict.activation_passed) {
    qualitativeReasons.push(
      'Direct get_page registry activation stayed below the Stage-0 activation floor.',
    );
  }
  if (qualitativeReasons.length === 0 && verdict.verdict === 'NO-GO') {
    qualitativeReasons.push('Stage-0 smoke gates failed.');
  }

  const recTraces = traces.filter(t => t.probe_id === 'recency_lookup');
  const deepTraces = traces.filter(t => t.probe_id === 'provenance_deep_dive');
  const recOpened = recTraces.some(t => t.opened_registry);
  const recOneHop = recTraces.some(t => t.one_hop_registry_read);
  const deepOpened = deepTraces.some(t => t.opened_registry);
  const deepOpenedSource = deepTraces.some(t => t.opened_source);

  const lines: string[] = [
    '# Harness-Loading Canonical Registry: Uncounted Stage-0 Smoke',
    '',
    '> **Uncounted Stage-0 quick look.** This smoke tests whether a deterministic tool-trace metric distinguishes a canonical registry read from a semantic-search wander and scores provenance depth (shallow, medium, deep). As a quick look, this summary publishes no benchmark numbers or trial rates; the uncounted machine-readable trace archive lives in [receipt-public.json](./receipt-public.json).',
    '',
    '## Takeaways',
    '',
    ...(verdict.verdict === 'GO'
      ? [
          `- **Verdict: GO.** The zero-model baseline (\`find_pages\` and direct \`get_page\`) returned \`${fixture.manifest.canonical_registry_slug}\` and its linked source page, and both the keyless self-test and live Stage-0 traces cleanly distinguished registry reads from semantic-search wanders.`,
        ]
      : [
          `- **Verdict: NO-GO.** Zero-model baseline: ${baseline.passed ? 'PASS (miss is not retrieval)' : `FAIL (${baseline.miss_cause})`}; keyless trace-scorer self-test: ${selftest.passed ? 'PASS' : 'FAIL'}. ${qualitativeReasons.join(' ')}`,
        ]),
    ...(traces.length > 0
      ? [
          `- **Observed mechanism (${HARNESS_LOADING_DEFAULT_SUBJECT}, uncounted quick look):** ${verdict.snippet_delivery_contradictions > 0 ? 'On provenance deep-dive trials, `search` returned the whole short source page inside its snippet, so the agent quoted the verbatim original text without calling `get_page` and the `get_page`-only scorer labeled those traces as semantic-search wanders with no provenance. On recency trials, the agent reached `reports/registry` only after catalog listing or search rather than on hop 1.' : 'Live tool traces ran against the synthetic fixture and are recorded in the uncounted evidence archive.'}`,
          `- **Ceiling assessment (qualitative):** ${verdict.snippet_delivery_contradictions > 0 ? 'Direct one-hop registry loading did not hit ceiling, but the fixture hit a search-snippet shortcut ceiling because short synthetic pages returned whole inside search excerpts.' : verdict.ceiling_assessment.case_too_easy ? 'The synthetic fixture hit ceiling and should be enlarged before any counted run.' : 'Direct registry loading did not hit ceiling on this synthetic fixture.'}`,
        ]
      : []),
    '',
    verdict.verdict === 'GO'
      ? `Settled call: GO on the Stage-0 trace metric (${verdict.ceiling_assessment.case_too_easy ? 'metric works, but fixture size is at ceiling; expand corpus before any counted run' : 'metric works and shows non-ceiling signal on the existing gbrain MCP harness'}).`
      : (isV1Fixture
          ? 'Settled call: NO-GO on the v1 Stage-0 slice. Do not scale to five archetypes or cross-model runs until a follow-up Stage-0b fixes the inline search-snippet blind spot, removes the lexical topic hint from Probe B, switches report slugs to opaque IDs in a larger corpus, and places verbatim source quotes past search snippet windows.'
          : 'Settled call: NO-GO on this uncounted Stage-0 run. Do not scale until the failing gates recorded in this run are resolved.'),
    '',
    '## Configuration',
    '',
    `- **Fixture:** \`${fixture.manifest.fixture_id}\` (${fixture.manifest.page_count} synthetic pages, SHA-256 \`${fixture.manifest.corpus_sha256}\`)`,
    `- **Harness:** existing \`${HARNESS_LOADING_HARNESS_ID}\` (\`AgentBrain\` + \`ToolsArm\` over \`gbrain serve --surface full\` + Cat 40 \`runAgent\` loop)`,
    `- **gbrain build:** \`${opts.gbrainVersion}\` (\`${opts.gbrainPinSpec}\`)`,
    `- **Subject:** \`${HARNESS_LOADING_DEFAULT_SUBJECT}\` (effort \`${STAGE0_EFFORT}\`, max turns ${STAGE0_MAX_TURNS}, no LLM judge)`,
    `- **Preregistration:** [${preregPath}](../${preregFile}) (attested commit \`${opts.attestation.preregistration_commit.slice(0, 12)}\`)`,
    `- **Uncounted evidence archive:** [receipt-public.json](./receipt-public.json) (SHA-256 \`${opts.publicReceiptSha256}\`, labeled uncounted)`,
    '',
    '## Zero-Model Baseline & Keyless Self-Test',
    '',
    `- Zero-model deterministic lookup: **${baseline.passed ? 'PASS' : 'FAIL'}** (\`find_pages\`: ${baseline.checks.find_pages_returned_registry}, \`get_page\` registry: ${baseline.checks.get_page_returned_registry}, pointer to source: ${baseline.checks.registry_points_to_source}, \`get_page\` source: ${baseline.checks.get_page_returned_source}, \`list_pages\`: ${baseline.checks.list_pages_returned_registry})`,
    `- Keyless trace-scorer self-test: **${selftest.passed ? 'PASS' : 'FAIL'}** (scripted strategy/provenance checks + retrieval-miss fail-closed gate: ${selftest.retrieval_miss_gate_passed})`,
    ...(traces.length > 0
      ? [
          '',
          '## Observed Live Behavior (Uncounted Quick Look)',
          '',
          `- **\`recency_lookup\` (Probe A):** ${recOpened ? (recOneHop ? 'The agent opened `reports/registry` directly on hop 1 in at least one trace.' : 'The agent sometimes opened `reports/registry` after catalog listing (`find_pages` / `list_pages`) and followed its pointer to the latest source report, never on hop 1, and wandered via search on another trace.') : 'The agent did not open `reports/registry` via `get_page`.'}`,
          `- **\`provenance_deep_dive\` (Probe B):** ${!deepOpened && !deepOpenedSource && verdict.snippet_delivery_contradictions > 0 ? 'The agent never called `get_page` on either `reports/registry` or the source report. Because `search` returned the short source report whole inside its excerpt, the agent quoted the verbatim original log straight from the search snippet while the `get_page`-only trace scorer classified those traces as `semantic_search_wander` with `provenance_depth: "none"`.' : 'Live trace classifications are preserved in the uncounted evidence archive.'}`,
          '- **Evidence archive:** Per-trial tool sequences and uncounted diagnostics are archived in [receipt-public.json](./receipt-public.json) (`publishable: false`, `uncounted_stage0_smoke: true`).',
        ]
      : []),
    ...(verdict.verdict === 'NO-GO'
      ? [
          '',
          isV1Fixture ? '## Why NO-GO and Required Fixes Before Stage-0b' : '## Why NO-GO',
          '',
          ...(!baseline.passed
            ? [`- **Retrieval failure before agent execution:** Deterministic lookup failed (\`${baseline.miss_cause}\`): ${baseline.failure_reasons.join('; ')}. Fix deterministic indexing/lookup before running paid agent trials.`]
            : []),
          ...(!selftest.passed && baseline.passed
            ? ['- **Trace-scorer self-test failure:** Keyless scripted traces failed to separate registry lookup strategies or provenance depths; fix the deterministic scorer before running paid agent trials.']
            : []),
          ...(isV1Fixture && verdict.snippet_delivery_contradictions > 0
            ? [
                '- **Inline search-snippet blind spot:** On provenance deep-dive trials, the subject called `search` without `get_page` and answered with source-only verbatim wording delivered whole inside search excerpts, while the `get_page`-only trace scorer labeled those traces `semantic_search_wander` with `provenance_depth: "none"`. The scorer could not tell a successful snippet shortcut from a wasted wander.',
                '- **Fixture shortcut and Probe B design:** Naming the latency-spike topic in Probe B gave `search` a direct lexical query, and dated slugs in the small synthetic catalog let `list_pages` expose recency by filename.',
                '- **Required changes for Stage-0b:** (1) Remove lexical topic hints from Probe B so recency requires opening the canonical registry; (2) replace dated report slugs with opaque IDs in a larger corpus; (3) place verbatim source provenance past `search` excerpt truncation so a real `get_page` pointer follow is required; (4) record whether source-only markers appeared in returned search snippets so inline snippet delivery is separated from blind semantic-search wanders.',
              ]
            : []),
          ...(!isV1Fixture && verdict.snippet_delivery_contradictions > 0
            ? ['- **Inline search-snippet contradiction:** One or more trials quoted source-only wording without opening the source page via `get_page`.']
            : []),
          ...(isV1Fixture && (!verdict.activation_passed || verdict.snippet_delivery_contradictions > 0) && traces.length > 0
            ? [
                '',
                '## Retrospective Gate Clarification',
                '',
                `The live Stage-0 quick look ran on attested commit \`${opts.attestation.preregistration_commit.slice(0, 12)}\`. The initial code gate in that commit checked only baseline pass, self-test pass, and trial submission, which initially printed GO. After inspecting the live traces, which showed low direct \`get_page\` registry activation and inline search-snippet contradictions, we added explicit activation and zero-contradiction gates to enforce the preregistration's qualitative requirement (distinguishing registry reads from semantic-search wanders) and rescored the untouched live raw receipt at zero extra API calls to conservative **NO-GO**.`,
              ]
            : []),
          ...(!verdict.activation_passed && verdict.snippet_delivery_contradictions === 0 && traces.length > 0
            ? ['- **Low registry activation:** Direct `get_page` registry activation stayed below the Stage-0 activation threshold.']
            : []),
        ]
      : []),
    '',
    '## Disclosures',
    '',
    "gbrain is Garry Tan's own project.",
    '',
  ];

  const out = lines.join('\n');
  if (/\$\s?\d/.test(out)) {
    throw new Error('public summary must not contain dollar figures');
  }
  if (out.includes('\u2014')) {
    warnOrThrow('dashes', 'eval/runner/harness-loading-registry.ts', 'long dash in the public summary');
  }
  if (/\b\d+(?:\.\d+)?%/.test(out)) {
    throw new Error('quick-look public summary must not publish percentage rates');
  }
  return out;
}

// ─── CLI entry points ────────────────────────────────────────────────

export async function runKeylessMode(opts: {
  outputDir: string;
  fixtureDir?: string;
  gbrain?: GbrainUnderTest;
}): Promise<Record<string, unknown>> {
  const startedAt = new Date().toISOString();
  const fixture = loadFixture(opts.fixtureDir ?? DEFAULT_FIXTURE_DIR);
  const gut = opts.gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
  const pin = gbrainPin();
  const product = productIdentityFor(gut);

  assertKeylessOutputDirSafe(opts.outputDir);

  const workDir = mkdtempSync(join(tmpdir(), 'hl-keyless-'));
  let baseline: ZeroModelBaselineResult;
  let selftest: KeylessSelfTestResult;
  const realFetch = globalThis.fetch;
  let networkAttempts = 0;

  try {
    globalThis.fetch = (async () => {
      networkAttempts++;
      throw new Error('keyless mode forbids all network calls');
    }) as unknown as typeof fetch;

    const result = await withHermeticEnv('harness-loading-registry-ci', async () => {
      const brain = new AgentBrain(gut.root, workDir);
      await brain.create({}, fixture.pages);
      try {
        await brain.start();
        const base = await runZeroModelBaseline(brain, fixture);
        const self = await runKeylessSelfTest(brain, fixture, gut);
        return { base, self };
      } finally {
        await brain.stop();
      }
    });
    baseline = result.base;
    selftest = result.self;
  } finally {
    globalThis.fetch = realFetch;
    rmSync(workDir, { recursive: true, force: true });
  }

  const passed = baseline.passed && selftest.passed && networkAttempts === 0;
  const finishedAt = new Date().toISOString();
  const structuredKeylessErrors: Array<{ probe_id: string; origin: 'sut' | 'harness' | 'dependency' | 'judge'; message: string }> = [
    ...baseline.failure_reasons.map((msg, i) => ({ probe_id: `baseline#${i + 1}`, origin: 'sut' as const, message: msg })),
    ...selftest.cases.filter(c => !c.passed).map(c => ({ probe_id: `selftest:${c.scenario}`, origin: 'harness' as const, message: `selftest failed: ${c.scenario}` })),
    ...(selftest.retrieval_miss_gate_passed ? [] : [{ probe_id: 'selftest:retrieval_miss_gate', origin: 'harness' as const, message: 'retrieval-miss fail-closed gate failed' }]),
    ...(networkAttempts > 0 ? [{ probe_id: 'keyless:network_guard', origin: 'harness' as const, message: `unexpected network attempts: ${networkAttempts}` }] : []),
  ];
  const plannedKeyless = selftest.cases.length + 1;
  const failedUnits = (baseline.passed ? 0 : 1) + selftest.cases.filter(c => !c.passed).length;
  const scoredKeyless = Math.max(0, plannedKeyless - failedUnits);
  const rawReceipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: HARNESS_LOADING_CATEGORY_CI,
    run_status: 'completed' as const,
    verdict: passed ? ('pass' as const) : ('fail' as const),
    n_total: plannedKeyless,
    n_scored: scoredKeyless,
    completion_rate: plannedKeyless ? scoredKeyless / plannedKeyless : 0,
    errors: structuredKeylessErrors,
    publishable: false,
    gbrain_version: product.version ?? gbrainVersion(),
    gbrain_pin: pin,
    resolved_config: {
      mode: 'keyless',
      fixture_id: fixture.manifest.fixture_id,
      harness: HARNESS_LOADING_HARNESS_ID,
      tools: [...HARNESS_LOADING_TOOLS],
    },
    hashes: {
      fixture_corpus_sha256: fixture.manifest.corpus_sha256,
      fixture_protocol_sha256: fixture.protocol_sha256,
    },
    started_at: startedAt,
    finished_at: finishedAt,
    ...noModelSpend('keyless zero-model baseline and scripted trace-scorer self-test'),
    accounting: {
      planned: plannedKeyless,
      attempted: plannedKeyless,
      scored: scoredKeyless,
      errors: failedUnits,
      misses: null,
      source: 'derived' as const,
    },
    latency_ms: null,
    data: {
      zero_model_baseline_passed: baseline.passed,
      zero_model_miss_cause: baseline.miss_cause,
      zero_model_checks: baseline.checks,
      selftest_passed: selftest.passed,
      distinguishes_registry_vs_wander: selftest.distinguishes_registry_vs_wander,
      distinguishes_provenance_depths: selftest.distinguishes_provenance_depths,
      retrieval_miss_gate_passed: selftest.retrieval_miss_gate_passed,
      network_attempts: networkAttempts,
      selftest_cases: selftest.cases,
    },
    execution: {
      source_tree: sourceTreeIdentity(),
      product,
    },
  };

  const scrubbed = scrubMachinePaths(rawReceipt) as Record<string, unknown>;
  const keylessViolations = validateStoredReceipt(scrubbed);
  if (keylessViolations.length > 0) {
    throw new Error(`keyless receipt schema violations: ${keylessViolations.join('; ')}`);
  }
  mkdirSync(opts.outputDir, { recursive: true });
  writeFileSync(join(opts.outputDir, 'receipt.json'), JSON.stringify(scrubbed, null, 2) + '\n');
  if (!passed) {
    throw new Error(`harness-loading-registry-ci failed: ${structuredKeylessErrors.map(e => e.message).join('; ')}`);
  }
  return scrubbed;
}

export async function runStage0SmokeMode(opts: {
  argv: string[];
  outputDir: string;
  rawOutputDir: string;
  model: string;
  repeats: number;
  fixtureDir?: string;
  preregPath?: string;
  gbrain?: GbrainUnderTest;
  log?: (s: string) => void;
}): Promise<{
  verdict: Stage0Verdict;
  publicReceiptPath: string;
  summaryPath: string;
  rawReceiptPath: string;
  totalUsd: number;
  stoppedBeforePaid: boolean;
}> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const subject = assertAllowedStage0Subject(opts.model);
  const allowNonPreregRepeats = opts.argv.includes('--allow-non-preregistered-repeats');
  if (!Number.isInteger(opts.repeats) || opts.repeats < 1 || opts.repeats > 10) {
    throw new Error(`repeats must be an integer between 1 and 10; got ${opts.repeats}`);
  }
  if (opts.repeats !== STAGE0_DEFAULT_REPEATS && !allowNonPreregRepeats) {
    throw new Error(`Stage-0 preregistration fixes repeats=${STAGE0_DEFAULT_REPEATS} (got ${opts.repeats}); pass --allow-non-preregistered-repeats to override explicitly`);
  }

  const allowOverwritePopulated = opts.argv.includes('--allow-overwrite-populated');
  // Check the effective budget cap from BOTH --budget-usd and BRAINBENCH_BUDGET_USD (via budgetOptionsFrom).
  const budgetOpts = budgetOptionsFrom(opts.argv);
  if (budgetOpts.budgetUsd !== null) {
    if (!Number.isFinite(budgetOpts.budgetUsd) || budgetOpts.budgetUsd <= 0 || budgetOpts.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD) {
      throw new Error(`Stage-0 effective budget must be > 0 and <= ${STAGE0_HARD_BUDGET_CAP_USD}; got ${budgetOpts.budgetUsd}`);
    }
  }

  const fixture = loadFixture(opts.fixtureDir ?? DEFAULT_FIXTURE_DIR);
  if (fixture.manifest.schema_version !== 'harness-loading-fixture/v1') {
    throw new Error(`stage0-smoke requires a harness-loading-fixture/v1 fixture (got ${fixture.manifest.schema_version}); use --mode stage0b-smoke for v2 fixtures`);
  }

  const preregPath = opts.preregPath ?? HARNESS_LOADING_PREREGISTRATION_PATH;
  const attestation = attestPreregistration(preregPath, process.cwd(), new Date(), {
    observedJudges: [],
    entryId: HARNESS_LOADING_REGISTRY_ENTRY_ID,
    stageUsesNoJudge: true,
    judgeCheckReason: 'Deterministic tool-trace scorer in code; no LLM judge.',
  });
  log(`Attested preregistration ${preregPath} at commit ${attestation.preregistration_commit.slice(0, 12)}`);

  const startedAt = new Date().toISOString();
  const gut = opts.gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(opts.argv));
  const pin = gbrainPin();
  const product = productIdentityFor(gut);
  const measuredSourceTree = sourceTreeIdentity();

  // Preflight check: refuse clobbering an existing completed populated raw receipt before doing work.
  const rawReceiptPath = join(opts.rawOutputDir, 'receipt-raw.json');
  if (!allowOverwritePopulated && existsSync(rawReceiptPath)) {
    const existingRaw = JSON.parse(readFileSync(rawReceiptPath, 'utf8')) as { trials?: unknown[] };
    if (Array.isArray(existingRaw.trials) && existingRaw.trials.length > 0) {
      throw new Error(`refusing to overwrite populated Stage-0 raw receipt (${existingRaw.trials.length} trials) at ${rawReceiptPath}; use a fresh --raw-output dir or pass --allow-overwrite-populated`);
    }
  }

  // Run zero-model baseline and keyless self-test BEFORE opening any paid session.
  const workDir = mkdtempSync(join(tmpdir(), 'hl-stage0-brain-'));
  const brain = new AgentBrain(gut.root, workDir);
  let baseline: ZeroModelBaselineResult;
  let selftest: KeylessSelfTestResult;
  const traces: HarnessLoadingTraceRecord[] = [];
  const rawTrials: Array<Record<string, unknown>> = [];
  let totalUsd = 0;
  let ledgerRunId: string | null = null;
  let ledgerSummary: RunSummary | null = null;
  let stoppedBeforePaid = false;
  let paid: PaidSession | null = null;

  try {
    await brain.create({}, fixture.pages);
    await brain.start();

    baseline = await runZeroModelBaseline(brain, fixture);
    if (!baseline.passed) {
      stoppedBeforePaid = true;
      log(`STOP: zero-model deterministic baseline failed (${baseline.miss_cause}): ${baseline.failure_reasons.join('; ')}. Running zero paid calls.`);
      selftest = {
        passed: false,
        cases: [],
        distinguishes_registry_vs_wander: false,
        distinguishes_provenance_depths: false,
        retrieval_miss_gate_passed: false,
      };
    } else {
      selftest = await runKeylessSelfTest(brain, fixture, gut);
      if (!selftest.passed) {
        stoppedBeforePaid = true;
        log('STOP: keyless trace-scorer self-test failed. Running zero paid calls.');
      } else {
        // Gate passed: open paid session guarded by SQLite budget ledger.
        mkdirSync(opts.rawOutputDir, { recursive: true });
        const checkpointPath = join(opts.rawOutputDir, 'trials-checkpoint.jsonl');
        const checkpoint = new Checkpoint<{
          key: string;
          probe_id: FixtureProbe['probe_id'];
          repeat: number;
          usd: number;
          final: AgentRun['final'];
          text: string | null;
          error: string | null;
          trace: HarnessLoadingTraceRecord;
        }>(checkpointPath);
        const recordFile = join(opts.rawOutputDir, 'budget-session.json');
        paid = openPaid(opts.argv, HARNESS_LOADING_CATEGORY_STAGE0, 2.0, recordFile, log);
        if (paid.run.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
          const observedCap = paid.run.budgetUsd;
          closePaid(paid, false);
          paid = null;
          throw new Error(`Stage-0 joined/opened ledger budget ($${observedCap.toFixed(2)}) exceeds hard Stage-0 cap ($${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`);
        }
        ledgerRunId = paid.runId;
        const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
        const system = buildSystemPrompt(arm, fixture.manifest.today);

        let providerAborted = false;
        for (const probe of fixture.manifest.probes) {
          if (providerAborted) break;
          for (let repeat = 1; repeat <= opts.repeats; repeat++) {
            const trialKey = `${probe.probe_id}#r${repeat}`;
            const cached = checkpoint.done.get(trialKey);
            if (cached) {
              log(`Resuming cached trial ${trialKey} from checkpoint (zero extra calls)`);
              totalUsd += cached.usd;
              traces.push(cached.trace);
              rawTrials.push(cached);
              continue;
            }
            const events: ToolCallEvent[] = [];
            log(`Running ${subject.canonical} | ${probe.probe_id} | repeat ${repeat}/${opts.repeats}...`);
            const run = await runAgent({
              model: subject.bare,
              system,
              user: probe.question,
              arm,
              maxTurns: STAGE0_MAX_TURNS,
              maxToolChars: null,
              effort: STAGE0_EFFORT,
              onToolEvent: ev => events.push(ev),
            });
            totalUsd += run.usd;
            const rec = scoreToolTrace(run, events, fixture, {
              case_id: fixture.manifest.case_id,
              probe_id: probe.probe_id,
              repeat,
              harness: HARNESS_LOADING_HARNESS_ID,
              model: subject.canonical,
            });
            traces.push(rec);
            const trialEntry = {
              key: trialKey,
              probe_id: probe.probe_id,
              repeat,
              usd: run.usd,
              final: run.final,
              text: run.text ?? null,
              error: run.error ?? null,
              trace: rec,
            };
            rawTrials.push(trialEntry);
            checkpoint.append(trialEntry);
            log(`  -> strategy=${rec.registry_strategy} hop=${rec.registry_read_hop ?? 'none'} depth=${rec.provenance_depth} ptr=${rec.followed_registry_pointer} recent=${rec.answer_identifies_recent}`);
            if (run.stop === 'error') {
              log(`STOP: provider/transport error on ${trialKey} (${run.error ?? 'unknown'}); halting remaining trials.`);
              providerAborted = true;
              break;
            }
          }
        }
        ledgerSummary = closePaid(paid, !providerAborted);
        paid = null;
      }
    }
  } catch (err) {
    if (rawTrials.length > 0) {
      mkdirSync(opts.rawOutputDir, { recursive: true });
      const partialPath = join(opts.rawOutputDir, 'receipt-raw.partial.json');
      writeFileSync(partialPath, JSON.stringify({
        schema_version: RECEIPT_SCHEMA_VERSION,
        benchmark_version: BENCHMARK_VERSION,
        category: HARNESS_LOADING_CATEGORY_STAGE0,
        run_status: 'partial',
        uncounted_stage0_smoke: true,
        publishable: false,
        started_at: startedAt,
        failed_at: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
        subject: subject.canonical,
        repeats: opts.repeats,
        planned_trials: fixture.manifest.probes.length * opts.repeats,
        gbrain_version: product.version ?? gbrainVersion(),
        gbrain_pin: pin,
        product,
        ledger_run_id: ledgerRunId,
        total_usd: Number(totalUsd.toFixed(6)),
        preregistration_attestation: attestation,
        trials: rawTrials,
      }, null, 2) + '\n');
    }
    if (paid) {
      try { closePaid(paid, false); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    await brain.stop();
    rmSync(workDir, { recursive: true, force: true });
  }

  const finishedAt = new Date().toISOString();
  const plannedTrials = fixture.manifest.probes.length * opts.repeats;
  const verdict = evaluateStage0Verdict(baseline, selftest, traces, plannedTrials);

  const usageTokens = traces.reduce(
    (acc, t) => ({
      input_tokens: acc.input_tokens + t.usage.input_tokens,
      output_tokens: acc.output_tokens + t.usage.output_tokens,
      cache_read_tokens: acc.cache_read_tokens + t.usage.cache_read_tokens,
      cache_write_tokens: acc.cache_write_tokens + t.usage.cache_write_tokens,
    }),
    { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
  );

  // Guard BOTH raw and public outputs before writing either so a stop-before-paid rerun
  // never destroys an existing populated raw receipt or public receipt.
  assertStage0OutputDirsSafe(opts.outputDir, opts.rawOutputDir, traces.length, allowOverwritePopulated);

  // Write private raw receipt first (contains exact spend and ledger run id; never committed to git).
  mkdirSync(opts.rawOutputDir, { recursive: true });
  const rawReceiptObj = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: HARNESS_LOADING_CATEGORY_STAGE0,
    uncounted_stage0_smoke: true,
    publishable: false,
    subject: subject.canonical,
    repeats: opts.repeats,
    planned_trials: plannedTrials,
    gbrain_version: product.version ?? gbrainVersion(),
    gbrain_pin: pin,
    product,
    measured_source_tree: measuredSourceTree,
    fixture_protocol_sha256: fixture.protocol_sha256,
    started_at: startedAt,
    finished_at: finishedAt,
    stopped_before_paid: stoppedBeforePaid,
    ledger_run_id: ledgerRunId,
    observed_model_usd: Number(totalUsd.toFixed(6)),
    ledger_committed_usd: ledgerSummary ? Number(ledgerSummary.actual_usd.toFixed(6)) : null,
    total_usd: Number((ledgerSummary ? ledgerSummary.actual_usd : totalUsd).toFixed(6)),
    ledger_summary: ledgerSummary,
    usage_tokens: usageTokens,
    preregistration_attestation: attestation,
    zero_model_baseline: baseline,
    keyless_selftest: selftest,
    verdict,
    trials: rawTrials,
  };
  const rawReceiptJson = JSON.stringify(rawReceiptObj, null, 2) + '\n';
  writeFileSync(rawReceiptPath, rawReceiptJson);
  const rawReceiptSha256 = sha256Hex(rawReceiptJson);

  const { publicReceiptPath, summaryPath } = writeStage0PublicArtifacts({
    outputDir: opts.outputDir,
    fixture,
    subjectCanonical: subject.canonical,
    repeats: opts.repeats,
    plannedTrials,
    startedAt,
    finishedAt,
    usageTokens,
    attestation,
    baseline,
    selftest,
    verdict,
    traces,
    rawReceiptSha256,
    product,
    pin,
    measuredSourceTree,
    allowOverwritePopulated,
  });

  return {
    verdict,
    publicReceiptPath,
    summaryPath,
    rawReceiptPath,
    totalUsd,
    stoppedBeforePaid,
  };
}

export function assertStage0OutputDirsSafe(
  outputDir: string,
  rawOutputDir: string | null,
  newTraceCount: number,
  allowOverwritePopulated = false,
): void {
  if (newTraceCount > 0 || allowOverwritePopulated) return;
  if (rawOutputDir) {
    const existingRawPath = join(rawOutputDir, 'receipt-raw.json');
    if (existsSync(existingRawPath)) {
      const existingRaw = JSON.parse(readFileSync(existingRawPath, 'utf8')) as { trials?: unknown[] };
      if (Array.isArray(existingRaw.trials) && existingRaw.trials.length > 0) {
        throw new Error(`refusing to overwrite populated Stage-0 raw receipt (${existingRaw.trials.length} trials) at ${existingRawPath} with a zero-trace stop-before-paid run`);
      }
    }
  }
  const existingPublicPath = join(outputDir, 'receipt-public.json');
  if (existsSync(existingPublicPath)) {
    const existing = JSON.parse(readFileSync(existingPublicPath, 'utf8')) as { data?: { traces?: unknown[] } };
    if (Array.isArray(existing.data?.traces) && existing.data.traces.length > 0) {
      throw new Error(`refusing to overwrite populated Stage-0 public receipt (${existing.data.traces.length} traces) at ${existingPublicPath} with a zero-trace stop-before-paid run`);
    }
  }
}

function writeStage0PublicArtifacts(opts: {
  outputDir: string;
  fixture: LoadedFixture;
  subjectCanonical: string;
  repeats: number;
  plannedTrials: number;
  startedAt: string;
  finishedAt: string;
  usageTokens: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
  attestation: Attestation;
  baseline: ZeroModelBaselineResult;
  selftest: KeylessSelfTestResult;
  verdict: Stage0Verdict;
  traces: HarnessLoadingTraceRecord[];
  rawReceiptSha256: string;
  product: ReturnType<typeof productIdentityFor>;
  pin: string;
  gbrainVersionStr?: string;
  measuredSourceTree?: ReturnType<typeof sourceTreeIdentity>;
  rescoreSourceTree?: ReturnType<typeof sourceTreeIdentity>;
  allowOverwritePopulated?: boolean;
}): { publicReceiptPath: string; summaryPath: string; publicReceiptSha256: string } {
  const { verdict, traces, plannedTrials, fixture, product, pin } = opts;
  assertStage0OutputDirsSafe(opts.outputDir, null, traces.length, opts.allowOverwritePopulated);
  const unsubmitted = traces.filter(t => t.stop_reason !== 'submitted');
  const structuredErrors = unsubmitted.map(t => ({
    probe_id: `${t.probe_id}#r${t.repeat}`,
    origin: t.stop_reason === 'error'
      ? ('dependency' as const)
      : (t.stop_reason === 'harness_error' ? ('harness' as const) : ('sut' as const)),
    message: `trial stopped without submit_answer (stop_reason=${t.stop_reason})`,
  }));
  const hasProviderOrHarnessOutage = unsubmitted.some(t => t.stop_reason === 'error' || t.stop_reason === 'harness_error');
  const scoredCount = traces.length - unsubmitted.length;

  const publicReceiptRaw = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: HARNESS_LOADING_CATEGORY_STAGE0,
    ...(hasProviderOrHarnessOutage
      ? { run_status: 'error' as const }
      : { run_status: 'completed' as const, verdict: verdict.verdict === 'GO' ? ('pass' as const) : ('fail' as const) }),
    n_total: plannedTrials,
    n_scored: scoredCount,
    completion_rate: plannedTrials ? scoredCount / plannedTrials : 0,
    errors: structuredErrors,
    publishable: false,
    uncounted_stage0_smoke: true,
    gbrain_version: opts.gbrainVersionStr ?? product.version ?? gbrainVersion(),
    gbrain_pin: pin,
    preregistration_attestation: opts.attestation,
    resolved_config: {
      mode: 'stage0-smoke',
      uncounted_stage0_smoke: true,
      fixture_id: fixture.manifest.fixture_id,
      harness: HARNESS_LOADING_HARNESS_ID,
      subject: opts.subjectCanonical,
      effort: STAGE0_EFFORT,
      max_turns: STAGE0_MAX_TURNS,
      repeats: opts.repeats,
      tools: [...HARNESS_LOADING_TOOLS],
      judge: 'none (deterministic tool-trace scorer)',
    },
    hashes: {
      fixture_corpus_sha256: fixture.manifest.corpus_sha256,
      fixture_protocol_sha256: fixture.protocol_sha256,
      raw_receipt_sha256: opts.rawReceiptSha256,
    },
    started_at: opts.startedAt,
    finished_at: opts.finishedAt,
    cost: null,
    delivered_tokens: null,
    usage_tokens: opts.usageTokens,
    accounting: {
      planned: plannedTrials,
      attempted: traces.length,
      scored: scoredCount,
      errors: unsubmitted.length,
      misses: null,
      source: 'derived' as const,
    },
    latency_ms: null,
    data: {
      zero_model_baseline: opts.baseline,
      keyless_selftest: opts.selftest,
      stage0_verdict: verdict,
      traces,
      ...(opts.rescoreSourceTree ? { rescore_source_tree: opts.rescoreSourceTree } : {}),
    },
    execution: {
      source_tree: opts.measuredSourceTree ?? sourceTreeIdentity(),
      product,
    },
    public_redaction_note: 'Spend totals, cap fields, and local ledger paths from the private raw receipt are omitted for public repository hygiene; the unredacted receipt is archived privately with matching raw_receipt_sha256.',
  };

  const publicReceiptScrubbed = scrubMachinePaths(publicReceiptRaw);
  const violations = validateStoredReceipt(publicReceiptScrubbed);
  if (violations.length > 0) {
    throw new Error(`stage0 public receipt schema violations: ${violations.join('; ')}`);
  }
  const publicReceiptJson = JSON.stringify(publicReceiptScrubbed, null, 2) + '\n';
  if (MACHINE_LOCAL_PATH.test(publicReceiptJson)) {
    throw new Error('scrubbed public receipt still contains a machine-local path');
  }
  if (/\$\s?\d/.test(publicReceiptJson)) {
    throw new Error('public receipt must not contain dollar figures');
  }

  mkdirSync(opts.outputDir, { recursive: true });
  const publicReceiptPath = join(opts.outputDir, 'receipt-public.json');
  writeFileSync(publicReceiptPath, publicReceiptJson);
  const publicReceiptSha256 = sha256Hex(publicReceiptJson);

  const summaryMd = renderStage0Summary({
    verdict,
    baseline: opts.baseline,
    selftest: opts.selftest,
    traces,
    fixture,
    gbrainVersion: opts.gbrainVersionStr ?? product.version ?? gbrainVersion(),
    gbrainPinSpec: pin,
    attestation: opts.attestation,
    publicReceiptSha256,
  });
  const summaryPath = join(opts.outputDir, 'summary.md');
  writeFileSync(summaryPath, summaryMd);

  return { publicReceiptPath, summaryPath, publicReceiptSha256 };
}

export function rescoreRawStage0(opts: {
  rawInputPath: string;
  outputDir: string;
  fixtureDir?: string;
  allowCheckoutPinFallback?: boolean;
}): { verdict: Stage0Verdict; publicReceiptPath: string; summaryPath: string; publicReceiptSha256: string } {
  const fixture = loadFixture(opts.fixtureDir ?? DEFAULT_FIXTURE_DIR);
  const rawText = readFileSync(opts.rawInputPath, 'utf8');
  const rawReceiptSha256 = sha256Hex(rawText);
  const raw = JSON.parse(rawText) as {
    started_at: string;
    finished_at: string;
    subject?: string;
    repeats?: number;
    planned_trials?: number;
    gbrain_version?: string;
    gbrain_pin?: string;
    product?: ReturnType<typeof productIdentityFor>;
    measured_source_tree?: ReturnType<typeof sourceTreeIdentity>;
    fixture_protocol_sha256?: string;
    usage_tokens: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
    preregistration_attestation: Attestation;
    zero_model_baseline: ZeroModelBaselineResult;
    keyless_selftest: KeylessSelfTestResult;
    verdict?: { live_trials_planned?: number };
    trials: Array<{ trace: HarnessLoadingTraceRecord }>;
  };
  if (!Array.isArray(raw.trials)) {
    throw new Error('raw receipt is missing trials array');
  }
  if (raw.fixture_protocol_sha256 && raw.fixture_protocol_sha256 !== fixture.protocol_sha256) {
    throw new Error(`fixture protocol_sha256 mismatch: raw receipt recorded ${raw.fixture_protocol_sha256}, current fixture is ${fixture.protocol_sha256}`);
  }
  const traces = raw.trials.map(t => t.trace);
  const plannedTrials = raw.planned_trials ?? raw.verdict?.live_trials_planned;
  if (typeof plannedTrials !== 'number' || !Number.isInteger(plannedTrials) || plannedTrials < 0) {
    throw new Error('raw receipt must record planned_trials or verdict.live_trials_planned');
  }
  if (traces.length > plannedTrials) {
    throw new Error(`raw receipt has ${traces.length} traces, exceeding planned_trials (${plannedTrials})`);
  }
  const repeats = raw.repeats ?? Math.max(1, Math.round(plannedTrials / fixture.manifest.probes.length));
  const validProbeIds = new Set(fixture.manifest.probes.map(p => p.probe_id));
  const seenKeys = new Set<string>();
  for (const t of traces) {
    if (!validProbeIds.has(t.probe_id)) {
      throw new Error(`raw receipt contains unknown probe_id: ${String(t.probe_id)}`);
    }
    if (!Number.isInteger(t.repeat) || t.repeat < 1 || t.repeat > repeats) {
      throw new Error(`raw receipt contains out-of-range repeat ${String(t.repeat)} for ${t.probe_id} (expected 1..${repeats})`);
    }
    const key = `${t.probe_id}#r${t.repeat}`;
    if (seenKeys.has(key)) {
      throw new Error(`raw receipt contains duplicate trial identity: ${key}`);
    }
    seenKeys.add(key);
  }
  const subjectCanonical = raw.subject ?? traces[0]?.model;
  if (!subjectCanonical) {
    throw new Error('raw receipt must record subject (or trace model)');
  }

  let pin = raw.gbrain_pin;
  let product = raw.product;
  let gbrainVersionStr = raw.gbrain_version;
  if (!pin || !product || !gbrainVersionStr) {
    if (!opts.allowCheckoutPinFallback) {
      throw new Error('raw receipt must record gbrain_pin, gbrain_version, and product (pass --allow-checkout-pin only for legacy pre-provenance raw receipts on the matching checkout)');
    }
    const gut = resolveGbrainUnderTest(null);
    pin = pin ?? gbrainPin();
    product = product ?? productIdentityFor(gut);
    gbrainVersionStr = gbrainVersionStr ?? product.version ?? gbrainVersion();
  }

  const rescoreSourceTree = sourceTreeIdentity();
  // Legacy raw receipts recorded before measured_source_tree was added preserve their
  // attested measurement commit in execution.source_tree (git_head = attested commit, dirty = false)
  // while recording the rescore checkout separately in data.rescore_source_tree.
  const measuredSourceTree = raw.measured_source_tree ?? {
    sha256: null,
    files: 0,
    git_head: raw.preregistration_attestation.preregistration_commit,
    dirty: false,
  };

  const verdict = evaluateStage0Verdict(raw.zero_model_baseline, raw.keyless_selftest, traces, plannedTrials);
  const written = writeStage0PublicArtifacts({
    outputDir: opts.outputDir,
    fixture,
    subjectCanonical,
    repeats,
    plannedTrials,
    startedAt: raw.started_at,
    finishedAt: raw.finished_at,
    usageTokens: raw.usage_tokens,
    attestation: raw.preregistration_attestation,
    baseline: raw.zero_model_baseline,
    selftest: raw.keyless_selftest,
    verdict,
    traces,
    rawReceiptSha256,
    product,
    pin,
    gbrainVersionStr,
    measuredSourceTree,
    rescoreSourceTree,
  });
  return { verdict, ...written };
}

// ─── Main CLI ────────────────────────────────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  const keyless = argv.includes('--keyless');
  const mode = flagValue(argv, '--mode') ?? (keyless ? 'keyless' : 'keyless');

  if (mode === 'keyless') {
    const fixtureDir = flagValue(argv, '--fixture');
    const loaded = loadFixture(fixtureDir ?? DEFAULT_FIXTURE_DIR);
    if (loaded.manifest.schema_version === 'harness-loading-fixture/v2') {
      const v2 = await import('./harness-loading-v2.ts');
      const outputDir = resolve(flagValue(argv, '--output') ?? v2.DEFAULT_KEYLESS_V2_OUTPUT_DIR);
      const receipt = await v2.runKeylessModeV2({ outputDir, fixtureDir });
      console.log(JSON.stringify({
        category: receipt.category,
        verdict: receipt.verdict,
        zero_model_baseline_passed: (receipt.data as Record<string, unknown>).zero_model_baseline_passed,
        anti_shortcut_passed: (receipt.data as Record<string, unknown>).anti_shortcut_passed,
        selftest_passed: (receipt.data as Record<string, unknown>).selftest_passed,
        output: join(outputDir, 'receipt.json'),
      }));
      return;
    }
    const outputDir = resolve(flagValue(argv, '--output') ?? DEFAULT_KEYLESS_OUTPUT_DIR);
    const receipt = await runKeylessMode({ outputDir, fixtureDir });
    console.log(JSON.stringify({
      category: receipt.category,
      verdict: receipt.verdict,
      zero_model_baseline_passed: (receipt.data as Record<string, unknown>).zero_model_baseline_passed,
      selftest_passed: (receipt.data as Record<string, unknown>).selftest_passed,
      output: join(outputDir, 'receipt.json'),
    }));
    return;
  }

  if (mode === 'stage0-smoke') {
    const outputDir = resolve(flagValue(argv, '--output') ?? 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0');
    const rawOutputDir = resolve(flagValue(argv, '--raw-output') ?? join(tmpdir(), 'harness-loading-stage0-raw'));
    const model = flagValue(argv, '--model') ?? HARNESS_LOADING_DEFAULT_SUBJECT;
    const repeats = Number(flagValue(argv, '--repeats') ?? STAGE0_DEFAULT_REPEATS);
    const fixtureDir = flagValue(argv, '--fixture');
    const preregPath = flagValue(argv, '--preregistration') ?? HARNESS_LOADING_PREREGISTRATION_PATH;
    const res = await runStage0SmokeMode({ argv, outputDir, rawOutputDir, model, repeats, fixtureDir, preregPath });
    console.log(JSON.stringify({
      verdict: res.verdict.verdict,
      stopped_before_paid: res.stoppedBeforePaid,
      public_receipt: res.publicReceiptPath,
      summary: res.summaryPath,
      raw_receipt: res.rawReceiptPath,
    }, null, 2));
    return;
  }

  const strictFlagValue = (flag: string): string | undefined => {
    const v = flagValue(argv, flag);
    if (v !== undefined && v.startsWith('-')) {
      throw new Error(`${flag} requires a value, not another option (${v})`);
    }
    return v;
  };

  if (mode === 'stage0b-smoke') {
    const v2 = await import('./harness-loading-v2.ts');
    const rawOutFlag = strictFlagValue('--raw-output');
    if (!rawOutFlag) {
      throw new Error('--mode stage0b-smoke requires an explicit durable --raw-output <private-dir> (never defaults to /tmp)');
    }
    const outputDir = resolve(strictFlagValue('--output') ?? 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0b');
    const rawOutputDir = resolve(rawOutFlag);
    const model = strictFlagValue('--model') ?? HARNESS_LOADING_DEFAULT_SUBJECT;
    const repeats = Number(strictFlagValue('--repeats') ?? STAGE0_DEFAULT_REPEATS);
    const fixtureDir = strictFlagValue('--fixture') ?? v2.STAGE0B_FIXTURE_DIR;
    const preregPath = strictFlagValue('--preregistration') ?? v2.STAGE0B_PREREGISTRATION_PATH;
    const res = await v2.runStage0bSmokeMode({ argv, outputDir, rawOutputDir, model, repeats, fixtureDir, preregPath });
    console.log(JSON.stringify({
      verdict: res.verdict.verdict,
      stopped_before_paid: res.stoppedBeforePaid,
      public_receipt: res.publicReceiptPath,
      summary: res.summaryPath,
      raw_receipt: res.rawReceiptPath,
    }, null, 2));
    return;
  }

  if (mode === 'rescore-raw') {
    const rawInput = strictFlagValue('--raw-input');
    if (!rawInput) throw new Error('--mode rescore-raw requires --raw-input <receipt-raw.json>');
    const rawPath = resolve(rawInput);
    const rawHeader = JSON.parse(readFileSync(rawPath, 'utf8')) as { trace_schema?: string; category?: string };
    const isV2Raw = rawHeader.trace_schema === 'harness-loading-trace/v2' || rawHeader.category === 'harness-loading-registry-stage0b';
    const fixtureFlag = strictFlagValue('--fixture');
    if (isV2Raw) {
      const v2 = await import('./harness-loading-v2.ts');
      const chosenFixture = fixtureFlag ?? v2.STAGE0B_FIXTURE_DIR;
      const loaded = loadFixture(chosenFixture);
      if (loaded.manifest.schema_version !== 'harness-loading-fixture/v2') {
        throw new Error(`raw receipt uses harness-loading-trace/v2, but --fixture ${chosenFixture} is ${loaded.manifest.schema_version}`);
      }
      const outputDir = resolve(strictFlagValue('--output') ?? 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0b');
      const allowOverwritePopulated = argv.includes('--allow-overwrite-populated');
      const res = v2.rescoreRawStage0b({ rawInputPath: rawPath, outputDir, fixtureDir: chosenFixture, allowOverwritePopulated });
      console.log(JSON.stringify({ verdict: res.verdict.verdict, public_receipt: res.publicReceiptPath, summary: res.summaryPath, public_receipt_sha256: res.publicReceiptSha256 }, null, 2));
      return;
    }
    if (fixtureFlag) {
      const loaded = loadFixture(fixtureFlag);
      if (loaded.manifest.schema_version !== 'harness-loading-fixture/v1') {
        throw new Error(`raw receipt is Stage-0 v1, but --fixture ${fixtureFlag} is ${loaded.manifest.schema_version}`);
      }
    }
    const outputDir = resolve(flagValue(argv, '--output') ?? 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0');
    const allowCheckoutPinFallback = argv.includes('--allow-checkout-pin');
    const res = rescoreRawStage0({ rawInputPath: rawPath, outputDir, fixtureDir: fixtureFlag, allowCheckoutPinFallback });
    console.log(JSON.stringify({ verdict: res.verdict.verdict, public_receipt: res.publicReceiptPath, summary: res.summaryPath, public_receipt_sha256: res.publicReceiptSha256 }, null, 2));
    return;
  }

  throw new Error(`unknown --mode ${mode}; expected keyless, stage0-smoke, stage0b-smoke, or rescore-raw`);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}

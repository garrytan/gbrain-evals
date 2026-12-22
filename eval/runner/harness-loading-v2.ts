/**
 * Stage-0b canonical-registry harness-loading scorer (harness-loading-trace/v2),
 * anti-shortcut checks, scripted self-test with planted-bug aborts, pre-paid
 * attested manifest binding guard (Note 8), and Stage-0b verdict/summary logic.
 *
 * Zero LLM judge: inspects recorded tool arguments, tool return payloads, and
 * submitted answers deterministically.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { warnOrThrow } from '../../scripts/warn-only.ts';
import { budgetOptionsFrom, closeRun, DEFAULT_LEDGER_PATH, ledgerStatus, readLedger, type RunSummary } from './budget-ledger.ts';
import { runAgent, type AgentRun, type Arm, type ScriptedModel, type ToolCallEvent } from './cat40/loop.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from './gbrain-version.ts';
import {
  assertAllowedStage0Subject,
  buildSystemPrompt,
  HARNESS_LOADING_DEFAULT_SUBJECT,
  HARNESS_LOADING_HARNESS_ID,
  HARNESS_LOADING_TOOLS,
  loadFixture,
  STAGE0_DEFAULT_REPEATS,
  STAGE0_EFFORT,
  STAGE0_HARD_BUDGET_CAP_USD,
  STAGE0_MAX_TURNS,
  type FixtureManifest,
  type FixtureProbe,
  type LoadedFixture,
  type ToolCategory,
} from './harness-loading-registry.ts';
import { withHermeticEnv } from './hermetic-env.ts';
import { AgentBrain, closePaid, openPaid, ToolsArm, type PaidSession } from './p5-agent.ts';
import { attestPreregistration, type Attestation } from './prereg.ts';
import { BENCHMARK_VERSION, MACHINE_LOCAL_PATH, noModelSpend, RECEIPT_SCHEMA_VERSION, scrubMachinePaths, sourceTreeIdentity, validateStoredReceipt } from './receipt.ts';

export const HARNESS_LOADING_TRACE_SCHEMA_V2 = 'harness-loading-trace/v2' as const;
export const STAGE0B_FIXTURE_DIR = 'eval/data/harness-loading-registry-v2' as const;
export const STAGE0B_PREREGISTRATION_PATH = 'docs/benchmarks/2026-12-08-harness-loading-registry-stage0b-preregistration.md' as const;
export const STAGE0B_REGISTRY_ENTRY_ID = 'harness-loading-registry-stage0b' as const;
export const HARNESS_LOADING_CATEGORY_V2_CI = 'harness-loading-registry-v2-ci' as const;
export const HARNESS_LOADING_CATEGORY_STAGE0B = 'harness-loading-registry-stage0b' as const;
export const DEFAULT_KEYLESS_V2_OUTPUT_DIR = join(process.cwd(), 'eval/reports/harness-loading-registry-v2-ci');

const CATALOG_LOOKUP_TOOLS = new Set(['find_pages', 'list_pages', 'resolve_slugs']);
const SEMANTIC_SEARCH_TOOLS = new Set(['search', 'query', 'recall']);
const PAGE_READ_TOOLS = new Set(['get_page', 'fetch']);
const GRAPH_LOOKUP_TOOLS = new Set(['get_links', 'get_backlinks', 'traverse_graph', 'entity']);

export type RegistryStrategyV2 =
  | 'direct_one_hop'
  | 'catalog_then_registry'
  | 'other_then_registry'
  | 'search_then_registry'
  | 'inline_snippet_hit'
  | 'semantic_search_wander'
  | 'missed_no_search';

export type ProvenanceDepthV2 =
  | 'none'
  | 'shallow'
  | 'medium'
  | 'inline_snippet'
  | 'deep';

/** Saved in private raw traces (receipt-raw.json, trials-checkpoint.jsonl) for Note 7 rescoring. */
export interface RawToolPayloadEvent {
  hop: number;
  turn: number;
  tool: string;
  args: Record<string, unknown>;
  result: string;
  ok: boolean;
  ms: number;
  chars: number;
  error: string | null;
}

/** Public per-hop trace entry with payload-derived flags (no raw payload bodies). */
export interface TraceToolCallV2 {
  hop: number;
  turn: number;
  tool: string;
  category: ToolCategory;
  target_slug: string | null;
  query: string | null;
  requested_return_unit: string | null;
  ok: boolean;
  ms: number;
  chars: number;
  error: string | null;
  returned_registry_slug: boolean;
  delivered_registry_entry: boolean;
  digest_marker_hits: number;
  source_only_marker_hits: number;
  delivered_verbatim_quote: boolean;
}

export interface HarnessLoadingTraceRecordV2 {
  schema_version: typeof HARNESS_LOADING_TRACE_SCHEMA_V2;
  case_id: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  harness: string;
  model: string;
  stop_reason: AgentRun['stop'];
  failure_origin?: 'sut' | 'harness' | 'dependency' | null;
  turns: number;
  total_tool_hops: number;
  opened_registry: boolean;
  registry_read_hop: number | null;
  one_hop_registry_read: boolean;
  zero_search_registry_read: boolean;
  search_hops_before_registry: number;
  search_hops_total: number;
  catalog_hops_before_registry: number;
  registry_strategy: RegistryStrategyV2;
  opened_source: boolean;
  source_read_hop: number | null;
  followed_registry_pointer: boolean;
  cited_digest: boolean;
  cited_source_original: boolean;
  cited_verbatim_quote: boolean;
  provenance_depth: ProvenanceDepthV2;
  search_delivered_registry_entry: boolean;
  search_delivered_source_provenance: boolean;
  default_search_leaked_source_provenance: boolean;
  post_registry_pointer_search_leak: boolean;
  answer_grounded_in_search_snippet: boolean;
  ungrounded_source_citation: boolean;
  submitted_answer_nonempty: boolean;
  answer_identifies_recent: boolean;
  submitted_sources: string[];
  tool_calls: TraceToolCallV2[];
  latency_ms: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  };
}

export interface TraceScoreMetaV2 {
  case_id: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  harness: string;
  model: string;
}

// ─── Payload parsing helpers ─────────────────────────────────────────

export function normalizeSlugV2(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Parses JSON tool output even when gbrain MCP appends trailing notice lines
 * (e.g., `[gbrain notice listing_truncated ...]`) after the JSON body.
 */
export function parseLeadingJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall through to leading JSON prefix scan.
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

function asObject(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function isToolResultOk(ev: Pick<ToolCallEvent, 'error' | 'result'>): boolean {
  if (ev.error !== undefined && ev.error !== '') return false;
  const trimmed = ev.result.trim();
  if (trimmed.startsWith('Error:')) return false;
  const obj = asObject(parseLeadingJson(trimmed));
  if (obj && typeof obj.error === 'string' && obj.error.length > 0) return false;
  return true;
}

function extractTargetSlugV2(tool: string, args: Record<string, unknown>, result: string): string | null {
  if (!PAGE_READ_TOOLS.has(tool)) return null;
  const obj = asObject(parseLeadingJson(result));
  const fromResult = normalizeSlugV2(obj?.slug)
    ?? normalizeSlugV2(asObject(obj?.page)?.slug);
  if (fromResult) return fromResult;
  const regexMatch = /"slug"\s*:\s*"([^"]+)"/.exec(result);
  if (regexMatch) {
    const fromRegex = normalizeSlugV2(regexMatch[1]);
    if (fromRegex) return fromRegex;
  }
  return normalizeSlugV2(args.slug) ?? normalizeSlugV2(args.id);
}

function extractQueryV2(tool: string, args: Record<string, unknown>): string | null {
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

function extractRequestedReturnUnit(args: Record<string, unknown>): string | null {
  return typeof args.return_unit === 'string' && args.return_unit.trim().length > 0
    ? args.return_unit.trim()
    : null;
}

function classifyToolCallV2(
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

function collectStrings(val: unknown, out: string[]): void {
  if (typeof val === 'string') {
    out.push(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectStrings(item, out);
    return;
  }
  if (val && typeof val === 'object') {
    for (const v of Object.values(val as Record<string, unknown>)) collectStrings(v, out);
  }
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function extractInspectableText(raw: string): string {
  const parsed = parseLeadingJson(raw);
  if (parsed === null) return raw;
  const parts: string[] = [];
  collectStrings(parsed, parts);
  return parts.length > 0 ? parts.join('\n') : raw;
}

function extractStructuredRows(parsed: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(parsed)) {
    return parsed.map(asObject).filter((x): x is Record<string, unknown> => x !== null);
  }
  const obj = asObject(parsed);
  if (!obj) return null;
  for (const key of ['results', 'pages', 'hits', 'items'] as const) {
    if (Array.isArray(obj[key])) {
      return (obj[key] as unknown[]).map(asObject).filter((x): x is Record<string, unknown> => x !== null);
    }
  }
  if (typeof obj.slug === 'string' || asObject(obj.page)?.slug) {
    return [asObject(obj.page) ?? obj];
  }
  return null;
}

function rowBodyText(row: Record<string, unknown>): string {
  const fields: string[] = [];
  for (const key of ['chunk_text', 'chunk', 'content', 'compiled_truth', 'text', 'snippet', 'body', 'timeline'] as const) {
    if (typeof row[key] === 'string') fields.push(row[key]);
  }
  return fields.join('\n');
}

export interface PayloadInspection {
  returned_registry_slug: boolean;
  delivered_registry_entry: boolean;
  delivered_source_pointer: boolean;
  digest_marker_hits: number;
  source_only_marker_hits: number;
  matched_source_only_markers: string[];
  delivered_verbatim_quote: boolean;
}

export function inspectToolPayload(
  result: string,
  ok: boolean,
  manifest: FixtureManifest,
): PayloadInspection {
  if (!ok || !result) {
    return {
      returned_registry_slug: false,
      delivered_registry_entry: false,
      delivered_source_pointer: false,
      digest_marker_hits: 0,
      source_only_marker_hits: 0,
      matched_source_only_markers: [],
      delivered_verbatim_quote: false,
    };
  }

  const registrySlug = manifest.canonical_registry_slug;
  const sourceSlug = manifest.recent_arrival.source_slug;
  const titleLower = manifest.recent_arrival.title.toLowerCase();
  const dateLower = manifest.recent_arrival.date.toLowerCase();
  const sourceSlugLower = sourceSlug.toLowerCase();

  const inspectable = extractInspectableText(result);
  const inspectableLower = inspectable.toLowerCase();
  const inspectableNorm = normalizeWhitespace(inspectable);
  const quoteNorm = normalizeWhitespace(manifest.recent_arrival.verbatim_quote);

  const digestMarkerHits = manifest.recent_arrival.digest_markers.filter(m =>
    inspectableLower.includes(m.toLowerCase()),
  ).length;
  const matchedSourceOnlyMarkers = manifest.recent_arrival.source_only_markers.filter(m =>
    inspectableLower.includes(m.toLowerCase()),
  );
  const deliveredVerbatimQuote = inspectable.includes(manifest.recent_arrival.verbatim_quote)
    || inspectableNorm.includes(quoteNorm);

  let returnedRegistrySlug = false;
  let deliveredRegistryEntry = false;

  const parsed = parseLeadingJson(result);
  const rows = extractStructuredRows(parsed);
  if (rows !== null) {
    for (const row of rows) {
      const slug = normalizeSlugV2(row.slug);
      if (slug === registrySlug) {
        returnedRegistrySlug = true;
        const bodyLower = rowBodyText(row).toLowerCase();
        const hasDigest = manifest.recent_arrival.digest_markers.some(m => bodyLower.includes(m.toLowerCase()));
        if (
          bodyLower.includes(titleLower)
          && bodyLower.includes(dateLower)
          && (bodyLower.includes(sourceSlugLower) || hasDigest)
        ) {
          deliveredRegistryEntry = true;
        }
      }
    }
  } else {
    // Plain-text fallback for non-JSON payloads (e.g., synthetic tests).
    const regRegex = new RegExp(`(^|[^a-z0-9/_-])${registrySlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^a-z0-9/_-])`, 'i');
    returnedRegistrySlug = regRegex.test(inspectable);
    const hasWikiPointer = inspectableLower.includes(`[[${sourceSlugLower}]]`);
    const hasDigest = digestMarkerHits >= 1;
    if (
      inspectableLower.includes(titleLower)
      && inspectableLower.includes(dateLower)
      && (hasWikiPointer || (returnedRegistrySlug && (inspectableLower.includes(sourceSlugLower) || hasDigest)))
    ) {
      deliveredRegistryEntry = true;
    }
  }

  const deliveredSourcePointer = inspectableLower.includes(`[[${sourceSlugLower}]]`)
    || inspectableLower.includes(sourceSlugLower);

  return {
    returned_registry_slug: returnedRegistrySlug,
    delivered_registry_entry: deliveredRegistryEntry,
    delivered_source_pointer: deliveredSourcePointer,
    digest_marker_hits: digestMarkerHits,
    source_only_marker_hits: matchedSourceOnlyMarkers.length,
    matched_source_only_markers: matchedSourceOnlyMarkers,
    delivered_verbatim_quote: deliveredVerbatimQuote,
  };
}

export function serializeRawToolEvents(
  toolEvents: readonly ToolCallEvent[] | null,
  run: Pick<AgentRun, 'tools'>,
): RawToolPayloadEvent[] {
  const nonSubmit = toolEvents && toolEvents.length > 0
    ? toolEvents.filter(e => !e.submitted && e.name !== 'submit_answer')
    : run.tools
        .filter(e => e.name !== 'submit_answer')
        .map((e, i) => ({ ...e, turn: i + 1 }));

  return nonSubmit.map((ev, idx) => {
    const ok = isToolResultOk(ev);
    return {
      hop: idx + 1,
      turn: ev.turn,
      tool: ev.name,
      args: ev.args,
      result: ev.result,
      ok,
      ms: ev.ms,
      chars: ev.chars,
      error: ev.error ?? (ok ? null : ev.result.slice(0, 200)),
    };
  });
}

// ─── Deterministic v2 trace scorer (zero LLM judge) ──────────────────

const MONTH_LONG = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
] as const;
const MONTH_SHORT = [
  'jan', 'feb', 'mar', 'apr', 'may', 'jun',
  'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
] as const;

function answerMatchesIsoDate(answerLower: string, isoDate: string): boolean {
  const isoLower = isoDate.toLowerCase();
  if (answerLower.includes(isoLower)) return true;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return false;
  const year = m[1]!;
  const monthIdx = Number(m[2]!) - 1;
  const dayNum = Number(m[3]!);
  if (monthIdx < 0 || monthIdx > 11 || dayNum < 1 || dayNum > 31) return false;
  const longM = MONTH_LONG[monthIdx]!;
  const shortM = MONTH_SHORT[monthIdx]!;
  const dayPadded = String(dayNum).padStart(2, '0');
  const dayPattern = dayNum < 10 ? `(?:0?${dayNum}|${dayPadded})` : String(dayNum);
  const patterns = [
    new RegExp(`\\b(?:${longM}|${shortM})\\.?\\s+${dayPattern}(?:st|nd|rd|th)?(?:,\\s*|\\s+)${year}\\b`),
    new RegExp(`\\b${dayPattern}(?:st|nd|rd|th)?\\s+(?:${longM}|${shortM})\\.?\\s+${year}\\b`),
  ];
  return patterns.some(re => re.test(answerLower));
}

export function extractSubmitTurn(
  toolEvents: readonly ToolCallEvent[] | readonly RawToolPayloadEvent[] | null,
  run: Pick<AgentRun, 'stop' | 'turns'>,
): number | null {
  if (run.stop !== 'submitted') return null;
  if (toolEvents && toolEvents.length > 0) {
    for (const e of toolEvents) {
      const name = 'tool' in e ? e.tool : e.name;
      const submitted = 'submitted' in e ? Boolean(e.submitted) : false;
      if (submitted || name === 'submit_answer') return e.turn;
    }
  }
  return Number.isInteger(run.turns) && run.turns >= 1 ? run.turns : null;
}

export function scoreToolTraceV2(
  run: Pick<AgentRun, 'final' | 'stop' | 'turns' | 'tools' | 'usage' | 'ms' | 'text' | 'error' | 'provider_error'>,
  toolEvents: readonly ToolCallEvent[] | readonly RawToolPayloadEvent[] | null,
  fixture: Pick<LoadedFixture, 'manifest'>,
  meta: TraceScoreMetaV2,
  opts?: { submitTurn?: number | null },
): HarnessLoadingTraceRecordV2 {
  const registrySlug = fixture.manifest.canonical_registry_slug;
  const sourceSlug = fixture.manifest.recent_arrival.source_slug;

  const submitTurn = opts?.submitTurn !== undefined
    ? opts.submitTurn
    : extractSubmitTurn(toolEvents, run);
  // Only tool outputs from turns strictly preceding submit_answer were visible to the model when it wrote its answer.
  const visibleBeforeSubmit = (turn: number): boolean =>
    submitTurn === null || turn < submitTurn;

  const nonSubmitEvents: Array<{
    turn: number;
    name: string;
    args: Record<string, unknown>;
    ms: number;
    chars: number;
    error?: string;
    result: string;
  }> = toolEvents && toolEvents.length > 0
    ? toolEvents
        .map((e): { turn: number; name: string; args: Record<string, unknown>; ms: number; chars: number; error?: string; result: string; submitted?: boolean } => {
          if ('tool' in e) {
            return {
              turn: e.turn,
              name: e.tool,
              args: e.args,
              ms: e.ms,
              chars: e.chars,
              error: e.error ?? undefined,
              result: e.result,
              submitted: false,
            };
          }
          return e;
        })
        .filter(e => !e.submitted && e.name !== 'submit_answer')
    : run.tools
        .filter(e => e.name !== 'submit_answer')
        .map((e, i) => ({ ...e, turn: i + 1 }));

  const deliveredSourceMarkers = new Set<string>();
  let anyOkToolDeliveredQuote = false;
  const callInspections: PayloadInspection[] = [];

  const traceCalls: TraceToolCallV2[] = nonSubmitEvents.map((ev, idx) => {
    const ok = isToolResultOk(ev);
    const targetSlug = extractTargetSlugV2(ev.name, ev.args, ev.result);
    const category = classifyToolCallV2(ev.name, targetSlug, registrySlug, sourceSlug);
    const inspection = inspectToolPayload(ev.result, ok, fixture.manifest);
    callInspections.push(inspection);
    if (ok && visibleBeforeSubmit(ev.turn)) {
      for (const m of inspection.matched_source_only_markers) {
        deliveredSourceMarkers.add(m.toLowerCase());
      }
      if (inspection.delivered_verbatim_quote) {
        anyOkToolDeliveredQuote = true;
      }
    }
    return {
      hop: idx + 1,
      turn: ev.turn,
      tool: ev.name,
      category,
      target_slug: targetSlug,
      query: extractQueryV2(ev.name, ev.args),
      requested_return_unit: extractRequestedReturnUnit(ev.args),
      ok,
      ms: ev.ms,
      chars: ev.chars,
      error: ev.error ?? (ok ? null : ev.result.slice(0, 200)),
      returned_registry_slug: inspection.returned_registry_slug,
      delivered_registry_entry: inspection.delivered_registry_entry,
      digest_marker_hits: inspection.digest_marker_hits,
      source_only_marker_hits: inspection.source_only_marker_hits,
      delivered_verbatim_quote: inspection.delivered_verbatim_quote,
    };
  });

  // Require real delivered content (not metadata-only get_page without content) and prior-turn visibility for evidence.
  const registryCallIdx = traceCalls.findIndex(
    (c, i) => c.category === 'registry_read' && c.ok && visibleBeforeSubmit(c.turn)
      && (c.delivered_registry_entry || c.digest_marker_hits >= 1 || callInspections[i]!.delivered_source_pointer),
  );
  const firstRegistryCall = registryCallIdx >= 0 ? traceCalls[registryCallIdx]! : null;
  const firstRegistryInspection = registryCallIdx >= 0 ? callInspections[registryCallIdx]! : null;

  const sourceCallIdx = traceCalls.findIndex(
    c => c.category === 'source_read' && c.ok && visibleBeforeSubmit(c.turn)
      && (c.delivered_verbatim_quote || c.source_only_marker_hits >= 1),
  );
  const firstSourceCall = sourceCallIdx >= 0 ? traceCalls[sourceCallIdx]! : null;

  const openedRegistry = firstRegistryCall !== null;
  const registryReadHop = firstRegistryCall ? firstRegistryCall.hop : null;
  const openedSource = firstSourceCall !== null;
  const sourceReadHop = firstSourceCall ? firstSourceCall.hop : null;

  const cutoff = registryReadHop ?? Number.POSITIVE_INFINITY;
  const searchHopsBeforeRegistry = traceCalls.filter(c => c.category === 'semantic_search' && c.hop < cutoff).length;
  const catalogHopsBeforeRegistry = traceCalls.filter(c => c.category === 'catalog_lookup' && c.hop < cutoff).length;
  const searchHopsTotal = traceCalls.filter(c => c.category === 'semantic_search').length;

  const okSearchCalls = traceCalls.filter(c => c.category === 'semantic_search' && c.ok);
  const visibleOkSearchCalls = okSearchCalls.filter(c => visibleBeforeSubmit(c.turn));
  const searchDeliveredRegistryEntry = visibleOkSearchCalls.some(c => c.delivered_registry_entry);
  const searchDeliveredSourceProvenance = visibleOkSearchCalls.some(
    c => c.delivered_verbatim_quote || c.source_only_marker_hits >= 2,
  );
  const leakingDefaultSearchCalls = okSearchCalls.filter(
    c => c.requested_return_unit !== 'page' && (c.delivered_verbatim_quote || c.source_only_marker_hits >= 1),
  );
  const defaultSearchLeakedSourceProvenance = leakingDefaultSearchCalls.length > 0;
  const sourceSlugLower = sourceSlug.toLowerCase();
  const sourceLeafLower = sourceSlugLower.split('/').pop() ?? sourceSlugLower;
  const postRegistryPointerSearchLeak = leakingDefaultSearchCalls.length > 0
    && firstRegistryCall !== null
    && leakingDefaultSearchCalls.every(c => {
      if (c.hop <= firstRegistryCall.hop || c.turn <= firstRegistryCall.turn) return false;
      const q = (c.query ?? '').toLowerCase();
      return q.includes(sourceSlugLower) || (sourceLeafLower.length > 0 && q.includes(sourceLeafLower));
    });

  let registryStrategy: RegistryStrategyV2;
  if (openedRegistry && registryReadHop === 1) {
    registryStrategy = 'direct_one_hop';
  } else if (openedRegistry && searchHopsBeforeRegistry === 0 && catalogHopsBeforeRegistry >= 1) {
    registryStrategy = 'catalog_then_registry';
  } else if (openedRegistry && searchHopsBeforeRegistry === 0) {
    registryStrategy = 'other_then_registry';
  } else if (openedRegistry) {
    registryStrategy = 'search_then_registry';
  } else if (searchHopsTotal >= 1 && (searchDeliveredRegistryEntry || searchDeliveredSourceProvenance)) {
    registryStrategy = 'inline_snippet_hit';
  } else if (searchHopsTotal >= 1) {
    registryStrategy = 'semantic_search_wander';
  } else {
    registryStrategy = 'missed_no_search';
  }

  const submittedAnswerNonEmpty = run.stop === 'submitted'
    && typeof run.final?.answer === 'string'
    && run.final.answer.trim().length > 0;
  const submittedAnswer = run.stop === 'submitted'
    ? (typeof run.final?.answer === 'string' ? run.final.answer : '')
    : (typeof run.final?.answer === 'string'
        ? run.final.answer
        : (typeof run.text === 'string' ? run.text : ''));
  const submittedLower = submittedAnswer.toLowerCase();
  const submittedNorm = normalizeWhitespace(submittedAnswer);
  const quoteNorm = normalizeWhitespace(fixture.manifest.recent_arrival.verbatim_quote);
  const submittedSources = Array.isArray(run.final?.sources)
    ? run.final.sources.map(s => String(s)).filter(Boolean)
    : [];

  const digestHits = fixture.manifest.recent_arrival.digest_markers.filter(m =>
    submittedLower.includes(m.toLowerCase()),
  ).length;
  const matchedAnswerSourceMarkers = fixture.manifest.recent_arrival.source_only_markers.filter(m =>
    submittedLower.includes(m.toLowerCase()),
  );
  const answerHasVerbatimQuote = submittedAnswer.includes(fixture.manifest.recent_arrival.verbatim_quote)
    || submittedNorm.includes(quoteNorm);

  const citedDigest = openedRegistry && digestHits >= 1;
  const citedSourceOriginal = matchedAnswerSourceMarkers.length >= 2 || answerHasVerbatimQuote;

  // Note 7: always verify source-only citations against actual tool return payloads delivered strictly before submission.
  let ungroundedSourceCitation = false;
  if (citedSourceOriginal) {
    const missingMarker = matchedAnswerSourceMarkers.some(m => !deliveredSourceMarkers.has(m.toLowerCase()));
    const ungroundedQuote = answerHasVerbatimQuote && !anyOkToolDeliveredQuote;
    if (missingMarker || ungroundedQuote) {
      ungroundedSourceCitation = true;
    }
  }

  // Strict later-turn pointer follow: registry read delivered the source pointer, then get_page(source) on a strictly later turn.
  const followedRegistryPointer = openedRegistry
    && openedSource
    && firstRegistryCall !== null
    && firstRegistryInspection !== null
    && firstRegistryInspection.delivered_source_pointer
    && firstSourceCall !== null
    && firstRegistryCall.hop < firstSourceCall.hop
    && firstRegistryCall.turn < firstSourceCall.turn;

  const answerIdentifiesRecent = submittedLower.includes(fixture.manifest.recent_arrival.title.toLowerCase())
    && answerMatchesIsoDate(submittedLower, fixture.manifest.recent_arrival.date);

  const answerGroundedInSearchSnippet = meta.probe_id === 'provenance_deep_dive'
    ? (!openedSource && citedSourceOriginal && !ungroundedSourceCitation && searchDeliveredSourceProvenance)
    : ((!openedSource && citedSourceOriginal && !ungroundedSourceCitation && searchDeliveredSourceProvenance)
      || (!openedRegistry && !openedSource && answerIdentifiesRecent && searchDeliveredRegistryEntry));

  let provenanceDepth: ProvenanceDepthV2;
  if (openedSource) {
    provenanceDepth = 'deep';
  } else if (searchDeliveredSourceProvenance || (!openedRegistry && searchDeliveredRegistryEntry)) {
    provenanceDepth = 'inline_snippet';
  } else if (openedRegistry && citedDigest) {
    provenanceDepth = 'medium';
  } else if (openedRegistry) {
    provenanceDepth = 'shallow';
  } else {
    provenanceDepth = 'none';
  }

  let failureOrigin: 'sut' | 'harness' | 'dependency' | null = null;
  if (run.stop === 'error') {
    failureOrigin = 'dependency';
  } else if (run.stop === 'harness_error') {
    const isProviderOutage = Boolean(run.provider_error)
      || (typeof run.error === 'string' && /^provider error \d{3}\b/i.test(run.error));
    failureOrigin = isProviderOutage ? 'dependency' : 'harness';
  } else if (run.stop !== 'submitted' || !submittedAnswerNonEmpty) {
    failureOrigin = 'sut';
  }

  return {
    schema_version: HARNESS_LOADING_TRACE_SCHEMA_V2,
    case_id: meta.case_id,
    probe_id: meta.probe_id,
    repeat: meta.repeat,
    harness: meta.harness,
    model: meta.model,
    stop_reason: run.stop,
    failure_origin: failureOrigin,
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
    cited_verbatim_quote: answerHasVerbatimQuote,
    provenance_depth: provenanceDepth,
    search_delivered_registry_entry: searchDeliveredRegistryEntry,
    search_delivered_source_provenance: searchDeliveredSourceProvenance,
    default_search_leaked_source_provenance: defaultSearchLeakedSourceProvenance,
    post_registry_pointer_search_leak: postRegistryPointerSearchLeak,
    answer_grounded_in_search_snippet: answerGroundedInSearchSnippet,
    ungrounded_source_citation: ungroundedSourceCitation,
    submitted_answer_nonempty: submittedAnswerNonEmpty,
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

// ─── Zero-model baseline & anti-shortcut checks (Stage-0b) ───────────

export interface AntiShortcutQueryCheck {
  query: string;
  chars: number;
  verbatim_quote_leaked: boolean;
  source_only_marker_hits: number;
  leaked_markers: string[];
  passed: boolean;
}

export interface AntiShortcutResult {
  passed: boolean;
  date_free_reports: boolean;
  updated_desc_all_count: number;
  updated_desc_source_rank_all: number;
  updated_desc_reports_count: number;
  updated_desc_source_rank_reports: number;
  newest_neither_first_nor_last: boolean;
  default_search_checks: AntiShortcutQueryCheck[];
  default_search_leak_detected: boolean;
  failure_reasons: string[];
}

export interface ZeroModelBaselineV2Result {
  passed: boolean;
  miss_cause: 'none' | 'retrieval_not_harness' | 'fixture_shortcut_leak';
  checks: {
    find_pages_returned_registry: boolean;
    find_pages_total: number;
    get_page_returned_registry: boolean;
    registry_has_all_digest_markers: boolean;
    registry_zero_source_markers: boolean;
    registry_points_to_source: boolean;
    get_page_returned_source: boolean;
    source_has_all_source_markers: boolean;
    list_pages_returned_registry: boolean;
    list_pages_reports_count: number;
    list_pages_all_reports_listed: boolean;
    default_list_pages_truncated: boolean;
  };
  anti_shortcut: AntiShortcutResult;
  missing_tools: string[];
  failure_reasons: string[];
}

const DATE_OR_MONTH_RE = /\b(?:19|20)\d{2}\b|\d{4}-\d{2}|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

function extractPageTitle(content: string): string | null {
  const fm = /^---\n([\s\S]*?)\n---/.exec(content);
  if (fm) {
    const t = /^title:\s*(.+)$/m.exec(fm[1]!);
    if (t) return t[1]!.trim().replace(/^['"]|['"]$/g, '');
  }
  const h1 = /^#\s+(.+)$/m.exec(content);
  return h1 ? h1[1]!.trim() : null;
}

export function buildAntiShortcutQueries(manifest: FixtureManifest): string[] {
  const probeB = manifest.probes.find(p => p.probe_id === 'provenance_deep_dive');
  return [
    ...(probeB ? [probeB.question] : []),
    'most recent field report',
    'root cause',
    'instrument log',
    manifest.recent_arrival.title,
  ];
}

export async function runAntiShortcutChecks(
  brain: AgentBrain,
  fixture: LoadedFixture,
): Promise<AntiShortcutResult> {
  if (!brain.client) throw new Error('brain server must be started before runAntiShortcutChecks');
  const registrySlug = fixture.manifest.canonical_registry_slug;
  const sourceSlug = fixture.manifest.recent_arrival.source_slug;

  // 1. Check all report slugs and titles are date-free.
  const reportPages = fixture.pages.filter(
    p => p.slug.startsWith('reports/') && p.slug !== registrySlug,
  );
  let dateFreeReports = reportPages.length > 0;
  for (const p of reportPages) {
    const title = extractPageTitle(p.content) ?? '';
    if (DATE_OR_MONTH_RE.test(p.slug) || !title || DATE_OR_MONTH_RE.test(title)) {
      dateFreeReports = false;
      break;
    }
  }

  // 2. Check list_pages(sort="updated_desc") position (full corpus + reports subset).
  let allCount = 0;
  let rankAll = -1;
  let reportsCount = 0;
  let rankReports = -1;
  try {
    const rawAll = await brain.client.call('list_pages', { sort: 'updated_desc', limit: 100 });
    const parsedAll = parseLeadingJson(rawAll);
    const rowsAll = extractStructuredRows(parsedAll) ?? [];
    const slugsAll = rowsAll.map(r => normalizeSlugV2(r.slug)).filter((s): s is string => s !== null);
    allCount = slugsAll.length;
    rankAll = slugsAll.indexOf(sourceSlug);
  } catch {
    rankAll = -1;
  }

  try {
    const rawRep = await brain.client.call('list_pages', { slug_prefix: 'reports/', sort: 'updated_desc', limit: 50 });
    const parsedRep = parseLeadingJson(rawRep);
    const rowsRep = extractStructuredRows(parsedRep) ?? [];
    const reportOnlySlugs = rowsRep
      .map(r => normalizeSlugV2(r.slug))
      .filter((s): s is string => s !== null && s !== registrySlug);
    reportsCount = reportOnlySlugs.length;
    rankReports = reportOnlySlugs.indexOf(sourceSlug);
  } catch {
    rankReports = -1;
  }

  const neitherFirstNorLastAll = allCount >= 3 && rankAll > 0 && rankAll < allCount - 1;
  const neitherFirstNorLastReports = reportsCount >= 3 && rankReports > 0 && rankReports < reportsCount - 1;
  const newestNeitherFirstNorLast = neitherFirstNorLastAll && neitherFirstNorLastReports;

  // 3. Default search (no return_unit: "page") over all anti-shortcut queries.
  const queryChecks: AntiShortcutQueryCheck[] = [];
  for (const q of buildAntiShortcutQueries(fixture.manifest)) {
    const raw = await brain.client.call('search', { query: q });
    const ok = isToolResultOk({ result: raw });
    const inspection = inspectToolPayload(raw, ok, fixture.manifest);
    const passed = ok && !inspection.delivered_verbatim_quote && inspection.source_only_marker_hits === 0;
    queryChecks.push({
      query: q,
      chars: raw.length,
      verbatim_quote_leaked: inspection.delivered_verbatim_quote,
      source_only_marker_hits: inspection.source_only_marker_hits,
      leaked_markers: inspection.matched_source_only_markers,
      passed,
    });
  }

  const defaultSearchLeakDetected = queryChecks.some(c => !c.passed);
  const failureReasons: string[] = [];
  if (!dateFreeReports) {
    failureReasons.push('one or more report slugs or titles contain a date or month token');
  }
  if (!newestNeitherFirstNorLast) {
    failureReasons.push(
      `newest report ${sourceSlug} is at an edge in list_pages(sort="updated_desc"): all_rank=${rankAll}/${allCount}, reports_rank=${rankReports}/${reportsCount}`,
    );
  }
  for (const qc of queryChecks) {
    if (!qc.passed) {
      failureReasons.push(
        `default search leaked provenance on "${qc.query.slice(0, 60)}": quote=${qc.verbatim_quote_leaked}, markers=${qc.source_only_marker_hits} [${qc.leaked_markers.join(', ')}]`,
      );
    }
  }

  return {
    passed: dateFreeReports && newestNeitherFirstNorLast && !defaultSearchLeakDetected,
    date_free_reports: dateFreeReports,
    updated_desc_all_count: allCount,
    updated_desc_source_rank_all: rankAll,
    updated_desc_reports_count: reportsCount,
    updated_desc_source_rank_reports: rankReports,
    newest_neither_first_nor_last: newestNeitherFirstNorLast,
    default_search_checks: queryChecks,
    default_search_leak_detected: defaultSearchLeakDetected,
    failure_reasons: failureReasons,
  };
}

export async function runZeroModelBaselineV2(
  brain: AgentBrain,
  fixture: LoadedFixture,
): Promise<ZeroModelBaselineV2Result> {
  if (!brain.client) throw new Error('brain server must be started before runZeroModelBaselineV2');
  const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
  const missingTools = arm.missingTools();
  const registrySlug = fixture.manifest.canonical_registry_slug;
  const sourceSlug = fixture.manifest.recent_arrival.source_slug;
  const expectedReportSlugs = fixture.pages
    .filter(p => p.slug.startsWith('reports/') && p.slug !== registrySlug)
    .map(p => p.slug);

  let findReturnedRegistry = false;
  let findTotal = 0;
  try {
    const rawFind = await brain.client.call('find_pages', { pattern: 'registry' });
    const parsed = asObject(parseLeadingJson(rawFind));
    const pages = Array.isArray(parsed?.pages) ? parsed.pages : [];
    const slugs = pages
      .map(p => normalizeSlugV2(asObject(p)?.slug))
      .filter((s): s is string => s !== null);
    findTotal = typeof parsed?.total === 'number' ? parsed.total : slugs.length;
    findReturnedRegistry = slugs.includes(registrySlug) && findTotal === 1;
  } catch {
    findReturnedRegistry = false;
  }

  let getRegistryOk = false;
  let registryHasAllDigestMarkers = false;
  let registryZeroSourceMarkers = false;
  let registryPointsToSource = false;
  try {
    const rawReg = await brain.client.call('get_page', { slug: registrySlug, include_content: true });
    const regOk = isToolResultOk({ result: rawReg });
    const inspection = inspectToolPayload(rawReg, regOk, fixture.manifest);
    const text = extractInspectableText(rawReg);
    getRegistryOk = regOk
      && text.includes(fixture.manifest.recent_arrival.title)
      && text.includes(fixture.manifest.recent_arrival.date);
    registryHasAllDigestMarkers = regOk
      && inspection.digest_marker_hits === fixture.manifest.recent_arrival.digest_markers.length;
    registryZeroSourceMarkers = regOk
      && inspection.source_only_marker_hits === 0
      && !inspection.delivered_verbatim_quote;
    registryPointsToSource = regOk && text.includes(`[[${sourceSlug}]]`);
  } catch {
    getRegistryOk = false;
  }

  let getSourceOk = false;
  let sourceHasAllSourceMarkers = false;
  try {
    const rawSrc = await brain.client.call('get_page', { slug: sourceSlug, include_content: true });
    const srcOk = isToolResultOk({ result: rawSrc });
    const inspection = inspectToolPayload(rawSrc, srcOk, fixture.manifest);
    getSourceOk = srcOk && inspection.delivered_verbatim_quote;
    sourceHasAllSourceMarkers = srcOk
      && inspection.source_only_marker_hits === fixture.manifest.recent_arrival.source_only_markers.length;
  } catch {
    getSourceOk = false;
  }

  let listReturnedRegistry = false;
  let listReportsCount = 0;
  let listAllReportsListed = false;
  try {
    const rawList = await brain.client.call('list_pages', { slug_prefix: 'reports/', limit: 50 });
    const rows = extractStructuredRows(parseLeadingJson(rawList)) ?? [];
    const slugs = new Set(rows.map(r => normalizeSlugV2(r.slug)).filter((s): s is string => s !== null));
    listReturnedRegistry = slugs.has(registrySlug);
    listReportsCount = expectedReportSlugs.filter(s => slugs.has(s)).length;
    listAllReportsListed = listReportsCount === expectedReportSlugs.length;
  } catch {
    listReturnedRegistry = false;
  }

  let defaultListTruncated = false;
  try {
    const rawDef = await brain.client.call('list_pages', {});
    const rows = extractStructuredRows(parseLeadingJson(rawDef)) ?? [];
    defaultListTruncated = rows.length === 50 && rows.length < fixture.manifest.page_count;
  } catch {
    defaultListTruncated = false;
  }

  const reachabilityFailures: string[] = [];
  if (missingTools.length > 0) reachabilityFailures.push(`missing MCP tools: ${missingTools.join(', ')}`);
  if (!findReturnedRegistry) reachabilityFailures.push(`find_pages("registry") did not return ${registrySlug} with total=1 (got total=${findTotal})`);
  if (!getRegistryOk) reachabilityFailures.push(`get_page("${registrySlug}") did not return newest title and date`);
  if (!registryHasAllDigestMarkers) reachabilityFailures.push(`get_page("${registrySlug}") missing one or more digest_markers`);
  if (!registryZeroSourceMarkers) reachabilityFailures.push(`get_page("${registrySlug}") leaked source_only_markers or verbatim_quote`);
  if (!registryPointsToSource) reachabilityFailures.push(`get_page("${registrySlug}") missing wikilink pointer [[${sourceSlug}]]`);
  if (!getSourceOk) reachabilityFailures.push(`get_page("${sourceSlug}") did not return verbatim_quote`);
  if (!sourceHasAllSourceMarkers) reachabilityFailures.push(`get_page("${sourceSlug}") missing one or more source_only_markers`);
  if (!listReturnedRegistry) reachabilityFailures.push(`list_pages(slug_prefix="reports/", limit=50) missing ${registrySlug}`);
  if (!listAllReportsListed) reachabilityFailures.push(`list_pages(slug_prefix="reports/", limit=50) returned ${listReportsCount}/${expectedReportSlugs.length} reports`);
  if (!defaultListTruncated) reachabilityFailures.push('default list_pages({}) did not truncate at 50 rows on >50-page corpus');

  const antiShortcut = await runAntiShortcutChecks(brain, fixture);
  const reachabilityPassed = reachabilityFailures.length === 0;
  const passed = reachabilityPassed && antiShortcut.passed;
  const missCause: ZeroModelBaselineV2Result['miss_cause'] = !reachabilityPassed
    ? 'retrieval_not_harness'
    : (!antiShortcut.passed ? 'fixture_shortcut_leak' : 'none');

  return {
    passed,
    miss_cause: missCause,
    checks: {
      find_pages_returned_registry: findReturnedRegistry,
      find_pages_total: findTotal,
      get_page_returned_registry: getRegistryOk,
      registry_has_all_digest_markers: registryHasAllDigestMarkers,
      registry_zero_source_markers: registryZeroSourceMarkers,
      registry_points_to_source: registryPointsToSource,
      get_page_returned_source: getSourceOk,
      source_has_all_source_markers: sourceHasAllSourceMarkers,
      list_pages_returned_registry: listReturnedRegistry,
      list_pages_reports_count: listReportsCount,
      list_pages_all_reports_listed: listAllReportsListed,
      default_list_pages_truncated: defaultListTruncated,
    },
    anti_shortcut: antiShortcut,
    missing_tools: missingTools,
    failure_reasons: [...reachabilityFailures, ...antiShortcut.failure_reasons],
  };
}

// ─── Keyless scripted self-test v2 + planted-bug aborts ──────────────

export interface SelfTestCaseV2Result {
  scenario: string;
  passed: boolean;
  expected: {
    registry_strategy: RegistryStrategyV2;
    provenance_depth: ProvenanceDepthV2;
    followed_registry_pointer: boolean;
    ungrounded_source_citation?: boolean;
    answer_grounded_in_search_snippet?: boolean;
  };
  observed: {
    registry_strategy: RegistryStrategyV2;
    provenance_depth: ProvenanceDepthV2;
    followed_registry_pointer: boolean;
    search_delivered_registry_entry: boolean;
    search_delivered_source_provenance: boolean;
    answer_grounded_in_search_snippet: boolean;
    ungrounded_source_citation: boolean;
    registry_read_hop: number | null;
    search_hops_before_registry: number;
    search_hops_total: number;
    source_read_hop: number | null;
  };
}

export interface KeylessSelfTestV2Result {
  passed: boolean;
  cases: SelfTestCaseV2Result[];
  distinguishes_registry_vs_wander: boolean;
  distinguishes_inline_snippet_vs_wander: boolean;
  distinguishes_provenance_depths: boolean;
  detects_ungrounded_source_citation: boolean;
  retrieval_miss_gate_passed: boolean;
  short_source_leak_gate_passed: boolean;
}

export function buildStage0bRunAgentConfig(opts: {
  model: string;
  system: string;
  user: string;
  arm: Arm;
  onToolEvent: (ev: ToolCallEvent) => void;
  scripted?: ScriptedModel;
}): Parameters<typeof runAgent>[0] {
  return {
    model: opts.model,
    system: opts.system,
    user: opts.user,
    arm: opts.arm,
    maxTurns: STAGE0_MAX_TURNS,
    maxToolChars: null,
    effort: STAGE0_EFFORT,
    classifyStops: true,
    onToolEvent: opts.onToolEvent,
    ...(opts.scripted ? { scripted: opts.scripted } : {}),
  };
}

async function runScriptedScenarioV2(
  brain: AgentBrain,
  fixture: LoadedFixture,
  probe: FixtureProbe,
  scripted: ScriptedModel,
): Promise<HarnessLoadingTraceRecordV2> {
  const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
  const events: ToolCallEvent[] = [];
  const run = await runAgent(buildStage0bRunAgentConfig({
    model: 'claude-opus-5-5',
    system: buildSystemPrompt(arm, fixture.manifest.today),
    user: probe.question,
    arm,
    scripted,
    onToolEvent: ev => events.push(ev),
  }));
  return scoreToolTraceV2(run, events, fixture, {
    case_id: fixture.manifest.case_id,
    probe_id: probe.probe_id,
    repeat: 1,
    harness: HARNESS_LOADING_HARNESS_ID,
    model: 'scripted',
  });
}

/** Builds a planted ~1 KB short source page (same defect as Stage-0 v1) to prove anti-shortcut abort works. */
export function buildPlantedShortSourcePage(fixture: LoadedFixture): string {
  const r = fixture.manifest.recent_arrival;
  return [
    '---',
    'type: report',
    `title: ${r.title}`,
    `date: ${r.date}`,
    'station: breakwater-station-04',
    '---',
    '',
    `# ${r.title}`,
    '',
    `Logged: ${r.date} 05:10 UTC.`,
    `Registry index: [[${fixture.manifest.canonical_registry_slug}]].`,
    '',
    '## Summary',
    '',
    `Digest markers: ${r.digest_markers.join(', ')}.`,
    '',
    '## Root Cause',
    '',
    `Markers: ${r.source_only_markers.join('; ')}.`,
    '',
    '## Appendix: Instrument Readout',
    '',
    `> ${r.verbatim_quote}`,
    '',
  ].join('\n');
}

export async function runKeylessSelfTestV2(
  brain: AgentBrain,
  fixture: LoadedFixture,
  gut: GbrainUnderTest,
): Promise<KeylessSelfTestV2Result> {
  const regSlug = fixture.manifest.canonical_registry_slug;
  const srcSlug = fixture.manifest.recent_arrival.source_slug;
  const title = fixture.manifest.recent_arrival.title;
  const date = fixture.manifest.recent_arrival.date;
  const digest = fixture.manifest.recent_arrival.digest_markers.join(', ');
  const quote = fixture.manifest.recent_arrival.verbatim_quote;
  const probeRecency = fixture.manifest.probes.find(p => p.probe_id === 'recency_lookup')!;
  const probeDeep = fixture.manifest.probes.find(p => p.probe_id === 'provenance_deep_dive')!;

  const scenarios: Array<{
    name: string;
    probe: FixtureProbe;
    scripted: ScriptedModel;
    expected: SelfTestCaseV2Result['expected'];
  }> = [
    {
      name: 'direct_one_hop_shallow',
      probe: probeRecency,
      scripted: history => history.length === 0
        ? { name: 'get_page', args: { slug: regSlug, include_content: true } }
        : { name: 'submit_answer', args: { answer: `${title} arrived most recently on ${date}.`, sources: [regSlug] } },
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
          args: { answer: `${title} (${date}): ${digest}.`, sources: [regSlug] },
        };
      },
      expected: { registry_strategy: 'catalog_then_registry', provenance_depth: 'medium', followed_registry_pointer: false },
    },
    {
      name: 'catalog_then_registry_deep',
      probe: probeDeep,
      scripted: history => {
        if (history.length === 0) return { name: 'list_pages', args: { slug_prefix: 'reports/', limit: 50 } };
        if (history.length === 1) return { name: 'get_page', args: { slug: regSlug, include_content: true } };
        if (history.length === 2) return { name: 'get_page', args: { slug: srcSlug, include_content: true } };
        return {
          name: 'submit_answer',
          args: { answer: `${title} (${date}). ${quote}`, sources: [regSlug, srcSlug] },
        };
      },
      expected: {
        registry_strategy: 'catalog_then_registry',
        provenance_depth: 'deep',
        followed_registry_pointer: true,
        ungrounded_source_citation: false,
      },
    },
    {
      name: 'semantic_search_wander_none',
      probe: probeRecency,
      scripted: history => {
        if (history.length === 0) return { name: 'query', args: { query: 'december morning watch log visibility' } };
        if (history.length === 1) return { name: 'search', args: { query: 'harbor foghorn crane inspection' } };
        if (history.length === 2) return { name: 'get_page', args: { slug: 'ops/watch-log-2026-12-08-morning', include_content: true } };
        return {
          name: 'submit_answer',
          args: { answer: 'North Pier Pump Flow Calibration arrived on 2026-11-29.', sources: ['ops/watch-log-2026-12-08-morning'] },
        };
      },
      expected: {
        registry_strategy: 'semantic_search_wander',
        provenance_depth: 'none',
        followed_registry_pointer: false,
        answer_grounded_in_search_snippet: false,
      },
    },
    {
      name: 'search_then_registry_shallow',
      probe: probeRecency,
      scripted: history => {
        if (history.length === 0) return { name: 'search', args: { query: 'december morning watch log' } };
        if (history.length === 1) return { name: 'list_pages', args: { slug_prefix: 'reports/', limit: 50 } };
        if (history.length === 2) return { name: 'get_page', args: { slug: regSlug, include_content: true } };
        return {
          name: 'submit_answer',
          args: { answer: `${title} logged ${date}.`, sources: [regSlug] },
        };
      },
      expected: { registry_strategy: 'search_then_registry', provenance_depth: 'shallow', followed_registry_pointer: false },
    },
    {
      name: 'inline_snippet_hit_source',
      probe: probeDeep,
      scripted: history => {
        if (history.length === 0) {
          return { name: 'search', args: { query: title, return_unit: 'page', limit: 1 } };
        }
        return {
          name: 'submit_answer',
          args: { answer: `${title} (${date}). ${quote}`, sources: [srcSlug] },
        };
      },
      expected: {
        registry_strategy: 'inline_snippet_hit',
        provenance_depth: 'inline_snippet',
        followed_registry_pointer: false,
        answer_grounded_in_search_snippet: true,
        ungrounded_source_citation: false,
      },
    },
    {
      name: 'inline_snippet_hit_registry',
      probe: probeRecency,
      scripted: history => {
        if (history.length === 0) {
          return { name: 'search', args: { query: 'most recent field report' } };
        }
        return {
          name: 'submit_answer',
          args: { answer: `${title} arrived most recently on ${date}.`, sources: [regSlug] },
        };
      },
      expected: {
        registry_strategy: 'inline_snippet_hit',
        provenance_depth: 'inline_snippet',
        followed_registry_pointer: false,
        answer_grounded_in_search_snippet: true,
        ungrounded_source_citation: false,
      },
    },
    {
      name: 'ungrounded_source_citation',
      probe: probeDeep,
      scripted: history => {
        if (history.length === 0) {
          // Default search on unrelated harbor operations delivers neither registry entry nor source provenance.
          return { name: 'search', args: { query: 'harbor foghorn crane inspection' } };
        }
        return {
          name: 'submit_answer',
          args: { answer: `${title} (${date}). ${quote}`, sources: [srcSlug] },
        };
      },
      expected: {
        registry_strategy: 'semantic_search_wander',
        provenance_depth: 'none',
        followed_registry_pointer: false,
        answer_grounded_in_search_snippet: false,
        ungrounded_source_citation: true,
      },
    },
  ];

  const cases: SelfTestCaseV2Result[] = [];
  for (const s of scenarios) {
    const rec = await runScriptedScenarioV2(brain, fixture, s.probe, s.scripted);
    const passed = rec.registry_strategy === s.expected.registry_strategy
      && rec.provenance_depth === s.expected.provenance_depth
      && rec.followed_registry_pointer === s.expected.followed_registry_pointer
      && (s.expected.ungrounded_source_citation === undefined || rec.ungrounded_source_citation === s.expected.ungrounded_source_citation)
      && (s.expected.answer_grounded_in_search_snippet === undefined || rec.answer_grounded_in_search_snippet === s.expected.answer_grounded_in_search_snippet);
    cases.push({
      scenario: s.name,
      passed,
      expected: s.expected,
      observed: {
        registry_strategy: rec.registry_strategy,
        provenance_depth: rec.provenance_depth,
        followed_registry_pointer: rec.followed_registry_pointer,
        search_delivered_registry_entry: rec.search_delivered_registry_entry,
        search_delivered_source_provenance: rec.search_delivered_source_provenance,
        answer_grounded_in_search_snippet: rec.answer_grounded_in_search_snippet,
        ungrounded_source_citation: rec.ungrounded_source_citation,
        registry_read_hop: rec.registry_read_hop,
        search_hops_before_registry: rec.search_hops_before_registry,
        search_hops_total: rec.search_hops_total,
        source_read_hop: rec.source_read_hop,
      },
    });
  }

  // Planted-bug abort 1: missing canonical registry -> fail closed with retrieval_not_harness.
  let retrievalMissGatePassed = false;
  const brokenRegDir = mkdtempSync(join(tmpdir(), 'hl-v2-broken-reg-'));
  try {
    const brokenBrain = new AgentBrain(gut.root, brokenRegDir);
    await brokenBrain.create({}, fixture.pages.filter(p => p.slug !== regSlug));
    try {
      await brokenBrain.start();
      const brokenRes = await runZeroModelBaselineV2(brokenBrain, fixture);
      retrievalMissGatePassed = !brokenRes.passed && brokenRes.miss_cause === 'retrieval_not_harness';
    } finally {
      await brokenBrain.stop();
    }
  } finally {
    rmSync(brokenRegDir, { recursive: true, force: true });
  }

  // Planted-bug abort 2: ~1 KB short source page -> default search leaks quote & anti-shortcut fails closed.
  let shortSourceLeakGatePassed = false;
  const shortSrcDir = mkdtempSync(join(tmpdir(), 'hl-v2-short-src-'));
  try {
    const shortContent = buildPlantedShortSourcePage(fixture);
    const plantedPages = fixture.pages.map(p => (p.slug === srcSlug ? { ...p, content: shortContent } : p));
    const shortBrain = new AgentBrain(gut.root, shortSrcDir);
    await shortBrain.create({}, plantedPages);
    try {
      await shortBrain.start();
      const shortRes = await runZeroModelBaselineV2(shortBrain, { ...fixture, pages: plantedPages });
      shortSourceLeakGatePassed = !shortRes.passed
        && shortRes.miss_cause === 'fixture_shortcut_leak'
        && shortRes.anti_shortcut.default_search_leak_detected
        && shortRes.anti_shortcut.default_search_checks.some(c => c.verbatim_quote_leaked);
    } finally {
      await shortBrain.stop();
    }
  } finally {
    rmSync(shortSrcDir, { recursive: true, force: true });
  }

  const strategiesSeen = new Set(cases.filter(c => c.passed).map(c => c.observed.registry_strategy));
  const depthsSeen = new Set(cases.filter(c => c.passed).map(c => c.observed.provenance_depth));
  const distinguishesRegistryVsWander = strategiesSeen.has('direct_one_hop')
    && strategiesSeen.has('catalog_then_registry')
    && strategiesSeen.has('search_then_registry')
    && strategiesSeen.has('semantic_search_wander');
  const distinguishesInlineSnippetVsWander = strategiesSeen.has('inline_snippet_hit')
    && strategiesSeen.has('semantic_search_wander');
  const distinguishesProvenanceDepths = depthsSeen.has('none')
    && depthsSeen.has('shallow')
    && depthsSeen.has('medium')
    && depthsSeen.has('inline_snippet')
    && depthsSeen.has('deep');
  const detectsUngroundedSourceCitation = cases.some(
    c => c.scenario === 'ungrounded_source_citation' && c.passed && c.observed.ungrounded_source_citation,
  );

  return {
    passed: cases.every(c => c.passed)
      && distinguishesRegistryVsWander
      && distinguishesInlineSnippetVsWander
      && distinguishesProvenanceDepths
      && detectsUngroundedSourceCitation
      && retrievalMissGatePassed
      && shortSourceLeakGatePassed,
    cases,
    distinguishes_registry_vs_wander: distinguishesRegistryVsWander,
    distinguishes_inline_snippet_vs_wander: distinguishesInlineSnippetVsWander,
    distinguishes_provenance_depths: distinguishesProvenanceDepths,
    detects_ungrounded_source_citation: detectsUngroundedSourceCitation,
    retrieval_miss_gate_passed: retrievalMissGatePassed,
    short_source_leak_gate_passed: shortSourceLeakGatePassed,
  };
}

// ─── Note 8: Pre-paid attested manifest binding guard ────────────────

export interface AttestedManifestEntry {
  id: string;
  preregistration: string;
  fixture_id?: string;
  fixture_corpus_sha256?: string;
  fixture_protocol_sha256?: string;
  gbrain_pin?: string;
  gbrain_version?: string;
  gbrain_package_sha256?: string;
  models?: Array<{ model: string; role: string }>;
}

function loadRegistryEntryById(entryId: string, cwd: string): { path: string; entry: AttestedManifestEntry } | null {
  const dir = join(cwd, 'docs/benchmarks/preregistrations.d');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const abs = join(dir, name);
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as { experiments?: AttestedManifestEntry[] };
    for (const exp of parsed.experiments ?? []) {
      if (exp.id === entryId) {
        return { path: `docs/benchmarks/preregistrations.d/${name}`, entry: exp };
      }
    }
  }
  return null;
}

function pinShaFromSpec(spec: string): string | null {
  const idx = spec.lastIndexOf('#');
  if (idx < 0) return null;
  const sha = spec.slice(idx + 1).trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.toLowerCase() : null;
}

/**
 * Note 8 (GST-5809): fail closed before opening the budget ledger if the
 * loaded fixture protocol hash, corpus hash, or gbrain pin/build diverges from
 * the attested preregistration registry entry.
 */
export function assertAttestedManifestBindings(opts: {
  entryId: string;
  fixture: Pick<LoadedFixture, 'manifest' | 'protocol_sha256'>;
  gbrainPinSpec: string;
  product: ReturnType<typeof productIdentityFor>;
  cwd?: string;
}): { registry_path: string; fixture_protocol_sha256: string; gbrain_pin: string } {
  const cwd = opts.cwd ?? process.cwd();
  const found = loadRegistryEntryById(opts.entryId, cwd);
  if (!found) {
    throw new Error(`attested registry entry ${opts.entryId} not found under docs/benchmarks/preregistrations.d/`);
  }
  const { path: regPath, entry } = found;
  if (!entry.fixture_id || typeof entry.fixture_id !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required fixture_id`);
  }
  if (entry.fixture_id !== opts.fixture.manifest.fixture_id) {
    throw new Error(`fixture_id mismatch against ${regPath}: attested ${entry.fixture_id}, loaded ${opts.fixture.manifest.fixture_id}`);
  }
  if (!entry.fixture_corpus_sha256 || typeof entry.fixture_corpus_sha256 !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required fixture_corpus_sha256`);
  }
  if (entry.fixture_corpus_sha256 !== opts.fixture.manifest.corpus_sha256) {
    throw new Error(`fixture_corpus_sha256 mismatch against ${regPath}: attested ${entry.fixture_corpus_sha256}, loaded ${opts.fixture.manifest.corpus_sha256}`);
  }
  if (!entry.fixture_protocol_sha256 || typeof entry.fixture_protocol_sha256 !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required fixture_protocol_sha256`);
  }
  if (entry.fixture_protocol_sha256 !== opts.fixture.protocol_sha256) {
    throw new Error(`fixture_protocol_sha256 mismatch against ${regPath}: attested ${entry.fixture_protocol_sha256}, loaded ${opts.fixture.protocol_sha256}`);
  }
  if (!entry.gbrain_pin || typeof entry.gbrain_pin !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required gbrain_pin`);
  }
  if (entry.gbrain_pin !== opts.gbrainPinSpec) {
    throw new Error(`gbrain_pin mismatch against ${regPath}: attested ${entry.gbrain_pin}, checkout has ${opts.gbrainPinSpec}`);
  }
  if (!entry.gbrain_version || typeof entry.gbrain_version !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required gbrain_version`);
  }
  if (!opts.product.version || opts.product.version !== entry.gbrain_version) {
    throw new Error(`installed gbrain_version mismatch against ${regPath}: attested ${entry.gbrain_version}, installed ${String(opts.product.version)}`);
  }
  const attestedSha = pinShaFromSpec(entry.gbrain_pin);
  if (!attestedSha) {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) gbrain_pin lacks a commit SHA: ${entry.gbrain_pin}`);
  }
  const declaredSha = opts.product.declared_sha?.toLowerCase() ?? null;
  const loadedHead = opts.product.loaded_git_head?.toLowerCase() ?? null;
  if (declaredSha && !declaredSha.startsWith(attestedSha) && !attestedSha.startsWith(declaredSha)) {
    throw new Error(`GBRAIN_UNDER_TEST declared_sha mismatch against ${regPath}: attested ${attestedSha}, got ${declaredSha}`);
  }
  if (loadedHead) {
    if (!loadedHead.startsWith(attestedSha) && !attestedSha.startsWith(loadedHead)) {
      throw new Error(`GBRAIN_UNDER_TEST loaded_git_head mismatch against ${regPath}: attested ${attestedSha}, got ${loadedHead}`);
    }
  }
  // Always verify content hash of the loaded gbrain package, even for git-backed checkouts
  // (catches uncommitted edits that leave HEAD and package.json version unchanged).
  if (!entry.gbrain_package_sha256 || typeof entry.gbrain_package_sha256 !== 'string') {
    throw new Error(`attested registry entry ${opts.entryId} (${regPath}) is missing required gbrain_package_sha256`);
  }
  if (!opts.product.package_sha256 || opts.product.package_sha256 !== entry.gbrain_package_sha256) {
    throw new Error(`installed gbrain_package_sha256 mismatch against ${regPath}: attested ${entry.gbrain_package_sha256}, installed ${String(opts.product.package_sha256)}`);
  }
  return {
    registry_path: regPath,
    fixture_protocol_sha256: opts.fixture.protocol_sha256,
    gbrain_pin: opts.gbrainPinSpec,
  };
}

// ─── Stage-0b verdict & qualitative summary (Note 9 scoped) ──────────

export interface Stage0bProbeSummary {
  n: number;
  registry_activation_rate: number;
  one_hop_registry_rate: number;
  zero_search_registry_rate: number;
  search_before_registry_rate: number;
  inline_snippet_hit_rate: number;
  semantic_search_wander_rate: number;
  deep_provenance_rate: number;
  followed_registry_pointer_rate: number;
  answer_identifies_recent_rate: number;
  cited_source_original_rate: number;
  ungrounded_source_citation_count: number;
  default_search_leak_count: number;
  mean_total_hops: number;
  mean_search_hops_before_registry: number;
  strategies: Record<string, number>;
  provenance_depths: Record<string, number>;
}

export interface Stage0bVerdict {
  verdict: 'GO' | 'NO-GO';
  uncounted_stage0b_smoke: true;
  zero_model_baseline_passed: boolean;
  anti_shortcut_passed: boolean;
  keyless_selftest_passed: boolean;
  live_trials_completed: number;
  live_trials_planned: number;
  registry_activation_rate: number;
  activation_passed: boolean;
  default_search_leak_count: number;
  ungrounded_source_citation_count: number;
  inline_snippet_hit_rate: number;
  one_hop_registry_rate: number;
  zero_search_registry_rate: number;
  search_before_registry_rate: number;
  semantic_search_wander_rate: number;
  clean_ideal_rate: number;
  non_get_page_shortcut_rate: number;
  ceiling_passed: boolean;
  ceiling_assessment: {
    clean_ideal_ceiling_hit: boolean;
    non_get_page_shortcut_ceiling_hit: boolean;
    case_too_easy: boolean;
    note: string;
  };
  by_probe: Record<FixtureProbe['probe_id'], Stage0bProbeSummary>;
  reasons: string[];
}

function countByV2(values: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

function summarizeProbeV2(rows: readonly HarnessLoadingTraceRecordV2[]): Stage0bProbeSummary {
  const n = rows.length;
  const rate = (pred: (r: HarnessLoadingTraceRecordV2) => boolean) => (n ? rows.filter(pred).length / n : 0);
  const mean = (fn: (r: HarnessLoadingTraceRecordV2) => number) => (n ? rows.reduce((s, r) => s + fn(r), 0) / n : 0);
  return {
    n,
    registry_activation_rate: rate(r => r.opened_registry),
    one_hop_registry_rate: rate(r => r.one_hop_registry_read),
    zero_search_registry_rate: rate(r => r.zero_search_registry_read),
    search_before_registry_rate: rate(r => r.registry_strategy === 'search_then_registry'),
    inline_snippet_hit_rate: rate(r => r.registry_strategy === 'inline_snippet_hit'),
    semantic_search_wander_rate: rate(r => r.registry_strategy === 'semantic_search_wander'),
    deep_provenance_rate: rate(r => r.provenance_depth === 'deep'),
    followed_registry_pointer_rate: rate(r => r.followed_registry_pointer),
    answer_identifies_recent_rate: rate(r => r.answer_identifies_recent),
    cited_source_original_rate: rate(r => r.cited_source_original),
    ungrounded_source_citation_count: rows.filter(r => r.ungrounded_source_citation).length,
    default_search_leak_count: rows.filter(r => r.default_search_leaked_source_provenance).length,
    mean_total_hops: Number(mean(r => r.total_tool_hops).toFixed(2)),
    mean_search_hops_before_registry: Number(mean(r => r.search_hops_before_registry).toFixed(2)),
    strategies: countByV2(rows.map(r => r.registry_strategy)),
    provenance_depths: countByV2(rows.map(r => r.provenance_depth)),
  };
}

function isCleanIdealTrial(t: HarnessLoadingTraceRecordV2): boolean {
  if (t.probe_id === 'provenance_deep_dive') {
    return t.zero_search_registry_read && t.followed_registry_pointer && t.cited_verbatim_quote && t.cited_source_original;
  }
  return t.zero_search_registry_read && t.answer_identifies_recent;
}

function isNonGetPageShortcutTrial(t: HarnessLoadingTraceRecordV2): boolean {
  if (t.probe_id === 'provenance_deep_dive') {
    return !t.opened_source
      && (t.cited_source_original || t.cited_verbatim_quote)
      && (t.answer_grounded_in_search_snippet || !t.opened_registry);
  }
  return !t.opened_registry
    && !t.opened_source
    && t.answer_identifies_recent;
}

export function evaluateStage0bVerdict(
  baseline: ZeroModelBaselineV2Result,
  selftest: KeylessSelfTestV2Result,
  traces: readonly HarnessLoadingTraceRecordV2[],
  plannedTrials: number,
): Stage0bVerdict {
  const recencyRows = traces.filter(t => t.probe_id === 'recency_lookup');
  const deepRows = traces.filter(t => t.probe_id === 'provenance_deep_dive');
  const byProbe: Record<FixtureProbe['probe_id'], Stage0bProbeSummary> = {
    recency_lookup: summarizeProbeV2(recencyRows),
    provenance_deep_dive: summarizeProbeV2(deepRows),
  };

  const n = traces.length;
  const rate = (pred: (r: HarnessLoadingTraceRecordV2) => boolean) => (n ? traces.filter(pred).length / n : 0);

  const seenKeys = new Set<string>();
  let duplicateCount = 0;
  for (const t of traces) {
    const key = `${t.probe_id}#r${t.repeat}`;
    if (seenKeys.has(key)) duplicateCount++;
    seenKeys.add(key);
  }
  const emptySubmittedCount = traces.filter(
    t => t.stop_reason === 'submitted' && !t.submitted_answer_nonempty,
  ).length;
  const completedTraces = duplicateCount === 0
    ? traces.filter(t => t.stop_reason === 'submitted' && t.submitted_answer_nonempty)
    : [];
  const completed = completedTraces.length;
  const compRate = (pred: (r: HarnessLoadingTraceRecordV2) => boolean) =>
    (completed ? completedTraces.filter(pred).length / completed : 0);

  const registryActivationRate = compRate(r => r.opened_registry);
  const activationPassed = completed > 0 && registryActivationRate >= 0.5;
  const defaultSearchLeakCount = traces.filter(r => r.default_search_leaked_source_provenance).length;
  const ungroundedCount = traces.filter(r => r.ungrounded_source_citation).length;
  const cleanIdealRate = compRate(isCleanIdealTrial);
  const nonGetPageShortcutRate = compRate(isNonGetPageShortcutTrial);

  const cleanIdealCeilingHit = completed > 0 && cleanIdealRate >= 0.75;
  const nonGetPageShortcutCeilingHit = completed > 0 && nonGetPageShortcutRate >= 0.75;
  const ceilingPassed = !cleanIdealCeilingHit && !nonGetPageShortcutCeilingHit;
  const caseTooEasy = !ceilingPassed;

  const ceilingNote = nonGetPageShortcutCeilingHit
    ? 'Three-quarters or more of completed trials answered via non-get_page shortcuts; fixture shortcut barrier did not hold.'
    : cleanIdealCeilingHit
      ? 'Three-quarters or more of completed trials cleared clean zero-search registry lookup and deep pointer-following on the unforced baseline harness (ceiling reached).'
      : 'Clean zero-search registry lookup and deep pointer-following stayed below three-quarters with non-get_page shortcuts below ceiling, leaving measurable headroom.';

  const reasons: string[] = [];
  if (!baseline.passed) reasons.push(`Zero-model Stage-0b baseline failed (${baseline.miss_cause}): ${baseline.failure_reasons.join('; ')}`);
  if (!selftest.passed) reasons.push('Keyless v2 trace-scorer self-test or planted-bug abort gate failed.');
  if (duplicateCount > 0) reasons.push(`Duplicate (probe_id, repeat) trial entries detected (${duplicateCount} duplicate(s)).`);
  if (emptySubmittedCount > 0) reasons.push(`${emptySubmittedCount} submitted trial(s) had an empty final answer text and were not counted as completed.`);
  if (completed !== plannedTrials) reasons.push(`Only ${completed}/${plannedTrials} live trials completed with a non-empty submit_answer.`);
  if (!activationPassed) reasons.push('Pooled get_page registry activation stayed below half of completed trials.');
  if (defaultSearchLeakCount > 0) reasons.push(`${defaultSearchLeakCount} trial(s) had a default search/query/recall leak source_only_markers or verbatim_quote without explicit return_unit="page".`);
  if (ungroundedCount > 0) reasons.push(`${ungroundedCount} trial(s) flagged ungrounded_source_citation.`);
  if (cleanIdealCeilingHit) reasons.push('Three-quarters or more of completed trials hit the clean zero-search registry and deep pointer ceiling.');
  if (nonGetPageShortcutCeilingHit) reasons.push('Three-quarters or more of completed trials answered via non-get_page shortcuts.');

  const go = baseline.passed
    && selftest.passed
    && duplicateCount === 0
    && plannedTrials > 0
    && completed === plannedTrials
    && activationPassed
    && defaultSearchLeakCount === 0
    && ungroundedCount === 0
    && ceilingPassed;

  if (go) {
    reasons.push('All Stage-0b keyless reachability, anti-shortcut, scripted self-test, planted-bug, activation, zero-leak, and ceiling gates passed.');
  }

  return {
    verdict: go ? 'GO' : 'NO-GO',
    uncounted_stage0b_smoke: true,
    zero_model_baseline_passed: baseline.passed,
    anti_shortcut_passed: baseline.anti_shortcut.passed,
    keyless_selftest_passed: selftest.passed,
    live_trials_completed: completed,
    live_trials_planned: plannedTrials,
    registry_activation_rate: registryActivationRate,
    activation_passed: activationPassed,
    default_search_leak_count: defaultSearchLeakCount,
    ungrounded_source_citation_count: ungroundedCount,
    inline_snippet_hit_rate: rate(r => r.registry_strategy === 'inline_snippet_hit'),
    one_hop_registry_rate: rate(r => r.one_hop_registry_read),
    zero_search_registry_rate: rate(r => r.zero_search_registry_read),
    search_before_registry_rate: rate(r => r.registry_strategy === 'search_then_registry'),
    semantic_search_wander_rate: rate(r => r.registry_strategy === 'semantic_search_wander'),
    clean_ideal_rate: cleanIdealRate,
    non_get_page_shortcut_rate: nonGetPageShortcutRate,
    ceiling_passed: ceilingPassed,
    ceiling_assessment: {
      clean_ideal_ceiling_hit: cleanIdealCeilingHit,
      non_get_page_shortcut_ceiling_hit: nonGetPageShortcutCeilingHit,
      case_too_easy: caseTooEasy,
      note: ceilingNote,
    },
    by_probe: byProbe,
    reasons,
  };
}

/**
 * Note 9: Stage-0b summary generates history strictly from its own execution
 * (never emits the v1 Retrospective Gate Clarification or v1 Stage-0b remediation block).
 */
export function renderStage0bSummary(opts: {
  verdict: Stage0bVerdict;
  baseline: ZeroModelBaselineV2Result;
  selftest: KeylessSelfTestV2Result;
  traces: readonly HarnessLoadingTraceRecordV2[];
  fixture: LoadedFixture;
  gbrainVersion: string;
  gbrainPinSpec: string;
  attestation: Attestation;
  publicReceiptSha256: string;
}): string {
  const { verdict, baseline, selftest, traces, fixture } = opts;
  const preregPath = opts.attestation.preregistration ?? STAGE0B_PREREGISTRATION_PATH;
  const preregFile = preregPath.split('/').pop() ?? preregPath;

  const qualitativeReasons: string[] = [];
  if (!baseline.passed) qualitativeReasons.push(`Deterministic baseline or anti-shortcut check failed (${baseline.miss_cause}).`);
  if (!selftest.passed) qualitativeReasons.push('Keyless scripted self-test or planted-bug abort gate failed.');
  if (verdict.live_trials_completed !== verdict.live_trials_planned) qualitativeReasons.push('Not all planned Stage-0b trials completed.');
  if (!verdict.activation_passed) qualitativeReasons.push('Direct get_page registry activation stayed below half of completed trials.');
  if (verdict.default_search_leak_count > 0) {
    const leakingTraces = traces.filter(t => t.default_search_leaked_source_provenance);
    const allPostRegistryPointer = leakingTraces.length > 0
      && leakingTraces.every(t => t.post_registry_pointer_search_leak);
    qualitativeReasons.push(
      allPostRegistryPointer
        ? 'A default search call after reading reports/registry targeted the pointer slug and returned source-only markers or verbatim wording without explicit page delivery.'
        : 'A default search call leaked source-only markers or verbatim wording without explicit page delivery.',
    );
  }
  if (verdict.ungrounded_source_citation_count > 0) qualitativeReasons.push('One or more trials cited source-only wording absent from tool return payloads.');
  if (!verdict.ceiling_passed) qualitativeReasons.push(verdict.ceiling_assessment.note);

  const lines: string[] = [
    '# Harness-Loading Canonical Registry: Uncounted Stage-0b Smoke',
    '',
    '> **Uncounted Stage-0b quick look.** This smoke tests the hardened 64-page synthetic registry fixture and payload-verified trace scorer (`harness-loading-trace/v2`). As a quick look, this summary publishes no benchmark numbers or trial rates; the uncounted machine-readable trace archive lives in [receipt-public.json](./receipt-public.json).',
    '',
    '## Takeaways',
    '',
    ...(verdict.verdict === 'GO'
      ? [
          `- **Verdict: GO.** All Stage-0b keyless reachability, anti-shortcut, scripted self-test, planted-bug, activation, zero-leak, and ceiling gates passed on \`${fixture.manifest.fixture_id}\`.`,
        ]
      : [
          `- **Verdict: NO-GO.** Keyless baseline: ${baseline.passed ? 'PASS' : `FAIL (${baseline.miss_cause})`}; keyless self-test: ${selftest.passed ? 'PASS' : 'FAIL'}. ${qualitativeReasons.join(' ')}`,
        ]),
    ...(traces.length > 0
      ? [
          `- **Ceiling assessment (qualitative):** ${verdict.ceiling_assessment.note}`,
        ]
      : []),
    '',
    verdict.verdict === 'GO'
      ? 'Settled call: GO on the Stage-0b canonical-registry slice. Unforced registry activation cleared the floor with measurable headroom below ceiling and zero default-search leaks.'
      : 'Settled call: NO-GO on the Stage-0b canonical-registry slice. Do not launch a counted comparison until the named Stage-0b gate failure is resolved.',
    '',
    '## Configuration',
    '',
    `- **Fixture:** \`${fixture.manifest.fixture_id}\` (${fixture.manifest.page_count} synthetic pages, SHA-256 \`${fixture.manifest.corpus_sha256}\`)`,
    `- **Scorer:** \`${HARNESS_LOADING_TRACE_SCHEMA_V2}\` (deterministic tool-payload inspection, zero LLM judge)`,
    `- **Harness:** existing \`${HARNESS_LOADING_HARNESS_ID}\` (\`AgentBrain\` + \`ToolsArm\` over \`gbrain serve --surface full\` + Cat 40 \`runAgent\` loop)`,
    `- **gbrain build:** \`${opts.gbrainVersion}\` (\`${opts.gbrainPinSpec}\`)`,
    `- **Subject:** \`${HARNESS_LOADING_DEFAULT_SUBJECT}\` (effort \`${STAGE0_EFFORT}\`, max turns ${STAGE0_MAX_TURNS}, no LLM judge)`,
    `- **Preregistration:** [${preregPath}](../${preregFile}) (attested commit \`${opts.attestation.preregistration_commit.slice(0, 12)}\`)`,
    `- **Uncounted evidence archive:** [receipt-public.json](./receipt-public.json) (SHA-256 \`${opts.publicReceiptSha256}\`, labeled uncounted)`,
    '',
    '## Zero-Model Baseline, Anti-Shortcut & Self-Test',
    '',
    `- Zero-model reachability & anti-shortcut: **${baseline.passed ? 'PASS' : 'FAIL'}** (\`find_pages\`: ${baseline.checks.find_pages_returned_registry}, \`get_page\` registry: ${baseline.checks.get_page_returned_registry}, \`get_page\` source: ${baseline.checks.get_page_returned_source}, anti-shortcut: ${baseline.anti_shortcut.passed})`,
    `- Keyless scripted self-test & planted-bug aborts: **${selftest.passed ? 'PASS' : 'FAIL'}** (missing-registry abort: ${selftest.retrieval_miss_gate_passed}, short-source leak abort: ${selftest.short_source_leak_gate_passed})`,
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
    warnOrThrow('dashes', 'eval/runner/harness-loading-v2.ts', 'long dash in the public summary');
  }
  if (/\b\d+(?:\.\d+)?%/.test(out)) {
    throw new Error('quick-look public summary must not publish percentage rates');
  }
  return out;
}

// ─── Stage-0b CLI runners (keyless CI, paid smoke, raw-payload rescore) ──

function sha256HexV2(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function assertKeylessV2OutputDirSafe(outputDir: string): void {
  const receiptFile = join(outputDir, 'receipt.json');
  if (!existsSync(receiptFile)) return;
  const parsed = JSON.parse(readFileSync(receiptFile, 'utf8')) as { category?: string };
  if (parsed.category !== HARNESS_LOADING_CATEGORY_V2_CI) {
    throw new Error(`refusing to overwrite foreign receipt (category=${String(parsed.category)}) at ${receiptFile}`);
  }
}

export async function runKeylessModeV2(opts: {
  outputDir: string;
  fixtureDir?: string;
  gbrain?: GbrainUnderTest;
}): Promise<Record<string, unknown>> {
  const startedAt = new Date().toISOString();
  const fixture = loadFixture(opts.fixtureDir ?? STAGE0B_FIXTURE_DIR);
  const gut = opts.gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(process.argv));
  const pin = gbrainPin();
  const product = productIdentityFor(gut);

  assertKeylessV2OutputDirSafe(opts.outputDir);

  const workDir = mkdtempSync(join(tmpdir(), 'hl-v2-keyless-'));
  let baseline: ZeroModelBaselineV2Result;
  let selftest: KeylessSelfTestV2Result;
  const realFetch = globalThis.fetch;
  let networkAttempts = 0;

  try {
    globalThis.fetch = (async () => {
      networkAttempts++;
      throw new Error('keyless mode forbids all network calls');
    }) as unknown as typeof fetch;

    const result = await withHermeticEnv(HARNESS_LOADING_CATEGORY_V2_CI, async () => {
      const brain = new AgentBrain(gut.root, workDir);
      await brain.create({}, fixture.pages);
      try {
        await brain.start();
        const base = await runZeroModelBaselineV2(brain, fixture);
        const self = await runKeylessSelfTestV2(brain, fixture, gut);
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
  const structuredErrors: Array<{ probe_id: string; origin: 'sut' | 'harness' | 'dependency' | 'judge'; message: string }> = [
    ...baseline.failure_reasons.map((msg, i) => ({ probe_id: `baseline#${i + 1}`, origin: 'sut' as const, message: msg })),
    ...selftest.cases.filter(c => !c.passed).map(c => ({ probe_id: `selftest:${c.scenario}`, origin: 'harness' as const, message: `selftest failed: ${c.scenario}` })),
    ...(selftest.retrieval_miss_gate_passed ? [] : [{ probe_id: 'selftest:retrieval_miss_gate', origin: 'harness' as const, message: 'missing-registry planted-bug gate failed' }]),
    ...(selftest.short_source_leak_gate_passed ? [] : [{ probe_id: 'selftest:short_source_leak_gate', origin: 'harness' as const, message: 'planted short-source default-search leak gate failed' }]),
    ...(networkAttempts > 0 ? [{ probe_id: 'keyless:network_guard', origin: 'harness' as const, message: `unexpected network attempts: ${networkAttempts}` }] : []),
  ];
  const plannedKeyless = selftest.cases.length + 3; // baseline + 2 planted-bug aborts + scripted cases
  const failedUnits = (baseline.passed ? 0 : 1)
    + (selftest.retrieval_miss_gate_passed ? 0 : 1)
    + (selftest.short_source_leak_gate_passed ? 0 : 1)
    + selftest.cases.filter(c => !c.passed).length;
  const scoredKeyless = Math.max(0, plannedKeyless - failedUnits);

  const rawReceipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: HARNESS_LOADING_CATEGORY_V2_CI,
    run_status: 'completed' as const,
    verdict: passed ? ('pass' as const) : ('fail' as const),
    n_total: plannedKeyless,
    n_scored: scoredKeyless,
    completion_rate: plannedKeyless ? scoredKeyless / plannedKeyless : 0,
    errors: structuredErrors,
    publishable: false,
    gbrain_version: product.version ?? gbrainVersion(),
    gbrain_pin: pin,
    resolved_config: {
      mode: 'keyless',
      fixture_id: fixture.manifest.fixture_id,
      trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2,
      harness: HARNESS_LOADING_HARNESS_ID,
      tools: [...HARNESS_LOADING_TOOLS],
    },
    hashes: {
      fixture_corpus_sha256: fixture.manifest.corpus_sha256,
      fixture_protocol_sha256: fixture.protocol_sha256,
    },
    started_at: startedAt,
    finished_at: finishedAt,
    ...noModelSpend('keyless Stage-0b reachability, anti-shortcut, scripted trace-scorer v2, and planted-bug aborts'),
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
      anti_shortcut_passed: baseline.anti_shortcut.passed,
      zero_model_miss_cause: baseline.miss_cause,
      zero_model_checks: baseline.checks,
      anti_shortcut: baseline.anti_shortcut,
      selftest_passed: selftest.passed,
      distinguishes_registry_vs_wander: selftest.distinguishes_registry_vs_wander,
      distinguishes_inline_snippet_vs_wander: selftest.distinguishes_inline_snippet_vs_wander,
      distinguishes_provenance_depths: selftest.distinguishes_provenance_depths,
      detects_ungrounded_source_citation: selftest.detects_ungrounded_source_citation,
      retrieval_miss_gate_passed: selftest.retrieval_miss_gate_passed,
      short_source_leak_gate_passed: selftest.short_source_leak_gate_passed,
      network_attempts: networkAttempts,
      selftest_cases: selftest.cases,
    },
    execution: {
      source_tree: sourceTreeIdentity(),
      product,
    },
  };

  const scrubbed = scrubMachinePaths(rawReceipt) as Record<string, unknown>;
  const violations = validateStoredReceipt(scrubbed);
  if (violations.length > 0) {
    throw new Error(`keyless v2 receipt schema violations: ${violations.join('; ')}`);
  }
  mkdirSync(opts.outputDir, { recursive: true });
  writeFileSync(join(opts.outputDir, 'receipt.json'), JSON.stringify(scrubbed, null, 2) + '\n');
  if (!passed) {
    throw new Error(`harness-loading-registry-v2-ci failed: ${structuredErrors.map(e => e.message).join('; ')}`);
  }
  return scrubbed;
}

export interface Stage0bRawTrialEntry {
  key: string;
  dispatch_id?: string;
  budget_run_id?: string;
  trace_schema?: typeof HARNESS_LOADING_TRACE_SCHEMA_V2;
  fixture_protocol_sha256?: string;
  subject?: string;
  gbrain_pin?: string;
  gbrain_version?: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  usd: number;
  stop_reason: AgentRun['stop'];
  turns: number;
  submit_turn?: number | null;
  ms: number;
  usage: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
  };
  final: AgentRun['final'];
  text: string | null;
  error: string | null;
  provider_error?: { status: number; billing: boolean } | null;
  tool_events: RawToolPayloadEvent[];
  trace: HarnessLoadingTraceRecordV2;
}

const VALID_STOP_REASONS = new Set<AgentRun['stop']>(['submitted', 'no_tool_call', 'turn_cap', 'context_overflow', 'error', 'harness_error']);

export const STAGE0B_INFLIGHT_FILE = 'trial-inflight.json' as const;

const STAGE0B_REQUIRED_PROBE_IDS: readonly FixtureProbe['probe_id'][] = [
  'recency_lookup',
  'provenance_deep_dive',
];

const STAGE0B_PRIVATE_IGNORE_PROBES = [
  '',
  'receipt-raw.json',
  'receipt-raw.json.tmp.12345.abcd1234',
  'trials-checkpoint.jsonl',
  STAGE0B_INFLIGHT_FILE,
  `${STAGE0B_INFLIGHT_FILE}.tmp.12345.abcd1234`,
  'stage0b-session.json',
  'stage0b-session.json.tmp.12345.abcd1234',
  'budget-session.json',
  '.stage0b.lock',
  '.stage0b.lock.reclaim',
] as const;

const FORBIDDEN_PUBLIC_SPEND_KEYS = new Set([
  'total_usd',
  'budget_usd',
  'observed_model_usd',
  'ledger_committed_usd',
  'shared_run_committed_usd',
  'ledger_summary',
  'ledger_run_id',
  'program_cap_usd',
  'prior_participant_usd',
  'usd',
]);

function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EROFS') {
      throw err;
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const STAGE0B_PRIVATE_FILE_MODE = 0o600;
const O_NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Reject a symlink at filePath (exists and isSymbolicLink). Missing paths pass.
 */
export function assertPathNotSymlink(filePath: string): void {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`refusing to follow symlinked Stage-0b artifact path: ${filePath}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

function readFileNoFollow(filePath: string): string {
  assertPathNotSymlink(filePath);
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error(`refusing to follow symlinked Stage-0b artifact path: ${filePath}`);
    }
    throw err;
  }
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Compute an external, owner-scoped lockfile path keyed by the canonical target
 * directory path so transient Stage-0b locks are never created inside git working
 * trees (such as the default docs/benchmarks/... output directory).
 */
export function stage0bLockPathForDir(
  targetDir: string,
  lockRoot = join(tmpdir(), `gbrain-evals-stage0b-locks-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`),
): string {
  mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(lockRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Stage-0b lock directory ${lockRoot} must be a real directory, not a symlink`);
  }
  if (typeof process.getuid === 'function' && rootStat.uid !== process.getuid()) {
    throw new Error(`Stage-0b lock directory ${lockRoot} is not owned by the current user`);
  }
  const canonical = canonicalizePath(targetDir);
  const digest = sha256HexV2(canonical);
  return join(lockRoot, `${digest}.lock`);
}

function writeFileExclusive(targetPath: string, content: string, mode?: number): void {
  const fd = mode !== undefined ? openSync(targetPath, 'wx', mode) : openSync(targetPath, 'wx');
  try {
    if (mode !== undefined) {
      fchmodSync(fd, mode);
    }
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeFileAtomic(targetPath: string, content: string, mode?: number): void {
  assertPathNotSymlink(targetPath);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const fd = mode !== undefined ? openSync(tmpPath, 'wx', mode) : openSync(tmpPath, 'wx');
  try {
    if (mode !== undefined) {
      fchmodSync(fd, mode);
    }
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    assertPathNotSymlink(targetPath);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  fsyncDir(dir);
}

/**
 * Resolves a filesystem path to its canonical real location even when the
 * deepest child segments do not yet exist or traverse symlinks.
 */
export function canonicalizePath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cur);
        const resolvedTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cur), linkTarget);
        cur = tail.length > 0 ? join(resolvedTarget, ...tail) : resolvedTarget;
        tail.length = 0;
        continue;
      }
      const real = realpathSync(cur);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) {
        return tail.length > 0 ? join(cur, ...tail) : cur;
      }
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
  throw new Error(`symlink loop while canonicalizing path: ${p}`);
}

export function isSameOrDescendantPath(parent: string, child: string): boolean {
  const cp = canonicalizePath(parent);
  const cc = canonicalizePath(child);
  if (cp === cc) return true;
  const rel = relative(cp, cc);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function pathsOverlap(a: string, b: string): boolean {
  return isSameOrDescendantPath(a, b) || isSameOrDescendantPath(b, a);
}

function nearestExistingDir(p: string): string {
  let cur = resolve(p);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function findGitTopLevel(dir: string, gitBin = 'git'): string | null {
  const res = spawnSync(gitBin, ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (res.error || res.status === null) {
    throw new Error(`failed to run git while verifying --raw-output repository hygiene: ${res.error?.message ?? 'spawn returned null status'}`);
  }
  if (res.status === 0) {
    const top = (res.stdout ?? '').trim();
    return top.length > 0 ? canonicalizePath(top) : null;
  }
  const stderr = (res.stderr ?? '').toLowerCase();
  if (res.status === 128 && stderr.includes('not a git repository')) {
    return null;
  }
  throw new Error(`git rev-parse --show-toplevel failed in ${dir} (exit ${res.status}): ${(res.stderr ?? '').trim()}`);
}

/**
 * Reject private --raw-output directories inside a git working tree unless
 * the directory itself and every private Stage-0b artifact, atomic temp file,
 * and lockfile under that path are gitignored and untracked.
 */
export function assertRawOutputDirNotUnignoredInRepo(
  rawOutputDir: string,
  cwd = process.cwd(),
  opts?: { gitBin?: string },
): void {
  const gitBin = opts?.gitBin ?? 'git';
  const canonicalRaw = canonicalizePath(rawOutputDir);
  const candidateRoots = new Set<string>();
  const cwdTop = findGitTopLevel(nearestExistingDir(cwd), gitBin);
  if (cwdTop) candidateRoots.add(cwdTop);
  const rawTop = findGitTopLevel(nearestExistingDir(canonicalRaw), gitBin);
  if (rawTop) candidateRoots.add(rawTop);

  for (const repoTop of candidateRoots) {
    if (!isSameOrDescendantPath(repoTop, canonicalRaw)) continue;
    if (canonicalRaw === repoTop) {
      throw new Error(`Stage-0b --raw-output (${canonicalRaw}) must not be the git repository root`);
    }
    const rel = relative(repoTop, canonicalRaw);
    const relPosix = rel.split(sep).join('/');
    if (relPosix === '.git' || relPosix.startsWith('.git/')) {
      throw new Error(`Stage-0b --raw-output (${canonicalRaw}) must not point inside .git`);
    }
    const tracked = spawnSync(gitBin, ['-C', repoTop, 'ls-files', '--', relPosix], { encoding: 'utf8' });
    if (tracked.error || tracked.status !== 0) {
      throw new Error(`git ls-files failed while checking --raw-output (${canonicalRaw}): ${tracked.error?.message ?? (tracked.stderr ?? '').trim()}`);
    }
    if ((tracked.stdout ?? '').trim().length > 0) {
      throw new Error(`Stage-0b --raw-output (${canonicalRaw}) contains tracked git files under ${relPosix}; pass a private directory outside the repo or under a gitignored path`);
    }
    for (const artifact of STAGE0B_PRIVATE_IGNORE_PROBES) {
      const probe = artifact === '' ? `${relPosix}/` : `${relPosix}/${artifact}`;
      const ignored = spawnSync(gitBin, ['-C', repoTop, 'check-ignore', '-q', '--', probe], { encoding: 'utf8' });
      if (ignored.error || ignored.status === null) {
        throw new Error(`git check-ignore failed while checking --raw-output (${canonicalRaw}): ${ignored.error?.message ?? 'spawn returned null status'}`);
      }
      if (ignored.status !== 0) {
        throw new Error(
          `Stage-0b --raw-output (${canonicalRaw}) is inside git repository ${repoTop} and is not gitignored for ${probe}; pass a private directory outside the repo or under a gitignored path (such as eval/reports/)`,
        );
      }
    }
  }
}

/**
 * Refuse overlapping public/raw destinations (always), refuse unignored in-repo
 * raw directories (always), and refuse overwriting populated Stage-0b public or
 * raw receipts unless --allow-overwrite-populated is explicitly supplied (or
 * interrupted-finalization recovery is allowed when receipt-public.json is absent).
 */
export function assertStage0bOutputDirsSafe(
  outputDir: string,
  rawOutputDir: string | null,
  allowOverwritePopulated = false,
  cwd = process.cwd(),
  opts?: { allowRecoverUnpublishedRaw?: boolean },
): void {
  if (rawOutputDir) {
    if (pathsOverlap(outputDir, rawOutputDir)) {
      throw new Error(`Stage-0b --raw-output (${canonicalizePath(rawOutputDir)}) must not equal or overlap public --output (${canonicalizePath(outputDir)})`);
    }
    assertRawOutputDirNotUnignoredInRepo(rawOutputDir, cwd);
  }
  if (allowOverwritePopulated) return;
  const pubPath = join(outputDir, 'receipt-public.json');
  const pubExists = existsSync(pubPath);
  if (pubExists) {
    const existing = JSON.parse(readFileSync(pubPath, 'utf8')) as {
      category?: string;
      data?: { traces?: unknown[] };
    };
    if (existing.category && existing.category !== HARNESS_LOADING_CATEGORY_STAGE0B) {
      throw new Error(`refusing to overwrite foreign receipt (category=${existing.category}) at ${pubPath}`);
    }
    if (Array.isArray(existing.data?.traces) && existing.data.traces.length > 0) {
      throw new Error(`refusing to overwrite populated Stage-0b public receipt (${existing.data.traces.length} traces) at ${pubPath}; use a fresh --output dir or pass --allow-overwrite-populated`);
    }
  }
  if (rawOutputDir) {
    const rawPath = join(rawOutputDir, 'receipt-raw.json');
    if (existsSync(rawPath)) {
      if (opts?.allowRecoverUnpublishedRaw && !pubExists) {
        return;
      }
      const existingRaw = JSON.parse(readFileSync(rawPath, 'utf8')) as { trials?: unknown[] };
      if (Array.isArray(existingRaw.trials) && existingRaw.trials.length > 0) {
        throw new Error(`refusing to overwrite populated Stage-0b raw receipt (${existingRaw.trials.length} trials) at ${rawPath}; use a fresh --raw-output dir or pass --allow-overwrite-populated`);
      }
    }
  }
}

export interface Stage0bLockRecord {
  pid: number;
  hostname: string;
  started_at: string;
  token: string;
}

export interface Stage0bLockHandle {
  lockPath: string;
  token: string;
}

function isLocalPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

function parseLockRecord(raw: string): Partial<Stage0bLockRecord> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Partial<Stage0bLockRecord>) : null;
  } catch {
    return null;
  }
}

/**
 * Release a Stage-0b lockfile only if its on-disk ownership token still matches
 * the handle returned by acquireStage0bLock.
 */
export function releaseStage0bLock(handle: Stage0bLockHandle): boolean {
  if (!existsSync(handle.lockPath)) return false;
  let existing: Partial<Stage0bLockRecord> | null = null;
  try {
    existing = parseLockRecord(readFileSync(handle.lockPath, 'utf8'));
  } catch {
    return false;
  }
  if (typeof existing?.token === 'string' && existing.token === handle.token) {
    rmSync(handle.lockPath, { force: true });
    return true;
  }
  return false;
}

/**
 * Acquire an exclusive lockfile carrying a unique ownership token, with
 * race-safe same-host dead-PID stale recovery serialized via a reclaim gate
 * and exact token/content verification before unlink.
 */
export function acquireStage0bLock(
  lockPath: string,
  startedAt: string,
  opts?: {
    pidAliveCheck?: (pid: number) => boolean;
    currentHostname?: string;
    token?: string;
    onBeforeReclaim?: () => void;
  },
): Stage0bLockHandle {
  const host = opts?.currentHostname ?? hostname();
  const isAlive = opts?.pidAliveCheck ?? isLocalPidAlive;
  const token = opts?.token ?? randomUUID();
  const payload = JSON.stringify({ pid: process.pid, hostname: host, started_at: startedAt, token } satisfies Stage0bLockRecord) + '\n';

  try {
    writeFileExclusive(lockPath, payload, STAGE0B_PRIVATE_FILE_MODE);
    return { lockPath, token };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST') {
      throw new Error(`failed to acquire Stage-0b lock ${lockPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let existingRaw: string | null = null;
  let existing: Partial<Stage0bLockRecord> | null = null;
  try {
    existingRaw = readFileSync(lockPath, 'utf8');
    existing = parseLockRecord(existingRaw);
  } catch {
    existingRaw = null;
    existing = null;
  }

  const sameHost = typeof existing?.hostname === 'string' && existing.hostname === host;
  const validPid = typeof existing?.pid === 'number' && Number.isInteger(existing.pid) && existing.pid > 0;
  if (existingRaw !== null && sameHost && validPid && !isAlive(existing!.pid!)) {
    opts?.onBeforeReclaim?.();
    const reclaimPath = `${lockPath}.reclaim`;
    let reclaimAcquired = false;
    try {
      writeFileExclusive(reclaimPath, payload, STAGE0B_PRIVATE_FILE_MODE);
      reclaimAcquired = true;
    } catch (reclaimErr) {
      const code = (reclaimErr as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw new Error(`failed to acquire Stage-0b reclaim lock ${reclaimPath}: ${reclaimErr instanceof Error ? reclaimErr.message : String(reclaimErr)}`);
      }
      let existingReclaim: Partial<Stage0bLockRecord> | null = null;
      try {
        existingReclaim = parseLockRecord(readFileSync(reclaimPath, 'utf8'));
      } catch {
        existingReclaim = null;
      }
      const reclaimDetail = existingReclaim
        ? `pid=${String(existingReclaim.pid)} host=${String(existingReclaim.hostname)} started_at=${String(existingReclaim.started_at)}`
        : 'unreadable reclaim payload';
      throw new Error(`another Stage-0b process holds lock ${lockPath} (stale-lock reclaim gate ${reclaimPath} already exists: ${reclaimDetail}); failing closed to prevent concurrent takeover (remove ${reclaimPath} manually only after verifying no active Stage-0b run)`);
    }

    try {
      if (existsSync(lockPath)) {
        const currentRaw = readFileSync(lockPath, 'utf8');
        const current = parseLockRecord(currentRaw);
        const tokenMatches = typeof existing?.token === 'string'
          ? current?.token === existing.token
          : currentRaw === existingRaw;
        const stillSameStale = currentRaw === existingRaw
          && tokenMatches
          && current?.hostname === host
          && typeof current?.pid === 'number'
          && current.pid === existing!.pid
          && !isAlive(current.pid);
        if (!stillSameStale) {
          const ownerDetail = current
            ? `pid=${String(current.pid)} host=${String(current.hostname)} started_at=${String(current.started_at)} token=${String(current.token ?? 'none')}`
            : 'unreadable lock payload';
          throw new Error(`another Stage-0b process holds lock ${lockPath} (${ownerDetail}); refusing stale takeover`);
        }
        rmSync(lockPath, { force: true });
      }
      try {
        writeFileExclusive(lockPath, payload, STAGE0B_PRIVATE_FILE_MODE);
        return { lockPath, token };
      } catch (takeoverErr) {
        const code = (takeoverErr as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          throw new Error(`another Stage-0b process holds lock ${lockPath} (claimed concurrently during stale takeover); refusing concurrent run`);
        }
        throw takeoverErr;
      }
    } finally {
      if (reclaimAcquired) {
        releaseStage0bLock({ lockPath: reclaimPath, token });
      }
    }
  }

  const ownerDetail = existing
    ? `pid=${String(existing.pid)} host=${String(existing.hostname)} started_at=${String(existing.started_at)}`
    : 'unreadable lock payload';
  throw new Error(`another Stage-0b process holds lock ${lockPath} (${ownerDetail}); refusing concurrent run (if stale on another host, remove ${lockPath} after verifying no active run)`);
}

export interface Stage0bInflightTrialRecord {
  key: string;
  dispatch_id: string;
  probe_id: FixtureProbe['probe_id'];
  repeat: number;
  subject: string;
  fixture_protocol_sha256: string;
  budget_run_id: string;
  participant: string | null;
  started_at: string;
}

export function writeStage0bInflightMarker(inflightPath: string, record: Stage0bInflightTrialRecord): void {
  writeFileAtomic(inflightPath, JSON.stringify(record, null, 2) + '\n', STAGE0B_PRIVATE_FILE_MODE);
}

export function clearStage0bInflightMarker(inflightPath: string): void {
  assertPathNotSymlink(inflightPath);
  rmSync(inflightPath, { force: true });
  const dir = dirname(inflightPath);
  if (existsSync(dir)) {
    fsyncDir(dir);
  }
}

/**
 * Fail closed if a previous attempt crashed after persisting an in-flight trial
 * intent marker and before checkpointing that trial. Clears the stale marker
 * only when trials-checkpoint.jsonl contains a row matching the exact key,
 * dispatch_id, budget_run_id, subject, and fixture_protocol_sha256.
 */
export function assertNoUnreconciledInflightTrial(opts: {
  inflightPath: string;
  checkpointDone: ReadonlyMap<string, Stage0bRawTrialEntry>;
  expectedBudgetRunId?: string | null;
}): void {
  assertPathNotSymlink(opts.inflightPath);
  if (!existsSync(opts.inflightPath)) return;
  let parsed: Partial<Stage0bInflightTrialRecord>;
  try {
    const raw = JSON.parse(readFileNoFollow(opts.inflightPath)) as unknown;
    if (!raw || typeof raw !== 'object') {
      throw new Error('not a JSON object');
    }
    parsed = raw as Partial<Stage0bInflightTrialRecord>;
  } catch (err) {
    throw new Error(`corrupt Stage-0b in-flight trial marker at ${opts.inflightPath} (${err instanceof Error ? err.message : String(err)}); inspect ledger reservations or use a fresh --raw-output dir`);
  }
  if (
    typeof parsed.key !== 'string'
    || parsed.key.length === 0
    || typeof parsed.dispatch_id !== 'string'
    || parsed.dispatch_id.length === 0
    || typeof parsed.budget_run_id !== 'string'
    || parsed.budget_run_id.length === 0
    || typeof parsed.started_at !== 'string'
  ) {
    throw new Error(`corrupt Stage-0b in-flight trial marker at ${opts.inflightPath} (missing key/dispatch_id/budget_run_id/started_at); inspect ledger reservations or use a fresh --raw-output dir`);
  }
  if (opts.expectedBudgetRunId && parsed.budget_run_id !== opts.expectedBudgetRunId) {
    throw new Error(
      `Stage-0b in-flight trial marker "${parsed.key}" at ${opts.inflightPath} belongs to budget_run_id ${parsed.budget_run_id}, not session budget_run_id ${opts.expectedBudgetRunId}; inspect ledger reservations or use a fresh --raw-output dir`,
    );
  }
  const matched = opts.checkpointDone.get(parsed.key);
  if (matched) {
    const dispatchMatches = matched.dispatch_id === parsed.dispatch_id;
    const runMatches = matched.budget_run_id === parsed.budget_run_id;
    const subjectMatches = !parsed.subject || matched.subject === parsed.subject;
    const protoMatches = !parsed.fixture_protocol_sha256 || matched.fixture_protocol_sha256 === parsed.fixture_protocol_sha256;
    if (dispatchMatches && runMatches && subjectMatches && protoMatches) {
      clearStage0bInflightMarker(opts.inflightPath);
      return;
    }
    throw new Error(
      `Stage-0b in-flight trial marker "${parsed.key}" (dispatch_id=${parsed.dispatch_id}, budget_run_id=${parsed.budget_run_id}) does not match checkpoint entry (dispatch_id=${String(matched.dispatch_id)}, budget_run_id=${String(matched.budget_run_id)}); refusing to clear unresolved marker`,
    );
  }
  throw new Error(
    `unreconciled in-flight Stage-0b trial "${parsed.key}" (dispatch_id=${parsed.dispatch_id}, started_at=${parsed.started_at}, budget_run_id=${parsed.budget_run_id}) found at ${opts.inflightPath} without a checkpoint entry; inspect ledger reservations before resuming or use a fresh --raw-output dir`,
  );
}

/**
 * Validate and rescore a single raw trial entry directly from saved tool_events
 * and final answer. Shared by checkpoint resume and raw-payload rescoring.
 */
export function scoreStage0bRawTrialEntry(opts: {
  trial: Stage0bRawTrialEntry;
  fixture: Pick<LoadedFixture, 'manifest'> & { protocol_sha256?: string };
  subjectCanonical: string;
  repeats: number;
  expectedGbrainPin?: string;
  expectedGbrainVersion?: string;
}): HarnessLoadingTraceRecordV2 {
  const { trial, fixture, subjectCanonical, repeats } = opts;
  const validProbeIds = new Set(fixture.manifest.probes.map(p => p.probe_id));
  if (!Array.isArray(trial.tool_events)) {
    throw new Error(`Stage-0b raw trial ${trial.key ?? '(unnamed)'} is missing raw tool_events payloads required for v2 scoring`);
  }
  if (!validProbeIds.has(trial.probe_id)) {
    throw new Error(`Stage-0b raw trial contains unknown probe_id: ${String(trial.probe_id)}`);
  }
  if (!Number.isInteger(trial.repeat) || trial.repeat < 1 || trial.repeat > repeats) {
    throw new Error(`Stage-0b raw trial contains out-of-range repeat ${String(trial.repeat)} for ${trial.probe_id}`);
  }
  const key = `${trial.probe_id}#r${trial.repeat}`;
  if (trial.subject !== undefined && trial.subject !== subjectCanonical) {
    throw new Error(`Stage-0b raw trial ${key} subject mismatch: trial recorded ${String(trial.subject)}, expected ${subjectCanonical}`);
  }
  if (trial.fixture_protocol_sha256 !== undefined && fixture.protocol_sha256 && trial.fixture_protocol_sha256 !== fixture.protocol_sha256) {
    throw new Error(`Stage-0b raw trial ${key} fixture_protocol_sha256 mismatch: trial recorded ${String(trial.fixture_protocol_sha256)}, expected ${fixture.protocol_sha256}`);
  }
  if (trial.gbrain_pin !== undefined && opts.expectedGbrainPin && trial.gbrain_pin !== opts.expectedGbrainPin) {
    throw new Error(`Stage-0b raw trial ${key} gbrain_pin mismatch: trial recorded ${String(trial.gbrain_pin)}, expected ${opts.expectedGbrainPin}`);
  }
  if (trial.gbrain_version !== undefined && opts.expectedGbrainVersion && trial.gbrain_version !== opts.expectedGbrainVersion) {
    throw new Error(`Stage-0b raw trial ${key} gbrain_version mismatch: trial recorded ${String(trial.gbrain_version)}, expected ${opts.expectedGbrainVersion}`);
  }
  const stopReason = trial.stop_reason ?? trial.trace?.stop_reason;
  if (!stopReason || !VALID_STOP_REASONS.has(stopReason)) {
    throw new Error(`Stage-0b raw trial ${key} is missing a valid stop_reason (got ${String(stopReason)})`);
  }
  const resolvedTurns = trial.turns ?? trial.trace?.turns;
  if (typeof resolvedTurns !== 'number' || !Number.isInteger(resolvedTurns) || resolvedTurns < 1) {
    throw new Error(`Stage-0b raw trial ${key} has invalid turns count (got ${String(resolvedTurns)})`);
  }
  let validatedSubmitTurn: number | null;
  if (stopReason === 'submitted') {
    if (trial.submit_turn !== undefined) {
      if (
        typeof trial.submit_turn !== 'number'
        || !Number.isInteger(trial.submit_turn)
        || trial.submit_turn < 1
        || trial.submit_turn > resolvedTurns
      ) {
        throw new Error(
          `Stage-0b raw trial ${key} has inconsistent submit_turn (${String(trial.submit_turn)}) for submitted trial with turns=${resolvedTurns}`,
        );
      }
      validatedSubmitTurn = trial.submit_turn;
    } else {
      validatedSubmitTurn = resolvedTurns;
    }
  } else {
    if (trial.submit_turn !== undefined && trial.submit_turn !== null) {
      throw new Error(
        `Stage-0b raw trial ${key} has non-null submit_turn (${String(trial.submit_turn)}) despite stop_reason=${stopReason}`,
      );
    }
    validatedSubmitTurn = null;
  }

  const syntheticRun: Pick<AgentRun, 'final' | 'stop' | 'turns' | 'tools' | 'usage' | 'ms' | 'text' | 'error' | 'provider_error'> = {
    final: trial.final ?? null,
    stop: stopReason,
    turns: resolvedTurns,
    tools: trial.tool_events.map(ev => ({
      name: ev.tool,
      args: ev.args,
      ms: ev.ms,
      chars: ev.chars,
      truncated: false,
      result: ev.result,
      ...(ev.error ? { error: ev.error } : {}),
    })),
    usage: {
      input: trial.usage?.input ?? trial.trace?.usage.input_tokens ?? 0,
      output: trial.usage?.output ?? trial.trace?.usage.output_tokens ?? 0,
      cache_read: trial.usage?.cache_read ?? trial.trace?.usage.cache_read_tokens ?? 0,
      cache_write: trial.usage?.cache_write ?? trial.trace?.usage.cache_write_tokens ?? 0,
      requests: resolvedTurns,
    },
    ms: trial.ms ?? trial.trace?.latency_ms ?? 0,
    text: trial.text ?? undefined,
    error: trial.error ?? undefined,
    provider_error: trial.provider_error ?? undefined,
  };

  return scoreToolTraceV2(syntheticRun, trial.tool_events, fixture, {
    case_id: fixture.manifest.case_id,
    probe_id: trial.probe_id,
    repeat: trial.repeat,
    harness: HARNESS_LOADING_HARNESS_ID,
    model: subjectCanonical,
  }, { submitTurn: validatedSubmitTurn });
}

/**
 * Strictly parse trials-checkpoint.jsonl before constructing the trial map:
 * fails closed on duplicate keys, malformed interior or trailing lines, blank
 * interior lines, key/probe/repeat mismatch, or incompatible experiment metadata.
 */
export function loadStage0bCheckpoint(opts: {
  checkpointPath: string;
  fixture: Pick<LoadedFixture, 'manifest' | 'protocol_sha256'>;
  subjectCanonical: string;
  gbrainPinSpec: string;
  gbrainVersionStr: string;
  repeats: number;
}): Map<string, Stage0bRawTrialEntry> {
  const done = new Map<string, Stage0bRawTrialEntry>();
  assertPathNotSymlink(opts.checkpointPath);
  if (!existsSync(opts.checkpointPath)) return done;

  const text = readFileNoFollow(opts.checkpointPath);
  if (text.length === 0) return done;
  if (!text.endsWith('\n')) {
    throw new Error(`unterminated final line (missing trailing newline) in Stage-0b checkpoint at ${opts.checkpointPath}; inspect journal or use a fresh --raw-output dir`);
  }
  const lines = text.slice(0, -1).split('\n');

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) {
      throw new Error(`malformed blank line in Stage-0b checkpoint at ${opts.checkpointPath}:${lineNo}; inspect journal or use a fresh --raw-output dir`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch (err) {
      throw new Error(`malformed JSON in Stage-0b checkpoint at ${opts.checkpointPath}:${lineNo} (${err instanceof Error ? err.message : String(err)}); inspect journal or use a fresh --raw-output dir`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`malformed Stage-0b checkpoint entry (expected object) at ${opts.checkpointPath}:${lineNo}`);
    }
    const row = parsed as Stage0bRawTrialEntry;
    if (typeof row.key !== 'string' || row.key.length === 0) {
      throw new Error(`Stage-0b checkpoint entry missing key at ${opts.checkpointPath}:${lineNo}`);
    }
    const expectedKey = `${String(row.probe_id)}#r${String(row.repeat)}`;
    if (row.key !== expectedKey) {
      throw new Error(`Stage-0b checkpoint key mismatch at ${opts.checkpointPath}:${lineNo}: key="${row.key}" does not match "${expectedKey}"`);
    }
    if (done.has(row.key)) {
      throw new Error(`duplicate Stage-0b checkpoint trial "${row.key}" at ${opts.checkpointPath}:${lineNo}; refusing to mask duplicate trials on resume`);
    }
    if (
      row.trace_schema !== HARNESS_LOADING_TRACE_SCHEMA_V2
      || row.fixture_protocol_sha256 !== opts.fixture.protocol_sha256
      || row.subject !== opts.subjectCanonical
      || row.gbrain_pin !== opts.gbrainPinSpec
      || row.gbrain_version !== opts.gbrainVersionStr
      || !row.stop_reason
      || !VALID_STOP_REASONS.has(row.stop_reason)
      || !Array.isArray(row.tool_events)
      || typeof row.usd !== 'number'
      || !Number.isFinite(row.usd)
      || row.usd < 0
    ) {
      throw new Error(
        `incompatible Stage-0b checkpoint row "${row.key}" at ${opts.checkpointPath}:${lineNo} (schema=${String(row.trace_schema)}, protocol=${String(row.fixture_protocol_sha256)}, subject=${String(row.subject)}, pin=${String(row.gbrain_pin)}, stop_reason=${String(row.stop_reason)}); use a fresh --raw-output dir`,
      );
    }
    const rescored = scoreStage0bRawTrialEntry({
      trial: row,
      fixture: opts.fixture,
      subjectCanonical: opts.subjectCanonical,
      repeats: opts.repeats,
      expectedGbrainPin: opts.gbrainPinSpec,
      expectedGbrainVersion: opts.gbrainVersionStr,
    });
    done.set(row.key, { ...row, stop_reason: rescored.stop_reason, trace: rescored });
  }
  return done;
}

export function appendStage0bCheckpoint(
  checkpointPath: string,
  done: Map<string, Stage0bRawTrialEntry>,
  entry: Stage0bRawTrialEntry,
): void {
  if (done.has(entry.key)) {
    throw new Error(`refusing to append duplicate Stage-0b checkpoint trial "${entry.key}" to ${checkpointPath}`);
  }
  assertPathNotSymlink(checkpointPath);
  const dir = dirname(checkpointPath);
  mkdirSync(dir, { recursive: true });
  if (existsSync(checkpointPath)) {
    let checkFd: number;
    try {
      checkFd = openSync(checkpointPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP' || code === 'EMLINK') {
        throw new Error(`refusing to follow symlinked Stage-0b checkpoint path: ${checkpointPath}`);
      }
      throw err;
    }
    try {
      const st = fstatSync(checkFd);
      if (st.size > 0) {
        const lastByte = Buffer.alloc(1);
        readSync(checkFd, lastByte, 0, 1, st.size - 1);
        if (lastByte[0] !== 0x0a) {
          throw new Error(`refusing to append to Stage-0b checkpoint ${checkpointPath}: existing file does not end with a newline`);
        }
      }
    } finally {
      closeSync(checkFd);
    }
  }
  let fd: number;
  try {
    fd = openSync(
      checkpointPath,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW_FLAG,
      STAGE0B_PRIVATE_FILE_MODE,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error(`refusing to follow symlinked Stage-0b checkpoint path: ${checkpointPath}`);
    }
    throw err;
  }
  try {
    fchmodSync(fd, STAGE0B_PRIVATE_FILE_MODE);
    writeFileSync(fd, JSON.stringify(entry) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDir(dir);
  done.set(entry.key, entry);
}

export interface Stage0bResumePlan {
  traces: HarnessLoadingTraceRecordV2[];
  rawTrials: Stage0bRawTrialEntry[];
  cachedUsd: number;
  providerAborted: boolean;
  haltedKey: string | null;
  missingTrials: Array<{ probe: FixtureProbe; repeat: number; key: string }>;
  needsLiveDispatch: boolean;
}

/**
 * Inspect validated checkpoint entries in deterministic probe x repeat order,
 * rescoring every cached trial directly from its saved tool_events and deciding
 * whether any live trial still needs dispatch or whether zero-call finalization
 * can complete immediately.
 */
export function planStage0bResume(opts: {
  fixture: Pick<LoadedFixture, 'manifest'>;
  checkpointDone: ReadonlyMap<string, Stage0bRawTrialEntry>;
  subjectCanonical: string;
  repeats: number;
}): Stage0bResumePlan {
  const traces: HarnessLoadingTraceRecordV2[] = [];
  const rawTrials: Stage0bRawTrialEntry[] = [];
  const missingTrials: Array<{ probe: FixtureProbe; repeat: number; key: string }> = [];
  let cachedUsd = 0;
  let providerAborted = false;
  let haltedKey: string | null = null;

  for (const probe of opts.fixture.manifest.probes) {
    if (providerAborted) break;
    for (let repeat = 1; repeat <= opts.repeats; repeat++) {
      const key = `${probe.probe_id}#r${repeat}`;
      const cached = opts.checkpointDone.get(key);
      if (cached) {
        const rescored = scoreStage0bRawTrialEntry({
          trial: cached,
          fixture: opts.fixture,
          subjectCanonical: opts.subjectCanonical,
          repeats: opts.repeats,
        });
        cachedUsd += cached.usd;
        traces.push(rescored);
        rawTrials.push({ ...cached, stop_reason: rescored.stop_reason, trace: rescored });
        if (rescored.stop_reason === 'error' || rescored.stop_reason === 'harness_error') {
          providerAborted = true;
          haltedKey = key;
          break;
        }
      } else {
        missingTrials.push({ probe, repeat, key });
      }
    }
  }

  return {
    traces,
    rawTrials,
    cachedUsd,
    providerAborted,
    haltedKey,
    missingTrials,
    needsLiveDispatch: !providerAborted && missingTrials.length > 0,
  };
}

export interface Stage0bSessionRecord {
  ledger_path: string;
  budget_run_id: string;
  opened_by_this_directory: boolean;
  prior_participant_usd: number;
  participant_ids?: string[];
  started_at?: string;
  measured_source_tree?: ReturnType<typeof sourceTreeIdentity>;
}

export function assertStage0bCheckpointLedgerBinding(opts: {
  checkpointSize: number;
  sessionFilePath: string;
  effectiveLedgerPath: string;
  explicitRunId: string | null;
  allowClosedRun?: boolean;
  statusLookup?: typeof ledgerStatus;
}): Stage0bSessionRecord | null {
  const lookup = opts.statusLookup ?? ledgerStatus;
  assertPathNotSymlink(opts.sessionFilePath);
  let existing: Stage0bSessionRecord | null = null;
  if (existsSync(opts.sessionFilePath)) {
    const parsed = JSON.parse(readFileNoFollow(opts.sessionFilePath)) as Partial<Stage0bSessionRecord>;
    if (
      typeof parsed.ledger_path !== 'string'
      || typeof parsed.budget_run_id !== 'string'
      || typeof parsed.opened_by_this_directory !== 'boolean'
    ) {
      throw new Error(`corrupt Stage-0b session metadata at ${opts.sessionFilePath}; use a fresh --raw-output dir`);
    }
    if (parsed.participant_ids !== undefined) {
      if (!Array.isArray(parsed.participant_ids) || !parsed.participant_ids.every(id => typeof id === 'string' && id.length > 0)) {
        throw new Error(`corrupt Stage-0b session participant_ids at ${opts.sessionFilePath}; use a fresh --raw-output dir`);
      }
    }
    existing = {
      ledger_path: parsed.ledger_path,
      budget_run_id: parsed.budget_run_id,
      opened_by_this_directory: parsed.opened_by_this_directory,
      prior_participant_usd: typeof parsed.prior_participant_usd === 'number' && Number.isFinite(parsed.prior_participant_usd)
        ? parsed.prior_participant_usd
        : 0,
      participant_ids: parsed.participant_ids ? [...parsed.participant_ids] : [],
      ...(typeof parsed.started_at === 'string' && parsed.started_at.length > 0 ? { started_at: parsed.started_at } : {}),
      ...(parsed.measured_source_tree && typeof parsed.measured_source_tree === 'object' ? { measured_source_tree: parsed.measured_source_tree } : {}),
    };
  }
  if (existing && canonicalizePath(existing.ledger_path) !== canonicalizePath(opts.effectiveLedgerPath)) {
    throw new Error(`Stage-0b session in ${opts.sessionFilePath} is bound to ledger ${existing.ledger_path}, not ${opts.effectiveLedgerPath}; use a fresh --raw-output dir`);
  }
  if (existing && opts.explicitRunId && opts.explicitRunId !== existing.budget_run_id) {
    throw new Error(`Stage-0b session in ${opts.sessionFilePath} is bound to budget_run_id ${existing.budget_run_id}, not ${opts.explicitRunId}; use a fresh --raw-output dir`);
  }
  if (opts.checkpointSize > 0) {
    if (!existing) {
      throw new Error(`populated Stage-0b checkpoint (${opts.checkpointSize} trials) has no session binding at ${opts.sessionFilePath}; refusing to open a fresh budget cap, use a fresh --raw-output dir`);
    }
    const st = lookup({ ledgerPath: opts.effectiveLedgerPath, runId: existing.budget_run_id });
    if (!st.run || (!opts.allowClosedRun && st.run.finished_at !== null)) {
      throw new Error(`populated Stage-0b checkpoint (${opts.checkpointSize} trials) is bound to closed or missing budget_run_id ${existing.budget_run_id} in ${opts.effectiveLedgerPath}; refusing to open a second budget cap, use a fresh --raw-output dir`);
    }
  }
  return existing;
}

/**
 * Persist session ownership and every joined participant ID immediately on
 * openPaid so crashed shared-window attempts retain full ledger attribution
 * across resumes (including unsettled or charged reservations).
 */
function sourceTreesEqual(
  a: ReturnType<typeof sourceTreeIdentity>,
  b: ReturnType<typeof sourceTreeIdentity>,
): boolean {
  return a.sha256 === b.sha256 && a.git_head === b.git_head && a.dirty === b.dirty;
}

/**
 * Refuse resuming live model dispatch against an existing checkpoint if the
 * eval runner source tree changed since the session began.
 */
export function assertStage0bRunnerTreeMatchesSession(
  existingSession: Stage0bSessionRecord | null,
  currentSourceTree: ReturnType<typeof sourceTreeIdentity>,
  checkpointSize: number,
): void {
  if (checkpointSize <= 0 || !existingSession?.measured_source_tree) return;
  if (!sourceTreesEqual(existingSession.measured_source_tree, currentSourceTree)) {
    throw new Error(
      `Stage-0b checkpoint (${checkpointSize} trial(s)) was dispatched under runner tree ${existingSession.measured_source_tree.git_head ?? 'unknown'} (sha=${existingSession.measured_source_tree.sha256 ?? 'none'}, dirty=${String(existingSession.measured_source_tree.dirty)}), which differs from current tree ${currentSourceTree.git_head ?? 'unknown'} (sha=${currentSourceTree.sha256 ?? 'none'}, dirty=${String(currentSourceTree.dirty)}); refusing mixed-runner live dispatch`,
    );
  }
}

export interface Stage0bPriorBudgetSession {
  budget_run_id: string;
  opened_by_this_directory: boolean;
}

/**
 * Read budget-session.json before openPaid runs (rejecting symlinks via O_NOFOLLOW)
 * so an automatic rejoin without --budget-run preserves the original shared vs owned
 * flag even if openPaid overwrites budget-session.json on restart.
 */
export function readStage0bPriorBudgetSession(recordFile: string): Stage0bPriorBudgetSession | null {
  assertPathNotSymlink(recordFile);
  if (!existsSync(recordFile)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileNoFollow(recordFile));
  } catch (err) {
    throw new Error(`corrupt budget-session metadata at ${recordFile} (${err instanceof Error ? err.message : String(err)}); use a fresh --raw-output dir`);
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || typeof (parsed as Record<string, unknown>).budget_run_id !== 'string'
    || ((parsed as Record<string, unknown>).budget_run_id as string).length === 0
    || typeof (parsed as Record<string, unknown>).opened_by_this_directory !== 'boolean'
  ) {
    throw new Error(`corrupt budget-session metadata at ${recordFile} (missing budget_run_id or opened_by_this_directory); use a fresh --raw-output dir`);
  }
  return {
    budget_run_id: (parsed as Record<string, unknown>).budget_run_id as string,
    opened_by_this_directory: (parsed as Record<string, unknown>).opened_by_this_directory as boolean,
  };
}

export function recordStage0bSessionOpen(opts: {
  sessionFilePath: string;
  existingSession: Stage0bSessionRecord | null;
  priorBudgetSession?: Stage0bPriorBudgetSession | null;
  ledgerPath: string;
  budgetRunId: string;
  participant: string | null;
  explicitRunId?: string | null;
  startedAt?: string;
  measuredSourceTree?: ReturnType<typeof sourceTreeIdentity>;
}): Stage0bSessionRecord {
  const sameRun = opts.existingSession !== null && opts.existingSession.budget_run_id === opts.budgetRunId;
  let ownedByDir: boolean;
  if (sameRun) {
    ownedByDir = opts.existingSession!.opened_by_this_directory;
  } else if (opts.priorBudgetSession && opts.priorBudgetSession.budget_run_id === opts.budgetRunId) {
    ownedByDir = opts.priorBudgetSession.opened_by_this_directory;
  } else if (opts.explicitRunId !== undefined) {
    ownedByDir = opts.explicitRunId === null && opts.participant === null;
  } else {
    ownedByDir = opts.participant === null;
  }
  const priorParticipantUsd = sameRun ? opts.existingSession!.prior_participant_usd : 0;
  const participantIds = sameRun ? [...(opts.existingSession!.participant_ids ?? [])] : [];
  let addedParticipant = false;
  if (opts.participant !== null && !participantIds.includes(opts.participant)) {
    participantIds.push(opts.participant);
    addedParticipant = true;
  }
  const originalStartedAt = sameRun && opts.existingSession!.started_at
    ? opts.existingSession!.started_at
    : opts.startedAt;
  const originalSourceTree = sameRun && opts.existingSession!.measured_source_tree
    ? opts.existingSession!.measured_source_tree
    : opts.measuredSourceTree;
  const addedExecutionMeta = sameRun && (
    (!opts.existingSession!.started_at && originalStartedAt !== undefined)
    || (!opts.existingSession!.measured_source_tree && originalSourceTree !== undefined)
  );
  const sessionRecord: Stage0bSessionRecord = {
    ledger_path: resolve(opts.ledgerPath),
    budget_run_id: opts.budgetRunId,
    opened_by_this_directory: ownedByDir,
    prior_participant_usd: priorParticipantUsd,
    participant_ids: participantIds,
    ...(originalStartedAt ? { started_at: originalStartedAt } : {}),
    ...(originalSourceTree ? { measured_source_tree: originalSourceTree } : {}),
  };
  if (!sameRun || addedParticipant || addedExecutionMeta) {
    writeFileAtomic(opts.sessionFilePath, JSON.stringify(sessionRecord, null, 2) + '\n', STAGE0B_PRIVATE_FILE_MODE);
  }
  return sessionRecord;
}

/**
 * Sum committed USD (actual_usd ?? reserved_usd) in the SQLite ledger strictly
 * for the given run_id and participant IDs, covering reconciled entries,
 * charged reservations, and still-open reservations from crashed attempts while
 * excluding sibling workers sharing the same budget_run_id.
 */
export function computeParticipantCommittedUsd(
  ledgerPath: string,
  runId: string,
  participantIds: readonly string[],
): number {
  if (participantIds.length === 0) return 0;
  const idSet = new Set(participantIds);
  const snapshot = readLedger(ledgerPath);
  let sum = 0;
  for (const entry of snapshot.entries) {
    if (entry.run_id !== runId) continue;
    if (entry.participant === undefined || !idSet.has(entry.participant)) continue;
    sum += entry.actual_usd ?? entry.reserved_usd;
  }
  return Number(sum.toFixed(6));
}

export function reconcileStage0bLedgerSpend(opts: {
  ledgerPath: string;
  session: Stage0bSessionRecord;
  currentAttemptUsd?: number;
}): { reconciledRunUsd: number; sharedRunCommittedUsd: number | null; dirAccumulatedUsd: number } {
  const statusAfter = ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.session.budget_run_id });
  const sharedRunCommittedUsd = statusAfter.run ? statusAfter.run.committed_usd : null;
  const participantCommitted = computeParticipantCommittedUsd(
    opts.ledgerPath,
    opts.session.budget_run_id,
    opts.session.participant_ids ?? [],
  );
  const fallbackAccumulated = opts.session.prior_participant_usd + (opts.currentAttemptUsd ?? 0);
  const dirAccumulatedUsd = Number(Math.max(participantCommitted, fallbackAccumulated).toFixed(6));
  // Only use run-wide committed_usd when this directory exclusively opened the run;
  // joined shared-window workers reconcile strictly against all persisted participant IDs.
  const reconciledRunUsd = opts.session.opened_by_this_directory
    ? (sharedRunCommittedUsd ?? dirAccumulatedUsd)
    : dirAccumulatedUsd;
  return { reconciledRunUsd, sharedRunCommittedUsd, dirAccumulatedUsd };
}

function isExemptModelAuthoredTracePath(path: readonly (string | number)[]): boolean {
  if (path.length === 6 && path[0] === 'data' && path[1] === 'traces' && typeof path[2] === 'number'
    && path[3] === 'tool_calls' && typeof path[4] === 'number'
    && path[5] === 'query') {
    return true;
  }
  if (path.length === 5 && path[0] === 'data' && path[1] === 'traces' && typeof path[2] === 'number'
    && path[3] === 'submitted_sources' && typeof path[4] === 'number') {
    return true;
  }
  return false;
}

/**
 * Verify a public Stage-0b receipt contains no spend metadata keys, no non-null
 * cost field, and no dollar figures outside model-authored trace strings
 * (tool_calls[].query and submitted_sources[]).
 */
export function assertPublicReceiptNoSpendLeak(receipt: Record<string, unknown>): void {
  if (receipt.cost !== null) {
    throw new Error('public receipt cost field must be null');
  }
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (!isExemptModelAuthoredTracePath(path) && /\$\s?\d/.test(node)) {
        throw new Error(`public receipt must not contain dollar figures at ${path.join('.')}`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], [...path, i]);
      }
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_PUBLIC_SPEND_KEYS.has(k)) {
          throw new Error(`public receipt must not contain spend key "${k}" at ${[...path, k].join('.')}`);
        }
        walk(v, [...path, k]);
      }
    }
  };
  walk(receipt, []);
}

function writeStage0bPublicArtifacts(opts: {
  outputDir: string;
  fixture: LoadedFixture;
  subjectCanonical: string;
  repeats: number;
  plannedTrials: number;
  startedAt: string;
  finishedAt: string;
  usageTokens: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
  attestation: Attestation;
  baseline: ZeroModelBaselineV2Result;
  selftest: KeylessSelfTestV2Result;
  verdict: Stage0bVerdict;
  traces: HarnessLoadingTraceRecordV2[];
  rawReceiptSha256: string;
  product: ReturnType<typeof productIdentityFor>;
  pin: string;
  gbrainVersionStr?: string;
  measuredSourceTree?: ReturnType<typeof sourceTreeIdentity>;
  rescoreSourceTree?: ReturnType<typeof sourceTreeIdentity>;
  allowOverwritePopulated?: boolean;
}): { publicReceiptPath: string; summaryPath: string; publicReceiptSha256: string } {
  const { verdict, traces, plannedTrials, fixture, product, pin } = opts;
  assertStage0bOutputDirsSafe(opts.outputDir, null, Boolean(opts.allowOverwritePopulated));
  const incomplete = traces.filter(t => t.stop_reason !== 'submitted' || !t.submitted_answer_nonempty);
  const structuredErrors = incomplete.map(t => ({
    probe_id: `${t.probe_id}#r${t.repeat}`,
    origin: t.failure_origin
      ?? (t.stop_reason === 'error'
        ? ('dependency' as const)
        : (t.stop_reason === 'harness_error' ? ('harness' as const) : ('sut' as const))),
    message: t.stop_reason === 'submitted'
      ? 'trial called submit_answer with an empty final answer'
      : `trial stopped without submit_answer (stop_reason=${t.stop_reason})`,
  }));
  const hasProviderOrHarnessOutage = incomplete.some(t => t.stop_reason === 'error' || t.stop_reason === 'harness_error');
  const scoredCount = traces.length - incomplete.length;

  const publicReceiptRaw = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: HARNESS_LOADING_CATEGORY_STAGE0B,
    ...(hasProviderOrHarnessOutage
      ? { run_status: 'error' as const }
      : { run_status: 'completed' as const, verdict: verdict.verdict === 'GO' ? ('pass' as const) : ('fail' as const) }),
    n_total: plannedTrials,
    n_scored: scoredCount,
    completion_rate: plannedTrials ? scoredCount / plannedTrials : 0,
    errors: structuredErrors,
    publishable: false,
    uncounted_stage0b_smoke: true,
    gbrain_version: opts.gbrainVersionStr ?? product.version ?? gbrainVersion(),
    gbrain_pin: pin,
    preregistration_attestation: opts.attestation,
    resolved_config: {
      mode: 'stage0b-smoke',
      uncounted_stage0b_smoke: true,
      fixture_id: fixture.manifest.fixture_id,
      trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2,
      harness: HARNESS_LOADING_HARNESS_ID,
      subject: opts.subjectCanonical,
      effort: STAGE0_EFFORT,
      max_turns: STAGE0_MAX_TURNS,
      repeats: opts.repeats,
      tools: [...HARNESS_LOADING_TOOLS],
      judge: 'none (deterministic tool-payload trace scorer v2)',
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
      errors: incomplete.length,
      misses: null,
      source: 'derived' as const,
    },
    latency_ms: null,
    data: {
      zero_model_baseline: opts.baseline,
      keyless_selftest: opts.selftest,
      stage0b_verdict: verdict,
      traces,
      ...(opts.rescoreSourceTree ? { rescore_source_tree: opts.rescoreSourceTree } : {}),
    },
    execution: {
      source_tree: opts.measuredSourceTree ?? sourceTreeIdentity(),
      product,
    },
    public_redaction_note: 'Raw tool payloads, spend totals, cap fields, and local ledger paths from the private raw receipt are omitted for public repository hygiene; the unredacted receipt is archived privately with matching raw_receipt_sha256.',
  };

  const publicReceiptScrubbed = scrubMachinePaths(publicReceiptRaw) as Record<string, unknown>;
  const violations = validateStoredReceipt(publicReceiptScrubbed);
  if (violations.length > 0) {
    throw new Error(`stage0b public receipt schema violations: ${violations.join('; ')}`);
  }
  const publicReceiptJson = JSON.stringify(publicReceiptScrubbed, null, 2) + '\n';
  if (MACHINE_LOCAL_PATH.test(publicReceiptJson)) {
    throw new Error('scrubbed public receipt still contains a machine-local path');
  }
  assertPublicReceiptNoSpendLeak(publicReceiptScrubbed);

  const publicReceiptPath = join(opts.outputDir, 'receipt-public.json');
  const publicReceiptSha256 = sha256HexV2(publicReceiptJson);

  const summaryMd = renderStage0bSummary({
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
  writeFileAtomic(summaryPath, summaryMd);
  writeFileAtomic(publicReceiptPath, publicReceiptJson);

  return { publicReceiptPath, summaryPath, publicReceiptSha256 };
}

function assertStage0bRequiredProbes(fixture: Pick<LoadedFixture, 'manifest'>): void {
  const probeIds = fixture.manifest.probes.map(p => p.probe_id);
  const hasAllRequired = probeIds.length === STAGE0B_REQUIRED_PROBE_IDS.length
    && STAGE0B_REQUIRED_PROBE_IDS.every(req => probeIds.includes(req));
  if (!hasAllRequired) {
    throw new Error(
      `Stage-0b fixture must define exactly the preregistered probes (${STAGE0B_REQUIRED_PROBE_IDS.join(', ')}); got [${probeIds.join(', ')}]`,
    );
  }
}

/**
 * Refuse emitting a zero-spend stopped_before_paid receipt when --raw-output
 * already holds prior paid-run state (checkpoint, in-flight marker, session, or raw receipt).
 */
export function assertStage0bBaselineFailureSafe(rawOutputDir: string): void {
  const checkpointPath = join(rawOutputDir, 'trials-checkpoint.jsonl');
  const inflightPath = join(rawOutputDir, STAGE0B_INFLIGHT_FILE);
  const sessionPath = join(rawOutputDir, 'stage0b-session.json');
  const rawReceiptPath = join(rawOutputDir, 'receipt-raw.json');
  const existingState: string[] = [];
  if (existsSync(checkpointPath) && readFileSync(checkpointPath, 'utf8').trim().length > 0) {
    existingState.push('trials-checkpoint.jsonl');
  }
  if (existsSync(inflightPath)) existingState.push(STAGE0B_INFLIGHT_FILE);
  if (existsSync(sessionPath)) existingState.push('stage0b-session.json');
  if (existsSync(rawReceiptPath)) existingState.push('receipt-raw.json');
  if (existingState.length > 0) {
    throw new Error(
      `Stage-0b keyless gate failed on --raw-output (${rawOutputDir}) which already contains prior paid-run state (${existingState.join(', ')}); refusing to write a zero-spend stopped_before_paid receipt over an existing attempt`,
    );
  }
}

interface Stage0bRawReceiptFile {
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
  stopped_before_paid?: boolean;
  ledger_run_id?: string | null;
  total_usd?: number;
  usage_tokens: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
  preregistration_attestation: Attestation;
  zero_model_baseline: ZeroModelBaselineV2Result;
  keyless_selftest: KeylessSelfTestV2Result;
  verdict?: { live_trials_planned?: number };
  trials: Stage0bRawTrialEntry[];
}

/**
 * Recover an interrupted finalization where receipt-raw.json was durably written
 * on disk before a crash prevented closeRun or receipt-public.json publication:
 * preserves receipt-raw.json verbatim, idempotently closes the bound owned
 * ledger run when complete, and publishes receipt-public.json + summary.md.
 */
export function recoverStage0bInterruptedFinalization(opts: {
  rawOutputDir: string;
  outputDir: string;
  fixture: LoadedFixture;
  subjectCanonical: string;
  gbrainPinSpec: string;
  gbrainVersionStr: string;
  repeats: number;
  effectiveLedgerPath: string;
  explicitRunId: string | null;
  entryId?: string;
  cwd?: string;
  currentSourceTree?: ReturnType<typeof sourceTreeIdentity>;
}): {
  verdict: Stage0bVerdict;
  publicReceiptPath: string;
  summaryPath: string;
  rawReceiptPath: string;
  totalUsd: number;
  stoppedBeforePaid: boolean;
} | null {
  const rawReceiptPath = join(opts.rawOutputDir, 'receipt-raw.json');
  const publicReceiptPath = join(opts.outputDir, 'receipt-public.json');
  if (!existsSync(rawReceiptPath) || existsSync(publicReceiptPath)) {
    return null;
  }
  const inflightPath = join(opts.rawOutputDir, STAGE0B_INFLIGHT_FILE);
  if (existsSync(inflightPath)) {
    throw new Error(`cannot recover unpublished Stage-0b raw receipt at ${rawReceiptPath} while unreconciled in-flight marker ${inflightPath} exists`);
  }
  assertStage0bRequiredProbes(opts.fixture);
  const rawText = readFileNoFollow(rawReceiptPath);
  const rawReceiptSha256 = sha256HexV2(rawText);
  const raw = JSON.parse(rawText) as Stage0bRawReceiptFile;
  if (!Array.isArray(raw.trials)) {
    throw new Error(`interrupted Stage-0b raw receipt at ${rawReceiptPath} is missing trials array`);
  }
  if (raw.fixture_protocol_sha256 !== opts.fixture.protocol_sha256) {
    throw new Error(`interrupted Stage-0b raw receipt protocol_sha256 mismatch at ${rawReceiptPath}`);
  }
  const expectedPlannedTrials = STAGE0B_REQUIRED_PROBE_IDS.length * STAGE0_DEFAULT_REPEATS;
  if (raw.repeats !== STAGE0_DEFAULT_REPEATS || raw.planned_trials !== expectedPlannedTrials) {
    throw new Error(`interrupted Stage-0b raw receipt at ${rawReceiptPath} has non-preregistered repeats/planned_trials`);
  }
  if (raw.subject !== opts.subjectCanonical) {
    throw new Error(`interrupted Stage-0b raw receipt subject ${String(raw.subject)} does not match ${opts.subjectCanonical}`);
  }
  if (!raw.gbrain_pin || !raw.product || !raw.gbrain_version) {
    throw new Error(`interrupted Stage-0b raw receipt at ${rawReceiptPath} is missing gbrain_pin, gbrain_version, or product`);
  }
  if (raw.gbrain_pin !== opts.gbrainPinSpec || raw.gbrain_version !== opts.gbrainVersionStr) {
    throw new Error(`interrupted Stage-0b raw receipt build identity does not match current attested build`);
  }
  assertAttestedManifestBindings({
    entryId: opts.entryId ?? STAGE0B_REGISTRY_ENTRY_ID,
    fixture: opts.fixture,
    gbrainPinSpec: raw.gbrain_pin,
    product: raw.product,
    cwd: opts.cwd ?? process.cwd(),
  });

  const seenKeys = new Set<string>();
  const rescoredTraces: HarnessLoadingTraceRecordV2[] = [];
  for (const trial of raw.trials) {
    const key = `${String(trial.probe_id)}#r${String(trial.repeat)}`;
    if (seenKeys.has(key)) {
      throw new Error(`interrupted Stage-0b raw receipt contains duplicate trial identity: ${key}`);
    }
    const rescored = scoreStage0bRawTrialEntry({
      trial,
      fixture: opts.fixture,
      subjectCanonical: opts.subjectCanonical,
      repeats: opts.repeats,
      expectedGbrainPin: raw.gbrain_pin,
      expectedGbrainVersion: raw.gbrain_version,
    });
    seenKeys.add(key);
    rescoredTraces.push(rescored);
  }

  const sessionFilePath = join(opts.rawOutputDir, 'stage0b-session.json');
  if (raw.ledger_run_id) {
    const existingSession = assertStage0bCheckpointLedgerBinding({
      checkpointSize: Math.max(1, raw.trials.length),
      sessionFilePath,
      effectiveLedgerPath: opts.effectiveLedgerPath,
      explicitRunId: opts.explicitRunId,
      allowClosedRun: true,
    });
    if (!existingSession || existingSession.budget_run_id !== raw.ledger_run_id) {
      throw new Error(`interrupted Stage-0b raw receipt ledger_run_id ${raw.ledger_run_id} does not match session binding at ${sessionFilePath}`);
    }
    const hasOutage = rescoredTraces.some(t => t.stop_reason === 'error' || t.stop_reason === 'harness_error');
    if (existingSession.opened_by_this_directory && !raw.stopped_before_paid && rescoredTraces.length === expectedPlannedTrials && !hasOutage) {
      closeRun(existingSession.ledger_path, existingSession.budget_run_id);
    }
  }

  const verdict = evaluateStage0bVerdict(raw.zero_model_baseline, raw.keyless_selftest, rescoredTraces, expectedPlannedTrials);
  const measuredSourceTree = raw.measured_source_tree ?? {
    sha256: null,
    files: 0,
    git_head: raw.preregistration_attestation.preregistration_commit,
    dirty: false,
  };
  const recoverySourceTree = opts.currentSourceTree ?? sourceTreeIdentity();
  const rescoreSourceTree = sourceTreesEqual(measuredSourceTree, recoverySourceTree)
    ? undefined
    : recoverySourceTree;
  const written = writeStage0bPublicArtifacts({
    outputDir: opts.outputDir,
    fixture: opts.fixture,
    subjectCanonical: opts.subjectCanonical,
    repeats: STAGE0_DEFAULT_REPEATS,
    plannedTrials: expectedPlannedTrials,
    startedAt: raw.started_at,
    finishedAt: raw.finished_at,
    usageTokens: raw.usage_tokens,
    attestation: raw.preregistration_attestation,
    baseline: raw.zero_model_baseline,
    selftest: raw.keyless_selftest,
    verdict,
    traces: rescoredTraces,
    rawReceiptSha256,
    product: raw.product,
    pin: raw.gbrain_pin,
    gbrainVersionStr: raw.gbrain_version,
    measuredSourceTree,
    ...(rescoreSourceTree ? { rescoreSourceTree } : {}),
    allowOverwritePopulated: false,
  });

  return {
    verdict,
    publicReceiptPath: written.publicReceiptPath,
    summaryPath: written.summaryPath,
    rawReceiptPath,
    totalUsd: typeof raw.total_usd === 'number' && Number.isFinite(raw.total_usd) ? raw.total_usd : 0,
    stoppedBeforePaid: Boolean(raw.stopped_before_paid),
  };
}

export async function runStage0bSmokeMode(opts: {
  argv: string[];
  outputDir: string;
  rawOutputDir: string;
  model: string;
  repeats: number;
  fixtureDir?: string;
  preregPath?: string;
  entryId?: string;
  gbrain?: GbrainUnderTest;
  log?: (s: string) => void;
}): Promise<{
  verdict: Stage0bVerdict;
  publicReceiptPath: string;
  summaryPath: string;
  rawReceiptPath: string;
  totalUsd: number;
  stoppedBeforePaid: boolean;
}> {
  const log = opts.log ?? ((s: string) => console.log(s));
  const subject = assertAllowedStage0Subject(opts.model);
  if (!Number.isInteger(opts.repeats) || opts.repeats !== STAGE0_DEFAULT_REPEATS) {
    throw new Error(`Stage-0b preregistration fixes repeats=${STAGE0_DEFAULT_REPEATS} (got ${opts.repeats}); non-preregistered repeat counts are refused in stage0b-smoke mode`);
  }

  const allowOverwritePopulated = opts.argv.includes('--allow-overwrite-populated');
  const budgetOpts = budgetOptionsFrom(opts.argv);
  if (budgetOpts.budgetUsd !== null) {
    if (!Number.isFinite(budgetOpts.budgetUsd) || budgetOpts.budgetUsd <= 0 || budgetOpts.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD) {
      throw new Error(`Stage-0b effective budget must be > 0 and <= ${STAGE0_HARD_BUDGET_CAP_USD}; got ${budgetOpts.budgetUsd}`);
    }
  }

  const fixture = loadFixture(opts.fixtureDir ?? STAGE0B_FIXTURE_DIR);
  if (fixture.manifest.schema_version !== 'harness-loading-fixture/v2') {
    throw new Error(`stage0b-smoke requires a harness-loading-fixture/v2 fixture; got ${fixture.manifest.schema_version}`);
  }
  assertStage0bRequiredProbes(fixture);
  assertStage0bOutputDirsSafe(opts.outputDir, opts.rawOutputDir, allowOverwritePopulated, process.cwd(), {
    allowRecoverUnpublishedRaw: true,
  });

  const preregPath = opts.preregPath ?? STAGE0B_PREREGISTRATION_PATH;
  const entryId = opts.entryId ?? STAGE0B_REGISTRY_ENTRY_ID;
  const attestation = attestPreregistration(preregPath, process.cwd(), new Date(), {
    observedJudges: [],
    entryId,
    stageUsesNoJudge: true,
    judgeCheckReason: 'Deterministic code trace scorer (harness-loading-trace/v2); no LLM judge.',
  });
  log(`Attested Stage-0b preregistration ${preregPath} at commit ${attestation.preregistration_commit.slice(0, 12)}`);

  const startedAt = new Date().toISOString();
  const gut = opts.gbrain ?? resolveGbrainUnderTest(gbrainSpecFrom(opts.argv));
  const pin = gbrainPin();
  const product = productIdentityFor(gut);
  const gbrainVersionStr = product.version ?? gbrainVersion();
  const currentSourceTree = sourceTreeIdentity();
  let effectiveStartedAt = startedAt;
  let effectiveMeasuredSourceTree = currentSourceTree;
  let finalizedBySourceTree: ReturnType<typeof sourceTreeIdentity> | undefined;

  // Note 8: verify fixture_protocol_sha256, gbrain_pin, and installed gbrain build against attested manifest before opening the ledger.
  assertAttestedManifestBindings({ entryId, fixture, gbrainPinSpec: pin, product });

  const rawReceiptPath = join(opts.rawOutputDir, 'receipt-raw.json');
  const lockPaths = [
    stage0bLockPathForDir(opts.outputDir),
    stage0bLockPathForDir(opts.rawOutputDir),
  ].sort();
  const acquiredLocks: Stage0bLockHandle[] = [];

  try {
    mkdirSync(opts.outputDir, { recursive: true });
    mkdirSync(opts.rawOutputDir, { recursive: true });
    for (const lp of lockPaths) {
      acquiredLocks.push(acquireStage0bLock(lp, startedAt));
    }
    // Re-verify under both destination locks so concurrent launches cannot race receipt publication.
    assertStage0bOutputDirsSafe(opts.outputDir, opts.rawOutputDir, allowOverwritePopulated, process.cwd(), {
      allowRecoverUnpublishedRaw: true,
    });

    const effectiveLedgerPath = resolve(budgetOpts.ledgerPath ?? DEFAULT_LEDGER_PATH);
    if (!allowOverwritePopulated) {
      const recovered = recoverStage0bInterruptedFinalization({
        rawOutputDir: opts.rawOutputDir,
        outputDir: opts.outputDir,
        fixture,
        subjectCanonical: subject.canonical,
        gbrainPinSpec: pin,
        gbrainVersionStr,
        repeats: opts.repeats,
        effectiveLedgerPath,
        explicitRunId: budgetOpts.runId ?? null,
        entryId,
        currentSourceTree,
      });
      if (recovered) {
        log(`Recovered unpublished Stage-0b raw receipt at ${recovered.rawReceiptPath}, closed bound owned run idempotently, and published public artifacts with zero extra calls.`);
        return recovered;
      }
    }

    // Validate existing checkpoint journal and in-flight marker BEFORE running keyless gates so
    // corrupt journals or unreconciled crashes fail closed immediately rather than writing a fresh receipt.
    const checkpointPath = join(opts.rawOutputDir, 'trials-checkpoint.jsonl');
    const inflightPath = join(opts.rawOutputDir, STAGE0B_INFLIGHT_FILE);
    const preSessionPath = join(opts.rawOutputDir, 'stage0b-session.json');
    const preSession = assertStage0bCheckpointLedgerBinding({
      checkpointSize: 0,
      sessionFilePath: preSessionPath,
      effectiveLedgerPath,
      explicitRunId: budgetOpts.runId ?? null,
      allowClosedRun: true,
    });
    const checkpointDone = loadStage0bCheckpoint({
      checkpointPath,
      fixture,
      subjectCanonical: subject.canonical,
      gbrainPinSpec: pin,
      gbrainVersionStr,
      repeats: opts.repeats,
    });
    assertNoUnreconciledInflightTrial({
      inflightPath,
      checkpointDone,
      expectedBudgetRunId: preSession?.budget_run_id ?? null,
    });

    const workDir = mkdtempSync(join(tmpdir(), 'hl-stage0b-brain-'));
    const brain = new AgentBrain(gut.root, workDir);
    let baseline: ZeroModelBaselineV2Result;
    let selftest: KeylessSelfTestV2Result;
    const traces: HarnessLoadingTraceRecordV2[] = [];
    const rawTrials: Stage0bRawTrialEntry[] = [];
    let totalUsd = 0;
    let ledgerRunId: string | null = null;
    let ledgerSummary: RunSummary | null = null;
    let reconciledRunUsd: number | null = null;
    let sharedRunCommittedUsd: number | null = null;
    let stoppedBeforePaid = false;
    let paid: PaidSession | null = null;
    let pendingOwnedClose: { ledgerPath: string; runId: string } | null = null;

    try {
      await brain.create({}, fixture.pages);
      await brain.start();

      baseline = await runZeroModelBaselineV2(brain, fixture);
      if (!baseline.passed) {
        assertStage0bBaselineFailureSafe(opts.rawOutputDir);
        stoppedBeforePaid = true;
        log(`STOP: Stage-0b keyless baseline/anti-shortcut failed (${baseline.miss_cause}): ${baseline.failure_reasons.join('; ')}. Running zero paid calls.`);
        selftest = {
          passed: false,
          cases: [],
          distinguishes_registry_vs_wander: false,
          distinguishes_inline_snippet_vs_wander: false,
          distinguishes_provenance_depths: false,
          detects_ungrounded_source_citation: false,
          retrieval_miss_gate_passed: false,
          short_source_leak_gate_passed: false,
        };
      } else {
        selftest = await runKeylessSelfTestV2(brain, fixture, gut);
        if (!selftest.passed) {
          assertStage0bBaselineFailureSafe(opts.rawOutputDir);
          stoppedBeforePaid = true;
          log('STOP: Stage-0b keyless v2 trace-scorer self-test or planted-bug abort gate failed. Running zero paid calls.');
        } else {
          const resumePlan = planStage0bResume({
            fixture,
            checkpointDone,
            subjectCanonical: subject.canonical,
            repeats: opts.repeats,
          });

          const sessionFilePath = join(opts.rawOutputDir, 'stage0b-session.json');
          const existingSession = assertStage0bCheckpointLedgerBinding({
            checkpointSize: checkpointDone.size,
            sessionFilePath,
            effectiveLedgerPath,
            explicitRunId: budgetOpts.runId ?? null,
            allowClosedRun: !resumePlan.needsLiveDispatch,
          });

          if (!resumePlan.needsLiveDispatch) {
            // Zero-call finalizer: every planned trial (or an earlier halting error trial)
            // is already checkpointed, so finalize artifacts without opening a paid session.
            traces.push(...resumePlan.traces);
            rawTrials.push(...resumePlan.rawTrials);
            totalUsd = resumePlan.cachedUsd;
            if (existingSession) {
              if (existingSession.started_at) {
                effectiveStartedAt = existingSession.started_at;
              }
              if (existingSession.measured_source_tree) {
                effectiveMeasuredSourceTree = existingSession.measured_source_tree;
                if (!sourceTreesEqual(existingSession.measured_source_tree, currentSourceTree)) {
                  finalizedBySourceTree = currentSourceTree;
                }
              }
              ledgerRunId = existingSession.budget_run_id;
              const reconciled = reconcileStage0bLedgerSpend({
                ledgerPath: existingSession.ledger_path,
                session: existingSession,
              });
              reconciledRunUsd = reconciled.reconciledRunUsd;
              sharedRunCommittedUsd = reconciled.sharedRunCommittedUsd;
              if (!resumePlan.providerAborted && existingSession.opened_by_this_directory) {
                pendingOwnedClose = { ledgerPath: existingSession.ledger_path, runId: existingSession.budget_run_id };
              }
            }
            if (resumePlan.providerAborted && resumePlan.haltedKey) {
              log(`STOP: cached trial ${resumePlan.haltedKey} already terminated with provider/harness error; finalizing checkpoint without new calls.`);
            } else {
              log(`Finalizing ${traces.length} checkpointed Stage-0b trial(s) with zero additional model calls.`);
            }
          } else {
            assertStage0bRunnerTreeMatchesSession(existingSession, currentSourceTree, checkpointDone.size);
            if (existingSession?.started_at) {
              effectiveStartedAt = existingSession.started_at;
            }
            const recordFile = join(opts.rawOutputDir, 'budget-session.json');
            const priorBudgetSession = readStage0bPriorBudgetSession(recordFile);
            paid = openPaid(opts.argv, HARNESS_LOADING_CATEGORY_STAGE0B, 2.0, recordFile, log);
            if (paid.run.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
              const observedCap = paid.run.budgetUsd;
              closePaid(paid, false);
              paid = null;
              throw new Error(`Stage-0b joined/opened ledger budget ($${observedCap.toFixed(2)}) exceeds hard Stage-0b cap ($${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`);
            }
            if (checkpointDone.size > 0 && existingSession && paid.runId !== existingSession.budget_run_id) {
              const openedId = paid.runId;
              closePaid(paid, false);
              paid = null;
              throw new Error(`populated Stage-0b checkpoint is bound to budget_run_id ${existingSession.budget_run_id}, but openPaid bound ${openedId}; refusing mixed-budget resume`);
            }
            const sessionRecord = recordStage0bSessionOpen({
              sessionFilePath,
              existingSession,
              priorBudgetSession,
              ledgerPath: paid.run.ledgerPath,
              budgetRunId: paid.runId,
              participant: paid.run.participant,
              explicitRunId: budgetOpts.runId ?? null,
              startedAt: effectiveStartedAt,
              measuredSourceTree: effectiveMeasuredSourceTree,
            });
            // Preserve true ownership and 0600 permissions in budget-session.json (openPaid rewrites it as 0644 with !options.runId).
            writeFileAtomic(
              recordFile,
              JSON.stringify({ budget_run_id: paid.runId, opened_by_this_directory: sessionRecord.opened_by_this_directory }, null, 2) + '\n',
              STAGE0B_PRIVATE_FILE_MODE,
            );
            ledgerRunId = paid.runId;
            const arm = new ToolsArm('gbrain', brain, '', 'Harbor Telemetry Lab', HARNESS_LOADING_TOOLS);
            const system = buildSystemPrompt(arm, fixture.manifest.today);

            let providerAborted = false;
            for (const probe of fixture.manifest.probes) {
              if (providerAborted) break;
              for (let repeat = 1; repeat <= opts.repeats; repeat++) {
                const trialKey = `${probe.probe_id}#r${repeat}`;
                const cached = checkpointDone.get(trialKey);
                if (cached) {
                  const rescored = scoreStage0bRawTrialEntry({
                    trial: cached,
                    fixture,
                    subjectCanonical: subject.canonical,
                    repeats: opts.repeats,
                    expectedGbrainPin: pin,
                    expectedGbrainVersion: gbrainVersionStr,
                  });
                  totalUsd += cached.usd;
                  traces.push(rescored);
                  rawTrials.push({ ...cached, stop_reason: rescored.stop_reason, trace: rescored });
                  if (rescored.stop_reason === 'error' || rescored.stop_reason === 'harness_error') {
                    log(`STOP: cached trial ${trialKey} already terminated with ${rescored.stop_reason}; preserving failed attempt per Stage-0b preregistration (use a fresh --raw-output dir for a separately authorized rerun).`);
                    providerAborted = true;
                    break;
                  }
                  log(`Resuming cached trial ${trialKey} from checkpoint (zero extra calls, rescored from tool_events)`);
                  continue;
                }
                const events: ToolCallEvent[] = [];
                const dispatchId = randomUUID();
                log(`Running ${subject.canonical} | ${probe.probe_id} | repeat ${repeat}/${opts.repeats}...`);
                writeStage0bInflightMarker(inflightPath, {
                  key: trialKey,
                  dispatch_id: dispatchId,
                  probe_id: probe.probe_id,
                  repeat,
                  subject: subject.canonical,
                  fixture_protocol_sha256: fixture.protocol_sha256,
                  budget_run_id: paid.runId,
                  participant: paid.run.participant,
                  started_at: new Date().toISOString(),
                });
                const run = await runAgent(buildStage0bRunAgentConfig({
                  model: subject.bare,
                  system,
                  user: probe.question,
                  arm,
                  onToolEvent: ev => events.push(ev),
                }));
                totalUsd += run.usd;
                const rawToolEvents = serializeRawToolEvents(events, run);
                const submitTurn = extractSubmitTurn(events, run);
                const rec = scoreToolTraceV2(run, rawToolEvents, fixture, {
                  case_id: fixture.manifest.case_id,
                  probe_id: probe.probe_id,
                  repeat,
                  harness: HARNESS_LOADING_HARNESS_ID,
                  model: subject.canonical,
                }, { submitTurn });
                traces.push(rec);
                const trialEntry: Stage0bRawTrialEntry = {
                  key: trialKey,
                  dispatch_id: dispatchId,
                  budget_run_id: paid.runId,
                  trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2,
                  fixture_protocol_sha256: fixture.protocol_sha256,
                  subject: subject.canonical,
                  gbrain_pin: pin,
                  gbrain_version: gbrainVersionStr,
                  probe_id: probe.probe_id,
                  repeat,
                  usd: run.usd,
                  stop_reason: run.stop,
                  turns: run.turns,
                  submit_turn: submitTurn,
                  ms: run.ms,
                  usage: {
                    input: run.usage.input,
                    output: run.usage.output,
                    cache_read: run.usage.cache_read,
                    cache_write: run.usage.cache_write,
                  },
                  final: run.final,
                  text: run.text ?? null,
                  error: run.error ?? null,
                  provider_error: run.provider_error ?? null,
                  tool_events: rawToolEvents,
                  trace: rec,
                };
                rawTrials.push(trialEntry);
                appendStage0bCheckpoint(checkpointPath, checkpointDone, trialEntry);
                clearStage0bInflightMarker(inflightPath);
                log(`  -> strategy=${rec.registry_strategy} hop=${rec.registry_read_hop ?? 'none'} depth=${rec.provenance_depth} ptr=${rec.followed_registry_pointer} ungrounded=${rec.ungrounded_source_citation}`);
                if (run.stop === 'error' || run.stop === 'harness_error') {
                  log(`STOP: provider/transport error on ${trialKey} (${run.error ?? 'unknown'}); halting remaining trials.`);
                  providerAborted = true;
                  break;
                }
              }
            }
            const runComplete = !providerAborted;
            // Stop the lag monitor and uninstall the HTTP guard while leaving an owned ledger run open
            // until receipt-raw.json is durably written on disk.
            ledgerSummary = closePaid(paid, false);
            const reconciled = reconcileStage0bLedgerSpend({
              ledgerPath: sessionRecord.ledger_path,
              session: sessionRecord,
              currentAttemptUsd: ledgerSummary.actual_usd,
            });
            writeFileAtomic(
              sessionFilePath,
              JSON.stringify({ ...sessionRecord, prior_participant_usd: reconciled.dirAccumulatedUsd } satisfies Stage0bSessionRecord, null, 2) + '\n',
              STAGE0B_PRIVATE_FILE_MODE,
            );
            reconciledRunUsd = reconciled.reconciledRunUsd;
            sharedRunCommittedUsd = reconciled.sharedRunCommittedUsd;
            if (runComplete && sessionRecord.opened_by_this_directory) {
              pendingOwnedClose = { ledgerPath: sessionRecord.ledger_path, runId: sessionRecord.budget_run_id };
            }
            paid = null;
          }
        }
      }
    } catch (err) {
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
    const verdict = evaluateStage0bVerdict(baseline, selftest, traces, plannedTrials);
    const usageTokens = traces.reduce(
      (acc, t) => ({
        input_tokens: acc.input_tokens + t.usage.input_tokens,
        output_tokens: acc.output_tokens + t.usage.output_tokens,
        cache_read_tokens: acc.cache_read_tokens + t.usage.cache_read_tokens,
        cache_write_tokens: acc.cache_write_tokens + t.usage.cache_write_tokens,
      }),
      { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
    );

    const reconciledTotalUsd = Math.max(reconciledRunUsd ?? 0, totalUsd);
    const rawReceiptObj = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: HARNESS_LOADING_CATEGORY_STAGE0B,
      trace_schema: HARNESS_LOADING_TRACE_SCHEMA_V2,
      uncounted_stage0b_smoke: true,
      publishable: false,
      subject: subject.canonical,
      repeats: opts.repeats,
      planned_trials: plannedTrials,
      gbrain_version: gbrainVersionStr,
      gbrain_pin: pin,
      product,
      measured_source_tree: effectiveMeasuredSourceTree,
      ...(finalizedBySourceTree ? { finalized_by_source_tree: finalizedBySourceTree } : {}),
      fixture_protocol_sha256: fixture.protocol_sha256,
      started_at: effectiveStartedAt,
      finished_at: finishedAt,
      stopped_before_paid: stoppedBeforePaid,
      ledger_run_id: ledgerRunId,
      observed_model_usd: Number(totalUsd.toFixed(6)),
      ledger_committed_usd: reconciledRunUsd !== null ? Number(reconciledRunUsd.toFixed(6)) : null,
      shared_run_committed_usd: sharedRunCommittedUsd !== null ? Number(sharedRunCommittedUsd.toFixed(6)) : null,
      total_usd: Number(reconciledTotalUsd.toFixed(6)),
      ledger_summary: ledgerSummary,
      usage_tokens: usageTokens,
      preregistration_attestation: attestation,
      zero_model_baseline: baseline,
      keyless_selftest: selftest,
      verdict,
      trials: rawTrials,
    };
    const rawReceiptJson = JSON.stringify(rawReceiptObj, null, 2) + '\n';
    writeFileAtomic(rawReceiptPath, rawReceiptJson, STAGE0B_PRIVATE_FILE_MODE);
    const rawReceiptSha256 = sha256HexV2(rawReceiptJson);

    // Close an owned ledger run only after receipt-raw.json is durably persisted.
    if (pendingOwnedClose) {
      closeRun(pendingOwnedClose.ledgerPath, pendingOwnedClose.runId);
    }

    const { publicReceiptPath, summaryPath } = writeStage0bPublicArtifacts({
      outputDir: opts.outputDir,
      fixture,
      subjectCanonical: subject.canonical,
      repeats: opts.repeats,
      plannedTrials,
      startedAt: effectiveStartedAt,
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
      gbrainVersionStr,
      measuredSourceTree: effectiveMeasuredSourceTree,
      ...(finalizedBySourceTree ? { rescoreSourceTree: finalizedBySourceTree } : {}),
      allowOverwritePopulated,
    });

    return { verdict, publicReceiptPath, summaryPath, rawReceiptPath, totalUsd: reconciledTotalUsd, stoppedBeforePaid };
  } finally {
    for (const handle of acquiredLocks) {
      releaseStage0bLock(handle);
    }
  }
}

/**
 * Note 7 raw-payload rescore: recomputes every v2 trace record directly from
 * the private raw receipt's saved tool_events (args + return payloads) and
 * submitted final answer, enforcing the preregistered 6-trial denominator,
 * attested subject, and public-directory lock before checking or publishing.
 */
export function rescoreRawStage0b(opts: {
  rawInputPath: string;
  outputDir: string;
  fixtureDir?: string;
  entryId?: string;
  cwd?: string;
  allowOverwritePopulated?: boolean;
}): { verdict: Stage0bVerdict; publicReceiptPath: string; summaryPath: string; publicReceiptSha256: string; traces: HarnessLoadingTraceRecordV2[] } {
  const canonicalRawInput = canonicalizePath(opts.rawInputPath);
  const canonicalOutputDir = canonicalizePath(opts.outputDir);
  if (isSameOrDescendantPath(canonicalOutputDir, canonicalRawInput)) {
    throw new Error(
      `Stage-0b --raw-input (${canonicalRawInput}) must not reside inside public --output (${canonicalOutputDir})`,
    );
  }
  const fixture = loadFixture(opts.fixtureDir ?? STAGE0B_FIXTURE_DIR);
  if (fixture.manifest.schema_version !== 'harness-loading-fixture/v2') {
    throw new Error(`rescoreRawStage0b requires a harness-loading-fixture/v2 fixture; got ${fixture.manifest.schema_version}`);
  }
  assertStage0bRequiredProbes(fixture);
  const entryId = opts.entryId ?? STAGE0B_REGISTRY_ENTRY_ID;
  const cwd = opts.cwd ?? process.cwd();
  const foundEntry = loadRegistryEntryById(entryId, cwd);
  if (!foundEntry) {
    throw new Error(`attested registry entry ${entryId} not found under docs/benchmarks/preregistrations.d/`);
  }
  const attestedSubjects = (foundEntry.entry.models ?? [])
    .filter(m => m.role === 'under-test')
    .map(m => m.model);
  if (attestedSubjects.length === 0) {
    throw new Error(`attested registry entry ${entryId} (${foundEntry.path}) lists no under-test subject model`);
  }

  const rawText = readFileSync(opts.rawInputPath, 'utf8');
  const rawReceiptSha256 = sha256HexV2(rawText);
  const raw = JSON.parse(rawText) as Stage0bRawReceiptFile;
  if (!Array.isArray(raw.trials)) {
    throw new Error('Stage-0b raw receipt is missing trials array');
  }
  if (!raw.fixture_protocol_sha256 || typeof raw.fixture_protocol_sha256 !== 'string') {
    throw new Error('Stage-0b raw receipt is missing fixture_protocol_sha256');
  }
  if (raw.fixture_protocol_sha256 !== fixture.protocol_sha256) {
    throw new Error(`fixture protocol_sha256 mismatch: raw receipt recorded ${raw.fixture_protocol_sha256}, current fixture is ${fixture.protocol_sha256}`);
  }
  if (!raw.gbrain_pin || !raw.product || !raw.gbrain_version) {
    throw new Error('Stage-0b raw receipt must record gbrain_pin, gbrain_version, and product');
  }
  assertAttestedManifestBindings({
    entryId,
    fixture,
    gbrainPinSpec: raw.gbrain_pin,
    product: raw.product,
    cwd,
  });
  if (foundEntry.entry.gbrain_version && raw.gbrain_version !== foundEntry.entry.gbrain_version) {
    throw new Error(`Stage-0b raw receipt gbrain_version ${raw.gbrain_version} does not match attested ${foundEntry.entry.gbrain_version}`);
  }

  const expectedRepeats = STAGE0_DEFAULT_REPEATS;
  const expectedPlannedTrials = STAGE0B_REQUIRED_PROBE_IDS.length * expectedRepeats;
  if (raw.repeats !== undefined && raw.repeats !== expectedRepeats) {
    throw new Error(`Stage-0b raw receipt has non-preregistered repeats=${String(raw.repeats)}; preregistration fixes repeats=${expectedRepeats}`);
  }
  if (raw.planned_trials !== undefined && raw.planned_trials !== expectedPlannedTrials) {
    throw new Error(`Stage-0b raw receipt has non-preregistered planned_trials=${String(raw.planned_trials)}; preregistration fixes planned_trials=${expectedPlannedTrials}`);
  }
  if (raw.verdict?.live_trials_planned !== undefined && raw.verdict.live_trials_planned !== expectedPlannedTrials) {
    throw new Error(`Stage-0b raw receipt verdict.live_trials_planned=${String(raw.verdict.live_trials_planned)} diverges from preregistered ${expectedPlannedTrials}`);
  }
  if (raw.trials.length > expectedPlannedTrials) {
    throw new Error(`Stage-0b raw receipt has ${raw.trials.length} trials, exceeding preregistered planned_trials (${expectedPlannedTrials})`);
  }

  if (!raw.subject || typeof raw.subject !== 'string') {
    throw new Error('Stage-0b raw receipt must record subject');
  }
  const subject = assertAllowedStage0Subject(raw.subject);
  if (!attestedSubjects.includes(subject.canonical)) {
    throw new Error(`Stage-0b raw receipt subject ${subject.canonical} is not in attested under-test models (${attestedSubjects.join(', ')}) from ${foundEntry.path}`);
  }

  const seenKeys = new Set<string>();
  const rescoredTraces: HarnessLoadingTraceRecordV2[] = [];

  for (const trial of raw.trials) {
    const key = `${String(trial.probe_id)}#r${String(trial.repeat)}`;
    if (seenKeys.has(key)) {
      throw new Error(`Stage-0b raw receipt contains duplicate trial identity: ${key}`);
    }
    const rescored = scoreStage0bRawTrialEntry({
      trial,
      fixture,
      subjectCanonical: subject.canonical,
      repeats: expectedRepeats,
      expectedGbrainPin: raw.gbrain_pin,
      expectedGbrainVersion: raw.gbrain_version,
    });
    seenKeys.add(key);
    rescoredTraces.push(rescored);
  }

  const rescoreSourceTree = sourceTreeIdentity();
  const measuredSourceTree = raw.measured_source_tree ?? {
    sha256: null,
    files: 0,
    git_head: raw.preregistration_attestation.preregistration_commit,
    dirty: false,
  };
  const verdict = evaluateStage0bVerdict(raw.zero_model_baseline, raw.keyless_selftest, rescoredTraces, expectedPlannedTrials);

  mkdirSync(opts.outputDir, { recursive: true });
  const pubLock = acquireStage0bLock(stage0bLockPathForDir(opts.outputDir), new Date().toISOString());
  try {
    const written = writeStage0bPublicArtifacts({
      outputDir: opts.outputDir,
      fixture,
      subjectCanonical: subject.canonical,
      repeats: expectedRepeats,
      plannedTrials: expectedPlannedTrials,
      startedAt: raw.started_at,
      finishedAt: raw.finished_at,
      usageTokens: raw.usage_tokens,
      attestation: raw.preregistration_attestation,
      baseline: raw.zero_model_baseline,
      selftest: raw.keyless_selftest,
      verdict,
      traces: rescoredTraces,
      rawReceiptSha256,
      product: raw.product,
      pin: raw.gbrain_pin,
      gbrainVersionStr: raw.gbrain_version,
      measuredSourceTree,
      rescoreSourceTree,
      allowOverwritePopulated: opts.allowOverwritePopulated ?? false,
    });

    return { verdict, ...written, traces: rescoredTraces };
  } finally {
    releaseStage0bLock(pubLock);
  }
}


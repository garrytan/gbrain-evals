/**
 * Fixture-safe per-call tool log sanitization and Decision-B aggregate metrics
 * for Investigation 2 (Multi-Agent Handoff Bus).
 *
 * Privacy invariant (GBRA-108):
 *   - Persists ONLY structural tool metadata, schema-declared top-level argument key names
 *     (all undeclared keys replaced with "<undeclared_key>"), opaque salted within-run equality
 *     keys derived solely from canonical (source, slug), scope classifications, error/conflict
 *     flags, and token counts.
 *   - Persists ZERO raw page bodies, ZERO query/question strings, ZERO fact/timeline text,
 *     ZERO prompt text, ZERO errorText, and ZERO raw slug/secret literals.
 */
import { createHash } from 'node:crypto';
import type {
  BusConflictCheckpoint,
  ClobberSeparationSummary,
  ColdReaderCouplingSummary,
  HandoffArm,
  HandoffToolCallSummary,
  SanitizedToolCallRecord,
  Stage0JobRecord,
  StageRoleBucket,
  ToolCallScopeKind,
  WriterSplitSummary,
} from './types.ts';

export interface SanitizeCallLogInput {
  tool: string;
  args: Record<string, unknown>;
  isError: boolean;
  revisionConflict: boolean;
  resultTokens: number;
}

export const UNDECLARED_ARG_KEY = '<undeclared_key>' as const;

/**
 * Strict allowlist of declared top-level parameter names per recognized gbrain MCP tool.
 * Any undeclared top-level key (including identifier-shaped private values) is replaced by
 * UNDECLARED_ARG_KEY so no raw text can ever survive into persisted argKeys.
 */
export const DECLARED_TOOL_ARG_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  get_page: new Set([
    'slug', 'fuzzy', 'include_content', 'content_only', 'body', 'lines', 'bytes',
    'around_chunk_id', 'context_lines', 'cursor', 'max_bytes', 'view', 'outline_from',
    'section', 'grep', 'context', 'include_deleted', 'include_timeline_entries',
    'include_facts', 'grammar_diagnostics', 'source_id', 'include_quarantined',
    'min_trust', 'known_as_of', 'as_of',
  ]),
  list_pages: new Set([
    'type', 'tag', 'limit', 'offset', 'updated_after', 'updated_after_slug', 'sort',
    'include_deleted', 'slug_prefix', 'where', 'source_id', 'source_ids',
  ]),
  find_pages: new Set(['pattern', 'type', 'types', 'limit', 'source_id']),
  wanted_pages: new Set(['source_id', 'limit', 'offset', 'count_only']),
  resolve_slugs: new Set(['slugs', 'source_id', 'source_ids', 'prefer_source_id', 'partial']),
  search: new Set([
    'query', 'limit', 'offset', 'match', 'cursor', 'mode', 'source_id', 'source_ids',
    'types', 'where', 'snippet_chars', 'return_unit', 'return_window', 'token_budget',
    'salience', 'recency', 'fields', 'include_meta', 'min_trust',
    'since', 'until', 'libraries', 'include_libraries', 'library_pins',
  ]),
  query: new Set([
    'query', 'image', 'image_mime', 'limit', 'offset', 'types', 'where', 'snippet_chars',
    'return_unit', 'return_window', 'token_budget', 'expand', 'detail', 'fields', 'mode',
    'lang', 'symbol_kind', 'near_symbol', 'walk_depth', 'salience', 'recency', 'since',
    'until', 'source_id', 'source_ids', 'cross_modal', 'embedding_column',
    'adaptive_return', 'autocut', 'relational', 'include_meta', 'min_trust', 'explain',
    'explain_target',
    'libraries', 'include_libraries', 'library_pins',
  ]),
  recall: new Set([
    'entity', 'question', 'query', 'budget_tokens', 'budget_policy', 'source_id',
    'source_ids', 'since', 'include_undated', 'session_id', 'include_expired',
    'supersessions', 'limit', 'grep', 'include_pending', 'return_unit', 'return_window',
    'include_meta', 'min_trust', 'max_chars',
    'libraries', 'include_libraries', 'library_pins',
  ]),
  memory_recall: new Set([
    'query', 'max_chars', 'query_keep', 'acting_user', 'source_id', 'source_ids',
  ]),
  context_pack: new Set([
    'entities', 'budget_tokens', 'since', 'session_id', 'include_private', 'min_trust',
    'include_quarantined', 'counterparty', 'intent', 'source_id', 'entity_refs',
    'prefer_source_id', 'profile', 'include_rules', 'at_risk',
    'project',
  ]),
  delta: new Set([
    'since', 'since_slug', 'cursor', 'entities', 'budget_tokens', 'session_id',
    'include_private', 'min_trust', 'beliefs',
  ]),
  entity: new Set([
    'name', 'names', 'include_meta', 'source_id', 'prefer_source_id', 'variants',
  ]),
  get_timeline: new Set([
    'slug', 'after', 'before', 'since', 'until', 'limit', 'min_trust', 'source_id',
    'source_ids',
  ]),
  entity_timeline: new Set(['slug', 'after', 'before', 'source_id', 'limit']),
  timeline: new Set([
    'slug', 'after', 'before', 'since', 'until', 'limit', 'min_trust', 'source_id',
    'source_ids',
  ]),
  put_page: new Set([
    'source_id', 'expected_revision', 'force', 'request_id', 'content_origin', 'slug',
    'content', 'allow_empty', 'allow_shrink', 'drop_timeline', 'wait_ms', 'reason',
    'source_kind', 'source_uri', 'ingested_via', 'refuse_lowering',
  ]),
  edit_page: new Set([
    'slug', 'expected_revision', 'edits', 'section', 'within', 'source_id',
    'request_id', 'reason', 'refuse_lowering',
  ]),
  append_page: new Set([
    'slug', 'text', 'request_id', 'expected_revision', 'expected_tail_sha256',
    'region', 'separator', 'source_id', 'wait_ms', 'refuse_lowering',
  ]),
  delete_page: new Set([
    'source_id', 'expected_revision', 'force', 'request_id', 'slug', 'purge',
    'approval_id',
  ]),
  restore_page: new Set([
    'source_id', 'expected_revision', 'force', 'request_id', 'slug', 'detach',
  ]),
  remember: new Set([
    'source_id', 'expected_revision', 'force', 'request_id', 'content_origin', 'fact',
    'items', 'provenance', 'ttl', 'valid_from', 'entity', 'infer_entity', 'kind',
    'share', 'visibility', 'replaces', 'claim_metric', 'claim_value', 'claim_unit',
    'claim_period', 'facet',
    'promote_from_library',
  ]),
  add_timeline_entry: new Set([
    'request_id', 'expected_revision', 'force', 'slug', 'date', 'summary', 'detail',
    'source',
  ]),
  forget: new Set([
    'source_id', 'expected_revision', 'force', 'request_id', 'id', 'ids', 'fact_id',
    'entity', 'reason',
    'semantic_review',
  ]),
};

const PAGE_WRITE_TOOLS = new Set([
  'put_page',
  'edit_page',
  'append_page',
  'delete_page',
  'restore_page',
]);

const FACT_EVENT_WRITE_TOOLS = new Set([
  'remember',
  'add_timeline_entry',
  'forget',
]);

const EXACT_PAGE_READ_TOOLS = new Set([
  'get_page',
  'entity_timeline',
  'timeline',
]);

const OPTIONAL_PAGE_TIMELINE_TOOLS = new Set([
  'get_timeline',
]);

const TIMELINE_READ_TOOLS = new Set([
  'get_timeline',
  'entity_timeline',
  'timeline',
]);

const GLOBAL_QUERY_TOOLS = new Set([
  'search',
  'query',
  'memory_recall',
]);

const LIST_META_TOOLS = new Set([
  'list_pages',
  'find_pages',
  'wanted_pages',
  'resolve_slugs',
]);

const READ_SCOPE_KINDS = new Set<ToolCallScopeKind>([
  'exact_page',
  'global_query',
  'list_or_meta',
]);

const VALID_SCOPE_KINDS = new Set<ToolCallScopeKind>([
  'exact_page',
  'global_query',
  'list_or_meta',
  'write_page',
  'write_fact_or_event',
  'unknown',
]);

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function normalizeTargetSource(rawSource?: string | null): string {
  if (typeof rawSource !== 'string') return 'default';
  const trimmed = rawSource.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : 'default';
}

export function normalizeTargetSlug(rawSlug?: string | null): string | null {
  if (typeof rawSlug !== 'string') return null;
  const trimmed = rawSlug.trim().replace(/^\/+|\/+$/g, '');
  if (trimmed.length === 0) return null;
  return trimmed.toLowerCase().normalize('NFC');
}

/**
 * Derive a deterministic, fixture-safe opaque within-run equality key strictly from
 * canonical (source, slug) salted with a run/task salt. Never includes raw query or body text.
 */
export function deriveTargetPageKey(sourceId: string, slug: string, salt: string): string {
  const normSource = normalizeTargetSource(sourceId);
  const normSlug = normalizeTargetSlug(slug);
  if (!normSlug) {
    throw new Error('deriveTargetPageKey requires a non-empty slug');
  }
  const digest = createHash('sha256')
    .update('handoff-bus-page-key/v1\0')
    .update(salt)
    .update('\0')
    .update(normSource)
    .update('\0')
    .update(normSlug)
    .digest('hex')
    .slice(0, 16);
  return 'pg_' + digest;
}

/**
 * Return sorted unique schema-declared top-level argument key names for the given tool.
 * Any undeclared key (or any key on an unknown tool) is collapsed to UNDECLARED_ARG_KEY.
 */
function safePlainArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const src = args as Record<string, unknown>;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(src)) {
    try {
      out[k] = src[k];
    } catch {
      // Preserve key presence without invoking or propagating a throwing getter.
      out[k] = null;
    }
  }
  return out;
}

export function sanitizeArgKeys(tool: string, args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const allowed = Object.hasOwn(DECLARED_TOOL_ARG_KEYS, tool) ? DECLARED_TOOL_ARG_KEYS[tool] : undefined;
  const rec = safePlainArgs(args);
  const keys = new Set<string>();
  for (const k of Object.keys(rec)) {
    if (rec[k] === undefined) continue;
    keys.add(allowed && allowed.has(k) ? k : UNDECLARED_ARG_KEY);
  }
  return [...keys].sort();
}

function extractSingleSource(args: Record<string, unknown>): { ok: boolean; source: string | null } {
  if (typeof args.source_id === 'string' && args.source_id.trim().length > 0) {
    return { ok: true, source: normalizeTargetSource(args.source_id) };
  }
  if (Array.isArray(args.source_ids)) {
    const unique = [
      ...new Set(
        args.source_ids
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map(x => normalizeTargetSource(x)),
      ),
    ];
    if (unique.length === 0) return { ok: true, source: 'default' };
    if (unique.length === 1) return { ok: true, source: unique[0]! };
    return { ok: false, source: null };
  }
  return { ok: true, source: 'default' };
}

function stringArg(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function nonEmptyStringArg(v: unknown): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Match gbrain parseEntityList(): accepts either string[] or comma-separated string. */
function parseEntityListArg(raw: unknown): string[] {
  if (typeof raw === 'string') {
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((x): x is string => typeof x === 'string')
      .map(s => s.trim())
      .filter(Boolean);
  }
  return [];
}

function extractContextPackSingleTarget(
  args: Record<string, unknown>,
  defaultSource: { ok: boolean; source: string | null },
): { source: string; slug: string } | null {
  const targets = new Map<string, { source: string; slug: string }>();

  for (const item of parseEntityListArg(args.entities)) {
    const slug = normalizeTargetSlug(item);
    if (!slug) continue;
    if (!defaultSource.ok || !defaultSource.source) return null;
    targets.set(defaultSource.source + '\0' + slug, { source: defaultSource.source, slug });
  }

  if (Array.isArray(args.entity_refs)) {
    for (const ref of args.entity_refs) {
      if (typeof ref === 'string') {
        const slug = normalizeTargetSlug(ref);
        if (!slug) continue;
        if (!defaultSource.ok || !defaultSource.source) return null;
        targets.set(defaultSource.source + '\0' + slug, { source: defaultSource.source, slug });
      } else if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
        const rec = ref as Record<string, unknown>;
        const slug = normalizeTargetSlug(stringArg(rec.slug) ?? stringArg(rec.entity));
        if (!slug) continue;
        const explicitRefSrc = stringArg(rec.source_id);
        let source: string;
        if (explicitRefSrc && explicitRefSrc.trim().length > 0) {
          source = normalizeTargetSource(explicitRefSrc);
        } else if (defaultSource.ok && defaultSource.source) {
          source = defaultSource.source;
        } else {
          return null;
        }
        targets.set(source + '\0' + slug, { source, slug });
      }
    }
  }

  if (targets.size !== 1) return null;
  return [...targets.values()][0]!;
}

function extractBatchRememberTarget(
  args: Record<string, unknown>,
  defaultSource: { ok: boolean; source: string | null },
): { source: string; slug: string } | null {
  if (!Array.isArray(args.items) || args.items.length === 0) return null;
  const targets = new Map<string, { source: string; slug: string }>();
  for (const item of args.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const slug = normalizeTargetSlug(stringArg(rec.entity) ?? stringArg(rec.slug));
    if (!slug) return null;
    const itemSrc = stringArg(rec.source_id);
    const source = itemSrc && itemSrc.trim().length > 0
      ? normalizeTargetSource(itemSrc)
      : (defaultSource.ok && defaultSource.source ? defaultSource.source : null);
    if (!source) return null;
    targets.set(source + '\0' + slug, { source, slug });
  }
  return targets.size === 1 ? [...targets.values()][0]! : null;
}

export function classifyBusToolCall(
  tool: string,
  args: Record<string, unknown>,
  salt: string,
): { targetPageKey: string | null; scopeKind: ToolCallScopeKind } {
  const safeArgs = safePlainArgs(args);
  const src = extractSingleSource(safeArgs);

  if (PAGE_WRITE_TOOLS.has(tool)) {
    const slug = normalizeTargetSlug(stringArg(safeArgs.slug));
    return {
      targetPageKey: slug && src.ok && src.source ? deriveTargetPageKey(src.source, slug, salt) : null,
      scopeKind: 'write_page',
    };
  }

  if (FACT_EVENT_WRITE_TOOLS.has(tool)) {
    const directSlug = tool === 'add_timeline_entry'
      ? normalizeTargetSlug(stringArg(safeArgs.slug))
      : normalizeTargetSlug(stringArg(safeArgs.entity) ?? stringArg(safeArgs.slug));
    if (directSlug && src.ok && src.source) {
      return {
        targetPageKey: deriveTargetPageKey(src.source, directSlug, salt),
        scopeKind: 'write_fact_or_event',
      };
    }
    if (tool === 'remember') {
      const batchTarget = extractBatchRememberTarget(safeArgs, src);
      if (batchTarget) {
        return {
          targetPageKey: deriveTargetPageKey(batchTarget.source, batchTarget.slug, salt),
          scopeKind: 'write_fact_or_event',
        };
      }
    }
    return { targetPageKey: null, scopeKind: 'write_fact_or_event' };
  }

  if (EXACT_PAGE_READ_TOOLS.has(tool)) {
    const rawSlug = tool === 'get_page'
      ? stringArg(safeArgs.slug)
      : (stringArg(safeArgs.slug) ?? stringArg(safeArgs.entity));
    const slug = normalizeTargetSlug(rawSlug);
    if (slug && src.ok && src.source) {
      return { targetPageKey: deriveTargetPageKey(src.source, slug, salt), scopeKind: 'exact_page' };
    }
    return { targetPageKey: null, scopeKind: 'unknown' };
  }

  if (OPTIONAL_PAGE_TIMELINE_TOOLS.has(tool)) {
    const slug = normalizeTargetSlug(stringArg(safeArgs.slug) ?? stringArg(safeArgs.entity));
    if (slug && src.ok && src.source) {
      return { targetPageKey: deriveTargetPageKey(src.source, slug, salt), scopeKind: 'exact_page' };
    }
    return { targetPageKey: null, scopeKind: 'global_query' };
  }

  if (tool === 'recall') {
    // In pinned gbrain (src/core/ops/facts.ts), recall declares only entity (not slug);
    // an undeclared slug arg is warned and ignored in default MCP mode, so it runs globally.
    const slug = normalizeTargetSlug(stringArg(safeArgs.entity));
    const targetPageKey = slug && src.ok && src.source ? deriveTargetPageKey(src.source, slug, salt) : null;
    // Recall with a non-empty query also runs source-wide hybrid page search without an
    // entity filter, and supersessions=true lists source-wide supersessions. Keep targetPageKey
    // for overlap visibility, but classify mixed calls as global_query so they never inflate
    // exact-page avoidable counts.
    const widensToGlobalSearch = nonEmptyStringArg(safeArgs.query) || safeArgs.supersessions === true;
    if (targetPageKey && !widensToGlobalSearch) {
      return { targetPageKey, scopeKind: 'exact_page' };
    }
    return { targetPageKey, scopeKind: 'global_query' };
  }

  if (tool === 'context_pack') {
    // In pinned gbrain (src/core/context/turn-context.ts), context_pack unconditionally calls
    // fetchHotFacts across the source even when scoped to a single entity with no extra flags.
    // Keep single-entity targetPageKey for mixed-scope overlap visibility, while always
    // classifying context_pack as global_query so it never inflates exact-page avoidable counts.
    const single = extractContextPackSingleTarget(safeArgs, src);
    const targetPageKey = single ? deriveTargetPageKey(single.source, single.slug, salt) : null;
    return { targetPageKey, scopeKind: 'global_query' };
  }

  if (tool === 'delta') {
    // In pinned gbrain (src/core/context/turn-context.ts), delta always reads source-wide page
    // and fact changes regardless of entities. Keep single-entity targetPageKey for overlap
    // visibility while always classifying delta as global_query (never avoidable exact_page).
    const uniqueSlugs = [
      ...new Set(
        parseEntityListArg(safeArgs.entities)
          .map(item => normalizeTargetSlug(item))
          .filter((s): s is string => s !== null),
      ),
    ];
    const targetPageKey = uniqueSlugs.length === 1 && src.ok && src.source
      ? deriveTargetPageKey(src.source, uniqueSlugs[0]!, salt)
      : null;
    return { targetPageKey, scopeKind: 'global_query' };
  }

  if (tool === 'entity') {
    let singleSlug = normalizeTargetSlug(stringArg(safeArgs.name));
    if (!singleSlug) {
      const unique = [
        ...new Set(
          parseEntityListArg(safeArgs.names)
            .map(item => normalizeTargetSlug(item))
            .filter((s): s is string => s !== null),
        ),
      ];
      if (unique.length === 1) singleSlug = unique[0]!;
    }
    if (singleSlug && src.ok && src.source) {
      return {
        targetPageKey: deriveTargetPageKey(src.source, singleSlug, salt),
        scopeKind: 'exact_page',
      };
    }
    return { targetPageKey: null, scopeKind: 'list_or_meta' };
  }

  if (GLOBAL_QUERY_TOOLS.has(tool)) {
    return { targetPageKey: null, scopeKind: 'global_query' };
  }

  if (LIST_META_TOOLS.has(tool)) {
    return { targetPageKey: null, scopeKind: 'list_or_meta' };
  }

  return { targetPageKey: null, scopeKind: 'unknown' };
}

export function sanitizeBusCallLog(
  callLog: readonly SanitizeCallLogInput[],
  opts: { salt: string },
): SanitizedToolCallRecord[] {
  return callLog.map((entry, seq) => {
    const tool = typeof entry.tool === 'string' ? entry.tool : 'unknown';
    const { targetPageKey, scopeKind } = classifyBusToolCall(tool, entry.args, opts.salt);
    const resultTokens = Number.isFinite(entry.resultTokens) && entry.resultTokens >= 0
      ? Math.floor(entry.resultTokens)
      : 0;
    return {
      seq,
      tool,
      argKeys: sanitizeArgKeys(tool, entry.args),
      targetPageKey,
      scopeKind,
      isError: Boolean(entry.isError),
      revisionConflict: Boolean(entry.revisionConflict),
      resultTokens,
    };
  });
}

export function classifyStageRole(stageId: string): StageRoleBucket {
  if (stageId === 'final-cold') return 'final-cold';
  if (stageId === 'stage-2') return 'stage-2';
  return 'writers';
}

function emptyColdReaderCoupling(): ColdReaderCouplingSummary {
  return {
    stagesTotal: 0,
    stagesWithToolCalls: 0,
    stagesMissingToolCalls: 0,
    samePageCoupledStages: 0,
    samePageCouplingRate: null,
    samePageCoupledPagePairs: 0,
    defensibleAvoidableCalls: 0,
    avoidableRecallCalls: 0,
    avoidableTimelineCalls: 0,
    avoidableOtherExactPageCalls: 0,
    totalReadCalls: 0,
    getPageCalls: 0,
    exactPageReadCalls: 0,
    exactPageSecondaryReadCalls: 0,
    mixedScopeSamePageCalls: 0,
    globalQueryReadCalls: 0,
    listOrMetaReadCalls: 0,
  };
}

const DISALLOWED_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSanitizedCallLike(raw: unknown): raw is SanitizedToolCallRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.tool === 'string'
    && r.tool.length > 0
    && !DISALLOWED_MAP_KEYS.has(r.tool)
    && typeof r.scopeKind === 'string'
    && VALID_SCOPE_KINDS.has(r.scopeKind as ToolCallScopeKind)
    && typeof r.isError === 'boolean'
    && typeof r.revisionConflict === 'boolean'
    && (r.targetPageKey === null || typeof r.targetPageKey === 'string');
}

function hasCompleteValidToolCalls(
  toolCalls: readonly SanitizedToolCallRecord[] | undefined,
): toolCalls is readonly SanitizedToolCallRecord[] {
  return Array.isArray(toolCalls) && toolCalls.every(isSanitizedCallLike);
}

/**
 * Validate a persisted bus conflict checkpoint before counting it as storage evidence.
 */
export function isValidConflictCheckpoint(raw: unknown): raw is BusConflictCheckpoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return typeof r.stageId === 'string'
    && r.stageId.length > 0
    && typeof r.regressiveClobberDetected === 'boolean';
}

function accumulateColdReaderStage(
  bucket: ColdReaderCouplingSummary,
  toolCalls: readonly SanitizedToolCallRecord[] | undefined,
): void {
  bucket.stagesTotal += 1;
  if (!hasCompleteValidToolCalls(toolCalls)) {
    bucket.stagesMissingToolCalls += 1;
    return;
  }
  bucket.stagesWithToolCalls += 1;

  const successfulGetPageKeys = new Set<string>();
  const secondaryByKey = new Map<string, { recall: number; timeline: number; other: number }>();
  const mixedGlobalByKey = new Map<string, number>();

  for (const call of toolCalls) {
    if (!isSanitizedCallLike(call)) continue;
    if (!READ_SCOPE_KINDS.has(call.scopeKind)) continue;
    bucket.totalReadCalls += 1;
    if (call.scopeKind === 'global_query') {
      bucket.globalQueryReadCalls += 1;
      if (!call.isError && typeof call.targetPageKey === 'string' && call.targetPageKey.length > 0) {
        mixedGlobalByKey.set(call.targetPageKey, (mixedGlobalByKey.get(call.targetPageKey) ?? 0) + 1);
      }
      continue;
    }
    if (call.scopeKind === 'list_or_meta') {
      bucket.listOrMetaReadCalls += 1;
      continue;
    }
    // scopeKind === 'exact_page'
    bucket.exactPageReadCalls += 1;
    if (call.tool === 'get_page') {
      bucket.getPageCalls += 1;
      if (!call.isError && typeof call.targetPageKey === 'string' && call.targetPageKey.length > 0) {
        successfulGetPageKeys.add(call.targetPageKey);
      }
      continue;
    }
    bucket.exactPageSecondaryReadCalls += 1;
    if (!call.isError && typeof call.targetPageKey === 'string' && call.targetPageKey.length > 0) {
      const slot = secondaryByKey.get(call.targetPageKey) ?? { recall: 0, timeline: 0, other: 0 };
      if (call.tool === 'recall') slot.recall += 1;
      else if (TIMELINE_READ_TOOLS.has(call.tool)) slot.timeline += 1;
      else slot.other += 1;
      secondaryByKey.set(call.targetPageKey, slot);
    }
  }

  let stageCoupled = false;
  for (const key of successfulGetPageKeys) {
    const mixedCount = mixedGlobalByKey.get(key) ?? 0;
    if (mixedCount > 0) {
      bucket.mixedScopeSamePageCalls += mixedCount;
    }
    const sec = secondaryByKey.get(key);
    if (!sec) continue;
    const avoidable = sec.recall + sec.timeline + sec.other;
    if (avoidable > 0) {
      stageCoupled = true;
      bucket.samePageCoupledPagePairs += 1;
      bucket.avoidableRecallCalls += sec.recall;
      bucket.avoidableTimelineCalls += sec.timeline;
      bucket.avoidableOtherExactPageCalls += sec.other;
      bucket.defensibleAvoidableCalls += avoidable;
    }
  }
  if (stageCoupled) {
    bucket.samePageCoupledStages += 1;
  }
}

function finalizeCouplingRates(bucket: ColdReaderCouplingSummary): ColdReaderCouplingSummary {
  bucket.samePageCouplingRate = bucket.stagesWithToolCalls > 0
    ? round4(bucket.samePageCoupledStages / bucket.stagesWithToolCalls)
    : null;
  return bucket;
}

function mergeCouplingBuckets(
  a: ColdReaderCouplingSummary,
  b: ColdReaderCouplingSummary,
): ColdReaderCouplingSummary {
  return finalizeCouplingRates({
    stagesTotal: a.stagesTotal + b.stagesTotal,
    stagesWithToolCalls: a.stagesWithToolCalls + b.stagesWithToolCalls,
    stagesMissingToolCalls: a.stagesMissingToolCalls + b.stagesMissingToolCalls,
    samePageCoupledStages: a.samePageCoupledStages + b.samePageCoupledStages,
    samePageCouplingRate: null,
    samePageCoupledPagePairs: a.samePageCoupledPagePairs + b.samePageCoupledPagePairs,
    defensibleAvoidableCalls: a.defensibleAvoidableCalls + b.defensibleAvoidableCalls,
    avoidableRecallCalls: a.avoidableRecallCalls + b.avoidableRecallCalls,
    avoidableTimelineCalls: a.avoidableTimelineCalls + b.avoidableTimelineCalls,
    avoidableOtherExactPageCalls: a.avoidableOtherExactPageCalls + b.avoidableOtherExactPageCalls,
    totalReadCalls: a.totalReadCalls + b.totalReadCalls,
    getPageCalls: a.getPageCalls + b.getPageCalls,
    exactPageReadCalls: a.exactPageReadCalls + b.exactPageReadCalls,
    exactPageSecondaryReadCalls: a.exactPageSecondaryReadCalls + b.exactPageSecondaryReadCalls,
    mixedScopeSamePageCalls: a.mixedScopeSamePageCalls + b.mixedScopeSamePageCalls,
    globalQueryReadCalls: a.globalQueryReadCalls + b.globalQueryReadCalls,
    listOrMetaReadCalls: a.listOrMetaReadCalls + b.listOrMetaReadCalls,
  });
}

function incrementMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedRecordFromMap(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const k of [...map.keys()].sort()) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = map.get(k)!;
  }
  return { ...out };
}

/**
 * Deterministically aggregate per-role tool tallies, Decision-B exact same-page coupling,
 * defensible avoidable calls vs mixed-scope/global/discovery reads, and writer split / OCC
 * conflicts across gbrain_bus records. Preserves backward compatibility with legacy records
 * lacking toolCalls and tolerates malformed entries defensively.
 */
export function summarizeToolCallMetrics(
  records: ReadonlyArray<Pick<Stage0JobRecord, 'arm' | 'taskId' | 'stageTraces'>>,
): HandoffToolCallSummary {
  const busRecords = records.filter(r => r.arm === 'gbrain_bus');
  const toolCallsByRole: Record<StageRoleBucket, Map<string, number>> = {
    'final-cold': new Map(),
    'stage-2': new Map(),
    writers: new Map(),
  };
  const callsByScopeKind: Record<ToolCallScopeKind, number> = {
    exact_page: 0,
    global_query: 0,
    list_or_meta: 0,
    write_page: 0,
    write_fact_or_event: 0,
    unknown: 0,
  };

  const finalCold = emptyColdReaderCoupling();
  const stage2 = emptyColdReaderCoupling();

  const pageWritesMap = new Map<string, number>([
    ['append_page', 0],
    ['edit_page', 0],
    ['put_page', 0],
  ]);
  const standaloneWritesMap = new Map<string, number>([
    ['add_timeline_entry', 0],
    ['remember', 0],
  ]);
  const revConflictsMap = new Map<string, number>([
    ['append_page', 0],
    ['edit_page', 0],
    ['put_page', 0],
  ]);

  let totalWriteCalls = 0;
  let successfulWriteCalls = 0;
  let pageWriteCalls = 0;
  let successfulPageWriteCalls = 0;
  let standaloneWriteCalls = 0;
  let successfulStandaloneWriteCalls = 0;
  let totalRevisionConflicts = 0;

  let stagesTotal = 0;
  let stagesWithToolCalls = 0;
  let stagesMissingToolCalls = 0;
  let totalToolCalls = 0;

  for (const rec of busRecords) {
    const traces = Array.isArray(rec.stageTraces) ? rec.stageTraces : [];
    for (const trace of traces) {
      if (!trace || typeof trace !== 'object') continue;
      stagesTotal += 1;
      const role = classifyStageRole(trace.stageId);
      if (role === 'final-cold') {
        accumulateColdReaderStage(finalCold, trace.toolCalls);
      } else if (role === 'stage-2') {
        accumulateColdReaderStage(stage2, trace.toolCalls);
      }

      if (!hasCompleteValidToolCalls(trace.toolCalls)) {
        stagesMissingToolCalls += 1;
        continue;
      }
      stagesWithToolCalls += 1;

      for (const call of trace.toolCalls) {
        totalToolCalls += 1;
        incrementMap(toolCallsByRole[role], call.tool);
        callsByScopeKind[call.scopeKind] += 1;

        if (call.scopeKind === 'write_page') {
          totalWriteCalls += 1;
          pageWriteCalls += 1;
          if (!call.isError) {
            successfulWriteCalls += 1;
            successfulPageWriteCalls += 1;
          }
          incrementMap(pageWritesMap, call.tool);
        } else if (call.scopeKind === 'write_fact_or_event') {
          totalWriteCalls += 1;
          standaloneWriteCalls += 1;
          if (!call.isError) {
            successfulWriteCalls += 1;
            successfulStandaloneWriteCalls += 1;
          }
          incrementMap(standaloneWritesMap, call.tool);
        }

        if (call.revisionConflict) {
          totalRevisionConflicts += 1;
          incrementMap(revConflictsMap, call.tool);
        }
      }
    }
  }

  finalizeCouplingRates(finalCold);
  finalizeCouplingRates(stage2);
  const allColdReaders = mergeCouplingBuckets(finalCold, stage2);

  const writerSplit: WriterSplitSummary = {
    totalWriteCalls,
    successfulWriteCalls,
    pageWriteCalls,
    successfulPageWriteCalls,
    standaloneWriteCalls,
    successfulStandaloneWriteCalls,
    pageWritesByTool: sortedRecordFromMap(pageWritesMap),
    standaloneWritesByTool: sortedRecordFromMap(standaloneWritesMap),
    totalRevisionConflicts,
    revisionConflictsByTool: sortedRecordFromMap(revConflictsMap),
  };

  return {
    gbrainBusTrialsTotal: busRecords.length,
    stagesTotal,
    stagesWithToolCalls,
    stagesMissingToolCalls,
    coverageComplete: stagesTotal > 0 && stagesMissingToolCalls === 0,
    totalToolCalls,
    toolCallsByRole: {
      'final-cold': sortedRecordFromMap(toolCallsByRole['final-cold']),
      'stage-2': sortedRecordFromMap(toolCallsByRole['stage-2']),
      writers: sortedRecordFromMap(toolCallsByRole.writers),
    },
    callsByScopeKind,
    coldReaderCoupling: {
      allColdReaders,
      finalCold,
      stage2,
    },
    writerSplit,
  };
}

/**
 * Separate storage-level bus clobbers/omissions (busRegressiveClobbers, droppedPeerKeys,
 * overwrittenPeerKeys, omittedPeerKeys) from end-to-end task silentClobber (which also fires
 * on downstream reader misses, turn caps, or post-checkpoint errors even when shared-page
 * storage is intact).
 */
export function summarizeClobberSeparation(
  records: ReadonlyArray<Pick<Stage0JobRecord, 'arm' | 'taskId' | 'score'>>,
  opts: { arm?: HandoffArm | 'all' } = {},
): ClobberSeparationSummary {
  const targetArm = opts.arm ?? 'gbrain_bus';
  const parallelRecords = records.filter(
    r => (targetArm === 'all' || r.arm === targetArm) && r.score.taskKind === 'parallel_conflict',
  );

  let endToEndSilentClobberTrials = 0;
  let endToEndSilentClobberWithCleanStorageTrials = 0;
  let endToEndSilentClobberWithStorageLossTrials = 0;
  let endToEndSilentClobberWithUncheckedStorageTrials = 0;
  let storageCheckpointsTotal = 0;
  let busRegressiveClobberCheckpoints = 0;
  let trialsWithBusRegressiveClobber = 0;
  let droppedPeerKeysTotal = 0;
  let overwrittenPeerKeysTotal = 0;
  let omittedPeerKeysTotal = 0;
  let checkpointsWithDroppedOrOverwrittenKeys = 0;
  let checkpointsWithOmittedKeysOnly = 0;

  for (const rec of parallelRecords) {
    const sc = rec.score;
    const rawCheckpoints = Array.isArray(sc.conflictCheckpoints) ? sc.conflictCheckpoints : [];
    const checkpoints = rawCheckpoints.filter(isValidConflictCheckpoint);
    const hasMalformedCheckpoint = checkpoints.length !== rawCheckpoints.length;
    storageCheckpointsTotal += checkpoints.length;

    let trialStorageRegressive = 0;
    let trialStorageLossAny = false;
    for (const cp of checkpoints) {
      const dropped = Array.isArray(cp.droppedPeerKeys) ? cp.droppedPeerKeys.length : 0;
      const overwritten = Array.isArray(cp.overwrittenPeerKeys) ? cp.overwrittenPeerKeys.length : 0;
      const omitted = Array.isArray(cp.omittedPeerKeys) ? cp.omittedPeerKeys.length : 0;
      droppedPeerKeysTotal += dropped;
      overwrittenPeerKeysTotal += overwritten;
      omittedPeerKeysTotal += omitted;
      if (dropped > 0 || overwritten > 0) {
        checkpointsWithDroppedOrOverwrittenKeys += 1;
        trialStorageLossAny = true;
      } else if (omitted > 0) {
        checkpointsWithOmittedKeysOnly += 1;
        trialStorageLossAny = true;
      }
      if (cp.regressiveClobberDetected) {
        trialStorageRegressive += 1;
        trialStorageLossAny = true;
      }
    }

    const reportedRegressive = Math.max(trialStorageRegressive, sc.busRegressiveClobbers ?? 0);
    busRegressiveClobberCheckpoints += reportedRegressive;
    if (reportedRegressive > 0) {
      trialsWithBusRegressiveClobber += 1;
      trialStorageLossAny = true;
    }

    if (sc.silentClobber === true) {
      endToEndSilentClobberTrials += 1;
      if (trialStorageLossAny) {
        endToEndSilentClobberWithStorageLossTrials += 1;
      } else if (checkpoints.length > 0 && !hasMalformedCheckpoint) {
        endToEndSilentClobberWithCleanStorageTrials += 1;
      } else {
        endToEndSilentClobberWithUncheckedStorageTrials += 1;
      }
    }
  }

  return {
    parallelTrialsTotal: parallelRecords.length,
    endToEndSilentClobberTrials,
    endToEndSilentClobberWithCleanStorageTrials,
    endToEndSilentClobberWithStorageLossTrials,
    endToEndSilentClobberWithUncheckedStorageTrials,
    storageCheckpointsTotal,
    busRegressiveClobberCheckpoints,
    trialsWithBusRegressiveClobber,
    droppedPeerKeysTotal,
    overwrittenPeerKeysTotal,
    omittedPeerKeysTotal,
    checkpointsWithDroppedOrOverwrittenKeys,
    checkpointsWithOmittedKeysOnly,
  };
}

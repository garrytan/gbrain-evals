/**
 * Fixture-safe per-call tool log sanitization and Decision-B aggregate metrics
 * for Investigation 2 (Multi-Agent Handoff Bus).
 *
 * Privacy invariant (GBRA-108):
 *   - Persists ONLY structural tool metadata, sorted top-level argument key names,
 *     opaque salted within-run equality keys derived solely from canonical (source, slug),
 *     scope classifications, error/conflict flags, and token counts.
 *   - Persists ZERO raw page bodies, ZERO query/question strings, ZERO fact/timeline text,
 *     ZERO prompt text, ZERO errorText, and ZERO raw slug/secret literals.
 */
import { createHash } from 'node:crypto';
import type {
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

const SAFE_ARG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const NON_STANDARD_ARG_KEY = '<non_standard_key>';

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

/** Return sorted unique top-level argument key names, redacting any non-identifier key strings. */
export function sanitizeArgKeys(args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const keys = new Set<string>();
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined) continue;
    keys.add(SAFE_ARG_KEY_RE.test(k) ? k : NON_STANDARD_ARG_KEY);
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

function extractContextPackSingleTarget(
  args: Record<string, unknown>,
  defaultSource: { ok: boolean; source: string | null },
): { source: string; slug: string } | null {
  const targets = new Map<string, { source: string; slug: string }>();

  if (Array.isArray(args.entities)) {
    for (const item of args.entities) {
      const slug = normalizeTargetSlug(stringArg(item));
      if (!slug) continue;
      if (!defaultSource.ok || !defaultSource.source) return null;
      targets.set(defaultSource.source + '\0' + slug, { source: defaultSource.source, slug });
    }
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
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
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
    const slug = normalizeTargetSlug(stringArg(safeArgs.entity) ?? stringArg(safeArgs.slug));
    if (slug && src.ok && src.source) {
      return { targetPageKey: deriveTargetPageKey(src.source, slug, salt), scopeKind: 'exact_page' };
    }
    return { targetPageKey: null, scopeKind: 'global_query' };
  }

  if (tool === 'context_pack') {
    const single = extractContextPackSingleTarget(safeArgs, src);
    if (single) {
      return {
        targetPageKey: deriveTargetPageKey(single.source, single.slug, salt),
        scopeKind: 'exact_page',
      };
    }
    return { targetPageKey: null, scopeKind: 'global_query' };
  }

  if (tool === 'delta') {
    if (Array.isArray(safeArgs.entities)) {
      const uniqueSlugs = [
        ...new Set(
          safeArgs.entities
            .map(item => normalizeTargetSlug(stringArg(item)))
            .filter((s): s is string => s !== null),
        ),
      ];
      if (uniqueSlugs.length === 1 && src.ok && src.source) {
        return {
          targetPageKey: deriveTargetPageKey(src.source, uniqueSlugs[0]!, salt),
          scopeKind: 'exact_page',
        };
      }
    }
    return { targetPageKey: null, scopeKind: 'global_query' };
  }

  if (tool === 'entity') {
    let singleSlug = normalizeTargetSlug(stringArg(safeArgs.name));
    if (!singleSlug && Array.isArray(safeArgs.names)) {
      const unique = [
        ...new Set(
          safeArgs.names
            .map(item => normalizeTargetSlug(stringArg(item)))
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
      argKeys: sanitizeArgKeys(entry.args),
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
    globalQueryReadCalls: 0,
    listOrMetaReadCalls: 0,
  };
}

function accumulateColdReaderStage(
  bucket: ColdReaderCouplingSummary,
  toolCalls: readonly SanitizedToolCallRecord[] | undefined,
): void {
  bucket.stagesTotal += 1;
  if (!Array.isArray(toolCalls)) {
    bucket.stagesMissingToolCalls += 1;
    return;
  }
  bucket.stagesWithToolCalls += 1;

  const successfulGetPageKeys = new Set<string>();
  const secondaryByKey = new Map<string, { recall: number; timeline: number; other: number }>();

  for (const call of toolCalls) {
    if (!READ_SCOPE_KINDS.has(call.scopeKind)) continue;
    bucket.totalReadCalls += 1;
    if (call.scopeKind === 'global_query') {
      bucket.globalQueryReadCalls += 1;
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
      if (!call.isError && call.targetPageKey) {
        successfulGetPageKeys.add(call.targetPageKey);
      }
      continue;
    }
    bucket.exactPageSecondaryReadCalls += 1;
    if (!call.isError && call.targetPageKey) {
      const slot = secondaryByKey.get(call.targetPageKey) ?? { recall: 0, timeline: 0, other: 0 };
      if (call.tool === 'recall') slot.recall += 1;
      else if (TIMELINE_READ_TOOLS.has(call.tool)) slot.timeline += 1;
      else slot.other += 1;
      secondaryByKey.set(call.targetPageKey, slot);
    }
  }

  let stageCoupled = false;
  for (const key of successfulGetPageKeys) {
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
    globalQueryReadCalls: a.globalQueryReadCalls + b.globalQueryReadCalls,
    listOrMetaReadCalls: a.listOrMetaReadCalls + b.listOrMetaReadCalls,
  });
}

function incrementRecord(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function sortRecordKeys(map: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(map).sort()) {
    out[k] = map[k]!;
  }
  return out;
}

/**
 * Deterministically aggregate per-role tool tallies, Decision-B exact same-page coupling,
 * defensible avoidable calls vs global/discovery reads, and writer split / OCC conflicts
 * across gbrain_bus records. Preserves backward compatibility with legacy records lacking toolCalls.
 */
export function summarizeToolCallMetrics(
  records: ReadonlyArray<Pick<Stage0JobRecord, 'arm' | 'taskId' | 'stageTraces'>>,
): HandoffToolCallSummary {
  const busRecords = records.filter(r => r.arm === 'gbrain_bus');
  const toolCallsByRole: Record<StageRoleBucket, Record<string, number>> = {
    'final-cold': {},
    'stage-2': {},
    writers: {},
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

  const writerSplit: WriterSplitSummary = {
    totalWriteCalls: 0,
    successfulWriteCalls: 0,
    pageWriteCalls: 0,
    successfulPageWriteCalls: 0,
    standaloneWriteCalls: 0,
    successfulStandaloneWriteCalls: 0,
    pageWritesByTool: {
      append_page: 0,
      edit_page: 0,
      put_page: 0,
    },
    standaloneWritesByTool: {
      add_timeline_entry: 0,
      remember: 0,
    },
    totalRevisionConflicts: 0,
    revisionConflictsByTool: {
      append_page: 0,
      edit_page: 0,
      put_page: 0,
    },
  };

  let stagesTotal = 0;
  let stagesWithToolCalls = 0;
  let stagesMissingToolCalls = 0;
  let totalToolCalls = 0;

  for (const rec of busRecords) {
    const traces = Array.isArray(rec.stageTraces) ? rec.stageTraces : [];
    for (const trace of traces) {
      stagesTotal += 1;
      const role = classifyStageRole(trace.stageId);
      if (role === 'final-cold') {
        accumulateColdReaderStage(finalCold, trace.toolCalls);
      } else if (role === 'stage-2') {
        accumulateColdReaderStage(stage2, trace.toolCalls);
      }

      if (!Array.isArray(trace.toolCalls)) {
        stagesMissingToolCalls += 1;
        continue;
      }
      stagesWithToolCalls += 1;

      for (const call of trace.toolCalls) {
        totalToolCalls += 1;
        incrementRecord(toolCallsByRole[role], call.tool);
        callsByScopeKind[call.scopeKind] = (callsByScopeKind[call.scopeKind] ?? 0) + 1;

        if (call.scopeKind === 'write_page') {
          writerSplit.totalWriteCalls += 1;
          writerSplit.pageWriteCalls += 1;
          if (!call.isError) {
            writerSplit.successfulWriteCalls += 1;
            writerSplit.successfulPageWriteCalls += 1;
          }
          incrementRecord(writerSplit.pageWritesByTool, call.tool);
        } else if (call.scopeKind === 'write_fact_or_event') {
          writerSplit.totalWriteCalls += 1;
          writerSplit.standaloneWriteCalls += 1;
          if (!call.isError) {
            writerSplit.successfulWriteCalls += 1;
            writerSplit.successfulStandaloneWriteCalls += 1;
          }
          incrementRecord(writerSplit.standaloneWritesByTool, call.tool);
        }

        if (call.revisionConflict) {
          writerSplit.totalRevisionConflicts += 1;
          incrementRecord(writerSplit.revisionConflictsByTool, call.tool);
        }
      }
    }
  }

  finalizeCouplingRates(finalCold);
  finalizeCouplingRates(stage2);
  const allColdReaders = mergeCouplingBuckets(finalCold, stage2);

  return {
    gbrainBusTrialsTotal: busRecords.length,
    stagesTotal,
    stagesWithToolCalls,
    stagesMissingToolCalls,
    coverageComplete: stagesTotal > 0 && stagesMissingToolCalls === 0,
    totalToolCalls,
    toolCallsByRole: {
      'final-cold': sortRecordKeys(toolCallsByRole['final-cold']),
      'stage-2': sortRecordKeys(toolCallsByRole['stage-2']),
      writers: sortRecordKeys(toolCallsByRole.writers),
    },
    callsByScopeKind,
    coldReaderCoupling: {
      allColdReaders,
      finalCold,
      stage2,
    },
    writerSplit: {
      ...writerSplit,
      pageWritesByTool: sortRecordKeys(writerSplit.pageWritesByTool),
      standaloneWritesByTool: sortRecordKeys(writerSplit.standaloneWritesByTool),
      revisionConflictsByTool: sortRecordKeys(writerSplit.revisionConflictsByTool),
    },
  };
}

/**
 * Separate storage-level bus clobbers/omissions (busRegressiveClobbers, droppedPeerKeys,
 * overwrittenPeerKeys, omittedPeerKeys) from end-to-end task silentClobber (which also fires
 * on downstream reader misses or turn caps even when shared-page storage is intact).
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
    const checkpoints = sc.conflictCheckpoints ?? [];
    storageCheckpointsTotal += checkpoints.length;

    let trialStorageRegressive = 0;
    let trialStorageLossAny = false;
    for (const cp of checkpoints) {
      const dropped = cp.droppedPeerKeys?.length ?? 0;
      const overwritten = cp.overwrittenPeerKeys?.length ?? 0;
      const omitted = cp.omittedPeerKeys?.length ?? 0;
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
      } else if (checkpoints.length > 0) {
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

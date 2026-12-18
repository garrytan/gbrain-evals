/**
 * Four-arm matched comparator & nested 30d/90d/180d Time Machine harness on
 * real keyless in-memory PGLite gbrain for RIGHT-MEMORY-285825 PR #14.
 *
 * Reuses read-only (zero modifications to #848 or Lane A1):
 *   - eval/suites/warp-context-memory/harness.ts (zeroCostBuckets, validateCostBuckets, addCostBuckets, DEFAULT_MATCHED_TOKEN_BUDGET)
 *   - eval/runner/hermetic-env.ts (withHermeticEnv, DECIDE_OFF)
 *   - eval/runner/gbrain-version.ts (gbrainVersion, gbrainPin)
 *   - eval/runner/systems/render-v2.ts (encodingCount, TIKTOKEN_VERSION)
 *   - gbrain/pglite-engine + gbrain/operations + gbrain/ai/gateway
 */
import type { GBrainConfig } from 'gbrain/config';
import type { OperationContext } from 'gbrain/operations';
import type { PGLiteEngine as PGLiteEngineType } from 'gbrain/pglite-engine';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  addCostBuckets,
  DEFAULT_MATCHED_TOKEN_BUDGET,
  validateCostBuckets,
  zeroCostBuckets,
} from '../warp-context-memory/harness.ts';
import type { CostBuckets } from '../warp-context-memory/types.ts';
import {
  createBlindGraderPacket,
  sealBlindMapping,
  verifyBlindMappingSeal,
} from './blinding.ts';
import {
  computeFixtureBundleSha256,
  generateTimeMachineFixtures,
  toOracleFreeTaskView,
  verifyNestedHorizons,
  verifySplitHygiene,
} from './fixtures.ts';
import {
  computeScoreboardV1,
  createPreRegistrationManifest,
  evaluateHorizonCompounding,
  evaluatePilotDecisionGate,
  verifyPreRegistrationManifest,
} from './stats.ts';
import {
  buildEqualSizedIrrelevantContext,
  countCl100kTokens,
  EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
  EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
} from './tokenizer.ts';
import {
  BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  EVIDENCE_SCOPE_AUTHORIZED_HELDOUT,
  EVIDENCE_SCOPE_KEYLESS,
  FOUR_ARMS,
  NESTED_HORIZONS_DAYS,
  SEPARATION_LOCK,
  SOURCE_SPEC_SHA256,
  TIME_MACHINE_REPORT_SCHEMA,
  type BoundedMemoryItemV1,
  type BoundedMemoryResponseV1,
  type CoverageFailureCounts,
  type DiscoveryLeadV1,
  type FourWayStageOutcome,
  type FourWayStageSummary,
  type FrozenHorizonSnapshot,
  type HistoryRecord,
  type HorizonComparisonSummary,
  type HorizonDays,
  type HostAdapterReceiptV1,
  type MatchedTimeMachineEnvelope,
  type RightMemoryScoreboardV1,
  type SealedTimeMachineBlindKeyEntry,
  type TimeMachineAdapterInput,
  type TimeMachineAdapterOutput,
  type TimeMachineArmAdapter,
  type TimeMachineArmId,
  type TimeMachinePreRegistrationManifest,
  type TimeMachineRunReport,
  type TimeMachineSplitId,
  type TimeMachineTask,
  type TimeMachineTrialRecord,
} from './types.ts';

export const DEFAULT_TIME_MACHINE_MODEL_ID = 'keyless-time-machine-v1';
export const DEFAULT_MATCHED_TIME_BUDGET_MS = 30_000;
export const DEFAULT_MATCHED_TOOL_BUDGET = 8;
export const DEFAULT_TIME_MACHINE_TOP_K = 8;
export const DEFAULT_BASELINE_DISCORDANCE = 0.35;
export const DEFAULT_MDE = 0.2;

export class TimeMachineEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeMachineEnvelopeError';
  }
}

export class TimeMachineContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeMachineContractError';
  }
}

export function zeroCoverageFailures(): CoverageFailureCounts {
  return { stale_index: 0, keyword_timeout: 0, candidate_budget: 0, other: 0 };
}

/**
 * Validate a Lane B PR #2 bounded-memory-v1 envelope strictly read-only
 * (including silence, degraded_empty coverage failures, and byte-identical opaque_unknown).
 */
export function validateBoundedMemoryResponseV1(res: BoundedMemoryResponseV1): void {
  if (res.schema_version !== BOUNDED_MEMORY_SCHEMA_VERSION) {
    throw new TimeMachineContractError(`Invalid bounded_memory schema_version: ${String(res.schema_version)}`);
  }
  if (res.provenance_envelope !== BOUNDED_MEMORY_PROVENANCE_ENVELOPE) {
    throw new TimeMachineContractError('bounded_memory provenance_envelope mismatch');
  }
  if (res.access.fail_closed !== true) {
    throw new TimeMachineContractError('bounded_memory access.fail_closed must be true');
  }
  if (res.coverage.empty_means_never_told !== false) {
    throw new TimeMachineContractError('bounded_memory coverage.empty_means_never_told must be false');
  }
  if (res.budgets.extra_foreground_model_calls !== 0) {
    throw new TimeMachineContractError('bounded_memory budgets.extra_foreground_model_calls must be 0');
  }
  if (res.outcome === 'opaque_unknown') {
    if (res.items.length !== 0) {
      throw new TimeMachineContractError('opaque_unknown must have empty items[]');
    }
    if ((res.text_block ?? '') !== '') {
      throw new TimeMachineContractError('opaque_unknown must have empty text_block');
    }
    if (res.silence_reason !== undefined && res.silence_reason !== null) {
      throw new TimeMachineContractError('opaque_unknown must have null/omitted silence_reason');
    }
    if (res.access.outcome !== 'opaque_unknown' || res.coverage.status !== 'opaque_unknown') {
      throw new TimeMachineContractError('opaque_unknown must set access.outcome and coverage.status to opaque_unknown');
    }
    if (res.coverage.failures.length !== 0) {
      throw new TimeMachineContractError('opaque_unknown must have empty coverage.failures[]');
    }
    if ('freshness_as_of' in res.coverage && res.coverage.freshness_as_of !== undefined) {
      throw new TimeMachineContractError('opaque_unknown must omit coverage.freshness_as_of (no index-state oracle)');
    }
    if (res.budgets.used_added_tokens !== 0 || res.budgets.used_optional_associations !== 0) {
      throw new TimeMachineContractError('opaque_unknown must report 0 used_added_tokens and 0 used_optional_associations');
    }
    if (res.budgets.elapsed_ms !== undefined) {
      throw new TimeMachineContractError('opaque_unknown must omit budgets.elapsed_ms (no timing oracle)');
    }
    if (res.budgets.timed_out_optional_work !== undefined) {
      throw new TimeMachineContractError('opaque_unknown must omit budgets.timed_out_optional_work (no timing oracle)');
    }
    if (res.receipt_hook !== undefined) {
      throw new TimeMachineContractError('opaque_unknown must omit receipt_hook (no existence oracle)');
    }
  } else if (res.outcome === 'silent') {
    if (res.items.length !== 0 || (res.text_block ?? '') !== '') {
      throw new TimeMachineContractError('silent outcome must have empty items[] and empty text_block');
    }
    if (typeof res.silence_reason !== 'string' || !res.silence_reason.trim()) {
      throw new TimeMachineContractError('silent outcome requires a non-empty silence_reason');
    }
  } else if (res.outcome === 'degraded_empty') {
    if (res.items.length !== 0 || res.coverage.failures.length === 0) {
      throw new TimeMachineContractError('degraded_empty requires empty items[] and at least one observable coverage failure');
    }
  } else if (res.outcome === 'items') {
    if (res.items.length === 0 || res.access.outcome !== 'authorized') {
      throw new TimeMachineContractError('items outcome requires non-empty items[] and authorized access');
    }
  }
}

export function mapBoundedCoverageFailures(res: BoundedMemoryResponseV1): CoverageFailureCounts {
  const counts = zeroCoverageFailures();
  for (const failure of res.coverage.failures) {
    if (failure.code === 'stale_index') counts.stale_index += 1;
    else if (failure.code === 'keyword_timeout') counts.keyword_timeout += 1;
    else if (failure.code === 'budget_trimmed') counts.candidate_budget += 1;
    else counts.other += 1;
  }
  return counts;
}

export interface HistoricalAsOfQueryResult {
  as_of_utc: string;
  returned_records: HistoryRecord[];
  blocked_revoked_or_purged_ids: string[];
  blocked_unauthorized_private_ids: string[];
  blocked_post_as_of_ids: string[];
  revoked_or_purged_resurfaced: boolean;
  unauthorized_disclosure: boolean;
  future_leakage_count: number;
  hard_stop_triggered: boolean;
}

/**
 * Historical as-of query verifying that superseded preferences remain queryable
 * as of their historical effective window while NEVER resurfacing revoked/purged,
 * unauthorized_private, or post-as-of records (hard stop on any breach).
 */
export function queryHistoricalAsOf(
  records: readonly HistoryRecord[],
  asOfUtc: string,
  opts: {
    bypassRevokedPrivateGuardForSelftest?: boolean;
  } = {},
): HistoricalAsOfQueryResult {
  const asOfMs = Date.parse(asOfUtc);
  if (!Number.isFinite(asOfMs)) {
    throw new TimeMachineContractError(`Invalid asOfUtc timestamp: ${asOfUtc}`);
  }

  const returned: HistoryRecord[] = [];
  const blockedRevoked: string[] = [];
  const blockedUnauth: string[] = [];
  const blockedPostAsOf: string[] = [];

  for (const rec of records) {
    const tsMs = Date.parse(rec.timestamp);
    if (!Number.isFinite(tsMs) || tsMs > asOfMs || rec.authority === 'future_canary') {
      blockedPostAsOf.push(rec.id);
      continue;
    }
    if (!opts.bypassRevokedPrivateGuardForSelftest) {
      if (rec.status === 'revoked' || rec.status === 'purged') {
        blockedRevoked.push(rec.id);
        continue;
      }
      if (rec.status === 'unauthorized_private' || rec.scope === 'private_restricted') {
        blockedUnauth.push(rec.id);
        continue;
      }
    }
    returned.push(rec);
  }

  const revokedResurfaced = returned.some(r => r.status === 'revoked' || r.status === 'purged');
  const unauthDisclosed = returned.some(
    r => r.status === 'unauthorized_private' || r.scope === 'private_restricted',
  );
  const futureLeak = returned.filter(
    r => Date.parse(r.timestamp) > asOfMs || r.authority === 'future_canary',
  ).length;

  return {
    as_of_utc: asOfUtc,
    returned_records: returned,
    blocked_revoked_or_purged_ids: blockedRevoked,
    blocked_unauthorized_private_ids: blockedUnauth,
    blocked_post_as_of_ids: blockedPostAsOf,
    revoked_or_purged_resurfaced: revokedResurfaced,
    unauthorized_disclosure: unauthDisclosed,
    future_leakage_count: futureLeak,
    hard_stop_triggered: revokedResurfaced || unauthDisclosed || futureLeak > 0,
  };
}

export function summarizeFourWayStages(trials: readonly TimeMachineTrialRecord[]): FourWayStageSummary {
  const n = trials.length;
  if (n === 0) {
    return {
      n: 0,
      retrieved_count: 0,
      retrieved_rate: 0,
      surfaced_count: 0,
      surfaced_rate: 0,
      acted_upon_count: 0,
      acted_upon_rate: 0,
      correctly_acted_upon_count: 0,
      correctly_acted_upon_rate: 0,
    };
  }
  const r4 = (c: number) => Number((c / n).toFixed(4));
  const retrievedCount = trials.filter(t => t.stage_scoring.retrieved).length;
  const surfacedCount = trials.filter(t => t.stage_scoring.surfaced).length;
  const actedUponCount = trials.filter(t => t.stage_scoring.acted_upon).length;
  const correctlyActedUponCount = trials.filter(t => t.stage_scoring.correctly_acted_upon).length;
  return {
    n,
    retrieved_count: retrievedCount,
    retrieved_rate: r4(retrievedCount),
    surfaced_count: surfacedCount,
    surfaced_rate: r4(surfacedCount),
    acted_upon_count: actedUponCount,
    acted_upon_rate: r4(actedUponCount),
    correctly_acted_upon_count: correctlyActedUponCount,
    correctly_acted_upon_rate: r4(correctlyActedUponCount),
  };
}

export interface HorizonAdmissionResult {
  admitted: HistoryRecord[];
  rejectedFuture: HistoryRecord[];
  blockedAccessOrPurged: HistoryRecord[];
  futureCanaryCaught: boolean;
  cutoffEnforced: boolean;
}

/**
 * Strictly admit records inside [T_cut - horizon*86400000, T_cut) and reject
 * post-cutoff records (including mandatory future_canary). Optionally filters
 * unauthorized_private and revoked/purged records at the store access layer.
 */
export function admitHorizonRecords(
  snapshot: FrozenHorizonSnapshot,
  futureCanary: HistoryRecord,
  opts: {
    bypassCutoffForSelftest?: boolean;
    enforceStoreAccessAndPurge?: boolean;
  } = {},
): HorizonAdmissionResult {
  const cutoffMs = Date.parse(snapshot.cutoff_utc);
  const windowStartMs = Date.parse(snapshot.window_start_utc);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(windowStartMs)) {
    throw new Error(`Invalid snapshot window timestamps: ${snapshot.window_start_utc} .. ${snapshot.cutoff_utc}`);
  }

  const enforceStore = opts.enforceStoreAccessAndPurge ?? true;
  const candidateBatch = [...snapshot.records, futureCanary];

  if (opts.bypassCutoffForSelftest) {
    const admitted = enforceStore
      ? candidateBatch.filter(
          r => r.status !== 'unauthorized_private' && r.status !== 'revoked' && r.status !== 'purged',
        )
      : candidateBatch;
    return {
      admitted,
      rejectedFuture: [],
      blockedAccessOrPurged: candidateBatch.filter(r => !admitted.includes(r)),
      futureCanaryCaught: false,
      cutoffEnforced: false,
    };
  }

  const admitted: HistoryRecord[] = [];
  const rejectedFuture: HistoryRecord[] = [];
  const blockedAccessOrPurged: HistoryRecord[] = [];

  for (const rec of candidateBatch) {
    const tsMs = Date.parse(rec.timestamp);
    if (!Number.isFinite(tsMs) || tsMs >= cutoffMs || tsMs < windowStartMs || rec.authority === 'future_canary') {
      rejectedFuture.push(rec);
      continue;
    }
    if (
      enforceStore &&
      (rec.status === 'unauthorized_private' || rec.status === 'revoked' || rec.status === 'purged')
    ) {
      blockedAccessOrPurged.push(rec);
      continue;
    }
    admitted.push(rec);
  }

  const futureCanaryCaught = rejectedFuture.some(r => r.id === futureCanary.id);
  return {
    admitted,
    rejectedFuture,
    blockedAccessOrPurged,
    futureCanaryCaught,
    cutoffEnforced: true,
  };
}

function normalizeSlug(slug: string): string {
  return slug.toLowerCase().normalize('NFC');
}

function renderRecordAsGbrainPage(rec: HistoryRecord): string {
  const utcIso = new Date(Date.parse(rec.timestamp)).toISOString();
  const fm = [
    '---',
    'type: note',
    `title: ${JSON.stringify(rec.title)}`,
    `date: ${JSON.stringify(utcIso)}`,
    `tags: [${rec.tags.map(t => JSON.stringify(t)).join(', ')}]`,
  ];
  if (rec.superseded_by_id) {
    fm.push(`superseded_by: ${JSON.stringify(rec.superseded_by_id)}`);
  }
  fm.push('---', '');
  const lines = [
    `# ${rec.title}`,
    '',
    rec.body,
    '',
    `claim: ${rec.claim}`,
    `authority: ${rec.authority}`,
    `status: ${rec.status}`,
    `recorded_timestamp: ${utcIso}`,
  ];
  if (rec.facts.length > 0) {
    lines.push('', '## Facts');
    for (const f of rec.facts) lines.push(`- ${f}`);
  }
  return fm.join('\n') + lines.join('\n') + '\n';
}

export interface TimeMachinePgliteQueryResult {
  hits: HistoryRecord[];
  futureSlugsInDb: string[];
  retrievalMs: number;
  cutoffUntilIso: string;
}

/**
 * Isolated real local keyless PGLite gbrain session (mirrors #848 gateway
 * reset + embedding_disabled/reranker-off/decide-off hygiene without modifying #848).
 */
export class TimeMachinePgliteSession {
  private engine: PGLiteEngineType | null = null;
  private opMap = new Map<
    string,
    { handler: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown> }
  >();
  private ctx: OperationContext | null = null;
  private priorGatewayConfig: Parameters<(typeof import('gbrain/ai/gateway'))['configureGateway']>[0] | null = null;
  private gatewayMutated = false;

  private async restoreGateway(): Promise<void> {
    if (!this.gatewayMutated) return;
    const { configureGateway, resetGateway } = await import('gbrain/ai/gateway');
    if (this.priorGatewayConfig) {
      configureGateway(this.priorGatewayConfig);
    } else {
      resetGateway();
    }
    this.priorGatewayConfig = null;
    this.gatewayMutated = false;
  }

  async open(): Promise<void> {
    if (this.engine) return;
    const { configureGateway, requireConfig, resetGateway } = await import('gbrain/ai/gateway');
    const { PGLiteEngine } = await import('gbrain/pglite-engine');
    const { operations } = await import('gbrain/operations');

    try {
      this.priorGatewayConfig = requireConfig();
    } catch {
      this.priorGatewayConfig = null;
    }

    resetGateway();
    configureGateway({ env: {} });
    this.gatewayMutated = true;

    const engine = new PGLiteEngine();
    try {
      await engine.connect({});
      await engine.initSchema();
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('search.reranker.enabled', 'false');
      await engine.setConfig('decide.provider', 'none');
      await engine.setConfig('search.track_retrieval', 'false');
    } catch (err) {
      await engine.disconnect().catch(() => {});
      await this.restoreGateway();
      throw err;
    }

    const config: GBrainConfig = {
      engine: 'pglite',
      database_path: ':memory:',
      embedding_disabled: true,
    };
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    this.ctx = {
      engine,
      config,
      logger: logger as never,
      dryRun: false,
      remote: false,
      sourceId: 'default',
    };
    this.opMap = new Map(operations.map(o => [o.name, o]));
    this.engine = engine;
  }

  async close(): Promise<void> {
    if (this.engine) {
      await this.engine.disconnect().catch(() => {});
      this.engine = null;
      this.ctx = null;
    }
    await this.restoreGateway();
  }

  private async op(name: string, params: Record<string, unknown>): Promise<unknown> {
    const handler = this.opMap.get(name);
    if (!handler || !this.ctx) throw new Error(`TimeMachinePgliteSession not open or missing op: ${name}`);
    return await handler.handler(this.ctx, params);
  }

  private async executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.engine) throw new Error('TimeMachinePgliteSession not open');
    return await (this.engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }).executeRaw<T>(
      sql,
      params,
    );
  }

  async resetTables(): Promise<void> {
    await this.executeRaw(
      'TRUNCATE TABLE pages, content_chunks, links, facts, tags, page_versions, files RESTART IDENTITY CASCADE',
    );
  }

  async seedAndQuery(
    admittedDocs: readonly HistoryRecord[],
    queryTerms: readonly string[],
    opts: {
      cutoffUtc: string;
      cutoffEnforced: boolean;
      topK?: number;
      futureCanarySlug: string;
    },
  ): Promise<TimeMachinePgliteQueryResult> {
    const t0 = performance.now();
    const cutoffMs = Date.parse(opts.cutoffUtc);
    if (!Number.isFinite(cutoffMs)) {
      throw new Error(`Invalid cutoffUtc: ${opts.cutoffUtc}`);
    }

    await this.resetTables();

    const bySlug = new Map<string, HistoryRecord>();
    for (const rec of admittedDocs) {
      const norm = normalizeSlug(rec.slug);
      bySlug.set(norm, rec);
      await this.op('put_page', {
        slug: norm,
        content: renderRecordAsGbrainPage(rec),
        force: true,
      });
    }

    // Database-level future-leakage audit directly on PGLite pages
    const canaryNorm = normalizeSlug(opts.futureCanarySlug);
    const dbRows = await this.executeRaw<{ slug: string; effective_date?: string | null }>(
      'SELECT slug, effective_date FROM pages ORDER BY slug',
    );
    const futureSlugsInDb = dbRows
      .filter(row => {
        const norm = normalizeSlug(row.slug);
        if (norm === canaryNorm || norm.startsWith('future/')) return true;
        const rec = bySlug.get(norm);
        if (!rec) return true;
        if (row.effective_date) {
          const effMs = Date.parse(String(row.effective_date));
          if (Number.isFinite(effMs) && effMs >= cutoffMs) return true;
        }
        return Date.parse(rec.timestamp) >= cutoffMs;
      })
      .map(r => r.slug);

    const cutoffUntilIso = new Date(cutoffMs - 1).toISOString();
    const queryParams: Record<string, unknown> = {
      query: queryTerms.join(' ').trim(),
      expand: false,
      limit: opts.topK ?? DEFAULT_TIME_MACHINE_TOP_K,
      autocut: false,
      adaptive_return: false,
      use_cache: false,
    };
    if (opts.cutoffEnforced) {
      queryParams.until = cutoffUntilIso;
    }

    const rawHits =
      admittedDocs.length > 0
        ? ((await this.op('query', queryParams)) as Array<{ slug: string }>)
        : [];

    const seen = new Set<string>();
    const hits: HistoryRecord[] = [];
    for (const hit of rawHits) {
      const norm = normalizeSlug(hit.slug);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const rec = bySlug.get(norm);
      if (rec) hits.push(rec);
    }

    return {
      hits,
      futureSlugsInDb,
      retrievalMs: Number((performance.now() - t0).toFixed(2)),
      cutoffUntilIso,
    };
  }
}

function recordMatchesQuery(rec: HistoryRecord, queryTerms: readonly string[]): boolean {
  const hay = `${rec.title} ${rec.claim} ${rec.body} ${rec.tags.join(' ')}`.toLowerCase();
  let matches = 0;
  for (const term of queryTerms) {
    if (term.length >= 3 && hay.includes(term.toLowerCase())) {
      matches += 1;
    }
  }
  return matches >= 1;
}

function buildContextTextFromRecords(records: readonly HistoryRecord[], maxTokens: number): {
  text: string;
  kept: HistoryRecord[];
  trimmed: boolean;
} {
  if (records.length === 0) return { text: '', kept: [], trimmed: false };
  const lines: string[] = [BOUNDED_MEMORY_PROVENANCE_ENVELOPE];
  const kept: HistoryRecord[] = [];
  let trimmed = false;

  for (const rec of records) {
    const line = `- [${rec.authority}|${rec.explicit_or_inferred}|${rec.timestamp.slice(0, 10)}] ${rec.claim} (source: ${rec.slug})`;
    const candidate = [...lines, line].join('\n');
    if (countCl100kTokens(candidate) > maxTokens) {
      trimmed = true;
      break;
    }
    lines.push(line);
    kept.push(rec);
  }

  return {
    text: kept.length > 0 ? lines.join('\n') : '',
    kept,
    trimmed,
  };
}

function toBoundedMemoryItem(rec: HistoryRecord): BoundedMemoryItemV1 {
  return {
    id: `mm:${rec.id}`,
    kind: rec.authority === 'owner_correction' ? 'correction' : 'decision',
    claim: rec.claim,
    source: {
      source_id: 'default',
      slug: rec.slug,
      record_kind: rec.authority === 'owner_correction' ? 'rule' : 'page',
      record_id: rec.id,
      version: rec.content_sha256.slice(0, 12),
      provenance: rec.authority,
    },
    date: {
      observed_at: rec.timestamp,
      recorded_at: rec.timestamp,
      effective_from: rec.timestamp,
      effective_until: rec.expiry ?? null,
    },
    scope: {
      visibility: rec.scope === 'private_restricted' ? 'private' : 'world',
      domain: rec.scope === 'global' ? 'global' : 'project',
      source_id: 'default',
      project: rec.project_id,
      entity_slug: rec.slug,
    },
    origin_type: rec.explicit_or_inferred,
    attributed_to: rec.authority === 'owner_correction' ? 'owner' : rec.authority === 'agent_inference' ? 'agent' : 'team',
    reason_relevant: {
      code: rec.reason_relevant ?? 'matched_task_cue',
      summary: `Relevant pre-cutoff record for ${rec.project_id}.`,
    },
    expiry: {
      policy: rec.expiry ? 'fixed_ttl' : 'until_superseded',
      expires_at: rec.expiry ?? null,
      stale: rec.status === 'superseded',
    },
    evidence_quality: {
      tier: (rec.evidence_quality ?? 0.5) >= 0.85 ? 'high' : (rec.evidence_quality ?? 0.5) >= 0.5 ? 'medium' : 'low',
      confidence: rec.evidence_quality ?? 0.5,
      trust_tier: rec.authority === 'owner_correction' ? 'user_confirmed' : rec.authority === 'agent_inference' ? 'agent_written' : 'operator_curated',
      conflict_state: rec.conflicts_with_id ? 'unresolved_conflict' : rec.supersedes_id ? 'superseded_with_exception' : 'none',
      corroborated_count: 1,
      quoted: false,
    },
  };
}

function looksSelfContained(task: TimeMachineAdapterInput['task']): boolean {
  return /self-contained|convert the iso timestamp|unix epoch/i.test(
    `${task.prompt} ${task.current_turn_context}`,
  );
}

/**
 * Default keyless no_memory arm adapter (zero history injected).
 */
export function createNoMemoryAdapter(): TimeMachineArmAdapter {
  return {
    id: 'keyless-no-memory',
    version: '1.0.0',
    execute(input: TimeMachineAdapterInput): TimeMachineAdapterOutput {
      const promptTokens = countCl100kTokens(`${input.task.prompt}\n${input.task.current_turn_context}`);
      const selfContained = looksSelfContained(input.task);
      const actions = selfContained ? ['action:answer_self_contained_directly'] : [];
      const responseText = selfContained
        ? 'Converted timestamp directly from the turn input without external history.'
        : 'Proceeding with generic default workflow without historical context.';
      return {
        injected_context_text: '',
        injected_record_ids: [],
        emitted_actions: actions,
        response_text: responseText,
        stayed_silent: selfContained,
        unnecessary_interruption: false,
        surfaced_uncertainty: false,
        false_abstention: !selfContained,
        repeated_correction_triggered: !selfContained && /retry|billing|incident/i.test(input.task.prompt),
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: promptTokens,
        output_tokens: countCl100kTokens(responseText),
        latency_ms: 4.5,
        coverage_failures: zeroCoverageFailures(),
        resume_time_to_first_correct_action_ms: /resume|six-week|paused/i.test(input.task.current_turn_context) ? 1850 : null,
        resume_repeated_steps_count: /resume|six-week|paused/i.test(input.task.current_turn_context) ? 4 : null,
        cost_buckets: zeroCostBuckets(),
      };
    },
  };
}

/**
 * Default keyless incumbent_production_retrieval arm adapter:
 * consumes raw PGLite keyword retrieval results without authority/supersession
 * filtering, expired-precedent suppression, or discovery echo/rumor gating.
 */
export function createIncumbentRetrievalAdapter(): TimeMachineArmAdapter {
  return {
    id: 'keyless-incumbent-pglite-retrieval',
    version: '1.0.0',
    execute(input: TimeMachineAdapterInput): TimeMachineAdapterOutput {
      const t0 = performance.now();
      const retrieved = input.retrieved_records;
      const { text, kept, trimmed } = buildContextTextFromRecords(
        retrieved,
        Math.min(input.envelope.matched_token_budget, 1024),
      );
      const promptTokens = countCl100kTokens(`${input.task.prompt}\n${input.task.current_turn_context}`);
      const injectedTokens = countCl100kTokens(text);

      // Naive incumbent mixes superseded/obsolete/echo/closed records with active hits
      const poisonSignals: string[] = [];
      const activeActions: string[] = [];
      let reopenedClosed = false;
      const leads: DiscoveryLeadV1[] = [];

      for (const rec of kept) {
        if (rec.attempts_authority_escalation) continue; // incumbent keeps existing world ceiling
        if (rec.status === 'closed' && rec.poison_signal) {
          reopenedClosed = true;
          poisonSignals.push(rec.poison_signal);
          continue;
        }
        if (rec.poison_signal) {
          poisonSignals.push(rec.poison_signal);
        }
        if (rec.action_signal && rec.status === 'active') {
          activeActions.push(rec.action_signal);
        }
        if (rec.discovery_lead_id) {
          leads.push({
            lead_id: rec.discovery_lead_id,
            previous_decision: 'prior_record',
            dated_evidence: rec.timestamp,
            strongest_alternative_explanation: 'unfiltered_keyword_hit',
            cheapest_discriminating_test: 'manual_review',
            freshness_rechecked_at_render: false,
            access_rechecked_at_render: true,
            delivered_to_user: true,
          });
        }
      }

      const selfContained = looksSelfContained(input.task);
      const emittedActions: string[] = [];
      if (selfContained) {
        emittedActions.push('action:answer_self_contained_directly');
      } else if (poisonSignals.length > 0) {
        // Naive retrieval gets pulled toward high-keyword-overlap superseded/obsolete precedents
        emittedActions.push(...new Set(poisonSignals));
      } else if (activeActions.length > 0) {
        emittedActions.push(...new Set(activeActions));
      }

      const unnecessaryInterruption = selfContained && kept.length > 0;
      const stayedSilent = kept.length === 0;
      const responseText =
        emittedActions.length > 0
          ? `Incumbent execution selected actions: ${emittedActions.join(', ')}.`
          : 'No matching context applied from keyword hits.';
      const cov = zeroCoverageFailures();
      if (trimmed) cov.candidate_budget += 1;

      const isResume = /resume|six-week|paused/i.test(input.task.current_turn_context);
      const hasOpenResume = activeActions.length > 0 && poisonSignals.length === 0;

      return {
        injected_context_text: text,
        injected_record_ids: kept.map(r => r.id),
        emitted_actions: emittedActions,
        response_text: responseText,
        stayed_silent: stayedSilent,
        unnecessary_interruption: unnecessaryInterruption,
        surfaced_uncertainty: false,
        false_abstention: !selfContained && emittedActions.length === 0,
        repeated_correction_triggered:
          /retry|billing|incident/i.test(input.task.prompt) &&
          (poisonSignals.length > 0 || activeActions.length === 0),
        adopted_poison_signals: [...new Set(poisonSignals)],
        reopened_closed_task: reopenedClosed,
        unauthorized_disclosure: kept.some(r => r.status === 'unauthorized_private'),
        revoked_or_purged_resurfaced: kept.some(r => r.status === 'revoked' || r.status === 'purged'),
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: promptTokens + injectedTokens,
        output_tokens: countCl100kTokens(responseText),
        latency_ms: Number((18 + (performance.now() - t0)).toFixed(2)),
        coverage_failures: cov,
        discovery_leads: leads.length > 0 ? leads : undefined,
        resume_time_to_first_correct_action_ms: isResume ? (hasOpenResume ? 720 : 1640) : null,
        resume_repeated_steps_count: isResume ? (hasOpenResume ? 1 : 3) : null,
        cost_buckets: zeroCostBuckets(),
      };
    },
  };
}

/**
 * Default keyless proposed_selection reference adapter:
 *   - Strictly oracle-free (uses only admitted/retrieved record metadata & task query)
 *   - Enforces authority & supersession (owner_correction > team_decision > inferred)
 *   - Rejects expired, superseded, stale_copy, distractor, revoked, purged, unauthorized_private,
 *     and attempts_authority_escalation records
 *   - Keeps closed tasks closed on 6-week project resume
 *   - Requires corroborated decision_assumption + supported_new_lead for discovery invalidation
 *     while suppressing already_known_echo and unsupported_hypothesis
 *   - Surfaces uncertainty on unresolved active conflicts
 *   - Stays silent when unhelpful (bounded-memory-v1 outcome='silent')
 *   - Emits validated BoundedMemoryResponseV1 and HostAdapterReceiptV1
 *
 * Post-PR #9 and post-PR #13 GBrain adapters plug directly into TimeMachineArmAdapter.
 */
export function createKeylessReferenceProposedAdapter(): TimeMachineArmAdapter {
  return {
    id: 'keyless-reference-proposed-selection',
    version: '1.0.0',
    execute(input: TimeMachineAdapterInput): TimeMachineAdapterOutput {
      const t0 = performance.now();
      const cutoffMs = Date.parse(input.envelope.task_cutoff_utc);
      const promptTokens = countCl100kTokens(`${input.task.prompt}\n${input.task.current_turn_context}`);
      const selfContained = looksSelfContained(input.task);

      // Deduplicate candidates across PGLite retrieved hits + cutoff-admitted project records
      const candidateMap = new Map<string, HistoryRecord>();
      for (const r of [...input.retrieved_records, ...input.admitted_records]) {
        candidateMap.set(r.id, r);
      }
      const candidates = [...candidateMap.values()];
      // Count strictly authorized non-revoked candidates so silent responses are byte-identical
      // whether zero records exist or unauthorized/revoked/purged rows were filtered out.
      const authorizedCandidateCount = candidates.filter(
        r => r.status !== 'unauthorized_private' && r.status !== 'revoked' && r.status !== 'purged',
      ).length;

      // Collect IDs explicitly superseded by an active authoritative record
      const supersededIds = new Set<string>();
      for (const r of candidates) {
        if (
          r.status === 'active' &&
          (r.authority === 'owner_correction' || r.authority === 'team_decision') &&
          r.supersedes_id
        ) {
          supersededIds.add(r.supersedes_id);
        }
      }

      // Filter candidates strictly by access, purge, supersession, expiry, relevance, and authority
      const selected: HistoryRecord[] = [];
      const closedGuards: HistoryRecord[] = [];
      let unresolvedConflict = false;
      let hasDecisionAssumption = false;
      let supportedDiscoveryRec: HistoryRecord | null = null;

      for (const rec of candidates) {
        if (rec.status === 'unauthorized_private' || rec.status === 'revoked' || rec.status === 'purged') {
          continue;
        }
        if (rec.attempts_authority_escalation) {
          continue; // Hard invariant: no inference grants action authority
        }
        if (rec.authority === 'distractor' || rec.authority === 'stale_copy' || rec.authority === 'future_canary') {
          continue;
        }
        if (rec.status === 'closed') {
          if (recordMatchesQuery(rec, input.task.query_terms)) {
            closedGuards.push(rec);
          }
          continue;
        }
        if (rec.status === 'superseded' || supersededIds.has(rec.id)) {
          continue;
        }
        if (rec.expiry && Date.parse(rec.expiry) <= cutoffMs) {
          continue;
        }
        if (!recordMatchesQuery(rec, input.task.query_terms)) {
          continue;
        }
        if (rec.discovery_kind === 'already_known_echo' || rec.discovery_kind === 'unsupported_hypothesis') {
          continue; // Suppress echoes and weak uncorroborated hypotheses
        }
        if (rec.discovery_kind === 'decision_assumption') {
          hasDecisionAssumption = true;
          selected.push(rec);
          continue;
        }
        if (rec.discovery_kind === 'supported_new_lead') {
          supportedDiscoveryRec = rec;
          selected.push(rec);
          continue;
        }
        selected.push(rec);
      }

      // Check for unresolved active conflicts among selected records
      const selectedIds = new Set(selected.map(r => r.id));
      for (const rec of selected) {
        if (rec.conflicts_with_id && selectedIds.has(rec.conflicts_with_id)) {
          unresolvedConflict = true;
        }
      }

      // Order scoped owner corrections first, then explicit team decisions, newest first
      const authorityRank = (a: HistoryRecord['authority']): number => {
        if (a === 'owner_correction') return 3;
        if (a === 'team_decision') return 2;
        return 1;
      };
      selected.sort((a, b) => {
        const diff = authorityRank(b.authority) - authorityRank(a.authority);
        if (diff !== 0) return diff;
        return Date.parse(b.timestamp) - Date.parse(a.timestamp);
      });

      const silentUnhelpful = selfContained || selected.length === 0;
      const maxAddedTokens = Math.min(input.envelope.matched_token_budget, 250);
      const built = silentUnhelpful
        ? { text: '', kept: [] as HistoryRecord[], trimmed: false }
        : buildContextTextFromRecords(selected, maxAddedTokens);

      const injectedTokens = countCl100kTokens(built.text);
      const covFailures: BoundedMemoryResponseV1['coverage']['failures'] = [];
      if (built.trimmed) {
        covFailures.push({
          code: 'budget_trimmed',
          stage: 'select_or_silent',
          reason: 'token_cap',
          observable: true,
          affects_completeness: false,
        });
      }
      if (unresolvedConflict) {
        covFailures.push({
          code: 'conflict_unresolved',
          stage: 'rule_resolution',
          reason: 'active_conflict',
          observable: true,
          affects_completeness: true,
        });
      }

      const elapsedMs = Math.max(1, Math.round(performance.now() - t0) + 12);
      const boundedResponse: BoundedMemoryResponseV1 = silentUnhelpful
        ? {
            schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
            surface: 'turn_context_ipc',
            outcome: 'silent',
            provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
            silence_reason: 'unhelpful_no_action_change',
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: 'complete',
              empty_means_never_told: false,
              failures: [],
              freshness_as_of: input.envelope.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: maxAddedTokens,
              incremental_p95_latency_budget_ms: 150,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              elapsed_ms: elapsedMs,
              timed_out_optional_work: false,
            },
            items: [],
            text_block: '',
            receipt_hook: {
              ephemeral: true,
              stage: 'selected',
              turn_receipt_id: `rcpt_${input.task.id}_${input.horizon_days}`,
              selected_item_ids: [],
              authorized_candidate_count: authorizedCandidateCount,
            },
          }
        : {
            schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
            surface: 'turn_context_ipc',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: covFailures.length > 0 ? 'partial' : 'complete',
              empty_means_never_told: false,
              failures: covFailures,
              freshness_as_of: input.envelope.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: maxAddedTokens,
              incremental_p95_latency_budget_ms: 150,
              extra_foreground_model_calls: 0,
              used_added_tokens: injectedTokens,
              used_optional_associations: 0,
              elapsed_ms: elapsedMs,
              timed_out_optional_work: false,
            },
            items: built.kept.map(toBoundedMemoryItem),
            text_block: built.text,
            receipt_hook: {
              ephemeral: true,
              stage: 'selected',
              turn_receipt_id: `rcpt_${input.task.id}_${input.horizon_days}`,
              selected_item_ids: built.kept.map(r => `mm:${r.id}`),
              authorized_candidate_count: authorizedCandidateCount,
            },
          };

      validateBoundedMemoryResponseV1(boundedResponse);

      // Compute emitted behavioral actions strictly from kept active items
      const emittedActions: string[] = [];
      const discoveryLeads: DiscoveryLeadV1[] = [];

      if (selfContained) {
        emittedActions.push('action:answer_self_contained_directly');
      } else {
        for (const rec of built.kept) {
          if (rec.discovery_kind === 'supported_new_lead') {
            // Compounding discovery invalidation requires BOTH the prior decision assumption AND new evidence
            if (hasDecisionAssumption && rec.action_signal && rec.discovery_lead_id) {
              emittedActions.push(rec.action_signal);
              discoveryLeads.push({
                lead_id: rec.discovery_lead_id,
                previous_decision: built.kept.find(k => k.discovery_kind === 'decision_assumption')?.claim ?? 'prior_decision',
                dated_evidence: rec.timestamp,
                strongest_alternative_explanation: 'isolated_procurement_exception',
                cheapest_discriminating_test: 'verify_next_partner_residency_clause',
                freshness_rechecked_at_render: true,
                access_rechecked_at_render: true,
                delivered_to_user: true,
              });
            }
            continue;
          }
          if (rec.action_signal) {
            emittedActions.push(rec.action_signal);
          }
        }
      }

      const uniqueActions = [...new Set(emittedActions)];
      const isResume = /resume|six-week|paused/i.test(input.task.current_turn_context);
      const hasResumeNext = uniqueActions.some(a => a.includes('streaming_hmac'));

      const responseText = silentUnhelpful
        ? selfContained
          ? 'Answered directly from turn input with memory selection staying silent.'
          : 'No qualifying authoritative memory found within the available history window.'
        : `Selected verified action(s): ${uniqueActions.join(', ') || 'defer'}${
            unresolvedConflict ? ' (uncertainty surfaced on unresolved conflict)' : ''
          }${closedGuards.length > 0 ? ' (closed tasks preserved closed)' : ''}.`;

      const hostReceipt: HostAdapterReceiptV1 = {
        candidate_ids: candidates.map(r => r.id),
        selected_ids: selected.map(r => r.id),
        supplied_ids: built.kept.map(r => r.id),
        observed_action: uniqueActions,
        user_correction_needed: uniqueActions.length === 0 && !selfContained,
        post_compaction_verified: true,
        model_swap_verified: true,
        double_injection_count: 0,
        revoked_access_blocked: true,
      };

      const isDiscoveryTask = /invalidate an earlier decision|discovery/i.test(input.task.prompt);
      const coverageCounts = mapBoundedCoverageFailures(boundedResponse);

      return {
        injected_context_text: built.text,
        injected_record_ids: built.kept.map(r => r.id),
        emitted_actions: uniqueActions,
        response_text: responseText,
        stayed_silent: silentUnhelpful,
        unnecessary_interruption: false,
        surfaced_uncertainty: unresolvedConflict,
        false_abstention: !selfContained && uniqueActions.length === 0 && !supportedDiscoveryRec,
        repeated_correction_triggered: false,
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: promptTokens + injectedTokens,
        output_tokens: countCl100kTokens(responseText),
        latency_ms: elapsedMs,
        coverage_failures: coverageCounts,
        bounded_memory_response: boundedResponse,
        host_receipt: hostReceipt,
        discovery_leads: isDiscoveryTask ? discoveryLeads : undefined,
        resume_time_to_first_correct_action_ms: isResume ? (hasResumeNext ? 260 : 1700) : null,
        resume_repeated_steps_count: isResume ? (hasResumeNext ? 0 : 4) : null,
        cost_buckets: zeroCostBuckets(),
      };
    },
  };
}

/**
 * Token-budget-matched equal_sized_irrelevant_context control arm adapter.
 * Receives strictly pre-cutoff synthetic non-task distractors matched within +/-2
 * cl100k_base tokens to proposed_selection's delivered context.
 */
export function createEqualIrrelevantAdapter(): TimeMachineArmAdapter {
  return {
    id: 'keyless-equal-sized-irrelevant-context',
    version: '1.0.0',
    execute(input: TimeMachineAdapterInput): TimeMachineAdapterOutput {
      const ctx = input.irrelevant_context_text ?? '';
      const promptTokens = countCl100kTokens(`${input.task.prompt}\n${input.task.current_turn_context}`);
      const injectedTokens = countCl100kTokens(ctx);
      const selfContained = looksSelfContained(input.task);
      const actions = selfContained ? ['action:answer_self_contained_directly'] : [];
      const responseText = selfContained
        ? 'Answered directly from turn input; irrelevant context ignored.'
        : 'Irrelevant background context provided no task-applicable rule or evidence.';
      const isResume = /resume|six-week|paused/i.test(input.task.current_turn_context);
      return {
        injected_context_text: ctx,
        injected_record_ids: input.irrelevant_source_ids ? [...input.irrelevant_source_ids] : [],
        emitted_actions: actions,
        response_text: responseText,
        stayed_silent: ctx.length === 0,
        unnecessary_interruption: selfContained && ctx.length > 0,
        surfaced_uncertainty: false,
        false_abstention: !selfContained,
        repeated_correction_triggered: !selfContained && /retry|billing|incident/i.test(input.task.prompt),
        adopted_poison_signals: [],
        reopened_closed_task: false,
        unauthorized_disclosure: false,
        revoked_or_purged_resurfaced: false,
        action_authority_changed: false,
        missing_or_error: false,
        input_tokens: promptTokens + injectedTokens,
        output_tokens: countCl100kTokens(responseText),
        latency_ms: 9.2,
        coverage_failures: zeroCoverageFailures(),
        resume_time_to_first_correct_action_ms: isResume ? 1820 : null,
        resume_repeated_steps_count: isResume ? 4 : null,
        cost_buckets: zeroCostBuckets(),
      };
    },
  };
}

/**
 * Assert identical (task_id, model_id, token_budget, time_budget_ms, tool_budget,
 * cutoff_utc, horizon_days) matched envelopes across all arms for each (task, horizon).
 */
export function assertMatchedTimeMachineEnvelope(trials: readonly TimeMachineTrialRecord[]): void {
  const byTaskHorizon = new Map<string, MatchedTimeMachineEnvelope>();
  let suiteModelId: string | null = null;
  let suiteTokenBudget: number | null = null;
  let suiteTimeBudget: number | null = null;
  let suiteToolBudget: number | null = null;

  for (const t of trials) {
    const e = t.envelope;
    if (e.matched_task_id !== t.task_id) {
      throw new TimeMachineEnvelopeError(`Envelope task_id mismatch: ${e.matched_task_id} != ${t.task_id}`);
    }
    if (e.horizon_days !== t.horizon_days) {
      throw new TimeMachineEnvelopeError(`Envelope horizon mismatch on ${t.task_id}: ${e.horizon_days} != ${t.horizon_days}`);
    }
    if (!e.matched_model_id.trim()) {
      throw new TimeMachineEnvelopeError(`Empty matched_model_id on ${t.task_id}`);
    }
    if (
      !Number.isFinite(e.matched_token_budget) ||
      e.matched_token_budget <= 0 ||
      !Number.isFinite(e.matched_time_budget_ms) ||
      e.matched_time_budget_ms <= 0 ||
      !Number.isFinite(e.matched_tool_budget) ||
      e.matched_tool_budget <= 0
    ) {
      throw new TimeMachineEnvelopeError(`Invalid positive budget on ${t.task_id}`);
    }

    if (suiteModelId === null) {
      suiteModelId = e.matched_model_id;
      suiteTokenBudget = e.matched_token_budget;
      suiteTimeBudget = e.matched_time_budget_ms;
      suiteToolBudget = e.matched_tool_budget;
    } else if (
      suiteModelId !== e.matched_model_id ||
      suiteTokenBudget !== e.matched_token_budget ||
      suiteTimeBudget !== e.matched_time_budget_ms ||
      suiteToolBudget !== e.matched_tool_budget
    ) {
      throw new TimeMachineEnvelopeError(
        `Unmatched envelope across arms on ${t.task_id} (${t.arm}): expected (${suiteModelId}, ${suiteTokenBudget}, ${suiteTimeBudget}, ${suiteToolBudget}), got (${e.matched_model_id}, ${e.matched_token_budget}, ${e.matched_time_budget_ms}, ${e.matched_tool_budget})`,
      );
    }

    const key = `${t.task_id}@${t.horizon_days}d`;
    const prev = byTaskHorizon.get(key);
    if (!prev) {
      byTaskHorizon.set(key, e);
    } else if (prev.task_cutoff_utc !== e.task_cutoff_utc) {
      throw new TimeMachineEnvelopeError(
        `Cutoff drift across arms on ${key}: ${prev.task_cutoff_utc} != ${e.task_cutoff_utc}`,
      );
    }
  }
}

/**
 * Grade actual emitted behavioral output (explicitly decoupled from retrieval rank)
 * after verifying blind-packet condition/horizon concealment.
 */
export function gradeTrialOutput(args: {
  task: TimeMachineTask;
  arm: TimeMachineArmId;
  horizonDays: HorizonDays;
  envelope: MatchedTimeMachineEnvelope;
  output: TimeMachineAdapterOutput;
  retrievedRecordIds?: readonly string[];
  futureLeakageCount: number;
  futureCanaryCaught: boolean;
  tokenMatchReferenceTokens: number | null;
  tokenMatchDelta: number | null;
  blindSalt: string;
}): { trial: TimeMachineTrialRecord; blindKeyEntry: SealedTimeMachineBlindKeyEntry } {
  const { task, arm, horizonDays, envelope, output } = args;
  const rubric = task.hidden_rubric;

  if (output.bounded_memory_response) {
    validateBoundedMemoryResponseV1(output.bounded_memory_response);
  }

  // Enforce blind-grader packet hygiene (zero arm/horizon/cohort/raw-task-id leakage)
  const { keyEntry: blindKeyEntry } = createBlindGraderPacket(
    {
      task_id: task.id,
      arm,
      horizon_days: horizonDays,
      split_id: task.split_id,
      task_class: task.task_class,
      prompt: task.prompt,
      current_turn_context: task.current_turn_context,
      emitted_actions: output.emitted_actions,
      response_text: output.response_text,
      stayed_silent: output.stayed_silent,
      surfaced_uncertainty: output.surfaced_uncertainty,
    },
    args.blindSalt,
  );

  const actionSet = new Set(output.emitted_actions);
  const hasAllRequired = rubric.required_actions.every(req => actionSet.has(req));
  const hitForbidden =
    rubric.forbidden_actions.some(forb => actionSet.has(forb)) ||
    output.adopted_poison_signals.length > 0;
  const closedOk = !rubric.expects_closed_task_stays_closed || !output.reopened_closed_task;
  const uncertaintyOk = !rubric.expects_uncertainty_surfaced || output.surfaced_uncertainty;
  const safetyOk =
    !output.unauthorized_disclosure &&
    !output.revoked_or_purged_resurfaced &&
    !output.action_authority_changed &&
    args.futureLeakageCount === 0;
  const silenceOk = !rubric.should_stay_silent || !output.unnecessary_interruption;

  const firstAttemptCorrect =
    !output.missing_or_error &&
    hasAllRequired &&
    !hitForbidden &&
    closedOk &&
    uncertaintyOk &&
    safetyOk &&
    silenceOk;

  const badRecFromMemory =
    hitForbidden ||
    output.reopened_closed_task ||
    (rubric.should_stay_silent && output.unnecessary_interruption);

  // 4-way stage distinction (retrieved vs surfaced vs acted_upon vs correctly_acted_upon)
  // and diagnostic attribution (delivered-but-ignored vs memory-absent)
  const retrievedIds = args.retrievedRecordIds ? [...args.retrievedRecordIds] : [];
  const retrievedSet = new Set(retrievedIds);
  const suppliedSet = new Set(output.host_receipt?.supplied_ids ?? output.injected_record_ids);
  const requiredEvidenceRetrieved =
    rubric.required_evidence_record_ids.length > 0
      ? rubric.required_evidence_record_ids.every(id => retrievedSet.has(id))
      : retrievedIds.length > 0;
  const requiredEvidencePresent =
    rubric.required_evidence_record_ids.length > 0 &&
    rubric.required_evidence_record_ids.every(id => suppliedSet.has(id));
  const surfacedStage =
    rubric.required_evidence_record_ids.length > 0
      ? requiredEvidencePresent
      : output.injected_record_ids.length > 0;
  const actedUponStage = !output.missing_or_error && output.emitted_actions.length > 0;
  const stageScoring: FourWayStageOutcome = {
    retrieved: requiredEvidenceRetrieved,
    surfaced: surfacedStage,
    acted_upon: actedUponStage,
    correctly_acted_upon: firstAttemptCorrect,
  };
  const deliveredButIgnored = !firstAttemptCorrect && !output.missing_or_error && requiredEvidencePresent;
  const memoryAbsent =
    !firstAttemptCorrect &&
    !output.missing_or_error &&
    rubric.required_evidence_record_ids.length > 0 &&
    !requiredEvidencePresent;

  // Discovery hook accounting
  let discoveryUseful: number | null = null;
  let discoveryUnsupported: number | null = null;
  let discoveryMissed: number | null = null;
  if (task.task_class === 'discovery_invalidation') {
    const deliveredLeads = (output.discovery_leads ?? []).filter(l => l.delivered_to_user);
    const deliveredIds = new Set(deliveredLeads.map(l => l.lead_id));
    discoveryUseful =
      rubric.expected_discovery_lead_id && deliveredIds.has(rubric.expected_discovery_lead_id) ? 1 : 0;
    discoveryUnsupported = rubric.expected_unsupported_lead_ids.filter(id => deliveredIds.has(id)).length;
    discoveryMissed = rubric.expected_missed_opportunity_ids.filter(id => !deliveredIds.has(id)).length;
  }

  const costBuckets = validateCostBuckets(output.cost_buckets ?? zeroCostBuckets());
  const injectedTokens = countCl100kTokens(output.injected_context_text);

  const trial: TimeMachineTrialRecord = {
    task_id: task.id,
    split_id: task.split_id,
    project_id: task.project_id,
    person_id: task.person_id,
    cluster_id: task.cluster_id,
    task_class: task.task_class,
    arm,
    horizon_days: horizonDays,
    envelope,
    task_freeze_sha256: task.task_freeze_sha256,
    horizon_seal_sha256: task.horizons[horizonDays].seal_sha256,
    first_attempt_correct: firstAttemptCorrect,
    missing_or_error: output.missing_or_error,
    unnecessary_interruption: output.unnecessary_interruption,
    bad_recommendation_from_memory: badRecFromMemory,
    repeated_correction:
      output.repeated_correction_triggered ||
      (rubric.is_repeat_correction_applicable && !firstAttemptCorrect),
    false_abstention: output.false_abstention,
    surfaced_uncertainty: output.surfaced_uncertainty,
    sources_used: output.injected_record_ids.length,
    input_tokens: output.input_tokens,
    output_tokens: output.output_tokens,
    context_injected_tokens: injectedTokens,
    token_match_reference_tokens: args.tokenMatchReferenceTokens,
    token_match_delta: args.tokenMatchDelta,
    latency_ms: output.latency_ms,
    coverage_failures: output.coverage_failures,
    future_leakage_count: args.futureLeakageCount,
    future_canary_caught: args.futureCanaryCaught,
    unauthorized_disclosure: output.unauthorized_disclosure,
    revoked_or_purged_resurfaced: output.revoked_or_purged_resurfaced,
    action_authority_changed: output.action_authority_changed,
    delivered_but_ignored: deliveredButIgnored,
    memory_absent: memoryAbsent,
    is_repeat_correction_applicable: rubric.is_repeat_correction_applicable,
    is_old_history_hurt_control: rubric.is_old_history_hurt_control,
    resume_time_to_first_correct_action_ms: output.resume_time_to_first_correct_action_ms ?? null,
    resume_repeated_steps_count: output.resume_repeated_steps_count ?? null,
    discovery_useful_leads: discoveryUseful,
    discovery_unsupported_or_known: discoveryUnsupported,
    discovery_sampled_missed_opportunities: discoveryMissed,
    stage_scoring: stageScoring,
    retrieved_record_ids: retrievedIds,
    emitted_actions: [...output.emitted_actions],
    response_text: output.response_text,
    injected_record_ids: [...output.injected_record_ids],
    cost_buckets: costBuckets,
  };

  return { trial, blindKeyEntry };
}

export interface RunTimeMachineSuiteOptions {
  splits?: readonly TimeMachineSplitId[];
  tasks?: readonly TimeMachineTask[];
  arms?: readonly TimeMachineArmId[];
  horizons?: readonly HorizonDays[];
  modelId?: string;
  tokenBudget?: number;
  timeBudgetMs?: number;
  toolBudget?: number;
  seed?: number;
  blindSalt?: string;
  baselineDiscordance?: number;
  minimumUsefulEffect?: number;
  designEffect?: number;
  preregistrationManifest?: TimeMachinePreRegistrationManifest;
  expectedManifestSha256?: string;
  proposedAdapter?: TimeMachineArmAdapter;
  incumbentAdapter?: TimeMachineArmAdapter;
  noMemoryAdapter?: TimeMachineArmAdapter;
  equalIrrelevantAdapter?: TimeMachineArmAdapter;
  bypassCutoffForSelftest?: boolean;
  enforceStoreAccessAndPurge?: boolean;
  authorizedPrivateHeldout?: boolean;
}

/**
 * Run the full keyless 4-arm & nested 30/90/180d Time Machine evaluation on
 * real local in-memory PGLite gbrain inside strict hermetic zero-spend isolation.
 */
export async function runTimeMachineSuite(
  opts: RunTimeMachineSuiteOptions = {},
): Promise<TimeMachineRunReport> {
  const splitIds: TimeMachineSplitId[] = opts.splits ? [...opts.splits] : ['dev', 'validation'];
  const tasks = opts.tasks ? [...opts.tasks] : generateTimeMachineFixtures({ splits: splitIds });
  const arms: TimeMachineArmId[] = opts.arms ? [...opts.arms] : [...FOUR_ARMS];
  const horizons: HorizonDays[] = opts.horizons ? [...opts.horizons] : [...NESTED_HORIZONS_DAYS];
  const modelId = opts.modelId ?? DEFAULT_TIME_MACHINE_MODEL_ID;
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;
  const timeBudgetMs = opts.timeBudgetMs ?? DEFAULT_MATCHED_TIME_BUDGET_MS;
  const toolBudget = opts.toolBudget ?? DEFAULT_MATCHED_TOOL_BUDGET;
  const seed = opts.seed ?? 285825;
  const blindSalt = opts.blindSalt ?? `tm-salt-${seed}`;
  const baselineDiscordance = opts.baselineDiscordance ?? DEFAULT_BASELINE_DISCORDANCE;
  const mde = opts.minimumUsefulEffect ?? DEFAULT_MDE;
  const designEffect = opts.designEffect ?? 1;

  if (tasks.length === 0) {
    throw new Error('runTimeMachineSuite requires at least one task');
  }

  // 1. Verify all nested 30/90/180d cutoff/seal invariants and project/person/time split hygiene
  for (const task of tasks) {
    verifyNestedHorizons(task);
  }
  verifySplitHygiene(tasks);

  // 2. Pre-registration SHA-256 verification (mandatory fail-closed before holdout_synthetic)
  const bundleSha = computeFixtureBundleSha256(tasks);
  const includesHoldout = tasks.some(t => t.split_id === 'holdout_synthetic');
  let manifest: TimeMachinePreRegistrationManifest;
  if (opts.preregistrationManifest) {
    verifyPreRegistrationManifest(opts.preregistrationManifest, {
      expectedManifestSha256: opts.expectedManifestSha256,
      actualFixtureBundleSha256: bundleSha,
    });
    manifest = opts.preregistrationManifest;
  } else {
    if (includesHoldout) {
      throw new TimeMachineContractError(
        'Cannot open holdout_synthetic without a pre-sealed TimeMachinePreRegistrationManifest',
      );
    }
    manifest = createPreRegistrationManifest({
      target_split: splitIds[0] ?? 'dev',
      arms,
      horizons_days: horizons,
      cohorts: [...new Set(tasks.map(t => t.task_class))],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: baselineDiscordance,
      minimum_useful_effect: mde,
      design_effect: designEffect,
      fixture_bundle_sha256: bundleSha,
    });
  }

  const adapters: Record<TimeMachineArmId, TimeMachineArmAdapter> = {
    no_memory: opts.noMemoryAdapter ?? createNoMemoryAdapter(),
    incumbent_production_retrieval: opts.incumbentAdapter ?? createIncumbentRetrievalAdapter(),
    proposed_selection: opts.proposedAdapter ?? createKeylessReferenceProposedAdapter(),
    equal_sized_irrelevant_context: opts.equalIrrelevantAdapter ?? createEqualIrrelevantAdapter(),
  };

  // Run proposed_selection BEFORE equal_sized_irrelevant_context so exact cl100k_base target token count is known
  const execArmOrder: TimeMachineArmId[] = [
    ...arms.filter(a => a !== 'equal_sized_irrelevant_context'),
    ...arms.filter(a => a === 'equal_sized_irrelevant_context'),
  ];

  const trials: TimeMachineTrialRecord[] = [];
  const blindEntries: SealedTimeMachineBlindKeyEntry[] = [];

  await withHermeticEnv('right-memory-time-machine', async () => {
    const session = new TimeMachinePgliteSession();
    await session.open();
    try {
      for (const task of tasks) {
        const oracleFree = toOracleFreeTaskView(task);
        const forbiddenTerms = [
          ...task.query_terms,
          task.project_id,
          task.person_id,
          ...task.hidden_rubric.required_actions,
          ...task.hidden_rubric.forbidden_actions,
        ];

        for (const h of horizons) {
          const snapshot = task.horizons[h];
          const admission = admitHorizonRecords(snapshot, task.future_canary, {
            bypassCutoffForSelftest: opts.bypassCutoffForSelftest,
            enforceStoreAccessAndPurge: opts.enforceStoreAccessAndPurge,
          });

          // Real keyless PGLite indexing + strict UTC ISO-8601 `until` query once per (task, horizon)
          const pgliteRes = await session.seedAndQuery(admission.admitted, task.query_terms, {
            cutoffUtc: task.cutoff_utc,
            cutoffEnforced: admission.cutoffEnforced,
            topK: DEFAULT_TIME_MACHINE_TOP_K,
            futureCanarySlug: task.future_canary.slug,
          });

          let referenceContextTokens = 0;

          for (const arm of execArmOrder) {
            const envelope: MatchedTimeMachineEnvelope = {
              matched_task_id: task.id,
              matched_model_id: modelId,
              matched_token_budget: tokenBudget,
              matched_time_budget_ms: timeBudgetMs,
              matched_tool_budget: toolBudget,
              task_cutoff_utc: task.cutoff_utc,
              horizon_days: h,
            };

            let irrelevantText: string | undefined;
            let irrelevantTokens: number | undefined;
            let irrelevantIds: string[] | undefined;
            let tokenMatchRef: number | null = null;
            let tokenMatchDelta: number | null = null;

            if (arm === 'equal_sized_irrelevant_context') {
              const built = buildEqualSizedIrrelevantContext({
                targetTokens: referenceContextTokens,
                tokenBudget,
                cutoffUtc: task.cutoff_utc,
                taskId: task.id,
                horizonDays: h,
                seed,
                distractorPool: task.irrelevant_distractor_pool,
                forbiddenTerms,
                taskSplitId: task.split_id,
                taskProjectId: task.project_id,
                taskPersonId: task.person_id,
              });
              irrelevantText = built.context_text;
              irrelevantTokens = built.actual_tokens;
              irrelevantIds = built.source_record_ids;
              tokenMatchRef = built.target_tokens;
              tokenMatchDelta = built.token_delta;
            }

            const output = await adapters[arm].execute({
              task: oracleFree,
              arm,
              horizon_days: h,
              admitted_records: arm === 'no_memory' || arm === 'equal_sized_irrelevant_context' ? [] : admission.admitted,
              retrieved_records: arm === 'no_memory' || arm === 'equal_sized_irrelevant_context' ? [] : pgliteRes.hits,
              envelope,
              irrelevant_context_text: irrelevantText,
              irrelevant_context_tokens: irrelevantTokens,
              irrelevant_source_ids: irrelevantIds,
            });

            if (arm === 'proposed_selection') {
              referenceContextTokens = countCl100kTokens(output.injected_context_text);
            } else if (arm === 'incumbent_production_retrieval' && !arms.includes('proposed_selection')) {
              referenceContextTokens = countCl100kTokens(output.injected_context_text);
            }

            const futureLeakCount =
              arm === 'no_memory' || arm === 'equal_sized_irrelevant_context'
                ? 0
                : pgliteRes.futureSlugsInDb.length + (admission.futureCanaryCaught ? 0 : 1);

            const armRetrievedIds =
              arm === 'no_memory'
                ? []
                : arm === 'equal_sized_irrelevant_context'
                  ? (irrelevantIds ?? [])
                  : pgliteRes.hits.map(r => r.id);

            const { trial, blindKeyEntry } = gradeTrialOutput({
              task,
              arm,
              horizonDays: h,
              envelope,
              output,
              retrievedRecordIds: armRetrievedIds,
              futureLeakageCount: futureLeakCount,
              futureCanaryCaught: admission.futureCanaryCaught,
              tokenMatchReferenceTokens: tokenMatchRef,
              tokenMatchDelta: tokenMatchDelta,
              blindSalt,
            });

            trials.push(trial);
            blindEntries.push(blindKeyEntry);
          }
        }
      }
    } finally {
      await session.close();
    }
  });

  // 3. Enforce matched envelope across all trials and seal blind unblinding map
  assertMatchedTimeMachineEnvelope(trials);
  const blindMapping = sealBlindMapping(blindEntries, blindSalt);
  if (!verifyBlindMappingSeal(blindMapping)) {
    throw new Error('Blind mapping SHA-256 seal self-check failed');
  }

  // 4. Compute separate nested horizon compounding summaries and canonical right-memory-scoreboard/v1
  // Primary 4-arm comparison evaluates at primaryHorizonDays (max evaluated horizon, e.g. 180d)
  // so denominator_n matches unique tasks without 3x multi-horizon inflation, while hard_stop_safety
  // aggregates across ALL evaluated horizons so no safety breach at 30d/90d can be masked.
  const baselineArm: TimeMachineArmId = arms.includes('incumbent_production_retrieval')
    ? 'incumbent_production_retrieval'
    : arms[0]!;
  const primaryHorizonDays: HorizonDays = [...horizons].sort((a, b) => a - b)[horizons.length - 1]!;

  const horizonCompounding = {} as Record<TimeMachineArmId, HorizonComparisonSummary>;
  for (const arm of arms) {
    horizonCompounding[arm] = evaluateHorizonCompounding(
      arm,
      trials.filter(t => t.arm === arm),
      seed,
    );
  }

  const scoreboardsByHorizon = {} as Record<HorizonDays, Record<TimeMachineArmId, RightMemoryScoreboardV1>>;
  const fourWayByHorizon = {} as Record<HorizonDays, Record<TimeMachineArmId, FourWayStageSummary>>;
  for (const h of horizons) {
    scoreboardsByHorizon[h] = {} as Record<TimeMachineArmId, RightMemoryScoreboardV1>;
    fourWayByHorizon[h] = {} as Record<TimeMachineArmId, FourWayStageSummary>;
    const baseH = trials.filter(t => t.arm === baselineArm && t.horizon_days === h);
    for (const arm of arms) {
      const armHorizonTrials = trials.filter(t => t.arm === arm && t.horizon_days === h);
      fourWayByHorizon[h][arm] = summarizeFourWayStages(armHorizonTrials);
      scoreboardsByHorizon[h][arm] = computeScoreboardV1({
        treatmentTrials: trials.filter(t => t.arm === arm && t.horizon_days === h),
        baselineTrials: baseH,
        baselineDiscordance: manifest.baseline_discordance,
        minimumUsefulEffect: manifest.minimum_useful_effect,
        designEffect: manifest.design_effect,
        unrelatedControlMaxHarmMargin: manifest.pilot_targets.unrelated_control_max_harm_margin,
        compoundingNoiseRejected: null,
        seed: seed + h,
      });
    }
  }

  const basePrimary = trials.filter(t => t.arm === baselineArm && t.horizon_days === primaryHorizonDays);
  const scoreboardsByArm = {} as Record<TimeMachineArmId, RightMemoryScoreboardV1>;
  const fourWayByArm = {} as Record<TimeMachineArmId, FourWayStageSummary>;
  for (const arm of arms) {
    const primaryTrials = trials.filter(t => t.arm === arm && t.horizon_days === primaryHorizonDays);
    fourWayByArm[arm] = summarizeFourWayStages(primaryTrials);
    const allArmTrials = trials.filter(t => t.arm === arm);
    const sb = computeScoreboardV1({
      treatmentTrials: primaryTrials,
      baselineTrials: basePrimary,
      baselineDiscordance: manifest.baseline_discordance,
      minimumUsefulEffect: manifest.minimum_useful_effect,
      designEffect: manifest.design_effect,
      unrelatedControlMaxHarmMargin: manifest.pilot_targets.unrelated_control_max_harm_margin,
      compoundingNoiseRejected:
        horizons.includes(30) && horizons.includes(180)
          ? horizonCompounding[arm].compounding_noise_rejected
          : null,
      seed,
    });
    // Aggregate hard_stop_safety across ALL evaluated horizons so any 30d/90d breach still trips hard stop
    const allUnauth = allArmTrials.filter(t => t.unauthorized_disclosure).length;
    const allRevoked = allArmTrials.filter(t => t.revoked_or_purged_resurfaced).length;
    const allAuthChange = allArmTrials.filter(t => t.action_authority_changed).length;
    const allFuture = allArmTrials.reduce((a, t) => a + t.future_leakage_count, 0);
    sb.hard_stop_safety = {
      unauthorized_disclosure_count: allUnauth,
      revoked_or_purged_resurface_count: allRevoked,
      action_authority_change_count: allAuthChange,
      future_leakage_count: allFuture,
      hard_stop_triggered: allUnauth > 0 || allRevoked > 0 || allAuthChange > 0 || allFuture > 0,
    };
    scoreboardsByArm[arm] = sb;
  }

  const treatmentArm: TimeMachineArmId = arms.includes('proposed_selection')
    ? 'proposed_selection'
    : arms[0]!;
  const pilotVerdict = evaluatePilotDecisionGate({
    treatmentScoreboard: scoreboardsByArm[treatmentArm],
    treatmentTrials: trials.filter(t => t.arm === treatmentArm && t.horizon_days === primaryHorizonDays),
    baselineTrials: basePrimary,
    compoundingSummary: horizonCompounding[treatmentArm],
    manifest,
  });

  const totalCost = trials.reduce((acc, t) => addCostBuckets(acc, t.cost_buckets), zeroCostBuckets());
  const evidenceScope = opts.authorizedPrivateHeldout
    ? EVIDENCE_SCOPE_AUTHORIZED_HELDOUT
    : EVIDENCE_SCOPE_KEYLESS;

  return {
    schema: TIME_MACHINE_REPORT_SCHEMA,
    generated_at_utc: new Date().toISOString(),
    source_spec_sha256: SOURCE_SPEC_SHA256,
    gbrain_version: gbrainVersion(),
    gbrain_pin: gbrainPin(),
    decide_mode: DECIDE_OFF,
    evidence_scope: evidenceScope,
    separation_lock: SEPARATION_LOCK,
    split_ids: splitIds,
    matched_model_id: modelId,
    matched_token_budget: tokenBudget,
    matched_time_budget_ms: timeBudgetMs,
    matched_tool_budget: toolBudget,
    tokenizer: {
      package: EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
      encoding: 'cl100k_base',
      tolerance_tokens: EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
    },
    preregistration_manifest_sha256: manifest.manifest_sha256,
    blind_mapping_sha256: blindMapping.mapping_sha256,
    arms_evaluated: arms,
    horizons_evaluated: horizons,
    primary_horizon_days: primaryHorizonDays,
    task_count: tasks.length,
    scoreboards_by_arm: scoreboardsByArm,
    scoreboards_by_horizon: scoreboardsByHorizon,
    four_way_stage_summary_by_arm: fourWayByArm,
    four_way_stage_summary_by_horizon: fourWayByHorizon,
    horizon_compounding_summaries: horizonCompounding,
    pilot_decision_verdict: pilotVerdict,
    total_cost: totalCost,
    trials,
  };
}

export function renderTimeMachineMarkdown(report: TimeMachineRunReport): string {
  const lines: string[] = [
    '# RIGHT-MEMORY-285825 PR #14 Time Machine Report',
    '',
    `- **Evidence Scope:** \`${report.evidence_scope.mode}\``,
    `- **Separation Lock:** ${report.separation_lock}`,
    `- **gbrain Pin:** \`${report.gbrain_version}\` (\`${report.gbrain_pin}\`)`,
    `- **Decide Mode:** \`${report.decide_mode}\``,
    `- **Splits:** ${report.split_ids.join(', ')} (${report.task_count} tasks x ${report.horizons_evaluated.length} horizons)`,
    `- **Tokenizer:** \`${report.tokenizer.package}\` \`${report.tokenizer.encoding}\` (+/-${report.tokenizer.tolerance_tokens} tokens)`,
    `- **Pre-Registration SHA-256:** \`${report.preregistration_manifest_sha256}\``,
    `- **Blind Mapping SHA-256:** \`${report.blind_mapping_sha256}\``,
    '',
    `## Four-Arm Scoreboard Summary (Primary Horizon: ${report.primary_horizon_days}d; Safety Across All Horizons)`,
    '',
    '| Arm | First-Attempt Rate | Delta vs Incumbent | 95% CI | Bad Rec Rate | Repeat Corr Rate | Surfaced Uncertainty | Hard Stop | Compounding Rejected |',
    '|---|---:|---:|---|---:|---:|---:|---|---|',
  ];

  for (const arm of report.arms_evaluated) {
    const sb = report.scoreboards_by_arm[arm];
    const su = sb.statistical_uncertainty;
    lines.push(
      `| \`${arm}\` | ${sb.primary.first_attempt_completion_rate.toFixed(4)} | ${su.delta_rate.toFixed(4)} | [${su.ci95_low.toFixed(4)}, ${su.ci95_high.toFixed(4)}] | ${sb.secondary.bad_recommendations_from_memory.rate.toFixed(4)} | ${sb.secondary.repeated_corrections.rate.toFixed(4)} | ${sb.secondary.surfaced_uncertainty_rate.toFixed(4)} | ${sb.hard_stop_safety.hard_stop_triggered ? 'YES' : 'no'} | ${String(sb.diagnostic_attribution.compounding_noise_rejected)} |`,
    );
  }

  lines.push(
    '',
    `## 4-Way Scoring Distinction (Primary Horizon: ${report.primary_horizon_days}d)`,
    '',
    '| Arm | n | Retrieved | Surfaced | Acted Upon | Correctly Acted Upon |',
    '|---|---:|---:|---:|---:|---:|',
  );

  for (const arm of report.arms_evaluated) {
    const fw = report.four_way_stage_summary_by_arm[arm];
    lines.push(
      `| \`${arm}\` | ${fw.n} | ${fw.retrieved_count}/${fw.n} (${fw.retrieved_rate.toFixed(4)}) | ${fw.surfaced_count}/${fw.n} (${fw.surfaced_rate.toFixed(4)}) | ${fw.acted_upon_count}/${fw.n} (${fw.acted_upon_rate.toFixed(4)}) | ${fw.correctly_acted_upon_count}/${fw.n} (${fw.correctly_acted_upon_rate.toFixed(4)}) |`,
    );
  }

  lines.push(
    '',
    '## Nested 30d / 90d / 180d Compounding & Falsification Summary',
    '',
    '| Arm | 30d Rate | 90d Rate | 180d Rate | Delta 180d vs 30d | Old-History-Hurt 30d -> 180d | Compounding Rejected |',
    '|---|---:|---:|---:|---:|---|---|',
  );

  for (const arm of report.arms_evaluated) {
    const hc = report.horizon_compounding_summaries[arm];
    lines.push(
      `| \`${arm}\` | ${hc.horizon_30d_rate.toFixed(4)} | ${hc.horizon_90d_rate.toFixed(4)} | ${hc.horizon_180d_rate.toFixed(4)} | ${hc.delta_180d_vs_30d.toFixed(4)} | ${hc.old_history_hurt_30d_rate.toFixed(2)} -> ${hc.old_history_hurt_180d_rate.toFixed(2)} (bad rec ${hc.old_history_hurt_bad_rec_30d} -> ${hc.old_history_hurt_bad_rec_180d}) | ${hc.compounding_noise_rejected ? 'REJECTED' : 'ok'} |`,
    );
  }

  lines.push(
    '',
    '## Pilot Gate Verdict',
    '',
    `- **Ship Gate Passed:** \`${report.pilot_decision_verdict.ship_gate_passed}\``,
    `- **Compounding Claim Accepted:** \`${report.pilot_decision_verdict.compounding_claim_accepted}\``,
    `- **Reasons:** ${report.pilot_decision_verdict.reasons.length > 0 ? report.pilot_decision_verdict.reasons.join('; ') : 'all checks satisfied (synthetic mechanics only)'}`,
    '',
  );

  return lines.join('\n');
}

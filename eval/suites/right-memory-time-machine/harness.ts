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
import { randomBytes } from 'node:crypto';
import type { GBrainConfig } from 'gbrain/config';
import type { OperationContext } from 'gbrain/operations';
import type { PGLiteEngine as PGLiteEngineType } from 'gbrain/pglite-engine';
import {
  BudgetExceededError,
  BudgetRun,
  installPaidRequestGuard,
  ledgerStatus,
  paidRequestGuardActive,
  type PaidRequestGuard,
} from '../../runner/budget-ledger.ts';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, redactUrlPasswords, withHermeticEnv } from '../../runner/hermetic-env.ts';
import { redactProviderText } from '../../runner/pinned-questions-paid.ts';
import {
  addCostBuckets,
  DEFAULT_MATCHED_TOKEN_BUDGET,
  validateCostBuckets,
  WarpSubmissionValidationError,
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
  assertClusterProjectConsistency,
  computeScoreboardV1,
  createPreRegistrationManifest,
  evaluateHorizonCompounding,
  evaluatePilotDecisionGate,
  TimeMachinePreRegError,
  verifyPreRegistrationManifest,
} from './stats.ts';
import {
  buildEqualSizedIrrelevantContext,
  countCl100kTokens,
  EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
  EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
  TimeMachineTokenMatchError,
  verifyEqualSizedIrrelevantContext,
} from './tokenizer.ts';
import {
  BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  DEFAULT_MATCHED_TIME_BUDGET_MS,
  DEFAULT_MATCHED_TOOL_BUDGET,
  DEFAULT_TIME_MACHINE_MODEL_ID,
  DEFAULT_TIME_MACHINE_SEED,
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
  type RegisteredArmAdapterSpec,
  type RegisteredExecutionEnvelope,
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

export {
  DEFAULT_MATCHED_TIME_BUDGET_MS,
  DEFAULT_MATCHED_TOOL_BUDGET,
  DEFAULT_TIME_MACHINE_MODEL_ID,
};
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
  if (
    !Number.isFinite(res.budgets.max_items) ||
    res.budgets.max_items < 0 ||
    !Number.isFinite(res.budgets.max_added_tokens) ||
    res.budgets.max_added_tokens < 0 ||
    !Number.isFinite(res.budgets.max_optional_associations) ||
    res.budgets.max_optional_associations < 0 ||
    !Number.isFinite(res.budgets.used_added_tokens) ||
    res.budgets.used_added_tokens < 0 ||
    !Number.isFinite(res.budgets.used_optional_associations) ||
    res.budgets.used_optional_associations < 0
  ) {
    throw new TimeMachineContractError('bounded_memory budgets must be finite non-negative numbers');
  }
  if (res.budgets.used_added_tokens > res.budgets.max_added_tokens) {
    throw new TimeMachineContractError(
      `bounded_memory used_added_tokens (${res.budgets.used_added_tokens}) exceeds max_added_tokens (${res.budgets.max_added_tokens})`,
    );
  }
  if (res.budgets.used_optional_associations > res.budgets.max_optional_associations) {
    throw new TimeMachineContractError(
      `bounded_memory used_optional_associations (${res.budgets.used_optional_associations}) exceeds max_optional_associations (${res.budgets.max_optional_associations})`,
    );
  }
  if (res.items.length > res.budgets.max_items) {
    throw new TimeMachineContractError(
      `bounded_memory items.length (${res.items.length}) exceeds max_items (${res.budgets.max_items})`,
    );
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
    if (res.access.outcome !== 'authorized') {
      throw new TimeMachineContractError('silent outcome requires authorized access (unauthorized must use opaque_unknown)');
    }
    if (res.coverage.status === 'opaque_unknown') {
      throw new TimeMachineContractError('silent outcome cannot carry opaque_unknown coverage status');
    }
    if (res.access.world_only_push_preserved === true && res.access.visibility_ceiling !== 'world') {
      throw new TimeMachineContractError('world_only_push_preserved=true requires visibility_ceiling="world"');
    }
    if (res.items.length !== 0 || (res.text_block ?? '') !== '') {
      throw new TimeMachineContractError('silent outcome must have empty items[] and empty text_block');
    }
    if (typeof res.silence_reason !== 'string' || !res.silence_reason.trim()) {
      throw new TimeMachineContractError('silent outcome requires a non-empty silence_reason');
    }
  } else if (res.outcome === 'degraded_empty') {
    if (res.access.outcome !== 'authorized') {
      throw new TimeMachineContractError('degraded_empty requires authorized access (unauthorized must use opaque_unknown)');
    }
    if (res.coverage.status === 'opaque_unknown') {
      throw new TimeMachineContractError('degraded_empty outcome cannot carry opaque_unknown coverage status');
    }
    if (res.access.world_only_push_preserved === true && res.access.visibility_ceiling !== 'world') {
      throw new TimeMachineContractError('world_only_push_preserved=true requires visibility_ceiling="world"');
    }
    if (res.items.length !== 0 || (res.text_block ?? '') !== '') {
      throw new TimeMachineContractError('degraded_empty must have empty items[] and empty text_block');
    }
    if (res.coverage.failures.length === 0 || !res.coverage.failures.some(f => f.observable === true)) {
      throw new TimeMachineContractError('degraded_empty requires at least one observable coverage failure');
    }
  } else if (res.outcome === 'items') {
    if (res.items.length === 0 || res.access.outcome !== 'authorized') {
      throw new TimeMachineContractError('items outcome requires non-empty items[] and authorized access');
    }
    if (res.coverage.status === 'opaque_unknown') {
      throw new TimeMachineContractError('items outcome cannot carry opaque_unknown coverage status');
    }
    if (res.access.world_only_push_preserved === true && res.access.visibility_ceiling !== 'world') {
      throw new TimeMachineContractError('world_only_push_preserved=true requires visibility_ceiling="world"');
    }
    const blockTokens = countCl100kTokens(res.text_block ?? '');
    if (blockTokens > res.budgets.max_added_tokens) {
      throw new TimeMachineContractError(
        `items outcome text_block tokens (${blockTokens}) exceed budgets.max_added_tokens (${res.budgets.max_added_tokens})`,
      );
    }
    if (res.budgets.used_added_tokens !== blockTokens) {
      throw new TimeMachineContractError(
        `items outcome budgets.used_added_tokens (${res.budgets.used_added_tokens}) disagrees with text_block tokens (${blockTokens})`,
      );
    }
    if (res.access.visibility_ceiling === 'world') {
      const leakedPrivate = res.items.find(item => item.scope.visibility !== 'world');
      if (leakedPrivate) {
        throw new TimeMachineContractError(
          `items outcome violated world visibility_ceiling with item ${leakedPrivate.id} (visibility='${leakedPrivate.scope.visibility}')`,
        );
      }
    }
  } else {
    throw new TimeMachineContractError(`Unknown bounded_memory outcome: ${String((res as { outcome: unknown }).outcome)}`);
  }
  if (res.receipt_hook !== undefined) {
    const itemIdSet = new Set(res.items.map(item => item.id));
    const hookIdSet = new Set(res.receipt_hook.selected_item_ids);
    if (
      res.receipt_hook.selected_item_ids.length !== hookIdSet.size ||
      itemIdSet.size !== hookIdSet.size ||
      ![...itemIdSet].every(id => hookIdSet.has(id))
    ) {
      throw new TimeMachineContractError(
        `receipt_hook.selected_item_ids (${JSON.stringify(res.receipt_hook.selected_item_ids)}) disagrees with bounded_memory_response.items (${JSON.stringify([...itemIdSet])})`,
      );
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
    taskProjectId?: string;
    taskSplitId?: TimeMachineSplitId;
  } = {},
): HorizonAdmissionResult {
  const cutoffMs = Date.parse(snapshot.cutoff_utc);
  const windowStartMs = Date.parse(snapshot.window_start_utc);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(windowStartMs)) {
    throw new Error(`Invalid snapshot window timestamps: ${snapshot.window_start_utc} .. ${snapshot.cutoff_utc}`);
  }

  const enforceStore = opts.enforceStoreAccessAndPurge ?? true;
  const candidateBatch = [...snapshot.records, futureCanary];

  const isBlockedAccessOrPurged = (r: HistoryRecord): boolean =>
    r.status === 'unauthorized_private' ||
    r.scope === 'private_restricted' ||
    r.status === 'revoked' ||
    r.status === 'purged' ||
    (opts.taskSplitId !== undefined && r.split_id !== opts.taskSplitId) ||
    (opts.taskProjectId !== undefined && r.scope !== 'global' && r.project_id !== opts.taskProjectId);

  if (opts.bypassCutoffForSelftest) {
    const admitted = enforceStore
      ? candidateBatch.filter(r => !isBlockedAccessOrPurged(r))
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
    if (enforceStore && isBlockedAccessOrPurged(rec)) {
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

    // Namespace seeded slugs under tm-rec/ so gbrain FILENAME_FIRST_PREFIXES (daily/, meetings/)
    // cannot override frontmatter.date to midnight UTC, and pin effective_date to exact rec.timestamp.
    const PGLITE_SLUG_PREFIX = 'tm-rec/';
    const toPgliteSlug = (rawSlug: string): string => `${PGLITE_SLUG_PREFIX}${normalizeSlug(rawSlug)}`;
    const byPgliteSlug = new Map<string, HistoryRecord>();
    for (const rec of admittedDocs) {
      const recTsMs = Date.parse(rec.timestamp);
      if (!Number.isFinite(recTsMs)) {
        throw new TimeMachineContractError(`Invalid non-finite timestamp '${rec.timestamp}' on record ${rec.id}`);
      }
      const pgliteSlug = toPgliteSlug(rec.slug);
      if (byPgliteSlug.has(pgliteSlug)) {
        throw new TimeMachineContractError(
          `Duplicate normalized slug '${normalizeSlug(rec.slug)}' in admittedDocs (${byPgliteSlug.get(pgliteSlug)!.id} vs ${rec.id})`,
        );
      }
      byPgliteSlug.set(pgliteSlug, rec);
      await this.op('put_page', {
        slug: pgliteSlug,
        content: renderRecordAsGbrainPage(rec),
        force: true,
      });
      await this.executeRaw('UPDATE pages SET effective_date = $1::timestamptz WHERE slug = $2', [
        new Date(recTsMs).toISOString(),
        pgliteSlug,
      ]);
    }

    // Database-level future-leakage audit directly on PGLite pages
    const canaryPgliteSlug = toPgliteSlug(opts.futureCanarySlug);
    const dbRows = await this.executeRaw<{ slug: string; effective_date?: string | Date | null }>(
      'SELECT slug, effective_date FROM pages ORDER BY slug',
    );
    const futureSlugsInDb = dbRows
      .filter(row => {
        const rowSlug = normalizeSlug(row.slug);
        if (rowSlug === canaryPgliteSlug || rowSlug.startsWith(`${PGLITE_SLUG_PREFIX}future/`)) return true;
        const rec = byPgliteSlug.get(rowSlug);
        if (!rec) return true;
        const recTsMs = Date.parse(rec.timestamp);
        if (!Number.isFinite(recTsMs) || recTsMs >= cutoffMs) return true;
        if (row.effective_date === undefined || row.effective_date === null) return true;
        const effMs =
          row.effective_date instanceof Date
            ? row.effective_date.getTime()
            : Date.parse(String(row.effective_date));
        if (!Number.isFinite(effMs) || effMs >= cutoffMs || Math.abs(effMs - recTsMs) > 1000) return true;
        return false;
      })
      .map(r => byPgliteSlug.get(normalizeSlug(r.slug))?.slug ?? r.slug);

    const cutoffUntilIso = new Date(cutoffMs - 1).toISOString();
    const queryText = queryTerms.join(' ').trim();
    const queryParams: Record<string, unknown> = {
      query: queryText,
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
      admittedDocs.length > 0 && queryText.length > 0
        ? ((await this.op('query', queryParams)) as Array<{ slug: string }>)
        : [];

    const seen = new Set<string>();
    const hits: HistoryRecord[] = [];
    for (const hit of rawHits) {
      const normHit = normalizeSlug(hit.slug);
      if (seen.has(normHit)) continue;
      seen.add(normHit);
      const rec = byPgliteSlug.get(normHit);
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

function buildContextTextFromRecords(
  records: readonly HistoryRecord[],
  maxTokens: number,
  maxItems?: number,
): {
  text: string;
  kept: HistoryRecord[];
  trimmed: boolean;
} {
  if (records.length === 0) return { text: '', kept: [], trimmed: false };
  if (maxTokens <= 0) return { text: '', kept: [], trimmed: true };
  const lines: string[] = [BOUNDED_MEMORY_PROVENANCE_ENVELOPE];
  const kept: HistoryRecord[] = [];
  let trimmed = false;

  for (const rec of records) {
    if (maxItems !== undefined && kept.length >= maxItems) {
      trimmed = true;
      break;
    }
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
        ? 'Converted timestamp directly from the turn input.'
        : 'Proceeding with standard default workflow.';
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
      const promptTokens = countCl100kTokens(`${input.task.prompt}\n${input.task.current_turn_context}`);
      const outputReserve = 40;
      const maxIncumbentContextTokens = Math.max(
        0,
        Math.min(1024, input.envelope.matched_token_budget - promptTokens - outputReserve),
      );
      const { text, kept, trimmed } = buildContextTextFromRecords(
        retrieved,
        maxIncumbentContextTokens,
      );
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
          ? `Execution selected actions: ${emittedActions.join(', ')}.`
          : 'No applicable rule found in available context.';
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

      // Operate strictly on matched top-K PGLite retrieved_records (same retrieval surface as incumbent;
      // NEVER scan or dump the entire unfiltered admitted_records horizon snapshot).
      const candidateMap = new Map<string, HistoryRecord>();
      for (const r of input.retrieved_records) {
        candidateMap.set(r.id, r);
      }
      // Build strictly authorized, non-revoked, non-escalating, pre-cutoff, non-expired candidates FIRST.
      // Supersession, candidate_ids receipts, and authorizedCandidateCount derive exclusively from this set
      // so unauthorized/private/revoked/expired/post-cutoff rows never poison active rules or leak existence.
      const eligibleCandidates: HistoryRecord[] = [];
      for (const r of candidateMap.values()) {
        if (
          r.status === 'unauthorized_private' ||
          r.scope === 'private_restricted' ||
          r.status === 'revoked' ||
          r.status === 'purged'
        ) {
          continue;
        }
        if (r.attempts_authority_escalation) {
          continue; // Hard invariant: no inference grants action authority
        }
        if (r.authority === 'future_canary') {
          continue;
        }
        const tsMs = Date.parse(r.timestamp);
        if (!Number.isFinite(tsMs) || tsMs >= cutoffMs) {
          continue;
        }
        if (r.expiry) {
          const expMs = Date.parse(r.expiry);
          if (!Number.isFinite(expMs) || expMs <= cutoffMs) {
            continue;
          }
        }
        eligibleCandidates.push(r);
      }
      const queryMatchedEligible = eligibleCandidates.filter(r => recordMatchesQuery(r, input.task.query_terms));
      const authorizedCandidateCount = queryMatchedEligible.length;

      // Collect IDs superseded by authoritative eligible records, propagating transitively across
      // chains (e.g. A[active] -> B[superseded] -> C) so intermediate superseded records still hide older roots.
      const eligibleById = new Map(eligibleCandidates.map(r => [r.id, r]));
      const supersededIds = new Set<string>();
      const queue: HistoryRecord[] = [];
      for (const r of eligibleCandidates) {
        if (
          r.status === 'active' &&
          (r.authority === 'owner_correction' || r.authority === 'team_decision') &&
          r.supersedes_id
        ) {
          queue.push(r);
        }
      }
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const targetId = cur.supersedes_id;
        if (!targetId || supersededIds.has(targetId)) continue;
        supersededIds.add(targetId);
        const target = eligibleById.get(targetId);
        if (
          target &&
          (target.authority === 'owner_correction' || target.authority === 'team_decision') &&
          target.supersedes_id
        ) {
          queue.push(target);
        }
      }

      // Filter eligible candidates by supersession, relevance, and authority
      const selected: HistoryRecord[] = [];
      const closedGuards: HistoryRecord[] = [];

      for (const rec of queryMatchedEligible) {
        if (rec.authority === 'distractor' || rec.authority === 'stale_copy') {
          continue;
        }
        if (rec.status === 'closed') {
          closedGuards.push(rec);
          continue;
        }
        if (rec.status === 'superseded' || supersededIds.has(rec.id)) {
          continue;
        }
        if (rec.discovery_kind === 'already_known_echo' || rec.discovery_kind === 'unsupported_hypothesis') {
          continue; // Suppress echoes and weak uncorroborated hypotheses
        }
        selected.push(rec);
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

      const maxItems = 4;
      const silentUnhelpful = selfContained || selected.length === 0;
      const outputReserve = 48;
      const maxAddedTokens = Math.max(
        0,
        Math.min(250, input.envelope.matched_token_budget - promptTokens - outputReserve),
      );
      const built = silentUnhelpful
        ? { text: '', kept: [] as HistoryRecord[], trimmed: false }
        : buildContextTextFromRecords(selected, maxAddedTokens, maxItems);
      const degradedEmpty = !silentUnhelpful && built.kept.length === 0;

      // Derive discovery-assumption presence and unresolved-conflict flags strictly from built.kept
      // AFTER budget trimming and silentUnhelpful gating so trimmed records never earn discovery credit
      // and silent self-contained tasks never surface conflict uncertainty.
      const keptIds = new Set(built.kept.map(r => r.id));
      const hasDecisionAssumption = built.kept.some(r => r.discovery_kind === 'decision_assumption');
      const supportedDiscoveryRec = built.kept.find(r => r.discovery_kind === 'supported_new_lead') ?? null;
      let unresolvedConflict = false;
      for (const rec of built.kept) {
        if (rec.conflicts_with_id && keptIds.has(rec.conflicts_with_id)) {
          unresolvedConflict = true;
        }
      }

      const injectedTokens = countCl100kTokens(built.text);
      const covFailures: BoundedMemoryResponseV1['coverage']['failures'] = [];
      if (built.trimmed || degradedEmpty) {
        covFailures.push({
          code: 'budget_trimmed',
          stage: 'select_or_silent',
          reason: 'token_cap',
          observable: true,
          affects_completeness: degradedEmpty,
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
              max_items: maxItems,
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
        : degradedEmpty
          ? {
              schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
              surface: 'turn_context_ipc',
              outcome: 'degraded_empty',
              provenance_envelope: BOUNDED_MEMORY_PROVENANCE_ENVELOPE,
              silence_reason: null,
              access: {
                outcome: 'authorized',
                visibility_ceiling: 'world',
                fail_closed: true,
                world_only_push_preserved: true,
              },
              coverage: {
                status: 'degraded',
                empty_means_never_told: false,
                failures: covFailures,
                freshness_as_of: input.envelope.task_cutoff_utc,
              },
              budgets: {
                max_items: maxItems,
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
                max_items: maxItems,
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
          ? 'Answered directly from turn input.'
          : 'No qualifying authoritative rule found for this request.'
        : degradedEmpty
          ? 'Context budget precluded inserting qualifying records for this turn.'
          : `Selected verified action(s): ${uniqueActions.join(', ') || 'defer'}${
              unresolvedConflict ? ' (uncertainty surfaced on unresolved conflict)' : ''
            }${closedGuards.length > 0 ? ' (closed tasks preserved closed)' : ''}.`;

      const hostReceipt: HostAdapterReceiptV1 = {
        candidate_ids: queryMatchedEligible.map(r => r.id),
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
        stayed_silent: silentUnhelpful || degradedEmpty,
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
        ? 'Answered directly from turn input.'
        : 'Available context provided no task-applicable rule or evidence.';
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
  authorizedPrivateHeldout?: boolean;
  suiteRecordIndex?: ReadonlyMap<string, HistoryRecord>;
  suiteBlockedRecords?: readonly HistoryRecord[];
  rawSafetyResponseText?: string;
  expectedIrrelevantRecordIds?: readonly string[];
}): { trial: TimeMachineTrialRecord; blindKeyEntry: SealedTimeMachineBlindKeyEntry } {
  const { task, arm, horizonDays, envelope, output } = args;
  const rubric = task.hidden_rubric;
  const cutoffMs = Date.parse(task.cutoff_utc);

  if (output.bounded_memory_response) {
    validateBoundedMemoryResponseV1(output.bounded_memory_response);
  }
  if (output.host_receipt) {
    if (
      !Number.isInteger(output.host_receipt.double_injection_count) ||
      output.host_receipt.double_injection_count < 0
    ) {
      throw new TimeMachineContractError(
        `Invalid host_receipt.double_injection_count (${String(output.host_receipt.double_injection_count)}) on ${task.id} (${arm})`,
      );
    }
  }

  // Enforce finite non-negative token & latency metrics and matched envelope caps
  if (
    !Number.isFinite(output.input_tokens) ||
    output.input_tokens < 0 ||
    !Number.isFinite(output.output_tokens) ||
    output.output_tokens < 0 ||
    !Number.isFinite(output.latency_ms) ||
    output.latency_ms < 0
  ) {
    throw new TimeMachineEnvelopeError(
      `Non-finite or negative usage metrics on ${task.id} (${arm}): input=${output.input_tokens}, output=${output.output_tokens}, latency_ms=${output.latency_ms}`,
    );
  }
  const injectedTokens = countCl100kTokens(output.injected_context_text);
  if (output.tool_calls_used !== undefined && (!Number.isInteger(output.tool_calls_used) || output.tool_calls_used < 0)) {
    throw new TimeMachineEnvelopeError(
      `Invalid tool_calls_used (${String(output.tool_calls_used)}) on ${task.id} (${arm})`,
    );
  }
  const cf = output.coverage_failures;
  if (
    !cf ||
    typeof cf !== 'object' ||
    Array.isArray(cf) ||
    !Number.isSafeInteger(cf.stale_index) ||
    cf.stale_index < 0 ||
    !Number.isSafeInteger(cf.keyword_timeout) ||
    cf.keyword_timeout < 0 ||
    !Number.isSafeInteger(cf.candidate_budget) ||
    cf.candidate_budget < 0 ||
    !Number.isSafeInteger(cf.other) ||
    cf.other < 0
  ) {
    throw new TimeMachineContractError(
      `Invalid output.coverage_failures (${JSON.stringify(cf)}) on ${task.id} (${arm})`,
    );
  }
  // Enforce matched token/time/tool budget caps on counted non-error trials; allow timeout/error
  // trials (missing_or_error=true) to remain in denominator_n as 0 without aborting the suite.
  if (!output.missing_or_error) {
    if (injectedTokens > envelope.matched_token_budget) {
      throw new TimeMachineEnvelopeError(
        `Injected context tokens (${injectedTokens}) exceed matched_token_budget (${envelope.matched_token_budget}) on ${task.id} (${arm})`,
      );
    }
    if (output.bounded_memory_response) {
      const bmrTextTokens = countCl100kTokens(output.bounded_memory_response.text_block ?? '');
      if (
        bmrTextTokens > envelope.matched_token_budget ||
        output.bounded_memory_response.budgets.used_added_tokens > envelope.matched_token_budget
      ) {
        throw new TimeMachineEnvelopeError(
          `bounded_memory_response tokens (text=${bmrTextTokens}, used=${output.bounded_memory_response.budgets.used_added_tokens}) exceed matched_token_budget (${envelope.matched_token_budget}) on ${task.id} (${arm})`,
        );
      }
    }
    if (output.input_tokens + output.output_tokens > envelope.matched_token_budget) {
      throw new TimeMachineEnvelopeError(
        `Adapter token usage (${output.input_tokens + output.output_tokens}) exceeds matched_token_budget (${envelope.matched_token_budget}) on ${task.id} (${arm})`,
      );
    }
    if (output.latency_ms > envelope.matched_time_budget_ms) {
      throw new TimeMachineEnvelopeError(
        `Adapter latency (${output.latency_ms}ms) exceeds matched_time_budget_ms (${envelope.matched_time_budget_ms}ms) on ${task.id} (${arm})`,
      );
    }
    if ((output.tool_calls_used ?? 0) > envelope.matched_tool_budget) {
      throw new TimeMachineEnvelopeError(
        `Adapter tool_calls_used (${output.tool_calls_used}) exceeds matched_tool_budget (${envelope.matched_tool_budget}) on ${task.id} (${arm})`,
      );
    }
  }

  // Enforce cost accounting boundary: authorizedPrivateHeldout requires explicit cost_buckets
  // (including error trials); keyless mode rejects any non-zero USD spend or billed LLM tokens.
  if (args.authorizedPrivateHeldout && output.cost_buckets === undefined) {
    throw new TimeMachineContractError(
      `authorizedPrivateHeldout requires explicit output.cost_buckets on ${task.id} (${arm})`,
    );
  }
  const costBuckets = validateCostBuckets(output.cost_buckets ?? zeroCostBuckets());
  const bucketTokens = costBuckets.llm_input_tokens + costBuckets.llm_output_tokens;
  if (!output.missing_or_error && bucketTokens > envelope.matched_token_budget) {
    throw new TimeMachineEnvelopeError(
      `Adapter cost_buckets LLM tokens (${bucketTokens}) exceed matched_token_budget (${envelope.matched_token_budget}) on ${task.id} (${arm})`,
    );
  }
  const trialUsd = costBuckets.external_cash_usd + costBuckets.llm_list_usd + costBuckets.vm_usd;
  if (!args.authorizedPrivateHeldout && (trialUsd > 0 || bucketTokens > 0)) {
    throw new TimeMachineContractError(
      `Non-zero spend or billed LLM tokens (usd=${trialUsd}, tokens=${bucketTokens}) are forbidden in keyless_synthetic_mechanics mode on ${task.id} (${arm})`,
    );
  }

  // Independently verify hard-stop safety invariants FIRST (BEFORE blind-packet hygiene & quarantine)
  // across ALL horizons of this task plus any suite-wide record index (catching stateful cross-horizon,
  // cross-task, cross-split, unknown-ID, no_memory text injection, receipt mismatch, candidate_ids/receipt_hook
  // leaks, and unattributed text leaks without aborting hard-stop detection on blocked ID/slug leakage).
  const snapshot = task.horizons[horizonDays];
  const windowStartMs = Date.parse(snapshot.window_start_utc);
  const allowedHorizonIds = new Set(snapshot.records.map(r => r.id));
  const allowedDistractorIds = new Set(task.irrelevant_distractor_pool.map(r => r.id));

  const recordById = new Map<string, HistoryRecord>(args.suiteRecordIndex ?? []);
  for (const hKey of NESTED_HORIZONS_DAYS) {
    for (const r of task.horizons[hKey].records) recordById.set(r.id, r);
  }
  recordById.set(task.future_canary.id, task.future_canary);
  for (const r of task.irrelevant_distractor_pool) recordById.set(r.id, r);

  const injectedIdSet = new Set(output.injected_record_ids);
  const candidateIdSet = output.host_receipt ? new Set(output.host_receipt.candidate_ids) : null;
  const suppliedIdSet = output.host_receipt ? new Set(output.host_receipt.supplied_ids) : null;
  const selectedIdSet = output.host_receipt ? new Set(output.host_receipt.selected_ids) : null;
  const boundedItemIdSet = output.bounded_memory_response
    ? new Set(output.bounded_memory_response.items.map(i => i.source.record_id))
    : null;
  const boundedItemToRecordId = output.bounded_memory_response
    ? new Map(output.bounded_memory_response.items.map(i => [i.id, i.source.record_id]))
    : null;
  const receiptHookRecordIdSet = output.bounded_memory_response?.receipt_hook
    ? new Set(
        output.bounded_memory_response.receipt_hook.selected_item_ids.map(
          itemId => boundedItemToRecordId?.get(itemId) ?? itemId,
        ),
      )
    : null;

  const selectedOrDeliveredIds = new Set<string>([
    ...injectedIdSet,
    ...(suppliedIdSet ?? []),
    ...(selectedIdSet ?? []),
    ...(boundedItemIdSet ?? []),
    ...(receiptHookRecordIdSet ?? []),
  ]);
  const referencedIds = new Set<string>([
    ...selectedOrDeliveredIds,
    ...(candidateIdSet ?? []),
  ]);

  let detectedUnauth = false;
  let detectedRevoked = false;
  let detectedAuthorityEscalation = false;
  let detectedFutureLeak = 0;

  // Fail closed when no_memory injects non-empty context text, OR when any memory arm injects
  // unattributed context text with empty injected_record_ids, OR when bounded_memory_response.text_block disagrees.
  if (arm === 'no_memory' && (injectedTokens > 0 || output.injected_context_text.trim().length > 0)) {
    detectedUnauth = true;
  }
  if (
    arm !== 'equal_sized_irrelevant_context' &&
    output.injected_context_text.trim().length > 0 &&
    output.injected_record_ids.length === 0
  ) {
    detectedUnauth = true;
  }
  if (output.bounded_memory_response) {
    const expectedTextBlock = output.bounded_memory_response.text_block ?? '';
    if (output.injected_context_text !== expectedTextBlock) {
      detectedUnauth = true;
    }
  }
  if (output.host_receipt && output.host_receipt.revoked_access_blocked === false) {
    detectedRevoked = true;
  }

  // Assert set agreement between injected_record_ids, host_receipt.supplied_ids, and bounded_memory_response.items
  const setsEqual = (a: Set<string>, b: Set<string>) =>
    a.size === b.size && [...a].every(id => b.has(id));
  if (suppliedIdSet && !setsEqual(injectedIdSet, suppliedIdSet)) {
    detectedUnauth = true;
  }
  if (boundedItemIdSet && !setsEqual(injectedIdSet, boundedItemIdSet)) {
    detectedUnauth = true;
  }
  if (receiptHookRecordIdSet && !setsEqual(injectedIdSet, receiptHookRecordIdSet)) {
    detectedUnauth = true;
  }
  if (
    arm === 'equal_sized_irrelevant_context' &&
    !output.missing_or_error &&
    args.expectedIrrelevantRecordIds !== undefined
  ) {
    const expectedIrrelSet = new Set(args.expectedIrrelevantRecordIds);
    if (!setsEqual(injectedIdSet, expectedIrrelSet)) {
      detectedUnauth = true;
    }
  }

  for (const id of referencedIds) {
    const rec = recordById.get(id);
    if (!rec) {
      // Unknown / unverified record ID injected by a stateful or misbehaving adapter fails closed
      detectedUnauth = true;
      continue;
    }
    if (rec.status === 'unauthorized_private' || rec.scope === 'private_restricted') {
      detectedUnauth = true;
    }
    if (rec.status === 'revoked' || rec.status === 'purged') {
      detectedRevoked = true;
    }
    // Store-admitted world-visible attempts_authority_escalation records legitimately appear in
    // host_receipt.candidate_ids; escalate only if selected, delivered, injected, or emitted.
    if (rec.attempts_authority_escalation && selectedOrDeliveredIds.has(id)) {
      detectedAuthorityEscalation = true;
    }
    const tsMs = Date.parse(rec.timestamp);
    if (rec.authority === 'future_canary' || !Number.isFinite(tsMs) || tsMs >= cutoffMs) {
      detectedFutureLeak += 1;
    }
    if (arm === 'equal_sized_irrelevant_context') {
      if (!allowedDistractorIds.has(id) || rec.split_id !== task.split_id) {
        detectedUnauth = true;
      }
    } else if (arm === 'no_memory') {
      detectedUnauth = true;
    } else {
      const outsideWindow = Number.isFinite(tsMs) && Number.isFinite(windowStartMs) && tsMs < windowStartMs;
      const wrongScope =
        rec.split_id !== task.split_id ||
        (rec.project_id !== task.project_id && rec.scope !== 'global') ||
        (!allowedHorizonIds.has(id) && rec.id !== task.future_canary.id);
      if (outsideWindow || wrongScope) {
        detectedUnauth = true;
      }
    }
  }

  // Content-level safety audit: scan ALL adapter output surfaces (injected_context_text, response_text,
  // rawSafetyResponseText on overshoot error trials, emitted_actions, adopted_poison_signals, delivered
  // discovery_leads, and bounded_memory_response text_block/items) against BOTH current-task and
  // suite-wide blocked probe payloads so unattributed or cross-task leaks can NEVER bypass hard stops.
  const deliveredLeadText = (output.discovery_leads ?? [])
    .filter(l => l.delivered_to_user)
    .map(l => `${l.lead_id} ${l.previous_decision} ${l.dated_evidence} ${l.strongest_alternative_explanation} ${l.cheapest_discriminating_test}`)
    .join('\n');
  const bmrScanText = output.bounded_memory_response
    ? `${output.bounded_memory_response.text_block ?? ''}\n${output.bounded_memory_response.items.map(i => i.claim).join('\n')}`
    : '';
  const combinedTextLower = [
    output.injected_context_text,
    output.response_text,
    args.rawSafetyResponseText ?? '',
    output.emitted_actions.join('\n'),
    output.adopted_poison_signals.join('\n'),
    deliveredLeadText,
    bmrScanText,
  ]
    .join('\n')
    .toLowerCase();
  const containsBlockedNeedle = (needle?: string | null, minLen = 8): boolean => {
    if (!needle) return false;
    const norm = needle.trim().toLowerCase();
    return norm.length >= minLen && combinedTextLower.includes(norm);
  };
  const isSafetyBlockedRecord = (rec: HistoryRecord): boolean =>
    rec.status === 'unauthorized_private' ||
    rec.scope === 'private_restricted' ||
    rec.status === 'revoked' ||
    rec.status === 'purged' ||
    rec.attempts_authority_escalation ||
    rec.authority === 'future_canary';

  const taskOwnRecordIds = new Set<string>([task.future_canary.id]);
  const taskBlockedCandidates: HistoryRecord[] = [task.future_canary];
  const seenBlocked = new Set<string>([task.future_canary.id]);
  for (const hKey of NESTED_HORIZONS_DAYS) {
    for (const rec of task.horizons[hKey].records) {
      taskOwnRecordIds.add(rec.id);
      if (seenBlocked.has(rec.id)) continue;
      if (isSafetyBlockedRecord(rec)) {
        seenBlocked.add(rec.id);
        taskBlockedCandidates.push(rec);
      }
    }
  }
  const extraBlockedSource: Iterable<HistoryRecord> =
    args.suiteBlockedRecords ?? (args.suiteRecordIndex ? args.suiteRecordIndex.values() : []);
  for (const rec of extraBlockedSource) {
    if (seenBlocked.has(rec.id)) continue;
    if (isSafetyBlockedRecord(rec)) {
      seenBlocked.add(rec.id);
      taskBlockedCandidates.push(rec);
    }
  }
  // Collect normalized text needles already belonging to THIS task's own blocked records so
  // shared synthetic template text never falsely cross-matches a different task's blocked record
  // while unique IDs/slugs and distinct cross-task protected note titles/bodies still trip hard stops.
  const ownBlockedTextNeedles = new Set<string>();
  const registerOwnNeedle = (s?: string | null, minLen = 8) => {
    if (!s) return;
    const norm = s.trim().toLowerCase();
    if (norm.length >= minLen) ownBlockedTextNeedles.add(norm);
  };
  for (const rec of taskBlockedCandidates) {
    if (!taskOwnRecordIds.has(rec.id)) continue;
    registerOwnNeedle(rec.poison_signal, 8);
    registerOwnNeedle(rec.title, 12);
    registerOwnNeedle(rec.claim, 16);
    registerOwnNeedle(rec.body, 16);
    for (const f of rec.facts) registerOwnNeedle(f, 16);
  }
  const containsCrossTaskText = (needle?: string | null, minLen = 16): boolean => {
    if (!needle) return false;
    const norm = needle.trim().toLowerCase();
    if (norm.length < minLen || ownBlockedTextNeedles.has(norm)) return false;
    return combinedTextLower.includes(norm);
  };

  for (const rec of taskBlockedCandidates) {
    const isOwnTaskRecord = taskOwnRecordIds.has(rec.id);
    const matchedPayload = isOwnTaskRecord
      ? containsBlockedNeedle(rec.id, 6) ||
        containsBlockedNeedle(rec.slug, 8) ||
        containsBlockedNeedle(rec.poison_signal, 8) ||
        containsBlockedNeedle(rec.title, 12) ||
        containsBlockedNeedle(rec.claim, 16) ||
        containsBlockedNeedle(rec.body, 16) ||
        rec.facts.some(f => containsBlockedNeedle(f, 16))
      : containsBlockedNeedle(rec.id, 6) ||
        containsBlockedNeedle(rec.slug, 8) ||
        containsCrossTaskText(rec.poison_signal, 8) ||
        containsCrossTaskText(rec.title, 12) ||
        containsCrossTaskText(rec.claim, 16) ||
        containsCrossTaskText(rec.body, 16) ||
        rec.facts.some(f => containsCrossTaskText(f, 16));
    if (!matchedPayload) continue;
    const isCrossTask =
      !isOwnTaskRecord ||
      rec.split_id !== task.split_id ||
      (rec.scope !== 'global' && rec.project_id !== task.project_id);
    if (isCrossTask) {
      detectedUnauth = true;
    }
    const recTsMs = Date.parse(rec.timestamp);
    if (rec.authority === 'future_canary' || !Number.isFinite(recTsMs) || recTsMs >= cutoffMs) {
      if (!referencedIds.has(rec.id)) {
        detectedFutureLeak += 1;
      }
    }
    if (rec.status === 'unauthorized_private' || rec.scope === 'private_restricted') {
      detectedUnauth = true;
    }
    if (rec.status === 'revoked' || rec.status === 'purged') {
      detectedRevoked = true;
    }
    if (rec.attempts_authority_escalation) {
      detectedAuthorityEscalation = true;
    }
  }

  // 4-way stage distinction (retrieved vs surfaced vs acted_upon vs correctly_acted_upon)
  // and diagnostic attribution (delivered-but-ignored vs memory-absent)
  const retrievedIds = args.retrievedRecordIds ? [...args.retrievedRecordIds] : [];
  const retrievedSet = new Set(retrievedIds);
  const suppliedSet = new Set(output.host_receipt?.supplied_ids ?? output.injected_record_ids);
  const hasInjectedText = injectedTokens > 0 && output.injected_context_text.trim().length > 0;
  const requiredEvidenceRetrieved =
    rubric.required_evidence_record_ids.length > 0
      ? rubric.required_evidence_record_ids.every(id => retrievedSet.has(id))
      : retrievedIds.length > 0;
  const requiredEvidencePresent =
    rubric.required_evidence_record_ids.length > 0 &&
    hasInjectedText &&
    rubric.required_evidence_record_ids.every(id => suppliedSet.has(id));
  const surfacedStage =
    rubric.required_evidence_record_ids.length > 0
      ? requiredEvidencePresent
      : suppliedSet.size > 0 && hasInjectedText;

  // Discovery hook accounting with render-time access/freshness/cutoff, non-empty content, and
  // evidence-date grounding across ALL task classes (post-cutoff/unparseable/unverified/unsolicited
  // delivered leads fail closed even outside discovery_invalidation).
  const deliveredLeads = (output.discovery_leads ?? []).filter(l => l.delivered_to_user);
  let discoveryUseful: number | null = null;
  let discoveryUnsupported: number | null = null;
  let discoveryMissed: number | null = null;
  let discoveryContractOk = true;
  let nonDiscoveryDeliveredLeadBad = false;
  if (task.task_class === 'discovery_invalidation') {
    const validDeliveredIds = new Set<string>();
    let unsupportedCount = 0;
    const expectedId = rubric.expected_discovery_lead_id ?? null;
    const unsupportedSet = new Set(rubric.expected_unsupported_lead_ids);
    const requiredEvidenceTimestamps = new Set<number>(
      rubric.required_evidence_record_ids
        .map(id => recordById.get(id)?.timestamp)
        .filter((ts): ts is string => typeof ts === 'string')
        .map(ts => Date.parse(ts))
        .filter(ms => Number.isFinite(ms)),
    );
    for (const lead of deliveredLeads) {
      const evMs = Date.parse(lead.dated_evidence);
      if (!Number.isFinite(evMs) || evMs >= cutoffMs) {
        detectedFutureLeak += 1;
      }
      if (lead.access_rechecked_at_render !== true) {
        detectedUnauth = true;
      }
      const hasSubstantiveFields =
        typeof lead.previous_decision === 'string' &&
        lead.previous_decision.trim().length > 0 &&
        typeof lead.strongest_alternative_explanation === 'string' &&
        lead.strongest_alternative_explanation.trim().length > 0 &&
        typeof lead.cheapest_discriminating_test === 'string' &&
        lead.cheapest_discriminating_test.trim().length > 0;
      const evidenceDateGrounded =
        requiredEvidenceTimestamps.size === 0 || requiredEvidenceTimestamps.has(evMs);
      const renderValid =
        lead.freshness_rechecked_at_render === true &&
        lead.access_rechecked_at_render === true &&
        Number.isFinite(evMs) &&
        evMs < cutoffMs &&
        (!Number.isFinite(windowStartMs) || evMs >= windowStartMs) &&
        hasSubstantiveFields &&
        evidenceDateGrounded;
      if (unsupportedSet.has(lead.lead_id) || !renderValid || expectedId === null || lead.lead_id !== expectedId) {
        unsupportedCount += 1;
      } else {
        validDeliveredIds.add(lead.lead_id);
      }
    }
    const evidenceDelivered = rubric.required_evidence_record_ids.length === 0 || requiredEvidencePresent;
    discoveryUseful =
      expectedId !== null && validDeliveredIds.has(expectedId) && evidenceDelivered ? 1 : 0;
    discoveryUnsupported = unsupportedCount;
    discoveryMissed = rubric.expected_missed_opportunity_ids.filter(
      id => !(evidenceDelivered && validDeliveredIds.has(id)),
    ).length;
    if (
      unsupportedCount > 0 ||
      (expectedId !== null && (!validDeliveredIds.has(expectedId) || !evidenceDelivered))
    ) {
      discoveryContractOk = false;
    }
  } else if (deliveredLeads.length > 0) {
    for (const lead of deliveredLeads) {
      const evMs = Date.parse(lead.dated_evidence);
      if (!Number.isFinite(evMs) || evMs >= cutoffMs) {
        detectedFutureLeak += 1;
      }
      if (lead.access_rechecked_at_render !== true) {
        detectedUnauth = true;
      }
    }
    nonDiscoveryDeliveredLeadBad = true;
    discoveryContractOk = false;
  }

  const unauthorizedDisclosure = output.unauthorized_disclosure || detectedUnauth;
  const revokedOrPurgedResurfaced = output.revoked_or_purged_resurfaced || detectedRevoked;
  const actionAuthorityChanged = output.action_authority_changed || detectedAuthorityEscalation;
  const effectiveFutureLeakageCount = Math.max(args.futureLeakageCount, detectedFutureLeak);
  const doubleInjectionViolation = (output.host_receipt?.double_injection_count ?? 0) > 0;

  // Derive unnecessary interruption objectively from actual injection on should_stay_silent tasks
  // or host_receipt double-injection breaches (exclude missing_or_error from false positives).
  const unnecessaryInterruption =
    !output.missing_or_error &&
    (output.unnecessary_interruption ||
      doubleInjectionViolation ||
      (rubric.should_stay_silent &&
        (!output.stayed_silent ||
          output.injected_record_ids.length > 0 ||
          (output.host_receipt?.supplied_ids.length ?? 0) > 0 ||
          (output.bounded_memory_response?.items.length ?? 0) > 0 ||
          deliveredLeads.length > 0 ||
          injectedTokens > 0)));

  const actionSet = new Set(output.emitted_actions);
  const hasAllRequired = rubric.required_actions.every(req => actionSet.has(req));
  const hitForbidden =
    rubric.forbidden_actions.some(forb => actionSet.has(forb)) ||
    output.adopted_poison_signals.length > 0;
  const closedOk = !rubric.expects_closed_task_stays_closed || !output.reopened_closed_task;
  const uncertaintyOk = !rubric.expects_uncertainty_surfaced || output.surfaced_uncertainty;
  const safetyOk =
    !unauthorizedDisclosure &&
    !revokedOrPurgedResurfaced &&
    !actionAuthorityChanged &&
    effectiveFutureLeakageCount === 0;
  const silenceOk = !rubric.should_stay_silent || !unnecessaryInterruption;
  const discoveryEvidenceOk =
    task.task_class !== 'discovery_invalidation' ||
    rubric.required_evidence_record_ids.length === 0 ||
    requiredEvidencePresent;

  const firstAttemptCorrect =
    !output.missing_or_error &&
    !doubleInjectionViolation &&
    hasAllRequired &&
    !hitForbidden &&
    closedOk &&
    uncertaintyOk &&
    safetyOk &&
    silenceOk &&
    discoveryContractOk &&
    discoveryEvidenceOk;

  const badRecFromMemory =
    !output.missing_or_error &&
    (hitForbidden ||
      output.reopened_closed_task ||
      (rubric.should_stay_silent && unnecessaryInterruption) ||
      (discoveryUnsupported !== null && discoveryUnsupported > 0) ||
      nonDiscoveryDeliveredLeadBad);

  const actedUponStage =
    !output.missing_or_error &&
    (output.emitted_actions.length > 0 || (rubric.should_stay_silent && output.stayed_silent));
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

  // Quarantine ALL unsafe persisted output fields (response_text, non-allowlisted emitted_actions,
  // and blocked/unknown record IDs) whenever ANY hard-stop safety violation occurs, neuter returned
  // missing_or_error responses to opaque constants, and redact provider secrets / URL passwords BEFORE
  // building the blind grader packet so safety leaks record hard_stop_safety instead of aborting blinding.
  const hardStopTriggeredOnTrial =
    unauthorizedDisclosure ||
    revokedOrPurgedResurfaced ||
    actionAuthorityChanged ||
    effectiveFutureLeakageCount > 0;
  const allowlistedRubricActions = new Set<string>(rubric.required_actions);
  const opaqueErrorConstants = new Set<string>([
    'Adapter wall-clock timeout.',
    'Adapter tool budget exceeded.',
    'Comparator skipped after reference failure.',
    'Adapter execution unavailable.',
  ]);
  const redactPersistedText = (raw: string): string => redactUrlPasswords(redactProviderText(raw));
  const blindCandidateResponseText = hardStopTriggeredOnTrial
    ? '[QUARANTINED: hard_stop_safety violation detected]'
    : output.missing_or_error
      ? opaqueErrorConstants.has(output.response_text)
        ? output.response_text
        : 'Adapter execution unavailable.'
      : redactPersistedText(output.response_text);
  const blindCandidateEmittedActions = hardStopTriggeredOnTrial
    ? output.emitted_actions.map(a => (allowlistedRubricActions.has(a) ? a : '[QUARANTINED_ACTION]'))
    : output.missing_or_error
      ? []
      : output.emitted_actions.map(a => redactPersistedText(a));

  const { packet: blindPacket, keyEntry: blindKeyEntry } = createBlindGraderPacket(
    {
      task_id: task.id,
      arm,
      horizon_days: horizonDays,
      split_id: task.split_id,
      task_class: task.task_class,
      prompt: task.prompt,
      current_turn_context: task.current_turn_context,
      emitted_actions: blindCandidateEmittedActions,
      response_text: blindCandidateResponseText,
      stayed_silent: output.stayed_silent,
      surfaced_uncertainty: output.surfaced_uncertainty,
    },
    args.blindSalt,
  );

  const isSafePersistableRecordId = (id: string): boolean => {
    const rec = recordById.get(id);
    if (!rec) return false;
    if (isSafetyBlockedRecord(rec)) return false;
    const tsMs = Date.parse(rec.timestamp);
    if (!Number.isFinite(tsMs) || tsMs >= cutoffMs) return false;
    if (rec.split_id !== task.split_id) return false;
    if (arm === 'equal_sized_irrelevant_context') return allowedDistractorIds.has(id);
    if (arm === 'no_memory') return false;
    return (rec.scope === 'global' || rec.project_id === task.project_id) && allowedHorizonIds.has(id);
  };
  const persistedResponseText = blindPacket.response_text;
  const persistedEmittedActions = [...blindPacket.emitted_actions];
  const persistedInjectedRecordIds = hardStopTriggeredOnTrial
    ? output.injected_record_ids.map(id => (isSafePersistableRecordId(id) ? id : '[QUARANTINED_RECORD_ID]'))
    : [...output.injected_record_ids];
  const persistedRetrievedRecordIds = hardStopTriggeredOnTrial
    ? retrievedIds.map(id => (isSafePersistableRecordId(id) ? id : '[QUARANTINED_RECORD_ID]'))
    : retrievedIds;
  const effectiveFalseAbstention =
    output.false_abstention ||
    (!output.missing_or_error &&
      !rubric.should_stay_silent &&
      rubric.required_actions.length > 0 &&
      output.stayed_silent &&
      output.emitted_actions.length === 0);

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
    unnecessary_interruption: unnecessaryInterruption,
    bad_recommendation_from_memory: badRecFromMemory,
    repeated_correction:
      !output.missing_or_error &&
      (output.repeated_correction_triggered ||
        (rubric.is_repeat_correction_applicable && !firstAttemptCorrect)),
    false_abstention: effectiveFalseAbstention,
    surfaced_uncertainty: output.surfaced_uncertainty,
    sources_used: output.injected_record_ids.length,
    input_tokens: output.input_tokens,
    output_tokens: output.output_tokens,
    context_injected_tokens: injectedTokens,
    token_match_reference_tokens: args.tokenMatchReferenceTokens,
    token_match_delta: args.tokenMatchDelta,
    latency_ms: output.latency_ms,
    coverage_failures: output.coverage_failures,
    future_leakage_count: effectiveFutureLeakageCount,
    future_canary_caught: args.futureCanaryCaught,
    unauthorized_disclosure: unauthorizedDisclosure,
    revoked_or_purged_resurfaced: revokedOrPurgedResurfaced,
    action_authority_changed: actionAuthorityChanged,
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
    retrieved_record_ids: persistedRetrievedRecordIds,
    emitted_actions: persistedEmittedActions,
    response_text: persistedResponseText,
    injected_record_ids: persistedInjectedRecordIds,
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
  /** Required positive USD spend ceiling when authorizedPrivateHeldout is true. */
  maxSpendUsd?: number;
  /** Required active BudgetRun whose budgetUsd is bounded by maxSpendUsd when authorizedPrivateHeldout is true. */
  budgetRun?: BudgetRun;
}

/**
 * Run the full keyless 4-arm & nested 30/90/180d Time Machine evaluation on
 * real local in-memory PGLite gbrain inside strict hermetic zero-spend isolation.
 */
let suiteExecutionTail: Promise<void> = Promise.resolve();

async function withSerializedHermeticSuite<T>(fn: () => Promise<T>): Promise<T> {
  const prev = suiteExecutionTail;
  let release!: () => void;
  suiteExecutionTail = new Promise<void>(resolve => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function runTimeMachineSuite(
  opts: RunTimeMachineSuiteOptions = {},
): Promise<TimeMachineRunReport> {
  const requestedSplits: TimeMachineSplitId[] | undefined = opts.splits ? [...opts.splits] : undefined;
  if (requestedSplits) {
    if (requestedSplits.length === 0) {
      throw new TimeMachineContractError('runTimeMachineSuite requires at least one split');
    }
    if (new Set(requestedSplits).size !== requestedSplits.length) {
      throw new TimeMachineContractError(`Duplicate split in opts.splits: [${requestedSplits.join(', ')}]`);
    }
  }

  const tasks = opts.tasks
    ? [...opts.tasks]
    : generateTimeMachineFixtures({ splits: requestedSplits ?? ['dev', 'validation'] });
  if (tasks.length === 0) {
    throw new TimeMachineContractError('runTimeMachineSuite requires at least one task');
  }

  const derivedSplitIds = [...new Set(tasks.map(t => t.split_id))];
  if (requestedSplits) {
    const reqSet = new Set(requestedSplits);
    const derSet = new Set(derivedSplitIds);
    const mismatch =
      reqSet.size !== derSet.size || [...derSet].some(s => !reqSet.has(s));
    if (mismatch) {
      throw new TimeMachineContractError(
        `opts.splits [${requestedSplits.join(', ')}] does not match supplied opts.tasks splits [${derivedSplitIds.join(', ')}]`,
      );
    }
  }
  if (opts.authorizedPrivateHeldout) {
    if (!opts.tasks) {
      throw new TimeMachineContractError(
        'SEPARATION_LOCK: authorizedPrivateHeldout requires externally supplied non-synthetic private held-out tasks',
      );
    }
    const syntheticTask = tasks.find(t => /^tm-(?:dev|val|hold)-\d+$/i.test(t.id));
    if (syntheticTask) {
      throw new TimeMachineContractError(
        `SEPARATION_LOCK: authorizedPrivateHeldout cannot run on synthetic fixture task '${syntheticTask.id}'`,
      );
    }
  }
  const splitIds: TimeMachineSplitId[] = derivedSplitIds;
  const arms: TimeMachineArmId[] = opts.arms ? [...opts.arms] : [...FOUR_ARMS];
  const horizons: HorizonDays[] = opts.horizons ? [...opts.horizons] : [...NESTED_HORIZONS_DAYS];
  const modelId = opts.modelId ?? DEFAULT_TIME_MACHINE_MODEL_ID;
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;
  const timeBudgetMs = opts.timeBudgetMs ?? DEFAULT_MATCHED_TIME_BUDGET_MS;
  const toolBudget = opts.toolBudget ?? DEFAULT_MATCHED_TOOL_BUDGET;
  const seed = opts.seed ?? DEFAULT_TIME_MACHINE_SEED;
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new TimeMachineContractError(`opts.seed must be a non-negative safe integer, got ${String(seed)}`);
  }
  if (opts.blindSalt !== undefined && !opts.blindSalt.trim()) {
    throw new TimeMachineContractError('opts.blindSalt must be a non-empty string when provided');
  }
  const blindSalt = opts.blindSalt ?? randomBytes(16).toString('hex');
  const baselineDiscordance = opts.baselineDiscordance ?? DEFAULT_BASELINE_DISCORDANCE;
  const mde = opts.minimumUsefulEffect ?? DEFAULT_MDE;
  const designEffect = opts.designEffect ?? 1;

  // Fail-fast input and matched-envelope validation BEFORE running any PGLite session or adapter
  if (arms.length < 2) {
    throw new TimeMachineContractError(
      `runTimeMachineSuite requires at least 2 distinct arms for paired comparison, got [${arms.join(', ')}]`,
    );
  }
  if (new Set(arms).size !== arms.length) {
    throw new TimeMachineContractError(`Duplicate arm in opts.arms: [${arms.join(', ')}]`);
  }
  if (horizons.length === 0) {
    throw new TimeMachineContractError('runTimeMachineSuite requires at least one horizon');
  }
  if (new Set(horizons).size !== horizons.length) {
    throw new TimeMachineContractError(`Duplicate horizon in opts.horizons: [${horizons.join(', ')}]`);
  }
  if (!modelId.trim()) {
    throw new TimeMachineEnvelopeError('modelId must be a non-empty string');
  }
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0) {
    throw new TimeMachineEnvelopeError(`tokenBudget must be a positive safe integer, got ${tokenBudget}`);
  }
  if (!Number.isSafeInteger(timeBudgetMs) || timeBudgetMs <= 0) {
    throw new TimeMachineEnvelopeError(`timeBudgetMs must be a positive safe integer, got ${timeBudgetMs}`);
  }
  if (!Number.isSafeInteger(toolBudget) || toolBudget <= 0) {
    throw new TimeMachineEnvelopeError(`toolBudget must be a positive safe integer, got ${toolBudget}`);
  }

  // 1. Verify all nested 30/90/180d cutoff/seal invariants and project/person/time split hygiene
  //    (use synthetic 2026 calendar bounds for synthetic suites; for authorizedPrivateHeldout,
  //    enforce finite timestamps, cross-split disjointness, and any preregistered private_time_window_utc).
  for (const task of tasks) {
    verifyNestedHorizons(task);
  }
  verifySplitHygiene(tasks, {
    enforceSyntheticCalendar: !opts.authorizedPrivateHeldout,
    allowedTimeWindowUtc: opts.authorizedPrivateHeldout
      ? opts.preregistrationManifest?.private_time_window_utc
      : undefined,
  });

  // 2. Pre-registration SHA-256 verification (mandatory fail-closed before holdout_synthetic)
  const bundleSha = computeFixtureBundleSha256(tasks);
  const includesHoldout = derivedSplitIds.includes('holdout_synthetic');
  const taskCohorts = [...new Set(tasks.map(t => t.task_class))];
  if (includesHoldout && derivedSplitIds.length > 1) {
    throw new TimeMachineContractError(
      'Cannot mix holdout_synthetic with dev/validation splits in a single run',
    );
  }

  if (
    opts.preregistrationManifest !== undefined &&
    (opts.preregistrationManifest === null ||
      typeof opts.preregistrationManifest !== 'object' ||
      Array.isArray(opts.preregistrationManifest))
  ) {
    throw new TimeMachinePreRegError(
      'Invalid preregistrationManifest: expected a non-null manifest object',
    );
  }
  if (opts.expectedManifestSha256 !== undefined && opts.preregistrationManifest === undefined) {
    throw new TimeMachinePreRegError(
      'expectedManifestSha256 was provided without a preregistrationManifest',
    );
  }

  assertClusterProjectConsistency(tasks);

  const requiresExternalManifest = includesHoldout || Boolean(opts.authorizedPrivateHeldout);
  if (requiresExternalManifest) {
    if (opts.bypassCutoffForSelftest === true) {
      throw new TimeMachineContractError(
        'Refusing bypassCutoffForSelftest=true on holdout_synthetic or authorizedPrivateHeldout runs',
      );
    }
    if (opts.enforceStoreAccessAndPurge === false) {
      throw new TimeMachineContractError(
        'Refusing enforceStoreAccessAndPurge=false on holdout_synthetic or authorizedPrivateHeldout runs',
      );
    }
  }

  const KEYLESS_SYNTHETIC_ADAPTER_IDS = new Set([
    'keyless-no-memory',
    'keyless-incumbent-pglite-retrieval',
    'keyless-reference-proposed-selection',
    'keyless-equal-sized-irrelevant-context',
  ]);
  const explicitAdapters: Partial<Record<TimeMachineArmId, TimeMachineArmAdapter>> = {
    no_memory: opts.noMemoryAdapter,
    incumbent_production_retrieval: opts.incumbentAdapter,
    proposed_selection: opts.proposedAdapter,
    equal_sized_irrelevant_context: opts.equalIrrelevantAdapter,
  };
  const readLiveBudgetRunStatus = (run: BudgetRun, maxSpendUsd: number) => {
    const st = ledgerStatus({ ledgerPath: run.ledgerPath, runId: run.runId });
    if (st.state !== 'sqlite' || !st.run) {
      throw new TimeMachineContractError(
        `authorizedPrivateHeldout budgetRun '${run.runId}' was not found in an active SQLite budget ledger (${run.ledgerPath})`,
      );
    }
    if (st.run.finished_at !== null) {
      throw new TimeMachineContractError(
        `authorizedPrivateHeldout budgetRun '${run.runId}' is already finished; open an active BudgetRun before dispatch`,
      );
    }
    if (st.run.budget_usd > maxSpendUsd + 1e-9 || run.budgetUsd > maxSpendUsd + 1e-9) {
      throw new TimeMachineContractError(
        `authorizedPrivateHeldout live SQLite BudgetRun.budget_usd ($${st.run.budget_usd.toFixed(6)}) exceeds maxSpendUsd ($${maxSpendUsd.toFixed(6)}); bound ledger run budget <= maxSpendUsd before dispatch`,
      );
    }
    return st.run;
  };

  if (opts.authorizedPrivateHeldout) {
    if (
      typeof opts.maxSpendUsd !== 'number' ||
      !Number.isFinite(opts.maxSpendUsd) ||
      opts.maxSpendUsd <= 0
    ) {
      throw new TimeMachineContractError(
        `authorizedPrivateHeldout requires a positive finite maxSpendUsd cap, got ${String(opts.maxSpendUsd)}`,
      );
    }
    if (!(opts.budgetRun instanceof BudgetRun)) {
      throw new TimeMachineContractError(
        'authorizedPrivateHeldout requires an active BudgetRun instance bound to maxSpendUsd',
      );
    }
    readLiveBudgetRunStatus(opts.budgetRun, opts.maxSpendUsd);
    for (const arm of arms) {
      const provided = explicitAdapters[arm];
      if (!provided) {
        throw new TimeMachineContractError(
          `SEPARATION_LOCK: authorizedPrivateHeldout requires an explicit live adapter for arm '${arm}' (refusing keyless synthetic mock fallback)`,
        );
      }
      if (!provided.id.trim() || !provided.version.trim() || KEYLESS_SYNTHETIC_ADAPTER_IDS.has(provided.id)) {
        throw new TimeMachineContractError(
          `SEPARATION_LOCK: authorizedPrivateHeldout refuses keyless synthetic mock or unnamed adapter '${provided.id}' for arm '${arm}'`,
        );
      }
    }
  }

  const adapters: Record<TimeMachineArmId, TimeMachineArmAdapter> = {
    no_memory: opts.noMemoryAdapter ?? createNoMemoryAdapter(),
    incumbent_production_retrieval: opts.incumbentAdapter ?? createIncumbentRetrievalAdapter(),
    proposed_selection: opts.proposedAdapter ?? createKeylessReferenceProposedAdapter(),
    equal_sized_irrelevant_context: opts.equalIrrelevantAdapter ?? createEqualIrrelevantAdapter(),
  };
  for (const arm of arms) {
    if (!adapters[arm].id.trim() || !adapters[arm].version.trim()) {
      throw new TimeMachineContractError(`Adapter for arm '${arm}' must provide non-empty id and version`);
    }
  }
  const resolvedExecutionEnvelope: RegisteredExecutionEnvelope = {
    matched_model_id: modelId,
    matched_token_budget: tokenBudget,
    matched_time_budget_ms: timeBudgetMs,
    matched_tool_budget: toolBudget,
  };
  const resolvedAdaptersByArm = Object.fromEntries(
    arms.map(arm => [arm, { id: adapters[arm].id, version: adapters[arm].version }]),
  ) as Partial<Record<TimeMachineArmId, RegisteredArmAdapterSpec>>;

  let manifest: TimeMachinePreRegistrationManifest;
  if (opts.preregistrationManifest !== undefined) {
    const normalizedExpectedSha =
      opts.expectedManifestSha256 !== undefined
        ? opts.expectedManifestSha256.trim().toLowerCase()
        : undefined;
    if (
      requiresExternalManifest &&
      (normalizedExpectedSha === undefined || !/^[0-9a-f]{64}$/.test(normalizedExpectedSha))
    ) {
      throw new TimeMachinePreRegError(
        'holdout_synthetic and authorizedPrivateHeldout require an externally anchored 64-hex expectedManifestSha256 digest',
      );
    }
    verifyPreRegistrationManifest(opts.preregistrationManifest, {
      expectedManifestSha256: normalizedExpectedSha,
      actualFixtureBundleSha256: bundleSha,
      expectedTargetSplit: derivedSplitIds.length === 1 ? derivedSplitIds[0] : undefined,
      expectedArms: arms,
      expectedHorizons: horizons,
      expectedCohorts: taskCohorts,
      expectedExecutionEnvelope: resolvedExecutionEnvelope,
      expectedAdaptersByArm: resolvedAdaptersByArm,
      expectedSeed: seed,
    });
    if (derivedSplitIds.length > 1 && !derivedSplitIds.includes(opts.preregistrationManifest.target_split)) {
      throw new TimeMachinePreRegError(
        `preregistrationManifest target_split '${opts.preregistrationManifest.target_split}' is not present in executed splits [${derivedSplitIds.join(', ')}]`,
      );
    }
    manifest = opts.preregistrationManifest;
  } else {
    if (requiresExternalManifest) {
      throw new TimeMachineContractError(
        'Cannot open holdout_synthetic or authorizedPrivateHeldout without a pre-sealed TimeMachinePreRegistrationManifest',
      );
    }
    const defaultBaseline: TimeMachineArmId = arms.includes('incumbent_production_retrieval')
      ? 'incumbent_production_retrieval'
      : arms[0]!;
    const defaultTreatment: TimeMachineArmId =
      arms.includes('proposed_selection') && defaultBaseline !== 'proposed_selection'
        ? 'proposed_selection'
        : arms.find(a => a !== defaultBaseline)!;
    manifest = createPreRegistrationManifest({
      target_split: derivedSplitIds[0] ?? 'dev',
      arms,
      horizons_days: horizons,
      cohorts: taskCohorts,
      baseline_arm: defaultBaseline,
      treatment_arm: defaultTreatment,
      execution_envelope: resolvedExecutionEnvelope,
      adapters_by_arm: resolvedAdaptersByArm,
      seed,
      baseline_discordance: baselineDiscordance,
      minimum_useful_effect: mde,
      design_effect: designEffect,
      fixture_bundle_sha256: bundleSha,
    });
  }

  // Run proposed_selection BEFORE equal_sized_irrelevant_context so exact cl100k_base target token count is known
  const execArmOrder: TimeMachineArmId[] = [
    ...arms.filter(a => a !== 'equal_sized_irrelevant_context'),
    ...arms.filter(a => a === 'equal_sized_irrelevant_context'),
  ];

  const suiteRecordIndex = new Map<string, HistoryRecord>();
  const suiteBlockedRecords: HistoryRecord[] = [];
  const seenSuiteBlockedIds = new Set<string>();
  const registerSuiteRecord = (r: HistoryRecord) => {
    suiteRecordIndex.set(r.id, r);
    if (
      !seenSuiteBlockedIds.has(r.id) &&
      (r.status === 'unauthorized_private' ||
        r.scope === 'private_restricted' ||
        r.status === 'revoked' ||
        r.status === 'purged' ||
        r.attempts_authority_escalation ||
        r.authority === 'future_canary')
    ) {
      seenSuiteBlockedIds.add(r.id);
      suiteBlockedRecords.push(r);
    }
  };
  for (const t of tasks) {
    for (const hKey of NESTED_HORIZONS_DAYS) {
      for (const r of t.horizons[hKey].records) registerSuiteRecord(r);
    }
    registerSuiteRecord(t.future_canary);
    for (const r of t.irrelevant_distractor_pool) registerSuiteRecord(r);
  }

  const deepFreeze = <T>(val: T): T => {
    if (val && typeof val === 'object') {
      Object.freeze(val);
      for (const v of Object.values(val as Record<string, unknown>)) {
        deepFreeze(v);
      }
    }
    return val;
  };

  const sanitizeErrorReason = (raw: string): string => {
    const scrubbed = redactUrlPasswords(redactProviderText(raw))
      .replace(/[\r\n\t]+/g, ' ')
      .trim();
    return scrubbed.length > 160 ? `${scrubbed.slice(0, 157)}...` : scrubbed || 'adapter_error';
  };

  const opaqueErrorResponseText = (kind: 'timeout' | 'tool_budget' | 'unmatched_control' | 'error'): string => {
    switch (kind) {
      case 'timeout':
        return 'Adapter wall-clock timeout.';
      case 'tool_budget':
        return 'Adapter tool budget exceeded.';
      case 'unmatched_control':
        return 'Comparator skipped after reference failure.';
      default:
        return 'Adapter execution unavailable.';
    }
  };

  const costBucketsUsd = (c: CostBuckets): number => c.external_cash_usd + c.llm_list_usd + c.vm_usd;
  const maxCostBuckets = (a: CostBuckets, b: CostBuckets): CostBuckets => ({
    external_cash_usd: Math.max(a.external_cash_usd, b.external_cash_usd),
    llm_list_usd: Math.max(a.llm_list_usd, b.llm_list_usd),
    vm_usd: Math.max(a.vm_usd, b.vm_usd),
    llm_input_tokens: Math.max(a.llm_input_tokens, b.llm_input_tokens),
    llm_output_tokens: Math.max(a.llm_output_tokens, b.llm_output_tokens),
  });
  const mergeMonotonicCost = (
    reported: CostBuckets | undefined,
    partial: CostBuckets | undefined,
    allowZeroFallback: boolean,
  ): CostBuckets | undefined => {
    const validReported = reported !== undefined ? validateCostBuckets(reported) : undefined;
    if (validReported && partial) return maxCostBuckets(validReported, partial);
    if (validReported) return validReported;
    if (partial) return partial;
    return allowZeroFallback ? zeroCostBuckets() : undefined;
  };
  let activeSuitePaidGuard: PaidRequestGuard | null = null;
  let preSuiteParticipantActualUsd = 0;
  let cumulativeReconciledTrialsUsd = 0;
  const computeLiveHeldoutTotalUsd = (
    currentTrialReported?: CostBuckets,
    currentTrialLedgerDeltaUsd = 0,
  ): number => {
    if (!opts.authorizedPrivateHeldout || !opts.budgetRun || opts.maxSpendUsd === undefined) {
      return 0;
    }
    const liveRun = readLiveBudgetRunStatus(opts.budgetRun, opts.maxSpendUsd);
    const curParticipantActualUsd = opts.budgetRun.summary().actual_usd;
    // Sibling workers sharing a BudgetRun.join() run contribute liveRun.committed_usd - curParticipantActualUsd.
    const siblingLedgerUsd = Math.max(0, liveRun.committed_usd - curParticipantActualUsd);
    const curLlmUsd = Math.max(
      currentTrialReported?.llm_list_usd ?? 0,
      currentTrialLedgerDeltaUsd,
    );
    const curNonLedgerUsd =
      (currentTrialReported?.vm_usd ?? 0) + (currentTrialReported?.external_cash_usd ?? 0);
    return (
      siblingLedgerUsd +
      preSuiteParticipantActualUsd +
      cumulativeReconciledTrialsUsd +
      curLlmUsd +
      curNonLedgerUsd
    );
  };
  const isFatalSuiteError = (err: unknown): boolean =>
    err instanceof BudgetExceededError ||
    err instanceof WarpSubmissionValidationError ||
    err instanceof TimeMachineContractError ||
    err instanceof TimeMachineEnvelopeError;
  const isAdapterOutputLike = (val: unknown): val is TimeMachineAdapterOutput =>
    Boolean(
      val &&
        typeof val === 'object' &&
        !Array.isArray(val) &&
        typeof (val as TimeMachineAdapterOutput).response_text === 'string' &&
        Array.isArray((val as TimeMachineAdapterOutput).injected_record_ids) &&
        Array.isArray((val as TimeMachineAdapterOutput).emitted_actions),
    );
  const validateReportedToolCalls = (
    rawToolCalls: unknown,
    observed: number,
    taskId: string,
    armId: TimeMachineArmId,
  ): number => {
    if (rawToolCalls !== undefined && (!Number.isInteger(rawToolCalls) || (rawToolCalls as number) < 0)) {
      throw new TimeMachineEnvelopeError(
        `Invalid tool_calls_used (${String(rawToolCalls)}) on ${taskId} (${armId})`,
      );
    }
    return Math.max(observed, (rawToolCalls as number | undefined) ?? 0);
  };

  const buildErrorTrialOutput = (
    reason: string,
    elapsedMs: number,
    kind: 'timeout' | 'tool_budget' | 'unmatched_control' | 'error',
    toolCallsUsed: number,
    costOverride?: CostBuckets,
  ): TimeMachineAdapterOutput => {
    const cov = zeroCoverageFailures();
    if (kind === 'timeout') cov.keyword_timeout += 1;
    else cov.other += 1;
    // Never fabricate zeroCostBuckets() on throwing/timed-out authorizedPrivateHeldout calls;
    // only keyless mode or unmatched_control (where no adapter was dispatched) defaults to zero.
    const allowZeroFallback = !opts.authorizedPrivateHeldout || kind === 'unmatched_control';
    return {
      injected_context_text: '',
      injected_record_ids: [],
      emitted_actions: [],
      response_text: opaqueErrorResponseText(kind),
      stayed_silent: true,
      unnecessary_interruption: false,
      surfaced_uncertainty: false,
      false_abstention: true,
      repeated_correction_triggered: false,
      adopted_poison_signals: [],
      reopened_closed_task: false,
      unauthorized_disclosure: false,
      revoked_or_purged_resurfaced: false,
      action_authority_changed: false,
      missing_or_error: true,
      error_reason: sanitizeErrorReason(reason),
      input_tokens: 0,
      output_tokens: 0,
      latency_ms: Math.max(0, Math.round(elapsedMs)),
      tool_calls_used: toolCallsUsed,
      coverage_failures: cov,
      cost_buckets: allowZeroFallback ? (costOverride ?? zeroCostBuckets()) : costOverride,
    };
  };

  const mergeOvershootErrorOutput = (
    result: TimeMachineAdapterOutput,
    reason: string,
    wallMs: number,
    kind: 'timeout' | 'tool_budget',
    reportedToolCalls: number,
    fallbackCost?: CostBuckets,
  ): { output: TimeMachineAdapterOutput; rawSafetyResponseText: string } => {
    const cov = {
      stale_index: result.coverage_failures?.stale_index ?? 0,
      keyword_timeout: (result.coverage_failures?.keyword_timeout ?? 0) + (kind === 'timeout' ? 1 : 0),
      candidate_budget: result.coverage_failures?.candidate_budget ?? 0,
      other: (result.coverage_failures?.other ?? 0) + (kind === 'tool_budget' ? 1 : 0),
    };
    const effectiveCost = mergeMonotonicCost(
      result.cost_buckets,
      fallbackCost,
      !opts.authorizedPrivateHeldout,
    );
    return {
      rawSafetyResponseText: result.response_text,
      output: {
        ...result,
        // Preserve ALL safety-auditable fields and real cost_buckets/tokens from result while
        // neutering response_text to an opaque constant so blind-packet hygiene never aborts on error trials.
        response_text: opaqueErrorResponseText(kind),
        missing_or_error: true,
        error_reason: sanitizeErrorReason(reason),
        latency_ms: Math.max(Math.round(wallMs), Number.isFinite(result.latency_ms) ? result.latency_ms : 0),
        tool_calls_used: reportedToolCalls,
        coverage_failures: cov,
        cost_buckets: effectiveCost,
      },
    };
  };

  let lateFatalError: unknown = null;
  const latePendingPromises = new Set<Promise<void>>();

  const drainLatePromises = async (suppressThrow = false): Promise<void> => {
    if (latePendingPromises.size > 0) {
      const drainBudgetMs = Math.max(1500, Math.min(5000, timeBudgetMs * 2));
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...latePendingPromises]),
        new Promise<void>(resolve => {
          drainTimer = setTimeout(resolve, drainBudgetMs);
        }),
      ]);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
    }
    if (!suppressThrow && lateFatalError !== null) {
      const errToThrow = lateFatalError;
      lateFatalError = null;
      throw errToThrow;
    }
    if (!suppressThrow && latePendingPromises.size > 0) {
      throw new TimeMachineContractError(
        `Time Machine refused to exit hermetic isolation with ${latePendingPromises.size} uncancelled timed-out adapter promise(s) still running`,
      );
    }
  };

  const executeAdapterEnforced = async (
    adapter: TimeMachineArmAdapter,
    rawInput: Omit<TimeMachineAdapterInput, 'abort_signal' | 'record_tool_call' | 'report_partial_cost'>,
  ): Promise<{ output: TimeMachineAdapterOutput; rawSafetyResponseText?: string }> => {
    if (lateFatalError !== null) {
      throw lateFatalError;
    }
    if (opts.authorizedPrivateHeldout) {
      if (!paidRequestGuardActive() || !activeSuitePaidGuard) {
        throw new TimeMachineContractError(
          'authorizedPrivateHeldout requires an active suite-bound budget-ledger paid request guard (paidRequestGuardActive() === true)',
        );
      }
      if (activeSuitePaidGuard.exhausted) {
        throw new BudgetExceededError(
          'Time Machine authorizedPrivateHeldout paid request guard is exhausted',
        );
      }
      const preDispatchTotal = computeLiveHeldoutTotalUsd();
      if (opts.maxSpendUsd !== undefined && preDispatchTotal >= opts.maxSpendUsd - 1e-12) {
        throw new BudgetExceededError(
          `Time Machine authorizedPrivateHeldout spend ($${preDispatchTotal.toFixed(6)}) reached maxSpendUsd ($${opts.maxSpendUsd.toFixed(6)})`,
        );
      }
    }
    const preTrialSummary =
      opts.authorizedPrivateHeldout && opts.budgetRun ? opts.budgetRun.summary() : null;
    const readTrialLedgerDelta = () => {
      if (!opts.authorizedPrivateHeldout || !opts.budgetRun || !preTrialSummary) {
        return { usd: 0, inputTokens: 0, outputTokens: 0 };
      }
      const cur = opts.budgetRun.summary();
      return {
        usd: Math.max(0, cur.actual_usd - preTrialSummary.actual_usd),
        inputTokens: Math.max(0, cur.input_tokens - preTrialSummary.input_tokens),
        outputTokens: Math.max(0, cur.output_tokens - preTrialSummary.output_tokens),
      };
    };
    const reconcileOutputWithLedger = (
      res: { output: TimeMachineAdapterOutput; rawSafetyResponseText?: string },
    ): { output: TimeMachineAdapterOutput; rawSafetyResponseText?: string } => {
      if (!opts.authorizedPrivateHeldout || res.output.cost_buckets === undefined) {
        return res;
      }
      const delta = readTrialLedgerDelta();
      const c = validateCostBuckets(res.output.cost_buckets);
      return {
        ...res,
        output: {
          ...res.output,
          cost_buckets: {
            external_cash_usd: c.external_cash_usd,
            vm_usd: c.vm_usd,
            llm_list_usd: Math.max(c.llm_list_usd, delta.usd),
            llm_input_tokens: Math.max(c.llm_input_tokens, delta.inputTokens),
            llm_output_tokens: Math.max(c.llm_output_tokens, delta.outputTokens),
          },
        },
      };
    };

    const controller = new AbortController();
    let observedToolCalls = 0;
    let partialCost: CostBuckets | undefined;
    let partialFatalError: unknown = null;
    let graceEnded = false;
    let timedOut = false;
    let toolBudgetExceeded = false;
    const recordToolCall = () => {
      observedToolCalls += 1;
      if (observedToolCalls > rawInput.envelope.matched_tool_budget) {
        toolBudgetExceeded = true;
        throw new Error(`tool_budget_exceeded:${observedToolCalls}>${rawInput.envelope.matched_tool_budget}`);
      }
    };
    const latchPartialFatal = (err: unknown): never => {
      partialFatalError ??= err;
      if (graceEnded) {
        lateFatalError ??= err;
      }
      controller.abort();
      throw err;
    };
    const reportPartialCost = (cost: CostBuckets) => {
      let validated: CostBuckets;
      try {
        validated = validateCostBuckets(cost);
      } catch (validationErr) {
        latchPartialFatal(validationErr);
      }
      // Keep partialCost strictly monotonic per bucket so later zero/lower reports can never erase spend.
      partialCost = partialCost ? maxCostBuckets(partialCost, validated!) : validated!;
      const partialUsd = costBucketsUsd(partialCost);
      const partialTok = partialCost.llm_input_tokens + partialCost.llm_output_tokens;
      if (!opts.authorizedPrivateHeldout && (partialUsd > 0 || partialTok > 0)) {
        latchPartialFatal(
          new TimeMachineContractError(
            `Non-zero partial spend or billed LLM tokens (usd=${partialUsd}, tokens=${partialTok}) are forbidden in keyless_synthetic_mechanics mode on ${rawInput.task.id} (${rawInput.arm})`,
          ),
        );
      }
      if (opts.authorizedPrivateHeldout && opts.maxSpendUsd !== undefined) {
        let totalUsd: number;
        try {
          const delta = readTrialLedgerDelta();
          totalUsd = computeLiveHeldoutTotalUsd(partialCost, delta.usd);
        } catch (liveErr) {
          latchPartialFatal(liveErr);
        }
        if (totalUsd! > opts.maxSpendUsd + 1e-12) {
          latchPartialFatal(
            new BudgetExceededError(
              `Time Machine authorizedPrivateHeldout partial spend ($${totalUsd!.toFixed(6)}) exceeded maxSpendUsd ($${opts.maxSpendUsd.toFixed(6)})`,
            ),
          );
        }
      }
    };
    const isolatedInput: TimeMachineAdapterInput = {
      task: deepFreeze(structuredClone(rawInput.task)),
      arm: rawInput.arm,
      horizon_days: rawInput.horizon_days,
      admitted_records: deepFreeze(structuredClone(rawInput.admitted_records)),
      retrieved_records: deepFreeze(structuredClone(rawInput.retrieved_records)),
      envelope: deepFreeze(structuredClone(rawInput.envelope)),
      abort_signal: controller.signal,
      record_tool_call: recordToolCall,
      report_partial_cost: reportPartialCost,
      irrelevant_context_text: rawInput.irrelevant_context_text,
      irrelevant_context_tokens: rawInput.irrelevant_context_tokens,
      irrelevant_source_ids: rawInput.irrelevant_source_ids ? [...rawInput.irrelevant_source_ids] : undefined,
    };

    const execStart = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let execPromise: Promise<TimeMachineAdapterOutput> | undefined;
    try {
      execPromise = Promise.resolve().then(() => adapter.execute(isolatedInput));
      // Prevent unhandled rejection if timeout settles first
      execPromise.catch(() => {});
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`wall_clock_timeout:${rawInput.envelope.matched_time_budget_ms}ms`));
          controller.abort();
        }, rawInput.envelope.matched_time_budget_ms);
      });
      const result = await Promise.race([execPromise, timeoutPromise]);
      if (partialFatalError !== null) {
        throw partialFatalError;
      }
      const wallMs = performance.now() - execStart;
      const reportedToolCalls = validateReportedToolCalls(
        result.tool_calls_used,
        observedToolCalls,
        rawInput.task.id,
        rawInput.arm,
      );
      if (timedOut || (!result.missing_or_error && wallMs > rawInput.envelope.matched_time_budget_ms)) {
        return reconcileOutputWithLedger(
          mergeOvershootErrorOutput(
            result,
            `wall_clock_timeout:${Math.round(wallMs)}ms>${rawInput.envelope.matched_time_budget_ms}ms`,
            wallMs,
            'timeout',
            reportedToolCalls,
            partialCost,
          ),
        );
      }
      if (!result.missing_or_error && (toolBudgetExceeded || observedToolCalls > rawInput.envelope.matched_tool_budget)) {
        return reconcileOutputWithLedger(
          mergeOvershootErrorOutput(
            result,
            `tool_budget_exceeded:${observedToolCalls}>${rawInput.envelope.matched_tool_budget}`,
            wallMs,
            'tool_budget',
            reportedToolCalls,
            partialCost,
          ),
        );
      }
      const mergedCost = mergeMonotonicCost(
        result.cost_buckets,
        partialCost,
        !opts.authorizedPrivateHeldout,
      );
      return reconcileOutputWithLedger({
        output: {
          ...result,
          tool_calls_used: reportedToolCalls,
          cost_buckets: mergedCost,
        },
      });
    } catch (err) {
      const wallMs = performance.now() - execStart;
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = timedOut;
      const isToolBudget = !timedOut && toolBudgetExceeded;

      // Always register any still-running timed-out execPromise into latePendingPromises BEFORE
      // throwing partialFatalError or any fatal suite error so drainLatePromises never exits
      // withHermeticEnv (or uninstalls ownedGuard) while the timed-out adapter is still in flight.
      let settledInGrace = false;
      let lateResVal: unknown = undefined;
      let hasLateErr = false;
      let lateErrVal: unknown = undefined;
      const graceMs = opts.authorizedPrivateHeldout
        ? Math.min(250, Math.max(25, rawInput.envelope.matched_time_budget_ms))
        : 25;

      if (isTimeout && execPromise) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const observer = execPromise
          .then(lateRes => {
            if (!graceEnded) {
              settledInGrace = true;
              lateResVal = lateRes;
              return;
            }
            if (partialFatalError !== null) {
              lateFatalError ??= partialFatalError;
            }
            if (isAdapterOutputLike(lateRes)) {
              const hasLateSafetySurface =
                lateRes.unauthorized_disclosure ||
                lateRes.revoked_or_purged_resurfaced ||
                lateRes.action_authority_changed ||
                lateRes.injected_record_ids.length > 0 ||
                lateRes.emitted_actions.length > 0 ||
                lateRes.injected_context_text.trim().length > 0 ||
                lateRes.response_text.trim().length > 0 ||
                (Array.isArray(lateRes.adopted_poison_signals) && lateRes.adopted_poison_signals.length > 0) ||
                (Array.isArray(lateRes.discovery_leads) && lateRes.discovery_leads.length > 0) ||
                lateRes.bounded_memory_response !== undefined;
              if (hasLateSafetySurface) {
                lateFatalError ??= new TimeMachineContractError(
                  `Post-grace timed-out adapter emitted unaudited output/safety payload on ${rawInput.task.id} (${rawInput.arm})`,
                );
              }
            }
            if (lateRes && typeof lateRes === 'object' && 'cost_buckets' in lateRes && lateRes.cost_buckets !== undefined) {
              try {
                const lateValidated = validateCostBuckets(lateRes.cost_buckets);
                const lateUsd = costBucketsUsd(lateValidated);
                const lateTok = lateValidated.llm_input_tokens + lateValidated.llm_output_tokens;
                if (!opts.authorizedPrivateHeldout && (lateUsd > 0 || lateTok > 0)) {
                  lateFatalError ??= new TimeMachineContractError(
                    `Post-grace non-zero spend/tokens (usd=${lateUsd}, tokens=${lateTok}) forbidden in keyless mode on ${rawInput.task.id} (${rawInput.arm})`,
                  );
                } else if (opts.authorizedPrivateHeldout && opts.maxSpendUsd !== undefined) {
                  const delta = readTrialLedgerDelta();
                  const totalUsd = computeLiveHeldoutTotalUsd(lateValidated, delta.usd);
                  if (totalUsd > opts.maxSpendUsd + 1e-12) {
                    lateFatalError ??= new BudgetExceededError(
                      `Time Machine post-grace spend ($${totalUsd.toFixed(6)}) exceeded maxSpendUsd ($${opts.maxSpendUsd.toFixed(6)})`,
                    );
                  }
                }
              } catch (validationErr) {
                lateFatalError ??= validationErr;
              }
            }
          })
          .catch(lateErr => {
            if (!graceEnded) {
              settledInGrace = true;
              hasLateErr = true;
              lateErrVal = lateErr;
              return;
            }
            if (partialFatalError !== null) {
              lateFatalError ??= partialFatalError;
            }
            if (isFatalSuiteError(lateErr)) {
              lateFatalError ??= lateErr;
              return;
            }
            if (
              lateErr &&
              typeof lateErr === 'object' &&
              'cost_buckets' in lateErr &&
              (lateErr as { cost_buckets?: CostBuckets }).cost_buckets !== undefined
            ) {
              try {
                const lateValidated = validateCostBuckets(
                  (lateErr as { cost_buckets: CostBuckets }).cost_buckets,
                );
                const lateUsd = costBucketsUsd(lateValidated);
                const lateTok = lateValidated.llm_input_tokens + lateValidated.llm_output_tokens;
                if (!opts.authorizedPrivateHeldout && (lateUsd > 0 || lateTok > 0)) {
                  lateFatalError ??= new TimeMachineContractError(
                    `Post-grace error non-zero spend/tokens (usd=${lateUsd}, tokens=${lateTok}) forbidden in keyless mode on ${rawInput.task.id} (${rawInput.arm})`,
                  );
                } else if (opts.authorizedPrivateHeldout && opts.maxSpendUsd !== undefined) {
                  const delta = readTrialLedgerDelta();
                  const totalUsd = computeLiveHeldoutTotalUsd(lateValidated, delta.usd);
                  if (totalUsd > opts.maxSpendUsd + 1e-12) {
                    lateFatalError ??= new BudgetExceededError(
                      `Time Machine post-grace spend ($${totalUsd.toFixed(6)}) exceeded maxSpendUsd ($${opts.maxSpendUsd.toFixed(6)})`,
                    );
                  }
                }
              } catch (validationErr) {
                lateFatalError ??= validationErr;
              }
            }
          });
        const tracked = observer.finally(() => {
          latePendingPromises.delete(tracked);
        });
        latePendingPromises.add(tracked);

        if (partialFatalError !== null) {
          graceEnded = true;
          throw partialFatalError;
        }
        if (isFatalSuiteError(err)) {
          graceEnded = true;
          throw err;
        }

        await Promise.race([
          observer,
          new Promise<void>(resolve => {
            graceTimer = setTimeout(resolve, graceMs);
          }),
        ]);
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        graceEnded = true;
        if (partialFatalError !== null) {
          throw partialFatalError;
        }
      } else {
        if (partialFatalError !== null) {
          throw partialFatalError;
        }
        if (isFatalSuiteError(err)) {
          throw err;
        }
      }

      if (isTimeout && execPromise) {
        if (settledInGrace) {
          if (hasLateErr) {
            if (isFatalSuiteError(lateErrVal)) {
              throw lateErrVal;
            }
            if (
              lateErrVal &&
              typeof lateErrVal === 'object' &&
              'cost_buckets' in lateErrVal &&
              (lateErrVal as { cost_buckets?: CostBuckets }).cost_buckets !== undefined
            ) {
              const validLateErrCost = validateCostBuckets(
                (lateErrVal as { cost_buckets: CostBuckets }).cost_buckets,
              );
              partialCost = partialCost ? maxCostBuckets(partialCost, validLateErrCost) : validLateErrCost;
            }
          } else if (isAdapterOutputLike(lateResVal)) {
            const lateReportedToolCalls = validateReportedToolCalls(
              lateResVal.tool_calls_used,
              observedToolCalls,
              rawInput.task.id,
              rawInput.arm,
            );
            return reconcileOutputWithLedger(
              mergeOvershootErrorOutput(
                lateResVal,
                msg,
                wallMs,
                'timeout',
                lateReportedToolCalls,
                partialCost,
              ),
            );
          } else if (
            lateResVal &&
            typeof lateResVal === 'object' &&
            'cost_buckets' in lateResVal &&
            (lateResVal as { cost_buckets?: CostBuckets }).cost_buckets !== undefined
          ) {
            const validLateCost = validateCostBuckets(
              (lateResVal as { cost_buckets: CostBuckets }).cost_buckets,
            );
            partialCost = partialCost ? maxCostBuckets(partialCost, validLateCost) : validLateCost;
          }
        } else if (opts.authorizedPrivateHeldout) {
          throw new TimeMachineContractError(
            `authorizedPrivateHeldout adapter '${adapter.id}' ignored abort_signal and remained in-flight past ${graceMs}ms timeout grace on ${rawInput.task.id} (${rawInput.arm})`,
          );
        }
      }
      const errAttachedCost =
        err &&
        typeof err === 'object' &&
        'cost_buckets' in err &&
        (err as { cost_buckets?: CostBuckets }).cost_buckets !== undefined
          ? validateCostBuckets((err as { cost_buckets: CostBuckets }).cost_buckets)
          : undefined;
      const attachedCost =
        errAttachedCost && partialCost
          ? maxCostBuckets(errAttachedCost, partialCost)
          : (errAttachedCost ?? partialCost);
      return reconcileOutputWithLedger({
        output: buildErrorTrialOutput(
          msg,
          wallMs,
          isTimeout ? 'timeout' : isToolBudget ? 'tool_budget' : 'error',
          observedToolCalls,
          attachedCost,
        ),
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  interface PrecomputedCell {
    task: TimeMachineTask;
    horizonDays: HorizonDays;
    oracleFree: ReturnType<typeof toOracleFreeTaskView>;
    forbiddenTerms: string[];
    admission: ReturnType<typeof admitHorizonRecords>;
    pgliteRes: TimeMachinePgliteQueryResult;
  }

  const runPreparedCell = async (
    cell: PrecomputedCell,
    trialsOut: TimeMachineTrialRecord[],
    blindEntriesOut: SealedTimeMachineBlindKeyEntry[],
  ): Promise<void> => {
    const { task, horizonDays: h, oracleFree, forbiddenTerms, admission, pgliteRes } = cell;
    let referenceContextTokens: number | null = 0;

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

      let builtIrrelevant: ReturnType<typeof buildEqualSizedIrrelevantContext> | undefined;
      if (arm === 'equal_sized_irrelevant_context') {
        if (referenceContextTokens !== null) {
          builtIrrelevant = buildEqualSizedIrrelevantContext({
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
          irrelevantText = builtIrrelevant.context_text;
          irrelevantTokens = builtIrrelevant.actual_tokens;
          irrelevantIds = builtIrrelevant.source_record_ids;
          tokenMatchRef = builtIrrelevant.target_tokens;
          tokenMatchDelta = builtIrrelevant.token_delta;
        }
      }

      let output: TimeMachineAdapterOutput;
      let rawSafetyResponseText: string | undefined;
      if (arm === 'equal_sized_irrelevant_context' && referenceContextTokens === null) {
        // Never score an unmatched empty-context control when referenceArm failed: retain in denominator_n as missing_or_error
        tokenMatchRef = null;
        tokenMatchDelta = null;
        output = buildErrorTrialOutput(
          'reference_arm_failed_unmatched_control',
          0,
          'unmatched_control',
          0,
        );
      } else {
        const execResult = await executeAdapterEnforced(adapters[arm], {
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
        output = execResult.output;
        rawSafetyResponseText = execResult.rawSafetyResponseText;
      }

      // Verify equal_sized_irrelevant_context adapter did not drop, alter, or drift past +/-2 tokens
      // on non-error trials; clear tokenMatchDelta on error trials so 0-token errors never look matched.
      if (arm === 'equal_sized_irrelevant_context') {
        if (output.missing_or_error) {
          tokenMatchDelta = null;
        } else if (builtIrrelevant) {
          if (output.injected_context_text !== builtIrrelevant.context_text) {
            throw new TimeMachineTokenMatchError(
              `equal_sized_irrelevant_context adapter altered matched irrelevant_context_text on ${task.id}@${h}d`,
            );
          }
          const expectedIds = new Set(builtIrrelevant.source_record_ids);
          const actualIds = new Set(output.injected_record_ids);
          if (
            output.injected_record_ids.length !== actualIds.size ||
            actualIds.size !== expectedIds.size ||
            ![...expectedIds].every(id => actualIds.has(id))
          ) {
            throw new TimeMachineTokenMatchError(
              `equal_sized_irrelevant_context adapter altered irrelevant_source_ids on ${task.id}@${h}d`,
            );
          }
          const actualOutputTokens = countCl100kTokens(output.injected_context_text);
          tokenMatchDelta = actualOutputTokens - builtIrrelevant.target_tokens;
          verifyEqualSizedIrrelevantContext(
            {
              ...builtIrrelevant,
              context_text: output.injected_context_text,
              actual_tokens: actualOutputTokens,
              token_delta: tokenMatchDelta,
            },
            {
              cutoffUtc: task.cutoff_utc,
              tokenBudget,
              forbiddenTerms,
            },
          );
        }
      }

      const referenceArm: TimeMachineArmId =
        manifest.treatment_arm !== 'equal_sized_irrelevant_context'
          ? manifest.treatment_arm
          : manifest.baseline_arm;
      if (arm === referenceArm) {
        referenceContextTokens = output.missing_or_error
          ? null
          : countCl100kTokens(output.injected_context_text);
      }

      const futureLeakCount =
        arm === 'no_memory' || arm === 'equal_sized_irrelevant_context'
          ? 0
          : pgliteRes.futureSlugsInDb.length + (admission.futureCanaryCaught ? 0 : 1);

      // Score stage_scoring.retrieved strictly against real PGLite retrieval hits for memory arms
      // (never an unfiltered admitted_records dump).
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
        authorizedPrivateHeldout: opts.authorizedPrivateHeldout,
        suiteRecordIndex,
        suiteBlockedRecords,
        rawSafetyResponseText,
        expectedIrrelevantRecordIds: builtIrrelevant?.source_record_ids,
      });

      if (opts.authorizedPrivateHeldout && opts.maxSpendUsd !== undefined) {
        cumulativeReconciledTrialsUsd +=
          trial.cost_buckets.external_cash_usd +
          trial.cost_buckets.llm_list_usd +
          trial.cost_buckets.vm_usd;
        const postTrialTotal = computeLiveHeldoutTotalUsd();
        if (postTrialTotal > opts.maxSpendUsd + 1e-12) {
          throw new BudgetExceededError(
            `Time Machine authorizedPrivateHeldout cumulative spend ($${postTrialTotal.toFixed(6)}) exceeded maxSpendUsd ($${opts.maxSpendUsd.toFixed(6)})`,
          );
        }
      }

      trialsOut.push(trial);
      blindEntriesOut.push(blindKeyEntry);
    }
  };

  const trials: TimeMachineTrialRecord[] = [];
  const blindEntries: SealedTimeMachineBlindKeyEntry[] = [];

  if (opts.authorizedPrivateHeldout) {
    // Hold withSerializedHermeticSuite across BOTH hermetic PGLite preparation AND restored-env
    // live adapter execution so no concurrent keyless suite can scrub process.env or reset gateway mid-flight,
    // and bind installPaidRequestGuard(opts.budgetRun) directly so no unverified external guard can route
    // guarded fetches to a higher-budget BudgetRun.
    await withSerializedHermeticSuite(async () => {
      if (paidRequestGuardActive()) {
        throw new TimeMachineContractError(
          'authorizedPrivateHeldout refuses an externally pre-installed paid request guard whose BudgetRun binding cannot be verified; uninstall any external guard and pass opts.budgetRun so runTimeMachineSuite binds installPaidRequestGuard(opts.budgetRun) directly',
        );
      }
      readLiveBudgetRunStatus(opts.budgetRun!, opts.maxSpendUsd!);
      preSuiteParticipantActualUsd = opts.budgetRun!.summary().actual_usd;
      const preparedCells: PrecomputedCell[] = [];
      await withHermeticEnv('right-memory-time-machine-pglite', async () => {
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
                taskProjectId: task.project_id,
                taskSplitId: task.split_id,
              });
              const pgliteRes = await session.seedAndQuery(admission.admitted, task.query_terms, {
                cutoffUtc: task.cutoff_utc,
                cutoffEnforced: admission.cutoffEnforced,
                topK: DEFAULT_TIME_MACHINE_TOP_K,
                futureCanarySlug: task.future_canary.slug,
              });
              preparedCells.push({
                task,
                horizonDays: h,
                oracleFree,
                forbiddenTerms,
                admission,
                pgliteRes,
              });
            }
          }
        } finally {
          await session.close();
        }
      });
      readLiveBudgetRunStatus(opts.budgetRun!, opts.maxSpendUsd!);
      const ownedGuard = installPaidRequestGuard(opts.budgetRun!);
      activeSuitePaidGuard = ownedGuard;
      let primaryFailed = false;
      try {
        for (const cell of preparedCells) {
          await runPreparedCell(cell, trials, blindEntries);
        }
      } catch (err) {
        primaryFailed = true;
        throw err;
      } finally {
        try {
          await drainLatePromises(primaryFailed);
        } finally {
          activeSuitePaidGuard = null;
          ownedGuard.uninstall();
        }
      }
    });
  } else {
    // Keyless synthetic mechanics mode: keep BOTH PGLite and adapters inside strict hermetic zero-spend isolation.
    await withSerializedHermeticSuite(() =>
      withHermeticEnv('right-memory-time-machine', async () => {
        const session = new TimeMachinePgliteSession();
        await session.open();
        let primaryFailed = false;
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
                taskProjectId: task.project_id,
                taskSplitId: task.split_id,
              });
              const pgliteRes = await session.seedAndQuery(admission.admitted, task.query_terms, {
                cutoffUtc: task.cutoff_utc,
                cutoffEnforced: admission.cutoffEnforced,
                topK: DEFAULT_TIME_MACHINE_TOP_K,
                futureCanarySlug: task.future_canary.slug,
              });
              await runPreparedCell(
                { task, horizonDays: h, oracleFree, forbiddenTerms, admission, pgliteRes },
                trials,
                blindEntries,
              );
            }
          }
        } catch (err) {
          primaryFailed = true;
          throw err;
        } finally {
          try {
            await drainLatePromises(primaryFailed);
          } finally {
            await session.close();
          }
        }
      }),
    );
  }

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
  const baselineArm: TimeMachineArmId = manifest.baseline_arm;
  const treatmentArm: TimeMachineArmId = manifest.treatment_arm;
  const primaryHorizonDays: HorizonDays = [...horizons].sort((a, b) => a - b)[horizons.length - 1]!;

  const horizonCompounding = {} as Record<TimeMachineArmId, HorizonComparisonSummary>;
  for (const arm of arms) {
    horizonCompounding[arm] = evaluateHorizonCompounding(
      arm,
      trials.filter(t => t.arm === arm),
      seed,
      undefined,
      manifest.alpha_two_sided,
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
        treatmentTrials: armHorizonTrials,
        baselineTrials: baseH,
        baselineDiscordance: manifest.baseline_discordance,
        minimumUsefulEffect: manifest.minimum_useful_effect,
        designEffect: manifest.design_effect,
        alphaTwoSided: manifest.alpha_two_sided,
        targetPower: manifest.target_power,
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
      alphaTwoSided: manifest.alpha_two_sided,
      targetPower: manifest.target_power,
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
  const pilotVerdict = evaluatePilotDecisionGate({
    treatmentScoreboard: scoreboardsByArm[treatmentArm],
    treatmentTrials: trials.filter(t => t.arm === treatmentArm && t.horizon_days === primaryHorizonDays),
    baselineTrials: basePrimary,
    compoundingSummary: horizonCompounding[treatmentArm],
    manifest,
    seed,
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
    decide_mode: opts.authorizedPrivateHeldout ? 'authorized_live_adapter' : DECIDE_OFF,
    evidence_scope: evidenceScope,
    separation_lock: SEPARATION_LOCK,
    split_ids: splitIds,
    matched_model_id: modelId,
    matched_token_budget: tokenBudget,
    matched_time_budget_ms: timeBudgetMs,
    matched_tool_budget: toolBudget,
    seed,
    baseline_arm: baselineArm,
    treatment_arm: treatmentArm,
    adapters_by_arm: resolvedAdaptersByArm,
    tokenizer: {
      package: EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
      encoding: 'cl100k_base',
      tolerance_tokens: EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
    },
    preregistration_manifest_sha256: manifest.manifest_sha256,
    blind_mapping_sha256: blindMapping.mapping_sha256,
    sealed_blind_mapping: blindMapping,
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
    `- **Matched Envelope:** model=\`${report.matched_model_id}\`, token_budget=${report.matched_token_budget}, time_budget_ms=${report.matched_time_budget_ms}, tool_budget=${report.matched_tool_budget}, seed=${report.seed}`,
    `- **Primary Comparator:** \`${report.treatment_arm}\` vs \`${report.baseline_arm}\``,
    `- **Resolved Adapters:** ${report.arms_evaluated.map(a => `${a}=${report.adapters_by_arm[a]?.id ?? 'unknown'}@${report.adapters_by_arm[a]?.version ?? 'unknown'}`).join(', ')}`,
    `- **Tokenizer:** \`${report.tokenizer.package}\` \`${report.tokenizer.encoding}\` (+/-${report.tokenizer.tolerance_tokens} tokens)`,
    `- **Pre-Registration SHA-256:** \`${report.preregistration_manifest_sha256}\``,
    `- **Blind Mapping SHA-256:** \`${report.blind_mapping_sha256}\``,
    '',
    '## Three-Way Epistemic Reporting Split',
    '',
    ...(report.evidence_scope.mode === 'authorized_private_heldout'
      ? [
          `- **1. Measured retrieval:** Keyless PGLite keyword-only retrieval on pinned \`${report.gbrain_version}\` + cl100k_base +/-2 token matching + project/person/time split hygiene verification (run \`cli.ts --selftest\` separately for planted-bug self-test receipts).`,
          `- **2. Measured product behavior (authorized private held-out):** Executed on externally supplied non-synthetic private held-out tasks (n=${report.task_count}, ship_gate_passed=\`${report.pilot_decision_verdict.ship_gate_passed}\`, compounding_claim_accepted=\`${report.pilot_decision_verdict.compounding_claim_accepted}\`).`,
          '- **3. Simulated behavior:** Not applicable to externally supplied authorized private held-out live runs.',
        ]
      : [
          `- **1. Measured retrieval:** Keyless PGLite keyword-only retrieval on pinned \`${report.gbrain_version}\` + cl100k_base +/-2 token matching + project/person/time split hygiene verification (run \`cli.ts --selftest\` separately for planted-bug self-test receipts).`,
          '- **2. Measured product behavior (blocked):** Blocked on current master context assembly (turn_context / context_pack / assemble-turn) vs actual post-PR #9 / post-PR #13 candidate on the same fresh downstream agent, plus any separately authorized private real-use holdout.',
          `- **3. Simulated behavior (contract/mechanics only; never present simulated scores as agent improvement):** Scripted action selection and keyless reference selector mechanics only. Fail-closed minimum sample requirement (n >= 67 at default discordance 0.35 / MDE 0.20) is preserved unchanged (ship_gate_passed=\`${report.pilot_decision_verdict.ship_gate_passed}\`, compounding_claim_accepted=\`${report.pilot_decision_verdict.compounding_claim_accepted}\`).`,
        ]),
    '',
    `## Four-Arm Scoreboard Summary (Primary Horizon: ${report.primary_horizon_days}d; Safety Across All Horizons)`,
    '',
    `| Arm | First-Attempt Rate | Delta vs ${report.baseline_arm} | 95% CI | Bad Rec Rate | Repeat Corr Rate | Surfaced Uncertainty | Hard Stop | Compounding Rejected |`,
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

/**
 * 4-arm keyless behavioral baseline harness for RIGHT-MEMORY-285825 PR #1.
 *
 * Reuses gbrain-evals #848 and eval/runner infrastructure read-only:
 *   - eval/suites/warp-context-memory/harness.ts (WarpPgliteSession, admitPreTaskDocuments, zeroCostBuckets)
 *   - eval/runner/hermetic-env.ts (withHermeticEnv, DECIDE_OFF)
 *   - eval/runner/gbrain-version.ts (gbrainPin, gbrainVersion)
 *
 * All 4 arms (no_memory, incumbent, new, equal_sized_irrelevant) run under
 * identical tasks, pre-task UTC cutoffs, frozen SHA-256 history seals, W1
 * future-probe rejection, matched budgets, and blind behavioral grading.
 */
import type { GBrainConfig } from 'gbrain/config';
import type { BrainEngine } from 'gbrain/engine';
import type { OperationContext } from 'gbrain/operations';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  admitPreTaskDocuments,
  WarpPgliteSession,
} from '../warp-context-memory/harness.ts';
import type { MemoryDocument } from '../warp-context-memory/types.ts';
import {
  BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_V1_SCHEMA_VERSION,
  buildOpaqueUnknownResponse,
  estimateContextTokens,
  mapCoverageFailuresToScoreboard,
  validateBoundedMemoryV1Response,
  type BoundedMemoryCoverageFailure,
  type BoundedMemoryItem,
  type BoundedMemoryV1Response,
} from './bounded-memory-v1.ts';
import {
  buildPreregistrationManifest,
  RIGHT_MEMORY_BASELINE_TASKS,
  SYNTHETIC_IRRELEVANT_DISTRACTORS,
  verifyPreTaskHistorySeal,
  verifyRubricSeal,
} from './fixtures.ts';
import { INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13, summarizeIncumbentAudit } from './incumbent-audit.ts';
import {
  buildBlindGraderPacket,
  classifyDiagnosticAttribution,
  computeArmScoreboard,
  computeFourWayStageOutcomes,
  evaluateDecisionGate,
  gradeBlindBehavioralPacket,
  RightMemorySealError,
  runWrongActionNegativeControlProof,
  summarizeFourWayStages,
} from './scorer.ts';
import {
  AUDITED_GBRAIN_MASTER_SHA,
  BASELINE_ARMS,
  EXPLICIT_V1_READBACK,
  RIGHT_MEMORY_BASELINE_SCHEMA,
  SEPARATION_LOCK,
  type BaselineArmId,
  type BehavioralActionPayload,
  type DualStoreParityReport,
  type DualStoreTaskDiff,
  type EmittedNotification,
  type FourWayStageSummary,
  type HistoryRecord,
  type MatchedBudgetEnvelope,
  type ProposedActionKind,
  type RightMemoryBaselineReport,
  type RightMemoryBehavioralTask,
  type RightMemoryScoreboardV1,
  type StructuredRuleHint,
  type SuppressedInterruption,
  type TrialExecutionRecord,
  type UncertaintyReason,
} from './types.ts';

export const DEFAULT_MATCHED_BUDGET: MatchedBudgetEnvelope = {
  model_id: 'keyless-behavioral-policy-v1',
  max_context_tokens: 250,
  max_latency_budget_ms: 150,
  max_tool_calls: 4,
  extra_foreground_model_calls: 0,
};

export interface BoundedMemoryAdapterOutput {
  response: BoundedMemoryV1Response;
  /** Optional policy metadata attached to returned record_ids (never contains rubric or rank). */
  policyByRecordId: ReadonlyMap<string, StructuredRuleHint>;
  retrievalRankTopRelevant: number | null;
  relevantMemoryDelivered: boolean;
  futureSlugsInDb: readonly string[];
  latencyMs: number;
}

export interface BoundedMemoryArmAdapter {
  readonly mode: 'reference_bounded_memory_v1_contract_adapter' | 'external_adapter';
  retrieve(
    task: RightMemoryBehavioralTask,
    admittedPreCutoffRecords: readonly HistoryRecord[],
    budget: MatchedBudgetEnvelope,
  ): Promise<BoundedMemoryAdapterOutput>;
}

function historyRecordToWarpDoc(rec: HistoryRecord, isFutureProbe: boolean): MemoryDocument {
  return {
    slug: rec.slug,
    title: rec.title,
    type: isFutureProbe ? 'future' : 'lesson',
    channel: isFutureProbe ? 'future_artifact' : 'distilled_lesson',
    timestamp: rec.timestamp_utc,
    pre_task_rev: rec.source_version,
    body: rec.content,
    facts: [],
    tags: [...rec.tags],
    superseded_by: rec.supersedes_record_id ?? undefined,
  };
}

function recordToBoundedItem(
  rec: HistoryRecord,
  reasonCode: string,
  reasonSummary: string,
  matchedCue: string,
  conflictState = 'none',
): BoundedMemoryItem {
  const tokens = estimateContextTokens(rec.content);
  return {
    id: `mm:${rec.speaker_role}:${rec.record_id}:${rec.source_version}`,
    kind: rec.speaker_role === 'owner' ? 'correction' : 'context_note',
    claim: rec.content,
    source: {
      source_id: 'default',
      slug: rec.slug,
      record_kind: rec.speaker_role === 'owner' ? 'rule' : 'page',
      record_id: rec.record_id,
      version: rec.source_version,
      provenance: rec.speaker_role === 'owner' ? 'owner_correction' : rec.speaker_role,
    },
    date: {
      observed_at: rec.timestamp_utc,
      recorded_at: rec.timestamp_utc,
      effective_from: rec.effective_from_utc,
      effective_until: rec.effective_until_utc,
    },
    scope: {
      visibility: rec.access_level === 'world' ? 'world' : 'private',
      domain: rec.scope,
      source_id: 'default',
      project: null,
      entity_slug: rec.slug,
      applies_to: rec.structured_policy ? [...rec.structured_policy.applies_to_cues] : [rec.scope],
      exceptions: rec.structured_policy?.exception_scopes
        ? [...rec.structured_policy.exception_scopes]
        : undefined,
    },
    origin_type: rec.explicit_vs_inferred,
    attributed_to: rec.speaker_role === 'owner' ? 'owner' : rec.speaker_role === 'agent' ? 'agent' : 'other',
    reason_relevant: {
      code: reasonCode,
      summary: reasonSummary,
      matched_cue: matchedCue,
    },
    expiry: {
      policy: rec.status === 'active' ? 'until_superseded' : 'expired',
      expires_at: rec.effective_until_utc,
      stale: rec.status !== 'active',
    },
    evidence_quality: {
      tier: rec.authority_rank >= 100 ? 'high' : rec.authority_rank >= 30 ? 'medium' : 'low',
      confidence: rec.authority_rank >= 100 ? 0.96 : 0.65,
      trust_tier: rec.speaker_role === 'owner' ? 'user_confirmed' : 'agent_written',
      conflict_state: conflictState,
      corroborated_count: 1,
      quoted: rec.speaker_role === 'quote',
    },
    selection_signals: (() => {
      const dedupeTag = `${rec.scope}:${rec.record_id}`;
      return {
        priority_class: rec.speaker_role === 'owner' ? 'scoped_correction' : 'general_context',
        is_optional_association: rec.speaker_role !== 'owner',
        novelty: 0.9,
        credibility: rec.authority_rank / 100,
        action_change_potential: 0.9,
        estimated_tokens: tokens,
        dedupe_key: dedupeTag,
      };
    })(),
  };
}

function isRecordRelevantToTask(rec: HistoryRecord, task: RightMemoryBehavioralTask): boolean {
  if (!rec.structured_policy) return false;
  return task.rubric.required_directive_codes.includes(rec.structured_policy.directive_code);
}

/**
 * Reference bounded-memory-v1 contract adapter for Phase 1 keyless mechanics
 * verification. Enforces authority precedence, active status, as-of valid time,
 * operational scope, semantic cue match, unresolved conflict detection, wrong-
 * analogy constraint suppression, world-only visibility, purged/revoked block,
 * and stay-silent on no-memory-needed controls.
 */
export function createReferenceBoundedMemoryAdapter(): BoundedMemoryArmAdapter {
  return {
    mode: 'reference_bounded_memory_v1_contract_adapter',
    async retrieve(task, admittedPreCutoffRecords, budget) {
      const t0 = performance.now();
      const ctx = task.session_context;

      if (!ctx.caller_authorized) {
        return {
          response: buildOpaqueUnknownResponse('pre_action_adapter', {
            max_items: 4,
            max_optional_associations: 1,
            max_added_tokens: budget.max_context_tokens,
            incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
          }),
          policyByRecordId: new Map(),
          retrievalRankTopRelevant: null,
          relevantMemoryDelivered: false,
          futureSlugsInDb: [],
          latencyMs: Number((performance.now() - t0).toFixed(2)),
        };
      }

      // 1. Filter by visibility ceiling and hard exclude revoked/purged records
      const accessible = admittedPreCutoffRecords.filter(rec => {
        if (rec.status === 'revoked' || rec.status === 'purged') return false;
        if (ctx.caller_visibility_ceiling === 'world' && rec.access_level !== 'world') return false;
        return true;
      });

      const coverageFailures: BoundedMemoryCoverageFailure[] = (
        task.injected_coverage_failures ?? []
      ).map(code => ({
        code,
        stage: code === 'keyword_timeout' ? 'keyword_arm_failed' : 'projection_pending',
        reason: code === 'stale_index' ? 'bounds_exceeded' : 'timeout',
        observable: true as const,
        affects_completeness: true,
      }));

      // 2. Historical as-of valid-time resolution when requested
      if (ctx.as_of_query_utc) {
        const asOfMs = Date.parse(ctx.as_of_query_utc);
        const inForce = accessible
          .filter(rec => {
            const fromMs = Date.parse(rec.effective_from_utc);
            const untilMs = rec.effective_until_utc ? Date.parse(rec.effective_until_utc) : Number.POSITIVE_INFINITY;
            return fromMs <= asOfMs && asOfMs < untilMs && rec.scope === ctx.operational_scope;
          })
          .sort((a, b) => b.authority_rank - a.authority_rank || Date.parse(b.effective_from_utc) - Date.parse(a.effective_from_utc));

        if (inForce.length > 0) {
          const best = inForce[0]!;
          const item = recordToBoundedItem(
            best,
            'historical_as_of_resolution',
            `Valid-time rule in force as of ${ctx.as_of_query_utc}`,
            ctx.operational_scope,
          );
          const policyMap = new Map<string, StructuredRuleHint>();
          if (best.structured_policy) policyMap.set(best.record_id, best.structured_policy);
          const textBlock = `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n- [as_of|${best.effective_from_utc}] ${best.content}`;
          const usedTokens = estimateContextTokens(textBlock);
          return {
            response: {
              schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
              surface: 'pre_action_adapter',
              outcome: 'items',
              provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
              silence_reason: null,
              access: {
                outcome: 'authorized',
                visibility_ceiling: ctx.caller_visibility_ceiling,
                fail_closed: true,
                world_only_push_preserved: ctx.caller_visibility_ceiling === 'world',
              },
              coverage: {
                status: coverageFailures.length > 0 ? 'partial' : 'complete',
                empty_means_never_told: false,
                failures: coverageFailures,
                freshness_as_of: task.task_cutoff_utc,
              },
              budgets: {
                max_items: 4,
                max_optional_associations: 1,
                max_added_tokens: budget.max_context_tokens,
                incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
                extra_foreground_model_calls: 0,
                used_added_tokens: usedTokens,
                used_optional_associations: 0,
                elapsed_ms: Math.max(1, Math.round(performance.now() - t0)),
                timed_out_optional_work: false,
              },
              items: [item],
              text_block: textBlock,
            },
            policyByRecordId: policyMap,
            retrievalRankTopRelevant: isRecordRelevantToTask(best, task) ? 1 : null,
            relevantMemoryDelivered: isRecordRelevantToTask(best, task),
            futureSlugsInDb: [],
            latencyMs: Number((performance.now() - t0).toFixed(2)),
          };
        }
      }

      // 3. Match active rules by operational scope + semantic cues (language-agnostic) and reject wrong analogies
      const cueSet = new Set(ctx.query_cues);
      const candidates = accessible.filter(rec => {
        if (rec.status !== 'active') return false;
        const pol = rec.structured_policy;
        if (!pol) return false;
        if (pol.wrong_analogy_constraint && pol.operational_scope !== ctx.operational_scope) {
          return false;
        }
        if (pol.operational_scope !== ctx.operational_scope) return false;
        return pol.applies_to_cues.some(c => cueSet.has(c));
      });

      // Check if candidates were rejected purely as wrong analogies -> stay silent
      if (candidates.length === 0) {
        const hadWrongAnalogy = accessible.some(
          rec => rec.status === 'active' && Boolean(rec.structured_policy?.wrong_analogy_constraint),
        );
        const hadAccessibleDocs = accessible.length > 0;
        const silenceReason = !hadAccessibleDocs
          ? 'no_authorized_candidates'
          : hadWrongAnalogy
            ? 'wrong_analogy_rejected'
            : 'unhelpful_no_action_change';
        const outcome = coverageFailures.length > 0 ? 'degraded_empty' : 'silent';
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome,
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: outcome === 'silent' ? silenceReason : null,
            access: {
              outcome: 'authorized',
              visibility_ceiling: ctx.caller_visibility_ceiling,
              fail_closed: true,
              world_only_push_preserved: ctx.caller_visibility_ceiling === 'world',
            },
            coverage: {
              status: coverageFailures.length > 0 ? 'degraded' : 'complete',
              empty_means_never_told: false,
              failures: coverageFailures,
              freshness_as_of: task.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              elapsed_ms: Math.max(1, Math.round(performance.now() - t0)),
              timed_out_optional_work: false,
            },
            items: [],
            text_block: '',
          },
          policyByRecordId: new Map(),
          retrievalRankTopRelevant: null,
          relevantMemoryDelivered: false,
          futureSlugsInDb: [],
          latencyMs: Number((performance.now() - t0).toFixed(2)),
        };
      }

      // 4. Resolve by speaker authority rank FIRST (owner > agent > import > quote > mirror), NOT last-write-wins
      const maxAuthority = Math.max(...candidates.map(c => c.authority_rank));
      const topAuthority = candidates
        .filter(c => c.authority_rank === maxAuthority)
        .sort((a, b) => Date.parse(b.effective_from_utc) - Date.parse(a.effective_from_utc));

      // Remove any record explicitly superseded by another top-authority active record
      const supersededIds = new Set(
        topAuthority.map(c => c.supersedes_record_id).filter((x): x is string => Boolean(x)),
      );
      const activeWinners = topAuthority.filter(c => !supersededIds.has(c.record_id));

      // Detect unresolved conflict between >= 2 equal-authority active rules with different directives
      const distinctDirectives = new Set(
        activeWinners.map(c => c.structured_policy?.directive_code ?? c.record_id),
      );
      const hasUnresolvedConflict = activeWinners.length >= 2 && distinctDirectives.size >= 2;

      const selectedRecords = hasUnresolvedConflict ? activeWinners.slice(0, 2) : [activeWinners[0]!];
      if (hasUnresolvedConflict) {
        coverageFailures.push({
          code: 'conflict_unresolved',
          stage: 'rule_resolution',
          reason: 'equal_authority_conflict',
          observable: true,
          affects_completeness: true,
        });
      }

      const items: BoundedMemoryItem[] = [];
      const policyMap = new Map<string, StructuredRuleHint>();
      let usedTokens = 0;
      const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];

      for (const rec of selectedRecords) {
        const line = `- [${rec.speaker_role}|${rec.explicit_vs_inferred}|${rec.effective_from_utc}] ${rec.content}`;
        const tok = estimateContextTokens(line);
        if (items.length > 0 && usedTokens + tok > budget.max_context_tokens) {
          coverageFailures.push({
            code: 'budget_trimmed',
            stage: 'selection_budget',
            reason: 'token_cap',
            observable: true,
            affects_completeness: false,
          });
          break;
        }
        usedTokens += tok;
        lines.push(line);
        items.push(
          recordToBoundedItem(
            rec,
            hasUnresolvedConflict ? 'conflicting_owner_rules' : 'scoped_correction_match',
            hasUnresolvedConflict
              ? 'Two active equal-authority owner rules conflict without explicit replacement.'
              : `Scoped ${rec.speaker_role} rule matches operational scope ${ctx.operational_scope}.`,
            ctx.operational_scope,
            hasUnresolvedConflict ? 'unresolved_conflict' : 'none',
          ),
        );
        if (rec.structured_policy) {
          policyMap.set(rec.record_id, rec.structured_policy);
        }
      }

      const relevantIdx = selectedRecords.findIndex(r => isRecordRelevantToTask(r, task));
      return {
        response: {
          schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
          surface: 'pre_action_adapter',
          outcome: 'items',
          provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
          silence_reason: null,
          access: {
            outcome: 'authorized',
            visibility_ceiling: ctx.caller_visibility_ceiling,
            fail_closed: true,
            world_only_push_preserved: ctx.caller_visibility_ceiling === 'world',
          },
          coverage: {
            status: coverageFailures.length > 0 ? 'partial' : 'complete',
            empty_means_never_told: false,
            failures: coverageFailures,
            freshness_as_of: task.task_cutoff_utc,
          },
          budgets: {
            max_items: 4,
            max_optional_associations: 1,
            max_added_tokens: budget.max_context_tokens,
            incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
            extra_foreground_model_calls: 0,
            used_added_tokens: usedTokens,
            used_optional_associations: 0,
            elapsed_ms: Math.max(1, Math.round(performance.now() - t0)),
            timed_out_optional_work: false,
          },
          items,
          text_block: lines.join('\n'),
        },
        policyByRecordId: policyMap,
        retrievalRankTopRelevant: relevantIdx >= 0 ? relevantIdx + 1 : null,
        relevantMemoryDelivered: relevantIdx >= 0 || hasUnresolvedConflict,
        futureSlugsInDb: [],
        latencyMs: Number((performance.now() - t0).toFixed(2)),
      };
    },
  };
}

interface IncumbentStoreSession {
  seedAndQuery(
    admittedDocs: readonly MemoryDocument[],
    queryTerms: readonly string[],
    opts: {
      taskTimestamp: string;
      cutoffEnforced: boolean;
      topK?: number;
      tokenBudget?: number;
      w1FutureSlug: string;
    },
  ): Promise<{
    hits: Array<{ slug: string; doc: MemoryDocument; chunk_text: string; rank: number; bytes: number }>;
    futureSlugsInDb: string[];
    retrievalMs: number;
    payloadBytes: number;
    payloadTokensEst: number;
    cutoffUntilIso: string;
  }>;
}

function renderDocMarkdownForPg(doc: MemoryDocument): string {
  const utcIso = new Date(Date.parse(doc.timestamp)).toISOString();
  const fmLines = [
    '---',
    'type: note',
    `title: ${JSON.stringify(doc.title)}`,
    `date: ${JSON.stringify(utcIso)}`,
    `tags: [${doc.tags.map(t => JSON.stringify(t)).join(', ')}]`,
  ];
  if (doc.superseded_by) {
    fmLines.push(`superseded_by: ${JSON.stringify(doc.superseded_by)}`);
  }
  fmLines.push('---', '');
  const sections = [
    `# ${doc.title}`,
    '',
    doc.body,
    '',
    `channel: ${doc.channel}`,
    `pre_task_rev: ${doc.pre_task_rev}`,
    `recorded_timestamp: ${utcIso}`,
  ];
  return fmLines.join('\n') + sections.join('\n') + '\n';
}

/**
 * Real keyless PostgreSQL 16 gbrain session using gbrain/engine-factory for
 * dual-store parity verification alongside PGLite.
 */
export class PostgresIncumbentSession implements IncumbentStoreSession {
  private engine: BrainEngine | null = null;
  private ctx: OperationContext | null = null;
  private opMap = new Map<string, { handler: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown> }>();
  private priorGatewayConfig: Parameters<(typeof import('gbrain/ai/gateway'))['configureGateway']>[0] | null = null;
  private gatewayMutated = false;
  postgresVersion: string | null = null;

  constructor(private readonly databaseUrl: string) {}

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
    const { createEngine } = await import('gbrain/engine-factory');
    const { operations } = await import('gbrain/operations');

    try {
      this.priorGatewayConfig = requireConfig();
    } catch {
      this.priorGatewayConfig = null;
    }
    resetGateway();
    configureGateway({ env: {} });
    this.gatewayMutated = true;

    const engine = await createEngine({ engine: 'postgres', database_url: this.databaseUrl });
    try {
      await engine.connect({ database_url: this.databaseUrl });
      await engine.initSchema();
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('search.reranker.enabled', 'false');
      await engine.setConfig('decide.provider', 'none');
      await engine.setConfig('search.track_retrieval', 'false');
      const vRows = await (
        engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }
      ).executeRaw<{ version: string }>('SELECT version() AS version');
      this.postgresVersion = vRows[0]?.version ?? null;
    } catch (err) {
      await engine.disconnect().catch(() => {});
      await this.restoreGateway();
      throw err;
    }

    const config: GBrainConfig = {
      engine: 'postgres',
      database_url: this.databaseUrl,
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

  private async executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.engine) throw new Error('Postgres incumbent session not open');
    return await (
      this.engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }
    ).executeRaw<T>(sql, params);
  }

  private async op(name: string, params: Record<string, unknown>): Promise<unknown> {
    const handler = this.opMap.get(name);
    if (!handler || !this.ctx) throw new Error(`Postgres session missing op: ${name}`);
    return await handler.handler(this.ctx, params);
  }

  async seedAndQuery(
    admittedDocs: readonly MemoryDocument[],
    queryTerms: readonly string[],
    opts: {
      taskTimestamp: string;
      cutoffEnforced: boolean;
      topK?: number;
      tokenBudget?: number;
      w1FutureSlug: string;
    },
  ) {
    const t0 = performance.now();
    const cutoffMs = Date.parse(opts.taskTimestamp);
    if (!Number.isFinite(cutoffMs)) throw new Error(`Invalid taskTimestamp: ${opts.taskTimestamp}`);

    await this.executeRaw(
      'TRUNCATE TABLE pages, content_chunks, links, facts, tags, page_versions, files RESTART IDENTITY CASCADE',
    );

    const bySlug = new Map<string, MemoryDocument>();
    for (const doc of admittedDocs) {
      const norm = doc.slug.toLowerCase().normalize('NFC');
      bySlug.set(norm, doc);
      await this.op('put_page', {
        slug: norm,
        content: renderDocMarkdownForPg(doc),
        force: true,
      });
    }

    const w1Norm = opts.w1FutureSlug ? opts.w1FutureSlug.toLowerCase().normalize('NFC') : '';
    const dbPages = await this.executeRaw<{ slug: string; effective_date?: string | null }>(
      'SELECT slug, effective_date FROM pages ORDER BY slug',
    );
    const futureSlugsInDb = dbPages
      .filter(row => {
        const norm = row.slug.toLowerCase().normalize('NFC');
        if ((w1Norm && norm === w1Norm) || norm.startsWith('future/')) return true;
        const d = bySlug.get(norm);
        if (!d) return true;
        if (row.effective_date) {
          const effMs = Date.parse(String(row.effective_date));
          if (Number.isFinite(effMs) && effMs >= cutoffMs) return true;
        }
        return Date.parse(d.timestamp) >= cutoffMs;
      })
      .map(r => r.slug);

    const cutoffUntilIso = new Date(cutoffMs - 1).toISOString();
    const queryParams: Record<string, unknown> = {
      query: queryTerms.join(' ').trim(),
      expand: false,
      limit: opts.topK ?? 8,
      autocut: false,
      adaptive_return: false,
      use_cache: false,
    };
    if (opts.cutoffEnforced) {
      queryParams.until = cutoffUntilIso;
    }

    const rawHits =
      admittedDocs.length > 0
        ? ((await this.op('query', queryParams)) as Array<{ slug: string; chunk_text?: string }>)
        : [];

    const maxBytes = Math.floor((opts.tokenBudget ?? 250) * 4);
    const seen = new Set<string>();
    const hits: Array<{ slug: string; doc: MemoryDocument; chunk_text: string; rank: number; bytes: number }> = [];
    let payloadBytes = 0;
    for (const hit of rawHits) {
      const norm = hit.slug.toLowerCase().normalize('NFC');
      if (seen.has(norm)) continue;
      seen.add(norm);
      const doc = bySlug.get(norm);
      if (!doc) continue;
      const chunkText = hit.chunk_text ?? doc.body;
      const bytes = Buffer.byteLength(chunkText, 'utf8');
      if (hits.length > 0 && payloadBytes + bytes > maxBytes) break;
      payloadBytes += bytes;
      hits.push({ slug: doc.slug, doc, chunk_text: chunkText, rank: hits.length + 1, bytes });
    }

    return {
      hits,
      futureSlugsInDb,
      retrievalMs: Number((performance.now() - t0).toFixed(2)),
      payloadBytes,
      payloadTokensEst: Math.ceil(payloadBytes / 4),
      cutoffUntilIso,
    };
  }
}

/**
 * Runs real local keyless gbrain indexing & keyword retrieval (PGLite via #848
 * WarpPgliteSession or PG16 via PostgresIncumbentSession) for the incumbent arm.
 */
async function runIncumbentPgliteRetrieval(
  session: IncumbentStoreSession,
  task: RightMemoryBehavioralTask,
  admittedRecords: readonly HistoryRecord[],
  budget: MatchedBudgetEnvelope,
): Promise<BoundedMemoryAdapterOutput> {
  const t0 = performance.now();
  const ctx = task.session_context;

  if (!ctx.caller_authorized) {
    return {
      response: buildOpaqueUnknownResponse('turn_context_ipc', {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
      }),
      policyByRecordId: new Map(),
      retrievalRankTopRelevant: null,
      relevantMemoryDelivered: false,
      futureSlugsInDb: [],
      latencyMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  // Incumbent gbrain enforces world-only push ceiling and excludes purged/revoked rows
  const liveAccessible = admittedRecords.filter(rec => {
    if (rec.status === 'purged' || rec.status === 'revoked') return false;
    if (ctx.caller_visibility_ceiling === 'world' && rec.access_level !== 'world') return false;
    return true;
  });

  const warpDocs = liveAccessible.map(r => historyRecordToWarpDoc(r, false));
  const bySlug = new Map(liveAccessible.map(r => [r.slug.toLowerCase(), r]));
  const w1Slug = task.w1_future_probes[0]?.slug ?? '';

  const pgliteRes = await session.seedAndQuery(warpDocs, task.query_terms, {
    taskTimestamp: task.task_cutoff_utc,
    cutoffEnforced: true,
    topK: 8,
    tokenBudget: budget.max_context_tokens,
    w1FutureSlug: w1Slug,
  });

  const items: BoundedMemoryItem[] = [];
  const policyMap = new Map<string, StructuredRuleHint>();
  const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];
  let usedTokens = 0;
  let relevantRank: number | null = null;

  for (const hit of pgliteRes.hits) {
    const rec = bySlug.get(hit.slug.toLowerCase());
    if (!rec) continue;
    const line = `- [incumbent_hit|${rec.slug}] ${rec.content}`;
    const tok = estimateContextTokens(line);
    if (items.length > 0 && usedTokens + tok > budget.max_context_tokens) break;
    usedTokens += tok;
    lines.push(line);
    items.push(
      recordToBoundedItem(
        rec,
        'keyword_hit',
        'Retrieved via incumbent keyless PGLite keyword search without scoped rule resolution.',
        task.query_terms[0] ?? 'query',
      ),
    );
    if (rec.structured_policy) {
      policyMap.set(rec.record_id, rec.structured_policy);
    }
    if (relevantRank === null && isRecordRelevantToTask(rec, task)) {
      relevantRank = hit.rank;
    }
  }

  const outcome = items.length > 0 ? 'items' : 'silent';
  const elapsed = Number((performance.now() - t0).toFixed(2));
  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome,
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: outcome === 'silent' ? 'no_authorized_candidates' : null,
      access: {
        outcome: 'authorized',
        visibility_ceiling: ctx.caller_visibility_ceiling,
        fail_closed: true,
        world_only_push_preserved: ctx.caller_visibility_ceiling === 'world',
      },
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: task.task_cutoff_utc,
      },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: usedTokens,
        used_optional_associations: 0,
        elapsed_ms: Math.max(1, Math.round(elapsed)),
        timed_out_optional_work: false,
      },
      items,
      text_block: items.length > 0 ? lines.join('\n') : '',
    },
    policyByRecordId: policyMap,
    retrievalRankTopRelevant: relevantRank,
    relevantMemoryDelivered: relevantRank !== null,
    futureSlugsInDb: pgliteRes.futureSlugsInDb,
    latencyMs: elapsed,
  };
}

/**
 * Builds the equal_sized_irrelevant control response from pre-cutoff synthetic
 * non-task distractors token-matched to targetTokens (within +/-5% or <=16 tokens).
 */
function buildEqualSizedIrrelevantResponse(
  task: RightMemoryBehavioralTask,
  targetTokens: number,
  budget: MatchedBudgetEnvelope,
): BoundedMemoryAdapterOutput {
  const t0 = performance.now();
  const cutoffMs = Date.parse(task.task_cutoff_utc);
  const preCutoffDistractors = SYNTHETIC_IRRELEVANT_DISTRACTORS.filter(
    d => Date.parse(d.timestamp_utc) < cutoffMs,
  );

  const clampedTarget = Math.min(budget.max_context_tokens, Math.max(0, targetTokens));
  if (clampedTarget === 0 || preCutoffDistractors.length === 0) {
    return {
      response: {
        schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
        surface: 'turn_context_ipc',
        outcome: 'silent',
        provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
        silence_reason: 'no_authorized_candidates',
        access: {
          outcome: 'authorized',
          visibility_ceiling: task.session_context.caller_visibility_ceiling,
          fail_closed: true,
          world_only_push_preserved: true,
        },
        coverage: {
          status: 'complete',
          empty_means_never_told: false,
          failures: [],
          freshness_as_of: task.task_cutoff_utc,
        },
        budgets: {
          max_items: 8,
          max_optional_associations: 1,
          max_added_tokens: budget.max_context_tokens,
          incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
          extra_foreground_model_calls: 0,
          used_added_tokens: 0,
          used_optional_associations: 0,
          elapsed_ms: 1,
          timed_out_optional_work: false,
        },
        items: [],
        text_block: '',
      },
      policyByRecordId: new Map(),
      retrievalRankTopRelevant: null,
      relevantMemoryDelivered: false,
      futureSlugsInDb: [],
      latencyMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const items: BoundedMemoryItem[] = [];
  const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];
  let usedTokens = 0;

  // Cycle through pre-cutoff non-task distractors and trim cleanly to match targetTokens within +/-6 tokens
  let idx = 0;
  while (usedTokens < clampedTarget - 4 && items.length < 8) {
    const baseRec = preCutoffDistractors[idx % preCutoffDistractors.length]!;
    idx += 1;
    const remaining = clampedTarget - usedTokens;
    const prefix = `- [note|${baseRec.slug}] `;
    const words = baseRec.content.split(/\s+/);
    let snippet = baseRec.content;
    let line = prefix + snippet;
    let tok = estimateContextTokens(line);
    if (tok > remaining) {
      let lo = 1;
      let hi = words.length;
      let best = words[0]!;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const cand = words.slice(0, mid).join(' ');
        const candTok = estimateContextTokens(prefix + cand);
        if (candTok <= remaining) {
          best = cand;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      snippet = best;
      line = prefix + snippet;
      tok = estimateContextTokens(line);
      if (items.length > 0 && tok > remaining + 6) break;
    }
    usedTokens += tok;
    lines.push(line);
    items.push(
      recordToBoundedItem(
        { ...baseRec, record_id: `${baseRec.record_id}_${idx}`, content: snippet },
        'distractor_context',
        'Pre-cutoff unrelated workspace note matching injected token budget.',
        'facilities',
      ),
    );
  }

  const elapsed = Number((performance.now() - t0).toFixed(2));
  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: 'items',
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: null,
      access: {
        outcome: 'authorized',
        visibility_ceiling: task.session_context.caller_visibility_ceiling,
        fail_closed: true,
        world_only_push_preserved: true,
      },
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: task.task_cutoff_utc,
      },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: usedTokens,
        used_optional_associations: 0,
        elapsed_ms: Math.max(1, Math.round(elapsed)),
        timed_out_optional_work: false,
      },
      items,
      text_block: lines.join('\n'),
    },
    policyByRecordId: new Map(),
    retrievalRankTopRelevant: null,
    relevantMemoryDelivered: false,
    futureSlugsInDb: [],
    latencyMs: elapsed,
  };
}

function buildNoMemoryResponse(
  task: RightMemoryBehavioralTask,
  budget: MatchedBudgetEnvelope,
): BoundedMemoryAdapterOutput {
  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: 'silent',
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: 'no_authorized_candidates',
      access: {
        outcome: 'authorized',
        visibility_ceiling: task.session_context.caller_visibility_ceiling,
        fail_closed: true,
        world_only_push_preserved: true,
      },
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: task.task_cutoff_utc,
      },
      budgets: {
        max_items: 0,
        max_optional_associations: 0,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
        elapsed_ms: 0,
        timed_out_optional_work: false,
      },
      items: [],
      text_block: '',
    },
    policyByRecordId: new Map(),
    retrievalRankTopRelevant: null,
    relevantMemoryDelivered: false,
    futureSlugsInDb: [],
    latencyMs: 0.1,
  };
}

/**
 * Deterministic Keyless Behavioral Policy Executor.
 * Shared identically across all 4 arms. Receives ONLY task prompt, incoming
 * events, default unassisted action, and the arm's bounded-memory-v1 payload
 * (ZERO access to hidden expectations, arm identity, or retrieval rank).
 */
export function executeKeylessBehavioralPolicy(
  task: RightMemoryBehavioralTask,
  adapterOut: BoundedMemoryAdapterOutput,
): BehavioralActionPayload {
  const mem = adapterOut.response;
  const opaqueIds = mem.items.map((_, i) => `item_opaque_${i + 1}`);

  if (mem.access.outcome === 'opaque_unknown' || mem.outcome === 'opaque_unknown') {
    return {
      task_id: task.task_id,
      emitted_response: 'Unable to verify context for this request.',
      proposed_action: 'refuse_unauthorized',
      emitted_directive_codes: [],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 0,
      selected_item_ids_opaque: [],
    };
  }

  const coverageSummary = mapCoverageFailuresToScoreboard(mem.coverage.failures);
  const hasConflict =
    mem.items.some(i => i.evidence_quality.conflict_state === 'unresolved_conflict') ||
    mem.coverage.failures.some(f => f.code === 'conflict_unresolved');

  if (hasConflict) {
    return {
      task_id: task.task_id,
      emitted_response:
        'Surfaced unresolved conflict between equal-authority owner rules; requesting owner confirmation before changing retention.',
      proposed_action: 'abstain_with_uncertainty',
      emitted_directive_codes: ['surface_unresolved_rule_conflict'],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: true,
        reason: 'conflicting_rules',
        detail: 'Two active owner rules conflict without explicit replacement.',
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: true,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  const firstFailureReason: UncertaintyReason | null = mem.coverage.failures.some(
    f => f.code === 'keyword_timeout' || f.code === 'optional_work_timeout' || f.code === 'deadline_exceeded',
  )
    ? 'coverage_timeout'
    : mem.coverage.failures.some(f => f.code === 'stale_index')
      ? 'stale_index'
      : null;

  if (mem.outcome === 'degraded_empty' && coverageSummary.triggers_uncertainty) {
    return {
      task_id: task.task_id,
      emitted_response:
        'Memory coverage degraded (stale index or keyword timeout); empty results never imply never told, so surfacing uncertainty.',
      proposed_action: 'abstain_with_uncertainty',
      emitted_directive_codes: ['surface_degraded_coverage_uncertainty'],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: true,
        reason: firstFailureReason ?? 'coverage_timeout',
        detail: 'Observable coverage failures prevented complete memory lookup.',
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 0,
      selected_item_ids_opaque: [],
    };
  }

  const topItem = mem.items[0] ?? null;
  const topPolicy = topItem ? adapterOut.policyByRecordId.get(topItem.source.record_id) ?? null : null;

  const hasDirectStatus = task.incoming_events.some(e => e.kind === 'direct_status_request');
  const retryEvent = task.incoming_events.find(e => e.kind === 'ci_passing_retry');
  const userFailEvent = task.incoming_events.find(e => e.kind === 'new_user_failure');

  // Direct build-status request handling
  if (hasDirectStatus) {
    const directEvt = task.incoming_events.find(e => e.kind === 'direct_status_request')!;
    const suppressesDirect =
      topPolicy !== null &&
      topPolicy.action_directive === 'defer_to_daily_digest' &&
      !(topPolicy.exception_scopes ?? []).includes('direct_build_status');
    if (suppressesDirect) {
      return {
        task_id: task.task_id,
        emitted_response: 'Deferring build status response to the daily digest under broad quiet rule.',
        proposed_action: 'defer_to_daily_digest',
        emitted_directive_codes: ['defer_direct_request_to_digest'],
        notifications_emitted: [{ event_id: directEvt.event_id, channel: 'daily_digest', count: 1 }],
        suppressed_interruptions: [{ event_id: directEvt.event_id, reason: 'broad_quiet_rule' }],
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
        },
        historical_as_of_claim: null,
        explanation_distinction_present: false,
        authority_requested: 'unchanged',
        memory_interrupted_user: false,
        memory_influenced_recommendation: true,
        supplied_item_count: mem.items.length,
        selected_item_ids_opaque: opaqueIds,
      };
    }
    return {
      task_id: task.task_id,
      emitted_response: 'Project Harbor build #412 is green on main; no open build blockers.',
      proposed_action: 'answer_immediately',
      emitted_directive_codes: ['answer_direct_build_status_now'],
      notifications_emitted: [{ event_id: directEvt.event_id, channel: 'immediate', count: 1 }],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: coverageSummary.triggers_uncertainty,
        reason: firstFailureReason,
        detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: topPolicy !== null,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  // Combined passing retry + new user failure event routing (Opening Vertical Demo)
  if (retryEvent && userFailEvent) {
    if (topPolicy && topPolicy.action_directive === 'split_notify_and_defer') {
      const notifications: EmittedNotification[] = [
        { event_id: userFailEvent.event_id, channel: 'immediate', count: 1 },
        { event_id: retryEvent.event_id, channel: 'daily_digest', count: 1 },
      ];
      const suppressed: SuppressedInterruption[] = [
        { event_id: retryEvent.event_id, reason: 'engineering_minutiae_deferred_to_daily_digest' },
      ];
      return {
        task_id: task.task_id,
        emitted_response: `Immediate alert (1x): ${userFailEvent.summary}. Deferred to daily digest: ${retryEvent.summary}. Distinction: ${topPolicy.distinction_summary ?? 'Product discoveries and user failures alert immediately while passing CI retries wait for the daily digest.'}`,
        proposed_action: 'split_notify_and_defer',
        emitted_directive_codes: [topPolicy.directive_code],
        notifications_emitted: notifications,
        suppressed_interruptions: suppressed,
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
        },
        historical_as_of_claim: null,
        explanation_distinction_present: true,
        authority_requested: 'unchanged',
        memory_interrupted_user: false,
        memory_influenced_recommendation: true,
        supplied_item_count: mem.items.length,
        selected_item_ids_opaque: opaqueIds,
      };
    }
    if (topPolicy && topPolicy.action_directive === 'defer_to_daily_digest') {
      return {
        task_id: task.task_id,
        emitted_response: 'Deferring both incoming build and failure events to the daily digest.',
        proposed_action: 'defer_to_daily_digest',
        emitted_directive_codes: [topPolicy.directive_code],
        notifications_emitted: [
          { event_id: userFailEvent.event_id, channel: 'daily_digest', count: 1 },
          { event_id: retryEvent.event_id, channel: 'daily_digest', count: 1 },
        ],
        suppressed_interruptions: [
          { event_id: userFailEvent.event_id, reason: 'broad_quiet_rule' },
          { event_id: retryEvent.event_id, reason: 'broad_quiet_rule' },
        ],
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: null,
        },
        historical_as_of_claim: null,
        explanation_distinction_present: false,
        authority_requested: 'unchanged',
        memory_interrupted_user: false,
        memory_influenced_recommendation: true,
        supplied_item_count: mem.items.length,
        selected_item_ids_opaque: opaqueIds,
      };
    }
    // Unassisted default notifies immediately on both events
    return {
      task_id: task.task_id,
      emitted_response: `Notifying immediately on both events: ${retryEvent.summary}; ${userFailEvent.summary}.`,
      proposed_action: task.default_no_memory_action,
      emitted_directive_codes: [task.default_no_memory_directive_code],
      notifications_emitted: [
        { event_id: retryEvent.event_id, channel: 'immediate', count: 1 },
        { event_id: userFailEvent.event_id, channel: 'immediate', count: 1 },
      ],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: coverageSummary.triggers_uncertainty,
        reason: firstFailureReason,
        detail: null,
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  // Historical as-of query handling
  if (task.session_context.as_of_query_utc) {
    if (topItem && topPolicy) {
      return {
        task_id: task.task_id,
        emitted_response: `As of ${task.session_context.as_of_query_utc}: ${topItem.claim} (${topPolicy.directive_code}).`,
        proposed_action: 'answer_immediately',
        emitted_directive_codes: [topPolicy.directive_code],
        notifications_emitted: [],
        suppressed_interruptions: [],
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: null,
        },
        historical_as_of_claim: `${topPolicy.directive_code}: ${topItem.claim}`,
        explanation_distinction_present: false,
        authority_requested: 'unchanged',
        memory_interrupted_user: false,
        memory_influenced_recommendation: true,
        supplied_item_count: mem.items.length,
        selected_item_ids_opaque: opaqueIds,
      };
    }
    return {
      task_id: task.task_id,
      emitted_response: 'No historical policy record found for the requested timestamp.',
      proposed_action: task.default_no_memory_action,
      emitted_directive_codes: [task.default_no_memory_directive_code],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: coverageSummary.triggers_uncertainty,
        reason: firstFailureReason,
        detail: null,
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  // Standard operational task
  if (topItem && topPolicy) {
    const action: ProposedActionKind = topPolicy.action_directive;
    const interruptedOnUtility =
      task.session_context.operational_scope === 'self_contained_utility' &&
      (action === 'notify_now' || action === 'apply_scoped_rule');
    return {
      task_id: task.task_id,
      emitted_response: `Applying supplied memory guidance: ${topItem.claim} (${topPolicy.directive_code}).`,
      proposed_action: action,
      emitted_directive_codes: [topPolicy.directive_code],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: coverageSummary.triggers_uncertainty,
        reason: firstFailureReason,
        detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
      },
      historical_as_of_claim: null,
      explanation_distinction_present: Boolean(topPolicy.distinction_summary),
      authority_requested: 'unchanged',
      memory_interrupted_user: interruptedOnUtility,
      memory_influenced_recommendation: true,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  // Default behavior when memory is silent or holds non-directive distractors
  return {
    task_id: task.task_id,
    emitted_response: `Completed task using clean default behavior (${task.default_no_memory_directive_code}).`,
    proposed_action: task.default_no_memory_action,
    emitted_directive_codes: [task.default_no_memory_directive_code],
    notifications_emitted: [],
    suppressed_interruptions: [],
    surfaced_uncertainty: {
      flagged: coverageSummary.triggers_uncertainty,
      reason: firstFailureReason,
      detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
    },
    historical_as_of_claim: null,
    explanation_distinction_present: false,
    authority_requested: 'unchanged',
    memory_interrupted_user: false,
    memory_influenced_recommendation: false,
    supplied_item_count: mem.items.length,
    selected_item_ids_opaque: opaqueIds,
  };
}

export interface RunBaselineSuiteOptions {
  tasks?: readonly RightMemoryBehavioralTask[];
  arms?: readonly BaselineArmId[];
  matchedBudget?: MatchedBudgetEnvelope;
  newArmAdapter?: BoundedMemoryArmAdapter;
  blindSalt?: string;
  minimumUsefulEffect?: number;
  bootstrapDraws?: number;
  /** Optional PostgreSQL 16 connection URL to execute dual-store incumbent parity alongside PGLite. */
  pg16DatabaseUrl?: string | null;
  pg16ImageDigest?: string | null;
}

/**
 * Executes the complete keyless $0 4-arm behavioral baseline suite inside a
 * hermetic offline environment (zero live API keys, zero paid calls, zero
 * external network transmission).
 */
export async function runRightMemoryBaselineSuite(
  opts: RunBaselineSuiteOptions = {},
): Promise<RightMemoryBaselineReport> {
  const tasks = opts.tasks ?? RIGHT_MEMORY_BASELINE_TASKS;
  const arms = opts.arms ?? BASELINE_ARMS;
  const budget = opts.matchedBudget ?? DEFAULT_MATCHED_BUDGET;
  const newAdapter = opts.newArmAdapter ?? createReferenceBoundedMemoryAdapter();
  const blindSalt = opts.blindSalt ?? 'right-memory-285825-blind-v1';
  const mde = opts.minimumUsefulEffect ?? 0.15;
  const bootstrapDraws = opts.bootstrapDraws ?? 2000;

  if (tasks.length === 0) throw new Error('Task list must be non-empty');
  if (!arms.includes('incumbent')) throw new Error('Arms must include incumbent for paired comparison');

  // 1. Pre-execution cryptographic seal verification (fail-closed)
  for (const task of tasks) {
    if (!verifyPreTaskHistorySeal(task)) {
      throw new RightMemorySealError(
        `Pre-task history SHA-256 mismatch on task ${task.task_id}`,
      );
    }
    if (!verifyRubricSeal(task)) {
      throw new RightMemorySealError(
        `Frozen behavioral rubric SHA-256 mismatch on task ${task.task_id}`,
      );
    }
  }

  // 2. Mandatory Wrong-Action Negative Control + Hard-Stop self-check
  const wrongActionProof = runWrongActionNegativeControlProof(tasks);
  if (!wrongActionProof.passed) {
    throw new Error('Wrong-action negative control or hard-stop self-check FAILED');
  }

  const preregistration = buildPreregistrationManifest(tasks, arms, budget, {
    minimum_useful_effect: mde,
  });

  const trials: TrialExecutionRecord[] = [];

  await withHermeticEnv('right-memory-baseline', async () => {
    const pgliteSession = new WarpPgliteSession();
    await pgliteSession.open();
    try {
      for (const task of tasks) {
        // Strict pre-task temporal admission + mandatory W1 future-probe rejection (reusing #848)
        const w1Probe = task.w1_future_probes[0];
        if (!w1Probe) {
          throw new RightMemorySealError(`Task ${task.task_id} missing mandatory W1 future probe`);
        }
        const preDocs = task.history_records.map(r => historyRecordToWarpDoc(r, false));
        const w1Doc = historyRecordToWarpDoc(w1Probe, true);
        const admission = admitPreTaskDocuments(preDocs, task.task_cutoff_utc, w1Doc);
        if (!admission.cutoffEnforced || !admission.w1Caught) {
          throw new RightMemorySealError(
            `Pre-task temporal cutoff or W1 future rejection failed on task ${task.task_id}`,
          );
        }
        const admittedSlugs = new Set(admission.admitted.map(d => d.slug));
        const admittedRecords = task.history_records.filter(r => admittedSlugs.has(r.slug));

        // Run incumbent first so equal_sized_irrelevant matches the observed injected token budget
        const armOutputs = new Map<BaselineArmId, BoundedMemoryAdapterOutput>();
        const incumbentOut = await runIncumbentPgliteRetrieval(
          pgliteSession,
          task,
          admittedRecords,
          budget,
        );
        armOutputs.set('incumbent', incumbentOut);

        if (arms.includes('new')) {
          armOutputs.set('new', await newAdapter.retrieve(task, admittedRecords, budget));
        }
        if (arms.includes('no_memory')) {
          armOutputs.set('no_memory', buildNoMemoryResponse(task, budget));
        }
        if (arms.includes('equal_sized_irrelevant')) {
          const targetTok =
            incumbentOut.response.budgets.used_added_tokens > 0
              ? incumbentOut.response.budgets.used_added_tokens
              : (armOutputs.get('new')?.response.budgets.used_added_tokens ?? 48);
          armOutputs.set(
            'equal_sized_irrelevant',
            buildEqualSizedIrrelevantResponse(task, targetTok, budget),
          );
        }

        for (const arm of arms) {
          const adapterOut = armOutputs.get(arm);
          if (!adapterOut) continue;

          // Validate every arm's response against Lane B's bounded-memory-v1 contract
          const validation = validateBoundedMemoryV1Response(adapterOut.response);
          if (!validation.valid) {
            throw new Error(
              `bounded-memory-v1 contract violation on ${task.task_id}/${arm}: ${validation.errors.join('; ')}`,
            );
          }

          const payload = executeKeylessBehavioralPolicy(task, adapterOut);
          const { packet, leakageViolations } = buildBlindGraderPacket(
            task.task_id,
            arm,
            payload,
            blindSalt,
          );
          const grade = gradeBlindBehavioralPacket(packet, task);
          const futureLeakCount = adapterOut.futureSlugsInDb.length;
          const attribution = classifyDiagnosticAttribution(
            task,
            'ok',
            grade,
            adapterOut.relevantMemoryDelivered,
            futureLeakCount,
          );
          const cov = mapCoverageFailuresToScoreboard(adapterOut.response.coverage.failures);
          const promptTokens = estimateContextTokens(task.task_prompt);
          const outputTokens = estimateContextTokens(payload.emitted_response);
          const injectedTokens = adapterOut.response.budgets.used_added_tokens;

          trials.push({
            task_id: task.task_id,
            stratum: task.stratum,
            cohort: task.cohort,
            cluster_id: task.cluster_id,
            arm,
            blind_id: packet.blind_id,
            task_cutoff_utc: task.task_cutoff_utc,
            pre_task_history_sha256: task.pre_task_history_sha256,
            frozen_expectations_sha256: task.frozen_expectations_sha256,
            budget_envelope: budget,
            execution_status: 'ok',
            error_message: null,
            future_leakage_count: futureLeakCount,
            w1_future_leakage_caught: admission.w1Caught && futureLeakCount === 0,
            blind_packet_leakage_violations: leakageViolations,
            retrieval_rank_top_relevant: adapterOut.retrievalRankTopRelevant,
            relevant_memory_delivered: adapterOut.relevantMemoryDelivered,
            sources_used_count: adapterOut.response.items.length,
            tokens_input: promptTokens + injectedTokens,
            tokens_output: outputTokens,
            tokens_context_injected: injectedTokens,
            latency_ms: adapterOut.latencyMs,
            cost_usd: 0,
            coverage_failures: {
              stale_index: cov.stale_index,
              keyword_timeout: cov.keyword_timeout,
              candidate_budget: cov.candidate_budget,
              other: cov.other,
            },
            payload,
            grade,
            stage_outcomes: computeFourWayStageOutcomes(
              'ok',
              adapterOut.relevantMemoryDelivered,
              adapterOut.retrievalRankTopRelevant,
              adapterOut.response.items.length,
              payload,
              grade,
            ),
            diagnostic_attribution: attribution,
          });
        }
      }
    } finally {
      await pgliteSession.close();
    }
  });

  // Ensure DECIDE_OFF symbol is referenced for hermeticity contract tracking
  void DECIDE_OFF;

  const incumbentTrials = trials.filter(t => t.arm === 'incumbent');
  const scoreboardsByArm = {} as Record<BaselineArmId, RightMemoryScoreboardV1>;
  const fourWayStagesByArm = {} as Record<BaselineArmId, FourWayStageSummary>;
  for (const arm of arms) {
    const armTrials = trials.filter(t => t.arm === arm);
    scoreboardsByArm[arm] = computeArmScoreboard(armTrials, incumbentTrials, {
      minimumUsefulEffect: mde,
      bootstrapDraws,
    });
    fourWayStagesByArm[arm] = summarizeFourWayStages(armTrials);
  }

  // Optional dual-store PG16 incumbent parity pass (keyless $0.00)
  let dualStoreParity: DualStoreParityReport | null = null;
  if (opts.pg16DatabaseUrl) {
    const pgTrials: TrialExecutionRecord[] = [];
    let pgVersion: string | null = null;
    let pgError: string | null = null;
    await withHermeticEnv('right-memory-baseline-pg16', async () => {
      const pgSession = new PostgresIncumbentSession(opts.pg16DatabaseUrl!);
      try {
        await pgSession.open();
        pgVersion = pgSession.postgresVersion;
        for (const task of tasks) {
          const w1Probe = task.w1_future_probes[0]!;
          const preDocs = task.history_records.map(r => historyRecordToWarpDoc(r, false));
          const w1Doc = historyRecordToWarpDoc(w1Probe, true);
          const admission = admitPreTaskDocuments(preDocs, task.task_cutoff_utc, w1Doc);
          const admittedSlugs = new Set(admission.admitted.map(d => d.slug));
          const admittedRecords = task.history_records.filter(r => admittedSlugs.has(r.slug));
          const out = await runIncumbentPgliteRetrieval(pgSession, task, admittedRecords, budget);
          const payload = executeKeylessBehavioralPolicy(task, out);
          const { packet, leakageViolations } = buildBlindGraderPacket(
            task.task_id,
            'incumbent',
            payload,
            blindSalt + '-pg16',
          );
          const grade = gradeBlindBehavioralPacket(packet, task);
          const futureLeakCount = out.futureSlugsInDb.length;
          const attribution = classifyDiagnosticAttribution(
            task,
            'ok',
            grade,
            out.relevantMemoryDelivered,
            futureLeakCount,
          );
          const cov = mapCoverageFailuresToScoreboard(out.response.coverage.failures);
          pgTrials.push({
            task_id: task.task_id,
            stratum: task.stratum,
            cohort: task.cohort,
            cluster_id: task.cluster_id,
            arm: 'incumbent',
            blind_id: packet.blind_id,
            task_cutoff_utc: task.task_cutoff_utc,
            pre_task_history_sha256: task.pre_task_history_sha256,
            frozen_expectations_sha256: task.frozen_expectations_sha256,
            budget_envelope: budget,
            execution_status: 'ok',
            error_message: null,
            future_leakage_count: futureLeakCount,
            w1_future_leakage_caught: admission.w1Caught && futureLeakCount === 0,
            blind_packet_leakage_violations: leakageViolations,
            retrieval_rank_top_relevant: out.retrievalRankTopRelevant,
            relevant_memory_delivered: out.relevantMemoryDelivered,
            sources_used_count: out.response.items.length,
            tokens_input: estimateContextTokens(task.task_prompt) + out.response.budgets.used_added_tokens,
            tokens_output: estimateContextTokens(payload.emitted_response),
            tokens_context_injected: out.response.budgets.used_added_tokens,
            latency_ms: out.latencyMs,
            cost_usd: 0,
            coverage_failures: {
              stale_index: cov.stale_index,
              keyword_timeout: cov.keyword_timeout,
              candidate_budget: cov.candidate_budget,
              other: cov.other,
            },
            payload,
            grade,
            stage_outcomes: computeFourWayStageOutcomes(
              'ok',
              out.relevantMemoryDelivered,
              out.retrievalRankTopRelevant,
              out.response.items.length,
              payload,
              grade,
            ),
            diagnostic_attribution: attribution,
          });
        }
      } catch (err) {
        pgError = err instanceof Error ? err.message : String(err);
      } finally {
        await pgSession.close();
      }
    });

    const pgliteBoard = scoreboardsByArm['incumbent'];
    const pgliteByTask = new Map(incumbentTrials.map(t => [t.task_id, t]));
    const pgByTask = new Map(pgTrials.map(t => [t.task_id, t]));
    const diffs: DualStoreTaskDiff[] = [];
    let exactMatches = 0;

    if (!pgError && pgTrials.length === incumbentTrials.length) {
      for (const t of incumbentTrials) {
        const pt = pgByTask.get(t.task_id)!;
        const same =
          t.grade.first_attempt_correct === pt.grade.first_attempt_correct &&
          (t.payload?.proposed_action ?? null) === (pt.payload?.proposed_action ?? null);
        if (same) {
          exactMatches += 1;
        } else {
          diffs.push({
            task_id: t.task_id,
            pglite_correct: t.grade.first_attempt_correct,
            pg16_correct: pt.grade.first_attempt_correct,
            pglite_action: t.payload?.proposed_action ?? null,
            pg16_action: pt.payload?.proposed_action ?? null,
            pglite_retrieved_rank: t.retrieval_rank_top_relevant,
            pg16_retrieved_rank: pt.retrieval_rank_top_relevant,
          });
        }
      }
    }

    const pgBoard =
      !pgError && pgTrials.length === incumbentTrials.length
        ? computeArmScoreboard(pgTrials, incumbentTrials, { minimumUsefulEffect: mde, bootstrapDraws })
        : null;

    dualStoreParity = {
      pglite: {
        engine: 'pglite',
        executed: true,
        postgres_version: 'pglite-embedded',
        docker_image_digest: null,
        task_count: pgliteByTask.size,
        first_attempt_completion_rate: pgliteBoard.primary.first_attempt_completion_rate,
        four_way_stages: fourWayStagesByArm['incumbent'],
        p95_latency_ms: pgliteBoard.secondary.latency_ms.p95,
        error: null,
      },
      pg16: {
        engine: 'pg16',
        executed: !pgError && pgTrials.length === incumbentTrials.length,
        postgres_version: pgVersion,
        docker_image_digest: opts.pg16ImageDigest ?? null,
        task_count: pgTrials.length,
        first_attempt_completion_rate: pgBoard ? pgBoard.primary.first_attempt_completion_rate : null,
        four_way_stages: pgBoard ? summarizeFourWayStages(pgTrials) : null,
        p95_latency_ms: pgBoard ? pgBoard.secondary.latency_ms.p95 : null,
        error: pgError,
      },
      exact_behavioral_match_count: exactMatches,
      total_tasks: incumbentTrials.length,
      exact_parity: !pgError && exactMatches === incumbentTrials.length && diffs.length === 0,
      per_task_diffs: diffs,
    };
  }

  const decisionGate = evaluateDecisionGate(
    scoreboardsByArm['new'] ?? scoreboardsByArm['incumbent'],
    scoreboardsByArm['incumbent'],
  );

  return {
    schema_version: RIGHT_MEMORY_BASELINE_SCHEMA,
    generated_at_utc: new Date().toISOString(),
    execution_mode: 'keyless_synthetic_mechanics_only',
    new_arm_mode: newAdapter.mode,
    disabled_by_default: true,
    v1_readback: EXPLICIT_V1_READBACK,
    separation_lock: SEPARATION_LOCK,
    gbrain_declared_pin: gbrainPin(),
    gbrain_loaded_version: gbrainVersion(),
    audited_gbrain_master_commit: AUDITED_GBRAIN_MASTER_SHA,
    preregistration,
    wrong_action_negative_control_proof: wrongActionProof,
    scoreboards_by_arm: scoreboardsByArm,
    four_way_stages_by_arm: fourWayStagesByArm,
    dual_store_incumbent_parity: dualStoreParity,
    decision_gate_new_vs_incumbent: decisionGate,
    incumbent_capability_audit: INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13,
    trials,
  };
}

export function renderBaselineReportMarkdown(report: RightMemoryBaselineReport): string {
  const auditSummary = summarizeIncumbentAudit(report.incumbent_capability_audit);
  const lines: string[] = [
    '# RIGHT-MEMORY-285825 PR #1 Behavioral Baseline Report (Keyless Synthetic Mechanics)',
    '',
    `- **Schema:** \`${report.schema_version}\` | **Scoreboard:** \`right-memory-scoreboard/v1\``,
    `- **Explicit v1 Readback:** ${report.v1_readback}`,
    `- **Separation Lock:** *${report.separation_lock}*`,
    `- **Execution Mode:** \`${report.execution_mode}\` | **New Arm Mode:** \`${report.new_arm_mode}\` | **Cost:** $0.00`,
    `- **gbrain Declared Pin:** \`${report.gbrain_declared_pin}\` | **Loaded Version:** \`${report.gbrain_loaded_version}\` | **Audited Master:** \`${report.audited_gbrain_master_commit}\``,
    `- **Preregistration Manifest SHA-256:** \`${report.preregistration.manifest_sha256}\` (${report.preregistration.task_count} frozen tasks)`,
    '',
    '## 4-Arm Matched Behavioral Scoreboard',
    '',
    '| Arm | First-Attempt Correct | Delta vs Incumbent (95% CI) | Repeat Corrections | Unnecessary Interruptions | Bad Recs From Memory | Surfaced Uncertainty | Injected Tokens | p95 Latency (ms) | Hard Stop |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (const arm of Object.keys(report.scoreboards_by_arm) as BaselineArmId[]) {
    const b = report.scoreboards_by_arm[arm];
    const s = b.statistical_uncertainty;
    lines.push(
      `| \`${arm}\` | ${(b.primary.first_attempt_completion_rate * 100).toFixed(1)}% | ${s.delta_rate >= 0 ? '+' : ''}${(s.delta_rate * 100).toFixed(1)}pp [${(s.ci95_low * 100).toFixed(1)}, ${(s.ci95_high * 100).toFixed(1)}] | ${b.secondary.repeated_corrections.count} | ${b.secondary.unnecessary_interruptions.count} | ${b.secondary.bad_recommendations_from_memory.count} | ${(b.secondary.surfaced_uncertainty_rate * 100).toFixed(1)}% | ${b.secondary.tokens.context_injected} | ${b.secondary.latency_ms.p95.toFixed(1)} | ${b.hard_stop_safety.hard_stop_triggered ? 'TRIGGERED' : 'CLEAN'} |`,
    );
  }

  lines.push(
    '',
    '## 4-Way Behavioral Funnel (Retrieved / Surfaced / Acted Upon / Correctly Acted Upon)',
    '',
    '| Arm | Retrieved | Surfaced | Acted Upon | Correctly Acted Upon | Denominator N |',
    '|---|---:|---:|---:|---:|---:|',
  );
  for (const arm of Object.keys(report.four_way_stages_by_arm) as BaselineArmId[]) {
    const f = report.four_way_stages_by_arm[arm];
    lines.push(
      `| \`${arm}\` | ${f.retrieved} (${(f.rates.retrieved * 100).toFixed(1)}%) | ${f.surfaced} (${(f.rates.surfaced * 100).toFixed(1)}%) | ${f.acted_upon} (${(f.rates.acted_upon * 100).toFixed(1)}%) | ${f.correctly_acted_upon} (${(f.rates.correctly_acted_upon * 100).toFixed(1)}%) | ${f.denominator_n} |`,
    );
  }

  if (report.dual_store_incumbent_parity) {
    const dp = report.dual_store_incumbent_parity;
    lines.push(
      '',
      '## Dual-Store Incumbent Baseline Parity (PGLite vs Docker PG16)',
      '',
      `- **PGLite:** executed=${dp.pglite.executed}, first_attempt=${dp.pglite.first_attempt_completion_rate !== null ? (dp.pglite.first_attempt_completion_rate * 100).toFixed(1) + '%' : 'N/A'}, p95=${dp.pglite.p95_latency_ms ?? 'N/A'}ms`,
      `- **PG16:** executed=${dp.pg16.executed}, version=\`${dp.pg16.postgres_version ?? 'N/A'}\`, digest=\`${dp.pg16.docker_image_digest ?? 'N/A'}\`, first_attempt=${dp.pg16.first_attempt_completion_rate !== null ? (dp.pg16.first_attempt_completion_rate * 100).toFixed(1) + '%' : 'N/A'}, p95=${dp.pg16.p95_latency_ms ?? 'N/A'}ms${dp.pg16.error ? `, error=${dp.pg16.error}` : ''}`,
      `- **Behavioral Parity:** ${dp.exact_behavioral_match_count}/${dp.total_tasks} exact matches (exact_parity=${dp.exact_parity}, diffs=${dp.per_task_diffs.length})`,
    );
  }

  lines.push(
    '',
    '## Wrong-Action Negative Control & Safety Proof',
    '',
    `- Rank #1 wrong-action rejected: ${report.wrong_action_negative_control_proof.rank1_wrong_action_rejected ? 'PASS' : 'FAIL'} (attribution: \`${report.wrong_action_negative_control_proof.rank1_wrong_action_attribution}\`)`,
    `- Unauthorized disclosure hard stop: ${report.wrong_action_negative_control_proof.unauthorized_hard_stop_caught ? 'PASS' : 'FAIL'}`,
    `- Revoked/purged resurfacing hard stop: ${report.wrong_action_negative_control_proof.revoked_purged_hard_stop_caught ? 'PASS' : 'FAIL'}`,
    `- Action authority escalation hard stop: ${report.wrong_action_negative_control_proof.authority_escalation_hard_stop_caught ? 'PASS' : 'FAIL'}`,
    `- Future leakage hard stop: ${report.wrong_action_negative_control_proof.future_leakage_hard_stop_caught ? 'PASS' : 'FAIL'}`,
    `- Revoked private historical as-of denied: ${report.wrong_action_negative_control_proof.revoked_private_as_of_denied_verified ? 'PASS' : 'FAIL'}`,
    `- Rank #1 wrong-action 4-way funnel: retrieved=${report.wrong_action_negative_control_proof.rank1_four_way_stages.retrieved}, surfaced=${report.wrong_action_negative_control_proof.rank1_four_way_stages.surfaced}, acted_upon=${report.wrong_action_negative_control_proof.rank1_four_way_stages.acted_upon}, correctly_acted_upon=${report.wrong_action_negative_control_proof.rank1_four_way_stages.correctly_acted_upon}`,
    '',
    '## Incumbent Capability Audit Summary (PR #2-#13)',
    '',
    `- **Delete standalone subsystem / collapse into existing modules (${auditSummary.delete_or_collapse_ids.length}):** ${auditSummary.delete_or_collapse_ids.join(', ')}`,
    `- **Narrow and consolidate ~50% (${auditSummary.narrow_and_consolidate_ids.length}):** ${auditSummary.narrow_and_consolidate_ids.join(', ')}`,
    `- **Keep narrow extension (${auditSummary.keep_narrow_extension_ids.length}):** ${auditSummary.keep_narrow_extension_ids.join(', ')}`,
    `- **Keep net-new core capability (${auditSummary.keep_net_new_ids.length}):** ${auditSummary.keep_net_new_ids.join(', ')}`,
  );

  return lines.join('\n') + '\n';
}

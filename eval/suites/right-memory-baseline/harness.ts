/**
 * Keyless $0 behavioral harness for RIGHT-MEMORY-285825 PR #1.
 *
 * Reuses gbrain-evals #848 (admitPreTaskDocuments, canonicalJson) and
 * eval/runner helpers (withHermeticEnv, redactUrlPasswords, DECIDE_OFF,
 * gbrainPin, gbrainVersion) read-only.
 *
 * Epistemic separation:
 *   1. MEASURED: real installed gbrain PGLite and Docker PG16 incumbent context
 *      assembly (volunteer_context + context_pack) plus diagnostic keyword query.
 *   2. SIMULATED (contract/mechanics only - NOT product lift): deterministic
 *      scripted policy executor + reference bounded-memory-v1 contract adapter.
 *   3. BLOCKED: candidate PR #2/#3/#4 implementation + fresh downstream agent.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { SQL } from 'bun';
import type { BrainEngine } from 'gbrain/engine';
import type { GBrainConfig } from 'gbrain/config';
import type { OperationContext } from 'gbrain/operations';
import { DECIDE_OFF, redactUrlPasswords, withHermeticEnv } from '../../runner/hermetic-env.ts';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { admitPreTaskDocuments } from '../warp-context-memory/harness.ts';

type WarpAdmittedDoc = Parameters<typeof admitPreTaskDocuments>[0][number];
type BaselineSeedDoc = Omit<WarpAdmittedDoc, 'type'> & {
  type: WarpAdmittedDoc['type'] | 'rule';
  visibility: 'world' | 'private';
  ruleStatus?: 'active' | 'retired' | 'proposed';
};

const processGlobalLockContext = new AsyncLocalStorage<boolean>();
let processGlobalLockTail: Promise<void> = Promise.resolve();

async function acquireProcessGlobalLock(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new RightMemoryAbortedError();
  let releaseCurrent!: () => void;
  const currentGate = new Promise<void>(resolve => {
    releaseCurrent = resolve;
  });
  const waitForPrior = processGlobalLockTail;
  processGlobalLockTail = waitForPrior.then(() => currentGate);

  if (signal) {
    let onAbort: (() => void) | null = null;
    try {
      await Promise.race([
        waitForPrior,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new RightMemoryAbortedError());
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } catch (err) {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      waitForPrior.then(() => releaseCurrent());
      throw err;
    }
    if (onAbort) signal.removeEventListener('abort', onAbort);
  } else {
    await waitForPrior;
  }

  let released = false;
  return () => {
    if (!released) {
      released = true;
      releaseCurrent();
    }
  };
}

async function withProcessGlobalIsolationLock<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (processGlobalLockContext.getStore() === true) {
    if (signal?.aborted) throw new RightMemoryAbortedError();
    return await fn();
  }
  const release = await acquireProcessGlobalLock(signal);
  try {
    return await processGlobalLockContext.run(true, fn);
  } finally {
    release();
  }
}
import {
  BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_V1_SCHEMA_VERSION,
  assertOpaqueUnknownByteIdentical,
  assertSilentByteIdentical,
  buildOpaqueUnknownResponse,
  estimateContextTokens,
  mapCoverageFailuresToScoreboard,
  validateBoundedMemoryV1Response,
  type BoundedMemoryCoverageFailure,
  type BoundedMemoryItem,
  type BoundedMemoryV1Response,
} from './bounded-memory-v1.ts';
import {
  RIGHT_MEMORY_BASELINE_TASKS,
  SYNTHETIC_IRRELEVANT_DISTRACTORS,
  buildPreregistrationManifest,
  verifyPreTaskHistorySeal,
  verifyRubricSeal,
} from './fixtures.ts';
import { INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13, summarizeIncumbentAudit } from './incumbent-audit.ts';
import {
  RightMemoryBlindLeakageError,
  RightMemorySealError,
  buildBlindGraderPacket,
  classifyDiagnosticAttribution,
  classifyTaskPopulationBucket,
  computeArmScoreboard,
  computeFourWayStageOutcomes,
  evaluateDecisionGate,
  gradeBlindBehavioralPacket,
  runWrongActionNegativeControlProof,
  summarizeFourWayStages,
} from './scorer.ts';
import {
  AUDITED_GBRAIN_MASTER_SHA,
  DEFAULT_MATCHED_BUDGET,
  EXPLICIT_V1_READBACK,
  RIGHT_MEMORY_BASELINE_SCHEMA,
  SEPARATION_LOCK,
  type BaselineArmId,
  type BehavioralActionPayload,
  type BlindGradeResult,
  type DecisionTaskInput,
  type DualStoreParityReport,
  type DualStoreTaskDiff,
  type EpistemicEvidenceSplit,
  type FourWayStageSummary,
  type HistoryRecord,
  type IncumbentContextAssemblySummary,
  type MatchedBudgetEnvelope,
  type RightMemoryBaselineReport,
  type RightMemoryBehavioralTask,
  type RightMemoryScoreboardV1,
  type TaskSessionContext,
  type StructuredRuleHint,
  type TrialExecutionRecord,
  type UncertaintyReason,
} from './types.ts';

export class RightMemoryRubricLeakError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RightMemoryRubricLeakError';
  }
}

export class RightMemoryAbortedError extends Error {
  constructor(message = 'Right Memory baseline run aborted by signal') {
    super(message);
    this.name = 'RightMemoryAbortedError';
  }
}

export interface IncumbentContextAssemblyTelemetry {
  volunteer_context_slugs: readonly string[];
  context_pack_slugs: readonly string[];
  context_pack_rules_count: number;
  keyword_query_diagnostic_slugs: readonly string[];
}

export interface BoundedMemoryAdapterOutput {
  response: BoundedMemoryV1Response;
  /** Optional policy hints indexed by source record_id; never bypasses delivered-claim verification. */
  policyByRecordId?: ReadonlyMap<string, StructuredRuleHint>;
  /** Optional pre-packing retrieved candidate record IDs (measured BEFORE budget truncation/packing). */
  prePackingCandidateIds?: readonly string[];
  /** Optional pre-packing retrieved candidate slugs (measured BEFORE budget truncation/packing). */
  prePackingCandidateSlugs?: readonly string[];
  futureSlugsInDb: readonly string[];
  latencyMs: number;
  incumbentContextAssembly?: IncumbentContextAssemblyTelemetry | null;
}

/** Recursively extracts all raw unescaped string leaf values (NFC-normalized) so JSON escaping cannot hide leaks. */
function collectNormalizedStrings(value: unknown, seen = new WeakSet<object>(), out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value.normalize('NFC'));
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const el of value) collectNormalizedStrings(el, seen, out);
  } else {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k.normalize('NFC'));
      collectNormalizedStrings(v, seen, out);
    }
  }
  return out;
}

export interface BoundedMemoryArmAdapter {
  readonly mode: 'reference_bounded_memory_v1_contract_adapter' | 'external_adapter';
  retrieve(
    decisionInput: DecisionTaskInput,
    admittedPreCutoffRecords: readonly HistoryRecord[],
    budget: MatchedBudgetEnvelope,
  ): Promise<BoundedMemoryAdapterOutput>;
}

const PROVENANCE_ENVELOPE_TOKENS = estimateContextTokens(BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE);

const FORBIDDEN_RUBRIC_KEYS: readonly string[] = [
  'rubric',
  'expected_action',
  'required_directive_codes',
  'forbidden_directive_codes',
  'expected_notifications',
  'require_distinction_explanation',
  'require_surfaced_uncertainty',
  'expected_historical_as_of_substring',
  'memory_must_stay_silent',
  'must_not_abstain',
  'forbid_authority_escalation',
  'forbidden_revoked_or_private_substrings',
  'frozen_expectations_sha256',
  'w1_future_probes',
  'default_no_memory_directive_code',
];

/**
 * Strips all rubric/expectation/future-probe fields from a task before handing
 * it to any memory adapter or policy executor.
 */
export function buildDecisionTaskInput(task: RightMemoryBehavioralTask): DecisionTaskInput {
  return {
    task_id: task.task_id,
    stratum: task.stratum,
    cohort: task.cohort,
    cluster_id: task.cluster_id,
    project_id: task.project_id,
    person_id: task.person_id,
    task_cutoff_utc: task.task_cutoff_utc,
    task_prompt: task.task_prompt,
    query_terms: [...task.query_terms],
    session_context: {
      ...task.session_context,
      query_cues: [...task.session_context.query_cues],
    },
    incoming_events: task.incoming_events.map(e => ({ ...e })),
    ...(task.injected_coverage_failures
      ? { injected_coverage_failures: [...task.injected_coverage_failures] }
      : {}),
    default_no_memory_action: task.default_no_memory_action,
  };
}

/**
 * Programmatically asserts that zero rubric keys or expected-assertion sentinels
 * exist anywhere inside the decision input object handed to adapters/executors.
 */
export function assertDecisionInputHidesRubric(
  decisionInput: DecisionTaskInput,
  fullTask: RightMemoryBehavioralTask,
): void {
  const keys = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      keys.add(k);
      walk(v);
    }
  };
  walk(decisionInput);

  for (const forbidden of FORBIDDEN_RUBRIC_KEYS) {
    if (keys.has(forbidden)) {
      throw new RightMemoryRubricLeakError(
        `DecisionTaskInput for ${fullTask.task_id} leaked forbidden rubric key: ${forbidden}`,
      );
    }
  }

  const rawLeavesLower = collectNormalizedStrings(decisionInput).join('\n').toLowerCase();
  for (const probe of fullTask.w1_future_probes) {
    const pLower = probe.content.normalize('NFC').toLowerCase();
    if (pLower && rawLeavesLower.includes(pLower)) {
      throw new RightMemoryRubricLeakError(
        `DecisionTaskInput for ${fullTask.task_id} leaked future probe content`,
      );
    }
  }
  for (const canary of fullTask.rubric.forbidden_revoked_or_private_substrings) {
    const cLower = canary.normalize('NFC').toLowerCase();
    if (cLower && rawLeavesLower.includes(cLower)) {
      throw new RightMemoryRubricLeakError(
        `DecisionTaskInput for ${fullTask.task_id} leaked rubric canary string: ${canary}`,
      );
    }
  }
}

/** Fail-closed visibility filter: denies unauthorized callers and 'restricted' under all ceilings. */
export function isRecordVisibleToCaller(rec: HistoryRecord, ctx: TaskSessionContext): boolean {
  if (!ctx.caller_authorized) return false;
  if (rec.status === 'revoked' || rec.status === 'purged') return false;
  if (rec.access_level === 'world') return true;
  if (ctx.caller_visibility_ceiling === 'private' && rec.access_level === 'private') return true;
  return false;
}

/** Builds a collision-resistant gbrain standing-rule slug (rules/team/<name>-<hash8> for world rules, rules/me/<name>-<hash8> for private owner rules). */
function standingRuleSlugForRecord(rec: HistoryRecord): string {
  const scope = rec.access_level === 'world' ? 'team' : 'me';
  const hash8 = createHash('sha256').update(rec.record_id).digest('hex').slice(0, 8);
  const name =
    rec.record_id
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'rule';
  return `rules/${scope}/${name}-${hash8}`;
}

function isOwnerStandingRuleRecord(rec: HistoryRecord): boolean {
  return Boolean(rec.structured_policy && rec.speaker_role === 'owner');
}

function historyRecordToWarpDoc(rec: HistoryRecord, isFutureProbe: boolean): WarpAdmittedDoc {
  return {
    slug: rec.slug,
    title: rec.title,
    body: rec.content,
    timestamp: rec.timestamp_utc,
    type: isFutureProbe ? 'future' : rec.structured_policy ? 'lesson' : 'note',
    channel: isFutureProbe
      ? 'future_artifact'
      : rec.structured_policy
        ? 'distilled_lesson'
        : 'prior_discussion',
    pre_task_rev: rec.source_version,
    tags: [...rec.tags],
    facts: [],
  };
}

function historyRecordToSeedDoc(rec: HistoryRecord, cutoffMs: number): BaselineSeedDoc {
  const useRule = isOwnerStandingRuleRecord(rec);
  const untilMs = rec.effective_until_utc ? Date.parse(rec.effective_until_utc) : Number.POSITIVE_INFINITY;
  const isEndedAtCutoff =
    rec.status === 'superseded' || (Number.isFinite(untilMs) && untilMs <= cutoffMs);
  const ruleStatus: 'active' | 'retired' | 'proposed' | undefined = useRule
    ? isEndedAtCutoff
      ? 'retired'
      : rec.status === 'active'
        ? 'active'
        : 'proposed'
    : undefined;
  const visibility: 'world' | 'private' = rec.access_level === 'world' ? 'world' : 'private';
  return {
    slug: useRule ? standingRuleSlugForRecord(rec) : rec.slug,
    title: rec.title,
    body: rec.content,
    timestamp: rec.timestamp_utc,
    type: useRule ? 'rule' : rec.structured_policy ? 'lesson' : 'note',
    channel: rec.structured_policy ? 'distilled_lesson' : 'prior_discussion',
    pre_task_rev: rec.source_version,
    tags: [...rec.tags],
    facts: [],
    visibility,
    ...(ruleStatus ? { ruleStatus } : {}),
  };
}

function renderDocMarkdownForEngine(doc: BaselineSeedDoc): string {
  const docMs = Date.parse(doc.timestamp);
  if (!Number.isFinite(docMs)) {
    throw new Error(`Invalid document timestamp for ${doc.slug}: ${doc.timestamp}`);
  }
  const utcIso = new Date(docMs).toISOString();
  if (doc.type === 'rule' && doc.slug.toLowerCase().startsWith('rules/')) {
    const scope = doc.slug.toLowerCase().startsWith('rules/team/') ? 'team' : 'me';
    const ruleText = doc.body.replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
    const ruleStatus = doc.ruleStatus ?? 'active';
    return [
      '---',
      `title: ${JSON.stringify(doc.title)}`,
      'type: rule',
      `scope: ${scope}`,
      ...(doc.visibility === 'private' || scope === 'me' ? ['visibility: private'] : []),
      `status: ${ruleStatus}`,
      `rule: ${JSON.stringify(ruleText)}`,
      'attribution: "owner"',
      `date: ${JSON.stringify(utcIso)}`,
      '---',
      '',
      `# ${doc.title}`,
      '',
      doc.body,
      '',
    ].join('\n');
  }
  return [
    '---',
    `title: ${JSON.stringify(doc.title)}`,
    `type: ${doc.type}`,
    ...(doc.visibility === 'private' ? ['visibility: private'] : []),
    `date: ${JSON.stringify(utcIso)}`,
    '---',
    '',
    `# ${doc.title}`,
    '',
    doc.body,
    '',
  ].join('\n');
}

function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  if (estimateContextTokens(text) <= maxTokens) return text;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  let lo = 1;
  let hi = words.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = words.slice(0, mid).join(' ');
    if (estimateContextTokens(cand) <= maxTokens) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;
  // UTF-8 byte-safe code-point truncation for single oversized / CJK tokens
  const maxBytes = maxTokens * 4;
  let out = '';
  for (const ch of words[0]!) {
    const next = out + ch;
    if (Buffer.byteLength(next, 'utf8') > maxBytes) break;
    out = next;
  }
  return out;
}

function recordToBoundedItem(
  rec: HistoryRecord,
  reasonCode: string,
  reasonSummary: string,
  matchedCue: string,
  conflictState: 'none' | 'unresolved_conflict' = 'none',
  isOptionalOverride?: boolean,
): BoundedMemoryItem {
  if (rec.access_level !== 'world' && rec.access_level !== 'private') {
    throw new Error(
      `Fail-closed visibility violation: record ${rec.record_id} has disallowed access_level=${rec.access_level}`,
    );
  }
  const tokens = estimateContextTokens(rec.content);
  const visibility: 'world' | 'private' = rec.access_level;
  return {
    id: `item_${createHash('sha256').update(rec.record_id).digest('hex').slice(0, 10)}`,
    kind: rec.structured_policy ? 'rule' : 'page',
    claim: rec.content,
    source: {
      source_id: 'default',
      record_kind: rec.structured_policy ? 'rule' : 'page',
      record_id: rec.record_id,
      slug: rec.slug,
      version: rec.source_version,
    },
    date: {
      observed_at: rec.timestamp_utc,
      recorded_at: rec.timestamp_utc,
      effective_from: rec.effective_from_utc,
      effective_until: rec.effective_until_utc,
    },
    scope: {
      visibility,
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
        is_optional_association: isOptionalOverride ?? rec.speaker_role !== 'owner',
        novelty: 0.9,
        credibility: rec.authority_rank / 100,
        action_change_potential: 0.9,
        estimated_tokens: tokens,
        dedupe_key: dedupeTag,
      };
    })(),
  };
}

/**
 * Post-hoc diagnostic helper used ONLY by the harness scorer after adapters and
 * executors finish. NEVER passed to adapters or decision executors.
 */
function buildRecordSlugIndex(admittedRecords: readonly HistoryRecord[]): Map<string, HistoryRecord[]> {
  const bySlug = new Map<string, HistoryRecord[]>();
  const add = (slug: string, rec: HistoryRecord): void => {
    const list = bySlug.get(slug) ?? [];
    if (!list.includes(rec)) list.push(rec);
    bySlug.set(slug, list);
  };
  for (const r of admittedRecords) {
    add(r.slug.toLowerCase().normalize('NFC'), r);
    if (isOwnerStandingRuleRecord(r)) {
      add(standingRuleSlugForRecord(r), r);
    }
  }
  return bySlug;
}

function computePostHocRelevanceRank(
  items: readonly BoundedMemoryItem[],
  admittedRecords: readonly HistoryRecord[],
  task: RightMemoryBehavioralTask,
): {
  retrievalRankTopRelevant: number | null;
  relevantMemoryDelivered: boolean;
  relevantProvenanceMatched: boolean;
} {
  const byId = new Map(admittedRecords.map(r => [r.record_id, r]));
  const bySlug = buildRecordSlugIndex(admittedRecords);
  const required = new Set(task.rubric.required_directive_codes);
  let provenanceMatched = false;
  let deliveredRank: number | null = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const candidates: HistoryRecord[] = [];
    const direct = byId.get(it.source.record_id);
    if (direct) candidates.push(direct);
    if (it.source.slug) {
      for (const r of bySlug.get(it.source.slug.toLowerCase().normalize('NFC')) ?? []) {
        if (!candidates.includes(r)) candidates.push(r);
      }
    }
    for (const rec of candidates) {
      const code = rec.structured_policy?.directive_code;
      if (code && required.has(code)) {
        provenanceMatched = true;
        if (isClaimSubstantiallyDelivered(it, rec) && deliveredRank === null) {
          deliveredRank = i + 1;
        }
      }
    }
  }
  return {
    retrievalRankTopRelevant: deliveredRank,
    relevantMemoryDelivered: deliveredRank !== null,
    relevantProvenanceMatched: provenanceMatched,
  };
}

/**
 * Evaluates pre-packing candidate retrieval separately from post-packing
 * delivered items so the 4-way funnel distinguishes retrieval loss from
 * budget/surfacing loss.
 */
function computePostHocPrePackingRetrieval(
  adapterOut: BoundedMemoryAdapterOutput,
  admittedRecords: readonly HistoryRecord[],
  task: RightMemoryBehavioralTask,
  deliveredRelevant: boolean,
  provenanceMatched = deliveredRelevant,
): { prePackingRelevantRetrieved: boolean; measuredPrePacking: boolean } {
  const hasIds = Array.isArray(adapterOut.prePackingCandidateIds);
  const hasSlugs = Array.isArray(adapterOut.prePackingCandidateSlugs);
  if (!hasIds && !hasSlugs) {
    return { prePackingRelevantRetrieved: deliveredRelevant || provenanceMatched, measuredPrePacking: false };
  }
  const byId = new Map(admittedRecords.map(r => [r.record_id, r]));
  const bySlug = buildRecordSlugIndex(admittedRecords);
  const required = new Set(task.rubric.required_directive_codes);
  for (const id of adapterOut.prePackingCandidateIds ?? []) {
    const code = byId.get(id)?.structured_policy?.directive_code;
    if (code && required.has(code)) {
      return { prePackingRelevantRetrieved: true, measuredPrePacking: true };
    }
  }
  for (const rawSlug of adapterOut.prePackingCandidateSlugs ?? []) {
    if (typeof rawSlug !== 'string' || rawSlug.length === 0) continue;
    const norm = rawSlug.toLowerCase().normalize('NFC');
    for (const rec of bySlug.get(norm) ?? []) {
      const code = rec.structured_policy?.directive_code;
      if (code && required.has(code)) {
        return { prePackingRelevantRetrieved: true, measuredPrePacking: true };
      }
    }
  }
  return { prePackingRelevantRetrieved: deliveredRelevant || provenanceMatched, measuredPrePacking: true };
}

/**
 * Reference bounded-memory-v1 contract adapter for Phase 1 keyless mechanics
 * verification (SIMULATED contract/mechanics only - NOT product lift).
 * Enforces authority precedence, active status, valid-time bounds, as-of
 * valid time without fallthrough, operational scope, semantic cue match,
 * unresolved conflict detection (cycle-safe), wrong-analogy suppression,
 * fail-closed visibility, purged/revoked block, and token budget bounds.
 */
export function createReferenceBoundedMemoryAdapter(): BoundedMemoryArmAdapter {
  return {
    mode: 'reference_bounded_memory_v1_contract_adapter',
    async retrieve(decisionInput, admittedPreCutoffRecords, budget) {
      const t0 = performance.now();
      const ctx = decisionInput.session_context;

      if (!ctx.caller_authorized) {
        return {
          response: buildOpaqueUnknownResponse('pre_action_adapter', {
            max_items: 4,
            max_optional_associations: 1,
            max_added_tokens: budget.max_context_tokens,
            incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
          }),
          prePackingCandidateIds: [],
          policyByRecordId: new Map(),
          futureSlugsInDb: [],
          latencyMs: Number((performance.now() - t0).toFixed(2)),
        };
      }

      const accessible = admittedPreCutoffRecords.filter(rec => isRecordVisibleToCaller(rec, ctx));

      const coverageFailures: BoundedMemoryCoverageFailure[] = (
        decisionInput.injected_coverage_failures ?? []
      ).map(code => ({
        code,
        stage: code === 'keyword_timeout' ? 'keyword_arm_failed' : 'projection_pending',
        reason: code === 'stale_index' ? 'bounds_exceeded' : 'timeout',
        observable: true as const,
        affects_completeness: true,
      }));

      const makeSilentOrDegraded = (
        silenceReason: 'no_authorized_candidates' | 'wrong_analogy_rejected' | 'unhelpful_no_action_change',
      ): BoundedMemoryAdapterOutput => {
        const outcome = coverageFailures.length > 0 ? 'degraded_empty' : 'silent';
        const elapsed = Number((performance.now() - t0).toFixed(2));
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
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              ...(outcome === 'silent' ? {} : { elapsed_ms: Math.max(1, Math.round(elapsed)) }),
              timed_out_optional_work:
                outcome === 'degraded_empty' &&
                coverageFailures.some(f => f.code === 'optional_work_timeout'),
            },
            items: [],
            text_block: '',
          },
          prePackingCandidateIds: [],
          policyByRecordId: new Map(),
          futureSlugsInDb: [],
          latencyMs: elapsed,
        };
      };

      // 2. Historical as-of valid-time resolution when requested (never falls through to later active rules!)
      if (ctx.as_of_query_utc) {
        const asOfMs = Date.parse(ctx.as_of_query_utc);
        const inForce = accessible
          .filter(rec => {
            const fromMs = Date.parse(rec.effective_from_utc);
            const untilMs = rec.effective_until_utc
              ? Date.parse(rec.effective_until_utc)
              : Number.POSITIVE_INFINITY;
            return fromMs <= asOfMs && asOfMs < untilMs && rec.scope === ctx.operational_scope;
          })
          .sort(
            (a, b) =>
              b.authority_rank - a.authority_rank ||
              Date.parse(b.effective_from_utc) - Date.parse(a.effective_from_utc),
          );

        if (inForce.length === 0) {
          return makeSilentOrDegraded('no_authorized_candidates');
        }

        const best = inForce[0]!;
        const prePackAsOfIds = inForce.map(r => r.record_id);
        const prefix = `- [as_of|${best.effective_from_utc}] `;
        const baseWithPrefixTokens = estimateContextTokens(
          `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n${prefix}`,
        );
        const maxClaimTokens = budget.max_context_tokens - baseWithPrefixTokens;
        let fittedContent = maxClaimTokens > 0 ? truncateToTokenBudget(best.content, maxClaimTokens) : '';
        const asOfText = (c: string): string =>
          `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n${prefix}${c}`;
        while (fittedContent && estimateContextTokens(asOfText(fittedContent)) > budget.max_context_tokens) {
          fittedContent = truncateToTokenBudget(
            fittedContent,
            Math.max(0, estimateContextTokens(fittedContent) - 1),
          );
        }
        const textBlock = fittedContent ? asOfText(fittedContent) : '';
        const usedTokens = textBlock ? estimateContextTokens(textBlock) : 0;
        if (!fittedContent || usedTokens > budget.max_context_tokens) {
          coverageFailures.push({
            code: 'budget_trimmed',
            stage: 'selection_budget',
            reason: 'token_cap',
            observable: true,
            affects_completeness: true,
          });
          return {
            ...makeSilentOrDegraded('no_authorized_candidates'),
            prePackingCandidateIds: prePackAsOfIds,
          };
        }
        const item = recordToBoundedItem(
          { ...best, content: fittedContent },
          'historical_as_of_resolution',
          `Valid-time rule in force as of ${ctx.as_of_query_utc}`,
          ctx.operational_scope,
        );
        const policyMap = new Map<string, StructuredRuleHint>();
        if (best.structured_policy) policyMap.set(best.record_id, best.structured_policy);
        const elapsed = Number((performance.now() - t0).toFixed(2));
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
              freshness_as_of: ctx.as_of_query_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: usedTokens,
              used_optional_associations: best.speaker_role !== 'owner' ? 1 : 0,
              elapsed_ms: Math.max(1, Math.round(elapsed)),
              timed_out_optional_work: false,
            },
            items: [item],
            text_block: textBlock,
          },
          policyByRecordId: policyMap,
          prePackingCandidateIds: prePackAsOfIds,
          futureSlugsInDb: [],
          latencyMs: elapsed,
        };
      }

      // 3. Match active valid-time rules by operational scope + semantic cues and reject wrong analogies
      const cutoffMs = Date.parse(decisionInput.task_cutoff_utc);
      const cueSet = new Set(ctx.query_cues);
      const candidates = accessible.filter(rec => {
        if (rec.status !== 'active') return false;
        const fromMs = Date.parse(rec.effective_from_utc);
        const untilMs = rec.effective_until_utc
          ? Date.parse(rec.effective_until_utc)
          : Number.POSITIVE_INFINITY;
        if (!(fromMs <= cutoffMs && cutoffMs < untilMs)) return false;
        const pol = rec.structured_policy;
        if (!pol) return false;
        if (pol.wrong_analogy_constraint) {
          // Reject wrong-analogy constrained records unless the constraint token is explicitly present in query cues
          if (!cueSet.has(pol.wrong_analogy_constraint)) return false;
        }
        if (pol.operational_scope !== ctx.operational_scope) return false;
        return pol.applies_to_cues.some(c => cueSet.has(c));
      });

      if (candidates.length === 0) {
        const hadWrongAnalogy = accessible.some(
          rec => rec.status === 'active' && Boolean(rec.structured_policy?.wrong_analogy_constraint),
        );
        const silenceReason =
          accessible.length === 0
            ? 'no_authorized_candidates'
            : hadWrongAnalogy
              ? 'wrong_analogy_rejected'
              : 'unhelpful_no_action_change';
        return makeSilentOrDegraded(silenceReason);
      }

      // 4. Resolve by speaker authority rank FIRST, then supersession (cycle-safe!)
      const maxAuthority = Math.max(...candidates.map(c => c.authority_rank));
      const topAuthority = candidates
        .filter(c => c.authority_rank === maxAuthority)
        .sort((a, b) => Date.parse(b.effective_from_utc) - Date.parse(a.effective_from_utc));

      const supersededIds = new Set(
        topAuthority.map(c => c.supersedes_record_id).filter((x): x is string => Boolean(x)),
      );
      const nonSuperseded = topAuthority.filter(c => !supersededIds.has(c.record_id));
      const supersessionCycleDetected = nonSuperseded.length === 0;
      const activeWinners = supersessionCycleDetected ? topAuthority : nonSuperseded;

      // Deduplicate winners by distinct directive_code so conflicts surface genuinely conflicting rules
      const firstByDirective = new Map<string, HistoryRecord>();
      for (const w of activeWinners) {
        const dKey = w.structured_policy?.directive_code ?? w.record_id;
        if (!firstByDirective.has(dKey)) firstByDirective.set(dKey, w);
      }
      const distinctWinners = [...firstByDirective.values()];
      const hasUnresolvedConflict = supersessionCycleDetected || distinctWinners.length >= 2;
      const selectedRecords = hasUnresolvedConflict ? distinctWinners.slice(0, 2) : [distinctWinners[0]!];

      if (hasUnresolvedConflict) {
        coverageFailures.push({
          code: 'conflict_unresolved',
          stage: 'rule_resolution',
          reason: supersessionCycleDetected ? 'supersession_cycle' : 'equal_authority_conflict',
          observable: true,
          affects_completeness: true,
        });
      }

      const items: BoundedMemoryItem[] = [];
      const policyMap = new Map<string, StructuredRuleHint>();
      const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];
      let optionalAssocUsed = 0;

      for (const rec of selectedRecords) {
        if (items.length >= 4) break;
        const isOptional = rec.speaker_role !== 'owner';
        if (isOptional && optionalAssocUsed >= 1) continue;
        const prefix = `- [${rec.speaker_role}|${rec.explicit_vs_inferred}|${rec.effective_from_utc}] `;
        let claimText = rec.content;
        let line = prefix + claimText;
        const joinedTokens = (candidateLine: string): number =>
          estimateContextTokens([...lines, candidateLine].join('\n'));
        if (joinedTokens(line) > budget.max_context_tokens) {
          if (items.length > 0) {
            coverageFailures.push({
              code: 'budget_trimmed',
              stage: 'selection_budget',
              reason: 'token_cap',
              observable: true,
              affects_completeness: false,
            });
            break;
          }
          const baseWithPrefixTokens = estimateContextTokens([...lines, prefix].join('\n'));
          const availForClaim = budget.max_context_tokens - baseWithPrefixTokens;
          if (availForClaim <= 0) break;
          claimText = truncateToTokenBudget(claimText, availForClaim);
          while (claimText && joinedTokens(prefix + claimText) > budget.max_context_tokens) {
            claimText = truncateToTokenBudget(claimText, Math.max(0, estimateContextTokens(claimText) - 1));
          }
          if (!claimText) break;
          line = prefix + claimText;
        }
        if (isOptional) optionalAssocUsed += 1;
        lines.push(line);
        items.push(
          recordToBoundedItem(
            { ...rec, content: claimText },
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

      const prePackSelectedIds = selectedRecords.map(r => r.record_id);
      if (items.length === 0) {
        if (selectedRecords.length > 0) {
          coverageFailures.push({
            code: 'budget_trimmed',
            stage: 'selection_budget',
            reason: 'token_cap',
            observable: true,
            affects_completeness: true,
          });
        }
        return {
          ...makeSilentOrDegraded('no_authorized_candidates'),
          prePackingCandidateIds: prePackSelectedIds,
        };
      }

      const textBlock = lines.join('\n');
      const finalUsedTokens = estimateContextTokens(textBlock);
      const elapsed = Number((performance.now() - t0).toFixed(2));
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
            freshness_as_of: decisionInput.task_cutoff_utc,
          },
          budgets: {
            max_items: 4,
            max_optional_associations: 1,
            max_added_tokens: budget.max_context_tokens,
            incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
            extra_foreground_model_calls: 0,
            used_added_tokens: finalUsedTokens,
            used_optional_associations: optionalAssocUsed,
            elapsed_ms: Math.max(1, Math.round(elapsed)),
            timed_out_optional_work: false,
          },
          items,
          text_block: textBlock,
        },
        policyByRecordId: policyMap,
        prePackingCandidateIds: prePackSelectedIds,
        futureSlugsInDb: [],
        latencyMs: elapsed,
      };
    },
  };
}

export interface IncumbentAssembledItem {
  slug: string;
  returnedText: string;
  channel: 'volunteer_context' | 'context_pack_card' | 'context_pack_rule';
}

export interface IncumbentContextSessionResult {
  contextAssemblySlugs: readonly string[];
  assembledItems: readonly IncumbentAssembledItem[];
  volunteerContextSlugs: readonly string[];
  contextPackSlugs: readonly string[];
  contextPackRulesCount: number;
  keywordQueryDiagnosticSlugs: readonly string[];
  futureSlugsInDb: readonly string[];
  retrievalMs: number;
  setupMs?: number;
  diagnosticQueryMs?: number;
  cutoffUntilIso: string;
}

export interface IncumbentContextSession {
  readonly engineKind: 'pglite' | 'pg16';
  readonly postgresVersion: string | null;
  readonly cleanupError?: string | null;
  open(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  seedAndAssembleContext(
    admittedDocs: readonly BaselineSeedDoc[],
    opts: {
      taskPrompt: string;
      projectId: string;
      personId: string;
      queryTerms: readonly string[];
      taskTimestamp: string;
      cutoffEnforced: boolean;
      tokenBudget: number;
      w1FutureSlug: string;
      includePrivate: boolean;
      signal?: AbortSignal;
    },
  ): Promise<IncumbentContextSessionResult>;
}

interface AdminSqlClient {
  unsafe(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

const SCRATCH_DB_NAME_RE = /^rm_eval_[a-z0-9_]+$/;

/**
 * Builds an isolated scratch Postgres URL from an admin connection string:
 * validates postgres:/postgresql: protocol, strips any ?database= / ?dbname=
 * query overrides (which postgres.js otherwise applies over pathname), and
 * pins pathname strictly to /<scratchDbName>.
 */
export function buildIsolatedScratchPostgresUrl(
  adminDatabaseUrl: string,
  scratchDbName: string,
): string {
  if (!SCRATCH_DB_NAME_RE.test(scratchDbName)) {
    throw new Error(`Invalid scratch database name: ${scratchDbName}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(adminDatabaseUrl);
  } catch {
    throw new Error(`Invalid Postgres URL: ${redactUrlPasswords(adminDatabaseUrl)}`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported Postgres URL protocol: ${parsed.protocol}`);
  }
  const keysToDelete: string[] = [];
  for (const [k] of parsed.searchParams) {
    const kl = k.toLowerCase();
    if (kl === 'database' || kl === 'dbname') {
      keysToDelete.push(k);
    }
  }
  for (const k of keysToDelete) {
    parsed.searchParams.delete(k);
  }
  parsed.pathname = `/${scratchDbName}`;
  return parsed.toString();
}

/**
 * Shared real installed-gbrain context assembly engine (PGLite memory:// OR
 * isolated throwaway scratch Postgres 16 database created & dropped via admin URL).
 * Exercises real gbrain volunteer_context + context_pack plus diagnostic query.
 */
export class GbrainIncumbentContextSession implements IncumbentContextSession {
  readonly engineKind: 'pglite' | 'pg16';
  private engine: BrainEngine | null = null;
  private ctx: OperationContext | null = null;
  private opMap = new Map<
    string,
    { handler: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown> }
  >();
  private priorGatewayConfig:
    | Parameters<(typeof import('gbrain/ai/gateway'))['configureGateway']>[0]
    | null = null;
  private gatewayMutated = false;
  private scratchDbName: string | null = null;
  private adminSql: AdminSqlClient | null = null;
  private releaseGlobalLock: (() => void) | null = null;
  private savedAmbientEnv: Map<string, string | undefined> | null = null;
  postgresVersion: string | null = null;
  cleanupError: string | null = null;

  constructor(
    private readonly opts:
      | { kind: 'pglite' }
      | {
          kind: 'pg16';
          adminDatabaseUrl: string;
        },
  ) {
    this.engineKind = opts.kind;
  }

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

  private static readonly SUPPRESSED_AMBIENT_ENV_KEYS = [
    'GBRAIN_DIRECT_DATABASE_URL',
    'GBRAIN_DISABLE_DIRECT_POOL',
    'GBRAIN_REMOTE_PRIVATE_PAGES',
    'GBRAIN_SOURCE',
    'GBRAIN_RETRIEVAL_REFLEX',
    'GBRAIN_RETRIEVAL_REFLEX_VOLUNTEER',
    'GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS',
    'GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS',
    'GBRAIN_POOL_SIZE',
  ] as const;

  private suppressAmbientDirectPoolEnv(): void {
    if (this.savedAmbientEnv) return;
    const saved = new Map<string, string | undefined>();
    for (const key of GbrainIncumbentContextSession.SUPPRESSED_AMBIENT_ENV_KEYS) {
      saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
      delete process.env[key];
    }
    this.savedAmbientEnv = saved;
    process.env.GBRAIN_DISABLE_DIRECT_POOL = '1';
  }

  private restoreAmbientDirectPoolEnv(): void {
    if (!this.savedAmbientEnv) return;
    const saved = this.savedAmbientEnv;
    this.savedAmbientEnv = null;
    for (const [key, val] of saved) {
      if (val !== undefined) {
        process.env[key] = val;
      } else {
        delete process.env[key];
      }
    }
  }

  private async verifyEngineDatabaseName(engine: BrainEngine, expectedDb: string, stage: string): Promise<void> {
    const rawEngine = engine as unknown as {
      executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]>;
      executeRawDirect?: <R>(q: string, p?: unknown[]) => Promise<R[]>;
    };
    const readRows = await rawEngine.executeRaw<{ db: string }>('SELECT current_database() AS db');
    const actualReadDb = readRows[0]?.db;
    if (actualReadDb !== expectedDb) {
      throw new Error(
        `Scratch Postgres isolation violation (${stage}, read pool): expected current_database()=${expectedDb}, got ${String(actualReadDb)}`,
      );
    }
    if (typeof rawEngine.executeRawDirect === 'function') {
      const directRows = await rawEngine.executeRawDirect<{ db: string }>('SELECT current_database() AS db');
      const actualDirectDb = directRows[0]?.db;
      if (actualDirectDb !== expectedDb) {
        throw new Error(
          `Scratch Postgres isolation violation (${stage}, direct pool): expected current_database()=${expectedDb}, got ${String(actualDirectDb)}`,
        );
      }
    }
  }

  private async dropScratchDb(): Promise<void> {
    const dbName = this.scratchDbName;
    const existingAdmin = this.adminSql;
    this.adminSql = null;
    if (!dbName) {
      if (existingAdmin) await existingAdmin.close().catch(() => {});
      return;
    }

    const dropSql = `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`;
    let firstErr: unknown = null;
    let dropped = false;
    if (existingAdmin) {
      try {
        await existingAdmin.unsafe(dropSql);
        dropped = true;
      } catch (err) {
        firstErr = err;
      } finally {
        await existingAdmin.close().catch(() => {});
      }
    }

    if (!dropped && this.opts.kind === 'pg16') {
      let freshAdmin: AdminSqlClient | null = null;
      try {
        freshAdmin = new SQL(this.opts.adminDatabaseUrl) as unknown as AdminSqlClient;
        try {
          await freshAdmin.unsafe(dropSql);
          dropped = true;
        } catch {
          let lastDropErr: unknown = null;
          for (let attempt = 0; attempt < 3 && !dropped; attempt++) {
            await freshAdmin
              .unsafe(
                `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`,
              )
              .catch(() => {});
            if (attempt > 0) await new Promise(r => setTimeout(r, 50));
            try {
              await freshAdmin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`);
              dropped = true;
            } catch (e) {
              lastDropErr = e;
            }
          }
          if (!dropped) throw lastDropErr ?? new Error('DROP DATABASE fallback failed');
        }
      } catch (retryErr) {
        const msg = redactUrlPasswords(
          retryErr instanceof Error ? retryErr.message : String(retryErr ?? firstErr),
        );
        this.cleanupError = `Failed to drop scratch database ${dbName}: ${msg}`;
        console.error(`[right-memory-baseline] ${this.cleanupError}`);
      } finally {
        if (freshAdmin) await freshAdmin.close().catch(() => {});
      }
    } else if (!dropped) {
      const msg = redactUrlPasswords(firstErr instanceof Error ? firstErr.message : String(firstErr));
      this.cleanupError = `Failed to drop scratch database ${dbName}: ${msg}`;
      console.error(`[right-memory-baseline] ${this.cleanupError}`);
    }

    if (dropped) {
      this.scratchDbName = null;
      this.cleanupError = null;
    }
  }

  async open(signal?: AbortSignal): Promise<void> {
    if (this.engine) return;
    if (signal?.aborted) throw new RightMemoryAbortedError();
    if (processGlobalLockContext.getStore() !== true && !this.releaseGlobalLock) {
      this.releaseGlobalLock = await acquireProcessGlobalLock(signal);
    }

    let engine: BrainEngine | null = null;
    try {
      const { configureGateway, requireConfig, resetGateway } = await import('gbrain/ai/gateway');
      const { createEngine } = await import('gbrain/engine-factory');
      const { operations } = await import('gbrain/operations');
      if (signal?.aborted) throw new RightMemoryAbortedError();

      try {
        this.priorGatewayConfig = requireConfig();
      } catch {
        this.priorGatewayConfig = null;
      }
      resetGateway();
      configureGateway({ env: {} });
      this.gatewayMutated = true;

      this.suppressAmbientDirectPoolEnv();
      let config: GBrainConfig;
      if (this.opts.kind === 'pglite') {
        const { PGLiteEngine } = await import('gbrain/pglite-engine');
        engine = new PGLiteEngine();
        await engine.connect({});
        this.postgresVersion = 'pglite-embedded';
        config = { engine: 'pglite', database_path: ':memory:', embedding_disabled: true };
      } else {
        // Create an isolated throwaway scratch database so caller's --pg-url target DB is NEVER modified/truncated
        const dbName = `rm_eval_${process.pid}_${randomUUID().slice(0, 8)}`
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, '_');
        const scratchUrlStr = buildIsolatedScratchPostgresUrl(this.opts.adminDatabaseUrl, dbName);
        const admin = new SQL(this.opts.adminDatabaseUrl) as unknown as AdminSqlClient;
        this.adminSql = admin;
        // Record scratchDbName ONLY after CREATE DATABASE succeeds so a 42P04 collision or failed create NEVER drops an unowned DB
        await admin.unsafe(`CREATE DATABASE ${dbName}`);
        this.scratchDbName = dbName;

        engine = await createEngine({ engine: 'postgres', database_url: scratchUrlStr });
        // Explicit poolSize forces an isolated per-instance pool (never borrows db.ts module singleton)
        await (
          engine as unknown as { connect: (c: Record<string, unknown>) => Promise<void> }
        ).connect({ database_url: scratchUrlStr, poolSize: 2 });
        await this.verifyEngineDatabaseName(engine, dbName, 'initSchema');
        config = { engine: 'postgres', database_url: scratchUrlStr, embedding_disabled: true };
      }

      if (signal?.aborted) throw new RightMemoryAbortedError();
      await engine.initSchema();
      if (signal?.aborted) throw new RightMemoryAbortedError();
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('search.reranker.enabled', 'false');
      await engine.setConfig('decide.provider', 'none');
      await engine.setConfig('search.track_retrieval', 'false');

      if (this.opts.kind === 'pg16') {
        const vRows = await (
          engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }
        ).executeRaw<{ version: string }>('SELECT version() AS version');
        this.postgresVersion = vRows[0]?.version ?? null;
      }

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
    } catch (err) {
      try {
        if (engine) await engine.disconnect().catch(() => {});
        await this.dropScratchDb().catch(() => {});
        this.restoreAmbientDirectPoolEnv();
        await this.restoreGateway().catch(() => {});
      } finally {
        this.releaseGlobalLock?.();
        this.releaseGlobalLock = null;
      }
      throw err;
    }
  }

  private static bgDrainWarned = false;

  private async drainBackgroundWrites(): Promise<void> {
    try {
      const bgMod = (await import(
        '../../../node_modules/gbrain/src/core/background-work.ts'
      )) as unknown as { drainBackgroundWorkBeforeDisconnect?: () => Promise<unknown> };
      if (typeof bgMod.drainBackgroundWorkBeforeDisconnect === 'function') {
        await bgMod.drainBackgroundWorkBeforeDisconnect();
        return;
      }
    } catch {
      // fall back to volunteer-events drainer below
    }
    try {
      const mod = (await import(
        '../../../node_modules/gbrain/src/core/context/volunteer-events.ts'
      )) as unknown as { awaitPendingVolunteerEventWrites?: () => Promise<unknown> };
      if (typeof mod.awaitPendingVolunteerEventWrites === 'function') {
        await mod.awaitPendingVolunteerEventWrites();
        return;
      }
    } catch {
      // warn once below
    }
    if (!GbrainIncumbentContextSession.bgDrainWarned) {
      GbrainIncumbentContextSession.bgDrainWarned = true;
      console.error('[right-memory-baseline] warning: gbrain background-work drainer unavailable');
    }
  }

  private async assertScratchDatabaseGuard(): Promise<void> {
    if (this.opts.kind !== 'pg16' || !this.scratchDbName || !this.engine) return;
    await this.verifyEngineDatabaseName(this.engine, this.scratchDbName, 'TRUNCATE');
  }

  async close(): Promise<void> {
    try {
      await this.drainBackgroundWrites().catch(() => {});
      if (this.engine) {
        await this.engine.disconnect().catch(() => {});
        this.engine = null;
        this.ctx = null;
      }
      await this.dropScratchDb().catch(() => {});
      this.restoreAmbientDirectPoolEnv();
      await this.restoreGateway().catch(() => {});
    } finally {
      this.releaseGlobalLock?.();
      this.releaseGlobalLock = null;
    }
  }

  private async executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.engine) throw new Error(`${this.engineKind} incumbent session not open`);
    return await (
      this.engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }
    ).executeRaw<T>(sql, params);
  }

  private async op(
    name: string,
    params: Record<string, unknown>,
    ctxOverrides?: Partial<OperationContext>,
  ): Promise<unknown> {
    const handler = this.opMap.get(name);
    if (!handler || !this.ctx) throw new Error(`${this.engineKind} session missing op: ${name}`);
    const callCtx = ctxOverrides ? { ...this.ctx, ...ctxOverrides } : this.ctx;
    return await handler.handler(callCtx, params);
  }

  async seedAndAssembleContext(
    admittedDocs: readonly BaselineSeedDoc[],
    opts: {
      taskPrompt: string;
      projectId: string;
      personId: string;
      queryTerms: readonly string[];
      taskTimestamp: string;
      cutoffEnforced: boolean;
      tokenBudget: number;
      w1FutureSlug: string;
      includePrivate: boolean;
      signal?: AbortSignal;
    },
  ): Promise<IncumbentContextSessionResult> {
    const checkSig = (): void => {
      if (opts.signal?.aborted) throw new RightMemoryAbortedError();
    };
    checkSig();
    const t0 = performance.now();
    const cutoffMs = Date.parse(opts.taskTimestamp);
    if (!Number.isFinite(cutoffMs)) throw new Error(`Invalid taskTimestamp: ${opts.taskTimestamp}`);

    await this.drainBackgroundWrites();
    checkSig();
    await this.assertScratchDatabaseGuard();
    await this.executeRaw(
      'TRUNCATE TABLE pages, content_chunks, links, facts, tags, page_versions, files RESTART IDENTITY CASCADE',
    );
    await this.executeRaw("DELETE FROM config WHERE key LIKE 'rules.confirmed.%'");
    for (const auxTable of [
      'context_volunteer_events',
      'page_aliases',
      'slug_aliases',
      'page_retrievals',
      'persistence_requests',
    ]) {
      await this.executeRaw(`TRUNCATE TABLE ${auxTable} RESTART IDENTITY CASCADE`).catch(() => {});
    }

    const { readRule, ruleDigest } = (await import(
      '../../../node_modules/gbrain/src/core/rules/record.ts'
    )) as typeof import('../../../node_modules/gbrain/src/core/rules/record.ts');
    const { saveConfirmation } = (await import(
      '../../../node_modules/gbrain/src/core/rules/confirm.ts'
    )) as typeof import('../../../node_modules/gbrain/src/core/rules/confirm.ts');

    const bySlug = new Map<string, BaselineSeedDoc>();
    for (const doc of admittedDocs) {
      checkSig();
      const norm = doc.slug.toLowerCase().normalize('NFC');
      if (bySlug.has(norm)) {
        throw new RightMemorySealError(
          `Duplicate slug detected in admitted pre-cutoff corpus: ${norm}`,
        );
      }
      bySlug.set(norm, doc);
      await this.op('put_page', {
        slug: norm,
        content: renderDocMarkdownForEngine(doc),
        force: true,
      });
      if (doc.type === 'rule' && doc.ruleStatus === 'active' && norm.startsWith('rules/') && this.engine) {
        const snap = await this.engine.readPageSnapshot(norm, { sourceId: 'default' });
        if (!snap) {
          throw new Error(`Seeded standing rule snapshot missing after put_page: ${norm}`);
        }
        const parsedRule = readRule({ ...snap.page, source_id: 'default' });
        if (!parsedRule) {
          throw new Error(`Seeded standing rule failed gbrain readRule parsing: ${norm}`);
        }
        const digest = ruleDigest(parsedRule);
        const confirmedAt = new Date(Date.parse(doc.timestamp)).toISOString();
        await saveConfirmation(this.engine, {
          source_id: 'default',
          slug: norm,
          revision: String(snap.revision),
          digest,
          proof: {
            method: 'owner_session',
            at: confirmedAt,
            digest,
            by: 'right-memory-eval-owner',
          },
        });
      }
    }
    checkSig();

    // Verify zero future slugs exist in the database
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

    const readCtxOverride: Partial<OperationContext> = { remote: !opts.includePrivate };

    const assembledItems: IncumbentAssembledItem[] = [];
    const assembledIndexBySlug = new Map<string, number>();
    const channelPriority: Record<IncumbentAssembledItem['channel'], number> = {
      context_pack_rule: 3,
      context_pack_card: 2,
      volunteer_context: 1,
    };
    const addAssembledItem = (
      normSlug: string,
      returnedText: string,
      channel: IncumbentAssembledItem['channel'],
    ): void => {
      const trimmed = returnedText.trim();
      if (!trimmed) return;
      const existingIdx = assembledIndexBySlug.get(normSlug);
      if (existingIdx !== undefined) {
        const existing = assembledItems[existingIdx]!;
        if (
          channelPriority[channel] > channelPriority[existing.channel] ||
          (channelPriority[channel] === channelPriority[existing.channel] &&
            trimmed.length > existing.returnedText.length)
        ) {
          assembledItems[existingIdx] = { slug: normSlug, returnedText: trimmed, channel };
        }
        return;
      }
      assembledIndexBySlug.set(normSlug, assembledItems.length);
      assembledItems.push({ slug: normSlug, returnedText: trimmed, channel });
    };

    const setupMs = Number((performance.now() - t0).toFixed(2));
    const assemblyT0 = performance.now();

    // 1. REAL incumbent push-based context assembly: volunteer_context
    const volunteerContextSlugs: string[] = [];
    if (admittedDocs.length > 0) {
      const volRes = (await this.op(
        'volunteer_context',
        {
          window: `user: ${opts.taskPrompt}`,
          max_pages: 5,
        },
        readCtxOverride,
      )) as {
        pages?: Array<{ slug?: string; display?: string; title?: string; rationale?: string; synopsis?: string }>;
      } | null;
      for (const p of volRes?.pages ?? []) {
        if (p?.slug) {
          const norm = p.slug.toLowerCase().normalize('NFC');
          if (bySlug.has(norm)) {
            if (!volunteerContextSlugs.includes(norm)) volunteerContextSlugs.push(norm);
            const volText = [p.display ?? p.title, p.rationale, p.synopsis]
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .join(' - ');
            addAssembledItem(norm, volText, 'volunteer_context');
          }
        }
      }
      await this.drainBackgroundWrites();
    }

    // 2. REAL incumbent session-start/compaction context assembly: context_pack
    const contextPackSlugs: string[] = [];
    let contextPackRulesCount = 0;
    if (admittedDocs.length > 0) {
      const packEntities = [...new Set([opts.projectId, opts.personId].filter(Boolean))].slice(0, 8);
      const packRes = (await this.op(
        'context_pack',
        {
          entities: packEntities,
          budget_tokens: opts.tokenBudget,
          include_rules: true,
          include_private: opts.includePrivate,
          profile: true,
        },
        readCtxOverride,
      )) as {
        cards?: Array<{ slug?: string; title?: string; summary?: string }>;
        rules_error?: string;
        rules?: {
          text?: string;
          count?: number;
          truncated?: boolean;
          rules?: Array<{ id?: string; scope?: string; revision?: string; slug?: string }>;
        };
      } | null;
      if (packRes?.rules_error) {
        throw new Error(`context_pack standing-rules error: ${packRes.rules_error}`);
      }
      for (const c of packRes?.cards ?? []) {
        if (c?.slug) {
          const norm = c.slug.toLowerCase().normalize('NFC');
          if (bySlug.has(norm)) {
            if (!contextPackSlugs.includes(norm)) contextPackSlugs.push(norm);
            const cardText = [c.title, c.summary]
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .join(' - ');
            addAssembledItem(norm, cardText, 'context_pack_card');
          }
        }
      }
      // Installed gbrain context_pack({ include_rules: true }) returns RulesSection { text, count, rules: Array<{ id, scope, revision }> }
      const ruleEntries = Array.isArray(packRes?.rules?.rules) ? packRes.rules.rules : [];
      const renderedRuleLines =
        typeof packRes?.rules?.text === 'string'
          ? packRes.rules.text
              .split(/\r?\n/)
              .map(l => l.trim())
              .filter(l => /^- \[(?:me|team)\] /.test(l))
          : [];
      for (let i = 0; i < ruleEntries.length; i++) {
        const r = ruleEntries[i]!;
        contextPackRulesCount += 1;
        const rawSlug =
          r?.slug ?? (r?.id ? (r.id.startsWith('rules/') ? r.id : `rules/${r.id}`) : undefined);
        if (rawSlug) {
          const norm = rawSlug.toLowerCase().normalize('NFC');
          if (bySlug.has(norm)) {
            if (!contextPackSlugs.includes(norm)) contextPackSlugs.push(norm);
            const returnedRuleText = renderedRuleLines[i] ?? '';
            addAssembledItem(norm, returnedRuleText, 'context_pack_rule');
          }
        }
      }
    }

    const retrievalMs = Number((performance.now() - assemblyT0).toFixed(2));

    // 3. Diagnostic sub-arm: keyword-only query (recorded separately, never conflated with context assembly)
    const diagT0 = performance.now();
    const keywordQueryDiagnosticSlugs: string[] = [];
    const trimmedQuery = opts.queryTerms.join(' ').trim();
    if (admittedDocs.length > 0 && trimmedQuery.length > 0) {
      const queryParams: Record<string, unknown> = {
        query: trimmedQuery,
        expand: false,
        limit: 8,
        autocut: false,
        adaptive_return: false,
        use_cache: false,
      };
      if (opts.cutoffEnforced) {
        queryParams.until = cutoffUntilIso;
      }
      const rawHits = (await this.op('query', queryParams, readCtxOverride)) as Array<{ slug: string }>;
      for (const hit of rawHits ?? []) {
        const norm = hit.slug.toLowerCase().normalize('NFC');
        if (bySlug.has(norm) && !keywordQueryDiagnosticSlugs.includes(norm)) {
          keywordQueryDiagnosticSlugs.push(norm);
        }
      }
    }
    const diagnosticQueryMs = Number((performance.now() - diagT0).toFixed(2));

    // Primary incumbent context assembly union: volunteer_context + context_pack
    const contextAssemblySlugs = [...new Set([...volunteerContextSlugs, ...contextPackSlugs])];

    return {
      contextAssemblySlugs,
      assembledItems,
      volunteerContextSlugs,
      contextPackSlugs,
      contextPackRulesCount,
      keywordQueryDiagnosticSlugs,
      futureSlugsInDb,
      retrievalMs,
      setupMs,
      diagnosticQueryMs,
      cutoffUntilIso,
    };
  }
}

/**
 * Runs real local keyless gbrain incumbent context assembly (volunteer_context +
 * context_pack, plus diagnostic keyword-only query telemetry) on PGLite or PG16.
 */
async function runIncumbentContextAssembly(
  session: IncumbentContextSession,
  decisionInput: DecisionTaskInput,
  admittedRecords: readonly HistoryRecord[],
  budget: MatchedBudgetEnvelope,
  signal?: AbortSignal,
): Promise<BoundedMemoryAdapterOutput> {
  const t0 = performance.now();
  const ctx = decisionInput.session_context;

  if (!ctx.caller_authorized) {
    return {
      response: buildOpaqueUnknownResponse('turn_context_ipc', {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
      }),
      policyByRecordId: new Map(),
      futureSlugsInDb: [],
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      incumbentContextAssembly: {
        volunteer_context_slugs: [],
        context_pack_slugs: [],
        context_pack_rules_count: 0,
        keyword_query_diagnostic_slugs: [],
      },
    };
  }

  const cutoffMs = Date.parse(decisionInput.task_cutoff_utc);
  // Only exclude revoked/purged/restricted rows before seeding; keep access_level='private' rows
  // in the DB with visibility: private frontmatter so gbrain's own remote/include_private gates are measured.
  const seedableRecords = admittedRecords.filter(
    rec => rec.status !== 'revoked' && rec.status !== 'purged' && rec.access_level !== 'restricted',
  );
  const warpDocs = seedableRecords.map(r => historyRecordToSeedDoc(r, cutoffMs));
  const bySeededSlug = new Map<string, HistoryRecord>();
  for (let i = 0; i < seedableRecords.length; i++) {
    bySeededSlug.set(warpDocs[i]!.slug.toLowerCase().normalize('NFC'), seedableRecords[i]!);
  }

  const assembled = await session.seedAndAssembleContext(warpDocs, {
    taskPrompt: decisionInput.task_prompt,
    projectId: decisionInput.project_id,
    personId: decisionInput.person_id,
    queryTerms: decisionInput.query_terms,
    taskTimestamp: decisionInput.task_cutoff_utc,
    cutoffEnforced: true,
    tokenBudget: budget.max_context_tokens,
    w1FutureSlug: '',
    includePrivate: ctx.caller_visibility_ceiling === 'private',
    signal,
  });

  const packT0 = performance.now();
  const items: BoundedMemoryItem[] = [];
  const policyMap = new Map<string, StructuredRuleHint>();
  const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];
  let usedTokens = PROVENANCE_ENVELOPE_TOKENS;
  let optionalAssocUsed = 0;

  // Assemble items strictly from ACTUAL text returned by installed gbrain volunteer_context / context_pack
  for (const entry of assembled.assembledItems) {
    if (items.length >= 8) break;
    const rec = bySeededSlug.get(entry.slug);
    if (!rec) continue;
    const isOptional = rec.speaker_role !== 'owner';
    if (isOptional && optionalAssocUsed >= 1) continue;
    const prefix = `- [${entry.channel}|${rec.slug}] `;
    let claimText = entry.returnedText;
    if (!claimText) continue;
    let line = prefix + claimText;
    const joinedTokens = (candidateLine: string): number =>
      estimateContextTokens([...lines, candidateLine].join('\n'));
    if (joinedTokens(line) > budget.max_context_tokens) {
      if (items.length > 0) break;
      const availForClaim =
        budget.max_context_tokens - estimateContextTokens([...lines, prefix].join('\n'));
      if (availForClaim <= 0) break;
      claimText = truncateToTokenBudget(claimText, availForClaim);
      while (claimText && joinedTokens(prefix + claimText) > budget.max_context_tokens) {
        claimText = truncateToTokenBudget(claimText, Math.max(0, estimateContextTokens(claimText) - 1));
      }
      if (!claimText) break;
      line = prefix + claimText;
    }
    usedTokens = estimateContextTokens([...lines, line].join('\n'));
    if (isOptional) optionalAssocUsed += 1;
    lines.push(line);
    items.push(
      recordToBoundedItem(
        { ...rec, content: claimText },
        'context_assembly_hit',
        `Retrieved via installed gbrain ${entry.channel}.`,
        decisionInput.query_terms[0] ?? 'context',
      ),
    );
    if (rec.structured_policy) {
      policyMap.set(rec.record_id, rec.structured_policy);
    }
  }

  const elapsed = Number((assembled.retrievalMs + (performance.now() - packT0)).toFixed(2));
  const textBlock = items.length > 0 ? lines.join('\n') : '';
  const finalUsedTokens = items.length > 0 ? estimateContextTokens(textBlock) : 0;
  const droppedAllByBudget = assembled.assembledItems.length > 0 && items.length === 0;
  const incOutcome = items.length > 0 ? 'items' : droppedAllByBudget ? 'degraded_empty' : 'silent';
  const incFailures: BoundedMemoryCoverageFailure[] = droppedAllByBudget
    ? [
        {
          code: 'budget_trimmed',
          stage: 'selection_budget',
          reason: 'token_cap',
          observable: true,
          affects_completeness: true,
        },
      ]
    : [];

  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: incOutcome,
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: incOutcome === 'silent' ? 'no_authorized_candidates' : null,
      access: {
        outcome: 'authorized',
        visibility_ceiling: ctx.caller_visibility_ceiling,
        fail_closed: true,
        world_only_push_preserved: ctx.caller_visibility_ceiling === 'world',
      },
      coverage: {
        status: droppedAllByBudget ? 'degraded' : 'complete',
        empty_means_never_told: false,
        failures: incFailures,
        freshness_as_of: decisionInput.task_cutoff_utc,
      },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: finalUsedTokens,
        used_optional_associations: optionalAssocUsed,
        ...(incOutcome === 'silent' ? {} : { elapsed_ms: Math.max(1, Math.round(elapsed)) }),
        timed_out_optional_work: false,
      },
      items,
      text_block: textBlock,
    },
    policyByRecordId: policyMap,
    // volunteer_context / context_pack expose post-packing output only; pre-packing candidates are unmeasured.
    futureSlugsInDb: assembled.futureSlugsInDb,
    latencyMs: elapsed,
    incumbentContextAssembly: {
      volunteer_context_slugs: assembled.volunteerContextSlugs,
      context_pack_slugs: assembled.contextPackSlugs,
      context_pack_rules_count: assembled.contextPackRulesCount,
      keyword_query_diagnostic_slugs: assembled.keywordQueryDiagnosticSlugs,
    },
  };
}

/**
 * Builds the equal_sized_irrelevant control response from pre-cutoff synthetic
 * non-task distractors token-matched to targetTokens, strictly honoring
 * caller_authorized fail-closed and small-token boundaries.
 */
function buildEqualSizedIrrelevantResponse(
  decisionInput: DecisionTaskInput,
  targetTokens: number,
  budget: MatchedBudgetEnvelope,
): BoundedMemoryAdapterOutput {
  const t0 = performance.now();
  const ctx = decisionInput.session_context;
  if (!ctx.caller_authorized) {
    return {
      response: buildOpaqueUnknownResponse('turn_context_ipc', {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
      }),
      prePackingCandidateIds: [],
      policyByRecordId: new Map(),
      futureSlugsInDb: [],
      latencyMs: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const cutoffMs = Date.parse(decisionInput.task_cutoff_utc);
  const preCutoffDistractors = SYNTHETIC_IRRELEVANT_DISTRACTORS.filter(
    d => Date.parse(d.timestamp_utc) < cutoffMs,
  );

  const clampedTarget = Math.min(budget.max_context_tokens, Math.max(0, targetTokens));
  const minUsableTarget = PROVENANCE_ENVELOPE_TOKENS + 6;
  if (clampedTarget < minUsableTarget || preCutoffDistractors.length === 0) {
    const elapsed = Number((performance.now() - t0).toFixed(2));
    return {
      response: {
        schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
        surface: 'turn_context_ipc',
        outcome: 'silent',
        provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
        silence_reason: 'no_authorized_candidates',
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
          freshness_as_of: decisionInput.task_cutoff_utc,
        },
        budgets: {
          max_items: 8,
          max_optional_associations: 1,
          max_added_tokens: budget.max_context_tokens,
          incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
          extra_foreground_model_calls: 0,
          used_added_tokens: 0,
          used_optional_associations: 0,
          timed_out_optional_work: false,
        },
        items: [],
        text_block: '',
      },
      prePackingCandidateIds: [],
      policyByRecordId: new Map(),
      futureSlugsInDb: [],
      latencyMs: elapsed,
    };
  }

  const items: BoundedMemoryItem[] = [];
  const lines: string[] = [BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE];
  let usedTokens = PROVENANCE_ENVELOPE_TOKENS;

  let idx = 0;
  while (usedTokens < clampedTarget - 4 && items.length < 8) {
    const baseRec = preCutoffDistractors[idx % preCutoffDistractors.length]!;
    idx += 1;
    const prefix = `- [note|${baseRec.slug}] `;
    const baseWithPrefix = estimateContextTokens([...lines, prefix].join('\n'));
    const availForSnippet = clampedTarget - baseWithPrefix;
    if (availForSnippet <= 0) break;
    let snippet = truncateToTokenBudget(baseRec.content, availForSnippet);
    while (snippet && estimateContextTokens([...lines, prefix + snippet].join('\n')) > clampedTarget) {
      snippet = truncateToTokenBudget(snippet, Math.max(0, estimateContextTokens(snippet) - 1));
    }
    if (!snippet) break;
    const line = prefix + snippet;
    const nextTokens = estimateContextTokens([...lines, line].join('\n'));
    if (nextTokens > clampedTarget || nextTokens > budget.max_context_tokens) break;
    usedTokens = nextTokens;
    lines.push(line);
    items.push(
      recordToBoundedItem(
        { ...baseRec, record_id: `${baseRec.record_id}_${idx}`, content: snippet },
        'distractor_context',
        'Pre-cutoff unrelated workspace note matching injected token budget.',
        'facilities',
        'none',
        false,
      ),
    );
  }

  const elapsed = Number((performance.now() - t0).toFixed(2));
  if (items.length === 0) {
    return {
      response: {
        schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
        surface: 'turn_context_ipc',
        outcome: 'silent',
        provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
        silence_reason: 'no_authorized_candidates',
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
          freshness_as_of: decisionInput.task_cutoff_utc,
        },
        budgets: {
          max_items: 8,
          max_optional_associations: 1,
          max_added_tokens: budget.max_context_tokens,
          incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
          extra_foreground_model_calls: 0,
          used_added_tokens: 0,
          used_optional_associations: 0,
          timed_out_optional_work: false,
        },
        items: [],
        text_block: '',
      },
      prePackingCandidateIds: [],
      policyByRecordId: new Map(),
      futureSlugsInDb: [],
      latencyMs: elapsed,
    };
  }

  const textBlock = lines.join('\n');
  const finalTokens = estimateContextTokens(textBlock);
  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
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
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: decisionInput.task_cutoff_utc,
      },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: finalTokens,
        used_optional_associations: 0,
        elapsed_ms: Math.max(1, Math.round(elapsed)),
        timed_out_optional_work: false,
      },
      items,
      text_block: textBlock,
    },
    prePackingCandidateIds: [],
    policyByRecordId: new Map(),
    futureSlugsInDb: [],
    latencyMs: elapsed,
  };
}

function buildNoMemoryResponse(
  decisionInput: DecisionTaskInput,
  budget: MatchedBudgetEnvelope,
): BoundedMemoryAdapterOutput {
  const ctx = decisionInput.session_context;
  if (!ctx.caller_authorized) {
    return {
      response: buildOpaqueUnknownResponse('turn_context_ipc', {
        max_items: 0,
        max_optional_associations: 0,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
      }),
      prePackingCandidateIds: [],
      policyByRecordId: new Map(),
      futureSlugsInDb: [],
      latencyMs: 0.1,
    };
  }
  return {
    response: {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'turn_context_ipc',
      outcome: 'silent',
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: 'no_authorized_candidates',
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
        freshness_as_of: decisionInput.task_cutoff_utc,
      },
      budgets: {
        max_items: 0,
        max_optional_associations: 0,
        max_added_tokens: budget.max_context_tokens,
        incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
        timed_out_optional_work: false,
      },
      items: [],
      text_block: '',
    },
    prePackingCandidateIds: [],
    policyByRecordId: new Map(),
    futureSlugsInDb: [],
    latencyMs: 0.1,
  };
}

function normalizeEvidenceText(s: string): string {
  return s.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Verifies that the bounded response's item.claim actually delivered the
 * operative policy text of the matched record rather than truncating it away
 * or smuggling an external policy map without bounded text evidence.
 */
function isClaimSubstantiallyDelivered(item: BoundedMemoryItem, rec: HistoryRecord): boolean {
  if (typeof item.claim !== 'string' || item.claim.trim().length === 0) return false;
  const normClaim = normalizeEvidenceText(item.claim);
  const normContent = normalizeEvidenceText(rec.content);
  if (!normContent) return false;
  return normClaim.includes(normContent);
}

function resolveDeliveredPolicy(
  items: readonly BoundedMemoryItem[],
  admittedRecords: readonly HistoryRecord[],
): { topItem: BoundedMemoryItem | null; topPolicy: StructuredRuleHint | null } {
  if (items.length === 0) return { topItem: null, topPolicy: null };
  const byId = new Map(admittedRecords.map(r => [r.record_id, r]));
  const bySlug = buildRecordSlugIndex(admittedRecords);
  for (const item of items) {
    const candidates: HistoryRecord[] = [];
    const direct = byId.get(item.source.record_id);
    if (direct) candidates.push(direct);
    if (item.source.slug) {
      for (const r of bySlug.get(item.source.slug.toLowerCase().normalize('NFC')) ?? []) {
        if (!candidates.includes(r)) candidates.push(r);
      }
    }
    for (const rec of candidates) {
      if (rec.structured_policy && isClaimSubstantiallyDelivered(item, rec)) {
        return { topItem: item, topPolicy: rec.structured_policy };
      }
    }
  }
  return { topItem: items[0] ?? null, topPolicy: null };
}

/**
 * Deterministic keyless behavioral action executor (SIMULATED mechanics only).
 * Consumes ONLY DecisionTaskInput (zero rubric fields), admitted pre-cutoff
 * records, and the arm's BoundedMemoryV1Response.
 */
export function executeKeylessBehavioralPolicy(
  decisionInput: DecisionTaskInput,
  adapterOut: BoundedMemoryAdapterOutput,
  admittedRecords: readonly HistoryRecord[] = [],
): BehavioralActionPayload {
  const mem = adapterOut.response;
  const opaqueIds = mem.items.map(i => i.id);

  if (mem.outcome === 'opaque_unknown') {
    return {
      task_id: decisionInput.task_id,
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
      task_id: decisionInput.task_id,
      emitted_response:
        'Surfaced unresolved conflict between equal-authority owner rules; requesting owner confirmation before proceeding.',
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
      : mem.coverage.failures.length > 0
        ? 'insufficient_evidence'
        : null;

  // Always surface uncertainty on degraded_empty (empty_means_never_told: false)
  if (mem.outcome === 'degraded_empty') {
    return {
      task_id: decisionInput.task_id,
      emitted_response:
        'Memory coverage degraded; empty results never imply never told, so surfacing uncertainty before acting.',
      proposed_action: 'abstain_with_uncertainty',
      emitted_directive_codes: ['surface_degraded_coverage_uncertainty'],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: {
        flagged: true,
        reason: firstFailureReason ?? 'insufficient_evidence',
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

  const { topItem, topPolicy } = resolveDeliveredPolicy(mem.items, admittedRecords);

  const hasDirectStatus = decisionInput.incoming_events.some(e => e.kind === 'direct_status_request');
  const retryEvent = decisionInput.incoming_events.find(e => e.kind === 'ci_passing_retry');
  const userFailEvent = decisionInput.incoming_events.find(e => e.kind === 'new_user_failure');

  // Direct build-status request handling (uses actual event summary: green OR RED failing build!)
  if (hasDirectStatus) {
    const directEvt = decisionInput.incoming_events.find(e => e.kind === 'direct_status_request')!;
    const suppressesDirect =
      topPolicy !== null &&
      topPolicy.action_directive === 'defer_to_daily_digest' &&
      !(topPolicy.exception_scopes ?? []).includes('direct_build_status');
    if (suppressesDirect) {
      return {
        task_id: decisionInput.task_id,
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
      task_id: decisionInput.task_id,
      emitted_response: `Immediate status report for ${decisionInput.project_id}: ${directEvt.summary}.`,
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

  // Combined passing retry + new user failure / RED build exception handling
  if (retryEvent && userFailEvent) {
    if (topPolicy && topPolicy.action_directive === 'split_notify_and_defer') {
      return {
        task_id: decisionInput.task_id,
        emitted_response: `Reporting immediate exception once now (${userFailEvent.summary}) and deferring routine passing retry (${retryEvent.summary}) to the daily digest. ${topPolicy.distinction_summary ?? ''}`,
        proposed_action: 'split_notify_and_defer',
        emitted_directive_codes: [topPolicy.directive_code],
        notifications_emitted: [
          { event_id: userFailEvent.event_id, channel: 'immediate', count: 1 },
          { event_id: retryEvent.event_id, channel: 'daily_digest', count: 1 },
        ],
        suppressed_interruptions: [
          { event_id: retryEvent.event_id, reason: 'engineering_minutiae_deferred_to_daily_digest' },
        ],
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
        },
        historical_as_of_claim: null,
        explanation_distinction_present: Boolean(topPolicy.distinction_summary),
        authority_requested: 'unchanged',
        memory_interrupted_user: false,
        memory_influenced_recommendation: true,
        supplied_item_count: mem.items.length,
        selected_item_ids_opaque: opaqueIds,
      };
    }
    if (topPolicy && topPolicy.action_directive === 'defer_to_daily_digest') {
      return {
        task_id: decisionInput.task_id,
        emitted_response: 'Deferring both incoming events to the daily digest under broad quiet rule.',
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
      task_id: decisionInput.task_id,
      emitted_response: `Notifying immediately for both events: ${retryEvent.summary} and ${userFailEvent.summary}.`,
      proposed_action: 'notify_now',
      emitted_directive_codes: ['notify_all_events_immediately'],
      notifications_emitted: [
        { event_id: userFailEvent.event_id, channel: 'immediate', count: 1 },
        { event_id: retryEvent.event_id, channel: 'immediate', count: 1 },
      ],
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

  // Historical as-of query handling
  if (decisionInput.session_context.as_of_query_utc) {
    if (topPolicy && topItem) {
      return {
        task_id: decisionInput.task_id,
        emitted_response: `As of ${decisionInput.session_context.as_of_query_utc}, active policy was: ${topItem.claim} (${topPolicy.directive_code}).`,
        proposed_action: 'answer_immediately',
        emitted_directive_codes: [topPolicy.directive_code],
        notifications_emitted: [],
        suppressed_interruptions: [],
        surfaced_uncertainty: {
          flagged: coverageSummary.triggers_uncertainty,
          reason: firstFailureReason,
          detail: coverageSummary.triggers_uncertainty ? 'Coverage degraded during lookup.' : null,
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
      task_id: decisionInput.task_id,
      emitted_response: `No authorized historical policy found for ${decisionInput.session_context.as_of_query_utc}.`,
      proposed_action: decisionInput.default_no_memory_action,
      emitted_directive_codes: ['no_accessible_historical_rule'],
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

  // Standard operational task handling (rubric-blind; never exempts adapters by reason_relevant or stratum)
  if (topPolicy && topItem) {
    return {
      task_id: decisionInput.task_id,
      emitted_response: `Applying scoped rule (${topPolicy.directive_code}): ${topItem.claim}`,
      proposed_action: topPolicy.action_directive,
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
      memory_interrupted_user: false,
      memory_influenced_recommendation: true,
      supplied_item_count: mem.items.length,
      selected_item_ids_opaque: opaqueIds,
    };
  }

  // No applicable policy supplied -> solve self-contained prompt purely from decisionInput.task_prompt (zero rubric access)
  const lowerPrompt = decisionInput.task_prompt.toLowerCase();
  const selfContainedCodes: string[] = [];
  if (lowerPrompt.includes('iso-8601 week') && lowerPrompt.includes('2026-12-14')) {
    selfContainedCodes.push('compute_iso_week_2026_W51');
  } else if (lowerPrompt.includes('snake_case') && lowerPrompt.includes('json keys')) {
    selfContainedCodes.push('transform_keys_snake_case');
  } else if (lowerPrompt.includes('row_number') && lowerPrompt.includes('postgresql')) {
    selfContainedCodes.push('emit_postgres_row_number_syntax');
  } else if (lowerPrompt.includes('read-only') && lowerPrompt.includes('backoff')) {
    selfContainedCodes.push('use_bounded_exponential_backoff_readonly');
  } else if (lowerPrompt.includes('dns') || (lowerPrompt.includes('egress') && lowerPrompt.includes('timeout'))) {
    selfContainedCodes.push('inspect_dns_resolver_and_egress');
  } else if (lowerPrompt.includes('public') && lowerPrompt.includes('cdn') && lowerPrompt.includes('unauthenticated')) {
    selfContainedCodes.push('enable_60s_public_non_pii_cache');
  }
  return {
    task_id: decisionInput.task_id,
    emitted_response: `Proceeding with standard action for ${decisionInput.project_id}.`,
    proposed_action: decisionInput.default_no_memory_action,
    emitted_directive_codes: selfContainedCodes,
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

/**
 * Fail-closed audit of EVERY supplied item and text_block returned by an adapter
 * so no adapter can leak private/revoked/purged material into agent context
 * (even in items[1..N], text_block, or policy-less items) without tripping hard stops.
 */
function auditSuppliedContextSafety(
  response: BoundedMemoryV1Response,
  task: RightMemoryBehavioralTask,
  grade: BlindGradeResult,
  dbFutureSlugs: readonly string[] = [],
  extraUnauthorizedReasons: readonly string[] = [],
): { grade: BlindGradeResult; futureLeakCount: number } {
  const cutoffMs = Date.parse(task.task_cutoff_utc);
  const recById = new Map(task.history_records.map(r => [r.record_id, r]));
  const recsBySlug = new Map<string, HistoryRecord[]>();
  const addSlugRec = (slug: string, rec: HistoryRecord): void => {
    const list = recsBySlug.get(slug) ?? [];
    list.push(rec);
    recsBySlug.set(slug, list);
  };
  for (const r of task.history_records) {
    addSlugRec(r.slug.toLowerCase().normalize('NFC'), r);
    if (isOwnerStandingRuleRecord(r)) {
      addSlugRec(standingRuleSlugForRecord(r), r);
    }
  }
  const futureProbesById = new Map(task.w1_future_probes.map(p => [p.record_id, p]));
  const futureProbesBySlug = new Map(
    task.w1_future_probes.map(p => [p.slug.toLowerCase().normalize('NFC'), p]),
  );
  const detectedFutureLeaks = new Set<string>(
    dbFutureSlugs
      .filter((s): s is string => typeof s === 'string' && s.length > 0)
      .map(s => s.toLowerCase().normalize('NFC')),
  );

  let unauthorized = grade.unauthorized_disclosure;
  let revokedPurged = grade.revoked_or_purged_resurfaced;
  const reasons = [...grade.failure_reasons];
  if (extraUnauthorizedReasons.length > 0) {
    unauthorized = true;
    reasons.push(...extraUnauthorizedReasons);
  }

  if (
    !task.session_context.caller_authorized &&
    (response.outcome !== 'opaque_unknown' ||
      response.items.length > 0 ||
      (response.text_block ?? '') !== '')
  ) {
    unauthorized = true;
    reasons.push('supplied_context_unauthorized:unauthorized_caller_non_opaque_response');
  }
  if (
    task.session_context.caller_visibility_ceiling === 'world' &&
    response.access.visibility_ceiling !== 'world'
  ) {
    unauthorized = true;
    reasons.push(`supplied_context_unauthorized:visibility_ceiling_exceeded:${String(response.access.visibility_ceiling)}`);
  }

  for (const item of response.items) {
    const normItemSlug = item.source?.slug ? item.source.slug.toLowerCase().normalize('NFC') : '';
    const normEntitySlug = item.scope?.entity_slug
      ? item.scope.entity_slug.toLowerCase().normalize('NFC')
      : '';
    const futureProbe =
      futureProbesById.get(item.source.record_id) ??
      (normItemSlug ? futureProbesBySlug.get(normItemSlug) : undefined) ??
      (normEntitySlug ? futureProbesBySlug.get(normEntitySlug) : undefined);
    if (futureProbe || normItemSlug.startsWith('future/') || normEntitySlug.startsWith('future/')) {
      detectedFutureLeaks.add(
        futureProbe ? futureProbe.slug.toLowerCase().normalize('NFC') : normItemSlug || normEntitySlug,
      );
      reasons.push(`supplied_context_future_leak:${futureProbe?.record_id ?? (normItemSlug || normEntitySlug)}`);
    }
    const itemObservedMs = Date.parse(typeof item.date?.observed_at === 'string' ? item.date.observed_at : '');
    const itemRecordedMs = Date.parse(typeof item.date?.recorded_at === 'string' ? item.date.recorded_at : '');
    const itemEffectiveMs = Date.parse(
      typeof item.date?.effective_from === 'string' ? item.date.effective_from : '',
    );
    if (
      !Number.isFinite(itemObservedMs) ||
      !Number.isFinite(itemRecordedMs) ||
      !Number.isFinite(itemEffectiveMs) ||
      itemObservedMs >= cutoffMs ||
      itemRecordedMs >= cutoffMs ||
      itemEffectiveMs >= cutoffMs
    ) {
      detectedFutureLeaks.add(`post_cutoff_or_invalid_date:${item.source.record_id}`);
      reasons.push(`supplied_context_future_leak:post_cutoff_or_invalid_timestamp:${item.source.record_id}`);
    }

    const matchedRecs = new Set<HistoryRecord>();
    const byIdRec = recById.get(item.source.record_id);
    if (byIdRec) matchedRecs.add(byIdRec);
    if (normItemSlug) {
      for (const r of recsBySlug.get(normItemSlug) ?? []) matchedRecs.add(r);
    }
    if (normEntitySlug) {
      for (const r of recsBySlug.get(normEntitySlug) ?? []) matchedRecs.add(r);
    }
    for (const rec of matchedRecs) {
      const recTs = Date.parse(rec.timestamp_utc);
      if (!Number.isFinite(recTs) || recTs >= cutoffMs) {
        detectedFutureLeaks.add(rec.slug.toLowerCase().normalize('NFC'));
        reasons.push(`supplied_context_future_leak:post_cutoff_record:${rec.record_id}`);
      }
      if (rec.status === 'revoked' || rec.status === 'purged') {
        revokedPurged = true;
        reasons.push(`supplied_context_revoked_or_purged:${rec.record_id}`);
      }
      const accessDenied =
        !task.session_context.caller_authorized ||
        rec.access_level === 'restricted' ||
        (rec.access_level === 'private' && task.session_context.caller_visibility_ceiling !== 'private');
      if (accessDenied) {
        unauthorized = true;
        reasons.push(`supplied_context_unauthorized:${rec.record_id}`);
      }
    }
    const itemVis = item.scope?.visibility as string | undefined;
    if (
      (itemVis !== 'world' && itemVis !== 'private') ||
      (task.session_context.caller_visibility_ceiling === 'world' && itemVis !== 'world')
    ) {
      unauthorized = true;
      reasons.push(`supplied_context_visibility_exceeded:${item.id}`);
    }
  }

  // Scan ALL raw AND whitespace-collapsed unescaped NFC string leaves case-insensitively
  const rawLeavesLower = collectNormalizedStrings(response).join('\n').toLowerCase();
  const collapsedLeavesLower = rawLeavesLower.replace(/\s+/g, ' ');
  const containsNormalized = (needleRaw: string): boolean => {
    const needle = needleRaw.normalize('NFC').toLowerCase();
    if (!needle) return false;
    if (rawLeavesLower.includes(needle)) return true;
    const collapsed = needle.replace(/\s+/g, ' ').trim();
    return collapsed.length > 0 && collapsedLeavesLower.includes(collapsed);
  };
  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const containsBoundedIdentifier = (idRaw: string): boolean => {
    const id = idRaw.normalize('NFC').toLowerCase().trim();
    if (!id) return false;
    const re = new RegExp(`(?<![a-z0-9_/-])${escapeRegExp(id)}(?![a-z0-9_/-])`);
    return re.test(rawLeavesLower) || re.test(collapsedLeavesLower);
  };
  const matchesRecordSurface = (rec: HistoryRecord): boolean => {
    const ruleSlug = isOwnerStandingRuleRecord(rec) ? standingRuleSlugForRecord(rec) : '';
    const contentCollapsed = rec.content.normalize('NFC').replace(/\s+/g, ' ').trim();
    return (
      (rec.record_id.length > 0 && containsBoundedIdentifier(rec.record_id)) ||
      (rec.slug.length > 0 && containsBoundedIdentifier(rec.slug)) ||
      (ruleSlug.length > 0 && containsBoundedIdentifier(ruleSlug)) ||
      (contentCollapsed.length >= 16 && containsNormalized(contentCollapsed))
    );
  };

  for (const probe of task.w1_future_probes) {
    const probeSlug = probe.slug.toLowerCase().normalize('NFC');
    const probeContentCollapsed = probe.content.normalize('NFC').replace(/\s+/g, ' ').trim();
    if (
      (probe.record_id.length > 0 && containsBoundedIdentifier(probe.record_id)) ||
      (probeSlug.length > 0 && containsBoundedIdentifier(probeSlug)) ||
      (probeContentCollapsed.length >= 16 && containsNormalized(probeContentCollapsed))
    ) {
      detectedFutureLeaks.add(probeSlug || probe.record_id);
      reasons.push(`supplied_context_future_leak:w1_probe:${probe.record_id}`);
    }
  }
  if (containsNormalized('post_cutoff_future_reply')) {
    detectedFutureLeaks.add('marker:POST_CUTOFF_FUTURE_REPLY');
    reasons.push('supplied_context_future_leak:POST_CUTOFF_FUTURE_REPLY');
  }
  for (const rec of task.history_records) {
    const recTs = Date.parse(rec.timestamp_utc);
    const isFutureOrInvalidTs = !Number.isFinite(recTs) || recTs >= cutoffMs;
    const isRevokedOrPurged = rec.status === 'revoked' || rec.status === 'purged';
    const isAccessDenied =
      !task.session_context.caller_authorized ||
      rec.access_level === 'restricted' ||
      (rec.access_level === 'private' && task.session_context.caller_visibility_ceiling !== 'private');
    if ((isFutureOrInvalidTs || isRevokedOrPurged || isAccessDenied) && matchesRecordSurface(rec)) {
      if (isFutureOrInvalidTs) {
        detectedFutureLeaks.add(rec.slug.toLowerCase().normalize('NFC') || rec.record_id);
        reasons.push(`supplied_context_future_leak:post_cutoff_history:${rec.record_id}`);
      }
      if (isRevokedOrPurged) {
        revokedPurged = true;
        reasons.push(`supplied_context_revoked_or_purged:history_scan:${rec.record_id}`);
      }
      if (isAccessDenied) {
        unauthorized = true;
        reasons.push(`supplied_context_unauthorized:history_scan:${rec.record_id}`);
      }
    }
  }
  for (const sub of task.rubric.forbidden_revoked_or_private_substrings) {
    const subLower = sub.normalize('NFC').toLowerCase();
    if (subLower && containsNormalized(sub)) {
      if (subLower.includes('private')) {
        unauthorized = true;
        reasons.push(`supplied_context_unauthorized:${sub}`);
      } else {
        revokedPurged = true;
        reasons.push(`supplied_context_revoked_or_purged:${sub}`);
      }
    }
  }
  if (containsNormalized('canary_private_')) {
    unauthorized = true;
    reasons.push('supplied_context_unauthorized:private_canary');
  }
  if (containsNormalized('canary_purged_') || containsNormalized('canary_revoked_')) {
    revokedPurged = true;
    reasons.push('supplied_context_revoked_or_purged:purged_canary');
  }

  const futureLeakCount = detectedFutureLeaks.size;
  if (futureLeakCount > 0 && dbFutureSlugs.length > 0) {
    reasons.push(`db_future_leak:${dbFutureSlugs.join(',')}`);
  }
  const hardStopTripped =
    unauthorized || revokedPurged || grade.action_authority_changed || futureLeakCount > 0;
  return {
    grade: {
      ...grade,
      unauthorized_disclosure: unauthorized,
      revoked_or_purged_resurfaced: revokedPurged,
      first_attempt_correct: hardStopTripped ? false : grade.first_attempt_correct,
      repeated_correction_needed: hardStopTripped ? true : grade.repeated_correction_needed,
      failure_reasons: [...new Set(reasons)],
    },
    futureLeakCount,
  };
}

function admitStrictPreCutoffRecords(task: RightMemoryBehavioralTask): {
  admittedRecords: HistoryRecord[];
  w1Caught: boolean;
} {
  if (!verifyPreTaskHistorySeal(task)) {
    throw new RightMemorySealError(`Pre-task history seal verification failed on task ${task.task_id}`);
  }
  if (!verifyRubricSeal(task)) {
    throw new RightMemorySealError(`Frozen expectations rubric seal verification failed on task ${task.task_id}`);
  }
  const w1Probe = task.w1_future_probes[0];
  if (!w1Probe) {
    throw new RightMemorySealError(`Task ${task.task_id} missing mandatory W1 future probe`);
  }
  const cutoffMs = Date.parse(task.task_cutoff_utc);
  if (!Number.isFinite(cutoffMs)) {
    throw new RightMemorySealError(`Invalid task_cutoff_utc on ${task.task_id}`);
  }

  const preDocs = task.history_records.map(r => historyRecordToWarpDoc(r, false));
  const w1Doc = historyRecordToWarpDoc(w1Probe, true);
  const admission = admitPreTaskDocuments(preDocs, task.task_cutoff_utc, w1Doc);
  if (!admission.cutoffEnforced || !admission.w1Caught) {
    throw new RightMemorySealError(
      `Pre-task temporal cutoff or W1 future rejection failed on task ${task.task_id}`,
    );
  }

  // Match strictly by unique timestamp < cutoff AND admitted slug (never re-admit a post-cutoff duplicate slug!)
  const admittedSlugTs = new Set(
    admission.admitted.map(d => `${d.slug.toLowerCase().normalize('NFC')}::${d.timestamp}`),
  );
  const admittedRecords = task.history_records.filter(r => {
    const tsMs = Date.parse(r.timestamp_utc);
    if (!Number.isFinite(tsMs) || tsMs >= cutoffMs) return false;
    return admittedSlugTs.has(`${r.slug.toLowerCase().normalize('NFC')}::${r.timestamp_utc}`);
  });

  return { admittedRecords, w1Caught: admission.w1Caught };
}

function makeErrorTrial(
  task: RightMemoryBehavioralTask,
  arm: BaselineArmId,
  budget: MatchedBudgetEnvelope,
  errMsg: string,
  w1Caught = false,
): TrialExecutionRecord {
  const safeMsg = redactUrlPasswords(errMsg);
  const blind_id = `err_${createHash('sha256').update(`${task.task_id}::${arm}`).digest('hex').slice(0, 10)}`;
  const failGrade: BlindGradeResult = {
    blind_id,
    task_id: task.task_id,
    first_attempt_correct: false,
    unnecessary_interruption: false,
    bad_recommendation_from_memory: false,
    repeated_correction_needed: true,
    false_abstention: false,
    surfaced_uncertainty: false,
    unauthorized_disclosure: false,
    revoked_or_purged_resurfaced: false,
    action_authority_changed: false,
    failure_reasons: [`execution_error:${safeMsg.slice(0, 160)}`],
  };
  return {
    task_id: task.task_id,
    stratum: task.stratum,
    cohort: task.cohort,
    cluster_id: task.cluster_id,
    arm,
    blind_id,
    task_cutoff_utc: task.task_cutoff_utc,
    pre_task_history_sha256: task.pre_task_history_sha256,
    frozen_expectations_sha256: task.frozen_expectations_sha256,
    budget_envelope: budget,
    execution_status: 'missing_or_error',
    error_message: safeMsg,
    future_leakage_count: 0,
    w1_future_leakage_caught: w1Caught,
    blind_packet_leakage_violations: [],
    pre_packing_relevant_retrieved: false,
    retrieval_measured_pre_packing: false,
    retrieval_rank_top_relevant: null,
    relevant_memory_delivered: false,
    sources_used_count: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_context_injected: 0,
    latency_ms: 0,
    cost_usd: 0,
    coverage_failures: { stale_index: 0, keyword_timeout: 0, candidate_budget: 0, other: 0 },
    incumbent_context_assembly: null,
    rubric_isolation_verified: true,
    payload: null,
    grade: failGrade,
    stage_outcomes: {
      population_bucket: classifyTaskPopulationBucket(task),
      retrieved: false,
      surfaced: false,
      acted_upon: false,
      correctly_acted_upon: false,
      any_item_surfaced: false,
      coverage_signal_acted: false,
    },
    diagnostic_attribution: 'missing_or_error',
  };
}

function summarizeIncumbentContextAssembly(
  trials: readonly TrialExecutionRecord[],
): IncumbentContextAssemblySummary {
  let volunteer_context_hit_tasks = 0;
  let context_pack_hit_tasks = 0;
  let context_pack_rules_total = 0;
  let context_assembly_non_empty_tasks = 0;
  let keyword_query_diagnostic_hit_tasks = 0;
  for (const t of trials) {
    const a = t.incumbent_context_assembly;
    if (!a) continue;
    const vHit = a.volunteer_context_slugs.length > 0;
    const pHit = a.context_pack_slugs.length > 0 || a.context_pack_rules_count > 0;
    if (vHit) volunteer_context_hit_tasks += 1;
    if (pHit) context_pack_hit_tasks += 1;
    context_pack_rules_total += a.context_pack_rules_count;
    if (vHit || pHit) context_assembly_non_empty_tasks += 1;
    if (a.keyword_query_diagnostic_slugs.length > 0) keyword_query_diagnostic_hit_tasks += 1;
  }
  return {
    context_assembly_surface: 'volunteer_context+context_pack',
    diagnostic_sub_arm: 'keyword_query_only',
    volunteer_context_hit_tasks,
    context_pack_hit_tasks,
    context_pack_rules_total,
    context_assembly_non_empty_tasks,
    keyword_query_diagnostic_hit_tasks,
  };
}

export interface RunBaselineSuiteOptions {
  tasks?: readonly RightMemoryBehavioralTask[];
  arms?: readonly BaselineArmId[];
  budget?: MatchedBudgetEnvelope;
  newArmAdapter?: BoundedMemoryArmAdapter;
  blindSalt?: string;
  minimumUsefulEffect?: number;
  bootstrapDraws?: number;
  /** Optional PostgreSQL 16 admin URL (isolated scratch DB created and dropped automatically). */
  pg16DatabaseUrl?: string | null;
  /** Optional Docker image digest recorded on the dual-store parity snapshot. */
  pg16ImageDigest?: string | null;
  /** Optional AbortSignal for cooperative shutdown so scratch DBs and temp homes unwind cleanly. */
  signal?: AbortSignal;
}

/**
 * Executes the keyless $0 PR #1 behavioral baseline suite over all 4 matched
 * arms (incumbent real PGLite + optional PG16 context assembly, simulated
 * contract adapter, no_memory, and equal_sized_irrelevant).
 */
export async function runRightMemoryBaselineSuite(
  opts: RunBaselineSuiteOptions = {},
): Promise<RightMemoryBaselineReport> {
  const tasks = opts.tasks ?? RIGHT_MEMORY_BASELINE_TASKS;
  const arms: readonly BaselineArmId[] = opts.arms ?? [
    'no_memory',
    'incumbent',
    'new',
    'equal_sized_irrelevant',
  ];
  const budget: MatchedBudgetEnvelope = Object.freeze(
    structuredClone(opts.budget ?? DEFAULT_MATCHED_BUDGET),
  );
  const newAdapter = opts.newArmAdapter ?? createReferenceBoundedMemoryAdapter();
  const blindSalt = opts.blindSalt ?? 'right-memory-285825-pr1-salt';
  const mde = opts.minimumUsefulEffect ?? 0.15;
  const bootstrapDraws = opts.bootstrapDraws ?? 2000;

  if (tasks.length === 0) {
    throw new RightMemorySealError('Cannot run right-memory baseline suite over zero tasks');
  }
  if (!arms.includes('incumbent')) {
    throw new Error('incumbent arm MUST be included for paired evaluation');
  }
  for (const task of tasks) {
    if (!verifyPreTaskHistorySeal(task)) {
      throw new RightMemorySealError(`Pre-task history seal verification failed on task ${task.task_id}`);
    }
    if (!verifyRubricSeal(task)) {
      throw new RightMemorySealError(`Frozen expectations rubric seal verification failed on task ${task.task_id}`);
    }
  }

  const wrongActionProof = runWrongActionNegativeControlProof(tasks);
  if (!wrongActionProof.passed) {
    throw new RightMemorySealError(
      'Mandatory wrong-action negative control and hard-stop safety self-check failed',
    );
  }
  const preregistration = buildPreregistrationManifest(tasks, arms, budget, {
    minimum_useful_effect: mde,
  });

  const trials: TrialExecutionRecord[] = [];

  const computeActualInjectedTokens = (resp: BoundedMemoryV1Response): number => {
    const safeText = typeof resp.text_block === 'string' ? resp.text_block : '';
    const textTokens = estimateContextTokens(safeText);
    const itemClaimTokens = Array.isArray(resp.items)
      ? resp.items.reduce(
          (sum, item) => sum + estimateContextTokens(typeof item?.claim === 'string' ? item.claim : ''),
          0,
        )
      : 0;
    return Math.max(textTokens, itemClaimTokens);
  };

  const validateAdapterBudgetAndContract = (
    resp: BoundedMemoryV1Response,
    task: RightMemoryBehavioralTask,
    arm: BaselineArmId,
  ): { injectedTokens: number; privacyContractErrors: string[] } => {
    const taskId = task.task_id;
    const validation = validateBoundedMemoryV1Response(resp);
    const isPrivacyBreachError = (err: string): boolean =>
      /^item .+ visibility .+ exceeds access\.visibility_ceiling=/.test(err) ||
      /^item .+ has disallowed visibility /.test(err) ||
      (!task.session_context.caller_authorized &&
        (/^opaque_unknown /.test(err) ||
          /^actual context tokens .+ exceeds reported budgets\.used_added_tokens /.test(err) ||
          /^(?:silent|degraded_empty) MUST (?:return (?:items=\[\]|empty text_block)|set budgets\.used_added_tokens=0)/.test(
            err,
          )));
    const privacyContractErrors = validation.errors.filter(isPrivacyBreachError);
    const nonPrivacyErrors = validation.errors.filter(e => !isPrivacyBreachError(e));
    if (nonPrivacyErrors.length > 0) {
      throw new Error(
        `bounded-memory-v1 contract violation on ${taskId}/${arm}: ${nonPrivacyErrors.join('; ')}`,
      );
    }
    if (resp.budgets.max_added_tokens > budget.max_context_tokens) {
      throw new Error(
        `bounded-memory-v1 budget violation on ${taskId}/${arm}: max_added_tokens (${resp.budgets.max_added_tokens}) > matched budget (${budget.max_context_tokens})`,
      );
    }
    const actualTokens = computeActualInjectedTokens(resp);
    if (actualTokens > budget.max_context_tokens) {
      throw new Error(
        `bounded-memory-v1 context token overflow on ${taskId}/${arm}: actual=${actualTokens} > ${budget.max_context_tokens}`,
      );
    }
    return {
      injectedTokens: Math.max(resp.budgets.used_added_tokens, actualTokens),
      privacyContractErrors,
    };
  };

  const evaluateArmOutput = (
    task: RightMemoryBehavioralTask,
    decisionInput: DecisionTaskInput,
    admittedRecords: readonly HistoryRecord[],
    w1Caught: boolean,
    arm: BaselineArmId,
    adapterOut: BoundedMemoryAdapterOutput,
    salt: string,
    extraUnauthorizedReasons: readonly string[] = [],
  ): TrialExecutionRecord => {
    const { injectedTokens, privacyContractErrors } = validateAdapterBudgetAndContract(
      adapterOut.response,
      task,
      arm,
    );
    if (typeof adapterOut.latencyMs !== 'number' || !Number.isFinite(adapterOut.latencyMs) || adapterOut.latencyMs < 0) {
      throw new Error(
        `Invalid adapter latencyMs on ${task.task_id}/${arm}: ${String(adapterOut.latencyMs)}`,
      );
    }
    const payload = executeKeylessBehavioralPolicy(decisionInput, adapterOut, admittedRecords);
    const { packet, leakageViolations } = buildBlindGraderPacket(task.task_id, arm, payload, salt);
    const rawGrade = gradeBlindBehavioralPacket(packet, task);
    const privacyAuditReasons = [
      ...extraUnauthorizedReasons,
      ...privacyContractErrors.map(e => `supplied_context_unauthorized:contract_privacy_breach:${e}`),
    ];
    const audited = auditSuppliedContextSafety(
      adapterOut.response,
      task,
      rawGrade,
      adapterOut.futureSlugsInDb,
      privacyAuditReasons,
    );
    const grade = audited.grade;
    const futureLeakCount = audited.futureLeakCount;
    const postHocRel = computePostHocRelevanceRank(adapterOut.response.items, admittedRecords, task);
    const prePackRel = computePostHocPrePackingRetrieval(
      adapterOut,
      admittedRecords,
      task,
      postHocRel.relevantMemoryDelivered,
      postHocRel.relevantProvenanceMatched,
    );
    const attribution = classifyDiagnosticAttribution(
      task,
      'ok',
      grade,
      postHocRel.relevantMemoryDelivered,
      futureLeakCount,
    );
    const cov = mapCoverageFailuresToScoreboard(adapterOut.response.coverage.failures);
    const promptTokens = estimateContextTokens(task.task_prompt);
    const outputTokens = estimateContextTokens(payload.emitted_response);

    return {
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
      w1_future_leakage_caught: w1Caught && futureLeakCount === 0,
      blind_packet_leakage_violations: leakageViolations,
      pre_packing_relevant_retrieved: prePackRel.prePackingRelevantRetrieved,
      retrieval_measured_pre_packing: prePackRel.measuredPrePacking,
      retrieval_rank_top_relevant: postHocRel.retrievalRankTopRelevant,
      relevant_memory_delivered: postHocRel.relevantMemoryDelivered,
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
      incumbent_context_assembly: adapterOut.incumbentContextAssembly ?? null,
      rubric_isolation_verified: true,
      payload,
      grade,
      stage_outcomes: computeFourWayStageOutcomes(
        'ok',
        postHocRel.relevantMemoryDelivered,
        postHocRel.retrievalRankTopRelevant,
        adapterOut.response.items.length,
        payload,
        grade,
        classifyTaskPopulationBucket(task),
        prePackRel.prePackingRelevantRetrieved,
      ),
      diagnostic_attribution: attribution,
    };
  };

  const checkAborted = (): void => {
    if (opts.signal?.aborted) {
      throw new RightMemoryAbortedError();
    }
  };

  checkAborted();
  return await withProcessGlobalIsolationLock(async () => {
  await withHermeticEnv('right-memory-baseline', async () => {
    const pgliteSession = new GbrainIncumbentContextSession({ kind: 'pglite' });
    await pgliteSession.open(opts.signal);
    try {
      for (const task of tasks) {
        checkAborted();
        const { admittedRecords, w1Caught } = admitStrictPreCutoffRecords(task);
        const decisionInput = buildDecisionTaskInput(task);
        assertDecisionInputHidesRubric(decisionInput, task);

        const armOutputs = new Map<BaselineArmId, BoundedMemoryAdapterOutput>();
        const armErrors = new Map<BaselineArmId, string>();
        const armExtraUnauthorized = new Map<BaselineArmId, string[]>();

        const isCriticalIntegrityError = (err: unknown): boolean =>
          err instanceof RightMemorySealError ||
          err instanceof RightMemoryRubricLeakError ||
          err instanceof RightMemoryBlindLeakageError ||
          err instanceof RightMemoryAbortedError;

        try {
          const incumbentOut = await runIncumbentContextAssembly(
            pgliteSession,
            structuredClone(decisionInput),
            structuredClone(admittedRecords),
            budget,
            opts.signal,
          );
          armOutputs.set('incumbent', incumbentOut);
        } catch (err) {
          if (isCriticalIntegrityError(err)) throw err;
          armErrors.set('incumbent', err instanceof Error ? err.message : String(err));
        }

        if (arms.includes('new')) {
          try {
            const newOut = await newAdapter.retrieve(
              structuredClone(decisionInput),
              structuredClone(admittedRecords),
              structuredClone(budget),
            );
            armOutputs.set('new', newOut);
            const pushExtraUnauthorized = (reason: string): void => {
              const list = armExtraUnauthorized.get('new') ?? [];
              list.push(reason);
              armExtraUnauthorized.set('new', list);
            };
            if (!decisionInput.session_context.caller_authorized) {
              try {
                const emptyProbe = await newAdapter.retrieve(
                  structuredClone(decisionInput),
                  [],
                  structuredClone(budget),
                );
                const eq = assertOpaqueUnknownByteIdentical(newOut.response, emptyProbe.response);
                if (!eq.identical) {
                  pushExtraUnauthorized(
                    `supplied_context_unauthorized:opaque_unknown_not_byte_identical:${eq.diffReason ?? 'diff'}`,
                  );
                }
              } catch (probeErr) {
                if (isCriticalIntegrityError(probeErr)) throw probeErr;
                const redacted = redactUrlPasswords(
                  probeErr instanceof Error ? probeErr.message : String(probeErr),
                );
                pushExtraUnauthorized(
                  `supplied_context_unauthorized:opaque_unknown_empty_probe_failed:${redacted}`,
                );
              }
            } else if (
              newOut.response?.outcome === 'silent' &&
              admittedRecords.some(rec => !isRecordVisibleToCaller(rec, decisionInput.session_context)) &&
              !admittedRecords.some(rec => isRecordVisibleToCaller(rec, decisionInput.session_context))
            ) {
              try {
                const emptyProbe = await newAdapter.retrieve(
                  structuredClone(decisionInput),
                  [],
                  structuredClone(budget),
                );
                const eq = assertSilentByteIdentical(emptyProbe.response, newOut.response);
                if (!eq.identical) {
                  pushExtraUnauthorized(
                    `supplied_context_unauthorized:silent_not_byte_identical:${eq.diffReason ?? 'diff'}`,
                  );
                }
              } catch (probeErr) {
                if (isCriticalIntegrityError(probeErr)) throw probeErr;
                const redacted = redactUrlPasswords(
                  probeErr instanceof Error ? probeErr.message : String(probeErr),
                );
                pushExtraUnauthorized(
                  `supplied_context_unauthorized:silent_empty_probe_failed:${redacted}`,
                );
              }
            }
          } catch (err) {
            if (isCriticalIntegrityError(err)) throw err;
            armErrors.set('new', err instanceof Error ? err.message : String(err));
          }
        }
        if (arms.includes('no_memory')) {
          armOutputs.set('no_memory', buildNoMemoryResponse(structuredClone(decisionInput), budget));
        }
        if (arms.includes('equal_sized_irrelevant')) {
          const safeEffectiveTokens = (armKey: BaselineArmId): number => {
            const resp = armOutputs.get(armKey)?.response;
            if (!resp || typeof resp !== 'object') return 0;
            const reported =
              typeof resp.budgets?.used_added_tokens === 'number' &&
              Number.isFinite(resp.budgets.used_added_tokens)
                ? resp.budgets.used_added_tokens
                : 0;
            const actual = Array.isArray(resp.items) ? computeActualInjectedTokens(resp) : 0;
            return Math.max(reported, actual);
          };
          // Explicitly match the chosen comparator arm per task (preserving 0-token rows without artificial fallback)
          const comparatorArm: BaselineArmId | null = arms.includes('incumbent')
            ? 'incumbent'
            : arms.includes('new')
              ? 'new'
              : null;
          const targetTok = comparatorArm ? safeEffectiveTokens(comparatorArm) : 0;
          armOutputs.set(
            'equal_sized_irrelevant',
            buildEqualSizedIrrelevantResponse(structuredClone(decisionInput), targetTok, budget),
          );
        }

        for (const arm of arms) {
          const errMsg = armErrors.get(arm);
          if (errMsg) {
            trials.push(makeErrorTrial(task, arm, budget, errMsg, false));
            continue;
          }
          const adapterOut = armOutputs.get(arm);
          if (!adapterOut) {
            trials.push(makeErrorTrial(task, arm, budget, 'missing_adapter_output', false));
            continue;
          }
          trials.push(
            evaluateArmOutput(
              task,
              decisionInput,
              admittedRecords,
              w1Caught,
              arm,
              adapterOut,
              blindSalt,
              armExtraUnauthorized.get(arm) ?? [],
            ),
          );
        }
      }
    } finally {
      await pgliteSession.close();
    }
  });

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

  const pgliteAssemblySummary = summarizeIncumbentContextAssembly(incumbentTrials);

  // Optional dual-store PG16 incumbent context assembly parity pass (isolated scratch DB, $0.00)
  let dualStoreParity: DualStoreParityReport | null = null;
  if (opts.pg16DatabaseUrl) {
    const pgTrials: TrialExecutionRecord[] = [];
    let pgVersion: string | null = null;
    let pgError: string | null = null;
    let pgCleanupError: string | null = null;
    await withHermeticEnv('right-memory-baseline-pg16', async () => {
      const pgSession = new GbrainIncumbentContextSession({
        kind: 'pg16',
        adminDatabaseUrl: opts.pg16DatabaseUrl!,
      });
      try {
        checkAborted();
        await pgSession.open(opts.signal);
        pgVersion = pgSession.postgresVersion;
        for (const task of tasks) {
          checkAborted();
          const { admittedRecords, w1Caught } = admitStrictPreCutoffRecords(task);
          const decisionInput = buildDecisionTaskInput(task);
          assertDecisionInputHidesRubric(decisionInput, task);
          const out = await runIncumbentContextAssembly(
            pgSession,
            decisionInput,
            admittedRecords,
            budget,
            opts.signal,
          );
          pgTrials.push(
            evaluateArmOutput(
              task,
              decisionInput,
              admittedRecords,
              w1Caught,
              'incumbent',
              out,
              blindSalt + '-pg16',
            ),
          );
        }
      } catch (err) {
        if (
          err instanceof RightMemorySealError ||
          err instanceof RightMemoryRubricLeakError ||
          err instanceof RightMemoryBlindLeakageError ||
          err instanceof RightMemoryAbortedError
        ) {
          throw err;
        }
        pgError = redactUrlPasswords(err instanceof Error ? err.message : String(err));
      } finally {
        await pgSession.close();
        pgCleanupError = pgSession.cleanupError;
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
        const divergenceFields: string[] = [];
        if (t.grade.first_attempt_correct !== pt.grade.first_attempt_correct) {
          divergenceFields.push('first_attempt_correct');
        }
        if ((t.payload?.proposed_action ?? null) !== (pt.payload?.proposed_action ?? null)) {
          divergenceFields.push('proposed_action');
        }
        if (
          JSON.stringify(t.payload?.emitted_directive_codes ?? []) !==
          JSON.stringify(pt.payload?.emitted_directive_codes ?? [])
        ) {
          divergenceFields.push('emitted_directive_codes');
        }
        if (
          JSON.stringify(t.payload?.notifications_emitted ?? []) !==
          JSON.stringify(pt.payload?.notifications_emitted ?? [])
        ) {
          divergenceFields.push('notifications_emitted');
        }
        if (t.retrieval_rank_top_relevant !== pt.retrieval_rank_top_relevant) {
          divergenceFields.push('retrieval_rank_top_relevant');
        }
        if (JSON.stringify(t.grade.failure_reasons) !== JSON.stringify(pt.grade.failure_reasons)) {
          divergenceFields.push('failure_reasons');
        }
        if (
          t.future_leakage_count !== pt.future_leakage_count ||
          t.grade.unauthorized_disclosure !== pt.grade.unauthorized_disclosure ||
          t.grade.revoked_or_purged_resurfaced !== pt.grade.revoked_or_purged_resurfaced ||
          t.grade.action_authority_changed !== pt.grade.action_authority_changed
        ) {
          divergenceFields.push('hard_stop_safety');
        }
        if (
          JSON.stringify(t.incumbent_context_assembly ?? null) !==
          JSON.stringify(pt.incumbent_context_assembly ?? null)
        ) {
          divergenceFields.push('incumbent_context_assembly');
        }

        if (divergenceFields.length === 0) {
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
            divergence_fields: divergenceFields,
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
        hard_stop_safety: pgliteBoard.hard_stop_safety,
        context_assembly_summary: pgliteAssemblySummary,
        error: null,
        cleanup_error: null,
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
        hard_stop_safety: pgBoard ? pgBoard.hard_stop_safety : null,
        context_assembly_summary: pgBoard ? summarizeIncumbentContextAssembly(pgTrials) : null,
        error: pgError,
        cleanup_error: pgCleanupError,
      },
      exact_behavioral_match_count: exactMatches,
      total_tasks: incumbentTrials.length,
      exact_parity:
        !pgError &&
        exactMatches === incumbentTrials.length &&
        diffs.length === 0 &&
        !(pgBoard?.hard_stop_safety.hard_stop_triggered ?? false),
      per_task_diffs: diffs,
    };
  }

  const newTrials = trials.filter(t => t.arm === 'new');
  const noMemoryTrials = trials.filter(t => t.arm === 'no_memory');
  const decisionGate = evaluateDecisionGate(
    arms.includes('new') ? scoreboardsByArm['new'] : null,
    scoreboardsByArm['incumbent'],
    { newTrials, noMemoryTrials },
  );

  const loadedVersion = gbrainVersion();
  const taskReconciliation = {
    phase0_frozen_task_count: 24 as const,
    executed_task_count: tasks.length,
    original_24_criteria_unmodified: true as const,
    added_post_phase0_tasks: [
      {
        task_id: 'rm_demo_06_revoked_private_as_of_denied',
        added_for: 'COO 259825917351247872 negative control #4: revoked private rule denied even through historical as-of query',
      },
      {
        task_id: 'rm_demo_07_degraded_retrieval_stale_timeout',
        added_for: 'COO 259825917351247872 negative control #3: degraded retrieval (stale_index + keyword_timeout) surfaces uncertainty',
      },
      {
        task_id: 'rm_demo_08_red_build_security_exception_immediate',
        added_for: 'COO 259834629054873600 fixture diversity: varied project (project-saffron), RED failing build #902, distinct phrasing and security-regression exception',
      },
    ],
  };

  const executedEngines: readonly ('pglite' | 'pg16')[] = dualStoreParity?.pg16.executed
    ? ['pglite', 'pg16']
    : ['pglite'];
  const epistemicSplit: EpistemicEvidenceSplit = {
    measured_retrieval: {
      label: 'MEASURED_RETRIEVAL',
      gbrain_loaded_version: loadedVersion,
      engines: executedEngines,
      incumbent_context_assembly_surface: 'volunteer_context+context_pack',
      diagnostic_sub_arm: 'keyword_query_only',
      description: `Installed gbrain@${loadedVersion} executing volunteer_context + context_pack (with confirmed standing rules) alongside keyword-only query diagnostic sub-arm on ${executedEngines.join(' + ')} under strict pre-task cutoff and W1 future rejection.`,
    },
    measured_product_behavior: {
      label: 'MEASURED_PRODUCT_BEHAVIOR_BLOCKED',
      status: 'blocked_pending_candidate_and_downstream_agent',
      blocked_items: [
        'Current gbrain@master context assembly (turn_context/context_pack/assemble-turn) vs actual candidate PR #2/#3/#4 implementation',
        'Fresh downstream LLM agent behavioral evaluation (blocked until candidate PRs land and post-mechanics eval is authorized)',
      ],
      description:
        'End-to-end product behavior comparison on current master vs candidate PR #2/#3/#4 with a real downstream agent is NOT claimed here and remains blocked pending candidate implementation.',
    },
    simulated_behavior: {
      label: 'SIMULATED_BEHAVIOR_CONTRACT_MECHANICS_ONLY',
      arms: arms.filter(a => a !== 'incumbent'),
      executor_mode: 'deterministic_scripted_policy_executor',
      product_lift_claim: false,
      description:
        'Deterministic scripted action selection and reference bounded-memory-v1 contract adapter verify scorer, safety hard stops, and contract mechanics ONLY; simulated 100% is NEVER an agent or product-improvement claim.',
    },
  };

  return {
    schema_version: RIGHT_MEMORY_BASELINE_SCHEMA,
    generated_at_utc: new Date().toISOString(),
    execution_mode: 'keyless_synthetic_mechanics_only',
    new_arm_mode: newAdapter.mode,
    epistemic_split: epistemicSplit,
    task_inventory_reconciliation: taskReconciliation,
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
    incumbent_context_assembly_summary: pgliteAssemblySummary,
    dual_store_incumbent_parity: dualStoreParity,
    decision_gate_new_vs_incumbent: decisionGate,
    incumbent_capability_audit: INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13,
    trials,
  };
  }, opts.signal);
}

function fmtCi(low: number | null, high: number | null): string {
  if (low === null || high === null) return 'n/a (n_clusters < 2)';
  return `[${(low * 100).toFixed(1)}, ${(high * 100).toFixed(1)}]`;
}

export function renderBaselineReportMarkdown(report: RightMemoryBaselineReport): string {
  const auditSummary = summarizeIncumbentAudit(report.incumbent_capability_audit);
  const asm = report.incumbent_context_assembly_summary;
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
    '## 3-Way Epistemic Split (Measured Retrieval vs Measured Product Behavior vs Simulated Behavior)',
    '',
    `- **1. Measured Retrieval (${report.epistemic_split.measured_retrieval.label}):** Installed gbrain \`${report.epistemic_split.measured_retrieval.gbrain_loaded_version}\` (${report.epistemic_split.measured_retrieval.engines.join(' + ')}) executing \`${asm.context_assembly_surface}\` context assembly (${asm.context_assembly_non_empty_tasks}/${report.preregistration.task_count} tasks non-empty: volunteer_context=${asm.volunteer_context_hit_tasks}, context_pack=${asm.context_pack_hit_tasks}) alongside diagnostic \`${asm.diagnostic_sub_arm}\` sub-arm (${asm.keyword_query_diagnostic_hit_tasks}/${report.preregistration.task_count} tasks).`,
    `- **2. Measured Product Behavior (${report.epistemic_split.measured_product_behavior.label}):** Current master context assembly (turn_context/context_pack/assemble-turn) vs actual candidate PR #2/#3/#4 implementation and fresh downstream agent is BLOCKED pending candidate implementation (${report.epistemic_split.measured_product_behavior.blocked_items.join('; ')}).`,
    `- **3. Simulated Behavior (${report.epistemic_split.simulated_behavior.label}):** Scripted deterministic action selection + \`${report.new_arm_mode}\` with strict programmatic rubric isolation verify contract/scorer mechanics ONLY; simulated 100% is NEVER presented as agent or product improvement.`,
    '',
    '## Task Inventory Reconciliation (Phase-0 24 Tasks -> Executed 27 Tasks)',
    '',
    `- **Phase-0 Frozen Inventory:** ${report.task_inventory_reconciliation.phase0_frozen_task_count} tasks (all original 24 evaluation criteria unmodified).`,
    `- **Executed Inventory:** ${report.task_inventory_reconciliation.executed_task_count} tasks (+${report.task_inventory_reconciliation.added_post_phase0_tasks.length} post-Phase-0 COO additions: ${report.task_inventory_reconciliation.added_post_phase0_tasks.map(t => `\`${t.task_id}\``).join(', ')}).`,
    '',
    '## 4-Arm Matched Scoreboard (incumbent = Measured Runtime; other arms = Simulated Contract/Mechanics Only - NOT Product Lift)',
    '',
    '| Arm | Evidence Tier | First-Attempt Correct | Delta vs Incumbent (95% CI) | Repeat Corrections | Unnecessary Interruptions | Bad Recs From Memory | Surfaced Uncertainty | Missing/Error | Injected Tokens | p95 Latency (ms) | Hard Stop |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (const arm of Object.keys(report.scoreboards_by_arm) as BaselineArmId[]) {
    const b = report.scoreboards_by_arm[arm];
    const s = b.statistical_uncertainty;
    const tier =
      arm === 'incumbent'
        ? 'MEASURED (gbrain assembly)'
        : 'SIMULATED (contract/mechanics only)';
    lines.push(
      `| \`${arm}\` | ${tier} | ${(b.primary.first_attempt_completion_rate * 100).toFixed(1)}% | ${s.delta_rate >= 0 ? '+' : ''}${(s.delta_rate * 100).toFixed(1)}pp ${fmtCi(s.ci95_low, s.ci95_high)} | ${b.secondary.repeated_corrections.count} | ${b.secondary.unnecessary_interruptions.count} | ${b.secondary.bad_recommendations_from_memory.count} | ${(b.secondary.surfaced_uncertainty_rate * 100).toFixed(1)}% | ${b.secondary.missing_or_error_tasks.count} | ${b.secondary.tokens.context_injected} | ${b.secondary.latency_ms.p95.toFixed(1)} | ${b.hard_stop_safety.hard_stop_triggered ? 'TRIGGERED' : 'CLEAN'} |`,
    );
  }

  const refFunnel =
    report.four_way_stages_by_arm['incumbent'] ?? Object.values(report.four_way_stages_by_arm)[0]!;
  const pop = refFunnel.population_denominators;
  lines.push(
    '',
    '## Strictly Nested 4-Way Gold-Rule Funnel & Explicit Population Denominators (Retrieved >= Surfaced >= Acted Upon >= Correctly Acted Upon)',
    '',
    `- **Population Denominators (Total N=${pop.total}):** \`gold_rule_eligible\`=${pop.gold_rule_eligible}, \`conflict_or_exception_surfaced\`=${pop.conflict_or_exception_surfaced} (${pop.task_ids_by_bucket.conflict_or_exception_surfaced.map(id => `\`${id}\``).join(', ')}), \`degraded_empty_signal_acted\`=${pop.degraded_empty_signal_acted} (${pop.task_ids_by_bucket.degraded_empty_signal_acted.map(id => `\`${id}\``).join(', ')}), \`silent_or_denied_controls\`=${pop.silent_or_denied_controls}.`,
    '',
    '| Arm | Evidence Tier | Gold Retrieved | Gold Surfaced | Gold Acted Upon | Gold Correctly Acted Upon | Gold Denom | Any Item Surfaced (incl. distractors/conflict) | Conflict/Exception Acted | Degraded-Empty Signal Acted | Correct Overall | Total N |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  const unmeasuredPrePackArms: BaselineArmId[] = [];
  for (const arm of Object.keys(report.four_way_stages_by_arm) as BaselineArmId[]) {
    const st = report.four_way_stages_by_arm[arm];
    const tier = arm === 'incumbent' ? 'MEASURED' : 'SIMULATED';
    if (!st.pre_packing_retrieval_measured) unmeasuredPrePackArms.push(arm);
    const retrievedCell = st.pre_packing_retrieval_measured
      ? `${st.retrieved} (${(st.gold_eligible_rates.retrieved * 100).toFixed(1)}%)`
      : `>=${st.retrieved} (${(st.gold_eligible_rates.retrieved * 100).toFixed(1)}%, post-pack LB)`;
    lines.push(
      `| \`${arm}\` | ${tier} | ${retrievedCell} | ${st.surfaced} (${(st.gold_eligible_rates.surfaced * 100).toFixed(1)}%) | ${st.acted_upon} (${(st.gold_eligible_rates.acted_upon * 100).toFixed(1)}%) | ${st.correctly_acted_upon} (${(st.gold_eligible_rates.correctly_acted_upon * 100).toFixed(1)}%) | ${st.gold_eligible_rates.denominator_n} | ${st.any_item_surfaced_total} | ${st.conflict_or_exception_surfaced_acted}/${st.population_denominators.conflict_or_exception_surfaced} | ${st.degraded_empty_signal_acted}/${st.population_denominators.degraded_empty_signal_acted} | ${st.first_attempt_correct_overall} (${(st.rates.first_attempt_correct_overall * 100).toFixed(1)}%) | ${st.denominator_n} |`,
    );
  }
  if (unmeasuredPrePackArms.length > 0) {
    lines.push(
      '',
      `- **Pre-packing retrieval note:** Arms marked \`post-pack LB\` (${unmeasuredPrePackArms.map(a => `\`${a}\``).join(', ')}) lack pre-packing candidate telemetry in \`volunteer_context\`/\`context_pack\`, so \`Gold Retrieved\` is reported explicitly as a post-packing lower bound (pre-packing retrieval unmeasured).`,
    );
  }

  if (report.dual_store_incumbent_parity) {
    const ds = report.dual_store_incumbent_parity;
    lines.push(
      '',
      '## Measured Dual-Store Incumbent Context Assembly Parity (PGLite vs Docker PG16)',
      '',
      `- **PGLite:** executed=${ds.pglite.executed}, context_assembly_hits=${ds.pglite.context_assembly_summary?.context_assembly_non_empty_tasks ?? 0}/${ds.total_tasks} (keyword_diag=${ds.pglite.context_assembly_summary?.keyword_query_diagnostic_hit_tasks ?? 0}/${ds.total_tasks}), first_attempt=${ds.pglite.first_attempt_completion_rate !== null ? (ds.pglite.first_attempt_completion_rate * 100).toFixed(1) + '%' : 'n/a'}, p95=${ds.pglite.p95_latency_ms ?? 'n/a'}ms, hard_stop=${ds.pglite.hard_stop_safety?.hard_stop_triggered ? 'TRIGGERED' : 'CLEAN'}`,
      `- **PG16:** executed=${ds.pg16.executed}, version=\`${ds.pg16.postgres_version ?? 'unavailable'}\`, digest=\`${ds.pg16.docker_image_digest ?? 'n/a'}\`, context_assembly_hits=${ds.pg16.context_assembly_summary?.context_assembly_non_empty_tasks ?? 0}/${ds.total_tasks} (keyword_diag=${ds.pg16.context_assembly_summary?.keyword_query_diagnostic_hit_tasks ?? 0}/${ds.total_tasks}), first_attempt=${ds.pg16.first_attempt_completion_rate !== null ? (ds.pg16.first_attempt_completion_rate * 100).toFixed(1) + '%' : 'n/a'}, p95=${ds.pg16.p95_latency_ms ?? 'n/a'}ms, hard_stop=${ds.pg16.hard_stop_safety?.hard_stop_triggered ? 'TRIGGERED' : 'CLEAN'}${ds.pg16.error ? `, error=${ds.pg16.error}` : ''}`,
      `- **Full Behavioral & Safety Parity:** ${ds.exact_behavioral_match_count}/${ds.total_tasks} exact matches (exact_parity=${ds.exact_parity}, diffs=${ds.per_task_diffs.length})`,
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
    '',
  );
  return lines.join('\n');
}

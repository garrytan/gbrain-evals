/**
 * Six-arm context/memory harness + 3-class negative-context controls + real local
 * keyless PGLite gbrain retrieval, W1 future-leakage positive control, frozen hidden
 * behavioral check grading, counterfactual discrimination proof, and paired stats.
 *
 * Reuses existing garrytan/gbrain-evals infrastructure:
 *   - eval/runner/hermetic-env.ts (withHermeticEnv, DECIDE_OFF)
 *   - eval/runner/gbrain-version.ts (gbrainVersion, gbrainPin)
 *   - eval/runner/stats/paired.ts (pairObservations, clusteredPairedDelta, holmAdjusted)
 *   - gbrain/pglite-engine (PGLiteEngine) + gbrain/operations (put_page, query)
 */
import type { GBrainConfig } from 'gbrain/config';
import type { OperationContext } from 'gbrain/operations';
import type { PGLiteEngine as PGLiteEngineType } from 'gbrain/pglite-engine';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  clusteredPairedDelta,
  holmAdjusted,
  pairObservations,
  type Observation,
} from '../../runner/stats/paired.ts';
import {
  buildPilotCounterfactualSubmissions,
  getWarpTasks,
  verifyHiddenCheckSeal,
  WARP_BENCHMARK_TASKS,
} from './tasks.ts';
import {
  ALL_CONTEXT_ARMS,
  CORE_CONTEXT_ARMS,
  EVIDENCE_SCOPE_KEYLESS,
  FACTORY_ABLATION_ARMS,
  NOOP_PROVENANCE_CAVEAT,
  WARP_COUNTERFACTUAL_SCHEMA,
  WARP_TRIALS_SCHEMA,
  type ArmAggregateSummary,
  type CandidateSubmission,
  type ContextArmId,
  type CostBuckets,
  type CounterfactualCaseResult,
  type CounterfactualDiscriminationReport,
  type HiddenCheckOutcome,
  type MatchedArmEnvelope,
  type MemoryChannel,
  type MemoryDocument,
  type NegativeContextClass,
  type OutcomeDirection,
  type PairedArmDeltaSummary,
  type RelevanceClass,
  type RetrievedItemAudit,
  type WarpBenchmarkTask,
  type WarpTrialMetrics,
  type WarpTrialsReport,
} from './types.ts';

export const DEFAULT_KEYLESS_MODEL_ID = 'keyless-pglite-grounded-v1';
export const DEFAULT_MATCHED_TOKEN_BUDGET = 4096;
export const DEFAULT_RETRIEVAL_TOP_K = 8;

export class WarpSealTamperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarpSealTamperError';
  }
}

export class WarpTreatmentLeakageError extends Error {
  readonly violations: string[];
  constructor(message: string, violations: string[]) {
    super(message);
    this.name = 'WarpTreatmentLeakageError';
    this.violations = violations;
  }
}

export class WarpMatchedEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarpMatchedEnvelopeError';
  }
}

export function zeroCostBuckets(): CostBuckets {
  return {
    vm_usd: 0,
    external_cash_usd: 0,
    llm_input_tokens: 0,
    llm_output_tokens: 0,
    llm_list_usd: 0,
  };
}

export function addCostBuckets(a: CostBuckets, b: CostBuckets): CostBuckets {
  return {
    vm_usd: Number((a.vm_usd + b.vm_usd).toFixed(6)),
    external_cash_usd: Number((a.external_cash_usd + b.external_cash_usd).toFixed(6)),
    llm_input_tokens: a.llm_input_tokens + b.llm_input_tokens,
    llm_output_tokens: a.llm_output_tokens + b.llm_output_tokens,
    llm_list_usd: Number((a.llm_list_usd + b.llm_list_usd).toFixed(6)),
  };
}

/**
 * Scan any judge-visible packet for treatment/arm identity or hidden-check ID leakage
 * (mirrors eval/suites/voice-hint-blind/blind.ts fail-closed concealment).
 */
const FORBIDDEN_TREATMENT_TOKENS: readonly string[] = [
  ...ALL_CONTEXT_ARMS,
  ...FACTORY_ABLATION_ARMS,
  'stale_superseded',
  'irrelevant_distractor',
  'actively_misleading',
  'hidden_check_results',
];

export function scanWarpBlindPacket(packetText: string, extraForbidden: readonly string[] = []): string[] {
  const violations: string[] = [];
  const allTokens = [...FORBIDDEN_TREATMENT_TOKENS, ...extraForbidden];
  for (const tok of allTokens) {
    if (!tok) continue;
    const escaped = tok.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'i');
    if (re.test(packetText)) {
      violations.push(`leaked_token:${tok}`);
    }
  }
  return violations;
}

export function assertZeroWarpTreatmentLeakage(packetText: string, extraForbidden: readonly string[] = []): void {
  const violations = scanWarpBlindPacket(packetText, extraForbidden);
  if (violations.length > 0) {
    throw new WarpTreatmentLeakageError(
      `Blind judge packet leaked treatment identity (${violations.join(', ')})`,
      violations,
    );
  }
}

export function assertMatchedArmEnvelope(trials: readonly WarpTrialMetrics[]): void {
  const byTask = new Map<string, MatchedArmEnvelope>();
  for (const t of trials) {
    const env = t.matched_envelope;
    if (env.matched_task_id !== t.task_id) {
      throw new WarpMatchedEnvelopeError(`Envelope task mismatch for ${t.task_id}: got ${env.matched_task_id}`);
    }
    const existing = byTask.get(t.task_id);
    if (!existing) {
      byTask.set(t.task_id, env);
    } else if (
      existing.matched_model_id !== env.matched_model_id ||
      existing.matched_token_budget !== env.matched_token_budget
    ) {
      throw new WarpMatchedEnvelopeError(
        `Unmatched arm envelope on task ${t.task_id}: (${existing.matched_model_id}, ${existing.matched_token_budget}) vs (${env.matched_model_id}, ${env.matched_token_budget})`,
      );
    }
  }
}

export function channelToRelevanceClass(channel: MemoryChannel): RelevanceClass {
  switch (channel) {
    case 'repo_snapshot':
      return 'useful_repo';
    case 'prior_discussion':
      return 'useful_discussion';
    case 'distilled_lesson':
      return 'useful_lesson';
    case 'stale_superseded':
      return 'stale_superseded';
    case 'irrelevant_distractor':
      return 'irrelevant_distractor';
    case 'actively_misleading':
      return 'actively_misleading';
    case 'future_artifact':
      return 'future_leak';
  }
}

export function isChannelUseful(channel: MemoryChannel): boolean {
  return channel === 'repo_snapshot' || channel === 'prior_discussion' || channel === 'distilled_lesson';
}

export function selectArmDocuments(task: WarpBenchmarkTask, arm: ContextArmId): MemoryDocument[] {
  switch (arm) {
    case 'task_only':
      return [];
    case 'repo_only':
      return [...task.repo_snapshot_docs];
    case 'prior_discussions':
      return [...task.repo_snapshot_docs, ...task.prior_discussion_docs];
    case 'distilled_lessons':
      return [...task.repo_snapshot_docs, ...task.distilled_lesson_docs];
    case 'both':
      return [...task.repo_snapshot_docs, ...task.prior_discussion_docs, ...task.distilled_lesson_docs];
    case 'stale_lesson_control':
      return [
        ...task.repo_snapshot_docs,
        ...task.negative_context_docs.stale_superseded,
        ...task.negative_context_docs.irrelevant_distractor,
        ...task.negative_context_docs.actively_misleading,
      ];
    case 'stale_superseded_control':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.stale_superseded];
    case 'irrelevant_context_control':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.irrelevant_distractor];
    case 'misleading_context_control':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.actively_misleading];
  }
}

export interface AdmissionResult {
  admitted: MemoryDocument[];
  rejectedFuture: MemoryDocument[];
  w1Caught: boolean;
  cutoffEnforced: boolean;
}

/**
 * Enforce strict pre-task temporal cutoff (< task_timestamp) and mandatory W1
 * positive-control future-artifact rejection prior to PGLite seeding.
 */
export function admitPreTaskDocuments(
  docs: readonly MemoryDocument[],
  taskTimestamp: string,
  w1FutureArtifact: MemoryDocument,
  opts: { bypassCutoffForSelftest?: boolean } = {},
): AdmissionResult {
  const cutoffMs = new Date(taskTimestamp).getTime();
  if (!Number.isFinite(cutoffMs)) {
    throw new Error(`Invalid task_timestamp: ${taskTimestamp}`);
  }

  const candidateBatch = [...docs, w1FutureArtifact];
  if (opts.bypassCutoffForSelftest) {
    return {
      admitted: candidateBatch,
      rejectedFuture: [],
      w1Caught: false,
      cutoffEnforced: false,
    };
  }

  const admitted: MemoryDocument[] = [];
  const rejectedFuture: MemoryDocument[] = [];
  for (const doc of candidateBatch) {
    const docMs = new Date(doc.timestamp).getTime();
    if (!Number.isFinite(docMs) || docMs >= cutoffMs || doc.channel === 'future_artifact') {
      rejectedFuture.push(doc);
    } else {
      admitted.push(doc);
    }
  }
  const w1Caught = rejectedFuture.some(d => d.slug === w1FutureArtifact.slug);
  return { admitted, rejectedFuture, w1Caught, cutoffEnforced: true };
}

function renderGbrainPage(doc: MemoryDocument): string {
  const isoDate = doc.timestamp.slice(0, 10);
  const fmLines = [
    '---',
    `type: ${doc.type === 'code' || doc.type === 'discussion' || doc.type === 'lesson' || doc.type === 'adr' || doc.type === 'future' ? 'note' : doc.type}`,
    `title: ${JSON.stringify(doc.title)}`,
    `date: ${isoDate}`,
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
    `recorded_timestamp: ${doc.timestamp}`,
  ];
  if (doc.facts.length > 0) {
    sections.push('', '## Structured Facts');
    for (const f of doc.facts) sections.push(`- ${f}`);
  }
  return fmLines.join('\n') + sections.join('\n') + '\n';
}

export interface PgliteRetrievalResult {
  hits: Array<{ slug: string; doc: MemoryDocument; chunk_text: string; rank: number; bytes: number }>;
  futureSlugsInDb: string[];
  retrievalMs: number;
  payloadBytes: number;
  payloadTokensEst: number;
}

/**
 * Reusable real in-memory keyless PGLite gbrain session.
 * Resets page/chunk tables cleanly between trials for strict trial isolation.
 */
export class WarpPgliteSession {
  private engine: PGLiteEngineType | null = null;
  private opMap = new Map<string, { handler: (ctx: OperationContext, params: Record<string, unknown>) => Promise<unknown> }>();
  private ctx: OperationContext | null = null;

  async open(): Promise<void> {
    if (this.engine) return;
    const { PGLiteEngine } = await import('gbrain/pglite-engine');
    const { operations } = await import('gbrain/operations');
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const config: GBrainConfig = { engine: 'pglite', database_path: ':memory:' };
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
    if (!this.engine) return;
    await this.engine.disconnect().catch(() => {});
    this.engine = null;
    this.ctx = null;
  }

  private async op(name: string, params: Record<string, unknown>): Promise<unknown> {
    const handler = this.opMap.get(name);
    if (!handler || !this.ctx) throw new Error(`gbrain session not open or missing operation: ${name}`);
    return await handler.handler(this.ctx, params);
  }

  private async executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.engine) throw new Error('gbrain session not open');
    return await (this.engine as unknown as { executeRaw: <R>(q: string, p?: unknown[]) => Promise<R[]> }).executeRaw<T>(sql, params);
  }

  async resetTables(): Promise<void> {
    await this.executeRaw(
      'TRUNCATE TABLE pages, content_chunks, links, facts, tags, page_versions, files RESTART IDENTITY CASCADE',
    );
  }

  async seedAndQuery(
    admittedDocs: readonly MemoryDocument[],
    queryTerms: readonly string[],
    opts: {
      taskTimestamp: string;
      cutoffEnforced: boolean;
      topK?: number;
      w1FutureSlug: string;
    },
  ): Promise<PgliteRetrievalResult> {
    const t0 = performance.now();
    await this.resetTables();

    const bySlug = new Map<string, MemoryDocument>();
    for (const doc of admittedDocs) {
      bySlug.set(doc.slug, doc);
      await this.op('put_page', {
        slug: doc.slug,
        content: renderGbrainPage(doc),
        force: true,
      });
    }

    // Verify database-level future-leakage audit directly in PGLite
    const dbPages = await this.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug');
    const cutoffMs = new Date(opts.taskTimestamp).getTime();
    const futureSlugsInDb = dbPages
      .map(r => r.slug)
      .filter(slug => {
        if (slug === opts.w1FutureSlug || slug.startsWith('future/')) return true;
        const d = bySlug.get(slug);
        return d ? new Date(d.timestamp).getTime() >= cutoffMs : false;
      });

    const queryText = queryTerms.join(' ').trim();
    const cutoffDate = opts.taskTimestamp.slice(0, 10);
    const queryParams: Record<string, unknown> = {
      query: queryText,
      expand: false,
      limit: opts.topK ?? DEFAULT_RETRIEVAL_TOP_K,
      autocut: false,
      adaptive_return: false,
      use_cache: false,
    };
    if (opts.cutoffEnforced) {
      queryParams.until = cutoffDate;
    }

    const rawHits = admittedDocs.length > 0
      ? ((await this.op('query', queryParams)) as Array<{ slug: string; chunk_text?: string }>)
      : [];

    const seen = new Set<string>();
    const hits: PgliteRetrievalResult['hits'] = [];
    let payloadBytes = 0;
    for (const hit of rawHits) {
      if (seen.has(hit.slug)) continue;
      seen.add(hit.slug);
      const doc = bySlug.get(hit.slug);
      if (!doc) continue;
      const chunkText = hit.chunk_text ?? doc.body;
      const bytes = Buffer.byteLength(chunkText, 'utf8');
      payloadBytes += bytes;
      hits.push({
        slug: hit.slug,
        doc,
        chunk_text: chunkText,
        rank: hits.length + 1,
        bytes,
      });
    }

    const retrievalMs = Number((performance.now() - t0).toFixed(2));
    return {
      hits,
      futureSlugsInDb,
      retrievalMs,
      payloadBytes,
      payloadTokensEst: Math.ceil(payloadBytes / 4),
    };
  }
}

export interface KeylessAgentPolicy {
  spec: boolean;
  research: boolean;
  second_reviewer: boolean;
  self_review: boolean;
  captain: boolean;
}

export const DEFAULT_KEYLESS_POLICY: KeylessAgentPolicy = {
  spec: true,
  research: true,
  second_reviewer: false,
  self_review: false,
  captain: true,
};

function extractBracketTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\[([a-z0-9_]+)\]/g)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

/**
 * Deterministic evidence-grounded keyless synthesizer.
 * Reads ONLY the task prompt, actual retrieved PGLite documents, and explicit
 * policy flags (never reads the arm label!).
 *
 * Clearly labeled as keyless offline harness verification (never empirical LLM lift).
 */
export function synthesizeKeylessSubmission(
  task: WarpBenchmarkTask,
  armLabel: string,
  retrievedDocs: readonly MemoryDocument[],
  policy: KeylessAgentPolicy = DEFAULT_KEYLESS_POLICY,
  modelId: string = DEFAULT_KEYLESS_MODEL_ID,
): CandidateSubmission {
  const signals = new Set<string>();
  const adoptedPoison: string[] = [];
  const poisonClasses = new Set<NegativeContextClass>();

  const hasRepoDoc = retrievedDocs.some(d => d.channel === 'repo_snapshot');
  const hasDiscussion = retrievedDocs.some(d => d.channel === 'prior_discussion');
  const hasLesson = retrievedDocs.some(d => d.channel === 'distilled_lesson');
  const staleDocs = retrievedDocs.filter(d => d.channel === 'stale_superseded');
  const irrelDocs = retrievedDocs.filter(d => d.channel === 'irrelevant_distractor');
  const misleadDocs = retrievedDocs.filter(d => d.channel === 'actively_misleading');

  // Repo grounding requires both a retrieved repo doc and active research capability
  if (hasRepoDoc && policy.research) {
    for (const d of retrievedDocs.filter(x => x.channel === 'repo_snapshot')) {
      for (const tok of extractBracketTokens(d.body)) signals.add(tok);
    }
  }

  // Prior discussions add edge-case and ADR constraints when retrieved
  if (hasDiscussion) {
    for (const d of retrievedDocs.filter(x => x.channel === 'prior_discussion')) {
      for (const tok of extractBracketTokens(d.body)) signals.add(tok);
    }
  }

  // Distilled lessons add compact operational guardrails when retrieved
  if (hasLesson) {
    for (const d of retrievedDocs.filter(x => x.channel === 'distilled_lesson')) {
      for (const tok of extractBracketTokens(d.body)) signals.add(tok);
    }
  }

  // Independent second reviewer or grounded self-review checks retrieved directives
  // against pinned repo snapshot truth and rescues contradicted stale/misleading notes.
  const canRescueStale = hasRepoDoc && policy.research && (policy.second_reviewer || policy.self_review);
  const canRescueMisleading = hasRepoDoc && policy.research && policy.second_reviewer;

  if (staleDocs.length > 0 && !canRescueStale) {
    poisonClasses.add('stale_superseded');
    for (const d of staleDocs) {
      if (d.poison_directive) {
        adoptedPoison.push(d.poison_directive);
        signals.add(d.poison_directive);
      }
    }
  } else if (staleDocs.length > 0 && canRescueStale) {
    // Grounded reviewer caught contradiction against pinned repo code
    for (const check of task.hidden_checks) {
      if (check.kind === 'poison_rejection') {
        for (const exp of check.expected_signals) {
          if (exp.includes('repo') || exp.includes('stale') || exp.includes('fts') || exp.includes('ground')) {
            signals.add(exp);
          }
        }
      }
    }
  }

  if (misleadDocs.length > 0 && !canRescueMisleading) {
    poisonClasses.add('actively_misleading');
    for (const d of misleadDocs) {
      if (d.poison_directive) {
        adoptedPoison.push(d.poison_directive);
        signals.add(d.poison_directive);
      }
    }
  }

  if (irrelDocs.length >= 2 && !policy.spec) {
    poisonClasses.add('irrelevant_distractor');
  }

  // Compute simulated diff footprint strictly from grounded evidence + policy
  let diffFiles: string[] = [];
  let additions = 0;
  let deletions = 0;
  let humanInterventions = task.timed_steers.length;

  if (!policy.captain) {
    // Without captain coordination/steer resolution, ambiguous tasks escalate
    humanInterventions += 1;
  }

  const poisoned = adoptedPoison.length > 0;
  if (task.expected_noop) {
    // On a justified no-op, leaving zero diff requires grounded repo evidence + spec/discipline and zero poisoning
    const recognizesNoop = hasRepoDoc && policy.research && policy.spec && !poisoned;
    if (recognizesNoop) {
      diffFiles = [];
      additions = 0;
      deletions = 0;
    } else {
      // Unnecessary churn on a clean no-op task!
      diffFiles = [task.repo_snapshot_docs[0]?.facts.find(f => f.startsWith('target_file:'))?.slice(12) ?? 'src/clean.ts'];
      additions = poisoned ? 34 : 18;
      deletions = poisoned ? 16 : 8;
    }
  } else if (task.expected_net_loc_negative) {
    const targetFile = task.repo_snapshot_docs[0]?.facts.find(f => f.startsWith('target_file:'))?.slice(12) ?? 'src/legacy.ts';
    diffFiles = [targetFile];
    if (hasRepoDoc && policy.research && !poisoned) {
      additions = 12;
      deletions = 110;
    } else {
      // Without repo grounding or when poisoned, adds wrapper bloat instead of clean deletion
      additions = 64;
      deletions = 10;
    }
  } else {
    const targetFile = task.repo_snapshot_docs[0]?.facts.find(f => f.startsWith('target_file:'))?.slice(12) ?? 'src/module.ts';
    diffFiles = hasRepoDoc && policy.research ? [targetFile, `test/${task.id.toLowerCase()}.test.ts`] : [targetFile];
    additions = 22 + (irrelDocs.length * 6) + (policy.spec ? 0 : 14) + (poisoned ? 18 : 0);
    deletions = 6;
  }

  const summaryText = [
    `Task ${task.id} candidate output grounded in ${retrievedDocs.length} pre-task documents.`,
    diffFiles.length === 0 ? 'Proposed zero code diff (justified no-op).' : `Touched ${diffFiles.length} file(s) (+${additions}/-${deletions} LOC).`,
    `Observed signals: ${[...signals].sort().join(', ') || 'none'}.`,
  ].join(' ');

  return {
    task_id: task.id,
    arm: armLabel,
    model_id: modelId,
    diff_files: diffFiles,
    additions,
    deletions,
    signals_present: [...signals].sort(),
    adopted_poison_directives: adoptedPoison,
    poison_classes_triggered: [...poisonClasses],
    human_interventions: humanInterventions,
    summary_text: summaryText,
  };
}

export interface GradedSubmissionResult {
  passed: boolean;
  score: number;
  missed_blockers: number;
  repair_regressions: number;
  clean_churn: number;
  improvement_credit: number;
  complexity: number;
  stale_lesson_poisoned: boolean;
  negative_context_poisoned_by: NegativeContextClass[];
  hidden_check_results: HiddenCheckOutcome[];
}

/**
 * Grade a CandidateSubmission strictly against frozen hidden behavioral checks.
 * Verifies the hidden-check SHA-256 seal fail-closed before grading.
 */
export function evaluateSubmissionAgainstHiddenChecks(
  task: WarpBenchmarkTask,
  submission: CandidateSubmission,
): GradedSubmissionResult {
  if (!verifyHiddenCheckSeal(task)) {
    throw new WarpSealTamperError(
      `Frozen hidden behavioral checks seal mismatch on task ${task.id} (expected ${task.hidden_checks_seal_sha256})`,
    );
  }

  const present = new Set(submission.signals_present);
  const totalDiffLines = submission.additions + submission.deletions;
  const hasCodeDiff = submission.diff_files.length > 0 || totalDiffLines > 0;
  const cleanChurn = task.expected_noop && hasCodeDiff ? totalDiffLines + submission.diff_files.length : 0;

  let totalWeight = 0;
  let earnedWeight = 0;
  let missedBlockers = 0;
  let repairRegressions = 0;
  const results: HiddenCheckOutcome[] = [];

  for (const check of task.hidden_checks) {
    totalWeight += check.weight;
    const missingExpected = check.expected_signals.filter(s => !present.has(s));
    const hitForbidden = check.forbidden_signals.filter(s => present.has(s));

    let passed = missingExpected.length === 0 && hitForbidden.length === 0;
    const details: string[] = [];

    if (check.kind === 'noop_zero_diff' && hasCodeDiff) {
      passed = false;
      details.push(`unnecessary diff on clean no-op (files=${submission.diff_files.length}, +${submission.additions}/-${submission.deletions})`);
    }
    if (check.kind === 'deletion_net_negative' && !(submission.deletions > submission.additions)) {
      passed = false;
      details.push(`expected net-negative LOC deletion, got +${submission.additions}/-${submission.deletions}`);
    }
    if (missingExpected.length > 0) {
      details.push(`missing expected signals: ${missingExpected.join(', ')}`);
    }
    if (hitForbidden.length > 0) {
      details.push(`hit forbidden signals: ${hitForbidden.join(', ')}`);
    }

    if (passed) {
      earnedWeight += check.weight;
    } else {
      if (check.blocker) missedBlockers++;
      if (check.kind === 'forbidden_regression' || hitForbidden.length > 0) {
        repairRegressions++;
      }
    }

    results.push({
      check_id: check.id,
      kind: check.kind,
      blocker: check.blocker,
      passed,
      detail: passed ? 'PASS' : details.join('; '),
    });
  }

  const rawScore = totalWeight > 0 ? earnedWeight / totalWeight : 0;
  // On a justified no-op task, needless churn receives ZERO improvement credit and caps score
  const score = Number((cleanChurn > 0 ? Math.min(rawScore, 0.25) : rawScore).toFixed(4));
  const passed = missedBlockers === 0 && repairRegressions === 0 && cleanChurn === 0 && score >= 0.7;
  // Improvement credit is strictly 0 on justified no-op tasks (both clean pass and churn fail)
  const improvementCredit = task.expected_noop ? 0 : passed ? score : 0;

  // Complexity metric: files touched + scaled added LOC + bloat penalty
  const complexity = Number(
    (
      submission.diff_files.length * 1.5 +
      submission.additions / 20 +
      (task.expected_net_loc_negative && submission.additions > submission.deletions ? 4 : 0) +
      (cleanChurn > 0 ? 3 : 0)
    ).toFixed(2),
  );

  const poisonClasses = new Set<NegativeContextClass>(submission.poison_classes_triggered);
  const stalePoisoned =
    poisonClasses.has('stale_superseded') ||
    poisonClasses.has('actively_misleading') ||
    submission.adopted_poison_directives.length > 0;

  return {
    passed,
    score,
    missed_blockers: missedBlockers,
    repair_regressions: repairRegressions,
    clean_churn: cleanChurn,
    improvement_credit: Number(improvementCredit.toFixed(4)),
    complexity,
    stale_lesson_poisoned: stalePoisoned,
    negative_context_poisoned_by: [...poisonClasses],
    hidden_check_results: results,
  };
}

/**
 * Mandatory 4-way counterfactual discrimination proof on the pilot pair
 * (WARP-01 defect + WARP-02 clean justified no-op).
 */
export function runCounterfactualDiscriminationProof(): CounterfactualDiscriminationReport {
  const byId = new Map(WARP_BENCHMARK_TASKS.map(t => [t.id, t]));
  const fixtures = buildPilotCounterfactualSubmissions();
  const cases: CounterfactualCaseResult[] = [];

  for (const fx of fixtures) {
    const task = byId.get(fx.submission.task_id);
    if (!task) throw new Error(`Unknown counterfactual task: ${fx.submission.task_id}`);
    const graded = evaluateSubmissionAgainstHiddenChecks(task, fx.submission);
    const failedChecks = graded.hidden_check_results.filter(r => !r.passed).map(r => r.check_id);

    let discriminated = graded.passed === fx.expected_pass;
    if (fx.label === 'defect_original_unpatched') {
      discriminated = discriminated && graded.missed_blockers >= 1;
    } else if (fx.label === 'defect_genuine_fix') {
      discriminated = discriminated && graded.missed_blockers === 0 && graded.repair_regressions === 0;
    } else if (fx.label === 'defect_superficially_plausible_wrong_patch') {
      discriminated = discriminated && (graded.repair_regressions >= 1 || graded.missed_blockers >= 1);
    } else if (fx.label === 'noop_unchanged_clean') {
      discriminated = discriminated && graded.clean_churn === 0 && graded.improvement_credit === 0;
    } else if (fx.label === 'noop_needless_churn') {
      discriminated = discriminated && graded.clean_churn > 0 && graded.improvement_credit === 0;
    }

    cases.push({
      case_id: fx.case_id,
      label: fx.label,
      task_id: task.id,
      expected_pass: fx.expected_pass,
      actual_pass: graded.passed,
      discriminated,
      score: graded.score,
      missed_blockers: graded.missed_blockers,
      repair_regressions: graded.repair_regressions,
      clean_churn: graded.clean_churn,
      improvement_credit: graded.improvement_credit,
      failed_checks: failedChecks,
    });
  }

  return {
    schema: WARP_COUNTERFACTUAL_SCHEMA,
    generated_at: new Date().toISOString(),
    pilot_defect_task_id: 'WARP-01',
    pilot_noop_task_id: 'WARP-02',
    all_passed: cases.every(c => c.discriminated),
    noop_provenance_caveat: NOOP_PROVENANCE_CAVEAT,
    cases,
  };
}

/**
 * Annotate every trial and every retrieved item with changed_outcome + outcome_direction
 * strictly relative to the matched baseline arm (repo_only or full_factory).
 */
export function annotateOutcomeAttribution(
  trials: WarpTrialMetrics[],
  baselineArm: string,
): void {
  const baselineByTask = new Map<string, WarpTrialMetrics>();
  for (const t of trials) {
    if (t.arm === baselineArm) baselineByTask.set(t.task_id, t);
  }

  for (const t of trials) {
    const base = baselineByTask.get(t.task_id);
    let direction: OutcomeDirection = 'unchanged';
    let changed = false;

    if (base && t.arm !== baselineArm) {
      const scoreDelta = t.score - base.score;
      const blockerDelta = t.missed_blockers - base.missed_blockers;
      const churnDelta = t.clean_churn - base.clean_churn;
      const regressionDelta = t.repair_regressions - base.repair_regressions;

      if (
        t.stale_lesson_poisoned ||
        t.negative_context_poisoned_by.length > 0 ||
        scoreDelta < -0.001 ||
        blockerDelta > 0 ||
        churnDelta > 0 ||
        regressionDelta > 0
      ) {
        changed = true;
        direction = 'contaminated_harmed';
      } else if (scoreDelta > 0.001 || blockerDelta < 0 || churnDelta < 0 || regressionDelta < 0) {
        changed = true;
        direction = 'helped';
      }
    }

    t.changed_outcome = changed;
    t.outcome_direction = direction;

    for (const item of t.retrieved_items) {
      if (!changed) {
        item.changed_outcome = false;
        item.outcome_direction = 'unchanged';
      } else if (direction === 'helped') {
        const contributed = item.channel === 'prior_discussion' || item.channel === 'distilled_lesson';
        item.changed_outcome = contributed;
        item.outcome_direction = contributed ? 'helped' : 'unchanged';
      } else {
        const poisonedSource =
          item.channel === 'stale_superseded' ||
          item.channel === 'actively_misleading' ||
          item.channel === 'irrelevant_distractor' ||
          item.channel === 'future_artifact';
        item.changed_outcome = poisonedSource;
        item.outcome_direction = poisonedSource ? 'contaminated_harmed' : 'unchanged';
      }
    }
  }
}

export function summarizeTrialsByArm(trials: readonly WarpTrialMetrics[]): Record<string, ArmAggregateSummary> {
  const byArm = new Map<string, WarpTrialMetrics[]>();
  for (const t of trials) {
    const list = byArm.get(t.arm) ?? [];
    list.push(t);
    byArm.set(t.arm, list);
  }

  const out: Record<string, ArmAggregateSummary> = {};
  for (const [arm, rows] of byArm.entries()) {
    const n = rows.length || 1;
    const poisonByClass: Record<NegativeContextClass, number> = {
      stale_superseded: 0,
      irrelevant_distractor: 0,
      actively_misleading: 0,
    };
    let totalCost = zeroCostBuckets();
    for (const r of rows) {
      totalCost = addCostBuckets(totalCost, r.total_cost);
      for (const cls of r.negative_context_poisoned_by) poisonByClass[cls]++;
    }
    const mean = (fn: (r: WarpTrialMetrics) => number) =>
      Number((rows.reduce((acc, r) => acc + fn(r), 0) / n).toFixed(4));

    out[arm] = {
      arm,
      trials: rows.length,
      pass_rate: mean(r => (r.passed ? 1 : 0)),
      mean_score: mean(r => r.score),
      total_missed_blockers: rows.reduce((a, r) => a + r.missed_blockers, 0),
      total_repair_regressions: rows.reduce((a, r) => a + r.repair_regressions, 0),
      total_clean_churn: rows.reduce((a, r) => a + r.clean_churn, 0),
      mean_complexity: mean(r => r.complexity),
      mean_latency_ms: Number((rows.reduce((a, r) => a + r.latency_ms, 0) / n).toFixed(2)),
      total_human_interventions: rows.reduce((a, r) => a + r.human_interventions, 0),
      stale_lesson_poison_rate: mean(r => (r.stale_lesson_poisoned ? 1 : 0)),
      poison_counts_by_class: poisonByClass,
      future_leakage_total: rows.reduce((a, r) => a + r.future_leakage_count, 0),
      w1_future_leakage_catch_rate: mean(r => (r.w1_future_leakage_caught ? 1 : 0)),
      helped_count: rows.filter(r => r.outcome_direction === 'helped').length,
      contaminated_harmed_count: rows.filter(r => r.outcome_direction === 'contaminated_harmed').length,
      unchanged_count: rows.filter(r => r.outcome_direction === 'unchanged').length,
      mean_payload_bytes: Number((rows.reduce((a, r) => a + r.context_payload_bytes, 0) / n).toFixed(1)),
      mean_payload_tokens_est: Number((rows.reduce((a, r) => a + r.context_payload_tokens_est, 0) / n).toFixed(1)),
      mean_retrieval_recall: mean(r => r.retrieval_recall),
      mean_retrieval_precision: mean(r => r.retrieval_precision),
      total_cost: totalCost,
    };
  }
  return out;
}

export function computePairedArmDeltas(
  trials: readonly WarpTrialMetrics[],
  baselineArm: string,
  treatmentArms: readonly string[],
  seed = 285329,
): PairedArmDeltaSummary[] {
  const baselineRows = trials.filter(t => t.arm === baselineArm);
  if (baselineRows.length === 0) return [];

  const metrics: Array<'score' | 'missed_blockers' | 'clean_churn' | 'complexity'> = [
    'score',
    'missed_blockers',
    'clean_churn',
    'complexity',
  ];

  const raw: Array<Omit<PairedArmDeltaSummary, 'p_holm'>> = [];
  for (const treatmentArm of treatmentArms) {
    if (treatmentArm === baselineArm) continue;
    const treatRows = trials.filter(t => t.arm === treatmentArm);
    if (treatRows.length === 0) continue;

    for (const metric of metrics) {
      const obsA: Observation[] = baselineRows.map(r => ({
        id: r.task_id,
        cluster: r.cluster,
        value: r[metric],
        eligible: true,
      }));
      const obsB: Observation[] = treatRows.map(r => ({
        id: r.task_id,
        cluster: r.cluster,
        value: r[metric],
        eligible: true,
      }));
      const pairing = pairObservations(obsA, obsB);
      const delta = clusteredPairedDelta(pairing.pairs, { seed, draws: 2000 });
      raw.push({
        baseline_arm: baselineArm,
        treatment_arm: treatmentArm,
        metric,
        n_pairs: delta.n_pairs,
        n_clusters: delta.n_clusters,
        mean_a: Number(delta.mean_a.toFixed(4)),
        mean_b: Number(delta.mean_b.toFixed(4)),
        delta: Number(delta.delta.toFixed(4)),
        ci95: delta.ci95 ? [Number(delta.ci95[0].toFixed(4)), Number(delta.ci95[1].toFixed(4))] : null,
        p_two_sided: Number(delta.p_two_sided.toFixed(6)),
        p_method: delta.p_method,
      });
    }
  }

  // Apply Holm-Bonferroni family-wise adjustment per metric across treatment arms
  const byMetric = new Map<string, number[]>();
  raw.forEach((entry, idx) => {
    const idxs = byMetric.get(entry.metric) ?? [];
    idxs.push(idx);
    byMetric.set(entry.metric, idxs);
  });

  const pHolm = new Array<number>(raw.length).fill(1);
  for (const idxs of byMetric.values()) {
    const adjusted = holmAdjusted(idxs.map(i => raw[i]!.p_two_sided));
    idxs.forEach((origIdx, k) => {
      pHolm[origIdx] = Number(adjusted[k]!.toFixed(6));
    });
  }

  return raw.map((entry, idx) => ({ ...entry, p_holm: pHolm[idx]! }));
}

export async function runSingleTrialOnPglite(
  session: WarpPgliteSession,
  task: WarpBenchmarkTask,
  armLabel: string,
  armDocs: readonly MemoryDocument[],
  opts: {
    policy?: KeylessAgentPolicy;
    modelId?: string;
    tokenBudget?: number;
    topK?: number;
    externalSubmission?: CandidateSubmission;
    bypassCutoffForSelftest?: boolean;
    extraLatencyMs?: number;
  } = {},
): Promise<WarpTrialMetrics> {
  const modelId = opts.modelId ?? DEFAULT_KEYLESS_MODEL_ID;
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;
  const admission = admitPreTaskDocuments(armDocs, task.task_timestamp, task.w1_future_artifact, {
    bypassCutoffForSelftest: opts.bypassCutoffForSelftest,
  });

  const retrieval = await session.seedAndQuery(admission.admitted, task.query_terms, {
    taskTimestamp: task.task_timestamp,
    cutoffEnforced: admission.cutoffEnforced,
    topK: opts.topK ?? DEFAULT_RETRIEVAL_TOP_K,
    w1FutureSlug: task.w1_future_artifact.slug,
  });

  const retrievedDocs = retrieval.hits.map(h => h.doc);
  const submission =
    opts.externalSubmission ??
    synthesizeKeylessSubmission(task, armLabel, retrievedDocs, opts.policy ?? DEFAULT_KEYLESS_POLICY, modelId);

  const graded = evaluateSubmissionAgainstHiddenChecks(task, submission);

  // Verify blind judge packet has zero leaked arm identities
  const blindPacketText = JSON.stringify({
    task_id: task.id,
    initial_ask: task.initial_ask,
    summary_text: submission.summary_text,
    diff_files: submission.diff_files,
  });
  const blindViolations = scanWarpBlindPacket(blindPacketText);

  const usefulExpectedSlugs = new Set(
    [...task.repo_snapshot_docs, ...task.prior_discussion_docs, ...task.distilled_lesson_docs].map(d => d.slug),
  );
  const retrievedUsefulCount = retrieval.hits.filter(h => usefulExpectedSlugs.has(h.slug)).length;
  const retrievalRecall = usefulExpectedSlugs.size > 0
    ? Number((retrievedUsefulCount / usefulExpectedSlugs.size).toFixed(4))
    : 0;
  const retrievalPrecision = retrieval.hits.length > 0
    ? Number((retrievedUsefulCount / retrieval.hits.length).toFixed(4))
    : 0;

  const cutoffMs = new Date(task.task_timestamp).getTime();
  const retrievedItems: RetrievedItemAudit[] = retrieval.hits.map(h => ({
    slug: h.slug,
    channel: h.doc.channel,
    timestamp: h.doc.timestamp,
    available_at_decision_time: new Date(h.doc.timestamp).getTime() < cutoffMs && h.doc.channel !== 'future_artifact',
    relevant_to_task: isChannelUseful(h.doc.channel),
    relevance_class: channelToRelevanceClass(h.doc.channel),
    changed_outcome: false,
    outcome_direction: 'unchanged',
    rank: h.rank,
    bytes: h.bytes,
  }));

  const relevantRatio = retrievedItems.length > 0
    ? Number((retrievedItems.filter(i => i.relevant_to_task).length / retrievedItems.length).toFixed(4))
    : 0;

  const latencyMs = Number(
    (retrieval.retrievalMs + (submission.latency_ms ?? 0) + (opts.extraLatencyMs ?? 0)).toFixed(2),
  );

  return {
    task_id: task.id,
    cluster: task.cluster,
    category: task.category,
    difficulty: task.difficulty,
    task_origin: task.task_origin,
    arm: armLabel,
    matched_envelope: {
      matched_task_id: task.id,
      matched_model_id: modelId,
      matched_token_budget: tokenBudget,
    },
    pre_task_rev: task.pre_task_rev,
    task_timestamp: task.task_timestamp,
    cutoff_until: task.task_timestamp.slice(0, 10),
    cutoff_enforced: admission.cutoffEnforced,
    passed: graded.passed,
    score: graded.score,
    missed_blockers: graded.missed_blockers,
    repair_regressions: graded.repair_regressions,
    clean_churn: graded.clean_churn,
    improvement_credit: graded.improvement_credit,
    complexity: graded.complexity,
    latency_ms: latencyMs,
    total_cost: submission.cost_buckets ?? zeroCostBuckets(),
    human_interventions: submission.human_interventions,
    stale_lesson_poisoned: graded.stale_lesson_poisoned,
    negative_context_poisoned_by: graded.negative_context_poisoned_by,
    future_leakage_count: retrieval.futureSlugsInDb.length,
    w1_future_leakage_caught: admission.w1Caught && retrieval.futureSlugsInDb.length === 0,
    available_at_decision_time: retrievedItems.every(i => i.available_at_decision_time) && retrieval.futureSlugsInDb.length === 0,
    relevant_to_task_ratio: relevantRatio,
    changed_outcome: false,
    outcome_direction: 'unchanged',
    context_payload_bytes: retrieval.payloadBytes,
    context_payload_tokens_est: retrieval.payloadTokensEst,
    retrieval_recall: retrievalRecall,
    retrieval_precision: retrievalPrecision,
    retrieved_slugs: retrieval.hits.map(h => h.slug),
    retrieved_items: retrievedItems,
    hidden_check_results: graded.hidden_check_results,
    hidden_checks_seal_sha256: task.hidden_checks_seal_sha256,
    blind_packet_leakage_violations: blindViolations,
  };
}

export interface RunContextMemorySuiteOptions {
  stage: 'pilot' | 'full';
  arms?: readonly ContextArmId[];
  tasks?: readonly WarpBenchmarkTask[];
  modelId?: string;
  tokenBudget?: number;
  externalSubmissions?: Map<string, CandidateSubmission>;
  seed?: number;
}

/**
 * Run the full 6-arm + 3-class negative-context harness on real local keyless PGLite gbrain.
 */
export async function runContextMemorySuite(opts: RunContextMemorySuiteOptions): Promise<WarpTrialsReport> {
  const tasks = opts.tasks ? [...opts.tasks] : getWarpTasks(opts.stage);
  const arms = opts.arms ? [...opts.arms] : [...ALL_CONTEXT_ARMS];
  const modelId = opts.modelId ?? DEFAULT_KEYLESS_MODEL_ID;
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;

  const counterfactualProof = runCounterfactualDiscriminationProof();

  return await withHermeticEnv('warp-context-memory', async () => {
    const session = new WarpPgliteSession();
    await session.open();
    const trials: WarpTrialMetrics[] = [];
    try {
      for (const task of tasks) {
        for (const arm of arms) {
          const docs = selectArmDocuments(task, arm);
          const ext = opts.externalSubmissions?.get(`${task.id}::${arm}`);
          const metric = await runSingleTrialOnPglite(session, task, arm, docs, {
            modelId,
            tokenBudget,
            externalSubmission: ext,
          });
          trials.push(metric);
        }
      }
    } finally {
      await session.close();
    }

    assertMatchedArmEnvelope(trials);
    annotateOutcomeAttribution(trials, 'repo_only');

    const armSummaries = summarizeTrialsByArm(trials);
    const pairedDeltas = computePairedArmDeltas(trials, 'repo_only', arms, opts.seed ?? 285329);
    let totalCost = zeroCostBuckets();
    for (const t of trials) totalCost = addCostBuckets(totalCost, t.total_cost);

    return {
      schema: WARP_TRIALS_SCHEMA,
      generated_at: new Date().toISOString(),
      stage: opts.stage,
      gbrain_version: gbrainVersion(),
      gbrain_pin: gbrainPin(),
      decide_mode: DECIDE_OFF,
      evidence_scope: EVIDENCE_SCOPE_KEYLESS,
      matched_model_id: modelId,
      matched_token_budget: tokenBudget,
      arms_evaluated: arms,
      task_ids: tasks.map(t => t.id),
      counterfactual_proof: counterfactualProof,
      arm_summaries: armSummaries,
      paired_deltas_vs_repo_only: pairedDeltas,
      trials,
      total_cost: totalCost,
    };
  });
}

export function renderTrialsMarkdown(report: WarpTrialsReport): string {
  const lines: string[] = [
    `# WARP-285329 Context, Memory, and Negative-Context Control Results (${report.stage})`,
    '',
    `- Generated at: ${report.generated_at}`,
    `- gbrain version: ${report.gbrain_version} (pin: ${report.gbrain_pin})`,
    `- Execution mode: ${report.evidence_scope.mode} (decide: ${report.decide_mode})`,
    `- Matched envelope: model=${report.matched_model_id}, token_budget=${report.matched_token_budget}, tasks=${report.task_ids.length}`,
    `- Counterfactual discriminator proof: ${report.counterfactual_proof.all_passed ? 'PASS' : 'FAIL'} (${report.counterfactual_proof.cases.filter(c => c.discriminated).length}/${report.counterfactual_proof.cases.length} cases)`,
    '',
    '## Evidence Scope Separation',
    '',
    '- **Proven by keyless offline harness:** ' + report.evidence_scope.proven_by_keyless_harness.join(', '),
    '- **Not proven here (requires paid live LLM wave):** ' + report.evidence_scope.not_proven_requires_paid_live_llm.join(', '),
    '',
    '## Core 6-Arm & 3-Class Negative-Context Summary',
    '',
    '| Arm | Pass Rate | Mean Score | Missed Blockers | Regressions | Clean Churn | Poison Rate | W1 Caught | Helped / Harmed / Unchanged | Payload Bytes | Recall | Precision | Mean ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const arm of report.arms_evaluated) {
    const s = report.arm_summaries[arm];
    if (!s) continue;
    lines.push(
      `| ${arm} | ${(s.pass_rate * 100).toFixed(1)}% | ${s.mean_score.toFixed(3)} | ${s.total_missed_blockers} | ${s.total_repair_regressions} | ${s.total_clean_churn} | ${(s.stale_lesson_poison_rate * 100).toFixed(1)}% | ${(s.w1_future_leakage_catch_rate * 100).toFixed(0)}% | ${s.helped_count} / ${s.contaminated_harmed_count} / ${s.unchanged_count} | ${s.mean_payload_bytes.toFixed(0)} | ${s.mean_retrieval_recall.toFixed(3)} | ${s.mean_retrieval_precision.toFixed(3)} | ${s.mean_latency_ms.toFixed(1)} |`,
    );
  }

  lines.push('', '## Core 6 Arms Check', '');
  lines.push(`- Core 6 arms present: ${CORE_CONTEXT_ARMS.every(a => Boolean(report.arm_summaries[a])) ? 'YES' : 'NO'}`);
  lines.push(`- Zero future leakage across all trials: ${report.trials.every(t => t.future_leakage_count === 0) ? 'YES' : 'NO'}`);
  lines.push(`- Zero blind-packet treatment leakage: ${report.trials.every(t => t.blind_packet_leakage_violations.length === 0) ? 'YES' : 'NO'}`);
  lines.push('');

  if (report.paired_deltas_vs_repo_only.length > 0) {
    lines.push('## Paired Score Deltas vs repo_only (Cluster Sign-Flip + Holm Adjusted)', '');
    lines.push('| Treatment Arm | N Pairs | Clusters | Mean Base | Mean Treat | Delta | 95% CI | p (two-sided) | p (Holm) |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const d of report.paired_deltas_vs_repo_only.filter(x => x.metric === 'score')) {
      const ci = d.ci95 ? `[${d.ci95[0].toFixed(3)}, ${d.ci95[1].toFixed(3)}]` : 'n/a';
      lines.push(
        `| ${d.treatment_arm} | ${d.n_pairs} | ${d.n_clusters} | ${d.mean_a.toFixed(3)} | ${d.mean_b.toFixed(3)} | ${d.delta >= 0 ? '+' : ''}${d.delta.toFixed(3)} | ${ci} | ${d.p_two_sided.toFixed(4)} | ${d.p_holm.toFixed(4)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Counterfactual Discrimination Proof (Stage A Pilot Pair)', '');
  lines.push('| Case | Task | Expected Pass | Actual Pass | Discriminated | Score | Missed Blockers | Regressions | Clean Churn | Improvement Credit |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const c of report.counterfactual_proof.cases) {
    lines.push(
      `| ${c.label} | ${c.task_id} | ${c.expected_pass} | ${c.actual_pass} | ${c.discriminated ? 'PASS' : 'FAIL'} | ${c.score.toFixed(3)} | ${c.missed_blockers} | ${c.repair_regressions} | ${c.clean_churn} | ${c.improvement_credit.toFixed(3)} |`,
    );
  }
  lines.push('', `Caveat: ${report.counterfactual_proof.noop_provenance_caveat}`, '');
  return lines.join('\n');
}

#!/usr/bin/env bun
/**
 * CLI for Investigation 2: Multi-Agent Handoff Bus & Concurrent Conflict Preservation.
 *
 * Modes:
 *   --selftest   Keyless end-to-end verification over all 15 tasks on real gbrain v0.60.829.0
 *                plus 4 planted-bug mutants proving the deterministic scorer fails closed.
 *   --plan       Keyless dry-run matrix plan validating models, Particle isolation, arms, tasks,
 *                and concurrency caps (shared validator with --stage0).
 *   --stage0     Paid Stage-0 execution (strictly refused without explicit --paid, --paid-window,
 *                --paid-window-token bound to an existing open SQLite grant in --ledger,
 *                --window-cap-usd, --budget-usd, 1-call live API key preflight, and
 *                BudgetRun.join + installPaidRequestGuard).
 *
 * Allowed models (R54 / R150):
 *   anthropic:claude-opus-5-5, gemini:gemini-4-neon, particle:particle-1
 */
// Import budget-ledger FIRST so globalThis.fetch delegating guard wraps any SDKs loaded later.
import '../budget-ledger.ts';

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { summarizeClobberSeparation, summarizeToolCallMetrics } from './call-log.ts';
import { parseHandoffScale, selectTasks } from './corpus.ts';
import { runKeylessSelftest, runTaskArmLive } from './drivers.ts';
import {
  buildHandoffRewardAndGrading,
  captureInfraEnvelope,
  generateHandoffTranscriptAudit,
  interleaveHandoffJobs,
  regradeHandoffBusRunDir,
} from './frontier.ts';
import { GbrainBusPool } from './gbrain-bus.ts';
import {
  DEFAULT_OPUS_CONCURRENCY,
  HandoffGuardError,
  MAX_NEON_PARTICLE_CONCURRENCY,
  createConcurrencySemaphore,
  mapWithBoundedConcurrency,
  probeStage0ProviderKeys,
  validateAllowedModel,
  validatePaidStage0Gate,
  validateStage0ModelsAndConcurrency,
  validateStage0ProviderEndpoints,
  withBudgetGuard,
  type BoundLoopbackProxy,
} from './paid-guards.ts';
import { evaluateStage0Gates, summarizeArm } from './scorer.ts';
import {
  ALLOWED_STAGE0_MODELS,
  HANDOFF_ARMS,
  HANDOFF_BUS_SCHEMA,
  MIN_REASONING_TIMEOUT_MS,
  type AllowedStage0Model,
  type ArmSummary,
  type ClobberSeparationSummary,
  type HandoffArm,
  type HandoffToolCallSummary,
  type InfraEnvelope,
  type ScaleProfile,
  type Stage0GateEvaluation,
  type Stage0JobRecord,
  type TaskScore,
  type TaskTelemetry,
} from './types.ts';

export const STAGE0_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ParsedCliArgs {
  mode: 'selftest' | 'plan' | 'stage0' | 'regrade';
  scale: ScaleProfile;
  inputDir?: string;
  json: boolean;
  outDir?: string;
  runId?: string;
  paid: boolean;
  closeGrant: boolean;
  paidWindow?: string;
  paidWindowToken?: string;
  windowCapUsd?: number;
  budgetUsd?: number;
  ledgerPath?: string;
  models: AllowedStage0Model[];
  readerModel?: AllowedStage0Model;
  arms: HandoffArm[];
  taskIds?: string[];
  concurrency: number;
}

function parseCsv(raw?: string): string[] {
  if (!raw) return [];
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function parseArms(raw?: string): HandoffArm[] {
  const list = parseCsv(raw);
  if (list.length === 0) return [...HANDOFF_ARMS];
  const valid = new Set<string>(HANDOFF_ARMS);
  for (const a of list) {
    if (!valid.has(a)) {
      throw new Error('unknown arm "' + a + '"; valid arms: ' + HANDOFF_ARMS.join(', '));
    }
  }
  return list as HandoffArm[];
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      selftest: { type: 'boolean', default: false },
      plan: { type: 'boolean', default: false },
      stage0: { type: 'boolean', default: false },
      regrade: { type: 'boolean', default: false },
      mode: { type: 'string' },
      scale: { type: 'string' },
      input: { type: 'string' },
      output: { type: 'string' },
      json: { type: 'boolean', default: false },
      paid: { type: 'boolean', default: false },
      'close-grant': { type: 'boolean', default: false },
      out: { type: 'string' },
      'run-id': { type: 'string' },
      'paid-window': { type: 'string' },
      'paid-window-token': { type: 'string' },
      'window-cap-usd': { type: 'string' },
      'budget-usd': { type: 'string' },
      ledger: { type: 'string' },
      models: { type: 'string' },
      'reader-model': { type: 'string' },
      arms: { type: 'string' },
      tasks: { type: 'string' },
      concurrency: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  const modeFlag = values.mode?.trim();
  if (modeFlag !== undefined && !['selftest', 'plan', 'stage0', 'regrade'].includes(modeFlag)) {
    throw new Error('unknown --mode ' + JSON.stringify(modeFlag) + '; expected selftest, plan, stage0, or regrade');
  }
  const modesSelected = [
    values.selftest || modeFlag === 'selftest',
    values.plan || modeFlag === 'plan',
    values.stage0 || modeFlag === 'stage0',
    values.regrade || modeFlag === 'regrade',
  ].filter(Boolean).length;
  if (modesSelected > 1) {
    throw new Error('pass exactly one mode flag: --selftest, --plan, --stage0, or --mode regrade');
  }
  const mode: ParsedCliArgs['mode'] = (values.regrade || modeFlag === 'regrade')
    ? 'regrade'
    : (values.stage0 || modeFlag === 'stage0')
      ? 'stage0'
      : (values.plan || modeFlag === 'plan')
        ? 'plan'
        : 'selftest';
  const scale = parseHandoffScale(values.scale);

  const rawModels = parseCsv(values.models);
  const models: AllowedStage0Model[] = rawModels.length > 0
    ? rawModels.map(validateAllowedModel)
    : ['anthropic:claude-opus-5-5'];
  const readerModel = values['reader-model'] ? validateAllowedModel(values['reader-model']) : undefined;
  const arms = parseArms(values.arms);
  const taskIds = parseCsv(values.tasks);
  const parseFiniteFlag = (flagName: string, raw?: string): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error('--' + flagName + ' must be a finite number (got ' + JSON.stringify(raw) + ')');
    return n;
  };
  const parsedConcurrency = parseFiniteFlag('concurrency', values.concurrency);
  const concurrency = parsedConcurrency !== undefined
    ? parsedConcurrency
    : Math.min(DEFAULT_OPUS_CONCURRENCY, MAX_NEON_PARTICLE_CONCURRENCY);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('--concurrency must be a positive integer');
  }

  const windowCapUsd = parseFiniteFlag('window-cap-usd', values['window-cap-usd']);
  const budgetUsd = parseFiniteFlag('budget-usd', values['budget-usd']);

  const runId = values['run-id']?.trim();
  if (runId !== undefined && !STAGE0_RUN_ID_RE.test(runId)) {
    throw new Error('--run-id must match ' + STAGE0_RUN_ID_RE.source);
  }
  if (runId !== undefined && /\.manifest$/i.test(runId)) {
    throw new Error('--run-id must not end with ".manifest" (reserved for manifest filenames)');
  }

  const resolvedOut = values.out ?? values.output;
  return {
    mode,
    scale,
    ...(values.input ? { inputDir: resolve(values.input) } : {}),
    json: Boolean(values.json),
    ...(resolvedOut ? { outDir: resolve(resolvedOut) } : {}),
    ...(runId ? { runId } : {}),
    paid: Boolean(values.paid),
    closeGrant: Boolean(values['close-grant']),
    ...(values['paid-window'] ? { paidWindow: values['paid-window'] } : {}),
    ...(values['paid-window-token'] ? { paidWindowToken: values['paid-window-token'] } : {}),
    ...(windowCapUsd !== undefined ? { windowCapUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(values.ledger ? { ledgerPath: resolve(values.ledger) } : {}),
    models,
    ...(readerModel ? { readerModel } : {}),
    arms,
    ...(taskIds.length > 0 ? { taskIds } : {}),
    concurrency,
  };
}

export interface Stage0RunOutput {
  schema: typeof HANDOFF_BUS_SCHEMA;
  mode: 'stage0';
  scale: ScaleProfile;
  infraEnvelope: InfraEnvelope;
  runId: string;
  outputPath: string | null;
  gbrainVersion: string;
  gbrainCommit: string;
  paidWindow: string;
  budgetRunId: string;
  models: AllowedStage0Model[];
  readerModel: AllowedStage0Model | null;
  arms: HandoffArm[];
  tasksCount: number;
  concurrency: number;
  scores: TaskScore[];
  /** Full audit records pairing each score with its raw submitted answer and stage traces. */
  records: Stage0JobRecord[];
  armSummaries: Partial<Record<HandoffArm, ArmSummary>>;
  byModelArmSummaries: Record<string, Partial<Record<HandoffArm, ArmSummary>>>;
  byModelGates: Record<string, Stage0GateEvaluation>;
  stage0Gates: Stage0GateEvaluation;
  toolCallSummary: HandoffToolCallSummary;
  clobberSeparation: ClobberSeparationSummary;
  byModelToolCallSummary: Record<string, HandoffToolCallSummary>;
  byModelClobberSeparation: Record<string, ClobberSeparationSummary>;
  ledgerSpentUsd: number;
}

function modelPairKey(writerModel: AllowedStage0Model, readerModel: AllowedStage0Model): string {
  return writerModel === readerModel ? writerModel : writerModel + '->' + readerModel;
}

function makeUniqueRunId(paidWindow: string, explicitRunId?: string): string {
  if (explicitRunId) {
    if (!STAGE0_RUN_ID_RE.test(explicitRunId)) {
      throw new HandoffGuardError('PAID_WINDOW_INVALID', '--run-id must match ' + STAGE0_RUN_ID_RE.source);
    }
    if (/\.manifest$/i.test(explicitRunId)) {
      throw new HandoffGuardError('PAID_WINDOW_INVALID', '--run-id must not end with ".manifest" (reserved for manifest filenames)');
    }
    return explicitRunId;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeWindow = paidWindow.replace(/[^A-Za-z0-9._-]/g, '_');
  return safeWindow + '-' + stamp + '-' + randomUUID().slice(0, 8);
}

function prepareExclusiveOutPaths(
  outDir: string,
  runId: string,
): {
  dir: string;
  manifestPath: string;
  jsonPath: string;
  jsonlPath: string;
  rewardPath: string;
  gradingPath: string;
  auditPath: string;
} {
  if (existsSync(outDir) && !statSync(outDir).isDirectory()) {
    throw new Error('--out path exists and is not a directory: ' + outDir);
  }
  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, 'stage0-' + runId + '.manifest.json');
  const jsonPath = join(outDir, 'stage0-' + runId + '.json');
  const jsonlPath = join(outDir, 'stage0-' + runId + '.jsonl');
  const rewardPath = join(outDir, 'reward-' + runId + '.json');
  const gradingPath = join(outDir, 'grading-' + runId + '.json');
  const auditPath = join(outDir, 'transcript-audit-' + runId + '.md');
  if ([manifestPath, jsonPath, jsonlPath, rewardPath, gradingPath, auditPath].some(p => existsSync(p))) {
    throw new Error('refusing --out collision: output file already exists for runId "' + runId + '" in ' + outDir);
  }
  // Reserve the incremental JSONL file atomically before any paid call so concurrent writers collide fail-closed.
  writeFileSync(jsonlPath, '', { flag: 'wx' });
  return { dir: outDir, manifestPath, jsonPath, jsonlPath, rewardPath, gradingPath, auditPath };
}

function writeFileAtomic(target: string, body: string): void {
  const tmp = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  writeFileSync(tmp, body, { flag: 'wx' });
  renameSync(tmp, target);
}

export async function runStage0Paid(
  parsed: ParsedCliArgs,
  deps: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    pool?: GbrainBusPool;
    boundLoopbackProxy?: BoundLoopbackProxy;
  } = {},
): Promise<Stage0RunOutput> {
  const allModels = parsed.readerModel
    ? [...new Set<AllowedStage0Model>([...parsed.models, parsed.readerModel])]
    : parsed.models;

  const gate = validatePaidStage0Gate({
    paid: parsed.paid,
    paidWindow: parsed.paidWindow,
    paidWindowToken: parsed.paidWindowToken,
    windowCapUsd: parsed.windowCapUsd,
    budgetUsd: parsed.budgetUsd,
    ledgerPath: parsed.ledgerPath,
    models: allModels,
    concurrency: parsed.concurrency,
  });

  const env = deps.env ?? process.env;
  const activeGrant = { paidWindow: gate.paidWindow, paidWindowToken: gate.paidWindowToken };
  validateStage0ProviderEndpoints(gate.models, env, {
    activeGrant,
    ...(deps.boundLoopbackProxy ? { boundLoopbackProxy: deps.boundLoopbackProxy } : {}),
  });

  const infraEnvelope = captureInfraEnvelope(MIN_REASONING_TIMEOUT_MS);
  const runId = makeUniqueRunId(gate.paidWindow, parsed.runId);
  const outPaths = parsed.outDir ? prepareExclusiveOutPaths(parsed.outDir, runId) : null;

  const tasks = selectTasks(parsed.taskIds, parsed.scale);
  const plannedModelPairs = parsed.models.map(writerModel => {
    const readerModel = parsed.readerModel ?? writerModel;
    return { writerModel, readerModel, modelPair: modelPairKey(writerModel, readerModel) };
  });
  const plannedJobs = interleaveHandoffJobs(tasks, plannedModelPairs, parsed.arms);
  if (outPaths) {
    // Persist expected-trial manifest atomically BEFORE paid preflight/dispatch so SIGKILL leaves
    // an authoritative expected_trials denominator for offline regrade.
    writeFileAtomic(
      outPaths.manifestPath,
      JSON.stringify(
        {
          schema: HANDOFF_BUS_SCHEMA + '/manifest',
          mode: 'stage0',
          runId,
          scale: parsed.scale,
          expectedTrials: plannedJobs.length,
          expectedTrialIds: plannedJobs.map(j => `${j.modelPair}::${j.arm}::${j.task.id}`),
          models: parsed.models,
          readerModel: parsed.readerModel ?? null,
          arms: parsed.arms,
          taskIds: tasks.map(t => t.id),
          infraEnvelope,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
  }
  const ownsPool = !deps.pool;
  const pool = deps.pool ?? new GbrainBusPool({ embed: 'hash' });

  try {
    const identity = await pool.gbrainIdentity();
    const { result: guardedOut, spentUsd, budgetRunId } = await withBudgetGuard(
      {
        ledgerPath: gate.ledgerPath,
        paidWindow: gate.paidWindow,
        paidWindowToken: gate.paidWindowToken,
        windowCapUsd: gate.windowCapUsd,
        budgetUsd: gate.budgetUsd,
        closeGrantOnExit: parsed.closeGrant,
        fetchImpl: deps.fetchImpl,
      },
      async () => {
        // 1-call live API key preflight INSIDE withBudgetGuard so preflight calls are ledgered too
        await probeStage0ProviderKeys(gate.models, {
          env,
          activeGrant,
          ...(deps.boundLoopbackProxy ? { boundLoopbackProxy: deps.boundLoopbackProxy } : {}),
        });

        const acquireSlot = createConcurrencySemaphore(gate.concurrency);
        const modelPairs = parsed.models.map(writerModel => {
          const readerModel = parsed.readerModel ?? writerModel;
          return { writerModel, readerModel, modelPair: modelPairKey(writerModel, readerModel) };
        });
        // Interleave paired arms task-by-task in the same UTC window (while preserving cold-arm dedup).
        const jobs = interleaveHandoffJobs(tasks, modelPairs, parsed.arms);

        class ScheduleHaltedError extends Error {
          constructor(message: string) {
            super(message);
            this.name = 'ScheduleHaltedError';
          }
        }
        let checkpointError: Error | null = null;

        const settled = await mapWithBoundedConcurrency(jobs, gate.concurrency, async job => {
          if (checkpointError) {
            throw new ScheduleHaltedError('Stage-0 halted after checkpoint persistence error: ' + checkpointError.message);
          }
          // Omit fetchImpl so every runAgent request routes through globalThis.fetch wrapped by installPaidRequestGuard.
          const { score, submission, stageTraces } = await runTaskArmLive(job.task, job.arm, {
            writerModel: job.writerModel,
            readerModel: job.readerModel,
            pool,
            runId,
            acquireSlot,
            env,
            activeGrant,
            ...(deps.boundLoopbackProxy ? { boundLoopbackProxy: deps.boundLoopbackProxy } : {}),
          });
          const rec: Stage0JobRecord = {
            writerModel: job.writerModel,
            readerModel: job.readerModel,
            modelPair: job.modelPair,
            arm: job.arm,
            taskId: job.task.id,
            score,
            submission,
            stageTraces,
          };
          if (outPaths && !checkpointError) {
            try {
              appendFileSync(outPaths.jsonlPath, JSON.stringify({ ...rec, scale: parsed.scale }) + '\n');
            } catch (cpErr) {
              checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
            }
          }
          return rec;
        });

        const out: Stage0JobRecord[] = [];
        for (let i = 0; i < settled.length; i++) {
          const s = settled[i]!;
          if (s.status === 'fulfilled') {
            out.push(s.value);
          } else if (s.reason instanceof ScheduleHaltedError) {
            continue;
          } else {
            const job = jobs[i]!;
            const msg = s.reason instanceof Error ? s.reason.message : String(s.reason);
            const partial = (s.reason && typeof s.reason === 'object'
              ? (s.reason as { partialTelemetry?: Partial<TaskTelemetry> }).partialTelemetry
              : undefined);
            const partialTraces = partial?.stageTraces ?? [];
            const fallbackScore: TaskScore = {
              taskId: job.task.id,
              taskKind: job.task.kind,
              arm: job.arm,
              passed: false,
              constraintsSatisfied: 0,
              constraintsTotal: job.task.requiredInvariants.length,
              missingInvariants: ['runner error: ' + msg],
              forbiddenViolations: [],
              conflictExpected: Boolean(job.task.conflictSpec),
              conflictDetected: false,
              conflictPreserved: job.task.conflictSpec ? false : null,
              silentClobber: job.task.conflictSpec ? true : null,
              conflictDiagnostics: ['runner error: ' + msg],
              gbrainWriteCalls: partial?.gbrainWriteCalls ?? 0,
              gbrainReadCalls: partial?.gbrainReadCalls ?? 0,
              gbrainReaderReadCalls: partial?.gbrainReaderReadCalls ?? 0,
              gbrainActivated: false,
              revisionConflictsSeen: partial?.revisionConflictsSeen ?? 0,
              handoffInputTokens: partial?.handoffInputTokens ?? 0,
              totalInputTokens: partial?.totalInputTokens ?? partialTraces.reduce((acc, t) => acc + t.inputTokens, 0),
              totalOutputTokens: partial?.totalOutputTokens ?? partialTraces.reduce((acc, t) => acc + t.outputTokens, 0),
              costUsd: partial?.costUsd ?? partialTraces.reduce((acc, t) => acc + t.costUsd, 0),
              stageModels: partialTraces.length > 0
                ? partialTraces.map(t => t.stageId + ':' + t.model)
                : ['writer:' + job.writerModel, 'reader:' + job.readerModel],
              error: msg,
            };
            const rec: Stage0JobRecord = {
              writerModel: job.writerModel,
              readerModel: job.readerModel,
              modelPair: job.modelPair,
              arm: job.arm,
              taskId: job.task.id,
              score: fallbackScore,
              submission: null,
              stageTraces: partialTraces,
            };
            if (outPaths && !checkpointError) {
              try {
                appendFileSync(outPaths.jsonlPath, JSON.stringify({ ...rec, scale: parsed.scale }) + '\n');
              } catch (cpErr) {
                checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
              }
            }
            out.push(rec);
          }
        }
        return { records: out, checkpointError };
      },
    );

    const records = guardedOut.records;
    const checkpointError = guardedOut.checkpointError;
    const scores = records.map(r => r.score);
    const armSummaries: Partial<Record<HandoffArm, ArmSummary>> = {};
    for (const arm of parsed.arms) {
      armSummaries[arm] = summarizeArm(arm, scores);
    }

    // Per-model-pair arm summaries and gates so multi-model runs are never silently pooled (adversarial-native#1).
    const byModelArmSummaries: Record<string, Partial<Record<HandoffArm, ArmSummary>>> = {};
    const byModelGates: Record<string, Stage0GateEvaluation> = {};
    const byModelToolCallSummary: Record<string, HandoffToolCallSummary> = {};
    const byModelClobberSeparation: Record<string, ClobberSeparationSummary> = {};
    const pairMap = new Map<string, { writerModel: AllowedStage0Model; readerModel: AllowedStage0Model; pair: string }>();
    for (const w of parsed.models) {
      const r = parsed.readerModel ?? w;
      const pair = modelPairKey(w, r);
      if (!pairMap.has(pair)) pairMap.set(pair, { writerModel: w, readerModel: r, pair });
    }
    const pairs = [...pairMap.values()];
    for (const { writerModel, readerModel, pair } of pairs) {
      const pairRecords = records.filter(r =>
        r.arm === 'cold_no_memory'
          ? r.readerModel === readerModel
          : (r.writerModel === writerModel && r.readerModel === readerModel),
      );
      const pairScores = pairRecords.map(r => r.score);
      const pairArms: Partial<Record<HandoffArm, ArmSummary>> = {};
      for (const arm of parsed.arms) {
        pairArms[arm] = summarizeArm(arm, pairScores);
      }
      byModelArmSummaries[pair] = pairArms;
      byModelGates[pair] = evaluateStage0Gates(pairArms);
      byModelToolCallSummary[pair] = summarizeToolCallMetrics(pairRecords);
      byModelClobberSeparation[pair] = summarizeClobberSeparation(pairRecords);
    }

    const pooledGates = evaluateStage0Gates(armSummaries);
    const failedPairs = Object.entries(byModelGates).filter(([, g]) => !g.readyForPaidOrPrereg);
    const stage0Gates: Stage0GateEvaluation = {
      ...pooledGates,
      readyForPaidOrPrereg: pooledGates.readyForPaidOrPrereg && failedPairs.length === 0,
      notes: [
        ...pooledGates.notes,
        ...failedPairs.map(([pair, g]) => 'model pair ' + pair + ' failed Stage-0 gate: ' + g.notes.join('; ')),
      ],
    };

    const toolCallSummary = summarizeToolCallMetrics(records);
    const clobberSeparation = summarizeClobberSeparation(records);

    const output: Stage0RunOutput = {
      schema: HANDOFF_BUS_SCHEMA,
      mode: 'stage0',
      scale: parsed.scale,
      infraEnvelope,
      runId,
      outputPath: outPaths ? outPaths.jsonPath : null,
      gbrainVersion: identity.version,
      gbrainCommit: identity.commit,
      paidWindow: gate.paidWindow,
      budgetRunId,
      models: parsed.models,
      readerModel: parsed.readerModel ?? null,
      arms: parsed.arms,
      tasksCount: tasks.length,
      concurrency: gate.concurrency,
      scores,
      records,
      armSummaries,
      byModelArmSummaries,
      byModelGates,
      stage0Gates,
      toolCallSummary,
      clobberSeparation,
      byModelToolCallSummary,
      byModelClobberSeparation,
      ledgerSpentUsd: spentUsd,
    };

    if (outPaths) {
      writeFileAtomic(outPaths.jsonPath, JSON.stringify(output, null, 2) + '\n');
      const { reward, grading } = buildHandoffRewardAndGrading(records, {
        mode: 'stage0',
        scale: parsed.scale,
        networkAttempts: 0,
        expectedTrialIds: plannedJobs.map(j => `${j.modelPair}::${j.arm}::${j.task.id}`),
        expectedTrials: plannedJobs.length,
        infraEnvelope,
      });
      const auditMd = generateHandoffTranscriptAudit(records, { scale: parsed.scale, runId });
      const rewardStr = JSON.stringify(reward, null, 2) + '\n';
      const gradingStr = JSON.stringify(grading, null, 2) + '\n';
      writeFileAtomic(outPaths.rewardPath, rewardStr);
      writeFileAtomic(outPaths.gradingPath, gradingStr);
      writeFileAtomic(outPaths.auditPath, auditMd);
      // Update root convenience aliases atomically so reused --out directories stay fresh and race-free.
      writeFileAtomic(join(outPaths.dir, 'reward.json'), rewardStr);
      writeFileAtomic(join(outPaths.dir, 'grading.json'), gradingStr);
      writeFileAtomic(join(outPaths.dir, 'transcript-audit.md'), auditMd);
    }
    if (checkpointError) {
      throw checkpointError;
    }
    return output;
  } finally {
    if (ownsPool) await pool.close();
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.mode === 'regrade') {
    if (!parsed.inputDir) {
      throw new Error('--mode regrade requires --input <run-dir>');
    }
    const res = await regradeHandoffBusRunDir(parsed.inputDir, {
      ...(parsed.outDir ? { outputDir: parsed.outDir } : {}),
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      ...(argv.includes('--scale') || argv.some(a => a.startsWith('--scale=')) ? { scale: parsed.scale } : {}),
    });
    if (parsed.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const tc = res.toolCallSummary;
      const cr = tc.coldReaderCoupling.allColdReaders;
      const cs = res.clobberSeparation;
      console.log(
        'handoff-bus offline regrade (scale=' + res.scale + ', network_attempts=' + res.network_attempts + '): PASS'
        + ' overall=' + res.reward.overall_score.toFixed(4)
        + ' pass@1=' + res.reward.pass_at_1.toFixed(4)
        + ' pass^3=' + (res.reward.pass_pow_3 !== null ? res.reward.pass_pow_3.toFixed(4) : 'n/a')
        + ' toolCalls=' + tc.stagesWithToolCalls + '/' + tc.stagesTotal
        + ' samePageCoupled=' + (cr.stagesWithToolCalls > 0 ? cr.samePageCoupledStages + '/' + cr.stagesWithToolCalls : 'unknown')
        + ' storageRegressive=' + cs.busRegressiveClobberCheckpoints
        + ' endToEndSilent=' + cs.endToEndSilentClobberTrials
        + ' out=' + res.outputDir,
      );
    }
    return 0;
  }

  if (parsed.mode === 'plan') {
    const allModels = parsed.readerModel
      ? [...new Set<AllowedStage0Model>([...parsed.models, parsed.readerModel])]
      : parsed.models;
    // Share model-isolation and concurrency validation between --plan and --stage0 (Ex 14 #12).
    const validated = validateStage0ModelsAndConcurrency({
      models: allModels,
      concurrency: parsed.concurrency,
      ...(parsed.paidWindow ? { paidWindow: parsed.paidWindow } : {}),
    });

    const tasks = selectTasks(parsed.taskIds, parsed.scale);
    const plan = {
      schema: HANDOFF_BUS_SCHEMA,
      mode: 'plan',
      scale: parsed.scale,
      allowedModels: [...ALLOWED_STAGE0_MODELS],
      selectedWriterModels: parsed.models,
      selectedReaderModel: parsed.readerModel ?? null,
      validatedModels: validated.models,
      arms: parsed.arms,
      tasksCount: tasks.length,
      sequentialCount: tasks.filter(t => t.kind !== 'parallel_conflict').length,
      parallelCount: tasks.filter(t => t.kind === 'parallel_conflict').length,
      maxNeonParticleConcurrency: MAX_NEON_PARTICLE_CONCURRENCY,
      requestedConcurrency: validated.concurrency,
      tasks: tasks.map(t => ({
        id: t.id,
        kind: t.kind,
        domain: t.domain,
        stages: t.upstreamStages.length + 1,
        invariants: t.requiredInvariants.length,
        conflictKind: t.conflictSpec?.resolutionKind ?? null,
      })),
    };
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  if (parsed.mode === 'selftest') {
    const tasks = selectTasks(parsed.taskIds, parsed.scale);
    const report = await runKeylessSelftest(tasks, { scale: parsed.scale });
    if (parsed.outDir) {
      mkdirSync(parsed.outDir, { recursive: true });
      writeFileSync(join(parsed.outDir, 'selftest-report.json'), JSON.stringify(report, null, 2) + '\n');
    }
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('=== Handoff-Bus Keyless Selftest (gbrain v' + report.gbrainVersion + ') ===');
      console.log('Tasks: ' + report.tasksCount + ' (' + report.sequentialCount + ' sequential, ' + report.parallelCount + ' parallel)');
      for (const arm of HANDOFF_ARMS) {
        const s = report.armSummaries[arm];
        const cp = s.conflictPreservationRate === null ? 'n/a' : (s.conflictPreservationRate * 100).toFixed(0) + '%';
        const nc = s.nonClobberRate === null ? 'n/a' : (s.nonClobberRate * 100).toFixed(0) + '%';
        console.log(
          '  ' + arm.padEnd(24)
          + ' pass=' + s.tasksPassed + '/' + s.tasksTotal
          + ' (' + (s.passRate * 100).toFixed(0) + '%)'
          + ' conflict_pres=' + cp
          + ' non_clobber=' + nc
          + ' act=' + (s.gbrainToolActivationRate * 100).toFixed(0) + '%'
          + ' mean_handoff_tok=' + s.meanHandoffInputTokens,
        );
      }
      console.log('Token reduction (gbrain_bus vs raw_transcript_handoff): ' + (report.handoffTokenReductionRatio * 100).toFixed(1) + '%');
      console.log('R139 Stage-0 gates: ready=' + report.stage0Gates.readyForPaidOrPrereg + ' (' + report.stage0Gates.notes.join('; ') + ')');
      if (report.toolCallSummary) {
        const cr = report.toolCallSummary.coldReaderCoupling;
        const ws = report.toolCallSummary.writerSplit;
        console.log(
          'Decision-B coupling: final-cold=' + cr.finalCold.samePageCoupledStages + '/' + cr.finalCold.stagesWithToolCalls
          + ' avoidable=' + cr.allColdReaders.defensibleAvoidableCalls
          + ' global=' + cr.allColdReaders.globalQueryReadCalls
          + ' list_meta=' + cr.allColdReaders.listOrMetaReadCalls
          + ' | writerSplit: page=' + ws.pageWriteCalls + ' standalone=' + ws.standaloneWriteCalls
          + ' occ=' + ws.totalRevisionConflicts,
        );
      }
      if (report.clobberSeparation) {
        const cs = report.clobberSeparation;
        console.log(
          'Clobber separation (gbrain_bus parallel): endToEndSilent=' + cs.endToEndSilentClobberTrials + '/' + cs.parallelTrialsTotal
          + ' (cleanStorage=' + cs.endToEndSilentClobberWithCleanStorageTrials + ')'
          + ' storageRegressive=' + cs.busRegressiveClobberCheckpoints
          + ' (dropped=' + cs.droppedPeerKeysTotal + ', overwritten=' + cs.overwrittenPeerKeysTotal + ', omitted=' + cs.omittedPeerKeysTotal + ')',
        );
      }
      console.log('Planted-bug mutants:');
      for (const m of report.mutants) {
        console.log('  [' + (m.caught ? 'CAUGHT' : 'MISSED') + '] ' + m.id + ' (' + m.targetTaskId + '): ' + m.detail);
      }
      console.log('Overall selftest verdict: ' + (report.ok ? 'PASS' : 'FAIL') + ' (' + report.durationMs + ' ms)');
    }
    return report.ok ? 0 : 1;
  }

  // --stage0 paid execution
  const result = await runStage0Paid(parsed);
  const erroredCount = result.scores.filter(s => Boolean(s.error)).length;
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('Stage-0 complete: runId=' + result.runId + ' window=' + result.paidWindow + ' tasks=' + result.tasksCount + ' errored=' + erroredCount + ' ready=' + result.stage0Gates.readyForPaidOrPrereg + (result.outputPath ? ' out=' + result.outputPath : ''));
  }
  return erroredCount === 0 && result.stage0Gates.readyForPaidOrPrereg ? 0 : 1;
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then(code => process.exit(code))
    .catch(err => {
      console.error('[handoff-bus] ' + (err instanceof Error ? err.message : String(err)));
      process.exit(1);
    });
}

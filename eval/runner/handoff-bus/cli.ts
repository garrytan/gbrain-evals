#!/usr/bin/env bun
/**
 * CLI for Investigation 2: Multi-Agent Handoff Bus & Concurrent Conflict Preservation.
 *
 * Modes:
 *   --selftest   Keyless end-to-end verification over all 15 tasks on real gbrain v0.60.829.0
 *                plus 4 planted-bug mutants proving the deterministic scorer fails closed.
 *   --plan       Keyless dry-run matrix plan validating models, arms, tasks, and concurrency caps.
 *   --stage0     Paid Stage-0 execution (strictly refused without explicit --paid, --paid-window,
 *                --paid-window-token, --window-cap-usd, --budget-usd, 1-call live API key preflight,
 *                and BudgetRun + installPaidRequestGuard).
 *
 * Allowed models (R54 / R150):
 *   anthropic:claude-opus-5-5, gemini:gemini-4-neon, particle:particle-1
 */
// Import budget-ledger FIRST so globalThis.fetch delegating guard wraps any SDKs loaded later.
import '../budget-ledger.ts';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { selectTasks } from './corpus.ts';
import { runKeylessSelftest, runTaskArmLive } from './drivers.ts';
import { GbrainBusPool } from './gbrain-bus.ts';
import {
  DEFAULT_OPUS_CONCURRENCY,
  MAX_NEON_PARTICLE_CONCURRENCY,
  createConcurrencySemaphore,
  mapWithBoundedConcurrency,
  probeStage0ProviderKeys,
  validateAllowedModel,
  validatePaidStage0Gate,
  withBudgetGuard,
} from './paid-guards.ts';
import { evaluateStage0Gates, summarizeArm } from './scorer.ts';
import {
  ALLOWED_STAGE0_MODELS,
  HANDOFF_ARMS,
  HANDOFF_BUS_SCHEMA,
  type AllowedStage0Model,
  type ArmSummary,
  type HandoffArm,
  type Stage0GateEvaluation,
  type TaskScore,
} from './types.ts';

export interface ParsedCliArgs {
  mode: 'selftest' | 'plan' | 'stage0';
  json: boolean;
  outDir?: string;
  paid: boolean;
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
      json: { type: 'boolean', default: false },
      paid: { type: 'boolean', default: false },
      out: { type: 'string' },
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

  const modesSelected = [values.selftest, values.plan, values.stage0].filter(Boolean).length;
  if (modesSelected > 1) {
    throw new Error('pass exactly one mode flag: --selftest, --plan, or --stage0');
  }
  const mode: ParsedCliArgs['mode'] = values.stage0
    ? 'stage0'
    : values.plan
      ? 'plan'
      : 'selftest';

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

  return {
    mode,
    json: Boolean(values.json),
    ...(values.out ? { outDir: resolve(values.out) } : {}),
    paid: Boolean(values.paid),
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
  armSummaries: Partial<Record<HandoffArm, ArmSummary>>;
  stage0Gates: Stage0GateEvaluation;
  ledgerSpentUsd: number;
}

export async function runStage0Paid(
  parsed: ParsedCliArgs,
  deps: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    pool?: GbrainBusPool;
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
    models: allModels,
    concurrency: parsed.concurrency,
  });

  const tasks = selectTasks(parsed.taskIds);
  const ledgerPath = parsed.ledgerPath ?? resolve('.budget', 'handoff-bus-' + gate.paidWindow + '.sqlite');
  const ownsPool = !deps.pool;
  const pool = deps.pool ?? new GbrainBusPool({ embed: 'hash' });

  try {
    const identity = await pool.gbrainIdentity();
    const { result: scores, spentUsd, budgetRunId } = await withBudgetGuard(
      {
        ledgerPath,
        windowCapUsd: gate.windowCapUsd,
        budgetUsd: gate.budgetUsd,
        runnerName: 'handoff-bus-stage0:' + gate.paidWindow,
        fetchImpl: deps.fetchImpl,
      },
      async () => {
        // 1-call live API key preflight INSIDE withBudgetGuard so preflight calls are ledgered too
        await probeStage0ProviderKeys(gate.models, { env: deps.env });

        const acquireSlot = createConcurrencySemaphore(gate.concurrency);
        const jobs: Array<{ writerModel: AllowedStage0Model; readerModel: AllowedStage0Model; arm: HandoffArm; task: (typeof tasks)[number] }> = [];
        for (const writerModel of parsed.models) {
          const readerModel = parsed.readerModel ?? writerModel;
          for (const arm of parsed.arms) {
            for (const task of tasks) {
              jobs.push({ writerModel, readerModel, arm, task });
            }
          }
        }
        const settled = await mapWithBoundedConcurrency(jobs, gate.concurrency, async job => {
          // Omit fetchImpl so every runAgent request routes through globalThis.fetch wrapped by installPaidRequestGuard.
          const { score } = await runTaskArmLive(job.task, job.arm, {
            writerModel: job.writerModel,
            readerModel: job.readerModel,
            pool,
            acquireSlot,
          });
          return score;
        });

        const out: TaskScore[] = [];
        for (let i = 0; i < settled.length; i++) {
          const s = settled[i]!;
          if (s.status === 'fulfilled') {
            out.push(s.value);
          } else {
            const job = jobs[i]!;
            const msg = s.reason instanceof Error ? s.reason.message : String(s.reason);
            out.push({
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
              gbrainWriteCalls: 0,
              gbrainReadCalls: 0,
              gbrainActivated: false,
              revisionConflictsSeen: 0,
              handoffInputTokens: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              costUsd: 0,
              stageModels: ['writer:' + job.writerModel, 'reader:' + job.readerModel],
              error: msg,
            });
          }
        }
        return out;
      },
    );

    const armSummaries: Partial<Record<HandoffArm, ArmSummary>> = {};
    for (const arm of parsed.arms) {
      armSummaries[arm] = summarizeArm(arm, scores);
    }
    const stage0Gates = evaluateStage0Gates(armSummaries);

    const output: Stage0RunOutput = {
      schema: HANDOFF_BUS_SCHEMA,
      mode: 'stage0',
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
      armSummaries,
      stage0Gates,
      ledgerSpentUsd: spentUsd,
    };

    if (parsed.outDir) {
      mkdirSync(parsed.outDir, { recursive: true });
      writeFileSync(join(parsed.outDir, 'stage0-results.json'), JSON.stringify(output, null, 2) + '\n');
    }
    return output;
  } finally {
    if (ownsPool) await pool.close();
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.mode === 'plan') {
    const tasks = selectTasks(parsed.taskIds);
    const plan = {
      schema: HANDOFF_BUS_SCHEMA,
      mode: 'plan',
      allowedModels: [...ALLOWED_STAGE0_MODELS],
      selectedWriterModels: parsed.models,
      selectedReaderModel: parsed.readerModel ?? null,
      arms: parsed.arms,
      tasksCount: tasks.length,
      sequentialCount: tasks.filter(t => t.kind !== 'parallel_conflict').length,
      parallelCount: tasks.filter(t => t.kind === 'parallel_conflict').length,
      maxNeonParticleConcurrency: MAX_NEON_PARTICLE_CONCURRENCY,
      requestedConcurrency: parsed.concurrency,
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
    const tasks = selectTasks(parsed.taskIds);
    const report = await runKeylessSelftest(tasks);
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
    console.log('Stage-0 complete: window=' + result.paidWindow + ' tasks=' + result.tasksCount + ' errored=' + erroredCount + ' ready=' + result.stage0Gates.readyForPaidOrPrereg);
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

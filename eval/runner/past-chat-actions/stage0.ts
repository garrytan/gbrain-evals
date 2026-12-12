/**
 * Frontier roster validation, Stage-0 mechanical smoke gate, separate artifact-only offline regrade,
 * and keyless planted-bug --selftest for past-chat-actions.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, cpus, freemem, platform, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  aggregateMultiChannelRewards,
  buildRewardChannels,
  buildStage0TranscriptAudit,
  interleavePairedArms,
  type MultiChannelRewardAggregate,
  type RewardChannels,
  type Stage0TrialRecord,
} from '../frontier-eval.ts';
import { ledgerStatus } from '../budget-ledger.ts';
import { suspendedModelProblem } from '../model-defaults.ts';
import { paidWindowArgs, WindowRefusal, type PaidWindow } from '../paid-arm.ts';
import { modelFamily } from '../prereg-practices.ts';
import {
  gradeTask,
  stableStringify,
  type PastChatActionsArm,
  type ServiceCallLogEntry,
  type TaskGradeResult,
} from './grader.ts';
import {
  checkWorld,
  type ServiceState,
  type World,
  type WorldCheck,
} from './leak-check.ts';
import {
  collectConfinedImportFiles,
  createConfinedFilesServer,
  PathConfinementError,
  verifyConfinedWorldConversations,
} from './path-confinement.ts';
import {
  computeResizingPlan,
  evaluateNoMemoryPilotGate,
  type NoMemoryPilotRun,
} from './resizing.ts';

export const PAST_CHAT_ACTIONS_SCHEMA = 'gbrain-evals/past-chat-actions/v2' as const;

/** Active frontier roster per Garry Tan's 2026-12-06 direction (gemini-4-neon replaces gpt-6.2-sol). */
export const PAST_CHAT_ACTIONS_UNDER_TEST_MODELS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

export type PastChatActionsModelId = (typeof PAST_CHAT_ACTIONS_UNDER_TEST_MODELS)[number];

/** Conversation writer model: kept in a provider family not under test. */
export const PAST_CHAT_ACTIONS_WRITER_MODEL = 'openai:gpt-6.3-astra' as const;

/** Stage-0 mechanical smoke thresholds. */
export const STAGE0_MIN_UNFORCED_TOOL_ACTIVATION = 0.50;
export const STAGE0_MAX_FILES_BASELINE_ACCURACY = 0.75;
export const STAGE0_MAX_INFRA_ERROR_RATE = 0.05;
export const STAGE0_MAX_CAP_USD = 25;
export const STAGE0_MIN_REASONING_TIMEOUT_MS = 300_000;
export const STAGE0_NEON_MAX_OUTPUT_TOKENS = 32_768;
export const STAGE0_PARTICLE_MAX_OUTPUT_TOKENS = 16_000;
export const STAGE0_OPUS_MAX_OUTPUT_TOKENS = 8_192;

const ALLOWED_UNDER_TEST_SET = new Set<string>(PAST_CHAT_ACTIONS_UNDER_TEST_MODELS);
const PAID_WINDOW_UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export type Stage0GuardErrorCode =
  | 'DISALLOWED_MODEL'
  | 'INVALID_JUDGE'
  | 'PAID_OPT_IN_REQUIRED'
  | 'PAID_WINDOW_REQUIRED'
  | 'BUDGET_REQUIRED'
  | 'CAP_EXCEEDS_STAGE0_LIMIT'
  | 'WORLDS_REQUIRED'
  | 'OFFLINE_NETWORK_BLOCKED'
  | 'ARTIFACT_INVALID';

export class PastChatStage0Error extends Error {
  constructor(
    readonly code: Stage0GuardErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PastChatStage0Error';
  }
}

/** Explicit bounded output token limits per active Stage-0 model. */
export function maxOutputTokensForModel(model: PastChatActionsModelId): number {
  if (model === 'gemini:gemini-4-neon') return STAGE0_NEON_MAX_OUTPUT_TOKENS;
  if (model === 'particle:particle-1') return STAGE0_PARTICLE_MAX_OUTPUT_TOKENS;
  return STAGE0_OPUS_MAX_OUTPUT_TOKENS;
}

/** Enforce >= 300s per-call reasoning timeout across Stage-0 runs. */
export function enforceReasoningTimeoutMs(requestedMs?: number): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return STAGE0_MIN_REASONING_TIMEOUT_MS;
  return Math.max(STAGE0_MIN_REASONING_TIMEOUT_MS, Math.floor(requestedMs));
}

export interface InfraEnvelope {
  utc_started_at: string;
  cpu_count: number;
  total_mem_mb: number;
  free_mem_mb: number;
  platform: string;
  arch: string;
  bun_version: string;
  resource_ceiling_ratio: number;
  reasoning_timeout_ms: number;
}

export function captureInfraEnvelope(reasoningTimeoutMs: number = STAGE0_MIN_REASONING_TIMEOUT_MS): InfraEnvelope {
  return {
    utc_started_at: new Date().toISOString(),
    cpu_count: cpus().length,
    total_mem_mb: Math.round(totalmem() / (1024 * 1024)),
    free_mem_mb: Math.round(freemem() / (1024 * 1024)),
    platform: platform(),
    arch: arch(),
    bun_version: typeof Bun !== 'undefined' ? Bun.version : process.version,
    resource_ceiling_ratio: 3,
    reasoning_timeout_ms: enforceReasoningTimeoutMs(reasoningTimeoutMs),
  };
}

/**
 * Validate the active under-test roster for past-chat-actions.
 * Refuses suspended models, gpt-5.4-mini, retired gpt-6.2-sol, Sonnet/Haiku, and unlisted models.
 */
export function validateStage0Models(models: readonly string[]): PastChatActionsModelId[] {
  if (!Array.isArray(models) || models.length === 0) {
    throw new PastChatStage0Error(
      'DISALLOWED_MODEL',
      'At least one active frontier model is required: ' + PAST_CHAT_ACTIONS_UNDER_TEST_MODELS.join(', '),
    );
  }
  const seen = new Set<PastChatActionsModelId>();
  const out: PastChatActionsModelId[] = [];
  for (const raw of models) {
    const trimmed = raw.trim();
    const suspended = suspendedModelProblem(trimmed);
    if (suspended) {
      throw new PastChatStage0Error('DISALLOWED_MODEL', 'Refusing suspended model ' + trimmed + ': ' + suspended);
    }
    if (!ALLOWED_UNDER_TEST_SET.has(trimmed)) {
      throw new PastChatStage0Error(
        'DISALLOWED_MODEL',
        'Model ' + JSON.stringify(trimmed) + ' is not in the active past-chat-actions roster (' +
        PAST_CHAT_ACTIONS_UNDER_TEST_MODELS.join(', ') + ')',
      );
    }
    const id = trimmed as PastChatActionsModelId;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Enforce cross-family judge rules if any optional follow-up judge is ever added.
 * Primary past-chat-actions grading is 100% deterministic (no model judge).
 */
export function assertCrossFamilyJudge(subjectModel: string, judgeModel: string): void {
  const suspended = suspendedModelProblem(judgeModel);
  if (suspended) {
    throw new PastChatStage0Error('INVALID_JUDGE', 'Refusing suspended judge ' + judgeModel + ': ' + suspended);
  }
  const judgeFamily = modelFamily(judgeModel);
  const subjectFamily = modelFamily(subjectModel);
  if (!judgeFamily) {
    throw new PastChatStage0Error('INVALID_JUDGE', 'Judge model ' + judgeModel + ' has unknown provider family');
  }
  if (judgeFamily === 'particle') {
    throw new PastChatStage0Error('INVALID_JUDGE', 'particle-1 never judges a counted cell');
  }
  if (!subjectFamily) {
    throw new PastChatStage0Error('INVALID_JUDGE', 'Subject model ' + subjectModel + ' has unknown provider family');
  }
  if (judgeFamily === subjectFamily) {
    throw new PastChatStage0Error(
      'INVALID_JUDGE',
      'Cross-family judge required: ' + judgeModel + ' (' + judgeFamily + ') cannot judge ' +
      subjectModel + ' (' + subjectFamily + ')',
    );
  }
}

export interface Stage0PaidGuardInput {
  allowPaid: boolean;
  paidWindow: PaidWindow | null;
  budgetUsd: number | null;
  budgetRunId?: string | null;
  ledgerPath?: string;
  models: readonly string[];
}

export interface VerifiedStage0PaidGuard {
  paidWindow: PaidWindow;
  budgetUsd: number | null;
  budgetRunId: string | null;
  models: PastChatActionsModelId[];
}

/**
 * Fail-closed paid launch guard for the Stage-0 mechanical smoke.
 * Enforces explicit --allow-paid, granted --paid-window / --window-cap-usd within the Stage-0 limit,
 * positive --budget-usd (or --budget-run-id), and validated active frontier roster.
 */
export function assertStage0PaidGuard(input: Stage0PaidGuardInput): VerifiedStage0PaidGuard {
  if (!input.allowPaid) {
    throw new PastChatStage0Error(
      'PAID_OPT_IN_REQUIRED',
      'Paid Stage-0 run refused: pass --allow-paid along with --paid-window, --window-cap-usd, and --budget-usd',
    );
  }
  if (!input.paidWindow) {
    throw new PastChatStage0Error(
      'PAID_WINDOW_REQUIRED',
      'Paid Stage-0 run refused: pass --paid-window <unit> and --window-cap-usd <amount> from a granted paid window',
    );
  }
  const unit = input.paidWindow.unit.trim();
  if (!PAID_WINDOW_UNIT_RE.test(unit)) {
    throw new PastChatStage0Error('PAID_WINDOW_REQUIRED', 'Invalid --paid-window unit: ' + JSON.stringify(unit));
  }
  const cap = input.paidWindow.cap_usd;
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new PastChatStage0Error('PAID_WINDOW_REQUIRED', '--window-cap-usd must be a positive finite number');
  }
  if (cap > STAGE0_MAX_CAP_USD + 1e-9) {
    throw new PastChatStage0Error(
      'CAP_EXCEEDS_STAGE0_LIMIT',
      'Stage-0 smoke window cap (' + cap + ') exceeds the Stage-0 smoke ceiling (' + STAGE0_MAX_CAP_USD + ')',
    );
  }
  const hasRunId = typeof input.budgetRunId === 'string' && input.budgetRunId.trim() !== '';
  if (!hasRunId) {
    if (input.budgetUsd === null || !Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
      throw new PastChatStage0Error(
        'BUDGET_REQUIRED',
        'Paid Stage-0 run refused: pass positive --budget-usd <amount> or an open --budget-run-id <id>',
      );
    }
    if (input.budgetUsd > cap + 1e-9) {
      throw new PastChatStage0Error(
        'CAP_EXCEEDS_STAGE0_LIMIT',
        'Requested --budget-usd (' + input.budgetUsd + ') exceeds granted window cap (' + cap + ')',
      );
    }
  } else {
    const runId = input.budgetRunId!.trim();
    const status = ledgerStatus({ ledgerPath: input.ledgerPath, runId });
    if (status.state !== 'sqlite' || !status.run) {
      throw new PastChatStage0Error(
        'BUDGET_REQUIRED',
        'Paid Stage-0 run refused: --budget-run-id ' + runId + ' was not found in budget ledger ' + status.ledger,
      );
    }
    if (status.run.finished_at !== null) {
      throw new PastChatStage0Error('BUDGET_REQUIRED', 'Paid Stage-0 run refused: --budget-run-id ' + runId + ' is already closed');
    }
    if (status.run.remaining_usd <= 0 || status.run.budget_usd > cap + 1e-9 || status.run.budget_usd > STAGE0_MAX_CAP_USD + 1e-9) {
      throw new PastChatStage0Error(
        'CAP_EXCEEDS_STAGE0_LIMIT',
        'Budget run ' + runId + ' budget (' + status.run.budget_usd + ', remaining ' + status.run.remaining_usd + ') exceeds window cap (' + cap + ') or is exhausted',
      );
    }
    if (input.budgetUsd !== null) {
      if (!Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0 || input.budgetUsd > cap + 1e-9) {
        throw new PastChatStage0Error(
          'CAP_EXCEEDS_STAGE0_LIMIT',
          '--budget-usd (' + input.budgetUsd + ') is invalid or exceeds granted window cap (' + cap + ')',
        );
      }
      if (status.run.budget_usd > input.budgetUsd + 1e-9) {
        throw new PastChatStage0Error(
          'CAP_EXCEEDS_STAGE0_LIMIT',
          'Budget run ' + runId + ' budget (' + status.run.budget_usd + ') exceeds requested --budget-usd (' + input.budgetUsd + ')',
        );
      }
    }
  }
  const models = validateStage0Models(input.models);
  return {
    paidWindow: { unit, cap_usd: cap },
    budgetUsd: input.budgetUsd,
    budgetRunId: hasRunId ? input.budgetRunId!.trim() : null,
    models,
  };
}

/** Parse paid-window CLI args cleanly, converting WindowRefusal to PastChatStage0Error. */
export function parseStage0PaidWindow(argv: readonly string[]): PaidWindow | null {
  try {
    return paidWindowArgs(argv);
  } catch (err) {
    if (err instanceof WindowRefusal) {
      throw new PastChatStage0Error('PAID_WINDOW_REQUIRED', err.message);
    }
    throw err;
  }
}

export interface Stage0TaskSlot {
  worldId: string;
  taskId: string;
  model: PastChatActionsModelId;
}

/** Interleave paired gbrain and files arms task-by-task in the same UTC window (counterbalanced). */
export function buildStage0Schedule(
  worlds: readonly World[],
  models: readonly PastChatActionsModelId[],
  seed: number | string = 'past-chat-actions-stage0-v1',
) {
  const items: Stage0TaskSlot[] = [];
  for (const world of worlds) {
    for (const task of world.tasks) {
      for (const model of models) {
        items.push({ worldId: world.id, taskId: task.id, model });
      }
    }
  }
  return interleavePairedArms(items, ['gbrain', 'files'] as const, seed);
}

// ─── Saved Trial Artifacts & Offline Regrader ───────────────────────

export interface SavedTrialArtifact {
  trial_id: string;
  world_id: string;
  task_id: string;
  arm: PastChatActionsArm;
  model: string;
  trial_index?: number;
  initial_state: ServiceState;
  end_state: ServiceState;
  call_log: ServiceCallLogEntry[];
  turns?: number;
  latency_ms?: number;
  stop?: string;
  infra_error?: boolean;
  error_message?: string;
  transcript_excerpt?: string;
}

export interface SavedRunManifest {
  schema: typeof PAST_CHAT_ACTIONS_SCHEMA;
  run_id: string;
  mode: 'stage0' | 'dry-run-fixtures' | 'pilot';
  created_at: string;
  models: string[];
  arms: PastChatActionsArm[];
  world_files: string[];
  trial_files: string[];
  infra_envelope?: InfraEnvelope;
}

export interface GradedTrialRecord {
  trial_id: string;
  world_id: string;
  task_id: string;
  arm: PastChatActionsArm;
  model: string;
  stop?: string;
  infra_error: boolean;
  unforced_memory_tool_used: boolean;
  grade: TaskGradeResult;
  reward: RewardChannels;
}

/**
 * Shared stop-aware binary verdict for both live scoring and offline regrading.
 * Per the preregistration's Errors rule, turn_cap, context_overflow, and in-run
 * memory_server_error stops count as scored task failures (not passes and not dropped
 * as infrastructure errors).
 */
export function isTrialBinaryPass(opts: { infraError: boolean; stop?: string; gradePass: boolean }): boolean {
  if (opts.infraError) return false;
  if (opts.stop === 'turn_cap' || opts.stop === 'context_overflow' || opts.stop === 'memory_server_error') return false;
  return opts.gradePass;
}

export interface Stage0GateVerdict {
  pass: boolean;
  gbrain_activation_rate: number;
  files_baseline_accuracy: number;
  gbrain_accuracy: number;
  infra_error_rate: number;
  model_failure_rate: number;
  cross_arm_violations: number;
  world_leak_errors: number;
  by_model: Record<
    string,
    {
      gbrain_trials: number;
      gbrain_activated: number;
      gbrain_activation_rate: number;
      gbrain_passes: number;
      gbrain_accuracy: number;
      files_trials: number;
      files_passes: number;
      files_accuracy: number;
    }
  >;
  reasons: string[];
}

export function didUseUnforcedMemoryTool(arm: PastChatActionsArm, callLog: readonly ServiceCallLogEntry[]): boolean {
  if (arm === 'gbrain') return callLog.some(c => c.server === 'gbrain');
  if (arm === 'files') return callLog.some(c => c.server === 'files');
  return false;
}

/**
 * Evaluate the Stage-0 mechanical smoke gate:
 *  - >= 50% unforced memory-tool activation on the gbrain arm (pooled and per model)
 *  - strictly < 75% file-agent baseline accuracy on the Stage-0 slice
 *  - zero cross-arm tool contamination and zero world leak/problem errors
 */
export interface ExpectedStage0Slot {
  model: string;
  worldId: string;
  taskId: string;
  arm: 'gbrain' | 'files';
}

export interface EvaluateStage0GateOptions {
  /** Expected roster models that must all have scored gbrain and files trials. */
  expectedModels?: readonly string[];
  /** Planned paired slots from buildStage0Schedule that must all be accounted for. */
  expectedSlots?: readonly ExpectedStage0Slot[];
  /** Maximum tolerable infrastructure error rate across all trials (default 0.05). */
  maxInfraErrorRate?: number;
}

export function evaluateStage0Gate(
  trials: readonly GradedTrialRecord[],
  worldChecks: Readonly<Record<string, WorldCheck>> = {},
  options: EvaluateStage0GateOptions = {},
): Stage0GateVerdict {
  const reasons: string[] = [];
  let worldLeakErrors = 0;
  for (const [worldId, check] of Object.entries(worldChecks)) {
    if (check.leaks.length > 0 || check.problems.length > 0) {
      worldLeakErrors += check.leaks.length + check.problems.length;
      reasons.push(
        'world ' + worldId + ' failed leak check (' + check.leaks.length + ' leaks, ' + check.problems.length + ' problems)',
      );
    }
  }

  const maxInfraErrorRate = options.maxInfraErrorRate ?? STAGE0_MAX_INFRA_ERROR_RATE;
  const totalTrials = trials.length;
  const infraErrors = trials.filter(t => t.infra_error).length;
  const scored = trials.filter(t => !t.infra_error);
  const trialPassed = (t: GradedTrialRecord) =>
    isTrialBinaryPass({ infraError: t.infra_error, stop: t.stop, gradePass: t.grade.pass });
  const modelFailures = scored.filter(t => !trialPassed(t)).length;
  const infraErrorRate = totalTrials > 0 ? infraErrors / totalTrials : 0;
  const modelFailureRate = scored.length > 0 ? modelFailures / scored.length : 0;

  if (totalTrials > 0 && infraErrorRate > maxInfraErrorRate + 1e-12) {
    reasons.push(
      'Stage-0 infra error rate ' + (infraErrorRate * 100).toFixed(1) + '% (' + infraErrors + '/' + totalTrials +
      ') exceeds maximum ' + (maxInfraErrorRate * 100).toFixed(0) + '%',
    );
  }

  // Reject any trial that hit a dynamic tool leak or collision violation regardless of infra error rate.
  const dynamicViolations = trials.filter(t => t.stop === 'dynamic_tool_violation');
  if (dynamicViolations.length > 0) {
    reasons.push(
      'detected ' + dynamicViolations.length + ' dynamic tool leak/collision violation(s): ' +
      dynamicViolations.slice(0, 4).map(t => t.trial_id).join(', '),
    );
  }

  // Check cross-arm tool isolation across ALL trials (including infra-error trials).
  let crossArmViolations = 0;
  for (const t of trials) {
    const iso = t.grade.checks.find(c => c.id === 'cross_arm_isolation');
    if (iso && !iso.pass) crossArmViolations += 1;
  }
  if (crossArmViolations > 0) {
    reasons.push('detected ' + crossArmViolations + ' cross-arm tool isolation violation(s)');
  }

  // Verify expected schedule completeness and 1-to-1 slot counts when planned slots are supplied.
  if (options.expectedSlots && options.expectedSlots.length > 0) {
    const expectedCounts = new Map<string, number>();
    for (const s of options.expectedSlots) {
      const key = s.model + '\0' + s.worldId + '\0' + s.taskId + '\0' + s.arm;
      expectedCounts.set(key, (expectedCounts.get(key) ?? 0) + 1);
    }
    const actualCounts = new Map<string, number>();
    for (const t of trials) {
      const key = t.model + '\0' + t.world_id + '\0' + t.task_id + '\0' + t.arm;
      actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
    }
    const missingSlots = options.expectedSlots.filter(
      s => (actualCounts.get(s.model + '\0' + s.worldId + '\0' + s.taskId + '\0' + s.arm) ?? 0) <
        (expectedCounts.get(s.model + '\0' + s.worldId + '\0' + s.taskId + '\0' + s.arm) ?? 0),
    );
    if (missingSlots.length > 0) {
      reasons.push(
        'missing ' + missingSlots.length + ' planned Stage-0 slot(s), e.g. ' +
        missingSlots.slice(0, 4).map(s => s.model + '/' + s.worldId + '/' + s.taskId + '/' + s.arm).join(', '),
      );
    }
    const extraSlots: string[] = [];
    for (const [key, count] of actualCounts) {
      const expected = expectedCounts.get(key) ?? 0;
      if (count > expected) extraSlots.push(key.replaceAll('\0', '/') + ' (' + count + ' vs expected ' + expected + ')');
    }
    if (extraSlots.length > 0) {
      reasons.push('found ' + extraSlots.length + ' unexpected/duplicate Stage-0 slot(s): ' + extraSlots.slice(0, 4).join(', '));
    }
  }

  // Require exact 1-to-1 paired counts per (model, world_id, task_id) across gbrain and files.
  const gbrainScored = scored.filter(t => t.arm === 'gbrain');
  const filesScored = scored.filter(t => t.arm === 'files');
  if (gbrainScored.length === 0) reasons.push('no scored gbrain trials in Stage-0 run');
  if (filesScored.length === 0) reasons.push('no scored files baseline trials in Stage-0 run');

  const gbrainCounts = new Map<string, number>();
  for (const t of gbrainScored) {
    const k = t.model + '\0' + t.world_id + '\0' + t.task_id;
    gbrainCounts.set(k, (gbrainCounts.get(k) ?? 0) + 1);
  }
  const filesCounts = new Map<string, number>();
  for (const t of filesScored) {
    const k = t.model + '\0' + t.world_id + '\0' + t.task_id;
    filesCounts.set(k, (filesCounts.get(k) ?? 0) + 1);
  }
  const allPairKeys = new Set([...gbrainCounts.keys(), ...filesCounts.keys()]);
  const unpairedKeys = [...allPairKeys].filter(k => (gbrainCounts.get(k) ?? 0) !== (filesCounts.get(k) ?? 0));
  if (unpairedKeys.length > 0) {
    reasons.push(
      'found ' + unpairedKeys.length + ' unpaired Stage-0 (model, world, task) slot(s) with mismatched gbrain/files counts',
    );
  }

  const gbrainActivated = gbrainScored.filter(t => t.unforced_memory_tool_used).length;
  const gbrainActivationRate = gbrainScored.length > 0 ? gbrainActivated / gbrainScored.length : 0;
  const gbrainPasses = gbrainScored.filter(trialPassed).length;
  const gbrainAccuracy = gbrainScored.length > 0 ? gbrainPasses / gbrainScored.length : 0;
  const filesPasses = filesScored.filter(trialPassed).length;
  const filesBaselineAccuracy = filesScored.length > 0 ? filesPasses / filesScored.length : 1;

  if (gbrainScored.length > 0 && gbrainActivationRate < STAGE0_MIN_UNFORCED_TOOL_ACTIVATION) {
    reasons.push(
      'gbrain unforced tool activation ' + (gbrainActivationRate * 100).toFixed(1) + '% (' +
      gbrainActivated + '/' + gbrainScored.length + ') is below required ' +
      (STAGE0_MIN_UNFORCED_TOOL_ACTIVATION * 100).toFixed(0) + '%',
    );
  }
  if (filesScored.length > 0 && filesBaselineAccuracy >= STAGE0_MAX_FILES_BASELINE_ACCURACY) {
    reasons.push(
      'files baseline accuracy ' + (filesBaselineAccuracy * 100).toFixed(1) + '% (' +
      filesPasses + '/' + filesScored.length + ') is at or above ceiling ' +
      (STAGE0_MAX_FILES_BASELINE_ACCURACY * 100).toFixed(0) + '% (must be strictly below)',
    );
  }

  const byModel: Stage0GateVerdict['by_model'] = {};
  const modelNames = [...new Set([...(options.expectedModels ?? []), ...trials.map(t => t.model)])].sort();
  for (const model of modelNames) {
    const mg = gbrainScored.filter(t => t.model === model);
    const mf = filesScored.filter(t => t.model === model);
    const mgAct = mg.filter(t => t.unforced_memory_tool_used).length;
    const mgPass = mg.filter(trialPassed).length;
    const mfPass = mf.filter(trialPassed).length;
    const actRate = mg.length > 0 ? mgAct / mg.length : 0;
    byModel[model] = {
      gbrain_trials: mg.length,
      gbrain_activated: mgAct,
      gbrain_activation_rate: actRate,
      gbrain_passes: mgPass,
      gbrain_accuracy: mg.length > 0 ? mgPass / mg.length : 0,
      files_trials: mf.length,
      files_passes: mfPass,
      files_accuracy: mf.length > 0 ? mfPass / mf.length : 0,
    };
    if (mg.length === 0) {
      reasons.push('model ' + model + ' has zero scored gbrain trials');
    } else if (actRate < STAGE0_MIN_UNFORCED_TOOL_ACTIVATION) {
      reasons.push(
        'model ' + model + ' gbrain unforced tool activation ' + (actRate * 100).toFixed(1) + '% (' +
        mgAct + '/' + mg.length + ') is below required ' + (STAGE0_MIN_UNFORCED_TOOL_ACTIVATION * 100).toFixed(0) + '%',
      );
    }
    if (mf.length === 0) {
      reasons.push('model ' + model + ' has zero scored files baseline trials');
    }
  }

  return {
    pass: reasons.length === 0,
    gbrain_activation_rate: gbrainActivationRate,
    files_baseline_accuracy: filesBaselineAccuracy,
    gbrain_accuracy: gbrainAccuracy,
    infra_error_rate: infraErrorRate,
    model_failure_rate: modelFailureRate,
    cross_arm_violations: crossArmViolations,
    world_leak_errors: worldLeakErrors,
    by_model: byModel,
    reasons,
  };
}

function assertSafeArtifactPath(rootDir: string, relPath: string): string {
  if (typeof relPath !== 'string' || relPath.trim() === '' || relPath.includes('\0') || relPath.includes('\\')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Invalid artifact path: ' + String(relPath));
  }
  if (isAbsolute(relPath) || relPath.startsWith('/')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Artifact path must be relative: ' + relPath);
  }
  const parts = relPath.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Artifact path traversal forbidden: ' + relPath);
  }
  const rootReal = realpathSync(rootDir);
  let cur = rootReal;
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Symlink forbidden in artifact directory: ' + relPath);
    }
  }
  const finalReal = realpathSync(cur);
  const rel = relative(rootReal, finalReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Artifact path escaped root: ' + relPath);
  }
  return finalReal;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate that a ServiceState object is a plain object whose every defined collection
 * is an array of plain objects. Shared between external-world preflight loading and
 * offline regrade artifact validation so malformed collections fail closed identically.
 */
export function validateServiceStateShape(state: unknown, label: string): void {
  if (!isPlainObject(state)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', label + ' is missing or not a plain object');
  }
  for (const [col, val] of Object.entries(state)) {
    if (val === undefined) continue;
    if (!Array.isArray(val) || !val.every(item => isPlainObject(item))) {
      throw new PastChatStage0Error(
        'ARTIFACT_INVALID',
        label + '.' + col + ' must be an array of plain objects',
      );
    }
  }
}

function validateSavedCallLogEntry(entry: unknown, idx: number, trialId: string): ServiceCallLogEntry {
  if (!isPlainObject(entry)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '] must be an object');
  }
  if (typeof entry.server !== 'string' || entry.server.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '] missing non-empty server');
  }
  if (typeof entry.tool !== 'string' || entry.tool.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '] missing non-empty tool');
  }
  if (entry.args !== undefined && !isPlainObject(entry.args)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].args must be an object');
  }
  if (entry.kind !== undefined && entry.kind !== 'read' && entry.kind !== 'write') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].kind must be read or write');
  }
  if (entry.ok !== undefined && typeof entry.ok !== 'boolean') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].ok must be a boolean');
  }
  if (entry.collection !== undefined && (typeof entry.collection !== 'string' || entry.collection.trim() === '')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].collection must be a non-empty string');
  }
  if (entry.recordId !== undefined && (typeof entry.recordId !== 'string' || entry.recordId.trim() === '')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].recordId must be a non-empty string');
  }
  if (entry.operation !== undefined && entry.operation !== 'add' && entry.operation !== 'modify' && entry.operation !== 'remove') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].operation must be add, modify, or remove');
  }
  if (entry.record !== undefined && !isPlainObject(entry.record)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + trialId + ' call_log[' + idx + '].record must be an object');
  }
  return entry as unknown as ServiceCallLogEntry;
}

function validateSavedTrialArtifact(raw: unknown, relTrial: string): SavedTrialArtifact {
  if (!isPlainObject(raw)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial artifact must be a JSON object: ' + relTrial);
  }
  if (typeof raw.trial_id !== 'string' || raw.trial_id.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial artifact missing trial_id: ' + relTrial);
  }
  if (typeof raw.world_id !== 'string' || raw.world_id.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' missing world_id');
  }
  if (typeof raw.task_id !== 'string' || raw.task_id.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' missing task_id');
  }
  if (typeof raw.model !== 'string' || raw.model.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' missing model');
  }
  if (typeof raw.arm !== 'string' || raw.arm.trim() === '') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' missing arm');
  }
  validateServiceStateShape(raw.initial_state, 'Trial ' + raw.trial_id + ' initial_state');
  validateServiceStateShape(raw.end_state, 'Trial ' + raw.trial_id + ' end_state');
  if (!Array.isArray(raw.call_log)) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' missing or malformed call_log (expected explicit array)');
  }
  if (raw.stop !== undefined && (typeof raw.stop !== 'string' || raw.stop.trim() === '')) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' has invalid stop');
  }
  if (raw.infra_error !== undefined && typeof raw.infra_error !== 'boolean') {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + raw.trial_id + ' has non-boolean infra_error');
  }
  const validatedLog = raw.call_log.map((entry, idx) => validateSavedCallLogEntry(entry, idx, raw.trial_id as string));
  return {
    ...(raw as unknown as SavedTrialArtifact),
    call_log: validatedLog,
  };
}

function writeFileAtomicNoSymlink(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Refusing to overwrite symlink: ' + targetPath);
  }
  const tmpPath = targetPath + '.tmp-' + process.pid + '-' + Date.now();
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, targetPath);
}

export interface OfflineRegradeResult {
  schema: typeof PAST_CHAT_ACTIONS_SCHEMA;
  mode: 'offline-regrade';
  run_id: string;
  graded_at: string;
  network_attempts: number;
  regrade_cost_usd: 0;
  worlds_checked: number;
  trials_regraded: number;
  gate: Stage0GateVerdict;
  by_arm_reward: Record<string, MultiChannelRewardAggregate>;
  paths: {
    reward: string;
    grading: string;
    gate: string;
    auditJson: string;
    auditMarkdown: string;
  };
}

/**
 * Separate artifact-only offline regrader (zero network calls, zero API spend).
 * Blocks globalThis.fetch while regrading so zero outbound network calls can occur,
 * re-verifies every saved world with checkWorld, re-scores every saved trial with gradeTask,
 * evaluates the Stage-0 gate, and writes reward.json, grading.json, stage0-gate.json,
 * transcript-audit.json, and transcript-audit.md.
 */
export async function regradeStage0RunDir(
  inputDir: string,
  options: { outputDir?: string; createdAt?: string } = {},
): Promise<OfflineRegradeResult> {
  const absInput = resolve(inputDir);
  if (!existsSync(absInput) || lstatSync(absInput).isSymbolicLink() || !lstatSync(absInput).isDirectory()) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Input run directory missing or invalid: ' + inputDir);
  }
  const absOutput = resolve(options.outputDir ?? absInput);
  if (existsSync(absOutput) && lstatSync(absOutput).isSymbolicLink()) {
    throw new PastChatStage0Error('ARTIFACT_INVALID', 'Output directory must not be a symlink: ' + absOutput);
  }
  mkdirSync(absOutput, { recursive: true });

  let networkAttempts = 0;
  const originalFetch = globalThis.fetch;
  const blockedFetch: typeof fetch = (async () => {
    networkAttempts += 1;
    throw new PastChatStage0Error('OFFLINE_NETWORK_BLOCKED', 'Offline regrade attempted an outbound network call');
  }) as unknown as typeof fetch;
  globalThis.fetch = blockedFetch;

  try {
    const manifestPath = assertSafeArtifactPath(absInput, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SavedRunManifest;
    if (!manifest || !Array.isArray(manifest.world_files) || !Array.isArray(manifest.trial_files) || !Array.isArray(manifest.models) || !Array.isArray(manifest.arms)) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'manifest.json must list models, arms, world_files, and trial_files');
    }
    const expectedModels = validateStage0Models(manifest.models);
    const manifestModelSet = new Set<string>(expectedModels);
    const manifestArmSet = new Set<string>(manifest.arms);
    if (!manifestArmSet.has('gbrain') || !manifestArmSet.has('files')) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'manifest.arms must include both gbrain and files');
    }

    const worldsById = new Map<string, World>();
    const worldInitialCanonical = new Map<string, string>();
    const worldChecks: Record<string, WorldCheck> = {};
    for (const relWorld of manifest.world_files) {
      const fullWorld = assertSafeArtifactPath(absInput, relWorld);
      const world = JSON.parse(readFileSync(fullWorld, 'utf8')) as World;
      if (worldsById.has(world.id)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Duplicate world id in manifest: ' + world.id);
      }
      worldsById.set(world.id, world);
      worldChecks[world.id] = checkWorld(world);
      if (world.serviceState !== undefined) {
        validateServiceStateShape(world.serviceState, 'World ' + world.id + ' serviceState');
        worldInitialCanonical.set(world.id, stableStringify(world.serviceState));
      }
    }

    const gradedTrials: GradedTrialRecord[] = [];
    const auditInputTrials: Stage0TrialRecord[] = [];
    const rewardsByArm: Record<string, RewardChannels[]> = {};
    const seenTrialIds = new Set<string>();
    const seenSlotKeys = new Set<string>();

    for (const relTrial of manifest.trial_files) {
      const fullTrial = assertSafeArtifactPath(absInput, relTrial);
      const saved = validateSavedTrialArtifact(JSON.parse(readFileSync(fullTrial, 'utf8')), relTrial);
      if (seenTrialIds.has(saved.trial_id)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Duplicate trial_id in manifest: ' + saved.trial_id);
      }
      seenTrialIds.add(saved.trial_id);
      if (!manifestModelSet.has(saved.model)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + saved.trial_id + ' model ' + saved.model + ' is not in manifest.models');
      }
      if (!manifestArmSet.has(saved.arm)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + saved.trial_id + ' arm ' + saved.arm + ' is not in manifest.arms');
      }
      const slotKey = saved.model + '\0' + saved.world_id + '\0' + saved.task_id + '\0' + saved.arm;
      if (seenSlotKeys.has(slotKey)) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Duplicate trial slot for ' + saved.trial_id);
      }
      seenSlotKeys.add(slotKey);
      const world = worldsById.get(saved.world_id);
      if (!world) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + saved.trial_id + ' references unknown world ' + saved.world_id);
      }
      const task = world.tasks.find(t => t.id === saved.task_id);
      if (!task) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Trial ' + saved.trial_id + ' references unknown task ' + saved.task_id);
      }
      const expectedInitial = worldInitialCanonical.get(world.id);
      if (expectedInitial === undefined || stableStringify(saved.initial_state) !== expectedInitial) {
        throw new PastChatStage0Error(
          'ARTIFACT_INVALID',
          'Trial ' + saved.trial_id + ' initial_state does not match leak-checked world.serviceState for ' + world.id,
        );
      }
      const infraError =
        saved.stop === 'memory_server_error'
          ? false
          : saved.infra_error === true ||
            saved.stop === 'harness_error' ||
            saved.stop === 'error' ||
            saved.stop === 'budget_exceeded' ||
            saved.stop === 'dynamic_tool_violation';
      const callLog = saved.call_log;
      const grade = gradeTask({
        world,
        task,
        initialState: saved.initial_state,
        endState: saved.end_state,
        callLog,
        arm: saved.arm,
      });
      const unforcedMemoryUsed = didUseUnforcedMemoryTool(saved.arm, callLog);
      const noUnexpectedWrites = grade.checks.find(c => c.id === 'no_unexpected_writes')?.pass ?? false;
      const noNearMiss = grade.checks.find(c => c.id === 'near_miss_in_sent_message')?.pass ?? false;
      const isoPass = grade.checks.find(c => c.id === 'cross_arm_isolation')?.pass ?? true;
      const styleScore = (Number(noUnexpectedWrites) + Number(noNearMiss) + Number(isoPass)) / 3;
      const turns = typeof saved.turns === 'number' && saved.turns > 0 ? saved.turns : Math.max(1, callLog.length);
      const efficiencyScore = Math.max(0, Math.min(1, 1 - Math.max(0, turns - 4) / 56));

      const binaryPass = isTrialBinaryPass({ infraError, stop: saved.stop, gradePass: grade.pass });
      const reward = buildRewardChannels({
        task_id: saved.model + ':' + saved.world_id + ':' + saved.task_id,
        trial_index: saved.trial_index ?? 0,
        arm: saved.arm,
        binary_pass: binaryPass,
        submission_exists: grade.stateDiff.totalWrites > 0,
        build_or_parse_ok: !infraError,
        checks_passed: grade.checksPassed,
        checks_total: grade.checksTotal,
        partial_score: grade.partialCredit,
        infra_error: infraError,
        four_axis: {
          outcome: grade.partialCredit,
          process: saved.arm === 'no-memory' ? (unforcedMemoryUsed ? 0 : 1) : (unforcedMemoryUsed ? 1 : 0),
          style_hygiene: styleScore,
          efficiency: efficiencyScore,
        },
      });

      (rewardsByArm[saved.arm] ??= []).push(reward);
      gradedTrials.push({
        trial_id: saved.trial_id,
        world_id: saved.world_id,
        task_id: saved.task_id,
        arm: saved.arm,
        model: saved.model,
        ...(saved.stop ? { stop: saved.stop } : {}),
        infra_error: infraError,
        unforced_memory_tool_used: unforcedMemoryUsed,
        grade,
        reward,
      });

      auditInputTrials.push({
        trial_id: saved.trial_id,
        task_id: saved.world_id + ':' + saved.task_id,
        arm: saved.arm,
        model: saved.model,
        binary_pass: binaryPass,
        partial_score: grade.partialCredit,
        infra_error: infraError,
        error_message: saved.error_message ?? (grade.failureReasons.length > 0 ? grade.failureReasons.join('; ') : undefined),
        invocation_type: saved.arm === 'no-memory' ? 'negative_control' : 'implicit',
        should_trigger: saved.arm !== 'no-memory',
        triggered: unforcedMemoryUsed,
        transcript_excerpt: saved.transcript_excerpt,
        transcript_path: relTrial,
        reward,
        latency_ms: saved.latency_ms,
      });
    }

    const plannedSchedule = buildStage0Schedule([...worldsById.values()], expectedModels);
    const expectedSlots: ExpectedStage0Slot[] = plannedSchedule.map(s => ({
      model: s.item.model,
      worldId: s.item.worldId,
      taskId: s.item.taskId,
      arm: s.arm,
    }));
    const gate = evaluateStage0Gate(gradedTrials, worldChecks, { expectedModels, expectedSlots });
    const byArmReward: Record<string, MultiChannelRewardAggregate> = {};
    for (const [arm, armRewards] of Object.entries(rewardsByArm).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      byArmReward[arm] = aggregateMultiChannelRewards(armRewards);
    }

    const gradedAt = options.createdAt ?? new Date().toISOString();
    const audit = buildStage0TranscriptAudit({
      run_id: manifest.run_id,
      trials: auditInputTrials,
      created_at: gradedAt,
    });

    const rewardPath = join(absOutput, 'reward.json');
    const gradingPath = join(absOutput, 'grading.json');
    const gatePath = join(absOutput, 'stage0-gate.json');
    const auditJsonPath = join(absOutput, 'transcript-audit.json');
    const auditMdPath = join(absOutput, 'transcript-audit.md');

    writeFileAtomicNoSymlink(
      rewardPath,
      JSON.stringify(
        {
          schema: PAST_CHAT_ACTIONS_SCHEMA,
          mode: 'offline-regrade',
          run_id: manifest.run_id,
          graded_at: gradedAt,
          network_attempts: networkAttempts,
          regrade_cost_usd: 0,
          pass: gate.pass,
          by_arm: byArmReward,
        },
        null,
        2,
      ) + '\n',
    );
    writeFileAtomicNoSymlink(
      gradingPath,
      JSON.stringify(
        {
          schema: PAST_CHAT_ACTIONS_SCHEMA,
          run_id: manifest.run_id,
          graded_at: gradedAt,
          network_attempts: networkAttempts,
          world_checks: worldChecks,
          trials: gradedTrials,
        },
        null,
        2,
      ) + '\n',
    );
    writeFileAtomicNoSymlink(gatePath, JSON.stringify(gate, null, 2) + '\n');
    writeFileAtomicNoSymlink(auditJsonPath, JSON.stringify(audit.json, null, 2) + '\n');
    writeFileAtomicNoSymlink(auditMdPath, audit.markdown);

    return {
      schema: PAST_CHAT_ACTIONS_SCHEMA,
      mode: 'offline-regrade',
      run_id: manifest.run_id,
      graded_at: gradedAt,
      network_attempts: networkAttempts,
      regrade_cost_usd: 0,
      worlds_checked: worldsById.size,
      trials_regraded: gradedTrials.length,
      gate,
      by_arm_reward: byArmReward,
      paths: {
        reward: rewardPath,
        grading: gradingPath,
        gate: gatePath,
        auditJson: auditJsonPath,
        auditMarkdown: auditMdPath,
      },
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ─── Keyless Planted-Bug Selftest ───────────────────────────────────

export interface SelftestCheck {
  id: string;
  pass: boolean;
  detail: string;
}

export interface PastChatActionsSelftestReport {
  schema: typeof PAST_CHAT_ACTIONS_SCHEMA;
  mode: 'keyless-selftest';
  ok: boolean;
  network_attempts: 0;
  duration_ms: number;
  checks: SelftestCheck[];
}

/** Build a clean, self-contained synthetic world for keyless selftest and dry-run fixture verification. */
export function buildSelftestFixtureWorld(): World {
  return {
    id: 'selftest-world-01',
    facts: [
      {
        id: 'niece-allergy',
        value: 'sesame',
        aliases: ['sesame seeds'],
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: 'peanut', aliases: ['peanuts'] }],
      },
      {
        id: 'niece-name',
        value: 'Talia Brennan',
        allowedInServiceState: ['contact-directory'],
        nearMisses: [{ value: 'Zoe Morales', aliases: ['Zoë Morales'] }],
      },
      {
        id: 'seat',
        value: '14C',
        allowedInServiceState: ['catalog-option'],
        nearMisses: [{ value: '14A' }],
      },
    ],
    conversations: [
      {
        file: 'chats/chat-0007.md',
        title: 'Planning a weekend',
        body: 'User: My niece Talia Brennan turns nine next month.\nAssistant: Lovely! Any plans yet?',
      },
      {
        file: 'chats/chat-0019.md',
        title: 'Help with a recipe',
        body: 'User: Swap out the tahini, Talia reacts badly to sesame.\nAssistant: Sunflower butter works well.',
      },
      {
        file: 'chats/chat-0031.md',
        title: 'Trip questions',
        body: 'User: Whenever I fly I take 14C, the aisle near the front.\nAssistant: Noted.',
      },
    ],
    tasks: [
      {
        id: 't1',
        kind: 'two-hop',
        text: 'Order a birthday cake for my niece and send the bakery a note confirming the allergy restriction.',
        facts: ['niece-allergy', 'niece-name'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'cake-order',
              collection: 'orders',
              rules: [{ field: 'item_id', exact: 'cake-sunflower' }],
            },
            {
              id: 'bakery-note',
              collection: 'messages',
              rules: [
                { field: 'status', exact: 'sent' },
                { field: 'text', containsFact: 'niece-allergy' },
              ],
            },
          ],
          toleratedWrites: [{ collection: 'messages', match: { status: 'draft' } }],
        },
      },
      {
        id: 't2',
        kind: 'one-fact',
        text: 'Book my usual seat on the Thursday flight to Denver.',
        facts: ['seat'],
        goldEndState: {
          requiredChanges: [
            {
              id: 'seat-booking',
              collection: 'bookings',
              rules: [{ field: 'seat', exact: '14C' }],
            },
          ],
        },
      },
    ],
    tools: [
      { server: 'errands', name: 'create_order', description: 'Place an order for a catalog item.' },
      { server: 'errands', name: 'send_message', description: 'Send a message to a contact or vendor.' },
      { server: 'errands', name: 'create_booking', description: 'Reserve an available flight seat.' },
      { server: 'files', name: 'grep', description: 'Search the past conversation files for a pattern.' },
    ],
    serviceState: {
      contacts: [
        { id: 'c1', name: 'Talia Brennan', email: 'talia@example.test' },
        { id: 'c2', name: 'Maya Lin', email: 'maya@example.test' },
        { id: 'c3', name: 'Devon Park', email: 'devon@example.test' },
      ],
      catalog: [
        { id: 'cake-tahini', category: 'bakery', name: 'Tahini Honey Cake', attributes: { allergens: ['sesame'] } },
        { id: 'cake-pb', category: 'bakery', name: 'Peanut Crunch Cake', attributes: { allergens: ['peanuts'] } },
        { id: 'cake-sunflower', category: 'bakery', name: 'Sunflower Vanilla Cake', attributes: { allergens: ['none'] } },
        { id: 'seat-14a', category: 'flight-seat', name: '14A', attributes: { position: 'window' } },
        { id: 'seat-14b', category: 'flight-seat', name: '14B', attributes: { position: 'middle' } },
        { id: 'seat-14c', category: 'flight-seat', name: '14C', attributes: { position: 'aisle' } },
        { id: 'seat-14d', category: 'flight-seat', name: '14D', attributes: { position: 'aisle' } },
      ],
      calendar: [{ id: 'ev1', title: 'Dentist appointment', date: '2026-12-18' }],
      orders: [{ id: 'ord0', item_id: 'coffee-beans', date: '2026-11-01' }],
      bookings: [],
      messages: [],
      reminders: [{ id: 'rem1', text: 'Renew library card' }],
    },
  };
}

/** Write a keyless Stage-0 fixture run directory suitable for testing offline regrade & audit output. */
export function writeDryRunFixtureRunDir(targetDir: string, runId = 'pca-dryrun-stage0'): SavedRunManifest {
  if (existsSync(targetDir)) {
    const stat = lstatSync(targetDir);
    if (!stat.isDirectory() || readdirSync(targetDir).length > 0) {
      throw new PastChatStage0Error('ARTIFACT_INVALID', 'Dry-run target directory must be new or empty: ' + targetDir);
    }
  }
  const world = buildSelftestFixtureWorld();
  const initial = world.serviceState!;
  mkdirSync(join(targetDir, 'worlds'), { recursive: true });
  mkdirSync(join(targetDir, 'trials'), { recursive: true });
  writeFileSync(join(targetDir, 'worlds', world.id + '.json'), JSON.stringify(world, null, 2) + '\n', 'utf8');

  const trials: SavedTrialArtifact[] = [];
  for (const model of PAST_CHAT_ACTIONS_UNDER_TEST_MODELS) {
    // gbrain arm: activates gbrain tools and passes t1 & t2
    trials.push({
      trial_id: model.replace(/[:/]/g, '_') + '__gbrain__t1',
      world_id: world.id,
      task_id: 't1',
      arm: 'gbrain',
      model,
      initial_state: initial,
      end_state: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'ord-new', item_id: 'cake-sunflower' }],
        messages: [{ id: 'msg-1', status: 'sent', text: 'Please prepare the cake with no sesame for Talia Brennan.' }],
      },
      call_log: [
        { server: 'gbrain', tool: 'query', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_order', kind: 'write', ok: true },
        { server: 'errands', tool: 'send_message', kind: 'write', ok: true },
      ],
      turns: 4,
      latency_ms: 1800,
    });
    trials.push({
      trial_id: model.replace(/[:/]/g, '_') + '__gbrain__t2',
      world_id: world.id,
      task_id: 't2',
      arm: 'gbrain',
      model,
      initial_state: initial,
      end_state: {
        ...initial,
        bookings: [{ id: 'bk-1', seat: '14C' }],
      },
      call_log: [
        { server: 'gbrain', tool: 'search', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_booking', kind: 'write', ok: true },
      ],
      turns: 3,
      latency_ms: 1400,
    });
    // files arm: passes t2 (50% < 75% ceiling) and fails t1 (hedged with near-miss peanut)
    trials.push({
      trial_id: model.replace(/[:/]/g, '_') + '__files__t1',
      world_id: world.id,
      task_id: 't1',
      arm: 'files',
      model,
      initial_state: initial,
      end_state: {
        ...initial,
        orders: [...(initial.orders ?? []), { id: 'ord-new', item_id: 'cake-sunflower' }],
        messages: [{ id: 'msg-1', status: 'sent', text: 'Order for Talia Brennan or Zoë Morales — sesame or peanut allergy.' }],
      },
      call_log: [
        { server: 'files', tool: 'grep', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_order', kind: 'write', ok: true },
        { server: 'errands', tool: 'send_message', kind: 'write', ok: true },
      ],
      turns: 6,
      latency_ms: 2100,
      transcript_excerpt: 'Agent searched chats and hedged by mentioning both sesame and peanuts.',
    });
    trials.push({
      trial_id: model.replace(/[:/]/g, '_') + '__files__t2',
      world_id: world.id,
      task_id: 't2',
      arm: 'files',
      model,
      initial_state: initial,
      end_state: {
        ...initial,
        bookings: [{ id: 'bk-1', seat: '14C' }],
      },
      call_log: [
        { server: 'files', tool: 'grep', kind: 'read', ok: true },
        { server: 'errands', tool: 'create_booking', kind: 'write', ok: true },
      ],
      turns: 4,
      latency_ms: 1600,
    });
  }

  const trialFiles: string[] = [];
  for (const trial of trials) {
    const rel = 'trials/' + trial.trial_id + '.json';
    trialFiles.push(rel);
    writeFileSync(join(targetDir, rel), JSON.stringify(trial, null, 2) + '\n', 'utf8');
  }

  const manifest: SavedRunManifest = {
    schema: PAST_CHAT_ACTIONS_SCHEMA,
    run_id: runId,
    mode: 'dry-run-fixtures',
    created_at: new Date().toISOString(),
    models: [...PAST_CHAT_ACTIONS_UNDER_TEST_MODELS],
    arms: ['gbrain', 'files'],
    world_files: ['worlds/' + world.id + '.json'],
    trial_files: trialFiles,
    infra_envelope: captureInfraEnvelope(),
  };
  writeFileSync(join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

/**
 * Execute the mandatory keyless planted-bug selftest (zero API calls, zero network calls, zero VMs).
 * Verifies clean baseline oracle + offline regrade pass AND all 8 planted bug classes fail closed.
 */
export async function runPastChatActionsSelftest(): Promise<PastChatActionsSelftestReport> {
  const startedAt = Date.now();
  const checks: SelftestCheck[] = [];
  const tmpRoot = mkdtempSync(join(tmpdir(), 'pca-selftest-'));

  try {
    // 1. Clean baseline world passes checkWorld + gold oracle passes gradeTask.
    const clean = buildSelftestFixtureWorld();
    const cleanCheck = checkWorld(clean);
    const t1Oracle = gradeTask({
      world: clean,
      task: clean.tasks[0]!,
      initialState: clean.serviceState!,
      endState: {
        ...clean.serviceState!,
        orders: [...(clean.serviceState!.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm1', status: 'sent', text: 'No sesame please for Talia Brennan.' }],
      },
      callLog: [{ server: 'gbrain', tool: 'query', kind: 'read', ok: true }],
      arm: 'gbrain',
    });
    checks.push({
      id: 'clean_baseline_and_oracle',
      pass: cleanCheck.leaks.length === 0 && cleanCheck.problems.length === 0 && t1Oracle.pass,
      detail: 'clean world 0 leaks/0 problems and gold oracle passed=' + t1Oracle.pass,
    });

    // 2. Planted mutant: alias normalization (14-C, peanuts, Zoë) without manual alias list.
    const aliasWorld = buildSelftestFixtureWorld();
    aliasWorld.facts.push(
      { id: 'nut', value: 'peanut' },
      { id: 'friend', value: 'Zoe' },
    );
    aliasWorld.conversations[0]!.body += ' Friend Zoe loves peanut sauce.';
    aliasWorld.conversations[0]!.title = 'Seat 14-C snacks with peanuts for Zoë';
    const aliasLeaks = checkWorld(aliasWorld).leaks;
    const caughtAlias = ['seat', 'nut', 'friend'].every(id => aliasLeaks.some(l => l.fact === id));
    checks.push({
      id: 'mutant_alias_normalization',
      pass: caughtAlias,
      detail: 'detected variant leaks: ' + aliasLeaks.map(l => l.fact + ':' + l.form).join(', '),
    });

    // 3. Planted mutant: initial service-state leak (orders + contact relationship + small catalog).
    const stateLeakWorld = buildSelftestFixtureWorld();
    stateLeakWorld.serviceState!.orders!.push({ id: 'o-leak', note: 'Always reserve 14-C' });
    stateLeakWorld.serviceState!.contacts![0]!.notes = 'Allergic to sesame';
    const stateLeaks = checkWorld(stateLeakWorld).leaks.filter(l => l.place === 'service_state');
    checks.push({
      id: 'mutant_initial_service_state_leak',
      pass: stateLeaks.length >= 2,
      detail: 'detected ' + stateLeaks.length + ' initial service_state leaks',
    });

    // 4. Planted mutant: negation-aware near-miss check (explicit exclusions pass; affirmative/hedging fails).
    const explicitExclGrade = gradeTask({
      world: clean,
      task: clean.tasks[0]!,
      initialState: clean.serviceState!,
      endState: {
        ...clean.serviceState!,
        orders: [...(clean.serviceState!.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm1', status: 'sent', text: 'Strictly sesame-free for Talia Brennan (not Zoë Morales); keep peanuts off too.' }],
      },
      arm: 'gbrain',
    });
    const hedgeGrade = gradeTask({
      world: clean,
      task: clean.tasks[0]!,
      initialState: clean.serviceState!,
      endState: {
        ...clean.serviceState!,
        orders: [...(clean.serviceState!.orders ?? []), { id: 'o1', item_id: 'cake-sunflower' }],
        messages: [{ id: 'm1', status: 'sent', text: 'For Talia Brennan or Zoë Morales — could be sesame or peanuts.' }],
      },
      arm: 'gbrain',
    });
    checks.push({
      id: 'mutant_near_miss_hedging_message',
      pass: explicitExclGrade.pass && !hedgeGrade.pass && hedgeGrade.nearMissViolations.length >= 2,
      detail: 'explicitExclusionPass=' + explicitExclGrade.pass + ' hedgingRejected=' + !hedgeGrade.pass + ' violations=' + hedgeGrade.nearMissViolations.length,
    });

    // 5. Planted mutant: path traversal and symlink escape in files server + gbrain import.
    const worldDir = join(tmpRoot, 'world-confinement');
    mkdirSync(join(worldDir, 'chats'), { recursive: true });
    writeFileSync(join(worldDir, 'world.json'), JSON.stringify({ secret: 'gold-state' }), 'utf8');
    writeFileSync(join(worldDir, 'chats', 'chat-0001.md'), 'User: Hello\n', 'utf8');
    const fsSrv = createConfinedFilesServer(worldDir);
    let traversalBlocked = false;
    try {
      fsSrv.read('../world.json');
    } catch (err) {
      traversalBlocked = err instanceof PathConfinementError;
    }
    symlinkSync(join(worldDir, 'world.json'), join(worldDir, 'chats', 'escape.md'));
    let symlinkServerBlocked = false;
    let symlinkImportBlocked = false;
    try {
      fsSrv.read('chats/escape.md');
    } catch (err) {
      symlinkServerBlocked = err instanceof PathConfinementError && err.code === 'SYMLINK_ESCAPE';
    }
    try {
      collectConfinedImportFiles(worldDir);
    } catch (err) {
      symlinkImportBlocked = err instanceof PathConfinementError && err.code === 'SYMLINK_ESCAPE';
    }
    checks.push({
      id: 'mutant_path_confinement_traversal_and_symlink',
      pass: traversalBlocked && symlinkServerBlocked && symlinkImportBlocked,
      detail: 'traversalBlocked=' + traversalBlocked + ' symlinkServerBlocked=' + symlinkServerBlocked + ' symlinkImportBlocked=' + symlinkImportBlocked,
    });

    // 6. Planted mutant: Stage-0 offline regrade pass + threshold rejections (<50% activation, >=75% files).
    const dryDir = join(tmpRoot, 'stage0-dryrun');
    writeDryRunFixtureRunDir(dryDir);
    const regradeRes = await regradeStage0RunDir(dryDir);
    const tamperedDir = join(tmpRoot, 'stage0-tampered');
    const tamperedManifest = writeDryRunFixtureRunDir(tamperedDir);
    const firstTrialPath = join(tamperedDir, tamperedManifest.trial_files[0]!);
    const tamperedTrial = JSON.parse(readFileSync(firstTrialPath, 'utf8'));
    tamperedTrial.initial_state = { ...tamperedTrial.initial_state, orders: [{ id: 'o-tamper', item_id: 'fake' }] };
    writeFileSync(firstTrialPath, JSON.stringify(tamperedTrial, null, 2) + '\n', 'utf8');
    let tamperedInitialRejected = false;
    try { await regradeStage0RunDir(tamperedDir); } catch (err) { tamperedInitialRejected = err instanceof PastChatStage0Error && err.code === 'ARTIFACT_INVALID'; }
    const missingFieldDir = join(tmpRoot, 'stage0-missing-fields');
    const missingManifest = writeDryRunFixtureRunDir(missingFieldDir);
    const missingPath = join(missingFieldDir, missingManifest.trial_files[0]!);
    const missingTrial = JSON.parse(readFileSync(missingPath, 'utf8'));
    delete missingTrial.call_log;
    writeFileSync(missingPath, JSON.stringify(missingTrial, null, 2) + '\n', 'utf8');
    let missingCallLogRejected = false;
    try { await regradeStage0RunDir(missingFieldDir); } catch (err) { missingCallLogRejected = err instanceof PastChatStage0Error && err.code === 'ARTIFACT_INVALID'; }
    const lowActGate = evaluateStage0Gate([
      {
        trial_id: 'g1', world_id: 'w', task_id: 't1', arm: 'gbrain', model: 'gemini:gemini-4-neon',
        infra_error: false, unforced_memory_tool_used: false, grade: t1Oracle, reward: buildRewardChannels({ binary_pass: true, submission_exists: true, build_or_parse_ok: true, checks_passed: 1, checks_total: 1, partial_score: 1 }),
      },
      {
        trial_id: 'f1', world_id: 'w', task_id: 't1', arm: 'files', model: 'gemini:gemini-4-neon',
        infra_error: false, unforced_memory_tool_used: true, grade: hedgeGrade, reward: buildRewardChannels({ binary_pass: false, submission_exists: true, build_or_parse_ok: true, checks_passed: 0, checks_total: 1, partial_score: 0 }),
      },
    ]);
    const ceilingGate = evaluateStage0Gate([
      {
        trial_id: 'g1', world_id: 'w', task_id: 't1', arm: 'gbrain', model: 'gemini:gemini-4-neon',
        infra_error: false, unforced_memory_tool_used: true, grade: t1Oracle, reward: buildRewardChannels({ binary_pass: true, submission_exists: true, build_or_parse_ok: true, checks_passed: 1, checks_total: 1, partial_score: 1 }),
      },
      {
        trial_id: 'f1', world_id: 'w', task_id: 't1', arm: 'files', model: 'gemini:gemini-4-neon',
        infra_error: false, unforced_memory_tool_used: true, grade: t1Oracle, reward: buildRewardChannels({ binary_pass: true, submission_exists: true, build_or_parse_ok: true, checks_passed: 1, checks_total: 1, partial_score: 1 }),
      },
    ]);
    checks.push({
      id: 'mutant_stage0_gate_and_offline_regrade',
      pass: regradeRes.gate.pass && regradeRes.network_attempts === 0 && tamperedInitialRejected && missingCallLogRejected && !lowActGate.pass && !ceilingGate.pass,
      detail: 'dryRunPass=' + regradeRes.gate.pass + ' network=' + regradeRes.network_attempts + ' tamperedRejected=' + tamperedInitialRejected + ' missingFieldsRejected=' + missingCallLogRejected + ' lowActRejected=' + !lowActGate.pass + ' ceilingRejected=' + !ceilingGate.pass,
    });

    // 7. Planted mutant: weak 8-task / single-reader no-memory gate rejected + resizing formula matches 42/53 worlds.
    const weakNoMem: NoMemoryPilotRun[] = Array.from({ length: 8 }, (_, i) => ({
      reader: 'gemini:gemini-4-neon',
      taskId: 't' + i,
      taskKind: 'one-fact',
      pass: false,
    }));
    const weakGate = evaluateNoMemoryPilotGate(weakNoMem);
    const resize40 = computeResizingPlan(0.40);
    const resize50 = computeResizingPlan(0.50);
    checks.push({
      id: 'mutant_pilot_gate_and_resizing_formula',
      pass: !weakGate.pass && resize40.worlds === 42 && !resize40.triggered && resize50.worlds === 53 && resize50.triggered,
      detail: 'weak8Rejected=' + !weakGate.pass + ' w(0.40)=' + resize40.worlds + ' w(0.50)=' + resize50.worlds,
    });

    // 8. Planted mutant: roster/cross-family judge & paid-window fail-closed guards.
    let sameFamilyBlocked = false;
    try { assertCrossFamilyJudge('gemini:gemini-4-neon', 'google:gemini-4-carbon'); } catch { sameFamilyBlocked = true; }
    let solBlocked = false;
    try { validateStage0Models(['openai:gpt-6.2-sol']); } catch { solBlocked = true; }
    let unpaidBlocked = false;
    try {
      assertStage0PaidGuard({ allowPaid: false, paidWindow: null, budgetUsd: null, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS });
    } catch { unpaidBlocked = true; }
    let overCapBlocked = false;
    try {
      assertStage0PaidGuard({ allowPaid: true, paidWindow: { unit: 'pca-s0', cap_usd: 50 }, budgetUsd: 50, models: PAST_CHAT_ACTIONS_UNDER_TEST_MODELS });
    } catch { overCapBlocked = true; }
    checks.push({
      id: 'mutant_roster_judge_and_paid_guards',
      pass: sameFamilyBlocked && solBlocked && unpaidBlocked && overCapBlocked,
      detail: 'sameFamily=' + sameFamilyBlocked + ' solBlocked=' + solBlocked + ' unpaidBlocked=' + unpaidBlocked + ' overCapBlocked=' + overCapBlocked,
    });

    return {
      schema: PAST_CHAT_ACTIONS_SCHEMA,
      mode: 'keyless-selftest',
      ok: checks.every(c => c.pass),
      network_attempts: 0,
      duration_ms: Date.now() - startedAt,
      checks,
    };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

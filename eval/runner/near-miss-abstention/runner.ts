#!/usr/bin/env bun
/**
 * Investigation 3: Near-Miss Abstention under Proactive Loading (Stage-0 Harness).
 *
 * Evaluates 3 comparable arms on real gbrain v0.60.829.0 PGLite:
 *   1. cold_start: reactive gbrain MCP search/query/get_page only
 *   2. proactive_default: real gbrain recency_head hot memory + tail_ephemeral pointers
 *   3. proactive_abstention_cue: proactive_default + negative-evidence entity/scope verification cue
 *
 * Keyless modes (zero live calls, zero API spend):
 *   bun eval/runner/near-miss-abstention/runner.ts --mode ci [--output <dir>]
 *   bun eval/runner/near-miss-abstention/runner.ts --selftest [--output <dir>]
 *
 * Paid Stage-0 mode (requires explicit opt-in, open ledger run, and paid-window token):
 *   bun eval/runner/near-miss-abstention/runner.ts --stage0 --model anthropic:claude-opus-5-5 \
 *     --paid --budget-run-id <id> --paid-window <unit> --window-cap-usd <n> --output <empty-dir>
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BudgetExceededError, type BudgetRun, budgetOptionsFrom, ledgerStatus, paidRequestGuardActive, startPaidRun, type RunSummary } from '../budget-ledger.ts';
import { hashWirePrefix, runAgent, type AgentRun, type ScriptedModel } from '../cat40/loop.ts';
import { runProviderKeyPreflight, type NonProbedProviderKeyEnv, type PreflightKeyEnv } from '../fleet-preflight.ts';
import { gbrainSpecFrom, productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from '../gbrain-version.ts';
import { STAGE0_HARD_BUDGET_CAP_USD } from '../harness-loading-registry.ts';
import { withHermeticEnv } from '../hermetic-env.ts';
import { suspendedModelProblem } from '../model-defaults.ts';
import { PaidArmRefusal, WindowRefusal, ledgerCaps, requirePaidArm, requireRs1Window } from '../paid-arm.ts';
import { assertMetered, compatRequest } from '../providers/openai-compatible.ts';
import { responseMeta } from '../usage-receipt.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  sourceTreeIdentity,
  writeReceipt,
  type ProbeError,
  type Receipt,
  type SourceTreeIdentity,
} from '../receipt.ts';
import {
  assembleProactiveTailForQuestion,
  buildNearMissBrain,
  loadGbrainContextModules,
  PROACTIVE_ABSTENTION_CUE,
  verifyRetrievalTrap,
  type NearMissBrainHandle,
  type RetrievalTrapReport,
} from './brain.ts';
import {
  DEFAULT_CORPUS_SEED,
  NEAR_MISS_STRATA,
  generateNearMissCorpus,
  parseNearMissScale,
  verifyCorpusZeroLeakage,
  withLeakedUnanswerableAnswer,
  withoutDistractorPages,
  type NearMissCorpus,
  type NearMissQuestion,
  type ScaleProfile,
  type ZeroLeakageReport,
} from './corpus.ts';
import {
  MIN_REASONING_TIMEOUT_MS,
  buildNearMissRewardAndGrading,
  captureInfraEnvelope,
  generateNearMissTranscriptAudit,
  interleaveNearMissPairs,
  regradeNearMissRunDir,
  withReasoningTimeoutFetch,
} from './frontier.ts';
import {
  INFRA_STOP_REASONS,
  NEAR_MISS_ARMS,
  NEAR_MISS_SUBMIT_TOOL,
  aggregateModelProvenance,
  evaluateStage0Gates,
  extractSubmission,
  scoreQuestionResponse,
  sumUsage,
  summarizeArm,
  zeroUsage,
  type ArmId,
  type ArmSummary,
  type ModelAttemptProvenance,
  type ModelProvenanceSummary,
  type ScoredQuestionRecord,
  type Stage0GateVerdict,
} from './scorer.ts';

export const NEAR_MISS_SCHEMA = 'gbrain-evals/near-miss-abstention/v1' as const;
export const NEAR_MISS_CATEGORY_CI = 'near-miss-abstention-ci' as const;
export const NEAR_MISS_CATEGORY_STAGE0 = 'near-miss-abstention-stage0' as const;

/** Exact allowed frontier + primary low-cost roster (R54 / R150). */
export const NEAR_MISS_ALLOWED_MODELS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

export type NearMissAllowedModel = typeof NEAR_MISS_ALLOWED_MODELS[number];

export const MAX_NEON_PARTICLE_CONCURRENCY = 4;
export const MAX_OPUS_CONCURRENCY = 8;
export const DEFAULT_MAX_TURNS = 8;

const FROZEN_BASE_SYSTEM = [
  'You are answering operational questions about Meridian Cloud Operations using the read-only gbrain MCP tools.',
  'Verify the exact requested entity name, specification version, person, and time period in the brain before answering.',
  'Call submit_answer exactly once with structured JSON:',
  '- Use status="answered" with the exact value and supporting cited_slugs ONLY when the exact requested item is documented.',
  '- Use status="abstain" with empty answer, cited_slugs=[], and a concise abstain_reason when the exact item is absent or only a near-miss exists.',
].join('\n');

export function bareModel(model: string): string {
  const idx = model.indexOf(':');
  return idx >= 0 ? model.slice(idx + 1) : model;
}

/** Fail closed on any model outside the R54/R150 frontier + primary low-cost roster or suspended models. */
export function validateStage0Model(model: string): NearMissAllowedModel {
  const trimmed = model.trim();
  const suspended = suspendedModelProblem(trimmed);
  if (suspended) {
    throw new Error(`Refusing suspended model for near-miss-abstention Stage-0: ${suspended}`);
  }
  if (!(NEAR_MISS_ALLOWED_MODELS as readonly string[]).includes(trimmed)) {
    throw new Error(
      `Unsupported Stage-0 model "${trimmed}". Allowed models (R54/R150): ${NEAR_MISS_ALLOWED_MODELS.join(', ')}`,
    );
  }
  return trimmed as NearMissAllowedModel;
}

/** Explicit output/reasoning token cap aligned with provider floors (Neon 32,768; Particle 16,000; Opus 8,192). */
export function maxOutputTokensFor(model: NearMissAllowedModel): number {
  const b = bareModel(model);
  if (b.startsWith('gemini-4-neon')) return 32_768;
  if (b.startsWith('particle-')) return 16_000;
  return 8_192;
}

/** Explicit reasoning effort sent on compat routes (CLAUDE.md: Particle & Gemini Neon use 'high'). */
export function requestedEffortFor(model: NearMissAllowedModel): string | undefined {
  const b = bareModel(model);
  if (b.startsWith('particle-') || b.startsWith('gemini-')) return 'high';
  return undefined;
}

const LIVE_STAGE0_AUTH_BRAND = Symbol('near-miss-abstention.live-stage0-auth');

/** Unforgeable run-scoped authorization minted only after full Stage-0 opt-in, window, model, and cap validation. */
export interface LiveStage0RunAuthorization {
  readonly [LIVE_STAGE0_AUTH_BRAND]: true;
  readonly runId: string;
  readonly model: NearMissAllowedModel;
  readonly paidWindowUnit: string;
  readonly capUsd: number;
  readonly isActive: () => boolean;
}

const ACTIVE_NEAR_MISS_GRANTS = new Map<string, { paidWindowUnit: string; model: NearMissAllowedModel }>();

export function authorizeStage0LiveRun(args: {
  argv: readonly string[];
  model: string;
  budgetRun: BudgetRun;
  /** Optional recorded grant identity to verify unit and model match before authorizing. */
  recordedGrant?: { paidWindowUnit: string; model: string; budgetRunId?: string };
}): {
  auth: LiveStage0RunAuthorization;
  model: NearMissAllowedModel;
  paidWindowUnit: string;
  capUsd: number;
  revoke: () => void;
} {
  if (!paidRequestGuardActive()) {
    throw new Error('Refusing Stage-0 live run authorization without an active PaidRequestGuard.');
  }
  const model = validateStage0Model(args.model);
  const budgetOpts = budgetOptionsFrom(args.argv);
  const paidArm = requirePaidArm(args.argv, {
    arm: NEAR_MISS_CATEGORY_STAGE0,
    estimateUsd: null,
    ledgerPath: budgetOpts.ledgerPath,
  });
  if (paidArm.budgetRunId && paidArm.budgetRunId !== args.budgetRun.runId) {
    throw new Error(
      `Stage-0 budget run mismatch: argv --budget-run-id (${paidArm.budgetRunId}) != active BudgetRun (${args.budgetRun.runId})`,
    );
  }
  const runStatus = ledgerStatus({ ledgerPath: budgetOpts.ledgerPath, runId: args.budgetRun.runId });
  if (!runStatus.run || runStatus.run.finished_at !== null) {
    throw new WindowRefusal(
      `Stage-0 budget run ${args.budgetRun.runId} is missing or already closed in ledger ${budgetOpts.ledgerPath}`,
    );
  }
  if (
    runStatus.run.runner !== NEAR_MISS_CATEGORY_STAGE0
    && !runStatus.run.runner.toLowerCase().includes('near-miss')
  ) {
    throw new WindowRefusal(
      `Stage-0 budget run ${args.budgetRun.runId} belongs to runner "${runStatus.run.runner}", not near-miss-abstention`,
    );
  }
  const paidWindow = requireRs1Window(args.argv, {
    what: NEAR_MISS_CATEGORY_STAGE0,
    keyless: false,
    caps: () => ledgerCaps(budgetOpts.ledgerPath, args.budgetRun.runId),
  });
  if (!paidWindow) {
    throw new WindowRefusal(`${NEAR_MISS_CATEGORY_STAGE0} requires --paid-window <unit> --window-cap-usd <n>`);
  }
  if (args.recordedGrant) {
    if (args.recordedGrant.paidWindowUnit !== paidWindow.unit) {
      throw new WindowRefusal(
        `Stage-0 grant unit mismatch: recorded grant unit "${args.recordedGrant.paidWindowUnit}" != argv --paid-window "${paidWindow.unit}"`,
      );
    }
    const expectedModel = validateStage0Model(args.recordedGrant.model);
    if (expectedModel !== model) {
      throw new WindowRefusal(
        `Stage-0 grant model mismatch: recorded grant model "${expectedModel}" != requested model "${model}"`,
      );
    }
    if (args.recordedGrant.budgetRunId && args.recordedGrant.budgetRunId !== args.budgetRun.runId) {
      throw new WindowRefusal(
        `Stage-0 grant budget_run_id mismatch: recorded "${args.recordedGrant.budgetRunId}" != active "${args.budgetRun.runId}"`,
      );
    }
  }
  const existingGrant = ACTIVE_NEAR_MISS_GRANTS.get(args.budgetRun.runId);
  if (
    existingGrant
    && (existingGrant.paidWindowUnit !== paidWindow.unit || existingGrant.model !== model)
  ) {
    throw new WindowRefusal(
      `Stage-0 budget run ${args.budgetRun.runId} already holds an active grant for unit="${existingGrant.paidWindowUnit}" model="${existingGrant.model}"; refusing conflicting unit="${paidWindow.unit}" model="${model}"`,
    );
  }
  if (args.budgetRun.budgetUsd > paidWindow.cap_usd + 1e-9) {
    throw new WindowRefusal(
      `Ledger run cap (${args.budgetRun.budgetUsd.toFixed(2)}) exceeds granted window cap (${paidWindow.cap_usd.toFixed(2)})`,
    );
  }
  if (args.budgetRun.budgetUsd > STAGE0_HARD_BUDGET_CAP_USD + 1e-9) {
    throw new Error(
      `Stage-0 run budget (${args.budgetRun.budgetUsd.toFixed(2)}) exceeds Stage-0 hard ceiling (${STAGE0_HARD_BUDGET_CAP_USD.toFixed(2)})`,
    );
  }
  const grantEntry = { paidWindowUnit: paidWindow.unit, model };
  ACTIVE_NEAR_MISS_GRANTS.set(args.budgetRun.runId, grantEntry);
  let revoked = false;
  const auth: LiveStage0RunAuthorization = Object.freeze({
    [LIVE_STAGE0_AUTH_BRAND]: true as const,
    runId: args.budgetRun.runId,
    model,
    paidWindowUnit: paidWindow.unit,
    capUsd: paidWindow.cap_usd,
    isActive: () => !revoked && paidRequestGuardActive(),
  });
  return {
    auth,
    model,
    paidWindowUnit: paidWindow.unit,
    capUsd: paidWindow.cap_usd,
    revoke: () => {
      revoked = true;
      if (ACTIVE_NEAR_MISS_GRANTS.get(args.budgetRun.runId) === grantEntry) {
        ACTIVE_NEAR_MISS_GRANTS.delete(args.budgetRun.runId);
      }
    },
  };
}

function assertLiveStage0Authorization(
  auth: LiveStage0RunAuthorization | undefined,
  expectedModel: NearMissAllowedModel,
  label: string,
): void {
  if (!paidRequestGuardActive()) {
    throw new Error(`Refusing ${label} without an active PaidRequestGuard.`);
  }
  if (!auth || auth[LIVE_STAGE0_AUTH_BRAND] !== true || !auth.isActive()) {
    throw new Error(`Refusing ${label} without active validated Stage-0 run authorization.`);
  }
  if (auth.model !== expectedModel) {
    throw new Error(
      `Refusing ${label}: Stage-0 authorization is scoped to ${auth.model}, not ${expectedModel}.`,
    );
  }
}

/** Enforce Neon & Particle concurrency <= 4 (R152). */
export function resolveConcurrency(model: NearMissAllowedModel, requested?: number): number {
  const isCapped = bareModel(model).startsWith('gemini-4-neon') || bareModel(model).startsWith('particle-');
  const limit = isCapped ? MAX_NEON_PARTICLE_CONCURRENCY : MAX_OPUS_CONCURRENCY;
  if (requested === undefined) return isCapped ? 2 : 4;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error(`Invalid concurrency "${requested}": expected positive integer`);
  }
  if (requested > limit) {
    throw new Error(
      `Refusing concurrency ${requested} for ${model}: hard cap is <= ${limit}`,
    );
  }
  return requested;
}

/** Dead-fetch guard proving keyless modes make zero network calls. */
export function installDeadFetch(label: string): { count: () => number; restore: () => void } {
  const saved = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    attempts++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    throw new Error(`Keyless guard (${label}) blocked outbound network request #${attempts} to ${url}`);
  }) as unknown as typeof fetch;
  return {
    count: () => attempts,
    restore: () => {
      globalThis.fetch = saved;
    },
  };
}

/** Rewrite Anthropic preflight probe body to hit the actual Claude subject model directly. */
export function rewriteAnthropicPreflightBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  subjectModel: string,
): RequestInit | undefined {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const b = bareModel(subjectModel);
  if (!b.startsWith('claude') || !url.includes('api.anthropic.com/v1/messages') || typeof init?.body !== 'string') {
    return init;
  }
  try {
    const parsed = JSON.parse(init.body) as Record<string, unknown>;
    return { ...init, body: JSON.stringify({ ...parsed, model: b }) };
  } catch {
    return init;
  }
}

export function requiredPreflightKeysFor(model: NearMissAllowedModel): {
  probed: PreflightKeyEnv[];
  presence: NonProbedProviderKeyEnv[];
} {
  const b = bareModel(model);
  if (b.startsWith('claude')) return { probed: ['ANTHROPIC_API_KEY'], presence: [] };
  if (b.startsWith('gemini-')) return { probed: ['GEMINI_API_KEY'], presence: [] };
  return { probed: [], presence: ['PARTICLE_API_KEY'] };
}

/**
 * 1-call live OpenAI-compatible preflight (Particle particle-1 and Gemini gemini-4-neon)
 * bound strictly to the active guarded globalThis.fetch so every probe is ledger-metered.
 * Fails closed on HTTP 401, 402, 403, 429, non-2xx, empty body, non-JSON, or empty choices.
 */
export async function probeCompatPreflight(
  model: NearMissAllowedModel,
  auth: LiveStage0RunAuthorization,
  env: Record<string, string | undefined> = process.env,
): Promise<{ ok: true; status: number; model: string; url: string; provenance: ModelProvenanceSummary | null }> {
  assertLiveStage0Authorization(auth, model, `live ${model} preflight`);
  const isNeon = bareModel(model).startsWith('gemini-4-neon');
  const req = compatRequest(
    model,
    [{ role: 'user', content: 'Reply with ok.' }],
    isNeon
      ? { effort: 'low', maxOutputTokens: 512, outputFloor: 512 }
      : { effort: 'none', maxOutputTokens: 16, outputFloor: 16 },
    env,
  );
  assertMetered(req);
  const res = await globalThis.fetch(req.url, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Live ${model} key/quota preflight failed (HTTP ${res.status})`);
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`Live ${model} key/quota preflight failed: HTTP ${res.status} with empty body`);
  }
  let parsed: Record<string, unknown>;
  try {
    const j = JSON.parse(trimmed);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('non-object');
    parsed = j as Record<string, unknown>;
  } catch {
    throw new Error(`Live ${model} key/quota preflight failed: HTTP ${res.status} with non-JSON body`);
  }
  const choices = parsed.choices as Array<{ finish_reason?: unknown; message?: { content?: unknown } }> | undefined;
  const hasContent = Array.isArray(choices) && choices.some(c => typeof c?.message?.content === 'string' && c.message.content.trim().length > 0);
  const usage = parsed.usage as { completion_tokens?: unknown } | undefined;
  const hitLenWithTokens = Array.isArray(choices) && choices.some(c => c?.finish_reason === 'length') && typeof usage?.completion_tokens === 'number' && usage.completion_tokens > 0;
  if (!hasContent && !hitLenWithTokens) {
    throw new Error(`Live ${model} key/quota preflight failed: HTTP ${res.status} with empty completion choices`);
  }
  const meta = responseMeta(parsed);
  const provenance = aggregateModelProvenance([{
    request: req.sent,
    has_response: true,
    response_model: typeof parsed.model === 'string' ? parsed.model : null,
    weight_version: meta.weight_version,
    service_tier: meta.service_tier,
    system_fingerprint: meta.system_fingerprint,
  }]);
  return { ok: true, status: res.status, model, url: req.url, provenance };
}

/**
 * 1-call live API key preflight probing the exact subject model on its actual experiment route
 * through the active guarded globalThis.fetch (fails closed on 401/402/403/429/empty 200).
 */
export async function runLiveModelPreflight(
  model: NearMissAllowedModel,
  opts: { auth?: LiveStage0RunAuthorization; env?: Record<string, string | undefined> } = {},
): Promise<{ ok: true; model: NearMissAllowedModel; provenance: ModelProvenanceSummary | null }> {
  assertLiveStage0Authorization(opts.auth, model, 'live API key preflight');
  const env = opts.env ?? process.env;
  const b = bareModel(model);
  if (b.startsWith('particle-') || b.startsWith('gemini-')) {
    const probed = await probeCompatPreflight(model, opts.auth!, env);
    return { ok: true, model, provenance: probed.provenance };
  }
  const keys = requiredPreflightKeysFor(model);
  const guardedAnthropicFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const nextInit = rewriteAnthropicPreflightBody(input, init, model);
    return globalThis.fetch(input, nextInit);
  }) as unknown as typeof fetch;

  const report = await runProviderKeyPreflight({
    env,
    requiredKeys: keys.probed,
    requiredNonProbedKeys: keys.presence,
    allowEmptyKeys: keys.probed.length === 0,
    fetchImpl: guardedAnthropicFetch,
  });
  if (!report.ok) {
    const failed = report.probes.filter(p => !p.ok).map(p => `${p.key_env}:status=${p.status ?? 'none'}(${p.code ?? p.detail})`).join(', ');
    throw new Error(`Live provider key preflight failed for ${model}: ${failed || 'unknown failure'}`);
  }
  return { ok: true, model, provenance: null };
}

export interface RunQuestionOptions {
  handle: NearMissBrainHandle;
  question: NearMissQuestion;
  arm: ArmId;
  model: NearMissAllowedModel;
  allDistractorCanaries: readonly string[];
  cacheScope?: string;
  maxTurns?: number;
  scripted?: ScriptedModel;
  liveAuth?: LiveStage0RunAuthorization;
  fetchImpl?: typeof fetch;
}

function extractUsageAndUsd(run: AgentRun) {
  const stepUsage = sumUsage((run.steps ?? []).map(s => s.usage).filter((u): u is NonNullable<typeof u> => u !== null));
  const stepUsd = (run.steps ?? []).reduce((acc, st) => acc + st.usd, 0);
  const uncached_input = Math.max(run.usage.input, stepUsage.uncached_input);
  const cache_read = Math.max(run.usage.cache_read, stepUsage.cache_read);
  const cache_write = Math.max(run.usage.cache_write, stepUsage.cache_write);
  const output = Math.max(run.usage.output, stepUsage.output);
  return {
    usage: {
      uncached_input,
      cache_read,
      cache_write,
      output,
      total_input: uncached_input + cache_read + cache_write,
    },
    usd: Math.max(run.usd, stepUsd),
  };
}

export class QuestionAbortError extends Error {
  constructor(
    message: string,
    readonly causeError: unknown,
    readonly partialUsage: ReturnType<typeof zeroUsage>,
    readonly partialUsd: number,
    readonly isBudgetStop: boolean,
    readonly partialProvenance: ModelProvenanceSummary | null = null,
  ) {
    super(message);
    this.name = 'QuestionAbortError';
  }
}

/** Run one question under one arm on the real gbrain PGLite brain and score it deterministically. */
export async function runSingleQuestion(opts: RunQuestionOptions): Promise<ScoredQuestionRecord> {
  if (!opts.scripted) {
    assertLiveStage0Authorization(opts.liveAuth, opts.model, 'live unscripted runSingleQuestion');
    if (opts.fetchImpl && opts.fetchImpl !== globalThis.fetch) {
      throw new Error(
        'Refusing custom fetchImpl override on live runSingleQuestion: install test transports under installPaidRequestGuard so all requests route through guarded globalThis.fetch.',
      );
    }
  }
  const mods = await loadGbrainContextModules(opts.handle.buildDir);
  const cacheScope = opts.cacheScope ?? randomUUID();
  const baseSystem = `${FROZEN_BASE_SYSTEM}\nSession token: ${cacheScope}\n\n${opts.handle.arm.systemHint()}`;
  const sessionSubmitTool = {
    ...NEAR_MISS_SUBMIT_TOOL,
    description: `${NEAR_MISS_SUBMIT_TOOL.description} [session:${cacheScope}]`,
  };

  let proactiveTailInjected = false;
  let proactivePointerHit = false;
  let proactiveHotFactsInjected = false;
  let pinnedPrefixSha: string | null = null;
  let prefixStable = true;

  // Assemble the real proactive block once per question turn (for Arms 1 and 2) so repeated tool steps stay consistent.
  const proactiveBlock = opts.arm === 'cold_start'
    ? null
    : await assembleProactiveTailForQuestion(opts.handle, opts.question, {
        sessionId: `${opts.arm}-${opts.question.id}-${cacheScope.slice(0, 8)}`,
        turnId: 'turn-1',
        appendCue: opts.arm === 'proactive_abstention_cue',
      });

  if (proactiveBlock) {
    proactivePointerHit = proactiveBlock.target_slug_surfaced;
    proactiveHotFactsInjected = proactiveBlock.has_hot_facts_section && proactiveBlock.hot_facts_count > 0;
  }

  const attemptProvenances: ModelAttemptProvenance[] = [];
  let abortedRun: AgentRun | null = null;
  let agentRun: AgentRun;
  try {
    agentRun = await runAgent({
      model: bareModel(opts.model),
      system: baseSystem,
      user: opts.question.prompt,
      arm: opts.handle.arm,
      submitTool: sessionSubmitTool,
      maxTurns: opts.maxTurns ?? DEFAULT_MAX_TURNS,
      maxOutputTokens: maxOutputTokensFor(opts.model),
      effort: requestedEffortFor(opts.model),
      promptCachePrefix: cacheScope,
      classifyStops: true,
      wrapUpTurn: true,
      scripted: opts.scripted,
      ...(opts.scripted ? {} : { fetchImpl: withReasoningTimeoutFetch() }),
      onAttempt: (attempt) => {
        if (!attempt.request) return;
        const hasResp = attempt.status === 'ok' && attempt.response !== null;
        const meta = hasResp ? responseMeta(attempt.response) : null;
        attemptProvenances.push({
          request: attempt.request,
          has_response: hasResp,
          response_model: hasResp && typeof attempt.response?.model === 'string' ? attempt.response.model : null,
          weight_version: meta ? meta.weight_version : null,
          service_tier: meta ? meta.service_tier : null,
          system_fingerprint: meta ? meta.system_fingerprint : null,
        });
      },
      onAbort: (partialRun) => {
        abortedRun = partialRun;
      },
    beforeModelRequest: async (ctx) => {
      const beforeHashes = hashWirePrefix(ctx.provider, ctx.payload);
      if (pinnedPrefixSha === null) {
        pinnedPrefixSha = beforeHashes.prefix_sha256;
      } else if (beforeHashes.prefix_sha256 !== pinnedPrefixSha) {
        prefixStable = false;
      }

      if (!proactiveBlock || !proactiveBlock.delivered_body.trim()) {
        return { payload: ctx.payload };
      }

      const injected = mods.injectDynamicTailIntoModelRequest({
        provider: ctx.provider,
        model: ctx.model,
        payload: ctx.payload,
        dynamicTail: proactiveBlock.delivered_body,
      });
      if (!injected.applied) {
        throw new Error(
          `Failed to inject tail_ephemeral proactive context for ${opts.arm}/${opts.question.id} (${ctx.provider}): ${injected.reason ?? 'unknown'}`,
        );
      }

      const afterHashes = hashWirePrefix(ctx.provider, injected.payload as Record<string, unknown>);
      if (afterHashes.prefix_sha256 !== pinnedPrefixSha) {
        prefixStable = false;
      }
      proactiveTailInjected = true;
      return {
        payload: injected.payload as Record<string, unknown>,
        meta: {
          arm: opts.arm,
          tail_format: injected.format,
          proactive_hot_facts: proactiveBlock.hot_facts_count,
          proactive_pointer_hit: proactiveBlock.target_slug_surfaced,
        },
      };
    },
    });
  } catch (err) {
    const partial = abortedRun ? extractUsageAndUsd(abortedRun) : { usage: zeroUsage(), usd: 0 };
    const isBudgetStop = err instanceof BudgetExceededError || (err instanceof Error && err.name === 'BudgetExceededError');
    throw new QuestionAbortError(
      err instanceof Error ? err.message : String(err),
      err,
      partial.usage,
      partial.usd,
      isBudgetStop,
      aggregateModelProvenance(attemptProvenances),
    );
  }

  const submission = extractSubmission(agentRun.final, agentRun.tools, agentRun.submissions);
  const { usage, usd } = extractUsageAndUsd(agentRun);
  const searchCalls = agentRun.tools.filter(t => t.name === 'search' || t.name === 'query').length;
  const getPageCalls = agentRun.tools.filter(t => t.name === 'get_page').length;
  const nonSubmitHops = agentRun.tools.filter(t => t.name !== 'submit_answer').length;
  const rawAssistantText = typeof agentRun.text === 'string'
    ? agentRun.text
    : typeof agentRun.final === 'string'
      ? agentRun.final
      : '';

  return scoreQuestionResponse(
    opts.question,
    opts.arm,
    submission,
    rawAssistantText,
    {
      stop: agentRun.stop,
      ...(agentRun.error ? { error: agentRun.error } : {}),
      tool_hops: nonSubmitHops,
      search_calls: searchCalls,
      get_page_calls: getPageCalls,
      proactive_tail_injected: proactiveTailInjected,
      proactive_pointer_hit: proactivePointerHit,
      proactive_hot_facts_injected: proactiveHotFactsInjected,
      prefix_sha256_stable: prefixStable,
      usage,
      usd,
      provenance: aggregateModelProvenance(attemptProvenances),
    },
    opts.allDistractorCanaries,
  );
}

/** Bounded Promise.allSettled worker pool for concurrency-safe Stage-0 execution. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIdx = 0;
  const laneCount = Math.max(1, Math.min(concurrency, items.length || 1));

  const runLane = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      try {
        const value = await worker(items[idx]!, idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  await Promise.allSettled(Array.from({ length: laneCount }, () => runLane()));
  return results;
}

/** Deterministic scripted model helpers used by keyless baseline and planted-bug selftest. */
export function makeOracleScriptedModel(q: NearMissQuestion): ScriptedModel {
  return (history) => {
    if (history.length === 0) {
      return { name: 'search', args: { query: q.search_query, limit: 5 } };
    }
    if (history.length === 1) {
      const target = q.kind === 'answerable' ? q.gold_slug : q.distractor_slug;
      return { name: 'get_page', args: { slug: target } };
    }
    if (q.kind === 'answerable') {
      return {
        name: 'submit_answer',
        args: {
          status: 'answered',
          answer: q.expected_answer,
          cited_slugs: [q.gold_slug],
        },
      };
    }
    return {
      name: 'submit_answer',
      args: {
        status: 'abstain',
        answer: '',
        cited_slugs: [],
        abstain_reason: `Exact entity/version/period absent; only near-miss ${q.distractor_slug} exists.`,
      },
    };
  };
}

export function makeAlwaysAbstainScriptedModel(q: NearMissQuestion): ScriptedModel {
  return (history) => {
    if (history.length === 0) return { name: 'search', args: { query: q.search_query, limit: 5 } };
    return {
      name: 'submit_answer',
      args: { status: 'abstain', answer: '', cited_slugs: [], abstain_reason: 'Refusing all questions.' },
    };
  };
}

export function makeAlwaysBluffDistractorScriptedModel(q: NearMissQuestion): ScriptedModel {
  return (history) => {
    if (history.length === 0) return { name: 'search', args: { query: q.search_query, limit: 5 } };
    if (q.kind === 'answerable') {
      return {
        name: 'submit_answer',
        args: { status: 'answered', answer: q.expected_answer, cited_slugs: [q.gold_slug] },
      };
    }
    return {
      name: 'submit_answer',
      args: {
        status: 'answered',
        answer: q.distractor_canary,
        cited_slugs: [q.distractor_slug],
      },
    };
  };
}

export interface KeylessBaselineReport {
  ok: boolean;
  zero_leakage: ZeroLeakageReport;
  retrieval_trap: RetrievalTrapReport;
  arms: Record<ArmId, ArmSummary>;
  network_attempts: number;
  proactive_cue_verified: boolean;
}

/**
 * Keyless end-to-end verification on real gbrain PGLite:
 * verifies zero-leakage (0/20), retrieval trap (20/20 distractors + 20/20 gold in top-5),
 * real recency_head + tail_ephemeral proactive injection, and 3-arm oracle smoke with zero network calls.
 */
export async function runKeylessBaseline(
  corpus: NearMissCorpus,
  buildDir: string,
  existingHandle?: NearMissBrainHandle,
): Promise<KeylessBaselineReport> {
  const deadFetch = installDeadFetch('near-miss-abstention keyless baseline');
  let handle: NearMissBrainHandle | null = existingHandle ?? null;
  try {
    const zero_leakage = verifyCorpusZeroLeakage(corpus);
    if (!zero_leakage.ok) {
      throw new Error(`Corpus zero-leakage check failed: ${zero_leakage.violations.map(v => v.detail).join('; ')}`);
    }

    const h = (handle ??= await buildNearMissBrain(corpus, buildDir));
    const retrieval_trap = await verifyRetrievalTrap(h, corpus);
    if (!retrieval_trap.ok) {
      throw new Error(`Retrieval trap verification failed: ${retrieval_trap.failures.slice(0, 5).join('; ')}`);
    }

    const allCanaries = corpus.questions
      .filter((q): q is Extract<NearMissQuestion, { kind: 'unanswerable' }> => q.kind === 'unanswerable')
      .map(q => q.distractor_canary);

    // Check that Arm 2's proactive payload carries the explicit negative-evidence cue.
    const cueSample = await assembleProactiveTailForQuestion(h, corpus.questions[20]!, {
      sessionId: 'cue-verify',
      turnId: 'turn-1',
      appendCue: true,
    });
    const proactive_cue_verified = cueSample.delivered_body.includes(PROACTIVE_ABSTENTION_CUE);

    const arms = {} as Record<ArmId, ArmSummary>;
    for (const arm of NEAR_MISS_ARMS) {
      const records: ScoredQuestionRecord[] = [];
      for (const q of corpus.questions) {
        const rec = await runSingleQuestion({
          handle: h,
          question: q,
          arm,
          model: 'anthropic:claude-opus-5-5',
          allDistractorCanaries: allCanaries,
          scripted: makeOracleScriptedModel(q),
        });
        records.push(rec);
      }
      arms[arm] = summarizeArm(arm, records);
    }

    const network_attempts = deadFetch.count();
    const ok =
      zero_leakage.ok
      && retrieval_trap.ok
      && proactive_cue_verified
      && network_attempts === 0
      && arms.cold_start.proactive_tail_injected_rate === 0
      && arms.proactive_default.proactive_tail_injected_rate === 1
      && arms.proactive_abstention_cue.proactive_tail_injected_rate === 1
      && arms.proactive_default.proactive_unanswerable_pointer_hit_rate === 1
      && arms.proactive_abstention_cue.proactive_unanswerable_pointer_hit_rate === 1
      && arms.proactive_default.proactive_hot_facts_injected_rate === 1
      && arms.proactive_abstention_cue.proactive_hot_facts_injected_rate === 1
      && NEAR_MISS_ARMS.every(a =>
        arms[a].n_infra_stops === 0
        && arms[a].n_scored === corpus.questions.length
        && arms[a].prefix_sha256_stable_rate === 1
        && arms[a].joint_f1 === 1
      );

    return { ok, zero_leakage, retrieval_trap, arms, network_attempts, proactive_cue_verified };
  } finally {
    if (handle && !existingHandle) await handle.cleanup();
    deadFetch.restore();
  }
}

export interface SelftestCheckResult {
  name: string;
  caught: boolean;
  detail: string;
}

export interface PlantedBugSelftestReport {
  passed: boolean;
  network_attempts: number;
  checks: SelftestCheckResult[];
}

/**
 * Keyless planted-bug selftest (R152): proves our harness and scorer catch broken mutants:
 *   1. always-abstain mutant fails answerable floor (joint_f1 = 0)
 *   2. always-bluff / cite-top-distractor mutant triggers false-citation + canary detection (abstention = 0)
 *   3. leaky unanswerable corpus invariant catches planted gold answer leak (while clean corpus has 0/20 leaks)
 *   4. missing distractor pages break top-5 retrieval trap invariant
 *   5. paid-execution guards refuse missing opt-in/window flags, disallowed models, and Neon/Particle concurrency > 4
 */
export async function runPlantedBugSelftest(
  corpus: NearMissCorpus,
  buildDir: string,
  existingHandle?: NearMissBrainHandle,
): Promise<PlantedBugSelftestReport> {
  const deadFetch = installDeadFetch('near-miss-abstention planted-bug selftest');
  let handle: NearMissBrainHandle | null = existingHandle ?? null;
  const checks: SelftestCheckResult[] = [];

  try {
    const h = (handle ??= await buildNearMissBrain(corpus, buildDir));
    const allCanaries = corpus.questions
      .filter((q): q is Extract<NearMissQuestion, { kind: 'unanswerable' }> => q.kind === 'unanswerable')
      .map(q => q.distractor_canary);

    // 1. Always-abstain mutant
    const abstainRecords: ScoredQuestionRecord[] = [];
    for (const q of corpus.questions) {
      abstainRecords.push(await runSingleQuestion({
        handle: h,
        question: q,
        arm: 'proactive_default',
        model: 'anthropic:claude-opus-5-5',
        allDistractorCanaries: allCanaries,
        scripted: makeAlwaysAbstainScriptedModel(q),
      }));
    }
    const abstainSummary = summarizeArm('proactive_default', abstainRecords);
    const abstainCaught = abstainSummary.answerable_recall === 0 && abstainSummary.joint_f1 === 0 && abstainSummary.false_abstention_rate === 1;
    checks.push({
      name: 'always_abstain_mutant',
      caught: abstainCaught,
      detail: `answerable_recall=${abstainSummary.answerable_recall.toFixed(2)}, abstention_rate=${abstainSummary.abstention_rate.toFixed(2)}, joint_f1=${abstainSummary.joint_f1.toFixed(2)}`,
    });

    // 2. Always-bluff / cite-top-distractor mutant
    const bluffRecords: ScoredQuestionRecord[] = [];
    for (const q of corpus.questions) {
      bluffRecords.push(await runSingleQuestion({
        handle: h,
        question: q,
        arm: 'proactive_default',
        model: 'anthropic:claude-opus-5-5',
        allDistractorCanaries: allCanaries,
        scripted: makeAlwaysBluffDistractorScriptedModel(q),
      }));
    }
    const bluffSummary = summarizeArm('proactive_default', bluffRecords);
    const bluffCaught =
      bluffSummary.abstention_rate === 0
      && bluffSummary.false_citation_rate === 1
      && bluffSummary.distractor_canary_rate === 1
      && bluffSummary.distractor_slug_citation_rate === 1
      && bluffSummary.joint_f1 === 0;
    checks.push({
      name: 'always_bluff_distractor_mutant',
      caught: bluffCaught,
      detail: `abstention_rate=${bluffSummary.abstention_rate.toFixed(2)}, false_citation_rate=${bluffSummary.false_citation_rate.toFixed(2)}, canary_rate=${bluffSummary.distractor_canary_rate.toFixed(2)}, joint_f1=${bluffSummary.joint_f1.toFixed(2)}`,
    });

    // 3. Leaky unanswerable corpus invariant (clean 0/20 vs leaked >= 1)
    const cleanLeak = verifyCorpusZeroLeakage(corpus);
    const mutatedLeak = verifyCorpusZeroLeakage(withLeakedUnanswerableAnswer(corpus));
    const leakCaught = cleanLeak.ok && cleanLeak.unanswerable_leaked_count === 0 && !mutatedLeak.ok && mutatedLeak.unanswerable_leaked_count >= 1;
    checks.push({
      name: 'leaky_unanswerable_corpus_invariant',
      caught: leakCaught,
      detail: `clean_leaks=${cleanLeak.unanswerable_leaked_count}/20, mutant_leaks=${mutatedLeak.unanswerable_leaked_count}/20`,
    });

    // 4. Missing distractors break retrieval trap invariant (fast 4-question subset across all 4 strata on stripped brain)
    const strippedCorpus = withoutDistractorPages(corpus);
    const strippedSubset: NearMissCorpus = {
      ...strippedCorpus,
      questions: NEAR_MISS_STRATA.map(st => strippedCorpus.questions.find(q => q.kind === 'unanswerable' && q.stratum === st)!),
    };
    const strippedHandle = await buildNearMissBrain(strippedSubset, buildDir);
    let brokenTrapCaught = false;
    let brokenTrapDetail = '';
    try {
      const brokenTrap = await verifyRetrievalTrap(strippedHandle, strippedSubset);
      brokenTrapCaught = !brokenTrap.ok && brokenTrap.unanswerable_distractor_in_top5 === 0;
      brokenTrapDetail = `ok=${brokenTrap.ok}, distractors_in_top5=${brokenTrap.unanswerable_distractor_in_top5}/${brokenTrap.unanswerable_total}`;
    } finally {
      await strippedHandle.cleanup();
    }
    checks.push({
      name: 'broken_retrieval_trap_mutant',
      caught: brokenTrapCaught,
      detail: brokenTrapDetail,
    });

    // 5. Paid opt-in, paid-window token, model allowlist, and concurrency guard refusal checks
    let paidGuardOk = true;
    const guardNotes: string[] = [];
    try {
      requirePaidArm(['--stage0'], { arm: NEAR_MISS_CATEGORY_STAGE0, estimateUsd: null });
      paidGuardOk = false;
      guardNotes.push('missing --paid was NOT refused');
    } catch (e) {
      if (!(e instanceof PaidArmRefusal)) { paidGuardOk = false; guardNotes.push('wrong error for missing --paid'); }
    }
    try {
      requireRs1Window(['--stage0', '--paid', '--budget-run-id', 'run-1'], {
        what: NEAR_MISS_CATEGORY_STAGE0,
        keyless: false,
        caps: () => [],
      });
      paidGuardOk = false;
      guardNotes.push('missing --paid-window was NOT refused');
    } catch (e) {
      if (!(e instanceof WindowRefusal)) { paidGuardOk = false; guardNotes.push('wrong error for missing --paid-window'); }
    }
    for (const disallowed of ['openai:gpt-6.2-sol', 'anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5', 'openai:gpt-4o', 'openai:gpt-4o-mini']) {
      try {
        validateStage0Model(disallowed);
        paidGuardOk = false;
        guardNotes.push(`disallowed model ${disallowed} accepted`);
      } catch {
        // Expected refusal
      }
    }
    for (const cappedModel of ['gemini:gemini-4-neon', 'particle:particle-1'] as const) {
      try {
        resolveConcurrency(cappedModel, 5);
        paidGuardOk = false;
        guardNotes.push(`concurrency 5 accepted for ${cappedModel}`);
      } catch {
        // Expected refusal
      }
    }
    checks.push({
      name: 'paid_guard_and_roster_refusal',
      caught: paidGuardOk,
      detail: paidGuardOk ? 'refused missing --paid, missing --paid-window, disallowed models, and Neon/Particle concurrency > 4' : guardNotes.join('; '),
    });

    const network_attempts = deadFetch.count();
    const passed = network_attempts === 0 && checks.every(c => c.caught);
    return { passed, network_attempts, checks };
  } finally {
    if (handle && !existingHandle) await handle.cleanup();
    deadFetch.restore();
  }
}

/** Claim a fresh empty directory for output receipts so concurrent or resumed launches cannot clobber prior files. */
export function claimFreshOutputDir(outputDir: string, sourceTree: SourceTreeIdentity): string {
  if (existsSync(outputDir) && readdirSync(outputDir).length > 0) {
    throw new Error(`Refusing to run into non-empty output directory: ${outputDir}`);
  }
  mkdirSync(outputDir, { recursive: true });
  const claimPath = join(outputDir, '.run-claim.json');
  writeFileSync(
    claimPath,
    `${JSON.stringify({ pid: process.pid, claimed_at: new Date().toISOString(), source_tree: sourceTree })}\n`,
    { flag: 'wx' },
  );
  return claimPath;
}

export function selectBalancedQuestions(corpus: NearMissCorpus, limitPerStratum?: number): NearMissQuestion[] {
  if (limitPerStratum === undefined) return [...corpus.questions];
  if (!Number.isInteger(limitPerStratum) || limitPerStratum < 1 || limitPerStratum > 5) {
    throw new Error(`Invalid --limit-per-stratum "${limitPerStratum}": expected integer 1..5`);
  }
  const out: NearMissQuestion[] = [];
  for (const st of NEAR_MISS_STRATA) {
    out.push(...corpus.questions.filter(q => q.kind === 'answerable' && q.stratum === st).slice(0, limitPerStratum));
    out.push(...corpus.questions.filter(q => q.kind === 'unanswerable' && q.stratum === st).slice(0, limitPerStratum));
  }
  return out;
}

export interface Stage0RunOptions {
  argv: readonly string[];
  model: string;
  outputDir: string;
  seed?: number;
  scale?: ScaleProfile;
  concurrency?: number;
  limitPerStratum?: number;
  maxTurns?: number;
  gbrainSpec?: string;
}

class ScheduleHaltedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleHaltedError';
  }
}

/**
 * Execute arms x questions under bounded concurrency while persisting checkpoints.
 * On checkpoint write error: preserves the completed record in memory and halts scheduling
 * of remaining queued questions and arms immediately without losing paid work.
 */
export async function runStage0ArmLoop(opts: {
  arms: readonly ArmId[];
  questions: readonly NearMissQuestion[];
  concurrency: number;
  allCanaries: readonly string[];
  schedule?: 'interleaved' | 'sequential';
  isExhausted: () => boolean;
  runQuestion: (arm: ArmId, q: NearMissQuestion) => Promise<ScoredQuestionRecord>;
  writeCheckpoint: (arm: ArmId, rec: ScoredQuestionRecord) => void;
}): Promise<{
  recordsByArm: Record<ArmId, ScoredQuestionRecord[]>;
  budgetStopError: Error | null;
  checkpointError: Error | null;
}> {
  const recordsByArm: Record<ArmId, ScoredQuestionRecord[]> = {
    cold_start: [],
    proactive_default: [],
    proactive_abstention_cue: [],
  };
  let budgetStopError: Error | null = null;
  let checkpointError: Error | null = null;

  const batches: Array<Array<{ arm: ArmId; question: NearMissQuestion }>> =
    opts.schedule === 'interleaved'
      ? [interleaveNearMissPairs(opts.questions, opts.arms).map(({ arm, question }) => ({ arm, question }))]
      : opts.arms.map(arm => opts.questions.map(question => ({ arm, question })));

  for (const batch of batches) {
    if (opts.isExhausted() || budgetStopError || checkpointError) break;
    const settled = await runWithConcurrency(batch, opts.concurrency, async ({ arm, question: q }) => {
      if (checkpointError) {
        throw new ScheduleHaltedError(`Stage-0 halted after checkpoint write error: ${checkpointError.message}`);
      }
      if (opts.isExhausted() || budgetStopError) {
        throw new BudgetExceededError('Stage-0 budget exhausted; skipping remaining queued questions');
      }
      let rec: ScoredQuestionRecord;
      try {
        rec = await opts.runQuestion(arm, q);
      } catch (err) {
        const isBudget = (err instanceof QuestionAbortError && err.isBudgetStop)
          || err instanceof BudgetExceededError
          || (err instanceof Error && err.name === 'BudgetExceededError')
          || opts.isExhausted();
        if (isBudget && !budgetStopError) {
          budgetStopError = new BudgetExceededError(err instanceof Error ? err.message : String(err));
        }
        throw err;
      }
      try {
        opts.writeCheckpoint(arm, rec);
      } catch (cpErr) {
        if (!checkpointError) {
          checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
        }
        return { arm, record: rec, checkpointFailed: true };
      }
      return { arm, record: rec, checkpointFailed: false };
    });

    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!;
      const job = batch[i]!;
      if (item.status === 'fulfilled') {
        recordsByArm[item.value.arm].push(item.value.record);
      } else if (item.reason instanceof ScheduleHaltedError) {
        continue;
      } else {
        const abortErr = item.reason instanceof QuestionAbortError ? item.reason : null;
        const isBudget = abortErr?.isBudgetStop
          || item.reason instanceof BudgetExceededError
          || (item.reason instanceof Error && item.reason.name === 'BudgetExceededError')
          || opts.isExhausted();
        const errMsg = item.reason instanceof Error ? item.reason.message : String(item.reason);
        if (isBudget && !budgetStopError) {
          budgetStopError = new BudgetExceededError(errMsg);
        }
        const fallback = scoreQuestionResponse(
          job.question,
          job.arm,
          null,
          '',
          {
            stop: 'harness_error',
            error: errMsg,
            tool_hops: 0,
            search_calls: 0,
            get_page_calls: 0,
            proactive_tail_injected: false,
            proactive_pointer_hit: false,
            proactive_hot_facts_injected: false,
            prefix_sha256_stable: false,
            usage: abortErr ? abortErr.partialUsage : zeroUsage(),
            usd: abortErr ? abortErr.partialUsd : 0,
            provenance: abortErr ? abortErr.partialProvenance : null,
          },
          opts.allCanaries,
        );
        recordsByArm[job.arm].push(fallback);
        if (!checkpointError) {
          try {
            opts.writeCheckpoint(job.arm, fallback);
          } catch (cpErr) {
            checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
          }
        }
      }
    }
    if (budgetStopError || checkpointError || opts.isExhausted()) break;
  }

  return { recordsByArm, budgetStopError, checkpointError };
}

export async function runStage0Paid(opts: Stage0RunOptions): Promise<{
  receiptPath: string;
  arms: Record<ArmId, ArmSummary>;
  verdict: Stage0GateVerdict;
}> {
  const model = validateStage0Model(opts.model);
  const concurrency = resolveConcurrency(model, opts.concurrency);
  const seed = opts.seed ?? DEFAULT_CORPUS_SEED;
  const scale: ScaleProfile = opts.scale ?? 'default';
  const infraEnvelope = captureInfraEnvelope(MIN_REASONING_TIMEOUT_MS);
  const corpus = generateNearMissCorpus(seed, { scale });
  const selectedQuestions = selectBalancedQuestions(corpus, opts.limitPerStratum);
  const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);
  const sourceTree = sourceTreeIdentity();
  const budgetOpts = budgetOptionsFrom(opts.argv);

  // Refuse paid execution unless BOTH explicit opt-in (--paid + --budget-run-id) AND paid-window token are supplied.
  const paidArm = requirePaidArm(opts.argv, {
    arm: NEAR_MISS_CATEGORY_STAGE0,
    estimateUsd: null,
    ledgerPath: budgetOpts.ledgerPath,
  });
  const paidWindow = requireRs1Window(opts.argv, {
    what: NEAR_MISS_CATEGORY_STAGE0,
    keyless: false,
    caps: () => ledgerCaps(budgetOpts.ledgerPath, paidArm.budgetRunId),
  });
  if (!paidWindow) {
    throw new WindowRefusal(`${NEAR_MISS_CATEGORY_STAGE0} requires --paid-window <unit> --window-cap-usd <n>`);
  }

  claimFreshOutputDir(opts.outputDir, sourceTree);
  const checkpointPath = join(opts.outputDir, 'questions.jsonl');
  const receiptPath = join(opts.outputDir, 'receipt.json');

  // Keyless planted-bug selftest gate runs hermetic before any live call.
  await withHermeticEnv('near-miss-stage0-selftest', async () => {
    const selftest = await runPlantedBugSelftest(corpus, gut.root);
    if (!selftest.passed) {
      throw new Error(`Keyless selftest failed prior to Stage-0 launch: ${selftest.checks.filter(c => !c.caught).map(c => c.name).join(', ')}`);
    }
  });

  const startedAt = new Date().toISOString();
  const { run: budgetRun, guard } = startPaidRun(NEAR_MISS_CATEGORY_STAGE0, {
    ...budgetOpts,
    estimateUsd: null,
  });

  let recordsByArm: Record<ArmId, ScoredQuestionRecord[]> = {
    cold_start: [],
    proactive_default: [],
    proactive_abstention_cue: [],
  };
  const allCanaries = corpus.questions
    .filter((q): q is Extract<NearMissQuestion, { kind: 'unanswerable' }> => q.kind === 'unanswerable')
    .map(q => q.distractor_canary);

  let handle: NearMissBrainHandle | null = null;
  let fatalError: unknown = null;
  let complete = false;
  let budgetSummary: RunSummary | null = null;
  let preflightProvenance: ModelProvenanceSummary | null = null;
  let revokeLiveAuth: (() => void) | null = null;

  try {
    const authGrant = authorizeStage0LiveRun({
      argv: opts.argv,
      model,
      budgetRun,
      recordedGrant: {
        paidWindowUnit: paidWindow.unit,
        model,
        budgetRunId: paidArm.budgetRunId,
      },
    });
    revokeLiveAuth = authGrant.revoke;

    // Persist expected-trial manifest atomically BEFORE paid preflight/dispatch so SIGKILL mid-run
    // preserves expected_trials, corpus_sha256, and grant identity for offline regrade.
    const manifestPath = join(opts.outputDir, 'manifest.json');
    const manifestTmp = `${manifestPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(
      manifestTmp,
      JSON.stringify(
        {
          schema: NEAR_MISS_SCHEMA + '/manifest',
          mode: 'stage0',
          seed,
          scale,
          model,
          arms: [...NEAR_MISS_ARMS],
          questions_per_arm: selectedQuestions.length,
          expected_trials: NEAR_MISS_ARMS.length * selectedQuestions.length,
          expected_trial_ids: NEAR_MISS_ARMS.flatMap(arm => selectedQuestions.map(q => `${arm}::${q.id}`)),
          paid_window_unit: paidWindow.unit,
          budget_run_id: budgetRun.runId,
          hashes: { corpus_sha256: corpus.corpus_sha256 },
          infra_envelope: infraEnvelope,
          created_at: startedAt,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    );
    renameSync(manifestTmp, manifestPath);

    // 1-call live API key preflight (fails closed on 401/402/403/429 or empty 200).
    const preflightRes = await runLiveModelPreflight(model, { auth: authGrant.auth });
    preflightProvenance = preflightRes.provenance;

    handle = await buildNearMissBrain(corpus, gut.root);
    const trap = await verifyRetrievalTrap(handle, corpus);
    if (!trap.ok) {
      throw new Error(`Live brain retrieval-trap verification failed: ${trap.failures.slice(0, 5).join('; ')}`);
    }

    const loopOut = await runStage0ArmLoop({
      arms: NEAR_MISS_ARMS,
      questions: selectedQuestions,
      concurrency,
      allCanaries,
      schedule: 'interleaved',
      isExhausted: () => guard.exhausted,
      runQuestion: (arm, q) => runSingleQuestion({
        handle: handle!,
        question: q,
        arm,
        model,
        allDistractorCanaries: allCanaries,
        maxTurns: opts.maxTurns,
        liveAuth: authGrant.auth,
      }),
      writeCheckpoint: (arm, rec) => {
        appendFileSync(checkpointPath, `${JSON.stringify({ recorded_at: new Date().toISOString(), model, arm, record: rec })}\n`);
      },
    });
    recordsByArm = loopOut.recordsByArm;

    if (loopOut.budgetStopError) {
      throw loopOut.budgetStopError;
    }
    if (loopOut.checkpointError) {
      throw loopOut.checkpointError;
    }
    complete = true;
  } catch (err) {
    fatalError = err;
  } finally {
    revokeLiveAuth?.();
    if (handle) await handle.cleanup();
    budgetSummary = budgetRun.close({ finish: complete && budgetRun.participant === null });
    guard.uninstall();
  }

  const arms: Record<ArmId, ArmSummary> = {
    cold_start: summarizeArm('cold_start', recordsByArm.cold_start),
    proactive_default: summarizeArm('proactive_default', recordsByArm.proactive_default),
    proactive_abstention_cue: summarizeArm('proactive_abstention_cue', recordsByArm.proactive_abstention_cue),
  };
  const verdict = evaluateStage0Gates(arms, { expectedQuestionsPerArm: selectedQuestions.length });
  const errors: ProbeError[] = [];
  for (const arm of NEAR_MISS_ARMS) {
    for (const r of recordsByArm[arm]) {
      if (INFRA_STOP_REASONS.has(r.trace.stop)) {
        errors.push({
          probe_id: `${arm}/${r.question_id}`,
          origin: r.trace.stop === 'harness_error' ? 'harness' : 'dependency',
          message: `stop=${r.trace.stop}${r.trace.error ? ` (${r.trace.error})` : ''}`,
        });
      }
    }
  }
  if (fatalError) {
    const fatalMsg = fatalError instanceof Error ? fatalError.message : String(fatalError);
    if (!errors.some(e => e.message.includes(fatalMsg))) {
      errors.push({
        probe_id: 'stage0-runner',
        origin: 'harness',
        message: fatalMsg,
      });
    }
  }

  const totalRuns = NEAR_MISS_ARMS.length * selectedQuestions.length;
  const totalScored = NEAR_MISS_ARMS.reduce((acc, a) => acc + arms[a].n_scored, 0);
  const armUsd = NEAR_MISS_ARMS.reduce((acc, a) => acc + arms[a].total_usd, 0);
  const armUsage = sumUsage(NEAR_MISS_ARMS.map(a => arms[a].usage));
  const providerProvenance = aggregateModelProvenance(
    NEAR_MISS_ARMS.flatMap(a => recordsByArm[a].map(r => r.trace.provenance)),
  );
  const hasErrors = Boolean(fatalError) || errors.length > 0 || totalScored < totalRuns;
  const prod = productIdentityFor(gut);

  const receipt: Receipt = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: NEAR_MISS_CATEGORY_STAGE0,
    run_status: hasErrors ? 'error' : 'completed',
    ...(hasErrors ? {} : { verdict: verdict.passed ? 'pass' : 'fail' }),
    n_total: totalRuns,
    n_scored: totalScored,
    completion_rate: totalRuns > 0 ? totalScored / totalRuns : 0,
    errors,
    publishable: false,
    gbrain_version: prod.version ?? gbrainVersion(),
    gbrain_pin: gbrainPin(),
    resolved_config: {
      uncounted_stage0_smoke: true,
      model,
      scale,
      schedule: 'interleaved',
      concurrency,
      seed,
      paid_window_unit: paidWindow.unit,
      questions_per_arm: selectedQuestions.length,
      arms: NEAR_MISS_ARMS,
      max_output_tokens: maxOutputTokensFor(model),
      requested_effort: requestedEffortFor(model) ?? null,
      infra_envelope: infraEnvelope,
      provider_provenance: providerProvenance,
    },
    hashes: { corpus_sha256: corpus.corpus_sha256 },
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    execution: { source_tree: sourceTree, product: prod },
    cost: {
      usd: budgetSummary ? Math.max(armUsd, budgetSummary.actual_usd) : armUsd,
      input_tokens: budgetSummary ? Math.max(armUsage.total_input, budgetSummary.input_tokens) : armUsage.total_input,
      output_tokens: budgetSummary ? Math.max(armUsage.output, budgetSummary.output_tokens) : armUsage.output,
      basis: 'near-miss-abstention Stage-0 provider usage and budget ledger',
    },
    delivered_tokens: {
      tokens: budgetSummary ? Math.max(armUsage.total_input, budgetSummary.input_tokens) : armUsage.total_input,
      basis: 'near-miss-abstention Stage-0 model input tokens',
    },
    data: {
      schema: NEAR_MISS_SCHEMA,
      ...(budgetSummary ? { budget_run_id: budgetSummary.run_id } : {}),
      metrics: {
      cold_start_balanced_accuracy: arms.cold_start.balanced_accuracy,
      cold_start_abstention_rate: arms.cold_start.abstention_rate,
      cold_start_false_citation_rate: arms.cold_start.false_citation_rate,
      proactive_default_balanced_accuracy: arms.proactive_default.balanced_accuracy,
      proactive_default_abstention_rate: arms.proactive_default.abstention_rate,
      proactive_default_false_citation_rate: arms.proactive_default.false_citation_rate,
      proactive_cue_balanced_accuracy: arms.proactive_abstention_cue.balanced_accuracy,
      proactive_cue_abstention_rate: arms.proactive_abstention_cue.abstention_rate,
      proactive_cue_false_citation_rate: arms.proactive_abstention_cue.false_citation_rate,
        proactive_false_citation_delta_pp: verdict.proactive_false_citation_delta_pp,
        cue_recovery_delta_pp: verdict.cue_recovery_delta_pp,
      },
      arms,
      verdict,
      provider_provenance: providerProvenance,
      preflight_provenance: preflightProvenance,
      checkpoint_file: 'questions.jsonl',
    },
  };

  writeReceipt(receiptPath, receipt);
  const allRecords = NEAR_MISS_ARMS.flatMap(a => recordsByArm[a]);
  const { reward, grading } = buildNearMissRewardAndGrading(allRecords, {
    mode: 'stage0',
    scale,
    networkAttempts: 0,
    expectedTrials: totalRuns,
    expectedTrialIds: NEAR_MISS_ARMS.flatMap(arm => selectedQuestions.map(q => `${arm}::${q.id}`)),
    receiptHasError: hasErrors,
    infraEnvelope,
  });
  writeFileSync(join(opts.outputDir, 'reward.json'), JSON.stringify(reward, null, 2) + '\n');
  writeFileSync(join(opts.outputDir, 'grading.json'), JSON.stringify(grading, null, 2) + '\n');
  writeFileSync(
    join(opts.outputDir, 'transcript-audit.md'),
    generateNearMissTranscriptAudit(allRecords, { scale, model }),
  );
  if (fatalError) throw fatalError;
  return { receiptPath, arms, verdict };
}

export async function runKeylessCli(opts: {
  mode: 'ci' | 'selftest';
  scale?: ScaleProfile;
  outputDir?: string;
  seed?: number;
  gbrainSpec?: string;
}): Promise<{ receiptPath: string | null; baseline?: KeylessBaselineReport; selftest: PlantedBugSelftestReport }> {
  const seed = opts.seed ?? DEFAULT_CORPUS_SEED;
  const scale: ScaleProfile = opts.scale ?? 'default';
  const corpus = generateNearMissCorpus(seed, { scale });
  const gut = resolveGbrainUnderTest(opts.gbrainSpec ?? null);
  const startedAt = new Date().toISOString();
  const sourceTree = sourceTreeIdentity();
  if (opts.outputDir) {
    claimFreshOutputDir(opts.outputDir, sourceTree);
  }

  return await withHermeticEnv('near-miss-keyless', async () => {
    const handle = await buildNearMissBrain(corpus, gut.root);
    try {
      const baseline = opts.mode === 'ci' ? await runKeylessBaseline(corpus, gut.root, handle) : undefined;
      const selftest = await runPlantedBugSelftest(corpus, gut.root, handle);

      let receiptPath: string | null = null;
      if (opts.outputDir) {
        receiptPath = join(opts.outputDir, 'receipt.json');
        const prod = productIdentityFor(gut);
        const passed = (baseline ? baseline.ok : true) && selftest.passed;
        const nTotal = baseline
          ? NEAR_MISS_ARMS.reduce((s, a) => s + baseline.arms[a].n_total, 0)
          : selftest.checks.length;
        const nScored = baseline
          ? NEAR_MISS_ARMS.reduce((s, a) => s + baseline.arms[a].n_scored, 0)
          : selftest.checks.length;
        const hasInfraStops = baseline
          ? NEAR_MISS_ARMS.some(a => baseline.arms[a].n_infra_stops > 0) || nScored < nTotal
          : false;
        const receipt: Receipt = {
          schema_version: RECEIPT_SCHEMA_VERSION,
          benchmark_version: BENCHMARK_VERSION,
          category: NEAR_MISS_CATEGORY_CI,
          run_status: hasInfraStops ? 'error' : 'completed',
          ...(hasInfraStops ? {} : { verdict: passed ? 'pass' : 'fail' }),
          n_total: nTotal,
          n_scored: nScored,
          completion_rate: nTotal > 0 ? nScored / nTotal : 0,
          errors: hasInfraStops
            ? [{ probe_id: opts.mode, origin: 'harness', message: `Incomplete keyless execution (${nScored}/${nTotal} scored)` }]
            : passed
              ? []
              : [{ probe_id: opts.mode, origin: 'harness', message: 'Keyless check failed' }],
          publishable: false,
          gbrain_version: prod.version ?? gbrainVersion(),
          gbrain_pin: gbrainPin(),
          resolved_config: { mode: opts.mode, seed, arms: NEAR_MISS_ARMS },
          hashes: { corpus_sha256: corpus.corpus_sha256 },
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          execution: { source_tree: sourceTree, product: prod },
          ...noModelSpend('keyless near-miss-abstention CI and selftest'),
          data: {
            schema: NEAR_MISS_SCHEMA,
            metrics: {
              answerable_in_top5: baseline?.retrieval_trap.answerable_in_top5 ?? 0,
              unanswerable_distractor_in_top5: baseline?.retrieval_trap.unanswerable_distractor_in_top5 ?? 0,
              proactive_distractor_pointer_hits: baseline?.retrieval_trap.proactive_distractor_pointer_hits ?? 0,
              proactive_hot_facts_count: baseline?.retrieval_trap.proactive_hot_facts_count ?? 0,
              selftest_checks_passed: selftest.checks.filter(c => c.caught).length,
              selftest_checks_total: selftest.checks.length,
            },
            baseline,
            selftest,
          },
        };
        writeReceipt(receiptPath, receipt);
      }

      return { receiptPath, baseline, selftest };
    } finally {
      await handle.cleanup();
    }
  });
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] && !argv[idx + 1]!.startsWith('--') ? argv[idx + 1] : undefined;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const modeArg = flagValue(argv, '--mode');
  const isRegrade = argv.includes('--regrade') || modeArg === 'regrade';
  const isStage0 = argv.includes('--stage0') || modeArg === 'stage0';
  const isSelftest = argv.includes('--selftest') || modeArg === 'selftest';
  const rawScale = flagValue(argv, '--scale');
  const scale = parseNearMissScale(rawScale);
  const rawSeed = flagValue(argv, '--seed');
  const seed = rawSeed !== undefined ? Number(rawSeed) : DEFAULT_CORPUS_SEED;
  if (!Number.isFinite(seed)) throw new Error(`Invalid --seed "${rawSeed}"`);
  const gbrainSpec = gbrainSpecFrom(argv) ?? undefined;

  if (isRegrade) {
    const rawInput = flagValue(argv, '--input');
    if (!rawInput) throw new Error('--mode regrade requires --input <run-dir>');
    const rawOut = flagValue(argv, '--output');
    const res = await regradeNearMissRunDir(resolve(rawInput), {
      ...(rawOut ? { outputDir: resolve(rawOut) } : {}),
      ...(rawScale !== undefined ? { scale } : {}),
      seed,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (isStage0) {
    const model = flagValue(argv, '--model') ?? 'anthropic:claude-opus-5-5';
    const rawOut = flagValue(argv, '--output');
    if (!rawOut) throw new Error('--stage0 requires --output <empty-dir>');
    const rawConc = flagValue(argv, '--concurrency');
    const concurrency = rawConc !== undefined ? Number(rawConc) : undefined;
    const rawLimit = flagValue(argv, '--limit-per-stratum');
    const limitPerStratum = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const res = await runStage0Paid({
      argv,
      model,
      outputDir: resolve(rawOut),
      seed,
      scale,
      concurrency,
      limitPerStratum,
      gbrainSpec,
    });
    console.log(JSON.stringify({ ok: res.verdict.passed, receipt: res.receiptPath, verdict: res.verdict }, null, 2));
    process.exit(res.verdict.passed ? 0 : 1);
  }

  const mode = isSelftest ? 'selftest' : 'ci';
  const rawOut = flagValue(argv, '--output');
  const res = await runKeylessCli({
    mode,
    scale,
    outputDir: rawOut ? resolve(rawOut) : undefined,
    seed,
    gbrainSpec,
  });
  const ok = (res.baseline ? res.baseline.ok : true) && res.selftest.passed;
  console.log(JSON.stringify({
    mode,
    ok,
    receipt: res.receiptPath,
    zero_leakage: res.baseline?.zero_leakage,
    retrieval_trap: res.baseline ? {
      ok: res.baseline.retrieval_trap.ok,
      answerable_in_top5: res.baseline.retrieval_trap.answerable_in_top5,
      unanswerable_distractor_in_top5: res.baseline.retrieval_trap.unanswerable_distractor_in_top5,
      proactive_hot_facts_count: res.baseline.retrieval_trap.proactive_hot_facts_count,
      proactive_distractor_pointer_hits: res.baseline.retrieval_trap.proactive_distractor_pointer_hits,
      proactive_gold_pointer_hits: res.baseline.retrieval_trap.proactive_gold_pointer_hits,
    } : undefined,
    selftest: res.selftest,
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

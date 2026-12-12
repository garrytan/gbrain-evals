/**
 * Fail-closed model allowlist, paid-window authorization, concurrency caps,
 * 1-call live API key preflight, and BudgetRun + installPaidRequestGuard wiring
 * for Investigation 2 Stage-0 paid execution (R54 / R150 / R152 / CREW.md bar 1).
 *
 * Contains zero hardcoded dollar caps or live credentials.
 */
import { existsSync } from 'node:fs';
import {
  BudgetRun,
  closeRun,
  initLedger,
  installPaidRequestGuard,
  ledgerStatus,
  paidRequestGuardActive,
  priceRequest,
  type PaidRequestGuard,
} from '../budget-ledger.ts';
import { carriesKeyInCleartext, isLoopbackUrl } from '../providers/openai-compatible.ts';
import { suspendedCallProblem } from '../suspended-models.ts';
import { ALLOWED_STAGE0_MODELS, type AllowedStage0Model } from './types.ts';

export const PAID_WINDOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_NEON_PARTICLE_CONCURRENCY = 4;
export const MAX_OPUS_CONCURRENCY = 8;
export const DEFAULT_OPUS_CONCURRENCY = 4;
export const ABORT_PREFLIGHT_STATUSES = new Set<number>([401, 402, 403, 429]);

export class HandoffGuardError extends Error {
  constructor(
    readonly code:
      | 'DISALLOWED_MODEL'
      | 'PAID_OPT_IN_REQUIRED'
      | 'PAID_WINDOW_INVALID'
      | 'PARTICLE_ISOLATION_VIOLATION'
      | 'CONCURRENCY_CAP_EXCEEDED'
      | 'PREFLIGHT_KEY_MISSING'
      | 'PREFLIGHT_HTTP_ABORT'
      | 'PREFLIGHT_EMPTY_BODY'
      | 'PREFLIGHT_NETWORK_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'HandoffGuardError';
  }
}

const ALLOWED_SET = new Set<string>(ALLOWED_STAGE0_MODELS);

/** Strictly allow only anthropic:claude-opus-5-5, gemini:gemini-4-neon, and particle:particle-1 (R54/R150). */
export function validateAllowedModel(model: string): AllowedStage0Model {
  const trimmed = model.trim();
  const suspended = suspendedCallProblem(trimmed, {});
  if (suspended) {
    throw new HandoffGuardError('DISALLOWED_MODEL', 'refusing suspended model "' + trimmed + '": ' + suspended);
  }
  if (!ALLOWED_SET.has(trimmed)) {
    throw new HandoffGuardError(
      'DISALLOWED_MODEL',
      'model "' + trimmed + '" is not in the Stage-0 allowlist (' + ALLOWED_STAGE0_MODELS.join(', ') + ')',
    );
  }
  return trimmed as AllowedStage0Model;
}

export function bareModelId(model: AllowedStage0Model): string {
  const idx = model.indexOf(':');
  return idx >= 0 ? model.slice(idx + 1) : model;
}

export function providerOfModel(model: AllowedStage0Model): 'anthropic' | 'gemini' | 'particle' {
  if (model.startsWith('anthropic:')) return 'anthropic';
  if (model.startsWith('gemini:')) return 'gemini';
  return 'particle';
}

export function requiredKeyEnvForModel(model: AllowedStage0Model): 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY' | 'PARTICLE_API_KEY' {
  const p = providerOfModel(model);
  if (p === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (p === 'gemini') return 'GEMINI_API_KEY';
  return 'PARTICLE_API_KEY';
}

/** Explicit output limits per model (keeps Gemini Neon at 32,768 tokens per R150/CLAUDE.md). */
export function modelOutputTokenLimit(model: AllowedStage0Model): number {
  const p = providerOfModel(model);
  if (p === 'gemini') return 32_768;
  if (p === 'particle') return 16_000;
  return 8_192;
}

export function modelReasoningEffort(model: AllowedStage0Model): string {
  const p = providerOfModel(model);
  if (p === 'gemini') return 'medium';
  return 'high';
}

export function isParticleWindowUnit(unit: string): boolean {
  const norm = unit.trim().toLowerCase();
  if (/(?:^|[-_])(?:non|no|not|without)[-_]?particle(?:$|[-_])/.test(norm)) return false;
  return /(?:^|[-_])particle(?:$|[-_])/.test(norm);
}

/** Canonical SQLite ledger runner name binding an open grant run to a single --paid-window unit. */
export function paidWindowGrantRunner(paidWindow: string): string {
  return 'handoff-bus-stage0:' + paidWindow.trim();
}

export interface Stage0ModelsAndConcurrencyInput {
  models: readonly string[];
  concurrency: number;
  paidWindow?: string;
}

export interface ValidatedModelsAndConcurrency {
  models: AllowedStage0Model[];
  concurrency: number;
}

/**
 * Shared validation for both --plan and --stage0:
 *   1. Strict R54/R150 model allowlist
 *   2. Single isolated Particle window (never mix particle:particle-1 with non-Particle models,
 *      and bind Particle <-> Particle-named --paid-window when provided)
 *   3. Positive integer concurrency and <= 4 for Gemini Neon and Particle
 */
export function validateStage0ModelsAndConcurrency(
  input: Stage0ModelsAndConcurrencyInput,
): ValidatedModelsAndConcurrency {
  if (input.models.length === 0) {
    throw new HandoffGuardError('DISALLOWED_MODEL', 'at least one allowlisted model must be selected');
  }
  const models = [...new Set(input.models.map(validateAllowedModel))];

  const hasParticle = models.some(m => providerOfModel(m) === 'particle');
  const hasNonParticle = models.some(m => providerOfModel(m) !== 'particle');

  if (hasParticle && hasNonParticle) {
    throw new HandoffGuardError(
      'PARTICLE_ISOLATION_VIOLATION',
      'refusing to mix particle:particle-1 with non-Particle models in one run; run Particle alone in its own isolated paid window',
    );
  }

  if (input.paidWindow !== undefined && input.paidWindow.trim() !== '') {
    const paidWindow = input.paidWindow.trim();
    if (!PAID_WINDOW_ID_RE.test(paidWindow)) {
      throw new HandoffGuardError(
        'PAID_WINDOW_INVALID',
        'invalid --paid-window "' + paidWindow + '" matching ' + PAID_WINDOW_ID_RE.source,
      );
    }
    const windowIsParticle = isParticleWindowUnit(paidWindow);
    if (hasParticle && !windowIsParticle) {
      throw new HandoffGuardError(
        'PARTICLE_ISOLATION_VIOLATION',
        'particle:particle-1 requires a Particle-named --paid-window unit (refusing "' + paidWindow + '")',
      );
    }
    if (!hasParticle && windowIsParticle) {
      throw new HandoffGuardError(
        'PARTICLE_ISOLATION_VIOLATION',
        'non-Particle models cannot run inside a Particle-only --paid-window ("' + paidWindow + '")',
      );
    }
  }

  if (!Number.isInteger(input.concurrency) || input.concurrency < 1) {
    throw new HandoffGuardError('CONCURRENCY_CAP_EXCEEDED', '--concurrency must be a positive integer');
  }
  const hasCappedProvider = models.some(m => {
    const p = providerOfModel(m);
    return p === 'gemini' || p === 'particle';
  });
  if (hasCappedProvider && input.concurrency > MAX_NEON_PARTICLE_CONCURRENCY) {
    throw new HandoffGuardError(
      'CONCURRENCY_CAP_EXCEEDED',
      'concurrency ' + input.concurrency + ' exceeds maximum ' + MAX_NEON_PARTICLE_CONCURRENCY + ' for Gemini Neon and Particle',
    );
  }
  if (!hasCappedProvider && input.concurrency > MAX_OPUS_CONCURRENCY) {
    throw new HandoffGuardError(
      'CONCURRENCY_CAP_EXCEEDED',
      'concurrency ' + input.concurrency + ' exceeds maximum ' + MAX_OPUS_CONCURRENCY + ' for Opus',
    );
  }

  return { models, concurrency: input.concurrency };
}

export interface OpenGrantInput {
  ledgerPath: string;
  paidWindow: string;
  windowCapUsd: number;
  budgetUsd: number;
  programCapUsd?: number;
  reason?: string;
}

export interface OpenedWindowGrant {
  ledgerPath: string;
  paidWindow: string;
  paidWindowToken: string;
  windowCapUsd: number;
  budgetUsd: number;
}

/**
 * Operator helper to initialize (if absent) a SQLite budget ledger and open one bounded
 * paid-window grant run whose run_id serves as the --paid-window-token bound to that window.
 */
export function openStage0WindowGrant(opts: OpenGrantInput): OpenedWindowGrant {
  const paidWindow = opts.paidWindow.trim();
  if (!paidWindow || !PAID_WINDOW_ID_RE.test(paidWindow)) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'paid window grant requires a valid unit matching ' + PAID_WINDOW_ID_RE.source,
    );
  }
  if (!Number.isFinite(opts.windowCapUsd) || opts.windowCapUsd <= 0) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', 'windowCapUsd must be a positive finite number');
  }
  if (!Number.isFinite(opts.budgetUsd) || opts.budgetUsd <= 0 || opts.budgetUsd > opts.windowCapUsd + 1e-9) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', 'budgetUsd must be positive and <= windowCapUsd');
  }
  const programCapUsd = opts.programCapUsd ?? opts.windowCapUsd;
  if (!Number.isFinite(programCapUsd) || programCapUsd <= 0 || programCapUsd > opts.windowCapUsd + 1e-9) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', 'programCapUsd must be positive and <= windowCapUsd');
  }
  if (!existsSync(opts.ledgerPath)) {
    initLedger({
      ledgerPath: opts.ledgerPath,
      programCapUsd,
      reason: opts.reason ?? ('handoff-bus Stage-0 window ' + paidWindow),
    });
  }
  const run = BudgetRun.open({
    runner: paidWindowGrantRunner(paidWindow),
    budgetUsd: opts.budgetUsd,
    ledgerPath: opts.ledgerPath,
    programCapMaxUsd: opts.windowCapUsd,
  });
  return {
    ledgerPath: run.ledgerPath,
    paidWindow,
    paidWindowToken: run.runId,
    windowCapUsd: opts.windowCapUsd,
    budgetUsd: opts.budgetUsd,
  };
}

/** Mark an open Stage-0 window grant finished in the SQLite ledger. */
export function closeStage0WindowGrant(ledgerPath: string, paidWindowToken: string): void {
  closeRun(ledgerPath, paidWindowToken);
}

export interface BoundWindowGrant {
  ledgerPath: string;
  paidWindow: string;
  paidWindowToken: string;
  programCapUsd: number;
  grantBudgetUsd: number;
  remainingUsd: number;
}

/**
 * Bind --paid-window, --paid-window-token, --window-cap-usd, --budget-usd, and --ledger
 * to ONE existing open grant run in an initialized SQLite ledger before any preflight or call.
 */
export function validateOpenWindowGrant(opts: {
  ledgerPath: string;
  paidWindow: string;
  paidWindowToken: string;
  windowCapUsd: number;
  budgetUsd: number;
}): BoundWindowGrant {
  const ledgerPath = opts.ledgerPath.trim();
  if (!ledgerPath) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', '--ledger path is required to bind an existing open window grant');
  }
  const status = ledgerStatus({ ledgerPath, runId: opts.paidWindowToken });
  if (status.state !== 'sqlite') {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'paid --stage0 refuses to auto-create a ledger; expected an initialized SQLite ledger with an open grant at ' + ledgerPath,
    );
  }
  if (!status.run) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      '--paid-window-token "' + opts.paidWindowToken + '" does not match any grant run in ledger ' + ledgerPath,
    );
  }
  if (status.run.finished_at !== null) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      '--paid-window-token "' + opts.paidWindowToken + '" is already closed (' + status.run.finished_at + '); refusing stale grant',
    );
  }
  const expectedRunner = paidWindowGrantRunner(opts.paidWindow);
  if (status.run.runner !== expectedRunner) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      '--paid-window-token "' + opts.paidWindowToken + '" is bound to "' + status.run.runner + '", not "' + expectedRunner + '"',
    );
  }
  const recordedCap = status.totals.program_cap_usd;
  if (recordedCap === null || recordedCap > opts.windowCapUsd + 1e-9) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'ledger program cap ($' + (recordedCap === null ? 'unset' : recordedCap.toFixed(2)) + ') exceeds --window-cap-usd ($' + opts.windowCapUsd.toFixed(2) + ')',
    );
  }
  if (status.run.budget_usd > opts.windowCapUsd + 1e-9) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'open grant budget ($' + status.run.budget_usd.toFixed(2) + ') exceeds --window-cap-usd ($' + opts.windowCapUsd.toFixed(2) + ')',
    );
  }
  if (status.run.budget_usd > opts.budgetUsd + 1e-9) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'open grant budget ($' + status.run.budget_usd.toFixed(2) + ') exceeds --budget-usd ($' + opts.budgetUsd.toFixed(2) + '); open a grant sized <= --budget-usd or match the grant budget',
    );
  }
  if (status.run.remaining_usd <= 0) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'open grant "' + opts.paidWindowToken + '" has zero remaining budget',
    );
  }
  return {
    ledgerPath: status.ledger,
    paidWindow: opts.paidWindow,
    paidWindowToken: status.run.run_id,
    programCapUsd: recordedCap,
    grantBudgetUsd: status.run.budget_usd,
    remainingUsd: status.run.remaining_usd,
  };
}

export interface PaidStage0GateInput {
  paid: boolean;
  paidWindow?: string;
  paidWindowToken?: string;
  windowCapUsd?: number;
  budgetUsd?: number;
  ledgerPath?: string;
  models: readonly string[];
  concurrency: number;
}

export interface ValidatedPaidGate {
  paidWindow: string;
  paidWindowToken: string;
  windowCapUsd: number;
  budgetUsd: number;
  ledgerPath: string;
  models: AllowedStage0Model[];
  concurrency: number;
  grant: BoundWindowGrant;
}

/**
 * Enforce all pre-spend guardrails fail-closed:
 *   1. Explicit --paid opt-in flag
 *   2. Explicit --paid-window <unit> + --paid-window-token <open-run-id> + --ledger <existing-sqlite>
 *   3. Positive --window-cap-usd and --budget-usd with budgetUsd <= windowCapUsd
 *   4. Strict R54/R150 model allowlist + single isolated Particle window + concurrency <= 4
 *   5. Bind token, window, cap, budget, and ledger to ONE existing open grant BEFORE preflight
 */
export function validatePaidStage0Gate(input: PaidStage0GateInput): ValidatedPaidGate {
  if (!input.paid) {
    throw new HandoffGuardError(
      'PAID_OPT_IN_REQUIRED',
      'paid --stage0 execution refused: pass explicit --paid along with --paid-window, --paid-window-token, --window-cap-usd, --budget-usd, and --ledger',
    );
  }
  const paidWindow = (input.paidWindow ?? '').trim();
  if (!paidWindow || !PAID_WINDOW_ID_RE.test(paidWindow)) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'paid --stage0 execution requires a valid --paid-window <unit> matching ' + PAID_WINDOW_ID_RE.source,
    );
  }
  const paidWindowToken = (input.paidWindowToken ?? '').trim();
  if (paidWindowToken.length < 4) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'paid --stage0 execution requires a non-empty --paid-window-token <open-run-id> (minimum 4 chars)',
    );
  }
  if (!Number.isFinite(input.windowCapUsd) || (input.windowCapUsd ?? 0) <= 0) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', '--window-cap-usd must be a positive finite number');
  }
  if (!Number.isFinite(input.budgetUsd) || (input.budgetUsd ?? 0) <= 0) {
    throw new HandoffGuardError('PAID_WINDOW_INVALID', '--budget-usd must be a positive finite number');
  }
  if ((input.budgetUsd as number) > (input.windowCapUsd as number)) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      '--budget-usd exceeds --window-cap-usd; lower --budget-usd to stay within the granted window cap',
    );
  }
  const ledgerPath = (input.ledgerPath ?? '').trim();
  if (!ledgerPath) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      'paid --stage0 execution requires an explicit --ledger <path> pointing to an initialized SQLite ledger with an open grant',
    );
  }

  const { models, concurrency } = validateStage0ModelsAndConcurrency({
    models: input.models,
    concurrency: input.concurrency,
    paidWindow,
  });

  const grant = validateOpenWindowGrant({
    ledgerPath,
    paidWindow,
    paidWindowToken,
    windowCapUsd: input.windowCapUsd as number,
    budgetUsd: input.budgetUsd as number,
  });

  return {
    paidWindow,
    paidWindowToken,
    windowCapUsd: input.windowCapUsd as number,
    budgetUsd: input.budgetUsd as number,
    ledgerPath: grant.ledgerPath,
    models,
    concurrency,
    grant,
  };
}

export interface BoundLoopbackProxy {
  paidWindow: string;
  paidWindowToken: string;
  origin: string;
}

export interface EndpointValidationContext {
  activeGrant?: { paidWindow: string; paidWindowToken: string };
  boundLoopbackProxy?: BoundLoopbackProxy;
}

/**
 * Validate a provider endpoint URL before constructing headers or sending bearer credentials:
 *   - Must parse cleanly without embedded URL credentials
 *   - Off loopback: MUST use https:// AND resolve to a ledger-priced host (no cleartext or unpriced third-party leak)
 *   - On loopback: REFUSED in live mode unless explicitly bound to the active paid-window grant's metering proxy origin
 */
export function validateProviderEndpointUrl(
  model: AllowedStage0Model,
  rawUrl: string,
  ctx: EndpointValidationContext = {},
): string {
  const provider = providerOfModel(model);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HandoffGuardError(
      'PREFLIGHT_HTTP_ABORT',
      provider + ' endpoint URL is invalid: ' + JSON.stringify(rawUrl),
    );
  }
  if (parsed.username || parsed.password) {
    throw new HandoffGuardError(
      'PREFLIGHT_HTTP_ABORT',
      provider + ' endpoint URL must not contain embedded credentials',
    );
  }
  if (provider === 'anthropic') {
    if (parsed.origin !== 'https://api.anthropic.com') {
      throw new HandoffGuardError(
        'PREFLIGHT_HTTP_ABORT',
        'ANTHROPIC_BASE_URL override is not supported by cat40 anthropicLoop (which always posts to https://api.anthropic.com/v1/messages); unset ANTHROPIC_BASE_URL before running paid Stage-0',
      );
    }
    return parsed.toString();
  }

  if (isLoopbackUrl(parsed.toString())) {
    const grant = ctx.activeGrant;
    const proxy = ctx.boundLoopbackProxy;
    let proxyOrigin: string | null = null;
    if (proxy) {
      try {
        proxyOrigin = new URL(proxy.origin).origin;
      } catch {
        proxyOrigin = null;
      }
    }
    const bound = Boolean(
      grant
      && proxy
      && proxyOrigin === parsed.origin
      && proxy.paidWindow === grant.paidWindow
      && proxy.paidWindowToken === grant.paidWindowToken,
    );
    if (!bound) {
      throw new HandoffGuardError(
        'PREFLIGHT_HTTP_ABORT',
        'refusing unbound loopback override for ' + provider + ' (' + parsed.origin + '): loopback metering proxy must be explicitly bound to the active window grant',
      );
    }
    return parsed.toString();
  }

  if (carriesKeyInCleartext(parsed.toString())) {
    throw new HandoffGuardError(
      'PREFLIGHT_HTTP_ABORT',
      provider + ' endpoint off loopback must use https:// before sending credentials (refusing ' + parsed.protocol + '//' + parsed.hostname + ')',
    );
  }

  const priced = priceRequest(parsed.toString(), {
    model: bareModelId(model),
    messages: [{ role: 'user', content: 'ok' }],
  });
  if (!priced) {
    throw new HandoffGuardError(
      'PREFLIGHT_HTTP_ABORT',
      provider + ' endpoint host "' + parsed.hostname + '" is not a ledger-priced provider host; refusing unmetered request',
    );
  }

  return parsed.toString();
}

export function resolveProviderEndpointUrl(
  model: AllowedStage0Model,
  env: Record<string, string | undefined>,
  ctx: EndpointValidationContext = {},
): string {
  const provider = providerOfModel(model);
  if (provider === 'anthropic') {
    const customBase = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
    const candidate = customBase ? customBase + '/v1/messages' : 'https://api.anthropic.com/v1/messages';
    return validateProviderEndpointUrl(model, candidate, ctx);
  }
  if (provider === 'gemini') {
    const base = (env.GEMINI_OPENAI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
    return validateProviderEndpointUrl(model, base + '/chat/completions', ctx);
  }
  const base = (env.PARTICLE_BASE_URL?.trim() || 'https://api.particle.ai/v1').replace(/\/+$/, '');
  return validateProviderEndpointUrl(model, base + '/chat/completions', ctx);
}

/** Validate configured base URLs for every selected model before preflight or live execution. */
export function validateStage0ProviderEndpoints(
  models: readonly AllowedStage0Model[],
  env: Record<string, string | undefined>,
  ctx: EndpointValidationContext = {},
): void {
  for (const model of models) {
    resolveProviderEndpointUrl(validateAllowedModel(model), env, ctx);
  }
}

export interface KeyPreflightOutcome {
  provider: 'anthropic' | 'gemini' | 'particle';
  keyEnv: 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY' | 'PARTICLE_API_KEY';
  model: AllowedStage0Model;
  status: number;
  ok: true;
}

function buildPreflightRequest(
  model: AllowedStage0Model,
  key: string,
  env: Record<string, string | undefined>,
  ctx: EndpointValidationContext = {},
): { url: string; init: RequestInit } {
  // Validate URL (HTTPS off loopback, ledger-priced host, active-grant loopback binding) BEFORE constructing headers.
  const url = resolveProviderEndpointUrl(model, env, ctx);
  const provider = providerOfModel(model);
  if (provider === 'anthropic') {
    return {
      url,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-opus-5-5',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'Reply with ok.' }],
        }),
      },
    };
  }
  if (provider === 'gemini') {
    return {
      url,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + key,
        },
        body: JSON.stringify({
          model: 'gemini-4-neon',
          max_completion_tokens: 1024,
          reasoning_effort: 'low',
          messages: [{ role: 'user', content: 'Reply with ok.' }],
        }),
      },
    };
  }
  return {
    url,
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + key,
      },
      body: JSON.stringify({
        model: 'particle-1',
        max_completion_tokens: 256,
        reasoning_effort: 'low',
        messages: [{ role: 'user', content: 'Reply with ok.' }],
      }),
    },
  };
}

function extractNonblankText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      if (part && typeof part === 'object') {
        const rec = part as Record<string, unknown>;
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim().length > 0) {
          return rec.text.trim();
        }
      }
    }
  }
  return null;
}

function validatePreflightBody(provider: 'anthropic' | 'gemini' | 'particle', bodyText: string): void {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', provider + ' live preflight returned HTTP 200 with empty body');
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', provider + ' live preflight returned non-JSON 2xx body');
  }
  if (provider === 'anthropic') {
    if (!Array.isArray(parsed.content) || !extractNonblankText(parsed.content)) {
      throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', 'anthropic live preflight returned 200 without nonblank assistant text');
    }
    return;
  }
  const choices = parsed.choices as Array<{ message?: { content?: unknown } }> | undefined;
  const msg = Array.isArray(choices) ? choices[0]?.message : undefined;
  if (!msg || !extractNonblankText(msg.content)) {
    throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', provider + ' live preflight returned 200 without nonblank assistant text in choices[0].message.content');
  }
}

/**
 * Assert that every live provider call runs strictly behind an active installPaidRequestGuard
 * on globalThis.fetch and never accepts an unguarded custom fetchImpl bypass.
 * Keyless tests install their mock transport UNDER withBudgetGuard(..., { fetchImpl })
 * or installPaidRequestGuard(run, { fetchImpl }) so the ledger guard always wraps dispatch.
 */
interface ActiveStage0GrantRecord {
  paidWindow: string;
  paidWindowToken: string;
  budgetRunId: string;
  active: boolean;
}

const ACTIVE_STAGE0_GRANTS = new Map<string, ActiveStage0GrantRecord>();

export function assertGuardedOrInjectedTransport(
  caller: string,
  fetchImpl?: typeof fetch,
  activeGrant?: { paidWindow: string; paidWindowToken: string },
): void {
  if (!paidRequestGuardActive()) {
    throw new HandoffGuardError(
      'PAID_OPT_IN_REQUIRED',
      caller + ' refused outside an active withBudgetGuard() paid window (install test transports under withBudgetGuard)',
    );
  }
  if (ACTIVE_STAGE0_GRANTS.size === 0) {
    throw new HandoffGuardError(
      'PAID_OPT_IN_REQUIRED',
      caller + ' refused without an active run-scoped handoff-bus grant token from withBudgetGuard() (an unrelated PaidRequestGuard cannot authorize handoff-bus live calls)',
    );
  }
  if (activeGrant) {
    const rec = ACTIVE_STAGE0_GRANTS.get(activeGrant.paidWindowToken);
    if (!rec || !rec.active || rec.paidWindow !== activeGrant.paidWindow) {
      throw new HandoffGuardError(
        'PAID_WINDOW_INVALID',
        caller + ' refused: activeGrant (' + activeGrant.paidWindow + '/' + activeGrant.paidWindowToken
        + ') does not match an active withBudgetGuard() run-scoped grant',
      );
    }
  } else if (ACTIVE_STAGE0_GRANTS.size > 1) {
    throw new HandoffGuardError(
      'PAID_WINDOW_INVALID',
      caller + ' refused: multiple concurrent withBudgetGuard() grants are active; pass explicit activeGrant to bind the call',
    );
  }
  if (fetchImpl && fetchImpl !== globalThis.fetch) {
    throw new HandoffGuardError(
      'PAID_OPT_IN_REQUIRED',
      caller + ' refused custom fetchImpl override: install test transports under withBudgetGuard() so all requests route through guarded globalThis.fetch',
    );
  }
}

/**
 * 1-call live API key preflight (R152).
 * Always gated behind active installPaidRequestGuard on globalThis.fetch.
 * Fails closed on missing key, invalid/cleartext/unbound endpoint, HTTP 401/402/403/429,
 * any non-2xx, network error, or empty/blank assistant text in 200 response.
 * Never logs or includes raw keys in error text.
 */
export async function probeStage0ProviderKeys(
  models: readonly AllowedStage0Model[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    activeGrant?: { paidWindow: string; paidWindowToken: string };
    boundLoopbackProxy?: BoundLoopbackProxy;
  } = {},
): Promise<KeyPreflightOutcome[]> {
  assertGuardedOrInjectedTransport('probeStage0ProviderKeys', opts.fetchImpl, opts.activeGrant);
  const env = opts.env ?? process.env;
  const fetchImpl = globalThis.fetch;
  const seenProviders = new Set<string>();
  const targets: AllowedStage0Model[] = [];
  for (const raw of models) {
    const m = validateAllowedModel(raw);
    const p = providerOfModel(m);
    if (!seenProviders.has(p)) {
      seenProviders.add(p);
      targets.push(m);
    }
  }

  const endpointCtx: EndpointValidationContext = {
    ...(opts.activeGrant ? { activeGrant: opts.activeGrant } : {}),
    ...(opts.boundLoopbackProxy ? { boundLoopbackProxy: opts.boundLoopbackProxy } : {}),
  };

  const outcomes: KeyPreflightOutcome[] = [];
  for (const model of targets) {
    const provider = providerOfModel(model);
    const keyEnv = requiredKeyEnvForModel(model);
    const key = (env[keyEnv] ?? '').trim();
    if (!key) {
      throw new HandoffGuardError('PREFLIGHT_KEY_MISSING', 'required provider key env ' + keyEnv + ' is unset or empty');
    }
    const req = buildPreflightRequest(model, key, env, endpointCtx);
    let res: Response;
    try {
      res = await fetchImpl(req.url, req.init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HandoffGuardError('PREFLIGHT_NETWORK_ERROR', provider + ' preflight network failure: ' + msg);
    }
    const text = await res.text().catch(() => '');
    if (ABORT_PREFLIGHT_STATUSES.has(res.status)) {
      throw new HandoffGuardError(
        'PREFLIGHT_HTTP_ABORT',
        provider + ' preflight aborted fail-closed on HTTP ' + res.status + ' (check key, balance, or quota)',
      );
    }
    if (!res.ok) {
      throw new HandoffGuardError(
        'PREFLIGHT_HTTP_ABORT',
        provider + ' preflight failed with HTTP ' + res.status,
      );
    }
    validatePreflightBody(provider, text);
    outcomes.push({ provider, keyEnv, model, status: res.status, ok: true });
  }
  return outcomes;
}

/**
 * Execute a paid callback behind an EXISTING open SQLite BudgetRun grant and
 * installPaidRequestGuard so every outbound provider request is reserved, reconciled,
 * and capped fail-closed against the bound grant.
 */
export async function withBudgetGuard<T>(
  opts: {
    ledgerPath: string;
    paidWindow: string;
    paidWindowToken: string;
    windowCapUsd: number;
    budgetUsd: number;
    closeGrantOnExit?: boolean;
    fetchImpl?: typeof fetch;
  },
  fn: (run: BudgetRun) => Promise<T>,
): Promise<{ result: T; spentUsd: number; budgetRunId: string }> {
  const bound = validateOpenWindowGrant({
    ledgerPath: opts.ledgerPath,
    paidWindow: opts.paidWindow,
    paidWindowToken: opts.paidWindowToken,
    windowCapUsd: opts.windowCapUsd,
    budgetUsd: opts.budgetUsd,
  });

  const run = BudgetRun.join({
    runId: bound.paidWindowToken,
    ledgerPath: bound.ledgerPath,
    programCapMaxUsd: opts.windowCapUsd,
    runBudgetMaxUsd: opts.budgetUsd,
  });
  const guard: PaidRequestGuard = installPaidRequestGuard(run, {
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const grantRec: ActiveStage0GrantRecord = {
    paidWindow: bound.paidWindow,
    paidWindowToken: bound.paidWindowToken,
    budgetRunId: run.runId,
    active: true,
  };
  ACTIVE_STAGE0_GRANTS.set(bound.paidWindowToken, grantRec);
  try {
    const result = await fn(run);
    const summary = run.summary();
    return { result, spentUsd: summary.actual_usd, budgetRunId: run.runId };
  } finally {
    grantRec.active = false;
    if (ACTIVE_STAGE0_GRANTS.get(bound.paidWindowToken) === grantRec) {
      ACTIVE_STAGE0_GRANTS.delete(bound.paidWindowToken);
    }
    guard.uninstall();
    run.close({ finish: Boolean(opts.closeGrantOnExit) });
  }
}

/** Shared async semaphore bounding total concurrent provider calls (including parallel_conflict fan-out). */
export function createConcurrencySemaphore(maxConcurrent: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (active < limit) {
      active++;
      return;
    }
    await new Promise<void>(resolve => queue.push(resolve));
  };
  const release = (): void => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * Bounded concurrency executor backed by Promise.allSettled so one task failure never cancels
 * sibling tasks and Neon/Particle concurrency never exceeds MAX_NEON_PARTICLE_CONCURRENCY.
 */
export async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results: Array<PromiseSettledResult<R>> = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const [settled] = await Promise.allSettled([worker(items[idx]!, idx)]);
      results[idx] = settled!;
    }
  });
  await Promise.allSettled(runners);
  return results;
}

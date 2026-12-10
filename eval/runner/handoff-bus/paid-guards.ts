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
  type PaidRequestGuard,
} from '../budget-ledger.ts';
import { suspendedCallProblem } from '../suspended-models.ts';
import { ALLOWED_STAGE0_MODELS, type AllowedStage0Model } from './types.ts';

export const PAID_WINDOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_NEON_PARTICLE_CONCURRENCY = 4;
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

export interface PaidStage0GateInput {
  paid: boolean;
  paidWindow?: string;
  paidWindowToken?: string;
  windowCapUsd?: number;
  budgetUsd?: number;
  models: readonly string[];
  concurrency: number;
}

export interface ValidatedPaidGate {
  paidWindow: string;
  paidWindowToken: string;
  windowCapUsd: number;
  budgetUsd: number;
  models: AllowedStage0Model[];
  concurrency: number;
}

/**
 * Enforce all pre-spend guardrails fail-closed:
 *   1. Explicit --paid opt-in flag
 *   2. Explicit --paid-window <unit> + --paid-window-token <token>
 *   3. Positive --window-cap-usd and --budget-usd with budgetUsd <= windowCapUsd
 *   4. Strict R54/R150 model allowlist
 *   5. Single isolated Particle window (CREW.md bar 1)
 *   6. Neon & Particle concurrency <= 4
 */
export function validatePaidStage0Gate(input: PaidStage0GateInput): ValidatedPaidGate {
  if (!input.paid) {
    throw new HandoffGuardError(
      'PAID_OPT_IN_REQUIRED',
      'paid --stage0 execution refused: pass explicit --paid along with --paid-window, --paid-window-token, --window-cap-usd, and --budget-usd',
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
      'paid --stage0 execution requires a non-empty --paid-window-token <token> (minimum 4 chars)',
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

  if (input.models.length === 0) {
    throw new HandoffGuardError('DISALLOWED_MODEL', 'at least one allowlisted model must be selected');
  }
  const models = [...new Set(input.models.map(validateAllowedModel))];

  const hasParticle = models.some(m => providerOfModel(m) === 'particle');
  const hasNonParticle = models.some(m => providerOfModel(m) !== 'particle');
  const windowIsParticle = isParticleWindowUnit(paidWindow);

  if (hasParticle && hasNonParticle) {
    throw new HandoffGuardError(
      'PARTICLE_ISOLATION_VIOLATION',
      'refusing to mix particle:particle-1 with non-Particle models in one paid run; run Particle alone in its own isolated paid window',
    );
  }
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

  return {
    paidWindow,
    paidWindowToken,
    windowCapUsd: input.windowCapUsd as number,
    budgetUsd: input.budgetUsd as number,
    models,
    concurrency: input.concurrency,
  };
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
): { url: string; init: RequestInit } {
  const provider = providerOfModel(model);
  if (provider === 'anthropic') {
    const customBase = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
    if (customBase && customBase !== 'https://api.anthropic.com') {
      throw new HandoffGuardError(
        'PREFLIGHT_HTTP_ABORT',
        'ANTHROPIC_BASE_URL override is not supported by cat40 anthropicLoop (which always posts to https://api.anthropic.com/v1/messages); unset ANTHROPIC_BASE_URL before running paid Stage-0',
      );
    }
    return {
      url: 'https://api.anthropic.com/v1/messages',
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
    const base = (env.GEMINI_OPENAI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
    return {
      url: base + '/chat/completions',
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + key,
        },
        body: JSON.stringify({
          model: 'gemini-4-neon',
          max_completion_tokens: 256,
          reasoning_effort: 'low',
          messages: [{ role: 'user', content: 'Reply with ok.' }],
        }),
      },
    };
  }
  const base = (env.PARTICLE_BASE_URL?.trim() || 'https://api.particle.ai/v1').replace(/\/+$/, '');
  return {
    url: base + '/chat/completions',
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + key,
      },
      body: JSON.stringify({
        model: 'particle-1',
        max_completion_tokens: 64,
        reasoning_effort: 'low',
        messages: [{ role: 'user', content: 'Reply with ok.' }],
      }),
    },
  };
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
    if (!Array.isArray(parsed.content) || parsed.content.length === 0) {
      throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', 'anthropic live preflight returned 200 without content blocks');
    }
    return;
  }
  const choices = parsed.choices as Array<{ message?: unknown }> | undefined;
  if (!Array.isArray(choices) || !choices[0]?.message) {
    throw new HandoffGuardError('PREFLIGHT_EMPTY_BODY', provider + ' live preflight returned 200 without choices[0].message');
  }
}

/**
 * 1-call live API key preflight (R152).
 * Fails closed on missing key, HTTP 401/402/403/429, any non-2xx, network error, or empty 200.
 * Never logs or includes raw keys in error text.
 */
export async function probeStage0ProviderKeys(
  models: readonly AllowedStage0Model[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<KeyPreflightOutcome[]> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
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

  const outcomes: KeyPreflightOutcome[] = [];
  for (const model of targets) {
    const provider = providerOfModel(model);
    const keyEnv = requiredKeyEnvForModel(model);
    const key = (env[keyEnv] ?? '').trim();
    if (!key) {
      throw new HandoffGuardError('PREFLIGHT_KEY_MISSING', 'required provider key env ' + keyEnv + ' is unset or empty');
    }
    const req = buildPreflightRequest(model, key, env);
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
 * Execute a paid callback behind a SQLite BudgetRun and installPaidRequestGuard so every
 * outbound provider request is reserved, reconciled, and capped fail-closed.
 */
export async function withBudgetGuard<T>(
  opts: {
    ledgerPath: string;
    windowCapUsd: number;
    budgetUsd: number;
    runnerName: string;
    fetchImpl?: typeof fetch;
  },
  fn: (run: BudgetRun) => Promise<T>,
): Promise<{ result: T; spentUsd: number; budgetRunId: string }> {
  if (!existsSync(opts.ledgerPath)) {
    initLedger({ ledgerPath: opts.ledgerPath, programCapUsd: opts.windowCapUsd });
  }
  const run = BudgetRun.open({
    runner: opts.runnerName,
    budgetUsd: opts.budgetUsd,
    ledgerPath: opts.ledgerPath,
    programCapMaxUsd: opts.windowCapUsd,
  });
  const guard: PaidRequestGuard = installPaidRequestGuard(run, {
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  try {
    const result = await fn(run);
    const summary = run.summary();
    return { result, spentUsd: summary.actual_usd, budgetRunId: run.runId };
  } finally {
    guard.uninstall();
    closeRun(run.ledgerPath, run.runId);
  }
}

/**
 * Bounded concurrency executor backed by Promise.allSettled so one task failure never cancels
 * sibling tasks and Neon/Particle concurrency never exceeds MAX_NEON_PARTICLE_CONCURRENCY.
 */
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
    active++;
  };
  const release = (): void => {
    active--;
    const next = queue.shift();
    if (next) next();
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

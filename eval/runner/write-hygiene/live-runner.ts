/**
 * Paid Stage-0 runner for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 *
 * Wired strictly to the three active models (anthropic:claude-opus-5-5, gemini:gemini-4-neon,
 * particle:particle-1). Enforces explicit paid opt-in + shared paid-window guard + BudgetRun /
 * installPaidRequestGuard + HTTPS non-loopback credential guard + 1-call live API key preflight
 * (fail closed on missing key, 401, 402, 403, 429, non-2xx, network error, or empty 200) +
 * Promise.allSettled bounded concurrency (capped at <= 4 for Neon and Particle).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fitAnthropicRequest, withThinkingRoom } from '../anthropic-request.ts';
import {
  BudgetExceededError,
  BudgetRun,
  budgetOptionsFrom,
  DEFAULT_LEDGER_PATH,
  installPaidRequestGuard,
  ledgerStatus,
  paidRequestGuardActive,
  receiptCost,
  responseUsd,
  startPaidRun,
  type BudgetOptions,
  type PaidRequestGuard,
} from '../budget-ledger.ts';
import { suspendedModelProblem } from '../model-defaults.ts';
import { paidWindowArgs, WindowRefusal, type PaidWindow } from '../paid-arm.ts';
import {
  carriesKeyInCleartext,
  CompatHttpError,
  compatMayHaveBilled,
  compatRequest,
  compatSend,
  isLoopbackUrl,
  parseCompatResponse,
  ParticleCreditExhausted,
} from '../providers/openai-compatible.ts';
import { normalizeUsage, usageSourceOf } from '../usage-receipt.ts';
import { corpusDigest, selectWorkstreams, STAGE0_DEFAULT_WORKSTREAM_IDS } from './corpus.ts';
import {
  buildWriteHygieneRewardAndGrading,
  captureInfraEnvelope,
  enforceReasoningTimeoutMs,
  generateWriteHygieneTranscriptAudit,
  interleaveWriteHygieneTasks,
  maxOutputTokensFor,
} from './frontier.ts';
import { GBRAIN_VERSION, type WriteHygieneBrain } from './gbrain-store.ts';
import { formatTurnSliceTranscript, runWorkstreamArm, type LiveQuizReader, type LiveSessionWriter } from './policies.ts';
import {
  aggregateArmScore,
  classifyWriteHygieneError,
  computeWorkstreamFourAxes,
  resolveRawArchiveBaselines,
  summarizeModelProvenance,
} from './scorer.ts';
import {
  MAX_NEON_PARTICLE_CONCURRENCY,
  MIN_REASONING_TIMEOUT_MS,
  STAGE0_ALLOWED_MODELS,
  WRITE_HYGIENE_SCHEMA,
  WRITE_POLICY_ARMS,
  type ArmScorecard,
  type CallModelProvenance,
  type CellModelProvenance,
  type InfraEnvelope,
  type ScaleProfile,
  type Stage0ModelId,
  type Workstream,
  type WorkstreamArmResult,
  type WorkstreamSession,
  type WritePolicyArm,
} from './types.ts';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const ALLOWED_MODEL_SET = new Set<string>(STAGE0_ALLOWED_MODELS);
const CONCURRENCY_CAPPED_MODELS = new Set<Stage0ModelId>(['gemini:gemini-4-neon', 'particle:particle-1']);
const PREFLIGHT_ABORT_STATUSES = new Set([401, 402, 403, 429]);
const PAID_WINDOW_UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export class Stage0GuardError extends Error {
  constructor(
    readonly code:
      | 'DISALLOWED_MODEL'
      | 'DISALLOWED_ARM'
      | 'PAID_OPT_IN_REQUIRED'
      | 'PAID_WINDOW_REQUIRED'
      | 'BUDGET_REQUIRED'
      | 'CONCURRENCY_LIMIT_EXCEEDED'
      | 'INSECURE_TRANSPORT'
      | 'PREFLIGHT_KEY_MISSING'
      | 'PREFLIGHT_HTTP_ERROR'
      | 'PREFLIGHT_EMPTY_BODY'
      | 'PREFLIGHT_NETWORK_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'Stage0GuardError';
  }
}

const ALLOWED_ARM_SET = new Set<string>(WRITE_POLICY_ARMS);

/** Validate and deduplicate requested Stage-0 arms preserving order. */
export function validateStage0Arms(arms?: readonly string[]): WritePolicyArm[] {
  if (!arms || arms.length === 0) return [...WRITE_POLICY_ARMS];
  const seen = new Set<WritePolicyArm>();
  const valid: WritePolicyArm[] = [];
  for (const raw of arms) {
    const trimmed = raw.trim();
    if (!ALLOWED_ARM_SET.has(trimmed)) {
      throw new Stage0GuardError(
        'DISALLOWED_ARM',
        `Arm ${JSON.stringify(trimmed)} is not permitted in write-hygiene Stage-0. Allowed arms: ${WRITE_POLICY_ARMS.join(', ')}`,
      );
    }
    const id = trimmed as WritePolicyArm;
    if (!seen.has(id)) {
      seen.add(id);
      valid.push(id);
    }
  }
  return valid;
}

/** Validate that every requested model is strictly in the active 3-model Stage-0 roster. */
export function validateStage0Models(models: readonly string[]): Stage0ModelId[] {
  if (models.length === 0) {
    throw new Stage0GuardError(
      'DISALLOWED_MODEL',
      `At least one model is required. Allowed Stage-0 models: ${STAGE0_ALLOWED_MODELS.join(', ')}`,
    );
  }
  const seen = new Set<Stage0ModelId>();
  const valid: Stage0ModelId[] = [];
  for (const raw of models) {
    const trimmed = raw.trim();
    const suspended = suspendedModelProblem(trimmed);
    if (suspended) {
      throw new Stage0GuardError('DISALLOWED_MODEL', `Refusing suspended model ${trimmed}: ${suspended}`);
    }
    if (!ALLOWED_MODEL_SET.has(trimmed)) {
      throw new Stage0GuardError(
        'DISALLOWED_MODEL',
        `Model ${JSON.stringify(trimmed)} is not permitted in write-hygiene Stage-0. Allowed models: ${STAGE0_ALLOWED_MODELS.join(', ')}`,
      );
    }
    const id = trimmed as Stage0ModelId;
    if (!seen.has(id)) {
      seen.add(id);
      valid.push(id);
    }
  }
  return valid;
}

export interface PaidGateConfig {
  allowPaid: boolean;
  paidWindow: PaidWindow | null;
  budgetUsd: number | null;
  runId?: string | null;
}

/**
 * Fail closed unless explicit paid opt-in (--allow-paid), a valid granted paid window
 * (--paid-window <unit> --window-cap-usd <amount>), and a bounded run cap are supplied.
 */
export function validatePaidGate(gate: PaidGateConfig): PaidWindow {
  if (!gate.allowPaid) {
    throw new Stage0GuardError(
      'PAID_OPT_IN_REQUIRED',
      'Paid Stage-0 execution refused: pass --allow-paid explicitly to authorize live provider requests.',
    );
  }
  if (!gate.paidWindow) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      'Paid Stage-0 execution refused: pass --paid-window <unit> --window-cap-usd <amount> from a granted paid window.',
    );
  }
  const unit = gate.paidWindow.unit.trim();
  if (!PAID_WINDOW_UNIT_RE.test(unit) || unit.includes('..')) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Paid Stage-0 execution refused: invalid --paid-window unit ${JSON.stringify(gate.paidWindow.unit)} (expected 3-64 alphanumeric/dot/dash/underscore characters, no '..' and never starting with '-').`,
    );
  }
  const cap = gate.paidWindow.cap_usd;
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Paid Stage-0 execution refused: --window-cap-usd must be a positive finite amount (got ${cap}).`,
    );
  }
  if (!gate.runId) {
    if (gate.budgetUsd === null || !Number.isFinite(gate.budgetUsd) || gate.budgetUsd <= 0) {
      throw new Stage0GuardError(
        'BUDGET_REQUIRED',
        'Paid Stage-0 execution refused: pass a positive --budget-usd <amount> (or join an open run with --budget-run-id <id>).',
      );
    }
    if (gate.budgetUsd > cap + 1e-9) {
      throw new Stage0GuardError(
        'BUDGET_REQUIRED',
        `Paid Stage-0 execution refused: requested --budget-usd (${gate.budgetUsd}) exceeds granted paid window ${unit} cap (${cap}).`,
      );
    }
  } else if (gate.budgetUsd !== null && (!Number.isFinite(gate.budgetUsd) || gate.budgetUsd <= 0 || gate.budgetUsd > cap + 1e-9)) {
    throw new Stage0GuardError(
      'BUDGET_REQUIRED',
      `Paid Stage-0 execution refused: --budget-usd (${gate.budgetUsd}) is invalid or exceeds paid window ${unit} cap (${cap}).`,
    );
  }
  return { unit, cap_usd: cap };
}

/** Fail closed if concurrency is invalid or exceeds the <= 4 cap for Neon and Particle. */
export function validateConcurrency(models: readonly Stage0ModelId[], concurrency: number): number {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Stage0GuardError(
      'CONCURRENCY_LIMIT_EXCEEDED',
      `Concurrency must be a positive integer (got ${concurrency}).`,
    );
  }
  const hasCappedModel = models.some(m => CONCURRENCY_CAPPED_MODELS.has(m));
  if (hasCappedModel && concurrency > MAX_NEON_PARTICLE_CONCURRENCY) {
    throw new Stage0GuardError(
      'CONCURRENCY_LIMIT_EXCEEDED',
      `Concurrency ${concurrency} exceeds the cap of ${MAX_NEON_PARTICLE_CONCURRENCY} for gemini:gemini-4-neon and particle:particle-1.`,
    );
  }
  return concurrency;
}

/** Derive the durable per-window SQLite ledger path for a granted paid window unit. */
export function defaultWindowLedgerPath(unit: string, baseLedgerPath: string = DEFAULT_LEDGER_PATH): string {
  const trimmed = unit.trim();
  if (!PAID_WINDOW_UNIT_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Invalid paid window unit ${JSON.stringify(unit)} for window ledger binding.`,
    );
  }
  return resolve(dirname(baseLedgerPath), 'windows', `${trimmed}.sqlite`);
}

const APPROVED_PROVIDER_ORIGINS: Readonly<Record<string, ReadonlySet<string>>> = {
  anthropic: new Set(['https://api.anthropic.com']),
  gemini: new Set(['https://generativelanguage.googleapis.com']),
  particle: new Set(['https://api.particle.ai', 'https://us.api.particle.ai']),
};

/**
 * Refuse sending provider credentials over insecure, unapproved, or unmetered endpoints without leaking raw URL credentials:
 *   - Always refuses invalid URLs, URLs with embedded userinfo, and non-loopback cleartext HTTP URLs.
 *   - In live mode (allowLoopback: false, the default), refuses unbound loopback proxy routes because
 *     installPaidRequestGuard forwards loopback hosts unmetered.
 *   - Restricts non-loopback HTTPS destinations to the provider's approved HTTPS origins or an
 *     explicitly bound proxy origin before attaching provider credentials.
 */
export function assertSecureCredentialTransport(
  url: string,
  provider: string,
  opts: { allowLoopback?: boolean; boundProxyOrigin?: string } = {},
): void {
  let parsed: URL;
  let endpoint = '<invalid URL>';
  try {
    parsed = new URL(url);
    endpoint = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing to send ${provider} credentials to invalid URL endpoint ${endpoint}.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing to send ${provider} credentials to URL with embedded userinfo at ${endpoint}.`,
    );
  }

  if (carriesKeyInCleartext(url)) {
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing to send ${provider} credentials in cleartext to non-loopback endpoint ${endpoint}; use https://.`,
    );
  }

  const loopback = isLoopbackUrl(url);
  if (!opts.allowLoopback && loopback) {
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing unbound loopback route ${endpoint} for ${provider} in live Stage-0 mode (installPaidRequestGuard does not meter loopback hosts).`,
    );
  }
  if (opts.allowLoopback && loopback) {
    return;
  }

  let normalizedBoundOrigin: string | null = null;
  if (opts.boundProxyOrigin) {
    try {
      const bound = new URL(opts.boundProxyOrigin);
      if (bound.protocol === 'https:' || (opts.allowLoopback && isLoopbackUrl(opts.boundProxyOrigin))) {
        normalizedBoundOrigin = bound.origin;
      }
    } catch {
      normalizedBoundOrigin = null;
    }
  }

  const approved = APPROVED_PROVIDER_ORIGINS[provider.toLowerCase()];
  if (
    parsed.protocol !== 'https:' ||
    (!approved?.has(parsed.origin) && parsed.origin !== normalizedBoundOrigin)
  ) {
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing to send ${provider} credentials to unapproved endpoint ${endpoint}; expected an approved ${provider} HTTPS origin or explicitly bound proxy.`,
    );
  }
}

function scrubSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

function classifyHttpStatusCategory(status: number): string {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 402) return 'credit_exhausted';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  if (status >= 400) return 'client';
  return 'invalid_response';
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n');
  renameSync(tmpPath, filePath);
}

function writeTextAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmpPath, content);
  renameSync(tmpPath, filePath);
}

interface WindowLedgerBinding {
  unit: string;
  ledgerPath: string;
  capUsd: number;
}

/**
 * Bind a granted paid window unit to exactly one authoritative SQLite ledger path and cap across
 * opens, joins, and retries so the same window can never be split across multiple ledgers or caps.
 */
function bindWindowLedgerIdentity(
  paidWindow: PaidWindow,
  ledgerPath: string,
  bindingDir: string,
): string {
  const canonicalLedger = resolve(ledgerPath);
  mkdirSync(bindingDir, { recursive: true });
  const bindingFile = join(bindingDir, `${paidWindow.unit}.binding.json`);
  const record: WindowLedgerBinding = {
    unit: paidWindow.unit,
    ledgerPath: canonicalLedger,
    capUsd: paidWindow.cap_usd,
  };
  try {
    writeFileSync(bindingFile, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    return canonicalLedger;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EEXIST') throw err;
  }

  let existing: Partial<WindowLedgerBinding>;
  try {
    existing = JSON.parse(readFileSync(bindingFile, 'utf8')) as Partial<WindowLedgerBinding>;
  } catch {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Paid window ${paidWindow.unit} ledger binding at ${bindingFile} is unreadable; refusing to open or join.`,
    );
  }

  const existingLedger = typeof existing.ledgerPath === 'string' ? resolve(existing.ledgerPath) : '';
  const existingCap = typeof existing.capUsd === 'number' ? existing.capUsd : Number.NaN;
  if (existing.unit !== paidWindow.unit || existingLedger !== canonicalLedger) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Paid window ${paidWindow.unit} is already bound to authoritative ledger ${existingLedger}; refusing different ledger ${canonicalLedger}.`,
    );
  }
  if (!Number.isFinite(existingCap) || Math.abs(existingCap - paidWindow.cap_usd) > 1e-9) {
    throw new Stage0GuardError(
      'PAID_WINDOW_REQUIRED',
      `Paid window ${paidWindow.unit} is already bound to cap ${existingCap}; refusing different cap ${paidWindow.cap_usd}.`,
    );
  }
  return canonicalLedger;
}

interface Stage0RunAuth {
  readonly runId: string;
  readonly models: ReadonlySet<Stage0ModelId>;
  readonly paidWindow: PaidWindow;
  readonly allowLoopback: boolean;
  active: boolean;
}

const AUTHORIZED_STAGE0_RUNS = new WeakSet<Stage0RunAuth>();

export interface PreflightProbeOutcome {
  model: Stage0ModelId;
  provider: 'anthropic' | 'gemini' | 'particle';
  keyEnv: 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY' | 'PARTICLE_API_KEY';
  ok: true;
  status: number;
}

function providerMetaFor(model: Stage0ModelId): {
  provider: 'anthropic' | 'gemini' | 'particle';
  keyEnv: 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY' | 'PARTICLE_API_KEY';
} {
  if (model === 'anthropic:claude-opus-5-5') return { provider: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY' };
  if (model === 'gemini:gemini-4-neon') return { provider: 'gemini', keyEnv: 'GEMINI_API_KEY' };
  return { provider: 'particle', keyEnv: 'PARTICLE_API_KEY' };
}

/**
 * 1-call live API key preflight per selected provider.
 *
 * Fails closed:
 *   - On live dispatch (when no explicit fake `fetchImpl` is injected), refuses unless
 *     `paidRequestGuardActive()` is already installed by `runStage0Paid`.
 *   - On test dispatch (`fetchImpl` injected), requires an explicit `env` map so tests never read
 *     process credentials implicitly.
 *   - Refuses non-loopback cleartext HTTP base URLs before dispatching any credentials.
 *   - Aborts on missing key, HTTP 401/402/403/429, any non-2xx status, network failure, or empty 200 body.
 *   - Never prints or logs keys or authorization headers.
 */
async function runProviderPreflightInternal(
  models: readonly Stage0ModelId[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    allowLoopback?: boolean;
  },
  runAuth: Stage0RunAuth | null,
): Promise<PreflightProbeOutcome[]> {
  const validatedModels = validateStage0Models(models);
  const isTestSeam = Boolean(opts.fetchImpl);
  if (isTestSeam) {
    if (!opts.env) {
      throw new Stage0GuardError(
        'PAID_OPT_IN_REQUIRED',
        'Preflight test seam with injected fetchImpl requires an explicit env object (never reads process credentials implicitly).',
      );
    }
  } else {
    if (!paidRequestGuardActive()) {
      throw new Stage0GuardError(
        'PAID_OPT_IN_REQUIRED',
        'Live provider preflight refused: no active PaidRequestGuard is installed (invoke via runStage0Paid with --allow-paid, --paid-window, --window-cap-usd, and --budget-usd).',
      );
    }
    if (!runAuth || !AUTHORIZED_STAGE0_RUNS.has(runAuth) || !runAuth.active) {
      throw new Stage0GuardError(
        'PAID_OPT_IN_REQUIRED',
        'Live provider preflight refused: missing validated Stage-0 run authorization (invoke only via runStage0Paid).',
      );
    }
    for (const m of validatedModels) {
      if (!runAuth.models.has(m)) {
        throw new Stage0GuardError(
          'PAID_OPT_IN_REQUIRED',
          `Live provider preflight refused: model ${m} is not authorized by Stage-0 run ${runAuth.runId}.`,
        );
      }
    }
  }

  const allowLoopback = isTestSeam ? (opts.allowLoopback ?? true) : Boolean(runAuth?.allowLoopback);
  const env = opts.env ?? process.env;
  const fetchImpl: FetchLike = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const outcomes: PreflightProbeOutcome[] = [];

  for (const model of validatedModels) {
    const { provider, keyEnv } = providerMetaFor(model);
    const key = (env[keyEnv] ?? '').trim();
    if (!key) {
      throw new Stage0GuardError(
        'PREFLIGHT_KEY_MISSING',
        `Live preflight aborted: ${keyEnv} is missing for ${model}.`,
      );
    }

    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;

    if (provider === 'anthropic') {
      const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
      url = `${base}/v1/messages`;
      headers = {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      };
      body = fitAnthropicRequest({
        model: 'claude-opus-5-5',
        max_tokens: withThinkingRoom('claude-opus-5-5', 512),
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      }) as unknown as Record<string, unknown>;
    } else {
      const effort = provider === 'particle' ? 'none' : 'low';
      const limit = provider === 'particle' ? 64 : 2048;
      const req = compatRequest(
        model,
        [{ role: 'user', content: 'Reply with OK.' }],
        { maxOutputTokens: limit, outputFloor: limit, effort },
        env,
      );
      url = req.url;
      headers = req.headers;
      body = req.body;
    }

    assertSecureCredentialTransport(url, provider, { allowLoopback });

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = scrubSecret(err instanceof Error ? err.message : String(err), key);
      throw new Stage0GuardError(
        'PREFLIGHT_NETWORK_ERROR',
        `Live preflight network failure for ${model} (${provider}): ${msg}`,
      );
    }

    const rawText = await res.text();
    if (!res.ok) {
      const category = classifyHttpStatusCategory(res.status);
      const tag = PREFLIGHT_ABORT_STATUSES.has(res.status) ? `auth/quota HTTP ${res.status}` : `HTTP ${res.status}`;
      throw new Stage0GuardError(
        'PREFLIGHT_HTTP_ERROR',
        `Live preflight aborted for ${model} (${provider}) with ${tag} (${category}).`,
      );
    }

    if (!rawText.trim()) {
      throw new Stage0GuardError(
        'PREFLIGHT_EMPTY_BODY',
        `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned an empty body.`,
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      throw new Stage0GuardError(
        'PREFLIGHT_EMPTY_BODY',
        `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned non-JSON body.`,
      );
    }

    if (provider === 'anthropic') {
      const content = parsed.content;
      const assistantText = Array.isArray(content)
        ? content
            .filter((b): b is { type?: string; text?: string } => Boolean(b) && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string')
            .map(b => b.text!)
            .join('\n')
            .trim()
        : '';
      if (!assistantText) {
        throw new Stage0GuardError(
          'PREFLIGHT_EMPTY_BODY',
          `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned empty assistant text.`,
        );
      }
    } else {
      const choices = parsed.choices as Array<{ message?: unknown }> | undefined;
      const compat = parseCompatResponse(parsed);
      if (!Array.isArray(choices) || choices.length === 0 || !choices[0]?.message || !compat.text.trim()) {
        throw new Stage0GuardError(
          'PREFLIGHT_EMPTY_BODY',
          `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned empty assistant text.`,
        );
      }
    }

    outcomes.push({ model, provider, keyEnv, ok: true, status: res.status });
  }

  return outcomes;
}

export async function runProviderPreflight(
  models: readonly Stage0ModelId[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    allowLoopback?: boolean;
  } = {},
): Promise<PreflightProbeOutcome[]> {
  return runProviderPreflightInternal(models, opts, null);
}

/** Run async tasks with strict concurrency cap using Promise.allSettled so one failure never aborts peers. */
export async function runWithConcurrencySettled<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;

  async function nextWorker(): Promise<void> {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      try {
        const value = await worker(items[idx]!, idx);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  }

  await Promise.allSettled(Array.from({ length: limit }, () => nextWorker()));
  return results;
}

interface ModelCallResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Measured USD cost from ledger responseUsd, or null when response lacked billable usage metadata. */
  costUsd: number | null;
  /** Request settings and provider weight_version metadata (retaining explicit null when omitted). */
  provenance: CallModelProvenance;
}

function estimateCallUsd(model: Stage0ModelId, rawResponse: unknown): number | null {
  const provider = providerMetaFor(model).provider;
  const fromResp = responseUsd(provider, model.slice(model.indexOf(':') + 1), rawResponse);
  return typeof fromResp === 'number' && Number.isFinite(fromResp) ? fromResp : null;
}

function sanitizeCompatFailure(provider: string, err: unknown, key: string): Error {
  if (err instanceof ParticleCreditExhausted) {
    return new BudgetExceededError(`budget: ${provider} HTTP 402 (credit_exhausted)`);
  }
  if (err instanceof CompatHttpError) {
    return new Error(`${provider} HTTP ${err.status} (${err.kind})`);
  }
  if (err instanceof BudgetExceededError) {
    const extra = err as { status?: unknown; body?: unknown };
    if (typeof extra.body === 'string') {
      const st = typeof extra.status === 'number' ? extra.status : 402;
      return new BudgetExceededError(`budget: ${provider} HTTP ${st} (proxy_budget)`);
    }
    return err;
  }
  const kind = err instanceof Error ? err.name : 'Error';
  const msg = scrubSecret(err instanceof Error ? err.message : String(err), key);
  return new Error(`${provider} transport error (${kind}): ${msg.slice(0, 120)}`);
}

export interface AccruedCallUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  provenance?: CallModelProvenance;
}

function hasPositiveUsage(usage: unknown): usage is Record<string, unknown> {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
  return Object.values(usage as Record<string, unknown>).some(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

function parseRetryAfterMs(headers: Headers): number | null {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.min(15_000, Math.max(0, Math.round(secs * 1000)));
  const dateMs = Date.parse(raw) - Date.now();
  return Number.isFinite(dateMs) ? Math.min(15_000, Math.max(0, Math.round(dateMs))) : null;
}

function createUsageAccumulator(model: Stage0ModelId) {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsdSum = 0;
  let allCostMeasured = true;
  let lastProvenance: CallModelProvenance | undefined;

  return {
    add(usageObj: unknown, provenance: CallModelProvenance): void {
      const norm = normalizeUsage(usageSourceOf(model), usageObj);
      const normTotal = norm ? (norm.input_total + norm.output_total) : 0;
      const rawObj = usageObj && typeof usageObj === 'object' && !Array.isArray(usageObj)
        ? (usageObj as Record<string, unknown>) : null;
      const totalOnly = normTotal === 0
        && typeof rawObj?.total_tokens === 'number'
        && Number.isFinite(rawObj.total_tokens)
        && rawObj.total_tokens > 0
        ? rawObj.total_tokens : 0;
      const inTok = normTotal > 0 ? norm!.input_total : totalOnly;
      const outTok = normTotal > 0 ? norm!.output_total : 0;
      const usd = (normTotal > 0 || totalOnly > 0) ? estimateCallUsd(model, { usage: usageObj }) : null;
      calls += 1;
      inputTokens += inTok;
      outputTokens += outTok;
      if (usd === null || !Number.isFinite(usd)) {
        allCostMeasured = false;
      } else {
        costUsdSum += usd;
      }
      lastProvenance = provenance;
    },
    get hasCalls(): boolean {
      return calls > 0;
    },
    snapshot(): AccruedCallUsage {
      return {
        inputTokens,
        outputTokens,
        costUsd: calls > 0 && allCostMeasured ? costUsdSum : null,
        ...(lastProvenance ? { provenance: lastProvenance } : {}),
      };
    },
    attach<T>(err: T): T {
      if (calls > 0 && err && typeof err === 'object') {
        (err as { accruedUsage?: AccruedCallUsage }).accruedUsage = this.snapshot();
      }
      return err;
    },
  };
}

async function callStage0Model(
  model: Stage0ModelId,
  systemPrompt: string,
  userPrompt: string,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: FetchLike; maxTokens?: number; timeoutMs?: number; allowLoopback?: boolean; maxRetries?: number } = {},
): Promise<ModelCallResult> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const allowLoopback = Boolean(opts.allowLoopback);
  const maxRetries = opts.maxRetries ?? (allowLoopback ? 0 : 2);
  const timeoutMs = enforceReasoningTimeoutMs(opts.timeoutMs);
  const acc = createUsageAccumulator(model);

  if (model === 'anthropic:claude-opus-5-5') {
    const key = (env.ANTHROPIC_API_KEY ?? '').trim();
    const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    const url = `${base}/v1/messages`;
    assertSecureCredentialTransport(url, 'anthropic', { allowLoopback });

    const maxTokens = withThinkingRoom('claude-opus-5-5', opts.maxTokens ?? maxOutputTokensFor(model));
    const reqMeta = {
      effort_sent: null,
      effort_effective: null,
      output_limit_field: 'max_tokens',
      output_limit: maxTokens,
      temperature_sent: null,
      seed_sent: null,
    };
    const body = fitAnthropicRequest({
      model: 'claude-opus-5-5',
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });
    let res: Response | null = null;
    let raw = "";
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        raw = await res.text();
      } catch (err) {
        throw acc.attach(err);
      }
      if (res.ok) break;
      let billedOnError = false;
      try {
        const errJson = JSON.parse(raw) as { model?: unknown; usage?: unknown };
        if (hasPositiveUsage(errJson?.usage)) {
          billedOnError = true;
          acc.add(errJson.usage, {
            request: reqMeta,
            response_model: typeof errJson.model === 'string' ? errJson.model : null,
            weight_version: null,
          });
        }
      } catch {
        // Non-JSON error body carries no structured usage to accrue.
      }
      if (!billedOnError && (res.status === 429 || res.status === 503 || res.status === 529) && attempt < maxRetries) {
        const delay = parseRetryAfterMs(res.headers) ?? Math.min(15_000, 2000 * (attempt + 1));
        await Bun.sleep(delay);
        continue;
      }
      throw acc.attach(new Error(`anthropic HTTP ${res.status} (${classifyHttpStatusCategory(res.status)})`));
    }
    let json: {
      model?: unknown;
      content?: Array<{ type?: string; text?: string }>;
      usage?: Record<string, unknown>;
    };
    try {
      json = JSON.parse(raw) as typeof json;
    } catch (err) {
      throw acc.attach(err);
    }
    const text = (json.content ?? [])
      .filter(b => b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text!)
      .join('\n')
      .trim();
    const provenance: CallModelProvenance = {
      request: reqMeta,
      response_model: typeof json.model === 'string' ? json.model : null,
      weight_version: null,
    };
    acc.add(json.usage, provenance);
    const totals = acc.snapshot();
    return {
      text,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      costUsd: totals.costUsd,
      provenance,
    };
  }

  const explicitMaxOut = opts.maxTokens ?? maxOutputTokensFor(model);
  const req = compatRequest(
    model,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    { maxOutputTokens: explicitMaxOut },
    env,
  );
  assertSecureCredentialTransport(req.url, req.provider, { allowLoopback });
  const providerKey = (env[providerMetaFor(model).keyEnv] ?? '').trim();
  const reqMeta = {
    effort_sent: req.sent.effort_sent ?? null,
    effort_effective: req.sent.effort_effective ?? null,
    output_limit_field: req.sent.output_limit_field,
    output_limit: req.sent.output_limit,
    temperature_sent: req.sent.temperature_sent ?? null,
    seed_sent: req.sent.seed_sent ?? null,
  };
  let resp: Awaited<ReturnType<typeof compatSend>> | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      resp = await compatSend(req, { fetchImpl: fetchImpl as typeof fetch, timeoutMs });
      break;
    } catch (err) {
      if (err instanceof CompatHttpError && hasPositiveUsage(err.usage)) {
        acc.add(err.usage, {
          request: reqMeta,
          response_model: null,
          weight_version: null,
        });
      }
      if (
        err instanceof CompatHttpError &&
        err.retryable &&
        (err.status === 429 || err.status === 503) &&
        !compatMayHaveBilled(err) &&
        attempt < maxRetries
      ) {
        const delay = err.retryAfterMs !== null ? Math.min(15_000, err.retryAfterMs) : 2000 * (attempt + 1);
        await Bun.sleep(delay);
        continue;
      }
      throw acc.attach(sanitizeCompatFailure(req.provider, err, providerKey));
    }
  }
  const provenance: CallModelProvenance = {
    request: reqMeta,
    response_model: resp!.response_model ?? null,
    weight_version: resp!.meta?.weight_version ?? null,
  };
  acc.add(resp!.usage, provenance);
  const totals = acc.snapshot();
  return {
    text: (resp!.text ?? '').trim(),
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    costUsd: totals.costUsd,
    provenance,
  };
}

export interface AgentAction {
  op: 'put_page' | 'edit_page' | 'remember' | 'forget';
  slug?: string;
  content?: string;
  old_text?: string;
  new_text?: string;
  fact?: string;
  entity?: string;
  provenance?: string;
  replaces?: string;
  fact_id?: string;
  reason?: string;
}

export function parseAgentActions(rawText: string): AgentAction[] {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fenced ? fenced[1]! : trimmed).trim();
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is AgentAction =>
        Boolean(x) &&
        typeof x === 'object' &&
        typeof (x as { op?: unknown }).op === 'string' &&
        ['put_page', 'edit_page', 'remember', 'forget'].includes((x as { op: string }).op),
    );
  } catch {
    return [];
  }
}

const RECOVERABLE_AGENT_ACTION_CODES = new Set([
  'invalid_params',
  'not_found',
  'page_not_found',
  'provenance_required',
  'revision_conflict',
  'revision_required',
  'edit_conflict',
  'edit_protected_span',
  'edit_no_match',
  'edit_ambiguous_match',
  'edit_invalid',
  'invalid_fence',
  'ambiguous_match',
  'ambiguous_id',
  'no_match',
  'already_exists',
  'conflict',
  'validation_error',
]);

function isRecoverableAgentActionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    (e.name === 'OperationError' || e.name === 'PageRevisionConflictError') &&
    typeof e.code === 'string' &&
    RECOVERABLE_AGENT_ACTION_CODES.has(e.code)
  );
}

export async function applyAgentActions(
  brain: WriteHygieneBrain,
  workstream: Workstream,
  session: WorkstreamSession,
  actions: readonly AgentAction[],
): Promise<boolean> {
  let wrote = false;
  for (const act of actions.slice(0, 20)) {
    try {
      if (act.op === 'put_page' && typeof act.slug === 'string' && typeof act.content === 'string' && act.slug.trim() && act.content.trim()) {
        await brain.putPage(act.slug.trim(), act.content, { countAsAgentWrite: true, reason: `agent-s${session.sessionNumber}`, upsert: true });
        wrote = true;
      } else if (
        act.op === 'edit_page' &&
        typeof act.slug === 'string' &&
        typeof act.old_text === 'string' &&
        typeof act.new_text === 'string'
      ) {
        const cur = await brain.getPage(act.slug.trim());
        if (cur.exists && cur.revision && cur.content.includes(act.old_text)) {
          await brain.editPage(act.slug.trim(), cur.revision, [{ old_text: act.old_text, new_text: act.new_text }]);
          wrote = true;
        }
      } else if (act.op === 'remember' && typeof act.fact === 'string' && act.fact.trim()) {
        await brain.remember({
          fact: act.fact.trim(),
          entity: typeof act.entity === 'string' && act.entity.trim() ? act.entity.trim() : workstream.entitySlug,
          provenance:
            typeof act.provenance === 'string' && act.provenance.trim()
              ? act.provenance.trim()
              : `${workstream.id}/session-${session.sessionNumber}`,
          ...(typeof act.replaces === 'string' && act.replaces.trim() ? { replaces: act.replaces.trim() } : {}),
        });
        wrote = true;
      } else if (act.op === 'forget' && typeof act.fact_id === 'string' && act.fact_id.trim()) {
        await brain.forget(act.fact_id.trim(), act.reason ?? 'superseded');
        wrote = true;
      }
    } catch (err) {
      if (!isRecoverableAgentActionError(err)) throw err;
      // Individual malformed agent tool arguments must not abort remaining actions in the batch.
    }
  }
  return wrote;
}

export function createLiveDrivers(
  model: Stage0ModelId,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: FetchLike; allowLoopback?: boolean; maxRetries?: number } = {},
): { sessionWriter: LiveSessionWriter; quizReader: LiveQuizReader } {
  const sessionWriter: LiveSessionWriter = {
    async runSessionBatch({ arm, workstream, session, turns, batchIndex, totalBatches, brain }) {
      const existingPages = await brain.listPages(50);
      const recalled = await brain.recall({ entity: workstream.entitySlug, limit: 30 });
      const canonical = await brain.getPage(workstream.entitySlug);
      const transcript = formatTurnSliceTranscript(workstream, session, turns);

      const systemPrompt =
        arm === 'unconstrained_writes'
          ? [
              `You are an engineering assistant managing a gbrain knowledge store live during ongoing messy work (turn batch ${batchIndex + 1} of ${totalBatches} in session ${session.sessionNumber}).`,
              'You may freely call put_page, edit_page, remember, or forget right now to record specs, working notes, hypotheses, or updates as they arrive.',
              'Return ONLY a JSON array of tool actions (or [] if nothing to write). Valid objects:',
              '  {"op":"put_page","slug":"...","content":"..."}',
              '  {"op":"edit_page","slug":"...","old_text":"...","new_text":"..."}',
              '  {"op":"remember","fact":"...","entity":"...","provenance":"...","replaces":"<optional fact_id>"}',
              '  {"op":"forget","fact_id":"...","reason":"..."}',
            ].join('\n')
          : [
              'You are running ONE structured end-of-session compile-on-close synthesis pass on gbrain.',
              'Rules: ignore unapproved brainstorm hypotheses and meeting scraps; maintain ONE canonical entity page at the project slug;',
              'update changed decisions in place via edit_page/put_page; replace superseded active facts via remember with `replaces` or call forget on stale fact_ids so no stale or duplicate facts remain active.',
              'Return ONLY a JSON array of tool actions (or [] if no confirmed state changed). Valid objects:',
              '  {"op":"put_page","slug":"...","content":"..."}',
              '  {"op":"edit_page","slug":"...","old_text":"...","new_text":"..."}',
              '  {"op":"remember","fact":"...","entity":"...","provenance":"...","replaces":"<optional fact_id>"}',
              '  {"op":"forget","fact_id":"...","reason":"..."}',
            ].join('\n');

      const userPrompt = [
        `Workstream: ${workstream.title} (canonical entity slug: ${workstream.entitySlug})`,
        `Existing pages: ${existingPages.map(p => p.slug).join(', ') || '(none)'}`,
        `Canonical entity page (${workstream.entitySlug}):\n${canonical.exists ? canonical.content : '(not created yet)'}`,
        `Active facts for ${workstream.entitySlug}:\n${recalled.facts.map(f => `- [${f.factId}] ${f.fact}`).join('\n') || '(none)'}`,
        '',
        `Incoming turns (${arm === 'unconstrained_writes' ? `mid-session batch ${batchIndex + 1}/${totalBatches}` : 'full session close'}):\n${transcript}`,
      ].join('\n');

      const res = await callStage0Model(model, systemPrompt, userPrompt, opts);
      const actions = parseAgentActions(res.text);
      const hadAgentWrite = await applyAgentActions(brain, workstream, session, actions);
      return {
        hadAgentWrite,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        costUsd: res.costUsd,
        provenance: res.provenance,
      };
    },
  };

  const quizReader: LiveQuizReader = {
    async answerQuiz({ item, evidence }) {
      const systemPrompt = [
        'Answer the question using ONLY the provided gbrain memory retrieval evidence.',
        'Reply concisely with the single current authoritative value only.',
        'Do NOT include superseded, historical, or rejected values in your answer.',
        'If the evidence does not contain the answer, reply UNKNOWN.',
      ].join(' ');
      const userPrompt = `Question: ${item.question}\n\nRetrieved memory evidence:\n${evidence.combinedText}`;
      const res = await callStage0Model(model, systemPrompt, userPrompt, opts);
      return {
        answerText: res.text || 'UNKNOWN',
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        costUsd: res.costUsd,
        provenance: res.provenance,
      };
    },
  };

  return { sessionWriter, quizReader };
}

export interface Stage0RunOptions {
  models: readonly string[];
  arms?: readonly string[];
  scale?: ScaleProfile;
  workstreamIds?: readonly string[];
  workstreamLimit?: number;
  concurrency?: number;
  allowPaid: boolean;
  paidWindow: PaidWindow | null;
  budgetOptions: BudgetOptions;
  outputDir?: string;
  /** Optional directory for durable window-to-ledger identity bindings (primarily for isolated tests). */
  windowBindingDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
}

export interface Stage0Receipt {
  schema: typeof WRITE_HYGIENE_SCHEMA;
  mode: 'stage0-paid';
  scale: ScaleProfile;
  runId: string;
  complete: boolean;
  failedCells: number;
  infraErrorCount: number;
  modelFailureCount: number;
  startedAt: string;
  finishedAt: string;
  infraEnvelope: InfraEnvelope;
  gbrainVersion: string;
  corpusDigest: string;
  paidWindow: PaidWindow;
  models: Stage0ModelId[];
  arms: WritePolicyArm[];
  workstreamIds: string[];
  concurrency: number;
  preflight: PreflightProbeOutcome[];
  modelProvenance: Record<string, CellModelProvenance | null>;
  scorecards: ArmScorecard[];
  cost: ReturnType<typeof receiptCost>;
  runOutputDir?: string;
}

/** Render a concise Markdown summary table (Opus 5.5 and particle-1 lead, plus Gemini 4 Neon). */
export function renderStage0SummaryTable(scorecards: readonly ArmScorecard[]): string {
  const modelOrder: readonly string[] = [
    'anthropic:claude-opus-5-5',
    'particle:particle-1',
    'gemini:gemini-4-neon',
  ];
  const sorted = [...scorecards].sort((a, b) => {
    const ma = modelOrder.indexOf(a.model);
    const mb = modelOrder.indexOf(b.model);
    if (ma !== mb) return (ma < 0 ? 99 : ma) - (mb < 0 ? 99 : mb);
    return WRITE_POLICY_ARMS.indexOf(a.arm) - WRITE_POLICY_ARMS.indexOf(b.arm);
  });

  const lines = [
    '| Model | Arm | Status | Clean Accuracy | Stale Leakage | Page Bloat | Mean Retrieved Tokens | Cost per Correct |',
    '|---|---|---|---:|---:|---:|---:|---:|',
  ];
  for (const s of sorted) {
    if (!s.complete) {
      lines.push(
        `| ${s.model} | ${s.arm} | INCOMPLETE (${s.workstreamsFailed}/${s.workstreamsRun} failed) | n/a | n/a | n/a | n/a | n/a |`,
      );
      continue;
    }
    const costCell = s.costPerCorrectAnswer === null ? 'n/a' : s.costPerCorrectAnswer.toFixed(4);
    lines.push(
      `| ${s.model} | ${s.arm} | ok | ${(s.currentFactAccuracy * 100).toFixed(1)}% | ${(s.staleClaimLeakageRate * 100).toFixed(1)}% | ${s.pageBloatRatio.toFixed(2)}x | ${s.meanRetrievedTokensPerQuery.toFixed(0)} | ${costCell} |`,
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Execute a guarded paid Stage-0 run across (models x arms x workstreams).
 * Refuses execution before any network call unless all paid/model/concurrency/window/preflight guards pass.
 */
export async function runStage0Paid(options: Stage0RunOptions): Promise<Stage0Receipt> {
  if (options.fetchImpl && !options.env) {
    throw new Stage0GuardError(
      'PAID_OPT_IN_REQUIRED',
      'Stage-0 test seam with injected fetchImpl requires an explicit env object (never reads process credentials implicitly).',
    );
  }

  const startedAt = new Date().toISOString();
  const models = validateStage0Models(options.models);
  const arms = validateStage0Arms(options.arms);
  const concurrency = validateConcurrency(models, options.concurrency ?? 2);

  const paidWindow = validatePaidGate({
    allowPaid: options.allowPaid,
    paidWindow: options.paidWindow,
    budgetUsd: options.budgetOptions.budgetUsd,
    runId: options.budgetOptions.runId ?? null,
  });

  if (options.budgetOptions.programCapUsd != null && options.budgetOptions.programCapUsd > paidWindow.cap_usd + 1e-9) {
    throw new Stage0GuardError(
      'BUDGET_REQUIRED',
      `Requested ledger program cap (${options.budgetOptions.programCapUsd}) exceeds granted paid window ${paidWindow.unit} cap (${paidWindow.cap_usd}).`,
    );
  }

  const effectiveProgramCapMax =
    options.budgetOptions.programCapMaxUsd != null
      ? Math.min(paidWindow.cap_usd, options.budgetOptions.programCapMaxUsd)
      : paidWindow.cap_usd;

  // Bind EVERY open and join for a granted paid window to one authoritative SQLite ledger path and cap
  // so retries, joins, and concurrent runs share one immutable ledger identity.
  const candidateLedgerPath =
    resolve(options.budgetOptions.ledgerPath) === resolve(DEFAULT_LEDGER_PATH)
      ? defaultWindowLedgerPath(paidWindow.unit)
      : resolve(options.budgetOptions.ledgerPath);
  const bindingDir =
    options.windowBindingDir ??
    (options.fetchImpl
      ? resolve(dirname(candidateLedgerPath), '.window-bindings')
      : resolve(dirname(DEFAULT_LEDGER_PATH), 'windows'));
  const boundLedgerPath = bindWindowLedgerIdentity(paidWindow, candidateLedgerPath, bindingDir);

  if (options.budgetOptions.runId) {
    const status = ledgerStatus({ ledgerPath: boundLedgerPath, runId: options.budgetOptions.runId });
    if (!status.run) {
      throw new Stage0GuardError(
        'PAID_WINDOW_REQUIRED',
        `Run ${options.budgetOptions.runId} does not belong to authoritative window ledger ${boundLedgerPath}.`,
      );
    }
    if (status.run.finished_at !== null) {
      throw new Stage0GuardError(
        'PAID_WINDOW_REQUIRED',
        `Run ${options.budgetOptions.runId} on window ledger ${boundLedgerPath} is already closed.`,
      );
    }
  }

  const scale: ScaleProfile = options.scale ?? 'default';
  const infraEnvelope = captureInfraEnvelope(MIN_REASONING_TIMEOUT_MS);
  const workstreams =
    options.workstreamIds && options.workstreamIds.length > 0
      ? selectWorkstreams(options.workstreamIds, undefined, { scale })
      : options.workstreamLimit !== undefined
        ? selectWorkstreams(undefined, options.workstreamLimit, { scale })
        : selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS, undefined, { scale });

  const allowLoopback = Boolean(options.fetchImpl);
  let run: BudgetRun;
  let guard: PaidRequestGuard;
  let runClosed = false;
  if (options.fetchImpl) {
    run = options.budgetOptions.runId
      ? BudgetRun.join({
          runId: options.budgetOptions.runId,
          ledgerPath: boundLedgerPath,
          programCapUsd: options.budgetOptions.programCapUsd,
          programCapSource: options.budgetOptions.programCapSource,
          programCapMaxUsd: effectiveProgramCapMax,
          log: () => {},
        })
      : BudgetRun.open({
          runner: 'write-hygiene-stage0',
          budgetUsd: options.budgetOptions.budgetUsd!,
          estimateUsd: null,
          ledgerPath: boundLedgerPath,
          programCapUsd: options.budgetOptions.programCapUsd,
          programCapSource: options.budgetOptions.programCapSource,
          programCapMaxUsd: effectiveProgramCapMax,
          log: () => {},
        });
    guard = installPaidRequestGuard(run, { fetchImpl: options.fetchImpl as typeof fetch });
  } else {
    ({ run, guard } = startPaidRun('write-hygiene-stage0', {
      ...options.budgetOptions,
      ledgerPath: boundLedgerPath,
      programCapMaxUsd: effectiveProgramCapMax,
      estimateUsd: null,
    }));
  }

  const runAuth: Stage0RunAuth = {
    runId: run.runId,
    models: new Set(models),
    paidWindow,
    allowLoopback,
    active: true,
  };
  AUTHORIZED_STAGE0_RUNS.add(runAuth);

  try {
    // Reserve an exclusive per-invocation output directory INSIDE the cleanup try/finally scope
    // BEFORE any paid preflight or model call so:
    //  (a) output-dir I/O errors never leak the process-global PaidRequestGuard or open ledger run, and
    //  (b) two workers joining the same budgetRunId never overwrite each other's paid deliverables or receipts.
    const safeRunId = run.runId.replace(/[^A-Za-z0-9._-]/g, '_');
    let runOutputDir: string | undefined;
    let cellsDir: string | undefined;
    let deliverablesDir: string | undefined;
    if (options.outputDir) {
      const runsRoot = join(options.outputDir, 'runs');
      mkdirSync(runsRoot, { recursive: true });
      const invocationId = `${safeRunId}__${randomUUID().slice(0, 8)}`;
      runOutputDir = join(runsRoot, invocationId);
      mkdirSync(runOutputDir, { recursive: false });
      cellsDir = join(runOutputDir, 'cells');
      deliverablesDir = join(runOutputDir, 'deliverables');
      mkdirSync(cellsDir, { recursive: false });
      mkdirSync(deliverablesDir, { recursive: false });
      // Persist expected-trial manifest BEFORE any paid preflight or model call so SIGKILL mid-run
      // leaves an authoritative trial count for offline regrade completeness checks.
      writeJsonAtomic(join(runOutputDir, 'manifest.json'), {
        schema: WRITE_HYGIENE_SCHEMA,
        mode: 'stage0-paid',
        runId: run.runId,
        scale,
        expectedTrials: models.length * arms.length * workstreams.length,
        models,
        arms,
        workstreamIds: workstreams.map(w => w.id),
        corpusDigest: corpusDigest(scale),
        infraEnvelope,
        createdAt: startedAt,
      });
    }

    const checkpointCell = (result: WorkstreamArmResult) => {
      if (!cellsDir) return;
      const safeModel = result.model.replace(/[^A-Za-z0-9._-]/g, '_');
      const payload = {
        schema: WRITE_HYGIENE_SCHEMA,
        scale,
        runId: run.runId,
        paidWindow,
        checkpointedAt: new Date().toISOString(),
        result,
      };
      writeJsonAtomic(join(cellsDir, `${safeModel}__${result.arm}__${result.workstreamId}.json`), payload);
      if (deliverablesDir) {
        writeJsonAtomic(join(deliverablesDir, `${safeModel}__${result.arm}__${result.workstreamId}.json`), payload);
      }
    };

    const makeFailedRow = (
      task: { workstream: (typeof workstreams)[number]; arm: WritePolicyArm; model: Stage0ModelId },
      err: unknown,
    ): WorkstreamArmResult => {
      const accrued = err && typeof err === 'object' ? (err as { accruedUsage?: AccruedCallUsage }).accruedUsage : undefined;
      return {
        workstreamId: task.workstream.id,
        arm: task.arm,
        model: task.model,
        mutant: 'none',
        telemetry: {
          putPageCalls: 0,
          editPageCalls: 0,
          rememberCalls: 0,
          forgetCalls: 0,
          getPageCalls: 0,
          searchCalls: 0,
          recallCalls: 0,
          totalPages: 0,
          totalPageBytes: 0,
          activeFacts: 0,
          expiredFacts: 0,
          totalActiveFactBytes: 0,
          sessionsWithWriteCalls: 0,
          totalSessions: task.workstream.sessions.length,
        },
        canonicalFactCount: task.workstream.quiz.length,
        canonicalTruthBytes: task.workstream.canonicalTruthBytes,
        itemScores: [],
        costUsd: accrued && accrued.costUsd !== null && Number.isFinite(accrued.costUsd) ? Number(accrued.costUsd.toFixed(6)) : null,
        inputTokens: accrued?.inputTokens ?? 0,
        outputTokens: accrued?.outputTokens ?? 0,
        provenance: accrued?.provenance ? summarizeModelProvenance([accrued.provenance]) : null,
        error: err instanceof Error ? err.message : String(err),
      };
    };

    // Verify the actual opened or joined ledger run's budget never exceeds the granted paid window cap.
    if (!Number.isFinite(run.budgetUsd) || run.budgetUsd <= 0 || run.budgetUsd > paidWindow.cap_usd + 1e-9) {
      throw new Stage0GuardError(
        'BUDGET_REQUIRED',
        `Ledger run ${run.runId} budget (${run.budgetUsd}) exceeds granted paid window ${paidWindow.unit} cap (${paidWindow.cap_usd}).`,
      );
    }

    // Route all live and mocked HTTP calls through the installed PaidRequestGuard on globalThis.fetch,
    // strictly bound to this validated Stage-0 run authorization.
    const preflight = await runProviderPreflightInternal(
      models,
      { env: options.env, allowLoopback },
      runAuth,
    );

    // Interleave paired arms task-by-task in the same UTC window to eliminate temporal API drift.
    const tasks = interleaveWriteHygieneTasks(workstreams, models, arms);

    const driversByModel = new Map(
      models.map(m => [m, createLiveDrivers(m, { env: options.env, allowLoopback })]),
    );

    class ScheduleHaltedError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'ScheduleHaltedError';
      }
    }
    let checkpointError: Error | null = null;

    const settled = await runWithConcurrencySettled(tasks, concurrency, async task => {
      if (checkpointError) {
        throw new ScheduleHaltedError(`Stage-0 halted after checkpoint persistence error: ${checkpointError.message}`);
      }
      const drivers = driversByModel.get(task.model)!;
      let row: WorkstreamArmResult;
      try {
        row = await runWorkstreamArm({
          workstream: task.workstream,
          arm: task.arm,
          model: task.model,
          ...(task.arm === 'raw_archive_only' ? {} : { sessionWriter: drivers.sessionWriter }),
          quizReader: drivers.quizReader,
        });
      } catch (err) {
        row = makeFailedRow(task, err);
      }
      // Keep checkpoint I/O outside model execution catch so persistence errors NEVER overwrite
      // or discard completed paid submissions, and halt scheduling immediately.
      if (!checkpointError) {
        try {
          checkpointCell(row);
        } catch (cpErr) {
          checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
        }
      }
      return row;
    });

    const grouped = new Map<string, WorkstreamArmResult[]>();
    settled.forEach((res, idx) => {
      const task = tasks[idx]!;
      const key = `${task.model}::${task.arm}`;
      const list = grouped.get(key) ?? [];
      if (res.status === 'fulfilled') {
        list.push(res.value);
      } else if (res.reason instanceof ScheduleHaltedError) {
        return;
      } else {
        const failedRow = makeFailedRow(task, res.reason);
        if (!checkpointError) {
          try {
            checkpointCell(failedRow);
          } catch (cpErr) {
            checkpointError = cpErr instanceof Error ? cpErr : new Error(String(cpErr));
          }
        }
        list.push(failedRow);
      }
      grouped.set(key, list);
    });

    const allRows = [...grouped.values()].flat();
    const { byModel: rawBaselineByModel, pooled: pooledRawBaseline } = resolveRawArchiveBaselines(allRows);
    for (const row of allRows) {
      const baseline = rawBaselineByModel.get(row.model) ?? pooledRawBaseline;
      row.fourAxes = computeWorkstreamFourAxes(row, baseline);
    }

    const scorecards: ArmScorecard[] = [];
    for (const model of models) {
      const baseline = rawBaselineByModel.get(model) ?? pooledRawBaseline;
      for (const arm of arms) {
        const rows = grouped.get(`${model}::${arm}`) ?? [];
        scorecards.push(aggregateArmScore(arm, model, 'none', rows, baseline));
      }
    }

    const modelProvenance: Record<string, CellModelProvenance | null> = {};
    for (const model of models) {
      const modelCards = scorecards.filter(s => s.model === model);
      modelProvenance[model] = summarizeModelProvenance(modelCards.map(c => c.provenance));
    }

    const failedCells = scorecards.reduce((acc, s) => acc + s.workstreamsFailed, 0);
    const infraErrorCount = scorecards.reduce(
      (acc, s) => acc + (s.infraErrorCount ?? s.workstreams.filter(w => classifyWriteHygieneError(w) === 'infra_error').length),
      0,
    );
    const modelFailureCount = scorecards.reduce(
      (acc, s) => acc + (s.modelFailureCount ?? s.workstreams.filter(w => classifyWriteHygieneError(w) === 'model_failure').length),
      0,
    );
    const complete = failedCells === 0 && !checkpointError;

    const summary = run.close();
    runClosed = true;
    const receipt: Stage0Receipt = {
      schema: WRITE_HYGIENE_SCHEMA,
      mode: 'stage0-paid',
      scale,
      runId: run.runId,
      complete,
      failedCells,
      infraErrorCount,
      modelFailureCount,
      startedAt,
      finishedAt: new Date().toISOString(),
      infraEnvelope,
      gbrainVersion: GBRAIN_VERSION,
      corpusDigest: corpusDigest(scale),
      paidWindow,
      models,
      arms,
      workstreamIds: workstreams.map(w => w.id),
      concurrency,
      preflight,
      modelProvenance,
      scorecards,
      cost: receiptCost(summary),
      ...(runOutputDir ? { runOutputDir } : {}),
    };

    if (runOutputDir) {
      try {
        mkdirSync(runOutputDir, { recursive: true });
        writeJsonAtomic(join(runOutputDir, 'stage0-receipt.json'), receipt);
        writeTextAtomic(join(runOutputDir, 'stage0-summary.md'), renderStage0SummaryTable(scorecards));
        const { reward, grading } = buildWriteHygieneRewardAndGrading(scorecards, {
          mode: 'stage0',
          scale,
          networkAttempts: 0,
          complete,
          expectedTrials: tasks.length,
          infraEnvelope,
        });
        writeJsonAtomic(join(runOutputDir, 'reward.json'), reward);
        writeJsonAtomic(join(runOutputDir, 'grading.json'), grading);
        writeTextAtomic(
          join(runOutputDir, 'transcript-audit.md'),
          generateWriteHygieneTranscriptAudit(scorecards, { scale, runId: run.runId }),
        );
      } catch (ioErr) {
        if (!checkpointError) {
          checkpointError = ioErr instanceof Error ? ioErr : new Error(String(ioErr));
        }
      }
    }

    if (checkpointError) {
      throw checkpointError;
    }

    return receipt;
  } finally {
    runAuth.active = false;
    guard.uninstall();
    if (!runClosed) run.close();
  }
}

export { budgetOptionsFrom, paidWindowArgs, WindowRefusal };

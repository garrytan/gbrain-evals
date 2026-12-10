/**
 * Paid Stage-0 runner for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 *
 * Wired strictly to the three active models (anthropic:claude-opus-5-5, gemini:gemini-4-neon,
 * particle:particle-1). Enforces explicit paid opt-in + shared paid-window guard + BudgetRun /
 * installPaidRequestGuard + HTTPS non-loopback credential guard + 1-call live API key preflight
 * (fail closed on missing key, 401, 402, 403, 429, non-2xx, network error, or empty 200) +
 * Promise.allSettled bounded concurrency (capped at <= 4 for Neon and Particle).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fitAnthropicRequest, withThinkingRoom } from '../anthropic-request.ts';
import {
  BudgetRun,
  budgetOptionsFrom,
  chatPrice,
  DEFAULT_LEDGER_PATH,
  installPaidRequestGuard,
  paidRequestGuardActive,
  receiptCost,
  responseUsd,
  startPaidRun,
  type BudgetOptions,
  type PaidRequestGuard,
} from '../budget-ledger.ts';
import { suspendedModelProblem } from '../model-defaults.ts';
import { paidWindowArgs, WindowRefusal, type PaidWindow } from '../paid-arm.ts';
import { carriesKeyInCleartext, compatRequest, compatSend } from '../providers/openai-compatible.ts';
import { corpusDigest, selectWorkstreams, STAGE0_DEFAULT_WORKSTREAM_IDS } from './corpus.ts';
import { GBRAIN_VERSION, type WriteHygieneBrain } from './gbrain-store.ts';
import { formatTurnSliceTranscript, runWorkstreamArm, type LiveQuizReader, type LiveSessionWriter } from './policies.ts';
import { aggregateArmScore } from './scorer.ts';
import {
  MAX_NEON_PARTICLE_CONCURRENCY,
  STAGE0_ALLOWED_MODELS,
  WRITE_HYGIENE_SCHEMA,
  WRITE_POLICY_ARMS,
  type ArmScorecard,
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

/** Refuse sending provider credentials in cleartext over non-loopback HTTP URLs without leaking raw URL credentials. */
export function assertSecureCredentialTransport(url: string, provider: string): void {
  if (carriesKeyInCleartext(url)) {
    let endpoint = '<invalid URL>';
    try {
      const parsed = new URL(url);
      endpoint = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
    } catch {
      endpoint = '<invalid URL>';
    }
    throw new Stage0GuardError(
      'INSECURE_TRANSPORT',
      `Refusing to send ${provider} credentials in cleartext to non-loopback endpoint ${endpoint}; use https:// or a loopback metering proxy.`,
    );
  }
}

function scrubSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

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
export async function runProviderPreflight(
  models: readonly Stage0ModelId[],
  opts: {
    env?: Record<string, string | undefined>;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  } = {},
): Promise<PreflightProbeOutcome[]> {
  if (opts.fetchImpl) {
    if (!opts.env) {
      throw new Stage0GuardError(
        'PAID_OPT_IN_REQUIRED',
        'Preflight test seam with injected fetchImpl requires an explicit env object (never reads process credentials implicitly).',
      );
    }
  } else if (!paidRequestGuardActive()) {
    throw new Stage0GuardError(
      'PAID_OPT_IN_REQUIRED',
      'Live provider preflight refused: no active PaidRequestGuard is installed (invoke via runStage0Paid with --allow-paid, --paid-window, --window-cap-usd, and --budget-usd).',
    );
  }

  const env = opts.env ?? process.env;
  const fetchImpl: FetchLike = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const outcomes: PreflightProbeOutcome[] = [];

  for (const model of models) {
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
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      }) as unknown as Record<string, unknown>;
    } else {
      const effort = provider === 'particle' ? 'none' : 'low';
      const req = compatRequest(
        model,
        [{ role: 'user', content: 'Reply with OK.' }],
        { maxOutputTokens: 32, outputFloor: 32, effort },
        env,
      );
      url = req.url;
      headers = req.headers;
      body = req.body;
    }

    assertSecureCredentialTransport(url, provider);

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
      const snippet = scrubSecret(rawText.trim().slice(0, 200), key);
      const tag = PREFLIGHT_ABORT_STATUSES.has(res.status) ? `auth/quota HTTP ${res.status}` : `HTTP ${res.status}`;
      throw new Stage0GuardError(
        'PREFLIGHT_HTTP_ERROR',
        `Live preflight aborted for ${model} (${provider}) with ${tag}: ${snippet || 'empty error body'}`,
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
      if (!Array.isArray(content) || content.length === 0) {
        throw new Stage0GuardError(
          'PREFLIGHT_EMPTY_BODY',
          `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned empty content[].`,
        );
      }
    } else {
      const choices = parsed.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        throw new Stage0GuardError(
          'PREFLIGHT_EMPTY_BODY',
          `Live preflight aborted for ${model} (${provider}): HTTP ${res.status} returned empty choices[].`,
        );
      }
    }

    outcomes.push({ model, provider, keyEnv, ok: true, status: res.status });
  }

  return outcomes;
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
  /** Measured USD cost from response usage, or null when provider response lacked usage metadata. */
  costUsd: number | null;
}

function estimateCallUsd(model: Stage0ModelId, inputTokens: number, outputTokens: number, rawResponse: unknown): number | null {
  const provider = providerMetaFor(model).provider;
  const fromResp = responseUsd(provider, model.slice(model.indexOf(':') + 1), rawResponse);
  if (typeof fromResp === 'number' && Number.isFinite(fromResp)) return fromResp;
  const price = chatPrice(model);
  if (!price) return null;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

async function callStage0Model(
  model: Stage0ModelId,
  systemPrompt: string,
  userPrompt: string,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: FetchLike; maxTokens?: number } = {},
): Promise<ModelCallResult> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  if (model === 'anthropic:claude-opus-5-5') {
    const key = (env.ANTHROPIC_API_KEY ?? '').trim();
    const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    const url = `${base}/v1/messages`;
    assertSecureCredentialTransport(url, 'anthropic');

    const maxTokens = withThinkingRoom('claude-opus-5-5', opts.maxTokens ?? 4096);
    const body = fitAnthropicRequest({
      model: 'claude-opus-5-5',
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300_000),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`Anthropic HTTP ${res.status}: ${scrubSecret(raw.slice(0, 300), key)}`);
    }
    const json = JSON.parse(raw) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
    };
    const text = (json.content ?? [])
      .filter(b => b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text!)
      .join('\n')
      .trim();
    const rawIn = json.usage?.input_tokens;
    const rawOut = json.usage?.output_tokens;
    const hasUsage =
      typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 &&
      typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0;
    const inputTokens = hasUsage ? rawIn : 0;
    const outputTokens = hasUsage ? rawOut : 0;
    return {
      text,
      inputTokens,
      outputTokens,
      costUsd: hasUsage ? estimateCallUsd(model, inputTokens, outputTokens, json) : null,
    };
  }

  const req = compatRequest(
    model,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {},
    env,
  );
  assertSecureCredentialTransport(req.url, req.provider);
  const resp = await compatSend(req, { fetchImpl: fetchImpl as typeof fetch });
  const usage = resp.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
  const rawIn = usage?.prompt_tokens;
  const rawOut = usage?.completion_tokens;
  const hasUsage =
    typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 &&
    typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0;
  const inputTokens = hasUsage ? rawIn : 0;
  const outputTokens = hasUsage ? rawOut : 0;
  return {
    text: (resp.text ?? '').trim(),
    inputTokens,
    outputTokens,
    costUsd: hasUsage ? estimateCallUsd(model, inputTokens, outputTokens, { usage: resp.usage }) : null,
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
    } catch {
      // Individual malformed agent tool arguments must not abort remaining actions in the batch.
    }
  }
  return wrote;
}

function createLiveDrivers(
  model: Stage0ModelId,
  opts: { env?: Record<string, string | undefined>; fetchImpl?: FetchLike } = {},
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
      };
    },
  };

  return { sessionWriter, quizReader };
}

export interface Stage0RunOptions {
  models: readonly string[];
  arms?: readonly WritePolicyArm[];
  workstreamIds?: readonly string[];
  workstreamLimit?: number;
  concurrency?: number;
  allowPaid: boolean;
  paidWindow: PaidWindow | null;
  budgetOptions: BudgetOptions;
  outputDir?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
}

export interface Stage0Receipt {
  schema: typeof WRITE_HYGIENE_SCHEMA;
  mode: 'stage0-paid';
  complete: boolean;
  failedCells: number;
  startedAt: string;
  finishedAt: string;
  gbrainVersion: string;
  corpusDigest: string;
  paidWindow: PaidWindow;
  models: Stage0ModelId[];
  arms: WritePolicyArm[];
  workstreamIds: string[];
  concurrency: number;
  preflight: PreflightProbeOutcome[];
  scorecards: ArmScorecard[];
  cost: ReturnType<typeof receiptCost>;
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
  const arms: WritePolicyArm[] = options.arms && options.arms.length > 0 ? [...options.arms] : [...WRITE_POLICY_ARMS];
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

  // Bind each granted paid window without a custom ledger path to one durable window-capped SQLite ledger
  // so retries and concurrent invocations share a single remaining balance capped at paidWindow.cap_usd.
  const boundLedgerPath =
    !options.budgetOptions.runId && options.budgetOptions.ledgerPath === DEFAULT_LEDGER_PATH
      ? defaultWindowLedgerPath(paidWindow.unit)
      : options.budgetOptions.ledgerPath;

  const workstreams =
    options.workstreamIds && options.workstreamIds.length > 0
      ? selectWorkstreams(options.workstreamIds)
      : options.workstreamLimit !== undefined
        ? selectWorkstreams(undefined, options.workstreamLimit)
        : selectWorkstreams(STAGE0_DEFAULT_WORKSTREAM_IDS);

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

  try {
    // Verify the actual opened or joined ledger run's budget never exceeds the granted paid window cap.
    if (!Number.isFinite(run.budgetUsd) || run.budgetUsd <= 0 || run.budgetUsd > paidWindow.cap_usd + 1e-9) {
      throw new Stage0GuardError(
        'BUDGET_REQUIRED',
        `Ledger run ${run.runId} budget (${run.budgetUsd}) exceeds granted paid window ${paidWindow.unit} cap (${paidWindow.cap_usd}).`,
      );
    }

    // Route all live and mocked HTTP calls through the installed PaidRequestGuard on globalThis.fetch.
    const preflight = await runProviderPreflight(models, {
      env: options.env,
    });

    interface CellTask {
      model: Stage0ModelId;
      arm: WritePolicyArm;
      workstream: Workstream;
    }

    const tasks: CellTask[] = [];
    for (const model of models) {
      for (const arm of arms) {
        for (const workstream of workstreams) {
          tasks.push({ model, arm, workstream });
        }
      }
    }

    const driversByModel = new Map(
      models.map(m => [m, createLiveDrivers(m, { env: options.env })]),
    );

    const settled = await runWithConcurrencySettled(tasks, concurrency, async task => {
      const drivers = driversByModel.get(task.model)!;
      return runWorkstreamArm({
        workstream: task.workstream,
        arm: task.arm,
        model: task.model,
        ...(task.arm === 'raw_archive_only' ? {} : { sessionWriter: drivers.sessionWriter }),
        quizReader: drivers.quizReader,
      });
    });

    const grouped = new Map<string, WorkstreamArmResult[]>();
    settled.forEach((res, idx) => {
      const task = tasks[idx]!;
      const key = `${task.model}::${task.arm}`;
      const list = grouped.get(key) ?? [];
      if (res.status === 'fulfilled') {
        list.push(res.value);
      } else {
        list.push({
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
          costUsd: null,
          inputTokens: 0,
          outputTokens: 0,
          error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        });
      }
      grouped.set(key, list);
    });

    const scorecards: ArmScorecard[] = [];
    for (const model of models) {
      for (const arm of arms) {
        const rows = grouped.get(`${model}::${arm}`) ?? [];
        scorecards.push(aggregateArmScore(arm, model, 'none', rows));
      }
    }

    const failedCells = scorecards.reduce((acc, s) => acc + s.workstreamsFailed, 0);
    const complete = failedCells === 0;

    const summary = run.close();
    runClosed = true;
    const receipt: Stage0Receipt = {
      schema: WRITE_HYGIENE_SCHEMA,
      mode: 'stage0-paid',
      complete,
      failedCells,
      startedAt,
      finishedAt: new Date().toISOString(),
      gbrainVersion: GBRAIN_VERSION,
      corpusDigest: corpusDigest(),
      paidWindow,
      models,
      arms,
      workstreamIds: workstreams.map(w => w.id),
      concurrency,
      preflight,
      scorecards,
      cost: receiptCost(summary),
    };

    if (options.outputDir) {
      mkdirSync(options.outputDir, { recursive: true });
      writeFileSync(join(options.outputDir, 'stage0-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
      writeFileSync(join(options.outputDir, 'stage0-summary.md'), renderStage0SummaryTable(scorecards));
    }

    return receipt;
  } finally {
    guard.uninstall();
    if (!runClosed) run.close();
  }
}

export { budgetOptionsFrom, paidWindowArgs, WindowRefusal };

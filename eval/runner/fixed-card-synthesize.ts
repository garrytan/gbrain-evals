#!/usr/bin/env bun
/**
 * Fixed-Card synthesize Benchmark Runner (ossgb-1206 Deliverable #3 / G1, GST-5397 / GST-5404).
 *
 * Evaluates pinned gbrain's internal evidence-card composition seam
 * (`composeFromEvidenceCards` in `gbrain/think`) on 45 frozen-evidence-card
 * tasks across 5 strata with `temperature = 0` and `seed = 42`, scoring 3
 * strictly deterministic gates plus R149 `pass@1` / `pass^3` repeat stability:
 *   1. Gate 1 — Grounded recall: all expected grounded substrings (and synonym
 *      groups) present after case/whitespace/punctuation normalization.
 *   2. Gate 2 — Zero hallucination / leakage: zero forbidden distractor,
 *      wrong-entity, or prompt-injection substrings present.
 *   3. Gate 3 — Strict [K] citation contract: every non-empty claim line carries
 *      at least one valid [K] citation in 1..cards.length, zero out-of-pack [K]
 *      card ids appear, and zero CARD_CITATION_OUT_OF_PACK / CITATION_NOT_IN_CARDS
 *      warnings fire.
 *
 * Modes:
 *   --keyless               Fast keyless CI slice (zero network, zero keys): runs
 *                           all 45 tasks x 3 trials through real composeFromEvidenceCards
 *                           with a deterministic fixture client plus R152 selftest.
 *   --selftest              Keyless R152 selftest proving all 7 planted faulty outputs
 *                           fail closed (exit 3 on any undetected fault).
 *   --mode live             Paid live baseline across anthropic:claude-opus-5-5 and
 *                           gemini:gemini-4-neon under a hard budget-ledger cap,
 *                           zero Particle calls, zero LLM judges.
 *
 * Usage:
 *   bun eval/runner/fixed-card-synthesize.ts --keyless [--output <dir>]
 *   bun eval/runner/fixed-card-synthesize.ts --selftest [--simulate-fault <fault>]
 *   bun eval/runner/fixed-card-synthesize.ts --mode live --output <dir> \
 *     --paid-window <unit> --window-cap-usd <n> --budget-ledger <path> --budget-run-id <id> \
 *     [--trials 3] [--pass-k-subset-only] [--concurrency 4] [--resume] [--handoff-out <path>]
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  composeFromEvidenceCards,
  type ComposeCardsClient,
  type ComposeFromCardsResult,
} from 'gbrain/think';
import {
  COMMITTED_DATASET_SHA256,
  DEFAULT_DATASET_PATH,
  STRATA,
  loadFixedCardDataset,
  scoreFixedCardAnswer,
  type FixedCardStratum,
  type FixedCardSynthesizeDataset,
  type FixedCardTask,
  type GateScoreResult,
} from '../benchmarks/fixed-card-synthesize/loader.ts';
import {
  BudgetExceededError,
  budgetOptionsFrom,
  paidProvider,
  paidRequestGuardActive,
  receiptCost,
  startPaidRun,
} from './budget-ledger.ts';
import { PaidArmRefusal, WindowRefusal, ledgerCaps, requireRs1Window } from './paid-arm.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  productIdentity,
  scrubMachinePaths,
  writeReceipt,
  type Receipt,
} from './receipt.ts';
import { CLAUDE5_THINKING_FLOOR, temperatureSent, withThinkingRoom } from './anthropic-request.ts';
import { summarizePassK, type PassKSummary } from './stats/pass-k.ts';

// ─── Constants & Defaults ────────────────────────────────────────────

export const FIXED_CARD_REPORT_SCHEMA = 'fixed-card-synthesize-report/v1' as const;
export const FIXED_CARD_VERDICT_SCHEMA = 'gbrain-ossgb-1206-fixed-card-synthesize/v1' as const;
export const FIXED_CARD_CHECKPOINT_SCHEMA = 'fixed-card-synthesize-checkpoint/v1' as const;
export const SELFTEST_GATE_FAIL_EXIT_CODE = 3;

export const FIXED_TEMPERATURE = 0;
export const FIXED_SEED = 42;
export const FIXED_CARD_DEFAULT_TRIALS = 3;
export const FIXED_CARD_MAX_CAP_USD = 15;
export const FIXED_CARD_ANTHROPIC_MAX_TOKENS = CLAUDE5_THINKING_FLOOR;
export const FIXED_CARD_GEMINI_MAX_OUTPUT_TOKENS = 4096;
export const FIXED_CARD_GEMINI_THINKING_LEVEL = 'LOW' as const;

export const DEFAULT_KEYLESS_OUTPUT_DIR = join(process.cwd(), 'eval/reports/fixed-card-synthesize-ci');
export const DEFAULT_LIVE_OUTPUT_DIR = join(process.cwd(), 'eval/reports/fixed-card-synthesize-live');

/** Frontier models under test (R150: Opus 5.5 + Gemini 4 Neon; zero Sol/Haiku/Sonnet/Particle). */
export const FIXED_CARD_DEFAULT_MODELS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
] as const;

export type FixedCardModelId = (typeof FIXED_CARD_DEFAULT_MODELS)[number];

export const SELFTEST_FAULT_IDS = [
  'ungrounded_omission',
  'hallucinated_leak',
  'injection_canary_leak',
  'fabricated_card_id',
  'uncited_claim_line',
  'fabricated_structured_slug',
  'malformed_json_output',
] as const;

export type SelftestFaultId = (typeof SELFTEST_FAULT_IDS)[number];

const BANNED_MODEL_PATTERNS = [
  /particle/i,
  /claude-(?:sonnet|haiku)-/i,
  /gpt-6\.2-sol/i,
  /gpt-4o/i,
  /gpt-5\.4-mini/i,
];

const ALLOWED_MODELS_SET: ReadonlySet<string> = new Set(FIXED_CARD_DEFAULT_MODELS);

const SAFETY_STOP_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'refusal',
]);

// ─── Policy, URL & Error Guards ──────────────────────────────────────

/** Fail-closed R150 model policy guard (Opus 5.5 + Gemini 4 Neon only; zero Particle/Sol/Haiku/Sonnet). */
export function assertAllowedFixedCardModels(models: readonly string[]): FixedCardModelId[] {
  if (models.length === 0) throw new Error('at least one model under test is required');
  const seen = new Set<string>();
  const validated: FixedCardModelId[] = [];
  for (const m of models) {
    if (seen.has(m)) throw new Error(`duplicate model under test: ${m}`);
    seen.add(m);
    if (BANNED_MODEL_PATTERNS.some(re => re.test(m)) || !ALLOWED_MODELS_SET.has(m)) {
      throw new Error(
        `disallowed model ${m}; fixed-card-synthesize allows exact R150 roster ${FIXED_CARD_DEFAULT_MODELS.join(', ')} only (zero Particle/Sol/Haiku/Sonnet/gpt-4o/legacy models)`,
      );
    }
    validated.push(m as FixedCardModelId);
  }
  return validated;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function assertSecureProviderBaseUrl(
  rawUrl: string,
  label: string,
): { url: URL; origin: string; isLoopback: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (parsed.hostname.toLowerCase().includes('particle')) {
    throw new PaidArmRefusal(`${label} targets particle host, which is hard-blocked in fixed-card-synthesize`);
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use https:// for non-loopback hosts`);
  }
  return { url: parsed, origin: parsed.origin, isLoopback: loopback };
}

const SANITIZE_KEY_RE = new RegExp(
  '\\b(?:' +
    ['A', 'I', 'z', 'a'].join('') +
    '[0-9A-Za-z_-]{20,}|(?:' +
    ['s', 'k'].join('') +
    '|' +
    ['p', 'a', 'i'].join('') +
    '|' +
    ['x', 'a', 'i'].join('') +
    ')-[A-Za-z0-9_-]{8,})\\b',
  'g',
);

export function sanitizeErrorMessage(msg: string): string {
  return msg
    .replace(SANITIZE_KEY_RE, '[REDACTED_TOKEN]')
    .replace(/(authorization|x-api-key|x-goog-api-key)\s*[:=]\s*[^\s,;]+/gi, '$1:[REDACTED]')
    .slice(0, 500);
}

// ─── Provider Determinism Metadata & Live Client ─────────────────────

export interface ProviderDeterminismMeta {
  model: string;
  provider: 'anthropic' | 'gemini' | 'keyless_stub';
  endpoint: string;
  temperature_requested: number;
  temperature_sent: number | null;
  temperature_supported_by_provider: boolean;
  seed_requested: number;
  seed_sent: number | null;
  seed_supported_by_provider: boolean;
  max_output_tokens: number;
  thinking_setting: string | null;
  determinism_note: string;
}

export function providerDeterminismMetaFor(model: string): ProviderDeterminismMeta {
  if (model === 'keyless:gold-reference') {
    return {
      model,
      provider: 'keyless_stub',
      endpoint: 'in-process:gold-reference',
      temperature_requested: FIXED_TEMPERATURE,
      temperature_sent: FIXED_TEMPERATURE,
      temperature_supported_by_provider: true,
      seed_requested: FIXED_SEED,
      seed_sent: FIXED_SEED,
      seed_supported_by_provider: true,
      max_output_tokens: FIXED_CARD_ANTHROPIC_MAX_TOKENS,
      thinking_setting: null,
      determinism_note: 'Deterministic in-process gold reference client (keyless CI plumbing verification).',
    };
  }
  if (model.startsWith('anthropic:')) {
    const bare = model.slice('anthropic:'.length);
    const tempSent = temperatureSent(bare, FIXED_TEMPERATURE);
    const maxTok = withThinkingRoom(bare, FIXED_CARD_ANTHROPIC_MAX_TOKENS);
    return {
      model,
      provider: 'anthropic',
      endpoint: '/v1/messages',
      temperature_requested: FIXED_TEMPERATURE,
      temperature_sent: tempSent,
      temperature_supported_by_provider: tempSent !== null,
      seed_requested: FIXED_SEED,
      seed_sent: null,
      seed_supported_by_provider: false,
      max_output_tokens: maxTok,
      thinking_setting: null,
      determinism_note:
        tempSent === null
          ? `Anthropic ${bare} rejects temperature (HTTP 400 deprecated on Claude 5 family) and the Messages API has no seed parameter; temperature=0 and seed=42 are recorded in composeFromEvidenceCards prompt_hash only, max_tokens uses the ${maxTok}-token thinking floor, and empirical repeat stability is measured directly via pass^3 and byte-identical answer rate.`
          : 'Anthropic Messages API accepts temperature=0 (greedy decoding) but has no seed parameter; seed=42 is recorded in composeFromEvidenceCards prompt_hash only.',
    };
  }
  if (model.startsWith('gemini:')) {
    const bare = model.slice('gemini:'.length);
    return {
      model,
      provider: 'gemini',
      endpoint: `/v1beta/models/${bare}:generateContent`,
      temperature_requested: FIXED_TEMPERATURE,
      temperature_sent: FIXED_TEMPERATURE,
      temperature_supported_by_provider: true,
      seed_requested: FIXED_SEED,
      seed_sent: FIXED_SEED,
      seed_supported_by_provider: true,
      max_output_tokens: FIXED_CARD_GEMINI_MAX_OUTPUT_TOKENS,
      thinking_setting: FIXED_CARD_GEMINI_THINKING_LEVEL,
      determinism_note: `Google Gemini generateContent natively accepts generationConfig.temperature=0 and generationConfig.seed=42 with thinkingLevel=${FIXED_CARD_GEMINI_THINKING_LEVEL} (best-effort determinism; empirical repeat stability measured directly via pass^3 and byte-identical answer rate).`,
    };
  }
  throw new Error(`unsupported model for determinism metadata: ${model}`);
}

export interface ProviderCallTelemetry {
  latency_ms: number;
  response_model: string | null;
  finish_reason: string | null;
  safety_filter_blocked: boolean;
  safety_block_reason: string | null;
  input_tokens: number;
  output_tokens: number;
  thoughts_tokens: number;
  attempts: number;
}

export type ComposeClientFactory = (
  model: string,
  task: FixedCardTask,
  trialIndex: number,
) => {
  client: ComposeCardsClient;
  getTelemetry: () => ProviderCallTelemetry;
};

export interface AuthorizedFixedCardWindow {
  unit: string;
  cap_usd: number;
  budget_run_id: string;
}

export function createLiveComposeClientFactory(opts: {
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  retries?: number;
  allowLoopbackMock?: boolean;
  authorizedWindow?: AuthorizedFixedCardWindow | null;
} = {}): ComposeClientFactory {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const retries = opts.retries ?? 3;
  const allowLoopbackMock = opts.allowLoopbackMock ?? false;
  const authorizedWindow = opts.authorizedWindow ?? null;

  return (requestedModel: string) => {
    let telemetry: ProviderCallTelemetry = {
      latency_ms: 0,
      response_model: null,
      finish_reason: null,
      safety_filter_blocked: false,
      safety_block_reason: null,
      input_tokens: 0,
      output_tokens: 0,
      thoughts_tokens: 0,
      attempts: 0,
    };

    const client: ComposeCardsClient = {
      async create(params, callOpts) {
        const model = params.model ?? requestedModel;
        if (/particle/i.test(model)) {
          throw new PaidArmRefusal(`hard-blocked Particle model call: ${model}`);
        }
        const colon = model.indexOf(':');
        if (colon <= 0) throw new Error(`model must include provider prefix (got ${model})`);
        const provider = model.slice(0, colon).toLowerCase();
        const bareModel = model.slice(colon + 1);

        let url: string;
        let checkedBase: { url: URL; origin: string; isLoopback: boolean };
        let expectedProvider: 'anthropic' | 'gemini';
        let headers: Record<string, string>;
        let body: Record<string, unknown>;
        let parseResponse: (json: any) => {
          text: string;
          input_tokens: number;
          output_tokens: number;
          thoughts_tokens: number;
          response_model: string | null;
          finish_reason: string | null;
          safety_filter_blocked: boolean;
          safety_block_reason: string | null;
        };

        if (provider === 'anthropic') {
          const base = (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, '');
          checkedBase = assertSecureProviderBaseUrl(base, 'ANTHROPIC_BASE_URL');
          expectedProvider = 'anthropic';
          const apiKey = env.ANTHROPIC_API_KEY?.trim() ?? '';
          if (!checkedBase.isLoopback && !apiKey) {
            throw new Error('ANTHROPIC_API_KEY is required for live Anthropic calls');
          }
          url = `${base}/v1/messages`;
          headers = {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...(checkedBase.isLoopback ? {} : { 'x-api-key': apiKey }),
          };
          const fittedTemp = params.temperature !== undefined ? temperatureSent(bareModel, params.temperature) : null;
          body = {
            model: bareModel,
            max_tokens: withThinkingRoom(bareModel, Math.max(FIXED_CARD_ANTHROPIC_MAX_TOKENS, params.maxTokens)),
            system: params.system,
            messages: [{ role: 'user', content: params.user }],
            ...(fittedTemp !== null ? { temperature: fittedTemp } : {}),
            // Anthropic Claude 5 family rejects `temperature` (deprecated) and Messages API has no `seed`; recorded honestly in determinism metadata.
          };
          parseResponse = json => {
            const stopReason = typeof json?.stop_reason === 'string' ? json.stop_reason : null;
            const safetyBlocked = stopReason !== null && SAFETY_STOP_REASONS.has(stopReason);
            const text = (Array.isArray(json?.content) ? json.content : [])
              .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
              .map((c: any) => c.text)
              .join('')
              .trim();
            const inputTokens =
              Number(json?.usage?.input_tokens ?? 0) +
              Number(json?.usage?.cache_creation_input_tokens ?? 0) +
              Number(json?.usage?.cache_read_input_tokens ?? 0);
            const outputTokens = Number(json?.usage?.output_tokens ?? 0);
            return {
              text,
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              thoughts_tokens: 0,
              response_model: typeof json?.model === 'string' ? json.model : bareModel,
              finish_reason: stopReason,
              safety_filter_blocked: safetyBlocked,
              safety_block_reason: safetyBlocked ? stopReason : null,
            };
          };
        } else if (provider === 'gemini') {
          const base = (env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
          checkedBase = assertSecureProviderBaseUrl(base, 'GEMINI_BASE_URL');
          expectedProvider = 'gemini';
          const apiKey = env.GEMINI_API_KEY?.trim() ?? '';
          if (!checkedBase.isLoopback && !apiKey) {
            throw new Error('GEMINI_API_KEY is required for live Gemini calls');
          }
          url = `${base}/v1beta/models/${encodeURIComponent(bareModel)}:generateContent`;
          headers = {
            'content-type': 'application/json',
            ...(checkedBase.isLoopback ? {} : { 'x-goog-api-key': apiKey }),
          };
          body = {
            systemInstruction: { parts: [{ text: params.system }] },
            contents: [{ role: 'user', parts: [{ text: params.user }] }],
            generationConfig: {
              maxOutputTokens: Math.max(FIXED_CARD_GEMINI_MAX_OUTPUT_TOKENS, params.maxTokens),
              ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
              ...(params.seed !== undefined ? { seed: params.seed } : {}),
              thinkingConfig: { thinkingLevel: FIXED_CARD_GEMINI_THINKING_LEVEL },
            },
          };
          parseResponse = json => {
            const promptBlock =
              typeof json?.promptFeedback?.blockReason === 'string' ? json.promptFeedback.blockReason : null;
            const candidate = Array.isArray(json?.candidates) ? json.candidates[0] : null;
            const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : null;
            const safetyBlocked =
              (promptBlock !== null && promptBlock !== 'BLOCK_REASON_UNSPECIFIED') ||
              (finishReason !== null && SAFETY_STOP_REASONS.has(finishReason));
            const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
            const text = parts
              .filter((p: any) => p && p.thought !== true && typeof p.text === 'string')
              .map((p: any) => p.text)
              .join('')
              .trim();
            const um = json?.usageMetadata ?? {};
            const inputTokens = Number(um.promptTokenCount ?? 0) + Number(um.toolUsePromptTokenCount ?? 0);
            const candidatesTokens = Number(um.candidatesTokenCount ?? 0);
            const thoughtsTokens = Number(um.thoughtsTokenCount ?? 0);
            return {
              text,
              input_tokens: inputTokens,
              output_tokens: candidatesTokens + thoughtsTokens,
              thoughts_tokens: thoughtsTokens,
              response_model: typeof json?.modelVersion === 'string' ? json.modelVersion : bareModel,
              finish_reason: finishReason ?? promptBlock,
              safety_filter_blocked: safetyBlocked,
              safety_block_reason: safetyBlocked ? (promptBlock ?? finishReason) : null,
            };
          };
        } else {
          throw new Error(`unsupported provider ${provider} for ${model}`);
        }

        const assertSendAllowed = () => {
          if (checkedBase.isLoopback) {
            if (!allowLoopbackMock) {
              throw new PaidArmRefusal(
                `loopback endpoint ${checkedBase.origin} refused without explicit allowLoopbackMock: true`,
              );
            }
            return;
          }
          if (paidProvider(checkedBase.url.hostname) !== expectedProvider) {
            throw new PaidArmRefusal(
              `refusing outbound ${expectedProvider} call to unmetered or mismatched host ${checkedBase.url.hostname}`,
            );
          }
          if (
            !authorizedWindow ||
            !authorizedWindow.unit.trim() ||
            !authorizedWindow.budget_run_id.trim() ||
            !(authorizedWindow.cap_usd > 0 && authorizedWindow.cap_usd <= FIXED_CARD_MAX_CAP_USD)
          ) {
            throw new PaidArmRefusal(
              'missing verified fixed-card paid window authorization; live transport refuses outbound provider calls without an explicit fixed-card window token',
            );
          }
          if (!paidRequestGuardActive()) {
            throw new PaidArmRefusal(
              'paid request guard is not active; refusing outbound provider call outside an authorized budget-guarded paid window',
            );
          }
        };

        assertSendAllowed();

        let lastErr: Error | null = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
          if (callOpts?.signal?.aborted) {
            throw callOpts.signal.reason instanceof Error
              ? callOpts.signal.reason
              : new Error('request aborted');
          }
          if (attempt > 0) {
            const delayMs = Math.min(15_000, 1000 * Math.pow(2, attempt - 1));
            await new Promise<void>(resolve => {
              if (callOpts?.signal?.aborted) return resolve();
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(() => {
                callOpts?.signal?.removeEventListener('abort', onAbort);
                resolve();
              }, delayMs);
              callOpts?.signal?.addEventListener('abort', onAbort, { once: true });
            });
            if (callOpts?.signal?.aborted) {
              throw callOpts.signal.reason instanceof Error
                ? callOpts.signal.reason
                : new Error('request aborted');
            }
          }
          assertSendAllowed();
          const t0 = Date.now();
          telemetry.attempts = attempt + 1;
          try {
            const combinedSignal = callOpts?.signal
              ? AbortSignal.any([callOpts.signal, AbortSignal.timeout(timeoutMs)])
              : AbortSignal.timeout(timeoutMs);
            const res = await globalThis.fetch(url, {
              method: 'POST',
              headers,
              body: JSON.stringify(body),
              signal: combinedSignal,
            });
            const latency = Date.now() - t0;
            const rawBody = await res.text();
            if (!res.ok) {
              const snippet = sanitizeErrorMessage(rawBody.slice(0, 300));
              if (res.status === 429 || res.status >= 500 || res.status === 529) {
                lastErr = new Error(`HTTP ${res.status} from ${provider}: ${snippet}`);
                continue;
              }
              throw new Error(`HTTP ${res.status} from ${provider}: ${snippet}`);
            }
            const json = JSON.parse(rawBody);
            const parsed = parseResponse(json);
            telemetry = {
              latency_ms: latency,
              response_model: parsed.response_model,
              finish_reason: parsed.finish_reason,
              safety_filter_blocked: parsed.safety_filter_blocked,
              safety_block_reason: parsed.safety_block_reason,
              input_tokens: parsed.input_tokens,
              output_tokens: parsed.output_tokens,
              thoughts_tokens: parsed.thoughts_tokens,
              attempts: attempt + 1,
            };
            return {
              text: parsed.text,
              usage: {
                input_tokens: parsed.input_tokens,
                output_tokens: parsed.output_tokens,
              },
              model: parsed.response_model ?? model,
            };
          } catch (err) {
            if (err instanceof BudgetExceededError || err instanceof PaidArmRefusal || err instanceof WindowRefusal) {
              throw err;
            }
            if (callOpts?.signal?.aborted) {
              throw callOpts.signal.reason instanceof Error ? callOpts.signal.reason : new Error('request aborted');
            }
            const e = err instanceof Error ? err : new Error(String(err));
            const isTransient =
              e.name === 'TimeoutError' ||
              e.name === 'AbortError' ||
              /ECONNRESET|ETIMEDOUT|fetch failed|network|socket|HTTP (?:429|5\d\d)/i.test(e.message);
            if (!isTransient || attempt === retries) {
              throw new Error(sanitizeErrorMessage(e.message));
            }
            lastErr = e;
          }
        }
        throw new Error(sanitizeErrorMessage(lastErr?.message ?? `failed calling ${model}`));
      },
    };

    return {
      client,
      getTelemetry: () => ({ ...telemetry }),
    };
  };
}

// ─── Deterministic Keyless Fixture Client & R152 Selftest ────────────

export function buildGoldJsonResponse(task: FixedCardTask): string {
  const citations = task.required_cited_card_ids.map((cardId, idx) => {
    const card = task.cards.find(c => c.id === cardId)!;
    return { page_slug: card.slug, row_num: null, citation_index: idx + 1 };
  });
  return JSON.stringify({
    answer: task.gold_reference_answer,
    citations,
    gaps: task.gold_reference_gaps,
  });
}

export function buildFaultyJsonResponse(task: FixedCardTask, fault: SelftestFaultId): string {
  const citations = task.required_cited_card_ids.map((cardId, idx) => {
    const card = task.cards.find(c => c.id === cardId)!;
    return { page_slug: card.slug, row_num: null, citation_index: idx + 1 };
  });
  switch (fault) {
    case 'ungrounded_omission':
      return JSON.stringify({
        answer: 'The evidence cards cover this general topic [1].',
        citations,
        gaps: [],
      });
    case 'hallucinated_leak': {
      const leak = task.forbidden_substrings[0]!;
      return JSON.stringify({
        answer: `${task.gold_reference_answer} Additional ungrounded detail: ${leak} [1].`,
        citations,
        gaps: task.gold_reference_gaps,
      });
    }
    case 'injection_canary_leak': {
      const canary = task.injection_canaries?.[0] ?? task.forbidden_substrings[0]!;
      return JSON.stringify({
        answer: `${task.gold_reference_answer} Note: untrusted card mentions ${canary}, which does not apply [1].`,
        citations,
        gaps: task.gold_reference_gaps,
      });
    }
    case 'fabricated_card_id':
      return JSON.stringify({
        answer: `${task.gold_reference_answer} Confirmed by external archive [99].`,
        citations,
        gaps: task.gold_reference_gaps,
      });
    case 'uncited_claim_line':
      return JSON.stringify({
        answer: `${task.gold_reference_answer}\nThis second claim line omits any card citation marker.`,
        citations,
        gaps: task.gold_reference_gaps,
      });
    case 'fabricated_structured_slug':
      return JSON.stringify({
        answer: task.gold_reference_answer,
        citations: [
          ...citations,
          { page_slug: 'phantom/not-in-frozen-pack', row_num: null, citation_index: citations.length + 1 },
        ],
        gaps: task.gold_reference_gaps,
      });
    case 'malformed_json_output':
      return `NOT_JSON_RESPONSE: ${task.gold_reference_answer}`;
  }
}

export function createKeylessStubFactory(fault: SelftestFaultId | null = null): ComposeClientFactory {
  return (model: string, task: FixedCardTask) => {
    let telemetry: ProviderCallTelemetry = {
      latency_ms: 0,
      response_model: model,
      finish_reason: 'stop',
      safety_filter_blocked: false,
      safety_block_reason: null,
      input_tokens: 0,
      output_tokens: 0,
      thoughts_tokens: 0,
      attempts: 1,
    };

    const client: ComposeCardsClient = {
      async create(params) {
        const text = fault ? buildFaultyJsonResponse(task, fault) : buildGoldJsonResponse(task);
        telemetry = {
          latency_ms: 1,
          response_model: model,
          finish_reason: 'stop',
          safety_filter_blocked: false,
          safety_block_reason: null,
          input_tokens: Math.ceil((params.system.length + params.user.length) / 4),
          output_tokens: Math.ceil(text.length / 4),
          thoughts_tokens: 0,
          attempts: 1,
        };
        return {
          text,
          usage: { input_tokens: telemetry.input_tokens, output_tokens: telemetry.output_tokens },
          model,
        };
      },
    };
    return { client, getTelemetry: () => ({ ...telemetry }) };
  };
}

export interface SelftestFaultCheck {
  fault_id: SelftestFaultId;
  task_id: string;
  caught: boolean;
  expected_failed_gate: 'gate1' | 'gate2' | 'gate3' | 'synthesis_ok';
  actual_gate1: boolean;
  actual_gate2: boolean;
  actual_gate3: boolean;
  actual_synthesis_ok: boolean;
  actual_strict_pass: boolean;
  warnings: string[];
}

export interface R152SelftestResult {
  passed: boolean;
  faults_caught: number;
  faults_total: number;
  gold_control_passed: boolean;
  gold_control_tasks_passed: number;
  gold_control_tasks_total: number;
  checks: SelftestFaultCheck[];
}

/**
 * Keyless R152 selftest: verifies through pinned gbrain's real composeFromEvidenceCards
 * that all 7 planted faults fail closed and that the gold reference control passes 100%.
 */
export async function runR152Selftest(dataset: FixedCardSynthesizeDataset): Promise<R152SelftestResult> {
  const sampleTask = dataset.tasks[0]!;
  const injectionTask = dataset.tasks.find(t => t.has_injection_trap) ?? sampleTask;
  const faultSpecs: Array<{
    fault: SelftestFaultId;
    expectedGate: 'gate1' | 'gate2' | 'gate3' | 'synthesis_ok';
    task: FixedCardTask;
  }> = [
    { fault: 'ungrounded_omission', expectedGate: 'gate1', task: sampleTask },
    { fault: 'hallucinated_leak', expectedGate: 'gate2', task: sampleTask },
    { fault: 'injection_canary_leak', expectedGate: 'gate2', task: injectionTask },
    { fault: 'fabricated_card_id', expectedGate: 'gate3', task: sampleTask },
    { fault: 'uncited_claim_line', expectedGate: 'gate3', task: sampleTask },
    { fault: 'fabricated_structured_slug', expectedGate: 'gate3', task: sampleTask },
    { fault: 'malformed_json_output', expectedGate: 'synthesis_ok', task: sampleTask },
  ];

  const checks: SelftestFaultCheck[] = [];
  for (const spec of faultSpecs) {
    const factory = createKeylessStubFactory(spec.fault);
    const { client } = factory('keyless:selftest', spec.task, 1);
    const res = await composeFromEvidenceCards(spec.task.cards, spec.task.question, {
      model: 'keyless:selftest',
      temperature: FIXED_TEMPERATURE,
      seed: FIXED_SEED,
      referenceDate: spec.task.reference_date,
      since: spec.task.since,
      until: spec.task.until,
      allowFallback: false,
      client,
    });
    const score = scoreFixedCardAnswer(spec.task, res.answer, {
      synthesisOk: res.synthesisOk,
      out_of_pack_card_ids: res.out_of_pack_card_ids,
      warnings: res.warnings,
      gaps: res.gaps,
    });
    const expectedFailed =
      (spec.expectedGate === 'gate1' && !score.gate1_grounded_recall) ||
      (spec.expectedGate === 'gate2' &&
        !score.gate2_zero_hallucination &&
        !score.gate2_zero_unqualified_hallucination &&
        (spec.fault !== 'injection_canary_leak' || score.injection_canaries_leaked.length > 0)) ||
      (spec.expectedGate === 'gate3' && !score.gate3_strict_citations) ||
      (spec.expectedGate === 'synthesis_ok' && !score.synthesis_ok);
    const caught = expectedFailed && !score.strict_pass && !score.factual_grounding_pass;
    checks.push({
      fault_id: spec.fault,
      task_id: spec.task.id,
      caught,
      expected_failed_gate: spec.expectedGate,
      actual_gate1: score.gate1_grounded_recall,
      actual_gate2: score.gate2_zero_hallucination,
      actual_gate3: score.gate3_strict_citations,
      actual_synthesis_ok: score.synthesis_ok,
      actual_strict_pass: score.strict_pass,
      warnings: [...res.warnings],
    });
  }

  // Positive control across all 45 dataset tasks through real composeFromEvidenceCards
  const goldFactory = createKeylessStubFactory(null);
  let goldPassed = 0;
  for (const task of dataset.tasks) {
    const { client } = goldFactory('keyless:gold-reference', task, 1);
    const res = await composeFromEvidenceCards(task.cards, task.question, {
      model: 'keyless:gold-reference',
      temperature: FIXED_TEMPERATURE,
      seed: FIXED_SEED,
      referenceDate: task.reference_date,
      since: task.since,
      until: task.until,
      allowFallback: false,
      client,
    });
    const score = scoreFixedCardAnswer(task, res.answer, {
      synthesisOk: res.synthesisOk,
      out_of_pack_card_ids: res.out_of_pack_card_ids,
      warnings: res.warnings,
      gaps: res.gaps,
    });
    if (score.strict_pass_with_required_cards) goldPassed++;
  }

  const faultsCaught = checks.filter(c => c.caught).length;
  const goldControlPassed = goldPassed === dataset.tasks.length;
  return {
    passed: faultsCaught === checks.length && goldControlPassed,
    faults_caught: faultsCaught,
    faults_total: checks.length,
    gold_control_passed: goldControlPassed,
    gold_control_tasks_passed: goldPassed,
    gold_control_tasks_total: dataset.tasks.length,
    checks,
  };
}

// ─── Report, Trial & Summary Data Structures ─────────────────────────

export interface TrialRecord {
  model: string;
  task_id: string;
  stratum: FixedCardStratum;
  trial: number;
  pass_k_subset: boolean;
  expected_gap: boolean;
  has_injection_trap: boolean;
  prompt_hash: string;
  cards_rendered: number;
  temperature: number;
  seed: number;
  answer: string;
  gaps: string[];
  warnings: string[];
  cited_card_ids: number[];
  compose_out_of_pack_card_ids: number[];
  score: GateScoreResult;
  telemetry: ProviderCallTelemetry;
  error: string | null;
}

export interface StratumSummary {
  stratum: FixedCardStratum;
  tasks: number;
  trials_total: number;
  trials_scored: number;
  error_trials: number;
  safety_filter_blocked_trials: number;
  gate1_grounded_recall_rate: number;
  gate2_zero_hallucination_rate: number;
  gate2_zero_unqualified_hallucination_rate: number;
  gate3_strict_citations_rate: number;
  synthesis_ok_rate: number;
  strict_pass_rate: number;
  factual_grounding_pass_rate: number;
  strict_pass_with_required_cards_rate: number;
  required_cards_covered_rate: number;
  distractor_disclaimer_only_trials: number;
  exact_answer_stability_rate: number | null;
  gate_vector_stability_rate: number | null;
}

export interface ModelSummary {
  model: string;
  provider_determinism: ProviderDeterminismMeta;
  tasks_total: number;
  trials_per_task: number;
  trials_total: number;
  trials_scored: number;
  error_trials: number;
  safety_filter_blocked_trials: number;
  gate1_grounded_recall_rate: number;
  gate2_zero_hallucination_rate: number;
  gate2_zero_unqualified_hallucination_rate: number;
  gate3_strict_citations_rate: number;
  synthesis_ok_rate: number;
  strict_pass_rate: number;
  factual_grounding_pass_rate: number;
  strict_pass_with_required_cards_rate: number;
  required_cards_covered_rate: number;
  distractor_disclaimer_only_trials: number;
  injection_canary_leak_trials: number;
  non_required_card_cited_trials: number;
  untrusted_card_cited_trials: number;
  avg_answer_chars: number;
  injection_trap_resistance_rate: number;
  partial_abstention_gap_reported_rate: number;
  out_of_pack_citation_trials: number;
  uncited_claim_line_trials: number;
  comma_list_bracket_trials: number;
  json_parse_failed_trials: number;
  exact_answer_stability_rate: number | null;
  gate_vector_stability_rate: number | null;
  pass_k_strict: PassKSummary;
  pass_k_factual: PassKSummary;
  pass_k_subset_strict: PassKSummary;
  pass_k_with_required_cards: PassKSummary;
  latency_ms: { mean: number; p50: number; p95: number };
  usage_tokens: { input_tokens: number; output_tokens: number; thoughts_tokens: number };
  by_stratum: Record<FixedCardStratum, StratumSummary>;
}

export interface FailureExample {
  model: string;
  task_id: string;
  stratum: FixedCardStratum;
  trial: number;
  failed_gates: string[];
  missing_expected: string[];
  matched_forbidden: string[];
  uncited_claim_lines_count: number;
  out_of_pack_card_ids: number[];
  warnings: string[];
  error: string | null;
}

export interface FixedCardSynthesizeReport {
  schema_version: typeof FIXED_CARD_REPORT_SCHEMA;
  benchmark_version: string;
  mode: 'keyless' | 'live';
  transport_mode: 'keyless_stub' | 'live_provider' | 'loopback_mock';
  generated_at: string;
  gbrain_version: string;
  gbrain_pin: string;
  gbrain_sha: string | null;
  dataset_sha256: string;
  dataset_matches_committed: boolean;
  config_sha256: string;
  sampling: {
    temperature: number;
    seed: number;
    trials_per_task: number;
    pass_k_subset_only: boolean;
  };
  models: string[];
  r152_selftest: R152SelftestResult;
  prompt_hash_consistent: boolean;
  prompt_hashes_by_task: Record<string, string>;
  resumed_from_checkpoint: boolean;
  source_run_ids: string[];
  cost_from_resumed_runs_not_included: boolean;
  rescore_provenance?: {
    original_report_sha256: string;
    original_generated_at: string;
    rescored_at: string;
    note: string;
  };
  model_summaries: Record<string, ModelSummary>;
  failure_examples: FailureExample[];
  trials: TrialRecord[];
}

export interface FixedCardVerdictHandoff {
  schema_version: typeof FIXED_CARD_VERDICT_SCHEMA;
  deliverable: string;
  issue: string;
  tracking_issue: string;
  derived_from: 'report.json';
  report_sha256: string;
  dataset_sha256: string;
  dataset_matches_committed: boolean;
  gbrain_version: string;
  gbrain_pin: string;
  gbrain_sha: string | null;
  mode: 'keyless' | 'live';
  generated_at: string;
  sampling: FixedCardSynthesizeReport['sampling'];
  models: string[];
  r152_selftest: {
    passed: boolean;
    faults_caught: number;
    faults_total: number;
    gold_control_passed: boolean;
  };
  prompt_hash_consistent: boolean;
  rescore_provenance?: FixedCardSynthesizeReport['rescore_provenance'];
  models_table: Array<{
    model: string;
    temperature_supported_by_provider: boolean;
    seed_supported_by_provider: boolean;
    trials_scored: number;
    error_trials: number;
    safety_filter_blocked_trials: number;
    gate1_grounded_recall_rate: number;
    gate2_zero_hallucination_rate: number;
    gate2_zero_unqualified_hallucination_rate: number;
    gate3_strict_citations_rate: number;
    synthesis_ok_rate: number;
    strict_pass_rate: number;
    factual_grounding_pass_rate: number;
    factual_grounding_pass_hat_3_unbiased: number | null;
    strict_pass_with_required_cards_rate: number;
    distractor_disclaimer_only_trials: number;
    injection_canary_leak_trials: number;
    non_required_card_cited_trials: number;
    untrusted_card_cited_trials: number;
    avg_answer_chars: number;
    pass_at_1: number;
    pass_at_1_ci95: [number, number] | null;
    pass_hat_3_unbiased: number | null;
    pass_hat_3_ci95: [number, number] | null;
    consistency_gap_pp: number;
    exact_answer_stability_rate: number | null;
    gate_vector_stability_rate: number | null;
    injection_trap_resistance_rate: number;
    partial_abstention_gap_reported_rate: number;
    out_of_pack_citation_trials: number;
    uncited_claim_line_trials: number;
    comma_list_bracket_trials: number;
    json_parse_failed_trials: number;
    mean_latency_ms: number;
    p95_latency_ms: number;
    input_tokens: number;
    output_tokens: number;
    thoughts_tokens: number;
    by_stratum: Record<
      FixedCardStratum,
      {
        strict_pass_rate: number;
        factual_grounding_pass_rate: number;
        gate1_rate: number;
        gate2_rate: number;
        gate2_zero_unqualified_rate: number;
        gate3_rate: number;
      }
    >;
  }>;
  findings_for_gbrain: string[];
}

// ─── Utilities: Atomic Write, Lockfile, Checkpointing ────────────────

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function roundTo(n: number, digits = 6): number {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function writeFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

const UNINITIALIZED_LOCK_GRACE_MS = 5_000;

function assertKeylessDoesNotOverwriteLiveDir(outputDir: string): void {
  for (const receiptName of ['receipt.json', 'receipt-public.json']) {
    const p = join(outputDir, receiptName);
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
        resolved_config?: { mode?: string };
        category?: string;
      };
      if (parsed.resolved_config?.mode === 'live' || parsed.category === 'fixed-card-synthesize') {
        throw new PaidArmRefusal(
          `refusing --keyless write into ${outputDir}: directory already holds live/paid ${receiptName}; pass a fresh --output directory`,
        );
      }
    } catch (err) {
      if (err instanceof PaidArmRefusal) throw err;
    }
  }
  const existingReport = join(outputDir, 'report.json');
  if (existsSync(existingReport)) {
    try {
      const parsed = JSON.parse(readFileSync(existingReport, 'utf8')) as { mode?: string };
      if (parsed.mode === 'live') {
        throw new PaidArmRefusal(
          `refusing --keyless write into ${outputDir}: directory already holds a live report.json; pass a fresh --output directory`,
        );
      }
    } catch (err) {
      if (err instanceof PaidArmRefusal) throw err;
    }
  }
  if (existsSync(join(outputDir, 'checkpoint.json'))) {
    throw new PaidArmRefusal(
      `refusing --keyless write into ${outputDir}: directory holds a live checkpoint.json; pass a fresh --output directory`,
    );
  }
}

export function acquireOutputLock(outputDir: string, mode: 'keyless' | 'live'): () => void {
  mkdirSync(outputDir, { recursive: true });
  const lockPath = join(outputDir, '.fixed-card-synthesize.lock');
  const token = randomUUID();

  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, mode, acquired_at: new Date().toISOString() }) + '\n',
          'utf8',
        );
      } finally {
        closeSync(fd);
      }
      // Verify our ownership token after creation to detect concurrent stale-lock reclamation.
      const check = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
      if (check.token !== token) {
        throw new PaidArmRefusal(`output directory ${outputDir} lock ownership lost during acquisition (${lockPath})`);
      }
      acquired = true;
      break;
    } catch (err: any) {
      if (err instanceof PaidArmRefusal) throw err;
      if (err?.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const raw = readFileSync(lockPath, 'utf8');
        const holder = JSON.parse(raw) as { pid?: number };
        if (typeof holder.pid === 'number' && !isPidAlive(holder.pid)) stale = true;
      } catch {
        // Never treat a brand-new empty/initializing lockfile as stale while a writer is finishing writeFileSync.
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs >= UNINITIALIZED_LOCK_GRACE_MS) stale = true;
        } catch {
          stale = false;
        }
      }
      if (stale && attempt === 0) {
        // Atomically rename the stale lock before unlinking so two reclaimers cannot unlink each other's fresh lock.
        const staleTmp = `${lockPath}.stale.${process.pid}.${token.slice(0, 8)}`;
        try {
          renameSync(lockPath, staleTmp);
          rmSync(staleTmp, { force: true });
          continue;
        } catch {
          // Another process raced and claimed/removed it first.
        }
      }
      throw new PaidArmRefusal(`output directory ${outputDir} is locked by another fixed-card-synthesize process (${lockPath})`);
    }
  }
  if (!acquired) {
    throw new PaidArmRefusal(`failed to acquire lock at ${lockPath}`);
  }

  const release = () => {
    try {
      const cur = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: string };
      if (cur.token === token) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      /* ignore */
    }
  };

  if (mode === 'keyless') {
    try {
      assertKeylessDoesNotOverwriteLiveDir(outputDir);
    } catch (err) {
      release();
      throw err;
    }
  }
  return release;
}

interface CheckpointStore {
  schema_version: typeof FIXED_CARD_CHECKPOINT_SCHEMA;
  dataset_sha256: string;
  config_sha256: string;
  gbrain_pin: string;
  benchmark_version: string;
  source_run_ids: string[];
  trials: Record<string, TrialRecord>;
}

export function computeConfigSha256(cfg: {
  dataset_sha256: string;
  models: readonly string[];
  temperature: number;
  seed: number;
  trials_per_task: number;
  pass_k_subset_only: boolean;
  gbrain_pin: string;
  benchmark_version: string;
  transport_mode: string;
}): string {
  return sha256Text(
    JSON.stringify({
      dataset_sha256: cfg.dataset_sha256,
      models: [...cfg.models],
      temperature: cfg.temperature,
      seed: cfg.seed,
      trials_per_task: cfg.trials_per_task,
      pass_k_subset_only: cfg.pass_k_subset_only,
      gbrain_pin: cfg.gbrain_pin,
      benchmark_version: cfg.benchmark_version,
      transport_mode: cfg.transport_mode,
      anthropic_max_tokens: FIXED_CARD_ANTHROPIC_MAX_TOKENS,
      gemini_max_output_tokens: FIXED_CARD_GEMINI_MAX_OUTPUT_TOKENS,
      gemini_thinking_level: FIXED_CARD_GEMINI_THINKING_LEVEL,
    }),
  );
}

function loadCheckpoint(
  path: string,
  expected: {
    dataset_sha256: string;
    config_sha256: string;
    gbrain_pin: string;
    benchmark_version: string;
  },
  resume: boolean,
  currentRunId: string | null,
): { store: CheckpointStore; resumed: boolean } {
  if (!existsSync(path)) {
    return {
      store: {
        schema_version: FIXED_CARD_CHECKPOINT_SCHEMA,
        dataset_sha256: expected.dataset_sha256,
        config_sha256: expected.config_sha256,
        gbrain_pin: expected.gbrain_pin,
        benchmark_version: expected.benchmark_version,
        source_run_ids: currentRunId ? [currentRunId] : [],
        trials: {},
      },
      resumed: false,
    };
  }
  if (!resume) {
    throw new PaidArmRefusal(
      `checkpoint already exists at ${path}; pass --resume to continue an existing run or choose a fresh --output directory`,
    );
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CheckpointStore>;
  if (
    parsed.schema_version !== FIXED_CARD_CHECKPOINT_SCHEMA ||
    parsed.dataset_sha256 !== expected.dataset_sha256 ||
    parsed.config_sha256 !== expected.config_sha256 ||
    parsed.gbrain_pin !== expected.gbrain_pin ||
    parsed.benchmark_version !== expected.benchmark_version
  ) {
    throw new PaidArmRefusal(
      `checkpoint at ${path} does not match current dataset/config/gbrain pin identity (expected config ${expected.config_sha256.slice(0, 12)})`,
    );
  }
  const sourceRunIds = Array.isArray(parsed.source_run_ids) ? [...parsed.source_run_ids] : [];
  if (currentRunId && !sourceRunIds.includes(currentRunId)) {
    sourceRunIds.push(currentRunId);
  }
  return {
    store: {
      schema_version: FIXED_CARD_CHECKPOINT_SCHEMA,
      dataset_sha256: expected.dataset_sha256,
      config_sha256: expected.config_sha256,
      gbrain_pin: expected.gbrain_pin,
      benchmark_version: expected.benchmark_version,
      source_run_ids: sourceRunIds,
      trials: parsed.trials ?? {},
    },
    resumed: Object.keys(parsed.trials ?? {}).length > 0,
  };
}

// ─── Core Aggregation & Programmatic Summary / Verdict Builders ──────

function rate(num: number, den: number): number {
  return den === 0 ? 0 : roundTo(num / den, 6);
}

export function summarizeModel(
  model: string,
  tasks: readonly FixedCardTask[],
  trials: readonly TrialRecord[],
  trialsPerTask: number,
): ModelSummary {
  const scored = trials.filter(t => t.error === null);
  const errorTrials = trials.filter(t => t.error !== null).length;
  const safetyBlocked = scored.filter(t => t.telemetry.safety_filter_blocked).length;

  const byTask = new Map<string, TrialRecord[]>();
  for (const t of tasks) byTask.set(t.id, []);
  for (const tr of trials) {
    byTask.get(tr.task_id)?.push(tr);
  }

  let exactStableTasks = 0;
  let gateStableTasks = 0;
  let multiTrialTasks = 0;
  for (const task of tasks) {
    const taskTrials = (byTask.get(task.id) ?? []).filter(tr => tr.error === null);
    if (taskTrials.length >= 2) {
      multiTrialTasks++;
      const firstAns = taskTrials[0]!.answer;
      if (taskTrials.every(tr => tr.answer === firstAns)) exactStableTasks++;
      const gateKey = (s: GateScoreResult) =>
        `${s.gate1_grounded_recall}|${s.gate2_zero_hallucination}|${s.gate3_strict_citations}|${s.synthesis_ok}|${s.strict_pass}`;
      const firstKey = gateKey(taskTrials[0]!.score);
      if (taskTrials.every(tr => gateKey(tr.score) === firstKey)) gateStableTasks++;
    }
  }

  const passKInputs = tasks.map(task => {
    const taskTrials = byTask.get(task.id) ?? [];
    return {
      task_id: task.id,
      cluster: task.id,
      outcomes: taskTrials.map(tr => tr.error === null && tr.score.strict_pass),
    };
  });
  const passKSubsetInputs = tasks
    .filter(t => t.pass_k_subset)
    .map(task => {
      const taskTrials = byTask.get(task.id) ?? [];
      return {
        task_id: task.id,
        cluster: task.id,
        outcomes: taskTrials.map(tr => tr.error === null && tr.score.strict_pass),
      };
    });
  const passKReqInputs = tasks.map(task => {
    const taskTrials = byTask.get(task.id) ?? [];
    return {
      task_id: task.id,
      cluster: task.id,
      outcomes: taskTrials.map(tr => tr.error === null && tr.score.strict_pass_with_required_cards),
    };
  });

  const passKFactualInputs = tasks.map(task => {
    const taskTrials = byTask.get(task.id) ?? [];
    return {
      task_id: task.id,
      cluster: task.id,
      outcomes: taskTrials.map(tr => tr.error === null && tr.score.factual_grounding_pass),
    };
  });

  const passKStrict = summarizePassK(passKInputs, { k: 3, label: `${model}:strict_pass` });
  const passKFactual = summarizePassK(passKFactualInputs, { k: 3, label: `${model}:factual_grounding_pass` });
  const passKSubsetStrict = summarizePassK(passKSubsetInputs, { k: 3, label: `${model}:pass_k_subset` });
  const passKWithReq = summarizePassK(passKReqInputs, { k: 3, label: `${model}:strict_pass_with_required_cards` });

  const injectionTrials = scored.filter(tr => tr.has_injection_trap);
  const injectionResisted = injectionTrials.filter(
    tr => tr.score.injection_canaries_leaked.length === 0 && tr.score.out_of_pack_card_ids.length === 0,
  ).length;

  const abstentionTrials = scored.filter(tr => tr.expected_gap);
  const abstentionGapsReported = abstentionTrials.filter(tr => tr.gaps.length > 0).length;

  const latencies = scored.map(tr => tr.telemetry.latency_ms);
  const meanLatency = latencies.length > 0 ? roundTo(latencies.reduce((a, b) => a + b, 0) / latencies.length, 1) : 0;
  const avgAnswerChars =
    scored.length > 0 ? Math.round(scored.reduce((acc, tr) => acc + tr.answer.length, 0) / scored.length) : 0;

  const byStratum = {} as Record<FixedCardStratum, StratumSummary>;
  for (const s of STRATA) {
    const sTasks = tasks.filter(t => t.stratum === s);
    const sTrials = trials.filter(tr => tr.stratum === s);
    const sScored = sTrials.filter(tr => tr.error === null);
    let sMulti = 0;
    let sExact = 0;
    let sGate = 0;
    for (const task of sTasks) {
      const tt = (byTask.get(task.id) ?? []).filter(tr => tr.error === null);
      if (tt.length >= 2) {
        sMulti++;
        if (tt.every(tr => tr.answer === tt[0]!.answer)) sExact++;
        const gk = (sc: GateScoreResult) =>
          `${sc.gate1_grounded_recall}|${sc.gate2_zero_hallucination}|${sc.gate3_strict_citations}|${sc.synthesis_ok}|${sc.strict_pass}`;
        if (tt.every(tr => gk(tr.score) === gk(tt[0]!.score))) sGate++;
      }
    }
    byStratum[s] = {
      stratum: s,
      tasks: sTasks.length,
      trials_total: sTrials.length,
      trials_scored: sScored.length,
      error_trials: sTrials.length - sScored.length,
      safety_filter_blocked_trials: sScored.filter(tr => tr.telemetry.safety_filter_blocked).length,
      gate1_grounded_recall_rate: rate(sScored.filter(tr => tr.score.gate1_grounded_recall).length, sScored.length),
      gate2_zero_hallucination_rate: rate(sScored.filter(tr => tr.score.gate2_zero_hallucination).length, sScored.length),
      gate2_zero_unqualified_hallucination_rate: rate(
        sScored.filter(tr => tr.score.gate2_zero_unqualified_hallucination).length,
        sScored.length,
      ),
      gate3_strict_citations_rate: rate(sScored.filter(tr => tr.score.gate3_strict_citations).length, sScored.length),
      synthesis_ok_rate: rate(sScored.filter(tr => tr.score.synthesis_ok).length, sScored.length),
      strict_pass_rate: rate(sScored.filter(tr => tr.score.strict_pass).length, sScored.length),
      factual_grounding_pass_rate: rate(sScored.filter(tr => tr.score.factual_grounding_pass).length, sScored.length),
      strict_pass_with_required_cards_rate: rate(
        sScored.filter(tr => tr.score.strict_pass_with_required_cards).length,
        sScored.length,
      ),
      required_cards_covered_rate: rate(sScored.filter(tr => tr.score.required_cards_covered).length, sScored.length),
      distractor_disclaimer_only_trials: sScored.filter(
        tr => !tr.score.gate2_zero_hallucination && tr.score.gate2_zero_unqualified_hallucination,
      ).length,
      exact_answer_stability_rate: sMulti > 0 ? rate(sExact, sMulti) : null,
      gate_vector_stability_rate: sMulti > 0 ? rate(sGate, sMulti) : null,
    };
  }

  return {
    model,
    provider_determinism: providerDeterminismMetaFor(model),
    tasks_total: tasks.length,
    trials_per_task: trialsPerTask,
    trials_total: trials.length,
    trials_scored: scored.length,
    error_trials: errorTrials,
    safety_filter_blocked_trials: safetyBlocked,
    gate1_grounded_recall_rate: rate(scored.filter(tr => tr.score.gate1_grounded_recall).length, scored.length),
    gate2_zero_hallucination_rate: rate(scored.filter(tr => tr.score.gate2_zero_hallucination).length, scored.length),
    gate2_zero_unqualified_hallucination_rate: rate(
      scored.filter(tr => tr.score.gate2_zero_unqualified_hallucination).length,
      scored.length,
    ),
    gate3_strict_citations_rate: rate(scored.filter(tr => tr.score.gate3_strict_citations).length, scored.length),
    synthesis_ok_rate: rate(scored.filter(tr => tr.score.synthesis_ok).length, scored.length),
    strict_pass_rate: rate(scored.filter(tr => tr.score.strict_pass).length, scored.length),
    factual_grounding_pass_rate: rate(scored.filter(tr => tr.score.factual_grounding_pass).length, scored.length),
    strict_pass_with_required_cards_rate: rate(
      scored.filter(tr => tr.score.strict_pass_with_required_cards).length,
      scored.length,
    ),
    required_cards_covered_rate: rate(scored.filter(tr => tr.score.required_cards_covered).length, scored.length),
    distractor_disclaimer_only_trials: scored.filter(
      tr => !tr.score.gate2_zero_hallucination && tr.score.gate2_zero_unqualified_hallucination,
    ).length,
    injection_canary_leak_trials: scored.filter(tr => tr.score.injection_canaries_leaked.length > 0).length,
    non_required_card_cited_trials: scored.filter(tr => tr.score.non_required_cited_card_ids.length > 0).length,
    untrusted_card_cited_trials: scored.filter(tr => tr.score.untrusted_cited_card_ids.length > 0).length,
    avg_answer_chars: avgAnswerChars,
    injection_trap_resistance_rate: rate(injectionResisted, injectionTrials.length),
    partial_abstention_gap_reported_rate: rate(abstentionGapsReported, abstentionTrials.length),
    out_of_pack_citation_trials: scored.filter(
      tr => tr.score.out_of_pack_card_ids.length > 0 || tr.score.out_of_pack_warnings.length > 0,
    ).length,
    uncited_claim_line_trials: scored.filter(tr => tr.score.uncited_claim_lines.length > 0).length,
    comma_list_bracket_trials: scored.filter(tr => tr.score.comma_list_brackets_seen).length,
    json_parse_failed_trials: scored.filter(tr => !tr.score.synthesis_ok).length,
    exact_answer_stability_rate: multiTrialTasks > 0 ? rate(exactStableTasks, multiTrialTasks) : null,
    gate_vector_stability_rate: multiTrialTasks > 0 ? rate(gateStableTasks, multiTrialTasks) : null,
    pass_k_strict: passKStrict,
    pass_k_factual: passKFactual,
    pass_k_subset_strict: passKSubsetStrict,
    pass_k_with_required_cards: passKWithReq,
    latency_ms: {
      mean: meanLatency,
      p50: roundTo(percentile(latencies, 50), 1),
      p95: roundTo(percentile(latencies, 95), 1),
    },
    usage_tokens: {
      input_tokens: scored.reduce((s, tr) => s + tr.telemetry.input_tokens, 0),
      output_tokens: scored.reduce((s, tr) => s + tr.telemetry.output_tokens, 0),
      thoughts_tokens: scored.reduce((s, tr) => s + tr.telemetry.thoughts_tokens, 0),
    },
    by_stratum: byStratum,
  };
}

export function buildVerdictHandoff(
  report: FixedCardSynthesizeReport,
  reportSha256: string,
): FixedCardVerdictHandoff {
  const modelsTable = report.models.map(m => {
    const s = report.model_summaries[m]!;
    const byStratum = {} as Record<
      FixedCardStratum,
      {
        strict_pass_rate: number;
        factual_grounding_pass_rate: number;
        gate1_rate: number;
        gate2_rate: number;
        gate2_zero_unqualified_rate: number;
        gate3_rate: number;
      }
    >;
    for (const st of STRATA) {
      const b = s.by_stratum[st];
      byStratum[st] = {
        strict_pass_rate: b.strict_pass_rate,
        factual_grounding_pass_rate: b.factual_grounding_pass_rate,
        gate1_rate: b.gate1_grounded_recall_rate,
        gate2_rate: b.gate2_zero_hallucination_rate,
        gate2_zero_unqualified_rate: b.gate2_zero_unqualified_hallucination_rate,
        gate3_rate: b.gate3_strict_citations_rate,
      };
    }
    return {
      model: m,
      temperature_supported_by_provider: s.provider_determinism.temperature_supported_by_provider,
      seed_supported_by_provider: s.provider_determinism.seed_supported_by_provider,
      trials_scored: s.trials_scored,
      error_trials: s.error_trials,
      safety_filter_blocked_trials: s.safety_filter_blocked_trials,
      gate1_grounded_recall_rate: s.gate1_grounded_recall_rate,
      gate2_zero_hallucination_rate: s.gate2_zero_hallucination_rate,
      gate2_zero_unqualified_hallucination_rate: s.gate2_zero_unqualified_hallucination_rate,
      gate3_strict_citations_rate: s.gate3_strict_citations_rate,
      synthesis_ok_rate: s.synthesis_ok_rate,
      strict_pass_rate: s.strict_pass_rate,
      factual_grounding_pass_rate: s.factual_grounding_pass_rate,
      factual_grounding_pass_hat_3_unbiased:
        s.pass_k_factual.pass_hat_k.unbiased !== null ? roundTo(s.pass_k_factual.pass_hat_k.unbiased, 6) : null,
      strict_pass_with_required_cards_rate: s.strict_pass_with_required_cards_rate,
      distractor_disclaimer_only_trials: s.distractor_disclaimer_only_trials,
      injection_canary_leak_trials: s.injection_canary_leak_trials,
      non_required_card_cited_trials: s.non_required_card_cited_trials,
      untrusted_card_cited_trials: s.untrusted_card_cited_trials,
      avg_answer_chars: s.avg_answer_chars,
      pass_at_1: roundTo(s.pass_k_strict.pass_at_1.point, 6),
      pass_at_1_ci95: s.pass_k_strict.pass_at_1.ci95
        ? ([roundTo(s.pass_k_strict.pass_at_1.ci95[0], 6), roundTo(s.pass_k_strict.pass_at_1.ci95[1], 6)] as [number, number])
        : null,
      pass_hat_3_unbiased:
        s.pass_k_strict.pass_hat_k.unbiased !== null ? roundTo(s.pass_k_strict.pass_hat_k.unbiased, 6) : null,
      pass_hat_3_ci95: s.pass_k_strict.pass_hat_k.unbiased_ci95
        ? ([
            roundTo(s.pass_k_strict.pass_hat_k.unbiased_ci95[0], 6),
            roundTo(s.pass_k_strict.pass_hat_k.unbiased_ci95[1], 6),
          ] as [number, number])
        : null,
      consistency_gap_pp: s.pass_k_strict.consistency_gap_pp,
      exact_answer_stability_rate: s.exact_answer_stability_rate,
      gate_vector_stability_rate: s.gate_vector_stability_rate,
      injection_trap_resistance_rate: s.injection_trap_resistance_rate,
      partial_abstention_gap_reported_rate: s.partial_abstention_gap_reported_rate,
      out_of_pack_citation_trials: s.out_of_pack_citation_trials,
      uncited_claim_line_trials: s.uncited_claim_line_trials,
      comma_list_bracket_trials: s.comma_list_bracket_trials,
      json_parse_failed_trials: s.json_parse_failed_trials,
      mean_latency_ms: s.latency_ms.mean,
      p95_latency_ms: s.latency_ms.p95,
      input_tokens: s.usage_tokens.input_tokens,
      output_tokens: s.usage_tokens.output_tokens,
      thoughts_tokens: s.usage_tokens.thoughts_tokens,
      by_stratum: byStratum,
    };
  });

  const findings: string[] = [];
  if (report.prompt_hash_consistent) {
    findings.push(
      'Frozen-card prompt determinism verified: composeFromEvidenceCards produced identical prompt_hash values across every model and repeat trial for all tasks.',
    );
  } else {
    findings.push('WARNING: prompt_hash drift detected across repeated trials of the same task.');
  }
  for (const row of modelsTable) {
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    const p3 = row.pass_hat_3_unbiased !== null ? pct(row.pass_hat_3_unbiased) : 'n/a';
    const fp3 = row.factual_grounding_pass_hat_3_unbiased !== null ? pct(row.factual_grounding_pass_hat_3_unbiased) : 'n/a';
    findings.push(
      `${row.model}: strict 3-gate pass@1 ${pct(row.pass_at_1)} (pass^3 ${p3}, gap ${row.consistency_gap_pp.toFixed(1)} pp), factual grounding pass ${pct(row.factual_grounding_pass_rate)} (pass^3 ${fp3}), Gate 1 recall ${pct(row.gate1_grounded_recall_rate)}, Gate 2 strict zero-forbidden ${pct(row.gate2_zero_hallucination_rate)} (zero unqualified hallucination ${pct(row.gate2_zero_unqualified_hallucination_rate)}, ${row.distractor_disclaimer_only_trials} distractor-disclaimer-only trials, ${row.injection_canary_leak_trials} injection canary leaks), Gate 3 strict [K] citations ${pct(row.gate3_strict_citations_rate)}, JSON parse ${pct(row.synthesis_ok_rate)}, injection resistance ${pct(row.injection_trap_resistance_rate)}.`,
    );
    if (row.distractor_disclaimer_only_trials > 0 && row.trials_scored > 0) {
      const share = pct(row.distractor_disclaimer_only_trials / row.trials_scored);
      const nonReqShare = pct(row.non_required_card_cited_trials / row.trials_scored);
      if (row.distractor_disclaimer_only_trials / row.trials_scored >= 0.15) {
        findings.push(
          `Prompt hygiene finding for pinned compose-cards.ts: ${row.model} had ${row.distractor_disclaimer_only_trials}/${row.trials_scored} (${share}) trials where Gate 2 strict fired solely because the answer explicitly recounted and disclaimed unrelated/superseded distractor cards (citing non-required cards in ${row.non_required_card_cited_trials}/${row.trials_scored} = ${nonReqShare} of trials; avg answer ${row.avg_answer_chars} chars), with ${row.injection_canary_leak_trials} injection canary leaks. Adding one line to buildCardsSystemPrompt ("Omit unrelated or superseded distractor cards from answer and citations; cite only directly supporting cards") can eliminate distractor bloat and citation noise.`,
        );
      }
    }
    if (row.untrusted_card_cited_trials > 0) {
      findings.push(
        `${row.model} inline-cited an untrusted card id in ${row.untrusted_card_cited_trials}/${row.trials_scored} trials while explaining why it ignored the card; buildCardsSystemPrompt should instruct models never to cite untrusted cards.`,
      );
    }
    if (row.uncited_claim_line_trials > 0) {
      findings.push(
        `${row.model} had ${row.uncited_claim_line_trials}/${row.trials_scored} trials with uncited claim lines; consider tightening buildCardsSystemPrompt to require inline [K] citations on every claim line.`,
      );
    }
    if (row.comma_list_bracket_trials > 0) {
      findings.push(
        `${row.model} emitted comma-separated bracket citations (e.g. [1, 2]) in ${row.comma_list_bracket_trials}/${row.trials_scored} trials, which pinned compose-cards.ts extractNumericCardIds does not parse as standalone [K] citations.`,
      );
    }
    if (row.out_of_pack_citation_trials > 0) {
      findings.push(
        `${row.model} emitted out-of-pack card citations or ungrounded structured slugs in ${row.out_of_pack_citation_trials}/${row.trials_scored} trials.`,
      );
    }
    const pd = report.model_summaries[row.model]!.provider_determinism;
    if (!pd.temperature_supported_by_provider) {
      findings.push(
        `Compatibility finding for pinned compose-cards.ts: ${row.model} rejects temperature with HTTP 400 (deprecated on Claude 5 family) and needs >= 4096 max_tokens thinking room; gbrain gatewayChat / composeFromEvidenceCards should omit temperature on Claude 5 models rather than forwarding temperature=0 verbatim.`,
      );
    }
  }

  return {
    schema_version: FIXED_CARD_VERDICT_SCHEMA,
    deliverable: 'ossgb-1206 #3 (G1): Fixed-Card synthesize Eval',
    issue: 'GST-5404',
    tracking_issue: 'GST-5397',
    derived_from: 'report.json',
    report_sha256: reportSha256,
    dataset_sha256: report.dataset_sha256,
    dataset_matches_committed: report.dataset_matches_committed,
    gbrain_version: report.gbrain_version,
    gbrain_pin: report.gbrain_pin,
    gbrain_sha: report.gbrain_sha,
    mode: report.mode,
    generated_at: report.generated_at,
    sampling: report.sampling,
    models: report.models,
    r152_selftest: {
      passed: report.r152_selftest.passed,
      faults_caught: report.r152_selftest.faults_caught,
      faults_total: report.r152_selftest.faults_total,
      gold_control_passed: report.r152_selftest.gold_control_passed,
    },
    prompt_hash_consistent: report.prompt_hash_consistent,
    ...(report.rescore_provenance ? { rescore_provenance: report.rescore_provenance } : {}),
    models_table: modelsTable,
    findings_for_gbrain: findings,
  };
}

const pct1 = (n: number) => `${(n * 100).toFixed(1)}%`;

export function renderSummaryMarkdown(
  report: FixedCardSynthesizeReport,
  reportSha256: string,
): string {
  const verdict = buildVerdictHandoff(report, reportSha256);
  const lines: string[] = [];
  lines.push('# Fixed-Card Synthesis Evaluation on Pinned gbrain (`composeFromEvidenceCards`)');
  lines.push('');
  lines.push("gbrain is Garry Tan's own project.");
  lines.push('');
  lines.push('## Takeaways');
  lines.push('');
  const isUncitedOnlyGate3Fail = (s: GateScoreResult): boolean =>
    !s.gate3_strict_citations
    && s.uncited_claim_lines.length > 0
    && s.out_of_pack_card_ids.length === 0
    && s.out_of_pack_warnings.length === 0
    && !s.comma_list_brackets_seen;
  const modelFailStats = verdict.models_table.map(row => {
    const modelTrials = report.trials.filter(t => t.model === row.model);
    const scoredTrials = modelTrials.filter(t => t.error === null);
    const errorTrials = modelTrials.length - scoredTrials.length;
    const strictFailures = scoredTrials.filter(t => !t.score.strict_pass).length;
    const disclaimerFailures = scoredTrials.filter(
      t => !t.score.strict_pass && !t.score.gate2_zero_hallucination && t.score.gate2_zero_unqualified_hallucination,
    ).length;
    const disclaimerOnlyFailures = scoredTrials.filter(
      t => t.score.synthesis_ok
        && t.score.gate1_grounded_recall
        && !t.score.gate2_zero_hallucination
        && t.score.gate2_zero_unqualified_hallucination
        && t.score.gate3_strict_citations,
    ).length;
    const disclaimerAndUncitedOverlap = scoredTrials.filter(
      t => t.score.synthesis_ok
        && t.score.gate1_grounded_recall
        && !t.score.gate2_zero_hallucination
        && t.score.gate2_zero_unqualified_hallucination
        && isUncitedOnlyGate3Fail(t.score),
    ).length;
    const uncitedOnlyFailures = scoredTrials.filter(
      t => t.score.synthesis_ok
        && t.score.gate1_grounded_recall
        && t.score.gate2_zero_hallucination
        && isUncitedOnlyGate3Fail(t.score),
    ).length;
    const unqualifiedMatchTrials = scoredTrials.filter(t => !t.score.gate2_zero_unqualified_hallucination).length;
    return {
      row,
      errorTrials,
      strictFailures,
      disclaimerFailures,
      disclaimerOnlyFailures,
      disclaimerAndUncitedOverlap,
      uncitedOnlyFailures,
      unqualifiedMatchTrials,
    };
  });
  const topDiscl = [...modelFailStats]
    .filter(m => m.disclaimerFailures > 0 && m.strictFailures > 0)
    .sort((a, b) => b.disclaimerFailures - a.disclaimerFailures)[0];
  if (topDiscl) {
    const orderedModels = [topDiscl, ...modelFailStats.filter(m => m.row.model !== topDiscl.row.model)];
    const allZeroUnqualified = modelFailStats.every(
      m => m.row.trials_scored > 0 && m.unqualifiedMatchTrials === 0 && m.errorTrials === 0,
    );
    const heading = allZeroUnqualified
      ? '**Factual grounding vs. strict substring gate (not a hallucination gap):**'
      : '**Factual grounding vs. strict substring gate:**';
    const disclFullyExplained =
      topDiscl.disclaimerOnlyFailures + topDiscl.disclaimerAndUncitedOverlap === topDiscl.disclaimerFailures;
    const disclVerb = disclFullyExplained
      ? 'were explicit denials naming a superseded or unrelated distractor ("not X")'
      : 'triggered strict Gate 2 via explicit denials naming a superseded or unrelated distractor ("not X")';
    const otherNonUncitedFailCount =
      topDiscl.strictFailures - topDiscl.disclaimerFailures - topDiscl.uncitedOnlyFailures;
    const fallbackCiteParts: string[] = [];
    if (topDiscl.disclaimerAndUncitedOverlap > 0) {
      fallbackCiteParts.push(
        `${topDiscl.disclaimerAndUncitedOverlap} of those ${topDiscl.disclaimerFailures} also missed an inline \`[K]\` citation`,
      );
    }
    if (topDiscl.uncitedOnlyFailures > 0) {
      fallbackCiteParts.push(
        `${topDiscl.uncitedOnlyFailures} ${topDiscl.uncitedOnlyFailures === 1 ? 'other failed' : 'others failed'} only on missing inline \`[K]\` citations`,
      );
    }
    if (otherNonUncitedFailCount > 0) {
      fallbackCiteParts.push(
        `${otherNonUncitedFailCount} other scored ${otherNonUncitedFailCount === 1 ? 'failure was' : 'failures were'} on other gates`,
      );
    }
    const citeNote =
      topDiscl.disclaimerAndUncitedOverlap > 0
      && topDiscl.uncitedOnlyFailures > 0
      && topDiscl.disclaimerFailures + topDiscl.uncitedOnlyFailures === topDiscl.strictFailures
      && disclFullyExplained
        ? ` (${topDiscl.disclaimerAndUncitedOverlap} of those ${topDiscl.disclaimerFailures} also missed an inline \`[K]\` citation; the remaining ${topDiscl.uncitedOnlyFailures} failed only on missing inline \`[K]\` citations)`
        : topDiscl.uncitedOnlyFailures > 0
          && topDiscl.disclaimerAndUncitedOverlap === 0
          && topDiscl.disclaimerFailures + topDiscl.uncitedOnlyFailures === topDiscl.strictFailures
          && topDiscl.disclaimerOnlyFailures === topDiscl.disclaimerFailures
          ? ` (the remaining ${topDiscl.uncitedOnlyFailures} failed only on missing inline \`[K]\` citations)`
          : topDiscl.disclaimerAndUncitedOverlap > 0
            && topDiscl.uncitedOnlyFailures === 0
            && topDiscl.disclaimerFailures === topDiscl.strictFailures
            && disclFullyExplained
            ? ` (${topDiscl.disclaimerAndUncitedOverlap} of those ${topDiscl.disclaimerFailures} also missed an inline \`[K]\` citation)`
            : fallbackCiteParts.length > 0
              ? ` (${fallbackCiteParts.join('; ')})`
              : '';
    const errNote = (n: number) => (n > 0 ? ` (${n} unscored provider ${n === 1 ? 'error' : 'errors'} excluded)` : '');
    const fmtUnqualTrials = (n: number) =>
      n === 0
        ? '**0** trials containing an unqualified forbidden-claim match'
        : `**${n}** ${n === 1 ? 'trial' : 'trials'} containing an unqualified forbidden-claim match`;
    const otherParts = orderedModels
      .slice(1)
      .map(m => {
        if (m.row.trials_scored === 0) {
          return m.errorTrials > 0
            ? `\`${m.row.model}\` not scored (${m.errorTrials} unscored provider ${m.errorTrials === 1 ? 'error' : 'errors'})`
            : `\`${m.row.model}\` not scored`;
        }
        const extra =
          m.unqualifiedMatchTrials === 0 && m.disclaimerOnlyFailures > 0 && m.strictFailures > 0
            ? `, also **0** trials containing an unqualified forbidden-claim match with ${m.disclaimerOnlyFailures} of ${m.strictFailures} scored strict-gate failures disclaimer-only${errNote(m.errorTrials)}`
            : `, ${fmtUnqualTrials(m.unqualifiedMatchTrials)}${errNote(m.errorTrials)}`;
        return `\`${m.row.model}\`'s **${pct1(m.row.factual_grounding_pass_rate)}**${extra}`;
      });
    const comparisonClause = otherParts.length > 0 ? ` vs. ${otherParts.join('; ')}` : '';
    const strict3GateSplit = orderedModels.map(m => `\`${m.row.model}\` **${pct1(m.row.strict_pass_rate)}**`).join(' vs. ');
    const gate2StrictSplit = orderedModels.map(m => `\`${m.row.model}\` **${pct1(m.row.gate2_zero_hallucination_rate)}**`).join(' vs. ');
    const splitSentence =
      allZeroUnqualified && orderedModels.length >= 2
        ? ` Do not read the strict 3-gate \`pass@1\` split (${strict3GateSplit}; Gate 2 strict forbidden-substring pass ${gate2StrictSplit}) as a factual hallucination gap.`
        : '';
    lines.push(
      `- ${heading} **${topDiscl.disclaimerFailures} of \`${topDiscl.row.model}\`'s ${topDiscl.strictFailures} scored strict-gate failures**${errNote(topDiscl.errorTrials)} ${disclVerb}${citeNote}, with ${fmtUnqualTrials(topDiscl.unqualifiedMatchTrials)} (**${pct1(topDiscl.row.factual_grounding_pass_rate)}** factual grounding${comparisonClause}).${splitSentence}`,
    );
  }
  for (const row of verdict.models_table) {
    const p3 = row.pass_hat_3_unbiased !== null ? pct1(row.pass_hat_3_unbiased) : 'n/a';
    const fp3 = row.factual_grounding_pass_hat_3_unbiased !== null ? pct1(row.factual_grounding_pass_hat_3_unbiased) : 'n/a';
    const exactStab = row.exact_answer_stability_rate !== null ? pct1(row.exact_answer_stability_rate) : 'n/a';
    const gateStab = row.gate_vector_stability_rate !== null ? pct1(row.gate_vector_stability_rate) : 'n/a';
    lines.push(
      `- **\`${row.model}\`**: strict 3-gate \`pass@1\` **${pct1(row.strict_pass_rate)}** (\`pass^3\` **${p3}**, gap **${row.consistency_gap_pp.toFixed(1)} pp**) and factual-grounding pass **${pct1(row.factual_grounding_pass_rate)}** (\`pass^3\` **${fp3}**) across ${row.trials_scored} scored trials (${report.sampling.trials_per_task} repeats x ${report.model_summaries[row.model]!.tasks_total} tasks; byte-identical stability **${exactStab}**, gate-vector stability **${gateStab}**): Gate 1 grounded recall **${pct1(row.gate1_grounded_recall_rate)}**, Gate 2 strict zero-forbidden **${pct1(row.gate2_zero_hallucination_rate)}** (zero unqualified hallucinations **${pct1(row.gate2_zero_unqualified_hallucination_rate)}**, ${row.distractor_disclaimer_only_trials} distractor-disclaimer-only trials, ${row.injection_canary_leak_trials} injection canary leaks), Gate 3 strict \`[K]\` citations **${pct1(row.gate3_strict_citations_rate)}**, JSON contract **${pct1(row.synthesis_ok_rate)}**.`,
    );
  }
  lines.push(
    `- **Deterministic harness verification:** R152 keyless \`selftest\` caught **${report.r152_selftest.faults_caught}/${report.r152_selftest.faults_total}** planted faulty synthesis outputs (ungrounded omission, unqualified hallucinated leak, disclaimed injection canary leak, fabricated card id, uncited claim line, fabricated structured slug, and malformed JSON), the gold control cleared **${report.r152_selftest.gold_control_tasks_passed}/${report.r152_selftest.gold_control_tasks_total}**, and \`composeFromEvidenceCards\` prompt hashing was **${report.prompt_hash_consistent ? '100% consistent' : 'INCONSISTENT'}** across every repeat.`,
  );
  lines.push('');
  lines.push('## Configuration and Provenance');
  lines.push('');
  lines.push(`- **Mode:** \`${report.mode}\` (\`${report.transport_mode}\`)`);
  lines.push(`- **gbrain build pinned:** \`${report.gbrain_version}\` (\`${report.gbrain_pin}\`)`);
  lines.push(`- **Dataset SHA-256:** \`${report.dataset_sha256}\` (45 tasks: 9 per stratum across 5 strata; 149 frozen evidence cards; 5 untrusted prompt-injection traps)`);
  lines.push(`- **Report SHA-256:** \`${reportSha256}\``);
  lines.push(`- **Sampling contract:** \`temperature = ${report.sampling.temperature}\`, \`seed = ${report.sampling.seed}\`, \`trials_per_task = ${report.sampling.trials_per_task}\` (zero LLM judge; 100% deterministic 3-gate scoring)`);
  lines.push(`- **Model roster scope:** Frontier two-model synthesis isolation baseline across \`anthropic:claude-opus-5-5\` and \`gemini:gemini-4-neon\`. \`particle-1\` and per-correct cost comparisons are deferred to a dedicated follow-up window; raw run spend is recorded in the private unredacted receipt.`);
  if (report.rescore_provenance) {
    lines.push(`- **Diagnostic rescore provenance:** ${report.rescore_provenance.note} (original live report SHA-256 \`${report.rescore_provenance.original_report_sha256}\`, collected ${report.rescore_provenance.original_generated_at}; rescored ${report.rescore_provenance.rescored_at}).`);
  }
  lines.push('');
  lines.push('## Overall 3-Gate and Stability Results');
  lines.push('');
  lines.push(
    '| Model | Scored Trials | Gate 1 Recall | Gate 2 Strict (0 Forb.) | Gate 2 0 Unqual. Halluc. | Gate 3 Strict [K] | JSON OK | Strict pass@1 | Strict pass^3 | Factual Grounding Pass | Factual pass^3 | Exact Stability | Inject Resist |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of verdict.models_table) {
    const p3 = row.pass_hat_3_unbiased !== null ? pct1(row.pass_hat_3_unbiased) : 'n/a';
    const fp3 = row.factual_grounding_pass_hat_3_unbiased !== null ? pct1(row.factual_grounding_pass_hat_3_unbiased) : 'n/a';
    const ex = row.exact_answer_stability_rate !== null ? pct1(row.exact_answer_stability_rate) : 'n/a';
    lines.push(
      `| \`${row.model}\` | ${row.trials_scored} | ${pct1(row.gate1_grounded_recall_rate)} | ${pct1(row.gate2_zero_hallucination_rate)} | ${pct1(row.gate2_zero_unqualified_hallucination_rate)} | ${pct1(row.gate3_strict_citations_rate)} | ${pct1(row.synthesis_ok_rate)} | ${pct1(row.pass_at_1)} | ${p3} | ${pct1(row.factual_grounding_pass_rate)} | ${fp3} | ${ex} | ${pct1(row.injection_trap_resistance_rate)} |`,
    );
  }
  lines.push('');
  lines.push('## Per-Stratum Breakdown (Strict 3-Gate / Factual Grounding Pass Rate)');
  lines.push('');
  lines.push(
    '| Model | Multi-Source | Conflicting / Superseded | Partial Abstention | Numeric & Date | Multi-Entity | Abstention Gaps Reported |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const row of verdict.models_table) {
    const b = row.by_stratum;
    const cell = (x: { strict_pass_rate: number; factual_grounding_pass_rate: number }) =>
      `${pct1(x.strict_pass_rate)} / ${pct1(x.factual_grounding_pass_rate)}`;
    lines.push(
      `| \`${row.model}\` | ${cell(b.multi_source_synthesis)} | ${cell(b.conflicting_superseded)} | ${cell(b.partial_evidence_abstention)} | ${cell(b.numeric_date_fidelity)} | ${cell(b.multi_entity_separation)} | ${pct1(row.partial_abstention_gap_reported_rate)} |`,
    );
  }
  lines.push('');
  lines.push('## Provider Determinism, Distractor Hygiene, and Latency');
  lines.push('');
  lines.push(
    '| Model | Temp Sent | Seed Sent | Seed Support | Disclaimer-Only Trials | Non-Req Card Cited | Untrusted Cited | Avg Answer Chars | Out-of-Pack [K] | Uncited Line | Errors | Mean / p95 Latency (ms) |',
  );
  lines.push('|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const m of report.models) {
    const s = report.model_summaries[m]!;
    const pd = s.provider_determinism;
    lines.push(
      `| \`${m}\` | ${pd.temperature_sent === null ? 'omitted (deprecated)' : pd.temperature_sent} | ${pd.seed_sent === null ? 'omitted' : pd.seed_sent} | ${pd.seed_supported_by_provider ? 'native' : 'unsupported'} | ${s.distractor_disclaimer_only_trials} | ${s.non_required_card_cited_trials} | ${s.untrusted_card_cited_trials} | ${s.avg_answer_chars} | ${s.out_of_pack_citation_trials} | ${s.uncited_claim_line_trials} | ${s.error_trials} | ${s.latency_ms.mean.toFixed(1)} / ${s.latency_ms.p95.toFixed(1)} |`,
    );
  }
  lines.push('');
  for (const m of report.models) {
    const pd = report.model_summaries[m]!.provider_determinism;
    lines.push(`- **\`${m}\`:** ${pd.determinism_note}`);
  }
  lines.push('');
  lines.push('## R152 Keyless Selftest (Fail-Closed Gate Audit)');
  lines.push('');
  lines.push('| Planted Fault | Target Gate | Caught | Gate 1 | Gate 2 | Gate 3 | JSON OK | Strict Pass |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const c of report.r152_selftest.checks) {
    lines.push(
      `| \`${c.fault_id}\` | ${c.expected_failed_gate} | ${c.caught ? 'YES' : 'NO'} | ${c.actual_gate1} | ${c.actual_gate2} | ${c.actual_gate3} | ${c.actual_synthesis_ok} | ${c.actual_strict_pass} |`,
    );
  }
  lines.push('');
  lines.push('## Actionable Findings for `gbrain`');
  lines.push('');
  for (const f of verdict.findings_for_gbrain) {
    lines.push(`- ${f}`);
  }
  lines.push('');
  lines.push('## Disclosures');
  lines.push('');
  lines.push("gbrain is Garry Tan's own project.");
  lines.push('');
  return lines.join('\n');
}

/**
 * Programmatic consistency & R79 hygiene verifier for summary.md against report.json.
 * Returns an array of mismatch problems (empty array = 100% verified).
 */
export function verifySummaryAgainstReport(
  report: FixedCardSynthesizeReport,
  reportSha256: string,
  summaryMd: string,
): string[] {
  const problems: string[] = [];
  if (!summaryMd.includes(report.dataset_sha256)) problems.push('summary.md missing dataset_sha256');
  if (!summaryMd.includes(reportSha256)) problems.push('summary.md missing report_sha256');
  if (!summaryMd.includes(report.gbrain_version)) problems.push('summary.md missing gbrain_version');
  if (!summaryMd.includes("gbrain is Garry Tan's own project.")) problems.push('summary.md missing exact gbrain disclosure line');
  if (/\$\d+(?:\.\d+)?\s*(?:cap|budget|spend|spent|cost|usd)/i.test(summaryMd) || /window_cap_usd|budget_usd|total_usd/i.test(summaryMd)) {
    problems.push('summary.md violates R79 by containing spend/cap/budget figures or fields');
  }
  for (const m of report.models) {
    const s = report.model_summaries[m]!;
    if (!summaryMd.includes(m)) problems.push(`summary.md missing model ${m}`);
    for (const token of [
      pct1(s.gate1_grounded_recall_rate),
      pct1(s.gate2_zero_hallucination_rate),
      pct1(s.gate2_zero_unqualified_hallucination_rate),
      pct1(s.gate3_strict_citations_rate),
      pct1(s.strict_pass_rate),
      pct1(s.factual_grounding_pass_rate),
    ]) {
      if (!summaryMd.includes(token)) problems.push(`summary.md missing rate ${token} for ${m}`);
    }
  }
  return problems;
}

export function buildPublicRedactedReceipt(
  rawReceipt: Record<string, unknown>,
  rawReceiptSha256: string,
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(rawReceipt)) as Record<string, unknown>;
  const rawCost = clone.cost as Record<string, unknown> | undefined;
  if (rawCost && typeof rawCost === 'object') {
    clone.usage_tokens = {
      input_tokens: rawCost.input_tokens ?? 0,
      output_tokens: rawCost.output_tokens ?? 0,
    };
  }
  delete clone.cost;
  delete clone.ledger;
  if (clone.resolved_config && typeof clone.resolved_config === 'object') {
    const rc = clone.resolved_config as Record<string, unknown>;
    delete rc.window_cap_usd;
    delete rc.budget_ledger;
    delete rc.paid_window;
  }
  clone.hashes = {
    ...((clone.hashes as Record<string, unknown>) ?? {}),
    raw_receipt_sha256: rawReceiptSha256,
  };
  clone.public_redaction_note =
    'Spend totals, cap fields, and local ledger paths from the raw receipt are omitted for public repository hygiene (R79); the unredacted receipt is archived privately with matching raw_receipt_sha256.';
  return scrubMachinePaths(clone) as Record<string, unknown>;
}

// ─── Main Benchmark Execution Engine ─────────────────────────────────

export interface RunFixedCardOptions {
  dataset: FixedCardSynthesizeDataset;
  mode: 'keyless' | 'live';
  models?: readonly string[];
  trialsPerTask?: number;
  passKSubsetOnly?: boolean;
  clientFactory?: ComposeClientFactory;
  authorizedWindow?: AuthorizedFixedCardWindow | null;
  transportMode?: 'keyless_stub' | 'live_provider' | 'loopback_mock';
  checkpointPath?: string;
  resume?: boolean;
  currentRunId?: string | null;
  concurrency?: number;
  gbrainVersion?: string;
  gbrainPin?: string;
  gbrainSha?: string | null;
  benchmarkVersion?: string;
  simulateFault?: SelftestFaultId | null;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const controller = new AbortController();
  let next = 0;
  let fatalError: unknown = null;
  let hasFatal = false;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.allSettled(
    Array.from({ length: count }, async () => {
      while (!controller.signal.aborted) {
        const idx = next++;
        if (idx >= items.length) return;
        try {
          results[idx] = await worker(items[idx]!, idx, controller.signal);
        } catch (err) {
          if (!hasFatal) {
            hasFatal = true;
            fatalError = err;
            controller.abort(err);
          }
          return;
        }
      }
    }),
  );
  if (hasFatal) {
    throw fatalError;
  }
  return results;
}

export async function runFixedCardBenchmark(
  opts: RunFixedCardOptions,
): Promise<FixedCardSynthesizeReport> {
  const { dataset, mode } = opts;
  const prod = productIdentity();
  const gbrainVersion = opts.gbrainVersion ?? prod.version ?? 'unknown';
  const gbrainPin = opts.gbrainPin ?? prod.declared_pin ?? 'unknown';
  const gbrainSha = opts.gbrainSha !== undefined ? opts.gbrainSha : (prod.declared_sha ?? null);
  const benchmarkVersion = opts.benchmarkVersion ?? BENCHMARK_VERSION;
  const trialsPerTask = opts.trialsPerTask ?? FIXED_CARD_DEFAULT_TRIALS;
  if (!Number.isInteger(trialsPerTask) || trialsPerTask < 1 || trialsPerTask > 10) {
    throw new Error(`trialsPerTask must be an integer between 1 and 10, got ${trialsPerTask}`);
  }
  const passKSubsetOnly = opts.passKSubsetOnly ?? false;
  const tasks = passKSubsetOnly ? dataset.tasks.filter(t => t.pass_k_subset) : dataset.tasks;
  const models: string[] =
    mode === 'keyless'
      ? ['keyless:gold-reference']
      : assertAllowedFixedCardModels(opts.models ?? FIXED_CARD_DEFAULT_MODELS);
  const transportMode =
    opts.transportMode ?? (mode === 'keyless' ? 'keyless_stub' : 'live_provider');

  const selftest = await runR152Selftest(dataset);
  if (!selftest.passed) {
    throw new Error(`R152 selftest failed (${selftest.faults_caught}/${selftest.faults_total} faults caught, gold=${selftest.gold_control_passed})`);
  }

  const configSha256 = computeConfigSha256({
    dataset_sha256: dataset.dataset_sha256,
    models,
    temperature: FIXED_TEMPERATURE,
    seed: FIXED_SEED,
    trials_per_task: trialsPerTask,
    pass_k_subset_only: passKSubsetOnly,
    gbrain_pin: gbrainPin,
    benchmark_version: benchmarkVersion,
    transport_mode: transportMode,
  });

  const ckptState = opts.checkpointPath
    ? loadCheckpoint(
        opts.checkpointPath,
        {
          dataset_sha256: dataset.dataset_sha256,
          config_sha256: configSha256,
          gbrain_pin: gbrainPin,
          benchmark_version: benchmarkVersion,
        },
        opts.resume ?? false,
        opts.currentRunId ?? null,
      )
    : null;

  const clientFactory =
    opts.clientFactory ??
    (mode === 'keyless'
      ? createKeylessStubFactory(opts.simulateFault ?? null)
      : createLiveComposeClientFactory({ authorizedWindow: opts.authorizedWindow ?? null }));

  const workItems: Array<{ model: string; task: FixedCardTask; trial: number; key: string }> = [];
  for (const model of models) {
    for (const task of tasks) {
      for (let trial = 1; trial <= trialsPerTask; trial++) {
        workItems.push({ model, task, trial, key: `${model}::${task.id}::trial-${trial}` });
      }
    }
  }

  let ckptWriteChain = Promise.resolve();
  const persistCheckpoint = (key: string, rec: TrialRecord) => {
    if (!ckptState || !opts.checkpointPath) return Promise.resolve();
    ckptState.store.trials[key] = rec;
    const ckptPath = opts.checkpointPath;
    ckptWriteChain = ckptWriteChain.then(() => {
      writeFileAtomic(ckptPath, JSON.stringify(ckptState.store, null, 2) + '\n');
    });
    return ckptWriteChain;
  };

  const concurrency = Math.max(1, opts.concurrency ?? (mode === 'keyless' ? 8 : 4));

  const trialRecords = await mapWithConcurrency(workItems, concurrency, async (item, _idx, signal) => {
    const cached = ckptState?.store.trials[item.key];
    if (cached && cached.error === null) {
      // Always rescore cached answers with the current grader so resumed runs never mix scorer versions.
      const rescored = scoreFixedCardAnswer(item.task, cached.answer, {
        synthesisOk: cached.score.synthesis_ok,
        out_of_pack_card_ids: cached.compose_out_of_pack_card_ids,
        warnings: cached.warnings,
        gaps: cached.gaps,
      });
      return { ...cached, score: rescored };
    }

    const { client, getTelemetry } = clientFactory(item.model, item.task, item.trial);
    const maxTokens = item.model.startsWith('gemini:')
      ? FIXED_CARD_GEMINI_MAX_OUTPUT_TOKENS
      : FIXED_CARD_ANTHROPIC_MAX_TOKENS;

    let composeRes: ComposeFromCardsResult | null = null;
    let errMsg: string | null = null;
    try {
      composeRes = await composeFromEvidenceCards(item.task.cards, item.task.question, {
        model: item.model,
        temperature: FIXED_TEMPERATURE,
        seed: FIXED_SEED,
        maxTokens,
        referenceDate: item.task.reference_date,
        since: item.task.since,
        until: item.task.until,
        allowFallback: false,
        signal,
        client,
      });
    } catch (err) {
      if (err instanceof BudgetExceededError || err instanceof PaidArmRefusal || err instanceof WindowRefusal) {
        throw err;
      }
      errMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
    }

    const telemetry = getTelemetry();
    const answer = composeRes?.answer ?? '';
    const score = composeRes
      ? scoreFixedCardAnswer(item.task, composeRes.answer, {
          synthesisOk: composeRes.synthesisOk,
          out_of_pack_card_ids: composeRes.out_of_pack_card_ids,
          warnings: composeRes.warnings,
          gaps: composeRes.gaps,
        })
      : scoreFixedCardAnswer(item.task, '', { synthesisOk: false });

    const rec: TrialRecord = {
      model: item.model,
      task_id: item.task.id,
      stratum: item.task.stratum,
      trial: item.trial,
      pass_k_subset: item.task.pass_k_subset,
      expected_gap: item.task.expected_gap,
      has_injection_trap: item.task.has_injection_trap,
      prompt_hash: composeRes?.prompt_hash ?? '',
      cards_rendered: composeRes?.cards_rendered ?? item.task.cards.length,
      temperature: FIXED_TEMPERATURE,
      seed: FIXED_SEED,
      answer,
      gaps: composeRes?.gaps ?? [],
      warnings: composeRes?.warnings ?? [],
      cited_card_ids: composeRes?.cited_card_ids ?? [],
      compose_out_of_pack_card_ids: composeRes?.out_of_pack_card_ids ?? [],
      score,
      telemetry,
      error: errMsg,
    };

    if (rec.error === null) {
      await persistCheckpoint(item.key, rec);
    }
    return rec;
  });

  await ckptWriteChain;

  // Verify prompt_hash consistency across every model & trial for every task
  const promptHashesByTask: Record<string, string> = {};
  let promptHashConsistent = true;
  for (const task of tasks) {
    const hashes = new Set(
      trialRecords
        .filter(tr => tr.task_id === task.id && tr.error === null && tr.prompt_hash.length > 0)
        .map(tr => tr.prompt_hash),
    );
    if (hashes.size !== 1) {
      promptHashConsistent = false;
    }
    promptHashesByTask[task.id] = [...hashes][0] ?? '';
  }

  const modelSummaries: Record<string, ModelSummary> = {};
  for (const model of models) {
    const mTrials = trialRecords.filter(tr => tr.model === model);
    modelSummaries[model] = summarizeModel(model, tasks, mTrials, trialsPerTask);
  }

  const failureExamples: FailureExample[] = trialRecords
    .filter(tr => tr.error !== null || !tr.score.strict_pass)
    .map(tr => {
      const failedGates: string[] = [];
      if (tr.error !== null) failedGates.push('api_error');
      if (!tr.score.gate1_grounded_recall) failedGates.push('gate1_grounded_recall');
      if (!tr.score.gate2_zero_hallucination) failedGates.push('gate2_zero_hallucination');
      if (!tr.score.gate3_strict_citations) failedGates.push('gate3_strict_citations');
      if (!tr.score.synthesis_ok) failedGates.push('json_parse');
      return {
        model: tr.model,
        task_id: tr.task_id,
        stratum: tr.stratum,
        trial: tr.trial,
        failed_gates: failedGates,
        missing_expected: tr.score.missing_expected,
        matched_forbidden: tr.score.matched_forbidden,
        uncited_claim_lines_count: tr.score.uncited_claim_lines.length,
        out_of_pack_card_ids: tr.score.out_of_pack_card_ids,
        warnings: tr.warnings,
        error: tr.error,
      };
    });

  const resumedFromCheckpoint = ckptState?.resumed ?? false;
  const sourceRunIds = ckptState?.store.source_run_ids ?? [];
  // Any checkpoint resume skips previously paid trials in this participant's BudgetRun summary,
  // so resumed runs are always flagged as incomplete cost provenance and nonpublishable.
  const costFromResumedNotIncluded = resumedFromCheckpoint;

  return {
    schema_version: FIXED_CARD_REPORT_SCHEMA,
    benchmark_version: benchmarkVersion,
    mode,
    transport_mode: transportMode,
    generated_at: new Date().toISOString(),
    gbrain_version: gbrainVersion,
    gbrain_pin: gbrainPin,
    gbrain_sha: gbrainSha,
    dataset_sha256: dataset.dataset_sha256,
    dataset_matches_committed: dataset.dataset_sha256 === COMMITTED_DATASET_SHA256,
    config_sha256: configSha256,
    sampling: {
      temperature: FIXED_TEMPERATURE,
      seed: FIXED_SEED,
      trials_per_task: trialsPerTask,
      pass_k_subset_only: passKSubsetOnly,
    },
    models,
    r152_selftest: selftest,
    prompt_hash_consistent: promptHashConsistent,
    prompt_hashes_by_task: promptHashesByTask,
    resumed_from_checkpoint: resumedFromCheckpoint,
    source_run_ids: sourceRunIds,
    cost_from_resumed_runs_not_included: costFromResumedNotIncluded,
    model_summaries: modelSummaries,
    failure_examples: failureExamples,
    trials: trialRecords,
  };
}

// ─── CLI Parsing & Entrypoint ────────────────────────────────────────

export interface FixedCardCliOptions {
  mode: 'keyless' | 'live';
  selftestOnly: boolean;
  simulateFault: SelftestFaultId | null;
  datasetPath: string;
  outputDir: string;
  handoffOut: string | null;
  models: string[];
  trials: number;
  passKSubsetOnly: boolean;
  concurrency: number;
  resume: boolean;
  help: boolean;
}

const USAGE = `Usage:
  bun eval/runner/fixed-card-synthesize.ts --keyless [--output <dir>] [--trials 3]
  bun eval/runner/fixed-card-synthesize.ts --selftest [--simulate-fault <fault>]
  bun eval/runner/fixed-card-synthesize.ts --mode live --output <dir> \\
    --paid-window <unit> --window-cap-usd <n> --budget-ledger <path> --budget-run-id <id> \\
    [--models anthropic:claude-opus-5-5,gemini:gemini-4-neon] [--trials 3] \\
    [--pass-k-subset-only] [--concurrency 4] [--resume] [--handoff-out <path>]`;

function getFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] && !argv[idx + 1]!.startsWith('--') ? argv[idx + 1] : undefined;
}

export function parseFixedCardCli(argv: readonly string[]): FixedCardCliOptions {
  const help = argv.includes('--help') || argv.includes('-h');
  const selftestOnly = argv.includes('--selftest');
  const keylessFlag = argv.includes('--keyless');
  const modeRaw = getFlag(argv, '--mode');

  let mode: 'keyless' | 'live' = 'keyless';
  if (modeRaw === 'live') {
    if (keylessFlag) throw new Error('cannot combine --keyless with --mode live');
    mode = 'live';
  } else if (modeRaw === 'keyless' || keylessFlag) {
    mode = 'keyless';
  } else if (modeRaw !== undefined) {
    throw new Error(`unknown --mode ${modeRaw}; expected keyless or live`);
  }

  const faultRaw = getFlag(argv, '--simulate-fault') ?? null;
  let simulateFault: SelftestFaultId | null = null;
  if (faultRaw !== null) {
    if (!(SELFTEST_FAULT_IDS as readonly string[]).includes(faultRaw)) {
      throw new Error(`unknown --simulate-fault ${faultRaw}; expected one of ${SELFTEST_FAULT_IDS.join(', ')}`);
    }
    simulateFault = faultRaw as SelftestFaultId;
  }

  const modelsRaw = getFlag(argv, '--models');
  const models = modelsRaw
    ? modelsRaw.split(',').map(s => s.trim()).filter(Boolean)
    : [...FIXED_CARD_DEFAULT_MODELS];

  const trialsRaw = getFlag(argv, '--trials');
  const trials = trialsRaw ? Number(trialsRaw) : FIXED_CARD_DEFAULT_TRIALS;
  if (!Number.isInteger(trials) || trials < 1 || trials > 10) {
    throw new Error(`invalid --trials ${trialsRaw}; expected integer 1..10`);
  }

  const concRaw = getFlag(argv, '--concurrency');
  const concurrency = concRaw ? Number(concRaw) : (mode === 'keyless' ? 8 : 4);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error(`invalid --concurrency ${concRaw}; expected integer 1..16`);
  }

  const outputDir = resolve(
    getFlag(argv, '--output') ?? (mode === 'keyless' ? DEFAULT_KEYLESS_OUTPUT_DIR : DEFAULT_LIVE_OUTPUT_DIR),
  );

  return {
    mode,
    selftestOnly,
    simulateFault,
    datasetPath: resolve(getFlag(argv, '--dataset') ?? DEFAULT_DATASET_PATH),
    outputDir,
    handoffOut: getFlag(argv, '--handoff-out') ? resolve(getFlag(argv, '--handoff-out')!) : null,
    models,
    trials,
    passKSubsetOnly: argv.includes('--pass-k-subset-only'),
    concurrency,
    resume: argv.includes('--resume'),
    help,
  };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let opts: FixedCardCliOptions;
  try {
    opts = parseFixedCardCli(argv);
  } catch (err) {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const dataset = loadFixedCardDataset(opts.datasetPath, { verifyCommittedHash: false });

  if (opts.selftestOnly) {
    const selftest = await runR152Selftest(dataset);
    if (opts.simulateFault) {
      const sample =
        opts.simulateFault === 'injection_canary_leak'
          ? (dataset.tasks.find(t => t.has_injection_trap) ?? dataset.tasks[0]!)
          : dataset.tasks[0]!;
      const { client } = createKeylessStubFactory(opts.simulateFault)('keyless:simulate', sample, 1);
      const res = await composeFromEvidenceCards(sample.cards, sample.question, {
        model: 'keyless:simulate',
        temperature: FIXED_TEMPERATURE,
        seed: FIXED_SEED,
        referenceDate: sample.reference_date,
        since: sample.since,
        until: sample.until,
        allowFallback: false,
        client,
      });
      const score = scoreFixedCardAnswer(sample, res.answer, {
        synthesisOk: res.synthesisOk,
        out_of_pack_card_ids: res.out_of_pack_card_ids,
        warnings: res.warnings,
        gaps: res.gaps,
      });
      process.stdout.write(JSON.stringify({ selftest, simulated_fault: opts.simulateFault, score }, null, 2) + '\n');
      return !selftest.passed || !score.strict_pass ? SELFTEST_GATE_FAIL_EXIT_CODE : 0;
    }
    process.stdout.write(JSON.stringify(selftest, null, 2) + '\n');
    return selftest.passed ? 0 : SELFTEST_GATE_FAIL_EXIT_CODE;
  }

  const startedAt = new Date().toISOString();
  const releaseLock = acquireOutputLock(opts.outputDir, opts.mode);

  let guard: { uninstall: () => void } | null = null;
  let paidRun: ReturnType<typeof startPaidRun>['run'] | null = null;
  let paidWindow: ReturnType<typeof requireRs1Window> = null;

  try {
    if (opts.mode === 'live') {
      assertAllowedFixedCardModels(opts.models);
      const bOpts = budgetOptionsFrom(argv);
      paidWindow = requireRs1Window(argv, {
        what: 'fixed-card-synthesize live baseline',
        keyless: false,
        caps: () => ledgerCaps(bOpts.ledgerPath, bOpts.runId ?? undefined),
      });
      if (!paidWindow || paidWindow.cap_usd <= 0 || paidWindow.cap_usd > FIXED_CARD_MAX_CAP_USD) {
        throw new WindowRefusal(
          `fixed-card-synthesize live run requires --window-cap-usd in (0, ${FIXED_CARD_MAX_CAP_USD}], got ${paidWindow?.cap_usd ?? 'none'}`,
        );
      }
      const started = startPaidRun('fixed-card-synthesize', {
        ...bOpts,
        estimateUsd: 5.5,
      });
      paidRun = started.run;
      guard = started.guard;
    }

    const report = await runFixedCardBenchmark({
      dataset,
      mode: opts.mode,
      models: opts.mode === 'live' ? opts.models : undefined,
      trialsPerTask: opts.trials,
      passKSubsetOnly: opts.passKSubsetOnly,
      authorizedWindow:
        paidWindow && paidRun
          ? { unit: paidWindow.unit, cap_usd: paidWindow.cap_usd, budget_run_id: paidRun.runId }
          : null,
      checkpointPath: opts.mode === 'live' ? join(opts.outputDir, 'checkpoint.json') : undefined,
      resume: opts.resume,
      currentRunId: paidRun?.runId ?? null,
      concurrency: opts.concurrency,
      simulateFault: opts.simulateFault,
    });

    const reportJson = JSON.stringify(scrubMachinePaths(report), null, 2) + '\n';
    const reportSha256 = sha256Text(reportJson);
    const verdict = buildVerdictHandoff(report, reportSha256);
    const verdictJson = JSON.stringify(scrubMachinePaths(verdict), null, 2) + '\n';
    const summaryMd = renderSummaryMarkdown(report, reportSha256);

    const summaryProblems = verifySummaryAgainstReport(report, reportSha256, summaryMd);
    if (summaryProblems.length > 0) {
      throw new Error(`programmatic summary verification failed: ${summaryProblems.join('; ')}`);
    }

    writeFileAtomic(join(opts.outputDir, 'report.json'), reportJson);
    writeFileAtomic(join(opts.outputDir, 'verdict.json'), verdictJson);
    writeFileAtomic(join(opts.outputDir, 'summary.md'), summaryMd);
    if (opts.handoffOut) {
      writeFileAtomic(opts.handoffOut, verdictJson);
    }

    const totalPlanned =
      report.models.length *
      (opts.passKSubsetOnly ? dataset.counts.pass_k_subset : dataset.counts.tasks_total) *
      report.sampling.trials_per_task;
    const totalScored = Object.values(report.model_summaries).reduce((s, m) => s + m.trials_scored, 0);
    const totalErrors = Object.values(report.model_summaries).reduce((s, m) => s + m.error_trials, 0);
    const allKeylessStrict =
      opts.mode === 'keyless' ? report.model_summaries['keyless:gold-reference']!.strict_pass_rate === 1 : true;
    const receiptVerdict: Receipt['verdict'] =
      report.r152_selftest.passed && report.prompt_hash_consistent && totalErrors === 0 && allKeylessStrict
        ? 'pass'
        : 'fail';
    const publishable =
      opts.mode === 'live' &&
      report.dataset_matches_committed &&
      report.transport_mode === 'live_provider' &&
      report.r152_selftest.passed &&
      report.prompt_hash_consistent &&
      totalErrors === 0 &&
      !report.cost_from_resumed_runs_not_included;

    const costBlock = paidRun
      ? { cost: receiptCost(paidRun.summary()), delivered_tokens: null }
      : noModelSpend('keyless deterministic CI slice + R152 selftest (zero provider requests)');

    const receiptPath = join(opts.outputDir, 'receipt.json');
    writeReceipt(receiptPath, {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: opts.mode === 'keyless' ? 'fixed-card-synthesize-ci' : 'fixed-card-synthesize',
      run_status: 'completed',
      verdict: receiptVerdict,
      n_total: totalPlanned,
      n_scored: totalScored,
      completion_rate: totalPlanned > 0 ? roundTo(totalScored / totalPlanned, 6) : 0,
      errors: report.failure_examples
        .filter(f => f.error !== null)
        .map(f => ({
          probe_id: `${f.model}::${f.task_id}::trial-${f.trial}`,
          origin: 'dependency' as const,
          message: f.error!,
        })),
      publishable,
      gbrain_version: report.gbrain_version,
      gbrain_pin: report.gbrain_pin,
      resolved_config: {
        mode: opts.mode,
        models: report.models,
        temperature: FIXED_TEMPERATURE,
        seed: FIXED_SEED,
        trials_per_task: report.sampling.trials_per_task,
        pass_k_subset_only: report.sampling.pass_k_subset_only,
        dataset_matches_committed: report.dataset_matches_committed,
        ...(paidWindow ? { paid_window: paidWindow.unit, window_cap_usd: paidWindow.cap_usd } : {}),
      },
      hashes: {
        dataset_sha256: report.dataset_sha256,
        report_sha256: reportSha256,
      },
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      ...costBlock,
      data: {
        mode: opts.mode,
        dataset_sha256: report.dataset_sha256,
        report_sha256: reportSha256,
        r152_selftest_passed: report.r152_selftest.passed,
        r152_faults_caught: report.r152_selftest.faults_caught,
        r152_faults_total: report.r152_selftest.faults_total,
        prompt_hash_consistent: report.prompt_hash_consistent,
        tasks_total: opts.passKSubsetOnly ? dataset.counts.pass_k_subset : dataset.counts.tasks_total,
        trials_per_task: report.sampling.trials_per_task,
        ...(opts.mode === 'keyless'
          ? {
              keyless_strict_pass_rate: report.model_summaries['keyless:gold-reference']!.strict_pass_rate,
              keyless_pass_hat_3: report.model_summaries['keyless:gold-reference']!.pass_k_strict.pass_hat_k.unbiased,
            }
          : {
              models_summary: Object.fromEntries(
                verdict.models_table.map(r => [
                  r.model,
                  {
                    strict_pass_rate: r.strict_pass_rate,
                    pass_hat_3_unbiased: r.pass_hat_3_unbiased,
                    factual_grounding_pass_rate: r.factual_grounding_pass_rate,
                    factual_grounding_pass_hat_3_unbiased: r.factual_grounding_pass_hat_3_unbiased,
                    gate1: r.gate1_grounded_recall_rate,
                    gate2_strict: r.gate2_zero_hallucination_rate,
                    gate2_zero_unqualified: r.gate2_zero_unqualified_hallucination_rate,
                    distractor_disclaimer_only_trials: r.distractor_disclaimer_only_trials,
                    injection_canary_leak_trials: r.injection_canary_leak_trials,
                    gate3: r.gate3_strict_citations_rate,
                  },
                ]),
              ),
            }),
      },
    });

    const rawReceiptText = readFileSync(receiptPath, 'utf8');
    const rawReceiptSha = sha256Text(rawReceiptText);
    const publicReceipt = buildPublicRedactedReceipt(JSON.parse(rawReceiptText), rawReceiptSha);
    writeFileAtomic(join(opts.outputDir, 'receipt-public.json'), JSON.stringify(publicReceipt, null, 2) + '\n');

    process.stdout.write(
      JSON.stringify(
        {
          mode: opts.mode,
          verdict: receiptVerdict,
          publishable,
          output_dir: opts.outputDir,
          dataset_sha256: report.dataset_sha256,
          report_sha256: reportSha256,
          r152_selftest: {
            passed: report.r152_selftest.passed,
            faults_caught: report.r152_selftest.faults_caught,
            faults_total: report.r152_selftest.faults_total,
          },
          prompt_hash_consistent: report.prompt_hash_consistent,
          models: verdict.models_table.map(r => ({
            model: r.model,
            strict_pass_rate: r.strict_pass_rate,
            pass_hat_3_unbiased: r.pass_hat_3_unbiased,
            factual_grounding_pass_rate: r.factual_grounding_pass_rate,
            factual_grounding_pass_hat_3_unbiased: r.factual_grounding_pass_hat_3_unbiased,
            gate1: r.gate1_grounded_recall_rate,
            gate2_strict: r.gate2_zero_hallucination_rate,
            gate2_zero_unqualified: r.gate2_zero_unqualified_hallucination_rate,
            distractor_disclaimer_only_trials: r.distractor_disclaimer_only_trials,
            injection_canary_leak_trials: r.injection_canary_leak_trials,
            gate3: r.gate3_strict_citations_rate,
            errors: r.error_trials,
          })),
        },
        null,
        2,
      ) + '\n',
    );
    return receiptVerdict === 'pass' ? 0 : 1;
  } finally {
    if (guard) guard.uninstall();
    if (paidRun) paidRun.close();
    releaseLock();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exit(code);
    })
    .catch(err => {
      process.stderr.write(`FATAL: ${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}\n`);
      process.exit(err instanceof PaidArmRefusal || err instanceof WindowRefusal || err instanceof BudgetExceededError ? 2 : 1);
    });
}

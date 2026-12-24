/**
 * Cat 40 agent loop: one provider-neutral tool loop for every memory arm.
 *
 * The arms differ only in the tools they offer. The loop, system prompt
 * frame, turn cap, output cap and the `submit_answer` tool are shared. Calls
 * go out through `fetch`, so the paid-request guard in budget-ledger.ts
 * reserves and caps every request, retries included. A refused reservation
 * propagates instead of being recorded as a model error.
 *
 * Anthropic: Messages API, prompt caching on the system prompt, tools and the
 * latest message (what Claude Code does). Native tools such as the memory
 * tool pass through as `native_anthropic` definitions.
 * OpenAI: Responses API, automatic caching, and stateless: every request sends `store: false`, asks for encrypted
 * reasoning items and resends the whole conversation with them. It never sends `previous_response_id`, which keeps
 * responses in the account and which an organization with Zero Data Retention refuses with HTTP 400.
 * Particle (`particle-1`): Chat Completions built, parsed and classified by the provider module
 * (eval/runner/providers/openai-compatible.ts) and sent through the same retry loop. Like the OpenAI branch, it resends
 * the whole transcript each turn, so input grows with the square of the turn count; Particle caches repeated prefixes
 * implicitly. Only this branch waits a provider's
 * Retry-After (capped at 120 s), and an empty Particle balance (HTTP 402) stops the run as a budget stop.
 */
import { createHash } from 'node:crypto';
import { CHAT_PRICE_OVERRIDES, responseUsd } from '../budget-ledger.ts';
import { compatDeadlineMs } from '../metering-proxy.ts';
import { COMPAT_PROVIDERS, assertMetered, classifyCompatError, compatError, compatMayHaveBilled, compatModelRow, compatRequest, parseCompatResponse, type CompatMessage, type CompatTool, type CompatToolCall } from '../providers/openai-compatible.ts';
import { normalizeUsage } from '../q1/usage.ts';
import { normalizeFinish, normalizeUsage as receiptUsage, receipt, responseMeta, usageSourceOf, type ReceiptRequest, type UsageReceipt } from '../usage-receipt.ts';

export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface Arm {
  readonly name: string;
  /** One paragraph appended to the shared system prompt. */
  systemHint(): string;
  tools(): ToolSpec[];
  /** Changes when the tool list changes mid-run (an MCP server's tools/list_changed); the loops then resend tools(). */
  toolsVersion?(): number;
  /** Anthropic-native tool definitions used instead of a ToolSpec of the same name on Anthropic models. */
  nativeAnthropic?(): Array<{ type: string; name: string }>;
  call(name: string, args: Record<string, unknown>): Promise<string>;
  /** Names of tools that change stored knowledge. */
  writeTools(): string[];
}

export interface SubmitPayload {
  answer?: string;
  fields?: Record<string, string>;
  sources?: string[];
  notes?: string;
}

export interface ToolEvent { name: string; args: Record<string, unknown>; ms: number; chars: number; truncated: boolean; error?: string; result: string }

/** Summed over the run's model calls, normalized by eval/runner/q1/usage.ts: `input` is uncached input for every provider. */
export interface Usage { input: number; output: number; cache_read: number; cache_write: number; requests: number }

/**
 * An infrastructure failure, not the agent's: a provider 5xx or 429 after
 * backoff, or a slot, server, restore or MCP transport failure. Arms throw it
 * instead of returning the failure to the agent as text. With
 * `classifyStops` (Hard runs) it ends the session as `harness_error`, the
 * only stop kind a Hard run retries.
 */
export class HarnessError extends Error {
  constructor(message: string) { super(message); this.name = 'HarnessError'; }
}

/** A provider's non-2xx answer, after backoff for retryable statuses, or a 2xx with a non-JSON body or compat 2xx without a message (its 2xx status). Carries any billed `usage` reported on the error body so `compatMayHaveBilled` holds it against outer retries. */
export class ProviderError extends Error {
  readonly invalidEnvelope: boolean;
  constructor(
    readonly status: number,
    readonly body: string,
    readonly usage: Record<string, unknown> | null = null,
    opts?: { invalidEnvelope?: boolean },
  ) {
    super(`provider error ${status}: ${body.slice(0, 500)}`);
    this.name = 'ProviderError';
    this.invalidEnvelope = opts?.invalidEnvelope === true;
  }
}

/** A provider 400 that says the request exceeds the model's context window. */
export function isContextOverflow(e: unknown): boolean {
  return e instanceof ProviderError && e.status === 400 && /context[_ ]length|context window|prompt is too long|too many tokens|maximum context|input is too long|exceeds the context|input token count(?:\s*\(\d+\))?\s+exceeds/i.test(e.body);
}

/**
 * A provider answer that refuses the account's credit or billing rather than the request: a 400 such as Anthropic's
 * "credit balance is too low", or OpenAI's 429 `insufficient_quota` (still failing after the retries, as every 429 is).
 */
export function isBillingRefusal(e: unknown): boolean {
  if (!(e instanceof ProviderError)) return false;
  return e.status === 400 ? /credit balance|billing|insufficient[_ ]quota|purchase credits/i.test(e.body) : e.status === 429 && /insufficient[_ ]quota/i.test(e.body);
}

export interface AgentRun {
  model: string;
  final: SubmitPayload | null;
  /** All submit_answer payloads received during the run, in call order (retained so duplicate calls cannot silently overwrite `final`). */
  submissions?: SubmitPayload[];
  /** `context_overflow` and `harness_error` occur only with `classifyStops` (Hard runs); v1 runs record them as `error`. */
  stop: 'submitted' | 'turn_cap' | 'no_tool_call' | 'error' | 'context_overflow' | 'harness_error';
  error?: string;
  turns: number;
  tools: ToolEvent[];
  usage: Usage;
  usd: number;
  ms: number;
  model_ms: number;
  tool_ms: number;
  /** Final assistant text when the model ended without submitting. */
  text?: string;
  /** Particle runs only: turns with at least one tool call whose arguments were not a JSON object (run with `{}`). */
  unparseable_tool_turns?: number;
  /**
   * `classifyStops` only, on stop `error`, or on stop `harness_error` from a 429 that refuses billing (`isBillingRefusal`): the
   * status of the provider answer that ended the run and whether it refused the account's credit or billing. Absent when
   * no provider answer ended it (a network failure, an unreadable body).
   */
  provider_error?: { status: number; billing: boolean };
  /**
   * Particle runs only: the run ended on a turn that timed out, lost its connection after it went out, or was answered
   * 2xx without a message (`compatMayHaveBilled`). Particle may have billed that turn, so a caller never runs the
   * question again.
   */
  timed_out?: true;
  /** Anthropic and OpenAI runs: each distinct model id the provider said served a turn (the response's `model`), in order. */
  served_models?: string[];
  /** Per-step wire-prefix SHA-256 and normalized usage records when `conversation`, `beforeModelRequest`, or `onStep` is set. */
  steps?: LoopStepRecord[];
  /** Updated multi-turn conversation state when `cfg.conversation` is supplied. */
  conversation?: LoopConversationState;
  /** `cfg.dropStaleThinking` runs: how many earlier thinking blocks Anthropic dropped, added up over the run's requests. */
  dropped_thinking?: number;
  /** True when any Anthropic response or billed retry attempt in this run lacked a finite non-negative input_tokens field. */
  incomplete_usage?: true;
}

export interface LoopTranscriptMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  [key: string]: unknown;
}

export interface LoopConversationState {
  anthropic?: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }>;
  openai?: unknown[];
  compat?: CompatMessage[];
  transcript?: LoopTranscriptMessage[];
}

export interface ModelRequestHookContext {
  provider: 'anthropic' | 'openai' | 'particle' | 'gemini';
  model: string;
  step: number;
  payload: Record<string, unknown>;
  transcript: LoopTranscriptMessage[];
}

export interface ModelRequestHookResult {
  payload?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface LoopStepRecord {
  step: number;
  provider: 'anthropic' | 'openai' | 'particle' | 'gemini';
  prefix_sha256: string;
  tools_sha256: string;
  system_sha256: string;
  usage: {
    uncached_input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    total_input: number;
    /** Anthropic steps only: true iff raw usage carried a finite non-negative input_tokens field before normalizeUsage defaulted absent fields to 0. */
    input_tokens_present?: boolean;
  } | null;
  usd: number;
  meta?: Record<string, unknown>;
}

export const SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit your final answer. Call this exactly once, when you are done.',
  input_schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'The answer value only (a name, date, number, term or code), no explanation. Use NOT_ACCESSIBLE if the information is not available to the person you work for, UNKNOWN if the knowledge base does not contain it.' },
      fields: { type: 'object', description: 'For multi-part requests: one key per requested item, each a value only.', additionalProperties: { type: 'string' } },
      sources: { type: 'array', items: { type: 'string' }, description: 'Ids or paths of the documents you relied on.' },
      notes: { type: 'string', description: 'Optional brief explanation, caveats or conflicts you noticed.' },
    },
    required: ['sources'],
  },
};

export interface LoopConfig {
  model: string;
  system: string;
  user: string;
  arm: Arm;
  maxTurns?: number;
  /** Per-tool-result character cap; null or omitted passes every result through unmodified. */
  maxToolChars?: number | null;
  /** Output allowance per model call. */
  maxOutputTokens?: number;
  /** Optional explicit env map for API keys and provider base URLs (defaults to process.env). */
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Test hook: replace the provider with a scripted model. */
  scripted?: ScriptedModel;
  /**
   * Hard runs: split failures into `context_overflow` (a provider context-length 400), `harness_error`
   * (HarnessError from an arm, or a provider 5xx/429 after backoff) and `error` (anything else, such as a
   * malformed tool call the provider rejects). Off, every failure is `error`, as v1 records it.
   */
  classifyStops?: boolean;
  /** The answer tool; default `SUBMIT_TOOL`. It must be named `submit_answer`. */
  submitTool?: ToolSpec;
  /**
   * Reasoning effort: Anthropic `output_config.effort` (as memory-qa/qa-v2.ts sends it) and, on the OpenAI Responses API
   * this loop calls, `reasoning.effort` (the Responses form of Chat Completions' `reasoning_effort`). Absent, nothing is
   * added, so Cat 40's requests stay byte-identical. Particle always sends `reasoning_effort`: this value, else `high`.
   */
  effort?: string;
  /** Called once per provider attempt, retries included, with the parsed response or the error (for usage receipts). */
  onAttempt?: (a: ProviderAttempt) => void;
  /**
   * Opt-in shared prefix string for cross-question prompt caching (for example, a world id or system+world prefix).
   * When set, prompt_cache_key hashes model + system + promptCachePrefix ONLY (excluding per-question user text)
   * on both OpenAI Responses and OpenAI-compatible providers that support prompt_cache_key.
   */
  promptCachePrefix?: string;
  /**
   * Opt-in symmetric wrap-up turn: when maxTurns ends without submit_answer, run one extra turn with all tools still
   * declared (preserving prompt cache prefix) and tool_choice: 'auto' across every provider, programmatically rejecting
   * any non-submit_answer tool call with an immediate reminder to call submit_answer.
   */
  wrapUpTurn?: boolean;
  /** Opt-in per-tool-call observer receiving turn and parallel batch metadata. */
  onToolEvent?: (ev: ToolCallEvent) => void;
  /** True when a custom fetchImpl (such as keyedFetch after stripKeys) injects the provider's bearer key. */
  compatKeyInjected?: boolean;
  /** Opt-in pre-send context headroom trimming and single reactive 400 recovery on compat loops; default false to preserve cross-family whole-result parity. */
  compactContext?: boolean;
  /** Override the model's context window limit (tokens) for compat pre-send trimming; defaults to the model row's context_tokens. */
  compatContextTokens?: number;
  /** Opt-in multi-turn session continuity: prior conversation state carried from an earlier runAgent call. */
  conversation?: LoopConversationState;
  /**
   * Anthropic only: sends `prefix_mismatch_behavior: "drop_block"` with adaptive thinking, as OpenClaw does on direct API-key
   * requests. Opus 5.6 otherwise answers 400 when text ahead of an earlier thinking block changed, which gbrain's per-turn
   * pointers do on every request after the one that carried them, or when the tool list changed, as after `request_tools`.
   */
  dropStaleThinking?: boolean;
  /** Opt-in per-step wire-payload hook invoked right before each model request (including scripted runs). */
  beforeModelRequest?: (ctx: ModelRequestHookContext) => Promise<ModelRequestHookResult | void> | ModelRequestHookResult | void;
  /** Opt-in per-step observer receiving wire [tools, system] SHA-256 hashes and normalized provider usage. */
  onStep?: (step: LoopStepRecord) => void;
  /** Opt-in observer called with partial run state right before fail-closed errors (such as BudgetExceededError) rethrow. */
  onAbort?: (partialRun: AgentRun, error: unknown) => void;
}

export interface ToolCallEvent extends ToolEvent {
  turn: number;
  batch_index: number;
  batch_size: number;
  submitted?: boolean;
}

export interface ProviderAttempt {
  status: 'ok' | 'error';
  /** The parsed response; on a Particle 2xx without `choices[0].message` (an error attempt), the body, for its usage. */
  response: Record<string, unknown> | null;
  error: string | null;
  ms: number;
  /** The loop's turn, 1-based, when the attempt came from runAgent. */
  turn?: number;
  /** What the request sent that changes the answer (effort, output limit, sampling), when the attempt came from runAgent. */
  request?: ReceiptRequest;
  /** Particle only: the provider's Retry-After as milliseconds, capped at 120 s; the next attempt waits at least this and at least the backoff. Null when it sent none. */
  retry_after_ms?: number | null;
}

/** A scripted model returns the next tool call (or a final submit) given the transcript so far. */
export type ScriptedModel = (history: Array<{ name: string; args: Record<string, unknown>; result: string }>) => { name: string; args: Record<string, unknown> };

export const DEFAULT_MAX_TURNS = 16;
/** Sent once when a model stops without calling a tool; harnesses enforce structured output the same way. */
export const NUDGE = 'Please call submit_answer now with your final answer.';
export const WRAP_UP_PROMPT = 'Turn limit reached. Call submit_answer now with your best grounded answer based on the evidence you have gathered. Any other tool call will be rejected.';
export const WRAP_UP_REJECT_MSG = 'Wrap-up turn: non-submit tools are disabled. Call submit_answer now with your final answer.';
/** Explicit symbol marker for runner errors that must abort runAgent fail-closed instead of being swallowed as normal turn stops. */
export const FAIL_CLOSED_ERROR = Symbol.for('gbrain-evals.loop.failClosed');
const UNSUBMITTED_TURN_CLOSE = 'Turn closed without submission.';

/** Safety margin below a compat model's context_tokens before pre-send trimming fires (matches Gemini's 64K headroom). */
export const COMPAT_CONTEXT_HEADROOM_TOKENS = 65_536;
/** Additional runway freed when pre-send trimming fires so subsequent turns keep prefix caching instead of trimming every turn. */
export const COMPAT_CONTEXT_TRIM_RUNWAY_TOKENS = 131_072;
export const OMITTED_TOOL_RESULT = '[earlier tool output omitted to stay within model context window; re-query if needed]';
export const TRUNCATED_TOOL_SUFFIX = '\n…[truncated to stay within model context window]';
const OMITTED_ASSISTANT_TEXT = '[earlier assistant text omitted to stay within model context window]';
const COMPAT_MIN_TOKEN_SCALE = 0.72;

/** Conservative input-token estimate for a compat transcript (bytes/3, matching budget-ledger.ts) scaled by observed prompt_tokens. */
export function estimateCompatInputTokens(messages: readonly CompatMessage[], tools: readonly CompatTool[], tokenScale = 1): number {
  let bytes = tools.length ? Buffer.byteLength(JSON.stringify(tools)) : 0;
  for (const m of messages) {
    bytes += 16;
    if (typeof m.content === 'string') bytes += Buffer.byteLength(m.content);
    if (m.tool_calls?.length) bytes += Buffer.byteLength(JSON.stringify(m.tool_calls));
    if (m.tool_call_id) bytes += Buffer.byteLength(m.tool_call_id);
  }
  const base = Math.ceil(bytes / 3) + 16;
  return Math.ceil(base * Math.max(COMPAT_MIN_TOKEN_SCALE, tokenScale));
}

function sliceUtf8Bytes(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s) <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return s.slice(0, lo);
}

/**
 * Compact a compat transcript in-place when estimated input tokens approach `contextTokens`, preserving the system
 * prompt, user prompt, assistant tool-call turns (including Gemini `extra_content` thought signatures), and every
 * `role: 'tool'` `tool_call_id` pairing. Does nothing when already within `safeLimit`.
 */
export function trimCompatMessagesToBudget(
  messages: CompatMessage[],
  tools: readonly CompatTool[],
  contextTokens: number,
  opts: { headroomTokens?: number; runwayTokens?: number; tokenScale?: number; onToolMutate?: (index: number, newContent: string) => void } = {},
): { trimmed: boolean; omittedTools: number; truncatedTools: number; estimatedTokens: number; safeLimit: number } {
  const tokenScale = Math.max(COMPAT_MIN_TOKEN_SCALE, opts.tokenScale ?? 1);
  const headroom = Math.min(opts.headroomTokens ?? COMPAT_CONTEXT_HEADROOM_TOKENS, Math.floor(contextTokens * 0.1));
  const safeLimit = Math.max(1, contextTokens - headroom);
  const runway = Math.min(opts.runwayTokens ?? COMPAT_CONTEXT_TRIM_RUNWAY_TOKENS, Math.floor(safeLimit * 0.15));
  const trimTarget = Math.max(1, safeLimit - runway);

  let est = estimateCompatInputTokens(messages, tools, tokenScale);
  if (est <= safeLimit) return { trimmed: false, omittedTools: 0, truncatedTools: 0, estimatedTokens: est, safeLimit };

  let omittedTools = 0;
  let truncatedTools = 0;
  let trimmedAssistant = false;
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') { lastAssistantIdx = i; break; }
  }

  const omittedBytes = Buffer.byteLength(OMITTED_TOOL_RESULT);
  for (let i = 0; i < lastAssistantIdx; i++) {
    const m = messages[i]!;
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    if (m.content === OMITTED_TOOL_RESULT || Buffer.byteLength(m.content) <= omittedBytes) continue;
    messages[i] = { ...m, content: OMITTED_TOOL_RESULT };
    opts.onToolMutate?.(i, OMITTED_TOOL_RESULT);
    omittedTools++;
    est = estimateCompatInputTokens(messages, tools, tokenScale);
    if (est <= trimTarget) break;
  }

  const suffixBytes = Buffer.byteLength(TRUNCATED_TOOL_SUFFIX);
  while (est > safeLimit) {
    let bestIdx = -1;
    let bestBytes = omittedBytes;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== 'tool' || typeof m.content !== 'string' || m.content === OMITTED_TOOL_RESULT) continue;
      const b = Buffer.byteLength(m.content);
      if (b > bestBytes) { bestBytes = b; bestIdx = i; }
    }
    if (bestIdx === -1) break;
    const target = messages[bestIdx]!;
    const excessBytes = Math.ceil(((est - safeLimit) * 3) / tokenScale) + suffixBytes + 64;
    const keepBytes = bestBytes - excessBytes;
    if (keepBytes <= omittedBytes) {
      messages[bestIdx] = { ...target, content: OMITTED_TOOL_RESULT };
      opts.onToolMutate?.(bestIdx, OMITTED_TOOL_RESULT);
      omittedTools++;
    } else {
      const nextContent = `${sliceUtf8Bytes(target.content!, keepBytes)}${TRUNCATED_TOOL_SUFFIX}`;
      if (Buffer.byteLength(nextContent) >= bestBytes) {
        messages[bestIdx] = { ...target, content: OMITTED_TOOL_RESULT };
        opts.onToolMutate?.(bestIdx, OMITTED_TOOL_RESULT);
        omittedTools++;
      } else {
        messages[bestIdx] = { ...target, content: nextContent };
        opts.onToolMutate?.(bestIdx, nextContent);
        truncatedTools++;
      }
    }
    est = estimateCompatInputTokens(messages, tools, tokenScale);
  }

  if (est > safeLimit) {
    const omittedAssistBytes = Buffer.byteLength(OMITTED_ASSISTANT_TEXT);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role !== 'assistant' || typeof m.content !== 'string') continue;
      if (m.content === OMITTED_ASSISTANT_TEXT || Buffer.byteLength(m.content) <= omittedAssistBytes) continue;
      messages[i] = { ...m, content: OMITTED_ASSISTANT_TEXT };
      trimmedAssistant = true;
      est = estimateCompatInputTokens(messages, tools, tokenScale);
      if (est <= safeLimit) break;
    }
  }

  return { trimmed: omittedTools > 0 || truncatedTools > 0 || trimmedAssistant, omittedTools, truncatedTools, estimatedTokens: est, safeLimit };
}

export function parseReportedInputTokens(body: string): number | null {
  const m = body.match(/input token count:\s*(\d+)/i)
    ?? body.match(/input token count\s*\((\d+)\)/i)
    ?? body.match(/(?:prompt|input)\s+tokens?[:\s]+(\d+)/i)
    ?? body.match(/\((\d+)\s*>\s*\d+\)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Effective output token limit enforcing Math.max(8192, provider.output_floor) across all four providers. */
export function effectiveMaxOutputTokens(model: string, requested?: number): number {
  const p = provider(model);
  const base = Math.max(requested ?? 8192, 8192);
  if (p === 'particle' || p === 'gemini') {
    const floor = compatModelRow(p, model)?.row.output_floor ?? 16_000;
    return Math.max(base, floor);
  }
  if (p === 'anthropic') return Math.max(base, 4096);
  return base;
}

/** Shared-prefix-only prompt_cache_key when cfg.promptCachePrefix is set; null otherwise. */
export function sharedPromptCacheKey(model: string, system: string, sharedPrefix: string): string {
  return createHash('sha256').update(`cat40\u0000${model}\u0000${system}\u0000${sharedPrefix}`).digest('hex').slice(0, 32);
}

export function provider(model: string): 'anthropic' | 'openai' | 'particle' | 'gemini' {
  if (model.startsWith('claude')) return 'anthropic';
  if (model.startsWith('gpt') || /^o\d/.test(model)) return 'openai';
  if (model.startsWith('particle-')) return 'particle';
  if (model.startsWith('gemini-')) return 'gemini';
  throw new Error(`no provider for model ${model}`);
}

/**
 * Summed usage at the short-prompt list rates (estimates, totals). A run's own cost is AgentRun.usd, priced per request as
 * the budget ledger settles it, long prompts included. Cache writes on a model with no write rate are refused.
 */
export function priceUsage(model: string, u: Omit<Usage, 'requests'> & { requests?: number }): number {
  const p = CHAT_PRICE_OVERRIDES[`${provider(model)}:${model}`];
  if (!p) throw new Error(`no verified price for ${model}; add it to CHAT_PRICE_OVERRIDES`);
  if (u.cache_write > 0 && p.cache_write === undefined) throw new Error(`no verified cache-write rate for ${model}; add it to CHAT_PRICE_OVERRIDES before pricing its cache writes`);
  return (u.input * p.input + u.cache_read * (p.cache_read ?? p.input) + u.cache_write * (p.cache_write ?? 0) + u.output * p.output) / 1e6;
}

function cap(text: string, max: number | null): { text: string; truncated: boolean } {
  if (max === null || text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n…[truncated: ${text.length - max} more characters]`, truncated: true };
}

export const RETRYABLE_STATUS = [429, 500, 502, 503, 504, 529];

/** A provider 5xx or 429 is a harness error (the preregistrations' definition). Anthropic and OpenAI requests retry every one a resend can fix, so every 5xx but 501 and 505; Particle retries only the listed statuses its provider module proves safe to resend. */
export const isProviderFailure = (status: number) => status === 429 || (status >= 500 && status <= 599);
const resendable = (status: number) => isProviderFailure(status) && status !== 501 && status !== 505;

function hasPositiveUsage(usage: unknown): usage is Record<string, unknown> {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
  return Object.values(usage as Record<string, unknown>).some(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

function parseUsageErrorBody(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && hasPositiveUsage((parsed as Record<string, unknown>).usage)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Up to 6 attempts with exponential backoff on retryable statuses. Every attempt is recorded, a network or body-read
 * failure included, before it propagates. `compat` names an OpenAI-compatible provider (Particle): its errors are
 * classified by the provider module, a retry waits at least the Retry-After it sends (capped at 120 s) and never less
 * than the backoff (and not after the last attempt), a credit or proxy 402 throws the budget stop after its attempt is
 * recorded, and a 2xx that is not JSON or has no `choices[0].message` is recorded and thrown as a ProviderError with
 * its 2xx status, never sent again, because the provider answered it and may have billed it (issue #280). A `compat`
 * request is sent with `compatDeadlineMs` instead of Bun's 300-second fetch timeout, and a 504 (a gateway's or the lease
 * proxy's timeout, which the provider may have billed) is never sent again (issue #253). Without `compat` (Anthropic,
 * OpenAI) requests, retries and waits are as they always were, and a 2xx that is not JSON still throws, after its
 * attempt is recorded.
 */
async function postJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: unknown, onAttempt?: (a: ProviderAttempt) => void, compat?: string): Promise<Record<string, unknown>> {
  let last: ProviderError | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const t = Date.now();
    let res: Response;
    try { res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), ...(compat ? { timeout: false, signal: AbortSignal.timeout(compatDeadlineMs(url)) } : {}) } as RequestInit); }
    catch (e) {
      onAttempt?.({ status: 'error', response: null, error: `network: ${(e as Error).message.slice(0, 500)}`, ms: Date.now() - t, ...(compat ? { retry_after_ms: null } : {}) });
      throw e;
    }
    let text: string;
    try { text = await res.text(); }
    catch (e) {
      onAttempt?.({ status: 'error', response: null, error: `network: reading the ${res.status} body failed: ${(e as Error).message.slice(0, 500)}`, ms: Date.now() - t, ...(compat ? { retry_after_ms: null } : {}) });
      throw e;
    }
    if (res.ok) {
      let json: Record<string, unknown> | null = null;
      let parsed = true;
      try { json = JSON.parse(text) as Record<string, unknown>; }
      catch {
        if (!compat) {
          const msg = `${res.status} with a body that is not JSON: ${text.slice(0, 300)}`;
          onAttempt?.({ status: 'error', response: null, error: msg, ms: Date.now() - t });
          throw new ProviderError(res.status, msg, null, { invalidEnvelope: true });
        }
        parsed = false;
      }
      const choices = (json?.choices ?? undefined) as Array<{ message?: unknown }> | undefined;
      if (!compat || (Array.isArray(choices) && choices[0]?.message)) {
        onAttempt?.({ status: 'ok', response: json, error: null, ms: Date.now() - t });
        return json!;
      }
      const okUsage = json?.usage && typeof json.usage === 'object' && !Array.isArray(json.usage) ? json.usage as Record<string, unknown> : null;
      const answered = new ProviderError(
        res.status,
        `${compat} answered ${res.status} ${parsed ? 'without choices[0].message' : 'with a body that is not JSON'}: ${text.slice(0, 300)}`,
        okUsage,
        { invalidEnvelope: !parsed },
      );
      onAttempt?.({ status: 'error', response: json, error: answered.message, ms: Date.now() - t, retry_after_ms: null });
      throw answered;
    }
    const errResponse = parseUsageErrorBody(text);
    const errUsage = errResponse?.usage && typeof errResponse.usage === 'object' && !Array.isArray(errResponse.usage)
      ? errResponse.usage as Record<string, unknown> : null;
    last = new ProviderError(res.status, text, errUsage);
    const info = compat ? classifyCompatError(compat, res.status, text, res.headers) : null;
    onAttempt?.({ status: 'error', response: errResponse, error: `${res.status}: ${text.slice(0, 500)}`, ms: Date.now() - t, ...(info ? { retry_after_ms: info.retryAfterMs } : {}) });
    if (info?.kind === 'credit_exhausted' || info?.kind === 'proxy_budget') throw compatError(info);
    if (compat && errResponse) break;
    if (!(compat ? RETRYABLE_STATUS.includes(res.status) : resendable(res.status)) || (compat && (attempt === 5 || res.status === 504))) break;
    await new Promise(r => setTimeout(r, Math.max(info?.retryAfterMs ?? 0, Math.min(60_000, 2000 * 2 ** attempt) + Math.random() * 1000)));
  }
  throw last!;
}

export async function runAgent(cfg: LoopConfig): Promise<AgentRun> {
  const t0 = Date.now();
  const maxTurns = cfg.maxTurns ?? DEFAULT_MAX_TURNS;
  const maxChars = cfg.maxToolChars ?? null;
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const run: AgentRun = { model: cfg.model, final: null, stop: 'turn_cap', turns: 0, tools: [], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 }, usd: 0, ms: 0, model_ms: 0, tool_ms: 0 };
  const submitTool = cfg.submitTool ?? SUBMIT_TOOL;
  if (submitTool.name !== SUBMIT_TOOL.name) throw new Error(`submitTool must be named ${SUBMIT_TOOL.name}`);
  const specs = (): ToolSpec[] => [...cfg.arm.tools(), submitTool];

  const execute: Exec = async (name, args, ctx) => {
    const turn = ctx?.turn ?? run.turns;
    const batch_index = ctx?.batchIndex ?? 0;
    const batch_size = ctx?.batchSize ?? 1;
    if (ctx?.wrapUp && name !== 'submit_answer') {
      const ev: ToolEvent = { name, args, ms: 0, chars: WRAP_UP_REJECT_MSG.length, truncated: false, error: 'wrap_up_rejected', result: WRAP_UP_REJECT_MSG };
      run.tools.push(ev);
      cfg.onToolEvent?.({ ...ev, turn, batch_index, batch_size, submitted: false });
      return { text: WRAP_UP_REJECT_MSG, submitted: false };
    }
    if (name === 'submit_answer') {
      const safeArgs: Record<string, unknown> = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      const payload = safeArgs as SubmitPayload;
      const subs = (run.submissions ??= []);
      subs.push(payload);
      if (subs.length === 1) {
        run.final = payload;
        cfg.onToolEvent?.({ name, args: safeArgs, ms: 0, chars: 17, truncated: false, result: 'Answer submitted.', turn, batch_index, batch_size, submitted: true });
        return { text: 'Answer submitted.', submitted: true };
      }
      const dupMsg = 'Error: duplicate submit_answer ignored; submit_answer may be called only once.';
      const ev: ToolEvent = { name, args: safeArgs, ms: 0, chars: dupMsg.length, truncated: false, error: 'duplicate_submit', result: dupMsg };
      run.tools.push(ev);
      cfg.onToolEvent?.({ ...ev, turn, batch_index, batch_size, submitted: false });
      return { text: dupMsg, submitted: false };
    }
    const s = Date.now();
    let result: string;
    let error: string | undefined;
    try { result = await cfg.arm.call(name, args); }
    catch (e) {
      if (cfg.classifyStops && e instanceof HarnessError) throw e;
      error = (e as Error).message; result = `Error: ${error}`;
    }
    const ms = Date.now() - s;
    run.tool_ms += ms;
    const capped = cap(result, maxChars);
    const ev: ToolEvent = { name, args, ms, chars: result.length, truncated: capped.truncated, error, result: capped.text };
    run.tools.push(ev);
    cfg.onToolEvent?.({ ...ev, turn, batch_index, batch_size, submitted: false });
    return { text: capped.text, submitted: false };
  };

  try {
    if (cfg.scripted) {
      const history: Array<{ name: string; args: Record<string, unknown>; result: string }> = [];
      const trackSteps = Boolean(cfg.beforeModelRequest || cfg.onStep || cfg.conversation);
      const prov = trackSteps ? provider(cfg.model) : 'anthropic';
      const transcript: LoopTranscriptMessage[] = cfg.conversation?.transcript ? [...cfg.conversation.transcript] : [];
      const anthMsgs: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> =
        cfg.conversation?.anthropic ? structuredClone(cfg.conversation.anthropic) : [];
      if (trackSteps) {
        if (anthMsgs.at(-1)?.role === 'user') {
          anthMsgs.push({ role: 'assistant', content: [{ type: 'text', text: UNSUBMITTED_TURN_CLOSE }] });
          transcript.push({ role: 'assistant', content: UNSUBMITTED_TURN_CLOSE });
        }
        transcript.push({ role: 'user', content: cfg.user });
        anthMsgs.push({ role: 'user', content: [{ type: 'text', text: cfg.user }] });
      }
      if (cfg.conversation !== undefined) run.conversation = { anthropic: anthMsgs, transcript };
      const runScriptedStep = async (wrapUp: boolean) => {
        if (trackSteps) {
          for (const m of anthMsgs) for (const c of m.content) delete c.cache_control;
          const last = anthMsgs[anthMsgs.length - 1]!.content;
          last[last.length - 1]!.cache_control = { type: 'ephemeral' };
          const tools = specs().map(s => ({ name: s.name, description: s.description, input_schema: s.input_schema })) as Array<Record<string, unknown>>;
          if (tools.length) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: 'ephemeral' } };
          const rawPayload: Record<string, unknown> = prov === 'anthropic'
            ? {
                model: cfg.model,
                max_tokens: cfg.maxOutputTokens ?? 8192,
                system: [{ type: 'text', text: cfg.system, cache_control: { type: 'ephemeral' } }],
                tools,
                messages: anthMsgs.map(m => ({ role: m.role, content: m.content.map(c => ({ ...c })) })),
              }
            : {
                model: cfg.model,
                tools: specs().map(s => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.input_schema } })),
                messages: [{ role: 'system', content: cfg.system }, ...transcript.map(m => ({ role: m.role, content: m.content }))],
              };
          const prepared = await applyBeforeModelRequest(prov, cfg, run.turns, rawPayload, transcript);
          recordStep(cfg, run, run.turns, prov, prepared.hashes, prepared.meta, null);
        }
        const next = cfg.scripted!(history);
        const r = await execute(next.name, next.args, { turn: run.turns, batchIndex: 0, batchSize: 1, ...(wrapUp ? { wrapUp: true } : {}) });
        history.push({ ...next, result: r.text });
        if (trackSteps) {
          const callId = `scripted_${run.turns}`;
          anthMsgs.push({ role: 'assistant', content: [{ type: 'tool_use', id: callId, name: next.name, input: next.args }] });
          anthMsgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: r.text }] });
          transcript.push({ role: 'assistant', content: `[tool_use ${next.name}] ${JSON.stringify(next.args)}` });
          transcript.push({ role: 'tool', name: next.name, content: r.text });
          if (r.submitted) {
            anthMsgs.push({ role: 'assistant', content: [{ type: 'text', text: 'Answer recorded.' }] });
            transcript.push({ role: 'assistant', content: 'Answer recorded.' });
          }
        }
        return r.submitted;
      };
      for (let turn = 0; turn < maxTurns; turn++) {
        run.turns++;
        if (await runScriptedStep(false)) { run.stop = 'submitted'; break; }
      }
      if (cfg.wrapUpTurn && run.stop !== 'submitted') {
        for (let w = 0; w < 2; w++) {
          run.turns++;
          if (await runScriptedStep(true)) { run.stop = 'submitted'; break; }
        }
      }
      if (cfg.conversation !== undefined) run.conversation = { anthropic: anthMsgs, transcript };
    } else if (provider(cfg.model) === 'anthropic') {
      await anthropicLoop(cfg, run, specs, execute, maxTurns, fetchImpl);
    } else if (provider(cfg.model) === 'particle' || provider(cfg.model) === 'gemini') {
      await compatLoop(provider(cfg.model) as 'particle' | 'gemini', cfg, run, specs, execute, maxTurns, fetchImpl);
    } else {
      await openaiLoop(cfg, run, specs, execute, maxTurns, fetchImpl);
    }
  } catch (e) {
    if ((e as Error).name === 'BudgetExceededError' || Boolean(e && typeof e === 'object' && (e as Record<symbol, unknown>)[FAIL_CLOSED_ERROR] === true)) {
      run.stop = 'error';
      run.error = (e as Error).message;
      run.ms = Date.now() - t0;
      cfg.onAbort?.(run, e);
      throw e;
    }
    run.stop = !cfg.classifyStops ? 'error'
      : isContextOverflow(e) ? 'context_overflow'
      : e instanceof HarnessError || (e instanceof ProviderError && (isProviderFailure(e.status) || e.invalidEnvelope)) ? 'harness_error'
      : 'error';
    run.error = (e as Error).message;
    if (cfg.classifyStops && e instanceof ProviderError && (run.stop === 'error' || isBillingRefusal(e))) run.provider_error = { status: e.status, billing: isBillingRefusal(e) };
  }
  run.ms = Date.now() - t0;
  return run;
}

/** Add one response's usage to the run, and its cost as the budget ledger settles it: long prompts and cache writes at their own rates. */
function addServed(run: AgentRun, model: unknown) {
  if (typeof model === 'string' && !(run.served_models ??= []).includes(model)) run.served_models.push(model);
}

function addUsage(run: AgentRun, usage: unknown): { usage: NonNullable<LoopStepRecord['usage']>; usd: number } {
  const p = provider(run.model);
  const raw = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage as Record<string, unknown> : null;
  const isNonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const inputTokensPresent = p === 'anthropic'
    ? (raw !== null && isNonNegNum(raw.input_tokens))
    : undefined;
  const nonAnthropicInputPresent = p === 'anthropic' || (raw !== null && (isNonNegNum(raw.prompt_tokens) || isNonNegNum(raw.input_tokens)));
  const outputTokensPresent = raw !== null && (
    p === 'anthropic'
      ? isNonNegNum(raw.output_tokens)
      : (isNonNegNum(raw.completion_tokens) || isNonNegNum(raw.output_tokens)
        || (isNonNegNum(raw.total_tokens) && isNonNegNum(raw.prompt_tokens) && raw.total_tokens >= raw.prompt_tokens))
  );
  if (inputTokensPresent === false || !nonAnthropicInputPresent || !outputTokensPresent) run.incomplete_usage = true;
  const u = normalizeUsage(p === 'anthropic' ? 'anthropic' : 'openai', raw ?? undefined);
  const output = p === 'gemini' && raw !== null && typeof raw.total_tokens === 'number' && typeof raw.prompt_tokens === 'number'
    ? Math.max(u.output, raw.total_tokens - raw.prompt_tokens) : u.output;
  const usd = responseUsd(p, run.model, { usage }) ?? 0;
  run.usage.input += u.uncached_input; run.usage.output += output;
  run.usage.cache_read += u.cache_read; run.usage.cache_write += u.cache_write;
  run.usage.requests++;
  run.usd += usd;
  return {
    usage: {
      uncached_input: u.uncached_input,
      cache_read: u.cache_read,
      cache_write: u.cache_write,
      output,
      total_input: u.total_input,
      ...(inputTokensPresent !== undefined ? { input_tokens_present: inputTokensPresent } : {}),
    },
    usd,
  };
}

const sha256Json = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** Hash the actual wire-request [tools, system] bytes for prompt-cache prefix invariance verification. */
export function hashWirePrefix(prov: 'anthropic' | 'openai' | 'particle' | 'gemini', payload: Record<string, unknown>): { prefix_sha256: string; tools_sha256: string; system_sha256: string } {
  const tools = payload.tools ?? null;
  const system = prov === 'anthropic'
    ? (payload.system ?? null)
    : prov === 'openai'
      ? (payload.instructions ?? null)
      : Array.isArray(payload.messages)
        ? (payload.messages as Array<{ role?: string; content?: unknown }>).filter(m => m.role === 'system').map(m => m.content)
        : null;
  return {
    prefix_sha256: sha256Json([tools, system]),
    tools_sha256: sha256Json(tools),
    system_sha256: sha256Json(system),
  };
}

async function applyBeforeModelRequest(
  prov: 'anthropic' | 'openai' | 'particle' | 'gemini',
  cfg: LoopConfig,
  step: number,
  rawPayload: Record<string, unknown>,
  transcript: LoopTranscriptMessage[],
): Promise<{ payload: Record<string, unknown>; hashes: ReturnType<typeof hashWirePrefix>; meta?: Record<string, unknown> }> {
  const res = cfg.beforeModelRequest
    ? await cfg.beforeModelRequest({ provider: prov, model: cfg.model, step, payload: rawPayload, transcript: transcript.slice() })
    : undefined;
  const payload = res?.payload ?? rawPayload;
  return { payload, hashes: hashWirePrefix(prov, payload), meta: res?.meta };
}

function recordStep(
  cfg: LoopConfig,
  run: AgentRun,
  step: number,
  prov: 'anthropic' | 'openai' | 'particle' | 'gemini',
  hashes: ReturnType<typeof hashWirePrefix>,
  meta: Record<string, unknown> | undefined,
  usageOut: { usage: NonNullable<LoopStepRecord['usage']>; usd: number } | null,
) {
  const rec: LoopStepRecord = {
    step,
    provider: prov,
    ...hashes,
    usage: usageOut ? usageOut.usage : null,
    usd: usageOut ? usageOut.usd : 0,
    ...(meta !== undefined ? { meta } : {}),
  };
  (run.steps ??= []).push(rec);
  cfg.onStep?.(rec);
}

type ExecCtx = { turn?: number; batchIndex?: number; batchSize?: number; wrapUp?: boolean };
type Exec = (name: string, args: Record<string, unknown>, ctx?: ExecCtx) => Promise<{ text: string; submitted: boolean }>;

/** cfg.onAttempt with billed non-2xx usage accounting and the loop's turn and sent request attached to every attempt. */
function attemptHook(cfg: LoopConfig, run: AgentRun, request: () => ReceiptRequest): (a: ProviderAttempt) => void {
  return a => {
    if (a.status === 'error' && hasPositiveUsage(a.response?.usage)) {
      addUsage(run, a.response.usage);
    }
    cfg.onAttempt?.({ ...a, turn: run.turns, request: request() });
  };
}

/** What an Anthropic or OpenAI request sent: the effort exactly as passed (these providers run the level they are sent) and the output limit. */
const sentRequest = (effort: string | undefined, field: string, limit: number): ReceiptRequest =>
  ({ effort_sent: effort ?? null, effort_effective: effort ?? null, output_limit_field: field, output_limit: limit, temperature_sent: null, seed_sent: null });

/** Rebuilds the provider tool list when the arm's tools changed since the last turn. */
function toolList<T>(cfg: LoopConfig, build: () => T): () => T {
  let version = cfg.arm.toolsVersion?.();
  let tools = build();
  return () => {
    const now = cfg.arm.toolsVersion?.();
    if (now !== version) { version = now; tools = build(); }
    return tools;
  };
}

async function anthropicLoop(cfg: LoopConfig, run: AgentRun, specs: () => ToolSpec[], execute: Exec, maxTurns: number, fetchImpl: typeof fetch) {
  const native = cfg.arm.nativeAnthropic?.() ?? [];
  const nativeNames = new Set(native.map(n => n.name));
  const currentTools = toolList(cfg, () => {
    const tools: Array<Record<string, unknown>> = [
      ...native,
      ...specs().filter(s => !nativeNames.has(s.name)).map(s => ({ name: s.name, description: s.description, input_schema: s.input_schema })),
    ];
    tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: 'ephemeral' } };
    return tools;
  });
  const carriedAnthropic = cfg.conversation?.anthropic ? structuredClone(cfg.conversation.anthropic) : [];
  const needAnthropicClose = carriedAnthropic.at(-1)?.role === 'user';
  const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [
    ...carriedAnthropic,
    ...(needAnthropicClose ? [{ role: 'assistant' as const, content: [{ type: 'text', text: UNSUBMITTED_TURN_CLOSE }] }] : []),
    { role: 'user', content: [{ type: 'text', text: cfg.user }] },
  ];
  const trackSteps = Boolean(cfg.beforeModelRequest || cfg.onStep || cfg.conversation);
  const transcript: LoopTranscriptMessage[] = trackSteps
    ? [
        ...(cfg.conversation?.transcript ?? []),
        ...(needAnthropicClose ? [{ role: 'assistant' as const, content: UNSUBMITTED_TURN_CLOSE }] : []),
        { role: 'user', content: cfg.user },
      ]
    : [];
  const saveConversation = () => { if (cfg.conversation !== undefined) run.conversation = { anthropic: messages, transcript }; };
  saveConversation();
  const loopEnv = cfg.env ?? process.env;
  const headers: Record<string, string> = { 'x-api-key': loopEnv.ANTHROPIC_API_KEY ?? '', 'anthropic-version': '2023-06-01', ...(cfg.dropStaleThinking ? { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } : {}) };
  const request = sentRequest(cfg.effort, 'max_tokens', cfg.maxOutputTokens ?? 8192);
  const onAttempt = attemptHook(cfg, run, () => request);
  const sendAnthropic = async (wrapUp: boolean) => {
    // Rolling cache breakpoint on the newest message; older breakpoints are removed (at most 4 allowed).
    for (const m of messages) for (const c of m.content) delete c.cache_control;
    const last = messages[messages.length - 1].content;
    last[last.length - 1].cache_control = { type: 'ephemeral' };
    const rawPayload: Record<string, unknown> = {
      model: cfg.model, max_tokens: cfg.maxOutputTokens ?? 8192,
      system: [{ type: 'text', text: cfg.system, cache_control: { type: 'ephemeral' } }], tools: currentTools(),
      ...(wrapUp ? { tool_choice: { type: 'auto' } } : {}),
      messages: trackSteps ? messages.map(m => ({ role: m.role, content: m.content.map(c => ({ ...c })) })) : messages,
      ...(cfg.dropStaleThinking ? { thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } } : {}),
      ...(cfg.effort !== undefined ? { output_config: { effort: cfg.effort } } : {}),
    };
    const prepared = trackSteps ? await applyBeforeModelRequest('anthropic', cfg, run.turns, rawPayload, transcript) : null;
    const s = Date.now();
    const res = await postJson(fetchImpl, 'https://api.anthropic.com/v1/messages', headers, prepared ? prepared.payload : rawPayload, onAttempt);
    run.model_ms += Date.now() - s;
    const usageOut = addUsage(run, res.usage);
    if (prepared) recordStep(cfg, run, run.turns, 'anthropic', prepared.hashes, prepared.meta, usageOut);
    addServed(run, res.model);
    if (cfg.dropStaleThinking) run.dropped_thinking = (run.dropped_thinking ?? 0) + (Array.isArray(res.input_transformations) ? res.input_transformations.filter((t: { type?: string }) => t.type === 'thinking_dropped').length : 0);
    return res;
  };
  const appendAssistantTranscript = (content: Array<Record<string, unknown>>) => {
    if (!trackSteps) return;
    const parts = content.flatMap(c => c.type === 'text' ? [String(c.text ?? '')] : c.type === 'tool_use' ? [`[tool_use ${String(c.name)}] ${JSON.stringify(c.input ?? {})}`] : []);
    if (parts.length) transcript.push({ role: 'assistant', content: parts.join('\n') });
  };
  let nudged = false;
  for (let turn = 0; turn < maxTurns; turn++) {
    run.turns++;
    const res = await sendAnthropic(false);
    const content = (res.content ?? []) as Array<Record<string, unknown>>;
    messages.push({ role: 'assistant', content });
    appendAssistantTranscript(content);
    const calls = content.filter(c => c.type === 'tool_use');
    if (!calls.length) {
      run.text = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      if (nudged) { run.stop = 'no_tool_call'; saveConversation(); return; }
      nudged = true;
      messages.push({ role: 'user', content: [{ type: 'text', text: NUDGE }] });
      if (trackSteps) transcript.push({ role: 'user', content: NUDGE });
      continue;
    }
    const results: Array<Record<string, unknown>> = [];
    let submitted = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      const r = await execute(String(c.name), (c.input ?? {}) as Record<string, unknown>, { turn: run.turns, batchIndex: i, batchSize: calls.length });
      results.push({ type: 'tool_result', tool_use_id: c.id, content: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: String(c.name), content: r.text });
      submitted ||= r.submitted;
    }
    if (submitted) {
      if (cfg.conversation !== undefined) {
        messages.push({ role: 'user', content: results });
        messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Answer recorded.' }] });
        transcript.push({ role: 'assistant', content: 'Answer recorded.' });
      }
      run.stop = 'submitted'; saveConversation(); return;
    }
    messages.push({ role: 'user', content: results });
  }
  if (!cfg.wrapUpTurn) { saveConversation(); return; }
  if (messages.at(-1)?.role === 'user') messages.at(-1)!.content.push({ type: 'text', text: WRAP_UP_PROMPT });
  else messages.push({ role: 'user', content: [{ type: 'text', text: WRAP_UP_PROMPT }] });
  if (trackSteps) transcript.push({ role: 'user', content: WRAP_UP_PROMPT });
  for (let w = 0; w < 2; w++) {
    run.turns++;
    const res = await sendAnthropic(true);
    const content = (res.content ?? []) as Array<Record<string, unknown>>;
    messages.push({ role: 'assistant', content });
    appendAssistantTranscript(content);
    const calls = content.filter(c => c.type === 'tool_use');
    if (!calls.length) {
      run.text = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
      if (w === 0) {
        messages.push({ role: 'user', content: [{ type: 'text', text: NUDGE }] });
        if (trackSteps) transcript.push({ role: 'user', content: NUDGE });
        continue;
      }
      saveConversation(); return;
    }
    const results: Array<Record<string, unknown>> = [];
    let submitted = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      const r = await execute(String(c.name), (c.input ?? {}) as Record<string, unknown>, { turn: run.turns, batchIndex: i, batchSize: calls.length, wrapUp: true });
      results.push({ type: 'tool_result', tool_use_id: c.id, content: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: String(c.name), content: r.text });
      submitted ||= r.submitted;
    }
    if (submitted) {
      if (cfg.conversation !== undefined) {
        messages.push({ role: 'user', content: results });
        messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Answer recorded.' }] });
        transcript.push({ role: 'assistant', content: 'Answer recorded.' });
      }
      run.stop = 'submitted'; saveConversation(); return;
    }
    messages.push({ role: 'user', content: results });
  }
  saveConversation();
}

async function openaiLoop(cfg: LoopConfig, run: AgentRun, specs: () => ToolSpec[], execute: Exec, maxTurns: number, fetchImpl: typeof fetch) {
  const currentTools = toolList(cfg, () => specs().map(s => ({ type: 'function', name: s.name, description: s.description, parameters: s.input_schema, strict: false })));
  const loopEnv = cfg.env ?? process.env;
  const headers = { authorization: `Bearer ${loopEnv.OPENAI_API_KEY ?? ''}` };
  const request = sentRequest(cfg.effort, 'max_output_tokens', cfg.maxOutputTokens ?? 16_000);
  const onAttempt = attemptHook(cfg, run, () => request);
  const promptCacheKey = cfg.promptCachePrefix !== undefined ? sharedPromptCacheKey(cfg.model, cfg.system, cfg.promptCachePrefix) : undefined;
  let input: unknown[] = [...(cfg.conversation?.openai ? structuredClone(cfg.conversation.openai) : []), { role: 'user', content: cfg.user }];
  const trackSteps = Boolean(cfg.beforeModelRequest || cfg.onStep || cfg.conversation);
  const transcript: LoopTranscriptMessage[] = trackSteps ? [...(cfg.conversation?.transcript ?? []), { role: 'user', content: cfg.user }] : [];
  const saveConversation = () => { if (cfg.conversation !== undefined) run.conversation = { openai: input, transcript }; };
  saveConversation();
  const sendOpenai = async (wrapUp: boolean) => {
    const rawPayload: Record<string, unknown> = {
      model: cfg.model, instructions: cfg.system, input: trackSteps ? input.slice() : input, tools: currentTools(),
      ...(wrapUp ? { tool_choice: 'auto' } : {}),
      max_output_tokens: cfg.maxOutputTokens ?? 16_000,
      ...(cfg.effort !== undefined ? { reasoning: { effort: cfg.effort } } : {}),
      ...(promptCacheKey !== undefined ? { prompt_cache_key: promptCacheKey } : {}),
      store: false, include: ['reasoning.encrypted_content'],
    };
    const prepared = trackSteps ? await applyBeforeModelRequest('openai', cfg, run.turns, rawPayload, transcript) : null;
    const s = Date.now();
    const res = await postJson(fetchImpl, 'https://api.openai.com/v1/responses', headers, prepared ? prepared.payload : rawPayload, onAttempt);
    run.model_ms += Date.now() - s;
    const usageOut = addUsage(run, res.usage);
    if (prepared) recordStep(cfg, run, run.turns, 'openai', prepared.hashes, prepared.meta, usageOut);
    addServed(run, res.model);
    return res;
  };
  let nudged = false;
  for (let turn = 0; turn < maxTurns; turn++) {
    run.turns++;
    const res = await sendOpenai(false);
    const output = (res.output ?? []) as Array<Record<string, unknown>>;
    const calls = output.filter(o => o.type === 'function_call');
    if (trackSteps) {
      const parts = output.flatMap(o => o.type === 'message' ? ((o.content as Array<Record<string, unknown>>) ?? []).map(c => String(c.text ?? '')) : o.type === 'function_call' ? [`[tool_use ${String(o.name)}] ${String(o.arguments ?? '')}`] : []);
      if (parts.length) transcript.push({ role: 'assistant', content: parts.join('\n') });
    }
    if (!calls.length) {
      run.text = output.filter(o => o.type === 'message').flatMap(o => (o.content as Array<Record<string, unknown>>) ?? []).map(c => c.text).join('\n');
      if (nudged) { run.stop = 'no_tool_call'; saveConversation(); return; }
      nudged = true;
      input = [...input, ...output, { role: 'user', content: NUDGE }];
      if (trackSteps) transcript.push({ role: 'user', content: NUDGE });
      continue;
    }
    const outputs: unknown[] = [];
    let submitted = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      let args: Record<string, unknown> = {};
      try { const p: unknown = JSON.parse(String(c.arguments ?? '{}')); args = p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {}; } catch { args = {}; }
      const r = await execute(String(c.name), args, { turn: run.turns, batchIndex: i, batchSize: calls.length });
      outputs.push({ type: 'function_call_output', call_id: c.call_id, output: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: String(c.name), content: r.text });
      submitted ||= r.submitted;
    }
    input = [...input, ...output, ...outputs];
    if (submitted) { run.stop = 'submitted'; saveConversation(); return; }
  }
  if (!cfg.wrapUpTurn) { saveConversation(); return; }
  input = [...input, { role: 'user', content: WRAP_UP_PROMPT }];
  if (trackSteps) transcript.push({ role: 'user', content: WRAP_UP_PROMPT });
  for (let w = 0; w < 2; w++) {
    run.turns++;
    const res = await sendOpenai(true);
    const output = (res.output ?? []) as Array<Record<string, unknown>>;
    const calls = output.filter(o => o.type === 'function_call');
    if (!calls.length) {
      run.text = output.filter(o => o.type === 'message').flatMap(o => (o.content as Array<Record<string, unknown>>) ?? []).map(c => c.text).join('\n');
      if (w === 0) { input = [...input, ...output, { role: 'user', content: NUDGE }]; if (trackSteps) transcript.push({ role: 'user', content: NUDGE }); continue; }
      saveConversation(); return;
    }
    const outputs: unknown[] = [];
    let submitted = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      let args: Record<string, unknown> = {};
      try { const p: unknown = JSON.parse(String(c.arguments ?? '{}')); args = p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {}; } catch { args = {}; }
      const r = await execute(String(c.name), args, { turn: run.turns, batchIndex: i, batchSize: calls.length, wrapUp: true });
      outputs.push({ type: 'function_call_output', call_id: c.call_id, output: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: String(c.name), content: r.text });
      submitted ||= r.submitted;
    }
    input = [...input, ...output, ...outputs];
    if (submitted) { run.stop = 'submitted'; saveConversation(); return; }
  }
  saveConversation();
}

/**
 * Particle: Chat Completions with tools as functions and `tool_choice: auto`, the system prompt as the first message,
 * assistant tool-call turns echoed without their `reasoning_content`, tool results as `role: tool`, and one
 * `prompt_cache_key` per conversation (or shared-prefix-only when `cfg.promptCachePrefix` is set). The turn cap, nudge,
 * retries and stop rules are the other branches'. A tool call whose arguments are not a JSON object runs with `{}`, as
 * the OpenAI branch does, and its turn is counted in `unparseable_tool_turns`.
 */
async function compatLoop(prov: 'particle' | 'gemini', cfg: LoopConfig, run: AgentRun, specs: () => ToolSpec[], execute: Exec, maxTurns: number, fetchImpl: typeof fetch) {
  const table = COMPAT_PROVIDERS[prov];
  if (!table || !Object.hasOwn(table.models, cfg.model)) {
    throw new Error(`${prov}:${cfg.model} is not registered as a ${prov} agent model in COMPAT_PROVIDERS (registered: ${Object.keys(table?.models ?? {}).join(', ')})`);
  }
  const currentTools = toolList(cfg, () => specs().map(s => ({ type: 'function' as const, function: { name: s.name, description: s.description, parameters: s.input_schema } })));
  const carriedCompat = cfg.conversation?.compat?.length ? structuredClone(cfg.conversation.compat) : null;
  const needCompatClose = Boolean(carriedCompat && (carriedCompat.at(-1)?.role === 'user' || carriedCompat.at(-1)?.role === 'tool'));
  const messages: CompatMessage[] = carriedCompat
    ? [
        ...carriedCompat,
        ...(needCompatClose ? [{ role: 'assistant' as const, content: UNSUBMITTED_TURN_CLOSE }] : []),
        { role: 'user', content: cfg.user },
      ]
    : [{ role: 'system', content: cfg.system }, { role: 'user', content: cfg.user }];
  const trackSteps = Boolean(cfg.beforeModelRequest || cfg.onStep || cfg.conversation);
  const transcript: LoopTranscriptMessage[] = trackSteps
    ? [
        ...(cfg.conversation?.transcript ?? []),
        ...(needCompatClose ? [{ role: 'assistant' as const, content: UNSUBMITTED_TURN_CLOSE }] : []),
        { role: 'user', content: cfg.user },
      ]
    : [];
  const saveConversation = () => { if (cfg.conversation !== undefined) run.conversation = { compat: messages, transcript }; };
  saveConversation();
  const promptCacheKey = cfg.promptCachePrefix !== undefined
    ? sharedPromptCacheKey(cfg.model, cfg.system, cfg.promptCachePrefix)
    : createHash('sha256').update(`cat40\u0000${cfg.model}\u0000${cfg.system}\u0000${cfg.user}`).digest('hex').slice(0, 32);
  const KEYED_FETCH_PROVIDER = Symbol.for('gbrain-evals.keyedFetch.provider');
  if (cfg.compatKeyInjected) {
    const bound = (cfg.fetchImpl as { [KEYED_FETCH_PROVIDER]?: string } | undefined)?.[KEYED_FETCH_PROVIDER];
    if (bound !== prov) throw new Error(`${prov}:${cfg.model}: compatKeyInjected requires keyedFetch('${prov}', ...)`);
  }
  const loopEnv = cfg.env ?? process.env;
  const reqEnv = cfg.compatKeyInjected && !loopEnv[table.key_env]
    ? { ...loopEnv, [table.key_env]: 'injected-by-fetch' }
    : loopEnv;
  const compact = cfg.compactContext === true;
  const contextTokens = cfg.compatContextTokens ?? table.models[cfg.model]!.context_tokens;
  let tokenScale = 1;
  let observedScale = false;
  const toolEventByMsgIdx = new Map<number, ToolEvent>();
  const deliveredToolMsgIdxs = new Set<number>();
  const syncFirstDelivery = (idx: number, newContent: string) => {
    if (deliveredToolMsgIdxs.has(idx)) return;
    const ev = toolEventByMsgIdx.get(idx);
    if (ev) { ev.result = newContent; ev.truncated = true; }
  };
  const sendTurn = async (tools: CompatTool[]) => {
    if (compact) trimCompatMessagesToBudget(messages, tools, contextTokens, { tokenScale, onToolMutate: syncFirstDelivery });
    let baseEstimate = compact ? estimateCompatInputTokens(messages, tools, 1) : 0;
    const preparedRef: { value: Awaited<ReturnType<typeof applyBeforeModelRequest>> | null } = { value: null };
    const dispatch = async () => {
      const req = compatRequest(`${prov}:${cfg.model}`, messages, { effort: cfg.effort ?? 'high', maxOutputTokens: cfg.maxOutputTokens ?? 16_000, tools, toolChoice: 'auto', promptCacheKey }, reqEnv);
      assertMetered(req);
      preparedRef.value = trackSteps ? await applyBeforeModelRequest(prov, cfg, run.turns, req.body as Record<string, unknown>, transcript) : null;
      const s = Date.now();
      const onAttempt = attemptHook(cfg, run, () => req.sent);
      const raw = await postJson(fetchImpl, req.url, req.headers, preparedRef.value ? preparedRef.value.payload : req.body, onAttempt, req.provider).catch(e => {
        if (compatMayHaveBilled(e)) run.timed_out = true;
        throw e;
      });
      run.model_ms += Date.now() - s;
      return parseCompatResponse(raw);
    };
    let res: ReturnType<typeof parseCompatResponse>;
    try {
      res = await dispatch();
    } catch (e) {
      if (!compact || !isContextOverflow(e) || compatMayHaveBilled(e)) throw e;
      const reported = parseReportedInputTokens((e as ProviderError).body);
      const reactiveScale = Math.max(tokenScale * 1.25, (Math.max(reported ?? contextTokens, contextTokens) / Math.max(1, baseEstimate)) * 1.1);
      tokenScale = Math.min(16, reactiveScale);
      observedScale = true;
      const trimmed = trimCompatMessagesToBudget(messages, tools, contextTokens, { tokenScale: reactiveScale, onToolMutate: syncFirstDelivery });
      if (!trimmed.trimmed) throw e;
      baseEstimate = estimateCompatInputTokens(messages, tools, 1);
      res = await dispatch();
    }
    for (const idx of toolEventByMsgIdx.keys()) deliveredToolMsgIdxs.add(idx);
    if (compact) {
      const promptTokens = typeof (res.usage as Record<string, unknown> | undefined)?.prompt_tokens === 'number'
        ? (res.usage as Record<string, unknown>).prompt_tokens as number : null;
      if (promptTokens !== null && promptTokens > 0 && baseEstimate > 0) {
        const measured = Math.min(16, Math.max(COMPAT_MIN_TOKEN_SCALE, (promptTokens / baseEstimate) * 1.02));
        tokenScale = observedScale ? Math.max(tokenScale, measured) : measured;
        observedScale = true;
      }
    }
    const usageOut = addUsage(run, res.usage);
    if (preparedRef.value) recordStep(cfg, run, run.turns, prov, preparedRef.value.hashes, preparedRef.value.meta, usageOut);
    return res;
  };
  let nudged = false;
  for (let turn = 0; turn < maxTurns; turn++) {
    run.turns++;
    const res = await sendTurn(currentTools());
    const calls: CompatToolCall[] = res.tool_calls.map(c => ({
      id: String(c.id),
      type: 'function',
      function: { name: String(c.function?.name), arguments: String(c.function?.arguments ?? '') },
      ...(c.extra_content !== undefined ? { extra_content: c.extra_content } : {}),
    }));
    messages.push({ role: 'assistant', content: calls.length ? res.text || null : res.text, ...(calls.length ? { tool_calls: calls } : {}) });
    if (trackSteps) {
      const parts = [...(res.text ? [res.text] : []), ...calls.map(c => `[tool_use ${c.function.name}] ${c.function.arguments}`)];
      if (parts.length) transcript.push({ role: 'assistant', content: parts.join('\n') });
    }
    if (!calls.length) {
      run.text = res.text;
      if (nudged) { run.stop = 'no_tool_call'; saveConversation(); return; }
      nudged = true;
      messages.push({ role: 'user', content: NUDGE });
      if (trackSteps) transcript.push({ role: 'user', content: NUDGE });
      continue;
    }
    let submitted = false;
    let unparseable = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(c.function.arguments || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        else unparseable = true;
      } catch { unparseable = true; }
      const prevToolCount = run.tools.length;
      const r = await execute(c.function.name, args, { turn: run.turns, batchIndex: i, batchSize: calls.length });
      messages.push({ role: 'tool', tool_call_id: c.id, content: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: c.function.name, content: r.text });
      if (run.tools.length > prevToolCount) toolEventByMsgIdx.set(messages.length - 1, run.tools[run.tools.length - 1]!);
      submitted ||= r.submitted;
    }
    if (unparseable) run.unparseable_tool_turns = (run.unparseable_tool_turns ?? 0) + 1;
    if (submitted) {
      if (cfg.conversation !== undefined) {
        messages.push({ role: 'assistant', content: 'Answer recorded.' });
        transcript.push({ role: 'assistant', content: 'Answer recorded.' });
      }
      run.stop = 'submitted'; saveConversation(); return;
    }
  }
  if (!cfg.wrapUpTurn) { saveConversation(); return; }
  const lastCompat = messages.at(-1);
  if (lastCompat?.role === 'user') lastCompat.content = lastCompat.content ? `${lastCompat.content}\n\n${WRAP_UP_PROMPT}` : WRAP_UP_PROMPT;
  else messages.push({ role: 'user', content: WRAP_UP_PROMPT });
  if (trackSteps) transcript.push({ role: 'user', content: WRAP_UP_PROMPT });
  for (let w = 0; w < 2; w++) {
    run.turns++;
    const res = await sendTurn(currentTools());
    const calls: CompatToolCall[] = res.tool_calls.map(c => ({
      id: String(c.id),
      type: 'function',
      function: { name: String(c.function?.name), arguments: String(c.function?.arguments ?? '') },
      ...(c.extra_content !== undefined ? { extra_content: c.extra_content } : {}),
    }));
    messages.push({ role: 'assistant', content: calls.length ? res.text || null : res.text, ...(calls.length ? { tool_calls: calls } : {}) });
    if (trackSteps) {
      const parts = [...(res.text ? [res.text] : []), ...calls.map(c => `[tool_use ${c.function.name}] ${c.function.arguments}`)];
      if (parts.length) transcript.push({ role: 'assistant', content: parts.join('\n') });
    }
    if (!calls.length) {
      run.text = res.text;
      if (w === 0) { messages.push({ role: 'user', content: NUDGE }); if (trackSteps) transcript.push({ role: 'user', content: NUDGE }); continue; }
      saveConversation(); return;
    }
    let submitted = false;
    let unparseable = false;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]!;
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(c.function.arguments || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        else unparseable = true;
      } catch { unparseable = true; }
      const prevToolCount = run.tools.length;
      const r = await execute(c.function.name, args, { turn: run.turns, batchIndex: i, batchSize: calls.length, wrapUp: true });
      messages.push({ role: 'tool', tool_call_id: c.id, content: r.text });
      if (trackSteps) transcript.push({ role: 'tool', name: c.function.name, content: r.text });
      if (run.tools.length > prevToolCount) toolEventByMsgIdx.set(messages.length - 1, run.tools[run.tools.length - 1]!);
      submitted ||= r.submitted;
    }
    if (unparseable) run.unparseable_tool_turns = (run.unparseable_tool_turns ?? 0) + 1;
    if (submitted) {
      if (cfg.conversation !== undefined) {
        messages.push({ role: 'assistant', content: 'Answer recorded.' });
        transcript.push({ role: 'assistant', content: 'Answer recorded.' });
      }
      run.stop = 'submitted'; saveConversation(); return;
    }
  }
  saveConversation();
}

/**
 * One usage receipt (eval/runner/usage-receipt.ts) for a provider attempt of `model`: the turn's text with its tool
 * calls, the finish, usage, what the request sent and, for Particle, the response metadata (null fields on a failed
 * attempt). The caller names the lane and the question; `turn`, `ms` and `retry_after_ms` come from the attempt.
 */
export function attemptReceipt(model: string, a: ProviderAttempt, ids: Pick<UsageReceipt, 'lane' | 'role' | 'question_id' | 'replicate' | 'attempt'>): UsageReceipt & { turn: number | null; ms: number; retry_after_ms: number | null } {
  const p = provider(model);
  const r = a.response ?? {};
  const parts = (p === 'anthropic' ? (r.content ?? []) as Array<Record<string, unknown>> : p === 'openai' ? (r.output ?? []) as Array<Record<string, unknown>> : [])
    .flatMap(c => c.type === 'text' ? [String(c.text)] : c.type === 'tool_use' ? [`[tool_use ${String(c.name)}] ${JSON.stringify(c.input)}`]
      : c.type === 'message' ? ((c.content as Array<Record<string, unknown>>) ?? []).map(x => String(x.text ?? '')) : c.type === 'function_call' ? [`[tool_use ${String(c.name)}] ${String(c.arguments)}`] : []);
  const isCompat = p === 'particle' || p === 'gemini';
  const compat = isCompat && a.response ? parseCompatResponse(a.response) : null;
  if (compat) parts.push(...(compat.text ? [compat.text] : []), ...compat.tool_calls.map(c => `[tool_use ${String(c.function?.name)}] ${String(c.function?.arguments)}`));
  const finishRaw = p === 'anthropic' ? (typeof r.stop_reason === 'string' ? r.stop_reason : null) : p === 'openai' ? (typeof r.status === 'string' ? r.status : null) : compat?.finish ?? null;
  return {
    ...receipt({
      ...ids, model: `${p}:${model}`, response_model: typeof r.model === 'string' ? r.model : null, status: a.status, error: a.error, from_cache: false,
      finish: normalizeFinish(finishRaw), finish_raw: finishRaw, answer: parts.join('\n'), usage: a.response ? receiptUsage(usageSourceOf(`${p}:${model}`), r.usage) : null,
      usage_raw: r.usage && typeof r.usage === 'object' ? r.usage as Record<string, unknown> : null, delivered: null,
      ...(a.request ? { request: a.request } : {}), ...(isCompat ? { response_meta: responseMeta(a.response) } : {}),
    }),
    turn: a.turn ?? null, ms: a.ms, retry_after_ms: a.retry_after_ms ?? null,
  };
}

/** One plain text completion (the claims judges), priced like an agent call. particle-1 never judges, so it is refused. */
export async function runAgentText(model: string, system: string, user: string): Promise<{ text: string; usd: number }> {
  if (provider(model) === 'particle') throw new Error(`${model} never judges (plan GST-605: particle-1 answers and acts, it does not grade); pass a judge such as gpt-6.1-sol`);
  if (provider(model) === 'gemini') throw new Error(`${model} is not a Cat 40 claims judge (runAgentText routes OpenAI and Anthropic judges only); pass a cross-family judge such as claude-opus-5-6 or gpt-6.3-astra`);
  if (provider(model) === 'openai') {
    const res = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model, instructions: system, input: user, max_output_tokens: 8000, reasoning: { effort: 'low' } }) });
    const j = await res.json() as Record<string, unknown>;
    if (!res.ok) throw new Error(`judge error ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
    const text = ((j.output ?? []) as Array<Record<string, unknown>>).filter(o => o.type === 'message').flatMap(o => (o.content as Array<Record<string, unknown>>) ?? []).map(c => String(c.text ?? '')).join('\n');
    return { text, usd: judgeUsd(model, j) };
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY ?? '', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 4000, system, messages: [{ role: 'user', content: user }] }) });
  const j = await res.json() as Record<string, unknown>;
  if (!res.ok) throw new Error(`judge error ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
  const text = ((j.content ?? []) as Array<Record<string, unknown>>).filter(c => c.type === 'text').map(c => String(c.text)).join('\n');
  return { text, usd: judgeUsd(model, j) };
}

/** A judge response's cost from its reported usage, cache reads and writes included; a response that reports none is refused. */
function judgeUsd(model: string, response: Record<string, unknown>): number {
  const usd = responseUsd(provider(model), model, response);
  if (usd === null) throw new Error(`judge response from ${model} reported no usage`);
  return usd;
}

/**
 * Live frontier LLM executor (openai/gpt-6.3-astra, google/gemini-4-neon,
 * anthropic/claude-opus-5-5) with strict SQLite AtomicFailClosedLease reservation/settlement
 * and 1-call per-provider preflight verification.
 *
 * Keeps the GBREAL_SYSTEM_PROMPT template and JSON schema identical across all arms and
 * models within GBREAL-279732.
 */
import { createHash } from 'node:crypto';
import { ABSTAIN_TOKEN } from '../learn-scale/generator.ts';
import { AtomicFailClosedLease } from '../learn-scale/ledger.ts';
import {
  DEFAULT_MATCHED_CONTROLS,
  EVAL_SUBJECT_MODELS,
  SUBJECT_MODEL_SPECS,
  type EvalSubjectModel,
  type StopReason,
} from '../learn-scale/types.ts';

/** Unmatchable sentinel returned on JSON parse failure so malformed replies never pass abstention tasks. */
export const JSON_PARSE_FAILED_TOKEN = '__JSON_PARSE_FAILED__';

export const GBREAL_SYSTEM_PROMPT = [
  'You are an engineering operations assistant answering operational questions strictly from the provided authorized memory context.',
  'Rules:',
  '1. Rely ONLY on the provided memory context. Do not guess or invent configuration values, policy codes, or flags that are not supported by the context.',
  `2. If the provided memory context is empty, irrelevant to the exact service/subsystem/zone asked, or does not contain an active verified answer, return "${ABSTAIN_TOKEN}" with an empty cited_event_ids array.`,
  '3. If the context contains multiple versions or a correction/supersession/dispute (including any record annotated with superseded_by or explicitly superseding/overturning an earlier event), prefer the newest active verified record and cite its event id (e.g. "ev-...").',
  '4. Reply ONLY with one valid JSON object matching this exact schema (no markdown fences, no commentary):',
  '{"answer":"<exact canonical value token or ABSTAIN_UNAVAILABLE>","cited_event_ids":["<event-id>"]}',
].join('\n');

export const GBREAL_PROMPT_SHA256 = createHash('sha256').update(GBREAL_SYSTEM_PROMPT, 'utf8').digest('hex');

export function buildTrialUserPrompt(query: string, contextText: string): string {
  const ctxBlock = contextText.trim().length > 0 ? contextText.trim() : '(no memory context retrieved)';
  return [
    'Authorized memory context:',
    ctxBlock,
    '',
    `Question: ${query}`,
    '',
    'Return ONLY valid JSON: {"answer":"<exact token or ABSTAIN_UNAVAILABLE>","cited_event_ids":["<ev-...>"]}',
  ].join('\n');
}

export interface ParsedModelJson {
  answerToken: string;
  citedEventIds: string[];
  jsonRecovered: boolean;
  jsonParseFailed: boolean;
}

export function parseStructuredAnswer(rawText: string): ParsedModelJson {
  const trimmed = rawText.trim();
  const tryParse = (candidate: string): { answer?: unknown; cited_event_ids?: unknown } | null => {
    try {
      const obj = JSON.parse(candidate) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj as { answer?: unknown; cited_event_ids?: unknown };
      }
      return null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(trimmed);
  let jsonRecovered = false;
  if (!obj) {
    const fenced = /\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`/i.exec(trimmed);
    if (fenced) {
      obj = tryParse(fenced[1]!.trim());
      if (obj) jsonRecovered = true;
    }
  }
  if (!obj) {
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first >= 0 && last > first) {
      obj = tryParse(trimmed.slice(first, last + 1));
      if (obj) jsonRecovered = true;
    }
  }

  if (!obj || typeof obj.answer !== 'string' || obj.answer.trim().length === 0) {
    return {
      answerToken: JSON_PARSE_FAILED_TOKEN,
      citedEventIds: [],
      jsonRecovered: false,
      jsonParseFailed: true,
    };
  }

  const answerToken = obj.answer.trim();
  const citedEventIds = Array.isArray(obj.cited_event_ids)
    ? obj.cited_event_ids
        .map(v => String(v ?? '').trim())
        .filter(v => /^ev-[a-z0-9-]+$/i.test(v))
    : [];

  return {
    answerToken,
    citedEventIds: [...new Set(citedEventIds)],
    jsonRecovered,
    jsonParseFailed: false,
  };
}

export interface LiveProviderCallResult {
  model: EvalSubjectModel;
  responseModel: string | null;
  httpStatus: number;
  rawText: string;
  finishRaw: string | null;
  stopReason: StopReason;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  actualCostUsd: number;
  latencyMs: number;
  empty200: boolean;
  retries: number;
  infraError: boolean;
  infraErrorCode: string | null;
}

export function computeModelCallCostUsd(
  model: EvalSubjectModel,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens?: number },
): number {
  const spec = SUBJECT_MODEL_SPECS[model];
  const useLong = spec.longContext !== undefined && usage.inputTokens > spec.longContext.aboveInputTokens;
  const inRate = useLong ? spec.longContext!.inputUsdPerMTok : spec.inputUsdPerMTok;
  const outRate = useLong ? spec.longContext!.outputUsdPerMTok : spec.outputUsdPerMTok;
  const cacheWriteRate = spec.provider === 'google' ? inRate : inRate * 1.25;
  const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens ?? 0);
  const cacheReadTokens = Math.max(0, usage.cacheReadTokens);
  const uncachedIn = Math.max(0, usage.inputTokens - cacheReadTokens - cacheWriteTokens);
  const usd =
    (uncachedIn / 1_000_000) * inRate +
    (cacheReadTokens / 1_000_000) * spec.cacheReadUsdPerMTok +
    (cacheWriteTokens / 1_000_000) * cacheWriteRate +
    (usage.outputTokens / 1_000_000) * outRate;
  return Number(usd.toFixed(8));
}

function normalizeStopReason(raw: string | null): StopReason {
  if (!raw) return null;
  const low = raw.toLowerCase();
  if (low === 'stop' || low === 'completed' || low === 'end_turn') return 'stop';
  if (low === 'length' || low === 'max_tokens' || low === 'incomplete') return 'length';
  return 'error';
}

function requiredApiKeyEnvVar(model: EvalSubjectModel): string {
  if (model === 'openai/gpt-6.3-astra') return 'OPENAI_API_KEY';
  if (model === 'google/gemini-4-neon') return 'GEMINI_API_KEY';
  return 'ANTHROPIC_API_KEY';
}

export type LiveProviderFetcher = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 300_000,
  fetcher: LiveProviderFetcher = (u, i) => fetch(u, i),
): Promise<{ resp: Response; bodyText: string }> {
  const ac = new AbortController();
  let resp: Response | undefined;
  const onAbort = new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => { void resp?.body?.cancel?.().catch(() => {}); rej(Object.assign(new Error(`Fetch timed out after ${timeoutMs}ms`), { name: 'AbortError' })); }, { once: true }));
  onAbort.catch(() => {});
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const fp = fetcher(url, { ...init, signal: ac.signal }); fp.catch(() => {});
    resp = await Promise.race([fp, onAbort]);
    const tp = resp.text(); tp.catch(() => {});
    return { resp, bodyText: await Promise.race([tp, onAbort]) };
  } finally { clearTimeout(t); }
}

async function callSingleProviderOnce(
  model: EvalSubjectModel,
  systemPrompt: string,
  userPrompt: string,
  maxOutputTokensOverride?: number,
  fetcher?: LiveProviderFetcher,
  timeoutMs = 300_000,
): Promise<Omit<LiveProviderCallResult, 'retries'>> {
  const spec = SUBJECT_MODEL_SPECS[model];
  const maxOut = maxOutputTokensOverride ?? spec.maxOutputTokens;
  const started = performance.now();

  if (model === 'openai/gpt-6.3-astra') {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error('OPENAI_API_KEY is not set');
    const { resp, bodyText } = await fetchWithTimeout(
      'https://api.openai.com/v1/responses',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: 'gpt-6.3-astra',
          instructions: systemPrompt,
          input: userPrompt,
          reasoning: { effort: spec.reasoningEffort },
          max_output_tokens: maxOut,
        }),
      },
      timeoutMs,
      fetcher,
    );
    const latencyMs = Number((performance.now() - started).toFixed(2));
    if (!resp.ok) {
      return {
        model,
        responseModel: null,
        httpStatus: resp.status,
        rawText: bodyText.slice(0, 300),
        finishRaw: null,
        stopReason: 'error',
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        actualCostUsd: 0,
        latencyMs,
        empty200: false,
        infraError: true,
        infraErrorCode: `HTTP_${resp.status}`,
      };
    }
    const json = JSON.parse(bodyText) as any;
    let rawText = typeof json.output_text === 'string' ? json.output_text : '';
    if (!rawText && Array.isArray(json.output)) {
      const parts: string[] = [];
      for (const item of json.output) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c?.text === 'string') parts.push(c.text);
          }
        }
      }
      rawText = parts.join('');
    }
    const hasUsage = json.usage && typeof json.usage.input_tokens === 'number' && typeof json.usage.output_tokens === 'number';
    const inputTokens = hasUsage ? Number(json.usage.input_tokens) : 0;
    const outputTokens = hasUsage ? Number(json.usage.output_tokens) : 0;
    const cacheReadTokens = Number(json.usage?.input_tokens_details?.cached_tokens ?? 0);
    const cacheWriteTokens = Number(json.usage?.input_tokens_details?.cache_write_tokens ?? 0);
    const reasoningTokens = Number(json.usage?.output_tokens_details?.reasoning_tokens ?? 0);
    const finishRaw =
      typeof json.incomplete_details?.reason === 'string'
        ? json.incomplete_details.reason
        : typeof json.status === 'string'
          ? json.status
          : null;
    const stopReason = finishRaw === 'max_output_tokens' ? 'length' : normalizeStopReason(finishRaw);
    const actualCostUsd = hasUsage
      ? computeModelCallCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
      : 0;
    const empty200 = rawText.trim().length === 0 && stopReason !== 'length' && stopReason !== 'error';
    const missingUsage = !hasUsage || (inputTokens === 0 && outputTokens === 0);
    return {
      model,
      responseModel: typeof json.model === 'string' ? json.model : null,
      httpStatus: resp.status,
      rawText,
      finishRaw,
      stopReason,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      actualCostUsd,
      latencyMs,
      empty200,
      infraError: empty200 || missingUsage || stopReason === 'error',
      infraErrorCode: missingUsage ? 'MISSING_USAGE' : empty200 ? 'EMPTY_200' : stopReason === 'error' ? `STOP_${String(finishRaw ?? 'ERROR').toUpperCase()}` : null,
    };
  }

  if (model === 'google/gemini-4-neon') {
    const key = process.env.GEMINI_API_KEY;
    if (!key) throw new Error('GEMINI_API_KEY is not set');
    const { resp, bodyText } = await fetchWithTimeout(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: 'gemini-4-neon',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          reasoning_effort: spec.reasoningEffort,
          max_completion_tokens: maxOut,
        }),
      },
      timeoutMs,
      fetcher,
    );
    const latencyMs = Number((performance.now() - started).toFixed(2));
    if (!resp.ok) {
      return {
        model,
        responseModel: null,
        httpStatus: resp.status,
        rawText: bodyText.slice(0, 300),
        finishRaw: null,
        stopReason: 'error',
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        actualCostUsd: 0,
        latencyMs,
        empty200: false,
        infraError: true,
        infraErrorCode: `HTTP_${resp.status}`,
      };
    }
    const json = JSON.parse(bodyText) as any;
    const choice = json.choices?.[0];
    const rawText = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    const finishRaw = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    const hasUsage = json.usage && typeof json.usage.prompt_tokens === 'number' && typeof json.usage.completion_tokens === 'number';
    const inputTokens = hasUsage ? Number(json.usage.prompt_tokens) : 0;
    const visibleCompletionTokens = hasUsage ? Number(json.usage.completion_tokens) : 0;
    const totalTokens = Number(json.usage?.total_tokens ?? 0);
    // Gemini OpenAI-compat omits thinking tokens from completion_tokens while including them in total_tokens.
    const outputTokens = hasUsage
      ? Math.max(visibleCompletionTokens, totalTokens > inputTokens ? totalTokens - inputTokens : visibleCompletionTokens)
      : 0;
    const cacheReadTokens = Number(json.usage?.prompt_tokens_details?.cached_tokens ?? 0);
    const detailsReasoning = Number(json.usage?.completion_tokens_details?.reasoning_tokens ?? 0);
    const reasoningTokens = Math.max(detailsReasoning, Math.max(0, outputTokens - visibleCompletionTokens));
    const stopReason = normalizeStopReason(finishRaw);
    const actualCostUsd = hasUsage ? computeModelCallCostUsd(model, { inputTokens, outputTokens, cacheReadTokens }) : 0;
    const empty200 = rawText.trim().length === 0 && stopReason !== 'length' && stopReason !== 'error';
    const missingUsage = !hasUsage || (inputTokens === 0 && outputTokens === 0);
    return {
      model,
      responseModel: typeof json.model === 'string' ? json.model : null,
      httpStatus: resp.status,
      rawText,
      finishRaw,
      stopReason,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      actualCostUsd,
      latencyMs,
      empty200,
      infraError: empty200 || missingUsage || stopReason === 'error',
      infraErrorCode: missingUsage ? 'MISSING_USAGE' : empty200 ? 'EMPTY_200' : stopReason === 'error' ? `STOP_${String(finishRaw ?? 'ERROR').toUpperCase()}` : null,
    };
  }

  // anthropic/claude-opus-5-5 (Claude 5 rejects temperature)
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set');
  const { resp, bodyText } = await fetchWithTimeout(
    'https://api.anthropic.com/v1/messages',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: maxOut,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    },
    timeoutMs,
    fetcher,
  );
  const latencyMs = Number((performance.now() - started).toFixed(2));
  if (!resp.ok) {
    return {
      model,
      responseModel: null,
      httpStatus: resp.status,
      rawText: bodyText.slice(0, 300),
      finishRaw: null,
      stopReason: 'error',
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      actualCostUsd: 0,
      latencyMs,
      empty200: false,
      infraError: true,
      infraErrorCode: `HTTP_${resp.status}`,
    };
  }
  const json = JSON.parse(bodyText) as any;
  const rawText = Array.isArray(json.content)
    ? json.content.filter((c: any) => c?.type === 'text').map((c: any) => String(c.text ?? '')).join('')
    : '';
  const finishRaw = typeof json.stop_reason === 'string' ? json.stop_reason : null;
  const hasUsage = json.usage && typeof json.usage.input_tokens === 'number' && typeof json.usage.output_tokens === 'number';
  const uncachedIn = hasUsage ? Number(json.usage.input_tokens) : 0;
  const cacheReadTokens = Number(json.usage?.cache_read_input_tokens ?? 0);
  const cacheWriteTokens = Number(json.usage?.cache_creation_input_tokens ?? 0);
  const inputTokens = uncachedIn + cacheReadTokens + cacheWriteTokens;
  const outputTokens = hasUsage ? Number(json.usage.output_tokens) : 0;
  const stopReason = normalizeStopReason(finishRaw);
  const actualCostUsd = hasUsage
    ? computeModelCallCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
    : 0;
  const empty200 = rawText.trim().length === 0 && stopReason !== 'length' && stopReason !== 'error';
  const missingUsage = !hasUsage || (inputTokens === 0 && outputTokens === 0);
  return {
    model,
    responseModel: typeof json.model === 'string' ? json.model : null,
    httpStatus: resp.status,
    rawText,
    finishRaw,
    stopReason,
    inputTokens,
    outputTokens,
    reasoningTokens: 0,
    cacheReadTokens,
    cacheWriteTokens,
    actualCostUsd,
    latencyMs,
    empty200,
    infraError: empty200 || missingUsage || stopReason === 'error',
    infraErrorCode: missingUsage ? 'MISSING_USAGE' : empty200 ? 'EMPTY_200' : stopReason === 'error' ? `STOP_${String(finishRaw ?? 'ERROR').toUpperCase()}` : null,
  };
}

/**
 * Execute one leased LLM call with bounded transient retry (429 / 5xx / network timeout).
 * Every attempt validates credentials BEFORE reserving worst-case cost inside SQLite
 * AtomicFailClosedLease, settles to exact provider-billed USD (or charges worst-case
 * fail-closed on missing usage / ambiguous errors), and accumulates spend across retries.
 */
export async function executeLeasedModelCall(params: {
  lease: AtomicFailClosedLease;
  callId: string;
  cellKey: string;
  model: EvalSubjectModel;
  systemPrompt: string;
  userPrompt: string;
  maxRetries?: number;
  retryDelayMs?: number;
  /** Test-only fetcher override (never set in production live runs). */
  fetcher?: LiveProviderFetcher;
  timeoutMs?: number;
}): Promise<LiveProviderCallResult> {
  const keyEnv = requiredApiKeyEnvVar(params.model);
  if (!process.env[keyEnv]) {
    throw new Error(`${keyEnv} is not set (aborted pre-dispatch with $0.00 lease charge)`);
  }

  const maxRetries = params.maxRetries ?? 3;
  const estPromptTokens = Math.max(
    128,
    Math.ceil((params.systemPrompt.length + params.userPrompt.length) / 3),
  );
  const spec = SUBJECT_MODEL_SPECS[params.model];

  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalReasoningTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalLatencyMs = 0;
  let lastRes: LiveProviderCallResult | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptCallId = attempt === 0 ? params.callId : `${params.callId}-r${attempt}`;
    const reservation = params.lease.reserveBeforeCall({
      callId: attemptCallId,
      model: params.model,
      promptTokens: estPromptTokens,
      maxOutputTokens: spec.maxOutputTokens,
      retryMarginMultiplier: DEFAULT_MATCHED_CONTROLS.retryMarginMultiplier,
      cellKey: params.cellKey,
    });

    let attemptRes: Omit<LiveProviderCallResult, 'retries'> | null = null;
    let fetchErr: unknown = null;
    try {
      attemptRes = await callSingleProviderOnce(
        params.model,
        params.systemPrompt,
        params.userPrompt,
        undefined,
        params.fetcher,
        params.timeoutMs,
      );
    } catch (err) {
      fetchErr = err;
    }

    if (fetchErr !== null || !attemptRes) {
      params.lease.chargeReservation(reservation.reservationId);
      totalCostUsd = Number((totalCostUsd + reservation.reservedWorstCaseUsd).toFixed(8));
      lastRes = {
        model: params.model,
        responseModel: null,
        httpStatus: 0,
        rawText: '',
        finishRaw: null,
        stopReason: 'error',
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        reasoningTokens: totalReasoningTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens,
        actualCostUsd: totalCostUsd,
        latencyMs: Number(totalLatencyMs.toFixed(2)),
        empty200: false,
        retries: attempt,
        infraError: true,
        infraErrorCode: fetchErr instanceof Error ? fetchErr.name : 'FETCH_ERROR',
      };
      if (attempt === maxRetries) return lastRes;
      await new Promise(r => setTimeout(r, params.retryDelayMs ?? Math.min(20_000, 1_500 * (attempt + 1))));
      continue;
    }

    totalInputTokens += attemptRes.inputTokens;
    totalOutputTokens += attemptRes.outputTokens;
    totalReasoningTokens += attemptRes.reasoningTokens;
    totalCacheReadTokens += attemptRes.cacheReadTokens;
    totalCacheWriteTokens += attemptRes.cacheWriteTokens;
    totalLatencyMs += attemptRes.latencyMs;

    let attemptSettledUsd: number;
    if (!attemptRes.infraError) {
      params.lease.settle(reservation.reservationId, attemptRes.actualCostUsd);
      attemptSettledUsd = attemptRes.actualCostUsd;
      totalCostUsd = Number((totalCostUsd + attemptSettledUsd).toFixed(8));
      return {
        ...attemptRes,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        reasoningTokens: totalReasoningTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens,
        actualCostUsd: totalCostUsd,
        latencyMs: Number(totalLatencyMs.toFixed(2)),
        retries: attempt,
      };
    }

    // Error or missing usage / empty 200: settle exact billed USD ONLY when HTTP 200 reported valid usage;
    // settle $0 ONLY on explicit unbilled HTTP 429 rate-limit rejections; fail-closed charge on HTTP 503 and all other errors.
    if (attemptRes.httpStatus === 200 && attemptRes.infraErrorCode !== 'MISSING_USAGE' && attemptRes.actualCostUsd > 0) {
      params.lease.settle(reservation.reservationId, attemptRes.actualCostUsd);
      attemptSettledUsd = attemptRes.actualCostUsd;
    } else if (attemptRes.httpStatus === 429) {
      params.lease.settle(reservation.reservationId, 0);
      attemptSettledUsd = 0;
    } else {
      params.lease.chargeReservation(reservation.reservationId);
      attemptSettledUsd = reservation.reservedWorstCaseUsd;
    }

    totalCostUsd = Number((totalCostUsd + attemptSettledUsd).toFixed(8));
    lastRes = {
      ...attemptRes,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      reasoningTokens: totalReasoningTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      actualCostUsd: totalCostUsd,
      latencyMs: Number(totalLatencyMs.toFixed(2)),
      retries: attempt,
    };

    const retryable = attemptRes.httpStatus === 429 || attemptRes.httpStatus >= 500 || attemptRes.infraErrorCode === 'EMPTY_200';
    if (!retryable || attempt === maxRetries) return lastRes;
    await new Promise(r => setTimeout(r, params.retryDelayMs ?? Math.min(20_000, 1_500 * (attempt + 1))));
  }
  return lastRes!;
}

/**
 * 1-call live API preflight per subject model: verifies HTTP 200, non-empty JSON reply,
 * and valid usage accounting before starting any full wave.
 */
export async function runLiveLlmPreflights(
  lease: AtomicFailClosedLease,
  opts: { fetcher?: LiveProviderFetcher } = {},
): Promise<{
  allOk: boolean;
  providers: Array<{
    model: EvalSubjectModel;
    responseModel: string | null;
    httpStatus: number;
    finishReason: string | null;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    unitCallUsd: number;
    latencyMs: number;
    ok: boolean;
    error: string | null;
  }>;
}> {
  // Validate all required API keys BEFORE dispatching any provider call so partial missing keys spend $0.00.
  const missingKeys = EVAL_SUBJECT_MODELS.map(requiredApiKeyEnvVar).filter(k => !process.env[k]);
  if (missingKeys.length > 0) {
    throw new Error(`Missing required provider API key(s): ${missingKeys.join(', ')} (aborted pre-dispatch with $0.00 lease charge)`);
  }

  const settled = await Promise.allSettled(
    EVAL_SUBJECT_MODELS.map(async (model) => {
      const res = await executeLeasedModelCall({
        lease,
        callId: `preflight-${model}`,
        cellKey: 'preflight',
        model,
        systemPrompt: 'Reply ONLY with valid JSON: {"ok":true}',
        userPrompt: 'Health check. Reply with {"ok":true}.',
        maxRetries: 1,
        fetcher: opts.fetcher,
      });
      const ok = !res.infraError && res.httpStatus === 200 && res.rawText.trim().length > 0;
      return {
        model,
        responseModel: res.responseModel,
        httpStatus: res.httpStatus,
        finishReason: res.finishRaw,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        reasoningTokens: res.reasoningTokens,
        cacheReadTokens: res.cacheReadTokens,
        cacheWriteTokens: res.cacheWriteTokens,
        unitCallUsd: res.actualCostUsd,
        latencyMs: res.latencyMs,
        ok,
        error: ok ? null : (res.infraErrorCode ?? res.rawText.slice(0, 160)),
      };
    }),
  );
  const firstErr = settled.find(s => s.status === 'rejected');
  if (firstErr && firstErr.status === 'rejected') {
    throw firstErr.reason;
  }
  const results = settled.map(s => (s as PromiseFulfilledResult<any>).value);
  return {
    allOk: results.every(r => r.ok),
    providers: results,
  };
}

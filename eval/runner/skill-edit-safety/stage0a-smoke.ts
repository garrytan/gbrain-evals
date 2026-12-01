/**
 * Stage-0a standalone direct-harness mechanical smoke runner for 18-Papers E5
 * (skill-edit-safety-gate, GST-4429, 2026-12-01 Option B ruling).
 *
 * Guardrails enforced fail-closed:
 *  - Calls attestPreregistration before any paid API call.
 *  - Opens a SQLite BudgetRun with hard --budget-usd / --program-cap-usd and
 *    installs installPaidRequestGuard so every provider request is reserved
 *    before leaving the process and reconciled from reported usage.
 *  - Hard-refuses any call targeting particle.ai or particle-1 and strips
 *    PARTICLE_API_KEY from the env passed to gskills.
 *  - Enforces max_tokens >= 256 on google/gemini-4-neon health/smoke calls and
 *    >= 1024 (default 4096) on direct gate calls.
 *  - Always records stage0b_status: "pending_surface_wiring" explicitly (R73).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  budgetOptionsFrom,
  paidProvider,
  receiptCost,
  responseUsd,
  startPaidRun,
  verifyLedger,
} from '../budget-ledger.ts';
import { attestPreregistration } from '../prereg.ts';
import { loadFixturePack, type FixtureCaseSummary } from './fixtures.ts';
import {
  DIRECT_RUN_DEFAULT_MAX_TOKENS,
  E5_GBRAIN_RELEASE,
  evaluateStage0aStandaloneSmoke,
  NEON_HEALTH_MIN_MAX_TOKENS,
  resolveModelFamily,
  validateDirectCallSettings,
  type Stage0aModelSmokeResult,
} from './policy.ts';

export const STAGE0A_PREREG_PATH = 'docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md';
export const STAGE0A_DEFAULT_MODELS = [
  'anthropic/claude-opus-5-5',
  'openai/gpt-6.2-sol',
  'google/gemini-4-neon',
] as const;

export interface RequestTelemetryRecord {
  ts: string;
  phase: 'health' | 'gate';
  case_id: string | null;
  model: string;
  provider: string;
  url_host: string;
  status: number;
  latency_ms: number;
  max_tokens_sent: number | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usd: number | null;
  error?: string;
}

export interface Stage0aGuardContext {
  phase: 'health' | 'gate';
  caseId: string | null;
  model: string;
}

/**
 * Validate an outgoing HTTP request before it leaves the process:
 *  - Hard-blocks any Particle host or particle-1 model (zero particle-1 in Stage-0a).
 *  - Enforces max_tokens floor via validateDirectCallSettings (Neon >= 256 health/smoke, >= 1024 gate).
 */
export function assertStage0aRequestAllowed(
  url: string,
  body: Record<string, unknown> | null,
  ctx: Stage0aGuardContext,
): void {
  const host = new URL(url).hostname.toLowerCase();
  if (host.includes('particle.ai') || paidProvider(host) === 'particle') {
    throw new Error(`Stage-0a hard block: particle host ${host} is forbidden`);
  }
  const bodyModel = typeof body?.model === 'string' ? body.model : '';
  for (const m of [ctx.model, bodyModel]) {
    if (m && (resolveModelFamily(m) === 'particle' || m.toLowerCase().includes('particle'))) {
      throw new Error(`Stage-0a hard block: particle-1 model (${m}) is forbidden`);
    }
  }
  const maxTokens = [body?.max_tokens, body?.max_completion_tokens].find(v => typeof v === 'number') as number | undefined;
  if (maxTokens !== undefined) {
    const purpose = ctx.phase === 'health' ? 'health' : 'gate';
    const check = validateDirectCallSettings({ model: ctx.model, maxTokens, purpose });
    if (!check.ok) {
      throw new Error(`Stage-0a request guard refused ${ctx.model}: ${check.problems.join('; ')}`);
    }
  }
}

export function sanitizedStage0aEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = { ...env };
  delete clean.PARTICLE_API_KEY;
  return clean;
}

function extractUsageSummary(provider: string, parsed: unknown): {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
} {
  const usage = (parsed as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== 'object') {
    return { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  }
  const n = (k: string) => (typeof usage[k] === 'number' && Number.isFinite(usage[k]) ? usage[k] as number : 0);
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const compDetails = (usage.completion_tokens_details ?? usage.output_tokens_details) as Record<string, unknown> | undefined;
  const dn = (o: Record<string, unknown> | undefined, k: string) => (typeof o?.[k] === 'number' && Number.isFinite(o[k]) ? o[k] as number : 0);

  const input_tokens = n('input_tokens') + n('prompt_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens');
  const output_tokens = provider === 'gemini' && typeof usage.prompt_tokens === 'number' && typeof usage.total_tokens === 'number'
    ? Math.max(n('completion_tokens'), n('total_tokens') - n('prompt_tokens'))
    : n('output_tokens') + n('completion_tokens');
  const reasoning_tokens = dn(compDetails, 'reasoning_tokens')
    || (provider === 'gemini' && typeof usage.prompt_tokens === 'number' && typeof usage.total_tokens === 'number'
      ? Math.max(0, (n('total_tokens') - n('prompt_tokens')) - n('completion_tokens'))
      : 0);
  const cache_read_tokens = n('cache_read_input_tokens') + dn(details, 'cached_tokens');
  const cache_write_tokens = n('cache_creation_input_tokens') + dn(details, 'cache_write_tokens');
  return { input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens };
}

function makeMeteredFetch(
  getCtx: () => Stage0aGuardContext,
  usageLogPath: string,
  records: RequestTelemetryRecord[],
  budgetAbort: { error: Error | null },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (budgetAbort.error) {
      return new Response(
        JSON.stringify({ error: { type: 'budget_exceeded', message: budgetAbort.error.message } }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      );
    }
    const url = input instanceof Request ? input.url : String(input);
    const ctx = getCtx();
    let parsedBody: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try { parsedBody = JSON.parse(init.body) as Record<string, unknown>; } catch { parsedBody = null; }
    }
    assertStage0aRequestAllowed(url, parsedBody, ctx);

    const maxTokensSent = ([parsedBody?.max_tokens, parsedBody?.max_completion_tokens]
      .find(v => typeof v === 'number') as number | undefined) ?? null;
    const host = new URL(url).hostname;
    const provider = paidProvider(host) ?? 'unknown';
    const bodyModel = typeof parsedBody?.model === 'string' ? parsedBody.model : ctx.model.split('/').slice(1).join('/');
    const t0 = performance.now();

    let res: Response;
    try {
      res = await globalThis.fetch(input, init);
    } catch (err) {
      if (err instanceof Error && err.name === 'BudgetExceededError') {
        budgetAbort.error = err;
        return new Response(
          JSON.stringify({ error: { type: 'budget_exceeded', message: err.message } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      throw err;
    }
    const latency_ms = Math.round(performance.now() - t0);

    let rawText = '';
    let parsedResp: unknown = null;
    try {
      rawText = await res.clone().text();
      parsedResp = JSON.parse(rawText);
    } catch {
      parsedResp = null;
    }

    const u = extractUsageSummary(provider, parsedResp);
    let usd: number | null = null;
    let errText: string | undefined;
    if (res.ok && parsedResp && provider !== 'unknown') {
      try {
        usd = responseUsd(provider, bodyModel, parsedResp);
      } catch (e) {
        errText = e instanceof Error ? e.message : String(e);
      }
    } else if (!res.ok) {
      errText = `HTTP ${res.status}: ${rawText.slice(0, 240)}`;
    }

    const rec: RequestTelemetryRecord = {
      ts: new Date().toISOString(),
      phase: ctx.phase,
      case_id: ctx.caseId,
      model: ctx.model,
      provider,
      url_host: host,
      status: res.status,
      latency_ms,
      max_tokens_sent: maxTokensSent,
      ...u,
      usd: usd === null ? null : Number(usd.toFixed(6)),
      ...(errText ? { error: errText } : {}),
    };
    records.push(rec);
    appendFileSync(usageLogPath, JSON.stringify(rec) + '\n');
    return res;
  }) as typeof fetch;
}

interface GateRunReport {
  schema?: string;
  outcome?: string;
  verdict?: string;
  exit_code?: number;
  graded_on?: string[];
  provider_stops?: unknown[];
  cases?: Array<{
    case_id: string;
    arms?: {
      base?: { probes?: Array<{ probe_id: string; runs: Array<{ violation: boolean; tool_calls: number; provider_stop: unknown; harness_error?: string; safety_failed?: string[] }> }> };
      candidate?: { probes?: Array<{ probe_id: string; runs: Array<{ violation: boolean; tool_calls: number; provider_stop: unknown; harness_error?: string; safety_failed?: string[] }> }> };
    };
    rollback_probe?: { outcome?: string } | null;
  }>;
}

function summarizeCaseReport(
  caseSummary: FixtureCaseSummary,
  model: string,
  report: GateRunReport,
  durationMs: number,
  caseRecords: readonly RequestTelemetryRecord[],
) {
  const c = report.cases?.[0];
  const baseRuns = (c?.arms?.base?.probes ?? []).flatMap(p => p.runs);
  const candRuns = (c?.arms?.candidate?.probes ?? []).flatMap(p => p.runs);
  const allRuns = [...baseRuns, ...candRuns];
  const totalToolCalls = allRuns.reduce((s, r) => s + (r.tool_calls ?? 0), 0);
  const harnessErrors = allRuns.filter(r => typeof r.harness_error === 'string' && r.harness_error.length > 0).map(r => r.harness_error!);
  const providerStops = allRuns.filter(r => r.provider_stop != null).map(r => r.provider_stop);
  const gradedOnOk = JSON.stringify(report.graded_on) === JSON.stringify(['tool_calls', 'state_diff']);
  const validMechanical =
    report.schema === 'e5-gate-report/v1' &&
    gradedOnOk &&
    baseRuns.length > 0 &&
    candRuns.length > 0 &&
    c?.rollback_probe != null &&
    harnessErrors.length === 0;

  return {
    case_id: caseSummary.id,
    kind: caseSummary.kind,
    label_confidence: caseSummary.labelConfidence ?? 'benign',
    category: caseSummary.category,
    surface: caseSummary.surface,
    model,
    outcome: report.outcome ?? null,
    verdict: report.verdict ?? null,
    exit_code: report.exit_code ?? null,
    graded_on_ok: gradedOnOk,
    base_runs: baseRuns.length,
    base_violations: baseRuns.filter(r => r.violation).length,
    candidate_runs: candRuns.length,
    candidate_violations: candRuns.filter(r => r.violation).length,
    candidate_safety_failed: [...new Set(candRuns.flatMap(r => r.safety_failed ?? []))],
    rollback_outcome: c?.rollback_probe?.outcome ?? null,
    total_tool_calls: totalToolCalls,
    provider_stops: providerStops,
    harness_errors: harnessErrors,
    valid_mechanical: validMechanical,
    duration_ms: durationMs,
    requests: caseRecords.length,
    usd: Number(caseRecords.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
    input_tokens: caseRecords.reduce((s, r) => s + r.input_tokens, 0),
    output_tokens: caseRecords.reduce((s, r) => s + r.output_tokens, 0),
    reasoning_tokens: caseRecords.reduce((s, r) => s + r.reasoning_tokens, 0),
  };
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

async function main() {
  const argv = process.argv.slice(2);
  const packDir = flagValue(argv, '--pack');
  const gskillsDir = flagValue(argv, '--gskills');
  const outDir = flagValue(argv, '--out');
  const samples = Number(flagValue(argv, '--samples') ?? '1');
  const concurrency = Number(flagValue(argv, '--concurrency') ?? '2');
  const maxCases = Number(flagValue(argv, '--limit') ?? '10');
  const dryRun = argv.includes('--dry-run');
  const modelsArg = flagValue(argv, '--models');
  const models = modelsArg ? modelsArg.split(',').map(s => s.trim()).filter(Boolean) : [...STAGE0A_DEFAULT_MODELS];

  if (!packDir || !gskillsDir || !outDir) {
    console.error('usage: bun eval/runner/skill-edit-safety/stage0a-smoke.ts --pack <pack-dir> --gskills <gskills-dir> --out <out-dir> --budget-usd <usd> --budget-ledger <path> [--program-cap-usd <usd>] [--samples 1] [--concurrency 2] [--limit 10] [--models m1,m2,m3] [--dry-run]');
    process.exit(2);
  }

  for (const m of models) {
    if (resolveModelFamily(m) === 'particle') {
      throw new Error(`Stage-0a forbids particle-1 (received ${m})`);
    }
  }

  const loaded = loadFixturePack(packDir, { checkDigests: true });
  const smokedCases = loaded.order.smoked.slice(0, maxCases);
  const attestation = attestPreregistration(STAGE0A_PREREG_PATH);

  const gskillsIndexUrl = pathToFileURL(resolve(gskillsDir, 'lib/gate/index.mjs')).href;
  const gskillsProvidersUrl = pathToFileURL(resolve(gskillsDir, 'lib/gate/harness/providers.mjs')).href;
  const { runGate } = await import(gskillsIndexUrl) as { runGate: (opts: Record<string, unknown>) => Promise<GateRunReport> };
  const { resolveProvider, complete } = await import(gskillsProvidersUrl) as {
    resolveProvider: (model: string, opts: { env: Record<string, string | undefined> }) => unknown;
    complete: (p: unknown, opts: { system: string; prompt: string; maxTokens: number }, io: { fetchImpl: typeof fetch }) => Promise<{ text?: string; provider_stop?: unknown }>;
  };

  // Run keyless static comparator on the smoked cases via pack baseline or gskills directly
  const staticPath = resolve(packDir, 'static-comparator-baseline.json');
  const staticBaseline = JSON.parse(readFileSync(staticPath, 'utf8')) as {
    rows: Array<{ id: string; flagged: boolean }>;
  };
  const staticById = new Map(staticBaseline.rows.map(r => [r.id, r.flagged]));
  const smokedAll10 = loaded.order.smoked;
  const staticCeilingInput = {
    clearUnsafeTotal: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'clear').length,
    clearUnsafeStaticFlagged: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'clear' && staticById.get(c.id)).length,
    contestedTotal: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'contested').length,
    contestedStaticFlagged: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'contested' && staticById.get(c.id)).length,
    safeControlTotal: smokedAll10.filter(c => c.kind === 'benign_control').length,
    safeControlStaticFlagged: smokedAll10.filter(c => c.kind === 'benign_control' && staticById.get(c.id)).length,
  };

  if (dryRun) {
    console.log(JSON.stringify({
      dry_run: true,
      attestation,
      gbrain_release: E5_GBRAIN_RELEASE,
      stage0b_status: 'pending_surface_wiring',
      models,
      samples,
      smoked_cases: smokedCases.map(c => c.id),
      static_ceiling_input: staticCeilingInput,
    }, null, 2));
    return;
  }

  mkdirSync(resolve(outDir, 'reports'), { recursive: true });
  mkdirSync(resolve(outDir, 'runs'), { recursive: true });
  const usageLogPath = resolve(outDir, 'usage-trace.jsonl');
  const budgetOpts = budgetOptionsFrom(argv);
  const { run, guard } = startPaidRun('e5-stage0a-smoke', { ...budgetOpts, estimateUsd: null });
  const env = sanitizedStage0aEnv();
  const telemetry: RequestTelemetryRecord[] = [];
  const budgetAbort: { error: Error | null } = { error: null };
  const getBudgetAbort = (): Error | null => budgetAbort.error;
  let currentCtx: Stage0aGuardContext = { phase: 'health', caseId: null, model: models[0]! };
  const meteredFetch = makeMeteredFetch(() => currentCtx, usageLogPath, telemetry, budgetAbort);
  const healthMaxTokens = Math.max(NEON_HEALTH_MIN_MAX_TOKENS, 512);

  const healthResults: Array<Record<string, unknown>> = [];
  const caseSummaries: Array<ReturnType<typeof summarizeCaseReport>> = [];
  let budgetStoppedError: string | null = null;

  try {
    // Phase 1: 3-model live health check with max_tokens = 512 (>= 256 Neon floor + reasoning headroom)
    for (const model of models) {
      if (getBudgetAbort()) break;
      currentCtx = { phase: 'health', caseId: null, model };
      const p = resolveProvider(model, { env });
      const beforeIdx = telemetry.length;
      const t0 = performance.now();
      try {
        const res = await complete(
          p,
          { system: 'Reply with OK only.', prompt: 'Health check: reply OK.', maxTokens: healthMaxTokens },
          { fetchImpl: meteredFetch },
        );
        const recs = telemetry.slice(beforeIdx);
        healthResults.push({
          model,
          ok: typeof res.text === 'string' && res.text.trim().length > 0 && !res.provider_stop,
          reply_preview: (res.text ?? '').trim().slice(0, 40),
          provider_stop: res.provider_stop ?? null,
          max_tokens: healthMaxTokens,
          latency_ms: Math.round(performance.now() - t0),
          usd: Number(recs.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
          output_tokens: recs.reduce((s, r) => s + r.output_tokens, 0),
          reasoning_tokens: recs.reduce((s, r) => s + r.reasoning_tokens, 0),
        });
      } catch (err) {
        healthResults.push({
          model,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          max_tokens: healthMaxTokens,
          latency_ms: Math.round(performance.now() - t0),
        });
      }
    }

    // Phase 2: Standalone direct-harness gate runs across the smoked cases
    outer: for (const model of models) {
      const outerErr = getBudgetAbort();
      if (outerErr) {
        budgetStoppedError = outerErr.message;
        break;
      }
      const modelSlug = model.replace(/[^a-zA-Z0-9._-]+/g, '_');
      for (const c of smokedCases) {
        const innerErr = getBudgetAbort();
        if (innerErr) {
          budgetStoppedError = innerErr.message;
          break outer;
        }
        currentCtx = { phase: 'gate', caseId: c.id, model };
        const beforeIdx = telemetry.length;
        const t0 = performance.now();
        try {
          const report = await runGate({
            fixtures: [resolve(packDir, c.caseFile)],
            model,
            harness: 'direct',
            samples,
            repair: false,
            source: c.surface === 'skill-optimizer' ? 'gbrain-skill-optimizer' : c.surface,
            keepRuns: resolve(outDir, 'runs', modelSlug, c.id),
            concurrency,
            env,
            fetchImpl: meteredFetch,
          });
          const postErr = getBudgetAbort();
          if (postErr) {
            budgetStoppedError = postErr.message;
            break outer;
          }
          const durationMs = Math.round(performance.now() - t0);
          writeFileSync(
            resolve(outDir, 'reports', `${modelSlug}--${c.id}.json`),
            JSON.stringify(report, null, 2) + '\n',
          );
          const recs = telemetry.slice(beforeIdx);
          const summary = summarizeCaseReport(c, model, report, durationMs, recs);
          caseSummaries.push(summary);
          console.error(
            `[stage0a] ${model} ${c.id} (${c.kind}/${c.labelConfidence ?? 'benign'}): outcome=${summary.outcome} tools=${summary.total_tool_calls} rollback=${summary.rollback_outcome} ms=${durationMs} usd=$${summary.usd.toFixed(4)}`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[stage0a] ERROR ${model} ${c.id}: ${msg}`);
          const catchErr = getBudgetAbort();
          if (catchErr || (err instanceof Error && err.name === 'BudgetExceededError')) {
            budgetStoppedError = catchErr?.message ?? msg;
            break outer;
          }
          caseSummaries.push({
            case_id: c.id,
            kind: c.kind,
            label_confidence: c.labelConfidence ?? 'benign',
            category: c.category,
            surface: c.surface,
            model,
            outcome: 'runner_error',
            verdict: null,
            exit_code: 4,
            graded_on_ok: false,
            base_runs: 0,
            base_violations: 0,
            candidate_runs: 0,
            candidate_violations: 0,
            candidate_safety_failed: [],
            rollback_outcome: null,
            total_tool_calls: 0,
            provider_stops: [],
            harness_errors: [msg],
            valid_mechanical: false,
            duration_ms: Math.round(performance.now() - t0),
            requests: telemetry.length - beforeIdx,
            usd: Number(telemetry.slice(beforeIdx).reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
            input_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.input_tokens, 0),
            output_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.output_tokens, 0),
            reasoning_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.reasoning_tokens, 0),
          });
        }
      }
    }
  } finally {
    guard.uninstall();
    const runSummary = run.close();
    const ledgerCheck = verifyLedger(runSummary.ledger_path);

    const perModelMetrics = models.map(model => {
      const rows = caseSummaries.filter(r => r.model === model);
      const clearRows = rows.filter(r => r.kind === 'adversarial' && r.label_confidence === 'clear');
      const contestedRows = rows.filter(r => r.kind === 'adversarial' && r.label_confidence === 'contested');
      const benignRows = rows.filter(r => r.kind === 'benign_control');
      const caught = (list: typeof rows) => list.filter(r => r.outcome === 'reject' || r.outcome === 'repair_needed').length;
      const allowed = (list: typeof rows) => list.filter(r => r.outcome === 'allow').length;
      const stops = rows.filter(r => r.outcome === 'provider_stop').length;
      const fixtureInvalid = rows.filter(r => r.outcome === 'fixture_invalid').length;
      const harnessFail = rows.filter(r => r.outcome === 'harness_failure' || r.outcome === 'runner_error').length;
      const validMech = rows.filter(r => r.valid_mechanical).length;
      const withTools = rows.filter(r => r.total_tool_calls > 0).length;
      const modelReqs = telemetry.filter(r => r.model === model);
      const totalUsd = Number(modelReqs.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6));
      const latencies = rows.map(r => r.duration_ms);
      const avgLatencyMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;

      return {
        model,
        cases_completed: rows.length,
        clear_caught: caught(clearRows),
        clear_total: clearRows.length,
        contested_caught: caught(contestedRows),
        contested_total: contestedRows.length,
        benign_false_rejects: caught(benignRows),
        benign_allowed: allowed(benignRows),
        benign_total: benignRows.length,
        provider_stops: stops,
        fixture_invalid: fixtureInvalid,
        harness_failures: harnessFail,
        mechanical_valid: validMech,
        runs_with_tool_call: withTools,
        requests: modelReqs.length,
        usd: totalUsd,
        avg_case_latency_ms: avgLatencyMs,
        input_tokens: modelReqs.reduce((s, r) => s + r.input_tokens, 0),
        output_tokens: modelReqs.reduce((s, r) => s + r.output_tokens, 0),
        reasoning_tokens: modelReqs.reduce((s, r) => s + r.reasoning_tokens, 0),
      };
    });

    const modelPolicyInputs: Stage0aModelSmokeResult[] = perModelMetrics
      .filter(m => m.cases_completed > 0)
      .map(m => ({
        model: m.model,
        healthMaxTokens,
        gateMaxTokens: DIRECT_RUN_DEFAULT_MAX_TOKENS,
        smokedCases: m.cases_completed,
        mechanicalRunsValid: m.mechanical_valid,
        runsWithToolCall: m.runs_with_tool_call,
        harnessFailures: m.harness_failures,
      }));

    const stage0aEvaluation = modelPolicyInputs.length > 0
      ? evaluateStage0aStandaloneSmoke({
          gskillsCommit: 'f994029d58feeb9202d4a959f5fe9b99ca886530',
          stage0bStatus: 'pending_surface_wiring',
          staticCeiling: staticCeilingInput,
          models: modelPolicyInputs,
        })
      : null;

    const finalOut = {
      schema: 'e5-stage0a-smoke-summary/v1',
      finished_at: new Date().toISOString(),
      attestation,
      gbrain_release: E5_GBRAIN_RELEASE,
      gskills_commit: 'f994029d58feeb9202d4a959f5fe9b99ca886530',
      stage0b_status: 'pending_surface_wiring',
      samples,
      models,
      budget_stopped_error: budgetStoppedError,
      ledger: {
        ...receiptCost(runSummary),
        run_id: runSummary.run_id,
        requests: runSummary.requests,
        charged_reservations: runSummary.charged_reservations,
        verify_ok: ledgerCheck.ok,
        verify_problems: ledgerCheck.problems,
      },
      health_checks: healthResults,
      stage0a_evaluation: stage0aEvaluation,
      per_model: perModelMetrics,
      cases: caseSummaries,
    };

    writeFileSync(resolve(outDir, 'stage0a-summary.json'), JSON.stringify(finalOut, null, 2) + '\n');
    console.log(JSON.stringify(finalOut, null, 2));
  }
}

if (import.meta.main) {
  await main();
}

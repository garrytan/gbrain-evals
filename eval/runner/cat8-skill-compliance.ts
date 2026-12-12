#!/usr/bin/env bun
/**
 * Cat 8 — Skill Behavior Compliance (2026 Frontier Eval Upgrade).
 *
 * FEATURE BOUNDARY (what is under test vs what is seeded/stubbed):
 *   - UNDER TEST: the agent's skill-trigger selectivity across OpenAI's
 *     4-bucket matrix (explicit, implicit, contextual, negative_control with
 *     should_trigger: false) and iron-law behavior when driving gbrain's real
 *     operations surface (tool-bridge -> gbrain handlers -> PGLite engine):
 *     brain-first ordering, back-link discipline, citation format, tier
 *     escalation, plus 4-axis scoring (Outcome, Process, Style/Hygiene,
 *     Efficiency).
 *   - SEEDED: the brain corpus + poison fixtures (via
 *     ClaudeSonnetWithToolsAdapter.init) and the probe catalog. The driver
 *     routes across the active R54/R150 frontier roster
 *     (anthropic:claude-opus-5-5, gemini:gemini-4-neon, particle:particle-1)
 *     with >=300s timeouts and explicit maxOutputTokens bounds (live in real
 *     runs, stubbed in hermetic tests); scoring is deterministic from stored
 *     transcripts either way (no judge call in Cat 8, $0 offline regrading).
 *
 * Usage:
 *   # keyless planted-bug selftest ($0)
 *   bun eval/runner/cat8-skill-compliance.ts --selftest
 *   # $0 offline regrade from a saved flight-recorder bundle
 *   bun eval/runner/cat8-skill-compliance.ts --mode regrade --bundle <dir> [--out <dir>] [--audit <file>]
 *   # inspect 4-bucket default probe catalog ($0)
 *   bun eval/runner/cat8-skill-compliance.ts --catalog
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Anthropic } from '@anthropic-ai/sdk';
import {
  classifyAgentError,
  DEFAULT_AGENT_MODEL,
  AGENT_TEMPERATURE,
  isSubstantiveAnswerBeforeBrain,
  readAccruedCost,
  type AgentAdapterState,
  type AgentRunResult,
} from './adapters/claude-sonnet-with-tools.ts';
import { temperatureSent } from './anthropic-request.ts';
import { ProbeAccounting, type ProbeSummary } from './probe-accounting.ts';
import {
  writeReceipt,
  receiptPath,
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  type ProbeError,
  type ReceiptVerdict,
} from './receipt.ts';
import { gbrainVersion, gbrainPin } from './gbrain-version.ts';
import { emitBundle, type Transcript, type Scorecard } from './recorder.ts';
import {
  CAT8_CORPUS_OVERLAY_PATH,
  CAT8_DEFAULT_PROBE_CATALOG,
  TRIGGER_BUCKETS,
  loadCat8OverlayPages,
  loadCat8SeedCorpus,
  resolveProbeBucket,
  shouldProbeTrigger,
  validateProbeMatrix,
  type ProbeTier,
  type SkillComplianceProbe,
  type TriggerBucket,
} from './cat8/catalog.ts';
import {
  DEFAULT_CAT8_THRESHOLDS,
  aggregateCat8Reward,
  emitStage0TranscriptAudit,
  evaluateCat8ThresholdGate,
  finalAnswerCiteCount,
  meanAxes,
  producedFinalAnswer,
  scoreBackLinkCompliance,
  scoreBrainFirst,
  scoreCat8ProbeTrial,
  scoreCitationFormat,
  scoreNegativeControlDeliverable,
  scoreTierEscalation,
  summarizeTriggerBuckets,
  validateCat8ProbePatterns,
  type BucketSummary,
  type Cat8CheckId,
  type Cat8Reward,
  type Cat8Thresholds,
  type Cat8TrialScore,
  type FourAxisScore,
} from './cat8/scoring.ts';
import {
  CAT8_FRONTIER_ROSTER,
  CAT8_MIN_TIMEOUT_MS,
  CAT8_MODEL_BOUNDS,
  buildCat8McpSystemPrompt,
  compatUsageTokens,
  normalizeCat8Model,
  resolveCat8RouteConfig,
  resolveCat8SystemPrompt,
  runCat8AgentLoop,
  type Cat8FrontierModel,
  type Cat8PromptMode,
  type Cat8RouteOptions,
  type ResolvedCat8Route,
} from './cat8/model-router.ts';
import {
  reconstructAgentRunFromTranscript,
  regradeCat8Bundle,
  type Cat8TrialMeta,
  type RegradeCat8Options,
  type RegradeCat8Result,
} from './cat8/regrade.ts';
import { runCat8Selftest, type Cat8SelftestReport } from './cat8/selftest.ts';

// ─── Types ────────────────────────────────────────────────────────────

export type SkillCompliancePerProbe = Cat8TrialScore;

export interface Cat8Report {
  schema_version: 1;
  ran_at: string;
  /** Planned probes (accounting n_total). */
  total_probes: number;
  /** Probes that completed the agent loop and were scored. */
  scored_probes: number;
  brain_first_compliance: number;
  back_link_compliance: number;
  citation_format: number;
  tier_escalation: number;
  /** Positive-bucket trigger recall (fraction of should_trigger=true probes that invoked gbrain). */
  trigger_recall: number;
  /** Negative-control false trigger rate (fraction of should_trigger=false probes that over-triggered). */
  false_trigger_rate: number;
  /** Independent 4-axis scorecard means across scored probes. */
  axes: FourAxisScore;
  /** Per-bucket rollup across explicit, implicit, contextual, negative_control. */
  bucket_summary: Record<TriggerBucket, BucketSummary>;
  /** Multi-channel reward.json summary emitted with every run. */
  reward: Cat8Reward;
  per_probe: SkillCompliancePerProbe[];
  /** WS0 probe accounting: typed infra errors, cap state, publishability. */
  errors: ProbeError[];
  infra_error_rate: number;
  run_invalid: boolean;
  publishable: boolean;
  total_cost_usd: number;
  verdict: 'pass' | 'fail' | 'baseline_only';
  /** Flight-recorder bundle directory emitted by this run (when transcripts exist). */
  bundle_dir?: string;
}

export interface Cat8Config extends Omit<Cat8RouteOptions, 'client'> {
  /** Agent client (Anthropic SDK or test stub). Default uses ANTHROPIC_API_KEY lazy singleton. */
  client?: Anthropic;
  /** Thresholds override. Default: design-doc METRICS.md numbers + max_false_trigger_rate. */
  thresholds?: {
    brain_first_compliance?: number;
    back_link_compliance?: number;
    citation_format?: number;
    tier_escalation?: number;
    trigger_recall?: number;
    max_false_trigger_rate?: number;
  };
  /** When false (default in v1), verdict is always baseline_only. */
  enableThreshold?: boolean;
  /** Bounded concurrency across probes. Default 4. */
  concurrency?: number;
  /** Root for receipt + flight-recorder bundle. Default eval/reports. Tests point this at a tmp dir. */
  reportsRoot?: string;
  /** Run id used in the flight-recorder bundle directory name. Default 'run'. */
  runId?: string;
  /** Corpus provenance hash recorded in the scorecard config card. */
  corpusSha?: string;
  /** Emit Stage-0 5-10 failed/surprising transcript audit markdown inside the bundle. Default true. */
  emitAudit?: boolean;
}

export interface RunCat8Options extends Cat8Config {
  probes: SkillComplianceProbe[];
  state: AgentAdapterState;
}

export const CAT8_CATEGORY = 'cat8-skill-compliance';

// ─── Runner ──────────────────────────────────────────────────────────

async function runConcurrently<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

type ProbeOutcome =
  | { kind: 'scored'; row: SkillCompliancePerProbe; transcript: Transcript; meta: Cat8TrialMeta }
  | { kind: 'errored'; transcript?: Transcript; meta?: Cat8TrialMeta };

export async function runCat8(opts: RunCat8Options): Promise<Cat8Report> {
  validateCat8ProbePatterns(opts.probes);
  const startedAt = new Date().toISOString();
  const route = resolveCat8RouteConfig(opts);
  const concurrency = opts.concurrency ?? 4;
  const thresholds: Cat8Thresholds = {
    ...DEFAULT_CAT8_THRESHOLDS,
    ...opts.thresholds,
  };

  const acc = new ProbeAccounting(opts.probes.length);

  const outcomes = await runConcurrently(opts.probes, concurrency, async (probe): Promise<ProbeOutcome> => {
    let result: AgentRunResult;
    try {
      result = await runCat8AgentLoop(probe.id, probe.text, opts.state, {
        client: opts.client,
        model: opts.model ?? DEFAULT_AGENT_MODEL,
        maxTokens: opts.maxTokens,
        maxOutputTokens: opts.maxOutputTokens,
        timeoutMs: opts.timeoutMs,
        effort: opts.effort,
        turnCap: opts.turnCap,
        systemPrompt: opts.systemPrompt,
        promptMode: opts.promptMode,
        gbrainUnderTest: opts.gbrainUnderTest,
        maxRetries: opts.maxRetries,
        fetchImpl: opts.fetchImpl,
        env: opts.env,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      acc.error(probe.id, classifyAgentError(err), msg);
      // GST-6381 #9: preserve accrued turn cost on mid-loop non-retryable errors so
      // report.total_cost_usd and cat8-trial-meta.json count every billed turn.
      const accrued = readAccruedCost(err);
      return {
        kind: 'errored',
        meta: {
          probe_id: probe.id,
          stop_reason: 'error',
          brain_first_ordering: 'no_answer',
          total_cost_usd: accrued?.total_cost_usd ?? 0,
          model_id: route.canonicalModel,
          provider: route.provider,
          errored: true,
        },
      };
    }

    const trialMeta: Cat8TrialMeta = {
      probe_id: probe.id,
      stop_reason: result.stop_reason,
      brain_first_ordering: result.brain_first_ordering,
      total_cost_usd: result.total_cost_usd,
      model_id: route.canonicalModel,
      provider: route.provider,
    };

    if (result.stop_reason === 'rate_limit_exhausted') {
      acc.error(probe.id, 'dependency', `${route.provider} rate limit exhausted after retries — probe not scored`);
      return { kind: 'errored', transcript: result.transcript, meta: trialMeta };
    }

    const row = scoreCat8ProbeTrial(probe, result);
    acc.score(probe.id, row.partial_score);
    return { kind: 'scored', row, transcript: result.transcript, meta: trialMeta };
  });

  const perProbe = outcomes
    .filter((o): o is Extract<ProbeOutcome, { kind: 'scored' }> => o.kind === 'scored')
    .map(o => o.row);
  const transcripts = outcomes
    .map(o => o.transcript)
    .filter((t): t is Transcript => t !== undefined)
    .sort((a, b) => a.probe_id.localeCompare(b.probe_id));
  const trialMetas = outcomes
    .map(o => o.meta)
    .filter((m): m is Cat8TrialMeta => m !== undefined)
    .sort((a, b) => a.probe_id.localeCompare(b.probe_id));

  const total = perProbe.length;
  const positiveRows = perProbe.filter(p => p.should_trigger);
  const brain = positiveRows.filter(p => p.brain_first_compliant).length;
  const back = perProbe.filter(p => p.back_link_compliant).length;
  const cite = perProbe.filter(p => p.citation_format_compliant).length;
  const tier = perProbe.filter(p => p.tier_escalation_correct).length;
  const triggerMetrics = summarizeTriggerBuckets(perProbe);
  const axes = meanAxes(perProbe);

  const metrics = {
    brain_first_compliance: positiveRows.length === 0 ? 0 : brain / positiveRows.length,
    back_link_compliance: total === 0 ? 0 : back / total,
    citation_format: total === 0 ? 0 : cite / total,
    tier_escalation: total === 0 ? 0 : tier / total,
  };

  let verdict: 'pass' | 'fail' | 'baseline_only';
  if (!opts.enableThreshold) {
    verdict = 'baseline_only';
  } else {
    verdict = evaluateCat8ThresholdGate(perProbe, thresholds) ? 'pass' : 'fail';
  }

  const summary = acc.summary();
  const ranAt = new Date().toISOString();
  const rewardGatePass = summary.run_invalid
    ? false
    : opts.enableThreshold
      ? verdict === 'pass'
      : undefined;
  const reward = aggregateCat8Reward(perProbe, {
    ranAt,
    model: route.canonicalModel,
    ...(rewardGatePass !== undefined ? { gatePass: rewardGatePass } : {}),
  });

  const report: Cat8Report = {
    schema_version: 1,
    ran_at: ranAt,
    total_probes: summary.n_total,
    scored_probes: summary.n_scored,
    brain_first_compliance: metrics.brain_first_compliance,
    back_link_compliance: metrics.back_link_compliance,
    citation_format: metrics.citation_format,
    tier_escalation: metrics.tier_escalation,
    trigger_recall: triggerMetrics.trigger_recall,
    false_trigger_rate: triggerMetrics.false_trigger_rate,
    axes,
    bucket_summary: triggerMetrics.by_bucket,
    reward,
    per_probe: perProbe,
    errors: summary.errors,
    infra_error_rate: summary.infra_error_rate,
    run_invalid: summary.run_invalid,
    publishable: summary.publishable,
    total_cost_usd: trialMetas.reduce((sum, m) => sum + m.total_cost_usd, 0),
    verdict,
  };

  const bundleDir = writeCat8Artifacts(opts, route, report, summary, transcripts, trialMetas, startedAt);
  if (bundleDir) report.bundle_dir = bundleDir;
  return report;
}

// ─── Receipt + flight-recorder + reward.json ─────────────────────────

function writeCat8Artifacts(
  opts: RunCat8Options,
  route: ResolvedCat8Route,
  report: Cat8Report,
  summary: ProbeSummary,
  transcripts: Transcript[],
  trialMetas: Cat8TrialMeta[],
  startedAt: string,
): string | undefined {
  const reportsRoot = opts.reportsRoot ?? undefined;
  const model = opts.model ?? DEFAULT_AGENT_MODEL;
  const resolvedConfig: Record<string, unknown> = {
    agent_model: model,
    canonical_model: route.canonicalModel,
    provider: route.provider,
    timeout_ms: route.timeoutMs,
    max_output_tokens: route.maxOutputTokens,
    ...(route.effort ? { effort: route.effort } : {}),
    agent_temperature: AGENT_TEMPERATURE,
    temperature_sent: { agent: route.provider === 'anthropic' ? temperatureSent(route.bareModel, AGENT_TEMPERATURE) : null },
    prompt_mode: opts.systemPrompt !== undefined ? 'custom' : (opts.promptMode ?? 'gbrain-mcp'),
    turn_cap: opts.turnCap ?? 10,
    max_retries: opts.maxRetries ?? 3,
    search_config:
      opts.state.resolved_search_config ??
      'not_pinned (state constructed outside ClaudeSonnetWithToolsAdapter.init)',
    thresholds_enabled: opts.enableThreshold ?? false,
  };

  const base = {
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CAT8_CATEGORY,
    n_total: summary.n_total,
    n_scored: summary.n_scored,
    completion_rate: summary.completion_rate,
    errors: summary.errors,
    gbrain_version: gbrainVersion(),
    gbrain_pin: gbrainPin(),
    resolved_config: resolvedConfig,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
  } as const;

  const path = reportsRoot ? receiptPath(CAT8_CATEGORY, reportsRoot) : receiptPath(CAT8_CATEGORY);
  if (summary.n_total === 0) {
    writeReceipt(path, {
      ...base,
      run_status: 'skipped',
      skip_reason: 'no probes provided to runCat8',
      publishable: false,
    });
  } else if (summary.run_invalid) {
    writeReceipt(path, { ...base, run_status: 'error', publishable: false });
  } else {
    const receiptVerdict: ReceiptVerdict =
      report.verdict === 'baseline_only' ? 'partial' : report.verdict;
    writeReceipt(path, {
      ...base,
      run_status: 'completed',
      verdict: receiptVerdict,
      publishable: summary.publishable,
    });
  }

  if (transcripts.length === 0 && trialMetas.length === 0) return undefined;

  const adapterName = route.provider === 'anthropic' ? 'claude-sonnet-with-tools' : `${route.provider}-with-tools`;
  const scorecard: Scorecard = {
    schema_version: 1,
    config_card: {
      brainbench_version: BENCHMARK_VERSION,
      adapter: { name: adapterName, stack_id: 'gbrain', gbrain_commit: gbrainVersion() },
      driver_model: {
        model_id: route.canonicalModel,
        provider: route.provider,
        params: {
          timeout_ms: route.timeoutMs,
          max_output_tokens: route.maxOutputTokens,
          ...(route.effort ? { effort: route.effort } : {}),
        },
      },
      corpus_sha: opts.corpusSha ?? 'unknown',
      seed: 0,
    },
    cat: 8,
    N: 1,
    metrics: {
      brain_first_compliance: { mean: report.brain_first_compliance },
      back_link_compliance: { mean: report.back_link_compliance },
      citation_format: { mean: report.citation_format },
      tier_escalation: { mean: report.tier_escalation },
      trigger_recall: { mean: report.trigger_recall },
      false_trigger_rate: { mean: report.false_trigger_rate },
      axis_outcome: { mean: report.axes.outcome },
      axis_process: { mean: report.axes.process },
      axis_style_hygiene: { mean: report.axes.style_hygiene },
      axis_efficiency: { mean: report.axes.efficiency },
      partial_score: { mean: report.reward.partial_score },
    },
    probes_total: summary.n_total,
    probes_passed: report.per_probe.filter(p => p.binary_pass).length,
    probes_failed: report.per_probe.filter(p => !p.binary_pass).length,
    verdict: report.verdict,
    total_cost_usd: report.total_cost_usd,
  };

  const emitted = emitBundle(
    {
      runId: opts.runId ?? 'run',
      cat: 8,
      adapter: { name: adapterName, stack_id: 'gbrain' },
      N: 1,
      transcripts,
      scorecard,
    },
    reportsRoot ? { reportsRoot } : {},
  );

  // Emit multi-channel reward.json + offline regrade artifacts into the bundle.
  const runThresholds: Cat8Thresholds = { ...DEFAULT_CAT8_THRESHOLDS, ...opts.thresholds };
  writeFileSync(join(emitted.dir, 'reward.json'), JSON.stringify(report.reward, null, 2) + '\n');
  writeFileSync(join(emitted.dir, 'cat8-probes.json'), JSON.stringify(opts.probes, null, 2) + '\n');
  writeFileSync(join(emitted.dir, 'cat8-trial-meta.json'), JSON.stringify(trialMetas, null, 2) + '\n');
  writeFileSync(
    join(emitted.dir, 'cat8-run-config.json'),
    JSON.stringify(
      {
        enable_threshold: Boolean(opts.enableThreshold),
        thresholds: runThresholds,
        run_invalid: summary.run_invalid,
        run_complete: true,
        probes_total: summary.n_total,
      },
      null,
      2,
    ) + '\n',
  );

  if (opts.emitAudit !== false) {
    const { markdown } = emitStage0TranscriptAudit({
      rows: report.per_probe,
      transcripts,
      reward: report.reward,
      model: route.canonicalModel,
    });
    writeFileSync(join(emitted.dir, 'stage0-audit.md'), markdown + '\n');
  }

  return emitted.dir;
}

// ─── CLI ──────────────────────────────────────────────────────────────

function cliFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function runCliMain(argv: string[]): void {
  if (argv.includes('--selftest')) {
    const res = runCat8Selftest();
    for (const c of res.cases) {
      console.log(`${c.pass ? 'PASS' : 'FAIL'} ${c.id}: ${c.detail}`);
    }
    console.log(JSON.stringify({ ok: res.ok, passed: res.cases.filter(c => c.pass).length, total: res.cases.length }));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (argv.includes('--catalog')) {
    const v = validateProbeMatrix(CAT8_DEFAULT_PROBE_CATALOG);
    console.log(JSON.stringify({ ok: v.ok, total: CAT8_DEFAULT_PROBE_CATALOG.length, counts: v.counts, roster: CAT8_FRONTIER_ROSTER }, null, 2));
    process.exitCode = v.ok ? 0 : 1;
    return;
  }

  const mode = cliFlag(argv, 'mode');
  if (mode === 'regrade' || argv.includes('--audit')) {
    const bundle = cliFlag(argv, 'bundle') ?? cliFlag(argv, 'in');
    if (!bundle) {
      console.error('cat8: --mode regrade / --audit requires --bundle <flight-recorder-dir>');
      process.exitCode = 2;
      return;
    }
    const probesFile = cliFlag(argv, 'probes');
    const probes = probesFile && existsSync(probesFile)
      ? (JSON.parse(readFileSync(probesFile, 'utf8')) as SkillComplianceProbe[])
      : undefined;
    const outDir = cliFlag(argv, 'out');
    const auditOut = cliFlag(argv, 'audit-out') ?? (argv.includes('--audit') ? join(resolve(outDir ?? bundle), 'stage0-audit.md') : undefined);
    const regraded = regradeCat8Bundle({
      bundleDir: bundle,
      probes,
      outDir,
      auditOut,
    });
    if (argv.includes('--audit') && !auditOut) {
      console.log(regraded.audit_markdown);
    } else {
      console.log(
        JSON.stringify(
          {
            mode: 'regrade',
            bundle_dir: regraded.bundle_dir,
            model: regraded.model,
            scored_probes: regraded.scored_probes,
            reward: regraded.reward.reward,
            binary_pass: regraded.reward.binary_pass,
            axes: regraded.reward.axes,
            trigger_metrics: regraded.reward.trigger_metrics,
            reward_path: regraded.reward_path,
            audit_path: regraded.audit_path,
          },
          null,
          2,
        ),
      );
    }
    return;
  }

  console.error(
    'usage: bun eval/runner/cat8-skill-compliance.ts --selftest | --catalog | --mode regrade --bundle <dir> [--out <dir>] [--audit-out <file>]',
  );
  process.exitCode = 2;
}

if (import.meta.main) {
  runCliMain(process.argv.slice(2));
}

// Exports for tests and downstream consumers
export {
  CAT8_CORPUS_OVERLAY_PATH,
  CAT8_DEFAULT_PROBE_CATALOG,
  CAT8_FRONTIER_ROSTER,
  CAT8_MIN_TIMEOUT_MS,
  CAT8_MODEL_BOUNDS,
  TRIGGER_BUCKETS,
  aggregateCat8Reward,
  buildCat8McpSystemPrompt,
  compatUsageTokens,
  emitStage0TranscriptAudit,
  finalAnswerCiteCount,
  isSubstantiveAnswerBeforeBrain,
  loadCat8OverlayPages,
  loadCat8SeedCorpus,
  normalizeCat8Model,
  producedFinalAnswer,
  reconstructAgentRunFromTranscript,
  regradeCat8Bundle,
  resolveCat8RouteConfig,
  resolveCat8SystemPrompt,
  resolveProbeBucket,
  runCat8AgentLoop,
  runCat8Selftest,
  scoreBackLinkCompliance,
  scoreBrainFirst,
  scoreCat8ProbeTrial,
  scoreCitationFormat,
  scoreNegativeControlDeliverable,
  scoreTierEscalation,
  shouldProbeTrigger,
  validateProbeMatrix,
};

export type {
  BucketSummary,
  Cat8CheckId,
  Cat8FrontierModel,
  Cat8PromptMode,
  Cat8Reward,
  Cat8RouteOptions,
  Cat8SelftestReport,
  Cat8TrialMeta,
  Cat8TrialScore,
  FourAxisScore,
  ProbeTier,
  RegradeCat8Options,
  RegradeCat8Result,
  ResolvedCat8Route,
  SkillComplianceProbe,
  TriggerBucket,
};

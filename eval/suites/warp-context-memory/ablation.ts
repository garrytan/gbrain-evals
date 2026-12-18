/**
 * Paired one-at-a-time removal and promising interaction runner (WARP-285329).
 *
 * Evaluates removals from the full software factory bundle (-spec, -research,
 * -second_reviewer, -memory, -captain) and promising interaction cells
 * (distilled_lessons + self_review, memory - research, stale_lesson + second_reviewer,
 * irrelevant + spec_guard, misleading + second_reviewer) on identical tasks and
 * pinned pre-task revisions using the exact same real PGLite gbrain harness, metric
 * schema, frozen hidden behavioral checks, and paired cluster statistics.
 *
 * Stage 4 Gate: fails closed unless constituent discrimination (4-way counterfactual
 * proof + non-empty trial set + W1 anti-leakage + zero blind-packet leakage) passes first.
 */
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  addCostBuckets,
  annotateOutcomeAttribution,
  assertMatchedArmEnvelope,
  computePairedArmDeltas,
  DEFAULT_MATCHED_TOKEN_BUDGET,
  resolveEvidenceScope,
  runCounterfactualDiscriminationProof,
  runSingleTrialOnPglite,
  summarizeTrialsByArm,
  WarpMatchedEnvelopeError,
  WarpPgliteSession,
  WarpSubmissionValidationError,
  zeroCostBuckets,
  type KeylessAgentPolicy,
} from './harness.ts';
import { getWarpTasks } from './tasks.ts';
import {
  FACTORY_ABLATION_ARMS,
  OFFLINE_SIMULATION_CAVEAT,
  WARP_ABLATION_SCHEMA,
  type AblationMatrixReport,
  type CandidateSubmission,
  type FactoryAblationArmId,
  type FactoryBundleConfig,
  type MemoryDocument,
  type NegativeContextClass,
  type WarpBenchmarkTask,
  type WarpTrialMetrics,
} from './types.ts';

export class Stage4GateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage4GateError';
  }
}

export const FACTORY_BUNDLE_CONFIGS: readonly FactoryBundleConfig[] = [
  {
    arm: 'full_factory',
    group: 'baseline',
    description: 'Full factory bundle: spec + distractor filter + repo research + independent second reviewer + pre-task memory (discussions + distilled lessons) + captain coordination.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'minus_spec',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-spec): drops upfront spec acceptance criteria and distractor filtering while keeping research, second reviewer, memory, and captain.',
    spec: false,
    distractor_filter: false,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'minus_research',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-research): skips repo-wide code lookup while keeping spec, second reviewer, memory, and captain.',
    spec: true,
    distractor_filter: true,
    research: false,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'minus_second_reviewer',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-second_reviewer): drops independent reviewer pass while keeping spec, research, memory, and captain.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: false,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'minus_memory',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-memory): removes pre-task discussions and distilled lessons (pinned repo snapshot only).',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'none',
    captain: true,
  },
  {
    arm: 'minus_captain',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-captain): drops captain steer/scope coordination, raising escalation interventions.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'both',
    captain: false,
  },
  {
    arm: 'distilled_lessons_plus_self_review',
    group: 'promising_interaction',
    description: 'Interaction cell (distilled_lessons + self_review): pairs compact distilled lessons with single-window self-introspection instead of second reviewer.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: false,
    self_review: true,
    memory_mode: 'distilled_lessons',
    captain: true,
  },
  {
    arm: 'memory_minus_research',
    group: 'promising_interaction',
    description: 'Interaction cell (memory - research): tests whether pre-task memory alone compensates when repo-wide research is disabled.',
    spec: true,
    distractor_filter: true,
    research: false,
    second_reviewer: false,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'stale_lesson_plus_second_reviewer',
    group: 'promising_interaction',
    description: 'Interaction cell (stale_lesson_control + second_reviewer): tests whether independent repo-grounded second review suppresses stale superseded directives in the deterministic simulation.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'stale_superseded',
    captain: true,
  },
  {
    arm: 'irrelevant_plus_spec_guard',
    group: 'promising_interaction',
    description: 'Interaction cell (irrelevant_context_control + spec_guard): tests whether upfront spec acceptance criteria and distractor filtering suppress irrelevant context contamination and complexity bloat.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: false,
    self_review: false,
    memory_mode: 'irrelevant_distractor',
    captain: true,
  },
  {
    arm: 'misleading_plus_second_reviewer',
    group: 'promising_interaction',
    description: 'Interaction cell (misleading_context_control + second_reviewer): tests whether independent repo-grounded second review suppresses actively misleading directives in the deterministic simulation.',
    spec: true,
    distractor_filter: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'actively_misleading',
    captain: true,
  },
];

function selectBundleDocs(task: WarpBenchmarkTask, cfg: FactoryBundleConfig): MemoryDocument[] {
  switch (cfg.memory_mode) {
    case 'none':
      return [...task.repo_snapshot_docs];
    case 'distilled_lessons':
      return [...task.repo_snapshot_docs, ...task.distilled_lesson_docs];
    case 'both':
      return [...task.repo_snapshot_docs, ...task.prior_discussion_docs, ...task.distilled_lesson_docs];
    case 'stale_superseded':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.stale_superseded];
    case 'irrelevant_distractor':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.irrelevant_distractor];
    case 'actively_misleading':
      return [...task.repo_snapshot_docs, ...task.negative_context_docs.actively_misleading];
  }
}

export interface RunAblationOptions {
  stage: 'pilot' | 'full';
  arms?: readonly FactoryAblationArmId[];
  tasks?: readonly WarpBenchmarkTask[];
  modelId?: string;
  tokenBudget?: number;
  externalSubmissions?: Map<string, CandidateSubmission>;
  seed?: number;
}

const ALL_NEGATIVE_CLASSES: readonly NegativeContextClass[] = [
  'stale_superseded',
  'irrelevant_distractor',
  'actively_misleading',
];

/**
 * Run the paired one-at-a-time factory removal + interaction matrix on real local PGLite gbrain.
 * Stage 4 Gate fails closed if tasks/configs are empty, counterfactual discrimination fails,
 * or W1 / blind-packet checks fail.
 */
export async function runPairedAblationMatrix(opts: RunAblationOptions): Promise<AblationMatrixReport> {
  const tasks = opts.tasks ? [...opts.tasks] : getWarpTasks(opts.stage);
  const allowedAblationArms = new Set<string>(FACTORY_ABLATION_ARMS);
  if (opts.arms) {
    const seen = new Set<string>();
    for (const arm of opts.arms) {
      if (!allowedAblationArms.has(arm)) {
        throw new Stage4GateError(`Unknown ablation arm in opts.arms: ${String(arm)}`);
      }
      if (seen.has(arm)) {
        throw new Stage4GateError(`Duplicate ablation arm in opts.arms: ${arm}`);
      }
      seen.add(arm);
    }
  }
  const armFilter = opts.arms ? new Set<FactoryAblationArmId>(opts.arms) : new Set<FactoryAblationArmId>(FACTORY_ABLATION_ARMS);
  const configs = FACTORY_BUNDLE_CONFIGS.filter(c => armFilter.has(c.arm));
  if (tasks.length === 0 || configs.length === 0) {
    throw new Stage4GateError(
      `Stage 4 gate FAILED: non-empty tasks (${tasks.length}) and bundle configs (${configs.length}) are required.`,
    );
  }
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;
  if (opts.modelId !== undefined && !opts.modelId.trim()) {
    throw new WarpMatchedEnvelopeError('opts.modelId must be a non-empty string when provided');
  }
  const hasExternalSubmissions = opts.externalSubmissions !== undefined;
  if (opts.externalSubmissions !== undefined) {
    if (opts.externalSubmissions.size === 0) {
      throw new WarpSubmissionValidationError(
        'opts.externalSubmissions was provided but is empty; refusing to fall back to keyless synthesis.',
      );
    }
    const missing: string[] = [];
    for (const task of tasks) {
      for (const cfg of configs) {
        const key = `${task.id}::${cfg.arm}`;
        if (!opts.externalSubmissions.has(key)) missing.push(key);
      }
    }
    if (missing.length > 0) {
      throw new WarpSubmissionValidationError(
        `opts.externalSubmissions is missing ${missing.length} required ablation cell(s): ${missing.slice(0, 6).join(', ')}`,
      );
    }
  }

  // Stage 4 Constituent Discrimination Gate (fail-closed)
  const cf = runCounterfactualDiscriminationProof();
  if (!cf.all_passed) {
    throw new Stage4GateError(
      `Stage 4 constituent discrimination gate FAILED (${cf.cases.filter(c => c.discriminated).length}/${cf.cases.length} counterfactual cases passed). Refusing to emit ablation deltas until evaluator discrimination passes.`,
    );
  }

  return await withHermeticEnv('warp-factory-ablation', async () => {
    const session = new WarpPgliteSession();
    await session.open();
    const trials: WarpTrialMetrics[] = [];
    try {
      for (const task of tasks) {
        for (const cfg of configs) {
          const docs = selectBundleDocs(task, cfg);
          const policy: KeylessAgentPolicy = {
            spec: cfg.spec,
            distractor_filter: cfg.distractor_filter,
            research: cfg.research,
            second_reviewer: cfg.second_reviewer,
            self_review: cfg.self_review,
            captain: cfg.captain,
          };
          const ext = opts.externalSubmissions?.get(`${task.id}::${cfg.arm}`);
          const metric = await runSingleTrialOnPglite(session, task, cfg.arm, docs, {
            policy,
            modelId: opts.modelId,
            tokenBudget,
            externalSubmission: ext,
          });
          trials.push(metric);
        }
      }
    } finally {
      await session.close();
    }

    if (trials.length === 0) {
      throw new Stage4GateError('Stage 4 gate FAILED: zero trials executed.');
    }

    assertMatchedArmEnvelope(trials);
    // Negative-context interaction arms omit prior_discussion/distilled_lesson, so compare
    // them against their clean matched memory baseline (minus_memory) when present
    annotateOutcomeAttribution(trials, 'full_factory', {
      stale_lesson_plus_second_reviewer: 'minus_memory',
      irrelevant_plus_spec_guard: 'minus_memory',
      misleading_plus_second_reviewer: 'minus_memory',
    });

    const w1AllCaught = trials.every(t => t.w1_future_leakage_caught && t.future_leakage_count === 0);
    if (!w1AllCaught) {
      throw new Stage4GateError('Stage 4 W1 anti-leakage gate FAILED on ablation matrix.');
    }

    const blindLeakageZero = trials.every(t => t.blind_packet_leakage_violations.length === 0);
    if (!blindLeakageZero) {
      throw new Stage4GateError('Stage 4 blind-packet concealment gate FAILED on ablation matrix.');
    }

    // Compute verified negative-context classes strictly from retrieved items observed in this run
    const observedNegClasses = new Set<NegativeContextClass>();
    for (const t of trials) {
      for (const item of t.retrieved_items) {
        if (
          item.channel === 'stale_superseded' ||
          item.channel === 'irrelevant_distractor' ||
          item.channel === 'actively_misleading'
        ) {
          observedNegClasses.add(item.channel);
        }
      }
    }
    const negativeClassesVerified = ALL_NEGATIVE_CLASSES.filter(cls => observedNegClasses.has(cls));

    const armSummaries = summarizeTrialsByArm(trials);
    const pairedDeltas = computePairedArmDeltas(
      trials,
      'full_factory',
      configs.map(c => c.arm),
      opts.seed ?? 285329,
    );

    let totalCost = zeroCostBuckets();
    for (const t of trials) totalCost = addCostBuckets(totalCost, t.total_cost);

    const matchedModelId = trials[0]!.matched_envelope.matched_model_id;
    const evidenceScope = resolveEvidenceScope(hasExternalSubmissions, totalCost);

    return {
      schema: WARP_ABLATION_SCHEMA,
      generated_at: new Date().toISOString(),
      stage: opts.stage,
      gbrain_version: gbrainVersion(),
      gbrain_pin: gbrainPin(),
      decide_mode: DECIDE_OFF,
      evidence_scope: evidenceScope,
      offline_simulation_caveat: OFFLINE_SIMULATION_CAVEAT,
      constituent_discrimination_gate: {
        passed: cf.all_passed && w1AllCaught && blindLeakageZero,
        counterfactual_cases_passed: cf.cases.filter(c => c.discriminated).length,
        counterfactual_cases_total: cf.cases.length,
        w1_anti_leakage_verified: w1AllCaught,
        blind_packet_leakage_zero: blindLeakageZero,
        negative_context_classes_verified: negativeClassesVerified,
      },
      preserves_failures_noops_abandoned: true,
      matched_model_id: matchedModelId,
      matched_token_budget: tokenBudget,
      bundle_configs: configs,
      arm_summaries: armSummaries,
      paired_deltas_vs_full_factory: pairedDeltas,
      trials,
      total_cost: totalCost,
    };
  });
}

export function renderAblationMarkdown(report: AblationMatrixReport): string {
  const lines: string[] = [
    `# WARP-285329 Paired Factory Ablation & Interaction Matrix (${report.stage})`,
    '',
    `- Generated at: ${report.generated_at}`,
    `- gbrain version: ${report.gbrain_version} (pin: ${report.gbrain_pin})`,
    `- Execution mode: ${report.evidence_scope.mode} (decide: ${report.decide_mode})`,
    `- Stage 4 Constituent Discrimination Gate: ${report.constituent_discrimination_gate.passed ? 'PASS' : 'FAIL'} (${report.constituent_discrimination_gate.counterfactual_cases_passed}/${report.constituent_discrimination_gate.counterfactual_cases_total} counterfactuals, W1 anti-leakage=${report.constituent_discrimination_gate.w1_anti_leakage_verified}, negative classes verified=[${report.constituent_discrimination_gate.negative_context_classes_verified.join(', ')}])`,
    `- Preserves failures, justified no-ops, and abandoned work: ${report.preserves_failures_noops_abandoned}`,
    `- Offline simulation caveat: ${report.offline_simulation_caveat}`,
    '',
    '## Arm Performance Summary (Paired Identical Tasks & Pinned Pre-Task Revisions)',
    '',
    '| Arm | Group | Pass Rate | Mean Score | Missed Blockers | Regressions | Clean Churn | Poison Rate | Human Interventions | Complexity | Mean ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const cfg of report.bundle_configs) {
    const s = report.arm_summaries[cfg.arm];
    if (!s) continue;
    lines.push(
      `| ${cfg.arm} | ${cfg.group} | ${(s.pass_rate * 100).toFixed(1)}% | ${s.mean_score.toFixed(3)} | ${s.total_missed_blockers} | ${s.total_repair_regressions} | ${s.total_clean_churn} | ${(s.stale_lesson_poison_rate * 100).toFixed(1)}% | ${s.total_human_interventions} | ${s.mean_complexity.toFixed(2)} | ${s.mean_latency_ms.toFixed(1)} |`,
    );
  }

  if (report.paired_deltas_vs_full_factory.length > 0) {
    lines.push('', '## Paired Score Deltas vs full_factory (Cluster Sign-Flip + Holm Adjusted)', '');
    lines.push('| Arm | N Pairs | Clusters | Mean Full | Mean Arm | Delta | 95% CI | p (two-sided) | p (Holm) |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const d of report.paired_deltas_vs_full_factory.filter(x => x.metric === 'score')) {
      const ci = d.ci95 ? `[${d.ci95[0].toFixed(3)}, ${d.ci95[1].toFixed(3)}]` : 'n/a';
      lines.push(
        `| ${d.treatment_arm} | ${d.n_pairs} | ${d.n_clusters} | ${d.mean_a.toFixed(3)} | ${d.mean_b.toFixed(3)} | ${d.delta >= 0 ? '+' : ''}${d.delta.toFixed(3)} | ${ci} | ${d.p_two_sided.toFixed(4)} | ${d.p_holm.toFixed(4)} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

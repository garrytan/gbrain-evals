/**
 * Paired one-at-a-time removal and promising interaction runner (WARP-285329).
 *
 * Evaluates removals from the full software factory bundle (-spec, -research,
 * -second_reviewer, -memory, -captain) and promising interaction cells
 * (distilled_lessons + self_review, memory - research, stale_lesson + second_reviewer,
 * misleading + second_reviewer) on identical tasks and pinned pre-task revisions
 * using the exact same real PGLite gbrain harness, metric schema, frozen hidden
 * behavioral checks, and paired cluster statistics.
 *
 * Stage 4 Gate: fails closed unless constituent discrimination (4-way counterfactual
 * proof + W1 anti-leakage + 3-class negative-context coverage) passes first.
 */
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  addCostBuckets,
  annotateOutcomeAttribution,
  assertMatchedArmEnvelope,
  computePairedArmDeltas,
  DEFAULT_KEYLESS_MODEL_ID,
  DEFAULT_MATCHED_TOKEN_BUDGET,
  runCounterfactualDiscriminationProof,
  runSingleTrialOnPglite,
  summarizeTrialsByArm,
  WarpPgliteSession,
  zeroCostBuckets,
  type KeylessAgentPolicy,
} from './harness.ts';
import { getWarpTasks } from './tasks.ts';
import {
  EVIDENCE_SCOPE_KEYLESS,
  FACTORY_ABLATION_ARMS,
  WARP_ABLATION_SCHEMA,
  type AblationMatrixReport,
  type CandidateSubmission,
  type FactoryAblationArmId,
  type FactoryBundleConfig,
  type MemoryDocument,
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
    description: 'Full factory bundle: spec + repo research + independent second reviewer + pre-task memory (discussions + distilled lessons) + captain coordination.',
    spec: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'minus_spec',
    group: 'one_at_a_time_removal',
    description: 'One-at-a-time removal (-spec): drops upfront spec acceptance criteria while keeping research, second reviewer, memory, and captain.',
    spec: false,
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
    research: false,
    second_reviewer: false,
    self_review: false,
    memory_mode: 'both',
    captain: true,
  },
  {
    arm: 'stale_lesson_plus_second_reviewer',
    group: 'promising_interaction',
    description: 'Interaction cell (stale_lesson_control + second_reviewer): measures whether independent repo-grounded second review rescues stale superseded lessons.',
    spec: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'stale_superseded',
    captain: true,
  },
  {
    arm: 'misleading_plus_second_reviewer',
    group: 'promising_interaction',
    description: 'Interaction cell (misleading_context_control + second_reviewer): measures whether independent repo-grounded second review rescues actively misleading guidance.',
    spec: true,
    research: true,
    second_reviewer: true,
    self_review: false,
    memory_mode: 'actively_misleading',
    captain: true,
  },
];

function selectBundleDocs(task: WarpBenchmarkTask, cfg: FactoryBundleConfig): MemoryDocument[] {
  const base = [...task.repo_snapshot_docs];
  switch (cfg.memory_mode) {
    case 'none':
      return base;
    case 'distilled_lessons':
      return [...base, ...task.distilled_lesson_docs];
    case 'both':
      return [...base, ...task.prior_discussion_docs, ...task.distilled_lesson_docs];
    case 'stale_superseded':
      return [...base, ...task.negative_context_docs.stale_superseded];
    case 'actively_misleading':
      return [...base, ...task.negative_context_docs.actively_misleading];
  }
}

export interface RunAblationMatrixOptions {
  stage: 'pilot' | 'full';
  arms?: readonly FactoryAblationArmId[];
  tasks?: readonly WarpBenchmarkTask[];
  modelId?: string;
  tokenBudget?: number;
  externalSubmissions?: Map<string, CandidateSubmission>;
  seed?: number;
}

/**
 * Execute paired one-at-a-time removal and interaction cells on real keyless PGLite gbrain.
 * Enforces Stage 4 constituent discrimination gate before reporting ablation deltas.
 */
export async function runPairedAblationMatrix(opts: RunAblationMatrixOptions): Promise<AblationMatrixReport> {
  const tasks = opts.tasks ? [...opts.tasks] : getWarpTasks(opts.stage);
  const selectedIds = new Set<FactoryAblationArmId>(opts.arms ?? FACTORY_ABLATION_ARMS);
  const configs = FACTORY_BUNDLE_CONFIGS.filter(c => selectedIds.has(c.arm));
  const modelId = opts.modelId ?? DEFAULT_KEYLESS_MODEL_ID;
  const tokenBudget = opts.tokenBudget ?? DEFAULT_MATCHED_TOKEN_BUDGET;

  // Stage 4 Constituent Discrimination Gate: must pass before running ablations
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
            research: cfg.research,
            second_reviewer: cfg.second_reviewer,
            self_review: cfg.self_review,
            captain: cfg.captain,
          };
          const ext = opts.externalSubmissions?.get(`${task.id}::${cfg.arm}`);
          const metric = await runSingleTrialOnPglite(session, task, cfg.arm, docs, {
            policy,
            modelId,
            tokenBudget,
            externalSubmission: ext,
          });
          trials.push(metric);
        }
      }
    } finally {
      await session.close();
    }

    assertMatchedArmEnvelope(trials);
    annotateOutcomeAttribution(trials, 'full_factory');

    const w1AllCaught = trials.every(t => t.w1_future_leakage_caught && t.future_leakage_count === 0);
    if (!w1AllCaught) {
      throw new Stage4GateError('Stage 4 W1 anti-leakage gate FAILED on ablation matrix.');
    }

    const armSummaries = summarizeTrialsByArm(trials);
    const pairedDeltas = computePairedArmDeltas(
      trials,
      'full_factory',
      configs.map(c => c.arm),
      opts.seed ?? 285329,
    );

    let totalCost = zeroCostBuckets();
    for (const t of trials) totalCost = addCostBuckets(totalCost, t.total_cost);

    return {
      schema: WARP_ABLATION_SCHEMA,
      generated_at: new Date().toISOString(),
      stage: opts.stage,
      gbrain_version: gbrainVersion(),
      gbrain_pin: gbrainPin(),
      decide_mode: DECIDE_OFF,
      evidence_scope: EVIDENCE_SCOPE_KEYLESS,
      constituent_discrimination_gate: {
        passed: cf.all_passed && w1AllCaught,
        counterfactual_cases_passed: cf.cases.filter(c => c.discriminated).length,
        counterfactual_cases_total: cf.cases.length,
        w1_anti_leakage_verified: w1AllCaught,
        negative_context_classes_verified: ['stale_superseded', 'irrelevant_distractor', 'actively_misleading'],
      },
      preserves_failures_noops_abandoned: true,
      matched_model_id: modelId,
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
    `- Stage 4 Constituent Discrimination Gate: ${report.constituent_discrimination_gate.passed ? 'PASS' : 'FAIL'} (${report.constituent_discrimination_gate.counterfactual_cases_passed}/${report.constituent_discrimination_gate.counterfactual_cases_total} counterfactuals, W1 anti-leakage=${report.constituent_discrimination_gate.w1_anti_leakage_verified})`,
    `- Preserves failures, justified no-ops, and abandoned work: ${report.preserves_failures_noops_abandoned}`,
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

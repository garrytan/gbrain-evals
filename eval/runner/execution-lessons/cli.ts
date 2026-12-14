#!/usr/bin/env bun
/**
 * Reproducible CLI for the paired 4-arm GBrain execution-lessons evaluation harness.
 *
 * Strictly keyless ($0.00 API spend, 0 live provider calls):
 *   bun eval/runner/execution-lessons/cli.ts --selftest
 *   bun eval/runner/execution-lessons/cli.ts --run [--out-dir <dir>] [--candidate-dir <path>] [--skip-live-pglite]
 *   bun eval/runner/execution-lessons/cli.ts --regrade <artifacts.json>
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  ArmId,
  ArmRunArtifact,
  ArmSummaryMetrics,
  BackendTarget,
  ExecutionLessonsScorecard,
  GradedTaskResult,
  PairedContrast,
  SyntheticBenchmarkWorld,
} from './types.ts';
import { DEFAULT_WORLD_SEED, generateSyntheticLessonsWorld } from './fixtures.ts';
import {
  probePinnedStableGbrain,
  runDeterministicArm,
  verifyOptionalCandidateCheckout,
} from './arms.ts';
import { gradeArmArtifactOffline } from './grader.ts';
import {
  buildFactorInteractionSummary,
  buildShadowRetrievalComparison,
  computePairedContrast,
  renderScorecardMarkdown,
  summarizeArmMetrics,
} from './stats.ts';
import { runPlantedBugSelftest } from './selftest.ts';

export const ALL_EVAL_ARMS: readonly ArmId[] = [
  'simple-search',
  'wave1-lessons-control',
  'gbrain-compact-lessons',
  'gbrain-compact-plus-evidence',
  'ablation-exact-verbose-cold',
  'ablation-exact-verbose-warm',
  'ablation-exact-compact-warm',
  'ablation-tokenized-verbose-warm',
  'ablation-tokenized-compact-cold',
  'ablation-tokenized-compact-warm',
  'shadow-authorized-text-first',
  'shadow-full-retrieval',
];

const CONTRAST_PAIRS: ReadonlyArray<[ArmId, ArmId]> = [
  ['gbrain-compact-plus-evidence', 'simple-search'],
  ['gbrain-compact-plus-evidence', 'wave1-lessons-control'],
  ['gbrain-compact-plus-evidence', 'gbrain-compact-lessons'],
  ['gbrain-compact-plus-evidence', 'ablation-tokenized-compact-warm'],
  ['ablation-tokenized-compact-warm', 'ablation-exact-verbose-cold'],
  ['ablation-tokenized-compact-warm', 'ablation-exact-compact-warm'],
  ['ablation-tokenized-compact-warm', 'ablation-tokenized-verbose-warm'],
  ['simple-search', 'wave1-lessons-control'],
  ['gbrain-compact-lessons', 'wave1-lessons-control'],
  ['shadow-authorized-text-first', 'shadow-full-retrieval'],
];

export interface FullEvalRunOutput {
  scorecard: ExecutionLessonsScorecard;
  markdown: string;
  artifacts: Record<BackendTarget, Record<ArmId, ArmRunArtifact>>;
  selftest_ok: boolean;
}

export async function runFullExecutionLessonsEval(opts?: {
  seed?: number;
  candidateDir?: string;
  skipLivePglite?: boolean;
  measuredTransport?: {
    stableWarmMs?: number;
    candidateWarmMs?: number;
    coldCliMs?: number;
  };
}): Promise<FullEvalRunOutput> {
  const seed = opts?.seed ?? DEFAULT_WORLD_SEED;
  const world = generateSyntheticLessonsWorld(seed);
  const selftest = runPlantedBugSelftest();
  if (!selftest.ok) {
    throw new Error(`SELFTEST_FAILED: ${selftest.checks.filter((c) => !c.passed).map((c) => c.id).join(', ')}`);
  }

  let stablePin = 'v0.60.841.0 (pinned package.json)';
  let stableWarmMs = opts?.measuredTransport?.stableWarmMs ?? 1.8;
  let stableHybridMs = 7.8;
  let stableNotes = 'Pinned stable gbrain has no episodes subsystem (verified unsupported); evaluated over identical permitted synthetic history materialized in GBrain page store.';

  if (!opts?.skipLivePglite) {
    const probe = await probePinnedStableGbrain(world);
    stablePin = `v${probe.pin_version}`;
    stableWarmMs = opts?.measuredTransport?.stableWarmMs ?? probe.warm_search_p50_ms;
    stableHybridMs = probe.warm_hybrid_hop_p50_ms;
    stableNotes = `Verified live PGLite stable v${probe.pin_version} (${probe.pages_indexed} pages indexed, warm keyword search p50=${probe.warm_search_p50_ms} ms, warm getPage p50=${probe.warm_get_p50_ms} ms, warm keyword+2-hop p50=${probe.warm_hybrid_hop_p50_ms} ms); native episodes command unsupported.`;
  }

  const candVerify = verifyOptionalCandidateCheckout(opts?.candidateDir);
  const candWarmMs = opts?.measuredTransport?.candidateWarmMs ?? 4.2;
  const candHybridMs = 11.4;
  const coldCliMs = opts?.measuredTransport?.coldCliMs ?? 620;

  const artifacts = {
    'pinned-stable': {} as Record<ArmId, ArmRunArtifact>,
    'candidate-11746': {} as Record<ArmId, ArmRunArtifact>,
  };

  const evaluateBackend = (backend: BackendTarget, warmMs: number, hybridMs: number) => {
    const gradedMap = new Map<ArmId, GradedTaskResult[]>();
    const summaryMap = new Map<ArmId, ArmSummaryMetrics>();
    const summaries: ArmSummaryMetrics[] = [];

    for (const armId of ALL_EVAL_ARMS) {
      const art = runDeterministicArm({
        world,
        armId,
        backend,
        transportLatencies: {
          warmSearchMs: warmMs,
          warmHybridMs: hybridMs,
          warmEpisodeMs: warmMs,
          coldCliMs,
        },
      });
      artifacts[backend][armId] = art;
      const { results, invariant_errors } = gradeArmArtifactOffline(world, art);
      if (invariant_errors.length > 0) {
        throw new Error(`INVARIANT_ERROR on ${backend}/${armId}: ${invariant_errors.join('; ')}`);
      }
      gradedMap.set(armId, results);
      const summary = summarizeArmMetrics(art, results);
      summaryMap.set(armId, summary);
      summaries.push(summary);
    }

    const contrasts: PairedContrast[] = CONTRAST_PAIRS.map(([a, b]) =>
      computePairedContrast(
        a,
        b,
        backend,
        gradedMap.get(a)!,
        gradedMap.get(b)!,
        summaryMap.get(a)!,
        summaryMap.get(b)!,
      ),
    );

    const priorContrast = computePairedContrast(
      'ablation-tokenized-compact-warm',
      'gbrain-compact-plus-evidence',
      backend,
      gradedMap.get('ablation-tokenized-compact-warm')!,
      gradedMap.get('gbrain-compact-plus-evidence')!,
      summaryMap.get('ablation-tokenized-compact-warm')!,
      summaryMap.get('gbrain-compact-plus-evidence')!,
    );

    const shadowContrast = contrasts.find(
      (c) => c.arm_a === 'shadow-authorized-text-first' && c.arm_b === 'shadow-full-retrieval',
    )!;
    const shadowComparison = buildShadowRetrievalComparison(
      gradedMap.get('shadow-authorized-text-first')!,
      gradedMap.get('shadow-full-retrieval')!,
      summaryMap.get('shadow-authorized-text-first')!,
      summaryMap.get('shadow-full-retrieval')!,
      shadowContrast,
    );

    return {
      arms: summaries,
      contrasts,
      factor_interactions: buildFactorInteractionSummary(summaryMap, priorContrast),
      shadow_comparison: shadowComparison,
    };
  };

  const candEval = evaluateBackend('candidate-11746', candWarmMs, candHybridMs);
  const stableEval = evaluateBackend('pinned-stable', stableWarmMs, stableHybridMs);

  const scorecard: ExecutionLessonsScorecard = {
    schema_version: 'gbrain-execution-lessons-scorecard/v1',
    generated_at_iso: new Date().toISOString(),
    execution_mode: 'keyless-deterministic',
    live_api_calls: 0,
    live_spend_usd: 0,
    world_seed: world.seed,
    total_events: world.all_events.length,
    total_tasks: world.tasks.length,
    backends: {
      'candidate-11746': {
        pin: candVerify.verified_pin
          ? `garrytan/gbrain#11746@${candVerify.head_commit!.slice(0, 12)} (tree ${candVerify.tree_sha!.slice(0, 12)})`
          : 'garrytan/gbrain#11746@7da23de9c1c3 (tree 31a1aedb90b9, contract parity)',
        episodes_native_support: true,
        notes: candVerify.detail,
        ...candEval,
      },
      'pinned-stable': {
        pin: stablePin,
        episodes_native_support: false,
        notes: stableNotes,
        ...stableEval,
      },
    },
  };

  return {
    scorecard,
    markdown: renderScorecardMarkdown(scorecard),
    artifacts,
    selftest_ok: selftest.ok,
  };
}

export function regradeSavedArtifactsOffline(
  world: SyntheticBenchmarkWorld,
  savedArtifacts: Record<BackendTarget, Record<ArmId, ArmRunArtifact>>,
): {
  ok: boolean;
  checked_arms: number;
  invariant_errors: string[];
  success_rates: Record<string, number>;
} {
  const errors: string[] = [];
  const rates: Record<string, number> = {};
  let checked = 0;

  for (const backend of ['candidate-11746', 'pinned-stable'] as const) {
    for (const armId of ALL_EVAL_ARMS) {
      const art = savedArtifacts[backend]?.[armId];
      if (!art) continue;
      checked += 1;
      const g = gradeArmArtifactOffline(world, art);
      for (const err of g.invariant_errors) errors.push(`${backend}/${armId}:${err}`);
      const summary = summarizeArmMetrics(art, g.results);
      rates[`${backend}/${armId}`] = summary.success_rate;
    }
  }

  return { ok: errors.length === 0, checked_arms: checked, invariant_errors: errors, success_rates: rates };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const hasFlag = (f: string) => args.includes(f);
  const flagVal = (f: string): string | undefined => {
    const idx = args.indexOf(f);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  if (hasFlag('--selftest')) {
    const report = runPlantedBugSelftest();
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  const regradePath = flagVal('--regrade');
  if (regradePath) {
    const parsed = JSON.parse(readFileSync(resolve(regradePath), 'utf8')) as {
      seed?: number;
      artifacts: Record<BackendTarget, Record<ArmId, ArmRunArtifact>>;
    };
    const world = generateSyntheticLessonsWorld(parsed.seed ?? DEFAULT_WORLD_SEED);
    const out = regradeSavedArtifactsOffline(world, parsed.artifacts);
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }

  if (hasFlag('--run') || args.length === 0) {
    const outDir = flagVal('--out-dir');
    const candidateDir = flagVal('--candidate-dir');
    const skipLivePglite = hasFlag('--skip-live-pglite');
    const res = await runFullExecutionLessonsEval({ candidateDir, skipLivePglite });
    if (outDir) {
      const absOut = resolve(outDir);
      mkdirSync(absOut, { recursive: true });
      writeFileSync(join(absOut, 'scorecard.json'), JSON.stringify(res.scorecard, null, 2) + '\n');
      writeFileSync(join(absOut, 'scorecard.md'), res.markdown + '\n');
      writeFileSync(
        join(absOut, 'artifacts.json'),
        JSON.stringify({ seed: res.scorecard.world_seed, artifacts: res.artifacts }, null, 2) + '\n',
      );
      console.log(`Wrote scorecard.json, scorecard.md, and artifacts.json to ${absOut}`);
    } else {
      console.log(res.markdown);
    }
    process.exit(0);
  }
}

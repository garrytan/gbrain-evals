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
  COLD_CLI_OVERHEAD_MS,
  MEASURED_CANDIDATE_HYBRID_MS,
  MEASURED_CANDIDATE_WARM_MS,
  probePinnedStableGbrain,
  runDeterministicArm,
  verifyOptionalCandidateCheckout,
  withKeylessFetchGuard,
} from './arms.ts';
import { gbrainVersion } from '../gbrain-version.ts';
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
    stableHybridMs?: number;
    candidateWarmMs?: number;
    candidateHybridMs?: number;
    coldCliMs?: number;
  };
}): Promise<FullEvalRunOutput> {
  return withKeylessFetchGuard(async () => {
    const seed = opts?.seed ?? DEFAULT_WORLD_SEED;
    const world = generateSyntheticLessonsWorld(seed);
    const selftest = runPlantedBugSelftest();
    if (!selftest.ok) {
      throw new Error(`SELFTEST_FAILED: ${selftest.checks.filter((c) => !c.passed).map((c) => c.id).join(', ')}`);
    }

    const installedPin = gbrainVersion();
    let stablePin = `v${installedPin}`;
    let stableEpisodesSupported = false;
    let stableWarmMs = opts?.measuredTransport?.stableWarmMs ?? 0.30;
    let stableHybridMs = opts?.measuredTransport?.stableHybridMs ?? 1.02;
    let stableNotes = `Keyless contract simulator anchored to installed pinned stable v${installedPin} (--skip-live-pglite); native episodes unsupported.`;

    if (!opts?.skipLivePglite) {
      const probe = await probePinnedStableGbrain(world);
      stablePin = `v${probe.pin_version}`;
      stableEpisodesSupported = probe.episodes_supported;
      stableWarmMs = opts?.measuredTransport?.stableWarmMs ?? probe.warm_search_p50_ms;
      stableHybridMs = opts?.measuredTransport?.stableHybridMs ?? probe.warm_hybrid_hop_p50_ms;
      stableNotes = `Live PGLite latency probe on stable v${probe.pin_version} (${probe.pages_indexed} pages indexed, warm keyword search p50=${probe.warm_search_p50_ms} ms, warm getPage p50=${probe.warm_get_p50_ms} ms, warm keyword+2-hop p50=${probe.warm_hybrid_hop_p50_ms} ms); 48-task accuracy/safety scores come from the keyless contract simulator anchored to these measured latencies; native episodes=${probe.episodes_supported ? 'supported' : 'unsupported'}.`;
    }

    const candVerify = verifyOptionalCandidateCheckout(opts?.candidateDir);
    if (opts?.candidateDir && !candVerify.verified_pin) {
      throw new Error(`CANDIDATE_PIN_VERIFICATION_FAILED: ${candVerify.detail}`);
    }
    const candWarmMs = opts?.measuredTransport?.candidateWarmMs ?? MEASURED_CANDIDATE_WARM_MS;
    const candHybridMs = opts?.measuredTransport?.candidateHybridMs ?? MEASURED_CANDIDATE_HYBRID_MS;
    const coldCliMs = opts?.measuredTransport?.coldCliMs ?? COLD_CLI_OVERHEAD_MS;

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
            ? `garrytan/gbrain#11746@${candVerify.head_commit!.slice(0, 12)} (tree ${candVerify.tree_sha!.slice(0, 12)}; checkout verified, contract simulator)`
            : 'contract-simulator-profile:gbrain#11746 (no local checkout supplied)',
          episodes_native_support: true,
          notes: `${candVerify.detail}; 48-task accuracy/safety scores come from the keyless deterministic contract simulator anchored to measured diagnostic-3way.json latencies (warm=${candWarmMs} ms, cold=${coldCliMs} ms).`,
          ...candEval,
        },
        'pinned-stable': {
          pin: stablePin,
          episodes_native_support: stableEpisodesSupported,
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
  });
}

export function regradeSavedArtifactsOffline(
  world: SyntheticBenchmarkWorld,
  savedArtifacts: Partial<Record<BackendTarget, Partial<Record<ArmId, ArmRunArtifact>>>> | undefined | null,
): {
  ok: boolean;
  checked_arms: number;
  expected_arms: number;
  invariant_errors: string[];
  success_rates: Record<string, number>;
} {
  const errors: string[] = [];
  const rates: Record<string, number> = {};
  const backends: readonly BackendTarget[] = ['candidate-11746', 'pinned-stable'];
  const expectedArms = backends.length * ALL_EVAL_ARMS.length;
  let checked = 0;

  if (!savedArtifacts || typeof savedArtifacts !== 'object') {
    return {
      ok: false,
      checked_arms: 0,
      expected_arms: expectedArms,
      invariant_errors: ['missing_artifacts_container'],
      success_rates: {},
    };
  }

  for (const backend of backends) {
    const bMap = savedArtifacts[backend];
    if (!bMap || typeof bMap !== 'object') {
      errors.push(`missing_backend:${backend}`);
      continue;
    }
    for (const armId of ALL_EVAL_ARMS) {
      const art = bMap[armId];
      if (!art) {
        errors.push(`missing_arm:${backend}/${armId}`);
        continue;
      }
      if (art.arm_id !== armId || art.backend !== backend) {
        errors.push(`arm_slot_mismatch:${backend}/${armId}!=${art.backend}/${art.arm_id}`);
      }
      checked += 1;
      const g = gradeArmArtifactOffline(world, art);
      for (const err of g.invariant_errors) errors.push(`${backend}/${armId}:${err}`);
      const summary = summarizeArmMetrics(art, g.results);
      rates[`${backend}/${armId}`] = summary.success_rate;
    }
  }

  if (checked === 0) {
    errors.push('zero_arms_regraded');
  }

  return {
    ok: errors.length === 0 && checked === expectedArms,
    checked_arms: checked,
    expected_arms: expectedArms,
    invariant_errors: errors,
    success_rates: rates,
  };
}

export function parseCliArgs(args: readonly string[]): {
  mode: 'selftest' | 'regrade' | 'run';
  outDir?: string;
  candidateDir?: string;
  regradePath?: string;
  skipLivePglite: boolean;
} {
  let mode: 'selftest' | 'regrade' | 'run' | null = null;
  let outDir: string | undefined;
  let candidateDir: string | undefined;
  let regradePath: string | undefined;
  let skipLivePglite = false;

  const takeValue = (flag: string, idx: number): string => {
    const next = args[idx + 1];
    if (!next || next.startsWith('-')) {
      throw new Error(`CLI_USAGE_ERROR: ${flag} requires a non-flag value`);
    }
    return next;
  };

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--selftest') {
      if (mode && mode !== 'selftest') throw new Error(`CLI_USAGE_ERROR: conflicting mode ${a}`);
      mode = 'selftest';
    } else if (a === '--run') {
      if (mode && mode !== 'run') throw new Error(`CLI_USAGE_ERROR: conflicting mode ${a}`);
      mode = 'run';
    } else if (a === '--regrade') {
      if (mode && mode !== 'regrade') throw new Error(`CLI_USAGE_ERROR: conflicting mode ${a}`);
      mode = 'regrade';
      regradePath = takeValue(a, i);
      i += 1;
    } else if (a === '--out-dir') {
      outDir = takeValue(a, i);
      i += 1;
    } else if (a === '--candidate-dir') {
      candidateDir = takeValue(a, i);
      i += 1;
    } else if (a === '--skip-live-pglite') {
      skipLivePglite = true;
    } else {
      throw new Error(`CLI_USAGE_ERROR: unknown flag ${a}`);
    }
  }

  return { mode: mode ?? 'run', outDir, candidateDir, regradePath, skipLivePglite };
}

if (import.meta.main) {
  let parsedArgs: ReturnType<typeof parseCliArgs>;
  try {
    parsedArgs = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err));
    console.error('Usage: bun eval/runner/execution-lessons/cli.ts (--selftest | --regrade <artifacts.json> | --run [--out-dir <dir>] [--candidate-dir <path>] [--skip-live-pglite])');
    process.exit(2);
  }

  if (parsedArgs.mode === 'selftest') {
    const report = runPlantedBugSelftest();
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  if (parsedArgs.mode === 'regrade') {
    const parsed = JSON.parse(readFileSync(resolve(parsedArgs.regradePath!), 'utf8')) as {
      seed?: number;
      artifacts?: Partial<Record<BackendTarget, Partial<Record<ArmId, ArmRunArtifact>>>>;
    };
    const world = generateSyntheticLessonsWorld(parsed.seed ?? DEFAULT_WORLD_SEED);
    const out = regradeSavedArtifactsOffline(world, parsed.artifacts);
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }

  try {
    const res = await runFullExecutionLessonsEval({
      candidateDir: parsedArgs.candidateDir,
      skipLivePglite: parsedArgs.skipLivePglite,
    });
    if (parsedArgs.outDir) {
      const absOut = resolve(parsedArgs.outDir);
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
  } catch (err) {
    console.error(String(err));
    process.exit(2);
  }
}

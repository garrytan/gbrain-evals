#!/usr/bin/env bun
/**
 * CLI for RIGHT-MEMORY-285825 PR #14 Time Machine Fixtures & 4-Arm Harness.
 *
 * Usage:
 *   bun eval/suites/right-memory-time-machine/cli.ts --selftest
 *   bun eval/suites/right-memory-time-machine/cli.ts verify-fixtures
 *   bun eval/suites/right-memory-time-machine/cli.ts prereg --split holdout_synthetic --out-dir /tmp/tm-prereg
 *   bun eval/suites/right-memory-time-machine/cli.ts run [--splits dev,validation] [--out-dir /tmp/tm-out]
 *
 * Strictly keyless zero-spend synthetic mechanics verification. Out-of-repo write
 * guard reused read-only from eval/suites/warp-context-memory/mine-candidates.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertOutDirOutsideRepo } from '../warp-context-memory/mine-candidates.ts';
import {
  computeFixtureBundleSha256,
  generateTimeMachineFixtures,
  verifyNestedHorizons,
  verifySplitHygiene,
} from './fixtures.ts';
import { renderTimeMachineMarkdown, runTimeMachineSuite } from './harness.ts';
import { runTimeMachineSelftest } from './selftest.ts';
import { createPreRegistrationManifest } from './stats.ts';
import { FOUR_ARMS, NESTED_HORIZONS_DAYS, TIME_MACHINE_SPLITS, type TimeMachineSplitId } from './types.ts';

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function parseSplits(raw?: string): TimeMachineSplitId[] {
  if (!raw) return ['dev', 'validation'];
  const allowed = new Set<string>(TIME_MACHINE_SPLITS);
  const parsed = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  for (const s of parsed) {
    if (!allowed.has(s)) {
      throw new Error(`Unknown split '${s}'; expected one of ${TIME_MACHINE_SPLITS.join(', ')}`);
    }
  }
  return parsed as TimeMachineSplitId[];
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? '--help';
  const repoRoot = resolve(import.meta.dir, '../../..');

  if (cmd === '--selftest' || cmd === 'selftest') {
    const report = await runTimeMachineSelftest();
    console.log(JSON.stringify(report, null, 2));
    if (!report.all_passed) process.exit(1);
    return;
  }

  if (cmd === 'verify-fixtures') {
    const tasks = generateTimeMachineFixtures();
    for (const t of tasks) verifyNestedHorizons(t);
    verifySplitHygiene(tasks);
    const bundleSha = computeFixtureBundleSha256(tasks);
    console.log(
      JSON.stringify(
        {
          verified: true,
          task_count: tasks.length,
          splits: TIME_MACHINE_SPLITS,
          horizons_days: NESTED_HORIZONS_DAYS,
          fixture_bundle_sha256: bundleSha,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'prereg') {
    const splits = parseSplits(argValue('--split') ?? 'holdout_synthetic');
    const targetSplit = splits[0]!;
    const tasks = generateTimeMachineFixtures({ splits: [targetSplit] });
    for (const t of tasks) verifyNestedHorizons(t);
    verifySplitHygiene(tasks);
    const manifest = createPreRegistrationManifest({
      target_split: targetSplit,
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: [...new Set(tasks.map(t => t.task_class))],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: Number(argValue('--discordance') ?? '0.35'),
      minimum_useful_effect: Number(argValue('--mde') ?? '0.2'),
      design_effect: Number(argValue('--deff') ?? '1'),
      fixture_bundle_sha256: computeFixtureBundleSha256(tasks),
    });
    const outDir = argValue('--out-dir');
    if (outDir) {
      const safeOut = assertOutDirOutsideRepo(outDir, repoRoot);
      mkdirSync(safeOut, { recursive: true });
      writeFileSync(join(safeOut, 'preregistration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    }
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (cmd === 'run') {
    const splits = parseSplits(argValue('--splits'));
    const tasks = generateTimeMachineFixtures({ splits });
    const manifest = splits.includes('holdout_synthetic')
      ? createPreRegistrationManifest({
          target_split: 'holdout_synthetic',
          arms: FOUR_ARMS,
          horizons_days: NESTED_HORIZONS_DAYS,
          cohorts: [...new Set(tasks.map(t => t.task_class))],
          baseline_arm: 'incumbent_production_retrieval',
          treatment_arm: 'proposed_selection',
          baseline_discordance: 0.35,
          minimum_useful_effect: 0.2,
          fixture_bundle_sha256: computeFixtureBundleSha256(tasks),
        })
      : undefined;

    const report = await runTimeMachineSuite({
      splits,
      tasks,
      preregistrationManifest: manifest,
    });

    const outDir = argValue('--out-dir');
    if (outDir) {
      const safeOut = assertOutDirOutsideRepo(outDir, repoRoot);
      mkdirSync(safeOut, { recursive: true });
      writeFileSync(join(safeOut, 'time-machine-report.json'), JSON.stringify(report, null, 2) + '\n');
      writeFileSync(join(safeOut, 'time-machine-report.md'), renderTimeMachineMarkdown(report));
    }

    console.log(
      JSON.stringify(
        {
          schema: report.schema,
          evidence_scope: report.evidence_scope.mode,
          task_count: report.task_count,
          trials: report.trials.length,
          preregistration_manifest_sha256: report.preregistration_manifest_sha256,
          blind_mapping_sha256: report.blind_mapping_sha256,
          pilot_decision_verdict: report.pilot_decision_verdict,
          scoreboards_primary: Object.fromEntries(
            report.arms_evaluated.map(a => [a, report.scoreboards_by_arm[a].primary.first_attempt_completion_rate]),
          ),
          four_way_stage_summary_by_arm: report.four_way_stage_summary_by_arm,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(
    'Usage: bun eval/suites/right-memory-time-machine/cli.ts [--selftest | verify-fixtures | prereg | run]',
  );
  process.exit(2);
}

if (import.meta.main) {
  await main();
}

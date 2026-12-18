#!/usr/bin/env bun
/**
 * CLI entrypoint for the WARP-285329 context/memory, negative-context control,
 * counterfactual discrimination, and paired factory ablation suite.
 *
 * Commands:
 *   bun eval/suites/warp-context-memory/cli.ts --selftest
 *   bun eval/suites/warp-context-memory/cli.ts run --stage pilot|full [--json-out <file>] [--md-out <file>]
 *   bun eval/suites/warp-context-memory/cli.ts ablate --stage pilot|full [--json-out <file>] [--md-out <file>]
 *   bun eval/suites/warp-context-memory/cli.ts all --stage pilot|full --out-dir <dir>
 *   bun eval/suites/warp-context-memory/cli.ts mine --out-dir <outside-repo-dir> [--in <prs.json> ...] [--repo <owner/repo> ...]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { renderAblationMarkdown, runPairedAblationMatrix } from './ablation.ts';
import { renderTrialsMarkdown, runContextMemorySuite } from './harness.ts';
import {
  assertOutDirOutsideRepo,
  fetchReadOnlyPrMetadata,
  loadPrJsonFiles,
  mineCandidatesFromPrs,
  writeCandidatePool,
} from './mine-candidates.ts';
import { runWarpContextMemorySelftest } from './selftest.ts';
import { OFFLINE_SIMULATION_CAVEAT, type RawGitHubPr } from './types.ts';

function writeOut(path: string, content: string): { path: string; sha256: string } {
  const abs = resolve(path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return {
    path: abs,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flagsAll = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && args[i + 1]) out.push(args[i + 1]!);
    }
    return out;
  };

  if (args.includes('--selftest')) {
    const report = await runWarpContextMemorySelftest();
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exit(report.all_passed ? 0 : 1);
  }

  const cmd = args[0];
  if (cmd === 'mine') {
    const outDir = flag('--out-dir');
    if (!outDir) {
      process.stderr.write('mine requires --out-dir <outside-repo-dir>\n');
      process.exit(2);
    }
    const repoRoot = resolve(import.meta.dir, '../../..');
    // Fail closed on output path boundary BEFORE reading files or calling gh subprocesses
    assertOutDirOutsideRepo(outDir, repoRoot);

    const rawWindowDays = flag('--window-days') ?? '180';
    const windowDays = Number(rawWindowDays);
    if (!Number.isFinite(windowDays) || windowDays <= 0) {
      process.stderr.write(`Invalid --window-days "${rawWindowDays}" (expected positive finite number)\n`);
      process.exit(2);
    }
    const inFiles = flagsAll('--in');
    const repos = flagsAll('--repo');
    const rawPrs: RawGitHubPr[] = [...loadPrJsonFiles(inFiles)];
    for (const r of repos) {
      // diff-guard-ok: bounded per-repo read-only gh metadata listing (1-3 CLI --repo flags)
      rawPrs.push(...fetchReadOnlyPrMetadata(r, { state: 'merged', limit: 100, windowDays }));
      // diff-guard-ok: bounded per-repo read-only gh metadata listing (1-3 CLI --repo flags)
      rawPrs.push(...fetchReadOnlyPrMetadata(r, { state: 'closed', limit: 60, search: 'is:unmerged', windowDays }));
    }
    const inferredRepos = new Set<string>(repos);
    for (const pr of rawPrs) {
      const m = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url ?? '');
      if (pr.repo) inferredRepos.add(pr.repo);
      else if (m?.[1]) inferredRepos.add(m[1]);
    }
    const pool = mineCandidatesFromPrs(rawPrs, {
      sourceRepos: [...inferredRepos],
      windowDays,
    });
    const written = writeCandidatePool(pool, outDir, repoRoot);
    process.stdout.write(JSON.stringify({
      raw_prs_inspected: pool.raw_prs_inspected,
      candidate_count: pool.candidate_count,
      reverts_retained_count: pool.reverts_retained_count,
      excluded_count: pool.excluded_count,
      counts_by_warp_addition: pool.counts_by_warp_addition,
      coverage_gaps: pool.coverage_gaps,
      written,
    }, null, 2) + '\n');
    return;
  }

  const stageArg = (flag('--stage') ?? 'full') as 'pilot' | 'full';
  if (stageArg !== 'pilot' && stageArg !== 'full') {
    process.stderr.write(`Invalid --stage "${stageArg}" (expected pilot or full)\n`);
    process.exit(2);
  }

  if (cmd === 'run') {
    const report = await runContextMemorySuite({ stage: stageArg });
    const jsonOut = flag('--json-out');
    const mdOut = flag('--md-out');
    const artifacts: Record<string, unknown> = {};
    if (jsonOut) artifacts.json = writeOut(jsonOut, JSON.stringify(report, null, 2) + '\n');
    if (mdOut) artifacts.md = writeOut(mdOut, renderTrialsMarkdown(report));
    process.stdout.write(JSON.stringify({
      stage: report.stage,
      tasks: report.task_ids.length,
      arms: report.arms_evaluated.length,
      trials: report.trials.length,
      counterfactual_all_passed: report.counterfactual_proof.all_passed,
      total_cost: report.total_cost,
      arm_summaries: report.arm_summaries,
      artifacts,
    }, null, 2) + '\n');
    return;
  }

  if (cmd === 'ablate') {
    const report = await runPairedAblationMatrix({ stage: stageArg });
    const jsonOut = flag('--json-out');
    const mdOut = flag('--md-out');
    const artifacts: Record<string, unknown> = {};
    if (jsonOut) artifacts.json = writeOut(jsonOut, JSON.stringify(report, null, 2) + '\n');
    if (mdOut) artifacts.md = writeOut(mdOut, renderAblationMarkdown(report));
    process.stdout.write(JSON.stringify({
      stage: report.stage,
      tasks: report.trials.length / report.bundle_configs.length,
      arms: report.bundle_configs.length,
      trials: report.trials.length,
      stage4_gate: report.constituent_discrimination_gate,
      total_cost: report.total_cost,
      arm_summaries: report.arm_summaries,
      artifacts,
    }, null, 2) + '\n');
    return;
  }

  if (cmd === 'all') {
    const outDir = flag('--out-dir');
    if (!outDir) {
      process.stderr.write('all requires --out-dir <dir>\n');
      process.exit(2);
    }
    const trialsReport = await runContextMemorySuite({ stage: stageArg });
    const ablationReport = await runPairedAblationMatrix({ stage: stageArg });
    const combined = {
      schema: 'gbrain-evals/warp-combined-zero-cost/v1',
      generated_at: new Date().toISOString(),
      stage: stageArg,
      evidence_scope: trialsReport.evidence_scope,
      offline_simulation_caveat: OFFLINE_SIMULATION_CAVEAT,
      context_memory: trialsReport,
      factory_ablation: ablationReport,
    };
    const combinedJson = writeOut(join(outDir, 'trial-results-zero-dollar.json'), JSON.stringify(combined, null, 2) + '\n');
    const combinedMdText = [
      renderTrialsMarkdown(trialsReport),
      '',
      '---',
      '',
      renderAblationMarkdown(ablationReport),
    ].join('\n');
    const combinedMd = writeOut(join(outDir, 'trial-results-zero-dollar.md'), combinedMdText);
    process.stdout.write(JSON.stringify({
      stage: stageArg,
      context_memory_trials: trialsReport.trials.length,
      ablation_trials: ablationReport.trials.length,
      counterfactual_all_passed: trialsReport.counterfactual_proof.all_passed,
      stage4_gate_passed: ablationReport.constituent_discrimination_gate.passed,
      external_cash_usd: trialsReport.total_cost.external_cash_usd + ablationReport.total_cost.external_cash_usd,
      artifacts: { json: combinedJson, md: combinedMd },
    }, null, 2) + '\n');
    return;
  }

  process.stderr.write('Usage: cli.ts --selftest | mine | run | ablate | all\n');
  process.exit(2);
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});

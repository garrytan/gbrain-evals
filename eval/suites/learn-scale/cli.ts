#!/usr/bin/env bun
/**
 * CLI for the LEARN-278946 5-arm scale benchmark harness (100 / 1k / 10k / 100k).
 *
 * Modes:
 *   --selftest        Run keyless planted-bug --selftest across 100..100k ($0.00 live API)
 *   --offline-matrix  Run deterministic keyless dry-run across 3 models x 5 arms x 4 scales x 2 density regimes
 *   --power-table     Emit exact paired McNemar 80%-power MDD and 95% CI half-width table
 *   --live            Hard-refused fail-closed (LIVE_EXECUTION_LOCKED) until native gate + selftest + lease pass
 */
import { assertLiveExecutionAllowed } from './ledger.ts';
import { runOfflineMatrix } from './runner.ts';
import { runKeylessSelftest } from './selftest.ts';
import { computePairedMcNemarMdd } from './stats.ts';
import { HISTORY_SCALES, type HistoryScale } from './types.ts';

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function getArg(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const asJson = hasFlag(args, '--json');

  if (hasFlag(args, '--live')) {
    try {
      assertLiveExecutionAllowed({
        liveRequested: true,
        nativeGateApproved: false,
        selftestPassed: false,
        leaseVerified: false,
      });
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }
  }

  if (hasFlag(args, '--selftest')) {
    const report = runKeylessSelftest();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`learn-scale --selftest: ${report.ok ? 'PASS' : 'FAIL'} (${report.checks.filter(c => c.passed).length}/${report.checks.length} checks, ${report.durationMs} ms, liveSpend=$0.00)`);
      for (const c of report.checks) {
        console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] (${c.kind}) ${c.id}: ${c.detail}`);
      }
    }
    process.exit(report.ok ? 0 : 1);
  }

  if (hasFlag(args, '--power-table')) {
    const ns = [4, 18, 24, 36, 48, 72, 96, 144, 192];
    const rows = ns.map(nPairs => ({
      nPairs,
      disc15_alpha05: computePairedMcNemarMdd({ nPairs, discordanceRate: 0.15, alpha: 0.05 }),
      disc25_alpha05: computePairedMcNemarMdd({ nPairs, discordanceRate: 0.25, alpha: 0.05 }),
      disc25_holm4: computePairedMcNemarMdd({ nPairs, discordanceRate: 0.25, alpha: 0.0125 }),
      disc35_alpha05: computePairedMcNemarMdd({ nPairs, discordanceRate: 0.35, alpha: 0.05 }),
    }));
    if (asJson) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      console.log('Paired McNemar 80%-power MDD (pp) and 95% CI half-width (pp):');
      for (const r of rows) {
        const fmt = (v: number | null) => (v === null ? 'unpowered' : `${v}pp`);
        console.log(
          `  n=${String(r.nPairs).padStart(3)}: d=0.15 MDD=${fmt(r.disc15_alpha05.mddPp)} (+/-${r.disc15_alpha05.ci95HalfWidthPp}pp) | d=0.25 MDD=${fmt(r.disc25_alpha05.mddPp)} (Holm4=${fmt(r.disc25_holm4.mddPp)}, +/-${r.disc25_alpha05.ci95HalfWidthPp}pp) | d=0.35 MDD=${fmt(r.disc35_alpha05.mddPp)}`,
        );
      }
    }
    process.exit(0);
  }

  if (hasFlag(args, '--offline-matrix')) {
    const scalesArg = getArg(args, '--scales');
    const scales: HistoryScale[] = scalesArg
      ? scalesArg.split(',').map(s => Number(s.trim()) as HistoryScale)
      : [...HISTORY_SCALES];
    const tasksPerFamily = Number(getArg(args, '--tasks-per-family') ?? '3');
    const report = runOfflineMatrix({ scales, tasksPerFamily });
    if (asJson) {
      const { artifacts: _a, gradedTrials: _g, ...compact } = report;
      console.log(JSON.stringify(compact, null, 2));
    } else {
      console.log(
        `learn-scale --offline-matrix: ${report.totals.completedTrials}/${report.totals.plannedTrials} trials, leaks=${report.totals.leakageCount}, ghosts=${report.totals.ghostLessonCount}, cutoffViol=${report.totals.cutoffViolationCount}, parityViol=${report.corpusParityViolations.length}, liveSpend=$0.00`,
      );
      for (const f of report.fixtures) {
        console.log(
          `  fixture scale=${f.scale} regime=${f.densityRegime} rel=${f.relevantEntryCount} (${(f.relevantProportion * 100).toFixed(3)}%) gen=${f.generationMs}ms idx=${f.indexBuildMs}ms lesson=${f.lessonBuildMs}ms sha=${f.fixtureSha256.slice(0, 12)}`,
        );
      }
      for (const v of report.crossoverVerdicts.filter(x => x.densityRegime === 'pooled' && x.comparatorArm === 'keyword')) {
        console.log(`  crossover [${v.model}] ${v.treatmentArm} vs ${v.comparatorArm}: ${v.verdict} (scale=${v.crossoverScale ?? 'none'}) - ${v.reason}`);
      }
    }
    process.exit(0);
  }

  console.log('Usage: bun eval/suites/learn-scale/cli.ts --selftest | --offline-matrix [--scales 100,1000,10000,100000] [--tasks-per-family 3] | --power-table [--json]');
  process.exit(0);
}

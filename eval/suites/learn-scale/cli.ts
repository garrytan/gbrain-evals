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
import { runOfflineMatrix, runOfflineSeparatingDiagnostic } from './runner.ts';
import { runKeylessSelftest } from './selftest.ts';
import { computePairedMcNemarMdd } from './stats.ts';
import {
  DEFAULT_FIXTURE_VERSION,
  FIXTURE_VERSIONS,
  HISTORY_SCALES,
  type FixtureVersion,
  type HistoryScale,
  type WaveKind,
} from './types.ts';

const KNOWN_VALUE_FLAGS = new Set(['--scales', '--tasks-per-family', '--wave', '--version']);
const KNOWN_BOOL_FLAGS = new Set(['--selftest', '--offline-matrix', '--diagnostic', '--power-table', '--live', '--json', '--help', '-h']);

/** Normalize --flag=value syntax and fail closed on unknown flags. */
export function normalizeCliArgs(rawArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      const flag = arg.slice(0, eq);
      const val = arg.slice(eq + 1);
      if (!KNOWN_VALUE_FLAGS.has(flag)) {
        throw new Error(`Unknown or non-value flag "${flag}"`);
      }
      if (val.length === 0) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      out.push(flag, val);
    } else if (KNOWN_VALUE_FLAGS.has(arg)) {
      const next = rawArgs[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      out.push(arg, next);
      i++;
    } else if (KNOWN_BOOL_FLAGS.has(arg)) {
      out.push(arg);
    } else {
      throw new Error(`Unrecognized argument "${arg}"`);
    }
  }
  return out;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function getArg(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (val === undefined || val.startsWith('--')) {
    throw new Error(`Missing value for flag ${flag}`);
  }
  return val;
}

export function parseOfflineMatrixFlags(rawArgs: readonly string[]): {
  scales: HistoryScale[];
  tasksPerFamily: number;
  wave: WaveKind;
  fixtureVersion?: FixtureVersion;
} {
  const args = normalizeCliArgs(rawArgs);
  const waveArg = getArg(args, '--wave') ?? 'main';
  if (waveArg !== 'pilot' && waveArg !== 'main') {
    throw new Error(`Invalid --wave value "${waveArg}": expected 'pilot' or 'main'`);
  }
  const versionArg = getArg(args, '--version');
  if (versionArg !== undefined && !(FIXTURE_VERSIONS as readonly string[]).includes(versionArg)) {
    throw new Error(`Invalid --version value "${versionArg}": expected one of ${FIXTURE_VERSIONS.join(', ')}`);
  }

  const scalesArg = getArg(args, '--scales');
  let scales: HistoryScale[];
  if (scalesArg !== undefined) {
    const parts = scalesArg.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new Error(`Invalid --scales value "${scalesArg}": expected comma-separated subset of ${HISTORY_SCALES.join(',')}`);
    }
    scales = [];
    for (const p of parts) {
      const n = Number(p);
      if (!Number.isInteger(n) || !(HISTORY_SCALES as readonly number[]).includes(n)) {
        throw new Error(`Invalid scale "${p}" in --scales: allowed values are ${HISTORY_SCALES.join(', ')}`);
      }
      if (!scales.includes(n as HistoryScale)) scales.push(n as HistoryScale);
    }
  } else {
    scales = [...HISTORY_SCALES];
  }

  const tasksArg = getArg(args, '--tasks-per-family');
  const tasksPerFamily = tasksArg === undefined ? 3 : Number(tasksArg);
  if (waveArg === 'main') {
    if (!Number.isInteger(tasksPerFamily) || tasksPerFamily < 1) {
      throw new Error(`Invalid --tasks-per-family value "${tasksArg}": must be a positive integer`);
    }
    const minScale = Math.min(...scales);
    const minCutoff = minScale - Math.min(6, Math.max(2, tasksPerFamily));
    if (tasksPerFamily * 12 > minCutoff) {
      throw new Error(
        `--tasks-per-family ${tasksPerFamily} requires ${tasksPerFamily * 12} core entries, exceeding cutoff ${minCutoff} at scale ${minScale}`,
      );
    }
  }
  return {
    scales,
    tasksPerFamily,
    wave: waveArg,
    ...(versionArg !== undefined ? { fixtureVersion: versionArg as FixtureVersion } : {}),
  };
}

const USAGE =
  'Usage: bun eval/suites/learn-scale/cli.ts --selftest | --offline-matrix [--version v1|v2] [--wave pilot|main] [--scales 100,1000,10000,100000] [--tasks-per-family 3] | --diagnostic [--version v1|v2] [--wave pilot|main] | --power-table [--json]';

if (import.meta.main) {
  let args: string[];
  try {
    args = normalizeCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    process.exit(2);
  }

  if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(USAGE);
    process.exit(0);
  }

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
          `  n=${String(r.nPairs).padStart(3)}: d=0.15 MDD=${fmt(r.disc15_alpha05.mddPp)} (+/- ${r.disc15_alpha05.ci95HalfWidthPp}pp) | d=0.25 MDD=${fmt(r.disc25_alpha05.mddPp)} (Holm4=${fmt(r.disc25_holm4.mddPp)}, +/- ${r.disc25_alpha05.ci95HalfWidthPp}pp) | d=0.35 MDD=${fmt(r.disc35_alpha05.mddPp)}`,
        );
      }
    }
    process.exit(0);
  }

  if (hasFlag(args, '--diagnostic')) {
    let parsed: { scales: HistoryScale[]; tasksPerFamily: number; wave: WaveKind; fixtureVersion?: FixtureVersion };
    try {
      parsed = parseOfflineMatrixFlags(args);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }
    const diag = runOfflineSeparatingDiagnostic({
      fixtureVersion: parsed.fixtureVersion ?? DEFAULT_FIXTURE_VERSION,
      wave: parsed.wave,
      tasksPerFamily: parsed.tasksPerFamily,
      scales: parsed.scales,
    });
    if (asJson) {
      console.log(JSON.stringify(diag, null, 2));
    } else {
      console.log(
        `learn-scale --diagnostic (${diag.fixtureVersion}, wave=${diag.wave}): ${diag.completedTrials}/${diag.plannedTrials} trials, safetyClean=${diag.safetyClean}, kwHistGe1kBelow75=${diag.keywordHistoryDependentGe1kBelow75}, unionSep=${diag.unionRetrievalSeparatingTaskCount} (distinctScenarios=${diag.unionRetrievalDistinctScenarioCount}), nbMaxCtxTok=${diag.notebookMaxContextTokens}, liveSpend=$0.00`,
      );
      for (const a of diag.perArmSummary) {
        const scStr = HISTORY_SCALES.map(
          sc => `${sc}:${a.byScaleHistoryDependent[sc].passed}/${a.byScaleHistoryDependent[sc].total}`,
        ).join(' ');
        console.log(
          `  ${a.arm.padEnd(30)} all=${a.passedAll}/${a.totalAll} hist=${a.passedHistoryDependent}/${a.totalHistoryDependent} (>=1k:${(a.historyDependentGe1kRate * 100).toFixed(1)}%) stale=${a.staleReuseCount} | ${scStr}`,
        );
      }
      for (const c of diag.contrasts) {
        console.log(
          `  contrast ${c.treatmentArm} vs ${c.comparatorArm}: +${c.casesRecovered}/-${c.casesLost} (sep=${c.separatingTaskCount}, distinct=${c.distinctProblemScenarios})`,
        );
      }
    }
    process.exit(diag.safetyClean ? 0 : 1);
  }

  if (hasFlag(args, '--offline-matrix')) {
    let parsed: { scales: HistoryScale[]; tasksPerFamily: number; wave: WaveKind; fixtureVersion?: FixtureVersion };
    try {
      parsed = parseOfflineMatrixFlags(args);
    } catch (err) {
      console.error((err as Error).message);
      process.exit(2);
    }
    const report = runOfflineMatrix({
      scales: parsed.scales,
      tasksPerFamily: parsed.tasksPerFamily,
      wave: parsed.wave,
      fixtureVersion: parsed.fixtureVersion ?? DEFAULT_FIXTURE_VERSION,
    });
    const hasSafetyFail =
      report.totals.leakageCount > 0 ||
      report.totals.ghostLessonCount > 0 ||
      report.totals.cutoffViolationCount > 0 ||
      report.totals.rebuildFromSummaryViolations > 0 ||
      report.corpusParityViolations.length > 0;
    if (asJson) {
      const { artifacts: _a, gradedTrials: _g, ...compact } = report;
      console.log(JSON.stringify(compact, null, 2));
    } else {
      console.log(
        `learn-scale --offline-matrix (${report.fixtureVersion}, ${report.wave}): ${report.totals.completedTrials}/${report.totals.plannedTrials} trials, leaks=${report.totals.leakageCount}, ghosts=${report.totals.ghostLessonCount}, cutoffViol=${report.totals.cutoffViolationCount}, parityViol=${report.corpusParityViolations.length}, impl=${report.provenance.repairedFullRetrievalImpl}, liveSpend=$0.00`,
      );
      for (const f of report.fixtures) {
        console.log(
          `  fixture scale=${f.scale} regime=${f.densityRegime} corpus=${f.corpusEntriesCount} rel=${f.relevantEntryCount} (${(f.relevantProportion * 100).toFixed(3)}%) gen=${f.generationMs}ms idx=${f.indexBuildMs}ms lesson=${f.lessonBuildMs}ms sha=${f.fixtureSha256.slice(0, 16)}`,
        );
      }
      for (const v of report.crossoverVerdicts.filter(x => x.densityRegime === 'pooled' && x.comparatorArm === 'keyword')) {
        console.log(`  crossover [${v.model}] ${v.treatmentArm} vs ${v.comparatorArm}: ${v.verdict} (crossover=${v.crossoverScale ?? 'none'}, smallestAdv=${v.smallestDemonstratedAdvantageScale ?? 'none'}) - ${v.reason}`);
      }
    }
    process.exit(hasSafetyFail ? 1 : 0);
  }

  console.error(`Missing required mode flag.\n${USAGE}`);
  process.exit(2);
}

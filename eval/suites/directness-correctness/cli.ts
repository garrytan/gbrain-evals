#!/usr/bin/env bun
/**
 * Self-contained CLI for the Directness & Correctness 100-question synthetic
 * benchmark, private opt-in pack runner, and GBRA-108 fresh/upgrade release check.
 *
 * Usage:
 *   bun eval/suites/directness-correctness/cli.ts --selftest [--json-out <file>]
 *   bun eval/suites/directness-correctness/cli.ts --validate-pack <path>
 *   bun eval/suites/directness-correctness/cli.ts --mode synthetic [--pack <path>] [--answers <path>]
 *       [--baseline <file>] [--redact-summary] [--json-out <file>] [--md-out <file>]
 *   bun eval/suites/directness-correctness/cli.ts --mode release-check --gbrain-bin <path>
 *       [--install-path fresh|upgrade|existing] [--from-gbrain-bin <path>] [--existing-brain-home <dir>]
 *       [--pack <path>] [--baseline <file>] [--redact-summary] [--json-out <file>] [--md-out <file>]
 *   bun eval/suites/directness-correctness/cli.ts --mode keyword-control --selftest [--json-out <file>]
 *   bun eval/suites/directness-correctness/cli.ts --mode keyword-control (--gbrain-bin <path> | --stub chunk-only|title-prefix)
 *       [--strict] [--skip-cli-parity] [--work-dir <dir>] [--json-out <file>] [--md-out <file>]
 *
 * Zero live API spend: runs strictly offline with hermetic keylessEnv isolation.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { SliceBaseline } from '../../runner/lanes.ts';
import { loadAnswersFile, runGbrainReleaseCheck, runSyntheticAdapter } from './adapter.ts';
import {
  buildKeywordControlFixture,
  createInMemoryKeywordStub,
  formatKeywordControlMarkdown,
  openLiveGbrainKeywordRetriever,
  runKeywordControlSelftest,
  runKeywordControlSuite,
} from './keyword-control.ts';
import { DEFAULT_DATASET_PATH, loadDirectnessCorrectnessPack } from './loader.ts';
import { formatScorecardMarkdown, scorePackRun } from './scorer.ts';
import { runDirectnessCorrectnessSelftest } from './selftest.ts';

const VALUE_FLAGS = new Set([
  '--validate-pack',
  '--mode',
  '--pack',
  '--answers',
  '--baseline',
  '--json-out',
  '--md-out',
  '--gbrain-bin',
  '--install-path',
  '--from-gbrain-bin',
  '--existing-brain-home',
  '--work-dir',
  '--stub',
]);
const BOOL_FLAGS = new Set(['--selftest', '--redact-summary', '--strict', '--skip-cli-parity', '--help', '-h']);

function validateCliArgs(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (VALUE_FLAGS.has(tok)) {
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
        throw new Error(`Flag ${tok} requires a non-empty argument value`);
      }
      i++;
    } else if (BOOL_FLAGS.has(tok)) {
      continue;
    } else {
      throw new Error(`Unknown or unexpected CLI argument: ${tok}`);
    }
  }
}

function flagVal(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const next = args[i + 1];
  if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
    throw new Error(`Flag ${flag} requires a non-empty argument value`);
  }
  return next;
}

function writeOut(filePath: string, content: string): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, abs);
}

function validateSliceBaselineEntry(name: string, raw: unknown, sourcePath: string): SliceBaseline {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid baseline slice "${name}" in ${sourcePath}: expected an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.rate !== 'number' || !Number.isFinite(obj.rate) || obj.rate < 0 || obj.rate > 1) {
    throw new Error(`Invalid baseline slice "${name}" in ${sourcePath}: rate must be a finite number in [0, 1]`);
  }
  if (typeof obj.n !== 'number' || !Number.isInteger(obj.n) || obj.n < 1) {
    throw new Error(`Invalid baseline slice "${name}" in ${sourcePath}: n must be a positive integer`);
  }
  if (obj.mean_latency_ms !== undefined && (typeof obj.mean_latency_ms !== 'number' || !Number.isFinite(obj.mean_latency_ms) || obj.mean_latency_ms < 0)) {
    throw new Error(`Invalid baseline slice "${name}" in ${sourcePath}: mean_latency_ms must be a non-negative finite number`);
  }
  return {
    rate: obj.rate,
    n: obj.n,
    ...(obj.mean_latency_ms !== undefined ? { mean_latency_ms: obj.mean_latency_ms } : {}),
  };
}

function loadBaseline(path: string): Record<string, SliceBaseline> {
  const abs = resolve(path);
  const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Baseline file ${abs} must contain a JSON object`);
  }
  const obj = parsed as Record<string, any>;
  const out: Record<string, SliceBaseline> = {};
  if (obj.summary && typeof obj.summary === 'object' && !Array.isArray(obj.summary) && 'by_stratum' in obj.summary) {
    if (!Array.isArray(obj.summary.by_stratum)) {
      throw new Error(`Baseline file ${abs} has non-array summary.by_stratum`);
    }
    for (let i = 0; i < obj.summary.by_stratum.length; i++) {
      const row = obj.summary.by_stratum[i];
      if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.stratum !== 'string' || row.stratum.trim().length === 0) {
        throw new Error(`Baseline file ${abs} has malformed summary.by_stratum[${i}]`);
      }
      if (typeof row.total !== 'number' || !Number.isInteger(row.total) || row.total < 0) {
        throw new Error(`Baseline file ${abs} has invalid total on stratum "${row.stratum}"`);
      }
      if (row.total === 0) continue;
      out[row.stratum] = validateSliceBaselineEntry(
        row.stratum,
        { rate: row.joint_rate, n: row.total, mean_latency_ms: row.mean_ms },
        abs,
      );
    }
  } else {
    const rawMap = 'slices' in obj ? obj.slices : obj;
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
      throw new Error(`Baseline file ${abs} must define a plain object map of slices`);
    }
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      out[k] = validateSliceBaselineEntry(k, v, abs);
    }
  }
  if (Object.keys(out).length === 0) {
    throw new Error(`Baseline file ${abs} contains zero valid non-empty baseline slices`);
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  validateCliArgs(args);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: bun eval/suites/directness-correctness/cli.ts --selftest | --validate-pack <file> | --mode synthetic|release-check|keyword-control ...');
    return;
  }
  const jsonOut = flagVal(args, '--json-out');
  const mdOut = flagVal(args, '--md-out');
  const requestedMode = flagVal(args, '--mode');
  if (requestedMode !== undefined && requestedMode !== 'synthetic' && requestedMode !== 'release-check' && requestedMode !== 'keyword-control') {
    throw new Error(`Unknown --mode value: ${requestedMode} (expected synthetic, release-check, or keyword-control)`);
  }
  if (requestedMode !== 'keyword-control') {
    for (const kwOnly of ['--strict', '--stub', '--skip-cli-parity']) {
      if (args.includes(kwOnly)) {
        throw new Error(`Flag ${kwOnly} is only supported with --mode keyword-control`);
      }
    }
  }

  if (args.includes('--selftest')) {
    if (requestedMode === 'keyword-control') {
      const kwRes = await runKeywordControlSelftest();
      const out = JSON.stringify(kwRes, null, 2) + '\n';
      if (jsonOut) writeOut(jsonOut, out);
      process.stdout.write(out);
      if (!kwRes.ok) process.exit(1);
      return;
    }
    const baseRes = runDirectnessCorrectnessSelftest();
    const kwRes = await runKeywordControlSelftest();
    const combinedChecks = [...baseRes.checks, ...kwRes.checks];
    const combinedPassed = combinedChecks.filter(c => c.passed).length;
    const combinedFailed = combinedChecks.length - combinedPassed;
    const combined = {
      ok: combinedFailed === 0,
      total: combinedChecks.length,
      passed: combinedPassed,
      failed: combinedFailed,
      checks: combinedChecks,
      keyword_control_selftest: {
        ok: kwRes.ok,
        total: kwRes.total,
        passed: kwRes.passed,
        failed: kwRes.failed,
      },
    };
    const out = JSON.stringify(combined, null, 2) + '\n';
    if (jsonOut) writeOut(jsonOut, out);
    process.stdout.write(out);
    if (!combined.ok) process.exit(1);
    return;
  }

  if (requestedMode === 'keyword-control') {
    const incompatibleKwFlags = ['--pack', '--redact-summary', '--baseline', '--answers', '--install-path', '--from-gbrain-bin', '--existing-brain-home', '--validate-pack'];
    for (const bad of incompatibleKwFlags) {
      if (args.includes(bad)) {
        throw new Error(`Flag ${bad} is not supported with --mode keyword-control`);
      }
    }
    const gbrainBin = flagVal(args, '--gbrain-bin');
    const stubKind = flagVal(args, '--stub');
    const strict = args.includes('--strict');
    const skipCliParity = args.includes('--skip-cli-parity');
    const workDir = flagVal(args, '--work-dir');
    if (Boolean(gbrainBin) === Boolean(stubKind)) {
      throw new Error('--mode keyword-control requires exactly one of --gbrain-bin <path> or --stub chunk-only|title-prefix');
    }
    if (strict && skipCliParity && gbrainBin) {
      throw new Error('--strict cannot be combined with --skip-cli-parity on a live --gbrain-bin run');
    }
    const fixture = buildKeywordControlFixture();
    let retriever;
    if (stubKind) {
      if (stubKind !== 'chunk-only' && stubKind !== 'title-prefix') {
        throw new Error(`--stub must be chunk-only or title-prefix (got ${stubKind})`);
      }
      retriever = createInMemoryKeywordStub(fixture, {
        enableTitlePrefixArm: stubKind === 'title-prefix',
        dropAbsentTypeFilter: stubKind === 'chunk-only',
      });
    } else {
      retriever = await openLiveGbrainKeywordRetriever({
        gbrainBin: gbrainBin!,
        fixture,
        workDir,
      });
    }
    let report;
    try {
      report = await runKeywordControlSuite({
        retriever,
        fixture,
        strict,
        skipCliParity,
      });
    } finally {
      await retriever.close?.();
    }
    const jsonText = JSON.stringify(report, null, 2) + '\n';
    const mdText = formatKeywordControlMarkdown(report);
    if (jsonOut) writeOut(jsonOut, jsonText);
    if (mdOut) writeOut(mdOut, mdText);
    if (!jsonOut) process.stdout.write(jsonText);
    else process.stdout.write(mdText);
    if (!report.overall_passed) process.exit(1);
    return;
  }

  const validatePackPath = flagVal(args, '--validate-pack');
  if (validatePackPath) {
    const { pack, digest } = loadDirectnessCorrectnessPack(resolve(validatePackPath), {
      enforceBuiltinCounts: false,
      verifyCommittedHash: false,
      verifyGoldAnswers: true,
    });
    const out = JSON.stringify({
      ok: true,
      pack_id: pack.pack_id,
      version: pack.version,
      visibility: pack.visibility,
      corpus_docs: pack.corpus.length,
      questions: pack.questions.length,
      digest,
    }, null, 2) + '\n';
    if (jsonOut) writeOut(jsonOut, out);
    process.stdout.write(out);
    return;
  }

  const mode = flagVal(args, '--mode') ?? 'synthetic';
  const packPath = flagVal(args, '--pack') ? resolve(flagVal(args, '--pack')!) : DEFAULT_DATASET_PATH;
  const answersPath = flagVal(args, '--answers');
  const baselinePath = flagVal(args, '--baseline');
  const redactSummary = args.includes('--redact-summary');
  const baselines = baselinePath ? loadBaseline(baselinePath) : undefined;

  const isDefaultPack = packPath === DEFAULT_DATASET_PATH;
  const { pack, digest } = loadDirectnessCorrectnessPack(packPath, {
    enforceBuiltinCounts: isDefaultPack,
    verifyCommittedHash: false,
    verifyGoldAnswers: false,
  });

  if (mode === 'synthetic') {
    const answers = answersPath ? loadAnswersFile(resolve(answersPath)) : runSyntheticAdapter(pack);
    const scorecard = scorePackRun(pack, answers, {
      packDigest: digest,
      mode: answersPath ? 'answers-file' : 'synthetic',
      installPath: 'none',
      baselines,
      redactSummary,
    });
    const jsonText = JSON.stringify(scorecard, null, 2) + '\n';
    const mdText = formatScorecardMarkdown(scorecard);
    if (jsonOut) writeOut(jsonOut, jsonText);
    if (mdOut) writeOut(mdOut, mdText);
    if (!jsonOut) process.stdout.write(jsonText);
    else process.stdout.write(mdText);
    if (!scorecard.overall_passed) process.exit(1);
    return;
  }

  if (mode === 'release-check') {
    const gbrainBin = flagVal(args, '--gbrain-bin');
    if (!gbrainBin) {
      throw new Error('--mode release-check requires --gbrain-bin <path>');
    }
    const inferredExisting = pack.brain_mode === 'existing-brain' || (pack.brain_mode === undefined && pack.corpus.length === 0);
    const installPathRaw = flagVal(args, '--install-path') ?? (inferredExisting ? 'existing' : 'fresh');
    if (installPathRaw !== 'fresh' && installPathRaw !== 'upgrade' && installPathRaw !== 'existing') {
      throw new Error(`--install-path must be fresh, upgrade, or existing (got ${installPathRaw})`);
    }
    const fromGbrainBin = flagVal(args, '--from-gbrain-bin');
    const existingBrainHome = flagVal(args, '--existing-brain-home');
    const workDir = flagVal(args, '--work-dir');

    const run = await runGbrainReleaseCheck({
      gbrainBin,
      installPath: installPathRaw,
      fromGbrainBin,
      existingBrainHome,
      pack,
      workDir,
    });

    const scorecard = scorePackRun(pack, run.answers, {
      packDigest: digest,
      mode: 'release-check',
      installPath: run.installPath,
      gbrainVersion: run.gbrainVersion,
      baselines,
      redactSummary,
      releaseCheckMeta: run.meta,
    });

    const jsonText = JSON.stringify(scorecard, null, 2) + '\n';
    const mdText = formatScorecardMarkdown(scorecard);
    if (jsonOut) writeOut(jsonOut, jsonText);
    if (mdOut) writeOut(mdOut, mdText);
    if (!jsonOut) process.stdout.write(jsonText);
    else process.stdout.write(mdText);
    if (!scorecard.overall_passed) process.exit(1);
    return;
  }

  console.error('Usage: bun eval/suites/directness-correctness/cli.ts --selftest | --validate-pack <file> | --mode synthetic|release-check|keyword-control ...');
  process.exit(2);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}

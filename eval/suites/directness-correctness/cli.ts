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
 *
 * Zero live API spend ($0.00): runs strictly offline with hermetic keylessEnv isolation.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { SliceBaseline } from '../../runner/lanes.ts';
import { loadAnswersFile, runGbrainReleaseCheck, runSyntheticAdapter } from './adapter.ts';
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
]);
const BOOL_FLAGS = new Set(['--selftest', '--redact-summary', '--help', '-h']);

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

function loadBaseline(path: string): Record<string, SliceBaseline> {
  const parsed = JSON.parse(readFileSync(resolve(path), 'utf8')) as Record<string, any>;
  if (parsed?.summary?.by_stratum && Array.isArray(parsed.summary.by_stratum)) {
    const out: Record<string, SliceBaseline> = {};
    for (const row of parsed.summary.by_stratum) {
      if (row && typeof row.stratum === 'string' && typeof row.total === 'number' && row.total > 0) {
        out[row.stratum] = {
          rate: row.joint_rate,
          n: row.total,
          mean_latency_ms: row.mean_ms,
        };
      }
    }
    return out;
  }
  if (parsed.slices && typeof parsed.slices === 'object' && !Array.isArray(parsed.slices)) {
    return parsed.slices as Record<string, SliceBaseline>;
  }
  return parsed as Record<string, SliceBaseline>;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  validateCliArgs(args);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: bun eval/suites/directness-correctness/cli.ts --selftest | --validate-pack <file> | --mode synthetic|release-check ...');
    return;
  }
  const jsonOut = flagVal(args, '--json-out');
  const mdOut = flagVal(args, '--md-out');

  if (args.includes('--selftest')) {
    const res = runDirectnessCorrectnessSelftest();
    const out = JSON.stringify(res, null, 2) + '\n';
    if (jsonOut) writeOut(jsonOut, out);
    process.stdout.write(out);
    if (!res.ok) process.exit(1);
    return;
  }

  const validatePackPath = flagVal(args, '--validate-pack');
  if (validatePackPath) {
    const { pack, digest } = loadDirectnessCorrectnessPack(resolve(validatePackPath), {
      enforceBuiltinCounts: false,
      verifyCommittedHash: false,
      verifyGoldAnswers: false,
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
    const installPathRaw = flagVal(args, '--install-path') ?? (pack.brain_mode === 'existing-brain' ? 'existing' : 'fresh');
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

  console.error('Usage: bun eval/suites/directness-correctness/cli.ts --selftest | --validate-pack <file> | --mode synthetic|release-check ...');
  process.exit(2);
}

if (import.meta.main) {
  main().catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}

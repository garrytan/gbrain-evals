#!/usr/bin/env bun
/**
 * Self-contained keyless CLI for the VOICE-282549 v3 blind evaluation harness
 * pinned to garrytan/gbrain#12060@4437366c2ce3caff935e7f8b5dfb58bd51a46334.
 *
 * Strictly offline and keyless: runs inside enterHermeticEnv (zero provider API
 * keys, zero network calls).
 *
 * Usage:
 *   bun eval/suites/voice-hint-blind/cli.ts --selftest [--json-out <file>]
 *   bun eval/suites/voice-hint-blind/cli.ts --mode contract [--predictions <file>] [--block-file <file>]
 *       [--bundle-dir <dir>] [--json-out <file>] [--md-out <file>]
 *   bun eval/suites/voice-hint-blind/cli.ts --mode blind-pack --pairs <file> --seed <seed> --out-dir <dir>
 *   bun eval/suites/voice-hint-blind/cli.ts --mode regrade --bundle-dir <dir> [--json-out <file>]
 *   bun eval/suites/voice-hint-blind/cli.ts --mode validate-unseen --pack <file> [--json-out <file>]
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { enterHermeticEnv } from '../../runner/hermetic-env.ts';
import { createBlindComparisonBundle } from './blind.ts';
import { expectedVoiceHintBlockFenced } from './contract.ts';
import {
  buildReferenceGoldPredictions,
  loadAllContractFixtures,
  validateUnseenHeldOutPack,
} from './fixtures.ts';
import { regradeArtifactBundle, writeArtifactBundle } from './regrader.ts';
import { formatScorecardMarkdown, scoreVoiceHintRun } from './scorer.ts';
import { runVoiceHintBlindSelftest } from './selftest.ts';
import type { BlindPairInput, CandidatePrediction } from './types.ts';

const VALUE_FLAGS = new Set([
  '--mode',
  '--predictions',
  '--block-file',
  '--bundle-dir',
  '--json-out',
  '--md-out',
  '--pairs',
  '--seed',
  '--out-dir',
  '--pack',
]);
const BOOL_FLAGS = new Set(['--selftest', '--help', '-h']);

function validateCliArgs(args: readonly string[]): void {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (VALUE_FLAGS.has(tok)) {
      if (seen.has(tok)) {
        throw new Error(`Duplicate CLI flag: ${tok}`);
      }
      seen.add(tok);
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
        throw new Error(`Flag ${tok} requires a non-empty argument value`);
      }
      i++;
    } else if (BOOL_FLAGS.has(tok)) {
      if (seen.has(tok)) {
        throw new Error(`Duplicate CLI flag: ${tok}`);
      }
      seen.add(tok);
    } else {
      throw new Error(`Unknown or unexpected CLI argument: ${tok}`);
    }
  }
  if (seen.has('--selftest') && seen.has('--mode')) {
    throw new Error('Flags --selftest and --mode are mutually exclusive');
  }
}

function flagVal(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  return args[i + 1];
}

function writeOut(filePath: string, content: string): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, abs);
}

function loadPredictionsFile(filePath: string): CandidatePrediction[] {
  const raw = readFileSync(resolve(filePath), 'utf8').trim();
  if (raw.startsWith('[')) {
    return JSON.parse(raw) as CandidatePrediction[];
  }
  return raw
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as CandidatePrediction);
}

function main(): void {
  const args = process.argv.slice(2);
  validateCliArgs(args);

  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.log(
      'Usage: bun eval/suites/voice-hint-blind/cli.ts --selftest | --mode contract|blind-pack|regrade|validate-unseen ...',
    );
    return;
  }

  const herm = enterHermeticEnv('voice-hint-blind-cli');
  try {
    const jsonOut = flagVal(args, '--json-out');
    const mdOut = flagVal(args, '--md-out');

    if (args.includes('--selftest')) {
      const res = runVoiceHintBlindSelftest();
      const body = JSON.stringify(res, null, 2) + '\n';
      if (jsonOut) writeOut(jsonOut, body);
      process.stdout.write(body);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    const mode = flagVal(args, '--mode');
    if (mode === 'contract') {
      const fixtures = loadAllContractFixtures();
      const predFile = flagVal(args, '--predictions');
      const blockFile = flagVal(args, '--block-file');
      const bundleDir = flagVal(args, '--bundle-dir');

      const predictions = predFile
        ? loadPredictionsFile(predFile)
        : buildReferenceGoldPredictions(fixtures.all_cases);
      const blockText = blockFile
        ? readFileSync(resolve(blockFile), 'utf8')
        : expectedVoiceHintBlockFenced('openclaw');

      const scorecard = scoreVoiceHintRun(fixtures.all_cases, predictions, {
        contractCasesSha256: fixtures.contract_cases_sha256,
        blockText,
      });

      if (bundleDir) {
        writeArtifactBundle({
          bundleDir,
          predictions,
          scorecard,
          blockText,
        });
      }

      const jsonBody = JSON.stringify(scorecard, null, 2) + '\n';
      if (jsonOut) writeOut(jsonOut, jsonBody);
      if (mdOut) writeOut(mdOut, formatScorecardMarkdown(scorecard));
      process.stdout.write(jsonBody);
      if (!scorecard.overall_passed) process.exitCode = 1;
      return;
    }

    if (mode === 'blind-pack') {
      const pairsFile = flagVal(args, '--pairs');
      const seed = flagVal(args, '--seed');
      const outDir = flagVal(args, '--out-dir');
      if (!pairsFile || !seed || !outDir) {
        throw new Error('--mode blind-pack requires --pairs <file> --seed <seed> --out-dir <dir>');
      }
      const pairs = JSON.parse(readFileSync(resolve(pairsFile), 'utf8')) as BlindPairInput[];
      const bundle = createBlindComparisonBundle(pairs, seed);
      const absOut = resolve(outDir);
      writeOut(join(absOut, 'judge-inputs.json'), JSON.stringify(bundle.judge_packets, null, 2) + '\n');
      writeOut(
        join(absOut, 'blind-mapping.sealed.json'),
        JSON.stringify(bundle.sealed_mapping, null, 2) + '\n',
      );
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            pairs_count: bundle.sealed_mapping.pairs_count,
            judge_packets_count: bundle.judge_packets.length,
            mapping_sha256: bundle.sealed_mapping.mapping_sha256,
            judge_inputs_path: join(absOut, 'judge-inputs.json'),
            sealed_mapping_path: join(absOut, 'blind-mapping.sealed.json'),
          },
          null,
          2,
        ) + '\n',
      );
      return;
    }

    if (mode === 'regrade') {
      const bundleDir = flagVal(args, '--bundle-dir');
      if (!bundleDir) {
        throw new Error('--mode regrade requires --bundle-dir <dir>');
      }
      const res = regradeArtifactBundle(bundleDir);
      const body = JSON.stringify(res, null, 2) + '\n';
      if (jsonOut) writeOut(jsonOut, body);
      process.stdout.write(body);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (mode === 'validate-unseen') {
      const packPath = flagVal(args, '--pack');
      if (!packPath) {
        throw new Error('--mode validate-unseen requires --pack <file>');
      }
      const fixtures = loadAllContractFixtures();
      const seal = validateUnseenHeldOutPack(packPath, fixtures.all_cases);
      const body = JSON.stringify(seal, null, 2) + '\n';
      if (jsonOut) writeOut(jsonOut, body);
      process.stdout.write(body);
      return;
    }

    throw new Error(`Unknown --mode: ${String(mode)}`);
  } finally {
    herm.restore();
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

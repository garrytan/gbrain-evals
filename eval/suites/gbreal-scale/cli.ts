#!/usr/bin/env bun
/**
 * CLI entry point for GBREAL-279732 (Real GBrain v0.60.844.0 Memory Scaling Benchmark).
 *
 * Subcommands:
 *   --selftest [--gbrain-dir <dir>]
 *     Runs keyless planted-bug selftest ($0.00 live API spend, zero external network).
 *   --q2-regression --gbrain-dir <dir> --pg-container <name> --pg-base-url <url> --work-dir <dir> --out <path>
 *     Runs the separate deterministic $0 Q2 temporal-integrity regression against unmodified v0.60.844.0.
 */
import { writeFileSync } from 'node:fs';
import { runQ2TemporalRegression } from './q2-temporal.ts';
import { runGbrealSelftest } from './selftest.ts';

function flagVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    const gbrainDir = flagVal(args, '--gbrain-dir');
    const summary = await runGbrealSelftest({ gbrainCheckoutDir: gbrainDir });
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exit(1);
    return;
  }

  if (args.includes('--q2-regression')) {
    const gbrainCheckoutDir = flagVal(args, '--gbrain-dir');
    const pgAdminContainer = flagVal(args, '--pg-container') ?? 'gbreal-pg16';
    const pgBaseUrl = flagVal(args, '--pg-base-url') ?? 'postgresql://gbrain:gbrain_local_eval@127.0.0.1:54329';
    const workDir = flagVal(args, '--work-dir');
    const outPath = flagVal(args, '--out');
    if (!gbrainCheckoutDir || !workDir) {
      throw new Error('--q2-regression requires --gbrain-dir and --work-dir');
    }
    const receipt = await runQ2TemporalRegression({
      gbrainCheckoutDir,
      pgAdminContainer,
      pgBaseUrl,
      workDir,
    });
    if (outPath) writeFileSync(outPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }

  console.error('Usage: bun eval/suites/gbreal-scale/cli.ts --selftest [--gbrain-dir <dir>] | --q2-regression ...');
  process.exit(2);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  });
}

#!/usr/bin/env bun
/**
 * CLI entrypoint for CORRECTNESS-285997 v1 (correctness-memory offline eval slice).
 * Disabled by default per PR #1 hard boundary; $0.00 external spend.
 *
 * Commands:
 *   bun eval/suites/correctness-memory/cli.ts --selftest
 *   bun eval/suites/correctness-memory/cli.ts run [--enable] [--json-out <file>] [--md-out <file>]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  renderCorrectnessMemoryMarkdown,
  runCorrectnessMemorySuite,
} from './harness.ts';
import { runCorrectnessMemorySelftest } from './selftest.ts';

function writeArtifact(outPath: string, content: string): { path: string; sha256: string; bytes: number } {
  const abs = resolve(outPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return {
    path: abs,
    sha256: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };

  if (args.includes('--selftest')) {
    const report = await runCorrectnessMemorySelftest();
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exit(report.all_passed ? 0 : 1);
  }

  if (args[0] === 'run') {
    const enabled = args.includes('--enable');
    const report = await runCorrectnessMemorySuite({ enabled });
    const jsonOut = flag('--json-out');
    const mdOut = flag('--md-out');
    const written: Record<string, unknown> = {};
    if (jsonOut) written.json = writeArtifact(jsonOut, JSON.stringify(report, null, 2) + '\n');
    if (mdOut) written.md = writeArtifact(mdOut, renderCorrectnessMemoryMarkdown(report));

    const summary = {
      schema: report.schema,
      enabled: report.enabled,
      disabled_parity_verified: report.disabled_parity_verified,
      pooled_headline_prohibited: report.pooled_headline_prohibited,
      stop_rules_triggered: report.stop_rules_triggered,
      cost_buckets: report.cost_buckets,
      reporting_axes: report.reporting_axes,
      ...(Object.keys(written).length > 0 ? { written } : {}),
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    process.exit(report.stop_rules_triggered.length === 0 ? 0 : 1);
  }

  process.stdout.write(
    [
      'CORRECTNESS-285997 v1: correctness-memory offline evaluation slice (disabled by default, $0.00 spend)',
      'Usage:',
      '  bun eval/suites/correctness-memory/cli.ts --selftest',
      '  bun eval/suites/correctness-memory/cli.ts run [--enable] [--json-out <file>] [--md-out <file>]',
      '',
    ].join('\n'),
  );
}

if (import.meta.main) {
  await main();
}

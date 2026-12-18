#!/usr/bin/env bun
/**
 * Keyless $0 CLI entrypoint for RIGHT-MEMORY-285825 PR #1 Behavioral Baseline.
 *
 * Disabled by default; runs 100% synthetic/public clean-room fixtures against
 * local keyless PGLite (and optional Docker PG16 via --with-docker-pg16 or
 * --pg-url) with zero external network or paid API calls.
 *
 * Usage:
 *   bun eval/suites/right-memory-baseline/cli.ts [--out-dir <dir>] [--with-docker-pg16] [--pg-url <url>] [--json] [--selftest]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startPgvectorContainer } from '../../runner/engine-bench/surface-parity.ts';
import { renderBaselineReportMarkdown, runRightMemoryBaselineSuite } from './harness.ts';

function parseArgs(argv: readonly string[]): {
  outDir: string | null;
  json: boolean;
  selftest: boolean;
  withDockerPg16: boolean;
  pgUrl: string | null;
} {
  let outDir: string | null = null;
  let json = false;
  let selftest = false;
  let withDockerPg16 = false;
  let pgUrl: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--out-dir' && argv[i + 1]) {
      outDir = argv[i + 1]!;
      i += 1;
    } else if (arg === '--pg-url' && argv[i + 1]) {
      pgUrl = argv[i + 1]!;
      i += 1;
    } else if (arg === '--with-docker-pg16') {
      withDockerPg16 = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--selftest') {
      selftest = true;
    }
  }
  return { outDir, json, selftest, withDockerPg16, pgUrl };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let container: { url: string; name: string; image_digest: string; stop: () => void } | null = null;
  let pg16DatabaseUrl: string | null = args.pgUrl;
  let pg16ImageDigest: string | null = null;

  try {
    if (args.withDockerPg16 && !pg16DatabaseUrl) {
      container = await startPgvectorContainer('pgvector/pgvector:pg16');
      pg16DatabaseUrl = container.url;
      pg16ImageDigest = container.image_digest || 'pgvector/pgvector:pg16';
    }

    const report = await runRightMemoryBaselineSuite({
      bootstrapDraws: args.selftest ? 1000 : 2000,
      pg16DatabaseUrl,
      pg16ImageDigest,
    });

    if (args.outDir) {
      mkdirSync(args.outDir, { recursive: true });
      writeFileSync(
        join(args.outDir, 'executed-baseline-v1.json'),
        JSON.stringify(report, null, 2) + '\n',
        'utf8',
      );
      writeFileSync(
        join(args.outDir, 'executed-baseline-v1.md'),
        renderBaselineReportMarkdown(report),
        'utf8',
      );
      writeFileSync(
        join(args.outDir, 'preregistration-manifest.json'),
        JSON.stringify(report.preregistration, null, 2) + '\n',
        'utf8',
      );
    }

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderBaselineReportMarkdown(report));
    }

    if (!report.wrong_action_negative_control_proof.passed) {
      process.exitCode = 1;
    }
  } finally {
    if (container) {
      container.stop();
    }
  }
}

if (import.meta.main) {
  await main();
}

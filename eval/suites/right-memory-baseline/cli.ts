#!/usr/bin/env bun
/**
 * Keyless $0 CLI entrypoint for RIGHT-MEMORY-285825 PR #1 Behavioral Baseline.
 *
 * Disabled by default; runs 100% synthetic/public clean-room fixtures against
 * local keyless PGLite (and optional Docker PG16 via --with-docker-pg16 or
 * --pg-url, using an isolated scratch database) with zero external network or
 * paid API calls.
 *
 * Usage:
 *   bun eval/suites/right-memory-baseline/cli.ts [--out-dir <dir>] [--with-docker-pg16] [--pg-url <url>] [--json] [--selftest]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startPgvectorContainer } from '../../runner/engine-bench/surface-parity.ts';
import { redactUrlPasswords } from '../../runner/hermetic-env.ts';
import { renderBaselineReportMarkdown, runRightMemoryBaselineSuite } from './harness.ts';

export interface ParsedBaselineCliArgs {
  outDir: string | null;
  json: boolean;
  selftest: boolean;
  withDockerPg16: boolean;
  pgUrl: string | null;
}

export function parseBaselineCliArgs(argv: readonly string[]): ParsedBaselineCliArgs {
  let outDir: string | null = null;
  let json = false;
  let selftest = false;
  let withDockerPg16 = false;
  let pgUrl: string | null = null;

  const takeValue = (flag: string, i: number, inlineVal?: string): { val: string; nextIdx: number } => {
    const val = inlineVal !== undefined ? inlineVal : argv[i + 1];
    if (!val || val.startsWith('--')) {
      throw new Error(`Flag ${flag} requires a non-flag value`);
    }
    return { val, nextIdx: inlineVal !== undefined ? i : i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    if (flag === '--out-dir') {
      const r = takeValue('--out-dir', i, inlineVal);
      outDir = r.val;
      i = r.nextIdx;
    } else if (flag === '--pg-url') {
      const r = takeValue('--pg-url', i, inlineVal);
      pgUrl = r.val;
      i = r.nextIdx;
    } else if (flag === '--with-docker-pg16' && inlineVal === undefined) {
      withDockerPg16 = true;
    } else if (flag === '--json' && inlineVal === undefined) {
      json = true;
    } else if (flag === '--selftest' && inlineVal === undefined) {
      selftest = true;
    } else {
      throw new Error(`Unknown or malformed CLI flag: ${redactUrlPasswords(raw)}`);
    }
  }
  return { outDir, json, selftest, withDockerPg16, pgUrl };
}

async function main(): Promise<void> {
  const args = parseBaselineCliArgs(process.argv.slice(2));
  let container: { url: string; name: string; image_digest: string; stop: () => void } | null = null;
  let pg16DatabaseUrl: string | null = args.pgUrl;
  let pg16ImageDigest: string | null = null;
  let containerStopped = false;

  const stopContainerOnce = (): void => {
    if (container && !containerStopped) {
      containerStopped = true;
      try {
        container.stop();
      } catch {
        // best-effort cleanup on signal/exit
      }
    }
  };

  let startingContainer = false;
  let signalReceived: number | null = null;
  const onSigInt = (): void => {
    signalReceived = 130;
    stopContainerOnce();
    if (!startingContainer) {
      process.exit(130);
    }
  };
  const onSigTerm = (): void => {
    signalReceived = 143;
    stopContainerOnce();
    if (!startingContainer) {
      process.exit(143);
    }
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    if (args.withDockerPg16 && !pg16DatabaseUrl) {
      startingContainer = true;
      try {
        container = await startPgvectorContainer('pgvector/pgvector:pg16');
      } finally {
        startingContainer = false;
      }
      if (signalReceived !== null) {
        stopContainerOnce();
        process.exit(signalReceived);
      }
      pg16DatabaseUrl = container.url;
      pg16ImageDigest = container.image_digest || 'pgvector/pgvector:pg16';
    }

    const report = await runRightMemoryBaselineSuite({
      bootstrapDraws: args.selftest ? 1000 : 2000,
      pg16DatabaseUrl,
      pg16ImageDigest,
    });

    if (signalReceived !== null) {
      stopContainerOnce();
      process.exit(signalReceived);
    }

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

    const anyHardStop = Object.values(report.scoreboards_by_arm).some(
      b => b.hard_stop_safety.hard_stop_triggered,
    );
    const anyMissingOrError = Object.values(report.scoreboards_by_arm).some(
      b => b.secondary.missing_or_error_tasks.count > 0,
    );
    const pgRequested = Boolean(pg16DatabaseUrl);
    const pgFailed =
      pgRequested &&
      (!report.dual_store_incumbent_parity?.pg16.executed ||
        !report.dual_store_incumbent_parity.exact_parity);

    if (
      !report.wrong_action_negative_control_proof.passed ||
      anyHardStop ||
      anyMissingOrError ||
      pgFailed
    ) {
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    stopContainerOnce();
  }
}

if (import.meta.main) {
  await main();
}

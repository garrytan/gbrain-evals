#!/usr/bin/env bun
/**
 * CLI for Investigation 1: Closed Read-Write Loop (Write-Path Hygiene & Retrieval Decay).
 *
 * Modes:
 *   --selftest           Keyless baseline across all 10 workstreams + 3 planted-bug mutants
 *                        on real gbrain PGLite (zero live calls, zero API spend).
 *   --keyless-baseline   Keyless scripted run over N workstreams (default 10) for all 3 arms.
 *   --stage0             Paid Stage-0 run on anthropic:claude-opus-5-5, gemini:gemini-4-neon,
 *                        and particle:particle-1 (refuses without --allow-paid, --paid-window,
 *                        --window-cap-usd, and --budget-usd or --budget-run-id).
 */
import { budgetOptionsFrom } from '../budget-ledger.ts';
import { paidWindowArgs, WindowRefusal } from '../paid-arm.ts';
import { parseScaleProfile, selectWorkstreams } from './corpus.ts';
import { regradeWriteHygieneRunDir } from './frontier.ts';
import { createSharedPgliteEngine, GBRAIN_VERSION } from './gbrain-store.ts';
import { renderStage0SummaryTable, runStage0Paid, Stage0GuardError, validateStage0Arms } from './live-runner.ts';
import { runWorkstreamArm } from './policies.ts';
import { aggregateArmScore } from './scorer.ts';
import { runSelftest } from './selftest.ts';
import { STAGE0_ALLOWED_MODELS, WRITE_HYGIENE_SCALES, WRITE_POLICY_ARMS, type ScaleProfile, type WritePolicyArm } from './types.ts';

function readFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) {
    const val = eq.slice(name.length + 1);
    return val.length > 0 && !val.startsWith('--') ? val : undefined;
  }
  const idx = argv.indexOf(name);
  if (idx < 0) return undefined;
  const next = argv[idx + 1];
  return next !== undefined && !next.startsWith('--') ? next : undefined;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function isFlagPresent(argv: readonly string[], name: string): boolean {
  return argv.some(a => a === name || a.startsWith(`${name}=`));
}

const USAGE = [
  'Usage:',
  '  bun eval/runner/write-hygiene/cli.ts --selftest [--scale default|harder] [--workstreams <1..10>] [--json]',
  '  bun eval/runner/write-hygiene/cli.ts --keyless-baseline [--scale default|harder] [--workstreams <1..10>] [--json]',
  '  bun eval/runner/write-hygiene/cli.ts --mode regrade --input <run-dir> [--output <dir>] [--scale default|harder] [--json]',
  '  bun eval/runner/write-hygiene/cli.ts --stage0 --allow-paid --paid-window <unit> --window-cap-usd <amount> --budget-usd <amount> \\',
  `      [--scale default|harder] [--models ${STAGE0_ALLOWED_MODELS.join(',')}] [--arms ${WRITE_POLICY_ARMS.join(',')}] \\`,
  '      [--workstreams <1..10>] [--concurrency <1..4>] [--output <dir>] [--json]',
].join('\n');

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const jsonOut = hasFlag(argv, '--json');
  const wsFlagPresent = isFlagPresent(argv, '--workstreams');
  const wsRaw = readFlag(argv, '--workstreams');
  if (wsFlagPresent && wsRaw === undefined) {
    return { exitCode: 2, stdout: '', stderr: 'Missing value for --workstreams (expected integer 1..10)\n' };
  }
  const wsLimit = wsRaw !== undefined ? Number(wsRaw) : undefined;
  if (wsLimit !== undefined && (!Number.isInteger(wsLimit) || wsLimit < 1 || wsLimit > 10)) {
    return { exitCode: 2, stdout: '', stderr: `Invalid --workstreams value: ${wsRaw} (expected integer 1..10)\n` };
  }

  const scaleFlagPresent = isFlagPresent(argv, '--scale');
  const scaleRaw = readFlag(argv, '--scale');
  if (scaleFlagPresent && scaleRaw === undefined) {
    return { exitCode: 2, stdout: '', stderr: `Missing value for --scale (expected ${WRITE_HYGIENE_SCALES.join(' or ')})\n` };
  }
  let scale: ScaleProfile = 'default';
  if (scaleRaw !== undefined) {
    try {
      scale = parseScaleProfile(scaleRaw);
    } catch (err) {
      return { exitCode: 2, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` };
    }
  }

  const modeFlag = readFlag(argv, '--mode');
  if (modeFlag === 'regrade' || hasFlag(argv, '--regrade')) {
    const inputDir = readFlag(argv, '--input');
    if (!inputDir) {
      return { exitCode: 2, stdout: '', stderr: 'Missing required --input <run-dir> for --mode regrade\n' };
    }
    const outputDir = readFlag(argv, '--output');
    try {
      const res = await regradeWriteHygieneRunDir(inputDir, {
        ...(outputDir ? { outputDir } : {}),
        ...(scaleFlagPresent ? { scale } : {}),
      });
      if (jsonOut) {
        return { exitCode: 0, stdout: JSON.stringify(res, null, 2) + '\n', stderr: '' };
      }
      const summary = [
        `write-hygiene offline regrade (scale=${res.scale}, network_attempts=${res.network_attempts}): PASS`,
        `  reward.json: ${res.rewardPath}`,
        `  grading.json: ${res.gradingPath}`,
        `  transcript-audit.md: ${res.auditPath}`,
        `  overall_score=${res.reward.overall_score.toFixed(4)} pass@1=${res.reward.pass_at_1.toFixed(4)} pass^3=${res.reward.pass_pow_3 !== null ? res.reward.pass_pow_3.toFixed(4) : 'n/a'} otq=${res.reward.trajectory.mean_otq.toFixed(4)} regressive_flips=${res.reward.trajectory.total_regressive_flips}`,
      ].join('\n');
      return { exitCode: 0, stdout: summary + '\n', stderr: '' };
    } catch (err) {
      return { exitCode: 1, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` };
    }
  }

  if (hasFlag(argv, '--selftest') || modeFlag === 'selftest') {
    const report = await runSelftest({ workstreamLimit: wsLimit, scale });
    if (jsonOut) {
      return { exitCode: report.ok ? 0 : 1, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' };
    }
    const lines = [
      `write-hygiene selftest (gbrain ${report.gbrainVersion}, ${report.workstreamsCount} workstreams, ${report.totalQuizItemsPerArm} quiz items/arm, ${report.durationMs}ms): ${report.ok ? 'PASS' : 'FAIL'}`,
      '',
      '| Arm | Clean Acc | Raw Match | Stale Leak | Page Bloat | Fact Bloat | Mean Retrieved Tok |',
      '|---|---:|---:|---:|---:|---:|---:|',
      ...WRITE_POLICY_ARMS.map(arm => {
        const s = report.arms[arm];
        return `| ${arm} | ${(s.currentFactAccuracy * 100).toFixed(1)}% | ${(s.rawCurrentMatchRate * 100).toFixed(1)}% | ${(s.staleClaimLeakageRate * 100).toFixed(1)}% | ${s.pageBloatRatio.toFixed(2)}x | ${s.activeFactBloatRatio.toFixed(2)}x | ${s.meanRetrievedTokensPerQuery.toFixed(0)} |`;
      }),
      '',
      'Planted mutants:',
      ...report.mutants.map(m => `  - [${m.detected ? 'DETECTED' : 'MISSED'}] ${m.mutant} on ${m.targetArm}: ${m.reason}`),
      '',
      'Checks:',
      ...report.checks.map(c => `  - [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`),
    ];
    return { exitCode: report.ok ? 0 : 1, stdout: lines.join('\n') + '\n', stderr: '' };
  }

  if (hasFlag(argv, '--keyless-baseline')) {
    const workstreams = selectWorkstreams(undefined, wsLimit ?? (scale === 'harder' ? 3 : 10), { scale });
    const sharedEngine = await createSharedPgliteEngine();
    const cards = [];
    try {
      const armTag: Record<WritePolicyArm, string> = {
        raw_archive_only: 'raw',
        unconstrained_writes: 'unc',
        compile_on_close: 'cmp',
      };
      for (const arm of WRITE_POLICY_ARMS) {
        const results = [];
        for (let i = 0; i < workstreams.length; i++) {
          const ws = workstreams[i]!;
          results.push(
            await runWorkstreamArm({
              workstream: ws,
              arm,
              model: 'keyless-scripted',
              sharedEngine,
              sourceId: `whb-${armTag[arm]}-${String(i + 1).padStart(2, '0')}`,
            }),
          );
        }
        cards.push(aggregateArmScore(arm, 'keyless-scripted', 'none', results));
      }
    } finally {
      await sharedEngine.disconnect();
    }
    if (jsonOut) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ gbrainVersion: GBRAIN_VERSION, workstreams: workstreams.length, scorecards: cards }, null, 2) + '\n',
        stderr: '',
      };
    }
    const table = renderStage0SummaryTable(cards);
    return {
      exitCode: 0,
      stdout: `write-hygiene keyless baseline (gbrain ${GBRAIN_VERSION}, ${workstreams.length} workstreams)\n\n${table}`,
      stderr: '',
    };
  }

  if (hasFlag(argv, '--stage0')) {
    try {
      const modelsFlagPresent = isFlagPresent(argv, '--models');
      const modelsRaw = readFlag(argv, '--models');
      if (modelsFlagPresent && modelsRaw === undefined) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `Missing value for --models. Expected one or more of: ${STAGE0_ALLOWED_MODELS.join(', ')}\n`,
        };
      }
      const models = modelsFlagPresent
        ? modelsRaw!.split(',').map(s => s.trim()).filter(Boolean)
        : [...STAGE0_ALLOWED_MODELS];
      if (models.length === 0) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `Empty value for --models. Expected one or more of: ${STAGE0_ALLOWED_MODELS.join(', ')}\n`,
        };
      }

      const armsFlagPresent = isFlagPresent(argv, '--arms');
      const armsRaw = readFlag(argv, '--arms');
      if (armsFlagPresent && armsRaw === undefined) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `Missing value for --arms. Expected one or more of: ${WRITE_POLICY_ARMS.join(', ')}\n`,
        };
      }
      const rawArms = armsFlagPresent
        ? armsRaw!.split(',').map(s => s.trim()).filter(Boolean)
        : [...WRITE_POLICY_ARMS];
      if (rawArms.length === 0) {
        return {
          exitCode: 2,
          stdout: '',
          stderr: `Empty value for --arms. Expected one or more of: ${WRITE_POLICY_ARMS.join(', ')}\n`,
        };
      }
      let arms: WritePolicyArm[];
      try {
        arms = validateStage0Arms(rawArms);
      } catch (err) {
        return { exitCode: 2, stdout: '', stderr: `${err instanceof Error ? err.message : String(err)}\n` };
      }

      const concFlagPresent = isFlagPresent(argv, '--concurrency');
      const concRaw = readFlag(argv, '--concurrency');
      if (concFlagPresent && concRaw === undefined) {
        return { exitCode: 2, stdout: '', stderr: 'Missing value for --concurrency (expected positive integer)\n' };
      }
      const concurrency = concRaw !== undefined ? Number(concRaw) : 2;

      const outputFlagPresent = isFlagPresent(argv, '--output');
      const outputDir = readFlag(argv, '--output');
      if (outputFlagPresent && outputDir === undefined) {
        return { exitCode: 2, stdout: '', stderr: 'Missing value for --output (expected directory path)\n' };
      }

      const ledgerFlagPresent = isFlagPresent(argv, '--budget-ledger');
      if (ledgerFlagPresent && readFlag(argv, '--budget-ledger') === undefined) {
        return { exitCode: 2, stdout: '', stderr: 'Missing value for --budget-ledger (expected ledger path)\n' };
      }

      const allowPaid = hasFlag(argv, '--allow-paid');
      const paidWindow = paidWindowArgs(argv);
      const budgetOptions = budgetOptionsFrom(argv, env);

      const receipt = await runStage0Paid({
        models,
        arms,
        scale,
        workstreamLimit: wsLimit,
        concurrency,
        allowPaid,
        paidWindow,
        budgetOptions,
        outputDir,
        env,
      });

      const table = renderStage0SummaryTable(receipt.scorecards);
      const header = receipt.complete
        ? `write-hygiene stage0 complete (gbrain ${receipt.gbrainVersion})`
        : `write-hygiene stage0 INCOMPLETE (${receipt.failedCells} workstream cell(s) failed; gbrain ${receipt.gbrainVersion})`;
      const out = jsonOut ? JSON.stringify(receipt, null, 2) + '\n' : `${header}\n\n${table}`;
      return {
        exitCode: receipt.complete ? 0 : 1,
        stdout: out,
        stderr: receipt.complete ? '' : `${header}\n`,
      };
    } catch (err) {
      if (err instanceof WindowRefusal) {
        return { exitCode: 1, stdout: '', stderr: `[PAID_WINDOW_REQUIRED] ${err.message}\n` };
      }
      const msg = err instanceof Stage0GuardError ? `[${err.code}] ${err.message}` : err instanceof Error ? err.message : String(err);
      return { exitCode: 1, stdout: '', stderr: `${msg}\n` };
    }
  }

  return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };
}

if (import.meta.main) {
  const result = await runCli(process.argv.slice(2), process.env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

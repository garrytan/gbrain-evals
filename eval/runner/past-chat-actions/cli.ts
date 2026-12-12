#!/usr/bin/env bun
/**
 * CLI for past-chat-actions (GST-4414 pre-pilot fixes, Stage-0 mechanical smoke gate, offline regrade, selftest).
 *
 * Subcommands / modes:
 *   --selftest                               Keyless planted-bug selftest (zero network, zero API spend).
 *   regrade --input <dir> [--output <dir>]   Separate artifact-only offline regrade + transcript audit.
 *   resizing --discordance <0..1>            Compute exact Connor clustered paired-binary resizing plan.
 *   check-world <world.json> [--world-dir]   Run leak check (and optional chats/ confinement check).
 *   --stage0 [--dry-run-fixtures --output]   Stage-0 smoke runner (live execution fails closed without
 *                                            --allow-paid, --paid-window, --window-cap-usd, --budget-usd).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { budgetOptionsFrom } from '../budget-ledger.ts';
import { checkWorld, type World } from './leak-check.ts';
import { verifyConfinedWorldConversations } from './path-confinement.ts';
import { computeResizingPlan } from './resizing.ts';
import {
  assertStage0PaidGuard,
  buildStage0Schedule,
  parseStage0PaidWindow,
  PAST_CHAT_ACTIONS_UNDER_TEST_MODELS,
  PastChatStage0Error,
  regradeStage0RunDir,
  runPastChatActionsSelftest,
  writeDryRunFixtureRunDir,
} from './stage0.ts';

function readFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(name + '='));
  if (eq) {
    const v = eq.slice(name.length + 1);
    return v.length > 0 && !v.startsWith('--') ? v : undefined;
  }
  const idx = argv.indexOf(name);
  if (idx < 0) return undefined;
  const next = argv[idx + 1];
  return next !== undefined && !next.startsWith('--') ? next : undefined;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

const USAGE = [
  'Usage:',
  '  bun eval/runner/past-chat-actions/cli.ts --selftest [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts regrade --input <run-dir> [--output <dir>] [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts --mode regrade --input <run-dir> [--output <dir>] [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts resizing --discordance <0..1> [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts check-world <world.json> [--world-dir <dir>] [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts --stage0 --dry-run-fixtures --output <dir> [--json]',
  '  bun eval/runner/past-chat-actions/cli.ts --stage0 --worlds-dir <dir> --allow-paid --paid-window <unit> --window-cap-usd <n> --budget-usd <n> [--models ...] [--json]',
].join('\n');

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const jsonOut = hasFlag(argv, '--json');
  const modeFlag = readFlag(argv, '--mode');
  const firstPositional = argv.find(a => !a.startsWith('-'));

  if (hasFlag(argv, '--selftest') || modeFlag === 'selftest' || firstPositional === 'selftest') {
    const report = await runPastChatActionsSelftest();
    if (jsonOut) {
      return { exitCode: report.ok ? 0 : 1, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' };
    }
    const lines = [
      'past-chat-actions selftest (' + report.duration_ms + 'ms, network_attempts=' + report.network_attempts + '): ' + (report.ok ? 'PASS' : 'FAIL'),
      ...report.checks.map(c => '  - [' + (c.pass ? 'PASS' : 'FAIL') + '] ' + c.id + ': ' + c.detail),
    ];
    return { exitCode: report.ok ? 0 : 1, stdout: lines.join('\n') + '\n', stderr: '' };
  }

  if (firstPositional === 'regrade' || modeFlag === 'regrade' || hasFlag(argv, '--regrade')) {
    const inputDir = readFlag(argv, '--input');
    if (!inputDir) {
      return { exitCode: 2, stdout: '', stderr: 'Missing required --input <run-dir> for offline regrade\n' };
    }
    const outputDir = readFlag(argv, '--output');
    try {
      const res = await regradeStage0RunDir(inputDir, outputDir ? { outputDir } : {});
      if (jsonOut) {
        return { exitCode: res.gate.pass ? 0 : 1, stdout: JSON.stringify(res, null, 2) + '\n', stderr: '' };
      }
      const lines = [
        'past-chat-actions offline regrade (run_id=' + res.run_id + ', network_attempts=' + res.network_attempts + '): ' + (res.gate.pass ? 'PASS' : 'FAIL'),
        '  gbrain_activation=' + (res.gate.gbrain_activation_rate * 100).toFixed(1) + '% files_baseline=' + (res.gate.files_baseline_accuracy * 100).toFixed(1) + '% gbrain_accuracy=' + (res.gate.gbrain_accuracy * 100).toFixed(1) + '%',
        '  reward.json: ' + res.paths.reward,
        '  grading.json: ' + res.paths.grading,
        '  stage0-gate.json: ' + res.paths.gate,
        '  transcript-audit.md: ' + res.paths.auditMarkdown,
        ...(res.gate.reasons.length > 0 ? ['  gate_reasons: ' + res.gate.reasons.join('; ')] : []),
      ];
      return { exitCode: res.gate.pass ? 0 : 1, stdout: lines.join('\n') + '\n', stderr: '' };
    } catch (err) {
      return { exitCode: 1, stdout: '', stderr: (err instanceof Error ? err.message : String(err)) + '\n' };
    }
  }

  if (firstPositional === 'resizing') {
    const rawD = readFlag(argv, '--discordance');
    const d = rawD !== undefined ? Number(rawD) : Number.NaN;
    if (!Number.isFinite(d) || d < 0 || d > 1) {
      return { exitCode: 2, stdout: '', stderr: 'Missing or invalid --discordance <0..1>\n' };
    }
    const plan = computeResizingPlan(d);
    if (jsonOut) {
      return { exitCode: 0, stdout: JSON.stringify(plan, null, 2) + '\n', stderr: '' };
    }
    const lines = [
      'past-chat-actions resizing plan (discordance=' + (plan.discordance * 100).toFixed(1) + '%)',
      '  triggered: ' + plan.triggered,
      '  worlds: ' + plan.worlds + ' (' + plan.tasks + ' tasks; exact required tasks: ' + plan.exactRequiredTasks.toFixed(2) + ')',
      '  per-reader MDD (Connor exact): ' + (plan.finalPerReaderMdd * 100).toFixed(2) + ' pp (base 42w: ' + (plan.basePerReaderMdd * 100).toFixed(2) + ' pp; conservative null-var: ' + (plan.baseConservativeNullMdd * 100).toFixed(2) + ' pp)',
      '  primary MDD (r=0.5): ' + (plan.finalPrimaryMddR05 * 100).toFixed(2) + ' pp',
    ];
    return { exitCode: 0, stdout: lines.join('\n') + '\n', stderr: '' };
  }

  if (firstPositional === 'check-world') {
    const idx = argv.indexOf('check-world');
    const worldPath = argv[idx + 1];
    if (!worldPath || worldPath.startsWith('-')) {
      return { exitCode: 2, stdout: '', stderr: 'Usage: check-world <world.json> [--world-dir <dir>] [--json]\n' };
    }
    try {
      const world = JSON.parse(readFileSync(resolve(worldPath), 'utf8')) as World;
      const check = checkWorld(world);
      const worldDir = readFlag(argv, '--world-dir');
      let confinedCount: number | null = null;
      if (worldDir) {
        confinedCount = verifyConfinedWorldConversations(world, worldDir).length;
      }
      const ok = check.leaks.length === 0 && check.problems.length === 0;
      if (jsonOut) {
        return { exitCode: ok ? 0 : 1, stdout: JSON.stringify({ ok, ...check, confinedImportFiles: confinedCount }, null, 2) + '\n', stderr: '' };
      }
      return {
        exitCode: ok ? 0 : 1,
        stdout: 'check-world ' + world.id + ': ' + (ok ? 'PASS' : 'FAIL') + ' (leaks=' + check.leaks.length + ', problems=' + check.problems.length + (confinedCount !== null ? ', confined_chats=' + confinedCount : '') + ')\n',
        stderr: ok ? '' : [...check.leaks.map(l => 'LEAK ' + l.fact + ' (' + l.form + ') at ' + l.place + ':' + l.at), ...check.problems.map(p => 'PROBLEM ' + p)].join('\n') + '\n',
      };
    } catch (err) {
      return { exitCode: 1, stdout: '', stderr: (err instanceof Error ? err.message : String(err)) + '\n' };
    }
  }

  if (hasFlag(argv, '--stage0') || modeFlag === 'stage0') {
    if (hasFlag(argv, '--dry-run-fixtures')) {
      const outputDir = readFlag(argv, '--output');
      if (!outputDir) {
        return { exitCode: 2, stdout: '', stderr: 'Missing required --output <dir> for --stage0 --dry-run-fixtures\n' };
      }
      const manifest = writeDryRunFixtureRunDir(resolve(outputDir));
      const regrade = await regradeStage0RunDir(resolve(outputDir));
      if (jsonOut) {
        return { exitCode: regrade.gate.pass ? 0 : 1, stdout: JSON.stringify({ manifest, regrade }, null, 2) + '\n', stderr: '' };
      }
      return {
        exitCode: regrade.gate.pass ? 0 : 1,
        stdout: 'past-chat-actions Stage-0 dry-run-fixtures (' + regrade.trials_regraded + ' trials, network_attempts=' + regrade.network_attempts + '): ' + (regrade.gate.pass ? 'PASS' : 'FAIL') + '\n',
        stderr: '',
      };
    }

    try {
      const allowPaid = hasFlag(argv, '--allow-paid');
      const paidWindow = parseStage0PaidWindow(argv);
      const budgetRaw = readFlag(argv, '--budget-usd');
      const budgetUsd = budgetRaw !== undefined ? Number(budgetRaw) : null;
      const budgetRunId = readFlag(argv, '--budget-run-id') ?? null;
      const modelsRaw = readFlag(argv, '--models');
      const requestedModels = modelsRaw ? modelsRaw.split(',').map(s => s.trim()).filter(Boolean) : [...PAST_CHAT_ACTIONS_UNDER_TEST_MODELS];

      const ledgerPath = budgetOptionsFrom(argv).ledgerPath;
      const verified = assertStage0PaidGuard({ allowPaid, paidWindow, budgetUsd, budgetRunId, ledgerPath, models: requestedModels });
      const worldsDir = readFlag(argv, '--worlds-dir');
      if (!worldsDir || !existsSync(resolve(worldsDir))) {
        throw new PastChatStage0Error('WORLDS_REQUIRED', 'Live Stage-0 requires an existing --worlds-dir containing leak-checked worlds and confined chats/');
      }
      const selftest = await runPastChatActionsSelftest();
      if (!selftest.ok) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Pre-flight keyless --selftest failed; refusing paid Stage-0 launch');
      }
      const worldJsonPath = resolve(worldsDir, 'world.json');
      if (!existsSync(worldJsonPath)) {
        throw new PastChatStage0Error('WORLDS_REQUIRED', 'Expected world.json inside ' + worldsDir);
      }
      const world = JSON.parse(readFileSync(worldJsonPath, 'utf8')) as World;
      const leakCheck = checkWorld(world);
      if (leakCheck.leaks.length > 0 || leakCheck.problems.length > 0) {
        throw new PastChatStage0Error('ARTIFACT_INVALID', 'Stage-0 world failed leak check before launch');
      }
      const confinedFiles = verifyConfinedWorldConversations(world, resolve(worldsDir));
      const schedule = buildStage0Schedule([world], verified.models);
      return {
        exitCode: 2,
        stdout: '',
        stderr: 'Stage-0 preflight passed (' + verified.models.length + ' models, ' + confinedFiles.length + ' confined chats, ' + schedule.length + ' interleaved slots); live container/MCP execution is invoked by the dedicated Stage-0 pilot runner after worlds are generated.\n',
      };
    } catch (err) {
      const msg = err instanceof PastChatStage0Error ? err.code + ': ' + err.message : (err instanceof Error ? err.message : String(err));
      return { exitCode: 2, stdout: '', stderr: msg + '\n' };
    }
  }

  return { exitCode: 2, stdout: '', stderr: USAGE + '\n' };
}

if (import.meta.main) {
  const res = await runCli();
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

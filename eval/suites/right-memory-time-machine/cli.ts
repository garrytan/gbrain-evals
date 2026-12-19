#!/usr/bin/env bun
/**
 * CLI for RIGHT-MEMORY-285825 PR #14 Time Machine Fixtures & 4-Arm Harness.
 *
 * Usage:
 *   bun eval/suites/right-memory-time-machine/cli.ts --selftest
 *   bun eval/suites/right-memory-time-machine/cli.ts verify-fixtures
 *   bun eval/suites/right-memory-time-machine/cli.ts prereg --split holdout_synthetic --out-dir /tmp/tm-prereg
 *   bun eval/suites/right-memory-time-machine/cli.ts run [--splits dev,validation] [--prereg /tmp/tm-prereg/preregistration-manifest.json] [--out-dir /tmp/tm-out]
 *
 * Strictly keyless zero-spend synthetic mechanics verification. Out-of-repo write
 * guard reused read-only from eval/suites/warp-context-memory/mine-candidates.ts.
 */
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertOutDirOutsideRepo } from '../warp-context-memory/mine-candidates.ts';
import {
  computeFixtureBundleSha256,
  generateTimeMachineFixtures,
  verifyNestedHorizons,
  verifySplitHygiene,
} from './fixtures.ts';
import { renderTimeMachineMarkdown, runTimeMachineSuite } from './harness.ts';
import { runTimeMachineSelftest } from './selftest.ts';
import { createPreRegistrationManifest } from './stats.ts';
import {
  FOUR_ARMS,
  NESTED_HORIZONS_DAYS,
  TIME_MACHINE_SPLITS,
  type TimeMachinePreRegistrationManifest,
  type TimeMachineSplitId,
} from './types.ts';

function parseCliFlags(
  args: readonly string[],
  allowedFlags: readonly string[],
): Record<string, string> {
  const allowed = new Set(allowedFlags);
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument '${token}'`);
    }
    let flag: string;
    let value: string | undefined;
    const eqIdx = token.indexOf('=');
    if (eqIdx >= 0) {
      flag = token.slice(0, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      flag = token;
      value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Flag ${flag} requires a value`);
      }
      i += 1;
    }
    if (!allowed.has(flag)) {
      throw new Error(
        `Unknown flag '${flag}' (allowed: ${allowedFlags.length > 0 ? allowedFlags.join(', ') : 'none'})`,
      );
    }
    if (flag in out) {
      throw new Error(`Duplicate flag '${flag}'`);
    }
    if (!value) {
      throw new Error(`Flag ${flag} requires a non-empty value`);
    }
    out[flag] = value;
  }
  return out;
}

interface AtomicReceiptFile {
  name: string;
  content: string;
  mode: number;
}

function assertNoSymlinkOutDirComponent(rawOutDir: string): void {
  const tmpRaw = resolve(tmpdir());
  const allowedOsAliases = new Set<string>(['/tmp', '/var', '/private', '/private/tmp', '/private/var', tmpRaw]);
  const checkPrefix = (prefix: string): void => {
    if (allowedOsAliases.has(prefix)) return;
    try {
      const st = lstatSync(prefix);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlinked --out-dir path: ${prefix}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  };

  // Walk raw path segments left-to-right BEFORE collapsing '..' so both
  // '<symlink>/existing/fresh' and '<symlink>/../fresh' fail closed.
  const isAbs = rawOutDir.startsWith('/');
  const baseSegments = isAbs ? [] : process.cwd().split('/').filter(Boolean);
  const rawSegments = rawOutDir.split('/').filter(s => s.length > 0 && s !== '.');
  const stack: string[] = [];

  for (const seg of baseSegments) {
    stack.push(seg);
    checkPrefix('/' + stack.join('/'));
  }

  for (const seg of rawSegments) {
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      if (stack.length > 0) checkPrefix('/' + stack.join('/'));
      continue;
    }
    stack.push(seg);
    checkPrefix('/' + stack.join('/'));
  }
}

function precheckExclusiveReceiptDir(
  outDir: string,
  repoRoot: string,
  filenames: readonly string[],
): string {
  // Check raw --out-dir symlink components BEFORE canonicalization in assertOutDirOutsideRepo.
  assertNoSymlinkOutDirComponent(outDir);
  const safeOut = assertOutDirOutsideRepo(outDir, repoRoot);
  let existsAsDir = false;
  try {
    const dirStat = lstatSync(safeOut);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked --out-dir: ${safeOut}`);
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`--out-dir path exists and is not a directory: ${safeOut}`);
    }
    existsAsDir = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  if (existsAsDir) {
    for (const filename of filenames) {
      const targetPath = join(safeOut, filename);
      assertOutDirOutsideRepo(targetPath, repoRoot);
      try {
        const stat = lstatSync(targetPath);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to write through symlinked receipt path: ${targetPath}`);
        }
        throw new Error(
          `Refusing to overwrite existing receipt file ${targetPath}; supply a fresh or empty --out-dir to preserve prior evidence`,
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
    }
    if (readdirSync(safeOut).length > 0) {
      throw new Error(
        `Refusing to write receipts into non-empty --out-dir ${safeOut}; supply a fresh or empty --out-dir for atomic multi-file publishing`,
      );
    }
  }
  return safeOut;
}

function writeFsyncedFile(filePath: string, content: string, mode: number): void {
  const fd = openSync(filePath, 'wx', mode);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publishReceiptsAtomically(
  outDir: string,
  repoRoot: string,
  files: readonly AtomicReceiptFile[],
): string {
  const safeOut = precheckExclusiveReceiptDir(
    outDir,
    repoRoot,
    files.map(f => f.name),
  );
  const parentDir = dirname(safeOut);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const stageDir = mkdtempSync(join(parentDir, '.tm-stage-'));
  chmodSync(stageDir, 0o700);
  let published = false;
  try {
    for (const f of files) {
      writeFsyncedFile(join(stageDir, f.name), f.content, f.mode);
    }
    // Single POSIX atomic directory rename: publishes all fsynced receipts together onto either
    // a non-existent path or an empty existing directory (atomically fails ENOTEMPTY if raced).
    renameSync(stageDir, safeOut);
    published = true;
  } finally {
    if (!published) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
  return safeOut;
}

function parseSplits(raw?: string): TimeMachineSplitId[] {
  if (raw === undefined) return ['dev', 'validation'];
  const allowed = new Set<string>(TIME_MACHINE_SPLITS);
  const parts = raw.split(',').map(s => s.trim());
  if (parts.length === 0 || parts.some(p => p.length === 0)) {
    throw new Error(`Invalid --splits value '${raw}'; expected non-empty comma-separated splits`);
  }
  const seen = new Set<string>();
  for (const s of parts) {
    if (!allowed.has(s)) {
      throw new Error(`Unknown split '${s}'; expected one of ${TIME_MACHINE_SPLITS.join(', ')}`);
    }
    if (seen.has(s)) {
      throw new Error(`Duplicate split '${s}' in --splits`);
    }
    seen.add(s);
  }
  return parts as TimeMachineSplitId[];
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? '--help';
  const restArgs = process.argv.slice(3);
  const repoRoot = resolve(import.meta.dir, '../../..');

  if (cmd === '--selftest' || cmd === 'selftest') {
    parseCliFlags(restArgs, []);
    const report = await runTimeMachineSelftest();
    console.log(JSON.stringify(report, null, 2));
    if (!report.all_passed) process.exit(1);
    return;
  }

  if (cmd === 'verify-fixtures') {
    parseCliFlags(restArgs, []);
    const tasks = generateTimeMachineFixtures();
    for (const t of tasks) verifyNestedHorizons(t);
    verifySplitHygiene(tasks);
    const bundleSha = computeFixtureBundleSha256(tasks);
    console.log(
      JSON.stringify(
        {
          verified: true,
          task_count: tasks.length,
          splits: TIME_MACHINE_SPLITS,
          horizons_days: NESTED_HORIZONS_DAYS,
          fixture_bundle_sha256: bundleSha,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === 'prereg') {
    const flags = parseCliFlags(restArgs, ['--split', '--discordance', '--mde', '--deff', '--out-dir']);
    const splits = parseSplits(flags['--split'] ?? 'holdout_synthetic');
    if (splits.length !== 1) {
      throw new Error(`prereg --split expects a single target split, got ${splits.join(', ')}`);
    }
    const targetSplit = splits[0]!;
    const tasks = generateTimeMachineFixtures({ splits: [targetSplit] });
    for (const t of tasks) verifyNestedHorizons(t);
    verifySplitHygiene(tasks);
    const manifest = createPreRegistrationManifest({
      target_split: targetSplit,
      arms: FOUR_ARMS,
      horizons_days: NESTED_HORIZONS_DAYS,
      cohorts: [...new Set(tasks.map(t => t.task_class))],
      baseline_arm: 'incumbent_production_retrieval',
      treatment_arm: 'proposed_selection',
      baseline_discordance: Number(flags['--discordance'] ?? '0.35'),
      minimum_useful_effect: Number(flags['--mde'] ?? '0.2'),
      design_effect: Number(flags['--deff'] ?? '1'),
      fixture_bundle_sha256: computeFixtureBundleSha256(tasks),
    });
    const outDir = flags['--out-dir'];
    if (outDir) {
      publishReceiptsAtomically(outDir, repoRoot, [
        {
          name: 'preregistration-manifest.json',
          content: JSON.stringify(manifest, null, 2) + '\n',
          mode: 0o644,
        },
      ]);
    }
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (cmd === 'run') {
    const flags = parseCliFlags(restArgs, [
      '--splits',
      '--prereg',
      '--expected-manifest-sha256',
      '--blind-salt',
      '--out-dir',
    ]);
    const splits = parseSplits(flags['--splits']);
    const tasks = generateTimeMachineFixtures({ splits });
    const preregPath = flags['--prereg'];
    let manifest: TimeMachinePreRegistrationManifest | undefined;
    if (preregPath !== undefined) {
      const parsed: unknown = JSON.parse(readFileSync(preregPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid --prereg manifest at ${preregPath}: expected a non-null JSON object`);
      }
      manifest = parsed as TimeMachinePreRegistrationManifest;
    } else if (splits.includes('holdout_synthetic')) {
      throw new Error(
        'Cannot run holdout_synthetic without an externally sealed --prereg <manifest.json> file',
      );
    }
    if (splits.includes('holdout_synthetic') && !flags['--expected-manifest-sha256']) {
      throw new Error(
        'Cannot run holdout_synthetic without an externally anchored --expected-manifest-sha256 <64-hex> digest',
      );
    }

    // Pre-validate --out-dir and target receipt collisions BEFORE running the suite to prevent torn partial evidence
    const outDir = flags['--out-dir'];
    const plannedReceipts = [
      'time-machine-report.json',
      'time-machine-report.md',
      'blind-mapping.sealed.json',
    ] as const;
    if (outDir) {
      precheckExclusiveReceiptDir(outDir, repoRoot, plannedReceipts);
    }

    const blindSalt = flags['--blind-salt'] ?? process.env.TIME_MACHINE_BLIND_SALT;

    const report = await runTimeMachineSuite({
      splits,
      tasks,
      preregistrationManifest: manifest,
      expectedManifestSha256: flags['--expected-manifest-sha256'],
      blindSalt,
    });

    if (outDir) {
      const { sealed_blind_mapping, ...publicReport } = report;
      const receiptFiles: AtomicReceiptFile[] = [
        {
          name: 'time-machine-report.json',
          content: JSON.stringify(publicReport, null, 2) + '\n',
          mode: 0o644,
        },
        {
          name: 'time-machine-report.md',
          content: renderTimeMachineMarkdown(report),
          mode: 0o644,
        },
      ];
      if (sealed_blind_mapping) {
        receiptFiles.push({
          name: 'blind-mapping.sealed.json',
          content: JSON.stringify(sealed_blind_mapping, null, 2) + '\n',
          mode: 0o600,
        });
      }
      publishReceiptsAtomically(outDir, repoRoot, receiptFiles);
    }

    console.log(
      JSON.stringify(
        {
          schema: report.schema,
          evidence_scope: report.evidence_scope.mode,
          task_count: report.task_count,
          trials: report.trials.length,
          preregistration_manifest_sha256: report.preregistration_manifest_sha256,
          blind_mapping_sha256: report.blind_mapping_sha256,
          pilot_decision_verdict: report.pilot_decision_verdict,
          scoreboards_primary: Object.fromEntries(
            report.arms_evaluated.map(a => [a, report.scoreboards_by_arm[a].primary.first_attempt_completion_rate]),
          ),
          four_way_stage_summary_by_arm: report.four_way_stage_summary_by_arm,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(
    'Usage: bun eval/suites/right-memory-time-machine/cli.ts [--selftest | verify-fixtures | prereg | run]',
  );
  process.exit(2);
}

if (import.meta.main) {
  await main();
}

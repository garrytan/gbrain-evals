#!/usr/bin/env bun
/**
 * CLI for garrytan/gbrain-evals eval-feature-finding workflow:
 *   bun eval/runner/feature-finding/cli.ts inventory
 *   bun eval/runner/feature-finding/cli.ts analyze --study <path> [--state-file <path>]
 *   bun eval/runner/feature-finding/cli.ts nightly-reconcile [--reports-dir <dir>] [--state-file <path>]
 *   bun eval/runner/feature-finding/cli.ts weekly-synthesis [--state-file <path>] [--audience <aud>]
 */

import { relative, resolve } from 'node:path';
import {
  DEFAULT_AUDIENCES,
  DEFAULT_SCOPE,
  DEFAULT_STATE_FILE,
  HELD_BY_OTHERS,
  defaultAuthPolicy,
  isFeatureFindingDisabled,
  reconcileNightlyMissingResults,
  runAdapterOnStudy,
  runWeeklyCrossSuiteSynthesis,
} from './adapter.ts';
import { GBrainFeatureFindingCoordinator } from './coordinator.ts';
import { buildRepoBackfillInventory } from './inventory.ts';

const OPTIONS: Readonly<Record<string, readonly string[]>> = {
  inventory: ['--repo-root'],
  analyze: ['--study', '--state-file', '--repo-root'],
  'nightly-reconcile': ['--reports-dir', '--state-file', '--repo-root'],
  'weekly-synthesis': ['--state-file', '--audience', '--repo-root'],
};

/** The command's options, as --name value or --name=value. One it doesn't know, or can't read, stops it before it does anything. */
function readOptions(cmd: string, argv: readonly string[]): ReadonlyMap<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const [name] = argv[i]!.split('=', 1) as [string];
    if (!OPTIONS[cmd]!.includes(name)) throw new Error(`unknown_option:${name}`);
    if (options.has(name)) throw new Error(`repeated_option:${name}`);
    const inline = argv[i] === name ? undefined : argv[i]!.slice(name.length + 1);
    const value = inline ?? argv[(i += 1)];
    if (!value || (inline === undefined && value.startsWith('--'))) throw new Error(`option_needs_a_value:${name}`);
    options.set(name, value);
  }
  return options;
}

const REFUSALS = [
  ['invalid_state_file:', 'not a feature-finding state file, which is always a .json file'],
  [`${HELD_BY_OTHERS}:`, 'the saved state holds something of another scope or suite; nightly-reconcile says which file to look at'],
  ['state_path_not_a_regular_file:', 'a link, pipe or directory'],
  ['link_not_followed:', 'name the result file itself'],
  ['not_a_regular_file:', 'a pipe or directory'],
  ['unknown_option:', 'this command has no such option'],
  ['repeated_option:', 'give each option once'],
  ['option_needs_a_value:', 'as --name value or --name=value'],
  ['not_valid_json:', 'the result cannot be read'],
  ['state_lock_timeout:', 'another process holds it; run again when that finishes'],
] as const;

/** The state file to use: a .json file, so it can never be a lock or an old queue beside it. */
function stateFileFor(options: ReadonlyMap<string, string>, repoRoot: string): string {
  const stateFile = options.get('--state-file') ?? resolve(repoRoot, DEFAULT_STATE_FILE);
  if (!stateFile.endsWith('.json')) throw new Error(`invalid_state_file:${stateFile}`);
  return stateFile;
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  try {
    return run(argv);
  } catch (err) {
    // A parser's own message can quote the result, whoever may read it.
    const message = err instanceof SyntaxError ? 'not_valid_json:' : err instanceof Error ? err.message : '';
    const known = REFUSALS.find(([code]) => message.startsWith(code));
    if (!known) throw err;
    console.error(`${message} (${known[1]}; left unchanged)`);
    return 1;
  }
}

function run(argv: readonly string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || !Object.hasOwn(OPTIONS, cmd)) {
    console.error('usage: bun eval/runner/feature-finding/cli.ts <inventory|analyze|nightly-reconcile|weekly-synthesis>');
    return 2;
  }
  if (cmd === 'inventory' && rest.includes('--out')) {
    console.error('inventory has no --out: it prints to stdout');
    return 2;
  }
  const options = readOptions(cmd, rest);
  const repoRoot = resolve(options.get('--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
  if (cmd === 'inventory') {
    console.log(JSON.stringify(buildRepoBackfillInventory(repoRoot), null, 2));
    return 0;
  }

  if (isFeatureFindingDisabled()) {
    const reason = 'EVAL_FEATURE_FINDING_DISABLED=1: read no results and wrote nothing';
    console.log(JSON.stringify({ switched_off: true, command: cmd, reason }, null, 2));
    return 0;
  }

  if (cmd === 'analyze') {
    const study = options.get('--study');
    if (!study) {
      console.error('usage: analyze --study <path> [--state-file <path>] [--repo-root <dir>]');
      return 2;
    }
    const stateFile = stateFileFor(options, repoRoot);
    const res = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const quarantineBefore = coord.quarantine.length;
      const r = runAdapterOnStudy({ studyPath: study, coordinator: coord, repoRoot });
      if (r.status === HELD_BY_OTHERS) throw new Error(`${HELD_BY_OTHERS}:${study}`);
      return { result: r, persist: r.ok || coord.quarantine.length > quarantineBefore };
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'nightly-reconcile') {
    const reportsDir = resolve(repoRoot, options.get('--reports-dir') ?? 'eval/reports');
    // A folder outside the repository, such as one a nightly was copied to, is its own root.
    const scanRoot = relative(repoRoot, reportsDir).startsWith('..') ? reportsDir : repoRoot;
    const stateFile = stateFileFor(options, repoRoot);
    const out = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const before = JSON.stringify(coord.toSnapshot());
      const result = reconcileNightlyMissingResults({ reportsDir, scanRoot, coordinator: coord, repoRoot });
      return { result, persist: JSON.stringify(coord.toSnapshot()) !== before };
    });
    console.log(JSON.stringify(out, null, 2));
    return out.failed === 0 && out.not_shown === 0 ? 0 : 1;
  }

  const stateFile = stateFileFor(options, repoRoot);
  const audience = options.get('--audience') ?? DEFAULT_AUDIENCES[0];
  const auth = defaultAuthPolicy(DEFAULT_SCOPE, DEFAULT_AUDIENCES);
  if (!auth.allowedAudiencesByScope[DEFAULT_SCOPE]!.has(audience)) {
    console.error(`unauthorized_audience:${audience}`);
    return 1;
  }
  const out = runWeeklyCrossSuiteSynthesis({
    coordinator: GBrainFeatureFindingCoordinator.loadFromFile(stateFile),
    repoRoot,
    scope: DEFAULT_SCOPE,
    requiredCommonAudience: audience,
    auth,
  });
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}

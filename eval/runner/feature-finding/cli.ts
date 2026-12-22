#!/usr/bin/env bun
/**
 * CLI for garrytan/gbrain-evals eval-feature-finding workflow:
 *   bun eval/runner/feature-finding/cli.ts inventory
 *   bun eval/runner/feature-finding/cli.ts analyze --study <path> [--state-file <path>] [--scope <scope>]
 *   bun eval/runner/feature-finding/cli.ts nightly-reconcile [--reports-dir <dir>] [--state-file <path>] [--queue-file <path>] [--take-over-queue]
 *   bun eval/runner/feature-finding/cli.ts weekly-synthesis [--state-file <path>] [--scope <scope>] [--audience <aud>]
 */

import { dirname, relative, resolve } from 'node:path';
import { pendingQueueFile } from '../receipt.ts';
import {
  DEFAULT_AUDIENCES,
  DEFAULT_SCOPE,
  DEFAULT_STATE_FILE,
  HELD_BY_OTHERS,
  commitQueueDrain,
  defaultAuthPolicy,
  isFeatureFindingDisabled,
  reconcileNightlyMissingResults,
  runAdapterOnStudy,
  runWeeklyCrossSuiteSynthesis,
  scanForResults,
  setAsideDamagedQueueLines,
} from './adapter.ts';
import { isValidScope } from './contract.ts';
import { GBrainFeatureFindingCoordinator } from './coordinator.ts';
import { buildRepoBackfillInventory } from './inventory.ts';

function flag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.lastIndexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

const REFUSALS = [
  ['invalid_state_file:', 'not a feature-finding state file, which is always a .json file'],
  ['queue_path_not_a_regular_file:', 'a link, pipe or directory'],
  ['not_a_pending_queue:', 'the queue file is always named pending-queue.jsonl'],
  [`${HELD_BY_OTHERS}:`, 'another scope or suite queued or handled it, or may have; nothing from it is shown'],
  ['scope_not_supported:', 'another scope is only for nightly-reconcile with the default state and queue files'],
  ['not_valid_json:', 'the result cannot be read'],
  ['state_lock_timeout:', 'another process holds it; run again when that finishes'],
] as const;

/** The state file to use: a .json file, so it can never be the queue, a lock or another file beside them. */
function stateFileFor(argv: readonly string[], repoRoot: string): string {
  const stateFile = flag(argv, '--state-file') ?? resolve(repoRoot, DEFAULT_STATE_FILE);
  if (!stateFile.endsWith('.json')) throw new Error(`invalid_state_file:${stateFile}`);
  return stateFile;
}

/**
 * Only results queued for another scope belong to it, and only the checkout's own state may record that. Otherwise the
 * default scope could not know later whose they are.
 */
function requireSupportedScope(cmd: string, scope: string, repoRoot: string, stateFile: string): void {
  if (scope === DEFAULT_SCOPE || (cmd === 'nightly-reconcile' && resolve(stateFile) === resolve(repoRoot, DEFAULT_STATE_FILE))) return;
  throw new Error(`scope_not_supported:${scope}`);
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
  if (cmd === 'inventory') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    if (rest.includes('--out')) {
      console.error('inventory has no --out: it prints to stdout');
      return 2;
    }
    console.log(JSON.stringify(buildRepoBackfillInventory(repoRoot), null, 2));
    return 0;
  }

  if (isFeatureFindingDisabled() && ['analyze', 'nightly-reconcile', 'weekly-synthesis'].includes(cmd ?? '')) {
    const reason = 'EVAL_FEATURE_FINDING_DISABLED=1: read no results, wrote nothing and left the queue as it is';
    console.log(JSON.stringify({ switched_off: true, command: cmd, reason }, null, 2));
    return 0;
  }

  if (cmd === 'analyze') {
    const study = flag(rest, '--study');
    if (!study) {
      console.error('usage: analyze --study <path> [--state-file <path>] [--scope <scope>] [--repo-root <dir>]');
      return 2;
    }
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const stateFile = stateFileFor(rest, repoRoot);
    const scope = flag(rest, '--scope') ?? DEFAULT_SCOPE;
    requireSupportedScope(cmd, scope, repoRoot, stateFile);
    const res = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const quarantineBefore = coord.quarantine.length;
      const queueFiles = [pendingQueueFile(repoRoot, dirname(resolve(stateFile)))];
      const r = runAdapterOnStudy({ studyPath: study, coordinator: coord, repoRoot, scope, queueFiles });
      if (r.status === HELD_BY_OTHERS) throw new Error(`${HELD_BY_OTHERS}:${study}`);
      return { result: r, persist: r.ok || coord.quarantine.length > quarantineBefore };
    });
    // Whoever runs this reads as a maintainer.
    const hidden = res.record !== undefined && !res.audiences?.includes(DEFAULT_AUDIENCES[0]);
    console.log(JSON.stringify(!hidden ? res : { ...res, record: undefined, metrics: undefined, not_shown: 'maintainers may not read this result' }, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'nightly-reconcile') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const reportsDir = resolve(repoRoot, flag(rest, '--reports-dir') ?? 'eval/reports');
    // A folder outside the repository, such as one a nightly was copied to, is its own root.
    const scanRoot = relative(repoRoot, reportsDir).startsWith('..') ? reportsDir : repoRoot;
    const trialState = flag(rest, '--state-file');
    const stateFile = stateFileFor(rest, repoRoot);
    // A trial state file in its own folder reads the queue there, so it never drains the hook's queue into a state nobody else reads.
    const queueFile = flag(rest, '--queue-file') ?? (trialState ? pendingQueueFile(repoRoot, dirname(resolve(trialState))) : pendingQueueFile(repoRoot));
    const scope = flag(rest, '--scope') ?? DEFAULT_SCOPE;
    requireSupportedScope(cmd, scope, repoRoot, stateFile);
    const scan = scanForResults(reportsDir, scanRoot);
    const out = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const before = JSON.stringify(coord.toSnapshot());
      const r = reconcileNightlyMissingResults({
        manifestPaths: scan.found,
        coordinator: coord,
        repoRoot,
        scanRoot,
        takeOverQueue: rest.includes('--take-over-queue'),
        scope,
        queueFile,
        queueFiles: [pendingQueueFile(repoRoot, dirname(resolve(stateFile)))],
        deferQueueCommit: true,
      });
      return { result: r, persist: JSON.stringify(coord.toSnapshot()) !== before };
    });
    // Drain pending-queue.jsonl ONLY after state.json has been atomically persisted and when entries succeeded.
    let damaged_queue_entries: ReturnType<typeof setAsideDamagedQueueLines> | null = null;
    try {
      out.queue_drained = out.drained_entries.length > 0 ? commitQueueDrain(queueFile, out.drained_entries, repoRoot) : 0;
      damaged_queue_entries = setAsideDamagedQueueLines(queueFile);
      // A write cut off after reconcile read the queue is set aside too, so it has to be reported now: no later run will see it.
      for (let seen = out.results.filter((r) => r.status === 'error:corrupt_queue_entry').length; seen < damaged_queue_entries.set_aside; seen += 1) {
        out.failed += 1;
        out.results.push({ path: queueFile, status: 'error:corrupt_queue_entry' });
      }
    } catch (err) {
      // The state is already saved, so the results are still printed. The next run drains what is left.
      out.failed += 1;
      out.results.push({ path: queueFile, status: `error:queue_not_updated:${err instanceof Error ? err.message : String(err)}` });
    }
    console.log(JSON.stringify({ ...out, not_scanned: scan.not_scanned, damaged_queue_entries }, null, 2));
    return out.failed === 0 ? 0 : 1;
  }

  if (cmd === 'weekly-synthesis') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const stateFile = stateFileFor(rest, repoRoot);
    const scope = flag(rest, '--scope') ?? DEFAULT_SCOPE;
    const audience = flag(rest, '--audience') ?? DEFAULT_AUDIENCES[0];
    if (!isValidScope(scope)) {
      console.error(`invalid_scope:${scope}`);
      return 1;
    }
    const auth = defaultAuthPolicy(scope, DEFAULT_AUDIENCES);
    const allowed = Object.prototype.hasOwnProperty.call(auth.allowedAudiencesByScope, scope)
      ? auth.allowedAudiencesByScope[scope]
      : undefined;
    if (!allowed || !allowed.has(audience)) {
      console.error(`unauthorized_audience:${audience}`);
      return 1;
    }
    const out = runWeeklyCrossSuiteSynthesis({
      coordinator: GBrainFeatureFindingCoordinator.loadFromFile(stateFile),
      repoRoot,
      scope,
      requiredCommonAudience: audience,
      auth,
    });
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  console.error('usage: bun eval/runner/feature-finding/cli.ts <inventory|analyze|nightly-reconcile|weekly-synthesis>');
  return 2;
}

if (import.meta.main) {
  process.exit(main());
}

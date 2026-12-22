#!/usr/bin/env bun
/**
 * CLI for garrytan/gbrain-evals eval-feature-finding workflow:
 *   bun eval/runner/feature-finding/cli.ts inventory [--out <path>]
 *   bun eval/runner/feature-finding/cli.ts analyze --study <path> [--state-file <path>] [--scope <scope>]
 *   bun eval/runner/feature-finding/cli.ts nightly-reconcile [--reports-dir <dir>] [--state-file <path>] [--queue-file <path>]
 *   bun eval/runner/feature-finding/cli.ts weekly-synthesis [--state-file <path>] [--scope <scope>] [--audience <aud>]
 */

import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isPlainFileOrMissing, pendingQueueFile } from '../receipt.ts';
import {
  DEFAULT_AUDIENCES,
  DEFAULT_SCOPE,
  commitQueueDrain,
  defaultAuthPolicy,
  discoverTerminalReceiptPaths,
  reconcileNightlyMissingResults,
  runAdapterOnStudy,
  runWeeklyCrossSuiteSynthesis,
  setAsideDamagedQueueLines,
} from './adapter.ts';
import { isValidScope } from './contract.ts';
import { GBrainFeatureFindingCoordinator } from './coordinator.ts';
import { buildRepoBackfillInventory, type RepoBackfillInventory } from './inventory.ts';

function flag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.lastIndexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

const REFUSALS = [
  ['invalid_state_file:', 'not a feature-finding state file'],
  ['invalid_inventory_file:', 'not an inventory this command wrote'],
  ['queue_path_not_a_regular_file:', 'a link, pipe or directory'],
  ['not_a_pending_queue:', 'the queue file is always named pending-queue.jsonl'],
] as const;

/** True only for a plain file holding an inventory from this command, so --out never replaces anything else. */
function isOwnInventory(path: string): boolean {
  if (!isPlainFileOrMissing(path)) return false;
  try {
    const prev = JSON.parse(readFileSync(path, 'utf8')) as Partial<RepoBackfillInventory> | null;
    return prev?.schema_version === '1.0.0' && prev.suite === 'gbrain-evals' && Boolean(prev.backfill_summary) && Array.isArray(prev.studies);
  } catch {
    return false;
  }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  try {
    return run(argv);
  } catch (err) {
    const known = err instanceof Error && REFUSALS.find(([code]) => err.message.startsWith(code));
    if (!known) throw err;
    console.error(`${err.message} (${known[1]}; left unchanged)`);
    return 1;
  }
}

function run(argv: readonly string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === 'inventory') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const out = flag(rest, '--out');
    const abs = out && resolve(out);
    const replacing = () => {
      if (!abs || !lstatSync(abs, { throwIfNoEntry: false })) return false;
      if (!isOwnInventory(abs)) throw new Error(`invalid_inventory_file:${out}`);
      return true;
    };
    replacing();
    const inv = buildRepoBackfillInventory(repoRoot);
    const json = JSON.stringify(inv, null, 2) + '\n';
    if (abs) {
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.tmp-${process.pid}`;
      writeFileSync(tmp, json);
      try {
        // The scan takes a while, so the destination is checked again. A link, unlike a rename, never replaces a file.
        if (replacing()) renameSync(tmp, abs);
        else linkSync(tmp, abs);
      } catch (err) {
        throw (err as NodeJS.ErrnoException).code === 'EEXIST' ? new Error(`invalid_inventory_file:${out}`) : err;
      } finally {
        rmSync(tmp, { force: true });
      }
      console.log(`wrote inventory (${inv.backfill_summary.total_benchmark_dirs} dirs) to ${out}`);
    } else {
      console.log(json);
    }
    return 0;
  }

  if (cmd === 'analyze') {
    const study = flag(rest, '--study');
    if (!study) {
      console.error('usage: analyze --study <path> [--state-file <path>] [--scope <scope>] [--repo-root <dir>]');
      return 2;
    }
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const stateFile = flag(rest, '--state-file') ?? resolve(repoRoot, 'eval/reports/.feature-finding/state.json');
    const scope = flag(rest, '--scope') ?? DEFAULT_SCOPE;
    const res = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const quarantineBefore = coord.quarantine.length;
      const r = runAdapterOnStudy({ studyPath: study, coordinator: coord, repoRoot, scope });
      return { result: r, persist: r.ok || coord.quarantine.length > quarantineBefore };
    });
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }

  if (cmd === 'nightly-reconcile') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const reportsDir = flag(rest, '--reports-dir') ?? 'eval/reports';
    const trialState = flag(rest, '--state-file');
    const stateFile = trialState ?? resolve(repoRoot, 'eval/reports/.feature-finding/state.json');
    // A trial state file in its own folder reads the queue there, so it never drains the hook's queue into a state nobody else reads.
    const queueFile = flag(rest, '--queue-file') ?? (trialState ? pendingQueueFile(repoRoot, dirname(resolve(trialState))) : pendingQueueFile(repoRoot));
    const scope = flag(rest, '--scope') ?? DEFAULT_SCOPE;
    const paths = discoverTerminalReceiptPaths(reportsDir, repoRoot);
    const out = GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => {
      const quarantineBefore = coord.quarantine.length;
      const consumerBefore = coord.consumerEnabled;
      const gapsBefore = coord.localGaps.length;
      const r = reconcileNightlyMissingResults({
        manifestPaths: paths,
        coordinator: coord,
        repoRoot,
        scope,
        queueFile,
        deferQueueCommit: true,
      });
      return {
        result: r,
        persist:
          r.newly_reconciled > 0 ||
          r.outbox_replayed > 0 ||
          coord.quarantine.length > quarantineBefore ||
          coord.localGaps.length > gapsBefore ||
          coord.consumerEnabled !== consumerBefore,
      };
    });
    // Drain pending-queue.jsonl ONLY after state.json has been atomically persisted and when entries succeeded.
    out.queue_drained = out.drained_entries.length > 0 ? commitQueueDrain(queueFile, out.drained_entries) : 0;
    const damaged_queue_entries = setAsideDamagedQueueLines(queueFile);
    // A write cut off after reconcile read the queue is set aside too, so it has to be reported now: no later run will see it.
    for (let seen = out.results.filter((r) => r.status === 'error:corrupt_queue_entry').length; seen < damaged_queue_entries.set_aside; seen += 1) {
      out.failed += 1;
      out.results.push({ path: queueFile, status: 'error:corrupt_queue_entry' });
    }
    console.log(JSON.stringify({ ...out, damaged_queue_entries }, null, 2));
    return out.failed === 0 ? 0 : 1;
  }

  if (cmd === 'weekly-synthesis') {
    const repoRoot = resolve(flag(rest, '--repo-root') ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
    const stateFile = flag(rest, '--state-file') ?? resolve(repoRoot, 'eval/reports/.feature-finding/state.json');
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
    const coord = GBrainFeatureFindingCoordinator.loadFromFile(stateFile);
    const out = runWeeklyCrossSuiteSynthesis({
      coordinator: coord,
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

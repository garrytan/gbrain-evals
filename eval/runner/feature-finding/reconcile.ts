/**
 * Compares the finished results on disk with the ones earlier runs used, and saves what each new one shows about gbrain.
 *
 * Everything read, saved and printed is for maintainers. A run either uses all it found or, when a file or the saved
 * state is not allowed, nothing: it then saves nothing and says only that.
 */

import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FINDINGS, type Finding, type FindingId } from './findings.ts';
import { readResults, STATE_FOLDER, type FinishedResult } from './results.ts';

/** Raise this when a result would be judged differently, so results used before are judged again. */
const RULES_VERSION = 1;
const NEW_RESULT_DAYS = 7;
const LOCK_WAIT_MS = 5_000;

const STATE_FORMAT = 'feature-finding-reconcile/1';
export const STATE_FILE = `${STATE_FOLDER}/reconcile.json`;
const LOCK_FILE = `${STATE_FOLDER}/reconcile.lock`;
/** What earlier versions saved. It could hold someone else's results, so a run stops until a person removed it. */
const EARLIER_STATE = `${STATE_FOLDER}/state.json`;
/** What earlier versions queued. Never read, changed or deleted. */
const EARLIER_QUEUES = ['pending-queue.jsonl', 'damaged-queue.jsonl'].map((name) => `${STATE_FOLDER}/${name}`);

interface UsedResult {
  run: string;
  revision: string;
  named_by_path: boolean;
  path: string;
  digest: string;
  rules_version: number;
  /** Nothing is missing, so what it does not show again is withdrawn. */
  complete: boolean;
  findings: Finding[];
}

interface Conflict {
  run: string;
  revision: string;
  digest: string;
}

interface State {
  format: typeof STATE_FORMAT;
  earlier_queue_named: boolean;
  used: UsedResult[];
  conflicts: Conflict[];
}

export type Age = 'new' | 'old' | 'age_unknown';

export type Stopped = {
  stopped: true;
  reason: 'files_not_allowed' | 'saved_state_not_usable' | 'saved_state_of_an_earlier_version' | 'another_run_is_going';
  message: string;
  files_not_allowed?: number;
};

export interface Finished {
  stopped: false;
  results_read: number;
  newly_used: number;
  already_used: number;
  public_copies: number;
  conflicts: number;
  notes: string[];
  results: Array<{ path: string; status: string; age?: Age; finished_at?: string; findings?: FindingId[]; why?: string[] }>;
  newly_used_by_age: Record<Age, { count: number; paths: string[] }>;
  findings: Array<{ id: FindingId; kind: string; runs: number; observed: string; expected: string; proposed_change: string; control: string; build: Finding['build']; latest_result: string }>;
  not_read: Array<{ path: string; reason: string }>;
}

/** Recent or not by when the run says it finished. Without a full time in its time zone, or with one still to come, unknown. */
export function resultAge(finishedAt: string | null, now: number): Age {
  if (finishedAt === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(finishedAt)) return 'age_unknown';
  const hours = (now - Date.parse(finishedAt)) / 3_600_000;
  // Two machines' clocks may differ a little.
  if (!Number.isFinite(hours) || hours < -1) return 'age_unknown';
  return hours <= NEW_RESULT_DAYS * 24 ? 'new' : 'old';
}

function numbered(revision: string): { prefix: string; number: number } {
  const m = /^(.*?[a-zA-Z_-])(\d+)$/.exec(revision);
  return m ? { prefix: m[1]!, number: Number(m[2]) } : { prefix: revision, number: 0 };
}

/** True when both count the same thing and `a` has the higher number, as attempt-2 has over attempt-1. */
function isLater(a: string, b: string): boolean {
  const [x, y] = [numbered(a), numbered(b)];
  return x.prefix === y.prefix && x.number > y.number;
}

const keyOf = (r: { run: string; revision: string }) => JSON.stringify([r.run, r.revision]);

type Shape = Readonly<Record<string, (v: unknown) => boolean>>;
const isText = (v: unknown) => typeof v === 'string';
const isFlag = (v: unknown) => typeof v === 'boolean';
const listOf = (shape: Shape) => (v: unknown) => Array.isArray(v) && v.every((x) => hasExactly(x, shape));

/** True only for an object with these fields, each of its kind, and no other field. */
function hasExactly(value: unknown, shape: Shape): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const names = Object.keys(value);
  return names.length === Object.keys(shape).length && names.every((name) => Object.hasOwn(shape, name) && shape[name]!((value as Record<string, unknown>)[name]));
}

const FINDING: Shape = { id: (v) => isText(v) && Object.hasOwn(FINDINGS, v as string), observed: isText, build: (v) => v === 'current' || v === 'other' };
const USED: Shape = {
  run: isText, revision: isText, named_by_path: isFlag, path: isText, digest: isText,
  rules_version: (v) => Number.isInteger(v) && (v as number) <= RULES_VERSION, complete: isFlag, findings: listOf(FINDING),
};
const STATE: Shape = {
  format: (v) => v === STATE_FORMAT, earlier_queue_named: isFlag, used: listOf(USED), conflicts: listOf({ run: isText, revision: isText, digest: isText }),
};

/** The saved state, or null when it is anything but what this command writes. */
function readState(root: string): State | null {
  const at = lstatSync(join(root, STATE_FILE), { throwIfNoEntry: false });
  if (!at) return { format: STATE_FORMAT, earlier_queue_named: false, used: [], conflicts: [] };
  if (!at.isFile()) return null;
  try {
    const state = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8')) as unknown;
    return hasExactly(state, STATE) ? (state as State) : null;
  } catch {
    return null;
  }
}

function saveState(root: string, state: State): void {
  const file = join(root, STATE_FILE);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`, { flag: 'wx' });
  renameSync(tmp, file);
}

/** Makes the state's folder. False when a part of its path, or the lock in it, is a link or no folder. */
function stateFolderIsPlain(root: string): boolean {
  let path = root;
  for (const part of STATE_FOLDER.split('/')) {
    path = join(path, part);
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path);
    if (!lstatSync(path).isDirectory()) return false;
  }
  return [LOCK_FILE, `${LOCK_FILE}-journal`].every((file) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() ?? true);
}

const BUSY = Symbol('busy');
const NOT_A_LOCK = Symbol('not a lock');

/** Runs fn while holding a lock that the kernel frees when its holder ends, however long fn takes. */
function withLock<T>(root: string, fn: () => T): T | typeof BUSY | typeof NOT_A_LOCK {
  const lock = new Database(join(root, LOCK_FILE), { create: true });
  try {
    try {
      lock.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
      lock.exec('BEGIN EXCLUSIVE');
    } catch (err) {
      const { code } = err as { code?: string };
      if (code === 'SQLITE_BUSY') return BUSY;
      if (code === 'SQLITE_NOTADB') return NOT_A_LOCK;
      throw err;
    }
    try {
      return fn();
    } finally {
      lock.exec('ROLLBACK');
    }
  } finally {
    lock.close();
  }
}

/** The gbrain commit package.json pins, or null when it names none. */
function pinnedCommit(root: string): string | null {
  try {
    const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    return /#([a-f0-9]{8,})$/i.exec(dependencies?.gbrain ?? '')?.[1] ?? null;
  } catch {
    return null;
  }
}

const STOPPED: Readonly<Record<Stopped['reason'], string>> = {
  files_not_allowed: 'Nothing was used or saved, because a file was found that is not allowed. Run this in a terminal on this machine to see which.',
  saved_state_not_usable: `Nothing was used or saved, because ${STATE_FILE} or its folder is not as this command leaves it.`,
  saved_state_of_an_earlier_version: `Nothing was used or saved, because ${EARLIER_STATE} is from an earlier version. It was not read. Move or delete it first.`,
  another_run_is_going: 'Nothing was used or saved, because another run is still going. Run again when it has ended.',
};
const stop = (reason: Stopped['reason']): Stopped => ({ stopped: true, reason, message: STOPPED[reason] });

/**
 * Runs once over the checkout at root. showPath gets each file that is not allowed, for a person at the machine: those
 * paths are never part of what is returned.
 */
export function reconcile(root: string, options: { now?: number; showPath?: (path: string) => void } = {}): Finished | Stopped {
  if (!stateFolderIsPlain(root)) return stop('saved_state_not_usable');
  const out = withLock(root, (): Finished | Stopped => {
    if (lstatSync(join(root, EARLIER_STATE), { throwIfNoEntry: false })) return stop('saved_state_of_an_earlier_version');
    const state = readState(root);
    if (!state) return stop('saved_state_not_usable');
    const disk = readResults(root, pinnedCommit(root));
    if (disk.not_allowed.length > 0) {
      for (const path of disk.not_allowed) options.showPath?.(path);
      return { ...stop('files_not_allowed'), files_not_allowed: disk.not_allowed.length };
    }
    const before = JSON.stringify(state);
    const finished = use(state, disk.results, options.now ?? Date.now());
    const queues = EARLIER_QUEUES.filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false }));
    if (queues.length > 0 && !state.earlier_queue_named) {
      finished.notes.push(`${queues.join(' and ')}: from an earlier version and not used any more. This was not read, changed or deleted, and is said only once.`);
      state.earlier_queue_named = true;
    }
    if (JSON.stringify(state) !== before) saveState(root, state);
    return { ...finished, not_read: disk.not_read };
  });
  if (out === NOT_A_LOCK) return stop('saved_state_not_usable');
  return out === BUSY ? stop('another_run_is_going') : out;
}

/** Adds the results to the state and says what changed. */
function use(state: State, results: readonly FinishedResult[], now: number): Finished {
  const out: Finished = {
    stopped: false, results_read: results.length, newly_used: 0, already_used: 0, public_copies: 0, conflicts: 0, notes: [], results: [],
    newly_used_by_age: { new: { count: 0, paths: [] }, old: { count: 0, paths: [] }, age_unknown: { count: 0, paths: [] } },
    findings: [], not_read: [],
  };
  const used = new Map(state.used.map((u) => [keyOf(u), u]));
  const onDisk = new Set(results.map(keyOf));
  const keyAt = new Map(results.map((r) => [r.path, keyOf(r)]));
  // Earlier attempts first, so folder names never decide which attempt counts.
  for (const result of [...results].sort((a, b) => numbered(a.revision).number - numbered(b.revision).number)) {
    const { path, run, revision, digest } = result;
    const key = keyOf(result);
    if (path.endsWith('receipt-public.json') && keyAt.get(path.replace(/receipt-public\.json$/, 'receipt.json')) === key) {
      out.public_copies += 1;
      continue;
    }
    // A result named by its folder has another name after it moved. Its bytes tell, unless the old place still has them.
    const known = used.get(key) ?? (result.named_by_path ? state.used.find((u) => u.named_by_path && u.digest === digest && !onDisk.has(keyOf(u))) : undefined);
    if (known && known.digest !== digest) {
      if (state.conflicts.some((c) => c.digest === digest && keyOf(c) === key)) {
        out.results.push({ path, status: 'conflict_already_reported' });
        continue;
      }
      state.conflicts.push({ run, revision, digest });
      out.conflicts += 1;
      out.results.push({ path, status: 'conflict: this run was used before with other contents, and those still count' });
      continue;
    }
    if (known && known.rules_version >= RULES_VERSION) {
      out.already_used += 1;
      continue;
    }
    if (!known && state.used.some((u) => u.run === run && isLater(u.revision, revision))) {
      out.results.push({ path, status: 'not_used: a later attempt of this run was used before' });
      continue;
    }
    const entry: UsedResult = {
      run: known?.run ?? run, revision: known?.revision ?? revision, named_by_path: result.named_by_path, path, digest,
      rules_version: RULES_VERSION, complete: result.why.length === 0, findings: result.findings,
    };
    if (known) Object.assign(known, entry);
    else {
      state.used.push(entry);
      used.set(key, entry);
    }
    const recent = resultAge(result.finished_at, now);
    const age = known && recent === 'new' ? 'old' : recent;
    out.newly_used += 1;
    out.newly_used_by_age[age].count = out.newly_used_by_age[age].paths.push(path);
    out.results.push({
      path, status: result.status, age,
      ...(age === 'age_unknown' ? {} : { finished_at: result.finished_at! }),
      ...(result.findings.length > 0 ? { findings: result.findings.map((f) => f.id) } : {}),
      ...(result.why.length > 0 ? { why: result.why } : {}),
    });
  }
  out.findings = standing(state.used);
  return out;
}

/** Every finding that still stands. A later complete attempt of the same run that does not show it again withdraws it. */
function standing(used: readonly UsedResult[]): Finished['findings'] {
  const byRun = Map.groupBy(used, (u) => u.run);
  return (Object.keys(FINDINGS) as FindingId[]).flatMap((id) => {
    const shows = (u: UsedResult) => u.findings.some((f) => f.id === id);
    const support = used.filter((u) => shows(u) && !byRun.get(u.run)!.some((later) => later.complete && !shows(later) && isLater(later.revision, u.revision)));
    const latest = support.at(-1);
    if (!latest) return [];
    const { observed, build } = latest.findings.find((f) => f.id === id)!;
    return [{ id, runs: new Set(support.map((u) => u.run)).size, ...FINDINGS[id], observed, build, latest_result: latest.path }];
  });
}

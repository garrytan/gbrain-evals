/**
 * Reads the finished results of this checkout: receipts, nights and weeks under eval/reports/ and docs/benchmarks/.
 *
 * Everything found is for maintainers, so nothing here asks who may read a result. A file that says otherwise with an
 * audience label, a link, or a result that cannot be parsed is not allowed, and one such file stops the whole run.
 */

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { aboutGbrain, analyze, COMPLETED_STOPS, type Analysis, type Trial } from './findings.ts';

export const RESULT_FOLDERS = ['eval/reports', 'docs/benchmarks'] as const;
/** This command's own folder. It holds no results and is never searched. */
export const STATE_FOLDER = 'eval/reports/.feature-finding';

type Json = Record<string, unknown>;
type Row = { row: Json; idx: number };

interface Identity {
  run: string;
  revision: string;
  stopped: boolean;
  kind: 'receipt' | 'night' | 'week';
  /** The result does not name its run, so its name comes from its folder and changes when it moves. */
  named_by_path: boolean;
}

/** A finished result and the row files beside it: a night's outcomes, or a week's answers and judgments. */
interface FinishedFile extends Identity {
  json: Json;
  rows: Array<{ file: string; bytes: Buffer; rows: Row[] }>;
}

export interface FinishedResult extends Identity, Analysis {
  path: string;
  /** SHA-256 of the result and its row files. */
  digest: string;
  finished_at: string | null;
}

export interface ResultsOnDisk {
  results: FinishedResult[];
  /** What is no evidence about gbrain, or is not analyzed. */
  not_read: Array<{ path: string; reason: string }>;
  /** What may not be here. With any of these, nothing else may be used. */
  not_allowed: string[];
}

/** Any audience label, wherever it is in a file. */
const AUDIENCE_LABEL = /audience[_-]?scopes?/i;
const DATA_FILE = /\.(?:json|jsonl|ndjson)(?:\.gz)?$/i;
const RESULT_FILE = /(?:receipt|receipt-public)\.json$|^night\.json$|^settled\.json$/;
const STUDY_FILE = /^(?:report|stage0a-outcomes)\.json$/;
const MOST_BYTES = 1024 ** 3;
const MOST_TRIALS = 1_000_000;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** The only way this command opens a file of a result. Throws for a link, a pipe, an audience label or damaged text. */
function open(path: string): { bytes: Buffer; text: string } {
  if (realpathSync(path) !== path) throw new Error('link');
  // Without O_NONBLOCK, opening a pipe waits for a writer forever.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not_a_file');
    const raw = readFileSync(fd);
    const bytes = /\.gz$/i.test(path) ? gunzipSync(raw, { maxOutputLength: MOST_BYTES }) : raw;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // JSON can also write a letter as \u0061.
    const plain = text.includes('\\u') ? text.replace(/\\u00([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : text;
    if (AUDIENCE_LABEL.test(plain)) throw new Error('audience_label');
    return { bytes, text };
  } finally {
    closeSync(fd);
  }
}

function asObject(text: string): Json {
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not_an_object');
  return value as Json;
}

const rowsOf = (text: string): Row[] => text.split('\n').filter((l) => l.trim().length > 0).map((line, idx) => ({ row: asObject(line), idx }));

const NIGHTLY_INCOMPLETE_STOPS: ReadonlySet<string> = new Set([
  'turn_cap',
  'context_overflow',
  'no_tool_call',
  'error',
  'timeout',
  'smoke_timeout',
  'harness_error',
  'skipped',
  'early_stop',
  'aborted',
  'killed',
]);
const WEEKLY_PRODUCT_FAILURE_OUTCOMES: ReadonlySet<string> = new Set([
  'turn_cap',
  'context_overflow',
  'retrieval_error',
  'unsupported',
]);
const WEEKLY_JUDGED_ANSWER_OUTCOMES: ReadonlySet<string> = new Set(['scored', 'ingest_degraded']);
const TRUNCATED_FINISH_REASONS: ReadonlySet<string> = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
  'MAX_TOKENS',
]);

/** True only when a row says it passed, false when it says it failed, else undefined: an unknown format is never a pass. */
function rowOutcome(row: Json): boolean | undefined {
  const flags = [row.pass, row.passed, row.ok, row.correct, row.success];
  const checks = [row.forward_ok, row.undo_ok, row.candidate_restored];
  const leaked = Array.isArray(row.privacy_leaks) && row.privacy_leaks.length > 0;
  if (flags.includes(false) || checks.includes(false) || leaked || Boolean(row.error) || row.status === 'fail') return false;
  if (flags.includes(true) || row.status === 'pass' || (row.forward_ok === true && row.undo_ok === true)) return true;
  return row.score === 1 ? true : row.score === 0 ? false : undefined;
}

const COVERAGE = ['none', 'partial', 'all'];

/** What a nightly row measured on the way from retrieval to the reader. */
function deliveryOf(row: Json): Pick<Trial, 'retrieved' | 'delivered' | 'tools'> {
  const retrieved = COVERAGE.indexOf(String(row.retrieved));
  const delivered = COVERAGE.indexOf(String(row.delivered));
  const calls = Array.isArray(row.calls) ? (row.calls as Array<Json | null>) : [];
  return {
    ...(retrieved >= 0 ? { retrieved: retrieved > 0 } : {}),
    ...(retrieved >= 0 && delivered >= 0 ? { delivered: delivered >= retrieved } : {}),
    tools: calls.filter((c) => typeof c?.name === 'string').map((c) => String(c!.name)),
  };
}

const unseen = (id: string, stop: string): Trial => ({ id, arm: 'gbrain', stop, seen: false });

const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const safeChars = (raw: string) => raw.replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+/, '');
/** Keeps an ID within its length limit without letting two long IDs that differ only at the end become the same one. */
const fitId = (id: string, max: number) => (id.length <= max ? id : `${id.slice(0, max - 17)}-${shortHash(id)}`);

function safeRunId(raw: string): string {
  return fitId(safeChars(raw).replace(/-+$/, ''), 128) || 'run-unnamed';
}

function safeRevision(raw: string): string {
  const cleaned = safeChars(raw);
  return fitId(cleaned.length >= 7 ? cleaned : `revision-${cleaned}`, 64);
}

/**
 * Returns false for in-progress or mid-run crashed `nightly-night/1` manifests
 * (missing `finished_at`, missing explicit `exit`, or still carrying `pending` suites),
 * so a night that is still running is never taken for the finished one.
 */
function isFinishedNight(json: Json): boolean {
  if (json.schema !== 'nightly-night/1') return true;
  if (typeof json.finished_at !== 'string' || json.finished_at.trim().length === 0) return false;
  if (!Object.prototype.hasOwnProperty.call(json, 'exit') || json.exit === undefined) return false;
  if (
    Array.isArray(json.suites) &&
    json.suites.some((s) => s && typeof s === 'object' && (s as { status?: unknown }).status === 'pending')
  ) {
    return false;
  }
  return true;
}

/** A night run with --fake tests the plumbing and measures no model, so it is never evidence about gbrain. */
const isFakeNight = (json: Json): boolean => json.schema === 'nightly-night/1' && json.fake === true;

/** A nightly that ended with harness errors still ran to the end unless a suite itself failed or stopped partway. */
function nightlyStoppedEarly(json: Json): boolean {
  if (json.exit === null || json.exit === undefined) return false;
  const suites = Array.isArray(json.suites) ? (json.suites as Array<{ status?: unknown } | null>) : [];
  return json.exit !== 'NIGHTLY_HARNESS' || suites.length === 0 || suites.some((s) => s?.status === 'error' || s?.status === 'partial');
}

const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

/** Names the run a result belongs to. relPath separates receipts that record no category or no time of their own. */
function identify(relPath: string, json: Json): Identity {
  const identity = (kind: Identity['kind'], runId: string, revision: string, stopped: boolean): Identity => ({
    run: safeRunId(runId),
    revision: safeRevision(revision),
    stopped,
    kind,
    named_by_path: false,
  });
  if (json.schema === 'nightly-night/1') {
    const sha = String(json.sha ?? '00000000').slice(0, 8);
    const attempts = typeof json.attempts === 'number' && Number.isFinite(json.attempts) ? json.attempts : 1;
    const runId = `nightly-${String(json.night ?? 'unknown-night')}-${String(json.tier ?? 'unknown')}-${String(json.ref ?? 'master')}-${sha}`;
    return identity('night', runId, `attempt-${attempts}`, nightlyStoppedEarly(json));
  }
  if (json.schema === 'gbrain-evals/weekly-line-settled/v1') {
    const week = String(json.week ?? 'unknown');
    const steps = json.steps as { harness_failures?: number } | undefined;
    const stopped = (json.no_point !== null && json.no_point !== undefined) || (steps?.harness_failures ?? 0) > 0;
    return identity('week', String(json.run_id ?? `weekly-${week}`), `week-${week}`, stopped);
  }
  const category = textOf(json.category);
  const times = [textOf(json.started_at), textOf(json.finished_at) ?? textOf(json.timestamp)].filter((t) => t !== null);
  // A redacted receipt-public.json is the same run as the receipt.json beside it.
  const place = relPath.replace(/receipt-public\.json$/, 'receipt.json');
  const named = textOf(json.run_id) ?? (category && times.length > 0 ? `${category}@${times.join('--')}` : null);
  const byPath = `${category ?? basename(dirname(place))}@${shortHash([place, ...times].join('\n'))}`;
  const runStatus = json.run_status ?? 'completed';
  return {
    ...identity('receipt', named ?? byPath, textOf(json.revision) ?? 'rev-0001', runStatus !== 'completed' && runStatus !== 'complete'),
    named_by_path: named === null,
  };
}

function receiptRows(data: unknown): Json[] | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Json;
  for (const key of ['rows', 'probes', 'trials', 'cases', 'results', 'items']) {
    const val = d[key];
    if (Array.isArray(val) && val.length > 0 && val.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      return val as Json[];
    }
  }
  return null;
}

const nightlyRun = (suite: unknown, reader: unknown, trial: unknown) => JSON.stringify([suite, reader ?? '', trial ?? 1].map(String));

function parseNightlyTrials({ json, rows }: FinishedFile): Trial[] {
  const trials: Trial[] = [];
  const suites = Array.isArray(json.suites) ? (json.suites as Json[]) : [];
  const seen = new Map<string, number>();
  // As nightly/outcome.ts readOutcomes() does, the last row for a key wins, so a resumed trial counts once.
  const latest = new Map<string, { row: Json; idx: number }>();
  for (const { row, idx } of rows.flatMap((r) => r.rows)) {
    const item = row.item ?? row.item_id ?? row.id ?? `nightly-row-${idx}`;
    latest.set(`${nightlyRun(row.suite ?? row.task_id ?? `suite-${idx}`, row.reader, row.trial)} ${String(item).trim()}`, { row, idx });
  }
  for (const { row, idx } of latest.values()) {
    const suite = String(row.suite ?? row.task_id ?? `suite-${idx}`);
    for (const key of [suite, nightlyRun(suite, row.reader, row.trial)]) seen.set(key, (seen.get(key) ?? 0) + 1);
    const skipped = Boolean(row.skipped) || row.status === 'skipped' || row.outcome === 'skipped';
    const harness = Boolean(row.harness) || TRUNCATED_FINISH_REASONS.has(String(row.finish_reason));
    const rawStop = typeof row.stop === 'string' && row.stop.trim().length > 0 ? row.stop.trim() : null;
    const stop = skipped
      ? 'skipped'
      : harness
        ? rawStop && !COMPLETED_STOPS.has(rawStop) ? rawStop : 'harness_error'
        : rawStop && NIGHTLY_INCOMPLETE_STOPS.has(rawStop) ? rawStop : 'completed';
    const planned = suites.find((s) => s.id === suite);
    const foreign = [[row.night, json.night], [row.sha, json.sha], [row.suite_digest, planned?.digest]].some(([a, b]) => a !== undefined && b !== undefined && a !== b);
    const outcome = skipped || harness || foreign ? undefined : rowOutcome(row);
    trials.push({
      id: String(row.item ?? row.item_id ?? row.id ?? `nightly-row-${idx}`),
      arm: 'gbrain', // Every nightly row measures gbrain. Its own arm only says which suite and build.
      stop,
      seen: outcome !== undefined,
      passed: outcome,
      ...(outcome !== undefined ? deliveryOf(row) : {}),
    });
  }
  // Every item a suite planned needs a row for each reader and trial. The ones without count as missing evidence.
  for (const s of suites) {
    const suite = String(s.id ?? 'suite');
    const status = String(s.status ?? 'unknown');
    const stop = ['ok', 'ran', 'done', 'completed'].includes(status) ? 'submitted' : status;
    const items = typeof s.items === 'number' && s.items > 0 ? s.items : 1;
    // A night that does not record its readers and trials can only be held to its item count.
    if (items * (Array.isArray(s.readers) ? s.readers.length : 1) * (typeof s.k === 'number' ? s.k : 1) > MOST_TRIALS) throw new Error('too_many_trials');
    const planned = Array.isArray(s.readers) && s.readers.length > 0 && typeof s.k === 'number'
      ? s.readers.flatMap((reader) => Array.from({ length: s.k as number }, (_, t) => nightlyRun(suite, reader, t + 1)))
      : [suite];
    for (const key of planned) {
      for (let i = seen.get(key) ?? 0; i < items; i++) trials.push(unseen(`${key}#${i}`, stop));
    }
  }
  return trials;
}

/** When the night's manifest names the version of a suite, each of its rows must name the same one to count as proof. */
function nightlyRowsNameTheirSuite({ json, rows }: FinishedFile): boolean {
  const suites = Array.isArray(json.suites) ? (json.suites as Json[]) : [];
  const versions = new Map(suites.map((s) => [s.id, s.digest]));
  return rows.flatMap((r) => r.rows).every(({ row }) => (versions.get(row.suite) ?? row.suite_digest) === row.suite_digest);
}

/**
 * Where a night's own item counts disagree with its different rows. A suite may run each item in several variants, named
 * variant:item, but then in each variant the same number of times. Missing rows are counted as missing evidence instead.
 */
function nightlyCountGaps({ json, rows }: FinishedFile): string[] {
  const suites = Array.isArray(json.suites) ? (json.suites as Json[]) : [];
  if (suites.length === 0) return ['nightly_counts: the night lists no suites, so nothing says what should have run'];
  const itemsOf = new Map<string, Set<string>>();
  const suiteOf = new Map<string, string>();
  for (const { row, idx } of rows.flatMap((r) => r.rows)) {
    const suite = String(row.suite ?? row.task_id ?? `suite-${idx}`);
    const run = nightlyRun(suite, row.reader, row.trial);
    suiteOf.set(run, suite);
    itemsOf.set(run, (itemsOf.get(run) ?? new Set()).add(String(row.item ?? row.item_id ?? row.id ?? `nightly-row-${idx}`).trim()));
  }
  const gaps: string[] = [];
  for (const [run, items] of itemsOf) {
    const suite = suites.find((s) => String(s.id) === suiteOf.get(run));
    const variants = new Map<string, number>();
    for (const item of items) variants.set(item.slice(item.indexOf(':') + 1), (variants.get(item.slice(item.indexOf(':') + 1)) ?? 0) + 1);
    const evenly = variants.size === suite?.items && new Set(variants.values()).size === 1;
    if (!suite) gaps.push(`nightly_counts: ${items.size} rows are from a suite the night does not list`);
    else if (typeof suite.items !== 'number') gaps.push(`nightly_counts: the night does not say how many items a suite with ${items.size} different rows has`);
    else if (items.size > suite.items && !evenly) gaps.push(`nightly_counts: a suite has ${suite.items} items and ${items.size} different rows`);
  }
  return [...new Set(gaps)];
}

function parseWeeklyTrials({ json, rows, stopped }: FinishedFile): Trial[] {
  const trials: Trial[] = [];
  for (const cell of new Set(rows.map((r) => r.file.split('/')[1]!))) {
    const read = (name: string) => rows.find((r) => r.file === `cells/${cell}/${name}`)?.rows;
    const answers = read('answers.ndjson')?.filter(({ row }) => !(typeof row.replicate === 'number' && row.replicate > 0));
    // Only gating judgments count: descriptive views and repeat judgments are skipped.
    const judgments = (read('judgments.ndjson') ?? []).filter(
      ({ row }) => row.view !== 'descriptive' && !(typeof row.judge_replicate === 'number' && row.judge_replicate > 0),
    );
    const judged = (trial: Omit<Trial, 'seen' | 'passed'>, j: Json) => {
      const outcome = j.outcome === undefined || j.outcome === 'scored' ? rowOutcome(j) : undefined;
      const stop = j.outcome === undefined || j.outcome === 'scored' ? trial.stop : String(j.outcome);
      trials.push({ ...trial, stop, seen: outcome !== undefined, passed: outcome });
    };
    if (!answers) {
      for (const { row: j, idx } of judgments) {
        judged({
          id: String(j.answer_id ?? `${cell}#${idx}`),
          arm: String(j.system ?? j.row ?? j.arm ?? cell),
          stop: 'submitted',
        }, j);
      }
      continue;
    }
    // Every answer is a trial, so an unjudged one is never dropped from the count.
    const judgmentOf = new Map(judgments.map(({ row }) => [row.answer_id, row]));
    for (const { row: answer, idx } of answers) {
      const outcome = typeof answer.outcome === 'string' ? answer.outcome : 'scored';
      const trial = {
        id: typeof answer.answer_id === 'string' ? answer.answer_id : `${cell}#${idx}`,
        arm: String(answer.system ?? answer.arm ?? answer.realization_id ?? cell),
        stop: outcome,
      };
      const judgment = judgmentOf.get(answer.answer_id);
      if (WEEKLY_PRODUCT_FAILURE_OUTCOMES.has(outcome)) {
        trials.push({ ...trial, seen: true, passed: false });
      } else if (WEEKLY_JUDGED_ANSWER_OUTCOMES.has(outcome) && judgment) {
        const stop = typeof answer.stop_reason === 'string' && answer.stop_reason.trim().length > 0 ? answer.stop_reason.trim() : 'submitted';
        judged({ ...trial, stop }, judgment);
      } else {
        const stop = WEEKLY_JUDGED_ANSWER_OUTCOMES.has(outcome) ? 'missing_judgment' : outcome;
        trials.push({ ...trial, stop, seen: false });
      }
    }
  }
  if (trials.length > 0) return trials;
  const worlds = Array.isArray(json.worlds) ? json.worlds.map(String) : [];
  return worlds.map((w) => unseen(`weekly-${w}`, stopped ? 'early_stop' : 'submitted'));
}

/** The settled marker lists each record file with its hash, so a partial or edited copy of a week shows. */
function weeklyRecordsIntact({ json, rows }: FinishedFile): boolean {
  const listed = Array.isArray(json.records) ? (json.records as Array<{ file?: unknown; sha256?: unknown } | null>) : [];
  const settled = new Map(listed.map((r) => [r?.file, r?.sha256]));
  return rows.length > 0 && settled.size === rows.length && rows.every((r) => settled.get(r.file) === sha256(r.bytes));
}

/** What a week's marker and answers say about their own completeness. */
function weeklyCountGaps({ json, rows }: FinishedFile): string[] {
  const failures = (json.steps as { harness_failures?: unknown } | null | undefined)?.harness_failures;
  const gaps = failures === undefined || failures === 0 ? [] : [`weekly_counts: ${shown(failures)} steps ended in a harness failure`];
  for (const { file, rows: answers } of rows.filter((r) => r.file.endsWith('/answers.ndjson'))) {
    const ids = answers.filter(({ row }) => row.answer_id !== undefined && !(Number(row.replicate) > 0)).map(({ row }) => String(row.answer_id));
    if (new Set(ids).size < ids.length) gaps.push(`weekly_counts: ${file} has ${ids.length} answers and only ${new Set(ids).size} different ones`);
  }
  return gaps;
}

const shown = (count: unknown) => (count === undefined ? 'missing' : typeof count === 'number' ? String(count) : 'not a number');

const ROW_NAMES = ['id', 'probe_id', 'trial_id', 'item_id', 'case_id'];
/** Fields that make two rows with one name different trials. A field outside this list never does, so doubt is not clean. */
const ROW_VARIANTS = [
  'arm', 'system', 'model', 'reader', 'variant', 'surface', 'family', 'kind', 'candidate', 'config', 'suite', 'category',
  'task', 'task_id', 'scenario', 'template', 'origin', 'seed', 'trial', 'replicate', 'repeat', 'run',
];

/** Gives each row the number of the trial it is about. Rows that share any name, in the same variant, are one trial. */
function trialNumbers(rows: ReadonlyArray<Json>): number[] {
  const text = (v: unknown) => String(v).trim().toLowerCase();
  const group = rows.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i]!)));
  const first = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    const variant = ROW_VARIANTS.map((k) => (row[k] === undefined ? null : text(row[k])));
    const named = ROW_NAMES.filter((k) => row[k] !== undefined && row[k] !== null).map((k) => text(row[k]));
    // Without a name, a row is told apart by all it says.
    for (const name of named.length > 0 ? named : row.scenario === undefined ? [JSON.stringify(row)] : ['']) {
      const key = JSON.stringify([name, variant]);
      if (first.has(key)) group[root(i)] = root(first.get(key)!);
      else first.set(key, i);
    }
  }
  return group.map((_, i) => root(i));
}

/** Where a receipt's own counts disagree with its different rows. It must give both counts: without them nothing says its rows are all there. */
function receiptCountGaps(json: Json, trials: readonly Trial[]): string[] {
  const rows = receiptRows(json.data);
  if (!rows) return ['run_counts: the receipt lists no rows'];
  const numbers = trialNumbers(rows);
  const about = (keep: (t: Trial) => boolean) => new Set(numbers.filter((_, i) => keep(trials[i]!))).size;
  const all = about(() => true);
  const isGbrain = (t: Trial) => t.arm.includes('gbrain');
  // A receipt that compares systems may count every row, or only gbrain's.
  const counted = [() => true, ...(rows.some((_, i) => isGbrain(trials[i]!)) ? [isGbrain] : [])].map((keep) => ({
    total: about(keep), scored: about((t) => keep(t) && t.seen),
  }));
  const wanted = counted.find((c) => c.total === json.n_total) ?? counted[0]!;
  const gaps: string[] = [];
  if (all < rows.length) gaps.push(`run_counts: ${rows.length} rows are only ${all} different trials`);
  const check = (name: string, given: unknown, rowsSay: number) => {
    if (given === rowsSay) return;
    gaps.push(`run_counts: ${name} is ${shown(given)} and the different rows say ${rowsSay}`);
  };
  check('n_total', json.n_total, wanted.total);
  check('n_scored', json.n_scored, wanted.scored);
  const accounting = (json.accounting ?? {}) as Json;
  if (accounting.planned !== undefined) check('accounting.planned', accounting.planned, wanted.total);
  if (accounting.scored !== undefined) check('accounting.scored', accounting.scored, wanted.scored);
  if (accounting.errors !== undefined && accounting.errors !== 0) gaps.push(`run_counts: accounting.errors is ${shown(accounting.errors)}`);
  const rate = wanted.scored / wanted.total;
  if (json.completion_rate !== undefined && !(Math.abs(Number(json.completion_rate) - rate) < 0.001)) {
    gaps.push(`run_counts: completion_rate is ${shown(json.completion_rate)} and the different rows say ${Number(rate.toFixed(4))}`);
  }
  return gaps;
}

function parseReceiptTrials({ json, stopped }: FinishedFile, relPath: string): Trial[] {
  const count = (v: unknown) => (typeof v === 'number' ? v : 0);
  const nTotal = count(json.n_total);
  const nScored = count(json.n_scored);
  if (Math.max(nTotal, nScored) > MOST_TRIALS) throw new Error('too_many_trials');
  const stop = stopped ? String(json.run_status) : 'submitted';
  const errors = Array.isArray(json.errors) ? (json.errors as Array<Json | null>) : [];
  const category = String(json.category ?? basename(relPath, '.json'));
  const trials: Trial[] = [];
  const rows = receiptRows(json.data);
  if (rows) {
    const errorIds = new Set(errors.map((e) => e?.probe_id).filter((id): id is string => typeof id === 'string'));
    const unmatchedErrorIds = new Set(errorIds);
    for (const [i, row] of rows.entries()) {
      const trialId = String(row.id ?? row.probe_id ?? row.scenario ?? `${category}#${i}`);
      const errored = errorIds.has(trialId) || Boolean(row.error);
      unmatchedErrorIds.delete(trialId);
      const leaked = Array.isArray(row.privacy_leaks) && row.privacy_leaks.length > 0;
      const stale = row.undo_ok === false || row.candidate_restored === false;
      const outcome = errored && !leaked && !stale ? undefined : rowOutcome(row);
      trials.push({
        id: trialId,
        arm: String(row.arm ?? 'gbrain'),
        stop: errored ? 'error' : stop,
        seen: outcome !== undefined,
        passed: outcome,
        leaked,
        stale,
      });
    }
    for (const id of unmatchedErrorIds) trials.push(unseen(id, 'error'));
  }
  // Counted trials without a row of their own are missing evidence, never a verified zero.
  for (let i = trials.length; i < Math.max(nTotal, rows ? 0 : Math.max(nScored, errors.length)); i++) {
    trials.push(unseen(`${category}#missing-${i}`, stop));
  }
  return trials;
}

function readResult(root: string, path: string, currentCommit: string | null): FinishedResult | 'night_not_finished' | 'fake_night' {
  const { bytes, text } = open(join(root, path));
  const json = asObject(text);
  if (!isFinishedNight(json)) return 'night_not_finished';
  if (isFakeNight(json)) return 'fake_night';
  const identity = identify(path, json);
  const dir = dirname(join(root, path));
  const rows: FinishedFile['rows'] = [];
  const add = (file: string) => {
    const opened = open(join(dir, file));
    rows.push({ file, bytes: opened.bytes, rows: rowsOf(opened.text) });
  };
  const names = (folder: string) => readdirSync(folder).sort();
  if (identity.kind === 'night') {
    const outcomes = ['outcomes.jsonl', 'outcomes.jsonl.gz'].find((name) => names(dir).includes(name));
    if (outcomes) add(outcomes);
  } else if (identity.kind === 'week' && names(dir).includes('cells')) {
    for (const cell of names(join(dir, 'cells')).filter((name) => lstatSync(join(dir, 'cells', name)).isDirectory())) {
      for (const name of ['answers.ndjson', 'judgments.ndjson']) if (names(join(dir, 'cells', cell)).includes(name)) add(`cells/${cell}/${name}`);
    }
  }
  const file: FinishedFile = { ...identity, json, rows };
  const { trials, gaps, commit, stopped } = READERS[identity.kind](file, path);
  return {
    ...identity,
    path,
    digest: sha256(JSON.stringify([sha256(bytes), ...rows.map((r) => [r.file.replace(/\.gz$/, ''), sha256(r.bytes)])])),
    finished_at: textOf(json.finished_at),
    ...analyze(trials, { stopped, gaps, build: currentCommit !== null && commit.includes(currentCommit.slice(0, 8)) ? 'current' : 'other' }),
  };
}

type Reader = (file: FinishedFile, path: string) => { trials: Trial[]; gaps: string[]; commit: string; stopped: boolean };

const READERS: Record<Identity['kind'], Reader> = {
  night: (file) => {
    const { json } = file;
    const suites = Array.isArray(json.suites) ? (json.suites as Json[]) : [];
    const nothingRan = suites.length > 0 && suites.every((s) => s.status === 'skipped' || s.status === 'not_built');
    const gaps = json.exit === null ? [] : [`nightly_exit: the night ended with ${safeChars(String(json.exit))}`];
    if (!nightlyRowsNameTheirSuite(file)) gaps.push('nightly_suite_version: a row does not name the version of the suite this night ran');
    gaps.push(...nightlyCountGaps(file));
    return { trials: parseNightlyTrials(file), gaps, commit: String(json.sha ?? 'unknown'), stopped: file.stopped || nothingRan };
  },
  week: (file) => {
    const gaps = weeklyRecordsIntact(file) ? [] : ['weekly_records: the answer and judgment files are not exactly the ones the week settled'];
    gaps.push(...weeklyCountGaps(file));
    const commit = String((file.json.gbrain as { commit?: string } | null | undefined)?.commit ?? 'unknown');
    return { trials: parseWeeklyTrials(file), gaps, commit, stopped: file.stopped };
  },
  receipt: (file, path) => {
    const { json } = file;
    const trials = parseReceiptTrials(file, path);
    const product = (json.execution as { product?: { loaded_git_head?: string | null; declared_sha?: string | null } } | null | undefined)?.product;
    const explained = json.verdict === 'pass' || (json.verdict === 'fail' && aboutGbrain(trials).some((t) => t.passed === false));
    const gaps = explained ? [] : [json.verdict === 'fail' ? 'run_verdict: the receipt failed and no trial says why' : 'run_verdict: the receipt does not say it passed'];
    if (Array.isArray(json.errors) ? json.errors.length > 0 : Boolean(json.errors)) gaps.push('run_errors: the receipt lists errors');
    const listed = (json.data as { findings?: unknown } | null | undefined)?.findings;
    if (Array.isArray(listed) && listed.length > 0) gaps.push(`run_findings: the receipt lists ${listed.length} of its own`);
    gaps.push(...receiptCountGaps(json, trials));
    // The build that was loaded, when known, over the one that was declared.
    return { trials, gaps, commit: String(product?.loaded_git_head ?? json.gbrain_pin ?? product?.declared_sha ?? 'unknown'), stopped: file.stopped };
  },
};

/** Reads every result once and checks every data file. The caller uses none of it unless not_allowed is empty. */
export function readResults(root: string, currentCommit: string | null): ResultsOnDisk {
  const out: ResultsOnDisk = { results: [], not_read: [], not_allowed: [] };
  const checked = (path: string, look: () => void) => {
    try {
      look();
    } catch {
      out.not_allowed.push(path);
    }
  };
  const walk = (dir: string) => {
    let entries: Dirent[] = [];
    checked(dir, () => {
      if (realpathSync(join(root, dir)) !== join(root, dir)) throw new Error('link');
      entries = readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    });
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      if (path === STATE_FOLDER) continue;
      if (entry.isDirectory()) walk(path);
      else if (!entry.isFile()) out.not_allowed.push(path);
      else if (RESULT_FILE.test(entry.name)) {
        checked(path, () => {
          const result = readResult(root, path, currentCommit);
          if (typeof result === 'string') out.not_read.push({ path, reason: result });
          else out.results.push(result);
        });
      } else if (DATA_FILE.test(entry.name)) {
        checked(path, () => {
          const { text } = open(join(root, path));
          if (!STUDY_FILE.test(entry.name)) return;
          asObject(text);
          out.not_read.push({ path, reason: 'study_folder' });
        });
      }
    }
  };
  for (const folder of RESULT_FOLDERS) {
    const [parent, name] = [dirname(folder), basename(folder)];
    let there = false;
    checked(parent, () => {
      there = readdirSync(root).includes(parent) && readdirSync(join(root, parent)).includes(name);
    });
    if (there) walk(folder);
    else out.not_read.push({ path: folder, reason: 'folder_not_found' });
  }
  return out;
}

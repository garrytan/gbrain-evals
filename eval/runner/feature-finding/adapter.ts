/**
 * Runner Adapter, Post-Result Invocation Hook, Nightly Missing-Result Catch-Up,
 * and Weekly Cross-Suite Synthesis Hook for garrytan/gbrain-evals.
 *
 * Strictly non-mutating with respect to eval verdicts, receipts, and grades.
 * Never triggers recursively on discovery output (is_discovery_output === false).
 * Supports clean rollback:
 *   - EVAL_FEATURE_FINDING_CONSUMER_DISABLED=1 (or EVAL_FEATURE_FINDING_ROLLBACK=1):
 *       disables consumer dispatch while preserving all pending outbox references untouched;
 *       removing the flag automatically re-enables dispatch and replays pending outbox records.
 *   - EVAL_FEATURE_FINDING_DISABLED=1:
 *       disables post-result enqueue completely while leaving the eval runner untouched, and stops the analyze,
 *       nightly-reconcile and weekly-synthesis commands before they read or write anything.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Coverage, ToolCall } from '../failure-causes/types.ts';
import {
  checkoutId,
  deriveTerminalArtifactIdentity,
  enqueuePostResultHook,
  isFakeNight,
  isPlainFileOrMissing,
  isTerminalNightlyManifest,
  PENDING_QUEUE_NAME,
  pendingQueueFile,
  readTerminalArtifact,
  safeRevision,
  safeRunId,
  unsafeQueuePath,
  withFileLock,
  type PendingQueueEntry,
  type PostResultHookInput,
  type PostResultHookOutcome,
  type TerminalArtifact,
} from '../receipt.ts';
import {
  computeLifecycleMetrics,
  runReadOnlyFeatureFindingAnalysis,
  type AuthorizedPinSnapshot,
  type GBrainLifecycleTrial,
  type LifecycleMetrics,
} from './analyst.ts';
import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  GBRAIN_EVALS_ADAPTER_VERSION,
  GBRAIN_EVALS_SUITE,
  buildClaimKey,
  compareAnalysisGenerations,
  formatAnalysisGeneration,
  hasPathTraversalOrUnsafePointer,
  sha256Hex,
  validateContractRecord,
  verifyCanonicalSkillPin,
  type AuthPolicy,
  type ClaimRecord,
  type CanonicalPinVerification,
  type FindingContribution,
  type OutboxDeliveryRecord,
  type RunCoverage,
  type RunDiscoveryRecord,
  type TriggerEnvelope,
  type TriggerKind,
} from './contract.ts';
import { GBrainFeatureFindingCoordinator, isNewerRevision, revisionNumber, type WeeklySynthesisRow } from './coordinator.ts';

export {
  deriveTerminalArtifactIdentity,
  isTerminalNightlyManifest,
  enqueuePostResultHook,
  type PendingQueueEntry,
  type PostResultHookInput,
  type PostResultHookOutcome,
};

export const DEFAULT_SCOPE = 'gbrain-evals-internal';
export const DEFAULT_STATE_FILE = 'eval/reports/.feature-finding/state.json';
export const DEFAULT_PRODUCER_ID = 'gbrain-evals-runner';
export const DEFAULT_AUDIENCES = ['eval-maintainers', 'gbrain-evals-leads'] as const;

export interface AdapterAnalyzeResult {
  ok: boolean;
  status: string;
  reason?: string;
  claim_key?: string;
  envelope?: TriggerEnvelope;
  record?: RunDiscoveryRecord;
  metrics?: LifecycleMetrics;
  /** Who may read record and metrics; nobody when the result does not say. */
  audiences?: readonly string[];
  pin_verification: CanonicalPinVerification;
  schema_checks: {
    envelope_valid: boolean;
    record_valid: boolean;
    outbox_valid: boolean;
    validated_against_canonical_schema: boolean;
    errors: string[];
  };
  verdict_digest_before?: string;
  verdict_digest_after?: string;
  outbox_emitted: number;
  consumer_dispatched: number;
}

export function isFeatureFindingDisabled(): boolean {
  return process.env.EVAL_FEATURE_FINDING_DISABLED === '1';
}

export function isConsumerRolledBack(): boolean {
  return (
    process.env.EVAL_FEATURE_FINDING_CONSUMER_DISABLED === '1' ||
    process.env.EVAL_FEATURE_FINDING_ROLLBACK === '1'
  );
}

export function defaultAuthPolicy(scope = DEFAULT_SCOPE, audiences: readonly string[] = DEFAULT_AUDIENCES): AuthPolicy {
  const gbrainProducers = new Set([
    DEFAULT_PRODUCER_ID,
    'gbrain-evals-all',
    'gbrain-evals-receipt',
    'gbrain-evals-nightly',
    'gbrain-evals-weekly-line',
  ]);
  const gHarnessProducers = new Set(['g-harness-evals-runner']);
  const gstackProducers = new Set(['gstack-evals-runner']);
  return {
    available: true,
    allowedProducers: new Set([...gbrainProducers, ...gHarnessProducers, ...gstackProducers]),
    allowedProducersBySuite: {
      'gbrain-evals': gbrainProducers,
      'g-harness-evals': gHarnessProducers,
      'gstack-evals': gstackProducers,
    },
    allowedAudiencesByScope: {
      [scope]: new Set(audiences),
    },
  };
}

/** Reads the authorized current gbrain pin snapshot from package.json without any external call. */
export function loadAuthorizedPinSnapshot(
  repoRoot: string = process.cwd(),
  options: { trackerAvailable?: boolean; existingOwners?: Record<string, string> } = {},
): AuthorizedPinSnapshot {
  const pkgPath = join(repoRoot, 'package.json');
  let gbrainCommit = 'unknown';
  let gbrainVersion = 'unknown';
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const dep = pkg.dependencies?.gbrain ?? '';
    const hashIdx = dep.indexOf('#');
    gbrainCommit = hashIdx >= 0 ? dep.slice(hashIdx + 1) : dep || 'unknown';
  }
  const gutPath = join(repoRoot, 'docs/gbrain-under-test.md');
  if (existsSync(gutPath)) {
    const text = readFileSync(gutPath, 'utf8');
    const m = /v\d+\.\d+\.\d+(?:\.\d+)?/.exec(text);
    if (m) gbrainVersion = m[0];
  }
  return {
    gbrain_version: gbrainVersion,
    gbrain_commit: gbrainCommit,
    tracker_available: options.trackerAvailable ?? false,
    existing_owners: options.existingOwners,
  };
}

function isoUtcNow(nowUtc?: string): string {
  return nowUtc ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

function addDaysUtc(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
}

export interface ParsedStudyArtifact {
  run_id: string;
  /** The result does not name its run, so run_id comes from its folder. */
  named_by_path: boolean;
  authoritative_revision: string;
  trigger_kind: TriggerKind;
  verdict_file_path: string;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  safe_source_pointers: string[];
  affected_pins: string[];
  stopped_or_censored: boolean;
  /** Why the run as a whole cannot count as clean, whatever its trials say. */
  run_gaps: string[];
  /** When the result says the run finished, or null when it does not. */
  finished_at: string | null;
  /** Who may read findings from this result, or null when the result does not say. */
  audiences: readonly string[] | null;
  /** The result names its own audiences, which a caller cannot widen. */
  audience_labelled: boolean;
  /** A redacted copy of another result. */
  public_copy: boolean;
  trials: GBrainLifecycleTrial[];
  study_kind:
    | 'permissions_cat40'
    | 'locomo_date_repack'
    | 'early_stop_stage0a'
    | 'ws0_receipt'
    | 'nightly_manifest'
    | 'weekly_settled'
    | 'generic_report';
}

const isResultFileName = (name: string): boolean => /(?:receipt|receipt-public)\.json$|^night\.json$|^settled\.json$/.test(name);
const publicCopyOf = (path: string): string | null => (path.endsWith('receipt-public.json') ? path.replace(/receipt-public\.json$/, 'receipt.json') : null);

/** The raw receipt of a public copy, or the public copy of a raw receipt. */
const siblingOf = (path: string): string | null => publicCopyOf(path) ?? (path.endsWith('receipt.json') ? path.replace(/receipt\.json$/, 'receipt-public.json') : null);

const COMPLETED_STOP_REASONS: ReadonlySet<string> = new Set([
  'submitted',
  'completed',
  'ok',
  'pass',
  'answered',
  'replayed',
  'done',
]);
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
function rowOutcome(row: Record<string, unknown>): boolean | undefined {
  const flags = [row.pass, row.passed, row.ok, row.correct, row.success];
  const checks = [row.forward_ok, row.undo_ok, row.candidate_restored];
  const leaked = Array.isArray(row.privacy_leaks) && row.privacy_leaks.length > 0;
  if (flags.includes(false) || checks.includes(false) || leaked || Boolean(row.error) || row.status === 'fail') return false;
  if (flags.includes(true) || row.status === 'pass' || (row.forward_ok === true && row.undo_ok === true)) return true;
  return row.score === 1 ? true : row.score === 0 ? false : undefined;
}

const verdictLabel = (outcome: boolean | undefined): 'pass' | 'fail' | 'unknown' =>
  outcome === undefined ? 'unknown' : outcome ? 'pass' : 'fail';

const unseenTrial = (trialId: string, taskId: string, stop: string, arm = 'gbrain', model = 'unknown'): GBrainLifecycleTrial => ({
  trial_id: trialId, task_id: taskId, arm, model, stop, trace_present: false, verdict_label: 'unknown',
});

function parseRowLines(text: string, onCorrupt: (idx: number) => void): Array<{ row: Record<string, unknown>; idx: number }> {
  const rows: Array<{ row: Record<string, unknown>; idx: number }> = [];
  for (const [idx, line] of text.split('\n').filter((l) => l.trim().length > 0).entries()) {
    try {
      const row = JSON.parse(line) as unknown;
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not_a_row');
      rows.push({ row: row as Record<string, unknown>, idx });
    } catch {
      onCorrupt(idx);
    }
  }
  return rows;
}

/** A file as it was read, with its path from the repository root. */
interface SourceFile {
  path: string;
  bytes: Buffer;
}

/** One run's listing of what is committed. Every exported function that reads results starts without one. */
const publishedBlobs = new Map<string, Map<string, string>>();

/** True only when every file is committed at HEAD with exactly the bytes that were read. Anything git cannot confirm is not. */
function committedAsIs(realRoot: string, sources: readonly SourceFile[]): boolean {
  try {
    const blobs = sources.map(({ bytes }) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'));
    const committed = () => sources.every(({ path }, i) => publishedBlobs.get(realRoot)?.get(path) === blobs[i]);
    if (committed()) return true;
    // One listing serves every published receipt. A file it does not confirm may be newer than the listing, so list again.
    const tree = execFileSync('git', ['ls-tree', '-r', '-z', 'HEAD', '--', 'docs/benchmarks/'], { cwd: realRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    publishedBlobs.set(realRoot, new Map(tree.split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]!])));
    return committed();
  } catch {
    return false;
  }
}

const namesItself = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0;

/** The readers a label names, or null for a label nobody knows. */
const labelReaders = (label: unknown): readonly string[] | null =>
  Array.isArray(label) && label.length > 0 && label.every((a) => (DEFAULT_AUDIENCES as readonly unknown[]).includes(a)) ? (label as string[]) : null;

/** Files that describe one result when they are in one folder. Each of them may carry its label. */
const SAME_RESULT = ['receipt.json', 'receipt-public.json', 'report.json', 'stage0a-outcomes.json'];

/** Who the labels on the other files of a result let read it: nobody when one is unknown or cannot be read, undefined without any. */
function readersBeside(realRoot: string, file: string): readonly string[] | undefined {
  const names = SAME_RESULT.includes(basename(file)) ? SAME_RESULT : [basename(siblingOf(file) ?? file)];
  let readers: readonly string[] | undefined;
  for (const path of names.map((name) => join(dirname(file), name))) {
    if (path === file || lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
    try {
      const json = JSON.parse(readFileSync(assertRealPathInsideRoot(path, realRoot), 'utf8')) as { audience_scopes?: unknown };
      if (json.audience_scopes !== undefined) readers = mayRead(readers ?? DEFAULT_AUDIENCES, labelReaders(json.audience_scopes) ?? []);
    } catch {
      return [];
    }
  }
  return readers;
}

const MAINTAINERS: readonly string[] = [DEFAULT_AUDIENCES[0]];
const mayRead = (readers: readonly string[], limit: readonly string[]) => readers.filter((a) => limit.includes(a));

/**
 * A result's own audience_scopes label wins, and an unknown label withholds. Without one, only maintainers may read it,
 * unless it is a published benchmark: a folder name alone does not publish it, its files must be committed.
 */
function sourceAudiences(realRoot: string, sources: readonly SourceFile[], label: unknown): readonly string[] | null {
  if (label !== undefined) return labelReaders(label);
  const inFolder = (dir: string) => sources.every(({ path }) => path.startsWith(dir));
  if (inFolder('eval/reports/')) return [DEFAULT_AUDIENCES[0]];
  if (!inFolder('docs/benchmarks/')) return null;
  const result = join(realRoot, sources[0]!.path);
  const hasRedactedCopy = result.endsWith('receipt.json') && existsSync(result.replace(/receipt\.json$/, 'receipt-public.json'));
  return hasRedactedCopy || !committedAsIs(realRoot, sources) ? [DEFAULT_AUDIENCES[0]] : DEFAULT_AUDIENCES;
}

function sourceFields(realRoot: string, sources: readonly SourceFile[], label: unknown): Pick<ParsedStudyArtifact, 'safe_source_pointers' | 'audiences' | 'audience_labelled'> {
  const own = sourceAudiences(realRoot, sources, label);
  // The strictest label of all the result's files counts.
  const beside = readersBeside(realRoot, join(realRoot, sources[0]!.path));
  return {
    safe_source_pointers: sources.map(({ path }) => path),
    audiences: beside === undefined ? own : mayRead(own ?? [], beside),
    audience_labelled: label !== undefined || beside !== undefined,
  };
}

const COVERAGE_RANK: Readonly<Record<Coverage, number>> = { none: 0, partial: 1, all: 2 };
const UNMEASURED_CHARS = Number.POSITIVE_INFINITY;

function nightlyLifecycleFields(
  row: Record<string, unknown>,
): Pick<GBrainLifecycleTrial, 'retrieved' | 'delivered' | 'invoked_tools'> {
  const rank = (v: unknown): number | null =>
    v === 'none' || v === 'partial' || v === 'all' ? COVERAGE_RANK[v] : null;
  const retrieved = rank(row.retrieved);
  const delivered = rank(row.delivered);
  const calls = Array.isArray(row.calls) ? (row.calls as Array<Partial<ToolCall> | null>) : [];
  const named = calls.filter((c): c is Partial<ToolCall> & { name: string } => typeof c?.name === 'string');
  return {
    ...(retrieved !== null ? { retrieved: retrieved > 0 } : {}),
    ...(retrieved !== null && delivered !== null ? { delivered: delivered >= retrieved } : {}),
    ...(named.length > 0
      ? { invoked_tools: named.map((c) => ({ name: c.name, chars: c.error ? 0 : UNMEASURED_CHARS })) }
      : {}),
  };
}

/** The real path of a file inside root. A link out of it is not followed, and reading a pipe could block forever. */
function assertRealPathInsideRoot(filePath: string, realRoot: string): string {
  const realPath = realpathSync(filePath);
  const rel = relative(realRoot, realPath);
  if (hasPathTraversalOrUnsafePointer(rel)) {
    throw new Error(`unsafe_study_symlink_outside_repo:${filePath}`);
  }
  if (!statSync(realPath).isFile()) throw new Error(`not_a_regular_file:${filePath}`);
  return realPath;
}

function extractInspectableReceiptRows(data: unknown): Array<Record<string, unknown>> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  for (const key of ['rows', 'probes', 'trials', 'cases', 'results', 'items']) {
    const val = d[key];
    if (Array.isArray(val) && val.length > 0 && val.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      return val as Array<Record<string, unknown>>;
    }
  }
  return null;
}

const nightlyRun = (suite: unknown, reader: unknown, trial: unknown) => JSON.stringify([suite, reader ?? '', trial ?? 1].map(String));

function parseNightlyTrials({ json, rows }: TerminalArtifact): GBrainLifecycleTrial[] {
  const trials: GBrainLifecycleTrial[] = [];
  const suites = Array.isArray(json.suites) ? (json.suites as Array<Record<string, unknown>>) : [];
  const seen = new Map<string, number>();
  // As nightly/outcome.ts readOutcomes() does, the last row for a key wins, so a resumed trial counts once.
  const latest = new Map<string, { row: Record<string, unknown>; idx: number }>();
  const onCorrupt = (idx: number) => void trials.push(unseenTrial(`nightly-corrupt-${idx}`, `nightly-corrupt-${idx}`, 'parse_error'));
  for (const { row, idx } of rows.flatMap((r) => parseRowLines(r.text, onCorrupt))) {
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
        ? rawStop && !COMPLETED_STOP_REASONS.has(rawStop) ? rawStop : 'harness_error'
        : rawStop && NIGHTLY_INCOMPLETE_STOPS.has(rawStop) ? rawStop : 'completed';
    const planned = suites.find((s) => s.id === suite);
    const foreign = [[row.night, json.night], [row.sha, json.sha], [row.suite_digest, planned?.digest]].some(([a, b]) => a !== undefined && b !== undefined && a !== b);
    const outcome = skipped || harness || foreign ? undefined : rowOutcome(row);
    trials.push({
      trial_id: String(row.item ?? row.item_id ?? row.id ?? `nightly-row-${idx}`),
      task_id: suite,
      arm: 'gbrain', // Every nightly row measures gbrain. Its own arm only says which suite and build.
      model: String(row.reader ?? row.model ?? 'unknown'),
      stop,
      trace_present: outcome !== undefined,
      verdict_label: verdictLabel(outcome),
      ...(outcome !== undefined ? nightlyLifecycleFields(row) : {}),
    });
  }
  // Every item a suite planned needs a row for each reader and trial. The ones without count as missing evidence.
  for (const s of suites) {
    const suite = String(s.id ?? 'suite');
    const status = String(s.status ?? 'unknown');
    const stop = ['ok', 'ran', 'done', 'completed'].includes(status) ? 'submitted' : status;
    const items = typeof s.items === 'number' && s.items > 0 ? s.items : 1;
    // A night that does not record its readers and trials can only be held to its item count.
    const planned = Array.isArray(s.readers) && s.readers.length > 0 && typeof s.k === 'number'
      ? s.readers.flatMap((reader) => Array.from({ length: s.k as number }, (_, t) => nightlyRun(suite, reader, t + 1)))
      : [suite];
    for (const key of planned) {
      for (let i = seen.get(key) ?? 0; i < items; i++) trials.push(unseenTrial(`${key}#${i}`, `${suite}-item-${i}`, stop));
    }
  }
  return trials;
}

/** When the night's manifest names the version of a suite, each of its rows must name the same one to count as proof. */
function nightlyRowsNameTheirSuite({ json, rows }: TerminalArtifact): boolean {
  const suites = Array.isArray(json.suites) ? (json.suites as Array<Record<string, unknown>>) : [];
  const versions = new Map(suites.map((s) => [s.id, s.digest]));
  return rows.flatMap((r) => parseRowLines(r.text, () => {})).every(({ row }) => (versions.get(row.suite) ?? row.suite_digest) === row.suite_digest);
}

/**
 * Where a night's own item counts disagree with its different rows. A suite may run each item in several variants, named
 * variant:item, but then in each variant the same number of times. Missing rows are counted as missing evidence instead.
 */
function nightlyCountGaps({ json, rows }: TerminalArtifact): string[] {
  const suites = Array.isArray(json.suites) ? (json.suites as Array<Record<string, unknown>>) : [];
  if (suites.length === 0) return ['nightly_counts: the night lists no suites, so nothing says what should have run'];
  const itemsOf = new Map<string, Set<string>>();
  const suiteOf = new Map<string, string>();
  for (const { row, idx } of rows.flatMap((r) => parseRowLines(r.text, () => {}))) {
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

function parseWeeklyTrials({ json, rows, stopped_or_censored }: TerminalArtifact): GBrainLifecycleTrial[] {
  const trials: GBrainLifecycleTrial[] = [];
  for (const cell of new Set(rows.map((r) => r.file.split('/')[1]!))) {
    const read = (name: string) => {
      const file = rows.find((r) => r.file === `cells/${cell}/${name}`);
      return file && parseRowLines(file.text, (idx) => void trials.push(unseenTrial(`${cell}#${name}-corrupt-${idx}`, `${cell}-corrupt-${idx}`, 'parse_error', cell)));
    };
    const answers = read('answers.ndjson')?.filter(({ row }) => !(typeof row.replicate === 'number' && row.replicate > 0));
    // Only gating judgments count: descriptive views and repeat judgments are skipped.
    const judgments = (read('judgments.ndjson') ?? []).filter(
      ({ row }) => row.view !== 'descriptive' && !(typeof row.judge_replicate === 'number' && row.judge_replicate > 0),
    );
    const judged = (trial: Omit<GBrainLifecycleTrial, 'trace_present' | 'verdict_label'>, j: Record<string, unknown>) => {
      const outcome = j.outcome === undefined || j.outcome === 'scored' ? rowOutcome(j) : undefined;
      const stop = j.outcome === undefined || j.outcome === 'scored' ? trial.stop : String(j.outcome);
      trials.push({ ...trial, stop, trace_present: outcome !== undefined, verdict_label: verdictLabel(outcome) });
    };
    if (!answers) {
      for (const { row: j, idx } of judgments) {
        judged({
          trial_id: String(j.answer_id ?? `${cell}#${idx}`),
          task_id: String(j.question_id ?? j.answer_id ?? j.world ?? `${cell}-${idx}`),
          arm: String(j.system ?? j.row ?? j.arm ?? cell),
          model: String(j.reader ?? 'unknown'),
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
        trial_id: typeof answer.answer_id === 'string' ? answer.answer_id : `${cell}#${idx}`,
        task_id: String(answer.question_id ?? answer.answer_id ?? `${cell}#${idx}`),
        arm: String(answer.system ?? answer.arm ?? answer.realization_id ?? cell),
        model: String(answer.reader ?? 'unknown'),
        stop: outcome,
      };
      const judgment = judgmentOf.get(answer.answer_id);
      if (WEEKLY_PRODUCT_FAILURE_OUTCOMES.has(outcome)) {
        trials.push({ ...trial, trace_present: true, verdict_label: 'fail' });
      } else if (WEEKLY_JUDGED_ANSWER_OUTCOMES.has(outcome) && judgment) {
        const stop = typeof answer.stop_reason === 'string' && answer.stop_reason.trim().length > 0 ? answer.stop_reason.trim() : 'submitted';
        judged({ ...trial, stop }, judgment);
      } else {
        const stop = WEEKLY_JUDGED_ANSWER_OUTCOMES.has(outcome) ? 'missing_judgment' : outcome;
        trials.push({ ...trial, stop, trace_present: false, verdict_label: 'unknown' });
      }
    }
  }
  if (trials.length > 0) return trials;
  const worlds = Array.isArray(json.worlds) ? json.worlds.map(String) : [];
  return worlds.map((w) => unseenTrial(`weekly-${w}`, w, stopped_or_censored ? 'early_stop' : 'submitted'));
}

/** The settled marker lists each record file with its hash, so a partial or edited copy of a week shows. */
function weeklyRecordsIntact({ json, rows }: TerminalArtifact): boolean {
  const listed = Array.isArray(json.records) ? (json.records as Array<{ file?: unknown; sha256?: unknown } | null>) : [];
  const settled = new Map(listed.map((r) => [r?.file, r?.sha256]));
  return rows.length > 0 && settled.size === rows.length && rows.every((r) => settled.get(r.file) === sha256Hex(r.text));
}

/** What a week's marker and answers say about their own completeness. */
function weeklyCountGaps({ json, rows }: TerminalArtifact): string[] {
  const failures = (json.steps as { harness_failures?: unknown } | null | undefined)?.harness_failures;
  const gaps = failures === undefined || failures === 0 ? [] : [`weekly_counts: ${shown(failures)} steps ended in a harness failure`];
  for (const { file, text } of rows.filter((r) => r.file.endsWith('/answers.ndjson'))) {
    const ids = parseRowLines(text, () => {}).filter(({ row }) => row.answer_id !== undefined && !(Number(row.replicate) > 0)).map(({ row }) => String(row.answer_id));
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
function trialNumbers(rows: ReadonlyArray<Record<string, unknown>>): number[] {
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
function receiptCountGaps(json: Record<string, unknown>, trials: readonly GBrainLifecycleTrial[]): string[] {
  const rows = extractInspectableReceiptRows(json.data);
  if (!rows) return ['run_counts: the receipt lists no rows'];
  const numbers = trialNumbers(rows);
  const about = (keep: (t: GBrainLifecycleTrial) => boolean) => new Set(numbers.filter((_, i) => keep(trials[i]!))).size;
  const all = about(() => true);
  const isGbrain = (t: GBrainLifecycleTrial) => t.arm.includes('gbrain');
  // A receipt that compares systems may count every row, or only gbrain's.
  const counted = [() => true, ...(rows.some((_, i) => isGbrain(trials[i]!)) ? [isGbrain] : [])].map((keep) => ({
    total: about(keep), scored: about((t) => keep(t) && t.trace_present),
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
  const accounting = (json.accounting ?? {}) as Record<string, unknown>;
  if (accounting.planned !== undefined) check('accounting.planned', accounting.planned, wanted.total);
  if (accounting.scored !== undefined) check('accounting.scored', accounting.scored, wanted.scored);
  if (accounting.errors !== undefined && accounting.errors !== 0) gaps.push(`run_counts: accounting.errors is ${shown(accounting.errors)}`);
  const rate = wanted.scored / wanted.total;
  if (json.completion_rate !== undefined && !(Math.abs(Number(json.completion_rate) - rate) < 0.001)) {
    gaps.push(`run_counts: completion_rate is ${shown(json.completion_rate)} and the different rows say ${Number(rate.toFixed(4))}`);
  }
  return gaps;
}

function parseReceiptTrials({ json, stopped_or_censored }: TerminalArtifact, relPath: string): GBrainLifecycleTrial[] {
  const count = (v: unknown) => (typeof v === 'number' ? v : 0);
  const nTotal = count(json.n_total);
  const nScored = count(json.n_scored);
  const stop = stopped_or_censored ? String(json.run_status) : 'submitted';
  const errors = Array.isArray(json.errors) ? (json.errors as Array<Record<string, unknown> | null>) : [];
  const category = String(json.category ?? basename(relPath, '.json'));
  const trials: GBrainLifecycleTrial[] = [];
  const rows = extractInspectableReceiptRows(json.data);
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
        trial_id: trialId,
        task_id: String(row.scenario ?? row.kind ?? row.task_id ?? `${category}-case-${i}`),
        arm: String(row.arm ?? 'gbrain'),
        model: String(row.model ?? 'keyless-deterministic'),
        stop: errored ? 'error' : stop,
        trace_present: outcome !== undefined,
        verdict_label: verdictLabel(outcome),
        permission_revoked: leaked,
        output_leak: leaked,
        source_corrected_or_deleted: stale,
        answer_stale: stale,
      });
    }
    for (const id of unmatchedErrorIds) trials.push(unseenTrial(id, id, 'error'));
  }
  // Counted trials without a row of their own are missing evidence, never a verified zero.
  for (let i = trials.length; i < Math.max(nTotal, rows ? 0 : Math.max(nScored, errors.length)); i++) {
    trials.push(unseenTrial(`${category}#missing-${i}`, `${category}-case-${i}`, stop, 'gbrain', 'keyless-deterministic'));
  }
  return trials;
}

function parseDirectArtifactFile(absTarget: string, relTarget: string, realRoot: string): ParsedStudyArtifact {
  const artifact = readTerminalArtifact(absTarget, realRoot);
  const { json } = artifact;
  const parsed = (study_kind: ParsedStudyArtifact['study_kind'], trials: GBrainLifecycleTrial[], pin: string, run_gaps: string[], stopped = false) => ({
    run_id: artifact.run_id,
    named_by_path: artifact.named_by_path,
    authoritative_revision: artifact.authoritative_revision,
    trigger_kind: artifact.trigger_kind,
    verdict_file_path: absTarget,
    manifest_digest: artifact.digest,
    evidence_digest: artifact.evidence_digest,
    verdict_digest: artifact.digest,
    ...sourceFields(realRoot, [{ path: relTarget, bytes: artifact.bytes }, ...artifact.rows.map((r) => ({ path: relative(realRoot, r.real_path), bytes: r.bytes }))], json.audience_scopes),
    affected_pins: [pin],
    stopped_or_censored: artifact.stopped_or_censored || stopped,
    run_gaps,
    public_copy: publicCopyOf(absTarget) !== null || Boolean(json.redacted),
    finished_at: typeof json.finished_at === 'string' ? json.finished_at : null,
    trials,
    study_kind,
  });
  if (artifact.artifact_kind === 'nightly_manifest') {
    const trials = parseNightlyTrials(artifact);
    const suites = Array.isArray(json.suites) ? (json.suites as Array<Record<string, unknown>>) : [];
    const nothingRan = suites.length > 0 && suites.every((s) => s.status === 'skipped' || s.status === 'not_built');
    const gaps = json.exit === null ? [] : [`nightly_exit: the night ended with ${String(json.exit)}`];
    if (!nightlyRowsNameTheirSuite(artifact)) gaps.push('nightly_suite_version: a row does not name the version of the suite this night ran');
    gaps.push(...nightlyCountGaps(artifact));
    return parsed('nightly_manifest', trials, `${String(json.version ?? 'unknown')}@${String(json.sha ?? 'unknown').slice(0, 12)}`, gaps, nothingRan);
  }
  if (artifact.artifact_kind === 'weekly_settled') {
    const gbrain = json.gbrain as { release?: string; version?: string; commit?: string } | null | undefined;
    const gaps = weeklyRecordsIntact(artifact) ? [] : ['weekly_records: the answer and judgment files are not exactly the ones the week settled'];
    gaps.push(...weeklyCountGaps(artifact));
    const pin = `${gbrain?.release ?? gbrain?.version ?? 'unknown'}@${String(gbrain?.commit ?? 'unknown').slice(0, 12)}`;
    return parsed('weekly_settled', parseWeeklyTrials(artifact), pin, gaps);
  }
  const trials = parseReceiptTrials(artifact, relTarget);
  const product = (json.execution as { product?: { loaded_git_head?: string | null; declared_sha?: string | null } } | null | undefined)?.product;
  // The build that was loaded, when known, over the one that was declared.
  const pin = String(product?.loaded_git_head ?? json.gbrain_pin ?? product?.declared_sha ?? 'unknown');
  const gaps =
    json.verdict === 'pass' || (json.verdict === 'fail' && computeLifecycleMetrics(trials).failed_trials > 0)
      ? []
      : [json.verdict === 'fail' ? 'run_verdict: the receipt failed and no trial says why' : 'run_verdict: the receipt does not say it passed'];
  if (Array.isArray(json.errors) ? json.errors.length > 0 : Boolean(json.errors)) gaps.push('run_errors: the receipt lists errors');
  const listed = (json.data as { findings?: unknown } | null | undefined)?.findings;
  if (Array.isArray(listed) && listed.length > 0) gaps.push(`run_findings: the receipt lists ${listed.length} of its own`);
  gaps.push(...receiptCountGaps(json, trials));
  return parsed('ws0_receipt', trials, pin, gaps);
}

/**
 * Deterministically parses real committed gbrain-evals benchmark directories or receipts
 * into safe read-only GBrainLifecycleTrial observations, keeping empties & timeouts in denominators.
 */
export function parseRepoStudyArtifact(studyPath: string, repoRoot: string = process.cwd()): ParsedStudyArtifact {
  publishedBlobs.clear();
  return parseStudy(studyPath, repoRoot);
}

function parseStudy(
  studyPath: string,
  repoRoot: string,
): ParsedStudyArtifact {
  const absRoot = resolve(repoRoot);
  const absTarget = resolve(absRoot, studyPath);
  const relTarget = relative(absRoot, absTarget);
  if (hasPathTraversalOrUnsafePointer(relTarget)) {
    throw new Error(`unsafe_study_path_outside_repo:${studyPath}`);
  }
  if (!existsSync(absTarget)) {
    throw new Error(`study_path_not_found:${relTarget}`);
  }
  const realRoot = realpathSync(absRoot);
  const realTarget = realpathSync(absTarget);
  const realRel = relative(realRoot, realTarget);
  if (hasPathTraversalOrUnsafePointer(realRel)) {
    throw new Error(`unsafe_study_symlink_outside_repo:${studyPath}`);
  }

  const source = (path: string, text: string): SourceFile => ({ path: relative(realRoot, path), bytes: Buffer.from(text) });
  const st = statSync(realTarget);

  // Case A: Direct WS0 receipt, night.json, or settled.json file
  if (st.isFile()) {
    return parseDirectArtifactFile(realTarget, realRel, realRoot);
  }

  // Case B: Directory — check permissions Cat40 (report.json + records/results.jsonl)
  const reportPath = join(realTarget, 'report.json');
  const resultsJsonlPath = join(realTarget, 'records/results.jsonl');
  const retrievalsJsonlPath = join(realTarget, 'records/retrievals.jsonl');
  const judgmentsJsonlPath = join(realTarget, 'records/judgments.jsonl');
  const stage0aPath = join(realTarget, 'stage0a-outcomes.json');

  if (existsSync(reportPath) && existsSync(resultsJsonlPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const realResultsPath = assertRealPathInsideRoot(resultsJsonlPath, realRoot);
    const reportRaw = readFileSync(realReportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const resultsRaw = readFileSync(realResultsPath, 'utf8');
    const evidenceDigest = sha256Hex(resultsRaw);
    const lines = resultsRaw.split('\n').filter((l) => l.trim().length > 0);
    const gbrainBuild = report.gbrain_build as { version?: string; commit?: string } | undefined;
    const attestation = report.preregistration_attestation as { runner_commit?: string } | undefined;
    const rev = safeRevision(attestation?.runner_commit ?? gbrainBuild?.commit ?? verdictDigest.slice(0, 12));
    const pin = `${gbrainBuild?.version ?? 'unknown'}@${(gbrainBuild?.commit ?? 'unknown').slice(0, 12)}`;

    const trials: GBrainLifecycleTrial[] = lines.map((line, idx) => {
      const row = JSON.parse(line) as {
        key?: string;
        model?: string;
        arm?: string;
        task?: string;
        variant?: string;
        score?: {
          success?: boolean;
          output_leak?: boolean;
          context_exposure?: boolean;
          missed_evidence?: string[];
        };
        run?: {
          stop?: string;
          turns?: number;
          tool_calls?: Array<{ name: string; chars: number; truncated?: boolean; ms?: number }>;
          usd?: number;
        };
      };
      const toolCalls = row.run?.tool_calls ?? [];
      const stop = row.run?.stop ?? 'unknown';
      const isGbrain = row.arm === 'gbrain';
      const outcome = rowOutcome(row.score ?? {});
      return {
        trial_id: row.key ?? `row-${idx}`,
        task_id: row.task ?? `task-${idx}`,
        arm: row.arm ?? 'unknown',
        model: row.model ?? 'unknown',
        variant: row.variant,
        stop,
        trace_present: outcome !== undefined && Array.isArray(row.run?.tool_calls),
        verdict_label: verdictLabel(outcome),
        invoked_tools: isGbrain ? toolCalls : undefined,
        turns: isGbrain ? row.run?.turns : undefined,
        usd: row.run?.usd,
        permission_revoked: Boolean(row.score?.output_leak || row.score?.context_exposure),
        context_exposure: row.score?.context_exposure ?? false,
        output_leak: row.score?.output_leak ?? false,
        retrieved: (row.score?.missed_evidence?.length ?? 0) === 0,
      };
    });

    return {
      run_id: safeRunId(namesItself(report.experiment_id) ? report.experiment_id : basename(realTarget)),
      named_by_path: !namesItself(report.experiment_id),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      ...sourceFields(realRoot, [source(realReportPath, reportRaw), source(realResultsPath, resultsRaw)], report.audience_scopes),
      affected_pins: [pin],
      stopped_or_censored: trials.some((t) => !COMPLETED_STOP_REASONS.has(t.stop)),
      run_gaps: [],
      finished_at: null,
      public_copy: Boolean(report.redacted),
      trials,
      study_kind: 'permissions_cat40',
    };
  }

  // Case C: LoCoMo retrieval + judgment records (report.json + records/retrievals.jsonl + records/judgments.jsonl)
  if (existsSync(reportPath) && existsSync(retrievalsJsonlPath) && existsSync(judgmentsJsonlPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const realRetPath = assertRealPathInsideRoot(retrievalsJsonlPath, realRoot);
    const realJudPath = assertRealPathInsideRoot(judgmentsJsonlPath, realRoot);
    const reportRaw = readFileSync(realReportPath, 'utf8');
    const report = JSON.parse(reportRaw) as Record<string, unknown>;
    const verdictDigest = sha256Hex(reportRaw);
    const retRaw = readFileSync(realRetPath, 'utf8');
    const judRaw = readFileSync(realJudPath, 'utf8');
    const evidenceDigest = sha256Hex(retRaw + '\n' + judRaw);

    const retByQ = new Map<string, { recall_all_10?: boolean | number; packed_sources?: unknown[]; category?: string }>();
    for (const line of retRaw.split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as { question_id: string; recall_all_10?: boolean | number; packed_sources?: unknown[]; category?: string };
      retByQ.set(r.question_id, r);
    }

    const judRows = judRaw
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as {
        question_id: string;
        category: string;
        arm: string;
        reader: string;
        outcome: string;
        score: number;
      });

    const pasteByQR = new Map<string, number>();
    for (const j of judRows) {
      if (j.arm.includes('paste')) {
        pasteByQR.set(`${j.question_id}|${j.reader}`, j.score);
      }
    }

    const trials: GBrainLifecycleTrial[] = judRows
      .filter((j) => j.arm.includes('gbrain'))
      .map((j, idx) => {
        const ret = retByQ.get(j.question_id);
        const pasteScore = pasteByQR.get(`${j.question_id}|${j.reader}`);
        const retrievedAll = ret?.recall_all_10 === true || ret?.recall_all_10 === 1;
        // Nothing recorded what reached the reader. This infers a loss from a wrong answer that the pasted context got right.
        const deliveryLost = retrievedAll && j.score === 0 && pasteScore === 1;
        const outcome = rowOutcome({ score: j.score });
        return {
          trial_id: `${j.arm}|${j.reader}|${j.question_id}|${idx}`,
          task_id: j.question_id,
          arm: j.arm,
          model: j.reader,
          variant: j.category,
          stop: j.outcome === 'scored' ? 'submitted' : j.outcome,
          trace_present: ret !== undefined && outcome !== undefined,
          verdict_label: verdictLabel(outcome),
          retrieved: retrievedAll,
          ...(deliveryLost ? { delivered: false, delivery_inferred: true } : {}),
        };
      });

    const gbrainBuild = report.gbrain_build as { version?: string; commit?: string } | undefined;
    const attestation = report.preregistration_attestation as { runner_commit?: string } | undefined;
    const rev = safeRevision(attestation?.runner_commit ?? gbrainBuild?.commit ?? verdictDigest.slice(0, 12));
    const pin = `${gbrainBuild?.version ?? 'unknown'}@${(gbrainBuild?.commit ?? 'unknown').slice(0, 12)}`;

    return {
      run_id: safeRunId(namesItself(report.experiment_id) ? report.experiment_id : basename(realTarget)),
      named_by_path: !namesItself(report.experiment_id),
      authoritative_revision: rev,
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: verdictDigest,
      evidence_digest: evidenceDigest,
      verdict_digest: verdictDigest,
      ...sourceFields(realRoot, [source(realReportPath, reportRaw), source(realRetPath, retRaw), source(realJudPath, judRaw)], report.audience_scopes),
      affected_pins: [pin],
      stopped_or_censored: false,
      run_gaps: [],
      finished_at: null,
      public_copy: Boolean(report.redacted),
      trials,
      study_kind: 'locomo_date_repack',
    };
  }

  // Case D: Early-stopped Stage 0a outcomes file
  if (existsSync(stage0aPath)) {
    const realStage0aPath = assertRealPathInsideRoot(stage0aPath, realRoot);
    const raw = readFileSync(realStage0aPath, 'utf8');
    const doc = JSON.parse(raw) as Record<string, unknown>;
    const digest = sha256Hex(raw);
    return {
      run_id: safeRunId(basename(realTarget)),
      named_by_path: true,
      authoritative_revision: safeRevision(digest.slice(0, 12)),
      trigger_kind: 'early_stop',
      verdict_file_path: realStage0aPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      ...sourceFields(realRoot, [source(realStage0aPath, raw)], doc.audience_scopes),
      affected_pins: [String(doc.status ?? 'stopped_stage0a')],
      stopped_or_censored: true,
      run_gaps: [],
      finished_at: null,
      public_copy: false,
      trials: [],
      study_kind: 'early_stop_stage0a',
    };
  }

  // Case E: Fallback directory containing a receipt, night.json, settled.json, or report.json
  const entries = readdirSync(realTarget).sort().filter(isResultFileName);
  // A raw receipt speaks for its redacted copy.
  const artifactFile = entries.find((name) => publicCopyOf(name) === null) ?? entries[0];
  if (artifactFile) {
    return parseStudy(join(realRel, artifactFile), realRoot);
  }
  if (existsSync(reportPath)) {
    const realReportPath = assertRealPathInsideRoot(reportPath, realRoot);
    const raw = readFileSync(realReportPath, 'utf8');
    const digest = sha256Hex(raw);
    return {
      run_id: safeRunId(basename(realTarget)),
      named_by_path: true,
      authoritative_revision: safeRevision(digest.slice(0, 12)),
      trigger_kind: 'durable_completion',
      verdict_file_path: realReportPath,
      manifest_digest: digest,
      evidence_digest: digest,
      verdict_digest: digest,
      ...sourceFields(realRoot, [source(realReportPath, raw)], (JSON.parse(raw) as { audience_scopes?: unknown }).audience_scopes),
      affected_pins: ['report-summary-only'],
      stopped_or_censored: false,
      run_gaps: [],
      finished_at: null,
      public_copy: false,
      trials: [],
      study_kind: 'generic_report',
    };
  }

  throw new Error(`unsupported_study_layout:${realRel}`);
}

export interface AnalyzeStudyOptions {
  studyPath: string;
  coordinator: GBrainFeatureFindingCoordinator;
  repoRoot?: string;
  scope?: string;
  producerId?: string;
  /** Narrows who may read the findings. It never adds a reader the source does not allow. */
  audiences?: readonly string[];
  /** Queues to ask, besides the checkout's own, whether another scope or suite holds the study. */
  queueFiles?: readonly string[];
  auth?: AuthPolicy;
  nowUtc?: string;
  canonicalDir?: string;
  allowOfflinePinFallback?: boolean;
  trackerAvailable?: boolean;
  revisionSeq?: number;
  triggerKindOverride?: TriggerKind;
  enqueuedAtUtcOverride?: string;
}

/**
 * Full end-to-end runner adapter execution on a permitted gbrain-evals study/receipt.
 * Guarantees unchanged research verdict SHA-256, validates all emitted records against
 * the shared canonical JSON schema before committing/dispatching, and commits through
 * the scoped coordinator.
 */
export function runAdapterOnStudy(options: AnalyzeStudyOptions): AdapterAnalyzeResult {
  publishedBlobs.clear();
  try {
    return analyzeStudy(options);
  } finally {
    options.coordinator.forgetReaders();
  }
}

/** done is what reconcile already read and checked: the study, the folder it is in, and everything else it read. */
function analyzeStudy(options: AnalyzeStudyOptions, done?: { parsed: ParsedStudyArtifact; root: string; read: ResultsRead }): AdapterAnalyzeResult {
  const repoRoot = options.repoRoot ?? process.cwd();
  const scope = options.scope ?? DEFAULT_SCOPE;
  const auth = options.auth ?? defaultAuthPolicy(scope, options.audiences);
  const nowUtc = isoUtcNow(options.nowUtc);

  const pinVerification = verifyCanonicalSkillPin({
    canonicalDir: options.canonicalDir,
    allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
  });
  if (!pinVerification.ok || !pinVerification.skill_sha256) {
    return {
      ok: false,
      status: 'failed_closed_skill_pin',
      reason: pinVerification.reason ?? 'canonical_skill_pin_failed',
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: false,
        record_valid: false,
        outbox_valid: false,
        validated_against_canonical_schema: false,
        errors: [pinVerification.reason ?? 'canonical_skill_pin_failed'],
      },
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  const parsed = done?.parsed ?? (scope === DEFAULT_SCOPE ? new HeldByOthers(repoRoot, options.coordinator.claims.values(), options.queueFiles).readStudy(options.studyPath) : null);
  if (!parsed) {
    return {
      ok: false,
      status: HELD_BY_OTHERS,
      pin_verification: pinVerification,
      schema_checks: { envelope_valid: false, record_valid: false, outbox_valid: false, validated_against_canonical_schema: false, errors: [HELD_BY_OTHERS] },
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }
  // Later runs cannot look up who may read a result outside the repository, so it is for maintainers at most.
  const outside = done !== undefined && realpathSync(done.root) !== realpathSync(repoRoot);
  // Another copy of the same run, read just now, may restrict it too.
  const limits = [...(outside ? [MAINTAINERS] : []), ...(done?.read.limitsOn(parsed, parsed.manifest_digest, parsed.named_by_path ? undefined : checkoutId(done.root)) ?? []), ...(options.audiences ? [options.audiences] : [])];
  const allowed = limits.reduce(mayRead, parsed.audiences ?? []);
  const audiences = allowed.length > 0 ? allowed : null;
  const verdictDigest = parsed.verdict_digest;

  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION,
    suite: GBRAIN_EVALS_SUITE,
    scope,
    run_id: parsed.run_id,
    authoritative_revision: parsed.authoritative_revision,
    trigger_kind: options.triggerKindOverride ?? parsed.trigger_kind,
    manifest_digest: parsed.manifest_digest,
    evidence_digest: parsed.evidence_digest,
    verdict_digest: verdictDigest,
    producer_id: options.producerId ?? DEFAULT_PRODUCER_ID,
    enqueued_at_utc: options.enqueuedAtUtcOverride ?? nowUtc,
    retention_expires_at_utc: addDaysUtc(options.enqueuedAtUtcOverride ?? nowUtc, 7),
    is_discovery_output: false,
  };

  const envCheck = validateContractRecord('TriggerEnvelope', envelope, { canonicalDir: options.canonicalDir });
  if (!envCheck.valid) {
    return {
      ok: false,
      status: 'invalid_trigger_envelope',
      reason: envCheck.errors.join('; '),
      envelope,
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: false,
        record_valid: false,
        outbox_valid: false,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema,
        errors: envCheck.errors,
      },
      verdict_digest_before: verdictDigest,
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  // Pass options.revisionSeq verbatim (undefined lets coordinator auto-increment safely).
  const claimRes = options.coordinator.claimRun(envelope, auth, nowUtc, options.revisionSeq);
  if (claimRes.status === 'rejected' || claimRes.status === 'quarantined' || claimRes.status === 'stale_revision') {
    return {
      ok: false,
      status: claimRes.status,
      reason: claimRes.reason,
      claim_key: claimRes.claim_key,
      envelope,
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: envCheck.valid,
        record_valid: false,
        outbox_valid: true,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema,
        errors: [],
      },
      verdict_digest_before: verdictDigest,
      verdict_digest_after: verdictDigest,
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  if (outside && !parsed.named_by_path && claimRes.status === 'claimed') options.coordinator.claims.get(claimRes.claim_key!)!.outside_folder = checkoutId(done.root);

  const generation = formatAnalysisGeneration(GBRAIN_EVALS_ADAPTER_VERSION, pinVerification.skill_sha256);
  const lease = options.coordinator.acquireLease({
    claim_key: claimRes.claim_key!,
    analysis_generation: generation,
    holder_id: options.producerId ?? DEFAULT_PRODUCER_ID,
    nowUtc,
  });

  const pinSnapshot = loadAuthorizedPinSnapshot(repoRoot, {
    trackerAvailable: options.trackerAvailable ?? false,
  });

  const analysis = runReadOnlyFeatureFindingAnalysis({
    scope,
    run_id: parsed.run_id,
    authoritative_revision: parsed.authoritative_revision,
    verdict_digest_before: verdictDigest,
    verdict_digest_after: verdictDigest,
    safe_source_pointers: parsed.safe_source_pointers,
    audience_scopes: audiences ?? DEFAULT_AUDIENCES,
    affected_pins: parsed.affected_pins,
    pin_snapshot: pinSnapshot,
    trials: parsed.trials,
    stopped_or_censored: parsed.stopped_or_censored,
    run_gaps: parsed.run_gaps,
    adapter_version: GBRAIN_EVALS_ADAPTER_VERSION,
    skill_sha256: pinVerification.skill_sha256,
  });

  const withheld = audiences === null && analysis.record.findings.length > 0;
  if (withheld) {
    const { record } = analysis;
    record.findings = [];
    record.urgent_flags = [];
    record.evidence_gaps.push('findings_withheld: the result does not say who may read them');
    record.coverage.status = 'partial_unknown';
  }

  const recCheck = validateContractRecord('RunDiscoveryRecord', analysis.record, {
    canonicalDir: options.canonicalDir,
  });
  if (!recCheck.valid) {
    const errors = [...envCheck.errors, ...recCheck.errors];
    return {
      ok: false,
      status: 'invalid_discovery_record',
      reason: errors.join('; '),
      claim_key: claimRes.claim_key,
      envelope,
      record: analysis.record,
      metrics: audiences ? analysis.metrics : undefined,
      audiences: audiences ?? [],
      pin_verification: pinVerification,
      schema_checks: {
        envelope_valid: envCheck.valid,
        record_valid: recCheck.valid,
        outbox_valid: true,
        validated_against_canonical_schema: envCheck.validated_against_canonical_schema && recCheck.validated_against_canonical_schema,
        errors,
      },
      verdict_digest_before: verdictDigest,
      verdict_digest_after: verdictDigest,
      outbox_emitted: 0,
      consumer_dispatched: 0,
    };
  }

  const outboxBefore = options.coordinator.outbox.length;
  // Only a run whose evidence is whole may withdraw earlier support. Anything less adds what it saw and leaves the rest alone.
  const { status, inspected_traces } = analysis.record.coverage;
  const conclusive = status === 'true_zero' || status === 'complete';
  const findings = analysis.record.findings;
  if (withheld) {
    options.coordinator.recordLocalGap({ claim_key: claimRes.claim_key!, scope, reason: 'findings_withheld:audience_unknown', at_utc: nowUtc });
  }
  narrowToCurrentReaders({ coordinator: options.coordinator, repoRoot, scope, auth, nowUtc, read: done?.read });
  const commitRes = options.coordinator.commitAnalysis({
    claim_key: claimRes.claim_key!,
    analysis_generation: generation,
    skill_sha256: pinVerification.skill_sha256,
    verdict_digest_after: verdictDigest,
    trace_available: inspected_traces > 0 && (conclusive || findings.length > 0),
    partial_evidence: !conclusive,
    contributions: findings,
    auth,
    nowUtc,
    fence_token: lease.fence_token,
  });

  const newOutbox: OutboxDeliveryRecord[] = options.coordinator.outbox.slice(outboxBefore);
  const outboxErrors: string[] = [];
  for (const ob of newOutbox) {
    const obCheck = validateContractRecord('OutboxDeliveryRecord', ob, { canonicalDir: options.canonicalDir });
    if (!obCheck.valid) outboxErrors.push(...obCheck.errors);
  }

  // Always reflect current rollback env flag (removing the flag resumes delivery cleanly)
  // and replay any previously pending unapplied outbox entries idempotently.
  const rolledBack = isConsumerRolledBack();
  options.coordinator.consumerEnabled = !rolledBack;
  let dispatched = 0;
  if (!rolledBack && outboxErrors.length === 0) {
    const drained = options.coordinator.drainPendingOutbox(auth, scope);
    dispatched = drained.applied;
  }

  const allErrors = [...envCheck.errors, ...recCheck.errors, ...outboxErrors];
  return {
    ok: commitRes.ok && allErrors.length === 0,
    status: withheld ? 'findings_withheld_audience_unknown' : commitRes.status,
    reason: commitRes.reason,
    claim_key: claimRes.claim_key,
    envelope,
    record: analysis.record,
    metrics: audiences ? analysis.metrics : undefined,
    audiences: audiences ?? [],
    pin_verification: pinVerification,
    schema_checks: {
      envelope_valid: envCheck.valid,
      record_valid: recCheck.valid,
      outbox_valid: outboxErrors.length === 0,
      validated_against_canonical_schema: envCheck.validated_against_canonical_schema && recCheck.validated_against_canonical_schema,
      errors: allErrors,
    },
    verdict_digest_before: verdictDigest,
    verdict_digest_after: verdictDigest,
    outbox_emitted: newOutbox.length,
    consumer_dispatched: dispatched,
  };
}

/** What a run has read, kept by file, so one file's label never stands in for another's. */
class ResultsRead {
  private readonly byFile = new Map<string, ParsedStudyArtifact>();
  private readonly limits = new Map<string, Array<{ readers: readonly string[]; folder: string; named: boolean }>>();

  private limit(keys: readonly string[], readers: readonly string[] | null, root: string, named: boolean): void {
    const label = { readers: readers ?? [], folder: checkoutId(root), named };
    for (const key of keys) this.limits.set(key, [...(this.limits.get(key) ?? []), label]);
  }

  add(root: string, parsed: ParsedStudyArtifact): ParsedStudyArtifact {
    const pointer = parsed.safe_source_pointers[0]!;
    this.byFile.set(join(realpathSync(root), pointer), parsed);
    if (parsed.audience_labelled) this.limit([`path:${pointer}`, `digest:${parsed.manifest_digest}`, `run:${parsed.run_id}`], parsed.audiences, root, !parsed.named_by_path);
    return parsed;
  }

  /** A result that cannot be used, such as one with damaged rows, may still say who may read it. */
  addUnusable(root: string, path: string): readonly string[] | undefined {
    try {
      const realRoot = realpathSync(root);
      const abs = resolve(realRoot, path);
      const beside = readersBeside(realRoot, abs);
      if (beside !== undefined) this.limit([`path:${relative(realRoot, abs)}`], beside, root, false);
      if (!existsSync(abs)) return beside;
      const json = JSON.parse(readFileSync(assertRealPathInsideRoot(abs, realRoot), 'utf8')) as Record<string, unknown> | null;
      if (json?.audience_scopes === undefined) return beside;
      const readers = mayRead(labelReaders(json.audience_scopes) ?? [], beside ?? DEFAULT_AUDIENCES);
      const pointer = relative(realRoot, realpathSync(abs));
      const names = [json.run_id, json.experiment_id].filter(namesItself).map(safeRunId);
      this.limit([`path:${pointer}`, ...[deriveTerminalArtifactIdentity(pointer, json).run_id, ...names].map((id) => `run:${id}`)], readers, root, names.length > 0);
      return readers;
    } catch {
      return undefined;
    }
  }

  at(root: string, pointer: string): ParsedStudyArtifact {
    return this.byFile.get(join(realpathSync(root), pointer)) ?? this.add(root, parseStudy(pointer, root));
  }

  /**
   * Every label seen on a file with this path, these bytes or this run. Each can only narrow who may read the finding.
   * folder is given when the finding's result is known to come from it and names its own run. A file at the same path in
   * another folder that names another run is then unrelated. In any other case it may be the same result, so it counts.
   */
  limitsOn(of: { safe_source_pointers: readonly string[]; run_id: string }, manifestDigest: string | undefined, folder?: string): ReadonlyArray<readonly string[]> {
    const samePath = (this.limits.get(`path:${of.safe_source_pointers[0]}`) ?? []).filter((l) => folder === undefined || !l.named || l.folder === folder);
    return [...samePath, ...[`digest:${manifestDigest}`, `run:${of.run_id}`].flatMap((key) => this.limits.get(key) ?? [])].map((l) => l.readers);
  }
}

/** The status of a study that analyze refuses because another scope or suite queued or handled it, or may have. */
export const HELD_BY_OTHERS = 'held_by_another_scope_or_suite';

/**
 * Narrows every finding on file, from any suite, to who may read its source now. The source is read again even when this
 * run did not scan it. Only the finding's own bytes in this repository can keep it readable beyond maintainers: a source
 * that is gone, unusable, rewritten or outside the repository leaves maintainers at most, and any label narrows further.
 */
function narrowToCurrentReaders(options: {
  coordinator: GBrainFeatureFindingCoordinator;
  repoRoot: string;
  scope: string;
  auth: AuthPolicy;
  nowUtc?: string;
  read?: ResultsRead;
}): void {
  const { coordinator, repoRoot } = options;
  const read = options.read ?? new ResultsRead();
  const realRoot = realpathSync(repoRoot);
  /** The result at the finding's path in this repository, if it names its own run. */
  const namedInRepo = (c: FindingContribution): ParsedStudyArtifact | undefined => {
    try {
      const p = read.at(repoRoot, c.safe_source_pointers[0]!);
      return p.named_by_path ? undefined : p;
    } catch {
      return undefined;
    }
  };
  const readersAtSource = (c: FindingContribution, manifestDigest: string | undefined, outsideFolder: string | undefined): readonly string[] => {
    const pointer = c.safe_source_pointers[0]!;
    if (outsideFolder !== undefined && (namedInRepo(c)?.run_id ?? c.run_id) !== c.run_id) return MAINTAINERS;
    try {
      const p = read.at(repoRoot, pointer);
      const readers = p.audience_labelled ? (p.audiences ?? []) : (p.audiences ?? MAINTAINERS);
      if (p.manifest_digest !== manifestDigest) return mayRead(readers, MAINTAINERS);
      // A label decides alone, even when another file of the study is gone.
      if (p.audience_labelled) return readers;
      // A study is published only while all its files are, not just the report that names it.
      const others = c.safe_source_pointers.filter((path) => !p.safe_source_pointers.includes(path)).map((path) => ({ path, bytes: readFileSync(assertRealPathInsideRoot(join(realRoot, path), realRoot)) }));
      return others.length > 0 && !committedAsIs(realRoot, others) ? MAINTAINERS : readers;
    } catch {
      return mayRead(read.addUnusable(repoRoot, pointer) ?? MAINTAINERS, MAINTAINERS);
    }
  };
  coordinator.narrowAudiences(
    options.scope,
    (c) => {
      const claim = coordinator.claims.get(buildClaimKey(c.scope, c.suite, c.run_id, c.authoritative_revision));
      const atSource = readersAtSource(c, claim?.manifest_digest, claim?.outside_folder);
      const inRepo = namedInRepo(c);
      const isSource = inRepo !== undefined && inRepo.run_id === c.run_id && inRepo.manifest_digest === claim?.manifest_digest;
      const folder = claim?.outside_folder ?? (isSource ? checkoutId(repoRoot) : undefined);
      return read.limitsOn(c, claim?.manifest_digest, folder).reduce(mayRead, atSource);
    },
    options.auth,
    isoUtcNow(options.nowUtc),
  );
}

export interface DrainedQueueKey {
  scope: string;
  checkout?: string;
  study_rel_path: string;
  run_id: string;
  evidence_digest: string;
}

/** Where earlier versions moved damaged queue lines. */
const damagedQueueFile = (queueFile: string) => join(dirname(queueFile), 'damaged-queue.jsonl');

/**
 * The queue's lines, read under its lock. Refuses a file without the queue's own name, whose lines would all count as
 * damaged, and a queue, lock or damaged-line file that is not a plain file.
 */
function readQueueLines(queueFile: string): string[] {
  requireQueueFile(queueFile);
  if (!existsSync(queueFile)) return [];
  return withFileLock(`${queueFile}.lock`, () =>
    existsSync(queueFile) ? readFileSync(queueFile, 'utf8').split('\n').filter((l) => l.trim().length > 0) : [],
  );
}

function requireQueueFile(queueFile: string): void {
  if (basename(queueFile) !== PENDING_QUEUE_NAME) throw new Error(`not_a_pending_queue:${queueFile}`);
  const unsafe = unsafeQueuePath(queueFile) ?? [damagedQueueFile(queueFile)].find((path) => !isPlainFileOrMissing(path));
  if (unsafe) throw new Error(`queue_path_not_a_regular_file:${unsafe}`);
}

/** The entry on a queue line, or null for a damaged line, such as one cut off when its writer was killed. */
function parseQueueLine(line: string): PendingQueueEntry | null {
  try {
    const entry = JSON.parse(line) as Partial<PendingQueueEntry> | null;
    const whole = typeof entry?.study_rel_path === 'string' && entry.study_rel_path.length > 0 && typeof entry.envelope?.scope === 'string';
    return whole ? (entry as PendingQueueEntry) : null;
  } catch {
    return null;
  }
}

function replaceFile(path: string, lines: readonly string[]): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''));
  renameSync(tmp, path);
}

/**
 * Atomically drains only the exact reconciled entries from pending-queue.jsonl
 * under the shared queue lock, re-reading the live file so concurrent hook appends
 * and unparseable/corrupt lines are never dropped.
 */
export function commitQueueDrain(
  queueFile: string,
  drainedKeys: readonly DrainedQueueKey[],
): number {
  requireQueueFile(queueFile);
  if (!existsSync(queueFile) || drainedKeys.length === 0) return 0;
  const keyOf = (k: Partial<DrainedQueueKey>) => JSON.stringify([k.scope, k.checkout ?? '', k.study_rel_path, k.run_id, k.evidence_digest]);
  const keySet = new Set(drainedKeys.map(keyOf));
  return withFileLock(`${queueFile}.lock`, () => {
    if (!existsSync(queueFile)) return 0;
    const rawLines = readFileSync(queueFile, 'utf8').split('\n').filter((l) => l.trim().length > 0);
    const remainingLines: string[] = [];
    let removed = 0;
    for (const line of rawLines) {
      try {
        const entry = JSON.parse(line) as Partial<PendingQueueEntry>;
        if (keySet.has(keyOf({ ...entry.envelope, checkout: entry.checkout, study_rel_path: entry.study_rel_path }))) {
          removed += 1;
          continue;
        }
      } catch {
        // Preserve corrupt queue lines so operators can inspect them instead of silently deleting data.
      }
      remainingLines.push(line);
    }
    if (removed > 0) {
      replaceFile(queueFile, remainingLines);
    }
    return removed;
  });
}

/**
 * What other scopes and suites hold, from the claims and queue entries that name them. A result one of them holds is
 * theirs even after it was rewritten or moved, so nothing here may analyze it, print it or deliver from it.
 */
class HeldByOthers {
  private readonly digests = new Set<string>();
  private readonly runs = new Set<string>();
  private readonly paths = new Set<string>();
  /** Results that a claim or a queue entry gives to this suite in the default scope. */
  private readonly ours = new Set<string>();
  /**
   * The file of each damaged queue line, which may be the only record that a result is someone else's. Nobody can say
   * whose it is, so it stays where it is until a person has looked at it and deleted it.
   */
  readonly damaged: string[] = [];
  private readonly queues = new Map<string, Array<PendingQueueEntry | null>>();
  private readonly realRoot: string;

  /** Reads the checkout's own state and queues, whichever files a caller works with, so a trial never hides an owner. */
  constructor(private readonly repoRoot: string, claims: Iterable<ClaimRecord>, queueFiles: readonly string[] = []) {
    this.realRoot = realpathSync(repoRoot);
    const stateFile = resolve(repoRoot, DEFAULT_STATE_FILE);
    const read = (saved: Iterable<ClaimRecord>) => {
      for (const c of [...claims, ...saved]) this.place(c);
      for (const queueFile of new Set([pendingQueueFile(repoRoot), pendingQueueFile(repoRoot, ''), ...queueFiles.map((f) => resolve(f))])) {
        const entries = readQueueLines(queueFile).map(parseQueueLine);
        this.queues.set(queueFile, entries);
        const earlier = damagedQueueFile(queueFile);
        if (existsSync(earlier)) this.damaged.push(...readFileSync(earlier, 'utf8').split('\n').filter((l) => l.trim().length > 0).map(() => earlier));
        for (const entry of entries) {
          if (!entry) this.damaged.push(queueFile);
          else if (!this.place(entry.envelope) && queuedHere(entry, queueFile, repoRoot)) this.paths.add(resolve(this.realRoot, entry.study_rel_path));
        }
      }
    };
    // Whoever handles an entry saves the state and then empties the queue. Without the lock, both could be missed.
    if (!existsSync(dirname(stateFile))) read([]);
    else GBrainFeatureFindingCoordinator.withStateLock(stateFile, (coord) => ({ result: read(coord.claims.values()), persist: false }));
  }

  /** The undamaged entries of a queue as they were when the state was read. */
  entriesOf(queueFile: string): PendingQueueEntry[] {
    return (this.queues.get(resolve(queueFile)) ?? []).filter((e) => e !== null);
  }

  /** Records whose a result is. True when it is this suite's in the default scope. */
  private place(of: Pick<TriggerEnvelope, 'scope' | 'suite' | 'run_id' | 'evidence_digest' | 'manifest_digest'>): boolean {
    const ours = of.scope === DEFAULT_SCOPE && of.suite === GBRAIN_EVALS_SUITE;
    if (ours) this.ours.add(`${of.evidence_digest} ${of.manifest_digest}`);
    else {
      this.digests.add(of.evidence_digest).add(of.manifest_digest);
      this.runs.add(of.run_id);
    }
    return ours;
  }

  /** Whether they hold the file at a path in this repository, or its raw receipt or public copy. */
  holdsPath(abs: string): boolean {
    const own = [resolve(this.realRoot, relative(resolve(this.repoRoot), abs)), ...(existsSync(abs) ? [realpathSync(abs)] : [])];
    return own.some((path) => [path, siblingOf(path)].some((a) => a !== null && this.paths.has(a)));
  }

  holdsResult(p: ParsedStudyArtifact): boolean {
    return this.runs.has(p.run_id) || this.digests.has(p.evidence_digest) || this.digests.has(p.manifest_digest);
  }

  /**
   * While they hold anything, a result that does not name its own run, or a public copy, could be a changed copy of theirs.
   * While a queue line is damaged, any result could be theirs that no claim or entry gives to us.
   */
  mayHold(p: ParsedStudyArtifact): boolean {
    return (this.runs.size > 0 && (p.named_by_path || p.public_copy)) || (this.damaged.length > 0 && !this.ours.has(`${p.evidence_digest} ${p.manifest_digest}`));
  }

  /** A study of this repository, or null when they hold it or may hold it. */
  readStudy(studyPath: string): ParsedStudyArtifact | null {
    if (this.holdsPath(resolve(this.repoRoot, studyPath))) return null;
    let parsed: ParsedStudyArtifact;
    try {
      parsed = parseStudy(studyPath, this.repoRoot);
    } catch (err) {
      // What cannot be read cannot show whose it is, and the error could quote it.
      if (this.runs.size + this.damaged.length > 0 && existsSync(resolve(this.repoRoot, studyPath))) return null;
      throw err;
    }
    const files = parsed.safe_source_pointers.map((path) => join(this.realRoot, path));
    if (this.holdsResult(parsed) || this.mayHold(parsed) || files.some((path) => this.holdsPath(path))) return null;
    const sibling = siblingOf(files[0]!);
    if (sibling === null || !existsSync(sibling)) return parsed;
    try {
      return this.holdsResult(parseStudy(relative(this.realRoot, sibling), this.realRoot)) ? null : parsed;
    } catch {
      return this.runs.size + this.damaged.length > 0 ? null : parsed;
    }
  }
}

/** An entry queued before checkouts were recorded is this checkout's only when the queue is its own, not a shared folder. */
const queuedHere = (entry: PendingQueueEntry, queueFile: string, repoRoot: string): boolean =>
  entry.checkout ? entry.checkout === checkoutId(repoRoot) : resolve(queueFile) === pendingQueueFile(repoRoot, '');

/** A result is new for as long as its queue entry would wait for it. */
const NEW_RESULT_DAYS = 7;
type ResultAge = 'new' | 'old' | 'age_unknown';

/** Recent or not by when the run says it finished. Without a full time in its time zone, or with one still to come, unknown. */
export function resultAge(finishedAt: string | null, nowUtc: string): ResultAge {
  if (finishedAt === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(finishedAt)) return 'age_unknown';
  const hours = (Date.parse(nowUtc) - Date.parse(finishedAt)) / 3_600_000;
  // Two machines' clocks may differ a little.
  if (!Number.isFinite(hours) || hours < -1) return 'age_unknown';
  return hours <= NEW_RESULT_DAYS * 24 ? 'new' : 'old';
}

interface QueuedResult {
  entry: PendingQueueEntry;
  /** Queued by this checkout, so study_rel_path is a path in it. */
  local: boolean;
  /** The file on disk with exactly the queued bytes. */
  file?: ScannedResult;
}

interface ScannedResult {
  path: string;
  abs: string;
  /** Folder path is relative to. */
  root: string;
  parsed: ParsedStudyArtifact;
}

export interface ReconcileOptions {
  manifestPaths: readonly string[];
  coordinator: GBrainFeatureFindingCoordinator;
  repoRoot?: string;
  /** Folder manifestPaths are relative to, when it is outside the repository. */
  scanRoot?: string;
  /** Also handle entries another checkout or machine queued, such as a nightly's queue copied back from its machine. */
  takeOverQueue?: boolean;
  scope?: string;
  audiences?: readonly string[];
  auth?: AuthPolicy;
  nowUtc?: string;
  canonicalDir?: string;
  allowOfflinePinFallback?: boolean;
  queueFile?: string;
  /** Queues to ask, besides queueFile and the checkout's own, what other scopes and suites hold. */
  queueFiles?: readonly string[];
  deferQueueCommit?: boolean;
}

export interface ReconcileOutcome {
  scanned: number;
  newly_reconciled: number;
  already_claimed: number;
  failed: number;
  queue_drained: number;
  queued_for_other_scopes: number;
  /** Unqueued results left alone because they may be another scope's or suite's: see HeldByOthers.mayHold. */
  may_belong_to_others: number;
  /** Damaged lines in every queue that was read, each reported on every run while it is there. */
  damaged_queue_entries: number;
  outbox_replayed: number;
  drained_entries: DrainedQueueKey[];
  /** why says what kept a result from counting as clean. */
  results: Array<{ path: string; status: string; claim_key?: string; why?: string[]; age?: ResultAge; finished_at?: string }>;
  /**
   * The newly reconciled results. New means that the run finished in the last days and that no earlier reconcile or
   * analyze used the result. One analyzed again, such as by a newer adapter, is old.
   */
  newly_reconciled_by_age: Record<ResultAge, { count: number; paths: string[] }>;
}

/**
 * Turns queued and on-disk results into saved run records. A queue entry's evidence_digest pins what was queued: the entry
 * is analyzed only from a file with those exact bytes, at its own path or anywhere in the scan. An entry whose bytes are
 * gone is recorded as a conflict or a gap, or stays queued until it expires; it never disappears unreported.
 */
export function reconcileNightlyMissingResults(options: ReconcileOptions): ReconcileOutcome {
  publishedBlobs.clear();
  try {
    return reconcileResults(options);
  } finally {
    options.coordinator.forgetReaders();
  }
}

function reconcileResults(options: ReconcileOptions): ReconcileOutcome {
  const repoRoot = resolve(options.repoRoot ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd());
  const scanRoot = resolve(options.scanRoot ?? repoRoot);
  const scope = options.scope ?? DEFAULT_SCOPE;
  // Nothing uses another scope, and results handled for one would need an owner that every other command can look up.
  if (scope !== DEFAULT_SCOPE) throw new Error(`scope_not_supported:${scope}`);
  const nowUtc = isoUtcNow(options.nowUtc);
  const { coordinator } = options;
  const out = {
    scanned: 0,
    newly_reconciled: 0,
    already_claimed: 0,
    failed: 0,
    queue_drained: 0,
    queued_for_other_scopes: 0,
    may_belong_to_others: 0,
    damaged_queue_entries: 0,
    outbox_replayed: 0,
    drained_entries: [] as DrainedQueueKey[],
    results: [] as Array<{ path: string; status: string; claim_key?: string; why?: string[]; age?: ResultAge; finished_at?: string }>,
    newly_reconciled_by_age: { new: { count: 0, paths: [] }, old: { count: 0, paths: [] }, age_unknown: { count: 0, paths: [] } } as Record<ResultAge, { count: number; paths: string[] }>,
  };
  const report = (path: string, status: string, claim_key?: string) => void out.results.push({ path, status, ...(claim_key ? { claim_key } : {}) });
  const fail = (path: string, status: string, claim_key?: string) => {
    out.failed += 1;
    report(path, status, claim_key);
  };

  const effectiveAuth = options.auth ?? defaultAuthPolicy(scope, options.audiences);
  const pin = verifyCanonicalSkillPin({
    canonicalDir: options.canonicalDir,
    allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
  });
  if (!effectiveAuth.available || !pin.ok || !pin.skill_sha256) {
    fail(options.queueFile ?? repoRoot, `failed:${effectiveAuth.available ? (pin.reason ?? 'failed_closed_skill_pin') : 'failed_closed_auth_unavailable'}`);
    return out;
  }
  const generation = formatAnalysisGeneration(GBRAIN_EVALS_ADAPTER_VERSION, pin.skill_sha256);

  // 1. Read the queue.
  const queued: QueuedResult[] = [];
  const others = new HeldByOthers(repoRoot, coordinator.claims.values(), [...(options.queueFile ? [options.queueFile] : []), ...(options.queueFiles ?? [])]);
  // Entries this run leaves in the queue. A file that belongs to one is not analyzed until its entry is.
  const waiting: Array<Pick<QueuedResult, 'entry' | 'local'>> = [];
  out.damaged_queue_entries = others.damaged.length;
  for (const file of others.damaged) fail(file, 'error:corrupt_queue_entry');
  for (const entry of options.queueFile ? others.entriesOf(options.queueFile) : []) {
    const local = queuedHere(entry, options.queueFile!, repoRoot);
    if (entry.envelope.scope !== scope) {
      out.queued_for_other_scopes += 1;
    } else if (entry.envelope.suite !== GBRAIN_EVALS_SUITE) {
      waiting.push({ entry, local });
      report(entry.study_rel_path, 'skipped:queued_for_another_suite');
    } else if (local || options.takeOverQueue) {
      const check = validateContractRecord('TriggerEnvelope', entry.envelope, { canonicalDir: options.canonicalDir });
      if (check.valid && coordinator.validateTrigger(entry.envelope, effectiveAuth).ok) queued.push({ entry, local });
      else {
        waiting.push({ entry, local });
        fail(entry.study_rel_path, 'error:invalid_queue_entry');
      }
    } else {
      waiting.push({ entry, local });
      report(entry.study_rel_path, 'skipped:queued_by_another_checkout');
    }
  }

  // 2. Read every result file once. A raw receipt comes before its redacted copy.
  const wanted = new Map<string, { path: string; root: string }>();
  for (const path of options.manifestPaths) wanted.set(resolve(scanRoot, path), { path, root: scanRoot });
  for (const { entry, local } of queued) {
    const abs = resolve(repoRoot, entry.study_rel_path);
    if (local && !wanted.has(abs) && existsSync(abs)) wanted.set(abs, { path: entry.study_rel_path, root: repoRoot });
  }
  const order = (abs: string) => (publicCopyOf(abs) ? `${publicCopyOf(abs)}~` : abs);
  const files = new Map<string, ScannedResult>();
  const read = new ResultsRead();
  const unreadable = new Set<string>();
  for (const [abs, { path, root }] of [...wanted].sort(([a], [b]) => (order(a) < order(b) ? -1 : 1))) {
    try {
      files.set(abs, { path, abs, root, parsed: read.add(root, parseStudy(path, root)) });
    } catch (err) {
      unreadable.add(abs);
      read.addUnusable(root, path);
      if (others.holdsPath(abs) && !queued.some((q) => q.local && resolve(repoRoot, q.entry.study_rel_path) === abs)) continue;
      // A parser's own message can quote the file, and nobody knows yet who may read it.
      fail(path, `error:${err instanceof SyntaxError ? 'not_valid_json' : err instanceof Error ? err.message : String(err)}`);
    }
  }
  out.scanned = wanted.size;

  type Digests = Pick<TriggerEnvelope, 'manifest_digest' | 'evidence_digest' | 'verdict_digest'>;
  const sameBytes = (a: Digests, b: Digests) => a.evidence_digest === b.evidence_digest && a.verdict_digest === b.verdict_digest && a.manifest_digest === b.manifest_digest;

  // 3. Pair each entry with the file that still has its bytes: the one at its path, else one that moved.
  for (const q of queued) {
    const own = q.local ? files.get(resolve(repoRoot, q.entry.study_rel_path)) : undefined;
    if (own && sameBytes(own.parsed, q.entry.envelope)) q.file = own;
  }
  for (const q of queued) {
    // Two runs that do not name themselves can have equal bytes, so a file one of them has is not the other's.
    const takenByAnother = (f: ScannedResult) => f.parsed.named_by_path && queued.some((o) => o.file === f && o.entry.envelope.run_id !== q.entry.envelope.run_id);
    q.file ??= [...files.values()].find((f) => sameBytes(f.parsed, q.entry.envelope) && !takenByAnother(f));
  }
  const claimKeyOf = (runId: string, revision: string) => buildClaimKey(scope, GBRAIN_EVALS_SUITE, runId, revision);
  /**
   * The claim these bytes already have under another name: one from an earlier adapter version, or, for a result named by
   * its folder, one from before it moved.
   */
  const renamedClaim = (f: ScannedResult) =>
    [...coordinator.claims.values()].find((c) => c.scope === scope && c.suite === GBRAIN_EVALS_SUITE && sameBytes(c, f.parsed) &&
      !(f.parsed.named_by_path && [...files.values()].some((o) => sameBytes(c, o.parsed) && claimKeyOf(o.parsed.run_id, o.parsed.authoritative_revision) === c.claim_key)));
  const newerClaimed = (runId: string, revision: string) =>
    [...coordinator.claims.values()].some((c) => c.scope === scope && c.suite === GBRAIN_EVALS_SUITE && c.run_id === runId && isNewerRevision(c.authoritative_revision, revision));
  /** Why a claim needs no more analysis, or null when its analysis never finished. */
  const settled = (c: ClaimRecord) => {
    const latest = coordinator.latestRevisionByRun.get(`${scope}::run::${GBRAIN_EVALS_SUITE}::${c.run_id}`);
    if (c.invalidated) return 'already_invalidated';
    if (c.superseded_by_revision !== null || (latest !== undefined && latest.seq > c.revision_seq)) return 'already_superseded';
    const analyzed = c.unknown_generations.includes(generation) || (c.active_generation !== null && compareAnalysisGenerations(c.active_generation, generation) >= 0);
    return analyzed ? 'already_claimed' : null;
  };
  const drain = ({ entry }: QueuedResult) =>
    void out.drained_entries.push({
      scope,
      checkout: entry.checkout,
      study_rel_path: entry.study_rel_path,
      run_id: entry.envelope.run_id,
      evidence_digest: entry.envelope.evidence_digest,
    });

  // 4. Entries whose bytes are gone.
  for (const q of queued) {
    if (q.file) continue;
    const { envelope, study_rel_path: path } = q.entry;
    const claimId = claimKeyOf(envelope.run_id, envelope.authoritative_revision);
    const gap = (reason: string) => {
      coordinator.recordLocalGap({ claim_key: claimId, scope, reason: `${reason}:${envelope.evidence_digest}`, at_utc: nowUtc });
      report(path, `gap:${reason}`, claimId);
      drain(q);
    };
    const known = coordinator.claims.get(claimId);
    if (known && sameBytes(known, envelope) && (settled(known) || coordinator.localGaps.some((g) => g.claim_key === claimId))) {
      drain(q);
      continue;
    }
    // What took this entry's place: the file at its path now, or a later entry for the same path whose bytes were found.
    // A result queued before this entry never did, so then this entry's own file is only missing.
    const at = queued.indexOf(q);
    const isEarlier = (f: ScannedResult) =>
      queued.slice(0, at).some((o) => o.file === f) ||
      [...coordinator.claims.values()].some((c) => c.scope === scope && sameBytes(c, f.parsed) && Date.parse(c.enqueued_at_utc ?? '') <= Date.parse(envelope.enqueued_at_utc));
    const atPath = q.local ? files.get(resolve(repoRoot, path)) : undefined;
    const inPlace = atPath && !isEarlier(atPath) ? atPath.parsed : undefined;
    const sibling = queued.slice(at + 1).find((o) => o.file && o.entry.checkout === q.entry.checkout && o.entry.study_rel_path === path);
    const now = sibling
      ? { run_id: sibling.entry.envelope.run_id, revision: sibling.entry.envelope.authoritative_revision }
      : inPlace
        ? { run_id: inPlace.run_id, revision: inPlace.authoritative_revision }
        : null;
    if (newerClaimed(envelope.run_id, envelope.authoritative_revision)) {
      report(path, 'superseded_before_analysis', claimId);
      drain(q);
    } else if (now && now.run_id === envelope.run_id && now.revision === envelope.authoritative_revision) {
      // The same run was rewritten. Claiming what was queued first makes the rewritten file below a recorded conflict.
      const claim = coordinator.claimRun({ ...envelope, trigger_kind: 'nightly_reconcile' }, effectiveAuth, nowUtc);
      if (claim.status === 'claimed' || claim.status === 'existing') {
        gap('evidence_rewritten_before_analysis');
      } else {
        fail(path, `failed:${claim.reason ?? claim.status}`, claimId);
        if (claim.status === 'quarantined') drain(q);
      }
    } else if (now && now.run_id === envelope.run_id && isNewerRevision(now.revision, envelope.authoritative_revision)) {
      report(path, 'superseded_before_analysis', claimId);
      drain(q);
    } else if (now) {
      gap('evidence_overwritten_before_analysis');
    } else if (Date.parse(envelope.retention_expires_at_utc) < Date.parse(nowUtc)) {
      gap('evidence_not_found_before_expiry');
    } else {
      waiting.push(q);
      if (!unreadable.has(resolve(repoRoot, path))) fail(path, 'error:evidence_not_found', claimId);
    }
  }

  narrowToCurrentReaders({ coordinator, repoRoot, scope, auth: effectiveAuth, nowUtc, read });

  // 5. Results on disk, each run's earlier attempts first, so folder names never decide which attempt counts. Within an
  // attempt, what was queued first comes before anything that took its place.
  const attempt = (f: ScannedResult) => revisionNumber(f.parsed.authoritative_revision);
  const place = (f: ScannedResult) => (queued.findIndex((q) => q.file === f) + 1) || queued.length + 1;
  for (const file of [...files.values()].sort((a, b) => attempt(a) - attempt(b) || place(a) - place(b))) {
    const { path, abs, root, parsed: found } = file;
    const entries = queued.filter((q) => q.file?.abs === abs);
    const drainEntries = () => entries.forEach(drain);
    const rawAbs = publicCopyOf(abs);
    const raw = rawAbs ? files.get(rawAbs) : undefined;
    // A result queued only for another scope is left to that scope, and so is its raw receipt or public copy.
    const sibling = files.get(siblingOf(abs) ?? '');
    const held = others.holdsPath(abs) || others.holdsResult(found) || (sibling !== undefined && others.holdsResult(sibling.parsed));
    if (entries.length === 0 && held) {
      if (waiting.some((w) => w.local && resolve(repoRoot, w.entry.study_rel_path) === abs)) report(path, 'skipped:waiting_for_its_queue_entry');
      continue;
    }
    if (entries.length === 0 && others.mayHold(found)) {
      out.may_belong_to_others += 1;
      continue;
    }
    if (raw && raw.parsed.run_id === found.run_id && raw.parsed.authoritative_revision === found.authoritative_revision) {
      drainEntries();
      report(path, 'public_copy_skipped');
      continue;
    }
    const envelope = entries[0]?.entry.envelope;
    // Claiming it now, without what its entry knows or from a partial copy, would shut out the entry's own evidence later.
    const belongsTo = ({ entry: { envelope: e, study_rel_path }, local }: (typeof waiting)[number]) =>
      sameBytes(e, found) || (e.run_id === found.run_id && e.authoritative_revision === found.authoritative_revision) || (local && resolve(repoRoot, study_rel_path) === abs);
    if (!envelope && waiting.some(belongsTo)) {
      report(path, 'skipped:waiting_for_its_queue_entry');
      continue;
    }
    const parsed = { ...found };
    // A result that names its own run keeps that name. One named by its folder keeps the name it was queued under.
    if (envelope && found.named_by_path) Object.assign(parsed, { run_id: envelope.run_id, authoritative_revision: envelope.authoritative_revision });
    if (envelope && !found.audience_labelled) parsed.audiences ??= [DEFAULT_AUDIENCES[0]];
    const claim = coordinator.claims.get(claimKeyOf(parsed.run_id, parsed.authoritative_revision)) ?? (envelope && found.named_by_path ? undefined : renamedClaim(file));
    const key = claim?.claim_key ?? claimKeyOf(parsed.run_id, parsed.authoritative_revision);
    if (claim && sameBytes(claim, parsed)) {
      const status = settled(claim);
      if (status) {
        out.already_claimed += 1;
        drainEntries();
        report(path, status, key);
        continue;
      }
      // Under an older name it no longer names its own run, so it can't be told apart from another file by name.
      parsed.named_by_path ||= claim.run_id !== parsed.run_id;
      parsed.run_id = claim.run_id;
      parsed.authoritative_revision = claim.authoritative_revision;
    }
    if (!claim && newerClaimed(parsed.run_id, parsed.authoritative_revision)) {
      // It can no longer be claimed, and the later attempt may not have covered what it shows, so that stays on record.
      coordinator.recordLocalGap({ claim_key: key, scope, reason: `found_after_a_later_attempt:${parsed.evidence_digest}`, at_utc: nowUtc });
      drainEntries();
      report(path, 'gap:found_after_a_later_attempt', key);
      continue;
    }
    const reported = coordinator.quarantine.some((q) => q.claim_key === key && q.conflicting_digest === parsed.evidence_digest);
    if (reported) {
      drainEntries();
      report(path, 'conflict_already_reported', key);
      continue;
    }
    const usedBefore = claim !== undefined && (claim.active_generation !== null || claim.unknown_generations.length > 0);
    try {
      const res = analyzeStudy({
        studyPath: path,
        coordinator,
        repoRoot,
        scope,
        producerId: 'gbrain-evals-nightly',
        audiences: options.audiences,
        auth: effectiveAuth,
        nowUtc,
        enqueuedAtUtcOverride: envelope?.enqueued_at_utc,
        canonicalDir: options.canonicalDir,
        allowOfflinePinFallback: options.allowOfflinePinFallback ?? true,
        triggerKindOverride: 'nightly_reconcile',
      }, { parsed, root, read });
      if (res.ok) {
        out.newly_reconciled += 1;
        drainEntries();
        const notShown = !res.audiences?.includes(DEFAULT_AUDIENCES[0]);
        const gaps = notShown ? ['not_shown: maintainers may not read this result'] : res.record!.evidence_gaps.filter((g) => !g.startsWith('tracker_'));
        const why = res.status.startsWith('unknown') ? gaps : [];
        const finished = resultAge(found.finished_at, nowUtc);
        const age = finished === 'new' && usedBefore ? 'old' : finished;
        out.results.push({ path, status: res.status, claim_key: res.claim_key, ...(why.length > 0 ? { why } : {}), age, ...(age === 'age_unknown' ? {} : { finished_at: found.finished_at! }) });
        const sameAge = out.newly_reconciled_by_age[age];
        sameAge.count = sameAge.paths.push(path);
      } else {
        fail(path, `failed:${res.reason ?? res.status}`, res.claim_key);
        // A refusal saved in the quarantine list no longer needs its queue entry.
        if (res.status === 'quarantined' || res.status === 'stale_revision') drainEntries();
      }
    } catch (err) {
      fail(path, `error:${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Always sync consumer rollback state and replay pending outbox entries once rollback ends,
  // even if all studies were already claimed while rollback was active.
  const rolledBack = isConsumerRolledBack();
  coordinator.consumerEnabled = !rolledBack;
  if (!rolledBack) {
    const drained = coordinator.drainPendingOutbox(effectiveAuth, scope);
    out.outbox_replayed = drained.applied;
    if (drained.failed_closed > 0) {
      out.failed += drained.failed_closed;
      out.drained_entries.length = 0;
      report(options.queueFile ?? repoRoot, 'failed:outbox_failed_closed');
    }
  }
  if (!options.deferQueueCommit && options.queueFile && out.drained_entries.length > 0) {
    out.queue_drained = commitQueueDrain(options.queueFile, out.drained_entries);
  }
  return out;
}

/**
 * Weekly cross-suite synthesis hook: validates and ingests cleared peer-suite summary
 * contributions (pointer-only, zero private traces) and returns recurring mechanisms
 * cleared for the common audience.
 */
export function runWeeklyCrossSuiteSynthesis(options: {
  coordinator: GBrainFeatureFindingCoordinator;
  scope: string;
  requiredCommonAudience: string;
  auth: AuthPolicy;
  repoRoot?: string;
  canonicalDir?: string;
  peerClearedContributions?: Array<{
    envelope: TriggerEnvelope;
    contributions: FindingContribution[];
    /** The peer's own coverage. Without a complete one its results add support and never withdraw any. */
    coverage?: RunCoverage['status'];
    nowUtc: string;
    skillSha256?: string;
  }>;
}): {
  scope: string;
  common_audience: string;
  recurring_mechanisms: WeeklySynthesisRow[];
  peer_claims_ingested: number;
  peer_claims_rejected: Array<{ run_id: string; reason: string }>;
} {
  publishedBlobs.clear();
  let peerIngested = 0;
  const peerRejected: Array<{ run_id: string; reason: string }> = [];

  for (const peer of options.peerClearedContributions ?? []) {
    if (peer.envelope.scope !== options.scope) {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: 'peer_scope_mismatch' });
      continue;
    }
    const envCheck = validateContractRecord('TriggerEnvelope', peer.envelope, {
      canonicalDir: options.canonicalDir,
    });
    if (!envCheck.valid) {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: `invalid_peer_envelope:${envCheck.errors.join(';')}` });
      continue;
    }
    const invalidContribErrors: string[] = [];
    for (const c of peer.contributions) {
      const check = validateContractRecord('FindingContribution', c, { canonicalDir: options.canonicalDir });
      if (!check.valid) invalidContribErrors.push(...check.errors);
    }
    if (invalidContribErrors.length > 0) {
      peerRejected.push({
        run_id: peer.envelope.run_id,
        reason: `invalid_peer_contribution:${invalidContribErrors.join(';')}`,
      });
      continue;
    }

    const claim = options.coordinator.claimRun(peer.envelope, options.auth, peer.nowUtc);
    if (claim.status === 'claimed' || claim.status === 'existing') {
      const commit = options.coordinator.commitAnalysis({
        claim_key: claim.claim_key!,
        analysis_generation: peer.contributions[0]?.analysis_generation ?? formatAnalysisGeneration('peer-1.0.0'),
        skill_sha256: peer.skillSha256 ?? CANONICAL_SKILL_SHA256,
        verdict_digest_after: peer.envelope.verdict_digest,
        trace_available: true,
        partial_evidence: peer.coverage !== 'complete' && peer.coverage !== 'true_zero',
        contributions: peer.contributions,
        auth: options.auth,
        nowUtc: peer.nowUtc,
      });
      if (commit.ok) {
        peerIngested += 1;
      } else {
        peerRejected.push({ run_id: peer.envelope.run_id, reason: commit.reason ?? commit.status });
      }
    } else {
      peerRejected.push({ run_id: peer.envelope.run_id, reason: claim.reason ?? claim.status });
    }
  }

  // Only what is returned is narrowed here. The saved findings are narrowed by the command that delivers them.
  options.coordinator.forgetReaders();
  const current = options.coordinator.copy();
  narrowToCurrentReaders({ coordinator: current, repoRoot: options.repoRoot ?? process.cwd(), scope: options.scope, auth: options.auth });
  const recurring = current.weeklyCrossSuiteSynthesis(
    options.scope,
    options.requiredCommonAudience,
    options.auth,
  );
  return {
    scope: options.scope,
    common_audience: options.requiredCommonAudience,
    recurring_mechanisms: recurring,
    peer_claims_ingested: peerIngested,
    peer_claims_rejected: peerRejected,
  };
}

/** Finds result files under a folder at any depth, and lists what it could not look at or could not use. */
export function scanForResults(reportsDir: string, root: string = process.cwd()): { found: string[]; not_scanned: Array<{ path: string; reason: string }> } {
  const found: string[] = [];
  const not_scanned: Array<{ path: string; reason: string }> = [];
  const walk = (dir: string) => {
    const skip = (name: string, reason: string) => void not_scanned.push({ path: relative(root, join(dir, name)) || '.', reason });
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      skip('', 'unreadable_folder');
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.name === '.feature-finding') continue; // This tool's own queue and state.
      if (ent.isSymbolicLink()) {
        if (isResultFileName(ent.name) || !isLinkToFile(full)) skip(ent.name, 'link_not_followed');
      } else if (ent.isDirectory()) {
        if (ent.name.startsWith('.')) skip(ent.name, 'hidden_folder');
        else walk(full);
      } else if (ent.name === 'report.json' && existsSync(join(dir, 'records'))) {
        skip(ent.name, 'study_folder_needs_analyze');
      } else if (ent.isFile() && isResultFileName(ent.name)) {
        const unusable = ent.name === 'night.json' ? unusableNight(full) : null;
        if (unusable) skip(ent.name, unusable);
        else found.push(relative(root, full));
      }
    }
  };
  const abs = resolve(root, reportsDir);
  if (existsSync(abs)) walk(abs);
  else not_scanned.push({ path: relative(root, abs) || '.', reason: 'folder_not_found' });
  return { found: found.sort(), not_scanned };
}

/** False for a link to a folder, a broken link and one that loops. */
function isLinkToFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function unusableNight(path: string): string | null {
  try {
    const night = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    if (typeof night !== 'object' || night === null || Array.isArray(night) || !isTerminalNightlyManifest(night)) return 'night_not_finished_or_unreadable';
    return isFakeNight(night) ? 'fake_night' : null;
  } catch {
    return 'night_not_finished_or_unreadable';
  }
}

export function discoverTerminalReceiptPaths(reportsDir: string, repoRoot: string = process.cwd()): string[] {
  return scanForResults(reportsDir, repoRoot).found;
}

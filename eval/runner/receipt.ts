/**
 * Receipt architecture (BrainBench v0.5.0, WS0).
 *
 * Every category runner writes exactly one receipt JSON per run. The receipt
 * — not the exit code — is the source of truth the umbrella runner (all.ts)
 * aggregates. Exit codes remain only a crash backstop: a runner that dies
 * before writing a receipt is `not_run`; a runner that writes
 * `run_status: 'skipped'` can never be counted as pass (audit finding
 * retrieval-cats cat11: skipped modalities aggregated as PASS via exit 0).
 *
 * Outcome model is THREE dimensions, not one enum:
 *   run_status      — did it execute (completed | error | skipped | not_run)
 *   verdict         — benchmark semantics, only meaningful when completed
 *   failure_origin  — who broke (sut | harness | dependency | judge), typed
 *                     on every recorded error
 *
 * Writes are atomic (temp file + rename) so a crash mid-write can never leave
 * a half-receipt that parses as a result. Readers validate before trusting.
 *
 * Schema v2 (2026-09-29, plan item 4) adds, on every written receipt:
 *   execution         the executed evals source tree (content hash of every
 *                     tracked and untracked non-ignored file as it sat on
 *                     disk, so dirty edits count) and the gbrain package
 *                     actually loaded (declared pin, version, content hash);
 *   accounting        planned / attempted / scored / errors / misses, with
 *                     errors kept apart from misses;
 *   cost              USD and tokens, or null when not measured;
 *   latency_ms        p50 / p95, or null when not measured;
 *   delivered_tokens  tokens actually sent to any model, or null when not
 *                     measured (0 only when the runner knows no model ran).
 * writeReceipt upgrades whatever a runner builds to v2. v1 files stay
 * readable: validateReceipt and loadReceipt accept both versions.
 *
 * Since 0.10.1 writeReceipt rewrites paths under this checkout to
 * repo-relative ones in every string (docs audit B11), so they still resolve
 * from the repository root but no longer name the machine. Home and temp
 * paths are left alone because local tooling reads them back; before
 * committing a receipt written outside the checkout, run
 * `bun eval/runner/receipt.ts scrub <receipt.json>`, which also rewrites the
 * home directory to `~` and the temp directory to `<tmp>`.
 * test/eval/receipt-machine-paths.test.ts fails on a committed receipt that
 * still carries a machine-local path.
 */

import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { gunzipSync } from 'node:zlib';
import { availableParallelism, cpus, freemem, homedir, loadavg, tmpdir, totalmem } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { regressionPackageHash } from './situation-recall-provenance.ts';

export const BENCHMARK_VERSION = '0.5.0';
export const RECEIPT_SCHEMA_VERSION = 2;
export const LEGACY_RECEIPT_SCHEMA_VERSION = 1;

export type RunStatus = 'completed' | 'error' | 'skipped' | 'not_run';
export type ReceiptVerdict = 'pass' | 'partial' | 'fail';
export type FailureOrigin = 'sut' | 'harness' | 'dependency' | 'judge';

/**
 * Gate outcome, kept apart from execution status: a run can complete and still fail, be insufficient, or not reach a
 * gate. `failed_threshold` names the bar that failed (or the floor an insufficient run missed).
 */
export type GateOutcomeStatus = 'pass' | 'fail' | 'insufficient' | 'not_run' | 'blocked';
export const GATE_OUTCOMES: readonly GateOutcomeStatus[] = ['pass', 'fail', 'insufficient', 'not_run', 'blocked'];
export interface GateDenominators { planned: number; attempted: number; scored: number; errors: number }
export interface GateOutcome {
  gate: string;
  outcome: GateOutcomeStatus;
  /** The preregistered bar in words, e.g. "Wilson upper bound of wrong mints <= 2 per 100,000 list lines". */
  threshold: string;
  observed: number | null;
  denominators: GateDenominators;
  failed_threshold?: string;
  reason?: string;
}

/** The receipt verdict a set of gates implies: pass only when every gate passed; any fail, insufficient or blocked gate fails; otherwise partial. */
export function verdictFromGates(gates: readonly GateOutcome[]): ReceiptVerdict {
  if (gates.length && gates.every(g => g.outcome === 'pass')) return 'pass';
  if (gates.some(g => g.outcome === 'fail' || g.outcome === 'insufficient' || g.outcome === 'blocked')) return 'fail';
  return 'partial';
}

export function validateGateOutcomes(gates: unknown): string[] {
  if (!Array.isArray(gates)) return ['gates must be an array'];
  const v: string[] = [];
  for (const g of gates as Array<Record<string, unknown>>) {
    const d = g?.denominators as Record<string, unknown> | undefined;
    if (typeof g?.gate !== 'string' || !GATE_OUTCOMES.includes(g.outcome as GateOutcomeStatus) || typeof g.threshold !== 'string') v.push(`gates[]: ${String(g?.gate)} needs gate, outcome (${GATE_OUTCOMES.join('|')}) and threshold`);
    else if (!d || !['planned', 'attempted', 'scored', 'errors'].every(k => typeof d[k] === 'number' && (d[k] as number) >= 0)) v.push(`gates[]: ${g.gate} needs planned, attempted, scored and errors denominators`);
    else if ((g.outcome === 'fail' || g.outcome === 'insufficient') && typeof g.failed_threshold !== 'string') v.push(`gates[]: ${g.gate} is ${g.outcome} and must name failed_threshold`);
  }
  return v;
}

export interface ProbeError {
  probe_id: string;
  origin: FailureOrigin;
  message: string;
}

export interface JudgeProvenance {
  model: string;
  /** The temperature sent to the judge: null when the model rejects `temperature` and none was sent. */
  temperature: number | null;
  rubric_version?: string;
  seed?: number;
}

/**
 * How `SourceTreeIdentity.sha256` was computed. `git-index-blob-v1` (written since v0.10.92): sha256 over
 * (name, git blob id) of every file, with blob ids from git's index for files `git status` reports unchanged and
 * computed from disk for the rest. `legacy-full-read`: sha256 over (name, size, bytes) of every file read from disk;
 * receipts written before v0.10.92 carry no `scheme` and use it. Hashes from different schemes are not comparable.
 */
export type SourceTreeScheme = 'legacy-full-read' | 'git-index-blob-v1';

export interface SourceTreeIdentity {
  /** sha256 over every file in `git ls-files -co --exclude-standard` as it sits on disk, computed as `scheme` says. */
  sha256: string | null;
  /** Absent on receipts written before v0.10.92; read it with `sourceTreeScheme`. */
  scheme?: 'git-index-blob-v1';
  files: number;
  git_head: string | null;
  /** True when the working tree differs from git_head; the hash covers the dirty content. */
  dirty: boolean | null;
  error?: string;
}

export interface ProductIdentity {
  /** Installed alias whose code the runner loaded. */
  package: 'gbrain' | 'gbrain-cues' | 'gbrain-reader';
  declared_pin: string | null;
  declared_sha: string | null;
  version: string | null;
  /** Content hash of the installed package directory (regressionPackageHash). */
  package_sha256: string | null;
  /** HEAD of the loaded package when it is a git checkout (bun link); null for a packaged install. */
  loaded_git_head: string | null;
  error?: string;
}

export interface ExecutionIdentity {
  source_tree: SourceTreeIdentity;
  product: ProductIdentity;
}

export interface RunAccounting {
  planned: number;
  attempted: number;
  scored: number;
  /** Probes that could not be scored (provider, harness, judge or product failure). Never counted as misses. */
  errors: number;
  /** Scored probes answered wrong; null when the runner does not classify misses. */
  misses: number | null;
  source: 'runner' | 'derived';
}

export interface CostSummary {
  usd: number;
  input_tokens: number | null;
  output_tokens: number | null;
  basis: string;
}

export interface LatencySummary {
  p50: number;
  p95: number;
  n: number;
  /** What was timed, e.g. per-question import plus search wall time. */
  basis: string;
}

export interface DeliveredTokens {
  tokens: number;
  basis: string;
}

export const RESOURCE_ISOLATIONS = ['shared_host', 'exclusive', 'vm', 'container'] as const;
export type ResourceIsolation = (typeof RESOURCE_ISOLATIONS)[number];

export interface ResourceFloor {
  cpu_count?: number;
  mem_mb?: number;
}

/**
 * Runtime host/container provenance stamped automatically by writeReceipt()
 * to surface infrastructure noise without leaking hostnames, usernames, or
 * machine-local paths (R34).
 */
export interface RuntimeEnvProvenance {
  cpu_count: number;
  total_mem_mb: number;
  free_mem_mb: number;
  loadavg_1m: number;
  platform: string;
  arch: string;
  utc_iso: string;
  resource_isolation: ResourceIsolation;
  resource_floor?: ResourceFloor;
  resource_ceiling_mult?: number;
}

export interface WriteReceiptOptions {
  resource_isolation?: ResourceIsolation;
  resource_floor?: ResourceFloor;
  resource_ceiling_mult?: number;
}

export interface Receipt {
  schema_version: typeof RECEIPT_SCHEMA_VERSION | typeof LEGACY_RECEIPT_SCHEMA_VERSION;
  benchmark_version: string;
  category: string;
  run_status: RunStatus;
  /** Only meaningful when run_status === 'completed'. */
  verdict?: ReceiptVerdict;
  skip_reason?: string;
  n_total: number;
  n_scored: number;
  completion_rate: number;
  errors: ProbeError[];
  /** False for smoke runs (n_total < 10) that recorded any harness error. */
  publishable: boolean;
  gbrain_version: string;
  gbrain_pin: string;
  resolved_config?: Record<string, unknown>;
  judge?: JudgeProvenance;
  /** Content hashes for provenance: corpus, qrels, evaluator, etc. */
  hashes?: Record<string, string>;
  started_at: string;
  finished_at: string;
  /** Category-specific payload (metric tables, per-probe rows). */
  data?: Record<string, unknown>;
  /** v2: which installed alias the runner measured. Default gbrain. */
  product_package?: ProductIdentity['package'];
  accounting?: RunAccounting;
  cost?: CostSummary | null;
  /** Execution-start attestation of the run's preregistration (eval/runner/prereg.ts). */
  preregistration_attestation?: import('./prereg.ts').Attestation;
  latency_ms?: LatencySummary | null;
  delivered_tokens?: DeliveredTokens | null;
  execution?: ExecutionIdentity;
  /** Gate outcomes, separate from run_status (execution). */
  gates?: GateOutcome[];
  /** Optional v2 infra-noise runtime provenance populated automatically by writeReceipt(). */
  runtime_env?: RuntimeEnvProvenance;
}

const RUN_STATUSES: RunStatus[] = ['completed', 'error', 'skipped', 'not_run'];
const VERDICTS: ReceiptVerdict[] = ['pass', 'partial', 'fail'];
const ORIGINS: FailureOrigin[] = ['sut', 'harness', 'dependency', 'judge'];

/**
 * Structural validation. Returns a list of violations; empty list = valid.
 * all.ts refuses to aggregate a receipt with violations.
 */
export function validateReceipt(obj: unknown): string[] {
  const v: string[] = [];
  if (!obj || typeof obj !== 'object') return ['receipt is not an object'];
  const r = obj as Record<string, unknown>;
  if (r.schema_version !== RECEIPT_SCHEMA_VERSION && r.schema_version !== LEGACY_RECEIPT_SCHEMA_VERSION) {
    v.push(`schema_version must be ${LEGACY_RECEIPT_SCHEMA_VERSION} or ${RECEIPT_SCHEMA_VERSION}`);
  }
  if (typeof r.benchmark_version !== 'string') v.push('benchmark_version missing');
  if (typeof r.category !== 'string' || r.category === '') v.push('category missing');
  if (!RUN_STATUSES.includes(r.run_status as RunStatus)) v.push(`run_status must be one of ${RUN_STATUSES.join('|')}`);
  if (r.run_status === 'completed') {
    if (!VERDICTS.includes(r.verdict as ReceiptVerdict)) v.push('completed receipt requires verdict pass|partial|fail');
  } else if (r.verdict !== undefined) {
    v.push('verdict only allowed when run_status is completed');
  }
  if (r.run_status === 'skipped' && typeof r.skip_reason !== 'string') v.push('skipped receipt requires skip_reason');
  if (typeof r.n_total !== 'number' || r.n_total < 0) v.push('n_total must be a number >= 0');
  if (typeof r.n_scored !== 'number' || r.n_scored < 0) v.push('n_scored must be a number >= 0');
  if (typeof r.completion_rate !== 'number' || Number.isNaN(r.completion_rate)) v.push('completion_rate must be a number');
  if (typeof r.publishable !== 'boolean') v.push('publishable must be boolean');
  if (typeof r.gbrain_version !== 'string') v.push('gbrain_version missing');
  if (typeof r.gbrain_pin !== 'string') v.push('gbrain_pin missing');
  if (!Array.isArray(r.errors)) {
    v.push('errors must be an array');
  } else {
    for (const e of r.errors as unknown[]) {
      const err = e as Record<string, unknown>;
      if (!err || typeof err !== 'object' || typeof err.probe_id !== 'string'
        || !ORIGINS.includes(err.origin as FailureOrigin) || typeof err.message !== 'string') {
        v.push('errors[] entries require {probe_id, origin sut|harness|dependency|judge, message}');
        break;
      }
    }
  }
  if (typeof r.started_at !== 'string' || typeof r.finished_at !== 'string') v.push('started_at/finished_at missing');
  if (r.gates !== undefined) v.push(...validateGateOutcomes(r.gates));
  if (r.runtime_env !== undefined) v.push(...validateRuntimeEnv(r.runtime_env));
  if (r.schema_version === RECEIPT_SCHEMA_VERSION) v.push(...validateV2(r, false));
  return v;
}

/**
 * Validation for a receipt on disk: a v2 file must carry every v2 block.
 * validateReceipt alone checks a runner-built receipt, whose missing v2
 * blocks writeReceipt fills in.
 */
export function validateStoredReceipt(obj: unknown): string[] {
  const v = validateReceipt(obj);
  const r = obj as Record<string, unknown> | null;
  if (v.length === 0 && r?.schema_version === RECEIPT_SCHEMA_VERSION) v.push(...validateV2(r, true));
  return v;
}

/** The scheme a stored source-tree hash used; a receipt without one used the legacy full read. */
export function sourceTreeScheme(tree: SourceTreeIdentity): SourceTreeScheme {
  return tree.scheme ?? 'legacy-full-read';
}

const nonNegative = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const nullableString = (value: unknown) => value === null || typeof value === 'string';

const ALLOWED_RUNTIME_ENV_KEYS = new Set([
  'cpu_count', 'total_mem_mb', 'free_mem_mb', 'loadavg_1m', 'platform', 'arch',
  'utc_iso', 'resource_isolation', 'resource_floor', 'resource_ceiling_mult',
]);
const ALLOWED_RESOURCE_FLOOR_KEYS = new Set(['cpu_count', 'mem_mb']);
const FORBIDDEN_RUNTIME_ENV_KEYS = ['hostname', 'host', 'username', 'user', 'homedir', 'home', 'cwd'] as const;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/** Capture sanitized host/container runtime metrics without hostnames or local paths. */
export function captureRuntimeEnv(options: WriteReceiptOptions = {}): RuntimeEnvProvenance {
  const detectedCpus = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length;
  const cpuCount = Math.max(1, detectedCpus || cpus().length);
  const totalMemMb = Math.max(0, Math.round(totalmem() / (1024 * 1024)));
  const freeMemMb = Math.min(totalMemMb, Math.max(0, Math.round(freemem() / (1024 * 1024))));
  const rawLoad = loadavg()[0];
  const loadavg1m = Number.isFinite(rawLoad) && rawLoad >= 0 ? Math.round(rawLoad * 100) / 100 : 0;
  const env: RuntimeEnvProvenance = {
    cpu_count: cpuCount,
    total_mem_mb: totalMemMb,
    free_mem_mb: freeMemMb,
    loadavg_1m: loadavg1m,
    platform: process.platform,
    arch: process.arch,
    utc_iso: new Date().toISOString(),
    resource_isolation: options.resource_isolation ?? 'shared_host',
  };
  if (options.resource_floor !== undefined) env.resource_floor = options.resource_floor;
  if (options.resource_ceiling_mult !== undefined) env.resource_ceiling_mult = options.resource_ceiling_mult;
  return env;
}

/** Validate optional v2 runtime_env block (accepts absent runtime_env on older receipts). */
export function validateRuntimeEnv(env: unknown): string[] {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return ['runtime_env must be an object'];
  const e = env as Record<string, unknown>;
  const v: string[] = [];
  for (const key of Object.keys(e)) {
    if (e[key] === undefined) continue;
    if ((FORBIDDEN_RUNTIME_ENV_KEYS as readonly string[]).includes(key)) {
      v.push(`runtime_env must not include host, user, or path field "${key}"`);
    } else if (!ALLOWED_RUNTIME_ENV_KEYS.has(key)) {
      v.push(`runtime_env contains undeclared field "${key}"`);
    }
  }
  if (typeof e.cpu_count !== 'number' || !Number.isInteger(e.cpu_count) || e.cpu_count < 1) {
    v.push('runtime_env.cpu_count must be an integer >= 1');
  }
  if (!nonNegative(e.total_mem_mb)) v.push('runtime_env.total_mem_mb must be a finite number >= 0');
  if (!nonNegative(e.free_mem_mb)) {
    v.push('runtime_env.free_mem_mb must be a finite number >= 0');
  } else if (nonNegative(e.total_mem_mb) && (e.free_mem_mb as number) > (e.total_mem_mb as number)) {
    v.push('runtime_env.free_mem_mb cannot exceed total_mem_mb');
  }
  if (!nonNegative(e.loadavg_1m)) v.push('runtime_env.loadavg_1m must be a finite number >= 0');
  if (typeof e.platform !== 'string' || e.platform.trim() === '' || MACHINE_LOCAL_PATH.test(e.platform)) {
    v.push('runtime_env.platform must be a non-empty string without machine paths');
  }
  if (typeof e.arch !== 'string' || e.arch.trim() === '' || MACHINE_LOCAL_PATH.test(e.arch)) {
    v.push('runtime_env.arch must be a non-empty string without machine paths');
  }
  if (typeof e.utc_iso !== 'string' || !UTC_ISO_RE.test(e.utc_iso) || Number.isNaN(Date.parse(e.utc_iso))) {
    v.push('runtime_env.utc_iso must be a valid UTC ISO-8601 timestamp');
  }
  if (typeof e.resource_isolation !== 'string' || !RESOURCE_ISOLATIONS.includes(e.resource_isolation as ResourceIsolation)) {
    v.push(`runtime_env.resource_isolation must be one of ${RESOURCE_ISOLATIONS.join('|')}`);
  }
  if (e.resource_floor !== undefined) {
    const floor = e.resource_floor as Record<string, unknown> | null;
    if (!floor || typeof floor !== 'object' || Array.isArray(floor)) {
      v.push('runtime_env.resource_floor must be an object with positive cpu_count and/or mem_mb');
    } else {
      for (const fk of Object.keys(floor)) {
        if (floor[fk] === undefined) continue;
        if (!ALLOWED_RESOURCE_FLOOR_KEYS.has(fk)) {
          v.push(`runtime_env.resource_floor contains undeclared field "${fk}"`);
        }
      }
      const hasCpu = floor.cpu_count !== undefined;
      const hasMem = floor.mem_mb !== undefined;
      if (!hasCpu && !hasMem) v.push('runtime_env.resource_floor must specify cpu_count and/or mem_mb');
      if (hasCpu && (typeof floor.cpu_count !== 'number' || !Number.isFinite(floor.cpu_count) || floor.cpu_count <= 0)) {
        v.push('runtime_env.resource_floor.cpu_count must be a finite number > 0');
      }
      if (hasMem && (typeof floor.mem_mb !== 'number' || !Number.isFinite(floor.mem_mb) || floor.mem_mb <= 0)) {
        v.push('runtime_env.resource_floor.mem_mb must be a finite number > 0');
      }
    }
  }
  if (e.resource_ceiling_mult !== undefined) {
    if (typeof e.resource_ceiling_mult !== 'number' || !Number.isFinite(e.resource_ceiling_mult) || e.resource_ceiling_mult < 1) {
      v.push('runtime_env.resource_ceiling_mult must be a finite number >= 1');
    }
  }
  return v;
}

function validateV2(r: Record<string, unknown>, requireAll: boolean): string[] {
  const v: string[] = [];
  const check = (key: string) => requireAll || r[key] !== undefined;
  const execution = r.execution as Record<string, Record<string, unknown>> | undefined;
  const tree = execution?.source_tree;
  const product = execution?.product;
  if (check('execution') && (!tree || !nullableString(tree.sha256) || !nonNegative(tree.files) || !nullableString(tree.git_head)
    || !(tree.dirty === null || typeof tree.dirty === 'boolean'))) v.push('v2 execution.source_tree requires sha256, files, git_head, dirty');
  if (tree && !(tree.scheme === undefined || tree.scheme === 'git-index-blob-v1')) v.push('v2 execution.source_tree.scheme must be git-index-blob-v1 or absent (legacy full read)');
  if (check('execution') && (!product || !['gbrain', 'gbrain-cues', 'gbrain-reader'].includes(product.package as string) || !nullableString(product.declared_pin)
    || !nullableString(product.declared_sha) || !nullableString(product.version) || !nullableString(product.package_sha256)
    || !nullableString(product.loaded_git_head))) v.push('v2 execution.product requires package, declared_pin, declared_sha, version, package_sha256, loaded_git_head');
  const a = r.accounting as Record<string, unknown> | undefined;
  if (check('accounting') && (!a || !['planned', 'attempted', 'scored', 'errors'].every(k => nonNegative(a[k])) || !(a.misses === null || nonNegative(a.misses))
    || !['runner', 'derived'].includes(a.source as string))) {
    v.push('v2 accounting requires planned, attempted, scored, errors (numbers), misses (number or null), source');
  } else if (a) {
    if ((a.attempted as number) > (a.planned as number)) v.push('v2 accounting: attempted exceeds planned');
    if ((a.scored as number) + (a.errors as number) > (a.attempted as number)) v.push('v2 accounting: scored + errors exceeds attempted');
    if (a.misses !== null && (a.misses as number) > (a.scored as number)) v.push('v2 accounting: misses exceed scored');
  }
  const cost = r.cost as Record<string, unknown> | null | undefined;
  if (check('cost') && (cost === undefined || (cost !== null && (!nonNegative(cost.usd) || !(cost.input_tokens === null || nonNegative(cost.input_tokens))
    || !(cost.output_tokens === null || nonNegative(cost.output_tokens)) || typeof cost.basis !== 'string')))) v.push('v2 cost must be null or {usd, input_tokens, output_tokens, basis}');
  const latency = r.latency_ms as Record<string, unknown> | null | undefined;
  if (check('latency_ms') && (latency === undefined || (latency !== null && (!nonNegative(latency.p50) || !nonNegative(latency.p95) || !nonNegative(latency.n)
    || (latency.p95 as number) < (latency.p50 as number) || typeof latency.basis !== 'string')))) v.push('v2 latency_ms must be null or {p50 <= p95, n, basis}');
  const delivered = r.delivered_tokens as Record<string, unknown> | null | undefined;
  if (check('delivered_tokens') && (delivered === undefined || (delivered !== null && (!nonNegative(delivered.tokens) || typeof delivered.basis !== 'string')))) {
    v.push('v2 delivered_tokens must be null or {tokens, basis}');
  }
  return v;
}

const REPO_ROOT = resolve(import.meta.dir, '../..');
const identityCache = new Map<string, unknown>();

/** A git command's output, or null when it fails. The file listing passed 1 MB (execFileSync's default buffer) as the repo grew, so the buffer is raised. */
function gitText(cwd: string, args: string[], trim = true): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
    return trim ? out.trim() : out;
  } catch { return null; }
}

/**
 * Hash the evals tree as it sits on disk: tracked plus untracked non-ignored files, dirty edits included.
 * Only files that differ from git's index are read, so the cost follows the edit, not the 1.7 GB of committed
 * artifacts. A result is cached only when every git call succeeded; a failed or interrupted call is reported, not kept.
 */
export function sourceTreeIdentity(root = REPO_ROOT): SourceTreeIdentity {
  const key = `tree:${root}`;
  if (identityCache.has(key)) return identityCache.get(key) as SourceTreeIdentity;
  const listing = gitText(root, ['ls-files', '-z', '-co', '--exclude-standard']);
  if (listing === null) return { sha256: null, scheme: 'git-index-blob-v1', files: 0, git_head: null, dirty: null, error: 'not a git checkout; source tree not hashed' };
  const files = [...new Set(listing.split('\0').filter(Boolean))].sort();
  const staged = gitText(root, ['ls-files', '-z', '-s'], false);
  const status = gitText(root, ['status', '-z', '--porcelain=v1', '--untracked-files=all'], false);
  const head = gitText(root, ['rev-parse', 'HEAD']);
  if (staged === null || status === null) return { sha256: null, scheme: 'git-index-blob-v1', files: files.length, git_head: head, dirty: null, error: 'git index or status unreadable; source tree not hashed' };
  const indexBlob = new Map<string, string>();
  for (const entry of staged.split('\0').filter(Boolean)) {
    const [meta, name] = entry.split('\t');
    const [mode, blob, stage] = meta.split(' ');
    if (stage === '0' && (mode === '100644' || mode === '100755')) indexBlob.set(name, blob);
  }
  const changed = new Set<string>();
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    if (!entries[i]) continue;
    changed.add(entries[i].slice(3));
    if (/[RC]/.test(entries[i].slice(0, 2))) changed.add(entries[++i]);
  }
  const hash = createHash('sha256');
  for (const name of files) {
    const path = join(root, name);
    let blob = changed.has(name) ? undefined : indexBlob.get(name);
    if (blob === undefined && existsSync(path) && lstatSync(path).isFile()) {
      const bytes = readFileSync(path);
      blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    }
    hash.update(`${Buffer.byteLength(name)}:${name}:${blob ?? 'deleted'}:`);
  }
  const identity: SourceTreeIdentity = { sha256: hash.digest('hex'), scheme: 'git-index-blob-v1', files: files.length, git_head: head, dirty: status !== '' };
  identityCache.set(key, identity);
  return identity;
}

/** Identity of an installed gbrain alias: declared pin, version and content hash of what is on disk. */
export function productIdentity(pkg: ProductIdentity['package'] = 'gbrain', root = REPO_ROOT): ProductIdentity {
  const key = `product:${root}:${pkg}`;
  if (identityCache.has(key)) return identityCache.get(key) as ProductIdentity;
  const identity: ProductIdentity = { package: pkg, declared_pin: null, declared_sha: null, version: null, package_sha256: null, loaded_git_head: null };
  const errors: string[] = [];
  try {
    identity.declared_pin = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies?.[pkg] ?? null;
    identity.declared_sha = /#([a-f0-9]{40})$/.exec(identity.declared_pin ?? '')?.[1] ?? null;
  } catch (error) { errors.push(`declared pin unreadable: ${String(error)}`); }
  const packagePath = join(root, 'node_modules', pkg);
  try {
    identity.version = JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8')).version ?? null;
    const top = gitText(packagePath, ['rev-parse', '--show-toplevel']);
    if (top !== null && resolve(top) === resolve(packagePath)) identity.loaded_git_head = gitText(packagePath, ['rev-parse', 'HEAD']);
  } catch (error) { errors.push(`package unreadable: ${String(error)}`); }
  try { identity.package_sha256 = regressionPackageHash(packagePath); }
  catch (error) { errors.push(`package not hashed: ${String(error)}`); }
  if (errors.length) identity.error = errors.join('; ');
  identityCache.set(key, identity);
  return identity;
}

/**
 * v2 cost and delivered-token blocks for a run the runner KNOWS sent no paid
 * request and ran no model (hermetic runners, stub transports). Measured
 * zero, not unknown: use null when spend was possible but not recorded.
 */
export function noModelSpend(basis: string): { cost: CostSummary; delivered_tokens: DeliveredTokens } {
  return { cost: { usd: 0, input_tokens: 0, output_tokens: 0, basis }, delivered_tokens: { tokens: 0, basis } };
}

/**
 * A gate override from the environment: a number in (0, 1], or undefined when
 * unset. Anything else throws, so `CAT18_MIN_RECALL=abc` can no longer become
 * NaN and pass every comparison (audit A-23).
 */
export function gateFromEnv(name: string, env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 1) throw new Error(`${name} must be a number in (0, 1], got ${JSON.stringify(raw)}`);
  return value;
}

/** Nearest-rank percentile summary; null for an empty sample. */
export function latencySummary(samplesMs: readonly number[], basis: string): LatencySummary | null {
  const sorted = samplesMs.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return { p50: rank(0.5), p95: rank(0.95), n: sorted.length, basis };
}

/** Default accounting from the v1 core: every distinct errored probe counts once, never as a miss. */
export function deriveAccounting(receipt: Pick<Receipt, 'n_total' | 'n_scored' | 'errors'>): RunAccounting {
  const errors = new Set(receipt.errors.map(e => e.probe_id)).size;
  const attempted = Math.min(receipt.n_total, receipt.n_scored + errors);
  return { planned: receipt.n_total, attempted, scored: receipt.n_scored, errors: Math.min(errors, attempted - receipt.n_scored), misses: null, source: 'derived' };
}

/** Fill every v2 block a runner did not supply. Idempotent on a v2 receipt. */
export function upgradeReceipt(input: Receipt): Receipt {
  return {
    ...input,
    schema_version: RECEIPT_SCHEMA_VERSION,
    accounting: input.accounting ?? deriveAccounting(input),
    cost: input.cost ?? null,
    latency_ms: input.latency_ms ?? null,
    delivered_tokens: input.delivered_tokens ?? null,
    execution: input.execution ?? { source_tree: sourceTreeIdentity(), product: productIdentity(input.product_package ?? 'gbrain') },
  };
}

/** Canonical receipt location for a category run. */
export function receiptPath(category: string, reportsDir = join(process.cwd(), 'eval/reports')): string {
  return join(reportsDir, category, 'receipt.json');
}

/** Machine-local path prefixes a committed receipt must not carry. */
export const MACHINE_LOCAL_PATH = /(?:^|[\s"'=(:,\[])(?:\/home\/[^/\s"']+\/|\/Users\/[^/\s"']+\/|\/root\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|[A-Za-z]:\\Users\\)/;

function scrubString(value: string, prefixes: ReadonlyArray<readonly [string, string]>): string {
  let out = value;
  for (const [prefix, replacement] of prefixes) out = out.split(prefix).join(replacement);
  return out;
}

/**
 * Rewrite checkout, home and temp paths in every string of a JSON value. `extra` prefix pairs (a runner's own
 * known paths, such as a gbrain checkout) apply first, longest prefix first.
 */
export function scrubMachinePaths<T>(value: T, root = REPO_ROOT, home = homedir(), tmp = tmpdir(), extra: ReadonlyArray<readonly [string, string]> = []): T {
  const pairs: Array<readonly [string, string]> = [...[...extra].sort((a, b) => b[0].length - a[0].length), [`${root}/`, ''], [root, '.']];
  if (tmp) pairs.push([`${tmp}/`, '<tmp>/'], ['/tmp/', '<tmp>/']);
  if (home) pairs.push([`${home}/`, '~/']);
  const prefixes = pairs.filter(([prefix]) => prefix.length > 1);
  const visit = (value: unknown): unknown => {
    // Serialize first (Dates and other toJSON values), exactly as JSON.stringify will.
    const v = value && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function' ? (value as { toJSON: () => unknown }).toJSON() : value;
    if (typeof v === 'string') return scrubString(v, prefixes);
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, child]) => [k, visit(child)]));
    return v;
  };
  return visit(value) as T;
}

/** Write a published JSON file with checkout, home and temp paths rewritten, and Capy scratch paths as `<work>/`. */
export function writeScrubbedJson(path: string, value: unknown, home = homedir(), root = REPO_ROOT): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(scrubPublished(value, home, root), null, 2) + '\n');
}

/** The same rewrites for published text, such as a launcher log. */
export function scrubPathsText(text: string, home = homedir(), root = REPO_ROOT): string {
  return scrubPublished(text, home, root);
}

function scrubPublished<T>(value: T, home: string, root: string): T {
  return scrubMachinePaths(value, root, home, tmpdir(), [[`${root}/`, ''], [root, '.'], [`${home}/.capy/work/`, '<work>/']]);
}

/** Atomic write: populate runtime_env, upgrade to v2, scrub machine-local paths, validate, write temp file in the same dir, rename over target. */
export function writeReceipt(path: string, input: Receipt, options?: WriteReceiptOptions): void {
  let runtimeEnv = input.runtime_env;
  if (runtimeEnv === undefined) {
    runtimeEnv = captureRuntimeEnv(options);
  } else if (options && typeof runtimeEnv === 'object' && runtimeEnv !== null && !Array.isArray(runtimeEnv)) {
    runtimeEnv = {
      ...runtimeEnv,
      ...(options.resource_isolation !== undefined ? { resource_isolation: options.resource_isolation } : {}),
      ...(options.resource_floor !== undefined ? { resource_floor: options.resource_floor } : {}),
      ...(options.resource_ceiling_mult !== undefined ? { resource_ceiling_mult: options.resource_ceiling_mult } : {}),
    };
  }
  const receipt = scrubMachinePaths(upgradeReceipt({ ...input, runtime_env: runtimeEnv }), REPO_ROOT, '', '');
  const violations = validateStoredReceipt(receipt);
  if (violations.length > 0) {
    throw new Error(`refusing to write invalid receipt (${receipt.category}): ${violations.join('; ')}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n');
  renameSync(tmp, path);
  try {
    enqueuePostResultHook({
      receiptPath: path,
      category: receipt.category,
      runStatus: receipt.run_status,
      verdict: receipt.verdict,
      sourceHook: 'receipt',
      isDiscoveryOutput: false,
    });
  } catch {
    // Discovery hook runs strictly outside scoring and never disrupts receipt persistence.
  }
}

/** Read + validate. Throws with the violation list on an invalid receipt. */
export function loadReceipt(path: string): Receipt {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const violations = validateStoredReceipt(parsed);
  if (violations.length > 0) throw new Error(`invalid receipt at ${path}: ${violations.join('; ')}`);
  return parsed as Receipt;
}

// ─── Post-result feature-finding hook (zero extra module imports; outside scoring) ───

export interface PostResultHookInput {
  receiptPath: string;
  category: string;
  runStatus: string;
  verdict?: string;
  sourceHook: 'receipt' | 'all' | 'nightly' | 'weekly-line';
  isDiscoveryOutput?: boolean;
  repoRoot?: string;
  queueDir?: string;
  nowUtc?: string;
}

export interface PendingQueueEnvelope {
  contract_version: '1.0.0';
  suite: 'gbrain-evals';
  scope: string;
  run_id: string;
  authoritative_revision: string;
  trigger_kind: 'durable_completion' | 'early_stop';
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  producer_id: string;
  enqueued_at_utc: string;
  retention_expires_at_utc: string;
  is_discovery_output: false;
}

export interface PendingQueueEntry {
  envelope: PendingQueueEnvelope;
  study_rel_path: string;
  /** checkoutId of the checkout study_rel_path is relative to; absent on entries queued before it was recorded. */
  checkout?: string;
  queued_by: string;
  enqueued_at_utc: string;
}

export interface PostResultHookOutcome {
  enqueued: boolean;
  reason: string;
  queue_file?: string;
  envelope?: PendingQueueEnvelope;
}

export interface DerivedArtifactIdentity {
  run_id: string;
  authoritative_revision: string;
  trigger_kind: 'durable_completion' | 'early_stop';
  stopped_or_censored: boolean;
  artifact_kind: 'ws0_receipt' | 'nightly_manifest' | 'weekly_settled';
  /** The result does not name its run, so run_id comes from its folder and changes when it moves. */
  named_by_path: boolean;
}

const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const safeChars = (raw: string) => raw.replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^-+/, '');
/** Keeps an ID within its length limit without letting two long IDs that differ only at the end become the same one. */
const fitId = (id: string, max: number) => (id.length <= max ? id : `${id.slice(0, max - 17)}-${shortHash(id)}`);

export function safeRunId(raw: string): string {
  return fitId(safeChars(raw).replace(/-+$/, ''), 128) || 'run-unnamed';
}

export function safeRevision(raw: string): string {
  const cleaned = safeChars(raw);
  return fitId(cleaned.length >= 7 ? cleaned : `revision-${cleaned}`, 64);
}

/**
 * Returns false for in-progress or mid-run crashed `nightly-night/1` manifests
 * (missing `finished_at`, missing explicit `exit`, or still carrying `pending` suites)
 * so discovery and post-result hooks never claim mid-run `attempt-N` artifacts and
 * permanently quarantine the completed nightly run.
 */
export function isTerminalNightlyManifest(json: Record<string, unknown>): boolean {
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
export const isFakeNight = (json: Record<string, unknown>): boolean => json.schema === 'nightly-night/1' && json.fake === true;

/** A nightly that ended with harness errors still ran to the end unless a suite itself failed or stopped partway. */
function nightlyStoppedEarly(json: Record<string, unknown>): boolean {
  if (json.exit === null || json.exit === undefined) return false;
  const suites = Array.isArray(json.suites) ? (json.suites as Array<{ status?: unknown } | null>) : [];
  return json.exit !== 'NIGHTLY_HARNESS' || suites.length === 0 || suites.some((s) => s?.status === 'error' || s?.status === 'partial');
}

const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

/** Names the run a result belongs to. relPath separates receipts that record no category or no time of their own. */
export function deriveTerminalArtifactIdentity(relPath: string, json: Record<string, unknown>): DerivedArtifactIdentity {
  const identity = (kind: DerivedArtifactIdentity['artifact_kind'], runId: string, revision: string, stopped: boolean): DerivedArtifactIdentity => ({
    run_id: safeRunId(runId),
    authoritative_revision: safeRevision(revision),
    trigger_kind: stopped ? 'early_stop' : 'durable_completion',
    stopped_or_censored: stopped,
    artifact_kind: kind,
    named_by_path: false,
  });
  if (json.schema === 'nightly-night/1') {
    const sha = String(json.sha ?? '00000000').slice(0, 8);
    const attempts = typeof json.attempts === 'number' && Number.isFinite(json.attempts) ? json.attempts : 1;
    const runId = `nightly-${String(json.night ?? 'unknown-night')}-${String(json.tier ?? 'unknown')}-${String(json.ref ?? 'master')}-${sha}`;
    return identity('nightly_manifest', runId, `attempt-${attempts}`, nightlyStoppedEarly(json));
  }
  if (json.schema === 'gbrain-evals/weekly-line-settled/v1') {
    const week = String(json.week ?? 'unknown');
    const steps = json.steps as { harness_failures?: number } | undefined;
    const stopped = (json.no_point !== null && json.no_point !== undefined) || (steps?.harness_failures ?? 0) > 0;
    return identity('weekly_settled', String(json.run_id ?? `weekly-${week}`), `week-${week}`, stopped);
  }
  const category = textOf(json.category);
  const times = [textOf(json.started_at), textOf(json.finished_at) ?? textOf(json.timestamp)].filter((t) => t !== null);
  // A redacted receipt-public.json is the same run as the receipt.json beside it.
  const place = relPath.replace(/receipt-public\.json$/, 'receipt.json');
  const named = textOf(json.run_id) ?? (category && times.length > 0 ? `${category}@${times.join('--')}` : null);
  const byPath = `${category ?? basename(dirname(place))}@${shortHash([place, ...times].join('\n'))}`;
  const runStatus = json.run_status ?? 'completed';
  return {
    ...identity('ws0_receipt', named ?? byPath, textOf(json.revision) ?? 'rev-0001', runStatus !== 'completed' && runStatus !== 'complete'),
    named_by_path: named === null,
  };
}

class LockBusyError extends Error {}

/** True while the process that wrote this lock file is running. Earlier versions of this file held the lock by writing it. */
function heldByEarlierVersion(lockPath: string): boolean {
  let pid: unknown;
  try {
    pid = (JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown } | null)?.pid;
  } catch {
    return false;
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Runs fn while holding an exclusive lock that the kernel releases when its holder exits, however long fn takes.
 * A checkout on an earlier version may share the queue: it waits for this lock, and its own lock file is respected here
 * until its process ends.
 */
function withLockGuard<T>(lockPath: string, waitMs: number, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const guard = new Database(`${lockPath}.guard`, { create: true });
  try {
    try {
      guard.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.ceil(waitMs))}`);
      guard.exec('BEGIN EXCLUSIVE');
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_BUSY') throw new LockBusyError(`state_lock_timeout:${lockPath}`);
      throw err;
    }
    try {
      if (lstatSync(lockPath, { throwIfNoEntry: false })?.isFile()) {
        if (heldByEarlierVersion(lockPath)) throw new LockBusyError(`state_lock_timeout:${lockPath}: held by an earlier version. If none is running, delete this file`);
        rmSync(lockPath);
      }
      return fn();
    } finally {
      guard.exec('ROLLBACK');
    }
  } finally {
    guard.close();
  }
}

/** Waits up to timeoutMs for the lock shared by queue appends, queue drains and state saves, then runs fn. */
export function withFileLock<T>(lockPath: string, fn: () => T, timeoutMs = 5_000): T {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    let acquired = false;
    try {
      return withLockGuard(lockPath, deadline - Date.now(), () => {
        acquired = true;
        return fn();
      });
    } catch (err) {
      if (acquired || !(err instanceof LockBusyError) || Date.now() >= deadline) throw err;
    }
    Bun.sleepSync(15);
  }
}

/** Runs fn only if the lock is free right now, else returns null. */
export function tryWithFileLock<T>(lockPath: string, fn: () => T): T | null {
  let acquired = false;
  try {
    return withLockGuard(lockPath, 0, () => {
      acquired = true;
      return fn();
    });
  } catch (err) {
    if (!acquired && err instanceof LockBusyError) return null;
    throw err;
  }
}

function isRealPathWithinRoot(filePath: string, realRoot: string): string | null {
  try {
    const rp = realpathSync(filePath);
    const rel = relative(realRoot, rp);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
      return null;
    }
    return rp;
  } catch {
    return null;
  }
}

export interface TerminalArtifact extends DerivedArtifactIdentity {
  json: Record<string, unknown>;
  bytes: Buffer;
  /** SHA-256 of the result file. */
  digest: string;
  /** SHA-256 of the result file and the row files beside it. */
  evidence_digest: string;
  /** The row files beside the result: a nightly's outcomes, or a week's answers and judgments. */
  rows: Array<{ file: string; real_path: string; bytes: Buffer; text: string }>;
}

/**
 * Reads a finished result and its row files once. The hook and reconcile both use this, so equal digests mean the
 * bytes being analyzed are the bytes that were queued. Outcomes kept only as outcomes.jsonl.gz digest the same as before
 * they were compressed.
 */
export function readTerminalArtifact(realPath: string, realRoot: string): TerminalArtifact {
  if (!statSync(realPath).isFile()) throw new Error(`not_a_regular_file:${realPath}`);
  const bytes = readFileSync(realPath);
  const raw = bytes.toString('utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_json_artifact');
  const json = parsed as Record<string, unknown>;
  if (!isTerminalNightlyManifest(json)) throw new Error('non_terminal_nightly_manifest');
  if (isFakeNight(json)) throw new Error('fake_night');
  const identity = deriveTerminalArtifactIdentity(relative(realRoot, realPath), json);
  const dir = dirname(realPath);
  const rows: TerminalArtifact['rows'] = [];
  const add = (file: string): boolean => {
    const path = join(dir, file);
    if (!existsSync(path)) return false;
    const real = isRealPathWithinRoot(path, realRoot);
    if (!real) throw new Error(`unsafe_study_symlink_outside_repo:${path}`);
    if (!lstatSync(path).isFile()) throw new Error(`not_a_regular_file:${path}`);
    const rowBytes = readFileSync(real);
    rows.push({ file, real_path: real, bytes: rowBytes, text: (file.endsWith('.gz') ? gunzipSync(rowBytes) : rowBytes).toString('utf8') });
    return true;
  };
  let evidence = raw;
  if (identity.artifact_kind === 'nightly_manifest') {
    if (add('outcomes.jsonl') || add('outcomes.jsonl.gz')) evidence = `${raw}\n${rows[0]!.text}`;
  } else if (identity.artifact_kind === 'weekly_settled' && existsSync(join(dir, 'cells'))) {
    const cells = isRealPathWithinRoot(join(dir, 'cells'), realRoot);
    if (!cells) throw new Error(`unsafe_study_symlink_outside_repo:${join(dir, 'cells')}`);
    for (const cell of readdirSync(cells).sort()) {
      for (const name of ['answers.ndjson', 'judgments.ndjson']) add(join('cells', cell, name));
    }
    if (rows.length > 0) evidence = [raw, ...rows.map((r) => `${r.file.slice('cells/'.length)}\n${r.text}`)].join('\n');
  }
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  return { ...identity, json, bytes, digest: sha256(raw), evidence_digest: sha256(evidence), rows };
}

export const PENDING_QUEUE_NAME = 'pending-queue.jsonl';

/** The queue every hook writes and every command reads: EVAL_FEATURE_FINDING_QUEUE_DIR when set, else under eval/reports. */
export function pendingQueueFile(repoRoot: string, queueDir = process.env.EVAL_FEATURE_FINDING_QUEUE_DIR): string {
  return resolve(repoRoot, queueDir || 'eval/reports/.feature-finding', PENDING_QUEUE_NAME);
}

/** The entry on a queue line, or null for a damaged line: one cut off when its writer was killed, or without its full identity. */
export function parseQueueLine(line: string): PendingQueueEntry | null {
  try {
    const entry = JSON.parse(line) as Partial<PendingQueueEntry> | null;
    const { scope, suite, run_id, authoritative_revision, manifest_digest, evidence_digest, verdict_digest } = entry?.envelope ?? {};
    const identity = [entry?.study_rel_path, scope, suite, run_id, authoritative_revision, manifest_digest, evidence_digest, verdict_digest];
    const whole = identity.every((v) => typeof v === 'string' && v.length > 0);
    return whole ? (entry as PendingQueueEntry) : null;
  } catch {
    return null;
  }
}

/** Tells checkouts that share one queue folder apart without writing a machine path into the queue. */
export function checkoutId(repoRoot: string): string {
  return createHash('sha256').update(realpathSync(repoRoot)).digest('hex').slice(0, 16);
}

/** False for a symlink, hard link, pipe or directory: writing through one could change a receipt or block forever. */
export function isPlainFileOrMissing(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  // A count of 0 is a plain file that another process replaced or removed during this call.
  return st === undefined || (st.isFile() && st.nlink <= 1);
}

/** The first of the queue file and its two lock files that is not a plain file. */
export function unsafeQueuePath(queueFile: string): string | undefined {
  return [queueFile, `${queueFile}.lock`, `${queueFile}.lock.guard`].find((path) => !isPlainFileOrMissing(path));
}

export function enqueuePostResultHook(input: PostResultHookInput): PostResultHookOutcome {
  if (input.isDiscoveryOutput === true) {
    return { enqueued: false, reason: 'recursive_discovery_output_forbidden' };
  }
  if (process.env.EVAL_FEATURE_FINDING_DISABLED === '1') {
    return { enqueued: false, reason: 'disabled_by_env_flag' };
  }
  const rawRepoRoot = input.repoRoot ?? process.env.EVAL_FEATURE_FINDING_REPO_ROOT ?? process.cwd();
  const repoRoot = resolve(rawRepoRoot);
  const sysTmp = resolve(tmpdir());
  const realSysTmp = existsSync(sysTmp) ? realpathSync(sysTmp) : sysTmp;
  if (repoRoot === '/' || repoRoot === sysTmp || (existsSync(repoRoot) && realpathSync(repoRoot) === realSysTmp)) {
    return { enqueued: false, reason: 'unsafe_containment_root_rejected' };
  }
  const absReceipt = resolve(repoRoot, input.receiptPath);
  const relReceipt = relative(repoRoot, absReceipt);
  const insideRepo =
    relReceipt.length > 0 &&
    !isAbsolute(relReceipt) &&
    relReceipt !== '..' &&
    !relReceipt.startsWith('../') &&
    !relReceipt.startsWith('..\\');

  if (!insideRepo) {
    return { enqueued: false, reason: 'external_study_path_outside_repo_skipped' };
  }

  const explicitQueueDir = input.queueDir || process.env.EVAL_FEATURE_FINDING_QUEUE_DIR;
  const inEvalReports = relReceipt.startsWith('eval/reports/');
  const inBenchmarks = relReceipt.startsWith('docs/benchmarks/');
  const underTmp = absReceipt === sysTmp || absReceipt.startsWith(`${sysTmp}/`);
  const inRepoRunnerOut =
    (input.sourceHook === 'nightly' || input.sourceHook === 'weekly-line') && !underTmp;

  if (!explicitQueueDir && !inEvalReports && !inBenchmarks && !inRepoRunnerOut) {
    return { enqueued: false, reason: 'non_report_scratch_path_skipped' };
  }
  if (!existsSync(absReceipt)) {
    return { enqueued: false, reason: 'receipt_not_found' };
  }

  const realRoot = realpathSync(repoRoot);
  // The files beside a link can restrict who may read the result, and they would be lost.
  if (lstatSync(absReceipt).isSymbolicLink()) return { enqueued: false, reason: 'link_not_followed' };
  const realReceipt = isRealPathWithinRoot(absReceipt, realRoot);
  if (!realReceipt) {
    return { enqueued: false, reason: 'external_study_symlink_outside_repo_skipped' };
  }

  let artifact: TerminalArtifact;
  try {
    artifact = readTerminalArtifact(realReceipt, realRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (err instanceof SyntaxError || message === 'invalid_json_artifact') return { enqueued: false, reason: 'invalid_json_artifact' };
    if (message === 'non_terminal_nightly_manifest' || message === 'fake_night') return { enqueued: false, reason: message };
    if (message.startsWith('unsafe_study_symlink_outside_repo:')) return { enqueued: false, reason: 'external_study_symlink_outside_repo_skipped' };
    throw err;
  }
  const nowUtc = input.nowUtc ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const retentionUtc = new Date(Date.parse(nowUtc) + 7 * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');

  const envelope: PendingQueueEnvelope = {
    contract_version: '1.0.0',
    suite: 'gbrain-evals',
    scope: 'gbrain-evals-internal',
    run_id: artifact.run_id,
    authoritative_revision: artifact.authoritative_revision,
    trigger_kind: artifact.trigger_kind,
    // Equal on purpose: a nightly's night.json, like any receipt, is both the manifest and the verdict. evidence_digest also
    // covers its row files.
    manifest_digest: artifact.digest,
    evidence_digest: artifact.evidence_digest,
    verdict_digest: artifact.digest,
    producer_id: `gbrain-evals-${input.sourceHook}`,
    enqueued_at_utc: nowUtc,
    retention_expires_at_utc: retentionUtc,
    is_discovery_output: false,
  };

  const queueFile = pendingQueueFile(repoRoot, explicitQueueDir);
  mkdirSync(dirname(queueFile), { recursive: true });
  const studyRef = relative(realRoot, realReceipt);
  const checkout = checkoutId(realRoot);
  if (unsafeQueuePath(queueFile)) {
    return { enqueued: false, reason: 'queue_path_not_a_regular_file', envelope };
  }

  // Runs inside timed eval processes, so a busy queue skips this entry instead of waiting for it.
  const outcome = tryWithFileLock<PostResultHookOutcome>(`${queueFile}.lock`, () => {
    // Deduplicate identical (checkout, scope, suite, study_rel_path, run_id, evidence_digest) so writeReceipt + all.ts never double-enqueue.
    const queued = existsSync(queueFile) ? readFileSync(queueFile, 'utf8') : '';
    // A damaged line is no duplicate. It stays queued until a person has looked at it.
    for (const prev of queued.split('\n').filter(Boolean).map(parseQueueLine)) {
      if (
        prev?.study_rel_path === studyRef &&
        prev.checkout === checkout &&
        prev.envelope.scope === envelope.scope &&
        prev.envelope.suite === envelope.suite &&
        prev.envelope.evidence_digest === envelope.evidence_digest &&
        prev.envelope.run_id === envelope.run_id
      ) {
        return { enqueued: false, reason: 'already_queued_duplicate', queue_file: queueFile, envelope };
      }
    }

    const entry: PendingQueueEntry = {
      envelope,
      study_rel_path: studyRef,
      checkout,
      queued_by: input.sourceHook,
      enqueued_at_utc: nowUtc,
    };
    // A write cut off by a crash or a full disk leaves a line with no newline. Ending it first keeps this entry whole.
    const cutOff = queued.length > 0 && !queued.endsWith('\n');
    appendFileSync(queueFile, (cutOff ? '\n' : '') + JSON.stringify(entry) + '\n');
    return { enqueued: true, reason: 'enqueued', queue_file: queueFile, envelope };
  });
  return outcome ?? { enqueued: false, reason: 'queue_busy_skipped', queue_file: queueFile, envelope };
}

if (import.meta.main) {
  const [command, file] = process.argv.slice(2);
  if (command !== 'scrub' || !file) {
    console.error('usage: bun eval/runner/receipt.ts scrub <receipt.json>');
    process.exit(2);
  }
  writeFileSync(file, JSON.stringify(scrubMachinePaths(JSON.parse(readFileSync(file, 'utf8'))), null, 2) + '\n');
}

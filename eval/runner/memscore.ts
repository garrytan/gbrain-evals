/**
 * Unified MemScore 3-Tuple Aggregator & Formatter (sb2-11 / D1, GST-5490).
 *
 * One authoritative implementation shared by:
 *   - eval/runner/longmemeval.ts (per-question search timing + retrieved context tokens)
 *   - eval/runner/longmemeval-aggregate.ts (NDJSON aggregation + receipt/markdown)
 *   - eval/runner/scoreboard.ts (campaign scoreboard JSON + report + explain)
 *
 * Reuses token-counting helpers from eval/runner/transcript-context-metrics.ts
 * (zero duplicate tokenizers). Enforces every sb2-11 D1 rigor invariant:
 *   1. Explicit quality labeling: never substitutes recall_all@k into an unlabeled
 *      "accuracy" slot (distinguishes `qa_accuracy` vs `recall_all@k`).
 *   2. Pure search latency isolation: `search_latency_ms` measures search alone
 *      (never reset/import/reader wall time), and missing legacy latency is
 *      NEVER imputed as 0 (emits null when n_observed === 0).
 *   3. Strictly unmixed token axes: primary `retrieved_context_tokens`
 *      (deterministic estimator over rendered retrieved context across
 *      retrieval-only & QA runs) is NEVER averaged with diagnostic
 *      `reader_input_tokens` (provider prompt tokens).
 *   4. Per-axis accounting (`n_expected`, `n_observed`, `n_missing`) with
 *      `complete: false` whenever telemetry is missing, rows are short, or
 *      config / token basis / engine / host are mixed.
 *   5. Engine kind (`pglite` | `postgres` | `rust`) + deterministic hardware/OS
 *      `host_fingerprint` (zero hostname/username PII), refusing cross-machine
 *      latency comparisons fail-closed.
 */

import { createHash } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { percentile } from './metrics.ts';
import {
  defaultTokenCounter,
  estimateTokensCharDiv4,
  resolveTokenCounterKind,
  type TokenCounter,
  type TokenCounterKind,
} from './transcript-context-metrics.ts';

export const MEMSCORE_SCHEMA = 'gbrain-evals/memscore/v1' as const;

export const VALID_ENGINE_KINDS = ['pglite', 'postgres', 'rust', 'unknown'] as const;
export type EngineKind = (typeof VALID_ENGINE_KINDS)[number];

export interface HostFingerprint {
  /** 16-char sha256 prefix over platform/arch/cpu model/cpu count/memory GiB/runtime (no PII/hostname). */
  fingerprint: string;
  /** Scope of the digest: 'hardware_runtime_class' by default, or 'instance' when instance_id is supplied. */
  fingerprint_scope?: 'hardware_runtime_class' | 'instance';
  platform: string;
  arch: string;
  cpu_model: string;
  cpu_count: number;
  memory_gb: number;
  runtime: string;
}

export interface MemScoreAxisAccounting {
  n_expected: number;
  n_observed: number;
  n_missing: number;
}

export interface MemScoreQualityAxis extends MemScoreAxisAccounting {
  /** Mean score in [0, 1], or null when n_observed === 0. */
  value: number | null;
}

export interface MemScoreLatencyAxis extends MemScoreAxisAccounting {
  /** Pure search call latency alone (excluding reset/import/reader). Never imputed as 0. */
  p50_ms: number | null;
  p95_ms: number | null;
  mean_ms: number | null;
  /** Legacy wall-time diagnostic (reset+import+search or answer+retrieval), strictly separate from search_latency_ms. */
  legacy_wall_p50_ms: number | null;
  legacy_wall_p95_ms: number | null;
}

export interface MemScoreTokenAxis extends MemScoreAxisAccounting {
  /** Deterministic token-counter basis from transcript-context-metrics.ts. */
  basis: TokenCounterKind | 'mixed' | 'unknown';
  mean: number | null;
  p50: number | null;
  p95: number | null;
}

export interface MemScoreReaderTokenAxis extends MemScoreAxisAccounting {
  /** Exact provider-reported reader input tokens (strictly diagnostic; never averaged into retrieved_context_tokens). */
  basis: 'provider_reader_input_tokens';
  mean: number | null;
  p50: number | null;
  p95: number | null;
  /** Count of rows where no reader ran by design (retrieval-only, abstention, or does_not_fit). */
  n_not_applicable: number;
}

export interface MemScoreBlock {
  schema: typeof MEMSCORE_SCHEMA;
  /** Explicit quality metric identifier (e.g. 'qa_accuracy' or 'recall_all@5'). Never unlabeled. */
  quality_metric: string;
  /** Short human label printed inside `MemScore (<label>): ...` (e.g. 'QA' or 'recall_all@5'). */
  quality_label: string;
  quality: MemScoreQualityAxis;
  search_latency_ms: MemScoreLatencyAxis;
  retrieved_context_tokens: MemScoreTokenAxis;
  reader_input_tokens: MemScoreReaderTokenAxis;
  /** True ONLY when every required axis has 0 missing, config is unmixed, token basis is unmixed, and engine/host are homogeneous & known. */
  complete: boolean;
  incomplete_reasons: string[];
  engine_kind: EngineKind;
  host_fingerprint: HostFingerprint | null;
  mixed_config: boolean;
  mixed_token_basis: boolean;
  mixed_environment: boolean;
  /** Canonical one-line formatted 3-tuple string. */
  formatted: string;
}

export interface MemScoreSampleRow {
  /** Quality score in [0, 1] when observed for this row; null/undefined if missing/excluded. */
  quality_value?: number | null;
  /** True if this row is excluded from quality denominator by protocol (e.g. LongMemEval _abs or preregistered exclusion). */
  quality_excluded?: boolean;
  /** Isolated pure search latency in ms (excluding reset, import, reader). */
  search_latency_ms?: number | null;
  /** Legacy wall-time latency in ms (kept strictly separate as diagnostic; never substituted into search_latency_ms). */
  legacy_wall_latency_ms?: number | null;
  /** True if this row failed before search started (excluded from search-expected count only if marked pre_search_failure). */
  pre_search_failure?: boolean;
  /** Primary unmixed token axis: deterministic count over rendered retrieved context. */
  retrieved_context_tokens?: number | null;
  /** Token counter basis used for retrieved_context_tokens. */
  retrieved_context_token_basis?: TokenCounterKind | null;
  /** Diagnostic secondary token axis: exact provider-reported reader input tokens (never averaged into retrieved_context_tokens). */
  reader_input_tokens?: number | null;
  /** True when a reader was expected to run on this row (QA mode and not a deterministic no-reader abstention). */
  reader_expected?: boolean;
  /** Engine kind stamped on this row. */
  engine_kind?: EngineKind | null;
  /** Host fingerprint string or object stamped on this row. */
  host_fingerprint?: HostFingerprint | string | null;
}

export interface ComputeMemScoreOptions {
  quality_metric: string;
  quality_label?: string;
  /** Expected total rows for completeness (defaults to rows.length when omitted). */
  expected_rows?: number | null;
  /** Expected quality-denominator rows (defaults to non-excluded rows, scaled up if expected_rows > rows.length). */
  expected_quality_rows?: number | null;
  /** True when rows come from mixed run_config_hash / pipeline configurations. */
  mixed_config?: boolean;
  /** Fallback engine_kind when rows omit per-row stamps. */
  default_engine_kind?: EngineKind;
  /** Fallback host_fingerprint when rows omit per-row stamps. */
  default_host_fingerprint?: HostFingerprint | null;
  /** Require reader_input_tokens telemetry to be complete when reader_expected rows exist (true in QA mode). */
  require_reader_tokens?: boolean;
  /** Additional caller-supplied completeness blockers (e.g. missing readers on a scoreboard cell). */
  extra_incomplete_reasons?: readonly string[];
}

export interface RetrievedChunkLike {
  slug?: string;
  chunk_text?: string;
  text?: string;
  content?: string;
}

export interface MemScoreLatencyComparison {
  comparable: boolean;
  refusal_reasons: string[];
  same_host: boolean;
  /** Distinguishes same-VM instance identity from matching hardware/runtime class only. */
  host_match_scope: 'instance' | 'hardware_runtime_class' | 'none';
  same_engine: boolean;
  engines: [EngineKind, EngineKind];
  hosts: [string | null, string | null];
  p50_delta_ms: number | null;
  p95_delta_ms: number | null;
  p50_ratio: number | null;
  p95_ratio: number | null;
}

export class CrossMachineLatencyError extends Error {
  constructor(
    message: string,
    readonly comparison: MemScoreLatencyComparison,
  ) {
    super(message);
    this.name = 'CrossMachineLatencyError';
  }
}

// ─── Deterministic Host Fingerprint (Zero PII) ──────────────────────

let cachedHostFingerprint: HostFingerprint | null = null;

/**
 * Computes a deterministic hardware + OS + runtime fingerprint without
 * hostnames, usernames, IP addresses, or paths (public-repo safe per R34).
 */
export function collectHostFingerprint(
  overrides: Partial<Omit<HostFingerprint, 'fingerprint'>> & { instance_id?: string } = {},
): HostFingerprint {
  const isDefault = Object.keys(overrides).length === 0;
  if (isDefault && cachedHostFingerprint) return cachedHostFingerprint;

  const cpuList = cpus();
  const platform = overrides.platform ?? process.platform;
  const arch = overrides.arch ?? process.arch;
  const cpu_model = (overrides.cpu_model ?? cpuList[0]?.model ?? 'unknown').trim().replace(/\s+/g, ' ');
  const cpu_count = overrides.cpu_count ?? cpuList.length;
  const memory_gb = overrides.memory_gb ?? Math.max(1, Math.round(totalmem() / (1024 ** 3)));
  const bunVer = typeof (globalThis as { Bun?: { version?: string } }).Bun?.version === 'string'
    ? `bun-${(globalThis as { Bun?: { version?: string } }).Bun!.version}`
    : `node-${process.version}`;
  const runtime = overrides.runtime ?? bunVer;
  const instanceId = typeof overrides.instance_id === 'string' && overrides.instance_id.trim()
    ? overrides.instance_id.trim()
    : undefined;
  const fingerprint_scope: HostFingerprint['fingerprint_scope'] = instanceId
    ? 'instance'
    : (overrides.fingerprint_scope ?? 'hardware_runtime_class');

  const preimage = instanceId
    ? JSON.stringify({ platform, arch, cpu_model, cpu_count, memory_gb, runtime, instance_id: instanceId })
    : JSON.stringify({ platform, arch, cpu_model, cpu_count, memory_gb, runtime });
  const fingerprint = createHash('sha256').update(preimage).digest('hex').slice(0, 16);
  const out: HostFingerprint = { fingerprint, fingerprint_scope, platform, arch, cpu_model, cpu_count, memory_gb, runtime };
  if (isDefault) cachedHostFingerprint = out;
  return out;
}

export function normalizeEngineKind(raw: unknown): EngineKind {
  if (typeof raw !== 'string') return 'unknown';
  const s = raw.trim().toLowerCase();
  if (s === 'pglite' || s === 'postgres' || s === 'rust') return s;
  if (s === 'postgresql' || s === 'pg') return 'postgres';
  return 'unknown';
}

// ─── Retrieved Context Token Estimation (Reuses #757 Helpers) ───────

/**
 * Deterministically renders retrieved chunks into a canonical text body for
 * consistent `retrieved_context_tokens` estimation across retrieval-only and QA runs.
 */
export function renderRetrievedContext(chunks: readonly RetrievedChunkLike[]): string {
  const parts: string[] = [];
  for (const ch of chunks) {
    const body = typeof ch.chunk_text === 'string'
      ? ch.chunk_text
      : typeof ch.text === 'string'
        ? ch.text
        : typeof ch.content === 'string'
          ? ch.content
          : '';
    const slug = typeof ch.slug === 'string' && ch.slug.trim().length > 0 ? ch.slug.trim() : '';
    if (slug && body) parts.push(`[${slug}]\n${body}`);
    else if (body) parts.push(body);
    else if (slug) parts.push(`[${slug}]`);
  }
  return parts.join('\n\n');
}

/**
 * Estimates `retrieved_context_tokens` using the shared deterministic token
 * counter from `eval/runner/transcript-context-metrics.ts` (zero duplication).
 */
export function estimateRetrievedContextTokens(
  input: string | readonly RetrievedChunkLike[],
  counter: TokenCounter = defaultTokenCounter,
): { tokens: number; basis: TokenCounterKind } {
  const text = typeof input === 'string' ? input : renderRetrievedContext(input);
  const tokens = text.length === 0 ? 0 : counter(text);
  return {
    tokens: Number.isFinite(tokens) && tokens >= 0 ? Math.round(tokens) : 0,
    basis: resolveTokenCounterKind(counter),
  };
}

// ─── Numeric Helpers ────────────────────────────────────────────────

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function meanOrNull(vals: readonly number[]): number | null {
  if (vals.length === 0) return null;
  return vals.reduce((acc, x) => acc + x, 0) / vals.length;
}

function pctlOrNull(vals: readonly number[], p: number): number | null {
  if (vals.length === 0) return null;
  const v = percentile([...vals], p);
  return Number.isFinite(v) ? v : null;
}

function defaultQualityLabel(metric: string): string {
  if (metric === 'qa_accuracy') return 'QA';
  if (metric === 'recall_all_at_5') return 'recall_all@5';
  if (metric === 'recall_all_at_10') return 'recall_all@10';
  return metric;
}

// ─── Authoritative MemScore 3-Tuple Aggregator ──────────────────────

export function computeMemScore(
  rows: readonly MemScoreSampleRow[],
  options: ComputeMemScoreOptions,
): MemScoreBlock {
  const qualityMetric = options.quality_metric.trim();
  if (!qualityMetric || qualityMetric.toLowerCase() === 'accuracy') {
    throw new Error(
      `MemScore requires an explicit quality_metric (e.g. "qa_accuracy" or "recall_all@5"), never an unlabeled "${options.quality_metric}"`,
    );
  }
  const qualityLabel = options.quality_label ?? defaultQualityLabel(qualityMetric);
  const mixedConfig = options.mixed_config === true;

  const expectedTotal = typeof options.expected_rows === 'number' && Number.isFinite(options.expected_rows) && options.expected_rows >= 0
    ? Math.max(Math.round(options.expected_rows), rows.length)
    : rows.length;
  const missingWholeRows = Math.max(0, expectedTotal - rows.length);

  // 1. Quality axis
  const nonExcludedRows = rows.filter(r => r.quality_excluded !== true);
  const qualityVals: number[] = [];
  for (const r of nonExcludedRows) {
    if (isFiniteNonNeg(r.quality_value)) qualityVals.push(r.quality_value);
  }
  const qualityExpected = typeof options.expected_quality_rows === 'number' && Number.isFinite(options.expected_quality_rows)
    ? Math.max(Math.round(options.expected_quality_rows), nonExcludedRows.length)
    : nonExcludedRows.length + missingWholeRows;
  const qualityObserved = qualityVals.length;
  const qualityMissing = Math.max(0, qualityExpected - qualityObserved);
  const qualityMean = meanOrNull(qualityVals);

  // 2. Pure search latency axis (NEVER substitutes legacy wall latency or imputes 0)
  const searchEligibleRows = rows.filter(r => r.pre_search_failure !== true);
  const searchLatencies: number[] = [];
  const legacyWallLatencies: number[] = [];
  for (const r of searchEligibleRows) {
    if (isFiniteNonNeg(r.search_latency_ms)) {
      searchLatencies.push(r.search_latency_ms);
    }
    if (isFiniteNonNeg(r.legacy_wall_latency_ms)) {
      legacyWallLatencies.push(r.legacy_wall_latency_ms);
    }
  }
  const searchExpected = searchEligibleRows.length + missingWholeRows;
  const searchObserved = searchLatencies.length;
  const searchMissing = Math.max(0, searchExpected - searchObserved);

  // 3. Primary unmixed token axis: retrieved_context_tokens (NEVER mixed with reader_input_tokens)
  const retrievedTokens: number[] = [];
  const observedBases = new Set<TokenCounterKind>();
  let unstampedTokenBasisRows = 0;
  for (const r of searchEligibleRows) {
    if (isFiniteNonNeg(r.retrieved_context_tokens)) {
      retrievedTokens.push(r.retrieved_context_tokens);
      if (r.retrieved_context_token_basis) {
        observedBases.add(r.retrieved_context_token_basis);
      } else {
        unstampedTokenBasisRows++;
      }
    }
  }
  const retrievedExpected = searchEligibleRows.length + missingWholeRows;
  const retrievedObserved = retrievedTokens.length;
  const retrievedMissing = Math.max(0, retrievedExpected - retrievedObserved);
  const mixedTokenBasis = observedBases.size > 1 || (observedBases.size >= 1 && unstampedTokenBasisRows > 0);
  const tokenBasis: TokenCounterKind | 'mixed' | 'unknown' = mixedTokenBasis
    ? 'mixed'
    : observedBases.size === 1 && unstampedTokenBasisRows === 0
      ? [...observedBases][0]!
      : 'unknown';

  // 4. Secondary diagnostic token axis: reader_input_tokens (strictly separate!)
  const readerTokens: number[] = [];
  let readerExpectedRows = 0;
  let readerNotApplicable = 0;
  for (const r of rows) {
    if (r.reader_expected === true) {
      readerExpectedRows++;
      if (isFiniteNonNeg(r.reader_input_tokens)) {
        readerTokens.push(r.reader_input_tokens);
      }
    } else if (isFiniteNonNeg(r.reader_input_tokens)) {
      readerExpectedRows++;
      readerTokens.push(r.reader_input_tokens);
    } else {
      readerNotApplicable++;
    }
  }
  const readerExpected = readerExpectedRows + (options.require_reader_tokens ? missingWholeRows : 0);
  const readerObserved = readerTokens.length;
  const readerMissing = Math.max(0, readerExpected - readerObserved);

  // 5. Engine kind + host fingerprint provenance
  const rowEngines = new Set<EngineKind>();
  const rowHostStrings = new Set<string>();
  let resolvedHostObj: HostFingerprint | null = null;
  let unstampedEngineRows = 0;
  let unstampedHostRows = 0;

  for (const r of rows) {
    if (r.engine_kind !== undefined && r.engine_kind !== null) {
      const ek = normalizeEngineKind(r.engine_kind);
      if (ek !== 'unknown') rowEngines.add(ek);
      else unstampedEngineRows++;
    } else {
      unstampedEngineRows++;
    }
    if (r.host_fingerprint !== undefined && r.host_fingerprint !== null) {
      if (typeof r.host_fingerprint === 'string') {
        const s = r.host_fingerprint.trim();
        if (s) rowHostStrings.add(s);
        else unstampedHostRows++;
      } else if (typeof r.host_fingerprint === 'object' && typeof r.host_fingerprint.fingerprint === 'string' && r.host_fingerprint.fingerprint.trim()) {
        rowHostStrings.add(r.host_fingerprint.fingerprint.trim());
        resolvedHostObj ??= r.host_fingerprint;
      } else {
        unstampedHostRows++;
      }
    } else {
      unstampedHostRows++;
    }
  }

  const mixedEngine = rowEngines.size > 1 || (rowEngines.size === 1 && unstampedEngineRows > 0);
  const mixedHost = rowHostStrings.size > 1 || (rowHostStrings.size === 1 && unstampedHostRows > 0);
  const mixedEnvironment = mixedEngine || mixedHost;

  const engineKind: EngineKind = mixedEngine
    ? 'unknown'
    : rowEngines.size === 1
      ? [...rowEngines][0]!
      : normalizeEngineKind(options.default_engine_kind ?? 'unknown');

  let hostFingerprint: HostFingerprint | null = null;
  if (!mixedHost) {
    if (resolvedHostObj) {
      hostFingerprint = resolvedHostObj;
    } else if (rowHostStrings.size === 1) {
      const fp = [...rowHostStrings][0]!;
      hostFingerprint = options.default_host_fingerprint && options.default_host_fingerprint.fingerprint === fp
        ? options.default_host_fingerprint
        : {
            fingerprint: fp,
            platform: 'unknown',
            arch: 'unknown',
            cpu_model: 'unknown',
            cpu_count: 0,
            memory_gb: 0,
            runtime: 'unknown',
          };
    } else if (rows.length === 0 || unstampedHostRows === rows.length) {
      hostFingerprint = options.default_host_fingerprint ?? null;
    }
  }

  // 6. Completeness gate (suppress complete: true on ANY missing telemetry or mixed config/basis/env)
  const incompleteReasons: string[] = [];
  if (expectedTotal === 0) {
    incompleteReasons.push('no rows observed');
  }
  if (missingWholeRows > 0) {
    incompleteReasons.push(`missing ${missingWholeRows}/${expectedTotal} expected row(s)`);
  }
  if (qualityMissing > 0) {
    incompleteReasons.push(`missing ${qualityMetric} on ${qualityMissing}/${qualityExpected} row(s)`);
  }
  if (searchMissing > 0) {
    incompleteReasons.push(`missing search_latency_ms on ${searchMissing}/${searchExpected} row(s)`);
  }
  if (retrievedMissing > 0) {
    incompleteReasons.push(`missing retrieved_context_tokens on ${retrievedMissing}/${retrievedExpected} row(s)`);
  }
  if (options.require_reader_tokens && readerMissing > 0) {
    incompleteReasons.push(`missing reader_input_tokens on ${readerMissing}/${readerExpected} reader row(s)`);
  }
  if (mixedConfig) {
    incompleteReasons.push('mixed run_config_hash across rows');
  }
  if (mixedTokenBasis) {
    const labels: string[] = [...observedBases].sort();
    if (unstampedTokenBasisRows > 0) labels.push(`unstamped(${unstampedTokenBasisRows})`);
    incompleteReasons.push(`mixed retrieved_context_tokens bases (${labels.join(', ')})`);
  }
  if (retrievedObserved > 0 && tokenBasis === 'unknown') {
    incompleteReasons.push('unknown retrieved_context_token_basis');
  }
  if (expectedTotal > 0 && (qualityObserved === 0 || searchObserved === 0 || retrievedObserved === 0)) {
    const emptyAxes: string[] = [];
    if (qualityObserved === 0) emptyAxes.push(qualityMetric);
    if (searchObserved === 0) emptyAxes.push('search_latency_ms');
    if (retrievedObserved === 0) emptyAxes.push('retrieved_context_tokens');
    incompleteReasons.push(`no measured observations on ${emptyAxes.join(', ')}`);
  }
  if (mixedEngine) {
    incompleteReasons.push('mixed engine_kind across rows');
  }
  if (mixedHost) {
    incompleteReasons.push('mixed host_fingerprint across rows');
  }
  if (rows.length > 0 && engineKind === 'unknown') {
    incompleteReasons.push('unknown engine_kind');
  }
  if (rows.length > 0 && hostFingerprint === null) {
    incompleteReasons.push('missing host_fingerprint');
  }
  for (const extraReason of options.extra_incomplete_reasons ?? []) {
    if (extraReason && !incompleteReasons.includes(extraReason)) {
      incompleteReasons.push(extraReason);
    }
  }

  const blockBase: Omit<MemScoreBlock, 'formatted'> = {
    schema: MEMSCORE_SCHEMA,
    quality_metric: qualityMetric,
    quality_label: qualityLabel,
    quality: {
      n_expected: qualityExpected,
      n_observed: qualityObserved,
      n_missing: qualityMissing,
      value: qualityMean === null ? null : round6(qualityMean),
    },
    search_latency_ms: {
      n_expected: searchExpected,
      n_observed: searchObserved,
      n_missing: searchMissing,
      p50_ms: pctlOrNull(searchLatencies, 50) === null ? null : round3(pctlOrNull(searchLatencies, 50)!),
      p95_ms: pctlOrNull(searchLatencies, 95) === null ? null : round3(pctlOrNull(searchLatencies, 95)!),
      mean_ms: meanOrNull(searchLatencies) === null ? null : round3(meanOrNull(searchLatencies)!),
      legacy_wall_p50_ms: pctlOrNull(legacyWallLatencies, 50) === null ? null : round3(pctlOrNull(legacyWallLatencies, 50)!),
      legacy_wall_p95_ms: pctlOrNull(legacyWallLatencies, 95) === null ? null : round3(pctlOrNull(legacyWallLatencies, 95)!),
    },
    retrieved_context_tokens: {
      n_expected: retrievedExpected,
      n_observed: retrievedObserved,
      n_missing: retrievedMissing,
      basis: tokenBasis,
      mean: meanOrNull(retrievedTokens) === null ? null : round3(meanOrNull(retrievedTokens)!),
      p50: pctlOrNull(retrievedTokens, 50) === null ? null : round3(pctlOrNull(retrievedTokens, 50)!),
      p95: pctlOrNull(retrievedTokens, 95) === null ? null : round3(pctlOrNull(retrievedTokens, 95)!),
    },
    reader_input_tokens: {
      n_expected: readerExpected,
      n_observed: readerObserved,
      n_missing: readerMissing,
      basis: 'provider_reader_input_tokens',
      mean: meanOrNull(readerTokens) === null ? null : round3(meanOrNull(readerTokens)!),
      p50: pctlOrNull(readerTokens, 50) === null ? null : round3(pctlOrNull(readerTokens, 50)!),
      p95: pctlOrNull(readerTokens, 95) === null ? null : round3(pctlOrNull(readerTokens, 95)!),
      n_not_applicable: readerNotApplicable,
    },
    complete: incompleteReasons.length === 0,
    incomplete_reasons: incompleteReasons,
    engine_kind: engineKind,
    host_fingerprint: hostFingerprint,
    mixed_config: mixedConfig,
    mixed_token_basis: mixedTokenBasis,
    mixed_environment: mixedEnvironment,
  };

  return {
    ...blockBase,
    formatted: formatMemScoreLine(blockBase),
  };
}

// ─── Cross-Machine Latency Comparison Guard ─────────────────────────

/**
 * Compares search latency between two MemScore blocks while strictly refusing
 * cross-machine comparisons (missing or mismatched host_fingerprint), mixed
 * environments, mixed configs, or missing search_latency_ms observations.
 */
export function compareMemScoreLatency(
  baseline: MemScoreBlock,
  candidate: MemScoreBlock,
): MemScoreLatencyComparison {
  const hostA = baseline.host_fingerprint?.fingerprint ?? null;
  const hostB = candidate.host_fingerprint?.fingerprint ?? null;
  const reasons: string[] = [];

  if (!hostA || !hostB) {
    reasons.push(
      `missing host_fingerprint (baseline=${hostA ?? 'none'}, candidate=${hostB ?? 'none'}); cross-machine latency comparison refused`,
    );
  } else if (hostA !== hostB) {
    reasons.push(
      `cross-machine latency comparison refused: host_fingerprint mismatch (${hostA} vs ${hostB})`,
    );
  }
  if (baseline.mixed_environment || candidate.mixed_environment) {
    reasons.push('mixed host/engine environment within one or both MemScore blocks');
  }
  if (baseline.mixed_config || candidate.mixed_config) {
    reasons.push('mixed run_config_hash within one or both MemScore blocks');
  }
  if (baseline.search_latency_ms.p50_ms === null || candidate.search_latency_ms.p50_ms === null) {
    reasons.push('missing pure search_latency_ms telemetry on one or both MemScore blocks');
  }
  if (baseline.search_latency_ms.n_missing > 0 || candidate.search_latency_ms.n_missing > 0) {
    reasons.push(
      `incomplete search_latency_ms telemetry (baseline missing=${baseline.search_latency_ms.n_missing}/${baseline.search_latency_ms.n_expected}, candidate missing=${candidate.search_latency_ms.n_missing}/${candidate.search_latency_ms.n_expected}); partial latency comparison refused`,
    );
  }

  const scopeA = baseline.host_fingerprint?.fingerprint_scope ?? null;
  const scopeB = candidate.host_fingerprint?.fingerprint_scope ?? null;
  if (hostA && hostB && hostA === hostB && scopeA && scopeB && scopeA !== scopeB) {
    reasons.push(`host_fingerprint scope mismatch (${scopeA} vs ${scopeB}); latency comparison refused`);
  }

  const sameHost = Boolean(hostA && hostB && hostA === hostB && (!scopeA || !scopeB || scopeA === scopeB));
  const hostMatchScope: MemScoreLatencyComparison['host_match_scope'] = !sameHost
    ? 'none'
    : scopeA === 'instance' && scopeB === 'instance'
      ? 'instance'
      : 'hardware_runtime_class';
  const sameEngine = baseline.engine_kind !== 'unknown' && baseline.engine_kind === candidate.engine_kind;
  const comparable = reasons.length === 0;

  if (!comparable) {
    return {
      comparable: false,
      refusal_reasons: reasons,
      same_host: sameHost,
      host_match_scope: hostMatchScope,
      same_engine: sameEngine,
      engines: [baseline.engine_kind, candidate.engine_kind],
      hosts: [hostA, hostB],
      p50_delta_ms: null,
      p95_delta_ms: null,
      p50_ratio: null,
      p95_ratio: null,
    };
  }

  const baseP50 = baseline.search_latency_ms.p50_ms!;
  const candP50 = candidate.search_latency_ms.p50_ms!;
  const baseP95 = baseline.search_latency_ms.p95_ms;
  const candP95 = candidate.search_latency_ms.p95_ms;

  return {
    comparable: true,
    refusal_reasons: [],
    same_host: true,
    host_match_scope: hostMatchScope,
    same_engine: sameEngine,
    engines: [baseline.engine_kind, candidate.engine_kind],
    hosts: [hostA, hostB],
    p50_delta_ms: round3(candP50 - baseP50),
    p95_delta_ms: baseP95 !== null && candP95 !== null ? round3(candP95 - baseP95) : null,
    p50_ratio: baseP50 > 0 ? round6(candP50 / baseP50) : null,
    p95_ratio: baseP95 !== null && candP95 !== null && baseP95 > 0 ? round6(candP95 / baseP95) : null,
  };
}

/** Fail-closed wrapper around compareMemScoreLatency: throws CrossMachineLatencyError if not comparable. */
export function assertComparableMemScoreLatency(
  baseline: MemScoreBlock,
  candidate: MemScoreBlock,
): MemScoreLatencyComparison {
  const cmp = compareMemScoreLatency(baseline, candidate);
  if (!cmp.comparable) {
    throw new CrossMachineLatencyError(cmp.refusal_reasons.join('; '), cmp);
  }
  return cmp;
}

// ─── Authoritative Formatters ───────────────────────────────────────

function fmtMsVal(ms: number | null): string {
  if (ms === null) return '—';
  return ms >= 100 ? `${Math.round(ms)}ms` : `${ms.toFixed(1)}ms`;
}

/**
 * Formats one authoritative MemScore 3-tuple line:
 *   MemScore (QA): 86.0% / 145ms p50 (290ms p95) / 1823tok
 *   MemScore (recall_all@5): 92.4% / 42.0ms p50 (85.0ms p95) / 1410tok
 */
export function formatMemScoreLine(block: Omit<MemScoreBlock, 'formatted'>): string {
  const qStr = block.quality.value === null ? '—' : `${(block.quality.value * 100).toFixed(1)}%`;
  const latStr = block.search_latency_ms.p50_ms === null
    ? '—'
    : `${fmtMsVal(block.search_latency_ms.p50_ms)} p50 (${fmtMsVal(block.search_latency_ms.p95_ms)} p95)`;
  const tokStr = block.retrieved_context_tokens.mean === null
    ? '—'
    : `${Math.round(block.retrieved_context_tokens.mean)}tok`;
  const readerSuffix = block.reader_input_tokens.mean !== null
    ? ` [reader: ${Math.round(block.reader_input_tokens.mean)}tok]`
    : '';
  const statusSuffix = block.complete ? '' : ' [incomplete]';
  return `MemScore (${block.quality_label}): ${qStr} / ${latStr} / ${tokStr}${readerSuffix}${statusSuffix}`;
}

export interface MemScoreTableEntry {
  name: string;
  memscore: MemScoreBlock;
}

export function formatMemScoreMarkdownTable(entries: readonly MemScoreTableEntry[]): string {
  if (entries.length === 0) return '(no MemScore entries)';
  const lines = [
    '| Row | Metric | Quality (obs/exp) | Search p50 / p95 (obs/exp) | Retrieved Context Tokens (obs/exp) | Reader Input Tokens (diag) | Engine | Host | Complete |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const { name, memscore: m } of entries) {
    const q = m.quality.value === null
      ? `— (${m.quality.n_observed}/${m.quality.n_expected})`
      : `${(m.quality.value * 100).toFixed(1)}% (${m.quality.n_observed}/${m.quality.n_expected})`;
    const lat = m.search_latency_ms.p50_ms === null
      ? `— (${m.search_latency_ms.n_observed}/${m.search_latency_ms.n_expected})`
      : `${fmtMsVal(m.search_latency_ms.p50_ms)} / ${fmtMsVal(m.search_latency_ms.p95_ms)} (${m.search_latency_ms.n_observed}/${m.search_latency_ms.n_expected})`;
    const tok = m.retrieved_context_tokens.mean === null
      ? `— (${m.retrieved_context_tokens.n_observed}/${m.retrieved_context_tokens.n_expected})`
      : `${Math.round(m.retrieved_context_tokens.mean)} tok [${m.retrieved_context_tokens.basis}] (${m.retrieved_context_tokens.n_observed}/${m.retrieved_context_tokens.n_expected})`;
    const reader = m.reader_input_tokens.mean === null
      ? '—'
      : `${Math.round(m.reader_input_tokens.mean)} tok (${m.reader_input_tokens.n_observed}/${m.reader_input_tokens.n_expected})`;
    const host = m.host_fingerprint?.fingerprint ?? '—';
    const complete = m.complete ? 'yes' : `no (${m.incomplete_reasons[0] ?? 'incomplete'})`;
    lines.push(`| ${name} | ${m.quality_label} | ${q} | ${lat} | ${tok} | ${reader} | ${m.engine_kind} | ${host} | ${complete} |`);
  }
  return lines.join('\n');
}

export { defaultTokenCounter, estimateTokensCharDiv4, resolveTokenCounterKind };

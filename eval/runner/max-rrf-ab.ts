#!/usr/bin/env bun
/**
 * 4-Arm Paired Per-Sub-Query MAX-RRF + Reranker A/B Gate Harness (ossgb-1206 #4, GST-5403 / GST-5397).
 *
 * Evaluates opt-in per-sub-query raw MAX-RRF (`search.subquery_fusion = 'max_rrf'`) and
 * Voyage `rerank-3-lite` across 4 paired arms on pinned `gbrain` (`v0.60.814.0`, Wave B1 #11147)
 * using strictly deterministic retrieval metrics (ZERO LLM readers or judges):
 *   - Arm 1 (`arm1_shipped_baseline`):  expansion=false, subquery_fusion='legacy_sum', rerank=true  (voyage:rerank-3-lite)
 *   - Arm 2 (`arm2_max_rrf_rerank`):    expansion=true,  subquery_fusion='max_rrf',    rerank=true  (voyage:rerank-3-lite)
 *   - Arm 3 (`arm3_max_rrf_no_rerank`): expansion=true,  subquery_fusion='max_rrf',    rerank=false (cross-encoder reranker ablation: reranker OFF vs ON)
 *   - Arm 4 (`arm4_legacy_sum_rerank`): expansion=true,  subquery_fusion='legacy_sum', rerank=true  (legacy expansion control)
 *   - A/A   (`arm1_aa_replicate`):      exact Arm 1 replicate for R152 determinism / noise-floor verification
 *
 * Supports both LongMemEval-S (`multi-session` + `temporal-reasoning`) and Bitter Lesson worlds
 * (`eval/generators/bitter-lesson-memory-gen.ts`), plus a fast keyless synthetic CI slice.
 *
 * Three fail-closed eval-integrity invariants (exit code 3 on violation):
 *   1. RERANKER_FAIL_OPEN_ABORT: aborts on ANY silent reranker fallback (`rerank_failed`,
 *      `reranker_skipped`, `rerank_passthrough`, or unscored results) in reranker-ON arms.
 *   2. CACHE_ISOLATION_ABORT: verifies pairwise-distinct `knobsHash` between `legacy_sum` and
 *      `max_rrf` (and across all 4 arms), disables query cache, clears query embed cache, and
 *      runs each arm on its own clean isolated PGLiteEngine verified against `loadSearchModeConfig`.
 *   3. EXPANSION_PARITY_ABORT: freezes identical replayed query expansions across Arms 2, 3, and 4
 *      (Arm 1 uses shipped no-expansion baseline) and verifies byte-identical replay per question.
 *
 * Hard constraints:
 *   - ZERO Particle calls (hard-blocked), ZERO LLM readers/judges, ZERO Ubicloud VMs.
 *   - Stage-0 smoke enforces hard <= $25.00 direct API cap via `budget-ledger.ts` and labels
 *     all Stage-0 outputs explicitly as uncounted pilot calibration (`publishable: false`, R112).
 *   - Public artifacts (`receipt-public.json`, `report.json`, `stage0-handoff.json`, `summary.md`)
 *     carry zero dollar totals, spend caps, or local ledger paths (R79).
 */
import { embedMany as aiSdkEmbedMany } from 'ai';
import { Database } from 'bun:sqlite';
import * as crypto from 'node:crypto';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  __setEmbedTransportForTests,
  configureGateway,
  getEmbeddingDimensions,
  getEmbeddingModel,
  resetGateway,
  type RerankInput,
  type RerankResult,
} from 'gbrain/ai/gateway';
import { __resetSnapshotMemoForTests, computeSnapshotSchemaHash, PGLiteEngine } from 'gbrain/pglite-engine';
import { sanitizeExpansionOutput } from 'gbrain/search/expansion';
import { hybridSearch } from 'gbrain/search/hybrid';
import type { HybridSearchMeta, SearchResult } from 'gbrain/types';
import { buildExpansionPrompt } from '../../node_modules/gbrain/src/core/ai/expansion-prompt.ts';
import { clearQueryEmbedCache } from '../../node_modules/gbrain/src/core/ai/query-embed-cache.ts';
import {
  knobsHash,
  loadOverridesFromConfig,
  loadSearchModeConfig,
  resolveSearchMode,
  type KnobsHashContext,
  type ResolvedSearchKnobs,
} from '../../node_modules/gbrain/src/core/search/mode.ts';
import { generateBlmWorld } from '../generators/bitter-lesson-memory-gen.ts';
import { blmSessionSlug, renderBlmGbrainPage } from './blm/codec.ts';
import {
  BudgetExceededError,
  budgetOptionsFrom,
  paidProvider,
  paidRequestGuardActive,
  receiptCost,
  startPaidRun,
  type RunSummary,
} from './budget-ledger.ts';
import { importFromContentEmbedded } from './import-embedded.ts';
import { EmbeddingCache, makeCachingTransport } from './longmemeval-cache.ts';
import { opaqueSessionId, opaqueSessionMap, SESSION_ID_POLICY } from './longmemeval-session-ids.ts';
import {
  isAbsQuestion,
  normalizeSessions,
  renderSession,
  stratifiedSample,
  type Question as LmeQuestion,
} from './longmemeval.ts';
import { ndcgAtK, percentile, recallAllAtK, recallAnyAtK, reciprocalRank, uniqueInOrder } from './metrics.ts';
import { ledgerCaps, PaidArmRefusal, requireRs1Window, WindowRefusal } from './paid-arm.ts';
import {
  BENCHMARK_VERSION,
  noModelSpend,
  productIdentity,
  RECEIPT_SCHEMA_VERSION,
  sourceTreeIdentity,
  writeReceipt,
  type ProductIdentity,
  type Receipt,
  type SourceTreeIdentity,
} from './receipt.ts';
import {
  clusteredPairedDelta,
  exactMcNemar,
  holmAdjusted,
  pairObservations,
  type McNemarResult,
  type Observation,
  type PairedDelta,
} from './stats/paired.ts';

// ─── Exported Constants & Defaults ───────────────────────────────────

export const MAX_RRF_AB_REPORT_SCHEMA = 'max-rrf-ab-report/v2' as const;
export const MAX_RRF_AB_LEGACY_REPORT_SCHEMA = 'max-rrf-ab-report/v1' as const;
export const MAX_RRF_AB_STAGE0_HANDOFF_SCHEMA = 'gbrain-ossgb-1206-max-rrf-stage0/v1' as const;
export const MAX_RRF_AB_COUNTED_HANDOFF_SCHEMA = 'gbrain-ossgb-1206-max-rrf-counted/v2' as const;
export const FROZEN_EXPANSIONS_SCHEMA = 'max-rrf-frozen-expansions/v1' as const;

export const RERANKER_FAIL_OPEN_ABORT_CODE = 'RERANKER_FAIL_OPEN_ABORT' as const;
export const CACHE_ISOLATION_ABORT_CODE = 'CACHE_ISOLATION_ABORT' as const;
export const EXPANSION_PARITY_ABORT_CODE = 'EXPANSION_PARITY_ABORT' as const;
export const FAIL_CLOSED_EXIT_CODE = 3;
export const CHECKPOINT_BATCH_EXIT_CODE = 75;

export const STAGE0_MAX_CAP_USD = 25;
export const DEFAULT_TOP_K = 10;
export const DEFAULT_FETCH_LIMIT = 30;
export const DEFAULT_LME_PER_STRATUM_STAGE0 = 16;
export const DEFAULT_BLM_WORLDS_STAGE0 = 1;
export const DEFAULT_SEED = 42;
export const DEFAULT_RERANKER_TIMEOUT_MS = 15_000;

/** Default frontier expansion generator (R150: Gemini 4 Neon; zero Haiku/Sonnet/Sol/Particle/gpt-4o). */
export const MAX_RRF_AB_DEFAULT_EXPANSION_MODEL = 'gemini:gemini-4-neon' as const;
export const MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL = 'voyage:voyage-4' as const;
export const MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS = 1024;
export const MAX_RRF_AB_DEFAULT_RERANKER_MODEL = 'voyage:rerank-3-lite' as const;

export const DEFAULT_KEYLESS_OUTPUT_DIR = join(process.cwd(), 'eval/reports/max-rrf-ab-ci');
export const DEFAULT_STAGE0_OUTPUT_DIR = join(process.cwd(), 'eval/reports/max-rrf-ab-stage0');
export const DEFAULT_FULL_OUTPUT_DIR = join(process.cwd(), 'eval/reports/max-rrf-ab-full');
export const DEFAULT_EMBED_CACHE_DIR = join(process.cwd(), 'eval/reports/max-rrf-ab-embed-cache');

export const LME_TARGET_STRATA = ['multi-session', 'temporal-reasoning'] as const;

export const REGISTERED_LME_STRATUM_COUNTS: Readonly<Record<(typeof LME_TARGET_STRATA)[number], number>> = Object.freeze({
  'multi-session': 121,
  'temporal-reasoning': 127,
});
export const REGISTERED_LME_SCORED_TOTAL = 248;
export const REGISTERED_LME_DATASET_SHA256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
export const REGISTERED_BLM_WORLD_COUNT = 24;
export const REGISTERED_BLM_SCORED_TOTAL = 816;
export const REGISTERED_BLM_DATASET_SHA256 = 'bd6124473979de907ac72257c399d144b28bc22f3780d8503d8bd72bcb0c77dc';

export function isRegisteredFullConfirmationManifest(input: {
  mode: 'keyless' | 'stage0-smoke' | 'full';
  lmePerStratum: number | null;
  corporaIncluded: readonly string[];
  byCorpusCounts: Readonly<Record<string, number>>;
  byStratumCounts: Readonly<Record<string, number>>;
  blmClusters: number;
  datasetDigests: Readonly<Record<string, string>>;
}): { hasFullLme: boolean; hasFullBlm: boolean; isComplete: boolean } {
  const hasFullLme =
    input.corporaIncluded.includes('longmemeval-s')
    && input.lmePerStratum === null
    && (input.byCorpusCounts['longmemeval-s'] ?? 0) === REGISTERED_LME_SCORED_TOTAL
    && LME_TARGET_STRATA.every(s => (input.byStratumCounts[s] ?? 0) === REGISTERED_LME_STRATUM_COUNTS[s])
    && input.datasetDigests['longmemeval-s'] === REGISTERED_LME_DATASET_SHA256;
  const hasFullBlm =
    input.corporaIncluded.includes('bitter-lesson')
    && input.blmClusters === REGISTERED_BLM_WORLD_COUNT
    && (input.byCorpusCounts['bitter-lesson'] ?? 0) === REGISTERED_BLM_SCORED_TOTAL
    && input.datasetDigests['bitter-lesson'] === REGISTERED_BLM_DATASET_SHA256;
  return { hasFullLme, hasFullBlm, isComplete: input.mode === 'full' && hasFullLme && hasFullBlm };
}

export const ARM_IDS = [
  'arm1_shipped_baseline',
  'arm2_max_rrf_rerank',
  'arm3_max_rrf_no_rerank',
  'arm4_legacy_sum_rerank',
] as const;
export type ArmId = (typeof ARM_IDS)[number];

export const AA_REPLICATE_ARM_ID = 'arm1_aa_replicate' as const;
export type ExecutionArmId = ArmId | typeof AA_REPLICATE_ARM_ID;

export const ALL_EXECUTION_ARMS: readonly ExecutionArmId[] = [
  ...ARM_IDS,
  AA_REPLICATE_ARM_ID,
];

export const SELFTEST_FAULT_IDS = [
  'silent_reranker_error_fallback',
  'silent_reranker_empty_passthrough',
  'cache_bleed_legacy_to_max_rrf',
  'expansion_drift_across_arms',
] as const;
export type SelftestFaultId = (typeof SELFTEST_FAULT_IDS)[number];

export interface ArmSpec {
  id: ExecutionArmId;
  label: string;
  expansion: boolean;
  subquery_fusion: 'legacy_sum' | 'max_rrf';
  rerank: boolean;
  reranker_model: string | null;
  is_aa_replicate: boolean;
}

export const ARM_SPECS: Readonly<Record<ExecutionArmId, ArmSpec>> = Object.freeze({
  arm1_shipped_baseline: Object.freeze({
    id: 'arm1_shipped_baseline',
    label: 'Arm 1: Controlled no-expansion baseline (legacy_sum, rerank-3-lite ON; limit=30, top_n_in=30, tokenBudget=0)',
    expansion: false,
    subquery_fusion: 'legacy_sum',
    rerank: true,
    reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
    is_aa_replicate: false,
  }),
  arm2_max_rrf_rerank: Object.freeze({
    id: 'arm2_max_rrf_rerank',
    label: 'Arm 2: Expansion + MAX-RRF + rerank-3-lite ON',
    expansion: true,
    subquery_fusion: 'max_rrf',
    rerank: true,
    reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
    is_aa_replicate: false,
  }),
  arm3_max_rrf_no_rerank: Object.freeze({
    id: 'arm3_max_rrf_no_rerank',
    label: 'Arm 3: Expansion + MAX-RRF + reranker OFF (cross-encoder reranker ablation)',
    expansion: true,
    subquery_fusion: 'max_rrf',
    rerank: false,
    reranker_model: null,
    is_aa_replicate: false,
  }),
  arm4_legacy_sum_rerank: Object.freeze({
    id: 'arm4_legacy_sum_rerank',
    label: 'Arm 4: Expansion + legacy_sum + rerank-3-lite ON (expansion control)',
    expansion: true,
    subquery_fusion: 'legacy_sum',
    rerank: true,
    reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
    is_aa_replicate: false,
  }),
  arm1_aa_replicate: Object.freeze({
    id: 'arm1_aa_replicate',
    label: 'Arm 1 A/A replicate (R152 determinism / noise floor)',
    expansion: false,
    subquery_fusion: 'legacy_sum',
    rerank: true,
    reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
    is_aa_replicate: true,
  }),
});

export const CONTRAST_DEFINITIONS = [
  { id: 'arm2_vs_arm1', a: 'arm1_shipped_baseline' as const, b: 'arm2_max_rrf_rerank' as const, label: 'Arm 2 (MAX-RRF+rerank) vs Arm 1 (controlled baseline)', primary: true },
  { id: 'arm2_vs_arm4', a: 'arm4_legacy_sum_rerank' as const, b: 'arm2_max_rrf_rerank' as const, label: 'Arm 2 (MAX-RRF+rerank) vs Arm 4 (legacy_sum+rerank)', primary: true },
  { id: 'arm3_vs_arm2', a: 'arm2_max_rrf_rerank' as const, b: 'arm3_max_rrf_no_rerank' as const, label: 'Arm 3 (MAX-RRF, rerank OFF) vs Arm 2 (MAX-RRF, rerank ON)', primary: true },
  { id: 'arm3_vs_arm1', a: 'arm1_shipped_baseline' as const, b: 'arm3_max_rrf_no_rerank' as const, label: 'Arm 3 (MAX-RRF, rerank OFF) vs Arm 1 (shipped baseline)', primary: false },
  { id: 'arm4_vs_arm1', a: 'arm1_shipped_baseline' as const, b: 'arm4_legacy_sum_rerank' as const, label: 'Arm 4 (legacy_sum+rerank) vs Arm 1 (shipped baseline)', primary: false },
  { id: 'aa_arm1_vs_arm1_replicate', a: 'arm1_shipped_baseline' as const, b: 'arm1_aa_replicate' as const, label: 'R152 A/A noise floor (Arm 1 replicate vs Arm 1)', primary: false },
] as const;

export type ContrastId = (typeof CONTRAST_DEFINITIONS)[number]['id'];

// ─── Fail-Closed Error Classes ───────────────────────────────────────

export class RerankerFailOpenAbortError extends Error {
  readonly code = RERANKER_FAIL_OPEN_ABORT_CODE;
  readonly exitCode = FAIL_CLOSED_EXIT_CODE;
  readonly arm: ExecutionArmId;
  readonly questionId: string;
  readonly reason: string;

  constructor(arm: ExecutionArmId, questionId: string, reason: string, detail: string) {
    super(`[${RERANKER_FAIL_OPEN_ABORT_CODE}] arm=${arm} question=${questionId} reason=${reason}: ${detail}`);
    this.name = 'RerankerFailOpenAbortError';
    this.arm = arm;
    this.questionId = questionId;
    this.reason = reason;
  }
}

export class CacheIsolationAbortError extends Error {
  readonly code = CACHE_ISOLATION_ABORT_CODE;
  readonly exitCode = FAIL_CLOSED_EXIT_CODE;
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(`[${CACHE_ISOLATION_ABORT_CODE}] (${reason}): ${detail}`);
    this.name = 'CacheIsolationAbortError';
    this.reason = reason;
  }
}

export class ExpansionParityAbortError extends Error {
  readonly code = EXPANSION_PARITY_ABORT_CODE;
  readonly exitCode = FAIL_CLOSED_EXIT_CODE;
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(`[${EXPANSION_PARITY_ABORT_CODE}] (${reason}): ${detail}`);
    this.name = 'ExpansionParityAbortError';
    this.reason = reason;
  }
}

// ─── Canonical JSON & Hashing Helpers ────────────────────────────────

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v))
      .join(',') + '}';
  }
  return JSON.stringify(value);
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256Json(value: unknown): string {
  return sha256Text(canonicalJson(value));
}

function round6(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1_000_000) / 1_000_000 : 0;
}

function sanitizeErrorMessage(raw: string): string {
  return raw
    .replace(/\b(?:(?:sk|vk|pa|xai|gsk)[-_][A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi, '[REDACTED]')
    .replace(/(?:authorization|x-api-key|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED]')
    .slice(0, 600);
}

function atomicWriteJson(path: string, value: unknown): string {
  const json = JSON.stringify(value, null, 2) + '\n';
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, json, 'utf8');
  renameSync(tmp, path);
  return sha256Text(json);
}

function atomicWriteText(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
  return sha256Text(text);
}

function writeExclusiveText(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  try {
    const fd = openSync(path, 'wx');
    try {
      writeFileSync(fd, text, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EEXIST') {
      throw new PaidArmRefusal(`refusing to overwrite existing external artifact at ${path}`);
    }
    throw err;
  }
  return sha256Text(text);
}

export function resolveLiveVoyageBaseUrl(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new PaidArmRefusal(`invalid VOYAGE_BASE_URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new PaidArmRefusal(`refusing VOYAGE_BASE_URL over non-HTTPS protocol ${parsed.protocol}`);
  }
  if (paidProvider(parsed.hostname) !== 'voyage') {
    throw new PaidArmRefusal(`refusing VOYAGE_BASE_URL pointing to unmetered host ${parsed.hostname} (loopback proxies bypass budget-ledger metering)`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

// ─── Data Model: Unified Corpus Adapters ─────────────────────────────

export type CorpusKind = 'longmemeval-s' | 'bitter-lesson' | 'synthetic-keyless';

export interface CorpusPage {
  slug: string;
  content: string;
}

export interface CorpusQuestion {
  question_id: string;
  corpus: CorpusKind;
  stratum: string;
  cluster_id: string;
  question: string;
  gold_session_ids: string[];
  is_abstention: boolean;
  haystack_pages?: CorpusPage[];
  opaque_to_original?: Record<string, string>;
  world_id?: string;
}

export interface CorpusWorld {
  world_id: string;
  corpus: CorpusKind;
  pages: CorpusPage[];
  opaque_to_original?: Record<string, string>;
}

export interface CorpusBundle {
  corpora_included: CorpusKind[];
  worlds: CorpusWorld[];
  questions: CorpusQuestion[];
  excluded_abstentions: Array<{ question_id: string; corpus: CorpusKind; stratum: string; reason: string }>;
  dataset_digests: Record<string, string>;
  session_id_policy: string;
}

// ─── LongMemEval-S Adapter ───────────────────────────────────────────

export interface LoadLmeOptions {
  datasetPath: string;
  strata?: readonly string[];
  perStratum?: number | null;
  seed?: number;
}

export function loadLongMemEvalSBundle(opts: LoadLmeOptions): CorpusBundle {
  if (!existsSync(opts.datasetPath)) {
    throw new Error(`LongMemEval-S dataset not found at ${opts.datasetPath}`);
  }
  const bytes = readFileSync(opts.datasetPath);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const raw = JSON.parse(bytes.toString('utf8')) as LmeQuestion[];
  const strataSet = new Set(opts.strata ?? LME_TARGET_STRATA);
  const seed = opts.seed ?? DEFAULT_SEED;

  const excluded: CorpusBundle['excluded_abstentions'] = [];
  const eligible: LmeQuestion[] = [];
  for (const q of raw) {
    if (!strataSet.has(q.question_type)) continue;
    if (isAbsQuestion(q.question_id)) {
      excluded.push({
        question_id: q.question_id,
        corpus: 'longmemeval-s',
        stratum: q.question_type,
        reason: 'official LongMemEval _abs abstention excluded from recall denominators',
      });
      continue;
    }
    eligible.push(q);
  }

  const sampled = opts.perStratum && opts.perStratum > 0
    ? stratifiedSample(eligible, opts.perStratum, seed)
    : eligible;

  const questions: CorpusQuestion[] = sampled.map(q => {
    const sessions = normalizeSessions(q);
    const map = opaqueSessionMap(q.question_id, sessions.map(s => s.session_id));
    const pages: CorpusPage[] = sessions.map(s => {
      const opaque = opaqueSessionId(q.question_id, s.session_id);
      return {
        slug: `chat/${opaque}`,
        content: renderSession({ ...s, session_id: opaque }),
      };
    });
    const opaqueToOrig: Record<string, string> = {};
    for (const [k, v] of map.entries()) opaqueToOrig[k] = v;
    return {
      question_id: q.question_id,
      corpus: 'longmemeval-s',
      stratum: q.question_type,
      cluster_id: `lme:${q.question_id}`,
      question: q.question,
      gold_session_ids: uniqueInOrder(q.answer_session_ids.map(s => s.toLowerCase())),
      is_abstention: false,
      haystack_pages: pages,
      opaque_to_original: opaqueToOrig,
    };
  });

  return {
    corpora_included: ['longmemeval-s'],
    worlds: [],
    questions,
    excluded_abstentions: excluded,
    dataset_digests: { 'longmemeval-s': digest },
    session_id_policy: SESSION_ID_POLICY,
  };
}

// ─── Bitter Lesson World Adapter ─────────────────────────────────────

export interface LoadBlmOptions {
  worldCount: number;
  split?: 'dev' | 'sealed';
  baseSeed?: number;
  sessionsPerWorld?: number;
}

export function loadBitterLessonBundle(opts: LoadBlmOptions): CorpusBundle {
  const split = opts.split ?? 'dev';
  const baseSeed = opts.baseSeed ?? 1001;
  const worlds: CorpusWorld[] = [];
  const questions: CorpusQuestion[] = [];
  const excluded: CorpusBundle['excluded_abstentions'] = [];
  const worldDigests: Record<string, string> = {};

  for (let i = 0; i < opts.worldCount; i++) {
    const num = String(i + 1).padStart(2, '0');
    const worldId = split === 'dev' ? `blm-dev${num}` : `blm-w${num}`;
    const world = generateBlmWorld({
      worldId,
      split,
      seed: baseSeed + i,
      ...(opts.sessionsPerWorld ? { sessionCount: opts.sessionsPerWorld } : {}),
    });
    worldDigests[worldId] = world.world_sha256;
    const pages: CorpusPage[] = world.sessions.map(session => ({
      slug: blmSessionSlug(session.session_id),
      content: renderBlmGbrainPage(session),
    }));
    worlds.push({
      world_id: worldId,
      corpus: 'bitter-lesson',
      pages,
    });
    for (const q of world.questions) {
      if (q.stratum === 'S5' || q.gold_sessions.length === 0) {
        excluded.push({
          question_id: q.question_id,
          corpus: 'bitter-lesson',
          stratum: `blm:${q.stratum}`,
          reason: 'Bitter Lesson S5 abstention excluded from recall denominators',
        });
        continue;
      }
      questions.push({
        question_id: q.question_id,
        corpus: 'bitter-lesson',
        stratum: `blm:${q.stratum}`,
        cluster_id: `blm:${worldId}`,
        question: q.prompt,
        gold_session_ids: uniqueInOrder(q.gold_sessions.map(s => s.toLowerCase())),
        is_abstention: false,
        world_id: worldId,
      });
    }
  }

  return {
    corpora_included: ['bitter-lesson'],
    worlds,
    questions,
    excluded_abstentions: excluded,
    dataset_digests: { 'bitter-lesson': sha256Json(worldDigests) },
    session_id_policy: 'blm-session-slug-v1',
  };
}

export function mergeCorpusBundles(bundles: readonly CorpusBundle[]): CorpusBundle {
  const corpora: CorpusKind[] = [];
  const worlds: CorpusWorld[] = [];
  const questions: CorpusQuestion[] = [];
  const excluded: CorpusBundle['excluded_abstentions'] = [];
  const digests: Record<string, string> = {};
  for (const b of bundles) {
    for (const c of b.corpora_included) if (!corpora.includes(c)) corpora.push(c);
    worlds.push(...b.worlds);
    questions.push(...b.questions);
    excluded.push(...b.excluded_abstentions);
    Object.assign(digests, b.dataset_digests);
  }
  return {
    corpora_included: corpora,
    worlds,
    questions,
    excluded_abstentions: excluded,
    dataset_digests: digests,
    session_id_policy: bundles.map(b => b.session_id_policy).join('+'),
  };
}

// ─── Keyless Deterministic Synthetic Corpus (CI Slice) ───────────────

interface SyntheticScenarioSeed {
  id: string;
  stratum: 'multi-session' | 'temporal-reasoning';
  question: string;
  expansions: [string, string];
  goldSessions: Array<{ id: string; date: string; body: string }>;
  distractors: Array<{ id: string; date: string; body: string }>;
}

const SYNTHETIC_SCENARIOS: readonly SyntheticScenarioSeed[] = [
  {
    id: 'syn-ms-01',
    stratum: 'multi-session',
    question: 'Which two conference badges and hotel receipts do I need to submit for the Portland trip reimbursement?',
    expansions: [
      'Portland summit pass registration fee badge confirmation',
      'Willamette Riverfront lodging invoice checkout receipt',
    ],
    goldSessions: [
      { id: 'syn-01-g1', date: '2026-04-02', body: 'Registered for the Portland summit pass. Badge confirmation number BD-4410 cost $490.' },
      { id: 'syn-01-g2', date: '2026-04-09', body: 'Checked out of Willamette Riverfront lodging. Front desk emailed invoice receipt INV-8821 for $612.' },
    ],
    distractors: [
      { id: 'syn-01-d1', date: '2026-04-01', body: 'Portland trip reimbursement policy states conference badges and hotel receipts must be uploaded within 30 days.' },
      { id: 'syn-01-d2', date: '2026-04-03', body: 'Planning the Portland trip packing list and checking reimbursement guidelines for conference travel.' },
      { id: 'syn-01-d3', date: '2026-04-04', body: 'Asked finance whether Portland trip meal receipts use the same reimbursement portal.' },
      { id: 'syn-01-d4', date: '2026-04-05', body: 'Booked coffee meetings during the Portland trip near the convention center.' },
      { id: 'syn-01-d5', date: '2026-04-06', body: 'Reminder to scan badges and hotel receipts after every work trip for reimbursement.' },
      { id: 'syn-01-d6', date: '2026-04-07', body: 'Comparing airport shuttle routes for the Portland trip next week.' },
    ],
  },
  {
    id: 'syn-ms-02',
    stratum: 'multi-session',
    question: 'What are the two maintenance tasks scheduled for the sailboat engine and hull before summer?',
    expansions: [
      'marine diesel impeller oil filter winterization tuneup',
      'fiberglass bottom antifouling copper paint haulout',
    ],
    goldSessions: [
      { id: 'syn-02-g1', date: '2026-03-11', body: 'Mechanic scheduled marine diesel impeller replacement and oil filter tuneup for April 18.' },
      { id: 'syn-02-g2', date: '2026-03-22', body: 'Boatyard booked the haulout for fiberglass bottom antifouling copper paint recoating.' },
    ],
    distractors: [
      { id: 'syn-02-d1', date: '2026-03-01', body: 'Annual sailboat maintenance checklist covers engine and hull inspections before summer launches.' },
      { id: 'syn-02-d2', date: '2026-03-05', body: 'Summer sailing calendar and harbor slip renewal reminder for the sailboat.' },
      { id: 'syn-02-d3', date: '2026-03-09', body: 'Reading forums about general sailboat engine and hull maintenance costs.' },
      { id: 'syn-02-d4', date: '2026-03-15', body: 'Bought new dock lines and fenders at the chandlery before summer.' },
      { id: 'syn-02-d5', date: '2026-03-19', body: 'Checked weather forecasts for the marina opening weekend.' },
      { id: 'syn-02-d6', date: '2026-03-25', body: 'Invited neighbors for a summer sunset cruise once maintenance wraps.' },
    ],
  },
  {
    id: 'syn-ms-03',
    stratum: 'multi-session',
    question: 'Which two pantry appliances did I order replacement parts for in May?',
    expansions: [
      'espresso portafilter silicone grouphead gasket replacement',
      'stand mixer planetary gear worm follower assembly',
    ],
    goldSessions: [
      { id: 'syn-03-g1', date: '2026-05-04', body: 'Ordered a new 58mm espresso portafilter silicone grouphead gasket because the boiler was dripping.' },
      { id: 'syn-03-g2', date: '2026-05-19', body: 'Ordered the brass stand mixer planetary gear worm follower assembly after kneading rye dough.' },
    ],
    distractors: [
      { id: 'syn-03-d1', date: '2026-05-01', body: 'Organizing pantry appliances in May and tossing expired spices.' },
      { id: 'syn-03-d2', date: '2026-05-06', body: 'Browsing replacement parts warranty cards for kitchen and pantry appliances.' },
      { id: 'syn-03-d3', date: '2026-05-10', body: 'Comparing toaster ovens and blenders for the pantry shelf.' },
      { id: 'syn-03-d4', date: '2026-05-12', body: 'Cleaned pantry shelves and labeled glass storage jars in May.' },
      { id: 'syn-03-d5', date: '2026-05-15', body: 'Hardware store had no replacement parts in stock for small appliances.' },
      { id: 'syn-03-d6', date: '2026-05-22', body: 'Shared a sourdough recipe that uses basic pantry ingredients.' },
    ],
  },
  {
    id: 'syn-ms-04',
    stratum: 'multi-session',
    question: 'What two neighborhood volunteer shifts did I sign up for this autumn?',
    expansions: [
      'community orchard cider press harvest sorting shift',
      'branch library literacy tutoring evening reading mentor',
    ],
    goldSessions: [
      { id: 'syn-04-g1', date: '2026-09-08', body: 'Signed up for the Saturday community orchard cider press harvest sorting crew.' },
      { id: 'syn-04-g2', date: '2026-09-21', body: 'Confirmed Thursday evenings as a branch library literacy tutoring reading mentor.' },
    ],
    distractors: [
      { id: 'syn-04-d1', date: '2026-09-01', body: 'Neighborhood volunteer newsletter listed autumn shifts across parks and schools.' },
      { id: 'syn-04-d2', date: '2026-09-04', body: 'Thinking about taking two neighborhood volunteer shifts this autumn.' },
      { id: 'syn-04-d3', date: '2026-09-10', body: 'Picked up reflective vests for neighborhood block cleanup.' },
      { id: 'syn-04-d4', date: '2026-09-14', body: 'Autumn festival parade route announced by the neighborhood council.' },
      { id: 'syn-04-d5', date: '2026-09-17', body: 'Checked volunteer hours log from last spring.' },
      { id: 'syn-04-d6', date: '2026-09-24', body: 'Baked pumpkin bread for the neighborhood potluck.' },
    ],
  },
  {
    id: 'syn-ms-05',
    stratum: 'multi-session',
    question: 'Which two acoustic instruments did I take to the luthier workshop for repairs?',
    expansions: [
      'spruce top dreadnought bridge saddle fret leveling',
      'maple cello soundpost seam crack glue repair',
    ],
    goldSessions: [
      { id: 'syn-05-g1', date: '2026-06-03', body: 'Dropped off the spruce top dreadnought for bone bridge saddle carving and fret leveling.' },
      { id: 'syn-05-g2', date: '2026-06-16', body: 'Left the maple cello at the bench for soundpost resetting and lower bout seam crack hide glue repair.' },
    ],
    distractors: [
      { id: 'syn-05-d1', date: '2026-06-01', body: 'Researched acoustic instrument luthier workshop hours and turnaround times for repairs.' },
      { id: 'syn-05-d2', date: '2026-06-05', body: 'Bought digital hygrometers to keep acoustic instruments safe in summer humidity.' },
      { id: 'syn-05-d3', date: '2026-06-08', body: 'Listening to acoustic chamber recordings while sorting sheet music.' },
      { id: 'syn-05-d4', date: '2026-06-11', body: 'Luthier workshop posted a note about summer vacation closure dates.' },
      { id: 'syn-05-d5', date: '2026-06-14', body: 'Replaced rosin cake and spare strings in the gig bag.' },
      { id: 'syn-05-d6', date: '2026-06-20', body: 'Practiced scales on the upright piano at home.' },
    ],
  },
  {
    id: 'syn-ms-06',
    stratum: 'multi-session',
    question: 'What two certifications did I renew for the municipal ham radio emergency net?',
    expansions: [
      'FCC amateur extra license callsign ULS renewal',
      'SKYWARN severe weather spotter storm training certificate',
    ],
    goldSessions: [
      { id: 'syn-06-g1', date: '2026-02-10', body: 'Filed the FCC amateur extra license callsign renewal in the ULS portal through 2036.' },
      { id: 'syn-06-g2', date: '2026-02-24', body: 'Completed the SKYWARN severe weather spotter storm training refresher certificate.' },
    ],
    distractors: [
      { id: 'syn-06-d1', date: '2026-02-01', body: 'Municipal ham radio emergency net roster asks members to keep certifications current.' },
      { id: 'syn-06-d2', date: '2026-02-05', body: 'Tested LiFePO4 battery packs for the emergency ham radio go-box.' },
      { id: 'syn-06-d3', date: '2026-02-12', body: 'Weekly Tuesday evening ham radio net check-in had 28 stations.' },
      { id: 'syn-06-d4', date: '2026-02-16', body: 'Crimped Anderson Powerpole connectors onto the VHF transceiver cable.' },
      { id: 'syn-06-d5', date: '2026-02-19', body: 'Reviewed repeater offset frequencies for the county emergency net.' },
      { id: 'syn-06-d6', date: '2026-02-27', body: 'Mounted a dual-band mag-mount antenna on the station wagon roof.' },
    ],
  },
  {
    id: 'syn-tr-01',
    stratum: 'temporal-reasoning',
    question: 'How many days elapsed between my first marathon bib pickup and my ankle physical therapy intake?',
    expansions: [
      'city marathon expo race packet bib number pickup date',
      'sports clinic ankle sprain physical therapy intake evaluation',
    ],
    goldSessions: [
      { id: 'syn-07-g1', date: '2026-05-02', body: 'Picked up my city marathon expo race packet and bib number 7142 on May 2.' },
      { id: 'syn-07-g2', date: '2026-05-16', body: 'Had my ankle sprain physical therapy intake evaluation at the sports clinic on May 16.' },
    ],
    distractors: [
      { id: 'syn-07-d1', date: '2026-05-01', body: 'Marathon training taper schedule and hydration notes before race weekend.' },
      { id: 'syn-07-d2', date: '2026-05-04', body: 'Sore calves after the race; bought compression socks and ice packs.' },
      { id: 'syn-07-d3', date: '2026-05-08', body: 'Looking up physical therapy clinics covered by health insurance.' },
      { id: 'syn-07-d4', date: '2026-05-10', body: 'Read articles about post-marathon recovery days and ankle mobility drills.' },
      { id: 'syn-07-d5', date: '2026-05-12', body: 'Swapped running shoes for cycling while resting the joint.' },
      { id: 'syn-07-d6', date: '2026-05-20', body: 'Logged foam rolling routine and stretching notes.' },
    ],
  },
  {
    id: 'syn-tr-02',
    stratum: 'temporal-reasoning',
    question: 'Which happened earlier: installing the rooftop solar inverter or passing the utility net-metering inspection?',
    expansions: [
      'photovoltaic rooftop microinverter electrical array installation date',
      'electric utility bidirectional net-metering PTO inspection approval',
    ],
    goldSessions: [
      { id: 'syn-08-g1', date: '2026-07-07', body: 'Crew finished mounting the photovoltaic rooftop array and wired the solar inverter on July 7.' },
      { id: 'syn-08-g2', date: '2026-07-23', body: 'Electric utility swapped the bidirectional meter and signed net-metering PTO inspection approval on July 23.' },
    ],
    distractors: [
      { id: 'syn-08-d1', date: '2026-07-01', body: 'Solar installer outlined the timeline from rooftop inverter install to utility net-metering inspection.' },
      { id: 'syn-08-d2', date: '2026-07-04', body: 'Cleared garage wall space next to the breaker panel for solar hardware.' },
      { id: 'syn-08-d3', date: '2026-07-11', body: 'Monitoring app shows pending utility approval before grid export turns on.' },
      { id: 'syn-08-d4', date: '2026-07-15', body: 'Reviewed electricity bill kWh usage from last July for comparison.' },
      { id: 'syn-08-d5', date: '2026-07-19', body: 'Trimmed oak branches shading the southwest roof edge.' },
      { id: 'syn-08-d6', date: '2026-07-28', body: 'Celebrated first full sunny week of net-metering credits.' },
    ],
  },
  {
    id: 'syn-tr-03',
    stratum: 'temporal-reasoning',
    question: 'How many weeks separated the greenhouse foundation pour and the cedar framing delivery?',
    expansions: [
      'backyard concrete slab greenhouse foundation pour curing',
      'lumberyard western red cedar greenhouse timber framing delivery',
    ],
    goldSessions: [
      { id: 'syn-09-g1', date: '2026-03-04', body: 'Concrete truck poured the backyard greenhouse slab foundation on March 4; curing started.' },
      { id: 'syn-09-g2', date: '2026-03-25', body: 'Lumberyard flatbed dropped off the western red cedar timber framing bundle on March 25.' },
    ],
    distractors: [
      { id: 'syn-09-d1', date: '2026-03-01', body: 'Greenhouse build schedule lists foundation pour, cedar framing delivery, and glazing.' },
      { id: 'syn-09-d2', date: '2026-03-08', body: 'Checked polycarbonate roof panel quotes for the backyard greenhouse.' },
      { id: 'syn-09-d3', date: '2026-03-12', body: 'Ordered tomato and pepper seed trays to start indoors.' },
      { id: 'syn-09-d4', date: '2026-03-16', body: 'Measured gravel path drainage around the greenhouse footprint.' },
      { id: 'syn-09-d5', date: '2026-03-20', body: 'Bought stainless lag bolts and hurricane ties for cedar framing.' },
      { id: 'syn-09-d6', date: '2026-03-30', body: 'Assembled automatic wax-cylinder roof vent openers.' },
    ],
  },
  {
    id: 'syn-tr-04',
    stratum: 'temporal-reasoning',
    question: 'What was the chronological order of my passport renewal submission and my Kyoto ryokan deposit?',
    expansions: [
      'DS-82 passport renewal mail-in application tracking receipt',
      'Kyoto Higashiyama traditional ryokan room deposit confirmation',
    ],
    goldSessions: [
      { id: 'syn-10-g1', date: '2026-08-03', body: 'Mailed the DS-82 passport renewal packet via priority mail on August 3.' },
      { id: 'syn-10-g2', date: '2026-08-17', body: 'Wired the room deposit for the Kyoto Higashiyama traditional ryokan on August 17.' },
    ],
    distractors: [
      { id: 'syn-10-d1', date: '2026-08-01', body: 'Japan autumn itinerary checklist: passport renewal first, then Kyoto ryokan deposit and rail pass.' },
      { id: 'syn-10-d2', date: '2026-08-06', body: 'Reviewed Kyoto walking tours and temple morning opening times.' },
      { id: 'syn-10-d3', date: '2026-08-10', body: 'Checked airline seat map for the nonstop Tokyo flight.' },
      { id: 'syn-10-d4', date: '2026-08-13', body: 'Compared pocket Wi-Fi rentals against eSIM data plans for Japan.' },
      { id: 'syn-10-d5', date: '2026-08-21', body: 'Booked luggage forwarding service between Tokyo and Kyoto.' },
      { id: 'syn-10-d6', date: '2026-08-26', body: 'New passport book arrived in the mailbox with fresh pages.' },
    ],
  },
  {
    id: 'syn-tr-05',
    stratum: 'temporal-reasoning',
    question: 'How many months passed between adopting our greyhound and completing her canine good citizen exam?',
    expansions: [
      'retired racing greyhound rescue shelter adoption contract date',
      'AKC canine good citizen obedience certification exam pass',
    ],
    goldSessions: [
      { id: 'syn-11-g1', date: '2026-01-14', body: 'Signed the rescue shelter adoption contract and brought home our retired racing greyhound on January 14.' },
      { id: 'syn-11-g2', date: '2026-05-14', body: 'Passed all ten items on the AKC canine good citizen obedience certification exam on May 14.' },
    ],
    distractors: [
      { id: 'syn-11-d1', date: '2026-01-10', body: 'Preparing martingale collar, raised bowls, and crate before adopting a greyhound.' },
      { id: 'syn-11-d2', date: '2026-02-05', body: 'First vet wellness check and nail trim schedule for the greyhound.' },
      { id: 'syn-11-d3', date: '2026-03-11', body: 'Practiced loose-leash walking and stay cues in the neighborhood park.' },
      { id: 'syn-11-d4', date: '2026-04-02', body: 'Read the canine good citizen test rubric for greeting strangers calmly.' },
      { id: 'syn-11-d5', date: '2026-04-20', body: 'Bought freeze-dried salmon training treats for obedience class.' },
      { id: 'syn-11-d6', date: '2026-06-01', body: 'Joined the weekend sighthound playgroup at the fenced field.' },
    ],
  },
  {
    id: 'syn-tr-06',
    stratum: 'temporal-reasoning',
    question: 'Which came first: opening the pottery kiln firing studio membership or exhibiting bowls at the autumn craft fair?',
    expansions: [
      'ceramic studio cone-10 kiln membership onboarding orientation',
      'autumn craft fair handmade stoneware bowls booth exhibition',
    ],
    goldSessions: [
      { id: 'syn-12-g1', date: '2026-08-12', body: 'Completed ceramic studio cone-10 kiln membership onboarding orientation on August 12.' },
      { id: 'syn-12-g2', date: '2026-10-18', body: 'Exhibited twelve glazed stoneware bowls at booth 14 during the autumn craft fair on October 18.' },
    ],
    distractors: [
      { id: 'syn-12-d1', date: '2026-08-02', body: 'Goal for the season: join the pottery kiln studio and sell bowls at the autumn craft fair.' },
      { id: 'syn-12-d2', date: '2026-08-22', body: 'Mixed celadon and shino test glaze tiles in the studio.' },
      { id: 'syn-12-d3', date: '2026-09-05', body: 'Trimmed foot rings on sixteen stoneware soup bowls.' },
      { id: 'syn-12-d4', date: '2026-09-18', body: 'Loaded the bisque kiln rack with mugs and serving platters.' },
      { id: 'syn-12-d5', date: '2026-10-03', body: 'Designed kraft paper price tags and table linen layout for the craft fair.' },
      { id: 'syn-12-d6', date: '2026-10-25', body: 'Packed leftover clay scraps into the reclaim bucket.' },
    ],
  },
];

export function buildKeylessSyntheticCorpus(): {
  bundle: CorpusBundle;
  frozenExpansions: FrozenExpansionsFile;
} {
  const questions: CorpusQuestion[] = [];
  const entries: Record<string, FrozenExpansionEntry> = {};
  const generatedAt = '2026-12-07T00:00:00.000Z';

  for (const s of SYNTHETIC_SCENARIOS) {
    const allSess = [...s.distractors, ...s.goldSessions];
    const map = opaqueSessionMap(s.id, allSess.map(x => x.id));
    const opaqueToOrig: Record<string, string> = {};
    for (const [k, v] of map.entries()) opaqueToOrig[k] = v;
    const pages: CorpusPage[] = allSess.map(sess => {
      const opaque = opaqueSessionId(s.id, sess.id);
      return {
        slug: `chat/${opaque}`,
        content: [
          '---',
          'type: note',
          `date: ${sess.date}`,
          `session_id: ${opaque}`,
          '---',
          '',
          `**user:** ${sess.body}`,
          '',
        ].join('\n'),
      };
    });
    questions.push({
      question_id: s.id,
      corpus: 'synthetic-keyless',
      stratum: s.stratum,
      cluster_id: `syn:${s.id}`,
      question: s.question,
      gold_session_ids: s.goldSessions.map(g => g.id.toLowerCase()),
      is_abstention: false,
      haystack_pages: pages,
      opaque_to_original: opaqueToOrig,
    });
    entries[s.id] = {
      question_id: s.id,
      corpus: 'synthetic-keyless',
      stratum: s.stratum,
      question: s.question,
      variants: [...s.expansions],
      model: 'synthetic:keyless-deterministic/v1',
      generated_at: generatedAt,
    };
  }

  const bundle: CorpusBundle = {
    corpora_included: ['synthetic-keyless'],
    worlds: [],
    questions,
    excluded_abstentions: [],
    dataset_digests: { 'synthetic-keyless': sha256Json(SYNTHETIC_SCENARIOS) },
    session_id_policy: SESSION_ID_POLICY,
  };

  const frozenExpansions: FrozenExpansionsFile = {
    schema_version: FROZEN_EXPANSIONS_SCHEMA,
    model: 'synthetic:keyless-deterministic/v1',
    generated_at: generatedAt,
    count: Object.keys(entries).length,
    expansions_sha256: sha256Json(entries),
    entries,
  };

  return { bundle, frozenExpansions };
}

// ─── Deterministic Keyless Embeddings & Reranker (Zero Network) ──────

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'before', 'between', 'by', 'came',
  'did', 'do', 'for', 'from', 'happened', 'have', 'how', 'i', 'in', 'is', 'it', 'many',
  'my', 'need', 'of', 'on', 'or', 'our', 'passed', 'separated', 'the', 'this', 'to',
  'two', 'was', 'were', 'what', 'which', 'with',
]);

function tokenizeForKeyless(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOPWORDS.has(w));
}

function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function deterministicKeylessEmbed(text: string, dims = MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS): Float32Array {
  const vec = new Float32Array(dims);
  const tokens = tokenizeForKeyless(text);
  if (tokens.length === 0) {
    vec[0] = 1;
    return vec;
  }
  for (const tok of tokens) {
    const h1 = fnv1a32(tok, 0x811c9dc5);
    const h2 = fnv1a32(tok, 0x9e3779b9);
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    const sign2 = (h2 & 1) === 0 ? 1 : -1;
    vec[h1 % dims] += sign1 * 1.0;
    vec[h2 % dims] += sign2 * 0.5;
  }
  for (let i = 0; i + 1 < tokens.length; i++) {
    const bg = `${tokens[i]}_${tokens[i + 1]}`;
    const h = fnv1a32(bg, 0x27d4eb2d);
    vec[h % dims] += ((h & 1) === 0 ? 1 : -1) * 0.7;
  }
  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) vec[i] = vec[i]! / norm;
  } else {
    vec[0] = 1;
  }
  return vec;
}

export function createKeylessRerankerFn(): (input: RerankInput) => Promise<RerankResult[]> {
  return async (input: RerankInput): Promise<RerankResult[]> => {
    const qTokens = new Set(tokenizeForKeyless(input.query));
    const scored = input.documents.map((doc, index) => {
      const dTokens = tokenizeForKeyless(doc);
      const dSet = new Set(dTokens);
      let overlap = 0;
      for (const t of qTokens) if (dSet.has(t)) overlap++;
      const overlapRatio = qTokens.size > 0 ? overlap / qTokens.size : 0;
      const hasConcreteNumber = /\b(?:\$\d+|\d{2,4}|[a-z]{2,4}-\d{3,4}|may \d+|july \d+|march \d+|august \d+|january \d+|october \d+)\b/i.test(doc);
      const densityBonus = hasConcreteNumber ? 0.35 : 0;
      const specificityPenalty = /\b(?:checklist|policy|guidelines|forums|newsletter|schedule lists|outlined the timeline|goal for the season)\b/i.test(doc) ? -0.25 : 0;
      const raw = Math.max(0.01, Math.min(0.99, 0.35 + overlapRatio * 0.35 + densityBonus + specificityPenalty));
      return { index, relevanceScore: round6(raw) };
    });
    scored.sort((a, b) => b.relevanceScore - a.relevanceScore || a.index - b.index);
    return scored;
  };
}

// ─── Invariant 1: Fail-Closed Reranker Fallback Guard ────────────────

const RERANK_DEGRADED_STAGES = new Set(['rerank_failed', 'reranker_skipped', 'rerank_passthrough']);
const BENIGN_DEGRADED_STAGES = new Set([
  'keyword_zero',
  'keyword_relaxed_carried',
  'keyword_count_unavailable',
  'cache_prestamp',
  'projection_by_design',
  'saved_facts_withheld',
  'fact_observed_date_unavailable',
  'contested_unavailable',
  'facts_history_unavailable',
]);

export interface RerankVerificationResult {
  scoredCount: number;
  totalCount: number;
  degradedStages: string[];
}

export function assertRerankContract(
  armId: ExecutionArmId,
  questionId: string,
  results: readonly SearchResult[],
  meta: HybridSearchMeta | null,
  rerankerTopNIn: number,
): RerankVerificationResult {
  const spec = ARM_SPECS[armId];
  const allDegraded: string[] = (meta?.degraded ?? [])
    .map(d => (typeof d === 'string' ? d : typeof d?.stage === 'string' ? d.stage : ''))
    .filter(s => s.length > 0);
  const rerankDegraded = allDegraded.filter(s => RERANK_DEGRADED_STAGES.has(s));
  const retrievalDegraded = allDegraded.filter(s => !RERANK_DEGRADED_STAGES.has(s) && !BENIGN_DEGRADED_STAGES.has(s));

  if (meta && meta.vector_enabled === false) {
    throw new RerankerFailOpenAbortError(
      armId,
      questionId,
      'vector_disabled',
      `gbrain hybridSearch ran with vector_enabled=false on arm ${armId}`,
    );
  }
  if (retrievalDegraded.length > 0) {
    throw new RerankerFailOpenAbortError(
      armId,
      questionId,
      retrievalDegraded[0]!,
      `gbrain hybridSearch reported degraded retrieval stage(s): ${retrievalDegraded.join(', ')}`,
    );
  }

  const scoredCount = results.filter(r => typeof r.rerank_score === 'number' && Number.isFinite(r.rerank_score)).length;

  if (spec.rerank) {
    if (rerankDegraded.length > 0) {
      throw new RerankerFailOpenAbortError(
        armId,
        questionId,
        rerankDegraded[0]!,
        `gbrain hybridSearch reported degraded reranker stage(s): ${rerankDegraded.join(', ')}`,
      );
    }
    if ((meta as { rerank_gate?: { skipped?: boolean } } | null)?.rerank_gate?.skipped) {
      throw new RerankerFailOpenAbortError(
        armId,
        questionId,
        'rerank_gate_skipped',
        'gbrain hybridSearch skipped reranking via rerank_gate on a reranker-ON arm',
      );
    }
    if (results.length > 0) {
      const expectedHead = Math.min(results.length, rerankerTopNIn);
      if (scoredCount < expectedHead) {
        throw new RerankerFailOpenAbortError(
          armId,
          questionId,
          scoredCount === 0 ? 'missing_rerank_score' : 'partial_rerank_coverage',
          `expected all ${expectedHead}/${expectedHead} head results to carry finite rerank_score, got ${scoredCount}`,
        );
      }
    }
  } else if (scoredCount > 0) {
    throw new RerankerFailOpenAbortError(
      armId,
      questionId,
      'unexpected_rerank_on_off_arm',
      `reranker-OFF arm ${armId} returned ${scoredCount} result(s) carrying rerank_score`,
    );
  }

  return {
    scoredCount,
    totalCount: results.length,
    degradedStages: allDegraded,
  };
}

// ─── Invariant 2: knobsHash & Query-Cache Isolation ──────────────────

export function armConfigRecord(
  armId: ExecutionArmId,
  opts: { fetchLimit?: number; cacheEnabled?: boolean; rerankerTimeoutMs?: number } = {},
): Record<string, string> {
  const spec = ARM_SPECS[armId];
  const fetchLimit = opts.fetchLimit ?? DEFAULT_FETCH_LIMIT;
  const cacheEnabled = opts.cacheEnabled ?? false;
  const rerankerTimeoutMs = opts.rerankerTimeoutMs ?? DEFAULT_RERANKER_TIMEOUT_MS;
  return {
    'search.mode': 'balanced',
    'search.expansion': spec.expansion ? 'true' : 'false',
    'search.subquery_fusion': spec.subquery_fusion,
    'search.reranker.enabled': spec.rerank ? 'true' : 'false',
    ...(spec.reranker_model ? { 'search.reranker.model': spec.reranker_model } : {}),
    'search.reranker.top_n_in': String(fetchLimit),
    'search.reranker.gate': 'off',
    'search.reranker.timeout_ms': String(rerankerTimeoutMs),
    'search.autocut': 'false',
    'search.cache.enabled': cacheEnabled ? 'true' : 'false',
    'search.tokenBudget': '100000',
  };
}

export interface KnobsHashIsolationReport {
  verified: boolean;
  cache_on_hashes: Record<ExecutionArmId, string>;
  cache_off_hashes: Record<ExecutionArmId, string>;
  max_rrf_vs_legacy_sum_distinct: boolean;
  aa_replicate_matches_arm1: boolean;
  unique_primary_arm_hashes: number;
}

export function verifyKnobsHashIsolation(opts: {
  fetchLimit?: number;
  ctx?: KnobsHashContext;
  hashFn?: (knobs: ResolvedSearchKnobs, ctx?: KnobsHashContext) => string;
} = {}): KnobsHashIsolationReport {
  const fetchLimit = opts.fetchLimit ?? DEFAULT_FETCH_LIMIT;
  const computeHash = opts.hashFn ?? knobsHash;

  const computeMap = (cacheEnabled: boolean): Record<ExecutionArmId, string> => {
    const out = {} as Record<ExecutionArmId, string>;
    for (const armId of ALL_EXECUTION_ARMS) {
      const cfg = armConfigRecord(armId, { fetchLimit, cacheEnabled });
      const resolved = resolveSearchMode({
        mode: cfg['search.mode'],
        overrides: loadOverridesFromConfig(cfg),
        perCall: { searchLimit: fetchLimit, tokenBudget: 0 },
      });
      out[armId] = computeHash(resolved, opts.ctx);
    }
    return out;
  };

  const cacheOn = computeMap(true);
  const cacheOff = computeMap(false);

  for (const [label, map] of [['cache_enabled=true', cacheOn], ['cache_enabled=false', cacheOff]] as const) {
    if (map.arm2_max_rrf_rerank === map.arm4_legacy_sum_rerank) {
      throw new CacheIsolationAbortError(
        'max_rrf_legacy_sum_hash_collision',
        `${label}: arm2_max_rrf_rerank and arm4_legacy_sum_rerank share knobsHash ${map.arm2_max_rrf_rerank}; warm cache would bleed across subquery_fusion modes`,
      );
    }
    const primarySet = new Set(ARM_IDS.map(id => map[id]));
    if (primarySet.size !== ARM_IDS.length) {
      throw new CacheIsolationAbortError(
        'arm_knobs_hash_collision',
        `${label}: expected ${ARM_IDS.length} distinct knobsHash digests across primary arms, got ${primarySet.size} (${JSON.stringify(map)})`,
      );
    }
    if (map.arm1_shipped_baseline !== map.arm1_aa_replicate) {
      throw new CacheIsolationAbortError(
        'aa_replicate_hash_mismatch',
        `${label}: arm1_aa_replicate (${map.arm1_aa_replicate}) !== arm1_shipped_baseline (${map.arm1_shipped_baseline})`,
      );
    }
  }

  return {
    verified: true,
    cache_on_hashes: cacheOn,
    cache_off_hashes: cacheOff,
    max_rrf_vs_legacy_sum_distinct: cacheOn.arm2_max_rrf_rerank !== cacheOn.arm4_legacy_sum_rerank
      && cacheOff.arm2_max_rrf_rerank !== cacheOff.arm4_legacy_sum_rerank,
    aa_replicate_matches_arm1: cacheOn.arm1_shipped_baseline === cacheOn.arm1_aa_replicate
      && cacheOff.arm1_shipped_baseline === cacheOff.arm1_aa_replicate,
    unique_primary_arm_hashes: new Set(ARM_IDS.map(id => cacheOn[id])).size,
  };
}

export async function pinAndVerifyArmConfig(
  engine: PGLiteEngine,
  armId: ExecutionArmId,
  fetchLimit: number,
  expectedCacheOffHash: string,
): Promise<{ resolved: ResolvedSearchKnobs; actualHash: string }> {
  const cfg = armConfigRecord(armId, { fetchLimit, cacheEnabled: false });
  for (const [k, v] of Object.entries(cfg)) {
    await engine.setConfig(k, v);
  }
  const modeInput = await loadSearchModeConfig(engine);
  const resolved = resolveSearchMode({
    mode: modeInput.mode,
    overrides: modeInput.overrides,
    perCall: { searchLimit: fetchLimit, tokenBudget: 0 },
  });
  const spec = ARM_SPECS[armId];
  if (resolved.subquery_fusion !== spec.subquery_fusion) {
    throw new CacheIsolationAbortError(
      'pinned_subquery_fusion_mismatch',
      `arm ${armId} expected subquery_fusion=${spec.subquery_fusion}, engine resolved ${resolved.subquery_fusion}`,
    );
  }
  if (resolved.expansion !== spec.expansion) {
    throw new CacheIsolationAbortError(
      'pinned_expansion_mismatch',
      `arm ${armId} expected expansion=${spec.expansion}, engine resolved ${resolved.expansion}`,
    );
  }
  if (resolved.reranker_enabled !== spec.rerank) {
    throw new CacheIsolationAbortError(
      'pinned_reranker_mismatch',
      `arm ${armId} expected reranker_enabled=${spec.rerank}, engine resolved ${resolved.reranker_enabled}`,
    );
  }
  if (resolved.cache_enabled !== false) {
    throw new CacheIsolationAbortError(
      'pinned_cache_not_disabled',
      `arm ${armId} expected cache_enabled=false for isolated execution, engine resolved true`,
    );
  }
  const actualHash = knobsHash(resolved);
  if (actualHash !== expectedCacheOffHash) {
    throw new CacheIsolationAbortError(
      'pinned_knobs_hash_mismatch',
      `arm ${armId} resolved knobsHash ${actualHash} !== expected ${expectedCacheOffHash}`,
    );
  }
  return { resolved, actualHash };
}

// ─── Invariant 3: Frozen Query Expansion Generation & Parity ─────────

export interface FrozenExpansionEntry {
  question_id: string;
  corpus: CorpusKind;
  stratum: string;
  question: string;
  variants: string[];
  model: string;
  generated_at: string;
}

export interface FrozenExpansionsFile {
  schema_version: typeof FROZEN_EXPANSIONS_SCHEMA;
  model: string;
  generated_at: string;
  count: number;
  expansions_sha256: string;
  entries: Record<string, FrozenExpansionEntry>;
}

const BANNED_EXPANSION_MODEL_PATTERNS = [
  /particle/i,
  /claude-(?:sonnet|haiku)-/i,
  /gpt-4o/i,
  /gpt-5\.4-mini/i,
];

export function assertExpansionModelAllowed(model: string): void {
  if (BANNED_EXPANSION_MODEL_PATTERNS.some(re => re.test(model))) {
    throw new PaidArmRefusal(
      `disallowed expansion model ${model} (R150 / zero Particle / gpt-4o suspension / no Sonnet or Haiku)`,
    );
  }
}

function parseExpansionJsonResponse(rawText: string, originalQuery: string): string[] {
  const trimmed = rawText.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1]!.trim() : trimmed;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(candidate.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }
  const rawArr = parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).queries)
    ? ((parsed as Record<string, unknown>).queries as unknown[])
    : [];
  const origNorm = originalQuery.toLowerCase().trim();
  const filtered = rawArr.filter(v => typeof v === 'string' && v.toLowerCase().trim() !== origNorm);
  return sanitizeExpansionOutput(filtered);
}

export async function generateLiveFrozenExpansions(
  questions: readonly CorpusQuestion[],
  opts: {
    model?: string;
    concurrency?: number;
    retries?: number;
    timeoutMs?: number;
    checkpointFile?: string;
    log?: (line: string) => void;
  } = {},
): Promise<{ file: FrozenExpansionsFile; inputTokens: number; outputTokens: number }> {
  const model = opts.model ?? MAX_RRF_AB_DEFAULT_EXPANSION_MODEL;
  assertExpansionModelAllowed(model);
  const colonIdx = model.indexOf(':');
  const provider = colonIdx > 0 ? model.slice(0, colonIdx) : 'gemini';
  const bareModel = colonIdx > 0 ? model.slice(colonIdx + 1) : model;
  if (provider !== 'gemini' && provider !== 'google') {
    throw new PaidArmRefusal(`live Stage-0 expansion generator expects gemini:* (got ${model})`);
  }
  const baseUrl = (process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const parsedUrl = new URL(baseUrl);
  if (parsedUrl.protocol !== 'https:') {
    throw new PaidArmRefusal(`refusing expansion call over non-HTTPS protocol ${parsedUrl.protocol}`);
  }
  if (paidProvider(parsedUrl.hostname) !== 'gemini') {
    throw new PaidArmRefusal(`refusing expansion call to unmetered host ${parsedUrl.hostname}`);
  }
  if (!paidRequestGuardActive()) {
    throw new PaidArmRefusal('paid request guard is not active; refusing outbound Gemini expansion call');
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey) throw new Error('GEMINI_API_KEY is required to generate frozen live expansions');

  const url = `${baseUrl}/v1beta/openai/chat/completions`;
  const retries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 6));
  const generatedAt = new Date().toISOString();
  const entries: Record<string, FrozenExpansionEntry> = {};
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  if (opts.checkpointFile && existsSync(opts.checkpointFile)) {
    const qById = new Map(questions.map(q => [q.question_id, q]));
    const lines = readFileSync(opts.checkpointFile, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as FrozenExpansionEntry;
        const target = qById.get(rec.question_id);
        if (
          target
          && rec.model === model
          && rec.question === target.question
          && Array.isArray(rec.variants)
          && rec.variants.length > 0
          && rec.variants.every(v => typeof v === 'string' && v.trim().length > 0)
        ) {
          entries[rec.question_id] = rec;
        }
      } catch {
        // Ignore truncated trailing checkpoint line from prior crash.
      }
    }
    if (Object.keys(entries).length > 0 && opts.log) {
      opts.log(`[max-rrf-ab] resumed ${Object.keys(entries).length}/${questions.length} frozen expansions from checkpoint`);
    }
  }
  if (opts.checkpointFile) {
    mkdirSync(dirname(opts.checkpointFile), { recursive: true });
  }

  class NonRetryableExpansionHttpError extends Error {}

  const abortController = new AbortController();
  let firstError: unknown = null;
  const failPool = (err: unknown) => {
    if (firstError === null) firstError = err;
    if (!abortController.signal.aborted) abortController.abort();
  };

  const abortableSleep = (ms: number): Promise<void> =>
    new Promise(resolveSleep => {
      if (abortController.signal.aborted) {
        resolveSleep();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolveSleep();
      };
      const timer = setTimeout(() => {
        abortController.signal.removeEventListener('abort', onAbort);
        resolveSleep();
      }, ms);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    });

  let cursor = 0;
  const worker = async () => {
    while (!abortController.signal.aborted && cursor < questions.length) {
      const idx = cursor++;
      const q = questions[idx]!;
      if (entries[q.question_id]) continue;
      const prompt = buildExpansionPrompt(q.question);
      let lastErr: Error | null = null;
      let variants: string[] | null = null;

      for (let attempt = 0; attempt <= retries; attempt++) {
        if (abortController.signal.aborted) return;
        if (attempt > 0) {
          await abortableSleep(Math.min(10_000, 1000 * Math.pow(2, attempt - 1)));
          if (abortController.signal.aborted) return;
        }
        try {
          if (!paidRequestGuardActive()) {
            throw new PaidArmRefusal('paid request guard uninstalled before outbound Gemini expansion call');
          }
          const resp = await globalThis.fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: bareModel,
              messages: [{ role: 'user', content: prompt }],
              max_completion_tokens: 2048,
              reasoning_effort: 'low',
              temperature: 0,
            }),
            signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(timeoutMs)]),
          });
          const rawBody = await resp.text();
          if (!resp.ok) {
            const errMsg = `HTTP ${resp.status} from gemini expansion: ${sanitizeErrorMessage(rawBody)}`;
            if (resp.status === 429 || resp.status >= 500) {
              lastErr = new Error(errMsg);
              continue;
            }
            throw new NonRetryableExpansionHttpError(errMsg);
          }
          const json = JSON.parse(rawBody) as {
            choices?: Array<{ message?: { content?: string } }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          totalInputTokens += Number(json.usage?.prompt_tokens ?? 0);
          totalOutputTokens += Number(json.usage?.completion_tokens ?? 0);
          const content = String(json.choices?.[0]?.message?.content ?? '');
          const parsed = parseExpansionJsonResponse(content, q.question);
          if (parsed.length === 0) {
            lastErr = new Error(`expansion returned 0 valid variants for ${q.question_id}`);
            continue;
          }
          variants = parsed;
          break;
        } catch (err) {
          if (abortController.signal.aborted) return;
          if (
            err instanceof BudgetExceededError
            || err instanceof PaidArmRefusal
            || err instanceof WindowRefusal
            || err instanceof NonRetryableExpansionHttpError
          ) {
            failPool(err);
            return;
          }
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
      }

      if (abortController.signal.aborted) return;
      if (!variants || variants.length === 0) {
        failPool(
          new ExpansionParityAbortError(
            'expansion_generation_failed',
            `failed to generate frozen expansion variants for ${q.question_id}: ${sanitizeErrorMessage(lastErr?.message ?? 'unknown')}`,
          ),
        );
        return;
      }

      const entry: FrozenExpansionEntry = {
        question_id: q.question_id,
        corpus: q.corpus,
        stratum: q.stratum,
        question: q.question,
        variants,
        model,
        generated_at: generatedAt,
      };
      entries[q.question_id] = entry;
      if (opts.checkpointFile) {
        appendFileSync(opts.checkpointFile, JSON.stringify(entry) + '\n', 'utf8');
      }
      if ((Object.keys(entries).length % 10 === 0 || Object.keys(entries).length === questions.length) && opts.log) {
        opts.log(`[max-rrf-ab] frozen expansions generated: ${Object.keys(entries).length}/${questions.length}`);
      }
    }
  };

  const settled = await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));
  if (firstError !== null) throw firstError;
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;

  const sortedEntries: Record<string, FrozenExpansionEntry> = {};
  for (const id of Object.keys(entries).sort()) sortedEntries[id] = entries[id]!;

  const file: FrozenExpansionsFile = {
    schema_version: FROZEN_EXPANSIONS_SCHEMA,
    model,
    generated_at: generatedAt,
    count: Object.keys(sortedEntries).length,
    expansions_sha256: sha256Json(sortedEntries),
    entries: sortedEntries,
  };
  return { file, inputTokens: totalInputTokens, outputTokens: totalOutputTokens };
}

export function loadFrozenExpansionsFile(
  path: string,
  questions: readonly CorpusQuestion[],
  opts: { allowSynthetic?: boolean; expectedModel?: string } = {},
): FrozenExpansionsFile {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as FrozenExpansionsFile;
  if (parsed.schema_version !== FROZEN_EXPANSIONS_SCHEMA) {
    throw new ExpansionParityAbortError('invalid_expansions_schema', `unexpected schema ${String(parsed.schema_version)}`);
  }
  const declaredModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (!declaredModel) {
    throw new ExpansionParityAbortError('missing_expansions_model', 'frozen expansions file is missing a non-empty model');
  }
  if (!opts.allowSynthetic) {
    assertExpansionModelAllowed(declaredModel);
    if (/^synthetic:/i.test(declaredModel)) {
      throw new ExpansionParityAbortError(
        'synthetic_expansions_in_paid_mode',
        `refusing synthetic frozen expansions model ${declaredModel} in paid mode`,
      );
    }
  }
  if (opts.expectedModel && declaredModel !== opts.expectedModel.trim()) {
    throw new ExpansionParityAbortError(
      'expansions_model_mismatch',
      `frozen expansions model ${declaredModel} !== requested --expansion-model ${opts.expectedModel}`,
    );
  }
  const recomputed = sha256Json(parsed.entries);
  if (recomputed !== parsed.expansions_sha256) {
    throw new ExpansionParityAbortError(
      'expansions_sha256_mismatch',
      `frozen expansions digest mismatch: expected ${parsed.expansions_sha256}, computed ${recomputed}`,
    );
  }
  for (const q of questions) {
    const entry = parsed.entries[q.question_id];
    if (!entry) {
      throw new ExpansionParityAbortError('missing_frozen_expansion', `missing frozen expansion for ${q.question_id}`);
    }
    const entryModel = typeof entry.model === 'string' ? entry.model.trim() : '';
    if (!entryModel) {
      throw new ExpansionParityAbortError(
        'missing_entry_model',
        `frozen expansion entry for ${q.question_id} is missing a non-empty model`,
      );
    }
    if (entryModel !== declaredModel) {
      throw new ExpansionParityAbortError(
        'entry_model_mismatch',
        `frozen expansion entry model ${entryModel} for ${q.question_id} !== file model ${declaredModel}`,
      );
    }
    if (!opts.allowSynthetic) {
      assertExpansionModelAllowed(entryModel);
      if (/^synthetic:/i.test(entryModel)) {
        throw new ExpansionParityAbortError(
          'synthetic_expansions_in_paid_mode',
          `refusing synthetic frozen expansion entry model ${entryModel} for ${q.question_id} in paid mode`,
        );
      }
    }
    if (entry.question !== q.question) {
      throw new ExpansionParityAbortError(
        'frozen_expansion_question_mismatch',
        `question text changed for ${q.question_id}`,
      );
    }
    if (
      !Array.isArray(entry.variants)
      || entry.variants.length === 0
      || !entry.variants.every(v => typeof v === 'string' && v.trim().length > 0)
    ) {
      throw new ExpansionParityAbortError('empty_frozen_expansion', `invalid or empty variants for ${q.question_id}`);
    }
  }
  return parsed;
}

export interface ExpansionParityReport {
  verified: boolean;
  expansions_sha256: string;
  expansion_model: string;
  mean_variants_per_question: number;
  questions_verified: number;
}

export function verifyFrozenExpansionReplay(
  replayedByArm: Record<ExecutionArmId, Record<string, string[]>>,
  expansionAppliedByArm: Record<ExecutionArmId, Record<string, boolean>>,
  frozen: FrozenExpansionsFile,
  questionIds: readonly string[],
): ExpansionParityReport {
  const noExpandArms: ExecutionArmId[] = ['arm1_shipped_baseline', 'arm1_aa_replicate'];
  const expandArms: ExecutionArmId[] = ['arm2_max_rrf_rerank', 'arm3_max_rrf_no_rerank', 'arm4_legacy_sum_rerank'];

  let totalVariants = 0;
  for (const qid of questionIds) {
    const expected = frozen.entries[qid]?.variants;
    if (!expected || expected.length === 0) {
      throw new ExpansionParityAbortError('missing_frozen_entry', `no frozen expansion variants for ${qid}`);
    }
    totalVariants += expected.length;

    for (const arm of noExpandArms) {
      const seen = replayedByArm[arm]?.[qid] ?? [];
      if (seen.length > 0 || expansionAppliedByArm[arm]?.[qid] === true) {
        throw new ExpansionParityAbortError(
          'unexpected_expansion_on_baseline',
          `baseline arm ${arm} unexpectedly expanded ${qid}`,
        );
      }
    }

    const expectedJson = JSON.stringify(expected);
    for (const arm of expandArms) {
      const seen = replayedByArm[arm]?.[qid];
      if (!seen || JSON.stringify(seen) !== expectedJson) {
        throw new ExpansionParityAbortError(
          'replayed_expansion_drift',
          `arm ${arm} replayed ${JSON.stringify(seen)} for ${qid}, expected frozen ${expectedJson}`,
        );
      }
      if (expansionAppliedByArm[arm]?.[qid] !== true) {
        throw new ExpansionParityAbortError(
          'expansion_not_applied',
          `arm ${arm} did not record meta.expansion_applied=true for ${qid}`,
        );
      }
    }
  }

  return {
    verified: true,
    expansions_sha256: frozen.expansions_sha256,
    expansion_model: frozen.model,
    mean_variants_per_question: questionIds.length > 0 ? round6(totalVariants / questionIds.length) : 0,
    questions_verified: questionIds.length,
  };
}

// ─── Engine Execution Helpers ────────────────────────────────────────

const PRESERVE_TABLES = new Set([
  'sources',
  'config',
  'gbrain_cycle_locks',
  'subagent_rate_leases',
  'persistence_brain',
  'shared_skill_state',
  'page_generation_clock',
]);

async function resetEngineTables(engine: PGLiteEngine): Promise<void> {
  const rows = await engine.executeRaw<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  const targets = rows.map(r => r.tablename).filter(t => !PRESERVE_TABLES.has(t));
  if (targets.length === 0) return;
  const list = targets.map(t => `"${t.replace(/"/g, '""')}"`).join(', ');
  await engine.executeRaw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

function extractSessionIdFromSlug(slug: string, opaqueToOriginal?: Record<string, string>): string {
  const raw = slug.replace(/^chat\//i, '').toLowerCase();
  if (opaqueToOriginal && opaqueToOriginal[raw]) return opaqueToOriginal[raw]!;
  return raw;
}

export interface PerQuestionArmRow {
  arm: ExecutionArmId;
  question_id: string;
  corpus: CorpusKind;
  stratum: string;
  cluster_id: string;
  gold_session_ids: string[];
  retrieved_top_10: string[];
  distinct_sessions_returned: number;
  recall_all_at_5: number;
  recall_all_at_10: number;
  recall_any_at_5: number;
  recall_any_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  mrr_full: number;
  feasible_at_5: boolean;
  feasible_at_10: boolean;
  latency_ms: number;
  expansion_applied: boolean;
  rerank_scored_count: number;
  rerank_total_count: number;
  knobs_hash: string;
  degraded_stages?: string[];
}

export function assertPageImported(
  res: { status: string; chunks?: number; skip_reason?: string; error?: string },
  slug: string,
): void {
  if (res.status !== 'imported' || (res.chunks ?? 0) <= 0) {
    throw new Error(
      `corpus page import refused/skipped for ${slug}: status=${res.status}, chunks=${res.chunks ?? 0}`
      + (res.skip_reason ? `, skip_reason=${res.skip_reason}` : '')
      + (res.error ? `, error=${res.error}` : ''),
    );
  }
}

export function scoreRetrievedSessions(
  retrievedSessions: readonly string[],
  goldSessionIds: readonly string[],
): {
  recall_all_at_5: number;
  recall_all_at_10: number;
  recall_any_at_5: number;
  recall_any_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  mrr_full: number;
  feasible_at_5: boolean;
  feasible_at_10: boolean;
} {
  const ids = uniqueInOrder(retrievedSessions.map(s => s.toLowerCase()));
  const gt = new Set(goldSessionIds.map(s => s.toLowerCase()));
  const grades = new Map<string, number>([...gt].map(id => [id, 1]));
  const rAll5 = recallAllAtK(ids, gt, 5);
  const rAll10 = recallAllAtK(ids, gt, 10);
  const rAny5 = recallAnyAtK(ids, gt, 5);
  const rAny10 = recallAnyAtK(ids, gt, 10);
  const ndcg10 = ndcgAtK(ids, grades, 10);
  const mrr10 = reciprocalRank(ids.slice(0, 10), gt);
  const mrrFull = reciprocalRank(ids, gt);
  return {
    recall_all_at_5: Number.isFinite(rAll5) ? rAll5 : 0,
    recall_all_at_10: Number.isFinite(rAll10) ? rAll10 : 0,
    recall_any_at_5: Number.isFinite(rAny5) ? rAny5 : 0,
    recall_any_at_10: Number.isFinite(rAny10) ? rAny10 : 0,
    ndcg_at_10: Number.isFinite(ndcg10) ? round6(ndcg10) : 0,
    mrr: Number.isFinite(mrr10) ? round6(mrr10) : 0,
    mrr_full: Number.isFinite(mrrFull) ? round6(mrrFull) : 0,
    feasible_at_5: gt.size <= 5,
    feasible_at_10: gt.size <= 10,
  };
}

interface ArmExecutionHooks {
  keyless: boolean;
  keylessRerankerFn?: (input: RerankInput) => Promise<RerankResult[]>;
  rerankerOverrideByArm?: Partial<Record<ExecutionArmId, (input: RerankInput) => Promise<RerankResult[]>>>;
  mutateExpansionVariant?: { arm: ExecutionArmId; questionId: string; mutatedVariant: string };
  fetchLimit: number;
  log?: (line: string) => void;
}

async function runSingleArmIsolated(
  armId: ExecutionArmId,
  bundle: CorpusBundle,
  frozen: FrozenExpansionsFile,
  expectedCacheOffHash: string,
  hooks: ArmExecutionHooks,
): Promise<{
  rows: PerQuestionArmRow[];
  replayedExpansions: Record<string, string[]>;
  expansionApplied: Record<string, boolean>;
  rerankCallsSucceeded: number;
  rerankFallbacksObserved: number;
}> {
  const spec = ARM_SPECS[armId];
  const rows: PerQuestionArmRow[] = [];
  const replayedExpansions: Record<string, string[]> = {};
  const expansionApplied: Record<string, boolean> = {};
  let rerankCallsSucceeded = 0;
  let rerankFallbacksObserved = 0;

  clearQueryEmbedCache();

  const createFreshArmEngine = async (): Promise<PGLiteEngine> => {
    const engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await pinAndVerifyArmConfig(engine, armId, hooks.fetchLimit, expectedCacheOffHash);
    return engine;
  };

  const executeQuery = async (
    engine: PGLiteEngine,
    q: CorpusQuestion,
    opaqueMap?: Record<string, string>,
  ): Promise<PerQuestionArmRow> => {
    const qStart = Date.now();
    const frozenEntry = frozen.entries[q.question_id];
    const replayed: string[] = [];

    let expandFn: ((query: string) => Promise<string[]>) | undefined;
    if (spec.expansion) {
      expandFn = async (incomingQuery: string) => {
        if (!frozenEntry) {
          throw new ExpansionParityAbortError('missing_frozen_entry', `missing expansion for ${q.question_id}`);
        }
        if (incomingQuery !== q.question) {
          throw new ExpansionParityAbortError('query_mismatch_at_replay', `replay mismatch for ${q.question_id}`);
        }
        const variants = [...frozenEntry.variants];
        if (
          hooks.mutateExpansionVariant
          && hooks.mutateExpansionVariant.arm === armId
          && hooks.mutateExpansionVariant.questionId === q.question_id
          && variants.length > 0
        ) {
          variants[0] = hooks.mutateExpansionVariant.mutatedVariant;
        }
        replayed.length = 0;
        replayed.push(...variants);
        return [incomingQuery, ...variants];
      };
    }

    let capturedMeta: HybridSearchMeta | null = null;
    const customRerankFn = hooks.rerankerOverrideByArm?.[armId] ?? (hooks.keyless ? hooks.keylessRerankerFn : undefined);

    const searchOpts: Parameters<typeof hybridSearch>[2] = {
      limit: hooks.fetchLimit,
      tokenBudget: 0,
      expansion: spec.expansion,
      ...(expandFn ? { expandFn } : {}),
      ...(hooks.keyless ? { queryEmbedFn: (text: string) => deterministicKeylessEmbed(text) } : {}),
      ...(spec.rerank && customRerankFn
        ? {
            reranker: {
              enabled: true,
              topNIn: hooks.fetchLimit,
              topNOut: null,
              model: spec.reranker_model ?? MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
              timeoutMs: DEFAULT_RERANKER_TIMEOUT_MS,
              rerankerFn: customRerankFn,
            },
          }
        : {}),
      onMeta: (m: HybridSearchMeta) => {
        capturedMeta = m;
      },
    };

    const results = await hybridSearch(engine, q.question, searchOpts);
    const latencyMs = Date.now() - qStart;

    let rerankCheck: RerankVerificationResult;
    try {
      rerankCheck = assertRerankContract(armId, q.question_id, results, capturedMeta, hooks.fetchLimit);
    } catch (err) {
      if (err instanceof RerankerFailOpenAbortError) {
        rerankFallbacksObserved++;
      }
      throw err;
    }
    if (spec.rerank && results.length > 0) {
      rerankCallsSucceeded++;
    }

    const applied = Boolean((capturedMeta as HybridSearchMeta | null)?.expansion_applied);
    replayedExpansions[q.question_id] = replayed;
    expansionApplied[q.question_id] = applied;

    const distinctSessions = uniqueInOrder(
      results.map(r => extractSessionIdFromSlug(r.slug, opaqueMap ?? q.opaque_to_original)),
    );
    const scores = scoreRetrievedSessions(distinctSessions, q.gold_session_ids);

    return {
      arm: armId,
      question_id: q.question_id,
      corpus: q.corpus,
      stratum: q.stratum,
      cluster_id: q.cluster_id,
      gold_session_ids: q.gold_session_ids,
      retrieved_top_10: distinctSessions.slice(0, DEFAULT_TOP_K),
      distinct_sessions_returned: distinctSessions.length,
      ...scores,
      latency_ms: latencyMs,
      expansion_applied: applied,
      rerank_scored_count: rerankCheck.scoredCount,
      rerank_total_count: rerankCheck.totalCount,
      knobs_hash: expectedCacheOffHash,
      ...(rerankCheck.degradedStages.length > 0 ? { degraded_stages: rerankCheck.degradedStages } : {}),
    };
  };

  const worldQuestionsByWorld = new Map<string, CorpusQuestion[]>();
  const haystackQuestions: CorpusQuestion[] = [];
  for (const q of bundle.questions) {
    if (q.world_id) {
      const list = worldQuestionsByWorld.get(q.world_id) ?? [];
      list.push(q);
      worldQuestionsByWorld.set(q.world_id, list);
    } else {
      haystackQuestions.push(q);
    }
  }

  for (const world of bundle.worlds) {
    const qs = worldQuestionsByWorld.get(world.world_id) ?? [];
    if (qs.length === 0) continue;
    const engine = await createFreshArmEngine();
    try {
      for (let i = 0; i < world.pages.length; i++) {
        const page = world.pages[i]!;
        const imp = await importFromContentEmbedded(engine, page.slug, page.content);
        assertPageImported(imp, page.slug);
        if ((i + 1) % 100 === 0 && hooks.log) {
          hooks.log(`[${armId}] world ${world.world_id} ingested ${i + 1}/${world.pages.length} sessions`);
        }
      }
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i]!;
        const row = await executeQuery(engine, q, world.opaque_to_original);
        rows.push(row);
      }
      if (hooks.log) {
        hooks.log(`[${armId}] world ${world.world_id}: scored ${qs.length} questions`);
      }
    } finally {
      try { await engine.disconnect(); } catch { /* ignore */ }
    }
  }

  if (haystackQuestions.length > 0) {
    const RECYCLE_EVERY = 16;
    let engine = await createFreshArmEngine();
    try {
      for (let i = 0; i < haystackQuestions.length; i++) {
        const q = haystackQuestions[i]!;
        if (i > 0 && i % RECYCLE_EVERY === 0) {
          try { await engine.disconnect(); } catch { /* ignore */ }
          engine = await createFreshArmEngine();
        } else if (i > 0) {
          await resetEngineTables(engine);
        }
        const pages = q.haystack_pages ?? [];
        for (const page of pages) {
          const imp = await importFromContentEmbedded(engine, page.slug, page.content);
          assertPageImported(imp, page.slug);
        }
        const row = await executeQuery(engine, q, q.opaque_to_original);
        rows.push(row);
        if (((i + 1) % 8 === 0 || i === haystackQuestions.length - 1) && hooks.log) {
          const hits5 = rows.filter(r => r.corpus === q.corpus && r.recall_all_at_5 === 1).length;
          const totalCorpus = rows.filter(r => r.corpus === q.corpus).length;
          hooks.log(`[${armId}] ${q.corpus} ${i + 1}/${haystackQuestions.length} recall_all@5=${((hits5 / totalCorpus) * 100).toFixed(1)}%`);
        }
      }
    } finally {
      try { await engine.disconnect(); } catch { /* ignore */ }
    }
  }

  return {
    rows,
    replayedExpansions,
    expansionApplied,
    rerankCallsSucceeded,
    rerankFallbacksObserved,
  };
}

export interface UnitCheckpointProvenance {
  gbrain_version: string;
  gbrain_pin: string;
  benchmark_version: string;
  embedding_model: string;
  embedding_dimensions: number;
  reranker_model: string;
  budget_run_id?: string | null;
}

interface UnitArmCheckpoint {
  schema_version: 'max-rrf-unit-ckpt/v2';
  unit_key: string;
  arm: ExecutionArmId;
  knobs_hash: string;
  expansions_sha256: string;
  dataset_digests_sha256: string;
  fetch_limit: number;
  gbrain_version: string;
  gbrain_pin: string;
  benchmark_version: string;
  embedding_model: string;
  embedding_dimensions: number;
  reranker_model: string;
  budget_run_id?: string | null;
  question_ids: string[];
  rows: PerQuestionArmRow[];
  replayed_expansions: Record<string, string[]>;
  expansion_applied: Record<string, boolean>;
  rerank_calls_succeeded: number;
  rerank_fallbacks_observed: number;
}

function unitCheckpointPath(checkpointDir: string, unitKey: string, armId: ExecutionArmId): string {
  const safeKey = unitKey.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return join(checkpointDir, 'units', safeKey, `${armId}.json`);
}

function tryLoadUnitCheckpoint(
  checkpointDir: string | null,
  unitKey: string,
  armId: ExecutionArmId,
  expected: {
    knobsHash: string;
    expansionsSha256: string;
    datasetDigestsSha256: string;
    fetchLimit: number;
    questionIds: readonly string[];
    provenance: UnitCheckpointProvenance;
  },
): UnitArmCheckpoint | null {
  if (!checkpointDir) return null;
  const p = unitCheckpointPath(checkpointDir, unitKey, armId);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as UnitArmCheckpoint;
    if (
      parsed.schema_version !== 'max-rrf-unit-ckpt/v2'
      || parsed.unit_key !== unitKey
      || parsed.arm !== armId
      || parsed.knobs_hash !== expected.knobsHash
      || parsed.expansions_sha256 !== expected.expansionsSha256
      || parsed.dataset_digests_sha256 !== expected.datasetDigestsSha256
      || parsed.fetch_limit !== expected.fetchLimit
      || parsed.gbrain_version !== expected.provenance.gbrain_version
      || parsed.gbrain_pin !== expected.provenance.gbrain_pin
      || parsed.benchmark_version !== expected.provenance.benchmark_version
      || parsed.embedding_model !== expected.provenance.embedding_model
      || parsed.embedding_dimensions !== expected.provenance.embedding_dimensions
      || parsed.reranker_model !== expected.provenance.reranker_model
      || (expected.provenance.budget_run_id
        && parsed.budget_run_id !== expected.provenance.budget_run_id)
      || JSON.stringify(parsed.question_ids) !== JSON.stringify(expected.questionIds)
      || !Array.isArray(parsed.rows)
      || parsed.rows.length !== expected.questionIds.length
      || parsed.rerank_fallbacks_observed !== 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function connectPgliteFromSnapshot(snapshotTarPath: string | null): Promise<PGLiteEngine> {
  const prevSnap = process.env.GBRAIN_PGLITE_SNAPSHOT;
  if (snapshotTarPath) process.env.GBRAIN_PGLITE_SNAPSHOT = snapshotTarPath;
  else delete process.env.GBRAIN_PGLITE_SNAPSHOT;
  const engine = new PGLiteEngine();
  try {
    await engine.connect({});
    await engine.initSchema();
    return engine;
  } catch (err) {
    try { await engine.disconnect(); } catch { /* ignore */ }
    throw err;
  } finally {
    if (prevSnap === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
    else process.env.GBRAIN_PGLITE_SNAPSHOT = prevSnap;
  }
}

export async function runBundleSnapshotIsolated(
  bundle: CorpusBundle,
  frozen: FrozenExpansionsFile,
  isolation: KnobsHashIsolationReport,
  hooks: ArmExecutionHooks & {
    checkpointDir?: string | null;
    arms?: readonly ExecutionArmId[];
    maxNewUnits?: number | null;
    requireAllCached?: boolean;
    provenance?: UnitCheckpointProvenance;
  },
): Promise<{
  rowsByArm: Record<ExecutionArmId, PerQuestionArmRow[]>;
  replayedByArm: Record<ExecutionArmId, Record<string, string[]>>;
  appliedByArm: Record<ExecutionArmId, Record<string, boolean>>;
  totalRerankSucceeded: number;
  totalRerankFallbacks: number;
  checkpointHits: number;
  partial: boolean;
  completedUnits: number;
  totalUnits: number;
  newUnitsProcessed: number;
}> {
  const armsToRun = hooks.arms ?? ALL_EXECUTION_ARMS;
  const checkpointDir = hooks.checkpointDir ?? null;
  const datasetDigestsSha256 = sha256Json(bundle.dataset_digests);
  const rowsByArm = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
  const replayedByArm = {} as Record<ExecutionArmId, Record<string, string[]>>;
  const appliedByArm = {} as Record<ExecutionArmId, Record<string, boolean>>;
  for (const armId of armsToRun) {
    rowsByArm[armId] = [];
    replayedByArm[armId] = {};
    appliedByArm[armId] = {};
  }
  let totalRerankSucceeded = 0;
  let totalRerankFallbacks = 0;
  let checkpointHits = 0;

  interface EvalUnit {
    unitKey: string;
    label: string;
    pages: CorpusPage[];
    questions: CorpusQuestion[];
    opaqueMap?: Record<string, string>;
  }

  const worldQuestionsByWorld = new Map<string, CorpusQuestion[]>();
  const haystackQuestions: CorpusQuestion[] = [];
  for (const q of bundle.questions) {
    if (q.world_id) {
      const list = worldQuestionsByWorld.get(q.world_id) ?? [];
      list.push(q);
      worldQuestionsByWorld.set(q.world_id, list);
    } else {
      haystackQuestions.push(q);
    }
  }

  const units: EvalUnit[] = [];
  for (const world of bundle.worlds) {
    const qs = worldQuestionsByWorld.get(world.world_id) ?? [];
    if (qs.length === 0) continue;
    units.push({
      unitKey: `world:${world.world_id}`,
      label: `world ${world.world_id} (${qs.length}q, ${world.pages.length}p)`,
      pages: world.pages,
      questions: qs,
      opaqueMap: world.opaque_to_original,
    });
  }
  for (const q of haystackQuestions) {
    const pages = q.haystack_pages ?? [];
    units.push({
      unitKey: `q:${q.question_id}`,
      label: `${q.corpus}/${q.question_id} (${pages.length}p)`,
      pages,
      questions: [q],
      opaqueMap: q.opaque_to_original,
    });
  }

  const snapScratch = mkdtempSync(join(tmpdir(), 'max-rrf-pglite-snap-'));
  const schemaHash = computeSnapshotSchemaHash(crypto, fs);
  const embedModel = getEmbeddingModel();
  const embedDims = getEmbeddingDimensions();
  const versionSidecar = schemaHash ? `${schemaHash}\ndims=${embedDims}\nmodel=${embedModel}\n` : null;
  const resolvedProduct = productIdentity('gbrain');
  const ckptProvenance: UnitCheckpointProvenance = hooks.provenance ?? {
    gbrain_version: resolvedProduct.version ?? 'unknown',
    gbrain_pin: resolvedProduct.declared_pin ?? `gbrain@${resolvedProduct.version ?? 'unknown'}`,
    benchmark_version: BENCHMARK_VERSION,
    embedding_model: hooks.keyless ? 'synthetic:keyless-hash' : embedModel,
    embedding_dimensions: embedDims,
    reranker_model: hooks.keyless ? 'synthetic:keyless-reranker' : MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
    budget_run_id: null,
  };
  let schemaTarPath: string | null = null;

  const ensureSchemaSnapshot = async (): Promise<string | null> => {
    if (schemaTarPath) return schemaTarPath;
    if (!versionSidecar) return null;
    const base = await connectPgliteFromSnapshot(null);
    try {
      const tar = join(snapScratch, 'schema.tar');
      const data = new Uint8Array(await (await base.db.dumpDataDir('none')).arrayBuffer());
      writeFileSync(tar, data);
      writeFileSync(join(snapScratch, 'schema.version'), versionSidecar);
      schemaTarPath = tar;
      return tar;
    } finally {
      try { await base.disconnect(); } catch { /* ignore */ }
    }
  };

  const runQueryOnArmEngine = async (
    engine: PGLiteEngine,
    armId: ExecutionArmId,
    q: CorpusQuestion,
    opaqueMap?: Record<string, string>,
  ): Promise<{
    row: PerQuestionArmRow;
    replayed: string[];
    applied: boolean;
    rerankSucceeded: number;
    rerankFallbacks: number;
  }> => {
    const spec = ARM_SPECS[armId];
    const qStart = Date.now();
    const frozenEntry = frozen.entries[q.question_id];
    const replayed: string[] = [];

    let expandFn: ((query: string) => Promise<string[]>) | undefined;
    if (spec.expansion) {
      expandFn = async (incomingQuery: string) => {
        if (!frozenEntry) {
          throw new ExpansionParityAbortError('missing_frozen_entry', `missing expansion for ${q.question_id}`);
        }
        if (incomingQuery !== q.question) {
          throw new ExpansionParityAbortError('query_mismatch_at_replay', `replay mismatch for ${q.question_id}`);
        }
        const variants = [...frozenEntry.variants];
        if (
          hooks.mutateExpansionVariant
          && hooks.mutateExpansionVariant.arm === armId
          && hooks.mutateExpansionVariant.questionId === q.question_id
          && variants.length > 0
        ) {
          variants[0] = hooks.mutateExpansionVariant.mutatedVariant;
        }
        replayed.length = 0;
        replayed.push(...variants);
        return [incomingQuery, ...variants];
      };
    }

    let capturedMeta: HybridSearchMeta | null = null;
    const customRerankFn = hooks.rerankerOverrideByArm?.[armId] ?? (hooks.keyless ? hooks.keylessRerankerFn : undefined);
    const searchOpts: Parameters<typeof hybridSearch>[2] = {
      limit: hooks.fetchLimit,
      tokenBudget: 0,
      expansion: spec.expansion,
      ...(expandFn ? { expandFn } : {}),
      ...(hooks.keyless ? { queryEmbedFn: (text: string) => deterministicKeylessEmbed(text) } : {}),
      ...(spec.rerank && customRerankFn
        ? {
            reranker: {
              enabled: true,
              topNIn: hooks.fetchLimit,
              topNOut: null,
              model: spec.reranker_model ?? MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
              timeoutMs: DEFAULT_RERANKER_TIMEOUT_MS,
              rerankerFn: customRerankFn,
            },
          }
        : {}),
      onMeta: (m: HybridSearchMeta) => {
        capturedMeta = m;
      },
    };

    const results = await hybridSearch(engine, q.question, searchOpts);
    const latencyMs = Date.now() - qStart;
    let rerankFallbacks = 0;
    let rerankCheck: RerankVerificationResult;
    try {
      rerankCheck = assertRerankContract(armId, q.question_id, results, capturedMeta, hooks.fetchLimit);
    } catch (err) {
      if (err instanceof RerankerFailOpenAbortError) rerankFallbacks++;
      throw err;
    }
    const rerankSucceeded = spec.rerank && results.length > 0 ? 1 : 0;
    const applied = Boolean((capturedMeta as HybridSearchMeta | null)?.expansion_applied);
    const distinctSessions = uniqueInOrder(
      results.map(r => extractSessionIdFromSlug(r.slug, opaqueMap ?? q.opaque_to_original)),
    );
    const scores = scoreRetrievedSessions(distinctSessions, q.gold_session_ids);

    return {
      row: {
        arm: armId,
        question_id: q.question_id,
        corpus: q.corpus,
        stratum: q.stratum,
        cluster_id: q.cluster_id,
        gold_session_ids: q.gold_session_ids,
        retrieved_top_10: distinctSessions.slice(0, DEFAULT_TOP_K),
        distinct_sessions_returned: distinctSessions.length,
        ...scores,
        latency_ms: latencyMs,
        expansion_applied: applied,
        rerank_scored_count: rerankCheck.scoredCount,
        rerank_total_count: rerankCheck.totalCount,
        knobs_hash: isolation.cache_off_hashes[armId],
        ...(rerankCheck.degradedStages.length > 0 ? { degraded_stages: rerankCheck.degradedStages } : {}),
      },
      replayed,
      applied,
      rerankSucceeded,
      rerankFallbacks,
    };
  };

  const rowMapByArm = {} as Record<ExecutionArmId, Map<string, PerQuestionArmRow>>;
  for (const armId of armsToRun) rowMapByArm[armId] = new Map();
  let newUnitsProcessed = 0;
  let completedUnits = 0;
  let partial = false;

  try {
    for (let uIdx = 0; uIdx < units.length; uIdx++) {
      const unit = units[uIdx]!;
      const unitQids = unit.questions.map(q => q.question_id);
      const missingArms: ExecutionArmId[] = [];

      for (const armId of armsToRun) {
        const ckpt = tryLoadUnitCheckpoint(checkpointDir, unit.unitKey, armId, {
          knobsHash: isolation.cache_off_hashes[armId],
          expansionsSha256: frozen.expansions_sha256,
          datasetDigestsSha256,
          fetchLimit: hooks.fetchLimit,
          questionIds: unitQids,
          provenance: ckptProvenance,
        });
        if (ckpt) {
          checkpointHits++;
          for (const r of ckpt.rows) rowMapByArm[armId].set(r.question_id, r);
          Object.assign(replayedByArm[armId], ckpt.replayed_expansions);
          Object.assign(appliedByArm[armId], ckpt.expansion_applied);
          totalRerankSucceeded += ckpt.rerank_calls_succeeded;
          totalRerankFallbacks += ckpt.rerank_fallbacks_observed;
        } else {
          missingArms.push(armId);
        }
      }

      if (missingArms.length === 0) {
        completedUnits++;
        if (((uIdx + 1) % 25 === 0 || uIdx === units.length - 1) && hooks.log) {
          hooks.log(`[max-rrf-ab] checkpoint resumed unit ${uIdx + 1}/${units.length} (${unit.label})`);
        }
        continue;
      }
      if (hooks.requireAllCached) {
        throw new Error(
          `--assemble-from-checkpoint refused: unit ${unit.unitKey} is missing cached arms [${missingArms.join(', ')}] in ${checkpointDir ?? '(none)'}`,
        );
      }
      if (hooks.maxNewUnits && newUnitsProcessed >= hooks.maxNewUnits) {
        partial = true;
        break;
      }

      const baseSnap = await ensureSchemaSnapshot();
      const unitTar = join(snapScratch, `unit-${uIdx}.tar`);
      const unitVer = join(snapScratch, `unit-${uIdx}.version`);
      let hasUnitSnap = false;
      if (versionSidecar) {
        const ingestEngine = await connectPgliteFromSnapshot(baseSnap);
        try {
          for (const page of unit.pages) {
            const imp = await importFromContentEmbedded(ingestEngine, page.slug, page.content);
            assertPageImported(imp, page.slug);
          }
          const data = new Uint8Array(await (await ingestEngine.db.dumpDataDir('none')).arrayBuffer());
          writeFileSync(unitTar, data);
          writeFileSync(unitVer, versionSidecar);
          hasUnitSnap = true;
        } finally {
          try { await ingestEngine.disconnect(); } catch { /* ignore */ }
        }
      }

      try {
        for (const armId of missingArms) {
          clearQueryEmbedCache();
          const armEngine = hasUnitSnap
            ? await connectPgliteFromSnapshot(unitTar)
            : await connectPgliteFromSnapshot(baseSnap);
          try {
            if (hasUnitSnap) {
              const cntRes = await armEngine.db.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM pages');
              const restoredPages = Number(cntRes.rows[0]?.cnt ?? 0);
              if (restoredPages !== unit.pages.length) {
                throw new Error(
                  `PGLite snapshot restore failed closed for ${unit.unitKey} (${armId}): expected ${unit.pages.length} pages, restored ${restoredPages}`,
                );
              }
            } else {
              for (const page of unit.pages) {
                const imp = await importFromContentEmbedded(armEngine, page.slug, page.content);
                assertPageImported(imp, page.slug);
              }
            }
            await pinAndVerifyArmConfig(armEngine, armId, hooks.fetchLimit, isolation.cache_off_hashes[armId]);

            const unitRows: PerQuestionArmRow[] = [];
            const unitReplayed: Record<string, string[]> = {};
            const unitApplied: Record<string, boolean> = {};
            let unitRerankOk = 0;
            let unitRerankFail = 0;

            for (const q of unit.questions) {
              const res = await runQueryOnArmEngine(armEngine, armId, q, unit.opaqueMap);
              unitRows.push(res.row);
              rowMapByArm[armId].set(q.question_id, res.row);
              unitReplayed[q.question_id] = res.replayed;
              unitApplied[q.question_id] = res.applied;
              replayedByArm[armId][q.question_id] = res.replayed;
              appliedByArm[armId][q.question_id] = res.applied;
              unitRerankOk += res.rerankSucceeded;
              unitRerankFail += res.rerankFallbacks;
            }
            totalRerankSucceeded += unitRerankOk;
            totalRerankFallbacks += unitRerankFail;

            if (checkpointDir) {
              const ckptPayload: UnitArmCheckpoint = {
                schema_version: 'max-rrf-unit-ckpt/v2',
                unit_key: unit.unitKey,
                arm: armId,
                knobs_hash: isolation.cache_off_hashes[armId],
                expansions_sha256: frozen.expansions_sha256,
                dataset_digests_sha256: datasetDigestsSha256,
                fetch_limit: hooks.fetchLimit,
                gbrain_version: ckptProvenance.gbrain_version,
                gbrain_pin: ckptProvenance.gbrain_pin,
                benchmark_version: ckptProvenance.benchmark_version,
                embedding_model: ckptProvenance.embedding_model,
                embedding_dimensions: ckptProvenance.embedding_dimensions,
                reranker_model: ckptProvenance.reranker_model,
                ...(ckptProvenance.budget_run_id ? { budget_run_id: ckptProvenance.budget_run_id } : {}),
                question_ids: unitQids,
                rows: unitRows,
                replayed_expansions: unitReplayed,
                expansion_applied: unitApplied,
                rerank_calls_succeeded: unitRerankOk,
                rerank_fallbacks_observed: unitRerankFail,
              };
              atomicWriteJson(unitCheckpointPath(checkpointDir, unit.unitKey, armId), ckptPayload);
            }
          } finally {
            try { await armEngine.disconnect(); } catch { /* ignore */ }
          }
        }
      } finally {
        try { rmSync(unitTar, { force: true }); } catch { /* ignore */ }
        try { rmSync(unitVer, { force: true }); } catch { /* ignore */ }
        __resetSnapshotMemoForTests();
      }

      completedUnits++;
      newUnitsProcessed++;
      if (hooks.log && (unit.unitKey.startsWith('world:') || (uIdx + 1) % 10 === 0 || uIdx === units.length - 1 || (hooks.maxNewUnits && newUnitsProcessed >= hooks.maxNewUnits))) {
        const doneQ = rowMapByArm.arm1_shipped_baseline?.size ?? 0;
        const a1Hits = [...(rowMapByArm.arm1_shipped_baseline?.values() ?? [])].filter(r => r.recall_all_at_5 === 1).length;
        const a2Hits = [...(rowMapByArm.arm2_max_rrf_rerank?.values() ?? [])].filter(r => r.recall_all_at_5 === 1).length;
        const a3Hits = [...(rowMapByArm.arm3_max_rrf_no_rerank?.values() ?? [])].filter(r => r.recall_all_at_5 === 1).length;
        const a4Hits = [...(rowMapByArm.arm4_legacy_sum_rerank?.values() ?? [])].filter(r => r.recall_all_at_5 === 1).length;
        const pct = (h: number) => (doneQ > 0 ? `${((h / doneQ) * 100).toFixed(1)}%` : 'n/a');
        hooks.log(
          `[max-rrf-ab] unit ${uIdx + 1}/${units.length} (${unit.label}) done (${doneQ}/${bundle.questions.length}q) ` +
          `r@5: arm1=${pct(a1Hits)} arm2=${pct(a2Hits)} arm3=${pct(a3Hits)} arm4=${pct(a4Hits)} reranks=${totalRerankSucceeded}`,
        );
      }
      if (hooks.maxNewUnits && newUnitsProcessed >= hooks.maxNewUnits && uIdx + 1 < units.length) {
        partial = true;
        break;
      }
    }
  } finally {
    try { rmSync(snapScratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (!partial) {
    for (const armId of armsToRun) {
      rowsByArm[armId] = bundle.questions.map(q => {
        const r = rowMapByArm[armId].get(q.question_id);
        if (!r) throw new Error(`missing scored row for ${armId}/${q.question_id}`);
        return r;
      });
    }
  }

  return {
    rowsByArm,
    replayedByArm,
    appliedByArm,
    totalRerankSucceeded,
    totalRerankFallbacks,
    checkpointHits,
    partial,
    completedUnits,
    totalUnits: units.length,
    newUnitsProcessed,
  };
}

// ─── Summaries, Paired McNemar & Bootstrap Contrasts ─────────────────

export interface ArmMetricSummary {
  arm: ExecutionArmId;
  n_scored: number;
  n_feasible_at_5: number;
  n_feasible_at_10: number;
  recall_all_at_5: number;
  recall_all_at_5_feasible: number | null;
  recall_all_at_10: number;
  recall_all_at_10_feasible: number | null;
  recall_any_at_5: number;
  recall_any_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  mrr_full: number;
  mean_distinct_sessions: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
}

export function summarizeArmRows(arm: ExecutionArmId, rows: readonly PerQuestionArmRow[]): ArmMetricSummary {
  const n = rows.length;
  const mean = (fn: (r: PerQuestionArmRow) => number) =>
    n === 0 ? 0 : round6(rows.reduce((s, r) => s + fn(r), 0) / n);
  const feas5 = rows.filter(r => r.feasible_at_5);
  const feas10 = rows.filter(r => r.feasible_at_10);
  const latencies = rows.map(r => r.latency_ms);
  return {
    arm,
    n_scored: n,
    n_feasible_at_5: feas5.length,
    n_feasible_at_10: feas10.length,
    recall_all_at_5: mean(r => r.recall_all_at_5),
    recall_all_at_5_feasible: feas5.length > 0 ? round6(feas5.reduce((s, r) => s + r.recall_all_at_5, 0) / feas5.length) : null,
    recall_all_at_10: mean(r => r.recall_all_at_10),
    recall_all_at_10_feasible: feas10.length > 0 ? round6(feas10.reduce((s, r) => s + r.recall_all_at_10, 0) / feas10.length) : null,
    recall_any_at_5: mean(r => r.recall_any_at_5),
    recall_any_at_10: mean(r => r.recall_any_at_10),
    ndcg_at_10: mean(r => r.ndcg_at_10),
    mrr: mean(r => r.mrr),
    mrr_full: mean(r => r.mrr_full),
    mean_distinct_sessions: mean(r => r.distinct_sessions_returned),
    p50_latency_ms: latencies.length > 0 ? round6(percentile(latencies, 50)) : 0,
    p95_latency_ms: latencies.length > 0 ? round6(percentile(latencies, 95)) : 0,
  };
}

export interface BinaryPairedContrast {
  n_pairs: number;
  n_clusters: number;
  df?: number;
  clustered?: boolean;
  mean_a: number;
  mean_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_sign_flip: number;
  p_sign_flip_method?: 'exact-sign-flip' | 'monte-carlo-sign-flip' | 'degenerate';
  p_sign_flip_holm?: number;
  primary_p_method?: 'cluster_sign_flip' | 'mcnemar';
  primary_p?: number;
  primary_p_holm?: number;
  mcnemar_valid_for_inference?: boolean;
  mcnemar: McNemarResult;
  mcnemar_p_holm?: number;
}

export interface ContinuousPairedContrast {
  n_pairs: number;
  n_clusters: number;
  df?: number;
  clustered?: boolean;
  mean_a: number;
  mean_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_sign_flip: number;
  p_sign_flip_method?: 'exact-sign-flip' | 'monte-carlo-sign-flip' | 'degenerate';
  p_sign_flip_holm?: number;
}

export interface FullContrastSummary {
  id: ContrastId;
  label: string;
  arm_a: ExecutionArmId;
  arm_b: ExecutionArmId;
  primary: boolean;
  recall_all_at_5: BinaryPairedContrast;
  recall_all_at_10: BinaryPairedContrast;
  ndcg_at_10: ContinuousPairedContrast;
  mrr: ContinuousPairedContrast;
}

const EXACT_SIGN_FLIP_MAX_CLUSTERS = 24;

export function exactClusterSignFlipP(clusterSums: readonly number[]): number {
  const nonZero = clusterSums.filter(x => Math.abs(x) > 1e-12);
  const g = nonZero.length;
  if (g < 2) return 1;
  if (g > EXACT_SIGN_FLIP_MAX_CLUSTERS) {
    throw new Error(`exactClusterSignFlipP supports at most ${EXACT_SIGN_FLIP_MAX_CLUSTERS} non-zero clusters (got ${g})`);
  }
  const obs = nonZero.reduce((a, b) => a + b, 0);
  const absObs = Math.abs(obs);
  const eps = 1e-12 * Math.max(1, absObs);
  const halfBits = g - 1;
  const totalHalf = 1 << halfBits;
  const signs = new Int8Array(g);
  signs.fill(1);
  let sum = obs;
  let ge = Math.abs(sum) >= absObs - eps ? 1 : 0;
  let prevGray = 0;

  for (let i = 1; i < totalHalf; i++) {
    const gray = i ^ (i >>> 1);
    const diff = gray ^ prevGray;
    const bit = 31 - Math.clz32(diff);
    prevGray = gray;
    const nextSign = -signs[bit]!;
    signs[bit] = nextSign;
    if ((i & 4095) === 0) {
      let s = 0;
      for (let j = 0; j < g; j++) s += signs[j]! * nonZero[j]!;
      sum = s;
    } else {
      sum += 2 * nextSign * nonZero[bit]!;
    }
    if (Math.abs(sum) >= absObs - eps) ge++;
  }
  return ge / totalHalf;
}

function resolveSignFlipP(stats: PairedDelta): {
  p: number;
  method: 'exact-sign-flip' | 'monte-carlo-sign-flip' | 'degenerate';
} {
  if (stats.p_method === 'degenerate' || stats.n_clusters < 2) {
    return { p: 1, method: 'degenerate' };
  }
  const nonZeroCount = stats.sign_flip.sums.filter(x => Math.abs(x) > 1e-12).length;
  if (nonZeroCount < 2) {
    return { p: 1, method: 'exact-sign-flip' };
  }
  if (nonZeroCount <= EXACT_SIGN_FLIP_MAX_CLUSTERS) {
    return {
      p: round6(exactClusterSignFlipP(stats.sign_flip.sums)),
      method: 'exact-sign-flip',
    };
  }
  return {
    p: round6(stats.p_two_sided),
    method: stats.p_method,
  };
}

function buildPairedObs(rows: readonly PerQuestionArmRow[], valueFn: (r: PerQuestionArmRow) => number): Observation[] {
  return rows.map(r => ({
    id: r.question_id,
    cluster: r.cluster_id,
    value: valueFn(r),
    eligible: true,
  }));
}

function computeBinaryContrast(
  rowsA: readonly PerQuestionArmRow[],
  rowsB: readonly PerQuestionArmRow[],
  valueFn: (r: PerQuestionArmRow) => number,
  seed: number,
): BinaryPairedContrast {
  const pairing = pairObservations(buildPairedObs(rowsA, valueFn), buildPairedObs(rowsB, valueFn));
  const stats: PairedDelta = clusteredPairedDelta(pairing.pairs, { draws: 10000, seed });
  const mcnemar = exactMcNemar(pairing.pairs);
  const clustered = stats.n_clusters < stats.n_pairs;
  const sf = resolveSignFlipP(stats);
  const mcnemarP = round6(mcnemar.p_two_sided);
  return {
    n_pairs: stats.n_pairs,
    n_clusters: stats.n_clusters,
    df: Math.max(0, stats.n_clusters - 1),
    clustered,
    mean_a: round6(stats.mean_a),
    mean_b: round6(stats.mean_b),
    delta: round6(stats.delta),
    ci95: stats.ci95 ? [round6(stats.ci95[0]), round6(stats.ci95[1])] : null,
    p_sign_flip: sf.p,
    p_sign_flip_method: sf.method,
    primary_p_method: clustered ? 'cluster_sign_flip' : 'mcnemar',
    primary_p: clustered ? sf.p : mcnemarP,
    mcnemar_valid_for_inference: !clustered,
    mcnemar: {
      ...mcnemar,
      p_two_sided: mcnemarP,
    },
  };
}

function computeContinuousContrast(
  rowsA: readonly PerQuestionArmRow[],
  rowsB: readonly PerQuestionArmRow[],
  valueFn: (r: PerQuestionArmRow) => number,
  seed: number,
): ContinuousPairedContrast {
  const pairing = pairObservations(buildPairedObs(rowsA, valueFn), buildPairedObs(rowsB, valueFn));
  const stats: PairedDelta = clusteredPairedDelta(pairing.pairs, { draws: 10000, seed });
  const clustered = stats.n_clusters < stats.n_pairs;
  const sf = resolveSignFlipP(stats);
  return {
    n_pairs: stats.n_pairs,
    n_clusters: stats.n_clusters,
    df: Math.max(0, stats.n_clusters - 1),
    clustered,
    mean_a: round6(stats.mean_a),
    mean_b: round6(stats.mean_b),
    delta: round6(stats.delta),
    ci95: stats.ci95 ? [round6(stats.ci95[0]), round6(stats.ci95[1])] : null,
    p_sign_flip: sf.p,
    p_sign_flip_method: sf.method,
  };
}

export function computeContrastSuite(
  rowsByArm: Record<ExecutionArmId, PerQuestionArmRow[]>,
  seed = DEFAULT_SEED,
): Record<ContrastId, FullContrastSummary> {
  const out = {} as Record<ContrastId, FullContrastSummary>;
  CONTRAST_DEFINITIONS.forEach((def, idx) => {
    const aRows = rowsByArm[def.a] ?? [];
    const bRows = rowsByArm[def.b] ?? [];
    const s = seed + idx * 101;
    out[def.id] = {
      id: def.id,
      label: def.label,
      arm_a: def.a,
      arm_b: def.b,
      primary: def.primary,
      recall_all_at_5: computeBinaryContrast(aRows, bRows, r => r.recall_all_at_5, s + 1),
      recall_all_at_10: computeBinaryContrast(aRows, bRows, r => r.recall_all_at_10, s + 2),
      ndcg_at_10: computeContinuousContrast(aRows, bRows, r => r.ndcg_at_10, s + 3),
      mrr: computeContinuousContrast(aRows, bRows, r => r.mrr, s + 4),
    };
  });

  const primaryIds = CONTRAST_DEFINITIONS.filter(c => c.primary).map(c => c.id);
  const clusteredSuite = primaryIds.some(id => out[id].recall_all_at_5.clustered === true);

  const sfHolm5 = holmAdjusted(primaryIds.map(id => out[id].recall_all_at_5.p_sign_flip));
  const sfHolm10 = holmAdjusted(primaryIds.map(id => out[id].recall_all_at_10.p_sign_flip));
  const sfHolmNdcg = holmAdjusted(primaryIds.map(id => out[id].ndcg_at_10.p_sign_flip));
  const sfHolmMrr = holmAdjusted(primaryIds.map(id => out[id].mrr.p_sign_flip));

  const mcHolm5 = clusteredSuite
    ? null
    : holmAdjusted(primaryIds.map(id => out[id].recall_all_at_5.mcnemar.p_two_sided));
  const mcHolm10 = clusteredSuite
    ? null
    : holmAdjusted(primaryIds.map(id => out[id].recall_all_at_10.mcnemar.p_two_sided));

  primaryIds.forEach((id, i) => {
    out[id].recall_all_at_5.p_sign_flip_holm = round6(sfHolm5[i]!);
    out[id].recall_all_at_10.p_sign_flip_holm = round6(sfHolm10[i]!);
    out[id].ndcg_at_10.p_sign_flip_holm = round6(sfHolmNdcg[i]!);
    out[id].mrr.p_sign_flip_holm = round6(sfHolmMrr[i]!);
    if (!clusteredSuite && mcHolm5 && mcHolm10) {
      out[id].recall_all_at_5.mcnemar_p_holm = round6(mcHolm5[i]!);
      out[id].recall_all_at_10.mcnemar_p_holm = round6(mcHolm10[i]!);
      out[id].recall_all_at_5.primary_p_holm = round6(mcHolm5[i]!);
      out[id].recall_all_at_10.primary_p_holm = round6(mcHolm10[i]!);
    } else {
      out[id].recall_all_at_5.primary_p_holm = round6(sfHolm5[i]!);
      out[id].recall_all_at_10.primary_p_holm = round6(sfHolm10[i]!);
    }
  });

  return out;
}

// ─── R152 Keyless Selftest ───────────────────────────────────────────

export interface SelftestFaultOutcome {
  fault: SelftestFaultId;
  caught: boolean;
  error_code: string | null;
  detail: string;
}

export interface SelftestResult {
  passed: boolean;
  faults_caught: number;
  faults_total: number;
  outcomes: SelftestFaultOutcome[];
}

export async function runR152Selftest(opts: {
  simulateFault?: SelftestFaultId;
} = {}): Promise<SelftestResult> {
  const { bundle, frozenExpansions } = buildKeylessSyntheticCorpus();
  const miniBundle: CorpusBundle = {
    ...bundle,
    questions: bundle.questions.slice(0, 2),
  };
  const isolation = verifyKnobsHashIsolation({ fetchLimit: DEFAULT_FETCH_LIMIT });
  const keylessReranker = createKeylessRerankerFn();

  const selftestAuditDir = mkdtempSync(join(tmpdir(), 'max-rrf-selftest-audit-'));
  const prevEnv = {
    VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GBRAIN_AUDIT_DIR: process.env.GBRAIN_AUDIT_DIR,
  };
  delete process.env.VOYAGE_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  process.env.GBRAIN_AUDIT_DIR = selftestAuditDir;
  configureGateway({
    embedding_model: MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
    embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
    env: { VOYAGE_API_KEY: 'keyless-hash-embed-no-provider-call' },
    base_urls: { voyage: 'http://127.0.0.1:1/keyless-blocked' },
  });
  __setEmbedTransportForTests((async (params: { values: string[] }) => ({
    embeddings: params.values.map(v => Array.from(deterministicKeylessEmbed(v))),
    values: params.values,
    warnings: [],
  })) as unknown as Parameters<typeof __setEmbedTransportForTests>[0]);

  const faultsToRun: readonly SelftestFaultId[] = opts.simulateFault
    ? [opts.simulateFault]
    : SELFTEST_FAULT_IDS;
  const outcomes: SelftestFaultOutcome[] = [];

  try {
    for (const fault of faultsToRun) {
      let caught = false;
      let errorCode: string | null = null;
      let detail = '';

      try {
        if (fault === 'silent_reranker_error_fallback') {
          await runSingleArmIsolated(
            'arm2_max_rrf_rerank',
            miniBundle,
            frozenExpansions,
            isolation.cache_off_hashes.arm2_max_rrf_rerank,
            {
              keyless: true,
              keylessRerankerFn: keylessReranker,
              rerankerOverrideByArm: {
                arm2_max_rrf_rerank: async () => {
                  throw new Error('simulated upstream 503 reranker outage');
                },
              },
              fetchLimit: DEFAULT_FETCH_LIMIT,
            },
          );
          detail = 'FAILED: reranker error fail-open was not caught';
        } else if (fault === 'silent_reranker_empty_passthrough') {
          await runSingleArmIsolated(
            'arm1_shipped_baseline',
            miniBundle,
            frozenExpansions,
            isolation.cache_off_hashes.arm1_shipped_baseline,
            {
              keyless: true,
              keylessRerankerFn: keylessReranker,
              rerankerOverrideByArm: {
                arm1_shipped_baseline: async () => [],
              },
              fetchLimit: DEFAULT_FETCH_LIMIT,
            },
          );
          detail = 'FAILED: empty 200 reranker passthrough was not caught';
        } else if (fault === 'cache_bleed_legacy_to_max_rrf') {
          verifyKnobsHashIsolation({
            fetchLimit: DEFAULT_FETCH_LIMIT,
            hashFn: (knobs, ctx) => knobsHash({ ...knobs, subquery_fusion: 'legacy_sum' }, ctx),
          });
          detail = 'FAILED: cache knobsHash collision between legacy_sum and max_rrf was not caught';
        } else if (fault === 'expansion_drift_across_arms') {
          const targetQid = miniBundle.questions[0]!.question_id;
          const arm2 = await runSingleArmIsolated(
            'arm2_max_rrf_rerank',
            miniBundle,
            frozenExpansions,
            isolation.cache_off_hashes.arm2_max_rrf_rerank,
            {
              keyless: true,
              keylessRerankerFn: keylessReranker,
              fetchLimit: DEFAULT_FETCH_LIMIT,
            },
          );
          const arm4Mutated = await runSingleArmIsolated(
            'arm4_legacy_sum_rerank',
            miniBundle,
            frozenExpansions,
            isolation.cache_off_hashes.arm4_legacy_sum_rerank,
            {
              keyless: true,
              keylessRerankerFn: keylessReranker,
              mutateExpansionVariant: {
                arm: 'arm4_legacy_sum_rerank',
                questionId: targetQid,
                mutatedVariant: 'mutated unaligned query variant',
              },
              fetchLimit: DEFAULT_FETCH_LIMIT,
            },
          );
          verifyFrozenExpansionReplay(
            {
              arm1_shipped_baseline: {},
              arm1_aa_replicate: {},
              arm2_max_rrf_rerank: arm2.replayedExpansions,
              arm3_max_rrf_no_rerank: arm2.replayedExpansions,
              arm4_legacy_sum_rerank: arm4Mutated.replayedExpansions,
            },
            {
              arm1_shipped_baseline: {},
              arm1_aa_replicate: {},
              arm2_max_rrf_rerank: arm2.expansionApplied,
              arm3_max_rrf_no_rerank: arm2.expansionApplied,
              arm4_legacy_sum_rerank: arm4Mutated.expansionApplied,
            },
            frozenExpansions,
            miniBundle.questions.map(q => q.question_id),
          );
          detail = 'FAILED: expansion variant drift between Arm 2 and Arm 4 was not caught';
        }
      } catch (err) {
        const matchesExpected =
          (fault === 'silent_reranker_error_fallback'
            && err instanceof RerankerFailOpenAbortError
            && err.reason === 'rerank_failed')
          || (fault === 'silent_reranker_empty_passthrough'
            && err instanceof RerankerFailOpenAbortError
            && (err.reason === 'rerank_passthrough' || err.reason === 'missing_rerank_score' || err.reason === 'partial_rerank_coverage'))
          || (fault === 'cache_bleed_legacy_to_max_rrf'
            && err instanceof CacheIsolationAbortError
            && err.reason === 'max_rrf_legacy_sum_hash_collision')
          || (fault === 'expansion_drift_across_arms'
            && err instanceof ExpansionParityAbortError
            && err.reason === 'replayed_expansion_drift');
        if (matchesExpected) {
          caught = true;
          errorCode = (err as RerankerFailOpenAbortError | CacheIsolationAbortError | ExpansionParityAbortError).code;
          detail = (err as Error).message;
        } else if (
          err instanceof RerankerFailOpenAbortError
          || err instanceof CacheIsolationAbortError
          || err instanceof ExpansionParityAbortError
        ) {
          caught = false;
          errorCode = `UNEXPECTED_${err.code}:${err.reason}`;
          detail = `fault ${fault} aborted on unexpected invariant ${err.code} (${err.reason}): ${err.message}`;
        } else {
          throw err;
        }
      }

      outcomes.push({ fault, caught, error_code: errorCode, detail });
    }
  } finally {
    __setEmbedTransportForTests(null);
    resetGateway();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { rmSync(selftestAuditDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const caughtCount = outcomes.filter(o => o.caught).length;
  return {
    passed: caughtCount === outcomes.length,
    faults_caught: caughtCount,
    faults_total: outcomes.length,
    outcomes,
  };
}

// ─── Stage-0 Gate & Activation Evaluation ────────────────────────────

export interface ActivationReport {
  total_questions: number;
  any_top10_rank_divergence_rate: number;
  any_top10_rank_divergent_count: number;
  any_top5_rank_divergence_rate: number;
  any_top5_rank_divergent_count: number;
  binary_recall_all_5_divergence_rate: number;
  binary_recall_all_5_divergent_count: number;
  pairwise_top10_divergence: Record<'arm2_vs_arm1' | 'arm2_vs_arm4' | 'arm3_vs_arm2', number>;
}

export function evaluateStage0Verdict(input: {
  failedIntegrityGates: readonly string[];
  r139ActivationPassed: boolean;
  r139AnyCorpusUnder75: boolean;
  r139AllCorporaUnder75: boolean;
}): MaxRrfAbReport['gates']['stage0_verdict'] {
  if (input.failedIntegrityGates.length > 0) return 'HOLD_INTEGRITY_FAIL';
  if (!input.r139ActivationPassed) return 'HOLD_ACTIVATION_FAIL';
  if (!input.r139AnyCorpusUnder75) return 'HOLD_CEILING_FAIL';
  return input.r139AllCorporaUnder75 ? 'GO_FULL_CONFIRMATION' : 'GO_WITH_HEADROOM_NOTE';
}

export function computeActivationReport(rowsByArm: Record<ExecutionArmId, PerQuestionArmRow[]>): ActivationReport {
  const arm1 = rowsByArm.arm1_shipped_baseline;
  const byQ = (arm: ExecutionArmId) => new Map(rowsByArm[arm].map(r => [r.question_id, r]));
  const m2 = byQ('arm2_max_rrf_rerank');
  const m3 = byQ('arm3_max_rrf_no_rerank');
  const m4 = byQ('arm4_legacy_sum_rerank');

  const n = arm1.length;
  let anyTop10 = 0;
  let anyTop5 = 0;
  let anyBin5 = 0;
  let diff2v1 = 0;
  let diff2v4 = 0;
  let diff3v2 = 0;

  for (const r1 of arm1) {
    const qid = r1.question_id;
    const r2 = m2.get(qid)!;
    const r3 = m3.get(qid)!;
    const r4 = m4.get(qid)!;
    const t10 = [r1, r2, r3, r4].map(r => JSON.stringify(r.retrieved_top_10));
    const t5 = [r1, r2, r3, r4].map(r => JSON.stringify(r.retrieved_top_10.slice(0, 5)));
    const b5 = [r1, r2, r3, r4].map(r => r.recall_all_at_5);

    if (new Set(t10).size > 1) anyTop10++;
    if (new Set(t5).size > 1) anyTop5++;
    if (new Set(b5).size > 1) anyBin5++;
    if (t10[1] !== t10[0]) diff2v1++;
    if (t10[1] !== t10[3]) diff2v4++;
    if (t10[2] !== t10[1]) diff3v2++;
  }

  return {
    total_questions: n,
    any_top10_rank_divergence_rate: n > 0 ? round6(anyTop10 / n) : 0,
    any_top10_rank_divergent_count: anyTop10,
    any_top5_rank_divergence_rate: n > 0 ? round6(anyTop5 / n) : 0,
    any_top5_rank_divergent_count: anyTop5,
    binary_recall_all_5_divergence_rate: n > 0 ? round6(anyBin5 / n) : 0,
    binary_recall_all_5_divergent_count: anyBin5,
    pairwise_top10_divergence: {
      arm2_vs_arm1: n > 0 ? round6(diff2v1 / n) : 0,
      arm2_vs_arm4: n > 0 ? round6(diff2v4 / n) : 0,
      arm3_vs_arm2: n > 0 ? round6(diff3v2 / n) : 0,
    },
  };
}

export interface AaNoiseFloorReport {
  n_questions: number;
  exact_top10_match_rate: number;
  exact_top5_match_rate: number;
  abs_delta_recall_all_at_5: number;
  abs_delta_recall_all_at_10: number;
  abs_delta_ndcg_at_10: number;
  abs_delta_mrr: number;
  discordant_recall_all_at_5: number;
  discordant_recall_all_at_10: number;
  exact_zero_delta: boolean;
}

export function computeAaNoiseFloor(
  arm1Rows: readonly PerQuestionArmRow[],
  aaRows: readonly PerQuestionArmRow[],
): AaNoiseFloorReport {
  const aaMap = new Map(aaRows.map(r => [r.question_id, r]));
  const n = arm1Rows.length;
  let exact10 = 0;
  let exact5 = 0;
  let disc5 = 0;
  let disc10 = 0;
  let sumA5 = 0, sumB5 = 0, sumA10 = 0, sumB10 = 0, sumAN = 0, sumBN = 0, sumAM = 0, sumBM = 0;

  for (const r1 of arm1Rows) {
    const ra = aaMap.get(r1.question_id)!;
    if (JSON.stringify(r1.retrieved_top_10) === JSON.stringify(ra.retrieved_top_10)) exact10++;
    if (JSON.stringify(r1.retrieved_top_10.slice(0, 5)) === JSON.stringify(ra.retrieved_top_10.slice(0, 5))) exact5++;
    if (r1.recall_all_at_5 !== ra.recall_all_at_5) disc5++;
    if (r1.recall_all_at_10 !== ra.recall_all_at_10) disc10++;
    sumA5 += r1.recall_all_at_5;
    sumB5 += ra.recall_all_at_5;
    sumA10 += r1.recall_all_at_10;
    sumB10 += ra.recall_all_at_10;
    sumAN += r1.ndcg_at_10;
    sumBN += ra.ndcg_at_10;
    sumAM += r1.mrr;
    sumBM += ra.mrr;
  }

  const d5 = n > 0 ? round6(Math.abs((sumB5 - sumA5) / n)) : 0;
  const d10 = n > 0 ? round6(Math.abs((sumB10 - sumA10) / n)) : 0;
  const dN = n > 0 ? round6(Math.abs((sumBN - sumAN) / n)) : 0;
  const dM = n > 0 ? round6(Math.abs((sumBM - sumAM) / n)) : 0;

  return {
    n_questions: n,
    exact_top10_match_rate: n > 0 ? round6(exact10 / n) : 1,
    exact_top5_match_rate: n > 0 ? round6(exact5 / n) : 1,
    abs_delta_recall_all_at_5: d5,
    abs_delta_recall_all_at_10: d10,
    abs_delta_ndcg_at_10: dN,
    abs_delta_mrr: dM,
    discordant_recall_all_at_5: disc5,
    discordant_recall_all_at_10: disc10,
    exact_zero_delta: d5 === 0 && d10 === 0 && dN === 0 && dM === 0 && disc5 === 0 && disc10 === 0,
  };
}

// ─── Report & Public Summary Rendering (R79 + R112 Compliant) ────────

interface MaxRrfAbReportBase {
  mode: 'keyless' | 'stage0-smoke' | 'full';
  uncounted_stage0_smoke: boolean;
  publishable: boolean;
  r112_notice: string;
  generated_at: string;
  gbrain_version: string;
  gbrain_pin: string;
  fetch_limit?: number;
  models: {
    embedding: string;
    embedding_dimensions: number;
    reranker: string;
    expansion_frozen: string;
    llm_readers: [];
    llm_judges: [];
  };
  corpora_included: CorpusKind[];
  dataset_digests: Record<string, string>;
  session_id_policy: string;
  counts: {
    total_scored_questions: number;
    excluded_abstentions: number;
    by_corpus: Record<string, number>;
    by_stratum: Record<string, number>;
  };
  invariants: {
    r152_selftest: SelftestResult;
    knobs_hash_isolation: KnobsHashIsolationReport;
    frozen_expansion_parity: ExpansionParityReport;
    reranker_calls_succeeded: number;
    reranker_fallbacks_observed: number;
    aa_noise_floor: AaNoiseFloorReport;
    activation: ActivationReport;
  };
  gates: {
    r152_selftest_passed: boolean;
    zero_silent_reranker_fallbacks: boolean;
    knobs_hash_isolation_verified: boolean;
    frozen_expansion_parity_verified: boolean;
    aa_noise_floor_zero: boolean;
    r139_activation_passed: boolean;
    r139_treatment_activation_above_aa: boolean;
    r139_baseline_ceiling_overall_under_75: boolean;
    r139_all_corpora_under_75: boolean;
    r139_any_corpus_under_75: boolean;
    r139_baseline_ceiling_by_corpus: Record<string, { recall_all_at_5: number; recall_all_at_10: number; ndcg_at_10: number; mrr: number; under_75_recall_all_at_5: boolean }>;
    stage0_verdict: 'GO_FULL_CONFIRMATION' | 'GO_WITH_HEADROOM_NOTE' | 'HOLD_CEILING_FAIL' | 'HOLD_ACTIVATION_FAIL' | 'HOLD_INTEGRITY_FAIL';
    headroom_note: string | null;
    failed_integrity_gates: string[];
  };
  arm_summaries_overall: Record<ExecutionArmId, ArmMetricSummary>;
  arm_summaries_by_corpus: Record<string, Record<ExecutionArmId, ArmMetricSummary>>;
  arm_summaries_by_stratum: Record<string, Record<ExecutionArmId, ArmMetricSummary>>;
  contrasts_overall: Record<ContrastId, FullContrastSummary>;
  contrasts_by_corpus: Record<string, Record<ContrastId, FullContrastSummary>>;
  contrasts_by_stratum?: Record<string, Record<ContrastId, FullContrastSummary>>;
  rows_archive?: {
    path: string;
    count: number;
    uncompressed_sha256: string;
    gzip_sha256: string;
  };
  rows: PerQuestionArmRow[];
}

export interface LegacyCountedDecisionSummary {
  e1_subquery_fusion_max_rrf: CountedDecisionSummary['e1_subquery_fusion_max_rrf'];
  f1_reranker_ablation?: F1RerankerAblationDecision;
  [legacyF1Key: `f1_${string}`]: F1RerankerAblationDecision | undefined;
}

export interface MaxRrfAbReportV2 extends MaxRrfAbReportBase {
  schema_version: typeof MAX_RRF_AB_REPORT_SCHEMA;
  counted_decisions?: CountedDecisionSummary;
}

export interface MaxRrfAbReportV1 extends MaxRrfAbReportBase {
  schema_version: typeof MAX_RRF_AB_LEGACY_REPORT_SCHEMA;
  counted_decisions?: LegacyCountedDecisionSummary;
}

export type MaxRrfAbReport = MaxRrfAbReportV2 | MaxRrfAbReportV1;

export interface CountedDecisionEntry {
  question: string;
  recommendation: string;
  rationale: string;
  key_metrics: Record<string, unknown>;
}

export type F1RerankerAblationDecision = CountedDecisionEntry & {
  recommendation: 'CONFIRM_KEEP_DEFAULT_ON' | 'DROP_DEFAULT_OFF' | 'KEEP_DEFAULT_ON_INCONCLUSIVE';
};

export interface CountedDecisionSummary {
  e1_subquery_fusion_max_rrf: CountedDecisionEntry & {
    recommendation: 'FLIP_DEFAULT_ON' | 'KEEP_OPT_IN_OFF';
    search_expansion_recommendation: 'KEEP_OPT_IN_OFF' | 'FLIP_DEFAULT_ON';
  };
  f1_reranker_ablation: F1RerankerAblationDecision;
}

export function computeCountedDecisions(input: {
  contrasts_by_corpus: Record<string, Record<ContrastId, FullContrastSummary>>;
  contrasts_overall: Record<ContrastId, FullContrastSummary>;
}): CountedDecisionSummary {
  const blm = input.contrasts_by_corpus['bitter-lesson'];
  const lme = input.contrasts_by_corpus['longmemeval-s'];

  const rawPOf = (c: BinaryPairedContrast | ContinuousPairedContrast, isBin: boolean): number => {
    if (isBin) {
      const b = c as BinaryPairedContrast;
      return b.primary_p ?? (b.clustered ? b.p_sign_flip : b.mcnemar.p_two_sided);
    }
    return (c as ContinuousPairedContrast).p_sign_flip;
  };


  // Explicit single-step 4-endpoint Holm family on raw paired p-values [recall_all@5, recall_all@10,
  // nDCG@10, MRR] for a single contrast (never double-applying Holm on top of per-contrast Holm).
  const eval4EndpointFamily = (s: FullContrastSummary | undefined) => {
    if (!s) return null;
    const rawEntries = [
      { key: 'recall_all_at_5' as const, delta: s.recall_all_at_5.delta, p_raw: rawPOf(s.recall_all_at_5, true) },
      { key: 'recall_all_at_10' as const, delta: s.recall_all_at_10.delta, p_raw: rawPOf(s.recall_all_at_10, true) },
      { key: 'ndcg_at_10' as const, delta: s.ndcg_at_10.delta, p_raw: rawPOf(s.ndcg_at_10, false) },
      { key: 'mrr' as const, delta: s.mrr.delta, p_raw: rawPOf(s.mrr, false) },
    ];
    const adj = holmAdjusted(rawEntries.map(e => e.p_raw));
    const items = rawEntries.map((e, i) => ({ ...e, p_holm_4: adj[i]! }));
    return {
      items,
      byKey: {
        recall_all_at_5: items[0]!.p_holm_4,
        recall_all_at_10: items[1]!.p_holm_4,
        ndcg_at_10: items[2]!.p_holm_4,
        mrr: items[3]!.p_holm_4,
      },
      anySigPos: items.some(e => e.delta > 0 && e.p_holm_4 < 0.05),
      anySigNeg: items.some(e => e.delta < 0 && e.p_holm_4 < 0.05),
      anyNominalPos: items.some(e => e.delta > 0 && e.p_raw < 0.05),
    };
  };

  const blm2v4 = blm?.arm2_vs_arm4;
  const blm2v1 = blm?.arm2_vs_arm1;
  const lme2v4 = lme?.arm2_vs_arm4;
  const lme2v1 = lme?.arm2_vs_arm1;

  const blm2v4Fam = eval4EndpointFamily(blm2v4);
  const blm2v1Fam = eval4EndpointFamily(blm2v1);
  const lme2v4Fam = eval4EndpointFamily(lme2v4);
  const lme2v1Fam = eval4EndpointFamily(lme2v1);

  const e1PrimaryLiftBlm = Boolean(blm2v4Fam?.anySigPos);
  const e1AnyRegressionBlm = Boolean(blm2v4Fam?.anySigNeg || blm2v1Fam?.anySigNeg);
  const e1AnyRegressionLme = Boolean(lme2v4Fam?.anySigNeg || lme2v1Fam?.anySigNeg);
  const e1FlipOn = e1PrimaryLiftBlm && !e1AnyRegressionBlm && !e1AnyRegressionLme;
  const expansionBlmLift = Boolean(blm2v1Fam?.anySigPos);
  const expansionHeadroomLift = expansionBlmLift && !e1AnyRegressionBlm && !e1AnyRegressionLme;
  const expansionRec: 'KEEP_OPT_IN_OFF' | 'FLIP_DEFAULT_ON' = expansionHeadroomLift ? 'FLIP_DEFAULT_ON' : 'KEEP_OPT_IN_OFF';

  const blm3v2 = blm?.arm3_vs_arm2;
  const lme3v2 = lme?.arm3_vs_arm2;
  const blm3v2Fam = eval4EndpointFamily(blm3v2);
  const lme3v2Fam = eval4EndpointFamily(lme3v2);
  const f1OffHurtsBlm = Boolean(blm3v2Fam?.anySigNeg);
  const f1OffHurtsLme = Boolean(lme3v2Fam?.anySigNeg);
  const f1OffHelpsBlm = Boolean(blm3v2Fam?.anySigPos);
  const f1OffHelpsLme = Boolean(lme3v2Fam?.anySigPos);

  let f1Rec: 'CONFIRM_KEEP_DEFAULT_ON' | 'DROP_DEFAULT_OFF' | 'KEEP_DEFAULT_ON_INCONCLUSIVE';
  if ((f1OffHurtsBlm || f1OffHurtsLme) && !f1OffHelpsBlm && !f1OffHelpsLme) {
    f1Rec = 'CONFIRM_KEEP_DEFAULT_ON';
  } else if ((f1OffHelpsBlm || f1OffHelpsLme) && !f1OffHurtsBlm && !f1OffHurtsLme) {
    f1Rec = 'DROP_DEFAULT_OFF';
  } else {
    f1Rec = 'KEEP_DEFAULT_ON_INCONCLUSIVE';
  }

  const packContrast = (s: FullContrastSummary | undefined) => s ? {
    n_pairs: s.recall_all_at_5.n_pairs,
    n_clusters: s.recall_all_at_5.n_clusters,
    df: s.recall_all_at_5.df ?? Math.max(0, s.recall_all_at_5.n_clusters - 1),
    primary_p_method: s.recall_all_at_5.primary_p_method ?? (s.recall_all_at_5.n_clusters < s.recall_all_at_5.n_pairs ? 'cluster_sign_flip' : 'mcnemar'),
    recall_all_at_5: {
      mean_a: s.recall_all_at_5.mean_a,
      mean_b: s.recall_all_at_5.mean_b,
      delta: s.recall_all_at_5.delta,
      ci95: s.recall_all_at_5.ci95,
      p_raw: s.recall_all_at_5.primary_p ?? s.recall_all_at_5.p_sign_flip,
      p_holm: s.recall_all_at_5.primary_p_holm ?? s.recall_all_at_5.p_sign_flip_holm ?? null,
      wins: s.recall_all_at_5.mcnemar.wins,
      losses: s.recall_all_at_5.mcnemar.losses,
    },
    recall_all_at_10: {
      mean_a: s.recall_all_at_10.mean_a,
      mean_b: s.recall_all_at_10.mean_b,
      delta: s.recall_all_at_10.delta,
      ci95: s.recall_all_at_10.ci95,
      p_raw: s.recall_all_at_10.primary_p ?? s.recall_all_at_10.p_sign_flip,
      p_holm: s.recall_all_at_10.primary_p_holm ?? s.recall_all_at_10.p_sign_flip_holm ?? null,
      wins: s.recall_all_at_10.mcnemar.wins,
      losses: s.recall_all_at_10.mcnemar.losses,
    },
    ndcg_at_10: {
      mean_a: s.ndcg_at_10.mean_a,
      mean_b: s.ndcg_at_10.mean_b,
      delta: s.ndcg_at_10.delta,
      ci95: s.ndcg_at_10.ci95,
      p_raw: s.ndcg_at_10.p_sign_flip,
      p_holm: s.ndcg_at_10.p_sign_flip_holm ?? null,
    },
    mrr: {
      mean_a: s.mrr.mean_a,
      mean_b: s.mrr.mean_b,
      delta: s.mrr.delta,
      ci95: s.mrr.ci95,
      p_raw: s.mrr.p_sign_flip,
      p_holm: s.mrr.p_sign_flip_holm ?? null,
    },
  } : null;

  const dfOf = (s: FullContrastSummary) => s.recall_all_at_5.df ?? Math.max(0, s.recall_all_at_5.n_clusters - 1);
  const fmtBlmE1 = blm2v4 && blm2v4Fam
    ? `Bitter Lesson (df=${dfOf(blm2v4)}) Arm 2 vs Arm 4: recall_all@5 ${fmtPp(blm2v4.recall_all_at_5.delta)} (4-endpoint Holm p=${blm2v4Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(blm2v4.ndcg_at_10.delta)} (4-endpoint Holm p=${blm2v4Fam.byKey.ndcg_at_10.toFixed(4)}), MRR ${fmtSignedDec3(blm2v4.mrr.delta)} (4-endpoint Holm p=${blm2v4Fam.byKey.mrr.toFixed(4)})`
    : 'Bitter Lesson not included';
  const fmtLmeE1 = lme2v4 && lme2v4Fam
    ? `LongMemEval-S Arm 2 vs Arm 4: recall_all@5 ${fmtPp(lme2v4.recall_all_at_5.delta)} (raw p=${rawPOf(lme2v4.recall_all_at_5, true).toFixed(4)}, 4-endpoint Holm p=${lme2v4Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(lme2v4.ndcg_at_10.delta)} (raw p=${rawPOf(lme2v4.ndcg_at_10, false).toFixed(4)}, 4-endpoint Holm p=${lme2v4Fam.byKey.ndcg_at_10.toFixed(4)})`
    : 'LongMemEval-S not included';
  const fmtBlm2v1 = blm2v1 && blm2v1Fam
    ? `Bitter Lesson Arm 2 vs Arm 1: recall_all@5 ${fmtPp(blm2v1.recall_all_at_5.delta)} (4-endpoint Holm p=${blm2v1Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(blm2v1.ndcg_at_10.delta)} (4-endpoint Holm p=${blm2v1Fam.byKey.ndcg_at_10.toFixed(4)})`
    : 'Bitter Lesson Arm 2 vs Arm 1 not included';
  const regressedCorpora: string[] = [];
  if (e1AnyRegressionBlm) regressedCorpora.push('Bitter Lesson');
  if (e1AnyRegressionLme) regressedCorpora.push('LongMemEval-S');
  const fmtLme2v1 = lme2v1 && lme2v1Fam
    ? `LongMemEval-S Arm 2 vs Arm 1: recall_all@5 ${fmtPp(lme2v1.recall_all_at_5.delta)} (4-endpoint Holm p=${lme2v1Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(lme2v1.ndcg_at_10.delta)} (4-endpoint Holm p=${lme2v1Fam.byKey.ndcg_at_10.toFixed(4)})`
    : 'LongMemEval-S Arm 2 vs Arm 1 not included';
  const lmeNote = lme2v4
    ? e1AnyRegressionLme
      ? `LongMemEval-S regression veto triggered (${lme2v4Fam?.anySigNeg ? fmtLmeE1 : fmtLme2v1})`
      : `no statistically significant LongMemEval-S regression detected (${fmtLmeE1}${lme2v4Fam?.anyNominalPos ? '; isolated secondary-corpus nominal p<0.05 does not clear an 8-endpoint correction across both corpora' : ''})`
    : 'LongMemEval-S not included';
  const e1ExpansionNote = expansionRec === 'KEEP_OPT_IN_OFF'
    ? expansionBlmLift && regressedCorpora.length > 0
      ? ` Keep search.expansion opt-in OFF as well: although Bitter Lesson Arm 2 vs Arm 1 cleared lift (${fmtBlm2v1}), the regression veto triggered on ${regressedCorpora.join(' and ')}.`
      : ` Keep search.expansion opt-in OFF as well: enabling LLM expansion over the no-expansion baseline did not lift Bitter Lesson recall (${fmtBlm2v1}).`
    : ` Expansion + max_rrf also cleared 4-endpoint Holm significance over the no-expansion baseline (${fmtBlm2v1}).`;
  const e1Rationale = e1FlipOn
    ? `Flip search.subquery_fusion=max_rrf default ON: the shipped max_rrf configuration (per-sub-query lexical arms + max-RRF + subquery-coverage rerank pooling) clears 4-endpoint Holm significance on the primary Bitter Lesson lift gate with no statistically significant regression detected on either corpus (${fmtBlmE1}; ${lmeNote}).${e1ExpansionNote}`
    : e1PrimaryLiftBlm && regressedCorpora.length > 0
      ? `Keep search.subquery_fusion=max_rrf opt-in OFF: although the primary Bitter Lesson lift gate cleared 4-endpoint Holm significance (${fmtBlmE1}), the regression veto triggered on ${regressedCorpora.join(' and ')} (${lmeNote}).${e1ExpansionNote}`
      : !e1PrimaryLiftBlm && regressedCorpora.length > 0
        ? `Keep search.subquery_fusion=max_rrf opt-in OFF: the shipped max_rrf configuration missed 4-endpoint Holm significance on the designated primary Bitter Lesson lift gate (${fmtBlmE1}) and triggered a regression veto on ${regressedCorpora.join(' and ')} (${lmeNote}).${e1ExpansionNote}`
        : `Keep search.subquery_fusion=max_rrf opt-in OFF: the shipped max_rrf configuration (which runs extra per-sub-query lexical arms and subquery-coverage rerank pooling when expansion is active) did not clear 4-endpoint Holm significance on the designated primary Bitter Lesson recall-lift gate (${fmtBlmE1}; ${lmeNote}).${e1ExpansionNote}`;

  const fmtBlmF1 = blm3v2 && blm3v2Fam
    ? `Bitter Lesson (df=${dfOf(blm3v2)}) Arm 3 (OFF) vs Arm 2 (ON): recall_all@5 ${fmtPp(blm3v2.recall_all_at_5.delta)} (4-endpoint Holm p=${blm3v2Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(blm3v2.ndcg_at_10.delta)} (4-endpoint Holm p=${blm3v2Fam.byKey.ndcg_at_10.toFixed(4)}), MRR ${fmtSignedDec3(blm3v2.mrr.delta)} (4-endpoint Holm p=${blm3v2Fam.byKey.mrr.toFixed(4)})`
    : 'Bitter Lesson not included';
  const fmtLmeF1 = lme3v2 && lme3v2Fam
    ? `LongMemEval-S Arm 3 (OFF) vs Arm 2 (ON): recall_all@5 ${fmtPp(lme3v2.recall_all_at_5.delta)} (4-endpoint Holm p=${lme3v2Fam.byKey.recall_all_at_5.toFixed(4)}), nDCG@10 ${fmtSignedDec3(lme3v2.ndcg_at_10.delta)} (4-endpoint Holm p=${lme3v2Fam.byKey.ndcg_at_10.toFixed(4)}), MRR ${fmtSignedDec3(lme3v2.mrr.delta)} (4-endpoint Holm p=${lme3v2Fam.byKey.mrr.toFixed(4)})`
    : 'LongMemEval-S not included';
  const f1Rationale = f1Rec === 'CONFIRM_KEEP_DEFAULT_ON'
    ? `Confirm keep voyage:rerank-3-lite default ON (cross-encoder reranker ablation: reranker OFF vs ON): turning the reranker off causes a statistically significant Holm-adjusted accuracy drop (${fmtBlmF1}; ${fmtLmeF1}).`
    : f1Rec === 'DROP_DEFAULT_OFF'
      ? `Drop voyage:rerank-3-lite default OFF: turning the reranker off yields a statistically significant Holm-adjusted gain without regression (${fmtBlmF1}; ${fmtLmeF1}).`
      : `Keep voyage:rerank-3-lite default ON (inconclusive difference): turning the reranker off does not clear Holm-adjusted significance in either direction (${fmtBlmF1}; ${fmtLmeF1}).`;

  return {
    e1_subquery_fusion_max_rrf: {
      question: 'Should gbrain flip search.subquery_fusion=max_rrf default ON or keep it opt-in OFF?',
      recommendation: e1FlipOn ? 'FLIP_DEFAULT_ON' : 'KEEP_OPT_IN_OFF',
      search_expansion_recommendation: expansionRec,
      rationale: e1Rationale,
      key_metrics: {
        bitter_lesson_arm2_vs_arm1: packContrast(blm2v1),
        bitter_lesson_arm2_vs_arm4: packContrast(blm2v4),
        longmemeval_s_arm2_vs_arm1: packContrast(lme2v1),
        longmemeval_s_arm2_vs_arm4: packContrast(lme2v4),
      },
    },
    f1_reranker_ablation: {
      question: 'Does dropping the cross-encoder reranker (reranker OFF vs ON) hold up on gbrain, or should voyage:rerank-3-lite stay default ON?',
      recommendation: f1Rec,
      rationale: f1Rationale,
      key_metrics: {
        bitter_lesson_arm3_vs_arm2: packContrast(blm3v2),
        longmemeval_s_arm3_vs_arm2: packContrast(lme3v2),
      },
    },
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtPp(v: number): string {
  const pp = v * 100;
  return `${pp >= 0 ? '+' : ''}${pp.toFixed(1)} pp`;
}

function fmtDec3(v: number): string {
  return v.toFixed(3);
}

function fmtSignedDec3(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(3)}`;
}

export function renderSummaryMarkdown(report: MaxRrfAbReport, reportSha256: string): string {
  const a1 = report.arm_summaries_overall.arm1_shipped_baseline;
  const a2 = report.arm_summaries_overall.arm2_max_rrf_rerank;
  const a3 = report.arm_summaries_overall.arm3_max_rrf_no_rerank;
  const a4 = report.arm_summaries_overall.arm4_legacy_sum_rerank;
  const c2v1 = report.contrasts_overall.arm2_vs_arm1;
  const c2v4 = report.contrasts_overall.arm2_vs_arm4;
  const c3v2 = report.contrasts_overall.arm3_vs_arm2;
  const aa = report.invariants.aa_noise_floor;
  const act = report.invariants.activation;
  const code = (s: string) => '`' + s + '`';

  const isPublishableFull = report.mode === 'full' && report.publishable === true && Boolean(report.counted_decisions);
  const titleSuffix =
    report.mode === 'stage0-smoke'
      ? 'Uncounted Stage-0 Smoke Calibration (ossgb-1206 #4)'
      : report.mode === 'keyless'
        ? 'Keyless Synthetic CI Gate Run (ossgb-1206 #4)'
        : isPublishableFull
          ? 'Full Paired Confirmation Run (ossgb-1206 #4)'
          : 'Non-Publishable Full-Mode Diagnostic Run (ossgb-1206 #4)';
  const bannerLine =
    report.mode === 'stage0-smoke'
      ? '> **Uncounted Stage-0 smoke / pilot calibration (R112 / R139).** This run verifies fail-closed reranker integrity, `knobsHash` cache isolation, frozen query-expansion replay parity, A/A noise floor, treatment activation, and per-corpus baseline headroom ahead of full confirmation (121 `multi-session` + 127 `temporal-reasoning` + 24 Bitter Lesson worlds). It is not a published headline product claim (`publishable: false`).'
      : report.mode === 'keyless'
        ? '> **Keyless synthetic CI plumbing run (R152).** Synthetic hash embeddings and a lexical reranker prove harness invariants, fail-closed aborts, and exact A/A determinism only; this is not live retrieval evidence (`publishable: false`).'
        : isPublishableFull
          ? '> **Full paired confirmation run.** Deterministic retrieval evaluation across all four paired arms using frozen query expansions.'
          : `> **Non-publishable diagnostic run (${code('publishable: false')}).** ${report.r112_notice} Counted product recommendations are omitted.`;
  const integrityAllPass = report.gates.failed_integrity_gates.length === 0;
  const rerankScopeLabel = report.mode === 'keyless' ? 'synthetic reranker-ON arms' : 'live reranker-ON arms';
  const integrityHeadline = integrityAllPass
    ? `We verified all fail-closed integrity gates cleanly on pinned gbrain ${code(report.gbrain_version)}.`
    : `Integrity gate failure on pinned gbrain ${code(report.gbrain_version)}: failed ${report.gates.failed_integrity_gates.join(', ')}.`;
  const isClusteredContrast = (r: BinaryPairedContrast): boolean => r.clustered ?? (r.n_clusters < r.n_pairs);
  const fmtPrimaryP = (r: BinaryPairedContrast): string => {
    if (isClusteredContrast(r)) {
      const df = r.df ?? Math.max(0, r.n_clusters - 1);
      const holm = r.p_sign_flip_holm !== undefined ? `, Holm p=${r.p_sign_flip_holm.toFixed(4)}` : '';
      return `cluster sign-flip (df=${df}) p=${r.p_sign_flip.toFixed(4)}${holm}; ${r.mcnemar.wins}W/${r.mcnemar.losses}L desc`;
    }
    const holm = r.mcnemar_p_holm !== undefined ? `, Holm p=${r.mcnemar_p_holm.toFixed(4)}` : '';
    return `McNemar ${r.mcnemar.wins}W/${r.mcnemar.losses}L, p=${r.mcnemar.p_two_sided.toFixed(4)}${holm}`;
  };
  const aaTop10Jitter = round6(1 - aa.exact_top10_match_rate);
  const perCorpusCeilingSummary = Object.entries(report.gates.r139_baseline_ceiling_by_corpus)
    .map(([k, v]) => `${k}=${fmtPct(v.recall_all_at_5)} (${v.under_75_recall_all_at_5 ? '<75%' : 'near ceiling'})`)
    .join(', ');
  const summarySectionHeading =
    report.mode === 'stage0-smoke'
      ? '## Overall 4-Arm Retrieval Summary (Uncounted Stage-0 Smoke)'
      : report.mode === 'keyless'
        ? '## Overall 4-Arm Retrieval Summary (Keyless Synthetic CI)'
        : isPublishableFull
          ? '## Overall 4-Arm Retrieval Summary'
          : '## Overall 4-Arm Retrieval Summary (Non-Publishable Diagnostic)';
  const decisions = isPublishableFull ? report.counted_decisions : undefined;
  const f1Decision: F1RerankerAblationDecision | undefined = (() => {
    if (!decisions) return undefined;
    if (decisions.f1_reranker_ablation) return decisions.f1_reranker_ablation;
    const recomputed = computeCountedDecisions({
      contrasts_by_corpus: report.contrasts_by_corpus,
      contrasts_overall: report.contrasts_overall,
    }).f1_reranker_ablation;
    for (const [key, entry] of Object.entries(decisions)) {
      if (key.startsWith('f1_') && entry !== null && typeof entry === 'object' && 'recommendation' in entry) {
        const storedRec = (entry as { recommendation?: unknown }).recommendation;
        if (storedRec !== recomputed.recommendation) {
          throw new Error(
            `Legacy F1 recommendation drift for ${key}: stored ${String(storedRec)} !== recomputed ${recomputed.recommendation}`,
          );
        }
      }
    }
    return recomputed;
  })();

  const takeawayLines: string[] = isPublishableFull && decisions
    ? [
        `- **E1 (${code('search.subquery_fusion=max_rrf')}): ${code(decisions.e1_subquery_fusion_max_rrf.recommendation)}.** ${decisions.e1_subquery_fusion_max_rrf.rationale}`,
        ...(f1Decision ? [`- **F1 (Cross-encoder reranker ablation — ${code(report.models.reranker)}): ${code(f1Decision.recommendation)}.** ${f1Decision.rationale}`] : []),
        `- **${integrityHeadline}** Keyless R152 ${code('selftest')} caught **${report.invariants.r152_selftest.faults_caught}/${report.invariants.r152_selftest.faults_total}** planted faults, ${rerankScopeLabel} completed **${report.invariants.reranker_calls_succeeded}** scored reranks with **${report.invariants.reranker_fallbacks_observed}** silent fallbacks, all **${report.invariants.knobs_hash_isolation.unique_primary_arm_hashes}/4** arm ${code('knobsHash')} digests isolated cleanly, **${report.invariants.frozen_expansion_parity.questions_verified}/${report.counts.total_scored_questions}** frozen expansions replayed identically, and R152 A/A measured **${fmtPp(aa.abs_delta_recall_all_at_5)}** ${code('recall_all@5')} delta (${fmtPct(aa.exact_top10_match_rate)} exact top-10 match).`,
      ]
    : [
        `- **${integrityHeadline}** Keyless R152 ${code('selftest')} caught **${report.invariants.r152_selftest.faults_caught}/${report.invariants.r152_selftest.faults_total}** planted faults (silent reranker error, empty 200 passthrough, ${code('legacy_sum')}/${code('max_rrf')} cache-key collision, and expansion drift), ${rerankScopeLabel} completed **${report.invariants.reranker_calls_succeeded}** scored reranks with **${report.invariants.reranker_fallbacks_observed}** silent fallbacks, and the R152 A/A replicate measured **${fmtPp(aa.abs_delta_recall_all_at_5)}** ${code('recall_all@5')} delta (${fmtPct(aa.exact_top10_match_rate)} exact top-10 order match). Gate verdict: **${code(report.gates.stage0_verdict)}**${report.gates.headroom_note ? ` — ${report.gates.headroom_note}` : ''}.`,
        `- **${report.mode === 'keyless' ? 'Synthetic plumbing check' : 'Early uncounted diagnostic signal'} (${report.counts.total_scored_questions} scored questions across ${report.corpora_included.join(' + ')}):** Arm 2 (${code('max_rrf + rerank-3-lite')}) vs Arm 1 (controlled no-expansion baseline) moved ${code('recall_all@5')} by **${fmtPp(c2v1.recall_all_at_5.delta)}** (${fmtPrimaryP(c2v1.recall_all_at_5)}) and ${code('nDCG@10')} by **${fmtSignedDec3(c2v1.ndcg_at_10.delta)}**; Arm 2 vs Arm 4 (${code('legacy_sum + rerank-3-lite')}) moved ${code('recall_all@5')} by **${fmtPp(c2v4.recall_all_at_5.delta)}** (${fmtPrimaryP(c2v4.recall_all_at_5)}).`,
        `- **Cross-encoder reranker ablation (Arm 3 reranker OFF vs Arm 2 reranker ON):** Turning ${code(report.models.reranker)} off on ${code('max_rrf')} moved ${code('recall_all@5')} by **${fmtPp(c3v2.recall_all_at_5.delta)}** (${fmtPrimaryP(c3v2.recall_all_at_5)}), ${code('nDCG@10')} by **${fmtSignedDec3(c3v2.ndcg_at_10.delta)}**, and ${code('MRR')} by **${fmtSignedDec3(c3v2.mrr.delta)}**.`,
      ];

  const renderContrastTable = (suite: Record<ContrastId, FullContrastSummary>, heading: string, note: string): string[] => {
    const sample = suite.arm2_vs_arm1.recall_all_at_5;
    const clustered = isClusteredContrast(sample);
    const df = sample.df ?? Math.max(0, sample.n_clusters - 1);
    const bin5Col = clustered ? `World sign-flip @5 (df=${df}, p / Holm; W/L desc)` : 'McNemar @5 (B>A / A>B, p / Holm)';
    const bin10Col = clustered ? `World sign-flip @10 (df=${df}, p / Holm; W/L desc)` : 'McNemar @10 (B>A / A>B, p / Holm)';
    return [
      heading,
      '',
      note,
      '',
      `| Contrast | recall_all@5 Δ (95% CI) | ${bin5Col} | recall_all@10 Δ (95% CI) | ${bin10Col} | nDCG@10 Δ (95% CI, p / Holm) | MRR Δ (95% CI, p / Holm) |`,
      '|---|---:|---|---:|---|---:|---:|',
      ...CONTRAST_DEFINITIONS.map(def => {
        const c = suite[def.id];
        const r5 = c.recall_all_at_5;
        const r10 = c.recall_all_at_10;
        const nd = c.ndcg_at_10;
        const mr = c.mrr;
        const r5Ci = r5.ci95 ? `[${fmtPp(r5.ci95[0])}, ${fmtPp(r5.ci95[1])}]` : '[n/a]';
        const r10Ci = r10.ci95 ? `[${fmtPp(r10.ci95[0])}, ${fmtPp(r10.ci95[1])}]` : '[n/a]';
        const ndCi = nd.ci95 ? `[${fmtSignedDec3(nd.ci95[0])}, ${fmtSignedDec3(nd.ci95[1])}]` : '[n/a]';
        const mrCi = mr.ci95 ? `[${fmtSignedDec3(mr.ci95[0])}, ${fmtSignedDec3(mr.ci95[1])}]` : '[n/a]';
        const fmtBinCell = (r: BinaryPairedContrast): string => {
          if (clustered) {
            const holm = r.p_sign_flip_holm !== undefined ? ` / ${r.p_sign_flip_holm.toFixed(4)}` : '';
            return `p=${r.p_sign_flip.toFixed(4)}${holm} (${r.mcnemar.wins}W/${r.mcnemar.losses}L)`;
          }
          const holm = r.mcnemar_p_holm !== undefined ? ` / ${r.mcnemar_p_holm.toFixed(4)}` : '';
          return `${r.mcnemar.wins}W/${r.mcnemar.losses}L, p=${r.mcnemar.p_two_sided.toFixed(4)}${holm}`;
        };
        const ndHolm = nd.p_sign_flip_holm !== undefined ? ` / ${nd.p_sign_flip_holm.toFixed(4)}` : '';
        const mrHolm = mr.p_sign_flip_holm !== undefined ? ` / ${mr.p_sign_flip_holm.toFixed(4)}` : '';
        return `| ${code(def.id)} | ${fmtPp(r5.delta)} ${r5Ci} | ${fmtBinCell(r5)} | ${fmtPp(r10.delta)} ${r10Ci} | ${fmtBinCell(r10)} | ${fmtSignedDec3(nd.delta)} ${ndCi} (p=${nd.p_sign_flip.toFixed(4)}${ndHolm}) | ${fmtSignedDec3(mr.delta)} ${mrCi} (p=${mr.p_sign_flip.toFixed(4)}${mrHolm}) |`;
      }),
    ];
  };

  const lines: string[] = [
    `# Per-Sub-Query MAX-RRF + Reranker 4-Arm Paired A/B Gate — ${titleSuffix}`,
    '',
    bannerLine,
    '',
    '## Takeaways',
    '',
    ...takeawayLines,
    '',
    '## Configuration & Provenance',
    '',
    `- **Mode:** ${code(report.mode)} (${code(`uncounted_stage0_smoke: ${report.uncounted_stage0_smoke}`)}, ${code(`publishable: ${report.publishable}`)})`,
    `- **gbrain build pinned:** ${code(report.gbrain_version)} (${code(report.gbrain_pin)})`,
    `- **Controlled retrieval pool (all 4 arms):** ${code(`limit=${report.fetch_limit ?? DEFAULT_FETCH_LIMIT}`)}, ${code(`reranker.top_n_in=${report.fetch_limit ?? DEFAULT_FETCH_LIMIT}`)}, ${code(`reranker.timeout_ms=${DEFAULT_RERANKER_TIMEOUT_MS}`)}, ${code('tokenBudget=0')} (Arm 1 isolates expansion/fusion/rerank against this shared controlled pool rather than default balanced ${code('limit=25, top_n_in=25, timeout_ms=5000, tokenBudget=12000')})`,
    `- **Embedder / Reranker / Frozen Expansion Generator:** ${code(`${report.models.embedding}@${report.models.embedding_dimensions}`)} / ${code(report.models.reranker)} / ${code(report.models.expansion_frozen)} (zero LLM readers, zero LLM judges, zero Particle calls)`,
    `- **Frozen Expansions SHA-256:** ${code(report.invariants.frozen_expansion_parity.expansions_sha256)} (mean ${report.invariants.frozen_expansion_parity.mean_variants_per_question.toFixed(2)} variants/question replayed identically across Arms 2-4)`,
    `- **Report SHA-256:** ${code(reportSha256)}`,
    `- **Scored questions:** ${report.counts.total_scored_questions} (${Object.entries(report.counts.by_corpus).map(([k, v]) => `${k}=${v}`).join(', ')}; ${report.counts.excluded_abstentions} abstentions excluded from recall denominators; ${a1.n_feasible_at_5}/${a1.n_scored} feasible for ${code('recall_all@5')} with ${code('|gold|<=5')})`,
    '',
    '## Stage-0 Gate Scorecard (R139 / R152)',
    '',
    '| Gate | Requirement | Measured | Status |',
    '|---|---|---|---|',
    `| R152 keyless ${code('selftest')} | 4/4 planted integrity faults caught fail-closed | ${report.invariants.r152_selftest.faults_caught}/${report.invariants.r152_selftest.faults_total} caught | ${report.gates.r152_selftest_passed ? 'PASS' : 'FAIL'} |`,
    `| Fail-closed reranker integrity | 0 silent reranker fallbacks in Arms 1, 2, 4, A/A (100% head scored) | ${report.invariants.reranker_fallbacks_observed} fallbacks (${report.invariants.reranker_calls_succeeded} calls verified) | ${report.gates.zero_silent_reranker_fallbacks ? 'PASS' : 'FAIL'} |`,
    `| ${code('knobsHash')} / cache isolation | 4 pairwise-distinct hashes (${code('max_rrf')} != ${code('legacy_sum')}) | ${report.invariants.knobs_hash_isolation.unique_primary_arm_hashes}/4 unique; isolated engine/arm | ${report.gates.knobs_hash_isolation_verified ? 'PASS' : 'FAIL'} |`,
    `| Frozen expansion parity | Identical replayed variants across Arms 2-4; 0 in Arm 1 | ${report.invariants.frozen_expansion_parity.questions_verified}/${report.counts.total_scored_questions} verified | ${report.gates.frozen_expansion_parity_verified ? 'PASS' : 'FAIL'} |`,
    `| R152 A/A determinism / noise floor | Arm 1 vs Arm 1 replicate delta measured | recall@5 ${fmtPp(aa.abs_delta_recall_all_at_5)}, nDCG@10 ${fmtDec3(aa.abs_delta_ndcg_at_10)}, top-10 exact ${fmtPct(aa.exact_top10_match_rate)} | ${report.gates.aa_noise_floor_zero ? 'PASS (0.000)' : 'MEASURED'} |`,
    `| R139 treatment activation | arm2 vs arm1 and arm2 vs arm4 top-10 divergence >= 50.0% and > A/A jitter (${fmtPct(aaTop10Jitter)}) | arm2 vs arm1 ${fmtPct(act.pairwise_top10_divergence.arm2_vs_arm1)}, arm2 vs arm4 ${fmtPct(act.pairwise_top10_divergence.arm2_vs_arm4)}, binary@5 ${fmtPct(act.binary_recall_all_5_divergence_rate)} | ${report.gates.r139_activation_passed ? 'PASS' : 'FAIL'} |`,
    `| R139 baseline ceiling (Arm 1) | Per-corpus and pooled < 75.0% headroom check | pooled ${fmtPct(a1.recall_all_at_5)} (feasible ${a1.recall_all_at_5_feasible !== null ? fmtPct(a1.recall_all_at_5_feasible) : 'n/a'}); ${perCorpusCeilingSummary} | ${report.gates.r139_all_corpora_under_75 ? 'PASS (<75%)' : 'HEADROOM NOTE'} |`,
    '',
    summarySectionHeading,
    '',
    `> *Latency note:* ${code('p50 ms (diag)')} reflects fixed sequential arm execution over a shared SQLite query-embedding cache (Arms 1-2 pay cold query embeddings while Arms 3-4 and A/A mostly hit cache) and excludes frozen expansion LLM time; it is diagnostic only, not a controlled arm latency benchmark.`,
    '',
    '| Arm | Expansion | Fusion | Reranker | recall_all@5 (feasible) | recall_all@10 | nDCG@10 | MRR@10 | p50 ms (diag) |',
    '|---|---|---|---|---:|---:|---:|---:|---:|',
    ...[a1, a2, a3, a4, report.arm_summaries_overall.arm1_aa_replicate].map(s => {
      const sp = ARM_SPECS[s.arm];
      const feas5 = s.recall_all_at_5_feasible !== null ? ` (${fmtPct(s.recall_all_at_5_feasible)})` : '';
      return `| ${code(s.arm)} | ${sp.expansion ? 'frozen' : 'off'} | ${code(sp.subquery_fusion)} | ${sp.rerank ? 'ON' : 'OFF'} | ${fmtPct(s.recall_all_at_5)}${feas5} | ${fmtPct(s.recall_all_at_10)} | ${fmtDec3(s.ndcg_at_10)} | ${fmtDec3(s.mrr)} | ${s.p50_latency_ms.toFixed(0)} |`;
    }),
    '',
    '## Per-Corpus & Per-Stratum Breakdown (Arm 1 / Arm 2 / Arm 3 / Arm 4 recall_all@5 & nDCG@10)',
    '',
    '| Slice | n | Arm 1 r@5 (nDCG) | Arm 2 r@5 (nDCG) | Arm 3 r@5 (nDCG) | Arm 4 r@5 (nDCG) |',
    '|---|---:|---:|---:|---:|---:|',
    ...Object.entries(report.arm_summaries_by_corpus).map(([corpus, byArm]) =>
      `| **corpus:${corpus}** | ${byArm.arm1_shipped_baseline.n_scored} | ${fmtPct(byArm.arm1_shipped_baseline.recall_all_at_5)} (${fmtDec3(byArm.arm1_shipped_baseline.ndcg_at_10)}) | ${fmtPct(byArm.arm2_max_rrf_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm2_max_rrf_rerank.ndcg_at_10)}) | ${fmtPct(byArm.arm3_max_rrf_no_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm3_max_rrf_no_rerank.ndcg_at_10)}) | ${fmtPct(byArm.arm4_legacy_sum_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm4_legacy_sum_rerank.ndcg_at_10)}) |`,
    ),
    ...Object.entries(report.arm_summaries_by_stratum).map(([stratum, byArm]) =>
      `| stratum:${stratum} | ${byArm.arm1_shipped_baseline.n_scored} | ${fmtPct(byArm.arm1_shipped_baseline.recall_all_at_5)} (${fmtDec3(byArm.arm1_shipped_baseline.ndcg_at_10)}) | ${fmtPct(byArm.arm2_max_rrf_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm2_max_rrf_rerank.ndcg_at_10)}) | ${fmtPct(byArm.arm3_max_rrf_no_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm3_max_rrf_no_rerank.ndcg_at_10)}) | ${fmtPct(byArm.arm4_legacy_sum_rerank.recall_all_at_5)} (${fmtDec3(byArm.arm4_legacy_sum_rerank.ndcg_at_10)}) |`,
    ),
    '',
    ...(report.contrasts_by_corpus['bitter-lesson'] ? [
      ...renderContrastTable(
        report.contrasts_by_corpus['bitter-lesson'],
        `## Bitter Lesson Paired Contrasts (Primary Recall-Lift Gate — World-Clustered Sign-Flip, df=${report.contrasts_by_corpus['bitter-lesson'].arm2_vs_arm1.recall_all_at_5.df ?? Math.max(0, report.contrasts_by_corpus['bitter-lesson'].arm2_vs_arm1.recall_all_at_5.n_clusters - 1)})`,
        '> Inference unit: whole Bitter Lesson worlds (`n_clusters` worlds). Binary and continuous p-values use world-clustered sign-flip permutation with Holm correction across the 3 primary contrasts (`arm2_vs_arm1`, `arm2_vs_arm4`, `arm3_vs_arm2`); question-level McNemar is NOT used on clustered worlds (`W/L` counts are descriptive only).',
      ),
      '',
    ] : []),
    ...(report.contrasts_by_stratum && Object.keys(report.contrasts_by_stratum).some(k => k.startsWith('blm:')) ? [
      '## Bitter Lesson Stratified Paired Contrasts (S1-S8, World-Clustered Sign-Flip)',
      '',
      '| Stratum | n (worlds) | Arm 2 vs Arm 1 r@5 Δ (p_flip) | Arm 2 vs Arm 4 r@5 Δ (p_flip) | Arm 3 vs Arm 2 r@5 Δ (p_flip) | Arm 2 vs Arm 4 nDCG@10 Δ (p_flip) | Arm 3 vs Arm 2 nDCG@10 Δ (p_flip) |',
      '|---|---:|---:|---:|---:|---:|---:|',
      ...Object.entries(report.contrasts_by_stratum)
        .filter(([k]) => k.startsWith('blm:'))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([stratum, suite]) => {
          const s21 = suite.arm2_vs_arm1;
          const s24 = suite.arm2_vs_arm4;
          const s32 = suite.arm3_vs_arm2;
          return `| ${code(stratum)} | ${s21.recall_all_at_5.n_pairs} (${s21.recall_all_at_5.n_clusters}) | ${fmtPp(s21.recall_all_at_5.delta)} (p=${s21.recall_all_at_5.p_sign_flip.toFixed(4)}) | ${fmtPp(s24.recall_all_at_5.delta)} (p=${s24.recall_all_at_5.p_sign_flip.toFixed(4)}) | ${fmtPp(s32.recall_all_at_5.delta)} (p=${s32.recall_all_at_5.p_sign_flip.toFixed(4)}) | ${fmtSignedDec3(s24.ndcg_at_10.delta)} (p=${s24.ndcg_at_10.p_sign_flip.toFixed(4)}) | ${fmtSignedDec3(s32.ndcg_at_10.delta)} (p=${s32.ndcg_at_10.p_sign_flip.toFixed(4)}) |`;
        }),
      '',
    ] : []),
    ...(report.contrasts_by_corpus['longmemeval-s'] ? [
      ...renderContrastTable(
        report.contrasts_by_corpus['longmemeval-s'],
        '## LongMemEval-S Paired Contrasts (Unclustered Non-Inferiority & Reranker Ablation)',
        '> Inference unit: independent LongMemEval-S questions (`n_clusters == n_pairs`). Exact paired McNemar with Holm correction across the 3 primary contrasts governs binary `recall_all@5` and `recall_all@10`; paired bootstrap 95% CIs and Holm-adjusted sign-flip p-values govern `nDCG@10` and `MRR`.',
      ),
      '',
    ] : []),
    ...renderContrastTable(
      report.contrasts_overall,
      isClusteredContrast(report.contrasts_overall.arm2_vs_arm1.recall_all_at_5)
        ? '## Pooled Overall Paired Contrasts (Cluster-Aware Sign-Flip Inference)'
        : '## Paired Contrasts (Exact McNemar Strictly on Binary recall_all@K; Paired Bootstrap CI on nDCG@10 & MRR)',
      isClusteredContrast(report.contrasts_overall.arm2_vs_arm1.recall_all_at_5)
        ? '> Pooled contrasts span clustered units (`n_clusters < n_pairs`) and lead with cluster sign-flip p-values and cluster-bootstrap 95% CIs; question-level McNemar is reserved strictly for unclustered LongMemEval-S above.'
        : '> Unclustered paired contrasts (`n_clusters == n_pairs`): exact paired McNemar on binary `recall_all@K` with Holm correction across primary contrasts, plus paired bootstrap 95% CIs and sign-flip p-values on `nDCG@10` and `MRR`.',
    ),
    '',
    '## Disclosures',
    '',
    "gbrain is Garry Tan's own project.",
    '',
  ];

  return lines.join('\n');
}

export interface Stage0HandoffPayload {
  schema_version: typeof MAX_RRF_AB_STAGE0_HANDOFF_SCHEMA;
  issue: 'GST-5403';
  parent_issue: 'GST-5397';
  uncounted_stage0_smoke: true;
  publishable: false;
  r112_notice: string;
  generated_at: string;
  gbrain_version: string;
  gbrain_pin: string;
  report_sha256: string;
  public_receipt_sha256: string;
  raw_receipt_sha256: string;
  expansions_sha256: string;
  dataset_digests: Record<string, string>;
  models: MaxRrfAbReport['models'];
  counts: MaxRrfAbReport['counts'];
  verdict: MaxRrfAbReport['gates']['stage0_verdict'];
  gates: MaxRrfAbReport['gates'];
  invariants: {
    r152_selftest_faults_caught: number;
    r152_selftest_faults_total: number;
    reranker_calls_succeeded: number;
    reranker_fallbacks_observed: number;
    knobs_hash_cache_on: Record<ExecutionArmId, string>;
    knobs_hash_cache_off: Record<ExecutionArmId, string>;
    aa_noise_floor: AaNoiseFloorReport;
    activation: ActivationReport;
  };
  arm_summaries_overall: Record<ExecutionArmId, ArmMetricSummary>;
  arm_summaries_by_corpus: Record<string, Record<ExecutionArmId, ArmMetricSummary>>;
  contrasts_overall: Record<ContrastId, FullContrastSummary>;
  contrasts_by_corpus: Record<string, Record<ContrastId, FullContrastSummary>>;
}

export interface CountedHandoffPayload {
  schema_version: typeof MAX_RRF_AB_COUNTED_HANDOFF_SCHEMA;
  issue: 'GST-5554';
  parent_issue: 'GST-5397';
  downstream_target: 'GBRA-108';
  counted: true;
  publishable: boolean;
  generated_at: string;
  gbrain_version: string;
  gbrain_pin: string;
  report_sha256: string;
  public_receipt_sha256: string;
  raw_receipt_sha256: string;
  expansions_sha256: string;
  dataset_digests: Record<string, string>;
  models: MaxRrfAbReport['models'];
  counts: MaxRrfAbReport['counts'];
  decisions: CountedDecisionSummary;
  gates: MaxRrfAbReport['gates'];
  invariants: {
    r152_selftest_faults_caught: number;
    r152_selftest_faults_total: number;
    reranker_calls_succeeded: number;
    reranker_fallbacks_observed: number;
    knobs_hash_cache_on: Record<ExecutionArmId, string>;
    knobs_hash_cache_off: Record<ExecutionArmId, string>;
    aa_noise_floor: AaNoiseFloorReport;
    activation: ActivationReport;
  };
  arm_summaries_overall: Record<ExecutionArmId, ArmMetricSummary>;
  arm_summaries_by_corpus: Record<string, Record<ExecutionArmId, ArmMetricSummary>>;
  arm_summaries_by_stratum: Record<string, Record<ExecutionArmId, ArmMetricSummary>>;
  contrasts_overall: Record<ContrastId, FullContrastSummary>;
  contrasts_by_corpus: Record<string, Record<ContrastId, FullContrastSummary>>;
  contrasts_by_stratum: Record<string, Record<ContrastId, FullContrastSummary>>;
}

// ─── Output Dir Lock & Guard Against Keyless Overwriting Paid Dir ────

export function isProtectedExistingOutputDir(dir: string, runMode: MaxRrfAbCliOptions['mode'] = 'keyless'): boolean {
  const guardedFiles = [
    'receipt.json',
    'receipt-public.json',
    'report.json',
    'stage0-handoff.json',
    'counted-handoff.json',
    'verdict.json',
    'frozen-expansions.json',
  ];
  for (const name of guardedFiles) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    if (runMode !== 'keyless') return true;
    if (name === 'stage0-handoff.json' || name === 'counted-handoff.json' || name === 'verdict.json') {
      return true;
    }
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as {
        schema_version?: unknown;
        category?: unknown;
        mode?: unknown;
        model?: unknown;
        publishable?: unknown;
        uncounted_stage0_smoke?: unknown;
        resolved_config?: { mode?: unknown };
      };
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
      if (name === 'frozen-expansions.json') {
        const m = typeof parsed.model === 'string' ? parsed.model.trim() : '';
        if (parsed.schema_version !== FROZEN_EXPANSIONS_SCHEMA || !/^synthetic:/i.test(m)) return true;
        continue;
      }
      if (name === 'receipt.json' || name === 'receipt-public.json') {
        const isOwnKeylessReceipt =
          parsed.category === 'max-rrf-ab-ci'
          && parsed.resolved_config?.mode === 'keyless'
          && parsed.publishable === false;
        if (!isOwnKeylessReceipt) return true;
        continue;
      }
      if (name === 'report.json') {
        const isOwnKeylessReport =
          (parsed.schema_version === MAX_RRF_AB_REPORT_SCHEMA || parsed.schema_version === MAX_RRF_AB_LEGACY_REPORT_SCHEMA)
          && parsed.mode === 'keyless'
          && parsed.publishable === false
          && parsed.uncounted_stage0_smoke === false;
        if (!isOwnKeylessReport) return true;
        continue;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function acquireOutputLock(dir: string, meta: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, '.max-rrf-ab.lock');
  try {
    const fd = openSync(lockPath, 'wx');
    writeFileSync(fd, JSON.stringify(meta, null, 2) + '\n');
    closeSync(fd);
    return lockPath;
  } catch {
    throw new PaidArmRefusal(`output directory ${dir} is locked by another run (${lockPath})`);
  }
}

function releaseOutputLock(lockPath: string | null): void {
  if (!lockPath) return;
  try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
}

const RESERVED_OUTPUT_FILES = [
  'receipt.json',
  'receipt-public.json',
  'report.json',
  'stage0-handoff.json',
  'counted-handoff.json',
  'summary.md',
  'frozen-expansions.json',
  '.max-rrf-ab.lock',
] as const;

export function assertSafeExternalOutputPaths(
  outputDir: string,
  privateReceiptOutPath: string | null,
  handoffOutPath: string | null,
): void {
  const reserved = new Set(RESERVED_OUTPUT_FILES.map(f => resolve(outputDir, f)));
  const resolvedPrivate = privateReceiptOutPath ? resolve(privateReceiptOutPath) : null;
  const resolvedHandoff = handoffOutPath ? resolve(handoffOutPath) : null;

  if (resolvedPrivate && resolvedHandoff && resolvedPrivate === resolvedHandoff) {
    throw new PaidArmRefusal(
      `--private-receipt-out and --handoff-out must not alias the same file (${resolvedPrivate})`,
    );
  }
  for (const [flagName, target] of [
    ['--private-receipt-out', resolvedPrivate],
    ['--handoff-out', resolvedHandoff],
  ] as const) {
    if (!target) continue;
    if (reserved.has(target)) {
      throw new PaidArmRefusal(`${flagName} (${target}) aliases a reserved artifact inside --output (${outputDir})`);
    }
    if (existsSync(target)) {
      throw new PaidArmRefusal(`refusing to overwrite existing file at ${target} via ${flagName}`);
    }
  }
}

// ─── Main Orchestration ──────────────────────────────────────────────

export interface MaxRrfAbCliOptions {
  mode: 'keyless' | 'stage0-smoke' | 'full';
  selftestOnly: boolean;
  simulateFault?: SelftestFaultId;
  outputDir: string;
  lmeDatasetPath: string | null;
  lmePerStratum: number | null;
  blmWorlds: number;
  blmSplit: 'dev' | 'sealed';
  seed: number;
  fetchLimit: number;
  expansionsPath: string | null;
  embedCacheDir: string;
  expansionModel: string;
  expansionModelExplicit: boolean;
  handoffOutPath: string | null;
  privateReceiptOutPath: string | null;
  checkpointDir: string | null;
  maxNewUnits: number | null;
  assembleFromCheckpoint: boolean;
  collectionReceiptPath: string | null;
}

export interface FullBudgetRunSummary {
  summary: RunSummary;
  startedAt: string | null;
  finishedAt: string | null;
  openReservations: number;
  reconciledRerankRequests: number;
  reconciledExpansionRequests: number;
}

export function summarizeFullBudgetRun(
  ledgerPath: string,
  runId: string,
  fallback?: RunSummary | null,
): FullBudgetRunSummary {
  const db = new Database(ledgerPath, { readonly: true });
  try {
    const runRow = db
      .query('SELECT run_id, budget_usd, started_at, finished_at FROM runs WHERE run_id = ?')
      .get(runId) as { run_id: string; budget_usd: number; started_at: string | null; finished_at: string | null } | null;
    if (!runRow) {
      if (fallback) {
        return {
          summary: fallback,
          startedAt: null,
          finishedAt: null,
          openReservations: 0,
          reconciledRerankRequests: 0,
          reconciledExpansionRequests: 0,
        };
      }
      throw new Error(`budget run ${runId} not found in ${ledgerPath}`);
    }
    const agg = db
      .query(`SELECT
        COALESCE(SUM(reserved_usd), 0) AS reserved_usd,
        COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS actual_usd,
        COALESCE(SUM(CASE WHEN status = 'reconciled' THEN 0 ELSE 1 END), 0) AS charged_reservations,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END), 0) AS open_reservations,
        COALESCE(SUM(CASE WHEN status = 'reconciled' AND description LIKE '%rerank%' THEN 1 ELSE 0 END), 0) AS reconciled_rerank_requests,
        COALESCE(SUM(CASE WHEN status = 'reconciled' AND description LIKE '%chat%' THEN 1 ELSE 0 END), 0) AS reconciled_expansion_requests,
        COUNT(*) AS requests,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
        COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(MAX(0, COALESCE(actual_usd, reserved_usd) - reserved_usd)), 0) AS overshoot_usd
      FROM entries WHERE run_id = ?`)
      .get(runId) as Omit<RunSummary, 'run_id' | 'budget_usd' | 'ledger_path' | 'program_cap_usd' | 'event_loop_lag_ms'> & {
        open_reservations: number;
        reconciled_rerank_requests: number;
        reconciled_expansion_requests: number;
      };
    let programCapUsd = fallback?.program_cap_usd ?? 500;
    try {
      const capRow = db
        .query('SELECT program_cap_usd FROM caps ORDER BY seq DESC LIMIT 1')
        .get() as { program_cap_usd: number } | null;
      if (capRow && Number.isFinite(capRow.program_cap_usd)) {
        programCapUsd = capRow.program_cap_usd;
      }
    } catch {
      /* caps table absent on minimal test fixtures; retain fallback */
    }
    const lag = fallback?.event_loop_lag_ms ?? null;
    return {
      summary: {
        run_id: runRow.run_id,
        budget_usd: runRow.budget_usd,
        reserved_usd: agg.reserved_usd,
        actual_usd: agg.actual_usd,
        charged_reservations: agg.charged_reservations,
        requests: agg.requests,
        input_tokens: agg.input_tokens,
        output_tokens: agg.output_tokens,
        overshoot_usd: agg.overshoot_usd,
        ledger_path: ledgerPath,
        program_cap_usd: programCapUsd,
        event_loop_lag_ms: lag,
        ...(lag ? {} : { event_loop_lag_unavailable: fallback?.event_loop_lag_unavailable ?? 'assembled across full multi-batch ledger run' }),
      },
      startedAt: runRow.started_at ?? null,
      finishedAt: runRow.finished_at ?? null,
      openReservations: agg.open_reservations,
      reconciledRerankRequests: agg.reconciled_rerank_requests,
      reconciledExpansionRequests: agg.reconciled_expansion_requests,
    };
  } finally {
    db.close();
  }
}

export function assertLedgerCoversAssembledRun(
  full: FullBudgetRunSummary,
  expected: { rerankerCallsSucceeded: number; runId: string; ledgerPath: string },
): void {
  if (full.summary.requests <= 0) {
    throw new PaidArmRefusal(`--assemble-from-checkpoint budget run ${expected.runId} has 0 recorded requests in ${expected.ledgerPath}`);
  }
  if (!full.finishedAt) {
    throw new PaidArmRefusal(
      `--assemble-from-checkpoint refused: budget run ${expected.runId} in ${expected.ledgerPath} is not closed (finished_at is null); close the run before assembling a receipt`,
    );
  }
  if (full.openReservations > 0) {
    throw new PaidArmRefusal(
      `--assemble-from-checkpoint refused: budget run ${expected.runId} has ${full.openReservations} unsettled reservation(s) in ${expected.ledgerPath}`,
    );
  }
  if (expected.rerankerCallsSucceeded > 0 && full.reconciledRerankRequests < expected.rerankerCallsSucceeded) {
    throw new PaidArmRefusal(
      `--assemble-from-checkpoint refused: budget run ${expected.runId} records only ${full.reconciledRerankRequests} reconciled rerank request(s) for ${expected.rerankerCallsSucceeded} checkpointed reranks (stale or partial ledger snapshot)`,
    );
  }
}

export interface VerifiedCollectionProvenance {
  sourceTree: SourceTreeIdentity;
  product: ProductIdentity;
  finishedAt: string | null;
}

export function verifyCollectionReceiptForAssembly(
  collectionReceiptPath: string,
  expected: {
    productDeclaredSha: string | null;
    expansionsSha256: string;
    datasetDigestsSha256: string;
    nScored: number;
    rerankerCallsSucceeded: number;
    rowsUncompressedSha256?: string;
  },
): VerifiedCollectionProvenance {
  const resolved = resolve(collectionReceiptPath);
  if (!existsSync(resolved)) {
    throw new PaidArmRefusal(`--collection-receipt not found at ${resolved}`);
  }
  const parsed = JSON.parse(readFileSync(resolved, 'utf8')) as Record<string, unknown>;
  const exec = parsed.execution as { source_tree?: SourceTreeIdentity; product?: ProductIdentity } | undefined;
  const st = exec?.source_tree;
  const prod = exec?.product;
  if (!st || typeof st.sha256 !== 'string' || !st.sha256 || typeof st.git_head !== 'string' || !st.git_head || typeof st.dirty !== 'boolean') {
    throw new PaidArmRefusal(`--collection-receipt ${resolved} is missing valid execution.source_tree provenance`);
  }
  if (!prod || typeof prod.declared_sha !== 'string') {
    throw new PaidArmRefusal(`--collection-receipt ${resolved} is missing valid execution.product provenance`);
  }
  if (expected.productDeclaredSha && prod.declared_sha !== expected.productDeclaredSha) {
    throw new PaidArmRefusal(
      `--collection-receipt product declared_sha mismatch: receipt has ${prod.declared_sha}, current pin has ${expected.productDeclaredSha}`,
    );
  }
  const hashes = (parsed.hashes ?? {}) as Record<string, unknown>;
  if (hashes.expansions_sha256 !== expected.expansionsSha256) {
    throw new PaidArmRefusal(
      `--collection-receipt expansions_sha256 mismatch: receipt has ${String(hashes.expansions_sha256)}, checkpoints use ${expected.expansionsSha256}`,
    );
  }
  if (hashes.dataset_digests_sha256 !== expected.datasetDigestsSha256) {
    throw new PaidArmRefusal(
      `--collection-receipt dataset_digests_sha256 mismatch: receipt has ${String(hashes.dataset_digests_sha256)}, bundle has ${expected.datasetDigestsSha256}`,
    );
  }
  if (parsed.n_scored !== expected.nScored) {
    throw new PaidArmRefusal(`--collection-receipt n_scored mismatch: receipt has ${String(parsed.n_scored)}, bundle has ${expected.nScored}`);
  }
  const data = (parsed.data ?? {}) as Record<string, unknown>;
  if (data.reranker_calls_succeeded !== expected.rerankerCallsSucceeded) {
    throw new PaidArmRefusal(
      `--collection-receipt reranker_calls_succeeded mismatch: receipt has ${String(data.reranker_calls_succeeded)}, checkpoints have ${expected.rerankerCallsSucceeded}`,
    );
  }
  if (
    typeof hashes.rows_archive_uncompressed_sha256 === 'string'
    && expected.rowsUncompressedSha256
    && hashes.rows_archive_uncompressed_sha256 !== expected.rowsUncompressedSha256
  ) {
    throw new PaidArmRefusal(
      `--collection-receipt rows_archive_uncompressed_sha256 mismatch: receipt has ${hashes.rows_archive_uncompressed_sha256}, assembled rows have ${expected.rowsUncompressedSha256}`,
    );
  }
  return {
    sourceTree: st,
    product: prod,
    finishedAt: typeof parsed.finished_at === 'string' ? parsed.finished_at : null,
  };
}

function readFlag(argv: readonly string[], name: string): string | null {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq !== undefined) {
    const val = eq.slice(name.length + 1);
    if (val.trim().length === 0) {
      throw new Error(`${name} requires a non-empty value`);
    }
    return val;
  }
  const idx = argv.indexOf(name);
  if (idx >= 0) {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--') || next.trim().length === 0) {
      throw new Error(`${name} requires a value`);
    }
    return next;
  }
  return null;
}

function parseBoundedInt(raw: string, flagName: string, min: number, max: number): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`invalid ${flagName} "${raw}": expected an integer between ${min} and ${max}`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`invalid ${flagName} "${raw}": expected an integer between ${min} and ${max}`);
  }
  return n;
}

export function parseCliArgs(argv: readonly string[]): MaxRrfAbCliOptions {
  const selftestOnly = argv.includes('--selftest');
  const keylessFlag = argv.includes('--keyless');
  const modeArg = readFlag(argv, '--mode');
  if (modeArg !== null && modeArg !== 'keyless' && modeArg !== 'stage0-smoke' && modeArg !== 'full') {
    throw new Error(`unknown --mode "${modeArg}". Allowed: keyless, stage0-smoke, full`);
  }
  if (keylessFlag && modeArg !== null && modeArg !== 'keyless') {
    throw new Error(`conflicting flags: --keyless cannot be combined with --mode ${modeArg}`);
  }
  const mode: MaxRrfAbCliOptions['mode'] = keylessFlag
    ? 'keyless'
    : modeArg ?? 'keyless';

  const simRaw = readFlag(argv, '--simulate-fault');
  const simulateFault = simRaw ? (simRaw as SelftestFaultId) : undefined;
  if (simulateFault && !SELFTEST_FAULT_IDS.includes(simulateFault)) {
    throw new Error(`unknown --simulate-fault "${simulateFault}". Allowed: ${SELFTEST_FAULT_IDS.join(', ')}`);
  }

  const outputDir = resolve(
    readFlag(argv, '--output')
      ?? (mode === 'keyless'
        ? DEFAULT_KEYLESS_OUTPUT_DIR
        : mode === 'stage0-smoke'
          ? DEFAULT_STAGE0_OUTPUT_DIR
          : DEFAULT_FULL_OUTPUT_DIR),
  );
  const lmeDatasetPath = readFlag(argv, '--lme-dataset');
  const lmePerStratumRaw = readFlag(argv, '--lme-per-stratum');
  const lmePerStratum = lmePerStratumRaw === 'all'
    ? null
    : lmePerStratumRaw !== null
      ? parseBoundedInt(lmePerStratumRaw, '--lme-per-stratum', 1, 10_000)
      : mode === 'stage0-smoke'
        ? DEFAULT_LME_PER_STRATUM_STAGE0
        : null;
  const blmWorldsRaw = readFlag(argv, '--blm-worlds');
  const blmWorlds = blmWorldsRaw !== null
    ? parseBoundedInt(blmWorldsRaw, '--blm-worlds', 0, 100)
    : mode === 'stage0-smoke'
      ? DEFAULT_BLM_WORLDS_STAGE0
      : mode === 'full'
        ? 24
        : 0;
  const blmSplitRaw = readFlag(argv, '--blm-split') ?? 'dev';
  if (blmSplitRaw !== 'dev' && blmSplitRaw !== 'sealed') {
    throw new Error(`unknown --blm-split "${blmSplitRaw}". Allowed: dev, sealed`);
  }
  const blmSplit: 'dev' | 'sealed' = blmSplitRaw;
  const seedRaw = readFlag(argv, '--seed');
  const seed = seedRaw !== null ? parseBoundedInt(seedRaw, '--seed', 0, 2_147_483_647) : DEFAULT_SEED;
  const fetchLimitRaw = readFlag(argv, '--fetch-limit');
  const fetchLimit = fetchLimitRaw !== null ? parseBoundedInt(fetchLimitRaw, '--fetch-limit', 1, 200) : DEFAULT_FETCH_LIMIT;
  const expansionsPath = readFlag(argv, '--expansions');
  const embedCacheDir = resolve(readFlag(argv, '--embed-cache-dir') ?? DEFAULT_EMBED_CACHE_DIR);
  const expansionModelExplicit = readFlag(argv, '--expansion-model');
  const expansionModel = expansionModelExplicit ?? MAX_RRF_AB_DEFAULT_EXPANSION_MODEL;
  const handoffOutPath = readFlag(argv, '--handoff-out');
  const privateReceiptOutPath = readFlag(argv, '--private-receipt-out');
  const checkpointDirRaw = readFlag(argv, '--checkpoint-dir');
  const checkpointDir = checkpointDirRaw !== null ? resolve(checkpointDirRaw) : null;
  const maxNewUnitsRaw = readFlag(argv, '--max-new-units');
  const maxNewUnits = maxNewUnitsRaw !== null ? parseBoundedInt(maxNewUnitsRaw, '--max-new-units', 1, 10_000) : null;
  if (maxNewUnits !== null && checkpointDir === null) {
    throw new Error('--max-new-units requires --checkpoint-dir <path>');
  }
  const assembleFromCheckpoint = argv.includes('--assemble-from-checkpoint');
  const collectionReceiptPath = readFlag(argv, '--collection-receipt');
  if (assembleFromCheckpoint && checkpointDir === null) {
    throw new Error('--assemble-from-checkpoint requires --checkpoint-dir <path>');
  }
  if (assembleFromCheckpoint && mode === 'keyless') {
    throw new Error('--assemble-from-checkpoint requires --mode full or --mode stage0-smoke');
  }
  if (collectionReceiptPath !== null && !assembleFromCheckpoint) {
    throw new Error('--collection-receipt is only valid with --assemble-from-checkpoint');
  }

  return {
    mode,
    selftestOnly,
    simulateFault,
    outputDir,
    lmeDatasetPath,
    lmePerStratum,
    blmWorlds,
    blmSplit,
    seed,
    fetchLimit,
    expansionsPath,
    embedCacheDir,
    expansionModel,
    expansionModelExplicit: expansionModelExplicit !== null,
    handoffOutPath,
    privateReceiptOutPath,
    checkpointDir,
    maxNewUnits,
    assembleFromCheckpoint,
    collectionReceiptPath,
  };
}

export async function runMaxRrfAb(argv: readonly string[]): Promise<{
  exitCode: number;
  report?: MaxRrfAbReport;
  selftest?: SelftestResult;
  receiptPath?: string;
}> {
  const opts = parseCliArgs(argv);

  if (opts.selftestOnly) {
    const res = await runR152Selftest({ simulateFault: opts.simulateFault });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (opts.simulateFault) {
      return { exitCode: res.passed ? FAIL_CLOSED_EXIT_CODE : 1, selftest: res };
    }
    return { exitCode: res.passed ? 0 : FAIL_CLOSED_EXIT_CODE, selftest: res };
  }

  const startedAt = new Date().toISOString();
  const product = productIdentity('gbrain');
  let lockPath: string | null = null;
  let paidSession: ReturnType<typeof startPaidRun> | null = null;
  let paidClosed = false;
  let embedCache: EmbeddingCache | null = null;

  const particleEnvKey = ['PARTICLE', 'API', 'KEY'].join('_');
  const savedParticleKey = process.env[particleEnvKey];
  delete process.env[particleEnvKey];
  const offlineNoNetwork = opts.mode === 'keyless' || opts.assembleFromCheckpoint;
  const keylessBlankedKeys: Record<string, string | undefined> = {};
  if (offlineNoNetwork) {
    for (const prefix of ['VOYAGE', 'OPENAI', 'ANTHROPIC', 'GEMINI']) {
      const k = [prefix, 'API', 'KEY'].join('_');
      keylessBlankedKeys[k] = process.env[k];
      delete process.env[k];
    }
  }

  const closePaidOnce = (finish = false) => {
    if (!paidSession || paidClosed) return null;
    paidClosed = true;
    return paidSession.run.close(finish ? { finish: true } : {});
  };

  let assembleLedgerPath: string | null = null;
  let assembleRunId: string | null = null;

  try {
    let liveVoyageBaseUrl: string | undefined;
    if (opts.mode === 'keyless') {
      lockPath = acquireOutputLock(opts.outputDir, { pid: process.pid, started_at: startedAt, mode: 'keyless' });
      if (isProtectedExistingOutputDir(opts.outputDir, 'keyless')) {
        throw new PaidArmRefusal(`refusing to overwrite existing paid or non-max-rrf-ab-ci artifacts in ${opts.outputDir} from --keyless mode`);
      }
      assertSafeExternalOutputPaths(opts.outputDir, opts.privateReceiptOutPath, opts.handoffOutPath);
    } else if (opts.assembleFromCheckpoint) {
      assertExpansionModelAllowed(opts.expansionModel);
      const explicitRunId = readFlag(argv, '--budget-run-id');
      const budgetOpts = budgetOptionsFrom(argv);
      if (!explicitRunId || !budgetOpts.ledgerPath) {
        throw new PaidArmRefusal(
          '--assemble-from-checkpoint requires explicit --budget-run-id <id> and --budget-ledger <path> so paid rows never publish a zero-spend receipt',
        );
      }
      const resolvedLedger = resolve(budgetOpts.ledgerPath);
      if (!existsSync(resolvedLedger)) {
        throw new PaidArmRefusal(`--assemble-from-checkpoint ledger not found at ${resolvedLedger}`);
      }
      if (!opts.collectionReceiptPath) {
        throw new PaidArmRefusal(
          '--assemble-from-checkpoint requires --collection-receipt <path> to preserve collection execution provenance separately from reanalysis provenance',
        );
      }
      const resolvedCollectionReceipt = resolve(opts.collectionReceiptPath);
      if (!existsSync(resolvedCollectionReceipt)) {
        throw new PaidArmRefusal(`--collection-receipt not found at ${resolvedCollectionReceipt}`);
      }
      const precheck = summarizeFullBudgetRun(resolvedLedger, explicitRunId, null);
      assertLedgerCoversAssembledRun(precheck, { rerankerCallsSucceeded: 0, runId: explicitRunId, ledgerPath: resolvedLedger });
      assembleLedgerPath = resolvedLedger;
      assembleRunId = explicitRunId;
      lockPath = acquireOutputLock(opts.outputDir, { pid: process.pid, started_at: startedAt, mode: opts.mode, run_id: explicitRunId });
      if (isProtectedExistingOutputDir(opts.outputDir, opts.mode)) {
        throw new PaidArmRefusal(`refusing to overwrite existing artifacts in ${opts.outputDir}; choose a fresh --output directory`);
      }
      assertSafeExternalOutputPaths(opts.outputDir, opts.privateReceiptOutPath, opts.handoffOutPath);
    } else {
      assertExpansionModelAllowed(opts.expansionModel);
      liveVoyageBaseUrl = resolveLiveVoyageBaseUrl(process.env.VOYAGE_BASE_URL);
      const explicitRunId = readFlag(argv, '--budget-run-id');
      if (!explicitRunId) {
        throw new PaidArmRefusal(
          `${opts.mode} requires explicit --budget-run-id <id> alongside --paid-window <unit> --window-cap-usd <n>`,
        );
      }
      const budgetOpts = budgetOptionsFrom(argv);
      const win = requireRs1Window(argv, {
        what: 'max-rrf-ab',
        keyless: false,
        caps: () => ledgerCaps(budgetOpts.ledgerPath, explicitRunId),
      })!;
      if (opts.mode === 'stage0-smoke' && win.cap_usd > STAGE0_MAX_CAP_USD + 1e-9) {
        throw new WindowRefusal(
          `max-rrf-ab Stage-0 smoke enforces a hard cap <= ${STAGE0_MAX_CAP_USD} USD (got ${win.cap_usd})`,
        );
      }
      if (!process.env.VOYAGE_API_KEY?.trim()) {
        throw new PaidArmRefusal('VOYAGE_API_KEY is required for live max-rrf-ab embeddings & rerank-3-lite');
      }
      if (!opts.expansionsPath && !process.env.GEMINI_API_KEY?.trim()) {
        throw new PaidArmRefusal('GEMINI_API_KEY is required when generating frozen expansions (or pass --expansions <path>)');
      }
      lockPath = acquireOutputLock(opts.outputDir, { pid: process.pid, started_at: startedAt, mode: opts.mode, run_id: explicitRunId });
      if (isProtectedExistingOutputDir(opts.outputDir, opts.mode)) {
        throw new PaidArmRefusal(`refusing to overwrite existing artifacts in ${opts.outputDir}; choose a fresh --output directory`);
      }
      assertSafeExternalOutputPaths(opts.outputDir, opts.privateReceiptOutPath, opts.handoffOutPath);
    }

    const selftest = await runR152Selftest();
    if (!selftest.passed) {
      throw new RerankerFailOpenAbortError(
        'arm1_shipped_baseline',
        'selftest',
        'r152_selftest_failed',
        `R152 selftest failed: caught ${selftest.faults_caught}/${selftest.faults_total}`,
      );
    }
    const isolation = verifyKnobsHashIsolation({ fetchLimit: opts.fetchLimit });

    if (opts.mode !== 'keyless' && !opts.assembleFromCheckpoint) {
      const budgetOpts = budgetOptionsFrom(argv);
      paidSession = startPaidRun('max-rrf-ab', {
        ...budgetOpts,
        estimateUsd: opts.mode === 'stage0-smoke' ? 2.5 : 20,
      });
    }

    let bundle: CorpusBundle;
    let frozenExpansions: FrozenExpansionsFile;
    let expansionUsage = { inputTokens: 0, outputTokens: 0 };

    if (opts.mode === 'keyless') {
      const syn = buildKeylessSyntheticCorpus();
      bundle = syn.bundle;
      frozenExpansions = syn.frozenExpansions;
      configureGateway({
        embedding_model: MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
        embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
        env: { VOYAGE_API_KEY: 'keyless-hash-embed-no-provider-call' },
        base_urls: { voyage: 'http://127.0.0.1:1/keyless-blocked' },
      });
      __setEmbedTransportForTests((async (params: { values: string[] }) => ({
        embeddings: params.values.map(v => Array.from(deterministicKeylessEmbed(v))),
        values: params.values,
        warnings: [],
      })) as unknown as Parameters<typeof __setEmbedTransportForTests>[0]);
    } else {
      const bundles: CorpusBundle[] = [];
      if (opts.lmeDatasetPath) {
        bundles.push(loadLongMemEvalSBundle({
          datasetPath: opts.lmeDatasetPath,
          strata: LME_TARGET_STRATA,
          perStratum: opts.lmePerStratum,
          seed: opts.seed,
        }));
      }
      if (opts.blmWorlds > 0) {
        bundles.push(loadBitterLessonBundle({
          worldCount: opts.blmWorlds,
          split: opts.blmSplit,
          baseSeed: 1001,
        }));
      }
      if (bundles.length === 0) {
        throw new Error('live mode requires --lme-dataset <path> and/or --blm-worlds <n>');
      }
      bundle = mergeCorpusBundles(bundles);
      for (const corpus of bundle.corpora_included) {
        const count = bundle.questions.filter(q => q.corpus === corpus).length;
        if (count === 0) {
          throw new Error(`corpus ${corpus} yielded 0 eligible scored questions; refusing run before spending`);
        }
      }

      const ckptExpPath = opts.checkpointDir ? join(opts.checkpointDir, 'frozen-expansions.json') : null;
      if (opts.expansionsPath) {
        frozenExpansions = loadFrozenExpansionsFile(opts.expansionsPath, bundle.questions, {
          ...(opts.expansionModelExplicit ? { expectedModel: opts.expansionModel } : {}),
        });
      } else if (ckptExpPath && existsSync(ckptExpPath)) {
        frozenExpansions = loadFrozenExpansionsFile(ckptExpPath, bundle.questions, {
          expectedModel: opts.expansionModel,
        });
        process.stderr.write(`[max-rrf-ab] loaded frozen expansions from checkpoint ${ckptExpPath} (${frozenExpansions.count} questions)\n`);
      } else if (opts.assembleFromCheckpoint) {
        throw new Error(`--assemble-from-checkpoint requires existing frozen expansions at ${ckptExpPath ?? '(none)'} or --expansions <path>`);
      } else {
        const gen = await generateLiveFrozenExpansions(bundle.questions, {
          model: opts.expansionModel,
          ...(opts.checkpointDir ? { checkpointFile: join(opts.checkpointDir, 'expansions-partial.jsonl') } : {}),
          log: line => process.stderr.write(line + '\n'),
        });
        frozenExpansions = gen.file;
        expansionUsage = { inputTokens: gen.inputTokens, outputTokens: gen.outputTokens };
        if (ckptExpPath) {
          atomicWriteJson(ckptExpPath, frozenExpansions);
        } else {
          writeExclusiveText(
            join(opts.outputDir, 'frozen-expansions.json'),
            JSON.stringify(frozenExpansions, null, 2) + '\n',
          );
        }
      }

      if (opts.assembleFromCheckpoint) {
        configureGateway({
          embedding_model: MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
          embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
          reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
          env: { VOYAGE_API_KEY: 'offline-assemble-no-provider-call' },
          base_urls: { voyage: 'http://127.0.0.1:1/assemble-blocked' },
        });
      } else {
        configureGateway({
          embedding_model: MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
          embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
          reranker_model: MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
          env: {
            VOYAGE_API_KEY: process.env.VOYAGE_API_KEY,
          },
          ...(liveVoyageBaseUrl ? { base_urls: { voyage: liveVoyageBaseUrl } } : {}),
        });
        const resolvedEmbedModel = getEmbeddingModel();
        const resolvedEmbedDims = getEmbeddingDimensions();
        mkdirSync(opts.embedCacheDir, { recursive: true });
        const endpointNs = liveVoyageBaseUrl
          ? `@${sha256Text(liveVoyageBaseUrl).slice(0, 12)}`
          : '';
        const cacheKey = `${resolvedEmbedModel}@${resolvedEmbedDims}${endpointNs}`;
        const cachePath = join(opts.embedCacheDir, `embed-cache-${cacheKey.replace(/[^a-z0-9@-]/gi, '_')}.sqlite`);
        embedCache = new EmbeddingCache(cachePath, cacheKey);
        const realTransport = async (params: { values: string[] } & Record<string, unknown>) =>
          aiSdkEmbedMany(params as Parameters<typeof aiSdkEmbedMany>[0]);
        __setEmbedTransportForTests(
          makeCachingTransport(realTransport, embedCache) as unknown as Parameters<typeof __setEmbedTransportForTests>[0],
        );
        process.stderr.write(`[max-rrf-ab] embedding cache ready at ${cachePath} (${embedCache.size()} entries warm)\n`);
      }
    }

    const keylessRerankerFn = opts.mode === 'keyless' ? createKeylessRerankerFn() : undefined;
    let rowsByArm: Record<ExecutionArmId, PerQuestionArmRow[]>;
    let replayedByArm: Record<ExecutionArmId, Record<string, string[]>>;
    let appliedByArm: Record<ExecutionArmId, Record<string, boolean>>;
    let totalRerankSucceeded = 0;
    let totalRerankFallbacks = 0;

    if (opts.mode === 'keyless' && !opts.checkpointDir) {
      rowsByArm = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
      replayedByArm = {} as Record<ExecutionArmId, Record<string, string[]>>;
      appliedByArm = {} as Record<ExecutionArmId, Record<string, boolean>>;
      for (const armId of ALL_EXECUTION_ARMS) {
        process.stderr.write(`[max-rrf-ab] running ${armId} (${bundle.questions.length} questions)...\n`);
        const res = await runSingleArmIsolated(
          armId,
          bundle,
          frozenExpansions,
          isolation.cache_off_hashes[armId],
          {
            keyless: true,
            keylessRerankerFn,
            fetchLimit: opts.fetchLimit,
            log: line => process.stderr.write(line + '\n'),
          },
        );
        rowsByArm[armId] = res.rows;
        replayedByArm[armId] = res.replayedExpansions;
        appliedByArm[armId] = res.expansionApplied;
        totalRerankSucceeded += res.rerankCallsSucceeded;
        totalRerankFallbacks += res.rerankFallbacksObserved;
      }
    } else {
      process.stderr.write(
        `[max-rrf-ab] running ${ALL_EXECUTION_ARMS.length} snapshot-isolated arms across ${bundle.questions.length} questions ` +
        `(${bundle.worlds.length} worlds + ${bundle.questions.filter(q => !q.world_id).length} haystack queries)...\n`,
      );
      const activeRunId = paidSession?.run.runId ?? assembleRunId ?? null;
      const execRes = await runBundleSnapshotIsolated(
        bundle,
        frozenExpansions,
        isolation,
        {
          keyless: opts.mode === 'keyless',
          keylessRerankerFn,
          fetchLimit: opts.fetchLimit,
          checkpointDir: opts.checkpointDir,
          maxNewUnits: opts.maxNewUnits,
          requireAllCached: opts.assembleFromCheckpoint,
          provenance: {
            gbrain_version: product.version ?? 'unknown',
            gbrain_pin: product.declared_pin ?? `gbrain@${product.version ?? 'unknown'}`,
            benchmark_version: BENCHMARK_VERSION,
            embedding_model: opts.mode === 'keyless' ? 'synthetic:keyless-hash' : MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
            embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
            reranker_model: opts.mode === 'keyless' ? 'synthetic:keyless-reranker' : MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
            budget_run_id: activeRunId,
          },
          log: line => process.stderr.write(line + '\n'),
        },
      );
      if (execRes.partial) {
        process.stderr.write(
          `[max-rrf-ab] CHECKPOINT_BATCH_PAUSE completed=${execRes.completedUnits}/${execRes.totalUnits} ` +
          `new_in_batch=${execRes.newUnitsProcessed}; relaunch with same --checkpoint-dir to continue\n`,
        );
        return { exitCode: CHECKPOINT_BATCH_EXIT_CODE, selftest };
      }
      rowsByArm = execRes.rowsByArm;
      replayedByArm = execRes.replayedByArm;
      appliedByArm = execRes.appliedByArm;
      totalRerankSucceeded = execRes.totalRerankSucceeded;
      totalRerankFallbacks = execRes.totalRerankFallbacks;
    }

    const qids = bundle.questions.map(q => q.question_id);
    const expansionParity = verifyFrozenExpansionReplay(replayedByArm, appliedByArm, frozenExpansions, qids);

    const overallSummaries = {} as Record<ExecutionArmId, ArmMetricSummary>;
    for (const armId of ALL_EXECUTION_ARMS) {
      overallSummaries[armId] = summarizeArmRows(armId, rowsByArm[armId]);
    }

    const byCorpusSummaries: Record<string, Record<ExecutionArmId, ArmMetricSummary>> = {};
    const byCorpusContrasts: Record<string, Record<ContrastId, FullContrastSummary>> = {};
    const byCorpusCounts: Record<string, number> = {};
    for (const corpus of bundle.corpora_included) {
      const subRowsByArm = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
      const subSummaries = {} as Record<ExecutionArmId, ArmMetricSummary>;
      for (const armId of ALL_EXECUTION_ARMS) {
        subRowsByArm[armId] = rowsByArm[armId].filter(r => r.corpus === corpus);
        subSummaries[armId] = summarizeArmRows(armId, subRowsByArm[armId]);
      }
      byCorpusCounts[corpus] = subRowsByArm.arm1_shipped_baseline.length;
      byCorpusSummaries[corpus] = subSummaries;
      byCorpusContrasts[corpus] = computeContrastSuite(subRowsByArm, opts.seed);
    }

    const strataNames = [...new Set(bundle.questions.map(q => q.stratum))].sort();
    const byStratumSummaries: Record<string, Record<ExecutionArmId, ArmMetricSummary>> = {};
    const byStratumContrasts: Record<string, Record<ContrastId, FullContrastSummary>> = {};
    const byStratumCounts: Record<string, number> = {};
    for (const stratum of strataNames) {
      const subRowsByArm = {} as Record<ExecutionArmId, PerQuestionArmRow[]>;
      const subSummaries = {} as Record<ExecutionArmId, ArmMetricSummary>;
      for (const armId of ALL_EXECUTION_ARMS) {
        subRowsByArm[armId] = rowsByArm[armId].filter(r => r.stratum === stratum);
        subSummaries[armId] = summarizeArmRows(armId, subRowsByArm[armId]);
      }
      byStratumCounts[stratum] = subSummaries.arm1_shipped_baseline.n_scored;
      byStratumSummaries[stratum] = subSummaries;
      byStratumContrasts[stratum] = computeContrastSuite(subRowsByArm, opts.seed);
    }

    const contrastsOverall = computeContrastSuite(rowsByArm, opts.seed);
    const aaNoiseFloor = computeAaNoiseFloor(rowsByArm.arm1_shipped_baseline, rowsByArm.arm1_aa_replicate);
    const activation = computeActivationReport(rowsByArm);

    const ceilingByCorpus: MaxRrfAbReport['gates']['r139_baseline_ceiling_by_corpus'] = {};
    for (const [corpus, sums] of Object.entries(byCorpusSummaries)) {
      const b = sums.arm1_shipped_baseline;
      ceilingByCorpus[corpus] = {
        recall_all_at_5: b.recall_all_at_5,
        recall_all_at_10: b.recall_all_at_10,
        ndcg_at_10: b.ndcg_at_10,
        mrr: b.mrr,
        under_75_recall_all_at_5: b.recall_all_at_5 < 0.75,
      };
    }

    const expectedRerankArms = ALL_EXECUTION_ARMS.filter(a => ARM_SPECS[a].rerank).length;
    const expectedRerankCalls = bundle.questions.length * expectedRerankArms;
    const failedIntegrityGates: string[] = [];
    if (!selftest.passed) failedIntegrityGates.push('r152_selftest');
    if (totalRerankFallbacks > 0) failedIntegrityGates.push('zero_silent_reranker_fallbacks');
    if (totalRerankSucceeded !== expectedRerankCalls) failedIntegrityGates.push('reranker_call_count_mismatch');
    if (!isolation.verified) failedIntegrityGates.push('knobs_hash_isolation');
    if (!expansionParity.verified) failedIntegrityGates.push('frozen_expansion_parity');
    if (opts.mode === 'keyless' && !aaNoiseFloor.exact_zero_delta) failedIntegrityGates.push('r152_aa_determinism');

    const aaTop10Mismatch = round6(1 - aaNoiseFloor.exact_top10_match_rate);
    const r139TreatmentActivationAboveAa =
      activation.pairwise_top10_divergence.arm2_vs_arm1 > aaTop10Mismatch
      && activation.pairwise_top10_divergence.arm2_vs_arm4 > aaTop10Mismatch;
    const r139ActivationPassed =
      activation.pairwise_top10_divergence.arm2_vs_arm1 >= 0.5
      && activation.pairwise_top10_divergence.arm2_vs_arm4 >= 0.5
      && r139TreatmentActivationAboveAa;
    const r139CeilingOverallUnder75 = overallSummaries.arm1_shipped_baseline.recall_all_at_5 < 0.75;
    const corpusCeilingEntries = Object.entries(ceilingByCorpus);
    const r139AllCorporaUnder75 =
      corpusCeilingEntries.length > 0 && corpusCeilingEntries.every(([, c]) => c.under_75_recall_all_at_5);
    const r139AnyCorpusUnder75 = corpusCeilingEntries.some(([, c]) => c.under_75_recall_all_at_5);
    const nearCeilingCorpora = corpusCeilingEntries
      .filter(([, c]) => !c.under_75_recall_all_at_5)
      .map(([name, c]) => `${name} (${fmtPct(c.recall_all_at_5)} recall_all@5)`);
    const headroomCorpora = corpusCeilingEntries
      .filter(([, c]) => c.under_75_recall_all_at_5)
      .map(([name, c]) => `${name} (${fmtPct(c.recall_all_at_5)} recall_all@5)`);
    const headroomNote =
      nearCeilingCorpora.length > 0
        ? headroomCorpora.length > 0
          ? `${headroomCorpora.join(', ')} has strong headroom (<75%), whereas ${nearCeilingCorpora.join(', ')} sits near ceiling; weight Phase 2 recall-lift power on headroom corpora and treat near-ceiling slices as non-inferiority / reranker-ablation checks`
          : `all sampled corpora sit above 75% baseline ceiling (${nearCeilingCorpora.join(', ')})`
        : null;
    const stage0Verdict = evaluateStage0Verdict({
      failedIntegrityGates,
      r139ActivationPassed,
      r139AnyCorpusUnder75,
      r139AllCorporaUnder75,
    });
    const stage0Go = stage0Verdict === 'GO_FULL_CONFIRMATION' || stage0Verdict === 'GO_WITH_HEADROOM_NOTE';
    const integrityPassed = failedIntegrityGates.length === 0;
    const isStage0 = opts.mode === 'stage0-smoke';
    const isFull = opts.mode === 'full';
    const blmClusters = byCorpusContrasts['bitter-lesson']?.arm2_vs_arm1.recall_all_at_5.n_clusters ?? 0;
    const manifestCheck = isRegisteredFullConfirmationManifest({
      mode: opts.mode,
      lmePerStratum: opts.lmePerStratum,
      corporaIncluded: bundle.corpora_included,
      byCorpusCounts,
      byStratumCounts,
      blmClusters,
      datasetDigests: bundle.dataset_digests,
    });
    const isCompleteFullConfirmation = manifestCheck.isComplete;
    const runPassed = isStage0 ? stage0Go : integrityPassed;
    const countedDecisions = isCompleteFullConfirmation
      ? computeCountedDecisions({ contrasts_by_corpus: byCorpusContrasts, contrasts_overall: contrastsOverall })
      : undefined;

    const allRows = ALL_EXECUTION_ARMS.flatMap(armId => rowsByArm[armId]);
    const finishedAt = new Date().toISOString();
    let rowsArchive: MaxRrfAbReport['rows_archive'];
    let inlineRows: PerQuestionArmRow[] = allRows;
    if (allRows.length > 500) {
      const rowsRelPath = 'records/rows.json.gz';
      const rowsJson = JSON.stringify(allRows) + '\n';
      const rowsGz = gzipSync(Buffer.from(rowsJson, 'utf8'));
      const rowsAbsPath = join(opts.outputDir, rowsRelPath);
      mkdirSync(dirname(rowsAbsPath), { recursive: true });
      const tmpGz = `${rowsAbsPath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpGz, rowsGz);
      renameSync(tmpGz, rowsAbsPath);
      rowsArchive = {
        path: rowsRelPath,
        count: allRows.length,
        uncompressed_sha256: sha256Text(rowsJson),
        gzip_sha256: createHash('sha256').update(rowsGz).digest('hex'),
      };
      inlineRows = [];
    }

    const report: MaxRrfAbReport = {
      schema_version: MAX_RRF_AB_REPORT_SCHEMA,
      mode: opts.mode,
      uncounted_stage0_smoke: isStage0,
      publishable: isCompleteFullConfirmation && integrityPassed,
      r112_notice: isStage0
        ? 'Uncounted Stage-0 smoke calibration (R112 / R139). Gates fail-closed reranker integrity, knobsHash cache isolation, frozen expansion replay, A/A noise floor, activation, and baseline headroom; not a published headline product claim.'
        : opts.mode === 'keyless'
          ? 'Keyless CI synthetic plumbing run (R152). Proves harness invariants, selftest fault catching, and A/A determinism only; synthetic embeddings never represent live model quality.'
          : isCompleteFullConfirmation
            ? `Counted Phase 2 4-arm paired confirmation across Bitter Lesson (${blmClusters} worlds, df=${Math.max(0, blmClusters - 1)}) and LongMemEval-S (${byCorpusCounts['longmemeval-s'] ?? 0} questions: multi-session + temporal-reasoning) on pinned gbrain v${product.version ?? 'unknown'}.`
            : `Partial full-mode diagnostic run (corpora=${bundle.corpora_included.join('+')}, blm_worlds=${blmClusters}, scored=${bundle.questions.length}) on pinned gbrain v${product.version ?? 'unknown'}; incomplete corpus manifest is not publishable as counted confirmation.`,
      generated_at: finishedAt,
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? `gbrain@${product.version ?? 'unknown'}`,
      fetch_limit: opts.fetchLimit,
      models: {
        embedding: opts.mode === 'keyless' ? 'synthetic:keyless-hash' : MAX_RRF_AB_DEFAULT_EMBEDDING_MODEL,
        embedding_dimensions: MAX_RRF_AB_DEFAULT_EMBEDDING_DIMS,
        reranker: opts.mode === 'keyless' ? 'synthetic:keyless-reranker' : MAX_RRF_AB_DEFAULT_RERANKER_MODEL,
        expansion_frozen: frozenExpansions.model,
        llm_readers: [],
        llm_judges: [],
      },
      corpora_included: bundle.corpora_included,
      dataset_digests: bundle.dataset_digests,
      session_id_policy: bundle.session_id_policy,
      counts: {
        total_scored_questions: bundle.questions.length,
        excluded_abstentions: bundle.excluded_abstentions.length,
        by_corpus: byCorpusCounts,
        by_stratum: byStratumCounts,
      },
      invariants: {
        r152_selftest: selftest,
        knobs_hash_isolation: isolation,
        frozen_expansion_parity: expansionParity,
        reranker_calls_succeeded: totalRerankSucceeded,
        reranker_fallbacks_observed: totalRerankFallbacks,
        aa_noise_floor: aaNoiseFloor,
        activation,
      },
      gates: {
        r152_selftest_passed: selftest.passed,
        zero_silent_reranker_fallbacks: totalRerankFallbacks === 0,
        knobs_hash_isolation_verified: isolation.verified,
        frozen_expansion_parity_verified: expansionParity.verified,
        aa_noise_floor_zero: aaNoiseFloor.exact_zero_delta,
        r139_activation_passed: r139ActivationPassed,
        r139_treatment_activation_above_aa: r139TreatmentActivationAboveAa,
        r139_baseline_ceiling_overall_under_75: r139CeilingOverallUnder75,
        r139_all_corpora_under_75: r139AllCorporaUnder75,
        r139_any_corpus_under_75: r139AnyCorpusUnder75,
        r139_baseline_ceiling_by_corpus: ceilingByCorpus,
        stage0_verdict: stage0Verdict,
        headroom_note: headroomNote,
        failed_integrity_gates: failedIntegrityGates,
      },
      arm_summaries_overall: overallSummaries,
      arm_summaries_by_corpus: byCorpusSummaries,
      arm_summaries_by_stratum: byStratumSummaries,
      contrasts_overall: contrastsOverall,
      contrasts_by_corpus: byCorpusContrasts,
      contrasts_by_stratum: byStratumContrasts,
      ...(countedDecisions ? { counted_decisions: countedDecisions } : {}),
      ...(rowsArchive ? { rows_archive: rowsArchive } : {}),
      rows: inlineRows,
    };

    if (opts.mode !== 'keyless' && opts.checkpointDir && !existsSync(join(opts.outputDir, 'frozen-expansions.json'))) {
      writeExclusiveText(
        join(opts.outputDir, 'frozen-expansions.json'),
        JSON.stringify(frozenExpansions, null, 2) + '\n',
      );
    }

    const reportPath = join(opts.outputDir, 'report.json');
    const reportSha256 = atomicWriteJson(reportPath, report);
    const summaryMd = renderSummaryMarkdown(report, reportSha256);
    atomicWriteText(join(opts.outputDir, 'summary.md'), summaryMd);

    const participantSummary = closePaidOnce(true);
    let paidSummary: RunSummary | null = participantSummary;
    let receiptStartedAt = startedAt;
    let receiptFinishedAt = finishedAt;
    let collectionProvenance: VerifiedCollectionProvenance | null = null;
    if (participantSummary) {
      const full = summarizeFullBudgetRun(participantSummary.ledger_path, participantSummary.run_id, participantSummary);
      paidSummary = full.summary;
      if (full.startedAt) receiptStartedAt = full.startedAt;
      if (full.finishedAt) receiptFinishedAt = full.finishedAt;
    } else if (opts.assembleFromCheckpoint && assembleLedgerPath && assembleRunId && opts.collectionReceiptPath) {
      const full = summarizeFullBudgetRun(assembleLedgerPath, assembleRunId, null);
      assertLedgerCoversAssembledRun(full, {
        rerankerCallsSucceeded: totalRerankSucceeded,
        runId: assembleRunId,
        ledgerPath: assembleLedgerPath,
      });
      collectionProvenance = verifyCollectionReceiptForAssembly(opts.collectionReceiptPath, {
        productDeclaredSha: product.declared_sha ?? null,
        expansionsSha256: frozenExpansions.expansions_sha256,
        datasetDigestsSha256: sha256Json(bundle.dataset_digests),
        nScored: bundle.questions.length,
        rerankerCallsSucceeded: totalRerankSucceeded,
        rowsUncompressedSha256: rowsArchive?.uncompressed_sha256,
      });
      paidSummary = full.summary;
      if (full.startedAt) receiptStartedAt = full.startedAt;
      if (full.finishedAt) receiptFinishedAt = full.finishedAt;
      else if (collectionProvenance.finishedAt) receiptFinishedAt = collectionProvenance.finishedAt;
    }
    if (opts.mode !== 'keyless' && !paidSummary) {
      throw new PaidArmRefusal(`${opts.mode} mode cannot emit a receipt without a verified budget-ledger run summary`);
    }
    const spendFields = paidSummary
      ? {
          cost: receiptCost(paidSummary),
          delivered_tokens: {
            tokens: paidSummary.input_tokens + paidSummary.output_tokens,
            basis: 'budget ledger total tokens (input + output) across embeddings, rerank-3-lite, and frozen expansions',
          },
        }
      : noModelSpend('keyless deterministic hash-embed + lexical reranker; zero provider requests');

    const reanalysisMeta = collectionProvenance
      ? {
          assembled_from_checkpoint: true,
          assembled_at: finishedAt,
          collection_git_head: collectionProvenance.sourceTree.git_head,
          collection_source_tree_sha256: collectionProvenance.sourceTree.sha256,
          collection_finished_at: receiptFinishedAt,
          analysis_source_tree: sourceTreeIdentity(),
          note: 'Rows and rerank calls were collected at execution.source_tree (collection_git_head); report, decisions, and archive were re-assembled offline from verified v2 checkpoints and the closed budget ledger at analysis_source_tree.',
        }
      : undefined;

    const receipt: Receipt = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: opts.mode === 'keyless' ? 'max-rrf-ab-ci' : 'max-rrf-ab',
      run_status: 'completed',
      verdict: runPassed ? 'pass' : 'fail',
      n_total: bundle.questions.length,
      n_scored: bundle.questions.length,
      completion_rate: 1,
      errors: [],
      publishable: isCompleteFullConfirmation && integrityPassed,
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? `gbrain@${product.version ?? 'unknown'}`,
      resolved_config: {
        mode: opts.mode,
        uncounted_stage0_smoke: isStage0,
        fetch_limit: opts.fetchLimit,
        arms: ARM_SPECS,
        knobs_hash_cache_on: isolation.cache_on_hashes,
        knobs_hash_cache_off: isolation.cache_off_hashes,
        models: report.models,
      },
      hashes: {
        report_sha256: reportSha256,
        ...(rowsArchive ? { rows_archive_gzip_sha256: rowsArchive.gzip_sha256, rows_archive_uncompressed_sha256: rowsArchive.uncompressed_sha256 } : {}),
        expansions_sha256: frozenExpansions.expansions_sha256,
        dataset_digests_sha256: sha256Json(bundle.dataset_digests),
      },
      ...spendFields,
      latency_ms: {
        p50: overallSummaries.arm2_max_rrf_rerank.p50_latency_ms,
        p95: Math.max(overallSummaries.arm2_max_rrf_rerank.p50_latency_ms, overallSummaries.arm2_max_rrf_rerank.p95_latency_ms),
        n: bundle.questions.length,
        basis: 'arm2_max_rrf_rerank per-query hybridSearch wall latency',
      },
      started_at: receiptStartedAt,
      finished_at: receiptFinishedAt,
      ...(collectionProvenance
        ? { execution: { source_tree: collectionProvenance.sourceTree, product: collectionProvenance.product } }
        : {}),
      data: {
        mode: opts.mode,
        uncounted_stage0_smoke: isStage0,
        stage0_verdict: stage0Verdict,
        r152_selftest_passed: selftest.passed,
        r152_selftest_faults_caught: selftest.faults_caught,
        reranker_calls_succeeded: totalRerankSucceeded,
        reranker_fallbacks_observed: totalRerankFallbacks,
        knobs_hash_isolation_verified: isolation.verified,
        frozen_expansion_parity_verified: expansionParity.verified,
        aa_noise_floor_zero: aaNoiseFloor.exact_zero_delta,
        aa_abs_delta_recall_all_at_5: aaNoiseFloor.abs_delta_recall_all_at_5,
        activation_top10_rate: activation.any_top10_rank_divergence_rate,
        arm1_recall_all_at_5: overallSummaries.arm1_shipped_baseline.recall_all_at_5,
        arm2_recall_all_at_5: overallSummaries.arm2_max_rrf_rerank.recall_all_at_5,
        arm3_recall_all_at_5: overallSummaries.arm3_max_rrf_no_rerank.recall_all_at_5,
        arm4_recall_all_at_5: overallSummaries.arm4_legacy_sum_rerank.recall_all_at_5,
        report_sha256: reportSha256,
        ...(reanalysisMeta ? { reanalysis: reanalysisMeta } : {}),
      },
    };

    const receiptPath = join(opts.outputDir, 'receipt.json');
    writeReceipt(receiptPath, receipt);
    const rawReceiptBytes = readFileSync(receiptPath, 'utf8');
    const rawReceiptSha256 = sha256Text(rawReceiptBytes);

    if (opts.privateReceiptOutPath) {
      writeExclusiveText(resolve(opts.privateReceiptOutPath), rawReceiptBytes);
    }

    const upgradedReceipt = JSON.parse(rawReceiptBytes) as Record<string, unknown>;
    const { cost: _omittedCost, ...publicBase } = upgradedReceipt;
    const publicReceipt = {
      ...publicBase,
      hashes: {
        ...((upgradedReceipt.hashes as Record<string, unknown> | undefined) ?? {}),
        raw_receipt_sha256: rawReceiptSha256,
      },
      usage_tokens: {
        input_tokens: paidSummary ? paidSummary.input_tokens : expansionUsage.inputTokens,
        output_tokens: paidSummary ? paidSummary.output_tokens : expansionUsage.outputTokens,
      },
      public_redaction_note:
        'Spend totals, cap fields, and local ledger paths from the raw receipt are omitted for public repository hygiene (R79); the unredacted receipt is archived privately with matching raw_receipt_sha256.',
    };
    const publicReceiptSha256 = atomicWriteJson(join(opts.outputDir, 'receipt-public.json'), publicReceipt);

    if (isStage0) {
      const handoff: Stage0HandoffPayload = {
        schema_version: MAX_RRF_AB_STAGE0_HANDOFF_SCHEMA,
        issue: 'GST-5403',
        parent_issue: 'GST-5397',
        uncounted_stage0_smoke: true,
        publishable: false,
        r112_notice: report.r112_notice,
        generated_at: finishedAt,
        gbrain_version: report.gbrain_version,
        gbrain_pin: report.gbrain_pin,
        report_sha256: reportSha256,
        public_receipt_sha256: publicReceiptSha256,
        raw_receipt_sha256: rawReceiptSha256,
        expansions_sha256: frozenExpansions.expansions_sha256,
        dataset_digests: report.dataset_digests,
        models: report.models,
        counts: report.counts,
        verdict: report.gates.stage0_verdict,
        gates: report.gates,
        invariants: {
          r152_selftest_faults_caught: selftest.faults_caught,
          r152_selftest_faults_total: selftest.faults_total,
          reranker_calls_succeeded: totalRerankSucceeded,
          reranker_fallbacks_observed: totalRerankFallbacks,
          knobs_hash_cache_on: isolation.cache_on_hashes,
          knobs_hash_cache_off: isolation.cache_off_hashes,
          aa_noise_floor: aaNoiseFloor,
          activation,
        },
        arm_summaries_overall: overallSummaries,
        arm_summaries_by_corpus: byCorpusSummaries,
        contrasts_overall: contrastsOverall,
        contrasts_by_corpus: byCorpusContrasts,
      };
      atomicWriteJson(join(opts.outputDir, 'stage0-handoff.json'), handoff);
      if (opts.handoffOutPath) {
        writeExclusiveText(resolve(opts.handoffOutPath), JSON.stringify(handoff, null, 2) + '\n');
      }
    } else if (isCompleteFullConfirmation && countedDecisions) {
      const handoff: CountedHandoffPayload = {
        schema_version: MAX_RRF_AB_COUNTED_HANDOFF_SCHEMA,
        issue: 'GST-5554',
        parent_issue: 'GST-5397',
        downstream_target: 'GBRA-108',
        counted: true,
        publishable: integrityPassed,
        generated_at: finishedAt,
        gbrain_version: report.gbrain_version,
        gbrain_pin: report.gbrain_pin,
        report_sha256: reportSha256,
        public_receipt_sha256: publicReceiptSha256,
        raw_receipt_sha256: rawReceiptSha256,
        expansions_sha256: frozenExpansions.expansions_sha256,
        dataset_digests: report.dataset_digests,
        models: report.models,
        counts: report.counts,
        decisions: countedDecisions,
        gates: report.gates,
        invariants: {
          r152_selftest_faults_caught: selftest.faults_caught,
          r152_selftest_faults_total: selftest.faults_total,
          reranker_calls_succeeded: totalRerankSucceeded,
          reranker_fallbacks_observed: totalRerankFallbacks,
          knobs_hash_cache_on: isolation.cache_on_hashes,
          knobs_hash_cache_off: isolation.cache_off_hashes,
          aa_noise_floor: aaNoiseFloor,
          activation,
        },
        arm_summaries_overall: overallSummaries,
        arm_summaries_by_corpus: byCorpusSummaries,
        arm_summaries_by_stratum: byStratumSummaries,
        contrasts_overall: contrastsOverall,
        contrasts_by_corpus: byCorpusContrasts,
        contrasts_by_stratum: byStratumContrasts,
      };
      atomicWriteJson(join(opts.outputDir, 'counted-handoff.json'), handoff);
      if (opts.handoffOutPath) {
        writeExclusiveText(resolve(opts.handoffOutPath), JSON.stringify(handoff, null, 2) + '\n');
      }
    }

    process.stderr.write(
      `[max-rrf-ab] DONE mode=${opts.mode} passed=${runPassed} ` +
      `arm1=${fmtPct(overallSummaries.arm1_shipped_baseline.recall_all_at_5)} ` +
      `arm2=${fmtPct(overallSummaries.arm2_max_rrf_rerank.recall_all_at_5)} ` +
      `arm3=${fmtPct(overallSummaries.arm3_max_rrf_no_rerank.recall_all_at_5)} ` +
      `arm4=${fmtPct(overallSummaries.arm4_legacy_sum_rerank.recall_all_at_5)} ` +
      `fallbacks=${totalRerankFallbacks} aa_delta=${aaNoiseFloor.abs_delta_recall_all_at_5}\n`,
    );

    return {
      exitCode: runPassed ? 0 : FAIL_CLOSED_EXIT_CODE,
      report,
      selftest,
      receiptPath,
    };
  } finally {
    try { embedCache?.close(); } catch { /* ignore */ }
    __setEmbedTransportForTests(null);
    resetGateway();
    try { paidSession?.guard.uninstall(); } catch { /* ignore */ }
    try { closePaidOnce(); } catch { /* ignore */ }
    releaseOutputLock(lockPath);
    if (savedParticleKey === undefined) delete process.env[particleEnvKey];
    else process.env[particleEnvKey] = savedParticleKey;
    for (const [k, v] of Object.entries(keylessBlankedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

if (import.meta.main) {
  runMaxRrfAb(process.argv.slice(2))
    .then(res => {
      process.exit(res.exitCode);
    })
    .catch(err => {
      if (
        err instanceof RerankerFailOpenAbortError
        || err instanceof CacheIsolationAbortError
        || err instanceof ExpansionParityAbortError
      ) {
        process.stderr.write(`[max-rrf-ab] ABORT ${err.message}\n`);
        process.exit(err.exitCode);
      }
      if (err instanceof PaidArmRefusal || err instanceof WindowRefusal || err instanceof BudgetExceededError) {
        process.stderr.write(`[max-rrf-ab] REFUSED: ${sanitizeErrorMessage(err.message)}\n`);
        process.exit(2);
      }
      process.stderr.write(`[max-rrf-ab] ERROR: ${sanitizeErrorMessage(err instanceof Error ? err.stack ?? err.message : String(err))}\n`);
      process.exit(1);
    });
}

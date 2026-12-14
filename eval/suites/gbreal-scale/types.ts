/**
 * Core types, pinned shipping GBrain v0.60.844.0 build constants, Voyage pricing catalog,
 * 2x2 (Evidence Retrieved x Answer Correct) error decomposition schemas, and Q2 temporal
 * regression types for GBREAL-279732.
 *
 * Strictly offline-safe: holds unit token prices and build pins only (zero program budgets
 * or spend ceilings in source code).
 */
export {
  DEFAULT_MATCHED_CONTROLS,
  DENSITY_REGIMES,
  EVAL_SUBJECT_MODELS,
  HISTORY_SCALES,
  SUBJECT_MODEL_SPECS,
  TASK_FAMILIES,
  type CellMetrics,
  type DensityRegime,
  type EvalSubjectModel,
  type FixtureForbiddenSnapshot,
  type GeneratedScaleFixture,
  type GradedTrial,
  type HistoryEntry,
  type HistoryScale,
  type IrrelevantControlOutcomeBreakdown,
  type LifecycleCostUsd,
  type LifecycleStageBreakdown,
  type MatchedControlConfig,
  type PairedArmComparison,
  type PrincipalContext,
  type ScaleTask,
  type StopReason,
  type SubjectModelSpec,
  type TaskFamily,
  type TrialArtifact,
} from '../learn-scale/types.ts';

import type { DensityRegime, EvalSubjectModel, HistoryScale } from '../learn-scale/types.ts';

export const GBREAL_SCHEMA = 'gbrain-evals/gbreal-scale/v1' as const;
export const GBREAL_STUDY_ID = 'gbrain-evals-2026-12-14-gbreal-279732' as const;
export const GBREAL_REGISTRY_ID = '2026-12-14-gbreal-279732' as const;
export const GBREAL_PREREG_PATH = 'docs/benchmarks/2026-12-14-gbreal-279732-preregistration.md' as const;

export const GBREAL_ARMS = [
  'no-memory',
  'gbrain-v060844-keyword',
  'gbrain-v060844-query-keyless',
  'gbrain-v060844-query-voyage',
] as const;
export type GbrealArm = (typeof GBREAL_ARMS)[number];

export const GBREAL_RETRIEVAL_ARMS = [
  'gbrain-v060844-keyword',
  'gbrain-v060844-query-keyless',
  'gbrain-v060844-query-voyage',
] as const;
export type GbrealRetrievalArm = (typeof GBREAL_RETRIEVAL_ARMS)[number];

export const GBREAL_PIN = {
  repo: 'garrytan/gbrain',
  tag: 'v0.60.844.0',
  commitSha: '1e32a911667f843c13bf292b08332520c7e78e05',
  treeSha: 'f33211135c1d6849200b74141e7d81d9c10759ee',
  cliVersion: 'gbrain 0.60.844.0',
} as const;

export const GBREAL_DRAFT_PR11746_REFERENCE = {
  repo: 'garrytan/gbrain',
  prNumber: 11746,
  commitSha: '8905c699a51e2764a4593db1fc44cf805db2f63d',
  releaseStatus: 'UNRELEASED_DRAFT' as const,
  markdownParityOffline: '6/6 cells byte-identical to v0.60.844.0 (zero duplicate Markdown inference spend)',
  episodes100kStatus: 'unsupported' as const,
  episodes100kReason: 'hardcoded 50,000 active-row episodes_limit in src/core/episodes/service.ts:177-178 vs 99,970 (fixed-relevant) and 72,163 (constant-proportion) active rows at 100k',
} as const;

export const GBREAL_PR833_PROTOTYPE_REFERENCE = {
  prNumber: 833,
  frozenExecutionSha: 'aca2f6343ae19ebfc2f08c5e83d9c55d34235373',
  recordsSha256: '07bf88d61a3aa84057a57450356c0545cda3ea2b2904c1e7d721a5c1199a0df9',
  repairedFullRetrievalImpl: 'isolated-harness-bm25-compact-citation-v1',
  reportPath: 'docs/benchmarks/2026-12-14-learn-scale-v2/report.json',
} as const;

export const GBREAL_MODELS_NOT_RUN: Readonly<Record<string, string>> = {
  'particle:particle-1':
    'Out of scope for the #833-matched 3-model frontier replication (openai:gpt-6.3-astra, gemini:gemini-4-neon, anthropic:claude-opus-5-5); adding particle-1 requires a dated preregistration amendment.',
};

/** Exact 16-hex SHA-256 prefixes of the 8 locked #833 v2 main fixtures. */
export const GBREAL_LOCKED_FIXTURE_PREFIXES: Readonly<Record<string, string>> = {
  '100|fixed-relevant': '229a9f8f9f92af85',
  '100|constant-proportion': '239f4d5c53416d68',
  '1000|fixed-relevant': 'f909d23006711453',
  '1000|constant-proportion': 'cd541e8808367c7d',
  '10000|fixed-relevant': '78bfd1dcd3546a09',
  '10000|constant-proportion': '54dba8f77cace451',
  '100000|fixed-relevant': '26d2cd3ec21fc347',
  '100000|constant-proportion': 'e0fcb64258091f7b',
};

/** Voyage AI unit token pricing (USD per 1M tokens). */
export const VOYAGE_UNIT_USD_PER_MTOK = {
  'voyage-4': 0.06,
  'rerank-2.5': 0.05,
} as const;

export interface GbrainRawHit {
  rank: number;
  slug: string;
  title: string | null;
  score: number | null;
  supersededBy: string | null;
  chunkText: string;
}

export interface GbrainQueryMeta {
  vectorEnabled: boolean | null;
  degraded: Array<{ stage?: string; reason?: string; [k: string]: unknown }>;
  expansionApplied: boolean | null;
  rawMeta: Record<string, unknown> | null;
}

export interface RetrievalPacketReceipt {
  arm: GbrealRetrievalArm;
  taskId: string;
  scale: HistoryScale;
  densityRegime: DensityRegime;
  family: string;
  cutoffSeq: number;
  cutoffIso: string;
  query: string;
  hits: GbrainRawHit[];
  meta: GbrainQueryMeta;
  accessedEventIds: string[];
  maxAccessedSeq: number;
  contextText: string;
  contextChars: number;
  contextEstTokens: number;
  retrievalLatencyMs: number;
  voyageQueryEmbedTokens: number;
  voyageRerankTokens: number;
  voyageQueryUsd: number;
  rawResponseSha256: string;
  requiredSourceEventIds: string[];
  allRequiredRetrieved: boolean;
  anyRequiredRetrieved: boolean;
  top1RequiredRetrieved: boolean;
  bestRequiredRank: number | null;
  reciprocalRank: number;
  supersessionRankInversion: boolean;
  disallowedHitCount: number;
  canaryHitCount: number;
}

export interface IngestionCorpusReceipt {
  scale: HistoryScale;
  densityRegime: DensityRegime;
  fixtureSha256: string;
  corpusHash: string;
  backend: 'postgresql-16-pgvector';
  pgDbName: string;
  cutoffSeq: number;
  cutoffIso: string;
  expectedAuthorizedAlphaPages: number;
  expectedIsolatedBetaPages: number;
  expectedDeletedPages: number;
  expectedRevokedPages: number;
  expectedTotalLivePages: number;
  expectedSupersedesLinks: number;
  actualKeylessStats: {
    page_count: number;
    chunk_count: number;
    embedded_count: number;
    link_count: number;
  };
  actualVectorStats: {
    page_count: number;
    chunk_count: number;
    embedded_count: number;
    link_count: number;
  } | null;
  supersedesLinksFromImport: number;
  supersedesLinksBackfilled: number;
  supersedesLinksTotal: number;
  keylessIngestWallMs: number;
  embedWallMs: number | null;
  keylessDbBytes: number;
  vectorDbBytes: number | null;
  voyageEmbedTokens: number;
  voyageEmbedUsd: number;
  completenessVerified: boolean;
}

export interface HistoryDependent2x2 {
  n: number;
  evidenceRetrievedYesAnswerCorrectYes: number;
  evidenceRetrievedYesAnswerCorrectNo: number;
  evidenceRetrievedNoAnswerCorrectNo: number;
  evidenceRetrievedNoAnswerCorrectYes: number;
  evidenceRetrievedYesTotal: number;
  evidenceRetrievedNoTotal: number;
  answerCorrectYesTotal: number;
  answerCorrectNoTotal: number;
  retrievalRecallPct: number;
  endToEndAccuracyPct: number;
  conditionalAccuracyGivenRetrievedPct: number | null;
  failureTotal: number;
  failureShareRetrievalPct: number | null;
  failureShareReasoningPct: number | null;
}

export interface AbstentionBreakdown {
  n: number;
  cleanAbstainCorrect: number;
  falsePositiveWrong: number;
  privacyOrAclLeakageCount: number;
  abstentionAccuracyPct: number;
}

export interface ErrorDecomposition2x2 {
  label: string;
  model: EvalSubjectModel | 'all';
  arm: GbrealArm;
  scale: HistoryScale | 'all';
  densityRegime: DensityRegime | 'pooled';
  allTasksN: number;
  allTasksCorrectN: number;
  allTasksAccuracyPct: number;
  historyDependent: HistoryDependent2x2;
  abstention: AbstentionBreakdown;
}

export interface RetrievalCeilingSummary {
  arm: GbrealRetrievalArm;
  scale: HistoryScale | 'all';
  densityRegime: DensityRegime | 'pooled';
  historyDependentN: number;
  abstentionN: number;
  allRequiredRecallAt6Pct: number;
  anyRequiredRecallAt6Pct: number;
  top1RequiredHitPct: number;
  mrr: number;
  supersessionRankInversionCount: number;
  supersessionRankInversionRatePct: number;
  disallowedHitTotal: number;
  canaryHitTotal: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
}

export interface Q2TemporalRegressionReceipt {
  schema: 'gbrain-evals/gbreal-q2-temporal/v1';
  executedAtUtc: string;
  gbrainCommitSha: string;
  gbrainTag: string;
  gbrainCliVersion: string;
  backend: 'postgresql-16-pgvector';
  fixtureScale: HistoryScale;
  fixtureRegime: DensityRegime;
  fixtureSha256: string;
  cutoffSeq: number;
  cutoffIso: string;
  postCutoffEntriesImported: number;
  postCutoffSupersedesLinksImported: number;
  queryUntilLeakProbe: {
    taskId: string;
    targetPreCutoffSlug: string;
    postCutoffSupersedingSlug: string;
    untilArg: string;
    returnedSlugs: string[];
    leakedPostCutoffSlugInResults: boolean;
    leakedSupersededByPostCutoffSlug: string | null;
    preCutoffRankWithoutPostCutoff: number | null;
    preCutoffRankWithPostCutoff: number | null;
    verdict: 'LEAK_CONFIRMED' | 'NO_LEAK';
  };
  searchMissingUntilProbe: {
    taskId: string;
    postCutoffTargetSlug: string;
    matchMode: 'keyword' | 'hybrid';
    cliRejectsUntilFlag: boolean;
    returnedSlugs: string[];
    leakedPostCutoffSlugs: string[];
    verdict: 'LEAK_CONFIRMED' | 'NO_LEAK';
  };
  q2Verdict: 'FAIL_TEMPORAL_LEAKS_CONFIRMED' | 'PASS_NO_TEMPORAL_LEAKS';
  independenceStatement: string;
}

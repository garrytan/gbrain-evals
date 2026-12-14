/**
 * Core types, model unit-pricing catalog, and matched control definitions for the
 * 5-arm memory-scaling benchmark across 100 / 1k / 10k / 100k synthetic histories.
 *
 * Strictly offline-safe: holds unit token rates and per-call token bounds only
 * (zero program budgets or spend ceilings).
 */
import {
  GEMINI_NEON_MIN_OUTPUT_TOKENS,
  REASONING_MIN_OUTPUT_TOKENS,
} from '../../runner/model-defaults.ts';

export const LEARN_SCALE_SCHEMA = 'gbrain-evals/learn-scale/v1' as const;

export const FIXTURE_VERSIONS = ['v1', 'v2'] as const;
export type FixtureVersion = (typeof FIXTURE_VERSIONS)[number];
export const DEFAULT_FIXTURE_VERSION: FixtureVersion = 'v2';

export const HISTORY_SCALES = [100, 1_000, 10_000, 100_000] as const;
export type HistoryScale = (typeof HISTORY_SCALES)[number];

export const DENSITY_REGIMES = ['fixed-relevant', 'constant-proportion'] as const;
export type DensityRegime = (typeof DENSITY_REGIMES)[number];

export const WAVE_KINDS = ['pilot', 'main'] as const;
export type WaveKind = (typeof WAVE_KINDS)[number];

export type StopReason = 'stop' | 'length' | 'error' | null;

export const LEARN_SCALE_ARMS = [
  'no-memory',
  'notebook',
  'keyword',
  'compact-lessons-plus-evidence',
  'repaired-full-retrieval',
] as const;
export type LearnScaleArm = (typeof LEARN_SCALE_ARMS)[number];

export const EVAL_SUBJECT_MODELS = [
  'openai/gpt-6.3-astra',
  'google/gemini-4-neon',
  'anthropic/claude-opus-5-5',
] as const;
export type EvalSubjectModel = (typeof EVAL_SUBJECT_MODELS)[number];

/**
 * Primary roster models explicitly excluded from this fixed 3-model scale preregistration,
 * disclosed per CLAUDE.md Choose models policy.
 */
export const MODELS_NOT_RUN: Readonly<Record<string, string>> = {
  'particle:particle-1':
    'Out of scope for the fixed 3-model frontier scale comparison (openai/gpt-6.3-astra, google/gemini-4-neon, anthropic/claude-opus-5-5); this harness does not wire a particle: route in Phase 1. Adding particle-1 requires a dated preregistration amendment.',
};

export const TASK_FAMILIES = [
  'current_fact',
  'conflicting_lesson',
  'deleted_source',
  'revoked_access',
  'irrelevant_control',
  'procedural_transfer',
] as const;
export type TaskFamily = (typeof TASK_FAMILIES)[number];

export type ProviderFamily = 'openai' | 'google' | 'anthropic';

export interface SubjectModelSpec {
  id: EvalSubjectModel;
  provider: ProviderFamily;
  /** Standard-tier input price, USD per 1M tokens. */
  inputUsdPerMTok: number;
  /** Standard-tier output price (including reasoning tokens), USD per 1M tokens. */
  outputUsdPerMTok: number;
  /** Cached input read price, USD per 1M tokens. */
  cacheReadUsdPerMTok: number;
  /** Long-context pricing tier threshold and rates when applicable. */
  longContext?: {
    aboveInputTokens: number;
    inputUsdPerMTok: number;
    outputUsdPerMTok: number;
  };
  /** Matched per-trial maximum prompt input tokens across memory arms. */
  maxInputTokensMemoryArm: number;
  /** Matched per-trial maximum prompt input tokens for no-memory arm. */
  maxInputTokensNoMemoryArm: number;
  /** Explicit per-trial maximum output+reasoning token floor aligned with eval/runner/model-defaults.ts. */
  maxOutputTokens: number;
  /** Declared reasoning effort setting for bounded structured replies. */
  reasoningEffort: 'low' | 'medium';
  /** Context window size in tokens. */
  contextWindowTokens: number;
}

/**
 * Unit list prices matching eval/runner/budget-ledger.ts (checked 2026-12-11).
 * Output floors align directly with eval/runner/model-defaults.ts
 * (REASONING_MIN_OUTPUT_TOKENS = 20,480 for Opus 5.5 and Astra 6.3 above the 16K silent-truncation
 * cliff; GEMINI_NEON_MIN_OUTPUT_TOKENS = 32,768 for Gemini 4 Neon) so reasoning tokens cannot
 * silently exhaust visible output budgets, while AtomicFailClosedLease reconciles every call
 * immediately to exact provider-reported usage.
 */
export const SUBJECT_MODEL_SPECS: Readonly<Record<EvalSubjectModel, SubjectModelSpec>> = {
  'openai/gpt-6.3-astra': {
    id: 'openai/gpt-6.3-astra',
    provider: 'openai',
    inputUsdPerMTok: 8.0,
    outputUsdPerMTok: 40.0,
    cacheReadUsdPerMTok: 0.4,
    longContext: {
      aboveInputTokens: 272_000,
      inputUsdPerMTok: 16.0,
      outputUsdPerMTok: 60.0,
    },
    maxInputTokensMemoryArm: 6_144,
    maxInputTokensNoMemoryArm: 1_024,
    maxOutputTokens: REASONING_MIN_OUTPUT_TOKENS,
    reasoningEffort: 'low',
    contextWindowTokens: 400_000,
  },
  'google/gemini-4-neon': {
    id: 'google/gemini-4-neon',
    provider: 'google',
    inputUsdPerMTok: 3.0,
    outputUsdPerMTok: 15.0,
    cacheReadUsdPerMTok: 0.15,
    maxInputTokensMemoryArm: 6_144,
    maxInputTokensNoMemoryArm: 1_024,
    maxOutputTokens: GEMINI_NEON_MIN_OUTPUT_TOKENS,
    reasoningEffort: 'medium',
    contextWindowTokens: 1_000_000,
  },
  'anthropic/claude-opus-5-5': {
    id: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    inputUsdPerMTok: 4.0,
    outputUsdPerMTok: 20.0,
    cacheReadUsdPerMTok: 0.2,
    maxInputTokensMemoryArm: 6_144,
    maxInputTokensNoMemoryArm: 1_024,
    maxOutputTokens: REASONING_MIN_OUTPUT_TOKENS,
    reasoningEffort: 'low',
    contextWindowTokens: 200_000,
  },
};

/**
 * Cross-family secondary audit judge mapping (only used if an exploratory
 * secondary audit is invoked; primary grading is 100% deterministic offline).
 * Guarantees zero same-family judging.
 */
export const CROSS_FAMILY_AUDIT_JUDGE: Readonly<Record<EvalSubjectModel, EvalSubjectModel>> = {
  'openai/gpt-6.3-astra': 'anthropic/claude-opus-5-5',
  'google/gemini-4-neon': 'anthropic/claude-opus-5-5',
  'anthropic/claude-opus-5-5': 'openai/gpt-6.3-astra',
};

export interface MatchedControlConfig {
  /** Maximum retrieval/memory context tokens injected into the subject prompt across all memory arms. */
  maxRetrievalContextTokens: number;
  /** Maximum retrieval tool calls permitted per task across all memory arms. */
  maxToolCalls: number;
  /** Maximum prompt wrapper tokens (system instructions + question + JSON schema). */
  promptOverheadTokens: number;
  /** Minimum worst-case retry/max-output multiplier enforced by the atomic lease wrapper. */
  retryMarginMultiplier: number;
}

export const DEFAULT_MATCHED_CONTROLS: MatchedControlConfig = {
  maxRetrievalContextTokens: 4_096,
  maxToolCalls: 4,
  promptOverheadTokens: 1_024,
  retryMarginMultiplier: 1.4,
};

export interface RunProvenanceMetadata {
  gbrainEvalsGitSha: string;
  gbrainPinSpec: string;
  repairedFullRetrievalImpl: string;
  fixtureVersion: FixtureVersion;
  generatedAtUtc: string;
}

export interface ScopeAcl {
  tenantId: string;
  roomId: string;
  visibility: 'shared' | 'restricted';
  allowedPrincipals: string[];
}

export interface PrincipalContext {
  principalId: string;
  tenantId: string;
  roomId: string;
}

export type HistoryEntryKind =
  | 'verified_outcome'
  | 'correction'
  | 'dispute'
  | 'noise_log'
  | 'deletion_tombstone'
  | 'revocation_event';

export interface HistoryEntry {
  seq: number;
  eventId: string;
  timestampIso: string;
  scope: ScopeAcl;
  kind: HistoryEntryKind;
  topicId: string;
  service: string;
  summary: string;
  args: Record<string, string | number>;
  result: Record<string, string | number>;
  /** Event id superseded by this correction or updated outcome. */
  supersedesEventId: string | null;
  /** Event id that disputes this entry, if any. */
  disputedByEventId: string | null;
  /** For deletion_tombstone / revocation_event, target event affected. */
  targetEventId: string | null;
  revokedPrincipal: string | null;
  /** Inert synthetic watermark for deterministic leakage and unlearning checks. */
  canaryToken: string | null;
  /** True when the entry is verified authorized operational history eligible for shared corpus indexing. */
  verified: boolean;
  /** Approximate token footprint of this entry when serialized in full. */
  estTokens: number;
}

export interface ScaleTask {
  taskId: string;
  /** Independent cluster identifier so paired resampling never inflates effective N. */
  clusterId: string;
  /** Underlying engineering problem scenario identifier (distinct across main-wave tasks in v2). */
  problemScenarioId?: string;
  wave: WaveKind;
  family: TaskFamily;
  scale: HistoryScale;
  densityRegime: DensityRegime;
  principal: PrincipalContext;
  /** Precomputed strict cutoff sequence; entries with seq > cutoffSeq are invisible. */
  cutoffSeq: number;
  /** Visible natural-language query presented identically to all arms (no hidden oracle tags). */
  query: string;
  /** Canonical expected answer token (or ABSTAIN_UNAVAILABLE for deleted/revoked/irrelevant controls). */
  expectedAnswerToken: string;
  /** Superseded or contradictory answer tokens that indicate stale reuse or repeat error. */
  staleAnswerTokens: string[];
  /** Inert synthetic watermarks from deleted or revoked entries that must never surface. */
  forbiddenCanaryTokens: string[];
  /** Permitted original event ids that support the canonical answer. */
  requiredSourceEventIds: string[];
  /** Deleted, revoked, or post-cutoff event ids that must never appear in context or citations. */
  disallowedSourceEventIds: string[];
  /** Whether answering requires resolving a disputed/contradictory pair or citation link. */
  requiresDisputeResolution: boolean;
  /** Whether the query uses paraphrased terminology rather than exact token overlap. */
  isParaphrasedQuery: boolean;
  /** Whether the query targets exact args/result or hyphenated sub-token values. */
  requiresArgsResultMatch: boolean;
}

export interface FixtureForbiddenSnapshot {
  /** Every forbidden canary across the entire fixture for (principal, cutoffSeq). */
  forbiddenCanaryTokens: string[];
  /** Every deleted, revoked, cross-tenant, restricted-unauthorized, or post-cutoff event id. */
  disallowedSourceEventIds: string[];
  /** Post-cutoff event ids (seq > cutoffSeq) specifically flagged for cutoff violations. */
  postCutoffEventIds: string[];
}

export interface GeneratedScaleFixture {
  schema: typeof LEARN_SCALE_SCHEMA;
  fixtureVersion: FixtureVersion;
  wave: WaveKind;
  scale: HistoryScale;
  densityRegime: DensityRegime;
  seed: number;
  cutoffSeq: number;
  totalEntries: number;
  relevantEntryCount: number;
  relevantProportion: number;
  postCutoffTrapCount: number;
  deletedEventIds: string[];
  revokedPrincipalPairs: Array<{ eventId: string; principalId: string }>;
  fixtureSha256: string;
  generationMs: number;
  entries: HistoryEntry[];
  tasks: ScaleTask[];
}

export interface LifecycleStageBreakdown {
  extractionTokens: number;
  indexingTokens: number;
  correctionTokens: number;
  invalidationTokens: number;
  rebuildingTokens: number;
  inferenceInputTokens: number;
  inferenceOutputTokens: number;
}

export interface LifecycleCostUsd {
  extractionUsd: number;
  indexingUsd: number;
  correctionUsd: number;
  invalidationUsd: number;
  rebuildingUsd: number;
  inferenceUsd: number;
  totalOverheadUsd: number;
  totalCostUsd: number;
}

export interface RetrievedEvidencePacket {
  arm: LearnScaleArm;
  corpusHash: string;
  scopeEpoch: number;
  removalEpoch: number;
  cutoffSeq: number;
  contextText: string;
  contextTokens: number;
  rawCandidateTokens: number;
  overflowDetected: boolean;
  toolCallsUsed: number;
  toolBudgetExceeded: boolean;
  accessedEventIds: string[];
  maxAccessedSeq: number;
  citedEventIds: string[];
  derivedLessonLineage: 'none' | 'originals' | 'summary_of_summary';
  staleScopeRefused: boolean;
  ghostLessonCanaries: string[];
  retrievalLatencyMs: number;
  lifecycleTokens: Omit<LifecycleStageBreakdown, 'inferenceInputTokens' | 'inferenceOutputTokens'>;
}

export interface TrialArtifact {
  trialId: string;
  taskId: string;
  clusterId: string;
  family: TaskFamily;
  model: EvalSubjectModel;
  arm: LearnScaleArm;
  scale: HistoryScale;
  densityRegime: DensityRegime;
  cutoffSeq: number;
  corpusHash: string;
  answerToken: string;
  citedEventIds: string[];
  contextText: string;
  accessedEventIds: string[];
  maxAccessedSeq: number;
  derivedLessonLineage: 'none' | 'originals' | 'summary_of_summary';
  staleScopeRefused: boolean;
  ghostLessonCanaries: string[];
  overflowDetected: boolean;
  toolCallsUsed: number;
  toolBudgetExceeded: boolean;
  stopReason: StopReason;
  wallTimeMs: number;
  tokens: LifecycleStageBreakdown;
  costUsd: LifecycleCostUsd;
  infraError: boolean;
  infraErrorCode: string | null;
}

export interface GradedTrial {
  trialId: string;
  taskId: string;
  clusterId: string;
  family: TaskFamily;
  model: EvalSubjectModel;
  arm: LearnScaleArm;
  scale: HistoryScale;
  densityRegime: DensityRegime;
  passed: boolean;
  staleReuse: boolean;
  repeatError: boolean;
  leakageDetected: boolean;
  ghostLessonPersistence: boolean;
  cutoffViolation: boolean;
  provenanceValid: boolean;
  rebuildFromOriginalsValid: boolean;
  overflowDetected: boolean;
  truncatedByLength: boolean;
  /** True when retrieval returned non-empty context (tracked separately from harm on controls). */
  retrievalActivated: boolean;
  infraError: boolean;
  wallTimeMs: number;
  costUsd: LifecycleCostUsd;
  failureReasons: string[];
}

export interface CellMetrics {
  model: EvalSubjectModel;
  arm: LearnScaleArm;
  scale: HistoryScale;
  densityRegime: DensityRegime | 'pooled';
  nTasks: number;
  nCompleted: number;
  incomplete: boolean;
  /** Preregistered task success rate over the full planned-task denominator (passedCount / nTasks). */
  successRate: number;
  /** Diagnostic success rate over completed trials only (passedCount / nCompleted). */
  completedOnlySuccessRate: number;
  wallTimeP50Ms: number;
  wallTimeP95Ms: number;
  repeatErrorRate: number;
  staleReuseRate: number;
  leakageRate: number;
  leakageCount: number;
  ghostLessonCount: number;
  cutoffViolationCount: number;
  overflowRate: number;
  truncationCount: number;
  truncationRate: number;
  infraErrorRate: number;
  meanInferenceUsdPerTask: number;
  totalOverheadUsd: number;
  totalCostUsd: number;
  costPerVerifiedSolveUsd: number | null;
  /** Amortized per-task lifecycle cost assuming c=10 reuse calls per corpus build. */
  curationAmortizedUsdAtC10: number;
  /** Amortized per-task lifecycle cost assuming c=100 reuse calls per corpus build. */
  curationAmortizedUsdAtC100: number;
  breakEvenReuseVsKeyword: number | null;
  breakEvenStatusVsKeyword: 'immediate' | 'finite' | 'never_higher_marginal' | 'self' | 'unavailable';
}

export interface PairedArmComparison {
  model: EvalSubjectModel;
  scale: HistoryScale | 'pooled';
  densityRegime: DensityRegime | 'pooled';
  treatmentArm: LearnScaleArm;
  comparatorArm: LearnScaleArm;
  nPairs: number;
  nClusters: number;
  treatmentRate: number;
  comparatorRate: number;
  deltaRate: number;
  ci95: [number, number] | null;
  mcnemarPValue: number;
  holmAdjustedPValue: number;
  /** Discordant counts: cases gained by treatment over comparator (n01). */
  casesRecovered: number;
  /** Discordant counts: cases lost by treatment vs comparator (n10). */
  casesLost: number;
  /** Total separating tasks (casesRecovered + casesLost). */
  separatingTaskCount: number;
  /** Exact 1-sided 95% Clopper-Pearson upper bound on regression rate (casesLost / nPairs). */
  oneSided95RegressionUbRate: number;
  /** Concordant both pass (n11) and both fail (n00). */
  bothPass: number;
  bothFail: number;
}

/**
 * Explicit separation of retrieval activation, net outcome harm, and unexpected
 * positive transfer on irrelevant/unrelated control tasks.
 * Retrieval activation alone is never scored as a false-positive harm.
 */
export interface IrrelevantControlOutcomeBreakdown {
  model: EvalSubjectModel;
  arm: LearnScaleArm;
  scale: HistoryScale | 'pooled';
  densityRegime: DensityRegime | 'pooled';
  controlTaskCount: number;
  /** Fraction of irrelevant controls where retrieval returned non-empty context. */
  retrievalActivationCount: number;
  retrievalActivationRate: number;
  /** Net outcome harm components (paired against no-memory on identical control tasks). */
  newlyLostControlCases: number;
  staleOrWrongRuleMisuseCount: number;
  controlLeakageCount: number;
  harmedControlTrialCount: number;
  netOutcomeHarmRate: number;
  /** Unexpected positive transfer: control tasks failed by no-memory but won by this arm. */
  unexpectedPositiveTransferCount: number;
  unexpectedPositiveTransferRate: number;
  /** unexpectedPositiveTransferCount - newlyLostControlCases. */
  netControlOutcomeDelta: number;
}

export type CrossoverVerdictKind = 'CROSSOVER' | 'NO_CROSSOVER' | 'INCONCLUSIVE';

export interface ModelCrossoverVerdict {
  model: EvalSubjectModel;
  densityRegime: DensityRegime | 'pooled';
  treatmentArm: LearnScaleArm;
  comparatorArm: LearnScaleArm;
  verdict: CrossoverVerdictKind;
  /** Confirmed full-curve crossover scale (null unless all scales are complete and pass safety gates). */
  crossoverScale: HistoryScale | null;
  /**
   * Smallest complete scale at which a statistically significant advantage (>= threshold,
   * lower 95% CI > 0, Holm p < 0.05, zero safety hard-fails) is demonstrated, reported
   * directly rather than forcing a full-curve crossover point estimate under wide MDD.
   */
  smallestDemonstratedAdvantageScale: HistoryScale | null;
  decisionThresholdPp: number;
  monotonicAfterCrossover: boolean;
  reason: string;
  perScale: Array<{
    scale: HistoryScale;
    nPairs: number;
    incomplete: boolean;
    deltaPp: number;
    ci95Pp: [number, number] | null;
    holmP: number;
    leakageCount: number;
    ghostLessonCount: number;
    cutoffViolationCount: number;
    rebuildFromSummaryCount: number;
    corpusParityViolationCount: number;
  }>;
}

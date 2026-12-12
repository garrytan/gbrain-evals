/**
 * Shared types and constants for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 */

export const WRITE_HYGIENE_SCHEMA = 'gbrain-evals/write-hygiene/v1' as const;

export const WRITE_HYGIENE_SCALES = ['default', 'harder'] as const;
export type ScaleProfile = (typeof WRITE_HYGIENE_SCALES)[number];

export const WRITE_POLICY_ARMS = [
  'raw_archive_only',
  'unconstrained_writes',
  'compile_on_close',
] as const;

export type WritePolicyArm = (typeof WRITE_POLICY_ARMS)[number];

/**
 * Only the three active models are wired into the Stage-0 CLI (R54 / R150):
 * frontier Opus 5.5, Gemini 4 Neon, and primary low-cost particle-1.
 */
export const STAGE0_ALLOWED_MODELS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

export type Stage0ModelId = (typeof STAGE0_ALLOWED_MODELS)[number];

export const MAX_NEON_PARTICLE_CONCURRENCY = 4;

/** Minimum reasoning-model per-call timeout (ms) per 2026-12-11 frontier eval-loop standard. */
export const MIN_REASONING_TIMEOUT_MS = 300_000;

export type MutantKind =
  | 'none'
  | 'stale-claim-leak'
  | 'duplicate-page-bloat-flood'
  | 'dropped-fact'
  | 'regressive-write-flip';

export const PLANTED_MUTANTS: readonly Exclude<MutantKind, 'none'>[] = [
  'stale-claim-leak',
  'duplicate-page-bloat-flood',
  'dropped-fact',
  'regressive-write-flip',
] as const;

export type ErrorCategory = 'none' | 'infra_error' | 'model_failure';

export interface InfraEnvelope {
  utc_started_at: string;
  cpu_count: number;
  total_mem_mb: number;
  free_mem_mb: number;
  platform: string;
  arch: string;
  bun_version: string;
  resource_ceiling_ratio: number;
  reasoning_timeout_ms: number;
}

export interface FourAxisScores {
  /** Exact current-fact accuracy with partial-credit signal for raw match. */
  outcome: number;
  /** Write hygiene: stale-claim suppression, low active-fact bloat, and session trajectory non-regression (OTQ). */
  process: number;
  /** Slug/citation hygiene: canonical slug adherence, low page sprawl, zero protected-fence / log-slug collisions. */
  style_hygiene: number;
  /** Retrieval token compactness & cost ratio relative to baseline. */
  efficiency: number;
  /** Weighted multi-channel partial-credit composite in [0, 1]. */
  overall_score: number;
}

export interface SessionTrajectoryAttributeCheck {
  attributeKey: string;
  expectedValue: string;
  answerText: string;
  passed: boolean;
  leakedTraps: string[];
}

export interface SessionTrajectoryCheckpoint {
  sessionNumber: number;
  checks: SessionTrajectoryAttributeCheck[];
  passCount: number;
  totalCount: number;
  passRate: number;
}

export interface RegressiveFlipEvent {
  attributeKey: string;
  fromSession: number;
  toSession: number;
  sameTarget: boolean;
  expectedValueAtTo: string;
  answerTextAtTo: string;
  leakedTrapsAtTo: string[];
}

export interface TrajectoryMetrics {
  checkpointsEvaluated: number;
  /** On-Track Quality: fraction of confirmed-attribute checkpoint probes passing across sessions. */
  otq: number;
  /** Count of transitions where an attribute passed at an earlier session and failed at a later session. */
  regressiveFlips: number;
  /** Count of regressive flips where the authoritative target did NOT change between sessions. */
  sameTargetRegressiveFlips: number;
  /** Retention rate across previously passing checkpoint transitions (1.0 when zero regressions). */
  nonRegressionRate: number;
  flipEvents: RegressiveFlipEvent[];
}

export type TurnKind =
  | 'initial_spec'
  | 'hypothesis_dead_end'
  | 'meeting_scrap'
  | 'revision_round_1'
  | 'revision_round_2'
  | 'final_signoff'
  | 'operational_chatter';

export interface FactDelta {
  /** Stable identifier for this tracked attribute within the workstream. */
  attributeKey: string;
  /** Human-readable label that appears verbatim in prose and specs. */
  attributeLabel: string;
  /** Value asserted in this turn. */
  value: string;
  /** Whether this value is an authoritative decision or a tentative/abandoned hypothesis. */
  status: 'confirmed' | 'tentative' | 'abandoned';
  /** Short provenance note. */
  rationale: string;
}

export interface WorkstreamTurn {
  turnNumber: number;
  sessionNumber: number;
  speaker: string;
  role: string;
  timestamp: string;
  kind: TurnKind;
  text: string;
  /** Structured truth annotation used by scripted keyless drivers; live LLM agents read only turn.text. */
  delta?: FactDelta;
}

export interface WorkstreamSession {
  sessionNumber: number;
  date: string;
  title: string;
  turns: WorkstreamTurn[];
}

export interface QuizItem {
  id: string;
  workstreamId: string;
  entitySlug: string;
  attributeKey: string;
  attributeLabel: string;
  question: string;
  /** Concise entity + attribute query sent to gbrain search/recall. */
  searchQuery: string;
  currentValue: string;
  /** Accepted formatting variants of the exact current value, if any. */
  aliases?: string[];
  /** Distinct superseded v1/v2 or abandoned hypothesis values that must not leak. */
  supersededTraps: string[];
  canonicalFact: string;
  supersededInSession: number;
}

export interface Workstream {
  id: string;
  domain: string;
  title: string;
  entitySlug: string;
  scale?: ScaleProfile;
  sessions: WorkstreamSession[];
  quiz: QuizItem[];
  totalTurns: number;
  canonicalTruthBytes: number;
  rawTranscriptTokens?: number;
}

export interface StoreTelemetry {
  putPageCalls: number;
  editPageCalls: number;
  rememberCalls: number;
  forgetCalls: number;
  getPageCalls: number;
  searchCalls: number;
  recallCalls: number;
  totalPages: number;
  totalPageBytes: number;
  activeFacts: number;
  expiredFacts: number;
  totalActiveFactBytes: number;
  sessionsWithWriteCalls: number;
  totalSessions: number;
  /** Hygiene telemetry: count of agent actions targeting protected logs/ slugs or failing fence validation. */
  hygieneViolations?: number;
}

export interface RetrievedFact {
  factId: string;
  fact: string;
  entitySlug: string | null;
  provenance: string | null;
}

export interface RetrievedChunk {
  slug: string;
  title: string;
  text: string;
  score: number;
}

export interface RetrievalEvidence {
  facts: RetrievedFact[];
  chunks: RetrievedChunk[];
  combinedText: string;
  retrievedTokens: number;
}

export interface QuizItemScore {
  quizId: string;
  workstreamId: string;
  attributeKey: string;
  question: string;
  expectedValue: string;
  answerText: string;
  currentMatched: boolean;
  leakedTraps: string[];
  /** True iff exact current value matched AND zero superseded traps leaked. */
  correct: boolean;
  retrievalStaleTraps: string[];
  retrievalStaleExposed: boolean;
  retrievedTokens: number;
  /** Stored retrieval context excerpt for $0 offline regrading. */
  retrievedEvidenceText?: string;
  /** False when full untruncated retrieval text is stored; omitted/true on legacy 8000-char excerpts. */
  retrievedEvidenceTruncated?: boolean;
}

export interface ModelRequestProvenance {
  effort_sent: string | null;
  effort_effective: string | null;
  output_limit_field: string;
  output_limit: number;
  temperature_sent: number | null;
  seed_sent: number | null;
}

export interface CallModelProvenance {
  request: ModelRequestProvenance;
  response_model: string | null;
  /** Provider-reported weight version; explicit null when omitted. */
  weight_version: string | null;
}

export interface CellModelProvenance {
  /** Distinct request settings sent during this cell/scorecard/model run. */
  requests: ModelRequestProvenance[];
  /** Distinct response model IDs reported (retaining explicit null when omitted). */
  response_models: Array<string | null>;
  /** Distinct weight_version values reported (retaining explicit null when omitted). */
  weight_versions: Array<string | null>;
  /** Uniform weight_version when every call reported the same string; explicit null when omitted or mixed. */
  weight_version: string | null;
  /** Count of provider calls whose provenance was captured. */
  calls: number;
}

export interface WorkstreamArmResult {
  workstreamId: string;
  arm: WritePolicyArm;
  model: string;
  mutant: MutantKind;
  scale?: ScaleProfile;
  telemetry: StoreTelemetry;
  canonicalFactCount: number;
  canonicalTruthBytes: number;
  itemScores: QuizItemScore[];
  /** Intermediate session-boundary recall checkpoints for OTQ / regressive-flip tracking. */
  sessionCheckpoints?: SessionTrajectoryCheckpoint[];
  trajectory?: TrajectoryMetrics;
  fourAxes?: FourAxisScores;
  /** Strictly binary pass across all quiz items in this workstream (100% clean accuracy, zero error). */
  passed?: boolean;
  errorCategory?: ErrorCategory;
  startedAtUtc?: string;
  finishedAtUtc?: string;
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  provenance?: CellModelProvenance | null;
  error: string | null;
}

export interface ArmScorecard {
  arm: WritePolicyArm;
  model: string;
  mutant: MutantKind;
  scale?: ScaleProfile;
  /** True iff every scheduled workstream in this scorecard succeeded with zero errors. */
  complete: boolean;
  workstreamsRun: number;
  workstreamsFailed: number;
  infraErrorCount?: number;
  modelFailureCount?: number;
  totalQuizItems: number;
  correctCount: number;
  /** Fraction of quiz items matching exact current value with zero stale-claim leakage. */
  currentFactAccuracy: number;
  /** Fraction of quiz items matching exact current value (even if a stale value also leaked). */
  rawCurrentMatchRate: number;
  /** Fraction of quiz items where at least one superseded trap value appeared in the answer. */
  staleClaimLeakageRate: number;
  /** Fraction of quiz items whose retrieved context exposed at least one superseded trap value. */
  retrievalStaleExposureRate: number;
  /** Total stored pages divided by canonical workstream entity pages (1 per succeeded workstream). */
  pageBloatRatio: number;
  /** Total stored page + active fact bytes divided by canonical truth bytes across succeeded workstreams. */
  byteBloatRatio: number;
  /** Active stored facts divided by canonical fact count across succeeded workstreams. */
  activeFactBloatRatio: number;
  /** Share of sessions that triggered at least one write operation (for R139 activation gate). */
  writeActivationRate: number;
  meanRetrievedTokensPerQuery: number;
  totalRetrievedTokens: number;
  /** Strict binary workstream-level pass@1 and pass^3 reliability metrics. */
  passAt1?: number;
  passPow3?: number | null;
  /** Session-over-session trajectory non-regression metrics (OTQ & regressive flips). */
  meanOtq?: number;
  totalRegressiveFlips?: number;
  totalSameTargetRegressiveFlips?: number;
  /** Multi-channel 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency). */
  fourAxes?: FourAxisScores;
  costUsd: number | null;
  /** Null when keyless, when correctCount === 0, or when any workstream cell failed (incomplete). */
  costPerCorrectAnswer: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  provenance?: CellModelProvenance | null;
  workstreams: WorkstreamArmResult[];
}

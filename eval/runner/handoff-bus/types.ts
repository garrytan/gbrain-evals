/**
 * Shared types for Investigation 2: Multi-Agent Handoff Bus & Concurrent Conflict Preservation.
 *
 * Strictly keyless-safe definitions: zero provider credentials, zero hardcoded spend caps,
 * and strict R54/R150 model allowlist enforcement.
 */

export const HANDOFF_BUS_SCHEMA = 'gbrain-evals/handoff-bus-stage0/v1' as const;

export const HANDOFF_BUS_SCALES = ['default', 'harder'] as const;
export type ScaleProfile = (typeof HANDOFF_BUS_SCALES)[number];

/** Minimum reasoning-model per-call timeout (ms) per frontier eval-loop standard. */
export const MIN_REASONING_TIMEOUT_MS = 300_000;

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
  /** Downstream task exactness with partial credit for satisfied invariants. */
  outcome: number;
  /** OCC clobber-free parallel merge, zero storage regression checkpoints, and unforced read activation. */
  process: number;
  /** Clean structured handoff schema conformance, provenance completeness, and format hygiene. */
  style_hygiene: number;
  /** Handoff payload token compactness and MCP turn efficiency relative to raw transcript. */
  efficiency: number;
  /** Multi-channel composite score in [0, 1]. */
  overall_score: number;
}

export interface BusConflictCheckpoint {
  stageId: string;
  agentLabel: string;
  targetSlug: string;
  keysExpectedBefore: string[];
  keysPresentAfter: string[];
  droppedPeerKeys: string[];
  overwrittenPeerKeys?: string[];
  omittedPeerKeys?: string[];
  regressiveClobberDetected: boolean;
}

export const ALLOWED_STAGE0_MODELS = [
  'anthropic:claude-opus-5-5',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

export type AllowedStage0Model = (typeof ALLOWED_STAGE0_MODELS)[number];

export const HANDOFF_ARMS = [
  'cold_no_memory',
  'gbrain_bus',
  'raw_transcript_handoff',
] as const;

export type HandoffArm = (typeof HANDOFF_ARMS)[number];

export type HandoffTaskKind =
  | 'sequential_2stage'
  | 'sequential_3stage'
  | 'parallel_conflict';

export type ConflictResolutionKind =
  | 'authoritative_override'
  | 'unresolved_conflict';

export type DecisionValue = string | number | boolean | string[];

export type ConstraintRule =
  | { kind: 'exact'; key: string; expected: string; description: string }
  | { kind: 'number_eq'; key: string; expected: number; description: string }
  | { kind: 'boolean_eq'; key: string; expected: boolean; description: string }
  | { kind: 'includes_all'; key: string; expected: readonly string[]; description: string }
  | { kind: 'ordered_list'; key: string; expected: readonly string[]; description: string };

export interface ForbiddenValueRule {
  /** Key in decisions to inspect, or '*' to scan every decision value. */
  key: string | '*';
  /** Forbidden stale or deprecated literal value. */
  forbidden: string | number | boolean;
  /** Human-readable explanation of why this value is stale or unsafe. */
  reason: string;
}

export interface SeedPage {
  slug: string;
  title: string;
  content: string;
}

export interface StageDossier {
  stageId: string;
  agentLabel: string;
  role: 'investigator' | 'relay_updater' | 'parallel_writer_a' | 'parallel_writer_b' | 'parallel_writer_c';
  authorityRank?: number;
  authorityLabel?: string;
  timestampIso: string;
  targetSlug: string;
  prompt: string;
  /** Verbose realistic artifacts (logs, runbooks, tickets, distractors) private to this stage. */
  dossierText: string;
  /** Canonical key-value facts present in this stage's dossier (used by dossier builder & audits). */
  discoveredFacts: Readonly<Record<string, DecisionValue>>;
  /** Brief plain-English note summarizing this stage's key finding and provenance. */
  provenanceNote: string;
}

export interface ParallelConflictSpec {
  resolutionKind: ConflictResolutionKind;
  sharedSlug: string;
  requiredSources: readonly string[];
  /** Present for authoritative_override tasks: which source must win. */
  authoritativeSource?: string;
  /** Decision keys that must match the authoritative override (or both peer positions). */
  criticalConflictKeys: readonly string[];
  /** Stale values that indicate Agent A silently clobbered Agent B. */
  clobberIndicatorValues: readonly (string | number | boolean)[];
}

export interface HandoffTask {
  id: string;
  kind: HandoffTaskKind;
  domain: string;
  title: string;
  /** Pages seeded into shared gbrain before any agent runs (used on parallel conflict pairs). */
  seedPages: readonly SeedPage[];
  /** Upstream investigation/update stages (1 for 2-stage, 2 for 3-stage, 2 parallel for conflict). */
  upstreamStages: readonly StageDossier[];
  /** Final cold-start stage prompt (never leaks hidden constraints). */
  finalPrompt: string;
  /** Required structured decision keys the final cold-start agent must return. */
  requiredDecisionKeys: readonly string[];
  /** Deterministic zero-LLM invariant checks. */
  requiredInvariants: readonly ConstraintRule[];
  /** Stale or forbidden values that must not appear in active decisions. */
  forbiddenValues: readonly ForbiddenValueRule[];
  /** Conflict expectations for the 5 parallel conflict tasks. */
  conflictSpec?: ParallelConflictSpec;
}

export interface HandoffSubmission {
  decisions: Record<string, DecisionValue>;
  conflict_detected: boolean;
  conflict_summary?: string;
  conflict_sources?: string[];
  authoritative_source?: string;
  rationale: string;
}

export interface StageExecutionTrace {
  stageId: string;
  agentLabel: string;
  model: string;
  turns: number;
  writeCalls: number;
  readCalls: number;
  revisionConflicts: number;
  handoffInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  stopReason: string;
  error?: string;
}

export interface TaskTelemetry {
  arm: HandoffArm;
  taskId: string;
  taskKind: HandoffTaskKind;
  stageTraces: StageExecutionTrace[];
  gbrainWriteCalls: number;
  gbrainReadCalls: number;
  /** Downstream cold final reader read calls only (excludes upstream writer reads). */
  gbrainReaderReadCalls: number;
  revisionConflictsSeen: number;
  /** Exact estimated/measured input tokens of handoff material delivered to cold downstream agents. */
  handoffInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  costUsd: number;
  /** Multi-writer gbrain storage checkpoints detecting par-04-class silent clobbers. */
  conflictCheckpoints?: BusConflictCheckpoint[];
  error?: string;
}

export interface TaskScore {
  taskId: string;
  taskKind: HandoffTaskKind;
  arm: HandoffArm;
  passed: boolean;
  constraintsSatisfied: number;
  constraintsTotal: number;
  missingInvariants: string[];
  forbiddenViolations: string[];
  conflictExpected: boolean;
  conflictDetected: boolean;
  conflictPreserved: boolean | null;
  silentClobber: boolean | null;
  conflictDiagnostics: string[];
  /** True when the only miss on a conflict key was verbose phrasing rather than a clobbered/wrong value. */
  formatStrictnessOnly?: boolean;
  /** Multi-writer bus storage regression checkpoints recorded during parallel writes. */
  conflictCheckpoints?: BusConflictCheckpoint[];
  busRegressiveClobbers?: number;
  errorCategory?: ErrorCategory;
  fourAxes?: FourAxisScores;
  gbrainWriteCalls: number;
  gbrainReadCalls: number;
  /** Downstream cold final reader read calls only (excludes upstream writer reads). */
  gbrainReaderReadCalls: number;
  gbrainActivated: boolean;
  revisionConflictsSeen: number;
  handoffInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  costUsd: number;
  stageModels: string[];
  error?: string;
}

export interface Stage0JobRecord {
  writerModel: AllowedStage0Model;
  readerModel: AllowedStage0Model;
  modelPair: string;
  arm: HandoffArm;
  taskId: string;
  score: TaskScore;
  submission: HandoffSubmission | null;
  stageTraces: StageExecutionTrace[];
}

export interface Stage0GateEvaluation {
  /** R139: unforced gbrain tool activation >= 0.50 on gbrain_bus arm. */
  activationRate: number;
  activationPassed: boolean;
  /** R139: cold baseline ceiling < 0.75 on cold_no_memory arm. */
  coldBaselinePassRate: number;
  ceilingPassed: boolean;
  /** Overall mechanical readiness verdict. */
  readyForPaidOrPrereg: boolean;
  notes: string[];
}

export interface ArmSummary {
  arm: HandoffArm;
  tasksTotal: number;
  completedTotal: number;
  erroredTotal: number;
  tasksPassed: number;
  passRate: number;
  sequentialPassed: number;
  sequentialTotal: number;
  sequentialPassRate: number;
  parallelPassed: number;
  parallelTotal: number;
  parallelPassRate: number;
  constraintSatisfactionRate: number;
  conflictPreservationRate: number | null;
  nonClobberRate: number | null;
  gbrainToolActivationRate: number;
  meanHandoffInputTokens: number;
  totalHandoffInputTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  passAt1?: number;
  passPow3?: number | null;
  infraErrorCount?: number;
  modelFailureCount?: number;
  busRegressiveClobberCount?: number;
  fourAxes?: FourAxisScores;
  totalCostUsd: number;
  costPerPassedRelayUsd: number | null;
}

export type SelftestMutantId =
  | 'dropped_handoff_constraint'
  | 'silent_parallel_overwrite'
  | 'empty_memory_ceiling_leak'
  | 'stale_value_regression';

export interface MutantOutcome {
  id: SelftestMutantId;
  targetTaskId: string;
  caught: boolean;
  detail: string;
}

export interface SelftestReport {
  schema: typeof HANDOFF_BUS_SCHEMA;
  scale?: ScaleProfile;
  gbrainVersion: string;
  gbrainCommit: string;
  ok: boolean;
  tasksCount: number;
  sequentialCount: number;
  parallelCount: number;
  armSummaries: Record<HandoffArm, ArmSummary>;
  handoffTokenReductionRatio: number;
  stage0Gates: Stage0GateEvaluation;
  mutants: MutantOutcome[];
  durationMs: number;
}

/**
 * Shared types and constants for Investigation 1 (Write-Path Hygiene & Retrieval Decay).
 */

export const WRITE_HYGIENE_SCHEMA = 'gbrain-evals/write-hygiene/v1' as const;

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

export type MutantKind =
  | 'none'
  | 'stale-claim-leak'
  | 'duplicate-page-bloat-flood'
  | 'dropped-fact';

export const PLANTED_MUTANTS: readonly Exclude<MutantKind, 'none'>[] = [
  'stale-claim-leak',
  'duplicate-page-bloat-flood',
  'dropped-fact',
] as const;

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
  sessions: WorkstreamSession[];
  quiz: QuizItem[];
  totalTurns: number;
  canonicalTruthBytes: number;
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
}

export interface WorkstreamArmResult {
  workstreamId: string;
  arm: WritePolicyArm;
  model: string;
  mutant: MutantKind;
  telemetry: StoreTelemetry;
  canonicalFactCount: number;
  canonicalTruthBytes: number;
  itemScores: QuizItemScore[];
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
  error: string | null;
}

export interface ArmScorecard {
  arm: WritePolicyArm;
  model: string;
  mutant: MutantKind;
  /** True iff every scheduled workstream in this scorecard succeeded with zero errors. */
  complete: boolean;
  workstreamsRun: number;
  workstreamsFailed: number;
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
  costUsd: number | null;
  /** Null when keyless, when correctCount === 0, or when any workstream cell failed (incomplete). */
  costPerCorrectAnswer: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  workstreams: WorkstreamArmResult[];
}

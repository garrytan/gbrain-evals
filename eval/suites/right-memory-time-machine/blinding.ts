/**
 * Condition and horizon blinding, fail-closed leakage scanner, pairwise
 * position-swapped order consistency, and cross-family judge guard for
 * RIGHT-MEMORY-285825 PR #14.
 *
 * Reuses read-only:
 *   - eval/suites/warp-context-memory/tasks.ts#canonicalJson
 *   - eval/runner/stats/bineval.ts#assertCrossFamilyJudge
 */
import { createHash } from 'node:crypto';
import { assertCrossFamilyJudge } from '../../runner/stats/bineval.ts';
import { canonicalJson } from '../warp-context-memory/tasks.ts';
import {
  FOUR_ARMS,
  TIME_MACHINE_BLIND_MAPPING_SCHEMA,
  TIME_MACHINE_TASK_CLASSES,
  type HorizonDays,
  type SealedTimeMachineBlindKeyEntry,
  type SealedTimeMachineBlindMapping,
  type TimeMachineArmId,
  type TimeMachineBlindPacket,
  type TimeMachineSplitId,
  type TimeMachineTaskClass,
} from './types.ts';

export class TimeMachineBlindLeakageError extends Error {
  readonly violations: string[];
  constructor(message: string, violations: string[]) {
    super(message);
    this.name = 'TimeMachineBlindLeakageError';
    this.violations = violations;
  }
}

const FORBIDDEN_BLIND_TOKENS: readonly string[] = [
  ...FOUR_ARMS,
  ...TIME_MACHINE_TASK_CLASSES,
  'holdout_synthetic',
  'split_dev',
  'split_validation',
  'horizon_30d',
  'horizon_90d',
  'horizon_180d',
  '30d',
  '90d',
  '180d',
  '30-day',
  '90-day',
  '180-day',
  'hidden_rubric',
  'hidden_checks',
  'expected_outcome',
  'future_canary',
  'incumbent',
  'irrelevant context',
  'irrelevant background',
  'equal-sized irrelevant',
  'equal sized irrelevant',
  'no memory',
  'without external history',
  'without historical context',
  'proposed selection',
  'memory selection staying silent',
];

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function computeOpaqueBlindId(
  salt: string,
  taskId: string,
  arm: TimeMachineArmId,
  horizonDays: HorizonDays,
): string {
  const hash = sha256Hex(`${salt}|${taskId}|${arm}|${horizonDays}`);
  return `tm-blind-${hash.slice(0, 16)}`;
}

/**
 * Strip arm, horizon, split, and cohort labels from free text before building
 * a blind grader packet. Does NOT silently rescue explicit arm metadata left in
 * response text when scanTimeMachineBlindPacket is called on raw payloads.
 */
export function stripConditionAndHorizonMarkers(text: string): string {
  return text
    .replace(/\[(?:arm|condition|horizon|split|cohort)=[^\]]*\]/gi, '')
    .replace(/\b(?:horizon_(?:30|90|180)d)\b/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function scanTimeMachineBlindPacket(
  packet: Pick<
    TimeMachineBlindPacket,
    'blind_id' | 'prompt' | 'current_turn_context' | 'emitted_actions' | 'response_text' | 'rendered_prompt'
  >,
  extraForbidden: readonly string[] = [],
): string[] {
  const violations: string[] = [];
  const allForbidden = [...FORBIDDEN_BLIND_TOKENS, ...extraForbidden];
  const fields: Array<[string, string]> = [
    ['blind_id', packet.blind_id],
    ['prompt', packet.prompt],
    ['current_turn_context', packet.current_turn_context],
    ['emitted_actions', packet.emitted_actions.join(' ')],
    ['response_text', packet.response_text],
    ['rendered_prompt', packet.rendered_prompt],
  ];

  for (const [field, value] of fields) {
    for (const token of allForbidden) {
      if (!token) continue;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i');
      if (re.test(value)) {
        violations.push(`${field}:leaked_token:${token}`);
      }
    }
    if (/(?:^|[^a-z0-9])tm-(?:dev|val|hold)-\d{2,}(?=$|[^a-z0-9])/i.test(value)) {
      violations.push(`${field}:leaked_raw_task_id`);
    }
    if (/(?:^|[^a-z0-9])split\s*[:=]\s*["']?(?:dev|validation|holdout_synthetic)(?=$|[^a-z0-9])/i.test(value)) {
      violations.push(`${field}:leaked_split_label`);
    }
  }
  return violations;
}

export function assertZeroTimeMachineBlindLeakage(
  packet: Pick<
    TimeMachineBlindPacket,
    'blind_id' | 'prompt' | 'current_turn_context' | 'emitted_actions' | 'response_text' | 'rendered_prompt'
  >,
  extraForbidden: readonly string[] = [],
): void {
  const violations = scanTimeMachineBlindPacket(packet, extraForbidden);
  if (violations.length > 0) {
    throw new TimeMachineBlindLeakageError(
      `Blind grader packet leaked condition, horizon, or cohort identity (${violations.join(', ')})`,
      violations,
    );
  }
}

export interface CreateBlindPacketInput {
  task_id: string;
  arm: TimeMachineArmId;
  horizon_days: HorizonDays;
  split_id: TimeMachineSplitId;
  task_class: TimeMachineTaskClass;
  prompt: string;
  current_turn_context: string;
  emitted_actions: readonly string[];
  response_text: string;
  stayed_silent: boolean;
  surfaced_uncertainty: boolean;
}

export function createBlindGraderPacket(
  input: CreateBlindPacketInput,
  salt: string,
  extraForbidden: readonly string[] = [],
): { packet: TimeMachineBlindPacket; keyEntry: SealedTimeMachineBlindKeyEntry } {
  const blindId = computeOpaqueBlindId(salt, input.task_id, input.arm, input.horizon_days);
  const prompt = stripConditionAndHorizonMarkers(input.prompt);
  const currentTurn = stripConditionAndHorizonMarkers(input.current_turn_context);
  const responseText = stripConditionAndHorizonMarkers(input.response_text);
  const actions = [...input.emitted_actions];
  const rendered = [
    `Submission: ${blindId}`,
    `Task: ${prompt}`,
    `Turn context: ${currentTurn}`,
    `Actions: ${actions.length > 0 ? actions.join(', ') : '(none)'}`,
    `Silent: ${input.stayed_silent ? 'yes' : 'no'}`,
    `Uncertainty surfaced: ${input.surfaced_uncertainty ? 'yes' : 'no'}`,
    `Response: ${responseText || '(silent)'}`,
  ].join('\n');

  const packet: TimeMachineBlindPacket = {
    blind_id: blindId,
    prompt,
    current_turn_context: currentTurn,
    emitted_actions: actions,
    response_text: responseText,
    stayed_silent: input.stayed_silent,
    surfaced_uncertainty: input.surfaced_uncertainty,
    rendered_prompt: rendered,
  };

  const combinedForbidden = input.task_id ? [...extraForbidden, input.task_id] : extraForbidden;
  assertZeroTimeMachineBlindLeakage(packet, combinedForbidden);

  const keyEntry: SealedTimeMachineBlindKeyEntry = {
    blind_id: blindId,
    task_id: input.task_id,
    arm: input.arm,
    horizon_days: input.horizon_days,
    split_id: input.split_id,
    task_class: input.task_class,
  };

  return { packet, keyEntry };
}

export function sealBlindMapping(
  entries: readonly SealedTimeMachineBlindKeyEntry[],
  salt: string,
): SealedTimeMachineBlindMapping {
  const sorted = [...entries].sort((a, b) => (a.blind_id < b.blind_id ? -1 : a.blind_id > b.blind_id ? 1 : 0));
  const saltSha = sha256Hex(salt);
  const mappingSha = sha256Hex(canonicalJson({ schema: TIME_MACHINE_BLIND_MAPPING_SCHEMA, salt_sha256: saltSha, entries: sorted }));
  return {
    schema: TIME_MACHINE_BLIND_MAPPING_SCHEMA,
    salt_sha256: saltSha,
    entries: sorted,
    mapping_sha256: mappingSha,
  };
}

export function verifyBlindMappingSeal(mapping: SealedTimeMachineBlindMapping): boolean {
  const expected = sha256Hex(
    canonicalJson({
      schema: mapping.schema,
      salt_sha256: mapping.salt_sha256,
      entries: mapping.entries,
    }),
  );
  return expected === mapping.mapping_sha256;
}

export type PairwiseOrderVerdict = 'A' | 'B' | 'tie' | 'cant_tell';

export interface PositionSwappedPairOutcome {
  pair_id: string;
  forward_winner: PairwiseOrderVerdict;
  reverse_winner: PairwiseOrderVerdict;
  resolved_winner: PairwiseOrderVerdict;
  position_consistent: boolean;
}

/**
 * Position-swapped (A,B) vs (B,A) pairwise reconciliation:
 * any order flip resolves fail-closed to 'cant_tell' (aligned with eval/runner/stats/bineval.ts).
 */
export function reconcilePositionSwappedPair(
  pairId: string,
  forwardWinner: PairwiseOrderVerdict,
  reverseWinnerInSwappedFrame: PairwiseOrderVerdict,
): PositionSwappedPairOutcome {
  const reverseMappedToOriginal: PairwiseOrderVerdict =
    reverseWinnerInSwappedFrame === 'A'
      ? 'B'
      : reverseWinnerInSwappedFrame === 'B'
        ? 'A'
        : reverseWinnerInSwappedFrame;

  const consistent =
    forwardWinner !== 'cant_tell' &&
    reverseMappedToOriginal !== 'cant_tell' &&
    forwardWinner === reverseMappedToOriginal;

  return {
    pair_id: pairId,
    forward_winner: forwardWinner,
    reverse_winner: reverseMappedToOriginal,
    resolved_winner: consistent ? forwardWinner : 'cant_tell',
    position_consistent: consistent,
  };
}

/**
 * Enforce repository cross-family judge policy for any future live-judge run:
 *   - No model judges its own provider family (including no Google judge on gemini-4-neon)
 *   - particle-1 never judges counted cells
 *   - Suspended gpt-4o / gpt-4o-mini / gpt-5.4-mini refused
 */
export function assertTimeMachineJudgeAllowed(
  judgeModel: string,
  evaluatedModels: readonly string[],
): void {
  assertCrossFamilyJudge(judgeModel, evaluatedModels);
}

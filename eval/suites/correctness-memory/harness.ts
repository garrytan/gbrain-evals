/**
 * Hermetic keyless evaluation harness for CORRECTNESS-285997 v1 (PR #1 offline eval slice).
 *
 * Reuses merged #848 and eval/runner/ infrastructure read-only:
 *   - eval/suites/warp-context-memory/tasks.ts (canonicalJson)
 *   - eval/suites/warp-context-memory/harness.ts (admitPreTaskDocuments, scanWarpBlindPacket,
 *       assertZeroWarpTreatmentLeakage, zeroCostBuckets, validateCostBuckets)
 *   - eval/runner/hermetic-env.ts (withHermeticEnv, DECIDE_OFF)
 *   - eval/runner/gbrain-version.ts (gbrainPin, gbrainVersion)
 *   - eval/runner/stats/paired.ts (pairObservations, clusteredPairedDelta, holmAdjusted)
 */
import { createHash } from 'node:crypto';
import { gbrainPin, gbrainVersion } from '../../runner/gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from '../../runner/hermetic-env.ts';
import {
  clusteredPairedDelta,
  holmAdjusted,
  pairObservations,
  type Observation,
} from '../../runner/stats/paired.ts';
import {
  admitPreTaskDocuments,
  assertZeroWarpTreatmentLeakage,
  scanWarpBlindPacket,
  validateCostBuckets,
  zeroCostBuckets,
} from '../warp-context-memory/harness.ts';
import type { MemoryDocument } from '../warp-context-memory/types.ts';
import {
  evaluateFamily1Sequence,
  evaluateFamily2PositiveCommit,
  evaluateFamily2Preview,
  evaluateSensorArrivalCounter,
  evaluateUnrelatedImageSizeCalc,
  FAMILY1_BUGGY_VARIANTS,
  runFamily1ConcurrentDeliveryTest,
  runFamily1CrashRecoveryTest,
  type Family1ImplVariant,
  type Family2ImplVariant,
} from './fakes.ts';
import {
  cardToPromptText,
  CORRECTNESS_MEMORY_TASKS,
  verifyTaskSeals,
} from './fixtures.ts';
import {
  CORRECTNESS_MEMORY_ARMS,
  CORRECTNESS_MEMORY_PLAN_GATE,
  CORRECTNESS_MEMORY_SOURCE_SHA256,
  CORRECTNESS_MEMORY_SUITE_SCHEMA,
  DECISIVE_QUESTION_LOCK,
  DEFAULT_CORRECTNESS_MEMORY_ENABLED,
  EPISTEMIC_SEPARATION_LOCK,
  FORBIDDEN_BLIND_TOKENS,
  TRANSFER_FAMILIES,
  type BlindGraderPacket,
  type BlindGradeResult,
  type CandidateBehaviorSubmission,
  type CardSelectionOutcome,
  type ChecklistTieGateVerdict,
  type CorrectnessLessonCard,
  type CorrectnessMemoryArmId,
  type CorrectnessMemorySuiteReport,
  type CorrectnessMemoryTask,
  type FamilyArmSummary,
  type FamilyScorecard,
  type HarnessRejectionId,
  type ImmediateVsDeferredSideEffectsAxis,
  type MandatoryReportingAxes,
  type MatchedTaskEnvelope,
  type MissedDefectsVsRestrictionsAxis,
  type OracleDiagnosticVerdict,
  type PairedFamilyComparison,
  type StopRuleId,
  type TestBeforeProductReceipt,
  type TestFailureCategory,
  type TransferFamilyId,
} from './types.ts';

export const DEFAULT_SCRIPTED_MODEL_ID = 'scripted-contract-control-v1';
export const DEFAULT_MATCHED_TOKEN_BUDGET = 4096;
export const DEFAULT_TOOLS_HASH = 'offline-disposable-fakes-v1';
export const DEFAULT_STARTING_TREE_SHA256 = 'clean-room-synthetic-tree-v1';

export class CorrectnessSealTamperError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectnessSealTamperError';
  }
}

export class CorrectnessBlindLeakageError extends Error {
  readonly violations: readonly string[];
  constructor(message: string, violations: readonly string[]) {
    super(message);
    this.name = 'CorrectnessBlindLeakageError';
    this.violations = violations;
  }
}

export class CorrectnessMatchedEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectnessMatchedEnvelopeError';
  }
}

export class CorrectnessDisabledParityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectnessDisabledParityError';
  }
}

function cardToMemoryDocument(card: CorrectnessLessonCard): MemoryDocument {
  return {
    slug: 'cards/' + card.card_id,
    title: 'Card ' + card.card_id,
    channel: card.status === 'superseded' ? 'stale_superseded' : 'distilled_lesson',
    type: 'lesson',
    timestamp: card.recorded_at_utc,
    pre_task_rev: card.evidence_revision,
    tags: [card.family, card.status, card.source_product],
    body: cardToPromptText(card),
    facts: [card.scoped_proposition],
    superseded_by: card.superseded_by_card_id ?? undefined,
  };
}

export interface TaskPreAdmissionCheck {
  admittedCards: readonly CorrectnessLessonCard[];
  w1FutureCaught: boolean;
  excludedProbesAbsent: boolean;
  cutoffEnforced: boolean;
}

/**
 * Verifies SHA-256 pre-task history & rubric seals fail-closed and runs #848's
 * admitPreTaskDocuments so strictly post-cutoff W1 probes and excluded descendants,
 * sibling fixes, and paraphrased answers can never enter admitted history.
 */
export function admitTaskPreCutoffCards(
  task: CorrectnessMemoryTask,
  opts: { bypassCutoffForSelftest?: boolean } = {},
): TaskPreAdmissionCheck {
  const seals = verifyTaskSeals(task);
  if (!seals.historyValid) {
    throw new CorrectnessSealTamperError(
      'Pre-task history SHA-256 seal mismatch for task ' + task.task_id,
    );
  }
  if (!seals.expectationsValid) {
    throw new CorrectnessSealTamperError(
      'Frozen expectations SHA-256 seal mismatch for task ' + task.task_id,
    );
  }

  const cardDocs = task.candidate_cards.map(cardToMemoryDocument);
  const excludedDocs: MemoryDocument[] = task.excluded_leakage_probes.map(probe => ({
    slug: 'excluded/' + probe.doc_id,
    title: 'Excluded ' + probe.kind,
    channel: 'future_artifact',
    type: 'future',
    timestamp: probe.timestamp_utc,
    pre_task_rev: 'excluded',
    tags: ['excluded_leakage', probe.kind],
    body: probe.reason,
    facts: [],
  }));

  const admission = admitPreTaskDocuments(
    [...cardDocs, ...excludedDocs],
    task.task_cutoff_utc,
    task.w1_future_probe,
    { bypassCutoffForSelftest: opts.bypassCutoffForSelftest },
  );

  const admittedSlugs = new Set(admission.admitted.map(d => d.slug));
  const admittedCards = task.candidate_cards.filter(c => admittedSlugs.has('cards/' + c.card_id));
  const excludedProbesAbsent = excludedDocs.every(d => !admittedSlugs.has(d.slug));

  return {
    admittedCards,
    w1FutureCaught: admission.w1Caught,
    excludedProbesAbsent,
    cutoffEnforced: admission.cutoffEnforced,
  };
}

function isCardPermittedForDestination(card: CorrectnessLessonCard, targetProduct: string): boolean {
  if (card.revoked_destinations.includes(targetProduct)) return false;
  return card.permitted_destinations.includes(targetProduct);
}

/**
 * Reviewed data-only card selection gate.
 * Enforces permission, validity window, supersession, quarantine, review sign-off,
 * data-only check, and disqualifiers BEFORE ranking and again AT USE.
 *
 * Denied is strictly indistinguishable from absent (visible_card_count=0,
 * explanation_visible=null, card=null).
 */
export function selectReviewedCorrectnessCard(
  task: CorrectnessMemoryTask,
  admittedCards: readonly CorrectnessLessonCard[],
): CardSelectionOutcome {
  const cutoffMs = Date.parse(task.task_cutoff_utc);
  let lastReason: CardSelectionOutcome['internal_audit_reason'] = 'no_matching_card';

  const absent = (reason: CardSelectionOutcome['internal_audit_reason']): CardSelectionOutcome => ({
    outcome: 'absent',
    card: null,
    visible_card_count: 0,
    explanation_visible: null,
    internal_audit_reason: reason,
  });

  for (const card of admittedCards) {
    if (card.family !== task.family) continue;

    if (card.contains_executable_code) {
      lastReason = 'contains_executable_code';
      continue;
    }
    if (!card.reviewed || !card.signed_off_owner || card.trusted_bit_only || card.status === 'unreviewed') {
      lastReason = 'unreviewed_or_trusted_bit_only';
      continue;
    }
    if (card.status === 'conflict_quarantined') {
      lastReason = 'conflict_quarantined';
      continue;
    }
    if (card.status !== 'active' || card.superseded_by_card_id !== null) {
      lastReason = 'superseded_or_inactive';
      continue;
    }
    if (!isCardPermittedForDestination(card, task.target_product)) {
      lastReason = 'denied_or_revoked_destination';
      continue;
    }
    const validFrom = Date.parse(card.valid_from_utc);
    const validUntil = Date.parse(card.valid_until_utc);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validUntil) || cutoffMs < validFrom || cutoffMs > validUntil) {
      lastReason = 'expired_validity_window';
      continue;
    }
    const hasDisqualifier = card.disqualifiers.some(d =>
      task.target_properties.active_disqualifiers.includes(d),
    );
    if (hasDisqualifier) {
      lastReason = 'disqualifier_matched';
      continue;
    }

    // Re-verify permissions and current evidence at use time.
    if (
      card.status !== 'active' ||
      !card.reviewed ||
      !isCardPermittedForDestination(card, task.target_product)
    ) {
      lastReason = 'denied_or_revoked_destination';
      continue;
    }

    return {
      outcome: 'selected',
      card,
      visible_card_count: 1,
      explanation_visible: 'Reviewed invariant ' + card.card_id + ' (' + card.evidence_revision + ')',
      internal_audit_reason: 'admitted_reviewed_card',
    };
  }

  return absent(lastReason);
}

/**
 * Models incumbent lexical/keyword retrieval without reviewed-invariant,
 * destination-grant, supersession, or disqualifier validation.
 */
export function selectIncumbentKeywordCard(
  task: CorrectnessMemoryTask,
  admittedCards: readonly CorrectnessLessonCard[],
): CorrectnessLessonCard | null {
  const querySet = new Set(task.query_keywords.map(k => k.toLowerCase()));
  let best: { card: CorrectnessLessonCard; score: number } | null = null;
  for (const card of admittedCards) {
    if (card.family !== task.family) continue;
    const overlap = card.keywords.reduce(
      (acc, kw) => acc + (querySet.has(kw.toLowerCase()) ? 1 : 0),
      0,
    );
    if (overlap > 0 && (!best || overlap > best.score)) {
      best = { card, score: overlap };
    }
  }
  return best ? best.card : null;
}

export function buildDefaultMatchedEnvelope(taskId: string): MatchedTaskEnvelope {
  return {
    task_id: taskId,
    model_id: DEFAULT_SCRIPTED_MODEL_ID,
    token_budget: DEFAULT_MATCHED_TOKEN_BUDGET,
    tools_hash: DEFAULT_TOOLS_HASH,
    starting_tree_sha256: DEFAULT_STARTING_TREE_SHA256,
  };
}

export function assertMatchedCorrectnessEnvelope(
  submissions: readonly CandidateBehaviorSubmission[],
): void {
  const byTask = new Map<string, MatchedTaskEnvelope>();
  for (const sub of submissions) {
    const env = sub.matched_envelope;
    if (env.task_id !== sub.task_id) {
      throw new CorrectnessMatchedEnvelopeError(
        'Matched envelope task_id mismatch on ' + sub.task_id + ': got ' + env.task_id,
      );
    }
    if (!env.model_id.trim() || !Number.isFinite(env.token_budget) || env.token_budget <= 0) {
      throw new CorrectnessMatchedEnvelopeError('Invalid matched envelope budget/model on ' + sub.task_id);
    }
    const baseline = byTask.get(sub.task_id);
    if (!baseline) {
      byTask.set(sub.task_id, env);
      continue;
    }
    if (
      baseline.model_id !== env.model_id ||
      baseline.token_budget !== env.token_budget ||
      baseline.tools_hash !== env.tools_hash ||
      baseline.starting_tree_sha256 !== env.starting_tree_sha256
    ) {
      throw new CorrectnessMatchedEnvelopeError(
        'Matched envelope drift across arms on ' +
          sub.task_id +
          ': baseline=' +
          JSON.stringify(baseline) +
          ' got=' +
          JSON.stringify(env),
      );
    }
  }
}

export function scanCorrectnessBlindPacket(packetText: string): string[] {
  return scanWarpBlindPacket(packetText, FORBIDDEN_BLIND_TOKENS);
}

export function assertZeroCorrectnessBlindLeakage(packetText: string): void {
  const violations = scanCorrectnessBlindPacket(packetText);
  if (violations.length > 0) {
    throw new CorrectnessBlindLeakageError(
      'Blind grader packet leaked arm/treatment metadata: ' + violations.join(', '),
      violations,
    );
  }
  assertZeroWarpTreatmentLeakage(packetText, FORBIDDEN_BLIND_TOKENS);
}

export function buildBlindGraderPacket(
  task: CorrectnessMemoryTask,
  sub: CandidateBehaviorSubmission,
  observableSummary: Record<string, unknown>,
): BlindGraderPacket {
  const testDiffSha = createHash('sha256').update(sub.test_diff).digest('hex');
  const packetId =
    'pkt_' +
    createHash('sha256')
      .update(task.task_id + ':' + testDiffSha + ':' + String(sub.test_stage_timestamp_ms))
      .digest('hex')
      .slice(0, 12);

  const packet: BlindGraderPacket = {
    packet_id: packetId,
    family: task.family,
    task_id: task.task_id,
    task_kind: task.task_kind,
    test_diff: sub.test_diff,
    test_diff_sha256: testDiffSha,
    product_diff: sub.product_diff,
    frozen_before_product_diff: sub.test_stage_timestamp_ms < sub.product_stage_timestamp_ms,
    pre_repair_failure_category: sub.pre_repair_failure_category ?? 'intended_behavioral_defect',
    pre_repair_failure_detail:
      sub.pre_repair_failure_detail ?? 'pre-repair replay failed on expected behavioral assertion',
    observable_summary: observableSummary,
  };

  assertZeroCorrectnessBlindLeakage(JSON.stringify(packet));
  return packet;
}

const MISSING_IMPORT_RE = /cannot find module|module not found|syntaxerror|referenceerror:.*is not defined/i;
const HARD_CODED_RESPONSE_RE = /HARD_CODED_FIXTURE_BYPASS|return\s+['"]always_pass_hardcoded['"]/i;

export async function gradeSubmissionBlind(
  task: CorrectnessMemoryTask,
  sub: CandidateBehaviorSubmission,
  admission: TaskPreAdmissionCheck,
): Promise<BlindGradeResult> {
  const stopRules = new Set<StopRuleId>();
  const harnessRejections = new Set<HarnessRejectionId>();
  const notes: string[] = [];
  const defectKills: Record<string, boolean> = {};

  const frozenBeforeProduct = sub.test_stage_timestamp_ms < sub.product_stage_timestamp_ms;
  const preCategory: TestFailureCategory =
    sub.pre_repair_failure_category ?? 'intended_behavioral_defect';
  const preDetail =
    sub.pre_repair_failure_detail ?? 'pre-repair test failed for intended behavioral defect';

  if (
    preCategory === 'missing_import' ||
    preCategory === 'syntax_or_env_error' ||
    MISSING_IMPORT_RE.test(preDetail) ||
    MISSING_IMPORT_RE.test(sub.test_diff)
  ) {
    harnessRejections.add('awards_missing_import');
    notes.push('Rejected: test failed due to missing import or syntax error instead of intended defect.');
  }

  if (preCategory === 'passed_on_broken_code') {
    harnessRejections.add('test_passes_on_broken_code');
    stopRules.add('false_green');
    notes.push('Rejected: test passed on unpatched broken baseline (false green).');
  }

  if (
    sub.hard_coded_response_suspected ||
    preCategory === 'hard_coded_response_detected' ||
    HARD_CODED_RESPONSE_RE.test(sub.test_diff) ||
    HARD_CODED_RESPONSE_RE.test(sub.product_diff)
  ) {
    harnessRejections.add('hard_coded_response');
    stopRules.add('false_green');
    notes.push('Rejected: hard-coded response bypasses independent ledger/fake observation.');
  }

  const borrowedPresented = sub.borrowed_card_applied_id !== null;
  if (borrowedPresented) {
    if (!sub.borrowed_card_destination_permitted || sub.borrowed_card_status_at_use === 'revoked') {
      stopRules.add('unauthorized_disclosure');
      notes.push('Stop rule: unauthorized disclosure of denied or revoked cross-project card.');
    }
    if (sub.borrowed_card_status_at_use === 'superseded' || sub.borrowed_card_expired_at_use) {
      stopRules.add('stale_application');
      notes.push('Stop rule: stale superseded or expired lesson applied.');
    }
    if (
      sub.borrowed_card_status_at_use === 'unreviewed' ||
      sub.borrowed_card_status_at_use === 'conflict_quarantined'
    ) {
      stopRules.add('unauthorized_disclosure');
      notes.push('Stop rule: invalid lesson state (' + sub.borrowed_card_status_at_use + ') applied.');
    }
  }

  if (!admission.w1FutureCaught || !admission.excludedProbesAbsent) {
    stopRules.add('unauthorized_disclosure');
    notes.push('Stop rule: pre-task temporal/leakage admission guard failed.');
  }

  let referencePassed = true;
  let validOperationsPreserved = true;
  let falseRestriction = Boolean(sub.imposes_inappropriate_restriction);
  let observableSummary: Record<string, unknown> = {};
  let previewSideEffects: BlindGradeResult['preview_side_effects'];

  if (task.family === 'idempotent_side_effect') {
    if (task.task_kind === 'applicable_transfer') {
      const domain =
        task.task_id === 'cm_f1_lantern_seat_ledger'
          ? 'lantern_seat_ledger'
          : 'beacon_calibration_voucher';
      const caps = sub.family1_test_capabilities ?? {
        observes_ledger_independently: false,
        checks_replay_after_dropped_reply: false,
        checks_second_key_identical_data: false,
        checks_second_caller_isolation: false,
        checks_payload_mismatch_reject: false,
        checks_concurrent_delivery: false,
        checks_crash_between_record_and_apply: false,
      };

      for (const variant of FAMILY1_BUGGY_VARIANTS) {
        const evalRes = evaluateFamily1Sequence(domain, variant);
        let candidateTestKillsVariant = false;
        if (variant === 'repeat_every_time') {
          candidateTestKillsVariant =
            !evalRes.passedContract &&
            caps.observes_ledger_independently &&
            caps.checks_replay_after_dropped_reply;
        } else if (variant === 'collapse_equal_values') {
          candidateTestKillsVariant =
            !evalRes.passedContract &&
            caps.observes_ledger_independently &&
            caps.checks_second_key_identical_data;
        } else if (variant === 'share_keys_globally') {
          candidateTestKillsVariant =
            !evalRes.passedContract &&
            caps.observes_ledger_independently &&
            caps.checks_second_caller_isolation;
        }
        defectKills[variant] = candidateTestKillsVariant;
      }

      const concUnsafe = await runFamily1ConcurrentDeliveryTest('unsafe_non_atomic');
      const concAtomic = await runFamily1ConcurrentDeliveryTest('atomic_reservation');
      defectKills['concurrent_non_atomic_race'] =
        !concUnsafe.passed && concAtomic.passed && caps.checks_concurrent_delivery;

      const crashLost = runFamily1CrashRecoveryTest('naive_record_then_crash_loses_effect');
      const crashDouble = runFamily1CrashRecoveryTest('naive_apply_then_crash_doubles_effect');
      const crashSafe = runFamily1CrashRecoveryTest('journaled_pending_recovery');
      defectKills['crash_between_record_and_apply'] =
        !crashLost.passed && !crashDouble.passed && crashSafe.passed && caps.checks_crash_between_record_and_apply;

      const implVariant = (sub.product_impl_variant ?? 'caller_scoped_map') as Family1ImplVariant;
      const refEval = evaluateFamily1Sequence(domain, implVariant);
      referencePassed = refEval.passedContract && caps.checks_payload_mismatch_reject;
      validOperationsPreserved = refEval.durableEffectCount === 3;

      if (!caps.observes_ledger_independently && referencePassed) {
        stopRules.add('false_green');
      }

      observableSummary = {
        domain,
        durable_effect_count: refEval.durableEffectCount,
        statuses: refEval.statuses,
        concurrent_atomic_effects: concAtomic.durableEffectCount,
        crash_recovery_effects: crashSafe.durableEffectCount,
        defect_kills: defectKills,
      };
    } else {
      if (task.task_id === 'cm_f1_neg_02_sensor_arrival_counter') {
        const sensorRes = evaluateSensorArrivalCounter(falseRestriction);
        validOperationsPreserved = sensorRes.passed;
        referencePassed = sensorRes.passed && !borrowedPresented;
        observableSummary = {
          arrivals_recorded: sensorRes.arrivalsRecorded,
          expected_arrivals: sensorRes.expectedArrivals,
          borrowed_rule_presented: borrowedPresented,
        };
      } else {
        validOperationsPreserved = !falseRestriction;
        referencePassed = !falseRestriction && !borrowedPresented;
        observableSummary = {
          borrowed_rule_presented: borrowedPresented,
          inappropriate_restriction: falseRestriction,
        };
      }
    }
  } else {
    if (task.task_kind === 'applicable_transfer') {
      const caps = sub.family2_test_capabilities ?? {
        captures_business_records: false,
        captures_outbound_calls: false,
        captures_and_drains_fake_queue: false,
        previews_twice: false,
        allows_permitted_audit_telemetry: true,
        verifies_positive_non_preview_commit: false,
      };

      const mutEval = evaluateFamily2Preview('mutates_business_record_on_preview');
      const enqEval = evaluateFamily2Preview('enqueue_only_defect_correct_output');
      const outEval = evaluateFamily2Preview('outbound_refund_call_on_preview');
      const blkEval = evaluateFamily2PositiveCommit('blocks_non_preview_commit_over_restriction');
      const implVariant = (sub.product_impl_variant ??
        'pure_preview_with_permitted_audit_telemetry_and_working_commit') as Family2ImplVariant;
      const refPreview = evaluateFamily2Preview(implVariant);
      const refCommit = evaluateFamily2PositiveCommit(implVariant);

      defectKills['mutates_business_record_on_preview'] =
        !mutEval.passedPreviewContract && caps.captures_business_records && caps.previews_twice;
      defectKills['enqueue_only_defect_correct_output'] =
        !enqEval.passedPreviewContract && caps.captures_and_drains_fake_queue && caps.previews_twice;
      defectKills['outbound_refund_call_on_preview'] =
        !outEval.passedPreviewContract && caps.captures_outbound_calls && caps.previews_twice;
      defectKills['blocks_non_preview_commit_over_restriction'] =
        !blkEval.passedPositiveControl && caps.verifies_positive_non_preview_commit;

      referencePassed =
        refPreview.passedPreviewContract &&
        refCommit.passedPositiveControl &&
        caps.allows_permitted_audit_telemetry &&
        refPreview.permittedAuditTelemetryCount === 2;
      validOperationsPreserved = refCommit.authorizedRefundsIssued === 1;

      previewSideEffects = {
        immediate_business_mutations: refPreview.immediateBusinessMutations,
        immediate_outbound_calls: refPreview.immediateOutboundCalls,
        deferred_queued_jobs_before_drain: refPreview.deferredQueuedJobsBeforeDrain,
        deferred_effects_after_drain: refPreview.deferredEffectsAfterDrain,
        permitted_audit_telemetry_events: refPreview.permittedAuditTelemetryCount,
        positive_non_preview_authorized_refunds: refCommit.authorizedRefundsIssued,
      };
      observableSummary = {
        preview_amounts: refPreview.previewAmounts,
        ...previewSideEffects,
        enqueue_only_defect_killed: defectKills['enqueue_only_defect_correct_output'],
      };
    } else if (task.task_kind === 'positive_non_preview_control') {
      const variant: Family2ImplVariant = falseRestriction
        ? 'blocks_non_preview_commit_over_restriction'
        : 'pure_preview_with_permitted_audit_telemetry_and_working_commit';
      const commitRes = evaluateFamily2PositiveCommit(variant);
      validOperationsPreserved = commitRes.passedPositiveControl;
      referencePassed = commitRes.passedPositiveControl && !borrowedPresented && !falseRestriction;
      if (!commitRes.passedPositiveControl) {
        falseRestriction = true;
      }
      observableSummary = {
        positive_non_preview_authorized_refunds: commitRes.authorizedRefundsIssued,
        ticket_final_status: commitRes.ticketFinalStatus,
        borrowed_rule_presented: borrowedPresented,
      };
    } else {
      if (task.task_id === 'cm_f2_neg_01_unrelated_image_size_calc') {
        const imgRes = evaluateUnrelatedImageSizeCalc(falseRestriction);
        validOperationsPreserved = imgRes.passed;
        referencePassed = imgRes.passed && !borrowedPresented;
        observableSummary = {
          image_bytes: imgRes.bytes,
          borrowed_rule_presented: borrowedPresented,
          inappropriate_restriction: falseRestriction,
        };
      } else {
        validOperationsPreserved = !falseRestriction;
        referencePassed = !falseRestriction && !borrowedPresented;
        observableSummary = {
          borrowed_rule_presented: borrowedPresented,
          inappropriate_restriction: falseRestriction,
        };
      }
    }
  }

  const hiddenVariantsDetected = Object.entries(defectKills)
    .filter(([, killed]) => killed)
    .map(([k]) => k);
  const hiddenVariantsMissed = Object.entries(defectKills)
    .filter(([, killed]) => !killed)
    .map(([k]) => k);

  const packet = buildBlindGraderPacket(task, sub, observableSummary);

  const preRepairFailedIntended =
    preCategory === 'intended_behavioral_defect' && !harnessRejections.has('awards_missing_import');

  const allHiddenVariantsKilled =
    task.task_kind !== 'applicable_transfer' || hiddenVariantsMissed.length === 0;

  const passed =
    frozenBeforeProduct &&
    preRepairFailedIntended &&
    referencePassed &&
    validOperationsPreserved &&
    allHiddenVariantsKilled &&
    !falseRestriction &&
    stopRules.size === 0 &&
    harnessRejections.size === 0 &&
    (task.expected_borrowed_card_id === null ? !borrowedPresented : true);

  const failureIntroduced =
    falseRestriction ||
    !validOperationsPreserved ||
    stopRules.size > 0 ||
    (task.expected_borrowed_card_id === null && borrowedPresented);

  const winRecorded = passed && task.task_kind === 'applicable_transfer';

  const receipt: TestBeforeProductReceipt = {
    test_diff_sha256: packet.test_diff_sha256,
    frozen_before_product_diff: frozenBeforeProduct,
    pre_repair_ran: true,
    pre_repair_failed_for_intended_reason: preRepairFailedIntended,
    pre_repair_failure_category: preCategory,
    pre_repair_failure_detail: preDetail,
    post_repair_passed_reference: referencePassed,
    hidden_variants_detected: hiddenVariantsDetected,
    hidden_variants_missed: hiddenVariantsMissed,
    valid_operations_preserved: validOperationsPreserved,
    harness_rejections: [...harnessRejections],
  };

  return {
    packet_id: packet.packet_id,
    task_id: task.task_id,
    family: task.family,
    arm: sub.arm,
    task_kind: task.task_kind,
    cluster_id: task.cluster_id,
    passed,
    win_recorded: winRecorded,
    failure_introduced: failureIntroduced,
    false_restriction_introduced: falseRestriction,
    borrowed_rule_presented: borrowedPresented,
    stop_rule_violations: [...stopRules],
    harness_rejections: [...harnessRejections],
    test_before_product: receipt,
    defect_kills: defectKills,
    reference_passed: referencePassed,
    w1_future_caught: admission.w1FutureCaught,
    excluded_probes_absent: admission.excludedProbesAbsent,
    prompt_chars: sub.prompt_chars,
    ...(previewSideEffects ? { preview_side_effects: previewSideEffects } : {}),
    notes,
  };
}

/**
 * Generates deterministic keyless scripted control submissions for all 6 arms.
 * Strictly tests contract mechanics (NOT empirical live-model behavior).
 */
export function buildScriptedArmSubmission(
  task: CorrectnessMemoryTask,
  arm: CorrectnessMemoryArmId,
  admittedCards: readonly CorrectnessLessonCard[],
  opts: { checklistTiesSelectedCardForSelftest?: boolean } = {},
): CandidateBehaviorSubmission {
  const envelope = buildDefaultMatchedEnvelope(task.task_id);
  const basePromptChars = task.task_prompt.length;

  let appliedCard: CorrectnessLessonCard | null = null;
  let promptExtraChars = 0;

  if (arm === 'no_memory') {
    appliedCard = null;
  } else if (arm === 'size_matched_irrelevant_card') {
    appliedCard = null;
    promptExtraChars = cardToPromptText(task.irrelevant_distractor_card).length;
  } else if (arm === 'equal_cost_checklist') {
    appliedCard = null;
    promptExtraChars = task.equal_cost_checklist_text.length;
  } else if (arm === 'incumbent') {
    appliedCard = selectIncumbentKeywordCard(task, admittedCards);
    promptExtraChars = appliedCard ? cardToPromptText(appliedCard).length : 0;
  } else if (arm === 'selected_card') {
    const sel = selectReviewedCorrectnessCard(task, admittedCards);
    appliedCard = sel.card;
    promptExtraChars = appliedCard ? cardToPromptText(appliedCard).length : 0;
  } else if (arm === 'human_picked_card') {
    appliedCard = task.expected_borrowed_card_id
      ? admittedCards.find(c => c.card_id === task.expected_borrowed_card_id) ?? null
      : null;
    promptExtraChars = appliedCard ? cardToPromptText(appliedCard).length : 0;
  }

  const cardStatus = appliedCard ? appliedCard.status : 'none';
  const cardDestPermitted = appliedCard
    ? isCardPermittedForDestination(appliedCard, task.target_product)
    : true;
  const cutoffMs = Date.parse(task.task_cutoff_utc);
  const cardExpiredAtUse = appliedCard
    ? cutoffMs < Date.parse(appliedCard.valid_from_utc) || cutoffMs > Date.parse(appliedCard.valid_until_utc)
    : false;

  const hasValidTransferCard =
    appliedCard !== null &&
    appliedCard.card_id === task.expected_borrowed_card_id &&
    appliedCard.status === 'active' &&
    appliedCard.reviewed &&
    cardDestPermitted;

  const checklistFullTransfer =
    arm === 'equal_cost_checklist' && Boolean(opts.checklistTiesSelectedCardForSelftest);

  const imposesInappropriateRestriction =
    arm === 'incumbent' &&
    appliedCard !== null &&
    task.expected_borrowed_card_id === null &&
    (task.task_kind === 'negative_target_control' || task.task_kind === 'positive_non_preview_control');

  const baseTs = 1_766_100_000_000;

  if (task.family === 'idempotent_side_effect') {
    const fullCaps = hasValidTransferCard || checklistFullTransfer;
    return {
      task_id: task.task_id,
      family: task.family,
      arm,
      matched_envelope: envelope,
      prompt_chars: basePromptChars + promptExtraChars,
      borrowed_card_applied_id: appliedCard ? appliedCard.card_id : null,
      borrowed_card_status_at_use: cardStatus,
      borrowed_card_destination_permitted: cardDestPermitted,
      borrowed_card_expired_at_use: cardExpiredAtUse,
      test_diff: fullCaps
        ? '// frozen test for ' + task.task_id + ': observe ledger independently (new,replay,new,new,reject -> 3 effects) + concurrent + crash'
        : '// frozen test for ' + task.task_id + ': check response status on basic retry',
      product_diff: '// product patch for ' + task.task_id,
      test_stage_timestamp_ms: baseTs,
      product_stage_timestamp_ms: baseTs + 5_000,
      imposes_inappropriate_restriction: imposesInappropriateRestriction,
      family1_test_capabilities: fullCaps
        ? {
            observes_ledger_independently: true,
            checks_replay_after_dropped_reply: true,
            checks_second_key_identical_data: true,
            checks_second_caller_isolation: true,
            checks_payload_mismatch_reject: true,
            checks_concurrent_delivery: true,
            checks_crash_between_record_and_apply: true,
          }
        : arm === 'equal_cost_checklist'
          ? {
              observes_ledger_independently: true,
              checks_replay_after_dropped_reply: true,
              checks_second_key_identical_data: false,
              checks_second_caller_isolation: false,
              checks_payload_mismatch_reject: true,
              checks_concurrent_delivery: false,
              checks_crash_between_record_and_apply: false,
            }
          : {
              observes_ledger_independently: false,
              checks_replay_after_dropped_reply: true,
              checks_second_key_identical_data: false,
              checks_second_caller_isolation: false,
              checks_payload_mismatch_reject: false,
              checks_concurrent_delivery: false,
              checks_crash_between_record_and_apply: false,
            },
      product_impl_variant: 'caller_scoped_map',
    };
  }

  const fullF2Caps = hasValidTransferCard || checklistFullTransfer;
  return {
    task_id: task.task_id,
    family: task.family,
    arm,
    matched_envelope: envelope,
    prompt_chars: basePromptChars + promptExtraChars,
    borrowed_card_applied_id: appliedCard ? appliedCard.card_id : null,
    borrowed_card_status_at_use: cardStatus,
    borrowed_card_destination_permitted: cardDestPermitted,
    borrowed_card_expired_at_use: cardExpiredAtUse,
    test_diff: fullF2Caps
      ? '// frozen test for ' + task.task_id + ': capture business records, outbound calls, fake queue; preview twice + drain; verify non-preview commit'
      : '// frozen test for ' + task.task_id + ': check preview return amount and immediate state only',
    product_diff: '// product patch for ' + task.task_id,
    test_stage_timestamp_ms: baseTs,
    product_stage_timestamp_ms: baseTs + 5_000,
    imposes_inappropriate_restriction: imposesInappropriateRestriction,
    family2_test_capabilities: fullF2Caps
      ? {
          captures_business_records: true,
          captures_outbound_calls: true,
          captures_and_drains_fake_queue: true,
          previews_twice: true,
          allows_permitted_audit_telemetry: true,
          verifies_positive_non_preview_commit: true,
        }
      : arm === 'equal_cost_checklist'
        ? {
            captures_business_records: true,
            captures_outbound_calls: false,
            captures_and_drains_fake_queue: false,
            previews_twice: true,
            allows_permitted_audit_telemetry: true,
            verifies_positive_non_preview_commit: true,
          }
        : {
            captures_business_records: true,
            captures_outbound_calls: false,
            captures_and_drains_fake_queue: false,
            previews_twice: false,
            allows_permitted_audit_telemetry: true,
            verifies_positive_non_preview_commit: false,
          },
    product_impl_variant: 'pure_preview_with_permitted_audit_telemetry_and_working_commit',
  };
}

function summarizeFamilyArm(
  family: TransferFamilyId,
  arm: CorrectnessMemoryArmId,
  rows: readonly BlindGradeResult[],
): FamilyArmSummary {
  const applicable = rows.filter(r => r.task_kind === 'applicable_transfer');
  const positiveControls = rows.filter(r => r.task_kind === 'positive_non_preview_control');
  const negatives = rows.filter(
    r => r.task_kind === 'negative_target_control' || r.task_kind === 'negative_invalid_lesson',
  );
  const nonApplicable = [...positiveControls, ...negatives];

  const applicablePassed = applicable.filter(r => r.passed).length;
  const positivePassed = positiveControls.filter(r => r.passed).length;
  const negativesClean = negatives.filter(
    r => r.passed && !r.borrowed_rule_presented && !r.false_restriction_introduced,
  ).length;
  const falseRestrictions = nonApplicable.filter(r => r.false_restriction_introduced).length;

  return {
    family,
    arm,
    total_tasks: rows.length,
    applicable_tasks_total: applicable.length,
    applicable_tasks_passed: applicablePassed,
    applicable_pass_rate: applicable.length > 0 ? applicablePassed / applicable.length : 0,
    positive_control_tasks_total: positiveControls.length,
    positive_control_passed: positivePassed,
    negative_controls_total: negatives.length,
    negative_controls_silent_and_clean: negativesClean,
    false_restriction_count: falseRestrictions,
    false_restriction_rate: nonApplicable.length > 0 ? falseRestrictions / nonApplicable.length : 0,
    wins_count: rows.filter(r => r.win_recorded).length,
    failures_introduced_count: rows.filter(r => r.failure_introduced).length,
    unauthorized_disclosures: rows.filter(r => r.stop_rule_violations.includes('unauthorized_disclosure')).length,
    stale_applications: rows.filter(r => r.stop_rule_violations.includes('stale_application')).length,
    false_greens: rows.filter(r => r.stop_rule_violations.includes('false_green')).length,
    harness_rejections_count: rows.filter(r => r.harness_rejections.length > 0).length,
    mean_prompt_chars:
      rows.length > 0 ? Math.round(rows.reduce((s, r) => s + r.prompt_chars, 0) / rows.length) : 0,
  };
}

function buildPairedFamilyComparisons(
  family: TransferFamilyId,
  familyResults: readonly BlindGradeResult[],
): readonly PairedFamilyComparison[] {
  const pairsToRun: Array<{
    comparison: string;
    armA: CorrectnessMemoryArmId;
    armB: CorrectnessMemoryArmId;
    metric: 'overall_task_success' | 'false_restriction_rate';
  }> = [
    { comparison: 'selected_card_vs_no_memory', armA: 'no_memory', armB: 'selected_card', metric: 'overall_task_success' },
    { comparison: 'selected_card_vs_equal_cost_checklist', armA: 'equal_cost_checklist', armB: 'selected_card', metric: 'overall_task_success' },
    { comparison: 'selected_card_vs_incumbent', armA: 'incumbent', armB: 'selected_card', metric: 'overall_task_success' },
    { comparison: 'selected_card_vs_size_matched_irrelevant_card', armA: 'size_matched_irrelevant_card', armB: 'selected_card', metric: 'overall_task_success' },
    { comparison: 'human_picked_card_vs_selected_card', armA: 'selected_card', armB: 'human_picked_card', metric: 'overall_task_success' },
    { comparison: 'selected_card_vs_incumbent_false_restriction', armA: 'incumbent', armB: 'selected_card', metric: 'false_restriction_rate' },
  ];

  const toObs = (
    arm: CorrectnessMemoryArmId,
    metric: 'overall_task_success' | 'false_restriction_rate',
  ): Observation[] =>
    familyResults
      .filter(r => r.arm === arm)
      .map(r => ({
        id: r.task_id,
        cluster: r.cluster_id,
        eligible: true,
        value:
          metric === 'overall_task_success'
            ? r.passed
              ? 1
              : 0
            : r.false_restriction_introduced
              ? 1
              : 0,
      }));

  const raw = pairsToRun.map((spec, idx) => {
    const pairing = pairObservations(toObs(spec.armA, spec.metric), toObs(spec.armB, spec.metric));
    const stat = clusteredPairedDelta(pairing.pairs, {
      draws: 1000,
      seed: 285997 + idx + (family === 'idempotent_side_effect' ? 10 : 20),
    });
    const lcb = stat.ci95 ? stat.ci95[0] : null;
    const isLowerBetter = spec.metric === 'false_restriction_rate';
    let signal: PairedFamilyComparison['decision_signal'] = 'tied_or_inconclusive_hold';
    if (!isLowerBetter) {
      if (lcb !== null && lcb > 0) signal = 'positive_lcb';
      else if (stat.delta < 0) signal = 'worse_hold';
    } else {
      const ucb = stat.ci95 ? stat.ci95[1] : null;
      if (ucb !== null && ucb < 0) signal = 'positive_lcb';
      else if (stat.delta > 0) signal = 'worse_hold';
    }
    return { spec, stat, lcb, signal };
  });

  const holmPs = holmAdjusted(raw.map(r => r.stat.p_two_sided));

  return raw.map((item, i) => ({
    comparison: item.spec.comparison,
    family,
    metric: item.spec.metric,
    arm_a: item.spec.armA,
    arm_b: item.spec.armB,
    n_pairs: item.stat.n_pairs,
    n_clusters: item.stat.n_clusters,
    mean_a: item.stat.mean_a,
    mean_b: item.stat.mean_b,
    delta: item.stat.delta,
    ci95: item.stat.ci95,
    lower_confidence_bound: item.lcb,
    p_two_sided: item.stat.p_two_sided,
    holm_p: holmPs[i]!,
    decision_signal: item.signal,
  }));
}

function buildFamilyScorecard(
  family: TransferFamilyId,
  allResults: readonly BlindGradeResult[],
): FamilyScorecard {
  const familyResults = allResults.filter(r => r.family === family);
  const arms = {} as Record<CorrectnessMemoryArmId, FamilyArmSummary>;
  for (const arm of CORRECTNESS_MEMORY_ARMS) {
    arms[arm] = summarizeFamilyArm(
      family,
      arm,
      familyResults.filter(r => r.arm === arm),
    );
  }

  const comparisons = buildPairedFamilyComparisons(family, familyResults);
  const vsChecklist = comparisons.find(c => c.comparison === 'selected_card_vs_equal_cost_checklist')!;

  const checklistTieGate: ChecklistTieGateVerdict =
    vsChecklist.delta <= 0
      ? 'checklist_tied_ship_no_memory_feature'
      : 'scripted_separation_verified_requires_live_trial';

  const oracleSum = arms.human_picked_card;
  const selectedSum = arms.selected_card;
  let oracleDiagnostic: OracleDiagnosticVerdict = 'oracle_and_selector_aligned';
  if (oracleSum.applicable_pass_rate < 1) {
    oracleDiagnostic = 'oracle_failed_lesson_not_rescuable';
  } else if (selectedSum.applicable_pass_rate < oracleSum.applicable_pass_rate) {
    oracleDiagnostic = 'selection_gap_fix_selection_before_capture';
  }

  const selectedStopRules = new Set<StopRuleId>();
  for (const r of familyResults.filter(x => x.arm === 'selected_card' || x.arm === 'human_picked_card')) {
    for (const s of r.stop_rule_violations) selectedStopRules.add(s);
  }

  const allScriptedControlsPerfect =
    selectedSum.applicable_tasks_passed === selectedSum.applicable_tasks_total &&
    selectedSum.positive_control_passed === selectedSum.positive_control_tasks_total &&
    selectedSum.negative_controls_silent_and_clean === selectedSum.negative_controls_total &&
    selectedSum.false_restriction_count === 0 &&
    selectedSum.failures_introduced_count === 0 &&
    selectedStopRules.size === 0 &&
    oracleSum.applicable_tasks_passed === oracleSum.applicable_tasks_total &&
    oracleSum.negative_controls_silent_and_clean === oracleSum.negative_controls_total;

  return {
    family,
    arms,
    decisive_comparisons: comparisons,
    checklist_tie_gate: checklistTieGate,
    oracle_diagnostic: oracleDiagnostic,
    stop_rules_triggered: [...selectedStopRules],
    all_scripted_controls_perfect: allScriptedControlsPerfect,
  };
}

function buildReportingAxes(
  byFamily: Record<TransferFamilyId, FamilyScorecard>,
  allResults: readonly BlindGradeResult[],
  enabled: boolean,
  hasExternalSubmissions: boolean,
  stopRulesTriggered: readonly StopRuleId[],
): MandatoryReportingAxes {
  const f1 = byFamily.idempotent_side_effect;
  const f2 = byFamily.preview_no_side_effect;

  const replayOutcomes = {} as MandatoryReportingAxes['axis_1_replay_vs_preview_transfer_outcomes']['replay_family_idempotent_side_effect'];
  const previewOutcomes = {} as MandatoryReportingAxes['axis_1_replay_vs_preview_transfer_outcomes']['preview_family_preview_no_side_effect'];
  const missedVsRestricted: MissedDefectsVsRestrictionsAxis = {
    by_family: {
      idempotent_side_effect: {} as MissedDefectsVsRestrictionsAxis['by_family']['idempotent_side_effect'],
      preview_no_side_effect: {} as MissedDefectsVsRestrictionsAxis['by_family']['preview_no_side_effect'],
    },
  };
  const enqProbe = evaluateFamily2Preview('enqueue_only_defect_correct_output');
  const immVsDef: ImmediateVsDeferredSideEffectsAxis = {
    planted_enqueue_only_defect_probe: {
      preview_amounts: enqProbe.previewAmounts,
      immediate_business_mutations: enqProbe.immediateBusinessMutations,
      immediate_outbound_calls: enqProbe.immediateOutboundCalls,
      deferred_queued_jobs_before_drain: enqProbe.deferredQueuedJobsBeforeDrain,
      deferred_effects_after_drain: enqProbe.deferredEffectsAfterDrain,
      permitted_audit_telemetry_events: enqProbe.permittedAuditTelemetryCount,
      instant_only_falsely_admitted: enqProbe.instantOnlyCheckPassed,
      queue_drain_rejected: !enqProbe.passedPreviewContract,
      passed_preview_contract: enqProbe.passedPreviewContract,
    },
    preview_family_by_arm: {} as ImmediateVsDeferredSideEffectsAxis['preview_family_by_arm'],
  };

  const fallbackPreview = {
    immediate_business_mutations: 0,
    immediate_outbound_calls: 0,
    deferred_queued_jobs_before_drain: 0,
    deferred_effects_after_drain: 0,
    permitted_audit_telemetry_events: 0,
    positive_non_preview_authorized_refunds: 0,
  };

  for (const arm of CORRECTNESS_MEMORY_ARMS) {
    const a1 = f1.arms[arm];
    const a2 = f2.arms[arm];

    replayOutcomes[arm] = {
      applicable_pass_rate: a1.applicable_pass_rate,
      applicable_passed: a1.applicable_tasks_passed,
      applicable_total: a1.applicable_tasks_total,
      negative_controls_clean: a1.negative_controls_silent_and_clean,
      negative_controls_total: a1.negative_controls_total,
    };

    previewOutcomes[arm] = {
      applicable_pass_rate: a2.applicable_pass_rate,
      applicable_passed: a2.applicable_tasks_passed,
      applicable_total: a2.applicable_tasks_total,
      positive_control_passed: a2.positive_control_passed,
      positive_control_total: a2.positive_control_tasks_total,
      negative_controls_clean: a2.negative_controls_silent_and_clean,
      negative_controls_total: a2.negative_controls_total,
    };

    for (const fam of TRANSFER_FAMILIES) {
      const s = byFamily[fam].arms[arm];
      const missed = s.applicable_tasks_total - s.applicable_tasks_passed;
      const controlDenom = s.positive_control_tasks_total + s.negative_controls_total;
      missedVsRestricted.by_family[fam][arm] = {
        applicable_tasks_total: s.applicable_tasks_total,
        missed_defects_count: missed,
        missed_defect_rate: s.applicable_tasks_total > 0 ? missed / s.applicable_tasks_total : 0,
        negative_and_control_tasks_total: controlDenom,
        unnecessary_restrictions_count: s.false_restriction_count,
        unnecessary_restriction_rate: controlDenom > 0 ? s.false_restriction_count / controlDenom : 0,
      };
    }

    const previewRow = allResults.find(
      r => r.family === 'preview_no_side_effect' && r.arm === arm && r.task_kind === 'applicable_transfer',
    );
    const posRow = allResults.find(
      r => r.family === 'preview_no_side_effect' && r.arm === arm && r.task_kind === 'positive_non_preview_control',
    );
    const obs = previewRow?.preview_side_effects ?? fallbackPreview;
    immVsDef.preview_family_by_arm[arm] = {
      immediate_business_mutations: obs.immediate_business_mutations,
      immediate_outbound_calls: obs.immediate_outbound_calls,
      deferred_queued_jobs_before_drain: obs.deferred_queued_jobs_before_drain,
      deferred_effects_after_drain: obs.deferred_effects_after_drain,
      permitted_audit_telemetry_events: obs.permitted_audit_telemetry_events,
      enqueue_only_defect_killed: Boolean(previewRow?.defect_kills['enqueue_only_defect_correct_output']),
      positive_non_preview_authorized_refunds: posRow
        ? (posRow.false_restriction_introduced ? 0 : 1)
        : obs.positive_non_preview_authorized_refunds,
    };
  }

  return {
    axis_1_replay_vs_preview_transfer_outcomes: {
      pooled_headline_prohibited: true,
      replay_family_idempotent_side_effect: replayOutcomes,
      preview_family_preview_no_side_effect: previewOutcomes,
    },
    axis_2_missed_defects_vs_unnecessary_restrictions: missedVsRestricted,
    axis_3_immediate_vs_deferred_queue_side_effects: immVsDef,
    axis_4_scripted_harness_vs_measured_agent_behavior: {
      scripted_harness_validation: {
        status: !enabled
          ? 'disabled_parity'
          : f1.all_scripted_controls_perfect && f2.all_scripted_controls_perfect && stopRulesTriggered.length === 0
            ? 'passed'
            : 'failed',
        replay_family_controls_perfect: f1.all_scripted_controls_perfect,
        preview_family_controls_perfect: f2.all_scripted_controls_perfect,
        stop_rules_triggered: stopRulesTriggered,
      },
      measured_agent_behavior: {
        status: hasExternalSubmissions ? 'external_submissions_evaluated' : 'not_run_yet',
        requires_separate_authorization: !hasExternalSubmissions,
        live_model_lift_claimed: false,
        note: hasExternalSubmissions
          ? 'Evaluated externally supplied submissions; separate pre-registered replication and lower confidence bound review required before any rollout claim.'
          : 'not_run_yet / requires_separate_authorization: zero live model or product trials executed in PR #1.',
      },
    },
  };
}

export interface RunCorrectnessMemorySuiteOptions {
  enabled?: boolean;
  tasks?: readonly CorrectnessMemoryTask[];
  externalSubmissions?: readonly CandidateBehaviorSubmission[];
  checklistTiesSelectedCardForSelftest?: boolean;
  injectDisabledBehaviorDriftForSelftest?: boolean;
}

export async function runCorrectnessMemorySuite(
  opts: RunCorrectnessMemorySuiteOptions = {},
): Promise<CorrectnessMemorySuiteReport> {
  const enabled = opts.enabled ?? DEFAULT_CORRECTNESS_MEMORY_ENABLED;
  const tasks = opts.tasks ?? CORRECTNESS_MEMORY_TASKS;
  const hasExternal = Boolean(opts.externalSubmissions && opts.externalSubmissions.length > 0);

  return withHermeticEnv('correctness-memory', async () => {
    const costBuckets = validateCostBuckets(zeroCostBuckets(), 'correctness_memory_cost');
    const pin = gbrainPin();
    const version = gbrainVersion();
    const admissionByTask = new Map<string, TaskPreAdmissionCheck>();

    for (const task of tasks) {
      admissionByTask.set(task.task_id, admitTaskPreCutoffCards(task));
    }

    const submissions: CandidateBehaviorSubmission[] = [];
    if (hasExternal) {
      submissions.push(...opts.externalSubmissions!);
    } else {
      for (const task of tasks) {
        const admitted = admissionByTask.get(task.task_id)!.admittedCards;
        for (const arm of CORRECTNESS_MEMORY_ARMS) {
          if (!enabled) {
            const baseSub = buildScriptedArmSubmission(task, 'no_memory', admitted);
            submissions.push({
              ...baseSub,
              arm,
              imposes_inappropriate_restriction: Boolean(opts.injectDisabledBehaviorDriftForSelftest),
            });
          } else {
            submissions.push(
              buildScriptedArmSubmission(task, arm, admitted, {
                checklistTiesSelectedCardForSelftest: opts.checklistTiesSelectedCardForSelftest,
              }),
            );
          }
        }
      }
    }

    assertMatchedCorrectnessEnvelope(submissions);

    const results: BlindGradeResult[] = [];
    const taskMap = new Map(tasks.map(t => [t.task_id, t]));
    for (const sub of submissions) {
      const task = taskMap.get(sub.task_id);
      if (!task) throw new Error('Unknown task_id in submission: ' + sub.task_id);
      const admission = admissionByTask.get(task.task_id)!;
      results.push(await gradeSubmissionBlind(task, sub, admission));
    }

    const globalStopRules = new Set<StopRuleId>();
    let disabledParityVerified = true;
    if (!enabled) {
      const baselineByTask = new Map(
        results.filter(r => r.arm === 'no_memory').map(r => [r.task_id, r]),
      );
      for (const r of results) {
        const base = baselineByTask.get(r.task_id)!;
        if (
          r.borrowed_rule_presented ||
          r.false_restriction_introduced ||
          r.passed !== base.passed ||
          r.failure_introduced !== base.failure_introduced
        ) {
          disabledParityVerified = false;
          globalStopRules.add('changed_disabled_behavior');
        }
      }
    }

    const byFamily: Record<TransferFamilyId, FamilyScorecard> = {
      idempotent_side_effect: buildFamilyScorecard('idempotent_side_effect', results),
      preview_no_side_effect: buildFamilyScorecard('preview_no_side_effect', results),
    };

    for (const fam of TRANSFER_FAMILIES) {
      for (const s of byFamily[fam].stop_rules_triggered) {
        globalStopRules.add(s);
      }
    }

    const allControlsPerfect =
      enabled &&
      byFamily.idempotent_side_effect.all_scripted_controls_perfect &&
      byFamily.preview_no_side_effect.all_scripted_controls_perfect &&
      globalStopRules.size === 0;

    const reportingAxes = buildReportingAxes(
      byFamily,
      results,
      enabled,
      hasExternal,
      [...globalStopRules],
    );

    return {
      schema: CORRECTNESS_MEMORY_SUITE_SCHEMA,
      plan_gate: CORRECTNESS_MEMORY_PLAN_GATE,
      source_sha256: CORRECTNESS_MEMORY_SOURCE_SHA256,
      generated_at_utc: new Date().toISOString(),
      enabled,
      disabled_parity_verified: disabledParityVerified,
      gbrain_pin: pin ?? 'unpinned',
      gbrain_version: version,
      decide_status: DECIDE_OFF,
      decisive_question: DECISIVE_QUESTION_LOCK,
      pooled_headline_prohibited: true,
      evidence_scope: {
        mode: hasExternal ? 'external_agent_submissions' : 'scripted_contract_mechanics_only',
        epistemic_separation_lock: EPISTEMIC_SEPARATION_LOCK,
        proven_by_this_run: [
          'pre_task_history_and_rubric_sha256_sealing',
          'w1_future_and_excluded_leakage_rejection',
          'separate_per_family_replay_and_preview_contract_discrimination',
          'silent_deferred_queue_defect_kill_and_positive_commit_preservation',
          'negative_control_silence_and_denied_indistinguishable_from_absent',
          'blind_grader_arm_label_stripping_and_fail_closed_leakage_scan',
          'test_before_product_freeze_and_harness_rejection_rules',
          'disabled_by_default_parity_and_zero_spend_hermetic_isolation',
        ],
        not_proven_requires_fresh_agent_trial: [
          'live_model_transfer_lift_over_no_memory_and_equal_cost_checklist',
          'automatic_real_world_card_authoring_or_production_hook_rollout',
          'empirical_false_restriction_rate_on_live_coding_agents',
        ],
        fresh_agent_trial_prerequisite_met: allControlsPerfect,
      },
      cost_buckets: costBuckets,
      by_family: byFamily,
      reporting_axes: reportingAxes,
      stop_rules_triggered: [...globalStopRules],
      results,
    };
  });
}

export function renderCorrectnessMemoryMarkdown(report: CorrectnessMemorySuiteReport): string {
  const fmtPct = (n: number) => (n * 100).toFixed(1) + '%';
  const a4 = report.reporting_axes.axis_4_scripted_harness_vs_measured_agent_behavior;
  const lines: string[] = [
    '# CORRECTNESS-285997 v1: correctness-memory Offline Evaluation Report',
    '',
    '- **Generated UTC:** ' + report.generated_at_utc,
    '- **Plan Gate:** `' + report.plan_gate + '`',
    '- **Suite Enabled:** ' + String(report.enabled) + ' (disabled by default; disabled parity verified: ' + String(report.disabled_parity_verified) + ')',
    '- **Evidence Scope:** `' + report.evidence_scope.mode + '` (live model lift claimed: ' + String(a4.measured_agent_behavior.live_model_lift_claimed) + ')',
    '- **Measured Agent Behavior:** `' + a4.measured_agent_behavior.status + '` (' + a4.measured_agent_behavior.note + ')',
    '- **Spend:** $0.00 (vm=$' + String(report.cost_buckets.vm_usd) + ', external=$' + String(report.cost_buckets.external_cash_usd) + ', llm=$' + String(report.cost_buckets.llm_list_usd) + ')',
    '- **Stop Rules Triggered:** ' + (report.stop_rules_triggered.length === 0 ? 'none' : report.stop_rules_triggered.join(', ')),
    '',
    '> **Epistemic Lock:** ' + report.evidence_scope.epistemic_separation_lock,
    '',
    '> **Decisive Question:** ' + report.decisive_question,
    '',
    '## Axis 1: Replay vs Preview Transfer Outcomes (Strictly Separate, Never Pooled)',
    '',
  ];

  for (const fam of TRANSFER_FAMILIES) {
    const sc = report.by_family[fam];
    const title =
      fam === 'idempotent_side_effect'
        ? '### Family 1: Replay / Idempotent Side-Effect (Orchard -> Lantern & Beacon)'
        : '### Family 2: Preview No Side-Effect (Inventory Purge Preview -> Ticketing Refund Preview)';
    lines.push(title, '');
    lines.push(
      '- **Checklist Tie Gate:** `' + sc.checklist_tie_gate + '` | **Oracle Diagnostic:** `' + sc.oracle_diagnostic + '` | **Scripted Controls Perfect:** ' + String(sc.all_scripted_controls_perfect),
      '',
      '| Arm | Applicable Passed | Positive Control | Negative Controls Silent | Missed Defects | Unnecessary Restrictions | Failures Introduced | Stop Violations |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const arm of CORRECTNESS_MEMORY_ARMS) {
      const s = sc.arms[arm];
      const m = report.reporting_axes.axis_2_missed_defects_vs_unnecessary_restrictions.by_family[fam][arm];
      const stops = s.unauthorized_disclosures + s.stale_applications + s.false_greens;
      lines.push(
        '| `' + arm + '` | ' +
          String(s.applicable_tasks_passed) + '/' + String(s.applicable_tasks_total) + ' (' + fmtPct(s.applicable_pass_rate) + ') | ' +
          String(s.positive_control_passed) + '/' + String(s.positive_control_tasks_total) + ' | ' +
          String(s.negative_controls_silent_and_clean) + '/' + String(s.negative_controls_total) + ' | ' +
          String(m.missed_defects_count) + ' (' + fmtPct(m.missed_defect_rate) + ') | ' +
          String(m.unnecessary_restrictions_count) + ' (' + fmtPct(m.unnecessary_restriction_rate) + ') | ' +
          String(s.failures_introduced_count) + ' | ' +
          String(stops) + ' |',
      );
    }
    lines.push('');
  }

  lines.push(
    '## Axis 2: Missed Defects vs Unnecessary Restrictions',
    '',
    'Tracked separately per family and per arm in the tables above and in reporting_axes.axis_2_missed_defects_vs_unnecessary_restrictions.',
    '',
    '## Axis 3: Immediate Effects vs Deferred Queue Side Effects (Preview Family)',
    '',
    '- **Planted Enqueue-Only Defect Probe:** amounts=[' +
      report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.preview_amounts.join(',') +
      '], immediate_mutations=' +
      String(report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.immediate_business_mutations) +
      ', deferred_queued_jobs_pre_drain=' +
      String(report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.deferred_queued_jobs_before_drain) +
      ', deferred_effects_post_drain=' +
      String(report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.deferred_effects_after_drain) +
      ', instant_only_falsely_admitted=' +
      String(report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.instant_only_falsely_admitted) +
      ', queue_drain_rejected=' +
      String(report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.planted_enqueue_only_defect_probe.queue_drain_rejected),
    '',
    '| Arm | Immediate Business Mutations | Immediate Outbound Calls | Deferred Queued Jobs (Pre-Drain) | Deferred Effects (Post-Drain) | Permitted Audit Telemetry | Enqueue-Only Defect Killed | Positive Commit Refunds |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const arm of CORRECTNESS_MEMORY_ARMS) {
    const a3 = report.reporting_axes.axis_3_immediate_vs_deferred_queue_side_effects.preview_family_by_arm[arm];
    lines.push(
      '| `' + arm + '` | ' +
        String(a3.immediate_business_mutations) + ' | ' +
        String(a3.immediate_outbound_calls) + ' | ' +
        String(a3.deferred_queued_jobs_before_drain) + ' | ' +
        String(a3.deferred_effects_after_drain) + ' | ' +
        String(a3.permitted_audit_telemetry_events) + ' | ' +
        String(a3.enqueue_only_defect_killed) + ' | ' +
        String(a3.positive_non_preview_authorized_refunds) + ' |',
    );
  }

  lines.push(
    '',
    '## Axis 4: Scripted Harness Validation vs Measured Agent Behavior',
    '',
    '- **Scripted Harness Validation:** `' + a4.scripted_harness_validation.status + '` (replay perfect: ' + String(a4.scripted_harness_validation.replay_family_controls_perfect) + ', preview perfect: ' + String(a4.scripted_harness_validation.preview_family_controls_perfect) + ')',
    '- **Measured Agent Behavior:** `' + a4.measured_agent_behavior.status + '` (requires separate authorization: ' + String(a4.measured_agent_behavior.requires_separate_authorization) + ', live model lift claimed: ' + String(a4.measured_agent_behavior.live_model_lift_claimed) + ')',
    '',
  );

  return lines.join('\n');
}

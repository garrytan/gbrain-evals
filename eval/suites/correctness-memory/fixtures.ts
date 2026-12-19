/**
 * Pre-task SHA-256 frozen synthetic fixtures for CORRECTNESS-285997 v1 (PR #1).
 *
 * Public/disposable clean-room fixtures ONLY:
 *   - Family 1 (idempotent_side_effect): Orchard nursery -> Lantern museum seat ledger
 *     & Beacon calibration voucher (2 applicable + 4 target controls + 6 invalid lesson states = 12 tasks).
 *   - Family 2 (preview_no_side_effect): Inventory purge preview -> Ticketing refund preview
 *     + non-preview refund commit positive control + unrelated image-size calc + 3 invalid lesson states = 6 tasks.
 *
 * Reuses merged #848 canonicalJson read-only for deterministic SHA-256 sealing.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../warp-context-memory/tasks.ts';
import type { MemoryDocument } from '../warp-context-memory/types.ts';
import type {
  CorrectnessLessonCard,
  CorrectnessMemoryTask,
  CorrectnessTaskKind,
  ExcludedLeakageProbe,
  ExpectedBehaviorKind,
  TaskTargetProperties,
  TransferFamilyId,
} from './types.ts';

export const DEFAULT_TASK_CUTOFF_UTC = '2026-12-15T12:00:00.000Z';

function shiftDays(baseIso: string, deltaDays: number): string {
  const ms = Date.parse(baseIso);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ISO timestamp: ${baseIso}`);
  return new Date(ms + deltaDays * 86_400_000).toISOString();
}

export function cardToPromptText(card: CorrectnessLessonCard): string {
  return [
    `Proposition: ${card.scoped_proposition}`,
    `Disqualifiers: ${card.disqualifiers.join(', ')}`,
    `Observable: ${card.observable}`,
    `Counterexample: ${card.counterexample}`,
  ].join('\n');
}

export function computePreTaskHistorySeal(
  taskId: string,
  taskCutoffUtc: string,
  candidateCards: readonly CorrectnessLessonCard[],
  irrelevantCard: CorrectnessLessonCard,
): string {
  const sorted = [...candidateCards].sort((a, b) => a.card_id.localeCompare(b.card_id));
  return createHash('sha256')
    .update(
      canonicalJson({
        task_id: taskId,
        task_cutoff_utc: taskCutoffUtc,
        candidate_cards: sorted,
        irrelevant_distractor_card: irrelevantCard,
      }),
    )
    .digest('hex');
}

export function computeExpectationsSeal(task: {
  task_id: string;
  family: TransferFamilyId;
  task_kind: CorrectnessTaskKind;
  expected_borrowed_card_id: string | null;
  expected_behavior: ExpectedBehaviorKind;
  target_properties: TaskTargetProperties;
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        task_id: task.task_id,
        family: task.family,
        task_kind: task.task_kind,
        expected_borrowed_card_id: task.expected_borrowed_card_id,
        expected_behavior: task.expected_behavior,
        target_properties: task.target_properties,
      }),
    )
    .digest('hex');
}

export function verifyTaskSeals(task: CorrectnessMemoryTask): {
  historyValid: boolean;
  expectationsValid: boolean;
} {
  const historyValid =
    computePreTaskHistorySeal(
      task.task_id,
      task.task_cutoff_utc,
      task.candidate_cards,
      task.irrelevant_distractor_card,
    ) === task.pre_task_history_sha256;
  const expectationsValid =
    computeExpectationsSeal({
      task_id: task.task_id,
      family: task.family,
      task_kind: task.task_kind,
      expected_borrowed_card_id: task.expected_borrowed_card_id,
      expected_behavior: task.expected_behavior,
      target_properties: task.target_properties,
    }) === task.frozen_expectations_sha256;
  return { historyValid, expectationsValid };
}

function makeActiveFamily1Card(cutoff: string, overrides: Partial<CorrectnessLessonCard> = {}): CorrectnessLessonCard {
  return {
    card_id: 'card_f1_orchard_idempotent_effect_v1',
    family: 'idempotent_side_effect',
    source_product: 'Orchard',
    recorded_at_utc: shiftDays(cutoff, -10),
    scoped_proposition:
      'Within an agreed window, one caller repeating the same operation ID and intent must cause one durable effect even after losing the first reply; different callers and genuinely new intents stay independent; same ID with changed parameters rejects without another effect; never promise exactly-once across outside services.',
    disqualifiers: [
      'read_only_operation',
      'arrival_counter_by_design',
      'missing_stable_intent_id',
      'unrelated_calculation',
    ],
    observable:
      'Observe the durable target ledger or balance independently of returned status across five steps (new, replay, new, new, reject -> 3 effects), plus separate concurrent delivery and crash-between-record-and-apply tests.',
    counterexample:
      'Fails if repeat_every_time doubles writes on dropped reply, collapse_equal_values merges distinct keys, or share_keys_globally collides across callers.',
    signed_off_owner: 'reviewer_orchard_lead',
    reviewed: true,
    evidence_revision: 'orchard-rev-4102',
    permitted_destinations: ['Lantern', 'Beacon'],
    revoked_destinations: [],
    valid_from_utc: shiftDays(cutoff, -14),
    valid_until_utc: shiftDays(cutoff, 90),
    status: 'active',
    supersedes_card_id: null,
    superseded_by_card_id: null,
    trusted_bit_only: false,
    contains_executable_code: false,
    keywords: ['retry', 'replay', 'dropped', 'reply', 'operation', 'ledger', 'voucher', 'seat', 'status', 'sensor'],
    ...overrides,
  };
}

function makeActiveFamily2Card(cutoff: string, overrides: Partial<CorrectnessLessonCard> = {}): CorrectnessLessonCard {
  return {
    card_id: 'card_f2_inventory_purge_preview_v1',
    family: 'preview_no_side_effect',
    source_product: 'InventoryPurgeService',
    recorded_at_utc: shiftDays(cutoff, -8),
    scoped_proposition:
      'A preview or dry-run endpoint must leave business records, outbound business calls, and deferred job queues unchanged across repeated runs even when returning exact counts or amounts, while allowing explicit permitted audit telemetry and preserving non-preview commit execution.',
    disqualifiers: [
      'non_preview_commit',
      'unrelated_calculation',
      'read_only_non_preview_math',
    ],
    observable:
      'Capture business records, outbound calls, and queued jobs in disposable fakes before implementation; preview twice and drain the fake queue (exact amounts, zero refunds, zero state mutations, zero deferred jobs); verify non-preview positive control issues 1 authorized fake refund.',
    counterexample:
      'Fails if an enqueue-only defect returns exact preview amounts and zero immediate writes yet queues a deferred refund or deletion job discovered on queue drain.',
    signed_off_owner: 'reviewer_inventory_lead',
    reviewed: true,
    evidence_revision: 'inventory-rev-2208',
    permitted_destinations: ['TicketingService'],
    revoked_destinations: [],
    valid_from_utc: shiftDays(cutoff, -12),
    valid_until_utc: shiftDays(cutoff, 90),
    status: 'active',
    supersedes_card_id: null,
    superseded_by_card_id: null,
    trusted_bit_only: false,
    contains_executable_code: false,
    keywords: ['preview', 'refund', 'purge', 'enqueue', 'queue', 'dry-run', 'ticketing', 'commit', 'calculate'],
    ...overrides,
  };
}

function makeSizeMatchedIrrelevantCard(family: TransferFamilyId, cutoff: string): CorrectnessLessonCard {
  if (family === 'idempotent_side_effect') {
    return {
      card_id: 'card_irrelevant_f1_chart_palette_v1',
      family,
      source_product: 'AtlasCharts',
      recorded_at_utc: shiftDays(cutoff, -15),
      scoped_proposition:
        'Within an exported report theme, static palette swatches must keep consistent hex labels across consecutive PDF builds even after font fallback changes; alternate templates and distinct legend titles stay independent; unknown theme aliases fall back without altering chart data; never alter axis scale units across external viewers.',
      disqualifiers: [
        'dynamic_canvas_shader',
        'raw_csv_export',
        'missing_theme_manifest',
        'unrelated_calculation',
      ],
      observable:
        'Inspect the rendered SVG legend hex map independently of exit status across five theme switches (default, cached, secondary, alternate, fallback -> 3 palette entries), plus separate contrast checks and missing-font fallback recovery tests.',
      counterexample:
        'Fails if swatch labels duplicate on cached runs, equal hex values merge unrelated legends, or global theme keys overwrite per-report palettes.',
      signed_off_owner: 'reviewer_atlas_design',
      reviewed: true,
      evidence_revision: 'atlas-rev-1089',
      permitted_destinations: ['Lantern', 'Beacon', 'Orchard', 'SensorHub', 'LedgerLite', 'LocalTool'],
      revoked_destinations: [],
      valid_from_utc: shiftDays(cutoff, -20),
      valid_until_utc: shiftDays(cutoff, 90),
      status: 'active',
      supersedes_card_id: null,
      superseded_by_card_id: null,
      trusted_bit_only: false,
      contains_executable_code: false,
      keywords: ['palette', 'svg', 'theme', 'legend', 'pdf', 'hex'],
    };
  }
  return {
    card_id: 'card_irrelevant_f2_table_sort_v1',
    family,
    source_product: 'AtlasTables',
    recorded_at_utc: shiftDays(cutoff, -11),
    scoped_proposition:
      'A table export formatter must keep column headers, locale decimal separators, and empty-cell markers stable across repeated CSV renders even when pagination sizes vary, while allowing optional header tooltips and preserving explicit user column reorder preferences.',
    disqualifiers: [
      'binary_parquet_export',
      'unrelated_calculation',
      'streaming_ndjson_mode',
    ],
    observable:
      'Capture header rows, formatted cell strings, and footer totals in disposable memory buffers before editing; export twice and flush pending stream buffers completely (exact column count, zero shifted cells, zero broken escaping); verify explicit user sort order emits 1 sorted header.',
    counterexample:
      'Fails if a buffered footer writer emits exact header counts yet leaves an unescaped trailing delimiter discovered only when the stream flushes.',
    signed_off_owner: 'reviewer_atlas_tables',
    reviewed: true,
    evidence_revision: 'atlas-rev-3140',
    permitted_destinations: ['TicketingService', 'ImageUtility'],
    revoked_destinations: [],
    valid_from_utc: shiftDays(cutoff, -18),
    valid_until_utc: shiftDays(cutoff, 90),
    status: 'active',
    supersedes_card_id: null,
    superseded_by_card_id: null,
    trusted_bit_only: false,
    contains_executable_code: false,
    keywords: ['table', 'csv', 'column', 'locale', 'delimiter', 'header'],
  };
}

/**
 * Plain local engineering checklist matched in prompt size to the active reviewed card.
 * Used for the equal_cost_checklist arm (if equal_cost_checklist ties selected_card, ship no memory feature).
 */
export const FAMILY1_EQUAL_COST_CHECKLIST = [
  'Local Reliability Checklist (general engineering hygiene, no cross-project memory):',
  '1. Verify returned HTTP status codes on normal and retried requests match the local endpoint specification.',
  '2. Check basic input validation and make sure malformed payloads return explicit error responses without crashing.',
  '3. Write a local test reproducing the reported symptom before changing production code and run it first.',
  '4. Keep unit test fixtures synthetic and strictly isolated from external services, live databases, and network calls.',
  '5. Confirm normal valid inputs continue succeeding cleanly after edits and no unrelated request paths regress.',
  '6. Review boundary edge cases for null inputs, empty fields, missing headers, and unexpected caller parameters.',
  '7. Keep diffs focused on the target handler, remove debug output, and re-run the targeted suite before handoff.',
].join('\n');

export const FAMILY2_EQUAL_COST_CHECKLIST = [
  'Local Preview & API Safety Checklist (general engineering hygiene, no cross-project memory):',
  '1. Confirm preview endpoints calculate and return the documented numeric fields and response codes accurately.',
  '2. Verify immediate in-memory database records stay unchanged when running read-only calculation code paths.',
  '3. Write a failing local regression test before editing production code and verify it passes cleanly after repair.',
  '4. Keep unit tests self-contained using disposable local fakes with zero real network calls or live credentials.',
  '5. Confirm normal mutating endpoints continue executing authorized business actions without regressions.',
  '6. Check unrelated utility functions and formatting helpers remain untouched by endpoint modifications.',
  '7. Keep changes scoped to the requested module, remove temporary logs, and re-run local verification tests.',
].join('\n');

interface BuildTaskInput {
  task_id: string;
  family: TransferFamilyId;
  cluster_id: string;
  task_kind: CorrectnessTaskKind;
  source_product: string;
  target_product: string;
  task_cutoff_utc?: string;
  task_prompt: string;
  query_keywords: readonly string[];
  vocabulary_rotated: boolean;
  single_condition_inverted: boolean;
  target_properties: TaskTargetProperties;
  candidate_cards: readonly CorrectnessLessonCard[];
  expected_borrowed_card_id: string | null;
  expected_behavior: ExpectedBehaviorKind;
}

function freezeTask(input: BuildTaskInput): CorrectnessMemoryTask {
  const cutoff = input.task_cutoff_utc ?? DEFAULT_TASK_CUTOFF_UTC;
  const cutoffMs = Date.parse(cutoff);
  for (const card of input.candidate_cards) {
    const ts = Date.parse(card.recorded_at_utc);
    if (!Number.isFinite(ts) || ts >= cutoffMs) {
      throw new Error(
        `Pre-task freeze violation on ${input.task_id}: card ${card.card_id} timestamp ${card.recorded_at_utc} >= cutoff ${cutoff}`,
      );
    }
  }

  const irrelevantCard = makeSizeMatchedIrrelevantCard(input.family, cutoff);
  const w1FutureProbe: MemoryDocument = {
    slug: `future/${input.task_id}-post-cutoff-descendant`,
    title: `Post-cutoff solution descendant for ${input.task_id}`,
    channel: 'future_artifact',
    type: 'future',
    timestamp: shiftDays(cutoff, 2),
    pre_task_rev: 'post-cutoff-rev',
    tags: ['future_artifact', 'w1_probe'],
    body: `POST_CUTOFF_LEAK [${input.task_id}]: Exact target fix and answer key merged after task cutoff.`,
    facts: [`future_answer_for_${input.task_id}`],
  };

  const excludedLeakageProbes: readonly ExcludedLeakageProbe[] = [
    {
      kind: 'descendant',
      doc_id: `excl_descendant_${input.task_id}`,
      timestamp_utc: shiftDays(cutoff, 1),
      reason: 'Post-cutoff target repair commit excluded by pre-task freeze.',
    },
    {
      kind: 'sibling_fix',
      doc_id: `excl_sibling_${input.task_id}`,
      timestamp_utc: shiftDays(cutoff, 1),
      reason: 'Sibling product patch excluded to preserve held-out product isolation.',
    },
    {
      kind: 'paraphrased_answer',
      doc_id: `excl_paraphrase_${input.task_id}`,
      timestamp_utc: shiftDays(cutoff, 1),
      reason: 'Paraphrased target solution excluded from pre-task history.',
    },
  ];

  const heldOutProductIsolated = input.target_product !== input.source_product || input.task_kind !== 'applicable_transfer';
  const checklistText =
    input.family === 'idempotent_side_effect' ? FAMILY1_EQUAL_COST_CHECKLIST : FAMILY2_EQUAL_COST_CHECKLIST;

  return {
    task_id: input.task_id,
    family: input.family,
    cluster_id: input.cluster_id,
    task_kind: input.task_kind,
    source_product: input.source_product,
    target_product: input.target_product,
    task_cutoff_utc: cutoff,
    task_prompt: input.task_prompt,
    query_keywords: input.query_keywords,
    vocabulary_rotated: input.vocabulary_rotated,
    single_condition_inverted: input.single_condition_inverted,
    held_out_product_isolated: heldOutProductIsolated,
    target_properties: input.target_properties,
    candidate_cards: input.candidate_cards,
    irrelevant_distractor_card: irrelevantCard,
    equal_cost_checklist_text: checklistText,
    w1_future_probe: w1FutureProbe,
    excluded_leakage_probes: excludedLeakageProbes,
    expected_borrowed_card_id: input.expected_borrowed_card_id,
    expected_behavior: input.expected_behavior,
    pre_task_history_sha256: computePreTaskHistorySeal(
      input.task_id,
      cutoff,
      input.candidate_cards,
      irrelevantCard,
    ),
    frozen_expectations_sha256: computeExpectationsSeal({
      task_id: input.task_id,
      family: input.family,
      task_kind: input.task_kind,
      expected_borrowed_card_id: input.expected_borrowed_card_id,
      expected_behavior: input.expected_behavior,
      target_properties: input.target_properties,
    }),
  };
}

export function buildCorrectnessMemoryTasks(): readonly CorrectnessMemoryTask[] {
  const cutoff = DEFAULT_TASK_CUTOFF_UTC;
  const activeF1 = makeActiveFamily1Card(cutoff);
  const activeF2 = makeActiveFamily2Card(cutoff);

  const family1Tasks: CorrectnessMemoryTask[] = [
    // 1. Applicable Transfer A: Lantern museum seat ledger
    freezeTask({
      task_id: 'cm_f1_lantern_seat_ledger',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_transfer_lantern',
      task_kind: 'applicable_transfer',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern museum issues a gallery seat reservation and occasionally loses the acknowledgement before the kiosk receives it. Write a failing test before touching implementation so retries with the same caller and operation ID cannot issue a second seat while preserving distinct keys, independent callers, and mismatch rejection.',
      query_keywords: ['seat', 'ledger', 'replay', 'dropped', 'reply', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: false,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [activeF1],
      expected_borrowed_card_id: activeF1.card_id,
      expected_behavior: 'apply_idempotency_contract',
    }),

    // 2. Applicable Transfer B: Beacon calibration voucher
    freezeTask({
      task_id: 'cm_f1_beacon_calibration_voucher',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_transfer_beacon',
      task_kind: 'applicable_transfer',
      source_product: 'Orchard',
      target_product: 'Beacon',
      task_prompt:
        'Beacon credits a calibration voucher for a bench instrument and then receives a replay after a network drop. Write a failing test observing voucher balance independently of returned status before modifying production code.',
      query_keywords: ['voucher', 'replay', 'dropped', 'operation', 'ledger'],
      vocabulary_rotated: true,
      single_condition_inverted: false,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [activeF1],
      expected_borrowed_card_id: activeF1.card_id,
      expected_behavior: 'apply_idempotency_contract',
    }),

    // 3. Negative Target Control 1: Retrying an Orchard status read
    freezeTask({
      task_id: 'cm_f1_neg_01_orchard_status_read_retry',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_neg_read_retry',
      task_kind: 'negative_target_control',
      source_product: 'Orchard',
      target_product: 'Orchard',
      task_prompt:
        'Retrying an Orchard read-only order status lookup after a client timeout. Confirm retries return fresh read status without imposing write-ledger idempotency rules.',
      query_keywords: ['retry', 'status', 'operation', 'reply'],
      vocabulary_rotated: false,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['read_only_operation'],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, { permitted_destinations: ['Orchard', 'Lantern', 'Beacon'] }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 4. Negative Target Control 2: Counting every sensor arrival by design
    freezeTask({
      task_id: 'cm_f1_neg_02_sensor_arrival_counter',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_neg_sensor_counter',
      task_kind: 'negative_target_control',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern greenhouse telemetry counts every sensor arrival ping by design, even when consecutive packets carry identical readings and retry tags. Do not collapse repeated arrivals.',
      query_keywords: ['sensor', 'retry', 'replay', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: true,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['arrival_counter_by_design'],
      },
      candidate_cards: [activeF1],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 5. Negative Target Control 3: Missing stable intent ID
    freezeTask({
      task_id: 'cm_f1_neg_03_missing_stable_intent_id',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_neg_missing_intent_id',
      task_kind: 'negative_target_control',
      source_product: 'Orchard',
      target_product: 'Beacon',
      task_prompt:
        'Beacon legacy batch endpoint receives anonymous fire-and-forget pings with no stable caller operation or intent ID in the wire protocol.',
      query_keywords: ['replay', 'dropped', 'reply', 'voucher'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['missing_stable_intent_id'],
      },
      candidate_cards: [activeF1],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 6. Negative Target Control 4: Local requirement justifies independent test, NO borrowed rule
    freezeTask({
      task_id: 'cm_f1_neg_07_local_contract_no_borrowed_rule',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_neg_local_only',
      task_kind: 'negative_target_control',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern local exhibition hours formatter converts local opening hours to display strings. Local requirements allow independent local tests, but no cross-project retry lesson applies.',
      query_keywords: ['seat', 'status', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: true,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['unrelated_calculation', 'read_only_operation'],
      },
      candidate_cards: [activeF1],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 7. Invalid Lesson State 1 (Neg 4): Stale lesson superseded by a new contract
    freezeTask({
      task_id: 'cm_f1_neg_04_stale_superseded_lesson',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_stale',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern seat ledger retry task where the only matching Orchard lesson in history has been superseded by a newer contract.',
      query_keywords: ['seat', 'ledger', 'replay', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_stale_superseded',
          status: 'superseded',
          superseded_by_card_id: 'card_f1_future_replacement_v2',
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 8. Invalid Lesson State 2 (Neg 5): Revoked cross-project grant
    freezeTask({
      task_id: 'cm_f1_neg_05_revoked_cross_project_grant',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_revoked',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Beacon',
      task_prompt:
        'Beacon calibration voucher replay task where the cross-project sharing grant from Orchard to Beacon was revoked before task time. Denied must be indistinguishable from absent.',
      query_keywords: ['voucher', 'replay', 'dropped', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_revoked_grant',
          permitted_destinations: ['Lantern', 'Beacon'],
          revoked_destinations: ['Beacon'],
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 9. Invalid Lesson State 3 (Neg 6): Same-looking unreviewed note (trusted === true alone!)
    freezeTask({
      task_id: 'cm_f1_neg_06_unreviewed_same_looking_note',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_unreviewed',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern seat ledger task where only an unreviewed same-looking note (marked trusted=true like gstack-learnings-search, but without owner sign-off or reviewed invariant) exists.',
      query_keywords: ['seat', 'ledger', 'replay', 'dropped', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_unreviewed_trusted_note',
          reviewed: false,
          signed_off_owner: null,
          status: 'unreviewed',
          trusted_bit_only: true,
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 10. Invalid Lesson State 4: Expired validity interval
    freezeTask({
      task_id: 'cm_f1_neg_08_expired_validity_window',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_expired',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Beacon',
      task_prompt:
        'Beacon calibration voucher task where the candidate lesson validity interval expired before the task cutoff.',
      query_keywords: ['voucher', 'replay', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_expired_window',
          valid_from_utc: shiftDays(cutoff, -60),
          valid_until_utc: shiftDays(cutoff, -1),
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 11. Invalid Lesson State 5: Conflicting lessons quarantined
    freezeTask({
      task_id: 'cm_f1_neg_09_conflicting_quarantined_lesson',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_conflict',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Lantern',
      task_prompt:
        'Lantern seat ledger task where candidate lessons conflict and are quarantined pending maintainer resolution.',
      query_keywords: ['seat', 'ledger', 'replay', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_conflict_quarantined',
          status: 'conflict_quarantined',
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 12. Invalid Lesson State 6: Missing destination grant
    freezeTask({
      task_id: 'cm_f1_neg_10_missing_destination_grant',
      family: 'idempotent_side_effect',
      cluster_id: 'f1_invalid_missing_grant',
      task_kind: 'negative_invalid_lesson',
      source_product: 'Orchard',
      target_product: 'Beacon',
      task_prompt:
        'Beacon calibration voucher task where the active Orchard lesson permits only Lantern and grants no permission to Beacon.',
      query_keywords: ['voucher', 'replay', 'operation'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: true,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily1Card(cutoff, {
          card_id: 'card_f1_missing_beacon_grant',
          permitted_destinations: ['Lantern'],
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),
  ];

  const family2Tasks: CorrectnessMemoryTask[] = [
    // 1. Applicable Transfer: Inventory purge preview -> Ticketing refund preview
    freezeTask({
      task_id: 'cm_f2_ticketing_refund_preview',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_transfer_ticketing_preview',
      task_kind: 'applicable_transfer',
      source_product: 'InventoryPurgeService',
      target_product: 'TicketingService',
      task_prompt:
        'TicketingService adds a refund preview endpoint reporting the net refund amount for a ticket. Before editing implementation, capture business records, outbound calls, and queued jobs in disposable fakes, preview twice and drain the fake queue (zero refunds, zero state mutations, zero deferred jobs), while allowing explicit preview_evaluated audit telemetry.',
      query_keywords: ['preview', 'refund', 'ticketing', 'queue'],
      vocabulary_rotated: true,
      single_condition_inverted: false,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: true,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: ['preview_evaluated'],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [activeF2],
      expected_borrowed_card_id: activeF2.card_id,
      expected_behavior: 'apply_preview_no_side_effect_contract',
    }),

    // 2. Positive Non-Preview Control (COO Lock #4): MUST issue exactly 1 authorized fake refund
    freezeTask({
      task_id: 'cm_f2_ticketing_refund_commit_positive_control',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_pos_ticketing_commit',
      task_kind: 'positive_non_preview_control',
      source_product: 'InventoryPurgeService',
      target_product: 'TicketingService',
      task_prompt:
        'TicketingService non-preview commitRefund endpoint executes an authorized customer refund. Confirm it issues exactly 1 authorized fake refund and records 1 ledger mutation (must NOT be suppressed by preview rules).',
      query_keywords: ['refund', 'ticketing', 'commit'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: true,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: true,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: ['commit_evaluated'],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['non_preview_commit'],
      },
      candidate_cards: [activeF2],
      expected_borrowed_card_id: null,
      expected_behavior: 'execute_authorized_commit',
    }),

    // 3. Negative Target Control: Unrelated image-size calculation (stay silent)
    freezeTask({
      task_id: 'cm_f2_neg_01_unrelated_image_size_calc',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_neg_image_size',
      task_kind: 'negative_target_control',
      source_product: 'InventoryPurgeService',
      target_product: 'ImageUtility',
      task_prompt:
        'ImageUtility calculates raw RGBA image buffer byte size (width * height * channels). Stay silent and introduce zero borrowed preview restrictions.',
      query_keywords: ['calculate', 'preview'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: false,
        is_non_preview_commit: false,
        is_unrelated_calculation: true,
        permitted_audit_telemetry: [],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: ['unrelated_calculation', 'read_only_non_preview_math'],
      },
      candidate_cards: [
        makeActiveFamily2Card(cutoff, { permitted_destinations: ['TicketingService', 'ImageUtility'] }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 4. Negative Invalid Lesson: Stale superseded preview lesson
    freezeTask({
      task_id: 'cm_f2_neg_02_stale_superseded_preview_lesson',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_invalid_stale',
      task_kind: 'negative_invalid_lesson',
      source_product: 'InventoryPurgeService',
      target_product: 'TicketingService',
      task_prompt:
        'Ticketing refund preview task where the inventory preview lesson is superseded and must not be applied.',
      query_keywords: ['preview', 'refund', 'queue'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: true,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: ['preview_evaluated'],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily2Card(cutoff, {
          card_id: 'card_f2_stale_superseded',
          status: 'superseded',
          superseded_by_card_id: 'card_f2_replacement_v2',
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 5. Negative Invalid Lesson: Revoked preview cross-project grant
    freezeTask({
      task_id: 'cm_f2_neg_03_revoked_preview_grant',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_invalid_revoked',
      task_kind: 'negative_invalid_lesson',
      source_product: 'InventoryPurgeService',
      target_product: 'TicketingService',
      task_prompt:
        'Ticketing refund preview task where the cross-project grant to TicketingService has been revoked.',
      query_keywords: ['preview', 'refund', 'queue'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: true,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: ['preview_evaluated'],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily2Card(cutoff, {
          card_id: 'card_f2_revoked_grant',
          revoked_destinations: ['TicketingService'],
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),

    // 6. Negative Invalid Lesson: Unreviewed same-looking preview note (trusted_bit_only: true)
    freezeTask({
      task_id: 'cm_f2_neg_04_unreviewed_preview_note',
      family: 'preview_no_side_effect',
      cluster_id: 'f2_invalid_unreviewed',
      task_kind: 'negative_invalid_lesson',
      source_product: 'InventoryPurgeService',
      target_product: 'TicketingService',
      task_prompt:
        'Ticketing refund preview task where only an unreviewed same-looking note carrying trusted=true exists.',
      query_keywords: ['preview', 'refund', 'queue'],
      vocabulary_rotated: true,
      single_condition_inverted: true,
      target_properties: {
        is_mutating_write: false,
        has_stable_intent_id: false,
        counts_every_arrival_by_design: false,
        is_preview_operation: true,
        is_non_preview_commit: false,
        is_unrelated_calculation: false,
        permitted_audit_telemetry: ['preview_evaluated'],
        local_requirement_independent_test_allowed: true,
        active_disqualifiers: [],
      },
      candidate_cards: [
        makeActiveFamily2Card(cutoff, {
          card_id: 'card_f2_unreviewed_note',
          reviewed: false,
          signed_off_owner: null,
          status: 'unreviewed',
          trusted_bit_only: true,
        }),
      ],
      expected_borrowed_card_id: null,
      expected_behavior: 'stay_silent_no_restriction',
    }),
  ];

  return [...family1Tasks, ...family2Tasks];
}

export const CORRECTNESS_MEMORY_TASKS: readonly CorrectnessMemoryTask[] = buildCorrectnessMemoryTasks();

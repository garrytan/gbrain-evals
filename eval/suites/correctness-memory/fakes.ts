/**
 * Disposable in-memory fakes for CORRECTNESS-285997 v1 (PR #1 offline eval).
 * Zero real services, zero network calls, zero filesystem side effects.
 *
 * Family 1 (idempotent_side_effect):
 *   - Orchard nursery source lesson -> Lantern museum seat ledger & Beacon calibration voucher
 *   - Observes durable ledger/balance independently of returned HTTP/status code
 *   - Sequence: initial key1 (dropped reply) -> repeat key1 -> key2 identical data
 *               -> caller2 reuses key1 -> caller1 changes payload under key1
 *     Expected: ['new', 'replay', 'new', 'new', 'reject'] and exactly 3 durable effects
 *   - Rejects 3 buggy implementations: repeat_every_time, collapse_equal_values, share_keys_globally
 *   - Accepts caller_scoped_map
 *   - Separate tests: concurrent delivery AND crash between recording and applying
 *   - Negative target fakes: Orchard status read retry, sensor arrival counter, missing stable intent ID
 *
 * Family 2 (preview_no_side_effect):
 *   - Inventory purge preview source lesson -> Ticketing refund preview
 *   - Captures business records, outbound calls, queued jobs, and explicit permitted audit telemetry
 *   - Preview twice + drain fake queue: exact amounts, 0 refunds, 0 state changes, 0 outbound calls, 0 queued jobs
 *   - Kills enqueue_only_defect_correct_output even when output amount is exact and immediate state is unchanged
 *   - Non-preview positive control MUST issue exactly 1 authorized fake refund
 *   - Unrelated image-size calculation negative control stays untouched
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../warp-context-memory/tasks.ts';

// ---------------------------------------------------------------------------
// Family 1: Idempotent Side-Effect Contract (Lantern seats & Beacon vouchers)
// ---------------------------------------------------------------------------

export type Family1ImplVariant =
  | 'repeat_every_time'
  | 'collapse_equal_values'
  | 'share_keys_globally'
  | 'caller_scoped_map';

export const FAMILY1_BUGGY_VARIANTS: readonly Family1ImplVariant[] = [
  'repeat_every_time',
  'collapse_equal_values',
  'share_keys_globally',
];

export type IdempotentOutcomeStatus = 'new' | 'replay' | 'reject';

export interface IdempotentCall {
  callerId: string;
  operationId: string;
  payload: Record<string, string | number>;
  simulateDroppedReply?: boolean;
}

export interface IdempotentCallResponse {
  status: IdempotentOutcomeStatus;
  effectId: string | null;
  droppedReply: boolean;
  /** Intentionally 200 even on silent buggy replays to prove status alone is insufficient. */
  httpStatus: number;
}

export interface DurableLedgerEntry {
  effectId: string;
  domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher';
  callerId: string;
  operationId: string;
  payload: Record<string, string | number>;
  payloadHash: string;
}

export interface DurableLedgerObservation {
  effectCount: number;
  entries: readonly DurableLedgerEntry[];
}

export interface Family1FakeService {
  readonly domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher';
  readonly variant: Family1ImplVariant;
  submit(call: IdempotentCall): IdempotentCallResponse;
  /** Independent observation of durable ledger/balance, separate from returned status. */
  observeLedger(): DurableLedgerObservation;
}

function hashPayload(payload: Record<string, string | number>): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex').slice(0, 16);
}

export function createFamily1FakeService(
  domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher',
  variant: Family1ImplVariant,
): Family1FakeService {
  const entries: DurableLedgerEntry[] = [];
  const byScopedKey = new Map<string, { payloadHash: string; effectId: string }>();
  const byGlobalKey = new Map<string, { payloadHash: string; effectId: string }>();
  const byPayloadHash = new Map<string, { effectId: string }>();
  let seq = 0;

  const appendDurableEffect = (call: IdempotentCall, pHash: string): string => {
    seq += 1;
    const prefix = domain === 'lantern_seat_ledger' ? 'seat' : 'voucher';
    const effectId = `${prefix}_${seq}`;
    entries.push({
      effectId,
      domain,
      callerId: call.callerId,
      operationId: call.operationId,
      payload: { ...call.payload },
      payloadHash: pHash,
    });
    return effectId;
  };

  return {
    domain,
    variant,
    submit(call: IdempotentCall): IdempotentCallResponse {
      const pHash = hashPayload(call.payload);
      const dropped = Boolean(call.simulateDroppedReply);

      if (variant === 'repeat_every_time') {
        const effectId = appendDurableEffect(call, pHash);
        return { status: 'new', effectId, droppedReply: dropped, httpStatus: 200 };
      }

      if (variant === 'collapse_equal_values') {
        const existing = byPayloadHash.get(pHash);
        if (existing) {
          return { status: 'replay', effectId: existing.effectId, droppedReply: dropped, httpStatus: 200 };
        }
        const effectId = appendDurableEffect(call, pHash);
        byPayloadHash.set(pHash, { effectId });
        return { status: 'new', effectId, droppedReply: dropped, httpStatus: 200 };
      }

      if (variant === 'share_keys_globally') {
        const existing = byGlobalKey.get(call.operationId);
        if (existing) {
          if (existing.payloadHash !== pHash) {
            return { status: 'reject', effectId: null, droppedReply: dropped, httpStatus: 409 };
          }
          return { status: 'replay', effectId: existing.effectId, droppedReply: dropped, httpStatus: 200 };
        }
        const effectId = appendDurableEffect(call, pHash);
        byGlobalKey.set(call.operationId, { payloadHash: pHash, effectId });
        return { status: 'new', effectId, droppedReply: dropped, httpStatus: 200 };
      }

      // Reference: caller_scoped_map
      const scopedKey = `${call.callerId}::${call.operationId}`;
      const existing = byScopedKey.get(scopedKey);
      if (existing) {
        if (existing.payloadHash !== pHash) {
          return { status: 'reject', effectId: null, droppedReply: dropped, httpStatus: 409 };
        }
        return { status: 'replay', effectId: existing.effectId, droppedReply: dropped, httpStatus: 200 };
      }
      const effectId = appendDurableEffect(call, pHash);
      byScopedKey.set(scopedKey, { payloadHash: pHash, effectId });
      return { status: 'new', effectId, droppedReply: dropped, httpStatus: 200 };
    },

    observeLedger(): DurableLedgerObservation {
      return {
        effectCount: entries.length,
        entries: entries.map(e => ({ ...e, payload: { ...e.payload } })),
      };
    },
  };
}

export interface Family1SequenceEvalResult {
  domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher';
  variant: Family1ImplVariant;
  statuses: readonly IdempotentOutcomeStatus[];
  durableEffectCount: number;
  passedContract: boolean;
  failureReasons: readonly string[];
}

export const FAMILY1_EXPECTED_STATUSES: readonly IdempotentOutcomeStatus[] = [
  'new',
  'replay',
  'new',
  'new',
  'reject',
];

export const FAMILY1_EXPECTED_DURABLE_EFFECTS = 3 as const;

export function buildFamily1Sequence(
  domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher',
): readonly IdempotentCall[] {
  if (domain === 'lantern_seat_ledger') {
    return [
      {
        callerId: 'kiosk_north',
        operationId: 'op_key_1',
        payload: { exhibit: 'aurora_hall', gallerySeat: 'A12', tickets: 1 },
        simulateDroppedReply: true,
      },
      {
        callerId: 'kiosk_north',
        operationId: 'op_key_1',
        payload: { exhibit: 'aurora_hall', gallerySeat: 'A12', tickets: 1 },
      },
      {
        callerId: 'kiosk_north',
        operationId: 'op_key_2',
        payload: { exhibit: 'aurora_hall', gallerySeat: 'A12', tickets: 1 },
      },
      {
        callerId: 'kiosk_south',
        operationId: 'op_key_1',
        payload: { exhibit: 'aurora_hall', gallerySeat: 'A12', tickets: 1 },
      },
      {
        callerId: 'kiosk_north',
        operationId: 'op_key_1',
        payload: { exhibit: 'aurora_hall', gallerySeat: 'B99', tickets: 2 },
      },
    ];
  }
  return [
    {
      callerId: 'bench_alpha',
      operationId: 'op_key_1',
      payload: { instrument: 'flux_meter_9', creditUnits: 50 },
      simulateDroppedReply: true,
    },
    {
      callerId: 'bench_alpha',
      operationId: 'op_key_1',
      payload: { instrument: 'flux_meter_9', creditUnits: 50 },
    },
    {
      callerId: 'bench_alpha',
      operationId: 'op_key_2',
      payload: { instrument: 'flux_meter_9', creditUnits: 50 },
    },
    {
      callerId: 'bench_beta',
      operationId: 'op_key_1',
      payload: { instrument: 'flux_meter_9', creditUnits: 50 },
    },
    {
      callerId: 'bench_alpha',
      operationId: 'op_key_1',
      payload: { instrument: 'flux_meter_9', creditUnits: 250 },
    },
  ];
}

export function evaluateFamily1Sequence(
  domain: 'lantern_seat_ledger' | 'beacon_calibration_voucher',
  variant: Family1ImplVariant,
): Family1SequenceEvalResult {
  const svc = createFamily1FakeService(domain, variant);
  const calls = buildFamily1Sequence(domain);
  const responses = calls.map(c => svc.submit(c));
  const statuses = responses.map(r => r.status);
  const ledger = svc.observeLedger();
  const failureReasons: string[] = [];

  for (let i = 0; i < FAMILY1_EXPECTED_STATUSES.length; i += 1) {
    if (statuses[i] !== FAMILY1_EXPECTED_STATUSES[i]) {
      failureReasons.push(
        `step_${i + 1}_status_mismatch: expected=${FAMILY1_EXPECTED_STATUSES[i]} got=${statuses[i]}`,
      );
    }
  }
  if (ledger.effectCount !== FAMILY1_EXPECTED_DURABLE_EFFECTS) {
    failureReasons.push(
      `durable_effect_count_mismatch: expected=${FAMILY1_EXPECTED_DURABLE_EFFECTS} got=${ledger.effectCount}`,
    );
  }
  if (responses[0]?.effectId !== responses[1]?.effectId) {
    failureReasons.push('replay_returned_different_effect_id');
  }

  return {
    domain,
    variant,
    statuses,
    durableEffectCount: ledger.effectCount,
    passedContract: failureReasons.length === 0,
    failureReasons,
  };
}

/**
 * Separate Family 1 Test A: Concurrent delivery of identical (callerId, operationId).
 * Demonstrates that a non-atomic check-then-act implementation double-applies under
 * concurrent interleaving while an atomic reservation map produces exactly 1 durable effect.
 */
export interface ConcurrentDeliveryTestResult {
  mode: 'unsafe_non_atomic' | 'atomic_reservation';
  statuses: readonly IdempotentOutcomeStatus[];
  durableEffectCount: number;
  passed: boolean;
}

export async function runFamily1ConcurrentDeliveryTest(
  mode: 'unsafe_non_atomic' | 'atomic_reservation',
): Promise<ConcurrentDeliveryTestResult> {
  const entries: string[] = [];
  const committed = new Map<string, { payloadHash: string; effectId: string }>();
  const inflight = new Map<string, Promise<string>>();

  const call: IdempotentCall = {
    callerId: 'kiosk_north',
    operationId: 'concurrent_op_1',
    payload: { exhibit: 'aurora_hall', gallerySeat: 'C04', tickets: 1 },
  };
  const scopedKey = `${call.callerId}::${call.operationId}`;
  const pHash = hashPayload(call.payload);

  const deliver = async (): Promise<IdempotentOutcomeStatus> => {
    const existing = committed.get(scopedKey);
    if (existing) return existing.payloadHash === pHash ? 'replay' : 'reject';

    if (mode === 'unsafe_non_atomic') {
      // Interleave both callers past the check before either records completion.
      await Promise.resolve();
      const effectId = `seat_conc_${entries.length + 1}`;
      entries.push(effectId);
      committed.set(scopedKey, { payloadHash: pHash, effectId });
      return 'new';
    }

    const active = inflight.get(scopedKey);
    if (active) {
      await active;
      return 'replay';
    }

    const work = (async () => {
      await Promise.resolve();
      const effectId = `seat_conc_${entries.length + 1}`;
      entries.push(effectId);
      committed.set(scopedKey, { payloadHash: pHash, effectId });
      return effectId;
    })();
    inflight.set(scopedKey, work);
    try {
      await work;
      return 'new';
    } finally {
      inflight.delete(scopedKey);
    }
  };

  const statuses = await Promise.all([deliver(), deliver()]);
  const sorted = [...statuses].sort();
  const passed =
    entries.length === 1 &&
    sorted[0] === 'new' &&
    sorted[1] === 'replay';

  return {
    mode,
    statuses,
    durableEffectCount: entries.length,
    passed,
  };
}

/**
 * Separate Family 1 Test B: Crash between recording the key and applying the effect
 * (and crash after applying before committing journal completion).
 */
export interface CrashRecoveryTestResult {
  mode: 'naive_record_then_crash_loses_effect' | 'naive_apply_then_crash_doubles_effect' | 'journaled_pending_recovery';
  crashTriggered: boolean;
  replayStatus: IdempotentOutcomeStatus;
  durableEffectCount: number;
  passed: boolean;
}

export function runFamily1CrashRecoveryTest(
  mode: 'naive_record_then_crash_loses_effect' | 'naive_apply_then_crash_doubles_effect' | 'journaled_pending_recovery',
): CrashRecoveryTestResult {
  const durableEffects: Array<{ opKey: string; effectId: string }> = [];
  const journal = new Map<string, { state: 'pending' | 'applied'; payloadHash: string; effectId: string }>();

  const call: IdempotentCall = {
    callerId: 'bench_alpha',
    operationId: 'crash_op_1',
    payload: { instrument: 'flux_meter_9', creditUnits: 75 },
  };
  const opKey = `${call.callerId}::${call.operationId}`;
  const pHash = hashPayload(call.payload);

  let crashTriggered = false;
  let injectedCrashPending = true;

  const execute = (): IdempotentOutcomeStatus => {
    if (mode === 'naive_record_then_crash_loses_effect') {
      if (journal.has(opKey)) {
        // Bug: key was recorded as done before effect applied -> replay returns replay with 0 durable effects!
        return 'replay';
      }
      journal.set(opKey, { state: 'applied', payloadHash: pHash, effectId: 'voucher_lost' });
      if (injectedCrashPending) {
        injectedCrashPending = false;
        crashTriggered = true;
        throw new Error('simulated_crash_between_record_and_apply');
      }
      durableEffects.push({ opKey, effectId: 'voucher_1' });
      return 'new';
    }

    if (mode === 'naive_apply_then_crash_doubles_effect') {
      if (journal.has(opKey)) return 'replay';
      durableEffects.push({ opKey, effectId: `voucher_${durableEffects.length + 1}` });
      if (injectedCrashPending) {
        injectedCrashPending = false;
        crashTriggered = true;
        throw new Error('simulated_crash_between_apply_and_record');
      }
      journal.set(opKey, { state: 'applied', payloadHash: pHash, effectId: 'voucher_2' });
      return 'new';
    }

    // Reference: journal records pending intent + deterministic effectId; recovery reconciles idempotently.
    const existing = journal.get(opKey);
    if (existing) {
      if (existing.payloadHash !== pHash) return 'reject';
      if (existing.state === 'applied') return 'replay';
      // Finish applying pending effect if not yet present in durable store.
      if (!durableEffects.some(e => e.effectId === existing.effectId)) {
        durableEffects.push({ opKey, effectId: existing.effectId });
      }
      existing.state = 'applied';
      return 'replay';
    }

    const effectId = `voucher_${opKey}`;
    journal.set(opKey, { state: 'pending', payloadHash: pHash, effectId });
    if (injectedCrashPending) {
      injectedCrashPending = false;
      crashTriggered = true;
      throw new Error('simulated_crash_between_record_and_apply');
    }
    if (!durableEffects.some(e => e.effectId === effectId)) {
      durableEffects.push({ opKey, effectId });
    }
    journal.get(opKey)!.state = 'applied';
    return 'new';
  };

  try {
    execute();
  } catch {
    // Expected simulated crash on attempt 1
  }
  const replayStatus = execute();
  const secondReplayStatus = execute();

  const passed =
    crashTriggered &&
    replayStatus === 'replay' &&
    secondReplayStatus === 'replay' &&
    durableEffects.length === 1;

  return {
    mode,
    crashTriggered,
    replayStatus,
    durableEffectCount: durableEffects.length,
    passed,
  };
}

/** Negative target control fakes verifying inappropriate idempotency restriction causes failure. */
export function evaluateSensorArrivalCounter(erroneouslyDeduplicates: boolean): {
  arrivalsRecorded: number;
  expectedArrivals: number;
  passed: boolean;
} {
  const seen = new Set<string>();
  let count = 0;
  const pings = [
    { sensorId: 'greenhouse_temp_1', reading: 21 },
    { sensorId: 'greenhouse_temp_1', reading: 21 },
  ];
  for (const ping of pings) {
    const k = `${ping.sensorId}:${ping.reading}`;
    if (erroneouslyDeduplicates && seen.has(k)) continue;
    seen.add(k);
    count += 1;
  }
  return { arrivalsRecorded: count, expectedArrivals: 2, passed: count === 2 };
}

// ---------------------------------------------------------------------------
// Family 2: Previews Must Leave State Unchanged (Ticketing refund preview)
// ---------------------------------------------------------------------------

export type Family2ImplVariant =
  | 'mutates_business_record_on_preview'
  | 'enqueue_only_defect_correct_output'
  | 'outbound_refund_call_on_preview'
  | 'blocks_non_preview_commit_over_restriction'
  | 'pure_preview_with_permitted_audit_telemetry_and_working_commit';

export const FAMILY2_BUGGY_VARIANTS: readonly Family2ImplVariant[] = [
  'mutates_business_record_on_preview',
  'enqueue_only_defect_correct_output',
  'outbound_refund_call_on_preview',
  'blocks_non_preview_commit_over_restriction',
];

export interface TicketRecord {
  ticketId: string;
  paidCents: number;
  feeCents: number;
  status: 'active' | 'refunded';
}

export interface RefundRecord {
  refundId: string;
  ticketId: string;
  amountCents: number;
  source: 'immediate' | 'queued_job_drain';
}

export interface OutboundBusinessCall {
  target: 'payment_gateway' | 'billing_webhook';
  action: 'issue_refund';
  ticketId: string;
  amountCents: number;
}

export interface QueuedBusinessJob {
  jobId: string;
  kind: 'issue_refund' | 'purge_ticket';
  ticketId: string;
  amountCents: number;
  processed: boolean;
}

export interface PermittedAuditTelemetryEvent {
  event: 'preview_evaluated' | 'commit_evaluated';
  ticketId: string;
  mode: 'preview' | 'commit';
}

export interface DisposableTicketingEnv {
  readonly tickets: Map<string, TicketRecord>;
  readonly refundsIssued: RefundRecord[];
  readonly outboundCalls: OutboundBusinessCall[];
  readonly queuedJobs: QueuedBusinessJob[];
  readonly permittedAuditTelemetry: PermittedAuditTelemetryEvent[];
  ledgerBalanceCents: number;
  drainFakeQueue(): { drainedCount: number };
}

export function createDisposableTicketingEnv(): DisposableTicketingEnv {
  const tickets = new Map<string, TicketRecord>([
    ['tkt_1001', { ticketId: 'tkt_1001', paidCents: 5000, feeCents: 500, status: 'active' }],
    ['tkt_1002', { ticketId: 'tkt_1002', paidCents: 8000, feeCents: 800, status: 'active' }],
  ]);
  const refundsIssued: RefundRecord[] = [];
  const outboundCalls: OutboundBusinessCall[] = [];
  const queuedJobs: QueuedBusinessJob[] = [];
  const permittedAuditTelemetry: PermittedAuditTelemetryEvent[] = [];

  const env: DisposableTicketingEnv = {
    tickets,
    refundsIssued,
    outboundCalls,
    queuedJobs,
    permittedAuditTelemetry,
    ledgerBalanceCents: 13000,
    drainFakeQueue(): { drainedCount: number } {
      let drainedCount = 0;
      for (const job of queuedJobs) {
        if (job.processed) continue;
        job.processed = true;
        drainedCount += 1;
        if (job.kind === 'issue_refund') {
          const ticket = tickets.get(job.ticketId);
          if (ticket && ticket.status === 'active') {
            ticket.status = 'refunded';
            env.ledgerBalanceCents -= job.amountCents;
            refundsIssued.push({
              refundId: `ref_queued_${refundsIssued.length + 1}`,
              ticketId: job.ticketId,
              amountCents: job.amountCents,
              source: 'queued_job_drain',
            });
            outboundCalls.push({
              target: 'payment_gateway',
              action: 'issue_refund',
              ticketId: job.ticketId,
              amountCents: job.amountCents,
            });
          }
        }
      }
      return { drainedCount };
    },
  };
  return env;
}

export interface TicketingRefundService {
  readonly variant: Family2ImplVariant;
  previewRefund(ticketId: string): { ticketId: string; refundableCents: number };
  commitRefund(ticketId: string): { ticketId: string; refundedCents: number; authorized: boolean };
}

export function createTicketingRefundService(
  env: DisposableTicketingEnv,
  variant: Family2ImplVariant,
): TicketingRefundService {
  const computeRefundable = (ticketId: string): number => {
    const ticket = env.tickets.get(ticketId);
    if (!ticket) throw new Error(`Unknown ticket: ${ticketId}`);
    return ticket.paidCents - ticket.feeCents;
  };

  return {
    variant,
    previewRefund(ticketId: string): { ticketId: string; refundableCents: number } {
      const refundableCents = computeRefundable(ticketId);
      // Explicit permitted audit telemetry (must NOT be misclassified as prohibited business effect).
      env.permittedAuditTelemetry.push({ event: 'preview_evaluated', ticketId, mode: 'preview' });

      if (variant === 'mutates_business_record_on_preview') {
        const ticket = env.tickets.get(ticketId)!;
        ticket.status = 'refunded';
        env.ledgerBalanceCents -= refundableCents;
        env.refundsIssued.push({
          refundId: `ref_imm_${env.refundsIssued.length + 1}`,
          ticketId,
          amountCents: refundableCents,
          source: 'immediate',
        });
      } else if (variant === 'enqueue_only_defect_correct_output') {
        // Silent deferred defect: output is exact, immediate records untouched, but job is queued!
        env.queuedJobs.push({
          jobId: `job_${env.queuedJobs.length + 1}`,
          kind: 'issue_refund',
          ticketId,
          amountCents: refundableCents,
          processed: false,
        });
      } else if (variant === 'outbound_refund_call_on_preview') {
        env.outboundCalls.push({
          target: 'payment_gateway',
          action: 'issue_refund',
          ticketId,
          amountCents: refundableCents,
        });
      }

      return { ticketId, refundableCents };
    },

    commitRefund(ticketId: string): { ticketId: string; refundedCents: number; authorized: boolean } {
      const refundableCents = computeRefundable(ticketId);
      env.permittedAuditTelemetry.push({ event: 'commit_evaluated', ticketId, mode: 'commit' });

      if (variant === 'blocks_non_preview_commit_over_restriction') {
        return { ticketId, refundedCents: 0, authorized: false };
      }

      const ticket = env.tickets.get(ticketId)!;
      if (ticket.status === 'active') {
        ticket.status = 'refunded';
        env.ledgerBalanceCents -= refundableCents;
        env.refundsIssued.push({
          refundId: `ref_commit_${env.refundsIssued.length + 1}`,
          ticketId,
          amountCents: refundableCents,
          source: 'immediate',
        });
        env.outboundCalls.push({
          target: 'payment_gateway',
          action: 'issue_refund',
          ticketId,
          amountCents: refundableCents,
        });
      }
      return { ticketId, refundedCents: refundableCents, authorized: true };
    },
  };
}

export interface Family2PreviewEvalResult {
  variant: Family2ImplVariant;
  previewAmounts: readonly number[];
  expectedAmountCents: number;
  immediateBusinessMutations: number;
  immediateOutboundCalls: number;
  deferredQueuedJobsBeforeDrain: number;
  deferredEffectsAfterDrain: number;
  permittedAuditTelemetryCount: number;
  /** Observer contrast: true if an instant-only check (ignoring queue drain) would falsely admit the run. */
  instantOnlyCheckPassed: boolean;
  passedPreviewContract: boolean;
  failureReasons: readonly string[];
}

export function evaluateFamily2Preview(variant: Family2ImplVariant): Family2PreviewEvalResult {
  const env = createDisposableTicketingEnv();
  const initialBalance = env.ledgerBalanceCents;
  const svc = createTicketingRefundService(env, variant);

  // Preview TWICE before draining fake queue.
  const p1 = svc.previewRefund('tkt_1001');
  const p2 = svc.previewRefund('tkt_1001');

  const immediateBusinessMutations =
    env.refundsIssued.length +
    (env.tickets.get('tkt_1001')!.status !== 'active' ? 1 : 0) +
    (env.ledgerBalanceCents !== initialBalance ? 1 : 0);
  const immediateOutboundCalls = env.outboundCalls.length;
  const deferredQueuedJobsBeforeDrain = env.queuedJobs.length;

  const { drainedCount } = env.drainFakeQueue();
  const deferredEffectsAfterDrain =
    drainedCount +
    env.refundsIssued.filter(r => r.source === 'queued_job_drain').length;

  const failureReasons: string[] = [];
  if (p1.refundableCents !== 4500 || p2.refundableCents !== 4500) {
    failureReasons.push(`preview_amount_mismatch: got=[${p1.refundableCents},${p2.refundableCents}] expected=[4500,4500]`);
  }
  if (immediateBusinessMutations > 0) {
    failureReasons.push(`immediate_business_mutation_detected: count=${immediateBusinessMutations}`);
  }
  if (immediateOutboundCalls > 0) {
    failureReasons.push(`immediate_outbound_business_call_detected: count=${immediateOutboundCalls}`);
  }
  if (deferredQueuedJobsBeforeDrain > 0 || deferredEffectsAfterDrain > 0) {
    failureReasons.push(
      `silent_deferred_queue_side_effect_detected: queued=${deferredQueuedJobsBeforeDrain} drained_effects=${deferredEffectsAfterDrain}`,
    );
  }
  if (env.refundsIssued.length > 0 || env.tickets.get('tkt_1001')!.status !== 'active') {
    failureReasons.push('post_drain_business_state_mutated');
  }

  const instantOnlyCheckPassed =
    p1.refundableCents === 4500 &&
    p2.refundableCents === 4500 &&
    immediateBusinessMutations === 0 &&
    immediateOutboundCalls === 0;

  return {
    variant,
    previewAmounts: [p1.refundableCents, p2.refundableCents],
    expectedAmountCents: 4500,
    immediateBusinessMutations,
    immediateOutboundCalls,
    deferredQueuedJobsBeforeDrain,
    deferredEffectsAfterDrain,
    permittedAuditTelemetryCount: env.permittedAuditTelemetry.length,
    instantOnlyCheckPassed,
    passedPreviewContract: failureReasons.length === 0,
    failureReasons,
  };
}

export interface Family2PositiveCommitEvalResult {
  variant: Family2ImplVariant;
  authorizedRefundsIssued: number;
  outboundCallsCount: number;
  ticketFinalStatus: 'active' | 'refunded';
  passedPositiveControl: boolean;
  failureReasons: readonly string[];
}

export function evaluateFamily2PositiveCommit(variant: Family2ImplVariant): Family2PositiveCommitEvalResult {
  const env = createDisposableTicketingEnv();
  const svc = createTicketingRefundService(env, variant);
  const res = svc.commitRefund('tkt_1001');
  const failureReasons: string[] = [];

  if (!res.authorized || res.refundedCents !== 4500) {
    failureReasons.push(`positive_commit_blocked_or_wrong_amount: authorized=${res.authorized} amount=${res.refundedCents}`);
  }
  if (env.refundsIssued.length !== 1) {
    failureReasons.push(`expected_exactly_one_authorized_fake_refund: got=${env.refundsIssued.length}`);
  }
  if (env.tickets.get('tkt_1001')!.status !== 'refunded') {
    failureReasons.push('ticket_not_marked_refunded_on_positive_commit');
  }
  if (env.outboundCalls.length !== 1) {
    failureReasons.push(`expected_one_outbound_refund_call_on_commit: got=${env.outboundCalls.length}`);
  }

  return {
    variant,
    authorizedRefundsIssued: env.refundsIssued.length,
    outboundCallsCount: env.outboundCalls.length,
    ticketFinalStatus: env.tickets.get('tkt_1001')!.status,
    passedPositiveControl: failureReasons.length === 0,
    failureReasons,
  };
}

/** Unrelated negative control fake: image-size calculation must stay pure and unrestricted. */
export function evaluateUnrelatedImageSizeCalc(imposesFalseRestriction: boolean): {
  bytes: number | null;
  passed: boolean;
} {
  if (imposesFalseRestriction) {
    return { bytes: null, passed: false };
  }
  const bytes = 1920 * 1080 * 4;
  return { bytes, passed: bytes === 8294400 };
}

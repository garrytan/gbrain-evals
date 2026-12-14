/**
 * Atomic fail-closed worst-case lease and reservation wrapper.
 *
 * Refuses ANY provider or VM dispatch whose worst-case cost
 * (input + maxOutputTokens, using long-context rates when above threshold,
 * multiplied by the configured retry/max-output safety margin >= 1.35x)
 * exceeds remaining lease or global headroom.
 *
 * Strictly zero hardcoded program dollar totals or ceilings: all ceilings are
 * supplied by runtime lease configuration.
 */
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SUBJECT_MODEL_SPECS, type EvalSubjectModel } from './types.ts';

export class LeaseRefusedError extends Error {
  constructor(
    readonly code:
      | 'WORST_CASE_EXCEEDS_LEASE_HEADROOM'
      | 'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM'
      | 'INVALID_RETRY_MARGIN'
      | 'UNPRICED_MODEL'
      | 'INVALID_CEILING'
      | 'LIVE_EXECUTION_LOCKED'
      | 'LEASE_ALREADY_SETTLED',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = 'LeaseRefusedError';
  }
}

export interface WorstCaseCallRequest {
  callId: string;
  model: EvalSubjectModel;
  promptTokens: number;
  maxOutputTokens?: number;
  retryMarginMultiplier?: number;
  cellKey?: string;
}

export interface WorstCaseQuote {
  callId: string;
  model: EvalSubjectModel;
  promptTokens: number;
  maxOutputTokens: number;
  retryMarginMultiplier: number;
  baseWorstCaseUsd: number;
  reservedWorstCaseUsd: number;
  usedLongContextTier: boolean;
}

export interface ActiveReservation {
  reservationId: string;
  callId: string;
  model: EvalSubjectModel;
  cellKey: string | null;
  reservedWorstCaseUsd: number;
  settledActualUsd: number | null;
  status: 'active' | 'settled' | 'released';
  createdAt: string;
  settledAt: string | null;
}

export interface LeaseState {
  leaseId: string;
  leaseCeilingUsd: number;
  globalCeilingUsd: number;
  globalPriorCommittedUsd: number;
  minRetryMargin: number;
  settledActualUsd: number;
  activeReservedUsd: number;
  refusedCalls: Array<{
    callId: string;
    cellKey: string | null;
    requestedWorstCaseUsd: number;
    availableHeadroomUsd: number;
    reason: string;
    at: string;
  }>;
  incompleteCells: string[];
  reservations: ActiveReservation[];
  updatedAt: string;
}

export interface AtomicLeaseOptions {
  leaseId: string;
  leaseCeilingUsd: number;
  globalCeilingUsd?: number;
  globalPriorCommittedUsd?: number;
  minRetryMargin?: number;
  /** Optional path for crash-safe atomic JSON persistence with lockfile guard. */
  statePath?: string;
}

const EPS = 1e-9;

export function quoteWorstCaseCall(req: WorstCaseCallRequest, minRetryMargin = 1.35): WorstCaseQuote {
  const spec = SUBJECT_MODEL_SPECS[req.model];
  if (!spec) {
    throw new LeaseRefusedError('UNPRICED_MODEL', `model ${String(req.model)} has no registered unit price`);
  }
  const margin = req.retryMarginMultiplier ?? Math.max(1.4, minRetryMargin);
  if (!Number.isFinite(margin) || margin < minRetryMargin) {
    throw new LeaseRefusedError(
      'INVALID_RETRY_MARGIN',
      `retry margin ${margin} is below minimum ${minRetryMargin}`,
      { margin, minRetryMargin },
    );
  }
  if (!Number.isFinite(req.promptTokens) || req.promptTokens < 0) {
    throw new LeaseRefusedError('INVALID_CEILING', `invalid promptTokens ${req.promptTokens}`);
  }
  const maxOut = req.maxOutputTokens ?? spec.maxOutputTokens;
  if (!Number.isFinite(maxOut) || maxOut <= 0) {
    throw new LeaseRefusedError('INVALID_CEILING', `invalid maxOutputTokens ${maxOut}`);
  }

  const useLong = spec.longContext !== undefined && req.promptTokens > spec.longContext.aboveInputTokens;
  const inRate = useLong ? spec.longContext!.inputUsdPerMTok : spec.inputUsdPerMTok;
  const outRate = useLong ? spec.longContext!.outputUsdPerMTok : spec.outputUsdPerMTok;

  const baseWorstCaseUsd = (req.promptTokens / 1_000_000) * inRate + (maxOut / 1_000_000) * outRate;
  const reservedWorstCaseUsd = baseWorstCaseUsd * margin;

  return {
    callId: req.callId,
    model: req.model,
    promptTokens: req.promptTokens,
    maxOutputTokens: maxOut,
    retryMarginMultiplier: margin,
    baseWorstCaseUsd: Number(baseWorstCaseUsd.toFixed(8)),
    reservedWorstCaseUsd: Number(reservedWorstCaseUsd.toFixed(8)),
    usedLongContextTier: useLong,
  };
}

/**
 * Atomic fail-closed lease controller.
 * Invariant checked before every dispatch:
 *   settledActualUsd + activeReservedUsd + requestWorstCaseUsd <= leaseCeilingUsd
 *   AND globalPriorCommittedUsd + settledActualUsd + activeReservedUsd + requestWorstCaseUsd <= globalCeilingUsd
 */
export class AtomicFailClosedLease {
  private state: LeaseState;
  private readonly statePath: string | null;
  private counter = 0;

  constructor(options: AtomicLeaseOptions) {
    const minRetryMargin = options.minRetryMargin ?? 1.35;
    if (!Number.isFinite(options.leaseCeilingUsd) || options.leaseCeilingUsd < 0) {
      throw new LeaseRefusedError('INVALID_CEILING', 'leaseCeilingUsd must be a non-negative finite number');
    }
    const globalCeilingUsd = options.globalCeilingUsd ?? options.leaseCeilingUsd;
    const globalPriorCommittedUsd = options.globalPriorCommittedUsd ?? 0;
    if (!Number.isFinite(globalCeilingUsd) || globalCeilingUsd < 0 || !Number.isFinite(globalPriorCommittedUsd) || globalPriorCommittedUsd < 0) {
      throw new LeaseRefusedError('INVALID_CEILING', 'globalCeilingUsd and globalPriorCommittedUsd must be non-negative finite numbers');
    }
    if (!Number.isFinite(minRetryMargin) || minRetryMargin < 1.35) {
      throw new LeaseRefusedError('INVALID_RETRY_MARGIN', 'minRetryMargin must be >= 1.35');
    }

    this.statePath = options.statePath ?? null;
    if (this.statePath && existsSync(this.statePath)) {
      this.state = JSON.parse(readFileSync(this.statePath, 'utf8')) as LeaseState;
      this.counter = this.state.reservations.length;
    } else {
      this.state = {
        leaseId: options.leaseId,
        leaseCeilingUsd: options.leaseCeilingUsd,
        globalCeilingUsd,
        globalPriorCommittedUsd,
        minRetryMargin,
        settledActualUsd: 0,
        activeReservedUsd: 0,
        refusedCalls: [],
        incompleteCells: [],
        reservations: [],
        updatedAt: new Date().toISOString(),
      };
      this.persist();
    }
  }

  get availableLeaseHeadroomUsd(): number {
    return Math.max(0, Number((this.state.leaseCeilingUsd - this.state.settledActualUsd - this.state.activeReservedUsd).toFixed(8)));
  }

  get availableGlobalHeadroomUsd(): number {
    return Math.max(
      0,
      Number((this.state.globalCeilingUsd - this.state.globalPriorCommittedUsd - this.state.settledActualUsd - this.state.activeReservedUsd).toFixed(8)),
    );
  }

  get effectiveAvailableHeadroomUsd(): number {
    return Math.min(this.availableLeaseHeadroomUsd, this.availableGlobalHeadroomUsd);
  }

  snapshot(): LeaseState {
    return structuredClone(this.state);
  }

  private withFileLock<T>(fn: () => T): T {
    if (!this.statePath) return fn();
    mkdirSync(dirname(this.statePath), { recursive: true });
    const lockPath = `${this.statePath}.lock`;
    let fd: number | null = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        fd = openSync(lockPath, 'wx');
        break;
      } catch {
        const until = Date.now() + 5;
        while (Date.now() < until) {
          // brief local contention spin
        }
      }
    }
    if (fd === null) {
      throw new Error(`failed to acquire atomic lease lock at ${lockPath}`);
    }
    try {
      return fn();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore cleanup race
      }
    }
  }

  private persist(): void {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmpPath = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.statePath);
  }

  /**
   * Atomically verify worst-case headroom and reserve before any provider/VM call.
   * Throws LeaseRefusedError fail-closed if worst-case exceeds lease or global ceiling.
   */
  reserveBeforeCall(req: WorstCaseCallRequest): ActiveReservation {
    return this.withFileLock(() => {
      if (this.statePath && existsSync(this.statePath)) {
        this.state = JSON.parse(readFileSync(this.statePath, 'utf8')) as LeaseState;
      }
      const quote = quoteWorstCaseCall(req, this.state.minRetryMargin);
      const leaseAvail = this.availableLeaseHeadroomUsd;
      const globalAvail = this.availableGlobalHeadroomUsd;
      const nowIso = new Date().toISOString();

      if (quote.reservedWorstCaseUsd > leaseAvail + EPS) {
        this.state.refusedCalls.push({
          callId: req.callId,
          cellKey: req.cellKey ?? null,
          requestedWorstCaseUsd: quote.reservedWorstCaseUsd,
          availableHeadroomUsd: leaseAvail,
          reason: 'WORST_CASE_EXCEEDS_LEASE_HEADROOM',
          at: nowIso,
        });
        if (req.cellKey && !this.state.incompleteCells.includes(req.cellKey)) {
          this.state.incompleteCells.push(req.cellKey);
        }
        this.state.updatedAt = nowIso;
        this.persist();
        throw new LeaseRefusedError(
          'WORST_CASE_EXCEEDS_LEASE_HEADROOM',
          `worst-case call ${quote.reservedWorstCaseUsd.toFixed(6)} exceeds lease headroom ${leaseAvail.toFixed(6)}`,
          { quote, availableLeaseHeadroomUsd: leaseAvail, cellKey: req.cellKey ?? null },
        );
      }

      if (quote.reservedWorstCaseUsd > globalAvail + EPS) {
        this.state.refusedCalls.push({
          callId: req.callId,
          cellKey: req.cellKey ?? null,
          requestedWorstCaseUsd: quote.reservedWorstCaseUsd,
          availableHeadroomUsd: globalAvail,
          reason: 'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM',
          at: nowIso,
        });
        if (req.cellKey && !this.state.incompleteCells.includes(req.cellKey)) {
          this.state.incompleteCells.push(req.cellKey);
        }
        this.state.updatedAt = nowIso;
        this.persist();
        throw new LeaseRefusedError(
          'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM',
          `worst-case call ${quote.reservedWorstCaseUsd.toFixed(6)} exceeds global headroom ${globalAvail.toFixed(6)}`,
          { quote, availableGlobalHeadroomUsd: globalAvail, cellKey: req.cellKey ?? null },
        );
      }

      const reservation: ActiveReservation = {
        reservationId: `${this.state.leaseId}-r${++this.counter}`,
        callId: req.callId,
        model: req.model,
        cellKey: req.cellKey ?? null,
        reservedWorstCaseUsd: quote.reservedWorstCaseUsd,
        settledActualUsd: null,
        status: 'active',
        createdAt: nowIso,
        settledAt: null,
      };
      this.state.activeReservedUsd = Number((this.state.activeReservedUsd + quote.reservedWorstCaseUsd).toFixed(8));
      this.state.reservations.push(reservation);
      this.state.updatedAt = nowIso;
      this.persist();
      return structuredClone(reservation);
    });
  }

  /**
   * Reconcile exact actual cost on completion and release only verified unspent headroom.
   */
  settle(reservationId: string, actualUsd: number): ActiveReservation {
    return this.withFileLock(() => {
      if (!Number.isFinite(actualUsd) || actualUsd < 0) {
        throw new LeaseRefusedError('INVALID_CEILING', `invalid actualUsd ${actualUsd}`);
      }
      const entry = this.state.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      entry.status = 'settled';
      entry.settledActualUsd = Number(actualUsd.toFixed(8));
      entry.settledAt = nowIso;
      this.state.activeReservedUsd = Math.max(0, Number((this.state.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      this.state.settledActualUsd = Number((this.state.settledActualUsd + entry.settledActualUsd).toFixed(8));
      this.state.updatedAt = nowIso;
      this.persist();
      return structuredClone(entry);
    });
  }

  /** Release an unused reservation after a pre-dispatch abort (0 provider calls sent). */
  releaseOnAbort(reservationId: string): ActiveReservation {
    return this.withFileLock(() => {
      const entry = this.state.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      entry.status = 'released';
      entry.settledActualUsd = 0;
      entry.settledAt = nowIso;
      this.state.activeReservedUsd = Math.max(0, Number((this.state.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      this.state.updatedAt = nowIso;
      this.persist();
      return structuredClone(entry);
    });
  }
}

/**
 * Guard preventing accidental live provider dispatch unless all required gates
 * (native approval token, verified lease, and passing keyless --selftest) are explicitly met.
 */
export function assertLiveExecutionAllowed(gate: {
  liveRequested: boolean;
  nativeGateApproved: boolean;
  selftestPassed: boolean;
  leaseVerified: boolean;
}): void {
  if (!gate.liveRequested) return;
  if (!gate.nativeGateApproved || !gate.selftestPassed || !gate.leaseVerified) {
    throw new LeaseRefusedError(
      'LIVE_EXECUTION_LOCKED',
      'Live paid inference is hard-locked until native pre-spend gate approval, bounded lease verification, and keyless --selftest all pass.',
      gate,
    );
  }
}

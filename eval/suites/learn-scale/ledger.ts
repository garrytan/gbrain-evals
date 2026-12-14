/**
 * Atomic fail-closed worst-case lease and reservation wrapper.
 *
 * Refuses ANY provider, extractor, or VM dispatch whose worst-case cost
 * (input + maxOutputTokens, using long-context rates when above threshold,
 * multiplied by the configured retry/max-output safety margin >= 1.35x)
 * exceeds remaining lease or global headroom.
 *
 * Guarantees:
 *   - Every read-modify-write transaction reloads and validates persisted state
 *     inside an exclusive lockfile with PID/age stale-lock eviction.
 *   - Fail-closed schema and finiteness validation on persisted JSON (never fails open on NaN).
 *   - Staged clone mutation + fsyncSync + unique tmp rename so write failure never corrupts state.
 *   - Strictly zero hardcoded program dollar totals or ceilings: all ceilings come from runtime config.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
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
      | 'LEASE_ALREADY_SETTLED'
      | 'CORRUPT_LEASE_STATE'
      | 'CEILING_MISMATCH',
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

export interface FixedOverheadReserveRequest {
  callId: string;
  label: string;
  baseUsd: number;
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
  model: EvalSubjectModel | 'curation-overhead';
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
  nextReservationSeq: number;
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
  /** Stale lockfile eviction age in ms (default 30_000). */
  staleLockMs?: number;
}

const EPS = 1e-9;
const DEFAULT_STALE_LOCK_MS = 30_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function validateLeaseState(raw: unknown): LeaseState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease state is not a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.leaseId !== 'string' || obj.leaseId.trim().length === 0) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease state missing valid leaseId');
  }
  if (
    !isNonNegFinite(obj.leaseCeilingUsd) ||
    !isNonNegFinite(obj.globalCeilingUsd) ||
    !isNonNegFinite(obj.globalPriorCommittedUsd) ||
    !isNonNegFinite(obj.settledActualUsd) ||
    !isNonNegFinite(obj.activeReservedUsd)
  ) {
    throw new LeaseRefusedError(
      'CORRUPT_LEASE_STATE',
      'persisted lease state contains missing, negative, or non-finite numeric fields',
    );
  }
  if (typeof obj.minRetryMargin !== 'number' || !Number.isFinite(obj.minRetryMargin) || obj.minRetryMargin < 1.35) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease state has invalid minRetryMargin (< 1.35 or non-finite)');
  }
  if (!Array.isArray(obj.refusedCalls) || !Array.isArray(obj.incompleteCells) || !Array.isArray(obj.reservations)) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease state missing required arrays');
  }
  let recomputedActive = 0;
  for (const r of obj.reservations) {
    if (!r || typeof r !== 'object') {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted reservation entry is malformed');
    }
    const rec = r as Record<string, unknown>;
    if (typeof rec.reservationId !== 'string' || !isNonNegFinite(rec.reservedWorstCaseUsd)) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted reservation has invalid id or reservedWorstCaseUsd');
    }
    if (rec.status !== 'active' && rec.status !== 'settled' && rec.status !== 'released') {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted reservation has invalid status ${String(rec.status)}`);
    }
    if (rec.status === 'active') recomputedActive += rec.reservedWorstCaseUsd;
  }
  if (Math.abs(recomputedActive - obj.activeReservedUsd) > 1e-4) {
    throw new LeaseRefusedError(
      'CORRUPT_LEASE_STATE',
      `persisted activeReservedUsd (${obj.activeReservedUsd}) disagrees with active reservations sum (${recomputedActive})`,
    );
  }
  const seq = obj.nextReservationSeq === undefined ? obj.reservations.length : obj.nextReservationSeq;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease state has invalid nextReservationSeq');
  }
  return {
    leaseId: obj.leaseId,
    leaseCeilingUsd: obj.leaseCeilingUsd,
    globalCeilingUsd: obj.globalCeilingUsd,
    globalPriorCommittedUsd: obj.globalPriorCommittedUsd,
    minRetryMargin: obj.minRetryMargin,
    settledActualUsd: obj.settledActualUsd,
    activeReservedUsd: obj.activeReservedUsd,
    nextReservationSeq: Math.max(seq, obj.reservations.length),
    refusedCalls: obj.refusedCalls as LeaseState['refusedCalls'],
    incompleteCells: obj.incompleteCells as string[],
    reservations: obj.reservations as ActiveReservation[],
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
  };
}

export function quoteWorstCaseCall(req: WorstCaseCallRequest, minRetryMargin = 1.35): WorstCaseQuote {
  const spec = SUBJECT_MODEL_SPECS[req.model];
  if (!spec) {
    throw new LeaseRefusedError('UNPRICED_MODEL', `model ${String(req.model)} has no registered unit price`);
  }
  if (!Number.isFinite(minRetryMargin) || minRetryMargin < 1.35) {
    throw new LeaseRefusedError('INVALID_RETRY_MARGIN', `minRetryMargin ${minRetryMargin} must be >= 1.35`);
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

  if (!Number.isFinite(baseWorstCaseUsd) || !Number.isFinite(reservedWorstCaseUsd)) {
    throw new LeaseRefusedError('INVALID_CEILING', 'computed worst-case quote is non-finite');
  }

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
  private state!: LeaseState;
  private readonly statePath: string | null;
  private readonly staleLockMs: number;
  private readonly expectedLeaseId: string;
  private readonly expectedLeaseCeilingUsd: number;
  private readonly expectedGlobalCeilingUsd: number;
  private readonly expectedGlobalPriorCommittedUsd: number;
  private readonly expectedMinRetryMargin: number;

  constructor(options: AtomicLeaseOptions) {
    const minRetryMargin = options.minRetryMargin ?? 1.35;
    if (!options.leaseId || options.leaseId.trim().length === 0) {
      throw new LeaseRefusedError('INVALID_CEILING', 'leaseId must be a non-empty string');
    }
    if (!isNonNegFinite(options.leaseCeilingUsd)) {
      throw new LeaseRefusedError('INVALID_CEILING', 'leaseCeilingUsd must be a non-negative finite number');
    }
    const globalCeilingUsd = options.globalCeilingUsd ?? options.leaseCeilingUsd;
    const globalPriorCommittedUsd = options.globalPriorCommittedUsd ?? 0;
    if (!isNonNegFinite(globalCeilingUsd) || !isNonNegFinite(globalPriorCommittedUsd)) {
      throw new LeaseRefusedError('INVALID_CEILING', 'globalCeilingUsd and globalPriorCommittedUsd must be non-negative finite numbers');
    }
    if (!Number.isFinite(minRetryMargin) || minRetryMargin < 1.35) {
      throw new LeaseRefusedError('INVALID_RETRY_MARGIN', 'minRetryMargin must be >= 1.35');
    }

    this.statePath = options.statePath ?? null;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.expectedLeaseId = options.leaseId;
    this.expectedLeaseCeilingUsd = options.leaseCeilingUsd;
    this.expectedGlobalCeilingUsd = globalCeilingUsd;
    this.expectedGlobalPriorCommittedUsd = globalPriorCommittedUsd;
    this.expectedMinRetryMargin = minRetryMargin;

    this.withFileLock(() => {
      if (this.statePath && existsSync(this.statePath)) {
        const loaded = this.readValidatedFromDisk();
        this.assertMatchesConfiguredCeilings(loaded);
        this.state = loaded;
      } else {
        const fresh: LeaseState = {
          leaseId: options.leaseId,
          leaseCeilingUsd: options.leaseCeilingUsd,
          globalCeilingUsd,
          globalPriorCommittedUsd,
          minRetryMargin,
          settledActualUsd: 0,
          activeReservedUsd: 0,
          nextReservationSeq: 0,
          refusedCalls: [],
          incompleteCells: [],
          reservations: [],
          updatedAt: new Date().toISOString(),
        };
        this.persistState(fresh);
        this.state = fresh;
      }
    });
  }

  private assertMatchesConfiguredCeilings(loaded: LeaseState): void {
    if (
      loaded.leaseId !== this.expectedLeaseId ||
      Math.abs(loaded.leaseCeilingUsd - this.expectedLeaseCeilingUsd) > EPS ||
      Math.abs(loaded.globalCeilingUsd - this.expectedGlobalCeilingUsd) > EPS ||
      Math.abs(loaded.globalPriorCommittedUsd - this.expectedGlobalPriorCommittedUsd) > EPS ||
      Math.abs(loaded.minRetryMargin - this.expectedMinRetryMargin) > EPS
    ) {
      throw new LeaseRefusedError(
        'CEILING_MISMATCH',
        `persisted lease ${loaded.leaseId} ceilings/config disagree with constructor options`,
        {
          persisted: {
            leaseId: loaded.leaseId,
            leaseCeilingUsd: loaded.leaseCeilingUsd,
            globalCeilingUsd: loaded.globalCeilingUsd,
            globalPriorCommittedUsd: loaded.globalPriorCommittedUsd,
            minRetryMargin: loaded.minRetryMargin,
          },
          requested: {
            leaseId: this.expectedLeaseId,
            leaseCeilingUsd: this.expectedLeaseCeilingUsd,
            globalCeilingUsd: this.expectedGlobalCeilingUsd,
            globalPriorCommittedUsd: this.expectedGlobalPriorCommittedUsd,
            minRetryMargin: this.expectedMinRetryMargin,
          },
        },
      );
    }
  }

  private readValidatedFromDisk(): LeaseState {
    if (!this.statePath) return structuredClone(this.state);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.statePath, 'utf8'));
    } catch (err) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `failed to parse lease state JSON: ${(err as Error).message}`);
    }
    return validateLeaseState(parsed);
  }

  private reloadLocked(): LeaseState {
    if (!this.statePath) return structuredClone(this.state);
    if (!existsSync(this.statePath)) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted lease state disappeared at ${this.statePath}`);
    }
    const loaded = this.readValidatedFromDisk();
    this.assertMatchesConfiguredCeilings(loaded);
    this.state = loaded;
    return structuredClone(loaded);
  }

  private computeLeaseAvail(st: LeaseState): number {
    const raw = st.leaseCeilingUsd - st.settledActualUsd - st.activeReservedUsd;
    if (!Number.isFinite(raw)) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'computed lease headroom is non-finite');
    }
    return Math.max(0, Number(raw.toFixed(8)));
  }

  private computeGlobalAvail(st: LeaseState): number {
    const raw = st.globalCeilingUsd - st.globalPriorCommittedUsd - st.settledActualUsd - st.activeReservedUsd;
    if (!Number.isFinite(raw)) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'computed global headroom is non-finite');
    }
    return Math.max(0, Number(raw.toFixed(8)));
  }

  get availableLeaseHeadroomUsd(): number {
    const st = this.snapshot();
    return this.computeLeaseAvail(st);
  }

  get availableGlobalHeadroomUsd(): number {
    const st = this.snapshot();
    return this.computeGlobalAvail(st);
  }

  get effectiveAvailableHeadroomUsd(): number {
    const st = this.snapshot();
    return Math.min(this.computeLeaseAvail(st), this.computeGlobalAvail(st));
  }

  snapshot(): LeaseState {
    if (!this.statePath) return structuredClone(this.state);
    return this.withFileLock(() => this.reloadLocked());
  }

  private tryEvictStaleLock(lockPath: string): void {
    try {
      const raw = readFileSync(lockPath, 'utf8');
      let pid: number | null = null;
      let createdAtMs: number | null = null;
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown; createdAtMs?: unknown };
        if (typeof parsed.pid === 'number') pid = parsed.pid;
        if (typeof parsed.createdAtMs === 'number') createdAtMs = parsed.createdAtMs;
      } catch {
        // Fallback to stat mtime when lock content is empty/partial.
      }
      const mtimeMs = statSync(lockPath).mtimeMs;
      const ageMs = Date.now() - (createdAtMs ?? mtimeMs);
      const deadOwner = pid !== null && !isPidAlive(pid);
      if (deadOwner || ageMs > this.staleLockMs) {
        unlinkSync(lockPath);
      }
    } catch {
      // Lock disappeared or could not be inspected; next acquire attempt retries cleanly.
    }
  }

  private withFileLock<T>(fn: () => T): T {
    if (!this.statePath) return fn();
    mkdirSync(dirname(this.statePath), { recursive: true });
    const lockPath = `${this.statePath}.lock`;
    let fd: number | null = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        fd = openSync(lockPath, 'wx', 0o600);
        const meta = JSON.stringify({ pid: process.pid, createdAtMs: Date.now() });
        writeSync(fd, meta, 0, 'utf8');
        fsyncSync(fd);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          this.tryEvictStaleLock(lockPath);
          sleepMs(10);
          continue;
        }
        throw err;
      }
    }
    if (fd === null) {
      throw new Error(`failed to acquire atomic lease lock at ${lockPath}`);
    }
    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore cleanup race
      }
    }
  }

  private persistState(nextState: LeaseState): void {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmpPath = `${this.statePath}.tmp.${process.pid}.${randomUUID()}`;
    const payload = `${JSON.stringify(nextState, null, 2)}\n`;
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeSync(fd, payload, 0, 'utf8');
      fsyncSync(fd);
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
    closeSync(fd);
    renameSync(tmpPath, this.statePath);
  }

  private reserveAmountLocked(params: {
    callId: string;
    model: EvalSubjectModel | 'curation-overhead';
    reservedWorstCaseUsd: number;
    cellKey: string | null;
    quoteDetails: Record<string, unknown>;
  }): ActiveReservation {
    const next = this.reloadLocked();
    const leaseAvail = this.computeLeaseAvail(next);
    const globalAvail = this.computeGlobalAvail(next);
    const nowIso = new Date().toISOString();
    const reqUsd = Number(params.reservedWorstCaseUsd.toFixed(8));

    if (!isNonNegFinite(reqUsd)) {
      throw new LeaseRefusedError('INVALID_CEILING', `invalid reservedWorstCaseUsd ${params.reservedWorstCaseUsd}`);
    }

    if (!(reqUsd <= leaseAvail + EPS)) {
      next.refusedCalls.push({
        callId: params.callId,
        cellKey: params.cellKey,
        requestedWorstCaseUsd: reqUsd,
        availableHeadroomUsd: leaseAvail,
        reason: 'WORST_CASE_EXCEEDS_LEASE_HEADROOM',
        at: nowIso,
      });
      if (params.cellKey && !next.incompleteCells.includes(params.cellKey)) {
        next.incompleteCells.push(params.cellKey);
      }
      next.updatedAt = nowIso;
      this.persistState(next);
      this.state = next;
      throw new LeaseRefusedError(
        'WORST_CASE_EXCEEDS_LEASE_HEADROOM',
        `worst-case call ${reqUsd.toFixed(6)} exceeds lease headroom ${leaseAvail.toFixed(6)}`,
        { ...params.quoteDetails, availableLeaseHeadroomUsd: leaseAvail, cellKey: params.cellKey },
      );
    }

    if (!(reqUsd <= globalAvail + EPS)) {
      next.refusedCalls.push({
        callId: params.callId,
        cellKey: params.cellKey,
        requestedWorstCaseUsd: reqUsd,
        availableHeadroomUsd: globalAvail,
        reason: 'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM',
        at: nowIso,
      });
      if (params.cellKey && !next.incompleteCells.includes(params.cellKey)) {
        next.incompleteCells.push(params.cellKey);
      }
      next.updatedAt = nowIso;
      this.persistState(next);
      this.state = next;
      throw new LeaseRefusedError(
        'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM',
        `worst-case call ${reqUsd.toFixed(6)} exceeds global headroom ${globalAvail.toFixed(6)}`,
        { ...params.quoteDetails, availableGlobalHeadroomUsd: globalAvail, cellKey: params.cellKey },
      );
    }

    next.nextReservationSeq += 1;
    const reservation: ActiveReservation = {
      reservationId: `${next.leaseId}-r${next.nextReservationSeq}-${randomUUID().slice(0, 8)}`,
      callId: params.callId,
      model: params.model,
      cellKey: params.cellKey,
      reservedWorstCaseUsd: reqUsd,
      settledActualUsd: null,
      status: 'active',
      createdAt: nowIso,
      settledAt: null,
    };
    next.activeReservedUsd = Number((next.activeReservedUsd + reqUsd).toFixed(8));
    next.reservations.push(reservation);
    next.updatedAt = nowIso;
    this.persistState(next);
    this.state = next;
    return structuredClone(reservation);
  }

  /**
   * Atomically verify worst-case headroom and reserve before any provider/VM call.
   * Throws LeaseRefusedError fail-closed if worst-case exceeds lease or global ceiling.
   */
  reserveBeforeCall(req: WorstCaseCallRequest): ActiveReservation {
    return this.withFileLock(() => {
      const current = this.reloadLocked();
      const quote = quoteWorstCaseCall(req, current.minRetryMargin);
      return this.reserveAmountLocked({
        callId: req.callId,
        model: req.model,
        reservedWorstCaseUsd: quote.reservedWorstCaseUsd,
        cellKey: req.cellKey ?? null,
        quoteDetails: { quote },
      });
    });
  }

  /**
   * Atomically reserve corpus-level LLM curation/rebuild overhead before executing
   * compact-lessons-plus-evidence builds against the shared lease ceiling.
   */
  reserveFixedOverhead(req: FixedOverheadReserveRequest): ActiveReservation {
    return this.withFileLock(() => {
      const current = this.reloadLocked();
      const margin = req.retryMarginMultiplier ?? Math.max(1.4, current.minRetryMargin);
      if (!Number.isFinite(margin) || margin < current.minRetryMargin) {
        throw new LeaseRefusedError(
          'INVALID_RETRY_MARGIN',
          `retry margin ${margin} is below minimum ${current.minRetryMargin}`,
          { margin, minRetryMargin: current.minRetryMargin },
        );
      }
      if (!isNonNegFinite(req.baseUsd)) {
        throw new LeaseRefusedError('INVALID_CEILING', `invalid overhead baseUsd ${req.baseUsd}`);
      }
      const reservedWorstCaseUsd = Number((req.baseUsd * margin).toFixed(8));
      return this.reserveAmountLocked({
        callId: req.callId,
        model: 'curation-overhead',
        reservedWorstCaseUsd,
        cellKey: req.cellKey ?? null,
        quoteDetails: { label: req.label, baseUsd: req.baseUsd, retryMarginMultiplier: margin, reservedWorstCaseUsd },
      });
    });
  }

  /**
   * Reconcile exact actual cost on completion and release only verified unspent headroom.
   */
  settle(reservationId: string, actualUsd: number): ActiveReservation {
    return this.withFileLock(() => {
      if (!isNonNegFinite(actualUsd)) {
        throw new LeaseRefusedError('INVALID_CEILING', `invalid actualUsd ${actualUsd}`);
      }
      const next = this.reloadLocked();
      const entry = next.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      entry.status = 'settled';
      entry.settledActualUsd = Number(actualUsd.toFixed(8));
      entry.settledAt = nowIso;
      next.activeReservedUsd = Math.max(0, Number((next.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      next.settledActualUsd = Number((next.settledActualUsd + entry.settledActualUsd).toFixed(8));
      next.updatedAt = nowIso;
      this.persistState(next);
      this.state = next;
      return structuredClone(entry);
    });
  }

  /** Release an unused reservation after a pre-dispatch abort (0 provider calls sent). */
  releaseOnAbort(reservationId: string): ActiveReservation {
    return this.withFileLock(() => {
      const next = this.reloadLocked();
      const entry = next.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      entry.status = 'released';
      entry.settledActualUsd = 0;
      entry.settledAt = nowIso;
      next.activeReservedUsd = Math.max(0, Number((next.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      next.updatedAt = nowIso;
      this.persistState(next);
      this.state = next;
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

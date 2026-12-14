/**
 * Atomic fail-closed worst-case lease and reservation wrapper backed by bun:sqlite
 * (WAL mode, synchronous = FULL, busy_timeout = 20s, BEGIN IMMEDIATE transactions).
 *
 * Refuses ANY provider, extractor, or VM dispatch whose worst-case cost
 * (input + maxOutputTokens >= model floor, using long-context rates when above threshold,
 * multiplied by the configured retry/max-output safety margin >= 1.35x)
 * exceeds remaining lease or global headroom.
 *
 * Guarantees:
 *   - Every read-modify-write executes inside a kernel-serialized SQLite BEGIN IMMEDIATE
 *     transaction so concurrent multi-process workers never lose reservations or steal locks.
 *   - Fail-closed validation reconciles BOTH activeReservedUsd AND settledActualUsd against
 *     persisted reservation rows on every read/write.
 *   - Post-dispatch failures call chargeReservation() (charging worst-case fail-closed),
 *     never releaseOnAbort() ($0 refund reserved strictly for verified PreDispatchAbortError).
 *   - Strictly zero hardcoded program dollar totals or ceilings: all ceilings come from runtime config.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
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

/**
 * Explicit error type proving an abort occurred strictly BEFORE any provider/network call was
 * dispatched. Only errors carrying this type permit releaseOnAbort(); every other exception
 * charges the full worst-case reservation fail-closed via chargeReservation().
 */
export class PreDispatchAbortError extends Error {
  readonly preDispatchProven = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'PreDispatchAbortError';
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

export type ReservationStatus = 'active' | 'settled' | 'charged_reservation' | 'released';

export interface SettleOvershootEvent {
  reservationId: string;
  callId: string;
  cellKey: string | null;
  reservedWorstCaseUsd: number;
  settledActualUsd: number;
  overshootUsd: number;
  exceededLeaseCeiling: boolean;
  exceededGlobalCeiling: boolean;
  at: string;
}

export interface ActiveReservation {
  reservationId: string;
  callId: string;
  model: EvalSubjectModel | 'curation-overhead';
  cellKey: string | null;
  reservedWorstCaseUsd: number;
  settledActualUsd: number | null;
  status: ReservationStatus;
  createdAt: string;
  settledAt: string | null;
  overshootUsd?: number;
  ceilingExceeded?: boolean;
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
  overshoots: SettleOvershootEvent[];
  totalOvershootUsd: number;
  ceilingExceeded: boolean;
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
  /** Optional path for durable SQLite WAL persistence (atomic BEGIN IMMEDIATE across processes). */
  statePath?: string;
}

const EPS = 1e-9;
const BUSY_TIMEOUT_MS = 20_000;
const SQLITE_HEADER_PREFIX = 'SQLite format 3\u0000';
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isBusyError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err ?? '');
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg);
}

function assertValidExistingSqliteHeader(filePath: string): void {
  if (!existsSync(filePath)) return;
  const st = statSync(filePath);
  if (st.size === 0) return;
  if (st.size < 16) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted lease file at ${filePath} is truncated (< 16 bytes)`);
  }
  const buf = Buffer.alloc(16);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  if (buf.toString('binary') !== SQLITE_HEADER_PREFIX) {
    throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted lease file at ${filePath} is not a valid SQLite database`);
  }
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
  if (!Number.isInteger(req.promptTokens) || req.promptTokens < 0) {
    throw new LeaseRefusedError('INVALID_CEILING', `promptTokens must be a non-negative integer (got ${String(req.promptTokens)})`);
  }
  const maxOut = req.maxOutputTokens ?? spec.maxOutputTokens;
  if (!Number.isInteger(maxOut) || maxOut < spec.maxOutputTokens) {
    throw new LeaseRefusedError(
      'INVALID_CEILING',
      `maxOutputTokens (${String(maxOut)}) must be an integer >= model reasoning floor ${spec.maxOutputTokens} for ${req.model}`,
      { maxOut, floor: spec.maxOutputTokens, model: req.model },
    );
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

interface MetaRow {
  lease_id: string;
  lease_ceiling_usd: number;
  global_ceiling_usd: number;
  global_prior_committed_usd: number;
  min_retry_margin: number;
  settled_actual_usd: number;
  active_reserved_usd: number;
  next_reservation_seq: number;
  updated_at: string;
}

interface ReservationRow {
  reservation_id: string;
  call_id: string;
  model: string;
  cell_key: string | null;
  reserved_worst_case_usd: number;
  settled_actual_usd: number | null;
  status: string;
  created_at: string;
  settled_at: string | null;
}

interface RefusedRow {
  call_id: string;
  cell_key: string | null;
  requested_worst_case_usd: number;
  available_headroom_usd: number;
  reason: string;
  at: string;
}

interface OvershootRow {
  reservation_id: string;
  call_id: string;
  cell_key: string | null;
  reserved_worst_case_usd: number;
  settled_actual_usd: number;
  overshoot_usd: number;
  exceeded_lease_ceiling: number;
  exceeded_global_ceiling: number;
  at: string;
}

/**
 * Atomic fail-closed lease controller backed by SQLite BEGIN IMMEDIATE transactions.
 * Invariant enforced inside every transaction before dispatch:
 *   settledActualUsd + activeReservedUsd + requestWorstCaseUsd <= leaseCeilingUsd
 *   AND globalPriorCommittedUsd + settledActualUsd + activeReservedUsd + requestWorstCaseUsd <= globalCeilingUsd
 */
export class AtomicFailClosedLease {
  private readonly db: Database;
  private readonly statePath: string | null;
  private readonly expectedLeaseId: string;
  private readonly expectedLeaseCeilingUsd: number;
  private readonly expectedGlobalCeilingUsd: number;
  private readonly expectedGlobalPriorCommittedUsd: number;
  private readonly expectedMinRetryMargin: number;
  private closed = false;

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
    this.expectedLeaseId = options.leaseId;
    this.expectedLeaseCeilingUsd = options.leaseCeilingUsd;
    this.expectedGlobalCeilingUsd = globalCeilingUsd;
    this.expectedGlobalPriorCommittedUsd = globalPriorCommittedUsd;
    this.expectedMinRetryMargin = minRetryMargin;

    if (this.statePath) {
      mkdirSync(dirname(this.statePath), { recursive: true });
      assertValidExistingSqliteHeader(this.statePath);
    }

    let opened: Database;
    try {
      opened = new Database(this.statePath ?? ':memory:', { create: true });
    } catch (err) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `failed to open lease SQLite DB: ${(err as Error).message}`);
    }
    this.db = opened;

    try {
      this.initializeSchemaWithRetry();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close failure
      }
      if (err instanceof LeaseRefusedError) throw err;
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `failed to initialize lease SQLite DB: ${(err as Error).message}`);
    }
  }

  get hasPersistentState(): boolean {
    return this.statePath !== null;
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private execWithBusyRetry<T>(fn: () => T): T {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        return fn();
      } catch (err) {
        if (isBusyError(err)) {
          lastErr = err;
          sleepMs(Math.min(100, 5 + attempt * 2));
          continue;
        }
        throw err;
      }
    }
    throw new LeaseRefusedError(
      'CORRUPT_LEASE_STATE',
      `SQLite busy timeout exceeded after retries: ${String((lastErr as Error)?.message ?? lastErr)}`,
    );
  }

  private withImmediateTx<T>(fn: () => T): T {
    if (this.closed) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'lease database handle is closed');
    }
    return this.execWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    });
  }

  private initializeSchemaWithRetry(): void {
    this.execWithBusyRetry(() => {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      if (this.statePath) {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = FULL;');
      }
      const qc = this.db.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
      if (!qc || qc.quick_check !== 'ok') {
        throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `SQLite quick_check failed: ${String(qc?.quick_check)}`);
      }
    });

    this.withImmediateTx(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS lease_meta (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          lease_id TEXT NOT NULL,
          lease_ceiling_usd REAL NOT NULL,
          global_ceiling_usd REAL NOT NULL,
          global_prior_committed_usd REAL NOT NULL,
          min_retry_margin REAL NOT NULL,
          settled_actual_usd REAL NOT NULL,
          active_reserved_usd REAL NOT NULL,
          next_reservation_seq INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reservations (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          reservation_id TEXT NOT NULL UNIQUE,
          call_id TEXT NOT NULL,
          model TEXT NOT NULL,
          cell_key TEXT,
          reserved_worst_case_usd REAL NOT NULL,
          settled_actual_usd REAL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          settled_at TEXT
        );
        CREATE TABLE IF NOT EXISTS refused_calls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          call_id TEXT NOT NULL,
          cell_key TEXT,
          requested_worst_case_usd REAL NOT NULL,
          available_headroom_usd REAL NOT NULL,
          reason TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS incomplete_cells (
          cell_key TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS settle_overshoots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          reservation_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          cell_key TEXT,
          reserved_worst_case_usd REAL NOT NULL,
          settled_actual_usd REAL NOT NULL,
          overshoot_usd REAL NOT NULL,
          exceeded_lease_ceiling INTEGER NOT NULL,
          exceeded_global_ceiling INTEGER NOT NULL,
          at TEXT NOT NULL
        );
      `);

      const existing = this.db.query<MetaRow, []>('SELECT * FROM lease_meta WHERE singleton = 1').get();
      if (existing) {
        const validated = this.validateLoadedStateLocked(existing);
        this.assertMatchesConfiguredCeilings(validated);
      } else {
        const nowIso = new Date().toISOString();
        this.db
          .query(
            `INSERT INTO lease_meta (
              singleton, lease_id, lease_ceiling_usd, global_ceiling_usd, global_prior_committed_usd,
              min_retry_margin, settled_actual_usd, active_reserved_usd, next_reservation_seq, updated_at
            ) VALUES (1, ?, ?, ?, ?, ?, 0, 0, 0, ?)`,
          )
          .run(
            this.expectedLeaseId,
            this.expectedLeaseCeilingUsd,
            this.expectedGlobalCeilingUsd,
            this.expectedGlobalPriorCommittedUsd,
            this.expectedMinRetryMargin,
            nowIso,
          );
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

  private validateLoadedStateLocked(meta: MetaRow | null): LeaseState {
    if (!meta) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease_meta row is missing');
    }
    if (typeof meta.lease_id !== 'string' || meta.lease_id.trim().length === 0) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease_id is invalid');
    }
    if (
      !isNonNegFinite(meta.lease_ceiling_usd) ||
      !isNonNegFinite(meta.global_ceiling_usd) ||
      !isNonNegFinite(meta.global_prior_committed_usd) ||
      !isNonNegFinite(meta.settled_actual_usd) ||
      !isNonNegFinite(meta.active_reserved_usd)
    ) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease_meta contains negative or non-finite numeric fields');
    }
    if (!Number.isFinite(meta.min_retry_margin) || meta.min_retry_margin < 1.35) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease_meta has invalid min_retry_margin (< 1.35)');
    }
    if (!Number.isInteger(meta.next_reservation_seq) || meta.next_reservation_seq < 0) {
      throw new LeaseRefusedError('CORRUPT_LEASE_STATE', 'persisted lease_meta has invalid next_reservation_seq');
    }

    const resRows = this.db.query<ReservationRow, []>('SELECT * FROM reservations ORDER BY seq ASC').all();
    let recomputedActive = 0;
    let recomputedSettled = 0;
    const seenIds = new Set<string>();
    const reservations: ActiveReservation[] = [];

    for (const r of resRows) {
      if (typeof r.reservation_id !== 'string' || seenIds.has(r.reservation_id) || !isNonNegFinite(r.reserved_worst_case_usd)) {
        throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted reservation ${String(r.reservation_id)} is invalid or duplicate`);
      }
      seenIds.add(r.reservation_id);
      if (
        r.status !== 'active' &&
        r.status !== 'settled' &&
        r.status !== 'charged_reservation' &&
        r.status !== 'released'
      ) {
        throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `persisted reservation has invalid status ${String(r.status)}`);
      }
      if (r.status === 'active') {
        if (r.settled_actual_usd !== null) {
          throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `active reservation ${r.reservation_id} has non-null settled_actual_usd`);
        }
        recomputedActive += r.reserved_worst_case_usd;
      } else {
        if (!isNonNegFinite(r.settled_actual_usd)) {
          throw new LeaseRefusedError('CORRUPT_LEASE_STATE', `closed reservation ${r.reservation_id} has invalid settled_actual_usd`);
        }
        if (r.status === 'settled' || r.status === 'charged_reservation') {
          recomputedSettled += r.settled_actual_usd;
        }
      }
      reservations.push({
        reservationId: r.reservation_id,
        callId: r.call_id,
        model: r.model as ActiveReservation['model'],
        cellKey: r.cell_key,
        reservedWorstCaseUsd: r.reserved_worst_case_usd,
        settledActualUsd: r.settled_actual_usd,
        status: r.status,
        createdAt: r.created_at,
        settledAt: r.settled_at,
      });
    }

    if (Math.abs(recomputedActive - meta.active_reserved_usd) > 1e-4) {
      throw new LeaseRefusedError(
        'CORRUPT_LEASE_STATE',
        `persisted activeReservedUsd (${meta.active_reserved_usd}) disagrees with active reservations sum (${recomputedActive})`,
      );
    }
    if (Math.abs(recomputedSettled - meta.settled_actual_usd) > 1e-4) {
      throw new LeaseRefusedError(
        'CORRUPT_LEASE_STATE',
        `persisted settledActualUsd (${meta.settled_actual_usd}) disagrees with settled/charged reservations sum (${recomputedSettled})`,
      );
    }

    const refusedRows = this.db.query<RefusedRow, []>('SELECT call_id, cell_key, requested_worst_case_usd, available_headroom_usd, reason, at FROM refused_calls ORDER BY id ASC').all();
    const overshootRows = this.db
      .query<OvershootRow, []>(
        'SELECT reservation_id, call_id, cell_key, reserved_worst_case_usd, settled_actual_usd, overshoot_usd, exceeded_lease_ceiling, exceeded_global_ceiling, at FROM settle_overshoots ORDER BY id ASC',
      )
      .all();
    const incompleteRows = this.db.query<{ cell_key: string }, []>('SELECT cell_key FROM incomplete_cells ORDER BY cell_key ASC').all();
    const overshoots: SettleOvershootEvent[] = overshootRows.map(r => ({
      reservationId: r.reservation_id,
      callId: r.call_id,
      cellKey: r.cell_key,
      reservedWorstCaseUsd: r.reserved_worst_case_usd,
      settledActualUsd: r.settled_actual_usd,
      overshootUsd: r.overshoot_usd,
      exceededLeaseCeiling: r.exceeded_lease_ceiling !== 0,
      exceededGlobalCeiling: r.exceeded_global_ceiling !== 0,
      at: r.at,
    }));
    const totalOvershootUsd = Number(overshoots.reduce((acc, o) => acc + o.overshootUsd, 0).toFixed(8));
    const ceilingExceeded =
      meta.settled_actual_usd + meta.active_reserved_usd > meta.lease_ceiling_usd + EPS ||
      meta.global_prior_committed_usd + meta.settled_actual_usd + meta.active_reserved_usd > meta.global_ceiling_usd + EPS;

    return {
      leaseId: meta.lease_id,
      leaseCeilingUsd: meta.lease_ceiling_usd,
      globalCeilingUsd: meta.global_ceiling_usd,
      globalPriorCommittedUsd: meta.global_prior_committed_usd,
      minRetryMargin: meta.min_retry_margin,
      settledActualUsd: meta.settled_actual_usd,
      activeReservedUsd: meta.active_reserved_usd,
      nextReservationSeq: Math.max(meta.next_reservation_seq, reservations.length),
      refusedCalls: refusedRows.map(r => ({
        callId: r.call_id,
        cellKey: r.cell_key,
        requestedWorstCaseUsd: r.requested_worst_case_usd,
        availableHeadroomUsd: r.available_headroom_usd,
        reason: r.reason,
        at: r.at,
      })),
      overshoots,
      totalOvershootUsd,
      ceilingExceeded,
      incompleteCells: incompleteRows.map(r => r.cell_key),
      reservations,
      updatedAt: meta.updated_at,
    };
  }

  private reloadValidatedLocked(): LeaseState {
    const meta = this.db.query<MetaRow, []>('SELECT * FROM lease_meta WHERE singleton = 1').get();
    const state = this.validateLoadedStateLocked(meta);
    this.assertMatchesConfiguredCeilings(state);
    return state;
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
    return this.computeLeaseAvail(this.snapshot());
  }

  get availableGlobalHeadroomUsd(): number {
    return this.computeGlobalAvail(this.snapshot());
  }

  get effectiveAvailableHeadroomUsd(): number {
    const st = this.snapshot();
    return Math.min(this.computeLeaseAvail(st), this.computeGlobalAvail(st));
  }

  snapshot(): LeaseState {
    return this.withImmediateTx(() => this.reloadValidatedLocked());
  }

  private reserveAmountLocked(params: {
    callId: string;
    model: EvalSubjectModel | 'curation-overhead';
    reservedWorstCaseUsd: number;
    cellKey: string | null;
    quoteDetails: Record<string, unknown>;
  }): { refused?: LeaseRefusedError; reservation?: ActiveReservation } {
    const cur = this.reloadValidatedLocked();
    const rawLeaseAvail = cur.leaseCeilingUsd - cur.settledActualUsd - cur.activeReservedUsd;
    const rawGlobalAvail = cur.globalCeilingUsd - cur.globalPriorCommittedUsd - cur.settledActualUsd - cur.activeReservedUsd;
    const leaseAvail = this.computeLeaseAvail(cur);
    const globalAvail = this.computeGlobalAvail(cur);
    const nowIso = new Date().toISOString();
    const reqUsd = Number(params.reservedWorstCaseUsd.toFixed(8));

    if (!isNonNegFinite(reqUsd)) {
      throw new LeaseRefusedError('INVALID_CEILING', `invalid reservedWorstCaseUsd ${params.reservedWorstCaseUsd}`);
    }

    if (rawLeaseAvail < -EPS || !(reqUsd <= leaseAvail + EPS)) {
      this.db
        .query(
          'INSERT INTO refused_calls (call_id, cell_key, requested_worst_case_usd, available_headroom_usd, reason, at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(params.callId, params.cellKey, reqUsd, leaseAvail, 'WORST_CASE_EXCEEDS_LEASE_HEADROOM', nowIso);
      if (params.cellKey) {
        this.db.query('INSERT OR IGNORE INTO incomplete_cells (cell_key) VALUES (?)').run(params.cellKey);
      }
      this.db.query('UPDATE lease_meta SET updated_at = ? WHERE singleton = 1').run(nowIso);
      return {
        refused: new LeaseRefusedError(
          'WORST_CASE_EXCEEDS_LEASE_HEADROOM',
          `worst-case call ${reqUsd.toFixed(6)} exceeds lease headroom ${leaseAvail.toFixed(6)}`,
          { ...params.quoteDetails, availableLeaseHeadroomUsd: leaseAvail, ceilingExceeded: rawLeaseAvail < -EPS, cellKey: params.cellKey },
        ),
      };
    }

    if (rawGlobalAvail < -EPS || !(reqUsd <= globalAvail + EPS)) {
      this.db
        .query(
          'INSERT INTO refused_calls (call_id, cell_key, requested_worst_case_usd, available_headroom_usd, reason, at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(params.callId, params.cellKey, reqUsd, globalAvail, 'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM', nowIso);
      if (params.cellKey) {
        this.db.query('INSERT OR IGNORE INTO incomplete_cells (cell_key) VALUES (?)').run(params.cellKey);
      }
      this.db.query('UPDATE lease_meta SET updated_at = ? WHERE singleton = 1').run(nowIso);
      return {
        refused: new LeaseRefusedError(
          'WORST_CASE_EXCEEDS_GLOBAL_HEADROOM',
          `worst-case call ${reqUsd.toFixed(6)} exceeds global headroom ${globalAvail.toFixed(6)}`,
          { ...params.quoteDetails, availableGlobalHeadroomUsd: globalAvail, cellKey: params.cellKey },
        ),
      };
    }

    const nextSeq = cur.nextReservationSeq + 1;
    const reservationId = `${cur.leaseId}-r${nextSeq}-${randomUUID().slice(0, 8)}`;
    const nextActive = Number((cur.activeReservedUsd + reqUsd).toFixed(8));

    this.db
      .query(
        `INSERT INTO reservations (
          reservation_id, call_id, model, cell_key, reserved_worst_case_usd, settled_actual_usd, status, created_at, settled_at
        ) VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, NULL)`,
      )
      .run(reservationId, params.callId, params.model, params.cellKey, reqUsd, nowIso);
    this.db
      .query('UPDATE lease_meta SET active_reserved_usd = ?, next_reservation_seq = ?, updated_at = ? WHERE singleton = 1')
      .run(nextActive, nextSeq, nowIso);

    return {
      reservation: {
        reservationId,
        callId: params.callId,
        model: params.model,
        cellKey: params.cellKey,
        reservedWorstCaseUsd: reqUsd,
        settledActualUsd: null,
        status: 'active',
        createdAt: nowIso,
        settledAt: null,
      },
    };
  }

  /**
   * Atomically verify worst-case headroom and reserve before any provider/VM call.
   * Throws LeaseRefusedError fail-closed if worst-case exceeds lease or global ceiling
   * (while committing the refusal and incompleteCell audit record atomically).
   */
  reserveBeforeCall(req: WorstCaseCallRequest): ActiveReservation {
    const outcome = this.withImmediateTx(() => {
      const current = this.reloadValidatedLocked();
      const quote = quoteWorstCaseCall(req, current.minRetryMargin);
      return this.reserveAmountLocked({
        callId: req.callId,
        model: req.model,
        reservedWorstCaseUsd: quote.reservedWorstCaseUsd,
        cellKey: req.cellKey ?? null,
        quoteDetails: { quote },
      });
    });
    if (outcome.refused) throw outcome.refused;
    return outcome.reservation!;
  }

  /**
   * Atomically reserve corpus-level LLM curation/rebuild overhead before executing
   * compact-lessons-plus-evidence builds against the shared lease ceiling.
   */
  reserveFixedOverhead(req: FixedOverheadReserveRequest): ActiveReservation {
    const outcome = this.withImmediateTx(() => {
      const current = this.reloadValidatedLocked();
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
    if (outcome.refused) throw outcome.refused;
    return outcome.reservation!;
  }

  /**
   * Reconcile exact actual cost on completion and release only verified unspent headroom.
   */
  settle(reservationId: string, actualUsd: number): ActiveReservation {
    if (!isNonNegFinite(actualUsd)) {
      throw new LeaseRefusedError('INVALID_CEILING', `invalid actualUsd ${actualUsd}`);
    }
    return this.withImmediateTx(() => {
      const cur = this.reloadValidatedLocked();
      const entry = cur.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      const settledUsd = Number(actualUsd.toFixed(8));
      const nextActive = Math.max(0, Number((cur.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      const nextSettled = Number((cur.settledActualUsd + settledUsd).toFixed(8));
      const overshootUsd =
        settledUsd > entry.reservedWorstCaseUsd + EPS
          ? Number((settledUsd - entry.reservedWorstCaseUsd).toFixed(8))
          : 0;
      const exceededLease = nextSettled + nextActive > cur.leaseCeilingUsd + EPS;
      const exceededGlobal = cur.globalPriorCommittedUsd + nextSettled + nextActive > cur.globalCeilingUsd + EPS;
      const ceilingExceeded = exceededLease || exceededGlobal;

      this.db
        .query("UPDATE reservations SET status = 'settled', settled_actual_usd = ?, settled_at = ? WHERE reservation_id = ?")
        .run(settledUsd, nowIso, reservationId);
      this.db
        .query('UPDATE lease_meta SET active_reserved_usd = ?, settled_actual_usd = ?, updated_at = ? WHERE singleton = 1')
        .run(nextActive, nextSettled, nowIso);

      if (overshootUsd > 0) {
        this.db
          .query(
            `INSERT INTO settle_overshoots (
              reservation_id, call_id, cell_key, reserved_worst_case_usd, settled_actual_usd,
              overshoot_usd, exceeded_lease_ceiling, exceeded_global_ceiling, at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            reservationId,
            entry.callId,
            entry.cellKey,
            entry.reservedWorstCaseUsd,
            settledUsd,
            overshootUsd,
            exceededLease ? 1 : 0,
            exceededGlobal ? 1 : 0,
            nowIso,
          );
      }
      if (ceilingExceeded && entry.cellKey) {
        this.db.query('INSERT OR IGNORE INTO incomplete_cells (cell_key) VALUES (?)').run(entry.cellKey);
      }

      return {
        ...entry,
        status: 'settled',
        settledActualUsd: settledUsd,
        settledAt: nowIso,
        overshootUsd,
        ceilingExceeded,
      };
    });
  }

  /**
   * Fail-closed post-dispatch settlement: charges the full reservedWorstCaseUsd when a provider
   * call fails after dispatch (timeout, HTTP 5xx, connection drop, or missing usage) so billed
   * failures can never be silently refunded to $0.
   */
  chargeReservation(reservationId: string): ActiveReservation {
    return this.withImmediateTx(() => {
      const cur = this.reloadValidatedLocked();
      const entry = cur.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      const chargedUsd = Number(entry.reservedWorstCaseUsd.toFixed(8));
      const nextActive = Math.max(0, Number((cur.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));
      const nextSettled = Number((cur.settledActualUsd + chargedUsd).toFixed(8));

      this.db
        .query("UPDATE reservations SET status = 'charged_reservation', settled_actual_usd = ?, settled_at = ? WHERE reservation_id = ?")
        .run(chargedUsd, nowIso, reservationId);
      this.db
        .query('UPDATE lease_meta SET active_reserved_usd = ?, settled_actual_usd = ?, updated_at = ? WHERE singleton = 1')
        .run(nextActive, nextSettled, nowIso);

      return {
        ...entry,
        status: 'charged_reservation',
        settledActualUsd: chargedUsd,
        settledAt: nowIso,
      };
    });
  }

  /** Release an unused reservation strictly after a proven pre-dispatch abort (0 provider calls sent). */
  releaseOnAbort(reservationId: string): ActiveReservation {
    return this.withImmediateTx(() => {
      const cur = this.reloadValidatedLocked();
      const entry = cur.reservations.find(r => r.reservationId === reservationId);
      if (!entry || entry.status !== 'active') {
        throw new LeaseRefusedError('LEASE_ALREADY_SETTLED', `reservation ${reservationId} is not active`);
      }
      const nowIso = new Date().toISOString();
      const nextActive = Math.max(0, Number((cur.activeReservedUsd - entry.reservedWorstCaseUsd).toFixed(8)));

      this.db
        .query("UPDATE reservations SET status = 'released', settled_actual_usd = 0, settled_at = ? WHERE reservation_id = ?")
        .run(nowIso, reservationId);
      this.db
        .query('UPDATE lease_meta SET active_reserved_usd = ?, updated_at = ? WHERE singleton = 1')
        .run(nextActive, nowIso);

      return {
        ...entry,
        status: 'released',
        settledActualUsd: 0,
        settledAt: nowIso,
      };
    });
  }
}

/**
 * Guard preventing accidental live provider dispatch unless all required gates
 * (native approval token, verified persistent lease, and passing keyless --selftest) are explicitly met.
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
      'Live paid inference is hard-locked until native pre-spend gate approval, bounded persistent lease verification, and keyless --selftest all pass.',
      gate,
    );
  }
}

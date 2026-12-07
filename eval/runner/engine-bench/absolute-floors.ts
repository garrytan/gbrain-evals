/**
 * Configurable absolute score floor evaluator for engine-bench E1-E3 eval gates.
 *
 * Engine-vs-engine relative parity gates alone can read green when PGLite, Postgres and Rust share a failure
 * (for example, all three scoring 0.00 on a retrieval arm or running 0/0 cases). This module evaluates an explicit
 * `AbsoluteFloorTable` against Rust AND each reference TypeScript engine (`pglite`, `postgres`) on every covered
 * E1-E3 row, including LongMemEval-S arms via `answers.engines`.
 *
 * No numeric E1-E3 floor thresholds are built in or active by default. Callers activate floors explicitly via
 * `--floors <path.json>` or by passing a validated `AbsoluteFloorTable` to `evalGates` / `buildEvalGates`.
 */

import { createHash } from 'node:crypto';
import type { EvalEngineKind } from '../eval-engine.ts';

export const ABSOLUTE_FLOORS_SCHEMA_VERSION = 'engine-bench.absolute-floors/1';

export type FloorEngine = EvalEngineKind;
export const FLOOR_ENGINES: readonly FloorEngine[] = ['pglite', 'postgres', 'rust'];
const TS_FLOOR_ENGINES: readonly FloorEngine[] = ['pglite', 'postgres'];
const LME_ARMS = ['keyword', 'vector', 'hybrid'] as const;
type LmeArm = (typeof LME_ARMS)[number];

export interface MetricFloorConstraint {
  /** Inclusive lower bound: value >= min. */
  min?: number;
  /** Inclusive upper bound: value <= max (e.g. max: 0 for errors === 0, leaks === 0, operations_missing === 0). */
  max?: number;
  /** Inclusive minimum count floor: value >= minCount (e.g. controls_detect_leak >= 1, probes_scored >= 4). */
  minCount?: number;
  /** Inclusive minimum denominator floor: value >= minDenominator (anti-empty-run guard blocking 0/0). */
  minDenominator?: number;
  /** Require this metric to equal another numeric metric on the same engine (e.g. ops_succeeded === ops_attempted). */
  equalsMetric?: string;
}

export interface AbsoluteFloorRule {
  /** Suite row ID (e.g. "cat13b/top1", "brainbench/cats-1-2") or LongMemEval-S arm/row ID (e.g. "lme-s/keyword"). */
  row: string;
  /** Per-metric constraints evaluated on every target engine. */
  metrics?: Record<string, MetricFloorConstraint>;
  /** Optional shorthand for a minimum denominator check (equivalent to metrics[metric].minDenominator = min). */
  minDenominator?: { metric: string; min: number };
  /** Optional shorthand for a minimum count check (equivalent to metrics[metric].minCount = min). */
  minCount?: { metric: string; min: number };
  /** Target engines for this rule; defaults to ['pglite', 'postgres', 'rust']. */
  engines?: FloorEngine[];
  /** Permitted only on non-gating rows (e.g. cat13/ndcg5); reports breaches without flipping a gate verdict. */
  advisory?: boolean;
  /** Optional human-readable rationale. */
  note?: string;
}

export interface AbsoluteFloorTable {
  schema_version: typeof ABSOLUTE_FLOORS_SCHEMA_VERSION;
  approved_by?: string | null;
  rules: AbsoluteFloorRule[];
}

export type FloorBreachKind = 'floor_breach' | 'shared_floor_failure';

export interface AbsoluteFloorBreach {
  gate: 'E1' | 'E2' | 'E3';
  row_id: string;
  rule_row: string;
  gating: boolean;
  advisory: boolean;
  kind: FloorBreachKind;
  metric: string;
  engines: FloorEngine[];
  values: Partial<Record<FloorEngine, number | null>>;
  constraint: MetricFloorConstraint;
  reason: string;
}

export type AbsoluteFloorsReport =
  | { active: false; source: null }
  | {
      active: true;
      source: string;
      source_sha256: string | null;
      table_sha256: string;
      schema_version: typeof ABSOLUTE_FLOORS_SCHEMA_VERSION;
      approved_by: string | null;
      rules_count: number;
      rules: AbsoluteFloorRule[];
      breaches: AbsoluteFloorBreach[];
      /** On a FINAL file: each attested preregistration, at its attested commit, that names `table_sha256`. */
      preregistered_in?: Array<{ preregistration: string; preregistration_commit: string }>;
    };

export interface FloorGateLoss {
  id: string;
  reason: string;
}

export interface FloorGateRow {
  id: string;
  benchmark: string;
  gating: boolean;
  verdict: 'PASS' | 'FAIL' | 'NOT_RUN';
  reason?: string;
  measured?: Record<string, unknown>;
  reading?: string;
  losses?: FloorGateLoss[];
}

export interface FloorGate {
  verdict: 'PASS' | 'FAIL' | 'NOT_RUN';
  threshold: string;
  measured: unknown;
  rows: FloorGateRow[];
  losses: Array<FloorGateLoss & { gating: boolean }>;
}

export interface AnswersEngineRecall {
  recall_all_at_5: number | null;
  recall_any_at_5?: number | null;
  n_scored: number;
}

export interface AnswersEngineSummary {
  kind: FloorEngine;
  status?: string;
  n_questions?: number;
  n_errors?: number;
  recall?: Partial<Record<LmeArm, AnswersEngineRecall>>;
}

export interface FloorAnswersInput {
  engines?: AnswersEngineSummary[];
}

const KNOWN_SUITE_ROWS: Readonly<Record<string, { gate: 'E1' | 'E2' | 'E3'; gating: boolean }>> = {
  'cat13/ndcg5': { gate: 'E1', gating: false },
  'cat13b/top1': { gate: 'E1', gating: true },
  cat10: { gate: 'E1', gating: true },
  cat12: { gate: 'E1', gating: true },
  cat7: { gate: 'E1', gating: false },
  'brainbench/cats-1-2': { gate: 'E2', gating: true },
  'brainbench/cat3': { gate: 'E2', gating: true },
  'brainbench/cat4': { gate: 'E2', gating: true },
  'brainbench/type-accuracy': { gate: 'E2', gating: true },
  'brainbench/cat24': { gate: 'E2', gating: true },
  'memory-verb-conformance': { gate: 'E2', gating: true },
  cat22: { gate: 'E3', gating: true },
  cat19: { gate: 'E3', gating: true },
  cat27: { gate: 'E3', gating: true },
  cat23: { gate: 'E3', gating: true },
};

const KNOWN_LME_ARMS = new Set<string>(LME_ARMS.map(a => `lme-s/${a}`));
const KNOWN_LME_ROWS = new Set<string>(
  LME_ARMS.flatMap(a => TS_FLOOR_ENGINES.map(e => `lme-s/${a}/vs-${e}`)),
);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const ALLOWED_TABLE_KEYS = new Set(['schema_version', 'approved_by', 'rules']);
const ALLOWED_RULE_KEYS = new Set(['row', 'metrics', 'minDenominator', 'minCount', 'engines', 'advisory', 'note']);
const ALLOWED_CONSTRAINT_KEYS = new Set(['min', 'max', 'minCount', 'minDenominator', 'equalsMetric']);
const ALLOWED_SHORTHAND_KEYS = new Set(['metric', 'min']);

function rejectUnknownKeys(label: string, obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const unknown = Object.keys(obj).filter(k => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`${label}: unknown key(s) [${unknown.join(', ')}] (allowed: [${[...allowed].join(', ')}])`);
  }
}

function isKnownRowTarget(row: string): boolean {
  return Object.hasOwn(KNOWN_SUITE_ROWS, row) || KNOWN_LME_ARMS.has(row) || KNOWN_LME_ROWS.has(row);
}

function isGatingRowTarget(row: string): boolean {
  if (KNOWN_LME_ARMS.has(row) || KNOWN_LME_ROWS.has(row)) return true;
  return KNOWN_SUITE_ROWS[row]?.gating ?? true;
}

function validateConstraint(ruleRow: string, metric: string, c: unknown): MetricFloorConstraint {
  if (!isPlainObject(c)) {
    throw new Error(`absolute floor rule ${ruleRow}.${metric}: constraint must be an object`);
  }
  rejectUnknownKeys(`absolute floor rule ${ruleRow}.${metric}`, c, ALLOWED_CONSTRAINT_KEYS);
  const out: MetricFloorConstraint = {};
  for (const key of ['min', 'max', 'minCount', 'minDenominator'] as const) {
    if (c[key] !== undefined) {
      if (typeof c[key] !== 'number' || !Number.isFinite(c[key] as number)) {
        throw new Error(`absolute floor rule ${ruleRow}.${metric}.${key}: must be a finite number`);
      }
      out[key] = c[key] as number;
    }
  }
  if (c.equalsMetric !== undefined) {
    if (typeof c.equalsMetric !== 'string' || c.equalsMetric.trim() === '') {
      throw new Error(`absolute floor rule ${ruleRow}.${metric}.equalsMetric: must be a non-empty metric name`);
    }
    out.equalsMetric = c.equalsMetric.trim();
  }
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) {
    throw new Error(`absolute floor rule ${ruleRow}.${metric}: min (${out.min}) exceeds max (${out.max})`);
  }
  if (out.minCount !== undefined && out.minCount < 0) {
    throw new Error(`absolute floor rule ${ruleRow}.${metric}.minCount: must be >= 0`);
  }
  if (out.minDenominator !== undefined && out.minDenominator < 0) {
    throw new Error(`absolute floor rule ${ruleRow}.${metric}.minDenominator: must be >= 0`);
  }
  if (
    out.min === undefined &&
    out.max === undefined &&
    out.minCount === undefined &&
    out.minDenominator === undefined &&
    out.equalsMetric === undefined
  ) {
    throw new Error(`absolute floor rule ${ruleRow}.${metric}: must specify at least one bound (min, max, minCount, minDenominator, or equalsMetric)`);
  }
  return out;
}

function mergedConstraints(rule: AbsoluteFloorRule): Map<string, MetricFloorConstraint> {
  const map = new Map<string, MetricFloorConstraint>();
  for (const [metric, constraint] of Object.entries(rule.metrics ?? {})) {
    map.set(metric, { ...constraint });
  }
  if (rule.minDenominator) {
    const prev = map.get(rule.minDenominator.metric) ?? {};
    map.set(rule.minDenominator.metric, {
      ...prev,
      minDenominator: prev.minDenominator !== undefined
        ? Math.max(prev.minDenominator, rule.minDenominator.min)
        : rule.minDenominator.min,
    });
  }
  if (rule.minCount) {
    const prev = map.get(rule.minCount.metric) ?? {};
    map.set(rule.minCount.metric, {
      ...prev,
      minCount: prev.minCount !== undefined
        ? Math.max(prev.minCount, rule.minCount.min)
        : rule.minCount.min,
    });
  }
  return map;
}

/** Validate and normalize a parsed JSON value into an `AbsoluteFloorTable`. Fails closed on unknown rows or bad bounds. */
export function parseAbsoluteFloorTable(raw: unknown): AbsoluteFloorTable {
  if (!isPlainObject(raw)) throw new Error('absolute floor table must be a JSON object');
  rejectUnknownKeys('absolute floor table', raw, ALLOWED_TABLE_KEYS);
  if (raw.schema_version !== ABSOLUTE_FLOORS_SCHEMA_VERSION) {
    throw new Error(`absolute floor table schema_version must be "${ABSOLUTE_FLOORS_SCHEMA_VERSION}", got ${JSON.stringify(raw.schema_version)}`);
  }
  if (!Array.isArray(raw.rules)) throw new Error('absolute floor table must have a rules array');
  if (raw.approved_by !== undefined && raw.approved_by !== null && typeof raw.approved_by !== 'string') {
    throw new Error('absolute floor table approved_by must be a string or null');
  }

  const seenRows = new Set<string>();
  const rules: AbsoluteFloorRule[] = [];

  for (let i = 0; i < raw.rules.length; i++) {
    const r = raw.rules[i];
    if (!isPlainObject(r)) throw new Error(`absolute floor rules[${i}] must be an object`);
    rejectUnknownKeys(`absolute floor rules[${i}]`, r, ALLOWED_RULE_KEYS);
    if (typeof r.row !== 'string' || r.row.trim() === '') {
      throw new Error(`absolute floor rules[${i}].row must be a non-empty string`);
    }
    const row = r.row.trim();
    if (!isKnownRowTarget(row)) {
      throw new Error(`absolute floor rules[${i}]: unknown E1-E3 row "${row}"`);
    }
    if (seenRows.has(row)) {
      throw new Error(`absolute floor table has duplicate rule for row "${row}"`);
    }
    seenRows.add(row);

    const advisory = r.advisory === true;
    if (r.advisory !== undefined && typeof r.advisory !== 'boolean') {
      throw new Error(`absolute floor rule ${row}.advisory must be a boolean`);
    }
    if (advisory && isGatingRowTarget(row)) {
      throw new Error(`absolute floor rule ${row}: advisory=true is not permitted on gating row "${row}"`);
    }

    let engines: FloorEngine[] | undefined;
    if (r.engines !== undefined) {
      if (!Array.isArray(r.engines) || r.engines.length === 0) {
        throw new Error(`absolute floor rule ${row}.engines must be a non-empty array`);
      }
      const deduped: FloorEngine[] = [];
      for (const eng of r.engines) {
        if (typeof eng !== 'string' || !(FLOOR_ENGINES as readonly string[]).includes(eng)) {
          throw new Error(`absolute floor rule ${row}.engines: unknown engine "${String(eng)}"`);
        }
        if (!deduped.includes(eng as FloorEngine)) deduped.push(eng as FloorEngine);
      }
      const pair = lmeRowParts(row);
      if (pair) {
        const pairAllowed: readonly FloorEngine[] = [pair.tsEngine, 'rust'];
        const outside = deduped.filter(e => !pairAllowed.includes(e));
        if (outside.length > 0) {
          throw new Error(
            `absolute floor rule ${row}.engines: engine(s) [${outside.join(', ')}] do not belong to paired row "${row}" (allowed: [${pairAllowed.join(', ')}])`,
          );
        }
      } else if (KNOWN_LME_ARMS.has(row)) {
        for (const ts of TS_FLOOR_ENGINES) {
          const pairEngines: readonly FloorEngine[] = [ts, 'rust'];
          if (!pairEngines.some(e => deduped.includes(e))) {
            throw new Error(
              `absolute floor rule ${row}.engines [${deduped.join(', ')}] checks zero engines on paired row "${row}/vs-${ts}"; target "${row}/vs-${deduped[0]}" directly or include "rust"`,
            );
          }
        }
      }
      engines = deduped;
    }

    if (r.note !== undefined && typeof r.note !== 'string') {
      throw new Error(`absolute floor rule ${row}.note must be a string`);
    }

    const metrics: Record<string, MetricFloorConstraint> = {};
    if (r.metrics !== undefined) {
      if (!isPlainObject(r.metrics)) {
        throw new Error(`absolute floor rule ${row}.metrics must be an object`);
      }
      for (const [metric, constraint] of Object.entries(r.metrics)) {
        if (metric.trim() === '') throw new Error(`absolute floor rule ${row}: empty metric name`);
        metrics[metric] = validateConstraint(row, metric, constraint);
      }
    }

    let minDenominator: { metric: string; min: number } | undefined;
    if (r.minDenominator !== undefined) {
      if (!isPlainObject(r.minDenominator)) {
        throw new Error(`absolute floor rule ${row}.minDenominator must be an object`);
      }
      rejectUnknownKeys(`absolute floor rule ${row}.minDenominator`, r.minDenominator, ALLOWED_SHORTHAND_KEYS);
      if (typeof r.minDenominator.metric !== 'string' || r.minDenominator.metric.trim() === '') {
        throw new Error(`absolute floor rule ${row}.minDenominator.metric must be a non-empty string`);
      }
      if (typeof r.minDenominator.min !== 'number' || !Number.isFinite(r.minDenominator.min) || r.minDenominator.min < 0) {
        throw new Error(`absolute floor rule ${row}.minDenominator.min must be a finite number >= 0`);
      }
      minDenominator = { metric: r.minDenominator.metric.trim(), min: r.minDenominator.min };
    }

    let minCount: { metric: string; min: number } | undefined;
    if (r.minCount !== undefined) {
      if (!isPlainObject(r.minCount)) {
        throw new Error(`absolute floor rule ${row}.minCount must be an object`);
      }
      rejectUnknownKeys(`absolute floor rule ${row}.minCount`, r.minCount, ALLOWED_SHORTHAND_KEYS);
      if (typeof r.minCount.metric !== 'string' || r.minCount.metric.trim() === '') {
        throw new Error(`absolute floor rule ${row}.minCount.metric must be a non-empty string`);
      }
      if (typeof r.minCount.min !== 'number' || !Number.isFinite(r.minCount.min) || r.minCount.min < 0) {
        throw new Error(`absolute floor rule ${row}.minCount.min must be a finite number >= 0`);
      }
      minCount = { metric: r.minCount.metric.trim(), min: r.minCount.min };
    }

    if (Object.keys(metrics).length === 0 && !minDenominator && !minCount) {
      throw new Error(`absolute floor rule ${row}: must define at least one metric constraint, minDenominator, or minCount`);
    }

    rules.push({
      row,
      ...(Object.keys(metrics).length > 0 ? { metrics } : {}),
      ...(minDenominator ? { minDenominator } : {}),
      ...(minCount ? { minCount } : {}),
      ...(engines ? { engines } : {}),
      ...(advisory ? { advisory: true } : {}),
      ...(typeof r.note === 'string' ? { note: r.note } : {}),
    });
  }

  // Reject overlapping arm-level and paired-row rules on the same LME-S arm.
  for (const arm of LME_ARMS) {
    const armKey = `lme-s/${arm}`;
    if (seenRows.has(armKey)) {
      for (const ts of TS_FLOOR_ENGINES) {
        const pairKey = `${armKey}/vs-${ts}`;
        if (seenRows.has(pairKey)) {
          throw new Error(`absolute floor table defines both arm rule "${armKey}" and paired rule "${pairKey}"; choose one`);
        }
      }
    }
  }

  return {
    schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
    ...(raw.approved_by !== undefined ? { approved_by: raw.approved_by as string | null } : {}),
    rules,
  };
}

export function validateAbsoluteFloorTable(table: AbsoluteFloorTable): AbsoluteFloorTable {
  return parseAbsoluteFloorTable(table);
}

function lmeRowParts(rowId: string): { arm: LmeArm; tsEngine: 'pglite' | 'postgres' } | null {
  const m = /^lme-s\/(keyword|vector|hybrid)\/vs-(pglite|postgres)$/.exec(rowId);
  if (!m) return null;
  return { arm: m[1] as LmeArm, tsEngine: m[2] as 'pglite' | 'postgres' };
}

function lmeEngineMetricMap(
  answers: FloorAnswersInput | null,
  arm: LmeArm,
  engine: FloorEngine,
): Record<string, number | null> | null {
  const summary = answers?.engines?.find(e => e.kind === engine);
  if (!summary) return null;
  const r = summary.recall?.[arm];
  const recallAll = typeof r?.recall_all_at_5 === 'number' && Number.isFinite(r.recall_all_at_5) ? r.recall_all_at_5 : null;
  const recallAny = typeof r?.recall_any_at_5 === 'number' && Number.isFinite(r.recall_any_at_5) ? r.recall_any_at_5 : null;
  const nScored = typeof r?.n_scored === 'number' && Number.isFinite(r.n_scored) ? r.n_scored : null;
  const nQuestions = typeof summary.n_questions === 'number' && Number.isFinite(summary.n_questions) ? summary.n_questions : null;
  const nErrors = typeof summary.n_errors === 'number' && Number.isFinite(summary.n_errors) ? summary.n_errors : null;
  return {
    recall_all_at_5: recallAll,
    'recall_all@5': recallAll,
    recall_any_at_5: recallAny,
    'recall_any@5': recallAny,
    n_scored: nScored,
    n_questions: nQuestions,
    n_errors: nErrors,
  };
}

function suiteEngineMetricMap(row: FloorGateRow, engine: FloorEngine): Record<string, number | null> | null {
  const raw = row.measured?.[engine];
  if (!isPlainObject(raw)) return null;
  const out: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return out;
}

function formatNum(v: number | null): string {
  if (v === null) return 'missing';
  return Number.isInteger(v) ? String(v) : v.toFixed(4);
}

function checkEngineMetric(
  metric: string,
  constraint: MetricFloorConstraint,
  values: Record<string, number | null> | null,
): { failed: boolean; actual: number | null; detail: string | null } {
  if (!values) {
    return { failed: true, actual: null, detail: `${metric}=missing (no engine metrics)` };
  }
  const actual = Object.hasOwn(values, metric) ? values[metric]! : null;
  if (actual === null) {
    return { failed: true, actual: null, detail: `${metric}=missing` };
  }
  const violations: string[] = [];
  if (constraint.min !== undefined && !(actual >= constraint.min)) {
    violations.push(`${formatNum(actual)} < min ${constraint.min}`);
  }
  if (constraint.max !== undefined && !(actual <= constraint.max)) {
    violations.push(`${formatNum(actual)} > max ${constraint.max}`);
  }
  if (constraint.minCount !== undefined && !(actual >= constraint.minCount)) {
    violations.push(`${formatNum(actual)} < minCount ${constraint.minCount}`);
  }
  if (constraint.minDenominator !== undefined && !(actual >= constraint.minDenominator)) {
    violations.push(`${formatNum(actual)} < minDenominator ${constraint.minDenominator}`);
  }
  if (constraint.equalsMetric !== undefined) {
    const other = Object.hasOwn(values, constraint.equalsMetric) ? values[constraint.equalsMetric]! : null;
    if (other === null) {
      violations.push(`${constraint.equalsMetric}=missing`);
    } else if (actual !== other) {
      violations.push(`${formatNum(actual)} !== ${constraint.equalsMetric} (${formatNum(other)})`);
    }
  }
  if (violations.length === 0) return { failed: false, actual, detail: null };
  return { failed: true, actual, detail: `${metric} ${violations.join(', ')}` };
}

function ruleForRow(table: AbsoluteFloorTable, rowId: string): AbsoluteFloorRule | null {
  const exact = table.rules.find(r => r.row === rowId);
  if (exact) return exact;
  const lme = lmeRowParts(rowId);
  if (lme) return table.rules.find(r => r.row === `lme-s/${lme.arm}`) ?? null;
  return null;
}

function targetEnginesForRow(rowId: string, rule: AbsoluteFloorRule): FloorEngine[] {
  const requested = rule.engines ?? FLOOR_ENGINES;
  const lme = lmeRowParts(rowId);
  if (lme) {
    const pair: FloorEngine[] = [lme.tsEngine, 'rust'];
    return pair.filter(e => requested.includes(e));
  }
  return [...requested];
}

function classifyBreachKind(breachedEngines: readonly FloorEngine[]): FloorBreachKind {
  const hasRust = breachedEngines.includes('rust');
  const hasTs = breachedEngines.some(e => TS_FLOOR_ENGINES.includes(e));
  return hasRust && hasTs ? 'shared_floor_failure' : 'floor_breach';
}

function recomputeGate<TGate extends FloorGate>(
  g: TGate,
  rows: FloorGateRow[],
  nonAdvisoryFloorLossIds: ReadonlySet<string>,
  nonAdvisoryBreachedRows: ReadonlySet<string>,
  nonAdvisoryNotRunRows: ReadonlySet<string>,
): TGate {
  const required = rows.filter(r => r.gating || nonAdvisoryBreachedRows.has(r.id) || nonAdvisoryNotRunRows.has(r.id));
  const verdict: FloorGate['verdict'] =
    required.some(r => r.verdict === 'FAIL')
      ? 'FAIL'
      : required.length > 0 && required.every(r => r.verdict === 'PASS')
        ? 'PASS'
        : 'NOT_RUN';
  const losses = rows.flatMap(r =>
    (r.losses ?? (r.verdict === 'FAIL' ? [{ id: r.id, reason: r.reason ?? 'failed' }] : []))
      .map(l => ({ ...l, gating: r.gating || nonAdvisoryFloorLossIds.has(l.id) })),
  );
  return { ...g, verdict, rows, losses };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function canonicalFloorTableSha256(table: AbsoluteFloorTable): string {
  return createHash('sha256').update(canonicalJson(validateAbsoluteFloorTable(table))).digest('hex');
}

const PREREG_FLOOR_DIGEST = /^absolute-floors table_sha256: `([0-9a-f]{64})`$/gm;

/** The floor-table digests a preregistration names, in order, each on its own line as absolute-floors table_sha256: `<hex>`. */
export function preregisteredFloorDigests(text: string): string[] {
  return [...text.matchAll(PREREG_FLOOR_DIGEST)].map(m => m[1]!);
}

/**
 * Evaluate an active `AbsoluteFloorTable` against E1-E3 gate rows (immutable: returns updated gates + breaches).
 * Evaluates every covered row against BOTH Rust and each reference TypeScript engine (`pglite`, `postgres`).
 * When any non-advisory floor fails on Rust, PGLite, Postgres, or all together, the row and enclosing gate flip to FAIL.
 */
export function evaluateAbsoluteFloors<TGate extends FloorGate>(
  gates: Record<'E1' | 'E2' | 'E3', TGate>,
  answers: FloorAnswersInput | null,
  floors: AbsoluteFloorTable | null | undefined,
): { gates: Record<'E1' | 'E2' | 'E3', TGate>; breaches: AbsoluteFloorBreach[] } {
  if (!floors) return { gates, breaches: [] };
  const table = validateAbsoluteFloorTable(floors);
  const breaches: AbsoluteFloorBreach[] = [];
  const nextGates = {} as Record<'E1' | 'E2' | 'E3', TGate>;

  for (const gateId of ['E1', 'E2', 'E3'] as const) {
    const originalGate = gates[gateId];
    const nonAdvisoryFloorLossIds = new Set<string>();
    const nonAdvisoryBreachedRows = new Set<string>();
    const nonAdvisoryNotRunRows = new Set<string>();

    const nextRows = originalGate.rows.map((row): FloorGateRow => {
      const rule = ruleForRow(table, row.id);
      if (!rule) return row;
      if (row.verdict === 'NOT_RUN') {
        if (rule.advisory !== true) {
          nonAdvisoryNotRunRows.add(row.id);
          const note = 'missing required measurement for active non-advisory absolute floor';
          return {
            ...row,
            reason: row.reason ? `${row.reason} | ${note}` : note,
          };
        }
        return row;
      }

      const engines = targetEnginesForRow(row.id, rule);
      if (engines.length === 0) {
        throw new Error(`absolute floor rule ${rule.row}: resolved zero target engines for row "${row.id}"; failing closed`);
      }
      const lme = lmeRowParts(row.id);
      const constraints = mergedConstraints(rule);
      const rowBreaches: AbsoluteFloorBreach[] = [];

      for (const [metric, constraint] of constraints) {
        const failedEngines: FloorEngine[] = [];
        const values: Partial<Record<FloorEngine, number | null>> = {};
        const details: string[] = [];

        for (const engine of engines) {
          const metricMap = lme
            ? lmeEngineMetricMap(answers, lme.arm, engine)
            : suiteEngineMetricMap(row, engine);
          const check = checkEngineMetric(metric, constraint, metricMap);
          values[engine] = check.actual;
          if (check.failed) {
            failedEngines.push(engine);
            details.push(`${engine}: ${check.detail}`);
          }
        }

        if (failedEngines.length > 0) {
          const kind = classifyBreachKind(failedEngines);
          const advisory = rule.advisory === true;
          const prefix = advisory ? `advisory_${kind}` : kind;
          const reason = `${prefix}: ${details.join('; ')}`;
          rowBreaches.push({
            gate: gateId,
            row_id: row.id,
            rule_row: rule.row,
            gating: !advisory,
            advisory,
            kind,
            metric,
            engines: failedEngines,
            values,
            constraint,
            reason,
          });
        }
      }

      if (rowBreaches.length === 0) return row;
      breaches.push(...rowBreaches);

      const priorLosses: FloorGateLoss[] = row.losses
        ? [...row.losses]
        : row.verdict === 'FAIL'
          ? [{ id: row.id, reason: row.reason ?? 'failed' }]
          : [];
      const addedLosses: FloorGateLoss[] = rowBreaches.map(b => {
        const id = `${row.id}:absolute-floor:${b.metric}`;
        if (!b.advisory) nonAdvisoryFloorLossIds.add(id);
        return { id, reason: b.reason };
      });
      const nonAdvisory = rowBreaches.filter(b => !b.advisory);
      if (nonAdvisory.length > 0) nonAdvisoryBreachedRows.add(row.id);
      const nextVerdict = nonAdvisory.length > 0 ? 'FAIL' : row.verdict;
      const addedReason = nonAdvisory.map(b => b.reason).join(' | ');
      const nextReason = addedReason
        ? (row.reason ? `${row.reason} | ${addedReason}` : addedReason)
        : row.reason;

      return {
        ...row,
        verdict: nextVerdict,
        ...(nextReason ? { reason: nextReason } : {}),
        losses: [...priorLosses, ...addedLosses],
      };
    });

    nextGates[gateId] = recomputeGate(
      originalGate,
      nextRows,
      nonAdvisoryFloorLossIds,
      nonAdvisoryBreachedRows,
      nonAdvisoryNotRunRows,
    );
  }

  return { gates: nextGates, breaches };
}

export function inactiveAbsoluteFloorsReport(): AbsoluteFloorsReport {
  return { active: false, source: null };
}

export function activeAbsoluteFloorsReport(
  table: AbsoluteFloorTable,
  source: string,
  breaches: AbsoluteFloorBreach[],
  sourceSha256: string | null = null,
): AbsoluteFloorsReport {
  const validated = validateAbsoluteFloorTable(table);
  return {
    active: true,
    source,
    source_sha256: sourceSha256,
    table_sha256: canonicalFloorTableSha256(validated),
    schema_version: validated.schema_version,
    approved_by: validated.approved_by ?? null,
    rules_count: validated.rules.length,
    rules: validated.rules,
    breaches,
  };
}

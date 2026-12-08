import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ABSOLUTE_FLOORS_SCHEMA_VERSION,
  buildEvalGates,
  canonicalFloorTableSha256,
  evalGates,
  evaluateAbsoluteFloors,
  main,
  parseAbsoluteFloorTable,
  preregisteredFloorDigests,
  readSuites,
  type AbsoluteFloorTable,
  type EvalGatesInput,
} from '../../eval/runner/engine-bench/eval-gates.ts';
import { aggregateLmeRows, comparePair, LME_RECALL_SCHEMA, type QuestionRow } from '../../eval/runner/engine-bench/lme-recall.ts';
import { PAIRED_OPS } from '../../eval/runner/engine-bench/perf.ts';

const N = 470;
const IDS = Array.from({ length: N }, (_, i) => 'q' + String(i).padStart(3, '0'));
const MODES = [{ engine: 'pglite' }, { engine: 'postgres' }, { engine: 'rust', multi_user: false }];
const BASE_OPTS = {
  provisional: false,
  evalsCommit: 'e1',
  engineFormatVersion: '3',
  generatedAt: '2026-12-07T16:00:00.000Z',
  ops: PAIRED_OPS,
  peelTag: (_: string) => 'c0ffee',
};

const identity = (extra: Record<string, unknown> = {}) => ({
  counted: true,
  engine_modes: MODES,
  gbrain: {
    overlay: { commit: 'c0ffee', ref: 'v0.61.0.0', checkout_dirty: false },
    rust_addon: { sha256: 'addon-sha', target: 'linux-x64-glibc' },
  },
  ...extra,
});

const input = (role: EvalGatesInput['role'], json: unknown, path = role + '.json'): EvalGatesInput => ({
  role,
  path,
  json,
  sha256: 'x',
});

function qRow(engine: 'pglite' | 'postgres' | 'rust', id: string, recall: number, arm: 'keyword' | 'vector' | 'hybrid'): QuestionRow {
  return {
    engine,
    question_id: id,
    question_type: 't',
    is_abs: false,
    num_sessions: 10,
    arms: { [arm]: { retrieved: ['s' + id], recall_all: recall, recall_any: recall, search_ms: 1 } },
    timing_ms: { open: 1, import: 1, search: 1, total: 3 },
  } as QuestionRow;
}

/** Build an LME-S answers receipt with explicit per-engine recall fractions for each arm. */
function makeAnswersWithRecall(rates: Record<'pglite' | 'postgres' | 'rust', Record<'keyword' | 'vector' | 'hybrid', number>>) {
  const arms = ['keyword', 'vector', 'hybrid'] as const;
  const comparisons = arms.flatMap(arm => {
    const rows: QuestionRow[] = [];
    for (const engine of ['pglite', 'postgres', 'rust'] as const) {
      const hits = Math.round(rates[engine][arm] * N);
      for (let i = 0; i < N; i++) {
        rows.push(qRow(engine, IDS[i]!, i < hits ? 1 : 0, arm));
      }
    }
    return [comparePair(rows, arm, 'pglite', 'rust'), comparePair(rows, arm, 'rust', 'postgres')];
  });
  const engines = (['pglite', 'postgres', 'rust'] as const).map(kind => ({
    kind,
    status: 'ran',
    n_questions: N,
    n_errors: 0,
    recall: Object.fromEntries(
      arms.map(arm => [arm, { recall_all_at_5: rates[kind][arm], recall_any_at_5: rates[kind][arm], n_scored: N }]),
    ),
  }));
  return {
    schema: LME_RECALL_SCHEMA,
    dataset: { sha256: 'lme-s', matches_published_sha256: true },
    engines,
    comparisons,
  };
}

function makeSuite(
  id: string,
  gate: 'E1' | 'E2' | 'E3',
  measured: Record<'pglite' | 'postgres' | 'rust', Record<string, number> | null>,
  verdict: 'PASS' | 'FAIL' | 'NOT_RUN' = 'PASS',
  extra: Record<string, unknown> = {},
) {
  return {
    schema: 'engine-bench.gate-suite/1',
    suite: id,
    gate,
    counted: true,
    gbrain: {
      overlay: { commit: 'c0ffee', ref: 'v0.61.0.0', checkout_dirty: false },
      rust_addon: { sha256: 'addon-sha', target: 'linux-x64-glibc' },
    },
    verdict,
    rows: [{ id, benchmark: id, verdict, measured, reason: null }],
    losses: [],
    amendment_text: 'reading for ' + id,
    engine_modes: MODES,
    ...extra,
  };
}

function passingSuitesMap(overrides: Record<string, ReturnType<typeof makeSuite>> = {}) {
  const defaults: Record<string, ReturnType<typeof makeSuite>> = {
    'cat13/ndcg5': makeSuite('cat13/ndcg5', 'E1', { pglite: { ndcg5: 0.6 }, postgres: { ndcg5: 0.6 }, rust: { ndcg5: 0.6 } }),
    'cat13b/top1': makeSuite('cat13b/top1', 'E1', { pglite: { top1: 0.9 }, postgres: { top1: 0.9 }, rust: { top1: 0.9 } }),
    cat10: makeSuite('cat10', 'E1', {
      pglite: { ops_succeeded: 133, ops_attempted: 133 },
      postgres: { ops_succeeded: 133, ops_attempted: 133 },
      rust: { ops_succeeded: 133, ops_attempted: 133 },
    }),
    cat12: makeSuite('cat12', 'E1', {
      pglite: { passed: 24, total: 24, operations: 224, operations_missing: 0 },
      postgres: { passed: 24, total: 24, operations: 224, operations_missing: 0 },
      rust: { passed: 24, total: 24, operations: 224, operations_missing: 0 },
    }),
    cat7: makeSuite('cat7', 'E1', { pglite: { 'get_page@1000.p50_ms': 1 }, postgres: { 'get_page@1000.p50_ms': 1 }, rust: { 'get_page@1000.p50_ms': 1 } }),
    'brainbench/cats-1-2': makeSuite('brainbench/cats-1-2', 'E2', {
      pglite: { r5: 0.92, p5: 0.34, questions: 145 },
      postgres: { r5: 0.92, p5: 0.34, questions: 145 },
      rust: { r5: 0.92, p5: 0.34, questions: 145 },
    }),
    'brainbench/cat3': makeSuite('brainbench/cat3', 'E2', {
      pglite: { r5_documented: 1.0, p5_documented: 0.2 },
      postgres: { r5_documented: 1.0, p5_documented: 0.2 },
      rust: { r5_documented: 1.0, p5_documented: 0.2 },
    }),
    'brainbench/cat4': makeSuite('brainbench/cat4', 'E2', {
      pglite: { passed: 114, total: 114 },
      postgres: { passed: 114, total: 114 },
      rust: { passed: 114, total: 114 },
    }),
    'brainbench/type-accuracy': makeSuite('brainbench/type-accuracy', 'E2', {
      pglite: { type_accuracy: 0.77, strict_f1: 0.26 },
      postgres: { type_accuracy: 0.77, strict_f1: 0.26 },
      rust: { type_accuracy: 0.77, strict_f1: 0.26 },
    }),
    'brainbench/cat24': makeSuite('brainbench/cat24', 'E2', {
      pglite: { passed: 7, total: 7 },
      postgres: { passed: 7, total: 7 },
      rust: { passed: 7, total: 7 },
    }),
    'memory-verb-conformance': makeSuite('memory-verb-conformance', 'E2', {
      pglite: { passed: 24, total: 24 },
      postgres: { passed: 24, total: 24 },
      rust: { passed: 24, total: 24 },
    }),
    cat22: makeSuite('cat22', 'E3', {
      pglite: { leaks: 0, controls_detect_leak: 1 },
      postgres: { leaks: 0, controls_detect_leak: 1 },
      rust: { leaks: 0, controls_detect_leak: 1 },
    }),
    cat19: makeSuite('cat19', 'E3', {
      pglite: { brain_score: 85, gates_passed: 5 },
      postgres: { brain_score: 85, gates_passed: 5 },
      rust: { brain_score: 85, gates_passed: 5 },
    }),
    cat27: makeSuite('cat27', 'E3', {
      pglite: { ndcg10_points: 52.6, top1_hits: 1, probes_scored: 4, errors: 0 },
      postgres: { ndcg10_points: 52.6, top1_hits: 1, probes_scored: 4, errors: 0 },
      rust: { ndcg10_points: 52.6, top1_hits: 1, probes_scored: 4, errors: 0 },
    }),
    cat23: makeSuite('cat23', 'E3', {
      pglite: { redirects_correct: 6, refusals_correct: 3, resolver_errors: 0 },
      postgres: { redirects_correct: 6, refusals_correct: 3, resolver_errors: 0 },
      rust: { redirects_correct: 6, refusals_correct: 3, resolver_errors: 0 },
    }),
  };
  const merged = { ...defaults, ...overrides };
  return readSuites(Object.entries(merged).map(([id, json]) => ({ path: id + '.json', json })));
}

describe('evaluateAbsoluteFloors — shared-failure, single-engine, anti-empty-run, and Wave-1 preservation', () => {
  test('shared failure where PGLite = Postgres = Rust = 0.00 passes relative parity alone, then FAILS under active absolute floors', () => {
    const allZero = makeAnswersWithRecall({
      pglite: { keyword: 0, vector: 0, hybrid: 0 },
      postgres: { keyword: 0, vector: 0, hybrid: 0 },
      rust: { keyword: 0, vector: 0, hybrid: 0 },
    });
    const suites = passingSuitesMap({
      'cat13b/top1': makeSuite('cat13b/top1', 'E1', { pglite: { top1: 0 }, postgres: { top1: 0 }, rust: { top1: 0 } }),
      'brainbench/cats-1-2': makeSuite('brainbench/cats-1-2', 'E2', {
        pglite: { r5: 0, p5: 0, questions: 145 },
        postgres: { r5: 0, p5: 0, questions: 145 },
        rust: { r5: 0, p5: 0, questions: 145 },
      }),
      cat27: makeSuite('cat27', 'E3', {
        pglite: { ndcg10_points: 0, top1_hits: 0, probes_scored: 4, errors: 0 },
        postgres: { ndcg10_points: 0, top1_hits: 0, probes_scored: 4, errors: 0 },
        rust: { ndcg10_points: 0, top1_hits: 0, probes_scored: 4, errors: 0 },
      }),
    });

    const withoutFloors = evalGates(allZero, suites);
    expect(withoutFloors.E1.verdict).toBe('PASS');
    expect(withoutFloors.E2.verdict).toBe('PASS');
    expect(withoutFloors.E3.verdict).toBe('PASS');

    const floors: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      approved_by: 'test-fixture',
      rules: [
        { row: 'lme-s/keyword', metrics: { 'recall_all@5': { min: 0.5 }, n_scored: { minDenominator: 470 } } },
        { row: 'lme-s/vector', metrics: { recall_all_at_5: { min: 0.5 } } },
        { row: 'lme-s/hybrid', metrics: { recall_all_at_5: { min: 0.5 } } },
        { row: 'cat13b/top1', metrics: { top1: { min: 0.5 } } },
        { row: 'brainbench/cats-1-2', metrics: { r5: { min: 0.5 }, p5: { min: 0.2 }, questions: { minDenominator: 145 } } },
        { row: 'cat27', metrics: { ndcg10_points: { min: 20 }, top1_hits: { minCount: 1 }, errors: { max: 0 } } },
      ],
    };
    const { gates, breaches } = evaluateAbsoluteFloors(withoutFloors, allZero, floors);
    expect(gates.E1.verdict).toBe('FAIL');
    expect(gates.E2.verdict).toBe('FAIL');
    expect(gates.E3.verdict).toBe('FAIL');

    const lmeKwPg = gates.E1.rows.find(r => r.id === 'lme-s/keyword/vs-pglite')!;
    expect(lmeKwPg.verdict).toBe('FAIL');
    expect(lmeKwPg.reason).toContain('shared_floor_failure');
    expect(breaches.find(b => b.row_id === 'lme-s/keyword/vs-pglite')?.kind).toBe('shared_floor_failure');
    expect(breaches.find(b => b.row_id === 'cat13b/top1')).toMatchObject({
      kind: 'shared_floor_failure',
      engines: ['pglite', 'postgres', 'rust'],
    });
    expect(breaches.find(b => b.row_id === 'brainbench/cats-1-2' && b.metric === 'r5')?.kind).toBe('shared_floor_failure');
    expect(breaches.find(b => b.row_id === 'cat27' && b.metric === 'ndcg10_points')?.kind).toBe('shared_floor_failure');
  });

  test('single-engine floor breach on PGLite, Postgres, or Rust independently fails its row and enclosing gate', () => {
    const goodAnswers = makeAnswersWithRecall({
      pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    });
    const floors: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      rules: [
        { row: 'lme-s/keyword', metrics: { recall_all_at_5: { min: 0.7 } } },
        { row: 'cat13b/top1', metrics: { top1: { min: 0.7 } } },
      ],
    };

    const pgliteLow = evalGates(
      goodAnswers,
      passingSuitesMap({ 'cat13b/top1': makeSuite('cat13b/top1', 'E1', { pglite: { top1: 0.4 }, postgres: { top1: 0.9 }, rust: { top1: 0.9 } }) }),
    );
    expect(pgliteLow.E1.verdict).toBe('PASS');
    const resPg = evaluateAbsoluteFloors(pgliteLow, goodAnswers, floors);
    expect(resPg.gates.E1.verdict).toBe('FAIL');
    expect(resPg.breaches).toHaveLength(1);
    expect(resPg.breaches[0]).toMatchObject({ row_id: 'cat13b/top1', kind: 'floor_breach', engines: ['pglite'] });

    const pgLowAnswers = makeAnswersWithRecall({
      pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      postgres: { keyword: 0.4, vector: 0.9, hybrid: 0.9 },
      rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    });
    const basePgLow = evalGates(pgLowAnswers, passingSuitesMap());
    expect(basePgLow.E1.verdict).toBe('PASS');
    const resPostgres = evaluateAbsoluteFloors(basePgLow, pgLowAnswers, floors);
    expect(resPostgres.gates.E1.verdict).toBe('FAIL');
    expect(resPostgres.gates.E1.rows.find(r => r.id === 'lme-s/keyword/vs-pglite')!.verdict).toBe('PASS');
    expect(resPostgres.gates.E1.rows.find(r => r.id === 'lme-s/keyword/vs-postgres')!.verdict).toBe('FAIL');
    expect(resPostgres.breaches[0]).toMatchObject({ row_id: 'lme-s/keyword/vs-postgres', kind: 'floor_breach', engines: ['postgres'] });

    const rustLow = evalGates(
      goodAnswers,
      passingSuitesMap({ 'cat13b/top1': makeSuite('cat13b/top1', 'E1', { pglite: { top1: 0.9 }, postgres: { top1: 0.9 }, rust: { top1: 0.5 } }) }),
    );
    const resRust = evaluateAbsoluteFloors(rustLow, goodAnswers, floors);
    expect(resRust.gates.E1.verdict).toBe('FAIL');
    expect(resRust.breaches[0]).toMatchObject({ row_id: 'cat13b/top1', kind: 'floor_breach', engines: ['rust'] });
  });

  test('blocks 0/0 empty runs via minDenominator, shared missing ops via max: 0, equalsMetric, and missing LME-S engines', () => {
    const goodAnswers = makeAnswersWithRecall({
      pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    });
    const suites = passingSuitesMap({
      cat10: makeSuite('cat10', 'E1', {
        pglite: { ops_succeeded: 0, ops_attempted: 0 },
        postgres: { ops_succeeded: 0, ops_attempted: 0 },
        rust: { ops_succeeded: 0, ops_attempted: 0 },
      }),
      cat12: makeSuite('cat12', 'E1', {
        pglite: { passed: 24, total: 24, operations: 224, operations_missing: 2 },
        postgres: { passed: 24, total: 24, operations: 224, operations_missing: 2 },
        rust: { passed: 24, total: 24, operations: 224, operations_missing: 2 },
      }),
      cat22: makeSuite('cat22', 'E3', {
        pglite: { leaks: 0, controls_detect_leak: 0 },
        postgres: { leaks: 0, controls_detect_leak: 0 },
        rust: { leaks: 0, controls_detect_leak: 0 },
      }),
    });

    const base = evalGates(goodAnswers, suites);
    expect(base.E1.verdict).toBe('PASS');
    expect(base.E3.verdict).toBe('PASS');

    const floors: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      rules: [
        { row: 'cat10', metrics: { ops_succeeded: { equalsMetric: 'ops_attempted' } }, minDenominator: { metric: 'ops_attempted', min: 133 } },
        { row: 'cat12', metrics: { passed: { equalsMetric: 'total' }, total: { minDenominator: 24 }, operations_missing: { max: 0 } } },
        { row: 'cat22', metrics: { leaks: { max: 0 } }, minCount: { metric: 'controls_detect_leak', min: 1 } },
      ],
    };
    const res = evaluateAbsoluteFloors(base, goodAnswers, floors);
    expect(res.gates.E1.verdict).toBe('FAIL');
    expect(res.gates.E3.verdict).toBe('FAIL');
    expect(res.breaches.map(b => [b.row_id, b.metric, b.kind])).toEqual([
      ['cat10', 'ops_attempted', 'shared_floor_failure'],
      ['cat12', 'operations_missing', 'shared_floor_failure'],
      ['cat22', 'controls_detect_leak', 'shared_floor_failure'],
    ]);

    const strippedAnswers = { ...goodAnswers, engines: undefined };
    const lmeOnlyFloor: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      rules: [{ row: 'lme-s/keyword', metrics: { recall_all_at_5: { min: 0.5 } } }],
    };
    const missingEng = evaluateAbsoluteFloors(evalGates(strippedAnswers, passingSuitesMap()), strippedAnswers, lmeOnlyFloor);
    expect(missingEng.gates.E1.verdict).toBe('FAIL');
    expect(missingEng.breaches[0]!.reason).toContain('missing');
  });

  test('advisory floor on non-gating cat13/ndcg5 reports breach without failing E1; advisory on gating row is refused', () => {
    const goodAnswers = makeAnswersWithRecall({
      pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    });
    const suites = passingSuitesMap({
      'cat13/ndcg5': makeSuite('cat13/ndcg5', 'E1', { pglite: { ndcg5: 0.2 }, postgres: { ndcg5: 0.2 }, rust: { ndcg5: 0.2 } }),
    });
    const advisoryTable: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      rules: [{ row: 'cat13/ndcg5', metrics: { ndcg5: { min: 0.5 } }, advisory: true }],
    };
    const res = evaluateAbsoluteFloors(evalGates(goodAnswers, suites), goodAnswers, advisoryTable);
    expect(res.gates.E1.verdict).toBe('PASS');
    expect(res.breaches).toHaveLength(1);
    expect(res.breaches[0]).toMatchObject({ row_id: 'cat13/ndcg5', gating: false, advisory: true, kind: 'shared_floor_failure' });

    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'cat13b/top1', metrics: { top1: { min: 0.5 } }, advisory: true }],
      }),
    ).toThrow(/advisory=true is not permitted on gating row/);
  });

  test('parseAbsoluteFloorTable fails closed on invalid schema, unknown rows, duplicates, overlaps, and bad bounds', () => {
    expect(() => parseAbsoluteFloorTable({ schema_version: 'wrong', rules: [] })).toThrow(/schema_version/);
    expect(() => parseAbsoluteFloorTable({ schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION, rules: [{ row: 'cat99', metrics: { x: { min: 0 } } }] })).toThrow(/unknown E1-E3 row/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [
          { row: 'cat10', metrics: { ops_attempted: { minDenominator: 1 } } },
          { row: 'cat10', metrics: { ops_attempted: { minDenominator: 2 } } },
        ],
      }),
    ).toThrow(/duplicate rule/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [
          { row: 'lme-s/keyword', metrics: { recall_all_at_5: { min: 0.5 } } },
          { row: 'lme-s/keyword/vs-pglite', metrics: { recall_all_at_5: { min: 0.5 } } },
        ],
      }),
    ).toThrow(/both arm rule/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'cat19', metrics: { brain_score: { min: 90, max: 80 } } }],
      }),
    ).toThrow(/min \(90\) exceeds max \(80\)/);

    // Reject unknown keys at table, rule, shorthand, and constraint levels (catches misspelled bounds).
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        extra_table_key: true,
        rules: [],
      }),
    ).toThrow(/unknown key/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'cat10', engins: ['rust'], metrics: { ops_attempted: { minDenominator: 1 } } }],
      }),
    ).toThrow(/unknown key/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'cat10', metrics: { ops_attempted: { minDenomnator: 100, max: 1e9 } } }],
      }),
    ).toThrow(/unknown key/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'cat10', minDenominator: { metric: 'ops_attempted', min: 10, typo: 1 } }],
      }),
    ).toThrow(/unknown key/);

    // Reject pair-specific or arm-level LME rules whose engines would evaluate zero engines on a row.
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'lme-s/keyword/vs-pglite', engines: ['postgres'], metrics: { recall_all_at_5: { min: 0.5 } } }],
      }),
    ).toThrow(/do not belong to paired row/);
    expect(() =>
      parseAbsoluteFloorTable({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        rules: [{ row: 'lme-s/keyword', engines: ['pglite'], metrics: { recall_all_at_5: { min: 0.5 } } }],
      }),
    ).toThrow(/checks zero engines on paired row/);
  });

  test('non-advisory floor on report-only row (cat13/ndcg5 or cat7) fails E1 consistently with row verdict', () => {
    const goodAnswers = makeAnswersWithRecall({
      pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
      rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    });
    const suites = passingSuitesMap({
      'cat13/ndcg5': makeSuite('cat13/ndcg5', 'E1', { pglite: { ndcg5: 0.2 }, postgres: { ndcg5: 0.2 }, rust: { ndcg5: 0.2 } }),
    });
    const hardTable: AbsoluteFloorTable = {
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      rules: [{ row: 'cat13/ndcg5', metrics: { ndcg5: { min: 0.5 } } }],
    };
    const res = evaluateAbsoluteFloors(evalGates(goodAnswers, suites), goodAnswers, hardTable);
    expect(res.gates.E1.rows.find(r => r.id === 'cat13/ndcg5')!.verdict).toBe('FAIL');
    expect(res.gates.E1.verdict).toBe('FAIL');
    expect(res.breaches[0]).toMatchObject({ row_id: 'cat13/ndcg5', gating: true, advisory: false });
    expect(res.gates.E1.losses.some(l => l.id === 'cat13/ndcg5:absolute-floor:ndcg5' && l.gating === true)).toBe(true);

    // Omitting a suite file that has an active non-advisory floor must NEVER leave E1 PASS.
    const suitesWithoutCat13 = passingSuitesMap();
    suitesWithoutCat13.delete('cat13/ndcg5');
    const missingBase = evalGates(goodAnswers, suitesWithoutCat13);
    expect(missingBase.E1.verdict).toBe('PASS');
    const missingRes = evaluateAbsoluteFloors(missingBase, goodAnswers, hardTable);
    expect(missingRes.gates.E1.verdict).toBe('NOT_RUN');
    expect(missingRes.gates.E1.rows.find(r => r.id === 'cat13/ndcg5')!.reason).toContain('missing required measurement');
  });

  test('inactive-by-default preserves published Wave-1 v0.60.777.0 gates byte-for-byte', () => {
    const published = JSON.parse(
      readFileSync('eval/results/engine-bench/eval-gates/v0.60.777.0/8e36959c52cf4f327d1a20f634cde2e20b9069ae.json', 'utf8'),
    );
    const wave1Answers = JSON.parse(readFileSync('docs/benchmarks/2026-11-27-engine-bench/lme-recall/aggregate.json', 'utf8'));
    const suiteInputs = published.receipt_links
      .filter((l: { role: string }) => l.role === 'suite')
      .map((l: { path: string }) => ({ path: l.path, json: JSON.parse(readFileSync(l.path, 'utf8')) }));
    const rebuilt = evalGates(wave1Answers, readSuites(suiteInputs));
    expect(rebuilt).toEqual(published.gates);
  });

  test('buildEvalGates records absolute_floors inactive by default and CLI --floors activates evaluation', () => {
    const allZero = makeAnswersWithRecall({
      pglite: { keyword: 0, vector: 0, hybrid: 0 },
      postgres: { keyword: 0, vector: 0, hybrid: 0 },
      rust: { keyword: 0, vector: 0, hybrid: 0 },
    });
    const inactive = buildEvalGates([input('answers', { ...allZero, ...identity() })], BASE_OPTS);
    expect(inactive.absolute_floors).toEqual({ active: false, source: null });
    expect(inactive.judge_model_check).toEqual({
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      checked_at: BASE_OPTS.generatedAt,
      reason: 'deterministic E1-E3 retrieval/contract suites; no LLM judge',
    });

    const dir = mkdtempSync(join(tmpdir(), 'eval-gates-floors-cli-'));
    const ansPath = join(dir, 'answers.json');
    const floorsPath = join(dir, 'floors.json');
    const outPath = join(dir, 'eval-gates.json');
    writeFileSync(ansPath, JSON.stringify({ ...allZero, ...identity({ counted: false }) }));
    writeFileSync(
      floorsPath,
      JSON.stringify({
        schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
        approved_by: 'cli-test',
        rules: [{ row: 'lme-s/keyword', metrics: { recall_all_at_5: { min: 0.5 } } }],
      }),
    );

    expect(main(['--provisional', '--answers', ansPath, '--floors', floorsPath, '--out', outPath])).toBe(0);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(written.absolute_floors).toMatchObject({
      active: true,
      schema_version: ABSOLUTE_FLOORS_SCHEMA_VERSION,
      approved_by: 'cli-test',
      rules_count: 1,
    });
    expect(written.absolute_floors.source).toEndWith('/floors.json');
    expect(written.absolute_floors.source_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(written.absolute_floors.table_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(written.absolute_floors.rules).toHaveLength(1);
    expect(written.absolute_floors.breaches).toHaveLength(2);
    expect(written.gates.E1.verdict).toBe('FAIL');

    expect(() => main(['--provisional', '--answers', ansPath, '--out', outPath, '--floors'])).toThrow(/--floors requires a value/);
    const table = JSON.parse(readFileSync(floorsPath, 'utf8'));
    expect(() => buildEvalGates([input('answers', { ...allZero, ...identity() })], { ...BASE_OPTS, floors: table })).toThrow(/a FINAL file cannot apply them/);
  });
});

describe('eval-gates.ts and lme-recall.ts — fail-closed judge_model_check on counted receipts', () => {
  const goodAnswers = makeAnswersWithRecall({
    pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
  });

  test('fails closed when a counted receipt carries an unexpected judge_model or judge_model_observed on a model_judge=false wave', () => {
    expect(() =>
      buildEvalGates([input('answers', { ...goodAnswers, ...identity({ judge_model: 'gpt-6.2-astra' }) })], BASE_OPTS),
    ).toThrow(/unexpected judge model\(s\) \[gpt-6\.2-astra\]/);

    expect(() =>
      buildEvalGates([input('answers', { ...goodAnswers, ...identity({ judge_model_observed: 'claude-opus-5-5' }) })], BASE_OPTS),
    ).toThrow(/unexpected judge model\(s\) \[claude-opus-5-5\]/);

    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              judge_model_check: {
                model_judge: false,
                preregistered_judges: [],
                observed_judges: [],
                matched: false,
                checked_at: '2026-12-07T00:00:00Z',
              },
            }),
          }),
        ],
        BASE_OPTS,
      ),
    ).toThrow(/judge_model_check\.matched must be true/);
  });

  test('enforces preregistered judge list when supplied or resolved from manifest, and rejects omission or mismatch', () => {
    const judgedOpts = { ...BASE_OPTS, provisional: true, preregisteredJudges: ['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5'] };

    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ judge_model: 'openai:gpt-6.2-astra', judge_model_observed: 'gpt-6.2-astra' }) })],
        { ...judgedOpts, provisional: false },
      ),
    ).toThrow(/without a committed preregistration registry entry cannot build a FINAL file/);

    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ uses_llm_judge: true, judge_model_observed: 'gpt-6.2-astra', rows: [{ id: 'r1' }] }) })],
        judgedOpts,
      ),
    ).toThrow(/rows\[0\]\): judged receipt row carries no judge evidence/);

    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({ rows: [{ id: 'r1', judge_model: 'openai:gpt-6.2-astra', judge_model_observed: 'gpt-6.2-astra' }, { id: 'r2' }] }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/rows\[1\]\): judged receipt row carries no judge evidence/);

    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              judge_model_check: {
                model_judge: true,
                preregistered_judges: ['openai:gpt-6.2-astra'],
                observed_judges: ['gpt-6.2-astra'],
                matched: true,
                checked_at: '2026-12-07T00:00:00.000Z',
              },
            }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/\[anthropic:claude-opus-5-5\] are missing from the receipt's judge_model_check/);

    expect(() =>
      buildEvalGates([input('answers', { ...goodAnswers, ...identity() })], judgedOpts),
    ).toThrow(/omits judge_model_observed \/ judge_model_check/);

    // Requested judge_model without judge_model_observed is NEVER accepted as observed evidence.
    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ judge_model: 'openai:gpt-6.2-astra', judge_model_observed: null }) })],
        judgedOpts,
      ),
    ).toThrow(/requested model ID is not observed evidence/);

    // No-judge wave rejects uses_llm_judge=true even without a model string.
    expect(() =>
      buildEvalGates([input('answers', { ...goodAnswers, ...identity({ uses_llm_judge: true }) })], BASE_OPTS),
    ).toThrow(/uses_llm_judge=true/);

    expect(() =>
      buildEvalGates([input('answers', { ...goodAnswers, ...identity({ judge_model: 'gpt-6.2-sol' }) })], judgedOpts),
    ).toThrow(/do not match preregistered judge/);

    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ judge_model: 'openai:gpt-6.2-astra', judge_model_observed: 'claude-opus-5-5' }) })],
        judgedOpts,
      ),
    ).toThrow(/disagrees with requested judge_model/);

    const cat10Det = makeSuite(
      'cat10',
      'E1',
      {
        pglite: { ops_succeeded: 133, ops_attempted: 133 },
        postgres: { ops_succeeded: 133, ops_attempted: 133 },
        rust: { ops_succeeded: 133, ops_attempted: 133 },
      },
      'PASS',
      {
        judge_model_check: {
          model_judge: false,
          preregistered_judges: [],
          observed_judges: [],
          matched: true,
          checked_at: '2026-12-07T16:00:00.000Z',
          reason: 'deterministic E1-E3 retrieval/contract suites; no LLM judge',
        },
      },
    );
    const ok = buildEvalGates(
      [
        input('answers', {
          ...goodAnswers,
          ...identity({ judge_model: 'openai:gpt-6.2-astra', judge_model_observed: 'gpt-6.2-astra-2026-08-15' }),
        }),
        input('suite', cat10Det, 'cat10.json'),
      ],
      judgedOpts,
    );
    expect(ok.judge_model_check).toEqual({
      model_judge: true,
      preregistered_judges: ['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5'],
      observed_judges: ['gpt-6.2-astra-2026-08-15'],
      matched: true,
      checked_at: BASE_OPTS.generatedAt,
    });

    // Judged wave containing ONLY deterministic receipts (zero observed judges) fails closed.
    expect(() => buildEvalGates([input('suite', cat10Det, 'cat10.json')], judgedOpts)).toThrow(
      /no receipt recorded observed judge model IDs/,
    );

    // Per-row validation: row B omitting observation fails closed even when row A observed model A.
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              rows: [
                { id: 'r1', judge_model: 'openai:gpt-6.2-astra', judge_model_observed: 'gpt-6.2-astra' },
                { id: 'r2', judge_model: 'anthropic:claude-opus-5-5', judge_model_observed: null },
              ],
            }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/rows\[1\].*without row-level observed judge model/);

    // Nested preregistration_attestation.judge_model_check is inspected and contradictions fail closed.
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              preregistration_attestation: {
                preregistration: 'docs/no-manifest.md',
                preregistration_commit: 'a'.repeat(40),
                runner_commit: 'b'.repeat(40),
                worktree_clean_for_preregistration: true,
                on_origin: true,
                attested_at: '2026-12-07T00:00:00.000Z',
                judge_model_check: {
                  model_judge: true,
                  preregistered_judges: ['openai:gpt-6.2-astra'],
                  observed_judges: ['gpt-6.2-astra'],
                  matched: true,
                  checked_at: '2026-12-07T00:00:00.000Z',
                },
              },
            }),
          }),
        ],
        BASE_OPTS,
      ),
    ).toThrow(/receipt records model_judge=true/);

    // Top-level deterministic judge_model_check alongside observed model is contradictory and fails closed.
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              judge_model: 'openai:gpt-6.2-astra',
              judge_model_observed: 'gpt-6.2-astra',
              judge_model_check: {
                model_judge: false,
                preregistered_judges: [],
                observed_judges: [],
                matched: true,
                checked_at: '2026-12-07T00:00:00.000Z',
              },
            }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/contradictory judge_model_check/);

    // judge_models_resolved with 0-count map entry is NOT treated as an observed model.
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({ judge_models_resolved: { 'gpt-6.2-astra': 0 } }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/omits judge_model_observed \/ judge_model_check/);
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({ judge_models_resolved: { 'gpt-6.2-astra': -2 } }),
          }),
        ],
        judgedOpts,
      ),
    ).toThrow(/non-negative finite call count/);
  });

  test('automatically discovers preregistered judges, verifies git provenance for FINAL, and refuses undeclared/nonexistent overrides', () => {
    const manifestJson = JSON.stringify({
      schema_version: 1,
      experiments: [
        {
          id: 'judged-wave',
          preregistration: 'docs/benchmarks/judged-wave-prereg.md',
          results: ['docs/benchmarks/judged-wave/**'],
          judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
          models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
        },
        {
          id: 'undeclared-wave',
          preregistration: 'docs/benchmarks/undeclared-wave-prereg.md',
          results: ['docs/benchmarks/undeclared-wave/**'],
        },
      ],
    });

    // 1. Non-git directory fails closed on FINAL, succeeds on provisional.
    const nonGitDir = mkdtempSync(join(tmpdir(), 'eval-gates-nongit-'));
    mkdirSync(join(nonGitDir, 'docs/benchmarks'), { recursive: true });
    writeFileSync(join(nonGitDir, 'docs/benchmarks/preregistrations.json'), manifestJson);

    const attested = {
      preregistration: 'docs/benchmarks/judged-wave-prereg.md',
      preregistration_commit: 'a'.repeat(40),
      runner_commit: 'b'.repeat(40),
      worktree_clean_for_preregistration: true,
      on_origin: true,
      attested_at: '2026-12-07T00:00:00.000Z',
    };

    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              preregistration_attestation: attested,
              judge_model: 'gpt-6.2-astra',
              judge_model_observed: 'gpt-6.2-astra-2026-08-15',
            }),
          }),
        ],
        { ...BASE_OPTS, repoRoot: nonGitDir },
      ),
    ).toThrow(/outside a git checkout/);

    const prov = buildEvalGates(
      [
        input('answers', {
          ...goodAnswers,
          ...identity({
            preregistration_attestation: attested,
            judge_model: 'gpt-6.2-astra',
            judge_model_observed: 'gpt-6.2-astra-2026-08-15',
          }),
        }),
      ],
      { ...BASE_OPTS, provisional: true, repoRoot: nonGitDir },
    );
    expect(prov.status).toBe('PROVISIONAL');
    expect(prov.judge_model_check.observed_judges).toEqual(['gpt-6.2-astra-2026-08-15']);

    // 2. Pushed git checkout verifies registry provenance and enforces attested preregistrations strictly.
    const remote = mkdtempSync(join(tmpdir(), 'eval-gates-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = mkdtempSync(join(tmpdir(), 'eval-gates-git-'));
    const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
    writeFileSync(join(dir, 'docs/benchmarks/preregistrations.json'), manifestJson);
    writeFileSync(join(dir, 'docs/benchmarks/judged-wave-prereg.md'), 'rule');
    writeFileSync(join(dir, 'docs/benchmarks/undeclared-wave-prereg.md'), 'rule');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');
    g('remote', 'add', 'origin', remote);
    g('push', '-q', 'origin', 'main');
    g('fetch', '-q', 'origin');

    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ preregistration_attestation: attested }) })],
        { ...BASE_OPTS, repoRoot: dir },
      ),
    ).toThrow(/omits judge_model_observed \/ judge_model_check/);

    // Explicit preregisteredJudges override CANNOT bypass or contradict the receipt's attested preregistration.
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              preregistration_attestation: attested,
              judge_model: 'gpt-6.2-sol',
              judge_model_observed: 'gpt-6.2-sol',
            }),
          }),
        ],
        { ...BASE_OPTS, repoRoot: dir, preregisteredJudges: ['gpt-6.2-sol'] },
      ),
    ).toThrow(/disagrees with attested preregistration/);

    // An attested preregistration declaring NO judges cannot be overridden into model_judge=true via preregisteredJudges.
    const attestedUndeclared = { ...attested, preregistration: 'docs/benchmarks/undeclared-wave-prereg.md' };
    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              preregistration_attestation: attestedUndeclared,
              judge_model: 'gpt-6.2-astra',
              judge_model_observed: 'gpt-6.2-astra',
            }),
          }),
        ],
        { ...BASE_OPTS, repoRoot: dir, preregisteredJudges: ['gpt-6.2-astra'] },
      ),
    ).toThrow(/disagrees with attested preregistration/);

    // Nonexistent explicit preregPath fails closed.
    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity() })],
        { ...BASE_OPTS, repoRoot: dir, preregPath: 'docs/benchmarks/does-not-exist.md' },
      ),
    ).toThrow(/does not exist and has no manifest entry/);

    expect(() => buildEvalGates(
      [
        input('answers', {
          ...goodAnswers,
          ...identity({
            preregistration_attestation: attested,
            judge_model: 'gpt-6.2-astra',
            judge_model_observed: 'gpt-6.2-astra-2026-08-15',
          }),
        }),
      ],
      { ...BASE_OPTS, repoRoot: dir },
    )).toThrow(/a judged wave cannot build a FINAL eval-gates file yet/);

    const passing = buildEvalGates(
      [
        input('answers', {
          ...goodAnswers,
          ...identity({
            preregistration_attestation: attested,
            judge_model: 'gpt-6.2-astra',
            judge_model_observed: 'gpt-6.2-astra-2026-08-15',
          }),
        }),
      ],
      { ...BASE_OPTS, provisional: true, repoRoot: dir },
    );
    expect(passing.judge_model_check.model_judge).toBe(true);
    expect(passing.judge_model_check.observed_judges).toEqual(['gpt-6.2-astra-2026-08-15']);
    expect(passing.judge_model_check.registry_path).toBe('docs/benchmarks/preregistrations.json');
    expect(passing.judge_model_check.registry_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(passing.status).toBe('PROVISIONAL');

    expect(() =>
      buildEvalGates(
        [
          input('answers', {
            ...goodAnswers,
            ...identity({
              preregistration_attestation: attested,
              judge_model: 'anthropic:gpt-6.2-astra',
              judge_model_observed: 'anthropic:gpt-6.2-astra',
            }),
          }),
        ],
        { ...BASE_OPTS, repoRoot: dir, preregisteredJudges: ['gpt-6.2-astra'] },
      ),
    ).toThrow(/do not match preregistered judge/);

    expect(() =>
      buildEvalGates(
        [input('answers', { ...goodAnswers, ...identity({ judge_model: 'gpt-6.2-astra', judge_model_observed: 'gpt-6.2-astra' }) })],
        { ...BASE_OPTS, repoRoot: dir, preregPath: 'docs/benchmarks/judged-wave-prereg.md' },
      ),
    ).toThrow(/carries no preregistration_attestation/);
  });

  test('aggregateLmeRows records deterministic judge_model_check on counted shards and refuses unexpected LLM judge shard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lme-judge-check-'));
    const build = {
      version: '0.61.0',
      overlay: { commit: 'c0ffee', ref: 'v0.61.0.0', checkout_dirty: false },
      rust_addon: { sha256: 'addon-sha', target: 'linux-x64-glibc' },
    };
    const dataset = { sha256: 'lme-s', matches_published_sha256: true };
    const att = {
      preregistration: 'docs/benchmarks/2026-11-17-engine-bench-preregistration.md',
      preregistration_commit: 'a'.repeat(40),
      runner_commit: 'b'.repeat(40),
      worktree_clean_for_preregistration: true,
      on_origin: true,
      attested_at: '2026-12-07T00:00:00.000Z',
    };
    const row = { ...qRow('pglite', 'q000', 1, 'keyword'), run_config_hash: 'h1' };

    const cleanShard = join(dir, 'clean.ndjson');
    writeFileSync(
      cleanShard,
      [
        JSON.stringify({
          preregistration_attestation: att,
          judge_model_check: {
            model_judge: false,
            preregistered_judges: [],
            observed_judges: [],
            matched: true,
            checked_at: '2026-12-07T00:00:00.000Z',
            reason: 'deterministic E1-E3 retrieval/contract suites; no LLM judge',
          },
          gbrain: build,
          dataset,
        }),
        JSON.stringify(row),
      ].join('\n') + '\n',
    );
    const agg = aggregateLmeRows([cleanShard]);
    expect(agg.counted).toBe(true);
    expect(agg.judge_model_check).toMatchObject({
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
    });

    const badShard = join(dir, 'bad.ndjson');
    writeFileSync(
      badShard,
      [
        JSON.stringify({
          preregistration_attestation: att,
          judge_model_check: {
            model_judge: true,
            preregistered_judges: ['gpt-6.2-astra'],
            observed_judges: ['gpt-6.2-astra'],
            matched: true,
            checked_at: '2026-12-07T00:00:00.000Z',
          },
          gbrain: build,
          dataset,
        }),
        JSON.stringify(row),
      ].join('\n') + '\n',
    );
    expect(() => aggregateLmeRows([badShard])).toThrow(/unexpected LLM judge_model_check/);
  });
});

describe('the approved 2026-12-07 floor table and its binding to the preregistration on FINAL files', () => {
  const TABLE_PATH = 'eval/runner/engine-bench/absolute-floors.2026-12-07.json';
  const PREREG_PATH = 'docs/benchmarks/2026-11-17-engine-bench-preregistration.md';
  const approved = parseAbsoluteFloorTable(JSON.parse(readFileSync(TABLE_PATH, 'utf8')));
  const approvedSha = canonicalFloorTableSha256(approved);
  const passingAnswers = makeAnswersWithRecall({
    pglite: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    postgres: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
    rust: { keyword: 0.85, vector: 0.9, hybrid: 0.9 },
  });

  test('the preregistration names exactly the committed table, which holds the approved floors on every engine', () => {
    expect(preregisteredFloorDigests(readFileSync(PREREG_PATH, 'utf8'))).toEqual([approvedSha]);
    const byRow = Object.fromEntries(approved.rules.map(r => [r.row, r]));
    expect(Object.keys(byRow).sort()).toEqual([
      'brainbench/cat24', 'brainbench/cat3', 'brainbench/cat4', 'brainbench/cats-1-2', 'brainbench/type-accuracy',
      'cat10', 'cat12', 'cat13/ndcg5', 'cat13b/top1', 'cat19', 'cat22', 'cat23', 'cat27',
      'lme-s/hybrid', 'lme-s/keyword', 'lme-s/vector', 'memory-verb-conformance',
    ]);
    expect(approved.rules.every(r => r.engines === undefined)).toBe(true);
    expect(approved.rules.filter(r => r.advisory).map(r => r.row)).toEqual(['cat13/ndcg5']);
    expect(byRow['lme-s/keyword']!.metrics).toEqual({ recall_all_at_5: { min: 0.78 } });
    expect(byRow['lme-s/vector']!.metrics).toEqual({ recall_all_at_5: { min: 0.88 } });
    expect(byRow['lme-s/hybrid']!.metrics).toEqual({ recall_all_at_5: { min: 0.87 } });
    expect(byRow['cat13b/top1']!.metrics).toEqual({ top1: { min: 0.85 } });
    expect(byRow['cat10']!.metrics).toEqual({ ops_attempted: { minDenominator: 133 }, ops_succeeded: { equalsMetric: 'ops_attempted' } });
    expect(byRow['cat12']!.metrics).toEqual({ passed: { equalsMetric: 'total' }, total: { minDenominator: 24 }, operations_missing: { max: 0 } });
    expect(byRow['cat13/ndcg5']!.metrics).toEqual({ ndcg5: { min: 0.5 } });
    expect(byRow['brainbench/cats-1-2']!.metrics).toEqual({ r5: { min: 0.9 }, p5: { min: 0.3 }, questions: { minDenominator: 145 } });
    expect(byRow['brainbench/cat3']!.metrics).toEqual({ r5_documented: { min: 0.95 }, p5_documented: { min: 0.18 } });
    expect(byRow['brainbench/type-accuracy']!.metrics).toEqual({ type_accuracy: { min: 0.7 }, strict_f1: { min: 0.22 } });
    for (const [row, total] of [['brainbench/cat4', 114], ['brainbench/cat24', 7], ['memory-verb-conformance', 24]] as const) {
      expect(byRow[row]!.metrics).toEqual({ passed: { equalsMetric: 'total' }, total: { minDenominator: total } });
    }
    expect(byRow['cat19']!.metrics).toEqual({ brain_score: { min: 80 }, gates_passed: { minCount: 5 } });
    expect(byRow['cat27']!.metrics).toEqual({ ndcg10_points: { min: 48 }, top1_hits: { minCount: 1 }, probes_scored: { minCount: 4 }, errors: { max: 0 } });
    expect(byRow['cat23']!.metrics).toEqual({ redirects_correct: { minCount: 6 }, refusals_correct: { minCount: 3 }, resolver_errors: { max: 0 } });
    expect(byRow['cat22']!.metrics).toEqual({ leaks: { max: 0 }, controls_detect_leak: { min: 1, max: 1 } });
  });

  test('the newest digest is the last line that names one, and a digest quoted inside a sentence names none', () => {
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
    const line = (d: string) => `absolute-floors table_sha256: \`${d}\``;
    expect(preregisteredFloorDigests([line(a), line(b), line(a)].join('\n\n')).at(-1)).toBe(a);
    expect(preregisteredFloorDigests(`${line(a)}\n\nA rejected draft read ${line(b)} here.\n`)).toEqual([a]);
  });

  test('on the v0.60.777.0 wave, PGLite and Postgres clear every floor and only Rust breaches', () => {
    const published = JSON.parse(
      readFileSync('eval/results/engine-bench/eval-gates/v0.60.777.0/8e36959c52cf4f327d1a20f634cde2e20b9069ae.json', 'utf8'),
    );
    const wave1Answers = JSON.parse(readFileSync('docs/benchmarks/2026-11-27-engine-bench/lme-recall/aggregate.json', 'utf8'));
    const { breaches } = evaluateAbsoluteFloors(published.gates, wave1Answers, approved);
    expect(breaches.length).toBeGreaterThan(0);
    expect(breaches.filter(b => b.engines.some(e => e !== 'rust'))).toEqual([]);
    expect(published.absolute_floors).toBeUndefined();
  });

  test('a FINAL file applies a table only when every attested preregistration, at its commit on origin, names its digest', () => {
    const remote = mkdtempSync(join(tmpdir(), 'eval-gates-floors-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = mkdtempSync(join(tmpdir(), 'eval-gates-floors-git-'));
    const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    g('remote', 'add', 'origin', remote);
    mkdirSync(join(dir, 'docs'), { recursive: true });
    const prereg = join(dir, 'docs/p.md');
    writeFileSync(prereg, '# p\n\nNo floors yet.\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'before');
    const before = g('rev-parse', 'HEAD');
    writeFileSync(prereg, `# p\n\n### amendment\n\nabsolute-floors table_sha256: \`${approvedSha}\`\n`);
    g('commit', '-q', '-am', 'floors');
    const named = g('rev-parse', 'HEAD');
    g('push', '-q', 'origin', 'main');
    g('fetch', '-q', 'origin');
    writeFileSync(prereg, `# p\n\nabsolute-floors table_sha256: \`${approvedSha}\`\n\nlocal only\n`);
    g('commit', '-q', '-am', 'unpushed');
    const unpushed = g('rev-parse', 'HEAD');

    const att = (commit: string) => ({
      preregistration: 'docs/p.md',
      preregistration_commit: commit,
      runner_commit: commit,
      worktree_clean_for_preregistration: true,
      on_origin: true,
      attested_at: '2026-12-08T00:00:00.000Z',
    });
    const answersAttesting = (a: unknown) => input('answers', { ...passingAnswers, ...identity({ preregistration_attestation: a }) });
    const opts = { ...BASE_OPTS, repoRoot: dir };

    const final = buildEvalGates([answersAttesting([att(named)])], { ...opts, floors: approved, floorsSource: TABLE_PATH });
    expect(final.status).toBe('FINAL');
    expect(final.absolute_floors).toMatchObject({
      active: true,
      table_sha256: approvedSha,
      preregistered_in: [{ preregistration: 'docs/p.md', preregistration_commit: named }],
    });
    expect(final.gates.E1.rows.filter(r => r.id.startsWith('lme-s/')).every(r => r.verdict === 'PASS')).toBe(true);

    const lowered = { ...approved, rules: approved.rules.map(r => (r.row === 'lme-s/keyword' ? { ...r, metrics: { recall_all_at_5: { min: 0.5 } } } : r)) };
    expect(() => buildEvalGates([answersAttesting(att(named))], { ...opts, floors: lowered })).toThrow(/does not name absolute floor table [0-9a-f]{64}, so a FINAL file cannot apply them/);
    expect(() => buildEvalGates([answersAttesting(att(before))], { ...opts, floors: approved })).toThrow(/does not name absolute floor table/);
    expect(() => buildEvalGates([answersAttesting([att(named), att(before)])], { ...opts, floors: approved })).toThrow(/does not name absolute floor table/);
    expect(() => buildEvalGates([answersAttesting(att(unpushed))], { ...opts, floors: approved })).toThrow(/not on origin, so a FINAL file cannot apply absolute floors/);
    expect(() => buildEvalGates([answersAttesting(att('b'.repeat(40)))], { ...opts, floors: approved })).toThrow(/git cannot read the attested preregistration/);
    expect(() => buildEvalGates([answersAttesting({ ...att(named), preregistration_commit: undefined })], { ...opts, floors: approved })).toThrow(/names no full preregistration commit/);
    expect(() => buildEvalGates([input('answers', { ...passingAnswers, ...identity() })], { ...opts, floors: approved })).toThrow(/no counted receipt attests a preregistration .* a FINAL file cannot apply them/);

    expect(() => buildEvalGates([answersAttesting(att(named))], opts)).toThrow(/names absolute floor table\(s\) \[[0-9a-f]{64}\]; a FINAL file for this wave must apply them with --floors/);
    expect(buildEvalGates([answersAttesting(att(before))], opts).absolute_floors).toEqual({ active: false, source: null });
    expect(() => buildEvalGates([answersAttesting(att('b'.repeat(40)))], opts)).toThrow(/git cannot read the attested preregistration, so a FINAL file cannot check whether it requires absolute floors/);
    expect(() => buildEvalGates([answersAttesting(att(unpushed))], opts)).toThrow(/not on origin, so a FINAL file cannot check/);
    expect(() => buildEvalGates([answersAttesting({ ...att(named), preregistration_commit: undefined })], opts)).toThrow(/names no full preregistration commit/);

    g('checkout', '-q', named);
    g('checkout', '-q', '-b', 'superseded');
    const loweredSha = canonicalFloorTableSha256(lowered);
    writeFileSync(prereg, `# p\n\nabsolute-floors table_sha256: \`${approvedSha}\`\n\n### later amendment\n\nabsolute-floors table_sha256: \`${loweredSha}\`\n`);
    g('commit', '-q', '-am', 'supersede');
    const superseding = g('rev-parse', 'HEAD');
    g('push', '-q', 'origin', 'superseded');
    g('fetch', '-q', 'origin');
    expect(() => buildEvalGates([answersAttesting(att(superseding))], { ...opts, floors: approved })).toThrow(/supersedes absolute floor table [0-9a-f]{64} with [0-9a-f]{64}, so a FINAL file cannot apply them/);
    expect(buildEvalGates([answersAttesting(att(superseding))], { ...opts, floors: lowered }).absolute_floors).toMatchObject({ table_sha256: loweredSha });
    expect(() => buildEvalGates([answersAttesting(att(superseding))], opts)).toThrow(new RegExp(`names absolute floor table\\(s\\) \\[${loweredSha}\\]`));

    const provisional = buildEvalGates([answersAttesting(att(before))], { ...opts, provisional: true, floors: lowered });
    expect(provisional.status).toBe('PROVISIONAL');
    expect(provisional.absolute_floors.active).toBe(true);
    expect(provisional.absolute_floors).not.toHaveProperty('preregistered_in');
  });
});

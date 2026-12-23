import { describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARM_PATCHES, buildTreatment, TREATMENT_MARKER } from './patch-arm.ts';
import { querySetKey, recountDir } from './recount.ts';
import { requireEmptyFolder, requireSameRun, RunLog } from './run-files.ts';
import { pooledRatio, type QueryRow } from './stats.ts';
import { stage1bTable } from './tables.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'fv-files-'));
const lines = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

describe('folders a run may delete', () => {
  test('a fresh PGLite run refuses a data folder that holds files, and leaves them there', () => {
    const dir = temp();
    requireEmptyFolder(dir, '--data-dir');
    requireEmptyFolder(join(dir, 'new'), '--data-dir');
    writeFileSync(join(dir, 'notes.md'), 'mine');
    expect(() => requireEmptyFolder(dir, '--data-dir')).toThrow('is not empty');
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toBe('mine');
  });
  test('the treatment build replaces only a treatment it made, and never the control checkout', () => {
    const root = temp(), control = join(root, 'gbrain'), treatment = join(root, 'gbrain-t'), other = join(root, 'other');
    for (const p of ARM_PATCHES) { mkdirSync(join(control, p.file, '..'), { recursive: true }); writeFileSync(join(control, p.file), `const x = ${p.from};\n`); }
    buildTreatment(control, treatment);
    expect(existsSync(join(treatment, TREATMENT_MARKER))).toBe(true);
    expect(buildTreatment(control, treatment)).toHaveLength(ARM_PATCHES.length);
    mkdirSync(other);
    writeFileSync(join(other, 'notes.md'), 'mine');
    expect(() => buildTreatment(control, other)).toThrow("didn't write");
    expect(existsSync(join(other, 'notes.md'))).toBe(true);
    for (const bad of [control, root, join(control, 'inside')]) expect(() => buildTreatment(control, bad)).toThrow('overlaps');
    expect(existsSync(join(control, ARM_PATCHES[0].file))).toBe(true);
  });
});

describe('an interrupted run', () => {
  test('rows a crash left behind are cut off, so the rerun cell counts once', () => {
    const dir = temp();
    const first = new RunLog(dir);
    first.stage('cells.jsonl', { cell: 'a' });
    first.stage('searches.jsonl', { cell: 'a', arm: 'C', q: 0, rep: 0 });
    first.finish('a');
    appendFileSync(join(dir, 'cells.jsonl'), '{"cell":"b"}\n');
    appendFileSync(join(dir, 'searches.jsonl'), '{"cell":"b","arm":"C","q":0,"rep":0}\n{"cell":"b","ar');
    appendFileSync(join(dir, 'cells-done.jsonl'), '{"cell":"b","at"');
    const second = new RunLog(dir);
    expect([...second.done]).toEqual(['a']);
    second.stage('cells.jsonl', { cell: 'b' });
    second.stage('searches.jsonl', { cell: 'b', arm: 'C', q: 0, rep: 0 });
    second.finish('b');
    expect(lines(dir, 'cells.jsonl').map(r => r.cell)).toEqual(['a', 'b']);
    expect(lines(dir, 'searches.jsonl').map(r => r.cell)).toEqual(['a', 'b']);
    expect([...new RunLog(dir).done]).toEqual(['a', 'b']);
  });
  test('a cell the truth check stopped keeps its rows and stays stopped', () => {
    const dir = temp();
    const log = new RunLog(dir);
    log.stage('oracle-check.jsonl', { cell: 'a', ok: false });
    log.stop('a', { checked: 1, agree: 0 });
    expect(new RunLog(dir).done.has('a')).toBe(true);
    expect(lines(dir, 'oracle-check.jsonl')).toHaveLength(1);
    expect(lines(dir, 'truth-stops.jsonl')[0]).toMatchObject({ cell: 'a', checked: 1, agree: 0 });
  });
  test('a folder without recorded sizes, or with a shortened file, is refused', () => {
    const old = temp();
    writeFileSync(join(old, 'cells-done.jsonl'), '{"cell":"a"}\n');
    expect(() => new RunLog(old)).toThrow('use a new --out');
    const cut = temp();
    const log = new RunLog(cut);
    log.stage('cells.jsonl', { cell: 'a' });
    log.finish('a');
    writeFileSync(join(cut, 'cells.jsonl'), '');
    expect(() => new RunLog(cut)).toThrow('damaged');
  });
  test('the recount refuses a cell that is in the raw rows twice', () => {
    const dir = temp();
    writeFileSync(join(dir, 'cells.jsonl'), '{"cell":"a"}\n{"cell":"a"}\n');
    writeFileSync(join(dir, 'cells-done.jsonl'), '{"cell":"a"}\n');
    expect(() => recountDir(dir, 10)).toThrow('twice');
  });
  test('a resume under another build, seed or query count is refused by name', () => {
    const manifest = { gbrain_commit: 'aaa', seed: 9817, queries: 200, latent: { chunks: 5 }, started: 'then' };
    requireSameRun(manifest, { gbrain_commit: 'aaa', seed: 9817, queries: 200, latent: { chunks: 5 } });
    expect(() => requireSameRun(manifest, { gbrain_commit: 'bbb', seed: 9817, queries: 100 })).toThrow(/gbrain_commit: "aaa" then, "bbb" now\n {2}queries: 200 then, 100 now/);
    expect(() => requireSameRun(manifest, { cold_queries: 30 })).toThrow('cold_queries: not recorded then, 30 now');
  });
});

describe('the pooled interval', () => {
  const rows = (n = 40): QueryRow[] => Array.from({ length: n }, (_, q) => ({ c: [100], t: [q % 2 ? 60 + q : 140 + q], recallC: null, recallT: null }));
  const width = (i: { lo: number; hi: number }) => i.hi - i.lo;
  test('copies of one cell on the same queries carry no more information than one of them', () => {
    const one = pooledRatio([rows()], 0.5, 7, 400);
    const shared = pooledRatio(Array.from({ length: 16 }, () => rows()), 0.5, 7, 400, Array(16).fill('s'));
    const apart = pooledRatio(Array.from({ length: 16 }, () => rows()), 0.5, 7, 400);
    expect(width(shared)).toBeCloseTo(width(one), 10);
    expect(shared.est).toBeCloseTo(one.est, 10);
    expect(width(apart)).toBeLessThan(width(shared) / 2);
  });
  test('a cell that ran only the first queries of its set still gets a draw', () => {
    const i = pooledRatio([rows(40), rows(1)], 0.5, 7, 200, ['s', 's']);
    expect(Number.isFinite(i.lo) && Number.isFinite(i.hi)).toBe(true);
  });
  test('engines share a query set; another corpus, seed, attribute seed or stratified length does not', () => {
    const key = (cell: object = {}, manifest: object = {}) => querySetKey({ corpus: 'latent', chunks: 75_000, query_set: 'independent', query_seed: 9819, queries: 200, ...cell }, { seed: 9817, attr_seed: 9818, dims: 1024, ...manifest });
    const stratified = { query_set: 'stratified:date-1:trusted' };
    expect(key({ label: 'pg15' })).toBe(key({ label: 'pg18' }));
    expect(key({ queries: 100 }, { attr_seed: 1 })).toBe(key());
    const different = [key(), key({ corpus: 'wiki' }), key({ query_seed: 29819 }), key({}, { seed: 1 }), key(stratified), key({ ...stratified, queries: 100 }), key(stratified, { attr_seed: 1 })];
    expect(new Set(different).size).toBe(different.length);
  });
});

describe('the stage 1b verdict', () => {
  const cell = (id: number, o: Record<string, unknown> = {}) => ({ cell: 'c' + id, affected: true, kind: 'date', chunks: 375_000, invalid: false, recall_state: 'safe', latency_state: 'improves', final_recall: 'safe', final_latency: 'improves', stats: { p50: { ratio: { est: 0.1 } }, p95: { ratio: { est: 0.1 } }, recall: null }, ...o }) as never;
  test('passes on the whole registered grid only', () => {
    expect(stage1bTable([cell(1), cell(2)], 2)).toStartWith('PASS: 2 flip-side cells');
    expect(stage1bTable([cell(1)], 2)).toStartWith('INCOMPLETE, 1 of 2 registered cells counted');
    expect(stage1bTable([cell(1), cell(1)], 2)).toStartWith('INCOMPLETE');
    expect(stage1bTable([cell(1), cell(2, { invalid: true })], 2)).toStartWith('INCOMPLETE');
    expect(stage1bTable([cell(1), cell(2, { recall_state: 'loss' })], 2)).toStartWith('FAIL');
  });
});

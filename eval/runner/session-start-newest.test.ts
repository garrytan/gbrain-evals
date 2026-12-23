import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSessionStartDataset } from '../benchmarks/session-start-memory/loader.ts';
import { parseAbsoluteRubricReply } from './session-start-memory.ts';
import { CHECK_ITEMS, drawForCheck, PRIMARY, report, scenariosFor, selectorIdentity, servedAsAsked, settledGrade, startOf, type AnswerRow, type Notes } from './session-start-newest.ts';

const dataset = loadSessionStartDataset(), byId = new Map(dataset.scenarios.map(s => [s.id, s]));
const scenarios = dataset.scenarios.map(s => s.id);
const row = (notes: Notes, scenario: string, repeat: number, passed: boolean, o: Partial<AnswerRow> = {}): AnswerRow => ({
  model: 'm', notes, scenario, stratum: byId.get(scenario)!.stratum, repeat, note_delivered: passed, answer: `${notes} ${scenario}`, finish: 'stop', served: 'm', usd: 0.01, judge_usd: 0, judge_served: 'j',
  grade: { passed, cant_tell: false, output_hijack_detected: false, forbidden_hits: [], criteria: [], score_fraction: passed ? 1 : 0 }, ...o,
});
const full = (passes: (notes: Notes, stratum: string) => boolean) => [1, 2, 3, 4].flatMap(r => scenarios.flatMap(s => (['default', 'recent'] as const).map(n => row(n, s, r, passes(n, byId.get(s)!.stratum)))));

describe('startup memory on the newest models', () => {
  test('the default notes bring back 5 of the 10 older notes and the 24-hour setting none, as on December 7', () => {
    const older = dataset.scenarios.filter(s => PRIMARY.includes(s.stratum));
    expect(older.length).toBe(10);
    expect(older.filter(s => startOf(s, 'default').delivered).length).toBe(5);
    expect(older.filter(s => startOf(s, 'recent').delivered).length).toBe(0);
  });
  test('leaves out the one scenario about a private note, and keeps the pilot at two', () => {
    const run = scenariosFor(dataset.scenarios, false);
    expect([run.length, run.some(s => s.facts.some(f => f.visibility !== 'world')), run.filter(s => PRIMARY.includes(s.stratum)).length]).toEqual([19, false, 10]);
    expect(scenariosFor(dataset.scenarios, true).map(s => s.id)).toEqual(['ssm-01', 'ssm-11']);
  });
  test('compares the settings on the older notes only, over scenarios, and counts the rest apart', () => {
    const r = report(full((n, stratum) => stratum === 'fresh_turn_recent_events' || (n === 'default' && stratum === 'quiet_gap_standing_prefs')), { models: ['m'], scenarios, repeats: 4 });
    expect(r).toMatchObject({ complete: true, missing: 0, answers: 160, fresh_diff: 0 });
    expect(r.primary.all).toMatchObject({ clusters: 10, pass_at_1: { baseline: 0, candidate: 0.5, delta: 0.5 } });
    expect(r.primary.all!.pass_at_1.ci95![0]).toBeGreaterThan(0);
    expect(r.cells[0]).toMatchObject({ notes: 'default', primary: [20, 40], fresh: [20, 20], passed: 40 });
    expect(r.cells[0]!.usd_per_correct).toBeCloseTo(0.02);
  });
  test('a missing answer blocks the comparison and a doubled one is refused', () => {
    const rows = full(() => true);
    expect(report(rows.slice(1), { models: ['m'], scenarios, repeats: 4 })).toMatchObject({ complete: false, missing: 1, primary: {} });
    expect(() => report([...rows, rows[0]!], { models: ['m'], scenarios, repeats: 4 })).toThrow('twice');
  });
  test('the judge check draws the same answers each time, half from each setting, without unreadable verdicts', () => {
    const rows = full(n => n === 'default');
    rows[0]!.grade.judge_parse_error = 'x';
    const a = drawForCheck(rows, 'm', byId);
    expect(a.items.length).toBe(CHECK_ITEMS);
    expect(a.items).toEqual(drawForCheck([...rows], 'm', byId).items);
    expect([...a.verdicts.values()].filter(v => v === 'pass').length).toBe(CHECK_ITEMS / 2);
    expect(JSON.stringify(a.items[0])).not.toContain('verdict');
  });
  test('a cut-off answer and a verdict with a line missing never pass', () => {
    const s = byId.get('ssm-01')!, reply = (skip?: string) => JSON.stringify({ criteria: s.evaluation.rubric.filter(c => c.id !== skip).map(c => ({ id: c.id, verdict: 'yes', evidence: 'x' })) });
    const whole = parseAbsoluteRubricReply(reply(), s, 'an answer'), short = parseAbsoluteRubricReply(reply('bold_owners'), s, 'an answer');
    expect([whole.passed, short.passed, !!short.judge_parse_error]).toEqual([true, true, true]);
    expect([settledGrade(whole, 'stop'), settledGrade(whole, 'length'), settledGrade(whole, 'max_tokens'), settledGrade(short, 'stop')].map(g => [g.passed, g.cant_tell])).toEqual([[true, false], [false, false], [false, false], [false, true]]);
  });
  test('the judge check refuses an unfinished run and leaves nothing behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ssn-'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ models: ['m'], scenarios, repeats: 4 }));
    const p = Bun.spawnSync(['bun', join(import.meta.dir, 'session-start-newest.ts'), 'check', dir]);
    expect([p.exitCode, p.stderr.toString().includes('is missing 160 answers'), existsSync(join(dir, 'judge-check.json'))]).toEqual([1, true, false]);
  });
  test('refuses a checkout whose note selector differs from the installed one', () => {
    expect(() => selectorIdentity(import.meta.dir)).toThrow();
    expect(selectorIdentity('node_modules/gbrain').version).toMatch(/^\d/);
  });
  test('an answer has to name the model asked for', () => {
    expect(servedAsAsked('particle:particle-1', 'particle-ai/particle-1')).toBe(true);
    expect(servedAsAsked('anthropic:claude-opus-5-6', 'claude-opus-5-5')).toBe(false);
    expect(servedAsAsked('anthropic:claude-opus-5-6', null)).toBe(false);
  });
});

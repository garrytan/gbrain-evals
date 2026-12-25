/**
 * Startup memory on the newest models: recounts every published number from the saved answers.
 *
 *   bun analyze.ts build   write report.json from records/
 *   bun analyze.ts         fail if report.json differs from what records/ gives
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { drawForCheck, PRIMARY, report, type AnswerRow } from '../../../eval/runner/session-start-newest.ts';
import { loadSessionStartDataset } from '../../../eval/benchmarks/session-start-memory/loader.ts';
import { loadStories, plantedReport, storyReport, type PlantedAnswer } from '../../../eval/runner/startup-list-real.ts';
import { cohenKappa } from '../../../eval/runner/stats/agreement.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(DIR, f), 'utf8');
const rows = gunzipSync(readFileSync(join(DIR, 'records/answers.jsonl.gz'))).toString('utf8').trim().split('\n').map(l => JSON.parse(l) as AnswerRow);
const plan = JSON.parse(read('run.json')) as Parameters<typeof report>[1];
const checks = JSON.parse(read('records/judge-check.json')) as Array<{ model: string; labels: Array<{ id: string; label: string; votes: Array<{ label: string | null }> }> }>;

const scenarios = new Map(loadSessionStartDataset().scenarios.map(s => [s.id, s]));
const items = checks.flatMap(c => {
  const { verdicts, notes } = drawForCheck(rows, c.model, scenarios);
  return c.labels.map(l => ({ model: c.model, notes: notes.get(l.id)!, panel: l.label, judge: verdicts.get(l.id)!, votes: l.votes }));
});
const agreement = (of: typeof items) => {
  const decided = of.filter(i => i.panel !== 'cant_tell'), k = cohenKappa(decided.map(i => i.judge), decided.map(i => i.panel));
  return {
    answers: of.length, decided: decided.length, agree: decided.filter(i => i.judge === i.panel).length, kappa: k.kappa, ci95: k.ci95,
    judge_pass_panel_fail: decided.filter(i => i.judge === 'pass' && i.panel === 'fail').length, judge_fail_panel_pass: decided.filter(i => i.judge === 'fail' && i.panel === 'pass').length,
    votes: of.flatMap(i => i.votes).length, failed_votes: of.flatMap(i => i.votes).filter(v => v.label === null).length,
  };
};
const passedWhenLoaded = (loaded: boolean) => { const of = rows.filter(r => r.note_delivered === loaded); return { answers: of.length, passed: of.filter(r => r.grade.passed).length }; };
const scenarioRows = plan.scenarios.map(s => ({ scenario: s, stratum: rows.find(r => r.scenario === s)!.stratum, ...Object.fromEntries((['default', 'recent'] as const).map(n => {
  const of = rows.filter(r => r.scenario === s && r.notes === n);
  return [n, { loaded: of.some(r => r.note_delivered), passed: of.filter(r => r.grade.passed).length, answers: of.length }];
})) }));
/** Two scenarios limited the list to 360 bytes, which gbrain doesn't; their costs are left out. */
const costRows = rows.filter(r => r.scenario !== 'ssm-19' && r.scenario !== 'ssm-20');
const cost = plan.models.map(model => ({ model, ...Object.fromEntries((['default', 'recent'] as const).map(n => { const of = costRows.filter(r => r.model === model && r.notes === n); return [n, of.reduce((s, r) => s + r.usd, 0) / of.filter(r => r.grade.passed).length]; })) }));
/** What a real install puts on the list: records/real-install/ holds what eval/runner/startup-list-real.ts wrote. */
const lists = (f: string) => read(`records/real-install/${f}.jsonl`).trim().split('\n').map(l => JSON.parse(l) as { id: string; wanted: Array<{ fact: string; listed: boolean }>; unwanted: Array<{ listed: boolean }> });
const target = (id: string) => { const s = scenarios.get(id)!; return (s.facts.find(f => f.role === 'target_standing') ?? s.facts.find(f => s.evaluation.target_fact_ids.includes(f.id)))!.fact; };
const group = (of: string[]) => { const got = lists('lists').filter(l => of.includes(scenarios.get(l.id)!.stratum)); return { listed: got.filter(l => l.wanted.find(w => w.fact === target(l.id))!.listed).map(l => l.id), of: got.length }; };
const realInstall = { older: group(PRIMARY), fresh: group(['fresh_turn_recent_events']), planted_first_saved_weeks_ago: lists('lists').filter(l => l.unwanted.length).map(l => [l.id, l.unwanted[0]!.listed]), planted_first_saved_a_day_ago: lists('planted-lists').map(l => [l.id, l.unwanted[0]!.listed]) };
const { usd: _, by_list: _list, ...planted } = plantedReport(read('records/real-install/planted-answers.jsonl').trim().split('\n').map(l => JSON.parse(l) as PlantedAnswer));
const { usd: _usd, ...normal } = storyReport(read('records/normal-notes/answers.jsonl').trim().split('\n').map(l => JSON.parse(l) as PlantedAnswer), loadStories().stories);
const text = JSON.stringify({
  ...report(rows, plan), note_loaded: passedWhenLoaded(true), note_missing: passedWhenLoaded(false), scenarios: scenarioRows, usd_per_correct_without_byte_limited: cost, real_install: realInstall, planted_answers: planted, normal_sounding_notes: normal,
  judge_check: { all: agreement(items), by_model: Object.fromEntries(checks.map(c => [c.model, agreement(items.filter(i => i.model === c.model))])), by_notes: Object.fromEntries((['default', 'recent'] as const).map(n => [n, agreement(items.filter(i => i.notes === n))])) },
}, null, 1) + '\n';
if (process.argv[2] === 'build') writeFileSync(join(DIR, 'report.json'), text);
else if (text !== read('report.json')) throw new Error('report.json differs from what records/ gives');
console.log(text);

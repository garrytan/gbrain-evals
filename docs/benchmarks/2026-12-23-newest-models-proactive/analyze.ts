/**
 * Proactive loading on the newest models: recounts every published number from the saved sessions and answers.
 *
 *   bun analyze.ts build   write report.json from records/
 *   bun analyze.ts         fail if report.json differs from what records/ gives
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { report, rescoreByContent, servedAsAsked, type RunManifest, type SessionRow } from '../../../eval/runner/inventory-proactive/versions.ts';
import { holmAdjusted, seededRandom } from '../../../eval/runner/stats/paired.ts';

interface Answer { session_id: string; turn_index: number; final: Record<string, unknown> | null; dropped_thinking: number | null; tools: unknown[]; stop: string }
const DIR = dirname(fileURLToPath(import.meta.url));
const lines = <T>(f: string) => gunzipSync(readFileSync(join(DIR, 'records', f))).toString('utf8').trim().split('\n').map(l => JSON.parse(l) as T);
const runs = ['gbrain-new', 'gbrain-previous'].map(label => ({
  manifest: JSON.parse(readFileSync(join(DIR, 'records', `${label}-manifest.json`), 'utf8')) as RunManifest,
  rows: lines<SessionRow>(`${label}-sessions.jsonl.gz`), answers: lines<Answer>(`${label}-answers.jsonl.gz`),
}));
const rows = runs.flatMap(r => r.rows), answers = runs.flatMap(r => r.answers), arm = (r: SessionRow) => `${r.label} ${r.setting}`;
if (rows.some(r => !servedAsAsked(r.model, r.served_models))) throw new Error('a session was served by another model');
const strict = report(runs), content = report(runs.map(r => ({ manifest: r.manifest, rows: rescoreByContent(r.rows, r.answers) })));
if (!strict.complete || !content.complete) throw new Error('a session is missing');

/** Two-sided p for a mean paired cost difference, from 10,000 draws over pairs. */
function p(a: string, b: string): number {
  const other = new Map(rows.filter(r => arm(r) === b).map(r => [`${r.model}|${r.repeat}`, r.summary.usd]));
  const d = rows.filter(r => arm(r) === a).map(r => r.summary.usd - other.get(`${r.model}|${r.repeat}`)!), next = seededRandom(20261223);
  let below = 0;
  for (let i = 0; i < 10_000; i++) { let s = 0; for (let j = 0; j < d.length; j++) s += d[Math.floor(next() * d.length)]!; if (s < 0) below++; }
  return Math.max(2 * Math.min(below, 10_000 - below) / 10_000, 1 / 10_000);
}
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const cost = (of: SessionRow[]) => ({ usd_per_session: mean(of.map(r => r.summary.usd)), usd_by_question: [0, 1, 2].map(i => mean(of.map(r => r.summary.turns[i]!.usd))), input_tokens: mean(of.map(r => r.summary.usage.total_input)), output_tokens: mean(of.map(r => r.summary.usage.output)) });
const arms = [...new Set(rows.map(arm))], models = runs[0]!.manifest.models;
const [onOff, newPrevious] = holmAdjusted([p('gbrain-new on', 'gbrain-new off'), p('gbrain-new on', 'gbrain-previous on')]);
const dropped = (a: string) => { const of = rows.filter(r => arm(r) === a && r.model.includes('opus')).map(r => r.summary.session_id); return [1, 2, 3].map(t => answers.filter(x => of.includes(x.session_id) && x.turn_index === t).reduce((n, x) => n + (x.dropped_thinking ?? 0), 0)); };
const slim = (r: typeof strict) => ({ arms: r.arms.map(({ summary: s, pass_3, ...a }) => ({ ...a, exact: s.exact_complete_turns, questions: s.turns_completed, all_of_3_right: pass_3?.pass_hat_k.unbiased ?? null, tool_calls_per_question: s.mean_tool_hops_per_turn })), comparisons: r.comparisons });
const text = JSON.stringify({
  sessions: rows.length, questions: answers.length, stops: Object.fromEntries([...new Set(answers.map(a => a.stop))].map(s => [s, answers.filter(a => a.stop === s).length])),
  p_holm: { new_on_against_new_off: onOff, new_on_against_previous_on: newPrevious },
  by_content: slim(content), by_field_name: slim(strict),
  cost: Object.fromEntries(arms.map(a => [a, { all: cost(rows.filter(r => arm(r) === a)), ...Object.fromEntries(models.map(m => [m, cost(rows.filter(r => arm(r) === a && r.model === m))])) }])),
  opus_thinking_blocks_dropped_by_question: Object.fromEntries(arms.map(a => [a, dropped(a)])),
}, null, 1) + '\n';
if (process.argv[2] === 'build') writeFileSync(join(DIR, 'report.json'), text);
else if (text !== readFileSync(join(DIR, 'report.json'), 'utf8')) throw new Error('report.json differs from what records/ gives');
console.log(text);

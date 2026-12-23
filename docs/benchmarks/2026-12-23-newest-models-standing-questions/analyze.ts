/**
 * Standing questions on the newest models: recounts every published number from the saved answers and marks.
 *
 *   bun analyze.ts build   write report.json from records/
 *   bun analyze.ts         fail if report.json differs from what records/ gives
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterReading, COUNTED_SEEDS, drawReadings, gradeByRule, report, type Manifest, type Reading } from '../../../eval/runner/pinned-questions-newest.ts';
import { reusableUnit } from '../../../eval/runner/pinned-questions-paid.ts';
import { clopperPearson } from '../../../eval/runner/stats/exact.ts';
import { generatePinnedQuestionsWorld } from '../../../eval/generators/pinned-questions-gen.ts';

const DIR = dirname(fileURLToPath(import.meta.url)), read = (f: string) => readFileSync(join(DIR, 'records', f));
const lines = <T>(f: string) => (f.endsWith('.gz') ? gunzipSync(read(f)) : read(f)).toString('utf8').trim().split('\n').map(l => JSON.parse(l) as T);
type Unit = NonNullable<Parameters<typeof reusableUnit>[0]>;

const runs = ['claude-opus-5-6', 'particle-1', 'gemini-4-neon'].map(name => {
  const manifest = JSON.parse(read(`${name}-manifest.json`).toString('utf8')) as Manifest, units = lines<Unit>(`${name}-answers.jsonl.gz`);
  const rows = manifest.seeds.flatMap(seed => { const last = units.filter(u => u.seed === seed).at(-1); if (!last || !reusableUnit(last)) throw new Error(`${name}: seed ${seed} isn't finished`); return last.rows; });
  return { manifest, rows };
});
const worlds = new Map(COUNTED_SEEDS.map(seed => [seed, new Map(generatePinnedQuestionsWorld({ seed, companies: 24 }).companies.map(c => [c.slug, c]))]));
for (const { manifest, rows } of runs) for (const r of rows) for (const kind of ['first', 'refreshed'] as const) {
  const again = gradeByRule(worlds.get(r.seed)!.get(r.company)!, kind, r[kind].sentences);
  if (again.answer_correct !== r[kind].answer_correct) throw new Error(`${manifest.model} ${r.seed} ${r.company}: the rule now grades the ${kind} answer differently`);
}

type Second = Reading & { newer_called_outdated: boolean; served: string | null };
const second = lines<Second>('second-reading.jsonl'), drawn = drawReadings(runs.flatMap(r => r.rows)), keyOf = (r: Reading) => `${r.model}|${r.seed}|${r.company}`;
if (drawn.length !== second.length || drawn.some(d => !second.some(s => keyOf(s) === keyOf(d) && s.prompt === d.prompt)) || second.some(s => !s.served?.startsWith('gpt-6.3-astra'))) throw new Error('the second reading covers other answers');

interface Sentence { seed: number; affected: boolean; flagged: boolean } interface Question { seed: number; mutation: string; signalled: boolean; gold_signal: boolean; spillover: number }
const marks = (arm: string) => {
  const s = lines<Sentence>(`marks-${arm}-sentences.jsonl.gz`).filter(x => COUNTED_SEEDS.includes(x.seed as never)), q = lines<Question>(`marks-${arm}-questions.jsonl.gz`).filter(x => COUNTED_SEEDS.includes(x.seed as never));
  const n = (affected: boolean) => [s.filter(x => x.affected === affected && x.flagged).length, s.filter(x => x.affected === affected).length];
  const newPage = q.filter(x => x.spillover > 0);
  return { questions: q.length, sentences: s.length, changed_marked: n(true), unchanged_marked: n(false), changes_that_set_off_other_questions: newPage.length, other_questions_set_off_by_each: [...new Set(newPage.map(x => x.spillover))], kinds_that_set_off_others: [...new Set(newPage.map(x => x.mutation))].sort() };
};
const text = JSON.stringify({
  models: runs.map(({ manifest, rows }) => {
    const r = report(rows, manifest), readings = second.filter(x => x.model === manifest.model);
    return { ...r, correct_95: clopperPearson(r.correct, r.scored), second_reading: { read: readings.length, newer_called_outdated: readings.filter(x => x.newer_called_outdated).length, correct_after: r.correct + readings.reduce((n, x) => n + Number(afterReading(x, x.newer_called_outdated)) - Number(x.rule_correct), 0) },
      wrong_first_answers: rows.filter(x => !x.first.answer_correct).map(x => ({ seed: x.seed, company: x.company, change: x.mutation, labels: x.first.rule_labels, answer: x.first.sentences })) };
  }),
  marks: { new: marks('new'), previous: marks('previous') },
}, null, 1) + '\n';
if (process.argv[2] === 'build') writeFileSync(join(DIR, 'report.json'), text);
else if (text !== readFileSync(join(DIR, 'report.json'), 'utf8')) throw new Error('report.json differs from what records/ gives');
console.log(text);

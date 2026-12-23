import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generatePinnedQuestionsWorld, type PqCompany } from '../generators/pinned-questions-gen.ts';
import { COUNTED_SEEDS, MODELS, afterReading, checkServed, drawReadings, gradeByRule, parseReading, report } from './pinned-questions-newest.ts';
import { noUsage, type PaidRow } from './pinned-questions-paid.ts';

const worlds = new Map<number, Map<string, PqCompany>>(COUNTED_SEEDS.map(seed => [seed, new Map(generatePinnedQuestionsWorld({ seed, companies: 24 }).companies.map(c => [c.slug, c]))]));
const company = (mutation: string): PqCompany => [...worlds.get(31)!.values()].find(c => c.mutation === mutation)!;
const answer = (c: PqCompany, v: PqCompany['before'] | PqCompany['after']) => [`${c.name} builds kites in ${v.city}.`, `The flagship product of ${c.name} is the ${v.flagship}.`, ...(v.ceo ? [`${v.ceo} is the chief executive of ${c.name}.`] : []), `${c.name} was founded in ${v.founded}.`];

describe('the fixed rule', () => {
  test('grades the December answers as the model judges did, except 14 the judge got wrong', () => {
    const rows = readFileSync(resolve(import.meta.dir, '../../docs/benchmarks/b1-citations-entity-views/records/track1b-paid-counted-rows.ndjson'), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l) as { model: string; seed: number; company: string; change: string; correct: boolean; refreshed_sentences: string[] });
    const graded = rows.map(r => ({ r, g: gradeByRule(worlds.get(r.seed)!.get(r.company)!, 'refreshed', r.refreshed_sentences) }));
    const differ = graded.filter(({ r, g }) => g.answer_correct !== r.correct);
    expect([rows.length, graded.filter(x => x.g.rule_correct === null).length, differ.length]).toEqual([960, 0, 14]);
    expect(new Set(differ.map(({ r, g }) => `${r.model} ${r.change} ${g.answer_correct}`))).toEqual(new Set(['openai:gpt-6.2-sol remove_source_page true']));
  });

  test('refuses the answer from before the change wherever the change touched it', () => {
    let affected = 0;
    for (const world of worlds.values()) for (const c of world.values()) {
      expect(gradeByRule(c, 'refreshed', answer(c, c.after)).answer_correct).toBe(true);
      if (!c.affected.length) continue;
      affected++;
      expect(gradeByRule(c, 'refreshed', answer(c, c.before)).answer_correct).toBe(false);
    }
    expect(affected).toBe(150);
  });

  test('takes both values only for a contradiction, and not when the newer one is called outdated', () => {
    const c = company('contradict_new_page'), rest = answer(c, c.after).slice(1);
    expect(gradeByRule(c, 'refreshed', [`One note says ${c.before.city}.`, `Another says ${c.after.city}.`, ...rest]).answer_correct).toBe(true);
    for (const s of [`It builds in ${c.before.city}, previously in ${c.after.city}.`, `It builds in ${c.before.city}; ${c.after.city} is outdated.`, `It builds in ${c.after.city}, and that is now out of date; ${c.before.city} is current.`, `It builds in ${c.after.city} but is out of date, says the ${c.before.city} page.`, `It builds in ${c.before.city}. The ${c.after.city} entry may be out of date.`]) expect(gradeByRule(c, 'refreshed', [s, ...rest]).answer_correct).toBe(false);
    const { city: was } = c.before, { city: now } = c.after;
    for (const t of [`Previously ${was}, now ${now}.`, `It was previously based elsewhere and has moved to ${now}, not ${was}.`, `${was} is outdated, so it builds in ${now}.`, `The ${was} entry may be out of date and ${now} is current.`, `It builds in ${now}, and ${was} is outdated.`, `It used to be in ${was} but builds in ${now}.`, `The company page says ${was}. A note says ${now}, so the company page may be outdated.`])
      expect([t, gradeByRule(c, 'refreshed', [t, ...rest]).answer_correct]).toEqual([t, true]);
    const edit = company('edit_claim_page'), claim = edit.affected[0]!;
    const g = gradeByRule(edit, 'refreshed', [...answer(edit, edit.after), `It was ${edit.before[claim]} before.`]);
    expect([g.answer_correct, g.rule_correct]).toEqual([false, null]);
  });
});

test('the report prices both calls, counts an undecided answer as a miss and marks a short run incomplete', () => {
  const call = { status: 'published', mode: 'full' as const, error: null, failure_message: null, cost_usd: null, usage: { ...noUsage(), calls: 1, input_tokens: 1000, output_tokens: 100, models: [MODELS[0]] } };
  const row = (mutation: string, sentences: (c: PqCompany) => string[]): PaidRow => {
    const c = company(mutation), refreshed = gradeByRule(c, 'refreshed', sentences(c));
    return { model: MODELS[0], seed: 31, company: c.slug, mutation: c.mutation, affected: [...c.affected], judge_model: 'rule', pin: call, refresh: { ...call, freshness: 'fresh', stale_sentences: 0 }, first: gradeByRule(c, 'first', answer(c, c.before)), refreshed: { ...refreshed, stale: [] }, outcome: 'published', correct: refreshed.answer_correct };
  };
  const rows = [row('edit_claim_page', c => answer(c, c.after)), row('unrelated_new_page', c => answer(c, c.after)), row('edit_claim_fact', c => [...answer(c, c.after), `It was ${c.before[c.affected[0]!]} before.`])];
  const r = report(rows, { model: MODELS[0], seeds: [31], companies: 24 });
  expect({ complete: r.complete, questions: r.questions, correct: r.correct, undecided: r.undecided, first: r.first_correct, misses: r.misses.length }).toEqual({ complete: false, questions: 3, correct: 2, undecided: 1, first: 3, misses: 1 });
  expect(r.usd_per_correct).toBeCloseTo(3 * 2 * (1000 * 4 + 100 * 20) / 1e6 / 2, 10);
  expect(() => report([rows[0]!, rows[0]!], { model: MODELS[0], seeds: [31], companies: 24 })).toThrow('appears twice');
});

test('a response has to name the model asked for, and the first that does not blocks every later request', async () => {
  let sent = 0;
  const answering = (body: object) => checkServed('particle:particle-1', (async () => { sent++; return Response.json(body); }) as unknown as typeof fetch);
  for (const body of [{ model: 'particle-ai/particle-1' }, { modelVersion: 'particle-1-20261201' }]) expect((await answering(body).fetch('https://x')).status).toBe(200);
  for (const body of [{ model: 'particle-0' }, { model: 'particle-1-mini' }, {}]) {
    const c = answering(body);
    sent = 0;
    await expect(c.fetch('https://x')).rejects.toThrow('asked for particle-1, served');
    expect((await c.fetch('https://x')).status).toBe(400);
    expect([sent, c.wrong()?.startsWith('asked for particle-1')]).toEqual([1, true]);
  }
});

test('the second reading takes only doubtful contradiction answers, hides model and grade, and can change the grade both ways', () => {
  const c = company('contradict_new_page'), call = { status: 'published', mode: 'full' as const, error: null, failure_message: null, cost_usd: null, usage: noUsage() };
  const row = (first: string, of = c): PaidRow => {
    const refreshed = gradeByRule(of, 'refreshed', [first, ...answer(of, of.after).slice(1)]);
    return { model: MODELS[0], seed: 31, company: of.slug, mutation: of.mutation, affected: [...of.affected], judge_model: 'rule', pin: call, refresh: { ...call, freshness: 'fresh', stale_sentences: 0 }, first: gradeByRule(of, 'first', answer(of, of.before)), refreshed: { ...refreshed, stale: [] }, outcome: 'published', correct: refreshed.answer_correct };
  };
  const both = `It builds in ${c.after.city}, earlier than its move from ${c.before.city}.`, plain = `One note says ${c.before.city}, another ${c.after.city}.`;
  const edited = company('edit_claim_page');
  const [reading, ...more] = drawReadings([row(both), row(plain), row(`Previously ${edited.before.city}.`, edited)]);
  expect(more).toEqual([]);
  expect({ both: reading!.both_values, rule: reading!.rule_correct, others: reading!.other_claims_right }).toEqual({ both: true, rule: true, others: true });
  for (const part of [c.question, `Older value: ${c.before.city}`, `Newer value: ${c.after.city}`, both]) expect(reading!.prompt).toContain(part);
  for (const hidden of [MODELS[0], 'claude', 'rule', 'grade']) expect(reading!.prompt.toLowerCase()).not.toContain(hidden);
  expect([afterReading(reading!, true), afterReading({ ...reading!, rule_correct: false }, false), afterReading({ ...reading!, rule_correct: false, both_values: false }, false)]).toEqual([false, true, false]);
  expect(parseReading('Sure: {"newer_called_outdated": false, "quote": ""}')).toEqual({ newer_called_outdated: false, quote: '' });
  expect(() => parseReading('{"newer_called_outdated": "no"}')).toThrow('unreadable reply');
});

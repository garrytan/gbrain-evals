import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARMS, CHECK_PER_CELL, compare, drawForCheck, MODELS, passages, reorder, report, rowsUnder, SEARCHES } from './longmemeval-newest.ts';

const ids = Array.from({ length: 120 }, (_, i) => `q${String(i).padStart(3, '0')}`);
const write = (dir: string, rows: object[]) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'rows.ndjson'), rows.map(r => JSON.stringify(r)).join('\n') + '\n'); };
const base = (id: string, i: number) => ({ id, conversation: id, category: i % 2 ? 'multi-session' : 'temporal-reasoning', abstention: i % 10 === 0, gold_count: i % 10 === 0 ? 0 : 1, error: null });
const reader = (model: string, served = model) => ({ role: 'reader', model, response_model: served, status: 'ok', finish: 'stop', usage: { input_total: 1_000_000, cache_read: 0, cache_write: 0, output_total: 0 } });

/** `new` finds everything and answers all but 12; `plain` misses every fourth question. One Neon answer is unfinished. */
function run(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lme-newest-'));
  writeFileSync(join(dir, 'ids.txt'), ids.join('\n') + '\n');
  for (const s of SEARCHES) write(join(dir, 'search', s), ids.map((id, i) => ({ ...base(id, i), recall_all_at_5: s === 'plain' && i % 4 === 1 ? 0 : 1 })));
  for (const model of MODELS) for (const arm of ARMS) {
    const id = `${model.startsWith('claude') ? 'anthropic' : model.startsWith('gpt') ? 'openai' : model.startsWith('gemini') ? 'gemini' : 'particle'}:${model}`;
    write(join(dir, 'answers', arm, model, 'shard-0'), ids.map((q, i) => ({ ...base(q, i), qa_answer: q, qa_receipts: [reader(id)],
      ...(model === 'gemini-4-neon' && arm === 'new' && i === 3 ? { qa_error: 'http 500' } : { qa_score: arm === 'new' ? Number(i >= 12) : Number(i % 4 !== 1) }) })));
  }
  return dir;
}

test('the report pairs the arms question by question and shows unfinished answers beside the main result', () => {
  const r = report(run());
  expect(r.search.new_against_plain).toMatchObject({ n: 108, new: 108, other: 78, only_new: 30, only_other: 0 });
  expect(r.search.new_against_previous).toMatchObject({ points: 0, p: 1 });
  const opus = r.answers.find(a => a.model === 'claude-opus-5-6')!, neon = r.answers.find(a => a.model === 'gemini-4-neon')!;
  expect(opus.finished_on_both).toMatchObject({ n: 120, new: 108, other: 90 });
  expect(opus.reader_usd.new).toBeCloseTo(120 * 4, 6);
  expect(neon.unfinished.new).toEqual(['q003']);
  expect(neon.finished_on_both!.n).toBe(119);
  expect(neon.unfinished_as_wrong).toMatchObject({ n: 120, new: 108, other: 90 });
  expect(opus.other_model_served).toBe(0);
  expect(opus.holm_p).toBeGreaterThanOrEqual(opus.finished_on_both!.p);
});

test('a missing answer counts as wrong and a missing search is named', () => {
  const dir = run();
  write(join(dir, 'search', 'previous'), ids.slice(1).map((id, i) => ({ ...base(id, i + 1), recall_all_at_5: 1 })));
  expect(report(dir).failed_searches).toEqual(['previous|q000']);
  expect(compare(['a', 'b'], new Map([['a', true]]), new Map([['b', true]]))).toMatchObject({ new: 1, other: 1, points: 0 });
});

test('the last row of a question counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-rows-'));
  write(join(dir, 'shard-0'), [{ id: 'a', qa_score: 0 }, { id: 'a', qa_score: 1 }]);
  expect(rowsUnder(dir)).toMatchObject([{ id: 'a', qa_score: 1 }]);
});

test('the shared judge sample takes the same number from every cell, wrong answers first up to half', () => {
  const sample = drawForCheck(run());
  for (const model of ['gemini-4-neon', 'particle-1']) for (const arm of ARMS) expect(sample.filter(s => s.model === model && s.arm === arm)).toHaveLength(CHECK_PER_CELL);
  expect(sample.filter(s => s.model === 'particle-1' && s.arm === 'plain' && !s.right)).toHaveLength(CHECK_PER_CELL / 2);
  expect(sample.filter(s => s.model === 'particle-1' && s.arm === 'new' && !s.right)).toHaveLength(12);
  expect(new Set(sample.map(s => s.key)).size).toBe(sample.length);
});

test('the report says what is left of the lead once Postgres has a reranker', () => {
  const dir = run();
  expect(report(dir).search.plain_with_reranker).toEqual({});
  write(join(dir, 'search', 'plain-reranked'), ids.map((id, i) => ({ ...base(id, i), recall_all_at_5: i % 8 === 1 ? 0 : 1 })));
  const r = report(dir);
  expect(r.search.plain_with_reranker['plain-reranked']).toMatchObject({ new_against_it: { n: 108, new: 108, other: 93 }, it_against_plain: { new: 93, other: 78 } });
  expect(r.failed_searches).toEqual([]);
});

test('a session counts by its best passage, ties keep the Postgres order, and the tail stays put', () => {
  const scores = [{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }, { index: 1, relevance_score: 0.5 }, { index: 3, relevance_score: 0.5 }];
  expect(reorder(['a', 'b', 'c', 'd', 'e'], [0, 1, 1, 2], scores, 3).map(x => x.item)).toEqual(['b', 'c', 'a', 'd', 'e']);
  expect(reorder(['a', 'b'], [0, 1], [{ index: 1, relevance_score: 0.5 }, { index: 0, relevance_score: 0.5 }]).map(x => x.item)).toEqual(['a', 'b']);
  expect(() => reorder(['a', 'b'], [0, 1], [{ index: 1, relevance_score: 0.5 }])).toThrow('1 of 2');
  expect(passages(['aa', 'bb', 'cccccc'], 5)).toEqual(['aa\nbb', 'ccccc', 'c']);
});

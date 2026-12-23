import { expect, test } from 'bun:test';
import { NEWEST_ID, STAND_INS, withNewest } from '../../eval/runner/frontier-models.ts';

// Value: protects=a new model added to frontier-models.json runs at once on its family's latest price and limits, and says so; fails_when=withNewest leaves the new id without a row, copies from an older version than the latest, or stays silent; why_new=each new model used to need rows in five tables before any run could start; seam=a small table built here; no_claim=that the new model really costs the same
test('a newest model with no row borrows its family\'s latest one, and the copy is noted', () => {
  const before = STAND_INS.length;
  const table = withNewest('price', { 'anthropic:claude-opus-4-10': 1, 'anthropic:claude-opus-4-9': 2, 'openai:gpt-1': 3 });
  expect(table[NEWEST_ID.opus]).toBe(1);
  expect(Object.keys(table)).toHaveLength(4);
  expect(STAND_INS.slice(before)).toEqual([{ id: NEWEST_ID.opus, note: `${NEWEST_ID.opus} has no price of its own yet and uses anthropic:claude-opus-4-10's` }]);
  STAND_INS.length = before;
});

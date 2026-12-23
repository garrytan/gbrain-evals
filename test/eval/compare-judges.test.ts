import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatCompare, parseCompareArgs, runCompare } from '../../eval/runner/compare.ts';

// Value: protects=a paired comparison of two judged runs says so when different models judged them, so a new judge's numbers are not read as a gain or loss; fails_when=compare.ts prints a verdict for rows judged by two models with no warning; why_new=defaults now move to each newest judge, so old and new runs differ in judge more often; seam=none; no_claim=how far two judges disagree
test('comparing runs with different judges warns and names both; the same judge or no judge field does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'compare-judges-'));
  try {
    const write = (name: string, judge?: string) => {
      writeFileSync(join(dir, name), Array.from({ length: 6 }, (_, i) => JSON.stringify({ question_id: `q${i}`, correct: i % 2, ...(judge ? { judge_model: judge } : {}) })).join('\n'));
      return join(dir, name);
    };
    const [old, fresh, none] = [write('old', 'judge-a'), write('new', 'judge-b'), write('none')];
    const compare = (a: string, b: string) => runCompare(parseCompareArgs([a, b, '--metric', 'correct', '--draws', '1000']));
    expect(formatCompare(compare(old, fresh))).toContain('Warning: A was judged by judge-a and B by judge-b');
    expect(compare(old, old).judge_warning).toBeUndefined();
    expect(compare(none, fresh).judge_warning).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

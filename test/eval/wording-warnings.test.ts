/**
 * test/support/wording.ts and docs/warn-only-checks.json: a long dash, an internal rule code or a reworded guide
 * sentence warns, and fails again when its setting is anything but "warn". scripts/test-shards.ts passes the warning
 * on in the form GitHub shows.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveLine } from '../../scripts/test-shards.ts';
import { warnOrThrow } from '../../scripts/warn-only.ts';
import { warnOnDashes, warnOnRuleCodes, warnUnlessSentence } from '../support/wording.ts';

const tmp = mkdtempSync(join(tmpdir(), 'wording-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Settings of this test's own, so it passes whichever way the committed ones are switched. */
function settingsFile(on_failure: string): string {
  const path = join(tmp, `${on_failure}.json`);
  writeFileSync(path, JSON.stringify({ checks: Object.fromEntries(['dashes', 'rule-codes', 'exact-sentences'].map(c => [c, { on_failure }])) }));
  return path;
}
const WARN = settingsFile('warn');
const BLOCK = settingsFile('block');

const actions = process.env.GITHUB_ACTIONS;
let printed: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  printed = [];
  spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')); });
  delete process.env.GITHUB_ACTIONS;
});
afterEach(() => {
  spy.mockRestore();
  if (actions === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = actions;
});

// Value: protects=a style problem can't stop a landing, stays visible, and can be made to block again; fails_when=a dash, a rule code or a reworded sentence throws while its setting is "warn", passes silently, or passes under any other setting; seam=the helper the page tests call, with settings files of its own, keyless
describe('wording checks', () => {
  test('a dash, a rule code and a reworded sentence each pass with a warning that names the page, and fail when set to "block"', () => {
    const all = (settings: string) => [
      () => warnOnDashes('docs/a.md', 'fine\nnot \u2014 fine\n', undefined, settings),
      () => warnOnRuleCodes('docs/a.md', 'as R79 says\n', undefined, settings),
      () => warnUnlessSentence('docs/a.md', 'Costs count twice.', 'Costs count once.', settings),
    ];
    for (const check of all(BLOCK)) expect(check).toThrow('docs/a.md: ');
    expect(printed).toEqual([]);
    for (const check of all(WARN)) check();
    expect(printed).toEqual([
      'warning: docs/a.md: long dash on line 2',
      'warning: docs/a.md: internal rule code on line 1',
      'warning: docs/a.md: sentence missing or reworded: "Costs count once."',
    ]);
  });

  test('clean text prints nothing, and a sentence may wrap across lines', () => {
    warnOnDashes('docs/a.md', 'plain - text');
    warnOnRuleCodes('docs/a.md', 'R2 and PR79');
    warnUnlessSentence('docs/a.md', 'Costs\ncount once.', 'Costs count once.');
    expect(printed).toEqual([]);
  });

  test('in GitHub Actions the warning is an annotation, and the shard runner leaves it at the start of its line', () => {
    process.env.GITHUB_ACTIONS = 'true';
    warnOnDashes('docs/a,b.md', '\u2014', undefined, WARN);
    expect(printed).toEqual(['::warning file=docs/a%2Cb.md,title=Does not block::docs/a,b.md: long dash on line 1']);
    expect(liveLine(3, printed[0]!)).toBe(`${printed[0]}\n`);
    expect(liveLine(3, '(fail) a test')).toBe('[shard 3] (fail) a test\n');
  });

  test('"block", a misspelled setting, a missing entry, a missing file or broken JSON fails the test', () => {
    const settings = join(tmp, 'settings.json');
    const run = () => warnOrThrow('dashes', 'docs/a.md', 'long dash on line 1', settings);
    expect(run).toThrow('docs/a.md: long dash on line 1');
    for (const text of ['{"checks":{"dashes":{"on_failure":"block"}}}', '{"checks":{"dashes":{"on_failure":"Warn"}}}', '{"checks":{}}', '{']) {
      writeFileSync(settings, text);
      expect(run).toThrow();
    }
    expect(printed).toEqual([]);
    writeFileSync(settings, '{"checks":{"dashes":{"on_failure":"warn"}}}');
    expect(run).not.toThrow();
    expect(printed).toHaveLength(1);
  });

  test('every check in the record says what it finds, why it warns, what still blocks and how to switch it back', () => {
    const { checks } = JSON.parse(readFileSync(join(import.meta.dir, '../../docs/warn-only-checks.json'), 'utf8')) as { checks: Record<string, Record<string, unknown>> };
    for (const [name, entry] of Object.entries(checks)) {
      for (const key of ['on_failure', 'what_it_finds', 'why_it_warns', 'what_still_blocks', 'where', 'decided', 'to_switch_back']) expect([name, key, Boolean(entry[key])]).toEqual([name, key, true]);
    }
  });
});

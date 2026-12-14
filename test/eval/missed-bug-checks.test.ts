/**
 * The missed-bug runner's accounting (eval/runner/missed-bug-checks.ts): a check's status is its worst step, an engine
 * refusal is NOT COVERED (exit 69) and never a fail or a pass, a failing control says so, and every check is wired.
 * No gbrain build is loaded: the checks themselves run against gbrain only from the command line.
 */
import { describe, expect, test } from 'bun:test';
import {
  ENGINE_NOT_SUPPORTED_BY_RUNNER, checkStatus, exitCodeFor, runMissedBugChecks, selectChecks, step,
  type CheckResult, type CheckStep, type MissedBugCheck,
} from '../../eval/runner/missed-bug-checks.ts';
import { MISSED_BUG_CHECKS } from '../../eval/runner/missed-bugs/index.ts';

const s = (status: CheckStep['status']): CheckStep => ({ step: 'x', status, detail: '' });
const result = (status: CheckResult['status']) => ({ status }) as CheckResult;

describe('missed-bug checks: accounting', () => {
  test('a check is its worst step, and a check with no steps fails', () => {
    expect(checkStatus([s('pass'), s('pass')])).toBe('pass');
    expect(checkStatus([s('pass'), s(ENGINE_NOT_SUPPORTED_BY_RUNNER)])).toBe(ENGINE_NOT_SUPPORTED_BY_RUNNER);
    expect(checkStatus([s(ENGINE_NOT_SUPPORTED_BY_RUNNER), s('fail')])).toBe('fail');
    expect(checkStatus([])).toBe('fail');
  });

  test('exit 1 on any fail, 69 when something was not covered, else 0', () => {
    expect(exitCodeFor([result('pass')])).toBe(0);
    expect(exitCodeFor([result('pass'), result(ENGINE_NOT_SUPPORTED_BY_RUNNER)])).toBe(69);
    expect(exitCodeFor([result(ENGINE_NOT_SUPPORTED_BY_RUNNER), result('fail')])).toBe(1);
  });

  test('step: a capability refusal is NOT COVERED, another error fails, and a failing control says the probe cannot be judged', async () => {
    const steps: CheckStep[] = [];
    const rec = (x: CheckStep) => steps.push(x);
    await step('rust', rec, 'refused', async () => { throw Object.assign(new Error('engine_capability_missing: executeRaw'), { code: 'engine_capability_missing' }); });
    await step('pglite', rec, 'broken', async () => { throw new Error('expected 1, got 2'); });
    await step('pglite', rec, 'setup', async () => { throw new Error('no rows'); }, { control: true });
    await step('pglite', rec, 'fine', async () => 'held');
    expect(steps.map(x => x.status)).toEqual([ENGINE_NOT_SUPPORTED_BY_RUNNER, 'fail', 'fail', 'pass']);
    expect(steps[0].detail).toStartWith('NOT COVERED: the rust engine refused');
    expect(steps[2]).toMatchObject({ control: true, detail: 'control failed, so the probe cannot be judged: no rows' });
    expect(steps[3].detail).toBe('held');
  });

  test('runMissedBugChecks gives each check its own GBRAIN_HOME and restores the environment', async () => {
    const before = process.env.GBRAIN_HOME;
    const seen: string[] = [];
    const check = (id: string): MissedBugCheck => ({
      id, title: id, bug: id,
      async run(ctx, record) { seen.push(process.env.GBRAIN_HOME!); expect(ctx.home).toBe(process.env.GBRAIN_HOME!); record(s('pass')); },
    });
    const results = await runMissedBugChecks({
      kind: 'pglite', checks: [check('a'), check('b')],
      open: async () => ({ engine: {} as never, close: async () => {} }),
      load: async () => { throw new Error('no build loaded in this test'); },
    });
    expect(results.map(r => r.status)).toEqual(['pass', 'pass']);
    expect(new Set(seen).size).toBe(2);
    expect(process.env.GBRAIN_HOME).toBe(before);
  });

  test('a check that hangs past its limit fails as a hang', async () => {
    const [r] = await runMissedBugChecks({
      kind: 'pglite', checks: [{ id: 'slow', title: 'slow', bug: 'slow', timeoutMs: 50, run: () => new Promise(() => {}) }],
      open: async () => ({ engine: {} as never, close: async () => {} }),
      load: async <T,>() => ({}) as T,
    });
    expect(r.status).toBe('fail');
    expect(r.steps.at(-1)!.detail).toContain('hang');
  });
});

describe('missed-bug checks: catalog', () => {
  test('ids are unique and cover the facts and citation bugs', () => {
    const ids = MISSED_BUG_CHECKS.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      'facts-private-claim-stays-private', 'facts-forget-stays-forgotten', 'facts-stale-bad-entry-ignored',
      'citations-crlf-line-endings', 'citations-slug-alias', 'citations-entity-timeline',
    ]);
    for (const c of MISSED_BUG_CHECKS) expect(c.title.length > 0 && c.bug.length > 0).toBe(true);
  });

  test('--only picks named checks and refuses an unknown id', () => {
    expect(selectChecks(MISSED_BUG_CHECKS, undefined)).toHaveLength(MISSED_BUG_CHECKS.length);
    expect(selectChecks(MISSED_BUG_CHECKS, 'citations-slug-alias').map(c => c.id)).toEqual(['citations-slug-alias']);
    expect(() => selectChecks(MISSED_BUG_CHECKS, 'nope')).toThrow('unknown checks: nope');
  });
});

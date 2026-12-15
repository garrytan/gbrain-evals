/**
 * The landed-fix runner's accounting (eval/runner/landed-fix-checks.ts): a check's status is its worst step, an engine
 * refusal or a declared `notCoveredOn` engine is NOT COVERED (exit 69) and never a fail or a pass, a failing control
 * says so, a `cliOnly` check opens no in-process engine, and every check names the gbrain fix it guards.
 * No gbrain build is loaded: the checks themselves run against gbrain only from the command line.
 */
import { describe, expect, test } from 'bun:test';
import {
  ENGINE_NOT_SUPPORTED_BY_RUNNER, checkStatus, exitCodeFor, isEngineRefusal, isLoopbackUrl, runLandedFixChecks, selectChecks, step, stripGitEnv,
  type CheckResult, type CheckStep, type LandedFixCheck,
} from '../../eval/runner/landed-fix-checks.ts';
import { LANDED_FIX_CHECKS } from '../../eval/runner/landed-fixes/index.ts';

const s = (status: CheckStep['status']): CheckStep => ({ step: 'x', status, detail: '' });
const result = (status: CheckResult['status']) => ({ status }) as CheckResult;
const FIX = { pr: 1, fix_commit: 'a'.repeat(40), pre_fix: 'b'.repeat(40) };
const noEngine = async () => ({ engine: {} as never, close: async () => {} });
const noLoad = async () => { throw new Error('no build loaded in this test'); };

describe('landed-fix checks: accounting', () => {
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

  test('each check gets its own GBRAIN_HOME, the environment is restored, and results carry the fix', async () => {
    const before = process.env.GBRAIN_HOME;
    const seen: string[] = [];
    const check = (id: string): LandedFixCheck => ({
      id, title: id, bug: id, fix: FIX,
      async run(ctx, record) { seen.push(process.env.GBRAIN_HOME!); expect(ctx.home).toBe(process.env.GBRAIN_HOME!); record(s('pass')); },
    });
    const results = await runLandedFixChecks({ kind: 'pglite', checks: [check('a'), check('b')], open: noEngine, load: noLoad });
    expect(results.map(r => r.status)).toEqual(['pass', 'pass']);
    expect(results[0].fix).toEqual(FIX);
    expect(new Set(seen).size).toBe(2);
    expect(process.env.GBRAIN_HOME).toBe(before);
  });

  test('notCoveredOn reports NOT COVERED on that engine without running the check, and runs it elsewhere', async () => {
    let ran = 0;
    const check: LandedFixCheck = {
      id: 'skips-rust', title: 't', bug: 'b', fix: FIX, notCoveredOn: { rust: 'the reader returns its input when raw SQL is missing' },
      async run(_ctx, record) { ran++; record(s('pass')); },
    };
    const [onRust] = await runLandedFixChecks({ kind: 'rust', checks: [check], open: noEngine, load: noLoad });
    expect(onRust.status).toBe(ENGINE_NOT_SUPPORTED_BY_RUNNER);
    expect(onRust.steps[0].detail).toBe('NOT COVERED on rust: the reader returns its input when raw SQL is missing');
    expect(exitCodeFor([onRust])).toBe(69);
    expect(ran).toBe(0);
    const [onPglite] = await runLandedFixChecks({ kind: 'pglite', checks: [check], open: noEngine, load: noLoad });
    expect(onPglite.status).toBe('pass');
    expect(ran).toBe(1);
  });

  test('a cliOnly check opens no engine, fails if it touches one, and its CLI brain is dropped afterwards', async () => {
    let opened = 0;
    let dropped = 0;
    const open = async () => { opened++; return { engine: {} as never, close: async () => {} }; };
    const openCli = async () => ({
      brain: { config: {}, run: () => ({ code: 0, stdout: 'ok', stderr: '' }) },
      drop: async () => { dropped++; },
    });
    const cli: LandedFixCheck = {
      id: 'cli', title: 't', bug: 'b', fix: FIX, cliOnly: true,
      async run(ctx, record) { const r = (await ctx.cliBrain()).run(['get', 'x']); record({ step: 'cli', status: r.stdout === 'ok' ? 'pass' : 'fail', detail: r.stdout }); },
    };
    const touches: LandedFixCheck = {
      id: 'touches', title: 't', bug: 'b', fix: FIX, cliOnly: true,
      async run(ctx) { await ctx.engine.getPage('x'); },
    };
    const results = await runLandedFixChecks({ kind: 'pglite', checks: [cli, touches], open, openCli, load: noLoad });
    expect(results.map(r => r.status)).toEqual(['pass', 'fail']);
    expect(results[1].steps.at(-1)!.detail).toContain('cliOnly');
    expect(opened).toBe(0);
    expect(dropped).toBe(1);
  });

  test('an engine refusal is NOT COVERED only on rust, and only with gbrain\'s refusal sentence', async () => {
    const typed = Object.assign(new Error('nope'), { code: 'engine_capability_missing' });
    const cli = new Error("put failed: Error [engine_capability_missing]: This brain's engine does not support executeRaw yet");
    expect(isEngineRefusal('rust', typed)).toBe(true);
    expect(isEngineRefusal('rust', cli)).toBe(true);
    expect(isEngineRefusal('rust', new Error('migration failed near engine_capability_missing table'))).toBe(false);
    expect(isEngineRefusal('pglite', typed)).toBe(false);
    expect(isEngineRefusal('postgres', cli)).toBe(false);
    const steps: CheckStep[] = [];
    await step('postgres', (x) => steps.push(x), 'refused on postgres', async () => { throw typed; });
    expect(steps[0].status).toBe('fail');
  });

  test('git variables are removed and system config is off; loopback means exactly localhost, ::1 or 127.x.y.z', () => {
    const env: Record<string, string | undefined> = { GIT_DIR: '/x/.git', GIT_WORK_TREE: '/x', PATH: '/bin' };
    expect(stripGitEnv(env).sort()).toEqual(['GIT_DIR', 'GIT_WORK_TREE']);
    expect(env).toEqual({ PATH: '/bin', GIT_CONFIG_NOSYSTEM: '1' });
    expect(isLoopbackUrl('http://127.0.0.1:8080/x')).toBe(true);
    expect(isLoopbackUrl('http://[::1]/')).toBe(true);
    expect(isLoopbackUrl('http://127.attacker.example/')).toBe(false);
    expect(isLoopbackUrl('https://api.example.com/')).toBe(false);
  });

  test('a hung check stops the run: later checks report not run, as fails', async () => {
    let ranLater = false;
    const results = await runLandedFixChecks({
      kind: 'pglite',
      checks: [
        { id: 'hangs', title: 't', bug: 'b', fix: FIX, timeoutMs: 50, run: () => new Promise(() => {}) },
        { id: 'later', title: 't', bug: 'b', fix: FIX, async run(_c, record) { ranLater = true; record(s('pass')); } },
      ],
      open: noEngine, load: async <T,>() => ({}) as T,
    });
    expect(results.map(r => [r.id, r.status])).toEqual([['hangs', 'fail'], ['later', 'fail']]);
    expect(results[1].steps[0].detail).toContain('not run');
    expect(ranLater).toBe(false);
  });

  test('a check that hangs past its limit fails as a hang', async () => {
    const [r] = await runLandedFixChecks({
      kind: 'pglite', checks: [{ id: 'slow', title: 'slow', bug: 'slow', fix: FIX, timeoutMs: 50, run: () => new Promise(() => {}) }],
      open: noEngine, load: async <T,>() => ({}) as T,
    });
    expect(r.status).toBe('fail');
    expect(r.steps.at(-1)!.detail).toContain('hang');
  });
});

describe('landed-fix checks: catalog', () => {
  test('ids are unique, and every check names its fix PR, fix commit and pre-fix build', () => {
    const ids = LANDED_FIX_CHECKS.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      'source-scope-empty-grant-ops', 'source-scope-empty-grant-delegated', 'get-page-timeline-entries-privacy',
      'context-pack-topic-fallback', 'sources-attach-local-git-exclude', 'serve-teardown-archive-waits',
      'sync-rebinds-rebuilt-checkout', 'markdown-nested-fence-title', 'backup-detached-worktree',
      'skill-resolver-composed-and-harnesses', 'facts-from-restricted-page-stay-restricted',
      'facts-losing-supersession-keeps-winner', 'init-fresh-brain-stays-personal-with-many-clients',
      'remember-confirms-promptly-when-duplicate-check-stalls', 'duplicate-check-drops-hints-when-slot-read-fails',
    ]);
    for (const c of LANDED_FIX_CHECKS) {
      expect(c.title.length > 0 && c.bug.length > 0).toBe(true);
      expect(Number.isInteger(c.fix.pr)).toBe(true);
      expect(c.fix.fix_commit).toMatch(/^[0-9a-f]{40}$/);
      expect(c.fix.pre_fix).toMatch(/^[0-9a-f]{40}( |$)/);
    }
  });

  test('--only picks named checks and refuses an unknown id', () => {
    expect(selectChecks(LANDED_FIX_CHECKS, undefined)).toHaveLength(LANDED_FIX_CHECKS.length);
    expect(() => selectChecks(LANDED_FIX_CHECKS, 'nope')).toThrow('unknown checks: nope');
    expect(() => selectChecks(LANDED_FIX_CHECKS, ',')).toThrow('names no check');
    expect(() => selectChecks(LANDED_FIX_CHECKS, '')).toThrow('names no check');
  });
});

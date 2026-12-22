import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { main } from '../cli.ts';
import { readResults } from '../results.ts';
import { BENCHMARK_VERSION, writeReceipt } from '../../receipt.ts';

type Json = Record<string, unknown>;
const CLI = join(import.meta.dir, '../cli.ts');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function withRepo<T>(fn: (root: string) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-reconcile-')));
  const cleanUp = () => rmSync(root, { recursive: true, force: true });
  try {
    const out = fn(root);
    if (out instanceof Promise) return out.finally(cleanUp) as T;
    cleanUp();
    return out;
  } catch (err) {
    cleanUp();
    throw err;
  }
}

function put(path: string, body: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body));
  return path;
}

const lines = (rows: Json[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const passing = { rows: [{ id: 'a', pass: true }] };
const leaking = { rows: [{ id: 'a', pass: false, privacy_leaks: ['doc'] }] };
const receipt = (over: Json = {}): Json => {
  const { rows } = (over.data ?? passing) as { rows?: unknown[] };
  return { category: 'cat', run_status: 'completed', verdict: 'pass', errors: [], data: passing, n_total: rows?.length, n_scored: rows?.length, ...over };
};
const failing = (over: Json = {}) => receipt({ run_id: 'run-1', revision: 'rev-0001', verdict: 'fail', data: leaking, ...over });
const night = (over: Json = {}): Json => ({
  schema: 'nightly-night/1', night: '2026-12-20', tier: 'nightly', ref: 'master', sha: '1234567890abcdef', version: '1.0.0.0', attempts: 1,
  finished_at: '2026-12-20T03:00:00.000Z', exit: null, suites: [{ id: 'writers', items: 2, status: 'ran' }], ...over,
});
const outcome = (item: string, over: Json = {}): Json => ({
  schema: 'nightly-outcome/1', suite: 'writers', item, reader: null, trial: 1, pass: true, score: null, stop: 'ok', harness: null, ...over,
});
const lostEvidence = { pass: false, retrieved: 'all', delivered: 'partial' };
const LEADS_ONLY = ['gbrain-evals-leads'];
const NOT_ALLOWED = 'Nothing was used or saved, because a file was found that is not allowed. Run this in a terminal on this machine to see which.';

/** Runs a command as if the checkout were root. It also starts in root, which is where earlier versions looked. */
function command(root: string, argv: string[], atTerminal = false) {
  const printed = { out: [] as string[], err: [] as string[] };
  const { log, error } = console;
  const from = process.cwd();
  const off = process.env.EVAL_FEATURE_FINDING_DISABLED;
  if (off !== '1') process.env.EVAL_FEATURE_FINDING_DISABLED = '';
  console.log = (...a: unknown[]) => void printed.out.push(a.join(' '));
  console.error = (...a: unknown[]) => void printed.err.push(a.join(' '));
  let exit: number;
  try {
    process.chdir(root);
    exit = main(argv, { root, atTerminal });
  } catch (err) {
    exit = 1;
    printed.err.push(String(err));
  } finally {
    process.chdir(from);
    Object.assign(console, { log, error });
    if (off === undefined) delete process.env.EVAL_FEATURE_FINDING_DISABLED;
  }
  const text = printed.out.join('\n');
  return { exit, text, err: printed.err.join('\n'), out: text.startsWith('{') ? JSON.parse(text) : null };
}
const reconcile = (root: string) => command(root, ['nightly-reconcile']);
const statuses = (run: ReturnType<typeof reconcile>) => run.out.results.map((r: { status: string }) => r.status.split(':')[0]) as string[];
/** Each finding that stands, with the number of runs that show it. */
const standing = (run: ReturnType<typeof reconcile>) => Object.fromEntries(run.out.findings.map((f: { id: string; runs: number }) => [f.id, f.runs]));

const home = (root: string) => join(root, 'eval/reports/.feature-finding');
const stateFile = (root: string) => join(home(root), 'reconcile.json');
const saved = (root: string) => JSON.parse(readFileSync(stateFile(root), 'utf8'));

/** The run used nothing, saved nothing and says only how many files are not allowed. */
function expectStopped(root: string, run: ReturnType<typeof reconcile>, files: number, name: string) {
  const used = run.out?.newly_used ?? run.out?.newly_reconciled ?? 0;
  expect({ name, used }).toEqual({ name, used: 0 });
  expect({ name, exit: run.exit, out: run.out, err: run.err }).toEqual({ name, exit: 1, out: { stopped: true, reason: 'files_not_allowed', message: NOT_ALLOWED, files_not_allowed: files }, err: '' });
  expect({ name, saved: existsSync(stateFile(root)) }).toEqual({ name, saved: false });
}

describe('nightly-reconcile, for maintainers only', () => {
  test('nothing says why a closed result was not used, whichever file or folder is asked for', () => {
    const closed = { audience_scopes: LEADS_ONLY };
    const bodies: Json = {
      usable: night(closed), fake: night({ ...closed, fake: true }), unfinished: night({ ...closed, finished_at: undefined }),
      'cut off': JSON.stringify(night(closed)).slice(0, -9),
    };
    for (const argv of [['analyze', '--study', 'eval/reports/closed'], ['analyze', '--study', 'eval/reports/linked'], ['nightly-reconcile']]) {
      const said = Object.values(bodies).map((body) => withRepo((root) => {
        put(join(root, 'eval/reports/closed/night.json'), body);
        if (argv.includes('eval/reports/linked')) symlinkSync('closed', join(root, 'eval/reports/linked'));
        const { exit, text, err } = command(root, argv);
        return { exit, text, err };
      }));
      expect({ argv, said: said.map((s) => `${s.text}${s.err}`).filter((t) => /fake|finish|terminal_nightly|valid_json|closed/.test(t)) }).toEqual({ argv, said: [] });
      expect({ argv, different: new Set(said.map((s) => JSON.stringify(s))).size }).toEqual({ argv, different: 1 });
    }
  });

  test('a damaged second copy beside a receipt stops the run', () => {
    for (const damaged of ['[]', '1', '{', 'null', '', '"text"']) {
      withRepo((root) => {
        put(join(root, 'eval/reports/a/receipt.json'), failing());
        put(join(root, 'eval/reports/a/receipt-public.json'), damaged);
        expectStopped(root, reconcile(root), 1, damaged);
      });
    }
  });

  test('a label on any other file of the same run stops the run, wherever that file is', () => {
    for (const file of ['eval/reports/copy/report.json', 'docs/benchmarks/copy/report.json', 'eval/reports/copy/stage0a-outcomes.json', 'eval/reports/copy/receipt.json', 'eval/reports/.hidden/summary.json']) {
      withRepo((root) => {
        put(join(root, 'eval/reports/a/receipt.json'), failing());
        put(join(root, file), { experiment_id: 'run-1', run_id: 'run-1', audience_scopes: LEADS_ONLY });
        put(join(root, dirname(file), 'records/results.jsonl'), '{}\n');
        expectStopped(root, reconcile(root), 1, file);
      });
    }
  });

  test('a saved state that could hold anything of someone else stops the run', () => {
    const scope = 'gbrain-evals-internal';
    // What earlier versions saved for a gap of another suite, and for a reader another scope had taken away.
    const earlier = {
      schema_version: '1.0.0', state_revision: 1, outbox_seq: 0, lease_seq: 0, consumer_enabled: true, revoked_audiences: [] as string[], claims: [], contributions: [],
      findings: [], outbox: [], cancelled_outbox_ids: [], quarantine: [], access_controller_revocations: [] as Json[], local_gaps: [] as Json[], leases: [], retry_failures: [], consumer_applied_version: [], consumer_state: [], latest_revision_by_run: [],
    };
    const others: Array<[string, Json]> = [
      ['another suite', { ...earlier, local_gaps: [{ scope, claim_key: `${scope}::claim::gstack-evals::A::rev-0001`, reason: 'prior', at_utc: '2026-12-22T04:00:00Z' }] }],
      ['another scope', { ...earlier, revoked_audiences: ['other-scope::eval-maintainers'] }],
    ];
    for (const [name, state] of others) {
      withRepo((root) => {
        put(join(root, 'eval/reports/a/receipt.json'), failing());
        const file = put(join(home(root), 'state.json'), state);
        const run = reconcile(root);
        expect({ name, used: run.out?.newly_used ?? run.out?.newly_reconciled ?? 0 }).toEqual({ name, used: 0 });
        expect(run).toMatchObject({ exit: 1, out: { stopped: true, reason: 'saved_state_of_an_earlier_version' } });
        expect([readFileSync(file, 'utf8'), existsSync(stateFile(root))]).toEqual([JSON.stringify(state), false]);
      });
    }
    // The present state may hold only what this command writes.
    withRepo((root) => {
      put(join(root, 'eval/reports/a/receipt.json'), failing());
      expect(reconcile(root).exit).toBe(0);
      const good = saved(root);
      put(join(root, 'eval/reports/b/receipt.json'), failing({ run_id: 'run-2' }));
      const [used] = good.used;
      const changed: Array<[string, unknown]> = [
        ['another field', { ...good, scope: 'other-scope' }], ['another field of a result', { ...good, used: [{ ...used, suite: 'gstack-evals' }] }],
        ['a reader of a finding', { ...good, used: [{ ...used, findings: [{ ...used.findings[0], audiences: LEADS_ONLY }] }] }],
        ['a finding nobody knows', { ...good, used: [{ ...used, findings: [{ ...used.findings[0], id: 'toString' }] }] }],
        ['a later version', { ...good, used: [{ ...used, rules_version: 99 }] }], ['a missing field', { ...good, conflicts: undefined }],
        ['another format', { ...good, format: 'x' }], ['an earlier state', others[0]![1]], ['cut off', JSON.stringify(good).slice(0, -5)], ['empty', ''], ['a list', []],
      ];
      for (const [name, state] of changed) {
        put(stateFile(root), state);
        const bytes = readFileSync(stateFile(root), 'utf8');
        const run = reconcile(root);
        expect([name, run.exit, run.out.reason, Object.keys(run.out)]).toEqual([name, 1, 'saved_state_not_usable', ['stopped', 'reason', 'message']]);
        expect([name, readFileSync(stateFile(root), 'utf8')]).toEqual([name, bytes]);
      }
      put(stateFile(root), good);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { newly_used: 1, already_used: 1 } });
    });
  });

  test('only this checkout is read, whatever folder is named or the command starts in', () => {
    withRepo((root) => {
      const other = join(root, 'other');
      put(join(root, 'here/package.json'), {});
      put(join(other, 'eval/reports/x/receipt.json'), failing());
      const run = command(join(root, 'here'), ['nightly-reconcile', '--reports-dir', other]);
      expect(run.out?.newly_used ?? run.out?.newly_reconciled ?? 0).toBe(0);
      expect([run.exit, run.text, run.err]).toEqual([2, '', 'usage: bun eval/runner/feature-finding/cli.ts nightly-reconcile\nIt has no options.']);
      // A checkout that is only this command, started from a folder that has results.
      const mine = join(root, 'mine');
      for (const name of ['cli.ts', 'reconcile.ts', 'results.ts', 'findings.ts']) put(join(mine, 'eval/runner/feature-finding', name), readFileSync(join(dirname(CLI), name), 'utf8'));
      const child = Bun.spawnSync([process.execPath, join(mine, 'eval/runner/feature-finding/cli.ts'), 'nightly-reconcile'], { cwd: other, env: { ...process.env, EVAL_FEATURE_FINDING_DISABLED: '', EVAL_FEATURE_FINDING_REPO_ROOT: other } });
      expect(JSON.parse(child.stdout.toString())).toMatchObject({ stopped: false, results_read: 0 });
      expect([existsSync(home(mine)), existsSync(home(other))]).toEqual([true, false]);
    });
  });

  test('any label, link, pipe or damaged file stops the run, and only a person at a terminal learns which', () => {
    const at = (root: string, path: string) => join(root, 'eval/reports', path);
    const labelled = (value: unknown) => failing({ run_id: 'run-2', audience_scopes: value });
    const cases: Array<[string, string, (root: string) => void]> = [
      ...[LEADS_ONLY, ['eval-maintainers'], [], null, 'someone', ['eval-maintainers', ...LEADS_ONLY]].map((value): [string, string, (root: string) => void] =>
        [`a label: ${JSON.stringify(value)}`, 'private/receipt.json', (root) => void put(at(root, 'private/receipt.json'), labelled(value))]),
      ['a label inside the data', 'private/receipt.json', (root) => void put(at(root, 'private/receipt.json'), failing({ run_id: 'run-2', data: { rows: [{ id: 'a', pass: true, audience_scopes: LEADS_ONLY }] } }))],
      ['a label written with escapes', 'private/receipt.json', (root) => void put(at(root, 'private/receipt.json'), JSON.stringify(labelled(LEADS_ONLY)).replace('audience_scopes', '\\u0061udience\\u005Fscopes'))],
      ['a label on a night whose rows are missing', 'private/night.json', (root) => void put(at(root, 'private/night.json'), night({ audience_scopes: LEADS_ONLY }))],
      ['a label on a row of a night', 'private/outcomes.jsonl', (root) => {
        put(at(root, 'private/night.json'), night({ finished_at: undefined }));
        put(at(root, 'private/outcomes.jsonl'), lines([outcome('1', { audience_scopes: LEADS_ONLY })]));
      }],
      ['a label in a compressed file', 'private/outcomes.jsonl.gz', (root) => {
        mkdirSync(at(root, 'private'));
        writeFileSync(at(root, 'private/outcomes.jsonl.gz'), gzipSync(lines([outcome('1', { audience_scopes: LEADS_ONLY })])));
      }],
      ['a damaged compressed file', 'private/outcomes.jsonl.gz', (root) => void put(at(root, 'private/outcomes.jsonl.gz'), 'no gzip')],
      ['a cut-off night', 'private/night.json', (root) => void put(at(root, 'private/night.json'), '{"schema":')],
      ['a cut-off row', 'private/night.json', (root) => {
        put(at(root, 'private/night.json'), night());
        put(at(root, 'private/outcomes.jsonl'), `${lines([outcome('1')])}{"suite":"wri`);
      }],
      ['a row that is no object', 'private/night.json', (root) => {
        put(at(root, 'private/night.json'), night());
        put(at(root, 'private/outcomes.jsonl'), '[]\n');
      }],
      ['a night with a suite that is no object', 'private/night.json', (root) => void put(at(root, 'private/night.json'), night({ suites: [null] }))],
      ['a night that plans too much to count', 'private/night.json', (root) => void put(at(root, 'private/night.json'), night({ suites: [{ id: 's', items: 1e12, status: 'ran' }] }))],
      ['text that is not UTF-8', 'private/receipt.json', (root) => {
        mkdirSync(at(root, 'private'));
        writeFileSync(at(root, 'private/receipt.json'), Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xe6, 0xb1]), Buffer.from('"}')]));
      }],
      ['a link to a result here', 'private/receipt.json', (root) => {
        mkdirSync(at(root, 'private'));
        symlinkSync('../a/receipt.json', at(root, 'private/receipt.json'));
      }],
      ['a link to a folder', 'private', (root) => symlinkSync('a', at(root, 'private'))],
      ['a link to nothing', 'private.txt', (root) => symlinkSync('gone', at(root, 'private.txt'))],
      ['a pipe', 'private/receipt.json', (root) => {
        mkdirSync(at(root, 'private'));
        execFileSync('mkfifo', [at(root, 'private/receipt.json')]);
      }],
    ];
    for (const [name, path, add] of cases) {
      withRepo((root) => {
        put(at(root, 'a/receipt.json'), failing());
        add(root);
        expectStopped(root, reconcile(root), 1, name);
        const seen = command(root, ['nightly-reconcile'], true);
        expect([name, seen.exit, seen.text.includes('private'), seen.err]).toEqual([name, 1, false, `not allowed: "eval/reports/${path}"`]);
        // Without that file the same results are used, so the stop lost nothing.
        for (const entry of readdirSync(join(root, 'eval/reports')).filter((e) => e.startsWith('private'))) rmSync(at(root, entry), { recursive: true });
        expect([name, reconcile(root).out.newly_used]).toEqual([name, 1]);
      });
    }
    withRepo((root) => {
      put(join(root, 'elsewhere/a/receipt.json'), failing());
      mkdirSync(join(root, 'docs'));
      symlinkSync('../elsewhere', join(root, 'docs/benchmarks'));
      put(at(root, 'b/receipt.json'), labelled(LEADS_ONLY));
      expectStopped(root, reconcile(root), 2, 'a linked results folder and a label');
    });
  });

  test('a link or another file in place of the saved state or its lock is not written through', () => {
    for (const [name, link] of [['the state', '.feature-finding/reconcile.json'], ['the lock', '.feature-finding/reconcile.lock'], ['the lock journal', '.feature-finding/reconcile.lock-journal']]) {
      withRepo((root) => {
        put(join(root, 'eval/reports/a/receipt.json'), failing());
        const victim = put(join(root, 'victim'), 'kept');
        mkdirSync(home(root));
        symlinkSync(victim, join(root, 'eval/reports', link!));
        expect([name, reconcile(root).out]).toMatchObject([name, { stopped: true, reason: 'saved_state_not_usable' }]);
        expect(readFileSync(victim, 'utf8')).toBe('kept');
      });
    }
    withRepo((root) => {
      put(join(root, 'eval/reports/a/receipt.json'), failing());
      mkdirSync(join(root, 'victim'));
      symlinkSync('../../victim', home(root));
      expect(reconcile(root).out).toMatchObject({ stopped: true, reason: 'saved_state_not_usable' });
      expect(readdirSync(join(root, 'victim'))).toEqual([]);
    });
    withRepo((root) => {
      const file = put(join(home(root), 'reconcile.lock'), 'some notes a person kept here, long enough to be no database at all'.repeat(20));
      const before = readFileSync(file, 'utf8');
      expect(reconcile(root).out).toMatchObject({ stopped: true, reason: 'saved_state_not_usable' });
      expect(readFileSync(file, 'utf8')).toBe(before);
    });
  });

  test('no runner or command writes, reads, changes or removes a queue file of an earlier version', () => {
    const body = { schema_version: 2 as const, benchmark_version: BENCHMARK_VERSION, category: 'cat', run_status: 'completed' as const, verdict: 'pass' as const, n_total: 1, n_scored: 1, completion_rate: 1, errors: [], publishable: false, data: passing, gbrain_version: '1.0.0', gbrain_pin: 'pin', started_at: '2026-12-22T02:00:00Z', finished_at: '2026-12-22T02:00:01Z' };
    const both = (root: string) => {
      const from = process.cwd();
      process.chdir(root);
      try {
        writeReceipt(join(root, 'eval/reports/cat/receipt.json'), body);
      } finally {
        process.chdir(from);
      }
      expect(existsSync(join(home(root), 'pending-queue.jsonl'))).toBe(existsSync(join(home(root), 'damaged-queue.jsonl')));
      return [reconcile(root), reconcile(root)];
    };
    withRepo((root) => {
      expect(both(root).map((r) => [r.exit, r.out.notes])).toEqual([[0, []], [0, []]]);
      expect(readdirSync(home(root)).sort()).toEqual(['reconcile.json', 'reconcile.lock']);
    });
    withRepo((root) => {
      const files = ['pending-queue.jsonl', 'damaged-queue.jsonl'].map((name) => join(home(root), name));
      // The last line is cut off within a character.
      const bytes = Buffer.concat([Buffer.from('{"envelope":{"scope":"other-scope","run_id":"run-theirs"}}\n{"study_rel_path":"'), Buffer.from('汉').subarray(0, 2)]);
      for (const file of files) (put(file, ''), writeFileSync(file, bytes));
      const before = files.map((file) => statSync(file).mtimeMs);
      const runs = both(root);
      expect(runs.map((r) => [r.exit, r.out.notes])).toEqual([
        [0, ['eval/reports/.feature-finding/pending-queue.jsonl and eval/reports/.feature-finding/damaged-queue.jsonl: from an earlier version and not used any more. This was not read, changed or deleted, and is said only once.']],
        [0, []],
      ]);
      expect(files.map((file) => readFileSync(file).equals(bytes))).toEqual([true, true]);
      expect(files.map((file) => statSync(file).mtimeMs)).toEqual(before);
    });
    // Not even opened: a pipe there would block forever.
    withRepo((root) => {
      put(join(root, 'eval/reports/cat/receipt.json'), receipt());
      mkdirSync(home(root));
      for (const name of ['pending-queue.jsonl', 'damaged-queue.jsonl']) execFileSync('mkfifo', [join(home(root), name)]);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { newly_used: 1 } });
    });
  }, 30_000);

  test('the off switch stops the command before it reads or writes anything', () => {
    withRepo((root) => {
      put(join(root, 'eval/reports/a/receipt.json'), failing());
      // Reading this one would stop the run.
      put(join(root, 'eval/reports/b/receipt.json'), '{broken');
      process.env.EVAL_FEATURE_FINDING_DISABLED = '1';
      try {
        expect(reconcile(root)).toMatchObject({ exit: 0, out: { switched_off: true, reason: 'EVAL_FEATURE_FINDING_DISABLED=1: read no results and wrote nothing' }, err: '' });
      } finally {
        delete process.env.EVAL_FEATURE_FINDING_DISABLED;
      }
      expect(existsSync(home(root))).toBe(false);
    });
  });

  test('every other command and option is refused before anything is read or written', () => {
    withRepo((root) => {
      put(join(root, 'eval/reports/a/receipt.json'), failing());
      for (const argv of [
        [], ['analyze'], ['analyze', '--study', 'eval/reports/a'], ['weekly-synthesis'], ['inventory'], ['nightly-reconcile', '--state-file', 'x.json'], ['nightly-reconcile', '--reports-dir=eval'],
        ['nightly-reconcile', '--repo-root', root], ['nightly-reconcile', '--scope', 'x'], ['nightly-reconcile', '--queue-file', 'x'], ['nightly-reconcile', '--dry-run'], ['nightly-reconcile', ''], ['nightly-reconcile', 'nightly-reconcile'],
      ]) {
        const run = command(root, argv);
        expect([argv, run.exit, run.text, run.err.split('\n')[0]]).toEqual([argv, 2, '', 'usage: bun eval/runner/feature-finding/cli.ts nightly-reconcile']);
      }
      expect(existsSync(home(root))).toBe(false);
    });
  });

  test('new and old results are told apart by when their run finished, and a result is new only once', () => {
    withRepo((root) => {
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const cases: Array<[string, Json, 'new' | 'old' | 'age_unknown']> = [
        ['today', { finished_at: ago(0) }, 'new'],
        ['six-days', { finished_at: ago(6) }, 'new'],
        ['eight-days', { finished_at: ago(8) }, 'old'],
        ['old', { finished_at: ago(100) }, 'old'],
        // Neither the build nor the start time makes it new.
        ['old-on-todays-build', { finished_at: ago(100), started_at: ago(100), gbrain_pin: 'b'.repeat(40) }, 'old'],
        ['no-time', {}, 'age_unknown'],
        ['only-started', { started_at: ago(0) }, 'age_unknown'],
        ['not-a-time', { finished_at: 'today' }, 'age_unknown'],
        ['no-time-zone', { finished_at: ago(0).replace('Z', '') }, 'age_unknown'],
        ['tomorrow', { finished_at: ago(-1) }, 'age_unknown'],
      ];
      for (const [i, [name, times]] of cases.entries()) put(join(root, 'eval/reports', name, 'receipt.json'), receipt({ run_id: `run-${i}`, ...times }));
      const { exit, out } = reconcile(root);
      expect([exit, out.newly_used]).toEqual([0, cases.length]);
      const pathsOf = (age: string) => cases.filter(([, , a]) => a === age).map(([name]) => `eval/reports/${name}/receipt.json`).sort();
      for (const age of ['new', 'old', 'age_unknown']) {
        expect([age, out.newly_used_by_age[age].count, [...out.newly_used_by_age[age].paths].sort()]).toEqual([age, pathsOf(age).length, pathsOf(age)]);
        expect(out.results.filter((r: Json) => r.age === age).map((r: Json) => r.path).sort()).toEqual(pathsOf(age));
      }
      for (let run = 0; run < 3; run++) expect(reconcile(root)).toMatchObject({ exit: 0, out: { newly_used: 0, already_used: cases.length, results: [], newly_used_by_age: { new: { count: 0 } } } });
      // Judged again by newer rules, it is still not new.
      const state = saved(root);
      put(stateFile(root), { ...state, used: state.used.map((u: Json) => ({ ...u, rules_version: 0 })) });
      const again = reconcile(root).out;
      expect([again.newly_used, again.newly_used_by_age.new.count, again.newly_used_by_age.old.count]).toEqual([cases.length, 0, pathsOf('new').length + pathsOf('old').length]);
    });
  });

  test('a night copied from its machine is neither clean nor cut short, and is the same night when it is unpacked', () => {
    withRepo((root) => {
      const suites = [{ id: 'writers', items: 12, status: 'ran' }, { id: 'smokes', items: 5, status: 'ran' }];
      const rows = lines([
        ...Array.from({ length: 11 }, (_, i) => outcome(`w${i}`)),
        outcome('w11', { pass: false, stop: 'harness_error', harness: { error: 'connection closed' } }),
        ...Array.from({ length: 5 }, (_, i) => outcome(`s${i}`, { suite: 'smokes' })),
      ]);
      const copy = join(root, 'eval/reports/2026-12-20/master');
      put(join(copy, 'night.json'), night({ exit: 'NIGHTLY_HARNESS', suites }));
      writeFileSync(join(copy, 'outcomes.jsonl.gz'), gzipSync(rows));
      const first = reconcile(root);
      expect([first.exit, statuses(first)]).toEqual([0, ['unknown']]);
      expect(first.out.results[0].why).toEqual(['missing_evidence: 1/17 trials have no outcome to check', 'stopped_early: 1/17 trials ended early', 'nightly_exit: the night ended with NIGHTLY_HARNESS']);
      put(join(copy, 'outcomes.jsonl'), rows);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { already_used: 1, results: [] } });
    });
  });

  test('two runs that do not name themselves and have equal bytes are two runs, and one that moved is still one', () => {
    withRepo((root) => {
      for (const dir of ['a', 'b']) put(join(root, 'eval/reports', dir, 'receipt.json'), failing({ run_id: undefined }));
      expect(standing(reconcile(root))).toEqual({ 'permission-leak': 2 });
      renameSync(join(root, 'eval/reports/b'), join(root, 'eval/reports/moved'));
      const moved = reconcile(root);
      expect([moved.out.already_used, standing(moved), saved(root).used.length]).toEqual([2, { 'permission-leak': 2 }, 2]);
    });
  });

  test('a fake or unfinished night is no evidence, withdraws nothing and is listed', () => {
    withRepo((root) => {
      const nightAt = (dir: string, over: Json, rows: Json[]) => {
        put(join(root, 'eval/reports', dir, 'outcomes.jsonl'), lines(rows));
        put(join(root, 'eval/reports', dir, 'night.json'), night(over));
      };
      const lost = ['1', '2'].map((item) => outcome(item, lostEvidence));
      nightAt('fake', { fake: true }, lost);
      nightAt('live', { finished_at: undefined }, lost);
      put(join(root, 'docs/benchmarks/study/report.json'), {});
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { results: [], findings: [], not_read: [
        { path: 'eval/reports/fake/night.json', reason: 'fake_night' }, { path: 'eval/reports/live/night.json', reason: 'night_not_finished' }, { path: 'docs/benchmarks/study/report.json', reason: 'study_folder' },
      ] } });
      nightAt('real', { fake: false }, lost);
      expect(standing(reconcile(root))).toEqual({ 'evidence-lost-before-reader': 1 });
      nightAt('fake', { fake: true, attempts: 2 }, [outcome('1'), outcome('2')]);
      expect(standing(reconcile(root))).toEqual({ 'evidence-lost-before-reader': 1 });
    });
  });

  test('attempts are used in order whatever their folders are called, and an inconclusive later one hides no finding', () => {
    const attempt = (root: string, dir: string, n: number, over: Json = {}) => {
      put(join(root, 'eval/reports', dir, 'outcomes.jsonl'), lines([outcome('1', over), outcome('2')]));
      put(join(root, 'eval/reports', dir, 'night.json'), night({ attempts: n }));
    };
    for (const [first, second] of [['a', 'b'], ['b', 'a']] as const) {
      withRepo((root) => {
        attempt(root, first, 1, lostEvidence);
        attempt(root, second, 2, { pass: undefined });
        const run = reconcile(root);
        expect([run.exit, statuses(run), standing(run)]).toEqual([0, ['findings', 'unknown'], { 'evidence-lost-before-reader': 1 }]);
      });
    }
    // Found only after the later one was used, it is said on every run, never a silent pass.
    withRepo((root) => {
      attempt(root, 'a', 2, { pass: undefined });
      expect(statuses(reconcile(root))).toEqual(['unknown']);
      attempt(root, 'b', 1, lostEvidence);
      for (let run = 0; run < 2; run++) expect(reconcile(root)).toMatchObject({ exit: 0, out: { already_used: 1, results: [{ path: 'eval/reports/b/night.json', status: 'not_used: a later attempt of this run was used before' }] } });
    });
  });

  test('only a complete later result of the same run withdraws a finding', () => {
    withRepo((root) => {
      const attempt = (revision: number, over: Json) => {
        put(join(root, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', revision: `rev-000${revision}`, ...over }));
        const run = reconcile(root);
        return [statuses(run)[0], standing(run)['permission-leak']];
      };
      expect(attempt(1, { verdict: 'fail', data: leaking })).toEqual(['findings', 1]);
      expect(attempt(2, { run_status: 'error', verdict: 'fail', data: { rows: [] } })).toEqual(['unknown', 1]);
      // Another problem in the same run, with one failure nothing explains.
      expect(attempt(3, { verdict: 'fail', data: { rows: [{ id: 'a', undo_ok: false }, { id: 'b', pass: false }] } })).toEqual(['findings', 1]);
      expect(attempt(4, {})).toEqual(['clean', undefined]);
      expect(reconcile(root).out.findings).toEqual([]);
      // Another run that passes says nothing about this one.
      put(join(root, 'eval/reports/two/receipt.json'), failing({ run_id: 'run-2' }));
      put(join(root, 'eval/reports/three/receipt.json'), receipt({ run_id: 'run-3' }));
      expect(standing(reconcile(root))).toEqual({ 'permission-leak': 1 });
    });
  });

  test('a receipt and its public copy are one run, and a public copy alone still counts', () => {
    withRepo((root) => {
      const body = { run_id: undefined, started_at: '2026-12-01T00:00:00Z' };
      put(join(root, 'eval/reports/cat/receipt.json'), failing(body));
      put(join(root, 'eval/reports/cat/receipt-public.json'), failing({ ...body, redacted: true }));
      put(join(root, 'eval/reports/alone/receipt-public.json'), failing({ run_id: 'run-2', redacted: true }));
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { newly_used: 2, public_copies: 1 } });
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { already_used: 2, public_copies: 1, conflicts: 0 } });
    });
  });

  test('a result rewritten after it was used is reported once as a conflict, and what was used stays on record', () => {
    withRepo((root) => {
      const path = put(join(root, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' }));
      expect(reconcile(root).exit).toBe(0);
      const { used } = saved(root);
      put(path, failing({ revision: undefined }));
      const run = reconcile(root);
      expect([run.exit, run.out.conflicts, statuses(run), run.out.findings]).toEqual([1, 1, ['conflict'], []]);
      expect([saved(root).used, saved(root).conflicts.length]).toEqual([used, 1]);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { conflicts: 0, results: [{ status: 'conflict_already_reported' }] } });
      expect(saved(root).conflicts.length).toBe(1);
    });
  });

  test('a second run waits for one that is going, then gives up and changes nothing, and a killed one frees the lock', async () => {
    await withRepo(async (root) => {
      put(join(root, 'eval/reports/a/receipt.json'), failing());
      expect(reconcile(root).exit).toBe(0);
      put(join(root, 'eval/reports/b/receipt.json'), failing({ run_id: 'run-2' }));
      const before = readFileSync(stateFile(root), 'utf8');
      const ready = join(root, 'ready');
      const child = Bun.spawn([process.execPath, '-e', `
        const { Database } = require('bun:sqlite');
        const lock = new Database(${JSON.stringify(join(home(root), 'reconcile.lock'))});
        lock.exec('BEGIN EXCLUSIVE');
        require('node:fs').writeFileSync(${JSON.stringify(ready)}, '');
        while (true) Bun.sleepSync(1000);
      `], { stdout: 'ignore', stderr: 'inherit' });
      try {
        while (!existsSync(ready)) await Bun.sleep(10);
        expect(reconcile(root)).toMatchObject({ exit: 1, out: { stopped: true, reason: 'another_run_is_going' } });
        expect(readFileSync(stateFile(root), 'utf8')).toBe(before);
      } finally {
        child.kill('SIGKILL');
        await child.exited;
      }
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { newly_used: 1, already_used: 1 } });
    });
  }, 30_000);

  test('a run killed while it saves loses nothing and counts nothing twice', async () => {
    const steps = {
      'before the state replaces the old one': 'die()',
      'after it replaced the old one': '(rename(from, to), die())',
    };
    for (const [step, action] of Object.entries(steps)) {
      await withRepo(async (root) => {
        put(join(root, 'eval/reports/a/receipt.json'), failing());
        const child = Bun.spawn([process.execPath, '-e', `
          const fs = require('node:fs');
          const rename = fs.renameSync;
          const die = () => { process.kill(process.pid, 'SIGKILL'); Bun.sleepSync(5000); };
          fs.renameSync = (from, to) => ${action};
          require('node:module').syncBuiltinESMExports();
          const { main } = await import(${JSON.stringify(CLI)});
          main(['nightly-reconcile'], { root: ${JSON.stringify(root)} });
        `], { stdout: 'ignore', stderr: 'pipe', env: { ...process.env, EVAL_FEATURE_FINDING_DISABLED: '' } });
        await child.exited;
        expect([step, child.signalCode]).toEqual([step, 'SIGKILL']);
        const run = reconcile(root);
        expect([step, run.exit, run.out.newly_used + run.out.already_used, standing(run), saved(root).used.length]).toEqual([step, 0, 1, { 'permission-leak': 1 }, 1]);
      });
    }
  }, 30_000);

  test('each finding comes from what a trial of gbrain measured, and its cause is written as a guess', () => {
    withRepo((root) => {
      const calls = ['search', 'search', 'get_page', 'get_page', 'get_page'].map((name) => ({ name, error: null }));
      put(join(root, 'package.json'), { dependencies: { gbrain: `github:garrytan/gbrain#${'1'.repeat(40)}` } });
      put(join(root, 'eval/reports/n/night.json'), night({ sha: '1'.repeat(40), suites: [{ id: 'writers', items: 3, status: 'ran' }] }));
      put(join(root, 'eval/reports/n/outcomes.jsonl'), lines([outcome('1', lostEvidence), outcome('2', { calls, retrieved: 'all', delivered: 'all' }), outcome('3', { calls: [], retrieved: 'none', delivered: 'none' })]));
      // The build that was loaded decides, and another system's leak is not gbrain's.
      put(join(root, 'eval/reports/r/receipt.json'), receipt({
        run_id: 'r', verdict: 'fail', gbrain_pin: `x#${'1'.repeat(40)}`, execution: { product: { loaded_git_head: '2'.repeat(40) } },
        data: { rows: [{ id: 'a', arm: 'gbrain', undo_ok: false }, { id: 'b', arm: 'gbrain', pass: true }, { id: 'c', arm: 'other', pass: false, privacy_leaks: ['doc'] }] },
      }));
      const { out } = reconcile(root);
      expect(out.findings.map((f: Json) => [f.id, f.build, String(f.observed).split('.')[0]])).toEqual([
        ['stale-after-correction', 'other', '1 of 2 trials that could be checked did not return to the corrected or restored state'],
        ['evidence-lost-before-reader', 'current', '1 of 3 trials that could be checked retrieved evidence that did not all reach the reader'],
        ['repeated-searches', 'current', '1 of 3 trials that could be checked took at least 5 tool calls with at least 2 searches'],
      ]);
      expect(out.findings.every((f: Json) => String(f.observed).includes('Suspected cause, not measured'))).toBe(true);
    });
  });

  test('a week counts only gating judgments, and is clean only with exactly the record files it settled', () => {
    withRepo((root) => {
      const week = join(root, 'eval/reports/w');
      const files: Record<string, string> = Object.fromEntries(['c1', 'c2'].flatMap((c) => [
        [`cells/${c}/answers.ndjson`, lines([{ answer_id: `${c}-a`, question_id: 'q', reader: 'r', system: 'gbrain', outcome: 'scored', stop_reason: 'submitted' }])],
        [`cells/${c}/judgments.ndjson`, lines([
          { answer_id: `${c}-a`, view: 'gating', judge_replicate: 0, outcome: 'scored', score: 1 }, { answer_id: `${c}-a`, view: 'gating', judge_replicate: 1, outcome: 'scored', score: 0 }, { answer_id: `${c}-a`, view: 'descriptive', outcome: 'scored', score: 0 },
        ])],
      ]));
      const status = (change: () => void) => {
        rmSync(join(root, 'eval'), { recursive: true, force: true });
        for (const [file, text] of Object.entries(files)) put(join(week, file), text);
        put(join(week, 'settled.json'), {
          schema: 'gbrain-evals/weekly-line-settled/v1', run_id: 'wl-1', week: '2026-W52', no_point: null, gbrain: { release: '0.60', commit: '1234567' },
          worlds: ['w'], steps: { cells: 2, rereads: 0, judgments: 2, harness_failures: 0 }, records: Object.entries(files).map(([file, text]) => ({ file, sha256: sha(text) })),
        });
        change();
        return statuses(reconcile(root));
      };
      expect(status(() => {})).toEqual(['clean']);
      expect(status(() => rmSync(join(week, 'cells/c2'), { recursive: true }))).toEqual(['unknown']);
      expect(status(() => void put(join(week, 'cells/c2/answers.ndjson'), files['cells/c2/answers.ndjson']!.replace('submitted', 'answered')))).toEqual(['unknown']);
      expect(status(() => void put(join(week, 'cells/c2/judgments.ndjson'), ''))).toEqual(['unknown']);
    });
  });

  test('every committed result is used, none that failed is clean, and no file changes', () => {
    // All of them, as they are in this checkout: none is closed, damaged or a link.
    const disk = readResults(realpathSync('.'), null);
    expect(disk.not_allowed).toEqual([]);
    withRepo((root) => {
      const results = [...new Bun.Glob('docs/benchmarks/**/*{receipt,receipt-public}.json').scanSync('.')];
      for (const path of results) put(join(root, path), readFileSync(path, 'utf8'));
      const written = () => results.map((path) => [statSync(join(root, path)).mtimeMs, statSync(join(root, path)).size]);
      const before = written();
      const run = reconcile(root);
      expect([run.exit, run.out.stopped, run.out.conflicts]).toEqual([0, false, 0]);
      expect(run.out.newly_used + run.out.already_used + run.out.public_copies).toBe(results.length);
      const clean = run.out.results.filter((r: Json) => r.status === 'clean').map((r: { path: string }) => JSON.parse(readFileSync(r.path, 'utf8')) as Json);
      expect(clean.length).toBeGreaterThan(0);
      expect(clean.filter((r: Json) => r.verdict !== 'pass' || r.run_status !== 'completed' || (r.errors as unknown[]).length > 0)).toEqual([]);
      expect(written()).toEqual(before);
    });
  }, 120_000);

  test('a receipt is clean only when its own counts agree with its different rows', () => {
    const rows = (...ids: Array<string | Json>) => ({ rows: ids.map((id) => ({ ...(typeof id === 'string' ? { id } : id), pass: true })) });
    const counts = (n_total: unknown, n_scored: unknown, data: Json, over: Json = {}) => ({ n_total, n_scored, data, ...over });
    const cases: Array<[string, Json, string | null]> = [
      ['agrees', counts(2, 2, rows('a', 'b'), { completion_rate: 1, accounting: { planned: 2, scored: 2, errors: 0 } }), null],
      ['one name in two variants', counts(2, 2, rows({ scenario: 'S1', seed: 1 }, { scenario: 'S1', seed: 2 })), null],
      ['nothing scored', counts(1, 0, rows('a')), 'n_scored is 0 and the different rows say 1'],
      ['one row twice', counts(2, 1, rows('a', 'a')), '2 rows are only 1 different trials'],
      ['one row twice, counted twice', counts(2, 2, rows('a', 'a')), '2 rows are only 1 different trials'],
      ['one row twice, with another time', counts(2, 2, rows({ id: 'a', latency_ms: 1 }, { id: 'a', latency_ms: 2 })), '2 rows are only 1 different trials'],
      ['more rows than trials', counts(1, 1, rows('a', 'b')), 'n_total is 1 and the different rows say 2'],
      ['more trials than rows', counts(3, 2, rows('a', 'b')), 'n_total is 3 and the different rows say 2'],
      ['one trial under two names', counts(2, 2, rows({ id: 'first', probe_id: 'a' }, { id: 'second', probe_id: 'A ' })), '2 rows are only 1 different trials'],
      ['one trial under two kinds of name', counts(2, 2, rows({ id: 'a' }, { probe_id: 'a' })), '2 rows are only 1 different trials'],
      ['no rows', counts(0, 0, { rows: [] }), 'the receipt lists no rows'],
      ['no counts', counts(undefined, undefined, rows('a')), 'n_total is missing'],
      ['no scored count', counts(1, undefined, rows('a')), 'n_scored is missing'],
      ['a count that is no number', counts('1', 1, rows('a')), 'n_total is not a number'],
      ['another completion rate', counts(1, 1, rows('a'), { completion_rate: 0.5 }), 'completion_rate is 0.5'],
      ['another accounting', counts(1, 1, rows('a'), { accounting: { planned: 2, scored: 1, errors: 0 } }), 'accounting.planned is 2'],
      ['counted errors', counts(1, 1, rows('a'), { accounting: { planned: 1, scored: 1, errors: 1 } }), 'accounting.errors is 1'],
    ];
    for (const [name, over, reason] of cases) {
      withRepo((root) => {
        put(join(root, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', ...over }));
        const [result] = reconcile(root).out.results;
        expect([name, result.status]).toEqual([name, reason === null ? 'clean' : 'unknown']);
        if (reason !== null) expect(result.why.join('\n')).toContain(`run_counts: ${reason}`);
      });
    }
  });

  test('a night or week is clean only when its own counts agree with its different rows', () => {
    const suite = (over: Json = {}): Json => ({ id: 'writers', items: 2, readers: [null], k: 1, status: 'ran', ...over });
    const cases: Array<[string, Json, Json[], string | null]> = [
      ['agrees', suite(), [outcome('1'), outcome('2')], null],
      ['each item once in two variants', suite(), ['x:1', 'x:2', 'y:1', 'y:2'].map((i) => outcome(i)), null],
      ['one variant is short', suite(), ['x:1', 'x:2', 'y:1'].map((i) => outcome(i)), 'nightly_counts: a suite has 2 items and 3 different rows'],
      ['more rows than items', suite(), ['1', '2', '3'].map((i) => outcome(i)), 'nightly_counts: a suite has 2 items and 3 different rows'],
      ['one item under a number and a text', suite(), [outcome('1'), { ...outcome('1'), item: 1 }], 'missing_evidence: 1/2'],
      ['a suite nobody listed', suite(), [outcome('1'), outcome('2'), outcome('1', { suite: 'other' })], 'nightly_counts: 1 rows are from a suite the night does not list'],
      ['no suites', { suites: undefined }, [outcome('1')], 'nightly_counts: the night lists no suites'],
      ['an empty list of suites', { suites: [] }, [outcome('1')], 'nightly_counts: the night lists no suites'],
      ['no item count', suite({ items: undefined }), [outcome('1')], 'nightly_counts: the night does not say how many items'],
    ];
    for (const [name, planned, rows, reason] of cases) {
      withRepo((root) => {
        put(join(root, 'eval/reports/n/night.json'), night('suites' in planned ? planned : { suites: [planned] }));
        put(join(root, 'eval/reports/n/outcomes.jsonl'), lines(rows));
        const [result] = reconcile(root).out.results;
        expect([name, result.status]).toEqual([name, reason === null ? 'clean' : 'unknown']);
        if (reason !== null) expect(result.why.join('\n')).toContain(reason);
      });
    }
    const answer = { answer_id: 'a', question_id: 'q', reader: 'r', system: 'gbrain', outcome: 'scored', stop_reason: 'submitted' };
    for (const [answers, harness_failures, expected] of [[[answer], 0, 'clean'], [[answer, answer], 0, 'unknown'], [[answer], 1, 'unknown']] as const) {
      withRepo((root) => {
        const files = { 'cells/c/answers.ndjson': lines([...answers]), 'cells/c/judgments.ndjson': lines([{ answer_id: 'a', view: 'gating', judge_replicate: 0, outcome: 'scored', score: 1 }]) };
        for (const [file, text] of Object.entries(files)) put(join(root, 'eval/reports/w', file), text);
        put(join(root, 'eval/reports/w/settled.json'), {
          schema: 'gbrain-evals/weekly-line-settled/v1', run_id: 'wl-1', week: '2026-W52', no_point: null, gbrain: { release: '0.60', commit: '1234567' },
          worlds: ['w'], steps: { cells: 1, rereads: 0, judgments: 1, harness_failures }, records: Object.entries(files).map(([file, text]) => ({ file, sha256: sha(text) })),
        });
        expect(statuses(reconcile(root))).toEqual([expected]);
      });
    }
  });

  test('a run is clean only when it says so: unknown rows, missing rows and unexplained failures are unknown', () => {
    const receipts: Array<[string, Json, string]> = [
      ['every row passed', receipt(), 'clean'],
      ['a row format nobody knows', receipt({ data: { rows: [{ id: 'a', recall: 0.2 }] } }), 'unknown'],
      ['one unknown row among passing ones', receipt({ data: { rows: [{ id: 'a', pass: true }, { id: 'b', grade: 'D' }] } }), 'unknown'],
      ['a failed verdict no row explains', receipt({ verdict: 'fail' }), 'unknown'],
      ['a verdict that is not a pass', receipt({ verdict: 'partial' }), 'unknown'],
      ['no verdict', receipt({ verdict: undefined }), 'unknown'],
      ['a failed run whose only failing row is another system\'s', receipt({ verdict: 'fail', data: { rows: [{ id: 'a', arm: 'gbrain', pass: true }, { id: 'a', arm: 'control', pass: false }] } }), 'unknown'],
      ['an error that names no row', receipt({ errors: [{ message: 'boom' }] }), 'unknown'],
      ['an error that is only text', receipt({ errors: ['boom'] }), 'unknown'],
      ['a planned trial with no row', receipt({ n_total: 2 }), 'unknown'],
      ['a pass that lists findings of its own', receipt({ data: { ...passing, findings: [{ id: 'f', classification: 'bug' }] } }), 'unknown'],
    ];
    for (const [name, body, status] of receipts) {
      withRepo((root) => {
        put(join(root, 'eval/reports/cat/receipt.json'), body);
        expect([name, ...statuses(reconcile(root))]).toEqual([name, status]);
      });
    }

    const nights: Array<[string, Json, Json[], string]> = [
      ['every planned item passed', night(), [outcome('1'), outcome('2')], 'clean'],
      ['an item with no row', night(), [outcome('1')], 'unknown'],
      ['a reader with no rows', night({ suites: [{ id: 'writers', items: 1, k: 1, readers: ['r1', 'r2'], status: 'ran' }] }), [outcome('1', { reader: 'r1' })], 'unknown'],
      ['a reader with no rows, hidden by an extra trial', night({ suites: [{ id: 'writers', items: 1, k: 1, readers: ['r1', 'r2'], status: 'ran' }] }), [1, 2].map((trial) => outcome('1', { reader: 'r1', trial })), 'unknown'],
      ['a trial with no row', night({ suites: [{ id: 'writers', items: 1, k: 2, readers: [null], status: 'ran' }] }), [outcome('1')], 'unknown'],
      ['every reader and trial passed', night({ suites: [{ id: 'writers', items: 1, k: 2, readers: ['r1', 'r2'], status: 'ran' }] }), ['r1', 'r2'].flatMap((reader) => [1, 2].map((trial) => outcome('1', { reader, trial }))), 'clean'],
      ['a suite with no rows', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }, { id: 'smokes', items: 7, status: 'ran' }] }), [outcome('1')], 'unknown'],
      ['a row with no result', night(), [outcome('1'), outcome('2', { pass: undefined })], 'unknown'],
      ['rows of its own', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1', { night: '2026-12-20', sha: '1234567890abcdef', suite_digest: 'd1' })], 'clean'],
      ['a row from another night', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }] }), [outcome('1', { night: '2026-12-19' })], 'unknown'],
      ['a row from another build', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }] }), [outcome('1', { sha: '0000000000000000' })], 'unknown'],
      ['a row from another version of the suite', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1', { suite_digest: 'd2' })], 'unknown'],
      ['a row that names no version of the suite', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1')], 'unknown'],
      ['a night that ended with harness errors', night({ exit: 'NIGHTLY_HARNESS' }), [outcome('1'), outcome('2')], 'unknown'],
    ];
    for (const [name, manifest, rows, status] of nights) {
      withRepo((root) => {
        put(join(root, 'eval/reports/n/night.json'), manifest);
        put(join(root, 'eval/reports/n/outcomes.jsonl'), lines(rows));
        expect([name, ...statuses(reconcile(root))]).toEqual([name, status]);
      });
    }
  });

  test('receipts that record no category, no time or the same start time are different runs', () => {
    withRepo((root) => {
      const bodies: Array<[string, Json]> = [
        ['a', { arm: 1 }], ['b', { arm: 2 }], ['b/deeper', { arm: 3 }],
        ['shard-0', { started_at: '2026-12-22T00:00:00Z', arm: 4 }], ['shard-1', { started_at: '2026-12-22T00:00:00Z', arm: 5 }],
        ['opus', { category: 'c', started_at: '2026-12-22T00:00:00Z', finished_at: '2026-12-22T00:01:00Z' }],
        ['sonnet', { category: 'c', started_at: '2026-12-22T00:00:00Z', finished_at: '2026-12-22T00:02:00Z' }],
        ['long-1', { run_id: `${'x'.repeat(130)}1` }], ['long-2', { run_id: `${'x'.repeat(130)}2` }],
        ['short-1', { run_id: 'r', revision: '1' }], ['short-2', { run_id: 'r', revision: '10' }],
      ];
      for (const [dir, body] of bodies) put(join(root, 'eval/reports', dir, 'receipt.json'), body);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { results_read: bodies.length, newly_used: bodies.length } });
      expect(saved(root).used.length).toBe(bodies.length);
      expect(reconcile(root)).toMatchObject({ exit: 0, out: { already_used: bodies.length } });
    });
  });
});

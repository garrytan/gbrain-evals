import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_SCOPE,
  commitQueueDrain,
  defaultAuthPolicy,
  discoverTerminalReceiptPaths,
  parseRepoStudyArtifact,
  reconcileNightlyMissingResults,
  runAdapterOnStudy,
  runWeeklyCrossSuiteSynthesis,
} from '../adapter.ts';
import { main as cliMain } from '../cli.ts';
import { GBRAIN_EVALS_ADAPTER_VERSION } from '../contract.ts';
import { GBrainFeatureFindingCoordinator } from '../coordinator.ts';
import { enqueuePostResultHook, withFileLock, type PostResultHookInput } from '../../receipt.ts';

type Json = Record<string, unknown>;
type State = GBrainFeatureFindingCoordinator;
const HERE = import.meta.dir;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const CLEAN = 'committed_true_zero';
const UNKNOWN = 'unknown_trace_preserved_prior_support';

function withRepo<T>(fn: (tmp: string) => T): T {
  const tmp = mkdtempSync(join(tmpdir(), 'ff-reconcile-'));
  const cleanUp = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const out = fn(tmp);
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
const night = (over: Json = {}): Json => ({
  schema: 'nightly-night/1', night: '2026-12-20', tier: 'nightly', ref: 'master', sha: '1234567890abcdef', version: '1.0.0.0', attempts: 1,
  finished_at: '2026-12-20T03:00:00.000Z', exit: null, suites: [{ id: 'writers', items: 2, status: 'ran' }], ...over,
});
const outcome = (item: string, over: Json = {}): Json => ({
  schema: 'nightly-outcome/1', suite: 'writers', item, reader: null, trial: 1, pass: true, score: null, stop: 'ok', harness: null, ...over,
});

function enqueue(tmp: string, path: string, extra: Partial<PostResultHookInput> = {}) {
  return enqueuePostResultHook({ receiptPath: path, category: 'cat', runStatus: 'completed', sourceHook: 'receipt', repoRoot: tmp, ...extra });
}

function reconcile(tmp: string, ...argv: string[]) {
  const printed: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...a: unknown[]) => void printed.push(a.join(' '));
  let exit: number;
  try {
    exit = cliMain(['nightly-reconcile', '--repo-root', tmp, ...argv]);
  } finally {
    Object.assign(console, { log, error });
  }
  const text = printed.join('\n');
  const out = text.startsWith('{') ? JSON.parse(text) : null;
  return { exit, text, out, statuses: (out?.results ?? []).map((r: { status: string }) => r.status) as string[] };
}

const home = (tmp: string) => join(tmp, 'eval/reports/.feature-finding');
const queueOf = (tmp: string) => join(home(tmp), 'pending-queue.jsonl');
const queued = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const stateOf = (tmp: string) => GBrainFeatureFindingCoordinator.loadFromFile(join(home(tmp), 'state.json'));
/** Gives every queued result to another scope, as its queue entry or, once handled, as the claim in the saved state. */
const queueForOtherScope = (tmp: string) => put(queueOf(tmp), readFileSync(queueOf(tmp), 'utf8').replaceAll(`"scope":"${DEFAULT_SCOPE}"`, '"scope":"other-scope"'));
function handleForOtherScope(tmp: string): void {
  const file = join(home(tmp), 'state.json');
  expect(reconcile(tmp, '--reports-dir', 'nothing-here').out.newly_reconciled).toBeGreaterThan(0);
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll(DEFAULT_SCOPE, 'other-scope'));
}
const analyze = (tmp: string, studyPath: string, coordinator: State = new GBrainFeatureFindingCoordinator()) =>
  runAdapterOnStudy({ studyPath, coordinator, repoRoot: tmp });

describe('feature-finding reconcile', () => {
  beforeAll(() => { process.env.EVAL_FEATURE_FINDING_DISABLED = ''; });
  afterAll(() => { process.env.EVAL_FEATURE_FINDING_DISABLED = '1'; });

  test('a run is clean only when it says so: unknown rows, missing rows and unexplained failures are unknown', () => {
    withRepo((tmp) => {
      const receipts: Array<[string, Json, string]> = [
        ['every row passed', receipt(), CLEAN],
        ['a row format nobody knows', receipt({ data: { rows: [{ id: 'a', recall: 0.2 }] } }), UNKNOWN],
        ['one unknown row among passing ones', receipt({ data: { rows: [{ id: 'a', pass: true }, { id: 'b', grade: 'D' }] } }), UNKNOWN],
        ['a failed verdict no row explains', receipt({ verdict: 'fail' }), UNKNOWN],
        ['a verdict that is not a pass', receipt({ verdict: 'partial' }), UNKNOWN],
        ['no verdict', receipt({ verdict: undefined }), UNKNOWN],
        ['a failed run whose only failing row is another system\'s', receipt({ verdict: 'fail', data: { rows: [{ id: 'a', arm: 'gbrain', pass: true }, { id: 'a', arm: 'control', pass: false }] } }), UNKNOWN],
        ['an error that names no row', receipt({ errors: [{ message: 'boom' }] }), UNKNOWN],
        ['an error that is only text', receipt({ errors: ['boom'] }), UNKNOWN],
        ['a planned trial with no row', receipt({ n_total: 2 }), UNKNOWN],
        ['a pass that lists findings of its own', receipt({ data: { ...passing, findings: [{ id: 'f', classification: 'bug' }] } }), UNKNOWN],
      ];
      for (const [name, body, status] of receipts) {
        put(join(tmp, 'eval/reports/cat/receipt.json'), body);
        expect([name, analyze(tmp, 'eval/reports/cat/receipt.json').status]).toEqual([name, status]);
      }

      const nights: Array<[string, Json, Json[], string]> = [
        ['every planned item passed', night(), [outcome('1'), outcome('2')], CLEAN],
        ['an item with no row', night(), [outcome('1')], UNKNOWN],
        ['a reader with no rows', night({ suites: [{ id: 'writers', items: 1, k: 1, readers: ['r1', 'r2'], status: 'ran' }] }), [outcome('1', { reader: 'r1' })], UNKNOWN],
        ['a reader with no rows, hidden by an extra trial', night({ suites: [{ id: 'writers', items: 1, k: 1, readers: ['r1', 'r2'], status: 'ran' }] }), [1, 2].map((trial) => outcome('1', { reader: 'r1', trial })), UNKNOWN],
        ['a trial with no row', night({ suites: [{ id: 'writers', items: 1, k: 2, readers: [null], status: 'ran' }] }), [outcome('1')], UNKNOWN],
        ['every reader and trial passed', night({ suites: [{ id: 'writers', items: 1, k: 2, readers: ['r1', 'r2'], status: 'ran' }] }), ['r1', 'r2'].flatMap((reader) => [1, 2].map((trial) => outcome('1', { reader, trial }))), CLEAN],
        ['a suite with no rows', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }, { id: 'smokes', items: 7, status: 'ran' }] }), [outcome('1')], UNKNOWN],
        ['a row with no result', night(), [outcome('1'), outcome('2', { pass: undefined })], UNKNOWN],
        ['rows of its own', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1', { night: '2026-12-20', sha: '1234567890abcdef', suite_digest: 'd1' })], CLEAN],
        ['a row from another night', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }] }), [outcome('1', { night: '2026-12-19' })], UNKNOWN],
        ['a row from another build', night({ suites: [{ id: 'writers', items: 1, status: 'ran' }] }), [outcome('1', { sha: '0000000000000000' })], UNKNOWN],
        ['a row from another version of the suite', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1', { suite_digest: 'd2' })], UNKNOWN],
        ['a row that names no version of the suite', night({ suites: [{ id: 'writers', items: 1, digest: 'd1', status: 'ran' }] }), [outcome('1')], UNKNOWN],
        ['a night that ended with harness errors', night({ exit: 'NIGHTLY_HARNESS' }), [outcome('1'), outcome('2')], UNKNOWN],
      ];
      for (const [name, manifest, rows, status] of nights) {
        put(join(tmp, 'eval/reports/n/night.json'), manifest);
        put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines(rows));
        expect([name, analyze(tmp, 'eval/reports/n/night.json').status]).toEqual([name, status]);
      }
      // One unreadable line does not hide the suite that produced nothing.
      put(join(tmp, 'eval/reports/n/night.json'), night({ suites: [{ id: 'writers', items: 3, status: 'error' }] }));
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), '{broken\n');
      expect(analyze(tmp, 'eval/reports/n/night.json').record!.coverage).toMatchObject({ missing_evidence: 4, stopped_or_censored: true });
    });
  });

  test('a copied week counts as clean only with exactly the record files it settled', () => {
    withRepo((tmp) => {
      const week = join(tmp, 'eval/reports/weekly/w1');
      const files = Object.fromEntries(['c1', 'c2'].flatMap((c) => [
        [`cells/${c}/answers.ndjson`, lines([{ answer_id: `${c}-a`, question_id: 'q', reader: 'r', system: 'gbrain', outcome: 'scored', stop_reason: 'submitted' }])],
        [`cells/${c}/judgments.ndjson`, lines([{ answer_id: `${c}-a`, view: 'gating', judge_replicate: 0, outcome: 'scored', score: 1 }])],
      ]));
      for (const [file, text] of Object.entries(files)) put(join(week, file), text);
      put(join(week, 'settled.json'), {
        schema: 'gbrain-evals/weekly-line-settled/v1', run_id: 'wl-1', week: '2026-W52', no_point: null, gbrain: { release: '0.60', commit: '1234567' },
        worlds: ['w'], steps: { cells: 2, rereads: 0, judgments: 2, harness_failures: 0 },
        records: Object.entries(files).map(([file, text]) => ({ file, sha256: sha(text) })),
      });
      const status = () => analyze(tmp, 'eval/reports/weekly/w1/settled.json').status;
      expect(status()).toBe(CLEAN);
      renameSync(join(week, 'cells/c2'), join(tmp, 'c2-away'));
      expect(status()).toBe(UNKNOWN);
      renameSync(join(tmp, 'c2-away'), join(week, 'cells/c2'));
      put(join(week, 'cells/c2/answers.ndjson'), files['cells/c2/answers.ndjson']!.replace('submitted', 'answered'));
      expect(status()).toBe(UNKNOWN);
    });
  });

  test('a queue and result copied from a nightly\'s machine reconcile only when taken over, and the night is neither clean nor cut short', () => {
    withRepo((tmp) => {
      // An invented night: one harness error, results kept only as .gz, paths from a machine that is gone.
      const suites = [{ id: 'writers', items: 6, status: 'ran' }, { id: 'smokes', items: 5, status: 'ran' }];
      const rows = [
        ...Array.from({ length: 11 }, (_, i) => outcome(`w${i}`)),
        outcome('w11', { pass: false, stop: 'harness_error', harness: { error: 'connection closed' } }),
        ...Array.from({ length: 5 }, (_, i) => outcome(`s${i}`, { suite: 'smokes' })),
      ];
      const manifest = JSON.stringify(night({ exit: 'NIGHTLY_HARNESS', suites }), null, 2) + '\n';
      const copy = join(tmp, 'drive/2026-12-20/master');
      const repo = join(tmp, 'repo');
      put(join(copy, 'night.json'), manifest);
      writeFileSync(join(copy, 'outcomes.jsonl.gz'), gzipSync(lines(rows)));
      const digest = sha(manifest);
      const line = JSON.stringify({
        envelope: {
          contract_version: '1.0.0', suite: 'gbrain-evals', scope: DEFAULT_SCOPE, run_id: 'nightly-2026-12-20-nightly-master-12345678',
          authoritative_revision: 'attempt-1', trigger_kind: 'early_stop', manifest_digest: digest, evidence_digest: sha(`${manifest}\n${lines(rows)}`),
          verdict_digest: digest, producer_id: 'gbrain-evals-nightly', enqueued_at_utc: '2026-12-20T03:00:00Z', retention_expires_at_utc: '2999-12-29T03:00:00Z', is_discovery_output: false,
        },
        study_rel_path: 'vout/nights/2026-12-20/master/night.json', queued_by: 'nightly', enqueued_at_utc: '2026-12-20T03:00:00Z',
      });
      const withCheckout = JSON.stringify({ ...JSON.parse(line), checkout: '0123456789abcdef' });
      for (const [i, entry] of [line, withCheckout].entries()) {
        const root = `${repo}${i}`;
        mkdirSync(root);
        const queueFile = put(join(copy, 'feature-finding/pending-queue.jsonl'), `${entry}\n`);
        const argv = ['--reports-dir', copy, '--queue-file', queueFile];

        // Without its result file it stays queued, and the run says so with exit 1.
        const lost = reconcile(root, '--reports-dir', join(tmp, 'elsewhere'), '--queue-file', queueFile, '--take-over-queue');
        expect(lost).toMatchObject({ exit: 1, statuses: ['error:evidence_not_found'] });
        expect(readFileSync(queueFile, 'utf8')).toBe(`${entry}\n`);

        const taken = reconcile(root, ...argv, '--take-over-queue');
        expect(taken).toMatchObject({ exit: 0, statuses: [UNKNOWN], out: { newly_reconciled: 1, queue_drained: 1 } });
        expect(taken.out.results[0].path).toBe('night.json');
        expect(taken.out.results[0].why.join('\n')).toContain('missing_evidence: 1/17');
        expect([...stateOf(root).claims.values()].map((c) => [c.run_id, c.evidence_digest, c.enqueued_at_utc])).toEqual([
          ['nightly-2026-12-20-nightly-master-12345678', sha(`${manifest}\n${lines(rows)}`), '2026-12-20T03:00:00Z'],
        ]);
        expect(readFileSync(queueFile, 'utf8')).toBe('');
        expect(reconcile(root, ...argv, '--take-over-queue')).toMatchObject({ exit: 0, statuses: ['already_claimed'] });

        // Unasked, another machine's entry is left alone and named.
        put(queueFile, `${entry}\n`);
        expect(reconcile(root, ...argv).statuses).toContain('skipped:queued_by_another_checkout');
        expect(readFileSync(queueFile, 'utf8')).toBe(`${entry}\n`);
      }
      const direct = runAdapterOnStudy({ studyPath: 'night.json', repoRoot: copy, coordinator: new GBrainFeatureFindingCoordinator() });
      expect(direct.envelope!.trigger_kind).toBe('durable_completion');
      expect(direct.record!.coverage).toMatchObject({ eligible_trials: 17, inspected_traces: 16, missing_evidence: 1, status: 'partial_unknown' });
    });
  });

  test('forgetting --take-over-queue, or copying a night in parts, does not lose the queued night', () => {
    withRepo((tmp) => {
      const [machine, copy, repo] = [join(tmp, 'machine'), join(tmp, 'copy'), join(tmp, 'repo')];
      const rows = lines([outcome('1'), outcome('2', { pass: false, retrieved: 'all', delivered: 'partial' })]);
      const result = put(join(machine, 'eval/reports/n/night.json'), night());
      put(join(machine, 'eval/reports/n/outcomes.jsonl'), rows);
      expect(enqueue(machine, result).reason).toBe('enqueued');
      const queueFile = put(join(copy, 'pending-queue.jsonl'), readFileSync(queueOf(machine), 'utf8'));
      mkdirSync(repo);
      const run = (...argv: string[]) => reconcile(repo, '--reports-dir', join(copy, 'n'), '--queue-file', queueFile, ...argv);

      put(join(copy, 'n/night.json'), night());
      expect(run('--take-over-queue')).toMatchObject({ exit: 1, statuses: ['error:evidence_not_found', 'skipped:waiting_for_its_queue_entry'] });
      put(join(copy, 'n/outcomes.jsonl'), rows);
      expect(run()).toMatchObject({ exit: 0, statuses: ['skipped:queued_by_another_checkout', 'skipped:waiting_for_its_queue_entry'] });
      expect([stateOf(repo).claims.size, queued(queueFile).length]).toEqual([0, 1]);

      expect(run('--take-over-queue')).toMatchObject({ exit: 0, statuses: ['committed'], out: { queue_drained: 1 } });
      expect(stateOf(repo).outbox.map((o) => o.audience)).toEqual(['eval-maintainers']);
      expect(stateOf(repo).quarantine).toEqual([]);
    });
  });

  test('an attempt replaced before reconcile is reported as superseded, and the newer one is analyzed', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/n/night.json'), night());
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines([outcome('1'), outcome('2')]));
      enqueue(tmp, path);
      put(path, night({ attempts: 2 }));
      expect(reconcile(tmp).statuses).toEqual(['superseded_before_analysis', CLEAN]);
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
    });
  });

  test('a queue entry cannot rename a result that names its own run, and one from an unknown producer does nothing', () => {
    withRepo((tmp) => {
      const failed = put(join(tmp, 'eval/reports/one/receipt.json'), receipt({ run_id: 'run-1', revision: 'rev-0001', verdict: 'fail', data: leaking }));
      enqueue(tmp, failed);
      expect(reconcile(tmp).statuses).toEqual(['committed']);
      enqueue(tmp, put(join(tmp, 'eval/reports/two/receipt.json'), receipt({ run_id: 'run-2', revision: 'rev-0001' })));
      const [entry] = queued(queueOf(tmp));
      const renamed = { ...entry, envelope: { ...entry.envelope, run_id: 'run-1', authoritative_revision: 'rev-0002' } };
      put(queueOf(tmp), lines([{ ...renamed, envelope: { ...renamed.envelope, producer_id: 'someone-else' } }]));
      const before = readFileSync(join(home(tmp), 'state.json'), 'utf8');
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['error:invalid_queue_entry'], out: { queue_drained: 0 } });
      expect(readFileSync(join(home(tmp), 'state.json'), 'utf8')).toBe(before);
      put(queueOf(tmp), lines([renamed]));
      reconcile(tmp);
      expect([...stateOf(tmp).claims.values()].map((c) => [c.run_id, c.authoritative_revision])).toEqual([['run-1', 'rev-0001'], ['run-2', 'rev-0001']]);
      expect([...stateOf(tmp).findings.values()].map((f) => f.support_count)).toEqual([1]);
    });
  });

  test('two runs that do not name themselves and have equal bytes are two runs, and one that moved is still one', () => {
    withRepo((tmp) => {
      const nameless = receipt({ verdict: 'fail', data: leaking });
      for (const dir of ['a', 'b']) enqueue(tmp, put(join(tmp, 'eval/reports', dir, 'receipt.json'), nameless));
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['committed', 'committed'], out: { queue_drained: 2 } });
      const support = () => [stateOf(tmp).claims.size, [...stateOf(tmp).findings.values()].map((f) => f.support_count)];
      expect(support()).toEqual([2, [2]]);
      renameSync(join(tmp, 'eval/reports/b'), join(tmp, 'eval/reports/moved'));
      expect(reconcile(tmp).statuses).toEqual(['already_claimed', 'already_claimed']);
      expect(support()).toEqual([2, [2]]);
    });
  });

  test('the bytes that were queued are analyzed even when they moved and a rewritten result took their place', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/a/receipt.json'), receipt({ run_id: 'run-1', verdict: 'fail', data: leaking }));
      enqueue(tmp, path);
      mkdirSync(join(tmp, 'eval/reports/z'));
      renameSync(path, join(tmp, 'eval/reports/z/receipt.json'));
      put(path, receipt({ run_id: 'run-1' }));
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['committed', 'failed:conflicting_evidence_digest'], out: { queue_drained: 1 } });
      expect(stateOf(tmp).findings.size).toBe(1);
    });
  });

  test('when a moved result and its replacement are both queued, the first one queued is analyzed, and counted once', () => {
    for (const queueSecond of [true, false]) {
      for (const run of [{ run_id: 'run-1' }, {}]) {
        withRepo((tmp) => {
          const path = put(join(tmp, 'eval/reports/a/receipt.json'), receipt({ ...run, verdict: 'fail', data: leaking }));
          enqueue(tmp, path);
          mkdirSync(join(tmp, 'eval/reports/z'));
          renameSync(path, join(tmp, 'eval/reports/z/receipt.json'));
          put(path, receipt(run));
          if (queueSecond) enqueue(tmp, path);
          expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['committed', 'failed:conflicting_evidence_digest'] });
          reconcile(tmp);
          reconcile(tmp);
          expect([...stateOf(tmp).findings.values()].map((f) => [f.state, f.support_count])).toEqual([['active', 1]]);
        });
      }
    }
  });

  test('whatever happened to its source, no command delivers or keeps a finding for a reader the source no longer allows', () => {
    const git = (tmp: string, ...args: string[]) => execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
    const published = receipt({ run_id: 'run-1', verdict: 'fail', data: leaking });
    const changes: Array<[string, Json, (path: string) => void]> = [
      ['a redacted copy was added', published, (path) => void put(path.replace('receipt.json', 'receipt-public.json'), { ...published, redacted: true })],
      ['its label was changed', { ...published, audience_scopes: ['gbrain-evals-leads'] }, (path) => void put(path, { ...published, audience_scopes: ['eval-maintainers'] })],
      ['its label is not known', { ...published, audience_scopes: ['gbrain-evals-leads'] }, (path) => void put(path, { ...published, audience_scopes: ['someone'] })],
      ['it was edited and not committed', published, (path) => void put(path, { ...published, note: 'edited' })],
      ['it is gone', published, unlinkSync],
    ];
    const commands: Array<[string, (tmp: string) => void]> = [
      ['reconcile reading it', (tmp) => void reconcile(tmp, '--reports-dir', 'docs/benchmarks')],
      ['reconcile not reading it', (tmp) => void reconcile(tmp)],
      ['analyze of another result', (tmp) => void cliMain(['analyze', '--repo-root', tmp, '--study', 'eval/reports/other/receipt.json'])],
    ];
    const { log } = console;
    for (const [change, body, apply] of changes) {
      for (const [command, run] of commands) {
        withRepo((tmp) => {
          const path = put(join(tmp, 'docs/benchmarks/e/receipt.json'), body);
          put(join(tmp, 'eval/reports/other/receipt.json'), receipt({ run_id: 'other' }));
          git(tmp, 'init', '-q');
          git(tmp, 'add', '-A');
          git(tmp, 'commit', '-qm', 'publish');
          process.env.EVAL_FEATURE_FINDING_ROLLBACK = '1';
          console.log = () => {};
          try {
            reconcile(tmp, '--reports-dir', 'docs/benchmarks');
            delete process.env.EVAL_FEATURE_FINDING_ROLLBACK;
            expect(stateOf(tmp).outbox.some((o) => o.audience === 'gbrain-evals-leads')).toBe(true);
            apply(path);
            run(tmp);
          } finally {
            delete process.env.EVAL_FEATURE_FINDING_ROLLBACK;
            console.log = log;
          }
          const state = stateOf(tmp);
          const got = [...state.consumerState].filter(([key]) => key.startsWith('gbrain-evals-leads')).map(([, d]) => d.kind);
          expect([change, command, got]).toEqual([change, command, ['content_free_revocation']]);
          expect([...state.findings.values()].flatMap((f) => f.audiences)).not.toContain('gbrain-evals-leads');
        });
      }
    }
  });

  test('a finding from a queued night in another folder stays with maintainers on every later run', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'nights/n/night.json'), night());
      put(join(tmp, 'nights/n/outcomes.jsonl'), lines(['1', '2'].map((item) => outcome(item, { pass: false, retrieved: 'all', delivered: 'partial' }))));
      enqueue(tmp, path, { sourceHook: 'nightly', queueDir: home(tmp) });
      const audiences = () => [...stateOf(tmp).findings.values()].flatMap((f) => f.audiences);
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['committed'], out: { queue_drained: 1 } });
      expect(audiences()).toEqual(['eval-maintainers']);
      reconcile(tmp);
      reconcile(tmp, '--reports-dir', 'nights');
      expect(audiences()).toEqual(['eval-maintainers']);
      expect([...stateOf(tmp).consumerState.values()].map((d) => d.kind)).toEqual(['upsert']);
    });
  });

  test('a study whose files were edited after publication is no longer delivered to leads', () => {
    withRepo((tmp) => {
      const dir = join(tmp, 'docs/benchmarks/study');
      cpSync(join(HERE, '../../../../docs/benchmarks/2026-12-09-locomo10-date-repack-v060829'), dir, { recursive: true });
      const git = (...a: string[]) => execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
      git('init', '-q');
      git('add', '-A');
      git('commit', '-qm', 'publish');
      const kindFor = (audience: string, edit: () => void) => {
        const coordinator = new GBrainFeatureFindingCoordinator();
        process.env.EVAL_FEATURE_FINDING_ROLLBACK = '1';
        try {
          analyze(tmp, 'docs/benchmarks/study', coordinator);
        } finally {
          delete process.env.EVAL_FEATURE_FINDING_ROLLBACK;
        }
        mkdirSync(home(tmp), { recursive: true });
        coordinator.saveToFile(join(home(tmp), 'state.json'));
        edit();
        reconcile(tmp);
        return [...stateOf(tmp).consumerState].filter(([k]) => k.startsWith(audience)).map(([, d]) => d.kind);
      };
      expect(kindFor('gbrain-evals-leads', () => {})).toEqual(['upsert']);
      const records = join(dir, 'records/retrievals.jsonl');
      expect(kindFor('gbrain-evals-leads', () => writeFileSync(records, `${readFileSync(records, 'utf8')}\n`))).not.toContain('upsert');
      git('checkout', '-q', '--', '.');
      expect(kindFor('gbrain-evals-leads', () => unlinkSync(records))).not.toContain('upsert');

      // The report's own label still decides when another file of the study is gone.
      const report = join(dir, 'report.json');
      for (const label of ['gbrain-evals-leads', 'unknown-reader']) {
        git('checkout', '-q', '--', '.');
        expect(kindFor('eval-maintainers', () => {
          writeFileSync(report, JSON.stringify({ ...JSON.parse(readFileSync(report, 'utf8')), audience_scopes: [label] }));
          unlinkSync(records);
        })).not.toContain('upsert');
      }
    });
  });

  test('a night run with --fake is never evidence: not queued, not clean, no finding, and it withdraws nothing', () => {
    withRepo((tmp) => {
      const nightAt = (dir: string, over: Json, rows: Json[]) => {
        put(join(tmp, 'eval/reports', dir, 'outcomes.jsonl'), lines(rows));
        return put(join(tmp, 'eval/reports', dir, 'night.json'), night(over));
      };
      const lost = ['1', '2'].map((item) => outcome(item, { pass: false, retrieved: 'all', delivered: 'partial' }));
      const states = () => [...stateOf(tmp).findings.values()].map((f) => [f.state, f.support_count]);
      const fake = nightAt('fake', { fake: true }, lost);
      expect(enqueue(tmp, fake, { sourceHook: 'nightly' })).toMatchObject({ enqueued: false, reason: 'fake_night' });
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: [], out: { not_scanned: [{ path: 'eval/reports/fake/night.json', reason: 'fake_night' }] } });
      expect(states()).toEqual([]);
      expect(() => analyze(tmp, 'eval/reports/fake/night.json')).toThrow('fake_night');

      nightAt('real', { fake: false }, lost);
      reconcile(tmp);
      nightAt('fake', { fake: true, attempts: 2 }, [outcome('1'), outcome('2')]);
      expect(reconcile(tmp).statuses).toEqual(['already_claimed']);
      expect(states()).toEqual([['active', 1]]);
    });
  });

  test('a night missing one row still says why its other rows failed', () => {
    withRepo((tmp) => {
      const arm = 'writers@master';
      put(join(tmp, 'eval/reports/n/night.json'), night({ suites: [{ id: 'writers', items: 3, status: 'ran' }] }));
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines([outcome('1', { arm, pass: false }), outcome('2', { arm })]));
      const [result] = reconcile(tmp).out.results;
      expect(result.status).toBe(UNKNOWN);
      expect(result.why.map((w: string) => w.split(':')[0])).toEqual(['missing_evidence', 'unexplained_failures']);
    });
  });

  test('when only the first of two queued versions was copied, its failure is recorded and the second stays queued', () => {
    for (const [first, second] of [[{}, {}], [{ revision: 'rev-0001' }, { revision: 'rev-0002' }], [{}, { run_id: 'run-2' }]] as Json[][]) {
      withRepo((tmp) => {
        const path = join(tmp, 'eval/reports/cat/receipt.json');
        enqueue(tmp, put(path, receipt({ run_id: 'run-1', verdict: 'fail', data: leaking, ...first })), { nowUtc: '2099-12-22T10:00:00Z' });
        const copied = readFileSync(path, 'utf8');
        enqueue(tmp, put(path, receipt({ run_id: 'run-1', note: 'second', ...second })), { nowUtc: '2099-12-22T11:00:00Z' });
        put(path, copied);
        for (const drained of [1, 0]) {
          expect(reconcile(tmp)).toMatchObject({ exit: 1, out: { queue_drained: drained } });
          expect([...stateOf(tmp).findings.values()].map((f) => [f.state, f.support_count])).toEqual([['active', 1]]);
          expect(queued(queueOf(tmp)).map((e) => e.envelope.enqueued_at_utc)).toEqual(['2099-12-22T11:00:00Z']);
        }
      });
    }
  });

  test('another suite\'s queue entry stops the run and is left alone', () => {
    withRepo((tmp) => {
      enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', verdict: 'fail', data: leaking })));
      const [entry] = queued(queueOf(tmp));
      const theirs = lines([{ ...entry, envelope: { ...entry.envelope, suite: 'gstack-evals', producer_id: 'gstack-evals-runner' } }]);
      put(queueOf(tmp), theirs);
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['error:queued_for_another_suite'], out: { stopped: true, queue_drained: 0 } });
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe(theirs);
      expect(stateOf(tmp).claims.size).toBe(0);
    });
  });

  test('a result handled for another scope stays there after it is rewritten', () => {
    withRepo((tmp) => {
      const body = receipt({ run_id: 'run-1', verdict: 'fail', data: leaking });
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), body);
      enqueue(tmp, path);
      handleForOtherScope(tmp);
      put(path, JSON.stringify(body, null, 2));
      const after = reconcile(tmp);
      expect(after).toMatchObject({ exit: 1, statuses: ['error:handled_for_another_scope'], out: { stopped: true } });
      expect(after.text).not.toContain('eval/reports/cat');
      expect([...stateOf(tmp).findings.values()].map((f) => f.scope)).toEqual(['other-scope']);
    });
  });

  test('weekly-synthesis prints nothing for a reader the source no longer allows', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', verdict: 'fail', data: leaking, audience_scopes: ['gbrain-evals-leads'] }));
      const coordinator = new GBrainFeatureFindingCoordinator();
      const own = analyze(tmp, 'eval/reports/cat/receipt.json', coordinator);
      const envelope = { ...own.envelope!, suite: 'gstack-evals' as const, producer_id: 'gstack-evals-runner' };
      runWeeklyCrossSuiteSynthesis({
        coordinator, scope: DEFAULT_SCOPE, requiredCommonAudience: 'gbrain-evals-leads', auth: defaultAuthPolicy(),
        peerClearedContributions: [{ envelope, contributions: own.record!.findings.map((f) => ({ ...f, suite: envelope.suite })), nowUtc: '2026-12-22T00:00:00Z' }],
      });
      const file = join(tmp, 'eval/reports/.feature-finding/state.json');
      mkdirSync(dirname(file), { recursive: true });
      coordinator.saveToFile(file);
      const printed = () => {
        const { log } = console;
        const said: string[] = [];
        console.log = (text: string) => void said.push(text);
        try {
          cliMain(['weekly-synthesis', '--repo-root', tmp, '--audience', 'gbrain-evals-leads']);
        } finally {
          console.log = log;
        }
        return (JSON.parse(said.join('')) as { recurring_mechanisms: unknown[] }).recurring_mechanisms.length;
      };
      expect(printed()).toBe(1);
      put(path, receipt({ run_id: 'run-1', verdict: 'fail', data: leaking, audience_scopes: ['eval-maintainers'] }));
      expect(printed()).toBe(0);
    });
  });

  test('a partial copy of a night queued for another scope stays that scope\'s', () => {
    withRepo((tmp) => {
      const rows = [outcome('1', { pass: false, retrieved: 'all', delivered: 'partial' }), outcome('2')];
      const path = put(join(tmp, 'eval/reports/n/night.json'), night());
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines(rows));
      enqueue(tmp, path);
      const [entry] = queued(queueOf(tmp));
      const foreign = put(join(tmp, 'copied/pending-queue.jsonl'), lines([{ ...entry, checkout: '0123456789abcdef', envelope: { ...entry.envelope, scope: 'other-scope' } }]));
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines(rows.slice(0, 1)));
      const run = reconcile(tmp, '--queue-file', foreign, '--state-file', join(tmp, 'copied/state.json'));
      expect(run).toMatchObject({ exit: 1, statuses: ['error:queued_for_another_scope'], out: { stopped: true } });
    });
  });

  test('a delivery still pending goes only to who may read its source now', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'docs/benchmarks/e/receipt.json'), receipt({ verdict: 'fail', data: leaking }));
      for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'publish']]) execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
      process.env.EVAL_FEATURE_FINDING_ROLLBACK = '1';
      try {
        reconcile(tmp, '--reports-dir', 'docs/benchmarks');
      } finally {
        delete process.env.EVAL_FEATURE_FINDING_ROLLBACK;
      }
      expect(stateOf(tmp).outbox.map((o) => o.audience).sort()).toEqual(['eval-maintainers', 'gbrain-evals-leads']);
      put(path.replace('receipt.json', 'receipt-public.json'), receipt({ verdict: 'fail', data: leaking, redacted: true }));
      reconcile(tmp, '--reports-dir', 'docs/benchmarks');
      const delivered = [...stateOf(tmp).consumerState].map(([key, d]) => [key.split('::')[0], d.kind]).sort();
      expect(delivered).toEqual([['eval-maintainers', 'upsert'], ['gbrain-evals-leads', 'content_free_revocation']]);
    });
  });

  test('a producer revoked for every suite is refused even when this suite still lists it', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' }));
      const producer = enqueue(tmp, path).envelope!.producer_id;
      const auth = defaultAuthPolicy('gbrain-evals-internal');
      auth.allowedProducers = new Set([...auth.allowedProducers].filter((p) => p !== producer));
      const out = reconcileNightlyMissingResults({ manifestPaths: [], coordinator: new GBrainFeatureFindingCoordinator(), repoRoot: tmp, queueFile: queueOf(tmp), auth, deferQueueCommit: true });
      expect(out).toMatchObject({ failed: 1, queue_drained: 0, results: [{ status: 'error:invalid_queue_entry' }] });
      expect(out.drained_entries).toEqual([]);
    });
  });

  test('an entry whose analysis failed is not dropped when its result file then disappears', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' }));
      enqueue(tmp, path);
      const spy = spyOn(GBrainFeatureFindingCoordinator.prototype, 'commitAnalysis').mockReturnValue({ ok: false, status: 'rejected', reason: 'refused' });
      try {
        expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['failed:refused'], out: { queue_drained: 0 } });
      } finally {
        spy.mockRestore();
      }
      unlinkSync(path);
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['error:evidence_not_found'], out: { queue_drained: 0 } });
      expect(queued(queueOf(tmp)).length).toBe(1);
      put(path, receipt({ run_id: 'run-1', verdict: 'fail', data: leaking }));
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['gap:evidence_rewritten_before_analysis', 'failed:conflicting_evidence_digest'], out: { queue_drained: 1 } });
    });
  });

  test('attempts are analyzed in order whatever their folders are called, and an inconclusive later one hides no finding', () => {
    const attempt = (tmp: string, dir: string, n: number, over: Json = {}) => {
      put(join(tmp, 'eval/reports', dir, 'outcomes.jsonl'), lines([outcome('1', over), outcome('2')]));
      return put(join(tmp, 'eval/reports', dir, 'night.json'), night({ attempts: n }));
    };
    const failing = { pass: false, retrieved: 'all', delivered: 'partial' };
    for (const [first, second] of [['a', 'b'], ['b', 'a']] as const) {
      withRepo((tmp) => {
        attempt(tmp, first, 1, failing);
        // Attempt 2 was queued before reconcile found attempt 1, and proves nothing.
        enqueue(tmp, attempt(tmp, second, 2, { pass: undefined }), { nowUtc: '2026-12-22T01:00:00Z' });
        expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['committed', UNKNOWN], out: { queue_drained: 1 } });
        expect([...stateOf(tmp).findings.values()].map((f) => f.support_count)).toEqual([1]);
      });
    }
    // Found only after the inconclusive one was recorded, it is a gap on record, never a silent pass.
    withRepo((tmp) => {
      attempt(tmp, 'a', 2, { pass: undefined });
      expect(reconcile(tmp).statuses).toEqual([UNKNOWN]);
      enqueue(tmp, attempt(tmp, 'b', 1, failing));
      expect(reconcile(tmp).statuses).toEqual(['gap:found_after_a_later_attempt', 'already_claimed']);
      expect(stateOf(tmp).localGaps.map((g) => g.reason.split(':')[0])).toEqual(['found_after_a_later_attempt']);
    });
  });

  test('the results are still printed when the queue cannot be updated after the state is saved', () => {
    withRepo((tmp) => {
      enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' })));
      const save = GBrainFeatureFindingCoordinator.prototype.saveToFile;
      const spy = spyOn(GBrainFeatureFindingCoordinator.prototype, 'saveToFile').mockImplementation(function (this: State, file: string) {
        save.call(this, file);
        rmSync(queueOf(tmp));
        symlinkSync('elsewhere', queueOf(tmp));
      });
      try {
        const run = reconcile(tmp);
        expect(run).toMatchObject({ exit: 1, out: { newly_reconciled: 1, failed: 1, queue_drained: 0 } });
        expect(run.statuses[0]).toBe(CLEAN);
        expect(run.statuses[1]).toStartWith('error:queue_not_updated:');
      } finally {
        spy.mockRestore();
      }
      expect(stateOf(tmp).claims.size).toBe(1);
    });
  });

  test('an older attempt found on disk after a newer one is recorded as a gap and fails no run', () => {
    withRepo((tmp) => {
      const attempt = (n: number, dir: string) => {
        put(join(tmp, 'eval/reports', dir, 'outcomes.jsonl'), lines([outcome('1'), outcome('2')]));
        return put(join(tmp, 'eval/reports', dir, 'night.json'), night({ attempts: n }));
      };
      attempt(2, 'z-second');
      expect(reconcile(tmp).statuses).toEqual([CLEAN]);
      enqueue(tmp, attempt(1, 'first'));
      for (const drained of [1, 0]) {
        expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['gap:found_after_a_later_attempt', 'already_claimed'], out: { queue_drained: drained } });
      }
      expect(stateOf(tmp).quarantine).toEqual([]);
    });
  });

  test('a receipt recorded under an older name keeps it, and its public copy is not a second run', () => {
    withRepo((tmp) => {
      const raw = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ started_at: '2026-12-01T00:00:00Z', verdict: 'fail', data: leaking }));
      put(join(tmp, 'eval/reports/cat/receipt-public.json'), receipt({ started_at: '2026-12-01T00:00:00Z', verdict: 'fail', data: leaking, redacted: true }));
      expect(reconcile(tmp).statuses).toEqual(['committed', 'public_copy_skipped']);
      const file = join(home(tmp), 'state.json');
      const [name] = [...stateOf(tmp).claims.values()].map((c) => c.run_id);
      const text = readFileSync(file, 'utf8').replaceAll(name!, 'older-name').replaceAll(GBRAIN_EVALS_ADAPTER_VERSION, 'gbrain-evals-adapter-1.0.0');
      writeFileSync(file, text);
      expect(reconcile(tmp).statuses[1]).toBe('public_copy_skipped');
      expect([...stateOf(tmp).claims.values()].map((c) => c.run_id)).toEqual(['older-name']);
      expect(existsSync(raw)).toBe(true);
    });
  });

  test('two studies with the same rows and different reports are different runs', () => {
    withRepo((tmp) => {
      const study = (name: string, note: string) => {
        put(join(tmp, name, 'report.json'), { experiment_id: name, gbrain_build: { version: '1', commit: '1234567' }, note });
        put(join(tmp, name, 'records/retrievals.jsonl'), lines([{ question_id: 'q', recall_all_10: true }]));
        put(join(tmp, name, 'records/judgments.jsonl'), lines([{ question_id: 'q', category: 'c', arm: 'gbrain', reader: 'r', outcome: 'scored', score: 1 }]));
      };
      const coordinator = new GBrainFeatureFindingCoordinator();
      const statuses = () => reconcileNightlyMissingResults({ manifestPaths: ['one', 'two'], coordinator, repoRoot: tmp }).results.map((r) => r.status);
      study('one', 'a');
      study('two', 'a');
      expect(statuses()).toEqual([CLEAN, CLEAN]);
      expect([...coordinator.claims.values()].map((c) => c.run_id)).toEqual(['one', 'two']);
      expect(statuses()).toEqual(['already_claimed', 'already_claimed']);
      study('two', 'edited');
      expect(statuses()).toEqual(['already_claimed', 'failed:conflicting_verdict_digest']);
    });
  });

  test('a receipt rewritten at any point is reported once as a conflict, and what was queued stays on record', () => {
    const rewritten = receipt({ run_id: 'run-1', verdict: 'fail', data: { rows: [{ id: 'a', pass: false }] } });
    const setUp = (tmp: string) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' }));
      return { path, queuedDigest: enqueue(tmp, path).envelope!.evidence_digest };
    };
    const settle = (tmp: string, queuedDigest: string) => {
      const state = stateOf(tmp);
      expect([...state.claims.values()].map((c) => c.evidence_digest)).toEqual([queuedDigest]);
      expect(state.quarantine.map((q) => [q.reason, q.existing_digest, q.conflicting_digest])).toEqual([['conflicting_evidence_digest', queuedDigest, sha(JSON.stringify(rewritten))]]);
      expect(state.findings.size).toBe(0);
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['conflict_already_reported'] });
      expect(stateOf(tmp).quarantine.length).toBe(1);
    };
    // After it was queued, with and without a second queue entry for the new bytes.
    for (const requeue of [false, true]) {
      withRepo((tmp) => {
        const { path, queuedDigest } = setUp(tmp);
        put(path, rewritten);
        if (requeue) expect(enqueue(tmp, path).enqueued).toBe(true);
        expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['gap:evidence_rewritten_before_analysis', 'failed:conflicting_evidence_digest'] });
        expect(stateOf(tmp).localGaps.map((g) => g.reason)).toEqual([`evidence_rewritten_before_analysis:${queuedDigest}`]);
        settle(tmp, queuedDigest);
        // The queued bytes were never read, so putting them back gets them analyzed.
        put(path, receipt({ run_id: 'run-1' }));
        expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: [CLEAN] });
      });
    }
    // While reconcile runs, after it read the file: the bytes it read are the ones recorded.
    withRepo((tmp) => {
      const { path, queuedDigest } = setUp(tmp);
      const claimRun = GBrainFeatureFindingCoordinator.prototype.claimRun;
      const spy = spyOn(GBrainFeatureFindingCoordinator.prototype, 'claimRun').mockImplementation(function (this: State, ...args) {
        put(path, rewritten);
        return claimRun.apply(this, args);
      });
      try {
        expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: [CLEAN] });
      } finally {
        spy.mockRestore();
      }
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['failed:conflicting_evidence_digest'] });
      settle(tmp, queuedDigest);
    });
    // After it was analyzed.
    withRepo((tmp) => {
      const { path, queuedDigest } = setUp(tmp);
      expect(reconcile(tmp).exit).toBe(0);
      put(path, rewritten);
      expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['failed:conflicting_evidence_digest'] });
      settle(tmp, queuedDigest);
    });
  });

  test('a queued result that moved is found by its bytes, and one that is gone stays queued until it expires', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ data: leaking, verdict: 'fail' }));
      const queuedRun = enqueue(tmp, path).envelope!.run_id;
      const moved = put(join(tmp, 'eval/reports/archive/2026/12/22/cat/receipt.json'), readFileSync(path, 'utf8'));
      unlinkSync(path);
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['committed'], out: { queue_drained: 1 } });
      expect([...stateOf(tmp).claims.values()].map((c) => c.run_id)).toEqual([queuedRun]);
      unlinkSync(moved);

      const gone = put(join(tmp, 'eval/reports/gone/receipt.json'), receipt({ run_id: 'run-gone' }));
      enqueue(tmp, gone);
      unlinkSync(gone);
      for (let i = 0; i < 2; i++) expect(reconcile(tmp)).toMatchObject({ exit: 1, statuses: ['error:evidence_not_found'] });
      const [entry] = queued(queueOf(tmp));
      entry.envelope.retention_expires_at_utc = '2026-01-01T00:00:00Z';
      put(queueOf(tmp), `${JSON.stringify(entry)}\n`);
      expect(reconcile(tmp)).toMatchObject({ exit: 0, statuses: ['gap:evidence_not_found_before_expiry'] });
      expect(stateOf(tmp).localGaps.map((g) => g.reason)).toEqual([`evidence_not_found_before_expiry:${entry.envelope.evidence_digest}`]);
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
    });
  });

  test('a reconcile that runs for longer than 10 minutes keeps its lock, so a second one cannot overwrite its state', async () => {
    await withRepo(async (tmp) => {
      const slow = put(join(tmp, 'eval/reports/slow/receipt.json'), receipt({ run_id: 'run-slow' }));
      enqueue(tmp, slow);
      const [ready, go] = [join(tmp, 'ready'), join(tmp, 'go')];
      const child = Bun.spawn([process.execPath, '-e', `
        const { existsSync, writeFileSync } = require('node:fs');
        const { GBrainFeatureFindingCoordinator: C } = await import(${JSON.stringify(join(HERE, '../coordinator.ts'))});
        const { main } = await import(${JSON.stringify(join(HERE, '../cli.ts'))});
        const save = C.prototype.saveToFile;
        C.prototype.saveToFile = function (file) {
          writeFileSync(${JSON.stringify(ready)}, '');
          while (!existsSync(${JSON.stringify(go)})) Bun.sleepSync(10);
          save.call(this, file);
        };
        process.exit(main(['nightly-reconcile', '--repo-root', ${JSON.stringify(tmp)}]));
      `], { stdout: 'ignore', stderr: 'inherit' });
      try {
        while (!existsSync(ready)) await Bun.sleep(10);
        // Make the holder look 11 minutes old to anything that judges a lock by its age.
        const lockFile = join(home(tmp), 'state.json.lock');
        if (existsSync(lockFile)) put(lockFile, { ...JSON.parse(readFileSync(lockFile, 'utf8')), at: Date.now() - 660_000 });
        enqueue(tmp, put(join(tmp, 'eval/reports/second/receipt.json'), receipt({ run_id: 'run-second' })));
        const second = reconcile(tmp);
        expect(second.exit).toBe(1);
        expect(second.text).toContain('state_lock_timeout');
      } finally {
        put(go, '');
        expect(await child.exited).toBe(0);
      }
      expect(reconcile(tmp).exit).toBe(0);
      expect([...stateOf(tmp).claims.values()].map((c) => c.run_id).sort()).toEqual(['run-second', 'run-slow']);
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
    });
  }, 30_000);

  test('a live process keeps the queue lock at any age and a killed one frees it at once, on this version and the one before', async () => {
    const receiptModule = JSON.stringify(join(HERE, '../../receipt.ts'));
    const holders = {
      // The earlier version held the lock by writing this file, and released .guard once it was written.
      'the version before': (lock: string) => `fs.writeFileSync(${lock}, JSON.stringify({ pid: process.pid, at: Date.now() - 86_400_000, token: 'x' })); hold();`,
      'this version': (lock: string) => `const { withFileLock } = await import(${receiptModule}); withFileLock(${lock}, hold);`,
    };
    for (const [version, holder] of Object.entries(holders)) {
      await withRepo(async (tmp) => {
        const add = (n: number) => enqueue(tmp, put(join(tmp, `eval/reports/r${n}/receipt.json`), receipt({ run_id: `run-${n}` })));
        expect(add(1).reason).toBe('enqueued');
        const ready = join(tmp, 'ready');
        const child = Bun.spawn([process.execPath, '-e', `
          const fs = require('node:fs');
          const hold = () => { fs.writeFileSync(${JSON.stringify(ready)}, ''); while (true) Bun.sleepSync(1000); };
          ${holder(JSON.stringify(`${queueOf(tmp)}.lock`))}
        `], { stdout: 'ignore', stderr: 'inherit' });
        try {
          while (!existsSync(ready)) await Bun.sleep(10);
          expect([version, add(2).reason]).toEqual([version, 'queue_busy_skipped']);
          expect(() => withFileLock(`${queueOf(tmp)}.lock`, () => 'both writing', 80)).toThrow('state_lock_timeout');
          expect(queued(queueOf(tmp)).length).toBe(1);
        } finally {
          child.kill('SIGKILL');
          await child.exited;
        }
        expect([version, add(2).reason]).toEqual([version, 'enqueued']);
        expect(queued(queueOf(tmp)).length).toBe(2);
      });
    }
  }, 30_000);

  test('after a checkout is renamed its older queue entries are listed, and --take-over-queue handles them', () => {
    withRepo((tmp) => {
      const [before, after] = [join(tmp, 'before'), join(tmp, 'after')];
      enqueue(before, put(join(before, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' })));
      renameSync(before, after);
      const left = reconcile(after);
      expect(left.statuses).toContain('skipped:queued_by_another_checkout');
      expect(queued(queueOf(after)).length).toBe(1);
      expect(reconcile(after, '--take-over-queue')).toMatchObject({ exit: 0, out: { queue_drained: 1 } });
      expect(readFileSync(queueOf(after), 'utf8')).toBe('');
      expect([...stateOf(after).claims.values()].map((c) => c.run_id)).toEqual(['run-1']);
    });
  });

  test('a reconcile killed at any step loses nothing and counts nothing twice', async () => {
    const steps = {
      'before the state is saved': `C.prototype.saveToFile = die;`,
      'after the state is written, before it replaces the old one': `patchRename('state.json');`,
      'after the state is saved, before the queue drains': `const save = C.prototype.saveToFile; C.prototype.saveToFile = function (f) { save.call(this, f); die(); };`,
      'while the queue is being replaced': `patchRename('pending-queue.jsonl');`,
    };
    for (const [step, patch] of Object.entries(steps)) {
      await withRepo(async (tmp) => {
        const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', verdict: 'fail', data: leaking }));
        enqueue(tmp, path);
        const bytes = readFileSync(path, 'utf8');
        const child = Bun.spawn([process.execPath, '-e', `
          const { mock } = require('bun:test');
          const fs = require('node:fs');
          const rename = fs.renameSync;
          const die = () => { process.kill(process.pid, 'SIGKILL'); Bun.sleepSync(5000); };
          const patchRename = (name) => mock.module('node:fs', () => ({ ...fs, renameSync: (from, to) => (to.endsWith(name) ? die() : rename(from, to)) }));
          const { GBrainFeatureFindingCoordinator: C } = await import(${JSON.stringify(join(HERE, '../coordinator.ts'))});
          ${patch}
          const { main } = await import(${JSON.stringify(join(HERE, '../cli.ts'))});
          main(['nightly-reconcile', '--repo-root', ${JSON.stringify(tmp)}]);
        `], { stdout: 'ignore', stderr: 'pipe' });
        await child.exited;
        expect([step, child.signalCode]).toEqual([step, 'SIGKILL']);
        expect([step, queued(queueOf(tmp)).length]).toEqual([step, 1]);
        expect([step, reconcile(tmp).exit]).toEqual([step, 0]);
        const state = stateOf(tmp);
        expect([step, state.claims.size, [...state.findings.values()].map((f) => f.support_count), state.outbox.length, state.quarantine.length]).toEqual([step, 1, [1], 1, 0]);
        expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
        expect(readFileSync(path, 'utf8')).toBe(bytes);
      });
    }
  }, 60_000);

  test('only a complete later result withdraws an earlier finding', () => {
    withRepo((tmp) => {
      const path = 'eval/reports/cat/receipt.json';
      const coordinator = new GBrainFeatureFindingCoordinator();
      const attempt = (revision: number, over: Json) => {
        put(join(tmp, path), receipt({ run_id: 'run-1', revision: `rev-000${revision}`, ...over }));
        const { status } = analyze(tmp, path, coordinator);
        return [status, [...coordinator.findings.values()].find((f) => f.summary_fields.kind === 'urgent_harm')!.state];
      };
      expect(attempt(1, { verdict: 'fail', data: leaking })).toEqual(['committed', 'active']);
      expect(attempt(2, { run_status: 'error', verdict: 'fail', data: { rows: [] } })).toEqual([UNKNOWN, 'active']);
      // Another problem in the same run, with one failure nothing explains.
      expect(attempt(3, { verdict: 'fail', data: { rows: [{ id: 'a', undo_ok: false }, { id: 'b', pass: false }] } })).toEqual(['committed', 'active']);
      expect(attempt(4, {})).toEqual([CLEAN, 'retracted']);
    });
    // A peer suite's empty result withdraws only when it says its coverage was complete.
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', verdict: 'fail', data: leaking }));
      const own = analyze(tmp, 'eval/reports/cat/receipt.json');
      const coordinator = new GBrainFeatureFindingCoordinator();
      const peer = (revision: string, extra: Json) => {
        const envelope = { ...own.envelope!, suite: 'gstack-evals' as const, producer_id: 'gstack-evals-runner', authoritative_revision: revision };
        const contributions = extra.empty ? [] : own.record!.findings.map((f) => ({ ...f, suite: envelope.suite, authoritative_revision: revision }));
        const out = runWeeklyCrossSuiteSynthesis({
          coordinator, scope: DEFAULT_SCOPE, requiredCommonAudience: 'eval-maintainers', auth: defaultAuthPolicy(),
          peerClearedContributions: [{ envelope, contributions, nowUtc: '2026-12-22T00:00:00Z', ...(extra.coverage ? { coverage: 'true_zero' as const } : {}) }],
        });
        expect(out.peer_claims_rejected).toEqual([]);
        return [...coordinator.findings.values()].map((f) => f.state);
      };
      expect(peer('rev-0001', {})).toEqual(['active']);
      expect(peer('rev-0002', { empty: true })).toEqual(['active']);
      expect(peer('rev-0003', { empty: true, coverage: true })).toEqual(['retracted']);
    });
  });

  test('receipts that record no category, no time or the same start time are different runs', () => {
    withRepo((tmp) => {
      const bodies: Array<[string, Json]> = [
        ['a', { arm: 1 }], ['b', { arm: 2 }], ['b/deeper', { arm: 3 }],
        ['shard-0', { started_at: '2026-12-22T00:00:00Z', arm: 4 }], ['shard-1', { started_at: '2026-12-22T00:00:00Z', arm: 5 }],
        ['opus', { category: 'c', started_at: '2026-12-22T00:00:00Z', finished_at: '2026-12-22T00:01:00Z' }],
        ['sonnet', { category: 'c', started_at: '2026-12-22T00:00:00Z', finished_at: '2026-12-22T00:02:00Z' }],
        ['long-1', { run_id: `${'x'.repeat(130)}1` }], ['long-2', { run_id: `${'x'.repeat(130)}2` }],
        ['short-1', { run_id: 'r', revision: '1' }], ['short-2', { run_id: 'r', revision: '10' }],
      ];
      for (const [dir, body] of bodies) put(join(tmp, 'eval/reports', dir, 'receipt.json'), body);
      expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { scanned: bodies.length, newly_reconciled: bodies.length } });
      expect(stateOf(tmp).claims.size).toBe(bodies.length);
      expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { already_claimed: bodies.length } });
    });
  });

  test('every committed receipt is recorded, and none that failed is recorded as clean', () => {
    const paths = discoverTerminalReceiptPaths('docs/benchmarks');
    const coordinator = new GBrainFeatureFindingCoordinator();
    const out = reconcileNightlyMissingResults({ manifestPaths: paths, coordinator });
    expect(out.results.filter((r) => /^(failed|error|gap)/.test(r.status))).toEqual([]);
    expect(out.newly_reconciled + out.already_claimed + out.results.filter((r) => r.status === 'public_copy_skipped').length).toBe(paths.length);
    const clean = out.results.filter((r) => r.status === CLEAN).map((r) => JSON.parse(readFileSync(r.path, 'utf8')) as Json);
    expect(clean.length).toBeGreaterThan(0);
    expect(clean.filter((r) => r.verdict !== 'pass' || r.run_status !== 'completed' || (r.errors as unknown[]).length > 0)).toEqual([]);
  }, 60_000);

  test('a cause nobody measured is written as a guess', () => {
    const study = 'docs/benchmarks/2026-12-09-locomo10-date-repack-v060829';
    const inferred = analyze(process.cwd(), study).record!.findings.find((f) => f.stable_id_components.boundary === 'gbrain-retrieval-to-delivery-boundary')!;
    expect(inferred.status).toBe('suspected');
    expect(inferred.observed).toStartWith('Guess, delivery was not measured');
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/n/night.json'), night({ suites: [{ id: 'writers', items: 1, status: 'ran' }] }));
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines([outcome('1', { pass: false, retrieved: 'all', delivered: 'partial' })]));
      const [measured] = analyze(tmp, 'eval/reports/n/night.json').record!.findings;
      expect(measured!.status).not.toBe('suspected');
      expect(measured!.observed).toContain('Suspected cause, not measured');
      // The build that was loaded decides whether a finding is about the current one.
      put(join(tmp, 'package.json'), { dependencies: { gbrain: 'github:garrytan/gbrain#1111111111111111111111111111111111111111' } });
      put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({
        verdict: 'fail', data: leaking, gbrain_pin: 'github:garrytan/gbrain#1111111111111111111111111111111111111111', execution: { product: { loaded_git_head: '2222222222222222222222222222222222222222' } },
      }));
      expect(analyze(tmp, 'eval/reports/cat/receipt.json').record!.findings[0]!.status).toBe('historical');
    });
  });

  test('the source says who may read a finding, and an unknown audience gets nothing', () => {
    withRepo((tmp) => {
      const audiences = (dir: string, over: Json, file = 'receipt.json') => {
        put(join(tmp, dir, file), receipt({ verdict: 'fail', data: leaking, ...over }));
        const coordinator = new GBrainFeatureFindingCoordinator();
        const { status, record } = analyze(tmp, `${dir}/${file}`, coordinator);
        expect(record!.findings.length + coordinator.findings.size).toBe(status === 'committed' ? 2 : 0);
        return [status, coordinator.outbox.map((o) => o.audience).sort(), coordinator.localGaps.map((g) => g.reason)];
      };
      const withheld = ['findings_withheld_audience_unknown', [], ['findings_withheld:audience_unknown']];
      expect(audiences('eval/reports/a', { audience_scopes: ['gbrain-evals-leads'] })).toEqual(['committed', ['gbrain-evals-leads'], []]);
      for (const label of [['strangers'], ['gbrain-evals-leads', 'strangers'], [], 'gbrain-evals-leads', null]) {
        expect(audiences('eval/reports/b', { audience_scopes: label })).toEqual(withheld);
      }
      expect(audiences('elsewhere/c', {})).toEqual(withheld);
      expect(audiences('eval/reports/d', {})).toEqual(['committed', ['eval-maintainers'], []]);
      // A published benchmark also reaches the leads, but only with the exact bytes git has committed: its folder is not enough.
      const maintainersOnly = ['committed', ['eval-maintainers'], []];
      const published = ['committed', ['eval-maintainers', 'gbrain-evals-leads'], []];
      const git = (...args: string[]) => execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
      expect(audiences('docs/benchmarks/e', {})).toEqual(maintainersOnly);
      git('init', '-q');
      git('add', '-A');
      expect(audiences('docs/benchmarks/e', {})).toEqual(maintainersOnly);
      git('commit', '-qm', 'publish');
      expect(audiences('docs/benchmarks/e', {})).toEqual(published);
      expect(audiences('docs/benchmarks/e', { note: 'edited since' })).toEqual(maintainersOnly);
      expect(audiences('docs/benchmarks/e', {})).toEqual(published);
      // Restoring the committed file while an edited one is being read does not publish what was read.
      const path = join(tmp, 'docs/benchmarks/e/receipt.json');
      const committed = readFileSync(path, 'utf8');
      const edited = put(join(tmp, 'edited.json'), receipt({ verdict: 'fail', data: leaking, note: 'edited' }));
      cpSync(edited, path);
      const parse = JSON.parse;
      const spy = spyOn(JSON, 'parse').mockImplementation((text: string) => {
        if (text.includes('"edited"')) writeFileSync(path, committed);
        return parse(text);
      });
      const coordinator = new GBrainFeatureFindingCoordinator();
      try {
        expect(analyze(tmp, 'docs/benchmarks/e/receipt.json', coordinator).status).toBe('committed');
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(path, 'utf8')).toBe(committed);
      expect(coordinator.outbox.map((o) => o.audience)).toEqual(['eval-maintainers']);
      put(join(tmp, 'docs/benchmarks/e/receipt-public.json'), receipt());
      expect(audiences('docs/benchmarks/e', {})).toEqual(maintainersOnly);
    });
  });

  test('another scope\'s queue entries stop the run, and its deliveries are never made', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/secret-name/receipt.json'), receipt({ run_id: 'run-other', verdict: 'fail', data: leaking }));
      enqueue(tmp, path);
      const [entry] = queued(queueOf(tmp));
      entry.envelope.scope = 'other-scope';
      put(queueOf(tmp), `${JSON.stringify(entry)}\n`);
      const own = reconcile(tmp);
      expect(own).toMatchObject({ exit: 1, statuses: ['error:queued_for_another_scope'], out: { stopped: true } });
      expect(own.text).not.toContain('secret-name');
      // The same holds for a copy whose entry came from another machine, whether or not the queue is taken over.
      const foreign = put(join(tmp, 'copied/pending-queue.jsonl'), lines([{ ...entry, checkout: '0123456789abcdef' }]));
      for (const flags of [[], ['--take-over-queue']]) {
        const copied = reconcile(tmp, '--queue-file', foreign, '--state-file', join(tmp, 'copied/state.json'), ...flags);
        expect(copied).toMatchObject({ exit: 1, statuses: ['error:queued_for_another_scope', 'error:queued_for_another_scope'], out: { stopped: true } });
        expect(copied.text).not.toContain('secret-name');
      }
      const bytes = readFileSync(path, 'utf8');
      put(path, '{broken');
      const unreadable = reconcile(tmp);
      expect(unreadable).toMatchObject({ exit: 1, statuses: ['error:queued_for_another_scope'], out: { failed: 1, stopped: true } });
      expect(unreadable.text).not.toContain('secret-name');
      put(path, bytes);
      const mine = put(join(tmp, 'eval/reports/mine/receipt.json'), receipt({ run_id: 'run-mine' }));
      // Its result stays that scope's once its queue entry is gone, and what it still had to deliver is left alone.
      rmSync(home(tmp), { recursive: true });
      enqueue(tmp, path);
      heldBack(() => handleForOtherScope(tmp));
      enqueue(tmp, mine);
      const later = reconcile(tmp);
      expect(later).toMatchObject({ exit: 1, statuses: ['error:handled_for_another_scope'], out: { stopped: true, queue_drained: 0, outbox_replayed: 0 } });
      expect(later.text).not.toContain('secret-name');
      expect(queued(queueOf(tmp)).map((e) => e.envelope.run_id)).toEqual(['run-mine']);

      const coordinator = stateOf(tmp);
      const other = { studyPath: 'eval/reports/secret-name/receipt.json', coordinator, repoRoot: tmp, scope: 'other-scope' };
      expect(runAdapterOnStudy(other).status).toBe('held_by_another_scope_or_suite');
      expect(coordinator.outbox.map((o) => o.scope)).toContain('other-scope');
      const auth = defaultAuthPolicy();
      const both = { ...auth, allowedAudiencesByScope: { ...auth.allowedAudiencesByScope, 'other-scope': new Set(['eval-maintainers']) } };
      // Not even a default-scope result of its own is used while the other scope holds one.
      enqueue(tmp, put(join(tmp, 'eval/reports/own/receipt.json'), receipt({ run_id: 'run-own', verdict: 'fail', data: leaking })));
      expect(runAdapterOnStudy({ ...other, scope: DEFAULT_SCOPE, auth: both }).status).toBe('held_by_another_scope_or_suite');
      expect(runAdapterOnStudy({ ...other, studyPath: 'eval/reports/own/receipt.json', scope: DEFAULT_SCOPE, auth: both }).status).toBe('held_by_another_scope_or_suite');
      expect([...coordinator.consumerState.values()]).toEqual([]);
    });
  });

  test('results are found at any depth, and the output lists what was not read', () => {
    withRepo((tmp) => {
      const at = (path: string) => join(tmp, 'eval/reports', path);
      put(at('a/b/c/d/e/f/receipt.json'), receipt({ run_id: 'deep' }));
      put(at('g/people.receipt.json'), receipt({ run_id: 'named' }));
      put(at('.hidden/receipt.json'), receipt({ run_id: 'hidden' }));
      put(at('live/night.json'), night({ finished_at: undefined }));
      put(at('study/report.json'), {});
      put(at('study/records/results.jsonl'), '');
      symlinkSync(at('a'), at('linked'));
      symlinkSync('loop', at('loop'));
      const run = reconcile(tmp);
      expect(run).toMatchObject({ exit: 0, out: { newly_reconciled: 2 } });
      expect(run.out.not_scanned).toEqual([
        { path: 'eval/reports/.hidden', reason: 'hidden_folder' },
        { path: 'eval/reports/linked', reason: 'link_not_followed' },
        { path: 'eval/reports/live/night.json', reason: 'night_not_finished_or_unreadable' },
        { path: 'eval/reports/loop', reason: 'link_not_followed' },
        { path: 'eval/reports/study/report.json', reason: 'study_folder_needs_analyze' },
      ]);
      expect(reconcile(tmp, '--reports-dir', 'missing').out.not_scanned).toEqual([{ path: 'missing', reason: 'folder_not_found' }]);
    });
  });

  test('a later attempt keeps its own time, and a new adapter version analyzes old results again', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/n/night.json'), night());
      put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines([outcome('1'), outcome('2')]));
      enqueue(tmp, path, { nowUtc: '2026-12-22T01:00:00Z' });
      expect(reconcile(tmp).exit).toBe(0);
      // Attempt 2 replaced attempt 1's file, its own hook was skipped, and an old entry for the path is still queued.
      put(path, night({ sha: 'aaaaaaaaaaaaaaaa' }));
      enqueue(tmp, path, { nowUtc: '2026-12-22T00:30:00Z' });
      put(path, night({ attempts: 2 }));
      expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { newly_reconciled: 1 } });

      const state = stateOf(tmp);
      for (const claim of state.claims.values()) {
        if (claim.active_generation) claim.active_generation = claim.active_generation.replace(/\d+$/, '0');
      }
      const again = reconcileNightlyMissingResults({ manifestPaths: ['eval/reports/n/night.json'], coordinator: state, repoRoot: tmp });
      expect(again).toMatchObject({ newly_reconciled: 1, failed: 0 });
      expect(reconcileNightlyMissingResults({ manifestPaths: ['eval/reports/n/night.json'], coordinator: state, repoRoot: tmp })).toMatchObject({ already_claimed: 1 });
    });
  });

  test('a state file named like one of the queue\'s own files is refused before anything is written', () => {
    withRepo((tmp) => {
      enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' })));
      const before = readFileSync(queueOf(tmp), 'utf8');
      for (const suffix of ['', '.lock', '.lock.guard']) {
        const alias = `${queueOf(tmp)}${suffix}`;
        const run = reconcile(tmp, '--state-file', alias, '--queue-file', queueOf(tmp));
        expect([suffix, run.exit, run.text.startsWith('invalid_state_file:')]).toEqual([suffix, 1, true]);
        expect(readFileSync(queueOf(tmp), 'utf8')).toBe(before);
      }
    });
  });

  test('a test that does not turn the hook on queues nothing, even for a result in the default queue\'s own repository', () => {
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/cat/receipt.json'), receipt());
      const probe = put(join(tmp, 'probe.test.ts'), `import { expect, test } from 'bun:test';
import { enqueuePostResultHook } from ${JSON.stringify(join(HERE, '../../receipt.ts'))};
test('probe', () => {
  expect(enqueuePostResultHook({ receiptPath: 'eval/reports/cat/receipt.json', category: 'cat', runStatus: 'completed', sourceHook: 'receipt', repoRoot: ${JSON.stringify(tmp)} }).enqueued).toBe(false);
});
`);
      const { EVAL_FEATURE_FINDING_DISABLED: _, ...env } = process.env;
      const run = Bun.spawnSync([process.execPath, 'test', probe], { cwd: join(HERE, '../../../..'), env });
      expect(run.stderr.toString()).toContain('1 pass');
      expect(existsSync(queueOf(tmp))).toBe(false);
    });
  }, 30_000);

  test('reconcile changes no result file', () => {
    withRepo((tmp) => {
      const source = 'docs/benchmarks/2026-12-01-keyless-blind-spots-v060791';
      cpSync(source, join(tmp, 'eval/reports/study'), { recursive: true });
      const paths = discoverTerminalReceiptPaths('eval/reports', tmp);
      const snapshot = () => paths.map((p) => [p, sha(readFileSync(join(tmp, p), 'utf8')), statSync(join(tmp, p)).mtimeMs]);
      const before = snapshot();
      expect(before.length).toBeGreaterThan(0);
      expect(reconcile(tmp).exit).toBe(0);
      expect(snapshot()).toEqual(before);
    });
  });

  const LEADS_ONLY = ['gbrain-evals-leads'];
  const MAINTAINERS_ONLY = ['eval-maintainers'];
  const BOTH = [...MAINTAINERS_ONLY, ...LEADS_ONLY];

  function command(tmp: string, ...argv: string[]) {
    const printed: string[] = [];
    const { log, error } = console;
    console.log = console.error = (...a: unknown[]) => void printed.push(a.join(' '));
    try {
      return { exit: cliMain([...argv, '--repo-root', tmp]), text: printed.join('\n') };
    } finally {
      Object.assign(console, { log, error });
    }
  }

  function heldBack<T>(fn: () => T): T {
    process.env.EVAL_FEATURE_FINDING_ROLLBACK = '1';
    try {
      return fn();
    } finally {
      delete process.env.EVAL_FEATURE_FINDING_ROLLBACK;
    }
  }

  /** Every delivery that reached a reader, also one that a later delivery replaced. */
  function deliveries<T>(fn: () => T): { out: T; sent: string[] } {
    const sent: string[] = [];
    const apply = GBrainFeatureFindingCoordinator.prototype.applyOutboxRecord;
    GBrainFeatureFindingCoordinator.prototype.applyOutboxRecord = function (rec, auth) {
      const res = apply.call(this, rec, auth);
      if (res === 'applied') sent.push(`${rec.scope} ${rec.audience} ${rec.event_kind}`);
      return res;
    };
    try {
      return { out: fn(), sent };
    } finally {
      GBrainFeatureFindingCoordinator.prototype.applyOutboxRecord = apply;
    }
  }

  const failing = (over: Json = {}) => receipt({ run_id: 'run-1', revision: 'rev-0001', verdict: 'fail', data: leaking, ...over });
  const saveState = (tmp: string, coordinator: State) => {
    mkdirSync(home(tmp), { recursive: true });
    coordinator.saveToFile(join(home(tmp), 'state.json'));
  };
  /** The findings of a result, given to the coordinator as another suite's own. */
  function addAsPeer(tmp: string, path: string, coordinator: State): void {
    const own = analyze(tmp, path);
    const envelope = { ...own.envelope!, suite: 'gstack-evals' as const, producer_id: 'gstack-evals-runner' };
    const out = runWeeklyCrossSuiteSynthesis({
      coordinator, scope: DEFAULT_SCOPE, requiredCommonAudience: 'eval-maintainers', auth: defaultAuthPolicy(),
      peerClearedContributions: [{ envelope, contributions: own.record!.findings.map((f) => ({ ...f, suite: envelope.suite })), nowUtc: '2026-12-22T00:00:00Z' }],
    });
    expect(out.peer_claims_rejected).toEqual([]);
  }

  test('analyze refuses a result another scope or suite holds and prints nothing from it', () => {
    const study = 'eval/reports/cat/receipt.json';
    const requeue = (tmp: string, over: Json) => {
      enqueue(tmp, join(tmp, study));
      const [entry] = queued(queueOf(tmp));
      put(queueOf(tmp), lines([{ ...entry, envelope: { ...entry.envelope, ...over } }]));
    };
    const holders: Array<[string, (tmp: string) => void]> = [
      ['handled for another scope', (tmp) => (enqueue(tmp, join(tmp, study)), handleForOtherScope(tmp))],
      ['queued for another scope', (tmp) => requeue(tmp, { scope: 'other-scope' })],
      ['queued for another suite', (tmp) => requeue(tmp, { suite: 'gstack-evals', producer_id: 'gstack-evals-runner' })],
      ['handled for another suite', (tmp) => {
        const coordinator = new GBrainFeatureFindingCoordinator();
        addAsPeer(tmp, study, coordinator);
        saveState(tmp, coordinator);
      }],
    ];
    const publicCopy = 'eval/reports/cat/receipt-public.json';
    const attempts: Array<[string, (tmp: string) => string[]]> = [
      ['as it was', () => [study]],
      ['reformatted', (tmp) => (put(join(tmp, study), JSON.stringify(failing(), null, 2)), [study])],
      ['moved', (tmp) => (put(join(tmp, 'eval/reports/moved/receipt.json'), failing()), ['eval/reports/moved/receipt.json'])],
      ['its public copy', (tmp) => (put(join(tmp, publicCopy), failing({ run_id: 'run-1-public', redacted: true })), [publicCopy])],
      ['with a trial state file', (tmp) => [study, '--state-file', join(tmp, 'trial/state.json')]],
    ];
    for (const [holder, hold] of holders) {
      for (const [attempt, prepare] of attempts) {
        withRepo((tmp) => {
          put(join(tmp, study), failing());
          hold(tmp);
          const [path, ...flags] = prepare(tmp);
          const { out, sent } = deliveries(() => command(tmp, 'analyze', '--study', path!, ...flags));
          expect({ holder, attempt, exit: out.exit, text: out.text, sent }).toEqual({
            holder, attempt, exit: 1, sent: [],
            text: `held_by_another_scope_or_suite:${path} (another scope or suite holds it or may; nightly-reconcile says which file to look at; left unchanged)`,
          });
        });
      }
    }
    // Its public copy being theirs makes the raw receipt theirs too.
    withRepo((tmp) => {
      put(join(tmp, study), failing());
      put(join(tmp, publicCopy), failing({ run_id: 'run-1-public', redacted: true }));
      enqueue(tmp, join(tmp, publicCopy));
      handleForOtherScope(tmp);
      expect(command(tmp, 'analyze', '--study', study)).toMatchObject({ exit: 1, text: expect.stringContaining('held_by_another_scope_or_suite') });
      expect(deliveries(() => reconcile(tmp))).toMatchObject({ out: { exit: 1, statuses: ['error:handled_for_another_scope'] }, sent: [] });
    });
    // An unreadable one is refused before it is read, and a result nobody else holds is still analyzed.
    withRepo((tmp) => {
      const path = put(join(tmp, study), failing());
      expect(command(tmp, 'analyze', '--study', study).exit).toBe(0);
      requeue(tmp, { scope: 'other-scope' });
      put(path, '{"run_id": secret-row}');
      const refused = command(tmp, 'analyze', '--study', study);
      expect(refused.exit).toBe(1);
      expect(refused.text).not.toContain('secret-row');
    });
  });

  test('reconcile leaves alone what another suite handled, and a trial state file does not hide who holds a result', () => {
    withRepo((tmp) => {
      const study = 'eval/reports/cat/receipt.json';
      put(join(tmp, study), failing());
      const coordinator = new GBrainFeatureFindingCoordinator();
      addAsPeer(tmp, study, coordinator);
      saveState(tmp, coordinator);
      for (const flags of [['--state-file', join(tmp, 'trial/state.json')], []]) {
        const { out, sent } = deliveries(() => reconcile(tmp, ...flags));
        expect(out).toMatchObject({ exit: 0, out: { newly_reconciled: 0 } });
        expect(sent.filter((s) => s.endsWith('upsert') && flags.length > 0)).toEqual([]);
      }
      expect([...stateOf(tmp).claims.values()].map((c) => c.suite)).toEqual(['gstack-evals']);
    });
    withRepo((tmp) => {
      const study = 'eval/reports/cat/receipt.json';
      put(join(tmp, study), failing());
      enqueue(tmp, join(tmp, study));
      handleForOtherScope(tmp);
      const { out, sent } = deliveries(() => reconcile(tmp, '--state-file', join(tmp, 'trial/state.json')));
      expect({ statuses: out.statuses, sent }).toEqual({ statuses: ['error:handled_for_another_scope'], sent: [] });
      expect(out.text).not.toContain('eval/reports/cat');
    });
  });

  test('analyze does not print a result that maintainers may not read', () => {
    for (const audience_scopes of [LEADS_ONLY, ['nobody-knows-this']]) {
      withRepo((tmp) => {
        put(join(tmp, 'eval/reports/cat/receipt.json'), failing({ audience_scopes }));
        const { exit, text } = command(tmp, 'analyze', '--study', 'eval/reports/cat/receipt.json');
        const out = JSON.parse(text);
        expect([exit, out.record, out.metrics, out.not_shown]).toEqual([0, undefined, undefined, 'maintainers may not read this result']);
        expect(text).not.toContain('privacy');
      });
    }
  });

  test('another suite\'s finding follows its source\'s label', () => {
    const study = 'eval/reports/peer/receipt.json';
    const changes: Array<[string, (path: string) => void, string[]]> = [
      ['unchanged', () => {}, ['eval-maintainers upsert', 'gbrain-evals-leads upsert']],
      ['maintainers only', (path) => void put(path, failing({ audience_scopes: MAINTAINERS_ONLY })), ['eval-maintainers upsert', 'gbrain-evals-leads content_free_revocation']],
      ['gone', (path) => rmSync(path), ['eval-maintainers upsert', 'gbrain-evals-leads content_free_revocation']],
      ['another run there', (path) => void put(path, failing({ run_id: 'run-2', audience_scopes: BOTH })), ['eval-maintainers upsert', 'gbrain-evals-leads content_free_revocation']],
      ['unknown label', (path) => void put(path, failing({ audience_scopes: ['nobody-knows-this'] })), ['eval-maintainers content_free_revocation', 'gbrain-evals-leads content_free_revocation']],
    ];
    for (const [change, apply, expected] of changes) {
      withRepo((tmp) => {
        const path = put(join(tmp, study), failing({ audience_scopes: BOTH }));
        const coordinator = new GBrainFeatureFindingCoordinator();
        addAsPeer(tmp, study, coordinator);
        saveState(tmp, coordinator);
        apply(path);
        const { sent } = deliveries(() => reconcile(tmp, '--reports-dir', 'nothing-here'));
        expect({ change, sent: sent.map((s) => s.split(' ').slice(1).join(' ')).sort() }).toEqual({ change, sent: expected });
      });
    }
  });

  test('two files with the same relative path never share a label', () => {
    const study = 'eval/reports/cat/receipt.json';
    // An unrelated result in a folder outside the repository does not speak for the one inside.
    withRepo((tmp) => {
      const repo = join(tmp, 'repo');
      const path = put(join(repo, study), failing({ audience_scopes: LEADS_ONLY }));
      heldBack(() => command(repo, 'analyze', '--study', study));
      put(path, failing({ audience_scopes: MAINTAINERS_ONLY }));
      put(join(tmp, 'outside', study), receipt({ run_id: 'run-2', audience_scopes: LEADS_ONLY }));
      const { sent } = deliveries(() => reconcile(repo, '--reports-dir', join(tmp, 'outside')));
      expect(sent.filter((s) => s.endsWith('upsert'))).toEqual([]);
    });
    // Nor does one inside speak for a result that was read outside, which is for maintainers at most.
    withRepo((tmp) => {
      const repo = join(tmp, 'repo');
      put(join(repo, study), receipt({ run_id: 'run-2', audience_scopes: BOTH }));
      const outside = put(join(tmp, 'outside', study), failing({ audience_scopes: BOTH }));
      const first = deliveries(() => heldBack(() => reconcile(repo, '--reports-dir', join(tmp, 'outside'))));
      expect(first.sent).toEqual([]);
      expect(stateOf(repo).outbox.map((o) => o.audience)).toEqual(MAINTAINERS_ONLY);
      put(outside, failing({ audience_scopes: LEADS_ONLY }));
      const { sent } = deliveries(() => reconcile(repo, '--reports-dir', join(tmp, 'outside')));
      expect(sent.filter((s) => s.endsWith('upsert'))).toEqual([]);
    });
    // A later run saved over the source has its own label.
    withRepo((tmp) => {
      const path = put(join(tmp, study), failing({ audience_scopes: BOTH }));
      heldBack(() => command(tmp, 'analyze', '--study', study));
      put(path, receipt({ run_id: 'run-2', audience_scopes: BOTH }));
      const { sent } = deliveries(() => reconcile(tmp));
      expect(sent.filter((s) => s.endsWith('upsert'))).toEqual([`${DEFAULT_SCOPE} eval-maintainers upsert`]);
    });
  });

  test('two unrelated results at the same relative path in different folders take no readers from each other', () => {
    const study = 'eval/reports/cat/receipt.json';
    const upserts = (sent: string[]) => sent.filter((s) => s.endsWith('upsert'));
    const readers = (repo: string) => [...stateOf(repo).contributions.values()].map((c) => [c.run_id, c.audience_scopes]).sort();
    const setUp = (tmp: string, inside: Json, outside: Json) => {
      const repo = join(tmp, 'repo');
      const paths = [put(join(repo, study), failing(inside)), put(join(tmp, 'outside', study), failing(outside))];
      enqueue(repo, paths[0]!);
      return { repo, paths, run: () => deliveries(() => reconcile(repo, '--reports-dir', join(tmp, 'outside'))) };
    };
    withRepo((tmp) => {
      const { repo, paths, run } = setUp(tmp, { audience_scopes: LEADS_ONLY }, { run_id: 'run-out', audience_scopes: MAINTAINERS_ONLY });
      const both = [['run-1', LEADS_ONLY], ['run-out', MAINTAINERS_ONLY]];
      expect(run().out.statuses).toEqual(['committed', 'committed']);
      expect(readers(repo)).toEqual(both);
      // Neither does so on a later run, also when only one of the folders is read or a third has the same path.
      put(join(tmp, 'third', study), receipt({ run_id: 'run-3', audience_scopes: ['nobody-knows-this'] }));
      for (const dir of ['outside', 'third', 'repo/eval/reports']) reconcile(repo, '--reports-dir', join(tmp, dir));
      expect(readers(repo)).toEqual(both);
      // Each still follows its own label.
      put(paths[1]!, failing({ run_id: 'run-out', audience_scopes: ['nobody-knows-this'] }));
      run();
      expect(readers(repo)).toEqual([['run-1', LEADS_ONLY], ['run-out', []]]);
      put(paths[0]!, failing({ audience_scopes: ['nobody-knows-this'] }));
      run();
      expect(readers(repo)).toEqual([['run-1', []], ['run-out', []]]);
    });
    // A result that doesn't name its run may be a changed copy of the other, so its label still counts.
    for (const [inside, outside] of [[{}, { run_id: undefined }], [{ run_id: undefined }, { run_id: 'run-out' }]] as Array<[Json, Json]>) {
      withRepo((tmp) => {
        const { run } = setUp(tmp, { ...inside, audience_scopes: LEADS_ONLY }, { ...outside, audience_scopes: MAINTAINERS_ONLY });
        expect(upserts(run().sent)).toEqual([]);
      });
    }
    // Neither does one recorded under an older name.
    withRepo((tmp) => {
      const times = { run_id: undefined, started_at: '2026-12-01T00:00:00Z', finished_at: '2026-12-01T01:00:00Z' };
      const { repo, run, paths } = setUp(tmp, { ...times, audience_scopes: LEADS_ONLY }, { ...times, audience_scopes: ['nobody-knows-this'] });
      heldBack(() => reconcile(repo));
      const file = join(home(repo), 'state.json');
      const [name] = [...stateOf(repo).claims.values()].map((c) => c.run_id);
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll(name!, 'older-name').replaceAll(GBRAIN_EVALS_ADAPTER_VERSION, 'gbrain-evals-adapter-1.0.0'));
      enqueue(repo, paths[0]!);
      expect(upserts(run().sent)).toEqual([]);
    });
    // Nor one whose path-derived name another result in the repository uses for itself.
    withRepo((tmp) => {
      const [repo, outside] = [join(tmp, 'repo'), join(tmp, 'outside')];
      mkdirSync(repo);
      const path = put(join(outside, study), failing({ run_id: undefined, audience_scopes: MAINTAINERS_ONLY }));
      heldBack(() => reconcile(repo, '--reports-dir', outside));
      const [name] = [...stateOf(repo).claims.values()].map((c) => c.run_id);
      put(join(repo, study), receipt({ run_id: name, audience_scopes: MAINTAINERS_ONLY }));
      put(path, receipt({ run_id: 'run-new', audience_scopes: ['nobody-knows-this'] }));
      expect(upserts(deliveries(() => reconcile(repo, '--reports-dir', outside)).sent)).toEqual([]);
    });
  });

  test('a result recorded as clean by older code is checked again', () => {
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1' }));
      expect(reconcile(tmp).statuses).toEqual([CLEAN]);
      expect(reconcile(tmp).statuses).toEqual(['already_claimed']);
      // What older code saved for a receipt whose counts disagree with its rows.
      const file = join(home(tmp), 'state.json');
      const old = JSON.parse(readFileSync(path, 'utf8'));
      put(path, { ...old, n_scored: 0 });
      const digests = (text: string) => sha(text);
      const text = readFileSync(file, 'utf8').replaceAll(digests(JSON.stringify(old)), digests(readFileSync(path, 'utf8')));
      writeFileSync(file, text);
      expect(reconcile(tmp).statuses).toEqual(['already_claimed']);
      writeFileSync(file, text.replaceAll(GBRAIN_EVALS_ADAPTER_VERSION, 'gbrain-evals-adapter-1.0.1'));
      const again = reconcile(tmp);
      expect(again.statuses).toEqual([UNKNOWN]);
      expect(again.out.results[0].why.join('\n')).toContain('n_scored is 0');
      expect(reconcile(tmp).statuses).toEqual(['already_claimed']);
    });
  });

  test('a waiting delivery of a withdrawn finding is never sent, also from a state file saved earlier', () => {
    withRepo((tmp) => {
      const first = put(join(tmp, 'eval/reports/one/receipt.json'), failing({ audience_scopes: LEADS_ONLY }));
      put(join(tmp, 'eval/reports/two/receipt.json'), receipt({ run_id: 'run-1', revision: 'rev-0002', audience_scopes: LEADS_ONLY }));
      heldBack(() => {
        command(tmp, 'analyze', '--study', 'eval/reports/one/receipt.json');
        command(tmp, 'analyze', '--study', 'eval/reports/two/receipt.json');
      });
      const saved = stateOf(tmp);
      expect(saved.outbox.map((o) => o.event_kind)).toEqual(['upsert', 'tombstone']);
      expect(saved.toSnapshot().cancelled_outbox_ids).toEqual([]);
      put(first, failing({ audience_scopes: MAINTAINERS_ONLY }));
      const { out, sent } = deliveries(() => reconcile(tmp, '--reports-dir', 'nothing-here'));
      expect(sent).toEqual([`${DEFAULT_SCOPE} gbrain-evals-leads tombstone`]);
      expect(out.out.outbox_replayed).toBe(1);
    });
  });

  test('every way to print or deliver a finding asks for its present readers first', () => {
    const study = 'eval/reports/cat/receipt.json';
    const other = 'eval/reports/other/receipt.json';
    const ways: Array<[string, (tmp: string) => { text?: string }]> = [
      ['analyze', (tmp) => command(tmp, 'analyze', '--study', other)],
      ['nightly-reconcile', (tmp) => reconcile(tmp)],
      ['nightly-reconcile of nothing', (tmp) => reconcile(tmp, '--reports-dir', 'nothing-here')],
      ['the adapter', (tmp) => (analyze(tmp, other, stateOf(tmp)), {})],
      ['the reconcile function', (tmp) => (reconcileNightlyMissingResults({ manifestPaths: [other], coordinator: stateOf(tmp), repoRoot: tmp }), {})],
      ['weekly-synthesis', (tmp) => command(tmp, 'weekly-synthesis', '--audience', 'gbrain-evals-leads')],
      ['the weekly function', (tmp) => ({ text: JSON.stringify(runWeeklyCrossSuiteSynthesis({
        coordinator: stateOf(tmp), repoRoot: tmp, scope: DEFAULT_SCOPE, requiredCommonAudience: 'gbrain-evals-leads', auth: defaultAuthPolicy(),
      }).recurring_mechanisms) })],
    ];
    const changes: Array<[string, (path: string) => void]> = [
      ['maintainers only', (path) => void put(path, failing({ audience_scopes: MAINTAINERS_ONLY }))],
      ['unknown label', (path) => void put(path, failing({ audience_scopes: ['nobody-knows-this'] }))],
      ['no label', (path) => void put(path, failing())],
      ['gone', (path) => rmSync(path)],
      ['unreadable', (path) => void put(path, '{broken')],
      ['another run there', (path) => void put(path, receipt({ run_id: 'run-9', audience_scopes: BOTH }))],
    ];
    const setUp = (tmp: string) => {
      const path = put(join(tmp, study), failing({ audience_scopes: BOTH }));
      put(join(tmp, other), receipt({ run_id: 'run-other' }));
      const coordinator = new GBrainFeatureFindingCoordinator();
      heldBack(() => (analyze(tmp, study, coordinator), analyze(tmp, other, coordinator)));
      const peer = 'eval/reports/peer/receipt.json';
      put(join(tmp, peer), failing({ run_id: 'run-peer', audience_scopes: BOTH }));
      addAsPeer(tmp, peer, coordinator);
      saveState(tmp, coordinator);
      return path;
    };
    const reachedLeads = (tmp: string, way: (tmp: string) => { text?: string }) => {
      const { out, sent } = deliveries(() => way(tmp));
      return sent.some((s) => s.endsWith('gbrain-evals-leads upsert')) || Boolean(out.text?.includes('canonical_finding_id'));
    };
    for (const [name, way] of ways) {
      expect([name, withRepo((tmp) => (setUp(tmp), reachedLeads(tmp, way)))]).toEqual([name, true]);
      for (const [change, apply] of changes) {
        expect([name, change, withRepo((tmp) => (apply(setUp(tmp)), reachedLeads(tmp, way)))]).toEqual([name, change, false]);
      }
    }
  });

  test('a changed copy of a result another scope or suite holds stays out of reach', () => {
    const study = 'eval/reports/cat/receipt.json';
    const publicCopy = 'eval/reports/cat/receipt-public.json';
    const moved = 'eval/reports/moved/receipt.json';
    const redacted = failing({ run_id: 'run-1-public', redacted: true });
    const giveTo = (tmp: string, over: Json) => {
      enqueue(tmp, join(tmp, study));
      const [entry] = queued(queueOf(tmp));
      put(queueOf(tmp), lines([{ ...entry, envelope: { ...entry.envelope, ...over } }]));
    };
    const copies: Array<[string, Json, (tmp: string, body: Json) => string]> = [
      ['the folder that has its public copy', failing(), (tmp) => (put(join(tmp, publicCopy), redacted), dirname(study))],
      ['its public copy after the raw file is gone', failing(), (tmp) => (put(join(tmp, publicCopy), redacted), rmSync(join(tmp, study)), publicCopy)],
      ['moved and reformatted, with no run ID', failing({ run_id: undefined }), (tmp, body) => (rmSync(join(tmp, study)), put(join(tmp, moved), JSON.stringify(body, null, 2)), moved)],
      ...[{ experiment_id: 'run-1-public', redacted: true }, { experiment_id: null }].map((report): (typeof copies)[number] => [
        `a study folder with ${JSON.stringify(report)}`, failing(), (tmp) => {
          put(join(tmp, 'eval/reports/study/report.json'), report);
          put(join(tmp, 'eval/reports/study/records/results.jsonl'), lines([{ arm: 'gbrain', score: { success: false, output_leak: true }, run: { stop: 'submitted', tool_calls: [] } }]));
          return 'eval/reports/study';
        },
      ]),
      ['a study folder that holds the receipts', failing(), (tmp) => {
        put(join(tmp, publicCopy), redacted);
        put(join(tmp, dirname(study), 'report.json'), { experiment_id: 'run-1' });
        put(join(tmp, dirname(study), 'records/results.jsonl'), lines([{ arm: 'gbrain', score: { success: false, output_leak: true }, run: { stop: 'submitted', tool_calls: [] } }]));
        return dirname(study);
      }],
      ['a later attempt somewhere else', failing(), (tmp) => (rmSync(join(tmp, study)), put(join(tmp, moved), failing({ revision: 'rev-0002' })), moved)],
    ];
    for (const holder of [{ scope: 'other-scope' }, { suite: 'gstack-evals', producer_id: 'gstack-evals-runner' }]) {
      for (const handled of 'scope' in holder ? [false, true] : [false]) {
        for (const [name, body, change] of copies) {
          withRepo((tmp) => {
            put(join(tmp, study), body);
            if (handled) (enqueue(tmp, join(tmp, study)), handleForOtherScope(tmp));
            else giveTo(tmp, holder);
            const path = change(tmp, body);
            const { out, sent } = deliveries(() => [
              command(tmp, 'analyze', '--study', path).exit, reconcile(tmp).out.newly_reconciled,
              runAdapterOnStudy({ studyPath: path, repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator() }).status,
              reconcileNightlyMissingResults({ manifestPaths: [path], repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator() }).newly_reconciled,
            ]);
            expect([name, holder, handled, out, sent]).toEqual([name, holder, handled, [1, 0, 'held_by_another_scope_or_suite', 0], []]);
          });
        }
      }
    }
    // While another suite's contribution is on file, reconcile counts what nothing gives to us, and handles what was queued for us.
    withRepo((tmp) => {
      put(join(tmp, study), failing());
      const coordinator = new GBrainFeatureFindingCoordinator();
      addAsPeer(tmp, study, coordinator);
      saveState(tmp, coordinator);
      put(join(tmp, moved), receipt());
      enqueue(tmp, put(join(tmp, 'eval/reports/own/receipt.json'), receipt({ run_id: 'run-own' })));
      expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { stopped: false, may_belong_to_others: 2, newly_reconciled: 1, others_may_hold_results: true } });
      // Our entry doesn't reach a result of theirs with other names, and isn't dropped because theirs lies beside it.
      const beside = put(join(tmp, publicCopy), failing({ redacted: true }));
      enqueue(tmp, beside);
      const [entry] = queued(queueOf(tmp));
      enqueue(tmp, join(tmp, study));
      const wrong = queued(queueOf(tmp)).at(-1);
      put(queueOf(tmp), lines([entry, { ...wrong, envelope: { ...wrong.envelope, run_id: 'run-b' } }]));
      const run = deliveries(() => reconcile(tmp));
      expect(run.out.out).toMatchObject({ newly_reconciled: 1, queue_drained: 1 });
      expect([...stateOf(tmp).claims.values()].map((c) => [c.suite, c.run_id, c.manifest_digest]).sort()).toEqual([
        ['gbrain-evals', 'run-1', entry.envelope.manifest_digest], ['gbrain-evals', 'run-own', expect.any(String)], ['gstack-evals', 'run-1', wrong.envelope.manifest_digest],
      ]);
      expect(queued(queueOf(tmp)).map((e) => e.envelope.run_id)).toEqual(['run-b']);
    });
  });

  test('no command or function works for another scope, and what is queued for one stays queued', () => {
    withRepo((tmp) => {
      const study = 'eval/reports/cat/receipt.json';
      enqueue(tmp, put(join(tmp, study), failing()));
      const [entry] = queued(queueOf(tmp));
      put(queueOf(tmp), lines([{ ...entry, envelope: { ...entry.envelope, scope: 'other-scope' } }]));
      const before = readFileSync(queueOf(tmp), 'utf8');
      const trial = join(tmp, 'trial/state.json');
      for (const argv of [['analyze', '--study', study], ['nightly-reconcile'], ['nightly-reconcile', '--state-file', trial, '--queue-file', queueOf(tmp)], ['weekly-synthesis']]) {
        const { out, sent } = deliveries(() => command(tmp, ...argv, '--scope', 'other-scope'));
        expect([out.exit, out.text, sent]).toEqual([1, 'unknown_option:--scope (this command has no such option; left unchanged)', []]);
      }
      expect([readFileSync(queueOf(tmp), 'utf8'), existsSync(trial), existsSync(join(home(tmp), 'state.json'))]).toEqual([before, false, false]);
      const theirs = { manifestPaths: [study], repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator(), scope: 'other-scope', queueFile: queueOf(tmp) };
      expect(() => reconcileNightlyMissingResults(theirs)).toThrow('scope_not_supported:other-scope');
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe(before);
      enqueue(tmp, put(join(tmp, 'eval/reports/own/receipt.json'), failing({ run_id: 'run-own' })));
      put(queueOf(tmp), lines(queued(queueOf(tmp)).slice(1)));
      const own = { studyPath: 'eval/reports/own/receipt.json', repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator() };
      expect([runAdapterOnStudy({ ...own, scope: 'other-scope' }).status, runAdapterOnStudy(own).status]).toEqual(['held_by_another_scope_or_suite', 'committed']);
    });
  });

  test('a label counts even when the result around it was rewritten, damaged or lies outside the repository', () => {
    const upserts = (sent: string[]) => sent.filter((s) => s.endsWith('upsert'));
    withRepo((tmp) => {
      const [repo, outside] = [join(tmp, 'repo'), join(tmp, 'outside/eval/reports/cat/receipt.json')];
      mkdirSync(repo);
      put(outside, failing({ run_id: undefined, audience_scopes: BOTH }));
      heldBack(() => reconcile(repo, '--reports-dir', join(tmp, 'outside')));
      put(outside, failing({ run_id: undefined, audience_scopes: ['nobody-knows-this'] }));
      expect(upserts(deliveries(() => reconcile(repo, '--reports-dir', join(tmp, 'outside'))).sent)).toEqual([]);
    });
    withRepo((tmp) => {
      const suites = [{ id: 'writers', items: 2, status: 'ran' }];
      const manifest = put(join(tmp, 'eval/reports/n/night.json'), night({ suites, audience_scopes: BOTH }));
      const rows = put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines(['1', '2'].map((i) => outcome(i, { pass: false, retrieved: 'all', delivered: 'partial' }))));
      heldBack(() => command(tmp, 'analyze', '--study', 'eval/reports/n/night.json'));
      expect(stateOf(tmp).outbox.length).toBe(2);
      put(manifest, night({ suites, audience_scopes: ['nobody-knows-this'] }));
      rmSync(rows);
      put(`${rows}.gz`, 'cut off');
      renameSync(join(tmp, 'eval/reports/n'), join(tmp, 'eval/reports/moved'));
      expect(upserts(deliveries(() => reconcile(tmp)).sent)).toEqual([]);
      renameSync(join(tmp, 'eval/reports/moved'), join(tmp, 'eval/reports/n'));
      expect(upserts(deliveries(() => reconcile(tmp)).sent)).toEqual([]);
    });
    // A label beside it counts too, also once the result itself is a link that is not followed.
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), failing());
      heldBack(() => command(tmp, 'analyze', '--study', 'eval/reports/cat/receipt.json'));
      renameSync(path, `${path}.txt`);
      symlinkSync('receipt.json.txt', path);
      put(path.replace('receipt.json', 'receipt-public.json'), failing({ run_id: 'run-1-public', redacted: true, audience_scopes: ['nobody-knows-this'] }));
      expect(upserts(deliveries(() => reconcile(tmp, '--reports-dir', 'nothing-here')).sent)).toEqual([]);
    });
    // Two copies of one run, read together the first time, restrict each other.
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/cat/receipt.json'), failing({ audience_scopes: BOTH }));
      put(join(tmp, 'eval/reports/other/receipt.json'), failing({ audience_scopes: ['nobody-knows-this'] }));
      expect(upserts(deliveries(() => reconcile(tmp)).sent)).toEqual([]);
    });
    // Two run IDs that look alike once cleaned up are still two runs.
    withRepo((tmp) => {
      const path = put(join(tmp, 'eval/reports/cat/receipt.json'), failing({ run_id: 'team/one', audience_scopes: LEADS_ONLY }));
      heldBack(() => command(tmp, 'analyze', '--study', 'eval/reports/cat/receipt.json'));
      put(path, receipt({ run_id: 'team-one', audience_scopes: LEADS_ONLY }));
      expect(upserts(deliveries(() => reconcile(tmp, '--reports-dir', 'nothing-here')).sent)).toEqual([]);
    });
  });

  test('a caller of the functions cannot add readers or deliver without asking', () => {
    const study = 'eval/reports/cat/receipt.json';
    const toLeads = (sent: string[]) => sent.filter((s) => s.includes('gbrain-evals-leads upsert'));
    withRepo((tmp) => {
      put(join(tmp, study), failing());
      for (const audiences of [LEADS_ONLY, BOTH]) {
        const { sent } = deliveries(() => [
          runAdapterOnStudy({ studyPath: study, repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator(), audiences }),
          reconcileNightlyMissingResults({ manifestPaths: [study], repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator(), audiences }),
        ]);
        expect(toLeads(sent)).toEqual([]);
      }
    });
    withRepo((tmp) => {
      const path = put(join(tmp, study), failing({ audience_scopes: LEADS_ONLY }));
      const kept = new GBrainFeatureFindingCoordinator();
      heldBack(() => (analyze(tmp, study, kept), command(tmp, 'analyze', '--study', study)));
      put(path, failing({ audience_scopes: MAINTAINERS_ONLY }));
      for (const coordinator of [kept, stateOf(tmp)]) {
        coordinator.consumerEnabled = true;
        const { out, sent } = deliveries(() => [coordinator.drainPendingOutbox(defaultAuthPolicy(), DEFAULT_SCOPE).applied, coordinator.applyOutboxRecord(coordinator.outbox[0]!, defaultAuthPolicy())]);
        expect([out, sent]).toEqual([[0, 'failed_closed'], []]);
      }
    });
    withRepo((tmp) => {
      put(join(tmp, study), failing({ audience_scopes: LEADS_ONLY }));
      const coordinator = new GBrainFeatureFindingCoordinator();
      addAsPeer(tmp, study, coordinator);
      expect(deliveries(() => coordinator.drainPendingOutbox(defaultAuthPolicy(), DEFAULT_SCOPE)).sent).toEqual([]);
      expect(coordinator.weeklyCrossSuiteSynthesis(DEFAULT_SCOPE, LEADS_ONLY[0]!, defaultAuthPolicy())).toEqual([]);
    });
  });

  test('the output quotes nothing from a result that maintainers may not read or nobody could parse', () => {
    withRepo((tmp) => {
      const body = { n_total: 10, n_scored: 1, data: { rows: [{ id: 'a', pass: false }], findings: ['theirs'] } };
      for (const [dir, over] of [['unlabelled', {}], ['leads', { audience_scopes: LEADS_ONLY }], ['unknown', { audience_scopes: ['nobody-knows-this'] }]] as const) {
        put(join(tmp, 'scratch', dir, 'receipt.json'), receipt({ run_id: `run-${dir}`, ...body, ...over }));
      }
      put(join(tmp, 'scratch/broken/receipt.json'), '{"run_id": secretword}');
      const { text, out } = reconcile(tmp, '--reports-dir', 'scratch');
      expect(out.results.filter((r: Json) => r.why).map((r: Json) => r.why)).toEqual(Array(3).fill(['not_shown: maintainers may not read this result']));
      expect(text).toContain('error:not_valid_json');
      expect(text).not.toContain('secretword');
      const broken = command(tmp, 'analyze', '--study', 'scratch/broken/receipt.json');
      expect([broken.exit, broken.text]).toEqual([1, 'not_valid_json: (the result cannot be read; left unchanged)']);
    });
  });

  test('the off switch stops every command that reads results, before it reads or writes anything', () => {
    withRepo((tmp) => {
      const study = 'eval/reports/cat/receipt.json';
      enqueue(tmp, put(join(tmp, study), failing({ audience_scopes: BOTH })));
      command(tmp, 'analyze', '--study', study);
      enqueue(tmp, put(join(tmp, 'eval/reports/two/receipt.json'), receipt({ run_id: 'run-2' })));
      const files = () => readdirSync(home(tmp)).sort().map((f) => [f, readFileSync(join(home(tmp), f), 'utf8')]);
      const before = files();
      // Reading this one would stop with an error.
      put(join(tmp, 'eval/reports/broken/receipt.json'), '{broken');
      const trial = join(tmp, 'trial/state.json');
      process.env.EVAL_FEATURE_FINDING_DISABLED = '1';
      try {
        for (const argv of [
          ['nightly-reconcile'], ['nightly-reconcile', '--take-over-queue', '--state-file', trial], ['weekly-synthesis'],
          ['analyze', '--study', study], ['analyze', '--study', 'eval/reports/broken/receipt.json', '--state-file', trial],
        ]) {
          const { out, sent } = deliveries(() => command(tmp, ...argv));
          expect([argv[0], out.exit, JSON.parse(out.text), sent]).toEqual([argv[0], 0, {
            switched_off: true, command: argv[0], reason: 'EVAL_FEATURE_FINDING_DISABLED=1: read no results, wrote nothing and left the queue as it is',
          }, []]);
        }
      } finally {
        process.env.EVAL_FEATURE_FINDING_DISABLED = '';
      }
      expect(files()).toEqual(before);
      expect(existsSync(join(tmp, 'trial'))).toBe(false);
      rmSync(join(tmp, 'eval/reports/broken'), { recursive: true });
      expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { newly_reconciled: 1, queue_drained: 2 } });
    });
  });

  test('the strictest label of all files of a result decides who may read it, whichever file or folder is asked for', () => {
    const raw = 'eval/reports/cat/receipt.json';
    const copy = 'eval/reports/cat/receipt-public.json';
    const study = 'docs/benchmarks/study/report.json';
    const row = lines([{ arm: 'gbrain', score: { success: false, output_leak: true }, run: { stop: 'submitted', tool_calls: [] } }]);
    const redacted = { run_id: 'run-1-public', redacted: true };
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['the raw receipt is for leads', { [raw]: failing({ audience_scopes: LEADS_ONLY }), [copy]: failing(redacted) }, LEADS_ONLY],
      ['the raw receipt has an unknown label', { [raw]: failing({ audience_scopes: ['nobody-knows-this'] }), [copy]: failing({ ...redacted, audience_scopes: BOTH }) }, []],
      ['the raw receipt cannot be read', { [raw]: '{broken', [copy]: failing({ ...redacted, audience_scopes: BOTH }) }, []],
      ['the public copy is for leads', { [raw]: failing({ audience_scopes: MAINTAINERS_ONLY }), [copy]: failing({ ...redacted, audience_scopes: LEADS_ONLY }) }, []],
      ['only the public copy is for maintainers', { [raw]: failing({ audience_scopes: BOTH }), [copy]: failing({ ...redacted, audience_scopes: MAINTAINERS_ONLY }) }, MAINTAINERS_ONLY],
      ['both are for both', { [raw]: failing({ audience_scopes: BOTH }), [copy]: failing({ ...redacted, audience_scopes: BOTH }) }, BOTH],
      ['a study report beside a receipt for leads', { 'eval/reports/cat/report.json': { experiment_id: 'study' }, 'eval/reports/cat/records/results.jsonl': row, [raw]: failing({ audience_scopes: LEADS_ONLY }) }, LEADS_ONLY],
      ['a study summary with its own label', { 'eval/reports/cat/report.json': { experiment_id: 'study', audience_scopes: LEADS_ONLY } }, LEADS_ONLY],
      ['a published report beside a receipt for maintainers', { [study]: { experiment_id: 'study' }, 'docs/benchmarks/study/records/results.jsonl': row, 'docs/benchmarks/study/receipt.json': receipt({ audience_scopes: MAINTAINERS_ONLY }) }, MAINTAINERS_ONLY],
    ];
    for (const [name, files, allowed] of cases) {
      withRepo((tmp) => {
        for (const [path, body] of Object.entries(files)) put(join(tmp, path), body);
        for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'publish']]) execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
        const asked = [...Object.keys(files).filter((f) => f.endsWith('.json') && files[f] !== '{broken'), dirname(Object.keys(files)[0]!)];
        for (const [i, path] of asked.entries()) {
          if (name === 'the raw receipt cannot be read' && path === dirname(raw)) continue;
          const { out, sent } = deliveries(() => command(tmp, 'analyze', '--study', path, '--state-file', join(tmp, `trial-${i}/state.json`)));
          const { audiences, record } = JSON.parse(out.text) as { audiences?: string[]; record?: unknown };
          const extra = [...(audiences ?? []), ...sent.filter((s) => s.endsWith('upsert')).map((s) => s.split(' ')[1]!), ...(record ? MAINTAINERS_ONLY : [])].filter((a) => !allowed.includes(a));
          expect({ name, path, extra }).toEqual({ name, path, extra: [] });
          if (allowed.length > 0 && (files[path] as Json | undefined)?.audience_scopes) expect({ name, path, audiences }).toEqual({ name, path, audiences: allowed });
        }
      });
    }
  });

  test('a result handled for another scope at the moment its owner is looked up is still found to be theirs', () => {
    const study = 'eval/reports/cat/receipt.json';
    const reads: Array<[string, (tmp: string) => unknown]> = [
      ['analyze', (tmp) => command(tmp, 'analyze', '--study', study, '--state-file', join(tmp, 'trial/state.json')).exit],
      ['reconcile', (tmp) => reconcile(tmp, '--state-file', join(tmp, 'trial/state.json')).out.newly_reconciled],
      ['the adapter', (tmp) => analyze(tmp, study).status],
    ];
    for (const [name, read, elsewhere] of reads.flatMap(([n, r]) => [[n, r, false], [n, r, true]] as const)) {
      withRepo((tmp) => {
        enqueue(tmp, put(join(tmp, study), failing()));
        const mine = readFileSync(queueOf(tmp), 'utf8');
        heldBack(() => handleForOtherScope(tmp));
        const state = join(home(tmp), 'state.json');
        const handled = join(tmp, 'handled.json');
        renameSync(state, handled);
        put(queueOf(tmp), mine);
        queueForOtherScope(tmp);
        // With the queue in a folder of its own, the state's folder may not exist yet.
        const queue = elsewhere ? join(tmp, 'shared/pending-queue.jsonl') : queueOf(tmp);
        if (elsewhere) {
          put(queue, readFileSync(queueOf(tmp), 'utf8'));
          rmSync(home(tmp), { recursive: true });
          process.env.EVAL_FEATURE_FINDING_QUEUE_DIR = dirname(queue);
        }
        const load = GBrainFeatureFindingCoordinator.loadFromFile;
        let handledNow = false;
        const spy = spyOn(GBrainFeatureFindingCoordinator, 'loadFromFile').mockImplementation((file: string) => {
          const loaded = load.call(GBrainFeatureFindingCoordinator, file);
          if (file !== state || handledNow) return loaded;
          handledNow = true;
          // Another process saves its claim and then empties the queue, as soon as it gets the state file's lock.
          execFileSync(process.execPath, ['-e', `
            const { withFileLock } = await import(${JSON.stringify(join(HERE, '../../receipt.ts'))});
            const { copyFileSync, writeFileSync } = await import('node:fs');
            try {
              withFileLock(${JSON.stringify(`${state}.lock`)}, () => {
                copyFileSync(${JSON.stringify(handled)}, ${JSON.stringify(state)});
                writeFileSync(${JSON.stringify(queue)}, '');
              }, 200);
            } catch {}
          `]);
          return loaded;
        });
        try {
          const { out, sent } = deliveries(() => read(tmp));
          expect([name, elsewhere, handledNow, out, sent]).toEqual([name, elsewhere, true, { analyze: 1, reconcile: 0, 'the adapter': 'held_by_another_scope_or_suite' }[name], []]);
        } finally {
          spy.mockRestore();
          delete process.env.EVAL_FEATURE_FINDING_QUEUE_DIR;
        }
      });
    }
  });

  test('a damaged, incomplete or invalid queue line stops both commands and stays until a person deletes it', () => {
    const study = 'eval/reports/cat/receipt.json';
    const cutShort = (line: string) => line.slice(0, -60);
    const change = (over: Json) => (line: string) => {
      const entry = JSON.parse(line) as { envelope: Json };
      return JSON.stringify({ ...entry, envelope: { ...entry.envelope, ...over } });
    };
    const identity = ['scope', 'suite', 'run_id', 'authoritative_revision', 'evidence_digest', 'manifest_digest', 'verdict_digest'];
    const damages: Array<[string, string, (line: string) => string]> = [
      ['pending-queue.jsonl', 'error:corrupt_queue_entry', cutShort],
      ['damaged-queue.jsonl', 'error:corrupt_queue_entry', cutShort],
      ...identity.map((field): (typeof damages)[number] => ['pending-queue.jsonl', 'error:corrupt_queue_entry', change({ [field]: undefined })]),
      ['pending-queue.jsonl', 'error:invalid_queue_entry', change({ producer_id: 'someone-else' })],
      ['pending-queue.jsonl', 'error:invalid_queue_entry', change({ manifest_digest: 'not-a-digest' })],
    ];
    for (const [file, status, damage] of damages) {
      for (const line of ['theirs', 'ours']) {
        withRepo((tmp) => {
          const damaged = join(home(tmp), file);
          enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), failing()));
          if (line === 'theirs') queueForOtherScope(tmp);
          const cut = damage(readFileSync(queueOf(tmp), 'utf8').trim());
          rmSync(queueOf(tmp));
          put(damaged, `${cut}\n`);
          // The hook still queues, also a result whose own entry is the damaged one.
          expect(enqueue(tmp, join(tmp, 'eval/reports/cat/receipt.json')).reason).toBe(status.includes('corrupt') || line === 'theirs' ? 'enqueued' : 'already_queued_duplicate');
          enqueue(tmp, put(join(tmp, 'eval/reports/two/receipt.json'), failing({ run_id: 'run-2' })));
          const files = () => readdirSync(home(tmp)).filter((f) => f.endsWith('.jsonl') || f === 'state.json').sort().map((f) => [f, readFileSync(join(home(tmp), f), 'utf8')]);
          const before = files();
          for (const flags of [[], ['--state-file', join(tmp, 'trial/state.json')]]) {
            for (const study of ['cat', 'two']) {
              const refused = deliveries(() => command(tmp, 'analyze', '--study', `eval/reports/${study}/receipt.json`, ...flags));
              expect([refused.out.exit, refused.out.text.split(':')[0], refused.sent]).toEqual([1, 'held_by_another_scope_or_suite', []]);
            }
            const { out, sent } = deliveries(() => reconcile(tmp, ...flags));
            expect([out.exit, out.out.stopped, out.out.results, out.out.scanned, sent]).toEqual([1, true, [{ path: damaged, status: status.includes('invalid') && line === 'theirs' ? 'error:queued_for_another_scope' : status }], 0, []]);
          }
          expect(files()).toEqual(before);
          // Once a person has deleted the line, everything that was queued meanwhile is handled.
          put(damaged, readFileSync(damaged, 'utf8').replace(`${cut}\n`, ''));
          expect(reconcile(tmp)).toMatchObject({ exit: 0, out: { stopped: false, newly_reconciled: 2, failed: 0 } });
          expect(readFileSync(queueOf(tmp), 'utf8')).toBe('');
        });
      }
    }
  });

  test('a drain removes exactly the entries that were handled', () => {
    withRepo((tmp) => {
      enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), failing()));
      const [entry] = queued(queueOf(tmp));
      const others = [{ suite: 'gstack-evals' }, { scope: 'other-scope' }, { authoritative_revision: 'rev-0002' }, { manifest_digest: undefined }, { producer_id: 'someone-else' }]
        .map((over) => ({ ...entry, envelope: { ...entry.envelope, ...over } }));
      const { drained_entries } = reconcileNightlyMissingResults({ manifestPaths: [], repoRoot: tmp, coordinator: new GBrainFeatureFindingCoordinator(), queueFile: queueOf(tmp), deferQueueCommit: true });
      // Other lines for the same result arrive before the drain.
      put(queueOf(tmp), lines([others[0], entry, ...others.slice(1)] as Json[]));
      expect(commitQueueDrain(queueOf(tmp), drained_entries)).toBe(1);
      expect(readFileSync(queueOf(tmp), 'utf8')).toBe(lines(others));
    });
  });

  test('the hook queues no link, because what lies beside it can restrict its readers', () => {
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/store/actual.json'), failing({ audience_scopes: BOTH }));
      put(join(tmp, 'eval/reports/x/receipt-public.json'), failing({ redacted: true, audience_scopes: ['nobody-knows-this'] }));
      symlinkSync('../store/actual.json', join(tmp, 'eval/reports/x/receipt.json'));
      expect(enqueue(tmp, join(tmp, 'eval/reports/x/receipt.json'))).toMatchObject({ enqueued: false, reason: 'link_not_followed' });
      expect(existsSync(queueOf(tmp))).toBe(false);
      expect(deliveries(() => reconcile(tmp)).sent).toEqual([]);
    });
  });

  test('the output names no result that may be another scope\'s', () => {
    const study = 'eval/reports/private-study/receipt.json';
    const holders: Array<[string, (tmp: string) => void]> = [
      ['queued', (tmp) => void queueForOtherScope(tmp)],
      ['handled', handleForOtherScope],
      ['queued on a damaged line', (tmp) => (queueForOtherScope(tmp), void put(queueOf(tmp), readFileSync(queueOf(tmp), 'utf8').replace(/"study_rel_path".*/, '')))],
    ];
    const changes: Array<[string, (path: string) => void]> = [
      ['unchanged', () => {}],
      ['unreadable', (path) => void put(path, '{broken')],
      ['a link to nothing', (path) => (rmSync(path), symlinkSync('nothing', path))],
      ['a link to another file', (path) => (renameSync(path, `${path}.txt`), symlinkSync('receipt.json.txt', path))],
      ['a study folder', (path) => (put(join(dirname(path), 'report.json'), {}), void put(join(dirname(path), 'records/results.jsonl'), ''))],
      ['a night that never ended', (path) => (rmSync(path), void put(join(dirname(path), 'night.json'), { schema: 'nightly-night/1' }))],
    ];
    for (const [holder, hold] of holders) {
      for (const [change, apply] of changes) {
        withRepo((tmp) => {
          const path = put(join(tmp, study), failing());
          enqueue(tmp, path);
          hold(tmp);
          apply(path);
          const { out, sent } = deliveries(() => reconcile(tmp));
          expect([holder, change, out.text.includes('private-study'), out.out.others_may_hold_results, sent]).toEqual([holder, change, false, true, []]);
        });
      }
    }
  });

  test('a result that is no longer published stops being readable for leads, also in a process that has seen it published', () => {
    const study = 'docs/benchmarks/e/receipt.json';
    const reads: Array<[string, (tmp: string) => readonly string[]]> = [
      ['the adapter', (tmp) => analyze(tmp, study).audiences ?? []],
      ['the parser', (tmp) => parseRepoStudyArtifact(study, tmp).audiences ?? []],
      ['the reconcile function', (tmp) => {
        const coordinator = new GBrainFeatureFindingCoordinator();
        reconcileNightlyMissingResults({ manifestPaths: [study], coordinator, repoRoot: tmp });
        return [...coordinator.findings.values()].flatMap((f) => f.audiences);
      }],
      ['the weekly function', (tmp) => runWeeklyCrossSuiteSynthesis({
        coordinator: stateOf(tmp), repoRoot: tmp, scope: DEFAULT_SCOPE, requiredCommonAudience: LEADS_ONLY[0]!, auth: defaultAuthPolicy(),
      }).recurring_mechanisms.length > 0 ? BOTH : MAINTAINERS_ONLY],
    ];
    for (const [name, read] of reads) {
      withRepo((tmp) => {
        const git = (...args: string[]) => void execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
        put(join(tmp, study), failing());
        git('init', '-q');
        git('add', '-A');
        git('commit', '-qm', 'publish');
        if (name === 'the weekly function') {
          const coordinator = new GBrainFeatureFindingCoordinator();
          analyze(tmp, study, coordinator);
          addAsPeer(tmp, study, coordinator);
          saveState(tmp, coordinator);
        }
        expect([name, [...read(tmp)].sort()]).toEqual([name, BOTH]);
        git('rm', '-q', '--cached', study);
        git('commit', '-qm', 'unpublish');
        expect([name, read(tmp)]).toEqual([name, MAINTAINERS_ONLY]);
      });
    }
  });

  test('an option a command does not know or cannot read stops it before it reads or writes anything', () => {
    withRepo((tmp) => {
      enqueue(tmp, put(join(tmp, 'eval/reports/cat/receipt.json'), failing()));
      const trial = join(tmp, 'trial/state.json');
      const before = readFileSync(queueOf(tmp), 'utf8');
      const untouched = () => expect([readFileSync(queueOf(tmp), 'utf8'), existsSync(join(home(tmp), 'state.json')), existsSync(dirname(trial))]).toEqual([before, false, false]);
      const refused: Array<[string, string[]]> = [
        ['unknown_option:--state-fil', ['nightly-reconcile', '--state-fil', trial]],
        ['unknown_option:--statefile', ['nightly-reconcile', `--statefile=${trial}`]],
        ['unknown_option:--dry-run', ['nightly-reconcile', '--dry-run']],
        ['unknown_option:trial', ['nightly-reconcile', 'trial']],
        ['unknown_option:--queue-file', ['analyze', '--study', 'eval/reports/cat/receipt.json', '--queue-file', trial]],
        ['unknown_option:--scope', ['nightly-reconcile', '--scope=other-scope']],
        ['repeated_option:--state-file', ['nightly-reconcile', '--state-file', trial, `--state-file=${trial}`]],
        ['option_needs_a_value:--state-file', ['nightly-reconcile', '--state-file=']],
        ['option_needs_a_value:--state-file', ['nightly-reconcile', '--state-file', '--take-over-queue']],
        ['option_needs_a_value:--audience', ['weekly-synthesis', '--audience']],
        ['option_takes_no_value:--take-over-queue', ['nightly-reconcile', '--take-over-queue=no']],
      ];
      for (const [message, [cmd, ...rest]] of refused) {
        const { out, sent } = deliveries(() => command(tmp, cmd!, ...rest));
        expect([rest, out.exit, out.text.split(' ')[0], sent]).toEqual([rest, 1, message, []]);
        untouched();
      }
      // The form with an equals sign means the same as the one without.
      expect(command(tmp, 'weekly-synthesis', '--audience=unknown-reader')).toEqual({ exit: 1, text: 'unauthorized_audience:unknown-reader' });
      expect(reconcile(tmp, `--state-file=${trial}`).exit).toBe(0);
      expect([existsSync(trial), readFileSync(queueOf(tmp), 'utf8'), existsSync(join(home(tmp), 'state.json'))]).toEqual([true, before, false]);
      expect(command(tmp, 'analyze', '--study=eval/reports/cat/receipt.json').exit).toBe(0);
    });
  });

  test('a result, label or lock that is a link out of the repository or a pipe is not opened', () => {
    withRepo((tmp) => {
      const repo = join(tmp, 'repo');
      put(join(repo, 'eval/reports/cat/receipt.json'), failing({ audience_scopes: MAINTAINERS_ONLY }));
      const outside = put(join(tmp, 'elsewhere.json'), failing({ audience_scopes: [] }));
      mkdirSync(join(repo, 'eval/reports/link'));
      symlinkSync(outside, join(repo, 'eval/reports/link/receipt.json'));
      // Inside the repository a link would hide the label that lies beside it.
      put(join(repo, 'eval/reports/linked/receipt-public.json'), failing({ run_id: 'run-linked', redacted: true, audience_scopes: ['nobody-knows-this'] }));
      symlinkSync('../cat/receipt.json', join(repo, 'eval/reports/linked/receipt.json'));
      for (const path of ['eval/reports/linked', 'eval/reports/linked/receipt.json', 'eval/reports/linked/receipt-public.json']) {
        const { out, sent } = deliveries(() => command(repo, 'analyze', '--study', path, '--state-file', join(tmp, 'trial/state.json')));
        expect([path, out.text.includes('privacy'), sent]).toEqual([path, false, []]);
      }
      put(join(repo, 'eval/reports/beside/receipt-public.json'), failing({ run_id: 'run-beside', redacted: true, audience_scopes: BOTH }));
      execFileSync('mkfifo', [join(repo, 'eval/reports/beside/receipt.json')]);
      mkdirSync(join(repo, 'eval/reports/pipe'));
      execFileSync('mkfifo', [join(repo, 'eval/reports/pipe/receipt.json')]);
      // A child with a time limit, because opening a pipe can block forever.
      const child = Bun.spawnSync([process.execPath, join(HERE, '../cli.ts'), 'nightly-reconcile', '--repo-root', repo], { timeout: 20_000, env: { ...process.env, EVAL_FEATURE_FINDING_DISABLED: '' } });
      const out = JSON.parse(child.stdout.toString()) as { newly_reconciled: number; results: Array<{ path: string; status: string }> };
      expect(out.newly_reconciled).toBe(3);
      expect([...stateOf(repo).claims.values()].map((c) => c.run_id).sort()).toEqual(['run-1', 'run-beside', 'run-linked']);
      expect([...stateOf(repo).findings.values()].flatMap((f) => f.audiences)).toEqual(MAINTAINERS_ONLY);
    });
    for (const suffix of ['.lock', '.lock.guard']) {
      withRepo((tmp) => {
        put(join(tmp, 'eval/reports/cat/receipt.json'), failing());
        const victim = put(join(tmp, 'victim'), 'kept');
        mkdirSync(home(tmp), { recursive: true });
        symlinkSync(victim, join(home(tmp), `state.json${suffix}`));
        for (const argv of [['nightly-reconcile'], ['analyze', '--study', 'eval/reports/cat/receipt.json']]) {
          expect(command(tmp, ...argv)).toMatchObject({ exit: 1, text: expect.stringContaining('state_path_not_a_regular_file') });
        }
        expect(readFileSync(victim, 'utf8')).toBe('kept');
      });
    }
  });

  test('new and old results are told apart by when their run finished', () => {
    withRepo((tmp) => {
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
      for (const [i, [name, times]] of cases.entries()) {
        const path = put(join(tmp, 'eval/reports', name, 'receipt.json'), receipt({ run_id: `run-${i}`, ...times }));
        if (i % 2 === 0) enqueue(tmp, path);
      }
      const { exit, out } = reconcile(tmp);
      expect([exit, out.newly_reconciled]).toEqual([0, cases.length]);
      const pathsOf = (age: string) => cases.filter(([, , a]) => a === age).map(([name]) => `eval/reports/${name}/receipt.json`).sort();
      for (const age of ['new', 'old', 'age_unknown']) {
        const listed = out.newly_reconciled_by_age[age];
        expect([age, listed.count, [...listed.paths].sort()]).toEqual([age, pathsOf(age).length, pathsOf(age)]);
        expect(out.results.filter((r: Json) => r.age === age).map((r: Json) => r.path).sort()).toEqual(pathsOf(age));
      }
      // A result an earlier run used is never new again, not even when a newer adapter analyzes it once more.
      const none = Array(3).fill({ count: 0, paths: [] });
      for (let run = 0; run < 7; run++) {
        const again = reconcile(tmp).out;
        expect([Object.values(again.newly_reconciled_by_age), again.results.filter((r: Json) => 'age' in r)]).toEqual([none, []]);
      }
      const state = stateOf(tmp);
      for (const c of state.claims.values()) if (c.active_generation) c.active_generation = c.active_generation.replace(/\d+$/, '0');
      state.saveToFile(join(home(tmp), 'state.json'));
      const newer = reconcile(tmp).out;
      expect([newer.newly_reconciled, newer.newly_reconciled_by_age.new.count]).toEqual([cases.length, 0]);
      expect(newer.newly_reconciled_by_age.old.count).toBe(pathsOf('new').length + pathsOf('old').length);
    });
    // One that analyze used is not new to reconcile either.
    withRepo((tmp) => {
      put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', finished_at: new Date().toISOString() }));
      command(tmp, 'analyze', '--study', 'eval/reports/cat/receipt.json');
      expect(reconcile(tmp).out.newly_reconciled_by_age.new.count).toBe(0);
    });
  });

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
      withRepo((tmp) => {
        put(join(tmp, 'eval/reports/cat/receipt.json'), receipt({ run_id: 'run-1', ...over }));
        const [result] = reconcile(tmp).out.results;
        expect([name, result.status]).toEqual([name, reason === null ? CLEAN : UNKNOWN]);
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
      withRepo((tmp) => {
        put(join(tmp, 'eval/reports/n/night.json'), night('suites' in planned ? planned : { suites: [planned] }));
        put(join(tmp, 'eval/reports/n/outcomes.jsonl'), lines(rows));
        const [result] = reconcile(tmp).out.results;
        expect([name, result.status]).toEqual([name, reason === null ? CLEAN : UNKNOWN]);
        if (reason !== null) expect(result.why.join('\n')).toContain(reason);
      });
    }
    const answer = { answer_id: 'a', question_id: 'q', reader: 'r', system: 'gbrain', outcome: 'scored', stop_reason: 'submitted' };
    for (const [answers, harness_failures, expected] of [[[answer], 0, CLEAN], [[answer, answer], 0, UNKNOWN], [[answer], 1, UNKNOWN]] as const) {
      withRepo((tmp) => {
        const files = { 'cells/c/answers.ndjson': lines([...answers]), 'cells/c/judgments.ndjson': lines([{ answer_id: 'a', view: 'gating', judge_replicate: 0, outcome: 'scored', score: 1 }]) };
        for (const [file, text] of Object.entries(files)) put(join(tmp, 'eval/reports/w', file), text);
        put(join(tmp, 'eval/reports/w/settled.json'), {
          schema: 'gbrain-evals/weekly-line-settled/v1', run_id: 'wl-1', week: '2026-W52', no_point: null, gbrain: { release: '0.60', commit: '1234567' },
          worlds: ['w'], steps: { cells: 1, rereads: 0, judgments: 1, harness_failures }, records: Object.entries(files).map(([file, text]) => ({ file, sha256: sha(text) })),
        });
        expect(reconcile(tmp).statuses).toEqual([expected]);
      });
    }
  });
});

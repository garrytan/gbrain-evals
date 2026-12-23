import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertPreregisteredJudgeModels,
  attestIfGiven,
  attestCountedRunWithJudges,
  attestPreregistration,
  checkOrder,
  matchJudgeModelId,
  matchesPreregisteredJudges,
  normalizeJudgeModelId,
} from '../../eval/runner/prereg.ts';

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prereg-'));
  const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  return dir;
}

function commit(dir: string, file: string, body: string, message: string): string {
  writeFileSync(join(dir, file), body);
  execFileSync('git', ['add', file], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

const entry = { id: 'x', preregistration: 'docs/x-prereg.md', results: ['docs/x-receipt*.json'] };

describe('checkOrder', () => {
  test('passes when the preregistration is committed before the receipt', () => {
    const dir = repo();
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    commit(dir, 'docs/x-receipt.json', '{}', 'receipt');
    expect(checkOrder([entry], dir)).toEqual([]);
  });

  test('fails when the receipt lands in the same commit as the preregistration', () => {
    const dir = repo();
    writeFileSync(join(dir, 'docs/x-prereg.md'), 'rule');
    writeFileSync(join(dir, 'docs/x-receipt.json'), '{}');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'both'], { cwd: dir });
    expect(checkOrder([entry], dir).map(p => p.file)).toEqual(['docs/x-receipt.json']);
  });

  test('fails when the receipt predates the preregistration', () => {
    const dir = repo();
    commit(dir, 'docs/x-receipt.json', '{}', 'receipt');
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    expect(checkOrder([entry], dir)).toHaveLength(1);
  });

  test('fails when the preregistration is missing', () => {
    const dir = repo();
    commit(dir, 'docs/x-receipt.json', '{}', 'receipt');
    expect(checkOrder([entry], dir)[0]!.problem).toContain('not committed');
  });

  test('fails when a receipt attestation names another preregistration', () => {
    const dir = repo();
    const pre = commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    commit(dir, 'docs/x-receipt.json', JSON.stringify({ preregistration_attestation: { preregistration: 'docs/other.md', preregistration_commit: pre } }), 'receipt');
    expect(checkOrder([entry], dir)[0]!.problem).toContain('expected docs/x-prereg.md');
  });
});

describe('attestPreregistration', () => {
  test('refuses an uncommitted preregistration', () => {
    const dir = repo();
    commit(dir, 'README', 'r', 'init');
    writeFileSync(join(dir, 'docs/x-prereg.md'), 'rule');
    expect(() => attestPreregistration('docs/x-prereg.md', dir)).toThrow(/uncommitted|not committed/);
  });

  test('refuses a preregistration that is not on origin', () => {
    const dir = repo();
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    expect(() => attestPreregistration('docs/x-prereg.md', dir)).toThrow(/not on origin/);
  });

  test('attests a pushed preregistration', () => {
    const remote = mkdtempSync(join(tmpdir(), 'prereg-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = repo();
    const pre = commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir });
    execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir });
    const a = attestPreregistration('docs/x-prereg.md', dir, new Date('2026-10-06T00:00:00Z'));
    expect(a.preregistration_commit).toBe(pre);
    expect(a.on_origin).toBe(true);
  });

  test('refuses a run whose registry entry, registered on or after the gpt-4o suspension, names gpt-4o', () => {
    const remote = mkdtempSync(join(tmpdir(), 'prereg-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = repo();
    mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
    const registry = (models: unknown[]) => JSON.stringify({ schema_version: 1, experiments: [{ id: 'x', preregistration: 'docs/x-prereg.md', results: ['docs/x/**'], registered: '2026-11-21', models }] });
    commit(dir, 'docs/benchmarks/preregistrations.json', registry([{ model: 'openai:gpt-4o-2024-08-06', role: 'judge' }]), 'registry');
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir });
    execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir });
    expect(() => attestPreregistration('docs/x-prereg.md', dir)).toThrow(/registry entry x refuses this run: models\[0\]: openai:gpt-4o-2024-08-06: gpt-4o and gpt-4o-mini are suspended for new campaigns from 2026-11-21/);
    expect(() => attestPreregistration('./docs/x-prereg.md', dir)).toThrow(/registry entry x refuses this run/);
    writeFileSync(join(dir, 'docs/benchmarks/preregistrations.json'), registry([{ model: 'gpt-6.2-sol', role: 'judge' }, { model: 'gpt-4o-mini', role: 'system-internal', system: 'memory-bank' }]));
    expect(attestPreregistration('docs/x-prereg.md', dir).on_origin).toBe(true);
  });

  test('refuses a preregistration first committed on or after the suspension with no registry entry, and passes an older one', () => {
    const remote = mkdtempSync(join(tmpdir(), 'prereg-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = repo();
    mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
    commit(dir, 'docs/benchmarks/preregistrations.json', JSON.stringify({ schema_version: 1, experiments: [] }), 'registry');
    const old = { ...process.env, GIT_COMMITTER_DATE: '2026-11-01T12:00:00Z', GIT_AUTHOR_DATE: '2026-11-01T12:00:00Z' };
    writeFileSync(join(dir, 'docs/old-prereg.md'), 'rule');
    execFileSync('git', ['add', 'docs/old-prereg.md'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'old prereg'], { cwd: dir, env: old });
    const late = { ...process.env, GIT_COMMITTER_DATE: '2026-11-21T12:00:00Z', GIT_AUTHOR_DATE: '2026-11-21T12:00:00Z' };
    writeFileSync(join(dir, 'docs/new-prereg.md'), 'rule');
    execFileSync('git', ['add', 'docs/new-prereg.md'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'new prereg'], { cwd: dir, env: late });
    writeFileSync(join(dir, 'docs/old-prereg-addenda.md'), 'amendment');
    execFileSync('git', ['add', 'docs/old-prereg-addenda.md'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'old prereg addenda'], { cwd: dir, env: late });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir });
    execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir });
    expect(() => attestPreregistration('docs/new-prereg.md', dir)).toThrow(/preregistration docs\/new-prereg.md, first committed 2026-11-21, has no registry entry/);
    expect(attestPreregistration('docs/old-prereg.md', dir).on_origin).toBe(true);
    expect(attestPreregistration('docs/old-prereg-addenda.md', dir).on_origin).toBe(true);
  });
});

// Value: protects=private runs start with no registry entry, and a named preregistration is still checked; fails_when=a run with none refuses, or a bad one is taken for a private run; why_new=runners stopped refusing a missing preregistration on 2026-12-23; seam=real git repositories
describe('attestIfGiven', () => {
  test('no preregistration is a private run; a named one must still attest', () => {
    const dir = repo();
    expect(attestIfGiven(undefined, dir)).toBeNull();
    writeFileSync(join(dir, 'docs/x-prereg.md'), 'rule');
    expect(() => attestIfGiven('docs/x-prereg.md', dir)).toThrow(/uncommitted|not committed/);
    expect(() => attestIfGiven('docs/none.md', dir)).toThrow(/does not exist/);
  });

  test('a preregistered run refuses to resume from private results', () => {
    const dir = repo();
    const remote = mkdtempSync(join(tmpdir(), 'prereg-remote-'));
    execFileSync('git', ['init', '-q', '--bare'], { cwd: remote });
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir, stdio: 'ignore' });
    const out = join(dir, 'out');
    expect(attestIfGiven('docs/x-prereg.md', dir, out)?.on_origin).toBe(true);
    expect(attestIfGiven(undefined, dir, out)).toBeNull();
    expect(() => attestIfGiven('docs/x-prereg.md', dir, out)).toThrow(/holds results of a private run/);
    expect(attestIfGiven('docs/x-prereg.md', dir, join(dir, 'fresh'))?.on_origin).toBe(true);
  });
});

describe('judge model ID matching and assertPreregisteredJudgeModels', () => {
  function manifestRepo(experiments: unknown[]): { dir: string; push: () => void } {
    const remote = mkdtempSync(join(tmpdir(), 'prereg-judge-remote-'));
    execFileSync('git', ['init', '-q', '--bare', remote]);
    const dir = repo();
    mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
    commit(dir, 'docs/benchmarks/preregistrations.json', JSON.stringify({ schema_version: 1, experiments }), 'registry');
    commit(dir, 'docs/x-prereg.md', 'rule', 'prereg');
    commit(dir, 'docs/x-prereg-addenda.md', 'addendum', 'addendum');
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
    const push = () => {
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir });
      execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir });
    };
    push();
    return { dir, push };
  }

  test('normalizeJudgeModelId and matchJudgeModelId handle provider prefixes without weakening version or tier identity', () => {
    expect(normalizeJudgeModelId('openai:gpt-6.2-astra')).toBe('gpt-6.2-astra');
    expect(normalizeJudgeModelId('anthropic:claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeJudgeModelId('google/gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeJudgeModelId('gemini:gemini-4-neon')).toBe('gemini-4-neon');

    expect(matchJudgeModelId('openai:gpt-6.2-astra', 'gpt-6.2-astra')).toBe('exact');
    expect(matchJudgeModelId('google:gemini-4-neon', 'gemini:gemini-4-neon')).toBe('exact');
    expect(matchJudgeModelId('anthropic:claude-opus-5-5', 'CLAUDE-OPUS-5-5')).toBe('exact');

    // Conflicting explicit providers fail closed.
    expect(matchJudgeModelId('openai:gpt-6.2-astra', 'anthropic:gpt-6.2-astra')).toBe('none');

    // Version, family, and tier changes never match.
    expect(matchJudgeModelId('claude-opus-5-5', 'claude-opus-5')).toBe('none');
    expect(matchJudgeModelId('claude-opus-5', 'claude-opus-5-5')).toBe('none');
    expect(matchJudgeModelId('claude-opus-5-5', 'claude-sonnet-5-5')).toBe('none');
    expect(matchJudgeModelId('gpt-6.2-astra', 'gpt-6.2-sol')).toBe('none');
    expect(matchJudgeModelId('gpt-6.2-astra', 'gpt-6-astra')).toBe('none');
  });

  test('matchJudgeModelId distinguishes dated snapshot suffixes from wrong versions and pinned dates', () => {
    expect(matchJudgeModelId('claude-opus-5-5', 'claude-opus-5-5-20260901')).toBe('snapshot');
    expect(matchJudgeModelId('openai:gpt-6.2-astra', 'gpt-6.2-astra-2026-08-15')).toBe('snapshot');
    expect(matchJudgeModelId('claude-opus-5-5', 'claude-opus-5-5-20260230')).toBe('none');
    expect(matchJudgeModelId('claude-opus-5-5', 'claude-opus-5-5-20260901-preview')).toBe('none');

    // A pinned snapshot ID requires the exact same snapshot date.
    expect(matchJudgeModelId('gpt-6.2-astra-2026-08-15', 'gpt-6.2-astra-2026-08-15')).toBe('exact');
    expect(matchJudgeModelId('gpt-6.2-astra-2026-08-15', 'gpt-6.2-astra-2026-09-01')).toBe('none');
    expect(matchJudgeModelId('gpt-6.2-astra-2026-08-15', 'gpt-6.2-astra')).toBe('none');

    expect(matchesPreregisteredJudges(['claude-opus-5-5'], 'claude-opus-5-5-20260901', { allowSnapshotSuffix: true })).toEqual({
      matched: true,
      kind: 'snapshot',
      matchedPreregistered: 'claude-opus-5-5',
    });
    expect(matchesPreregisteredJudges(['claude-opus-5-5'], 'claude-opus-5-5-20260901', { allowSnapshotSuffix: false }).matched).toBe(false);
  });

  test('passes on exact, provider-prefixed, addenda-normalized, and dated-snapshot matches', () => {
    const { dir } = manifestRepo([
      {
        id: 'judged-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: {
          judges: [{ model: 'openai:gpt-6.2-astra', grades: ['claude-opus-5-5'], labelled_outputs: 100, kappa_min: 0.6 }],
          read_per_arm: true,
        },
        models: [
          { model: 'claude-opus-5-5', role: 'under-test' },
          { model: 'gpt-6.2-astra', role: 'judge' },
        ],
      },
    ]);
    const now = new Date('2026-12-07T00:00:00Z');
    const exact = assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir, now });
    expect(exact).toMatchObject({
      model_judge: true,
      preregistered_judges: ['openai:gpt-6.2-astra'],
      observed_judges: ['gpt-6.2-astra'],
      matched: true,
      checked_at: '2026-12-07T00:00:00.000Z',
      registry_path: 'docs/benchmarks/preregistrations.json',
    });
    expect(exact.registry_sha256).toMatch(/^[0-9a-f]{64}$/);
    const addenda = assertPreregisteredJudgeModels('docs/x-prereg-addenda.md', ['gpt-6.2-astra-2026-08-15'], { cwd: dir, now });
    expect(addenda.observed_judges).toEqual(['gpt-6.2-astra-2026-08-15']);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra-2026-08-15'], { cwd: dir, now, allowSnapshotSuffix: false })).toThrow(/do not match preregistered judge/);
  });

  test('fails closed on mismatch, empty observed judges on judged run, or unexpected judge on model_judge=false', () => {
    const { dir } = manifestRepo([
      {
        id: 'judged-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-sol'], { cwd: dir })).toThrow(/do not match preregistered judge/);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6-astra'], { cwd: dir })).toThrow(/do not match preregistered judge/);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: dir })).toThrow(/observed_judges is empty/);

    const { dir: detDir } = manifestRepo([
      {
        id: 'det-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        judge_check: { model_judge: false, reason: 'deterministic exact match' },
        models: [{ model: 'openai:text-embedding-3-large', role: 'embedder' }],
      },
    ]);
    expect(assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: detDir, requireDeclared: true })).toMatchObject({
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      reason: 'deterministic exact match',
    });
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: detDir })).toThrow(/model_judge=false, but observed judge/);
  });

  test('fails closed when judge_check and models(role=judge) disagree or when requireDeclared is set on an undeclared entry', () => {
    const { dir: disagreeDir } = manifestRepo([
      {
        id: 'disagree-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        judge_check: { judges: [{ model: 'gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'claude-opus-5-5', role: 'judge' }],
      },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: disagreeDir })).toThrow(/judge_check\.judges and models\(role=judge\) disagree/);

    const { dir: falseConflictDir } = manifestRepo([
      {
        id: 'false-conflict-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        judge_check: { model_judge: false, reason: 'none' },
        models: [{ model: 'gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: falseConflictDir })).toThrow(/model_judge=false, but models declares role="judge"/);

    const { dir: undeclaredDir } = manifestRepo([
      { id: 'legacy-exp', preregistration: 'docs/x-prereg.md', results: ['docs/x/**'] },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: undeclaredDir, requireDeclared: true })).toThrow(/declares neither judge_check nor any role="judge"/);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: undeclaredDir })).toThrow(/no preregistered judge models are declared/);
    expect(assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: undeclaredDir }).model_judge).toBe(false);
  });

  test('attestPreregistration options and attestCountedRunWithJudges embed judge_model_check and fail closed on mismatch', () => {
    const { dir } = manifestRepo([
      {
        id: 'judged-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    const now = new Date('2026-12-07T00:00:00Z');
    const att = attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir, now, requireDeclared: true });
    expect(att.preregistration_attestation.on_origin).toBe(true);
    expect(att.preregistration_attestation.judge_model_check).toEqual(att.judge_model_check);
    expect(att.judge_model_check.observed_judges).toEqual(['gpt-6.2-astra']);

    const viaOpt = attestPreregistration('docs/x-prereg.md', dir, now, { observedJudges: ['gpt-6.2-astra'], requireDeclaredJudges: true });
    expect(viaOpt.judge_model_check?.matched).toBe(true);
    expect(viaOpt.judge_model_check?.registry_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(viaOpt.judge_model_check?.registry_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => attestCountedRunWithJudges('docs/x-prereg.md', ['claude-sonnet-5-5'], { cwd: dir, now })).toThrow(/do not match preregistered judge/);
  });

  test('allows calibration-panel voters in models(role=judge) while enforcing judge_check.judges as scoring allowlist', () => {
    const { dir } = manifestRepo([
      {
        id: 'panel-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: {
          judges: [
            { model: 'openai:gpt-6.2-astra', grades: ['claude-opus-5-5'], labelled_outputs: 100, kappa_min: 0.6 },
            { model: 'anthropic:claude-opus-5-5', grades: ['gpt-6.2-sol'], labelled_outputs: 100, kappa_min: 0.6 },
          ],
          read_per_arm: true,
        },
        models: [
          { model: 'gpt-6.2-astra', role: 'judge' },
          { model: 'claude-opus-5-5', role: 'judge' },
          { model: 'gemini-4-carbon', role: 'judge' },
          { model: 'xai:grok-4.7', role: 'judge' },
        ],
      },
    ]);
    const ok = assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir });
    expect(ok.preregistered_judges).toEqual(['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    // Calibration-panel voters are NOT scoring judges for counted arms.
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gemini-4-carbon'], { cwd: dir })).toThrow(/do not match preregistered judge/);
  });

  test('disambiguates shared preregistration files via entryId and fails closed on conflicting multi-entry files without entryId', () => {
    const { dir } = manifestRepo([
      {
        id: 'shared-det',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/det/**'],
        judge_check: { model_judge: false, reason: 'deterministic' },
      },
      {
        id: 'shared-judged',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/judged/**'],
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir })).toThrow(/multiple registry entries.*entryId/);
    expect(assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: dir, entryId: 'shared-det' }).model_judge).toBe(false);
    expect(assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir, entryId: 'shared-judged' }).model_judge).toBe(true);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', [], { cwd: dir, entryId: 'missing-id' })).toThrow(/not found/);
  });

  test('fails closed when registry fragment has uncommitted changes or is not pushed to origin during judge attestation', () => {
    const { dir } = manifestRepo([
      {
        id: 'judged-exp',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    // Uncommitted edit to preregistrations.json swapping judge allowlist must be refused.
    writeFileSync(
      join(dir, 'docs/benchmarks/preregistrations.json'),
      JSON.stringify({
        schema_version: 1,
        experiments: [
          {
            id: 'judged-exp',
            preregistration: 'docs/x-prereg.md',
            results: ['docs/x/**'],
            registered: '2026-12-06',
            judge_check: { judges: [{ model: 'gpt-6.2-sol' }], read_per_arm: true },
            models: [{ model: 'gpt-6.2-sol', role: 'judge' }],
          },
        ],
      }),
    );
    expect(() => attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-6.2-sol'], { cwd: dir })).toThrow(/preregistration registry .* uncommitted changes/);

    // Committed locally but not pushed to origin must also be refused.
    execFileSync('git', ['add', 'docs/benchmarks/preregistrations.json'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'local-only registry edit'], { cwd: dir });
    expect(() => attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-6.2-sol'], { cwd: dir })).toThrow(/is not on origin/);
  });

  test('enforces judge_check.judges against models[] even when models[] has zero role=judge entries', () => {
    const { dir } = manifestRepo([
      {
        id: 'missing-judge-role',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:text-embedding-3-large', role: 'embedder' }],
      },
    ]);
    expect(() => assertPreregisteredJudgeModels('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir })).toThrow(
      /judge_check\.judges and models\(role=judge\) disagree/,
    );
  });

  test('attestPreregistration applies checkModels to the selected entryId on shared preregistration files', () => {
    const { dir } = manifestRepo([
      {
        id: 'shared-clean',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/a/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
      {
        id: 'shared-suspended',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/b/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-4o' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-4o', role: 'judge' }],
      },
    ]);
    expect(() =>
      attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-4o'], { cwd: dir, entryId: 'shared-suspended' }),
    ).toThrow(/registry entry shared-suspended refuses this run/);
    const clean = attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir, entryId: 'shared-clean' });
    expect(clean.judge_model_check.matched).toBe(true);
  });

  test('stageUsesNoJudge allows deterministic stages to attest under a mixed-wave judged preregistration while rejecting observations', () => {
    const { dir } = manifestRepo([
      {
        id: 'mixed-wave',
        preregistration: 'docs/x-prereg.md',
        results: ['docs/x/**'],
        registered: '2026-12-06',
        judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
        models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
      },
    ]);
    // Judged stage omitting observations still fails closed.
    expect(() => attestCountedRunWithJudges('docs/x-prereg.md', [], { cwd: dir })).toThrow(/observed_judges is empty/);
    // Deterministic stage in the same mixed wave attests cleanly with stageUsesNoJudge=true.
    const det = attestCountedRunWithJudges('docs/x-prereg.md', [], { cwd: dir, stageUsesNoJudge: true, reason: 'deterministic speed stage' });
    expect(det.judge_model_check).toMatchObject({
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      reason: 'deterministic speed stage',
    });
    // Passing an observed judge alongside stageUsesNoJudge=true fails closed.
    expect(() =>
      attestCountedRunWithJudges('docs/x-prereg.md', ['gpt-6.2-astra'], { cwd: dir, stageUsesNoJudge: true }),
    ).toThrow(/stageUsesNoJudge=true/);
  });
});

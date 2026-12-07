import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countedRun } from '../../eval/runner/engine-bench/counted.ts';

function pushedRepo(): string {
  const remote = mkdtempSync(join(tmpdir(), 'counted-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const dir = mkdtempSync(join(tmpdir(), 'counted-'));
  const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs/x-prereg.md'), 'rule');
  g('add', '-A');
  g('commit', '-q', '-m', 'prereg');
  g('remote', 'add', 'origin', remote);
  g('push', '-q', 'origin', 'main');
  g('fetch', '-q', 'origin');
  return dir;
}

describe('countedRun', () => {
  test('--dev is an uncounted run with no attestation', () => {
    expect(countedRun(['--dev'], '/nonexistent', 9)).toEqual({ counted: false, preregistration_attestation: null });
  });

  test('a run without --dev needs --prereg', () => {
    expect(() => countedRun(['--engines', 'pglite'], '/nonexistent', 0)).toThrow(/needs --prereg/);
  });

  test('a counted run attests a pushed preregistration', () => {
    const dir = pushedRepo();
    const run = countedRun(['--prereg', 'docs/x-prereg.md'], dir, 0.5);
    expect(run.counted).toBe(true);
    expect(run.preregistration_attestation?.preregistration).toBe('docs/x-prereg.md');
    expect(countedRun(['--prereg=docs/x-prereg.md'], dir, 0.5).counted).toBe(true);
  });

  test('a counted run refuses a load average above 2', () => {
    expect(() => countedRun(['--prereg', 'docs/x-prereg.md'], pushedRepo(), 2.5)).toThrow(/load average 2.50/);
  });

  test('a counted run records deterministic judge_model_check and fails closed on unexpected judge', () => {
    const dir = pushedRepo();
    const run = countedRun(['--prereg', 'docs/x-prereg.md'], dir, 0.2);
    expect(run.judge_model_check).toMatchObject({
      model_judge: false,
      preregistered_judges: [],
      observed_judges: [],
      matched: true,
      reason: 'deterministic E1-E3 retrieval/contract suites; no LLM judge',
    });
    expect(run.preregistration_attestation?.judge_model_check).toEqual(run.judge_model_check ?? undefined);
    expect(() => countedRun(['--prereg', 'docs/x-prereg.md'], dir, 0.2, { observedJudges: ['gpt-6.2-astra'] })).toThrow(/no preregistered judge models are declared/);
  });

  test('deterministic countedRun launches cleanly under a mixed-wave judged preregistration while explicit empty observedJudges fails closed', () => {
    const dir = pushedRepo();
    mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
    writeFileSync(
      join(dir, 'docs/benchmarks/preregistrations.json'),
      JSON.stringify({
        schema_version: 1,
        experiments: [
          {
            id: 'mixed-wave',
            preregistration: 'docs/x-prereg.md',
            results: ['docs/x/**'],
            registered: '2026-12-06',
            judge_check: { judges: [{ model: 'openai:gpt-6.2-astra' }], read_per_arm: true },
            models: [{ model: 'openai:gpt-6.2-astra', role: 'judge' }],
          },
        ],
      }),
    );
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'add manifest'], { cwd: dir });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: dir });
    execFileSync('git', ['fetch', '-q', 'origin'], { cwd: dir });

    // Default deterministic engine-bench launch succeeds under mixed-wave preregistration.
    const det = countedRun(['--prereg', 'docs/x-prereg.md'], dir, 0.2);
    expect(det.judge_model_check?.model_judge).toBe(false);
    // Explicit judged launch with empty observedJudges fails closed.
    expect(() => countedRun(['--prereg', 'docs/x-prereg.md'], dir, 0.2, { observedJudges: [] })).toThrow(/observed_judges is empty/);
  });
});

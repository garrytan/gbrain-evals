/**
 * docs/warn-only-checks.json: a link to a heading that isn't there warns, and a link to a file that isn't there, or a
 * changed protected file, still stops the change. Each case runs the two scripts `bun run validate` runs, as processes,
 * on a small git repository.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const SETTINGS = 'docs/warn-only-checks.json';
const SCRIPTS = ['scripts/check-links.py', 'scripts/verify-documentation-refresh.py'];
const REFRESH = 'docs/benchmarks/2026-09-09-retrieval-refresh';
const COPIED = [
  ...SCRIPTS, SETTINGS, 'package.json', 'bun.lock', 'README.md', 'CHANGELOG.md', 'eval/RUNBOOK.md', 'docs/gbrain-under-test.md',
  'docs/benchmarks/2026-09-23-situation-recall-protocol.md', 'docs/benchmarks/2026-10-06-scoreboard-report.md',
  'docs/benchmarks/2026-10-06-scoreboard/publication.json', 'docs/benchmarks/2026-10-06-scoreboard/scoreboard.md',
  'docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt', 'docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md',
];
const GOOD = 'See [the result](result.md#what-we-found).\n';
const MISSING_HEADING = 'See [the result](result.md#what-we-lost).\n';
const MISSING_FILE = 'See [the run log](run.log).\n';

const tmp = mkdtempSync(join(tmpdir(), 'warn-only-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function write(root: string, file: string, text: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

/** A repository both scripts read in full, whose tracked Markdown is docs/page.md, holding `page`, and docs/result.md. The check warns there, whichever way the committed settings are switched. */
function repo(name: string, page: string): string {
  const root = join(tmp, name);
  for (const file of COPIED) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(ROOT, file), join(root, file));
  }
  setting(root, 'warn');
  write(root, 'docs/page.md', page);
  write(root, 'docs/result.md', '# Result\n\n## What we found\n');
  write(root, 'docs/receipt.json', '{"correct": 451}\n');
  write(root, `${REFRESH}/tables.md`, '# Tables\n');
  write(root, `${REFRESH}/documentation-integrity.json`, JSON.stringify({
    authored_documents: ['docs/page.md'], new_documents: [], protected_benchmark_inputs: [], protected_generated_evidence: ['docs/receipt.json'],
    protected_sha256: { 'docs/receipt.json': createHash('sha256').update('{"correct": 451}\n').digest('hex') }, protected_prompt_blocks: {},
  }));
  for (const args of [['init', '-q'], ['add', 'docs/page.md', 'docs/result.md', 'docs/receipt.json']]) {
    const r = Bun.spawnSync(['git', '-C', root, ...args]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  return root;
}

function run(root: string, script: string, actions = false) {
  const r = Bun.spawnSync(['python3', join(root, script)], { env: { ...process.env, GITHUB_ACTIONS: actions ? 'true' : '' } });
  return { code: r.exitCode, output: r.stdout.toString() + r.stderr.toString() };
}

function setting(root: string, value: string) {
  const settings = JSON.parse(readFileSync(join(root, SETTINGS), 'utf8'));
  settings.checks['missing-heading'].on_failure = value;
  writeFileSync(join(root, SETTINGS), JSON.stringify(settings));
}

// Value: protects=a missing heading can't stop a landing, and missing or changed evidence still does; fails_when=either script fails on a missing heading while the setting is "warn", stays silent about it, or passes a missing file, a changed protected file or a setting other than "warn"; seam=the two scripts as processes, keyless
describe.each(SCRIPTS)('%s', script => {
  const id = script.replace(/\W/g, '-');

  test('a missing heading gets through with a warning that names the page and the link', () => {
    const root = repo(`${id}-heading`, MISSING_HEADING);
    const local = run(root, script);
    expect(local.output).toContain('warning: docs/page.md: result.md#what-we-lost: missing heading anchor');
    expect(local.code).toBe(0);
    const ci = run(root, script, true);
    expect(ci.output).toContain('::warning file=docs/page.md,title=Does not block::docs/page.md: result.md#what-we-lost: missing heading anchor');
    expect(ci.code).toBe(0);
  });

  test('a page with working links passes with no warning', () => {
    const good = run(repo(`${id}-good`, GOOD), script);
    expect(good.output).not.toContain('warning');
    expect(good.code).toBe(0);
  });

  test('a missing evidence file still stops the change, with or without a missing heading beside it', () => {
    for (const [name, page] of [['file', MISSING_FILE], ['both', MISSING_HEADING + '\n' + MISSING_FILE]] as const) {
      const r = run(repo(`${id}-${name}`, page), script);
      expect(r.output).toContain('run.log');
      expect(r.output).toMatch(/missing local target/i);
      expect(r.code).toBe(1);
    }
  });

  test('setting the check back to "block" stops a missing heading again, and "warn" lets it through again', () => {
    const root = repo(`${id}-switch`, MISSING_HEADING);
    setting(root, 'block');
    const blocked = run(root, script);
    expect(blocked.output).toMatch(/missing heading anchor/i);
    expect(blocked.code).toBe(1);
    setting(root, 'warn');
    expect(run(root, script).code).toBe(0);
  });

  test('a misspelled setting, a missing entry, a missing file or broken JSON blocks', () => {
    const root = repo(`${id}-closed`, MISSING_HEADING);
    setting(root, 'Warn');
    expect(run(root, script).code).toBe(1);
    writeFileSync(join(root, SETTINGS), '{"checks": {}}');
    expect(run(root, script).code).toBe(1);
    writeFileSync(join(root, SETTINGS), '{');
    expect(run(root, script).code).toBe(1);
    rmSync(join(root, SETTINGS));
    expect(run(root, script).code).toBe(1);
  });
});

test('a changed protected file still stops the change while missing headings warn', () => {
  const root = repo('protected', MISSING_HEADING);
  write(root, 'docs/receipt.json', '{"correct": 470}\n');
  const r = run(root, 'scripts/verify-documentation-refresh.py');
  expect(r.output).toContain('Protected bytes changed');
  expect(r.code).toBe(1);
});

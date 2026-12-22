import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { REGISTRY, RUNNER_HELPER_DIRS, RUNNER_HELPERS, registryEntry, tiersFor } from '../../eval/registry.ts';
import { CATEGORIES, parseTier, selectCategories } from '../../eval/runner/all.ts';
import { warnOrThrow } from '../../scripts/warn-only.ts';

/** Whether running this TypeScript file would do nothing: it only imports, exports and declares, and calls nothing outside a function. Anything unclear counts as doing something. */
function onlyDeclares(source: string): boolean {
  if (source.startsWith('#!')) return false;
  const calls = (node: ts.Node): boolean => !ts.isFunctionLike(node)
    && (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isTaggedTemplateExpression(node) || !!ts.forEachChild(node, calls));
  return ts.createSourceFile('file.ts', source, ts.ScriptTarget.Latest, true).statements.every(s =>
    (ts.isImportDeclaration(s) ? !!s.importClause : ts.isExportDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)
      || ts.isEnumDeclaration(s) || ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isVariableStatement(s)) && !calls(s));
}

/** Splits files and folders by whether anything in them can be run by itself: an unlisted one of those is a runner nothing dispatches. */
function splitByEntryPoint(paths: string[]): { runnable: string[]; inert: string[] } {
  const canRun = (path: string): boolean => statSync(path).isDirectory()
    ? readdirSync(path, { recursive: true, encoding: 'utf8' }).some(f => statSync(`${path}/${f}`).isFile() && canRun(`${path}/${f}`))
    : !/\.test\.ts$|\.(?:md|json|jsonl|txt|csv)$/.test(path) && !(path.endsWith('.ts') && onlyDeclares(readFileSync(path, 'utf8')));
  return { runnable: paths.filter(canRun), inert: paths.filter(p => !canRun(p)) };
}

const MATURITY = ['regression-only', 'synthetic-production-path', 'independently-labeled-held-out', 'externally-replicated'];

describe('category registry', () => {
  test('ids and legacy aliases are unique', () => {
    expect(new Set(REGISTRY.map(e => e.id)).size).toBe(REGISTRY.length);
    expect(new Set(REGISTRY.map(e => e.legacy_alias)).size).toBe(REGISTRY.length);
    for (const e of REGISTRY) expect(e.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  test('every entry carries the full contract', () => {
    for (const e of REGISTRY) {
      expect([e.id, existsSync(e.script)]).toEqual([e.id, true]);
      expect([e.id, e.contract.length > 80]).toEqual([e.id, true]);
      expect([e.id, e.headline.metric.length > 0 && e.headline.denominator.length > 0]).toEqual([e.id, true]);
      expect(MATURITY).toContain(e.evidence_maturity);
      expect(['gate', 'report-only']).toContain(e.gate);
      expect(e.cost_estimate.basis.length).toBeGreaterThan(0);
      expect(e.receipt_path.length).toBeGreaterThan(0);
    }
  });

  test('tiers agree with cost: H is free, K is measured under $1, a runnable entry has a tier', () => {
    for (const e of REGISTRY) {
      if (e.tier === 'H') expect([e.id, e.cost_estimate.usd]).toEqual([e.id, 0]);
      if (e.tier === 'K') expect([e.id, e.cost_estimate.usd !== null && e.cost_estimate.usd < 1]).toEqual([e.id, true]);
      if (e.run.kind === 'dispatched') expect([e.id, e.tier]).not.toEqual([e.id, 'none']);
    }
  });

  test('only hermetic dispatched entries gate CI; paid entries report', () => {
    for (const e of REGISTRY) {
      if (e.run.kind === 'dispatched' && e.tier !== 'H') expect([e.id, e.gate]).toEqual([e.id, 'report-only']);
    }
  });

  test('all.ts reads the registry one-to-one, keeping legacy aliases as display ids', () => {
    expect(CATEGORIES.map(c => c.id)).toEqual(REGISTRY.map(e => e.legacy_alias));
    expect(CATEGORIES.map(c => c.registryId)).toEqual(REGISTRY.map(e => e.id));
    expect(registryEntry('13b')?.id).toBe('source-swamp');
    expect(registryEntry('link-type-accuracy')?.legacy_alias).toBe('2');
  });

  test('registry tiers select categories; offline and paid stay aliases for H and K+P', () => {
    expect(parseTier(['--tier', 'H'])).toBe('H');
    expect(parseTier(['--tier', 'P'])).toBe('P');
    expect([...tiersFor('paid')].sort()).toEqual(['K', 'P']);
    expect(selectCategories('H').dispatch.map(c => c.id)).toEqual(selectCategories('offline').dispatch.map(c => c.id));
    const paid = selectCategories('paid').dispatch.map(c => c.id);
    expect([...selectCategories('K').dispatch, ...selectCategories('P').dispatch].map(c => c.id).sort()).toEqual([...paid].sort());
    expect(selectCategories('P').dispatch.map(c => c.id)).toContain('35');
  });

  test('every file under eval/runner/ that can be run is a registry script or a classified helper; a file with nothing to run warns', () => {
    const scripts = new Set(REGISTRY.map(e => e.script));
    const unclassified: string[] = [];
    for (const name of readdirSync('eval/runner').sort()) {
      const path = `eval/runner/${name}`;
      if (statSync(path).isDirectory()) {
        if (!RUNNER_HELPER_DIRS.includes(name)) unclassified.push(`${path}/`);
        continue;
      }
      if (name.endsWith('.test.ts')) continue;
      if (!scripts.has(path) && !(name in RUNNER_HELPERS)) unclassified.push(path);
    }
    const { runnable, inert } = splitByEntryPoint(unclassified);
    expect(runnable).toEqual([]);
    for (const path of inert) warnOrThrow('runner-lists', path, 'not listed in eval/registry.ts as a runner or a helper');
  });

  test('an unlisted file or folder blocks when anything in it can be run, and only warns when nothing can', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-lists-'));
    try {
      const add = (name: string, text: string) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); return join(dir, name); };
      const library = add('scoring.ts', "import { join } from 'node:path';\nexport const half = (n: number) => n / 2;\nexport function at(d: string) { return join(d, 'x'); }\nexport interface Row { n: number }\n");
      const notes = add('notes.md', '# Notes\n');
      add('shared/deep/tables.ts', 'export const rows = [];\n');
      add('shared/deep/tables.test.ts', 'if (import.meta.main) {}\n');
      const runner = add('cat99-new.ts', 'if (import.meta.main) await main();\n');
      const topLevel = add('top-level.ts', 'const args = process.argv.slice(2);\n');
      const script = add('collect.py', 'print(1)\n');
      add('suite/deep/cli.ts', '#!/usr/bin/env bun\n');
      const others = ['void runBenchmark();', 'runBenchmark().then(console.log);', 'const done = runBenchmark();', "import './cat40/loop.ts';", 'export default { port: 0, fetch: () => new Response() };', 'class A { static x = runBenchmark(); }', 'for (const x of [1]) runBenchmark();', 'export const t = sql`select 1`;']
        .map((code, i) => add(`other-${i}.ts`, `async function runBenchmark() {}\n${code}\n`));
      expect(splitByEntryPoint(others)).toEqual({ runnable: others, inert: [] });
      expect(splitByEntryPoint([library, notes, join(dir, 'shared'), runner, topLevel, script, join(dir, 'suite')]))
        .toEqual({ runnable: [runner, topLevel, script, join(dir, 'suite')], inert: [library, notes, join(dir, 'shared')] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('helper entries exist, are not also registry scripts, and name real registry entries', () => {
    for (const [name, helper] of Object.entries(RUNNER_HELPERS)) {
      expect([name, existsSync(`eval/runner/${name}`)]).toEqual([name, true]);
      expect([name, REGISTRY.some(e => e.script === `eval/runner/${name}`)]).toEqual([name, false]);
      expect(helper.role.length).toBeGreaterThan(0);
      if (helper.part_of) expect([name, registryEntry(helper.part_of)?.id]).toEqual([name, helper.part_of]);
    }
    for (const dir of RUNNER_HELPER_DIRS) expect([dir, existsSync(`eval/runner/${dir}`)]).toEqual([dir, true]);
  });
});

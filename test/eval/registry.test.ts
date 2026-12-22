import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REGISTRY, RUNNER_HELPER_DIRS, RUNNER_HELPERS, registryEntry, tiersFor } from '../../eval/registry.ts';
import { CATEGORIES, parseTier, selectCategories } from '../../eval/runner/all.ts';
import { warnOrThrow } from '../../scripts/warn-only.ts';

/** Splits unlisted files and folders by whether they hold any code. Code blocks: it may be a runner that nothing dispatches, and the test can't tell. Notes and data only warn. */
function splitByCode(paths: string[]): { code: string[]; notes: string[] } {
  const isCode = (path: string): boolean => statSync(path).isDirectory()
    ? readdirSync(path, { recursive: true, encoding: 'utf8' }).some(f => !statSync(`${path}/${f}`).isDirectory() && isCode(`${path}/${f}`))
    : !/\.test\.ts$|\.(?:md|json|jsonl|txt|csv)$/.test(path);
  return { code: paths.filter(isCode), notes: paths.filter(p => !isCode(p)) };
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

  test('every code file under eval/runner/ is a registry script or a classified helper; an unlisted note or data file warns', () => {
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
    const { code, notes } = splitByCode(unclassified);
    expect(code).toEqual([]);
    for (const path of notes) warnOrThrow('runner-lists', path, 'not listed in eval/registry.ts as a runner or a helper');
  });

  test('an unlisted file or folder blocks when it holds any code, and only warns when it holds notes, data or tests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-lists-'));
    try {
      const add = (name: string, text: string) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); return join(dir, name); };
      const note = add('notes.md', '# Notes\n');
      add('shared/deep/rows.json', '[]\n');
      add('shared/deep/rows.test.ts', '');
      const code = [
        add('cat99-new.ts', 'if (import.meta.main) await main();\n'),
        add('direct.ts', 'void runBenchmark();\n'),
        add('reexport.ts', "export { result } from './direct.ts';\n"),
        add('library.ts', 'export const half = (n: number) => n / 2;\n'),
        add('collect.py', 'print(1)\n'),
        add('no-extension', '#!/bin/sh\n'),
      ];
      add('suite/deep/cli.ts', 'void runBenchmark();\n');
      expect(splitByCode([note, join(dir, 'shared'), ...code, join(dir, 'suite')])).toEqual({ code: [...code, join(dir, 'suite')], notes: [note, join(dir, 'shared')] });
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

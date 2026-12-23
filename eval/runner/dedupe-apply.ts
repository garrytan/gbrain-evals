#!/usr/bin/env bun
/**
 * Runs gbrain's automatic linking on one person-dedupe world and scores what it wrote: `dedupe auto --apply`, then
 * `dedupe reconcile`. This is the protocol of docs/benchmarks/2026-12-01-dedupe-auto-apply-v060793.md in one command.
 *
 * It writes the world, starts a database-only PGLite brain without embeddings, declares the person id field, imports both
 * sources, and records the finder's preview, the pair classes, the applied links and the identity groups. Every world file
 * is hashed before and after each writing command. gbrain runs without provider keys and without a network, so the run is
 * free. person-dedupe.ts then scores the records, and exits 1 for its expected same_exact_recall shortfall.
 *
 *   bun eval/runner/dedupe-apply.ts --gbrain <checkout> --build "<tag> (<sha>)" --seed 20261117 --output <new dir>
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { declareIdField, freshDir, keylessEnv } from './entity-h2h/run.ts';

const SOURCES = ['work', 'home'] as const;

/** sha256 of every file under a folder, by relative path. */
export function hashTree(dir: string): Map<string, string> {
  return new Map((readdirSync(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => {
    const path = join(e.parentPath, e.name);
    return [path.slice(dir.length + 1), createHash('sha256').update(readFileSync(path)).digest('hex')] as const;
  }));
}
/** Files added, removed or changed between two hashes. */
export const changedFiles = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) => [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).sort();

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const need = (name: string) => { const i = argv.indexOf(name), v = i < 0 ? undefined : argv[i + 1]; if (!v) throw new Error(`dedupe-apply: ${name} is required`); return v; };
  const checkout = resolve(need('--gbrain')), build = need('--build'), seed = need('--seed'), out = resolve(need('--output'));
  freshDir(out);
  const home = join(out, 'home'), world = join(out, 'world'), records = join(out, 'records'), scorer = join(import.meta.dir, 'person-dedupe.ts');
  mkdirSync(home);
  mkdirSync(records);
  const run = (cmd: string, args: string[], ok: number[] = [0]) => {
    const r = spawnSync(cmd, args, { env: { ...keylessEnv(), HOME: home, GBRAIN_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
    if (!ok.includes(r.status ?? -1)) throw new Error(`dedupe-apply: ${args.slice(-6).join(' ')} failed (exit ${r.status ?? r.signal}): ${(r.stderr ?? '').slice(-800)}`);
    return r.stdout;
  };
  const gbrain = (args: string[]) => run('unshare', ['-rn', process.execPath, join(checkout, 'src/cli.ts'), ...args]);
  const record = (name: string, args: string[]) => { const value = JSON.parse(gbrain(args)); writeFileSync(join(records, name), JSON.stringify(value, null, 2) + '\n'); return value; };

  run(process.execPath, [scorer, '--seed', seed, '--per-family', '20', '--write-world', world, '--output', join(out, 'world-receipt')], [0, 1]);
  gbrain(['init', '--pglite', '--no-embedding', '--db-only']);
  const schemaPack = declareIdField(gbrain, home);
  for (const s of SOURCES) {
    gbrain(['sources', 'add', s, '--path', join(world, s)]);
    const line = gbrain(['import', join(world, s), '--source', s, '--no-embed', '--json']).trim().split('\n').filter(l => l.startsWith('{')).at(-1);
    appendFileSync(join(records, 'imports.jsonl'), line + '\n');
  }
  record('finder.json', ['dedupe', '--preview', '--json']);
  const classes = record('classes.json', ['dedupe', 'classes', '--json']);
  const before = hashTree(world);
  record('auto-apply.json', ['dedupe', 'auto', '--apply', '--json']);
  const afterAuto = hashTree(world);
  record('reconcile.json', ['dedupe', 'reconcile', '--json']);
  record('identities-reconcile.json', ['entity-identity-list', '--json']);
  const afterReconcile = hashTree(world);
  const summary = { build, seed: Number(seed), schema_pack: schemaPack, world_files: before.size, files_changed_by_auto: changedFiles(before, afterAuto).length, files_changed_by_reconcile: changedFiles(afterAuto, afterReconcile).length, classes: classes.classes ?? null, skipped: classes.skipped ?? null };
  writeFileSync(join(records, 'run.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary));
  const scored = run(process.execPath, [scorer, '--seed', seed, '--per-family', '20', '--finder-json', join(records, 'finder.json'), '--auto-json', join(records, 'auto-apply.json'), '--identities-json', join(records, 'identities-reconcile.json'),
    '--finder-imports', join(records, 'imports.jsonl'), '--finder-build', build, '--output', join(out, 'score')], [0, 1]);
  console.log(scored.split('\n').filter(l => /^\| (system|-|finder:auto-link \||auto-apply|reconcile)|^\|---/.test(l)).join('\n'));
  rmSync(home, { recursive: true, force: true });
}

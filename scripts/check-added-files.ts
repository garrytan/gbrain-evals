#!/usr/bin/env bun
/**
 * Refuse a change that adds large files to git (docs/receipt-archives.md).
 *
 * Every byte committed here stays in every clone forever, and CI and every agent machine download it. Compressed
 * receipts already make up most of the repository, and one results pull request added 174 MiB. So CI refuses a change
 * that adds a file over 5 MiB, or more than 25 MiB of new file content in all, unless each large file is listed by
 * path and blob id in scripts/added-file-allowlist.json. A file moved or copied from a blob the base already has adds
 * nothing and is not counted; a file rewritten in place counts with its new size, because git stores the new blob
 * whole. Put a large receipt archive in a GitHub Release with eval/runner/receipt-artifacts.ts instead.
 *
 *   bun scripts/check-added-files.ts [--base <rev>] [--head <rev>]     defaults: HEAD^1 and HEAD
 *
 * In CI a pull request checks out GitHub's merge of the branch into main, so HEAD^1 is main's tip and the diff is
 * exactly what the pull request adds; a push to main checks the pushed commit against its first parent. In a partial
 * clone (filter: blob:none) the new blobs are fetched in one request to read their sizes.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIB = 1024 * 1024;
export const LIMITS = { file: 5 * MIB, total: 25 * MIB };
export const ALLOWLIST = join(import.meta.dir, 'added-file-allowlist.json');

export interface Change { path: string; blob: string; bytes: number; status: 'A' | 'M' }
export interface AllowEntry { blob: string; reason: string }
export interface Verdict { ok: boolean; total: number; counted: Change[]; allowed: Change[]; tooLarge: Change[]; overTotal: boolean }

/** The verdict on a set of new blobs: allowlisted files (path and blob both match) are exempt from both limits. */
export function judge(changes: Change[], allow: Record<string, AllowEntry>, limits = LIMITS): Verdict {
  const allowed = changes.filter(c => allow[c.path]?.blob === c.blob);
  const counted = changes.filter(c => !allowed.includes(c));
  const total = counted.reduce((s, c) => s + c.bytes, 0);
  const tooLarge = counted.filter(c => c.bytes > limits.file);
  const overTotal = total > limits.total;
  return { ok: !tooLarge.length && !overTotal, total, counted, allowed, tooLarge, overTotal };
}

/** The allowlist file's entries; throws on a malformed one, so a typo can't silently allow nothing or everything. */
export function readAllowlist(path = ALLOWLIST): Record<string, AllowEntry> {
  const files = (JSON.parse(readFileSync(path, 'utf8')) as { files?: unknown }).files;
  if (files === null || typeof files !== 'object' || Array.isArray(files)) throw new Error(`${path}: "files" must be an object keyed by path`);
  for (const [p, e] of Object.entries(files as Record<string, AllowEntry>)) {
    if (!e || typeof e.blob !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(e.blob)) throw new Error(`${path}: ${p} needs "blob", its git blob id (git hash-object <file>)`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 10) throw new Error(`${path}: ${p} needs a "reason" saying why it must live in git`);
  }
  return files as Record<string, AllowEntry>;
}

function git(cwd: string, args: string[], input?: string, env?: Record<string, string>): string {
  const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr ?? '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/** The size of each blob; in a partial clone, every blob not yet present is fetched from the promisor remote in one request. */
export function blobSizes(cwd: string, blobs: string[]): Map<string, number> {
  const query = () => {
    const out = blobs.length ? git(cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${blobs.join('\n')}\n`, { GIT_NO_LAZY_FETCH: '1' }) : '';
    const sizes = new Map<string, number>();
    const missing: string[] = [];
    for (const line of out.split('\n').filter(Boolean)) {
      const [oid, size] = line.split(' ');
      if (size === 'missing') missing.push(oid!);
      else sizes.set(oid!, Number(size));
    }
    return { sizes, missing };
  };
  let { sizes, missing } = query();
  if (missing.length) {
    const remote = /^remote\.(.+)\.promisor true$/m.exec(spawnSync('git', ['config', '--get-regexp', '^remote\\..*\\.promisor$'], { cwd, encoding: 'utf8' }).stdout ?? '')?.[1];
    if (!remote) throw new Error(`${missing.length} blob(s) are missing and no promisor remote can supply them: ${missing.slice(0, 3).join(', ')}`);
    git(cwd, ['-c', 'fetch.negotiationAlgorithm=noop', 'fetch', remote, '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin'], `${missing.join('\n')}\n`);
    ({ sizes, missing } = query());
    if (missing.length) throw new Error(`${missing.length} blob(s) are still missing after a fetch: ${missing.slice(0, 3).join(', ')}`);
  }
  return sizes;
}

/** The files `head` adds or rewrites relative to `base` whose blob `base` doesn't already hold anywhere, with their sizes. */
export function newBlobs(cwd: string, base: string, head: string): Change[] {
  const known = new Set(git(cwd, ['ls-tree', '-r', '-z', '--full-tree', base]).split('\0').filter(Boolean).map(line => line.split(/\s/)[2]));
  const raw = git(cwd, ['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--raw', base, head]).split('\0');
  const found: Array<Omit<Change, 'bytes'>> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, , mode, , blob, status] = raw[i]!.split(/[: ]/);
    if ((status !== 'A' && status !== 'M') || !/^100[67][0-9]{2}$/.test(mode!) || known.has(blob!)) continue;
    found.push({ path: raw[i + 1]!, blob: blob!, status });
  }
  const sizes = blobSizes(cwd, [...new Set(found.map(f => f.blob))]);
  return found.map(f => ({ ...f, bytes: sizes.get(f.blob)! }));
}

const mib = (n: number) => `${(n / MIB).toFixed(2)} MiB`;

export function report(v: Verdict, limits = LIMITS): string[] {
  const lines = [`ADDED_FILES: ${v.counted.length} new file blob(s), ${mib(v.total)} in all (limit ${mib(limits.total)}); ${v.allowed.length} allowlisted`];
  for (const c of v.allowed) lines.push(`  allowlisted ${c.path} ${mib(c.bytes)}`);
  for (const c of v.tooLarge) lines.push(`  TOO LARGE ${c.path} ${mib(c.bytes)} (limit ${mib(limits.file)} per file)`);
  if (v.overTotal) {
    lines.push(`  OVER TOTAL: ${mib(v.total)} of new file content is more than ${mib(limits.total)}; the largest:`);
    for (const c of [...v.counted].sort((a, b) => b.bytes - a.bytes).slice(0, 10)) lines.push(`    ${c.path} ${mib(c.bytes)}`);
  }
  if (!v.ok) {
    lines.push('Publish large receipt archives as release assets with eval/runner/receipt-artifacts.ts publish (docs/receipt-archives.md),');
    lines.push('or, when a file must live in git, list its path, blob id (git hash-object <file>) and reason in scripts/added-file-allowlist.json.');
  }
  return lines;
}

if (import.meta.main) {
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] ?? fallback : fallback;
  };
  try {
    const cwd = join(import.meta.dir, '..');
    const verdict = judge(newBlobs(cwd, arg('base', 'HEAD^1'), arg('head', 'HEAD')), readAllowlist());
    for (const line of report(verdict)) (verdict.ok ? console.log : console.error)(line);
    process.exit(verdict.ok ? 0 : 1);
  } catch (e) {
    console.error(`check-added-files: ${(e as Error).message}`);
    process.exit(2);
  }
}

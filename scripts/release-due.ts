#!/usr/bin/env bun
/**
 * Say whether a release is due under CLAUDE.md's batched releases ("Versions and the changelog"): one is due when
 * changelog.d on the base holds three or more fragments, or when one has waited a day since the first-parent commit
 * that added it there: its pull request's squash merge, or the merge commit of a results pull request merged by hand.
 * Fetch the base's full history first (a shallow clone dates every fragment at its shallow root), then:
 *
 *   bun scripts/release-due.ts [--base origin/main]
 *
 * Prints RELEASE_DUE: yes or no with the count and the oldest fragment's wait, and exits 0 either way.
 */
import { execFileSync } from 'node:child_process';

export const BATCH = 3;
export const WAIT_MS = 24 * 60 * 60 * 1000;

export interface Fragment { file: string; mergedAt: Date }

export function releaseDue(fragments: Fragment[], now: Date): { due: boolean; line: string } {
  if (!fragments.length) return { due: false, line: 'RELEASE_DUE: no (changelog.d holds no fragment)' };
  const oldest = fragments.reduce((a, b) => (b.mergedAt < a.mergedAt ? b : a));
  const hours = Math.floor((now.getTime() - oldest.mergedAt.getTime()) / 3_600_000);
  const why = `${fragments.length} fragment(s); oldest ${oldest.file} waited ${hours} h`;
  const due = fragments.length >= BATCH || now.getTime() - oldest.mergedAt.getTime() >= WAIT_MS;
  return { due, line: `RELEASE_DUE: ${due ? 'yes' : 'no'} (${why})` };
}

export function fragmentsOn(base: string, cwd = process.cwd()): Fragment[] {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  return git('ls-tree', '--name-only', base, 'changelog.d/')
    .split('\n')
    .filter(f => f.endsWith('.md') && f !== 'changelog.d/README.md')
    .map(file => {
      const added = git('log', '-1', '--first-parent', '--diff-filter=A', '--format=%cI', base, '--', file);
      if (!added) throw new Error(`release-due: no commit on ${base}'s first-parent history adds ${file}; fetch the base's full history`);
      return { file, mergedAt: new Date(added) };
    });
}

if (import.meta.main) {
  const i = process.argv.indexOf('--base');
  const base = i > 0 ? process.argv[i + 1]! : 'origin/main';
  console.log(releaseDue(fragmentsOn(base), new Date()).line);
}

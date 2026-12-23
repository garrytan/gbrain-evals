import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedFiles, hashTree } from './dedupe-apply.ts';

test('a changed, added or removed file under any folder counts, and an untouched one does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dedupe-apply-'));
  mkdirSync(join(dir, 'work/people'), { recursive: true });
  for (const f of ['a', 'b', 'c']) writeFileSync(join(dir, 'work/people', f + '.md'), f);
  const before = hashTree(dir);
  expect(changedFiles(before, hashTree(dir))).toEqual([]);
  writeFileSync(join(dir, 'work/people/a.md'), 'changed');
  rmSync(join(dir, 'work/people/b.md'));
  writeFileSync(join(dir, 'new.md'), 'new');
  expect(changedFiles(before, hashTree(dir))).toEqual(['new.md', 'work/people/a.md', 'work/people/b.md']);
});

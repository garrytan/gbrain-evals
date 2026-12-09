/**
 * Keyless unit tests for the five fix contract checks under eval/runner/fix-contract/: each names its gbrain pull
 * request, ids are unique across every check the runner loads, and each file opens with a contract that cites gbrain
 * file:line at the master build it was written against. The checks themselves need a gbrain build and an engine, so
 * they run through eval/runner/fix-contract-checks.ts (see its header), not here.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONTRACT_CHECKS } from '../../eval/runner/fix-contract-checks.ts';
import { EXTRA_CONTRACT_CHECKS } from '../../eval/runner/fix-contract/index.ts';

const DIR = join(import.meta.dir, '../../eval/runner/fix-contract');
const MASTER = '8b5bce24d40bac71b29835c872f3c9ad873e6fa9';

describe('fix contract checks, second wave', () => {
  test('each check names the gbrain pull request whose contract it pins', () => {
    expect(EXTRA_CONTRACT_CHECKS.map((c) => [c.id, c.pr])).toEqual([
      ['duplicates-reader-policy', 11244],
      ['office-convert-offline', 11186],
      ['attendee-links-backfill', 11163],
      ['common-word-mentions', 11160],
      ['distinct-facts-dedup', 11165],
    ]);
  });

  test('check ids are unique across every check the runner loads', () => {
    const ids = [...CONTRACT_CHECKS, ...EXTRA_CONTRACT_CHECKS].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('each check file states its contract with gbrain file:line citations at the master build, and its fix and parent commits', () => {
    for (const c of EXTRA_CONTRACT_CHECKS) {
      const src = readFileSync(join(DIR, `${c.id}.ts`), 'utf8');
      expect(src).toContain('Contract derived from gbrain PR #' + c.pr);
      expect(src).toContain(MASTER.slice(0, 10));
      expect(src).toMatch(/src\/[\w./-]+\.ts:\d+/);
      expect(src).toMatch(/parent [0-9a-f]{10}/);
      expect(src).not.toMatch(/\bstub: not written yet\b/);
    }
  });
});

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RUST_SWAP_DATA, SAVE_PAUSE, SWAP_CHECKS, ZERO_ROW_CASES, ZERO_ROW_NOT_GATING, engineBuildDigest, latencySummary, oneshotCoverageVerdict,
  EXACT_NUMBER_TEXTS, LEDGER_BLOCKED_READS, faultLines, ledgerRowCount, numberMismatches, pausePage, readPinnedArchives, readyStatus,
  tallyDelta,
} from '../../eval/runner/rust-swap-checks.ts';

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'rust-swap-digest-'));
  for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); }
  return root;
}

describe('engineBuildDigest, the addon build identity computed from the rust/ tree', () => {
  test('hashes each kept file as path NUL length NUL bytes, in sorted path order', () => {
    const root = tree({ 'b.rs': 'fn b() {}', 'a/Cargo.toml': '[package]' });
    try {
      const h = createHash('sha256');
      for (const [p, b] of [['a/Cargo.toml', '[package]'], ['b.rs', 'fn b() {}']] as const) { h.update(p); h.update('\0'); h.update(String(b.length)); h.update('\0'); h.update(b); }
      expect(engineBuildDigest(root)).toBe(h.digest('hex'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('skipped root entries, deny.toml, .gitignore and Markdown at any depth do not change it; a source edit and a nested bench directory do', () => {
    const base = { 'crates/x/src/lib.rs': 'pub fn x() {}', 'Cargo.lock': 'v1' };
    const root = tree(base);
    const noisy = tree({ ...base, 'target/debug/out': 'bin', 'bench/run.sh': 'echo', 'smoke/t.sh': 's', 'scripts/a.sh': 'a', 'README.md': '# r', 'crates/x/NOTES.md': 'n', 'crates/x/deny.toml': 'd', '.gitignore': 'target' });
    const edited = tree({ ...base, 'crates/x/src/lib.rs': 'pub fn x() { 1; }' });
    const nestedBench = tree({ ...base, 'crates/x/bench/b.rs': 'fn b() {}' });
    try {
      expect(engineBuildDigest(noisy)).toBe(engineBuildDigest(root));
      expect(engineBuildDigest(edited)).not.toBe(engineBuildDigest(root));
      expect(engineBuildDigest(nestedBench)).not.toBe(engineBuildDigest(root));
    } finally { for (const r of [root, noisy, edited, nestedBench]) rmSync(r, { recursive: true, force: true }); }
  });
});

describe('the pinned older-format archive', () => {
  test('MANIFEST.json matches the committed archive bytes', () => {
    const archives = readPinnedArchives();
    expect(archives.length).toBeGreaterThan(0);
    for (const a of archives) {
      const path = join(RUST_SWAP_DATA, a.file);
      expect(statSync(path).size).toBe(a.size);
      expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(a.sha256);
      expect(a.engine_format_version).toBeLessThan(20);
    }
  });
});

describe('zero-row readiness fixture', () => {
  test('each zero-row case changes the clean document, and every case id is distinct', () => {
    const clean = JSON.stringify(readyStatus());
    const ids = [...ZERO_ROW_CASES, ...ZERO_ROW_NOT_GATING].map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of [...ZERO_ROW_CASES, ...ZERO_ROW_NOT_GATING]) { const d = readyStatus(); c.patch(d); expect(JSON.stringify(d)).not.toBe(clean); }
  });
});

describe('one-shot put coverage verdict', () => {
  const t = (comparable: number, unexplained = 0, reasons: Record<string, number> = {}) => ({ comparable, unexplained_difference: unexplained, uncomparable_by_reason: reasons });
  test('the delta subtracts the counts taken before the puts, and drops reasons that did not move', () => {
    expect(tallyDelta(t(7, 1, { sampled_out: 3, child_down: 1 }), t(2, 1, { sampled_out: 3 }))).toEqual(t(5, 0, { child_down: 1 }));
  });
  test('zero compared puts fails with coverage 0 and names the uncomparable reasons', () => {
    const v = oneshotCoverageVerdict(5, t(0, 0, { no_shadow_in_process: 5 }));
    expect(v.ok).toBe(false);
    expect(v.coverage).toBe(0);
    expect(v.message).toMatch(/^coverage 0: 0 of 5 one-shot puts compared .*uncomparable: no_shadow_in_process 5$/);
  });
  test('a compared put that differed fails; all compared and equal passes', () => {
    expect(oneshotCoverageVerdict(5, t(5, 1)).ok).toBe(false);
    expect(oneshotCoverageVerdict(5, t(5))).toMatchObject({ ok: true, coverage: 1 });
  });
});

describe('save pause measurement', () => {
  test('latencySummary counts saves over the limit and reads p50, p99 and max', () => {
    const ms = [...Array.from({ length: 98 }, (_, i) => i + 1), 600, 900];
    expect(latencySummary(ms, SAVE_PAUSE.slowMs)).toEqual({ n: 100, slow: 2, share_slow: 0.02, p50: 50, p99: 600, max: 900 });
    expect(latencySummary([], SAVE_PAUSE.slowMs)).toEqual({ n: 0, slow: 0, share_slow: 0, p50: 0, p99: 0, max: 0 });
  });
  test('pausePage is deterministic and distinct per page', () => {
    expect(pausePage(7)).toBe(pausePage(7));
    expect(pausePage(7)).not.toBe(pausePage(8));
    expect(pausePage(7)).toMatch(/^---\ntype: note\ntitle: Pause page 7\n---/);
  });
  test('the 10,000-page check is slow and runs only when named', () => {
    expect(SWAP_CHECKS.filter(c => c.slow).map(c => c.id)).toEqual(['save-pause-10k']);
  });
});

describe('exact JSON numbers comparison', () => {
  const pg = { bytes: 154, needles: { '1.50': true, '98765432109876543210': true, '100': true } };
  test('the same bytes and purge hits agree', () => {
    expect(numberMismatches({ bytes: 154, needles: { ...pg.needles } }, pg)).toEqual([]);
  });
  test('a byte count off by one and missed purge needles are each named (the pre-fix Rust seed)', () => {
    const off = numberMismatches({ bytes: 153, needles: { '1.50': false, '98765432109876543210': false, '100': true } }, pg);
    expect(off).toEqual([
      'export bytes 153 where Postgres counts 154',
      'a purge scan for "1.50" misses the version Postgres finds',
      'a purge scan for "98765432109876543210" misses the version Postgres finds',
    ]);
  });
  test('a build without the purge member compares bytes only', () => {
    expect(numberMismatches({ bytes: 154, needles: null }, { bytes: 154, needles: null })).toEqual([]);
    expect(numberMismatches({ bytes: 153, needles: null }, pg)).toEqual(['export bytes 153 where Postgres counts 154']);
  });
  test('the expected texts are the Postgres jsonb::text forms', () => {
    expect(EXACT_NUMBER_TEXTS.map(n => n.text)).toEqual(['1.50', '98765432109876543210', '100']);
  });
});

describe('shadow ledger and fault files', () => {
  test('rows are counted from day files only, and a day path that is a directory counts nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-swap-ledger-'));
    try {
      expect(ledgerRowCount(dir)).toBe(0);
      expect(faultLines(dir)).toEqual([]);
      mkdirSync(join(dir, 'ledger'));
      writeFileSync(join(dir, 'ledger', '2026-12-01.jsonl'), '{"a":1}\n{"a":2}\n');
      writeFileSync(join(dir, 'ledger', '2026-12-02.jsonl.kept'), '{"a":3}\n');
      mkdirSync(join(dir, 'ledger', '2026-12-03.jsonl'));
      expect(ledgerRowCount(dir)).toBe(2);
      writeFileSync(join(dir, 'faults.jsonl'), '{"kind":"child_exit"}\n\n');
      expect(faultLines(dir)).toEqual(['{"kind":"child_exit"}']);
      expect(LEDGER_BLOCKED_READS).toBeGreaterThan(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

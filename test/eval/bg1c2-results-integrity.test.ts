import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { confirmOutcome } from '../../eval/runner/bg1/confirm.ts';
import { warnOnDashes } from '../support/wording.ts';

const ROOT = join(import.meta.dir, '../..');
const DIR = join(ROOT, 'docs/benchmarks/2026-12-06-bg1-c2-v060809-results');
const DOC_PATH = join(ROOT, 'docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md');

describe('BG1-C2 committed results integrity', () => {
  const confirm = JSON.parse(readFileSync(join(DIR, 'confirm.json'), 'utf8'));
  const look = JSON.parse(readFileSync(join(DIR, 'look.json'), 'utf8'));
  const panelAstra = JSON.parse(readFileSync(join(DIR, 'panel-astra-summary.json'), 'utf8'));
  const panelOpus = JSON.parse(readFileSync(join(DIR, 'panel-opus-summary.json'), 'utf8'));
  const doc = readFileSync(DOC_PATH, 'utf8');

  test('confirm.json and look.json match BG1-C2 schemas and frozen outcome table', () => {
    expect(confirm.schema).toBe('gbrain-evals/bg1c2-verdict/v1');
    expect(confirm.set).toBe('BG1-C2');
    expect(confirm.release).toBe('v0.60.809.0');
    expect(confirm.stage).toBe('final');
    expect(confirm.worlds).toBe(40);
    expect(confirm.planned).toBe(2560);
    expect(confirm.common).toBe(2553);
    expect(confirm.worst_case.disagrees).toBe(false);
    expect(confirm.outcome.row).toBe(6);
    expect(confirm.outcome.result).toBe('None ahead, none behind');

    const recomputed = confirmOutcome(
      confirm.comparisons.map((c: { key: string; word: string; test: { mean: number; ci95: [number, number] }; descriptive: string | null }) => ({
        key: c.key,
        word: c.word,
        mean: c.test.mean,
        ci95: c.test.ci95,
        descriptive: c.descriptive,
      })),
      { release: confirm.release, set: 'BG1-C2' },
    );
    expect(recomputed).toEqual(confirm.outcome);

    expect(look.schema).toBe('gbrain-evals/bg1c2-look/v1');
    expect(look.release).toBe('v0.60.809.0');
    expect(look.worlds).toBe(20);
    expect(look.decision).toBe('continue');
    expect(look.verdict).toBeNull();
  });

  test('both all-40 R138 blind 3-family judge panels pass with shared source_fingerprint and no self-family judging', () => {
    expect(panelAstra.source_fingerprint).toBe(panelOpus.source_fingerprint);
    expect(panelAstra.source_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    for (const p of [panelAstra, panelOpus]) {
      expect(p.schema).toBe('gbrain-evals/bg1-panel-check/v1');
      expect(p.benchmark).toBe('bg1c2');
      expect(p.keyless).toBe(false);
      expect(p.check.passes).toBe(true);
      expect(p.check.counted).toBeGreaterThanOrEqual(100);
      expect(p.check.kappa.kappa).toBeGreaterThanOrEqual(0.6);
      expect(p.check.drop_rate).toBeLessThanOrEqual(0.15);
      expect(p.disclosure).toBe('checked by a model panel, not people');
    }
    expect(panelAstra.judge).toBe('openai:gpt-6.2-astra');
    expect(panelAstra.exclude_families).toContain('google');
    expect(panelOpus.judge).toBe('anthropic:claude-opus-5-5');
    expect(panelOpus.exclude_families).toContain('openai');
    expect(panelAstra.opus_self_vote_excluded.decided).toBe(37);
    expect(panelAstra.opus_self_vote_excluded.dropped).toBe(3);
    expect(panelAstra.opus_self_vote_excluded.drop_rate).toBe(0.075);
    expect(panelAstra.opus_self_vote_excluded.kappa).toBe(1);
    expect(doc).toContain('37 decided items');
    expect(doc).toContain('7.5% drop rate');
  });

  test('CI sparse checkout lists the BG1-C2 results directory and em dashes in the results prose warn', () => {
    const sparse = readFileSync(join(ROOT, 'scripts/ci-sparse-paths.txt'), 'utf8');
    expect(sparse).toContain('docs/benchmarks/2026-12-06-bg1-c2-v060809-results/');
    warnOnDashes('docs/benchmarks/2026-12-06-bg1-c2-v060809-results.md', doc);
  });

  test('results doc carries exact frozen outcome sentences, panel disclosure, R55 disclosures, and no R79 caps/totals', () => {
    for (const line of confirm.outcome.publish) {
      expect(doc).toContain(line);
    }
    expect(doc).toContain(confirm.outcome.lesson);
    expect(doc).toContain('checked by a model panel, not people');
    expect(doc).toContain('Settled call:');
    expect(doc).toContain("gbrain is Garry Tan's own project.");
    expect(doc).toContain('Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.');
    expect(doc).toContain('Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.');
    expect(doc).not.toMatch(/\$(?:1,450|575|585|525|523|225|166|1,245)/);
  });
});

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ANCHOR_DAY, FILTER_CELLS, SOURCES, pageAttrs, quantile, rankVectorReference, unit } from '../../eval/runner/filtered-search-slice.ts';

const WORLD = join(import.meta.dir, '..', '..', 'eval', 'data', 'world-v1');
const slugs = readdirSync(WORLD).filter(f => f.endsWith('.json') && !f.startsWith('_'))
  .map(f => JSON.parse(readFileSync(join(WORLD, f), 'utf8')) as { slug: string; type: string })
  .map(p => ({ slug: p.slug, type: p.type }));

describe('filtered-search slice: seeded page attributes', () => {
  test('the same slug always gets the same attributes', () => {
    expect(pageAttrs('concepts/plg-motion')).toEqual(pageAttrs('concepts/plg-motion'));
    expect(unit('source', 'a')).not.toBe(unit('source', 'b'));
  });

  test('each filter keeps the share of world-v1 it is built for', () => {
    const pages = slugs.map(p => ({ ...pageAttrs(p.slug), type: p.type }));
    const count = (id: string) => pages.filter(FILTER_CELLS.find(c => c.id === id)!.passes).length;
    expect(pages.length).toBe(240);
    // Exact counts pin the seed: a change to the hash or the buckets changes every published selectivity.
    expect({
      none: count('none'), small: count('source-small'), large: count('source-large'), concept: count('type-one'),
      set: count('type-set'), d7: count('date-7d'), y1: count('date-1y'), combo: count('source-type'), tier: count('where-tier'),
    }).toEqual({ none: 240, small: 12, large: 144, concept: 30, set: 80, d7: 3, y1: 103, combo: 15, tier: 19 });
  });

  test('dates fall inside the windows the cells query', () => {
    for (const p of slugs) {
      const a = pageAttrs(p.slug);
      expect(a.date <= ANCHOR_DAY).toBe(true);
      expect([SOURCES.small, SOURCES.large, 'default']).toContain(a.source);
    }
    const d7 = FILTER_CELLS.find(c => c.id === 'date-7d')!;
    expect(d7.params).toEqual({ since: '2026-06-24', until: ANCHOR_DAY });
    expect(d7.passes({ source: 'default', type: 'person', date: '2026-06-24', tier: 'bronze' })).toBe(true);
    expect(d7.passes({ source: 'default', type: 'person', date: '2026-06-23', tier: 'bronze' })).toBe(false);
  });
});

describe('filtered-search slice: quantile', () => {
  test('nearest-rank percentiles', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(quantile(xs, 0.5)).toBe(50);
    expect(quantile(xs, 0.95)).toBe(95);
    expect(Number.isNaN(quantile([], 0.5))).toBe(true);
  });
});

describe('filtered-search slice: vector reference ranking', () => {
  // Page p<i> has chunks at decreasing cosine; a page boost of 1 unless named.
  const chunks = (pages: number, perPage: number) => {
    const out: Array<{ key: string; cos: number }> = [];
    for (let c = 0; c < perPage; c++) for (let p = 0; p < pages; p++) out.push({ key: `s::p${p}`, cos: 1 - (c * pages + p) / (pages * perPage * 2) });
    return out;
  };
  const one = () => 1;

  test('pool takes the max(limit*5, 100) nearest chunks', () => {
    // 200 chunks for 2 pages first (both pages near), then a third page only past the pool.
    const scored = [...Array.from({ length: 200 }, (_, i) => ({ key: `s::p${i % 2}`, cos: 0.9 - i / 1000 })), { key: 's::far', cos: 0.1 }];
    expect(rankVectorReference(scored, 'pool', 10, one)).toEqual(['s::p0', 's::p1']);
    expect(rankVectorReference(scored, 'every-chunk', 10, one)).toEqual(['s::p0', 's::p1', 's::far']);
  });

  test('window widens x4 while full and short of offset+limit pages, at most 3 times', () => {
    // 2 pages own the first 6,400 chunks, a third page sits at 6,401: three widenings (100, 400, 1600, 6400) stop short.
    const near = Array.from({ length: 6_400 }, (_, i) => ({ key: `s::p${i % 2}`, cos: 0.9 - i / 1e6 }));
    expect(rankVectorReference([...near, { key: 's::far', cos: 0.1 }], 'window', 10, one)).toEqual(['s::p0', 's::p1']);
    // At 1,600 the third page is inside the second widening's window.
    const reachable = [...near.slice(0, 1_000), { key: 's::far', cos: 0.9 - 999.5 / 1e6 }, ...near.slice(1_000)];
    expect(rankVectorReference(reachable, 'window', 10, one)).toContain('s::far');
  });

  test('window does not widen once it holds offset+limit pages, and the boost applies only inside it', () => {
    const scored = chunks(20, 10); // 20 pages, 200 chunks; the first 100 hold every page
    const boostFar = (k: string) => (k === 's::far' ? 100 : 1);
    const withFar = [...scored, { key: 's::far', cos: 0.02 }];
    expect(rankVectorReference(withFar, 'window', 10, boostFar)).not.toContain('s::far');
    // Every-chunk boosts the far page to the top; that is the pre-3963289c17 Rust rule.
    expect(rankVectorReference(withFar, 'every-chunk', 10, boostFar)[0]).toBe('s::far');
  });

  test('window starts at offset + max(limit*5, 100)', () => {
    const scored = [...Array.from({ length: 150 }, (_, i) => ({ key: `s::p${i % 30}`, cos: 0.9 - i / 1000 })), { key: 's::late', cos: 0.2 }];
    // limit 10, offset 0: 100 chunks hold 30 pages, no widening, so the 151st chunk's page never ranks.
    expect(rankVectorReference(scored, 'window', 10, one)).not.toContain('s::late');
    // offset 60: initial window 160 holds it.
    expect(rankVectorReference(scored, 'window', 10, one, 60)).toContain('s::late');
  });
});

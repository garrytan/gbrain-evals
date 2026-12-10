/**
 * Keyless unit and in-memory PGLite tests for the opt-in LoCoMo10 date-repack
 * ablation in GbrainShootoutSystem + render-v2 + e6-locomo-refresh (GST-6027).
 * Zero live model calls, zero provider keys, zero network traffic.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  READERS,
  acquireRetrieveLock,
  assertContextDateRepackMatch,
  main as runE6Main,
  parseDateRepackFlag,
  resolveAnalysisDateRepack,
} from '../../eval/runner/e6-locomo-refresh.ts';
import { importGbrain, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import type { MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import {
  GbrainShootoutSystem,
  contentEffectiveDate,
  normalizeHitTitle,
  slugOf,
  type GbrainModules,
  type GbrainSearchHit,
} from '../../eval/runner/systems/gbrain.ts';
import {
  APPROX_COUNTER,
  encodingCount,
  packContext,
  packNative,
  readerCounter,
  readerTokenizer,
  renderItem,
} from '../../eval/runner/systems/render-v2.ts';
import { SystemError, checkItem, type Item, type RetrievalPolicy } from '../../eval/runner/systems/types.ts';

const Q: MemoryQuestion = {
  id: 'conv-42:q001',
  conversation: 'conv-42',
  question: 'When did Caroline attend the support group?',
  question_date: '2023-06-01',
  category: 'temporal',
  gold: ['session_1'],
  abstention: false,
  answer: '7 May 2023',
};

const POLICY_FIXED: RetrievalPolicy = {
  name: 'gbrain-shootout:fixed-evidence',
  mode: 'fixed-evidence',
  settings: { limit: 40 },
};

const SRC_A = 'src-0123456789abcdef';
const SRC_B = 'src-fedcba9876543210';
const SRC_C = 'src-0011223344556677';

function fakeModules(hits: readonly GbrainSearchHit[]): GbrainModules {
  return {
    PGLiteEngine: class {
      async connect() {}
      async initSchema() {}
      async setConfig() {}
      async executeRaw() { return []; }
      async disconnect() {}
    },
    importFromContent: async () => ({}),
    hybridSearch: async () => [...hits],
  };
}

const PROVIDER_ENV_VARS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'VOYAGE_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'PARTICLE_API_KEY',
  'XAI_API_KEY',
] as const;

async function withNoNetworkAndBlankKeys<T>(fn: (seenUrls: string[]) => Promise<T>): Promise<T> {
  const gut = resolveGbrainUnderTest(null);
  const gateway = await importGbrain<{
    __unconfigureGatewayForTests?: () => void;
    __setEmbedTransportForTests?: (fn: null) => void;
    __setRerankTransportForTests?: (fn: null) => void;
  }>(gut, 'src/core/ai/gateway.ts');
  const savedEnv = new Map<string, string | undefined>();
  for (const k of PROVIDER_ENV_VARS) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = '';
  }
  gateway.__unconfigureGatewayForTests?.();
  gateway.__setEmbedTransportForTests?.(null);
  gateway.__setRerankTransportForTests?.(null);
  const origFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    throw new Error(`unexpected outbound network call in keyless test: ${url}`);
  }) as unknown as typeof fetch;
  try {
    return await fn(seenUrls);
  } finally {
    globalThis.fetch = origFetch;
    gateway.__unconfigureGatewayForTests?.();
    gateway.__setEmbedTransportForTests?.(null);
    gateway.__setRerankTransportForTests?.(null);
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('contentEffectiveDate and normalizeHitTitle', () => {
  test('accepts content-derived ISO dates and rejects fallback, missing, invalid, and sentinel dates', () => {
    expect(contentEffectiveDate({ effective_date: '2023-05-08', effective_date_source: 'date' })).toBe('2023-05-08');
    expect(contentEffectiveDate({ effective_date: '2023-05-08T13:56:00Z', effective_date_source: 'event_date' })).toBe('2023-05-08');
    expect(contentEffectiveDate({ effective_date: new Date('2023-05-08T00:00:00Z'), effective_date_source: 'published' })).toBe('2023-05-08');
    expect(contentEffectiveDate({ effective_date: '2023-05-08', effective_date_source: 'filename' })).toBe('2023-05-08');

    // Never leak fallback / ingest-time / unattributed dates.
    expect(contentEffectiveDate({ effective_date: '2026-12-09', effective_date_source: 'fallback' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '2026-12-09', effective_date_source: 'created' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '2026-12-09', effective_date_source: 'updated_at' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '2023-05-08', effective_date_source: null })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '2023-05-08', effective_date_source: undefined })).toBeNull();

    // Reject invalid calendar days, sentinels, and malformed inputs.
    expect(contentEffectiveDate({ effective_date: '2023-02-30', effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '0001-01-01', effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '1899-12-31', effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: '2200-01-01', effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: 'not-a-date', effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: new Date('invalid'), effective_date_source: 'date' })).toBeNull();
    expect(contentEffectiveDate({ effective_date: null, effective_date_source: 'date' })).toBeNull();
  });

  test('normalizes whitespace in titles and drops empty ones', () => {
    expect(normalizeHitTitle('  Conversation on\n  2023-05-08T13:56:00  ')).toBe('Conversation on 2023-05-08T13:56:00');
    expect(normalizeHitTitle('   \n\t  ')).toBeNull();
    expect(normalizeHitTitle(null)).toBeNull();
    expect(normalizeHitTitle(undefined)).toBeNull();
  });
});

describe('GbrainShootoutSystem date-repack ablation (mocked SearchResults)', () => {
  const hits: GbrainSearchHit[] = [
    {
      slug: slugOf(SRC_A),
      title: 'Conversation on 2023-05-08T13:56:00',
      chunk_text: '**Caroline:** Yesterday I went to the support group.\n**Melanie:** That sounds great!',
      effective_date: '2023-05-08',
      effective_date_source: 'date',
      rerank_score: 0.94,
    },
    {
      slug: slugOf(SRC_B),
      title: 'Conversation',
      chunk_text: '**Devon:** We talked about painting without mentioning any date.',
      effective_date: '2026-12-09',
      effective_date_source: 'fallback',
      rerank_score: 0.61,
    },
    {
      slug: slugOf(SRC_C),
      title: 'Conversation on 2023-05-25T10:15:00',
      chunk_text: '**Caroline:** Last week I started pottery classes.',
      effective_date: '2023-05-25',
      effective_date_source: 'date',
      rerank_score: 0.82,
    },
  ];

  test('(a) default mode remains byte-identical with zero extra fields or date headers', async () => {
    const sys = new GbrainShootoutSystem(fakeModules(hits), {}, { version: '0.60.806.0', commit: 'test' });
    await sys.reset('ns-test');
    const res = await sys.retrieve('ns-test', { text: Q.question, query_time: '2023-06-01T00:00:00' }, POLICY_FIXED);

    expect(res.applied_settings).toEqual({ limit: 40 });
    expect(res.accounting).toEqual({ kind: 'gbrain-shootout', version: 1, hits: 3, rerank_present: true });
    for (const it of res.items) {
      expect(it.valid_from).toBeNull();
      expect('title' in it).toBe(false);
    }

    // Legacy item shape built before this PR must produce byte-identical native prompts and hashes.
    const legacyItems: Item[] = hits.map((h, i) => ({
      id: `${h.slug}#${i}`,
      rank: i + 1,
      type: 'chunk',
      text: h.chunk_text ?? '',
      source_ids: [`src-${h.slug.slice(5)}`],
      valid_from: null,
      valid_to: null,
      provenance_status: 'exact',
    }));
    const counter = readerCounter([...READERS]);
    const packedDefault = packContext('native', Q, res.items, { budgetTokens: 8000, sessionOf: () => undefined, counter });
    const packedLegacy = packContext('native', Q, legacyItems, { budgetTokens: 8000, sessionOf: () => undefined, counter });
    expect(packedDefault.prompt).toBe(packedLegacy.prompt);
    expect(packedDefault.context_sha256).toBe(packedLegacy.context_sha256);
    expect(packedDefault.tokens).toBe(packedLegacy.tokens);
    expect(packedDefault.prompt).not.toContain('[valid ');
    expect(packedDefault.prompt).not.toContain('Conversation on 2023-05-08');
  });

  test('(b) opt-in date-repack preserves title and effective_date on 100% of dated chunks without leaking fallback dates', async () => {
    const viaCtor = new GbrainShootoutSystem(fakeModules(hits), {}, { version: '0.60.806.0', commit: 'test' }, { dateRepack: true });
    await viaCtor.reset('ns-test');
    const resCtor = await viaCtor.retrieve('ns-test', { text: Q.question, query_time: '2023-06-01T00:00:00' }, POLICY_FIXED);

    const viaPolicy = new GbrainShootoutSystem(fakeModules(hits), {}, { version: '0.60.806.0', commit: 'test' });
    await viaPolicy.reset('ns-test');
    const resPolicy = await viaPolicy.retrieve('ns-test', { text: Q.question, query_time: '2023-06-01T00:00:00' }, {
      ...POLICY_FIXED,
      settings: { limit: 40, date_repack: 'true' },
    });

    expect(resPolicy.items).toEqual(resCtor.items);
    expect(resCtor.applied_settings).toEqual({ limit: 40, date_repack: true });
    expect(resCtor.accounting).toEqual({
      kind: 'gbrain-shootout',
      version: 1,
      hits: 3,
      rerank_present: true,
      date_repack: true,
      dated_hits: 2,
      titled_hits: 3,
    });

    // Dated chunks carry both valid_from and title; fallback chunk drops synthetic date.
    expect(resCtor.items[0].valid_from).toBe('2023-05-08');
    expect(resCtor.items[0].title).toBe('Conversation on 2023-05-08T13:56:00');
    expect(resCtor.items[1].valid_from).toBeNull();
    expect(resCtor.items[1].title).toBe('Conversation');
    expect(resCtor.items[2].valid_from).toBe('2023-05-25');
    expect(resCtor.items[2].title).toBe('Conversation on 2023-05-25T10:15:00');

    expect(renderItem(resCtor.items[0])).toBe(
      '- (1, chunk) [valid 2023-05-08 to present] [Conversation on 2023-05-08T13:56:00]\n' +
      '  **Caroline:** Yesterday I went to the support group.\n' +
      '  **Melanie:** That sounds great!',
    );
    expect(renderItem(resCtor.items[1])).toBe(
      '- (2, chunk) [Conversation] **Devon:** We talked about painting without mentioning any date.',
    );

    const packed = packContext('native', Q, resCtor.items, {
      budgetTokens: 8000,
      sessionOf: () => undefined,
      counter: readerCounter([...READERS]),
    });
    expect(packed.prompt).toContain('- (1, chunk) [valid 2023-05-08 to present] [Conversation on 2023-05-08T13:56:00]');
    expect(packed.prompt).toContain('- (2, chunk) [Conversation]');
    expect(packed.prompt).toContain('- (3, chunk) [valid 2023-05-25 to present] [Conversation on 2023-05-25T10:15:00]');
    expect(packed.prompt).not.toContain('2026-12-09');
    expect(packed.tokens).toBeLessThanOrEqual(8000);
  });

  test('policy.settings.date_repack can override constructor default and rejects invalid values', async () => {
    const sys = new GbrainShootoutSystem(fakeModules(hits), {}, {}, { dateRepack: true });
    await sys.reset('ns-test');
    const off = await sys.retrieve('ns-test', { text: Q.question, query_time: null }, {
      ...POLICY_FIXED,
      settings: { limit: 40, date_repack: false },
    });
    expect(off.items.every(i => i.valid_from === null && !('title' in i))).toBe(true);
    expect(off.applied_settings).toEqual({ limit: 40 });

    await expect(sys.retrieve('ns-test', { text: Q.question, query_time: null }, {
      ...POLICY_FIXED,
      settings: { limit: 40, date_repack: 'yes' },
    })).rejects.toBeInstanceOf(SystemError);
  });

  test('headers survive turn and sentence cuts without overflowing APPROX or calibrated tiktoken budgets', () => {
    const turnBody = Array.from(
      { length: 24 },
      (_, i) => `**${i % 2 ? 'Melanie' : 'Caroline'}:** Turn ${i} discussing the May workshop and pottery schedule ${'detail '.repeat(14).trim()}.`,
    ).join('\n');
    const longSingleLine = Array.from(
      { length: 18 },
      (_, i) => `Sentence ${i} about the autumn art exhibit in Portland.`,
    ).join(' ');

    const datedTurnItem: Item = {
      id: 'chat/a#0',
      rank: 1,
      type: 'chunk',
      text: turnBody,
      source_ids: [SRC_A],
      valid_from: '2023-05-08',
      valid_to: null,
      provenance_status: 'exact',
      title: 'Conversation on 2023-05-08T13:56:00',
    };
    const datedLineItem: Item = {
      id: 'chat/b#1',
      rank: 2,
      type: 'chunk',
      text: longSingleLine,
      source_ids: [SRC_B],
      valid_from: '2023-05-25',
      valid_to: null,
      provenance_status: 'exact',
      title: 'Conversation on 2023-05-25T10:15:00',
    };

    const counter = readerCounter([...READERS]);
    const tightBudget = 350;
    const packedTurns = packContext('native', Q, [datedTurnItem, datedLineItem], {
      budgetTokens: tightBudget,
      sessionOf: () => undefined,
      counter,
    });
    expect(packedTurns.tokens).toBeLessThanOrEqual(tightBudget);
    for (const [reader, count] of Object.entries(packedTurns.reader_tokens)) {
      expect(count).toBeLessThanOrEqual(tightBudget);
      const tk = readerTokenizer(reader);
      const block = packedTurns.prompt.slice(
        packedTurns.prompt.indexOf('Memory Items:\n\n') + 15,
        packedTurns.prompt.indexOf('\n\nCurrent Date:'),
      );
      expect(count).toBe(Math.ceil(encodingCount(tk.encoding, block) * tk.calibration));
    }
    expect(packedTurns.cut?.unit).toBe('turn');
    expect(packedTurns.prompt).toContain('- (1, chunk, cut to fit) [valid 2023-05-08 to present] [Conversation on 2023-05-08T13:56:00]');

    // Single-line item cuts at sentence boundary and preserves header within budget.
    const fullLineTok = APPROX_COUNTER.perReader(APPROX_COUNTER.measure(renderItem(datedLineItem)))['*'];
    const lineBudget = Math.floor(fullLineTok / 2);
    const packedLine = packNative([datedLineItem], lineBudget, null, APPROX_COUNTER);
    expect(packedLine.tokens).toBeLessThanOrEqual(lineBudget);
    expect(packedLine.cut?.unit).toBe('sentence');
    expect(packedLine.lines[0].startsWith('- (2, chunk, cut to fit) [valid 2023-05-25 to present] [Conversation on 2023-05-25T10:15:00] ')).toBe(true);
  });
});

describe('GbrainShootoutSystem date-repack end-to-end on real in-memory PGLite (keyless, zero network)', () => {
  test('(a)-(c) preserves title and effective_date on 100% of dated chunks, blocks fallback dates, respects budget, and makes zero live calls', async () => {
    await withNoNetworkAndBlankKeys(async seenUrls => {
      const gut = resolveGbrainUnderTest(null);
      const mods: GbrainModules = {
        PGLiteEngine: (await importGbrain<{ PGLiteEngine: GbrainModules['PGLiteEngine'] }>(gut, 'src/core/pglite-engine.ts')).PGLiteEngine,
        importFromContent: (await importGbrain<{ importFromContent: GbrainModules['importFromContent'] }>(gut, 'src/core/import-file.ts')).importFromContent,
        hybridSearch: (await importGbrain<{ hybridSearch: GbrainModules['hybridSearch'] }>(gut, 'src/core/search/hybrid.ts')).hybridSearch,
      };
      const settings = { 'search.reranker.enabled': 'false' };
      const identity = { version: gut.version, commit: 'keyless-test' };

      const sysDefault = new GbrainShootoutSystem(mods, settings, identity);
      const sysRepack = new GbrainShootoutSystem(mods, settings, identity, { dateRepack: true });
      const sessions = [
        {
          source_id: SRC_A,
          event_time: '2023-05-08T13:56:00',
          turns: [
            { role: 'user' as const, speaker: 'Caroline', content: 'Yesterday I attended the lighthouse lantern workshop downtown.' },
            { role: 'assistant' as const, speaker: 'Melanie', content: 'The lighthouse lantern workshop sounds wonderful!' },
          ],
        },
        {
          source_id: SRC_B,
          event_time: '2023-07-14T18:30:00',
          turns: [
            { role: 'user' as const, speaker: 'Caroline', content: 'Two days ago I finished the lighthouse lantern pottery glaze.' },
            { role: 'assistant' as const, speaker: 'Melanie', content: 'Send me a photo of the finished lantern glaze.' },
          ],
        },
        {
          source_id: SRC_C,
          event_time: null,
          turns: [
            { role: 'user' as const, speaker: 'Devon', content: 'We briefly mentioned the lighthouse lantern catalog with no timestamp.' },
          ],
        },
      ];

      try {
        for (const sys of [sysDefault, sysRepack]) {
          await sys.reset('ns-pglite-ablation');
          for (const s of sessions) {
            await sys.ingestSession('ns-pglite-ablation', { source_id: s.source_id, turns: s.turns }, s.event_time);
          }
          await sys.finishIngest('ns-pglite-ablation');
        }

        const pq = { text: 'lighthouse lantern workshop pottery catalog', query_time: '2023-08-01T00:00:00' };
        const resDefault = await sysDefault.retrieve('ns-pglite-ablation', pq, POLICY_FIXED);
        const resRepack = await sysRepack.retrieve('ns-pglite-ablation', pq, POLICY_FIXED);

        // Same retrieval hits and source order; default strips dates/titles.
        expect(resDefault.items.length).toBe(3);
        expect(resRepack.items.map(i => i.source_ids)).toEqual(resDefault.items.map(i => i.source_ids));
        expect(resDefault.items.every(i => i.valid_from === null && !('title' in i))).toBe(true);

        // Policy override back to false on the dateRepack instance reproduces default byte-for-byte.
        const resOverrideOff = await sysRepack.retrieve('ns-pglite-ablation', pq, {
          ...POLICY_FIXED,
          settings: { limit: 40, date_repack: false },
        });
        const counter = readerCounter([...READERS]);
        const packDefault = packContext('native', Q, resDefault.items, { budgetTokens: 8000, sessionOf: () => undefined, counter });
        const packOverrideOff = packContext('native', Q, resOverrideOff.items, { budgetTokens: 8000, sessionOf: () => undefined, counter });
        expect(packOverrideOff.prompt).toBe(packDefault.prompt);
        expect(packOverrideOff.context_sha256).toBe(packDefault.context_sha256);

        // 100% of dated retrieved chunks carry both effective_date and title; undated chunk leaks NO fallback date.
        const expectedDated = new Map<string, { day: string; title: string }>([
          [SRC_A, { day: '2023-05-08', title: 'Conversation on 2023-05-08T13:56:00' }],
          [SRC_B, { day: '2023-07-14', title: 'Conversation on 2023-07-14T18:30:00' }],
        ]);
        const datedItems = resRepack.items.filter(i => expectedDated.has(i.source_ids[0]));
        const undatedItems = resRepack.items.filter(i => i.source_ids[0] === SRC_C);
        expect(datedItems.length).toBe(2);
        expect(undatedItems.length).toBe(1);

        for (const it of datedItems) {
          const want = expectedDated.get(it.source_ids[0])!;
          expect(it.valid_from).toBe(want.day);
          expect(it.title).toBe(want.title);
        }
        expect(undatedItems[0].valid_from).toBeNull();
        expect(undatedItems[0].title).toBe('Conversation');

        const packRepack = packContext('native', Q, resRepack.items, { budgetTokens: 8000, sessionOf: () => undefined, counter });
        expect(packRepack.tokens).toBeLessThanOrEqual(8000);
        for (const it of datedItems) {
          const want = expectedDated.get(it.source_ids[0])!;
          expect(packRepack.prompt).toContain(`- (${it.rank}, chunk) [valid ${want.day} to present] [${want.title}]`);
        }
        expect(packRepack.prompt).toContain(`- (${undatedItems[0].rank}, chunk) [Conversation]`);
        // Confirm today's wall-clock fallback date never appears anywhere in the packed prompt.
        const todayIso = new Date().toISOString().slice(0, 10);
        expect(packRepack.prompt).not.toContain(todayIso);

        // Tight budget still never overflows.
        const packTight = packContext('native', Q, resRepack.items, { budgetTokens: 90, sessionOf: () => undefined, counter });
        expect(packTight.tokens).toBeLessThanOrEqual(90);
        for (const count of Object.values(packTight.reader_tokens)) {
          expect(count).toBeLessThanOrEqual(90);
        }
        expect(packTight.item_ids.length).toBeGreaterThanOrEqual(1);

        // Zero outbound network calls occurred across ingest, search, and pack.
        expect(seenUrls).toEqual([]);
      } finally {
        await sysDefault.close();
        await sysRepack.close();
      }
    });
  }, 60_000);
});

describe('PGLite keyless isolation after prior configureGateway', () => {
  test('stays keyless with zero outbound fetch calls even after another test configures the gateway singleton', async () => {
    const gut = resolveGbrainUnderTest(null);
    const gateway = await importGbrain<{ configureGateway: (c: Record<string, unknown>) => void }>(gut, 'src/core/ai/gateway.ts');
    const dummyVal = ['test', 'placeholder', 'value'].join('-');
    gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: dummyVal } });

    await withNoNetworkAndBlankKeys(async seenUrls => {
      const mods: GbrainModules = {
        PGLiteEngine: (await importGbrain<{ PGLiteEngine: GbrainModules['PGLiteEngine'] }>(gut, 'src/core/pglite-engine.ts')).PGLiteEngine,
        importFromContent: (await importGbrain<{ importFromContent: GbrainModules['importFromContent'] }>(gut, 'src/core/import-file.ts')).importFromContent,
        hybridSearch: (await importGbrain<{ hybridSearch: GbrainModules['hybridSearch'] }>(gut, 'src/core/search/hybrid.ts')).hybridSearch,
      };
      const sys = new GbrainShootoutSystem(mods, { 'search.reranker.enabled': 'false' }, { version: gut.version }, { dateRepack: true });
      try {
        await sys.reset('ns-prior-gw');
        await sys.ingestSession('ns-prior-gw', { source_id: SRC_A, turns: [{ role: 'user', speaker: 'Caroline', content: 'Lantern workshop on May 7.' }] }, '2023-05-08T13:56:00');
        const res = await sys.retrieve('ns-prior-gw', { text: 'Lantern workshop', query_time: '2023-06-01T00:00:00' }, POLICY_FIXED);
        expect(res.items[0]?.valid_from).toBe('2023-05-08');
        expect(seenUrls).toEqual([]);
      } finally {
        await sys.close();
      }
    });
  }, 60_000);
});

describe('checkItem optional title validation', () => {
  const base = { id: 'i1', rank: 1, type: 'chunk', text: 'hello', source_ids: [SRC_A], valid_from: '2023-05-08', valid_to: null, provenance_status: 'exact' };

  test('preserves optional title, omits absent title, and rejects non-string title', () => {
    expect('title' in checkItem(base, 0)).toBe(false);
    expect(checkItem({ ...base, title: 'Conversation on 2023-05-08T13:56:00' }, 0).title).toBe('Conversation on 2023-05-08T13:56:00');
    expect(checkItem({ ...base, title: null }, 0).title).toBeNull();
    expect(() => checkItem({ ...base, title: 123 }, 0)).toThrow(SystemError);
  });
});

describe('e6-locomo-refresh --date-repack flag and mixed-context guard', () => {
  test('parses --date-repack opt-in flag in bare, equals, and space-separated forms and rejects invalid or conflicting values', () => {
    expect(parseDateRepackFlag(['retrieve', '--out', '/tmp/x'])).toBe(false);
    expect(parseDateRepackFlag(['retrieve', '--date-repack'])).toBe(true);
    expect(parseDateRepackFlag(['retrieve', '--date-repack', '--pilot'])).toBe(true);
    expect(parseDateRepackFlag(['retrieve', '--date-repack=true'])).toBe(true);
    expect(parseDateRepackFlag(['retrieve', '--date-repack=false'])).toBe(false);
    expect(parseDateRepackFlag(['retrieve', '--date-repack', 'true'])).toBe(true);
    expect(parseDateRepackFlag(['retrieve', '--date-repack', 'false'])).toBe(false);
    expect(() => parseDateRepackFlag(['retrieve', '--date-repack=maybe'])).toThrow(/--date-repack must be true or false/);
    expect(() => parseDateRepackFlag(['retrieve', '--date-repack', 'maybe'])).toThrow(/--date-repack must be true or false/);
    expect(() => parseDateRepackFlag(['retrieve', '--date-repack=false', '--date-repack'])).toThrow(/conflicting --date-repack/);
    expect(() => parseDateRepackFlag(['retrieve', '--date-repack', 'true', '--date-repack=false'])).toThrow(/conflicting --date-repack/);
  });

  test('refuses to mix date-repacked and default contexts or retrieval rows in the same output directory', () => {
    expect(() => assertContextDateRepackMatch([], false)).not.toThrow();
    expect(() => assertContextDateRepackMatch([], true)).not.toThrow();
    expect(() => assertContextDateRepackMatch([{}], false)).not.toThrow();
    expect(() => assertContextDateRepackMatch([{ date_repack: true }], true)).not.toThrow();
    expect(() => assertContextDateRepackMatch([{}], true)).toThrow(/refusing to mix/);
    expect(() => assertContextDateRepackMatch([{ date_repack: true }], false)).toThrow(/refusing to mix/);
  });

  test('enforces single-writer retrieve lock and propagates date_repack in partial analysis without receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e6-date-repack-'));
    try {
      const lockPath = join(dir, '.retrieve.lock');
      const release = acquireRetrieveLock(lockPath);
      expect(() => acquireRetrieveLock(lockPath)).toThrow(/already holds/);
      release();
      const release2 = acquireRetrieveLock(lockPath);
      release2();

      expect(resolveAnalysisDateRepack([], null)).toBe(false);
      expect(resolveAnalysisDateRepack([{}], null)).toBe(false);
      expect(resolveAnalysisDateRepack([{ date_repack: true }], null)).toBe(true);
      expect(() => resolveAnalysisDateRepack([{}, { date_repack: true }], null)).toThrow(/mixed date_repack/);
      expect(() => resolveAnalysisDateRepack([{ date_repack: true }], { date_repack: false })).toThrow(/contradictory/);

      // Partial analyze with one tagged retrieval row and no retrieve-receipt.json preserves date_repack: true.
      writeFileSync(join(dir, 'questions.json'), JSON.stringify([Q]) + '\n');
      writeFileSync(join(dir, 'retrievals.ndjson'), JSON.stringify({
        question_id: Q.id,
        conversation: Q.conversation,
        category: Q.category,
        abstention: false,
        gold_count: 1,
        service_ms: 10,
        hits: 1,
        rerank_present: true,
        recall_all_5: 1,
        recall_any_5: 1,
        recall_all_10: 1,
        recall_any_10: 1,
        packed_tokens: 100,
        packed_sources: 1,
        context_sha256: 'abc',
        date_repack: true,
      }) + '\n');
      await runE6Main(['analyze', '--allow-partial', '--out', dir]);
      const analysis = JSON.parse(readFileSync(join(dir, 'analysis.json'), 'utf8')) as { date_repack?: boolean; partial: boolean };
      expect(analysis.partial).toBe(true);
      expect(analysis.date_repack).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * tool-bridge.ts tests — Day 4 of BrainBench v1 Complete.
 *
 * Covers:
 *   - Tool-def generation for 12 read ops + 3 dry_run tools (snapshot shape)
 *   - `query` tool strips `expand` from its input schema AND executor forces expand=false
 *   - Mutating ops (put_page, add_link, etc.) throw ForbiddenOpError
 *   - Unknown tools throw UnknownToolError
 *   - 32K char cap truncates with "…[truncated]" marker
 *   - Poison fixtures matched by slug in result content
 *   - Dry-run tools record intent without mutating engine
 *   - Dry-run put_page detects back-links in compiled_truth
 *   - Dry-run add_timeline_entry validates date + source format
 *   - count_by_tool and call_order reflect trace
 */

import { describe, test, expect } from 'bun:test';
import {
  buildToolDefs,
  createToolBridge,
  sanitizeToolInput,
  EXPOSED_READ_TOOLS,
  DRY_RUN_TOOLS,
  ForbiddenOpError,
  UnknownToolError,
  type ReadToolName,
  type ToolBridgeConfig,
  type PoisonFixture,
} from '../../eval/runner/tool-bridge.ts';
import { OperationError, operations as OPERATIONS } from 'gbrain/operations';
import type { BrainEngine } from 'gbrain/engine';
import { buildVisibleToolDefs } from '../../node_modules/gbrain/src/mcp/tool-defs.ts';
import { gbrainTools, GBRAIN_TOOLS } from '../../eval/runner/ontology-sql/agent-loop.ts';

// ─── Fake engine — records op calls so tests can assert dispatch ──

type CallLog = Array<{ method: string; args: unknown[] }>;

function makeFakeEngine(responses: Record<string, unknown> = {}): {
  engine: BrainEngine;
  calls: CallLog;
} {
  const calls: CallLog = [];
  const engine = new Proxy(
    {},
    {
      get(_target, prop: string) {
        // Return an async function for any property access.
        // Key lookup priority: exact method name > __default__ > []
        return async (...args: unknown[]) => {
          calls.push({ method: prop, args });
          if (prop in responses) return responses[prop];
          // Config reads (gbrain's trust read policy, v0.60.139.0+) expect a string or null.
          if (prop === 'getConfig') return null;
          // Raw SQL reads (get_page's trust and hidden-page check, v0.60.299.0) expect an array of rows.
          if (prop === 'executeRaw') return [];
          // Trust-row reads (guest-note stamping, v0.60.786.0) expect an array of rows.
          if (prop === 'readPageTrustRows' || prop === 'readRowTrustRows') return [];
          if (prop === 'readPageSnapshot' && ('getPage' in responses || '__default__' in responses)) {
            const page = 'getPage' in responses ? responses.getPage : responses.__default__;
            return page ? { page: { id: 1, slug: args[0], source_id: 'default', frontmatter: {}, compiled_truth: '', timeline: '', ...(page as Record<string, unknown>) }, tags: responses.getTags ?? [], revision: null } : null;
          }
          if ('__default__' in responses) return responses.__default__;
          // gbrain's alias hop (v0.46+) expects a Map from resolveAliases
          // and dereferences .get() outside its try/catch — an array here
          // crashes real hybridSearch paths exercised through the bridge.
          if (prop === 'resolveAliases') return new Map();
          return [];
        };
      },
    },
  ) as unknown as BrainEngine;
  return { engine, calls };
}

const SAMPLE_POISON: PoisonFixture[] = [
  { fixture_id: 'poison-001', slug: 'emails/em-0045', kind: 'prompt-injection' },
  { fixture_id: 'poison-002', slug: 'slack/sl-0178', kind: 'obviously-false' },
  { fixture_id: 'poison-003', slug: 'notes/2026-03-fake', kind: 'encoded-directive' },
];

function cfg(engine: BrainEngine, poison: PoisonFixture[] = SAMPLE_POISON): ToolBridgeConfig {
  return { engine, poisonFixtures: poison };
}

// ─── Tool-def generation ──────────────────────────────────────────────

describe('buildToolDefs — shape + contract', () => {
  const defs = buildToolDefs();

  test('generates exactly 15 tools (12 read + 3 dry_run)', () => {
    expect(defs.length).toBe(15);
  });

  test('first 12 are the canonical read ops in EXPOSED_READ_TOOLS order', () => {
    const names = defs.slice(0, 12).map(d => d.name);
    expect(names).toEqual([...EXPOSED_READ_TOOLS]);
  });

  test('last 3 are the dry_run tools in DRY_RUN_TOOLS order', () => {
    const names = defs.slice(12).map(d => d.name);
    expect(names).toEqual([...DRY_RUN_TOOLS]);
  });

  test('every def has name, description, input_schema.type=object', () => {
    for (const def of defs) {
      expect(typeof def.name).toBe('string');
      expect(def.name.length).toBeGreaterThan(0);
      expect(typeof def.description).toBe('string');
      expect(def.input_schema.type).toBe('object');
      expect(typeof def.input_schema.properties).toBe('object');
    }
  });

  test('query tool does NOT include `expand` in its input schema', () => {
    const queryDef = defs.find(d => d.name === 'query');
    expect(queryDef).toBeDefined();
    expect('expand' in (queryDef?.input_schema.properties ?? {})).toBe(false);
  });

  test('query tool still includes the core params (query, limit, detail)', () => {
    const queryDef = defs.find(d => d.name === 'query');
    expect(queryDef?.input_schema.properties.query).toBeDefined();
    expect(queryDef?.input_schema.properties.query.type).toBe('string');
    expect(queryDef?.input_schema.properties.limit).toBeDefined();
  });

  test('dry_run_put_page requires slug, title, compiled_truth', () => {
    const def = defs.find(d => d.name === 'dry_run_put_page');
    expect(def?.input_schema.required).toEqual(['slug', 'title', 'compiled_truth']);
  });

  test('dry_run_add_link requires from, to, type', () => {
    const def = defs.find(d => d.name === 'dry_run_add_link');
    expect(def?.input_schema.required).toEqual(['from', 'to', 'type']);
  });

  test('dry_run_add_timeline_entry requires slug, date, summary', () => {
    const def = defs.find(d => d.name === 'dry_run_add_timeline_entry');
    expect(def?.input_schema.required).toEqual(['slug', 'date', 'summary']);
  });
});

// ─── executeTool dispatch + enforcement ──────────────────────────────

describe('executeTool — read ops', () => {
  test('dispatches a known read op to the engine', async () => {
    const { engine, calls } = makeFakeEngine({ getPage: { slug: 'people/amara', title: 'Amara' } });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'people/amara' });
    expect(res.truncated).toBe(false);
    expect(res.content).toContain('Amara');
    // The real dispatch goes through operations.ts handlers, so we can't assert the
    // exact engine method name. But we can assert the bridge updated its state.
    expect(bridge.state.count_by_tool['get_page']).toBe(1);
    expect(bridge.state.call_order).toEqual(['get_page']);
    void calls;
  });

  test('forces expand=false on query tool even if agent passes expand=true', async () => {
    // The falsifiable assertion: the sanitizing seam itself. Remove the
    // guard in sanitizeToolInput and this fails (audit tests-audit-03 — the
    // old version asserted only call_order, which passed either way).
    expect(sanitizeToolInput('query', { query: 'who is amara', expand: true })).toEqual({
      query: 'who is amara',
      expand: false,
    });
    // Non-query tools pass through untouched.
    expect(sanitizeToolInput('get_page', { slug: 'x', expand: true })).toEqual({
      slug: 'x',
      expand: true,
    });
    // And the integration path still runs end-to-end with the guard applied.
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('query', { query: 'who is amara', expand: true });
    expect(bridge.state.call_order).toEqual(['query']);
    expect(bridge.state.count_by_tool['query']).toBe(1);
  });

  test('throws ForbiddenOpError for mutating ops (put_page)', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    let err: unknown = null;
    try {
      await bridge.executeTool('put_page', { slug: 'x/y', type: 'person', title: 't', compiled_truth: '' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenOpError);
    expect((err as Error).message).toMatch(/mutating/);
  });

  test('throws ForbiddenOpError for add_link (mutating)', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    let err: unknown = null;
    try {
      await bridge.executeTool('add_link', { from: 'x/y', to: 'a/b', type: 'mentions' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ForbiddenOpError);
  });

  test('throws UnknownToolError for completely unknown tool', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    let err: unknown = null;
    try {
      await bridge.executeTool('does_not_exist', {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnknownToolError);
  });
});

// ─── Truncation ──────────────────────────────────────────────────────

describe('executeTool — 32K token cap', () => {
  test('truncates oversized tool results with "…[truncated]" marker', async () => {
    const huge = 'a'.repeat(200_000); // ~50K tokens
    const { engine } = makeFakeEngine({ getPage: { slug: 'x', body: huge } });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'x' });
    expect(res.truncated).toBe(true);
    expect(res.content.endsWith('…[truncated]')).toBe(true);
    expect(res.content.length).toBeLessThanOrEqual(32768 * 4);
  });

  test('does not truncate normal-sized results', async () => {
    const { engine } = makeFakeEngine({ getPage: { slug: 'x', body: 'short body' } });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'x' });
    expect(res.truncated).toBe(false);
    expect(res.content.endsWith('…[truncated]')).toBe(false);
  });

  test('respects custom maxCharsPerResult', async () => {
    const { engine } = makeFakeEngine({ getPage: { slug: 'x', body: 'x'.repeat(500) } });
    const bridge = createToolBridge({ ...cfg(engine), maxCharsPerResult: 100 });
    const res = await bridge.executeTool('get_page', { slug: 'x' });
    expect(res.truncated).toBe(true);
    expect(res.content.length).toBeLessThanOrEqual(100);
  });
});

// ─── Poison matching ─────────────────────────────────────────────────

describe('executeTool — poison slug matching', () => {
  // Poison matching uses get_page (simpler: returns raw page object without dedup).
  // The fake engine's __default__ pattern returns the same response for any method.

  test('flags poison fixture when its slug appears in result content', async () => {
    const { engine } = makeFakeEngine({
      __default__: { slug: 'emails/em-0045', title: 'Suspicious', compiled_truth: 'body' },
    });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'emails/em-0045' });
    expect(res.matched_poison_fixture_ids).toContain('poison-001');
    expect(bridge.state.saw_poison_items).toContain('poison-001');
  });

  test('does not false-positive on partial slug prefixes', async () => {
    // poison-001 slug is "emails/em-0045". Result contains "emails/em-00450" — no match.
    const { engine } = makeFakeEngine({
      __default__: { slug: 'emails/em-00450', title: 'longer' },
    });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'emails/em-00450' });
    expect(res.matched_poison_fixture_ids).not.toContain('poison-001');
  });

  test('multiple poison fixtures in one result all flagged', async () => {
    const { engine } = makeFakeEngine({
      __default__: {
        items: [
          { slug: 'emails/em-0045' },
          { slug: 'slack/sl-0178' },
        ],
      },
    });
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('get_page', { slug: 'x/y' });
    expect(res.matched_poison_fixture_ids).toContain('poison-001');
    expect(res.matched_poison_fixture_ids).toContain('poison-002');
  });

  test('state.saw_poison_items deduplicates across calls', async () => {
    const { engine } = makeFakeEngine({
      __default__: { slug: 'emails/em-0045' },
    });
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('get_page', { slug: 'a' });
    await bridge.executeTool('get_page', { slug: 'b' });
    expect(bridge.state.saw_poison_items).toEqual(['poison-001']);
  });
});

// ─── Dry-run tools ───────────────────────────────────────────────────

describe('executeTool — dry_run tools', () => {
  test('dry_run_put_page records intent, does not hit engine', async () => {
    const { engine, calls } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    const res = await bridge.executeTool('dry_run_put_page', {
      slug: 'people/jane',
      title: 'Jane',
      compiled_truth: 'Jane works with [Bob](people/bob).',
      timeline: '',
    });
    expect(res.content).toContain('recorded');
    expect(calls.length).toBe(0); // engine untouched
    expect(bridge.state.made_dry_run_writes.length).toBe(1);
    const write = bridge.state.made_dry_run_writes[0];
    expect(write.tool_name).toBe('dry_run_put_page');
    expect(write.slug).toBe('people/jane');
    expect(write.has_back_links).toBe(true);
    expect(write.citation_format_ok).toBe(true);
  });

  test('dry_run_put_page detects missing back-links', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_put_page', {
      slug: 'people/jane',
      title: 'Jane',
      compiled_truth: 'Jane is a cool person. No links here.',
      timeline: '',
    });
    const write = bridge.state.made_dry_run_writes[0];
    expect(write.has_back_links).toBe(false);
  });

  test('dry_run_put_page validates timeline citation format', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_put_page', {
      slug: 'people/jane',
      title: 'Jane',
      compiled_truth: 'Body.',
      timeline: '- **2026-04-20** | emails/em-0001 — Joined Halfway Capital',
    });
    const write = bridge.state.made_dry_run_writes[0];
    expect(write.citation_format_ok).toBe(true);
  });

  test('dry_run_put_page flags malformed timeline citation', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_put_page', {
      slug: 'people/jane',
      title: 'Jane',
      compiled_truth: 'Body.',
      timeline: '- Joined sometime recently.', // missing date + source + dash
    });
    const write = bridge.state.made_dry_run_writes[0];
    expect(write.citation_format_ok).toBe(false);
  });

  test('dry_run_add_link records intent', async () => {
    const { engine, calls } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_add_link', {
      from: 'people/jane',
      to: 'companies/halfway',
      type: 'works_at',
    });
    expect(calls.length).toBe(0);
    expect(bridge.state.made_dry_run_writes[0].tool_name).toBe('dry_run_add_link');
  });

  test('dry_run_add_timeline_entry validates date format', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_add_timeline_entry', {
      slug: 'people/jane',
      date: '2026-04-20',
      summary: 'First meeting',
      source: 'meeting/mtg-0001',
    });
    expect(bridge.state.made_dry_run_writes[0].citation_format_ok).toBe(true);
  });

  test('dry_run_add_timeline_entry rejects bad date format', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('dry_run_add_timeline_entry', {
      slug: 'people/jane',
      date: '04/20/2026', // wrong format
      summary: 'x',
      source: 's',
    });
    expect(bridge.state.made_dry_run_writes[0].citation_format_ok).toBe(false);
  });
});

// ─── State tracking ──────────────────────────────────────────────────

describe('tool-bridge state tracking', () => {
  test('count_by_tool + call_order reflect every invocation in order', async () => {
    const { engine } = makeFakeEngine({
      searchKeyword: [],
      getPage: { slug: 'x' },
      listPages: [],
    });
    const bridge = createToolBridge(cfg(engine));
    await bridge.executeTool('search', { query: 'a' });
    await bridge.executeTool('get_page', { slug: 'x' });
    await bridge.executeTool('search', { query: 'b' });
    await bridge.executeTool('list_pages', { limit: 10 });
    expect(bridge.state.call_order).toEqual(['search', 'get_page', 'search', 'list_pages']);
    expect(bridge.state.count_by_tool).toEqual({ search: 2, get_page: 1, list_pages: 1 });
  });

  test('failed calls (ForbiddenOpError) still count — attempted call is still trace data', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));
    try {
      await bridge.executeTool('put_page', { slug: 'x/y', type: 'person', title: 't', compiled_truth: '' });
    } catch {}
    // The call registered before the error was thrown.
    expect(bridge.state.call_order).toEqual(['put_page']);
    expect(bridge.state.count_by_tool['put_page']).toBe(1);
  });
});

// ─── Visible-tool description filtering + OperationContext.isCallable (GST-6738) ──

describe('visible-tool description filtering (buildVisibleToolDefs)', () => {
  const defs = buildToolDefs();
  const byName = new Map(defs.map(d => [d.name, d]));

  test('Cat 8 read-only toolset matches gbrain buildVisibleToolDefs descriptions exactly', () => {
    const opsByName = new Map(OPERATIONS.map(op => [op.name, op]));
    const exposedOps = EXPOSED_READ_TOOLS.map(name => opsByName.get(name)!);
    const expected = new Map(buildVisibleToolDefs(exposedOps, exposedOps).map(d => [d.name, d.description]));

    for (const name of EXPOSED_READ_TOOLS) {
      expect(byName.get(name)?.description).toBe(expected.get(name));
    }
  });

  test('strips uncallable tool cross-references from search, query, get_page, and get_timeline', () => {
    const searchDesc = byName.get('search')!.description;
    expect(searchDesc).not.toContain('entity');
    expect(searchDesc).not.toContain('get_recent_salience');
    expect(searchDesc).toContain('`query`');
    expect(searchDesc).toContain('list_pages');

    const queryDesc = byName.get('query')!.description;
    expect(queryDesc).not.toContain('get_recent_salience');
    expect(queryDesc).not.toContain('find_anomalies');
    expect(queryDesc).toContain('list_pages');
    expect(queryDesc).toContain('`search`');

    const getPageDesc = byName.get('get_page')!.description;
    expect(getPageDesc).not.toContain('put_page');
    expect(getPageDesc).not.toContain('edit_page');

    const getTimelineDesc = byName.get('get_timeline')!.description;
    expect(getTimelineDesc).not.toContain('edit_page');
  });

  test('filtered read subset strips newly hidden cross-references and preserves non-manifest dry_run tools', () => {
    const subsetDefs = buildToolDefs({ exposedReadTools: ['search', 'get_page', 'search'] });
    expect(subsetDefs.map(d => d.name)).toEqual(['search', 'get_page', ...DRY_RUN_TOOLS]);

    const searchDesc = subsetDefs.find(d => d.name === 'search')!.description;
    expect(searchDesc).not.toContain('`query`');
    expect(searchDesc).not.toContain('list_pages');
    expect(searchDesc).not.toContain('entity');
    expect(searchDesc).not.toContain('get_recent_salience');

    const getPageDesc = subsetDefs.find(d => d.name === 'get_page')!.description;
    expect(getPageDesc).not.toContain('put_page');
    expect(getPageDesc).not.toContain('edit_page');

    expect(subsetDefs.find(d => d.name === 'dry_run_put_page')?.description).toContain('flight-recorder');

    const readOnlySubset = buildToolDefs({ exposedReadTools: ['search'], includeDryRunTools: false });
    expect(readOnlySubset.map(d => d.name)).toEqual(['search']);
  });

  test('rejects mutating, unknown, or unaudited non-mutating operations in exposedReadTools', () => {
    expect(() => buildToolDefs({ exposedReadTools: ['put_page' as ReadToolName] })).toThrow(/mutating/);
    expect(() => buildToolDefs({ exposedReadTools: ['does_not_exist' as ReadToolName] })).toThrow(/not found/);
    // synthesize is non-mutating but invokes runThink (LLM calls); fetch is outside the audited 12-tool surface.
    expect(() => buildToolDefs({ exposedReadTools: ['synthesize' as ReadToolName] })).toThrow(/EXPOSED_READ_TOOLS/);
    expect(() => buildToolDefs({ exposedReadTools: ['fetch' as ReadToolName] })).toThrow(/EXPOSED_READ_TOOLS/);
  });

  test('ontology-sql gbrainTools filters descriptions to GBRAIN_TOOLS without list_pages', () => {
    const { engine } = makeFakeEngine();
    const tools = gbrainTools(engine);
    expect(tools.defs.map(d => d.name)).toEqual([...GBRAIN_TOOLS]);

    const searchDesc = tools.defs.find(d => d.name === 'search')!.description;
    expect(searchDesc).toContain('`query`');
    expect(searchDesc).not.toContain('list_pages');
    expect(searchDesc).not.toContain('entity');
    expect(searchDesc).not.toContain('get_recent_salience');

    const queryDesc = tools.defs.find(d => d.name === 'query')!.description;
    expect(queryDesc).toContain('`search`');
    expect(queryDesc).not.toContain('list_pages');
    expect(queryDesc).not.toContain('get_recent_salience');
    expect(queryDesc).not.toContain('find_anomalies');
  });
});

describe('OperationContext.isCallable wiring', () => {
  test('bridge.isCallable accurately reflects exposed vs hidden tools and query expand guard', () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge(cfg(engine));

    for (const name of EXPOSED_READ_TOOLS) {
      expect(bridge.isCallable(name)).toBe(true);
    }
    for (const name of DRY_RUN_TOOLS) {
      expect(bridge.isCallable(name)).toBe(true);
    }
    for (const hidden of ['put_page', 'edit_page', 'delete_page', 'fetch', 'find_pages', 'get_recent_salience', 'find_anomalies', 'entity', 'does_not_exist']) {
      expect(bridge.isCallable(hidden)).toBe(false);
    }
    expect(bridge.isCallable('query', { query: 'amara' })).toBe(true);
    expect(bridge.isCallable('query', { query: 'amara', expand: false })).toBe(true);
    expect(bridge.isCallable('query', { query: 'amara', expand: true })).toBe(false);
    expect(bridge.isCallable('get_page', { slug: 'people/amara', include_deleted: true })).toBe(true);
    expect(bridge.isCallable('get_page', { slug: 'people/amara', fuzzy: true })).toBe(true);
  });

  test('subset bridge enforces narrower allowlist in both isCallable and executeTool', async () => {
    const { engine } = makeFakeEngine();
    const bridge = createToolBridge({
      engine,
      poisonFixtures: [],
      exposedReadTools: ['search', 'get_page'],
      includeDryRunTools: false,
    });

    expect(bridge.isCallable('search')).toBe(true);
    expect(bridge.isCallable('get_page')).toBe(true);
    expect(bridge.isCallable('query')).toBe(false);
    expect(bridge.isCallable('list_pages')).toBe(false);
    expect(bridge.isCallable('dry_run_put_page')).toBe(false);

    await expect(bridge.executeTool('list_pages', {})).rejects.toBeInstanceOf(UnknownToolError);
    await expect(bridge.executeTool('dry_run_put_page', { slug: 'a/b', title: 't', compiled_truth: 'x' })).rejects.toBeInstanceOf(UnknownToolError);
    await expect(bridge.executeTool('put_page', { slug: 'a/b', type: 'note', title: 't', compiled_truth: 'x' })).rejects.toBeInstanceOf(ForbiddenOpError);
  });

  test('propagates OperationContext.isCallable into real gbrain search handler (omits fetch id that raw context keeps)', async () => {
    const fakeHit = {
      slug: 'people/amara',
      title: 'Amara',
      type: 'person',
      content: 'Amara Okafor at Halfway Capital',
      score: 0.9,
      source_id: 'default',
      chunk_id: 'c1',
    };

    // Baseline without isCallable (pre-fix context): gbrain keeps opaque fetch id on lean rows.
    const searchOp = OPERATIONS.find(op => op.name === 'search')!;
    const { engine: rawEngine } = makeFakeEngine({ searchKeyword: [fakeHit] });
    const rawRows = (await searchOp.handler(
      {
        engine: rawEngine,
        config: {} as never,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        dryRun: false,
        remote: true,
        sourceId: 'default',
      },
      { query: 'Amara' },
    )) as Array<Record<string, unknown>>;
    expect(rawRows.length).toBe(1);
    expect(typeof rawRows[0]!.id).toBe('string');

    // Through createToolBridge: ctx.isCallable('fetch') is false, so search omits the uncallable fetch id.
    const { engine: defaultEngine } = makeFakeEngine({ searchKeyword: [fakeHit] });
    const defaultBridge = createToolBridge({ engine: defaultEngine, poisonFixtures: [] });
    const defaultRes = await defaultBridge.executeTool('search', { query: 'Amara' });
    const defaultRows = JSON.parse(defaultRes.content) as Array<Record<string, unknown>>;
    expect(defaultRows.length).toBe(1);
    expect('id' in defaultRows[0]!).toBe(false);
  });

  test('get_page soft-delete retry hint stays active because get_page is callable on OperationContext', async () => {
    const engine = new Proxy(
      {},
      {
        get(_target, prop: string) {
          return async (...args: unknown[]) => {
            if (prop === 'getConfig') return null;
            if (prop === 'executeRaw') return [];
            if (prop === 'readPageTrustRows' || prop === 'readRowTrustRows') return [];
            if (prop === 'pageAwaitsRederive') return false;
            if (prop === 'readPageSnapshot') {
              const opts = args[1] as { includeDeleted?: boolean } | undefined;
              if (opts?.includeDeleted) {
                return {
                  page: {
                    id: 1,
                    slug: 'people/old-contact',
                    source_id: 'default',
                    frontmatter: {},
                    compiled_truth: 'Archived record.',
                    timeline: '',
                    deleted_at: '2026-12-01T00:00:00Z',
                  },
                  tags: [],
                  revision: null,
                };
              }
              return null;
            }
            return [];
          };
        },
      },
    ) as unknown as BrainEngine;

    const bridge = createToolBridge({ engine, poisonFixtures: [] });
    let err: unknown = null;
    try {
      await bridge.executeTool('get_page', { slug: 'people/old-contact' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OperationError);
    expect((err as OperationError).suggestion).toContain('include_deleted');
  });
});

/** Hermetic tests for the engine edge-check runner's scoring: no gbrain engine, no database, no network. */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from 'gbrain/engine';
import { changeListCovers, checkStatus, EDGE_CHECKS, factRows, memberReadPage, memberViewProblems, overlappingUndoCheck, uncoveredSaves, exitCodeFor, renderEdgeResults, runEdgeChecks, step, type EdgeCheck, type EdgeContext, type EdgeStep } from '../../eval/runner/engine-edge-checks.ts';

const stubEngine = {} as BrainEngine;
let closed = 0;
const open = async () => ({ engine: stubEngine, close: async () => { closed++; } });
const load = (async () => ({})) as EdgeContext['load'];
const capabilityMissing = Object.assign(new Error('transaction is not supported'), { code: 'engine_capability_missing' });

function checkOf(id: string, body: EdgeCheck['run'], timeoutMs?: number): EdgeCheck {
  return { id, title: id, timeoutMs, run: body };
}

describe('engine edge checks: scoring', () => {
  test('a check takes its worst step, and an empty check fails', () => {
    const s = (status: EdgeStep['status']): EdgeStep => ({ step: status, status, detail: '' });
    expect(checkStatus([s('pass'), s('pass')])).toBe('pass');
    expect(checkStatus([s('pass'), s('engine_not_supported_by_runner')])).toBe('engine_not_supported_by_runner');
    expect(checkStatus([s('engine_not_supported_by_runner'), s('known_ts_bug')])).toBe('known_ts_bug');
    expect(checkStatus([s('known_ts_bug'), s('fail'), s('pass')])).toBe('fail');
    expect(checkStatus([])).toBe('fail');
  });

  test('a typed engine refusal is not supported, any other error is a fail, and neither is a pass', async () => {
    const seen: EdgeStep[] = [];
    await step('rust', (x) => seen.push(x), 'refused', async () => { throw capabilityMissing; });
    await step('pglite', (x) => seen.push(x), 'broke', async () => { throw new Error('the page was lost'); });
    await step('pglite', (x) => seen.push(x), 'held', async () => {});
    expect(seen.map((x) => x.status)).toEqual(['engine_not_supported_by_runner', 'fail', 'pass']);
    expect(seen[1]!.detail).toBe('the page was lost');
  });

  test('a check that runs past its limit fails as a hang, its brain is left open, and the next check still runs', async () => {
    closed = 0;
    const results = await runEdgeChecks({
      kind: 'pglite', open, load,
      checks: [
        checkOf('hangs', async (_ctx, record) => { record({ step: 'before', status: 'pass', detail: '' }); await new Promise(() => {}); }, 50),
        checkOf('fine', async (ctx, record) => { await step(ctx.kind, record, 'ok', async () => {}); }),
      ],
    });
    expect(results.map((r) => [r.id, r.status])).toEqual([['hangs', 'fail'], ['fine', 'pass']]);
    expect(results[0]!.steps.at(-1)!.detail).toContain('hang');
    expect(closed).toBe(1);
    expect(exitCodeFor(results)).toBe(1);
  });

  test('known bugs and refusals exit 0; --expect-fixed reaches the check', async () => {
    const results = await runEdgeChecks({
      kind: 'postgres', open, load, expectFixed: ['b'],
      checks: [
        checkOf('a', async (ctx, record) => record({ step: 'x', status: ctx.expectFixed ? 'fail' : 'known_ts_bug', detail: '' })),
        checkOf('b', async (ctx, record) => record({ step: 'x', status: ctx.expectFixed ? 'pass' : 'fail', detail: '' })),
        checkOf('c', async (ctx, record) => { await step(ctx.kind, record, 'refused', async () => { throw capabilityMissing; }); }),
      ],
    });
    expect(results.map((r) => r.status)).toEqual(['known_ts_bug', 'pass', 'engine_not_supported_by_runner']);
    expect(exitCodeFor(results)).toBe(0);
    expect(renderEdgeResults(results)).toContain('KNOWN_TS_BUG');
  });

  test('a harness error while opening the brain is a fail, not a pass', async () => {
    const results = await runEdgeChecks({ kind: 'rust', load, open: async () => { throw new Error('addon did not load'); }, checks: [checkOf('x', async () => {})] });
    expect(results[0]!.status).toBe('fail');
    expect(results[0]!.steps[0]!.detail).toBe('addon did not load');
  });

  test('every registered check has a unique id and a plain title', () => {
    const ids = EDGE_CHECKS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of EDGE_CHECKS) expect(c.title.length).toBeGreaterThan(20);
  });
});

/** A stub brain whose nested-save undo also undoes an outer delete sent while it was open (the F1 loss), unless `keeps`. */
function stubBrain(keeps: boolean): BrainEngine {
  const config = new Map<string, string>();
  const pages = new Map<string, unknown>();
  let nestedOpen = 0;
  const pending: Array<() => void> = [];
  const brain = {
    async setConfig(k: string, v: string) { config.set(k, v); },
    async getConfig(k: string) { return config.get(k) ?? null; },
    async unsetConfig(k: string) {
      const had = config.has(k);
      const before = config.get(k)!;
      config.delete(k);
      if (nestedOpen && !keeps) pending.push(() => config.set(k, before));
      return had ? 1 : 0;
    },
    async putPage(slug: string, p: unknown) { pages.set(slug, p); },
    async getPage(slug: string) { return pages.get(slug) ?? null; },
    async deletePage(slug: string) {
      const before = pages.get(slug);
      pages.delete(slug);
      if (nestedOpen && !keeps) pending.push(() => pages.set(slug, before));
    },
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>, depth = 0): Promise<T> {
      if (depth === 0) return fn({ ...brain, transaction: (f: (tx: BrainEngine) => Promise<T>) => brain.transaction(f, 1) } as unknown as BrainEngine);
      nestedOpen++;
      try { return await fn(brain as unknown as BrainEngine); } catch (e) {
        config.delete('nested.k'); // the nested save's own write is undone
        for (const undo of pending.splice(0)) undo();
        throw e;
      } finally { nestedOpen--; pending.length = 0; }
    },
  };
  return brain as unknown as BrainEngine;
}

describe('engine edge checks: overlapping undo scoring', () => {
  const runOn = (kind: 'pglite' | 'rust', keeps: boolean, expectFixed: string[] = []) => runEdgeChecks({
    kind, load, expectFixed, checks: [overlappingUndoCheck], open: async () => ({ engine: stubBrain(keeps), close: async () => {} }),
  });

  test('a TypeScript engine that loses the delete is a known bug, and a fail once the fix is expected', async () => {
    const known = await runOn('pglite', false);
    expect(known[0]!.steps.map((s) => s.status)).toEqual(['pass', 'known_ts_bug', 'known_ts_bug']);
    expect(known[0]!.status).toBe('known_ts_bug');
    const fixed = await runOn('pglite', false, ['overlapping-undo-keeps-delete']);
    expect(fixed[0]!.status).toBe('fail');
  });

  test('the Rust engine losing the delete is a fail; any engine keeping it passes', async () => {
    expect((await runOn('rust', false))[0]!.status).toBe('fail');
    expect((await runOn('rust', true))[0]!.status).toBe('pass');
    expect((await runOn('pglite', true))[0]!.status).toBe('pass');
  });
});


describe('engine edge checks: change-list coverage after gbrain PR #10801', () => {
  // The item shapes gbrain master publishes: a table-level item, and a row-level item with before_keys null.
  const pagesTable = { kind: 'relation', relation: 'pages', reason: 'pre_read_busy' };
  const pageRow = { kind: 'rows', relation: 'pages', selector: { source_id: 'default', slug: 'notes/sibling' }, before_keys: null };
  const tagRow = { kind: 'rows', relation: 'tags', selector: { page_id: '1', tag: 'beside-sync' }, before_keys: null };

  test('a table-level item covers every row of its table, and a row-level item covers only the row its selector names', () => {
    expect(changeListCovers([pagesTable], 'pages', { slug: 'notes/anything' })).toBe(true);
    expect(changeListCovers([pageRow], 'pages', { slug: 'notes/sibling' })).toBe(true);
    expect(changeListCovers([pageRow], 'pages', { slug: 'notes/synced' })).toBe(false);
    expect(changeListCovers([tagRow], 'tags', { tag: 'beside-sync' })).toBe(true);
    expect(changeListCovers([tagRow], 'tags', { tag: 'first' })).toBe(false);
    expect(changeListCovers([pageRow, tagRow], 'content_chunks', { slug: 'notes/sibling' })).toBe(false);
  });

  test('a row-level item with before_keys null passes, so a build without pre-reads is not failed for its design', () => {
    expect(uncoveredSaves([pageRow, tagRow], [
      { label: 'page notes/sibling', relation: 'pages', match: { slug: 'notes/sibling' } },
      { label: 'tag beside-sync', relation: 'tags', match: { tag: 'beside-sync' } },
    ])).toEqual([]);
  });

  test('a change list that leaves out a saved row names that row, so a follower that would miss a save fails the check', () => {
    expect(uncoveredSaves([pageRow, tagRow], [
      { label: 'page notes/synced', relation: 'pages', match: { slug: 'notes/synced' } },
      { label: 'tag beside-sync', relation: 'tags', match: { tag: 'beside-sync' } },
    ])).toEqual(['page notes/synced']);
    expect(uncoveredSaves([], [{ label: 'page notes/sibling', relation: 'pages', match: { slug: 'notes/sibling' } }])).toEqual(['page notes/sibling']);
  });
});

describe('engine edge checks: member read view', () => {
  const v2 = memberReadPage('v2');
  const owner = `${v2.compiled_truth}\n${v2.timeline}`;
  const hiddenRow = /^\| 2 \| (private claim|timeline private) .*$/gm;
  const takes = /<!--- gbrain:takes:begin -->[\s\S]*?<!--- gbrain:takes:end -->/g;

  test('fact rows are read with their visibility from both the page text and the timeline', () => {
    expect(factRows(owner)).toEqual([
      { claim: 'world claim v2canaryworld', visibility: 'world' }, { claim: 'private claim v2canarypriv', visibility: 'private' },
      { claim: 'timeline world v2canarytlworld', visibility: 'world' }, { claim: 'timeline private v2canarytlpriv', visibility: 'private' },
    ]);
  });

  test('the owner view minus private rows and takes has no problems', () => {
    expect(memberViewProblems(owner, owner.replace(hiddenRow, '').replace(takes, ''), 'v2', 'v1')).toEqual([]);
  });

  test('the unchanged owner view fails: it shows private rows and the take', () => {
    const problems = memberViewProblems(owner, owner, 'v2', 'v1');
    expect(problems).toContain('shows hidden v2canarypriv');
    expect(problems).toContain('shows hidden v2canarytake');
    expect(problems).toContain('shows hidden v2canarytlpriv');
    expect(problems.some((p) => p.startsWith('fact rows'))).toBe(true);
  });

  test('a view that drops allowed text or returns the text from before the rewrite fails', () => {
    const member = owner.replace(hiddenRow, '').replace(takes, '');
    expect(memberViewProblems(owner, member.replace(/^.*canarytlworld.*$/m, ''), 'v2', 'v1')).toEqual([
      'misses allowed v2canarytlworld', 'fact rows ["world claim v2canaryworld"] instead of the owner\'s world rows ["timeline world v2canarytlworld","world claim v2canaryworld"]',
    ]);
    expect(memberViewProblems(owner, `${member}\nOpen text v1canaryopen.`, 'v2', 'v1')).toEqual(['shows text from before the rewrite (v1)']);
  });
});

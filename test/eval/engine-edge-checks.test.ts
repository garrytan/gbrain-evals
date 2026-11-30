/** Hermetic tests for the engine edge-check runner's scoring: no gbrain engine, no database, no network. */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from 'gbrain/engine';
import { checkStatus, EDGE_CHECKS, exitCodeFor, renderEdgeResults, runEdgeChecks, step, type EdgeCheck, type EdgeContext, type EdgeStep } from '../../eval/runner/engine-edge-checks.ts';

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

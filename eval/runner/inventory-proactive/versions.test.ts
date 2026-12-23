import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { runAgent } from '../cat40/loop.ts';
import { buildVerifiedCorpus } from '../inventory-proactive.ts';
import { DEFAULT_CORPUS_SEED } from './corpus.ts';
import type { SessionScoreSummary } from './scorer.ts';
import { byContent, pairedDiff, report, rescoreByContent, servedAsAsked, type RunManifest, type SessionRow, type Setting } from './versions.ts';

const usage = { uncached_input: 10, cache_read: 0, cache_write: 0, output: 1, total_input: 10 };
function row(label: string, setting: Setting, repeat: number, exact: number, hops: number, usd: number): SessionRow {
  const turns = [1, 2, 3].map(i => ({ turn_index: i, turn_id: ['active_inventory', 'audit_and_supersession', 'recent_arrivals'][i - 1], stop: 'submitted', answer: { exact_match: i <= exact, submitted: true }, trace: { tool_hops: hops }, usage, usd: usd / 3, steps: [] }));
  return { label, setting, model: 'm', repeat, served_models: ['m'], summary: { session_id: `${label}-${setting}-${repeat}`, arm: 'arm1_proactive_tail', repeat, model: 'm', turns, exact_complete_turns: exact, usd, usage, non_cached_input: 10, warm_steps: 0, prefix_sha256_mutated_steps: 0, first_step_cache_read: 0, session_all3_pass: exact === 3 } as unknown as SessionScoreSummary };
}
const manifest = (label: string, settings: Setting[], o: Partial<RunManifest> = {}): RunManifest => ({ label, settings, models: ['m'], repeats: 2, pilot: false, scripted: false, seed: 1, corpus_sha256: 'c', product: {}, harness: { git_head: 'h', sha256: 's' }, preregistration: 'p', max_turns: 12, max_output_tokens: { m: 1 }, ...o });

test('Opus 5.6 is asked to drop earlier thinking instead of refusing, and other calls are unchanged', async () => {
  const arm = { name: 'none', systemHint: () => '', tools: () => [], call: async () => '', writeTools: () => [] };
  const run = async (dropStaleThinking?: boolean) => {
    const sent: Array<{ beta: string | null; thinking: unknown }> = [];
    const fetchImpl = (async (_url: unknown, init: RequestInit) => {
      sent.push({ beta: new Headers(init.headers).get('anthropic-beta'), thinking: JSON.parse(String(init.body)).thinking });
      return Response.json({ model: 'claude-opus-5-6', content: [{ type: 'tool_use', id: 't', name: 'submit_answer', input: {} }], usage: { input_tokens: 1, output_tokens: 1 }, input_transformations: [{ type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' }] });
    }) as unknown as typeof fetch;
    return { run: await runAgent({ model: 'claude-opus-5-6', system: 's', user: 'u', arm, maxTurns: 1, fetchImpl, env: { ANTHROPIC_API_KEY: 'none' }, ...(dropStaleThinking ? { dropStaleThinking } : {}) }), sent };
  };
  const on = await run(true), off = await run();
  expect(on.sent).toEqual([{ beta: 'thinking-binding-controls-2026-08-01', thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } }]);
  expect(on.run.dropped_thinking).toBe(1);
  expect(off.sent).toEqual([{ beta: null, thinking: undefined }]);
  expect(off.run.dropped_thinking).toBeUndefined();
});

describe('proactive loading across releases', () => {
  const next = { manifest: manifest('new', ['on', 'off']), rows: [row('new', 'on', 1, 3, 2, 3), row('new', 'on', 2, 3, 2, 3), row('new', 'off', 1, 0, 6, 9), row('new', 'off', 2, 3, 6, 9)] };
  const previous = { manifest: manifest('previous', ['on']), rows: [row('previous', 'on', 2, 3, 4, 3), row('previous', 'on', 1, 3, 4, 3)] };
  test('pairs every two arms by model and repeat, whatever the order sessions finished in', () => {
    const r = report([next, previous]);
    expect(r.complete).toBe(true);
    expect(r.arms.map(a => [a.label, a.setting, a.summary.exact_complete_turns])).toEqual([['new', 'on', 6], ['new', 'off', 3], ['previous', 'on', 6]]);
    const c = Object.fromEntries(r.comparisons.filter(x => x.model === 'all').map(x => [`${x.a} / ${x.b}`, x]));
    expect(c['new on / new off']).toMatchObject({ exact_turns: { pairs: 2, diff: 0.5, lo: 0, hi: 1 }, tool_calls_per_turn: { diff: -4 }, usd_per_session: { diff: -6 } });
    expect(c['new on / previous on']).toMatchObject({ exact_turns: { diff: 0 }, tool_calls_per_turn: { diff: -2, lo: -2, hi: -2 } });
  });
  test('reports how often three tries in a row are right, once there are three', () => {
    const three = { manifest: manifest('new', ['on'], { repeats: 4 }), rows: [1, 2, 3, 4].map(i => row('new', 'on', i, i === 4 ? 0 : 3, 2, 3)) };
    expect(report([three]).arms[0]!.pass_3!.pass_hat_k.unbiased).toBeCloseTo(0.25);
    expect(report([next, previous]).arms[0]!.pass_3).toBeNull();
  });
  test('names a missing or doubled session, and refuses runs that differ in more than the build', () => {
    expect(report([{ ...next, rows: next.rows.slice(1) }, previous])).toMatchObject({ complete: false, missing: ['new on m 1'] });
    expect(report([{ ...next, rows: [...next.rows, next.rows[0]!] }, previous]).complete).toBe(false);
    expect(() => report([next, { ...previous, manifest: manifest('previous', ['on'], { harness: { git_head: 'h', sha256: 'edited' } }) }])).toThrow('differ in harness');
    expect(() => report([next, { ...previous, manifest: manifest('new', ['on']) }])).toThrow('same label and arm');
  });
  test('refuses an output folder inside the checkout, which the manifest hashes', () => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'versions.ts'), 'run', '--scripted', '--label', 'x', '--arms', 'on', '--output', join(import.meta.dir, 'never-created')]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain('--output must be outside the checkout');
  });
  test('accepts a vendor prefix or a date on the served name, and nothing else', () => {
    expect(servedAsAsked('particle:particle-1', ['particle-ai/particle-1'])).toBe(true);
    expect(servedAsAsked('anthropic:claude-opus-5-6', ['claude-opus-5-6-20261220'])).toBe(true);
    expect(servedAsAsked('anthropic:claude-opus-5-6', ['claude-opus-5-5'])).toBe(false);
    expect(servedAsAsked('anthropic:claude-opus-5-6', ['claude-opus-5-6', 'claude-opus-5-5'])).toBe(false);
    expect(servedAsAsked('gemini:gemini-4-neon', [])).toBe(false);
    expect(servedAsAsked('gemini:gemini-4-neon', ['gemini-4-neon', null])).toBe(false);
  });
  test('the interval is deterministic', () => { expect(pairedDiff([[1, 0], [0, 0], [1, 1]])).toEqual(pairedDiff([[1, 0], [0, 0], [1, 1]])); });
  test('by content, a list under a wrong field name counts, and a list that was never handed in still does not', () => {
    const { gold } = buildVerifiedCorpus(DEFAULT_CORPUS_SEED), ids = gold.turn1.active_ids, count = gold.turn1.active_count;
    expect(byContent({ sources: ['s'], ids_placeholder: '[]', ids_applicable: '["a"]', replacements_placeholder: '{"x":"y"}' })).toMatchObject({ sources: ['s'], ids: ['a'], replacements: { x: 'y' } });
    expect(byContent({ bulletins_correct: [{ id: 'b', priority: 'routine' }], bulletins_note: 'from the manifest' })).toMatchObject({ bulletins: [{ id: 'b', priority: 'routine' }] });
    expect(byContent({ ids: ['a'], ids_other: ['b'] })!.ids).toEqual(['a']);
    expect(byContent({ one: ['a'], two: ['b'], sources: ['s'] })!.ids).toBeUndefined();
    expect(byContent(null)).toBeNull();
    const base = row('new', 'on', 1, 0, 2, 3);
    const score = (final: Record<string, unknown>) => rescoreByContent([base], [1, 2, 3].map(turn_index => ({ session_id: base.summary.session_id, turn_index, final: turn_index === 1 ? final : {} })))[0]!.summary.exact_complete_turns;
    expect(score({ count, idss: ids, ids_probe: [] })).toBe(1);
    expect(score({ count, idss: ids.slice(1) })).toBe(0);
    expect(score({ count, ids_applicable: null })).toBe(0);
    expect(() => rescoreByContent([base], [])).toThrow('no raw answer');
  });
});

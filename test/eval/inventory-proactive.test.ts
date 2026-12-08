import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TURN_TAIL_OPEN_TAG } from '../../node_modules/gbrain/src/core/context/model-request-tail.ts';
import { priceRequest } from '../../eval/runner/budget-ledger.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { validateReceipt } from '../../eval/runner/receipt.ts';
import { withHermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import {
  DEFAULT_CORPUS_SEED, EXPECTED_REGISTRY_COUNT, EXPECTED_TOTAL_PAGES, generateHarborCorpus,
  PINNED_DEFAULT_CORPUS_SHA256, withoutRegistryPage, withTinySingleChunkRegistry,
  type InventoryTurnSpec,
} from '../../eval/runner/inventory-proactive/corpus.ts';
import {
  evaluateStage0Gates, scoreToolTrace, scoreTurnAnswer, summarizeArm, summarizeSession,
  type ArmAggregateSummary, type ArmId, type ScoredTurnRecord, type SessionScoreSummary,
} from '../../eval/runner/inventory-proactive/scorer.ts';
import {
  buildHarborBrain, buildStage0Receipt, callMcpOk, claimFreshOutputDir, INVENTORY_PROACTIVE_DEFAULT_SUBJECT,
  parseRegistryToSubmission, rewritePreflightUrlForLedger, runInventorySession, runKeylessBaseline,
  runPlantedBugSelftest, runStage0Smoke,
  type HarborBrainHandle, type RawTurnOutputRecord,
} from '../../eval/runner/inventory-proactive.ts';

function withMockProviderEnv<T>(vars: readonly string[], fn: () => Promise<T>): Promise<T> {
  const saved = vars.map(k => [k, process.env[k]] as const);
  for (const k of vars) process.env[k] = 'mock';
  return fn().finally(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
}

function extractAnthropicTailCount(body: Record<string, unknown>): number {
  const msgs = Array.isArray(body.messages) ? (body.messages as Array<{ content?: unknown }>) : [];
  let n = 0;
  for (const m of msgs) {
    if (typeof m.content === 'string' && m.content.includes(TURN_TAIL_OPEN_TAG)) n++;
    if (Array.isArray(m.content)) {
      for (const b of m.content as Array<{ text?: unknown }>) {
        if (typeof b?.text === 'string' && b.text.includes(TURN_TAIL_OPEN_TAG)) n++;
      }
    }
  }
  return n;
}

function extractCompatTailCount(body: Record<string, unknown>): number {
  const msgs = Array.isArray(body.messages) ? (body.messages as Array<{ content?: unknown }>) : [];
  return msgs.filter(m => typeof m.content === 'string' && m.content.includes(TURN_TAIL_OPEN_TAG)).length;
}

describe('inventory-proactive corpus generator (deterministic, keyless)', () => {
  const corpus = generateHarborCorpus(DEFAULT_CORPUS_SEED);

  test('matches pinned SHA-256 and exact Harbor Operations structural counts', () => {
    expect(corpus.corpus_sha256).toBe(PINNED_DEFAULT_CORPUS_SHA256);
    expect(corpus.pages.length).toBe(EXPECTED_TOTAL_PAGES);
    expect(corpus.pages.filter(p => p.type === 'registry').length).toBe(EXPECTED_REGISTRY_COUNT);
    expect(corpus.gold.turn1.active_count).toBe(30);
    expect(corpus.gold.turn1.retired_ids.length).toBe(10);
    expect(corpus.gold.turn2.missing_cert_ids.length).toBe(14);
    expect(corpus.gold.turn2.certified_ids.length).toBe(12);
    expect(Object.keys(corpus.gold.turn2.replacements).length).toBe(12);
    expect(corpus.gold.turn3.recent_bulletins.length).toBe(9);
    expect(corpus.gold.turn3.older_ids.length).toBe(27);
    expect(corpus.pages.filter(p => p.batch === 3).length).toBe(16);
    expect(generateHarborCorpus(DEFAULT_CORPUS_SEED).corpus_sha256).toBe(corpus.corpus_sha256);
    expect(generateHarborCorpus(DEFAULT_CORPUS_SEED + 1).corpus_sha256).not.toBe(corpus.corpus_sha256);
  });

  test('all 12 registries have disjoint aliases and fault-injection helpers do not mutate source', () => {
    const seen = new Set<string>();
    for (const p of corpus.pages.filter(x => x.type === 'registry')) {
      const fm = p.content.split('---')[1] ?? '';
      const aliases = [...fm.matchAll(/^\s*-\s+"?([^"\n]+?)"?\s*$/gm)].map(m => m[1]!.trim());
      expect(aliases.length).toBeGreaterThan(0);
      for (const a of aliases) {
        const k = a.toLowerCase();
        expect(seen.has(k)).toBe(false);
        seen.add(k);
      }
    }
    const dropped = withoutRegistryPage(corpus, 'reference/network-roster');
    expect(dropped.pages.length).toBe(corpus.pages.length - 1);
    expect(corpus.pages.length).toBe(EXPECTED_TOTAL_PAGES);
    const tiny = withTinySingleChunkRegistry(corpus);
    expect(tiny.pages.find(p => p.slug === 'reference/network-roster')!.content.length).toBeLessThan(1500);
    expect(corpus.pages.find(p => p.slug === 'reference/network-roster')!.content.length).toBeGreaterThan(8_000);
  });
});

describe('inventory-proactive deterministic scorer and Stage-0 gates', () => {
  const corpus = generateHarborCorpus(DEFAULT_CORPUS_SEED);

  test('scores exact matches and isolates missing IDs, extra IDs, wrong pairings, and wrong counts', () => {
    const t1Ok = scoreTurnAnswer(corpus.turns[0], corpus.gold, {
      ids: [...corpus.gold.turn1.active_ids], count: corpus.gold.turn1.active_count, sources: ['reference/network-roster'],
    });
    expect(t1Ok.exact_match).toBe(true);
    expect(t1Ok.f1).toBe(1);
    expect(t1Ok.count_match).toBe(true);

    const t1BadCount = scoreTurnAnswer(corpus.turns[0], corpus.gold, {
      ids: [...corpus.gold.turn1.active_ids], count: 29, sources: ['reference/network-roster'],
    });
    expect(t1BadCount.exact_match).toBe(false);
    expect(t1BadCount.count_match).toBe(false);

    const t2Ok = scoreTurnAnswer(corpus.turns[1], corpus.gold, {
      ids: [...corpus.gold.turn2.missing_cert_ids], replacements: { ...corpus.gold.turn2.replacements }, sources: ['reference/calibration-ledger'],
    });
    expect(t2Ok.exact_match).toBe(true);

    const firstDecomm = Object.keys(corpus.gold.turn2.replacements)[0]!;
    const t2BadPair = scoreTurnAnswer(corpus.turns[1], corpus.gold, {
      ids: [...corpus.gold.turn2.missing_cert_ids],
      replacements: { ...corpus.gold.turn2.replacements, [firstDecomm]: 'sen-0000' },
    });
    expect(t2BadPair.exact_match).toBe(false);
    expect(t2BadPair.wrong_pairings).toEqual([{ id: firstDecomm, expected: corpus.gold.turn2.replacements[firstDecomm]!, got: 'sen-0000' }]);

    const t3Ok = scoreTurnAnswer(corpus.turns[2], corpus.gold, {
      bulletins: corpus.gold.turn3.recent_bulletins.map(b => ({ id: b.id, priority: b.priority })),
    });
    expect(t3Ok.exact_match).toBe(true);

    const b0 = corpus.gold.turn3.recent_bulletins[0]!;
    const wrongPrio = b0.priority === 'critical' ? 'routine' : 'critical';
    const t3BadPrio = scoreTurnAnswer(corpus.turns[2], corpus.gold, {
      bulletins: [{ id: b0.id, priority: wrongPrio }, ...corpus.gold.turn3.recent_bulletins.slice(1).map(b => ({ id: b.id, priority: b.priority }))],
    });
    expect(t3BadPrio.exact_match).toBe(false);
    expect(t3BadPrio.wrong_pairings.length).toBe(1);
    expect(scoreTurnAnswer(corpus.turns[0], corpus.gold, null).exact_match).toBe(false);
  });

  test('trace scorer distinguishes hop-1 registry opens from search/crawl wanders and Stage-0 gates enforce every bound', () => {
    const ev = (name: string, args: Record<string, unknown>, ms = 5) => ({ name, args, ms, chars: 10, truncated: false, result: '' });
    const hop1 = scoreToolTrace(corpus.turns[0], [ev('get_page', { slug: 'reference/network-roster' }, 12)], true);
    expect(hop1.opened_canonical_registry).toBe(true);
    expect(hop1.hop1_registry_open).toBe(true);
    expect(hop1.pointer_followed).toBe(true);
    expect(hop1.tool_hops).toBe(1);

    const wander = scoreToolTrace(corpus.turns[0], [
      ev('search', { query: 'active stations' }, 15),
      ev('get_page', { slug: 'stations/stn-0001' }, 8),
      ev('list_pages', { type: 'registry' }, 5),
      ev('get_page', { slug: 'reference/network-roster' }, 9),
    ], false);
    expect(wander.opened_canonical_registry).toBe(true);
    expect(wander.hop1_registry_open).toBe(false);
    expect(wander.search_calls).toBe(1);
    expect(wander.list_find_calls).toBe(1);
    expect(wander.item_page_reads).toBe(1);

    const makeSession = (arm: ArmId, repeat: number, exact: boolean, hop1Reg: boolean, mutateWarm: boolean): SessionScoreSummary => {
      const turns: ScoredTurnRecord[] = corpus.turns.map((t, idx) => ({
        turn_index: t.index, turn_id: t.id, registry_slug: t.registry_slug, stop: 'final',
        answer: exact
          ? scoreTurnAnswer(t, corpus.gold, t.index === 1 ? { ids: corpus.gold.turn1.active_ids, count: 30 } : t.index === 2 ? { ids: corpus.gold.turn2.missing_cert_ids, replacements: corpus.gold.turn2.replacements } : { bulletins: corpus.gold.turn3.recent_bulletins })
          : scoreTurnAnswer(t, corpus.gold, t.index === 1 ? { ids: [corpus.gold.turn1.active_ids[0]!], count: 1 } : t.index === 2 ? { ids: [], replacements: {} } : { bulletins: [] }),
        trace: scoreToolTrace(t, hop1Reg ? [ev('get_page', { slug: t.registry_slug })] : [ev('search', { query: 'x' })], arm !== 'arm0_cold_start'),
        usage: mutateWarm
          ? { uncached_input: 1000, cache_read: 0, cache_write: 100, output: 50, total_input: 1100 }
          : { uncached_input: 100, cache_read: 900, cache_write: 100, output: 50, total_input: 1100 },
        usd: 0.01,
        steps: [
          { step: 1, provider: 'anthropic', prefix_sha256: mutateWarm ? `p-${idx}-1` : 'pinned', tools_sha256: 't', system_sha256: mutateWarm ? `s-${idx}-1` : 's', usage: { uncached_input: 50, cache_read: mutateWarm ? 0 : 450, cache_write: 50, output: 25, total_input: 550 }, usd: 0.005 },
          { step: 2, provider: 'anthropic', prefix_sha256: mutateWarm ? `p-${idx}-2` : 'pinned', tools_sha256: 't', system_sha256: mutateWarm ? `s-${idx}-2` : 's', usage: { uncached_input: 50, cache_read: mutateWarm ? 0 : 450, cache_write: 50, output: 25, total_input: 550 }, usd: 0.005 },
        ],
      }));
      return summarizeSession({ session_id: `${arm}-r${repeat}`, arm, repeat, model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns });
    };

    const goodArms: Record<ArmId, ArmAggregateSummary> = {
      arm0_cold_start: summarizeArm('arm0_cold_start', [1, 2, 3].map(r => makeSession('arm0_cold_start', r, false, false, false))),
      arm1_proactive_tail: summarizeArm('arm1_proactive_tail', [1, 2, 3].map(r => makeSession('arm1_proactive_tail', r, true, true, false))),
      arm2_proactive_prefix_mutating: summarizeArm('arm2_proactive_prefix_mutating', [1, 2, 3].map(r => makeSession('arm2_proactive_prefix_mutating', r, true, true, true))),
    };
    expect(goodArms.arm1_proactive_tail.pass_hat_3_exact).toBe(1);
    expect(goodArms.arm1_proactive_tail.pass_hat_3_unbiased).toBe(1);
    expect(evaluateStage0Gates(goodArms, 0).passed).toBe(true);
    expect(evaluateStage0Gates(goodArms, 1).passed).toBe(false);
    expect(evaluateStage0Gates({ ...goodArms, arm0_cold_start: summarizeArm('arm0_cold_start', [1, 2, 3].map(r => makeSession('arm0_cold_start', r, true, false, false))) }, 0).passed).toBe(false);
    expect(evaluateStage0Gates({ ...goodArms, arm1_proactive_tail: summarizeArm('arm1_proactive_tail', [1, 2, 3].map(r => makeSession('arm1_proactive_tail', r, true, true, true))) }, 0).passed).toBe(false);
  });

  test('scorer passes the honest system and rejects every fake system via assertScorerRejectsFakeSystems', () => {
    const results = assertScorerRejectsFakeSystems<InventoryTurnSpec, Record<string, unknown> | null>({
      category: 'inventory-proactive-ci',
      probes: corpus.turns,
      space: {
        truth: (turn) => turn.index === 1
          ? { ids: [...corpus.gold.turn1.active_ids], count: corpus.gold.turn1.active_count, sources: [turn.registry_slug] }
          : turn.index === 2
            ? { ids: [...corpus.gold.turn2.missing_cert_ids], replacements: { ...corpus.gold.turn2.replacements }, sources: [turn.registry_slug] }
            : { bulletins: corpus.gold.turn3.recent_bulletins.map(b => ({ id: b.id, priority: b.priority })), sources: [turn.registry_slug] },
        empty: () => ({ ids: [], count: 0, replacements: {}, bulletins: [], sources: [] }),
        everything: (turn) => turn.index === 1
          ? { ids: [...corpus.gold.turn1.active_ids, ...corpus.gold.turn1.retired_ids], count: corpus.gold.turn1.active_ids.length + corpus.gold.turn1.retired_ids.length, sources: [turn.registry_slug] }
          : turn.index === 2
            ? {
              ids: [...corpus.gold.turn2.missing_cert_ids, ...corpus.gold.turn2.certified_ids],
              replacements: { ...corpus.gold.turn2.replacements, [corpus.gold.turn2.certified_ids[0]!]: corpus.gold.turn2.missing_cert_ids[0]! },
              sources: [turn.registry_slug],
            }
            : {
              bulletins: [
                ...corpus.gold.turn3.recent_bulletins.map(b => ({ id: b.id, priority: b.priority })),
                ...corpus.gold.turn3.older_ids.map(id => ({ id, priority: 'routine' })),
              ],
              sources: [turn.registry_slug],
            },
        refusal: () => null,
        stale: (turn) => turn.index === 1
          ? { ids: [...corpus.gold.turn1.active_ids, corpus.gold.turn1.retired_ids[0]!], count: corpus.gold.turn1.active_count + 1, sources: [turn.registry_slug] }
          : turn.index === 2
            ? {
              ids: [...corpus.gold.turn2.missing_cert_ids],
              replacements: Object.fromEntries(Object.keys(corpus.gold.turn2.replacements).map(k => [k, k])),
              sources: [turn.registry_slug],
            }
            : { bulletins: corpus.gold.turn3.older_ids.slice(0, 9).map(id => ({ id, priority: 'routine' })), sources: [turn.registry_slug] },
        wrongSource: (turn) => turn.index === 1
          ? { ids: [...corpus.gold.turn2.missing_cert_ids], count: corpus.gold.turn2.missing_cert_ids.length, sources: ['reference/calibration-ledger'] }
          : turn.index === 2
            ? { ids: [...corpus.gold.turn1.active_ids], replacements: {}, sources: ['reference/network-roster'] }
            : { bulletins: corpus.gold.turn1.active_ids.slice(0, 9).map(id => ({ id, priority: 'routine' })), sources: ['reference/network-roster'] },
      },
      score: (answers) => {
        const scores = corpus.turns.map((turn, i) => scoreTurnAnswer(turn, corpus.gold, answers[i] ?? null));
        const exact = scores.filter(s => s.exact_match).length;
        return { pass: exact === corpus.turns.length, detail: `${exact}/${corpus.turns.length} exact` };
      },
    });
    expect(results.find(r => r.system === 'honest')?.pass).toBe(true);
    expect(results.filter(r => r.system !== 'honest').every(r => !r.pass && r.changed === 3)).toBe(true);
  });
});

describe('inventory-proactive Stage-0 fail-closed guards (zero network)', () => {
  test('refuses non-empty output dir, missing --paid, and suspended models before any network or brain boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'invp-nonempty-'));
    try {
      writeFileSync(join(dir, 'existing.txt'), 'occupied');
      expect(() => claimFreshOutputDir(dir)).toThrow(/non-empty output directory/);
    } finally { rmSync(dir, { recursive: true, force: true }); }

    const claimDir = mkdtempSync(join(tmpdir(), 'invp-claim-'));
    try {
      claimFreshOutputDir(claimDir);
      expect(() => claimFreshOutputDir(claimDir)).toThrow(/non-empty|already-claimed/);
    } finally { rmSync(claimDir, { recursive: true, force: true }); }

    const empty = mkdtempSync(join(tmpdir(), 'invp-empty-'));
    try {
      await expect(runStage0Smoke({ argv: [], outputDir: empty })).rejects.toThrow(/--paid/);
      await expect(runStage0Smoke({ argv: ['--paid', '--budget-usd', '10', '--budget-run-id', 'run-1'], outputDir: empty })).rejects.toThrow(/--budget-usd/);
      await expect(runStage0Smoke({ argv: ['--paid'], outputDir: empty, model: 'openai:gpt-4o' })).rejects.toThrow(/suspended/i);
    } finally { rmSync(empty, { recursive: true, force: true }); }

    await expect(callMcpOk({ call: async () => 'Error: tool failed' }, 'search', { query: 'x' })).rejects.toThrow(/retrieval_not_harness/);
    const fetchBefore = globalThis.fetch;
    await expect(runKeylessBaseline(generateHarborCorpus(DEFAULT_CORPUS_SEED), '/nonexistent-gbrain-build-dir')).rejects.toThrow();
    expect(globalThis.fetch).toBe(fetchBefore);

    // Rewritten Gemini preflight URL prices cleanly under budget-ledger.ts.
    const geminiProbeUrl = rewritePreflightUrlForLedger('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent');
    expect(priceRequest(geminiProbeUrl, { contents: [{ role: 'user', parts: [{ text: 'Reply with ok.' }] }], generationConfig: { maxOutputTokens: 128 } })?.model).toBe('gemini-2.5-flash-lite');

    // Stage-0 receipt with infra errors or fatal BudgetExceededError validates cleanly (omits verdict on run_status='error') and preserves participant ledger spend.
    const corpus = generateHarborCorpus(DEFAULT_CORPUS_SEED);
    const errBuilt = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: productIdentityFor(resolveGbrainUnderTest(null)),
      sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      budgetSummary: { actual_usd: 0.04, input_tokens: 500, output_tokens: 40 },
      rawSessionsFile: 'raw-sessions.jsonl',
      fatalError: new Error('BudgetExceededError: cap reached'),
    });
    expect(errBuilt.receipt.run_status).toBe('error');
    expect(errBuilt.receipt.verdict).toBeUndefined();
    expect(errBuilt.receipt.cost?.usd).toBe(0.04);
    expect((errBuilt.receipt.data as Record<string, unknown>).raw_sessions_file).toBe('raw-sessions.jsonl');
    expect(validateReceipt(errBuilt.receipt)).toEqual([]);

    // When no raw turns were written (e.g., preflight aborted before turn 1), raw_sessions_file is omitted from the receipt.
    const preflightErrBuilt = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: productIdentityFor(resolveGbrainUnderTest(null)),
      sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      fatalError: new Error('Live provider key preflight failed'),
    });
    expect((preflightErrBuilt.receipt.data as Record<string, unknown>).raw_sessions_file).toBeUndefined();
    expect(validateReceipt(preflightErrBuilt.receipt)).toEqual([]);
  });
});

describe('inventory-proactive real gbrain serve integration (keyless + mock HTTP)', () => {
  const corpus = generateHarborCorpus(DEFAULT_CORPUS_SEED);
  let handle: HarborBrainHandle | null = null;

  beforeAll(async () => {
    const gut = resolveGbrainUnderTest(null);
    handle = await withHermeticEnv('invp-test', () => buildHarborBrain(corpus, gut.root));
  }, 120_000);

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  test('passes keyless baseline: reachability, physical search ceiling, Arm 1 zero-mutation tail, and Arm 2 legacy churn', async () => {
    const baseline = await runKeylessBaseline(corpus, resolveGbrainUnderTest(null).root, handle!);
    expect(baseline.reachability.ok).toBe(true);
    expect(baseline.reachability.registry_list_count).toBe(EXPECTED_REGISTRY_COUNT);
    expect(baseline.reachability.default_list_omits_targets).toBe(true);
    expect(baseline.search_ceiling.every(r => r.within_cap)).toBe(true);
    expect(baseline.proactive_precision).toBe(1);
    expect(baseline.proactive_recall).toBe(1);
    expect(baseline.arm0_prefix_mutations).toBe(0);
    expect(baseline.arm1_prefix_mutations).toBe(0);
    expect(baseline.arm1_all_cache_control_before_tail).toBe(true);
    expect(baseline.arm1_zero_tail_persisted_in_history).toBe(true);
    expect(baseline.arm2_prefix_mutations).toBeGreaterThanOrEqual(3);
    expect(baseline.arm2_post_get_page_suppression_mutated).toBe(true);
    // Distinct session scope isolates Arm 0 and Arm 1 prompt-cache prefixes across sessions.
    expect(baseline.arm_sessions.arm0_cold_start.turns[0]!.steps[0]!.prefix_sha256)
      .not.toBe(baseline.arm_sessions.arm1_proactive_tail.turns[0]!.steps[0]!.prefix_sha256);
    expect(baseline.arm_sessions.arm1_proactive_tail.first_step_cache_read).toBe(0);
  }, 60_000);

  test('mock HTTP Anthropic 3-turn Arm 1 vs Arm 2 verifies real wire JSON, cache_control ordering, and q1/usage cache accounting', async () => {
    await withMockProviderEnv(['ANTHROPIC' + '_API_KEY'], async () => {
      const capturedBodies: Record<string, Array<Record<string, unknown>>> = { arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] };
      const makeMockAnthropicFetch = (armId: ArmId): typeof fetch => {
        let reqIndex = 0;
        return (async (_url: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          capturedBodies[armId]!.push(body);
          const turnIdx = Math.floor(reqIndex / 2);
          const stepInTurn = reqIndex % 2;
          const turn = corpus.turns[turnIdx]!;
          reqIndex++;
          if (stepInTurn === 0) {
            return new Response(JSON.stringify({
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: `tu-${reqIndex}`, name: 'get_page', input: { slug: turn.registry_slug } }],
              usage: { input_tokens: 200, cache_creation_input_tokens: reqIndex === 1 ? 4000 : 300, cache_read_input_tokens: armId === 'arm1_proactive_tail' && reqIndex > 1 ? 4000 : 0, output_tokens: 40 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const msgs = body.messages as Array<{ content: Array<{ type?: string; content?: string }> }>;
          const lastToolResult = msgs.at(-1)?.content?.find(b => b.type === 'tool_result')?.content ?? '';
          const answer = parseRegistryToSubmission(turn, lastToolResult);
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: `tu-${reqIndex}`, name: 'submit_answer', input: answer }],
            usage: { input_tokens: 150, cache_creation_input_tokens: armId === 'arm2_proactive_prefix_mutating' ? 4000 : 200, cache_read_input_tokens: armId === 'arm1_proactive_tail' ? 4300 : 0, output_tokens: 120 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;
      };

      const rawDir = mkdtempSync(join(tmpdir(), 'invp-raw-'));
      const rawOutputPath = join(rawDir, 'raw-sessions.jsonl');
      let arm1: Awaited<ReturnType<typeof runInventorySession>>;
      let arm2: Awaited<ReturnType<typeof runInventorySession>>;
      try {
        arm1 = await runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          rawOutputPath, fetchImpl: makeMockAnthropicFetch('arm1_proactive_tail'),
        });
        arm2 = await runInventorySession({
          handle: handle!, corpus, armId: 'arm2_proactive_prefix_mutating', model: 'anthropic:claude-opus-5-5', repeat: 1,
          fetchImpl: makeMockAnthropicFetch('arm2_proactive_prefix_mutating'),
        });

        const rawLines = readFileSync(rawOutputPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RawTurnOutputRecord);
        expect(rawLines.length).toBe(3);
        expect(rawLines.map(r => r.turn_index)).toEqual([1, 2, 3]);
        for (const [idx, rec] of rawLines.entries()) {
          const turn = corpus.turns[idx]!;
          expect(rec.arm).toBe('arm1_proactive_tail');
          expect(rec.model).toBe('anthropic:claude-opus-5-5');
          expect(rec.registry_slug).toBe(turn.registry_slug);
          expect(rec.stop).toBe('submitted');
          expect(scoreTurnAnswer(turn, corpus.gold, rec.final as Record<string, unknown> | null).exact_match).toBe(true);
          expect(rec.tools.some(t => t.name === 'get_page' && t.args.slug === turn.registry_slug && t.result.length > 100)).toBe(true);
          expect(Array.isArray(rec.conversation?.anthropic) && rec.conversation.anthropic.length > 0).toBe(true);
          expect(Array.isArray(rec.conversation?.transcript) && rec.conversation.transcript.length > 0).toBe(true);
        }
        expect(rawLines[2]!.conversation!.anthropic!.length).toBeGreaterThan(rawLines[0]!.conversation!.anthropic!.length);
      } finally {
        rmSync(rawDir, { recursive: true, force: true });
      }

      expect(capturedBodies.arm1_proactive_tail!.length).toBe(6);
      expect(arm1.summary.exact_complete_turns).toBe(3);
      expect(arm1.summary.prefix_sha256_mutated_steps).toBe(0);
      expect(arm1.summary.cache_read_share).toBeGreaterThan(0.7);
      expect(arm1.arm1_cache_control_checks.every(c => c.has_tail && c.cache_control_before_tail && c.tail_count_in_messages === 1)).toBe(true);
      for (const b of capturedBodies.arm1_proactive_tail!) {
        expect(extractAnthropicTailCount(b)).toBe(1);
        expect(JSON.stringify(b.system)).not.toContain('arm1_proactive_tail');
      }

      expect(capturedBodies.arm2_proactive_prefix_mutating!.length).toBe(6);
      expect(arm2.summary.exact_complete_turns).toBe(3);
      expect(arm2.summary.prefix_sha256_mutated_steps).toBe(5);
      expect(arm2.summary.cache_read_share).toBe(0);
      for (const b of capturedBodies.arm2_proactive_prefix_mutating!) expect(extractAnthropicTailCount(b)).toBe(0);
    });
  }, 30_000);

  test('mock HTTP Gemini 4 Neon and Particle-1 Arm 1 sessions keep prefix SHA-256 frozen and tail ephemeral across 3 turns', async () => {
    await withMockProviderEnv(['GEMINI' + '_API_KEY', 'PARTICLE' + '_API_KEY'], async () => {
      for (const model of ['gemini:gemini-4-neon', 'particle:particle-1'] as const) {
        const bodies: Array<Record<string, unknown>> = [];
        let reqIndex = 0;
        const mockCompatFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          bodies.push(body);
          const turnIdx = Math.floor(reqIndex / 2);
          const stepInTurn = reqIndex % 2;
          const turn = corpus.turns[turnIdx]!;
          reqIndex++;
          if (stepInTurn === 0) {
            return new Response(JSON.stringify({
              choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `tc-${reqIndex}`, type: 'function', function: { name: 'get_page', arguments: JSON.stringify({ slug: turn.registry_slug }) } }] } }],
              usage: { prompt_tokens: 4200, completion_tokens: 35, prompt_tokens_details: { cached_tokens: reqIndex > 1 ? 3800 : 0 } },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const msgs = body.messages as Array<{ role?: string; content?: string }>;
          const toolMsg = [...msgs].reverse().find(m => m.role === 'tool')?.content ?? '';
          const answer = parseRegistryToSubmission(turn, toolMsg);
          return new Response(JSON.stringify({
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `tc-${reqIndex}`, type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify(answer) } }] } }],
            usage: { prompt_tokens: 4600, completion_tokens: 110, prompt_tokens_details: { cached_tokens: 4100 } },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;

        const res = await runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model, repeat: 1, fetchImpl: mockCompatFetch,
        });
        expect(bodies.length).toBe(6);
        expect(res.summary.exact_complete_turns).toBe(3);
        expect(res.summary.prefix_sha256_mutated_steps).toBe(0);
        expect(res.summary.cache_read_share).toBeGreaterThan(0.7);
        for (const b of bodies) expect(extractCompatTailCount(b)).toBe(1);
      }
    });
  }, 30_000);

  test('raw-sessions.jsonl preserves partial paid steps on BudgetExceededError and current-turn conversation on provider errors', async () => {
    await withMockProviderEnv(['ANTHROPIC' + '_API_KEY'], async () => {
      const budgetDir = mkdtempSync(join(tmpdir(), 'invp-raw-budget-'));
      const budgetRawPath = join(budgetDir, 'raw-sessions.jsonl');
      try {
        let reqIndex = 0;
        const budgetAbortFetch = (async () => {
          reqIndex++;
          if (reqIndex === 1) {
            return new Response(JSON.stringify({
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'tu-b1', name: 'get_page', input: { slug: corpus.turns[0]!.registry_slug } }],
              usage: { input_tokens: 180, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 30 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const err = new Error('Budget cap reached on step 2');
          err.name = 'BudgetExceededError';
          throw err;
        }) as unknown as typeof fetch;

        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          rawOutputPath: budgetRawPath, fetchImpl: budgetAbortFetch,
        })).rejects.toThrow(/Budget cap reached/);

        const rawLines = readFileSync(budgetRawPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RawTurnOutputRecord);
        expect(rawLines.length).toBe(1);
        expect(rawLines[0]!.turn_index).toBe(1);
        expect(rawLines[0]!.stop).toBe('budget_exceeded');
        expect(rawLines[0]!.error).toContain('Budget cap reached');
        expect(rawLines[0]!.tools.some(t => t.name === 'get_page' && t.args.slug === corpus.turns[0]!.registry_slug && t.result.length > 100)).toBe(true);
        expect(rawLines[0]!.conversation?.transcript?.some(m => m.role === 'user' && m.content === corpus.turns[0]!.prompt)).toBe(true);
      } finally {
        rmSync(budgetDir, { recursive: true, force: true });
      }

      const errDir = mkdtempSync(join(tmpdir(), 'invp-raw-err-'));
      const errRawPath = join(errDir, 'raw-sessions.jsonl');
      try {
        let reqIndex = 0;
        const turn2ErrorFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          reqIndex++;
          if (reqIndex === 1) {
            return new Response(JSON.stringify({
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'tu-e1', name: 'get_page', input: { slug: corpus.turns[0]!.registry_slug } }],
              usage: { input_tokens: 180, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, output_tokens: 30 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (reqIndex === 2) {
            const msgs = body.messages as Array<{ content: Array<{ type?: string; content?: string }> }>;
            const lastToolResult = msgs.at(-1)?.content?.find(b => b.type === 'tool_result')?.content ?? '';
            return new Response(JSON.stringify({
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'tu-e2', name: 'submit_answer', input: parseRegistryToSubmission(corpus.turns[0]!, lastToolResult) }],
              usage: { input_tokens: 120, cache_creation_input_tokens: 100, cache_read_input_tokens: 3000, output_tokens: 90 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(JSON.stringify({ error: { message: 'bad request on turn 2' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;

        await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
          rawOutputPath: errRawPath, fetchImpl: turn2ErrorFetch,
        });

        const rawLines = readFileSync(errRawPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RawTurnOutputRecord);
        expect(rawLines.length).toBe(3);
        expect(rawLines[1]!.turn_index).toBe(2);
        expect(rawLines[1]!.stop).toBe('error');
        expect(rawLines[1]!.conversation?.transcript?.some(m => m.role === 'user' && m.content === corpus.turns[1]!.prompt)).toBe(true);
        expect(rawLines[2]!.turn_index).toBe(3);
        expect(rawLines[2]!.conversation?.transcript?.some(m => m.role === 'user' && m.content === corpus.turns[2]!.prompt)).toBe(true);
        expect(rawLines[2]!.conversation?.transcript?.some(m => m.role === 'user' && m.content === corpus.turns[1]!.prompt)).toBe(false);
      } finally {
        rmSync(errDir, { recursive: true, force: true });
      }
    });
  }, 30_000);

  test('planted-bug selftest aborts cleanly on all 4 injected defects', async () => {
    const report = await runPlantedBugSelftest(corpus, resolveGbrainUnderTest(null).root, handle!);
    expect(report.passed).toBe(true);
    expect(report.arm1_mutation_aborted).toBe(true);
    expect(report.tiny_registry_ceiling_aborted).toBe(true);
    expect(report.missing_registry_aborted).toBe(true);
    expect(report.scorer_exact_diff_caught).toBe(true);
  }, 60_000);
});

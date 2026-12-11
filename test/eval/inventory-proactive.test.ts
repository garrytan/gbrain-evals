import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TURN_TAIL_OPEN_TAG } from '../../node_modules/gbrain/src/core/context/model-request-tail.ts';
import { spawnSync } from 'node:child_process';
import { BudgetExceededError, budgetOptionsFrom, BudgetRun, closeLedgers, installPaidRequestGuard, paidRequestGuardActive, priceRequest, setProgramCap, setRunBudget, startPaidRun } from '../../eval/runner/budget-ledger.ts';
import { FAIL_CLOSED_ERROR, ProviderError, runAgent } from '../../eval/runner/cat40/loop.ts';
import { ParticleCreditExhausted } from '../../eval/runner/providers/openai-compatible.ts';
import { registryEntry } from '../../eval/registry.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';
import { loadManifest } from '../../eval/runner/prereg.ts';
import { validateReceipt, validateStoredReceipt, type SourceTreeIdentity } from '../../eval/runner/receipt.ts';
import { withHermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import {
  DEFAULT_CORPUS_SEED, EXPECTED_REGISTRY_COUNT, EXPECTED_TOTAL_PAGES, generateHarborCorpus,
  PINNED_DEFAULT_CORPUS_SHA256, withoutRegistryPage, withTinySingleChunkRegistry,
  type InventoryTurnSpec,
} from '../../eval/runner/inventory-proactive/corpus.ts';
import {
  evaluateStage0Gates, evaluateTailEphemeralGate, isMissingBillingUsage, scoreToolTrace, scoreTurnAnswer, summarizeArm, summarizeSession,
  type ArmAggregateSummary, type ArmId, type ScoredTurnRecord, type SessionScoreSummary,
} from '../../eval/runner/inventory-proactive/scorer.ts';
import {
  assertCountedBuildMatchesRegistry, assertDirectMeteredEndpoints, assertKeylessCiOutputSafe, assertPathOutsideTrackedSourceTree, buildCountedConfirmationReceipt, buildHarborBrain, buildPublicCountedReceipt, buildPublicStage0Receipt, buildStage0Receipt, callMcpOk,
  checkListPagesSuppressionSafe, claimFreshOutputDir, installDeadFetch, INVENTORY_PROACTIVE_CATEGORY_CI,
  INVENTORY_PROACTIVE_CATEGORY_COUNTED, INVENTORY_PROACTIVE_COUNTED_PREREG, INVENTORY_PROACTIVE_DEFAULT_SUBJECT,
  INVENTORY_PROACTIVE_FRONTIER_ROSTER, InventoryHarnessError, maxOutputFor, paidRunBudgetOptions, parseBoundedConcurrency, parseBoundedRepeats,
  parseFiniteSeed, parseFrontierModels, parseRegistryToSubmission, probeCompatPreflight, probeParticlePreflight,
  readClaimedSourceTree, rewriteAnthropicPreflightBody, rewritePreflightUrlForLedger, runCountedConfirmation,
  runInventorySession, runKeylessBaseline, runPlantedBugSelftest, runStage0Smoke, sanitizeThrownError, scrubAttemptError, strictFlagValue, summarizeProviderMetadata, verifyPilotReceiptForCounted, writePublicCountedReceipt,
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

    // Conflicting case-insensitive replacement keys must be rejected rather than letting the last key win.
    const t2CaseConflict = scoreTurnAnswer(corpus.turns[1], corpus.gold, {
      ids: [...corpus.gold.turn2.missing_cert_ids],
      replacements: { ...corpus.gold.turn2.replacements, [firstDecomm]: 'sen-0000', [firstDecomm.toUpperCase()]: corpus.gold.turn2.replacements[firstDecomm]! },
    });
    expect(t2CaseConflict.exact_match).toBe(false);
    expect(t2CaseConflict.wrong_pairings.some(p => p.id === firstDecomm && p.got.includes('sen-0000'))).toBe(true);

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

    // MCP Error:/MCP error result strings must not be credited as successful get_page opens even when ev.error is unset.
    const errOpen = scoreToolTrace(corpus.turns[0], [
      { name: 'get_page', args: { slug: 'reference/network-roster' }, ms: 5, chars: 24, truncated: false, result: 'Error: page not found' },
      { name: 'get_page', args: { slug: 'stations/stn-0001' }, ms: 5, chars: 26, truncated: false, result: 'MCP error -32602: invalid' },
    ], true);
    expect(errOpen.opened_canonical_registry).toBe(false);
    expect(errOpen.hop1_registry_open).toBe(false);
    expect(errOpen.pointer_followed).toBe(false);
    expect(errOpen.item_page_reads).toBe(0);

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
    // Partial Stage-0 runs (<3 repeats completed before abort) must summarize cleanly with null pass^3,
    // exclude incomplete sessions from per-session non-cached means, and fail all_sessions_complete while comparing matched complete repeats.
    const fullA1R1 = makeSession('arm1_proactive_tail', 1, true, true, false);
    const fullA1R2 = makeSession('arm1_proactive_tail', 2, true, true, false);
    const fullA2R1 = makeSession('arm2_proactive_prefix_mutating', 1, true, true, true);
    const partialA2R2 = summarizeSession({
      session_id: 'arm2_proactive_prefix_mutating-r2', arm: 'arm2_proactive_prefix_mutating', repeat: 2,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [fullA2R1.turns[0]!],
    });
    const partialArm = summarizeArm('arm2_proactive_prefix_mutating', [fullA2R1, partialA2R2]);
    expect(partialArm.sessions).toBe(2);
    expect(partialArm.complete_sessions).toBe(1);
    expect(partialArm.pass_hat_3_unbiased).toBeNull();
    expect(partialArm.pass_hat_3_exact).toBeNull();
    expect(partialArm.mean_non_cached_input_per_session).toBe(fullA2R1.non_cached_input);
    const abortedArms: Record<ArmId, ArmAggregateSummary> = {
      arm0_cold_start: summarizeArm('arm0_cold_start', [1, 2].map(r => makeSession('arm0_cold_start', r, false, false, false))),
      arm1_proactive_tail: summarizeArm('arm1_proactive_tail', [fullA1R1, fullA1R2]),
      arm2_proactive_prefix_mutating: partialArm,
    };
    const abortedVerdict = evaluateStage0Gates(abortedArms, 0, {
      expectedRepeats: 3,
      sessionsByArm: {
        arm0_cold_start: [1, 2].map(r => makeSession('arm0_cold_start', r, false, false, false)),
        arm1_proactive_tail: [fullA1R1, fullA1R2],
        arm2_proactive_prefix_mutating: [fullA2R1, partialA2R2],
      },
    });
    expect(abortedVerdict.passed).toBe(false);
    expect(abortedVerdict.gates.all_sessions_complete).toBe(false);
    expect(abortedVerdict.non_cached_reduction_vs_arm2).toBeCloseTo((fullA2R1.non_cached_input - fullA1R1.non_cached_input) / fullA2R1.non_cached_input, 8);

    // A 3-turn session whose final turn ended in an infra stop (e.g. harness_error) must NOT count as complete or enter matched-repeat reduction.
    const t3InfraTurn: ScoredTurnRecord = {
      ...fullA1R2.turns[2]!,
      stop: 'harness_error',
      error: 'synthetic turn-3 infra failure',
      usage: { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 },
      usd: 0,
    };
    const infraT3Session = summarizeSession({
      session_id: 'arm1_proactive_tail-r2', arm: 'arm1_proactive_tail', repeat: 2,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [fullA1R2.turns[0]!, fullA1R2.turns[1]!, t3InfraTurn],
    });
    const infraT3Arm = summarizeArm('arm1_proactive_tail', [fullA1R1, infraT3Session]);
    expect(infraT3Arm.sessions).toBe(2);
    expect(infraT3Arm.complete_sessions).toBe(1);
    expect(infraT3Arm.mean_non_cached_input_per_session).toBe(fullA1R1.non_cached_input);
    const infraT3Verdict = evaluateStage0Gates({
      arm0_cold_start: summarizeArm('arm0_cold_start', [1, 2].map(r => makeSession('arm0_cold_start', r, false, false, false))),
      arm1_proactive_tail: infraT3Arm,
      arm2_proactive_prefix_mutating: summarizeArm('arm2_proactive_prefix_mutating', [1, 2].map(r => makeSession('arm2_proactive_prefix_mutating', r, true, true, true))),
    }, 0, {
      expectedRepeats: 2,
      sessionsByArm: {
        arm0_cold_start: [1, 2].map(r => makeSession('arm0_cold_start', r, false, false, false)),
        arm1_proactive_tail: [fullA1R1, infraT3Session],
        arm2_proactive_prefix_mutating: [1, 2].map(r => makeSession('arm2_proactive_prefix_mutating', r, true, true, true)),
      },
    });
    expect(infraT3Verdict.gates.all_sessions_complete).toBe(false);
    expect(infraT3Verdict.passed).toBe(false);

    // JSON error responses from get_page must not count as opened_canonical_registry in scoreToolTrace.
    const jsonErrTrace = scoreToolTrace(corpus.turns[0]!, [{
      name: 'get_page', args: { slug: corpus.turns[0]!.registry_slug }, ms: 5, chars: 36, truncated: false,
      result: JSON.stringify({ ok: false, error: 'not found' }),
    }], false);
    expect(jsonErrTrace.opened_canonical_registry).toBe(false);
    expect(jsonErrTrace.hop1_registry_open).toBe(false);

    expect(evaluateStage0Gates(goodArms, 0).passed).toBe(true);
    expect(evaluateStage0Gates(goodArms, 1).passed).toBe(false);
    expect(evaluateStage0Gates({ ...goodArms, arm0_cold_start: summarizeArm('arm0_cold_start', [1, 2, 3].map(r => makeSession('arm0_cold_start', r, true, false, false))) }, 0).passed).toBe(false);
    expect(evaluateStage0Gates({ ...goodArms, arm1_proactive_tail: summarizeArm('arm1_proactive_tail', [1, 2, 3].map(r => makeSession('arm1_proactive_tail', r, true, true, true))) }, 0).passed).toBe(false);
  });

  test('summarizeArm excludes infra-stopped turns from accuracy, trace, and pass^3 denominators without dropping billed usage', () => {
    const ev = (name: string, args: Record<string, unknown>) => ({ name, args, ms: 5, chars: 10, truncated: false, result: '' });
    const makePassingTurn = (turnIdx: 0 | 1 | 2): ScoredTurnRecord => {
      const t = corpus.turns[turnIdx]!;
      const sub = t.index === 1
        ? { ids: corpus.gold.turn1.active_ids, count: corpus.gold.turn1.active_count, sources: [t.registry_slug] }
        : t.index === 2
          ? { ids: corpus.gold.turn2.missing_cert_ids, replacements: corpus.gold.turn2.replacements, sources: [t.registry_slug] }
          : { bulletins: corpus.gold.turn3.recent_bulletins, sources: [t.registry_slug] };
      return {
        turn_index: t.index, turn_id: t.id, registry_slug: t.registry_slug, stop: 'submitted',
        answer: scoreTurnAnswer(t, corpus.gold, sub),
        trace: scoreToolTrace(t, [ev('get_page', { slug: t.registry_slug })], true),
        usage: { uncached_input: 100, cache_read: 900, cache_write: 100, output: 50, total_input: 1100 },
        usd: 0.01,
        steps: [{ step: 1, provider: 'anthropic', prefix_sha256: 'pinned', tools_sha256: 't', system_sha256: 's', usage: { uncached_input: 100, cache_read: 900, cache_write: 100, output: 50, total_input: 1100 }, usd: 0.01 }],
      };
    };
    const makeInfraTurn = (turnIdx: 0 | 1 | 2, stop: 'error' | 'budget' | 'harness_error' | 'timed_out'): ScoredTurnRecord => {
      const t = corpus.turns[turnIdx]!;
      return {
        turn_index: t.index, turn_id: t.id, registry_slug: t.registry_slug, stop, error: `synthetic ${stop}`,
        answer: scoreTurnAnswer(t, corpus.gold, null),
        trace: scoreToolTrace(t, [], false),
        usage: { uncached_input: 75, cache_read: 0, cache_write: 225, output: 15, total_input: 300 },
        usd: 0.004,
        steps: [{ step: 1, provider: 'anthropic', prefix_sha256: 'pinned', tools_sha256: 't', system_sha256: 's', usage: { uncached_input: 75, cache_read: 0, cache_write: 225, output: 15, total_input: 300 }, usd: 0.004 }],
      };
    };
    const makeFullPass = (repeat: number) => summarizeSession({
      session_id: `arm1_proactive_tail-r${repeat}`, arm: 'arm1_proactive_tail', repeat,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [makePassingTurn(0), makePassingTurn(1), makePassingTurn(2)],
    });

    // Case A: 3 full passing repeats + 1 repeat aborted by an infra error on Turn 2 must keep exact_complete_rate=1 and pass^3=1.
    const r4Turn2Infra = summarizeSession({
      session_id: 'arm1_proactive_tail-r4', arm: 'arm1_proactive_tail', repeat: 4,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [makePassingTurn(0), makeInfraTurn(1, 'error')],
    });
    const armWithExtraInfra = summarizeArm('arm1_proactive_tail', [makeFullPass(1), makeFullPass(2), makeFullPass(3), r4Turn2Infra]);
    expect(armWithExtraInfra.sessions).toBe(4);
    expect(armWithExtraInfra.complete_sessions).toBe(3);
    expect(armWithExtraInfra.turns_completed).toBe(10);
    expect(armWithExtraInfra.exact_complete_turns).toBe(10);
    expect(armWithExtraInfra.unsubmitted_turns).toBe(0);
    expect(armWithExtraInfra.exact_complete_rate).toBe(1);
    expect(armWithExtraInfra.turn1_standalone_exact_rate).toBe(1);
    expect(armWithExtraInfra.session_all3_pass_rate).toBe(1);
    expect(armWithExtraInfra.pass_hat_3_unbiased).toBe(1);
    expect(armWithExtraInfra.pass_hat_3_exact).toBe(1);
    expect(armWithExtraInfra.opened_registry_rate).toBe(1);
    expect(armWithExtraInfra.hop1_registry_open_rate).toBe(1);
    // Billed tokens and USD from the infra-stopped turn are still accounted for in arm usage.
    expect(armWithExtraInfra.usage.total_input).toBe(10 * 1100 + 300);
    expect(armWithExtraInfra.total_usd).toBeCloseTo(10 * 0.01 + 0.004, 8);

    // Case B: 2 full passing repeats + 1 repeat with Turn 3 harness_error leaves only 2 scored Turn-3 trials -> exact_complete_rate=1 and pass^3=null.
    const r3Turn3Infra = summarizeSession({
      session_id: 'arm1_proactive_tail-r3', arm: 'arm1_proactive_tail', repeat: 3,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [makePassingTurn(0), makePassingTurn(1), makeInfraTurn(2, 'harness_error')],
    });
    const armUnderThree = summarizeArm('arm1_proactive_tail', [makeFullPass(1), makeFullPass(2), r3Turn3Infra]);
    expect(armUnderThree.turns_completed).toBe(8);
    expect(armUnderThree.exact_complete_turns).toBe(8);
    expect(armUnderThree.exact_complete_rate).toBe(1);
    expect(armUnderThree.session_all3_pass_rate).toBe(1);
    expect(armUnderThree.pass_hat_3_unbiased).toBeNull();
    expect(armUnderThree.pass_hat_3_exact).toBeNull();

    // Case C: Turn 1 budget stop is excluded from turn1_standalone_exact_rate denominator, and 3 Turn-1-only sessions do not produce a bogus pass^3.
    const r3Turn1Budget = summarizeSession({
      session_id: 'arm1_proactive_tail-r3', arm: 'arm1_proactive_tail', repeat: 3,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [makeInfraTurn(0, 'budget')],
    });
    const armTurn1Budget = summarizeArm('arm1_proactive_tail', [makeFullPass(1), makeFullPass(2), r3Turn1Budget]);
    expect(armTurn1Budget.turn1_standalone_exact_rate).toBe(1);
    expect(armTurn1Budget.exact_complete_rate).toBe(1);
    expect(armTurn1Budget.pass_hat_3_unbiased).toBeNull();

    const threeTurn1Only = [1, 2, 3].map(r => summarizeSession({
      session_id: `arm1_proactive_tail-t1-${r}`, arm: 'arm1_proactive_tail', repeat: r,
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, turns: [makePassingTurn(0), makeInfraTurn(1, 'timed_out')],
    }));
    const armMissingTasks = summarizeArm('arm1_proactive_tail', threeTurn1Only);
    expect(armMissingTasks.exact_complete_rate).toBe(1);
    expect(armMissingTasks.pass_hat_3_unbiased).toBeNull();
    expect(armMissingTasks.pass_hat_3_exact).toBeNull();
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

  test('Stage-0 hardening: CLI flag validation, keyless output isolation, joined ledger ceiling, Particle/Anthropic preflight, overlay version, dead-fetch counter, and public receipt scrub', async () => {
    // Item #1: keyless CI output safety + explicit --output required for stage0-smoke CLI.
    const safeDir = mkdtempSync(join(tmpdir(), 'invp-ci-safe-'));
    try {
      expect(() => assertKeylessCiOutputSafe(safeDir)).not.toThrow();
      writeFileSync(join(safeDir, 'receipt.json'), JSON.stringify({ category: INVENTORY_PROACTIVE_CATEGORY_CI, data: {} }));
      expect(() => assertKeylessCiOutputSafe(safeDir)).not.toThrow();
      writeFileSync(join(safeDir, 'receipt.json'), JSON.stringify({ category: 'inventory-proactive-stage0', data: { uncounted_stage0_smoke: true } }));
      expect(() => assertKeylessCiOutputSafe(safeDir)).toThrow(/non-CI receipt/);
      rmSync(join(safeDir, 'receipt.json'));
      writeFileSync(join(safeDir, '.run-claim.json'), '{}');
      expect(() => assertKeylessCiOutputSafe(safeDir)).toThrow(/\.run-claim\.json/);
    } finally { rmSync(safeDir, { recursive: true, force: true }); }

    const noOutCli = spawnSync('bun', ['eval/runner/inventory-proactive.ts', '--mode', 'stage0-smoke'], { encoding: 'utf8' });
    expect(noOutCli.status).not.toBe(0);
    expect(noOutCli.stdout + '\n' + noOutCli.stderr).toMatch(/explicit fresh --output/);

    // Strict CLI flag parsing rejects missing/flag-swallowing values before claiming directories or opening ledgers.
    expect(() => strictFlagValue(['--output', '--paid'], '--output')).toThrow(/Missing value for CLI option --output/);
    expect(() => strictFlagValue(['--repeats'], '--repeats')).toThrow(/Missing value for CLI option --repeats/);
    expect(() => strictFlagValue(['--mode='], '--mode')).toThrow(/Missing value for CLI option --mode/);
    expect(strictFlagValue(['--seed', '-7'], '--seed', { allowNegativeNumber: true })).toBe('-7');
    expect(strictFlagValue(['--output=/tmp/foo'], '--output')).toBe('/tmp/foo');
    const missingValCli = spawnSync('bun', ['eval/runner/inventory-proactive.ts', '--mode', 'stage0-smoke', '--output', '--paid'], { encoding: 'utf8' });
    expect(missingValCli.status).not.toBe(0);
    expect(missingValCli.stdout + '\n' + missingValCli.stderr).toMatch(/Missing value for CLI option --output/);

    // Item #2: repeats/seed validation and Stage-0 joined campaign ledger ceiling BEFORE claiming output dir.
    expect(parseBoundedRepeats('3')).toBe(3);
    expect(parseFiniteSeed('20261208')).toBe(20261208);
    for (const bad of [0, -1, 1.5, 11, 'abc', '', Number.NaN]) expect(() => parseBoundedRepeats(bad)).toThrow(/--repeats/);
    for (const bad of [1.5, 'abc', '', Number.NaN, Number.POSITIVE_INFINITY]) expect(() => parseFiniteSeed(bad)).toThrow(/--seed/);

    const untouched = mkdtempSync(join(tmpdir(), 'invp-untouched-'));
    const ledgerDir = mkdtempSync(join(tmpdir(), 'invp-ledger-'));
    const ledgerPath = join(ledgerDir, 'stage0.sqlite');
    try {
      await expect(runStage0Smoke({ argv: ['--paid'], outputDir: untouched, repeats: 0 })).rejects.toThrow(/--repeats/);
      await expect(runStage0Smoke({ argv: ['--paid'], outputDir: untouched, seed: 1.5 })).rejects.toThrow(/--seed/);
      const bigRun = BudgetRun.open({ runner: 'campaign', budgetUsd: 50, ledgerPath, programCapUsd: 100 });
      await expect(runStage0Smoke({
        argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', bigRun.runId],
        outputDir: untouched,
      })).rejects.toThrow(/exceeds hard Stage-0 cap/);
      // Output dir stayed completely empty because validation failed before claiming output.
      expect(() => claimFreshOutputDir(untouched)).not.toThrow();
    } finally {
      closeLedgers();
      rmSync(untouched, { recursive: true, force: true });
      rmSync(ledgerDir, { recursive: true, force: true });
    }

    // Item #5: dead-fetch stub counts real attempts and restores globalThis.fetch.
    const guard = installDeadFetch('unit-test');
    try {
      expect(guard.count()).toBe(0);
      await expect(globalThis.fetch('https://example.invalid/test')).rejects.toThrow(/blocked network fetch \(#1\)/);
      expect(guard.count()).toBe(1);
    } finally { guard.restore(); }

    // Item #6: live Particle preflight refuses calls with no actively installed PaidRequestGuard (before install and after uninstall),
    // routes through the active ledger guard when installed, and rejects 401/402/403/429 and empty 200 without leaking keys.
    const syntheticKey = ['ptcl', 'unit', 'mock', 'token'].join('_');
    const particleEnv = { ['PARTICLE' + '_API_KEY']: syntheticKey };
    const preGuardCheck = installDeadFetch('particle-no-guard');
    try {
      await expect(probeParticlePreflight('particle:particle-1', particleEnv)).rejects.toThrow(/actively installed PaidRequestGuard/);
      expect(preGuardCheck.count()).toBe(0);
    } finally { preGuardCheck.restore(); }

    const pLedgerDir = mkdtempSync(join(tmpdir(), 'invp-particle-preflight-'));
    const pLedgerPath = join(pLedgerDir, 'p.sqlite');
    let nextParticleResp: () => Response = () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 8, completion_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    let capturedParticleUrl = '';
    let capturedParticleBody: Record<string, unknown> = {};
    try {
      const pRun = BudgetRun.open({ runner: 'particle-preflight-test', budgetUsd: 1, ledgerPath: pLedgerPath, programCapUsd: 10 });
      const pGuard = installPaidRequestGuard(pRun, {
        fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
          capturedParticleUrl = String(url);
          capturedParticleBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return nextParticleResp();
        }) as unknown as typeof fetch,
      });
      try {
        expect(paidRequestGuardActive()).toBe(true);
        // Replacing globalThis.fetch while a guard is installed must be detected by paidRequestGuardActive() and refused before any fetch.
        const bypassCheck = installDeadFetch('particle-fetch-bypass');
        try {
          expect(paidRequestGuardActive()).toBe(false);
          await expect(probeParticlePreflight('particle:particle-1', particleEnv)).rejects.toThrow(/actively installed PaidRequestGuard/);
          expect(bypassCheck.count()).toBe(0);
        } finally { bypassCheck.restore(); }
        expect(paidRequestGuardActive()).toBe(true);
        const okParticle = await probeParticlePreflight('particle:particle-1', particleEnv);
        expect(okParticle.ok).toBe(true);
        expect(priceRequest(capturedParticleUrl, capturedParticleBody)?.model).toBe('particle-1');
        for (const badStatus of [401, 402, 403, 429]) {
          nextParticleResp = () => new Response(JSON.stringify({ error: { message: syntheticKey } }), { status: badStatus });
          let errMsg = '';
          try { await probeParticlePreflight('particle:particle-1', particleEnv); } catch (err) { errMsg = (err as Error).message; }
          expect(errMsg).toContain('HTTP ' + badStatus);
          expect(errMsg).not.toContain(syntheticKey);
        }
        nextParticleResp = () => new Response('', { status: 200 });
        await expect(probeParticlePreflight('particle:particle-1', particleEnv)).rejects.toThrow(/empty body/);
        nextParticleResp = () => new Response(JSON.stringify({ choices: [] }), { status: 200 });
        await expect(probeParticlePreflight('particle:particle-1', particleEnv)).rejects.toThrow(/empty completion/);
      } finally {
        pGuard.uninstall();
        pRun.close({ finish: true });
      }
      // After uninstall, the guard is no longer active and preflight must refuse without touching transport.
      const postGuardCheck = installDeadFetch('particle-post-uninstall');
      try {
        await expect(probeParticlePreflight('particle:particle-1', particleEnv)).rejects.toThrow(/actively installed PaidRequestGuard/);
        expect(postGuardCheck.count()).toBe(0);
      } finally { postGuardCheck.restore(); }
    } finally {
      closeLedgers();
      rmSync(pLedgerDir, { recursive: true, force: true });
    }

    const anthInit = rewriteAnthropicPreflightBody(new URL('https://api.anthropic.com/v1/messages'), {
      method: 'POST', body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 128, messages: [{ role: 'user', content: 'Reply with ok.' }] }),
    }, 'anthropic:claude-opus-5-5');
    expect(priceRequest('https://api.anthropic.com/v1/messages', JSON.parse(String(anthInit?.body)))?.model).toBe('claude-opus-5-5');

    // Item #8 & #9: resolved overlay version stamped on top-level gbrain_version; callMcpOk rejects JSON errors; public receipt strips all dollar totals and paths.
    await expect(callMcpOk({ call: async () => JSON.stringify({ ok: false, error: 'failed' }) }, 'put_page', {})).rejects.toThrow(/retrieval_not_harness/);
    const corpus = generateHarborCorpus(DEFAULT_CORPUS_SEED);
    const overlayProduct = { ...productIdentityFor(resolveGbrainUnderTest(null)), version: '0.60.999.0-overlay' };
    const built = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: overlayProduct,
      sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      budgetSummary: { actual_usd: 1.23, input_tokens: 1000, output_tokens: 100 },
      rawSessionsFile: 'raw-sessions.jsonl',
    });
    expect(built.receipt.gbrain_version).toBe('0.60.999.0-overlay');
    const recordedHead = built.receipt.execution?.source_tree?.git_head ?? '1234567890abcdef1234567890abcdef12345678';
    expect(() => buildPublicStage0Receipt(built.receipt, { runnerCommit: 'deadbeef'.repeat(5), rawReceiptSha256: 'a'.repeat(64) })).toThrow(/does not match recorded/);
    const pub = buildPublicStage0Receipt(built.receipt, { runnerCommit: recordedHead, rawReceiptSha256: 'a'.repeat(64) });
    expect(pub.publishable).toBe(false);
    expect(pub.uncounted_stage0_smoke).toBe(true);
    expect(pub.cost).toBeNull();
    expect(pub.delivered_tokens).toBeNull();
    expect(validateStoredReceipt(pub)).toEqual([]);
    // Explicitly verify mean_usd_per_session with nonzero cost is stripped from public Stage-0 receipt (p2/outside-voice#11):
    const builtWithNonzeroArmUsd = structuredClone(built.receipt);
    (builtWithNonzeroArmUsd.data as { arms: Record<string, { mean_usd_per_session: number; total_usd: number }> }).arms.arm1_proactive_tail.mean_usd_per_session = 1.23456;
    (builtWithNonzeroArmUsd.data as { arms: Record<string, { mean_usd_per_session: number; total_usd: number }> }).arms.arm1_proactive_tail.total_usd = 3.70368;
    const pubWithCost = buildPublicStage0Receipt(builtWithNonzeroArmUsd, { runnerCommit: recordedHead, rawReceiptSha256: 'a'.repeat(64) });
    const pubWithCostJson = JSON.stringify(pubWithCost);
    expect(pubWithCostJson).not.toContain('mean_usd_per_session');
    expect(pubWithCostJson).not.toContain('1.23456');

    const pubJson = JSON.stringify(pub);
    expect(pubJson).not.toMatch(/"(?:total_usd|usd|mean_usd_per_session|usd_per_exact_complete_turn|budget_usd|actual_usd|raw_sessions_file)"/);
    expect(pubJson).not.toMatch(/\$\s?\d/);
    expect(pubJson).toContain(recordedHead);

    // Launch-captured sourceTreeIdentity passed into buildStage0Receipt is preserved verbatim instead of re-hashing at finalization.
    const launchTree: SourceTreeIdentity = {
      sha256: '2'.repeat(64),
      scheme: 'git-index-blob-v1',
      files: 42,
      git_head: '1'.repeat(40),
      dirty: false,
    };
    const launchBuilt = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: overlayProduct, sourceTree: launchTree,
      sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
    });
    expect(launchBuilt.receipt.execution?.source_tree).toEqual(launchTree);
    const launchPub = buildPublicStage0Receipt(launchBuilt.receipt, {
      runnerCommit: launchTree.git_head!,
      rawReceiptSha256: 'd'.repeat(64),
    });
    expect(launchPub.runner_attestation).toEqual({
      runner_commit: launchTree.git_head,
      source_tree_sha256: launchTree.sha256,
      worktree_clean: true,
      attested_at: launchBuilt.receipt.started_at,
    });
    expect(validateStoredReceipt(launchPub)).toEqual([]);

    // Persisted launch source_tree in .run-claim.json survives crash-recovery receipt finalization and refuses claims missing source_tree.
    const claimTreeDir = mkdtempSync(join(tmpdir(), 'invp-claim-tree-'));
    const legacyClaimDir = mkdtempSync(join(tmpdir(), 'invp-legacy-claim-'));
    try {
      claimFreshOutputDir(claimTreeDir, { sourceTree: launchTree });
      expect(readClaimedSourceTree(claimTreeDir)).toEqual(launchTree);
      const recoveredBuilt = buildStage0Receipt({
        model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
        corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
        product: overlayProduct, claimOutputDir: claimTreeDir,
        sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      });
      expect(recoveredBuilt.receipt.execution?.source_tree).toEqual(launchTree);
      claimFreshOutputDir(legacyClaimDir);
      expect(() => readClaimedSourceTree(legacyClaimDir)).toThrow(/does not record source_tree/);
    } finally {
      rmSync(claimTreeDir, { recursive: true, force: true });
      rmSync(legacyClaimDir, { recursive: true, force: true });
    }

    // Public receipt scrubs dollar figures AND provider error bodies/credentials in both errors[] and turns[].error,
    // and infra-stop aborts do not double-count errors or attempts.
    const synthAuth = ['Bea', 'rer ', 'testauth', '_secret_987654'].join('');
    const synthKey = ['s', 'k', '-ant-unitfake1234567890'].join('');
    const synthApiVal = ['tok', 'quoted', 'secret999'].join('_');
    const realProvErr = new ProviderError(401, JSON.stringify({ error: { ['api' + '_key']: synthApiVal, auth: synthAuth, key: synthKey } }));
    const failedTurnSession = summarizeSession({
      session_id: 'arm0_cold_start-r1', arm: 'arm0_cold_start', repeat: 1, model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT,
      turns: [{
        turn_index: 1, turn_id: 'active_inventory', registry_slug: corpus.turns[0]!.registry_slug,
        stop: 'error', error: realProvErr.message,
        answer: scoreTurnAnswer(corpus.turns[0]!, corpus.gold, null),
        trace: scoreToolTrace(corpus.turns[0]!, [], false),
        usage: { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 }, usd: 0, steps: [],
      }],
    });
    const infraErrBuilt = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: overlayProduct,
      sessionsByArm: { arm0_cold_start: [failedTurnSession], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      budgetSummary: { actual_usd: 19.95, input_tokens: 1000, output_tokens: 100 },
      fatalError: new Error('Stage-0 aborted after provider/infra stop'),
      fatalFromInfraStop: true,
    });
    expect(infraErrBuilt.receipt.accounting?.attempted).toBe(1);
    expect(infraErrBuilt.receipt.accounting?.scored).toBe(0);
    expect(infraErrBuilt.receipt.accounting?.errors).toBe(1);
    expect(infraErrBuilt.receipt.errors).toHaveLength(1);
    // Preserve ordinary hyphenated words and >320-char non-error strings in data while omitting raw provider error bodies.
    const longReason = 'risk-assessment-registry and task-harbor-inventory ' + 'x'.repeat(340);
    (infraErrBuilt.receipt.data as { verdict: { reasons: string[] } }).verdict.reasons.push(longReason);
    const pubInfraErr = buildPublicStage0Receipt(infraErrBuilt.receipt, {
      runnerCommit: infraErrBuilt.receipt.execution?.source_tree?.git_head ?? recordedHead,
      rawReceiptSha256: 'c'.repeat(64),
    });
    expect(validateStoredReceipt(pubInfraErr)).toEqual([]);
    const pubInfraJson = JSON.stringify(pubInfraErr);
    expect(pubInfraJson).not.toContain(synthAuth);
    expect(pubInfraJson).not.toContain(synthKey);
    expect(pubInfraJson).not.toContain(synthApiVal);
    expect(pubInfraJson).toContain('stop=error http=401');
    expect(pubInfraJson).toContain('raw diagnostic kept in private receipt');
    expect(pubInfraJson).toContain(longReason);

    const budgetErrBuilt = buildStage0Receipt({
      model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeats: 1, seed: DEFAULT_CORPUS_SEED,
      corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
      product: overlayProduct,
      sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
      budgetSummary: { actual_usd: 19.95, input_tokens: 1000, output_tokens: 100 },
      fatalError: new Error('BudgetExceededError: reserving $0.1200 would take this run to $20.0700, over its $20.00 budget'),
    });
    const pubErr = buildPublicStage0Receipt(budgetErrBuilt.receipt, {
      runnerCommit: budgetErrBuilt.receipt.execution?.source_tree?.git_head ?? recordedHead,
      rawReceiptSha256: 'b'.repeat(64),
    });
    expect(validateStoredReceipt(pubErr)).toEqual([]);
    const pubErrJson = JSON.stringify(pubErr);
    expect(pubErrJson).not.toMatch(/\$\s?\d/);
    expect(pubErrJson).toContain('$<redacted>');

    // Item #10: explicit FAIL_CLOSED_ERROR symbol vs duck-typed failClosed, and multi-turn wrap-up role hygiene on compat & Anthropic.
    const wrapArm = {
      name: 'stub', tools: () => [{ name: 'search', description: 'search', input_schema: { type: 'object', properties: {} } }],
      writeTools: () => [], systemHint: () => '', call: async () => 'ok',
    };
    await withMockProviderEnv(['ANTHROPIC' + '_API_KEY', 'GEMINI' + '_API_KEY'], async () => {
      const duckRun = await runAgent({
        model: 'claude-opus-5-5', system: 'sys', user: 'u1', arm: wrapArm, maxTurns: 1,
        beforeModelRequest: async () => {
          const e = new Error('plain duck error') as Error & { failClosed?: boolean };
          e.failClosed = true;
          throw e;
        },
        fetchImpl: (async () => { throw new Error('must not call network'); }) as unknown as typeof fetch,
      });
      expect(duckRun.stop).toBe('error');

      await expect(runAgent({
        model: 'claude-opus-5-5', system: 'sys', user: 'u1', arm: wrapArm, maxTurns: 1,
        beforeModelRequest: async () => {
          const e = new Error('symbol fail-closed') as Error & Record<symbol, unknown>;
          e[FAIL_CLOSED_ERROR] = true;
          throw e;
        },
        fetchImpl: (async () => { throw new Error('must not call network'); }) as unknown as typeof fetch,
      })).rejects.toThrow(/symbol fail-closed/);

      // Compat multi-turn: turn 1 exhausts maxTurns + wrapUp without submitting (ends on tool), turn 2 must insert assistant before next user.
      const compatBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
      let cStep = 0;
      const compatFetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
        cStep++;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
        compatBodies.push(body);
        if (cStep <= 3) {
          return new Response(JSON.stringify({
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-' + cStep, type: 'function', function: { name: 'search', arguments: '{}' } }] } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc-' + cStep, type: 'function', function: { name: 'submit_answer', arguments: '{"sources":[]}' } }] } }],
          usage: { prompt_tokens: 25, completion_tokens: 10 },
        }), { status: 200 });
      }) as unknown as typeof fetch;
      const t1 = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'turn 1', arm: wrapArm, maxTurns: 1, wrapUpTurn: true, conversation: {}, fetchImpl: compatFetch });
      expect(t1.stop).toBe('turn_cap');
      const t2 = await runAgent({ model: 'gemini-4-neon', system: 'sys', user: 'turn 2', arm: wrapArm, maxTurns: 1, wrapUpTurn: true, conversation: t1.conversation, fetchImpl: compatFetch });
      expect(t2.stop).toBe('submitted');
      const turn2Msgs = compatBodies.at(-1)!.messages;
      expect(turn2Msgs.at(-1)?.role).toBe('user');
      expect(turn2Msgs.at(-2)?.role).toBe('assistant');
      for (let i = 1; i < turn2Msgs.length; i++) {
        expect(turn2Msgs[i - 1]!.role === 'user' && turn2Msgs[i]!.role === 'user').toBe(false);
      }

      // Anthropic multi-turn: wrap-up merges into trailing user tool_result (no consecutive user messages), and turn 2 closes unsubmitted turn 1 with assistant.
      const anthBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
      let aStep = 0;
      const anthFetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
        aStep++;
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: unknown }> };
        anthBodies.push(body);
        if (aStep <= 3) {
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu-' + aStep, name: 'search', input: {} }],
            usage: { input_tokens: 20, output_tokens: 10 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          model: 'claude-opus-5-5', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-' + aStep, name: 'submit_answer', input: { sources: [] } }],
          usage: { input_tokens: 25, output_tokens: 10 },
        }), { status: 200 });
      }) as unknown as typeof fetch;
      const a1 = await runAgent({ model: 'claude-opus-5-5', system: 'sys', user: 'turn 1', arm: wrapArm, maxTurns: 1, wrapUpTurn: true, conversation: {}, fetchImpl: anthFetch });
      expect(a1.stop).toBe('turn_cap');
      const a2 = await runAgent({ model: 'claude-opus-5-5', system: 'sys', user: 'turn 2', arm: wrapArm, maxTurns: 1, wrapUpTurn: true, conversation: a1.conversation, fetchImpl: anthFetch });
      expect(a2.stop).toBe('submitted');
      for (const b of anthBodies) {
        for (let i = 1; i < b.messages.length; i++) {
          expect(b.messages[i - 1]!.role === 'user' && b.messages[i]!.role === 'user').toBe(false);
        }
      }
    });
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
    // Distinct per-session scope isolates BOTH tools_sha256 (Anthropic tools[last] breakpoint) and prefix_sha256 across all 3 arms.
    expect(baseline.network_attempts).toBe(0);
    const s0 = baseline.arm_sessions.arm0_cold_start.turns[0]!.steps[0]!;
    const s1 = baseline.arm_sessions.arm1_proactive_tail.turns[0]!.steps[0]!;
    const s2 = baseline.arm_sessions.arm2_proactive_prefix_mutating.turns[0]!.steps[0]!;
    expect(new Set([s0.tools_sha256, s1.tools_sha256, s2.tools_sha256]).size).toBe(3);
    expect(new Set([s0.prefix_sha256, s1.prefix_sha256, s2.prefix_sha256]).size).toBe(3);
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

  test('Stage-0 hardening (real brain): incremental turn checkpointing, abortOnInfraStop, step-0 missing-pointer fail-closed, and cross-repeat Anthropic tool-prefix isolation', async () => {
    await withMockProviderEnv(['ANTHROPIC' + '_API_KEY'], async () => {
      // Item #3: onTurnComplete checkpoints completed turns 1-2 even if turn 3 aborts on BudgetExceededError.
      const checkpointed: ScoredTurnRecord[] = [];
      let step = 0;
      const turn3BudgetAbortFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const turnIdx = Math.floor(step / 2);
        const stepInTurn = step % 2;
        step++;
        if (turnIdx === 2) {
          const err = new Error('Budget cap hit on turn 3');
          err.name = 'BudgetExceededError';
          throw err;
        }
        const turn = corpus.turns[turnIdx]!;
        if (stepInTurn === 0) {
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu-c' + step, name: 'get_page', input: { slug: turn.registry_slug } }],
            usage: { input_tokens: 120, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 30 },
          }), { status: 200 });
        }
        const msgs = body.messages as Array<{ content: Array<{ type?: string; content?: string }> }>;
        const toolRes = msgs.at(-1)?.content?.find(b => b.type === 'tool_result')?.content ?? '';
        return new Response(JSON.stringify({
          model: 'claude-opus-5-5', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-c' + step, name: 'submit_answer', input: parseRegistryToSubmission(turn, toolRes) }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 90 },
        }), { status: 200 });
      }) as unknown as typeof fetch;

      await expect(runInventorySession({
        handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
        fetchImpl: turn3BudgetAbortFetch,
        onTurnComplete: (t) => { checkpointed.push(t); },
      })).rejects.toThrow(/Budget cap hit on turn 3/);
      expect(checkpointed.map(t => t.turn_index)).toEqual([1, 2]);
      expect(checkpointed.every(t => t.answer.exact_match)).toBe(true);

      // Item #3: abortOnInfraStop halts immediately after an errored turn without spending on Turn 3.
      let errCalls = 0;
      const turn2InfraFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        errCalls++;
        if (errCalls === 1) {
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu-i1', name: 'get_page', input: { slug: corpus.turns[0]!.registry_slug } }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }), { status: 200 });
        }
        if (errCalls === 2) {
          const msgs = body.messages as Array<{ content: Array<{ type?: string; content?: string }> }>;
          const toolRes = msgs.at(-1)?.content?.find(b => b.type === 'tool_result')?.content ?? '';
          return new Response(JSON.stringify({
            model: 'claude-opus-5-5', stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'tu-i2', name: 'submit_answer', input: parseRegistryToSubmission(corpus.turns[0]!, toolRes) }],
            usage: { input_tokens: 100, output_tokens: 50 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: 'provider failure' } }), { status: 400 });
      }) as unknown as typeof fetch;
      const aborted = await runInventorySession({
        handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
        abortOnInfraStop: true, fetchImpl: turn2InfraFetch,
      });
      expect(aborted.summary.turns.map(t => t.turn_index)).toEqual([1, 2]);
      expect(aborted.summary.turns[1]!.stop).toBe('error');
      expect(errCalls).toBe(3);

      // Item #4: Arm 1 and Arm 2 fail closed on step 0 before any HTTP request when pointer is missing.
      const brokenCorpus = {
        ...corpus,
        turns: [{ ...corpus.turns[0], registry_slug: 'reference/nonexistent-registry' }, corpus.turns[1], corpus.turns[2]] as typeof corpus.turns,
      };
      for (const armId of ['arm1_proactive_tail', 'arm2_proactive_prefix_mutating'] as const) {
        let netCalls = 0;
        let caught: unknown = null;
        try {
          await runInventorySession({
            handle: handle!, corpus: brokenCorpus, armId, model: 'anthropic:claude-opus-5-5', repeat: 1,
            fetchImpl: (async () => { netCalls++; throw new Error('must not reach provider'); }) as unknown as typeof fetch,
          });
        } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(InventoryHarnessError);
        expect((caught as InventoryHarnessError).code).toBe('retrieval_not_harness');
        expect(netCalls).toBe(0);
      }

      // Item #9: Repeat 1 and Repeat 2 of Arm 1 have distinct tools_sha256 (Anthropic tools[last] breakpoint isolated across repeats) while staying byte-identical across all steps within each repeat.
      const r1 = await runInventorySession({
        handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
        scriptedByTurn: (turn) => (hist) => hist.length === 0 ? { name: 'get_page', args: { slug: turn.registry_slug } } : { name: 'submit_answer', args: parseRegistryToSubmission(turn, hist[0]!.result) },
      });
      const r2 = await runInventorySession({
        handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 2,
        scriptedByTurn: (turn) => (hist) => hist.length === 0 ? { name: 'get_page', args: { slug: turn.registry_slug } } : { name: 'submit_answer', args: parseRegistryToSubmission(turn, hist[0]!.result) },
      });
      expect(r1.summary.prefix_sha256_mutated_steps).toBe(0);
      expect(r2.summary.prefix_sha256_mutated_steps).toBe(0);
      const r1Steps = r1.summary.turns.flatMap(t => t.steps);
      const r2Steps = r2.summary.turns.flatMap(t => t.steps);
      expect(new Set(r1Steps.map(s => s.tools_sha256)).size).toBe(1);
      expect(new Set(r2Steps.map(s => s.tools_sha256)).size).toBe(1);
      expect(r1Steps[0]!.tools_sha256).not.toBe(r2Steps[0]!.tools_sha256);
    });
  }, 60_000);

  test('onAbort persists partialRun.steps usage into aborted turn records and public usage_tokens', async () => {
    await withMockProviderEnv(['ANTHROPIC' + '_API_KEY'], async () => {
      const dir = mkdtempSync(join(tmpdir(), 'invp-abort-usage-'));
      const rawOutputPath = join(dir, 'raw-sessions.jsonl');
      try {
        let reqIndex = 0;
        const step2BudgetAbortFetch = (async () => {
          reqIndex++;
          if (reqIndex === 1) {
            return new Response(JSON.stringify({
              model: 'claude-opus-5-5',
              stop_reason: 'tool_use',
              content: [{ type: 'tool_use', id: 'tu-ab1', name: 'get_page', input: { slug: corpus.turns[0]!.registry_slug } }],
              usage: { input_tokens: 180, cache_creation_input_tokens: 3000, cache_read_input_tokens: 450, output_tokens: 30 },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const err = new Error('Budget cap reached on step 2');
          err.name = 'BudgetExceededError';
          throw err;
        }) as unknown as typeof fetch;

        const abortedTurns: ScoredTurnRecord[] = [];
        const abortedSummaries: SessionScoreSummary[] = [];
        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          rawOutputPath, fetchImpl: step2BudgetAbortFetch,
          onTurnAbort: (t, summary) => { abortedTurns.push(t); abortedSummaries.push(summary); },
        })).rejects.toThrow(/Budget cap reached on step 2/);

        expect(abortedTurns).toHaveLength(1);
        expect(abortedTurns[0]!.stop).toBe('budget');
        expect(abortedTurns[0]!.steps).toHaveLength(1);
        expect(abortedTurns[0]!.usage).toEqual({
          uncached_input: 180, cache_read: 450, cache_write: 3000, output: 30, total_input: 3630,
        });

        const rawLines = readFileSync(rawOutputPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RawTurnOutputRecord);
        expect(rawLines).toHaveLength(1);
        expect(rawLines[0]!.stop).toBe('budget_exceeded');
        expect(rawLines[0]!.usage).toEqual({
          uncached_input: 180, cache_read: 450, cache_write: 3000, output: 30, total_input: 3630,
        });
        expect(rawLines[0]!.steps).toHaveLength(1);

        const built = buildStage0Receipt({
          model: 'anthropic:claude-opus-5-5', repeats: 1, seed: DEFAULT_CORPUS_SEED,
          corpusSha256: corpus.corpus_sha256, startedAt: new Date().toISOString(),
          product: productIdentityFor(resolveGbrainUnderTest(null)),
          sessionsByArm: { arm0_cold_start: [], arm1_proactive_tail: abortedSummaries, arm2_proactive_prefix_mutating: [] },
          fatalError: new Error('Budget cap reached on step 2'),
          fatalFromInfraStop: true,
        });
        expect(validateReceipt(built.receipt)).toEqual([]);
        expect(built.receipt.errors).toHaveLength(1);
        expect(built.receipt.delivered_tokens?.tokens).toBe(3660);
        expect(built.arms.arm1_proactive_tail.turns_completed).toBe(0);
        const pub = buildPublicStage0Receipt(built.receipt, {
          runnerCommit: built.receipt.execution?.source_tree?.git_head ?? '1'.repeat(40),
          rawReceiptSha256: 'e'.repeat(64),
        });
        expect(validateStoredReceipt(pub)).toEqual([]);
        expect(pub.usage_tokens).toEqual({
          input_tokens: 180,
          output_tokens: 30,
          cache_read_tokens: 450,
          cache_write_tokens: 3000,
        });

        // When only onTurnComplete is provided (no onTurnAbort), a mid-turn abort with completed step usage still forwards the partial turn.
        reqIndex = 0;
        const fallbackTurns: ScoredTurnRecord[] = [];
        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          fetchImpl: step2BudgetAbortFetch,
          onTurnComplete: (t) => { fallbackTurns.push(t); },
        })).rejects.toThrow(/Budget cap reached on step 2/);
        expect(fallbackTurns).toHaveLength(1);
        expect(fallbackTurns[0]!.usage.cache_write).toBe(3000);

        // Zero-usage Step-0 BudgetExceededError still invokes onTurnAbort (keeping sessions and checkpoints aligned) and a throwing hook never masks the original abort error.
        const step0AbortFetch = (async () => {
          const err = new Error('Budget cap reached on step 1');
          err.name = 'BudgetExceededError';
          throw err;
        }) as unknown as typeof fetch;
        const step0Aborts: ScoredTurnRecord[] = [];
        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          fetchImpl: step0AbortFetch,
          onTurnAbort: (t) => { step0Aborts.push(t); },
        })).rejects.toThrow(/Budget cap reached on step 1/);
        expect(step0Aborts).toHaveLength(1);
        expect(step0Aborts[0]!.stop).toBe('budget');
        expect(step0Aborts[0]!.usage.total_input).toBe(0);

        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'anthropic:claude-opus-5-5', repeat: 1,
          fetchImpl: step0AbortFetch,
          onTurnAbort: () => { throw new Error('secondary checkpoint disk failure'); },
        })).rejects.toThrow(/Budget cap reached on step 1/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }, 30_000);

  test('checkListPagesSuppressionSafe catches suppression fail-closed, passes when pointers are preserved, and gates runStage0Smoke before paid calls', async () => {
    const gut = resolveGbrainUnderTest(null);

    // 1. Fail-closed path: Turn 1 runs real list_pages({ limit: 100, sort: "slug" }); simulated Turn-2 suppression must throw InventoryHarnessError('list_pages_slug_suppression').
    const suppressedReport = await checkListPagesSuppressionSafe(corpus, gut.root, handle!, {
      failClosed: false,
      assembleOverride: async () => ({ emitted: [] }),
    });
    expect(suppressedReport.safe).toBe(false);
    expect(suppressedReport.network_attempts).toBe(0);
    expect(suppressedReport.arms.arm1_proactive_tail.list_pages_contained_slug).toBe(true);
    expect(suppressedReport.arms.arm1_proactive_tail.preserved).toBe(false);
    expect(suppressedReport.arms.arm2_proactive_prefix_mutating.list_pages_contained_slug).toBe(true);
    expect(suppressedReport.arms.arm2_proactive_prefix_mutating.preserved).toBe(false);
    let suppressedErr: unknown = null;
    try {
      await checkListPagesSuppressionSafe(corpus, gut.root, handle!, {
        assembleOverride: async () => ({ emitted: [] }),
      });
    } catch (err) { suppressedErr = err; }
    expect(suppressedErr).toBeInstanceOf(InventoryHarnessError);
    expect((suppressedErr as InventoryHarnessError).code).toBe('list_pages_slug_suppression');

    // 2. Pass path: Turn 1 runs real list_pages({ limit: 100, sort: "slug" }); when Turn-2 pointer is preserved on both proactive arms, probe resolves safe=true.
    const preservedReport = await checkListPagesSuppressionSafe(corpus, gut.root, handle!, {
      assembleOverride: async () => ({ emitted: [corpus.turns[1].registry_slug] }),
    });
    expect(preservedReport.safe).toBe(true);
    expect(preservedReport.network_attempts).toBe(0);
    expect(preservedReport.arms.arm1_proactive_tail.list_pages_contained_slug).toBe(true);
    expect(preservedReport.arms.arm1_proactive_tail.preserved).toBe(true);
    expect(preservedReport.arms.arm2_proactive_prefix_mutating.list_pages_contained_slug).toBe(true);
    expect(preservedReport.arms.arm2_proactive_prefix_mutating.preserved).toBe(true);

    // 2b. Ordinary error thrown during Turn-2 assembly causes runAgent stop='error' and must fail closed instead of authorizing paid runs.
    let turn2Err: unknown = null;
    try {
      await checkListPagesSuppressionSafe(corpus, gut.root, handle!, {
        assembleOverride: async () => { throw new Error('synthetic Turn-2 assembly failure'); },
      });
    } catch (err) { turn2Err = err; }
    expect(turn2Err).toBeInstanceOf(InventoryHarnessError);
    expect((turn2Err as InventoryHarnessError).code).toBe('retrieval_not_harness');

    // 3. Real pinned gbrain v0.60.833.0+ probe (GST-5938 fixed): must return safe=true with 0 network attempts on both proactive arms.
    const empirical = await checkListPagesSuppressionSafe(corpus, gut.root, handle!, { failClosed: false });
    expect(empirical.network_attempts).toBe(0);
    expect(empirical.safe).toBe(true);
    expect(empirical.arms.arm1_proactive_tail.list_pages_contained_slug).toBe(true);
    expect(empirical.arms.arm1_proactive_tail.preserved).toBe(true);
    expect(empirical.arms.arm2_proactive_prefix_mutating.list_pages_contained_slug).toBe(true);
    expect(empirical.arms.arm2_proactive_prefix_mutating.preserved).toBe(true);
    const passed = await checkListPagesSuppressionSafe(corpus, gut.root, handle!);
    expect(passed.safe).toBe(true);
    expect(passed.arms.arm1_proactive_tail.preserved).toBe(true);
    expect(passed.arms.arm2_proactive_prefix_mutating.preserved).toBe(true);

    // 4. Paid runner pre-paid wiring + launch-time sourceTreeIdentity() capture before preflight (zero network calls):
    const outDir = mkdtempSync(join(tmpdir(), 'invp-stage0-gate-'));
    const ledgerDir = mkdtempSync(join(tmpdir(), 'invp-stage0-gate-ledger-'));
    const ledgerPath = join(ledgerDir, 'stage0.sqlite');
    const savedAnthKey = process.env['ANTHROPIC' + '_API_KEY'];
    delete process.env['ANTHROPIC' + '_API_KEY'];
    const deadFetch = installDeadFetch('stage0-prepaid-gate');
    let captureCalls = 0;
    const launchTree: SourceTreeIdentity = {
      sha256: '3'.repeat(64),
      scheme: 'git-index-blob-v1',
      files: 99,
      git_head: '4'.repeat(40),
      dirty: false,
    };
    try {
      const run = BudgetRun.open({ runner: 'stage0-gate-test', budgetUsd: 1, ledgerPath, programCapUsd: 10 });
      let stage0Err: unknown = null;
      try {
        await runStage0Smoke({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', run.runId],
          outputDir: outDir,
          repeats: 1,
          captureSourceTree: () => { captureCalls++; return launchTree; },
        });
      } catch (err) { stage0Err = err; }
      expect(captureCalls).toBe(1);
      expect(deadFetch.count()).toBe(0);
      expect(readClaimedSourceTree(outDir)).toEqual(launchTree);
      if (!empirical.safe) {
        expect(stage0Err).toBeInstanceOf(InventoryHarnessError);
        expect((stage0Err as InventoryHarnessError).code).toBe('list_pages_slug_suppression');
      } else {
        expect(stage0Err).toBeInstanceOf(Error);
        const written = JSON.parse(readFileSync(join(outDir, 'receipt.json'), 'utf8')) as { execution?: { source_tree?: SourceTreeIdentity } };
        expect(written.execution?.source_tree).toEqual(launchTree);
      }
      run.close({ finish: false });
    } finally {
      deadFetch.restore();
      if (savedAnthKey === undefined) delete process.env['ANTHROPIC' + '_API_KEY']; else process.env['ANTHROPIC' + '_API_KEY'] = savedAnthKey;
      closeLedgers();
      rmSync(outDir, { recursive: true, force: true });
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('counted confirmation gate, Particle req.sent/weight_version, Gemini cache/preflight, and concurrent Promise.allSettled readiness', async () => {
    // 1. Roster, concurrency, and output floor bounds:
    expect(parseFrontierModels(undefined)).toEqual([...INVENTORY_PROACTIVE_FRONTIER_ROSTER]);
    expect(parseFrontierModels('anthropic:claude-opus-5-5,particle:particle-1')).toEqual(['anthropic:claude-opus-5-5', 'particle:particle-1']);
    expect(() => parseFrontierModels('openai:gpt-6.2-sol')).toThrow(/outside the preregistered frontier roster/);
    expect(() => parseFrontierModels('anthropic:claude-sonnet-5-5')).toThrow(/outside the preregistered frontier roster/);
    expect(() => parseFrontierModels('openai:gpt-4o')).toThrow();
    expect(parseBoundedConcurrency('4')).toBe(4);
    expect(() => parseBoundedConcurrency('5')).toThrow(/Invalid --concurrency/);
    expect(() => parseBoundedConcurrency('0')).toThrow(/Invalid --concurrency/);
    expect(maxOutputFor('gemini:gemini-4-neon')).toBe(32_768);
    expect(maxOutputFor('particle:particle-1')).toBe(16_000);
    expect(maxOutputFor('anthropic:claude-opus-5-5')).toBe(8_192);

    // 2. evaluateTailEphemeralGate pass and every failing clause:
    const mkArm = (arm: ArmId, overrides: Partial<ArmAggregateSummary> = {}): ArmAggregateSummary => ({
      arm, sessions: 10, complete_sessions: 10, turns_completed: 30, unsubmitted_turns: 0,
      exact_complete_turns: 30, exact_complete_rate: 1.0, turn1_standalone_exact_rate: 1.0, session_all3_pass_rate: 1.0,
      pass_hat_3_unbiased: 1.0, pass_hat_3_exact: 1.0, opened_registry_rate: 1.0, hop1_registry_open_rate: 1.0,
      mean_tool_hops_per_turn: 2.0, pointer_delivered_rate: 1.0, pointer_followed_rate: 1.0,
      warm_steps: 50, prefix_sha256_mutated_steps: 0, max_first_step_cache_read: 0,
      usage: { uncached_input: 45_000, cache_read: 120_000, cache_write: 5_000, output: 10_000, total_input: 170_000 },
      mean_non_cached_input_per_session: 5_000, cache_read_share: 0.7, non_cached_input_ratio: 0.3,
      total_usd: 3.0, mean_usd_per_session: 0.30, usd_per_exact_complete_turn: 0.10,
      ...overrides,
    });
    const goodArms: Record<ArmId, ArmAggregateSummary> = {
      arm0_cold_start: mkArm('arm0_cold_start', { mean_tool_hops_per_turn: 4.5, hop1_registry_open_rate: 0.1, mean_non_cached_input_per_session: 12_000, total_usd: 6.0, mean_usd_per_session: 0.60, usd_per_exact_complete_turn: 0.20 }),
      arm1_proactive_tail: mkArm('arm1_proactive_tail', { mean_tool_hops_per_turn: 2.0, hop1_registry_open_rate: 0.95, mean_non_cached_input_per_session: 5_000, total_usd: 3.0, mean_usd_per_session: 0.30, usd_per_exact_complete_turn: 0.10 }),
      arm2_proactive_prefix_mutating: mkArm('arm2_proactive_prefix_mutating', { mean_tool_hops_per_turn: 2.0, prefix_sha256_mutated_steps: 30, mean_non_cached_input_per_session: 17_000, total_usd: 9.0, mean_usd_per_session: 0.90, usd_per_exact_complete_turn: 0.30 }),
    };
    expect(evaluateTailEphemeralGate(goodArms, 0, { expectedRepeats: 10 }).passed).toBe(true);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { exact_complete_rate: 0.90 }) }, 0, { expectedRepeats: 10 }).gates.arm1_non_inferior_accuracy).toBe(false);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { prefix_sha256_mutated_steps: 1 }) }, 0, { expectedRepeats: 10 }).gates.arm1_zero_prefix_mutations).toBe(false);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { mean_usd_per_session: 0.65 }) }, 0, { expectedRepeats: 10 }).gates.arm1_lower_usd_per_session).toBe(false);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { mean_non_cached_input_per_session: 18_000 }) }, 0, { expectedRepeats: 10 }).gates.arm1_lower_non_cached_vs_arm2).toBe(false);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { mean_tool_hops_per_turn: 4.5 }) }, 0, { expectedRepeats: 10 }).gates.arm1_fewer_tool_hops_vs_arm0).toBe(false);
    expect(evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { hop1_registry_open_rate: 0.60 }) }, 0, { expectedRepeats: 10 }).gates.arm1_high_hop1_opens).toBe(false);
    // Missing billing usage ($0 cost / zero input) must NEVER manufacture a GO (p2/outside-voice#2):
    const zeroBillGate = evaluateTailEphemeralGate({ ...goodArms, arm1_proactive_tail: mkArm('arm1_proactive_tail', { total_usd: 0, mean_usd_per_session: 0, usd_per_exact_complete_turn: 0 }) }, 0, { expectedRepeats: 10 });
    expect(zeroBillGate.passed).toBe(false);
    expect(zeroBillGate.gates.all_billed_turns_have_usage).toBe(false);

    // 3. Gemini 4 Neon 1-call preflight under PaidRequestGuard (fails closed without guard and on 429/empty 200 without leaking key):
    const syntheticGeminiKey = ['gem', 'unit', 'mock', 'token'].join('_');
    const geminiEnv = { ['GEMINI' + '_API_KEY']: syntheticGeminiKey };
    await expect(probeCompatPreflight('gemini:gemini-4-neon', geminiEnv)).rejects.toThrow(/actively installed PaidRequestGuard/);
    const gLedgerDir = mkdtempSync(join(tmpdir(), 'invp-gemini-preflight-'));
    const gLedgerPath = join(gLedgerDir, 'g.sqlite');
    let nextGemResp: () => Response = () => new Response(JSON.stringify({
      model: 'gemini-4-neon',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    try {
      const gRun = BudgetRun.open({ runner: 'gemini-preflight-test', budgetUsd: 1, ledgerPath: gLedgerPath, programCapUsd: 10 });
      const gGuard = installPaidRequestGuard(gRun, { fetchImpl: (async () => nextGemResp()) as unknown as typeof fetch });
      try {
        const okGem = await probeCompatPreflight('gemini:gemini-4-neon', geminiEnv);
        expect(okGem.ok).toBe(true);
        expect(okGem.model).toBe('gemini:gemini-4-neon');
        expect(okGem.request.output_limit).toBe(512);
        nextGemResp = () => new Response(JSON.stringify({ error: { message: syntheticGeminiKey } }), { status: 429 });
        let errMsg = '';
        try { await probeCompatPreflight('gemini:gemini-4-neon', geminiEnv); } catch (e) { errMsg = (e as Error).message; }
        expect(errMsg).toContain('HTTP 429');
        expect(errMsg).not.toContain(syntheticGeminiKey);
      } finally {
        gGuard.uninstall();
        gRun.close({ finish: true });
      }
    } finally {
      closeLedgers();
      rmSync(gLedgerDir, { recursive: true, force: true });
    }

    // 4. Concurrent Promise.allSettled sessions on Particle-1 and Gemini 4 Neon persist req.sent + resp.meta.weight_version and normalize Gemini cached_tokens:
    const rawDir = mkdtempSync(join(tmpdir(), 'invp-counted-raw-'));
    const rawPath = join(rawDir, 'raw-sessions.jsonl');
    const prevHomeBefore = process.env.GBRAIN_HOME;
    let neonMaxCompletionTokens = 0;
    const mkCompatFetch = (prov: 'particle' | 'gemini'): typeof fetch => {
      let step = 0;
      return (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { max_completion_tokens?: number; messages?: Array<{ role: string; content?: string }> };
        if (prov === 'gemini' && typeof body.max_completion_tokens === 'number') neonMaxCompletionTokens = body.max_completion_tokens;
        const turnIdx = Math.floor(step / 2);
        const isStep0 = step % 2 === 0;
        step++;
        const turn = corpus.turns[Math.min(turnIdx, 2)]!;
        const lastToolMsg = [...(body.messages ?? [])].reverse().find(m => m.role === 'tool');
        const toolCall = isStep0
          ? { id: `call_${prov}_${step}`, type: 'function', function: { name: 'get_page', arguments: JSON.stringify({ slug: turn.registry_slug }) } }
          : { id: `call_${prov}_${step}`, type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify(parseRegistryToSubmission(turn, String(lastToolMsg?.content ?? ''))) } };
        return new Response(JSON.stringify({
          model: prov === 'particle' ? 'particle-ai/particle-1' : 'gemini-4-neon',
          ...(prov === 'particle' ? { metadata: { weight_version: 'w-2026-12-test' }, service_tier: 'default', system_fingerprint: 'fp_test_ptcl' } : {}),
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [toolCall] } }],
          usage: {
            prompt_tokens: 4000,
            completion_tokens: 120,
            total_tokens: 4120,
            prompt_tokens_details: { cached_tokens: step === 1 ? 0 : 2800 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;
    };

    try {
      await withMockProviderEnv(['PARTICLE_API_KEY', 'GEMINI_API_KEY'], async () => {
        const [pSettled, gSettled] = await Promise.allSettled([
          runInventorySession({
            handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'particle:particle-1', repeat: 1,
            sessionId: 'particle-1--arm1_proactive_tail-r1', rawOutputPath: rawPath, fetchImpl: mkCompatFetch('particle'),
          }),
          runInventorySession({
            handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'gemini:gemini-4-neon', repeat: 1,
            sessionId: 'gemini-4-neon--arm1_proactive_tail-r1', rawOutputPath: rawPath, fetchImpl: mkCompatFetch('gemini'),
          }),
        ]);
        expect(pSettled.status).toBe('fulfilled');
        expect(gSettled.status).toBe('fulfilled');
        if (pSettled.status === 'fulfilled' && gSettled.status === 'fulfilled') {
          expect(pSettled.value.summary.session_all3_pass).toBe(true);
          expect(gSettled.value.summary.session_all3_pass).toBe(true);
          expect(pSettled.value.summary.prefix_sha256_mutated_steps).toBe(0);
          expect(gSettled.value.summary.prefix_sha256_mutated_steps).toBe(0);
          expect(neonMaxCompletionTokens).toBe(32_768);
          expect(gSettled.value.summary.usage.cache_read).toBeGreaterThan(0);
          expect(gSettled.value.summary.usage.uncached_input).toBeLessThan(gSettled.value.summary.usage.total_input);

          const pMeta = summarizeProviderMetadata(pSettled.value.provider_attempts);
          expect(pMeta.attempt_count).toBe(6);
          expect(pMeta.weight_versions).toEqual(['w-2026-12-test']);
          expect(pMeta.response_models).toEqual(['particle-ai/particle-1']);
          expect(pMeta.request_sent.length).toBeGreaterThan(0);
          expect(pMeta.request_sent[0]!.output_limit).toBe(16_000);

          const rawLines = readFileSync(rawPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RawTurnOutputRecord);
          expect(rawLines.length).toBe(6);
          const particleRaw = rawLines.filter(r => r.model === 'particle:particle-1');
          expect(particleRaw.every(r => (r.provider_attempts?.length ?? 0) === 2)).toBe(true);
          expect(particleRaw[0]!.provider_attempts![0]!.meta.weight_version).toBe('w-2026-12-test');
          expect(particleRaw[0]!.provider_attempts![0]!.request?.output_limit).toBe(16_000);

          // Counted receipt schema validation:
          const built = buildCountedConfirmationReceipt({
            models: ['particle:particle-1'],
            repeats: 1,
            seed: DEFAULT_CORPUS_SEED,
            corpusSha256: corpus.corpus_sha256,
            startedAt: new Date().toISOString(),
            pilot: true,
            concurrency: 2,
            preregistration: {
              preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG,
              preregistration_commit: 'a'.repeat(40),
              runner_commit: 'b'.repeat(40),
              worktree_clean_for_preregistration: true,
              on_origin: true,
              attested_at: new Date().toISOString(),
            },
            product: productIdentityFor(resolveGbrainUnderTest(null)),
            sessionsByModel: {
              'particle:particle-1': {
                arm0_cold_start: [pSettled.value.summary],
                arm1_proactive_tail: [pSettled.value.summary],
                arm2_proactive_prefix_mutating: [pSettled.value.summary],
              },
            },
            attemptsByModel: { 'particle:particle-1': pSettled.value.provider_attempts },
          });
          expect(built.receipt.category).toBe(INVENTORY_PROACTIVE_CATEGORY_COUNTED);
          expect(built.receipt.publishable).toBe(false);
          expect(validateReceipt(built.receipt)).toEqual([]);
          expect(built.byModel['particle:particle-1']!.provider_metadata.weight_versions).toEqual(['w-2026-12-test']);

          // Non-pilot run with fewer repeats or a model subset must NEVER emit publishable: true (p1/specialist-batched#1):
          const partialNonPilot = buildCountedConfirmationReceipt({
            models: ['particle:particle-1'],
            repeats: 1,
            seed: DEFAULT_CORPUS_SEED,
            corpusSha256: corpus.corpus_sha256,
            startedAt: new Date().toISOString(),
            pilot: false,
            concurrency: 2,
            preregistration: {
              preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG,
              preregistration_commit: 'a'.repeat(40),
              runner_commit: 'b'.repeat(40),
              worktree_clean_for_preregistration: true,
              on_origin: true,
              attested_at: new Date().toISOString(),
            },
            product: productIdentityFor(resolveGbrainUnderTest(null)),
            sessionsByModel: {
              'particle:particle-1': {
                arm0_cold_start: [pSettled.value.summary],
                arm1_proactive_tail: [pSettled.value.summary],
                arm2_proactive_prefix_mutating: [pSettled.value.summary],
              },
            },
            attemptsByModel: { 'particle:particle-1': pSettled.value.provider_attempts },
          });
          expect(partialNonPilot.receipt.publishable).toBe(false);

          // Duplicate infra-stop probe_id in workerErrors + session turn scan must appear once in receipt.errors (p1/specialist-batched#2):
          const errSession: SessionScoreSummary = {
            ...pSettled.value.summary,
            session_id: 'particle-1--arm0_cold_start-r1',
            turns: [{ ...pSettled.value.summary.turns[0]!, stop: 'error', error: 'provider 503' }],
          };
          const dedupErrBuilt = buildCountedConfirmationReceipt({
            models: ['particle:particle-1'],
            repeats: 1,
            seed: DEFAULT_CORPUS_SEED,
            corpusSha256: corpus.corpus_sha256,
            startedAt: new Date().toISOString(),
            pilot: true,
            concurrency: 1,
            preregistration: {
              preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG,
              preregistration_commit: 'a'.repeat(40),
              runner_commit: 'b'.repeat(40),
              worktree_clean_for_preregistration: true,
              on_origin: true,
              attested_at: new Date().toISOString(),
            },
            product: productIdentityFor(resolveGbrainUnderTest(null)),
            sessionsByModel: {
              'particle:particle-1': { arm0_cold_start: [errSession], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] },
            },
            attemptsByModel: { 'particle:particle-1': [] },
            workerErrors: [{ probe_id: 'particle-1--arm0_cold_start-r1/turn-1', origin: 'dependency', message: 'stop=error (provider 503)' }],
          });
          expect(dedupErrBuilt.receipt.errors.filter(e => e.probe_id === 'particle-1--arm0_cold_start-r1/turn-1').length).toBe(1);

          // Frozen build identity verification uses a frozen registry fixture (future-proof across gbrain pin bumps, p2/outside-voice#10) and rejects short SHAs (p2/specialist-batched#1):
          const regEntry = loadManifest(process.cwd()).find(e => e.id === INVENTORY_PROACTIVE_CATEGORY_COUNTED) as unknown as Record<string, string>;
          const attestedSha = /#([0-9a-f]{7,40})$/i.exec(regEntry.gbrain_pin!)![1]!;
          const frozenProduct = {
            ...productIdentityFor(resolveGbrainUnderTest(null)),
            version: regEntry.gbrain_version!,
            declared_sha: attestedSha,
            loaded_git_head: attestedSha,
            package_sha256: regEntry.gbrain_package_sha256!,
          };
          expect(assertCountedBuildMatchesRegistry(frozenProduct).gbrain_version).toBe(regEntry.gbrain_version);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, package_sha256: '0'.repeat(64) })).toThrow(/package_sha256 mismatch/);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, declared_sha: '1'.repeat(40) })).toThrow(/declared_sha mismatch/);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, loaded_git_head: '2'.repeat(40) })).toThrow(/loaded_git_head mismatch/);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, declared_sha: '8' })).toThrow(/malformed or too short/);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, loaded_git_head: '84' })).toThrow(/malformed or too short/);
          expect(() => assertCountedBuildMatchesRegistry({ ...frozenProduct, version: '0.60.999.0' })).toThrow(/version mismatch/);

          // Missing billing usage on a scored turn marks receipt error and unpublishable (p2/outside-voice#2):
          const zeroUsageSession: SessionScoreSummary = {
            ...pSettled.value.summary,
            usd: 0,
            usage: { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 },
            turns: pSettled.value.summary.turns.map(t => ({ ...t, usd: 0, usage: { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 } })),
          };
          const zeroUsageBuilt = buildCountedConfirmationReceipt({
            models: ['particle:particle-1'], repeats: 1, seed: DEFAULT_CORPUS_SEED, corpusSha256: corpus.corpus_sha256,
            startedAt: new Date().toISOString(), pilot: true, concurrency: 1,
            preregistration: { preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG, preregistration_commit: 'a'.repeat(40), runner_commit: 'b'.repeat(40), worktree_clean_for_preregistration: true, on_origin: true, attested_at: new Date().toISOString() },
            product: frozenProduct,
            sessionsByModel: { 'particle:particle-1': { arm0_cold_start: [pSettled.value.summary], arm1_proactive_tail: [zeroUsageSession], arm2_proactive_prefix_mutating: [pSettled.value.summary] } },
            attemptsByModel: { 'particle:particle-1': [] },
          });
          expect(zeroUsageBuilt.receipt.run_status).toBe('error');
          expect(zeroUsageBuilt.receipt.publishable).toBe(false);
          expect(zeroUsageBuilt.byModel['particle:particle-1']!.verdict.gates.all_billed_turns_have_usage).toBe(false);

          // Wrong seed or corpus digest is never publishable (p2/outside-voice#3), and duplicate recorded session_id fails no_duplicate_keys (p2/adversarial-native#3):
          const mkBilledSession = (id: string, arm: ArmId, repeat: number, model: string, usd: number, nonCached: number, hops: number, hop1Open: boolean, mutated = 0): SessionScoreSummary => ({
            ...pSettled.value.summary,
            session_id: id, arm, repeat, model,
            usd, non_cached_input: nonCached, prefix_sha256_mutated_steps: mutated,
            usage: { uncached_input: nonCached, cache_read: 1000, cache_write: 0, output: 300, total_input: nonCached + 1000 },
            turns: pSettled.value.summary.turns.map(t => ({
              ...t, usd: usd / 3,
              usage: { uncached_input: Math.floor(nonCached / 3), cache_read: 300, cache_write: 0, output: 100, total_input: Math.floor(nonCached / 3) + 300 },
              trace: { ...t.trace, tool_hops: hops, hop1_registry_open: hop1Open, opened_canonical_registry: true },
              steps: t.steps.map(st => ({ ...st, usd: usd / 6, usage: { uncached_input: 500, cache_read: 100, cache_write: 0, output: 50, total_input: 600 } })),
            })),
          });
          const makeFullModelSessions = (model: string, pass: boolean): Record<ArmId, SessionScoreSummary[]> => {
            const out: Record<ArmId, SessionScoreSummary[]> = { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] };
            for (let r = 1; r <= 10; r++) {
              out.arm0_cold_start.push(mkBilledSession(`${model}--arm0-r${r}`, 'arm0_cold_start', r, model, 0.60, 12_000, 4, false));
              out.arm1_proactive_tail.push(mkBilledSession(`${model}--arm1-r${r}`, 'arm1_proactive_tail', r, model, pass ? 0.30 : 0.95, pass ? 5_000 : 19_000, pass ? 2 : 5, pass));
              out.arm2_proactive_prefix_mutating.push(mkBilledSession(`${model}--arm2-r${r}`, 'arm2_proactive_prefix_mutating', r, model, 0.90, 17_000, 2, true, 3));
            }
            return out;
          };
          const fullMixedSessions: Record<string, Record<ArmId, SessionScoreSummary[]>> = {
            'anthropic:claude-opus-5-5': makeFullModelSessions('anthropic:claude-opus-5-5', true),
            'gemini:gemini-4-neon': makeFullModelSessions('gemini:gemini-4-neon', true),
            'particle:particle-1': makeFullModelSessions('particle:particle-1', false),
          };
          const preregStub = { preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG, preregistration_commit: 'a'.repeat(40), runner_commit: 'b'.repeat(40), worktree_clean_for_preregistration: true as const, on_origin: true as const, attested_at: new Date().toISOString() };
          // Mixed frontier-pass / particle-fail emits preregistered verdict 'partial' (p2/outside-voice#7):
          const cleanBudgetSummary = { actual_usd: 15, input_tokens: 100_000, output_tokens: 10_000, charged_reservations: 0 };
          const mixedBuilt = buildCountedConfirmationReceipt({
            models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
            startedAt: new Date().toISOString(), pilot: false, concurrency: 4, preregistration: preregStub, product: frozenProduct,
            sessionsByModel: fullMixedSessions, attemptsByModel: {}, budgetSummary: cleanBudgetSummary,
          });
          expect(mixedBuilt.receipt.run_status).toBe('completed');
          expect(mixedBuilt.receipt.verdict).toBe('partial');
          expect(mixedBuilt.receipt.publishable).toBe(true);
          expect(validateReceipt(mixedBuilt.receipt)).toEqual([]);

          // Non-preregistered seed or corpus digest is never publishable (p2/outside-voice#3):
          const wrongSeedBuilt = buildCountedConfirmationReceipt({
            models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: 1, corpusSha256: 'f'.repeat(64),
            startedAt: new Date().toISOString(), pilot: false, concurrency: 4, preregistration: preregStub, product: frozenProduct,
            sessionsByModel: fullMixedSessions, attemptsByModel: {},
          });
          expect(wrongSeedBuilt.receipt.publishable).toBe(false);

          // Duplicate recorded session_id fails no_duplicate_keys and marks unpublishable (p2/adversarial-native#3):
          const dupBuilt = buildCountedConfirmationReceipt({
            models: ['particle:particle-1'], repeats: 2, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
            startedAt: new Date().toISOString(), pilot: false, concurrency: 2, preregistration: preregStub, product: frozenProduct,
            sessionsByModel: {
              'particle:particle-1': {
                arm0_cold_start: [pSettled.value.summary, pSettled.value.summary],
                arm1_proactive_tail: [pSettled.value.summary, { ...pSettled.value.summary, session_id: 'unique-a1-r2', repeat: 2 }],
                arm2_proactive_prefix_mutating: [{ ...pSettled.value.summary, session_id: 'unique-a2-r1' }, { ...pSettled.value.summary, session_id: 'unique-a2-r2', repeat: 2 }],
              },
            },
            attemptsByModel: {},
          });
          expect(dupBuilt.byModel['particle:particle-1']!.verdict.gates.no_duplicate_keys).toBe(false);
          expect(dupBuilt.receipt.run_status).toBe('error');
          expect(dupBuilt.receipt.publishable).toBe(false);

          // Counted mode throwOnArm1PrefixMutation: false records observed warm prefix mutation without throwing harness_error (p2/outside-voice#6, p2/adversarial-native#1):
          const mutatedRun = await runInventorySession({
            handle: handle!, corpus, armId: 'arm1_proactive_tail', model: 'particle:particle-1', repeat: 1,
            sessionId: 'particle-1--arm1-mutated-counted', fetchImpl: mkCompatFetch('particle'),
            plantArm1SystemMutation: true, throwOnArm1PrefixMutation: false,
          });
          expect(mutatedRun.summary.turns).toHaveLength(3);
          expect(mutatedRun.summary.prefix_sha256_mutated_steps).toBeGreaterThan(0);
        }
      });
      expect(process.env.GBRAIN_HOME).toBe(prevHomeBefore);
    } finally {
      rmSync(rawDir, { recursive: true, force: true });
    }

    // 5. Endpoint metering guard, pilot receipt enforcement, and counted-confirmation launch guards (p2/outside-voice#1,#3,#4):
    expect(() => assertDirectMeteredEndpoints(['particle:particle-1'], { PARTICLE_BASE_URL: 'http://127.0.0.1:9999/v1' })).toThrow(/Refusing unmetered\/loopback/);
    expect(() => assertDirectMeteredEndpoints(['gemini:gemini-4-neon'], { GEMINI_OPENAI_BASE_URL: 'http://localhost:8080/v1' })).toThrow(/Refusing unmetered\/loopback/);
    expect(() => assertDirectMeteredEndpoints(['anthropic:claude-opus-5-5'], { ANTHROPIC_BASE_URL: 'http://example.com' })).toThrow(/Refusing unmetered\/loopback/);
    expect(() => assertDirectMeteredEndpoints([...INVENTORY_PROACTIVE_FRONTIER_ROSTER], {})).not.toThrow();

    const nonEmptyDir = mkdtempSync(join(tmpdir(), 'invp-counted-nonempty-'));
    writeFileSync(join(nonEmptyDir, 'existing.txt'), 'occupied');
    const badPilotPath = join(nonEmptyDir, 'bad-pilot.json');
    writeFileSync(badPilotPath, JSON.stringify({ not: 'a-receipt' }));
    const guardFetch = installDeadFetch('counted-guards');
    try {
      await expect(runCountedConfirmation({ argv: ['--paid'], outputDir: nonEmptyDir })).rejects.toThrow(/non-empty/);
      const freshDir = join(nonEmptyDir, 'fresh');
      await expect(runCountedConfirmation({ argv: ['--paid', '--budget-usd', '10'], outputDir: freshDir })).rejects.toThrow(/Refusing --budget-usd/);
      await expect(runCountedConfirmation({ argv: ['--paid'], outputDir: freshDir, seed: 1 })).rejects.toThrow(/non-preregistered seed/);
      await expect(runCountedConfirmation({ argv: ['--paid'], outputDir: freshDir, pilot: true, repeats: 10 })).rejects.toThrow(/Refusing --pilot with --repeats 10/);
      await expect(runCountedConfirmation({ argv: ['--paid'], outputDir: freshDir, pilot: false, repeats: 3 })).rejects.toThrow(/Refusing counted-confirmation with --repeats 3/);
      await expect(runCountedConfirmation({ argv: ['--paid'], outputDir: freshDir, models: ['openai:gpt-6.2-sol'] })).rejects.toThrow(/outside the preregistered frontier roster/);
      await expect(runCountedConfirmation({ argv: [], outputDir: freshDir })).rejects.toThrow();
      expect(() => verifyPilotReceiptForCounted('', { models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: '0.60.833.0', corpusSha256: PINNED_DEFAULT_CORPUS_SHA256 })).toThrow(/requires --pilot-receipt/);
      expect(() => verifyPilotReceiptForCounted(badPilotPath, { models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: '0.60.833.0', corpusSha256: PINNED_DEFAULT_CORPUS_SHA256 })).toThrow(/Invalid pilot receipt/);
      expect(guardFetch.count()).toBe(0);
    } finally {
      guardFetch.restore();
      rmSync(nonEmptyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('PR 2 pre-paid hardening: Ex 14 items (retried reservation refusal, pilot mutation/cap/SHA binding, error scrub, per-turn missing-usage stop, catalog command) + Pass-3 notes (partial/pooled edge, IPv4-mapped IPv6, Particle window, public counted receipt)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'invp-ex14-'));
    try {
      // 1. Ex 14 #6: registry catalog command includes dedicated --pilot, --pilot-receipt, and --paid-window:
      const cat = registryEntry(INVENTORY_PROACTIVE_CATEGORY_COUNTED);
      expect(cat?.run.kind).toBe('listed');
      if (cat?.run.kind === 'listed') {
        expect(cat.run.command).toContain('--pilot ');
        expect(cat.run.command).toContain('--counted-budget-usd');
        expect(cat.run.command).toContain('--pilot-receipt');
        expect(cat.run.command).toContain('--paid-window');
      }

      // 2. Pass-3 IPv4-mapped IPv6 and subdomain loopback checks:
      for (const badUrl of [
        'https://[::ffff:127.0.0.1]/v1',
        'https://[::ffff:127.255.0.1]/v1',
        'https://[::ffff:0.0.0.0]/v1',
        'https://[::]/v1',
        'https://sub.localhost/v1',
      ]) {
        expect(() => assertDirectMeteredEndpoints(['particle:particle-1'], { PARTICLE_BASE_URL: badUrl })).toThrow(/Refusing unmetered\/loopback/);
      }

      // 3. Ex 14 #4: scrubAttemptError scrubs joined synthetic tokens, query-string keys, and local paths:
      const synthBearer = ['Bear', 'er ', 'tok', '_live_abcdef123456'].join('');
      const synthAuthHeader = ['Author', 'ization: ', synthBearer].join('');
      const synthSk = ['sk', '-ant-', 'test0123456789abcdef'].join('');
      const synthQuery = ['https://generativelanguage.googleapis.com/v1?k', 'ey=AIzaSySyntheticTestKey999&alt=json'].join('');
      // HTTP error bodies collapse to allowlisted status class:
      const scrubbedHttp = scrubAttemptError(`500: ${synthAuthHeader} ${synthSk} ${synthQuery}`);
      expect(scrubbedHttp).toBe('http=500 provider_error (raw provider body omitted)');
      // Non-HTTP strings still scrub Authorization: Bearer <token>, sk-..., query secrets, and local paths:
      const scrubbedOther = scrubAttemptError(`harness rejected ${synthAuthHeader} ${synthSk} ${synthQuery} at /home/user/.capy/secret.txt`);
      expect(scrubbedOther).not.toContain('abcdef123456');
      expect(scrubbedOther).not.toContain('test0123456789abcdef');
      expect(scrubbedOther).not.toContain('AIzaSySyntheticTestKey999');
      expect(scrubbedOther).not.toContain('/home/user/');
      expect(scrubbedOther).toContain('<redacted>');

      // Also verify onAttempt writes scrubbed error to raw-sessions.jsonl and abortOnMissingUsage stops after Turn 1:
      const rawScrubPath = join(tmp, 'raw-scrub.jsonl');
      let errCalls = 0;
      await withMockProviderEnv(['PARTICLE_API_KEY'], async () => {
        const errRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'particle:particle-1', repeat: 1,
          sessionId: 'ptcl-scrub-test', rawOutputPath: rawScrubPath, abortOnInfraStop: true,
          fetchImpl: (async () => {
            errCalls++;
            return new Response(`bad request ${synthAuthHeader} ${synthSk}`, { status: 400, headers: { 'content-type': 'text/plain' } });
          }) as unknown as typeof fetch,
        });
        expect(errCalls).toBe(1);
        expect(errRes.summary.turns).toHaveLength(1);
        expect(errRes.summary.turns[0]!.error).toBe('http=400 provider_error (raw provider body omitted)');
        const rawText = readFileSync(rawScrubPath, 'utf8');
        expect(rawText).not.toContain('abcdef123456');
        expect(rawText).not.toContain('test0123456789abcdef');

        // Ex 14 #5: abortOnMissingUsage halts session after Turn 1 when provider returns zero usage:
        let zeroUsageSteps = 0;
        const zeroRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'particle:particle-1', repeat: 1,
          sessionId: 'ptcl-zero-usage-stop', abortOnMissingUsage: true,
          fetchImpl: (async () => {
            zeroUsageSteps++;
            return new Response(JSON.stringify({
              model: 'particle-ai/particle-1',
              choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `c_${zeroUsageSteps}`, type: 'function', function: { name: 'submit_answer', arguments: JSON.stringify({ ids: [], count: 0, sources: [] }) } }] } }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }) as unknown as typeof fetch,
        });
        expect(zeroUsageSteps).toBe(1);
        expect(zeroRes.summary.turns).toHaveLength(1);
      });

      // Build synthetic billed sessions for receipt/verdict/pilot/redaction tests:
      const regEntry = loadManifest(process.cwd()).find(e => e.id === INVENTORY_PROACTIVE_CATEGORY_COUNTED) as unknown as Record<string, string>;
      const attestedSha = /#([0-9a-f]{7,40})$/i.exec(regEntry.gbrain_pin!)![1]!;
      const frozenProduct = {
        ...productIdentityFor(resolveGbrainUnderTest(null)),
        version: regEntry.gbrain_version!,
        declared_sha: attestedSha,
        loaded_git_head: attestedSha,
        package_sha256: regEntry.gbrain_package_sha256!,
      };
      const preregStub = { preregistration: INVENTORY_PROACTIVE_COUNTED_PREREG, preregistration_commit: 'a'.repeat(40), runner_commit: 'b'.repeat(40), worktree_clean_for_preregistration: true as const, on_origin: true as const, attested_at: new Date().toISOString() };
      const mkTurn = (idx: 1 | 2 | 3, usd: number, nonCached: number, hops: number, hop1Open: boolean, exact = true): ScoredTurnRecord => ({
        turn_index: idx,
        turn_id: idx === 1 ? 'active_inventory' : idx === 2 ? 'audit_and_supersession' : 'recent_arrivals',
        registry_slug: corpus.turns[idx - 1]!.registry_slug,
        stop: 'submitted',
        answer: { submitted: true, exact_match: exact, precision: exact ? 1 : 0, recall: exact ? 1 : 0, f1: exact ? 1 : 0, count_match: idx === 1 ? exact : null, missing_ids: [], extra_ids: [], wrong_pairings: [] },
        trace: { opened_canonical_registry: true, hop1_registry_open: hop1Open, tool_hops: hops, search_calls: 0, list_find_calls: 0, item_page_reads: 0, pointer_delivered: true, pointer_followed: true },
        usage: { uncached_input: nonCached, cache_read: 400, cache_write: 0, output: 100, total_input: nonCached + 400 },
        usd,
        steps: [
          { step: 0, provider: 'anthropic', prefix_sha256: 'p0', tools_sha256: 't0', system_sha256: 's0', usage: { uncached_input: nonCached, cache_read: 0, cache_write: 0, output: 50, total_input: nonCached }, usd: usd / 2 },
          { step: 1, provider: 'anthropic', prefix_sha256: 'p0', tools_sha256: 't0', system_sha256: 's0', usage: { uncached_input: 0, cache_read: 400, cache_write: 0, output: 50, total_input: 400 }, usd: usd / 2 },
        ],
      });
      const mkSess = (model: string, arm: ArmId, repeat: number, usd: number, nonCached: number, hops: number, hop1Open: boolean, mutated = 0, exact = true): SessionScoreSummary => {
        const turns = ([1, 2, 3] as const).map(i => mkTurn(i, usd / 3, Math.floor(nonCached / 3), hops, hop1Open, exact));
        const base = summarizeSession({ session_id: `${model}--${arm}-r${repeat}`, arm, repeat, model, turns });
        return { ...base, prefix_sha256_mutated_steps: mutated, warm_steps: 5 };
      };
      const mkModelGrid = (model: string, repeats: number, arm1Mutated = 0, a0Usd = 0.60, a1Usd = 0.30, a2Usd = 0.90): Record<ArmId, SessionScoreSummary[]> => {
        const out: Record<ArmId, SessionScoreSummary[]> = { arm0_cold_start: [], arm1_proactive_tail: [], arm2_proactive_prefix_mutating: [] };
        for (let r = 1; r <= repeats; r++) {
          out.arm0_cold_start.push(mkSess(model, 'arm0_cold_start', r, a0Usd, 12_000, 4, false));
          out.arm1_proactive_tail.push(mkSess(model, 'arm1_proactive_tail', r, a1Usd, 5_000, 2, true, arm1Mutated));
          out.arm2_proactive_prefix_mutating.push(mkSess(model, 'arm2_proactive_prefix_mutating', r, a2Usd, 17_000, 2, true, 3));
        }
        return out;
      };
      const allPassSessions: Record<string, Record<ArmId, SessionScoreSummary[]>> = {
        'anthropic:claude-opus-5-5': mkModelGrid('anthropic:claude-opus-5-5', 10),
        'gemini:gemini-4-neon': mkModelGrid('gemini:gemini-4-neon', 10),
        'particle:particle-1': mkModelGrid('particle:particle-1', 10),
      };

      // 4. Ex 14 #1: unreconciled retried reservation refuses counted cost verdict:
      const retriedBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: false, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: allPassSessions, attemptsByModel: {},
        budgetSummary: { actual_usd: 25, input_tokens: 1000, output_tokens: 500, charged_reservations: 1 },
      });
      expect(retriedBuilt.receipt.run_status).toBe('error');
      expect(retriedBuilt.receipt.publishable).toBe(false);
      expect(retriedBuilt.pooledVerdict.gates.no_unreconciled_reservations).toBe(false);
      expect(retriedBuilt.pooledVerdict.gates.arm1_lower_usd_per_session).toBe(false);
      expect(retriedBuilt.pooledVerdict.gates.arm1_lower_usd_per_exact).toBe(false);
      expect(retriedBuilt.byModel['anthropic:claude-opus-5-5']!.verdict.gates.no_unreconciled_reservations).toBe(false);

      // 5. Pass-3 #7a: any Arm 1 warm prefix mutation forces NO-GO ('fail'), and all-models-pass + pooled-fail emits explicit 'partial':
      const reconciledBudget = { actual_usd: 25, input_tokens: 100_000, output_tokens: 10_000, charged_reservations: 0 };
      const rosterAttempts = Object.fromEntries(INVENTORY_PROACTIVE_FRONTIER_ROSTER.map(m => [m, [{
        status: 'ok' as const, ms: 50, request: null, response_model: m,
        meta: { weight_version: null, service_tier: null, system_fingerprint: null, metadata: null, non_default_tier: false, truncated: false },
      }]]));
      const mutatedOneModel = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: false, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: { ...allPassSessions, 'particle:particle-1': mkModelGrid('particle:particle-1', 10, 1) },
        attemptsByModel: rosterAttempts, budgetSummary: reconciledBudget,
      });
      expect(mutatedOneModel.receipt.verdict).toBe('fail');
      expect((mutatedOneModel.receipt.data as Record<string, unknown>).verdict_basis).toBe('nogo_arm1_prefix_mutation');

      // Simpson's paradox case: every model individually passes, yet pooled usd_per_exact fails:
      const simpsonSessions: Record<string, Record<ArmId, SessionScoreSummary[]>> = {
        'anthropic:claude-opus-5-5': {
          arm0_cold_start: Array.from({ length: 10 }, (_, i) => mkSess('anthropic:claude-opus-5-5', 'arm0_cold_start', i + 1, 2.00, 12_000, 4, false, 0, true)),
          arm1_proactive_tail: Array.from({ length: 10 }, (_, i) => mkSess('anthropic:claude-opus-5-5', 'arm1_proactive_tail', i + 1, 1.95, 5_000, 2, true, 0, true)),
          arm2_proactive_prefix_mutating: Array.from({ length: 10 }, (_, i) => mkSess('anthropic:claude-opus-5-5', 'arm2_proactive_prefix_mutating', i + 1, 3.00, 17_000, 2, true, 3, true)),
        },
        'gemini:gemini-4-neon': {
          arm0_cold_start: Array.from({ length: 10 }, (_, i) => mkSess('gemini:gemini-4-neon', 'arm0_cold_start', i + 1, 0.20, 12_000, 4, false, 0, true)),
          arm1_proactive_tail: Array.from({ length: 10 }, (_, i) => mkSess('gemini:gemini-4-neon', 'arm1_proactive_tail', i + 1, 0.10, 5_000, 2, true, 0, true)),
          arm2_proactive_prefix_mutating: Array.from({ length: 10 }, (_, i) => mkSess('gemini:gemini-4-neon', 'arm2_proactive_prefix_mutating', i + 1, 0.30, 17_000, 2, true, 3, true)),
        },
        'particle:particle-1': {
          arm0_cold_start: Array.from({ length: 10 }, (_, i) => mkSess('particle:particle-1', 'arm0_cold_start', i + 1, 0.10, 12_000, 4, false, 0, true)),
          arm1_proactive_tail: Array.from({ length: 10 }, (_, i) => mkSess('particle:particle-1', 'arm1_proactive_tail', i + 1, 0.08, 5_000, 2, true, 0, i < 9)), // 90% vs 100% fails >5pp? Wait: 27/30=90%, make 29/30=96.7%!
          arm2_proactive_prefix_mutating: Array.from({ length: 10 }, (_, i) => mkSess('particle:particle-1', 'arm2_proactive_prefix_mutating', i + 1, 0.15, 17_000, 2, true, 3, true)),
        },
      };
      // Set only 1 turn false in particle arm1 (29/30 = 96.7%, within 5pp margin) and make opus arm1=1.99 vs arm0=2.00 so pooled usd/exact (2.17/89 = 0.02438) > arm0 (2.30/90? Make arm1=1.995 and opus arm0=2.00, neon arm0=0.02, arm1=0.019, particle arm0=0.02, arm1=0.018):
      simpsonSessions['anthropic:claude-opus-5-5']!.arm1_proactive_tail = Array.from({ length: 10 }, (_, i) => mkSess('anthropic:claude-opus-5-5', 'arm1_proactive_tail', i + 1, 1.995, 5_000, 2, true, 0, true));
      simpsonSessions['gemini:gemini-4-neon']!.arm0_cold_start = Array.from({ length: 10 }, (_, i) => mkSess('gemini:gemini-4-neon', 'arm0_cold_start', i + 1, 0.02, 12_000, 4, false, 0, true));
      simpsonSessions['gemini:gemini-4-neon']!.arm1_proactive_tail = Array.from({ length: 10 }, (_, i) => mkSess('gemini:gemini-4-neon', 'arm1_proactive_tail', i + 1, 0.019, 5_000, 2, true, 0, true));
      simpsonSessions['particle:particle-1']!.arm0_cold_start = Array.from({ length: 10 }, (_, i) => mkSess('particle:particle-1', 'arm0_cold_start', i + 1, 0.02, 12_000, 4, false, 0, true));
      simpsonSessions['particle:particle-1']!.arm1_proactive_tail = Array.from({ length: 10 }, (_, i) => {
        const s = mkSess('particle:particle-1', 'arm1_proactive_tail', i + 1, 0.018, 5_000, 2, true, 0, true);
        if (i === 0) {
          const turns = s.turns.map((t, ti) => ti === 0 ? { ...t, answer: { ...t.answer, exact_match: false } } : t);
          return { ...summarizeSession({ session_id: s.session_id, arm: s.arm, repeat: s.repeat, model: s.model, turns }), warm_steps: 5 };
        }
        return s;
      });
      const simpsonBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: false, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: simpsonSessions, attemptsByModel: rosterAttempts, budgetSummary: reconciledBudget,
      });
      expect(simpsonBuilt.byModel['anthropic:claude-opus-5-5']!.verdict.passed).toBe(true);
      expect(simpsonBuilt.byModel['gemini:gemini-4-neon']!.verdict.passed).toBe(true);
      expect(simpsonBuilt.byModel['particle:particle-1']!.verdict.passed).toBe(true);
      expect(simpsonBuilt.pooledVerdict.passed).toBe(false);
      expect(simpsonBuilt.receipt.verdict).toBe('partial');
      expect((simpsonBuilt.receipt.data as Record<string, unknown>).verdict_basis).toBe('partial_all_models_pooled_failed');
      expect((simpsonBuilt.receipt.data as Record<string, unknown>).every_model_passed).toBe(true);
      expect((simpsonBuilt.receipt.data as Record<string, unknown>).pooled_passed).toBe(false);

      // 6. Ex 14 #2, #3 + Pass-3 #7d: verifyPilotReceiptForCounted checks mutations, declared_sha/package_sha256, dedicated budget_run_id, and <=10% cap:
      const pilotSessions: Record<string, Record<ArmId, SessionScoreSummary[]>> = {
        'anthropic:claude-opus-5-5': mkModelGrid('anthropic:claude-opus-5-5', 1),
        'gemini:gemini-4-neon': mkModelGrid('gemini:gemini-4-neon', 1),
        'particle:particle-1': mkModelGrid('particle:particle-1', 1),
      };
      const pilotSourceTree: SourceTreeIdentity = {
        sha256: '7'.repeat(64),
        scheme: 'git-index-blob-v1',
        files: 120,
        git_head: '8'.repeat(40),
        dirty: false,
      };
      const goodPilotBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 1, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: true, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: pilotSessions, attemptsByModel: rosterAttempts, sourceTree: pilotSourceTree,
        budgetSummary: { actual_usd: 4.1, input_tokens: 10_000, output_tokens: 1_000, charged_reservations: 0 },
        budgetRunId: 'pilot-run-1', budgetUsd: 10, paidWindow: 'INV-PILOT',
      });
      const goodPilotPath = join(tmp, 'pilot-good.json');
      writeFileSync(goodPilotPath, JSON.stringify(goodPilotBuilt.receipt));
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).not.toThrow();
      // Reusing counted ledger run fails:
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'pilot-run-1', countedBudgetUsd: 100,
      })).toThrow(/reused counted ledger run/);
      // Exceeding 10% pilot budget ceiling fails ($10 > 10% of $50 = $5):
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 50,
      })).toThrow(/exceeds allowed pilot ceiling/);
      // Exceeding absolute $50 PILOT_MAX_BUDGET_USD fails even when 10% of counted cap is larger ($60 > min($50, $100)):
      const overAbsPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      overAbsPilot.resolved_config.budget_usd = 60;
      const overAbsPilotPath = join(tmp, 'pilot-over-50.json');
      writeFileSync(overAbsPilotPath, JSON.stringify(overAbsPilot));
      expect(() => verifyPilotReceiptForCounted(overAbsPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 1000,
      })).toThrow(/exceeds allowed pilot ceiling/);
      // Missing charged_reservations or no_unreconciled_reservations fails closed:
      const missingResPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      delete missingResPilot.data.charged_reservations;
      const missingResPath = join(tmp, 'pilot-missing-res.json');
      writeFileSync(missingResPath, JSON.stringify(missingResPilot));
      expect(() => verifyPilotReceiptForCounted(missingResPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/missing or non-zero charged_reservations/);
      const missingGatePilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      delete missingGatePilot.data.by_model['particle:particle-1'].verdict.gates.no_unreconciled_reservations;
      const missingGatePath = join(tmp, 'pilot-missing-gate.json');
      writeFileSync(missingGatePath, JSON.stringify(missingGatePilot));
      expect(() => verifyPilotReceiptForCounted(missingGatePath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/missing or failed no_unreconciled_reservations/);
      // Partially billed two-step turn (step 0 missing output usage while turn totals stay positive) fails isMissingBillingUsage:
      const partialTurn = mkTurn(1, 0.02, 1000, 1, true, true);
      partialTurn.steps[0]!.usage = { uncached_input: 500, cache_read: 0, cache_write: 0, output: 0, total_input: 500 };
      partialTurn.steps[1]!.usage = { uncached_input: 500, cache_read: 400, cache_write: 0, output: 100, total_input: 900 };
      expect(isMissingBillingUsage(partialTurn)).toBe(true);
      // Pilot receipt with legacy stored all_billed_turns_have_usage=true but a partial-step turn fails verifyPilotReceiptForCounted:
      const partialStepPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      partialStepPilot.data.by_model['particle:particle-1'].sessions.arm1_proactive_tail[0].turns[0].steps[0].usage.output = 0;
      const partialStepPilotPath = join(tmp, 'pilot-partial-step.json');
      writeFileSync(partialStepPilotPath, JSON.stringify(partialStepPilot));
      expect(() => verifyPilotReceiptForCounted(partialStepPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/incomplete per-step billed usage/);
      // Pilot receipt with missing/null cost.usd fails verifyPilotReceiptForCounted:
      const nullCostPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      nullCostPilot.cost = null;
      const nullCostPilotPath = join(tmp, 'pilot-null-cost.json');
      writeFileSync(nullCostPilotPath, JSON.stringify(nullCostPilot));
      expect(() => verifyPilotReceiptForCounted(nullCostPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/missing finite positive cost.usd/);
      // Malformed provider URL parse error must not echo raw env value:
      const synthBadMarker = ['bad', 'token', 'value999'].join('_');
      const malformedUrl = ['https://', 'proxy_user:', synthBadMarker, '@bad host:notaport'].join('');
      let malformedErr = '';
      try { assertDirectMeteredEndpoints(['particle:particle-1'], { PARTICLE_BASE_URL: malformedUrl }); } catch (e) { malformedErr = (e as Error).message; }
      expect(malformedErr).toContain('Refusing invalid PARTICLE_BASE_URL URL');
      expect(malformedErr).not.toContain(synthBadMarker);
      // Wrong declared_sha or package_sha256 fails:
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: 'deadbeef1234', packageSha256: regEntry.gbrain_package_sha256!,
      })).toThrow(/declared_sha mismatch/);
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: '0'.repeat(64),
      })).toThrow(/package_sha256 mismatch/);
      // Arm 1 warm prefix mutation in pilot fails:
      const mutatedPilotBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 1, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: true, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: { ...pilotSessions, 'gemini:gemini-4-neon': mkModelGrid('gemini:gemini-4-neon', 1, 1) },
        attemptsByModel: rosterAttempts, sourceTree: pilotSourceTree,
        budgetSummary: { actual_usd: 4.1, input_tokens: 10_000, output_tokens: 1_000, charged_reservations: 0 },
        budgetRunId: 'pilot-run-2', budgetUsd: 10,
      });
      const mutatedPilotPath = join(tmp, 'pilot-mutated.json');
      writeFileSync(mutatedPilotPath, JSON.stringify(mutatedPilotBuilt.receipt));
      expect(() => verifyPilotReceiptForCounted(mutatedPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/Arm 1 warm prefix mutation/);
      // Missing/undefined Arm 1 counters in pilot fail closed (never silently pass undefined <= 0 / > 0):
      const missingCountersPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      delete missingCountersPilot.data.by_model['particle:particle-1'].arms.arm1_proactive_tail.warm_steps;
      delete missingCountersPilot.data.by_model['particle:particle-1'].arms.arm1_proactive_tail.prefix_sha256_mutated_steps;
      const missingCountersPath = join(tmp, 'pilot-missing-counters.json');
      writeFileSync(missingCountersPath, JSON.stringify(missingCountersPilot));
      expect(() => verifyPilotReceiptForCounted(missingCountersPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/invalid or zero Arm 1 warm_steps/);

      // 7. Pass-3 #7c + Ex 14 #3: Particle requires --paid-window / --window-cap-usd and pilot requires --counted-budget-usd and rejects non-fresh or >10% ledger run:
      const ledgerPath = join(tmp, 'ledger.sqlite');
      const overRun = BudgetRun.open({ runner: 'test-pilot', budgetUsd: 12, ledgerPath, programCapUsd: 100 });
      const freshRun = BudgetRun.open({ runner: 'test-pilot-small', budgetUsd: 10, ledgerPath });
      const usedRun = BudgetRun.open({ runner: 'test-pilot-used', budgetUsd: 10, ledgerPath });
      const resId = usedRun.reserve(0.01, 'prior-work');
      usedRun.settle(resId, { usd: 0.01 });
      const guardFetch = installDeadFetch('ex14-window-guards');
      try {
        // Stage-0 refuses loopback/unmetered provider endpoint before any preflight or paid call:
        const savedPtclUrl = process.env.PARTICLE_BASE_URL;
        process.env.PARTICLE_BASE_URL = 'http://127.0.0.1:9999/v1';
        try {
          await expect(runStage0Smoke({
            argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', freshRun.runId, '--paid-window', 'INV-S0', '--window-cap-usd', '100'],
            outputDir: join(tmp, 'out-stage0-loopback'),
            model: 'particle:particle-1',
          })).rejects.toThrow(/Refusing unmetered\/loopback/);
          expect(guardFetch.count()).toBe(0);
        } finally {
          if (savedPtclUrl === undefined) delete process.env.PARTICLE_BASE_URL; else process.env.PARTICLE_BASE_URL = savedPtclUrl;
        }
        await expect(runCountedConfirmation({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', freshRun.runId, '--counted-budget-usd', '100'],
          outputDir: join(tmp, 'out-no-window'), pilot: true,
        })).rejects.toThrow(/--paid-window/);
        await expect(runCountedConfirmation({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', freshRun.runId, '--counted-budget-usd', '100', '--paid-window', 'INV-P1', '--window-cap-usd', '10'],
          outputDir: join(tmp, 'out-cap-exceeded'), pilot: true,
        })).rejects.toThrow(/above paid window/);
        await expect(runCountedConfirmation({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', freshRun.runId, '--paid-window', 'INV-P1', '--window-cap-usd', '100'],
          outputDir: join(tmp, 'out-missing-counted-budget'), pilot: true,
        })).rejects.toThrow(/--counted-budget-usd/);
        await expect(runCountedConfirmation({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', usedRun.runId, '--counted-budget-usd', '100', '--paid-window', 'INV-P1', '--window-cap-usd', '100'],
          outputDir: join(tmp, 'out-used-pilot'), pilot: true,
        })).rejects.toThrow(/existing committed spend/);
        await expect(runCountedConfirmation({
          argv: ['--paid', '--budget-ledger', ledgerPath, '--budget-run-id', overRun.runId, '--counted-budget-usd', '100', '--paid-window', 'INV-P1', '--window-cap-usd', '100'],
          outputDir: join(tmp, 'out-over-pilot'), pilot: true,
        })).rejects.toThrow(/exceeds pilot <=10% ceiling/);
        expect(guardFetch.count()).toBe(0);
      } finally {
        guardFetch.restore();
        closeLedgers();
      }

      // 8. Pass-3 #7e: buildPublicCountedReceipt & writePublicCountedReceipt strip all dollar/cap/window/ledger fields:
      const cleanBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: false, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: allPassSessions,
        attemptsByModel: { 'particle:particle-1': [{ status: 'ok', ms: 100, request: null, response_model: 'particle-ai/particle-1', meta: { weight_version: 'wv-1', service_tier: null, system_fingerprint: null, metadata: null, non_default_tier: false, truncated: false } }] },
        budgetRunId: 'counted-run-99', budgetUsd: 100, paidWindow: 'INV-COUNTED-1', rawSessionsFile: 'raw-sessions.jsonl',
        budgetSummary: { actual_usd: 42.15, input_tokens: 100_000, output_tokens: 10_000, charged_reservations: 0 },
      });
      const privPath = join(tmp, 'counted-private.json');
      const pubPath = join(tmp, 'counted-public.json');
      writeFileSync(privPath, JSON.stringify(cleanBuilt.receipt));
      const runnerCommit = cleanBuilt.receipt.execution?.source_tree?.git_head ?? 'c'.repeat(40);
      const written = writePublicCountedReceipt(privPath, pubPath, { runnerCommit });
      const pubText = readFileSync(pubPath, 'utf8');
      expect(written.publicReceipt.publishable).toBe(true);
      expect(written.publicReceipt.verdict).toBe('pass');
      expect(written.publicReceipt.cost).toBeNull();
      expect(validateStoredReceipt(written.publicReceipt)).toEqual([]);
      expect(pubText).not.toMatch(/\$\s?\d/);
      expect(pubText).not.toContain('total_usd');
      expect(pubText).not.toContain('mean_usd_per_session');
      expect(pubText).not.toContain('budget_usd');
      expect(pubText).not.toContain('budget_run_id');
      expect(pubText).not.toContain('paid_window');
      expect(pubText).not.toContain('raw_sessions_file');
      expect(pubText).toContain('wv-1');
      expect(pubText).toContain(written.rawReceiptSha256);
      // Refuses overwriting existing output or aliasing private input:
      expect(() => writePublicCountedReceipt(privPath, privPath, { runnerCommit })).toThrow(/over private input/);
      expect(() => writePublicCountedReceipt(privPath, pubPath, { runnerCommit })).toThrow(/Refusing to overwrite/);

      // 9. Prior-turn get_page on a future turn's canonical registry allows legitimate gbrain prior-context suppression on that later turn without throwing harness_error:
      const earlyOpenRes = await runInventorySession({
        handle: handle!, corpus, armId: 'arm2_proactive_prefix_mutating', model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeat: 1,
        sessionId: 'early-open-suppression-ok',
        scriptedByTurn: (turn) => (history) => {
          if (turn.index === 1) {
            if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
            if (history.length === 1) return { name: 'get_page', args: { slug: corpus.turns[1]!.registry_slug } };
            return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
          }
          if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
          return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
        },
      });
      expect(earlyOpenRes.summary.session_all3_pass).toBe(true);
      expect(earlyOpenRes.summary.turns[1]!.trace.pointer_delivered).toBe(false);

      // 10. GST-6253 #1 (programCapMaxUsd): paidRunBudgetOptions binds paid-window cap into startPaidRun so BudgetRun.reserve enforces it in-transaction even if the SQLite ledger cap is raised mid-run:
      const capLedgerPath = join(tmp, 'window-cap-in-tx.sqlite');
      try {
        const capRun = BudgetRun.open({ runner: 'test-window-cap', budgetUsd: 5, ledgerPath: capLedgerPath, programCapUsd: 10 });
        const bOpts = budgetOptionsFrom(['--budget-ledger', capLedgerPath, '--budget-run-id', capRun.runId]);
        const bound = paidRunBudgetOptions(bOpts, 10);
        expect(bound.programCapMaxUsd).toBe(10);
        const boundTighter = paidRunBudgetOptions({ ...bOpts, programCapMaxUsd: 15 }, 10);
        expect(boundTighter.programCapMaxUsd).toBe(10);
        const boundExisting = paidRunBudgetOptions({ ...bOpts, programCapMaxUsd: 8 }, 10);
        expect(boundExisting.programCapMaxUsd).toBe(8);
        const started = startPaidRun(INVENTORY_PROACTIVE_CATEGORY_COUNTED, bound);
        try {
          setProgramCap({ ledgerPath: capLedgerPath, programCapUsd: 250, reason: 'mid-run cap raise' });
          expect(() => started.run.reserve(0.01, 'after-mid-run-cap-raise')).toThrow(BudgetExceededError);
        } finally {
          started.run.close({ finish: false });
          started.guard.uninstall();
        }
        capRun.close({ finish: false });

        // Also verify runBudgetMaxUsd refuses mid-run setRunBudget raises past the pilot/Stage-0 ceiling in-transaction:
        const sharedLedgerPath = join(tmp, 'shared-window-run-cap.sqlite');
        const pilotRun = BudgetRun.open({ runner: 'test-pilot-cap', budgetUsd: 10, ledgerPath: sharedLedgerPath, programCapUsd: 100 });
        const pilotBOpts = budgetOptionsFrom(['--budget-ledger', sharedLedgerPath, '--budget-run-id', pilotRun.runId]);
        const pilotStarted = startPaidRun(INVENTORY_PROACTIVE_CATEGORY_COUNTED, paidRunBudgetOptions(pilotBOpts, 100, 10));
        try {
          setRunBudget({ ledgerPath: sharedLedgerPath, runId: pilotRun.runId, budgetUsd: 80 });
          expect(() => pilotStarted.run.reserve(0.01, 'after-mid-run-run-budget-raise')).toThrow(BudgetExceededError);
        } finally {
          pilotStarted.run.close({ finish: false });
          pilotStarted.guard.uninstall();
        }
        pilotRun.close({ finish: false });
      } finally {
        closeLedgers();
      }

      // 11. GST-6253 #2 (security): scrubAttemptError & workerErrors strip (HTTP 402), answered HTTP NNN, and Body: payloads before private scratch logs:
      const synthBodySecret = ['secret', '_echo_', '987654321'].join('');
      const ptcl402 = new ParticleCreditExhausted(`raw echo ${synthBodySecret} ${synthBearer}`, 'particle');
      const gem402 = new ParticleCreditExhausted(`raw echo ${synthBodySecret} ${synthSk}`, 'gemini');
      expect(scrubAttemptError(ptcl402.message)).toBe('http=402 budget_refusal (raw provider body omitted)');
      expect(scrubAttemptError(gem402.message)).toBe('http=402 budget_refusal (raw provider body omitted)');
      expect(scrubAttemptError(`upstream proxy answered HTTP 503 overloaded. Body: ${synthBodySecret}`)).toBe('http=503 provider_error (raw provider body omitted)');
      const scrubbedBodyOnly = scrubAttemptError(`unclassified transport fault. Body: ${synthBodySecret}\nline2`);
      expect(scrubbedBodyOnly).toContain('Body: <raw provider body omitted>');
      expect(scrubbedBodyOnly).not.toContain(synthBodySecret);
      // cat40/loop.ts non-JSON 200 body format is scrubbed without collapsing ordinary turn counts into http=NNN:
      expect(scrubAttemptError(`200 with a body that is not JSON: ${synthBodySecret}`)).toBe('http=200 malformed_provider_response (raw provider body omitted)');
      expect(scrubAttemptError('270 turns did not complete cleanly')).toBe('270 turns did not complete cleanly');
      const safeThrown402 = sanitizeThrownError(ptcl402);
      expect(safeThrown402).toBeInstanceOf(BudgetExceededError);
      expect(safeThrown402.message).toBe('http=402 budget_refusal (raw provider body omitted)');
      expect(safeThrown402.message).not.toContain(synthBodySecret);
      const cliErr = spawnSync(process.execPath, ['eval/runner/inventory-proactive.ts', '--mode', `bad-mode Body: ${synthBodySecret}`], { encoding: 'utf8' });
      expect(cliErr.status).toBe(1);
      expect(cliErr.stderr).toContain('Body: <raw provider body omitted>');
      expect(cliErr.stderr).not.toContain(synthBodySecret);

      const raw402Path = join(tmp, 'raw-402-scrub.jsonl');
      const aborted402Turns: ScoredTurnRecord[] = [];
      await withMockProviderEnv(['PARTICLE_API_KEY'], async () => {
        await expect(runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'particle:particle-1', repeat: 1,
          sessionId: 'ptcl-402-scrub', rawOutputPath: raw402Path, abortOnInfraStop: true,
          onTurnAbort: (turnRec) => { aborted402Turns.push(turnRec); },
          fetchImpl: (async () => new Response(`{"error":"insufficient_credit","echo":"${synthBodySecret}"}`, { status: 402, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
        })).rejects.toThrow(/Particle credit exhausted/);
      });
      expect(aborted402Turns).toHaveLength(1);
      expect(aborted402Turns[0]!.error).toBe('http=402 budget_refusal (raw provider body omitted)');
      const raw402Text = readFileSync(raw402Path, 'utf8');
      expect(raw402Text).toContain('http=402 budget_refusal (raw provider body omitted)');
      expect(raw402Text).not.toContain(synthBodySecret);
      const scrubbedWorkerBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 1, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: true, concurrency: 1, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: pilotSessions, attemptsByModel: rosterAttempts, budgetSummary: reconciledBudget,
        workerErrors: [{ probe_id: 'ptcl-402-worker', origin: 'dependency', message: ptcl402.message }],
        fatalError: gem402,
      });
      const workerErrEntry = scrubbedWorkerBuilt.receipt.errors.find(e => e.probe_id === 'ptcl-402-worker');
      expect(workerErrEntry?.message).toBe('http=402 budget_refusal (raw provider body omitted)');
      expect(JSON.stringify(scrubbedWorkerBuilt.receipt.errors)).not.toContain(synthBodySecret);

      // 12. GST-6253 #3 (money): omitted budgetSummary fails closed (charged_reservations=null) & verifyPilotReceiptForCounted requires non-empty provider_metadata.attempt_count:
      const omittedBudgetBuilt = buildCountedConfirmationReceipt({
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], repeats: 10, seed: DEFAULT_CORPUS_SEED, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        startedAt: new Date().toISOString(), pilot: false, concurrency: 3, preregistration: preregStub, product: frozenProduct,
        sessionsByModel: allPassSessions, attemptsByModel: rosterAttempts,
      });
      expect((omittedBudgetBuilt.receipt.data as Record<string, unknown>).charged_reservations).toBeNull();
      expect(omittedBudgetBuilt.receipt.run_status).toBe('error');
      expect(omittedBudgetBuilt.receipt.publishable).toBe(false);
      expect(omittedBudgetBuilt.pooledVerdict.gates.no_unreconciled_reservations).toBe(false);
      expect(omittedBudgetBuilt.pooledVerdict.gates.arm1_lower_usd_per_session).toBe(false);
      expect(omittedBudgetBuilt.pooledVerdict.gates.arm1_lower_usd_per_exact).toBe(false);
      const zeroAttemptsPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      zeroAttemptsPilot.data.by_model['particle:particle-1'].provider_metadata.attempt_count = 0;
      const zeroAttemptsPath = join(tmp, 'pilot-zero-attempts.json');
      writeFileSync(zeroAttemptsPath, JSON.stringify(zeroAttemptsPilot));
      expect(() => verifyPilotReceiptForCounted(zeroAttemptsPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/provider_metadata.attempt_count/);

      // 13. GST-6253 #4 (money): verifyPilotReceiptForCounted enforces 1 session per arm, 3 distinct non-infra turns per session, and source_tree binding:
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        sourceTreeGitHead: pilotSourceTree.git_head, sourceTreeSha256: pilotSourceTree.sha256,
      })).not.toThrow();
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        sourceTreeGitHead: '9'.repeat(40), sourceTreeSha256: pilotSourceTree.sha256,
      })).toThrow(/execution.source_tree.git_head mismatch/);
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        sourceTreeGitHead: pilotSourceTree.git_head, sourceTreeSha256: '1'.repeat(64),
      })).toThrow(/execution.source_tree.sha256 mismatch/);
      // Null current git_head / sha256 fail closed (never silently skip tree binding):
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        sourceTreeGitHead: null, sourceTreeSha256: pilotSourceTree.sha256,
      })).toThrow(/git_head is missing or null/);
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        sourceTreeGitHead: pilotSourceTree.git_head, sourceTreeSha256: null,
      })).toThrow(/sha256 is missing or null/);
      // Combined pilot spend + counted cap cannot exceed paid window cap:
      expect(() => verifyPilotReceiptForCounted(goodPilotPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
        paidWindowCapUsd: 102,
      })).toThrow(/Combined pilot spend/);
      // Swapped session arm/model identity inside pilot sessions map fails closed:
      const swappedArmPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      const origArm0 = swappedArmPilot.data.by_model['particle:particle-1'].sessions.arm0_cold_start[0];
      const origArm1 = swappedArmPilot.data.by_model['particle:particle-1'].sessions.arm1_proactive_tail[0];
      swappedArmPilot.data.by_model['particle:particle-1'].sessions.arm0_cold_start = [origArm1];
      swappedArmPilot.data.by_model['particle:particle-1'].sessions.arm1_proactive_tail = [origArm0];
      const swappedArmPath = join(tmp, 'pilot-swapped-arm.json');
      writeFileSync(swappedArmPath, JSON.stringify(swappedArmPilot));
      expect(() => verifyPilotReceiptForCounted(swappedArmPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/session identity mismatch/);
      // Non-gitignored repo-internal ledger/output paths (including via symlink alias into the checkout or when cwd differs from repo root) are refused before pilot spend:
      expect(() => assertPathOutsideTrackedSourceTree(join(process.cwd(), 'unignored-pilot-out'), '--output')).toThrow(/non-gitignored path/);
      const repoAlias = join(tmp, 'repo-alias');
      symlinkSync(process.cwd(), repoAlias);
      expect(() => assertPathOutsideTrackedSourceTree(join(repoAlias, 'unignored-pilot-out'), '--output')).toThrow(/non-gitignored path/);
      expect(() => assertPathOutsideTrackedSourceTree(join(repoAlias, '.budget', 'invp-window.sqlite'), '--budget-ledger')).not.toThrow();
      expect(() => assertPathOutsideTrackedSourceTree(join(process.cwd(), '.budget', 'invp-window.sqlite'), '--budget-ledger')).not.toThrow();
      expect(() => assertPathOutsideTrackedSourceTree(join(tmp, 'outside-pilot-out'), '--output')).not.toThrow();
      // Separate-ledger counted run binds runBudgetMaxUsd to existingRun.budget_usd (95), not the full window cap (100):
      const sepCountedLedger = join(tmp, 'sep-counted.sqlite');
      const sepCountedRun = BudgetRun.open({ runner: 'test-sep-counted', budgetUsd: 95, ledgerPath: sepCountedLedger, programCapUsd: 100 });
      const sepStarted = startPaidRun(
        INVENTORY_PROACTIVE_CATEGORY_COUNTED,
        paidRunBudgetOptions(budgetOptionsFrom(['--budget-ledger', sepCountedLedger, '--budget-run-id', sepCountedRun.runId]), 100, sepCountedRun.budgetUsd),
      );
      try {
        setRunBudget({ ledgerPath: sepCountedLedger, runId: sepCountedRun.runId, budgetUsd: 100 });
        expect(() => sepStarted.run.reserve(0.01, 'after-counted-raise-past-verified-run-budget')).toThrow(BudgetExceededError);
      } finally {
        sepStarted.run.close({ finish: false });
        sepStarted.guard.uninstall();
      }
      sepCountedRun.close({ finish: false });

      const missingArmPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      missingArmPilot.data.by_model['particle:particle-1'].sessions.arm2_proactive_prefix_mutating = [];
      const missingArmPath = join(tmp, 'pilot-missing-arm.json');
      writeFileSync(missingArmPath, JSON.stringify(missingArmPilot));
      expect(() => verifyPilotReceiptForCounted(missingArmPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/must contain exactly 1 session/);

      const dupTurnPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      dupTurnPilot.data.by_model['particle:particle-1'].sessions.arm0_cold_start[0].turns[2] = {
        ...dupTurnPilot.data.by_model['particle:particle-1'].sessions.arm0_cold_start[0].turns[0],
      };
      const dupTurnPath = join(tmp, 'pilot-dup-turn.json');
      writeFileSync(dupTurnPath, JSON.stringify(dupTurnPilot));
      expect(() => verifyPilotReceiptForCounted(dupTurnPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/3 distinct turn indices/);

      const infraTurnPilot = JSON.parse(JSON.stringify(goodPilotBuilt.receipt)) as Record<string, any>;
      infraTurnPilot.data.by_model['particle:particle-1'].sessions.arm1_proactive_tail[0].turns[1].stop = 'error';
      const infraTurnPath = join(tmp, 'pilot-infra-turn.json');
      writeFileSync(infraTurnPath, JSON.stringify(infraTurnPilot));
      expect(() => verifyPilotReceiptForCounted(infraTurnPath, {
        models: [...INVENTORY_PROACTIVE_FRONTIER_ROSTER], gbrainVersion: regEntry.gbrain_version!, corpusSha256: PINNED_DEFAULT_CORPUS_SHA256,
        declaredSha: attestedSha, packageSha256: regEntry.gbrain_package_sha256!, countedBudgetRunId: 'counted-run-1', countedBudgetUsd: 100,
      })).toThrow(/infrastructure-stopped/);

      // 14. GST-6253 #5 (integrity): buildPublicCountedReceipt / writePublicCountedReceipt refuse already-redacted public receipts and strip spend keys from execution/accounting:
      expect(() => buildPublicCountedReceipt(written.publicReceipt as any, { runnerCommit, rawReceiptSha256: 'a'.repeat(64) })).toThrow(/already-redacted/);
      expect(() => writePublicCountedReceipt(pubPath, join(tmp, 'counted-public-twice.json'), { runnerCommit })).toThrow(/already-redacted/);
      const dirtyExecPrivate = JSON.parse(JSON.stringify(cleanBuilt.receipt)) as Record<string, any>;
      dirtyExecPrivate.execution.budget_usd = 999;
      dirtyExecPrivate.accounting.total_usd = 42.15;
      const scrubbedExecPub = buildPublicCountedReceipt(dirtyExecPrivate as any, { runnerCommit, rawReceiptSha256: 'b'.repeat(64) });
      expect((scrubbedExecPub.execution as Record<string, unknown>).budget_usd).toBeUndefined();
      expect((scrubbedExecPub.accounting as Record<string, unknown>).total_usd).toBeUndefined();

      // 15. GST-6253 #6 (cat40/loop.ts:683): preserve raw Anthropic input_tokens field presence before normalizeUsage defaults absent fields to 0:
      let anthUsageCase: 'missing' | 'explicit_zero' = 'missing';
      await withMockProviderEnv(['ANTHROPIC_API_KEY'], async () => {
        const anthFetch = (async () => {
          const usage = anthUsageCase === 'missing'
            ? { cache_read_input_tokens: 400, output_tokens: 50 }
            : { input_tokens: 0, cache_read_input_tokens: 400, output_tokens: 50 };
          return new Response(JSON.stringify({
            id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
            stop_reason: 'tool_use', usage,
            content: [{ type: 'tool_use', id: 'tu_1', name: 'submit_answer', input: { ids: [], count: 0, sources: [] } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;

        anthUsageCase = 'missing';
        const missingInputRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
          sessionId: 'anth-missing-input-tokens', abortOnMissingUsage: true, fetchImpl: anthFetch,
        });
        expect(missingInputRes.summary.turns).toHaveLength(1);
        expect(missingInputRes.summary.turns[0]!.steps[0]!.usage?.input_tokens_present).toBe(false);
        expect(isMissingBillingUsage(missingInputRes.summary.turns[0]!)).toBe(true);

        anthUsageCase = 'explicit_zero';
        const zeroInputRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
          sessionId: 'anth-explicit-zero-input-tokens', abortOnMissingUsage: true, fetchImpl: anthFetch,
        });
        expect(zeroInputRes.summary.turns).toHaveLength(3);
        expect(zeroInputRes.summary.turns[0]!.steps[0]!.usage?.input_tokens_present).toBe(true);
        expect(isMissingBillingUsage(zeroInputRes.summary.turns[0]!)).toBe(false);

        // Retryable 503 reporting cache_read + output without input_tokens followed by complete 200 carries incomplete_usage forward across the turn:
        let retryAttempt = 0;
        const retry503Fetch = (async () => {
          retryAttempt++;
          if (retryAttempt === 1) {
            return new Response(JSON.stringify({
              error: { type: 'overloaded_error', message: 'overloaded' },
              usage: { cache_read_input_tokens: 400, output_tokens: 50 },
            }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
          }
          return new Response(JSON.stringify({
            id: 'msg_retry_ok', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
            stop_reason: 'tool_use', usage: { input_tokens: 200, cache_read_input_tokens: 400, output_tokens: 50 },
            content: [{ type: 'tool_use', id: 'tu_retry', name: 'submit_answer', input: { ids: [], count: 0, sources: [] } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;
        const retryIncompleteRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
          sessionId: 'anth-503-incomplete-retry', abortOnMissingUsage: true, fetchImpl: retry503Fetch,
        });
        expect(retryAttempt).toBe(2);
        expect(retryIncompleteRes.summary.turns).toHaveLength(1);
        expect(retryIncompleteRes.summary.turns[0]!.incomplete_usage).toBe(true);
        expect(isMissingBillingUsage(retryIncompleteRes.summary.turns[0]!)).toBe(true);

        // Retryable 503 reporting positive input_tokens without output_tokens followed by complete 200 also marks incomplete_usage fail-closed:
        let retryOutAttempt = 0;
        const retry503NoOutputFetch = (async () => {
          retryOutAttempt++;
          if (retryOutAttempt === 1) {
            return new Response(JSON.stringify({
              error: { type: 'overloaded_error', message: 'overloaded' },
              usage: { input_tokens: 200, cache_read_input_tokens: 400 },
            }), { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
          }
          return new Response(JSON.stringify({
            id: 'msg_retry_out_ok', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
            stop_reason: 'tool_use', usage: { input_tokens: 200, cache_read_input_tokens: 400, output_tokens: 50 },
            content: [{ type: 'tool_use', id: 'tu_retry_out', name: 'submit_answer', input: { ids: [], count: 0, sources: [] } }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch;
        const retryNoOutputRes = await runInventorySession({
          handle: handle!, corpus, armId: 'arm0_cold_start', model: 'anthropic:claude-opus-5-5', repeat: 1,
          sessionId: 'anth-503-missing-output-retry', abortOnMissingUsage: true, fetchImpl: retry503NoOutputFetch,
        });
        expect(retryOutAttempt).toBe(2);
        expect(retryNoOutputRes.summary.turns).toHaveLength(1);
        expect(retryNoOutputRes.summary.turns[0]!.incomplete_usage).toBe(true);
        expect(isMissingBillingUsage(retryNoOutputRes.summary.turns[0]!)).toBe(true);
      });

      // 16. GST-6253 #7 (priorOpenedSlugs): Arm 1 leading-slash / .md variant exempts legitimate suppression when get_page succeeds, while MCP error text (Error: or JSON ok:false) on get_page does NOT mark the slug as opened:
      const errorSlug = corpus.turns[1]!.registry_slug;
      const wrapArmCall = (fn: (name: string, args: Record<string, unknown>) => Promise<string>): HarborBrainHandle => ({
        ...handle!,
        arm: Object.assign(Object.create(Object.getPrototypeOf(handle!.arm)), handle!.arm, { call: fn }) as HarborBrainHandle['arm'],
      });
      const normVariantHandle = wrapArmCall(async (name, args) => {
        if (name === 'get_page' && typeof args.slug === 'string') {
          const cleaned = args.slug.replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
          return handle!.arm.call(name, { ...args, slug: cleaned });
        }
        return handle!.arm.call(name, args);
      });
      const arm1VariantRes = await runInventorySession({
        handle: normVariantHandle, corpus, armId: 'arm1_proactive_tail', model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeat: 1,
        sessionId: 'arm1-early-open-variant-ok',
        scriptedByTurn: (turn) => (history) => {
          if (turn.index === 1) {
            if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
            if (history.length === 1) return { name: 'get_page', args: { slug: `/${errorSlug}.md` } };
            return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
          }
          if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
          return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
        },
      });
      expect(arm1VariantRes.summary.session_all3_pass).toBe(true);
      expect(arm1VariantRes.summary.turns[1]!.trace.pointer_delivered).toBe(false);

      // Negative MCP error-text case 1 (real gbrain Error: page_not_found on unnormalized /slug.md): priorOpenedSlugs must NOT exempt Turn 2 when get_page failed:
      await expect(runInventorySession({
        handle: handle!, corpus, armId: 'arm1_proactive_tail', model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeat: 1,
        sessionId: 'arm1-error-prefix-not-opened',
        scriptedByTurn: (turn) => (history) => {
          if (turn.index === 1) {
            if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
            if (history.length === 1) return { name: 'get_page', args: { slug: `/${errorSlug}.md` } };
            return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
          }
          if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
          return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
        },
      })).rejects.toThrow(/failed to deliver pointer/);

      // Negative MCP error-text case 2 (JSON {"ok":false,"error":...} on get_page): priorOpenedSlugs must NOT exempt Turn 2 either:
      const errArmHandle = wrapArmCall(async (name, args) => {
        if (name === 'get_page' && String(args.slug ?? '').includes(errorSlug) && args._force_mcp_err === true) {
          return JSON.stringify({ ok: false, error: 'Page not found' });
        }
        return handle!.arm.call(name, args);
      });
      await expect(runInventorySession({
        handle: errArmHandle, corpus, armId: 'arm1_proactive_tail', model: INVENTORY_PROACTIVE_DEFAULT_SUBJECT, repeat: 1,
        sessionId: 'arm1-mcp-json-err-not-opened',
        scriptedByTurn: (turn) => (history) => {
          if (turn.index === 1) {
            if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
            if (history.length === 1) return { name: 'get_page', args: { slug: errorSlug, _force_mcp_err: true } };
            return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
          }
          if (history.length === 0) return { name: 'get_page', args: { slug: turn.registry_slug } };
          return { name: 'submit_answer', args: parseRegistryToSubmission(turn, history[0]!.result) };
        },
      })).rejects.toThrow(/failed to deliver pointer/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('planted-bug selftest aborts cleanly on all 4 injected defects', async () => {
    const report = await runPlantedBugSelftest(corpus, resolveGbrainUnderTest(null).root, handle!);
    expect(report.passed).toBe(true);
    expect(report.network_attempts).toBe(0);
    expect(report.arm1_mutation_aborted).toBe(true);
    expect(report.tiny_registry_ceiling_aborted).toBe(true);
    expect(report.missing_registry_aborted).toBe(true);
    expect(report.scorer_exact_diff_caught).toBe(true);
  }, 60_000);
});

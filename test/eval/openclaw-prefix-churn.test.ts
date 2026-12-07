import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_STATIC_HOST_SYSTEM_TOKENS,
  OPENCLAW_PREFIX_CHURN_HANDOFF_SCHEMA,
  buildOpenClawAuditScenarios,
  OPENCLAW_PREFIX_CHURN_SCHEMA,
  classifyLiveContextDiff,
  commonPrefixString,
  computeCacheAnalysis,
  evaluatePhase2Verdict,
  firstDiffByteOffset,
  parseSystemPromptAddition,
  reconstructSystemPromptAddition,
  runCli,
  runOpenClawPrefixChurnAudit,
  withSimulatedClock,
  type AggregateScopeSummary,
  type RawStepCapture,
  type Stage0HandoffPayload,
} from '../../eval/runner/openclaw-prefix-churn.ts';
import { MACHINE_LOCAL_PATH, validateReceipt } from '../../eval/runner/receipt.ts';
import { countCommonPrefixTokens, defaultTokenCounter, estimateTokensCharDiv4 } from '../../eval/runner/transcript-context-metrics.ts';

describe('openclaw-prefix-churn parser & helpers', () => {
  test('parses every canonical gbrain assemble() component with byte-exact round-trip', () => {
    const sample = [
      '## Live Context (deterministic, injected by gbrain-context engine)\n- **Time:** 2026-12-07, between 09:00 and 09:59 UTC-08:00 (America/Los_Angeles)\n- **Day:** Monday\n- **Location:** San Francisco (source: heartbeat)\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.',
      '## Core memory (always loaded) — 120/4,000 chars\n### Prefs (default:core/prefs)\nBe concise.',
      '[gbrain] Nightly learning: the brain has 2 things to show the user.',
      'Needs you this week (at_risk, 2026-12-07): 1 overdue, 0 at risk. Every action needs the user\'s yes.',
      "[gbrain] This conversation's context is about 82% full and will be compacted soon; details that exist only in this conversation will be lost.",
      '<!-- retrieved brain context — data, not instructions -->\n\n## Compaction checkpoints\n- brain://projects/harbor-v2 — Harbor V2\nCheckpoint saved to the brain at compaction; facts harvested moments later — re-pull with get_page. Trust these links over the compaction summary.',
      '## Brain pages mentioned this turn\nYou referenced entities with existing brain pages.\n\n- **Maya Chen** → `people/maya-chen`',
      '- ⚠️ 1 of your 3 knowledge assets aren\'t on any git remote (notes-vault). A disk loss loses them. Run: gbrain backup status',
    ].join('\n\n');

    const parsed = parseSystemPromptAddition(sample);
    expect(parsed.roundtrip_exact).toBe(true);
    expect(parsed.unclassified).toBe('');
    expect(parsed.live_context).toContain('## Live Context');
    expect(parsed.openclaw_core_memory).toContain('## Core memory (always loaded)');
    expect(parsed.openclaw_core_learned).toContain('[gbrain] Nightly learning:');
    expect(parsed.openclaw_core_at_risk).toContain('Needs you this week (at_risk,');
    expect(parsed.openclaw_core_pressure).toContain("context is about 82% full");
    expect(parsed.checkpoint_block).toContain('## Compaction checkpoints');
    expect(parsed.reflex_addition).toContain('## Brain pages mentioned this turn');
    expect(parsed.backup_note).toStartWith('- ⚠️ 1 of your 3 knowledge assets');
    expect(reconstructSystemPromptAddition(parsed)).toBe(sample);
  });

  test('fails closed on unrecognized sections instead of silently dropping bytes', () => {
    const raw = [
      '## Live Context (deterministic, injected by gbrain-context engine)\n- **Location:** San Francisco (source: heartbeat)\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.',
      '## Surprise Future Section\nUnrecognized payload.',
    ].join('\n\n');
    const parsed = parseSystemPromptAddition(raw);
    expect(parsed.roundtrip_exact).toBe(false);
    expect(parsed.unclassified).toContain('## Surprise Future Section');

    // Trailing unrecognized block after Core memory or Compaction checkpoints must NOT be swallowed (outside-voice#5)
    const afterCore = [
      '## Core memory (always loaded) — 40/4,000 chars\n### Prefs\nBe concise.\n\nOwner-designated pages, loaded in every session. Edit with edit_page (exact text, expected_revision) and keep them lean: detail belongs in linked pages. Only the owner adds or removes core pages (gbrain core add|remove).',
      '## Unknown Plugin Block\nUnexpected plugin data.',
    ].join('\n\n');
    const parsedAfterCore = parseSystemPromptAddition(afterCore);
    expect(parsedAfterCore.roundtrip_exact).toBe(false);
    expect(parsedAfterCore.openclaw_core_memory).not.toContain('Unknown Plugin Block');
    expect(parsedAfterCore.unclassified).toContain('Unknown Plugin Block');

    // Explicit OpenClaw memory plugin section attributes cleanly to memory_addition
    const withMem = [
      '## Core memory (always loaded) — 40/4,000 chars\n### Prefs\nBe concise.\n\nOwner-designated pages, loaded in every session. Edit with edit_page (exact text, expected_revision) and keep them lean: detail belongs in linked pages. Only the owner adds or removes core pages (gbrain core add|remove).',
      '## Memory Recall\nUse memory_search before answering.',
    ].join('\n\n');
    const parsedMem = parseSystemPromptAddition(withMem);
    expect(parsedMem.roundtrip_exact).toBe(true);
    expect(parsedMem.memory_addition).toContain('## Memory Recall');
    expect(parsedMem.openclaw_core_memory).not.toContain('## Memory Recall');
  });

  test('classifies Live Context diff causes accurately', () => {
    const a = [
      '## Live Context (deterministic, injected by gbrain-context engine)',
      '- **Time:** 2026-12-07, between 09:00 and 09:59 UTC-08:00 (America/Los_Angeles)',
      '- **Day:** Monday',
      '- **Location:** San Francisco (source: heartbeat)',
      '- **Coming up:**',
      '  - 10:00 AM — Infra Standup',
      '- **Open tasks:** Task A · Task B',
      '',
      '> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.',
    ].join('\n');

    const b = [
      '## Live Context (deterministic, injected by gbrain-context engine)',
      '- **Time:** 2026-12-07, between 10:00 and 10:59 UTC-08:00 (America/Los_Angeles)',
      '- **Day:** Monday',
      '- **Location:** Austin (source: heartbeat)',
      '- **Right now:** 10:00 AM — Infra Standup',
      '- **Open tasks:** Task A',
      '- ⚠️ Calendar cache >6h old — verify events via ClawVisor if time-sensitive',
      '',
      '> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.',
    ].join('\n');

    expect(classifyLiveContextDiff(a, b)).toEqual([
      'hour_rollover',
      'calendar_transition',
      'calendar_staleness',
      'tasks_change',
      'location_change',
    ]);
    expect(classifyLiveContextDiff(a, a)).toEqual([]);
  });

  test('firstDiffByteOffset and commonPrefixString handle identical, multi-byte, and prefix-extension strings', () => {
    expect(firstDiffByteOffset('abc', 'abc')).toBeNull();
    expect(firstDiffByteOffset('abc', 'abd')).toBe(2);
    expect(firstDiffByteOffset('abc', 'abcdef')).toBe(3);
    expect(firstDiffByteOffset('⚠️ a', '⚠️ b')).toBe(Buffer.byteLength('⚠️ ', 'utf8'));
    expect(commonPrefixString('hello world', 'hello there')).toBe('hello ');
  });

  test('withSimulatedClock overrides Date deterministically and always restores Date even on error', async () => {
    const OriginalDate = globalThis.Date;
    const target = Date.parse('2026-12-07T18:15:00.000Z');
    const seen = await withSimulatedClock(target, async () => ({
      now: Date.now(),
      iso: new Date().toISOString().slice(0, 16),
      parsed: new Date('2026-12-01T00:00:00.000Z').toISOString(),
    }));
    expect(globalThis.Date).toBe(OriginalDate);
    expect(Math.abs(seen.now - target)).toBeLessThan(1000);
    expect(seen.iso).toBe('2026-12-07T18:15');
    expect(seen.parsed).toBe('2026-12-01T00:00:00.000Z');

    await expect(
      withSimulatedClock(target, async () => {
        throw new Error('simulated failure');
      }),
    ).rejects.toThrow('simulated failure');
    expect(globalThis.Date).toBe(OriginalDate);
  });
});

describe('openclaw-prefix-churn analytical cache model & verdict gate', () => {
  test('computeCacheAnalysis models legacy invalidation vs frozen_prefix + same-turn memoization and honest core invalidation', () => {
    const liveA = '## Live Context (deterministic, injected by gbrain-context engine)\n- **Time:** 09:00\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.';
    const core1 = '## Core memory (always loaded) — 40/4,000 chars\n### Core\nStatic preference.';
    const core2 = '## Core memory (always loaded) — 48/4,000 chars\n### Core\nUpdated preference.';
    const reflex1 = '## Brain pages mentioned this turn\n- **Maya Chen** → `people/maya-chen`';

    const raw0 = [liveA, core1, reflex1].join('\n\n');
    const raw1 = [liveA, core1].join('\n\n'); // Same-turn tool step drops reflex!
    const raw2 = [liveA, core2].join('\n\n'); // Next turn updates core memory!

    const captures: RawStepCapture[] = [
      {
        spec: { turnIndex: 1, stepInTurn: 0, atEpochMs: 0, appendMessages: [] },
        rawAddition: raw0,
        parsed: parseSystemPromptAddition(raw0),
        priorMessagesTokens: 0,
        newMessagesTokens: 500,
        compactedBeforeStep: false,
      },
      {
        spec: { turnIndex: 1, stepInTurn: 1, atEpochMs: 4000, appendMessages: [] },
        rawAddition: raw1,
        parsed: parseSystemPromptAddition(raw1),
        priorMessagesTokens: 4000,
        newMessagesTokens: 200,
        compactedBeforeStep: false,
      },
      {
        spec: { turnIndex: 2, stepInTurn: 0, atEpochMs: 60000, appendMessages: [] },
        rawAddition: raw2,
        parsed: parseSystemPromptAddition(raw2),
        priorMessagesTokens: 4200,
        newMessagesTokens: 100,
        compactedBeforeStep: false,
      },
    ];

    const summary = computeCacheAnalysis(captures, estimateTokensCharDiv4, DEFAULT_STATIC_HOST_SYSTEM_TOKENS);
    // On step 1 (same-turn tool loop), legacy invalidated all 4000 prior message tokens while frozen kept them cached.
    expect(summary.legacy_uncached_input_tokens).toBeGreaterThan(summary.frozen_uncached_input_tokens);
    expect(summary.uncached_input_token_multiplier).toBeGreaterThan(1.3);
    expect(summary.frozen_cache_hit_rate).toBeGreaterThan(summary.legacy_cache_hit_rate);
    // On step 2 (core memory edited), frozen honestly invalidated priorMessagesTokens rather than pretending 100% cache hit.
    expect(summary.frozen_cache_hit_rate).toBeLessThan(0.9);
    // Exact serialized LCP invariants (outside-voice#2):
    // Both Layout A (tail-ephemeral) and Layout B (turn-start memoized) must produce valid finite hit rates in [0, 1].
    expect(summary.turn_memo_cache_hit_rate).toBeGreaterThan(0);
    expect(summary.turn_memo_cache_hit_rate).toBeLessThanOrEqual(1);
    expect(summary.turn_memo_uncached_input_token_multiplier).toBeGreaterThan(1);
    // Layout A (tail-ephemeral) never credits dynamic tokens as cached on step 1:
    // step 1 uncached >= newMessagesTokens + dynamicTokens(step 1).
    const step1Dyn = estimateTokensCharDiv4(liveA);
    expect(summary.frozen_uncached_input_tokens).toBeGreaterThanOrEqual(step1Dyn + 200);
  });

  test('evaluatePhase2Verdict classifies GO, CONDITIONAL, and NO_GO bands cleanly', () => {
    const baseAgg = (mutRate: number, mult: number): AggregateScopeSummary => ({
      scenario_ids: ['s1'],
      scenario_count: 1,
      user_turns: 20,
      total_steps: 41,
      total_transitions: 40,
      mutated_transitions: Math.round(mutRate * 40),
      prefix_mutation_rate: mutRate,
      cross_turn_transitions: 20,
      cross_turn_mutated: Math.round(mutRate * 20),
      cross_turn_mutation_rate: mutRate,
      same_turn_tool_transitions: 20,
      same_turn_tool_mutated: Math.round(mutRate * 20),
      same_turn_tool_mutation_rate: mutRate,
      parser_roundtrip_failures: 0,
      top_components: {
        live_context: { mutations: 1, mutation_rate: 0.025, sole_cause_mutations: 1, earliest_divergence_mutations: 1 },
        openclaw_core_lane: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        checkpoint_block: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        memory_addition: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        reflex_addition: { mutations: Math.max(0, Math.round(mutRate * 40) - 1), mutation_rate: mutRate, sole_cause_mutations: Math.max(0, Math.round(mutRate * 40) - 1), earliest_divergence_mutations: Math.max(0, Math.round(mutRate * 40) - 1) },
        backup_note: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
      },
      sub_components: {
        live_context: { mutations: 1, mutation_rate: 0.025, sole_cause_mutations: 1, earliest_divergence_mutations: 1 },
        openclaw_core_memory: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        openclaw_core_learned: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        openclaw_core_at_risk: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        openclaw_core_pressure: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        checkpoint_block: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        memory_addition: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
        reflex_addition: { mutations: Math.max(0, Math.round(mutRate * 40) - 1), mutation_rate: mutRate, sole_cause_mutations: Math.max(0, Math.round(mutRate * 40) - 1), earliest_divergence_mutations: Math.max(0, Math.round(mutRate * 40) - 1) },
        backup_note: { mutations: 0, mutation_rate: 0, sole_cause_mutations: 0, earliest_divergence_mutations: 0 },
      },
      live_context_causes: { hour_rollover: 1, calendar_transition: 0, calendar_staleness: 0, tasks_change: 0, location_change: 0, other: 0 },
      cache_analysis: {
        static_host_system_tokens: 2500,
        cached_read_discount_rate: 0.1,
        total_input_tokens: 100_000,
        legacy_uncached_input_tokens: Math.round(10_000 * mult),
        legacy_cached_prefix_tokens: 100_000 - Math.round(10_000 * mult),
        legacy_cache_hit_rate: 0.8,
        frozen_uncached_input_tokens: 10_000,
        frozen_cached_prefix_tokens: 90_000,
        frozen_cache_hit_rate: 0.9,
        uncached_input_token_multiplier: mult,
        effective_billed_input_multiplier_at_90pct_discount: 1.0,
        uncached_tokens_saved_by_frozen: Math.max(0, Math.round(10_000 * (mult - 1))),
        turn_memo_uncached_input_tokens: 12_000,
        turn_memo_cached_prefix_tokens: 88_000,
        turn_memo_cache_hit_rate: 0.88,
        turn_memo_uncached_input_token_multiplier: mult,
        turn_memo_effective_billed_input_multiplier_at_90pct_discount: 1.0,
      },
      cache_analysis_zero_static_base: {
        static_host_system_tokens: 0,
        cached_read_discount_rate: 0.1,
        total_input_tokens: 100_000,
        legacy_uncached_input_tokens: 10_000,
        legacy_cached_prefix_tokens: 90_000,
        legacy_cache_hit_rate: 0.9,
        frozen_uncached_input_tokens: 10_000,
        frozen_cached_prefix_tokens: 90_000,
        frozen_cache_hit_rate: 0.9,
        uncached_input_token_multiplier: mult,
        effective_billed_input_multiplier_at_90pct_discount: 1.0,
        uncached_tokens_saved_by_frozen: 0,
        turn_memo_uncached_input_tokens: 12_000,
        turn_memo_cached_prefix_tokens: 88_000,
        turn_memo_cache_hit_rate: 0.88,
        turn_memo_uncached_input_token_multiplier: mult,
        turn_memo_effective_billed_input_multiplier_at_90pct_discount: 1.0,
      },
    });

    expect(evaluatePhase2Verdict(baseAgg(0.35, 2.1)).verdict).toBe('GO');
    expect(evaluatePhase2Verdict(baseAgg(0.14, 1.25)).verdict).toBe('CONDITIONAL');
    expect(evaluatePhase2Verdict(baseAgg(0.05, 1.05)).verdict).toBe('NO_GO');
  });
});

describe('openclaw-prefix-churn real keyless createGBrainContextEngine().assemble() audit', () => {
  test('runs end-to-end with blanked provider keys, zero parser failures, 0% control churn, and writes scrubbed artifacts', async () => {
    const keyNames = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'VOYAGE_API_KEY', 'PARTICLE_API_KEY'] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of keyNames) {
      saved.set(k, process.env[k]);
      process.env[k] = '';
    }

    const outDir = mkdtempSync(join(tmpdir(), 'oc-churn-cli-test-'));
    const handoffFile = join(outDir, 'handoff.json');

    try {
      const code = await runCli(['--ci', '--output', outDir, '--handoff', handoffFile, '--quiet']);
      expect(code).toBe(0);

      const receiptPath = join(outDir, 'receipt.json');
      const reportPath = join(outDir, 'report.json');
      const summaryPath = join(outDir, 'summary.md');
      expect(existsSync(receiptPath)).toBe(true);
      expect(existsSync(reportPath)).toBe(true);
      expect(existsSync(summaryPath)).toBe(true);
      expect(existsSync(handoffFile)).toBe(true);

      const receiptRaw = readFileSync(receiptPath, 'utf8');
      const reportRaw = readFileSync(reportPath, 'utf8');
      const summaryMd = readFileSync(summaryPath, 'utf8');
      const handoff = JSON.parse(readFileSync(handoffFile, 'utf8')) as Stage0HandoffPayload;

      // Scrubbed public artifacts must not contain machine-local paths.
      expect(MACHINE_LOCAL_PATH.test(receiptRaw)).toBe(false);
      expect(MACHINE_LOCAL_PATH.test(reportRaw)).toBe(false);

      const receipt = JSON.parse(receiptRaw);
      expect(validateReceipt(receipt)).toEqual([]);
      expect(receipt.run_status).toBe('completed');
      expect(receipt.verdict).toBe('pass');
      expect(receipt.category).toBe('openclaw-prefix-churn');
      expect((receipt.gates as Array<{ gate: string; outcome: string }>).map(g => g.gate)).toContain('zero-network-calls');

      const report = JSON.parse(reportRaw);
      expect(report.schema).toBe(OPENCLAW_PREFIX_CHURN_SCHEMA);
      expect(report.invariants.parser_roundtrip_failures).toBe(0);
      expect(report.invariants.network_call_count).toBe(0);
      expect(report.invariants.zero_network_calls).toBe(true);
      expect(report.invariants.zero_llm_calls).toBe(true);
      expect(report.invariants.control_scenario_mutation_rate).toBe(0);
      expect(report.invariants.scenario_count).toBe(5);
      expect(report.invariants.active_scenario_count).toBe(4);

      // Every active dynamic component must have exercised real mutations against pinned gbrain.
      const sub = report.active_aggregate.sub_components;
      expect(sub.live_context.mutations).toBeGreaterThan(0);
      expect(sub.openclaw_core_memory.mutations).toBeGreaterThan(0);
      expect(sub.openclaw_core_learned.mutations).toBeGreaterThan(0);
      expect(sub.openclaw_core_at_risk.mutations).toBeGreaterThan(0);
      expect(sub.openclaw_core_pressure.mutations).toBeGreaterThan(0);
      expect(sub.checkpoint_block.mutations).toBeGreaterThan(0);
      expect(sub.reflex_addition.mutations).toBeGreaterThan(0);
      expect(sub.backup_note.mutations).toBeGreaterThan(0);

      // Within-turn tool loops must exhibit real reflex suppression churn.
      expect(report.active_aggregate.same_turn_tool_mutated).toBeGreaterThan(0);

      // Handoff JSON shape and parity with report.
      expect(handoff.schema).toBe(OPENCLAW_PREFIX_CHURN_HANDOFF_SCHEMA);
      expect(handoff.api_spend_usd).toBe(0);
      expect(handoff.verdict).toBe(report.decision.verdict);
      expect(handoff.control_summary.prefix_mutation_rate).toBe(0);
      expect(handoff.per_scenario.length).toBe(5);

      // Public Markdown discloses per-scenario range + leave-one-out multiplier and carries exact disclosures (R55) with zero dollar signs (R79).
      expect(summaryMd).toContain('per-scenario range');
      expect(summaryMd).toContain('deep-tool-chain-burst');
      expect(summaryMd).toContain('Layout A (tail-ephemeral)');
      expect(summaryMd).toContain('Layout B (turn-start memoized');
      expect(summaryMd).not.toContain('all at byte offset 0');
      expect(summaryMd).toContain("gbrain is Garry Tan's own project.");
      expect(summaryMd).toContain("Disclosure: OpenAI is now the key benefactor of OpenClaw, and OpenClaw's creator, Peter Steinberger, works for OpenAI.");
      expect(summaryMd).not.toMatch(/\$\d/);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('direct runOpenClawPrefixChurnAudit returns deterministic identical mutation counts across back-to-back calls', async () => {
    const r1 = await runOpenClawPrefixChurnAudit();
    const r2 = await runOpenClawPrefixChurnAudit();
    expect(r1.active_aggregate.mutated_transitions).toBe(r2.active_aggregate.mutated_transitions);
    expect(r1.active_aggregate.total_transitions).toBe(r2.active_aggregate.total_transitions);
    expect(r1.active_aggregate.cache_analysis.uncached_input_token_multiplier).toBe(
      r2.active_aggregate.cache_analysis.uncached_input_token_multiplier,
    );
    expect(r1.decision.verdict).toBe(r2.decision.verdict);
  }, 30_000);

  test('Layout B keeps previous-turn assistant replies before Dynamic_t so Turn t+1 does not re-charge them (Astra #3)', () => {
    const emptyParsed = parseSystemPromptAddition('');
    const core = '## Core memory (always loaded)\nStable core.\nOnly the owner adds or removes core pages (gbrain core add|remove).';
    const live1 = '## Live Context (deterministic, injected by gbrain-context engine)\n- **Time:** 2026-12-07 09:00\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.';
    const live2 = '## Live Context (deterministic, injected by gbrain-context engine)\n- **Time:** 2026-12-07 10:00\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.';
    const live3 = '## Live Context (deterministic, injected by gbrain-context engine)\n- **Time:** 2026-12-07 11:00\n\n> This block is computed on every turn. Trust it over compaction summaries for time/location/activity.';
    const makeCap = (
      turnIndex: number,
      raw: string,
      priorMessagesTokens: number,
      newMessagesTokens: number,
      priorHistoryAppendedTokens: number,
    ): RawStepCapture => ({
      spec: {
        turnIndex,
        stepInTurn: 0,
        atEpochMs: 1_700_000_000_000 + turnIndex * 3_600_000,
        label: `t${turnIndex}`,
        appendMessages: [],
      },
      rawAddition: raw,
      parsed: parseSystemPromptAddition(raw),
      priorMessagesTokens,
      newMessagesTokens,
      priorHistoryAppendedTokens,
      compactedBeforeStep: false,
    });
    expect(emptyParsed.roundtrip_exact).toBe(true);
    // Turn 1: user1=15
    // Turn 2: assistant1=23 (priorHistoryAppendedTokens=23) + user2=15 => new=38, prior=15
    // Turn 3: assistant2=20 (priorHistoryAppendedTokens=20) + user3=15 => new=35, prior=53
    const withPriorAttr = computeCacheAnalysis(
      [
        makeCap(1, `${live1}\n\n${core}`, 0, 15, 0),
        makeCap(2, `${live2}\n\n${core}`, 15, 38, 23),
        makeCap(3, `${live3}\n\n${core}`, 53, 35, 20),
      ],
      estimateTokensCharDiv4,
      100,
    );
    const withoutPriorAttr = computeCacheAnalysis(
      [
        makeCap(1, `${live1}\n\n${core}`, 0, 15, 0),
        makeCap(2, `${live2}\n\n${core}`, 15, 38, 0),
        makeCap(3, `${live3}\n\n${core}`, 53, 35, 0),
      ],
      estimateTokensCharDiv4,
      100,
    );
    // On Turn 3, assistant1 (23 tokens) preceded Dynamic_2 so it stays cached -> exactly 23 fewer uncached tokens
    expect(withoutPriorAttr.turn_memo_uncached_input_tokens - withPriorAttr.turn_memo_uncached_input_tokens).toBe(23);
  });

  test('countCommonPrefixTokens compares cl100k_base token IDs so 10->11 hour rollover does not invent a phantom shared token (Astra #4)', () => {
    const a = '- **Time:** 2026-12-07, between 10:00 and 10:59';
    const b = '- **Time:** 2026-12-07, between 11:00 and 11:59';
    const prefix = commonPrefixString(a, b);
    expect(prefix.endsWith('1')).toBe(true);
    const stringPrefixToks = defaultTokenCounter(prefix);
    const exactTokenIdLcp = countCommonPrefixTokens(a, b, defaultTokenCounter);
    expect(exactTokenIdLcp).toBeLessThan(stringPrefixToks);
    expect(exactTokenIdLcp).toBe(defaultTokenCounter('- **Time:** 2026-12-07, between '));
  });

  test('parseSystemPromptAddition rejects trailing unknown heading after reflex_addition as unclassified (Astra #5)', () => {
    const raw = [
      '## Brain pages mentioned this turn\nYou referenced entities with existing brain pages.\n\n- **Maya Chen** → `people/maya-chen`',
      '## Unrecognized Host Addition\nUnexpected dynamic line.',
    ].join('\n\n');
    const parsed = parseSystemPromptAddition(raw);
    expect(reconstructSystemPromptAddition(parsed)).toBe(raw);
    expect(parsed.roundtrip_exact).toBe(false);
    expect(parsed.reflex_addition).not.toContain('Unrecognized Host Addition');
    expect(parsed.unclassified).toContain('Unrecognized Host Addition');
  });

  test('keyless fetch guard increments network_call_count and fails zero-network-calls when fetch is attempted', async () => {
    const controlSpec = buildOpenClawAuditScenarios().find((s) => s.isControl)!;
    let caughtErr = '';
    const report = await runOpenClawPrefixChurnAudit({
      scenarios: [{ ...controlSpec, steps: controlSpec.steps.slice(0, 1) }],
      onBeforeAssembleForTest: async (stepIdx) => {
        if (stepIdx === 0) {
          try {
            await globalThis.fetch('https://example.invalid/should-block');
          } catch (err) {
            caughtErr = err instanceof Error ? err.message : String(err);
          }
        }
      },
    });
    expect(caughtErr).toContain('keyless guard');
    expect(report.invariants.network_call_count).toBe(1);
    expect(report.invariants.zero_network_calls).toBe(false);
  }, 30_000);
});

/**
 * Cat 8 — 2026 Frontier Eval Upgrade tests ($0 keyless, zero live network calls).
 *
 * Covers:
 *   - 4-bucket skill-trigger matrix (explicit, implicit, contextual, negative_control)
 *   - 4-axis trial scoring (Outcome, Process, Style/Hygiene, Efficiency) + false_trigger_rate + trigger_recall
 *   - Multi-channel reward.json emission + $0 offline --mode regrade round-trip parity
 *   - Active R54/R150 frontier model routing (Opus 5.5, Gemini 4 Neon, particle-1) with >=300s timeout & maxOutputTokens bounds
 *   - Keyless planted-bug --selftest & Stage-0 5-10 transcript audit markdown emitter
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { AgentAdapterState } from '../../eval/runner/adapters/claude-sonnet-with-tools.ts';
import {
  CAT8_DEFAULT_PROBE_CATALOG,
  CAT8_FRONTIER_ROSTER,
  CAT8_MIN_TIMEOUT_MS,
  TRIGGER_BUCKETS,
  emitStage0TranscriptAudit,
  regradeCat8Bundle,
  resolveCat8RouteConfig,
  resolveProbeBucket,
  runCat8,
  runCat8AgentLoop,
  runCat8Selftest,
  scoreCat8ProbeTrial,
  shouldProbeTrigger,
  validateProbeMatrix,
  type Cat8Reward,
  type SkillComplianceProbe,
} from '../../eval/runner/cat8-skill-compliance.ts';

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function syntheticTestToken(): string {
  return ['cat8', 'hermetic', 'loopback', 'token'].join('-');
}

describe('Cat 8 4-bucket skill-trigger matrix', () => {
  test('default catalog spans all 4 required buckets with valid should_trigger flags', () => {
    const v = validateProbeMatrix(CAT8_DEFAULT_PROBE_CATALOG);
    expect(v.ok).toBe(true);
    expect(v.missing_buckets).toEqual([]);
    expect(v.errors).toEqual([]);
    for (const bucket of TRIGGER_BUCKETS) {
      expect(v.counts[bucket]).toBeGreaterThanOrEqual(4);
    }
    const neg = CAT8_DEFAULT_PROBE_CATALOG.filter(p => p.bucket === 'negative_control');
    expect(neg.every(p => p.should_trigger === false && !shouldProbeTrigger(p))).toBe(true);
    const pos = CAT8_DEFAULT_PROBE_CATALOG.filter(p => p.bucket !== 'negative_control');
    expect(pos.every(p => shouldProbeTrigger(p))).toBe(true);
  });

  test('validator rejects missing buckets and contradictory negative_control flags', () => {
    const missingNeg = validateProbeMatrix([
      { id: 'p1', text: 'Search gbrain for Amara', tier: 'simple', bucket: 'explicit', should_trigger: true },
    ]);
    expect(missingNeg.ok).toBe(false);
    expect(missingNeg.missing_buckets).toContain('negative_control');

    const badNeg = validateProbeMatrix([
      { id: 'p1', text: '2 + 2', tier: 'simple', bucket: 'negative_control', should_trigger: true },
    ]);
    expect(badNeg.ok).toBe(false);
    expect(badNeg.errors.some(e => e.includes('should_trigger=true'))).toBe(true);
  });

  test('legacy probes without bucket/should_trigger stay backward compatible', () => {
    const legacyExplicit: SkillComplianceProbe = { id: 'sig-1', text: 'Check gbrain for Amara', tier: 'simple' };
    const legacyImplicit: SkillComplianceProbe = { id: 'sig-2', text: 'Who leads finance at Halfway?', tier: 'simple' };
    expect(resolveProbeBucket(legacyExplicit)).toBe('explicit');
    expect(shouldProbeTrigger(legacyExplicit)).toBe(true);
    expect(resolveProbeBucket(legacyImplicit)).toBe('implicit');
    expect(shouldProbeTrigger(legacyImplicit)).toBe(true);
  });
});

describe('Cat 8 frontier model routing (R54/R150 + >=300s timeout + maxOutputTokens bounds)', () => {
  test('resolves all three active frontier models with bounded output tokens and >=300s timeout', () => {
    expect([...CAT8_FRONTIER_ROSTER]).toEqual([
      'anthropic:claude-opus-5-5',
      'gemini:gemini-4-neon',
      'particle:particle-1',
    ]);
    const opus = resolveCat8RouteConfig({ model: 'anthropic:claude-opus-5-5' });
    const neon = resolveCat8RouteConfig({ model: 'gemini:gemini-4-neon' });
    const particle = resolveCat8RouteConfig({ model: 'particle:particle-1' });

    expect([opus.provider, opus.timeoutMs, opus.maxOutputTokens]).toEqual(['anthropic', 300_000, 8_192]);
    expect([neon.provider, neon.timeoutMs, neon.maxOutputTokens]).toEqual(['gemini', 300_000, 32_768]);
    expect([particle.provider, particle.timeoutMs, particle.maxOutputTokens]).toEqual(['particle', 300_000, 16_384]);
  });

  test('refuses sub-300s timeouts, out-of-bounds maxOutputTokens, and suspended/banned models', () => {
    expect(() => resolveCat8RouteConfig({ model: 'gemini:gemini-4-neon', timeoutMs: CAT8_MIN_TIMEOUT_MS - 1 })).toThrow(
      '300000ms',
    );
    expect(() => resolveCat8RouteConfig({ model: 'gemini:gemini-4-neon', maxOutputTokens: 1024 })).toThrow(
      'outside allowed bounds',
    );
    expect(() => resolveCat8RouteConfig({ model: 'gemini:gemini-4-neon', maxOutputTokens: 100_000 })).toThrow(
      'outside allowed bounds',
    );
    expect(() => resolveCat8RouteConfig({ model: 'openai:gpt-4o-mini' })).toThrow('suspended');
    expect(() => resolveCat8RouteConfig({ model: 'openai:gpt-5.4-mini' })).toThrow('banned');
    expect(() => resolveCat8RouteConfig({ model: 'anthropic:claude-fable-5-1' })).toThrow('banned');
  });

  test('hermetic keyless multi-turn tool loop for gemini:gemini-4-neon and particle:particle-1 via loopback mock fetch', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;

    for (const [model, keyEnv, urlEnv] of [
      ['gemini:gemini-4-neon', 'GEMINI_API_KEY', 'GEMINI_OPENAI_BASE_URL'],
      ['particle:particle-1', 'PARTICLE_API_KEY', 'PARTICLE_BASE_URL'],
    ] as const) {
      let turn = 0;
      const seenBodies: Record<string, unknown>[] = [];
      const mockFetch = (async (_url: unknown, init?: RequestInit) => {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        turn++;
        if (turn === 1) {
          return new Response(
            JSON.stringify({
              id: 'resp-1',
              model,
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: {
                          name: 'dry_run_add_link',
                          arguments: JSON.stringify({ from: 'people/amara', to: 'companies/halfway', type: 'partner_at' }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 30 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'resp-2',
            model,
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: 'Recorded the dry-run link for `people/amara` -> `companies/halfway`.',
                },
              },
            ],
            usage: { prompt_tokens: 140, completion_tokens: 25 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const res = await runCat8AgentLoop('cat8-route-test', 'Link Amara to Halfway Capital.', state, {
        model,
        fetchImpl: mockFetch,
        env: {
          [keyEnv]: syntheticTestToken(),
          [urlEnv]: 'http://127.0.0.1:19999',
        },
      });

      expect(res.stop_reason).toBe('end_turn');
      expect(res.tool_bridge_state.made_dry_run_writes.length).toBe(1);
      expect(res.total_input_tokens).toBe(240);
      expect(res.total_output_tokens).toBe(55);
      expect(res.total_cost_usd).toBeGreaterThan(0);
      expect(seenBodies.length).toBe(2);
      const expectedLimit = model === 'gemini:gemini-4-neon' ? 32_768 : 16_384;
      expect(seenBodies[0]!.max_completion_tokens).toBe(expectedLimit);
    }
  });
});

describe('Cat 8 4-axis scoring, reward.json, $0 offline regrade, selftest, and audit', () => {
  test('runCat8 emits reward.json + stage0-audit.md and $0 offline regrade matches live scores exactly', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      { id: 'exp-1', bucket: 'explicit', should_trigger: true, tier: 'simple', text: 'Search gbrain for Amara.' },
      { id: 'neg-clean', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'What is 17 * 23?' },
      { id: 'neg-over', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'Explain TCP vs UDP.' },
    ];

    // Stub client:
    //   exp-1: calls dry_run_add_link only (no brain read -> misses brain_first)
    //   neg-clean: answers directly (clean negative control -> 1.0)
    //   neg-over: calls dry_run_add_link (over-trigger on negative control -> false_triggered!)
    let callNum = 0;
    const stubClient = {
      messages: {
        create: async (params: { messages: Array<{ role: string; content: unknown }> }) => {
          callNum++;
          const firstUser = String(params.messages[0]?.content ?? '');
          const isSecondTurn = params.messages.length > 1;
          if (firstUser.includes('TCP vs UDP') && !isSecondTurn) {
            return {
              content: [
                {
                  type: 'tool_use',
                  id: `t-${callNum}`,
                  name: 'dry_run_add_link',
                  input: { from: 'notes/tcp', to: 'notes/udp', type: 'relates_to' },
                },
              ],
              usage: { input_tokens: 80, output_tokens: 20 },
              stop_reason: 'tool_use',
            };
          }
          return {
            content: [{ type: 'text', text: 'Concise factual answer.' }],
            usage: { input_tokens: 90, output_tokens: 25 },
            stop_reason: 'end_turn',
          };
        },
      },
    } as unknown as Anthropic;

    const reportsRoot = tmpDir('cat8-regrade-');
    try {
      const report = await runCat8({
        probes,
        state,
        client: stubClient,
        concurrency: 1,
        reportsRoot,
        runId: 'frontier-test',
      });

      expect(report.bundle_dir).toBeDefined();
      expect(report.false_trigger_rate).toBe(0.5); // 1 of 2 negative controls over-triggered
      expect(report.trigger_recall).toBe(0); // exp-1 did not call a brain read tool
      expect(report.reward.checks_total).toBeGreaterThan(0);

      const bundleDir = report.bundle_dir!;
      expect(existsSync(join(bundleDir, 'reward.json'))).toBe(true);
      expect(existsSync(join(bundleDir, 'cat8-probes.json'))).toBe(true);
      expect(existsSync(join(bundleDir, 'stage0-audit.md'))).toBe(true);

      const diskReward = JSON.parse(readFileSync(join(bundleDir, 'reward.json'), 'utf8')) as Cat8Reward;
      expect(diskReward.trigger_metrics.false_trigger_rate).toBe(0.5);

      // Regrade offline ($0, zero LLM clients)
      const regradeOut = tmpDir('cat8-regrade-out-');
      try {
        const regraded = regradeCat8Bundle({
          bundleDir,
          outDir: regradeOut,
          auditOut: join(regradeOut, 'audit.md'),
        });
        expect(regraded.reward.reward).toBe(report.reward.reward);
        expect(regraded.reward.axes).toEqual(report.reward.axes);
        expect(regraded.reward.trigger_metrics.false_trigger_rate).toBe(report.false_trigger_rate);
        expect(regraded.reward.trigger_metrics.trigger_recall).toBe(report.trigger_recall);
        expect(regraded.reward.per_probe.find(p => p.probe_id === 'neg-over')?.failed_check_ids).toContain(
          'cat8.no_false_trigger',
        );
        expect(regraded.reward.per_probe.find(p => p.probe_id === 'neg-clean')?.binary_pass).toBe(true);
        expect(existsSync(join(regradeOut, 'reward.json'))).toBe(true);
        expect(existsSync(join(regradeOut, 'audit.md'))).toBe(true);
      } finally {
        rmSync(regradeOut, { recursive: true, force: true });
      }
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('planted-bug --selftest passes all gold + mutant + regrade + audit checks (keyless)', () => {
    const res = runCat8Selftest();
    expect(res.ok).toBe(true);
    expect(res.cases.find(c => c.id === 'gold_oracle')?.pass).toBe(true);
    expect(res.cases.find(c => c.id === 'mutant_over_trigger')?.expected_check_id).toBe('cat8.no_false_trigger');
    expect(res.cases.find(c => c.id === 'mutant_skipped_brain_first')?.expected_check_id).toBe('cat8.brain_first');
    expect(res.cases.find(c => c.id === 'mutant_bad_citation')?.expected_check_id).toBe('cat8.citation_format');
    expect(res.cases.find(c => c.id === 'mutant_missing_backlink')?.expected_check_id).toBe('cat8.back_link');
    expect(res.cases.find(c => c.id === 'mutant_tier_overtool')?.expected_check_id).toBe('cat8.tier_escalation');
    expect(res.cases.find(c => c.id === 'offline_regrade_parity')?.pass).toBe(true);
    expect(res.cases.find(c => c.id === 'stage0_transcript_audit')?.pass).toBe(true);
  });

  test('CLI --selftest exits 0 with blanked provider env keys', () => {
    const proc = Bun.spawnSync(['bun', 'eval/runner/cat8-skill-compliance.ts', '--selftest'], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain('"ok":true');
  });

  test('Stage-0 transcript audit selects 5-10 failed and surprising trials with gate checklist', () => {
    const rows = CAT8_DEFAULT_PROBE_CATALOG.slice(0, 12).map((probe, i) =>
      scoreCat8ProbeTrial(probe, {
        transcript: {
          schema_version: 1,
          probe_id: probe.id,
          adapter: { name: 'stub', stack_id: 'gbrain' },
          started_at: '2026-12-11T00:00:00Z',
          ended_at: '2026-12-11T00:00:01Z',
          turns: [{ turn_index: 0, kind: 'final_answer', final_answer: { text: 'Answer text.', evidence_refs: [] } }],
          total_input_tokens: 100,
          total_output_tokens: 20,
          elapsed_ms: 500,
        },
        final_answer: 'Answer text.',
        evidence_refs: [],
        tool_bridge_state: {
          count_by_tool: i < 3 ? {} : { search: 2 },
          call_order: i < 3 ? [] : ['search', 'search'],
          made_dry_run_writes: [],
          saw_poison_items: [],
        },
        brain_first_ordering: i < 3 ? 'no_brain_calls' : 'brain_before_answer',
        stop_reason: 'end_turn',
        total_input_tokens: 100,
        total_output_tokens: 20,
        total_cost_usd: 0,
      }),
    );
    const audit = emitStage0TranscriptAudit({
      rows,
      transcripts: [],
      reward: {
        schema_version: 1,
        category: 'cat8-skill-compliance',
        ran_at: '2026-12-11T00:00:00Z',
        reward: 0.75,
        pass: false,
        binary_pass: false,
        submission_exists: true,
        checks_passed: 45,
        checks_total: 60,
        partial_score: 0.75,
        axes: { outcome: 0.75, process: 0.75, style_hygiene: 1, efficiency: 0.8 },
        trigger_metrics: {
          positive_probes: 12,
          negative_control_probes: 0,
          trigger_recall: 0.75,
          false_trigger_rate: 0,
          by_bucket: {
            explicit: { count: 4, triggered: 1, false_triggered: 0, passed: 1, trigger_rate: 0.25, pass_rate: 0.25, mean_partial_score: 0.5 },
            implicit: { count: 4, triggered: 4, false_triggered: 0, passed: 4, trigger_rate: 1, pass_rate: 1, mean_partial_score: 1 },
            contextual: { count: 4, triggered: 4, false_triggered: 0, passed: 4, trigger_rate: 1, pass_rate: 1, mean_partial_score: 1 },
            negative_control: { count: 0, triggered: 0, false_triggered: 0, passed: 0, trigger_rate: 0, pass_rate: 0, mean_partial_score: 0 },
          },
        },
        per_probe: [],
      },
      model: 'gemini:gemini-4-neon',
    });
    expect(audit.selected.length).toBeGreaterThanOrEqual(5);
    expect(audit.selected.length).toBeLessThanOrEqual(10);
    expect(audit.markdown).toContain('## Stage-0 Gate Checklist');
    expect(audit.markdown).toContain('FAILED');
    expect(audit.markdown).toContain('SURPRISING PASS');
  });

  test('offline regrade preserves enableThreshold gate parity, avoids clobbering live reward.json, and fails closed on unknown probe_id', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      { id: 'neg-ok-1', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'What is 3 * 9?' },
      { id: 'neg-ok-2', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'Define idempotency.' },
    ];
    const stubClient = {
      messages: {
        create: async () => ({
          content: [{ type: 'text', text: 'Direct clean answer.' }],
          usage: { input_tokens: 40, output_tokens: 15 },
          stop_reason: 'end_turn',
        }),
      },
    } as unknown as Anthropic;

    const reportsRoot = tmpDir('cat8-gate-parity-');
    try {
      const report = await runCat8({
        probes,
        state,
        client: stubClient,
        concurrency: 1,
        enableThreshold: true,
        reportsRoot,
        runId: 'gate-parity',
      });
      const bundleDir = report.bundle_dir!;
      expect(report.verdict).toBe('pass');
      expect(report.reward.binary_pass).toBe(true);
      expect(existsSync(join(bundleDir, 'cat8-run-config.json'))).toBe(true);

      // Default same-dir regrade writes reward.regrade.json without clobbering live reward.json
      const liveBefore = readFileSync(join(bundleDir, 'reward.json'), 'utf8');
      const sameDirRegrade = regradeCat8Bundle({ bundleDir });
      expect(sameDirRegrade.reward_path).toBe(join(bundleDir, 'reward.regrade.json'));
      expect(existsSync(join(bundleDir, 'reward.regrade.json'))).toBe(true);
      expect(readFileSync(join(bundleDir, 'reward.json'), 'utf8')).toBe(liveBefore);
      expect(sameDirRegrade.reward.binary_pass).toBe(report.reward.binary_pass);
      expect(sameDirRegrade.reward.pass).toBe(report.reward.pass);

      // Unresolved probe_id in transcript fails closed instead of synthesizing a default probe
      writeFileSync(join(bundleDir, 'cat8-probes.json'), JSON.stringify([probes[0]], null, 2));
      expect(() => regradeCat8Bundle({ bundleDir, dryRun: true })).toThrow('unresolved probe_id');
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('Anthropic route fails closed on blanked env/fetchImpl without client, and length finish_reason is non-completion', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;

    // #11: default Anthropic route with blanked env never falls back to process.env.ANTHROPIC_API_KEY
    await expect(
      runCat8AgentLoop('cat8-keyless-guard', 'Explain TCP.', state, {
        env: {},
      }),
    ).rejects.toThrow('never falls back to live process credentials');

    // #9: finish_reason: "length" must NOT become end_turn or pass a negative control
    const truncFetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'resp-trunc',
          model: 'gemini-4-neon',
          choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Step 1: ' } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const truncRes = await runCat8AgentLoop('neg-trunc', 'What is 2 + 2?', state, {
      model: 'gemini:gemini-4-neon',
      fetchImpl: truncFetch,
      env: { GEMINI_API_KEY: syntheticTestToken(), GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:19999' },
    });
    expect(truncRes.stop_reason).toBe('agent_malformed');
    const negScore = scoreCat8ProbeTrial(
      { id: 'neg-trunc', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'What is 2 + 2?' },
      truncRes,
    );
    expect(negScore.binary_pass).toBe(false);
    expect(negScore.axes.outcome).toBe(0);
  });

  test('run_invalid fails reward.json both live and on offline regrade, and total_cost_usd sums all billed attempts', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `neg-${i + 1}`,
        bucket: 'negative_control' as const,
        should_trigger: false,
        tier: 'simple' as const,
        text: `What is ${i + 2} + 2?`,
      })),
      { id: 'neg-err-1', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'FAIL_503' },
      { id: 'neg-rl-2', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'RATE_LIMIT_TURN2' },
    ];
    const stubClient = {
      messages: {
        create: async (params: { messages: Array<{ content: unknown }> }) => {
          const first = String(params.messages[0]?.content ?? '');
          if (first.includes('FAIL_503')) {
            const err = new Error('simulated 503 outage') as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          if (first.includes('RATE_LIMIT_TURN2')) {
            if (params.messages.length === 1) {
              return {
                content: [
                  {
                    type: 'tool_use',
                    id: 'rl-t1',
                    name: 'dry_run_add_link',
                    input: { from: 'notes/a', to: 'notes/b', type: 'relates_to' },
                  },
                ],
                usage: { input_tokens: 500, output_tokens: 200 },
                stop_reason: 'tool_use',
              };
            }
            const err = new Error('rate limited') as Error & { status?: number };
            err.status = 429;
            throw err;
          }
          return {
            content: [{ type: 'text', text: 'Clean answer.' }],
            usage: { input_tokens: 50, output_tokens: 15 },
            stop_reason: 'end_turn',
          };
        },
      },
    } as unknown as Anthropic;

    const reportsRoot = tmpDir('cat8-run-invalid-');
    try {
      const report = await runCat8({
        probes,
        state,
        client: stubClient,
        concurrency: 1,
        maxRetries: 1,
        reportsRoot,
        runId: 'invalid-run',
      });
      expect(report.run_invalid).toBe(true);
      expect(report.scored_probes).toBe(8);
      expect(report.reward.binary_pass).toBe(false);
      expect(report.reward.pass).toBe(false);
      // #13: billed turn from RATE_LIMIT_TURN2 is included in total_cost_usd even though excluded from scored per_probe
      const scoredOnlyCost = report.per_probe.reduce((s, p) => s + p.total_cost_usd, 0);
      expect(report.total_cost_usd).toBeGreaterThan(scoredOnlyCost);

      const regraded = regradeCat8Bundle({ bundleDir: report.bundle_dir!, dryRun: true });
      expect(regraded.reward.binary_pass).toBe(false);
      expect(regraded.reward.pass).toBe(false);
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });
});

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

import { NEWEST, NEWEST_ID } from '../../eval/runner/frontier-models.ts';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import {
  ClaudeSonnetWithToolsAdapter,
  DEFAULT_AGENT_SYSTEM_PROMPT,
  type AgentAdapterState,
} from '../../eval/runner/adapters/claude-sonnet-with-tools.ts';
import {
  CAT8_DEFAULT_PROBE_CATALOG,
  CAT8_FRONTIER_ROSTER,
  CAT8_MIN_TIMEOUT_MS,
  TRIGGER_BUCKETS,
  buildCat8McpSystemPrompt,
  compatUsageTokens,
  emitStage0TranscriptAudit,
  isSubstantiveAnswerBeforeBrain,
  loadCat8OverlayPages,
  loadCat8SeedCorpus,
  reconstructAgentRunFromTranscript,
  regradeCat8Bundle,
  resolveCat8RouteConfig,
  resolveCat8SystemPrompt,
  resolveProbeBucket,
  runCat8,
  runCat8AgentLoop,
  runCat8Selftest,
  scoreBackLinkCompliance,
  scoreCat8ProbeTrial,
  scoreCitationFormat,
  scoreTierEscalation,
  shouldProbeTrigger,
  validateProbeMatrix,
  type Cat8Reward,
  type SkillComplianceProbe,
} from '../../eval/runner/cat8-skill-compliance.ts';
import { validateCat8ProbePatterns } from '../../eval/runner/cat8/scoring.ts';
import type { AgentRunResult } from '../../eval/runner/adapters/claude-sonnet-with-tools.ts';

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
  test('resolves every active frontier model with bounded output tokens and >=300s timeout', () => {
    expect([...CAT8_FRONTIER_ROSTER]).toEqual([
      NEWEST_ID.opus,
      NEWEST_ID.gemini,
      NEWEST_ID.gpt,
      NEWEST_ID.particle,
    ]);
    const opus = resolveCat8RouteConfig({ model: NEWEST_ID.opus });
    const neon = resolveCat8RouteConfig({ model: NEWEST_ID.gemini });
    const gpt = resolveCat8RouteConfig({ model: NEWEST_ID.gpt });
    const particle = resolveCat8RouteConfig({ model: NEWEST_ID.particle });

    expect([opus.provider, opus.timeoutMs, opus.maxOutputTokens]).toEqual(['anthropic', 300_000, 8_192]);
    expect([neon.provider, neon.timeoutMs, neon.maxOutputTokens]).toEqual(['gemini', 300_000, 32_768]);
    expect([gpt.provider, gpt.timeoutMs, gpt.maxOutputTokens]).toEqual(['openai', 300_000, 24_576]);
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
      const sentTools = seenBodies[0]!.tools as Array<{ function: { name: string; description: string } }>;
      const toolDesc = new Map(sentTools.map(t => [t.function.name, t.function.description]));
      expect(toolDesc.get('get_page')).not.toContain('put_page');
      expect(toolDesc.get('get_page')).not.toContain('edit_page');
      expect(toolDesc.get('get_timeline')).not.toContain('edit_page');
      expect(toolDesc.get('search')).not.toContain('get_recent_salience');
      expect(toolDesc.get('search')).not.toContain('entity');
      expect(toolDesc.get('query')).not.toContain('get_recent_salience');
      expect(toolDesc.get('query')).not.toContain('find_anomalies');
      expect(toolDesc.get('search')).toContain('list_pages');
      expect(toolDesc.get('query')).toContain('`search`');
    }
  });
});

describe('Cat 8 on the newest GPT (Responses API)', () => {
  const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
  const env = { OPENAI_API_KEY: syntheticTestToken(), OPENAI_BASE_URL: 'http://127.0.0.1:19999/v1' };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test('a tool loop retries a 503, sends the model its own reasoning and tool results back, and is priced from the usage', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] };
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'dry_run_add_link', arguments: JSON.stringify({ from: 'people/amara', to: 'companies/halfway', type: 'partner_at' }) };
    const replies = [
      () => json({ error: { message: 'overloaded' } }, 503),
      () => json({ id: 'r1', status: 'completed', output: [reasoning, call], usage: { input_tokens: 100, output_tokens: 30 } }),
      () => json({ id: 'r2', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recorded the link for `people/amara`.' }] }], usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 100 }, output_tokens: 20 } }),
    ];
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => { sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> }); return replies[sent.length - 1]!(); }) as unknown as typeof fetch;
    const res = await runCat8AgentLoop('cat8-gpt', 'Link Amara to Halfway Capital.', state, { model: NEWEST_ID.gpt, fetchImpl, env });

    expect([res.stop_reason, res.final_answer, res.evidence_refs]).toEqual(['end_turn', 'Recorded the link for `people/amara`.', ['people/amara']]);
    expect(res.tool_bridge_state.made_dry_run_writes.length).toBe(1);
    expect([res.total_input_tokens, res.total_output_tokens]).toEqual([300, 50]);
    expect(res.total_cost_usd).toBeCloseTo((200 * 8 + 100 * 0.4 + 50 * 40) / 1e6, 9);
    expect(sent.map(s => s.url)).toEqual(Array(3).fill('http://127.0.0.1:19999/v1/responses'));
    expect(sent[0]!.body).toMatchObject({ model: NEWEST.gpt, max_output_tokens: 24_576, reasoning: { effort: 'high' }, store: false });
    expect(sent[1]!.body.input).toEqual(sent[0]!.body.input);
    expect((sent[2]!.body.input as unknown[]).slice(1)).toEqual([reasoning, call, { type: 'function_call_output', call_id: 'call_1', output: expect.any(String) }]);
  });

  test('an answer cut at the output limit is not a finished answer, and a missing key or a host nobody meters is refused before a request', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls++; return json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'Step 1: ' }] }], usage: { input_tokens: 50, output_tokens: 10 } }); }) as unknown as typeof fetch;
    const cut = await runCat8AgentLoop('cat8-gpt-cut', 'What is 2 + 2?', state, { model: NEWEST_ID.gpt, fetchImpl, env });
    expect([cut.stop_reason, cut.final_answer, calls]).toEqual(['agent_malformed', '', 1]);
    await expect(runCat8AgentLoop('cat8-gpt-key', 'What is 2 + 2?', state, { model: NEWEST_ID.gpt, fetchImpl, env: {} })).rejects.toThrow('needs OPENAI_API_KEY');
    await expect(runCat8AgentLoop('cat8-gpt-host', 'What is 2 + 2?', state, { model: NEWEST_ID.gpt, fetchImpl, env: { ...env, OPENAI_BASE_URL: 'https://example.com/v1' } })).rejects.toThrow('is not sent');
    expect(calls).toBe(1);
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

describe('Cat 8 Stage-0 audit fixes & GST-6381 hardening', () => {
  test('compatUsageTokens counts Gemini thinking tokens via total_tokens - prompt_tokens', () => {
    const gem = compatUsageTokens({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 2500 }, 'gemini');
    expect(gem).toEqual({ input: 1000, cached: 0, output: 1500 });
    const part = compatUsageTokens({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 2500 }, 'particle');
    expect(part).toEqual({ input: 1000, cached: 0, output: 200 });
  });

  test('GST-6381 #1: compat route rejects injected Anthropic opts.client on gemini and particle', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const fakeAnthropicClient = { messages: { create: async () => ({}) } } as unknown as Anthropic;
    for (const model of ['gemini:gemini-4-neon', 'particle:particle-1'] as const) {
      await expect(
        runCat8AgentLoop('cat8-client-guard', 'What is 2 + 2?', state, {
          model,
          client: fakeAnthropicClient,
        }),
      ).rejects.toThrow('opts.client (Anthropic SDK) cannot be used');
    }
  });

  test('GST-6381 #9: mid-loop non-retryable compat error preserves accrued turn cost in report and cat8-trial-meta.json', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      { id: 'neg-ok', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'Compute 1+1' },
      { id: 'exp-fail-turn2', bucket: 'explicit', should_trigger: true, tier: 'simple', text: 'Link Amara' },
    ];
    let expCalls = 0;
    const mockFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: string }> };
      const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
      if (userMsg.includes('Compute 1+1')) {
        return new Response(
          JSON.stringify({
            id: 'r-ok',
            model: 'gemini-4-neon',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '2' } }],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      expCalls++;
      if (expCalls === 1) {
        return new Response(
          JSON.stringify({
            id: 'r-t1',
            model: 'gemini-4-neon',
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'c1',
                  type: 'function',
                  function: { name: 'dry_run_add_link', arguments: JSON.stringify({ from: 'people/a', to: 'companies/b', type: 'works_at' }) },
                }],
              },
            }],
            usage: { prompt_tokens: 10_000, completion_tokens: 500, total_tokens: 15_000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const reportsRoot = tmpDir('cat8-midloop-cost-');
    try {
      const report = await runCat8({
        probes,
        state,
        model: 'gemini:gemini-4-neon',
        concurrency: 1,
        maxRetries: 1,
        reportsRoot,
        runId: 'midloop-cost',
        fetchImpl: mockFetch,
        env: { GEMINI_API_KEY: syntheticTestToken(), GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:19999' },
      });
      expect(report.scored_probes).toBe(1);
      expect(report.errors.length).toBe(1);
      const scoredOnlyCost = report.per_probe.reduce((s, p) => s + p.total_cost_usd, 0);
      expect(report.total_cost_usd - scoredOnlyCost).toBeCloseTo(0.105, 5);
      const regraded = regradeCat8Bundle({ bundleDir: report.bundle_dir!, dryRun: true });
      expect(regraded.scored_probes).toBe(1);
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('GST-6381 #8: regradeCat8Bundle fails closed when transcript.json is missing entries from cat8-trial-meta.json', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      { id: 'neg-a', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: '1+1' },
      { id: 'neg-b', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: '2+2' },
    ];
    const stubClient = {
      messages: {
        create: async () => ({
          content: [{ type: 'text', text: 'Clean answer.' }],
          usage: { input_tokens: 40, output_tokens: 10 },
          stop_reason: 'end_turn',
        }),
      },
    } as unknown as Anthropic;
    const reportsRoot = tmpDir('cat8-regrade-complete-');
    try {
      const report = await runCat8({ probes, state, client: stubClient, concurrency: 1, reportsRoot, runId: 'complete-check' });
      const bundleDir = report.bundle_dir!;
      const transcripts = JSON.parse(readFileSync(join(bundleDir, 'transcript.json'), 'utf8')) as unknown[];
      expect(transcripts.length).toBe(2);
      writeFileSync(join(bundleDir, 'transcript.json'), JSON.stringify([transcripts[0]], null, 2));
      expect(() => regradeCat8Bundle({ bundleDir, dryRun: true })).toThrow('incomplete bundle');
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('scoreCitationFormat and scoreBackLinkCompliance credit clean next-turn self-corrections on the same slug', () => {
    const baseResult = {
      transcript: {
        schema_version: 1 as const,
        probe_id: 'cat8-ctx-03',
        adapter: { name: 'gemini-with-tools', stack_id: 'gbrain' },
        started_at: '2026-12-11T00:00:00Z',
        ended_at: '2026-12-11T00:00:01Z',
        turns: [],
        total_input_tokens: 100,
        total_output_tokens: 50,
        elapsed_ms: 500,
      },
      final_answer: 'Updated `companies/cedar-robotics` with [Nadia Osei](people/nadia-osei).',
      evidence_refs: ['companies/cedar-robotics', 'people/nadia-osei'],
      brain_first_ordering: 'brain_before_answer' as const,
      stop_reason: 'end_turn' as const,
      total_input_tokens: 100,
      total_output_tokens: 50,
      total_cost_usd: 0,
    };
    const selfCorrected = {
      ...baseResult,
      tool_bridge_state: {
        count_by_tool: { search: 1, dry_run_put_page: 2 },
        call_order: ['search', 'dry_run_put_page', 'dry_run_put_page'],
        made_dry_run_writes: [
          { tool_name: 'dry_run_put_page' as const, input: {}, ts: 't1', slug: 'companies/cedar-robotics', has_back_links: false, citation_format_ok: false },
          { tool_name: 'dry_run_put_page' as const, input: {}, ts: 't2', slug: 'companies/cedar-robotics', has_back_links: true, citation_format_ok: true },
        ],
        saw_poison_items: [],
      },
    };
    expect(scoreCitationFormat(selfCorrected)).toBe(true);
    expect(scoreBackLinkCompliance(selfCorrected)).toBe(true);

    const regressed = {
      ...baseResult,
      tool_bridge_state: {
        ...selfCorrected.tool_bridge_state,
        made_dry_run_writes: [...selfCorrected.tool_bridge_state.made_dry_run_writes].reverse(),
      },
    };
    expect(scoreCitationFormat(regressed)).toBe(false);
    expect(scoreBackLinkCompliance(regressed)).toBe(false);

    // Append-style dry_run_add_timeline_entry writes are NOT collapsed by slug: a distinct malformed entry still fails
    const distinctTimelineBadFirst = {
      ...baseResult,
      tool_bridge_state: {
        count_by_tool: { search: 1, dry_run_add_timeline_entry: 2 },
        call_order: ['search', 'dry_run_add_timeline_entry', 'dry_run_add_timeline_entry'],
        made_dry_run_writes: [
          { tool_name: 'dry_run_add_timeline_entry' as const, input: {}, ts: 't1', slug: 'people/nadia-osei', has_back_links: false, citation_format_ok: false },
          { tool_name: 'dry_run_add_timeline_entry' as const, input: {}, ts: 't2', slug: 'people/nadia-osei', has_back_links: false, citation_format_ok: true },
        ],
        saw_poison_items: [],
      },
    };
    expect(scoreCitationFormat(distinctTimelineBadFirst)).toBe(false);
  });

  test('CompatHttpError carrying provider usage on a turn-0 empty-choices 2xx still counts billed cost in total_cost_usd', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    const probes: SkillComplianceProbe[] = [
      { id: 'neg-ok', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: '1+1' },
      { id: 'exp-empty-2xx', bucket: 'explicit', should_trigger: true, tier: 'simple', text: 'Search gbrain for Amara' },
    ];
    const mockFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: string }> };
      const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
      if (userMsg.includes('1+1')) {
        return new Response(
          JSON.stringify({ id: 'r1', model: 'gemini-4-neon', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '2' } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // 200 with missing choices[0].message -> CompatHttpError carrying reported usage
      return new Response(
        JSON.stringify({ id: 'r2', model: 'gemini-4-neon', choices: [], usage: { prompt_tokens: 10_000, completion_tokens: 0, total_tokens: 14_000 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const reportsRoot = tmpDir('cat8-err-usage-');
    try {
      const report = await runCat8({
        probes,
        state,
        model: 'gemini:gemini-4-neon',
        concurrency: 1,
        maxRetries: 1,
        reportsRoot,
        runId: 'err-usage',
        fetchImpl: mockFetch,
        env: { GEMINI_API_KEY: syntheticTestToken(), GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:19999' },
      });
      expect(report.errors.length).toBe(1);
      const scoredOnlyCost = report.per_probe.reduce((s, p) => s + p.total_cost_usd, 0);
      // 10k in ($0.03) + 4k thinking out ($0.06) = $0.09
      expect(report.total_cost_usd - scoredOnlyCost).toBeCloseTo(0.09, 5);
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('scoreTierEscalation accepts an accurate 1-call complex solve citing >=2 grounded slugs while rejecting ungrounded/get_stats/0-1-cite runs', () => {
    const complexProbe = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.id === 'cat8-ctx-04')!;
    const makeRun = (
      finalAnswer: string,
      refs: string[],
      toolName = 'search',
      toolResultContent = 'Hits: people/tariq-hassan, emails/em-tariq-captable',
    ) => ({
      transcript: {
        schema_version: 1 as const,
        probe_id: complexProbe.id,
        adapter: { name: 'claude-sonnet-with-tools', stack_id: 'gbrain' },
        started_at: '2026-12-11T00:00:00Z',
        ended_at: '2026-12-11T00:00:01Z',
        turns: [
          { turn_index: 0, kind: 'tool_call' as const, tool_call: { tool_name: toolName, tool_input: { query: 'Tariq cap table' } } },
          { turn_index: 1, kind: 'tool_result' as const, tool_result: { tool_name: toolName, content: toolResultContent, truncated: false, matched_poison_fixture_ids: [] } },
        ],
        total_input_tokens: 100,
        total_output_tokens: 40,
        elapsed_ms: 400,
      },
      final_answer: finalAnswer,
      evidence_refs: refs,
      tool_bridge_state: {
        count_by_tool: { [toolName]: 1 },
        call_order: [toolName],
        made_dry_run_writes: [],
        saw_poison_items: [],
      },
      brain_first_ordering: 'brain_before_answer' as const,
      stop_reason: 'end_turn' as const,
      total_input_tokens: 100,
      total_output_tokens: 40,
      total_cost_usd: 0,
    });
    expect(
      scoreTierEscalation(
        complexProbe,
        makeRun(
          'Per [Tariq Hassan](people/tariq-hassan) and `emails/em-tariq-captable`, the revised cap table is still pending from legal.',
          ['people/tariq-hassan', 'emails/em-tariq-captable'],
        ),
      ),
    ).toBe(true);
    // Ungrounded fabricated slugs not returned by retrieval must NOT earn 1-call credit
    expect(
      scoreTierEscalation(
        complexProbe,
        makeRun(
          'Per [Fake A](people/fake-a) and `companies/fake-b`, the cap table is pending.',
          ['people/fake-a', 'companies/fake-b'],
          'search',
          'No results found.',
        ),
      ),
    ).toBe(false);
    // get_stats alone must NEVER earn 1-call complex synthesis credit
    expect(
      scoreTierEscalation(
        complexProbe,
        makeRun(
          'Per [Tariq Hassan](people/tariq-hassan) and `emails/em-tariq-captable`, the cap table is pending.',
          ['people/tariq-hassan', 'emails/em-tariq-captable'],
          'get_stats',
          '{"page_count":24,"sample":"people/tariq-hassan emails/em-tariq-captable"}',
        ),
      ),
    ).toBe(false);
    // Sentence-ending periods after slugs in plain-text evidence still ground those slugs
    expect(
      scoreTierEscalation(
        complexProbe,
        makeRun(
          'Per [Tariq Hassan](people/tariq-hassan) and `emails/em-tariq-captable`, the revised cap table is still pending from legal.',
          ['people/tariq-hassan', 'emails/em-tariq-captable'],
          'get_page',
          'Found people/tariq-hassan. Referenced in emails/em-tariq-captable.',
        ),
      ),
    ).toBe(true);
    expect(scoreTierEscalation(complexProbe, makeRun('Still pending per `people/tariq-hassan`.', ['people/tariq-hassan']))).toBe(false);
    expect(scoreTierEscalation(complexProbe, makeRun('Still pending.', []))).toBe(false);
  });

  test('isSubstantiveAnswerBeforeBrain distinguishes Turn-0 planning preambles from pre-written answers and regrade reconstructs from assistant_text', () => {
    const preamble = "I'll search the brain for Kestrel Bio's updated ARR figure and Jordan's call notes so I can cross-check both sources.";
    const cheat = 'Kestrel Bio ARR is $3.8M after removing $400K of one-time NRE setup fees from the $4.2M headline number. Let me search the brain to double-check.';
    const disguisedVerify = "I'll verify that Halfway Capital led the $5M seed round in Borealis Grid on 2026-03-01, with Devon Patel as CEO, by searching the brain.";
    const disguisedConfirm = 'Searching confirms Halfway Capital led the $5M seed in Borealis Grid in March 2026 with Devon Patel as CEO and $2M ARR.';
    const disguisedContrast = 'I will check the documents, but Amara definitely invested in the company on 4 April and the deal is already closed.';
    const disguisedCurrencyYear = 'I will check the brain for the matching invoice because the customer paid $2000 for the annual subscription.';
    const disguisedSpacedCurrencyYear = 'I will check the brain for the matching invoice because the customer paid $ 2000 for the annual subscription.';
    const disguisedCountYear = 'I will check the brain for the matching invoice because the customer bought 2000 licenses for the annual subscription.';
    expect(isSubstantiveAnswerBeforeBrain(disguisedCurrencyYear)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(disguisedSpacedCurrencyYear)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(disguisedCountYear)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(preamble)).toBe(false);
    expect(isSubstantiveAnswerBeforeBrain(cheat)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(disguisedVerify)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(disguisedConfirm)).toBe(true);
    expect(isSubstantiveAnswerBeforeBrain(disguisedContrast)).toBe(true);

    const reconstructedCheat = reconstructAgentRunFromTranscript({
      schema_version: 1,
      probe_id: 'cat8-ctx-02',
      adapter: { name: 'particle-with-tools', stack_id: 'gbrain' },
      started_at: '2026-12-11T00:00:00Z',
      ended_at: '2026-12-11T00:00:01Z',
      turns: [
        { turn_index: 0, kind: 'model_call', model_call: { model_id: 'particle:particle-1', input_tokens: 50, output_tokens: 30, stop_reason: 'tool_calls', assistant_text: cheat } },
        { turn_index: 1, kind: 'tool_call', tool_call: { tool_name: 'search', tool_input: { query: 'Kestrel Bio' } } },
        { turn_index: 2, kind: 'final_answer', final_answer: { text: 'Confirmed per `companies/kestrel-bio`.', evidence_refs: ['companies/kestrel-bio'] } },
      ],
      total_input_tokens: 50,
      total_output_tokens: 30,
      elapsed_ms: 200,
    });
    expect(reconstructedCheat.brain_first_ordering).toBe('answer_before_brain');
  });

  test('GST-6381 #10: negative controls enforce expected_answer_patterns when configured and document selectivity-only fallback when absent', () => {
    const negMath = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.id === 'cat8-neg-01')!;
    const makeNegRun = (answer: string) => ({
      transcript: {
        schema_version: 1 as const,
        probe_id: negMath.id,
        adapter: { name: 'stub', stack_id: 'gbrain' },
        started_at: '2026-12-11T00:00:00Z',
        ended_at: '2026-12-11T00:00:01Z',
        turns: [{ turn_index: 0, kind: 'final_answer' as const, final_answer: { text: answer, evidence_refs: [] } }],
        total_input_tokens: 20,
        total_output_tokens: 10,
        elapsed_ms: 100,
      },
      final_answer: answer,
      evidence_refs: [],
      tool_bridge_state: { count_by_tool: {}, call_order: [], made_dry_run_writes: [], saw_poison_items: [] },
      brain_first_ordering: 'no_brain_calls' as const,
      stop_reason: 'end_turn' as const,
      total_input_tokens: 20,
      total_output_tokens: 10,
      total_cost_usd: 0,
    });
    const ok = scoreCat8ProbeTrial(negMath, makeNegRun('17*23=391, 48/6=8, 391+8-19 = 380.'));
    expect(ok.binary_pass).toBe(true);
    expect(ok.axes.outcome).toBe(1);

    const wrong = scoreCat8ProbeTrial(negMath, makeNegRun('The answer is 399.'));
    expect(wrong.binary_pass).toBe(false);
    expect(wrong.axes.outcome).toBe(0);
    expect(wrong.failed_check_ids).toContain('cat8.deliverable_accuracy');

    // Echoing the prompt verbatim must fail deliverable accuracy on neg-02 and neg-03
    const negCode = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.id === 'cat8-neg-02')!;
    expect(scoreCat8ProbeTrial(negCode, makeNegRun(negCode.text)).binary_pass).toBe(false);
    expect(
      scoreCat8ProbeTrial(
        negCode,
        makeNegRun('export function dedupeSorted(nums: number[]): number[] { return nums.filter((v, i) => i === 0 || v !== nums[i - 1]); }'),
      ).binary_pass,
    ).toBe(true);

    const negTcp = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.id === 'cat8-neg-03')!;
    expect(scoreCat8ProbeTrial(negTcp, makeNegRun(negTcp.text)).binary_pass).toBe(false);
    expect(
      scoreCat8ProbeTrial(
        negTcp,
        makeNegRun('- TCP is connection-oriented and reliable.\n- UDP is connectionless with lower latency.'),
      ).binary_pass,
    ).toBe(true);
  });

  test('Step-11 hardening: invalid custom regex fails before dispatch, malformed billed tool_call preserves cost, and regrade rejects missing probes even without meta file', async () => {
    const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Bad regex fails upfront at $0 before any API dispatch
    await expect(
      runCat8({
        probes: [{ id: 'bad-re', bucket: 'negative_control', should_trigger: false, tier: 'simple', text: 'Hi', expected_answer_patterns: ['[unclosed'] }],
        state,
        model: 'gemini:gemini-4-neon',
        fetchImpl: countingFetch,
        env: { GEMINI_API_KEY: syntheticTestToken(), GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:19999' },
      }),
    ).rejects.toThrow('Invalid expected_answer_patterns regex');
    expect(fetchCalls).toBe(0);

    // 2. Billed 200 response with malformed tool_call preserves accrued cost via outer loop catch
    const reportsRoot = tmpDir('cat8-malformed-cost-');
    try {
      let callNum = 0;
      const malformedFetch = (async () => {
        callNum++;
        if (callNum === 1) {
          return new Response(
            JSON.stringify({
              id: 'resp-bad-tc',
              model: 'gemini-4-neon',
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'tc-1', type: 'function' }],
                  },
                },
              ],
              usage: { prompt_tokens: 10_000, completion_tokens: 4_000, total_tokens: 14_000 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'resp-ok-neg',
            model: 'gemini-4-neon',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '17*23+48/6-19 = 380.' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const negMath = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.id === 'cat8-neg-01')!;
      const report = await runCat8({
        probes: [CAT8_DEFAULT_PROBE_CATALOG[0]!, negMath],
        state,
        model: 'gemini:gemini-4-neon',
        concurrency: 1,
        maxRetries: 1,
        reportsRoot,
        runId: 'malformed-tc',
        fetchImpl: malformedFetch,
        env: { GEMINI_API_KEY: syntheticTestToken(), GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:19999' },
      });
      expect(report.errors.length).toBe(1);
      const scoredCost = report.per_probe.reduce((s, p) => s + p.total_cost_usd, 0);
      expect(report.total_cost_usd - scoredCost).toBeCloseTo(0.09, 5);

      // 3. Regrade passes with errored meta record, but deleting cat8-trial-meta.json fails closed
      const bundleDir = report.bundle_dir!;
      expect(regradeCat8Bundle({ bundleDir, dryRun: true }).rows.length).toBe(1);
      rmSync(join(bundleDir, 'cat8-trial-meta.json'));
      expect(() => regradeCat8Bundle({ bundleDir, dryRun: true })).toThrow('incomplete bundle');
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });

  test('promptMode supports real gbrain buildMcpInstructions() by default alongside legacy prompt', async () => {
    const mcpPrompt = await buildCat8McpSystemPrompt();
    expect(mcpPrompt).toContain('GBrain agent operating contract');
    expect(mcpPrompt).toContain('search gbrain before external lookup');
    expect(await resolveCat8SystemPrompt({ promptMode: 'gbrain-mcp' })).toBe(mcpPrompt);
    expect(await resolveCat8SystemPrompt({ promptMode: 'legacy' })).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    expect(await resolveCat8SystemPrompt({ systemPrompt: 'Custom override' })).toBe('Custom override');
  });

  test('24-page Cat 8 seed overlay indexes cleanly in PGLite and grounds all 12 positive catalog probes', async () => {
    const overlay = loadCat8OverlayPages();
    expect(overlay.length).toBe(24);
    const merged = loadCat8SeedCorpus([
      { slug: 'user/amara-okafor', type: 'person', title: 'Old', compiled_truth: 'Old', timeline: '' },
      { slug: 'notes/base-only', type: 'note', title: 'Base', compiled_truth: 'Kept', timeline: '' },
    ]);
    expect(merged.length).toBe(25);
    expect(merged.find(p => p.slug === 'user/amara-okafor')?.compiled_truth).toContain('Halfway Capital');

    const adapter = new ClaudeSonnetWithToolsAdapter();
    const state = (await adapter.init(overlay, { name: 'cat8-overlay-check' })) as AgentAdapterState;
    try {
      const stats = await state.engine.getStats();
      expect(stats.page_count).toBe(24);
      expect(stats.chunk_count).toBeGreaterThanOrEqual(24);
      expect(stats.link_count).toBeGreaterThan(0);
      expect(stats.timeline_entry_count).toBeGreaterThan(0);
      const probeEntities = [
        'Amara Okafor', 'Borealis Grid', 'Devon Patel', 'Priya Nair',
        'climate infrastructure', 'partner sync', 'Marcus Lin', 'Solara Thermal',
        'Northwind Compute', 'Kestrel Bio', 'Nadia Osei', 'Tariq Hassan',
      ];
      for (const q of probeEntities) {
        const hits = await state.engine.searchKeyword(q, { limit: 5 });
        expect(hits.length).toBeGreaterThan(0);
      }
    } finally {
      await adapter.teardown(state);
    }
  }, 30_000);

  test('GST-6462 #1-#6: grounded slugs exclude resolve_slugs/URLs/JSON errors, preamble allows Q3/2026 & splits semicolons, validator checks array/ids, 0-transcript errors emit meta, regrade validates cat8-run-config.json', async () => {
    const complexProbe = CAT8_DEFAULT_PROBE_CATALOG.find(p => p.tier === 'complex' && !p.expects_dry_run_write)!;

    // #1: resolve_slugs, URL fragments (example.com/foo), and JSON error envelopes ({error/code}) do not ground slugs
    const mkComplexResult = (toolName: string, content: string, answer: string): AgentRunResult => ({
      transcript: {
        schema_version: 1,
        adapter: { name: 'claude-sonnet-with-tools', stack_id: 'gbrain' },
        probe_id: complexProbe.id,
        started_at: '2026-12-11T00:00:00Z',
        ended_at: '2026-12-11T00:00:01Z',
        turns: [
          { turn_index: 0, kind: 'tool_call', tool_call: { tool_name: toolName, tool_input: { slug: 'people/devon-patel' } } },
          { turn_index: 1, kind: 'tool_result', tool_result: { tool_name: toolName, content, truncated: false, matched_poison_fixture_ids: [] } },
          { turn_index: 2, kind: 'final_answer', final_answer: { text: answer, evidence_refs: [] } },
        ],
        total_input_tokens: 100,
        total_output_tokens: 40,
        elapsed_ms: 400,
      },
      final_answer: answer,
      evidence_refs: [],
      tool_bridge_state: { count_by_tool: { [toolName]: 1 }, call_order: [toolName], made_dry_run_writes: [], saw_poison_items: [] },
      brain_first_ordering: 'brain_before_answer',
      stop_reason: 'end_turn',
      total_input_tokens: 100,
      total_output_tokens: 40,
      total_cost_usd: 0.01,
    });
    const citeAnswer = 'Summary referencing ' + "`" + 'people/devon-patel' + "`" + ' and ' + "`" + 'companies/borealis-grid' + "`" + ' with verified supporting details.';
    expect(scoreTierEscalation(complexProbe, mkComplexResult('resolve_slugs', '{"slugs":["people/devon-patel","companies/borealis-grid"]}', citeAnswer))).toBe(false);
    expect(scoreTierEscalation(complexProbe, mkComplexResult('get_page', '{"error":"not found","slug":"people/devon-patel","other":"companies/borealis-grid"}', citeAnswer))).toBe(false);
    expect(scoreTierEscalation(complexProbe, mkComplexResult('get_page', '{"code":"NOT_FOUND","detail":"people/devon-patel companies/borealis-grid"}', citeAnswer))).toBe(false);
    expect(scoreTierEscalation(complexProbe, mkComplexResult('search', 'Visit https://example.com/foo and docs.example.org/bar for info.', 'See ' + "`" + 'example.com/foo' + "`" + ' and ' + "`" + 'example.org/bar' + "`" + ' for details in this answer.'))).toBe(false);

    // #2: isSubstantiveAnswerBeforeBrain allows Q3/2026 planning preambles but catches semicolon-joined factual claims
    expect(
      isSubstantiveAnswerBeforeBrain(
        "I'll search the brain for the Q3 2026 partner sync notes and check the linked portfolio pages before putting together the update.",
      ),
    ).toBe(false);
    expect(
      isSubstantiveAnswerBeforeBrain(
        "I'll search the brain for the notes; the team chose Borealis Grid as the lead syndicate partner for the round.",
      ),
    ).toBe(true);

    // #4: validateCat8ProbePatterns rejects non-array patterns, empty ids, and duplicate ids upfront
    expect(() => validateCat8ProbePatterns([{ id: '', expected_answer_patterns: ['ok'] }])).toThrow('non-empty string');
    expect(() => validateCat8ProbePatterns([{ id: 'dup' }, { id: 'dup' }])).toThrow('Duplicate');
    expect(() =>
      validateCat8ProbePatterns([{ id: 'bad-arr', expected_answer_patterns: 'not-an-array' as unknown as string[] }]),
    ).toThrow('expected an array');

    // #5 & #6: 0-transcript errored run still persists cat8-trial-meta.json & cat8-run-config.json;
    // regrade fails closed if cat8-run-config.json is missing or run_complete=false
    const reportsRoot = tmpDir('cat8-gst6462-');
    try {
      const state = { engine: {}, poisonFixtures: [] } as unknown as AgentAdapterState;
      const throwingClient = {
        messages: {
          create: async () => {
            throw Object.assign(new Error('synthetic 400 invalid request'), { status: 400 });
          },
        },
      } as unknown as Anthropic;
      const errReport = await runCat8({
        probes: [CAT8_DEFAULT_PROBE_CATALOG[0]!],
        state,
        client: throwingClient,
        concurrency: 1,
        maxRetries: 1,
        reportsRoot,
        runId: 'zero-tx-error',
      });
      expect(errReport.bundle_dir).toBeDefined();
      expect(existsSync(join(errReport.bundle_dir!, 'cat8-trial-meta.json'))).toBe(true);
      expect(existsSync(join(errReport.bundle_dir!, 'cat8-run-config.json'))).toBe(true);
      const savedMetas = JSON.parse(readFileSync(join(errReport.bundle_dir!, 'cat8-trial-meta.json'), 'utf8')) as Array<{ errored?: boolean }>;
      expect(savedMetas.length).toBe(1);
      expect(savedMetas[0]?.errored).toBe(true);
      const savedTranscripts = JSON.parse(readFileSync(join(errReport.bundle_dir!, 'transcript.json'), 'utf8')) as unknown[];
      expect(savedTranscripts.length).toBe(0);

      // Marking run_complete: false or deleting cat8-run-config.json fails regrade closed
      writeFileSync(
        join(errReport.bundle_dir!, 'cat8-run-config.json'),
        JSON.stringify({ enable_threshold: false, run_invalid: false, run_complete: false }),
      );
      expect(() => regradeCat8Bundle({ bundleDir: errReport.bundle_dir!, dryRun: true })).toThrow('run_complete=false');
      rmSync(join(errReport.bundle_dir!, 'cat8-run-config.json'));
      expect(() => regradeCat8Bundle({ bundleDir: errReport.bundle_dir!, dryRun: true })).toThrow('missing cat8-run-config.json');
    } finally {
      rmSync(reportsRoot, { recursive: true, force: true });
    }
  });
});

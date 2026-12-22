/**
 * Keyless unit tests verifying R160 / GST-6480 openai:gpt-6.3-astra wiring:
 *   (a) gpt-6.3-astra / openai:gpt-6.3-astra pricing (short + long context + cache tiers) and routing
 *   (b) active default judges, nightly/SOTA adapters, frontier reasoning defaults, and R160_PANEL (preserving Carbon)
 *   (c) historical gpt-6.2-astra & gpt-6-astra pricing, R131_PANEL, and frozen campaign profiles remain untouched
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CHAT_PRICE_OVERRIDES, chatPrice, priceRequest, responseUsd } from '../../eval/runner/budget-ledger.ts';
import { DEFAULT_JUDGE_MODEL as SHARED_JUDGE } from '../../eval/runner/judge.ts';
import { DEFAULT_JUDGE_MODEL as CAT5_JUDGE } from '../../eval/runner/cat5-provenance.ts';
import { DEFAULT_JUDGE_MODEL as CAT9_JUDGE } from '../../eval/runner/cat9-workflows.ts';
import { DEFAULT_JUDGE_MODEL as CAT14_JUDGE } from '../../eval/runner/cat14-calibration.ts';
import { DEFAULT_JUDGE_MODEL as CAT15_JUDGE } from '../../eval/runner/cat15-propose-takes.ts';
import { cat40JudgeFor, judgeFor as nightlyJudgeFor } from '../../eval/runner/nightly/adapters.ts';
import { oracleJudge } from '../../eval/runner/sota/oracle.ts';
import { leaderJudge } from '../../eval/runner/sota/leader.ts';
import {
  ACTIVE_BACKUP_PANEL,
  ACTIVE_PANEL,
  R131_PANEL,
  R138_BACKUP_PANEL,
  R160_BACKUP_PANEL,
  R160_PANEL,
  activePanelFor,
  familyOf,
  familyWeights,
  panelFor,
  panelJudgeCheck,
} from '../../eval/runner/stats/panel.ts';
import { route as panelRoute } from '../../eval/runner/stats/panel-run.ts';
import {
  CURRENT_GENERATION,
  FRONTIER_REASONING_DEFAULTS,
  assertReasoningLoopConfig,
  defaultModelProblem,
  defaultReasoningLoopConfig,
  getFrontierReasoningDefaults,
  isFrontierReasoningModel,
  judgeModelProblem,
  suspendedModelProblem,
} from '../../eval/runner/model-defaults.ts';
import {
  FRONTIER_REASONING_DEFAULTS as FRONTIER_EVAL_DEFAULTS,
  assertReasoningLoopConfig as frontierAssertReasoning,
  isFrontierReasoningModel as frontierIsReasoning,
} from '../../eval/runner/frontier-eval.ts';
import { suspendedCallProblem } from '../../eval/runner/suspended-models.ts';
import { acceptsTemperature, isOpenAIModel } from '../../eval/runner/openai-judge-shim.ts';
import {
  checkEffort,
  hasChatRoute,
  hasJudgeRoute,
  judgeKeyEnvFor,
  normalizeChatModel,
  sendsTemperature,
} from '../../eval/runner/memory-qa/qa-v2.ts';
import { provider as cat40Provider, runAgentText } from '../../eval/runner/cat40/loop.ts';
import { SUPPORTED_JUDGES as LIVE_RECALL_SUPPORTED_JUDGES, judgeFor as liveRecallJudgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { runKeylessSelftest } from '../../eval/runner/fleet-preflight.ts';
import { SESSION_START_DEFAULT_JUDGES, judgeForSubject } from '../../eval/runner/session-start-memory.ts';
import { PINNED_QUESTIONS_JUDGES, judgeFor as pinnedQuestionsJudgeFor } from '../../eval/runner/pinned-questions-paid.ts';

describe('gpt-6.3-astra pricing and routing (keyless)', () => {
  test('budget-ledger prices openai:gpt-6.3-astra at $8/$40/$0.40 with cache-write and >272k long-context tiers', () => {
    const p63 = chatPrice('openai:gpt-6.3-astra');
    const p62 = chatPrice('openai:gpt-6.2-astra');
    expect(p63).toEqual({
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 10,
      cache_write_12h: 20,
      long: {
        above_input_tokens: 272_000,
        input: 16,
        output: 60,
        cache_read: 0.8,
        cache_write: 20,
        cache_write_12h: 40,
      },
    });
    expect(p63).toEqual(p62);
    expect(chatPrice('openai:gpt-6.3-astra-2026-12-11')).toEqual(p63);
    expect(CHAT_PRICE_OVERRIDES['openai:gpt-6.3-astra']).toBeDefined();

    // Short prompt: 100k uncached input ($0.80) + 50k cached read ($0.02) + 10k output ($0.40) = $1.22
    const shortUsd = responseUsd('openai', 'gpt-6.3-astra', {
      usage: {
        prompt_tokens: 150_000,
        completion_tokens: 10_000,
        prompt_tokens_details: { cached_tokens: 50_000 },
      },
    });
    expect(shortUsd).toBeCloseTo(1.22, 6);

    // Long prompt (>272k): 300k uncached input ($4.80) + 10k output ($0.60) = $5.40
    const longUsd = responseUsd('openai', 'gpt-6.3-astra', {
      usage: {
        prompt_tokens: 300_000,
        completion_tokens: 10_000,
      },
    });
    expect(longUsd).toBeCloseTo(5.4, 6);

    // Request reservation succeeds cleanly without hitting any upstream
    const reqPrice = priceRequest('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: 'Score this answer.' }],
      max_completion_tokens: 2000,
      reasoning_effort: 'low',
    });
    expect(reqPrice).not.toBeNull();
    expect(reqPrice!.provider).toBe('openai');
    expect(reqPrice!.model).toBe('gpt-6.3-astra');
    expect(reqPrice!.input).toBe(8);
    expect(reqPrice!.output).toBe(40);
  });

  test('openai:gpt-6.3-astra is accepted and routable across judge shims, qa-v2, cat40, panel-run, and model-defaults', () => {
    expect(isOpenAIModel('gpt-6.3-astra')).toBe(true);
    expect(isOpenAIModel('openai:gpt-6.3-astra')).toBe(true);
    expect(acceptsTemperature('gpt-6.3-astra')).toBe(false);

    expect(normalizeChatModel('gpt-6.3-astra')).toBe('openai:gpt-6.3-astra');
    expect(hasChatRoute('openai:gpt-6.3-astra')).toBe(true);
    expect(hasJudgeRoute('openai:gpt-6.3-astra')).toBe(true);
    expect(judgeKeyEnvFor('gpt-6.3-astra')).toBe('OPENAI_API_KEY');
    expect(sendsTemperature('openai:gpt-6.3-astra')).toBe(false);
    expect(() => checkEffort('openai:gpt-6.3-astra', 'low')).not.toThrow();
    expect(() => checkEffort('openai:gpt-6.3-astra', 'high')).not.toThrow();

    expect(cat40Provider('gpt-6.3-astra')).toBe('openai');
    expect(familyOf('openai:gpt-6.3-astra')).toBe('openai');
    expect(familyOf('openrouter:openai/gpt-6.3-astra')).toBe('openai');

    const loopback = ['http://127.0.0.1', '9999'].join(':');
    const routed = panelRoute({ model: 'openai:gpt-6.3-astra', family: 'openai' }, 'prompt', loopback, {});
    expect(routed.url).toBe(`${loopback}/v1/chat/completions`);
    expect(routed.body).toMatchObject({ model: 'gpt-6.3-astra', reasoning_effort: 'low', store: false });

    expect(CURRENT_GENERATION).toContain('gpt-6.3-astra');
    expect(defaultModelProblem('gpt-6.3-astra')).toBeNull();
    expect(defaultModelProblem('openai:gpt-6.3-astra')).toBeNull();
    expect(judgeModelProblem('openai:gpt-6.3-astra')).toBeNull();
    expect(suspendedModelProblem('openai:gpt-6.3-astra')).toBeNull();
    expect(suspendedCallProblem('openai:gpt-6.3-astra', {})).toBeNull();
  });

  test('frontier-eval and model-defaults enforce reasoning-loop floors for gpt-6.3-astra and gpt-6.2-astra', () => {
    // pregate-literal: DEFAULT_JUDGE_MODEL=gpt-6.2-astra verifies historical gpt-6.2-astra reasoning-loop compatibility
    for (const id of ['gpt-6.3-astra', 'openai:gpt-6.3-astra', 'openrouter:openai/gpt-6.3-astra', 'gpt-6.2-astra', 'openai:gpt-6.2-astra']) {
      expect(isFrontierReasoningModel(id)).toBe(true);
      expect(frontierIsReasoning(id)).toBe(true);
      const defaults = getFrontierReasoningDefaults(id);
      expect(defaults).not.toBeNull();
      expect(defaults!.timeout_ms).toBeGreaterThanOrEqual(300_000);
      expect(defaults!.max_output_tokens).toBeGreaterThan(16_384);
      const cfg = defaultReasoningLoopConfig(id);
      expect(cfg).not.toBeNull();
      expect(assertReasoningLoopConfig(cfg!).is_reasoning_model).toBe(true);
      expect(frontierAssertReasoning(cfg!).is_reasoning_model).toBe(true);
    }
    expect(FRONTIER_EVAL_DEFAULTS['gpt-6.3-astra']).toEqual(FRONTIER_REASONING_DEFAULTS['gpt-6.3-astra']);
    expect(() =>
      assertReasoningLoopConfig({ model: 'openai:gpt-6.3-astra', timeout_ms: 60_000, max_output_tokens: 24_576, thinking_budget: 16_384 }),
    ).toThrow(/300000/);
  });
});

describe('active default judges and R160 panel resolve to gpt-6.3-astra', () => {
  test('shared judge and category default judges default to gpt-6.3-astra', () => {
    expect(SHARED_JUDGE).toBe('gpt-6.3-astra');
    expect(CAT5_JUDGE).toBe('gpt-6.3-astra');
    expect(CAT9_JUDGE).toBe('gpt-6.3-astra');
    expect(CAT14_JUDGE).toBe('gpt-6.3-astra');
    expect(CAT15_JUDGE).toBe('gpt-6.3-astra');
  });

  test('nightly and SOTA adapters route non-OpenAI readers to gpt-6.3-astra and OpenAI readers to Opus 5.5', () => {
    expect(nightlyJudgeFor('claude-opus-5-5')).toBe('openai:gpt-6.3-astra');
    expect(nightlyJudgeFor('gemini-4-neon')).toBe('openai:gpt-6.3-astra');
    expect(nightlyJudgeFor('particle-1')).toBe('openai:gpt-6.3-astra');
    expect(nightlyJudgeFor('gpt-6.2-sol')).toBe('anthropic:claude-opus-5-6');

    expect(cat40JudgeFor('claude-opus-5-5')).toBe('gpt-6.3-astra');
    expect(cat40JudgeFor('gemini-4-neon')).toBe('gpt-6.3-astra');
    expect(cat40JudgeFor('particle-1')).toBe('gpt-6.3-astra');
    expect(cat40JudgeFor('gpt-6.2-sol')).toBe('claude-opus-5-6');

    expect(oracleJudge('claude-opus-5-5')).toBe('openai:gpt-6.3-astra');
    expect(leaderJudge('gemini-4-neon')).toBe('openai:gpt-6.3-astra');
  });

  test('R160_PANEL / ACTIVE_PANEL seats openai:gpt-6.3-astra, enforces 3 distinct families, and uses Grok/Muse backups only', () => {
    expect(ACTIVE_PANEL.map(m => m.model)).toContain('openai:gpt-6.3-astra');
    expect(ACTIVE_BACKUP_PANEL).toEqual(R160_BACKUP_PANEL);
    expect(R160_BACKUP_PANEL.map(m => m.model)).toEqual(['xai:grok-4.7', 'meta:muse-spark-1.3']);
    expect(R160_PANEL.map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.3-astra',
      'anthropic:claude-opus-5-5',
    ]);
    expect(familyWeights(R160_PANEL)).toEqual({
      'gemini:gemini-4-neon': 0.5,
      'gemini:gemini-4-carbon': 0.5,
      'openai:gpt-6.3-astra': 1,
      'anthropic:claude-opus-5-5': 1,
    });
    // Opus check: Neon+Carbon share Google (1.0), Astra is OpenAI (1.0), so Grok (xai 1.0) auto-seats for 3 distinct families
    const opusPanel = activePanelFor('anthropic:claude-opus-5-5');
    expect(opusPanel.map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.3-astra',
      'xai:grok-4.7',
    ]);
    expect(new Set(opusPanel.map(m => m.family)).size).toBe(3);
    // Passing { panel: ACTIVE_PANEL } directly into panelFor enforces the same 3-family floor and R160 backups
    expect(panelFor('anthropic:claude-opus-5-5', 'family', { panel: ACTIVE_PANEL })).toEqual(opusPanel);
    expect(panelFor('anthropic:claude-opus-5-5', 'family', { panel: [...ACTIVE_PANEL] })).toEqual(opusPanel);
    expect(panelFor('anthropic:claude-opus-5-5', 'family', { panel: [...ACTIVE_PANEL].reverse() }).map(m => m.model).sort()).toEqual(opusPanel.map(m => m.model).sort());
    expect(() => activePanelFor('anthropic:claude-opus-5-5', 'family', { minFamilies: 2 })).toThrow(/at least 3 distinct provider families/);

    // Astra check: Neon+Carbon (google) + Opus (anthropic) + Grok (xai) = 3 distinct families
    expect(activePanelFor('openai:gpt-6.3-astra').map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'anthropic:claude-opus-5-6',
      'xai:grok-4.7',
    ]);
    // Neon check: Google excluded -> Astra + Opus + Grok = 3 distinct families without throwing
    expect(activePanelFor('gemini:gemini-4-neon').map(m => m.model)).toEqual([
      'openai:gpt-6.3-astra',
      'anthropic:claude-opus-5-6',
      'xai:grok-4.7',
    ]);
    // Excluding Google on an Opus check seats Grok + Muse (never deepseek-v4-pro)
    expect(
      activePanelFor('anthropic:claude-opus-5-5', 'family', { excludeFamilies: ['google'] }).map(m => m.model),
    ).toEqual(['openai:gpt-6.3-astra', 'xai:grok-4.7', 'meta:muse-spark-1.3']);

    // panelJudgeCheck with { panel: ACTIVE_PANEL } refuses 2-family rosters (Neon + Carbon + Astra without Grok)
    const twoFamilyVoters = [
      { model: 'gemini:gemini-4-neon', family: 'google' },
      { model: 'gemini:gemini-4-carbon', family: 'google' },
      { model: 'openai:gpt-6.3-astra', family: 'openai' },
    ];
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: `q${i}`,
      label: i < 50 ? 'yes' : 'no',
      votes: twoFamilyVoters.map(v => ({ model: v.model, label: i < 50 ? 'yes' : 'no', error: null })),
    }));
    const verdicts = new Map(items.map(it => [it.id, it.label]));
    const check = panelJudgeCheck({
      judge: 'anthropic:claude-opus-5-5',
      panelOptions: { panel: ACTIVE_PANEL },
      voters: twoFamilyVoters,
      labels: items,
      verdicts,
      classes: ['yes', 'no'],
      minPerClass: 10,
    });
    expect(check.passes).toBe(false);
    expect(check.failures.join(' ')).toContain('xai:grok-4.7');
  });

  test('live-recall SUPPORTED_JUDGES includes gpt-6.3-astra, cat40 error hints name gpt-6.3-astra, and fleet-preflight selftest passes keyless', async () => {
    expect(LIVE_RECALL_SUPPORTED_JUDGES).toContain('gpt-6.3-astra');
    await expect(runAgentText('gemini-4-neon', 's', 'u')).rejects.toThrow(/gpt-6.3-astra/);
    const selftest = await runKeylessSelftest();
    expect(selftest.ok).toBe(true);
  });
});

describe('historical gpt-6.2-astra and gpt-6-astra compatibility remains untouched', () => {
  test('budget-ledger and model-defaults preserve gpt-6.2-astra and gpt-6-astra byte-identically', () => {
    expect(chatPrice('openai:gpt-6.2-astra')).toEqual({
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 10,
      cache_write_12h: 20,
      long: {
        above_input_tokens: 272_000,
        input: 16,
        output: 60,
        cache_read: 0.8,
        cache_write: 20,
        cache_write_12h: 40,
      },
    });
    expect(chatPrice('openai:gpt-6-astra')).toEqual({
      input: 10,
      output: 50,
      cache_read: 1,
      cache_write: 12.5,
      cache_write_12h: 25,
      long: {
        above_input_tokens: 272_000,
        input: 20,
        output: 75,
        cache_read: 2,
        cache_write: 25,
        cache_write_12h: 50,
      },
    });
    expect(CURRENT_GENERATION).toContain('gpt-6.2-astra');
    expect(CURRENT_GENERATION).toContain('gpt-6-astra');
    expect(defaultModelProblem('openai:gpt-6.2-astra')).toBeNull();
    expect(defaultModelProblem('openai:gpt-6-astra')).toBeNull();
  });

  test('frozen R131_PANEL, live-recall legacy/r138 profiles, and published campaign judges stay immutable', () => {
    expect(R131_PANEL.map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.2-astra',
      'anthropic:claude-opus-5-5',
    ]);
    expect(panelFor('anthropic:claude-opus-5-5').map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.2-astra',
    ]);

    expect(liveRecallJudgeFor('claude-opus-5-5', 'legacy')).toBe('gpt-6-astra');
    expect(liveRecallJudgeFor('claude-opus-5-5', 'r138')).toBe('gpt-6.2-astra');
    expect(liveRecallJudgeFor('gemini-4-neon', 'r138')).toBe('gpt-6.2-astra');
    expect(liveRecallJudgeFor('gpt-6.2-sol', 'r138')).toBe('gemini-4-neon');

    // Frozen R138_BACKUP_PANEL preserves historical backup order for R131 replays
    expect(R138_BACKUP_PANEL.map(m => m.model)).toEqual(['xai:grok-4.7', 'deepseek:deepseek-v4-pro', 'meta:muse-spark-1.3']);
    expect(
      panelFor('anthropic:claude-opus-5-5', 'family', { excludeFamilies: ['google'], minFamilies: 3 }).map(m => m.model),
    ).toEqual(['openai:gpt-6.2-astra', 'xai:grok-4.7', 'deepseek:deepseek-v4-pro']);

    expect(SESSION_START_DEFAULT_JUDGES).toEqual(['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    expect(judgeForSubject('anthropic:claude-opus-5-5')).toBe('openai:gpt-6.2-astra');
    expect(PINNED_QUESTIONS_JUDGES).toEqual(['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5']);
    expect(pinnedQuestionsJudgeFor('anthropic:claude-opus-5-5')).toBe('openai:gpt-6.2-astra');

    // Check frozen lme-redis.ts statically (avoiding runtime import side effects on LME_REDIS_MANIFEST_DIR)
    const lmeRedisSrc = readFileSync(resolve(import.meta.dir, '../../eval/runner/batch/lme-redis.ts'), 'utf8');
    expect(lmeRedisSrc).toMatch(/astra:\s*\{\s*provider:\s*'openai',\s*model:\s*'gpt-6\.2-astra'/);

    // All 84 counted Q1 cells in q1-cells.json stay byte-identical (only non-counted SOTA-dev addon_cells move)
    const q1Json = JSON.parse(readFileSync(resolve(import.meta.dir, '../../eval/runner/q1/cells/q1-cells.json'), 'utf8'));
    const countedDigest = createHash('sha256').update(JSON.stringify(q1Json.cells)).digest('hex');
    expect(countedDigest).toBe('ce0d72a2f180ba28074d6575d71346c2f0347d66a56ebc5cd422c106e58b0acc');
  });
});

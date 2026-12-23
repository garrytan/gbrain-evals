/**
 * Keyless unit tests verifying anthropic:claude-opus-5-6 active frontier Opus wiring:
 *   (a) pricing ($4/$20/$0.20 cache read, $5 cache write), dated snapshot resolution, request reservation, and Anthropic request fitting
 *   (b) active FRONTIER_READERS, PRIMARY_MODELS, READER_WINDOWS, READER_TOKENIZERS, workload model rules, frontier reasoning defaults, and ACTIVE_PANEL
 *   (c) active nightly/SOTA/category defaults while preserving claude-opus-5-5 pricing, routing, frozen panels, and sealed campaign controls
 */
import { describe, expect, test } from 'bun:test';
import { CHAT_PRICE_OVERRIDES, chatPrice, priceRequest, responseUsd } from '../../eval/runner/budget-ledger.ts';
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
  underTestModelProblem,
} from '../../eval/runner/model-defaults.ts';
import { acceptsTemperature, isClaude5Family } from '../../eval/runner/openai-judge-shim.ts';
import { acceptsForcedToolChoice, fitAnthropicRequest, withThinkingRoom } from '../../eval/runner/anthropic-request.ts';
import { FRONTIER_READERS, READER_WINDOWS } from '../../eval/runner/systems/baselines.ts';
import { READER_TOKENIZERS, readerTokenizer } from '../../eval/runner/systems/render-v2.ts';
import { PRIMARY_MODELS } from '../../eval/runner/providers/openai-compatible.ts';
import { MODEL_CONFIG, modelRuleViolations } from '../../eval/workload-suites/run-config.ts';
import {
  ACTIVE_BACKUP_PANEL,
  ACTIVE_PANEL,
  R131_PANEL,
  R160_PANEL,
  R192_PANEL,
  activePanelFor,
  familyOf,
  familyWeights,
  panelFor,
} from '../../eval/runner/stats/panel.ts';
import { route as panelRoute } from '../../eval/runner/stats/panel-run.ts';
import { TIERS as NIGHTLY_TIERS } from '../../eval/runner/nightly/run.ts';
import { cat40JudgeFor, judgeFor as nightlyJudgeFor } from '../../eval/runner/nightly/adapters.ts';
import { AGREEMENT as NIGHTLY_AGREEMENT } from '../../eval/runner/nightly/report.ts';
import { READERS as SOTA_READERS, RS1_FROZEN_READERS } from '../../eval/runner/sota/scorecard.ts';
import { ORACLE_READERS, oracleJudge } from '../../eval/runner/sota/oracle.ts';
import { leaderJudge } from '../../eval/runner/sota/leader.ts';
import { COUNTED_READERS as Q1_COUNTED_READERS, SOTA_LEADER_JUDGES } from '../../eval/runner/q1/cells/definitions.ts';
import { DEFAULT_AGENT_MODEL } from '../../eval/runner/adapters/claude-sonnet-with-tools.ts';
import { DEFAULT_THINK_MODEL as CAT14_THINK } from '../../eval/runner/cat14-calibration.ts';
import { DEFAULT_EXTRACT_MODEL as CAT15_EXTRACT } from '../../eval/runner/cat15-propose-takes.ts';
import { DEFAULT_CHAT_MODEL as CAT20_CHAT } from '../../eval/runner/cat20-brainstorm.ts';
import { DEFAULT_THINK_MODEL as CAT25_THINK } from '../../eval/runner/cat25-trajectory-routing.ts';
import { THINK_MODEL as CAT29_THINK } from '../../eval/runner/cat29-think-vs-search.ts';
import { DISTILL_MODEL as CAT35_DISTILL } from '../../eval/runner/cat35-transcript-distill.ts';
import { DEFAULT_MODELS as CAT41_DEFAULT_MODELS } from '../../eval/runner/cat41-agent-operator.ts';
import { DEFAULT_THINK_MODEL as MEMORY_QA_THINK } from '../../eval/runner/memory-qa/run-systems.ts';
import {
  SUPPORTED_JUDGES as LIVE_RECALL_SUPPORTED_JUDGES,
  SUPPORTED_MODELS as LIVE_RECALL_SUPPORTED_MODELS,
} from '../../eval/runner/live-recall/task-judge.ts';
import { SPECS as LIVE_RECALL_SPECS } from '../../eval/runner/live-recall/task-scorecard.ts';
import { provider as cat40Provider, runAgentText } from '../../eval/runner/cat40/loop.ts';
import { hasChatRoute, hasJudgeRoute, judgeKeyEnvFor } from '../../eval/runner/memory-qa/qa-v2.ts';

describe('claude-opus-5-6 pricing and Anthropic request handling (keyless)', () => {
  test('budget-ledger prices anthropic:claude-opus-5-6 at $4/$20/$0.20 cache read with $5 cache write and dated snapshots', () => {
    const p56 = chatPrice('anthropic:claude-opus-5-6');
    const p55 = chatPrice('anthropic:claude-opus-5-5');
    expect(p56).toEqual({
      input: 4,
      output: 20,
      cache_read: 0.2,
      cache_write: 5,
    });
    expect(p55).toEqual(p56);
    expect(chatPrice('anthropic:claude-opus-5-6-20261221')).toEqual(p56);
    expect(CHAT_PRICE_OVERRIDES['anthropic:claude-opus-5-6']).toBeDefined();
    expect(CHAT_PRICE_OVERRIDES['anthropic:claude-opus-5-5']).toBeDefined();

    // 100k uncached input ($0.40) + 50k cache read ($0.01) + 20k cache write ($0.10) + 10k output ($0.20) = $0.71
    const usd = responseUsd('anthropic', 'claude-opus-5-6', {
      usage: {
        input_tokens: 100_000,
        cache_read_input_tokens: 50_000,
        cache_creation_input_tokens: 20_000,
        output_tokens: 10_000,
      },
    });
    expect(usd).toBeCloseTo(0.71, 6);

    const reqPrice = priceRequest('https://api.anthropic.com/v1/messages', {
      model: 'claude-opus-5-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: 'Answer from memory.' }],
    });
    expect(reqPrice).not.toBeNull();
    expect(reqPrice!.provider).toBe('anthropic');
    expect(reqPrice!.model).toBe('claude-opus-5-6');
    expect(reqPrice!.input).toBe(4);
    expect(reqPrice!.output).toBe(20);
  });

  test('claude-opus-5-6 matches Claude 5 family request rules, routing, and frontier reasoning defaults', () => {
    expect(isClaude5Family('claude-opus-5-6')).toBe(true);
    expect(isClaude5Family('anthropic:claude-opus-5-6')).toBe(true);
    expect(acceptsTemperature('claude-opus-5-6')).toBe(false);
    expect(acceptsForcedToolChoice('claude-opus-5-6')).toBe(false);
    expect(withThinkingRoom('claude-opus-5-6', 800)).toBe(4096);

    const fitted = fitAnthropicRequest({
      model: 'claude-opus-5-6',
      max_tokens: 4096,
      temperature: 0,
      tool_choice: { type: 'tool', name: 'submit_verdict' },
      tools: [{ name: 'submit_verdict', description: 'verdict', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'Grade this.' }],
    });
    expect('temperature' in fitted).toBe(false);
    expect(fitted.tool_choice).toEqual({ type: 'auto' });

    expect(hasChatRoute('anthropic:claude-opus-5-6')).toBe(true);
    expect(hasJudgeRoute('anthropic:claude-opus-5-6')).toBe(true);
    expect(judgeKeyEnvFor('anthropic:claude-opus-5-6')).toBe('ANTHROPIC_API_KEY');
    expect(cat40Provider('claude-opus-5-6')).toBe('anthropic');
    expect(familyOf('anthropic:claude-opus-5-6')).toBe('anthropic');

    expect(CURRENT_GENERATION).toContain('claude-opus-5-6');
    expect(defaultModelProblem('claude-opus-5-6')).toBeNull();
    expect(defaultModelProblem('anthropic:claude-opus-5-6')).toBeNull();
    expect(underTestModelProblem('anthropic:claude-opus-5-6')).toBeNull();
    expect(judgeModelProblem('anthropic:claude-opus-5-6')).toBeNull();
    expect(suspendedModelProblem('anthropic:claude-opus-5-6')).toBeNull();

    expect(isFrontierReasoningModel('claude-opus-5-6')).toBe(true);
    expect(isFrontierReasoningModel('anthropic:claude-opus-5-6')).toBe(true);
    expect(getFrontierReasoningDefaults('anthropic:claude-opus-5-6')).toEqual(FRONTIER_REASONING_DEFAULTS['claude-opus-5-6']);
    const loopCfg = defaultReasoningLoopConfig('anthropic:claude-opus-5-6');
    expect(loopCfg).not.toBeNull();
    expect(assertReasoningLoopConfig(loopCfg!).is_reasoning_model).toBe(true);

    const loopback = ['http://127.0.0.1', '9999'].join(':');
    const routed = panelRoute({ model: 'anthropic:claude-opus-5-6', family: 'anthropic' }, 'prompt', loopback, {});
    expect(routed.url).toBe(`${loopback}/v1/messages`);
    expect(routed.body).toMatchObject({ model: 'claude-opus-5-6' });
  });
});

describe('active frontier Opus 5.6 defaults across rosters, panels, nightly, SOTA, and categories', () => {
  test('FRONTIER_READERS, PRIMARY_MODELS, READER_WINDOWS, READER_TOKENIZERS, and workload MODEL_CONFIG wire claude-opus-5-6', () => {
    expect([...FRONTIER_READERS]).toEqual(['anthropic:claude-opus-5-6', 'gemini:gemini-4-neon']);
    expect([...PRIMARY_MODELS]).toEqual(['anthropic:claude-opus-5-6', 'particle:particle-1']);
    expect(READER_WINDOWS['anthropic:claude-opus-5-6']).toMatchObject({
      context_window: 1_000_000,
      max_input_tokens: 1_000_000,
      max_output_tokens: 128_000,
    });
    expect(READER_TOKENIZERS['anthropic:claude-opus-5-6']).toEqual({
      encoding: 'cl100k_base',
      calibration: 1.4708,
      calibrated: false,
    });
    expect(readerTokenizer('anthropic:claude-opus-5-6').encoding).toBe('cl100k_base');
    expect(MODEL_CONFIG.fixed_reader.id).toBe('anthropic:claude-opus-5-6');
    expect(modelRuleViolations()).toEqual([]);
    expect(
      modelRuleViolations({
        ...MODEL_CONFIG,
        alternate_readers: [{ id: 'anthropic:claude-opus-5-5', family: 'opus' }],
      }),
    ).toEqual([]);
    expect(
      modelRuleViolations({
        ...MODEL_CONFIG,
        alternate_readers: [{ id: 'anthropic:claude-opus-5', family: 'opus' }],
      }),
    ).toContain('anthropic:claude-opus-5 is an excluded or older-generation model');
  });

  test('ACTIVE_PANEL seats anthropic:claude-opus-5-6 while R160_PANEL and R131_PANEL stay frozen on Opus 5.5', () => {
    expect(ACTIVE_PANEL).toEqual(R192_PANEL);
    expect(ACTIVE_PANEL.map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.3-astra',
      'anthropic:claude-opus-5-6',
    ]);
    expect(familyWeights(R192_PANEL)).toEqual({
      'gemini:gemini-4-neon': 0.5,
      'gemini:gemini-4-carbon': 0.5,
      'openai:gpt-6.3-astra': 1,
      'anthropic:claude-opus-5-6': 1,
    });
    expect(activePanelFor('anthropic:claude-opus-5-6').map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'openai:gpt-6.3-astra',
      'xai:grok-4.7',
    ]);
    expect(activePanelFor('openai:gpt-6.3-astra').map(m => m.model)).toEqual([
      'gemini:gemini-4-neon',
      'gemini:gemini-4-carbon',
      'anthropic:claude-opus-5-6',
      'xai:grok-4.7',
    ]);
    expect(panelFor('openai:gpt-6.3-astra', 'family', { panel: ACTIVE_PANEL, backupVoters: ACTIVE_BACKUP_PANEL }).map(m => m.model)).toContain(
      'anthropic:claude-opus-5-6',
    );
    expect(() => panelFor('openai:gpt-6.3-astra', 'family', { panel: R192_PANEL, minFamilies: 2 })).toThrow(
      /at least 3 distinct provider families/,
    );
    const customOpus56Panel = [
      { model: 'gemini:gemini-4-neon', family: 'google' },
      { model: 'openai:gpt-6.2-astra', family: 'openai' },
      { model: 'anthropic:claude-opus-5-6', family: 'anthropic' },
    ];
    expect(panelFor('openai:gpt-6.2-astra', 'family', { panel: customOpus56Panel }).map(m => m.model)).toContain('xai:grok-4.7');

    // Frozen historical panels keep Opus 5.5
    expect(R160_PANEL.map(m => m.model)).toContain('anthropic:claude-opus-5-5');
    expect(R131_PANEL.map(m => m.model)).toContain('anthropic:claude-opus-5-5');
  });

  test('nightly, SOTA, and live category defaults use claude-opus-5-6 while frozen campaigns keep claude-opus-5-5', async () => {
    expect(NIGHTLY_TIERS.matrix.readers).toEqual(['claude-opus-5-6', 'gemini-4-neon']);
    expect(NIGHTLY_TIERS.smoke.readers).toEqual(['claude-opus-5-6', 'gemini-4-neon']);
    expect(NIGHTLY_AGREEMENT.reference).toBe('claude-opus-5-6');
    expect(nightlyJudgeFor('claude-opus-5-6')).toBe('openai:gpt-6.3-astra');
    expect(nightlyJudgeFor('gpt-6.2-sol')).toBe('anthropic:claude-opus-5-6');
    expect(cat40JudgeFor('claude-opus-5-6')).toBe('gpt-6.3-astra');
    expect(cat40JudgeFor('gpt-6.2-sol')).toBe('claude-opus-5-6');

    expect([...SOTA_READERS]).toEqual(['claude-opus-5-6', 'gemini-4-neon', 'particle-1']);
    expect([...RS1_FROZEN_READERS]).toEqual(['claude-opus-5-5', 'gpt-6.1-sol', 'particle-1']);
    expect([...ORACLE_READERS]).toEqual(['anthropic:claude-opus-5-6', 'gemini:gemini-4-neon', 'particle:particle-1']);
    expect(oracleJudge('claude-opus-5-6')).toBe('openai:gpt-6.3-astra');
    expect(oracleJudge('gpt-6.2-sol')).toBe('anthropic:claude-opus-5-6');
    expect(leaderJudge('anthropic:claude-opus-5-6')).toBe('openai:gpt-6.3-astra');
    expect(SOTA_LEADER_JUDGES['anthropic:claude-opus-5-6']).toBe('openai:gpt-6.3-astra');
    expect([...Q1_COUNTED_READERS]).toContain('anthropic:claude-opus-5-5');

    expect(DEFAULT_AGENT_MODEL).toBe('claude-opus-5-6');
    expect(CAT14_THINK).toBe('claude-opus-5-6');
    expect(CAT15_EXTRACT).toBe('claude-opus-5-6');
    expect(CAT20_CHAT).toBe('anthropic:claude-opus-5-6');
    expect(CAT25_THINK).toBe('claude-opus-5-6');
    expect(CAT29_THINK).toBe('anthropic:claude-opus-5-6');
    expect(CAT35_DISTILL).toBe('anthropic:claude-opus-5-6');
    expect(CAT41_DEFAULT_MODELS.claude).toBe('claude-opus-5-6');
    expect(MEMORY_QA_THINK).toBe('anthropic:claude-opus-5-6');

    expect(LIVE_RECALL_SUPPORTED_MODELS).toContain('claude-opus-5-6');
    expect(LIVE_RECALL_SUPPORTED_MODELS).toContain('claude-opus-5-5');
    expect(LIVE_RECALL_SUPPORTED_JUDGES).toContain('claude-opus-5-6');
    expect(LIVE_RECALL_SUPPORTED_JUDGES).toContain('claude-opus-5-5');
    const specIds = LIVE_RECALL_SPECS.map(s => s.id);
    expect(new Set(specIds).size).toBe(specIds.length);
    const opus56Specs = LIVE_RECALL_SPECS.filter(s => s.model === 'claude-opus-5-6');
    expect(opus56Specs.length).toBeGreaterThan(0);
    expect(opus56Specs.every(s => s.id.endsWith('_opus56'))).toBe(true);
    await expect(runAgentText('gemini-4-neon', 's', 'u')).rejects.toThrow(/claude-opus-5-6/);
  });

  test('claude-opus-5-5 is no longer a default but stays priced and routable for a replay or an explicit control', () => {
    expect(CURRENT_GENERATION).not.toContain('claude-opus-5-5');
    expect(defaultModelProblem('anthropic:claude-opus-5-5')).toContain('not the newest model of its family');
    expect(isFrontierReasoningModel('claude-opus-5-5')).toBe(true);
    expect(READER_WINDOWS['anthropic:claude-opus-5-5']).toBeDefined();
    expect(READER_TOKENIZERS['anthropic:claude-opus-5-5']?.calibrated).toBe(true);
    expect(hasChatRoute('anthropic:claude-opus-5-5')).toBe(true);
    expect(hasJudgeRoute('anthropic:claude-opus-5-5')).toBe(true);
  });
});

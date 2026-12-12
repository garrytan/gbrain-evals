/**
 * A judge's verdict counts only when the provider says it ran the model we asked for. These tests pin the rule
 * (eval/runner/providers/served-model.ts) and its two judge paths: Cat 29's pairwise judge (Anthropic SDK shape) and qa-v2's
 * judgeResponse and judgeAnswer (memory-qa, Q1 and RS1 instrument judging). Keyless: every judge here is a fake client.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  judgePair,
  makeStubJudgeClient,
  runCat29,
  JudgeFailure,
  type Cat29Question,
} from '../../eval/runner/cat29-think-vs-search.ts';
import type { SyntheticPage } from '../../eval/runner/synthetic-corpus-loader.ts';
import type { JudgeConfig } from '../../eval/runner/judge.ts';
import { loadCorpus, type MemoryQuestion } from '../../eval/runner/memory-qa/corpus.ts';
import * as memoryQa from '../../eval/runner/memory-qa/run.ts';
import { instrumentFor } from '../../eval/runner/memory-qa/instruments.ts';
import { judgeAnswer, judgeResponse, type ChatLike, type ChatOptions, type ChatResultV2 } from '../../eval/runner/memory-qa/qa-v2.ts';
import { SERVED_MODEL_ALIASES, ServedModelMismatch, assertServedModel, servedModelMatches } from '../../eval/runner/providers/served-model.ts';
import type { UsageReceipt } from '../../eval/runner/usage-receipt.ts';

describe('servedModelMatches', () => {
  // Value: protects=the match rule accepts only the requested id, a dated snapshot of it, or a listed alias; fails_when=the rule accepts another model, a preview build, or a missing served id; why_new=no judge path compared the requested and served model; seam=none; no_claim=which snapshots providers actually serve
  test('the requested id, with or without its provider prefix, matches itself', () => {
    expect(servedModelMatches('anthropic:claude-haiku-5-5', 'claude-haiku-5-5')).toBe(true);
    expect(servedModelMatches('claude-haiku-5-5', 'claude-haiku-5-5')).toBe(true);
    expect(servedModelMatches('gemini:gemini-4-neon', 'gemini-4-neon')).toBe(true);
  });

  test('a dated snapshot of the requested alias matches', () => {
    expect(servedModelMatches('anthropic:claude-haiku-5-5', 'claude-haiku-5-5-20261015')).toBe(true);
    expect(servedModelMatches('openai:gpt-6-astra', 'gpt-6-astra-2026-10-01')).toBe(true);
    expect(servedModelMatches('gemini:gemini-4-neon', 'models/gemini-4-neon')).toBe(true);
  });

  test('a listed alias matches: particle-1 is served as particle-ai/particle-1', () => {
    expect(SERVED_MODEL_ALIASES['particle-1']).toContain('particle-ai/particle-1');
    expect(servedModelMatches('particle:particle-1', 'particle-ai/particle-1')).toBe(true);
  });

  test('another model, a preview or latest build, a longer name, or no served id does not match', () => {
    expect(servedModelMatches('anthropic:claude-haiku-5-5', 'claude-opus-5-5')).toBe(false);
    expect(servedModelMatches('anthropic:claude-haiku-5-5', 'claude-haiku-5-5-preview')).toBe(false);
    expect(servedModelMatches('openai:gpt-6-astra', 'gpt-6-astra-mini')).toBe(false);
    expect(servedModelMatches('openai:gpt-6-astra', 'gpt-6-astra-latest')).toBe(false);
    expect(servedModelMatches('gemini:gemini-4-neon', 'gemini-3.8-flash')).toBe(false);
    expect(servedModelMatches('particle:particle-1', 'other-org/particle-1')).toBe(false);
    expect(servedModelMatches('anthropic:claude-haiku-5-5', null)).toBe(false);
    expect(servedModelMatches('anthropic:claude-haiku-5-5', '')).toBe(false);
  });

  test('a snapshot request is matched only by that snapshot', () => {
    expect(servedModelMatches('claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001')).toBe(true);
    expect(servedModelMatches('claude-haiku-4-5-20251001', 'claude-haiku-4-5')).toBe(false);
    expect(servedModelMatches('claude-haiku-4-5-20251001', 'claude-haiku-4-5-20260101')).toBe(false);
  });

  test('assertServedModel throws ServedModelMismatch naming both ids', () => {
    expect(() => assertServedModel('judge', 'anthropic:claude-haiku-5-5', 'claude-opus-5-5')).toThrow(ServedModelMismatch);
    expect(() => assertServedModel('judge', 'anthropic:claude-haiku-5-5', 'claude-opus-5-5')).toThrow(/requested anthropic:claude-haiku-5-5.*served claude-opus-5-5/);
    expect(() => assertServedModel('judge', 'anthropic:claude-haiku-5-5', 'claude-haiku-5-5-20261015')).not.toThrow();
  });
});

// ─── Cat 29 ────────────────────────────────────────────────────────────────

const PAGES: SyntheticPage[] = [{
  slug: 'companies/acme-example',
  type: 'company',
  body: ['---', 'type: company', 'title: Acme Example', '---', '', '# Acme Example', '', 'A widgets company.', '', '## Facts', '',
    '| since | claim | metric | value | unit | period |', '|-------|-------|--------|-------|------|--------|',
    '| 2025-01-15 | ARR is $120K | arr | 119737 | usd | annual |'].join('\n'),
}];
const QUESTION: Cat29Question = {
  id: 'tq-served', text: 'What is the ARR of Acme Example?', expected_facts: ['ARR is $120K as of 2025-01-15'], gold_slugs: ['companies/acme-example'],
};

/** The deterministic stub judge, with every reply's `model` field replaced by `served` (undefined drops the field). */
function servingJudge(served: string | undefined): JudgeConfig['client'] {
  const stub = makeStubJudgeClient();
  return { messages: { create: async (p: Record<string, unknown>) => {
    const r = await stub.messages.create(p);
    const { model: _drop, ...rest } = r as Record<string, unknown>;
    return served === undefined ? rest : { ...rest, model: served };
  } } } as unknown as JudgeConfig['client'];
}

describe('Cat 29 judge served model', () => {
  // Value: protects=each Cat 29 judge order records the model the provider served, and a judge answered by another model fails the run instead of scoring; fails_when=judgeOrder ignores response.model, or a mismatch becomes a per-question JudgeFailure that the run excludes and continues past; why_new=Cat 29 recorded only the requested judge model; seam=an injected judge client; no_claim=what Anthropic serves for an alias
  test('the stub judge echoes the requested model, and each order records it', async () => {
    const pair = await judgePair(QUESTION, { a: 'ARR is $120K as of 2025-01-15', b: 'unknown' }, PAGES, { client: makeStubJudgeClient() as unknown as JudgeConfig['client'], model: 'claude-haiku-5-5' });
    expect(pair.by_order.map(o => o.served_model)).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5']);
    expect(pair.served_models).toEqual(['claude-haiku-5-5']);
  });

  test('a dated snapshot of the requested judge is accepted and recorded', async () => {
    const pair = await judgePair(QUESTION, { a: 'ARR is $120K as of 2025-01-15', b: 'unknown' }, PAGES, { client: servingJudge('claude-haiku-5-5-20261015'), model: 'claude-haiku-5-5' });
    expect(pair.served_models).toEqual(['claude-haiku-5-5-20261015']);
  });

  test('a judge answered by another model throws ServedModelMismatch, not JudgeFailure', async () => {
    const run = judgePair(QUESTION, { a: 'ARR is $120K as of 2025-01-15', b: 'unknown' }, PAGES, { client: servingJudge('claude-opus-5-5'), model: 'claude-haiku-5-5' });
    await expect(run).rejects.toBeInstanceOf(ServedModelMismatch);
    await expect(judgePair(QUESTION, { a: 'x', b: 'y' }, PAGES, { client: servingJudge('claude-opus-5-5'), model: 'claude-haiku-5-5' })).rejects.not.toBeInstanceOf(JudgeFailure);
  });

  test('a judge reply with no model field throws ServedModelMismatch', async () => {
    await expect(judgePair(QUESTION, { a: 'x', b: 'y' }, PAGES, { client: servingJudge(undefined), model: 'claude-haiku-5-5' })).rejects.toBeInstanceOf(ServedModelMismatch);
  });

  const reports = () => mkdtempSync(join(tmpdir(), 'cat29-served-'));

  test('a stub run records the served judge model on every row and in the receipt', async () => {
    const r = await runCat29({ stub: true, pages: PAGES, questions: [QUESTION], reportsDir: reports(), quiet: true });
    const receipt = r.receipt as Record<string, any>;
    expect(receipt.judge.served_models).toEqual(['claude-haiku-5-5']);
    expect(r.rows.map(row => (row as unknown as { judge_served_models: string[] }).judge_served_models)).toEqual([['claude-haiku-5-5']]);
  }, 60_000);

  test('a run whose judge is answered by another model fails instead of excluding the question', async () => {
    await expect(runCat29({ stub: true, pages: PAGES, questions: [QUESTION], reportsDir: reports(), quiet: true, judgeClient: servingJudge('claude-opus-5-5') }))
      .rejects.toBeInstanceOf(ServedModelMismatch);
  }, 60_000);
});

// ─── qa-v2 (memory-qa, Q1, RS1) ─────────────────────────────────────────────

/** A judge client that answers `yes` (or `{"score": 1.0}`) and reports `served` as the response model. */
function chatServing(served: string | null, opts: { cached?: boolean; text?: string } = {}): ChatLike {
  return {
    async chat(_model: string, _prompt: string, _o: ChatOptions): Promise<ChatResultV2> {
      return { text: opts.text ?? 'yes', input_tokens: 1, output_tokens: 1, cached: opts.cached ?? false, finish: 'stop', usage: null, response_model: served, attempt_errors: [] } as ChatResultV2;
    },
  };
}

const MQ = { id: 'q1', conversation: 'c', question: 'How long was the trip?', category: 'temporal-reasoning', gold: [], abstention: false, answer: '21 days', rubric: ['r1'] } as unknown as MemoryQuestion;
const NEON = 'gemini:gemini-4-neon';
const BEAM_Q = { id: 'q1', conversation: 'c', question: 'Q?', category: 'information_extraction', gold: [], abstention: false, answer: 'A', rubric: ['r1', 'r2'] } as unknown as MemoryQuestion;

describe('qa-v2 judge served model', () => {
  // Value: protects=a memory-qa judge reply served by another model fails the judgment, and its receipt records the served model; fails_when=judgeResponse or judgeAnswer scores a reply whose response_model is a different model; why_new=receipts recorded response_model but nothing compared it with the requested judge; seam=a scripted ChatLike; no_claim=what Google serves for gemini-4-neon
  test('judgeResponse scores a reply served by the requested judge and its receipt records the served model', async () => {
    const receipts: UsageReceipt[] = [];
    expect(await judgeResponse(chatServing('gemini-4-neon'), 'lme-s', NEON, MQ, '21 days', 0, receipts)).toBe(1);
    expect(receipts.map(r => [r.model, r.response_model])).toEqual([[NEON, 'gemini-4-neon']]);
  });

  test('judgeResponse throws ServedModelMismatch when another model answered, after recording the receipt', async () => {
    const receipts: UsageReceipt[] = [];
    await expect(judgeResponse(chatServing('gemini-3.8-flash'), 'lme-s', NEON, MQ, '21 days', 0, receipts)).rejects.toBeInstanceOf(ServedModelMismatch);
    expect(receipts.map(r => r.response_model)).toEqual(['gemini-3.8-flash']);
  });

  test('judgeResponse accepts a cached reply written before response_model was kept (null), and rejects a live reply with none', async () => {
    expect(await judgeResponse(chatServing(null, { cached: true }), 'lme-s', NEON, MQ, '21 days', 0)).toBe(1);
    await expect(judgeResponse(chatServing(null), 'lme-s', NEON, MQ, '21 days', 0)).rejects.toBeInstanceOf(ServedModelMismatch);
  });

  test('judgeAnswer throws ServedModelMismatch when another model answered, and records judge_versions as before when it matches', async () => {
    const BEAM = instrumentFor('beam-1m');
    const score = '{"score": 1.0, "reason": "ok"}';
    await expect(judgeAnswer(chatServing('gpt-6.1-sol', { text: score }), BEAM, BEAM_Q, 'answer', { judge: 'openai:gpt-6-astra', judgeReplicate: 0 })).rejects.toBeInstanceOf(ServedModelMismatch);
    const ok = await judgeAnswer(chatServing('gpt-6-astra-2026-10-01', { text: score }), BEAM, BEAM_Q, 'answer', { judge: 'openai:gpt-6-astra', judgeReplicate: 0, view: 'gating' });
    expect([ok.outcome, ok.judge_versions]).toEqual(['scored', ['gpt-6-astra-2026-10-01']]);
  });

  // Value: protects=a memory-qa run stops when its judge was answered by another model, instead of recording one qa_error row and going on; fails_when=readAndJudge turns ServedModelMismatch into qa_error like an unanswered judgment; why_new=memory-qa is the main path defaultJudgeFor feeds; seam=readAndJudge with a scripted ChatLike; no_claim=the run.ts CLI process or its exit code
  test('memory-qa readAndJudge rethrows the mismatch with its receipts instead of returning qa_error', async () => {
    const q = loadCorpus('fixture').questions[0]!;
    const a = memoryQa.parseRunArgs(['--benchmark', 'fixture', '--qa', 'reader', '--qa-context', 'oracle', '--reader', 'openai:gpt-4o-mini', '--judge', NEON, '--output', join(mkdtempSync(join(tmpdir(), 'served-mqa-')), 'out')]);
    const chat: ChatLike = { async chat(model: string): Promise<ChatResultV2> {
      return { text: model === NEON ? 'yes' : '85 dollars', input_tokens: 1, output_tokens: 1, cached: false, finish: 'stop', usage: null,
        response_model: model === NEON ? 'gemini-3.8-flash' : 'gpt-4o-mini', attempt_errors: [] } as ChatResultV2;
    } };
    const run = memoryQa.readAndJudge({ benchmark: 'fixture', qa: a.qa, q, chat, think: null, prompt: 'What did the vet visit cost?', countTokens: null });
    const err = await run.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ServedModelMismatch);
    expect((err as { qa_receipts?: UsageReceipt[] }).qa_receipts?.map(r => [r.role, r.response_model])).toEqual([['reader', 'gpt-4o-mini'], ['judge', 'gemini-3.8-flash']]);
  });
});

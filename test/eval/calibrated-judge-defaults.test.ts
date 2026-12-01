import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALIBRATED_JUDGE_CALIBRATION_DOC,
  CALIBRATED_JUDGE_FOR_GOOGLE,
  CALIBRATED_JUDGE_PRIMARY,
  CALIBRATED_JUDGE_SETTINGS,
  INSTRUMENTS,
  RESERVE_INSTRUMENTS,
  crossFamilyJudgeProblem,
  defaultJudgeForReader,
  liveDefaultJudgeFor,
  modelFamilyOf,
  retiringJudgeProblem,
} from '../../eval/runner/memory-qa/instruments.ts';
import {
  ChatClient,
  DEFAULT_JUDGE as QA_V2_DEFAULT_JUDGE,
  chatCacheKey,
  defaultJudgeFor,
  judgeAnswer,
  judgeResponse,
  normalizeChatModel,
} from '../../eval/runner/memory-qa/qa-v2.ts';
import { compatRequest } from '../../eval/runner/providers/openai-compatible.ts';
import { defaultP4JudgeFor } from '../../eval/runner/p4-stream/run.ts';
import { BudgetRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import { DEFAULT_ROUTE_CAPS, MeteringProxy, keylessKeys, keylessUpstream } from '../../eval/runner/metering-proxy.ts';
import { DEFAULT_ROUTE_CLASSES } from '../../eval/runner/shootout-cell.ts';

const ROOT = join(import.meta.dir, '../..');
const RUN = join(ROOT, 'eval/runner/memory-qa/run.ts');
const QA_PINNED_SHA256 = '88c2c28c24a7e38b165687c01d7141b0eb4bad97f83ace011c9507986788b1f7';

const temps: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'calibrated-judge-defaults-'));
  temps.push(d);
  return d;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: Record<string, string | undefined> = {
    ...process.env,
    OPENAI_API_KEY: 'keyless-test',
    ANTHROPIC_API_KEY: 'keyless-test',
    GEMINI_API_KEY: 'keyless-test',
    PARTICLE_API_KEY: 'keyless-test',
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    GEMINI_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1beta/openai',
    PARTICLE_BASE_URL: 'http://127.0.0.1:1/v1',
    BRAINBENCH_BUDGET_LEDGER: '',
    ...env,
  };
  for (const [k, v] of Object.entries(cleanEnv)) if (v === undefined) delete cleanEnv[k];
  const proc = Bun.spawn([process.execPath, RUN, ...args], { cwd: ROOT, env: cleanEnv as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('C1 calibrated cross-family frontier judge defaults', () => {
  test('instruments.ts and qa-v2.ts default to calibrated cross-family judges while preserving historical pins', () => {
    expect(CALIBRATED_JUDGE_PRIMARY).toBe('gemini:gemini-4-neon');
    expect(CALIBRATED_JUDGE_FOR_GOOGLE).toBe('anthropic:claude-opus-5-5');
    expect(CALIBRATED_JUDGE_SETTINGS[CALIBRATED_JUDGE_PRIMARY]).toEqual({ effort: 'low', temperature: 0, max_tokens: 2048 });
    expect(existsSync(join(ROOT, CALIBRATED_JUDGE_CALIBRATION_DOC))).toBe(true);

    // Every non-Google reader defaults to gemini:gemini-4-neon; Google readers default to anthropic:claude-opus-5-5.
    expect(defaultJudgeForReader('anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('openai:gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('particle:particle-1')).toBe('gemini:gemini-4-neon');
    expect(defaultJudgeForReader('gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    expect(defaultJudgeForReader('gemini-4-neon')).toBe('anthropic:claude-opus-5-5');

    for (const bench of ['lme-s', 'custody', 'locomo', 'beam-100k', 'beam-500k', 'beam-1m', 'fixture']) {
      expect(QA_V2_DEFAULT_JUDGE[bench]).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'openai:gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'particle:particle-1')).toBe('gemini:gemini-4-neon');
      expect(defaultJudgeFor(bench, 'gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    }
    expect(defaultJudgeFor('unknown-bench', 'anthropic:claude-opus-5-5')).toBeUndefined();

    // P4-stream resolves per-cell cross-family judges cleanly (including mixed Opus + Gemini runs).
    expect(defaultP4JudgeFor('lme-s', 'claude-opus-5-5')).toBe('gemini:gemini-4-neon');
    expect(defaultP4JudgeFor('lme-s', 'gpt-6.2-sol')).toBe('gemini:gemini-4-neon');
    expect(defaultP4JudgeFor('lme-s', 'gemini-4-neon')).toBe('anthropic:claude-opus-5-5');

    // Byte-pinned qa.ts and all 7 frozen instrument hashes stay intact.
    const qaSha = createHash('sha256').update(readFileSync(join(ROOT, 'eval/runner/memory-qa/qa.ts'))).digest('hex');
    expect(qaSha).toBe(QA_PINNED_SHA256);
    for (const inst of Object.values(INSTRUMENTS)) {
      expect(inst.live_judge).toBe('gemini:gemini-4-neon');
      expect(liveDefaultJudgeFor(inst, 'anthropic:claude-opus-5-5')).toBe('gemini:gemini-4-neon');
      expect(liveDefaultJudgeFor(inst, 'gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    }
    expect(liveDefaultJudgeFor(RESERVE_INSTRUMENTS.bg1!, 'anthropic:claude-opus-5-5')).toBe('gemini:gemini-3.8-flash');
    expect(liveDefaultJudgeFor(RESERVE_INSTRUMENTS.bg1!, 'gemini:gemini-4-neon')).toBe('anthropic:claude-opus-5-5');
    expect(INSTRUMENTS['lme-s']!.canonical_judge).toBe('openai:gpt-4o-2024-08-06');
    expect(INSTRUMENTS['beam-500k']!.canonical_judge).toBe('openai:gpt-4.1-mini');
    expect(retiringJudgeProblem(INSTRUMENTS['lme-s']!, undefined)).toContain('has no default judge');
    expect(retiringJudgeProblem(INSTRUMENTS['beam-500k']!, 'openai:gpt-4.1-mini')).toBeNull();
  });

  test('gemini:gemini-4-neon judge sends low thinking, temperature 0, and 2048 cap while reader keeps high/16000 and particle omits temperature', async () => {
    const fakeEnv = { GEMINI_API_KEY: 'keyless-test', PARTICLE_API_KEY: 'keyless-test' };
    const judgeReq = compatRequest('gemini:gemini-4-neon', [{ role: 'user', content: 'Grade this answer.' }], { effort: 'low', temperature: 0, maxOutputTokens: 2048 }, fakeEnv);
    expect(judgeReq.body).toMatchObject({ model: 'gemini-4-neon', reasoning_effort: 'low', max_completion_tokens: 2048, temperature: 0 });
    expect(judgeReq.sent.effort_sent).toBe('low');
    expect(judgeReq.sent.output_limit).toBe(2048);
    expect(judgeReq.sent.temperature_sent).toBe(0);

    const readerReq = compatRequest('gemini:gemini-4-neon', [{ role: 'user', content: 'Answer this question.' }], { effort: 'high' }, fakeEnv);
    expect(readerReq.body).toMatchObject({ model: 'gemini-4-neon', reasoning_effort: 'high', max_completion_tokens: 16_000 });
    expect('temperature' in readerReq.body).toBe(false);

    const particleReq = compatRequest('particle:particle-1', [{ role: 'user', content: 'Answer this question.' }], { effort: 'low', temperature: 0, maxOutputTokens: 2048 }, fakeEnv);
    expect('temperature' in particleReq.body).toBe(false);

    // chatCacheKey separates sent_temperature when set (0) vs omitted (null).
    const kTemp0 = chatCacheKey('gemini:gemini-4-neon', 'prompt', { maxTokens: 2048, replicate: 0, effort: 'low', temperature: 0 });
    const kNoTemp = chatCacheKey('gemini:gemini-4-neon', 'prompt', { maxTokens: 2048, replicate: 0, effort: 'low', temperature: null });
    expect(kTemp0).not.toBe(kNoTemp);

    // Loopback stub proves judgeResponse and judgeAnswer send the calibrated Gemini settings on the wire.
    const seenBodies: Array<Record<string, unknown>> = [];
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        seenBodies.push(await req.json() as Record<string, unknown>);
        return Response.json({ choices: [{ message: { content: 'yes' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 2 } });
      },
    });
    const prevKey = process.env.GEMINI_API_KEY;
    const prevUrl = process.env.GEMINI_OPENAI_BASE_URL;
    const prevCache = process.env.GBRAIN_EVALS_QA_CACHE;
    process.env.GEMINI_API_KEY = 'keyless-test';
    process.env.GEMINI_OPENAI_BASE_URL = `http://127.0.0.1:${srv.port}/v1beta/openai`;
    process.env.GBRAIN_EVALS_QA_CACHE = join(tmp(), 'qa-cache');
    try {
      const chat = new ChatClient(join(tmp(), 'qa-cache'));
      const q = {
        id: 'q1',
        conversation: 'c1',
        question: 'What color?',
        answer: 'blue',
        category: 'single-session-user',
        abstention: false,
        gold: [],
      };
      const r1 = await judgeResponse(chat, 'lme-s', 'gemini:gemini-4-neon', q, 'blue', 0);
      const r2 = await judgeAnswer(chat, INSTRUMENTS['lme-s']!, q, 'blue', { judge: 'gemini:gemini-4-neon', judgeReplicate: 1 });
      expect(r1).toBe(1);
      expect(r2.score).toBe(1);
      expect(seenBodies).toHaveLength(2);
      for (const b of seenBodies) {
        expect(b.model).toBe('gemini-4-neon');
        expect(b.reasoning_effort).toBe('low');
        expect(b.max_completion_tokens).toBe(2048);
        expect(b.temperature).toBe(0);
      }
    } finally {
      srv.stop(true);
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.GEMINI_OPENAI_BASE_URL; else process.env.GEMINI_OPENAI_BASE_URL = prevUrl;
      if (prevCache === undefined) delete process.env.GBRAIN_EVALS_QA_CACHE; else process.env.GBRAIN_EVALS_QA_CACHE = prevCache;
    }
  });
});

describe('PR #701 follow-up hardening #1 and #2 in memory-qa preflight', () => {
  test('normalizeChatModel maps bare OpenAI IDs to openai: and leaves unknown/non-OpenAI bare IDs unprefixed', () => {
    expect(normalizeChatModel('gpt-6.2-sol')).toBe('openai:gpt-6.2-sol');
    expect(normalizeChatModel('gpt-6.2-astra')).toBe('openai:gpt-6.2-astra');
    expect(normalizeChatModel('openai:gpt-6.2-sol')).toBe('openai:gpt-6.2-sol');
    expect(normalizeChatModel('particle-1')).toBe('particle-1');
    expect(normalizeChatModel('gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeChatModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(modelFamilyOf('gpt-6.2-sol')).toBe('openai');
    expect(modelFamilyOf('gemini:gemini-4-neon')).toBe('google');
    expect(modelFamilyOf('anthropic:claude-opus-5-5')).toBe('anthropic');
    expect(modelFamilyOf('particle:particle-1')).toBe('particle');
  });

  test('crossFamilyJudgeProblem refuses every same-family reader/judge pair and permits cross-family pairs', () => {
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'gemini:gemini-4-neon')).toContain('google');
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'gemini:gemini-4-argon')).toContain('google');
    expect(crossFamilyJudgeProblem('openai:gpt-6.2-sol', 'openai:gpt-6.2-astra')).toContain('openai');
    expect(crossFamilyJudgeProblem('gpt-6.2-sol', 'openai:gpt-4.1-mini')).toContain('openai');
    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'anthropic:claude-opus-5-5')).toContain('anthropic');
    expect(crossFamilyJudgeProblem('particle:particle-1', 'particle:particle-1')).toContain('particle');

    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('openai:gpt-6.2-sol', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('particle:particle-1', 'gemini:gemini-4-neon')).toBeNull();
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'anthropic:claude-opus-5-5')).toBeNull();
    expect(crossFamilyJudgeProblem('gemini:gemini-4-neon', 'openai:gpt-6.2-astra')).toBeNull();
    expect(crossFamilyJudgeProblem('anthropic:claude-opus-5-5', 'openai:gpt-4.1-mini')).toBeNull();
  });

  test('Hardening #1: bare OpenAI reader passes preflight while mistyped/bare non-OpenAI IDs fail before creating run-config.json', async () => {
    // Bare OpenAI ID normalizes to openai:gpt-6.2-sol and passes model/family preflight (reaches the paid guard).
    const okOut = join(tmp(), 'bare-openai');
    const ok = await runCli(['--benchmark', 'fixture', '--qa', 'reader', '--reader', 'gpt-6.2-sol', '--output', okOut]);
    expect(ok.err).toContain('[PAID_FLAGS_MISSING]');

    // Unknown/mistyped compat and bare non-OpenAI IDs fail preflight non-zero and write no run-config.json.
    for (const [label, extra, expected] of [
      ['mistyped-particle', ['--reader', 'particle:particle-typo'], 'no chat route'],
      ['judge-only-gemini-as-reader', ['--reader', 'gemini:gemini-4-argon'], 'no chat route'],
      ['bare-particle', ['--reader', 'particle-1'], 'no chat route'],
      ['bare-gemini', ['--reader', 'gemini-4-neon'], 'no chat route'],
      ['bare-anthropic', ['--reader', 'claude-opus-5-5'], 'no chat route'],
      ['unknown-provider-judge', ['--reader', 'anthropic:claude-opus-5-5', '--judge', 'bogus:foo'], 'no judge route'],
    ] as const) {
      const out = join(tmp(), label);
      const r = await runCli(['--benchmark', 'fixture', '--qa', 'reader', ...extra, '--output', out]);
      expect([label, r.code]).not.toEqual([label, 0]);
      expect(r.err).toContain(expected);
      expect(existsSync(join(out, 'run-config.json'))).toBe(false);
    }
  });

  test('Hardening #2: same-family reader and judge pairs across all families fail preflight in both run.ts and run-systems.ts', async () => {
    const ledger = join(tmp(), 'ledger.sqlite');
    initLedger({ programCapUsd: 10, reason: 'test', ledgerPath: ledger });
    const paidRun = BudgetRun.open({ runner: 'test', budgetUsd: 1, estimateUsd: 0.1, ledgerPath: ledger });
    const cases: Array<[string, string[], string]> = [
      ['gemini+gemini', ['--qa', 'reader', '--reader', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
      ['openai+openai', ['--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['bare-openai+openai', ['--qa', 'reader', '--reader', 'gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['openai+4.1-mini', ['--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-4.1-mini'], 'same model family (openai)'],
      ['anthropic+anthropic', ['--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'anthropic:claude-opus-5-5'], 'same model family (anthropic)'],
      ['think-default-opus+opus', ['--qa', 'think', '--judge', 'anthropic:claude-opus-5-5'], 'same model family (anthropic)'],
      ['think-gemini+gemini', ['--qa', 'think', '--think-model', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
      ['systems-openai+openai', ['--system', 'fake', '--qa', 'reader', '--reader', 'openai:gpt-6.2-sol', '--judge', 'openai:gpt-6.2-astra'], 'same model family (openai)'],
      ['systems-gemini+gemini', ['--system', 'fake', '--qa', 'reader', '--reader', 'gemini:gemini-4-neon', '--judge', 'gemini:gemini-4-neon'], 'same model family (google)'],
    ];
    for (const [label, extra, says] of cases) {
      const out = join(tmp(), label);
      const r = await runCli([
        '--benchmark', 'fixture',
        ...extra,
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', out,
      ]);
      expect([label, r.code]).not.toEqual([label, 0]);
      expect(r.err).toContain(says);
      expect(existsSync(join(out, 'run-config.json'))).toBe(false);
    }

    // Explicit BEAM bridge recount (openai:gpt-4.1-mini) still passes model/family preflight for a non-OpenAI reader.
    const bridgeOut = join(tmp(), 'beam-bridge');
    const bridge = await runCli(['--benchmark', 'fixture', '--qa', 'reader', '--reader', 'anthropic:claude-opus-5-5', '--judge', 'openai:gpt-4.1-mini', '--output', bridgeOut]);
    expect(bridge.err).toContain('[PAID_FLAGS_MISSING]');
  });

  test('omitted --judge selects gemini:gemini-4-neon for Opus, anthropic:claude-opus-5-5 for Gemini, and per-arm judges in --arms, routing through /judge/ on MeteringProxy', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json() as Record<string, unknown>;
        requests.push({ path: url.pathname, body });
        if (url.pathname.endsWith('/v1/messages')) {
          const text = String((body.messages as Array<{ content: string }>)[0]?.content ?? '').includes('I will give you several history chats') ? 'blue' : 'yes';
          return Response.json({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 2 },
          });
        }
        const prompt = String((body.messages as Array<{ content: string }>)[0]?.content ?? '');
        const text = prompt.includes('I will give you several history chats') ? 'blue' : 'yes';
        return Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
      },
    });

    const base = tmp();
    const ledger = join(base, 'ledger.sqlite');
    initLedger({ programCapUsd: 10, reason: 'test', ledgerPath: ledger });
    const paidRun = BudgetRun.open({ runner: 'test', budgetUsd: 1, estimateUsd: 0.1, ledgerPath: ledger });
    const usageLog = join(base, 'usage.ndjson');
    const lease = BudgetRun.openLease({ runId: 'calibrated-test', leaseUsd: 5, ledgerPath: join(base, 'lease.sqlite'), runner: 'calibrated-test' });
    const controlToken = 'test-control-token';
    const proxy = new MeteringProxy({
      upstream: keylessUpstream(`http://127.0.0.1:${upstream.port}`),
      controlToken,
      trustLocal: true,
      policy: {
        lease,
        env: keylessKeys(),
        usageLog,
        routeCaps: { caps: { ...DEFAULT_ROUTE_CAPS }, slots: { ...DEFAULT_ROUTE_CLASSES }, defaultClass: 'extraction' },
      },
    });
    proxy.start();
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    try {
      // 1) Multi-arm with Opus + Gemini readers and omitted judge selects per-arm cross-family judges.
      const armsPath = join(base, 'arms.json');
      writeFileSync(armsPath, JSON.stringify({
        policies: { 'fixed-evidence': { budget_tokens: 2000 } },
        contexts: ['native'],
        readers: [
          { id: 'opus', model: 'anthropic:claude-opus-5-5' },
          { id: 'neon', model: 'gemini:gemini-4-neon' },
        ],
      }));
      const multiOut = join(base, 'multi-out');
      const multi = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--arms', armsPath, '--limit', '1',
        '--paid', '--budget-run-id', paidRun.runId, '--budget-ledger', ledger,
        '--output', multiOut,
      ], {
        GBRAIN_EVALS_QA_CACHE: join(base, 'cache-multi'),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}`,
        GEMINI_OPENAI_BASE_URL: `http://127.0.0.1:${upstream.port}/v1beta/openai`,
      });
      expect(multi.code).toBe(0);
      const multiReceipt = JSON.parse(readFileSync(join(multiOut, 'receipt.json'), 'utf8'));
      const armByReader: Record<string, string> = {};
      for (const arm of multiReceipt.arms as Array<{ id: string; dir: string }>) {
        const sub = JSON.parse(readFileSync(join(multiOut, arm.dir, 'receipt.json'), 'utf8'));
        armByReader[sub.arm.reader.id] = sub.qa.judge;
      }
      expect(armByReader.opus).toBe('gemini:gemini-4-neon');
      expect(armByReader.neon).toBe('anthropic:claude-opus-5-5');

      // 2) System run with --provider-proxy routes default gemini:gemini-4-neon judge calls to /judge/ slot (cap 2048).
      requests.length = 0;
      const sysOut = join(base, 'sys-out');
      const sys = await runCli([
        '--benchmark', 'fixture', '--system', 'fake', '--qa', 'reader',
        '--reader', 'openai:gpt-6.2-sol', '--limit', '1',
        '--provider-proxy', proxyUrl,
        '--output', sysOut,
      ], { GBRAIN_EVALS_QA_CACHE: join(base, 'cache-sys'), SHOOTOUT_PROXY_CONTROL_TOKEN: controlToken });
      expect(sys.code).toBe(0);
      const usage = readFileSync(usageLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const judgeRows = usage.filter(u => u.route_class === 'judge');
      expect(judgeRows.length).toBeGreaterThan(0);
      expect(judgeRows.every(u => u.provider === 'gemini' && u.model === 'gemini-4-neon' && u.output_cap === 2048)).toBe(true);
      const geminiJudgeReq = requests.find(r => r.path.endsWith('/v1beta/openai/chat/completions') && r.body.model === 'gemini-4-neon');
      expect(geminiJudgeReq?.body).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 2048, temperature: 0 });
    } finally {
      await proxy.stop();
      upstream.stop(true);
    }
  });
});

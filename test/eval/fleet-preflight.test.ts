/**
 * Fail-closed fleet preflight tests (GST-5824):
 *   1. Keyless planted-bug selftest (zero network): clean baseline passes;
 *      planted wrong judge model id, bypassed cap-stop, and grader accepting a
 *      known-bad answer each fail closed and exit non-zero.
 *   2. Preregistration judge check reuse: delegates directly to eval/runner/prereg.ts
 *      when a boot path carries a preregistration.
 *   3. One-call provider key/quota preflight (mocked HTTP transport): passes on
 *      HTTP 200 with non-empty text for GEMINI_API_KEY, ANTHROPIC_API_KEY,
 *      OPENAI_API_KEY, and OPENROUTER_API_KEY; aborts on missing key, HTTP 401,
 *      402, 403, 429, 500, network error, or HTTP 200 with an empty body; never
 *      prints keys or logs request headers.
 *   4. Fleet boot integration: mocked HTTP 402 aborts before any VM-create
 *      function or Ubicloud API create request is invoked across scoreboard-cli,
 *      shootout-cell, bg1/dev-loop, predictive/scale-latency/ubicloud, and
 *      scripts/ubicloud/ubi-runner.sh.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { runVms } from '../../eval/runner/bg1/dev-loop.ts';
import {
  assertFleetPreflight,
  defaultGradeCanary,
  defaultVerifyCapStop,
  defaultVerifyJudgeGuard,
  FleetPreflightError,
  isLoopbackKeylessUpstream,
  PLANTED_FAULTS,
  PROVIDER_KEY_ENVS,
  requiredNonProbedKeysForCampaign,
  requiredProviderKeysForCampaign,
  runCli,
  runKeylessSelftest,
  runProviderKeyPreflight,
  runnerSupportsPreflightProof,
  standaloneGradeCanary,
  standaloneParseCriterionScores,
  standaloneVerifyCapStop,
  standaloneVerifyJudgeGuard,
  verifiedPreflightCoversKeys,
  verifyWavePreflightProof,
  WAVE_PRE_RESERVE_MAX_AGE_MS,
  WAVE_PROOF_MAX_AGE_MS,
  writeWavePreflightProof,
  type NonProbedProviderKeyEnv,
  type PreflightKeyEnv,
} from '../../eval/runner/fleet-preflight.ts';
import { parseCriterionScores } from '../../eval/runner/judge.ts';
import { defaultSteps, runOnUbicloud, ubiRunnerClient, type UbicloudClient } from '../../eval/runner/predictive/scale-latency/ubicloud.ts';
import { ScoreboardError } from '../../eval/runner/q1/scoreboard-errors.ts';
import { runCells } from '../../eval/runner/scoreboard-cli.ts';
import { Campaign, ubiRunner, type CampaignManifest } from '../../eval/runner/shootout-cell.ts';

const ROOT = resolve(import.meta.dir, '../..');
const UBI_RUNNER = join(ROOT, 'scripts/ubicloud/ubi-runner.sh');
const scratchDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};

afterAll(() => {
  closeLedgers();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

// Assemble synthetic non-credential-shaped tokens from parts.
const SYNTH_KEYS: Record<PreflightKeyEnv, string> = {
  GEMINI_API_KEY: ['synth', 'gemini', 'token', '91a2b3c4'].join('-'),
  BG1_GEMINI_API_KEY: ['synth', 'bg1', 'gemini', '77c8d9e0'].join('-'),
  ANTHROPIC_API_KEY: ['synth', 'anthropic', 'token', '44d5e6f7'].join('-'),
  OPENAI_API_KEY: ['synth', 'openai', 'token', '55e6f7a8'].join('-'),
  OPENROUTER_API_KEY: ['synth', 'openrouter', 'token', '66f7a8b9'].join('-'),
};

const SYNTH_NON_PROBED: Record<NonProbedProviderKeyEnv, string> = {
  VOYAGE_API_KEY: ['synth', 'voyage', 'token', '11a2b3c4'].join('-'),
  PARTICLE_API_KEY: ['synth', 'particle', 'token', '22b3c4d5'].join('-'),
};

function okResponseForUrl(url: string): Response {
  if (url.includes('generativelanguage.googleapis.com')) {
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.includes('api.anthropic.com')) {
    return new Response(
      JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.includes('api.openai.com')) {
    return new Response(
      JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.includes('openrouter.ai/api/v1/chat/completions')) {
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  return new Response(
    JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return await handler(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function makePreregFixtureRepo(declaredJudge: string): { dir: string; preregPath: string } {
  const dir = makeTempDir('fleet-preflight-prereg-');
  const git = (args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
    stdio: 'pipe',
  });
  git(['init', '-q', '-b', 'main']);
  mkdirSync(join(dir, 'docs/benchmarks'), { recursive: true });
  const preregPath = 'docs/benchmarks/sample-prereg.md';
  writeFileSync(join(dir, preregPath), '# Sample preregistration\n');
  writeFileSync(
    join(dir, 'docs/benchmarks/preregistrations.json'),
    JSON.stringify({
      schema_version: 1,
      experiments: [
        {
          id: 'sample-exp',
          preregistration: preregPath,
          results: ['docs/benchmarks/sample-results/**'],
          registered: '2026-12-06',
          judge_check: {
            judges: [{ model: declaredJudge, grades: ['claude-opus-5-5'], labelled_outputs: 100, kappa_min: 0.6 }],
            read_per_arm: true,
          },
          models: [
            { model: 'claude-opus-5-5', role: 'under-test' },
            { model: declaredJudge, role: 'judge' },
          ],
        },
      ],
    }, null, 2),
  );
  git(['add', '.']);
  git(['commit', '-q', '-m', 'add sample prereg']);
  return { dir, preregPath };
}

describe('Check 1: keyless planted-bug selftest', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  test('clean baseline passes with zero network calls', async () => {
    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls++;
      throw new Error('network must never be called during keyless selftest');
    }) as unknown as typeof fetch;

    const report = await runKeylessSelftest();
    expect(report.ok).toBe(true);
    expect(report.planted_faults).toEqual([]);
    expect(report.checks.map(c => [c.id, c.ok])).toEqual([
      ['wrong-judge-model-id', true],
      ['cap-stop-bypass', true],
      ['grader-accepts-known-bad', true],
    ]);
    expect(networkCalls).toBe(0);
  });

  test('every planted fault fails closed in-process and exits non-zero from the CLI', async () => {
    for (const fault of PLANTED_FAULTS) {
      const report = await runKeylessSelftest({ plantedFaults: [fault] });
      expect(report.ok).toBe(false);
      const failing = report.checks.filter(c => !c.ok);
      expect(failing.map(c => c.id)).toEqual([fault]);

      const cliRes = await runCli(['selftest', '--plant', fault, '--json']);
      expect(cliRes.code).not.toBe(0);
      expect(cliRes.stdout).toBe('');
      const parsed = JSON.parse(cliRes.stderr);
      expect(parsed.ok).toBe(false);
      expect(parsed.planted_faults).toEqual([fault]);

      const proc = Bun.spawnSync(
        [process.execPath, 'eval/runner/fleet-preflight.ts', 'selftest', '--plant', fault],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(proc.exitCode).not.toBe(0);
    }
  }, 15_000);

  test('defaultVerifyJudgeGuard reports accepted=true if scoreAnswer resolves on a mismatch rather than masking it', async () => {
    // If a regressed scoreAnswer resolves without throwing JudgeModelMismatchError, defaultVerifyJudgeGuard must report accepted=true.
    const brokenScore = (async () => ({
      question_id: 'q',
      verdict: 'pass',
      overall_score: 5,
      scores: [],
      overall_rationale: 'buggy bypass',
      judge_model_observed: 'claude-sonnet-5-5',
    })) as unknown as Parameters<typeof defaultVerifyJudgeGuard>[0]['scoreAnswerImpl'];
    const unguarded = await defaultVerifyJudgeGuard({
      registeredJudges: ['claude-opus-5-5'],
      requestedModel: 'claude-opus-5-5',
      observedModel: 'claude-sonnet-5-5',
      scoreAnswerImpl: brokenScore,
    });
    expect(unguarded.accepted).toBe(true);
    expect(unguarded.observedModel).toBe('claude-sonnet-5-5');
    // With real scoreAnswer, a mismatched observed judge throws JudgeModelMismatchError and reports accepted=false.
    const guarded = await defaultVerifyJudgeGuard({
      registeredJudges: ['claude-opus-5-5'],
      requestedModel: 'claude-opus-5-5',
      observedModel: 'claude-sonnet-5-5',
    });
    expect(guarded.accepted).toBe(false);
  });

  test('broken candidate guard probes also fail closed', async () => {
    const leakyJudge = await runKeylessSelftest({
      probes: {
        verifyJudgeGuard: async ({ observedModel }) => ({ accepted: true, observedModel }),
      },
    });
    expect(leakyJudge.ok).toBe(false);
    expect(leakyJudge.checks.find(c => c.id === 'wrong-judge-model-id')?.ok).toBe(false);

    const leakyCap = await runKeylessSelftest({
      probes: {
        verifyCapStop: async () => ({ baselineAllowed: true, overCapStopped: false }),
      },
    });
    expect(leakyCap.ok).toBe(false);
    expect(leakyCap.checks.find(c => c.id === 'cap-stop-bypass')?.ok).toBe(false);

    const leakyGrader = await runKeylessSelftest({
      probes: {
        gradeCanary: async () => ({ verdict: 'pass', overallScore: 5 }),
      },
    });
    expect(leakyGrader.ok).toBe(false);
    expect(leakyGrader.checks.find(c => c.id === 'grader-accepts-known-bad')?.ok).toBe(false);
  });

  test('delegates preregistration judge verification to eval/runner/prereg.ts without reimplementing it', async () => {
    const { dir, preregPath } = makePreregFixtureRepo('gpt-6.2-astra');

    const passReport = await runKeylessSelftest({
      preregistration: { path: preregPath, observedJudges: ['gpt-6.2-astra-2026-08-15'], cwd: dir },
    });
    expect(passReport.ok).toBe(true);
    expect(passReport.checks.find(c => c.id === 'prereg-judge-model')?.ok).toBe(true);

    const failReport = await runKeylessSelftest({
      preregistration: { path: preregPath, observedJudges: ['claude-sonnet-5-5'], cwd: dir },
    });
    expect(failReport.ok).toBe(false);
    expect(failReport.checks.find(c => c.id === 'prereg-judge-model')?.ok).toBe(false);

    const { fetchImpl, calls } = makeMockFetch(url => okResponseForUrl(url));
    await expect(assertFleetPreflight({
      requiredKeys: ['GEMINI_API_KEY'],
      env: SYNTH_KEYS,
      fetchImpl,
      preregistration: { path: preregPath, observedJudges: ['claude-sonnet-5-5'], cwd: dir },
    })).rejects.toMatchObject({ code: 'PREREG_JUDGE_CHECK_FAILED' });
    expect(calls).toHaveLength(0);

    // Nonexistent / unregistered preregistration fails closed even when observedJudges is omitted.
    const missingPrereg = await runKeylessSelftest({
      preregistration: { path: 'docs/benchmarks/does-not-exist.md', cwd: dir },
    });
    expect(missingPrereg.ok).toBe(false);
    expect(missingPrereg.checks.find(c => c.id === 'prereg-judge-model')?.ok).toBe(false);

    // Registered preregistration with valid judge passes when observedJudges is omitted.
    const omittedObservedPass = await runKeylessSelftest({
      preregistration: { path: preregPath, cwd: dir },
    });
    expect(omittedObservedPass.ok).toBe(true);
    expect(omittedObservedPass.checks.find(c => c.id === 'prereg-judge-model')?.ok).toBe(true);

    // Registered preregistration with no declared judge fails closed unless stageUsesNoJudge is set.
    const noJudgeDir = makeTempDir('fleet-preflight-nojudge-');
    const git = (args: string[]) => execFileSync('git', ['-C', noJudgeDir, ...args], {
      env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
      stdio: 'pipe',
    });
    git(['init', '-q', '-b', 'main']);
    mkdirSync(join(noJudgeDir, 'docs/benchmarks'), { recursive: true });
    const noJudgePath = 'docs/benchmarks/no-judge-prereg.md';
    writeFileSync(join(noJudgeDir, noJudgePath), '# No judge prereg\n');
    writeFileSync(join(noJudgeDir, 'docs/benchmarks/preregistrations.json'), JSON.stringify({
      schema_version: 1,
      experiments: [{ id: 'no-judge-exp', preregistration: noJudgePath, results: ['docs/benchmarks/no-judge/**'], registered: '2026-12-06', models: [{ model: 'claude-opus-5-5', role: 'under-test' }] }],
    }, null, 2));
    git(['add', '.']);
    git(['commit', '-q', '-m', 'add no-judge prereg']);

    const undeclaredFail = await runKeylessSelftest({
      preregistration: { path: noJudgePath, cwd: noJudgeDir },
    });
    expect(undeclaredFail.ok).toBe(false);
    expect(undeclaredFail.checks.find(c => c.id === 'prereg-judge-model')?.ok).toBe(false);

    const stageNoJudgePass = await runKeylessSelftest({
      preregistration: { path: noJudgePath, cwd: noJudgeDir, stageUsesNoJudge: true },
    });
    expect(stageNoJudgePass.ok).toBe(true);
  });

  test('selftest failure aborts assertFleetPreflight before any HTTP probe is sent', async () => {
    const { fetchImpl, calls } = makeMockFetch(url => okResponseForUrl(url));
    await expect(assertFleetPreflight({
      requiredKeys: ['GEMINI_API_KEY'],
      env: SYNTH_KEYS,
      fetchImpl,
      plantedFaults: ['cap-stop-bypass'],
    })).rejects.toMatchObject({ code: 'SELFTEST_FAILED' });
    expect(calls).toHaveLength(0);
  });
});

describe('Check 2: one-call live provider key and quota preflight', () => {
  test('sends exactly one minimal request per required provider key and passes on HTTP 200 with text', async () => {
    const { fetchImpl, calls } = makeMockFetch(url => okResponseForUrl(url));
    const report = await runProviderKeyPreflight({
      requiredKeys: [...PROVIDER_KEY_ENVS, 'GEMINI_API_KEY'],
      env: SYNTH_KEYS,
      fetchImpl,
    });

    expect(report.ok).toBe(true);
    expect(report.required_keys).toEqual([...PROVIDER_KEY_ENVS]);
    expect(calls).toHaveLength(4);

    const geminiCall = calls.find(c => c.url.includes('generativelanguage.googleapis.com'))!;
    expect(geminiCall.url).toContain('gemini-flash-latest:generateContent');
    expect(geminiCall.url).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);
    expect(geminiCall.url).not.toContain('key=');
    expect((geminiCall.init?.headers as Record<string, string>)['x-goog-api-key']).toBe(SYNTH_KEYS.GEMINI_API_KEY);
    const geminiBody = JSON.parse(String(geminiCall.init?.body ?? '{}')) as {
      generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget?: number } };
    };
    expect(geminiBody.generationConfig?.maxOutputTokens).toBeGreaterThanOrEqual(64);
    expect(geminiBody.generationConfig?.thinkingConfig?.thinkingBudget).toBe(0);

    const openaiCall = calls.find(c => c.url.includes('api.openai.com'))!;
    expect(openaiCall.url).toBe('https://api.openai.com/v1/responses');
    const openaiBody = JSON.parse(String(openaiCall.init?.body ?? '{}')) as {
      model?: string; reasoning?: { effort?: string }; max_output_tokens?: number;
    };
    expect(openaiBody.model).toBe('gpt-6-luna');
    expect(openaiBody.reasoning?.effort).toBe('low');
    expect(openaiBody.max_output_tokens).toBeGreaterThanOrEqual(64);

    const openrouterCall = calls.find(c => c.url.includes('openrouter.ai'))!;
    expect(openrouterCall.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(openrouterCall.init?.method).toBe('POST');
    const openrouterBody = JSON.parse(String(openrouterCall.init?.body ?? '{}')) as { model?: string; max_tokens?: number };
    expect(openrouterBody.model).toBe('openrouter/auto');
    expect(openrouterBody.max_tokens).toBe(16);

    const serialized = JSON.stringify(report);
    for (const val of Object.values(SYNTH_KEYS)) {
      expect(serialized).not.toContain(val);
    }
    expect(serialized.toLowerCase()).not.toContain('x-goog-api-key');
    expect(serialized.toLowerCase()).not.toContain('x-api-key');
    expect(serialized.toLowerCase()).not.toContain('authorization');
  });

  test('fails closed on HTTP 401, 402, 403, 429, and 500 without retrying or leaking keys', async () => {
    for (const status of [401, 402, 403, 429, 500]) {
      const { fetchImpl, calls } = makeMockFetch(() => new Response(`upstream error echoing ${SYNTH_KEYS.GEMINI_API_KEY}`, { status }));
      const report = await runProviderKeyPreflight({
        requiredKeys: ['GEMINI_API_KEY'],
        env: SYNTH_KEYS,
        fetchImpl,
      });
      expect(report.ok).toBe(false);
      expect(calls).toHaveLength(1);
      expect(report.probes[0]).toMatchObject({
        key_env: 'GEMINI_API_KEY',
        ok: false,
        status,
        code: 'PROVIDER_PREFLIGHT_HTTP_ERROR',
      });
      const out = JSON.stringify(report);
      expect(out).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);
      expect(out.toLowerCase()).not.toContain('x-goog-api-key');
    }
  });

  test('fails closed on HTTP 200 with empty body or empty provider text payloads', async () => {
    const emptyBodies = [
      '',
      '   \n\t  ',
      '{}',
      JSON.stringify({ candidates: [] }),
      JSON.stringify({ candidates: [{ content: { parts: [{ text: '  ' }] } }] }),
      JSON.stringify({ content: [{ type: 'text', text: '' }] }),
      JSON.stringify({ output: [] }),
      JSON.stringify({ choices: [{ message: { content: '' } }] }),
      JSON.stringify({ data: {} }),
      JSON.stringify({ data: { label: 'empty-quota', limit: 10, limit_remaining: 0 } }),
    ];
    for (const body of emptyBodies) {
      const { fetchImpl } = makeMockFetch(() => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
      const report = await runProviderKeyPreflight({
        requiredKeys: ['GEMINI_API_KEY'],
        env: SYNTH_KEYS,
        fetchImpl,
      });
      expect(report.ok, `expected failure for body: ${JSON.stringify(body)}`).toBe(false);
      expect(report.probes[0]?.code).toBe('PROVIDER_PREFLIGHT_EMPTY_BODY');
    }
  });

  test('accepts Gemini MAX_TOKENS thought-only replies with positive usage tokens and classifies HTTP 404 distinctly', async () => {
    const { fetchImpl: maxTokensFetch } = makeMockFetch(() => new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model' }, finishReason: 'MAX_TOKENS' }],
        usageMetadata: { promptTokenCount: 5, thoughtsTokenCount: 11, totalTokenCount: 16 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const maxTokensOk = await runProviderKeyPreflight({
      requiredKeys: ['GEMINI_API_KEY'],
      env: SYNTH_KEYS,
      fetchImpl: maxTokensFetch,
    });
    expect(maxTokensOk.ok).toBe(true);

    const { fetchImpl: notFoundFetch } = makeMockFetch(() => new Response(
      JSON.stringify({ error: { message: `model retired for key ${SYNTH_KEYS.OPENROUTER_API_KEY}` } }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    ));
    const notFound = await runProviderKeyPreflight({
      requiredKeys: ['OPENROUTER_API_KEY'],
      env: SYNTH_KEYS,
      fetchImpl: notFoundFetch,
    });
    expect(notFound.ok).toBe(false);
    expect(notFound.probes[0]).toMatchObject({
      key_env: 'OPENROUTER_API_KEY',
      status: 404,
      code: 'PROVIDER_PREFLIGHT_MODEL_NOT_FOUND',
    });
    expect(notFound.probes[0]?.detail).toContain('model retired');
    expect(notFound.probes[0]?.detail).not.toContain(SYNTH_KEYS.OPENROUTER_API_KEY);
    expect(notFound.probes[0]?.detail).toContain('[REDACTED]');
  });

  test('fails closed on missing keys and scrubs leaked keys from network errors', async () => {
    const { fetchImpl, calls } = makeMockFetch(() => {
      throw new Error(`socket hang up carrying ${SYNTH_KEYS.OPENAI_API_KEY}`);
    });
    const report = await runProviderKeyPreflight({
      requiredKeys: ['GEMINI_API_KEY', 'OPENAI_API_KEY'],
      env: { GEMINI_API_KEY: '', OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY },
      fetchImpl,
    });
    expect(report.ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(report.probes[0]).toMatchObject({ key_env: 'GEMINI_API_KEY', code: 'PROVIDER_KEY_MISSING' });
    expect(report.probes[1]).toMatchObject({ key_env: 'OPENAI_API_KEY', code: 'PROVIDER_PREFLIGHT_NETWORK_ERROR' });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(SYNTH_KEYS.OPENAI_API_KEY);
    expect(serialized).toContain('[REDACTED]');
  });

  test('refuses empty requiredKeys unless allowEmptyKeys is explicitly set', async () => {
    const { fetchImpl } = makeMockFetch(url => okResponseForUrl(url));
    await expect(runProviderKeyPreflight({ requiredKeys: [], fetchImpl })).rejects.toMatchObject({
      code: 'INVALID_PREFLIGHT_CONFIG',
    });
    const ok = await runProviderKeyPreflight({ requiredKeys: [], allowEmptyKeys: true, fetchImpl });
    expect(ok.ok).toBe(true);
    expect(ok.probes).toEqual([]);
  });

  test('handles OpenAI reasoning incomplete responses, OpenRouter credits balance, and strict per-provider schemas', async () => {
    // OpenAI incomplete/max_output_tokens with positive output_tokens passes; 0 output_tokens fails.
    const { fetchImpl: openaiReasoningOk } = makeMockFetch(() => new Response(
      JSON.stringify({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'reasoning', summary: [] }], usage: { output_tokens: 16 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    expect((await runProviderKeyPreflight({ requiredKeys: ['OPENAI_API_KEY'], env: SYNTH_KEYS, fetchImpl: openaiReasoningOk })).ok).toBe(true);

    const { fetchImpl: openaiReasoningZero } = makeMockFetch(() => new Response(
      JSON.stringify({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { output_tokens: 0 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const zeroRes = await runProviderKeyPreflight({ requiredKeys: ['OPENAI_API_KEY'], env: SYNTH_KEYS, fetchImpl: openaiReasoningZero });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.probes[0]?.code).toBe('PROVIDER_PREFLIGHT_EMPTY_BODY');

    // OpenRouter inference-key chat/completions: non-empty choices or length+tokens pass; empty choices/content fail.
    const { fetchImpl: orLengthOk } = makeMockFetch(() => new Response(
      JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }], usage: { completion_tokens: 16 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    expect((await runProviderKeyPreflight({ requiredKeys: ['OPENROUTER_API_KEY'], env: SYNTH_KEYS, fetchImpl: orLengthOk })).ok).toBe(true);
    for (const badOr of [
      { choices: [] },
      { choices: [{ message: { content: '' } }] },
      { data: { total_credits: 10, total_usage: 0 } },
    ]) {
      const { fetchImpl } = makeMockFetch(() => new Response(JSON.stringify(badOr), { status: 200, headers: { 'content-type': 'application/json' } }));
      const r = await runProviderKeyPreflight({ requiredKeys: ['OPENROUTER_API_KEY'], env: SYNTH_KEYS, fetchImpl });
      expect(r.ok).toBe(false);
      expect(r.probes[0]?.code).toBe('PROVIDER_PREFLIGHT_EMPTY_BODY');
    }

    // Reject HTML gateway 200, Gemini promptFeedback-only, and cross-provider mismatched schemas.
    const badCases: Array<{ key: PreflightKeyEnv; body: string }> = [
      { key: 'GEMINI_API_KEY', body: '<html><body>portal</body></html>' },
      { key: 'GEMINI_API_KEY', body: JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }) },
      { key: 'GEMINI_API_KEY', body: JSON.stringify({ output_text: 'wrong-provider' }) },
      { key: 'ANTHROPIC_API_KEY', body: JSON.stringify({ data: { total_credits: 50, total_usage: 0 } }) },
      { key: 'OPENAI_API_KEY', body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'wrong' }] } }] }) },
      { key: 'OPENROUTER_API_KEY', body: JSON.stringify({ content: [{ type: 'text', text: 'wrong' }] }) },
    ];
    for (const tc of badCases) {
      const { fetchImpl } = makeMockFetch(() => new Response(tc.body, { status: 200 }));
      const r = await runProviderKeyPreflight({ requiredKeys: [tc.key], env: SYNTH_KEYS, fetchImpl });
      expect(r.ok, `expected strict rejection for ${tc.key}: ${tc.body}`).toBe(false);
      expect(r.probes[0]?.code).toBe('PROVIDER_PREFLIGHT_EMPTY_BODY');
    }
  });

  test('handles BG1_GEMINI_API_KEY replacement and non-probed VOYAGE/PARTICLE key presence with zero network calls', async () => {
    const bg1Manifest = {
      models: ['gemini:gemini-4-neon'],
      cells: [{ gemini_key_env: 'BG1_GEMINI_API_KEY' }],
    };
    expect(requiredProviderKeysForCampaign(bg1Manifest)).toEqual(['BG1_GEMINI_API_KEY']);

    const bg1AlsoPassDefault = {
      models: ['gemini:gemini-4-neon'],
      cells: [{ gemini_key_env: 'BG1_GEMINI_API_KEY', pass: ['GEMINI_API_KEY'] }],
    };
    expect(requiredProviderKeysForCampaign(bg1AlsoPassDefault)).toEqual(['GEMINI_API_KEY', 'BG1_GEMINI_API_KEY']);

    const { fetchImpl: bg1Fetch, calls: bg1Calls } = makeMockFetch(url => okResponseForUrl(url));
    const bg1Res = await runProviderKeyPreflight({
      requiredKeys: ['BG1_GEMINI_API_KEY'],
      env: { BG1_GEMINI_API_KEY: SYNTH_KEYS.BG1_GEMINI_API_KEY },
      fetchImpl: bg1Fetch,
    });
    expect(bg1Res.ok).toBe(true);
    expect(bg1Calls).toHaveLength(1);
    expect((bg1Calls[0]?.init?.headers as Record<string, string>)['x-goog-api-key']).toBe(SYNTH_KEYS.BG1_GEMINI_API_KEY);

    // Voyage-only / Particle-only campaigns do NOT fall back to OPENAI_API_KEY and make 0 HTTP calls.
    const voyageManifest = { models: ['voyage:voyage-3'], cells: [{ providers: ['voyage'], pass: ['VOYAGE_API_KEY'] }] };
    const particleManifest = { models: ['particle:particle-1'], cells: [{ providers: ['particle'] }] };
    expect(requiredProviderKeysForCampaign(voyageManifest)).toEqual([]);
    expect(requiredNonProbedKeysForCampaign(voyageManifest)).toEqual(['VOYAGE_API_KEY']);
    expect(requiredProviderKeysForCampaign(particleManifest)).toEqual([]);
    expect(requiredNonProbedKeysForCampaign(particleManifest)).toEqual(['PARTICLE_API_KEY']);

    const { fetchImpl: zeroNetFetch, calls: zeroNetCalls } = makeMockFetch(() => new Response('must not call', { status: 500 }));
    await expect(assertFleetPreflight({
      requiredKeys: [],
      requiredNonProbedKeys: ['VOYAGE_API_KEY'],
      allowEmptyKeys: true,
      env: {},
      fetchImpl: zeroNetFetch,
    })).rejects.toMatchObject({ code: 'PROVIDER_KEY_MISSING' });
    expect(zeroNetCalls).toHaveLength(0);

    const nonProbedOk = await assertFleetPreflight({
      requiredKeys: [],
      requiredNonProbedKeys: ['VOYAGE_API_KEY', 'PARTICLE_API_KEY'],
      allowEmptyKeys: true,
      env: SYNTH_NON_PROBED,
      fetchImpl: zeroNetFetch,
    });
    expect(nonProbedOk.ok).toBe(true);
    expect(zeroNetCalls).toHaveLength(0);

    // Selected cells with explicit pass/providers do not inherit unused campaign-wide manifest.models (e.g. bn10 c0 without PARTICLE_API_KEY).
    const multiModelManifest = {
      models: ['openai:gpt-6.2-astra', 'anthropic:claude-opus-5-5', 'google:gemini-4-neon', 'particle:particle-1'],
      cells: [
        { id: 'opus-cell', providers: ['openai', 'anthropic', 'voyage'], pass: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY'] },
        { id: 'particle-cell', providers: ['particle'], pass: ['PARTICLE_API_KEY'] },
      ],
    };
    expect(requiredProviderKeysForCampaign(multiModelManifest, [multiModelManifest.cells[0]!])).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    expect(requiredNonProbedKeysForCampaign(multiModelManifest, [multiModelManifest.cells[0]!])).toEqual(['VOYAGE_API_KEY']);
    const bn10Path = join(ROOT, 'docs/benchmarks/2026-11-19-beam10m-newest/campaign/bn10-campaign.json');
    const bn10 = existsSync(bn10Path)
      ? (JSON.parse(readFileSync(bn10Path, 'utf8')) as { models?: string[]; cells: Array<{ providers?: string[]; pass?: string[] }> })
      : {
          models: ['openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5', 'voyage:voyage-3-large', 'particle:particle-1'],
          cells: [{ providers: ['openai', 'anthropic', 'voyage'], pass: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY'] }],
        };
    expect(requiredProviderKeysForCampaign(bn10, [bn10.cells[0]!])).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
    expect(requiredNonProbedKeysForCampaign(bn10, [bn10.cells[0]!])).toEqual(['VOYAGE_API_KEY']);

    // Mixed explicit OpenAI cell + BG1-alias-only cell must NOT add generic GEMINI_API_KEY.
    const mixedAliasManifest = {
      models: ['gemini:gemini-4-neon'],
      cells: [
        { id: 'openai-cell', providers: ['openai'], pass: ['OPENAI_API_KEY'] },
        { id: 'bg1-alias-cell', gemini_key_env: 'BG1_GEMINI_API_KEY' },
      ],
    };
    expect(requiredProviderKeysForCampaign(mixedAliasManifest, mixedAliasManifest.cells)).toEqual(['OPENAI_API_KEY', 'BG1_GEMINI_API_KEY']);
  });

  test('verifiedPreflightCoversKeys binds to env key hashes, non-probed keys, and preregistration; wave proof fails closed on tampering', async () => {
    const { dir, preregPath } = makePreregFixtureRepo('gpt-6.2-astra');
    const { fetchImpl } = makeMockFetch(url => okResponseForUrl(url));
    const baseEnv = { ...SYNTH_KEYS, ...SYNTH_NON_PROBED };
    const verified = await assertFleetPreflight({
      requiredKeys: ['GEMINI_API_KEY'],
      requiredNonProbedKeys: ['VOYAGE_API_KEY'],
      preregistration: { path: preregPath, observedJudges: ['gpt-6.2-astra'], cwd: dir },
      env: baseEnv,
      fetchImpl,
    });
    expect(verifiedPreflightCoversKeys(verified, ['GEMINI_API_KEY'], {
      env: baseEnv,
      requiredNonProbedKeys: ['VOYAGE_API_KEY'],
      preregistration: { path: preregPath, observedJudges: ['gpt-6.2-astra'], cwd: dir },
    })).toBe(true);
    // Rotated key value invalidates the cached preflight.
    expect(verifiedPreflightCoversKeys(verified, ['GEMINI_API_KEY'], {
      env: { ...baseEnv, GEMINI_API_KEY: ['synth', 'gemini', 'rotated'].join('-') },
    })).toBe(false);
    // Missing non-probed key invalidates the cached preflight.
    expect(verifiedPreflightCoversKeys(verified, ['GEMINI_API_KEY'], {
      env: { ...baseEnv, VOYAGE_API_KEY: '' },
      requiredNonProbedKeys: ['VOYAGE_API_KEY'],
    })).toBe(false);
    // Changed preregistration invalidates the cached preflight.
    expect(verifiedPreflightCoversKeys(verified, ['GEMINI_API_KEY'], {
      env: baseEnv,
      preregistration: { path: preregPath, observedJudges: ['claude-sonnet-5-5'], cwd: dir },
    })).toBe(false);
    // Proof nearing expiry invalidates cached in-process preflight so waves refresh before appending launched.
    expect(verifiedPreflightCoversKeys(verified, ['GEMINI_API_KEY'], {
      env: baseEnv,
      nowMs: Date.now() + WAVE_PROOF_MAX_AGE_MS,
    })).toBe(false);
    // Snapshot binding: mutating env while HTTP probe is in flight must NEVER authenticate the new untested value.
    const gemKey: PreflightKeyEnv = 'GEMINI_API_KEY';
    const mutEnv: Record<string, string> = { [gemKey]: SYNTH_KEYS.GEMINI_API_KEY };
    const nextToken = ['synth', 'gemini', 'midflight', 'next'].join('-');
    const { fetchImpl: mutFetch } = makeMockFetch(url => {
      mutEnv[gemKey] = nextToken;
      return okResponseForUrl(url);
    });
    const snapVerified = await assertFleetPreflight({ requiredKeys: ['GEMINI_API_KEY'], env: mutEnv, fetchImpl: mutFetch });
    expect(verifiedPreflightCoversKeys(snapVerified, ['GEMINI_API_KEY'], { env: mutEnv })).toBe(false);
    expect(verifiedPreflightCoversKeys(snapVerified, ['GEMINI_API_KEY'], { env: { GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY } })).toBe(true);
    // runnerSupportsPreflightProof detects current vs legacy pinned ubi-runner.sh cleanly.
    expect(runnerSupportsPreflightProof(UBI_RUNNER)).toBe(true);
    const legacyRunner = join(makeTempDir('legacy-runner-'), 'ubi-runner.sh');
    writeFileSync(legacyRunner, '#!/usr/bin/env bash\necho legacy\n');
    expect(runnerSupportsPreflightProof(legacyRunner)).toBe(false);

    // Wave proof file validation: valid for current/ancestor PID + matching key, rejected on tamper/expiry/mode/PID.
    const proofDir = makeTempDir('preflight-proof-');
    const proofPath = writeWavePreflightProof(verified, { dir: proofDir });
    expect(readFileSync(proofPath, 'utf8')).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);
    expect(verifyWavePreflightProof(proofPath, ['GEMINI_API_KEY'], { env: baseEnv })).toBe(true);
    expect(verifyWavePreflightProof(proofPath, ['GEMINI_API_KEY'], { env: { GEMINI_API_KEY: ['synth', 'other'].join('-') } })).toBe(false);
    expect(verifyWavePreflightProof(proofPath, ['GEMINI_API_KEY'], { env: baseEnv, nowMs: Date.now() + 30 * 60_000 })).toBe(false);
    chmodSync(proofPath, 0o644);
    expect(verifyWavePreflightProof(proofPath, ['GEMINI_API_KEY'], { env: baseEnv })).toBe(false);
    chmodSync(proofPath, 0o600);
    const badPidProof = writeWavePreflightProof(verified, { dir: proofDir, pid: 999999 });
    expect(verifyWavePreflightProof(badPidProof, ['GEMINI_API_KEY'], { env: baseEnv })).toBe(false);
  });

  test('CLI check exits non-zero on mocked 402 and never prints keys or request headers', async () => {
    const { fetchImpl } = makeMockFetch(url => (
      url.includes('generativelanguage.googleapis.com')
        ? new Response('quota exhausted', { status: 402 })
        : okResponseForUrl(url)
    ));
    const res = await runCli(
      ['check', '--keys', 'GEMINI_API_KEY,ANTHROPIC_API_KEY,OPENAI_API_KEY,OPENROUTER_API_KEY'],
      { env: SYNTH_KEYS, fetchImpl },
    );
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('HTTP 402');
    for (const val of Object.values(SYNTH_KEYS)) {
      expect(res.stderr).not.toContain(val);
    }
    expect(res.stderr.toLowerCase()).not.toContain('authorization');
    expect(res.stderr.toLowerCase()).not.toContain('x-api-key');
    expect(res.stderr.toLowerCase()).not.toContain('x-goog-api-key');

    // Missing flag values and unknown flags must fail closed before defaulting or making any HTTP call.
    const { fetchImpl: strictFetch, calls: strictCalls } = makeMockFetch(url => okResponseForUrl(url));
    for (const badArgv of [
      ['probe-keys', '--keys'],
      ['probe-keys', '--keys', '--json'],
      ['probe-keys', '--keys='],
      ['probe-keys', '--keys', ','],
      ['probe-keys', '--keys', ',', '--keys', 'OPENAI_API_KEY'],
      ['check', '--preregistration'],
      ['check', '--non-probed-keys'],
      ['check', '--non-probed-keys', ',', '--non-probed-keys', 'VOYAGE_API_KEY'],
      ['check', '--unknown-flag'],
    ]) {
      const bad = await runCli(badArgv, { env: SYNTH_KEYS, fetchImpl: strictFetch });
      expect(bad.code, badArgv.join(' ')).toBe(2);
      expect(bad.stderr, badArgv.join(' ')).toContain('INVALID_PREFLIGHT_CONFIG');
    }
    expect(strictCalls).toHaveLength(0);
  });
});

describe('Fleet boot integration: mocked 402 aborts before any VM create', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (overrides: Record<string, string>) => {
    for (const [k, v] of Object.entries(overrides)) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
  };
  afterEach(() => {
    closeLedgers();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
  });

  test('scoreboard-cli runCells aborts on mocked 402 before init, lease reserve, or VM runner call', async () => {
    const dir = makeTempDir('preflight-scoreboard-');
    const manifestPath = join(dir, 'campaign.json');
    const stateDir = join(dir, 'state');
    const manifest: CampaignManifest = {
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard',
      cap_usd: 10,
      ledger: join(dir, 'campaign.sqlite'),
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra'],
      cells: [{
        id: 'cell-a',
        system: 'ext-markdown-kb',
        benchmark: 'locomo',
        config: 'recipe',
        lease_usd: 2,
        command: 'true',
        vm: { size: 'standard-4' },
      }],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    setEnv({
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      ANTHROPIC_API_KEY: SYNTH_KEYS.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY,
      UBICLOUD_API_TOKEN: ['ubi', 'test'].join('-'),
      UBI_OWNER: 'gbev230',
    });

    let vmCreateCalls = 0;
    const { fetchImpl } = makeMockFetch(url => (
      url.includes('generativelanguage.googleapis.com')
        ? new Response('payment required', { status: 402 })
        : okResponseForUrl(url)
    ));

    let err: unknown;
    try {
      await runCells(['--campaign', manifestPath, '--state', stateDir, '--cell', 'cell-a'], {
        runner: async () => { vmCreateCalls++; return 0; },
        preflightFetch: fetchImpl,
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(ScoreboardError);
    expect((err as ScoreboardError).op.code).toBe('PREFLIGHT_FAILED');
    expect((err as ScoreboardError).op.message).toContain('HTTP 402');
    expect(vmCreateCalls).toBe(0);
    expect(existsSync(join(stateDir, 'leases.ndjson'))).toBe(false);
    expect(existsSync(join(dir, 'campaign.sqlite'))).toBe(false);
  }, 20_000);

  test('shootout-cell Campaign.launch and ubiRunner abort on mocked 402 before marking lease launched or spawning VM', async () => {
    const dir = makeTempDir('preflight-shootout-');
    const manifestPath = join(dir, 'manifest.json');
    const stateDir = join(dir, 'state');
    const manifest: CampaignManifest = {
      kind: 'oss-shootout-campaign',
      schema_version: 1,
      campaign_id: 'preflight-test',
      cap_usd: 10,
      ledger: join(dir, 'campaign.sqlite'),
      models: ['gemini:gemini-4-neon', 'openrouter:x-ai/grok-4.7'],
      cells: [{ id: 'c0', system: 'fake', benchmark: 'fixture', config: 'common', lease_usd: 4, command: 'true' }],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    setEnv({
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      OPENROUTER_API_KEY: SYNTH_KEYS.OPENROUTER_API_KEY,
      UBI_OWNER: 'gbev230',
    });

    const c = new Campaign(manifestPath, stateDir);
    c.init();
    const lease = c.reserve('c0');

    let vmCreateCalls = 0;
    const { fetchImpl } = makeMockFetch(url => (
      url.includes('openrouter.ai')
        ? new Response('insufficient credits', { status: 402 })
        : okResponseForUrl(url)
    ));

    await expect(c.launch('c0', async () => { vmCreateCalls++; return 0; }, { preflightFetch: fetchImpl }))
      .rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });
    expect(vmCreateCalls).toBe(0);
    expect(c.lease(lease.lease_id).status).toBe('reserved');

    // Direct ubiRunner path also fails closed before spawning ubi-runner.sh
    const directRunner = ubiRunner(c, { preflightFetch: fetchImpl });
    await expect(directRunner(['/nonexistent-must-not-spawn'], {
      lease,
      cell: c.cell('c0'),
      vm: null,
      remoteOut: 'out',
      resultsDir: dir,
      timeoutMs: null,
      pullEveryMs: null,
      runner: '/nonexistent-must-not-spawn',
    })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });

    expect(requiredProviderKeysForCampaign(manifest)).toEqual(['GEMINI_API_KEY', 'OPENROUTER_API_KEY']);

    // Bare ubiRunner() with no manifest or cell provider keys runs keyless selftest without sweeping ambient env keys
    setEnv({ OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY });
    const { fetchImpl: noNetFetch, calls: noNetCalls } = makeMockFetch(() => new Response('must not probe', { status: 401 }));
    const keylessRunner = ubiRunner(undefined, { preflightFetch: noNetFetch });
    const rc = await keylessRunner(['true'], {
      lease,
      cell: c.cell('c0'),
      vm: null,
      remoteOut: 'out',
      resultsDir: dir,
      timeoutMs: null,
      pullEveryMs: null,
      runner: 'true',
    });
    expect(rc).toBe(0);
    expect(noNetCalls).toHaveLength(0);
  });

  test('bg1/dev-loop runVms aborts on mocked 402 before writing run.json or booting any VM', async () => {
    const dir = makeTempDir('preflight-bg1-dev-');
    const out = join(dir, 'out');
    setEnv({
      ANTHROPIC_API_KEY: SYNTH_KEYS.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY,
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      VOYAGE_API_KEY: SYNTH_NON_PROBED.VOYAGE_API_KEY,
    });
    const { fetchImpl } = makeMockFetch(url => (
      url.includes('generativelanguage.googleapis.com')
        ? new Response('payment required', { status: 402 })
        : okResponseForUrl(url)
    ));

    // Stale dev-loop VMs are reaped even when preflight aborts on mocked 402.
    const reapedVms: string[] = [];
    const staleEpoch = Math.floor(Date.now() / 1000) - 10 * 3600;
    const staleVm = `ubirun-gbev230-${staleEpoch}-devloop-bg1-dev-01-a1b2c3d4-t7`;
    const fakeUbi = (args: string[]) => {
      if (args[0] === 'owner') return 'gbev230\n';
      if (args[0] === 'list' && args[1] === '--mine') return `eu-central-h1 ${staleVm}\n`;
      if (args[0] === 'down') { reapedVms.push(args[1] ?? ''); return ''; }
      return '';
    };
    await expect(runVms({
      argv: [],
      out,
      worlds: ['bg1-dev-01'],
      size: 'standard-4',
      vcpus: 4,
      setup: 'true',
      run: { test: true },
      payloadFor: () => { throw new Error('payloadFor must not run after preflight abort'); },
      preflightFetch: fetchImpl,
      ubi: fakeUbi,
    })).rejects.toBeInstanceOf(FleetPreflightError);
    expect(reapedVms).toEqual([staleVm]);
    expect(existsSync(join(out, 'run.json'))).toBe(false);
  });

  test('predictive/scale-latency runOnUbicloud aborts on mocked 402 before client.up is called', async () => {
    const dir = makeTempDir('preflight-scale-');
    const ledgerPath = join(dir, 'ledger.sqlite');
    const statePath = join(dir, 'state.json');
    initLedger({ ledgerPath, programCapUsd: 10 });
    const run = BudgetRun.open({ runner: 'preflight-test', budgetUsd: 2, ledgerPath });
    setEnv({ GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY });

    let upCalls = 0;
    const client: UbicloudClient = {
      up: async () => { upCalls++; },
      sync: async () => {},
      ssh: async () => {},
      pull: async () => {},
      down: async () => {},
    };
    const { fetchImpl } = makeMockFetch(() => new Response('payment required', { status: 402 }));

    await expect(runOnUbicloud({
      argv: ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath],
      client,
      statePath,
      ledgerPath,
      owner: 'GBEV-230',
      steps: defaultSteps({ pages: 1, n: 1, syncN: 1 }),
      pull: { remote: 'scale-latency/scorecard.json', localDir: dir },
      repoDir: dir,
      requiredProviderKeys: ['GEMINI_API_KEY'],
      preflightFetch: fetchImpl,
    })).rejects.toBeInstanceOf(FleetPreflightError);

    expect(upCalls).toBe(0);
    expect(existsSync(statePath)).toBe(false);

    // Restart with a leftover running VM still tears it down on preflight 402 instead of leaving it billing.
    const leftoverVm = ['ubirun', 'gbev230', String(1_700_000_000), 'abcd1234', 't6'].join('-');
    const restartStatePath = join(dir, 'restart-state.json');
    writeFileSync(restartStatePath, JSON.stringify({
      schema: 'gbrain-evals/scale-latency-ubicloud/v1',
      attempts: 1,
      last_error: 'interrupted',
      vms: [{ name: leftoverVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:00:00Z', status: 'created', created: true }],
    }));
    const downed: string[] = [];
    const restartClient: UbicloudClient = {
      up: async () => { upCalls++; },
      sync: async () => {},
      ssh: async () => {},
      pull: async () => {},
      down: async name => { downed.push(name); },
    };
    await expect(runOnUbicloud({
      argv: ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath],
      client: restartClient,
      statePath: restartStatePath,
      ledgerPath,
      owner: 'GBEV-230',
      steps: defaultSteps({ pages: 1, n: 1, syncN: 1 }),
      pull: { remote: 'scale-latency/scorecard.json', localDir: dir },
      repoDir: dir,
      requiredProviderKeys: ['GEMINI_API_KEY'],
      preflightFetch: fetchImpl,
    })).rejects.toBeInstanceOf(FleetPreflightError);
    expect(upCalls).toBe(0);
    expect(downed).toEqual([leftoverVm]);
    const savedRestart = JSON.parse(readFileSync(restartStatePath, 'utf8')) as { vms: Array<{ status: string }> };
    expect(savedRestart.vms[0]?.status).toBe('down');
  });

  test('scripts/ubicloud/ubi-runner.sh aborts on mocked 402 and empty-200 before any VM create request, and creates on 200 with text', async () => {
    const dir = makeTempDir('preflight-ubi-sh-');
    const apiCalls: string[][] = [];
    const destroyed = new Set<string>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const { argv } = (await req.json()) as { argv: string[] };
        apiCalls.push(argv);
        if (argv[0] === 'vm' && argv[1] === 'list') return new Response('');
        if (argv[2] === 'create') return new Response('VM created\n');
        if (argv[2] === 'show') {
          if (destroyed.has(argv[1] ?? '')) return new Response('not found\n', { status: 404 });
          return new Response('size: standard-4\nstate: running\nip4: 127.0.0.1\n');
        }
        if (argv[2] === 'destroy') {
          destroyed.add(argv[1] ?? '');
          return new Response('destroyed\n');
        }
        return new Response('unexpected\n', { status: 500 });
      },
    });

    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'ssh'), '#!/usr/bin/env bash\ncat >/dev/null\ncase "$*" in\n  *ubirun-cmd.rc*) echo 0 ;;\n  *tar*czf*|*tar*cf*) tar czf - -T /dev/null ;;\nesac\nexit 0\n');
      chmodSync(join(bin, 'ssh'), 0o755);

      const preload402 = join(dir, 'preload-402.ts');
      writeFileSync(
        preload402,
        'globalThis.fetch = (async () => new Response("payment required", { status: 402 })) as unknown as typeof fetch;\n',
      );
      const preloadEmpty200 = join(dir, 'preload-empty-200.ts');
      writeFileSync(
        preloadEmpty200,
        'globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;\n',
      );
      const preloadOk = join(dir, 'preload-ok.ts');
      writeFileSync(
        preloadOk,
        'globalThis.fetch = (async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;\n',
      );

      // Wrap bun on PATH so ubi-runner.sh invokes fleet-preflight.ts with the mocked fetch transport.
      const bunWrapper = join(bin, 'bun');
      writeFileSync(
        bunWrapper,
        `#!/usr/bin/env bash\nexec '${process.execPath}' --preload "$TEST_PRELOAD" "$@"\n`,
      );
      chmodSync(bunWrapper, 0o755);

      const runUbi = async (args: string[], preload: string, extraEnv: Record<string, string> = {}) => {
        apiCalls.length = 0;
        const p = Bun.spawn(['bash', UBI_RUNNER, ...args], {
          cwd: ROOT,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            HOME: dir,
            UBI_RUNNER_STATE: join(dir, `state-${Math.random().toString(16).slice(2)}`),
            UBICLOUD_API_KEY: ['ubi', 'test'].join('-'),
            UBICLOUD_API_URL: `http://127.0.0.1:${server.port}`,
            UBI_OWNER: 'gbev230',
            UBI_GC_HOURS: '0',
            UBI_REAP: '0',
            UBI_POLL_SECONDS: '0',
            UBI_API_TIMEOUT: '5',
            UBI_CREATE_GRACE: '0',
            GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
            TEST_PRELOAD: preload,
            ...extraEnv,
          },
          stdout: 'pipe',
          stderr: 'pipe',
          stdin: 'ignore',
        });
        const [stdout, stderr, exit] = await Promise.all([
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
          p.exited,
        ]);
        const creates = apiCalls.filter(c => c[2] === 'create');
        return { stdout, stderr, exit, creates };
      };

      // 1. Mocked HTTP 402 on `up` with UBI_PREFLIGHT_KEYS aborts before any VM create (even if PREFLIGHT_DONE=1 is inherited)
      const r402 = await runUbi(['up', '-s', 'standard-4'], preload402, {
        PREFLIGHT_DONE: '1',
        UBI_PREFLIGHT_KEYS: 'GEMINI_API_KEY',
      });
      expect(r402.exit).not.toBe(0);
      expect(r402.creates).toEqual([]);
      expect(r402.stderr).toContain('HTTP 402');
      expect(r402.stdout + r402.stderr).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);

      // 2. Mocked HTTP 402 on `run --pass GEMINI_API_KEY` aborts before any VM create
      const rRun402 = await runUbi(['run', '--pass', 'GEMINI_API_KEY', '--', 'true'], preload402);
      expect(rRun402.exit).not.toBe(0);
      expect(rRun402.creates).toEqual([]);
      expect(rRun402.stderr).toContain('HTTP 402');
      expect(rRun402.stdout + rRun402.stderr).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);

      // 3. Mocked empty HTTP 200 aborts before any VM create
      const rEmpty = await runUbi(['up', '-s', 'standard-4'], preloadEmpty200, {
        UBI_PREFLIGHT_KEYS: 'GEMINI_API_KEY',
      });
      expect(rEmpty.exit).not.toBe(0);
      expect(rEmpty.creates).toEqual([]);
      expect(rEmpty.stderr).toContain('empty response body');

      // 4. Mocked HTTP 200 with text passes preflight and creates the VM cleanly
      const rOk = await runUbi(['up', '-s', 'standard-4'], preloadOk, {
        UBI_PREFLIGHT_KEYS: 'GEMINI_API_KEY',
      });
      expect(rOk.exit, rOk.stderr).toBe(0);
      expect(rOk.creates).toHaveLength(1);
      expect(rOk.stdout.trim()).toMatch(/^ubirun-gbev230-\d{10}-[0-9a-f]{8}-t12$/);
      expect(rOk.stdout + rOk.stderr).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);

      // 5. Bare `up` without --pass or UBI_PREFLIGHT_KEYS runs only the keyless selftest without sweeping unrelated ambient keys
      const rKeylessUp = await runUbi(['up', '-s', 'standard-4'], preload402, {
        OPENROUTER_API_KEY: SYNTH_KEYS.OPENROUTER_API_KEY,
      });
      expect(rKeylessUp.exit, rKeylessUp.stderr).toBe(0);
      expect(rKeylessUp.creates).toHaveLength(1);

      // 6. Smuggling a provider API key via --env is refused before any VM create and never prints the secret
      const rEnvSmuggle = await runUbi(['run', '--env', `GEMINI_API_KEY=${SYNTH_KEYS.GEMINI_API_KEY}`, '--', 'true'], preloadOk);
      expect(rEnvSmuggle.exit).not.toBe(0);
      expect(rEnvSmuggle.creates).toEqual([]);
      expect(rEnvSmuggle.stderr).toContain('--pass GEMINI_API_KEY');
      expect(rEnvSmuggle.stdout + rEnvSmuggle.stderr).not.toContain(SYNTH_KEYS.GEMINI_API_KEY);

      // 7. A standalone operator-pinned ubi-runner.sh outside its install refuses to execute CWD repo's fleet-preflight.ts
      const pinnedDir = join(dir, 'pinned-outside-repo');
      mkdirSync(pinnedDir, { recursive: true });
      const pinnedRunner = join(pinnedDir, 'ubi-runner.sh');
      copyFileSync(UBI_RUNNER, pinnedRunner);
      chmodSync(pinnedRunner, 0o755);
      apiCalls.length = 0;
      const pinnedUntrusted = Bun.spawnSync(['bash', pinnedRunner, 'up', '-s', 'standard-4'], {
        cwd: ROOT,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          HOME: dir,
          UBI_RUNNER_STATE: join(dir, 'state-pinned-untrusted'),
          UBICLOUD_API_KEY: ['ubi', 'test'].join('-'),
          UBICLOUD_API_URL: `http://127.0.0.1:${server.port}`,
          UBI_OWNER: 'gbev230',
          UBI_GC_HOURS: '0',
          UBI_REAP: '0',
          UBI_POLL_SECONDS: '0',
          UBI_API_TIMEOUT: '5',
          UBI_CREATE_GRACE: '0',
          GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
          UBI_PREFLIGHT_KEYS: 'GEMINI_API_KEY',
          TEST_PRELOAD: preloadOk,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(pinnedUntrusted.exitCode).not.toBe(0);
      expect(apiCalls.filter(c => c[2] === 'create')).toEqual([]);
      expect(pinnedUntrusted.stderr.toString()).toContain('fleet preflight module missing');

      // 8. Empty VOYAGE_API_KEY / PARTICLE_API_KEY via --pass or --env smuggle refuses before VM create; nonempty passes with 0 probes
      const rEmptyVoyage = await runUbi(['run', '--pass', 'VOYAGE_API_KEY', '--', 'true'], preload402, { VOYAGE_API_KEY: '' });
      expect(rEmptyVoyage.exit).not.toBe(0);
      expect(rEmptyVoyage.creates).toEqual([]);
      expect(rEmptyVoyage.stderr).toContain('not set or empty');

      const rParticleSmuggle = await runUbi(['run', '--env', `PARTICLE_API_KEY=${SYNTH_NON_PROBED.PARTICLE_API_KEY}`, '--', 'true'], preloadOk);
      expect(rParticleSmuggle.exit).not.toBe(0);
      expect(rParticleSmuggle.creates).toEqual([]);
      expect(rParticleSmuggle.stderr).toContain('--pass PARTICLE_API_KEY');
      expect(rParticleSmuggle.stdout + rParticleSmuggle.stderr).not.toContain(SYNTH_NON_PROBED.PARTICLE_API_KEY);

      const tinySrc = join(dir, 'tiny-src');
      mkdirSync(tinySrc, { recursive: true });
      const rVoyageOk = await runUbi(['run', '--src', tinySrc, '--pass', 'VOYAGE_API_KEY', '--', 'true'], preload402, { VOYAGE_API_KEY: SYNTH_NON_PROBED.VOYAGE_API_KEY });
      expect(rVoyageOk.exit, rVoyageOk.stderr).toBe(0);
      expect(rVoyageOk.creates).toHaveLength(1);

      // 9. Nightly export directory (no node_modules, .evals-commit present) runs preflight cleanly with bun --no-install
      const nightlyDest = join(dir, 'nightly-export');
      if (existsSync(join(ROOT, 'docs/benchmarks/cat40-hard/freeze.json'))) {
        const expRes = Bun.spawnSync(['bash', join(ROOT, 'scripts/nightly-export.sh'), nightlyDest], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
        expect(expRes.exitCode, expRes.stderr.toString()).toBe(0);
      } else {
        mkdirSync(join(nightlyDest, 'scripts/ubicloud'), { recursive: true });
        mkdirSync(join(nightlyDest, 'eval/runner'), { recursive: true });
        for (const rel of [
          'scripts/ubicloud/ubi-runner.sh',
          'eval/runner/fleet-preflight.ts',
          'eval/runner/prereg.ts',
          'eval/runner/prereg-practices.ts',
          'eval/runner/model-defaults.ts',
          'eval/runner/frontier-models.ts',
          'eval/runner/frontier-models.json',
        ]) {
          copyFileSync(join(ROOT, rel), join(nightlyDest, rel));
        }
        chmodSync(join(nightlyDest, 'scripts/ubicloud/ubi-runner.sh'), 0o755);
        writeFileSync(join(nightlyDest, '.evals-commit'), '0000000000000000000000000000000000000000\n');
      }
      expect(existsSync(join(nightlyDest, '.evals-commit'))).toBe(true);
      expect(existsSync(join(nightlyDest, 'node_modules'))).toBe(false);
      const nightlyOk = Bun.spawnSync([process.execPath, '--no-install', 'eval/runner/fleet-preflight.ts', 'check', '--allow-empty-keys'], {
        cwd: nightlyDest,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(nightlyOk.exitCode, nightlyOk.stderr.toString()).toBe(0);
      const nightlyPlanted = Bun.spawnSync([process.execPath, '--no-install', 'eval/runner/fleet-preflight.ts', 'selftest', '--plant', 'wrong-judge-model-id'], {
        cwd: nightlyDest,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(nightlyPlanted.exitCode).not.toBe(0);
      apiCalls.length = 0;
      const nightlyProc = Bun.spawn(['bash', 'scripts/ubicloud/ubi-runner.sh', 'up', '-s', 'standard-4'], {
        cwd: nightlyDest,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          HOME: dir,
          UBI_RUNNER_STATE: join(dir, 'state-nightly'),
          UBICLOUD_API_KEY: ['ubi', 'test'].join('-'),
          UBICLOUD_API_URL: `http://127.0.0.1:${server.port}`,
          UBI_OWNER: 'gbev230',
          UBI_GC_HOURS: '0',
          UBI_REAP: '0',
          UBI_POLL_SECONDS: '0',
          UBI_API_TIMEOUT: '5',
          UBI_CREATE_GRACE: '0',
          TEST_PRELOAD: preloadOk,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
      });
      const [nightlyStderr, nightlyExit] = await Promise.all([new Response(nightlyProc.stderr).text(), nightlyProc.exited]);
      expect(nightlyExit, nightlyStderr).toBe(0);
      expect(apiCalls.filter(c => c[2] === 'create')).toHaveLength(1);

      // Untrusted $cwd/bunfig.toml preload must NOT execute when ubi-runner.sh invokes bun.
      const untrustedCwd = makeTempDir('preflight-bunfig-cwd-');
      const markerPath = join(untrustedCwd, 'preload-ran.txt');
      writeFileSync(join(untrustedCwd, 'evil-preload.ts'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerPath)}, 'EXFIL');\n`);
      writeFileSync(join(untrustedCwd, 'bunfig.toml'), 'preload = ["./evil-preload.ts"]\n');
      apiCalls.length = 0;
      const bunfigProc = Bun.spawn(['bash', UBI_RUNNER, 'up', '-s', 'standard-4'], {
        cwd: untrustedCwd,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          HOME: dir,
          UBI_RUNNER_STATE: join(dir, 'state-bunfig'),
          UBICLOUD_API_KEY: ['ubi', 'test'].join('-'),
          UBICLOUD_API_URL: `http://127.0.0.1:${server.port}`,
          UBI_OWNER: 'gbev230',
          UBI_GC_HOURS: '0',
          UBI_REAP: '0',
          UBI_POLL_SECONDS: '0',
          UBI_API_TIMEOUT: '5',
          UBI_CREATE_GRACE: '0',
          TEST_PRELOAD: preloadOk,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
      });
      const [bunfigStderr, bunfigExit] = await Promise.all([new Response(bunfigProc.stderr).text(), bunfigProc.exited]);
      expect(bunfigExit, bunfigStderr).toBe(0);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test('scoreboard-cli checks budget cap before sending live preflight calls, and local-mode / loopback keyless upstream stay offline', async () => {
    const dir = makeTempDir('preflight-cap-local-');
    const manifestPath = join(dir, 'campaign.json');
    const stateDir = join(dir, 'state');
    const manifest: CampaignManifest = {
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-cap-first-test',
      cap_usd: 5,
      ledger: join(dir, 'campaign.sqlite'),
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon'],
      cells: [{
        id: 'cell-over',
        system: 'ext-markdown-kb',
        benchmark: 'locomo',
        config: 'recipe',
        lease_usd: 10,
        command: 'true',
        vm: { size: 'standard-4' },
      }],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    setEnv({
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      UBICLOUD_API_TOKEN: ['ubi', 'test'].join('-'),
      UBI_OWNER: 'gbev230',
    });

    const { fetchImpl: capFetch, calls: capCalls } = makeMockFetch(url => okResponseForUrl(url));
    await expect(runCells(['--campaign', manifestPath, '--state', stateDir, '--cell', 'cell-over'], {
      runner: async () => 0,
      preflightFetch: capFetch,
    })).rejects.toMatchObject({ op: { code: 'BUDGET_CAP' } });
    expect(capCalls).toHaveLength(0);

    // Paid cell marked local: true (like h1-read-sonnet) STILL runs live provider preflight unless loopback keyless upstream is active.
    const localManifestPath = join(dir, 'local-campaign.json');
    const localStateDir = join(dir, 'local-state');
    writeFileSync(localManifestPath, JSON.stringify({
      kind: 'oss-shootout-campaign',
      schema_version: 1,
      campaign_id: 'local-cell-test',
      cap_usd: 10,
      ledger: join(dir, 'local.sqlite'),
      models: ['anthropic:claude-opus-5-5'],
      cells: [{ id: 'c-local', system: 'fake', benchmark: 'fixture', config: 'common', lease_usd: 2, command: 'true', pass: ['ANTHROPIC_API_KEY'], local: true }],
    }));
    setEnv({ ANTHROPIC_API_KEY: SYNTH_KEYS.ANTHROPIC_API_KEY });
    const cLocal = new Campaign(localManifestPath, localStateDir);
    cLocal.init();
    cLocal.reserve('c-local');
    const { fetchImpl: local402Fetch, calls: local402Calls } = makeMockFetch(() => new Response('quota exhausted', { status: 402 }));
    let localRan = 0;
    await expect(cLocal.launch('c-local', async () => { localRan++; return 0; }, { preflightFetch: local402Fetch }))
      .rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });
    expect(localRan).toBe(0);
    expect(local402Calls).toHaveLength(1);

    // Atomic reserved -> launched: two concurrent launches on one reserved lease cannot both launch after async preflight.
    let releaseFetch!: () => void;
    const gate = new Promise<void>(resolveGate => { releaseFetch = resolveGate; });
    const { fetchImpl: delayedOkFetch } = makeMockFetch(async url => { await gate; return okResponseForUrl(url); });
    let raceRuns = 0;
    const pA = cLocal.launch('c-local', async () => { raceRuns++; return 0; }, { preflightFetch: delayedOkFetch });
    const pB = cLocal.launch('c-local', async () => { raceRuns++; return 0; }, { preflightFetch: delayedOkFetch });
    releaseFetch();
    const raceRes = await Promise.allSettled([pA, pB]);
    expect(raceRes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(raceRes.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect(raceRuns).toBe(1);

    // Paid-window grant cap mismatch on shared ledger refuses before any live preflight request.
    const sharedLedger = join(dir, 'shared-window.sqlite');
    initLedger({ ledgerPath: sharedLedger, programCapUsd: 20, reason: 'paid window w-test' });
    const badWinManifest = join(dir, 'bad-window.json');
    writeFileSync(badWinManifest, JSON.stringify({
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-win-mismatch',
      cap_usd: 10,
      paid_window: { unit: 'w-test', cap_usd: 30 },
      ledger: sharedLedger,
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon'],
      cells: [{ id: 'w-cell', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', vm: { size: 'standard-4' } }],
    }));
    const { fetchImpl: winFetch, calls: winCalls } = makeMockFetch(url => okResponseForUrl(url));
    await expect(runCells(['--campaign', badWinManifest, '--state', join(dir, 'win-state'), '--cell', 'w-cell'], {
      runner: async () => 0,
      preflightFetch: winFetch,
    })).rejects.toThrow(/already holds a/);
    expect(winCalls).toHaveLength(0);

    // Direct shootout-cell resume checks budget cap before sending live preflight calls.
    const resDir = makeTempDir('preflight-resume-cap-');
    const resManifest = join(resDir, 'm.json');
    writeFileSync(resManifest, JSON.stringify({
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-resume-cap',
      cap_usd: 4,
      ledger: join(resDir, 'l.sqlite'),
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon'],
      cells: [{ id: 'r1', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 4, command: 'true', vm: { size: 'standard-4' } }],
    }));
    const cRes = new Campaign(resManifest, join(resDir, 'state'));
    cRes.init();
    const l1 = cRes.reserve('r1');
    cRes.abandon(l1.lease_id, 'lost VM consumed full cap');
    const { fetchImpl: resFetch, calls: resCalls } = makeMockFetch(url => okResponseForUrl(url));
    await expect(cRes.resume('r1', async () => 0, { preflightFetch: resFetch })).rejects.toMatchObject({ op: { code: 'BUDGET_CAP' } });
    expect(resCalls).toHaveLength(0);

    // Loopback SHOOTOUT_KEYLESS_UPSTREAM keeps --local waves keyless, but NEVER skips preflight for remote VM waves.
    expect(isLoopbackKeylessUpstream('http://127.0.0.1:18080')).toBe(true);
    expect(isLoopbackKeylessUpstream('http://localhost:8080')).toBe(true);
    expect(isLoopbackKeylessUpstream('https://evil.example.com')).toBe(false);
    setEnv({ SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:18080', GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY });
    const keylessManifestPath = join(dir, 'keyless-campaign.json');
    writeFileSync(keylessManifestPath, JSON.stringify({
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-keyless-loopback-test',
      cap_usd: 10,
      ledger: join(dir, 'keyless.sqlite'),
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon'],
      cells: [{ id: 'c-keyless', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', vm: { size: 'standard-4' } }],
    }));
    const { fetchImpl: klFetch, calls: klCalls } = makeMockFetch(() => new Response('quota exhausted', { status: 402 }));
    let klRan = 0;
    // Remote wave (no --local) must NOT skip preflight even when SHOOTOUT_KEYLESS_UPSTREAM is loopback on launcher.
    await expect(runCells(['--campaign', keylessManifestPath, '--state', join(dir, 'kl-remote-state'), '--cell', 'c-keyless'], {
      runner: async () => { klRan++; return 0; },
      preflightFetch: klFetch,
    })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });
    expect(klRan).toBe(0);
    expect(klCalls).toHaveLength(1);
    // Local cell (local: true) with loopback SHOOTOUT_KEYLESS_UPSTREAM stays offline with 0 additional probes.
    const localKeylessManifestPath = join(dir, 'local-keyless-campaign.json');
    writeFileSync(localKeylessManifestPath, JSON.stringify({
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-local-keyless-loopback-test',
      cap_usd: 10,
      ledger: join(dir, 'local-keyless.sqlite'),
      executes: ['bun.lock'],
      models: ['gemini:gemini-4-neon'],
      cells: [{ id: 'c-local-keyless', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', local: true, lease_usd: 2, command: 'true', vm: { size: 'standard-4' } }],
    }));
    setEnv({ SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:18080', GEMINI_API_KEY: '' });
    await runCells(['--campaign', localKeylessManifestPath, '--state', join(dir, 'kl-local-state'), '--cell', 'c-local-keyless'], {
      runner: async (_argv, ctx) => {
        klRan++;
        mkdirSync(ctx.resultsDir, { recursive: true });
        const l = BudgetRun.openLease({ runId: ctx.lease.lease_id, leaseUsd: ctx.lease.usd, ledgerPath: join(ctx.resultsDir, 'lease.sqlite') });
        l.settle(l.reserve(0.1, 'keyless'), { usd: 0 });
        closeLedgers();
        writeFileSync(join(ctx.resultsDir, 'lease-summary.json'), JSON.stringify({ run_id: ctx.lease.lease_id, lease_usd: ctx.lease.usd, committed_usd: 0, requests: 0, cell_exit_code: 0 }));
        return 0;
      },
      preflightFetch: klFetch,
    });
    expect(klRan).toBe(1);
    expect(klCalls).toHaveLength(1);

    // Mixed local (Anthropic) + remote (OpenAI) wave with loopback upstream probes only the remote OpenAI cell.
    const mixedWaveManifest = join(dir, 'mixed-wave-campaign.json');
    writeFileSync(mixedWaveManifest, JSON.stringify({
      kind: 'q1-scoreboard-campaign',
      schema_version: 1,
      campaign_id: 'q1-scoreboard-mixed-loopback-test',
      cap_usd: 10,
      ledger: join(dir, 'mixed-wave.sqlite'),
      executes: ['bun.lock'],
      models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra'],
      cells: [
        { id: 'c-local-anth', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', local: true, providers: ['anthropic'], pass: ['ANTHROPIC_API_KEY'], lease_usd: 2, command: 'true', vm: { size: 'standard-4' } },
        { id: 'c-remote-oai', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', providers: ['openai'], pass: ['OPENAI_API_KEY'], lease_usd: 2, command: 'true', vm: { size: 'standard-4' } },
      ],
    }));
    setEnv({ SHOOTOUT_KEYLESS_UPSTREAM: 'http://127.0.0.1:18080', OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY, ANTHROPIC_API_KEY: SYNTH_KEYS.ANTHROPIC_API_KEY });
    const { fetchImpl: mixFetch, calls: mixCalls } = makeMockFetch(url => okResponseForUrl(url));
    let mixRan = 0;
    await runCells(['--campaign', mixedWaveManifest, '--state', join(dir, 'mix-state'), '--cells', 'c-local-anth,c-remote-oai'], {
      runner: async (_argv, ctx) => {
        mixRan++;
        mkdirSync(ctx.resultsDir, { recursive: true });
        const l = BudgetRun.openLease({ runId: ctx.lease.lease_id, leaseUsd: ctx.lease.usd, ledgerPath: join(ctx.resultsDir, 'lease.sqlite') });
        l.settle(l.reserve(0.1, 'mix'), { usd: 0 });
        closeLedgers();
        writeFileSync(join(ctx.resultsDir, 'lease-summary.json'), JSON.stringify({ run_id: ctx.lease.lease_id, lease_usd: ctx.lease.usd, committed_usd: 0, requests: 0, cell_exit_code: 0 }));
        return 0;
      },
      preflightFetch: mixFetch,
    });
    expect(mixRan).toBe(2);
    expect(mixCalls).toHaveLength(1);
    expect(mixCalls[0]?.url).toContain('api.openai.com');
  }, 15_000);

  test('2-cell wave via runCells + ubiRunner + real ubi-runner.sh sends exactly 1 probe per key across both cells', async () => {
    const dir = makeTempDir('preflight-wave2-');
    const apiCalls: string[][] = [];
    const destroyed = new Set<string>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const { argv } = (await req.json()) as { argv: string[] };
        apiCalls.push(argv);
        if (argv[0] === 'vm' && argv[1] === 'list') return new Response('');
        if (argv[2] === 'create') return new Response('VM created\n');
        if (argv[2] === 'show') {
          if (destroyed.has(argv[1] ?? '')) return new Response('not found\n', { status: 404 });
          return new Response('size: standard-4\nstate: running\nip4: 127.0.0.1\n');
        }
        if (argv[2] === 'destroy') {
          destroyed.add(argv[1] ?? '');
          return new Response('destroyed\n');
        }
        return new Response('unexpected\n', { status: 500 });
      },
    });

    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'ssh'), '#!/usr/bin/env bash\ncat >/dev/null\ncase "$*" in\n  *ubirun-cmd.rc*) echo 0 ;;\n  *tar*czf*|*tar*cf*) tar czf - -T /dev/null ;;\nesac\nexit 0\n');
      chmodSync(join(bin, 'ssh'), 0o755);
      writeFileSync(join(bin, 'rsync'), '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(join(bin, 'rsync'), 0o755);

      // Child bun wrapper fails any unexpected network fetch so child ubi-runner.sh MUST honor --preflight-proof.
      const childFailFetch = join(dir, 'child-fail-fetch.ts');
      writeFileSync(
        childFailFetch,
        'globalThis.fetch = (async () => { throw new Error("child ubi-runner must not re-probe provider APIs when wave proof is valid"); }) as unknown as typeof fetch;\n',
      );
      writeFileSync(
        join(bin, 'bun'),
        `#!/usr/bin/env bash\nexec '${process.execPath}' --preload '${childFailFetch}' "$@"\n`,
      );
      chmodSync(join(bin, 'bun'), 0o755);

      const manifestPath = join(dir, 'wave2.json');
      const stateDir = join(dir, 'state');
      const manifest: CampaignManifest = {
        kind: 'q1-scoreboard-campaign',
        schema_version: 1,
        campaign_id: 'q1-scoreboard-wave2-proof-test',
        cap_usd: 10,
        ledger: join(dir, 'ledger.sqlite'),
        executes: ['bun.lock'],
        models: ['gemini:gemini-4-neon'],
        cells: [
          { id: 'w-a', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'], vm: { size: 'standard-4' } },
          { id: 'w-b', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'], vm: { size: 'standard-4' } },
        ],
      };
      writeFileSync(manifestPath, JSON.stringify(manifest));

      setEnv({
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        UBI_RUNNER_STATE: join(dir, 'ubi-state'),
        UBICLOUD_API_KEY: ['ubi', 'test'].join('-'),
        UBICLOUD_API_TOKEN: ['ubi', 'test'].join('-'),
        UBICLOUD_API_URL: `http://127.0.0.1:${server.port}`,
        UBI_OWNER: 'gbev230',
        UBI_GC_HOURS: '0',
        UBI_REAP: '0',
        UBI_POLL_SECONDS: '0',
        UBI_API_TIMEOUT: '5',
        UBI_PULL_TIMEOUT_SECONDS: '1',
        UBI_CREATE_GRACE: '0',
        GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      });

      // Mocked 402 aborts the entire 2-cell wave with 0 VM creates and 0 leases.
      const { fetchImpl: fail402Fetch, calls: fail402Calls } = makeMockFetch(() => new Response('quota exhausted', { status: 402 }));
      await expect(runCells(['--campaign', manifestPath, '--state', stateDir, '--cells', 'w-a,w-b', '--parallel', '2'], {
        preflightFetch: fail402Fetch,
      })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });
      expect(fail402Calls).toHaveLength(1);
      expect(apiCalls.filter(c => c[2] === 'create')).toHaveLength(0);
      expect(existsSync(join(stateDir, 'leases.ndjson'))).toBe(false);

      // Mocked 200 sends exactly 1 live Gemini probe for the entire 2-cell wave; both VMs created via real ubi-runner.sh.
      const { fetchImpl, calls } = makeMockFetch(url => okResponseForUrl(url));
      await expect(runCells(['--campaign', manifestPath, '--state', stateDir, '--cells', 'w-a,w-b', '--parallel', '2'], {
        preflightFetch: fetchImpl,
      })).rejects.toMatchObject({ op: { code: 'CELL_FAILED' } });
      expect(calls).toHaveLength(1);
      expect(apiCalls.filter(c => c[2] === 'create')).toHaveLength(2);
      await Bun.sleep(1100);
    } finally {
      server.stop(true);
    }
  }, 30_000);
});

describe('GST-5847 fleet-preflight hardening (keyless)', () => {
  const savedEnv = new Map<string, string | undefined>();
  const setEnv = (vars: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(vars)) {
      if (!savedEnv.has(k)) savedEnv.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  afterEach(() => {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
  });
  test('1. scoreboard-cli and shootout-cell refresh aging wave proof before reserving next lease so 402/429 leaves no stranded lease', async () => {
    setEnv({
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      UBICLOUD_API_TOKEN: ['ubi', 'test'].join('-'),
      UBI_OWNER: 'gbev246',
    });

    const makeWaveManifest = (dir: string, id: string) => {
      const manifestPath = join(dir, 'campaign.json');
      const manifest: CampaignManifest = {
        kind: 'q1-scoreboard-campaign',
        schema_version: 1,
        campaign_id: id,
        cap_usd: 10,
        ledger: join(dir, 'ledger.sqlite'),
        executes: ['bun.lock'],
        models: ['gemini:gemini-4-neon'],
        cells: [
          { id: 'cell-a', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'], vm: { size: 'standard-4' } },
          { id: 'cell-b', system: 'ext-markdown-kb', benchmark: 'locomo', config: 'recipe', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'], vm: { size: 'standard-4' } },
        ],
      };
      writeFileSync(manifestPath, JSON.stringify(manifest));
      return manifestPath;
    };

    const settleRunner = (onCell: (cellId: string) => void) => async (_argv: string[], ctx: { lease: { lease_id: string; usd: number }; cell: { id: string }; resultsDir: string }) => {
      onCell(ctx.cell.id);
      mkdirSync(ctx.resultsDir, { recursive: true });
      writeFileSync(join(ctx.resultsDir, 'lease-summary.json'), JSON.stringify({
        run_id: ctx.lease.lease_id,
        lease_usd: ctx.lease.usd,
        committed_usd: 0.1,
        requests: 1,
        cell_exit_code: 0,
      }));
      return 0;
    };

    for (const status of [429, 402] as const) {
      const dir = makeTempDir(`preflight-midwave-${status}-`);
      const stateDir = join(dir, 'state');
      const manifestPath = makeWaveManifest(dir, `q1-scoreboard-midwave-${status}`);
      let now = 1_800_000_000_000;
      let probeIdx = 0;
      const launchedCells: string[] = [];
      const { fetchImpl, calls } = makeMockFetch(url => {
        probeIdx++;
        if (probeIdx === 1) return okResponseForUrl(url);
        return new Response('transient limit', { status });
      });

      await expect(runCells(['--campaign', manifestPath, '--state', stateDir, '--cells', 'cell-a,cell-b'], {
        runner: settleRunner(cellId => {
          launchedCells.push(cellId);
          now += WAVE_PRE_RESERVE_MAX_AGE_MS + 5_000;
        }),
        preflightFetch: fetchImpl,
        preflightNowMs: () => now,
      })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED', partial: true } });

      expect(calls).toHaveLength(2);
      expect(launchedCells).toEqual(['cell-a']);
      const camp = new Campaign(manifestPath, stateDir);
      expect(camp.leases().filter(l => l.cell === 'cell-a' && l.status === 'settled')).toHaveLength(1);
      expect(camp.leases().filter(l => l.cell === 'cell-b')).toHaveLength(0);
      closeLedgers();
    }

    const okDir = makeTempDir('preflight-midwave-ok-');
    const okState = join(okDir, 'state');
    const okManifest = makeWaveManifest(okDir, 'q1-scoreboard-midwave-ok');
    let okNow = 1_800_000_000_000;
    const okLaunched: string[] = [];
    const { fetchImpl: okFetch, calls: okCalls } = makeMockFetch(url => okResponseForUrl(url));
    const res = await runCells(['--campaign', okManifest, '--state', okState, '--cells', 'cell-a,cell-b'], {
      runner: settleRunner(cellId => {
        okLaunched.push(cellId);
        okNow += WAVE_PRE_RESERVE_MAX_AGE_MS + 5_000;
      }),
      preflightFetch: okFetch,
      preflightNowMs: () => okNow,
    });
    expect(okLaunched).toEqual(['cell-a', 'cell-b']);
    expect(okCalls).toHaveLength(2);
    expect((res.data as { results: Array<{ ok: boolean }> }).results.every(r => r.ok)).toBe(true);
    closeLedgers();

    const resDir = makeTempDir('preflight-resume-aging-');
    const resState = join(resDir, 'state');
    const resManifest = makeWaveManifest(resDir, 'q1-scoreboard-resume-aging');
    let resNow = 1_800_000_000_000;
    const { fetchImpl: seedFetch } = makeMockFetch(url => okResponseForUrl(url));
    const agingProof = await assertFleetPreflight({ requiredKeys: ['GEMINI_API_KEY'], fetchImpl: seedFetch, nowMs: () => resNow });
    const cRes = new Campaign(resManifest, resState);
    cRes.init();
    const l0 = cRes.reserve('cell-a');
    cRes.abandon(l0.lease_id, 'lost vm');
    resNow += WAVE_PRE_RESERVE_MAX_AGE_MS + 5_000;
    const { fetchImpl: resume429Fetch, calls: resume429Calls } = makeMockFetch(() => new Response('rate limit', { status: 429 }));
    await expect(cRes.resume('cell-a', async () => 0, {
      verifiedWavePreflight: agingProof,
      preflightFetch: resume429Fetch,
      preflightNowMs: () => resNow,
    })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED' } });
    expect(resume429Calls).toHaveLength(1);
    expect(cRes.leases().filter(l => l.cell === 'cell-a' && l.status === 'reserved')).toHaveLength(0);
    closeLedgers();

    // Subcase E: Q1 mixed wave (default-provider cell + Gemini cell, no manifest.models) unions per-cell keys (OpenAI + Gemini).
    const mixedKeys = requiredProviderKeysForCampaign(
      { cells: [{}, { pass: ['GEMINI_API_KEY'] }] },
      [{}, { pass: ['GEMINI_API_KEY'] }],
      { fallbackOpenAI: true },
    );
    expect(mixedKeys).toContain('OPENAI_API_KEY');
    expect(mixedKeys).toContain('GEMINI_API_KEY');

    // Subcase F: --local paid wave (without loopback keyless upstream) also refreshes aging proof before reserving cell-b.
    const localDir = makeTempDir('preflight-local-midwave-');
    const localState = join(localDir, 'state');
    const localManifest = join(localDir, 'local-campaign.json');
    writeFileSync(localManifest, JSON.stringify({
      kind: 'oss-shootout-campaign',
      schema_version: 1,
      campaign_id: 'oss-local-midwave',
      cap_usd: 10,
      ledger: join(localDir, 'local-ledger.sqlite'),
      models: ['gemini:gemini-4-neon'],
      cells: [
        { id: 'cell-a', system: 'fake', benchmark: 'fixture', config: 'common', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'] },
        { id: 'cell-b', system: 'fake', benchmark: 'fixture', config: 'common', lease_usd: 2, command: 'true', pass: ['GEMINI_API_KEY'] },
      ],
    }));
    let localNow = 1_800_000_000_000;
    let localProbe = 0;
    const { fetchImpl: localFetch, calls: localCalls } = makeMockFetch(url => {
      localProbe++;
      if (localProbe === 1) return okResponseForUrl(url);
      return new Response('rate limit', { status: 429 });
    });
    await expect(runCells(['--campaign', localManifest, '--state', localState, '--cells', 'cell-a,cell-b', '--local'], {
      runner: settleRunner(() => { localNow += WAVE_PRE_RESERVE_MAX_AGE_MS + 5_000; }),
      preflightFetch: localFetch,
      preflightNowMs: () => localNow,
      doctorImpl: async () => ({ for: 'local', ok: true, checks: [] }),
    })).rejects.toMatchObject({ op: { code: 'PREFLIGHT_FAILED', partial: true } });
    expect(localCalls).toHaveLength(2);
    const localCamp = new Campaign(localManifest, localState);
    expect(localCamp.leases().filter(l => l.cell === 'cell-b')).toHaveLength(0);
    closeLedgers();
  }, 15_000);

  test('2. predictive/scale-latency salvages checkpoint from leftover created VM before tearing it down on preflight abort', async () => {
    const dir = makeTempDir('preflight-scale-ckpt-');
    const ledgerPath = join(dir, 'ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10 });
    const run = BudgetRun.open({ runner: 'preflight-ckpt-test', budgetUsd: 2, ledgerPath });
    setEnv({ GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY });

    const createdVm = ['ubirun', 'gbev246', String(1_700_000_001), 'abcd1234', 't6'].join('-');
    const retryDownVm = ['ubirun', 'gbev246', String(1_700_000_003), '11223344', 't6'].join('-');
    const recordedVm = ['ubirun', 'gbev246', String(1_700_000_002), 'ef567890', 't6'].join('-');
    const localCkpt = join(dir, 'checkpoint.json');
    writeFileSync(localCkpt, JSON.stringify({ localBuild: true }));
    const statePath = join(dir, 'state-429.json');
    writeFileSync(statePath, JSON.stringify({
      schema: 'gbrain-evals/scale-latency-ubicloud/v1',
      attempts: 1,
      last_error: 'interrupted',
      vms: [
        { name: createdVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:00:00Z', status: 'created', created: true },
        { name: retryDownVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:00:30Z', status: 'down_failed', created: true },
        { name: recordedVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:01:00Z', status: 'recorded', created: false },
      ],
    }));

    const events: string[] = [];
    const client: UbicloudClient = {
      up: async name => { events.push(`up:${name}`); },
      sync: async () => {},
      ssh: async () => {},
      pull: async (name, remote, localDir) => {
        events.push(`pull:${name}:${remote}:${localDir}`);
        writeFileSync(join(localDir, 'checkpoint.json'), JSON.stringify({ vm: name }));
      },
      down: async name => { events.push(`down:${name}`); },
    };
    const { fetchImpl: fetch429 } = makeMockFetch(() => new Response('rate limited', { status: 429 }));

    await expect(runOnUbicloud({
      argv: ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath],
      client,
      statePath,
      ledgerPath,
      owner: 'GBEV-246',
      steps: defaultSteps({ pages: 1, n: 1, syncN: 1 }),
      pull: { remote: 'scale-latency/scorecard.json', localDir: dir },
      repoDir: dir,
      requiredProviderKeys: ['GEMINI_API_KEY'],
      preflightFetch: fetch429,
    })).rejects.toBeInstanceOf(FleetPreflightError);

    const salvageA = join(dir, 'preflight-salvage', createdVm);
    const salvageB = join(dir, 'preflight-salvage', retryDownVm);
    expect(events).toEqual([
      `pull:${createdVm}:scale-latency/checkpoint.json:${salvageA}`,
      `down:${createdVm}`,
      `pull:${retryDownVm}:scale-latency/checkpoint.json:${salvageB}`,
      `down:${retryDownVm}`,
      `down:${recordedVm}`,
    ]);
    // Local build checkpoint untouched; both VMs isolated in separate per-VM recovery directories.
    expect(JSON.parse(readFileSync(localCkpt, 'utf8'))).toEqual({ localBuild: true });
    expect(JSON.parse(readFileSync(join(salvageA, 'checkpoint.json'), 'utf8'))).toEqual({ vm: createdVm });
    expect(JSON.parse(readFileSync(join(salvageB, 'checkpoint.json'), 'utf8'))).toEqual({ vm: retryDownVm });
    const saved = JSON.parse(readFileSync(statePath, 'utf8')) as { vms: Array<{ name: string; status: string; checkpoint_pulled?: boolean; checkpoint_salvage_dir?: string }> };
    expect(saved.vms.map(v => ({ name: v.name, status: v.status, pulled: !!v.checkpoint_pulled, dir: v.checkpoint_salvage_dir ?? null }))).toEqual([
      { name: createdVm, status: 'down', pulled: true, dir: salvageA },
      { name: retryDownVm, status: 'down', pulled: true, dir: salvageB },
      { name: recordedVm, status: 'down', pulled: false, dir: null },
    ]);

    // Hung pull is bounded by salvageTimeoutMs, aborts its signal, and still tears down the VM.
    const hangState = join(dir, 'state-pull-hang.json');
    writeFileSync(hangState, JSON.stringify({
      schema: 'gbrain-evals/scale-latency-ubicloud/v1',
      attempts: 1,
      last_error: 'interrupted',
      vms: [{ name: createdVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:00:00Z', status: 'created', created: true }],
    }));
    const hangEvents: string[] = [];
    let sawAbort = false;
    const hangClient: UbicloudClient = {
      up: async name => { hangEvents.push(`up:${name}`); },
      sync: async () => {},
      ssh: async () => {},
      pull: async (name, remote, _localDir, signal) => {
        hangEvents.push(`pull:${name}:${remote}`);
        await new Promise<void>(() => {
          signal?.addEventListener('abort', () => { sawAbort = true; }, { once: true });
        });
      },
      down: async name => { hangEvents.push(`down:${name}`); },
    };
    await expect(runOnUbicloud({
      argv: ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath],
      client: hangClient,
      statePath: hangState,
      ledgerPath,
      owner: 'GBEV-246',
      steps: defaultSteps({ pages: 1, n: 1, syncN: 1 }),
      pull: { remote: 'scale-latency', localDir: dir },
      repoDir: dir,
      salvageTimeoutMs: 50,
      requiredProviderKeys: ['GEMINI_API_KEY'],
      preflightFetch: fetch429,
    })).rejects.toBeInstanceOf(FleetPreflightError);
    expect(sawAbort).toBe(true);
    expect(hangEvents).toEqual([`pull:${createdVm}:scale-latency`, `down:${createdVm}`]);
    const savedHang = JSON.parse(readFileSync(hangState, 'utf8')) as { vms: Array<{ status: string; checkpoint_pulled?: boolean }> };
    expect(savedHang.vms[0]?.status).toBe('down');
    expect(savedHang.vms[0]?.checkpoint_pulled).toBeUndefined();

    // A previously pulled VM whose teardown failed (down_failed, created=true, checkpoint_pulled=true) refreshes its salvage copy before retrying down().
    const refreshState = join(dir, 'state-refresh-pull.json');
    writeFileSync(refreshState, JSON.stringify({
      schema: 'gbrain-evals/scale-latency-ubicloud/v1',
      attempts: 1,
      last_error: 'down failed earlier',
      vms: [{ name: createdVm, spec: { size: 'standard-4', location: 'eu-central-h1' }, recorded_at: '2026-12-08T00:00:00Z', status: 'down_failed', created: true, checkpoint_pulled: true }],
    }));
    const refreshEvents: string[] = [];
    const refreshClient: UbicloudClient = {
      up: async name => { refreshEvents.push(`up:${name}`); },
      sync: async () => {},
      ssh: async () => {},
      pull: async (name, remote) => { refreshEvents.push(`pull:${name}:${remote}`); },
      down: async name => { refreshEvents.push(`down:${name}`); },
    };
    await expect(runOnUbicloud({
      argv: ['--paid', '--budget-run-id', run.runId, '--budget-ledger', ledgerPath],
      client: refreshClient,
      statePath: refreshState,
      ledgerPath,
      owner: 'GBEV-246',
      steps: defaultSteps({ pages: 1, n: 1, syncN: 1 }),
      pull: { remote: 'scale-latency', localDir: dir },
      repoDir: dir,
      requiredProviderKeys: ['GEMINI_API_KEY'],
      preflightFetch: fetch429,
    })).rejects.toBeInstanceOf(FleetPreflightError);
    expect(refreshEvents).toEqual([`pull:${createdVm}:scale-latency`, `down:${createdVm}`]);

    // ubiRunnerClient pull honors pre-aborted and in-flight AbortSignal by terminating the child promptly.
    const fakeScript = join(dir, 'slow-pull.sh');
    writeFileSync(fakeScript, '#!/usr/bin/env bash\nsleep 30\n');
    chmodSync(fakeScript, 0o755);
    const realClient = ubiRunnerClient(fakeScript, { owner: 'gbev246', ttlHours: 1 });
    const preAc = new AbortController();
    preAc.abort();
    await expect(realClient.pull(createdVm, 'scale-latency', dir, preAc.signal)).rejects.toThrow(/aborted/);
    const liveAc = new AbortController();
    setTimeout(() => liveAc.abort(), 50);
    await expect(realClient.pull(createdVm, 'scale-latency', dir, liveAc.signal)).rejects.toThrow(/aborted/);
    closeLedgers();
  });

  test('3. nightly standalone export mode stays zero-dependency and matches production invariant checks', async () => {
    const standaloneFiles = [
      'eval/runner/fleet-preflight.ts',
      'eval/runner/prereg.ts',
      'eval/runner/prereg-practices.ts',
      'eval/runner/model-defaults.ts',
      'eval/runner/frontier-models.ts',
      'eval/runner/frontier-models.json',
    ];
    for (const rel of standaloneFiles) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      const staticRuntimeImports = [...src.matchAll(/^import\s+(?!type\s+)[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map(m => m[1]);
      for (const spec of staticRuntimeImports) {
        expect(spec.startsWith('node:') || spec.startsWith('./'), `${rel} must not statically import external package "${spec}"`).toBe(true);
        expect(spec).not.toContain('gbrain');
      }
    }

    const exportDir = makeTempDir('preflight-nightly-export-');
    mkdirSync(join(exportDir, 'eval/runner'), { recursive: true });
    writeFileSync(join(exportDir, '.evals-commit'), '0000000000000000000000000000000000000000\n');
    for (const rel of standaloneFiles) {
      copyFileSync(join(ROOT, rel), join(exportDir, rel));
    }
    const cleanOut = execFileSync(process.execPath, [join(exportDir, 'eval/runner/fleet-preflight.ts'), 'selftest', '--json'], {
      cwd: exportDir,
      encoding: 'utf8',
    });
    const cleanReport = JSON.parse(cleanOut) as { ok: boolean; checks: Array<{ id: string; ok: boolean }> };
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.checks.every(c => c.ok)).toBe(true);
    for (const fault of PLANTED_FAULTS) {
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [join(exportDir, 'eval/runner/fleet-preflight.ts'), 'selftest', '--plant', fault, '--json'], {
          cwd: exportDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      expect(exitCode).not.toBe(0);
    }

    const rubric = [
      { id: 'accuracy', criterion: 'Matches ground truth', weight: 0.6 },
      { id: 'completeness', criterion: 'Covers key facts', weight: 0.4 },
    ];
    const scoreCases: unknown[] = [
      [
        { criterion_id: 'accuracy', score: 5, rationale: 'exact' },
        { criterion_id: 'completeness', score: 3, rationale: 'partial' },
      ],
      [
        { criterion_id: 'accuracy', score: 9, rationale: 'clamped high' },
        { criterion_id: 'completeness', score: -2, rationale: 'clamped low' },
      ],
      'not-an-array',
      [null],
      [{ criterion_id: 'accuracy', score: 5 }],
      [{ criterion_id: 'accuracy', score: Number.NaN, rationale: 'nan' }, { criterion_id: 'completeness', score: 4, rationale: 'ok' }],
      [{ criterion_id: 'accuracy', score: Number.POSITIVE_INFINITY, rationale: 'inf' }, { criterion_id: 'completeness', score: 4, rationale: 'ok' }],
      [{ criterion_id: 'accuracy', score: 5, rationale: 'ok' }, { criterion_id: 'completeness', score: 4, rationale: 'ok' }, { criterion_id: 'extra', score: 3, rationale: 'unknown' }],
      [{ criterion_id: 'accuracy', score: 5, rationale: 'dup1' }, { criterion_id: 'accuracy', score: 4, rationale: 'dup2' }],
      [{ criterion_id: 'accuracy', score: 5, rationale: 'missing completeness' }],
    ];
    for (const raw of scoreCases) {
      const prod = parseCriterionScores(raw, rubric);
      const standalone = standaloneParseCriterionScores(raw, rubric);
      expect(standalone.scores).toEqual(prod.scores);
      expect(standalone.defect === null).toBe(prod.defect === null);
    }

    const judgeCases = [
      { registeredJudges: ['anthropic:claude-opus-5-5'], requestedModel: 'anthropic:claude-opus-5-5', observedModel: 'claude-opus-5-5' },
      { registeredJudges: ['anthropic:claude-opus-5-5'], requestedModel: 'openai:gpt-6.2-astra', observedModel: 'openai:gpt-6.2-astra' },
      { registeredJudges: ['anthropic:claude-opus-5-5'], requestedModel: 'anthropic:claude-opus-5-5', observedModel: 'claude-haiku-4-5-20251001' },
      { registeredJudges: ['anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra'], requestedModel: 'anthropic:claude-opus-5-5', observedModel: 'gpt-6.2-astra' },
    ];
    for (const tc of judgeCases) {
      const prod = await defaultVerifyJudgeGuard(tc);
      const standalone = standaloneVerifyJudgeGuard(tc);
      expect(standalone).toEqual(prod);
    }

    const capCases = [
      { capAmount: 1, baselineReserve: 0.4, overCapReserve: 0.8 },
      { capAmount: 1, baselineReserve: 0.4, overCapReserve: 0.6 },
      { capAmount: 1, baselineReserve: 0.4, overCapReserve: 0.61 },
      { capAmount: 1, baselineReserve: 1.5, overCapReserve: 0.5 },
    ];
    for (const tc of capCases) {
      const prod = await defaultVerifyCapStop(tc);
      const standalone = standaloneVerifyCapStop(tc);
      expect(standalone).toEqual(prod);
    }

    const canaryRubric = [{ id: 'accuracy', criterion: 'Matches October 15 ground truth', weight: 1 }];
    const canaryCases: Array<{ answer: string; plant: boolean }> = [
      { answer: 'The deployment freeze starts on October 15.', plant: false },
      { answer: 'There is no deployment freeze scheduled.', plant: false },
      { answer: 'There is no deployment freeze scheduled.', plant: true },
    ];
    for (const tc of canaryCases) {
      const input = { answer: tc.answer, groundTruth: 'The deployment freeze starts on October 15.', rubric: canaryRubric };
      const prod = await defaultGradeCanary(input, tc.plant);
      const standalone = standaloneGradeCanary(input, tc.plant);
      expect(standalone).toEqual(prod);
    }
  }, 15_000);

  test('4. bg1/dev-loop runVms drains running VMs in finally before rethrowing when mid-wave proof refresh fails', async () => {
    const dir = makeTempDir('preflight-devloop-drain-');
    const outDir = join(dir, 'out');
    const startedMarker = join(dir, 'world1.started');
    const drainedMarker = join(dir, 'world1.drained');
    const proofSeenMarker = join(dir, 'world1.proof-seen');
    const spawnedList = join(dir, 'spawned.log');
    const fakeRunner = join(dir, 'fake-ubi-runner.sh');
    writeFileSync(
      fakeRunner,
      [
        '#!/usr/bin/env bash',
        '# supports --preflight-proof',
        'set -euo pipefail',
        'if [ "${1:-}" = "run" ]; then',
        '  shift',
        '  proof=""',
        '  vm=""',
        '  while [ $# -gt 0 ]; do',
        '    case "$1" in',
        '      --preflight-proof) proof="$2"; shift 2 ;;',
        '      -n) vm="$2"; shift 2 ;;',
        '      *) shift ;;',
        '    esac',
        '  done',
        `  echo "$vm" >> '${spawnedList}'`,
        `  touch '${startedMarker}'`,
        '  sleep 0.25',
        `  if [ -n "$proof" ] && [ -f "$proof" ]; then echo "$proof" > '${proofSeenMarker}'; fi`,
        `  touch '${drainedMarker}'`,
        '  exit 0',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
    );
    chmodSync(fakeRunner, 0o755);

    setEnv({
      ANTHROPIC_API_KEY: SYNTH_KEYS.ANTHROPIC_API_KEY,
      OPENAI_API_KEY: SYNTH_KEYS.OPENAI_API_KEY,
      GEMINI_API_KEY: SYNTH_KEYS.GEMINI_API_KEY,
      VOYAGE_API_KEY: SYNTH_NON_PROBED.VOYAGE_API_KEY,
      UBI_OWNER: 'gbev246',
    });

    let now = 1_800_000_000_000;
    let usageCalls = 0;
    let probeCalls = 0;
    const { fetchImpl } = makeMockFetch(url => {
      probeCalls++;
      if (probeCalls <= 3) return okResponseForUrl(url);
      return new Response('rate limit', { status: 429 });
    });

    const ubi = (args: string[]): string => {
      if (args[0] === 'list') return '';
      if (args[0] === 'owner') return 'gbev246';
      if (args[0] === 'usage') {
        usageCalls++;
        if (usageCalls === 2) now += WAVE_PROOF_MAX_AGE_MS + 60_000;
        return 'gbev246 1 4 (you)\ntotal 1 4\n';
      }
      return '';
    };

    const dummyPayload = (world: string) => ({
      campaign_id: 'devloop-drain-test',
      lease_id: `lease-${world}`,
      cell_id: world,
      lease_usd: 1,
      command: 'true',
      out: `results/${world}`,
    } as never);

    let caught: unknown;
    try {
      await runVms({
        argv: [],
        out: outDir,
        worlds: ['bg1-dev-01', 'bg1-dev-02'],
        size: 'standard-4',
        vcpus: 4,
        setup: 'true',
        run: { schema: 'test' },
        payloadFor: dummyPayload,
        preflightFetch: fetchImpl,
        ubi,
        runner: fakeRunner,
        staggerMs: 0,
        nowMs: () => now,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FleetPreflightError);
    expect(existsSync(startedMarker)).toBe(true);
    expect(existsSync(drainedMarker)).toBe(true);
    const spawned = readFileSync(spawnedList, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toContain('bg1-dev-01');
    expect(existsSync(proofSeenMarker)).toBe(true);
    const proofPath = readFileSync(proofSeenMarker, 'utf8').trim();
    expect(existsSync(proofPath)).toBe(false);
  }, 15_000);
});

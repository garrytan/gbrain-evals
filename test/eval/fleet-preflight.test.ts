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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, initLedger } from '../../eval/runner/budget-ledger.ts';
import { runVms } from '../../eval/runner/bg1/dev-loop.ts';
import {
  assertFleetPreflight,
  FleetPreflightError,
  PLANTED_FAULTS,
  PROVIDER_KEY_ENVS,
  requiredProviderKeysForCampaign,
  runCli,
  runKeylessSelftest,
  runProviderKeyPreflight,
  type PreflightKeyEnv,
} from '../../eval/runner/fleet-preflight.ts';
import { defaultSteps, runOnUbicloud, type UbicloudClient } from '../../eval/runner/predictive/scale-latency/ubicloud.ts';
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
  if (url.includes('openrouter.ai/api/v1/key')) {
    return new Response(
      JSON.stringify({ data: { label: 'test-key', limit: 100, limit_remaining: 42 } }),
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

    const openrouterCall = calls.find(c => c.url.includes('openrouter.ai'))!;
    expect(openrouterCall.url).toBe('https://openrouter.ai/api/v1/key');
    expect(openrouterCall.init?.method).toBe('GET');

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
  });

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
    });
    const { fetchImpl } = makeMockFetch(url => (
      url.includes('generativelanguage.googleapis.com')
        ? new Response('payment required', { status: 402 })
        : okResponseForUrl(url)
    ));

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
    })).rejects.toBeInstanceOf(FleetPreflightError);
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
  });

  test('scripts/ubicloud/ubi-runner.sh aborts on mocked 402 and empty-200 before any VM create request, and creates on 200 with text', async () => {
    const dir = makeTempDir('preflight-ubi-sh-');
    const apiCalls: string[][] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const { argv } = (await req.json()) as { argv: string[] };
        apiCalls.push(argv);
        if (argv[0] === 'vm' && argv[1] === 'list') return new Response('');
        if (argv[2] === 'create') return new Response('VM created\n');
        if (argv[2] === 'show') return new Response('size: standard-4\nstate: running\nip4: 127.0.0.1\n');
        if (argv[2] === 'destroy') return new Response('destroyed\n');
        return new Response('unexpected\n', { status: 500 });
      },
    });

    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'ssh'), '#!/usr/bin/env bash\nexit 0\n');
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
    } finally {
      server.stop(true);
    }
  }, 30_000);
});

/**
 * Crash-safe atomic response cache in eval/runner/memory-qa/qa-v2.ts (issue #268):
 * readCachedReply treats missing (ENOENT/ENOTDIR), empty, truncated, or malformed cache
 * entries as a cache miss while propagating unexpected filesystem errors before calling a
 * provider; writeCachedReply writes via a unique sibling temp file + renameSync and cleans
 * up on failure; ChatClient.chat() treats cache write failures as best-effort so completed
 * provider replies and UsageReceipts are never lost or re-billed. Keyless: uses a local
 * loopback HTTP stub on 127.0.0.1 only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatClient,
  chatCacheKey,
  chatWithReceipts,
  readCachedReply,
  writeCachedReply,
  type ProviderReply,
} from '../../eval/runner/memory-qa/qa-v2.ts';
import { sumUsage, type UsageReceipt } from '../../eval/runner/usage-receipt.ts';

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

const OPENAI_KEY_ENV = ['OPENAI', 'API', 'KEY'].join('_');
const OPENAI_BASE_ENV = ['OPENAI', 'BASE', 'URL'].join('_');
const PARTICLE_KEY_ENV = ['PARTICLE', 'API', 'KEY'].join('_');
const PARTICLE_BASE_ENV = ['PARTICLE', 'BASE', 'URL'].join('_');
const DUMMY_KEY = ['keyless', 'test'].join('-');

const savedEnv = {
  openaiKey: process.env[OPENAI_KEY_ENV],
  openaiBase: process.env[OPENAI_BASE_ENV],
  particleKey: process.env[PARTICLE_KEY_ENV],
  particleBase: process.env[PARTICLE_BASE_ENV],
};

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'qa-v2-cache-torn-'));
  dirs.push(d);
  return d;
}

function startStub(replyText = 'fresh answer', finishReason = 'stop') {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      calls++;
      return Response.json({
        model: 'gpt-6.2-sol',
        choices: [{ message: { content: replyText }, finish_reason: finishReason }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      });
    },
  });
  servers.push(server);
  process.env[OPENAI_KEY_ENV] = DUMMY_KEY;
  process.env[OPENAI_BASE_ENV] = `http://127.0.0.1:${server.port}/v1`;
  return { getCalls: () => calls, port: server.port };
}

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  const pairs: Array<[string, string | undefined]> = [
    [OPENAI_KEY_ENV, savedEnv.openaiKey],
    [OPENAI_BASE_ENV, savedEnv.openaiBase],
    [PARTICLE_KEY_ENV, savedEnv.particleKey],
    [PARTICLE_BASE_ENV, savedEnv.particleBase],
  ];
  for (const [k, v] of pairs) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('qa-v2 crash-safe atomic response cache (#268)', () => {
  // Value: protects=torn, empty, truncated, or malformed cache files never poison a resume with SyntaxError or an empty answer; fails_when=ChatClient parses cache files outside try/catch or replays non-reply JSON objects; why_new=readCachedReply and writeCachedReply fix issue #268; seam=loopback 127.0.0.1 HTTP stub; no_claim=live provider behavior
  test('torn, empty, truncated, and malformed cache entries act as misses, heal atomically, and serve cached on second call', async () => {
    const badPayloads: Array<[string, string]> = [
      ['truncated json', '{"text":"partial'],
      ['empty file', ''],
      ['whitespace only', '   \n  '],
      ['json null', 'null'],
      ['json array', '[]'],
      ['json string', '"hello"'],
      ['json number', '42'],
      ['empty object', '{}'],
      ['missing text', JSON.stringify({ input_tokens: 10, output_tokens: 5 })],
      ['non-string text', JSON.stringify({ text: 123, input_tokens: 10, output_tokens: 5 })],
      ['missing tokens', JSON.stringify({ text: 'ok' })],
      ['string input_tokens', JSON.stringify({ text: 'ok', input_tokens: '10', output_tokens: 5 })],
      ['null output_tokens', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: null })],
      ['negative input_tokens', JSON.stringify({ text: 'ok', input_tokens: -1, output_tokens: 5 })],
      ['negative output_tokens', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: -2 })],
      ['non-string finish', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: 5, finish: 99 })],
      ['array usage', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: 5, usage: [] })],
      ['non-string response_model', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: 5, response_model: 42 })],
      ['non-object sent', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: 5, sent: 'bad' })],
      ['array response_meta', JSON.stringify({ text: 'ok', input_tokens: 10, output_tokens: 5, response_meta: [] })],
    ];

    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };

    for (const [label, raw] of badPayloads) {
      const stub = startStub(`healed:${label}`);
      const dir = tmpDir();
      const prompt = `prompt for ${label}`;
      const cachePath = join(dir, `${chatCacheKey(model, prompt, opts)}.json`);
      writeFileSync(cachePath, raw);

      expect(readCachedReply(cachePath)).toBeNull();

      const client = new ChatClient(dir, () => 0);
      const first = await client.chat(model, prompt, opts);
      expect(first).toMatchObject({
        text: `healed:${label}`,
        input_tokens: 11,
        output_tokens: 7,
        finish: 'stop',
        response_model: 'gpt-6.2-sol',
        cached: false,
        attempt_errors: [],
      });
      expect(stub.getCalls()).toBe(1);
      expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

      const second = await client.chat(model, prompt, opts);
      expect(second).toMatchObject({
        text: `healed:${label}`,
        input_tokens: 11,
        output_tokens: 7,
        finish: 'stop',
        response_model: 'gpt-6.2-sol',
        cached: true,
        attempt_errors: [],
      });
      expect(stub.getCalls()).toBe(1);
    }
  });

  // Value: protects=valid current, compat, legacy, and empty-string cached entries still replay with zero provider calls; fails_when=readCachedReply rejects legacy entries lacking finish/usage/response_model or rejects empty-string text; why_new=backwards compatibility guard for #268; seam=loopback 127.0.0.1 HTTP stub; no_claim=live provider behavior
  test('valid full, compat, legacy, and empty-string cached entries serve with 0 provider calls', async () => {
    const stub = startStub('should-not-be-called');
    const dir = tmpDir();
    const client = new ChatClient(dir, () => 0);
    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };

    // Full current entry
    const fullReply: ProviderReply = {
      text: 'cached full answer',
      input_tokens: 40,
      output_tokens: 12,
      finish: 'stop',
      usage: { prompt_tokens: 40, completion_tokens: 12 },
      response_model: 'gpt-6.2-sol',
    };
    const fullPath = join(dir, `${chatCacheKey(model, 'full', opts)}.json`);
    writeCachedReply(fullPath, fullReply);
    expect(await client.chat(model, 'full', opts)).toEqual({
      ...fullReply,
      cached: true,
      attempt_errors: [],
    });

    // Legacy entry written before finish, usage, and response_model existed
    const legacyPath = join(dir, `${chatCacheKey(model, 'legacy', opts)}.json`);
    writeFileSync(legacyPath, JSON.stringify({ text: 'old answer', input_tokens: 100, output_tokens: 20 }));
    const legacyOut = await client.chat(model, 'legacy', opts);
    expect(legacyOut).toEqual({
      text: 'old answer',
      input_tokens: 100,
      output_tokens: 20,
      finish: null,
      usage: null,
      response_model: null,
      cached: true,
      attempt_errors: [],
    });
    expect('sent' in legacyOut).toBe(false);
    expect('response_meta' in legacyOut).toBe(false);

    // Compat entry with sent + response_meta preserved
    const compatReply: ProviderReply = {
      text: 'compat cached',
      input_tokens: 30,
      output_tokens: 10,
      finish: 'stop',
      usage: { prompt_tokens: 30, completion_tokens: 10 },
      response_model: 'particle-ai/particle-1',
      sent: {
        effort_sent: 'high',
        effort_effective: 'high',
        output_limit_field: 'max_completion_tokens',
        output_limit: 16_000,
        temperature_sent: null,
        seed_sent: null,
      },
      response_meta: {
        metadata: { weight_version: 'default' },
        weight_version: 'default',
        service_tier: 'default',
        system_fingerprint: 'fp_1',
        non_default_tier: false,
        truncated: false,
      },
    };
    const compatPath = join(dir, `${chatCacheKey(model, 'compat', opts)}.json`);
    writeCachedReply(compatPath, compatReply);
    expect(await client.chat(model, 'compat', opts)).toEqual({
      ...compatReply,
      cached: true,
      attempt_errors: [],
    });

    // Legitimate empty-string reply
    const emptyTextPath = join(dir, `${chatCacheKey(model, 'empty-text', opts)}.json`);
    writeFileSync(emptyTextPath, JSON.stringify({ text: '', input_tokens: 5, output_tokens: 0, finish: 'stop', usage: null, response_model: null }));
    expect(await client.chat(model, 'empty-text', opts)).toMatchObject({
      text: '',
      input_tokens: 5,
      output_tokens: 0,
      cached: true,
    });

    expect(stub.getCalls()).toBe(0);
    expect(readCachedReply(join(dir, 'does-not-exist.json'))).toBeNull();
  });

  // Value: protects=unexpected filesystem read errors (such as EISDIR) fail before calling a paid provider instead of silently turning into cache misses; fails_when=readCachedReply swallows non-ENOENT readFileSync errors; why_new=review finding on qa-v2.ts:274; seam=existing-directory cache target + loopback 127.0.0.1 HTTP stub; no_claim=live provider behavior
  test('readCachedReply propagates unexpected filesystem errors before calling a provider', async () => {
    const stub = startStub('must-not-bill');
    const dir = tmpDir();
    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };
    const dirCollision = join(dir, `${chatCacheKey(model, 'eisdir-q', opts)}.json`);
    mkdirSync(dirCollision);

    expect(() => readCachedReply(dirCollision)).toThrow();
    const client = new ChatClient(dir, () => 0);
    await expect(client.chat(model, 'eisdir-q', opts)).rejects.toThrow();
    expect(stub.getCalls()).toBe(0);
  });

  // Value: protects=atomic writes leave zero .tmp files on success or failure, and cache write failures inside ChatClient.chat() preserve completed replies and UsageReceipts without re-billing; fails_when=writeCachedReply leaks temp files on rename failure or ChatClient discards completed replies/receipts on cache write failure; why_new=atomic temp+rename cleanup and receipt preservation for #268; seam=loopback 127.0.0.1 HTTP stubs colliding on target cache path after read miss; no_claim=filesystem crash durability beyond POSIX rename
  test('writeCachedReply cleans up .tmp files on failure, and ChatClient preserves replies and UsageReceipts when cache write fails', async () => {
    const dir = tmpDir();
    const target = join(dir, 'entry.json');
    const reply: ProviderReply = {
      text: 'atomic value',
      input_tokens: 15,
      output_tokens: 6,
      finish: 'stop',
      usage: { prompt_tokens: 15, completion_tokens: 6 },
      response_model: 'gpt-6.2-sol',
    };

    writeCachedReply(target, reply);
    expect(readCachedReply(target)).toEqual(reply);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(reply);
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Repeated writes leave valid JSON and zero .tmp files
    for (let i = 0; i < 10; i++) {
      writeCachedReply(target, { ...reply, text: `v${i}`, output_tokens: i });
    }
    expect(readCachedReply(target)).toMatchObject({ text: 'v9', output_tokens: 9 });
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Direct writeCachedReply throws and cleans up sibling .tmp when target is an existing directory
    const dirTarget = join(dir, 'occupied-dir.json');
    mkdirSync(dirTarget);
    expect(() => writeCachedReply(dirTarget, reply)).toThrow();
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Direct writeCachedReply throws cleanly when parent directory is missing
    expect(() => writeCachedReply(join(dir, 'missing-parent', 'entry.json'), reply)).toThrow();
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Through chatWithReceipts (OpenAI with 1 preceding 500 retry): cache write collision after provider
    // responds preserves completed reply, prior retry receipt, and ok usage receipt without retrying again.
    const chatDir = tmpDir();
    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };
    const blockedPath = join(chatDir, `${chatCacheKey(model, 'retry-then-write-fail', opts)}.json`);
    let openaiCalls = 0;
    const openaiSrv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        openaiCalls++;
        if (openaiCalls === 1) {
          return Response.json({ error: 'temporary 500' }, { status: 500 });
        }
        // Simulate filesystem collision appearing after readCachedReply missed
        mkdirSync(blockedPath, { recursive: true });
        return Response.json({
          model: 'gpt-6.2-sol',
          choices: [{ message: { content: 'paid once after retry' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 25, completion_tokens: 9 },
        });
      },
    });
    servers.push(openaiSrv);
    process.env[OPENAI_KEY_ENV] = DUMMY_KEY;
    process.env[OPENAI_BASE_ENV] = `http://127.0.0.1:${openaiSrv.port}/v1`;

    const origErr = console.error;
    const warnings: string[] = [];
    console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      const receipts: UsageReceipt[] = [];
      const out = await chatWithReceipts(
        new ChatClient(chatDir, () => 0),
        { role: 'reader', question_id: 'q1', replicate: 0, model, delivered: null },
        'retry-then-write-fail',
        opts,
        receipts,
      );
      expect(out).toMatchObject({
        text: 'paid once after retry',
        input_tokens: 25,
        output_tokens: 9,
        cached: false,
      });
      expect(out.attempt_errors).toHaveLength(1);
      expect(openaiCalls).toBe(2);
      expect(receipts.map(r => [r.attempt, r.status, r.from_cache])).toEqual([
        [0, 'error', false],
        [1, 'ok', false],
      ]);
      expect(sumUsage(receipts)).toMatchObject({
        records: 2,
        provider_calls: 2,
        errors: 1,
        retries: 1,
        input_total: 25,
        output_total: 9,
      });
      expect(readdirSync(chatDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
      expect(warnings.some(w => w.includes('cache write failed'))).toBe(true);

      // Through chatWithReceipts (particle:particle-1 compat provider): preserves completed reply,
      // request metadata, response_meta, and ok receipt without triggering outer re-billing retries.
      const particleDir = tmpDir();
      const particleModel = 'particle:particle-1';
      const particlePath = join(particleDir, `${chatCacheKey(particleModel, 'compat-write-fail', opts)}.json`);
      let particleCalls = 0;
      const particleSrv = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => {
          particleCalls++;
          mkdirSync(particlePath, { recursive: true });
          return Response.json({
            id: 'chatcmpl-1',
            model: 'particle-ai/particle-1',
            service_tier: 'default',
            system_fingerprint: 'fp_test',
            metadata: { weight_version: 'default' },
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'compat paid once' } }],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          });
        },
      });
      servers.push(particleSrv);
      process.env[PARTICLE_KEY_ENV] = DUMMY_KEY;
      process.env[PARTICLE_BASE_ENV] = `http://127.0.0.1:${particleSrv.port}/v1`;

      const compatReceipts: UsageReceipt[] = [];
      const compatOut = await chatWithReceipts(
        new ChatClient(particleDir, () => 0),
        { role: 'reader', question_id: 'q2', replicate: 0, model: particleModel, delivered: null },
        'compat-write-fail',
        opts,
        compatReceipts,
      );
      expect(compatOut).toMatchObject({
        text: 'compat paid once',
        input_tokens: 40,
        output_tokens: 15,
        cached: false,
      });
      expect(particleCalls).toBe(1);
      expect(compatReceipts).toHaveLength(1);
      expect(compatReceipts[0]).toMatchObject({
        status: 'ok',
        from_cache: false,
        answer: 'compat paid once',
        request: { effort_sent: 'high', output_limit: 16_000 },
        response_meta: { weight_version: 'default', service_tier: 'default', system_fingerprint: 'fp_test' },
      });
      expect(readdirSync(particleDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      console.error = origErr;
    }
  });

  // Value: protects=noCache, uncachedFinishes, and cacheIf keep exact behavior after wiring crash-safe helpers; fails_when=noCache reads/writes cache or uncachedFinishes/cacheIf writes cache files; why_new=regression guard on ChatClient cache controls; seam=loopback 127.0.0.1 HTTP stub; no_claim=live provider behavior
  test('noCache, uncachedFinishes, and cacheIf controls stay unchanged', async () => {
    const dir = tmpDir();
    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };

    // Pre-populate valid cache file
    const keyPath = join(dir, `${chatCacheKey(model, 'no-cache-q', opts)}.json`);
    writeCachedReply(keyPath, {
      text: 'pre-cached',
      input_tokens: 1,
      output_tokens: 1,
      finish: 'stop',
      usage: null,
      response_model: 'gpt-6.2-sol',
    });

    const stub = startStub('live-only');
    const noCacheClient = new ChatClient(dir, () => 0, undefined, { noCache: true });
    const out = await noCacheClient.chat(model, 'no-cache-q', opts);
    expect(out).toMatchObject({ text: 'live-only', cached: false });
    expect(stub.getCalls()).toBe(1);
    // Original cached file untouched by noCache call
    expect(readCachedReply(keyPath)?.text).toBe('pre-cached');

    // uncachedFinishes skips writing
    const dir2 = tmpDir();
    const stub2 = startStub('cut off', 'length');
    const c2 = new ChatClient(dir2, () => 0);
    const r2 = await c2.chat(model, 'trunc-q', { ...opts, uncachedFinishes: ['length'] });
    expect(r2).toMatchObject({ text: 'cut off', finish: 'length', cached: false });
    expect(stub2.getCalls()).toBe(1);
    expect(readdirSync(dir2)).toEqual([]);

    // cacheIf returning false skips writing
    const dir3 = tmpDir();
    const stub3 = startStub('no verdict', 'stop');
    const c3 = new ChatClient(dir3, () => 0);
    const r3 = await c3.chat(model, 'predicate-q', { ...opts, cacheIf: () => false });
    expect(r3).toMatchObject({ text: 'no verdict', cached: false });
    expect(stub3.getCalls()).toBe(1);
    expect(readdirSync(dir3)).toEqual([]);
  });
});

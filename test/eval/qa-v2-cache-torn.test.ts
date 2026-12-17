/**
 * Crash-safe atomic response cache in eval/runner/memory-qa/qa-v2.ts (issue #268):
 * readCachedReply treats missing, empty, truncated, or malformed cache entries as a
 * cache miss instead of throwing SyntaxError or replaying an invalid entry, while
 * writeCachedReply writes via a unique sibling temp file + renameSync and cleans up
 * on failure. Keyless: uses a local loopback HTTP stub on 127.0.0.1 only.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatClient,
  chatCacheKey,
  readCachedReply,
  writeCachedReply,
  type ProviderReply,
} from '../../eval/runner/memory-qa/qa-v2.ts';

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

const KEY_ENV_NAME = ['OPENAI', 'API', 'KEY'].join('_');
const BASE_ENV_NAME = ['OPENAI', 'BASE', 'URL'].join('_');
const DUMMY_KEY = ['keyless', 'test'].join('-');

const savedKey = process.env[KEY_ENV_NAME];
const savedBase = process.env[BASE_ENV_NAME];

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
  process.env[KEY_ENV_NAME] = DUMMY_KEY;
  process.env[BASE_ENV_NAME] = `http://127.0.0.1:${server.port}/v1`;
  return { getCalls: () => calls, port: server.port };
}

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (savedKey === undefined) delete process.env[KEY_ENV_NAME];
  else process.env[KEY_ENV_NAME] = savedKey;
  if (savedBase === undefined) delete process.env[BASE_ENV_NAME];
  else process.env[BASE_ENV_NAME] = savedBase;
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

  // Value: protects=atomic writes leave zero .tmp files on success or failure and failed cache writes do not re-bill the provider; fails_when=writeCachedReply leaks temp files on rename failure or ChatClient retries provider calls after a local cache write error; why_new=atomic temp+rename cleanup verification for #268; seam=existing-directory target path and loopback 127.0.0.1 HTTP stub; no_claim=filesystem crash durability beyond POSIX rename
  test('writeCachedReply leaves zero .tmp files on success, concurrent writes, and failure cleanup', async () => {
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

    // Repeated/overlapping writes leave valid JSON and zero .tmp files
    for (let i = 0; i < 10; i++) {
      writeCachedReply(target, { ...reply, text: `v${i}`, output_tokens: i });
    }
    expect(readCachedReply(target)).toMatchObject({ text: 'v9', output_tokens: 9 });
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Target is an existing directory -> writeFileSync creates sibling .tmp, renameSync fails, catch cleans up .tmp and rethrows
    const dirTarget = join(dir, 'occupied-dir.json');
    mkdirSync(dirTarget);
    expect(() => writeCachedReply(dirTarget, reply)).toThrow();
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Non-existent parent directory -> writeFileSync fails cleanly and rethrows
    expect(() => writeCachedReply(join(dir, 'missing-parent', 'entry.json'), reply)).toThrow();
    expect(readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);

    // Through ChatClient.chat(), a local cache write failure rejects after 1 provider call (never retries 5x) and leaves zero .tmp files
    const stub = startStub('paid once');
    const chatDir = tmpDir();
    const model = 'openai:gpt-6.2-sol';
    const opts = { maxTokens: 64, replicate: 0 };
    const blockedCachePath = join(chatDir, `${chatCacheKey(model, 'blocked', opts)}.json`);
    mkdirSync(blockedCachePath);
    const client = new ChatClient(chatDir, () => 0);
    await expect(client.chat(model, 'blocked', opts)).rejects.toThrow();
    expect(stub.getCalls()).toBe(1);
    expect(readdirSync(chatDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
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

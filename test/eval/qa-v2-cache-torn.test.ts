/**
 * A reader or judge reply cached by ChatClient (eval/runner/memory-qa/qa-v2.ts) that is torn (a run killed mid-write)
 * or holds no reply is a cache miss: the call is made once more and the file rewritten, instead of every later run
 * against that cache failing on a JSON parse error, or replaying an empty answer. Keyless: the provider is a stub on
 * loopback (#268).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatClient, chatCacheKey } from '../../eval/runner/memory-qa/qa-v2.ts';

const tmp = mkdtempSync(join(tmpdir(), 'qa-v2-cache-torn-'));
const MODEL = 'openai:gpt-6.2-sol';
let calls = 0;
let server: ReturnType<typeof Bun.serve>;
const saved = { url: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY };

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { calls++; return Response.json({ model: 'gpt-6.2-sol', choices: [{ message: { content: 'stub reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }); } });
  Object.assign(process.env, { OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`, OPENAI_API_KEY: 'keyless-test' });
});
afterAll(() => {
  server.stop(true);
  for (const [k, v] of [['OPENAI_BASE_URL', saved.url], ['OPENAI_API_KEY', saved.key]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(tmp, { recursive: true, force: true });
});

/** A fresh cache folder whose entry for `prompt` holds `body`, as a torn or foreign write would leave it. */
function seeded(name: string, prompt: string, body: string) {
  const root = join(tmp, name);
  mkdirSync(root, { recursive: true });
  const opts = { maxTokens: 64, replicate: 0 };
  const path = join(root, `${chatCacheKey(MODEL, prompt, opts)}.json`);
  writeFileSync(path, body);
  return { root, opts, path };
}

describe('ChatClient cache: a torn or empty entry is a miss, never an error or an empty answer (#268)', () => {
  for (const [name, body] of [['truncated', '{"text":"stub re'], ['empty', ''], ['null', 'null'], ['no text', '{"input_tokens":1}'], ['array', '[]']] as const) {
    test(`${name} entry: one call to the provider, the file is rewritten whole, and the next read is cached`, async () => {
      const { root, opts, path } = seeded(name.replace(' ', '-'), `Q ${name}?`, body);
      const before = calls;
      const client = new ChatClient(root, () => 0);
      const first = await client.chat(MODEL, `Q ${name}?`, opts);
      expect(first).toMatchObject({ text: 'stub reply', cached: false });
      expect(calls).toBe(before + 1);
      expect(JSON.parse(readFileSync(path, 'utf8')).text).toBe('stub reply');
      const second = await client.chat(MODEL, `Q ${name}?`, opts);
      expect(second).toMatchObject({ text: 'stub reply', cached: true });
      expect(calls).toBe(before + 1);
    });
  }

  test('a whole entry is still read as cached, and a write leaves no temporary file beside it', async () => {
    const { root, opts } = seeded('whole', 'Q whole?', JSON.stringify({ text: 'kept', input_tokens: 2, output_tokens: 1, finish: 'stop' }));
    const before = calls;
    const client = new ChatClient(root, () => 0);
    expect(await client.chat(MODEL, 'Q whole?', opts)).toMatchObject({ text: 'kept', cached: true });
    expect(calls).toBe(before);
    await client.chat(MODEL, 'Q other?', opts);
    expect(readdirSync(root).filter(f => !f.endsWith('.json'))).toEqual([]);
  });
});

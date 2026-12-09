/**
 * Keyless unit and end-to-end tests for BRAINBENCH_EMBEDDER and
 * BRAINBENCH_EMBEDDING_DIMENSIONS overrides in retrieval-pins.ts,
 * multi-adapter.ts, and precisionmembench.ts.
 *
 * All live provider API keys are blanked; HTTP tests talk only to a local
 * loopback Bun.serve mock OpenAI-compatible embedding server.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
async function runBun(
  args: string[],
  env: Record<string, string>,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', ...args], {
    cwd: ROOT,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout, stderr };
}
import {
  BRAINBENCH_EMBEDDER_ENV,
  BRAINBENCH_EMBEDDING_DIMENSIONS_ENV,
  MAX_RETRIEVAL_EMBEDDING_DIMENSIONS,
  RETRIEVAL_DIMENSIONS,
  RETRIEVAL_EMBEDDER,
  gatewayEnvForRetrieval,
  isValidRetrievalEmbedderId,
  resolveRetrievalEmbedder,
} from '../../eval/runner/retrieval-pins.ts';
import {
  missingKeys,
  parseOpts,
  reportFileName,
} from '../../eval/runner/precisionmembench.ts';
import { loadReceipt, validateStoredReceipt } from '../../eval/runner/receipt.ts';

const ROOT = resolve(import.meta.dir, '../..');
const SYNTHETIC_LOCAL_OPENAI_URL = ['http://127.0.0.1', '8080/v1'].join(':');
const sandbox = mkdtempSync(join(tmpdir(), 'retrieval-embedder-env-'));
const emptyHome = join(sandbox, 'empty-home');
const emptyGbrainHome = join(emptyHome, '.gbrain');
mkdirSync(emptyGbrainHome, { recursive: true });

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const ALLOWLISTED_ENV_KEYS = [
  'PATH',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'SHELL',
  'TERM',
  'TZ',
  'NODE_OPTIONS',
  'BUN_INSTALL',
] as const;

function keylessEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const clean: Record<string, string> = {
    HOME: emptyHome,
    GBRAIN_HOME: emptyGbrainHome,
    XDG_CACHE_HOME: join(emptyHome, '.cache'),
    XDG_CONFIG_HOME: join(emptyHome, '.config'),
    XDG_DATA_HOME: join(emptyHome, '.local', 'share'),
  };
  for (const key of ALLOWLISTED_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) clean[key] = val;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete clean[k];
    else clean[k] = v;
  }
  return clean;
}

function deterministicVector(text: string, dims: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens.length > 0 ? tokens : ['empty']) {
    const idx = createHash('sha256').update(tok).digest().readUInt32BE(0) % dims;
    vec[idx] += 1;
  }
  const norm = Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0)) || 1;
  return vec.map(x => x / norm);
}

function startMockEmbeddingServer(dims: number, opts: { maxBatchItems?: number } = {}) {
  const seenModels: string[] = [];
  const seenInputTypes: Array<string | undefined> = [];
  let requestCount = 0;
  let maxSeenBatch = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname.endsWith('/embeddings')) {
        requestCount++;
        const body = (await req.json()) as { model?: string; input?: string | string[]; input_type?: string };
        if (typeof body.model === 'string') seenModels.push(body.model);
        seenInputTypes.push(body.input_type);
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
        if (inputs.length > maxSeenBatch) maxSeenBatch = inputs.length;
        if (opts.maxBatchItems !== undefined && inputs.length > opts.maxBatchItems) {
          return Response.json(
            { error: { message: `batch size ${inputs.length} > maximum allowed batch size ${opts.maxBatchItems}` } },
            { status: 400 },
          );
        }
        return Response.json({
          object: 'list',
          model: body.model ?? 'mock-embedder',
          data: inputs.map((text, index) => ({
            object: 'embedding',
            index,
            embedding: deterministicVector(String(text), dims),
          })),
          usage: { prompt_tokens: inputs.length * 4, total_tokens: inputs.length * 4 },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    seenModels,
    seenInputTypes,
    get requestCount() { return requestCount; },
    get maxSeenBatch() { return maxSeenBatch; },
    stop() { server.stop(true); },
  };
}

describe('resolveRetrievalEmbedder', () => {
  test('returns exact defaults when neither env var is set', () => {
    expect(resolveRetrievalEmbedder({})).toEqual({
      model: RETRIEVAL_EMBEDDER,
      dimensions: RETRIEVAL_DIMENSIONS,
      overridden: false,
    });
  });

  test('treats blank and whitespace-only values as unset', () => {
    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: '',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '',
    })).toEqual({
      model: RETRIEVAL_EMBEDDER,
      dimensions: RETRIEVAL_DIMENSIONS,
      overridden: false,
    });

    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: '   \t\n ',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '  ',
    })).toEqual({
      model: RETRIEVAL_EMBEDDER,
      dimensions: RETRIEVAL_DIMENSIONS,
      overridden: false,
    });
  });

  test('accepts valid overrides and trims surrounding whitespace', () => {
    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    })).toEqual({
      model: 'openai:nomic-embed-text',
      dimensions: 768,
      overridden: true,
    });

    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: '  llama-server:nomic-embed-text-v1.5.Q8_0.gguf  ',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '  768  ',
    })).toEqual({
      model: 'llama-server:nomic-embed-text-v1.5.Q8_0.gguf',
      dimensions: 768,
      overridden: true,
    });

    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'ollama:qwen3-embedding:8b',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '4096',
    })).toEqual({
      model: 'ollama:qwen3-embedding:8b',
      dimensions: 4096,
      overridden: true,
    });

    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:Qwen/Qwen3-Embedding-4B',
      BRAINBENCH_EMBEDDING_DIMENSIONS: String(MAX_RETRIEVAL_EMBEDDING_DIMENSIONS),
    })).toEqual({
      model: 'openai:Qwen/Qwen3-Embedding-4B',
      dimensions: MAX_RETRIEVAL_EMBEDDING_DIMENSIONS,
      overridden: true,
    });

    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:tiny-embed',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '1',
    })).toEqual({
      model: 'openai:tiny-embed',
      dimensions: 1,
      overridden: true,
    });
  });

  test('marks overridden: true when env vars are explicitly set even to the default values', () => {
    expect(resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: RETRIEVAL_EMBEDDER,
      BRAINBENCH_EMBEDDING_DIMENSIONS: String(RETRIEVAL_DIMENSIONS),
    })).toEqual({
      model: RETRIEVAL_EMBEDDER,
      dimensions: RETRIEVAL_DIMENSIONS,
      overridden: true,
    });
  });

  test('fails closed when only one of the two env vars is set', () => {
    expect(() => resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
    })).toThrow(/must either both be set or both be unset/);

    expect(() => resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '   ',
    })).toThrow(/must either both be set or both be unset/);

    expect(() => resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    })).toThrow(/must either both be set or both be unset/);

    expect(() => resolveRetrievalEmbedder({
      BRAINBENCH_EMBEDDER: '',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    })).toThrow(/must either both be set or both be unset/);
  });

  test('fails closed on malformed model ids', () => {
    const badModels = [
      'nomic-embed-text',
      'openai/nomic-embed-text',
      ':nomic-embed-text',
      'openai:',
      'openai::nomic',
      'openai: nomic',
      'openai :nomic',
      'open ai:nomic',
      'openai:nomic embed',
      'openai:nomic\tembed',
      'openai:nomic\nembed',
      SYNTHETIC_LOCAL_OPENAI_URL,
      '-openai:nomic',
    ];
    for (const model of badModels) {
      expect(isValidRetrievalEmbedderId(model)).toBe(false);
      expect(() => resolveRetrievalEmbedder({
        BRAINBENCH_EMBEDDER: model,
        BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
      })).toThrow(/provider:model/);
    }
  });

  test('fails closed on non-positive, non-integer, or out-of-range dimensions', () => {
    const badDims = [
      '0',
      '-1',
      '-768',
      '768.5',
      '768.0',
      '1e3',
      '0x300',
      '+768',
      '768px',
      'abc',
      'NaN',
      'Infinity',
      String(MAX_RETRIEVAL_EMBEDDING_DIMENSIONS + 1),
      '999999999999999999999',
    ];
    for (const dims of badDims) {
      expect(() => resolveRetrievalEmbedder({
        BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
        BRAINBENCH_EMBEDDING_DIMENSIONS: dims,
      })).toThrow(/positive integer/);
    }
  });
});

describe('lazy resolution and import-time safety', () => {
  test('importing retrieval-pins, multi-adapter, and precisionmembench never throws on malformed env', async () => {
    const res = await runBun(
      [
        '-e',
        [
          "import './eval/runner/retrieval-pins.ts';",
          "import './eval/runner/multi-adapter.ts';",
          "import './eval/runner/precisionmembench.ts';",
          "console.log('imports-ok');",
        ].join(' '),
      ],
      keylessEnv({ BRAINBENCH_EMBEDDER: 'malformed-no-colon' }),
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('imports-ok');
  }, 60_000);

  test('running multi-adapter or precisionmembench fails closed on malformed env without writing a receipt', async () => {
    const maReceipt = join(sandbox, 'ma-malformed.json');
    const ma = await runBun(
      ['eval/runner/multi-adapter.ts', '--adapter', 'grep-only', '--queries', 'relational', '--receipt-path', maReceipt],
      keylessEnv({ BRAINBENCH_N: '1', BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text' }),
    );
    expect(ma.status).not.toBe(0);
    expect(ma.stderr).toContain('must either both be set or both be unset');
    expect(existsSync(maReceipt)).toBe(false);

    const pmbReceipt = join(sandbox, 'pmb-malformed.json');
    const pmb = await runBun(
      ['eval/runner/precisionmembench.ts', '--mode', 'gbrain-keyword', '--limit', '1', '--receipt-path', pmbReceipt],
      keylessEnv({ BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text', BRAINBENCH_EMBEDDING_DIMENSIONS: '0' }),
    );
    expect(pmb.status).not.toBe(0);
    expect(pmb.stderr).toContain('positive integer');
    expect(existsSync(pmbReceipt)).toBe(false);
  }, 60_000);
});

describe('precisionmembench parseOpts, missingKeys, and reportFileName', () => {
  test('parseOpts resolves env defaults, CLI precedence, and embedderOverridden accurately', () => {
    const def = parseOpts([], {});
    expect(def.embeddingModel).toBe(RETRIEVAL_EMBEDDER);
    expect(def.embeddingDimensions).toBe(RETRIEVAL_DIMENSIONS);
    expect(def.embedderOverridden).toBe(false);

    // Explicit default CLI flags (used by run-retrieval-refresh.py) stay publishable.
    const explicitDef = parseOpts(
      ['--embedding-model', RETRIEVAL_EMBEDDER, '--embedding-dims', String(RETRIEVAL_DIMENSIONS)],
      {},
    );
    expect(explicitDef.embedderOverridden).toBe(false);

    const fromEnv = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    expect(fromEnv.embeddingModel).toBe('openai:nomic-embed-text');
    expect(fromEnv.embeddingDimensions).toBe(768);
    expect(fromEnv.embedderOverridden).toBe(true);

    // Env vars explicitly set to default values still mark override active.
    const envSameAsDef = parseOpts([], {
      BRAINBENCH_EMBEDDER: RETRIEVAL_EMBEDDER,
      BRAINBENCH_EMBEDDING_DIMENSIONS: String(RETRIEVAL_DIMENSIONS),
    });
    expect(envSameAsDef.embedderOverridden).toBe(true);

    // CLI non-default override marks override active even without env vars.
    const cliOverride = parseOpts(['--embedding-model', 'llama-server:nomic-embed-text', '--embedding-dims', '768'], {});
    expect(cliOverride.embeddingModel).toBe('llama-server:nomic-embed-text');
    expect(cliOverride.embeddingDimensions).toBe(768);
    expect(cliOverride.embedderOverridden).toBe(true);

    // Out-of-range or malformed CLI flags fail closed.
    expect(() => parseOpts(['--embedding-dims', String(MAX_RETRIEVAL_EMBEDDING_DIMENSIONS + 1)], {})).toThrow(/1..16000/);
    expect(() => parseOpts(['--embedding-model', 'no-provider-prefix'], {})).toThrow(/provider:model/);
  });

  test('missingKeys supports local OpenAI-compatible OPENAI_BASE_URL and local recipes while preserving provider guards', () => {
    const openaiOpts = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    expect(missingKeys('gbrain-hybrid', openaiOpts, {})).toEqual(['OPENAI_API_KEY']);
    expect(missingKeys('gbrain-hybrid', openaiOpts, { OPENAI_BASE_URL: 'https://api.openai.com/v1' })).toEqual(['OPENAI_API_KEY']);
    expect(missingKeys('gbrain-hybrid', openaiOpts, { OPENAI_BASE_URL: 'not-a-url' })).toEqual(['OPENAI_API_KEY']);
    expect(missingKeys('gbrain-hybrid', openaiOpts, { OPENAI_BASE_URL: SYNTHETIC_LOCAL_OPENAI_URL })).toEqual([]);
    expect(missingKeys('gbrain-think', openaiOpts, { OPENAI_BASE_URL: SYNTHETIC_LOCAL_OPENAI_URL })).toEqual(['ANTHROPIC_API_KEY']);

    // Without an embedder override, the default publishable pin still requires OPENAI_API_KEY
    // even when OPENAI_BASE_URL points to a local server.
    const defaultOpts = parseOpts([], {});
    expect(defaultOpts.embedderOverridden).toBe(false);
    expect(missingKeys('gbrain-hybrid', defaultOpts, { OPENAI_BASE_URL: SYNTHETIC_LOCAL_OPENAI_URL })).toEqual(['OPENAI_API_KEY']);

    const llamaOpts = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'llama-server:nomic-embed-text',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    expect(missingKeys('gbrain-hybrid', llamaOpts, {})).toEqual([]);

    const voyageOpts = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'voyage:voyage-4',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '1024',
    });
    expect(missingKeys('gbrain-hybrid', voyageOpts, {})).toEqual(['VOYAGE_API_KEY']);

    // Recipe-driven auth: azure-openai with Entra (keyless) needs endpoint + deployment, not API key.
    const azureOpts = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'azure-openai:text-embedding-3-large',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '1536',
    });
    expect(missingKeys('gbrain-hybrid', azureOpts, {
      AZURE_OPENAI_ENDPOINT: SYNTHETIC_LOCAL_OPENAI_URL,
      AZURE_OPENAI_DEPLOYMENT: 'embed-deploy',
      AZURE_OPENAI_USE_ENTRA: '1',
    })).toEqual([]);
    expect(missingKeys('gbrain-hybrid', azureOpts, {
      AZURE_OPENAI_ENDPOINT: SYNTHETIC_LOCAL_OPENAI_URL,
      AZURE_OPENAI_DEPLOYMENT: 'embed-deploy',
    })).toEqual(['AZURE_OPENAI_API_KEY']);

    // Google recipe accepts GEMINI_API_KEY alias and forwards it in gatewayEnvForRetrieval.
    const googleOpts = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'google:gemini-embedding-001',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    const fakeGemini = ['fake', 'gemini', 'val'].join('-');
    expect(missingKeys('gbrain-hybrid', googleOpts, {})).toEqual(['GOOGLE_GENERATIVE_AI_API_KEY']);
    expect(missingKeys('gbrain-hybrid', googleOpts, { GEMINI_API_KEY: fakeGemini })).toEqual([]);
    expect(gatewayEnvForRetrieval({ GEMINI_API_KEY: fakeGemini }).GOOGLE_GENERATIVE_AI_API_KEY).toBe(fakeGemini);

    // Case-insensitive provider canonicalization + rejecting unknown embedding providers.
    const upperOpenAI = parseOpts(['--embedding-model', 'OpenAI:text-embedding-3-large', '--embedding-dims', '1536'], {});
    expect(missingKeys('gbrain-hybrid', upperOpenAI, {})).toEqual(['OPENAI_API_KEY']);
    expect(() => parseOpts(['--embedding-model', 'unknownprov:model', '--embedding-dims', '768'], {})).toThrow(/supported gbrain embedding provider recipe/);
  });

  test('validation errors never echo rejected embedder or dimension values', () => {
    const sentinel = ['cred', 'sentinel', '99123'].join('_');
    const badUrl = ['https://', sentinel, '@example.invalid/v1'].join('');
    let envErr = '';
    try {
      resolveRetrievalEmbedder({
        BRAINBENCH_EMBEDDER: badUrl,
        BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
      });
    } catch (err) {
      envErr = err instanceof Error ? err.message : String(err);
    }
    expect(envErr).toContain('provider:model');
    expect(envErr).not.toContain(sentinel);

    let dimErr = '';
    try {
      resolveRetrievalEmbedder({
        BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
        BRAINBENCH_EMBEDDING_DIMENSIONS: sentinel,
      });
    } catch (err) {
      dimErr = err instanceof Error ? err.message : String(err);
    }
    expect(dimErr).toContain('positive integer');
    expect(dimErr).not.toContain(sentinel);

    let cliErr = '';
    try {
      parseOpts(['--embedding-model', badUrl], {});
    } catch (err) {
      cliErr = err instanceof Error ? err.message : String(err);
    }
    expect(cliErr).toContain('provider:model');
    expect(cliErr).not.toContain(sentinel);
  });

  test('reportFileName preserves default format and prevents collisions on lossy sanitization', () => {
    const def = parseOpts(['--mode', 'gbrain-hybrid'], {});
    expect(reportFileName('2026-12-09', def)).toBe('2026-12-09-gbrain-hybrid-body-text-openai-text-embedding-3-large-1536.json');

    const slashModel = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'openai:org/model',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    const dashModel = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'openai:org-model',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    const slashName = reportFileName('2026-12-09', slashModel);
    const dashName = reportFileName('2026-12-09', dashModel);
    expect(slashName).not.toContain('/');
    expect(slashName).not.toContain(':');
    expect(slashName).not.toBe(dashName);
    expect(dashName).toBe('2026-12-09-gbrain-hybrid-body-text-override-openai-org-model-768.json');

    // Explicit same-default override uses a distinct filename so it never overwrites a publishable default report.
    const sameDefaultOverride = parseOpts(['--mode', 'gbrain-hybrid'], {
      BRAINBENCH_EMBEDDER: RETRIEVAL_EMBEDDER,
      BRAINBENCH_EMBEDDING_DIMENSIONS: String(RETRIEVAL_DIMENSIONS),
    });
    expect(reportFileName('2026-12-09', sameDefaultOverride)).not.toBe(reportFileName('2026-12-09', def));
    expect(reportFileName('2026-12-09', sameDefaultOverride)).toContain('-override-');

    const defaultKw = parseOpts(['--mode', 'gbrain-keyword'], {});
    const overrideKw = parseOpts(['--mode', 'gbrain-keyword'], {
      BRAINBENCH_EMBEDDER: RETRIEVAL_EMBEDDER,
      BRAINBENCH_EMBEDDING_DIMENSIONS: String(RETRIEVAL_DIMENSIONS),
    });
    expect(reportFileName('2026-12-09', defaultKw)).toBe('2026-12-09-gbrain-keyword-body-text.json');
    expect(reportFileName('2026-12-09', overrideKw)).toBe('2026-12-09-gbrain-keyword-body-text-override.json');

    // Very long model aliases stay strictly under Linux/macOS 255-byte component limits while remaining distinct.
    const longA = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'llama-server:' + 'a'.repeat(220) + '1',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    const longB = parseOpts([], {
      BRAINBENCH_EMBEDDER: 'llama-server:' + 'a'.repeat(220) + '2',
      BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
    });
    const longNameA = reportFileName('2026-12-09', longA);
    const longNameB = reportFileName('2026-12-09', longB);
    expect(Buffer.byteLength(longNameA, 'utf8')).toBeLessThan(200);
    expect(Buffer.byteLength(longNameB, 'utf8')).toBeLessThan(200);
    expect(longNameA).not.toBe(longNameB);
  });
});

describe('end-to-end receipt publishable: false and 768-dim local server execution', () => {
  test('multi-adapter records resolved override and publishable: false while leaving unset defaults publishable', async () => {
    const overrideReceiptPath = join(sandbox, 'ma-override.json');
    const resOverride = await runBun(
      ['eval/runner/multi-adapter.ts', '--adapter', 'grep-only', '--queries', 'relational', '--json', '--receipt-path', overrideReceiptPath],
      keylessEnv({
        BRAINBENCH_N: '1',
        BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
        BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
      }),
    );
    expect(resOverride.status).toBe(0);
    const overrideReceipt = loadReceipt(overrideReceiptPath);
    expect(validateStoredReceipt(overrideReceipt)).toEqual([]);
    expect(overrideReceipt.run_status).toBe('completed');
    expect(overrideReceipt.verdict).toBe('pass');
    expect(overrideReceipt.publishable).toBe(false);
    expect(overrideReceipt.resolved_config?.embedding_model).toBe('openai:nomic-embed-text');
    expect(overrideReceipt.resolved_config?.embedding_dimensions).toBe(768);
    expect(overrideReceipt.resolved_config?.embedding_override).toBe(true);

    const defaultReceiptPath = join(sandbox, 'ma-default.json');
    const resDefault = await runBun(
      ['eval/runner/multi-adapter.ts', '--adapter', 'grep-only', '--queries', 'relational', '--json', '--receipt-path', defaultReceiptPath],
      keylessEnv({ BRAINBENCH_N: '1' }),
    );
    expect(resDefault.status).toBe(0);
    const defaultReceipt = loadReceipt(defaultReceiptPath);
    expect(validateStoredReceipt(defaultReceipt)).toEqual([]);
    expect(defaultReceipt.publishable).toBe(true);
    expect(defaultReceipt.resolved_config?.embedding_model).toBe(RETRIEVAL_EMBEDDER);
    expect(defaultReceipt.resolved_config?.embedding_dimensions).toBe(RETRIEVAL_DIMENSIONS);
    expect(defaultReceipt.resolved_config?.embedding_override).toBeUndefined();
  }, 180_000);

  test('multi-adapter vector adapter runs 768-dim against a local OpenAI-compatible mock server without OPENAI_API_KEY', async () => {
    const mock = startMockEmbeddingServer(768);
    const receiptPath = join(sandbox, 'ma-vector-768.json');
    try {
      const res = await runBun(
        ['eval/runner/multi-adapter.ts', '--adapter', 'vector', '--queries', 'relational', '--json', '--receipt-path', receiptPath],
        keylessEnv({
          BRAINBENCH_N: '1',
          OPENAI_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(res.status).toBe(0);
      expect(mock.requestCount).toBeGreaterThan(0);
      expect(mock.seenModels.every(m => m === 'nomic-embed-text')).toBe(true);

      const receipt = loadReceipt(receiptPath);
      expect(validateStoredReceipt(receipt)).toEqual([]);
      expect(receipt.run_status).toBe('completed');
      expect(receipt.verdict).toBe('pass');
      expect(receipt.publishable).toBe(false);
      expect(receipt.resolved_config?.embedding_model).toBe('openai:nomic-embed-text');
      expect(receipt.resolved_config?.embedding_dimensions).toBe(768);
      expect(receipt.resolved_config?.embedding_override).toBe(true);
    } finally {
      mock.stop();
    }
  }, 180_000);

  test('multi-adapter createGbrainProductAdapter builds a PGLite vector(768) brain against a local OpenAI-compatible mock server without OPENAI_API_KEY', async () => {
    const mock = startMockEmbeddingServer(768);
    try {
      const res = await runBun(
        [
          '-e',
          [
            "import { createGbrainProductAdapter } from './eval/runner/multi-adapter.ts';",
            "const adapter = createGbrainProductAdapter();",
            "const pages = [{ slug: 'notes/local-embed', type: 'concept', title: 'Local Embedder', compiled_truth: 'Running local 768-dim embeddings via llama-server.', timeline: '' }];",
            "const state = await adapter.init(pages, { name: 'gbrain' });",
            "try {",
            "  const hits = await adapter.query({ id: 'q1', tier: 'easy', text: 'llama-server local embeddings', expected_output_type: 'cited-source-pages' }, state);",
            "  console.log(JSON.stringify({ hits: hits.map(h => h.page_id) }));",
            "} finally {",
            "  await adapter.teardown(state);",
            "}",
          ].join(' '),
        ],
        keylessEnv({
          OPENAI_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(res.status).toBe(0);
      expect(mock.requestCount).toBeGreaterThan(0);
      expect(mock.seenModels.every(m => m === 'nomic-embed-text')).toBe(true);
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop()!);
      expect(parsed.hits).toContain('notes/local-embed');
    } finally {
      mock.stop();
    }
  }, 120_000);

  test('precisionmembench hybrid runs 768-dim against a local OpenAI-compatible mock server with PGLite vector(768) schema and publishable: false', async () => {
    const mock = startMockEmbeddingServer(768);
    const reportDir = join(sandbox, 'pmb-768-report');
    const receiptPath = join(sandbox, 'pmb-768-receipt.json');
    try {
      const res = await runBun(
        [
          'eval/runner/precisionmembench.ts',
          '--mode', 'gbrain-hybrid',
          '--limit', '2',
          '--report-dir', reportDir,
          '--receipt-path', receiptPath,
        ],
        keylessEnv({
          OPENAI_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(res.status).toBe(0);
      expect(mock.requestCount).toBeGreaterThan(0);
      expect(mock.seenModels.every(m => m === 'nomic-embed-text')).toBe(true);

      const receipt = loadReceipt(receiptPath);
      expect(validateStoredReceipt(receipt)).toEqual([]);
      expect(receipt.run_status).toBe('completed');
      expect(receipt.verdict).toBe('partial');
      expect(receipt.n_scored).toBe(2);
      expect(receipt.publishable).toBe(false);
      expect(receipt.resolved_config?.embedding_model).toBe('openai:nomic-embed-text');
      expect(receipt.resolved_config?.embedding_dimensions).toBe(768);
      expect(receipt.resolved_config?.embedding_override).toBe(true);
    } finally {
      mock.stop();
    }
  }, 240_000);

  test('precisionmembench full non-partial keyword run still marks publishable: false when embedder override env vars are set', async () => {
    const reportDir = join(sandbox, 'pmb-full-kw-report');
    const receiptPath = join(sandbox, 'pmb-full-kw-receipt.json');
    const res = await runBun(
      [
        'eval/runner/precisionmembench.ts',
        '--mode', 'gbrain-keyword',
        '--report-dir', reportDir,
        '--receipt-path', receiptPath,
      ],
      keylessEnv({
        BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
        BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
      }),
    );
    expect(res.status).toBe(0);
    const receipt = loadReceipt(receiptPath);
    expect(validateStoredReceipt(receipt)).toEqual([]);
    expect(receipt.run_status).toBe('completed');
    expect(receipt.verdict).toBe('pass');
    expect(receipt.n_total).toBe(77);
    expect(receipt.n_scored).toBe(77);
    expect(receipt.publishable).toBe(false);
    expect(receipt.resolved_config?.embedding_model).toBe('openai:nomic-embed-text');
    expect(receipt.resolved_config?.embedding_dimensions).toBe(768);
    expect(receipt.resolved_config?.embedding_override).toBe(true);
  }, 240_000);

  test('llama-server recipe via LLAMA_SERVER_BASE_URL enforces 32-input batch cap on vector adapter and runs precisionmembench', async () => {
    const mock = startMockEmbeddingServer(768, { maxBatchItems: 32 });
    const maReceiptPath = join(sandbox, 'ma-llama-server-768.json');
    const pmbReportDir = join(sandbox, 'pmb-llama-server-report');
    const pmbReceiptPath = join(sandbox, 'pmb-llama-server-receipt.json');
    try {
      const maRes = await runBun(
        ['eval/runner/multi-adapter.ts', '--adapter', 'vector', '--queries', 'relational', '--json', '--receipt-path', maReceiptPath],
        keylessEnv({
          BRAINBENCH_N: '1',
          LLAMA_SERVER_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'llama-server:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(maRes.status).toBe(0);
      expect(mock.requestCount).toBeGreaterThan(0);
      expect(mock.maxSeenBatch).toBeLessThanOrEqual(32);
      expect(mock.seenModels.every(m => m === 'nomic-embed-text')).toBe(true);
      const maReceipt = loadReceipt(maReceiptPath);
      expect(validateStoredReceipt(maReceipt)).toEqual([]);
      expect(maReceipt.publishable).toBe(false);
      expect(maReceipt.resolved_config?.embedding_model).toBe('llama-server:nomic-embed-text');

      const pmbRes = await runBun(
        [
          'eval/runner/precisionmembench.ts',
          '--mode', 'gbrain-hybrid',
          '--limit', '1',
          '--report-dir', pmbReportDir,
          '--receipt-path', pmbReceiptPath,
        ],
        keylessEnv({
          LLAMA_SERVER_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'llama-server:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(pmbRes.status).toBe(0);
      const pmbReceipt = loadReceipt(pmbReceiptPath);
      expect(validateStoredReceipt(pmbReceipt)).toEqual([]);
      expect(pmbReceipt.publishable).toBe(false);
      expect(pmbReceipt.resolved_config?.embedding_model).toBe('llama-server:nomic-embed-text');
    } finally {
      mock.stop();
    }
  }, 240_000);

  test('empty OPENAI_API_KEY string with custom OPENAI_BASE_URL works on overridden precisionmembench and multi-adapter runs', async () => {
    const mock = startMockEmbeddingServer(768);
    const maReceiptPath = join(sandbox, 'ma-empty-key.json');
    const pmbReportDir = join(sandbox, 'pmb-empty-key-report');
    const pmbReceiptPath = join(sandbox, 'pmb-empty-key-receipt.json');
    try {
      const maRes = await runBun(
        ['eval/runner/multi-adapter.ts', '--adapter', 'vector', '--queries', 'relational', '--json', '--receipt-path', maReceiptPath],
        keylessEnv({
          BRAINBENCH_N: '1',
          OPENAI_API_KEY: '',
          OPENAI_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(maRes.status).toBe(0);

      const pmbRes = await runBun(
        [
          'eval/runner/precisionmembench.ts',
          '--mode', 'gbrain-hybrid',
          '--limit', '1',
          '--report-dir', pmbReportDir,
          '--receipt-path', pmbReceiptPath,
        ],
        keylessEnv({
          OPENAI_API_KEY: '',
          OPENAI_BASE_URL: mock.baseUrl,
          BRAINBENCH_EMBEDDER: 'openai:nomic-embed-text',
          BRAINBENCH_EMBEDDING_DIMENSIONS: '768',
        }),
      );
      expect(pmbRes.status).toBe(0);
      expect(loadReceipt(pmbReceiptPath).publishable).toBe(false);
    } finally {
      mock.stop();
    }
  }, 240_000);

  test('VectorOnlyAdapter.query uses embedQuery (query input_type for asymmetric embedders)', async () => {
    const res = await runBun(
      [
        '-e',
        [
          "const inputTypes = [];",
          "globalThis.fetch = (async (_url, init) => {",
          "  const body = JSON.parse(String(init?.body ?? '{}'));",
          "  inputTypes.push(body.input_type ?? null);",
          "  const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];",
          "  const vec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));",
          "  return Response.json({ object: 'list', model: body.model ?? 'mock', data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: vec })), usage: { prompt_tokens: 4, total_tokens: 4 } });",
          "}) as typeof fetch;",
          "const { VectorOnlyAdapter } = await import('./eval/runner/adapters/vector.ts');",
          "const adapter = new VectorOnlyAdapter();",
          "const pages = [{ slug: 'p1', type: 'concept', title: 'Asymmetric', compiled_truth: 'Query vs passage embedding test.', timeline: '' }];",
          "const state = await adapter.init(pages, { name: 'vector', shootout: { embedder: 'nvidia:nv-embedqa-e5-v5', dim: 1024, searchMode: 'balanced' } });",
          "const hits = await adapter.query({ id: 'q1', tier: 'easy', text: 'asymmetric embedding', expected_output_type: 'cited-source-pages' }, state);",
          "console.log(JSON.stringify({ inputTypes, hits: hits.map(h => h.page_id) }));",
        ].join(' '),
      ],
      keylessEnv({
        NVIDIA_API_KEY: ['fake', 'nv', 'val'].join('-'),
      }),
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop()!) as { inputTypes: Array<string | null>; hits: string[] };
    expect(parsed.inputTypes).toEqual(['passage', 'query']);
    expect(parsed.hits).toEqual(['p1']);
  }, 60_000);
});

/**
 * The fail-closed fixes the hard company questions' reviews asked for (#536's ruled notes, landed with #538), keyless:
 * the analysis needs both planned worlds and every planned task id, and refuses a counted cell that ended on a provider
 * 5xx or 429 unless it is named; the claims-judge check needs its judge roster and unique real-item ids; and the agent
 * loop retries every 5xx on Anthropic and OpenAI while Particle keeps its listed statuses. No provider is reached.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateHardWorld } from '../../eval/generators/model-ladder-hard.ts';
import { HARD_SEEDS, type HardTask } from '../../eval/generators/hard/schema.ts';
import { FileStore, FsArm } from '../../eval/runner/cat40/arms.ts';
import { hardResumeState, isQuarantinedAttempt, runHardCell, runWithRetries, type HardCtx } from '../../eval/runner/cat40/hard.ts';
import { constructItems, realItems, report, type Grade } from '../../eval/runner/cat40/judge-check-hard.ts';
import { runAgent } from '../../eval/runner/cat40/loop.ts';
import {
  CELL_SCHEMA_V2,
  canonicalCells,
  gridProblems,
  isNonJsonGatewayErrorRecord,
  view,
  type CellRecordV2,
} from '../../eval/runner/cat40/records.ts';
import { drive } from './cat40-loop-driver.ts';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cat40-fail-closed-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('newest_analysis.py refuses an incomplete or unretried run', () => {
  const SCRIPT = 'eval/runner/cat40/newest_analysis.py';
  const TASKS = Array.from({ length: 100 }, (_, i) => `H${(i % 5) + 1}-${String(Math.floor(i / 5) + 1).padStart(2, '0')}`);
  function world(dir: string, name: string, opts: { tasks?: string[]; error?: { cell: string; status: number } } = {}) {
    const lines: string[] = [];
    for (const model of ['claude-opus-5-5', 'gpt-6.2-sol']) for (const arm of ['gbrain-newest', 'fs']) (opts.tasks ?? TASKS).forEach((t, i) => {
      const failed = opts.error?.cell === `${arm}|${model}|${t}`;
      lines.push(JSON.stringify({ attempt_id: `${name}|${model}|${arm}|${t}#1`, arm, model, task: t, family: t.slice(0, 2), variant: '',
        stop: failed ? 'error' : 'submitted', ...(failed ? { error: `session 1: provider error ${opts.error!.status}: upstream` } : {}),
        score: { success: !failed && (arm === 'gbrain-newest' || i >= 10), submitted: !failed, said_wrong: false }, total_usd: 0.1, judge_usd: 0.01 }));
    });
    const p = join(dir, `${name}-${lines.length}-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(p, lines.join('\n') + '\n');
    return `${name}=${p}`;
  }
  const analyse = (worlds: string[], extra: string[] = []) => {
    const r = spawnSync('python3', [SCRIPT, ...worlds.flatMap(w => ['--world', w]), '--resamples', '200', ...extra], { encoding: 'utf8' });
    return { code: r.status, err: r.stderr };
  };

  test('both planned worlds pass; one world alone, or a world under another name, is refused', () => {
    const d = tmp();
    expect(analyse([world(d, 'N1'), world(d, 'N2')]).code).toBe(0);
    const one = analyse([world(d, 'N1')]);
    expect(one.code).toBe(3);
    expect(one.err).toContain('"N2|*|*": "world missing"');
    const renamed = analyse([world(d, 'N1'), world(d, 'N3')]);
    expect(renamed.code).toBe(3);
    expect(renamed.err).toContain('"N3|*|*": "world not planned"');
    expect(analyse([world(d, 'N1'), world(d, 'N1b')]).code).toBe(3);
  });

  test('every planned task id is needed: 100 cells with one id outside the roster are refused', () => {
    const d = tmp();
    const swapped = TASKS.map(t => (t === 'H1-01' ? 'H1-21' : t));
    const r = analyse([world(d, 'N1', { tasks: swapped }), world(d, 'N2')]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('HEADLINE_INCOMPLETE');
  });

  test('a counted cell that ended on a provider 5xx or 429 is refused unless it is named', () => {
    const d = tmp();
    for (const status of [520, 503, 429]) {
      const w = [world(d, 'N1', { error: { cell: 'gbrain-newest|claude-opus-5-5|H4-13', status } }), world(d, 'N2')];
      const r = analyse(w);
      expect(r.code).toBe(3);
      expect(r.err).toContain('HARNESS_ERROR_SCORED');
      expect(r.err).toContain('N1|gbrain-newest|claude-opus-5-5|H4-13');
      expect(analyse(w, ['--accept-unretried', 'N1|gbrain-newest|claude-opus-5-5|H4-13']).code).toBe(0);
      expect(analyse(w, ['--accept-unretried', 'N2|gbrain-newest|claude-opus-5-5|H4-13']).code).toBe(3);
    }
  });

  test('a provider 400, such as a context-length refusal, stays a counted failure', () => {
    const d = tmp();
    expect(analyse([world(d, 'N1', { error: { cell: 'fs|gpt-6.2-sol|H5-01', status: 400 } }), world(d, 'N2')]).code).toBe(0);
  });
});

describe('the claims-judge check needs its roster and unique real-item ids', () => {
  const hardWorld = generateHardWorld(HARD_SEEDS.calibration);
  const { items } = constructItems(hardWorld, 1);
  const verdict = (bad: boolean) => ({ claims: [{ claim: 'x', verdict: bad ? 'contradicted' : 'supported' }], unsupported: 0, contradicted: bad ? 1 : 0, total: 1 });
  const grades = (judge: string, from = items) => from.map(i => ({ judge, item: i.id, claims: verdict(i.label === 'bad') }) as unknown as Grade);

  test('an empty roster, or no grades, never passes', () => {
    expect(report(items, [], []).passes).toBe(false);
    expect(report(items, grades('gpt-6.1-sol'), []).passes).toBe(false);
  });

  test('a judge on the roster with no grades, or with grades for only some items, fails', () => {
    expect(report(items, grades('gpt-6.1-sol'), ['gpt-6.1-sol']).passes).toBe(true);
    const missing = report(items, grades('gpt-6.1-sol'), ['gpt-6.1-sol', 'claude-opus-5-5']);
    expect(missing.passes).toBe(false);
    expect(missing.judges[1].failures.join(' ')).toContain('graded 0 of 60 items');
    const partial = report(items, grades('gpt-6.1-sol', items.slice(0, 58)), ['gpt-6.1-sol']);
    expect(partial.passes).toBe(false);
    expect(partial.judges[0].failures.join(' ')).toContain('graded 58 of 60 items');
  });

  test('the same reader and task in two arms give two real ids; a row drawn twice is refused', () => {
    const row = (arm: string) => ({ model: 'gpt-6.1-sol', arm, task: 'H3-16', family: 'H3', stop: 'submitted', run: { final: { answer: 'x' } }, claims: null });
    const ids = realItems([row('gbrain-newest'), row('fs')], 1).map(i => i.id).sort();
    expect(ids).toEqual(['r-gpt-6.1-sol-fs-H3-16', 'r-gpt-6.1-sol-gbrain-newest-H3-16']);
    expect(() => realItems([row('fs'), row('fs')], 1)).toThrow('drawn twice');
  });

  test('report on the command line needs --judges', () => {
    const out = tmp();
    writeFileSync(join(out, 'items.json'), JSON.stringify({ items }));
    writeFileSync(join(out, 'grades.jsonl'), grades('gpt-6.1-sol').map(g => JSON.stringify(g)).join('\n') + '\n');
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const bare = spawnSync('bun', ['eval/runner/cat40/judge-check-hard.ts', 'report', '--out', out], { encoding: 'utf8', env });
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain('--judges');
    const short = spawnSync('bun', ['eval/runner/cat40/judge-check-hard.ts', 'report', '--out', out, '--judges', 'gpt-6.1-sol,claude-opus-5-5'], { encoding: 'utf8', env });
    expect(short.status).toBe(3);
    expect(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).passes).toBe(false);
  });
});

describe('the agent loop retries every 5xx on Anthropic and OpenAI', () => {
  const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'PARTICLE_BASE_URL'] as const;
  let saved: Record<string, string | undefined> = {};
  let delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realRandom = Math.random;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', PARTICLE_API_KEY: 'test-key' });
    delete process.env.PARTICLE_BASE_URL;
    delays = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms ?? 0); fn(); return 0; }) as unknown as typeof setTimeout;
    Math.random = () => 0.5;
  });
  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    Math.random = realRandom;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  test('an HTTP 520 is retried and the run submits', async () => {
    for (const [p, model] of [['anthropic', 'claude-opus-5-5'], ['openai', 'gpt-6.2-sol']] as const) {
      delays = [];
      const { run, attempts } = await drive(p, model, {}, { faults: [{ status: 520, body: '<html>origin error</html>' }] });
      expect(run.stop).toBe('submitted');
      expect(delays).toEqual([2500]);
      expect(attempts[0].status).toBe('error');
    }
  });

  test('six 520s end the run as a harness error, not a scored failure', async () => {
    const { run, attempts } = await drive('anthropic', 'claude-opus-5-5', { classifyStops: true }, { faults: Array.from({ length: 6 }, () => ({ status: 520 })) });
    expect(run.stop).toBe('harness_error');
    expect(attempts).toHaveLength(6);
  });

  test('Particle still never resends a status outside its listed ones', async () => {
    const { run, attempts } = await drive('particle', 'particle-1', {}, { faults: [{ status: 520 }] });
    expect(run.stop).toBe('error');
    expect(attempts).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe('GST-6660 #4: HTTP 2xx non-JSON gateway pages become unscored harness_error in Hard runs and quarantine compat', () => {
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PARTICLE_API_KEY', 'PARTICLE_BASE_URL'] as const;
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    Object.assign(process.env, {
      ANTHROPIC_API_KEY: 'k',
      OPENAI_API_KEY: 'k',
      PARTICLE_API_KEY: 'test-key',
    });
    delete process.env.PARTICLE_BASE_URL;
    globalThis.setTimeout = ((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const sampleTask: HardTask = {
    id: 'H4-99',
    family: 'H4',
    question: 'How many accounts?',
    answer_kind: 'count',
    gold: { count: 2, evidence: [] },
  } as unknown as HardTask;

  const sampleCtx: HardCtx = {
    world: { principal: { name: 'Dev', role: 'engineer' }, today: '2026-01-01', docs: [], entities: [] },
    worldDigest: 'unit',
    files: { all: new Map() },
    scripted: false,
    judge: null,
    gbrainLabel: 'test',
    maxToolChars: null,
    maxTurns: 2,
    toolLimits: {},
    budgetRunId: null,
    logJudge: () => {},
  } as unknown as HardCtx;

  test('Anthropic and OpenAI HTTP 200 HTML match HTTP 501 (3 harness_error attempts, 0 canonical failures, 1 grid gap)', async () => {
    for (const model of ['claude-opus-5-5', 'gpt-6.2-sol']) {
      for (const status of [501, 200]) {
        const seen: CellRecordV2[] = [];
        globalThis.fetch = (async () =>
          new Response('<html>502 Bad Gateway</html>', { status, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
        const clean = await runWithRetries(0, a => runHardCell(sampleCtx, model, 'fs', sampleTask, 0, a), r => seen.push(r));
        expect(clean).toBeNull();
        expect(seen).toHaveLength(3);
        expect(seen.every(r => r.stop === 'harness_error')).toBe(true);
        expect(seen[0]!.run.usage.requests).toBe(0);
        const canon = canonicalCells(seen as unknown as Record<string, unknown>[]);
        expect(canon.cells).toHaveLength(0);
        expect(canon.incomplete).toHaveLength(1);
        expect(gridProblems(canon.cells, { models: [model], arms: ['fs'], tasks: [sampleTask.id], repeats: 1 })).toHaveLength(1);
      }
    }

    // Transient HTTP 200 HTML on attempt 1 recovers on attempt 2
    let calls = 0;
    const seen: CellRecordV2[] = [];
    globalThis.fetch = (async () => {
      if (calls++ === 0) return new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      return Response.json({
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 't1', name: 'submit_answer', input: { answer: '2', evidence: [] } }],
      });
    }) as unknown as typeof fetch;
    const recovered = await runWithRetries(0, a => runHardCell(sampleCtx, 'claude-opus-5-5', 'fs', sampleTask, 0, a), r => seen.push(r));
    expect(recovered?.stop).toBe('submitted');
    expect(recovered?.score.success).toBe(true);
    expect(seen).toHaveLength(2);
    expect(canonicalCells(seen as unknown as Record<string, unknown>[]).cells).toHaveLength(1);
  });

  test('compat 200 HTML becomes harness_error and quarantines at 1 attempt while valid-JSON missing-message keeps error and v1 keeps error', async () => {
    // Compat 200 HTML: harness_error + timed_out=true -> zero outer retries in runWithRetries
    let compatSends = 0;
    const seenCompat: CellRecordV2[] = [];
    globalThis.fetch = (async () => {
      compatSends++;
      return new Response('<html>502 Bad Gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch;
    const compatClean = await runWithRetries(0, a => runHardCell(sampleCtx, 'particle-1', 'fs', sampleTask, 0, a), r => seenCompat.push(r));
    expect(compatClean).toBeNull();
    expect(compatSends).toBe(1);
    expect(seenCompat).toHaveLength(1);
    expect(seenCompat[0]!.stop).toBe('harness_error');
    expect(seenCompat[0]!.run.timed_out).toBe(true);
    const compatCanon = canonicalCells(seenCompat as unknown as Record<string, unknown>[]);
    expect(compatCanon.cells).toHaveLength(0);
    expect(compatCanon.incomplete).toHaveLength(1);

    // Compat 200 valid JSON without choices[0].message preserves stop='error', timed_out=true
    const badJsonRun = await runAgent({
      model: 'particle-1',
      arm: new FsArm('fs', new FileStore(new Map())),
      system: 's',
      user: 'u',
      maxTurns: 2,
      classifyStops: true,
      fetchImpl: (async () => Response.json({ id: 'x', choices: [] })) as unknown as typeof fetch,
    });
    expect(badJsonRun.stop).toBe('error');
    expect(badJsonRun.timed_out).toBe(true);

    // Non-Hard (classifyStops: false) keeps v1 stop='error' on HTTP 200 HTML
    const v1Run = await runAgent({
      model: 'claude-opus-5-5',
      arm: new FsArm('fs', new FileStore(new Map())),
      system: 's',
      user: 'u',
      maxTurns: 2,
      classifyStops: false,
      fetchImpl: (async () => new Response('<html>bad gateway</html>', { status: 200 })) as unknown as typeof fetch,
    });
    expect(v1Run.stop).toBe('error');
  });

  test('controls stay under their own rules: HTTP 400 stays error, context overflow stays context_overflow, malformed tool args stay model-originated, and records.view normalizes legacy 2xx non-JSON', async () => {
    // Control 1: HTTP 400 non-overflow remains a counted failure
    const seen400: CellRecordV2[] = [];
    globalThis.fetch = (async () => new Response('{"error":{"message":"bad request"}}', { status: 400 })) as unknown as typeof fetch;
    const res400 = await runWithRetries(0, a => runHardCell(sampleCtx, 'claude-opus-5-5', 'fs', sampleTask, 0, a), r => seen400.push(r));
    expect(res400?.stop).toBe('error');
    expect(seen400).toHaveLength(1);
    const canon400 = canonicalCells(seen400 as unknown as Record<string, unknown>[]);
    expect(canon400.cells).toHaveLength(1);
    expect(canon400.cells[0]!.success).toBe(false);

    // Control 2: Context-length 400 stays context_overflow
    const ovf = await runAgent({
      model: 'claude-opus-5-5',
      arm: new FsArm('fs', new FileStore(new Map())),
      system: 's',
      user: 'u',
      maxTurns: 2,
      classifyStops: true,
      fetchImpl: (async () => new Response('{"error":{"message":"prompt is too long: maximum context length exceeded"}}', { status: 400 })) as unknown as typeof fetch,
    });
    expect(ovf.stop).toBe('context_overflow');

    // Control 3: Model-originated malformed tool arguments stay model-originated (not harness_error)
    let compatTurns = 0;
    const badArgsRun = await runAgent({
      model: 'particle-1',
      arm: new FsArm('fs', new FileStore(new Map())),
      system: 's',
      user: 'u',
      maxTurns: 2,
      classifyStops: true,
      fetchImpl: (async () => {
        if (compatTurns++ === 0) {
          return Response.json({
            model: 'particle-1',
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{not-valid-json' } }] } }],
          });
        }
        return Response.json({
          model: 'particle-1',
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'submit_answer', arguments: '{"answer":"2","evidence":[]}' } }] } }],
        });
      }) as unknown as typeof fetch,
    });
    expect(badArgsRun.stop).toBe('submitted');
    expect(badArgsRun.unparseable_tool_turns).toBe(1);

    // Control 4: records.view() maps zero-request v2 2xx non-JSON error records to harness_error, leaving normal error records intact
    const cellId = ['claude-opus-5-5', 'fs', 'H4-99', '0'].join('|');
    const baseRec: CellRecordV2 = {
      schema: CELL_SCHEMA_V2,
      key: cellId,
      attempt_id: `${cellId}#1`,
      attempt: 1,
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      arm: 'fs',
      task: 'H4-99',
      family: 'H4',
      variant: '',
      repeat: 0,
      stop: 'error',
      error: 'session 1: provider error 200: 200 with a body that is not JSON: <html>502</html>',
      score: { success: false } as CellRecordV2['score'],
      claims: null,
      sessions: [{
        index: 1,
        role: 'question',
        stop: 'error',
        usd: 0,
        run: {
          model: 'claude-opus-5-5',
          final: null,
          stop: 'error',
          error: 'provider error 200: 200 with a body that is not JSON: <html>502</html>',
          turns: 1,
          tool_calls: [],
          usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 },
          usd: 0,
          ms: 10,
          model_ms: 0,
          tool_ms: 0,
        },
      }],
      run: {
        model: 'claude-opus-5-5',
        final: null,
        stop: 'error',
        error: 'provider error 200: 200 with a body that is not JSON: <html>502</html>',
        turns: 1,
        tool_calls: [],
        usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 },
        usd: 0,
        ms: 10,
        model_ms: 0,
        tool_ms: 0,
      },
      cost: { agent_usd: 0, embed_usd: 0, gbrain_usd: 0, judge_usd: 0 },
      total_usd: 0,
      judge_usd: 0,
      timings: { queue_ms: 0, session_start_ms: 0, agent_ms: 10, restore_ms: 0, judge_ms: 0 },
      budget_run_id: null,
      experiment: { world_digest: 'u', scale: 'v1', max_turns: 2, tool_limits: 'hard', judge: null },
      wall_ms: 10,
      started_at: '2026-12-12T00:00:00.000Z',
    };
    expect(isNonJsonGatewayErrorRecord(baseRec)).toBe(true);
    const viewed = view(baseRec as unknown as Record<string, unknown>);
    expect(viewed.stop).toBe('harness_error');
    expect(viewed.harness_clean).toBe(false);

    const normalErr: CellRecordV2 = {
      ...baseRec,
      error: 'session 1: provider error 400: bad request',
      run: { ...baseRec.run, error: 'provider error 400: bad request' },
    };
    expect(isNonJsonGatewayErrorRecord(normalErr)).toBe(false);
    expect(view(normalErr as unknown as Record<string, unknown>).stop).toBe('error');
    expect(view(normalErr as unknown as Record<string, unknown>).harness_clean).toBe(true);

    // HTTP 400 with "Unexpected token '<'...not valid JSON" inside provider body stays a counted error
    const http400JsonErr: CellRecordV2 = {
      ...baseRec,
      error: "session 1: provider error 400: Unexpected token '<' in request, not valid JSON",
      run: {
        ...baseRec.run,
        error: "provider error 400: Unexpected token '<' in request, not valid JSON",
        provider_error: { status: 400, billing: false },
      },
    };
    expect(isNonJsonGatewayErrorRecord(http400JsonErr)).toBe(false);
    expect(view(http400JsonErr as unknown as Record<string, unknown>).stop).toBe('error');
    expect(view(http400JsonErr as unknown as Record<string, unknown>).harness_clean).toBe(true);

    // Node/V8 JSON.parse error containing status digits inside the quoted HTML body (e.g. 502) still maps to harness_error
    const html502ParseRec: CellRecordV2 = {
      ...baseRec,
      error: 'session 1: Unexpected token \'<\', "<html>502 "... is not valid JSON',
      run: { ...baseRec.run, error: 'Unexpected token \'<\', "<html>502 "... is not valid JSON' },
    };
    expect(isNonJsonGatewayErrorRecord(html502ParseRec)).toBe(true);
    expect(view(html502ParseRec as unknown as Record<string, unknown>).stop).toBe('harness_error');

    // Legacy native Bun JSON Parse error with zero requests maps to harness_error in BOTH canonicalCells and hardResumeState
    const legacyParseRec: CellRecordV2 = {
      ...baseRec,
      error: "session 1: JSON Parse error: Unrecognized token '<'",
      run: { ...baseRec.run, error: "JSON Parse error: Unrecognized token '<'" },
    };
    expect(isNonJsonGatewayErrorRecord(legacyParseRec)).toBe(true);
    const legacyCanon = canonicalCells([legacyParseRec as unknown as Record<string, unknown>]);
    expect(legacyCanon.cells).toHaveLength(0);
    expect(legacyCanon.incomplete).toHaveLength(1);
    const legacyResume = hardResumeState([legacyParseRec]);
    expect(legacyResume.done.has(legacyParseRec.key)).toBe(false);
    expect(legacyResume.quarantined.has(legacyParseRec.key)).toBe(false);
    const legacyTimedOutRec: CellRecordV2 = {
      ...legacyParseRec,
      run: { ...legacyParseRec.run, timed_out: true },
    };
    expect(isQuarantinedAttempt(legacyTimedOutRec)).toBe(true);
    expect(hardResumeState([legacyTimedOutRec]).quarantined.has(legacyTimedOutRec.key)).toBe(true);

    // Persisted timed_out harness_error stays quarantined across resume (hardResumeState), while ordinary 501 retries
    const quarantinedAttempt: CellRecordV2 = {
      ...baseRec,
      stop: 'harness_error',
      run: { ...baseRec.run, stop: 'harness_error', timed_out: true },
      sessions: [{ ...baseRec.sessions[0]!, stop: 'harness_error', run: { ...baseRec.sessions[0]!.run, stop: 'harness_error', timed_out: true } }],
    };
    const retryableKey = ['claude-opus-5-5', 'fs', 'H4-98', '0'].join('|');
    const retryableAttempt: CellRecordV2 = {
      ...baseRec,
      key: retryableKey,
      attempt_id: `${retryableKey}#1`,
      stop: 'harness_error',
      run: { ...baseRec.run, stop: 'harness_error' },
      sessions: [{ ...baseRec.sessions[0]!, stop: 'harness_error', run: { ...baseRec.sessions[0]!.run, stop: 'harness_error' } }],
    };
    expect(isQuarantinedAttempt(quarantinedAttempt)).toBe(true);
    expect(isQuarantinedAttempt(retryableAttempt)).toBe(false);
    const resumed = hardResumeState([quarantinedAttempt, retryableAttempt]);
    expect(resumed.done.has(quarantinedAttempt.key)).toBe(false);
    expect(resumed.quarantined.has(quarantinedAttempt.key)).toBe(true);
    expect(resumed.done.has(retryableAttempt.key)).toBe(false);
    expect(resumed.quarantined.has(retryableAttempt.key)).toBe(false);

    // End-to-end CLI resume: (a) quarantine-only resume throws HARD_CELLS_INCOMPLETE instead of exiting 0;
    // (b) retiring the quarantined model via --retire-models allows active cells to complete cleanly.
    const cliDir = tmp();
    const hw = generateHardWorld(HARD_SEEDS.calibration);
    const h4Task = hw.tasks.find(t => t.family === 'H4')!;
    const worldFile = join(cliDir, 'hard-world.json');
    writeFileSync(worldFile, JSON.stringify(hw));
    const qScriptedKey = ['scripted', 'fs', h4Task.id, '0'].join('|');
    const qScriptedAttempt: CellRecordV2 = {
      ...quarantinedAttempt,
      key: qScriptedKey,
      attempt_id: `${qScriptedKey}#1`,
      model: 'scripted',
      provider: 'scripted',
      task: h4Task.id,
    };
    const qOtherKey = ['particle-1', 'fs', h4Task.id, '0'].join('|');
    const qOtherAttempt: CellRecordV2 = {
      ...quarantinedAttempt,
      key: qOtherKey,
      attempt_id: `${qOtherKey}#1`,
      model: 'particle-1',
      provider: 'particle',
      task: h4Task.id,
    };
    const qOnlyOut = join(cliDir, 'q-only');
    const retiredOut = join(cliDir, 'q-retired');
    const otherModelOut = join(cliDir, 'q-other-model');
    const { mkdirSync, readdirSync } = await import('node:fs');
    mkdirSync(qOnlyOut, { recursive: true });
    writeFileSync(join(qOnlyOut, 'attempts.jsonl'), JSON.stringify(qScriptedAttempt) + '\n');
    const qOnlyRes = spawnSync(
      'bun',
      ['eval/runner/cat40-model-ladder.ts', '--scripted', '--world', worldFile, '--out', qOnlyOut, '--arms', 'fs', '--tasks', h4Task.id],
      { encoding: 'utf8' },
    );
    expect(qOnlyRes.status).toBe(3);
    expect(qOnlyRes.stderr + qOnlyRes.stdout).toContain('HARD_CELLS_INCOMPLETE');

    mkdirSync(retiredOut, { recursive: true });
    writeFileSync(join(retiredOut, 'attempts.jsonl'), JSON.stringify(qScriptedAttempt) + '\n');
    const retiredRes = spawnSync(
      'bun',
      ['eval/runner/cat40-model-ladder.ts', '--scripted', '--world', worldFile, '--out', retiredOut, '--retire-models', 'scripted', '--arms', 'fs', '--tasks', h4Task.id],
      { encoding: 'utf8' },
    );
    expect(retiredRes.status).toBe(0);
    expect(retiredRes.stderr + retiredRes.stdout).toContain('nothing to run');

    mkdirSync(otherModelOut, { recursive: true });
    writeFileSync(join(otherModelOut, 'attempts.jsonl'), JSON.stringify(qOtherAttempt) + '\n');
    const otherModelRes = spawnSync(
      'bun',
      ['eval/runner/cat40-model-ladder.ts', '--scripted', '--world', worldFile, '--out', otherModelOut, '--arms', 'fs', '--tasks', h4Task.id],
      { encoding: 'utf8' },
    );
    expect(otherModelRes.status).toBe(0);
    const receiptFile = readdirSync(otherModelOut).filter(f => /^receipt-\d+\.json$/.test(f)).sort().pop()!;
    expect(JSON.parse(readFileSync(join(otherModelOut, receiptFile), 'utf8')).complete).toBe(true);

    // Mixed --arms gbrain,fs resume with a bound experiment.json and quarantined gbrain cell still resolves gbrain_commit/slot_commit and completes remaining fs cell
    const dummyRepo = join(cliDir, 'dummy-gbrain');
    mkdirSync(dummyRepo, { recursive: true });
    spawnSync('git', ['init', '-q', dummyRepo]);
    writeFileSync(join(dummyRepo, 'README.md'), 'dummy\n');
    spawnSync('git', ['-C', dummyRepo, 'add', '.']);
    spawnSync('git', ['-C', dummyRepo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init']);
    const dummySha = spawnSync('git', ['-C', dummyRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const mixedOut = join(cliDir, 'q-mixed-gbrain-fs');
    mkdirSync(mixedOut, { recursive: true });
    const qGbrainKey = ['scripted', 'gbrain', h4Task.id, '0'].join('|');
    const qGbrainAttempt: CellRecordV2 = {
      ...qScriptedAttempt,
      key: qGbrainKey,
      attempt_id: `${qGbrainKey}#1`,
      arm: 'gbrain',
    };
    writeFileSync(join(mixedOut, 'attempts.jsonl'), JSON.stringify(qGbrainAttempt) + '\n');
    const mixedArgs = ['eval/runner/cat40-model-ladder.ts', '--scripted', '--keyless-slots', '--gbrain-repo', dummyRepo, '--world', worldFile, '--out', mixedOut, '--arms', 'gbrain,fs', '--tasks', h4Task.id];
    // Run once to write bound experiment.json and finish fs; then check experiment.json recorded dummySha and fs ran, and a second resume binds cleanly without "different experiment"
    const mixedRun1 = spawnSync('bun', mixedArgs, { encoding: 'utf8' });
    expect(mixedRun1.stderr + mixedRun1.stdout).not.toContain('already holds a different experiment');
    expect(mixedRun1.status).toBe(3);
    expect(mixedRun1.stderr + mixedRun1.stdout).toContain('HARD_CELLS_INCOMPLETE');
    const expJson = JSON.parse(readFileSync(join(mixedOut, 'experiment.json'), 'utf8'));
    expect(expJson.gbrain_commit).toBe(dummySha);
    expect(expJson.slot_commit).toBe(dummySha);
    const fsLines = readFileSync(join(mixedOut, 'results.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    expect(fsLines).toHaveLength(1);
    expect(JSON.parse(fsLines[0]!).arm).toBe('fs');

    // JSON null arguments on first submit_answer still count as the first submission so a second call is marked duplicate_submit
    const toolEvents: Array<{ name: string; submitted?: boolean; error?: string }> = [];
    const nullSubmitRun = await runAgent({
      model: 'gpt-6.2-sol',
      arm: new FsArm('fs', new FileStore(new Map())),
      system: 's',
      user: 'u',
      maxTurns: 2,
      classifyStops: true,
      onToolEvent: ev => toolEvents.push({ name: ev.name, submitted: ev.submitted, error: ev.error }),
      fetchImpl: (async () =>
        Response.json({
          model: 'gpt-6.2-sol',
          usage: { input_tokens: 10, output_tokens: 5 },
          output: [
            { type: 'function_call', call_id: 's0', name: 'submit_answer', arguments: 'null' },
            { type: 'function_call', call_id: 's1', name: 'submit_answer', arguments: '{"answer":"2","evidence":[]}' },
          ],
        })) as unknown as typeof fetch,
    });
    expect(nullSubmitRun.submissions).toHaveLength(2);
    expect(nullSubmitRun.final).toEqual({} as unknown as typeof nullSubmitRun.final);
    expect(nullSubmitRun.tools.filter(t => t.name === 'submit_answer' && t.error === 'duplicate_submit')).toHaveLength(1);
    expect(toolEvents.filter(e => e.submitted)).toHaveLength(1);
  });
});

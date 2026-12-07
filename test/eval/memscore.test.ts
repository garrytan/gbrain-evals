/**
 * Offline unit + integration tests for the unified MemScore 3-tuple aggregator
 * and scoreboard integration (sb2-11 / D1, GST-5490). $0, zero network.
 *
 * Verifies:
 *   - Reuses transcript-context-metrics.ts token helpers (zero duplicate tokenizers)
 *   - Explicit quality labeling (qa_accuracy vs recall_all@k; refuses unlabeled "accuracy")
 *   - Unmixed primary retrieved_context_tokens vs diagnostic reader_input_tokens
 *   - Isolated pure search_latency_ms (separate from reset_ms / import_ms / legacy latency_ms)
 *   - Never imputes missing legacy search_latency_ms as 0
 *   - Per-axis n_expected / n_observed / n_missing & complete:false suppression on
 *     missing telemetry, short rows, mixed config, mixed token basis, or mixed host/engine
 *   - Engine kind + zero-PII host fingerprint stamping & cross-machine latency refusal
 *   - End-to-end longmemeval.ts (keyless keyword PGLite), longmemeval-aggregate.ts CLI,
 *     and scoreboard.ts derive/render/explain
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEMSCORE_SCHEMA,
  CrossMachineLatencyError,
  assertComparableMemScoreLatency,
  collectHostFingerprint,
  compareMemScoreLatency,
  computeMemScore,
  estimateRetrievedContextTokens,
  formatMemScoreLine,
  formatMemScoreMarkdownTable,
  type HostFingerprint,
} from '../../eval/runner/memscore.ts';
import * as aggExports from '../../eval/runner/longmemeval-aggregate.ts';
import * as sbExports from '../../eval/runner/scoreboard.ts';
import {
  defaultTokenCounter,
  estimateTokensCharDiv4,
  resolveTokenCounterKind,
} from '../../eval/runner/transcript-context-metrics.ts';
import { summarizeAdapterRows, type NdjsonRow } from '../../eval/runner/longmemeval.ts';

const TMP = mkdtempSync(join(tmpdir(), 'memscore-d1-'));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const HOST_A: HostFingerprint = collectHostFingerprint({
  platform: 'linux',
  arch: 'x64',
  cpu_model: 'AMD EPYC 9654',
  cpu_count: 4,
  memory_gb: 16,
  runtime: 'bun-1.4.4',
});

const HOST_B: HostFingerprint = collectHostFingerprint({
  platform: 'darwin',
  arch: 'arm64',
  cpu_model: 'Apple M3 Ultra',
  cpu_count: 24,
  memory_gb: 192,
  runtime: 'bun-1.4.4',
});

describe('MemScore 3-tuple core invariants (sb2-11 / D1)', () => {
  test('one authoritative implementation is shared by longmemeval-aggregate and scoreboard, reusing #757 token helpers', () => {
    expect(aggExports.computeMemScore).toBe(computeMemScore);
    expect(aggExports.formatMemScoreLine).toBe(formatMemScoreLine);
    expect(aggExports.compareMemScoreLatency).toBe(compareMemScoreLatency);
    expect(sbExports.computeMemScore).toBe(computeMemScore);
    expect(sbExports.formatMemScoreLine).toBe(formatMemScoreLine);
    expect(sbExports.compareMemScoreLatency).toBe(compareMemScoreLatency);

    const chunks = [
      { slug: 'chat/s1', chunk_text: 'We moved the standup from Tuesday to Thursday at 10am Pacific.' },
      { slug: 'chat/s2', chunk_text: 'Project budget review happens on the first Friday of each month.' },
    ];
    const estDefault = estimateRetrievedContextTokens(chunks);
    const rendered = `[chat/s1]\n${chunks[0]!.chunk_text}\n\n[chat/s2]\n${chunks[1]!.chunk_text}`;
    expect(estDefault.tokens).toBe(defaultTokenCounter(rendered));
    expect(estDefault.basis).toBe(resolveTokenCounterKind(defaultTokenCounter));

    const estChar4 = estimateRetrievedContextTokens(chunks, estimateTokensCharDiv4);
    expect(estChar4.tokens).toBe(estimateTokensCharDiv4(rendered));
    expect(estChar4.basis).toBe('char_div4');
  });

  test('refuses unlabeled "accuracy" and formats QA vs recall_all@k explicitly', () => {
    expect(() => computeMemScore([], { quality_metric: 'accuracy' })).toThrow(/explicit quality_metric/);
    expect(() => computeMemScore([], { quality_metric: '  ' })).toThrow(/explicit quality_metric/);

    const qaBlock = computeMemScore(
      [
        {
          quality_value: 1,
          search_latency_ms: 120,
          retrieved_context_tokens: 1800,
          retrieved_context_token_basis: 'cl100k_base',
          reader_input_tokens: 4200,
          reader_expected: true,
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
        {
          quality_value: 0,
          search_latency_ms: 170,
          retrieved_context_tokens: 1846,
          retrieved_context_token_basis: 'cl100k_base',
          reader_input_tokens: 4600,
          reader_expected: true,
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
      ],
      { quality_metric: 'qa_accuracy', expected_rows: 2, require_reader_tokens: true },
    );

    expect(qaBlock.schema).toBe(MEMSCORE_SCHEMA);
    expect(qaBlock.complete).toBe(true);
    expect(qaBlock.quality_metric).toBe('qa_accuracy');
    expect(qaBlock.quality_label).toBe('QA');
    expect(qaBlock.quality).toEqual({ n_expected: 2, n_observed: 2, n_missing: 0, value: 0.5 });
    // Unmixed token axes: retrieved_context_tokens (1823) is NEVER averaged with reader_input_tokens (4400)!
    expect(qaBlock.retrieved_context_tokens.mean).toBe(1823);
    expect(qaBlock.reader_input_tokens.mean).toBe(4400);
    expect(qaBlock.formatted).toContain('MemScore (QA): 50.0% /');
    expect(qaBlock.formatted).toContain('/ 1823tok [reader: 4400tok]');
    expect(qaBlock.formatted).not.toContain('[incomplete]');

    const recallBlock = computeMemScore(
      [
        {
          quality_value: 1,
          search_latency_ms: 42,
          retrieved_context_tokens: 1410,
          retrieved_context_token_basis: 'cl100k_base',
          engine_kind: 'rust',
          host_fingerprint: HOST_A,
        },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 1 },
    );
    expect(recallBlock.complete).toBe(true);
    expect(recallBlock.reader_input_tokens.mean).toBeNull();
    expect(recallBlock.reader_input_tokens.n_not_applicable).toBe(1);
    expect(recallBlock.formatted).toBe('MemScore (recall_all@5): 100.0% / 42.0ms p50 (42.0ms p95) / 1410tok');
  });

  test('never imputes missing legacy latency as 0 and suppresses complete:true on missing telemetry, mixed config, mixed basis, or mixed host/engine', () => {
    // Legacy rows: only legacy_wall_latency_ms, no search_latency_ms, no retrieved_context_tokens
    const legacy = computeMemScore(
      [
        { quality_value: 1, legacy_wall_latency_ms: 5200 },
        { quality_value: 0, legacy_wall_latency_ms: 4800 },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 2 },
    );
    expect(legacy.complete).toBe(false);
    expect(legacy.search_latency_ms.n_expected).toBe(2);
    expect(legacy.search_latency_ms.n_observed).toBe(0);
    expect(legacy.search_latency_ms.n_missing).toBe(2);
    expect(legacy.search_latency_ms.p50_ms).toBeNull();
    expect(legacy.search_latency_ms.p95_ms).toBeNull();
    expect(legacy.search_latency_ms.mean_ms).toBeNull();
    expect(legacy.search_latency_ms.legacy_wall_p50_ms).toBeGreaterThan(0);
    expect(legacy.retrieved_context_tokens.n_missing).toBe(2);
    expect(legacy.retrieved_context_tokens.mean).toBeNull();
    expect(legacy.formatted).toContain('— / — [incomplete]');

    // Mixed config suppresses complete:true even when all telemetry is present
    const mixedCfg = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 20, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 1, mixed_config: true },
    );
    expect(mixedCfg.complete).toBe(false);
    expect(mixedCfg.mixed_config).toBe(true);
    expect(mixedCfg.incomplete_reasons.some(r => r.includes('run_config_hash'))).toBe(true);

    // Mixed token basis suppresses complete:true
    const mixedBasis = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 20, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
        { quality_value: 1, search_latency_ms: 25, retrieved_context_tokens: 520, retrieved_context_token_basis: 'char_div4', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 2 },
    );
    expect(mixedBasis.complete).toBe(false);
    expect(mixedBasis.mixed_token_basis).toBe(true);
    expect(mixedBasis.retrieved_context_tokens.basis).toBe('mixed');

    // Mixed host or engine suppresses complete:true
    const mixedEnv = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 20, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
        { quality_value: 1, search_latency_ms: 15, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'rust', host_fingerprint: HOST_B },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 2 },
    );
    expect(mixedEnv.complete).toBe(false);
    expect(mixedEnv.mixed_environment).toBe(true);
    expect(mixedEnv.host_fingerprint).toBeNull();
    expect(mixedEnv.engine_kind).toBe('unknown');

    // Short expected_rows suppresses complete:true
    const shortRun = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 20, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 5 },
    );
    expect(shortRun.complete).toBe(false);
    expect(shortRun.quality).toEqual({ n_expected: 5, n_observed: 1, n_missing: 4, value: 1 });
    expect(shortRun.search_latency_ms.n_missing).toBe(4);
    expect(shortRun.retrieved_context_tokens.n_missing).toBe(4);

    // Unstamped engine_kind or host_fingerprint never yields complete:true (invariant 4)
    const unstampedProvenance = computeMemScore(
      [
        {
          quality_value: 1,
          search_latency_ms: 5,
          retrieved_context_tokens: 10,
          retrieved_context_token_basis: 'cl100k_base',
        },
      ],
      { quality_metric: 'qa_accuracy' },
    );
    expect(unstampedProvenance.engine_kind).toBe('unknown');
    expect(unstampedProvenance.host_fingerprint).toBeNull();
    expect(unstampedProvenance.complete).toBe(false);
    expect(unstampedProvenance.incomplete_reasons).toContain('unknown engine_kind');
    expect(unstampedProvenance.incomplete_reasons).toContain('missing host_fingerprint');

    // Untagged retrieved_context_tokens keeps basis 'unknown' and suppresses complete:true (outside-voice#9)
    const untaggedBasis = computeMemScore(
      [
        {
          quality_value: 1,
          search_latency_ms: 12,
          retrieved_context_tokens: 400,
          retrieved_context_token_basis: null,
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
      ],
      { quality_metric: 'qa_accuracy', expected_rows: 1 },
    );
    expect(untaggedBasis.retrieved_context_tokens.basis).toBe('unknown');
    expect(untaggedBasis.complete).toBe(false);
    expect(untaggedBasis.incomplete_reasons).toContain('unknown retrieved_context_token_basis');
  });

  test('stamps zero-PII host fingerprint and refuses cross-machine latency comparisons fail-closed', () => {
    expect(HOST_A.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(HOST_A.fingerprint).not.toBe(HOST_B.fingerprint);

    const pgliteA = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 40, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
        { quality_value: 1, search_latency_ms: 60, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 2 },
    );
    const rustA = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 10, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'rust', host_fingerprint: HOST_A },
        { quality_value: 1, search_latency_ms: 20, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'rust', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 2 },
    );
    const pgliteB = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 12, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_B },
      ],
      { quality_metric: 'recall_all@5', expected_rows: 1 },
    );
    const unstamped = computeMemScore(
      [{ quality_value: 1, search_latency_ms: 12, retrieved_context_tokens: 1000, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite' }],
      { quality_metric: 'recall_all@5', expected_rows: 1 },
    );

    // Same host succeeds (even across engine comparison, labeling same_engine=false)
    const sameHostCmp = assertComparableMemScoreLatency(pgliteA, rustA);
    expect(sameHostCmp.comparable).toBe(true);
    expect(sameHostCmp.same_host).toBe(true);
    expect(sameHostCmp.same_engine).toBe(false);
    expect(sameHostCmp.engines).toEqual(['pglite', 'rust']);
    expect(sameHostCmp.p50_delta_ms!).toBeLessThan(0);

    // Different host refused fail-closed
    const crossHostCmp = compareMemScoreLatency(pgliteA, pgliteB);
    expect(crossHostCmp.comparable).toBe(false);
    expect(crossHostCmp.same_host).toBe(false);
    expect(crossHostCmp.p50_delta_ms).toBeNull();
    expect(crossHostCmp.refusal_reasons.some(r => r.includes('host_fingerprint mismatch'))).toBe(true);
    expect(() => assertComparableMemScoreLatency(pgliteA, pgliteB)).toThrow(CrossMachineLatencyError);

    // Missing host fingerprint refused fail-closed
    const missingHostCmp = compareMemScoreLatency(pgliteA, unstamped);
    expect(missingHostCmp.comparable).toBe(false);
    expect(() => assertComparableMemScoreLatency(pgliteA, unstamped)).toThrow(CrossMachineLatencyError);
  });

  test('formatMemScoreMarkdownTable renders all axes clearly', () => {
    const m = computeMemScore(
      [{ quality_value: 0.86, search_latency_ms: 45, retrieved_context_tokens: 1200, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'postgres', host_fingerprint: HOST_A }],
      { quality_metric: 'recall_all@5', expected_rows: 1 },
    );
    const md = formatMemScoreMarkdownTable([{ name: 'gbrain-hybrid', memscore: m }]);
    expect(md).toContain('| gbrain-hybrid | recall_all@5 | 86.0% (1/1) |');
    expect(md).toContain('1200 tok [cl100k_base] (1/1)');
    expect(md).toContain(`| postgres | ${HOST_A.fingerprint} | yes |`);
  });
});

describe('MemScore integration: longmemeval.ts + longmemeval-aggregate.ts', () => {
  test('summarizeAdapterRows and longmemeval-aggregate CLI emit complete MemScore block for stamped rows and incomplete for legacy rows', () => {
    const stampedRows: NdjsonRow[] = [
      {
        adapter: 'gbrain-keyword',
        question_id: 'q1',
        question_type: 'single-session-user',
        retrieved: ['s1'],
        ground_truth: ['s1'],
        hit_at_k: true,
        recall_all: 1,
        recall_any: 1,
        ndcg_any: 1,
        num_haystack: 2,
        latency_ms: 350,
        reset_ms: 25,
        import_ms: 310,
        search_latency_ms: 15,
        retrieved_context_tokens: 420,
        retrieved_context_token_basis: 'cl100k_base',
        engine_kind: 'pglite',
        host_fingerprint: HOST_A.fingerprint,
        top_k: 5,
        dataset: 'synthetic',
        run_config_hash: 'cfg_aaa',
      },
      {
        adapter: 'gbrain-keyword',
        question_id: 'q2',
        question_type: 'single-session-user',
        retrieved: ['s2'],
        ground_truth: ['s2'],
        hit_at_k: true,
        recall_all: 1,
        recall_any: 1,
        ndcg_any: 1,
        num_haystack: 2,
        latency_ms: 410,
        reset_ms: 30,
        import_ms: 355,
        search_latency_ms: 25,
        retrieved_context_tokens: 460,
        retrieved_context_token_basis: 'cl100k_base',
        engine_kind: 'pglite',
        host_fingerprint: HOST_A.fingerprint,
        top_k: 5,
        dataset: 'synthetic',
        run_config_hash: 'cfg_aaa',
      },
    ];

    const summary = summarizeAdapterRows('gbrain-keyword', stampedRows, 5, 'synthetic');
    expect(summary.memscore).toBeDefined();
    expect(summary.memscore!.complete).toBe(true);
    expect(summary.memscore!.search_latency_ms.p50_ms).toBe(20);
    // Pure search latency (20ms) is strictly separated from legacy wall time (380ms)
    expect(summary.memscore!.search_latency_ms.legacy_wall_p50_ms).toBe(380);
    expect(summary.memscore!.retrieved_context_tokens.mean).toBe(440);
    expect(summary.memscore!.engine_kind).toBe('pglite');
    expect(summary.memscore!.host_fingerprint?.fingerprint).toBe(HOST_A.fingerprint);

    // Run longmemeval-aggregate.ts CLI end-to-end
    const ndjsonPath = join(TMP, 'stamped.ndjson');
    writeFileSync(ndjsonPath, stampedRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const proc = Bun.spawnSync(
      ['bun', join(import.meta.dir, '../../eval/runner/longmemeval-aggregate.ts'), ndjsonPath, '--expect-rows', '2', '--min-recall-all', '0'],
      { cwd: TMP },
    );
    expect(proc.exitCode).toBe(0);
    const outJson = JSON.parse(readFileSync(join(TMP, 'stamped.json'), 'utf8'));
    const outMd = readFileSync(join(TMP, 'stamped.md'), 'utf8');
    expect(outJson.memscore['gbrain-keyword'].complete).toBe(true);
    expect(outJson.memscore['gbrain-keyword'].search_latency_ms.p50_ms).toBe(20);
    expect(outMd).toContain('## MemScore (3-Tuple)');
    expect(outMd).toContain('MemScore (recall_all@5):');
  });

  test('keyless PGLite longmemeval.ts run isolates search_latency_ms from reset_ms and import_ms and stamps retrieved_context_tokens', () => {
    const miniDataset = [
      {
        question_id: 'mini_q1',
        question_type: 'single-session-user',
        question: 'bicycle Portland',
        answer: 'cobalt blue',
        answer_session_ids: ['sess_gold_1'],
        haystack_session_ids: ['sess_gold_1', 'sess_dist_2'],
        haystack_dates: ['2026/01/10 (Sat) 09:00', '2026/01/12 (Mon) 14:00'],
        haystack_sessions: [
          [{ role: 'user', content: 'Yesterday in Portland I bought a cobalt blue bicycle for commuting.' }],
          [{ role: 'user', content: 'I cooked lentil soup with spinach and roasted carrots for dinner.' }],
        ],
      },
    ];
    const dsPath = join(TMP, 'mini-lme.json');
    const ndjsonOut = join(TMP, 'mini-lme.ndjson');
    const reportsDir = join(TMP, 'reports');
    writeFileSync(dsPath, JSON.stringify(miniDataset));

    const proc = Bun.spawnSync(
      [
        'bun',
        join(import.meta.dir, '../../eval/runner/longmemeval.ts'),
        '--path', dsPath,
        '--dataset', 'mini',
        '--adapters', 'keyword',
        '--top-k', '2',
        '--ndjson', ndjsonOut,
        '--reports-dir', reportsDir,
        '--min-recall-all', '0',
      ],
      {
        cwd: TMP,
        env: {
          ...process.env,
          OPENAI_API_KEY: '',
          ANTHROPIC_API_KEY: '',
          GEMINI_API_KEY: '',
          VOYAGE_API_KEY: '',
          PARTICLE_API_KEY: '',
        },
      },
    );
    expect(proc.exitCode).toBe(0);
    const lines = readFileSync(ndjsonOut, 'utf8').trim().split('\n').map(l => JSON.parse(l) as NdjsonRow);
    expect(lines).toHaveLength(1);
    const r = lines[0]!;
    expect(typeof r.reset_ms).toBe('number');
    expect(typeof r.import_ms).toBe('number');
    expect(typeof r.search_latency_ms).toBe('number');
    expect(r.search_latency_ms!).toBeGreaterThanOrEqual(0);
    expect(r.latency_ms).toBeGreaterThanOrEqual(0);
    // Pure search latency is isolated from import+reset time
    expect(r.import_ms!).toBeGreaterThan(0);
    expect(typeof r.retrieved_context_tokens).toBe('number');
    expect(r.retrieved_context_tokens!).toBeGreaterThan(0);
    expect(r.retrieved_context_token_basis).toBe(resolveTokenCounterKind(defaultTokenCounter));
    expect(r.engine_kind).toBe('pglite');
    expect(r.host_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(r.retrieved.length).toBeGreaterThan(0);
  }, 30_000);

  test('scoreboard.ts derive(), renderReport(), and explain("memscore") emit unmixed 3-tuple telemetry', () => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const { mkdirSync } = require('node:fs') as typeof import('node:fs');
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const dir = join(TMP, 'sb-memscore-receipt');
    const cellDir = join(dir, 'cells/s1-gbrain-8k');
    mkdirSync(cellDir, { recursive: true });
    const runCfgStr = JSON.stringify({ system: 'gbrain-defaults', budget: 8000 });
    writeFileSync(join(cellDir, 'run-config.json'), runCfgStr);
    writeFileSync(join(cellDir, 'receipt.json'), JSON.stringify({ ok: true }));
    const row1 = {
      id: 'q1', conversation: 'c1', gold_count: 1, recall_all_at_10: 1,
      latency_ms: 950, search_latency_ms: 32, retrieved_context_tokens: 1450,
      retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite',
      host_fingerprint: HOST_A, delivered_tokens: { cl100k_base: 1450 },
    };
    const row2 = {
      id: 'q2', conversation: 'c2', gold_count: 1, recall_all_at_10: 1,
      latency_ms: 1050, search_latency_ms: 48, retrieved_context_tokens: 1550,
      retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite',
      host_fingerprint: HOST_A, delivered_tokens: { cl100k_base: 1550 },
    };
    writeFileSync(join(cellDir, 'rows.ndjson'), [row1, row2].map(x => JSON.stringify(x)).join('\n') + '\n');
    const ans1Id = sbExports.answerId('s1-gbrain-8k', 'q1', 'claude-opus-5-5', 0);
    const ans2Id = sbExports.answerId('s1-gbrain-8k', 'q2', 'claude-opus-5-5', 0);
    const mkAns = (answer_id: string, question_id: string, conversation: string, pit: number) => ({
      answer_id, cell_id: 's1-gbrain-8k', realization_id: 'r1', question_id, conversation,
      system: 'gbrain-defaults', arm: 'component', reader: 'claude-opus-5-5', replicate: 0,
      context_sha256: sha(question_id), text: 'Cobalt blue bicycle.',
      usage: { input: pit, output: 12, cache_read: 0, cache_write: 0 },
      provider_input_tokens: pit, latency_ms: 500, outcome: 'scored',
      delivered_tokens: { cl100k_base: 1450 },
    });
    writeFileSync(join(cellDir, 'answers.ndjson'), [mkAns(ans1Id, 'q1', 'c1', 4200), mkAns(ans2Id, 'q2', 'c2', 4600)].map(x => JSON.stringify(x)).join('\n') + '\n');
    const mkJudg = (answer_id: string, score: number) => ({
      answer_id, instrument_id: 'inst-1', instrument_sha256: sha('inst'), judge: 'openai:gpt-6.2-astra',
      judge_replicate: 0, temperature: 0, score, parse_ok: true, raw_sha256: sha(answer_id), outcome: 'scored',
    });
    writeFileSync(join(cellDir, 'judgments.ndjson'), [mkJudg(ans1Id, 1), mkJudg(ans2Id, 0)].map(x => JSON.stringify(x)).join('\n') + '\n');
    writeFileSync(join(dir, 'power.json'), JSON.stringify({
      decision: { family1: 'descriptive', detectable_difference_points: 12, shrunk_comparators: null, threshold_points: 6 },
    }));
    writeFileSync(join(dir, 'campaign.json'), JSON.stringify({
      schema: sbExports.CAMPAIGN_SCHEMA,
      campaign_id: 'memscore-smoke',
      campaign_hash: sha('memscore-smoke'),
      gbrain: { commit: '2006bf8fa90e10c44f173e8a0519f7d5f7966708', version: '0.60.813.0', date: '2026-12-06', resolved_search_mode: 'hybrid' },
      measured: { from: '2026-12-06', to: '2026-12-06' },
      readers: ['claude-opus-5-5'],
      statistics: { alpha: 0.05, draws: 50, descriptive_draws: 50, seed: 1 },
      hedge_classifier: sbExports.HEDGE_NONE,
      sets: [{
        id: 'S1', label: 'Synthetic S1', benchmark: 'synthetic', exposure: 'E0', role: 'headline',
        cluster_unit: 'conversation', claim_min_clusters: 2,
        scheduled: [{ question_id: 'q1', conversation: 'c1' }, { question_id: 'q2', conversation: 'c2' }],
        exclusions: [],
      }],
      cells: [{
        cell_id: 's1-gbrain-8k', set: 'S1', system: 'gbrain-defaults', arm: 'component', budget: 8000,
        configuration: 'shipped', status: 'complete', readers: ['claude-opus-5-5'],
        canonical_instrument: 'inst-1', config_sha256: sha(runCfgStr),
        pin: 'GBrain 0.60.813.0 (2006bf8f, 2026-12-06)', engine_kind: 'pglite', host_fingerprint: HOST_A,
      }],
      families: [],
      pins: [],
      release_assets: [],
      disclosures: ['gbrain is Garry Tan\'s own project.'],
    }));

    const sb = sbExports.derive(dir);
    expect(sb.schema).toBe('gbrain-evals/scoreboard/v9');
    const cell = sb.cells[0]!;
    expect(cell.memscore.complete).toBe(true);
    expect(cell.memscore.quality_metric).toBe('qa_accuracy');
    expect(cell.memscore.quality.value).toBe(0.5);
    // Isolated pure search latency (p50=40ms) vs legacy wall latency (p50=1000ms)
    expect(cell.memscore.search_latency_ms.p50_ms).toBe(40);
    expect(cell.memscore.search_latency_ms.legacy_wall_p50_ms).toBe(1000);
    // Strictly unmixed token axes: retrieved_context_tokens=1500 vs reader_input_tokens=4400
    expect(cell.memscore.retrieved_context_tokens.mean).toBe(1500);
    expect(cell.memscore.reader_input_tokens.mean).toBe(4400);
    expect(cell.memscore.engine_kind).toBe('pglite');
    expect(cell.memscore.host_fingerprint?.fingerprint).toBe(HOST_A.fingerprint);

    const md = sbExports.renderReport(sb);
    expect(md).toContain('## MemScore (3-Tuple)');
    expect(md).toContain(HOST_A.fingerprint);

    const exp = sbExports.explain(dir, 's1-gbrain-8k', 'memscore');
    expect((exp.value as { schema: string }).schema).toBe(MEMSCORE_SCHEMA);

    // Partial latency observations must be refused by compareMemScoreLatency (outside-voice#7)
    const fullLat = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 40, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
        { quality_value: 1, search_latency_ms: 60, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'qa_accuracy', expected_rows: 2 },
    );
    const partialLat = computeMemScore(
      [
        { quality_value: 1, search_latency_ms: 10, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
        { quality_value: 0, search_latency_ms: null, retrieved_context_tokens: 500, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A },
      ],
      { quality_metric: 'qa_accuracy', expected_rows: 2 },
    );
    const partialCmp = compareMemScoreLatency(fullLat, partialLat);
    expect(partialCmp.comparable).toBe(false);
    expect(partialCmp.refusal_reasons.some(r => r.includes('partial latency comparison refused'))).toBe(true);

    // Search-stage error (search_started: true, no search_latency_ms) stays in expected denominators (outside-voice#6)
    const errSummary = summarizeAdapterRows(
      'gbrain-keyword',
      [
        {
          adapter: 'gbrain-keyword', question_id: 'q1', question_type: 'single-session-user',
          retrieved: ['s1'], ground_truth: ['s1'], hit_at_k: true, recall_all: 1, recall_any: 1, ndcg_any: 1,
          num_haystack: 1, latency_ms: 50, search_started: true, search_latency_ms: 10,
          retrieved_context_tokens: 200, retrieved_context_token_basis: 'cl100k_base',
          engine_kind: 'pglite', host_fingerprint: HOST_A.fingerprint,
        },
        {
          adapter: 'gbrain-keyword', question_id: 'q2', question_type: 'single-session-user',
          retrieved: [], ground_truth: ['s2'], hit_at_k: false,
          num_haystack: 1, latency_ms: 50, search_started: true, error: 'search timeout', error_origin: 'sut',
          engine_kind: 'pglite', host_fingerprint: HOST_A.fingerprint,
        },
      ],
      5, 'test-ds', 1, { expectedRows: 2 },
    );
    expect(errSummary.memscore!.search_latency_ms.n_expected).toBe(2);
    expect(errSummary.memscore!.search_latency_ms.n_missing).toBe(1);
    expect(errSummary.memscore!.complete).toBe(false);

    // Host fingerprint scope distinguishes hardware class vs explicit instance_id (outside-voice#8)
    const instA = collectHostFingerprint({ platform: 'linux', arch: 'x64', cpu_model: 'EPYC', cpu_count: 4, memory_gb: 16, runtime: 'bun-1.4.4', instance_id: 'vm-1' });
    const instB = collectHostFingerprint({ platform: 'linux', arch: 'x64', cpu_model: 'EPYC', cpu_count: 4, memory_gb: 16, runtime: 'bun-1.4.4', instance_id: 'vm-2' });
    expect(instA.fingerprint_scope).toBe('instance');
    expect(instA.fingerprint).not.toBe(instB.fingerprint);
    expect(HOST_A.fingerprint_scope).toBe('hardware_runtime_class');

    // Cross-host cells in renderReport() emit the latency comparability guard warning
    const mixedSb = {
      ...sb,
      cells: [
        cell,
        {
          ...cell,
          cell_id: 's1-gbrain-8k-host-b',
          memscore: { ...cell.memscore, host_fingerprint: HOST_B },
        },
      ],
    };
    const mixedMd = sbExports.renderReport(mixedSb);
    expect(mixedMd).toContain('Latency comparability guard:');
    expect(mixedMd).toContain('host_fingerprint mismatch');

    // Astra #6: mixing one stamped row (cl100k_base) and one unstamped row must NOT inherit cl100k_base or complete:true
    const mixedBasisBlock = computeMemScore(
      [
        {
          quality_value: 1,
          search_latency_ms: 10,
          retrieved_context_tokens: 100,
          retrieved_context_token_basis: 'cl100k_base',
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
        {
          quality_value: 1,
          search_latency_ms: 12,
          retrieved_context_tokens: 120,
          retrieved_context_token_basis: null,
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
      ],
      { quality_metric: 'recall_all@5' },
    );
    expect(mixedBasisBlock.retrieved_context_tokens.basis).toBe('mixed');
    expect(mixedBasisBlock.complete).toBe(false);
    expect(mixedBasisBlock.incomplete_reasons.some(r => r.includes('unstamped(1)'))).toBe(true);

    // Astra #7: 100% pre_search_failure rows must NOT produce complete:true with "— / — / —"
    const allPreSearchFail = computeMemScore(
      [
        {
          quality_value: null,
          quality_excluded: true,
          pre_search_failure: true,
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        },
      ],
      { quality_metric: 'recall_all@5' },
    );
    expect(allPreSearchFail.complete).toBe(false);
    expect(allPreSearchFail.incomplete_reasons.some(r => r.includes('no measured observations'))).toBe(true);

    // Astra #8: compareMemScoreLatency distinguishes hardware_runtime_class vs instance host_match_scope
    const classCmp = compareMemScoreLatency(
      computeMemScore(
        [{ quality_value: 1, search_latency_ms: 10, retrieved_context_tokens: 100, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: HOST_A }],
        { quality_metric: 'recall_all@5' },
      ),
      computeMemScore(
        [{ quality_value: 1, search_latency_ms: 5, retrieved_context_tokens: 100, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'rust', host_fingerprint: HOST_A }],
        { quality_metric: 'recall_all@5' },
      ),
    );
    expect(classCmp.comparable).toBe(true);
    expect(classCmp.host_match_scope).toBe('hardware_runtime_class');
    const instCmp = compareMemScoreLatency(
      computeMemScore(
        [{ quality_value: 1, search_latency_ms: 10, retrieved_context_tokens: 100, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'pglite', host_fingerprint: instA }],
        { quality_metric: 'recall_all@5' },
      ),
      computeMemScore(
        [{ quality_value: 1, search_latency_ms: 5, retrieved_context_tokens: 100, retrieved_context_token_basis: 'cl100k_base', engine_kind: 'rust', host_fingerprint: instA }],
        { quality_metric: 'recall_all@5' },
      ),
    );
    expect(instCmp.comparable).toBe(true);
    expect(instCmp.host_match_scope).toBe('instance');

    // Opus #1: renderReport omits the MemScore section when cells have zero MemScore telemetry (preserving frozen legacy scoreboards)
    const legacyCell = {
      ...cell,
      memscore: computeMemScore([{ quality_value: 1 }], { quality_metric: 'qa_accuracy', quality_label: 'QA' }),
    };
    const legacyMd = sbExports.renderReport({ ...sb, cells: [legacyCell] });
    expect(legacyMd).not.toContain('## MemScore (3-Tuple)');

    // Astra #9: one does_not_fit reader must NOT mask missing provider_input_tokens from another applicable reader
    const dir3 = mkdtempSync(join(tmpdir(), 'memscore-sb-unfit-'));
    try {
      const cellDir3 = join(dir3, 'cells/s1-three-readers');
      mkdirSync(cellDir3, { recursive: true });
      writeFileSync(join(cellDir3, 'run-config.json'), runCfgStr);
      writeFileSync(join(cellDir3, 'receipt.json'), JSON.stringify({ ok: true }));
      writeFileSync(join(cellDir3, 'rows.ndjson'), JSON.stringify(row1) + '\n');
      const aUnfit = sbExports.answerId('s1-three-readers', 'q1', 'reader-unfit', 0);
      const aOk = sbExports.answerId('s1-three-readers', 'q1', 'reader-ok', 0);
      const aMiss = sbExports.answerId('s1-three-readers', 'q1', 'reader-missing-tok', 0);
      writeFileSync(
        join(cellDir3, 'answers.ndjson'),
        [
          {
            answer_id: aUnfit, cell_id: 's1-three-readers', realization_id: 'r1', question_id: 'q1', conversation: 'c1',
            system: 'gbrain-defaults', arm: 'component', reader: 'reader-unfit', replicate: 0,
            context_sha256: sha('q1'), text: '', usage: null, latency_ms: 0, outcome: 'does_not_fit',
            delivered_tokens: { cl100k_base: 1450 },
          },
          {
            answer_id: aOk, cell_id: 's1-three-readers', realization_id: 'r1', question_id: 'q1', conversation: 'c1',
            system: 'gbrain-defaults', arm: 'component', reader: 'reader-ok', replicate: 0,
            context_sha256: sha('q1'), text: 'Cobalt blue bicycle.',
            usage: { input: 4200, output: 12, cache_read: 0, cache_write: 0 },
            provider_input_tokens: 4200, latency_ms: 500, outcome: 'scored',
            delivered_tokens: { cl100k_base: 1450 },
          },
          {
            answer_id: aMiss, cell_id: 's1-three-readers', realization_id: 'r1', question_id: 'q1', conversation: 'c1',
            system: 'gbrain-defaults', arm: 'component', reader: 'reader-missing-tok', replicate: 0,
            context_sha256: sha('q1'), text: 'Cobalt blue bicycle.',
            usage: null, latency_ms: 500, outcome: 'scored',
            delivered_tokens: { cl100k_base: 1450 },
          },
        ].map(x => JSON.stringify(x)).join('\n') + '\n',
      );
      writeFileSync(
        join(cellDir3, 'judgments.ndjson'),
        [mkJudg(aOk, 1), mkJudg(aMiss, 1)].map(x => JSON.stringify(x)).join('\n') + '\n',
      );
      writeFileSync(join(dir3, 'power.json'), JSON.stringify({
        decision: { family1: 'descriptive', detectable_difference_points: 12, shrunk_comparators: null, threshold_points: 6 },
      }));
      writeFileSync(join(dir3, 'campaign.json'), JSON.stringify({
        schema: sbExports.CAMPAIGN_SCHEMA,
        campaign_id: 'memscore-unfit-mask',
        campaign_hash: sha('memscore-unfit-mask'),
        gbrain: { commit: '2006bf8fa90e10c44f173e8a0519f7d5f7966708', version: '0.60.813.0', date: '2026-12-06', resolved_search_mode: 'hybrid' },
        measured: { from: '2026-12-06', to: '2026-12-06' },
        readers: ['reader-unfit', 'reader-ok', 'reader-missing-tok'],
        statistics: { alpha: 0.05, draws: 50, descriptive_draws: 50, seed: 1 },
        hedge_classifier: sbExports.HEDGE_NONE,
        sets: [{
          id: 'S1', label: 'Synthetic S1', benchmark: 'synthetic', exposure: 'E0', role: 'headline',
          cluster_unit: 'conversation', claim_min_clusters: 1,
          scheduled: [{ question_id: 'q1', conversation: 'c1' }],
          exclusions: [],
        }],
        cells: [{
          cell_id: 's1-three-readers', set: 'S1', system: 'gbrain-defaults', arm: 'component', budget: 8000,
          configuration: 'gbrain-defaults@8k', status: 'complete', config_sha256: sha(runCfgStr),
          pin: 'GBrain 0.60.813.0 (2006bf8f, 2026-12-06)',
          readers: ['reader-unfit', 'reader-ok', 'reader-missing-tok'],
          replicates: { 'reader-unfit': 1, 'reader-ok': 1, 'reader-missing-tok': 1 },
          canonical_instrument: 'inst-1', judge_runs: 1,
          rows: 'cells/s1-three-readers/rows.ndjson',
          answers: 'cells/s1-three-readers/answers.ndjson',
          judgments: 'cells/s1-three-readers/judgments.ndjson',
          run_config: 'cells/s1-three-readers/run-config.json',
          receipt: 'cells/s1-three-readers/receipt.json',
          engine_kind: 'pglite',
          host_fingerprint: HOST_A,
        }],
        pins: [{ system: 'gbrain-defaults', version: 'v0.60.813.0' }],
        families: [],
        comparisons: [],
        render_targets: [],
      }));
      const derived3 = sbExports.deriveAll(dir3);
      const cell3 = derived3.scoreboard.cells[0]!;
      expect(cell3.memscore.reader_input_tokens.n_expected).toBe(1);
      expect(cell3.memscore.reader_input_tokens.n_observed).toBe(0);
      expect(cell3.memscore.reader_input_tokens.n_missing).toBe(1);
      expect(cell3.memscore.complete).toBe(false);
    } finally {
      rmSync(dir3, { recursive: true, force: true });
    }
  });
});

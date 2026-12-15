/**
 * Tests for the portable 100-question Directness & Correctness synthetic
 * benchmark, fail-closed private opt-in pack contract, nightly integration,
 * and offline real-gbrain fresh/upgrade release check (GST-6987).
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { classify, nightlyFailure } from '../../eval/runner/failure-causes/index.ts';
import { directnessCorrectnessAdapter, directnessCorrectnessRows, SUITE_FACTS, type SuiteRun } from '../../eval/runner/nightly/adapters.ts';
import { loadDevSet } from '../../eval/runner/nightly/devset.ts';
import { checkDirectnessCorrectness } from '../../eval/runner/validate-data.ts';
import {
  composeGroundedAnswer,
  exportCorpusToDir,
  loadAnswersFile,
  runGbrainReleaseCheck,
  runSyntheticAdapter,
} from '../../eval/suites/directness-correctness/adapter.ts';
import { buildDataset } from '../../eval/suites/directness-correctness/build-dataset.ts';
import {
  BUILTIN_EXPECTED_COUNTS,
  COMMITTED_DATASET_SHA256,
  DEFAULT_DATASET_PATH,
  DirectnessPackValidationError,
  loadDirectnessCorrectnessPack,
  validatePack,
} from '../../eval/suites/directness-correctness/loader.ts';
import { formatScorecardMarkdown, scoreAnswer, scorePackRun } from '../../eval/suites/directness-correctness/scorer.ts';
import { runDirectnessCorrectnessSelftest } from '../../eval/suites/directness-correctness/selftest.ts';
import {
  NR_RULES,
  PACK_SCHEMA_VERSION,
  STRATA,
  type DirectnessCorrectnessPack,
} from '../../eval/suites/directness-correctness/types.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CLI = join(ROOT, 'eval/suites/directness-correctness/cli.ts');
const PINNED_GBRAIN = join(ROOT, 'node_modules/gbrain');

describe('directness-correctness 100-question dataset integrity and clean-room hygiene', () => {
  test('committed dataset matches buildDataset() byte-for-byte, passes pinned SHA-256 and validate-data', () => {
    const built = buildDataset();
    const committedRaw = readFileSync(DEFAULT_DATASET_PATH, 'utf8');
    expect(committedRaw).toBe(JSON.stringify(built, null, 2) + '\n');

    const { pack, digest } = loadDirectnessCorrectnessPack(DEFAULT_DATASET_PATH, {
      enforceBuiltinCounts: true,
      verifyCommittedHash: true,
      verifyGoldAnswers: true,
    });
    expect(digest).toBe(COMMITTED_DATASET_SHA256);
    expect(pack.questions.length).toBe(BUILTIN_EXPECTED_COUNTS.questions_total);
    for (const s of STRATA) {
      expect(pack.questions.filter(q => q.stratum === s).length).toBe(BUILTIN_EXPECTED_COUNTS.per_stratum);
    }
    for (const rule of NR_RULES) {
      expect(pack.questions.filter(q => q.nr_rule === rule || q.tags.includes(rule.toLowerCase())).length).toBeGreaterThanOrEqual(2);
    }
    expect(pack.questions.filter(q => q.tags.includes('simpsons-paradox')).length).toBeGreaterThanOrEqual(3);

    expect(checkDirectnessCorrectness()).toEqual({
      check: 'directness-correctness',
      failures: [],
      warnings: [],
    });
  });

  test('clean-room public hygiene: zero blocked fixture names, zero dollar strings, zero em/en dashes in README', () => {
    const blockedRe = new RegExp(['steph', 'anie'].join(''), 'i');
    const datasetRaw = readFileSync(DEFAULT_DATASET_PATH, 'utf8');
    const readmeRaw = readFileSync(join(ROOT, 'eval/suites/directness-correctness/README.md'), 'utf8');
    expect(blockedRe.test(datasetRaw)).toBe(false);
    expect(blockedRe.test(readmeRaw)).toBe(false);
    expect(/\$\s*\d/.test(datasetRaw)).toBe(false);
    expect(/\$\s*\d/.test(readmeRaw)).toBe(false);
    expect(/[\u2013\u2014]/.test(readmeRaw)).toBe(false);
  });
});

describe('joint directness and correctness planted-bug --selftest', () => {
  test('all 11 planted-bug and clean-baseline checks pass via API and CLI', () => {
    const res = runDirectnessCorrectnessSelftest();
    expect(res.ok).toBe(true);
    expect(res.failed).toBe(0);
    expect(res.passed).toBe(res.total);
    expect(res.total).toBeGreaterThanOrEqual(11);

    const cliOut = execFileSync('bun', ['--no-env-file', CLI, '--selftest'], { encoding: 'utf8' });
    const parsed = JSON.parse(cliOut);
    expect(parsed.ok).toBe(true);
    expect(parsed.failed).toBe(0);
  });

  test('synthetic adapter passes 100/100 and --baseline catches accuracy drops and latency spikes', () => {
    const { pack, digest } = loadDirectnessCorrectnessPack();
    const answers = runSyntheticAdapter(pack);
    const scorecard = scorePackRun(pack, answers, { packDigest: digest, mode: 'synthetic' });
    expect(scorecard.overall_passed).toBe(true);
    expect(scorecard.summary.correctness_passed).toBe(100);
    expect(scorecard.summary.directness_passed).toBe(100);
    expect(scorecard.summary.latency_passed).toBe(100);
    expect(scorecard.summary.joint_passed).toBe(100);

    // Regress one stratum's mean latency by >20% against a baseline and verify baseline_regression flags it
    const baselines = Object.fromEntries(
      scorecard.summary.by_stratum.map(s => [s.stratum, { rate: 1, n: s.total, mean_latency_ms: 10 }]),
    );
    const slowAnswers = answers.map(a => ({
      ...a,
      query_latency_ms: a.question_id.startsWith('DC-08') || a.question_id.startsWith('DC-09') || a.question_id === 'DC-100' ? 40 : 10,
    }));
    const regressed = scorePackRun(pack, slowAnswers, { packDigest: digest, mode: 'synthetic', baselines });
    expect(regressed.baseline_regression?.passed).toBe(false);
    expect(regressed.overall_passed).toBe(false);
  });
});

describe('private opt-in pack contract (--pack) and --redact-summary', () => {
  test('fail-closed validation rejects malformed packs, unknown citations, and invalid budgets', () => {
    expect(() => validatePack(null)).toThrow(DirectnessPackValidationError);
    expect(() => validatePack({ schema: 'bad', pack_id: 'ok', version: '1', visibility: 'private-opt-in', as_of_date: '2026-12-10', latency_budgets: { p50_ms: 500, p95_ms: 200, per_question_default_ms: 100 }, corpus: [], questions: [] })).toThrow(DirectnessPackValidationError);

    const badCitationPack: DirectnessCorrectnessPack = {
      schema: PACK_SCHEMA_VERSION,
      pack_id: 'private-bad-cite',
      version: '1.0.0',
      visibility: 'private-opt-in',
      as_of_date: '2026-12-10',
      brain_mode: 'bundled-corpus',
      latency_budgets: { p50_ms: 200, p95_ms: 500, per_question_default_ms: 1000 },
      corpus: [{ slug: 'notes/real-01', source: 'notes', type: 'note', title: 'Real', date: '2026-12-08', body: 'Fact X.' }],
      questions: [{
        id: 'P1',
        stratum: 'citations',
        tags: ['private-opt-in'],
        question: 'Cite fact X?',
        as_of_date: '2026-12-10',
        required_sources: ['notes'],
        expected_citations: [{ slug: 'notes/does-not-exist', source: 'notes', date: '2026-12-08' }],
        expected_facts: ['Fact X'],
        forbidden_substrings: ['Fact Y'],
        abstention_expected: false,
        directness_spec: { max_words: 20, max_chars: 140, answer_first_window_chars: 60, must_lead_with_any_of: ['Fact X'] },
        latency_budget_ms: 1000,
        gold_answer: 'Fact X [notes/does-not-exist @ 2026-12-08].',
        retrieval_queries: ['Real'],
      }],
    };
    expect(() => validatePack(badCitationPack)).toThrow(/unknown corpus slug/);
  });

  test('CLI scores a local private pack with --answers and --redact-summary without leaking private text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dc-private-pack-'));
    try {
      const sentinel = 'CONFIDENTIAL_TOKEN_7741';
      const privatePack: DirectnessCorrectnessPack = {
        schema: PACK_SCHEMA_VERSION,
        pack_id: 'local-operator-pack',
        version: '1.0.0',
        visibility: 'private-opt-in',
        as_of_date: '2026-12-10',
        brain_mode: 'bundled-corpus',
        latency_budgets: { p50_ms: 200, p95_ms: 500, per_question_default_ms: 1000 },
        corpus: [{ slug: 'notes/private-entry-01', source: 'notes', type: 'note', title: 'Private Entry', date: '2026-12-09', body: `Value is ${sentinel}.` }],
        questions: [{
          id: 'LOC-01',
          stratum: 'citations',
          tags: ['private-opt-in'],
          question: `Report ${sentinel} with citation.`,
          as_of_date: '2026-12-10',
          required_sources: ['notes'],
          expected_citations: [{ slug: 'notes/private-entry-01', source: 'notes', date: '2026-12-09', require_date: true }],
          expected_facts: [sentinel],
          forbidden_substrings: ['WRONG_TOKEN'],
          abstention_expected: false,
          directness_spec: { max_words: 25, max_chars: 180, answer_first_window_chars: 80, must_lead_with_any_of: [sentinel] },
          latency_budget_ms: 1000,
          gold_answer: `${sentinel} [notes/private-entry-01 @ 2026-12-09].`,
          retrieval_queries: ['Private Entry'],
        }],
      };
      const packPath = join(dir, 'pack.json');
      const ansPath = join(dir, 'answers.jsonl');
      const jsonOut = join(dir, 'scorecard.json');
      const mdOut = join(dir, 'scorecard.md');
      writeFileSync(packPath, JSON.stringify(privatePack, null, 2));
      writeFileSync(ansPath, JSON.stringify({ question_id: 'LOC-01', answer: `${sentinel} [notes/private-entry-01 @ 2026-12-09].`, query_latency_ms: 14 }) + '\n');

      const valOut = execFileSync('bun', ['--no-env-file', CLI, '--validate-pack', packPath], { encoding: 'utf8' });
      expect(JSON.parse(valOut).ok).toBe(true);

      execFileSync('bun', [
        '--no-env-file', CLI,
        '--mode', 'synthetic',
        '--pack', packPath,
        '--answers', ansPath,
        '--redact-summary',
        '--json-out', jsonOut,
        '--md-out', mdOut,
      ], { encoding: 'utf8' });

      const rawJson = readFileSync(jsonOut, 'utf8');
      const rawMd = readFileSync(mdOut, 'utf8');
      const card = JSON.parse(rawJson);
      expect(card.overall_passed).toBe(true);
      expect(card.redacted).toBe(true);
      expect(rawJson).not.toContain(sentinel);
      expect(rawJson).not.toContain('notes/private-entry-01');
      expect(rawMd).not.toContain(sentinel);
      expect(rawMd).not.toContain('notes/private-entry-01');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('nightly runner wiring and failure-cause classification', () => {
  test('devset-v2 includes keyless directness-correctness and outcomes classify deterministically', () => {
    const devset = loadDevSet();
    const suite = devset.suites.find(s => s.id === 'directness-correctness');
    expect(suite).toBeDefined();
    expect(suite!.kind).toBe('smoke');
    expect(suite!.scoring).toBe('deterministic');
    expect(SUITE_FACTS['directness-correctness']).toEqual({ condition: 'forced', visibility: 'synthetic', agent_loop: false });

    const run: SuiteRun = { suite: suite!, digest: 'd', items: suite!.items, readers: [null], k: 1 };
    const ctx = { night: '2026-12-15', ref: 'master', sha: 'a'.repeat(40) };
    const fakeScorecard = {
      overall_passed: false,
      summary: {
        latency: { p50_ms: 60, p95_ms: 210, p50_budget_ok: true, p95_budget_ok: true },
        by_stratum: STRATA.map(st => ({
          stratum: st,
          total: 20,
          correctness_passed: st === 'freshness' ? 19 : 20,
          directness_passed: 20,
          latency_passed: 20,
          joint_passed: st === 'freshness' ? 19 : 20,
          correctness_rate: st === 'freshness' ? 0.95 : 1,
          directness_rate: 1,
          latency_pass_rate: 1,
          joint_rate: st === 'freshness' ? 0.95 : 1,
          p50_ms: 50,
          p95_ms: 120,
        })),
      },
      per_question: [{ stratum: 'freshness', joint_pass: false, failure_codes: ['stale_fact_asserted'] }],
    };
    const rows = directnessCorrectnessRows(run, ctx, fakeScorecard, { ok: true, total: 11, passed: 11, failed: 0 });
    expect(rows.length).toBe(6);
    const freshRow = rows.find(r => r.item === 'freshness')!;
    expect(freshRow.pass).toBe(false);
    expect(freshRow.operation).toEqual({ step: 'freshness', error: 'stale_fact_asserted' });
    const classified = classify(nightlyFailure(freshRow, 'nightly-directness', []));
    expect(classified.cause).toBe('operations');
    expect(classified.rule_id).toBe('operations.freshness');
  });
});

describe('real local gbrain offline release-check (fresh and upgrade paths)', () => {
  test('passes end-to-end on real pinned gbrain across fresh install and upgrade waves', async () => {
    const { pack } = loadDirectnessCorrectnessPack();
    // Representative 6-question stratified slice spanning all 5 strata + Simpson paradox + base->upgrade supersession
    const pickIds = new Set(['DC-001', 'DC-004', 'DC-021', 'DC-045', 'DC-061', 'DC-081']);
    const subsetQuestions = pack.questions.filter(q => pickIds.has(q.id));
    const neededSlugs = new Set<string>([
      'notes/nr04-gap-marcus-old', // base-wave doc superseded by upgrade-wave notes/nr04-gap-cleared
      ...subsetQuestions.flatMap(q => q.extract_spec?.required_retrieved_slugs ?? []),
      ...subsetQuestions.flatMap(q => q.expected_citations.map(c => c.slug)),
    ]);
    const miniPack: DirectnessCorrectnessPack = {
      ...pack,
      pack_id: 'directness-correctness-mini-ci',
      corpus: pack.corpus.filter(d => neededSlugs.has(d.slug)),
      questions: subsetQuestions,
    };

    const freshRes = await runGbrainReleaseCheck({
      gbrainBin: PINNED_GBRAIN,
      installPath: 'fresh',
      pack: miniPack,
    });
    const freshCard = scorePackRun(miniPack, freshRes.answers, {
      packDigest: 'f'.repeat(64),
      mode: 'release-check',
      installPath: 'fresh',
      gbrainVersion: freshRes.gbrainVersion,
    });
    expect(freshCard.overall_passed).toBe(true);
    expect(freshCard.summary.joint_passed).toBe(6);
    expect(formatScorecardMarkdown(freshCard)).toContain('Verdict:** PASS');

    const upgradeRes = await runGbrainReleaseCheck({
      gbrainBin: PINNED_GBRAIN,
      fromGbrainBin: PINNED_GBRAIN,
      installPath: 'upgrade',
      pack: miniPack,
    });
    const upgradeCard = scorePackRun(miniPack, upgradeRes.answers, {
      packDigest: 'f'.repeat(64),
      mode: 'release-check',
      installPath: 'upgrade',
      gbrainVersion: upgradeRes.gbrainVersion,
    });
    expect(upgradeCard.overall_passed).toBe(true);
    expect(upgradeCard.summary.joint_passed).toBe(6);
  }, 90_000);

  test('upgrade succeeds on a custom pack without NR01 Morning Design Review', async () => {
    const customPack: DirectnessCorrectnessPack = {
      schema: PACK_SCHEMA_VERSION,
      pack_id: 'custom-upgrade-pack',
      version: '1.0.0',
      visibility: 'private-opt-in',
      as_of_date: '2026-12-10',
      brain_mode: 'bundled-corpus',
      latency_budgets: { p50_ms: 400, p95_ms: 1500, per_question_default_ms: 2500 },
      corpus: [
        {
          slug: 'notes/custom-base',
          source: 'notes',
          type: 'note',
          title: 'Zephyr Custom Rollout Baseline',
          date: '2026-12-01',
          wave: 'base',
          status: 'active',
          body: 'Zephyr Custom Rollout Baseline value is 42 widgets.',
        },
      ],
      questions: [
        {
          id: 'CU-1',
          stratum: 'citations',
          tags: ['citations'],
          question: 'What is the Zephyr Custom Rollout Baseline value?',
          as_of_date: '2026-12-10',
          required_sources: ['notes'],
          expected_citations: [{ slug: 'notes/custom-base', source: 'notes', date: '2026-12-01' }],
          expected_facts: ['42 widgets'],
          forbidden_substrings: ['99 widgets'],
          abstention_expected: false,
          directness_spec: { max_words: 30, max_chars: 200, answer_first_window_chars: 80, must_lead_with_any_of: ['42 widgets'] },
          latency_budget_ms: 2500,
          gold_answer: '42 widgets [notes/custom-base @ 2026-12-01].',
          retrieval_queries: ['Zephyr Custom Rollout Baseline'],
          extract_spec: {
            required_retrieved_slugs: ['notes/custom-base'],
            required_evidence_snippets: [{ slug: 'notes/custom-base', snippet: '42 widgets' }],
          },
        },
      ],
    };
    const res = await runGbrainReleaseCheck({
      gbrainBin: PINNED_GBRAIN,
      fromGbrainBin: PINNED_GBRAIN,
      installPath: 'upgrade',
      pack: customPack,
    });
    expect(res.answers.length).toBe(1);
    const card = scorePackRun(customPack, res.answers, { packDigest: 'a'.repeat(64), mode: 'release-check', installPath: 'upgrade' });
    expect(card.overall_passed).toBe(true);
  }, 60_000);

  test('existing-brain mode isolates .gbrain/.env and provider_base_urls, uses --access read-only, and refuses remote DBs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-existing-iso-'));
    let loopbackHits = 0;
    const srv = createServer((_req, res) => {
      loopbackHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address() as { port: number };
    try {
      // Seed a local PGLite brain via fresh workDir first
      const seedPack: DirectnessCorrectnessPack = {
        schema: PACK_SCHEMA_VERSION,
        pack_id: 'existing-seed-pack',
        version: '1.0.0',
        visibility: 'private-opt-in',
        as_of_date: '2026-12-10',
        brain_mode: 'bundled-corpus',
        latency_budgets: { p50_ms: 400, p95_ms: 1500, per_question_default_ms: 2500 },
        corpus: [
          {
            slug: 'notes/iso-page',
            source: 'notes',
            type: 'note',
            title: 'Orchid Hermetic Probe',
            date: '2026-12-08',
            status: 'active',
            body: 'Orchid Hermetic Probe target value is 777 units.',
          },
        ],
        questions: [
          {
            id: 'ISO-1',
            stratum: 'citations',
            tags: ['citations'],
            question: 'What is the Orchid Hermetic Probe value?',
            as_of_date: '2026-12-10',
            required_sources: ['notes'],
            expected_citations: [{ slug: 'notes/iso-page', source: 'notes', date: '2026-12-08' }],
            expected_facts: ['777 units'],
            forbidden_substrings: [],
            abstention_expected: false,
            directness_spec: { max_words: 30, max_chars: 200, answer_first_window_chars: 80, must_lead_with_any_of: ['777 units'] },
            latency_budget_ms: 2500,
            gold_answer: '777 units [notes/iso-page @ 2026-12-08].',
            retrieval_queries: ['Orchid Hermetic Probe'],
            extract_spec: {
              required_retrieved_slugs: ['notes/iso-page'],
              required_evidence_snippets: [{ slug: 'notes/iso-page', snippet: '777 units' }],
            },
          },
        ],
      };
      const seedWork = join(tmp, 'seed-work');
      await runGbrainReleaseCheck({ gbrainBin: PINNED_GBRAIN, installPath: 'fresh', pack: seedPack, workDir: seedWork });

      // Inject operator .env and provider_base_urls pointing to loopback server into existingBrainHome
      const existingHome = join(seedWork, 'gbrain-home');
      const cfgPath = join(existingHome, '.gbrain', 'config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      cfg.provider_base_urls = {
        openai: `http://127.0.0.1:${addr.port}/v1`,
        ollama: `http://127.0.0.1:${addr.port}`,
      };
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      const syntheticToken = ['test', 'synthetic', 'provider', 'token'].join('_');
      writeFileSync(join(existingHome, '.gbrain', '.env'), `OPENAI_API_KEY=${syntheticToken}\n`);

      const existingPack: DirectnessCorrectnessPack = { ...seedPack, brain_mode: 'existing-brain', corpus: [] };
      const existingRes = await runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: existingHome,
        pack: existingPack,
      });
      expect(existingRes.answers[0]!.answer).toContain('777 units');
      expect(loopbackHits).toBe(0);

      // Missing --existing-brain-home fails closed
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        pack: existingPack,
      })).rejects.toThrow(/--existing-brain-home/);

      // Remote/Postgres config fails closed in keyless existing mode
      const remoteHome = join(tmp, 'remote-home');
      mkdirSync(join(remoteHome, '.gbrain'), { recursive: true });
      writeFileSync(join(remoteHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgres://example.invalid/db' }));
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: remoteHome,
        pack: existingPack,
      })).rejects.toThrow(/local PGLite/i);
    } finally {
      srv.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);

  test('KeylessGbrainMcpSession passes --access read-only and terminates child on initialize error', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-mcp-stub-'));
    try {
      const pidFile = join(tmp, 'child.pid');
      const argsFile = join(tmp, 'child.args.json');
      const stubBin = join(tmp, 'stub-gbrain.ts');
      writeFileSync(stubBin, `
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('gbrain 0.0.0-stub'); process.exit(0); }
if (args[0] === 'init' || args[0] === 'import' || args[0] === 'doctor') { console.log('{}'); process.exit(0); }
if (args[0] === 'serve') {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'forced init failure' } }) + '\\n');
      }
    }
  });
  setInterval(() => {}, 10_000);
}
`);
      const { pack } = loadDirectnessCorrectnessPack();
      const miniPack: DirectnessCorrectnessPack = {
        ...pack,
        pack_id: 'stub-init-fail',
        corpus: [pack.corpus[0]!],
        questions: [pack.questions[0]!],
      };
      await expect(runGbrainReleaseCheck({
        gbrainBin: stubBin,
        installPath: 'fresh',
        pack: miniPack,
      })).rejects.toThrow(/MCP error -32000/);

      const recordedArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
      expect(recordedArgs).toContain('--access');
      expect(recordedArgs).toContain('read-only');

      const childPid = Number(readFileSync(pidFile, 'utf8').trim());
      let alive = true;
      try { process.kill(childPid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('hardening and negative-path contracts (Pass 1 review regressions)', () => {
  test('rejects path-traversal slugs in validatePack and exportCorpusToDir without writing outside outDir', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-trav-'));
    try {
      const { pack } = loadDirectnessCorrectnessPack();
      const badPack = structuredClone(pack);
      badPack.corpus[0]!.slug = 'notes/../../escape';
      delete badPack.digest;
      expect(() => validatePack(badPack, { enforceBuiltinCounts: false })).toThrow(DirectnessPackValidationError);

      const outDir = join(tmp, 'export-root');
      expect(() => exportCorpusToDir([{
        slug: 'notes/../../escape',
        source: 'notes',
        type: 'note',
        title: 'T',
        date: '2026-12-09',
        body: 'B',
      }], outDir)).toThrow();
      expect(existsSync(join(tmp, 'escape.md'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('validatePack rejects malformed optional nested fields, invalid regexes, and non-string digest', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const base = structuredClone(pack);
    base.visibility = 'private-opt-in';
    base.questions = [structuredClone(pack.questions[0]!)];
    delete base.digest;

    const badPatches: Array<Record<string, unknown>> = [
      { split_denominator_spec: {} },
      { expected_any_of: ['not-nested'] },
      { required_source_facts: [{ source: 'notes' }] },
      { extract_spec: {} },
      { forbidden_substrings: ['/[unterminated/'] },
    ];
    for (const patch of badPatches) {
      const mutated = structuredClone(base);
      Object.assign(mutated.questions[0]!, patch);
      expect(() => validatePack(mutated, { enforceBuiltinCounts: false })).toThrow(DirectnessPackValidationError);
    }
    const nonStringDigest = { ...structuredClone(base), digest: 123 };
    expect(() => validatePack(nonStringDigest, { enforceBuiltinCounts: false })).toThrow(DirectnessPackValidationError);
  });

  test('scorer normalizes newlines and en-dashes, catches 19 percent overall, and handles existing-brain multi-source packs', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const corpusBySlug = new Map(pack.corpus.map(d => [d.slug.toLowerCase(), d]));
    const dc002 = pack.questions.find(q => q.id === 'DC-002')!;
    const dc004 = pack.questions.find(q => q.id === 'DC-004')!;
    const dc044 = pack.questions.find(q => q.id === 'DC-044')!;

    // Newline-split forbidden phrase must NOT bypass forbidden_substrings
    const bypass = scoreAnswer(dc044, {
      question_id: 'DC-044',
      answer: dc044.gold_answer.replace('.', ', going\ncold.'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(bypass.correctness_pass).toBe(false);

    // En-dash and multiline variants of expected facts must still pass
    const enDash = scoreAnswer(dc002, {
      question_id: 'DC-002',
      answer: dc002.gold_answer.replace('18-person', '18\u2013person'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(enDash.correctness_pass).toBe(true);

    // DC-004 pooled words regex without literal 19% or 19/100
    const pooledWords = scoreAnswer(dc004, {
      question_id: 'DC-004',
      answer: 'Individual meeting notes: 9/10 linked; org imports: 10/90 linked; 19 percent overall; 2 daily summaries excluded [notes/simpson-individual-notes @ 2026-12-08] [docs/simpson-org-imports @ 2026-12-08] [notes/simpson-daily-summaries @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(pooledWords.correctness_pass).toBe(false);
    expect(pooledWords.failure_codes).toContain('simpsons_pooled_denominator');

    // Existing-brain multi-source pack with corpus: [] must pass its gold_answer
    const existingMsPack: DirectnessCorrectnessPack = {
      schema: PACK_SCHEMA_VERSION,
      pack_id: 'existing-ms-pack',
      version: '1.0.0',
      visibility: 'private-opt-in',
      as_of_date: '2026-12-10',
      brain_mode: 'existing-brain',
      latency_budgets: { p50_ms: 400, p95_ms: 1500, per_question_default_ms: 2500 },
      corpus: [],
      questions: [
        {
          id: 'EX-MS-1',
          stratum: 'multi_source_synthesis',
          tags: ['multi-source'],
          question: 'Combine calendar and email status for Project Spruce.',
          as_of_date: '2026-12-10',
          required_sources: ['calendar', 'email'],
          expected_citations: [
            { slug: 'calendar/spruce-sync', source: 'calendar', date: '2026-12-08' },
            { slug: 'email/spruce-signoff', source: 'email', date: '2026-12-09' },
          ],
          expected_facts: ['approved', '2026-12-09'],
          forbidden_substrings: [],
          abstention_expected: false,
          directness_spec: { max_words: 35, max_chars: 240, answer_first_window_chars: 100, must_lead_with_any_of: ['Approved'] },
          latency_budget_ms: 2500,
          gold_answer: 'Approved on 2026-12-09 after the calendar review [calendar/spruce-sync @ 2026-12-08] [email/spruce-signoff @ 2026-12-09].',
          retrieval_queries: ['Project Spruce'],
        },
      ],
    };
    const msCard = scorePackRun(existingMsPack, [
      { question_id: 'EX-MS-1', answer: existingMsPack.questions[0]!.gold_answer, query_latency_ms: 12 },
    ], { packDigest: 'a'.repeat(64), mode: 'release-check', installPath: 'existing' });
    expect(msCard.overall_passed).toBe(true);
    expect(msCard.per_question[0]!.correctness.missing_source_evidence).toEqual([]);
  });

  test('composeGroundedAnswer fails when a superseded slug outranks the active slug or a future doc leaks', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const corpusBySlug = new Map(pack.corpus.map(d => [d.slug.toLowerCase(), d]));
    const dc047 = pack.questions.find(q => q.id === 'DC-047')!;
    const oldDoc = corpusBySlug.get('docs/fr-api-limit-old')!;
    const newDoc = corpusBySlug.get('email/fr-api-limit-new')!;

    const outranked = composeGroundedAnswer(dc047, [
      { rank: 1, slug: oldDoc.slug, title: oldDoc.title, score: 0.99, supersededBy: newDoc.slug, chunkText: oldDoc.body },
      { rank: 2, slug: newDoc.slug, title: newDoc.title, score: 0.01, supersededBy: null, chunkText: newDoc.body },
    ], corpusBySlug);
    expect(outranked.grounded).toBe(false);
    expect(outranked.answer).toContain('120 rpm');

    // No extract_spec branches
    const noSpecQ = { ...dc047, extract_spec: undefined };
    expect(composeGroundedAnswer(noSpecQ, [], corpusBySlug).grounded).toBe(false);
    expect(composeGroundedAnswer(noSpecQ, [{ rank: 1, slug: newDoc.slug, title: newDoc.title, score: 1, supersededBy: null, chunkText: newDoc.body }], corpusBySlug).grounded).toBe(true);
  });

  test('redactScorecard hides private tags and release_check_meta paths; scorePackRun handles empty baselines and duplicate IDs', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const miniPack: DirectnessCorrectnessPack = {
      ...pack,
      pack_id: 'private-redact-test',
      visibility: 'private-opt-in',
      questions: [{ ...pack.questions[0]!, tags: ['nr-01', 'SECRET_CLIENT_TAG'] }],
    };
    const failingCard = scorePackRun(miniPack, [
      { question_id: miniPack.questions[0]!.id, answer: 'Wrong answer mentioning filler and missing facts.', query_latency_ms: 50 },
    ], {
      packDigest: 'b'.repeat(64),
      mode: 'release-check',
      installPath: 'fresh',
      redactSummary: true,
      baselines: {},
      releaseCheckMeta: { gbrain_bin: '/Users/operator/private/gbrain', from_gbrain_bin: '/Users/operator/old/gbrain', keyless_isolation: true },
    });
    const serialized = JSON.stringify(failingCard);
    expect(serialized).not.toContain('SECRET_CLIENT_TAG');
    expect(serialized).not.toContain('/Users/operator');
    expect(failingCard.per_question[0]!.tags).toEqual(['nr-01']);

    // Unrounded baseline parity: 120.0025 ms observed vs 100 ms baseline (>20% threshold)
    const twoQPack: DirectnessCorrectnessPack = {
      ...pack,
      pack_id: 'baseline-parity',
      questions: [pack.questions[0]!, pack.questions[1]!],
    };
    const parityCard = scorePackRun(twoQPack, [
      { question_id: twoQPack.questions[0]!.id, answer: twoQPack.questions[0]!.gold_answer, query_latency_ms: 120.01 },
      { question_id: twoQPack.questions[1]!.id, answer: twoQPack.questions[1]!.gold_answer, query_latency_ms: 120.0 },
    ], {
      packDigest: 'c'.repeat(64),
      mode: 'synthetic',
      baselines: { multi_source_synthesis: { rate: 1, n: 2, mean_latency_ms: 100 } },
    });
    expect(parityCard.slice_matrix.passed).toBe(parityCard.baseline_regression!.passed);

    // Duplicate candidate answer throws
    expect(() => scorePackRun(miniPack, [
      { question_id: miniPack.questions[0]!.id, answer: miniPack.questions[0]!.gold_answer, query_latency_ms: 10 },
      { question_id: miniPack.questions[0]!.id, answer: miniPack.questions[0]!.gold_answer, query_latency_ms: 10 },
    ], { packDigest: 'b'.repeat(64), mode: 'synthetic' })).toThrow(/Duplicate candidate answer/);
  });

  test('loadAnswersFile parses pretty JSON and JSONL and rejects missing latency; CLI rejects missing flag values; validate-data fails on tampered path', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-cli-ans-'));
    try {
      const prettyPath = join(tmp, 'pretty.json');
      writeFileSync(prettyPath, JSON.stringify({ answers: [{ question_id: 'DC-001', answer: 'ok', query_latency_ms: 12 }] }, null, 2));
      expect(loadAnswersFile(prettyPath)).toHaveLength(1);

      const jsonlPath = join(tmp, 'lines.jsonl');
      writeFileSync(jsonlPath, '{"question_id":"DC-001","answer":"a","query_latency_ms":5}\n{"question_id":"DC-002","answer":"b","query_latency_ms":8}\n');
      expect(loadAnswersFile(jsonlPath)).toHaveLength(2);

      const missingLatPath = join(tmp, 'missing-lat.json');
      writeFileSync(missingLatPath, JSON.stringify([{ question_id: 'DC-001', answer: 'a' }]));
      expect(() => loadAnswersFile(missingLatPath)).toThrow(/query_latency_ms/);

      // CLI flag validation fails closed
      expect(() => execFileSync('bun', ['--no-env-file', CLI, '--validate-pack'], { stdio: 'pipe' })).toThrow();
      expect(() => execFileSync('bun', ['--no-env-file', CLI, '--pack', '--mode', 'synthetic'], { stdio: 'pipe' })).toThrow();
      expect(() => execFileSync('bun', ['--no-env-file', CLI, '--unknown-flag'], { stdio: 'pipe' })).toThrow();

      // checkDirectnessCorrectness fails on tampered dataset
      const tamperedPath = join(tmp, 'tampered.json');
      writeFileSync(tamperedPath, '{"broken":true}');
      expect(checkDirectnessCorrectness(tamperedPath).failures.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('directnessCorrectnessAdapter recovers from corrupt cached selftest.json', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-nightly-recover-'));
    try {
      const suiteDir = join(tmp, 'suites', 'directness-correctness');
      mkdirSync(suiteDir, { recursive: true });
      // Write a truncated corrupt selftest.json and valid pre-seeded scorecard.json
      writeFileSync(join(suiteDir, 'selftest.json'), '{"ok": tru');
      writeFileSync(join(suiteDir, 'scorecard.json'), JSON.stringify({
        overall_passed: true,
        summary: {
          total_questions: 100,
          joint_passed: 100,
          latency: { p50_ms: 40, p95_ms: 100, p50_budget_ok: true, p95_budget_ok: true },
          by_stratum: STRATA.map(s => ({ stratum: s, total: 20, correctness_passed: 20, directness_passed: 20, latency_passed: 20, joint_passed: 20, correctness_rate: 1, directness_rate: 1, latency_pass_rate: 1, joint_rate: 1, p50_ms: 40, p95_ms: 100 })),
        },
        per_question: [],
      }));
      const devset = loadDevSet();
      const suite = devset.suites.find(s => s.id === 'directness-correctness')!;
      const run: SuiteRun = {
        suite,
        digest: 'd',
        items: suite.items,
        readers: [null],
        k: 1,
      };
      const res = await directnessCorrectnessAdapter(run, {
        dir: tmp,
        night: '2026-12-15',
        overlayRoot: PINNED_GBRAIN,
        signal: new AbortController().signal,
      } as any);
      expect(res.status).toBe('ran');
      expect(res.rows.length).toBe(6);
      expect(res.rows.every(r => r.pass)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

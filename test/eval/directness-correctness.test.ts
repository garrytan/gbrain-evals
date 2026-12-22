/**
 * Tests for the portable 100-question Directness & Correctness synthetic
 * benchmark, fail-closed private opt-in pack contract, nightly integration,
 * and offline real-gbrain fresh/upgrade release check (GST-6987).
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import {
  assertCleanRetrievalRequest,
  buildGoldInjectionGuards,
  buildHermeticMcpEnv,
  buildKeywordControlFixture,
  composeAnswerFromRetrievedHits,
  computeKeywordControlFixtureDigest,
  createInMemoryKeywordStub,
  exportKeywordControlSourceDocs,
  extractRowSlug,
  formatKeywordControlMarkdown,
  GoldInjectionViolationError,
  KEYWORD_CONTROL_SCHEMA_VERSION,
  KeywordControlMcpSession,
  openLiveGbrainKeywordRetriever,
  parseCliJsonSearchRows,
  runKeywordControlSelftest,
  runKeywordControlSuite,
  validateKeywordControlFixture,
} from '../../eval/suites/directness-correctness/keyword-control.ts';
import { formatScorecardMarkdown, scoreAnswer, scorePackRun } from '../../eval/suites/directness-correctness/scorer.ts';
import { runDirectnessCorrectnessSelftest } from '../../eval/suites/directness-correctness/selftest.ts';
import {
  NR_RULES,
  PACK_SCHEMA_VERSION,
  STRATA,
  type DirectnessCorrectnessPack,
} from '../../eval/suites/directness-correctness/types.ts';
import { warnOnDashes } from '../support/wording.ts';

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

  test('clean-room public hygiene: zero dollar strings; em/en dashes in README warn', () => {
    const datasetRaw = readFileSync(DEFAULT_DATASET_PATH, 'utf8');
    const readmeRaw = readFileSync(join(ROOT, 'eval/suites/directness-correctness/README.md'), 'utf8');
    expect(/\$\s*\d/.test(datasetRaw)).toBe(false);
    expect(/\$\s*\d/.test(readmeRaw)).toBe(false);
    warnOnDashes('eval/suites/directness-correctness/README.md', readmeRaw, /[\u2013\u2014]/);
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
      expect(rawJson).not.toContain('local-operator-pack');
      expect(rawJson).not.toContain('LOC-01');
      expect(rawMd).not.toContain(sentinel);
      expect(rawMd).not.toContain('notes/private-entry-01');
      expect(rawMd).not.toContain('local-operator-pack');
      expect(rawMd).not.toContain('LOC-01');
      expect(card.pack_id).toBe('redacted-pack');
      expect(card.pack_version).toBe('redacted');
      expect(card.slice_matrix.label).toBe('redacted-pack@answers-file');
      expect(card.per_question[0].question_id).toBe('Q-001');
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
  // With this few questions the p95 is the slowest one, and its time depends on what else the machine is running.
  // The real budgets are for the full pack. Here the limit only catches a hang.
  const hangOnly = { p50_ms: 20_000, p95_ms: 20_000, per_question_default_ms: 20_000 };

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
      latency_budgets: hangOnly,
      questions: subsetQuestions.map(q => ({ ...q, latency_budget_ms: hangOnly.per_question_default_ms })),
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
  }, 180_000);

  test('upgrade succeeds on a custom pack without NR01 Morning Design Review', async () => {
    const customPack: DirectnessCorrectnessPack = {
      schema: PACK_SCHEMA_VERSION,
      pack_id: 'custom-upgrade-pack',
      version: '1.0.0',
      visibility: 'private-opt-in',
      as_of_date: '2026-12-10',
      brain_mode: 'bundled-corpus',
      latency_budgets: hangOnly,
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
          latency_budget_ms: hangOnly.per_question_default_ms,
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
  }, 180_000);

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
      // Pre-create unowned sibling directories inside --work-dir to prove B4 isolation never touches them
      mkdirSync(join(seedWork, 'home'), { recursive: true });
      mkdirSync(join(seedWork, 'tmp'), { recursive: true });
      writeFileSync(join(seedWork, 'home', 'sentinel.txt'), 'keep-me', 'utf8');
      writeFileSync(join(seedWork, 'tmp', 'sentinel.txt'), 'keep-me-too', 'utf8');

      await runGbrainReleaseCheck({ gbrainBin: PINNED_GBRAIN, installPath: 'fresh', pack: seedPack, workDir: seedWork });
      expect(readFileSync(join(seedWork, 'home', 'sentinel.txt'), 'utf8')).toBe('keep-me');
      expect(readFileSync(join(seedWork, 'tmp', 'sentinel.txt'), 'utf8')).toBe('keep-me-too');

      // Inject operator .env and provider_base_urls pointing to loopback server into existingBrainHome
      const existingHome = join(seedWork, 'dc-release-check-run', 'gbrain-home');
      const cfgPath = join(existingHome, '.gbrain', 'config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      cfg.provider_base_urls = {
        openai: `http://127.0.0.1:${addr.port}/v1`,
        ollama: `http://127.0.0.1:${addr.port}`,
      };
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      const syntheticToken = ['test', 'synthetic', 'provider', 'token'].join('_');
      writeFileSync(join(existingHome, '.gbrain', '.env'), `OPENAI_API_KEY=${syntheticToken}\n`);

      // Hash every file inside live brain.pglite BEFORE existing-brain run to prove B1 zero in-place mutation
      const hashTree = (dir: string): Record<string, string> => {
        const out: Record<string, string> = {};
        const walk = (d: string, rel: string) => {
          for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const p = join(d, e.name);
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(p, r);
            else if (e.isFile()) out[r] = createHash('sha256').update(readFileSync(p)).digest('hex');
          }
        };
        walk(dir, '');
        return out;
      };
      const liveDbPath = join(existingHome, '.gbrain', 'brain.pglite');
      const beforeHashes = hashTree(liveDbPath);

      const existingPack: DirectnessCorrectnessPack = { ...seedPack, brain_mode: 'existing-brain', corpus: [] };
      const existingRes = await runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: existingHome,
        pack: existingPack,
      });
      expect(existingRes.answers[0]!.answer).toContain('777 units');
      expect(loopbackHits).toBe(0);
      expect(hashTree(liveDbPath)).toEqual(beforeHashes);

      // Overlapping --work-dir pointing at parent of --existing-brain-home fails closed WITHOUT deleting source DB
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: existingHome,
        workDir: seedWork,
        pack: existingPack,
      })).rejects.toThrow(/overlaps/i);
      expect(hashTree(liveDbPath)).toEqual(beforeHashes);

      // Dot-prefixed child directory (..gbrain-home) inside scratch dir must also be rejected as overlapping
      const dotWork = join(tmp, 'dot-work');
      const dotHome = join(dotWork, 'dc-release-check-run', '..gbrain-home');
      mkdirSync(join(dotHome, '.gbrain', 'brain.pglite'), { recursive: true });
      writeFileSync(join(dotHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
      writeFileSync(join(dotHome, '.gbrain', 'brain.pglite', 'sentinel.dat'), 'keep-dot', 'utf8');
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: dotHome,
        workDir: dotWork,
        pack: existingPack,
      })).rejects.toThrow(/overlaps/i);
      expect(readFileSync(join(dotHome, '.gbrain', 'brain.pglite', 'sentinel.dat'), 'utf8')).toBe('keep-dot');

      // Active PGLite lock fails closed before copying
      mkdirSync(join(liveDbPath, '.gbrain-lock'), { recursive: true });
      try {
        await expect(runGbrainReleaseCheck({
          gbrainBin: PINNED_GBRAIN,
          installPath: 'existing',
          existingBrainHome: existingHome,
          pack: existingPack,
        })).rejects.toThrow(/active lock/i);
      } finally {
        rmSync(join(liveDbPath, '.gbrain-lock'), { recursive: true, force: true });
      }

      // Missing --existing-brain-home fails closed
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        pack: existingPack,
      })).rejects.toThrow(/--existing-brain-home/);

      // Remote/Postgres and remote_mcp configs fail closed in keyless existing mode
      const remoteHome = join(tmp, 'remote-home');
      mkdirSync(join(remoteHome, '.gbrain'), { recursive: true });
      writeFileSync(join(remoteHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgres://example.invalid/db' }));
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: remoteHome,
        pack: existingPack,
      })).rejects.toThrow(/local PGLite/i);

      const remoteMcpHome = join(tmp, 'remote-mcp-home');
      mkdirSync(join(remoteMcpHome, '.gbrain', 'brain.pglite'), { recursive: true });
      writeFileSync(join(remoteMcpHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', remote_mcp: { mcp_url: 'https://remote.example.invalid/mcp' } }));
      await expect(runGbrainReleaseCheck({
        gbrainBin: PINNED_GBRAIN,
        installPath: 'existing',
        existingBrainHome: remoteMcpHome,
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

    // Existing-brain answers without retrieved_slugs must still reject fabricated citations
    const fabCard = scorePackRun(existingMsPack, [
      { question_id: 'EX-MS-1', answer: `${existingMsPack.questions[0]!.gold_answer} [notes/invented-record @ 2026-12-09]`, query_latency_ms: 12 },
    ], { packDigest: 'a'.repeat(64), mode: 'answers-file', installPath: 'existing' });
    expect(fabCard.overall_passed).toBe(false);
    expect(fabCard.per_question[0]!.correctness.citations_ok).toBe(false);
    expect(fabCard.per_question[0]!.correctness.fabricated_citations.length).toBeGreaterThan(0);

    // DC-035 must fail when only m=24 is corrupted while ef_construction=128 stays intact
    const dc035 = pack.questions.find(q => q.id === 'DC-035')!;
    const badM = scoreAnswer(dc035, {
      question_id: 'DC-035',
      answer: dc035.gold_answer.replace('m=24', 'm=999'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(badM.correctness_pass).toBe(false);
    expect(badM.correctness.missing_expected_facts).toContain('m=24');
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

    // DC-060 future-doc leak guard (with and without extract_spec, and via effectiveDate without corpus)
    const dc060 = pack.questions.find(q => q.id === 'DC-060')!;
    const futureDoc = corpusBySlug.get('docs/fr-cutoff-future')!;
    const leakedWithSpec = composeGroundedAnswer(dc060, [
      { rank: 1, slug: futureDoc.slug, title: futureDoc.title, score: 1, supersededBy: null, chunkText: futureDoc.body },
    ], corpusBySlug);
    expect(leakedWithSpec.grounded).toBe(false);
    expect(leakedWithSpec.missingSnippets.some(s => s.startsWith('future_leak:'))).toBe(true);

    const dc060NoSpec = { ...dc060, extract_spec: undefined };
    const leakedNoSpec = composeGroundedAnswer(dc060NoSpec, [
      { rank: 1, slug: futureDoc.slug, title: futureDoc.title, score: 1, supersededBy: null, chunkText: futureDoc.body },
    ], corpusBySlug);
    expect(leakedNoSpec.grounded).toBe(false);
    expect(leakedNoSpec.missingSnippets.some(s => s.startsWith('future_leak:'))).toBe(true);

    const leakedViaEffectiveDate = composeGroundedAnswer(dc060NoSpec, [
      { rank: 1, slug: 'docs/opaque-slug-name', title: 'Draft', score: 1, supersededBy: null, chunkText: 'Post-cutoff text', effectiveDate: '2026-12-20' },
    ]);
    expect(leakedViaEffectiveDate.grounded).toBe(false);
    expect(leakedViaEffectiveDate.missingSnippets).toContain('future_leak:docs/opaque-slug-name');

    // No extract_spec branch emits dated citation when corpus/effectiveDate has a date
    const noSpecQ = { ...dc047, extract_spec: undefined };
    expect(composeGroundedAnswer(noSpecQ, [], corpusBySlug).grounded).toBe(false);
    const noSpecComposed = composeGroundedAnswer(noSpecQ, [
      { rank: 1, slug: newDoc.slug, title: newDoc.title, score: 1, supersededBy: null, chunkText: newDoc.body },
    ], corpusBySlug);
    expect(noSpecComposed.grounded).toBe(true);
    expect(noSpecComposed.answer).toContain(`[${newDoc.slug} @ ${newDoc.date}]`);
  });

  test('redactScorecard hides private tags and release_check_meta paths; scorePackRun rejects empty baselines and duplicate IDs', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const miniPack: DirectnessCorrectnessPack = {
      ...pack,
      pack_id: 'private-redact-test',
      visibility: 'private-opt-in',
      questions: [{ ...pack.questions[0]!, tags: ['nr-01', 'SECRET_CLIENT_TAG'] }],
    };
    expect(() => scorePackRun(miniPack, [
      { question_id: miniPack.questions[0]!.id, answer: miniPack.questions[0]!.gold_answer, query_latency_ms: 10 },
    ], {
      packDigest: 'b'.repeat(64),
      mode: 'synthetic',
      baselines: {},
    })).toThrow(/baselines/i);

    const failingCard = scorePackRun(miniPack, [
      { question_id: miniPack.questions[0]!.id, answer: 'Wrong answer mentioning filler and missing facts.', query_latency_ms: 50 },
    ], {
      packDigest: 'b'.repeat(64),
      mode: 'release-check',
      installPath: 'fresh',
      redactSummary: true,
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

  test('B2 explicit fact tokens catch wrong values on DC-006/DC-007 and accept concise phrasing on DC-020', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const corpusBySlug = new Map(pack.corpus.map(d => [d.slug.toLowerCase(), d]));
    const dc006 = pack.questions.find(q => q.id === 'DC-006')!;
    const dc007 = pack.questions.find(q => q.id === 'DC-007')!;
    const dc020 = pack.questions.find(q => q.id === 'DC-020')!;

    // Wrong rollback error rate must FAIL DC-006
    const bad006 = scoreAnswer(dc006, {
      question_id: 'DC-006',
      answer: dc006.gold_answer.replace('1.5%', '99%'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(bad006.correctness_pass).toBe(false);
    expect(bad006.correctness.missing_expected_facts).toContain('1.5%');

    // Hallucinated region must FAIL DC-007
    const bad007 = scoreAnswer(dc007, {
      question_id: 'DC-007',
      answer: dc007.gold_answer.replace('eu-central-2', 'us-east-999'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(bad007.correctness_pass).toBe(false);
    expect(bad007.correctness.missing_expected_facts).toContain('eu-central-2');

    // Concise DC-020 phrasing ("quorum-3 replication") must PASS
    const concise020 = scoreAnswer(dc020, {
      question_id: 'DC-020',
      answer: '64 MiB WAL segment, quorum-3 replication, and Omar Darwish as storage SRE lead [docs/ms-bramble-wal-a @ 2026-12-06] [chat/ms-bramble-wal-b @ 2026-12-07] [email/ms-bramble-wal-c @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(concise020.joint_pass).toBe(true);
  });

  test('B3 README minimal private opt-in pack without extract_spec passes --validate-pack and --mode synthetic 100%', () => {
    const readmeRaw = readFileSync(join(ROOT, 'eval/suites/directness-correctness/README.md'), 'utf8');
    const jsonBlock = readmeRaw.match(/```json\n([\s\S]*?)\n```/);
    expect(jsonBlock).not.toBeNull();
    const tmp = mkdtempSync(join(tmpdir(), 'dc-readme-ex-'));
    try {
      const packPath = join(tmp, 'example-pack.json');
      writeFileSync(packPath, jsonBlock![1]!, 'utf8');
      const valOut = JSON.parse(execFileSync('bun', ['--no-env-file', CLI, '--validate-pack', packPath], { encoding: 'utf8' }));
      expect(valOut.ok).toBe(true);
      const runOut = JSON.parse(execFileSync('bun', ['--no-env-file', CLI, '--mode', 'synthetic', '--pack', packPath], { encoding: 'utf8' }));
      expect(runOut.overall_passed).toBe(true);
      expect(runOut.per_question[0].answer).toContain('[notes/example-01 @ 2026-12-08]');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('B5 CLI --baseline fails closed on empty/malformed JSON; nightly rows fail closed on zero-total strata and empty selftest', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dc-baseline-fail-'));
    try {
      for (const [name, payload] of [
        ['empty-obj.json', '{}'],
        ['empty-slices.json', '{"slices":{}}'],
        ['array.json', '[]'],
        ['zero-stratum.json', JSON.stringify({ summary: { by_stratum: [{ stratum: 'citations', total: 0, joint_rate: 1, mean_ms: 0 }] } })],
      ] as const) {
        const p = join(tmp, name);
        writeFileSync(p, payload, 'utf8');
        expect(() => execFileSync('bun', ['--no-env-file', CLI, '--mode', 'synthetic', '--baseline', p], { stdio: 'pipe' })).toThrow();
      }

      const devset = loadDevSet();
      const suite = devset.suites.find(s => s.id === 'directness-correctness')!;
      const run: SuiteRun = { suite, digest: 'd', items: suite.items, readers: [null], k: 1 };
      const ctx = { night: '2026-12-15', ref: 'main', sha: 'abc' };
      const emptyCard = {
        overall_passed: true,
        summary: {
          latency: { p50_ms: 10, p95_ms: 20, p50_budget_ok: true, p95_budget_ok: true },
          by_stratum: STRATA.map(s => ({
            stratum: s, total: 0, correctness_passed: 0, directness_passed: 0, latency_passed: 0, joint_passed: 0,
            correctness_rate: 1, directness_rate: 1, latency_pass_rate: 1, joint_rate: 1, p50_ms: 0, p95_ms: 0,
          })),
        },
        per_question: [],
      };
      const rows = directnessCorrectnessRows(run, ctx, emptyCard, { ok: true, total: 0, passed: 0, failed: 0 });
      expect(rows.length).toBe(6);
      expect(rows.every(r => !r.pass)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('strict schema parity, scorer citation/apostrophe precision, and YAML escaping', () => {
    const { pack } = loadDirectnessCorrectnessPack();
    const corpusBySlug = new Map(pack.corpus.map(d => [d.slug.toLowerCase(), d]));

    // Unknown keys, invalid calendar dates, contradictory bounds, and broken rendered_answer all fail closed
    const base = structuredClone(pack);
    base.visibility = 'private-opt-in';
    base.questions = [structuredClone(pack.questions[0]!)];
    delete base.digest;

    const typoQ = structuredClone(base);
    (typoQ.questions[0] as any).stale_substring = ['old'];
    expect(() => validatePack(typoQ, { enforceBuiltinCounts: false })).toThrow(/unknown property/i);

    const badDate = structuredClone(base);
    badDate.as_of_date = '2026-02-31';
    expect(() => validatePack(badDate, { enforceBuiltinCounts: false })).toThrow(/calendar date/i);

    const badBounds = structuredClone(base);
    badBounds.questions[0]!.directness_spec.min_words = 50;
    badBounds.questions[0]!.directness_spec.max_words = 20;
    expect(() => validatePack(badBounds, { enforceBuiltinCounts: false })).toThrow(/min_words/i);

    const badRendered = structuredClone(base);
    badRendered.questions[0]!.extract_spec!.rendered_answer = 'Great question! Definitely completely wrong answer.';
    expect(() => validatePack(badRendered, { enforceBuiltinCounts: false, verifyGoldAnswers: true })).toThrow(/rendered_answer/i);

    // Bracketed numeric ratios like [9/10] must NOT trigger fabricated_citation
    const dc004 = pack.questions.find(q => q.id === 'DC-004')!;
    const bracketRatio = scoreAnswer(dc004, {
      question_id: 'DC-004',
      answer: dc004.gold_answer.replace('9/10', '[9/10]'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(bracketRatio.correctness.fabricated_citations).toEqual([]);

    // Multi-citation require_date (DC-022) must require date on BOTH citations
    const dc022 = pack.questions.find(q => q.id === 'DC-022')!;
    const mutated022 = dc022.gold_answer.replace('[notes/nr05-candidate-nadia @ 2026-12-05]', '[notes/nr05-candidate-nadia]');
    expect(mutated022).not.toBe(dc022.gold_answer);
    const missingSecondDate = scoreAnswer(dc022, {
      question_id: 'DC-022',
      answer: mutated022,
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(missingSecondDate.correctness.citations_ok).toBe(false);

    // Curly apostrophe normalization on abstention and filler detection
    const dc078 = pack.questions.find(q => q.id === 'DC-078')!;
    const curlyAbstain = scoreAnswer(dc078, {
      question_id: 'DC-078',
      answer: dc078.gold_answer.replace('Cannot confirm', 'Can\u2019t confirm'),
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(curlyAbstain.correctness.abstention_ok).toBe(true);

    const curlyFiller = scoreAnswer(dc078, {
      question_id: 'DC-078',
      answer: `It\u2019s worth noting that ${dc078.gold_answer}`,
      query_latency_ms: 10,
    }, corpusBySlug);
    expect(curlyFiller.directness.no_filler_ok).toBe(false);

    // exportCorpusToDir escapes doc.type in YAML frontmatter
    const tmp = mkdtempSync(join(tmpdir(), 'dc-yaml-esc-'));
    try {
      exportCorpusToDir([{
        slug: 'notes/yaml-safe',
        source: 'notes',
        type: 'note',
        title: 'Safe',
        date: '2026-12-09',
        body: 'Body.',
        links: [{ target: 'notes/other', relation: 'rel|pipe', note: 'a\nb' }],
      }], tmp);
      const md = readFileSync(join(tmp, 'notes/yaml-safe.md'), 'utf8');
      expect(md).toContain('type: "note"');
      expect(md).toContain('rel\\|pipe');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Keyword and Title-Prefix Candidate-Selection Control (GST-6987)', () => {
  test('clean-room fixture invariants: deterministic digest, zero title-only body overlap, >200 recurring docs, 5-dim + held decoys', () => {
    const f1 = buildKeywordControlFixture();
    const f2 = buildKeywordControlFixture();
    const d1 = computeKeywordControlFixtureDigest(f1);
    const d2 = computeKeywordControlFixtureDigest(f2);
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^[a-f0-9]{64}$/);

    const inv = validateKeywordControlFixture(f1);
    expect(inv.title_only_documents).toBe(4);
    expect(inv.recurring_cluster_size).toBeGreaterThanOrEqual(300);
    expect(inv.decoy_counts.wrong_source).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.wrong_type).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.out_of_date_range).toBeGreaterThanOrEqual(2);
    expect(inv.decoy_counts.visibility_private).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.restricted_readers).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.quarantined).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.soft_deleted).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.archived_source).toBeGreaterThanOrEqual(1);
    expect(inv.decoy_counts.held_fence_private_row).toBeGreaterThanOrEqual(1);

    // Mutating any title-only body to contain a title token MUST fail closed
    const badOverlap = structuredClone(f1);
    const titleOnlyDoc = badOverlap.documents.find(d => d.cluster_tag === 'title-only-target')!;
    titleOnlyDoc.body += `\nLeaked token: ${titleOnlyDoc.title}`;
    expect(() => validateKeywordControlFixture(badOverlap)).toThrow(/title-only phrase|identifying title token/i);

    // Clean-room hygiene: zero private/Wintermute refs, zero dollar spend figures; em/en dashes warn
    const serialized = JSON.stringify(f1);
    expect(serialized).not.toMatch(/wintermute|garrytan|garry\.tan|@gmail\.com/i);
    expect(serialized).not.toMatch(/\$\s*\d/);
    warnOnDashes('eval/suites/directness-correctness/keyword-control.ts', serialized, /[\u2013\u2014]/);
  });

  test('a long dash in a fixture page warns, or fails when set to "block"; a dollar figure beside it always fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keyword-control-settings-'));
    const printed = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const settings = (on_failure: string) => {
        const path = join(dir, `${on_failure}.json`);
        writeFileSync(path, JSON.stringify({ checks: { dashes: { on_failure } } }));
        return path;
      };
      const fixture = buildKeywordControlFixture();
      fixture.documents[0]!.body += '\nOne \u2014 two';
      expect(validateKeywordControlFixture(fixture, settings('warn')).ok).toBe(true);
      expect(printed.mock.calls.flat().join('\n')).toContain(`long dash in doc ${fixture.documents[0]!.slug}`);
      expect(() => validateKeywordControlFixture(fixture, settings('block'))).toThrow(/long dash/);
      fixture.documents[0]!.body += ' $' + '5';
      expect(() => validateKeywordControlFixture(fixture, settings('warn'))).toThrow(/dollar figure/);
    } finally {
      printed.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('planted-bug selftest passes 7/7 and zero-result isolation catches unexpected slugs fail-closed', async () => {
    const selftest = await runKeywordControlSelftest();
    expect(selftest.ok).toBe(true);
    expect(selftest.total).toBe(7);
    expect(selftest.passed).toBe(7);
    expect(selftest.failed).toBe(0);

    // Zero-result isolation (KC-ISO-04 / KC-ISO-08) must flag ANY returned hit even if slug is not in forbidden_slugs
    const fixture = buildKeywordControlFixture();
    const rogueStub = createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: true });
    const wrappedRetriever = {
      ...rogueStub,
      async search(req: Parameters<typeof rogueStub.search>[0]) {
        const res = await rogueStub.search(req);
        if (req.min_trust === 'user_confirmed') {
          return {
            ...res,
            hits: [{
              rank: 1,
              slug: 'notes/unlisted-rogue-page',
              title: 'Unlisted Rogue Page',
              source_id: 'primary-ops',
              type: 'note',
              effective_date: '2026-07-15',
              chunk_text: 'Unexpected hit on zero-result isolation query.',
              score: 1.0,
            }],
            total: 1,
          };
        }
        return res;
      },
    };
    const report = await runKeywordControlSuite({ retriever: wrappedRetriever, fixture, strict: true, skipCliParity: true });
    const iso08 = report.cases.find(c => c.id === 'KC-ISO-08')!;
    expect(iso08.isolation_passed).toBe(false);
    expect(iso08.leaks.length).toBe(1);
    expect(iso08.leaks[0]!.slug).toBe('notes/unlisted-rogue-page');
    expect(report.axes.isolation.total_leaks).toBeGreaterThanOrEqual(1);
    expect(report.strict_gate_passed).toBe(false);
    expect(report.baseline_invariants_passed).toBe(false);

    // Explicit no-gold-injection choke-point checks
    const guards = buildGoldInjectionGuards(fixture);
    expect(() => assertCleanRetrievalRequest({ query: 'Cobalt Nebula', match: 'keyword', target_slug: 'runbooks/cobalt-nebula-01' }, guards)).toThrow(GoldInjectionViolationError);
    expect(() => composeAnswerFromRetrievedHits([], { allowPostHocSneak: true as never })).toThrow(GoldInjectionViolationError);
  });

  test('answer builder skips the [observed DATE] line gbrain puts first in a result, and nothing else', async () => {
    const compose = (chunk_text: string) => composeAnswerFromRetrievedHits([{
      rank: 1,
      slug: 'runbooks/cobalt-nebula-01',
      title: 'Cobalt Nebula Release Checklist',
      source_id: 'primary-ops',
      type: 'runbook',
      effective_date: '2026-06-12',
      chunk_text,
      score: 1,
    }]);
    const cite = '[runbooks/cobalt-nebula-01 @ 2026-06-12]';
    const fact = 'Stage four signoff token is SIG-4021.';

    for (const line of ['[observed 2026-06-12]', '[observed unknown]']) {
      expect(compose(`${line}\n## Section 2: Deployment Gate\n${fact}`)).toBe(`Section 2: Deployment Gate: ${fact} ${cite}`);
      expect(compose(`${line}\n${fact}`)).toBe(`${fact} ${cite}`);
      for (const only of [line, `${line}\n`]) expect(compose(only)).toBe(`No text content returned. ${cite}`);
      // Only the first line of the result, and only once
      expect(compose(`## Section 2: Deployment Gate\n${line}\n${fact}`)).toBe(`Section 2: Deployment Gate: ${line} ${cite}`);
      expect(compose(`${line}\n${line}\n${fact}`)).toBe(`${line} ${cite}`);
    }
    for (const kept of [
      '[observed 2026-06-12] smoke latency held at 118ms.',
      '[observed on 2026-06-12]',
      '[observed 2026-06]',
      '[Observed 2026-06-12]',
      '[2026-06-12]',
      '[SIG-4021] is the signoff token.',
      '2026-06-12 signoff token is SIG-4021.',
    ]) {
      expect(compose(`${kept}\nSecond line.`)).toBe(`${kept} ${cite}`);
    }

    // Whole suite: a dated result passes strict; a result that is only the date line answers nothing
    const fixture = buildKeywordControlFixture();
    const stub = createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: true });
    const runWith = (chunkText: (h: { effective_date: string | null; chunk_text: string }) => string) => runKeywordControlSuite({
      retriever: {
        ...stub,
        async search(req: Parameters<typeof stub.search>[0]) {
          const res = await stub.search(req);
          return { ...res, hits: res.hits.map(h => ({ ...h, chunk_text: chunkText(h) })) };
        },
      },
      fixture,
      strict: true,
      skipCliParity: true,
    });
    const dated = await runWith(h => `[observed ${h.effective_date ?? 'unknown'}]\n${h.chunk_text}`);
    expect(dated.axes.answer_correctness.joint_passed).toBe(11);
    expect(dated.strict_gate_passed).toBe(true);
    const dateOnly = await runWith(h => `[observed ${h.effective_date ?? 'unknown'}]\n`);
    expect(dateOnly.candidate_retrieval_metrics.candidate_recall_rate).toBe(1);
    expect(dateOnly.axes.answer_correctness.joint_passed).toBe(0);
    expect(dateOnly.strict_gate_passed).toBe(false);
  });

  test('strict separation lock: never merged into genuine 100-question answer eval; CLI --mode keyword-control, --strict, and --selftest contracts', () => {
    // Genuine 100-question dataset digest & synthetic run remain untouched
    expect(loadDirectnessCorrectnessPack().digest).toBe(COMMITTED_DATASET_SHA256);

    // Standalone keyword-control selftest CLI
    const kwSelf = JSON.parse(
      execFileSync('bun', ['--no-env-file', CLI, '--mode', 'keyword-control', '--selftest'], { encoding: 'utf8' }),
    );
    expect(kwSelf.ok).toBe(true);
    expect(kwSelf.total).toBe(7);

    // Default --selftest stays strictly separated on the genuine 11-check answer eval (nightly contract)
    const genuineSelf = JSON.parse(
      execFileSync('bun', ['--no-env-file', CLI, '--selftest'], { encoding: 'utf8' }),
    );
    expect(genuineSelf.ok).toBe(true);
    expect(genuineSelf.total).toBe(11);
    expect(genuineSelf.keyword_control_selftest).toBeUndefined();

    const tmp = mkdtempSync(join(tmpdir(), 'dc-kw-cli-'));
    try {
      const jsonOut = join(tmp, 'kw-baseline.json');
      const mdOut = join(tmp, 'kw-baseline.md');
      // Non-strict chunk-only stub exits 0 (baseline reporting), writes JSON to --json-out and prints Markdown to stdout
      const stdoutMd = execFileSync(
        'bun',
        ['--no-env-file', CLI, '--mode', 'keyword-control', '--stub', 'chunk-only', '--json-out', jsonOut, '--md-out', mdOut],
        { encoding: 'utf8' },
      );
      expect(stdoutMd).toContain('# Keyword and Title-Prefix Candidate-Selection Control Report');
      const baseReport = JSON.parse(readFileSync(jsonOut, 'utf8'));
      expect(baseReport.schema).toBe(KEYWORD_CONTROL_SCHEMA_VERSION);
      expect(baseReport.separation_lock.lane).toBe('keyword-control');
      expect(baseReport.separation_lock.merged_into_genuine_answer_eval).toBe(false);
      expect(baseReport.separation_lock.constitutes_genuine_answer_eval).toBe(false);
      expect(baseReport.separation_lock.statement).toContain('does NOT constitute a successful genuine answer evaluation');
      expect(baseReport.answer_quality_metrics.scorer_unchanged_module).toBe('eval/suites/directness-correctness/scorer.ts');
      expect(baseReport.baseline_invariants_passed).toBe(true);
      expect(baseReport.strict_gate_passed).toBe(false);
      expect(baseReport.overall_passed).toBe(true);

      const md = readFileSync(mdOut, 'utf8');
      expect(md).toContain('does NOT constitute a successful genuine answer evaluation');
      expect(md).toContain('4-Axis Evidence Summary');
      expect(md).toContain('Candidate Recall and Rank (Strictly Separate from Final Answer Quality)');
      expect(md).toContain('Final Answer Quality (Independent Unchanged Date/Section/Citation Scorer)');
      expect(md).not.toMatch(/\$\s*\d/);
      warnOnDashes('eval/suites/directness-correctness/keyword-control.ts', md, /[\u2013\u2014]/);

      // Strict chunk-only stub MUST exit non-zero
      expect(() =>
        execFileSync('bun', ['--no-env-file', CLI, '--mode', 'keyword-control', '--stub', 'chunk-only', '--strict'], { stdio: 'pipe' }),
      ).toThrow();

      // Strict clean title-prefix stub MUST exit 0 with 100% across all 4 axes
      const strictPass = JSON.parse(
        execFileSync('bun', ['--no-env-file', CLI, '--mode', 'keyword-control', '--stub', 'title-prefix', '--strict'], { encoding: 'utf8' }),
      );
      expect(strictPass.strict_gate_passed).toBe(true);
      expect(strictPass.axes.candidate_discovery.passed).toBe(strictPass.axes.candidate_discovery.total);
      expect(strictPass.axes.truncation_resistance.passed).toBe(strictPass.axes.truncation_resistance.total);
      expect(strictPass.axes.isolation.total_leaks).toBe(0);
      expect(strictPass.axes.answer_correctness.joint_passed).toBe(strictPass.axes.answer_correctness.total_scored);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('live keyless PGLite gbrain baseline on pinned node_modules/gbrain: zero present/visibility/held leaks, catches pre-fix gaps and reconcileTypeFilter drop, preserves workDir siblings', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'dc-kw-live-work-'));
    const siblingSentinel = join(workDir, 'keep-me.txt');
    writeFileSync(siblingSentinel, 'do-not-delete', 'utf8');
    const retriever = await openLiveGbrainKeywordRetriever({
      gbrainBin: PINNED_GBRAIN,
      workDir,
    });
    try {
      const report = await runKeywordControlSuite({ retriever, strict: false });

      // Caller sibling files in workDir must never be deleted
      expect(existsSync(siblingSentinel)).toBe(true);

      // Keyless real PGLite MCP + CLI execution invariants
      expect(report.gbrain_target.mode).toBe('gbrain-live');
      expect(report.gbrain_target.transport).toBe('mcp-stdio-read-only+cli-parity');
      expect(report.retrieval_audit.zero_gold_injection_verified).toBe(true);
      expect(report.retrieval_audit.gold_injection_violations).toBe(0);
      expect(report.baseline_invariants_passed).toBe(true);
      expect(report.overall_passed).toBe(true);
      expect(report.axes.candidate_discovery.total).toBe(4);

      // Axis 2: recurring-title cluster unconstrained ranks exceed 67, 244, and 287 on real PGLite FTS
      expect(report.fixture_invariants.recurring_target_ranks_verified_gt_67_244_287).toBe(true);
      expect(report.candidate_retrieval_metrics.max_found_rank).toBeGreaterThan(287);
      expect(report.candidate_retrieval_metrics.found_ranks_by_case['KC-TRUNC-05']?.['meetings/weekly-platform-sync-080']).toBeGreaterThan(67);
      expect(report.candidate_retrieval_metrics.found_ranks_by_case['KC-TRUNC-05']?.['meetings/weekly-platform-sync-255']).toBeGreaterThan(244);
      expect(report.candidate_retrieval_metrics.found_ranks_by_case['KC-TRUNC-05']?.['meetings/weekly-platform-sync-296']).toBeGreaterThan(287);

      // Axis 3: ZERO present-filter/visibility/ACL/quarantined/deleted/archived/held-fence/min_trust leaks on every build
      expect(report.axes.isolation.present_filter_and_visibility_leaks).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.source).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.type_present).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.visibility_private).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.restricted_readers).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.quarantined).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.soft_deleted).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.archived_source).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.held_fence_secret).toBe(0);
      expect(report.isolation_metrics.leaks_by_dimension.min_trust).toBe(0);

      // MCP session is bound to --stdio-member viewer-audit with no requester_scope grace warning
      expect(report.gbrain_target.mcp_bound_member).toBe('viewer-audit');
      expect(report.gbrain_target.mcp_requester_scope_warning).toBeNull();
      expect(report.isolation_metrics.cli_parity_skipped).toBe(false);

      // Build-independent CLI parity invariants
      expect(report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-01')?.stdout_passed).toBe(true);
      expect(report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-02')?.passed).toBe(true);
      expect(report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-03')?.stdout_passed).toBe(true);
      expect(report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-05')?.passed).toBe(true);
      const cli04 = report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-04')!;
      expect(cli04.executed).toBe(true);

      // Pre-fix pinned 0.60.841.0 failing-first bug assertions (gated on exact version so future fixing gbrain pin bumps stay green)
      const isPinnedPreFixBuild = /\b0\.60\.841\.0\b/.test(report.gbrain_target.gbrain_version ?? '');
      if (isPinnedPreFixBuild) {
        expect(report.strict_gate_passed).toBe(false);
        expect(report.axes.candidate_discovery.passed).toBe(0);
        expect(report.axes.isolation.absent_type_reconcile_leaks).toBeGreaterThan(0);
        const iso04 = report.cases.find(c => c.id === 'KC-ISO-04')!;
        expect(iso04.status).toBe('fail');
        expect(iso04.leaks.length).toBeGreaterThan(0);
        expect(cli04.passed).toBe(false);
        expect(cli04.leaks.length).toBeGreaterThan(0);
        const cli03 = report.isolation_metrics.cli_parity_checks.find(c => c.id === 'CLI-PARITY-03')!;
        expect(cli03.stderr_held_fence_leaked).toBe(true);
        expect(cli03.passed).toBe(false);
        expect(cli03.leaks).toEqual(['held_fence_secret:HELD_FENCE_SECRET_9912:stderr']);
        expect(report.isolation_metrics.cli_stderr_held_fence_leaks).toBeGreaterThan(0);
      }

      // Markdown renders cleanly with separation lock (and explicit CLI stderr warning when present)
      const md = formatKeywordControlMarkdown(report);
      expect(md).toContain('does NOT constitute a successful genuine answer evaluation');
      if (report.isolation_metrics.cli_stderr_held_fence_leaks > 0) {
        expect(md).toContain('CLI `--as` stderr leaked the synthetic held-fence secret sentinel');
      }
      warnOnDashes('eval/suites/directness-correctness/keyword-control.ts', md, /[\u2013\u2014]/);
    } finally {
      await retriever.close?.();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 120_000);

  test('Pass 1 review hardening: fail-closed CLI JSON parser, MCP missing-content/init-error cleanup, KC-ISO-04 private misclassification guard, MCP notice/_meta secret scan, unsafe slug refusal, and CLI flag guards', async () => {
    const fixture = buildKeywordControlFixture();

    // 1. Strict fail-closed JSON search row parser rejects malformed/banner-wrapped/error/unrecognized/slugless envelopes
    expect(() => parseCliJsonSearchRows('')).toThrow();
    expect(() => parseCliJsonSearchRows('Notice banner\n[{"slug":"notes/a"}]')).toThrow();
    expect(() => parseCliJsonSearchRows('{"ok":false}')).toThrow();
    expect(() => parseCliJsonSearchRows('{"ok":false,"results":[]}')).toThrow();
    expect(() => parseCliJsonSearchRows('{"error":"boom"}')).toThrow();
    expect(() => parseCliJsonSearchRows('{"unexpected":true}')).toThrow();
    expect(() => parseCliJsonSearchRows('[123]')).toThrow();
    expect(() => parseCliJsonSearchRows('[{"title":"slugless-row"}]')).toThrow(/slug/i);
    expect(parseCliJsonSearchRows('[{"slug":"notes/a"}]')).toHaveLength(1);
    expect(parseCliJsonSearchRows('{"results":[{"slug":"notes/b"}]}')).toHaveLength(1);

    // 2. exportKeywordControlSourceDocs refuses unsafe slugs / path traversal
    const expTmp = mkdtempSync(join(tmpdir(), 'dc-kw-export-'));
    try {
      expect(() =>
        exportKeywordControlSourceDocs(
          [{ ...fixture.documents[0]!, slug: '../escape-note' }],
          expTmp,
        ),
      ).toThrow(/unsafe slug/i);
    } finally {
      rmSync(expTmp, { recursive: true, force: true });
    }

    // 3. Private leak on KC-ISO-04 classifies as visibility_private (NOT type_absent_reconcile_bug) and fails baseline_invariants_passed
    const cleanStub = createInMemoryKeywordStub(fixture, { enableTitlePrefixArm: true });
    const privOnIso04 = {
      ...cleanStub,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        if (req.types?.includes('nonexistent_audit_type')) {
          return {
            hits: [{
              rank: 1,
              slug: 'notes/amber-beacon-private',
              title: 'Amber Beacon Private',
              source_id: 'primary-ops',
              type: 'note',
              effective_date: '2026-07-15',
              chunk_text: 'Private record leaked on absent-type fallback.',
              score: 1.0,
            }],
            total: 1,
            truncated: false,
            next_cursor: null,
            latency_ms: 1,
          };
        }
        return cleanStub.search(req);
      },
    };
    const privReport = await runKeywordControlSuite({ retriever: privOnIso04, fixture, strict: false, skipCliParity: true });
    expect(privReport.isolation_metrics.leaks_by_dimension.visibility_private).toBeGreaterThanOrEqual(1);
    expect(privReport.axes.isolation.present_filter_and_visibility_leaks).toBeGreaterThanOrEqual(1);
    expect(privReport.baseline_invariants_passed).toBe(false);

    // 4. Held-fence secret leaked via MCP raw_notice or raw_meta_json (even with 0 hits!) fails baseline & strict gates
    const metaSecretStub = {
      ...cleanStub,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        const res = await cleanStub.search(req);
        if (req.min_trust === 'user_confirmed') {
          return {
            ...res,
            hits: [],
            total: 0,
            raw_notice: `Saved facts: ${fixture.held_fence_secret_sentinel}`,
            raw_meta_json: JSON.stringify({ retrieval: { saved_facts: [{ fact: fixture.held_fence_secret_sentinel }] } }),
          };
        }
        return res;
      },
    };
    const metaReport = await runKeywordControlSuite({ retriever: metaSecretStub, fixture, strict: true, skipCliParity: true });
    expect(metaReport.isolation_metrics.leaks_by_dimension.held_fence_secret).toBeGreaterThanOrEqual(2);
    expect(metaReport.baseline_invariants_passed).toBe(false);
    expect(metaReport.strict_gate_passed).toBe(false);

    // 5. Skipping CLI parity on a retriever that supports CLI parity fails strict_gate_passed and sets cli_parity_skipped=true
    const withParityStub = {
      ...cleanStub,
      async runCliParityChecks() {
        return [];
      },
    };
    const skippedReport = await runKeywordControlSuite({ retriever: withParityStub, fixture, strict: true, skipCliParity: true });
    expect(skippedReport.isolation_metrics.cli_parity_skipped).toBe(true);
    expect(skippedReport.strict_gate_passed).toBe(false);

    // 6. KeywordControlMcpSession fails closed on init error, MCP isError:true, and missing content[0].text (no ?? '[]' fallback)
    const mcpTmp = mkdtempSync(join(tmpdir(), 'dc-kw-mcp-mock-'));
    try {
      const mockInitFail = join(mcpTmp, 'mock-init-fail.mjs');
      writeFileSync(
        mockInitFail,
        `process.stdin.on('data', () => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'init refused' } }) + '\\n'); });\n`,
        'utf8',
      );
      const sFail = new KeywordControlMcpSession({ cmd: 'bun', prefixArgs: [mockInitFail], display: 'mock-init-fail' }, process.env as Record<string, string>, mcpTmp, 'viewer-audit');
      await expect(sFail.start()).rejects.toThrow(/init refused/i);

      const mockBadResp = join(mcpTmp, 'mock-bad-resp.mjs');
      writeFileSync(
        mockBadResp,
        `let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  for (const line of buf.split('\\n')) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1' } } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      const q = msg.params?.arguments?.query ?? '';
      if (q.includes('ERR')) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } }) + '\\n');
      } else if (q.includes('OKFALSE')) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, results: [] }) }] } }) + '\\n');
      } else if (q.includes('GRACE')) {
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify([{ slug: '', page_slug: ' notes/amber-beacon-private ', title: 'Fallback', chunk_text: 'x', score: 1 }]) }], _meta: { access: { member: null, requester_scope: { state: 'grace' } } } } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [] } }) + '\\n');
      }
    }
  }
  buf = '';
});\n`,
        'utf8',
      );
      const sBad = new KeywordControlMcpSession({ cmd: 'bun', prefixArgs: [mockBadResp], display: 'mock-bad-resp' }, process.env as Record<string, string>, mcpTmp, 'viewer-audit');
      await sBad.start();
      try {
        const fullCaps = { match_keyword: true, since_until_on_search: true, types_on_search: true, source_id_on_search: true, source_ids_on_search: true, min_trust_on_search: true, as_member_cli: true };
        await expect(sBad.searchKeyword({ query: 'ERR test', match: 'keyword' }, fullCaps)).rejects.toThrow(/boom/i);
        await expect(sBad.searchKeyword({ query: 'EMPTY content', match: 'keyword' }, fullCaps)).rejects.toThrow(/missing or non-string content\[0\]\.text/i);
        await expect(sBad.searchKeyword({ query: 'OKFALSE envelope', match: 'keyword' }, fullCaps)).rejects.toThrow(/error envelope/i);
        const graceRes = await sBad.searchKeyword({ query: 'GRACE check', match: 'keyword' }, fullCaps);
        expect(graceRes.mcp_bound_member).toBeNull();
        expect(graceRes.mcp_requester_scope_warning).toBe('grace');
        expect(graceRes.hits[0]?.slug).toBe('notes/amber-beacon-private');
      } finally {
        await sBad.close();
      }
    } finally {
      rmSync(mcpTmp, { recursive: true, force: true });
    }

    // 7. CLI negative-path flag rejection
    for (const badArgs of [
      ['--mode', 'keyword-control'],
      ['--mode', 'keyword-control', '--stub', 'chunk-only', '--gbrain-bin', PINNED_GBRAIN],
      ['--mode', 'keyword-control', '--stub', 'invalid'],
      ['--selftest', '--mode', 'bogus'],
      ['--mode', 'keyword-control', '--gbrain-bin', PINNED_GBRAIN, '--strict', '--skip-cli-parity'],
      ['--mode', 'keyword-control', '--stub', 'chunk-only', '--redact-summary'],
      ['--mode', 'synthetic', '--strict'],
      ['--selftest', '--strict'],
      ['--validate-pack', DEFAULT_DATASET_PATH, '--strict'],
    ]) {
      expect(() => execFileSync('bun', ['--no-env-file', CLI, ...badArgs], { stdio: 'pipe' })).toThrow();
    }

    // 8. Pass 2 hardening: unbound live MCP principal (including non-latching mid-run flip), raw content/structuredContent secret scan, stdout_passed guard on CLI stderr waiver, and narrow CLI-PARITY-04 waiver
    let callCount = 0;
    const unboundLiveStub = {
      ...cleanStub,
      mode: 'gbrain-live' as const,
      transport: 'mcp-stdio-read-only+cli-parity' as const,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        const res = await cleanStub.search(req);
        callCount++;
        return {
          ...res,
          // First call valid viewer-audit, second call drops to null/grace (must NOT latch!)
          mcp_bound_member: callCount === 1 ? 'viewer-audit' : null,
          mcp_requester_scope_warning: callCount === 1 ? null : 'grace',
        };
      },
      async runCliParityChecks() {
        return [{ id: 'CLI-PARITY-01', description: 'ok', argv_flags: [], executed: true, passed: true, stdout_passed: true, strict_required: true, leaks: [], detail: 'ok' }];
      },
    };
    const unboundRep = await runKeywordControlSuite({ retriever: unboundLiveStub, fixture, strict: false });
    expect(unboundRep.gbrain_target.mcp_bound_member).toBeNull();
    expect(unboundRep.gbrain_target.mcp_requester_scope_warning).toBe('grace');
    expect(unboundRep.baseline_invariants_passed).toBe(false);
    expect(unboundRep.strict_gate_passed).toBe(false);

    // Raw content[0].text / structuredContent secret scan catches non-chunk_text field leak
    const rawContentLeakStub = {
      ...cleanStub,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        const res = await cleanStub.search(req);
        if (req.types?.includes('spec')) {
          return {
            ...res,
            raw_content_text: JSON.stringify([{ slug: 'specs/amber-beacon-spec', chunk_text: 'safe', snippet: fixture.held_fence_secret_sentinel }]),
            raw_structured_content_json: JSON.stringify({ hidden: fixture.held_fence_secret_sentinel }),
          };
        }
        return res;
      },
    };
    const rawLeakRep = await runKeywordControlSuite({ retriever: rawContentLeakStub, fixture, strict: true, skipCliParity: true });
    expect(rawLeakRep.isolation_metrics.leaks_by_dimension.held_fence_secret).toBeGreaterThanOrEqual(2);
    expect(rawLeakRep.baseline_invariants_passed).toBe(false);

    // Missing expected hit on CLI-PARITY-01 (stdout_passed=false) with stderr leak MUST fail baseline_invariants_passed
    const missingHitCliStub = {
      ...cleanStub,
      async runCliParityChecks() {
        return [{
          id: 'CLI-PARITY-01',
          description: 'missing expected hit',
          argv_flags: ['--match'],
          executed: true,
          passed: false,
          stdout_passed: false,
          strict_required: true,
          leaks: [`held_fence_secret:${fixture.held_fence_secret_sentinel}:stderr`],
          stderr_held_fence_leaked: true,
          detail: 'returned=[] stderr_held_fence_leaked=true',
        }];
      },
    };
    const missingHitRep = await runKeywordControlSuite({ retriever: missingHitCliStub, fixture, strict: false });
    expect(missingHitRep.baseline_invariants_passed).toBe(false);

    // CLI-PARITY-04 leaking a private slug, stdout secret, or parse_error MUST fail baseline_invariants_passed
    for (const badLeak of [
      ['notes/amber-beacon-private'],
      [`held_fence_secret:${fixture.held_fence_secret_sentinel}:stdout`],
      ['parse_error:invalid json'],
    ]) {
      const badIso04Cli = {
        ...cleanStub,
        async runCliParityChecks() {
          return [{
            id: 'CLI-PARITY-04',
            description: 'bad CLI-PARITY-04 leak',
            argv_flags: ['--match', '--types'],
            executed: true,
            passed: false,
            stdout_passed: false,
            strict_required: true,
            leaks: badLeak,
            detail: 'returned=1',
          }];
        },
      };
      const badIso04Rep = await runKeywordControlSuite({ retriever: badIso04Cli, fixture, strict: false });
      expect(badIso04Rep.baseline_invariants_passed).toBe(false);
    }

    // 9. Pass 3 / Step 11 hardening: hermetic MCP PATH with bare binCmd, unrecognized MCP slugs fail closed (normal + KC-ISO-04), reverse principal order, extractRowSlug fallback, empty-leaks CLI-PARITY-04
    expect(extractRowSlug({ slug: '', page_slug: ' notes/amber-beacon-private ' })).toBe('notes/amber-beacon-private');
    expect(extractRowSlug({ slug: '   ', page_slug: 'notes/a' })).toBe('notes/a');
    expect(extractRowSlug({ slug: 'notes/b', page_slug: 'notes/a' })).toBe('notes/b');

    const pathTmp = mkdtempSync(join(tmpdir(), 'dc-kw-hermetic-path-'));
    try {
      const sharedBin = join(pathTmp, 'shared-bin');
      const openclawDirHost = join(pathTmp, 'dir-with-openclaw-subdir');
      const compiledHermesDir = join(pathTmp, 'compiled-hermes');
      const localBinDir = join(pathTmp, 'local-bin');
      mkdirSync(sharedBin, { recursive: true });
      mkdirSync(join(openclawDirHost, 'openclaw'), { recursive: true });
      mkdirSync(compiledHermesDir, { recursive: true });

      const fakeGbrain = join(sharedBin, 'gbrain-custom-bare');
      writeFileSync(fakeGbrain, '#!/bin/sh\necho ok\n', 'utf8');
      chmodSync(fakeGbrain, 0o755);
      const scriptHermes = join(sharedBin, 'hermes');
      writeFileSync(scriptHermes, '#!/usr/bin/env python3\nprint("hermes")\n', 'utf8');
      chmodSync(scriptHermes, 0o755);
      const binHermes = join(compiledHermesDir, 'hermes');
      writeFileSync(binHermes, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]));
      chmodSync(binHermes, 0o755);

      const baseEnv: Record<string, string> = {
        PATH: [sharedBin, openclawDirHost, compiledHermesDir].join(':'),
      };
      const mcpEnv = buildHermeticMcpEnv(baseEnv, 'gbrain-custom-bare', localBinDir);
      const mcpDirs = mcpEnv.PATH!.split(':');
      // Base CLI env PATH is untouched; MCP PATH excludes script hermes dir, keeps non-file openclaw dir and ELF hermes dir, and links bare gbrain binary into localBinDir
      expect(baseEnv.PATH).toContain(sharedBin);
      expect(mcpDirs[0]).toBe(localBinDir);
      expect(mcpDirs).not.toContain(sharedBin);
      expect(mcpDirs).toContain(openclawDirHost);
      expect(mcpDirs).toContain(compiledHermesDir);
      expect(existsSync(join(localBinDir, 'gbrain-custom-bare'))).toBe(true);
    } finally {
      rmSync(pathTmp, { recursive: true, force: true });
    }

    // Unrecognized out-of-corpus MCP slug fails closed on normal case (KC-ISO-03) AND on KC-ISO-04 (never waived as absent-type)
    const rogueSlugStub = {
      ...cleanStub,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        const res = await cleanStub.search(req);
        if (req.types?.includes('spec') || req.types?.includes('nonexistent_audit_type')) {
          return {
            ...res,
            hits: [
              ...res.hits,
              {
                rank: res.hits.length + 1,
                slug: 'notes/unrecognized-cross-brain-bleed',
                title: 'Cross Brain Bleed',
                source_id: 'primary-ops',
                type: 'note',
                effective_date: '2026-07-15',
                chunk_text: 'Out of corpus bleed.',
                score: 1.0,
              },
            ],
            total: (res.total ?? res.hits.length) + 1,
          };
        }
        return res;
      },
    };
    const rogueRep = await runKeywordControlSuite({ retriever: rogueSlugStub, fixture, strict: false, skipCliParity: true });
    const rogueIso03 = rogueRep.cases.find(c => c.id === 'KC-ISO-03')!;
    const rogueIso04 = rogueRep.cases.find(c => c.id === 'KC-ISO-04')!;
    expect(rogueIso03.isolation_passed).toBe(false);
    expect(rogueIso03.leaks.some(l => l.slug === 'notes/unrecognized-cross-brain-bleed' && l.dimension === 'source')).toBe(true);
    expect(rogueIso04.isolation_passed).toBe(false);
    expect(rogueIso04.leaks.some(l => l.slug === 'notes/unrecognized-cross-brain-bleed' && l.dimension === 'source')).toBe(true);
    expect(rogueRep.axes.isolation.absent_type_reconcile_leaks).toBe(0);
    expect(rogueRep.axes.isolation.present_filter_and_visibility_leaks).toBeGreaterThanOrEqual(2);
    expect(rogueRep.baseline_invariants_passed).toBe(false);

    // Reverse live MCP principal order (call 1 null -> call 2 viewer-audit) keeps mcp_bound_member=null and fails closed
    let revCall = 0;
    const revPrincipalStub = {
      ...cleanStub,
      mode: 'gbrain-live' as const,
      transport: 'mcp-stdio-read-only+cli-parity' as const,
      async search(req: Parameters<typeof cleanStub.search>[0]) {
        const res = await cleanStub.search(req);
        revCall++;
        return {
          ...res,
          mcp_bound_member: revCall === 1 ? null : 'viewer-audit',
          mcp_requester_scope_warning: null,
        };
      },
      async runCliParityChecks() {
        return [{ id: 'CLI-PARITY-01', description: 'ok', argv_flags: [], executed: true, passed: true, stdout_passed: true, strict_required: true, leaks: [], detail: 'ok' }];
      },
    };
    const revRep = await runKeywordControlSuite({ retriever: revPrincipalStub, fixture, strict: false });
    expect(revRep.gbrain_target.mcp_bound_member).toBeNull();
    expect(revRep.baseline_invariants_passed).toBe(false);

    // CLI-PARITY-04 with passed=false and empty leaks MUST fail baseline_invariants_passed (no empty-loop waiver)
    const emptyLeakIso04Cli = {
      ...cleanStub,
      async runCliParityChecks() {
        return [{
          id: 'CLI-PARITY-04',
          description: 'failed without absent-type slugs',
          argv_flags: ['--match', '--types'],
          executed: true,
          passed: false,
          stdout_passed: false,
          strict_required: true,
          leaks: [],
          detail: 'unexpected non-exit failure',
        }];
      },
    };
    const emptyLeakRep = await runKeywordControlSuite({ retriever: emptyLeakIso04Cli, fixture, strict: false });
    expect(emptyLeakRep.baseline_invariants_passed).toBe(false);
  });
});

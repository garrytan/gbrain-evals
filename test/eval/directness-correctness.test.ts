/**
 * Tests for the portable 100-question Directness & Correctness synthetic
 * benchmark, fail-closed private opt-in pack contract, nightly integration,
 * and offline real-gbrain fresh/upgrade release check (GST-6987).
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { classify, nightlyFailure } from '../../eval/runner/failure-causes/index.ts';
import { directnessCorrectnessRows, SUITE_FACTS, type SuiteRun } from '../../eval/runner/nightly/adapters.ts';
import { loadDevSet } from '../../eval/runner/nightly/devset.ts';
import { checkDirectnessCorrectness } from '../../eval/runner/validate-data.ts';
import { runGbrainReleaseCheck, runSyntheticAdapter } from '../../eval/suites/directness-correctness/adapter.ts';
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
});

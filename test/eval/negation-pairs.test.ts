/**
 * Unit and offline end-to-end tests for the 50x2 negation & contradiction
 * minimal-pairs benchmark and S9 cosine band calibrator (GST-5397 / GST-5401).
 *
 * Strictly keyless: zero external provider calls. HTTP client tests bind only to
 * a local loopback stub upstream with dummy tokens.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCKED_FIXTURE_NAME_DIGESTS,
  DatasetValidationError,
  EXPECTED_COUNTS,
  EXPLICIT_NEGATION_CUE_RE,
  IMPLICIT_FORBIDDEN_NEGATION_RE,
  computeDatasetSha256,
  extractCorpusDocuments,
  extractPairwiseQueries,
  findBlockedFixtureTokens,
  loadNegationPairsDataset,
  validateNegationPairsDataset,
  type CorpusDocument,
  type NegationMinimalPair,
  type NegationPairsDataset,
  type PairwiseQuery,
} from '../../eval/benchmarks/negation-pairs/loader.ts';
import { BudgetRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  DEFAULT_RERANKER_MODEL,
  DOOBIDOO_PROPOSED_BAND,
  EMBEDDING_MODEL_SPECS,
  RERANKER_FAIL_OPEN_ABORT_CODE,
  RERANKER_FAIL_OPEN_EXIT_CODE,
  RerankerFailOpenAbortError,
  SHIPPED_S9_BAND,
  computePairedContrast,
  computePreRerankCoverage,
  cosineSimilarity,
  createKeylessEmbedder,
  createKeylessMockReranker,
  createLiveEmbedder,
  createLiveVoyageReranker,
  evaluateNegationPairsModel,
  evaluateS9Band,
  inCosineBand,
  parseNegationPairsCli,
  renderSummaryMarkdown,
  runCli,
  runStrictRerank,
  summarizeCosineDistribution,
  sweepS9Bands,
  wilsonInterval,
  type PairwiseDecisionRecord,
  type RankedDoc,
  type Reranker,
} from '../../eval/runner/negation-pairs.ts';
import { loadReceipt } from '../../eval/runner/receipt.ts';
import { startStubUpstream } from '../../eval/runner/stub-upstream.ts';
import { checkNegationPairs } from '../../eval/runner/validate-data.ts';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'negation-pairs-test-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Dataset counts, cues, SHA-256 digest & public safety ─────────

describe('50x2 negation-pairs dataset & loader', () => {
  const dataset = loadNegationPairsDataset();

  test('enforces exact 50x2 + 15 counts (25 explicit + 25 implicit + 15 distractors)', () => {
    expect(dataset.counts).toEqual(EXPECTED_COUNTS);
    expect(dataset.pairs).toHaveLength(50);
    expect(dataset.pairs.filter(p => p.kind === 'explicit_negation')).toHaveLength(25);
    expect(dataset.pairs.filter(p => p.kind === 'implicit_contradiction')).toHaveLength(25);
    expect(dataset.distractors).toHaveLength(15);

    const corpus = extractCorpusDocuments(dataset);
    const queries = extractPairwiseQueries(dataset);
    expect(corpus).toHaveLength(115);
    expect(new Set(corpus.map(d => d.id)).size).toBe(115);
    expect(queries).toHaveLength(100);
    expect(new Set(queries.map(q => q.id)).size).toBe(100);
    expect(queries.filter(q => q.polarity === 'affirmative')).toHaveLength(50);
    expect(queries.filter(q => q.polarity === 'negated')).toHaveLength(50);

    // Every pair is linked to at least one domain-matched distractor
    const coveredPairs = new Set(dataset.distractors.flatMap(d => d.related_pair_ids));
    expect(coveredPairs.size).toBe(50);
  });

  test('explicit negations carry explicit cues; implicit contradictions carry zero explicit negation tokens', () => {
    for (const pair of dataset.pairs) {
      if (pair.kind === 'explicit_negation') {
        expect(EXPLICIT_NEGATION_CUE_RE.test(pair.negated_doc)).toBe(true);
      } else {
        expect(IMPLICIT_FORBIDDEN_NEGATION_RE.test(pair.negated_doc)).toBe(false);
      }
    }
  });

  test('dataset SHA-256 digest is deterministic and catches tampering', () => {
    expect(dataset.dataset_sha256).toBe(computeDatasetSha256(dataset));
    expect(checkNegationPairs().failures).toEqual([]);

    const tampered: NegationPairsDataset = structuredClone(dataset);
    tampered.pairs[0]!.affirmative_doc = `${tampered.pairs[0]!.affirmative_doc} Extra sentence.`;
    expect(() => validateNegationPairsDataset(tampered)).toThrow(/dataset_sha256 mismatch/);
  });

  test('enforces public safety and rejects blocked fixture name token and PII', () => {
    // Verify committed corpus contains zero blocked fixture name tokens
    for (const doc of extractCorpusDocuments(dataset)) {
      expect(findBlockedFixtureTokens(doc.text)).toEqual([]);
    }
    for (const q of extractPairwiseQueries(dataset)) {
      expect(findBlockedFixtureTokens(q.query)).toEqual([]);
    }

    // Construct the blocked token from char codes so the literal string never lives in source
    const blockedToken = String.fromCharCode(83, 116, 101, 112, 104, 97, 110, 105, 101);
    const hits = findBlockedFixtureTokens(`Meeting notes with ${blockedToken} on Tuesday`);
    expect(hits).toHaveLength(1);
    expect(BLOCKED_FIXTURE_NAME_DIGESTS.has(hits[0]!)).toBe(true);

    const mutatedName: NegationPairsDataset = structuredClone(dataset);
    mutatedName.pairs[12]!.affirmative_doc = `${blockedToken} uses toasted sesame oil in weekday meal prep.`;
    mutatedName.dataset_sha256 = computeDatasetSha256(mutatedName);
    expect(() => validateNegationPairsDataset(mutatedName)).toThrow(DatasetValidationError);
    expect(() => validateNegationPairsDataset(mutatedName)).toThrow(/disallowed fixture name/);

    const mutatedPii: NegationPairsDataset = structuredClone(dataset);
    mutatedPii.distractors[0]!.text = 'Contact ops-lead@example.org for database schema migrations.';
    mutatedPii.dataset_sha256 = computeDatasetSha256(mutatedPii);
    expect(() => validateNegationPairsDataset(mutatedPii)).toThrow(/email-like/);
  });
});

// ─── 2. Pre-rerank candidate-pool coverage (Invariant #1) ────────────

describe('pre-rerank candidate-pool coverage invariant', () => {
  test('computes target, foil, and both-in-pool coverage separately per pair kind', () => {
    const queries: PairwiseQuery[] = [
      {
        id: 'np-01-q-pos', pair_id: 'np-01', pair_kind: 'explicit_negation', polarity: 'affirmative',
        domain: 'infra', entity: 'A', query: 'q1', target_doc_id: 'np-01-pos', foil_doc_id: 'np-01-neg',
      },
      {
        id: 'np-01-q-neg', pair_id: 'np-01', pair_kind: 'explicit_negation', polarity: 'negated',
        domain: 'infra', entity: 'A', query: 'q2', target_doc_id: 'np-01-neg', foil_doc_id: 'np-01-pos',
      },
      {
        id: 'np-26-q-pos', pair_id: 'np-26', pair_kind: 'implicit_contradiction', polarity: 'affirmative',
        domain: 'infra', entity: 'B', query: 'q3', target_doc_id: 'np-26-pos', foil_doc_id: 'np-26-neg',
      },
    ];
    const rank = (ids: string[]): RankedDoc[] =>
      ids.map((doc_id, idx) => ({ doc_id, score: 1 / (idx + 1), rank: idx + 1 }));

    const rrfRankings = new Map<string, RankedDoc[]>([
      ['np-01-q-pos', rank(['np-01-pos', 'np-01-neg', 'dist-01'])], // both in top-2
      ['np-01-q-neg', rank(['np-01-neg', 'dist-01', 'np-01-pos'])], // target only in top-2
      ['np-26-q-pos', rank(['dist-01', 'np-26-neg', 'np-26-pos'])], // foil only in top-2
    ]);
    const cosRankings = new Map<string, RankedDoc[]>([
      ['np-01-q-pos', rank(['np-01-pos', 'np-01-neg', 'dist-01'])],
      ['np-01-q-neg', rank(['np-01-pos', 'np-01-neg', 'dist-01'])],
      ['np-26-q-pos', rank(['np-26-pos', 'np-26-neg', 'dist-01'])],
    ]);

    const cov = computePreRerankCoverage(queries, rrfRankings, cosRankings, 2);
    expect(cov.measured_stage).toBe('pre_rerank');
    expect(cov.pool_k).toBe(2);
    expect(cov.rrf_pool.total).toBe(3);
    expect(cov.rrf_pool.target_in_pool).toBe(2);
    expect(cov.rrf_pool.foil_in_pool).toBe(2);
    expect(cov.rrf_pool.both_in_pool).toBe(1);
    expect(cov.rrf_pool.by_kind.explicit_negation.both_in_pool).toBe(1);
    expect(cov.rrf_pool.by_kind.implicit_contradiction.target_in_pool).toBe(0);
    expect(cov.raw_cosine_pool.both_in_pool).toBe(3);
  });

  test('measures pre-rerank coverage strictly before the first reranker invocation', async () => {
    const dataset = loadNegationPairsDataset();
    const embedder = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);
    const events: string[] = [];
    const baseReranker = createKeylessMockReranker();
    const spyReranker: Reranker = {
      model: baseReranker.model,
      mode: 'keyless',
      async rerank(query, documents) {
        if (!events.includes('first_rerank')) events.push('first_rerank');
        return baseReranker.rerank(query, documents);
      },
    };

    const res = await evaluateNegationPairsModel({
      dataset,
      embedder,
      reranker: spyReranker,
      poolK: 10,
      bootstrapDraws: 1000,
      onPreRerankCoverage(cov) {
        events.push(`pre_rerank:${cov.measured_stage}:${cov.pool_k}`);
      },
    });

    expect(events).toEqual(['pre_rerank:pre_rerank:10', 'first_rerank']);
    expect(res.pre_rerank_coverage.measured_stage).toBe('pre_rerank');
    expect(res.reranker_calls_succeeded).toBe(100);
  });
});

// ─── 3. Fail-closed abort on reranker fallback (Invariant #2) ────────

describe('fail-closed abort on fail-open reranker fallback', () => {
  const docs = ['Doc alpha', 'Doc beta', 'Doc gamma'];

  test('aborts on signaled fallback / degraded / passThrough / skipped flags', async () => {
    for (const flag of ['fallback', 'degraded', 'passThrough', 'skipped'] as const) {
      const badReranker: Reranker = {
        model: DEFAULT_RERANKER_MODEL,
        mode: 'keyless',
        async rerank() {
          return {
            model: DEFAULT_RERANKER_MODEL,
            results: docs.map((_, index) => ({ index, relevance_score: 0.5 })),
            [flag]: true,
            fallbackReason: `simulated ${flag}`,
          };
        },
      };
      await expect(runStrictRerank('np-01-q-pos', 'test query', docs, badReranker)).rejects.toMatchObject({
        name: 'RerankerFailOpenAbortError',
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        exitCode: RERANKER_FAIL_OPEN_EXIT_CODE,
        reason: 'fallback_signaled',
        queryId: 'np-01-q-pos',
      });
    }
  });

  test('aborts on empty result set, malformed item, duplicate index, NaN score, incomplete coverage, and thrown error', async () => {
    const cases: Array<{ label: string; expectedReason: string; reranker: Reranker }> = [
      {
        label: 'empty_result_set',
        expectedReason: 'empty_result_set',
        reranker: { model: DEFAULT_RERANKER_MODEL, mode: 'keyless', async rerank() { return { model: DEFAULT_RERANKER_MODEL, results: [] }; } },
      },
      {
        label: 'out_of_bounds_index',
        expectedReason: 'malformed_shape',
        reranker: { model: DEFAULT_RERANKER_MODEL, mode: 'keyless', async rerank() { return { model: DEFAULT_RERANKER_MODEL, results: [{ index: 99, relevance_score: 0.9 }] }; } },
      },
      {
        label: 'duplicate_index',
        expectedReason: 'malformed_shape',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: 0.9 }, { index: 0, relevance_score: 0.8 }, { index: 1, relevance_score: 0.7 }],
            };
          },
        },
      },
      {
        label: 'nan_score',
        expectedReason: 'malformed_shape',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: Number.NaN }, { index: 1, relevance_score: 0.5 }, { index: 2, relevance_score: 0.4 }],
            };
          },
        },
      },
      {
        label: 'incomplete_coverage',
        expectedReason: 'incomplete_coverage',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.4 }],
            };
          },
        },
      },
      {
        label: 'thrown_exception',
        expectedReason: 'provider_exception',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() { throw new Error('upstream socket hang up'); },
        },
      },
    ];

    for (const c of cases) {
      await expect(runStrictRerank('np-07-q-neg', 'test query', docs, c.reranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        exitCode: RERANKER_FAIL_OPEN_EXIT_CODE,
        reason: c.expectedReason,
        queryId: 'np-07-q-neg',
      });
    }
  });

  test('live HTTP adapters work against loopback stub upstream and abort fail-closed on HTTP 500 or empty data', async () => {
    const stub = await startStubUpstream();
    try {
      const dummyEnv = {
        VOYAGE_API_KEY: 'stub-voyage-token',
        OPENAI_API_KEY: 'stub-openai-token',
        VOYAGE_BASE_URL: `${stub.upstreams.voyage}/v1`,
        OPENAI_BASE_URL: `${stub.upstreams.openai}/v1`,
      };

      const voyageEmbedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], { env: dummyEnv });
      const openaiEmbedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['text-embedding-3-large@1536'], { env: dummyEnv });
      const vVecs = await voyageEmbedder.embed(['hello world', 'goodbye world'], 'document');
      const oVecs = await openaiEmbedder.embed(['hello world'], 'query');
      expect(vVecs).toHaveLength(2);
      expect(vVecs[0]).toHaveLength(1024);
      expect(oVecs).toHaveLength(1);
      expect(oVecs[0]).toHaveLength(1536);

      const liveReranker = createLiveVoyageReranker({ env: dummyEnv });
      const okScores = await runStrictRerank('np-01-q-pos', 'hello', docs, liveReranker);
      expect(okScores.size).toBe(3);

      // Force HTTP 500 from loopback stub -> must abort fail-closed with RERANKER_FAIL_OPEN_ABORT
      stub.respond('voyage.rerank', () => ({ status: 500, body: { error: 'backend overloaded' } }));
      await expect(runStrictRerank('np-02-q-pos', 'hello', docs, liveReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'http_error',
        queryId: 'np-02-q-pos',
      });

      // Force empty data[] -> must abort fail-closed (never pass through baseline!)
      stub.respond('voyage.rerank', () => ({ status: 200, body: { object: 'list', data: [], model: 'rerank-3-lite' } }));
      await expect(runStrictRerank('np-03-q-neg', 'hello', docs, liveReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'empty_result_set',
        queryId: 'np-03-q-neg',
      });

      // Missing API key -> must abort fail-closed before issuing any request
      const noKeyReranker = createLiveVoyageReranker({ env: { VOYAGE_BASE_URL: `${stub.upstreams.voyage}/v1` } });
      await expect(runStrictRerank('np-04-q-pos', 'hello', docs, noKeyReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'missing_api_key',
        queryId: 'np-04-q-pos',
      });
    } finally {
      stub.close();
    }
  });
});

// ─── 4. Cosine percentiles & S9 { min, max } band sweep math ─────────

describe('cosine distribution & S9 band calibration math', () => {
  test('computes exact cosine similarity and percentiles', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 10);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10);
    expect(cosineSimilarity([3, 4], [6, 8])).toBeCloseTo(1, 10);

    const vals = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
    const dist = summarizeCosineDistribution(vals);
    expect(dist.n).toBe(10);
    expect(dist.min).toBe(0.1);
    expect(dist.p50).toBe(0.55);
    expect(dist.p90).toBe(0.91);
    expect(dist.max).toBe(1.0);
    expect(dist.mean).toBe(0.55);
  });

  test('inCosineBand applies half-open [min, max) semantics and unbounded [min, null)', () => {
    expect(inCosineBand(0.80, SHIPPED_S9_BAND)).toBe(true);
    expect(inCosineBand(0.799, SHIPPED_S9_BAND)).toBe(false);
    expect(inCosineBand(0.999, SHIPPED_S9_BAND)).toBe(true);

    expect(inCosineBand(0.40, DOOBIDOO_PROPOSED_BAND)).toBe(true);
    expect(inCosineBand(0.749, DOOBIDOO_PROPOSED_BAND)).toBe(true);
    expect(inCosineBand(0.75, DOOBIDOO_PROPOSED_BAND)).toBe(false); // upper bound exclusive
  });

  test('sweepS9Bands separates high-cosine explicit negations, mid-cosine implicit contradictions, and low-cosine distractors', () => {
    // Build synthetic 2D unit vectors with exact controlled angles:
    //   explicit pair (p1): cos = 0.88 (dropped by [0.40, 0.75), kept by [0.55, null))
    //   implicit pair (p2): cos = 0.62 (dropped by [0.80, null), kept by [0.55, null))
    //   distractor (d1):    cos ~ 0.20 against p1/p2 docs (below 0.55)
    const unit = (angleRad: number): number[] => [Math.cos(angleRad), Math.sin(angleRad)];
    const pair1: NegationMinimalPair = {
      id: 'np-01', kind: 'explicit_negation', domain: 'd', entity: 'E1',
      affirmative_doc_id: 'np-01-pos', affirmative_doc: 'a', negated_doc_id: 'np-01-neg', negated_doc: 'b',
      affirmative_query_id: 'np-01-q-pos', affirmative_query: 'qa', negated_query_id: 'np-01-q-neg', negated_query: 'qb',
      contrast_cue: 'c',
    };
    const pair2: NegationMinimalPair = {
      id: 'np-02', kind: 'implicit_contradiction', domain: 'd', entity: 'E2',
      affirmative_doc_id: 'np-02-pos', affirmative_doc: 'c', negated_doc_id: 'np-02-neg', negated_doc: 'd',
      affirmative_query_id: 'np-02-q-pos', affirmative_query: 'qc', negated_query_id: 'np-02-q-neg', negated_query: 'qd',
      contrast_cue: 'c',
    };
    const docs: CorpusDocument[] = [
      { id: 'np-01-pos', text: 'a', role: 'affirmative', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'd', entity: 'E1' },
      { id: 'np-01-neg', text: 'b', role: 'negated', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'd', entity: 'E1' },
      { id: 'np-02-pos', text: 'c', role: 'affirmative', pair_id: 'np-02', pair_kind: 'implicit_contradiction', domain: 'd', entity: 'E2' },
      { id: 'np-02-neg', text: 'd', role: 'negated', pair_id: 'np-02', pair_kind: 'implicit_contradiction', domain: 'd', entity: 'E2' },
      { id: 'dist-01', text: 'x', role: 'distractor', pair_id: null, pair_kind: null, domain: 'd', entity: 'E1' },
    ];
    // Place pairs in orthogonal 5D subspaces so cross-pair similarity is 0 and distractor cos <= 0.20
    const docVectors = new Map<string, readonly number[]>([
      ['np-01-pos', [1, 0, 0, 0, 0]],
      ['np-01-neg', [0.88, Math.sqrt(1 - 0.88 ** 2), 0, 0, 0]],
      ['np-02-pos', [0, 0, 1, 0, 0]],
      ['np-02-neg', [0, 0, 0.62, Math.sqrt(1 - 0.62 ** 2), 0]],
      ['dist-01', [0.20, 0, 0.20, 0, Math.sqrt(1 - 0.08)]],
    ]);

    const explicitSims = [cosineSimilarity(docVectors.get('np-01-pos')!, docVectors.get('np-01-neg')!)];
    const implicitSims = [cosineSimilarity(docVectors.get('np-02-pos')!, docVectors.get('np-02-neg')!)];
    const hardDistractorSims = [
      cosineSimilarity(docVectors.get('np-01-pos')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-01-neg')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-02-pos')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-02-neg')!, docVectors.get('dist-01')!),
    ];
    expect(unit(0)).toEqual([1, 0]);

    const sweep = sweepS9Bands({
      explicitSims,
      implicitSims,
      hardDistractorSims,
      allDistractorSims: hardDistractorSims,
      corpusDocs: docs,
      docVectors,
      pairs: [pair1, pair2],
    });

    // Shipped [0.80, null) catches explicit (0.88) and misses implicit (0.62) -> 50% recall
    expect(sweep.shipped_default.explicit_recall).toBe(1);
    expect(sweep.shipped_default.implicit_recall).toBe(0);
    expect(sweep.shipped_default.contradiction_recall).toBe(0.5);

    // Doobidoo [0.40, 0.75) catches implicit (0.62) and DROPS explicit (0.88) -> 50% recall
    expect(sweep.doobidoo_proposed.explicit_recall).toBe(0);
    expect(sweep.doobidoo_proposed.implicit_recall).toBe(1);
    expect(sweep.doobidoo_proposed.contradiction_recall).toBe(0.5);

    // Optimal band achieves 100% recall, 0% hard-distractor FPR, F1=1, F2=1, max=null (unbounded above!)
    expect(sweep.recommended_f1.contradiction_recall).toBe(1);
    expect(sweep.recommended_f1.hard_distractor_fpr).toBe(0);
    expect(sweep.recommended_f1.f1).toBe(1);
    expect(sweep.recommended_f1.band.max).toBeNull();
    expect(sweep.recommended_f1.band.min).toBe(0.6);
    expect(sweep.recommended_f1.s9_limit5_partner_recall).toBe(1);

    // Verify evaluateS9Band directly matches
    const direct = evaluateS9Band({
      band: { min: 0.60, max: null },
      explicitSims,
      implicitSims,
      hardDistractorSims,
      allDistractorSims: hardDistractorSims,
      corpusDocs: docs,
      docVectors,
      pairs: [pair1, pair2],
    });
    expect(direct.f2).toBe(1);
  });
});

// ─── 5. Pairwise accuracy, Wilson CI, paired CI & McNemar p-value ────

describe('pairwise accuracy & paired statistical contrasts', () => {
  test('Wilson interval and exact McNemar + cluster-bootstrap paired CI match analytical values', () => {
    const [lo, hi] = wilsonInterval(80, 100);
    expect(lo).toBeGreaterThan(0.71);
    expect(lo).toBeLessThan(0.72);
    expect(hi).toBeGreaterThan(0.86);
    expect(hi).toBeLessThan(0.87);

    // 50 minimal pairs x 2 polarities = 100 decisions:
    // Baseline gets 80/100; treatment flips 10 pairs' negated query from 0 -> 1 (10 wins, 0 losses)
    const decisions: PairwiseDecisionRecord[] = [];
    for (let i = 1; i <= 50; i++) {
      const pid = `np-${String(i).padStart(2, '0')}`;
      const kind = i <= 25 ? 'explicit_negation' : 'implicit_contradiction';
      const baseNeg: 0 | 1 = i <= 20 ? 0 : 1;
      const rerankNeg: 0 | 1 = i <= 10 ? 1 : baseNeg; // 10 strict wins, 0 losses
      decisions.push({
        query_id: `${pid}-q-pos`, pair_id: pid, pair_kind: kind, polarity: 'affirmative',
        target_doc_id: `${pid}-pos`, foil_doc_id: `${pid}-neg`,
        pre_rerank_rrf_target_in_pool: true, pre_rerank_rrf_foil_in_pool: true, pre_rerank_rrf_both_in_pool: true,
        raw_cosine_target: 0.9, raw_cosine_foil: 0.8, raw_cosine_correct: 1,
        rrf_target_rank: 1, rrf_foil_rank: 2, rrf_correct: 1,
        rerank_target_rank: 1, rerank_foil_rank: 2, rerank_target_score: 0.95, rerank_foil_score: 0.4, rerank_correct: 1,
      });
      decisions.push({
        query_id: `${pid}-q-neg`, pair_id: pid, pair_kind: kind, polarity: 'negated',
        target_doc_id: `${pid}-neg`, foil_doc_id: `${pid}-pos`,
        pre_rerank_rrf_target_in_pool: true, pre_rerank_rrf_foil_in_pool: true, pre_rerank_rrf_both_in_pool: true,
        raw_cosine_target: baseNeg ? 0.9 : 0.7, raw_cosine_foil: 0.8, raw_cosine_correct: baseNeg,
        rrf_target_rank: baseNeg ? 1 : 2, rrf_foil_rank: baseNeg ? 2 : 1, rrf_correct: baseNeg,
        rerank_target_rank: rerankNeg ? 1 : 2, rerank_foil_rank: rerankNeg ? 2 : 1,
        rerank_target_score: rerankNeg ? 0.95 : 0.3, rerank_foil_score: 0.5, rerank_correct: rerankNeg,
      });
    }

    const contrast = computePairedContrast(
      decisions,
      d => d.raw_cosine_correct,
      d => d.rerank_correct,
      { seed: 20261206, draws: 2000 },
    );
    expect(contrast.n_decisions).toBe(100);
    expect(contrast.n_clusters).toBe(50);
    expect(contrast.mean_a).toBe(0.8);
    expect(contrast.mean_b).toBe(0.9);
    expect(contrast.delta).toBe(0.1);
    expect(contrast.mcnemar.wins).toBe(10);
    expect(contrast.mcnemar.losses).toBe(0);
    // Exact two-sided binomial p for 10 wins / 0 losses = 2 * 0.5^10 = 0.001953125
    expect(contrast.mcnemar.p_two_sided).toBeCloseTo(2 / 1024, 5);
    expect(contrast.ci95).not.toBeNull();
    expect(contrast.ci95![0]).toBeGreaterThan(0);
    expect(contrast.ci95![1]).toBeLessThanOrEqual(0.2);
  });
});

// ─── 6. CLI guards, paid-window enforcement & keyless E2E run ────────

describe('CLI guards, paid-window enforcement & keyless E2E', () => {
  test('rejects unknown flags, suspended/unsupported models, and live --simulate-reranker-fallback', () => {
    expect(() => parseNegationPairsCli(['--keyles'])).toThrow(/unknown flag/);
    expect(() => parseNegationPairsCli(['--keyless', '--models', 'gpt-4o'])).toThrow(/unsupported embedding model/);
    expect(() => parseNegationPairsCli(['--keyless', '--models', 'gpt-6.2-sol'])).toThrow(/unsupported embedding model/);
    expect(() => parseNegationPairsCli(['--keyless', '--reranker', 'openai:gpt-4o-mini'])).toThrow(/unsupported --reranker/);
    expect(() => parseNegationPairsCli(['--simulate-reranker-fallback', 'empty_result_set'])).toThrow(/only allowed with --keyless/);
  });

  test('refuses live mode without --paid-window, --window-cap-usd, and open --budget-run-id within cap', async () => {
    const outDir = join(tmpRoot, 'paid-refused');
    // Missing paid-window & budget-run-id -> exit 2
    expect(await runCli(['--output', outDir])).toBe(2);

    // Open a ledger run whose cap exceeds --window-cap-usd -> exit 2
    const ledgerPath = join(tmpRoot, 'test-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'unit test cap' });
    const run = BudgetRun.open({ runner: 'negation-pairs-test', budgetUsd: 10, estimateUsd: 1, ledgerPath });
    try {
      const code = await runCli([
        '--output', outDir,
        '--paid-window', 'np-test-unit',
        '--window-cap-usd', '5',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(2);
    } finally {
      run.close();
    }
  });

  test('keyless E2E run makes zero network calls, writes valid v2 receipt, report.json, and clean summary.md', async () => {
    const outDir = join(tmpRoot, 'keyless-e2e');
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('keyless run must never invoke fetch');
    }) as unknown as typeof fetch;

    try {
      const code = await runCli(['--keyless', '--output', outDir, '--bootstrap-draws', '1000']);
      expect(code).toBe(0);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const receiptFile = join(outDir, 'receipt.json');
    const reportFile = join(outDir, 'report.json');
    const summaryFile = join(outDir, 'summary.md');
    expect(existsSync(receiptFile)).toBe(true);
    expect(existsSync(reportFile)).toBe(true);
    expect(existsSync(summaryFile)).toBe(true);

    const receipt = loadReceipt(receiptFile);
    expect(receipt.run_status).toBe('completed');
    expect(receipt.verdict).toBe('pass');
    expect(receipt.n_total).toBe(200);
    expect(receipt.n_scored).toBe(200);
    expect(receipt.cost?.usd).toBe(0);

    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    expect(report.invariants.pre_rerank_coverage_measured).toBe(true);
    expect(report.invariants.reranker_fail_open_aborted).toBe(false);
    expect(report.invariants.reranker_fallbacks_observed).toBe(0);
    expect(report.invariants.reranker_calls_succeeded).toBe(200);
    expect(Object.keys(report.models)).toEqual(['voyage-4@1024', 'text-embedding-3-large@1536']);

    const summaryMd = readFileSync(summaryFile, 'utf8');
    expect(summaryMd).toBe(renderSummaryMarkdown(report));
    expect(summaryMd).toContain('voyage-4@1024');
    expect(summaryMd).toContain('text-embedding-3-large@1536');
    expect(summaryMd).toContain('voyage:rerank-3-lite');
    // Public repo hygiene (R79): zero dollar figures in summary markdown
    expect(summaryMd).not.toMatch(/\$\s?\d/);
  });

  test('keyless E2E run aborts fail-closed with exit code 3 and error receipt on simulated reranker fallback', async () => {
    const outDir = join(tmpRoot, 'keyless-abort');
    const code = await runCli([
      '--keyless',
      '--output', outDir,
      '--bootstrap-draws', '1000',
      '--simulate-reranker-fallback', 'fallback_signaled',
    ]);
    expect(code).toBe(RERANKER_FAIL_OPEN_EXIT_CODE);

    const receipt = loadReceipt(join(outDir, 'receipt.json'));
    expect(receipt.run_status).toBe('error');
    expect(receipt.verdict).toBeUndefined();
    expect(receipt.n_scored).toBe(0);
    expect(receipt.errors[0]?.message).toContain(RERANKER_FAIL_OPEN_ABORT_CODE);
    expect((receipt.data as Record<string, unknown>)?.abort_code).toBe(RERANKER_FAIL_OPEN_ABORT_CODE);
    expect(existsSync(join(outDir, 'report.json'))).toBe(false);
  });
});

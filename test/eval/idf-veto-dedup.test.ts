import { describe, test, expect, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimsDiverge as gbrainClaimsDiverge,
  EXPLICIT_DUPLICATE_THRESHOLD,
  NEAR_DUPLICATE_THRESHOLD,
  SAME_PAGE_REWORDING_THRESHOLD,
} from '../../node_modules/gbrain/src/core/facts/capture-dedup.ts';
import {
  COMMITTED_DATASET_SHA256,
  DISTINCT_STRATA,
  EXPECTED_COUNTS,
  EXPECTED_STRATUM_COUNTS,
  IdfVetoDatasetValidationError,
  PARAPHRASE_STRATA,
  STEP1_TARGETED_STRATA,
  STEP2_GAP_STRATA,
  computeDatasetSha256,
  extractUniqueClaimTexts,
  loadIdfVetoDataset,
  validateIdfVetoDataset,
} from '../../eval/benchmarks/idf-veto-dedup/loader.ts';
import { BudgetRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  ARM_IDS,
  EMBEDDING_MODEL_SPECS,
  LIVE_GBRAIN_THRESHOLDS,
  MAX_DF_SWEEP,
  THRESHOLD_KEYS,
  arm1BaselineDiverges,
  arm2NarrowTechnicalDiverges,
  arm3Step1FullDiverges,
  alignedSlotDiverges,
  arm4CorpusIdfDiverges,
  assertSecureProviderBaseUrl,
  buildBackgroundDfIndex,
  buildPublicRedactedReceipt,
  buildVerdictHandoff,
  computeWilsonRate,
  deriveOverallVerdict,
  pathsOverlap,
  publishBenchmarkArtifacts,
  cosineSimilarity,
  createKeylessEmbedder,
  createLiveEmbedder,
  evaluateThresholdSlice,
  fellegiSunterIdf,
  idfVetoFires,
  isNarrowTechnicalToken,
  isTitleCaseSentence,
  parseIdfVetoCli,
  renderSummaryMarkdown,
  runCli,
  runIdfVetoBenchmark,
  sanitizeDiagnosticCode,
  summarizeCosineDistribution,
  summarizeHttpErrorSafely,
  tokenizeForVeto,
  validateResumeCheckpointsDir,
  wilsonInterval,
  type BenchmarkRunReport,
  type ThresholdKey,
} from '../../eval/runner/idf-veto-dedup.ts';
import { loadReceipt } from '../../eval/runner/receipt.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('sb2-02 idf-veto-dedup dataset and strict loader', () => {
  test('committed dataset validates cleanly with exact counts, strata, SHA-256, and high-DF background tokens', () => {
    const ds = loadIdfVetoDataset();
    expect(ds.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(computeDatasetSha256(ds)).toBe(COMMITTED_DATASET_SHA256);
    expect(ds.counts.pairs_total).toBe(EXPECTED_COUNTS.pairs_total);
    expect(ds.counts.distinct_pairs).toBe(EXPECTED_COUNTS.distinct_pairs);
    expect(ds.counts.true_paraphrase_pairs).toBe(EXPECTED_COUNTS.true_paraphrase_pairs);
    expect(ds.counts.negative_control_pairs).toBe(EXPECTED_COUNTS.negative_control_pairs);
    expect(ds.counts.background_facts).toBe(EXPECTED_COUNTS.background_facts);
    expect(ds.counts.strata).toEqual(EXPECTED_STRATUM_COUNTS);
    expect(extractUniqueClaimTexts(ds).length).toBeGreaterThanOrEqual(450);

    const bgIndex = buildBackgroundDfIndex(ds.background_corpus);
    expect(bgIndex.docCount).toBe(600);
    for (const tok of ['postgres', 'sqlite', 'stripe', 'adyen', 'lisbon', 'porto', 'approved', 'rejected']) {
      expect(bgIndex.dfMap.get(tok) ?? 0).toBeGreaterThanOrEqual(6);
    }
    expect(bgIndex.dfMap.get('beryllium') ?? 0).toBe(0);
    expect(bgIndex.dfMap.get('kestrel') ?? 0).toBe(0);
  });

  test('loader rejects tampered SHA-256, duplicate pairs, and R79 spend literals', () => {
    const ds = loadIdfVetoDataset();
    const tampered = structuredClone(ds);
    tampered.pairs[0]!.claim_a = 'Tampered claim text without updating digest';
    expect(() => validateIdfVetoDataset(tampered)).toThrow(IdfVetoDatasetValidationError);

    const r79Bad = structuredClone(ds);
    r79Bad.pairs[0]!.notes = 'Spend note with ' + '$' + '50 cap';
    r79Bad.dataset_sha256 = computeDatasetSha256(r79Bad);
    expect(() => validateIdfVetoDataset(r79Bad)).toThrow('disallowed spend/currency token');

    const sameClaims = structuredClone(ds);
    sameClaims.pairs[0]!.claim_b = sameClaims.pairs[0]!.claim_a;
    sameClaims.dataset_sha256 = computeDatasetSha256(sameClaims);
    expect(() => validateIdfVetoDataset(sameClaims)).toThrow(/claim_a and claim_b must differ/);
  });
});

describe('sb2-02 4-arm veto rules matching pinned gbrain and autoplan §4.1', () => {
  test('Arm 1 delegates directly to pinned node_modules/gbrain claimsDiverge and thresholds', () => {
    expect(LIVE_GBRAIN_THRESHOLDS.same_page_shadow).toBe(SAME_PAGE_REWORDING_THRESHOLD);
    expect(LIVE_GBRAIN_THRESHOLDS.capture_near_duplicate).toBe(NEAR_DUPLICATE_THRESHOLD);
    expect(LIVE_GBRAIN_THRESHOLDS.consolidate_untyped).toBe(EXPLICIT_DUPLICATE_THRESHOLD);

    const samples: Array<[string, string]> = [
      ['Alice enables caching', 'Alice does not enable caching'],
      ['The office moved to Lisbon', 'The office moved to Porto'],
      ['Temp dropped to -5 C', 'Temp reached 5 C'],
      ['Service calls acme-api', 'Service calls acme-plugin'],
      ['Container pins v7.1', 'Container pins v6.1'],
    ];
    for (const [a, b] of samples) {
      expect(arm1BaselineDiverges(a, b).diverges).toBe(gbrainClaimsDiverge(a, b));
    }
    expect(arm1BaselineDiverges('Temp dropped to -5 C', 'Temp reached 5 C').diverges).toBe(false);
    expect(arm1BaselineDiverges('Alice Example lives in Lisbon', 'Alice Example lives in Porto').diverges).toBe(false);
  });

  test('Arm 2 catches signed numbers, operators, narrow tech identifiers, and aligned slots without plain-prose false vetoes', () => {
    // Signed numbers
    expect(arm2NarrowTechnicalDiverges('Temp dropped to -5 C', 'Temp reached 5 C')).toMatchObject({
      diverges: true,
      reason: 'signed_number',
    });
    expect(arm2NarrowTechnicalDiverges('Margin shifted by -10%', 'Margin grew by 10%')).toMatchObject({
      diverges: true,
      reason: 'signed_number',
    });

    // Position-anchored operators (spaced, tight, swapped) and prose arrow non-trigger
    expect(arm2NarrowTechnicalDiverges('retries > 0 in prod', 'retries < 0 in prod')).toMatchObject({
      diverges: true,
      reason: 'comparison_operator',
    });
    expect(arm2NarrowTechnicalDiverges('invariant x<y holds', 'invariant x>y holds')).toMatchObject({
      diverges: true,
      reason: 'comparison_operator',
    });
    expect(
      arm2NarrowTechnicalDiverges('Retries > 0; failures 0 after deploy', 'Retries 0; failures > 0 after deploy'),
    ).toMatchObject({ diverges: true, reason: 'comparison_operator' });
    expect(arm2NarrowTechnicalDiverges('Data flows raw -> cleaned', 'Data moves raw -> cleaned').diverges).toBe(false);

    // Narrow technical identifiers + explicit prose exclusions
    expect(arm2NarrowTechnicalDiverges('Calls acme-api daily', 'Calls acme-plugin daily')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });
    expect(arm2NarrowTechnicalDiverges('Code lives in src/auth.ts', 'Code lives in src/billing.ts')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });
    expect(arm2NarrowTechnicalDiverges('Parser written in C++', 'Parser written in C')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });
    expect(arm2NarrowTechnicalDiverges('Uses fetchUser on mount', 'Uses fetchOrg on mount')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });
    expect(arm2NarrowTechnicalDiverges('Notice applies to US entity', 'Notice applies to us directly')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });
    expect(arm2NarrowTechnicalDiverges('Build v1.0-alpha ships', 'Build v1.0-beta ships')).toMatchObject({
      diverges: true,
      reason: 'technical_identifier',
    });

    // Plain English hyphens and excluded acronyms/slash-prose MUST NOT trigger Arm 2
    for (const tok of ['follow-up', 'real-time', 'co-founder', 'well-known', 'OK', 'AM', 'PM', 'and/or', 'either/or', 'w/', 'n/a', '12/06/2026']) {
      expect(isNarrowTechnicalToken(tok)).toBe(false);
    }
    expect(arm2NarrowTechnicalDiverges('Send follow-up notes', 'Send recap notes').diverges).toBe(false);
    expect(arm2NarrowTechnicalDiverges('Shows real-time latency', 'Shows live latency').diverges).toBe(false);
    expect(arm2NarrowTechnicalDiverges('Status looks OK today', 'Status looks healthy today').diverges).toBe(false);
    expect(arm2NarrowTechnicalDiverges('Use email and/or chat', 'Use email or chat').diverges).toBe(false);

    // Aligned paired slots (including swapped slots) and non-trigger on article "a" / pronoun "I"
    expect(arm2NarrowTechnicalDiverges('Scheduled Invoice A today', 'Scheduled Invoice B today')).toMatchObject({
      diverges: true,
      reason: 'aligned_slot_label',
    });
    expect(alignedSlotDiverges(tokenizeForVeto('Closed Fund I early'), tokenizeForVeto('Closed Fund II early'))).not.toBeNull();
    expect(arm2NarrowTechnicalDiverges('Closed Fund I early', 'Closed Fund II early').diverges).toBe(true);
    expect(
      arm2NarrowTechnicalDiverges('Invoice A maps to Region B', 'Invoice B maps to Region A'),
    ).toMatchObject({ diverges: true, reason: 'aligned_slot_label' });
    expect(arm2NarrowTechnicalDiverges('I need a break', 'I want a rest').diverges).toBe(false);
  });

  test('Arm 3 catches mid-sentence proper nouns with subject-aware Title-Case guard', () => {
    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example lives in Lisbon'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example prefers Stripe'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('Alice Example is at Goldman Sachs'))).toBe(false);
    expect(isTitleCaseSentence(tokenizeForVeto('The Office Moved To Lisbon'))).toBe(true);
    expect(isTitleCaseSentence(tokenizeForVeto('The Migration of Data to Postgres'))).toBe(true);
    expect(isTitleCaseSentence(tokenizeForVeto('Audit Records Remain Stored in Archive'))).toBe(true);

    expect(arm3Step1FullDiverges('Alice Example lives in Lisbon', 'Alice Example lives in Porto')).toMatchObject({
      diverges: true,
      reason: 'mid_sentence_proper_noun',
    });
    expect(arm3Step1FullDiverges('Alice Example prefers Stripe', 'Alice Example prefers Adyen')).toMatchObject({
      diverges: true,
      reason: 'mid_sentence_proper_noun',
    });
    expect(arm3Step1FullDiverges('Backend runs on Postgres', 'Backend runs on SQLite')).toMatchObject({
      diverges: true,
      reason: 'mid_sentence_proper_noun',
    });
    // Shared proper noun paraphrase must not veto
    expect(arm3Step1FullDiverges('Alice Example lives in Lisbon', 'Alice Example resides in Lisbon').diverges).toBe(false);
    expect(arm3Step1FullDiverges('Lisbon hosts the summit', 'The summit takes place in Lisbon').diverges).toBe(false);
    // Title-Case paraphrase must not veto
    expect(
      arm3Step1FullDiverges('The Team Ships Weekly Product Updates', 'The Team Releases Weekly Product Updates').diverges,
    ).toBe(false);
    // Step-2-gap strata are missed by Arm 3
    expect(
      arm3Step1FullDiverges('The alloy uses beryllium for stiffness', 'The alloy uses vanadium for stiffness').diverges,
    ).toBe(false);
    expect(
      arm3Step1FullDiverges('Kestrel handles parcel sorting', 'Osprey handles parcel sorting').diverges,
    ).toBe(false);
  });

  test('Arm 4 pure Fellegi-Sunter corpus-IDF respects minCorpusN=50, stopwords, saturation, and maxDf', () => {
    // Cold-start gate: N < 50 never fires
    expect(idfVetoFires('uses beryllium', 'uses vanadium', 49, () => 0, { maxDf: 2 }).diverges).toBe(false);
    // Above minCorpusN=50: unseen token (df=0) gets maximal IDF and fires
    expect(idfVetoFires('uses beryllium', 'uses vanadium', 600, () => 0, { maxDf: 2 })).toMatchObject({
      diverges: true,
      reason: 'corpus_idf_rare_token',
    });
    // Stopwords are exempt even at df=0
    expect(idfVetoFires('runs in prod', 'runs on prod', 600, () => 0, { maxDf: 2 }).diverges).toBe(false);
    // Saturating cap=maxDf+1 is mathematically equivalent to uncapped DF
    for (const maxDf of MAX_DF_SWEEP) {
      for (const df of [0, 1, 2, 3, 4, 5, 6, 10]) {
        const sat = idfVetoFires('uses beryllium', 'uses vanadium', 600, () => df, { maxDf, saturate: true }).diverges;
        const raw = idfVetoFires('uses beryllium', 'uses vanadium', 600, () => df, { maxDf, saturate: false }).diverges;
        expect(sat).toBe(raw);
        expect(sat).toBe(df <= maxDf);
      }
    }
    expect(fellegiSunterIdf(0, 600)).toBeGreaterThan(fellegiSunterIdf(3, 600));

    const ds = loadIdfVetoDataset();
    const bgIndex = buildBackgroundDfIndex(ds.background_corpus);
    expect(
      arm4CorpusIdfDiverges('The alloy uses beryllium', 'The alloy uses vanadium', bgIndex, 2),
    ).toMatchObject({ diverges: true, reason: 'corpus_idf_rare_token' });
    // Common-word negative control remains unvetoed even at maxDf=5
    expect(
      arm4CorpusIdfDiverges('Contract was approved by finance', 'Contract was rejected by finance', bgIndex, 5).diverges,
    ).toBe(false);
  });
});

describe('math helpers, safety guards, and keyless/governance CLI behavior', () => {
  test('summarizeCosineDistribution computes true 0-100 percentiles and wilsonInterval bounds are valid', () => {
    const arr = Array.from({ length: 101 }, (_, i) => i / 100);
    const dist = summarizeCosineDistribution(arr);
    expect(dist.min).toBe(0);
    expect(dist.p5).toBeCloseTo(0.05, 6);
    expect(dist.p10).toBeCloseTo(0.10, 6);
    expect(dist.p25).toBeCloseTo(0.25, 6);
    expect(dist.p50).toBeCloseTo(0.50, 6);
    expect(dist.p75).toBeCloseTo(0.75, 6);
    expect(dist.p90).toBeCloseTo(0.90, 6);
    expect(dist.p95).toBeCloseTo(0.95, 6);
    expect(dist.max).toBe(1);
    expect(dist.mean).toBeCloseTo(0.5, 6);

    const [lo, hi] = wilsonInterval(94, 94);
    expect(lo!).toBeGreaterThan(0.95);
    expect(hi).toBe(1);
    expect(wilsonInterval(0, 0)).toEqual([null, null]);
    expect(computeWilsonRate(0, 0)).toEqual({ count: 0, total: 0, rate: null, ci_low: null, ci_high: null });
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6);
  });

  test('URL security check, diagnostic code allowlist, and secret-redacting HTTP error summary', async () => {
    expect(() => assertSecureProviderBaseUrl('http://api.openai.com/v1', 'OPENAI')).toThrow('https://');
    expect(assertSecureProviderBaseUrl('http://127.0.0.1:9999', 'LOCAL').isLoopback).toBe(true);
    expect(assertSecureProviderBaseUrl('https://api.voyageai.com/v1', 'VOYAGE').isLoopback).toBe(false);

    expect(sanitizeDiagnosticCode('rate_limit_exceeded')).toBe('rate_limit_exceeded');
    expect(sanitizeDiagnosticCode('arbitrary_secret_value')).toBeNull();

    const fakeSecret = ['sentinel', 'redaction', 'marker'].join('_');
    const resp = new Response(
      JSON.stringify({ error: { code: 'rate_limit_exceeded', message: `failed for ${fakeSecret}` } }),
      { status: 429, statusText: 'Too Many Requests', headers: { 'content-type': 'application/json' } },
    );
    const summary = await summarizeHttpErrorSafely(resp);
    expect(summary).toContain('HTTP 429');
    expect(summary).toContain('rate_limit_exceeded');
    expect(summary).not.toContain(fakeSecret);
  });

  test('live embedder refuses custom remote fetchImpl and refuses globalThis.fetch without active paid guard (including loopback proxies)', async () => {
    const emb = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: ['unit', 'sentinel'].join('-') },
      baseUrl: 'https://api.voyageai.com/v1',
    });
    await expect(emb.embed(['hello world'])).rejects.toThrow(/paid request guard is not active/);

    // Loopback URL without fetchImpl or allowUnmeteredLoopbackTest is refused upfront (unmetered proxy guard)
    expect(() =>
      createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
        env: { VOYAGE_API_KEY: ['unit', 'sentinel'].join('-') },
        baseUrl: 'http://127.0.0.1:9999',
      }),
    ).toThrow(/budget-ledger does not meter loopback/);

    // Even with allowUnmeteredLoopbackTest: true, globalThis.fetch still requires active paid guard
    const loopbackTestEmb = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: ['unit', 'sentinel'].join('-') },
      baseUrl: 'http://127.0.0.1:9999',
      allowUnmeteredLoopbackTest: true,
    });
    await expect(loopbackTestEmb.embed(['hello world'])).rejects.toThrow(/paid request guard is not active/);

    // Custom transport on remote URL must be refused upfront so callers cannot bypass globalThis.fetch guard
    const dummyFetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    expect(() =>
      createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
        env: { VOYAGE_API_KEY: ['unit', 'sentinel'].join('-') },
        baseUrl: 'https://api.voyageai.com/v1',
        fetchImpl: dummyFetch,
      }),
    ).toThrow(/custom fetchImpl is restricted to loopback/);
  });

  test('keyless CLI runs end to end with blanked keys and refuses to overwrite an existing paid directory or locked directory', async () => {
    const outDir = makeTmp('idf-veto-keyless-');
    const savedVoyage = process.env.VOYAGE_API_KEY;
    const savedOpenAi = process.env.OPENAI_API_KEY;
    try {
      delete process.env.VOYAGE_API_KEY;
      delete process.env.OPENAI_API_KEY;

      const code = await runCli(['--keyless', '--output', outDir]);
      expect(code).toBe(0);
      const receipt = loadReceipt(join(outDir, 'receipt.json'));
      expect(receipt.category).toBe('idf-veto-dedup-ci');
      expect(receipt.publishable).toBe(false);
      expect(receipt.n_total).toBe(500);
      expect(receipt.n_scored).toBe(500);
      expect(existsSync(join(outDir, 'report.json'))).toBe(true);
      expect(existsSync(join(outDir, 'summary.md'))).toBe(true);
      expect(existsSync(join(outDir, '.idf-veto-dedup.lock'))).toBe(false);

      // Keyless allows replacing its own prior keyless output directory
      expect(await runCli(['--keyless', '--output', outDir])).toBe(0);

      // Keyless refuses to overwrite a paid directory or ANY foreign benchmark receipt (positive-ownership allowlist)
      const paidDir = makeTmp('idf-veto-paid-protect-');
      writeFileSync(join(paidDir, 'receipt.json'), JSON.stringify({ category: 'idf-veto-dedup', publishable: true }), 'utf8');
      expect(await runCli(['--keyless', '--output', paidDir])).toBe(2);

      const foreignDir = makeTmp('idf-veto-foreign-protect-');
      writeFileSync(join(foreignDir, 'receipt.json'), JSON.stringify({ category: 'auto-chronicle', input_tokens: 88776 }), 'utf8');
      expect(await runCli(['--keyless', '--output', foreignDir])).toBe(2);

      // Keyless refuses any already-locked directory fail-closed (no TOCTOU stale-lock unlink)
      const lockedDir = makeTmp('idf-veto-locked-');
      writeFileSync(join(lockedDir, '.idf-veto-dedup.lock'), JSON.stringify({ pid: process.pid }) + '\n', 'utf8');
      expect(await runCli(['--keyless', '--output', lockedDir])).toBe(2);

      const staleLockDir = makeTmp('idf-veto-stale-lock-');
      writeFileSync(join(staleLockDir, '.idf-veto-dedup.lock'), JSON.stringify({ pid: 99999999 }) + '\n', 'utf8');
      expect(await runCli(['--keyless', '--output', staleLockDir])).toBe(2);

      // Keyless refuses --publish-dir outright
      const pubTarget = join(makeTmp('idf-veto-keyless-pub-'), 'dest');
      expect(await runCli(['--keyless', '--output', makeTmp('idf-veto-keyless-out-'), '--publish-dir', pubTarget])).toBe(2);

      // pathsOverlap catches ..private names and symlinked ancestors (outside-voice #2)
      const overlapBase = makeTmp('idf-veto-overlap-');
      expect(pathsOverlap(overlapBase, join(overlapBase, '..private'))).toBe(true);
      const pubReal = join(overlapBase, 'public');
      mkdirSync(pubReal, { recursive: true });
      const symLink = join(overlapBase, 'alias-link');
      symlinkSync(pubReal, symLink);
      expect(pathsOverlap(join(symLink, 'priv'), pubReal)).toBe(true);

      // Paid CLI refuses overlapping --output/--publish-dir and existing --publish-dir upfront
      expect(await runCli(['--output', overlapBase, '--publish-dir', overlapBase])).toBe(2);
      expect(await runCli(['--output', join(overlapBase, 'priv'), '--publish-dir', overlapBase])).toBe(2);
      expect(await runCli(['--output', join(overlapBase, '..private'), '--publish-dir', overlapBase])).toBe(2);
      expect(await runCli(['--output', join(overlapBase, 'fresh-out'), '--publish-dir', pubReal])).toBe(2);

      // Paid mode without --budget-run-id is refused
      const refusedDir = makeTmp('idf-veto-refused-');
      expect(await runCli(['--output', refusedDir])).toBe(2);

      // --resume-checkpoints validation rejects empty directory (GST-5433 #3)
      const emptyCkptDir = makeTmp('idf-veto-empty-ckpt-');
      expect(() => validateResumeCheckpointsDir(emptyCkptDir)).toThrow('contains no *.embeddings.json');
      expect(await runCli(['--keyless', '--output', makeTmp('idf-veto-bad-resume-'), '--resume-checkpoints', emptyCkptDir])).toBe(2);
    } finally {
      if (savedVoyage !== undefined) process.env.VOYAGE_API_KEY = savedVoyage;
      else delete process.env.VOYAGE_API_KEY;
      if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
      else delete process.env.OPENAI_API_KEY;
    }
  });

  test('loopback live run writes checkpoints, flags loopback provenance blocker, and preserves multi-hop resume source_run_ids', async () => {
    const workDir = makeTmp('idf-veto-loopback-');
    const ledgerPath = join(workDir, 'ledger.sqlite');
    const out1 = join(workDir, 'run1');
    const out2 = join(workDir, 'run2');
    const ds = loadIdfVetoDataset();
    const keylessVoyage = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model: string; input: string[] };
        const vecs = await keylessVoyage.embed(body.input);
        return Response.json({
          model: body.model,
          data: vecs.map((embedding, index) => ({ index, embedding })),
          usage: { total_tokens: body.input.length * 10 },
        });
      },
    });

    const savedVoyageKey = process.env.VOYAGE_API_KEY;
    const savedVoyageUrl = process.env.VOYAGE_BASE_URL;
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'loopback unit test' });
    const run1 = BudgetRun.open({ runner: 'idf-veto-r1', budgetUsd: 5, estimateUsd: 0.1, ledgerPath });
    const run2 = BudgetRun.open({ runner: 'idf-veto-r2', budgetUsd: 5, estimateUsd: 0.1, ledgerPath });
    try {
      process.env.VOYAGE_API_KEY = ['loopback', 'key'].join('-');
      process.env.VOYAGE_BASE_URL = `http://127.0.0.1:${server.port}/v1`;

      // Loopback without --allow-loopback-test is refused upfront before opening a paid run
      expect(
        await runCli([
          '--models', 'voyage-4@1024',
          '--output', join(workDir, 'run-no-optin'),
          '--paid-window', 'test-unit-loopback',
          '--window-cap-usd', '10',
          '--budget-ledger', ledgerPath,
          '--budget-run-id', run1.runId,
        ]),
      ).toBe(2);

      // Single-model run with --publish-dir is refused upfront before embedding
      expect(
        await runCli([
          '--allow-loopback-test',
          '--models', 'voyage-4@1024',
          '--output', join(workDir, 'run-partial-pub'),
          '--publish-dir', join(workDir, 'pub-partial-dest'),
          '--paid-window', 'test-unit-loopback',
          '--window-cap-usd', '10',
          '--budget-ledger', ledgerPath,
          '--budget-run-id', run1.runId,
        ]),
      ).toBe(2);

      const code1 = await runCli([
        '--allow-loopback-test',
        '--models', 'voyage-4@1024',
        '--output', out1,
        '--paid-window', 'test-unit-loopback',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run1.runId,
      ]);
      expect(code1).toBe(0);
      const rec1 = loadReceipt(join(out1, 'receipt.json'));
      expect(rec1.publishable).toBe(false);
      expect(rec1.verdict).toBe('fail');
      expect((rec1.resolved_config as Record<string, unknown>).publishable_blockers).toContain('loopback_voyage_base_url');
      expect((rec1.resolved_config as Record<string, unknown>).publishable_blockers).toContain('incomplete_model_roster');

      // Single-model report must report incomplete_evidence (never ship_default_on)
      const rep1 = JSON.parse(readFileSync(join(out1, 'report.json'), 'utf8')) as BenchmarkRunReport;
      expect(rep1.overall_verdict.has_full_model_roster).toBe(false);
      expect(rep1.overall_verdict.step1_recommended_action).toBe('incomplete_evidence');
      expect(rep1.overall_verdict.step2_recommended_action).toBe('incomplete_evidence');

      // Corrupt checkpoint file in --resume-checkpoints must fail loudly instead of silently re-embedding
      const badCkptDir = makeTmp('idf-veto-corrupt-ckpt-');
      writeFileSync(join(badCkptDir, 'voyage-4_1024.embeddings.json'), '{not valid json', 'utf8');
      const badResumeCode = await runCli([
        '--allow-loopback-test',
        '--models', 'voyage-4@1024',
        '--output', join(workDir, 'run-corrupt'),
        '--resume-checkpoints', badCkptDir,
        '--paid-window', 'test-unit-loopback',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run1.runId,
      ]);
      expect(badResumeCode).toBe(1);

      // Resume from run1 checkpoints into run2 -> must record cost_from_resumed_runs_not_included and source_run_ids
      const code2 = await runCli([
        '--allow-loopback-test',
        '--models', 'voyage-4@1024',
        '--output', out2,
        '--resume-checkpoints', join(out1, 'checkpoints'),
        '--paid-window', 'test-unit-loopback',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run2.runId,
      ]);
      expect(code2).toBe(0);
      const rec2 = loadReceipt(join(out2, 'receipt.json'));
      expect(rec2.publishable).toBe(false);
      const cfg2 = rec2.resolved_config as Record<string, unknown>;
      expect(cfg2.publishable_blockers).toContain('cost_from_resumed_runs_not_included');
      expect(cfg2.resumed_source_run_ids).toEqual({ 'voyage-4@1024': [run1.runId] });

      // Ensure checkpoint union records both run1 and run2 in out2/checkpoints
      const ckpt2 = JSON.parse(
        readFileSync(join(out2, 'checkpoints', 'voyage-4_1024.embeddings.json'), 'utf8'),
      ) as { source_run_ids: string[] };
      expect(ckpt2.source_run_ids).toEqual([run1.runId, run2.runId]);
      expect(ds.counts.pairs_total).toBe(250);
    } finally {
      if (savedVoyageKey !== undefined) process.env.VOYAGE_API_KEY = savedVoyageKey;
      else delete process.env.VOYAGE_API_KEY;
      if (savedVoyageUrl !== undefined) process.env.VOYAGE_BASE_URL = savedVoyageUrl;
      else delete process.env.VOYAGE_BASE_URL;
      run1.close();
      run2.close();
      server.stop(true);
    }
  });

  test('CLI flag parser rejects unknown flags, duplicate models, and unsupported models', () => {
    expect(() => parseIdfVetoCli(['--unknown'])).toThrow(/unknown flag/);
    expect(() => parseIdfVetoCli(['--models', 'voyage-4@1024,voyage-4@1024'])).toThrow(/duplicate/);
    expect(() => parseIdfVetoCli(['--models', 'bad-model'])).toThrow(/unsupported embedding model/);
  });

  test('renderSummaryMarkdown handles optional/missing nested fields gracefully (GST-5433 #5)', async () => {
    const ds = loadIdfVetoDataset();
    const report = await runIdfVetoBenchmark({
      dataset: ds,
      embedders: [createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'])],
      mode: 'keyless',
    });
    const md = renderSummaryMarkdown(report);
    expect(md).toContain('## Takeaways');
    expect(md).toContain('## Disclosures');
    expect(md).toContain("gbrain is Garry Tan's own project.");
  });
});

describe('published 2026-12-06 sb2-02 IDF-veto calibration recount and R79 hygiene', () => {
  test('all committed artifacts recount 100% key-for-key from report.json and satisfy R79 hygiene', () => {
    const pubDir = join(import.meta.dir, '../../docs/benchmarks/2026-12-06-idf-veto-dedup');
    const reportRaw = readFileSync(join(pubDir, 'report.json'), 'utf8');
    const receiptRaw = readFileSync(join(pubDir, 'receipt-public.json'), 'utf8');
    const verdictRaw = readFileSync(join(pubDir, 'verdict.json'), 'utf8');
    const mdRaw = readFileSync(join(pubDir, 'summary.md'), 'utf8');

    // R79 spend-free & machine-path-free hygiene across all 4 committed artifacts
    for (const content of [reportRaw, receiptRaw, verdictRaw, mdRaw]) {
      expect(/\$\s?\d/.test(content)).toBe(false);
      expect(/\b(?:usd|budget)\b/i.test(content)).toBe(false);
      expect(/\/(?:home|workspace|Users)\//.test(content)).toBe(false);
      expect(/\.capy\//.test(content)).toBe(false);
    }

    const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    const reportSha = sha256(reportRaw);
    const receiptSha = sha256(receiptRaw);

    const report = JSON.parse(reportRaw) as BenchmarkRunReport;
    const pubReceipt = JSON.parse(receiptRaw) as {
      publishable: boolean;
      verdict: string;
      n_total: number;
      n_scored: number;
      hashes: { dataset_sha256: string; report_sha256: string; raw_receipt_sha256: string };
      usage_tokens: { run_id: string; paid_requests: number; input_tokens: number; output_tokens: number; usage_unavailable_reservations: number };
      execution: { source_tree: { dirty: boolean } };
    };
    const verdict = JSON.parse(verdictRaw) as {
      schema_version: string;
      run_id: string;
      report_sha256: string;
      public_receipt_sha256: string;
      raw_receipt_sha256: string;
      dataset_sha256: string;
      publishable: boolean;
      unconditional_rule_summary: BenchmarkRunReport['unconditional_rule_summary'];
      overall_verdict: BenchmarkRunReport['overall_verdict'];
      embedders: Record<string, {
        cosine_distributions: BenchmarkRunReport['models'][string]['cosine_distributions'];
        thresholds: Record<ThresholdKey, BenchmarkRunReport['models'][string]['thresholds'][ThresholdKey]>;
      }>;
    };

    // Hash & metadata integrity across report.json, receipt-public.json, verdict.json, and summary.md
    expect(report.mode).toBe('paid');
    expect(report.publishable).toBe(true);
    expect(report.publishable_blockers).toEqual([]);
    expect(report.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(pubReceipt.publishable).toBe(true);
    expect(pubReceipt.verdict).toBe('pass');
    expect(pubReceipt.n_total).toBe(500);
    expect(pubReceipt.n_scored).toBe(500);
    expect(pubReceipt.execution.source_tree.dirty).toBe(false);
    expect(pubReceipt.usage_tokens.paid_requests).toBe(16);
    expect(pubReceipt.usage_tokens.input_tokens).toBeGreaterThan(0);
    expect(pubReceipt.usage_tokens.output_tokens).toBe(0);
    expect(pubReceipt.usage_tokens.usage_unavailable_reservations).toBe(0);
    expect(pubReceipt.hashes.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(pubReceipt.hashes.report_sha256).toBe(reportSha);
    expect(verdict.schema_version).toBe('gbrain-sb2-02-idf-veto-eval/v1');
    expect(verdict.report_sha256).toBe(reportSha);
    expect(verdict.public_receipt_sha256).toBe(receiptSha);
    expect(verdict.raw_receipt_sha256).toBe(pubReceipt.hashes.raw_receipt_sha256);
    expect(verdict.run_id).toBe(pubReceipt.usage_tokens.run_id);

    // 100% key-for-key independent recount from the 250 per-pair rows in report.json
    const ds = loadIdfVetoDataset();
    const bgIndex = buildBackgroundDfIndex(ds.background_corpus);
    for (const modelId of ['voyage-4@1024', 'text-embedding-3-large@1536'] as const) {
      const repM = report.models[modelId]!;
      const verM = verdict.embedders[modelId]!;
      expect(repM.pairs).toHaveLength(250);

      // Re-verify deterministic arm decisions against committed dataset on every single pair
      for (const row of repM.pairs) {
        const pair = ds.pairs.find(p => p.id === row.id)!;
        expect(pair).toBeDefined();
        expect(row.arms.arm1_baseline.diverges).toBe(arm1BaselineDiverges(pair.claim_a, pair.claim_b).diverges);
        expect(row.arms.arm2_narrow_technical.diverges).toBe(
          arm2NarrowTechnicalDiverges(pair.claim_a, pair.claim_b).diverges,
        );
        expect(row.arms.arm3_step1_full.diverges).toBe(arm3Step1FullDiverges(pair.claim_a, pair.claim_b).diverges);
        for (const maxDf of MAX_DF_SWEEP) {
          const armKey = `arm4_corpus_df_${maxDf}` as const;
          expect(row.arms[armKey].diverges).toBe(
            arm4CorpusIdfDiverges(pair.claim_a, pair.claim_b, bgIndex, maxDf).diverges,
          );
        }
      }

      // Re-verify cosine distributions from per-pair cosines
      const distinctCos = repM.pairs.filter(p => p.class === 'distinct').map(p => p.cosine);
      const s1Cos = repM.pairs
        .filter(p => p.class === 'distinct' && (STEP1_TARGETED_STRATA as readonly string[]).includes(p.stratum))
        .map(p => p.cosine);
      const s2Cos = repM.pairs
        .filter(p => p.class === 'distinct' && (STEP2_GAP_STRATA as readonly string[]).includes(p.stratum))
        .map(p => p.cosine);
      const paraCos = repM.pairs.filter(p => p.class === 'true_paraphrase').map(p => p.cosine);
      const ctrlCos = repM.pairs.filter(p => p.class === 'negative_control').map(p => p.cosine);

      expect(repM.cosine_distributions.distinct_all).toEqual(summarizeCosineDistribution(distinctCos));
      expect(repM.cosine_distributions.distinct_step1_targeted).toEqual(summarizeCosineDistribution(s1Cos));
      expect(repM.cosine_distributions.distinct_step2_gap).toEqual(summarizeCosineDistribution(s2Cos));
      expect(repM.cosine_distributions.true_paraphrase_all).toEqual(summarizeCosineDistribution(paraCos));
      expect(repM.cosine_distributions.negative_control_all).toEqual(summarizeCosineDistribution(ctrlCos));
      expect(verM.cosine_distributions).toEqual(repM.cosine_distributions);

      // Re-verify every threshold slice (0.85, 0.92, 0.95) across all 7 arms and all gates
      for (const tk of THRESHOLD_KEYS) {
        const expectedSlice = evaluateThresholdSlice(repM.pairs, tk, LIVE_GBRAIN_THRESHOLDS[tk]);
        expect(repM.thresholds[tk]).toEqual(expectedSlice);
        expect(verM.thresholds[tk].arms).toEqual(expectedSlice.arms);
        expect(verM.thresholds[tk].step1_gate).toEqual(expectedSlice.step1_gate);
        expect(verM.thresholds[tk].step2_gate).toEqual(expectedSlice.step2_gate);
        for (const armId of ARM_IDS) {
          for (const s of DISTINCT_STRATA) {
            expect(verM.thresholds[tk].arms[armId].distinct_by_stratum[s]).toEqual(
              expectedSlice.arms[armId].distinct_by_stratum[s],
            );
          }
          for (const s of PARAPHRASE_STRATA) {
            expect(verM.thresholds[tk].arms[armId].paraphrase_by_stratum[s]).toEqual(
              expectedSlice.arms[armId].paraphrase_by_stratum[s],
            );
          }
        }
      }
    }

    // Re-verify exact buildVerdictHandoff reproduction and renderSummaryMarkdown reproduction
    const rebuiltVerdict = buildVerdictHandoff({
      report,
      publicReceipt: pubReceipt as unknown as Parameters<typeof buildVerdictHandoff>[0]['publicReceipt'],
      reportSha256: reportSha,
      publicReceiptSha256: receiptSha,
      rawReceiptSha256: pubReceipt.hashes.raw_receipt_sha256,
      gbrainCommit: String(report.gbrain_pin).split('#')[1] ?? 'unknown',
    });
    expect(rebuiltVerdict as unknown as Record<string, unknown>).toEqual(verdict);

    const rebuiltMd = renderSummaryMarkdown(report, {
      reportSha256: reportSha,
      publicReceiptSha256: receiptSha,
      rawReceiptSha256: pubReceipt.hashes.raw_receipt_sha256,
      runId: pubReceipt.usage_tokens.run_id,
    });
    expect(mdRaw).toBe(rebuiltMd);

    // Summary markdown cites exact SHAs and exact disclosures
    expect(mdRaw).toContain(COMMITTED_DATASET_SHA256);
    expect(mdRaw).toContain(reportSha);
    expect(mdRaw).toContain(receiptSha);
    expect(mdRaw).toContain('## Disclosures');
    expect(mdRaw).toContain("gbrain is Garry Tan's own project.");
    expect(mdRaw).toContain(
      'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
    );

    // Public receipt redaction helper strips spend & ledger fields cleanly
    const synthRaw = {
      schema_version: 2,
      category: 'idf-veto-dedup',
      run_status: 'completed',
      verdict: 'pass',
      n_total: 500,
      n_scored: 500,
      completion_rate: 1,
      errors: [],
      publishable: true,
      gbrain_version: '0.60.809.0',
      gbrain_pin: 'github:garrytan/gbrain#2006bf8fa90e10c44f173e8a0519f7d5f7966708',
      resolved_config: { mode: 'paid', paid_window: 'secret-unit', unexpected_spend_field: 999 },
      hashes: { dataset_sha256: COMMITTED_DATASET_SHA256 },
      started_at: '2026-12-07T00:00:00.000Z',
      finished_at: '2026-12-07T00:00:10.000Z',
      cost: {
        usd: 0.0008,
        input_tokens: 8260,
        output_tokens: 0,
        basis: 'budget ledger run-abc: 16 paid requests, 0 charged at their reservation because usage was unavailable',
        ledger: '/tmp/private-ledger.sqlite',
        program_cap_usd: 10,
      },
      data: {},
    };
    const redacted = buildPublicRedactedReceipt({
      rawReceipt: synthRaw,
      reportSha256: 'a'.repeat(64),
      rawReceiptSha256: 'b'.repeat(64),
    });
    const redactedJson = JSON.stringify(redacted);
    expect(/\$\s?\d/.test(redactedJson)).toBe(false);
    expect(/\b(?:usd|budget)\b/i.test(redactedJson)).toBe(false);
    expect(redactedJson).not.toContain('unexpected_spend_field');
    expect(redactedJson).not.toContain('secret-unit');

    // Empty-collision threshold slice must yield null collision false-veto rate & null bar pass (never [0,0] or silent true)
    const zeroCollisionSlice = evaluateThresholdSlice(report.models['text-embedding-3-large@1536']!.pairs, 'consolidate_untyped', 1.01);
    expect(zeroCollisionSlice.paraphrase_colliding_count).toBe(0);
    expect(zeroCollisionSlice.arms.arm3_step1_full.paraphrase_collision_false_veto).toEqual({
      count: 0,
      total: 0,
      rate: null,
      ci_low: null,
      ci_high: null,
    });
    expect(zeroCollisionSlice.step1_gate.meets_paraphrase_collision_bar).toBeNull();
    expect(zeroCollisionSlice.step1_gate.passes_default_on_step1_targeted).toBe(false);

    // Single-model subset of committed report must return incomplete_evidence (never ship_default_on)
    const partialVerdict = deriveOverallVerdict(report.unconditional_rule_summary, {
      'voyage-4@1024': report.models['voyage-4@1024']!,
    });
    expect(partialVerdict.has_full_model_roster).toBe(false);
    expect(partialVerdict.step1_recommended_action).toBe('incomplete_evidence');

    // publishBenchmarkArtifacts verifies report_sha256, publishable flag, disjoint dirs, and non-empty target
    const tmpRun = makeTmp('idf-veto-run-check-');
    const validRaw = { ...synthRaw, hashes: { dataset_sha256: COMMITTED_DATASET_SHA256, report_sha256: reportSha } };
    writeFileSync(join(tmpRun, 'report.json'), reportRaw, 'utf8');
    writeFileSync(join(tmpRun, 'receipt.json'), JSON.stringify(validRaw), 'utf8');

    // Mismatched report_sha256 in raw receipt must be refused
    const badShaRun = makeTmp('idf-veto-bad-sha-');
    writeFileSync(join(badShaRun, 'report.json'), reportRaw, 'utf8');
    writeFileSync(join(badShaRun, 'receipt.json'), JSON.stringify({ ...validRaw, hashes: { report_sha256: '0'.repeat(64) } }), 'utf8');
    expect(() => publishBenchmarkArtifacts({ runDir: badShaRun, publishDir: join(makeTmp('idf-veto-bad-pub-'), 'out') })).toThrow(/mismatched bundle/);

    // Non-publishable receipt must be refused
    const unpubRun = makeTmp('idf-veto-unpub-');
    writeFileSync(join(unpubRun, 'report.json'), reportRaw, 'utf8');
    writeFileSync(join(unpubRun, 'receipt.json'), JSON.stringify({ ...validRaw, publishable: false }), 'utf8');
    expect(() => publishBenchmarkArtifacts({ runDir: unpubRun, publishDir: join(makeTmp('idf-veto-unpub-pub-'), 'out') })).toThrow(/non-publishable run/);

    // Overlapping publishDir must be refused
    expect(() => publishBenchmarkArtifacts({ runDir: tmpRun, publishDir: tmpRun })).toThrow(/overlapping directory/);

    // Existing empty publishDir must be refused so installation is always a single atomic rename
    const existingEmptyPub = makeTmp('idf-veto-existing-empty-pub-');
    expect(() => publishBenchmarkArtifacts({ runDir: tmpRun, publishDir: existingEmptyPub })).toThrow(/existing path/);

    // Fresh non-existent disjoint publishDir succeeds via single atomic rename and refuses second publish
    const tmpPub = join(makeTmp('idf-veto-pub-parent-'), 'bundle');
    const pubHashes = publishBenchmarkArtifacts({ runDir: tmpRun, publishDir: tmpPub });
    expect(pubHashes.reportSha256).toBe(reportSha);
    expect(existsSync(join(tmpPub, 'receipt-public.json'))).toBe(true);
    expect(existsSync(join(tmpPub, 'verdict.json'))).toBe(true);
    expect(existsSync(join(tmpPub, 'summary.md'))).toBe(true);
    expect(() => publishBenchmarkArtifacts({ runDir: tmpRun, publishDir: tmpPub })).toThrow(/existing path/);
    expect(redacted.usage_tokens).toEqual({
      run_id: 'run-abc',
      paid_requests: 16,
      input_tokens: 8260,
      output_tokens: 0,
      usage_unavailable_reservations: 0,
    });
  });
});

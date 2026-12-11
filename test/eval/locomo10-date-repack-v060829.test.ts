/**
 * Keyless tests for PR 1 of the counted 200-Q LoCoMo10 --date-repack refresh
 * on pinned gbrain v0.60.829.0 (GST-6063). Zero live API calls, zero VMs.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registryEntry } from '../../eval/registry.ts';
import { BudgetRun, closeRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  CAMPAIGNS,
  DATE_REPACK_BACKUP_PANEL,
  DATE_REPACK_CAMPAIGN_ID,
  DATE_REPACK_GBRAIN_COMMIT,
  DATE_REPACK_GBRAIN_PACKAGE_SHA256,
  DATE_REPACK_GBRAIN_VERSION,
  DATE_REPACK_JUDGE_FOR_READER,
  DATE_REPACK_PREREGISTRATION_PATH,
  DATE_REPACK_READERS,
  LEGACY_CAMPAIGN_ID,
  TARGET_GBRAIN_COMMIT,
  TARGET_GBRAIN_VERSION,
  assertAndRecordPreflightLedgerBinding,
  assertCampaignManifestMatch,
  assertCompleteJudgmentPool,
  assertCountedLaunchGates,
  assertFreshOutDir,
  assertFrozenQuestionSelection,
  assertGbrainTarget,
  assertLivePreflightGate,
  assertPanelCompleteness,
  checkFrozenQuestionSelection,
  cmdAnalyze,
  cmdPanelCheck,
  cmdPanelExport,
  computeJudgmentPoolSha256,
  computeQuestionsSelectionSha256,
  judgeForReader,
  judgeGroupsForCampaign,
  judgedAnswerDigest,
  loadFrozenLocomoSelection,
  retrieveOutDirSha256,
  selectPilotQuestions,
  type FrozenLocomoSelectionEntry,
  measurePreflightProbeCost,
  mergeRetrieveRuns,
  panelItemHash,
  panelOptionsFor,
  reconstructRetrieveRuns,
  parseCampaignFlag,
  parseOutDirFlag,
  requiredJudgesForCampaign,
  resolveCampaign,
  resolveCampaignForOutDir,
  resolveDateRepackForCampaign,
  resolvePilotCountForCampaign,
  runCampaignPreflight,
  runPool,
  validatePublicationGate,
} from '../../eval/runner/e6-locomo-refresh.ts';
import { resolvePreregisteredJudges } from '../../eval/runner/prereg.ts';
import { checkEntry } from '../../eval/runner/prereg-practices.ts';
import { familyOf, panelFor, panelJudgeCheck, type PanelLabel } from '../../eval/runner/stats/panel.ts';

const ROOT = join(import.meta.dir, '..', '..');
const REGISTRY_JSON_PATH = join(ROOT, 'docs/benchmarks/preregistrations.d/locomo10-date-repack-v060829.json');

describe('locomo10-date-repack-v060829 campaign configuration', () => {
  const campaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];

  test('freezes gbrain v0.60.829.0 target and keeps v0.60.806.0 legacy defaults intact', () => {
    expect(campaign.gbrainCommit).toBe('165907e964c651b8693c64ce50a370f2cc0b7d4b');
    expect(campaign.gbrainVersion).toBe('0.60.829.0');
    expect(campaign.gbrainArm).toBe('gbrain-v060829-date-repack');
    expect(campaign.dateRepackRequired).toBe(true);
    expect(campaign.requireFreshOutDirOnPrepare).toBe(true);
    expect(campaign.attestPreregistrationOnPaid).toBe(true);

    expect(() => assertGbrainTarget(DATE_REPACK_GBRAIN_COMMIT, DATE_REPACK_GBRAIN_VERSION, campaign, DATE_REPACK_GBRAIN_PACKAGE_SHA256)).not.toThrow();
    expect(() => assertGbrainTarget(TARGET_GBRAIN_COMMIT, TARGET_GBRAIN_VERSION, campaign)).toThrow(/commit mismatch/);
    expect(() => assertGbrainTarget(DATE_REPACK_GBRAIN_COMMIT, '0.60.828.0', campaign)).toThrow(/version mismatch/);
    expect(() => assertGbrainTarget(DATE_REPACK_GBRAIN_COMMIT, DATE_REPACK_GBRAIN_VERSION, campaign, '0'.repeat(64))).toThrow(/package_sha256 mismatch/);

    // Legacy v0.60.806.0 reproduction stays unchanged by default
    expect(resolveCampaign().id).toBe(LEGACY_CAMPAIGN_ID);
    expect(() => assertGbrainTarget(TARGET_GBRAIN_COMMIT, TARGET_GBRAIN_VERSION)).not.toThrow();
  });

  test('seats only the 3 active readers and rejects dropped, mid-tier, or suspended models', () => {
    expect([...DATE_REPACK_READERS]).toEqual([
      'anthropic:claude-opus-5-5',
      'gemini:gemini-4-neon',
      'particle:particle-1',
    ]);
    expect(campaign.readers).not.toContain('openai:gpt-6.2-sol');

    for (const r of DATE_REPACK_READERS) {
      const j = judgeForReader(r, campaign);
      expect(j).toBe('openai:gpt-6.2-astra');
      expect(familyOf(j)).not.toBe(familyOf(r));
    }
    expect(() => judgeForReader('openai:gpt-6.2-sol', campaign)).toThrow(/no preregistered judge/);
    expect(() => judgeForReader('anthropic:claude-sonnet-5-5', campaign)).toThrow(/no preregistered judge/);
    expect(() => judgeForReader('anthropic:claude-haiku-5-5', campaign)).toThrow(/no preregistered judge/);
    expect(() => judgeForReader('openai:gpt-4o', campaign)).toThrow(/no preregistered judge/);
    expect(requiredJudgesForCampaign(campaign)).toEqual(['openai:gpt-6.2-astra']);
    expect(judgeGroupsForCampaign(campaign)).toEqual([
      {
        judge: 'openai:gpt-6.2-astra',
        readers: ['anthropic:claude-opus-5-5', 'gemini:gemini-4-neon', 'particle:particle-1'],
      },
    ]);
  });

  test('seats R138 blind 3-family panel excluding both OpenAI (judge) and Google (Neon subject)', () => {
    const opts = panelOptionsFor('openai:gpt-6.2-astra', campaign);
    const voters = panelFor('openai:gpt-6.2-astra', 'family', opts);
    expect(voters.map(v => v.model)).toEqual([
      'anthropic:claude-opus-5-5',
      'xai:grok-4.7',
      'meta:muse-spark-1.3',
    ]);
    expect(new Set(voters.map(v => v.family)).size).toBe(3);
    expect(voters.some(v => v.family === 'openai')).toBe(false);
    expect(voters.some(v => v.family === 'google')).toBe(false);
    expect(DATE_REPACK_BACKUP_PANEL.map(v => v.model)).toEqual(['xai:grok-4.7', 'meta:muse-spark-1.3']);

    // Verify panelJudgeCheck accepts this exact 3-family voter set on 120 items
    const labels: PanelLabel[] = [];
    const verdicts = new Map<string, string>();
    for (let i = 0; i < 120; i++) {
      const id = `item-${String(i + 1).padStart(3, '0')}`;
      const lbl = i < 60 ? 'yes' : 'no';
      labels.push({
        id,
        label: lbl,
        votes: voters.map(v => ({ model: v.model, label: lbl, error: null })),
      });
      verdicts.set(id, lbl);
    }
    const check = panelJudgeCheck({
      judge: 'openai:gpt-6.2-astra',
      voters,
      labels,
      verdicts,
      classes: ['yes', 'no'],
      minPerClass: 10,
      exclude: 'family',
      panelOptions: opts,
    });
    expect(check.passes).toBe(true);
    expect(check.failures).toEqual([]);
  });

  test('enforces dateRepack=true and validates CLI campaign / out-dir flags fail-closed', () => {
    expect(resolveDateRepackForCampaign([], campaign)).toBe(true);
    expect(resolveDateRepackForCampaign(['--date-repack'], campaign)).toBe(true);
    expect(resolveDateRepackForCampaign(['--date-repack=true'], campaign)).toBe(true);
    expect(() => resolveDateRepackForCampaign(['--date-repack=false'], campaign)).toThrow(/requires dateRepack=true/);
    expect(() => resolveDateRepackForCampaign(['--date-repack', 'false'], campaign)).toThrow(/requires dateRepack=true/);

    expect(parseCampaignFlag(['--campaign', DATE_REPACK_CAMPAIGN_ID])).toBe(DATE_REPACK_CAMPAIGN_ID);
    expect(parseCampaignFlag([`--campaign=${DATE_REPACK_CAMPAIGN_ID}`])).toBe(DATE_REPACK_CAMPAIGN_ID);
    expect(() => parseCampaignFlag(['--campaign', 'bogus'])).toThrow(/unknown --campaign/);
    expect(() => parseCampaignFlag(['--campaign'])).toThrow(/requires a campaign id/);
    expect(() => parseCampaignFlag(['--campaign', LEGACY_CAMPAIGN_ID, '--campaign', DATE_REPACK_CAMPAIGN_ID])).toThrow(/conflicting/);

    expect(parseOutDirFlag(['--out-dir', '/tmp/foo'])).toBe('/tmp/foo');
    expect(parseOutDirFlag(['--out=/tmp/bar'])).toBe('/tmp/bar');
    expect(() => parseOutDirFlag(['--out', '/tmp/a', '--out-dir', '/tmp/b'])).toThrow(/conflicting/);
    expect(() => parseOutDirFlag(['--out', '/tmp/a', '--out', '/tmp/b'])).toThrow(/duplicate --out/);
    expect(() => parseOutDirFlag(['--out=/tmp/a', '--out=/tmp/b'])).toThrow(/duplicate --out/);
  });

  test('rejects non-empty --out directory and campaign-manifest mismatches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-date-repack-out-'));
    try {
      expect(() => assertFreshOutDir(dir)).not.toThrow();
      expect(() => assertFreshOutDir(join(dir, 'not-created-yet'))).not.toThrow();
      writeFileSync(join(dir, 'stale.txt'), 'occupied\n');
      expect(() => assertFreshOutDir(dir)).toThrow(/non-empty output directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(assertCampaignManifestMatch(DATE_REPACK_CAMPAIGN_ID, { campaign: DATE_REPACK_CAMPAIGN_ID }).id).toBe(DATE_REPACK_CAMPAIGN_ID);
    expect(assertCampaignManifestMatch(null, { campaign: DATE_REPACK_CAMPAIGN_ID }).id).toBe(DATE_REPACK_CAMPAIGN_ID);
    expect(() => assertCampaignManifestMatch(DATE_REPACK_CAMPAIGN_ID, {})).toThrow(/campaign mismatch/);
    expect(() => assertCampaignManifestMatch(LEGACY_CAMPAIGN_ID, { campaign: DATE_REPACK_CAMPAIGN_ID })).toThrow(/campaign mismatch/);
  });
});

describe('preregistration document and registries (R79, R112, R145)', () => {
  test('preregistration is concise, passes practice checks, and contains zero spend or quick-look figures', () => {
    const preregFullPath = join(ROOT, DATE_REPACK_PREREGISTRATION_PATH);
    expect(existsSync(preregFullPath)).toBe(true);
    const md = readFileSync(preregFullPath, 'utf8');

    // Concise ~1 page (R145)
    expect(md.split('\n').length).toBeLessThanOrEqual(70);

    // Zero dollar figures, spend totals, caps, or unpublished quick-look stats (R79 & R112)
    expect(md).not.toMatch(/\$\s?\d/);
    expect(md).not.toMatch(/\b\d[\d,.]*\s?(?:USD|dollars?)\b/i);
    const stage0Line = md.split('\n').find(l => l.includes('Stage-0')) ?? '';
    expect(stage0Line.length).toBeGreaterThan(0);
    expect(stage0Line).not.toMatch(/\d+(?:\.\d+)?\s*(?:%|pp\b|e-\d)/i);
    expect(stage0Line).not.toMatch(/\bp\s*[<=>]\s*0?\.\d|\b\d+\s*-\s*\d+\b/i);

    // Verbatim Disclosures section
    expect(md).toContain('## Disclosures');
    expect(md).toContain("gbrain is Garry Tan's own project.");
    expect(md).toContain('Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.');

    // Preregistration registry JSON passes all practice and model checks
    const manifest = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as { experiments: Array<Record<string, unknown>> };
    expect(manifest.experiments).toHaveLength(1);
    const entry = manifest.experiments[0]!;
    expect(entry.id).toBe(DATE_REPACK_CAMPAIGN_ID);
    expect(entry.preregistration).toBe(DATE_REPACK_PREREGISTRATION_PATH);
    expect(checkEntry(entry as Parameters<typeof checkEntry>[0], ROOT)).toEqual([]);

    const resolved = resolvePreregisteredJudges(DATE_REPACK_PREREGISTRATION_PATH, { cwd: ROOT, entryId: DATE_REPACK_CAMPAIGN_ID });
    expect(resolved.declared).toBe(true);
    expect(resolved.model_judge).toBe(true);
    expect(resolved.preregistered_judges).toEqual(['openai:gpt-6.2-astra']);

    // BrainBench category registry in eval/registry.ts resolves this campaign
    const reg = registryEntry(DATE_REPACK_CAMPAIGN_ID);
    expect(reg).toBeDefined();
    expect(reg?.script).toBe('eval/runner/e6-locomo-refresh.ts');
    expect(reg?.contract).toContain(DATE_REPACK_PREREGISTRATION_PATH);
    expect(reg?.contract).toContain(DATE_REPACK_GBRAIN_COMMIT);
  });
});

describe('fail-closed preflight and Promise.allSettled concurrency safety (R152)', () => {
  const campaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];

  test('keyless preflight passes with zero network calls and catches every planted fault', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-preflight-'));
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('network forbidden during keyless preflight');
    }) as unknown as typeof fetch;

    try {
      const report = await runCampaignPreflight({
        campaign,
        out: dir,
        requireFreshOut: true,
        liveKeys: false,
        gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
        cwd: ROOT,
      });
      expect(report.ok).toBe(true);
      expect(report.mode).toBe('keyless');
      expect(report.date_repack).toBe(true);
      expect(report.judges).toEqual(DATE_REPACK_JUDGE_FOR_READER);
      expect(report.panels['openai:gpt-6.2-astra']?.voters).toEqual([
        'anthropic:claude-opus-5-5',
        'xai:grok-4.7',
        'meta:muse-spark-1.3',
      ]);
      expect(fetchCalls).toBe(0);

      // Planted faults must fail closed with zero network calls
      for (const fault of ['wrong-judge-model-id', 'cap-stop-bypass', 'grader-accepts-known-bad'] as const) {
        await expect(
          runCampaignPreflight({
            campaign,
            out: dir,
            requireFreshOut: true,
            liveKeys: false,
            gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
            plantedFaults: [fault],
            cwd: ROOT,
          }),
        ).rejects.toThrow(/selftest failed/);
      }

      // Wrong gbrain pin must fail closed
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          requireFreshOut: true,
          liveKeys: false,
          gbrainTargetOverride: { commit: TARGET_GBRAIN_COMMIT, version: TARGET_GBRAIN_VERSION },
          cwd: ROOT,
        }),
      ).rejects.toThrow(/commit mismatch/);

      // Non-empty out dir must fail closed
      writeFileSync(join(dir, 'existing.json'), '{}');
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          requireFreshOut: true,
          liveKeys: false,
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          cwd: ROOT,
        }),
      ).rejects.toThrow(/non-empty output directory/);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('live key preflight hook enforces ledger caps and aborts on HTTP 401/402/403/429 and empty 200 using mock fetch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-live-pf-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const budgetAuth = { ledgerPath, budgetUsd: 5, programCapUsd: 50 };
    const mockEnv: Record<string, string> = Object.fromEntries(
      [...campaign.requiredProbeKeys, ...campaign.requiredNonProbedKeys].map(k => [k, 'fixture-value']),
    );

    const okFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({ id: 'msg_test', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 4, output_tokens: 1 } }), { status: 200 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ output_text: 'ok', usage: { input_tokens: 4, output_tokens: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      // Refuse liveKeys without explicit paidWindow or budgetAuth BEFORE touching fetch
      let spyCalls = 0;
      const spyFetch = (async (...args: Parameters<typeof fetch>) => {
        spyCalls++;
        return okFetch(...args);
      }) as unknown as typeof fetch;
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: mockEnv,
          fetchImpl: spyFetch,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/requires explicit paidWindow/i);
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          paidWindow: 'w-preflight-test',
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: mockEnv,
          fetchImpl: spyFetch,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/requires explicit budgetAuth/i);
      expect(spyCalls).toBe(0);

      // Exhausted program ledger MUST refuse with ZERO transport calls
      const exhaustedLedger = join(dir, 'exhausted.sqlite');
      initLedger({ ledgerPath: exhaustedLedger, programCapUsd: 1, reason: 'test-cap' });
      const spendRun = BudgetRun.open({ runner: 'prior-run', budgetUsd: 1, estimateUsd: 1, ledgerPath: exhaustedLedger, programCapUsd: 1 });
      const rId = spendRun.reserve(1, 'exhaust-program-cap');
      spendRun.settle(rId, { usd: 1, input_tokens: 1, output_tokens: 1 });
      closeRun(exhaustedLedger, spendRun.runId);
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          paidWindow: 'w-preflight-test',
          budgetAuth: { ledgerPath: exhaustedLedger, budgetUsd: 1, programCapUsd: 1 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: mockEnv,
          fetchImpl: spyFetch,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/program cap|budget/i);
      expect(spyCalls).toBe(0);

      const okReport = await runCampaignPreflight({
        campaign,
        liveKeys: true,
        paidWindow: 'w-preflight-test',
        budgetAuth,
        gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
        env: mockEnv,
        fetchImpl: okFetch,
        cwd: ROOT,
      });
      expect(okReport.ok).toBe(true);
      expect(okReport.mode).toBe('live');
      expect(okReport.paid_window).toBe('w-preflight-test');
      expect(okReport.live_preflight?.ok).toBe(true);

      // Abort on HTTP 401, 402, 403, 429
      for (const status of [401, 402, 403, 429]) {
        const failFetch = (async () => new Response(JSON.stringify({ error: { message: 'denied' } }), { status })) as unknown as typeof fetch;
        await expect(
          runCampaignPreflight({
            campaign,
            liveKeys: true,
            paidWindow: 'w-preflight-test',
            budgetAuth,
            gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
            env: mockEnv,
            fetchImpl: failFetch,
            cwd: ROOT,
          }),
        ).rejects.toThrow(/preflight aborted/i);
      }

      // Abort on empty 200 body
      const emptyFetch = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          paidWindow: 'w-preflight-test',
          budgetAuth,
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: mockEnv,
          fetchImpl: emptyFetch,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/preflight aborted/i);

      // Abort on missing non-probed PARTICLE_API_KEY
      const missingParticleEnv = { ...mockEnv };
      missingParticleEnv[campaign.requiredNonProbedKeys[0]!] = '';
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          paidWindow: 'w-preflight-test',
          budgetAuth,
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: missingParticleEnv,
          fetchImpl: okFetch,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/PARTICLE_API_KEY/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runPool uses Promise.allSettled so in-flight calls reconcile before rejecting on budget stop', async () => {
    const events: string[] = [];
    const items = [0, 1, 2, 3, 4, 5];

    await expect(
      runPool(items, 3, async item => {
        events.push(`start:${item}`);
        if (item === 0) {
          await new Promise(r => setTimeout(r, 15));
          events.push('fail:0');
          throw new Error('budget: simulated reservation ceiling');
        }
        // In-flight sibling workers (1 and 2) take longer to settle & reconcile
        await new Promise(r => setTimeout(r, 60));
        events.push(`reconciled:${item}`);
      }),
    ).rejects.toThrow(/simulated reservation ceiling/);

    // Both sibling in-flight calls MUST have reconciled before runPool rejected
    expect(events).toContain('reconciled:1');
    expect(events).toContain('reconciled:2');
    // Queued items must not start after failure
    expect(events).not.toContain('start:3');
    expect(events).not.toContain('start:4');
    expect(events).not.toContain('start:5');
  });
});

describe('counted launch gates, provenance guards, cumulative retrieval cost, and panel completeness', () => {
  const campaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];

  test('CLI preflight refuses --keyless-upstream, --live-keys on unprepared --out, and --live-keys without paid-window flags', () => {
    const runnerPath = join(ROOT, 'eval/runner/e6-locomo-refresh.ts');
    const cleanEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };

    const keylessUp = Bun.spawnSync(['bun', runnerPath, 'preflight', '--campaign', DATE_REPACK_CAMPAIGN_ID, '--keyless-upstream'], { cwd: ROOT, env: cleanEnv });
    expect(keylessUp.exitCode).not.toBe(0);
    expect(keylessUp.stderr.toString()).toMatch(/does not support --keyless-upstream/i);

    const liveNoAuth = Bun.spawnSync(['bun', runnerPath, 'preflight', '--campaign', DATE_REPACK_CAMPAIGN_ID, '--live-keys'], { cwd: ROOT, env: cleanEnv });
    expect(liveNoAuth.exitCode).not.toBe(0);
    expect(liveNoAuth.stderr.toString()).toMatch(/--paid-window/i);

    // Live preflight with --out requires prepared manifest.json so prepare is never trapped by a pre-existing receipt
    const freshDir = mkdtempSync(join(tmpdir(), 'locomo-live-unprepared-'));
    try {
      const liveUnprepared = Bun.spawnSync(
        ['bun', runnerPath, 'preflight', '--campaign', DATE_REPACK_CAMPAIGN_ID, '--out', freshDir, '--live-keys', '--paid-window', 'w-test', '--budget-usd', '1', '--program-cap-usd', '5'],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(liveUnprepared.exitCode).not.toBe(0);
      expect(liveUnprepared.stderr.toString()).toMatch(/requires a prepared directory/i);
      expect(existsSync(join(freshDir, 'preflight-receipt.json'))).toBe(false);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  test('CLI counted answer and judge refuse before live preflight and pilot gates pass, and failed live recheck clears stale receipt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-counted-stage-gates-'));
    const runnerPath = join(ROOT, 'eval/runner/e6-locomo-refresh.ts');
    const cleanEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    try {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: DATE_REPACK_CAMPAIGN_ID, date_repack: true }, null, 2) + '\n');
      writeFileSync(join(dir, 'questions.json'), JSON.stringify([{ id: 'q-1', conversation: 'c1', category: 'temporal', question: 'when?', answer: 'now' }]));
      writeFileSync(join(dir, 'paste-contexts.ndjson'), JSON.stringify({ question_id: 'q-1', arm: 'whole-conversation-paste', tokens: 10, context_sha256: 'abc', prompt: 'hi' }) + '\n');

      const ansRes = Bun.spawnSync(
        ['bun', runnerPath, 'answer', '--out', dir, '--arm', 'whole-conversation-paste', '--paid-window', 'w-gate-test', '--budget-usd', '1', '--program-cap-usd', '5'],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(ansRes.exitCode).not.toBe(0);
      expect(ansRes.stderr.toString()).toMatch(/preflight receipt/i);

      const jdgRes = Bun.spawnSync(
        ['bun', runnerPath, 'judge', '--out', dir, '--paid-window', 'w-gate-test', '--budget-usd', '1', '--program-cap-usd', '5'],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(jdgRes.exitCode).not.toBe(0);
      expect(jdgRes.stderr.toString()).toMatch(/preflight receipt/i);

      // Seed a prior passing preflight receipt + SQLite preflight run for the same window, then trigger a failing live recheck (missing keys in cleanEnv) -> prior receipt MUST be invalidated
      const pfLedger = join(dir, 'ledger.sqlite');
      initLedger({ ledgerPath: pfLedger, programCapUsd: 5, reason: 'test-recheck' });
      const pfRun = BudgetRun.open({ runner: 'e6-locomo-preflight:w-gate-test', budgetUsd: 1, estimateUsd: 0.03, ledgerPath: pfLedger, programCapUsd: 5 });
      closeRun(pfLedger, pfRun.runId);
      const pfReceipt = join(dir, 'preflight-receipt.json');
      writeFileSync(pfReceipt, JSON.stringify({
        ok: true, mode: 'live', campaign: DATE_REPACK_CAMPAIGN_ID, paid_window: 'w-gate-test',
        preflight_run_id: pfRun.runId, budget_ledger_path: pfLedger, checked_at: '2026-12-09T00:00:00Z',
      }));
      const recheck = Bun.spawnSync(
        ['bun', runnerPath, 'preflight', '--out', dir, '--live-keys', '--paid-window', 'w-gate-test', '--budget-usd', '1', '--program-cap-usd', '5'],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(recheck.exitCode).not.toBe(0);
      expect(existsSync(pfReceipt)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepare without --campaign refuses to overwrite an existing date-repack output directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-prepare-guard-'));
    try {
      const manifestPath = join(dir, 'manifest.json');
      const origManifest = JSON.stringify({ campaign: DATE_REPACK_CAMPAIGN_ID, date_repack: true }, null, 2) + '\n';
      writeFileSync(manifestPath, origManifest);
      expect(resolveCampaignForOutDir([], dir).id).toBe(DATE_REPACK_CAMPAIGN_ID);

      const runnerPath = join(ROOT, 'eval/runner/e6-locomo-refresh.ts');
      const res = Bun.spawnSync(['bun', runnerPath, 'prepare', '--out', dir], { cwd: ROOT });
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr.toString()).toMatch(/non-empty output directory/i);
      expect(readFileSync(manifestPath, 'utf8')).toBe(origManifest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('assertCountedLaunchGates binds canonical budget_ledger_path, exact 10 pilot questions, and rejects does_not_fit rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-launch-gates-'));
    const slug = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const ledgerPath = join(dir, 'ledger.sqlite');
    const otherLedgerPath = join(dir, 'other-ledger.sqlite');
    const pilotQs = selectPilotQuestions(loadFrozenLocomoSelection() as unknown as Parameters<typeof selectPilotQuestions>[0], 10)
      .map(q => ({ id: q.id, conversation: q.conversation, category: q.category }));
    try {
      // 1. Missing preflight-receipt.json
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/preflight receipt/i);

      // 2. Mismatched paid_window or missing checked_at fails closed
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-old', checked_at: '2026-12-09T00:00:00Z',
        preflight_run_id: 'pf-placeholder', budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/passing live preflight/i);

      // 2b. Missing budget_ledger_path in receipt fails closed (Ex 14 #1)
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-1', checked_at: '2026-12-09T00:00:00Z',
        preflight_run_id: 'pf-placeholder', gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/budget_ledger_path/i);

      // 2c. Receipt points to non-existent ledger file -> fails closed (Ex 14 #1)
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-1', checked_at: '2026-12-09T00:00:00Z',
        preflight_run_id: 'pf-placeholder', budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/does not exist/i);

      // Initialize real canonical ledger with a real preflight run, then verify a different --budget-ledger is rejected (Ex 14 #1 + GST-6125 #1)
      initLedger({ ledgerPath, programCapUsd: 85, reason: 'test-canonical' });
      const pfRun = BudgetRun.open({ runner: 'e6-locomo-preflight:w-1', budgetUsd: 1, estimateUsd: 0.03, ledgerPath, programCapUsd: 85 });
      closeRun(ledgerPath, pfRun.runId);
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-1', checked_at: '2026-12-09T00:00:00Z',
        preflight_run_id: pfRun.runId, budget_ledger_path: ledgerPath, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      initLedger({ ledgerPath: otherLedgerPath, programCapUsd: 85, reason: 'test-other' });
      expect(() => assertLivePreflightGate(dir, campaign, 'w-1', otherLedgerPath)).toThrow(/does not match live preflight receipt/i);
      expect(() => assertLivePreflightGate(dir, campaign, 'w-1', '')).toThrow(/missing --budget-ledger/i);
      // .json alias resolves canonically via ledgerPaths to the same .sqlite ledger
      expect(() => assertLivePreflightGate(dir, campaign, 'w-1', join(dir, 'ledger.json'))).not.toThrow();

      // 3. Pilot question count pinned strictly to 10 on date-repack campaign (Ex 14 #6)
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(pilotQs.slice(0, 5)));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/requires exactly 10 pilot questions/i);

      // Valid 10-Q pilot-questions.json, missing pilot-retrieve-receipt.json
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(pilotQs));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/pilot retrieve receipt/i);

      // 4. Valid 10-Q pilot retrieve receipt, but only 1/10 answers present -> MUST FAIL
      writeFileSync(join(dir, 'pilot-retrieve-receipt.json'), JSON.stringify({
        pilot: true, campaign: campaign.id, date_repack: true, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        questions_retrieved: 10, fidelity: { embedding_deferred_pages: 0, rerank_missing_queries: 0 },
      }));
      const arms = [campaign.gbrainArm, 'whole-conversation-paste'] as const;
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      const partialJudgments: string[] = [];
      const okAnsDigest = judgedAnswerDigest({ text: 'ok', context_sha256: 'ctx-pilot' });
      for (const arm of arms) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const reader of campaign.readers) {
          writeFileSync(join(armDir, `${slug(reader)}.ndjson`), JSON.stringify({ question_id: pilotQs[0]!.id, arm, reader, outcome: 'scored', text: 'ok', context_sha256: 'ctx-pilot' }) + '\n');
          partialJudgments.push(JSON.stringify({ question_id: pilotQs[0]!.id, arm, reader, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1, answer_sha256: okAnsDigest }));
        }
      }
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), partialJudgments.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(new RegExp(`missing pilot answer.*${pilotQs[1]!.id}`, 'i'));

      // 5. Write all 10 scored pilot answers for all 3 readers x 2 arms, plus all 60 scored judgments -> PASSES
      const judgmentLines: string[] = [];
      for (const arm of arms) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        for (const reader of campaign.readers) {
          writeFileSync(
            join(armDir, `${slug(reader)}.ndjson`),
            pilotQs.map(q => JSON.stringify({ question_id: q.id, arm, reader, outcome: 'scored', text: 'ok', context_sha256: 'ctx-pilot' })).join('\n') + '\n',
          );
          for (const q of pilotQs) {
            judgmentLines.push(JSON.stringify({ question_id: q.id, arm, reader, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1, answer_sha256: okAnsDigest }));
          }
        }
      }
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/missing or failed pilot judgment/i);
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), judgmentLines.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).not.toThrow();

      // 6. Explicit rejection of does_not_fit row in pilot gate (Ex 14 #7)
      const pasteOpusPath = join(dir, 'pilot', 'answers', 'whole-conversation-paste', `${slug('anthropic:claude-opus-5-5')}.ndjson`);
      writeFileSync(
        pasteOpusPath,
        pilotQs.map((q, idx) => JSON.stringify({
          question_id: q.id,
          arm: 'whole-conversation-paste',
          reader: 'anthropic:claude-opus-5-5',
          outcome: idx === 0 ? 'does_not_fit' : 'scored',
          answer: idx === 0 ? '' : 'ok',
        })).join('\n') + '\n',
      );
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1', ledgerPath)).toThrow(/failed pilot answer \(does_not_fit\)/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('validatePublicationGate enforces retrieve-receipt provenance and full retrieval coverage/fidelity', () => {
    const baseCoverage = campaign.readers.flatMap(reader => [
      { reader, arm: campaign.gbrainArm, accounted: 200, readerErrors: 0, judgeErrors: 0 },
      { reader, arm: 'whole-conversation-paste' as const, accounted: 200, readerErrors: 0, judgeErrors: 0 },
    ]);
    const okPanels = { 'openai:gpt-6.2-astra': { check: { passes: true } } };

    const missingReceipt = validatePublicationGate({
      expectedQuestions: 200, armCoverage: baseCoverage, panelReports: okPanels, requiredJudges: ['openai:gpt-6.2-astra'],
      retrievalCheck: { receiptPresent: false, receiptCommitMatches: false, receiptVersionMatches: false, uniqueQuestionIds: 200, deferredPages: 0, rerankMissing: 0 },
    });
    expect(missingReceipt.passes).toBe(false);
    expect(missingReceipt.reasons.join('; ')).toMatch(/missing retrieve-receipt\.json/);

    const badCoverage = validatePublicationGate({
      expectedQuestions: 200, armCoverage: baseCoverage, panelReports: okPanels, requiredJudges: ['openai:gpt-6.2-astra'],
      retrievalCheck: { receiptPresent: true, receiptCommitMatches: true, receiptVersionMatches: true, uniqueQuestionIds: 199, deferredPages: 1, rerankMissing: 2 },
    });
    expect(badCoverage.passes).toBe(false);
    expect(badCoverage.reasons.join('; ')).toMatch(/incomplete retrieval coverage/);
    expect(badCoverage.reasons.join('; ')).toMatch(/deferred embedding pages/);
    expect(badCoverage.reasons.join('; ')).toMatch(/missing rerank queries/);

    const clean = validatePublicationGate({
      expectedQuestions: 200, armCoverage: baseCoverage, panelReports: okPanels, requiredJudges: ['openai:gpt-6.2-astra'],
      retrievalCheck: { receiptPresent: true, receiptCommitMatches: true, receiptVersionMatches: true, uniqueQuestionIds: 200, deferredPages: 0, rerankMissing: 0 },
    });
    expect(clean.passes).toBe(true);
    expect(clean.reasons).toEqual([]);
  });

  test('mergeRetrieveRuns preserves cumulative retrieval spend across partial and no-op resumes', () => {
    const r1 = mergeRetrieveRuns(null, { runId: 'run-1', committedUsd: 0.25 });
    expect(r1.cumulative_retrieve_usd).toBeCloseTo(0.25, 6);
    const r2 = mergeRetrieveRuns({ retrieve_runs: r1.retrieve_runs }, { runId: 'run-2', committedUsd: 0.15 });
    expect(r2.cumulative_retrieve_usd).toBeCloseTo(0.4, 6);
    // No-op resume must keep cumulative spend intact
    const r3 = mergeRetrieveRuns({ retrieve_runs: r2.retrieve_runs }, null);
    expect(r3.cumulative_retrieve_usd).toBeCloseTo(0.4, 6);
    // Legacy single-run receipt upgrades cleanly
    const legacy = mergeRetrieveRuns({ budget_run_id: 'legacy-1', ledger_status: { run: { committed_usd: 0.3 } } }, null);
    expect(legacy.cumulative_retrieve_usd).toBeCloseTo(0.3, 6);
  });

  test('reconstructRetrieveRuns scopes strictly to loggedRunIds, resolves .json via ledgerPaths, and fails closed on unrecoverable runs (Ex 14 #4 & #5)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-ledger-reconstruct-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const jsonAliasPath = join(dir, 'ledger.json');
    try {
      initLedger({ ledgerPath, programCapUsd: 20, reason: 'test' });
      // Simulated crash in this out-dir: r1 logged to retrieve-runs.ndjson before crashing
      const r1 = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-crash', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const e1 = r1.reserve(0.3, 'conv-1');
      r1.settle(e1, { usd: 0.25, input_tokens: 100, output_tokens: 10 });
      closeRun(ledgerPath, r1.runId);

      // Resume r2 in this out-dir
      const r2 = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-crash', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const e2 = r2.reserve(0.2, 'conv-2');
      r2.settle(e2, { usd: 0.15, input_tokens: 100, output_tokens: 10 });
      closeRun(ledgerPath, r2.runId);

      // Unrelated campaign/out-dir retrieve run in the same shared ledger MUST NOT leak in
      const rOther = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-unrelated-campaign', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const eOther = rOther.reserve(1.0, 'other-conv');
      rOther.settle(eOther, { usd: 0.99, input_tokens: 500, output_tokens: 50 });
      closeRun(ledgerPath, rOther.runId);

      // Pilot run in the same ledger MUST NOT leak in
      const rp = BudgetRun.open({ runner: 'e6-locomo-retrieve-pilot:w-crash', budgetUsd: 1, estimateUsd: 0.1, ledgerPath, programCapUsd: 20 });
      const ep = rp.reserve(0.1, 'pilot-1');
      rp.settle(ep, { usd: 0.05, input_tokens: 10, output_tokens: 1 });
      closeRun(ledgerPath, rp.runId);

      // Pass .json alias path -> resolved via ledgerPaths to .sqlite; strictly scopes to [r1, r2]
      const res = reconstructRetrieveRuns(null, [r1.runId, r2.runId], jsonAliasPath, false);
      expect(res.retrieve_runs[r1.runId]).toBeCloseTo(0.25, 6);
      expect(res.retrieve_runs[r2.runId]).toBeCloseTo(0.15, 6);
      expect(res.retrieve_runs[rOther.runId]).toBeUndefined();
      expect(res.retrieve_runs[rp.runId]).toBeUndefined();
      expect(res.cumulative_retrieve_usd).toBeCloseTo(0.4, 6);

      // Missing logged run ID in SQLite -> MUST FAIL CLOSED
      expect(() => reconstructRetrieveRuns(null, [r1.runId, 'missing-run-id'], ledgerPath, false)).toThrow(/cannot recover logged retrieve run/i);

      // Missing ledger file with logged run IDs -> MUST FAIL CLOSED
      expect(() => reconstructRetrieveRuns(null, [r1.runId], join(dir, 'nonexistent.sqlite'), false)).toThrow(/does not exist/i);

      // Pilot run ID accidentally passed in counted mode -> MUST FAIL CLOSED
      expect(() => reconstructRetrieveRuns(null, [rp.runId], ledgerPath, false)).toThrow(/mismatched runner/i);

      // Answer/judge stage run ID accidentally passed -> MUST FAIL CLOSED
      const rAns = BudgetRun.open({ runner: 'e6-locomo-answer:w-crash', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const eAns = rAns.reserve(0.5, 'ans-1');
      rAns.settle(eAns, { usd: 0.42, input_tokens: 200, output_tokens: 20 });
      closeRun(ledgerPath, rAns.runId);
      expect(() => reconstructRetrieveRuns(null, [rAns.runId], ledgerPath, false)).toThrow(/mismatched runner/i);

      // Prior base-version receipt carrying both local + foreign runs -> authoritative local log drops foreign run
      const pollutedPrior = {
        retrieve_runs: { [r1.runId]: 0.25, [rOther.runId]: 0.99 },
        budget_run_id: r1.runId,
      };
      const healed = reconstructRetrieveRuns(pollutedPrior, [r1.runId], ledgerPath, false, { paidWindow: 'w-crash' });
      expect(Object.keys(healed.retrieve_runs)).toEqual([r1.runId]);
      expect(healed.retrieve_runs[rOther.runId]).toBeUndefined();
      expect(healed.cumulative_retrieve_usd).toBeCloseTo(0.25, 6);

      // Lost run log on resume without output-specific provenance -> MUST FAIL CLOSED (GST-6125 #4)
      const lostLogPriorNoProv = {
        retrieve_runs: { [r1.runId]: 0.25, [rOther.runId]: 0.99 },
        budget_run_id: r1.runId,
      };
      expect(() => reconstructRetrieveRuns(lostLogPriorNoProv, [r2.runId], ledgerPath, false, { paidWindow: 'w-crash' })).toThrow(
        /output-specific provenance/i,
      );

      // Lost run log on resume WITH output-specific provenance -> BOTH r1 and r2 summed while foreign-window rOther dropped!
      const outSha = retrieveOutDirSha256(dir);
      const lostLogPrior = {
        retrieve_runs: { [r1.runId]: 0.25, [rOther.runId]: 0.99 },
        budget_run_id: r1.runId,
        out_dir_sha256: outSha,
        retrieve_run_provenance: { [r1.runId]: outSha },
      };
      const resumed = reconstructRetrieveRuns(lostLogPrior, [r2.runId], ledgerPath, false, { paidWindow: 'w-crash', outDir: dir });
      expect(resumed.retrieve_runs[r1.runId]).toBeCloseTo(0.25, 6);
      expect(resumed.retrieve_runs[r2.runId]).toBeCloseTo(0.15, 6);
      expect(resumed.retrieve_runs[rOther.runId]).toBeUndefined();
      expect(resumed.cumulative_retrieve_usd).toBeCloseTo(0.4, 6);

      // Legacy no-op resume with pre-existing retrieval rows and zero attributable run IDs -> MUST FAIL CLOSED
      expect(() => reconstructRetrieveRuns(null, [], ledgerPath, false, { existingRowCount: 10 })).toThrow(
        /zero attributable budget runs/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('repeating live preflight for the same out-dir with a different ledger or window fails closed before first probe and preserves binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-preflight-bind-'));
    const sharedLedger = join(dir, 'shared-ledger.sqlite');
    const defaultLedger = join(dir, 'ledger.sqlite');
    try {
      initLedger({ ledgerPath: sharedLedger, programCapUsd: 85, reason: 'shared' });
      let probeCalls = 0;
      const okFetch = (async () => {
        probeCalls++;
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'ok' }],
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { prompt_tokens: 1, completion_tokens: 1, input_tokens: 1, output_tokens: 1 },
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      // 1. First preflight fails mid-probe (HTTP 401) -> binding STILL persists on disk
      let failedCalls = 0;
      const failFetch = (async () => {
        failedCalls++;
        return new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 });
      }) as unknown as typeof fetch;
      const fakeEnv = {
        ANTHROPIC_API_KEY: ['sk', 'ant', 'test'].join('-'),
        GEMINI_API_KEY: ['AIza', 'test', 'key'].join(''),
        OPENAI_API_KEY: ['sk', 'openai', 'test'].join('-'),
        PARTICLE_API_KEY: ['pt', 'test', 'key'].join('-'),
        VOYAGE_API_KEY: ['pa', 'test', 'key'].join('-'),
      };
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          liveKeys: true,
          paidWindow: 'w-bind-test',
          budgetAuth: { ledgerPath: sharedLedger, budgetUsd: 5, programCapUsd: 85 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION, packageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256 },
          env: fakeEnv,
          fetchImpl: failFetch,
        }),
      ).rejects.toThrow();
      expect(failedCalls).toBeGreaterThan(0);

      // 2. Retry omitting --budget-ledger (defaultLedger) MUST FAIL CLOSED before calling any probe
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          liveKeys: true,
          paidWindow: 'w-bind-test',
          budgetAuth: { ledgerPath: defaultLedger, budgetUsd: 5, programCapUsd: 85 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION, packageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256 },
          env: fakeEnv,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/already bound to/i);
      expect(probeCalls).toBe(0);
      expect(existsSync(defaultLedger)).toBe(false);

      // 3. Retry with a different paid_window MUST ALSO FAIL CLOSED before calling any probe
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          liveKeys: true,
          paidWindow: 'w-other-window',
          budgetAuth: { ledgerPath: sharedLedger, budgetUsd: 5, programCapUsd: 85 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION, packageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256 },
          env: fakeEnv,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/already bound to paid_window/i);
      expect(probeCalls).toBe(0);

      // 4. Retry with the original sharedLedger and paidWindow succeeds and preserves receipt across mismatch CLI check
      const okRep = await runCampaignPreflight({
        campaign,
        out: dir,
        liveKeys: true,
        paidWindow: 'w-bind-test',
        budgetAuth: { ledgerPath: sharedLedger, budgetUsd: 5, programCapUsd: 85 },
        gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION, packageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256 },
        env: fakeEnv,
        fetchImpl: okFetch,
      });
      expect(okRep.ok).toBe(true);
      expect(probeCalls).toBe(3);

      // Direct binding helper check: matching ledger/window succeeds, mismatch throws
      expect(() => assertAndRecordPreflightLedgerBinding(dir, campaign, 'w-bind-test', sharedLedger)).not.toThrow();
      expect(() => assertAndRecordPreflightLedgerBinding(dir, campaign, 'w-bind-test', defaultLedger)).toThrow(/already bound to/i);

      // 5. Removing/moving the bound SQLite ledger MUST make a same-path retry fail closed before any probe or ledger recreation
      rmSync(sharedLedger, { force: true });
      const callsBeforeMissing = probeCalls;
      await expect(
        runCampaignPreflight({
          campaign,
          out: dir,
          liveKeys: true,
          paidWindow: 'w-bind-test',
          budgetAuth: { ledgerPath: sharedLedger, budgetUsd: 5, programCapUsd: 85 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION, packageSha256: DATE_REPACK_GBRAIN_PACKAGE_SHA256 },
          env: fakeEnv,
          fetchImpl: okFetch,
        }),
      ).rejects.toThrow(/bound budget ledger .* is missing/i);
      expect(probeCalls).toBe(callsBeforeMissing);
      expect(existsSync(sharedLedger)).toBe(false);

      // 6. Concurrent/competing first preflight losing atomic wx before winner opens its SQLite run MUST fail closed
      const raceDir = mkdtempSync(join(tmpdir(), 'locomo-preflight-race-'));
      const raceLedgerA = join(raceDir, 'a.sqlite');
      const raceLedgerB = join(raceDir, 'b.sqlite');
      try {
        assertAndRecordPreflightLedgerBinding(raceDir, campaign, 'w-race', raceLedgerA);
        expect(() => assertAndRecordPreflightLedgerBinding(raceDir, campaign, 'w-race', raceLedgerB)).toThrow(/already bound to/i);
        expect(() => assertAndRecordPreflightLedgerBinding(raceDir, campaign, 'w-race', raceLedgerA)).toThrow(/bound budget ledger .* is missing/i);
      } finally {
        rmSync(raceDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('assertPanelCompleteness requires exact 120 distinct draws, exact 60 per arm, and all readers', () => {
    const allReaders = new Set(campaign.readers);
    expect(() => assertPanelCompleteness(campaign, 120, { [campaign.gbrainArm]: 60, 'whole-conversation-paste': 60 }, allReaders, campaign.readers, 120)).not.toThrow();
    expect(() => assertPanelCompleteness(campaign, 100, { [campaign.gbrainArm]: 50, 'whole-conversation-paste': 50 }, allReaders, campaign.readers, 100)).toThrow(/exactly 120/);
    expect(() => assertPanelCompleteness(campaign, 240, { [campaign.gbrainArm]: 120, 'whole-conversation-paste': 120 }, allReaders, campaign.readers, 240)).toThrow(/exactly 120/);
    expect(() => assertPanelCompleteness(campaign, 120, { [campaign.gbrainArm]: 80, 'whole-conversation-paste': 40 }, allReaders, campaign.readers, 120)).toThrow(/exactly 60/);
    expect(() => assertPanelCompleteness(campaign, 120, { [campaign.gbrainArm]: 60, 'whole-conversation-paste': 60 }, allReaders, campaign.readers, 119)).toThrow(/duplicate item ids/);
    const missingReader = new Set(campaign.readers.slice(0, 2));
    expect(() => assertPanelCompleteness(campaign, 120, { [campaign.gbrainArm]: 60, 'whole-conversation-paste': 60 }, missingReader, campaign.readers, 120)).toThrow(/missing reader/);
  });

  test('CLI analyze deduplicates retrieval rows so retrieval summary matches publication gate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-analyze-dedupe-'));
    const runnerPath = join(ROOT, 'eval/runner/e6-locomo-refresh.ts');
    try {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: DATE_REPACK_CAMPAIGN_ID, date_repack: true }));
      writeFileSync(join(dir, 'questions.json'), JSON.stringify([{ id: 'q-1', conversation: 'c1', category: 'temporal' }, { id: 'q-2', conversation: 'c1', category: 'temporal' }]));
      // Duplicate q-1 row (0.0 then updated 1.0) plus q-2 (0.0) -> deduped recall_all_5 MUST be 0.5, NOT 0.333!
      const rows = [
        { question_id: 'q-1', recall_all_5: 0, recall_any_5: 0, recall_all_10: 0, recall_any_10: 0, packed_tokens: 900, date_repack: true, rerank_present: true, embedding_deferred_pages: 0 },
        { question_id: 'q-1', recall_all_5: 1, recall_any_5: 1, recall_all_10: 1, recall_any_10: 1, packed_tokens: 100, date_repack: true, rerank_present: true, embedding_deferred_pages: 0 },
        { question_id: 'q-2', recall_all_5: 0, recall_any_5: 0, recall_all_10: 0, recall_any_10: 0, packed_tokens: 300, date_repack: true, rerank_present: true, embedding_deferred_pages: 0 },
      ];
      writeFileSync(join(dir, 'retrievals.ndjson'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      const res = Bun.spawnSync(['bun', runnerPath, 'analyze', '--out', dir, '--allow-partial'], { cwd: ROOT });
      expect(res.exitCode).toBe(0);
      const analysis = JSON.parse(readFileSync(join(dir, 'analysis.json'), 'utf8'));
      expect(analysis.retrieval.questions).toBe(2);
      expect(analysis.retrieval.recall_all_5).toBeCloseTo(0.5, 6);
      expect(analysis.retrieval.avg_packed_tokens).toBeCloseTo(200, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Ex 14 Commit 1 runner-hardening fixes (GST-6062)', () => {
  const campaign = CAMPAIGNS[DATE_REPACK_CAMPAIGN_ID];
  const legacyCampaign = CAMPAIGNS[LEGACY_CAMPAIGN_ID];
  const runnerPath = join(ROOT, 'eval/runner/e6-locomo-refresh.ts');

  test('Ex 14 #2: paid panel-label enforces counted launch gates while keyless panel-label stays independent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-panel-label-gate-'));
    const cleanEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
    const slug = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '_');
    try {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: DATE_REPACK_CAMPAIGN_ID, date_repack: true }));
      const panelDir = join(dir, 'panel', slug('openai:gpt-6.2-astra'));
      mkdirSync(panelDir, { recursive: true });
      const item = { id: 'item-001', question: '[temporal] When?', reference: 'May 2023', answer: 'May 2023' };
      writeFileSync(join(panelDir, 'items.jsonl'), JSON.stringify(item) + '\n');

      // Paid panel-label MUST fail closed before contacting providers when launch gates are unsatisfied
      const paidBlocked = Bun.spawnSync(
        [
          'bun', runnerPath, 'panel-label',
          '--out', dir,
          '--judge', 'openai:gpt-6.2-astra',
          '--paid-window', 'w-panel-gate',
          '--budget-usd', '1',
          '--program-cap-usd', '5',
        ],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(paidBlocked.exitCode).not.toBe(0);
      expect(paidBlocked.stderr.toString()).toMatch(/preflight receipt/i);

      // Keyless panel-label MUST stay independent of preflight/pilot launch gates
      let hits = 0;
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++;
          return new Response(
            JSON.stringify({
              id: 'msg_keyless',
              content: [{ type: 'text', text: JSON.stringify({ label: 'yes', reason: 'matches' }) }],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      try {
        const proc = Bun.spawn(
          [
            'bun', runnerPath, 'panel-label',
            '--out', dir,
            '--judge', 'openai:gpt-6.2-astra',
            '--keyless-upstream', `http://127.0.0.1:${server.port}`,
          ],
          { cwd: ROOT, env: cleanEnv, stdout: 'pipe', stderr: 'pipe' },
        );
        const exitCode = await proc.exited;
        const stderrText = await new Response(proc.stderr).text();
        expect(exitCode, stderrText).toBe(0);
        expect(hits).toBe(1);
        const voteFile = join(panelDir, `votes-${slug('anthropic:claude-opus-5-5')}.keyless.jsonl`);
        expect(existsSync(voteFile)).toBe(true);
        const rows = readFileSync(voteFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; item_sha256: string; error?: string });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe('item-001');
        expect(rows[0]?.item_sha256).toBe(panelItemHash(item));
        expect(rows[0]?.error).toBeUndefined();
      } finally {
        server.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #3: preflight probes price from provider response usage and retain reservation on unknown billing or HTTP 5xx', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-preflight-pricing-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const mockEnv: Record<string, string> = Object.fromEntries(
      [...campaign.requiredProbeKeys, ...campaign.requiredNonProbedKeys].map(k => [k, 'fixture-value']),
    );
    try {
      // Direct unit checks on measurePreflightProbeCost
      const anthRes = new Response(
        JSON.stringify({ id: 'msg_1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 200, output_tokens: 50 } }),
        { status: 200 },
      );
      const anthCost = await measurePreflightProbeCost(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: JSON.stringify({ model: 'claude-haiku-5-5' }) },
        anthRes,
      );
      expect(anthCost).not.toBeNull();
      // claude-haiku-5-5: $0.1/1M in + $0.5/1M out => (200*0.1 + 50*0.5)/1e6 = 0.000045
      expect(anthCost!.usd).toBeCloseTo(0.000045, 9);
      expect(anthCost!.input_tokens).toBe(200);
      expect(anthCost!.output_tokens).toBe(50);

      const oaiRes = new Response(
        JSON.stringify({ id: 'resp_1', model: 'gpt-6-luna', output_text: 'ok', usage: { input_tokens: 100, output_tokens: 20 } }),
        { status: 200 },
      );
      const oaiCost = await measurePreflightProbeCost(
        'https://api.openai.com/v1/responses',
        { method: 'POST', body: JSON.stringify({ model: 'gpt-6-luna' }) },
        oaiRes,
      );
      expect(oaiCost).not.toBeNull();
      // gpt-6-luna: $0.1/1M in + $0.5/1M out => (100*0.1 + 20*0.5)/1e6 = 0.000020
      expect(oaiCost!.usd).toBeCloseTo(0.00002, 9);
      expect(oaiCost!.input_tokens).toBe(100);
      expect(oaiCost!.output_tokens).toBe(20);

      // Gemini probe with priced modelVersion settles from usageMetadata
      const gemPricedRes = new Response(
        JSON.stringify({ modelVersion: 'gemini-2.5-flash', candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40 } }),
        { status: 200 },
      );
      const gemPricedCost = await measurePreflightProbeCost(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
        { method: 'POST', body: '{}' },
        gemPricedRes,
      );
      expect(gemPricedCost).not.toBeNull();
      // gemini-2.5-flash: $0.3/1M in + $2.5/1M out => (100*0.3 + 40*2.5)/1e6 = 0.000130
      expect(gemPricedCost!.usd).toBeCloseTo(0.00013, 9);

      // Unknown billing (unpriced alias without modelVersion, missing usage, or HTTP 5xx) MUST return null (retain reservation)
      const gemUnknownRes = new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } }),
        { status: 200 },
      );
      expect(await measurePreflightProbeCost(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
        { method: 'POST', body: '{}' },
        gemUnknownRes,
      )).toBeNull();

      const missingUsage200 = new Response(JSON.stringify({ output_text: 'ok' }), { status: 200 });
      expect(await measurePreflightProbeCost(
        'https://api.openai.com/v1/responses',
        { method: 'POST', body: JSON.stringify({ model: 'gpt-6-luna' }) },
        missingUsage200,
      )).toBeNull();

      const http503 = new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
      expect(await measurePreflightProbeCost(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: JSON.stringify({ model: 'claude-haiku-5-5' }) },
        http503,
      )).toBeNull();

      const http401 = new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 });
      expect(await measurePreflightProbeCost(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: JSON.stringify({ model: 'claude-haiku-5-5' }) },
        http401,
      )).toEqual({ usd: 0, input_tokens: 0, output_tokens: 0 });

      // End-to-end live preflight ledger entries: Anthropic+OpenAI reconciled from usage, Gemini unpriced alias retains reservation
      const mixedFetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('anthropic.com')) {
          return new Response(JSON.stringify({ id: 'msg_live', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 200, output_tokens: 50 } }), { status: 200 });
        }
        if (url.includes('openai.com')) {
          return new Response(JSON.stringify({ id: 'resp_live', model: 'gpt-6-luna', output_text: 'ok', usage: { input_tokens: 100, output_tokens: 20 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } }), { status: 200 });
      }) as unknown as typeof fetch;

      await runCampaignPreflight({
        campaign,
        liveKeys: true,
        paidWindow: 'w-price-check',
        budgetAuth: { ledgerPath, budgetUsd: 5, programCapUsd: 50 },
        gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
        env: mockEnv,
        fetchImpl: mixedFetch,
        cwd: ROOT,
      });

      const db = new Database(ledgerPath, { readonly: true });
      try {
        const rows = db.query('SELECT description, status, actual_usd, input_tokens, output_tokens FROM entries ORDER BY description').all() as Array<{
          description: string; status: string; actual_usd: number; input_tokens: number | null; output_tokens: number | null;
        }>;
        expect(rows).toHaveLength(3);
        const anthRow = rows.find(r => r.description.includes('anthropic.com'))!;
        const oaiRow = rows.find(r => r.description.includes('openai.com'))!;
        const gemRow = rows.find(r => r.description.includes('googleapis.com'))!;
        expect(anthRow.status).toBe('reconciled');
        expect(anthRow.actual_usd).toBeCloseTo(0.000045, 9);
        expect(anthRow.input_tokens).toBe(200);
        expect(anthRow.output_tokens).toBe(50);
        expect(oaiRow.status).toBe('reconciled');
        expect(oaiRow.actual_usd).toBeCloseTo(0.00002, 9);
        expect(oaiRow.input_tokens).toBe(100);
        expect(oaiRow.output_tokens).toBe(20);
        // Unpriced gemini-flash-latest with no modelVersion retains conservative $0.01 reservation
        expect(gemRow.status).toBe('charged-reservation');
        expect(gemRow.actual_usd).toBeCloseTo(0.01, 6);
      } finally {
        db.close();
      }

      // HTTP 500 during live preflight MUST retain the conservative reservation (not settle $0)
      const ledger500 = join(dir, 'ledger-500.sqlite');
      const fetch500 = (async () => new Response(JSON.stringify({ error: { message: 'internal' } }), { status: 500 })) as unknown as typeof fetch;
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
          paidWindow: 'w-500-check',
          budgetAuth: { ledgerPath: ledger500, budgetUsd: 5, programCapUsd: 50 },
          gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
          env: mockEnv,
          fetchImpl: fetch500,
          cwd: ROOT,
        }),
      ).rejects.toThrow(/preflight aborted/i);
      const db500 = new Database(ledger500, { readonly: true });
      try {
        const rows500 = db500.query('SELECT status, actual_usd FROM entries').all() as Array<{ status: string; actual_usd: number }>;
        expect(rows500.length).toBeGreaterThan(0);
        for (const r of rows500) {
          expect(r.status).toBe('charged-reservation');
          expect(r.actual_usd).toBeCloseTo(0.01, 6);
        }
      } finally {
        db500.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #6: pins --pilot-count strictly to 10 on date-repack campaign while preserving legacy override', () => {
    expect(resolvePilotCountForCampaign(10, campaign)).toBe(10);
    expect(() => resolvePilotCountForCampaign(5, campaign)).toThrow(/pins --pilot-count strictly to 10/i);
    expect(() => resolvePilotCountForCampaign(20, campaign)).toThrow(/pins --pilot-count strictly to 10/i);
    // Legacy campaign preserves custom --pilot-count override
    expect(resolvePilotCountForCampaign(5, legacyCampaign)).toBe(5);
    expect(resolvePilotCountForCampaign(20, legacyCampaign)).toBe(20);

    const dir = mkdtempSync(join(tmpdir(), 'locomo-pilot-pin-'));
    try {
      const targetOut = join(dir, 'fresh-out');
      const cleanEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
      const res = Bun.spawnSync(
        ['bun', runnerPath, 'prepare', '--campaign', DATE_REPACK_CAMPAIGN_ID, '--out', targetOut, '--pilot-count', '5'],
        { cwd: ROOT, env: cleanEnv },
      );
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr.toString()).toMatch(/pins --pilot-count strictly to 10/i);
      expect(existsSync(join(targetOut, 'manifest.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Ex 14 #8: requires complete frozen 200-question judgment pool offline and binds panel report to final judgment pool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-panel-pool-bind-'));
    const slug = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
    const judge = 'openai:gpt-6.2-astra';
    const arms = [campaign.gbrainArm, 'whole-conversation-paste'] as const;
    // Offline selection manifest loads directly from eval/data/locomo10-s3-selection.json with zero corpus download
    const committedSelection = loadFrozenLocomoSelection();
    expect(committedSelection.length).toBe(200);
    expect(computeQuestionsSelectionSha256(committedSelection)).toMatch(/^[a-f0-9]{64}$/);
    try {
      // Build offline 200-question fixture matching committed metadata + synthetic question/answer digests
      const qs = committedSelection.map((entry, i) => ({
        id: entry.id,
        conversation: entry.conversation,
        category: entry.category,
        question: `Synthetic Question ${i + 1}?`,
        answer: `Synthetic Answer ${i + 1}`,
        abstention: entry.abstention,
        gold: [...entry.gold],
      }));
      const fixtureSelection: FrozenLocomoSelectionEntry[] = qs.map(q => ({
        id: q.id,
        conversation: q.conversation,
        category: q.category,
        abstention: q.abstention,
        gold: q.gold,
        question_sha256: sha256Hex(q.question),
        answer_sha256: sha256Hex(q.answer),
      }));

      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ campaign: DATE_REPACK_CAMPAIGN_ID, date_repack: true }, null, 2) + '\n');
      writeFileSync(join(dir, 'questions.json'), JSON.stringify(qs, null, 2) + '\n');
      writeFileSync(join(dir, 'retrieve-receipt.json'), JSON.stringify({
        schema: 'e6-locomo-retrieve-receipt/v1',
        campaign: DATE_REPACK_CAMPAIGN_ID,
        date_repack: true,
        gbrain_commit: DATE_REPACK_GBRAIN_COMMIT,
        gbrain_version: DATE_REPACK_GBRAIN_VERSION,
        cumulative_retrieve_usd: 0.12,
      }, null, 2) + '\n');
      writeFileSync(
        join(dir, 'retrievals.ndjson'),
        qs.map(q => JSON.stringify({
          question_id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length,
          service_ms: 10, hits: 5, rerank_present: true, embedding_deferred_pages: 0,
          recall_all_5: q.abstention ? null : 1, recall_any_5: q.abstention ? null : 1,
          recall_all_10: q.abstention ? null : 1, recall_any_10: q.abstention ? null : 1,
          packed_tokens: 500, packed_sources: 3, context_sha256: `ctx-${q.id}`, date_repack: true,
        })).join('\n') + '\n',
      );

      mkdirSync(join(dir, 'judgments'), { recursive: true });
      const allJudgments: Array<Record<string, unknown>> = [];
      for (const arm of arms) {
        const armDir = join(dir, 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const reader of campaign.readers) {
          const aRows = qs.map((q, idx) => ({
            question_id: q.id, conversation: q.conversation, category: q.category, arm, reader,
            outcome: 'scored', safety_stop: false, text: idx % 2 === 0 ? q.answer : 'wrong',
            finish: 'stop', response_model: reader,
            usage: { input: 100, output: 10, cache_read: 0, cache_write: 0 }, usd: 0.001, latency_ms: 50,
            context_sha256: `ctx-${q.id}`,
          }));
          writeFileSync(join(armDir, `${slug(reader)}.ndjson`), aRows.map(r => JSON.stringify(r)).join('\n') + '\n');
          for (let idx = 0; idx < qs.length; idx++) {
            const q = qs[idx]!;
            const ok = idx % 2 === 0;
            const ansText = ok ? q.answer : 'wrong';
            allJudgments.push({
              question_id: q.id, conversation: q.conversation, category: q.category, arm, reader, judge,
              outcome: 'scored', score: ok ? 1 : 0, verdict: ok ? 'yes' : 'no', qa_trap: false, template: null, raw: [], calls: 1,
              answer_sha256: judgedAnswerDigest({ text: ansText, context_sha256: `ctx-${q.id}` }),
            });
          }
        }
      }

      const offlineEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GBRAIN_EVAL_DATASETS_DIR: join(dir, 'empty-ds') };
      const jPath = join(dir, 'judgments', `${slug(judge)}.ndjson`);

      // 0. Real CLI refuses synthetic question/answer content against committed selection manifest WITHOUT needing locomo10.json
      writeFileSync(jPath, allJudgments.map(r => JSON.stringify(r)).join('\n') + '\n');
      const cliTamperedContent = Bun.spawnSync(['bun', runnerPath, 'panel-export', '--out', dir], { cwd: ROOT, env: offlineEnv });
      expect(cliTamperedContent.exitCode).not.toBe(0);
      expect(cliTamperedContent.stderr.toString()).toMatch(/field\/content mismatch/i);
      expect(cliTamperedContent.stderr.toString()).not.toMatch(/DATASET_MISSING/i);

      const cliTamperedAnalyze = Bun.spawnSync(['bun', runnerPath, 'analyze', '--out', dir], { cwd: ROOT, env: offlineEnv });
      expect(cliTamperedAnalyze.exitCode).not.toBe(0);
      expect(cliTamperedAnalyze.stderr.toString()).toMatch(/field\/content mismatch/i);

      // 1. Incomplete judgment pool (drop 1 judgment out of 1200) -> panel-export MUST FAIL CLOSED
      writeFileSync(jPath, allJudgments.slice(0, -1).map(r => JSON.stringify(r)).join('\n') + '\n');
      await expect(cmdPanelExport(['panel-export', '--out', dir], dir, fixtureSelection)).rejects.toThrow(/incomplete judgment pool/i);

      // 2. Complete frozen 200-question judgment pool -> panel-export succeeds and stamps judgment_pool_sha256
      writeFileSync(jPath, allJudgments.map(r => JSON.stringify(r)).join('\n') + '\n');
      await cmdPanelExport(['panel-export', '--out', dir], dir, fixtureSelection);
      const panelDir = join(dir, 'panel', slug(judge));
      const panelManifest = JSON.parse(readFileSync(join(panelDir, 'manifest.json'), 'utf8')) as {
        judgment_pool_sha256?: string; export_sha256?: string; voters?: string[];
      };
      expect(panelManifest.judgment_pool_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(panelManifest.export_sha256).toMatch(/^[a-f0-9]{64}$/);

      const metas = readFileSync(join(panelDir, 'meta.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; judge_verdict: string; item_sha256: string });
      for (const voter of panelManifest.voters ?? []) {
        writeFileSync(
          join(panelDir, `votes-${slug(voter)}.jsonl`),
          metas.map(m => JSON.stringify({
            id: m.id, model: voter, item_sha256: m.item_sha256,
            text: JSON.stringify({ label: m.judge_verdict, reason: 'matches' }),
          })).join('\n') + '\n',
        );
      }

      // 3. panel-check passes and binds report.json to judgment_pool_sha256, then analyze passes publication gate
      cmdPanelCheck(['panel-check', '--out', dir, '--judge', judge], dir, fixtureSelection);
      const panelReport = JSON.parse(readFileSync(join(panelDir, 'report.json'), 'utf8')) as { judgment_pool_sha256?: string; check?: { passes?: boolean } };
      expect(panelReport.check?.passes).toBe(true);
      expect(panelReport.judgment_pool_sha256).toBe(panelManifest.judgment_pool_sha256);

      cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection);
      const analysis = JSON.parse(readFileSync(join(dir, 'analysis.json'), 'utf8')) as { publication_gate: { passes: boolean } };
      expect(analysis.publication_gate.passes).toBe(true);

      // 4. Mutate one judgment AFTER panel-export/panel-check -> BOTH panel-check and analyze MUST FAIL CLOSED
      const mutatedLast = { ...allJudgments[allJudgments.length - 1]!, score: 1, verdict: 'yes' };
      writeFileSync(jPath, [...allJudgments, mutatedLast].map(r => JSON.stringify(r)).join('\n') + '\n');
      expect(() => cmdPanelCheck(['panel-check', '--out', dir, '--judge', judge], dir, fixtureSelection)).toThrow(/stale judgment_pool_sha256/i);
      expect(() => cmdAnalyze(['analyze', '--out', dir], dir, fixtureSelection)).toThrow(/judgment_pool_sha256 mismatch/i);

      // 5. Partial 30-Q subset, duplicate ID, substituted ID, swapped conversation/category, or mutated text MUST FAIL CLOSED
      expect(checkFrozenQuestionSelection(qs.slice(0, 30), fixtureSelection).valid).toBe(false);
      expect(() => assertFrozenQuestionSelection([...qs.slice(0, 199), qs[0]!], fixtureSelection)).toThrow(/duplicate/i);
      expect(() => assertFrozenQuestionSelection([...qs.slice(0, 199), { ...qs[199]!, id: 'substituted-id' }], fixtureSelection)).toThrow(/substituted/i);
      expect(() => assertFrozenQuestionSelection([...qs.slice(0, 199), { ...qs[199]!, conversation: 'conv-wrong' }], fixtureSelection)).toThrow(/field\/content mismatch/i);
      expect(() => assertFrozenQuestionSelection([...qs.slice(0, 199), { ...qs[199]!, category: 'wrong-cat' }], fixtureSelection)).toThrow(/field\/content mismatch/i);

      writeFileSync(join(dir, 'questions.json'), JSON.stringify(qs.slice(0, 30), null, 2) + '\n');
      const subsetExport = Bun.spawnSync(['bun', runnerPath, 'panel-export', '--out', dir], { cwd: ROOT, env: offlineEnv });
      expect(subsetExport.exitCode).not.toBe(0);
      expect(subsetExport.stderr.toString()).toMatch(/frozen LoCoMo10 S3 selection/i);

      const subsetAnalyze = Bun.spawnSync(['bun', runnerPath, 'analyze', '--out', dir], { cwd: ROOT, env: offlineEnv });
      expect(subsetAnalyze.exitCode).not.toBe(0);
      expect(subsetAnalyze.stderr.toString()).toMatch(/frozen LoCoMo10 S3 selection/i);

      // Direct helper unit check: assertCompleteJudgmentPool rejects unresolved reader_error/does_not_fit and computeJudgmentPoolSha256 is deterministic
      const ansMap = new Map<string, { outcome: 'scored' | 'does_not_fit'; safety_stop: boolean; context_sha256: string; text: string }>();
      const jMap = new Map<string, { judge: string; outcome: 'scored'; verdict: 'yes'; score: number; answer_sha256: string }>();
      const q1Digest = judgedAnswerDigest({ text: 'ok', context_sha256: 'c1' });
      for (const arm of arms) {
        for (const r of campaign.readers) {
          ansMap.set(`${arm}|${r}|q-001`, { outcome: 'scored', safety_stop: false, context_sha256: 'c1', text: 'ok' });
          jMap.set(`${arm}|${r}|q-001`, { judge, outcome: 'scored', verdict: 'yes', score: 1, answer_sha256: q1Digest });
        }
      }
      const h1 = computeJudgmentPoolSha256({ campaignId: DATE_REPACK_CAMPAIGN_ID, judge, readers: campaign.readers, arms, questions: [{ id: 'q-001' }], ansMap, jRows: jMap });
      const h2 = computeJudgmentPoolSha256({ campaignId: DATE_REPACK_CAMPAIGN_ID, judge, readers: campaign.readers, arms, questions: [{ id: 'q-001' }], ansMap, jRows: jMap });
      expect(h1).toBe(h2);
      ansMap.set(`whole-conversation-paste|${campaign.readers[0]}|q-001`, { outcome: 'does_not_fit', safety_stop: false, context_sha256: 'c1', text: '' });
      expect(() => assertCompleteJudgmentPool({ campaign, judge, readers: campaign.readers, questions: [{ id: 'q-001', conversation: 'c1', category: 'temporal', abstention: false, gold: [], question: 'q', answer: 'a' }], ansMap, jRows: jMap })).toThrow(/unresolved answer outcome \(does_not_fit\)/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

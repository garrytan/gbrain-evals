/**
 * Keyless tests for PR 1 of the counted 200-Q LoCoMo10 --date-repack refresh
 * on pinned gbrain v0.60.829.0 (GST-6063). Zero live API calls, zero VMs.
 */
import { describe, expect, test } from 'bun:test';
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
  assertCampaignManifestMatch,
  assertCountedLaunchGates,
  assertFreshOutDir,
  assertGbrainTarget,
  assertPanelCompleteness,
  judgeForReader,
  judgeGroupsForCampaign,
  mergeRetrieveRuns,
  panelOptionsFor,
  reconstructRetrieveRuns,
  parseCampaignFlag,
  parseOutDirFlag,
  requiredJudgesForCampaign,
  resolveCampaign,
  resolveCampaignForOutDir,
  resolveDateRepackForCampaign,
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

      // Seed a prior passing preflight receipt, then trigger a failing live recheck (missing keys in cleanEnv) -> prior receipt MUST be invalidated
      const pfReceipt = join(dir, 'preflight-receipt.json');
      writeFileSync(pfReceipt, JSON.stringify({ ok: true, mode: 'live', campaign: DATE_REPACK_CAMPAIGN_ID, paid_window: 'w-old', checked_at: '2026-12-09T00:00:00Z' }));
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

  test('assertCountedLaunchGates requires matching paid_window and all registered pilot question IDs across all 3 readers x 2 arms', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-launch-gates-'));
    const slug = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const pilotQs = Array.from({ length: 10 }, (_, i) => ({ id: `pq-${i + 1}`, conversation: 'c1', category: 'temporal' }));
    try {
      // 1. Missing preflight-receipt.json
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).toThrow(/preflight receipt/i);

      // 2. Mismatched paid_window or missing checked_at fails closed
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-old', checked_at: '2026-12-09T00:00:00Z',
        gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).toThrow(/passing live preflight/i);

      // 3. Matching live preflight receipt + pilot-questions.json, but missing pilot-retrieve-receipt.json
      writeFileSync(join(dir, 'preflight-receipt.json'), JSON.stringify({
        ok: true, mode: 'live', campaign: campaign.id, paid_window: 'w-1', checked_at: '2026-12-09T00:00:00Z',
        gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
      }));
      writeFileSync(join(dir, 'pilot-questions.json'), JSON.stringify(pilotQs));
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).toThrow(/pilot retrieve receipt/i);

      // 4. Valid 10-Q pilot retrieve receipt, but only 1/10 answers present -> MUST FAIL
      writeFileSync(join(dir, 'pilot-retrieve-receipt.json'), JSON.stringify({
        pilot: true, campaign: campaign.id, date_repack: true, gbrain_commit: campaign.gbrainCommit, gbrain_version: campaign.gbrainVersion,
        questions_retrieved: 10, fidelity: { embedding_deferred_pages: 0, rerank_missing_queries: 0 },
      }));
      const arms = [campaign.gbrainArm, 'whole-conversation-paste'] as const;
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      const partialJudgments: string[] = [];
      for (const arm of arms) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        mkdirSync(armDir, { recursive: true });
        for (const reader of campaign.readers) {
          writeFileSync(join(armDir, `${slug(reader)}.ndjson`), JSON.stringify({ question_id: 'pq-1', arm, reader, outcome: 'scored', answer: 'ok' }) + '\n');
          partialJudgments.push(JSON.stringify({ question_id: 'pq-1', arm, reader, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1 }));
        }
      }
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), partialJudgments.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).toThrow(/missing pilot answer.*pq-2/i);

      // 5. Write all 10 scored pilot answers for all 3 readers x 2 arms, plus all 60 scored judgments -> PASSES
      const judgmentLines: string[] = [];
      for (const arm of arms) {
        const armDir = join(dir, 'pilot', 'answers', arm);
        for (const reader of campaign.readers) {
          writeFileSync(
            join(armDir, `${slug(reader)}.ndjson`),
            pilotQs.map(q => JSON.stringify({ question_id: q.id, arm, reader, outcome: 'scored', answer: 'ok' })).join('\n') + '\n',
          );
          for (const q of pilotQs) {
            judgmentLines.push(JSON.stringify({ question_id: q.id, arm, reader, judge: 'openai:gpt-6.2-astra', outcome: 'scored', score: 1 }));
          }
        }
      }
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).toThrow(/missing or failed pilot judgment/i);
      mkdirSync(join(dir, 'pilot', 'judgments'), { recursive: true });
      writeFileSync(join(dir, 'pilot', 'judgments', `${slug('openai:gpt-6.2-astra')}.ndjson`), judgmentLines.join('\n') + '\n');
      expect(() => assertCountedLaunchGates(dir, campaign, 'w-1')).not.toThrow();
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

  test('reconstructRetrieveRuns recovers committed spend of crashed/unreceipted runs from SQLite ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locomo-ledger-reconstruct-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    try {
      initLedger({ ledgerPath, programCapUsd: 20, reason: 'test' });
      // Simulated crash: run-1 billed $0.25 and closed without writing a retrieve receipt
      const r1 = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-crash', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const e1 = r1.reserve(0.3, 'conv-1');
      r1.settle(e1, { usd: 0.25, input_tokens: 100, output_tokens: 10 });
      closeRun(ledgerPath, r1.runId);

      // Resume run-2 billed $0.15
      const r2 = BudgetRun.open({ runner: 'e6-locomo-retrieve:w-crash', budgetUsd: 5, estimateUsd: 0.4, ledgerPath, programCapUsd: 20 });
      const e2 = r2.reserve(0.2, 'conv-2');
      r2.settle(e2, { usd: 0.15, input_tokens: 100, output_tokens: 10 });
      closeRun(ledgerPath, r2.runId);

      // Pilot run must NOT contaminate counted retrieve spend
      const rp = BudgetRun.open({ runner: 'e6-locomo-retrieve-pilot:w-crash', budgetUsd: 1, estimateUsd: 0.1, ledgerPath, programCapUsd: 20 });
      const ep = rp.reserve(0.1, 'pilot-1');
      rp.settle(ep, { usd: 0.05, input_tokens: 10, output_tokens: 1 });
      closeRun(ledgerPath, rp.runId);

      const res = reconstructRetrieveRuns(null, [r2.runId], ledgerPath, false);
      expect(res.retrieve_runs[r1.runId]).toBeCloseTo(0.25, 6);
      expect(res.retrieve_runs[r2.runId]).toBeCloseTo(0.15, 6);
      expect(res.retrieve_runs[rp.runId]).toBeUndefined();
      expect(res.cumulative_retrieve_usd).toBeCloseTo(0.4, 6);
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

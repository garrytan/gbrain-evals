/**
 * Keyless tests for PR 1 of the counted 200-Q LoCoMo10 --date-repack refresh
 * on pinned gbrain v0.60.829.0 (GST-6063). Zero live API calls, zero VMs.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registryEntry } from '../../eval/registry.ts';
import {
  CAMPAIGNS,
  DATE_REPACK_BACKUP_PANEL,
  DATE_REPACK_CAMPAIGN_ID,
  DATE_REPACK_GBRAIN_COMMIT,
  DATE_REPACK_GBRAIN_VERSION,
  DATE_REPACK_JUDGE_FOR_READER,
  DATE_REPACK_PREREGISTRATION_PATH,
  DATE_REPACK_READERS,
  LEGACY_CAMPAIGN_ID,
  TARGET_GBRAIN_COMMIT,
  TARGET_GBRAIN_VERSION,
  assertCampaignManifestMatch,
  assertFreshOutDir,
  assertGbrainTarget,
  judgeForReader,
  judgeGroupsForCampaign,
  panelOptionsFor,
  parseCampaignFlag,
  parseOutDirFlag,
  requiredJudgesForCampaign,
  resolveCampaign,
  resolveDateRepackForCampaign,
  runCampaignPreflight,
  runPool,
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

    expect(() => assertGbrainTarget(DATE_REPACK_GBRAIN_COMMIT, DATE_REPACK_GBRAIN_VERSION, campaign)).not.toThrow();
    expect(() => assertGbrainTarget(TARGET_GBRAIN_COMMIT, TARGET_GBRAIN_VERSION, campaign)).toThrow(/commit mismatch/);
    expect(() => assertGbrainTarget(DATE_REPACK_GBRAIN_COMMIT, '0.60.828.0', campaign)).toThrow(/version mismatch/);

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

    // Zero dollar figures, spend totals, caps, or quick-look numbers (R79 & R112)
    expect(md).not.toMatch(/\$\s?\d/);
    expect(md).not.toMatch(/\b\d[\d,.]*\s?(?:USD|dollars?)\b/i);
    expect(md).not.toMatch(/64\.6|64\.58|156-1|1\.73e-45|82\.92|87\.50|86\.25/);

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

  test('live key preflight hook aborts on HTTP 401/402/403/429 and empty 200 using mock fetch', async () => {
    const mockEnv: Record<string, string> = Object.fromEntries(
      [...campaign.requiredProbeKeys, ...campaign.requiredNonProbedKeys].map(k => [k, 'fixture-value']),
    );

    const okFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({ id: 'msg_test', content: [{ type: 'text', text: 'ok' }] }), { status: 200 });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ output_text: 'ok' }), { status: 200 });
    }) as unknown as typeof fetch;

    const okReport = await runCampaignPreflight({
      campaign,
      liveKeys: true,
      gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
      env: mockEnv,
      fetchImpl: okFetch,
      cwd: ROOT,
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.mode).toBe('live');
    expect(okReport.live_preflight?.ok).toBe(true);

    // Abort on HTTP 401, 402, 403, 429
    for (const status of [401, 402, 403, 429]) {
      const failFetch = (async () => new Response(JSON.stringify({ error: { message: 'denied' } }), { status })) as unknown as typeof fetch;
      await expect(
        runCampaignPreflight({
          campaign,
          liveKeys: true,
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
        gbrainTargetOverride: { commit: DATE_REPACK_GBRAIN_COMMIT, version: DATE_REPACK_GBRAIN_VERSION },
        env: missingParticleEnv,
        fetchImpl: okFetch,
        cwd: ROOT,
      }),
    ).rejects.toThrow(/PARTICLE_API_KEY/);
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

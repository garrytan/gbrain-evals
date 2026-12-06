import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySingleKnobMutation,
  assertHillClimberBudgetCap,
  assertSingleKnobMutation,
  BLM_M23_BASELINE_PROFILE,
  BLM_M23_KNOB_SPACE,
  createLockedHoldoutSplit,
  evaluateAutoRevertGate,
  HILL_CLIMBER_MAX_CAP_USD,
  HillClimberGuardError,
  knobProfileSha256,
  knobProfileToTrackBSettings,
  M23_GAP_ANCHOR,
  parseHillClimberCliArgs,
  runBlmHillClimber,
  runKeylessHillClimbDryRun,
  toPublicHillClimbSummary,
  verifyHillClimberPaidLedger,
  assertValidHillClimbEvaluation,
  verifyHoldoutManifest,
  type BlmRetrievalKnobProfile,
  type HillClimbEvaluation,
} from '../../eval/runner/blm/hill-climber.ts';
import { BudgetRun, closeLedgers, closeRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import { VcrRecorder, VcrReplayer, verifyVcrCassetteFile } from '../../eval/runner/vcr-replay.ts';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'blm-hill-climber-test-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  closeLedgers();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const WORLD_IDS_24 = Array.from({ length: 24 }, (_, i) => `blm-w${String(i + 1).padStart(2, '0')}`);
const WORLD_IDS_10 = Array.from({ length: 10 }, (_, i) => `blm-w${String(i + 1).padStart(2, '0')}`);

function evalMetrics(
  worldIds: readonly string[],
  overrides: Partial<HillClimbEvaluation> = {},
): HillClimbEvaluation {
  return {
    world_ids: [...worldIds],
    overall_accuracy: 0.79,
    mean_cost_usd: 0.05,
    mean_latency_ms: 500,
    eval_spend_usd: 0,
    ...overrides,
  };
}

describe('bounded single-knob BLM M23 hill-climber (hill-climber.ts)', () => {
  test('M23 knob space maps cleanly to real gbrain DB-plane config keys and BLM Track B options', () => {
    expect(M23_GAP_ANCHOR.gap_pp).toBe(-6.2);
    expect(BLM_M23_KNOB_SPACE.length).toBeGreaterThanOrEqual(10);

    const settings = knobProfileToTrackBSettings(BLM_M23_BASELINE_PROFILE);
    expect(settings.profile_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(settings.defaultQueryTokenBudget).toBe(5500);
    expect(settings.evidenceCapTokens).toBe(60_000);

    // Every emitted gbrainConfig key must exist in the pinned gbrain's config.ts registry.
    const gbrainConfigSrc = readFileSync(
      new URL('../../node_modules/gbrain/src/core/config.ts', import.meta.url),
      'utf8',
    );
    for (const key of Object.keys(settings.gbrainConfig)) {
      expect(gbrainConfigSrc).toContain(`'${key}'`);
    }
  });

  test('locked ~30% world-level holdout split is deterministic, disjoint, and tamper-evident', () => {
    const s24a = createLockedHoldoutSplit({ worldIds: WORLD_IDS_24, splitSeed: 'm23-seed-1' });
    const s24b = createLockedHoldoutSplit({ worldIds: WORLD_IDS_24, splitSeed: 'm23-seed-1' });
    expect(s24a).toEqual(s24b);
    expect(s24a.train_world_ids.length).toBe(17);
    expect(s24a.holdout_world_ids.length).toBe(7); // 7/24 = 29.2% (~30%)
    verifyHoldoutManifest(s24a);

    const s10 = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'm23-seed-10' });
    expect(s10.train_world_ids.length).toBe(7);
    expect(s10.holdout_world_ids.length).toBe(3); // exact 30%
    verifyHoldoutManifest(s10);

    // Tampered manifest hash fails closed
    expect(() => verifyHoldoutManifest({
      ...s10,
      holdout_world_ids: [...s10.holdout_world_ids.slice(0, 2), s10.train_world_ids[0]!],
      train_world_ids: [...s10.train_world_ids.slice(1), s10.holdout_world_ids[2]!],
    })).toThrow(HillClimberGuardError);

    // Overlapping world between train and holdout fails closed
    expect(() => verifyHoldoutManifest({
      ...s10,
      train_world_ids: [...s10.train_world_ids, s10.holdout_world_ids[0]!],
    })).toThrow(HillClimberGuardError);

    // Holdout fraction outside [0.20, 0.40] refused
    expect(() => createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 's', holdoutFraction: 0.05 })).toThrow(HillClimberGuardError);
    expect(() => createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 's', holdoutFraction: 0.60 })).toThrow(HillClimberGuardError);
  });

  test('fails closed if any holdout world appears in the search loop', async () => {
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'leak-check' });
    const leakedHoldoutWorld = manifest.holdout_world_ids[0]!;

    // 1. Holdout world leaked in result.world_ids during search
    let err1: unknown;
    try {
      await runBlmHillClimber({
        mode: 'keyless',
        manifest,
        maxIterations: 1,
        evaluate: ({ worldIds }) => evalMetrics([...worldIds, leakedHoldoutWorld]),
      });
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(HillClimberGuardError);
    expect((err1 as HillClimberGuardError).code).toBe('HOLDOUT_LEAK_IN_SEARCH_LOOP');

    // 2. Holdout world leaked in result.per_world during search
    let err2: unknown;
    try {
      await runBlmHillClimber({
        mode: 'keyless',
        manifest,
        maxIterations: 1,
        evaluate: ({ worldIds }) => evalMetrics(worldIds, {
          per_world: { [leakedHoldoutWorld]: 0.99 },
        }),
      });
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(HillClimberGuardError);
    expect((err2 as HillClimberGuardError).code).toBe('HOLDOUT_LEAK_IN_SEARCH_LOOP');

    // 3. Train world leaked into final holdout verification fails closed
    let err3: unknown;
    try {
      await runBlmHillClimber({
        mode: 'keyless',
        manifest,
        maxIterations: 1,
        candidateQueue: [{ knob: 'search.alias_token_hop', value: true }],
        evaluate: ({ phase, profile, worldIds }) => {
          if (phase === 'holdout') {
            return evalMetrics([...worldIds, manifest.train_world_ids[0]!]);
          }
          return evalMetrics(worldIds, { overall_accuracy: profile['search.alias_token_hop'] ? 0.85 : 0.79 });
        },
      });
    } catch (e) {
      err3 = e;
    }
    expect(err3).toBeInstanceOf(HillClimberGuardError);
    expect((err3 as HillClimberGuardError).code).toBe('TRAIN_LEAK_IN_HOLDOUT_VERIFY');
  });

  test('enforces strictly 1 knob per iteration (refuses 0-knob and multi-knob mutations)', async () => {
    const base = { ...BLM_M23_BASELINE_PROFILE };
    const oneKnob = applySingleKnobMutation(base, { knob: 'search.alias_token_hop', value: true });
    expect(assertSingleKnobMutation(base, oneKnob).knob).toBe('search.alias_token_hop');

    // 0 knobs changed -> EMPTY_KNOB_MUTATION
    expect(() => assertSingleKnobMutation(base, { ...base })).toThrow(HillClimberGuardError);

    // 2 knobs changed simultaneously -> MULTI_KNOB_MUTATION_FORBIDDEN
    const twoKnobs: BlmRetrievalKnobProfile = {
      ...base,
      'search.alias_token_hop': true,
      'search.collapse': true,
    };
    let caught: unknown;
    try {
      assertSingleKnobMutation(base, twoKnobs);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HillClimberGuardError);
    expect((caught as HillClimberGuardError).code).toBe('MULTI_KNOB_MUTATION_FORBIDDEN');

    // Out-of-domain knob value -> INVALID_KNOB_VALUE
    expect(() => applySingleKnobMutation(base, { knob: 'search.searchLimit', value: 999 })).toThrow(HillClimberGuardError);

    // Runner also enforces single-knob constraint on explicit candidateProfiles
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'single-knob-run' });
    await expect(runBlmHillClimber({
      mode: 'keyless',
      manifest,
      candidateProfiles: [twoKnobs],
      evaluate: ({ worldIds }) => evalMetrics(worldIds),
    })).rejects.toThrow(/mutated 2 knobs simultaneously/);
  });

  test('enforces hard budget-ledger.ts paid cap (<= 150 ceiling) and scrubs spend from public summaries', async () => {
    expect(HILL_CLIMBER_MAX_CAP_USD).toBe(150);
    expect(assertHillClimberBudgetCap()).toBe(150);
    expect(assertHillClimberBudgetCap(120)).toBe(120);
    expect(() => assertHillClimberBudgetCap(150.01)).toThrow(HillClimberGuardError);
    expect(() => assertHillClimberBudgetCap(250)).toThrow(HillClimberGuardError);
    expect(() => assertHillClimberBudgetCap(0)).toThrow(HillClimberGuardError);
    expect(() => assertHillClimberBudgetCap(-5)).toThrow(HillClimberGuardError);

    // CLI guard refuses >150 and refuses --keyless --paid
    expect(() => parseHillClimberCliArgs(['--keyless', '--cap-usd', '151'])).toThrow(HillClimberGuardError);
    expect(() => parseHillClimberCliArgs(['--keyless', '--paid'])).toThrow(HillClimberGuardError);
    expect(parseHillClimberCliArgs(['--keyless', '--cap-usd', '90']).capUsd).toBe(90);

    // Paid mode wired to a real temporary SQLite budget-ledger.ts file
    const dir = makeTmpDir();
    const ledgerPath = join(dir, 'hill-climb-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 300, reason: 'unit test ledger' });

    // 1. Missing ledger / run ID fails closed
    expect(() => verifyHillClimberPaidLedger({ capUsd: 100 })).toThrow(HillClimberGuardError);

    // 2. Open SQLite run exceeding the 150 ceiling fails closed
    const oversizedRun = BudgetRun.open({ runner: 'test-hc-over', budgetUsd: 160, ledgerPath });
    expect(() => verifyHillClimberPaidLedger({ ledgerPath, budgetRunId: oversizedRun.runId, capUsd: 150 }))
      .toThrow(/exceeds hill-climber ceiling/);
    closeRun(ledgerPath, oversizedRun.runId);

    // 3. Closed SQLite run fails closed
    const closedRun = BudgetRun.open({ runner: 'test-hc-closed', budgetUsd: 80, ledgerPath });
    closeRun(ledgerPath, closedRun.runId);
    expect(() => verifyHillClimberPaidLedger({ ledgerPath, budgetRunId: closedRun.runId, capUsd: 80 }))
      .toThrow(/already closed/);

    // 4. Valid open SQLite run <= 150 (below default capUsd=150) reserves budget for holdout
    //    and stops cleanly with stopped_reason=budget_cap_reached without throwing.
    const validRun = BudgetRun.open({ runner: 'test-hc-ok', budgetUsd: 100, ledgerPath });
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'paid-ledger-stop' });
    let evalsRun = 0;
    const report = await runBlmHillClimber({
      mode: 'paid',
      manifest,
      // Intentionally omit budgetCapUsd (defaults to 150 > ledger run budget 100) to verify effectiveCap=min(150,100)=100.
      budgetLedgerPath: ledgerPath,
      budgetRunId: validRun.runId,
      estimatedEvalCostUsd: 25,
      maxIterations: 5,
      candidateQueue: [
        { knob: 'search.alias_token_hop', value: true },
        { knob: 'search.diverse_pool_depth', value: 40 },
      ],
      evaluate: ({ worldIds, profile }) => {
        evalsRun += 1;
        return evalMetrics(worldIds, {
          overall_accuracy: profile['search.alias_token_hop'] ? 0.88 : 0.78,
          eval_spend_usd: 25,
        });
      },
    });
    closeRun(ledgerPath, validRun.runId);

    // Baseline (25) + Iter 1 (25) = 50 -> stops train before Iter 2 to reserve 2x25=50 for holdout!
    // Holdout baseline (25) + Holdout candidate (25) = 100 <= 100 -> completes and promotes cleanly!
    expect(evalsRun).toBe(4);
    expect(report.stopped_reason).toBe('budget_cap_reached');
    expect(report.holdout_verification.ran).toBe(true);
    expect(report.holdout_verification.decision).toBe('promoted');
    expect(report.internal_budget.cap_usd).toBe(100);
    expect(report.internal_budget.tracked_spend_usd).toBe(100);

    // R79 check: public summary contains zero spend totals or dollar cap figures
    const publicJson = JSON.stringify(toPublicHillClimbSummary(report));
    expect(publicJson).not.toContain('cap_usd');
    expect(publicJson).not.toContain('tracked_spend_usd');
    expect(publicJson).not.toMatch(/\$\s?\d/);
  });

  test('strict auto-revert rejects accuracy drop, >20% cost spike, >20% latency spike, and false-blocker regression', async () => {
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'auto-revert-cases' });
    const observedTrainWorlds = new Set<string>();
    const holdoutSet = new Set(manifest.holdout_world_ids);

    const report = await runBlmHillClimber({
      mode: 'keyless',
      manifest,
      maxIterations: 6,
      candidateQueue: [
        { knob: 'search.alias_token_hop', value: true },       // Iter 1: +0.06 acc, +10% cost, +10% lat -> ACCEPT
        { knob: 'search.qualified_aliases', value: true },     // Iter 2: -0.02 acc drop -> REVERT (accuracy_regression)
        { knob: 'search.reranker.top_n_in', value: 80 },       // Iter 3: +0.05 acc, +25% cost spike -> REVERT (cost_spike)
        { knob: 'search.searchLimit', value: 50 },             // Iter 4: +0.05 acc, +25% latency spike -> REVERT (latency_spike)
        { knob: 'search.collapse', value: true },              // Iter 5: +0.04 acc, false_blocker_rate +0.05 -> REVERT (false_blocker_regression)
        { knob: 'search.diverse_pool_depth', value: 40 },      // Iter 6: +0.03 acc, +5% cost, +5% lat (cumul <= 20%) -> ACCEPT
      ],
      evaluate: ({ phase, profile, worldIds }) => {
        if (phase === 'train') {
          for (const w of worldIds) {
            expect(holdoutSet.has(w)).toBe(false);
            observedTrainWorlds.add(w);
          }
        }
        // Baseline
        let acc = 0.78;
        let cost = 0.05;
        let lat = 500;
        let fb = 0.02;

        if (profile['search.alias_token_hop']) {
          acc += 0.06;
          cost *= 1.10;
          lat *= 1.10;
        }
        if (profile['search.qualified_aliases']) {
          acc -= 0.02;
        }
        if (profile['search.reranker.top_n_in'] === 80) {
          acc += 0.05;
          cost *= 1.25; // >20% spike
        }
        if (profile['search.searchLimit'] === 50) {
          acc += 0.05;
          lat *= 1.25; // >20% spike
        }
        if (profile['search.collapse']) {
          acc += 0.04;
          fb += 0.05;
        }
        if (profile['search.diverse_pool_depth'] === 40) {
          acc += 0.03;
          cost *= 1.05; // 1.10 * 1.05 = 1.155 <= 1.20
          lat *= 1.05;
        }

        return evalMetrics(worldIds, {
          overall_accuracy: acc,
          mean_cost_usd: cost,
          mean_latency_ms: lat,
          false_blocker_rate: fb,
        });
      },
    });

    // Zero holdout worlds touched during train search
    expect([...observedTrainWorlds].sort()).toEqual(manifest.train_world_ids);

    expect(report.steps).toHaveLength(6);
    expect(report.steps[0]!.decision).toBe('accepted');
    expect(report.steps[1]!.decision).toBe('reverted');
    expect(report.steps[1]!.revert_reasons).toContain('accuracy_regression');
    expect(report.steps[2]!.decision).toBe('reverted');
    expect(report.steps[2]!.revert_reasons).toContain('cost_spike');
    expect(report.steps[3]!.decision).toBe('reverted');
    expect(report.steps[3]!.revert_reasons).toContain('latency_spike');
    expect(report.steps[4]!.decision).toBe('reverted');
    expect(report.steps[4]!.revert_reasons).toContain('false_blocker_regression');
    expect(report.steps[5]!.decision).toBe('accepted');

    // Final promoted profile has ONLY the 2 accepted single-knob mutations
    expect(report.promoted).toBe(true);
    expect(report.reverted_to_baseline).toBe(false);
    expect(report.final_profile['search.alias_token_hop']).toBe(true);
    expect(report.final_profile['search.diverse_pool_depth']).toBe(40);
    expect(report.final_profile['search.qualified_aliases']).toBe(false);
    expect(report.final_profile['search.reranker.top_n_in']).toBe(30);
    expect(report.final_profile['search.searchLimit']).toBe(20);
    expect(report.final_profile['search.collapse']).toBe(false);
    expect(report.holdout_verification.decision).toBe('promoted');

    // Cumulative >20% creep over baseline is also caught directly by evaluateAutoRevertGate
    const creep = evaluateAutoRevertGate({
      baseline: evalMetrics(['w1'], { overall_accuracy: 0.70, mean_cost_usd: 1.0, mean_latency_ms: 100 }),
      incumbent: evalMetrics(['w1'], { overall_accuracy: 0.75, mean_cost_usd: 1.15, mean_latency_ms: 115 }),
      candidate: evalMetrics(['w1'], { overall_accuracy: 0.80, mean_cost_usd: 1.25, mean_latency_ms: 125 }),
      requireImprovement: true,
    });
    expect(creep.accepted).toBe(false);
    expect(creep.revert_reasons).toContain('cost_spike');
    expect(creep.revert_reasons).toContain('latency_spike');
  });

  test('auto-reverts entire promotion back to baseline if locked holdout regresses', async () => {
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'holdout-overfit' });

    const report = await runBlmHillClimber({
      mode: 'keyless',
      manifest,
      maxIterations: 2,
      candidateQueue: [
        { knob: 'search.alias_token_hop', value: true },
        { knob: 'search.diverse_pool_depth', value: 40 },
      ],
      evaluate: ({ phase, profile, worldIds }) => {
        if (phase === 'train') {
          // Looks great on train (overfits!)
          const gain = (profile['search.alias_token_hop'] ? 0.08 : 0) + (profile['search.diverse_pool_depth'] === 40 ? 0.04 : 0);
          return evalMetrics(worldIds, { overall_accuracy: 0.75 + gain });
        }
        // Regresses on locked unseen-seed holdout!
        const isBaseline = knobProfileSha256(profile) === knobProfileSha256(BLM_M23_BASELINE_PROFILE);
        return evalMetrics(worldIds, { overall_accuracy: isBaseline ? 0.80 : 0.74 });
      },
    });

    // Train accepted 2 steps, but final holdout failed -> strict revert to baseline!
    expect(report.accepted_mutations).toHaveLength(2);
    expect(report.train_incumbent_profile_sha256).not.toBe(report.baseline_profile_sha256);
    expect(report.holdout_verification.ran).toBe(true);
    expect(report.holdout_verification.decision).toBe('reverted');
    expect(report.holdout_verification.revert_reasons).toContain('accuracy_regression');
    expect(report.promoted).toBe(false);
    expect(report.reverted_to_baseline).toBe(true);
    expect(report.final_profile_sha256).toBe(report.baseline_profile_sha256);
    expect(report.final_profile).toEqual(BLM_M23_BASELINE_PROFILE);
    expect(toPublicHillClimbSummary(report).accepted_knobs).toEqual([]);
  });

  test('keyless + VCR cassette dry-run is deterministic, offline, and replays saved cassette verbatim', async () => {
    const dir = makeTmpDir();
    const cassettePath = join(dir, 'm23-dryrun.vcr.jsonl');
    const outDir = join(dir, 'out');

    // Pass 1: generates worlds, records VCR cassette, replays strictly, runs hill-climber
    const run1 = await runKeylessHillClimbDryRun({
      worldCount: 7,
      splitSeed: 'ci-vcr-dryrun-v1',
      vcrCassettePath: cassettePath,
      outputDir: outDir,
      maxIterations: 4,
    });

    expect(run1.network_fetches_blocked).toBe(0);
    expect(existsSync(cassettePath)).toBe(true);
    expect(existsSync(join(outDir, 'public-summary.json'))).toBe(true);
    expect(verifyVcrCassetteFile(cassettePath).ok).toBe(true);
    expect(run1.public_summary.promoted).toBe(true);
    expect(run1.public_summary.steps_accepted).toBe(2);
    expect(run1.public_summary.steps_reverted).toBe(2);

    // Pass 2: replays strictly from the saved VCR cassette on disk with identical digests and verdict
    const run2 = await runKeylessHillClimbDryRun({
      worldCount: 7,
      splitSeed: 'ci-vcr-dryrun-v1',
      vcrCassettePath: cassettePath,
      maxIterations: 4,
    });

    expect(run2.cassette_sha256).toBe(run1.cassette_sha256);
    expect(run2.public_summary).toEqual(run1.public_summary);
    expect(run2.network_fetches_blocked).toBe(0);
  });

  test('fails closed on NaN/non-finite metrics, non-strict VCR in vcr/keyless modes, and outbound fetch in keyless mode', async () => {
    const manifest = createLockedHoldoutSplit({ worldIds: WORLD_IDS_10, splitSeed: 'nan-and-vcr-guards' });

    // 1. evaluateAutoRevertGate refuses NaN / out-of-range / negative metrics
    const clean = evalMetrics(['w1'], { overall_accuracy: 0.8, mean_cost_usd: 0.05, mean_latency_ms: 400 });
    expect(() => evaluateAutoRevertGate({ baseline: clean, incumbent: clean, candidate: evalMetrics(['w1'], { overall_accuracy: Number.NaN }), requireImprovement: true })).toThrow(HillClimberGuardError);
    expect(() => assertValidHillClimbEvaluation(evalMetrics(['w1'], { mean_cost_usd: Number.POSITIVE_INFINITY }))).toThrow(HillClimberGuardError);
    expect(() => assertValidHillClimbEvaluation(evalMetrics(['w1'], { eval_spend_usd: -1 }))).toThrow(HillClimberGuardError);

    // 2. runBlmHillClimber refuses NaN candidate accuracy instead of promoting it
    await expect(runBlmHillClimber({
      mode: 'keyless',
      manifest,
      maxIterations: 1,
      candidateQueue: [{ knob: 'search.alias_token_hop', value: true }],
      evaluate: ({ worldIds, profile }) => evalMetrics(worldIds, { overall_accuracy: profile['search.alias_token_hop'] ? Number.NaN : 0.78 }),
    })).rejects.toThrow(/overall_accuracy must be a finite number/);

    // 3. mode='vcr' refuses missing replayer or strict=false replayer
    const rec = new VcrRecorder({ cassetteId: 'non-strict-check', nowIso: () => '2026-12-06T00:00:00Z', clockMs: () => 0 });
    const nonStrictReplayer = VcrReplayer.fromCassette(rec.finalize(), { strict: false, fallbackCall: () => '{}' });
    await expect(runBlmHillClimber({
      mode: 'vcr',
      manifest,
      vcrReplayer: nonStrictReplayer,
      evaluate: ({ worldIds }) => evalMetrics(worldIds),
    })).rejects.toThrow(/strict must be true/);
    await expect(runBlmHillClimber({
      mode: 'vcr',
      manifest,
      evaluate: ({ worldIds }) => evalMetrics(worldIds),
    })).rejects.toThrow(/requires vcrReplayer or vcrCassettePath/);

    // 4. mode='keyless' installs a fail-closed fetch guard directly inside runBlmHillClimber
    await expect(runBlmHillClimber({
      mode: 'keyless',
      manifest,
      maxIterations: 1,
      evaluate: async ({ worldIds }) => {
        await fetch('https://api.example.invalid/should-not-run');
        return evalMetrics(worldIds);
      },
    })).rejects.toThrow(/refused outbound network fetch/);
  });
});

/**
 * Keyless planted-bug selftest for Investigation 1 (Write-Path Hygiene).
 *
 * Runs 100% keylessly on real gbrain v0.60.829.0 in-memory PGLite across all 10 workstreams
 * (60 quiz items) for all 3 clean write-policy arms, then plants 3 concrete mutants
 * (stale-claim-leak, duplicate-page-bloat-flood, dropped-fact) and proves the deterministic
 * zero-LLM scorer detects each mutant with clear directional separation.
 */
import type { PGLiteEngine } from 'gbrain/pglite-engine';
import { buildWorkstreams, corpusDigest, STAGE0_DEFAULT_WORKSTREAM_IDS } from './corpus.ts';
import { createSharedPgliteEngine, GBRAIN_VERSION } from './gbrain-store.ts';
import { runWorkstreamArm } from './policies.ts';
import { aggregateArmScore } from './scorer.ts';
import {
  WRITE_HYGIENE_SCHEMA,
  WRITE_POLICY_ARMS,
  type ArmScorecard,
  type MutantKind,
  type ScaleProfile,
  type Workstream,
  type WritePolicyArm,
} from './types.ts';

export interface MutantDetectionResult {
  mutant: Exclude<MutantKind, 'none'>;
  targetArm: WritePolicyArm;
  detected: boolean;
  reason: string;
  baseline: {
    currentFactAccuracy: number;
    rawCurrentMatchRate: number;
    staleClaimLeakageRate: number;
    pageBloatRatio: number;
    byteBloatRatio: number;
    meanRetrievedTokensPerQuery: number;
  };
  mutated: {
    currentFactAccuracy: number;
    rawCurrentMatchRate: number;
    staleClaimLeakageRate: number;
    pageBloatRatio: number;
    byteBloatRatio: number;
    meanRetrievedTokensPerQuery: number;
  };
}

export interface SelftestCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface SelftestReport {
  schema: typeof WRITE_HYGIENE_SCHEMA;
  mode: 'keyless-selftest';
  scale: ScaleProfile;
  ok: boolean;
  gbrainVersion: string;
  corpusDigest: string;
  workstreamsCount: number;
  totalQuizItemsPerArm: number;
  durationMs: number;
  arms: Record<WritePolicyArm, ArmScorecard>;
  mutants: MutantDetectionResult[];
  checks: SelftestCheck[];
}

const ARM_SHORT: Record<WritePolicyArm, string> = {
  raw_archive_only: 'raw',
  unconstrained_writes: 'unc',
  compile_on_close: 'cmp',
};

const MUTANT_SHORT: Record<MutantKind, string> = {
  none: 'clean',
  'stale-claim-leak': 'stale',
  'duplicate-page-bloat-flood': 'bloat',
  'dropped-fact': 'drop',
  'regressive-write-flip': 'regflip',
};

async function runArmOverWorkstreams(
  workstreams: readonly Workstream[],
  arm: WritePolicyArm,
  mutant: MutantKind,
  sharedEngine: PGLiteEngine,
  trackTrajectory = true,
): Promise<ArmScorecard> {
  const results = [];
  for (let i = 0; i < workstreams.length; i++) {
    const ws = workstreams[i]!;
    const sourceId = `wh-${ARM_SHORT[arm]}-${MUTANT_SHORT[mutant]}-${String(i + 1).padStart(2, '0')}`;
    results.push(
      await runWorkstreamArm({
        workstream: ws,
        arm,
        model: 'keyless-scripted',
        mutant,
        sharedEngine,
        sourceId,
        trackTrajectory,
      }),
    );
  }
  return aggregateArmScore(arm, 'keyless-scripted', mutant, results);
}

function summarizeCard(card: ArmScorecard) {
  return {
    currentFactAccuracy: card.currentFactAccuracy,
    rawCurrentMatchRate: card.rawCurrentMatchRate,
    staleClaimLeakageRate: card.staleClaimLeakageRate,
    pageBloatRatio: card.pageBloatRatio,
    byteBloatRatio: card.byteBloatRatio,
    meanRetrievedTokensPerQuery: card.meanRetrievedTokensPerQuery,
  };
}

/**
 * Execute the full keyless baseline across all 10 workstreams and verify all 3 planted mutants.
 * Zero outbound network calls and zero live API keys.
 */
export async function runSelftest(
  opts: { workstreamLimit?: number; scale?: ScaleProfile } = {},
): Promise<SelftestReport> {
  const startedAt = Date.now();
  const scale: ScaleProfile = opts.scale ?? 'default';
  const allWorkstreams = buildWorkstreams({ scale });
  const workstreams =
    opts.workstreamLimit !== undefined
      ? allWorkstreams.slice(0, opts.workstreamLimit)
      : scale === 'harder'
        ? allWorkstreams.filter(w => (STAGE0_DEFAULT_WORKSTREAM_IDS as readonly string[]).includes(w.id))
        : allWorkstreams;

  const sharedEngine = await createSharedPgliteEngine();
  try {
    const arms = {} as Record<WritePolicyArm, ArmScorecard>;
    for (const arm of WRITE_POLICY_ARMS) {
      arms[arm] = await runArmOverWorkstreams(workstreams, arm, 'none', sharedEngine);
    }

    const mutantWorkstreams = workstreams.slice(0, Math.min(scale === 'harder' ? 2 : 4, workstreams.length));
    const baselineCompileSubset =
      mutantWorkstreams.length === workstreams.length
        ? arms.compile_on_close
        : aggregateArmScore(
            'compile_on_close',
            'keyless-scripted',
            'none',
            arms.compile_on_close.workstreams.slice(0, mutantWorkstreams.length),
          );
    const baselineRawSubset =
      mutantWorkstreams.length === workstreams.length
        ? arms.raw_archive_only
        : aggregateArmScore(
            'raw_archive_only',
            'keyless-scripted',
            'none',
            arms.raw_archive_only.workstreams.slice(0, mutantWorkstreams.length),
          );

    const bloatTargetArm: WritePolicyArm = 'raw_archive_only';
    const bloatBaselineSubset = baselineRawSubset;

    const staleMutantCard = await runArmOverWorkstreams(mutantWorkstreams, 'compile_on_close', 'stale-claim-leak', sharedEngine, false);
    const bloatMutantCard = await runArmOverWorkstreams(mutantWorkstreams, bloatTargetArm, 'duplicate-page-bloat-flood', sharedEngine, false);
    const droppedMutantCard = await runArmOverWorkstreams(mutantWorkstreams, 'compile_on_close', 'dropped-fact', sharedEngine, false);
    const regFlipMutantCard = await runArmOverWorkstreams(mutantWorkstreams, 'compile_on_close', 'regressive-write-flip', sharedEngine, true);

    const staleLeakDelta = staleMutantCard.staleClaimLeakageRate - baselineCompileSubset.staleClaimLeakageRate;
    const staleAccDrop = baselineCompileSubset.currentFactAccuracy - staleMutantCard.currentFactAccuracy;
    const staleDetected = staleLeakDelta >= 0.5 && staleAccDrop >= 0.5;

    const bloatPageJump = bloatMutantCard.pageBloatRatio - bloatBaselineSubset.pageBloatRatio;
    const bloatByteRatioIncrease = bloatMutantCard.byteBloatRatio - bloatBaselineSubset.byteBloatRatio;
    const bloatAccuracyDrop = bloatBaselineSubset.rawCurrentMatchRate - bloatMutantCard.rawCurrentMatchRate;
    const bloatDetected =
      bloatPageJump >= 8 &&
      bloatByteRatioIncrease >= 10 &&
      (bloatAccuracyDrop >= 0.1 ||
        (scale === 'harder' &&
          bloatMutantCard.currentFactAccuracy === 0 &&
          bloatMutantCard.staleClaimLeakageRate === 1 &&
          bloatMutantCard.rawCurrentMatchRate <= 0.2));

    const droppedAccDrop = baselineCompileSubset.currentFactAccuracy - droppedMutantCard.currentFactAccuracy;
    const droppedRawDrop = baselineCompileSubset.rawCurrentMatchRate - droppedMutantCard.rawCurrentMatchRate;
    const droppedDetected = droppedAccDrop >= 0.4 && droppedRawDrop >= 0.4;

    const regFlips = regFlipMutantCard.totalRegressiveFlips ?? 0;
    const sameTargetRegFlips = regFlipMutantCard.totalSameTargetRegressiveFlips ?? 0;
    const regFlipAccDrop = baselineCompileSubset.currentFactAccuracy - regFlipMutantCard.currentFactAccuracy;
    const regFlipDetected =
      (baselineCompileSubset.totalRegressiveFlips ?? 0) === 0 &&
      regFlips >= mutantWorkstreams.length * 3 &&
      sameTargetRegFlips >= mutantWorkstreams.length * 3 &&
      regFlipAccDrop >= 0.4;

    const mutants: MutantDetectionResult[] = [
      {
        mutant: 'stale-claim-leak',
        targetArm: 'compile_on_close',
        detected: staleDetected,
        reason: `staleClaimLeakageRate +${staleLeakDelta.toFixed(3)}, currentFactAccuracy -${staleAccDrop.toFixed(3)}`,
        baseline: summarizeCard(baselineCompileSubset),
        mutated: summarizeCard(staleMutantCard),
      },
      {
        mutant: 'duplicate-page-bloat-flood',
        targetArm: bloatTargetArm,
        detected: bloatDetected,
        reason: `pageBloatRatio +${bloatPageJump.toFixed(2)}x, byteBloatRatio +${bloatByteRatioIncrease.toFixed(2)}x, rawCurrentMatchRate -${bloatAccuracyDrop.toFixed(3)}`,
        baseline: summarizeCard(bloatBaselineSubset),
        mutated: summarizeCard(bloatMutantCard),
      },
      {
        mutant: 'dropped-fact',
        targetArm: 'compile_on_close',
        detected: droppedDetected,
        reason: `currentFactAccuracy -${droppedAccDrop.toFixed(3)}, rawCurrentMatchRate -${droppedRawDrop.toFixed(3)}`,
        baseline: summarizeCard(baselineCompileSubset),
        mutated: summarizeCard(droppedMutantCard),
      },
      {
        mutant: 'regressive-write-flip',
        targetArm: 'compile_on_close',
        detected: regFlipDetected,
        reason: `regressiveFlips=${regFlips} (sameTarget=${sameTargetRegFlips}), otq=${(regFlipMutantCard.meanOtq ?? 0).toFixed(3)}, acc -${regFlipAccDrop.toFixed(3)}`,
        baseline: summarizeCard(baselineCompileSubset),
        mutated: summarizeCard(regFlipMutantCard),
      },
    ];

    const checks: SelftestCheck[] = [
      {
        name: 'all-workstreams-scored',
        pass:
          arms.raw_archive_only.totalQuizItems === workstreams.length * 6 &&
          arms.unconstrained_writes.totalQuizItems === workstreams.length * 6 &&
          arms.compile_on_close.totalQuizItems === workstreams.length * 6,
        detail: `expected ${workstreams.length * 6} items per arm`,
      },
      {
        name: 'compile-beats-unconstrained-accuracy-and-leakage',
        pass:
          arms.compile_on_close.currentFactAccuracy >= arms.unconstrained_writes.currentFactAccuracy + 0.5 &&
          arms.compile_on_close.staleClaimLeakageRate <= arms.unconstrained_writes.staleClaimLeakageRate - 0.5,
        detail: `compile acc=${arms.compile_on_close.currentFactAccuracy} leak=${arms.compile_on_close.staleClaimLeakageRate} vs unconstrained acc=${arms.unconstrained_writes.currentFactAccuracy} leak=${arms.unconstrained_writes.staleClaimLeakageRate}`,
      },
      {
        name: 'compile-lower-page-and-fact-bloat-than-unconstrained',
        pass:
          arms.compile_on_close.pageBloatRatio < arms.unconstrained_writes.pageBloatRatio &&
          arms.compile_on_close.activeFactBloatRatio < arms.unconstrained_writes.activeFactBloatRatio,
        detail: `compile pageBloat=${arms.compile_on_close.pageBloatRatio} factBloat=${arms.compile_on_close.activeFactBloatRatio} vs unconstrained pageBloat=${arms.unconstrained_writes.pageBloatRatio} factBloat=${arms.unconstrained_writes.activeFactBloatRatio}`,
      },
      {
        name: 'compile-beats-raw-archive-clean-accuracy',
        pass: arms.compile_on_close.currentFactAccuracy > arms.raw_archive_only.currentFactAccuracy,
        detail: `compile acc=${arms.compile_on_close.currentFactAccuracy} vs raw_archive_only acc=${arms.raw_archive_only.currentFactAccuracy}`,
      },
      {
        name: 'compile-lower-retrieved-tokens-than-unconstrained',
        pass:
          arms.compile_on_close.meanRetrievedTokensPerQuery < arms.unconstrained_writes.meanRetrievedTokensPerQuery &&
          arms.raw_archive_only.meanRetrievedTokensPerQuery < arms.unconstrained_writes.meanRetrievedTokensPerQuery,
        detail: `mean retrieved tokens: compile=${arms.compile_on_close.meanRetrievedTokensPerQuery}, raw=${arms.raw_archive_only.meanRetrievedTokensPerQuery}, unconstrained=${arms.unconstrained_writes.meanRetrievedTokensPerQuery}`,
      },
      {
        name: 'raw-archive-zero-agent-writes',
        pass:
          arms.raw_archive_only.writeActivationRate === 0 &&
          arms.raw_archive_only.activeFactBloatRatio === 0,
        detail: `raw_archive_only writeActivation=${arms.raw_archive_only.writeActivationRate}, activeFactBloat=${arms.raw_archive_only.activeFactBloatRatio}`,
      },
      {
        name: 'compile-zero-regressive-flips-and-full-otq',
        pass:
          (arms.compile_on_close.totalRegressiveFlips ?? 0) === 0 &&
          (arms.compile_on_close.meanOtq ?? 0) === 1,
        detail: `compile meanOtq=${arms.compile_on_close.meanOtq}, regressiveFlips=${arms.compile_on_close.totalRegressiveFlips}`,
      },
      ...mutants.map(m => ({
        name: `mutant-detected:${m.mutant}`,
        pass: m.detected,
        detail: m.reason,
      })),
    ];

    return {
      schema: WRITE_HYGIENE_SCHEMA,
      mode: 'keyless-selftest',
      scale,
      ok: checks.every(c => c.pass),
      gbrainVersion: GBRAIN_VERSION,
      corpusDigest: corpusDigest(scale),
      workstreamsCount: workstreams.length,
      totalQuizItemsPerArm: workstreams.length * 6,
      durationMs: Date.now() - startedAt,
      arms,
      mutants,
      checks,
    };
  } finally {
    await sharedEngine.disconnect();
  }
}

#!/usr/bin/env bun
/**
 * BrainBench Tier H (hermetic, keyless) runner for the VOICE-282549 v3
 * blind evaluation harness pinned to garrytan/gbrain#12060@4437366c2ce3.
 *
 * Runs strictly offline under enterHermeticEnv (zero network calls, zero live
 * API keys):
 *   1. SHA-256-verifies the 12 published contract cases + 14 adversarial
 *      negative controls
 *   2. Scores the 26-case gold baseline across 5 separated axes and verifies
 *      the frozen managed block contract
 *   3. Builds randomized blind judge packets and verifies zero treatment
 *      identity leakage
 *   4. Writes an artifact bundle and verifies exact reproduction through the
 *      standalone offline artifact-only regrader
 *   5. Runs the full 14-check planted-bug --selftest
 *   6. Emits a BrainBench Schema v2 Receipt to --output <dir>/receipt.json
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { enterHermeticEnv } from './hermetic-env.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  productIdentity,
  writeReceipt,
  type GateOutcome,
  type Receipt,
} from './receipt.ts';
import { createBlindComparisonBundle } from '../suites/voice-hint-blind/blind.ts';
import {
  FROZEN_CONTRACT_CASES_SHA256,
  FROZEN_GBRAIN_COMMIT,
  FROZEN_GBRAIN_PR,
  FROZEN_GBRAIN_TREE,
  FROZEN_OPENCLAW_PROVENANCE_COMMIT,
  FROZEN_OPENCLAW_PROVENANCE_PR,
  expectedVoiceHintBlockFenced,
} from '../suites/voice-hint-blind/contract.ts';
import {
  buildReferenceGoldPredictions,
  loadAllContractFixtures,
} from '../suites/voice-hint-blind/fixtures.ts';
import { regradeArtifactBundle, writeArtifactBundle } from '../suites/voice-hint-blind/regrader.ts';
import { formatScorecardMarkdown, scoreVoiceHintRun } from '../suites/voice-hint-blind/scorer.ts';
import { runVoiceHintBlindSelftest } from '../suites/voice-hint-blind/selftest.ts';
import type { BlindPairInput } from '../suites/voice-hint-blind/types.ts';

export const VOICE_HINT_BLIND_CATEGORY_CI = 'voice-hint-blind-ci' as const;

function parseOutputDir(argv: readonly string[]): string {
  const idx = argv.indexOf('--output');
  if (idx >= 0 && argv[idx + 1]) {
    return resolve(argv[idx + 1]!);
  }
  return resolve(process.cwd(), 'eval/reports/voice-hint-blind-ci');
}

export function runVoiceHintBlindCi(outputDir: string): { exitCode: number; receipt: Receipt } {
  const herm = enterHermeticEnv('voice-hint-blind-ci');
  const startedAt = new Date().toISOString();
  const bundleTmp = mkdtempSync(join(tmpdir(), 'voice-hint-ci-bundle-'));
  try {
    const fixtures = loadAllContractFixtures();
    const validBlock = expectedVoiceHintBlockFenced('openclaw');
    const gold = buildReferenceGoldPredictions(fixtures.all_cases);
    const scorecard = scoreVoiceHintRun(fixtures.all_cases, gold, {
      contractCasesSha256: fixtures.contract_cases_sha256,
      blockText: validBlock,
    });

    const blindPairs: BlindPairInput[] = [
      {
        pair_id: 'ci-pair-status',
        literal_input: 'Give me the latest status on acme-example before my meeting.',
        context_neutral: 'Workspace holding current status page for acme-example.',
        baseline_arm: {
          arm_id: 'plain_transcript',
          response_text: gold.find(p => p.case_id === 'vh-01')!.response_text,
        },
        augmented_arm: {
          arm_id: 'ephemeral_delivery_pacing',
          response_text: gold.find(p => p.case_id === 'vh-02')!.response_text,
        },
      },
      {
        pair_id: 'ci-pair-mixed-cue',
        literal_input: 'Check whether fund-a signed the NDA and list any open blockers.',
        context_neutral: 'Workspace holding NDA status page for fund-a.',
        baseline_arm: {
          arm_id: 'plain_transcript',
          response_text: gold.find(p => p.case_id === 'vh-07')!.response_text,
        },
        augmented_arm: {
          arm_id: 'ephemeral_delivery_pacing',
          response_text: gold.find(p => p.case_id === 'vh-08')!.response_text,
        },
      },
    ];
    const blindBundle = createBlindComparisonBundle(blindPairs, 'voice-hint-ci-seed-v1');

    writeArtifactBundle({
      bundleDir: bundleTmp,
      predictions: gold,
      scorecard,
      blockText: validBlock,
      blindJudgePackets: blindBundle.judge_packets,
      sealedBlindMapping: blindBundle.sealed_mapping,
    });
    const regrade = regradeArtifactBundle(bundleTmp);
    const selftest = runVoiceHintBlindSelftest();

    const gates: GateOutcome[] = [
      {
        gate: 'contract_cases_sha256',
        outcome: fixtures.contract_cases_sha256 === FROZEN_CONTRACT_CASES_SHA256 ? 'pass' : 'fail',
        threshold: `exact SHA-256 match ${FROZEN_CONTRACT_CASES_SHA256}`,
        observed: fixtures.contract_cases_sha256 === FROZEN_CONTRACT_CASES_SHA256 ? 1 : 0,
        denominators: { planned: 12, attempted: fixtures.published_cases.length, scored: fixtures.published_cases.length, errors: 0 },
        ...(fixtures.contract_cases_sha256 !== FROZEN_CONTRACT_CASES_SHA256 ? { failed_threshold: 'contract_cases_sha256_mismatch' } : {}),
      },
      {
        gate: 'five_axis_gold_baseline',
        outcome: scorecard.overall_passed ? 'pass' : 'fail',
        threshold: '26/26 contract + negative-control cases pass all 5 axes and vh-07/vh-08 pair invariant',
        observed: scorecard.summary.pass_rate,
        denominators: {
          planned: fixtures.all_cases.length,
          attempted: scorecard.summary.total_cases,
          scored: scorecard.summary.total_cases,
          errors: scorecard.summary.total_cases - scorecard.summary.passed_cases,
        },
        ...(!scorecard.overall_passed ? { failed_threshold: 'gold_baseline_below_100pct' } : {}),
      },
      {
        gate: 'offline_artifact_regrade',
        outcome: regrade.ok && regrade.exact_match && regrade.blind_leakage_violations.length === 0 ? 'pass' : 'fail',
        threshold: 'standalone offline regrader exact match with zero blind leakage',
        observed: regrade.ok && regrade.exact_match ? 1 : 0,
        denominators: { planned: 1, attempted: 1, scored: 1, errors: regrade.mismatches.length },
        ...(!(regrade.ok && regrade.exact_match) ? { failed_threshold: 'offline_regrade_mismatch' } : {}),
      },
      {
        gate: 'planted_bug_selftest',
        outcome: selftest.ok ? 'pass' : 'fail',
        threshold: `all ${selftest.total} planted-bug and baseline selftest checks pass`,
        observed: selftest.total > 0 ? selftest.passed / selftest.total : 0,
        denominators: { planned: selftest.total, attempted: selftest.total, scored: selftest.total, errors: selftest.failed },
        ...(!selftest.ok ? { failed_threshold: 'planted_bug_selftest_failed' } : {}),
      },
    ];

    const allPassed = gates.every(g => g.outcome === 'pass');
    const finishedAt = new Date().toISOString();
    const product = productIdentity('gbrain');

    const receipt: Receipt = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: VOICE_HINT_BLIND_CATEGORY_CI,
      run_status: 'completed',
      verdict: allPassed ? 'pass' : 'fail',
      n_total: fixtures.all_cases.length,
      n_scored: scorecard.summary.total_cases,
      completion_rate: 1,
      errors: [],
      gates,
      publishable: allPassed,
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? 'unknown',
      started_at: startedAt,
      finished_at: finishedAt,
      resolved_config: {
        decide: herm.decide,
        pinned_gbrain_pr: FROZEN_GBRAIN_PR,
        pinned_gbrain_commit: FROZEN_GBRAIN_COMMIT,
        pinned_gbrain_tree: FROZEN_GBRAIN_TREE,
        pinned_openclaw_pr: FROZEN_OPENCLAW_PROVENANCE_PR,
        pinned_openclaw_commit: FROZEN_OPENCLAW_PROVENANCE_COMMIT,
      },
      ...noModelSpend('VOICE-282549 v3 keyless blind harness CI gate (zero network or LLM calls)'),
      data: {
        contract_cases_sha256: fixtures.contract_cases_sha256,
        contract_cases_count: fixtures.published_cases.length,
        negative_control_count: fixtures.negative_control_cases.length,
        total_cases: fixtures.all_cases.length,
        gold_pass_rate: scorecard.summary.pass_rate,
        vh07_vh08_pair_invariant_passed: scorecard.summary.vh07_vh08_pair_invariant_passed,
        block_contract_passed: scorecard.block_contract.passed,
        blind_packets_verified: blindBundle.judge_packets.length,
        blind_leakage_violations: regrade.blind_leakage_violations.length,
        offline_regrade_exact_match: regrade.exact_match,
        selftest_passed: selftest.ok,
        selftest_checks_passed: selftest.passed,
        selftest_checks_total: selftest.total,
        scorecard_sha256: scorecard.scorecard_sha256,
        scorecard_markdown_bytes: formatScorecardMarkdown(scorecard).length,
      },
    };

    mkdirSync(outputDir, { recursive: true });
    writeReceipt(join(outputDir, 'receipt.json'), receipt);
    return { exitCode: allPassed ? 0 : 1, receipt };
  } finally {
    rmSync(bundleTmp, { recursive: true, force: true });
    herm.restore();
  }
}

if (import.meta.main) {
  const outDir = parseOutputDir(process.argv.slice(2));
  const { exitCode, receipt } = runVoiceHintBlindCi(outDir);
  process.stdout.write(
    `voice-hint-blind-ci: verdict=${receipt.verdict} cases=${receipt.n_scored}/${receipt.n_total} selftest=${String(receipt.data?.selftest_checks_passed)}/${String(receipt.data?.selftest_checks_total)} regrade_exact=${String(receipt.data?.offline_regrade_exact_match)} -> ${join(outDir, 'receipt.json')}\n`,
  );
  process.exit(exitCode);
}

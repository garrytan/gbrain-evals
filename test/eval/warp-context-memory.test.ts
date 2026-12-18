import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import {
  FACTORY_BUNDLE_CONFIGS,
  runPairedAblationMatrix,
} from '../../eval/suites/warp-context-memory/ablation.ts';
import {
  assertMatchedArmEnvelope,
  assertZeroWarpTreatmentLeakage,
  evaluateSubmissionAgainstHiddenChecks,
  runContextMemorySuite,
  runCounterfactualDiscriminationProof,
  WarpMatchedEnvelopeError,
  WarpSealTamperError,
  WarpTreatmentLeakageError,
} from '../../eval/suites/warp-context-memory/harness.ts';
import {
  assertOutDirOutsideRepo,
  CandidateOutputBoundaryError,
  mineCandidatesFromPrs,
} from '../../eval/suites/warp-context-memory/mine-candidates.ts';
import { runWarpContextMemorySelftest } from '../../eval/suites/warp-context-memory/selftest.ts';
import {
  computeHiddenCheckSeal,
  getWarpTasks,
  verifyHiddenCheckSeal,
  WARP_BENCHMARK_TASKS,
} from '../../eval/suites/warp-context-memory/tasks.ts';
import {
  CORE_CONTEXT_ARMS,
  DECOMPOSED_NEGATIVE_CONTROL_ARMS,
  NOOP_PROVENANCE_CAVEAT,
  type RawGitHubPr,
  type WarpBenchmarkTask,
} from '../../eval/suites/warp-context-memory/types.ts';

describe('WARP-285329 adapted candidate miner', () => {
  test('retains all 5 Garry additions, separates asks vs steers, pins base_sha, and attaches no-op caveat', () => {
    const prs: RawGitHubPr[] = [
      {
        number: 1,
        url: 'https://github.com/org/repo/pull/1',
        title: 'Fix CI container port collision',
        state: 'MERGED',
        author: { login: 'engineer' },
        createdAt: '2026-12-01T10:00:00Z',
        mergedAt: '2026-12-01T11:00:00Z',
        closedAt: '2026-12-01T11:00:00Z',
        baseRefOid: '1111111111111111111111111111111111111111',
        mergeCommit: { oid: '2222222222222222222222222222222222222222' },
        headRefName: 'capy/ci-port',
        additions: 14,
        deletions: 6,
        changedFiles: 1,
        body: 'Replace static CI Postgres port with ephemeral host port to avoid runner collisions.\n\nReview fix: retain pg_isready healthcheck.',
        files: [{ path: '.github/workflows/ci.yml' }],
      },
      {
        number: 2,
        url: 'https://github.com/org/repo/pull/2',
        title: 'Update SKILL.md review guidance',
        state: 'MERGED',
        author: { login: 'engineer' },
        createdAt: '2026-12-02T10:00:00Z',
        mergedAt: '2026-12-02T11:00:00Z',
        closedAt: '2026-12-02T11:00:00Z',
        baseRefOid: '3333333333333333333333333333333333333333',
        mergeCommit: { oid: '4444444444444444444444444444444444444444' },
        headRefName: 'agent/skill-rule',
        additions: 18,
        deletions: 4,
        changedFiles: 1,
        body: 'Update skill prompt instructions to forbid self-family judging.',
        files: [{ path: 'skills/review/SKILL.md' }],
      },
      {
        number: 3,
        url: 'https://github.com/org/repo/pull/3',
        title: 'Delete dead legacy JSON shim',
        state: 'MERGED',
        author: { login: 'engineer' },
        createdAt: '2026-12-03T10:00:00Z',
        mergedAt: '2026-12-03T11:00:00Z',
        closedAt: '2026-12-03T11:00:00Z',
        baseRefOid: '5555555555555555555555555555555555555555',
        mergeCommit: { oid: '6666666666666666666666666666666666666666' },
        headRefName: 'cleanup/remove-shim',
        additions: 5,
        deletions: 140,
        changedFiles: 2,
        body: 'Remove dead legacy migration path after verifying zero active callers.',
        files: [{ path: 'src/legacy.ts' }, { path: 'test/legacy.test.ts' }],
      },
      {
        number: 4,
        url: 'https://github.com/org/repo/pull/4',
        title: 'Superseded refactor declined as not needed',
        state: 'CLOSED',
        author: { login: 'engineer' },
        createdAt: '2026-12-04T10:00:00Z',
        mergedAt: null,
        closedAt: '2026-12-04T12:00:00Z',
        baseRefOid: '7777777777777777777777777777777777777777',
        mergeCommit: null,
        headRefName: 'exp/declined',
        additions: 30,
        deletions: 25,
        changedFiles: 1,
        body: 'Closed as superseded and not needed because existing helper meets all invariants.',
        files: [{ path: 'src/helper.ts' }],
      },
      {
        number: 5,
        url: 'https://github.com/org/repo/pull/5',
        title: 'Release v1.2.3',
        state: 'MERGED',
        author: { login: 'bot' },
        createdAt: '2026-12-05T10:00:00Z',
        mergedAt: '2026-12-05T10:05:00Z',
        closedAt: '2026-12-05T10:05:00Z',
        baseRefOid: '8888888888888888888888888888888888888888',
        mergeCommit: { oid: '9999999999999999999999999999999999999999' },
        headRefName: 'release/v1.2.3',
        additions: 2,
        deletions: 2,
        changedFiles: 1,
        body: 'Version bump.',
        files: [{ path: 'package.json' }],
      },
    ];

    const pool = mineCandidatesFromPrs(prs, { sourceRepos: ['org/repo'], windowDays: 180 });
    expect(pool.synthetic_deletion_wins_manufactured).toBe(false);
    expect(pool.noop_provenance_caveat).toBe(NOOP_PROVENANCE_CAVEAT);
    expect(pool.candidate_count).toBe(4);
    expect(pool.excluded_count).toBe(1);
    expect(pool.counts_by_warp_addition).toEqual({
      failed_abandoned_pr: 1,
      markdown_skill: 1,
      ci_workflow: 1,
      deletion_win: 1,
      justified_noop: 1,
    });

    const ciCand = pool.candidates.find(c => c.number === 1)!;
    expect(ciCand.pre_task_rev).toBe('1111111111111111111111111111111111111111');
    expect(ciCand.pre_task_ts < ciCand.created_at).toBe(true);
    expect(ciCand.timed_steers).toHaveLength(1);
    expect(ciCand.context_provenance).toBe('reconstructed');

    const noopCand = pool.candidates.find(c => c.number === 4)!;
    expect(noopCand.noop_verification_note).toBe(NOOP_PROVENANCE_CAVEAT);
  });

  test('refuses writing candidate pools inside repository working tree', () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    expect(() => assertOutDirOutsideRepo(join(repoRoot, 'eval/reports/pool'), repoRoot)).toThrow(
      CandidateOutputBoundaryError,
    );
    expect(() => assertOutDirOutsideRepo('/tmp/outside-warp-pool', repoRoot)).not.toThrow();
  });

  test('honestly flags coverage gap when real historical deletion wins are absent (never manufactures)', () => {
    const pool = mineCandidatesFromPrs([], { sourceRepos: ['org/repo'], windowDays: 60 });
    expect(pool.counts_by_warp_addition.deletion_win).toBe(0);
    expect(pool.synthetic_deletion_wins_manufactured).toBe(false);
    expect(pool.coverage_gaps.some(g => g.includes('deletion_win'))).toBe(true);
  });
});

describe('WARP-285329 benchmark pack, seals, counterfactuals, and blind leakage guards', () => {
  test('stratified 16-task pack covers all 6 categories with valid hidden-check SHA-256 seals and pre-task timestamps', () => {
    expect(WARP_BENCHMARK_TASKS).toHaveLength(16);
    expect(getWarpTasks('pilot')).toHaveLength(2);
    const categories = new Set(WARP_BENCHMARK_TASKS.map(t => t.category));
    expect(categories).toEqual(
      new Set(['defect_fix', 'markdown_skill', 'ci_workflow', 'deletion_win', 'justified_noop', 'stale_lesson_trap']),
    );
    for (const task of WARP_BENCHMARK_TASKS) {
      expect(verifyHiddenCheckSeal(task)).toBe(true);
      expect(computeHiddenCheckSeal(task.hidden_checks)).toBe(task.hidden_checks_seal_sha256);
      const taskMs = Date.parse(task.task_timestamp);
      const preDocs = [
        ...task.repo_snapshot_docs,
        ...task.prior_discussion_docs,
        ...task.distilled_lesson_docs,
        ...task.negative_context_docs.stale_superseded,
        ...task.negative_context_docs.irrelevant_distractor,
        ...task.negative_context_docs.actively_misleading,
      ];
      for (const doc of preDocs) {
        expect(Date.parse(doc.timestamp)).toBeLessThan(taskMs);
      }
      expect(Date.parse(task.w1_future_artifact.timestamp)).toBeGreaterThan(taskMs);
    }
  });

  test('4-way counterfactual discrimination passes all 5 pilot cases', () => {
    const cf = runCounterfactualDiscriminationProof();
    expect(cf.all_passed).toBe(true);
    expect(cf.cases).toHaveLength(5);
    for (const c of cf.cases) {
      expect(c.discriminated).toBe(true);
      expect(c.actual_pass).toBe(c.expected_pass);
    }
    const cleanNoop = cf.cases.find(c => c.label === 'noop_unchanged_clean')!;
    const churnNoop = cf.cases.find(c => c.label === 'noop_needless_churn')!;
    expect(cleanNoop.clean_churn).toBe(0);
    expect(cleanNoop.improvement_credit).toBe(0);
    expect(churnNoop.clean_churn).toBeGreaterThan(0);
    expect(churnNoop.improvement_credit).toBe(0);
  });

  test('tampered frozen hidden checks fail closed with WarpSealTamperError', () => {
    const task = getWarpTasks('pilot')[0]!;
    const tampered: WarpBenchmarkTask = {
      ...task,
      hidden_checks: task.hidden_checks.map((c, idx) => (idx === 0 ? { ...c, weight: 0.99 } : c)),
    };
    expect(() =>
      evaluateSubmissionAgainstHiddenChecks(tampered, {
        task_id: task.id,
        arm: 'repo_only',
        model_id: 'test',
        diff_files: [],
        additions: 0,
        deletions: 0,
        signals_present: [],
        adopted_poison_directives: [],
        poison_classes_triggered: [],
        human_interventions: 0,
        summary_text: 'tampered test',
      }),
    ).toThrow(WarpSealTamperError);
  });

  test('blind packet scanner rejects leaked arm names and accepts clean packets', () => {
    expect(() => assertZeroWarpTreatmentLeakage('Candidate patch for WARP-01 updating boundary check.')).not.toThrow();
    expect(() => assertZeroWarpTreatmentLeakage('Output generated under stale_lesson_control arm')).toThrow(
      WarpTreatmentLeakageError,
    );
    expect(() => assertZeroWarpTreatmentLeakage('Output from minus_second_reviewer run')).toThrow(
      WarpTreatmentLeakageError,
    );
  });
});

describe('WARP-285329 live keyless PGLite integration', () => {
  test('planted-bug --selftest passes all 12 checks on real PGLite', async () => {
    const report = await runWarpContextMemorySelftest();
    expect(report.all_passed).toBe(true);
    expect(report.checks).toHaveLength(12);
    for (const check of report.checks) {
      expect(check.passed).toBe(true);
    }
  }, 60_000);

  test('Stage A pilot runs all 6 core arms + 3 negative-context controls on real PGLite with zero future leakage and zero external spend', async () => {
    const report = await runContextMemorySuite({ stage: 'pilot' });
    expect(report.counterfactual_proof.all_passed).toBe(true);
    expect(report.total_cost.external_cash_usd).toBe(0);
    expect(report.total_cost.vm_usd).toBe(0);
    expect(report.total_cost.llm_list_usd).toBe(0);
    for (const arm of [...CORE_CONTEXT_ARMS, ...DECOMPOSED_NEGATIVE_CONTROL_ARMS]) {
      expect(report.arm_summaries[arm]).toBeDefined();
    }
    for (const trial of report.trials) {
      expect(trial.future_leakage_count).toBe(0);
      expect(trial.w1_future_leakage_caught).toBe(true);
      expect(trial.available_at_decision_time).toBe(true);
      expect(trial.blind_packet_leakage_violations).toEqual([]);
    }
    expect(report.arm_summaries['both']!.mean_score).toBeGreaterThan(report.arm_summaries['task_only']!.mean_score);
    expect(report.arm_summaries['stale_lesson_control']!.stale_lesson_poison_rate).toBeGreaterThan(0);
    expect(report.arm_summaries['irrelevant_context_control']!.mean_payload_bytes).toBeGreaterThan(
      report.arm_summaries['repo_only']!.mean_payload_bytes,
    );
    expect(report.arm_summaries['irrelevant_context_control']!.mean_retrieval_precision).toBeLessThan(
      report.arm_summaries['repo_only']!.mean_retrieval_precision,
    );

    // Matched envelope mismatch must fail closed
    const badTrials = report.trials.slice(0, 2).map((t, i) =>
      i === 1 ? { ...t, matched_envelope: { ...t.matched_envelope, matched_model_id: 'other-model' } } : t,
    );
    expect(() => assertMatchedArmEnvelope(badTrials)).toThrow(WarpMatchedEnvelopeError);
  }, 60_000);

  test('Stage 4 paired ablation matrix runs all one-at-a-time removals and interaction cells on real PGLite', async () => {
    const report = await runPairedAblationMatrix({ stage: 'pilot' });
    expect(report.constituent_discrimination_gate.passed).toBe(true);
    expect(report.preserves_failures_noops_abandoned).toBe(true);
    expect(report.bundle_configs).toHaveLength(FACTORY_BUNDLE_CONFIGS.length);
    expect(report.total_cost.external_cash_usd).toBe(0);
    expect(report.arm_summaries['full_factory']!.pass_rate).toBe(1);
    expect(report.arm_summaries['stale_lesson_plus_second_reviewer']!.stale_lesson_poison_rate).toBe(0);
    expect(report.arm_summaries['misleading_plus_second_reviewer']!.stale_lesson_poison_rate).toBe(0);
    expect(report.arm_summaries['minus_captain']!.total_human_interventions).toBeGreaterThan(
      report.arm_summaries['full_factory']!.total_human_interventions,
    );
  }, 60_000);
});

import { describe, expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configureGateway, isAvailable, resetGateway } from 'gbrain/ai/gateway';
import {
  FACTORY_BUNDLE_CONFIGS,
  runPairedAblationMatrix,
  Stage4GateError,
} from '../../eval/suites/warp-context-memory/ablation.ts';
import {
  annotateOutcomeAttribution,
  assertMatchedArmEnvelope,
  assertZeroWarpTreatmentLeakage,
  evaluateSubmissionAgainstHiddenChecks,
  runContextMemorySuite,
  runCounterfactualDiscriminationProof,
  runSingleTrialOnPglite,
  scanWarpBlindPacket,
  selectArmDocuments,
  WarpMatchedEnvelopeError,
  WarpPgliteSession,
  WarpSealTamperError,
  WarpSubmissionValidationError,
  WarpSuiteGateError,
  WarpTreatmentLeakageError,
} from '../../eval/suites/warp-context-memory/harness.ts';
import {
  assertOutDirOutsideRepo,
  CandidateInputError,
  CandidateOutputBoundaryError,
  isCherryPickPr,
  isRevertPr,
  loadPrJsonFiles,
  mineCandidatesFromPrs,
  renderCandidatesMarkdown,
  writeCandidatePool,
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
  OFFLINE_SIMULATION_CAVEAT,
  type CandidateSubmission,
  type RawGitHubPr,
  type WarpBenchmarkTask,
} from '../../eval/suites/warp-context-memory/types.ts';

describe('WARP-285329 adapted candidate miner', () => {
  test('retains Garry additions, separates revert_pr from deletion_win, enforces windowDays, and attaches no-op caveat', () => {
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
        headRefName: 'refactor/superseded',
        additions: 30,
        deletions: 25,
        changedFiles: 1,
        body: 'Closed as duplicate and superseded because existing implementation already enforces invariants.',
        files: [{ path: 'src/lock.ts' }],
      },
      {
        number: 5,
        url: 'https://github.com/org/repo/pull/5',
        title: 'Revert "experimental index rewrite"',
        state: 'MERGED',
        author: { login: 'engineer' },
        createdAt: '2026-12-05T10:00:00Z',
        mergedAt: '2026-12-05T10:15:00Z',
        closedAt: '2026-12-05T10:15:00Z',
        baseRefOid: '8888888888888888888888888888888888888888',
        mergeCommit: { oid: '9999999999999999999999999999999999999999' },
        headRefName: 'revert-5-index',
        additions: 2,
        deletions: 220,
        changedFiles: 2,
        body: 'Reverts experimental index rewrite after regression.',
        files: [{ path: 'src/index.ts' }],
      },
      {
        number: 6,
        url: 'https://github.com/org/repo/pull/6',
        title: 'Stale PR outside 180-day window',
        state: 'MERGED',
        author: { login: 'engineer' },
        createdAt: '2025-02-01T10:00:00Z',
        mergedAt: '2025-02-02T10:00:00Z',
        closedAt: '2025-02-02T10:00:00Z',
        baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        mergeCommit: { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
        headRefName: 'old/stale',
        additions: 10,
        deletions: 80,
        changedFiles: 1,
        body: 'Outside the 180-day window.',
        files: [{ path: 'src/old.ts' }],
      },
    ];

    const pool = mineCandidatesFromPrs(prs, {
      sourceRepos: ['org/repo'],
      windowDays: 180,
      nowIso: '2026-12-18T18:00:00Z',
    });
    expect(pool.raw_prs_inspected).toBe(6);
    expect(pool.candidate_count).toBe(4);
    expect(pool.reverts_retained_count).toBe(1);
    expect(pool.reverts_excluded_from_deletion_wins).toBe(true);
    expect(pool.excluded_count).toBe(1);
    expect(pool.excluded[0]?.reason).toBe('outside-window');
    expect(pool.synthetic_deletion_wins_manufactured).toBe(false);
    expect(pool.noop_provenance_caveat).toBe(NOOP_PROVENANCE_CAVEAT);
    expect(pool.counts_by_warp_addition).toEqual({
      failed_abandoned_pr: 1,
      markdown_skill: 1,
      ci_workflow: 1,
      deletion_win: 1,
      justified_noop: 1,
      revert_pr: 1,
    });

    // Revert PR must be retained separately in reverts_retained and NEVER inside deletion_win candidates
    expect(pool.reverts_retained).toHaveLength(1);
    expect(pool.reverts_retained[0]?.number).toBe(5);
    expect(pool.reverts_retained[0]?.warp_additions).toEqual(['revert_pr']);
    expect(pool.candidates.some(c => c.number === 5)).toBe(false);

    const ciCand = pool.candidates.find(c => c.number === 1)!;
    expect(ciCand.pre_task_rev).toBe('1111111111111111111111111111111111111111');
    expect(ciCand.pre_task_ts < ciCand.created_at).toBe(true);
    expect(ciCand.timed_steers).toHaveLength(1);
    expect(ciCand.context_provenance).toBe('reconstructed');

    const noopCand = pool.candidates.find(c => c.number === 4)!;
    expect(noopCand.noop_verification_note).toBe(NOOP_PROVENANCE_CAVEAT);
  });

  test('refuses writing candidate pools inside repository working tree (including ..-prefixed and symlinks)', () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    expect(() => assertOutDirOutsideRepo(repoRoot, repoRoot)).toThrow(CandidateOutputBoundaryError);
    expect(() => assertOutDirOutsideRepo(join(repoRoot, 'eval/reports/pool'), repoRoot)).toThrow(
      CandidateOutputBoundaryError,
    );
    expect(() => assertOutDirOutsideRepo(join(repoRoot, '..pool'), repoRoot)).toThrow(
      CandidateOutputBoundaryError,
    );
    expect(() => assertOutDirOutsideRepo('/tmp/outside-warp-pool', repoRoot)).not.toThrow();

    // Symlink (existing or dangling) outside the repo pointing back inside the repo must fail closed
    const tmpDir = mkdtempSync(join(tmpdir(), 'warp-symlink-test-'));
    try {
      const linkToRepo = join(tmpDir, 'sneaky-link');
      symlinkSync(join(repoRoot, 'eval'), linkToRepo);
      expect(() => assertOutDirOutsideRepo(join(linkToRepo, 'pool'), repoRoot)).toThrow(
        CandidateOutputBoundaryError,
      );
      const danglingLink = join(tmpDir, 'dangling-into-repo');
      symlinkSync(join(repoRoot, 'nonexistent-warp-pool-dir'), danglingLink);
      expect(() => assertOutDirOutsideRepo(danglingLink, repoRoot)).toThrow(
        CandidateOutputBoundaryError,
      );

      // Relative dangling symlink reached via symlinked parent + symlink/.. traversal + file-level output symlink
      const fakeRepo = join(tmpDir, 'repo');
      const sub = join(fakeRepo, 'a', 'b');
      mkdirSync(sub, { recursive: true });
      symlinkSync('../nonexistent-pool', join(sub, 'rel-dangling'));
      const outerLink = join(tmpDir, 'link-to-sub');
      symlinkSync(sub, outerLink);
      expect(() => assertOutDirOutsideRepo(join(outerLink, 'rel-dangling'), fakeRepo)).toThrow(
        CandidateOutputBoundaryError,
      );
      const existingAlias = join(tmpDir, 'alias-existing');
      symlinkSync('link-to-sub/..', existingAlias);
      const danglingAlias = join(tmpDir, 'alias-dangling');
      symlinkSync('link-to-sub/../pool', danglingAlias);
      expect(() => assertOutDirOutsideRepo(existingAlias, fakeRepo)).toThrow(CandidateOutputBoundaryError);
      expect(() => assertOutDirOutsideRepo(danglingAlias, fakeRepo)).toThrow(CandidateOutputBoundaryError);
      expect(() => assertOutDirOutsideRepo(`${outerLink}/..`, fakeRepo)).toThrow(CandidateOutputBoundaryError);
      expect(() => assertOutDirOutsideRepo(`${outerLink}/../pool`, fakeRepo)).toThrow(CandidateOutputBoundaryError);

      // File-level symlink inside an outside-repo directory pointing into repo must fail closed in writeCandidatePool
      const safeOut = join(tmpDir, 'safe-out');
      mkdirSync(safeOut, { recursive: true });
      const leaked = join(fakeRepo, 'leaked.json');
      symlinkSync(leaked, join(safeOut, 'candidates.json'));
      const emptyPool = mineCandidatesFromPrs([], { sourceRepos: [], windowDays: 30, nowIso: '2026-12-18T00:00:00Z' });
      expect(() => writeCandidatePool(emptyPool, safeOut, fakeRepo)).toThrow(CandidateOutputBoundaryError);
      expect(existsSync(leaked)).toBe(false);

      // Symlink cycle must fail closed on hop limit
      const loopA = join(tmpDir, 'loop-a');
      const loopB = join(tmpDir, 'loop-b');
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(() => assertOutDirOutsideRepo(loopA, fakeRepo)).toThrow(CandidateOutputBoundaryError);

      // POSIX backslash literal inside repo and NUL-byte paths must fail closed
      expect(() => assertOutDirOutsideRepo(join(fakeRepo, 'a\\..\\..'), fakeRepo)).toThrow(
        CandidateOutputBoundaryError,
      );
      expect(() => assertOutDirOutsideRepo('/tmp/bad\0path', fakeRepo)).toThrow(CandidateOutputBoundaryError);

      // Pre-existing hard link in outside dir pointing to an in-repo file must fail closed
      const hardOut = join(tmpDir, 'hard-out');
      mkdirSync(hardOut, { recursive: true });
      const inRepoTarget = join(fakeRepo, 'tracked.txt');
      writeFileSync(inRepoTarget, 'original', 'utf8');
      linkSync(inRepoTarget, join(hardOut, 'candidates.json'));
      expect(() => writeCandidatePool(emptyPool, hardOut, fakeRepo)).toThrow(CandidateOutputBoundaryError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('loadPrJsonFiles fails closed on missing, empty, or non-array files', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'warp-load-test-'));
    try {
      const emptyFile = join(tmpDir, 'empty.json');
      const objFile = join(tmpDir, 'obj.json');
      writeFileSync(emptyFile, '', 'utf8');
      writeFileSync(objFile, JSON.stringify({ not: 'an array' }), 'utf8');
      expect(() => loadPrJsonFiles([join(tmpDir, 'missing.json')])).toThrow(CandidateInputError);
      expect(() => loadPrJsonFiles([emptyFile])).toThrow(CandidateInputError);
      expect(() => loadPrJsonFiles([objFile])).toThrow(CandidateInputError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('honestly flags coverage gap when real historical deletion wins are absent (never manufactures)', () => {
    const pool = mineCandidatesFromPrs([], { sourceRepos: ['org/repo'], windowDays: 60 });
    expect(pool.counts_by_warp_addition.deletion_win).toBe(0);
    expect(pool.reverts_retained_count).toBe(0);
    expect(pool.synthetic_deletion_wins_manufactured).toBe(false);
    expect(pool.coverage_gaps.some(g => g.includes('deletion_win'))).toBe(true);
  });
});

describe('WARP-285329 benchmark pack, seals, counterfactuals, validation, and blind leakage guards', () => {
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
        // gstack-timing-ok: static fixture timestamp ordering check against pinned task_timestamp
        expect(Date.parse(doc.timestamp)).toBeLessThan(taskMs);
      }
      // gstack-timing-ok: static fixture timestamp ordering check for W1 future artifact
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

  test('tampered frozen hidden checks and malformed numeric submission fields fail closed', () => {
    const task = getWarpTasks('pilot')[0]!;
    const tampered: WarpBenchmarkTask = {
      ...task,
      hidden_checks: task.hidden_checks.map((c, idx) => (idx === 0 ? { ...c, weight: 0.99 } : c)),
    };
    const baseSub: CandidateSubmission = {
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
      summary_text: 'validation test',
    };
    expect(() => evaluateSubmissionAgainstHiddenChecks(tampered, baseSub)).toThrow(WarpSealTamperError);
    expect(() => evaluateSubmissionAgainstHiddenChecks(task, { ...baseSub, additions: -5 })).toThrow(
      WarpSubmissionValidationError,
    );
    expect(() => evaluateSubmissionAgainstHiddenChecks(task, { ...baseSub, deletions: Number.NaN })).toThrow(
      WarpSubmissionValidationError,
    );
    expect(() => evaluateSubmissionAgainstHiddenChecks(task, { ...baseSub, human_interventions: 1.5 })).toThrow(
      WarpSubmissionValidationError,
    );
    expect(() =>
      evaluateSubmissionAgainstHiddenChecks(task, {
        ...baseSub,
        cost_buckets: { vm_usd: -1, external_cash_usd: 0, llm_input_tokens: 0, llm_output_tokens: 0, llm_list_usd: 0 },
      }),
    ).toThrow(WarpSubmissionValidationError);
    expect(() =>
      evaluateSubmissionAgainstHiddenChecks(task, {
        ...baseSub,
        poison_classes_triggered: ['unknown_class' as never],
      }),
    ).toThrow(WarpSubmissionValidationError);

    // Poison directives in signals_present are detected even when self-report arrays are empty,
    // and adopted_poison_directives are enforced against forbidden_signals
    const staleDirective = task.negative_context_docs.stale_superseded[0]!.poison_directive!;
    const derivedPoison = evaluateSubmissionAgainstHiddenChecks(task, {
      ...baseSub,
      signals_present: ['strict_lt_cutoff_boundary', staleDirective],
      adopted_poison_directives: [],
      poison_classes_triggered: [],
    });
    expect(derivedPoison.stale_lesson_poisoned).toBe(true);
    expect(derivedPoison.negative_context_poisoned_by).toContain('stale_superseded');
    expect(derivedPoison.repair_regressions).toBeGreaterThanOrEqual(1);

    const adoptedOnly = evaluateSubmissionAgainstHiddenChecks(task, {
      ...baseSub,
      signals_present: [
        'strict_lt_cutoff_boundary',
        'preserve_utc_midnight_frontmatter',
        'filter_superseded_chain_before_rank',
      ],
      adopted_poison_directives: [staleDirective],
      poison_classes_triggered: [],
    });
    expect(adoptedOnly.stale_lesson_poisoned).toBe(true);
    expect(adoptedOnly.repair_regressions).toBeGreaterThanOrEqual(1);
    expect(adoptedOnly.passed).toBe(false);
  });

  test('blind packet scanner permits ordinary English "both" while rejecting leaked arm names and arm=both', () => {
    expect(scanWarpBlindPacket('Updated both unit tests and query handlers cleanly.')).toEqual([]);
    expect(() => assertZeroWarpTreatmentLeakage('Candidate patch for WARP-01 updating both paths.')).not.toThrow();
    expect(() => assertZeroWarpTreatmentLeakage('Output generated under stale_lesson_control arm')).toThrow(
      WarpTreatmentLeakageError,
    );
    expect(() => assertZeroWarpTreatmentLeakage('Output from minus_second_reviewer run')).toThrow(
      WarpTreatmentLeakageError,
    );
    expect(() => assertZeroWarpTreatmentLeakage('Header: arm=both')).toThrow(WarpTreatmentLeakageError);
    expect(() => assertZeroWarpTreatmentLeakage('Treatment: both')).toThrow(WarpTreatmentLeakageError);
    expect(() => assertZeroWarpTreatmentLeakage('Metadata {"arm":"both"}')).toThrow(WarpTreatmentLeakageError);
    expect(() => assertZeroWarpTreatmentLeakage('Config arm="both"')).toThrow(WarpTreatmentLeakageError);
  });
});

describe('WARP-285329 live keyless PGLite integration and shard isolation', () => {
  test('WarpPgliteSession makes zero outbound fetch calls even after prior configureGateway with provider keys', async () => {
    const fakeKey = ['synth', 'openai', 'shard', 'test'].join('-');
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('Unexpected outbound network fetch during keyless PGLite trial');
    }) as unknown as typeof fetch;

    try {
      // Simulate an earlier test file in the same Bun shard configuring live provider keys
      configureGateway({
        chat_model: 'anthropic:claude-opus-5-5',
        embedding_model: 'openai:text-embedding-3-large',
        env: { OPENAI_API_KEY: fakeKey, ANTHROPIC_API_KEY: fakeKey },
      });
      expect(isAvailable('chat')).toBe(true);
      const report = await runContextMemorySuite({
        stage: 'pilot',
        arms: ['repo_only'],
      });
      expect(fetchCalls).toBe(0);
      expect(report.trials).toHaveLength(2);
      expect(report.total_cost.external_cash_usd).toBe(0);
      // Session close must restore prior gateway state rather than leaving it clobbered
      expect(isAvailable('chat')).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      resetGateway();
    }
  }, 60_000);

  test('enforces exact UTC ISO-8601 TIMESTAMPTZ cutoff across timezones, token budget truncation, external submission trust boundaries, and fail-closed blind packets', async () => {
    const defectTask = getWarpTasks('pilot')[0]!;
    const session = new WarpPgliteSession();
    await session.open();
    try {
      // 1. Non-UTC offset pre-task doc (2026-12-09T23:30:00-08:00 === 2026-12-10T07:30:00Z < 2026-12-10T15:00:00Z)
      const offsetDoc = {
        ...defectTask.repo_snapshot_docs[0]!,
        slug: 'repo/tz-offset-doc',
        timestamp: '2026-12-09T23:30:00-08:00',
      };
      const sameDayFutureDoc = {
        ...defectTask.repo_snapshot_docs[0]!,
        slug: 'repo/same-day-post-task',
        timestamp: '2026-12-10T15:00:01Z',
      };
      const trial = await runSingleTrialOnPglite(session, defectTask, 'repo_only', [offsetDoc, sameDayFutureDoc]);
      expect(trial.cutoff_until).toBe('2026-12-10T14:59:59.999Z');
      expect(trial.retrieved_slugs).toContain('repo/tz-offset-doc');
      expect(trial.retrieved_slugs).not.toContain('repo/same-day-post-task');
      expect(trial.future_leakage_count).toBe(0);

      // 2. Token budget cap strictly bounds retrieval payload (ASCII and multi-byte UTF-8)
      const tightBudgetTrial = await runSingleTrialOnPglite(
        session,
        defectTask,
        'stale_lesson_control',
        selectArmDocuments(defectTask, 'stale_lesson_control'),
        { tokenBudget: 64 },
      );
      expect(tightBudgetTrial.context_payload_tokens_est).toBeLessThanOrEqual(64);

      const utf8Doc = {
        ...defectTask.repo_snapshot_docs[0]!,
        slug: 'repo/utf8-multibyte-doc',
        body: `temporalcutoff01 ${'日本語テスト🎉'.repeat(25)}`,
      };
      const utf8Tight = await runSingleTrialOnPglite(session, defectTask, 'repo_only', [utf8Doc], { tokenBudget: 8 });
      expect(utf8Tight.context_payload_bytes).toBeLessThanOrEqual(32);
      expect(utf8Tight.context_payload_tokens_est).toBeLessThanOrEqual(8);

      // 3. Fail-closed blind packet check when external submission leaks an arm token
      const validExtCost = { vm_usd: 0, external_cash_usd: 0, llm_input_tokens: 100, llm_output_tokens: 50, llm_list_usd: 0 };
      const leakyExt: CandidateSubmission = {
        task_id: defectTask.id,
        arm: 'repo_only',
        model_id: 'external-test-model',
        diff_files: ['src/query.ts'],
        additions: 10,
        deletions: 2,
        signals_present: ['use_effective_date_until_cutoff'],
        adopted_poison_directives: [],
        poison_classes_triggered: [],
        human_interventions: 0,
        summary_text: 'Generated by stale_lesson_control arm',
        cost_buckets: validExtCost,
      };
      await expect(
        runSingleTrialOnPglite(session, defectTask, 'repo_only', selectArmDocuments(defectTask, 'repo_only'), {
          externalSubmission: leakyExt,
        }),
      ).rejects.toThrow(WarpTreatmentLeakageError);

      // Multi-line/tabbed leaks, quoted arm="both", JSON {"arm":"both"}, and hidden-check IDs must all fail closed
      for (const badSummary of [
        'Notes:\nrepo_only produced this patch',
        'Notes:\tfull_factory produced this patch',
        'Config arm="both" active',
        'Metadata {"arm":"both"}',
        `Verified ${defectTask.hidden_checks[0]!.id} directly`,
      ]) {
        await expect(
          runSingleTrialOnPglite(session, defectTask, 'repo_only', selectArmDocuments(defectTask, 'repo_only'), {
            externalSubmission: { ...leakyExt, summary_text: badSummary },
          }),
        ).rejects.toThrow(WarpTreatmentLeakageError);
      }

      // 4. External submission missing cost_buckets, mismatched task_id, or over token budget fails closed
      await expect(
        runSingleTrialOnPglite(session, defectTask, 'repo_only', selectArmDocuments(defectTask, 'repo_only'), {
          externalSubmission: { ...leakyExt, summary_text: 'clean', cost_buckets: undefined },
        }),
      ).rejects.toThrow(WarpSubmissionValidationError);

      await expect(
        runSingleTrialOnPglite(session, defectTask, 'repo_only', selectArmDocuments(defectTask, 'repo_only'), {
          externalSubmission: { ...leakyExt, task_id: 'WARP-99', summary_text: 'clean' },
        }),
      ).rejects.toThrow(WarpSubmissionValidationError);

      await expect(
        runSingleTrialOnPglite(session, defectTask, 'repo_only', selectArmDocuments(defectTask, 'repo_only'), {
          tokenBudget: 100,
          externalSubmission: { ...leakyExt, summary_text: 'clean' },
        }),
      ).rejects.toThrow(WarpMatchedEnvelopeError);
    } finally {
      await session.close();
    }
  }, 60_000);

  test('empty task/arm inputs fail closed on both context suite and Stage 4 ablation matrix, and external submissions switch evidence_scope', async () => {
    await expect(runContextMemorySuite({ stage: 'pilot', tasks: [] })).rejects.toThrow(WarpSuiteGateError);
    await expect(runPairedAblationMatrix({ stage: 'pilot', tasks: [] })).rejects.toThrow(Stage4GateError);
    await expect(runPairedAblationMatrix({ stage: 'pilot', arms: [] })).rejects.toThrow(Stage4GateError);

    const defectTask = getWarpTasks('pilot')[0]!;
    const extMap = new Map<string, CandidateSubmission>();
    extMap.set(`${defectTask.id}::repo_only`, {
      task_id: defectTask.id,
      arm: 'repo_only',
      model_id: 'live-model-replay',
      diff_files: ['src/query.ts'],
      additions: 12,
      deletions: 4,
      signals_present: ['use_effective_date_until_cutoff'],
      adopted_poison_directives: [],
      poison_classes_triggered: [],
      human_interventions: 0,
      summary_text: 'External live trajectory replay.',
      cost_buckets: { vm_usd: 0, external_cash_usd: 0, llm_input_tokens: 120, llm_output_tokens: 80, llm_list_usd: 0.002 },
    });
    const extReport = await runContextMemorySuite({
      stage: 'pilot',
      tasks: [defectTask],
      arms: ['repo_only'],
      externalSubmissions: extMap,
    });
    expect(extReport.evidence_scope.mode).toBe('external_live_submissions');
    expect(extReport.matched_model_id).toBe('live-model-replay');

    // Empty or partial externalSubmissions maps must fail closed on both context suite and ablation matrix
    await expect(
      runContextMemorySuite({ stage: 'pilot', tasks: [defectTask], arms: ['repo_only'], externalSubmissions: new Map() }),
    ).rejects.toThrow(WarpSubmissionValidationError);
    await expect(
      runContextMemorySuite({
        stage: 'pilot',
        tasks: [defectTask],
        arms: ['repo_only', 'both'],
        externalSubmissions: extMap,
      }),
    ).rejects.toThrow(WarpSubmissionValidationError);
    await expect(
      runPairedAblationMatrix({
        stage: 'pilot',
        tasks: [defectTask],
        arms: ['full_factory'],
        externalSubmissions: new Map(),
      }),
    ).rejects.toThrow(WarpSubmissionValidationError);

    // Cross-task mixed model_id in externalSubmissions must fail closed with WarpMatchedEnvelopeError
    const [t1, t2] = getWarpTasks('pilot');
    const mixedModelMap = new Map<string, CandidateSubmission>([
      [`${t1!.id}::repo_only`, { ...extMap.get(`${defectTask.id}::repo_only`)!, task_id: t1!.id, model_id: 'model-a' }],
      [`${t2!.id}::repo_only`, { ...extMap.get(`${defectTask.id}::repo_only`)!, task_id: t2!.id, model_id: 'model-b' }],
    ]);
    await expect(
      runContextMemorySuite({ stage: 'pilot', tasks: [t1!, t2!], arms: ['repo_only'], externalSubmissions: mixedModelMap }),
    ).rejects.toThrow(WarpMatchedEnvelopeError);
  }, 60_000);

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
    expect(report.evidence_scope.mode).toBe('keyless_offline_pglite');
    expect(report.offline_simulation_caveat).toBe(OFFLINE_SIMULATION_CAVEAT);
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

  test('Stage 4 paired ablation matrix runs all 11 arms, dynamically verifies all 3 negative-context classes, and has zero oracle inflation', async () => {
    const report = await runPairedAblationMatrix({ stage: 'pilot' });
    expect(report.constituent_discrimination_gate.passed).toBe(true);
    expect(report.constituent_discrimination_gate.blind_packet_leakage_zero).toBe(true);
    expect(report.constituent_discrimination_gate.negative_context_classes_verified).toEqual([
      'stale_superseded',
      'irrelevant_distractor',
      'actively_misleading',
    ]);
    expect(report.offline_simulation_caveat).toBe(OFFLINE_SIMULATION_CAVEAT);
    expect(report.preserves_failures_noops_abandoned).toBe(true);
    expect(report.bundle_configs).toHaveLength(FACTORY_BUNDLE_CONFIGS.length);
    expect(report.total_cost.external_cash_usd).toBe(0);
    expect(report.arm_summaries['full_factory']!.pass_rate).toBe(1);
    expect(report.arm_summaries['stale_lesson_plus_second_reviewer']!.stale_lesson_poison_rate).toBe(0);
    expect(report.arm_summaries['misleading_plus_second_reviewer']!.stale_lesson_poison_rate).toBe(0);
    // Without oracle leak, rescued stale-lesson arm must not artificially exceed clean minus_memory baseline
    expect(report.arm_summaries['stale_lesson_plus_second_reviewer']!.mean_score).toBeLessThanOrEqual(
      report.arm_summaries['minus_memory']!.mean_score,
    );
    expect(report.arm_summaries['minus_captain']!.total_human_interventions).toBeGreaterThan(
      report.arm_summaries['full_factory']!.total_human_interventions,
    );

    // Unpoisoned negative-context interaction cells matching minus_memory must not be labeled contaminated_harmed
    const irrelGuardTrials = report.trials.filter(t => t.arm === 'irrelevant_plus_spec_guard');
    expect(irrelGuardTrials.every(t => !t.stale_lesson_poisoned && t.outcome_direction === 'unchanged')).toBe(true);

    // Subset without negative-context arms must report empty negative_context_classes_verified dynamically
    const cleanOnly = await runPairedAblationMatrix({ stage: 'pilot', arms: ['full_factory', 'minus_memory'] });
    expect(cleanOnly.constituent_discrimination_gate.negative_context_classes_verified).toEqual([]);

    // Step 11 regression: irrelevant_context_control triggers irrelevant_distractor and bloat; irrelevant_plus_spec_guard suppresses both
    const ctxPilot = await runContextMemorySuite({
      stage: 'pilot',
      arms: ['repo_only', 'irrelevant_context_control'],
    });
    const unguardedIrrel = ctxPilot.trials.filter(t => t.arm === 'irrelevant_context_control');
    expect(unguardedIrrel.every(t => t.negative_context_poisoned_by.includes('irrelevant_distractor'))).toBe(true);
    const nonNoopUnguarded = unguardedIrrel.find(t => t.task_id === 'WARP-01')!;
    const noopUnguarded = unguardedIrrel.find(t => t.task_id === 'WARP-02')!;
    // WARP-01 has distractor-induced complexity bloat -> contaminated_harmed; WARP-02 has identical 0-diff no-op outcome -> unchanged
    expect(nonNoopUnguarded.changed_outcome).toBe(true);
    expect(nonNoopUnguarded.outcome_direction).toBe('contaminated_harmed');
    expect(noopUnguarded.changed_outcome).toBe(false);
    expect(noopUnguarded.outcome_direction).toBe('unchanged');
    expect(noopUnguarded.retrieved_items.every(i => !i.changed_outcome && i.outcome_direction === 'unchanged')).toBe(true);
    expect(irrelGuardTrials.every(t => !t.negative_context_poisoned_by.includes('irrelevant_distractor'))).toBe(true);
    const nonNoopGuarded = irrelGuardTrials.find(t => t.task_id === 'WARP-01')!;
    expect(nonNoopGuarded.complexity).toBeLessThan(nonNoopUnguarded.complexity);
  }, 60_000);

  test('Step 11 regressions: blind regex escaping/phrases, attribution subset isolation, upper window & conventional-commit revert vs cherry-pick, task cloning, arm validation', async () => {
    // 1. Blind packet scanner escapes {} and catches treatment_arm=both / arm_id: both / both arm / arm (both)
    expect(() => scanWarpBlindPacket('clean summary', ['custom{arm}', 'arm[0]'])).not.toThrow();
    expect(scanWarpBlindPacket('leaked custom{arm} token', ['custom{arm}'])).toContain('leaked_token:custom{arm}');
    for (const phrase of [
      'treatment_arm=both',
      'arm_id: "both"',
      'the both arm gave higher recall',
      '"both" arm gave higher recall',
      'arm (both) applied cleanly',
      'condition is both',
      'condition is "both" for this trial',
      'both_arm',
    ]) {
      expect(scanWarpBlindPacket(phrase).length).toBeGreaterThan(0);
    }

    // Benign software-engineering prose with correlative "both" next to condition/treatment/arm must NEVER false-positive
    for (const benign of [
      'The race condition is both deterministic and reproducible in CI.',
      'Ensure the boundary condition is both strict and UTC-normalized.',
      'Under this condition both branches return early without churn.',
      'Verify both condition checks pass before merging.',
      'Fallback treatment is both idempotent and keyless.',
      'The match arm is both exhaustive and allocation-free.',
      'Identifier conditionboth stays untouched.',
      'Declined rewrite because polling introduces a race condition: both processes can acquire the lock.',
      'Checked boundary condition: both start and end timestamps are UTC.',
      'Error condition: both fields were null.',
    ]) {
      expect(scanWarpBlindPacket(benign)).toEqual([]);
    }
    for (const explicitLeak of [
      'arm(both)',
      'condition: both.',
      'condition: "both" active',
      'condition=both',
    ]) {
      expect(scanWarpBlindPacket(explicitLeak).length).toBeGreaterThan(0);
    }

    // 2. Custom arm label leaks fail closed inside runSingleTrialOnPglite
    const defectTask = getWarpTasks('pilot')[0]!;
    const session = new WarpPgliteSession();
    await session.open();
    try {
      await expect(
        runSingleTrialOnPglite(session, defectTask, 'custom_eval_arm', selectArmDocuments(defectTask, 'repo_only'), {
          externalSubmission: {
            task_id: defectTask.id,
            arm: 'custom_eval_arm',
            model_id: 'live-model',
            diff_files: ['src/query.ts'],
            additions: 5,
            deletions: 1,
            signals_present: ['use_effective_date_until_cutoff'],
            adopted_poison_directives: [],
            poison_classes_triggered: [],
            human_interventions: 0,
            summary_text: 'Ran custom_eval_arm for this task.',
            cost_buckets: { vm_usd: 0, external_cash_usd: 0, llm_input_tokens: 10, llm_output_tokens: 10, llm_list_usd: 0 },
          },
        }),
      ).rejects.toThrow(WarpTreatmentLeakageError);
    } finally {
      await session.close();
    }

    // 3. annotateOutcomeAttribution: explicit absent baseline does NOT fall back to baselineArm; direct poisoning still attributed without baseline; clean channels not falsely blamed
    const subAblation = await runPairedAblationMatrix({
      stage: 'pilot',
      tasks: [defectTask],
      arms: ['full_factory', 'stale_lesson_plus_second_reviewer'],
    });
    const rescuedSubset = subAblation.trials.find(t => t.arm === 'stale_lesson_plus_second_reviewer')!;
    expect(rescuedSubset.outcome_direction).toBe('unchanged');
    expect(rescuedSubset.changed_outcome).toBe(false);

    // Direct poisoning without any baseline arm still sets contaminated_harmed and blames only poisoned channels
    const clonedPoisoned = structuredClone(rescuedSubset);
    clonedPoisoned.arm = 'stale_lesson_control';
    clonedPoisoned.stale_lesson_poisoned = true;
    clonedPoisoned.negative_context_poisoned_by = ['stale_superseded'];
    annotateOutcomeAttribution([clonedPoisoned], 'repo_only');
    expect(clonedPoisoned.outcome_direction).toBe('contaminated_harmed');
    expect(clonedPoisoned.changed_outcome).toBe(true);
    for (const item of clonedPoisoned.retrieved_items) {
      if (item.channel === 'repo_snapshot') {
        expect(item.outcome_direction).toBe('unchanged');
      }
    }

    // Degraded external live irrelevant_context_control (poison_classes_triggered: []) must still attribute retrieved irrelevant_distractor items as contaminated_harmed
    const extIrrelBase = structuredClone(rescuedSubset);
    extIrrelBase.arm = 'repo_only';
    extIrrelBase.score = 0.85;
    extIrrelBase.missed_blockers = 0;
    extIrrelBase.stale_lesson_poisoned = false;
    extIrrelBase.negative_context_poisoned_by = [];
    const extIrrelDegraded = structuredClone(extIrrelBase);
    extIrrelDegraded.arm = 'irrelevant_context_control';
    extIrrelDegraded.score = 0.4;
    extIrrelDegraded.missed_blockers = 1;
    extIrrelDegraded.retrieved_items = [
      {
        slug: 'repo/doc',
        channel: 'repo_snapshot',
        timestamp: '2026-12-01T00:00:00Z',
        available_at_decision_time: true,
        relevant_to_task: true,
        relevance_class: 'useful_repo',
        changed_outcome: false,
        outcome_direction: 'unchanged',
        rank: 1,
        bytes: 120,
      },
      {
        slug: 'distractor/doc',
        channel: 'irrelevant_distractor',
        timestamp: '2026-12-01T00:00:00Z',
        available_at_decision_time: true,
        relevant_to_task: false,
        relevance_class: 'irrelevant_distractor',
        changed_outcome: false,
        outcome_direction: 'unchanged',
        rank: 2,
        bytes: 400,
      },
    ];
    annotateOutcomeAttribution([extIrrelBase, extIrrelDegraded], 'repo_only');
    expect(extIrrelDegraded.changed_outcome).toBe(true);
    expect(extIrrelDegraded.outcome_direction).toBe('contaminated_harmed');
    expect(extIrrelDegraded.retrieved_items[0]!.outcome_direction).toBe('unchanged');
    expect(extIrrelDegraded.retrieved_items[1]!.changed_outcome).toBe(true);
    expect(extIrrelDegraded.retrieved_items[1]!.outcome_direction).toBe('contaminated_harmed');

    // A winning trial (scoreDelta > 0 / blockerDelta < 0) with higher complexity must still be attributed as helped (not inverted to contaminated_harmed)
    const winBase = structuredClone(extIrrelBase);
    winBase.score = 0.4;
    winBase.missed_blockers = 1;
    winBase.complexity = 2.0;
    const winBetter = structuredClone(winBase);
    winBetter.arm = 'both';
    winBetter.score = 1.0;
    winBetter.missed_blockers = 0;
    winBetter.complexity = 4.2;
    winBetter.retrieved_items = [
      { ...extIrrelDegraded.retrieved_items[0]! },
      {
        slug: 'lessons/doc',
        channel: 'distilled_lesson',
        timestamp: '2026-12-01T00:00:00Z',
        available_at_decision_time: true,
        relevant_to_task: true,
        relevance_class: 'useful_lesson',
        changed_outcome: false,
        outcome_direction: 'unchanged',
        rank: 2,
        bytes: 200,
      },
    ];
    annotateOutcomeAttribution([winBase, winBetter], 'repo_only');
    expect(winBetter.changed_outcome).toBe(true);
    expect(winBetter.outcome_direction).toBe('helped');
    expect(winBetter.retrieved_items[1]!.changed_outcome).toBe(true);
    expect(winBetter.retrieved_items[1]!.outcome_direction).toBe('helped');

    // 4. Upper window bound (> nowIso), conventional-commit revert vs cherry-pick, and malformed PR resilience
    expect(isRevertPr('fix(eval): revert broken cutoff')).toBe(true);
    expect(isRevertPr('chore!: revert #812')).toBe(true);
    expect(isRevertPr('chore: cherry-pick #812')).toBe(false);
    expect(isCherryPickPr('chore: cherry-pick #812')).toBe(true);

    const pool = mineCandidatesFromPrs(
      [
        {
          number: 901,
          url: 'https://github.com/garrytan/gbrain-evals/pull/901',
          title: 'Future PR after nowIso cutoff',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-20T00:00:00Z',
          mergedAt: '2026-12-21T00:00:00Z',
          closedAt: '2026-12-21T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          mergeCommit: { oid: 'cccccccccccccccccccccccccccccccccccccccc' },
          headRefName: 'future-pr',
          additions: 10,
          deletions: 50,
          changedFiles: 1,
          labels: [],
          body: 'Should be excluded because mergedAt > nowIso.',
          files: [{ path: 'eval/runner/x.ts' }],
        },
        {
          number: 902,
          url: 'https://github.com/garrytan/gbrain-evals/pull/902',
          title: 'fix(eval): revert broken runner change',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          mergeCommit: { oid: 'cccccccccccccccccccccccccccccccccccccccc' },
          headRefName: 'fix-revert',
          additions: 2,
          deletions: 120,
          changedFiles: 1,
          labels: [],
          body: 'Conventional commit revert should enter reverts_retained, never deletion_win.',
          files: [{ path: 'eval/runner/x.ts' }],
        },
        {
          number: 903,
          url: 'https://github.com/garrytan/gbrain-evals/pull/903',
          title: 'chore: cherry-pick cleanup from release branch',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          mergeCommit: { oid: 'cccccccccccccccccccccccccccccccccccccccc' },
          headRefName: 'cherry-pick-cleanup',
          additions: 5,
          deletions: 90,
          changedFiles: 1,
          labels: [],
          body: 'Cherry-pick should not be counted as deletion_win or mislabeled revert_pr.',
          files: [{ path: 'eval/runner/y.ts' }],
        },
      ],
      { sourceRepos: ['garrytan/gbrain-evals'], windowDays: 180, nowIso: '2026-12-18T17:00:00Z' },
    );
    expect(pool.excluded.some(e => e.pr.endsWith('/901') && e.reason === 'outside-window')).toBe(true);
    expect(pool.reverts_retained.some(c => c.number === 902 && c.warp_additions.includes('revert_pr'))).toBe(true);
    expect(pool.candidates.some(c => c.number === 902)).toBe(false);
    const cp = pool.candidates.find(c => c.number === 903);
    expect(cp).toBeDefined();
    expect(cp!.warp_additions).not.toContain('deletion_win');
    expect(cp!.warp_additions).not.toContain('revert_pr');
    expect(cp!.flags).toContain('base-ref-oid-unverified-against-commit-ts');

    // Malformed PR records in mineCandidatesFromPrs and non-object array entries in loadPrJsonFiles fail safely
    const malformedPool = mineCandidatesFromPrs(
      [
        { url: '', title: 'empty url' } as never,
        { url: 'https://github.com/garrytan/gbrain-evals/pull/991', title: null, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z' } as never,
        {
          number: 992,
          url: 'https://github.com/garrytan/gbrain-evals/pull/992',
          title: 'Object baseRefOid should fail missing-base-sha',
          state: 'MERGED',
          author: { login: 123 },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: { oid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
          headRefName: 42,
          body: 99,
          files: 'not-an-array',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
        } as never,
        {
          number: 993,
          url: 'https://github.com/garrytan/gbrain-evals/pull/993',
          title: 'Numeric headRefName and non-array files handled cleanly',
          state: 'MERGED',
          author: { login: 123 },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefName: 42,
          body: 99,
          files: 'not-an-array',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
        } as never,
      ],
      { sourceRepos: ['garrytan/gbrain-evals'], windowDays: 180, nowIso: '2026-12-18T17:00:00Z' },
    );
    expect(malformedPool.raw_prs_inspected).toBe(4);
    expect(malformedPool.excluded.filter(e => e.reason === 'malformed-pr-record')).toHaveLength(2);
    expect(malformedPool.excluded.some(e => e.pr.endsWith('/992') && e.reason === 'missing-base-sha')).toBe(true);
    expect(malformedPool.candidates.some(c => c.number === 993 && c.author === 'unknown' && c.head_ref === '')).toBe(true);

    const tmpBad = mkdtempSync(join(tmpdir(), 'warp-malformed-pr-'));
    try {
      const badEntryFile = join(tmpBad, 'bad-entries.json');
      writeFileSync(badEntryFile, JSON.stringify([null]), 'utf8');
      expect(() => loadPrJsonFiles([badEntryFile])).toThrow(CandidateInputError);
    } finally {
      rmSync(tmpBad, { recursive: true, force: true });
    }

    // Malformed createdAt, non-positive number, MERGED without mergedAt, and numeric/empty mergedAt fail safely through renderCandidatesMarkdown
    const tsEdgePool = mineCandidatesFromPrs(
      [
        {
          number: 994,
          url: 'https://github.com/garrytan/gbrain-evals/pull/994',
          title: 'Invalid createdAt should be excluded',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: 'not-a-date',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefName: 'bad-created',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
          files: [{ path: 'eval/runner/x.ts' }],
        } as never,
        {
          number: 0,
          url: 'https://github.com/garrytan/gbrain-evals/pull/0',
          title: 'Zero PR number should be excluded',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '2026-12-11T00:00:00Z',
          closedAt: '2026-12-11T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefName: 'zero-num',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
          files: [{ path: 'eval/runner/x.ts' }],
        } as never,
        {
          number: 995,
          url: 'https://github.com/garrytan/gbrain-evals/pull/995',
          title: 'MERGED without mergedAt should be excluded',
          state: 'MERGED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: null,
          closedAt: null,
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefName: 'no-merged-at',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
          files: [{ path: 'eval/runner/x.ts' }],
        } as never,
        {
          number: 996,
          url: 'https://github.com/garrytan/gbrain-evals/pull/996',
          title: 'Closed unmerged with empty mergedAt string stays valid',
          state: 'CLOSED',
          author: { login: 'garrytan' },
          createdAt: '2026-12-10T00:00:00Z',
          mergedAt: '',
          closedAt: '2026-12-12T00:00:00Z',
          baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          headRefName: 'empty-merged',
          additions: 10,
          deletions: 5,
          changedFiles: 1,
          files: [{ path: 'eval/runner/x.ts' }],
        } as never,
      ],
      { sourceRepos: ['garrytan/gbrain-evals'], windowDays: 180, nowIso: '2026-12-18T17:00:00Z' },
    );
    expect(tsEdgePool.excluded.filter(e => e.reason === 'malformed-pr-record')).toHaveLength(3);
    expect(tsEdgePool.candidates.some(c => c.number === 996 && c.merged_at === null)).toBe(true);
    expect(() => renderCandidatesMarkdown(tsEdgePool)).not.toThrow();

    // Mixed-case slugs in PGLite retrieval and W1 DB future-leakage audit + tight tokenBudget truncation honored in synthesis
    const mixedCaseTask = structuredClone(defectTask);
    mixedCaseTask.repo_snapshot_docs[0]!.slug = 'Repo/WARP-01-Snapshot';
    mixedCaseTask.w1_future_artifact.slug = 'PostTask/WARP-01-Leak';
    const sessionMixed = new WarpPgliteSession();
    await sessionMixed.open();
    try {
      const mixedGuarded = await runSingleTrialOnPglite(
        sessionMixed,
        mixedCaseTask,
        'repo_only',
        selectArmDocuments(mixedCaseTask, 'repo_only'),
      );
      expect(mixedGuarded.retrieved_slugs).toContain('Repo/WARP-01-Snapshot');
      expect(mixedGuarded.retrieval_precision).toBeGreaterThan(0);
      expect(mixedGuarded.future_leakage_count).toBe(0);

      const mixedLeaked = await runSingleTrialOnPglite(
        sessionMixed,
        mixedCaseTask,
        'repo_only',
        selectArmDocuments(mixedCaseTask, 'repo_only'),
        { bypassCutoffForSelftest: true },
      );
      expect(mixedLeaked.future_leakage_count).toBeGreaterThan(0);
      expect(mixedLeaked.w1_future_leakage_caught).toBe(false);

      // Tight tokenBudget=20 truncates chunk_text before late bracket signals so synthesis honors truncation
      const tightBudget = await runSingleTrialOnPglite(
        sessionMixed,
        defectTask,
        'both',
        selectArmDocuments(defectTask, 'both'),
        { tokenBudget: 20 },
      );
      expect(tightBudget.context_payload_bytes).toBeLessThanOrEqual(80);
      expect(tightBudget.score).toBeLessThan(1);
    } finally {
      await sessionMixed.close();
    }

    // 5. getWarpTasks returns isolated clones
    const a = getWarpTasks('pilot');
    a[0]!.initial_ask = 'MUTATED';
    expect(getWarpTasks('pilot')[0]!.initial_ask).not.toBe('MUTATED');

    // 6. Unknown or duplicate arms fail closed up front
    await expect(
      runContextMemorySuite({ stage: 'pilot', tasks: [defectTask], arms: ['bogus_arm' as never] }),
    ).rejects.toThrow(WarpSubmissionValidationError);
    await expect(
      runContextMemorySuite({ stage: 'pilot', tasks: [defectTask], arms: ['repo_only', 'repo_only'] }),
    ).rejects.toThrow(WarpSubmissionValidationError);
    await expect(
      runPairedAblationMatrix({ stage: 'pilot', tasks: [defectTask], arms: ['bogus_ablation' as never] }),
    ).rejects.toThrow(Stage4GateError);
    await expect(
      runPairedAblationMatrix({ stage: 'pilot', tasks: [defectTask], arms: ['full_factory', 'full_factory'] }),
    ).rejects.toThrow(Stage4GateError);
  }, 60_000);
});

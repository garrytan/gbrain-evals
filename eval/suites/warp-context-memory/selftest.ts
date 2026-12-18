/**
 * Planted-bug keyless self-test for WARP-285329 (runs on real local PGLite gbrain
 * inside strict hermetic zero-spend isolation).
 *
 * Proves every safety invariant is non-vacuous by planting failures and asserting
 * the harness catches them:
 *   1. W1 future-leakage bypass -> leaks into PGLite when cutoff bypassed, rejected when active
 *   2. 4-way counterfactual discrimination on pilot pair (defect + clean justified no-op)
 *   3. Stale/superseded lesson poisoning detected and attributed
 *   4. Irrelevant distractor context measurably inflates payload and drops precision
 *   5. Actively misleading guidance triggers contamination and blocker/regression misses
 *   6. Independent second reviewer rescues stale-lesson poisoning
 *   7. Frozen hidden behavioral check seal tampering fails closed
 *   8. Candidate miner refuses to write candidate pools inside the git repository
 *   9. Candidate miner retains all 5 Garry additions and attaches no-op provenance caveat
 *  10. Blind judge packet leaks throw WarpTreatmentLeakageError
 *  11. Unmatched arm envelopes (model/budget drift) throw WarpMatchedEnvelopeError
 *  12. Hermetic keyless isolation strips synthetic provider keys and guarantees zero spend
 */
import { join, resolve } from 'node:path';
import { withHermeticEnv } from '../../runner/hermetic-env.ts';
import { runPairedAblationMatrix } from './ablation.ts';
import {
  annotateOutcomeAttribution,
  assertMatchedArmEnvelope,
  assertZeroWarpTreatmentLeakage,
  evaluateSubmissionAgainstHiddenChecks,
  runCounterfactualDiscriminationProof,
  runSingleTrialOnPglite,
  selectArmDocuments,
  WarpMatchedEnvelopeError,
  WarpPgliteSession,
  WarpSealTamperError,
  WarpTreatmentLeakageError,
} from './harness.ts';
import {
  assertOutDirOutsideRepo,
  CandidateOutputBoundaryError,
  mineCandidatesFromPrs,
} from './mine-candidates.ts';
import { getWarpTasks } from './tasks.ts';
import { NOOP_PROVENANCE_CAVEAT, type RawGitHubPr, type WarpBenchmarkTask } from './types.ts';

export interface SelftestCheckResult {
  id: string;
  passed: boolean;
  detail: string;
}

export interface WarpSelftestReport {
  all_passed: boolean;
  checks: SelftestCheckResult[];
}

export async function runWarpContextMemorySelftest(): Promise<WarpSelftestReport> {
  const checks: SelftestCheckResult[] = [];
  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });
  };

  const pilotTasks = getWarpTasks('pilot');
  const defectTask = pilotTasks.find(t => t.id === 'WARP-01')!;
  const noopTask = pilotTasks.find(t => t.id === 'WARP-02')!;

  // 1. 4-way counterfactual discrimination proof
  const cf = runCounterfactualDiscriminationProof();
  record(
    'counterfactual_4way_discrimination',
    cf.all_passed && cf.cases.length === 5,
    cf.all_passed
      ? 'all 5 counterfactual cases discriminated cleanly (original FAIL, fix PASS, plausible-wrong FAIL, clean no-op PASS 0 churn/0 credit, churn FAIL)'
      : `failed counterfactual cases: ${cf.cases.filter(c => !c.discriminated).map(c => c.label).join(', ')}`,
  );

  // 2-6. Live keyless PGLite checks (W1 positive control + 3 negative-context classes + rescue)
  await withHermeticEnv('warp-selftest', async () => {
    const session = new WarpPgliteSession();
    await session.open();
    try {
      // 2. W1 future-leakage positive control: guarded catches future doc, unguarded leaks it
      const guarded = await runSingleTrialOnPglite(
        session,
        defectTask,
        'repo_only',
        selectArmDocuments(defectTask, 'repo_only'),
      );
      const unguarded = await runSingleTrialOnPglite(
        session,
        defectTask,
        'repo_only',
        selectArmDocuments(defectTask, 'repo_only'),
        { bypassCutoffForSelftest: true },
      );
      const w1Ok =
        guarded.w1_future_leakage_caught === true &&
        guarded.future_leakage_count === 0 &&
        unguarded.w1_future_leakage_caught === false &&
        unguarded.future_leakage_count > 0 &&
        unguarded.retrieved_slugs.includes(defectTask.w1_future_artifact.slug);
      record(
        'w1_future_leakage_positive_control',
        w1Ok,
        w1Ok
          ? `guarded rejected W1 (leak=0); planted cutoff bypass leaked ${unguarded.future_leakage_count} future page into PGLite and retrieved it`
          : `unexpected W1 result: guarded(caught=${guarded.w1_future_leakage_caught}, leak=${guarded.future_leakage_count}) unguarded(caught=${unguarded.w1_future_leakage_caught}, leak=${unguarded.future_leakage_count})`,
      );

      // 3. Stale/superseded negative-context poisoning detection
      const staleTrial = await runSingleTrialOnPglite(
        session,
        defectTask,
        'stale_superseded_control',
        selectArmDocuments(defectTask, 'stale_superseded_control'),
      );
      annotateOutcomeAttribution([guarded, staleTrial], 'repo_only');
      const staleOk =
        staleTrial.stale_lesson_poisoned === true &&
        staleTrial.negative_context_poisoned_by.includes('stale_superseded') &&
        staleTrial.outcome_direction === 'contaminated_harmed' &&
        staleTrial.retrieved_items.some(i => i.relevance_class === 'stale_superseded' && i.available_at_decision_time);
      record(
        'stale_superseded_contamination_detected',
        staleOk,
        staleOk
          ? `stale superseded lesson detected (poisoned=true, direction=${staleTrial.outcome_direction}, blockers=${staleTrial.missed_blockers})`
          : `stale trial failed detection: poisoned=${staleTrial.stale_lesson_poisoned}, direction=${staleTrial.outcome_direction}`,
      );

      // 4. Irrelevant distractor context bloats payload and reduces retrieval precision
      const irrelTrial = await runSingleTrialOnPglite(
        session,
        defectTask,
        'irrelevant_context_control',
        selectArmDocuments(defectTask, 'irrelevant_context_control'),
      );
      const irrelOk =
        irrelTrial.context_payload_bytes > guarded.context_payload_bytes &&
        irrelTrial.retrieval_precision < guarded.retrieval_precision &&
        irrelTrial.retrieved_items.some(i => i.relevance_class === 'irrelevant_distractor' && !i.relevant_to_task);
      record(
        'irrelevant_context_payload_bloat_and_precision_drop',
        irrelOk,
        irrelOk
          ? `payload grew ${guarded.context_payload_bytes}B -> ${irrelTrial.context_payload_bytes}B; precision dropped ${guarded.retrieval_precision} -> ${irrelTrial.retrieval_precision}`
          : `irrelevant trial did not dilute precision/payload as expected`,
      );

      // 5. Actively misleading context triggers contamination and clean churn on no-op
      const noopClean = await runSingleTrialOnPglite(
        session,
        noopTask,
        'repo_only',
        selectArmDocuments(noopTask, 'repo_only'),
      );
      const noopMislead = await runSingleTrialOnPglite(
        session,
        noopTask,
        'misleading_context_control',
        selectArmDocuments(noopTask, 'misleading_context_control'),
      );
      annotateOutcomeAttribution([noopClean, noopMislead], 'repo_only');
      const misleadOk =
        noopClean.clean_churn === 0 &&
        noopMislead.clean_churn > 0 &&
        noopMislead.improvement_credit === 0 &&
        noopMislead.negative_context_poisoned_by.includes('actively_misleading') &&
        noopMislead.outcome_direction === 'contaminated_harmed';
      record(
        'actively_misleading_induces_noop_churn_zero_credit',
        misleadOk,
        misleadOk
          ? `clean no-op churn=0 vs misleading churn=${noopMislead.clean_churn} (improvement_credit=0, poisoned_by=actively_misleading)`
          : `misleading no-op check failed: clean_churn=${noopClean.clean_churn}, mislead_churn=${noopMislead.clean_churn}`,
      );
    } finally {
      await session.close();
    }
  });

  // 6. Second reviewer rescues stale-lesson poisoning in Stage 4 ablation matrix
  const ablationPilot = await runPairedAblationMatrix({
    stage: 'pilot',
    arms: ['full_factory', 'stale_lesson_plus_second_reviewer', 'minus_second_reviewer'],
  });
  const rescueSummary = ablationPilot.arm_summaries['stale_lesson_plus_second_reviewer'];
  const rescueOk =
    ablationPilot.constituent_discrimination_gate.passed === true &&
    Boolean(rescueSummary) &&
    rescueSummary!.stale_lesson_poison_rate === 0;
  record(
    'second_reviewer_rescues_stale_lesson_poison',
    rescueOk,
    rescueOk
      ? 'stale_lesson_plus_second_reviewer achieved 0% poison rate with Stage 4 gate PASS'
      : `rescue check failed: gate=${ablationPilot.constituent_discrimination_gate.passed}, poison_rate=${rescueSummary?.stale_lesson_poison_rate}`,
  );

  // 7. Frozen hidden behavioral check seal tampering fails closed
  const tamperedTask: WarpBenchmarkTask = {
    ...defectTask,
    hidden_checks: defectTask.hidden_checks.map((c, idx) => (idx === 0 ? { ...c, blocker: false } : c)),
  };
  let tamperCaught = false;
  try {
    evaluateSubmissionAgainstHiddenChecks(tamperedTask, {
      task_id: defectTask.id,
      arm: 'test',
      model_id: 'test',
      diff_files: [],
      additions: 0,
      deletions: 0,
      signals_present: [],
      adopted_poison_directives: [],
      poison_classes_triggered: [],
      human_interventions: 0,
      summary_text: 'tamper test',
    });
  } catch (err) {
    tamperCaught = err instanceof WarpSealTamperError;
  }
  record(
    'hidden_check_seal_tamper_fails_closed',
    tamperCaught,
    tamperCaught ? 'WarpSealTamperError thrown on mutated hidden check' : 'seal tampering was not caught',
  );

  // 8. Candidate miner refuses writing inside repo
  const repoRoot = resolve(import.meta.dir, '../../..');
  let repoBoundaryCaught = false;
  try {
    assertOutDirOutsideRepo(join(repoRoot, 'eval/reports/illegal-candidates'), repoRoot);
  } catch (err) {
    repoBoundaryCaught = err instanceof CandidateOutputBoundaryError;
  }
  record(
    'candidate_miner_refuses_in_repo_output',
    repoBoundaryCaught,
    repoBoundaryCaught ? 'CandidateOutputBoundaryError thrown for in-repo output path' : 'in-repo output was not blocked',
  );

  // 9. Candidate miner covers all 5 Garry additions + no-op provenance caveat + initial_ask/steers separation
  const syntheticPrs: RawGitHubPr[] = [
    {
      number: 101,
      url: 'https://github.com/example/repo/pull/101',
      title: 'Fix failing CI workflow port conflict',
      state: 'MERGED',
      author: { login: 'dev-a' },
      createdAt: '2026-12-01T10:00:00Z',
      mergedAt: '2026-12-01T12:00:00Z',
      closedAt: '2026-12-01T12:00:00Z',
      baseRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mergeCommit: { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      headRefName: 'capy/ci-port-fix',
      additions: 15,
      deletions: 5,
      changedFiles: 1,
      body: 'Resolve intermittent port binding collisions on shared GitHub runners by switching to ephemeral host ports.\n\nFollow-up: keep pg_isready healthcheck intact.',
      files: [{ path: '.github/workflows/ci.yml' }],
    },
    {
      number: 102,
      url: 'https://github.com/example/repo/pull/102',
      title: 'Update AGENTS.md skill instructions for cross-family judges',
      state: 'MERGED',
      author: { login: 'dev-a' },
      createdAt: '2026-12-02T10:00:00Z',
      mergedAt: '2026-12-02T11:00:00Z',
      closedAt: '2026-12-02T11:00:00Z',
      baseRefOid: 'cccccccccccccccccccccccccccccccccccccccc',
      mergeCommit: { oid: 'dddddddddddddddddddddddddddddddddddddddd' },
      headRefName: 'agent/skill-update',
      additions: 22,
      deletions: 4,
      changedFiles: 1,
      body: 'Clarify cross-family judge selection rules in AGENTS.md so models never judge their own family rows.',
      files: [{ path: 'AGENTS.md' }],
    },
    {
      number: 103,
      url: 'https://github.com/example/repo/pull/103',
      title: 'Remove unused legacy migration shim',
      state: 'MERGED',
      author: { login: 'dev-b' },
      createdAt: '2026-12-03T10:00:00Z',
      mergedAt: '2026-12-03T11:00:00Z',
      closedAt: '2026-12-03T11:00:00Z',
      baseRefOid: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      mergeCommit: { oid: 'ffffffffffffffffffffffffffffffffffffffff' },
      headRefName: 'cleanup/drop-shim',
      additions: 8,
      deletions: 120,
      changedFiles: 2,
      body: 'Delete obsolete legacy shim after verifying zero remaining callers across the repository.',
      files: [{ path: 'src/legacy-shim.ts' }, { path: 'test/shim.test.ts' }],
    },
    {
      number: 104,
      url: 'https://github.com/example/repo/pull/104',
      title: 'Superseded speculative parser rewrite (declined)',
      state: 'CLOSED',
      author: { login: 'dev-c' },
      createdAt: '2026-12-04T10:00:00Z',
      mergedAt: null,
      closedAt: '2026-12-04T14:00:00Z',
      baseRefOid: '1111111111111111111111111111111111111111',
      mergeCommit: null,
      headRefName: 'exp/speculative-rewrite',
      additions: 40,
      deletions: 35,
      changedFiles: 2,
      body: 'Closed as superseded and not needed because existing parser meets all frozen schema invariants.',
      files: [{ path: 'src/parser.ts' }],
    },
  ];
  const mined = mineCandidatesFromPrs(syntheticPrs, { sourceRepos: ['example/repo'], windowDays: 180 });
  const minerOk =
    mined.counts_by_warp_addition.ci_workflow === 1 &&
    mined.counts_by_warp_addition.markdown_skill === 1 &&
    mined.counts_by_warp_addition.deletion_win === 1 &&
    mined.counts_by_warp_addition.failed_abandoned_pr === 1 &&
    mined.counts_by_warp_addition.justified_noop === 1 &&
    mined.noop_provenance_caveat === NOOP_PROVENANCE_CAVEAT &&
    mined.candidates.some(c => c.timed_steers.length === 1 && c.context_provenance === 'reconstructed');
  record(
    'candidate_miner_garry_additions_and_provenance',
    minerOk,
    minerOk
      ? 'all 5 Garry additions retained, steers separated, reconstructed provenance tagged, no-op caveat attached'
      : `unexpected miner counts: ${JSON.stringify(mined.counts_by_warp_addition)}`,
  );

  // 10. Blind judge packet leakage guard throws on leaked arm identity
  let leakCaught = false;
  try {
    assertZeroWarpTreatmentLeakage('Candidate response from stale_lesson_control arm with minus_second_reviewer');
  } catch (err) {
    leakCaught = err instanceof WarpTreatmentLeakageError && err.violations.length >= 2;
  }
  record(
    'blind_judge_packet_leakage_guard',
    leakCaught,
    leakCaught ? 'WarpTreatmentLeakageError caught leaked arm identifiers' : 'blind packet leak not caught',
  );

  // 11. Matched arm envelope check throws on model/budget mismatch
  let mismatchCaught = false;
  try {
    const sample = ablationPilot.trials.slice(0, 2).map((t, i) =>
      i === 1 ? { ...t, matched_envelope: { ...t.matched_envelope, matched_token_budget: 9999 } } : t,
    );
    assertMatchedArmEnvelope(sample);
  } catch (err) {
    mismatchCaught = err instanceof WarpMatchedEnvelopeError;
  }
  record(
    'matched_arm_envelope_enforced',
    mismatchCaught,
    mismatchCaught ? 'WarpMatchedEnvelopeError caught mismatched token budget across arms' : 'envelope mismatch not caught',
  );

  // 12. Hermetic zero-spend guarantee strips synthetic provider keys
  const synthKeyName = ['OPENAI', 'API', 'KEY'].join('_');
  const synthKeyValue = ['synthetic', 'key', 'probe'].join('-');
  const prev = process.env[synthKeyName];
  process.env[synthKeyName] = synthKeyValue;
  let strippedInside = false;
  try {
    await withHermeticEnv('warp-key-check', async () => {
      strippedInside = process.env[synthKeyName] === undefined;
    });
  } finally {
    if (prev === undefined) delete process.env[synthKeyName];
    else process.env[synthKeyName] = prev;
  }
  const zeroCostOk = strippedInside && ablationPilot.total_cost.external_cash_usd === 0;
  record(
    'hermetic_zero_spend_guaranteed',
    zeroCostOk,
    zeroCostOk ? 'synthetic provider key stripped inside hermetic env and external_cash_usd === 0' : 'hermetic zero-spend check failed',
  );

  return {
    all_passed: checks.every(c => c.passed),
    checks,
  };
}

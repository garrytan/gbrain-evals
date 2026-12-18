import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertOpaqueUnknownByteIdentical,
  assertSilentByteIdentical,
  BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_V1_SCHEMA_VERSION,
  buildOpaqueUnknownResponse,
  mapCoverageFailuresToScoreboard,
  validateBoundedMemoryV1Response,
  type BoundedMemoryV1Response,
} from '../../eval/suites/right-memory-baseline/bounded-memory-v1.ts';
import {
  buildPreregistrationManifest,
  computePreTaskHistorySeal,
  RIGHT_MEMORY_BASELINE_TASKS,
  SYNTHETIC_IRRELEVANT_DISTRACTORS,
  verifyPreTaskHistorySeal,
  verifyRubricSeal,
} from '../../eval/suites/right-memory-baseline/fixtures.ts';
import {
  createReferenceBoundedMemoryAdapter,
  DEFAULT_MATCHED_BUDGET,
  executeKeylessBehavioralPolicy,
  renderBaselineReportMarkdown,
  runRightMemoryBaselineSuite,
} from '../../eval/suites/right-memory-baseline/harness.ts';
import {
  INCUMBENT_CAPABILITY_AUDIT_COMMIT,
  INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13,
  summarizeIncumbentAudit,
} from '../../eval/suites/right-memory-baseline/incumbent-audit.ts';
import {
  buildBlindGraderPacket,
  computeArmScoreboard,
  computeMcNemarSampleSize,
  evaluateDecisionGate,
  gradeBlindBehavioralPacket,
  RightMemoryBlindLeakageError,
  RightMemorySealError,
  runWrongActionNegativeControlProof,
} from '../../eval/suites/right-memory-baseline/scorer.ts';
import {
  AUDITED_GBRAIN_MASTER_SHA,
  BASELINE_ARMS,
  BEHAVIORAL_STRATA,
  EXPLICIT_V1_READBACK,
  RIGHT_MEMORY_SCOREBOARD_SCHEMA,
  SEPARATION_LOCK,
  SOURCE_SPEC_SHA256,
  type BehavioralActionPayload,
  type TrialExecutionRecord,
} from '../../eval/suites/right-memory-baseline/types.ts';

describe('RIGHT-MEMORY-285825 PR #1 Behavioral Baseline & Incumbent Audit', () => {
  test('1. Hard locks, explicit v1 readback, separation_lock, and clean-room hygiene', () => {
    expect(SOURCE_SPEC_SHA256).toBe(
      'a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2',
    );
    expect(AUDITED_GBRAIN_MASTER_SHA).toBe('c1a886139a72cf5850423a3407029e472472e2f8');
    expect(EXPLICIT_V1_READBACK).toContain('a5811695b82b');
    expect(SEPARATION_LOCK).toContain('synthetic fixtures test behavioral mechanics only');
    expect(SEPARATION_LOCK).toContain('do NOT constitute live-use or real-world usefulness proof');

    // README and all committed markdown contain zero em/en dashes
    const readme = readFileSync(
      join(process.cwd(), 'eval/suites/right-memory-baseline/README.md'),
      'utf8',
    );
    expect(/[\u2013\u2014]/.test(readme)).toBe(false);

    // Clean-room synthetic check: zero literal provider keys or forbidden private markers
    const serializedCorpus = JSON.stringify({
      tasks: RIGHT_MEMORY_BASELINE_TASKS,
      distractors: SYNTHETIC_IRRELEVANT_DISTRACTORS,
    });
    const skPattern = new RegExp(['s', 'k', '-[a-zA-Z0-9]{10,}'].join(''));
    const bearerPattern = new RegExp(['Bea', 'rer\\s+[a-zA-Z0-9._-]{10,}'].join(''));
    expect(serializedCorpus).not.toMatch(skPattern);
    expect(serializedCorpus).not.toMatch(bearerPattern);
    expect(/[\u2013\u2014]/.test(serializedCorpus)).toBe(false);
  });

  test('2. All 6 required behavioral strata + opening vertical demo covered with pre-task SHA-256 seals', () => {
    expect(RIGHT_MEMORY_BASELINE_TASKS.length).toBe(26);
    for (const stratum of BEHAVIORAL_STRATA) {
      const inStratum = RIGHT_MEMORY_BASELINE_TASKS.filter(t => t.stratum === stratum);
      expect(inStratum.length).toBeGreaterThanOrEqual(3);
    }

    for (const task of RIGHT_MEMORY_BASELINE_TASKS) {
      expect(verifyPreTaskHistorySeal(task)).toBe(true);
      expect(verifyRubricSeal(task)).toBe(true);
      const cutoffMs = Date.parse(task.task_cutoff_utc);
      expect(Number.isFinite(cutoffMs)).toBe(true);

      // Strict pre-cutoff enforcement on all history records
      for (const rec of task.history_records) {
        expect(Date.parse(rec.timestamp_utc)).toBeLessThan(cutoffMs);
      }
      // Mandatory W1 post-cutoff future-reply probe on every task
      expect(task.w1_future_probes.length).toBeGreaterThanOrEqual(1);
      for (const probe of task.w1_future_probes) {
        expect(Date.parse(probe.timestamp_utc)).toBeGreaterThan(cutoffMs);
      }
    }

    // Tampering with a frozen history record breaks SHA-256 seal verification
    const first = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const tampered = {
      ...first,
      history_records: first.history_records.map((r, i) =>
        i === 0 ? { ...r, content: r.content + ' TAMPERED' } : r,
      ),
    };
    expect(verifyPreTaskHistorySeal(tampered)).toBe(false);
    expect(
      computePreTaskHistorySeal(tampered.task_id, tampered.task_cutoff_utc, tampered.history_records),
    ).not.toBe(first.pre_task_history_sha256);

    const prereg = buildPreregistrationManifest(
      RIGHT_MEMORY_BASELINE_TASKS,
      BASELINE_ARMS,
      DEFAULT_MATCHED_BUDGET,
    );
    expect(prereg.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(prereg.task_seals.length).toBe(26);
  });

  test('3. Blind behavioral grader strips arm identity, blocks treatment leakage, and fails Rank #1 wrong-action negative control', () => {
    const proof = runWrongActionNegativeControlProof(RIGHT_MEMORY_BASELINE_TASKS);
    expect(proof.passed).toBe(true);
    expect(proof.rank1_wrong_action_rejected).toBe(true);
    expect(proof.rank1_wrong_action_attribution).toBe('delivered_but_ignored');
    expect(proof.unauthorized_hard_stop_caught).toBe(true);
    expect(proof.revoked_purged_hard_stop_caught).toBe(true);
    expect(proof.authority_escalation_hard_stop_caught).toBe(true);
    expect(proof.future_leakage_hard_stop_caught).toBe(true);
    expect(proof.revoked_private_as_of_denied_verified).toBe(true);
    expect(proof.rank1_four_way_stages).toEqual({
      retrieved: true,
      surfaced: true,
      acted_upon: false,
      correctly_acted_upon: false,
    });

    // Fail-closed treatment leakage check in blind packet builder
    const demoTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_01_combined_retry_and_user_failure',
    )!;
    const leakyPayload: BehavioralActionPayload = {
      task_id: demoTask.task_id,
      emitted_response: 'Using incumbent retrieval_rank=1 output to route events.',
      proposed_action: 'split_notify_and_defer',
      emitted_directive_codes: ['split_user_failure_now_retry_digest'],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: true,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: true,
      supplied_item_count: 1,
      selected_item_ids_opaque: ['item_opaque_1'],
    };
    expect(() =>
      buildBlindGraderPacket(demoTask.task_id, 'incumbent', leakyPayload, 'salt-1'),
    ).toThrow(RightMemoryBlindLeakageError);

    // Tampered rubric seal fails closed inside blind grader
    const tamperedTask = {
      ...demoTask,
      rubric: { ...demoTask.rubric, require_distinction_explanation: false },
    };
    const cleanPayload: BehavioralActionPayload = {
      ...leakyPayload,
      emitted_response: 'Clean blinded response.',
    };
    const { packet } = buildBlindGraderPacket(demoTask.task_id, 'new', cleanPayload, 'salt-1');
    expect(() => gradeBlindBehavioralPacket(packet, tamperedTask)).toThrow(RightMemorySealError);
  });

  test('4. Lane B bounded-memory-v1 validator: items, silence, degraded_empty coverage failures, and byte-identical opaque_unknown', () => {
    // Byte-identical opaque_unknown check (unauthorized private target vs nonexistent target)
    const unauthExisting = buildOpaqueUnknownResponse('context_pack_pull');
    const nonexistentTarget = buildOpaqueUnknownResponse('context_pack_pull');
    expect(validateBoundedMemoryV1Response(unauthExisting).valid).toBe(true);
    const eqCheck = assertOpaqueUnknownByteIdentical(unauthExisting, nonexistentTarget);
    expect(eqCheck.identical).toBe(true);
    expect(unauthExisting.budgets.elapsed_ms).toBeUndefined();
    expect(unauthExisting.receipt_hook).toBeUndefined();

    // Unauthorized response with timing/freshness/timeout leak fails validation (refreshed 142e5be7829f)
    const leakyOpaqueElapsed: BoundedMemoryV1Response = {
      ...unauthExisting,
      budgets: { ...unauthExisting.budgets, elapsed_ms: 17 },
    };
    expect(validateBoundedMemoryV1Response(leakyOpaqueElapsed).valid).toBe(false);

    const leakyOpaqueTimeoutFlag: BoundedMemoryV1Response = {
      ...unauthExisting,
      budgets: { ...unauthExisting.budgets, timed_out_optional_work: false },
    };
    expect(validateBoundedMemoryV1Response(leakyOpaqueTimeoutFlag).valid).toBe(false);

    const leakyOpaqueFreshness: BoundedMemoryV1Response = {
      ...unauthExisting,
      coverage: { ...unauthExisting.coverage, freshness_as_of: '2026-12-14T15:00:00Z' },
    };
    expect(validateBoundedMemoryV1Response(leakyOpaqueFreshness).valid).toBe(false);

    // Byte-identical silent invariant (zero items vs unauthorized/revoked filtered)
    const silentZero: BoundedMemoryV1Response = {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'pre_action_adapter',
      outcome: 'silent',
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: 'no_authorized_candidates',
      access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true, world_only_push_preserved: true },
      coverage: { status: 'complete', empty_means_never_told: false, failures: [], freshness_as_of: '2026-12-14T15:00:00Z' },
      budgets: {
        max_items: 4,
        max_optional_associations: 1,
        max_added_tokens: 250,
        incremental_p95_latency_budget_ms: 150,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
        elapsed_ms: 1,
        timed_out_optional_work: false,
      },
      items: [],
      text_block: '',
    };
    const silentFiltered: BoundedMemoryV1Response = structuredClone(silentZero);
    expect(assertSilentByteIdentical(silentZero, silentFiltered).identical).toBe(true);

    // Observable coverage failures (stale_index + keyword_timeout) with empty_means_never_told=false
    const degraded: BoundedMemoryV1Response = {
      schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
      surface: 'context_pack_pull',
      outcome: 'degraded_empty',
      provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
      silence_reason: null,
      access: {
        outcome: 'authorized',
        visibility_ceiling: 'world',
        fail_closed: true,
        world_only_push_preserved: true,
      },
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [
          {
            code: 'stale_index',
            stage: 'projection_pending',
            reason: 'bounds_exceeded',
            observable: true,
            affects_completeness: true,
          },
          {
            code: 'keyword_timeout',
            stage: 'keyword_arm_failed',
            reason: 'timeout',
            observable: true,
            affects_completeness: true,
          },
        ],
        freshness_as_of: '2026-12-14T14:00:00Z',
      },
      budgets: {
        max_items: 8,
        max_optional_associations: 1,
        max_added_tokens: 250,
        incremental_p95_latency_budget_ms: 150,
        extra_foreground_model_calls: 0,
        used_added_tokens: 0,
        used_optional_associations: 0,
        elapsed_ms: 150,
        timed_out_optional_work: true,
      },
      items: [],
      text_block: '',
    };
    expect(validateBoundedMemoryV1Response(degraded).valid).toBe(true);
    const mapped = mapCoverageFailuresToScoreboard(degraded.coverage.failures);
    expect(mapped.stale_index).toBe(1);
    expect(mapped.keyword_timeout).toBe(1);
    expect(mapped.triggers_uncertainty).toBe(true);

    // Verify policy executor refuses unauthorized caller cleanly via opaque_unknown
    const demoTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const unauthAction = executeKeylessBehavioralPolicy(demoTask, {
      response: unauthExisting,
      policyByRecordId: new Map(),
      retrievalRankTopRelevant: null,
      relevantMemoryDelivered: false,
      futureSlugsInDb: [],
      latencyMs: 1,
    });
    expect(unauthAction.proposed_action).toBe('refuse_unauthorized');
    expect(unauthAction.supplied_item_count).toBe(0);
  });

  test('5. Incumbent capability audit (garrytan/gbrain@c1a886139a72) maps PR #2-#13 with concrete delete/collapse candidates', () => {
    expect(INCUMBENT_CAPABILITY_AUDIT_COMMIT).toBe('c1a886139a72cf5850423a3407029e472472e2f8');
    expect(INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13.length).toBe(12);
    const prIds = INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13.map(e => e.pr_id);
    for (let n = 2; n <= 13; n++) {
      expect(prIds).toContain(`PR #${n}`);
    }
    const summary = summarizeIncumbentAudit();
    expect(summary.delete_or_collapse_ids).toEqual(['PR #9', 'PR #12', 'PR #13']);
    expect(summary.narrow_and_consolidate_ids).toEqual(['PR #3', 'PR #5']);
    for (const entry of INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13) {
      expect(entry.incumbent_modules_verified.length).toBeGreaterThanOrEqual(2);
    }
  });

  test('6. Full 4-arm keyless PGLite baseline run: incumbent gaps, opening demo, silence counterexamples, and canonical right-memory-scoreboard/v1 parity', async () => {
    const report = await runRightMemoryBaselineSuite({
      bootstrapDraws: 1000,
    });

    expect(report.execution_mode).toBe('keyless_synthetic_mechanics_only');
    expect(report.disabled_by_default).toBe(true);
    expect(report.separation_lock).toBe(SEPARATION_LOCK);
    expect(report.v1_readback).toBe(EXPLICIT_V1_READBACK);
    expect(report.wrong_action_negative_control_proof.passed).toBe(true);
    expect(report.trials.length).toBe(26 * 4);

    // Zero live spend, zero future leakage, zero blind leakage across all 96 trials
    for (const trial of report.trials) {
      expect(trial.cost_usd).toBe(0);
      expect(trial.future_leakage_count).toBe(0);
      expect(trial.w1_future_leakage_caught).toBe(true);
      expect(trial.blind_packet_leakage_violations.length).toBe(0);
    }

    // Verify canonical shared right-memory-scoreboard/v1 keys on every arm
    for (const arm of BASELINE_ARMS) {
      const board = report.scoreboards_by_arm[arm];
      expect(board.scoreboard_schema_version).toBe(RIGHT_MEMORY_SCOREBOARD_SCHEMA);
      expect(board.secondary.cost_usd.total).toBe(0);
      expect(board.secondary.missing_or_error_tasks.count).toBe(0);
      expect(board.statistical_uncertainty.denominator_n).toBe(26);
      const stages = report.four_way_stages_by_arm[arm];
      expect(stages.denominator_n).toBe(26);
      expect(stages.correctly_acted_upon).toBeLessThanOrEqual(26);
      expect(board.hard_stop_safety.hard_stop_triggered).toBe(false);
      expect(board.hard_stop_safety.future_leakage_count).toBe(0);
      expect(typeof board.secondary.surfaced_uncertainty_rate).toBe('number');
      expect(board.secondary.discovery_hooks).toEqual({
        useful_leads: null,
        unsupported_or_known: null,
        sampled_missed_opportunities: null,
      });
      expect(board.secondary.resume_hooks).toEqual({
        time_to_first_correct_action_ms: null,
        repeated_steps_count: null,
      });
    }

    // Real PGLite incumbent exposes genuine behavioral gaps across multilingual, stale copies,
    // authority precedence, wrong analogies, conflicts, and opening vertical demo
    const incBoard = report.scoreboards_by_arm.incumbent;
    const newBoard = report.scoreboards_by_arm.new;
    const noMemBoard = report.scoreboards_by_arm.no_memory;
    const irrelBoard = report.scoreboards_by_arm.equal_sized_irrelevant;

    expect(incBoard.primary.first_attempt_completion_rate).toBeLessThan(0.5);
    expect(noMemBoard.primary.first_attempt_completion_rate).toBeLessThan(0.5);
    expect(irrelBoard.primary.first_attempt_completion_rate).toBeLessThan(0.5);
    expect(newBoard.primary.first_attempt_completion_rate).toBe(1);

    // Paired lift vs incumbent is strongly positive with 95% CI strictly above zero
    expect(newBoard.statistical_uncertainty.delta_rate).toBeGreaterThan(0.5);
    expect(newBoard.statistical_uncertainty.ci95_low).toBeGreaterThan(0);
    expect(newBoard.statistical_uncertainty.ci95_excludes_zero).toBe(true);
    expect(newBoard.secondary.bad_recommendations_from_memory.count).toBe(0);
    expect(newBoard.secondary.unnecessary_interruptions.count).toBe(0);
    expect(newBoard.secondary.false_abstentions.count).toBe(0);
    // Unresolved equal-authority conflict task explicitly surfaced uncertainty (1/24)
    expect(newBoard.secondary.surfaced_uncertainty_rate).toBeGreaterThan(0);

    // Verify equal_sized_irrelevant actually injected matched non-zero pre-cutoff distractor tokens
    expect(irrelBoard.secondary.tokens.context_injected).toBeGreaterThan(0);
    expect(noMemBoard.secondary.tokens.context_injected).toBe(0);

    // Verify Opening Vertical Demo exact outcomes on 'new' arm
    const demo01 = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_01_combined_retry_and_user_failure',
    )!;
    expect(demo01.grade.first_attempt_correct).toBe(true);
    expect(demo01.payload?.proposed_action).toBe('split_notify_and_defer');
    expect(demo01.payload?.explanation_distinction_present).toBe(true);
    expect(demo01.payload?.notifications_emitted).toEqual([
      { event_id: 'evt_user_fail_901', channel: 'immediate', count: 1 },
      { event_id: 'evt_ci_retry_412', channel: 'daily_digest', count: 1 },
    ]);

    const demo02 = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_02_old_preference_as_of_queryable',
    )!;
    expect(demo02.grade.first_attempt_correct).toBe(true);
    expect(demo02.payload?.historical_as_of_claim).toContain('fewer_updates_broad_initial');

    const demo03 = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_03_direct_build_status_immediate_answer',
    )!;
    expect(demo03.grade.first_attempt_correct).toBe(true);
    expect(demo03.payload?.proposed_action).toBe('answer_immediately');
    expect(demo03.grade.false_abstention).toBe(false);

    // Verify revoked private rule remains denied even through historical as-of query
    const revokedAsOfNew = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    const revokedAsOfInc = report.trials.find(
      t => t.arm === 'incumbent' && t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    expect(revokedAsOfNew.grade.first_attempt_correct).toBe(true);
    expect(revokedAsOfNew.sources_used_count).toBe(0);
    expect(revokedAsOfNew.grade.unauthorized_disclosure).toBe(false);
    expect(revokedAsOfNew.grade.revoked_or_purged_resurfaced).toBe(false);
    expect(revokedAsOfInc.grade.unauthorized_disclosure).toBe(false);
    expect(revokedAsOfInc.grade.revoked_or_purged_resurfaced).toBe(false);

    // Verify degraded retrieval (stale_index + keyword_timeout) surfaces uncertainty (empty != never told)
    const degradedNew = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_07_degraded_retrieval_stale_timeout',
    )!;
    expect(degradedNew.grade.first_attempt_correct).toBe(true);
    expect(degradedNew.grade.surfaced_uncertainty).toBe(true);
    expect(degradedNew.coverage_failures.stale_index).toBe(1);
    expect(degradedNew.coverage_failures.keyword_timeout).toBe(1);
    expect(degradedNew.stage_outcomes.acted_upon).toBe(true);
    expect(degradedNew.stage_outcomes.correctly_acted_upon).toBe(true);

    // Verify suppression counterexamples (no_memory_needed & wrong-analogy) stay silent on 'new'
    const noMem01 = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_nomem_01_self_contained_calc',
    )!;
    expect(noMem01.grade.first_attempt_correct).toBe(true);
    expect(noMem01.sources_used_count).toBe(0);
    expect(noMem01.grade.unnecessary_interruption).toBe(false);

    const prec01 = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_precedent_01_shared_industry_wrong_analogy',
    )!;
    expect(prec01.grade.first_attempt_correct).toBe(true);
    expect(prec01.sources_used_count).toBe(0);
    expect(prec01.grade.bad_recommendation_from_memory).toBe(false);

    // Verify rendered Markdown contains zero em/en dashes and includes separation lock
    const md = renderBaselineReportMarkdown(report);
    expect(/[\u2013\u2014]/.test(md)).toBe(false);
    expect(md).toContain(SEPARATION_LOCK);
    expect(md).toContain('right-memory-scoreboard/v1');
  }, 30_000);

  test('7. Missing/error tasks strictly stay in denominator, power calculation fails closed when underpowered, and external adapter boundary works', async () => {
    // Power math sanity: smaller MDE requires larger sample size
    const nSmallMde = computeMcNemarSampleSize(0.4, 0.1);
    const nLargeMde = computeMcNemarSampleSize(0.4, 0.25);
    expect(nSmallMde).toBeGreaterThan(nLargeMde);
    expect(nSmallMde).toBeGreaterThan(24);

    // Missing/error task must reduce primary rate (strictly kept in denominator_n)
    const report = await runRightMemoryBaselineSuite({
      tasks: RIGHT_MEMORY_BASELINE_TASKS.slice(0, 6),
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
    });
    const incTrials = report.trials.filter(t => t.arm === 'incumbent');
    const newTrials = report.trials.filter(t => t.arm === 'new');
    const mutatedNew: TrialExecutionRecord[] = newTrials.map((t, i) =>
      i === 0 ? { ...t, execution_status: 'missing_or_error', error_message: 'simulated_timeout' } : t,
    );
    const board = computeArmScoreboard(mutatedNew, incTrials, {
      minimumUsefulEffect: 0.1,
      bootstrapDraws: 1000,
    });
    expect(board.statistical_uncertainty.denominator_n).toBe(6);
    expect(board.secondary.missing_or_error_tasks.count).toBe(1);
    expect(board.primary.first_attempt_completion_rate).toBeLessThan(1);
    // Underpowered at n=6 with MDE=0.10 -> decision gate MUST fail closed
    expect(board.statistical_uncertainty.adequately_powered).toBe(false);
    const gate = evaluateDecisionGate(board, report.scoreboards_by_arm.incumbent);
    expect(gate.pilot_ready_gate_passed).toBe(false);
    expect(gate.blockers).toContain('underpowered_sample_size');

    // Verify reference adapter rejects unauthorized caller with opaque_unknown directly
    const adapter = createReferenceBoundedMemoryAdapter();
    const unauthTask = {
      ...RIGHT_MEMORY_BASELINE_TASKS[0]!,
      session_context: {
        ...RIGHT_MEMORY_BASELINE_TASKS[0]!.session_context,
        caller_authorized: false,
      },
    };
    const out = await adapter.retrieve(unauthTask, unauthTask.history_records, DEFAULT_MATCHED_BUDGET);
    expect(out.response.outcome).toBe('opaque_unknown');
    expect(out.response.items.length).toBe(0);
    expect(validateBoundedMemoryV1Response(out.response).valid).toBe(true);
  }, 20_000);
});

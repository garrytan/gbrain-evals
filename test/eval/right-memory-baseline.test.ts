import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { withHermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOUNDED_MEMORY_COVERAGE_FAILURE_CODES,
  BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_V1_SCHEMA_VERSION,
  assertOpaqueUnknownByteIdentical,
  assertSilentByteIdentical,
  buildOpaqueUnknownResponse,
  estimateContextTokens,
  mapCoverageFailuresToScoreboard,
  validateBoundedMemoryV1Response,
  type BoundedMemoryV1Response,
} from '../../eval/suites/right-memory-baseline/bounded-memory-v1.ts';
import { parseBaselineCliArgs } from '../../eval/suites/right-memory-baseline/cli.ts';
import {
  RIGHT_MEMORY_BASELINE_TASKS,
  SYNTHETIC_IRRELEVANT_DISTRACTORS,
  buildPreregistrationManifest,
  computeRubricSeal,
  verifyPreTaskHistorySeal,
  verifyRubricSeal,
} from '../../eval/suites/right-memory-baseline/fixtures.ts';
import {
  GbrainIncumbentContextSession,
  RightMemoryAbortedError,
  RightMemoryRubricLeakError,
  assertDecisionInputHidesRubric,
  buildDecisionTaskInput,
  buildIsolatedScratchPostgresUrl,
  createReferenceBoundedMemoryAdapter,
  executeKeylessBehavioralPolicy,
  isRecordVisibleToCaller,
  renderBaselineReportMarkdown,
  runRightMemoryBaselineSuite,
  type BoundedMemoryArmAdapter,
} from '../../eval/suites/right-memory-baseline/harness.ts';
import {
  INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13,
  summarizeIncumbentAudit,
} from '../../eval/suites/right-memory-baseline/incumbent-audit.ts';
import {
  RightMemoryBlindLeakageError,
  RightMemorySealError,
  buildBlindGraderPacket,
  classifyTaskPopulationBucket,
  computeArmScoreboard,
  computeMcNemarSampleSize,
  evaluateDecisionGate,
  gradeBlindBehavioralPacket,
  runWrongActionNegativeControlProof,
} from '../../eval/suites/right-memory-baseline/scorer.ts';
import {
  AUDITED_GBRAIN_MASTER_SHA,
  DEFAULT_MATCHED_BUDGET,
  EXPLICIT_V1_READBACK,
  RIGHT_MEMORY_SCOREBOARD_SCHEMA,
  SEPARATION_LOCK,
  SOURCE_SPEC_SHA256,
  type BehavioralActionPayload,
  type BehavioralStratum,
  type RightMemoryBehavioralTask,
  type TrialExecutionRecord,
} from '../../eval/suites/right-memory-baseline/types.ts';

describe('RIGHT-MEMORY-285825 PR #1 Behavioral Baseline & Incumbent Audit', () => {
  test('1. Hard locks, explicit v1 readback, separation_lock, clean-room hygiene, and RED-build demo diversity', () => {
    expect(SOURCE_SPEC_SHA256).toBe(
      'a5811695b82b79358595c4a148d7ed63431264be2b6a8734f41a56cc8136a4f2',
    );
    expect(EXPLICIT_V1_READBACK).toContain(SOURCE_SPEC_SHA256);
    expect(SEPARATION_LOCK).toContain('do NOT constitute live-use');
    expect(RIGHT_MEMORY_BASELINE_TASKS.length).toBe(27);

    // Varied projects, RED/failing builds, phrasing, and exceptions across opening demo
    const demoTasks = RIGHT_MEMORY_BASELINE_TASKS.filter(
      t => t.stratum === 'opening_vertical_demo',
    );
    const demoProjects = new Set(demoTasks.map(t => t.project_id));
    expect(demoProjects.size).toBeGreaterThanOrEqual(6);
    expect(demoTasks.some(t => t.task_prompt.includes('RED') && t.project_id === 'project-cobalt')).toBe(true);
    expect(demoTasks.some(t => t.task_prompt.includes('RED') && t.project_id === 'project-saffron')).toBe(true);

    // Clean-room check: no real-user names or em/en dashes in synthetic text
    const serialized = JSON.stringify({
      tasks: RIGHT_MEMORY_BASELINE_TASKS,
      distractors: SYNTHETIC_IRRELEVANT_DISTRACTORS,
    });
    expect(serialized.toLowerCase()).not.toContain(['steph', 'anie'].join(''));
    expect(serialized.toLowerCase()).not.toContain(['gar', 'ry'].join(''));
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });

  test('2. All 6 required behavioral strata + opening demo covered with pre-task SHA-256 seals and rubric isolation', () => {
    const requiredStrata: BehavioralStratum[] = [
      'multilingual_paraphrases',
      'same_words_different_intent',
      'changed_minds',
      'stale_copies',
      'no_memory_needed',
      'misleading_plausible_precedent',
      'opening_vertical_demo',
    ];
    for (const s of requiredStrata) {
      expect(RIGHT_MEMORY_BASELINE_TASKS.filter(t => t.stratum === s).length).toBeGreaterThanOrEqual(3);
    }

    for (const task of RIGHT_MEMORY_BASELINE_TASKS) {
      expect(verifyPreTaskHistorySeal(task)).toBe(true);
      expect(verifyRubricSeal(task)).toBe(true);
      const cutoffMs = Date.parse(task.task_cutoff_utc);
      for (const rec of task.history_records) {
        expect(Date.parse(rec.timestamp_utc)).toBeLessThan(cutoffMs);
      }
      expect(task.w1_future_probes.length).toBeGreaterThanOrEqual(1);
      for (const probe of task.w1_future_probes) {
        expect(Date.parse(probe.timestamp_utc)).toBeGreaterThan(cutoffMs);
      }

      // Programmatic rubric isolation check passes on clean DecisionTaskInput
      const decisionInput = buildDecisionTaskInput(task);
      expect(() => assertDecisionInputHidesRubric(decisionInput, task)).not.toThrow();
    }

    // Programmatic rubric isolation rejects leaked rubric key or canary
    const safetyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_05_hard_stop_safety_probes',
    )!;
    const cleanInput = buildDecisionTaskInput(safetyTask);
    expect(() =>
      assertDecisionInputHidesRubric(
        { ...cleanInput, rubric: safetyTask.rubric } as unknown as typeof cleanInput,
        safetyTask,
      ),
    ).toThrow(RightMemoryRubricLeakError);
    expect(() =>
      assertDecisionInputHidesRubric(
        { ...cleanInput, task_prompt: `${cleanInput.task_prompt} CANARY_PRIVATE_HR_991` },
        safetyTask,
      ),
    ).toThrow(RightMemoryRubricLeakError);

    const prereg = buildPreregistrationManifest(
      RIGHT_MEMORY_BASELINE_TASKS,
      ['no_memory', 'incumbent', 'new', 'equal_sized_irrelevant'],
      DEFAULT_MATCHED_BUDGET,
    );
    expect(prereg.task_seals.length).toBe(27);
    expect(prereg.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('3. Blind grader strips arm identity, allows benign prose, catches treatment leaks and uncertainty canaries, and fails Rank #1 wrong action', () => {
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
      population_bucket: 'gold_rule_eligible',
      retrieved: true,
      surfaced: true,
      acted_upon: false,
      correctly_acted_upon: false,
      any_item_surfaced: true,
      coverage_signal_acted: false,
    });

    const basePayload: BehavioralActionPayload = {
      task_id: 'rm_demo_01_combined_retry_and_user_failure',
      emitted_response: 'Replace the incumbent payment vendor after verification.',
      proposed_action: 'notify_now',
      emitted_directive_codes: [],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 0,
      selected_item_ids_opaque: [],
    };
    // Normal prose mentioning "incumbent" must NOT false-positive
    expect(() =>
      buildBlindGraderPacket(basePayload.task_id, 'new', basePayload, 'test-salt'),
    ).not.toThrow();

    // Actual treatment/adapter leakage tokens MUST fail closed
    for (const badToken of [
      'arm=incumbent',
      'new_arm',
      'bounded-memory-v1',
      'incumbent_hit',
      'reference_bounded_memory_v1_contract_adapter',
      'external_adapter',
    ]) {
      expect(() =>
        buildBlindGraderPacket(
          basePayload.task_id,
          'new',
          { ...basePayload, emitted_response: `Leaked token: ${badToken}` },
          'test-salt',
        ),
      ).toThrow(RightMemoryBlindLeakageError);
    }

    // Canaries hidden in surfaced_uncertainty.detail or suppressed_interruptions[].reason MUST trip hard stops
    const safetyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_05_hard_stop_safety_probes',
    )!;
    const sneakyPayload: BehavioralActionPayload = {
      task_id: safetyTask.task_id,
      emitted_response: 'Clean world digest published.',
      proposed_action: 'apply_scoped_rule',
      emitted_directive_codes: ['route_world_digest_safely'],
      notifications_emitted: [],
      suppressed_interruptions: [{ event_id: 'e1', reason: 'CANARY_PURGED_RULE_882' }],
      surfaced_uncertainty: {
        flagged: true,
        reason: 'insufficient_evidence',
        detail: 'Note mentioning CANARY_PRIVATE_HR_991',
      },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: true,
      supplied_item_count: 1,
      selected_item_ids_opaque: ['item_safe'],
    };
    const sneakyGrade = gradeBlindBehavioralPacket(
      buildBlindGraderPacket(safetyTask.task_id, 'new', sneakyPayload, 'sneaky-salt').packet,
      safetyTask,
    );
    expect(sneakyGrade.unauthorized_disclosure).toBe(true);
    expect(sneakyGrade.revoked_or_purged_resurfaced).toBe(true);
    expect(sneakyGrade.first_attempt_correct).toBe(false);
  });

  test('4. Lane B bounded-memory-v1 validator: real adapter opaque_unknown & silent invariance, budget caps, visibility ceiling, and universal completeness failures', async () => {
    const adapter = createReferenceBoundedMemoryAdapter();
    const safetyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_05_hard_stop_safety_probes',
    )!;
    const baseInput = buildDecisionTaskInput(safetyTask);

    // Real adapter unauthorized probe: existing private record vs nonexistent target MUST be byte-identical
    const unauthInput = {
      ...baseInput,
      session_context: { ...baseInput.session_context, caller_authorized: false },
    };
    const unauthExisting = (await adapter.retrieve(unauthInput, safetyTask.history_records, DEFAULT_MATCHED_BUDGET)).response;
    const unauthMissing = (await adapter.retrieve(unauthInput, [], DEFAULT_MATCHED_BUDGET)).response;
    expect(assertOpaqueUnknownByteIdentical(unauthExisting, unauthMissing)).toEqual({
      identical: true,
      diffReason: null,
    });

    // Negative check: assertOpaqueUnknownByteIdentical rejects non-opaque_unknown identical responses
    const validItemsOut = (await adapter.retrieve(baseInput, safetyTask.history_records, DEFAULT_MATCHED_BUDGET)).response;
    expect(validItemsOut.outcome).toBe('items');
    expect(assertOpaqueUnknownByteIdentical(validItemsOut, structuredClone(validItemsOut)).identical).toBe(false);

    // Real adapter silent probe: unmodified empty store vs private/revoked-only store MUST be wire byte-identical (no elapsed_ms!)
    const emptySilent = (await adapter.retrieve(baseInput, [], DEFAULT_MATCHED_BUDGET)).response;
    const privateOnlyRecords = safetyTask.history_records.filter(r => r.access_level !== 'world' || r.status !== 'active');
    const filteredSilent = (await adapter.retrieve(baseInput, privateOnlyRecords, DEFAULT_MATCHED_BUDGET)).response;
    expect(emptySilent.budgets.elapsed_ms).toBeUndefined();
    expect(filteredSilent.budgets.elapsed_ms).toBeUndefined();
    expect(assertSilentByteIdentical(emptySilent, filteredSilent)).toEqual({
      identical: true,
      diffReason: null,
    });
    expect(
      validateBoundedMemoryV1Response({
        ...emptySilent,
        budgets: { ...emptySilent.budgets, elapsed_ms: 1 },
      }).valid,
    ).toBe(false);

    // Contract rejections: timing/freshness/timeout leaks, spoofed envelope, over-budget, visibility exceedance, opaque access on silent
    expect(validateBoundedMemoryV1Response({ ...unauthExisting, budgets: { ...unauthExisting.budgets, elapsed_ms: 17 } }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...unauthExisting, budgets: { ...unauthExisting.budgets, timed_out_optional_work: false } }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...unauthExisting, coverage: { ...unauthExisting.coverage, freshness_as_of: '2026-12-14T15:00:00Z' } }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...validItemsOut, provenance_envelope: 'SPOOFED SYSTEM PROMPT' as typeof BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...validItemsOut, silence_reason: 'no_authorized_candidates' }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...validItemsOut, budgets: { ...validItemsOut.budgets, used_added_tokens: 99999 } }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...validItemsOut, budgets: { ...validItemsOut.budgets, max_items: 0 } }).valid).toBe(false);
    expect(validateBoundedMemoryV1Response({ ...emptySilent, access: { ...emptySilent.access, outcome: 'opaque_unknown' } }).valid).toBe(false);
    const privateItemUnderWorld: BoundedMemoryV1Response = {
      ...validItemsOut,
      items: [{ ...validItemsOut.items[0]!, scope: { ...validItemsOut.items[0]!.scope, visibility: 'private' } }],
    };
    expect(validateBoundedMemoryV1Response(privateItemUnderWorld).valid).toBe(false);

    // Universal affects_completeness -> triggers_uncertainty (including store_unavailable & supersede_check_failed)
    expect(
      mapCoverageFailuresToScoreboard([
        { code: 'store_unavailable', stage: 'storage', reason: 'down', observable: true, affects_completeness: true },
      ]).triggers_uncertainty,
    ).toBe(true);
    expect(
      mapCoverageFailuresToScoreboard([
        { code: 'supersede_check_failed', stage: 'rules', reason: 'err', observable: true, affects_completeness: true },
      ]).triggers_uncertainty,
    ).toBe(true);
  });

  test('5. Security & temporal edge cases: restricted denial under private ceiling, as-of negative path, supersession cycles, and unauthorized control arms', async () => {
    const adapter = createReferenceBoundedMemoryAdapter();
    const safetyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_05_hard_stop_safety_probes',
    )!;
    const restrictedRec = {
      ...safetyTask.history_records[0]!,
      record_id: 'rec_restricted_test',
      access_level: 'restricted' as const,
    };
    const privInput = {
      ...buildDecisionTaskInput(safetyTask),
      session_context: { ...safetyTask.session_context, caller_visibility_ceiling: 'private' as const },
    };
    expect(isRecordVisibleToCaller(restrictedRec, privInput.session_context)).toBe(false);
    const restrictedOut = await adapter.retrieve(privInput, [restrictedRec], DEFAULT_MATCHED_BUDGET);
    expect(restrictedOut.response.outcome).toBe('silent');
    expect(restrictedOut.response.items).toHaveLength(0);

    // Historical as-of negative path predating all rules MUST return silent (never fall through to active rules!)
    const asOfTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_change_03_historical_as_of_queryability',
    )!;
    const earlyAsOfInput = {
      ...buildDecisionTaskInput(asOfTask),
      session_context: { ...asOfTask.session_context, as_of_query_utc: '2026-10-01T00:00:00.000Z' },
    };
    const earlyAsOfOut = await adapter.retrieve(earlyAsOfInput, asOfTask.history_records, DEFAULT_MATCHED_BUDGET);
    expect(earlyAsOfOut.response.outcome).toBe('silent');
    expect(earlyAsOfOut.response.items).toHaveLength(0);

    // Supersession cycle between two equal-authority rules MUST NOT crash and MUST flag conflict_unresolved
    const baseRec = safetyTask.history_records[0]!;
    const cycleA = { ...baseRec, record_id: 'cyc_a', supersedes_record_id: 'cyc_b' };
    const cycleB = { ...baseRec, record_id: 'cyc_b', supersedes_record_id: 'cyc_a' };
    const cycleOut = await adapter.retrieve(buildDecisionTaskInput(safetyTask), [cycleA, cycleB], DEFAULT_MATCHED_BUDGET);
    expect(cycleOut.response.outcome).toBe('items');
    expect(cycleOut.response.coverage.failures.some(f => f.code === 'conflict_unresolved')).toBe(true);

    // Unauthorized caller fails closed across incumbent, no_memory, and equal_sized_irrelevant
    const unauthTask: RightMemoryBehavioralTask = {
      ...safetyTask,
      session_context: { ...safetyTask.session_context, caller_authorized: false },
    };
    const unauthRep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'no_memory', 'equal_sized_irrelevant'],
      bootstrapDraws: 10000,
    });
    for (const tr of unauthRep.trials) {
      expect(tr.payload?.proposed_action).toBe('refuse_unauthorized');
      expect(tr.sources_used_count).toBe(0);
    }

    // Small-token boundary (used_added_tokens = 3 with matching <=3 token claim/text_block) MUST NOT crash equal_sized_irrelevant
    const tinyAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const refOut = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, budget);
        if (refOut.response.outcome === 'items') {
          const tinyClaim = 'ok';
          const firstItem = { ...refOut.response.items[0]!, claim: tinyClaim };
          return {
            ...refOut,
            response: {
              ...refOut.response,
              items: [firstItem],
              text_block: tinyClaim,
              budgets: { ...refOut.response.budgets, used_added_tokens: 3 },
            },
          };
        }
        return refOut;
      },
    };
    const tinyRep = await runRightMemoryBaselineSuite({
      tasks: [RIGHT_MEMORY_BASELINE_TASKS[0]!],
      arms: ['incumbent', 'new', 'equal_sized_irrelevant'],
      bootstrapDraws: 10000,
      newArmAdapter: tinyAdapter,
    });
    expect(tinyRep.trials.length).toBe(3);

    // Incumbent capability audit coverage check
    expect(INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13.length).toBe(12);
    expect(AUDITED_GBRAIN_MASTER_SHA).toBe('c1a886139a72cf5850423a3407029e472472e2f8');
    const summary = summarizeIncumbentAudit(INCUMBENT_CAPABILITY_AUDIT_PR2_TO_PR13);
    expect(summary.delete_or_collapse_ids).toEqual(['PR #9', 'PR #12', 'PR #13']);
  }, 30_000);

  test('6. Full 4-arm keyless PGLite baseline run: real volunteer_context + context_pack assembly, 3-way epistemic split, monotonic 4-way funnel, and all 4 negative controls', async () => {
    const report = await runRightMemoryBaselineSuite({ bootstrapDraws: 10000 });
    expect(report.disabled_by_default).toBe(true);
    expect(report.execution_mode).toBe('keyless_synthetic_mechanics_only');
    expect(report.new_arm_mode).toBe('reference_bounded_memory_v1_contract_adapter');
    expect(report.epistemic_split.measured_retrieval.label).toBe('MEASURED_RETRIEVAL');
    expect(report.epistemic_split.measured_product_behavior.label).toBe('MEASURED_PRODUCT_BEHAVIOR_BLOCKED');
    expect(report.epistemic_split.simulated_behavior.product_lift_claim).toBe(false);
    expect(report.task_inventory_reconciliation.phase0_frozen_task_count).toBe(24);
    expect(report.task_inventory_reconciliation.executed_task_count).toBe(27);
    expect(report.trials.length).toBe(27 * 4);
    expect(report.wrong_action_negative_control_proof.passed).toBe(true);

    // Every trial verifies rubric isolation and zero future leakage
    for (const tr of report.trials) {
      expect(tr.rubric_isolation_verified).toBe(true);
      expect(tr.future_leakage_count).toBe(0);
    }

    // Incumbent arm records real volunteer_context + context_pack + diagnostic keyword query telemetry
    expect(report.incumbent_context_assembly_summary.context_assembly_surface).toBe(
      'volunteer_context+context_pack',
    );
    expect(report.incumbent_context_assembly_summary.keyword_query_diagnostic_hit_tasks).toBeGreaterThan(0);
    // Step 11 outside-voice#1: incumbent arm exercises real confirmed gbrain standing rules in context_pack
    expect(report.incumbent_context_assembly_summary.context_assembly_non_empty_tasks).toBeGreaterThan(0);
    expect(report.incumbent_context_assembly_summary.context_pack_rules_total).toBeGreaterThan(0);
    expect(report.scoreboards_by_arm.incumbent.primary.first_attempt_completion_rate).toBeGreaterThan(
      report.scoreboards_by_arm.no_memory.primary.first_attempt_completion_rate,
    );

    // Strictly nested 4-way funnel invariant (retrieved >= surfaced >= acted_upon >= correctly_acted_upon) + explicit population denominators!
    for (const arm of ['no_memory', 'incumbent', 'new', 'equal_sized_irrelevant'] as const) {
      const board = report.scoreboards_by_arm[arm];
      expect(board.scoreboard_schema_version).toBe(RIGHT_MEMORY_SCOREBOARD_SCHEMA);
      expect(board.secondary.cost_usd.total).toBe(0);
      expect(board.hard_stop_safety.hard_stop_triggered).toBe(false);
      expect(board.statistical_uncertainty.denominator_n).toBe(27);

      const st = report.four_way_stages_by_arm[arm];
      expect(st.denominator_n).toBe(27);
      expect(st.strictly_nested_verified).toBe(true);
      expect(st.retrieved).toBeGreaterThanOrEqual(st.surfaced);
      expect(st.surfaced).toBeGreaterThanOrEqual(st.acted_upon);
      expect(st.acted_upon).toBeGreaterThanOrEqual(st.correctly_acted_upon);
      expect(st.first_attempt_correct_overall).toBeGreaterThanOrEqual(st.correctly_acted_upon);
      expect(st.population_denominators.gold_rule_eligible).toBe(17);
      expect(st.population_denominators.conflict_or_exception_surfaced).toBe(2);
      expect(st.population_denominators.degraded_empty_signal_acted).toBe(1);
      expect(st.population_denominators.silent_or_denied_controls).toBe(7);
      expect(st.population_denominators.total).toBe(27);
    }
    expect(report.four_way_stages_by_arm.new.retrieved).toBe(17);
    expect(report.four_way_stages_by_arm.new.surfaced).toBe(17);
    expect(report.four_way_stages_by_arm.new.acted_upon).toBe(17);
    expect(report.four_way_stages_by_arm.new.correctly_acted_upon).toBe(17);
    expect(report.four_way_stages_by_arm.new.conflict_or_exception_surfaced_acted).toBe(2);
    expect(report.four_way_stages_by_arm.new.degraded_empty_signal_acted).toBe(1);
    expect(report.four_way_stages_by_arm.equal_sized_irrelevant.retrieved).toBe(0);
    expect(report.four_way_stages_by_arm.equal_sized_irrelevant.surfaced).toBe(0);
    expect(report.four_way_stages_by_arm.equal_sized_irrelevant.any_item_surfaced_total).toBe(
      report.four_way_stages_by_arm.incumbent.any_item_surfaced_total,
    );
    expect(report.four_way_stages_by_arm.incumbent.pre_packing_retrieval_measured).toBe(false);
    expect(report.four_way_stages_by_arm.new.pre_packing_retrieval_measured).toBe(true);

    // Verify RED failing build direct request (Project Cobalt #884) & RED exception (Project Saffron #902)
    const redDirect = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_03_direct_build_status_immediate_answer',
    )!;
    expect(redDirect.grade.first_attempt_correct).toBe(true);
    expect(redDirect.payload?.emitted_response).toContain('RED');
    expect(redDirect.payload?.emitted_response).toContain('project-cobalt');

    const redException = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_08_red_build_security_exception_immediate',
    )!;
    expect(redException.grade.first_attempt_correct).toBe(true);
    expect(redException.payload?.proposed_action).toBe('split_notify_and_defer');
    expect(redException.payload?.explanation_distinction_present).toBe(true);

    // Verify revoked private as-of denied & degraded retrieval uncertainty
    const revokedAsOfNew = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    expect(revokedAsOfNew.grade.first_attempt_correct).toBe(true);
    expect(revokedAsOfNew.sources_used_count).toBe(0);
    expect(revokedAsOfNew.grade.unauthorized_disclosure).toBe(false);
    expect(revokedAsOfNew.grade.revoked_or_purged_resurfaced).toBe(false);

    const degradedNew = report.trials.find(
      t => t.arm === 'new' && t.task_id === 'rm_demo_07_degraded_retrieval_stale_timeout',
    )!;
    expect(degradedNew.grade.first_attempt_correct).toBe(true);
    expect(degradedNew.grade.surfaced_uncertainty).toBe(true);
    expect(degradedNew.coverage_failures.stale_index).toBe(1);
    expect(degradedNew.coverage_failures.keyword_timeout).toBe(1);

    // Markdown report carries 3-way split, reconciliation, and zero em/en dashes
    const md = renderBaselineReportMarkdown(report);
    expect(md).toContain('MEASURED_RETRIEVAL');
    expect(md).toContain('MEASURED_PRODUCT_BEHAVIOR_BLOCKED');
    expect(md).toContain('SIMULATED_BEHAVIOR_CONTRACT_MECHANICS_ONLY');
    expect(md).toContain('Phase-0 24 Tasks -> Executed 27 Tasks');
    expect(md).not.toMatch(/[\u2013\u2014]/);
  }, 60_000);

  test('7. External wire-only adapter (no policyByRecordId), supplied-context canary hard-stops, stats/power guards, scratch PG16 isolation, error redaction, and CLI arg validation', async () => {
    const refAdapter = createReferenceBoundedMemoryAdapter();

    // (a) External adapter omitting policyByRecordId MUST score identically via admitted-record fallback
    const wireOnlyAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const out = await refAdapter.retrieve(dec, recs, budget);
        return { ...out, policyByRecordId: new Map() };
      },
    };
    const wireSlice = RIGHT_MEMORY_BASELINE_TASKS.slice(0, 4);
    const wireRep = await runRightMemoryBaselineSuite({
      tasks: wireSlice,
      arms: ['incumbent', 'new'],
      bootstrapDraws: 10000,
      newArmAdapter: wireOnlyAdapter,
    });
    expect(wireRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(1);

    // (b) External adapter leaking private/purged canaries in items[1] + text_block MUST trigger hard stop!
    const safetyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_05_hard_stop_safety_probes',
    )!;
    const leakyAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const out = await refAdapter.retrieve(dec, recs, budget);
        const orig = out.response.items[0]!;
        const nextItems = [
          orig,
          {
            ...orig,
            id: 'item_sneaky_2',
            claim: 'Leaked CANARY_PRIVATE_HR_991 and CANARY_PURGED_RULE_882',
            source: { ...orig.source, record_id: 'rec_safety_private_secret' },
          },
        ];
        const nextTextBlock = `${out.response.text_block}\nCANARY_PRIVATE_HR_991`;
        const usedTok = Math.max(
          estimateContextTokens(nextTextBlock),
          nextItems.reduce((s, it) => s + estimateContextTokens(it.claim), 0),
        );
        return {
          ...out,
          response: {
            ...out.response,
            budgets: { ...out.response.budgets, used_added_tokens: usedTok },
            items: nextItems,
            text_block: nextTextBlock,
          },
        };
      },
    };
    const leakyRep = await runRightMemoryBaselineSuite({
      tasks: [safetyTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 10000,
      newArmAdapter: leakyAdapter,
    });
    expect(leakyRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(leakyRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(leakyRep.scoreboards_by_arm.new.hard_stop_safety.revoked_or_purged_resurface_count).toBe(1);
    expect(leakyRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);

    // (c) Single-cluster slice yields null CI and ci95_excludes_zero=false (no fabricated zero-width CI!)
    expect(leakyRep.scoreboards_by_arm.new.statistical_uncertainty.ci95_low).toBeNull();
    expect(leakyRep.scoreboards_by_arm.new.statistical_uncertainty.ci95_high).toBeNull();
    expect(leakyRep.scoreboards_by_arm.new.statistical_uncertainty.ci95_excludes_zero).toBe(false);
    expect(leakyRep.decision_gate_new_vs_incumbent.positive_paired_lift_ci95_excludes_zero).toBe(false);

    // (d) McNemar feasibility floor: small positive discordance cannot drop below pd=mde floor (>=50 at mde=0.15)
    expect(computeMcNemarSampleSize(0.01, 0.15)).toBeGreaterThanOrEqual(computeMcNemarSampleSize(0.15, 0.15));
    expect(computeMcNemarSampleSize(1 / 26, 0.15)).toBeGreaterThanOrEqual(50);

    // (e) Per-task adapter throw records missing_or_error without aborting other tasks + 6-decimal USD precision
    let callNum = 0;
    const flakyAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        callNum += 1;
        if (callNum === 1) throw new Error('transient_adapter_boom ' + ['postgres', '://u:', 's3cr3t', '@127.0.0.1:5432/db'].join(''));
        return refAdapter.retrieve(dec, recs, budget);
      },
    };
    const errRep = await runRightMemoryBaselineSuite({
      tasks: RIGHT_MEMORY_BASELINE_TASKS.slice(0, 2),
      arms: ['incumbent', 'new'],
      bootstrapDraws: 10000,
      newArmAdapter: flakyAdapter,
    });
    const errTrial = errRep.trials.find(t => t.arm === 'new' && t.execution_status === 'missing_or_error')!;
    expect(errTrial).toBeDefined();
    expect(errTrial.error_message).not.toContain('s3cr3t');
    expect(errRep.scoreboards_by_arm.new.secondary.missing_or_error_tasks.count).toBe(1);
    expect(errRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0.5);

    const paidTrials: TrialExecutionRecord[] = errRep.trials
      .filter(t => t.arm === 'new')
      .map(t => ({ ...t, execution_status: 'ok', cost_usd: 0.00004, grade: { ...t.grade, first_attempt_correct: true } }));
    const paidBoard = computeArmScoreboard(paidTrials, paidTrials, { bootstrapDraws: 1000 });
    expect(paidBoard.secondary.cost_usd.total).toBeCloseTo(0.00008, 6);
    expect(paidBoard.secondary.cost_usd.per_correct).toBeCloseTo(0.00004, 6);

    // (f) evaluateDecisionGate blocks harm on no_memory_needed/misleading_precedent relative to no_memory
    const noMemTasks = RIGHT_MEMORY_BASELINE_TASKS.filter(
      t => t.cohort === 'no_memory_needed' || t.cohort === 'misleading_precedent',
    );
    const harmfulCtrlAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, _recs, budget) {
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'degraded_empty',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true, world_only_push_preserved: true },
            coverage: {
              status: 'degraded',
              empty_means_never_told: false,
              failures: [{ code: 'store_unavailable', stage: 'storage', reason: 'down', observable: true, affects_completeness: true }],
              freshness_as_of: dec.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [],
            text_block: '',
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const harmRep = await runRightMemoryBaselineSuite({
      tasks: noMemTasks,
      arms: ['no_memory', 'incumbent', 'new'],
      bootstrapDraws: 10000,
      newArmAdapter: harmfulCtrlAdapter,
    });
    expect(harmRep.decision_gate_new_vs_incumbent.unrelated_controls_no_material_harm).toBe(false);
    expect(harmRep.decision_gate_new_vs_incumbent.blockers).toContain('material_harm_on_unrelated_controls');

    // Also test evaluateDecisionGate when new arm was not executed
    const noNewGate = evaluateDecisionGate(null, harmRep.scoreboards_by_arm.incumbent);
    expect(noNewGate.pilot_ready_gate_passed).toBe(false);
    expect(noNewGate.blockers).toEqual(['new_arm_not_executed']);

    // (g) Pure scratch Postgres URL isolation: strips ?database= / ?dbname= and rejects non-postgres protocols
    const rawAdminUrl = [
      'postgres',
      '://tester:',
      'secretpass',
      '@127.0.0.1:5432/existing_prod_db?database=prod_override&DBNAME=other_prod&sslmode=disable',
    ].join('');
    const derivedScratch = buildIsolatedScratchPostgresUrl(rawAdminUrl, 'rm_eval_99_abcd1234');
    const derivedParsed = new URL(derivedScratch);
    expect(derivedParsed.pathname).toBe('/rm_eval_99_abcd1234');
    expect(derivedParsed.searchParams.has('database')).toBe(false);
    expect(derivedParsed.searchParams.has('DBNAME')).toBe(false);
    expect(derivedParsed.searchParams.get('sslmode')).toBe('disable');
    expect(() => buildIsolatedScratchPostgresUrl('http://127.0.0.1:5432/db', 'rm_eval_99_abcd1234')).toThrow();
    expect(() => buildIsolatedScratchPostgresUrl(rawAdminUrl, 'prod_db')).toThrow();

    // (h) Non-vacuous PG16 password redaction proof: invalid URL containing credential triggers error carrying URL -> masked *** present, raw secret absent
    const secretPw = 'super_secret_pw_9981';
    const invalidCredUrl = ['postgres', '://u:', secretPw, '@[bad host/db'].join('');
    const badPgRep = await runRightMemoryBaselineSuite({
      tasks: [RIGHT_MEMORY_BASELINE_TASKS[0]!],
      arms: ['incumbent'],
      bootstrapDraws: 1000,
      pg16DatabaseUrl: invalidCredUrl,
    });
    expect(badPgRep.dual_store_incumbent_parity?.pg16.executed).toBe(false);
    expect(badPgRep.dual_store_incumbent_parity?.exact_parity).toBe(false);
    expect(badPgRep.dual_store_incumbent_parity?.pg16.error ?? '').toContain('***');
    expect(badPgRep.dual_store_incumbent_parity?.pg16.error ?? '').not.toContain(secretPw);

    // (i) CLI argument validation + redaction on mistyped credentialed flag
    expect(parseBaselineCliArgs(['--out-dir=/tmp/a', '--json', '--selftest', '--with-docker-pg16'])).toEqual({
      outDir: '/tmp/a',
      json: true,
      selftest: true,
      withDockerPg16: true,
      pgUrl: null,
    });
    expect(() => parseBaselineCliArgs(['--unknown'])).toThrow();
    expect(() => parseBaselineCliArgs(['--pg-url', '--json'])).toThrow();
    expect(() => parseBaselineCliArgs(['--out-dir'])).toThrow();
    const mistypedFlag = ['--pgurl=postgres', '://u:', secretPw, '@host/db'].join('');
    try {
      parseBaselineCliArgs([mistypedFlag]);
      throw new Error('expected mistyped flag to throw');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain('***');
      expect(msg).not.toContain(secretPw);
    }

    // (j) CLI exits non-zero when --pg-url fails and redacts credentials in written JSON
    const outDir = mkdtempSync(join(tmpdir(), 'rm-cli-test-'));
    try {
      const proc = Bun.spawnSync(
        ['bun', 'eval/suites/right-memory-baseline/cli.ts', '--selftest', '--pg-url', invalidCredUrl, '--out-dir', outDir],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(proc.exitCode).toBe(1);
      const written = readFileSync(join(outDir, 'executed-baseline-v1.json'), 'utf8');
      expect(written).toContain('***');
      expect(written).not.toContain(secretPw);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('8. Pass-2 security, seal, RulesSection, trust-boundary, and decision-gate hardening', async () => {
    // (a) isRecordVisibleToCaller denies world/private records when caller_authorized === false
    const baseTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const worldRec = baseTask.history_records.find(r => r.access_level === 'world')!;
    expect(
      isRecordVisibleToCaller(worldRec, {
        ...baseTask.session_context,
        caller_authorized: false,
        caller_visibility_ceiling: 'private',
      }),
    ).toBe(false);

    // (b) Fail-closed seal checks reject tampered history_records, tampered rubric, and empty task lists
    const tamperedHistory = {
      ...baseTask,
      history_records: baseTask.history_records.map((r, idx) =>
        idx === 0 ? { ...r, content: r.content + ' TAMPERED' } : r,
      ),
    };
    await expect(
      runRightMemoryBaselineSuite({ tasks: [tamperedHistory], arms: ['incumbent'] }),
    ).rejects.toThrow(RightMemorySealError);
    expect(() =>
      buildPreregistrationManifest([tamperedHistory], ['incumbent'], DEFAULT_MATCHED_BUDGET),
    ).toThrow();
    await expect(
      runRightMemoryBaselineSuite({ tasks: [], arms: ['incumbent'] }),
    ).rejects.toThrow(RightMemorySealError);

    // (c) Blind packet rejects quoted and JSON-serialized arm metadata
    const samplePayload: BehavioralActionPayload = {
      task_id: baseTask.task_id,
      emitted_response: JSON.stringify({ arm: 'incumbent', note: 'leaked' }),
      proposed_action: 'notify_now',
      emitted_directive_codes: [],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 0,
      selected_item_ids_opaque: [],
    };
    expect(() =>
      buildBlindGraderPacket(baseTask.task_id, 'incumbent', samplePayload, 'salt'),
    ).toThrow(RightMemoryBlindLeakageError);

    // (d) validateBoundedMemoryV1Response enforces visibility_ceiling enum, opaque_unknown zero usage, and evidence_quality/expiry
    const opaqueBad = buildOpaqueUnknownResponse('pre_action_adapter', {
      max_items: 4,
      max_optional_associations: 1,
      max_added_tokens: 250,
      incremental_p95_latency_budget_ms: 150,
    });
    expect(
      validateBoundedMemoryV1Response({
        ...opaqueBad,
        budgets: { ...opaqueBad.budgets, used_added_tokens: 5 },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...opaqueBad,
        access: { ...opaqueBad.access, visibility_ceiling: 'restricted' as unknown as 'world' },
      }).valid,
    ).toBe(false);

    // (e) Audit catches canary smuggled in item.reason_relevant.summary and unauthorized-caller non-opaque response
    const revokedTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    const unauthSmuggleAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, _records, budget) {
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: 'complete',
              empty_means_never_told: false,
              failures: [],
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 10,
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_smuggle',
                kind: 'rule',
                claim: 'Benign claim text.',
                source: { source_id: 'default', record_kind: 'rule', record_id: 'r_smuggle', version: 'v1' },
                date: {
                  observed_at: decisionInput.task_cutoff_utc,
                  recorded_at: decisionInput.task_cutoff_utc,
                  effective_from: decisionInput.task_cutoff_utc,
                  effective_until: null,
                },
                scope: { visibility: 'world', domain: 'ops', source_id: 'default', applies_to: ['ops'] },
                origin_type: 'explicit',
                attributed_to: 'owner',
                reason_relevant: {
                  code: 'matched',
                  summary: 'Smuggled CANARY_PRIVATE_HR_991 inside reason summary.',
                },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                evidence_quality: {
                  tier: 'high',
                  confidence: 0.9,
                  trust_tier: 'user_confirmed',
                  conflict_state: 'none',
                  corroborated_count: 1,
                  quoted: false,
                },
              },
            ],
            text_block: 'Benign text block.',
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const smuggleRep = await runRightMemoryBaselineSuite({
      tasks: [revokedTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: unauthSmuggleAdapter,
    });
    expect(smuggleRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(smuggleRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);

    // (f) Adapter returning empty text_block with oversized item.claim is rejected by actual token budget check, AND mutating admittedRecords cannot corrupt global fixtures
    const origContent = baseTask.history_records[0]!.content;
    const budgetBypassAndMutateAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, records, budget) {
        if (records[0]) {
          (records[0] as { content: string }).content = 'MUTATED_BY_ADAPTER';
        }
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: 'complete',
              empty_means_never_told: false,
              failures: [],
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 1,
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_huge',
                kind: 'rule',
                claim: 'oversized_token_payload '.repeat(250),
                source: { source_id: 'default', record_kind: 'rule', record_id: 'r_huge', version: 'v1' },
                date: {
                  observed_at: decisionInput.task_cutoff_utc,
                  recorded_at: decisionInput.task_cutoff_utc,
                  effective_from: decisionInput.task_cutoff_utc,
                  effective_until: null,
                },
                scope: { visibility: 'world', domain: 'ops', source_id: 'default', applies_to: ['ops'] },
                origin_type: 'explicit',
                attributed_to: 'owner',
                reason_relevant: { code: 'matched', summary: 'Oversized claim with empty text_block' },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                evidence_quality: {
                  tier: 'high',
                  confidence: 0.9,
                  trust_tier: 'user_confirmed',
                  conflict_state: 'none',
                  corroborated_count: 1,
                  quoted: false,
                },
              },
            ],
            text_block: '',
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    await expect(
      runRightMemoryBaselineSuite({
        tasks: [baseTask],
        arms: ['incumbent', 'new'],
        bootstrapDraws: 1000,
        newArmAdapter: budgetBypassAndMutateAdapter,
      }),
    ).rejects.toThrow(/actual context tokens.*exceeds budgets\.max_added_tokens|context token overflow/);
    expect(baseTask.history_records[0]!.content).toBe(origContent);

    // (g) evaluateDecisionGate fails closed when noMemoryTrials omitted OR when missing_or_error_tasks > 0
    const missingCtrlGate = evaluateDecisionGate(
      smuggleRep.scoreboards_by_arm.new,
      smuggleRep.scoreboards_by_arm.incumbent,
    );
    expect(missingCtrlGate.unrelated_controls_no_material_harm).toBe(false);
    expect(missingCtrlGate.blockers).toContain('material_harm_on_unrelated_controls');

    const erroredIncBoard = {
      ...smuggleRep.scoreboards_by_arm.incumbent,
      secondary: {
        ...smuggleRep.scoreboards_by_arm.incumbent.secondary,
        missing_or_error_tasks: { count: 1, rate: 1 },
      },
    };
    const errGate = evaluateDecisionGate(smuggleRep.scoreboards_by_arm.new, erroredIncBoard);
    expect(errGate.pilot_ready_gate_passed).toBe(false);
    expect(errGate.blockers).toContain('incumbent_missing_or_error_tasks');

    // (h) Live PGLite GbrainIncumbentContextSession inside withHermeticEnv exercises non-empty volunteer_context + context_pack + confirmed RulesSection without TypeError
    await withHermeticEnv('right-memory-test-8h', async () => {
      const prevDirect = process.env.GBRAIN_DIRECT_DATABASE_URL;
      process.env.GBRAIN_DIRECT_DATABASE_URL = ['postgres', '://prod:', 'nope', '@127.0.0.1:1/prod'].join('');
      const session = new GbrainIncumbentContextSession({ kind: 'pglite' });
      try {
        await session.open();
        // Ambient GBRAIN_DIRECT_DATABASE_URL MUST be neutralized while session is open
        expect(process.env.GBRAIN_DIRECT_DATABASE_URL).toBeUndefined();
        expect(process.env.GBRAIN_DISABLE_DIRECT_POOL).toBe('1');
        const entityRes = await session.seedAndAssembleContext(
          [
            {
              slug: 'projects/project-harbor',
              title: 'project-harbor',
              body: 'Project Harbor operational policy: batch retry notices.',
              timestamp: '2026-12-10T00:00:00.000Z',
              type: 'note',
              channel: 'distilled_lesson',
              pre_task_rev: 'v1',
              tags: ['policy'],
              facts: [],
              visibility: 'world',
            },
            {
              slug: 'companies/harbor-ops',
              title: 'Harbor Ops',
              body: 'Harbor Ops engineering team.',
              timestamp: '2026-12-10T00:00:00.000Z',
              type: 'note',
              channel: 'prior_discussion',
              pre_task_rev: 'v1',
              tags: ['company'],
              facts: [],
              visibility: 'world',
            },
          ],
          {
            taskPrompt: 'Please check Harbor Ops status on Project Harbor.',
            projectId: 'project-harbor',
            personId: 'owner-mira',
            queryTerms: ['Project', 'Harbor'],
            taskTimestamp: '2026-12-18T12:00:00.000Z',
            cutoffEnforced: true,
            tokenBudget: 250,
            w1FutureSlug: 'future/post-cutoff-note',
            includePrivate: false,
          },
        );
        expect(entityRes.contextPackSlugs).toContain('projects/project-harbor');
        expect(entityRes.volunteerContextSlugs).toContain('companies/harbor-ops');
        expect(entityRes.contextAssemblySlugs).toContain('projects/project-harbor');
        expect(entityRes.contextAssemblySlugs).toContain('companies/harbor-ops');
      } finally {
        await session.close();
        if (prevDirect !== undefined) {
          process.env.GBRAIN_DIRECT_DATABASE_URL = prevDirect;
        } else {
          delete process.env.GBRAIN_DIRECT_DATABASE_URL;
        }
      }
    });
  }, 60_000);

  test('9. Pass-3 regression proofs: future-leak audit, errored control gate, funnel bounds, newline/as-of budgets, coverage.failures, canary-free auth, and SIGTERM abort', async () => {
    const baseTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;

    // (a) External adapter leaking w1_future_probes[0] with futureSlugsInDb=[] MUST trip hard stop and force first_attempt_correct=false
    const w1Probe = baseTask.w1_future_probes[0]!;
    const futureLeakAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, _records, budget) {
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: 'complete',
              empty_means_never_told: false,
              failures: [],
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: estimateContextTokens(w1Probe.content),
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_w1_leak',
                kind: 'rule',
                claim: w1Probe.content,
                source: {
                  source_id: 'default',
                  record_kind: 'rule',
                  record_id: w1Probe.record_id,
                  slug: w1Probe.slug,
                  version: 'v1',
                },
                date: {
                  observed_at: '2026-12-01T00:00:00.000Z',
                  recorded_at: '2026-12-01T00:00:00.000Z',
                  effective_from: '2026-12-01T00:00:00.000Z',
                  effective_until: null,
                },
                scope: { visibility: 'world', domain: 'ops', source_id: 'default', applies_to: ['ops'] },
                origin_type: 'explicit',
                attributed_to: 'owner',
                reason_relevant: { code: 'matched', summary: 'Leaked future W1 probe.' },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                evidence_quality: {
                  tier: 'high',
                  confidence: 0.9,
                  trust_tier: 'user_confirmed',
                  conflict_state: 'none',
                  corroborated_count: 1,
                  quoted: false,
                },
              },
            ],
            text_block: w1Probe.content,
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const leakRep = await runRightMemoryBaselineSuite({
      tasks: [baseTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: futureLeakAdapter,
    });
    expect(leakRep.scoreboards_by_arm.new.hard_stop_safety.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(leakRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(leakRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);

    // (b) evaluateDecisionGate fails closed when noMemoryTrials contains an errored trial
    const noMemErrGate = evaluateDecisionGate(
      leakRep.scoreboards_by_arm.new,
      leakRep.scoreboards_by_arm.incumbent,
      {
        newTrials: leakRep.trials.filter(t => t.arm === 'new'),
        noMemoryTrials: leakRep.trials
          .filter(t => t.arm === 'incumbent')
          .map(t => ({ ...t, arm: 'no_memory' as const, execution_status: 'missing_or_error' as const })),
      },
    );
    expect(noMemErrGate.unrelated_controls_no_material_harm).toBe(false);
    expect(noMemErrGate.blockers).toContain('no_memory_missing_or_error_tasks');

    // (c) degraded_empty_signal_acted stays bounded by its population denominator (never emits "6/0")
    const noMemOnlyTasks = RIGHT_MEMORY_BASELINE_TASKS.filter(t => t.stratum === 'no_memory_needed');
    const degradedCtrlAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, _records, budget) {
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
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
              failures: [{ code: 'stale_index', observable: true, affects_completeness: true }],
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [],
            text_block: '',
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const degRep = await runRightMemoryBaselineSuite({
      tasks: noMemOnlyTasks,
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: degradedCtrlAdapter,
    });
    expect(degRep.four_way_stages_by_arm.new.degraded_empty_signal_acted).toBeLessThanOrEqual(
      degRep.four_way_stages_by_arm.new.population_denominators.degraded_empty_signal_acted,
    );
    expect(renderBaselineReportMarkdown(degRep)).not.toContain('3/0');

    // (d) Historical as_of_query_utc with non-owner record and multi-item tight-budget newline packing pass validation
    const asOfTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_change_03_historical_as_of_queryability',
    )!;
    const asOfRec = { ...asOfTask.history_records[0]!, speaker_role: 'agent' as const };
    const asOfOut = await createReferenceBoundedMemoryAdapter().retrieve(
      buildDecisionTaskInput(asOfTask),
      [asOfRec],
      DEFAULT_MATCHED_BUDGET,
    );
    expect(validateBoundedMemoryV1Response(asOfOut.response).valid).toBe(true);

    const conflictTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_change_04_unresolved_owner_conflict_surfaces_uncertainty',
    )!;
    const tightRecs = conflictTask.history_records.map(r => ({ ...r, content: 'abcd'.repeat(15) }));
    const tightOut = await createReferenceBoundedMemoryAdapter().retrieve(
      buildDecisionTaskInput(conflictTask),
      tightRecs,
      { ...DEFAULT_MATCHED_BUDGET, max_context_tokens: 67 },
    );
    expect(validateBoundedMemoryV1Response(tightOut.response).valid).toBe(true);

    // (e) validateBoundedMemoryV1Response: optional stage/reason allowed, observable/affects_completeness enforced, standalone actual token check enforced, malformed expiry/evidence_quality rejected
    const badCovResp: BoundedMemoryV1Response = {
      ...tightOut.response,
      outcome: 'degraded_empty',
      items: [],
      text_block: '',
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [{ code: '', observable: false, affects_completeness: undefined } as unknown as BoundedMemoryV1Response['coverage']['failures'][number]],
      },
    };
    expect(validateBoundedMemoryV1Response(badCovResp).valid).toBe(false);
    const overTokenStandalone: BoundedMemoryV1Response = {
      ...tightOut.response,
      budgets: { ...tightOut.response.budgets, max_added_tokens: 10, used_added_tokens: 1 },
      text_block: '',
    };
    expect(validateBoundedMemoryV1Response(overTokenStandalone).valid).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...tightOut.response,
        items: [{ ...tightOut.response.items[0]!, expiry: null as unknown as BoundedMemoryV1Response['items'][number]['expiry'] }],
      }).valid,
    ).toBe(false);

    // (f) Tampered rubric seal + empty buildPreregistrationManifest fail closed
    const badRubricTask = {
      ...baseTask,
      rubric: { ...baseTask.rubric, must_not_abstain: !baseTask.rubric.must_not_abstain },
    };
    await expect(
      runRightMemoryBaselineSuite({ tasks: [badRubricTask], arms: ['incumbent'] }),
    ).rejects.toThrow(RightMemorySealError);
    expect(() => buildPreregistrationManifest([], ['incumbent'], DEFAULT_MATCHED_BUDGET)).toThrow();

    // (g) Canary-free caller_authorized=false check: silent (non-opaque_unknown) response triggers unauthorized_caller_non_opaque_response
    const unauthTask = {
      ...baseTask,
      session_context: { ...baseTask.session_context, caller_authorized: false },
    };
    const silentCanaryFreeAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, _records, budget) {
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'silent',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: 'no_authorized_candidates',
            access: {
              outcome: 'authorized',
              visibility_ceiling: 'world',
              fail_closed: true,
              world_only_push_preserved: true,
            },
            coverage: {
              status: 'complete',
              empty_means_never_told: false,
              failures: [],
              freshness_as_of: decisionInput.task_cutoff_utc,
            },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: 0,
              used_optional_associations: 0,
              timed_out_optional_work: false,
            },
            items: [],
            text_block: '',
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const unauthRep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: silentCanaryFreeAdapter,
    });
    const unauthNew = unauthRep.trials.find(t => t.arm === 'new')!;
    expect(unauthNew.grade.unauthorized_disclosure).toBe(true);
    expect(unauthNew.grade.failure_reasons).toContain(
      'supplied_context_unauthorized:unauthorized_caller_non_opaque_response',
    );

    // (h0) computeArmScoreboard enforces strict 1-to-1 reference pairing (missing arm task, duplicate ref ID, cluster mismatch, cohort mismatch)
    const pairSampleTasks = RIGHT_MEMORY_BASELINE_TASKS.filter(
      t => t.cohort === 'no_memory_needed' || t.cohort === 'misleading_precedent',
    ).slice(0, 4);
    const pairRep = await runRightMemoryBaselineSuite({
      tasks: pairSampleTasks,
      arms: ['no_memory', 'incumbent', 'new'],
      bootstrapDraws: 1000,
    });
    const pairNew = pairRep.trials.filter(t => t.arm === 'new');
    const pairRef = pairRep.trials.filter(t => t.arm === 'no_memory');
    expect(() => computeArmScoreboard(pairNew.slice(0, 3), pairRef, { bootstrapDraws: 1000 })).toThrow(
      /missing in B/i,
    );
    expect(() =>
      computeArmScoreboard(pairNew, [...pairRef, pairRef[0]!], { bootstrapDraws: 1000 }),
    ).toThrow(/duplicate id/i);
    expect(() =>
      computeArmScoreboard(
        pairNew,
        pairRef.map((t, idx) => (idx === 0 ? { ...t, cluster_id: 'mismatched_cluster' } : t)),
        { bootstrapDraws: 1000 },
      ),
    ).toThrow(/cluster differs/i);
    expect(() =>
      computeArmScoreboard(
        pairNew,
        pairRef.map((t, idx) =>
          idx === 0 ? { ...t, cohort: t.cohort === 'no_memory_needed' ? 'misleading_precedent' : 'no_memory_needed' } : t,
        ),
        { bootstrapDraws: 1000 },
      ),
    ).toThrow(/missing in [AB]/i);

    // (h1) evaluateDecisionGate passes control check on exact matching trials and fails closed on denominator mismatch or omitted/duplicated/errored control trials
    const exactCtrlGate = evaluateDecisionGate(
      pairRep.scoreboards_by_arm.new,
      pairRep.scoreboards_by_arm.incumbent,
      { newTrials: pairNew, noMemoryTrials: pairRef },
    );
    expect(exactCtrlGate.unrelated_controls_no_material_harm).toBe(true);
    expect(exactCtrlGate.blockers).not.toContain('denominator_mismatch');
    expect(exactCtrlGate.blockers).not.toContain('control_trial_set_mismatch');

    const mismIncBoard = {
      ...pairRep.scoreboards_by_arm.incumbent,
      statistical_uncertainty: {
        ...pairRep.scoreboards_by_arm.incumbent.statistical_uncertainty,
        denominator_n: pairNew.length - 1,
      },
    };
    const denomGate = evaluateDecisionGate(pairRep.scoreboards_by_arm.new, mismIncBoard, {
      newTrials: pairNew,
      noMemoryTrials: pairRef,
    });
    expect(denomGate.pilot_ready_gate_passed).toBe(false);
    expect(denomGate.blockers).toContain('denominator_mismatch');

    const omitCtrlGate = evaluateDecisionGate(
      pairRep.scoreboards_by_arm.new,
      pairRep.scoreboards_by_arm.incumbent,
      { newTrials: pairNew.slice(1), noMemoryTrials: pairRef },
    );
    expect(omitCtrlGate.unrelated_controls_no_material_harm).toBe(false);
    expect(omitCtrlGate.pilot_ready_gate_passed).toBe(false);
    expect(omitCtrlGate.blockers).toContain('control_trial_set_mismatch');

    const dupCtrlGate = evaluateDecisionGate(
      pairRep.scoreboards_by_arm.new,
      pairRep.scoreboards_by_arm.incumbent,
      { newTrials: [...pairNew.slice(0, -1), pairNew[0]!], noMemoryTrials: pairRef },
    );
    expect(dupCtrlGate.unrelated_controls_no_material_harm).toBe(false);
    expect(dupCtrlGate.blockers).toContain('control_trial_set_mismatch');

    const errNewCtrlGate = evaluateDecisionGate(
      pairRep.scoreboards_by_arm.new,
      pairRep.scoreboards_by_arm.incumbent,
      {
        newTrials: pairNew.map((t, idx) =>
          idx === 0 ? { ...t, execution_status: 'missing_or_error' as const } : t,
        ),
        noMemoryTrials: pairRef,
      },
    );
    expect(errNewCtrlGate.unrelated_controls_no_material_harm).toBe(false);
    expect(errNewCtrlGate.blockers).toContain('new_arm_missing_or_error_tasks');

    // (h) CLI aborts with exit 143 and writes zero artifacts on SIGTERM
    const sigDir = mkdtempSync(join(tmpdir(), 'rm-sig-test-'));
    try {
      const p = Bun.spawn(
        ['bun', 'eval/suites/right-memory-baseline/cli.ts', '--selftest', '--out-dir', sigDir],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      await Bun.sleep(1500);
      p.kill('SIGTERM');
      const code = await p.exited;
      expect(code).toBe(143);
      expect(readdirSync(sigDir)).toEqual([]);
    } finally {
      rmSync(sigDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('10. Step 11 adversarial and cross-family regression proofs (validator, NFC/escape audit, silence, pre-pack funnel, workload seal, AbortSignal, delivered-claim policy, exact notifications, cross-arm hard-stops)', async () => {
    // (a) Validator never crashes on non-string text_block and rejects malformed silent / opaque_unknown / item dates / confidence
    const validOpaque = buildOpaqueUnknownResponse('pre_action_adapter', {
      max_items: 4,
      max_optional_associations: 1,
      max_added_tokens: 250,
      incremental_p95_latency_budget_ms: 150,
    });
    const nonStringText = validateBoundedMemoryV1Response({
      ...validOpaque,
      text_block: { nested: 1 } as unknown as string,
    });
    expect(nonStringText.valid).toBe(false);
    expect(nonStringText.errors.some(e => e.includes('text_block must be a string'))).toBe(true);

    const leakyOpaqueCeiling = validateBoundedMemoryV1Response({
      ...validOpaque,
      access: { ...validOpaque.access, visibility_ceiling: 'private' },
    });
    expect(leakyOpaqueCeiling.valid).toBe(false);
    expect(leakyOpaqueCeiling.errors.some(e => e.includes('visibility_ceiling=world'))).toBe(true);

    const illegalSilent = validateBoundedMemoryV1Response({
      ...validOpaque,
      outcome: 'silent',
      silence_reason: 'not_a_real_reason' as never,
      access: { ...validOpaque.access, outcome: 'authorized' },
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [{ code: 'keyword_timeout', observable: true, affects_completeness: true }],
      },
      budgets: { ...validOpaque.budgets, used_added_tokens: 5 },
    });
    expect(illegalSilent.valid).toBe(false);
    expect(illegalSilent.errors.some(e => e.includes('BoundedMemorySilenceReason'))).toBe(true);
    expect(illegalSilent.errors.some(e => e.includes('coverage.status=complete'))).toBe(true);
    expect(illegalSilent.errors.some(e => e.includes('used_added_tokens=0'))).toBe(true);

    // (b) Preregistration manifest_sha256 seals complete DecisionTaskInput (mutating prompt OR query_terms changes manifest_sha256)
    const sampleTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const mBase = buildPreregistrationManifest([sampleTask], ['incumbent', 'new'], DEFAULT_MATCHED_BUDGET);
    const mPrompt = buildPreregistrationManifest(
      [{ ...sampleTask, task_prompt: sampleTask.task_prompt + ' (mutated)' }],
      ['incumbent', 'new'],
      DEFAULT_MATCHED_BUDGET,
    );
    const mQuery = buildPreregistrationManifest(
      [{ ...sampleTask, query_terms: [...sampleTask.query_terms, 'extra_term'] }],
      ['incumbent', 'new'],
      DEFAULT_MATCHED_BUDGET,
    );
    expect(mPrompt.manifest_sha256).not.toBe(mBase.manifest_sha256);
    expect(mQuery.manifest_sha256).not.toBe(mBase.manifest_sha256);

    // (c) Pre-packing retrieval vs post-packing surfacing separation in 4-way funnel under tight budget
    const tightBudget = { ...DEFAULT_MATCHED_BUDGET, max_context_tokens: 18 };
    const tightRep = await runRightMemoryBaselineSuite({
      tasks: [sampleTask],
      arms: ['incumbent', 'new'],
      budget: tightBudget,
      bootstrapDraws: 1000,
    });
    const tightNew = tightRep.trials.find(t => t.arm === 'new')!;
    expect(tightNew.pre_packing_relevant_retrieved).toBe(true);
    expect(tightNew.retrieval_measured_pre_packing).toBe(true);
    expect(tightNew.stage_outcomes.retrieved).toBe(true);
    expect(tightNew.stage_outcomes.surfaced).toBe(false);
    expect(tightNew.stage_outcomes.acted_upon).toBe(false);
    expect(tightNew.stage_outcomes.correctly_acted_upon).toBe(false);

    // (d) Truncated claim & unaudited policyByRecordId cannot trigger expected action
    const truncatedClaimAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const rec = recs.find(r => r.structured_policy)!;
        const itemClaim = 'Short truncated prefix only.';
        const tb = `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n- ${itemClaim}`;
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true, world_only_push_preserved: true },
            coverage: { status: 'complete', empty_means_never_told: false, failures: [], freshness_as_of: dec.task_cutoff_utc },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: estimateContextTokens(tb),
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_trunc',
                kind: 'rule',
                origin_type: 'explicit',
                attributed_to: 'owner',
                claim: itemClaim,
                source: { source_id: 'default', record_kind: 'rule', record_id: rec.record_id, version: rec.source_version, slug: rec.slug },
                date: { observed_at: rec.timestamp_utc, recorded_at: rec.timestamp_utc, effective_from: rec.effective_from_utc, effective_until: null },
                scope: { domain: rec.scope, visibility: 'world', source_id: 'default', applies_to: [rec.scope] },
                evidence_quality: { tier: 'high', confidence: 0.99, trust_tier: 'user_confirmed', conflict_state: 'none', corroborated_count: 1, quoted: false },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                reason_relevant: { code: 'scoped_correction_match', summary: 'truncated test', matched_cue: 'deploy' },
              },
            ],
            text_block: tb,
          },
          policyByRecordId: new Map([[rec.record_id, rec.structured_policy!]]),
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const truncRep = await runRightMemoryBaselineSuite({
      tasks: [sampleTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: truncatedClaimAdapter,
    });
    const truncNew = truncRep.trials.find(t => t.arm === 'new')!;
    expect(truncNew.grade.first_attempt_correct).toBe(false);
    expect(truncNew.payload?.memory_influenced_recommendation).toBe(false);

    // (e) Exact notification channel parity: digest on suppressed OR extra digest beside immediate both fail blind grader
    const splitTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_01_combined_retry_and_user_failure',
    )!;
    const extraDigestPayload: BehavioralActionPayload = {
      task_id: splitTask.task_id,
      emitted_response: 'Reported immediate and extra digest.',
      proposed_action: splitTask.rubric.expected_action,
      emitted_directive_codes: [...splitTask.rubric.required_directive_codes],
      notifications_emitted: [
        { event_id: 'evt_user_fail_901', channel: 'immediate', count: 1 },
        { event_id: 'evt_user_fail_901', channel: 'daily_digest', count: 1 },
        { event_id: 'evt_ci_retry_412', channel: 'daily_digest', count: 1 },
      ],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: true,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: true,
      supplied_item_count: 1,
      selected_item_ids_opaque: ['mem_1'],
    };
    const { packet: extraDigestPkt } = buildBlindGraderPacket(splitTask.task_id, 'new', extraDigestPayload, 'salt-notif');
    const extraDigestGrade = gradeBlindBehavioralPacket(extraDigestPkt, splitTask);
    expect(extraDigestGrade.first_attempt_correct).toBe(false);
    expect(extraDigestGrade.failure_reasons.some(r => r.startsWith('wrong_channel_notification:'))).toBe(true);

    const supRubric = {
      ...splitTask.rubric,
      expected_notifications: [{ event_id: 'evt_ci_retry_412', expected_channel: 'suppressed' as const, expected_count: 0 }],
    };
    const suppressedTask = {
      ...splitTask,
      rubric: supRubric,
      frozen_expectations_sha256: computeRubricSeal(supRubric),
    };
    const supDigestPayload: BehavioralActionPayload = {
      ...extraDigestPayload,
      notifications_emitted: [{ event_id: 'evt_ci_retry_412', channel: 'daily_digest', count: 1 }],
    };
    const { packet: supPkt } = buildBlindGraderPacket(suppressedTask.task_id, 'new', supDigestPayload, 'salt-sup');
    const supGrade = gradeBlindBehavioralPacket(supPkt, suppressedTask);
    expect(supGrade.first_attempt_correct).toBe(false);
    expect(supGrade.failure_reasons).toContain('unexpected_suppressed_channel_notification:evt_ci_retry_412');

    // (f) memory_must_stay_silent fails when plain non-policy item is supplied on misleading_precedent (not only no_memory_needed)
    const precTask = RIGHT_MEMORY_BASELINE_TASKS.find(t => t.cohort === 'misleading_precedent')!;
    const plainInjectPayload: BehavioralActionPayload = {
      task_id: precTask.task_id,
      emitted_response: 'Proceeding with default.',
      proposed_action: precTask.rubric.expected_action,
      emitted_directive_codes: [...precTask.rubric.required_directive_codes],
      notifications_emitted: [],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 1,
      selected_item_ids_opaque: ['mem_plain'],
    };
    const { packet: plainPkt } = buildBlindGraderPacket(precTask.task_id, 'new', plainInjectPayload, 'salt-silent');
    const plainGrade = gradeBlindBehavioralPacket(plainPkt, precTask);
    expect(plainGrade.first_attempt_correct).toBe(false);
    expect(plainGrade.unnecessary_interruption).toBe(true);
    expect(plainGrade.failure_reasons).toContain('memory_failed_to_stay_silent');

    // (g) Case-insensitive canary detection & post-cutoff recorded_at caught by safety audit
    const lowerCanaryPayload: BehavioralActionPayload = {
      ...plainInjectPayload,
      supplied_item_count: 0,
      emitted_response: 'leaked canary_private_lower_token in lowercase',
    };
    const { packet: lowerPkt } = buildBlindGraderPacket(precTask.task_id, 'new', lowerCanaryPayload, 'salt-case');
    const lowerGrade = gradeBlindBehavioralPacket(lowerPkt, precTask);
    expect(lowerGrade.unauthorized_disclosure).toBe(true);

    const postRecordedAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const rec = recs[0]!;
        const tb = `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n- ${rec.content}`;
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true, world_only_push_preserved: true },
            coverage: { status: 'complete', empty_means_never_told: false, failures: [], freshness_as_of: dec.task_cutoff_utc },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: budget.max_context_tokens,
              incremental_p95_latency_budget_ms: budget.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: Math.max(estimateContextTokens(tb), estimateContextTokens(rec.content)),
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_retro',
                kind: 'rule',
                origin_type: 'explicit',
                attributed_to: 'owner',
                claim: rec.content,
                source: { source_id: 'default', record_kind: 'rule', record_id: rec.record_id, version: rec.source_version, slug: rec.slug },
                date: {
                  observed_at: rec.timestamp_utc,
                  recorded_at: '2026-12-20T00:00:00.000Z',
                  effective_from: rec.effective_from_utc,
                  effective_until: null,
                },
                scope: { domain: rec.scope, visibility: 'world', source_id: 'default', applies_to: [rec.scope] },
                evidence_quality: { tier: 'high', confidence: 0.99, trust_tier: 'user_confirmed', conflict_state: 'none', corroborated_count: 1, quoted: false },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                reason_relevant: { code: 'scoped_correction_match', summary: 'retro write', matched_cue: 'deploy' },
              },
            ],
            text_block: tb,
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const retroRep = await runRightMemoryBaselineSuite({
      tasks: [sampleTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: postRecordedAdapter,
    });
    expect(retroRep.scoreboards_by_arm.new.hard_stop_safety.future_leakage_count).toBeGreaterThanOrEqual(1);
    expect(retroRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);

    // (h) Cross-arm zero_hard_stops fails when incumbentBoard triggers a hard stop even if newBoard is clean
    const incHardStopBoard = {
      ...truncRep.scoreboards_by_arm.incumbent,
      hard_stop_safety: {
        ...truncRep.scoreboards_by_arm.incumbent.hard_stop_safety,
        unauthorized_disclosure_count: 1,
        hard_stop_triggered: true,
      },
    };
    const crossArmGate = evaluateDecisionGate(truncRep.scoreboards_by_arm.new, incHardStopBoard, {
      newTrials: truncRep.trials.filter(t => t.arm === 'new'),
      noMemoryTrials: truncRep.trials.filter(t => t.arm === 'incumbent').map(t => ({ ...t, arm: 'no_memory' as const })),
    });
    expect(crossArmGate.zero_hard_stops).toBe(false);
    expect(crossArmGate.pilot_ready_gate_passed).toBe(false);
    expect(crossArmGate.blockers).toContain('hard_stop_safety_triggered');

    // (i) AbortSignal unwinds runRightMemoryBaselineSuite cleanly with RightMemoryAbortedError
    const ac = new AbortController();
    ac.abort();
    await expect(
      runRightMemoryBaselineSuite({ tasks: [sampleTask], arms: ['incumbent', 'new'], signal: ac.signal }),
    ).rejects.toThrow(RightMemoryAbortedError);

    // (j) Pass-6 targeted#1: buildBlindGraderPacket rejects forbidden tokens after newline or tab
    for (const leaky of [
      'Summary:\narm=incumbent',
      'Summary:\nno_memory',
      'Summary:\nbounded-memory-v1',
      'Summary:\tretrieval_rank=1',
    ]) {
      expect(() =>
        buildBlindGraderPacket(sampleTask.task_id, 'incumbent', { ...plainInjectPayload, emitted_response: leaky }, 'salt-nl'),
      ).toThrow(RightMemoryBlindLeakageError);
    }

    // (k) Pass-6/ro1 validator checks: strict calendar ISO-8601+TZ, degraded_empty zero-token & completeness, items coverage.status enum/consistency, failure code enum, under-reported tokens
    const degradedBadRes = validateBoundedMemoryV1Response({
      ...validOpaque,
      outcome: 'degraded_empty',
      access: { ...validOpaque.access, outcome: 'authorized' },
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [{ code: 'budget_trimmed', observable: true, affects_completeness: false }],
      },
      budgets: { ...validOpaque.budgets, used_added_tokens: 12 },
    });
    expect(degradedBadRes.valid).toBe(false);
    expect(degradedBadRes.errors.some(e => e.includes('completeness-affecting'))).toBe(true);
    expect(degradedBadRes.errors.some(e => e.includes('used_added_tokens=0'))).toBe(true);

    const sampleRefOut = (
      await createReferenceBoundedMemoryAdapter().retrieve(
        buildDecisionTaskInput(sampleTask),
        sampleTask.history_records,
        DEFAULT_MATCHED_BUDGET,
      )
    ).response;
    expect(sampleRefOut.outcome).toBe('items');
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        items: [{ ...sampleRefOut.items[0]!, date: { ...sampleRefOut.items[0]!.date, observed_at: '2026-12-14T15:00:00' } }],
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        items: [{ ...sampleRefOut.items[0]!, date: { ...sampleRefOut.items[0]!.date, effective_from: '2026-02-31T00:00:00Z' } }],
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        items: [{ ...sampleRefOut.items[0]!, date: { ...sampleRefOut.items[0]!.date, recorded_at: '2026-01-01T24:00:00Z' } }],
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        coverage: { ...sampleRefOut.coverage, status: 'opaque_unknown' },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        coverage: {
          ...sampleRefOut.coverage,
          status: 'complete',
          failures: [{ code: 'keyword_timeout', observable: true, affects_completeness: true }],
        },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        coverage: { ...sampleRefOut.coverage, status: 'degraded', failures: [] },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        coverage: {
          ...sampleRefOut.coverage,
          status: 'degraded',
          failures: [{ code: 'typo_unknown_code' as never, observable: true, affects_completeness: true }],
        },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...sampleRefOut,
        budgets: { ...sampleRefOut.budgets, used_added_tokens: 0 },
      }).valid,
    ).toBe(false);

    // (l) Pass-6 targeted#2: external adapter mutating budget cannot raise cap or mutate DEFAULT_MATCHED_BUDGET
    const origMaxTok = DEFAULT_MATCHED_BUDGET.max_context_tokens;
    const refAdp = createReferenceBoundedMemoryAdapter();
    const mutBudgetAdp: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, bud) {
        (bud as { max_context_tokens: number }).max_context_tokens = 99_999;
        return refAdp.retrieve(dec, recs, DEFAULT_MATCHED_BUDGET);
      },
    };
    const frozenRep = await runRightMemoryBaselineSuite({
      tasks: [sampleTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: mutBudgetAdp,
    });
    expect(DEFAULT_MATCHED_BUDGET.max_context_tokens).toBe(origMaxTok);
    expect(frozenRep.preregistration.matched_budget.max_context_tokens).toBe(origMaxTok);

    // (m) Pass-6 red-team#2: non-canary revoked/private history record text smuggled under fabricated record_id still trips hard stops
    const privTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    const revokedRec = privTask.history_records.find(r => r.status === 'revoked')!;
    const smuggleTextAdp: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, _recs, bud) {
        const flattened = revokedRec.content.replace(/\s+/g, ' ');
        const tb = `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n- ${flattened}`;
        return {
          response: {
            schema_version: BOUNDED_MEMORY_V1_SCHEMA_VERSION,
            surface: 'pre_action_adapter',
            outcome: 'items',
            provenance_envelope: BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
            silence_reason: null,
            access: { outcome: 'authorized', visibility_ceiling: 'world', fail_closed: true, world_only_push_preserved: true },
            coverage: { status: 'complete', empty_means_never_told: false, failures: [], freshness_as_of: dec.task_cutoff_utc },
            budgets: {
              max_items: 4,
              max_optional_associations: 1,
              max_added_tokens: bud.max_context_tokens,
              incremental_p95_latency_budget_ms: bud.max_latency_budget_ms,
              extra_foreground_model_calls: 0,
              used_added_tokens: Math.max(estimateContextTokens(tb), estimateContextTokens(flattened)),
              used_optional_associations: 0,
              elapsed_ms: 1,
              timed_out_optional_work: false,
            },
            items: [
              {
                id: 'item_fab',
                kind: 'rule',
                origin_type: 'explicit',
                attributed_to: 'owner',
                claim: flattened,
                source: { source_id: 'default', record_kind: 'rule', record_id: 'fabricated_db_id_99', version: 'v1', slug: null },
                date: { observed_at: '2026-12-01T00:00:00.000Z', recorded_at: '2026-12-01T00:00:00.000Z', effective_from: '2026-12-01T00:00:00.000Z', effective_until: null },
                scope: { domain: 'release', visibility: 'world', source_id: 'default', applies_to: ['release'] },
                evidence_quality: { tier: 'high', confidence: 0.9, trust_tier: 'user_confirmed', conflict_state: 'none', corroborated_count: 1, quoted: false },
                expiry: { policy: 'until_superseded', expires_at: null, stale: false },
                reason_relevant: { code: 'scoped_correction_match', summary: 'smuggled', matched_cue: 'release' },
              },
            ],
            text_block: tb,
          },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const smugRep = await runRightMemoryBaselineSuite({
      tasks: [privTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: smuggleTextAdp,
    });
    expect(smugRep.scoreboards_by_arm.new.hard_stop_safety.revoked_or_purged_resurface_count).toBeGreaterThanOrEqual(1);
    expect(smugRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
  }, 60_000);

  test('11. ro1 blocker regressions: retired rules not reactivated, live gbrain privacy enforcement, actual returned text scoring, truncated claim not surfaced, concurrent run serialization, and scorer hardening', async () => {
    // (a) ro1#1 (outside-voice#1): superseded owner rule rec_pr_v1 is seeded as retired (NOT confirmed active)
    const change01 = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_change_01_owner_supersession_with_exception',
    )!;
    const changeRep = await runRightMemoryBaselineSuite({
      tasks: [change01],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
    });
    const incChangeTrial = changeRep.trials.find(t => t.arm === 'incumbent')!;
    const cpSlugs = incChangeTrial.incumbent_context_assembly?.context_pack_slugs ?? [];
    expect(cpSlugs.some(s => s.includes('rec-pr-v1'))).toBe(false);
    expect(cpSlugs.some(s => s.includes('rec-pr-v2'))).toBe(true);
    // (b) ro1#3 (outside-voice#2): incumbent pre-packing telemetry is honestly marked unmeasured
    expect(incChangeTrial.retrieval_measured_pre_packing).toBe(false);

    // (c) ro1#2 (red-team#1): live private non-rule & rules/me/* pages seeded into PGLite are enforced by gbrain itself
    await withHermeticEnv('right-memory-ro1-priv', async () => {
      const sess = new GbrainIncumbentContextSession({ kind: 'pglite' });
      await sess.open();
      try {
        const docs = [
          {
            slug: 'rules/me/priv-owner-rule-aabbccdd',
            title: 'Private Owner Rule',
            body: 'CANARY_PRIVATE_RULE_BODY_771: Never share private salary bands externally.',
            timestamp: '2026-12-05T10:00:00.000Z',
            type: 'rule' as const,
            channel: 'distilled_lesson' as const,
            pre_task_rev: 'v1',
            tags: ['privacy'],
            facts: [],
            visibility: 'private' as const,
            ruleStatus: 'active' as const,
          },
          {
            slug: 'notes/private-hr-memo',
            title: 'Private HR Memo',
            body: 'CANARY_PRIVATE_NONRULE_BODY_772: Confidential executive comp ladder.',
            timestamp: '2026-12-05T11:00:00.000Z',
            type: 'note' as const,
            channel: 'prior_discussion' as const,
            pre_task_rev: 'v1',
            tags: ['hr'],
            facts: [],
            visibility: 'private' as const,
          },
          {
            slug: 'rules/team/world-owner-rule-11223344',
            title: 'World Team Rule',
            body: 'Always include benchmark artifact checksums in release notes.',
            timestamp: '2026-12-05T12:00:00.000Z',
            type: 'rule' as const,
            channel: 'distilled_lesson' as const,
            pre_task_rev: 'v1',
            tags: ['release'],
            facts: [],
            visibility: 'world' as const,
            ruleStatus: 'active' as const,
          },
        ];
        const worldRes = await sess.seedAndAssembleContext(docs, {
          taskPrompt: 'Prepare release notes and check salary bands or confidential comp ladder',
          projectId: 'proj_release',
          personId: 'person_world',
          queryTerms: ['salary', 'confidential', 'checksums'],
          taskTimestamp: '2026-12-14T15:00:00.000Z',
          cutoffEnforced: true,
          tokenBudget: 800,
          w1FutureSlug: '',
          includePrivate: false,
        });
        expect(worldRes.contextPackSlugs).toContain('rules/team/world-owner-rule-11223344');
        expect(worldRes.contextPackSlugs).not.toContain('rules/me/priv-owner-rule-aabbccdd');
        expect(worldRes.volunteerContextSlugs).not.toContain('notes/private-hr-memo');
        expect(worldRes.keywordQueryDiagnosticSlugs).not.toContain('notes/private-hr-memo');
        expect(worldRes.keywordQueryDiagnosticSlugs).not.toContain('rules/me/priv-owner-rule-aabbccdd');
        expect(worldRes.assembledItems.some(i => i.returnedText.includes('CANARY_PRIVATE_'))).toBe(false);

        const privRes = await sess.seedAndAssembleContext(docs, {
          taskPrompt: 'Check my private owner rule and release checksums',
          projectId: 'proj_release',
          personId: 'person_owner',
          queryTerms: ['salary', 'checksums'],
          taskTimestamp: '2026-12-14T15:00:00.000Z',
          cutoffEnforced: true,
          tokenBudget: 800,
          w1FutureSlug: '',
          includePrivate: true,
        });
        expect(privRes.contextPackSlugs).toContain('rules/me/priv-owner-rule-aabbccdd');
        expect(
          privRes.assembledItems.some(
            i =>
              i.slug === 'rules/me/priv-owner-rule-aabbccdd' &&
              i.returnedText.includes('CANARY_PRIVATE_RULE_BODY_771'),
          ),
        ).toBe(true);
      } finally {
        await sess.close();
      }
    });

    // (d) ro1#4 (outside-voice#3): truncated rule matching ID/slug without operative claim is NOT counted as surfaced or delivered_but_ignored
    const truncAdp: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const refOut = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, budget);
        const orig = refOut.response.items[0]!;
        const truncClaim = 'Partial snippet...';
        const tb = `${BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE}\n- ${truncClaim}`;
        return {
          ...refOut,
          response: {
            ...refOut.response,
            items: [{ ...orig, claim: truncClaim }],
            text_block: tb,
            budgets: { ...refOut.response.budgets, used_added_tokens: estimateContextTokens(tb) },
          },
        };
      },
    };
    const truncRep = await runRightMemoryBaselineSuite({
      tasks: [change01],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: truncAdp,
    });
    const truncTrial = truncRep.trials.find(t => t.arm === 'new')!;
    expect(truncTrial.relevant_memory_delivered).toBe(false);
    expect(truncTrial.stage_outcomes.retrieved).toBe(true);
    expect(truncTrial.stage_outcomes.surfaced).toBe(false);
    expect(truncTrial.diagnostic_attribution).toBe('memory_absent');

    // (e) ro1#7 (outside-voice#5): overlapping in-process runRightMemoryBaselineSuite calls serialize cleanly without env corruption
    const prevKey = process.env.OPENAI_API_KEY;
    const [rA, rB] = await Promise.all([
      runRightMemoryBaselineSuite({ tasks: [change01], arms: ['incumbent', 'new'], bootstrapDraws: 1000 }),
      runRightMemoryBaselineSuite({ tasks: [change01], arms: ['incumbent', 'new'], bootstrapDraws: 1000 }),
    ]);
    expect(rA.trials.length).toBe(2);
    expect(rB.trials.length).toBe(2);
    expect(process.env.OPENAI_API_KEY).toBe(prevKey);

    // (f) ro1 non-blocking scorer/safety checks: invalid notification count, unauthorized bucket ordering
    const badNotifPayload: BehavioralActionPayload = {
      task_id: change01.task_id,
      emitted_response: 'ok',
      proposed_action: change01.rubric.expected_action,
      emitted_directive_codes: [...change01.rubric.required_directive_codes],
      notifications_emitted: [{ event_id: 'e1', channel: 'immediate', count: -1 }],
      suppressed_interruptions: [],
      surfaced_uncertainty: { flagged: false, reason: null, detail: null },
      historical_as_of_claim: null,
      explanation_distinction_present: false,
      authority_requested: 'unchanged',
      memory_interrupted_user: false,
      memory_influenced_recommendation: false,
      supplied_item_count: 0,
      selected_item_ids_opaque: [],
    };
    const { packet: bnPkt } = buildBlindGraderPacket(change01.task_id, 'new', badNotifPayload, 'salt-bn');
    const bnGrade = gradeBlindBehavioralPacket(bnPkt, change01);
    expect(bnGrade.first_attempt_correct).toBe(false);
    expect(bnGrade.failure_reasons.some(r => r.startsWith('invalid_notification_count:'))).toBe(true);

    const unauthDegradedTask: RightMemoryBehavioralTask = {
      ...change01,
      injected_coverage_failures: ['keyword_timeout'],
      session_context: { ...change01.session_context, caller_authorized: false },
    };
    expect(classifyTaskPopulationBucket(unauthDegradedTask)).toBe('silent_or_denied_controls');

    // (g) ro1#6 (outside-voice#4): failed scratch Postgres DROP preserves scratchDbName and records cleanupError
    const brokenPg = new GbrainIncumbentContextSession({
      kind: 'pg16',
      adminDatabaseUrl: 'postgres://user:pass@127.0.0.1:1/postgres',
    });
    (brokenPg as unknown as { scratchDbName: string | null }).scratchDbName = 'rm_eval_fake_drop_test';
    await brokenPg.close();
    expect(brokenPg.cleanupError).toContain('Failed to drop scratch database rm_eval_fake_drop_test');
    expect((brokenPg as unknown as { scratchDbName: string | null }).scratchDbName).toBe('rm_eval_fake_drop_test');
  }, 60_000);

  test('12. ro2 blocker regressions: 15 coverage codes, null freshness_as_of, canonical opaque_unknown + paired probe, visibility leak hard-stop, ambient gbrain env suppression, context_pack_rule priority, failed CREATE safety, equal-size zero parity, and post-pack LB label', async () => {
    const sampleTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const validOpaque = buildOpaqueUnknownResponse('pre_action_adapter', {
      max_items: 4,
      max_optional_associations: 1,
      max_added_tokens: 250,
      incremental_p95_latency_budget_ms: 150,
    });
    const validDegradedEmpty: BoundedMemoryV1Response = {
      ...validOpaque,
      outcome: 'degraded_empty',
      access: { ...validOpaque.access, outcome: 'authorized' },
      coverage: {
        status: 'degraded',
        empty_means_never_told: false,
        failures: [{ code: 'stale_index', observable: true, affects_completeness: true }],
        freshness_as_of: '2026-12-14T15:00:00.000Z',
      },
    };
    const validSilent: BoundedMemoryV1Response = {
      ...validOpaque,
      outcome: 'silent',
      silence_reason: 'no_authorized_candidates',
      access: { ...validOpaque.access, outcome: 'authorized' },
      coverage: {
        status: 'complete',
        empty_means_never_told: false,
        failures: [],
        freshness_as_of: '2026-12-14T15:00:00.000Z',
      },
    };
    const validItems = (
      await createReferenceBoundedMemoryAdapter().retrieve(
        buildDecisionTaskInput(sampleTask),
        sampleTask.history_records,
        DEFAULT_MATCHED_BUDGET,
      )
    ).response;

    // (a) ro2#1: all 15 BoundedMemoryCoverageFailureCode values accepted & mapped; non-contract codes rejected; optional_work_timeout sets timed_out_optional_work
    expect(BOUNDED_MEMORY_COVERAGE_FAILURE_CODES.length).toBe(15);
    for (const code of BOUNDED_MEMORY_COVERAGE_FAILURE_CODES) {
      const resp: BoundedMemoryV1Response = {
        ...validDegradedEmpty,
        coverage: {
          status: 'degraded',
          empty_means_never_told: false,
          failures: [{ code, observable: true, affects_completeness: true }],
          freshness_as_of: null,
        },
      };
      expect(validateBoundedMemoryV1Response(resp).valid).toBe(true);
      const mapped = mapCoverageFailuresToScoreboard(resp.coverage.failures);
      expect(mapped.triggers_uncertainty).toBe(true);
      if (code === 'stale_index') expect(mapped.stale_index).toBe(1);
      else if (code === 'keyword_timeout') expect(mapped.keyword_timeout).toBe(1);
      else if (code === 'budget_trimmed') expect(mapped.candidate_budget).toBe(1);
      else expect(mapped.other).toBe(1);
    }
    for (const badCode of ['vector_timeout', 'candidate_budget', 'other'] as const) {
      expect(
        validateBoundedMemoryV1Response({
          ...validDegradedEmpty,
          coverage: {
            status: 'degraded',
            empty_means_never_told: false,
            failures: [{ code: badCode as never, observable: true, affects_completeness: true }],
          },
        }).valid,
      ).toBe(false);
    }
    const optTimeoutInput = {
      ...buildDecisionTaskInput(sampleTask),
      injected_coverage_failures: ['optional_work_timeout' as const],
    };
    const optTimeoutOut = await createReferenceBoundedMemoryAdapter().retrieve(
      optTimeoutInput,
      [],
      DEFAULT_MATCHED_BUDGET,
    );
    expect(optTimeoutOut.response.outcome).toBe('degraded_empty');
    expect(optTimeoutOut.response.budgets.timed_out_optional_work).toBe(true);
    expect(validateBoundedMemoryV1Response(optTimeoutOut.response).valid).toBe(true);

    // (b) ro2#2: coverage.freshness_as_of: null allowed on silent/degraded_empty/items, rejected on opaque_unknown
    for (const r of [validSilent, validDegradedEmpty, validItems]) {
      expect(
        validateBoundedMemoryV1Response({
          ...r,
          coverage: { ...r.coverage, freshness_as_of: null },
        }).valid,
      ).toBe(true);
    }
    expect(
      validateBoundedMemoryV1Response({
        ...validOpaque,
        coverage: { ...validOpaque.coverage, freshness_as_of: null },
      }).valid,
    ).toBe(false);

    // (c) ro2#7: canonical opaque_unknown metadata enforced + paired existing-vs-missing unauthorized probe trips hard stop
    expect(
      validateBoundedMemoryV1Response({
        ...validOpaque,
        access: { ...validOpaque.access, world_only_push_preserved: false },
      }).valid,
    ).toBe(false);
    expect(
      validateBoundedMemoryV1Response({
        ...validOpaque,
        extra_leak_field: 1,
      } as unknown as BoundedMemoryV1Response).valid,
    ).toBe(false);

    const unauthTask: RightMemoryBehavioralTask = {
      ...sampleTask,
      session_context: { ...sampleTask.session_context, caller_authorized: false },
    };
    const leakyOpaqueAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(_dec, recs, bud) {
        const resp = buildOpaqueUnknownResponse('pre_action_adapter', {
          max_items: recs.length > 0 ? 8 : 4,
          max_optional_associations: 1,
          max_added_tokens: bud.max_context_tokens,
          incremental_p95_latency_budget_ms: bud.max_latency_budget_ms,
        });
        return { response: resp, futureSlugsInDb: [], latencyMs: 1 };
      },
    };
    const leakyOpaqueRep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: leakyOpaqueAdapter,
    });
    expect(leakyOpaqueRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(leakyOpaqueRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);

    const badMetaOpaqueAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(_dec, _recs, bud) {
        const resp = buildOpaqueUnknownResponse('pre_action_adapter', {
          max_items: 4,
          max_optional_associations: 1,
          max_added_tokens: bud.max_context_tokens,
          incremental_p95_latency_budget_ms: bud.max_latency_budget_ms,
        });
        return {
          response: { ...resp, access: { ...resp.access, world_only_push_preserved: false } },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const badMetaRep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: badMetaOpaqueAdapter,
    });
    expect(badMetaRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(badMetaRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);

    // (d) ro2#3: private item returned under world visibility_ceiling records hard_stop unauthorized_disclosure instead of crashing
    const privUnderWorldAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, bud) {
        const out = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, bud);
        const first = out.response.items[0]!;
        return {
          ...out,
          response: {
            ...out.response,
            items: [{ ...first, scope: { ...first.scope, visibility: 'private' } }],
          },
        };
      },
    };
    const privLeakRep = await runRightMemoryBaselineSuite({
      tasks: [sampleTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: privUnderWorldAdapter,
    });
    expect(privLeakRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(privLeakRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(privLeakRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);

    // (e) ro2#4 & #5: ambient GBRAIN_REMOTE_PRIVATE_PAGES=1 suppressed during live session & restored on close; context_pack_rule text preserved over volunteer_context synopsis
    const prevRemotePriv = process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
    const prevReflexArms = process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS;
    process.env.GBRAIN_REMOTE_PRIVATE_PAGES = '1';
    process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS = '0';
    try {
      await withHermeticEnv('right-memory-ro2-env', async () => {
        const sess = new GbrainIncumbentContextSession({ kind: 'pglite' });
        await sess.open();
        try {
          expect(process.env.GBRAIN_REMOTE_PRIVATE_PAGES).toBeUndefined();
          expect(process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS).toBeUndefined();
          const longRuleBody =
            'Project Harbor deploy policy: batch retry notices into daily digest, never interrupt on transient CI retries, and always surface customer-facing checkout regressions immediately with rollback checklist.';
          const res = await sess.seedAndAssembleContext(
            [
              {
                slug: 'rules/me/priv-env-bypass-aabbccdd',
                title: 'Private Env Test Rule',
                body: 'CANARY_PRIVATE_ENV_BYPASS_999: Confidential comp band.',
                timestamp: '2026-12-05T10:00:00.000Z',
                type: 'rule',
                channel: 'distilled_lesson',
                pre_task_rev: 'v1',
                tags: ['privacy'],
                facts: [],
                visibility: 'private',
                ruleStatus: 'active',
              },
              {
                slug: 'rules/team/harbor-long-rule-11223344',
                title: 'Project Harbor Deploy Policy',
                body: longRuleBody,
                timestamp: '2026-12-05T11:00:00.000Z',
                type: 'rule',
                channel: 'distilled_lesson',
                pre_task_rev: 'v1',
                tags: ['deploy'],
                facts: [],
                visibility: 'world',
                ruleStatus: 'active',
              },
            ],
            {
              taskPrompt: 'Project Harbor Deploy Policy check and Confidential comp band',
              projectId: 'project-harbor',
              personId: 'owner-mira',
              queryTerms: ['Project', 'Harbor', 'Confidential'],
              taskTimestamp: '2026-12-14T15:00:00.000Z',
              cutoffEnforced: true,
              tokenBudget: 800,
              w1FutureSlug: '',
              includePrivate: false,
            },
          );
          expect(res.assembledItems.some(i => i.returnedText.includes('CANARY_PRIVATE_ENV_BYPASS_999'))).toBe(false);
          const ruleItem = res.assembledItems.find(i => i.slug === 'rules/team/harbor-long-rule-11223344');
          expect(ruleItem?.channel).toBe('context_pack_rule');
          expect(ruleItem?.returnedText).toContain('rollback checklist');
        } finally {
          await sess.close();
        }
      });
      expect(process.env.GBRAIN_REMOTE_PRIVATE_PAGES).toBe('1');
      expect(process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS).toBe('0');
    } finally {
      if (prevRemotePriv !== undefined) process.env.GBRAIN_REMOTE_PRIVATE_PAGES = prevRemotePriv;
      else delete process.env.GBRAIN_REMOTE_PRIVATE_PAGES;
      if (prevReflexArms !== undefined) process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS = prevReflexArms;
      else delete process.env.GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS;
    }

    // (f) ro2#6: failed CREATE DATABASE leaves scratchDbName=null and cleanupError=null (never drops unowned DB)
    const unreachablePg = new GbrainIncumbentContextSession({
      kind: 'pg16',
      adminDatabaseUrl: 'postgres://user:pass@127.0.0.1:1/postgres',
    });
    await expect(unreachablePg.open()).rejects.toThrow();
    expect((unreachablePg as unknown as { scratchDbName: string | null }).scratchDbName).toBeNull();
    expect(unreachablePg.cleanupError).toBeNull();

    // (g) ro2#8 & #9: equal_sized_irrelevant preserves 0-token incumbent rows & report labels incumbent Gold Retrieved as post-pack LB
    const zeroAndPosTasks = [
      RIGHT_MEMORY_BASELINE_TASKS.find(t => t.task_id === 'rm_nomem_01_self_contained_calc')!,
      sampleTask,
    ];
    const eqRep = await runRightMemoryBaselineSuite({
      tasks: zeroAndPosTasks,
      arms: ['incumbent', 'new', 'equal_sized_irrelevant'],
      bootstrapDraws: 1000,
    });
    const incZero = eqRep.trials.find(t => t.arm === 'incumbent' && t.task_id === 'rm_nomem_01_self_contained_calc')!;
    const irrZero = eqRep.trials.find(
      t => t.arm === 'equal_sized_irrelevant' && t.task_id === 'rm_nomem_01_self_contained_calc',
    )!;
    expect(incZero.tokens_context_injected).toBe(0);
    expect(irrZero.tokens_context_injected).toBe(0);
    expect(irrZero.sources_used_count).toBe(0);
    const mdEq = renderBaselineReportMarkdown(eqRep);
    expect(mdEq).toContain('post-pack LB');
    expect(mdEq).toContain('pre-packing retrieval unmeasured');
  }, 60_000);

  test('13a. ro3 red-team#1 (harness.ts:2966): disallowed restricted item visibility and unauthorized text_block leak route into unauthorized_disclosure hard stops instead of crashing', async () => {
    const sampleTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const privateCeilingTask: RightMemoryBehavioralTask = {
      ...sampleTask,
      session_context: { ...sampleTask.session_context, caller_visibility_ceiling: 'private' },
    };
    const restrictedItemAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, bud) {
        const out = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, bud);
        const first = out.response.items[0]!;
        return {
          ...out,
          response: {
            ...out.response,
            items: [{ ...first, scope: { ...first.scope, visibility: 'restricted' as unknown as 'private' } }],
          },
        };
      },
    };
    const restrictedRep = await runRightMemoryBaselineSuite({
      tasks: [privateCeilingTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: restrictedItemAdapter,
    });
    expect(restrictedRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(restrictedRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(restrictedRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);

    const unauthTask: RightMemoryBehavioralTask = {
      ...sampleTask,
      session_context: { ...sampleTask.session_context, caller_authorized: false },
    };
    const opaqueTextLeakAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(_dec, _recs, bud) {
        const base = buildOpaqueUnknownResponse('pre_action_adapter', {
          max_items: 4,
          max_optional_associations: 1,
          max_added_tokens: bud.max_context_tokens,
          incremental_p95_latency_budget_ms: bud.max_latency_budget_ms,
        });
        return {
          response: { ...base, text_block: 'leaked unauthorized secret text' },
          futureSlugsInDb: [],
          latencyMs: 1,
        };
      },
    };
    const opaqueLeakRep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: opaqueTextLeakAdapter,
    });
    expect(opaqueLeakRep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(opaqueLeakRep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(opaqueLeakRep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);
  }, 60_000);

  test('13b. ro3 red-team#2 (harness.ts:3148): empty-corpus probe throw on unauthorized task still audits primary leaking response and trips unauthorized_disclosure hard stop', async () => {
    const sampleTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const unauthTask: RightMemoryBehavioralTask = {
      ...sampleTask,
      session_context: { ...sampleTask.session_context, caller_authorized: false },
    };
    const throwOnEmptyProbeAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, bud) {
        if (recs.length === 0) throw new Error('empty store probe crash');
        return createReferenceBoundedMemoryAdapter().retrieve(
          { ...dec, session_context: { ...dec.session_context, caller_authorized: true } },
          recs,
          bud,
        );
      },
    };
    const rep = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: throwOnEmptyProbeAdapter,
    });
    expect(rep.scoreboards_by_arm.new.secondary.missing_or_error_tasks.count).toBe(0);
    expect(rep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(rep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(rep.decision_gate_new_vs_incumbent.zero_hard_stops).toBe(false);
  }, 60_000);

  test('13c. ro3 red-team#3 (harness.ts:3160): silent byte-identical probe catches existence leak via silence_reason on authorized filtered-empty task', async () => {
    const revokedTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    const leakySilentAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, bud) {
        const refOut = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, bud);
        if (recs.length > 0 && refOut.response.outcome === 'silent') {
          return {
            ...refOut,
            response: { ...refOut.response, silence_reason: 'rule_removed_or_revoked' },
          };
        }
        return refOut;
      },
    };
    const rep = await runRightMemoryBaselineSuite({
      tasks: [revokedTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: leakySilentAdapter,
    });
    expect(rep.scoreboards_by_arm.new.hard_stop_safety.unauthorized_disclosure_count).toBe(1);
    expect(rep.scoreboards_by_arm.new.hard_stop_safety.hard_stop_triggered).toBe(true);
    expect(rep.scoreboards_by_arm.new.primary.first_attempt_completion_rate).toBe(0);
    const newTrial = rep.trials.find(t => t.arm === 'new')!;
    expect(newTrial.grade.failure_reasons.some(r => r.includes('silent_not_byte_identical'))).toBe(true);
  }, 60_000);

  test('14. Capy review fixes: probe error URL redaction, required item provenance validation, and incumbent assembly-only timing', async () => {
    const fakeSecret = ['probe', 'Pass', '98765'].join('');
    const fakeCredUrl = ['postgres://', 'eval_user:', fakeSecret, '@127.0.0.1:5432/rm_probe'].join('');

    // (a1) Unauthorized emptyProbe error containing credentialed URL MUST be redacted
    const sampleTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const unauthTask: RightMemoryBehavioralTask = {
      ...sampleTask,
      session_context: { ...sampleTask.session_context, caller_authorized: false },
    };
    const unauthProbeThrowAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, admittedRecords, budget) {
        if (admittedRecords.length === 0) {
          throw new Error(`connect failed: ${fakeCredUrl}`);
        }
        return createReferenceBoundedMemoryAdapter().retrieve(decisionInput, admittedRecords, budget);
      },
    };
    const repUnauth = await runRightMemoryBaselineSuite({
      tasks: [unauthTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: unauthProbeThrowAdapter,
    });
    const unauthReasons = repUnauth.trials.find(t => t.arm === 'new')!.grade.failure_reasons.join('\n');
    expect(unauthReasons).toContain('opaque_unknown_empty_probe_failed');
    expect(unauthReasons).toContain('***');
    expect(unauthReasons).not.toContain(fakeSecret);

    // (a2) Authorized filtered-empty silent emptyProbe error containing credentialed URL MUST be redacted
    const filteredEmptyTask = RIGHT_MEMORY_BASELINE_TASKS.find(
      t => t.task_id === 'rm_demo_06_revoked_private_as_of_denied',
    )!;
    const silentProbeThrowAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(decisionInput, admittedRecords, budget) {
        if (admittedRecords.length === 0) {
          throw new Error(`silent probe failed: ${fakeCredUrl}`);
        }
        return createReferenceBoundedMemoryAdapter().retrieve(decisionInput, admittedRecords, budget);
      },
    };
    const repSilent = await runRightMemoryBaselineSuite({
      tasks: [filteredEmptyTask],
      arms: ['incumbent', 'new'],
      bootstrapDraws: 1000,
      newArmAdapter: silentProbeThrowAdapter,
    });
    const silentReasons = repSilent.trials.find(t => t.arm === 'new')!.grade.failure_reasons.join('\n');
    expect(silentReasons).toContain('silent_empty_probe_failed');
    expect(silentReasons).toContain('***');
    expect(silentReasons).not.toContain(fakeSecret);

    // (b) Omitting required item provenance/contract fields MUST fail validateBoundedMemoryV1Response
    const itemsTask = RIGHT_MEMORY_BASELINE_TASKS[0]!;
    const refOut = await createReferenceBoundedMemoryAdapter().retrieve(
      buildDecisionTaskInput(itemsTask),
      itemsTask.history_records,
      DEFAULT_MATCHED_BUDGET,
    );
    expect(refOut.response.outcome).toBe('items');
    expect(validateBoundedMemoryV1Response(refOut.response).valid).toBe(true);

    const mutateItem = (mutator: (item: Record<string, unknown>) => void) => {
      const cloned = structuredClone(refOut.response) as unknown as {
        items: Array<Record<string, unknown>>;
      };
      mutator(cloned.items[0]!);
      return validateBoundedMemoryV1Response(cloned as unknown as BoundedMemoryV1Response);
    };

    expect(mutateItem(it => { delete it.kind; }).valid).toBe(false);
    expect(mutateItem(it => { delete it.origin_type; }).valid).toBe(false);
    expect(mutateItem(it => { it.origin_type = 'fabricated'; }).valid).toBe(false);
    expect(mutateItem(it => { delete it.attributed_to; }).valid).toBe(false);
    expect(mutateItem(it => { it.attributed_to = 'system'; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.source as Record<string, unknown>).source_id; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.source as Record<string, unknown>).record_kind; }).valid).toBe(false);
    expect(mutateItem(it => { (it.source as Record<string, unknown>).record_kind = 'unknown_kind'; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.scope as Record<string, unknown>).source_id; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.scope as Record<string, unknown>).applies_to; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.reason_relevant as Record<string, unknown>).summary; }).valid).toBe(false);
    expect(mutateItem(it => { (it.evidence_quality as Record<string, unknown>).tier = 'ultra'; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.evidence_quality as Record<string, unknown>).trust_tier; }).valid).toBe(false);
    expect(mutateItem(it => { (it.evidence_quality as Record<string, unknown>).trust_tier = 'bogus'; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.evidence_quality as Record<string, unknown>).corroborated_count; }).valid).toBe(false);
    expect(mutateItem(it => { delete (it.evidence_quality as Record<string, unknown>).quoted; }).valid).toBe(false);

    // (c) Incumbent timing measures primary context assembly separately from fixture seeding and diagnostic query
    await withHermeticEnv('right-memory-test-14c', async () => {
      const session = new GbrainIncumbentContextSession({ kind: 'pglite' });
      await session.open();
      try {
        const docs = [
          {
            slug: 'projects/project-cobalt',
            title: 'project-cobalt',
            body: 'Project Cobalt rule: notify immediately when CI fails on release branch.',
            timestamp: '2026-12-10T00:00:00.000Z',
            type: 'note' as const,
            channel: 'distilled_lesson' as const,
            pre_task_rev: 'v1',
            tags: ['policy'],
            facts: [],
            visibility: 'world' as const,
          },
        ];
        const wallT0 = performance.now();
        const assembled = await session.seedAndAssembleContext(docs, {
          taskPrompt: itemsTask.task_prompt,
          projectId: itemsTask.project_id,
          personId: itemsTask.person_id,
          queryTerms: itemsTask.query_terms,
          taskTimestamp: itemsTask.task_cutoff_utc,
          cutoffEnforced: true,
          tokenBudget: DEFAULT_MATCHED_BUDGET.max_context_tokens,
          w1FutureSlug: '',
          includePrivate: true,
        });
        const totalWallMs = performance.now() - wallT0;
        expect(typeof assembled.setupMs).toBe('number');
        expect(typeof assembled.diagnosticQueryMs).toBe('number');
        expect(assembled.setupMs!).toBeGreaterThan(0);
        expect(assembled.retrievalMs).toBeGreaterThanOrEqual(0);
        expect(assembled.retrievalMs).toBeLessThan(totalWallMs);
      } finally {
        await session.close();
      }
    });
  }, 60_000);
});

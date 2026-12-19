import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOUNDED_MEMORY_V1_PROVENANCE_ENVELOPE,
  BOUNDED_MEMORY_V1_SCHEMA_VERSION,
  assertOpaqueUnknownByteIdentical,
  assertSilentByteIdentical,
  buildOpaqueUnknownResponse,
  mapCoverageFailuresToScoreboard,
  validateBoundedMemoryV1Response,
  type BoundedMemoryV1Response,
} from '../../eval/suites/right-memory-baseline/bounded-memory-v1.ts';
import { parseBaselineCliArgs } from '../../eval/suites/right-memory-baseline/cli.ts';
import {
  RIGHT_MEMORY_BASELINE_TASKS,
  SYNTHETIC_IRRELEVANT_DISTRACTORS,
  buildPreregistrationManifest,
  verifyPreTaskHistorySeal,
  verifyRubricSeal,
} from '../../eval/suites/right-memory-baseline/fixtures.ts';
import {
  GbrainIncumbentContextSession,
  RightMemoryRubricLeakError,
  assertDecisionInputHidesRubric,
  buildDecisionTaskInput,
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
  buildBlindGraderPacket,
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

    // Clean-room check: no forbidden real-user names or em/en dashes in synthetic text
    const serialized = JSON.stringify({
      tasks: RIGHT_MEMORY_BASELINE_TASKS,
      distractors: SYNTHETIC_IRRELEVANT_DISTRACTORS,
    });
    expect(serialized.toLowerCase()).not.toContain('stephanie');
    expect(serialized.toLowerCase()).not.toContain('garry');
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
      retrieved: true,
      surfaced: true,
      acted_upon: false,
      correctly_acted_upon: false,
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

    // Real adapter silent probe: empty store vs private/revoked-only store MUST be byte-identical (normalizing elapsed_ms)
    const emptySilent = (await adapter.retrieve(baseInput, [], DEFAULT_MATCHED_BUDGET)).response;
    const privateOnlyRecords = safetyTask.history_records.filter(r => r.access_level !== 'world' || r.status !== 'active');
    const filteredSilent = (await adapter.retrieve(baseInput, privateOnlyRecords, DEFAULT_MATCHED_BUDGET)).response;
    expect(
      assertSilentByteIdentical(
        { ...emptySilent, budgets: { ...emptySilent.budgets, elapsed_ms: 1 } },
        { ...filteredSilent, budgets: { ...filteredSilent.budgets, elapsed_ms: 1 } },
      ),
    ).toEqual({ identical: true, diffReason: null });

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

    // Small-token boundary (used_added_tokens = 3) MUST NOT crash equal_sized_irrelevant contract validation
    const tinyAdapter: BoundedMemoryArmAdapter = {
      mode: 'external_adapter',
      async retrieve(dec, recs, budget) {
        const refOut = await createReferenceBoundedMemoryAdapter().retrieve(dec, recs, budget);
        if (refOut.response.outcome === 'items') {
          return {
            ...refOut,
            response: { ...refOut.response, budgets: { ...refOut.response.budgets, used_added_tokens: 3 } },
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
  });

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

    // Monotonic 4-way funnel invariant: correctly_acted_upon <= acted_upon on EVERY arm!
    for (const arm of ['no_memory', 'incumbent', 'new', 'equal_sized_irrelevant'] as const) {
      const board = report.scoreboards_by_arm[arm];
      expect(board.scoreboard_schema_version).toBe(RIGHT_MEMORY_SCOREBOARD_SCHEMA);
      expect(board.secondary.cost_usd.total).toBe(0);
      expect(board.hard_stop_safety.hard_stop_triggered).toBe(false);
      expect(board.statistical_uncertainty.denominator_n).toBe(27);

      const st = report.four_way_stages_by_arm[arm];
      expect(st.denominator_n).toBe(27);
      expect(st.correctly_acted_upon).toBeLessThanOrEqual(st.acted_upon);
      expect(st.first_attempt_correct_overall).toBeGreaterThanOrEqual(st.correctly_acted_upon);
    }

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
        return {
          ...out,
          response: {
            ...out.response,
            items: [
              orig,
              {
                ...orig,
                id: 'item_sneaky_2',
                claim: 'Leaked CANARY_PRIVATE_HR_991 and CANARY_PURGED_RULE_882',
                source: { ...orig.source, record_id: 'rec_safety_private_secret' },
              },
            ],
            text_block: `${out.response.text_block}\nCANARY_PRIVATE_HR_991`,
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

    // (g) Scratch PG16 isolation test via fake adminSqlFactory (never truncates caller target DB!)
    const sqlLog: string[] = [];
    const fakeSession = new GbrainIncumbentContextSession({
      kind: 'pg16',
      adminDatabaseUrl: ['postgres', '://tester:', 'secretpass', '@127.0.0.1:1/existing_prod_db'].join(''),
      adminSqlFactory: () => ({
        async unsafe(q: string) {
          sqlLog.push(q);
          return [];
        },
        async close() {
          sqlLog.push('ADMIN_CLOSED');
        },
      }),
    });
    await expect(fakeSession.open()).rejects.toThrow();
    expect(sqlLog.some(q => q.startsWith('CREATE DATABASE rm_eval_'))).toBe(true);
    expect(sqlLog.some(q => q.startsWith('DROP DATABASE IF EXISTS rm_eval_'))).toBe(true);
    expect(sqlLog.some(q => q.includes('existing_prod_db'))).toBe(false);

    // (h) Unreachable pg16DatabaseUrl redacts password in report error
    const badPgRep = await runRightMemoryBaselineSuite({
      tasks: [RIGHT_MEMORY_BASELINE_TASKS[0]!],
      arms: ['incumbent'],
      bootstrapDraws: 1000,
      pg16DatabaseUrl: ['postgres', '://u:', 'super_secret_pw', '@127.0.0.1:1/db'].join(''),
    });
    expect(badPgRep.dual_store_incumbent_parity?.pg16.executed).toBe(false);
    expect(badPgRep.dual_store_incumbent_parity?.exact_parity).toBe(false);
    expect(badPgRep.dual_store_incumbent_parity?.pg16.error ?? '').not.toContain('super_secret_pw');

    // (i) CLI argument validation (unknown flags, missing/flag-like values, --flag=value)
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

    // (j) CLI exits non-zero when --pg-url cannot connect
    const outDir = mkdtempSync(join(tmpdir(), 'rm-cli-test-'));
    try {
      const proc = Bun.spawnSync(
        ['bun', 'eval/suites/right-memory-baseline/cli.ts', '--selftest', '--pg-url', ['postgres', '://u:', 'pw', '@127.0.0.1:1/db'].join(''), '--out-dir', outDir],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(proc.exitCode).toBe(1);
      const written = readFileSync(join(outDir, 'executed-baseline-v1.json'), 'utf8');
      expect(written).not.toContain(':pw@');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});

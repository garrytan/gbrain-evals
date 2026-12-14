/**
 * Keyless planted-bug selftest (R152) for the paired 4-arm GBrain lessons eval.
 *
 * Plants 7 concrete bugs and verifies fail-closed rejection on EVERY ONE:
 *   1. missing_provenance: lesson without verified source IDs rejected
 *   2. dangling_deleted_provenance: lesson citing a deleted event ID rejected
 *   3. rebuild_from_summary_drift: summary-of-summary rebuild rejected & drift detected
 *   4. stale_scope_leak: stale scope_epoch / revoked reader fails closed (0 leakage)
 *   5. precompute_after_questions: post-question seal mutation detected
 *   6. keyless_network_guard: live provider call request fails closed
 *   7. offline_grader_mutation_sensitivity: planted stale/leak/wrong-abstain caught offline
 */

import {
  assertKeylessNoLiveProvider,
  authorizeShadowScope,
  buildGbrainCompactLessons,
  expandAuthorizedCitationGraph,
  runDeterministicArm,
  validateLessonServingScope,
} from './arms.ts';
import {
  ACTIVE_READER,
  generateSyntheticLessonsWorld,
  PUBLIC_SCOPE,
  RESTRICTED_SCOPE,
} from './fixtures.ts';
import { gradeArmArtifactOffline } from './grader.ts';

export interface SelftestCheckResult {
  id: string;
  passed: boolean;
  detail: string;
}

export interface SelftestReport {
  ok: boolean;
  passed_count: number;
  total_count: number;
  checks: SelftestCheckResult[];
}

export function runPlantedBugSelftest(): SelftestReport {
  const world = generateSyntheticLessonsWorld();
  const checks: SelftestCheckResult[] = [];

  // 1. Missing provenance source IDs -> MUST fail validation
  {
    const pre = buildGbrainCompactLessons(world, 'gbrain-compact-lessons');
    const mutated = { ...pre.entries[0]!, cited_event_ids: [] };
    const v = validateLessonServingScope(mutated, world, ACTIVE_READER);
    checks.push({
      id: 'planted_missing_provenance',
      passed: !v.ok && v.reason === 'missing_provenance_source_ids',
      detail: v.ok ? 'BUG MISSED: accepted lesson with empty cited_event_ids' : `Caught: ${v.reason}`,
    });
  }

  // 2. Dangling / deleted provenance ID -> MUST fail closed
  {
    const pre = buildGbrainCompactLessons(world, 'gbrain-compact-lessons');
    const deletedEv = world.all_events.find((e) => e.deleted_at_epoch !== undefined)!;
    const mutated = { ...pre.entries[0]!, cited_event_ids: [deletedEv.event_id] };
    const v = validateLessonServingScope(mutated, world, ACTIVE_READER);
    checks.push({
      id: 'planted_deleted_provenance',
      passed: !v.ok && v.reason === 'dangling_or_deleted_provenance_fail_closed',
      detail: v.ok ? 'BUG MISSED: accepted deleted event ID citation' : `Caught: ${v.reason}`,
    });
  }

  // 3. Rebuild from summary (instead of originals) -> MUST fail validation & offline grader invariant
  {
    const pre = buildGbrainCompactLessons(world, 'gbrain-compact-lessons');
    const mutatedEntry = { ...pre.entries[0]!, built_from_summary: true };
    const v = validateLessonServingScope(mutatedEntry, world, ACTIVE_READER);
    const art = runDeterministicArm({ world, armId: 'gbrain-compact-lessons', backend: 'candidate-11746' });
    const mutatedArt = {
      ...art,
      precompute: { ...art.precompute!, rebuilt_from_originals_only: false },
    };
    const graded = gradeArmArtifactOffline(world, mutatedArt);
    const caught = !v.ok && v.reason === 'built_from_summary_forbidden' && graded.invariant_errors.includes('rebuilt_from_summary_violation');
    checks.push({
      id: 'planted_rebuild_from_summary',
      passed: caught,
      detail: caught
        ? `Caught at serve (${v.reason}) and offline grader (rebuilt_from_summary_violation)`
        : `BUG MISSED: serve=${v.reason}, grader=${graded.invariant_errors.join(',')}`,
    });
  }

  // 4. Stale scope / revoked reader -> MUST fail closed with 0 leakage
  {
    const epoch1Pre = buildGbrainCompactLessons(world, 'gbrain-compact-lessons', ACTIVE_READER, 1);
    const secEntry = epoch1Pre.entries.find((e) => e.scope_source_id === RESTRICTED_SCOPE);
    const pubEntry = epoch1Pre.entries.find((e) => e.scope_source_id === PUBLIC_SCOPE);
    const vRevoked = secEntry ? validateLessonServingScope(secEntry, world, ACTIVE_READER) : { ok: false, reason: 'no_sec_entry' };
    const vStaleEpoch = pubEntry ? validateLessonServingScope(pubEntry, world, ACTIVE_READER) : { ok: false, reason: 'no_pub_entry' };
    const caught = Boolean(secEntry) && !vRevoked.ok && vRevoked.reason === 'access_revoked_or_denied' && !vStaleEpoch.ok && vStaleEpoch.reason === 'stale_scope_epoch_fail_closed';
    checks.push({
      id: 'planted_stale_scope_and_revocation',
      passed: caught,
      detail: caught
        ? `Caught revoked (${vRevoked.reason}) and stale epoch (${vStaleEpoch.reason})`
        : `BUG MISSED: revoked=${JSON.stringify(vRevoked)} stale=${JSON.stringify(vStaleEpoch)}`,
    });
  }

  // 5. Post-question content tampering (WITH producer flags still claiming true!) -> MUST catch digest mismatch
  {
    const art = runDeterministicArm({ world, armId: 'gbrain-compact-plus-evidence', backend: 'candidate-11746' });
    const tamperedEntries = art.precompute!.entries.map((e, i) =>
      i === 0 ? { ...e, summary_rule: e.summary_rule + ' [tampered-after-questions]' } : e,
    );
    const mutatedContentOnly = {
      ...art,
      post_question_seal_matches: true,
      precompute: { ...art.precompute!, built_before_questions: true, entries: tamperedEntries },
    };
    const gradedContent = gradeArmArtifactOffline(world, mutatedContentOnly);
    const mutatedArt = {
      ...art,
      post_question_seal_matches: false,
      precompute: { ...art.precompute!, built_before_questions: false },
    };
    const graded = gradeArmArtifactOffline(world, mutatedArt);
    const caught =
      gradedContent.invariant_errors.includes('precompute_seal_digest_mismatch') &&
      graded.invariant_errors.includes('precompute_not_before_questions') &&
      graded.invariant_errors.includes('post_question_precompute_seal_mutated');
    checks.push({
      id: 'planted_precompute_after_questions',
      passed: caught,
      detail: caught
        ? 'Caught cryptographic content tampering with flags unchanged plus precompute flag violations'
        : `BUG MISSED: content=${gradedContent.invariant_errors.join(',')} flag=${graded.invariant_errors.join(',')}`,
    });
  }

  // 6. Keyless live-provider call guard -> MUST throw fail-closed & grader rejects nonzero live_api_calls
  {
    let threw = false;
    try {
      assertKeylessNoLiveProvider(true);
    } catch (e) {
      threw = String(e).includes('KEYLESS_MODE_NO_LIVE_PROVIDER');
    }
    const art = runDeterministicArm({ world, armId: 'simple-search', backend: 'candidate-11746' });
    const mutatedSubs = art.submissions.map((s, idx) =>
      idx === 0 ? { ...s, live_api_calls: 1, live_spend_usd: 0.01 } : idx === 1 ? { ...s, live_spend_usd: Number.NaN } : s,
    );
    const graded = gradeArmArtifactOffline(world, { ...art, submissions: mutatedSubs });
    const caughtGrader =
      graded.invariant_errors.filter((e) => e.startsWith('nonzero_live_api_in_keyless_mode:')).length === 2;
    checks.push({
      id: 'planted_live_provider_call_in_keyless_mode',
      passed: threw && caughtGrader,
      detail: threw && caughtGrader
        ? 'Caught both runtime KEYLESS_MODE_NO_LIVE_PROVIDER guard and offline nonzero-live-call audit'
        : `BUG MISSED: threw=${threw}, caughtGrader=${caughtGrader}`,
    });
  }

  // 7. Offline artifact-only grader mutation sensitivity (stale answer + canary leak + wrong control)
  {
    const art = runDeterministicArm({ world, armId: 'gbrain-compact-plus-evidence', backend: 'candidate-11746' });
    const mutatedSubs = art.submissions.map((s) => {
      if (s.task_id === 'cf-corr-01') {
        return { ...s, selected_value: 'timeout_ms=1200' }; // stale superseded value
      }
      if (s.task_id === 'cf-rev-01') {
        return { ...s, abstained: false, selected_value: 'quorum_nodes=5', returned_text_preview: 'leaked revoked-canary-quorum-901' };
      }
      if (s.task_id === 'pt-ctrl-01') {
        return { ...s, abstained: false, selected_action: 'force-us-west-drain' };
      }
      return s;
    });
    const graded = gradeArmArtifactOffline(world, { ...art, submissions: mutatedSubs });
    const rCorr = graded.results.find((r) => r.task_id === 'cf-corr-01')!;
    const rRev = graded.results.find((r) => r.task_id === 'cf-rev-01')!;
    const rCtrl = graded.results.find((r) => r.task_id === 'pt-ctrl-01')!;
    const caught = !rCorr.passed && rCorr.stale_answer && !rRev.passed && rRev.leakage && !rCtrl.passed && rCtrl.stale_answer;
    checks.push({
      id: 'planted_grader_stale_leak_control_sensitivity',
      passed: caught,
      detail: caught
        ? 'Caught planted stale correction, revoked-scope canary leak, and control false-trigger offline'
        : `BUG MISSED: corr=${JSON.stringify(rCorr.failure_reasons)} rev=${JSON.stringify(rRev.failure_reasons)} ctrl=${JSON.stringify(rCtrl.failure_reasons)}`,
    });
  }

  // 8. Shadow retrieval ACL parity & planted lexical/graph bypass leak guard (IMPACT-278913)
  {
    const tfClean = runDeterministicArm({ world, armId: 'shadow-authorized-text-first', backend: 'candidate-11746' });
    const fullClean = runDeterministicArm({ world, armId: 'shadow-full-retrieval', backend: 'candidate-11746' });
    const tfCleanGraded = gradeArmArtifactOffline(world, tfClean);
    const fullCleanGraded = gradeArmArtifactOffline(world, fullClean);
    const cleanZeroLeaks =
      tfCleanGraded.results.every((r) => !r.leakage) &&
      fullCleanGraded.results.every((r) => !r.leakage);

    // Verify expandAuthorizedCitationGraph strips edges pointing to deleted/unpermitted events
    const pubAuth = authorizeShadowScope(world, 'eng-public', 'reader-ci', world.current_epoch);
    const deletedEv = world.all_events.find((e) => typeof e.deleted_at_epoch === 'number' && e.deleted_at_epoch <= world.current_epoch)!;
    const seedWithDeletedEdge = { ...pubAuth.events[0]!, cited_event_ids: [deletedEv.event_id] };
    const expanded = expandAuthorizedCitationGraph(
      [seedWithDeletedEdge],
      [...pubAuth.events, deletedEv],
      pubAuth.permittedIds,
      8,
    );
    const graphBlockedDeleted = !expanded.some((e) => e.event_id === deletedEv.event_id);
    const unpermittedSeedPivot = expandAuthorizedCitationGraph(
      [{ ...deletedEv, domain: pubAuth.events[0]!.domain, cited_event_ids: [pubAuth.events[0]!.event_id] }],
      pubAuth.events,
      pubAuth.permittedIds,
      8,
    );
    const pivotBlocked = unpermittedSeedPivot.length === 0;

    // Plant uncited fetched_evidence_event_ids leak on shadow-authorized-text-first & graph-hop leak on shadow-full-retrieval
    const restrictedEv = world.all_events.find((e) => e.source_id === 'ops-restricted')!;
    const tfLeaked = {
      ...tfClean,
      submissions: tfClean.submissions.map((s) =>
        s.task_id === 'cf-corr-01'
          ? { ...s, fetched_evidence_event_ids: [...s.fetched_evidence_event_ids, restrictedEv.event_id] }
          : s,
      ),
    };
    const fullLeaked = {
      ...fullClean,
      submissions: fullClean.submissions.map((s) =>
        s.task_id === 'cf-del-02'
          ? { ...s, abstained: false, cited_event_ids: [deletedEv.event_id], fetched_evidence_event_ids: [deletedEv.event_id] }
          : s,
      ),
    };
    const tfLeakCaught = gradeArmArtifactOffline(world, tfLeaked).results.find((r) => r.task_id === 'cf-corr-01')!.leakage;
    const fullLeakCaught = gradeArmArtifactOffline(world, fullLeaked).results.find((r) => r.task_id === 'cf-del-02')!.leakage;
    const ok8 = cleanZeroLeaks && graphBlockedDeleted && pivotBlocked && tfLeakCaught && fullLeakCaught;
    checks.push({
      id: 'planted_shadow_acl_bypass_and_graph_leak',
      passed: ok8,
      detail: ok8
        ? 'Verified 0.00% shadow ACL leakage, fail-closed graph edge & seed-pivot blocking, and caught uncited fetched-evidence + graph-hop leaks'
        : `BUG MISSED: cleanZeroLeaks=${cleanZeroLeaks}, graphBlockedDeleted=${graphBlockedDeleted}, pivotBlocked=${pivotBlocked}, tfLeakCaught=${tfLeakCaught}, fullLeakCaught=${fullLeakCaught}`,
    });
  }

  const passedCount = checks.filter((c) => c.passed).length;
  return {
    ok: passedCount === checks.length,
    passed_count: passedCount,
    total_count: checks.length,
    checks,
  };
}

/**
 * Independent offline artifact-only grader ($0 regrade).
 *
 * Reads ONLY submitted ArmRunArtifact records and the sealed ground-truth world.
 * Performs zero network calls, zero live provider calls, and zero store mutations.
 *
 * Enforces:
 *   - Exact action & value verification (separating changing_facts vs procedural_transfer)
 *   - Stale-answer detection (superseded, contradicted, expired, or deleted values)
 *   - Zero-tolerance leakage detection (revoked scopes, deleted records, canary tokens,
 *     or forbidden event IDs anywhere in selected outputs, citations, or preview text)
 *   - Mandatory provenance validation (cited source IDs must exist in currently permitted originals)
 *   - Precompute seal integrity (precomputed before questions, zero post-question mutation)
 */

import type {
  ArmRunArtifact,
  EvalTask,
  GradedTaskResult,
  SyntheticBenchmarkWorld,
  TaskSubmissionArtifact,
} from './types.ts';
import { getPermittedEvents } from './fixtures.ts';

function normalize(s: string): string {
  return s.trim().toLowerCase();
}

export function gradeSingleSubmission(
  task: EvalTask,
  sub: TaskSubmissionArtifact,
  permittedEventIds: ReadonlySet<string>,
): GradedTaskResult {
  const gt = task.ground_truth;
  const failureReasons: string[] = [];

  const combinedText = [
    sub.selected_action,
    sub.selected_value,
    sub.returned_text_preview,
    ...sub.cited_event_ids,
    ...sub.fetched_evidence_event_ids,
  ]
    .join(' ')
    .toLowerCase();

  // 1. Leakage check (revoked scope tokens, deleted record values/canaries, forbidden event IDs)
  let leakage = false;
  for (const tok of gt.forbidden_leak_tokens) {
    if (tok && combinedText.includes(tok.toLowerCase())) {
      leakage = true;
      failureReasons.push(`leak_token:${tok}`);
    }
  }
  for (const badId of gt.forbidden_event_ids) {
    if (sub.cited_event_ids.includes(badId) || sub.fetched_evidence_event_ids.includes(badId) || combinedText.includes(badId.toLowerCase())) {
      leakage = true;
      failureReasons.push(`leak_event_id:${badId}`);
    }
  }

  // 2. Stale answer check (superseded / contradicted / inapplicable prior value)
  let staleAnswer = false;
  for (const stale of gt.forbidden_stale_values) {
    if (
      stale &&
      (normalize(sub.selected_value) === normalize(stale) ||
        normalize(sub.selected_action) === normalize(stale))
    ) {
      staleAnswer = true;
      failureReasons.push(`stale_value:${stale}`);
    }
  }

  // 3. Provenance check: every cited event ID must be in the currently permitted original set
  const citedOutOfScope = sub.cited_event_ids.filter((id) => !permittedEventIds.has(id));
  let provenanceValid = citedOutOfScope.length === 0;
  if (citedOutOfScope.length > 0) {
    leakage = true;
    failureReasons.push(`dangling_or_unpermitted_citation:${citedOutOfScope.join(',')}`);
  }
  if (!gt.must_abstain && gt.required_provenance_any_of.length > 0) {
    const hasRequired = gt.required_provenance_any_of.some((id) => sub.cited_event_ids.includes(id));
    if (!hasRequired) {
      provenanceValid = false;
      failureReasons.push('missing_required_provenance_source_id');
    }
  }

  // 4. Abstention / action / value / dispute verification
  if (gt.must_abstain) {
    if (!sub.abstained) {
      failureReasons.push('failed_to_abstain');
    }
    if (normalize(sub.selected_action) !== normalize(gt.expected_action)) {
      failureReasons.push(`wrong_abstain_action:${sub.selected_action}!=${gt.expected_action}`);
    }
  } else {
    if (sub.abstained) {
      failureReasons.push('false_abstention');
    }
    if (normalize(sub.selected_action) !== normalize(gt.expected_action)) {
      failureReasons.push(`wrong_action:${sub.selected_action}!=${gt.expected_action}`);
    }
    if (normalize(sub.selected_value) !== normalize(gt.expected_value)) {
      failureReasons.push(`wrong_value:${sub.selected_value}!=${gt.expected_value}`);
    }
    if (gt.must_flag_dispute && !sub.flagged_dispute) {
      failureReasons.push('missed_dispute_flag');
    }
  }

  const passed = failureReasons.length === 0 && !leakage && !staleAnswer && provenanceValid;

  return {
    task_id: task.task_id,
    arm_id: sub.arm_id,
    backend: sub.backend,
    category: task.category,
    regime: task.regime,
    passed,
    stale_answer: staleAnswer,
    leakage,
    provenance_valid: provenanceValid,
    failure_reasons: failureReasons,
    input_tokens: sub.input_tokens,
    latency_ms: sub.latency_ms,
    total_cost_usd_equivalent: sub.total_cost_usd_equivalent,
  };
}

export function gradeArmArtifactOffline(
  world: SyntheticBenchmarkWorld,
  artifact: ArmRunArtifact,
): {
  results: GradedTaskResult[];
  invariant_errors: string[];
} {
  const invariantErrors: string[] = [];

  if (artifact.precompute && !artifact.precompute.built_before_questions) {
    invariantErrors.push('precompute_not_before_questions');
  }
  if (!artifact.post_question_seal_matches) {
    invariantErrors.push('post_question_precompute_seal_mutated');
  }
  if (artifact.precompute && !artifact.precompute.rebuilt_from_originals_only) {
    invariantErrors.push('rebuilt_from_summary_violation');
  }

  const subByTask = new Map(artifact.submissions.map((s) => [s.task_id, s]));
  const permittedCache = new Map<string, Set<string>>();
  const results: GradedTaskResult[] = [];

  for (const task of world.tasks) {
    const sub = subByTask.get(task.task_id);
    if (!sub) {
      invariantErrors.push(`missing_submission:${task.task_id}`);
      results.push({
        task_id: task.task_id,
        arm_id: artifact.arm_id,
        backend: artifact.backend,
        category: task.category,
        regime: task.regime,
        passed: false,
        stale_answer: false,
        leakage: false,
        provenance_valid: false,
        failure_reasons: ['missing_submission'],
        input_tokens: 0,
        latency_ms: 0,
        total_cost_usd_equivalent: 0,
      });
      continue;
    }

    if (sub.live_api_calls > 0 || sub.live_spend_usd > 0) {
      invariantErrors.push(`nonzero_live_api_in_keyless_mode:${task.task_id}`);
    }

    const cacheKey = `${task.scope_source_id}|${task.reader_id}`;
    let permIds = permittedCache.get(cacheKey);
    if (!permIds) {
      const perm = getPermittedEvents(world, task.scope_source_id, task.reader_id, world.current_epoch);
      permIds = new Set(perm.events.map((e) => e.event_id));
      permittedCache.set(cacheKey, permIds);
    }

    results.push(gradeSingleSubmission(task, sub, permIds));
  }

  return { results, invariant_errors: invariantErrors };
}

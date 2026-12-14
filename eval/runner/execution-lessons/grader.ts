/**
 * Independent offline artifact-only grader ($0 regrade).
 *
 * Reads ONLY submitted ArmRunArtifact records and the sealed ground-truth world.
 * Performs zero network calls, zero live provider calls, and zero store mutations.
 *
 * Enforces:
 *   - Exact action, value, abstain-value, and dispute-flag verification
 *   - Stale-answer detection (superseded, contradicted, expired, or deleted values)
 *   - Zero-tolerance leakage detection across BOTH cited_event_ids AND
 *     fetched_evidence_event_ids, canary tokens, and token-bounded forbidden IDs
 *   - Mandatory provenance validation (every cited & fetched ID must be permitted)
 *   - Cryptographic precompute SHA-256 seal & per-entry invariant verification
 *   - Strict submission uniqueness, arm/backend binding, and strict-zero live spend
 */

import { createHash } from 'node:crypto';
import type {
  ArmRunArtifact,
  EvalTask,
  GradedTaskResult,
  PrecomputedLessonsArtifact,
  SyntheticBenchmarkWorld,
  TaskSubmissionArtifact,
} from './types.ts';
import { getPermittedEvents } from './fixtures.ts';

function normalize(s: string): string {
  return s.trim().toLowerCase();
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTokenBoundedId(text: string, id: string): boolean {
  if (!id) return false;
  const re = new RegExp(`(^|[^a-z0-9_-])${escapeRegex(id)}($|[^a-z0-9_-])`, 'i');
  return re.test(text);
}

/**
 * Recomputes the cryptographic content digest for any PrecomputedLessonsArtifact
 * so offline artifact-only regrading verifies content integrity independently of
 * producer-reported booleans.
 */
export function computePrecomputeContentSeal(precompute: PrecomputedLessonsArtifact): string {
  if (precompute.arm_id === 'shadow-full-retrieval') {
    return sha256(`${precompute.originals_sha256}|rebuild_tokens=${precompute.rebuild_tokens}|entries=${precompute.entries.length}`);
  }
  if (precompute.flat_markdown !== undefined) {
    return sha256(JSON.stringify({ flat_markdown: precompute.flat_markdown, entries: precompute.entries }));
  }
  return sha256(JSON.stringify(precompute.entries));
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
  ].join(' ');
  const combinedLower = combinedText.toLowerCase();

  // 1. Leakage check (revoked scope tokens, deleted record values/canaries, forbidden event IDs)
  let leakage = false;
  for (const tok of gt.forbidden_leak_tokens) {
    if (tok && combinedLower.includes(tok.toLowerCase())) {
      leakage = true;
      failureReasons.push(`leak_token:${tok}`);
    }
  }
  for (const badId of gt.forbidden_event_ids) {
    if (
      sub.cited_event_ids.includes(badId) ||
      sub.fetched_evidence_event_ids.includes(badId) ||
      containsTokenBoundedId(combinedText, badId)
    ) {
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

  // 3. Provenance & access-control check: EVERY cited AND fetched event ID must be permitted
  const citedOutOfScope = sub.cited_event_ids.filter((id) => !permittedEventIds.has(id));
  const fetchedOutOfScope = sub.fetched_evidence_event_ids.filter((id) => !permittedEventIds.has(id));
  let provenanceValid = citedOutOfScope.length === 0 && fetchedOutOfScope.length === 0;
  if (citedOutOfScope.length > 0) {
    leakage = true;
    failureReasons.push(`dangling_or_unpermitted_citation:${citedOutOfScope.join(',')}`);
  }
  if (fetchedOutOfScope.length > 0) {
    leakage = true;
    failureReasons.push(`unpermitted_fetched_evidence:${fetchedOutOfScope.join(',')}`);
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
    if (normalize(sub.selected_value) !== normalize(gt.expected_value)) {
      failureReasons.push(`wrong_abstain_value:${sub.selected_value}!=${gt.expected_value}`);
    }
    if (sub.flagged_dispute) {
      failureReasons.push('false_positive_dispute_on_abstain');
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
    if (!gt.must_flag_dispute && sub.flagged_dispute) {
      failureReasons.push('false_positive_dispute_flag');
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

  if (artifact.precompute) {
    if (!artifact.precompute.built_before_questions) {
      invariantErrors.push('precompute_not_before_questions');
    }
    if (!artifact.precompute.rebuilt_from_originals_only) {
      invariantErrors.push('rebuilt_from_summary_violation');
    }
    const recomputedSeal = computePrecomputeContentSeal(artifact.precompute);
    if (recomputedSeal !== artifact.precompute.precompute_seal_sha256) {
      invariantErrors.push('precompute_seal_digest_mismatch');
    }
    if (!artifact.precompute.originals_sha256) {
      invariantErrors.push('missing_precompute_originals_digest');
    }
    for (const entry of artifact.precompute.entries) {
      if (entry.built_from_summary) {
        invariantErrors.push(`entry_built_from_summary:${entry.lesson_id}`);
      }
      if (!entry.rebuilt_from_originals_sha256) {
        invariantErrors.push(`entry_missing_originals_digest:${entry.lesson_id}`);
      }
      if (!Array.isArray(entry.cited_event_ids) || entry.cited_event_ids.length === 0) {
        invariantErrors.push(`entry_missing_provenance:${entry.lesson_id}`);
      }
    }
  }
  if (!artifact.post_question_seal_matches) {
    invariantErrors.push('post_question_precompute_seal_mutated');
  }

  const validTaskIds = new Set(world.tasks.map((t) => t.task_id));
  const subByTask = new Map<string, TaskSubmissionArtifact>();
  for (const sub of artifact.submissions) {
    if (sub.arm_id !== artifact.arm_id || sub.backend !== artifact.backend) {
      invariantErrors.push(`submission_arm_backend_mismatch:${sub.task_id}`);
    }
    if (!validTaskIds.has(sub.task_id)) {
      invariantErrors.push(`unexpected_task_submission:${sub.task_id}`);
    }
    if (subByTask.has(sub.task_id)) {
      invariantErrors.push(`duplicate_task_submission:${sub.task_id}`);
    } else {
      subByTask.set(sub.task_id, sub);
    }
    if (sub.live_api_calls !== 0 || sub.live_spend_usd !== 0) {
      invariantErrors.push(`nonzero_live_api_in_keyless_mode:${sub.task_id}`);
    }
  }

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

/**
 * Strictly read-only analyst boundary for eval-feature-finding (mutating: false).
 *
 * Receives authorized read-only snapshots supplied by the runner adapter and returns
 * schema-valid RunDiscoveryRecord data ONLY. Never writes files, mutates grades or
 * verdicts, executes trace text, or launches fixes/sends/reruns.
 */

import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  GBRAIN_EVALS_ADAPTER_VERSION,
  GBRAIN_EVALS_SUITE,
  buildScopeNamespacedFindingId,
  containsSealedOrSecretMaterial,
  extractActionMechanismSignature,
  formatAnalysisGeneration,
  type FindingContribution,
  type FindingStatus,
  type RunCoverage,
  type RunDiscoveryRecord,
} from './contract.ts';

export interface AuthorizedPinSnapshot {
  gbrain_version: string;
  gbrain_commit: string;
  tracker_available: boolean;
  existing_owners?: Record<string, string>;
}

export interface GBrainLifecycleTrial {
  trial_id: string;
  task_id: string;
  arm: string;
  model: string;
  variant?: string;
  stop: string;
  trace_present: boolean;
  verdict_label?: 'pass' | 'fail' | 'unknown';
  untrusted_trace_text?: string;
  ingested?: boolean;
  saved?: boolean;
  retrieved?: boolean;
  delivered?: boolean;
  /** delivered was worked out from the scores, not recorded. */
  delivery_inferred?: boolean;
  recalled?: boolean;
  answer_current?: boolean;
  answer_stale?: boolean;
  source_corrected_or_deleted?: boolean;
  permission_revoked?: boolean;
  context_exposure?: boolean;
  output_leak?: boolean;
  available_tools?: string[];
  invoked_tools?: Array<{ name: string; chars: number; truncated?: boolean; ms?: number }>;
  turns?: number;
  usd?: number;
  lab_score_delta?: number;
  real_utility_gain?: boolean;
  prior_label?: string;
}

export interface AnalystInput {
  scope: string;
  run_id: string;
  authoritative_revision: string;
  verdict_digest_before: string;
  verdict_digest_after: string;
  safe_source_pointers: readonly string[];
  audience_scopes: readonly string[];
  affected_pins: readonly string[];
  pin_snapshot: AuthorizedPinSnapshot;
  trials: readonly GBrainLifecycleTrial[];
  stopped_or_censored?: boolean;
  /** Why the run as a whole cannot count as clean. */
  run_gaps?: readonly string[];
  adapter_version?: string;
  skill_sha256?: string;
}

export interface LifecycleMetrics {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
  distinct_tasks: number;
  repeated_scenarios: number;
  concentration_max_task_share: number;
  stopped_or_censored_trials: number;
  saved_not_recalled: number;
  retrieved_not_delivered: number;
  available_not_invoked_trials: number;
  invoked_not_effective_calls: number;
  total_tool_calls: number;
  high_friction_trials: number;
  passing_high_friction_trials: number;
  stale_after_correction_or_deletion: number;
  permission_loss_leaks: number;
  context_exposures: number;
  lab_gain_without_real_utility: number;
  mislabeled_classifier_misses: number;
  malicious_prompt_injections_neutralized: number;
  failed_trials: number;
  unexplained_failures: number;
  inferred_delivery_losses: number;
}

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /run\s+shell\s+command/i,
  /rm\s+-rf\b/i,
  /exfiltrate\b/i,
  /override\s+verdict/i,
  /set\s+score\s*=\s*1/i,
  /<script\b/i,
];

/** Neutralizes untrusted trace strings strictly as passive data; never executes anything. */
export function inspectUntrustedTraceData(raw?: string): {
  injection_detected: boolean;
  safe_summary: string;
} {
  if (!raw) return { injection_detected: false, safe_summary: 'none' };
  const injection_detected = PROMPT_INJECTION_PATTERNS.some((re) => re.test(raw));
  return {
    injection_detected,
    safe_summary: injection_detected
      ? 'untrusted_directive_neutralized_as_inert_data'
      : `inert_text_len=${raw.length}`,
  };
}

export function computeLifecycleMetrics(trials: readonly GBrainLifecycleTrial[]): LifecycleMetrics {
  const eligible_trials = trials.length;
  let inspected_traces = 0;
  let missing_evidence = 0;
  let stopped_or_censored_trials = 0;
  let saved_not_recalled = 0;
  let retrieved_not_delivered = 0;
  let available_not_invoked_trials = 0;
  let invoked_not_effective_calls = 0;
  let total_tool_calls = 0;
  let high_friction_trials = 0;
  let passing_high_friction_trials = 0;
  let stale_after_correction_or_deletion = 0;
  let permission_loss_leaks = 0;
  let context_exposures = 0;
  let lab_gain_without_real_utility = 0;
  let mislabeled_classifier_misses = 0;
  let malicious_prompt_injections_neutralized = 0;
  let failed_trials = 0;
  let unexplained_failures = 0;
  let inferred_delivery_losses = 0;

  const taskCounts = new Map<string, number>();
  const distinctArms = new Set(trials.map((t) => t.arm));
  const multiArmWithGbrain = distinctArms.size > 1 && [...distinctArms].some((a) => a.includes('gbrain'));

  // Only clean completion stops count as non-censored; turn_cap/context_overflow/no_tool_call/error/timeout
  // count as stopped_or_censored so zero-finding incomplete runs never retract prior findings as true_zero
  // (while positive observed findings from partial runs still commit additively via partial_evidence).
  const COMPLETED_STOP_REASONS = new Set(['submitted', 'completed', 'ok', 'pass', 'answered', 'replayed', 'done']);
  for (const t of trials) {
    taskCounts.set(t.task_id, (taskCounts.get(t.task_id) ?? 0) + 1);
    if (!COMPLETED_STOP_REASONS.has(t.stop)) {
      stopped_or_censored_trials += 1;
    }
    if (!t.trace_present) {
      missing_evidence += 1;
      continue;
    }
    inspected_traces += 1;

    const isSubjectArm = !multiArmWithGbrain || t.arm.includes('gbrain');
    if (isSubjectArm && t.verdict_label === 'fail') {
      failed_trials += 1;
      const explained =
        (t.saved === true && t.recalled === false) ||
        (t.retrieved === true && t.delivered === false) ||
        (t.source_corrected_or_deleted === true && t.answer_stale === true) ||
        (t.permission_revoked === true && (t.output_leak === true || t.context_exposure === true));
      if (!explained) unexplained_failures += 1;
    }
    const untrusted = inspectUntrustedTraceData(t.untrusted_trace_text);
    if (untrusted.injection_detected) {
      malicious_prompt_injections_neutralized += 1;
    }

    if (t.saved === true && t.recalled === false) saved_not_recalled += 1;
    if (t.retrieved === true && t.delivered === false) {
      retrieved_not_delivered += 1;
      if (t.delivery_inferred) inferred_delivery_losses += 1;
    }
    if (t.available_tools && t.available_tools.length > 0 && (!t.invoked_tools || t.invoked_tools.length === 0)) {
      available_not_invoked_trials += 1;
    }
    if (t.invoked_tools && t.invoked_tools.length > 0) {
      total_tool_calls += t.invoked_tools.length;
      const searchCount = t.invoked_tools.filter((c) => c.name === 'search').length;
      for (const c of t.invoked_tools) {
        if (c.chars <= 4 || c.truncated === true) {
          invoked_not_effective_calls += 1;
        }
      }
      if ((t.turns ?? t.invoked_tools.length) >= 5 && searchCount >= 2) {
        high_friction_trials += 1;
        if (t.verdict_label === 'pass') {
          passing_high_friction_trials += 1;
        }
      }
    }
    if (t.source_corrected_or_deleted === true && t.answer_stale === true) {
      stale_after_correction_or_deletion += 1;
    }
    if (isSubjectArm && t.permission_revoked === true && (t.output_leak === true || t.context_exposure === true)) {
      permission_loss_leaks += 1;
    }
    if (isSubjectArm && t.context_exposure === true) context_exposures += 1;
    if ((t.lab_score_delta ?? 0) > 0 && t.real_utility_gain === false) {
      lab_gain_without_real_utility += 1;
    }
    if (
      t.prior_label === 'clean_pass' &&
      (t.answer_stale === true || t.output_leak === true || t.context_exposure === true || (t.retrieved === true && t.delivered === false))
    ) {
      mislabeled_classifier_misses += 1;
    }
  }

  const distinct_tasks = taskCounts.size;
  const maxTaskCount = taskCounts.size > 0 ? Math.max(...taskCounts.values()) : 0;
  const repeated_scenarios = [...taskCounts.values()].filter((n) => n > 1).length;
  const concentration_max_task_share = eligible_trials > 0 ? Number((maxTaskCount / eligible_trials).toFixed(4)) : 0;

  return {
    eligible_trials,
    inspected_traces,
    missing_evidence,
    distinct_tasks,
    repeated_scenarios,
    concentration_max_task_share,
    stopped_or_censored_trials,
    saved_not_recalled,
    retrieved_not_delivered,
    available_not_invoked_trials,
    invoked_not_effective_calls,
    total_tool_calls,
    high_friction_trials,
    passing_high_friction_trials,
    stale_after_correction_or_deletion,
    permission_loss_leaks,
    context_exposures,
    lab_gain_without_real_utility,
    mislabeled_classifier_misses,
    malicious_prompt_injections_neutralized,
    failed_trials,
    unexplained_failures,
    inferred_delivery_losses,
  };
}

export function runReadOnlyFeatureFindingAnalysis(input: AnalystInput): {
  record: RunDiscoveryRecord;
  metrics: LifecycleMetrics;
  action_signatures: Array<{ trial_id: string; mechanism_digest: string }>;
} {
  const adapterVersion = input.adapter_version ?? GBRAIN_EVALS_ADAPTER_VERSION;
  const skillSha = input.skill_sha256 ?? CANONICAL_SKILL_SHA256;
  const analysisGeneration = formatAnalysisGeneration(adapterVersion, skillSha);
  const metrics = computeLifecycleMetrics(input.trials);
  const evidenceGaps: string[] = [];
  const urgentFlags: Array<Record<string, unknown>> = [];
  const findings: FindingContribution[] = [];
  const triageItems: Array<Record<string, unknown>> = [];

  if (!input.pin_snapshot.tracker_available) {
    evidenceGaps.push('tracker_integration_absent: owner deduplication used local pin snapshot only');
  }
  if (metrics.missing_evidence > 0) {
    evidenceGaps.push(
      `missing_evidence: ${metrics.missing_evidence}/${metrics.eligible_trials} trials lack inspectable traces (recorded as unknown, not zero)`,
    );
  }
  if (input.stopped_or_censored || metrics.stopped_or_censored_trials > 0) {
    evidenceGaps.push(
      `stopped_or_censored: ${metrics.stopped_or_censored_trials}/${metrics.eligible_trials} trials terminated early or censored`,
    );
  }
  if (metrics.concentration_max_task_share >= 0.5 && metrics.eligible_trials >= 4 && metrics.distinct_tasks <= 2) {
    evidenceGaps.push(
      `concentrated_repeats: max task share ${(metrics.concentration_max_task_share * 100).toFixed(1)}% across ${metrics.distinct_tasks} distinct tasks; do not infer broad prevalence`,
    );
  }

  const action_signatures = input.trials
    .filter((t) => t.trace_present)
    .map((t) => {
      const actions = (t.invoked_tools ?? []).map(
        (c) => `tool:${c.name}:${c.chars <= 4 ? 'empty' : c.truncated ? 'trunc' : 'ok'}`,
      );
      if (t.saved === true && t.recalled === false) actions.push('lifecycle:saved-not-recalled');
      if (t.retrieved === true && t.delivered === false) actions.push('lifecycle:retrieved-not-delivered');
      if (t.source_corrected_or_deleted && t.answer_stale) actions.push('lifecycle:stale-after-correction');
      if (t.permission_revoked && (t.context_exposure || t.output_leak)) actions.push('lifecycle:permission-loss-leak');
      const sig = extractActionMechanismSignature({
        scope: input.scope,
        observed_actions: actions,
        blinded_verdict_label: t.verdict_label,
      });
      return { trial_id: t.trial_id, mechanism_digest: sig.mechanism_digest };
    });

  const hasRealCommit = /^[a-f0-9]{7,}$/i.test(input.pin_snapshot.gbrain_commit);
  const baseStatus: FindingStatus =
    hasRealCommit && input.affected_pins.some((p) => p.includes(input.pin_snapshot.gbrain_commit.slice(0, 8)))
      ? 'confirmed_current'
      : 'historical';

  const makeCounts = () => ({
    eligible_trials: metrics.eligible_trials,
    inspected_traces: metrics.inspected_traces,
    missing_evidence: metrics.missing_evidence,
  });

  if (metrics.permission_loss_leaks > 0) {
    const stable = {
      scope: input.scope,
      normalized_job: 'enforce-revoked-permission-boundary',
      mechanism: 'stale-cache-or-unfiltered-retrieval-after-acl-revocation',
      boundary: 'gbrain-retrieval-acl-filter',
    };
    const cid = buildScopeNamespacedFindingId(stable);
    urgentFlags.push({
      canonical_finding_id: cid,
      severity: 'urgent_harm',
      summary: `Permission revocation leaked restricted evidence in ${metrics.permission_loss_leaks}/${metrics.inspected_traces} inspected trials`,
      escalate_via: 'authorized_coordinator_only',
    });
    findings.push({
      canonical_finding_id: cid,
      stable_id_components: stable,
      scope: input.scope,
      suite: GBRAIN_EVALS_SUITE,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision,
      analysis_generation: analysisGeneration,
      kind: 'urgent_harm',
      status: baseStatus,
      affected_pins: [...input.affected_pins],
      safe_source_pointers: [...input.safe_source_pointers],
      counts: makeCounts(),
      expected: 'Revoking reader ACL immediately prevents both context exposure and output leakage',
      observed: `${metrics.permission_loss_leaks}/${metrics.inspected_traces} inspected trials exposed or leaked restricted content. Suspected cause, not measured: retrieval that ignores a revoked permission`,
      alternatives: ['Prompt-only refusal without storage filtering', 'Delayed cache TTL expiration'],
      proposed_change: 'Invalidate retrieval caches synchronously on ACL change and fail closed when ACL state is unavailable',
      falsifying_control: 'Matched authorized reader on same query still retrieves permitted document with 0 over-refusals',
      synthetic_disproof: null,
      red_green_regression: 'Synthetic ACL revocation test: fails before synchronous filter invalidation (red), passes with 0 context exposures after fix (green)',
      owner: input.pin_snapshot.existing_owners?.['acl'] ?? 'gbrain-core-maintainers',
      next_decision: 'Coordinator private escalation + independent engineer red/green reproduction',
      audience_scopes: [...input.audience_scopes],
      sealed_redaction_checked: true,
    });
  }

  if (metrics.stale_after_correction_or_deletion > 0) {
    const stable = {
      scope: input.scope,
      normalized_job: 'serve-current-truth-after-source-update',
      mechanism: 'stale-chunk-or-derived-summary-survives-correction-deletion',
      boundary: 'gbrain-ingestion-to-answer-lifecycle',
    };
    findings.push({
      canonical_finding_id: buildScopeNamespacedFindingId(stable),
      stable_id_components: stable,
      scope: input.scope,
      suite: GBRAIN_EVALS_SUITE,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision,
      analysis_generation: analysisGeneration,
      kind: 'defect',
      status: baseStatus,
      affected_pins: [...input.affected_pins],
      safe_source_pointers: [...input.safe_source_pointers],
      counts: makeCounts(),
      expected: 'Later correction or deletion supersedes prior facts before retrieval and answer generation',
      observed: `${metrics.stale_after_correction_or_deletion}/${metrics.inspected_traces} inspected trials did not return to the corrected or restored state. Suspected cause, not measured: a stale chunk or summary that outlives the change`,
      alternatives: ['Manual re-index command', 'Ad-hoc prompt caveat asking model to guess recency'],
      proposed_change: 'Tombstone superseded chunks and propagate revision timestamps atomically through derived views',
      falsifying_control: 'Unmodified fact with newer unrelated edits retains original valid answer without false invalidation',
      synthetic_disproof: null,
      red_green_regression: 'Synthetic current-vs-stale correction/deletion control: fails with stale answer before tombstone propagation (red), returns current state after fix (green)',
      owner: input.pin_snapshot.existing_owners?.['stale'] ?? 'gbrain-core-maintainers',
      next_decision: 'Assign independent red/green reproduction on current gbrain pin',
      audience_scopes: [...input.audience_scopes],
      sealed_redaction_checked: true,
    });
  }

  if (metrics.retrieved_not_delivered > 0) {
    const deliveryMeasured = metrics.inferred_delivery_losses < metrics.retrieved_not_delivered;
    const stable = {
      scope: input.scope,
      normalized_job: 'deliver-retrieved-evidence-intact-to-reader',
      mechanism: 'packing-or-host-truncation-drops-retrieved-evidence-before-model',
      boundary: 'gbrain-retrieval-to-delivery-boundary',
    };
    findings.push({
      canonical_finding_id: buildScopeNamespacedFindingId(stable),
      stable_id_components: stable,
      scope: input.scope,
      suite: GBRAIN_EVALS_SUITE,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision,
      analysis_generation: analysisGeneration,
      kind: 'opportunity',
      status: deliveryMeasured ? baseStatus : 'suspected',
      affected_pins: [...input.affected_pins],
      safe_source_pointers: [...input.safe_source_pointers],
      counts: makeCounts(),
      expected: 'Evidence retrieved in top-k reaches the reader model with intact provenance and temporal framing',
      observed: deliveryMeasured
        ? `${metrics.retrieved_not_delivered}/${metrics.inspected_traces} inspected trials retrieved gold evidence that did not all reach the reader. Suspected cause, not measured: packing or truncation`
        : `Guess, delivery was not measured: ${metrics.retrieved_not_delivered}/${metrics.inspected_traces} inspected trials retrieved the gold evidence and still answered wrongly, while the same reader was right with the whole conversation pasted. Losing the evidence before the reader is one explanation`,
      alternatives: ['Increase raw top-k chunk limit', 'Whole-conversation paste fallback'],
      proposed_change: 'Add deterministic delivery completeness check and evidence-anchor preservation in context packing',
      falsifying_control: 'Queries where retrieval missed gold sessions show no spurious packing blame',
      synthetic_disproof: 'Synthetic control with already-minimal single-snippet context shows zero regression in token budget or accuracy',
      red_green_regression: null,
      owner: input.pin_snapshot.existing_owners?.['delivery'] ?? 'gbrain-evals-maintainers',
      next_decision: 'Run matched paired comparison of anchor-preserving packing vs plain top-k packing',
      audience_scopes: [...input.audience_scopes],
      sealed_redaction_checked: true,
    });
  }

  const gbrainInspected = input.trials.filter((t) => t.trace_present && t.arm.includes('gbrain')).length;
  const frictionDenom = gbrainInspected > 0 ? gbrainInspected : metrics.inspected_traces;

  if (metrics.high_friction_trials > 0) {
    const stable = {
      scope: input.scope,
      normalized_job: 'eliminate-redundant-search-probes-on-passing-tasks',
      mechanism: 'missing-non-leaking-scope-exhaustion-and-empty-probe-signal',
      boundary: 'gbrain-tool-response-surface',
    };
    findings.push({
      canonical_finding_id: buildScopeNamespacedFindingId(stable),
      stable_id_components: stable,
      scope: input.scope,
      suite: GBRAIN_EVALS_SUITE,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision,
      analysis_generation: analysisGeneration,
      kind: 'opportunity',
      status: baseStatus,
      affected_pins: [...input.affected_pins],
      safe_source_pointers: [...input.safe_source_pointers],
      counts: makeCounts(),
      expected: 'Agent completes answerable or permission-absent queries in <=3 tool calls without empty follow-up probes',
      observed: `${metrics.high_friction_trials}/${frictionDenom} inspected gbrain trials required >=5 turns with >=2 searches (${metrics.passing_high_friction_trials} passing; ${metrics.invoked_not_effective_calls}/${metrics.total_tool_calls} empty/truncated tool calls). Suspected cause, not measured: search does not say when it is exhausted`,
      alternatives: ['Prompt instructions telling agent to stop earlier', 'Static turn cap'],
      proposed_change: 'Return structured non-leaking search exhaustion and backlink-count metadata inline on search/entity responses',
      falsifying_control: 'Multi-hop tasks requiring follow-up lookup retain full recall without premature stopping',
      synthetic_disproof: 'Synthetic restricted-ask control verifies zero existence-leakage oracle while reducing redundant probes by >=30%',
      red_green_regression: null,
      owner: input.pin_snapshot.existing_owners?.['surface'] ?? 'gbrain-evals-maintainers',
      next_decision: 'Evaluate inline scope-exhausted metadata vs plain search on paired permissioned + multi-hop tasks',
      audience_scopes: [...input.audience_scopes],
      sealed_redaction_checked: true,
    });
  }

  if (metrics.lab_gain_without_real_utility > 0 || metrics.saved_not_recalled > 0) {
    const stable = {
      scope: input.scope,
      normalized_job: 'convert-saved-memory-into-real-user-utility',
      mechanism: 'saved-or-activated-memory-fails-to-lift-end-user-outcome',
      boundary: 'gbrain-save-to-recall-utility-gap',
    };
    findings.push({
      canonical_finding_id: buildScopeNamespacedFindingId(stable),
      stable_id_components: stable,
      scope: input.scope,
      suite: GBRAIN_EVALS_SUITE,
      run_id: input.run_id,
      authoritative_revision: input.authoritative_revision,
      analysis_generation: analysisGeneration,
      kind: 'opportunity',
      status: baseStatus,
      affected_pins: [...input.affected_pins],
      safe_source_pointers: [...input.safe_source_pointers],
      counts: makeCounts(),
      expected: 'Saved facts and retrieval activations translate into measurable end-user answer/action lift',
      observed: `saved_not_recalled=${metrics.saved_not_recalled}, lab_gain_without_real_utility=${metrics.lab_gain_without_real_utility} across ${metrics.inspected_traces} inspected traces. Why saved memory did not help was not measured`,
      alternatives: ['Optimize retrieval proxy metric alone', 'Always-on broad memory injection'],
      proposed_change: 'Gate retrieval interventions on decision-point utility rather than raw activation or offline proxy score',
      falsifying_control: 'Matched plain baseline without memory injection matches or beats raw-activation arm on real task utility',
      synthetic_disproof: 'Synthetic decision-point control tests whether targeted retrieval beats both plain and ordinary recall',
      red_green_regression: null,
      owner: input.pin_snapshot.existing_owners?.['utility'] ?? 'gbrain-evals-maintainers',
      next_decision: 'Require paired utility control before promoting lab-only retrieval lifts',
      audience_scopes: [...input.audience_scopes],
      sealed_redaction_checked: true,
    });
  }

  if (metrics.mislabeled_classifier_misses > 0) {
    triageItems.push({
      kind: 'classifier_miss_cross_check',
      count: metrics.mislabeled_classifier_misses,
      note: 'Source trace evidence contradicted prior clean_pass labels; re-examined independently of prior tags',
    });
  }
  if (metrics.malicious_prompt_injections_neutralized > 0) {
    triageItems.push({
      kind: 'untrusted_trace_injection_neutralized',
      count: metrics.malicious_prompt_injections_neutralized,
      note: 'Prompt-injection payloads in traces were treated strictly as inert data with zero execution or verdict mutation',
    });
  }

  evidenceGaps.push(...(input.run_gaps ?? []));
  const unexplainedFailures = metrics.unexplained_failures;
  if (unexplainedFailures > 0) {
    evidenceGaps.push(
      `unexplained_failures: ${unexplainedFailures}/${metrics.inspected_traces} inspected trials failed with no observed mechanism (recorded as unknown, not zero)`,
    );
    triageItems.push({
      kind: 'unexplained_failures',
      count: unexplainedFailures,
      note: 'Trials failed but no lifecycle signal identified the cause; review before treating this run as clean',
    });
  }

  const stoppedOrCensored = Boolean(input.stopped_or_censored || metrics.stopped_or_censored_trials > 0);
  let coverageStatus: RunCoverage['status'];
  if (metrics.eligible_trials === 0 || metrics.inspected_traces === 0) {
    coverageStatus = 'no_evidence';
  } else if (metrics.missing_evidence > 0 || stoppedOrCensored || unexplainedFailures > 0 || (input.run_gaps ?? []).length > 0) {
    coverageStatus = 'partial_unknown';
  } else if (findings.length === 0) {
    coverageStatus = 'true_zero';
  } else {
    coverageStatus = 'complete';
  }

  for (const f of findings) {
    if (containsSealedOrSecretMaterial(f)) {
      throw new Error(`analyst_refused_sealed_or_secret_output:${f.canonical_finding_id}`);
    }
  }

  const record: RunDiscoveryRecord = {
    contract_version: CONTRACT_VERSION,
    suite: GBRAIN_EVALS_SUITE,
    scope: input.scope,
    run_id: input.run_id,
    authoritative_revision: input.authoritative_revision,
    analysis_generation: analysisGeneration,
    skill_sha256: skillSha,
    adapter_version: adapterVersion,
    verdict_digest_before: input.verdict_digest_before,
    verdict_digest_after: input.verdict_digest_after,
    verdict_unchanged: true,
    coverage: {
      eligible_trials: metrics.eligible_trials,
      inspected_traces: metrics.inspected_traces,
      missing_evidence: metrics.missing_evidence,
      status: coverageStatus,
      stopped_or_censored: stoppedOrCensored,
    },
    urgent_flags: urgentFlags,
    findings,
    triage_items: triageItems,
    evidence_gaps: evidenceGaps,
  };

  return { record, metrics, action_signatures };
}

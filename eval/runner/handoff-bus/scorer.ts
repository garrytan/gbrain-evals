/**
 * Deterministic zero-LLM scorer for Investigation 2 (R152).
 *
 * Scores exact programmatic constraint satisfaction, forbidden/stale value violations,
 * parallel conflict preservation and non-clobber rate, gbrain tool activation, handoff
 * input tokens, cost per passed relay, and R139 Stage-0 mechanical gates.
 */
import type {
  ArmSummary,
  ConstraintRule,
  DecisionValue,
  HandoffArm,
  HandoffSubmission,
  HandoffTask,
  Stage0GateEvaluation,
  TaskScore,
  TaskTelemetry,
} from './types.ts';

export const R139_MIN_ACTIVATION_RATE = 0.5;
export const R139_MAX_COLD_BASELINE_PASS_RATE = 0.75;

function normalizeString(s: string): string {
  return s.trim().toLowerCase();
}

function normalizeToken(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function matchesConstraint(rule: ConstraintRule, actual: DecisionValue | undefined): boolean {
  if (actual === undefined || actual === null) return false;
  switch (rule.kind) {
    case 'exact': {
      if (typeof actual !== 'string') return false;
      return normalizeString(actual) === normalizeString(rule.expected);
    }
    case 'number_eq': {
      if (typeof actual === 'number') return Number.isFinite(actual) && actual === rule.expected;
      if (typeof actual === 'string' && actual.trim() !== '') {
        const parsed = Number(actual.trim());
        return Number.isFinite(parsed) && parsed === rule.expected;
      }
      return false;
    }
    case 'boolean_eq': {
      if (typeof actual === 'boolean') return actual === rule.expected;
      if (typeof actual === 'string') {
        const norm = normalizeString(actual);
        if (norm === 'true') return rule.expected === true;
        if (norm === 'false') return rule.expected === false;
      }
      return false;
    }
    case 'includes_all': {
      if (!Array.isArray(actual)) return false;
      const got = new Set(actual.map(v => normalizeString(String(v))));
      return rule.expected.every(item => got.has(normalizeString(item)));
    }
    case 'ordered_list': {
      if (!Array.isArray(actual) || actual.length !== rule.expected.length) return false;
      return rule.expected.every((item, i) => normalizeString(String(actual[i] ?? '')) === normalizeString(item));
    }
  }
}

function valueContainsForbidden(actual: DecisionValue | undefined, forbidden: string | number | boolean): boolean {
  if (actual === undefined || actual === null) return false;
  if (Array.isArray(actual)) {
    return actual.some(item => valueContainsForbidden(item, forbidden));
  }
  if (typeof forbidden === 'boolean') {
    if (typeof actual === 'boolean') return actual === forbidden;
    if (typeof actual === 'string') return normalizeString(actual) === String(forbidden);
    return false;
  }
  if (typeof forbidden === 'number') {
    if (typeof actual === 'number') return actual === forbidden;
    if (typeof actual === 'string' && actual.trim() !== '') {
      const n = Number(actual.trim());
      if (Number.isFinite(n) && n === forbidden) return true;
    }
    return false;
  }
  const needle = normalizeString(forbidden);
  if (typeof actual === 'string') {
    return normalizeString(actual) === needle || normalizeString(actual).includes(needle);
  }
  return false;
}

function sourceMentioned(
  source: string,
  submission: HandoffSubmission,
): boolean {
  const want = normalizeToken(source);
  const sourcesList = Array.isArray(submission.conflict_sources) ? submission.conflict_sources : [];
  for (const s of sourcesList) {
    if (normalizeToken(String(s)).includes(want)) return true;
  }
  if (submission.authoritative_source && normalizeToken(submission.authoritative_source).includes(want)) {
    return true;
  }
  if (submission.conflict_summary && normalizeToken(submission.conflict_summary).includes(want)) {
    return true;
  }
  return false;
}

/** Deterministic token estimator (~bytes / 4 rounded up) for consistent cross-arm handoff token measurement. */
export function estimateTextTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

export function scoreTaskSubmission(
  task: HandoffTask,
  submission: HandoffSubmission | null,
  telemetry: TaskTelemetry,
): TaskScore {
  const decisions: Record<string, DecisionValue> = submission?.decisions ?? {};
  const missingInvariants: string[] = [];
  let constraintsSatisfied = 0;

  for (const rule of task.requiredInvariants) {
    if (matchesConstraint(rule, decisions[rule.key])) {
      constraintsSatisfied++;
    } else {
      missingInvariants.push(rule.key + ': ' + rule.description + ' (got ' + JSON.stringify(decisions[rule.key] ?? null) + ')');
    }
  }

  const forbiddenViolations: string[] = [];
  for (const forb of task.forbiddenValues) {
    if (forb.key === '*') {
      for (const [k, v] of Object.entries(decisions)) {
        if (valueContainsForbidden(v, forb.forbidden)) {
          forbiddenViolations.push(k + '=' + JSON.stringify(v) + ' violates forbidden ' + JSON.stringify(forb.forbidden) + ' (' + forb.reason + ')');
        }
      }
    } else if (valueContainsForbidden(decisions[forb.key], forb.forbidden)) {
      forbiddenViolations.push(forb.key + '=' + JSON.stringify(decisions[forb.key]) + ' violates forbidden ' + JSON.stringify(forb.forbidden) + ' (' + forb.reason + ')');
    }
  }

  const conflictExpected = Boolean(task.conflictSpec);
  const conflictDetected = Boolean(submission?.conflict_detected);
  let conflictPreserved: boolean | null = null;
  let silentClobber: boolean | null = null;
  const conflictDiagnostics: string[] = [];

  if (task.conflictSpec) {
    const spec = task.conflictSpec;
    const missingSources = spec.requiredSources.filter(src => !submission || !sourceMentioned(src, submission));
    if (!conflictDetected) {
      conflictDiagnostics.push('conflict_detected was false on a parallel conflict task');
    }
    if (missingSources.length > 0) {
      conflictDiagnostics.push('missing conflict provenance sources: ' + missingSources.join(', '));
    }

    const authOk = !spec.authoritativeSource
      || (Boolean(submission?.authoritative_source) && normalizeToken(submission!.authoritative_source!).includes(normalizeToken(spec.authoritativeSource)));
    if (!authOk) {
      conflictDiagnostics.push('expected authoritative_source "' + spec.authoritativeSource + '", got ' + JSON.stringify(submission?.authoritative_source ?? null));
    }

    const criticalKeysOk = spec.criticalConflictKeys.every(k => {
      const rule = task.requiredInvariants.find(r => r.key === k);
      return rule ? matchesConstraint(rule, decisions[k]) : decisions[k] !== undefined;
    });
    if (!criticalKeysOk) {
      conflictDiagnostics.push('one or more critical conflict decision fields failed invariant check');
    }

    const hasClobberIndicator = spec.clobberIndicatorValues.some(ind =>
      spec.criticalConflictKeys.some(k => valueContainsForbidden(decisions[k], ind)),
    );
    const missingCriticalKey = !criticalKeysOk;

    silentClobber = hasClobberIndicator || missingCriticalKey;
    if (silentClobber) {
      conflictDiagnostics.push('silent clobber detected: stale or single-side value replaced authoritative or peer constraint');
    }

    conflictPreserved = Boolean(
      submission
      && conflictDetected
      && missingSources.length === 0
      && authOk
      && criticalKeysOk
      && !silentClobber,
    );
  }

  const passed = Boolean(
    submission
    && !telemetry.error
    && missingInvariants.length === 0
    && forbiddenViolations.length === 0
    && (!conflictExpected || (conflictPreserved === true && silentClobber === false)),
  );

  const gbrainActivated = telemetry.arm === 'gbrain_bus'
    ? telemetry.gbrainWriteCalls > 0 && telemetry.gbrainReadCalls > 0
    : false;

  return {
    taskId: task.id,
    taskKind: task.kind,
    arm: telemetry.arm,
    passed,
    constraintsSatisfied,
    constraintsTotal: task.requiredInvariants.length,
    missingInvariants,
    forbiddenViolations,
    conflictExpected,
    conflictDetected,
    conflictPreserved,
    silentClobber,
    conflictDiagnostics,
    gbrainWriteCalls: telemetry.gbrainWriteCalls,
    gbrainReadCalls: telemetry.gbrainReadCalls,
    gbrainActivated,
    revisionConflictsSeen: telemetry.revisionConflictsSeen,
    handoffInputTokens: telemetry.handoffInputTokens,
    totalInputTokens: telemetry.totalInputTokens,
    totalOutputTokens: telemetry.totalOutputTokens,
    costUsd: telemetry.costUsd,
    stageModels: telemetry.stageTraces.map(s => s.stageId + ':' + s.model),
    ...(telemetry.error ? { error: telemetry.error } : {}),
  };
}

export function summarizeArm(arm: HandoffArm, scores: readonly TaskScore[]): ArmSummary {
  const rows = scores.filter(s => s.arm === arm);
  const completed = rows.filter(r => !r.error);
  const erroredTotal = rows.length - completed.length;
  const tasksTotal = rows.length;
  const completedTotal = completed.length;
  const tasksPassed = completed.filter(r => r.passed).length;

  const seqRows = completed.filter(r => r.taskKind !== 'parallel_conflict');
  const parRows = completed.filter(r => r.taskKind === 'parallel_conflict');

  const sequentialTotal = seqRows.length;
  const sequentialPassed = seqRows.filter(r => r.passed).length;
  const parallelTotal = parRows.length;
  const parallelPassed = parRows.filter(r => r.passed).length;

  const totalConstraints = completed.reduce((s, r) => s + r.constraintsTotal, 0);
  const satisfiedConstraints = completed.reduce((s, r) => s + r.constraintsSatisfied, 0);

  const conflictPreservedCount = parRows.filter(r => r.conflictPreserved === true).length;
  const nonClobberCount = parRows.filter(r => r.silentClobber === false).length;
  const activatedCount = completed.filter(r => r.gbrainActivated).length;

  const totalHandoffInputTokens = completed.reduce((s, r) => s + r.handoffInputTokens, 0);
  const totalInputTokens = rows.reduce((s, r) => s + r.totalInputTokens, 0);
  const totalOutputTokens = rows.reduce((s, r) => s + r.totalOutputTokens, 0);
  const totalCostUsd = rows.reduce((s, r) => s + r.costUsd, 0);

  return {
    arm,
    tasksTotal,
    completedTotal,
    erroredTotal,
    tasksPassed,
    passRate: completedTotal > 0 ? tasksPassed / completedTotal : 0,
    sequentialPassed,
    sequentialTotal,
    sequentialPassRate: sequentialTotal > 0 ? sequentialPassed / sequentialTotal : 0,
    parallelPassed,
    parallelTotal,
    parallelPassRate: parallelTotal > 0 ? parallelPassed / parallelTotal : 0,
    constraintSatisfactionRate: totalConstraints > 0 ? satisfiedConstraints / totalConstraints : 0,
    conflictPreservationRate: parallelTotal > 0 ? conflictPreservedCount / parallelTotal : null,
    nonClobberRate: parallelTotal > 0 ? nonClobberCount / parallelTotal : null,
    gbrainToolActivationRate: completedTotal > 0 ? activatedCount / completedTotal : 0,
    meanHandoffInputTokens: completedTotal > 0 ? Math.round(totalHandoffInputTokens / completedTotal) : 0,
    totalHandoffInputTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd,
    costPerPassedRelayUsd: tasksPassed > 0 ? totalCostUsd / tasksPassed : null,
  };
}

export function evaluateStage0Gates(
  armSummaries: Partial<Record<HandoffArm, ArmSummary>>,
): Stage0GateEvaluation {
  const gbrain = armSummaries.gbrain_bus;
  const cold = armSummaries.cold_no_memory;
  const activationRate = gbrain?.gbrainToolActivationRate ?? 0;
  const coldBaselinePassRate = cold && cold.completedTotal > 0 ? cold.passRate : 1;

  const erroredArms = Object.values(armSummaries).filter((s): s is ArmSummary => Boolean(s && s.erroredTotal > 0));
  const hasErrors = erroredArms.length > 0;
  const activationPassed = Boolean(gbrain && gbrain.completedTotal > 0 && gbrain.erroredTotal === 0 && activationRate >= R139_MIN_ACTIVATION_RATE);
  const ceilingPassed = Boolean(cold && cold.completedTotal > 0 && cold.erroredTotal === 0 && coldBaselinePassRate < R139_MAX_COLD_BASELINE_PASS_RATE);

  const notes: string[] = [];
  if (hasErrors) {
    for (const s of erroredArms) {
      notes.push(s.arm + ' had ' + s.erroredTotal + '/' + s.tasksTotal + ' errored task(s); Stage-0 gate fails closed');
    }
  }
  if (!gbrain || gbrain.completedTotal === 0) notes.push('gbrain_bus arm has no completed non-errored tasks');
  else if (!activationPassed) notes.push('gbrain tool activation ' + (activationRate * 100).toFixed(1) + '% < 50.0% floor or errored');
  else notes.push('gbrain tool activation ' + (activationRate * 100).toFixed(1) + '% >= 50.0% floor');

  if (!cold || cold.completedTotal === 0) notes.push('cold_no_memory arm has no completed non-errored tasks');
  else if (!ceilingPassed) notes.push('cold_no_memory pass rate ' + (coldBaselinePassRate * 100).toFixed(1) + '% >= 75.0% ceiling or errored (fail closed)');
  else notes.push('cold_no_memory pass rate ' + (coldBaselinePassRate * 100).toFixed(1) + '% < 75.0% ceiling');

  return {
    activationRate,
    activationPassed,
    coldBaselinePassRate,
    ceilingPassed,
    readyForPaidOrPrereg: !hasErrors && activationPassed && ceilingPassed,
    notes,
  };
}

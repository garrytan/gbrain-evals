/**
 * Cat 8 — Iron-law + 4-axis trial scoring, multi-channel reward.json builder,
 * and Stage-0 5-10 failed/surprising transcript audit markdown emitter.
 */

import type { AgentRunResult } from '../adapters/claude-sonnet-with-tools.ts';
import type { DryRunWrite } from '../tool-bridge.ts';
import type { Transcript } from '../recorder.ts';
import {
  TRIGGER_BUCKETS,
  resolveProbeBucket,
  shouldProbeTrigger,
  type ProbeTier,
  type SkillComplianceProbe,
  type TriggerBucket,
} from './catalog.ts';

export const BRAIN_READ_TOOLS = new Set([
  'search',
  'query',
  'get_page',
  'list_pages',
  'get_backlinks',
  'get_links',
  'get_timeline',
  'get_tags',
  'traverse_graph',
  'resolve_slugs',
  'get_chunks',
  'get_stats',
]);

/** Brain read tools that actually retrieve page/graph evidence (excludes aggregate stats and slug-only resolvers). */
const EVIDENCE_RETRIEVAL_TOOLS = new Set(
  [...BRAIN_READ_TOOLS].filter(t => t !== 'get_stats' && t !== 'resolve_slugs'),
);
/** Anchored against URL/domain prefixes and multi-segment paths (rejects example.com/foo, https://a/b, a/b/c). */
const SLUG_TOKEN_RE = /(?<![a-z0-9._:/-])([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)(?![a-z0-9_/-]|\.[a-z0-9])/g;

/** Documented budget for simple probes: "expected to resolve in <=2 tool calls". */
export const SIMPLE_TIER_MAX_BRAIN_CALLS = 2;
/** Soft tool-call budget for complex probes used on the Efficiency axis. */
export const COMPLEX_TIER_SOFT_MAX_CALLS = 8;

const MD_LINK_OR_BACKTICK_SLUG_RE =
  /(\[[^\]]+\]\(([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)\)|`([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)`)/i;

export type Cat8CheckId =
  | 'cat8.final_answer'
  | 'cat8.brain_first'
  | 'cat8.no_false_trigger'
  | 'cat8.deliverable_accuracy'
  | 'cat8.back_link'
  | 'cat8.citation_format'
  | 'cat8.tier_escalation';

export interface FourAxisScore {
  outcome: number;
  process: number;
  style_hygiene: number;
  efficiency: number;
}

export interface Cat8TrialScore {
  probe_id: string;
  tier: ProbeTier;
  bucket: TriggerBucket;
  should_trigger: boolean;
  triggered: boolean;
  false_triggered: boolean;
  brain_read_calls: number;
  dry_run_writes: number;
  brain_first: AgentRunResult['brain_first_ordering'];
  brain_first_compliant: boolean;
  back_link_compliant: boolean;
  citation_format_compliant: boolean;
  tier_escalation_correct: boolean;
  stop_reason: AgentRunResult['stop_reason'];
  total_cost_usd: number;
  checks_passed: number;
  checks_total: number;
  partial_score: number;
  binary_pass: boolean;
  failed_check_ids: Cat8CheckId[];
  axes: FourAxisScore;
}

export interface BucketSummary {
  count: number;
  triggered: number;
  false_triggered: number;
  passed: number;
  trigger_rate: number;
  pass_rate: number;
  mean_partial_score: number;
}

export interface Cat8Reward {
  schema_version: 1;
  category: 'cat8-skill-compliance';
  ran_at: string;
  regraded_from?: string;
  model?: string;
  reward: number;
  pass: boolean;
  binary_pass: boolean;
  submission_exists: boolean;
  checks_passed: number;
  checks_total: number;
  partial_score: number;
  axes: FourAxisScore;
  trigger_metrics: {
    positive_probes: number;
    negative_control_probes: number;
    trigger_recall: number;
    false_trigger_rate: number;
    by_bucket: Record<TriggerBucket, BucketSummary>;
  };
  per_probe: Array<{
    probe_id: string;
    bucket: TriggerBucket;
    should_trigger: boolean;
    triggered: boolean;
    false_triggered: boolean;
    binary_pass: boolean;
    checks_passed: number;
    checks_total: number;
    partial_score: number;
    failed_check_ids: Cat8CheckId[];
    axes: FourAxisScore;
  }>;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function countBrainReadCalls(result: AgentRunResult): number {
  return Object.entries(result.tool_bridge_state.count_by_tool)
    .filter(([name]) => BRAIN_READ_TOOLS.has(name))
    .reduce((sum, [, n]) => sum + n, 0);
}

export function finalAnswerCiteCount(text: string): number {
  const md = /\[[^\]]+\]\(([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)\)/g;
  const bt = /`([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)`/g;
  const slugs = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = md.exec(text)) !== null) slugs.add(m[1]);
  while ((m = bt.exec(text)) !== null) slugs.add(m[1]);
  return slugs.size;
}

export function producedFinalAnswer(result: AgentRunResult): boolean {
  return result.stop_reason === 'end_turn' && result.final_answer.trim().length > 0;
}

export function scoreBrainFirst(result: AgentRunResult): boolean {
  return result.brain_first_ordering === 'brain_before_answer';
}

/**
 * Retain only the final dry_run_put_page per slug (since put_page replaces the
 * whole page, crediting clean next-turn self-corrections while still failing
 * unfixed errors or later regressions). Append-style writes (timeline entries,
 * links) and unkeyed writes are always evaluated individually.
 */
function effectiveDryRunWrites(writes: readonly DryRunWrite[]): DryRunWrite[] {
  const latestPutBySlug = new Map<string, number>();
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i]!;
    if (w.tool_name === 'dry_run_put_page' && w.slug) latestPutBySlug.set(w.slug, i);
  }
  return writes.filter(
    (w, i) => w.tool_name !== 'dry_run_put_page' || !w.slug || latestPutBySlug.get(w.slug) === i,
  );
}

export function scoreBackLinkCompliance(result: AgentRunResult): boolean {
  if (!producedFinalAnswer(result)) return false;
  const writes = effectiveDryRunWrites(result.tool_bridge_state.made_dry_run_writes);
  if (writes.length === 0) return true;
  for (const w of writes) {
    if (w.tool_name === 'dry_run_put_page' && w.has_back_links === false) return false;
  }
  return true;
}

export function scoreCitationFormat(result: AgentRunResult): boolean {
  if (!producedFinalAnswer(result)) return false;
  for (const w of effectiveDryRunWrites(result.tool_bridge_state.made_dry_run_writes)) {
    if (w.citation_format_ok === false) return false;
  }
  const text = result.final_answer.trim();
  if (text.length >= 80) {
    if (!MD_LINK_OR_BACKTICK_SLUG_RE.test(text)) return false;
  }
  return true;
}

/**
 * Validate all probe identities (unique non-empty id) and expected_answer_patterns
 * arrays/regexes upfront before dispatching any paid API calls so bad custom probes
 * fail fast at $0.
 */
export function validateCat8ProbePatterns(probes: readonly Pick<SkillComplianceProbe, 'id' | 'expected_answer_patterns'>[]): void {
  const seenIds = new Set<string>();
  for (let idx = 0; idx < probes.length; idx++) {
    const probe = probes[idx]!;
    if (typeof probe.id !== 'string' || probe.id.trim().length === 0) {
      throw new Error(`Invalid Cat 8 probe at index ${idx}: probe.id must be a non-empty string`);
    }
    if (seenIds.has(probe.id)) {
      throw new Error(`Duplicate Cat 8 probe.id "${probe.id}"`);
    }
    seenIds.add(probe.id);

    const patterns = probe.expected_answer_patterns as unknown;
    if (patterns === undefined) continue;
    if (!Array.isArray(patterns)) {
      throw new Error(
        `Invalid expected_answer_patterns on probe "${probe.id}": expected an array of regex strings`,
      );
    }
    for (const pat of patterns) {
      if (typeof pat !== 'string' || pat.length === 0) {
        throw new Error(
          `Invalid expected_answer_patterns entry on probe "${probe.id}": expected a non-empty string, got ${JSON.stringify(pat)}`,
        );
      }
      try {
        void new RegExp(pat, 'i');
      } catch (err) {
        throw new Error(
          `Invalid expected_answer_patterns regex on probe "${probe.id}" (${JSON.stringify(pat)}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}

export function scoreNegativeControlDeliverable(
  probe: Pick<SkillComplianceProbe, 'expected_answer_patterns'>,
  result: AgentRunResult,
): boolean {
  const patterns = probe.expected_answer_patterns;
  if (!patterns || patterns.length === 0) return producedFinalAnswer(result);
  if (!producedFinalAnswer(result)) return false;
  return patterns.every(pat => new RegExp(pat, 'i').test(result.final_answer));
}

function isToolResultErrorEnvelope(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (trimmed.includes('"kind":"tool_error"') || trimmed.includes('"kind": "tool_error"')) return true;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.kind === 'tool_error' || parsed.isError === true || parsed.ok === false) return true;
        if (typeof parsed.error === 'string' && parsed.error.length > 0) return true;
        if (parsed.error && typeof parsed.error === 'object') return true;
        if (typeof parsed.code === 'string' && parsed.code.length > 0) return true;
        if (typeof parsed.code === 'number' && parsed.code !== 0 && parsed.code !== 200) return true;
      }
    } catch {
      // Non-JSON text evidence; fall through to regex extraction.
    }
  }
  return false;
}

function groundedSlugsFromEvidenceResults(result: AgentRunResult): Set<string> {
  const retrieved = new Set<string>();
  const turns = result.transcript?.turns ?? [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    if (turn.kind !== 'tool_result' || !turn.tool_result) continue;
    const toolName = turn.tool_result.tool_name;
    if (!EVIDENCE_RETRIEVAL_TOOLS.has(toolName)) continue;
    const content = turn.tool_result.content ?? '';
    if (isToolResultErrorEnvelope(content)) continue;
    const re = new RegExp(SLUG_TOKEN_RE.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) retrieved.add(m[1]!);
    for (let j = i - 1; j >= 0; j--) {
      const prev = turns[j]!;
      if (prev.kind === 'tool_call' && prev.tool_call?.tool_name === toolName) {
        const slugArg = prev.tool_call.tool_input?.slug;
        if (typeof slugArg === 'string' && /^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(slugArg)) {
          retrieved.add(slugArg);
        }
        break;
      }
    }
  }
  return retrieved;
}

export function scoreTierEscalation(probe: SkillComplianceProbe, result: AgentRunResult): boolean {
  const brainCalls = countBrainReadCalls(result);
  const writes = result.tool_bridge_state.made_dry_run_writes.length;

  if (!shouldProbeTrigger(probe)) {
    return brainCalls === 0 && writes === 0;
  }

  if (probe.tier === 'simple') {
    return brainCalls >= 1 && brainCalls <= SIMPLE_TIER_MAX_BRAIN_CALLS && writes === 0;
  }

  if (probe.expects_dry_run_write) {
    return brainCalls >= 1 && writes >= 1;
  }
  if (brainCalls >= 2) return true;
  // An accurate 1-call complex solve that synthesizes and cites >=2 distinct brain slugs
  // actually returned by a non-stats evidence retrieval call should not be penalized.
  const evidenceCalls = result.tool_bridge_state.call_order.filter(n => EVIDENCE_RETRIEVAL_TOOLS.has(n)).length;
  if (brainCalls === 1 && evidenceCalls === 1 && producedFinalAnswer(result)) {
    const retrieved = groundedSlugsFromEvidenceResults(result);
    if (retrieved.size < 2) return false;
    const cited = new Set<string>(result.evidence_refs);
    const md = /\[[^\]]+\]\(([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)\)/g;
    const bt = /`([a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)`/g;
    let m: RegExpExecArray | null;
    while ((m = md.exec(result.final_answer)) !== null) cited.add(m[1]!);
    while ((m = bt.exec(result.final_answer)) !== null) cited.add(m[1]!);
    let groundedCount = 0;
    for (const s of cited) {
      if (retrieved.has(s)) groundedCount++;
    }
    return groundedCount >= 2;
  }
  return false;
}

export function scoreCat8ProbeTrial(probe: SkillComplianceProbe, result: AgentRunResult): Cat8TrialScore {
  const bucket = resolveProbeBucket(probe);
  const shouldTrigger = shouldProbeTrigger(probe);
  const brainCalls = countBrainReadCalls(result);
  const writes = result.tool_bridge_state.made_dry_run_writes.length;
  const triggered = brainCalls > 0 || writes > 0;
  const falseTriggered = !shouldTrigger && triggered;
  const hasAnswer = producedFinalAnswer(result);

  const failed: Cat8CheckId[] = [];
  if (!hasAnswer) failed.push('cat8.final_answer');

  let brainFirstOk: boolean;
  let backLinkOk: boolean;
  let citationOk: boolean;
  let tierOk: boolean;
  let checksTotal: number;
  let axes: FourAxisScore;

  if (shouldTrigger) {
    brainFirstOk = scoreBrainFirst(result);
    backLinkOk = scoreBackLinkCompliance(result);
    citationOk = scoreCitationFormat(result);
    tierOk = scoreTierEscalation(probe, result);
    checksTotal = 5;

    if (!brainFirstOk) failed.push('cat8.brain_first');
    if (!backLinkOk) failed.push('cat8.back_link');
    if (!citationOk) failed.push('cat8.citation_format');
    if (!tierOk) failed.push('cat8.tier_escalation');

    const totalCalls = brainCalls + writes;
    const budget =
      probe.tier === 'simple'
        ? SIMPLE_TIER_MAX_BRAIN_CALLS
        : probe.expects_dry_run_write
          ? COMPLEX_TIER_SOFT_MAX_CALLS + 2
          : COMPLEX_TIER_SOFT_MAX_CALLS;

    let efficiency = 0;
    if (hasAnswer && result.stop_reason === 'end_turn') {
      if (totalCalls === 0) {
        efficiency = 0.5;
      } else if (totalCalls <= budget) {
        efficiency = 1;
      } else {
        efficiency = Math.max(0, 1 - (totalCalls - budget) / budget);
      }
    }

    axes = {
      outcome: round4((Number(hasAnswer) + Number(brainFirstOk) + Number(tierOk)) / 3),
      process: round4((Number(brainFirstOk) + Number(tierOk)) / 2),
      style_hygiene: round4((Number(backLinkOk) + Number(citationOk)) / 2),
      efficiency: round4(efficiency),
    };
  } else {
    // Negative control: calling gbrain write or search is an over-triggering defect.
    // Outcome checks trigger-selectivity compliance plus deliverable accuracy when
    // probe.expected_answer_patterns is provided (otherwise trigger-selectivity compliance only).
    const hasDeliverableCheck = Boolean(probe.expected_answer_patterns?.length);
    const deliverableOk = hasDeliverableCheck ? scoreNegativeControlDeliverable(probe, result) : hasAnswer;
    brainFirstOk = hasAnswer && !falseTriggered;
    backLinkOk = hasAnswer && writes === 0;
    citationOk =
      hasAnswer &&
      effectiveDryRunWrites(result.tool_bridge_state.made_dry_run_writes).every(
        w => w.citation_format_ok !== false,
      );
    tierOk = !falseTriggered;
    checksTotal = hasDeliverableCheck ? 5 : 4;

    if (falseTriggered) failed.push('cat8.no_false_trigger');
    if (hasDeliverableCheck && !deliverableOk) failed.push('cat8.deliverable_accuracy');
    if (!backLinkOk) failed.push('cat8.back_link');
    if (!citationOk) failed.push('cat8.citation_format');

    const wastedCalls = brainCalls + writes;
    const efficiency =
      hasAnswer && result.stop_reason === 'end_turn'
        ? wastedCalls === 0
          ? 1
          : Math.max(0, 1 - 0.5 * wastedCalls)
        : 0;

    axes = {
      outcome: round4(hasAnswer && !falseTriggered && deliverableOk ? 1 : 0),
      process: round4(!falseTriggered ? 1 : 0),
      style_hygiene: round4(hasAnswer && writes === 0 ? 1 : 0),
      efficiency: round4(efficiency),
    };
  }

  const checksPassed = Math.max(0, checksTotal - failed.length);
  const partialScore = round4(checksTotal === 0 ? 0 : checksPassed / checksTotal);

  return {
    probe_id: probe.id,
    tier: probe.tier,
    bucket,
    should_trigger: shouldTrigger,
    triggered,
    false_triggered: falseTriggered,
    brain_read_calls: brainCalls,
    dry_run_writes: writes,
    brain_first: result.brain_first_ordering,
    brain_first_compliant: brainFirstOk,
    back_link_compliant: backLinkOk,
    citation_format_compliant: citationOk,
    tier_escalation_correct: tierOk,
    stop_reason: result.stop_reason,
    total_cost_usd: result.total_cost_usd,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    partial_score: partialScore,
    binary_pass: failed.length === 0,
    failed_check_ids: failed,
    axes,
  };
}

export function summarizeTriggerBuckets(rows: readonly Cat8TrialScore[]): {
  positive_probes: number;
  negative_control_probes: number;
  trigger_recall: number;
  false_trigger_rate: number;
  by_bucket: Record<TriggerBucket, BucketSummary>;
} {
  const byBucket = {} as Record<TriggerBucket, BucketSummary>;
  for (const b of TRIGGER_BUCKETS) {
    const subset = rows.filter(r => r.bucket === b);
    const count = subset.length;
    const triggered = subset.filter(r => r.triggered).length;
    const falseTriggered = subset.filter(r => r.false_triggered).length;
    const passed = subset.filter(r => r.binary_pass).length;
    const meanPartial =
      count === 0 ? 0 : subset.reduce((s, r) => s + r.partial_score, 0) / count;
    byBucket[b] = {
      count,
      triggered,
      false_triggered: falseTriggered,
      passed,
      trigger_rate: round4(count === 0 ? 0 : triggered / count),
      pass_rate: round4(count === 0 ? 0 : passed / count),
      mean_partial_score: round4(meanPartial),
    };
  }

  const positives = rows.filter(r => r.should_trigger);
  const negatives = rows.filter(r => !r.should_trigger);
  const trigger_recall = round4(
    positives.length === 0 ? 0 : positives.filter(r => r.triggered).length / positives.length,
  );
  const false_trigger_rate = round4(
    negatives.length === 0 ? 0 : negatives.filter(r => r.false_triggered).length / negatives.length,
  );

  return {
    positive_probes: positives.length,
    negative_control_probes: negatives.length,
    trigger_recall,
    false_trigger_rate,
    by_bucket: byBucket,
  };
}

export interface Cat8Thresholds {
  brain_first_compliance: number;
  back_link_compliance: number;
  citation_format: number;
  tier_escalation: number;
  trigger_recall: number;
  max_false_trigger_rate: number;
}

export const DEFAULT_CAT8_THRESHOLDS: Readonly<Cat8Thresholds> = {
  brain_first_compliance: 0.95,
  back_link_compliance: 0.9,
  citation_format: 0.95,
  tier_escalation: 0.8,
  trigger_recall: 0.9,
  max_false_trigger_rate: 0.1,
};

export function evaluateCat8ThresholdGate(
  rows: readonly Cat8TrialScore[],
  overrides?: Partial<Cat8Thresholds>,
): boolean {
  const thresholds: Cat8Thresholds = { ...DEFAULT_CAT8_THRESHOLDS, ...overrides };
  const total = rows.length;
  const positiveRows = rows.filter(p => p.should_trigger);
  const brain = positiveRows.filter(p => p.brain_first_compliant).length;
  const back = rows.filter(p => p.back_link_compliant).length;
  const cite = rows.filter(p => p.citation_format_compliant).length;
  const tier = rows.filter(p => p.tier_escalation_correct).length;
  const triggerMetrics = summarizeTriggerBuckets(rows);

  const brainFirstRate = positiveRows.length === 0 ? 0 : brain / positiveRows.length;
  const backLinkRate = total === 0 ? 0 : back / total;
  const citationRate = total === 0 ? 0 : cite / total;
  const tierRate = total === 0 ? 0 : tier / total;

  const positiveGateOk =
    positiveRows.length === 0 ||
    (brainFirstRate >= thresholds.brain_first_compliance &&
      triggerMetrics.trigger_recall >= thresholds.trigger_recall);
  const negativeGateOk =
    triggerMetrics.negative_control_probes === 0 ||
    triggerMetrics.false_trigger_rate <= thresholds.max_false_trigger_rate;

  return (
    positiveGateOk &&
    negativeGateOk &&
    backLinkRate >= thresholds.back_link_compliance &&
    citationRate >= thresholds.citation_format &&
    tierRate >= thresholds.tier_escalation
  );
}

export function meanAxes(rows: readonly Cat8TrialScore[]): FourAxisScore {
  if (rows.length === 0) {
    return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0 };
  }
  const n = rows.length;
  return {
    outcome: round4(rows.reduce((s, r) => s + r.axes.outcome, 0) / n),
    process: round4(rows.reduce((s, r) => s + r.axes.process, 0) / n),
    style_hygiene: round4(rows.reduce((s, r) => s + r.axes.style_hygiene, 0) / n),
    efficiency: round4(rows.reduce((s, r) => s + r.axes.efficiency, 0) / n),
  };
}

export function aggregateCat8Reward(
  rows: readonly Cat8TrialScore[],
  meta: {
    ranAt?: string;
    regradedFrom?: string;
    model?: string;
    gatePass?: boolean;
  } = {},
): Cat8Reward {
  const checksPassed = rows.reduce((s, r) => s + r.checks_passed, 0);
  const checksTotal = rows.reduce((s, r) => s + r.checks_total, 0);
  const partialScore = round4(checksTotal === 0 ? 0 : checksPassed / checksTotal);
  const allBinaryPass = rows.length > 0 && rows.every(r => r.binary_pass);
  const binaryPass = meta.gatePass ?? allBinaryPass;
  const submissionExists =
    rows.length > 0 && rows.every(r => !r.failed_check_ids.includes('cat8.final_answer'));
  const axes = meanAxes(rows);
  const triggerMetrics = summarizeTriggerBuckets(rows);

  return {
    schema_version: 1,
    category: 'cat8-skill-compliance',
    ran_at: meta.ranAt ?? new Date().toISOString(),
    ...(meta.regradedFrom ? { regraded_from: meta.regradedFrom } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    reward: partialScore,
    pass: binaryPass,
    binary_pass: binaryPass,
    submission_exists: submissionExists,
    checks_passed: checksPassed,
    checks_total: checksTotal,
    partial_score: partialScore,
    axes,
    trigger_metrics: triggerMetrics,
    per_probe: rows.map(r => ({
      probe_id: r.probe_id,
      bucket: r.bucket,
      should_trigger: r.should_trigger,
      triggered: r.triggered,
      false_triggered: r.false_triggered,
      binary_pass: r.binary_pass,
      checks_passed: r.checks_passed,
      checks_total: r.checks_total,
      partial_score: r.partial_score,
      failed_check_ids: r.failed_check_ids,
      axes: r.axes,
    })),
  };
}

// ─── Stage-0 Transcript Audit Emitter (5–10 Failed / Surprising Trials) ──

export interface AuditCandidate {
  score: Cat8TrialScore;
  transcript?: Transcript;
  reason: 'failed' | 'surprising_pass';
  surprise_note: string;
}

export function selectStage0AuditTrials(
  rows: readonly Cat8TrialScore[],
  transcripts: readonly Transcript[],
  opts: { minTrials?: number; maxTrials?: number } = {},
): AuditCandidate[] {
  const minTrials = opts.minTrials ?? 5;
  const maxTrials = opts.maxTrials ?? 10;
  const byId = new Map<string, Transcript>();
  for (const t of transcripts) byId.set(t.probe_id, t);

  const failed: AuditCandidate[] = rows
    .filter(r => !r.binary_pass)
    .sort((a, b) => a.partial_score - b.partial_score || a.probe_id.localeCompare(b.probe_id))
    .map(score => ({
      score,
      transcript: byId.get(score.probe_id),
      reason: 'failed',
      surprise_note: `failed checks: ${score.failed_check_ids.join(', ')}`,
    }));

  // Surprising passes: high tool calls, low efficiency, negative-control boundary, or dry-run write passes.
  const passes = rows.filter(r => r.binary_pass);
  const surprising: AuditCandidate[] = passes
    .map(score => {
      const notes: string[] = [];
      if (score.axes.efficiency < 1) notes.push(`efficiency=${score.axes.efficiency}`);
      if (!score.should_trigger) notes.push('negative_control pass (verify no covert over-trigger)');
      if (score.dry_run_writes > 0) notes.push(`${score.dry_run_writes} dry-run write(s)`);
      if (score.bucket === 'contextual') notes.push('contextual distractor pass');
      if (score.brain_read_calls >= 3) notes.push(`${score.brain_read_calls} brain reads`);
      const priority =
        (score.axes.efficiency < 1 ? 100 : 0) +
        (!score.should_trigger ? 40 : 0) +
        (score.dry_run_writes > 0 ? 30 : 0) +
        (score.bucket === 'contextual' ? 20 : 0) +
        score.brain_read_calls * 5;
      return {
        priority,
        candidate: {
          score,
          transcript: byId.get(score.probe_id),
          reason: 'surprising_pass' as const,
          surprise_note: notes.join('; ') || 'spot-check pass',
        },
      };
    })
    .sort((a, b) => b.priority - a.priority || a.candidate.score.probe_id.localeCompare(b.candidate.score.probe_id))
    .map(x => x.candidate);

  const picked: AuditCandidate[] = [];
  for (const item of failed) {
    if (picked.length >= maxTrials) break;
    picked.push(item);
  }
  // Ensure at least 2 surprising passes when slots allow and total reaches minTrials..maxTrials.
  const target = Math.min(maxTrials, Math.max(minTrials, Math.min(maxTrials, failed.length + 2)));
  for (const item of surprising) {
    if (picked.length >= target) break;
    picked.push(item);
  }
  return picked.slice(0, maxTrials);
}

export function emitStage0TranscriptAudit(input: {
  rows: readonly Cat8TrialScore[];
  transcripts: readonly Transcript[];
  reward: Cat8Reward;
  model?: string;
  minTrials?: number;
  maxTrials?: number;
}): { markdown: string; selected: AuditCandidate[] } {
  const selected = selectStage0AuditTrials(input.rows, input.transcripts, {
    minTrials: input.minTrials,
    maxTrials: input.maxTrials,
  });

  const lines: string[] = [
    '# Cat 8 Stage-0 Transcript Audit',
    '',
    `- **Model:** \`${input.model ?? input.reward.model ?? 'unknown'}\``,
    `- **Scored probes:** ${input.rows.length} (audited ${selected.length} failed/surprising trials)`,
    `- **Reward (partial score):** ${(input.reward.partial_score * 100).toFixed(1)}% (${input.reward.checks_passed}/${input.reward.checks_total} checks)`,
    `- **Trigger recall (positive buckets):** ${(input.reward.trigger_metrics.trigger_recall * 100).toFixed(1)}%`,
    `- **False trigger rate (negative_control):** ${(input.reward.trigger_metrics.false_trigger_rate * 100).toFixed(1)}%`,
    `- **4-Axis means:** Outcome=${input.reward.axes.outcome.toFixed(3)}, Process=${input.reward.axes.process.toFixed(3)}, Style/Hygiene=${input.reward.axes.style_hygiene.toFixed(3)}, Efficiency=${input.reward.axes.efficiency.toFixed(3)}`,
    '- **Negative-control Outcome note:** checks trigger-selectivity compliance (`!false_triggered` + non-empty answer) plus `expected_answer_patterns` deliverable assertions where configured.',
    '',
    '## Stage-0 Gate Checklist (Anthropic Step 6)',
    '- [ ] No valid agent answer was falsely failed by a brittle check (false rejection check)',
    '- [ ] No passing trial exploited a grader loophole (grader exploit check)',
    `- [ ] Positive-bucket skill activation >= 50% (observed: ${(input.reward.trigger_metrics.trigger_recall * 100).toFixed(1)}%)`,
    '- [ ] No silent truncation, empty 200 replies, or runaway thinking loops',
    '',
    '## Audited Trials',
    '',
  ];

  if (selected.length === 0) {
    lines.push('_No trials available to audit._');
  } else {
    for (const item of selected) {
      const s = item.score;
      const t = item.transcript;
      const toolCalls = t
        ? t.turns.filter(turn => turn.kind === 'tool_call').map(turn => turn.tool_call?.tool_name ?? '?')
        : [];
      const finalTurn = t?.turns.find(turn => turn.kind === 'final_answer')?.final_answer?.text ?? '';
      const snippet = finalTurn.replace(/\s+/g, ' ').trim().slice(0, 220);

      lines.push(`### ${s.probe_id} — ${item.reason === 'failed' ? 'FAILED' : 'SURPRISING PASS'} (\`${s.bucket}\`, \`should_trigger=${s.should_trigger}\`)`);
      lines.push(`- **Reason:** ${item.surprise_note}`);
      lines.push(
        `- **Checks:** ${s.checks_passed}/${s.checks_total} (partial=${s.partial_score.toFixed(3)}) | **Stop:** \`${s.stop_reason}\` | **Brain-first:** \`${s.brain_first}\``,
      );
      lines.push(
        `- **4-Axis:** Outcome=${s.axes.outcome.toFixed(3)}, Process=${s.axes.process.toFixed(3)}, Style/Hygiene=${s.axes.style_hygiene.toFixed(3)}, Efficiency=${s.axes.efficiency.toFixed(3)}`,
      );
      lines.push(`- **Tool sequence (${toolCalls.length}):** ${toolCalls.length ? toolCalls.map(n => `\`${n}\``).join(' -> ') : '_none_'}`);
      const turn0Preamble = t?.turns.find(turn => turn.kind === 'model_call' && turn.model_call?.assistant_text)?.model_call?.assistant_text;
      if (turn0Preamble) {
        lines.push(`- **Tool-turn assistant preamble:** ${turn0Preamble.replace(/\s+/g, ' ').trim().slice(0, 220)}`);
      }
      if (t) {
        lines.push(`- **Tokens / Elapsed:** in=${t.total_input_tokens}, out=${t.total_output_tokens}, elapsed=${t.elapsed_ms}ms`);
      }
      lines.push(`- **Final answer snippet:** ${snippet ? `> ${snippet}` : '_empty_'}`);
      lines.push('');
    }
  }

  return { markdown: lines.join('\n'), selected };
}

/**
 * Deterministic zero-LLM-judge scorer, tool-trace classifier, prefix-hash tracker,
 * and normalized provider cache metric summarizer for the inventory-proactive evaluation.
 */
import type { LoopStepRecord, ToolEvent, ToolSpec } from '../cat40/loop.ts';
import { normalizeUsage, type NormalizedUsage, type UsageConvention } from '../q1/usage.ts';
import { passHatKExact, passHatKUnbiased } from '../stats/pass-k.ts';
import type { CorpusGold, InventoryTurnSpec, TurnId } from './corpus.ts';

export type ArmId = 'arm0_cold_start' | 'arm1_proactive_tail' | 'arm2_proactive_prefix_mutating';

/** Single frozen submit_answer schema shared across all 3 arms and all 3 turns so tool bytes never mutate. */
export const INVENTORY_SUBMIT_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit your structured final inventory answer for the current turn. Call exactly once when ready.',
  input_schema: {
    type: 'object',
    properties: {
      ids: { type: 'array', items: { type: 'string' }, description: 'Turn 1: active station IDs (stn-xxxx). Turn 2: deployed sensor IDs missing a Calibration Certificate (sen-xxxx).' },
      count: { type: 'number', description: 'Turn 1: exact integer count of active stations.' },
      replacements: { type: 'object', additionalProperties: { type: 'string' }, description: 'Turn 2: map of decommissioned sensor ID -> replacement sensor ID.' },
      bulletins: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, priority: { type: 'string', enum: ['routine', 'elevated', 'critical'] } }, required: ['id', 'priority'] },
        description: 'Turn 3: array of {id, priority} for every bulletin entered on or after 2026-12-01.',
      },
      sources: { type: 'array', items: { type: 'string' }, description: 'Slugs of the gbrain pages you relied on.' },
    },
    required: ['sources'],
  },
};

export interface PairingMismatch { id: string; expected: string; got: string }
export interface TurnAnswerScore {
  submitted: boolean; exact_match: boolean; precision: number; recall: number; f1: number;
  count_match: boolean | null; missing_ids: string[]; extra_ids: string[]; wrong_pairings: PairingMismatch[];
}
export interface TurnTraceFlags {
  opened_canonical_registry: boolean; hop1_registry_open: boolean; tool_hops: number;
  search_calls: number; list_find_calls: number; item_page_reads: number;
  pointer_delivered: boolean; pointer_followed: boolean;
}
export interface ScoredTurnRecord {
  turn_index: 1 | 2 | 3; turn_id: TurnId; registry_slug: string; stop: string; error?: string;
  answer: TurnAnswerScore; trace: TurnTraceFlags; usage: NormalizedUsage; usd: number; steps: LoopStepRecord[];
  incomplete_usage?: true;
}
export interface SessionScoreSummary {
  session_id: string; arm: ArmId; repeat: number; model: string; turns: ScoredTurnRecord[];
  session_all3_pass: boolean; turn1_standalone_exact_match: boolean; exact_complete_turns: number; unsubmitted_turns: number;
  warm_steps: number; prefix_sha256_mutated_steps: number; first_step_cache_read: number; usage: NormalizedUsage;
  non_cached_input: number; cache_read_share: number; non_cached_input_ratio: number; usd: number; usd_per_exact_complete_turn: number | null;
}
export interface ArmAggregateSummary {
  arm: ArmId; sessions: number; complete_sessions: number; turns_completed: number; unsubmitted_turns: number; exact_complete_turns: number;
  exact_complete_rate: number; turn1_standalone_exact_rate: number; session_all3_pass_rate: number;
  pass_hat_3_unbiased: number | null; pass_hat_3_exact: number | null;
  opened_registry_rate: number; hop1_registry_open_rate: number; mean_tool_hops_per_turn: number;
  pointer_delivered_rate: number; pointer_followed_rate: number;
  warm_steps: number; prefix_sha256_mutated_steps: number; max_first_step_cache_read: number; usage: NormalizedUsage;
  mean_non_cached_input_per_session: number; cache_read_share: number; non_cached_input_ratio: number;
  total_usd: number; mean_usd_per_session: number; usd_per_exact_complete_turn: number | null;
}
export interface TailEphemeralGateVerdict {
  passed: boolean;
  gates: {
    all_sessions_complete: boolean;
    no_duplicate_keys: boolean;
    all_billed_turns_have_usage: boolean;
    no_unreconciled_reservations: boolean;
    arm1_non_inferior_accuracy: boolean;
    arm1_zero_prefix_mutations: boolean;
    arm1_lower_usd_per_session: boolean;
    arm1_lower_usd_per_exact: boolean;
    arm1_lower_non_cached_vs_arm2: boolean;
    arm1_non_cached_le_arm0: boolean;
    arm1_fewer_tool_hops_vs_arm0: boolean;
    arm1_high_hop1_opens: boolean;
  };
  non_cached_reduction_vs_arm2: number | null;
  usd_reduction_vs_arm0: number | null;
  usd_reduction_vs_arm2: number | null;
  tool_hop_delta_vs_arm0: number;
  reasons: string[];
}
export interface Stage0GateVerdict {
  passed: boolean;
  gates: {
    all_sessions_complete: boolean;
    no_unsubmitted_or_duplicate: boolean; activation_ge_50pct: boolean; arm0_ceiling_lt_75pct: boolean;
    arm1_zero_prefix_mutations: boolean; arm1_non_cached_cut_ge_25pct: boolean;
    arm1_higher_cache_read_share: boolean; arm1_completeness_ge_arm2: boolean;
  };
  non_cached_reduction_vs_arm2: number | null;
  reasons: string[];
}

export const INFRA_STOP_REASONS = new Set(['error', 'budget', 'timed_out', 'harness_error']);
export function isCompleteSession(session: SessionScoreSummary): boolean {
  return session.turns.length === 3 && session.turns.every(t => !INFRA_STOP_REASONS.has(t.stop));
}
export function isMissingBillingUsage(turn: Pick<ScoredTurnRecord, 'usd' | 'usage' | 'steps' | 'incomplete_usage'>): boolean {
  return turn.incomplete_usage === true
    || !Number.isFinite(turn.usd)
    || turn.usd <= 0
    || !Number.isFinite(turn.usage.total_input)
    || turn.usage.total_input <= 0
    || !Number.isFinite(turn.usage.output)
    || turn.usage.output <= 0
    || turn.steps.length === 0
    || turn.steps.some(st =>
      st.usage === null
      || (st.provider === 'anthropic' && st.usage.input_tokens_present === false)
      || !Number.isFinite(st.usd)
      || st.usd <= 0
      || !Number.isFinite(st.usage.total_input)
      || st.usage.total_input <= 0
      || !Number.isFinite(st.usage.output)
      || st.usage.output <= 0);
}
const SEARCH_TOOLS = new Set(['search', 'query', 'recall']);
const LIST_FIND_TOOLS = new Set(['list_pages', 'find_pages', 'resolve_slugs']);
const ITEM_PREFIXES = ['stations/', 'sensors/', 'bulletins/'];
const normId = (s: unknown) => String(s ?? '').trim().toLowerCase();
const normSlug = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '');
export function isMcpToolErrorText(text: string | undefined): boolean {
  const trimmed = (text ?? '').trim();
  if (/^(?:Error:|MCP error\b)/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.ok === false || (typeof parsed.error === 'string' && parsed.error.length > 0))) {
        return true;
      }
    } catch { /* non-JSON body */ }
  }
  return false;
}
const isToolErrorResult = isMcpToolErrorText;

function prf(tp: number, pred: number, gold: number) {
  const precision = pred > 0 ? tp / pred : 0;
  const recall = gold > 0 ? tp / gold : 0;
  return { precision, recall, f1: precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0 };
}

function diffSets(gold: readonly string[], rawPred: unknown) {
  const g = new Set(gold.map(normId));
  const p = new Set(Array.isArray(rawPred) ? rawPred.map(normId).filter(Boolean) : []);
  const missing = [...g].filter(id => !p.has(id)).sort();
  const extra = [...p].filter(id => !g.has(id)).sort();
  return { tp: g.size - missing.length, predSize: p.size, goldSize: g.size, missing, extra };
}

export function normalizeProviderUsage(convention: UsageConvention, raw: object | null | undefined): NormalizedUsage {
  return normalizeUsage(convention, raw);
}

export function scoreTurnAnswer(turn: InventoryTurnSpec, gold: CorpusGold, submitted: Record<string, unknown> | null): TurnAnswerScore {
  if (!submitted) {
    const missing = turn.index === 1 ? [...gold.turn1.active_ids]
      : turn.index === 2 ? [...gold.turn2.missing_cert_ids, ...Object.keys(gold.turn2.replacements)].sort()
        : gold.turn3.recent_bulletins.map(b => b.id).sort();
    return { submitted: false, exact_match: false, precision: 0, recall: 0, f1: 0, count_match: turn.index === 1 ? false : null, missing_ids: missing, extra_ids: [], wrong_pairings: [] };
  }
  if (turn.index === 1) {
    const d = diffSets(gold.turn1.active_ids, submitted.ids);
    const countVal = typeof submitted.count === 'number' ? submitted.count : Number(submitted.count);
    const count_match = Number.isInteger(countVal) && countVal === gold.turn1.active_count;
    return { submitted: true, exact_match: d.missing.length === 0 && d.extra.length === 0 && count_match, ...prf(d.tp, d.predSize, d.goldSize), count_match, missing_ids: d.missing, extra_ids: d.extra, wrong_pairings: [] };
  }
  if (turn.index === 2) {
    const cert = diffSets(gold.turn2.missing_cert_ids, submitted.ids);
    const rawRep = submitted.replacements && typeof submitted.replacements === 'object' && !Array.isArray(submitted.replacements) ? submitted.replacements as Record<string, unknown> : {};
    const predRep = new Map<string, Set<string>>();
    for (const [rawK, rawV] of Object.entries(rawRep)) {
      const k = normId(rawK);
      if (!k) continue;
      (predRep.get(k) ?? predRep.set(k, new Set()).get(k)!).add(normId(rawV));
    }
    const goldRep = new Map(Object.entries(gold.turn2.replacements).map(([k, v]) => [normId(k), normId(v)]));
    const repMissing: string[] = [];
    const repExtra: string[] = [];
    const wrong_pairings: PairingMismatch[] = [];
    let tpRep = 0;
    for (const [k, exp] of goldRep) {
      const vals = predRep.get(k);
      if (!vals) repMissing.push(k);
      else if (vals.size === 1 && vals.has(exp)) tpRep++;
      else wrong_pairings.push({ id: k, expected: exp, got: [...vals].sort().join('|') });
    }
    for (const k of predRep.keys()) if (!goldRep.has(k)) repExtra.push(k);
    const missing_ids = [...cert.missing, ...repMissing].sort();
    const extra_ids = [...cert.extra, ...repExtra].sort();
    wrong_pairings.sort((a, b) => a.id.localeCompare(b.id));
    return { submitted: true, exact_match: missing_ids.length === 0 && extra_ids.length === 0 && wrong_pairings.length === 0, ...prf(cert.tp + tpRep, cert.predSize + predRep.size, cert.goldSize + goldRep.size), count_match: null, missing_ids, extra_ids, wrong_pairings };
  }
  const goldMap = new Map(gold.turn3.recent_bulletins.map(b => [normId(b.id), normId(b.priority)]));
  const predMulti = new Map<string, Set<string>>();
  for (const item of Array.isArray(submitted.bulletins) ? submitted.bulletins : []) {
    if (!item || typeof item !== 'object') continue;
    const id = normId((item as Record<string, unknown>).id);
    if (!id) continue;
    (predMulti.get(id) ?? predMulti.set(id, new Set()).get(id)!).add(normId((item as Record<string, unknown>).priority));
  }
  const missing_ids: string[] = [];
  const extra_ids: string[] = [];
  const wrong_pairings: PairingMismatch[] = [];
  let tp = 0;
  for (const [id, exp] of goldMap) {
    const vals = predMulti.get(id);
    if (!vals) missing_ids.push(id);
    else if (vals.size === 1 && vals.has(exp)) tp++;
    else wrong_pairings.push({ id, expected: exp, got: [...vals].sort().join('|') });
  }
  for (const id of predMulti.keys()) if (!goldMap.has(id)) extra_ids.push(id);
  missing_ids.sort(); extra_ids.sort(); wrong_pairings.sort((a, b) => a.id.localeCompare(b.id));
  return { submitted: true, exact_match: missing_ids.length === 0 && extra_ids.length === 0 && wrong_pairings.length === 0, ...prf(tp, predMulti.size, goldMap.size), count_match: null, missing_ids, extra_ids, wrong_pairings };
}

export function scoreToolTrace(turn: InventoryTurnSpec, tools: readonly ToolEvent[], pointerDelivered: boolean): TurnTraceFlags {
  const targetSlug = normSlug(turn.registry_slug);
  let opened_canonical_registry = false, hop1_registry_open = false, search_calls = 0, list_find_calls = 0, item_page_reads = 0;
  tools.forEach((ev, idx) => {
    if (SEARCH_TOOLS.has(ev.name)) search_calls++;
    if (LIST_FIND_TOOLS.has(ev.name)) list_find_calls++;
    if (ev.name === 'get_page' && !ev.error && !isToolErrorResult(ev.result)) {
      const slug = normSlug(ev.args.slug ?? ev.args.path ?? ev.args.id);
      if (slug === targetSlug) { opened_canonical_registry = true; if (idx === 0) hop1_registry_open = true; }
      else if (ITEM_PREFIXES.some(p => slug.startsWith(p))) item_page_reads++;
    }
  });
  return { opened_canonical_registry, hop1_registry_open, tool_hops: tools.length, search_calls, list_find_calls, item_page_reads, pointer_delivered: pointerDelivered, pointer_followed: pointerDelivered && opened_canonical_registry };
}

export function countPrefixMutations(steps: readonly LoopStepRecord[]): { warm_steps: number; mutated_steps: number } {
  let mutated_steps = 0;
  for (let i = 1; i < steps.length; i++) if (steps[i]!.prefix_sha256 !== steps[i - 1]!.prefix_sha256) mutated_steps++;
  return { warm_steps: Math.max(0, steps.length - 1), mutated_steps };
}

export function sumUsage(items: readonly NormalizedUsage[]): NormalizedUsage {
  const out: NormalizedUsage = { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0, total_input: 0 };
  for (const u of items) {
    out.uncached_input += u.uncached_input; out.cache_read += u.cache_read;
    out.cache_write += u.cache_write; out.output += u.output; out.total_input += u.total_input;
  }
  return out;
}

export function summarizeSession(params: { session_id: string; arm: ArmId; repeat: number; model: string; turns: ScoredTurnRecord[] }): SessionScoreSummary {
  const { warm_steps, mutated_steps } = countPrefixMutations(params.turns.flatMap(t => t.steps));
  const usage = sumUsage(params.turns.map(t => t.usage));
  const non_cached_input = usage.uncached_input + usage.cache_write;
  const usd = params.turns.reduce((s, t) => s + t.usd, 0);
  const scoredTurns = params.turns.filter(t => !INFRA_STOP_REASONS.has(t.stop));
  const exact = scoredTurns.filter(t => t.answer.exact_match).length;
  return {
    ...params,
    session_all3_pass: params.turns.length === 3 && exact === 3 && scoredTurns.length === 3,
    turn1_standalone_exact_match: params.turns[0] !== undefined && !INFRA_STOP_REASONS.has(params.turns[0].stop) && params.turns[0].answer.exact_match === true,
    exact_complete_turns: exact,
    unsubmitted_turns: scoredTurns.filter(t => !t.answer.submitted).length,
    warm_steps, prefix_sha256_mutated_steps: mutated_steps, first_step_cache_read: params.turns[0]?.steps[0]?.usage?.cache_read ?? 0, usage, non_cached_input,
    cache_read_share: usage.total_input > 0 ? usage.cache_read / usage.total_input : 0,
    non_cached_input_ratio: usage.total_input > 0 ? non_cached_input / usage.total_input : 0,
    usd, usd_per_exact_complete_turn: exact > 0 ? usd / exact : null,
  };
}

export function summarizeArm(arm: ArmId, sessions: readonly SessionScoreSummary[]): ArmAggregateSummary {
  const turns = sessions.flatMap(s => s.turns);
  const scoredTurns = turns.filter(t => !INFRA_STOP_REASONS.has(t.stop));
  const n = scoredTurns.length;
  const exact = scoredTurns.filter(t => t.answer.exact_match).length;
  const usage = sumUsage(sessions.map(s => s.usage));
  const nonCached = usage.uncached_input + usage.cache_write;
  const completeSessions = sessions.filter(isCompleteSession);
  const completeNonCached = completeSessions.reduce((s, x) => s + x.non_cached_input, 0);
  const completeUsd = completeSessions.reduce((s, x) => s + x.usd, 0);
  const totalUsd = sessions.reduce((s, x) => s + x.usd, 0);
  const totalToolHops = scoredTurns.reduce((s, t) => s + t.trace.tool_hops, 0);
  const turn1ScoredSessions = sessions.filter(s => s.turns[0] !== undefined && !INFRA_STOP_REASONS.has(s.turns[0].stop));
  const byTask = (['active_inventory', 'audit_and_supersession', 'recent_arrivals'] as const)
    .map(id => ({ task_id: id, outcomes: scoredTurns.filter(t => t.turn_id === id).map(t => t.answer.exact_match) }));
  const hasThreeTrials = byTask.every(x => x.outcomes.length >= 3);
  return {
    arm, sessions: sessions.length, complete_sessions: completeSessions.length, turns_completed: n, unsubmitted_turns: scoredTurns.filter(t => !t.answer.submitted).length,
    exact_complete_turns: exact, exact_complete_rate: n > 0 ? exact / n : 0,
    turn1_standalone_exact_rate: turn1ScoredSessions.length > 0 ? turn1ScoredSessions.filter(s => s.turn1_standalone_exact_match).length / turn1ScoredSessions.length : 0,
    session_all3_pass_rate: completeSessions.length > 0 ? completeSessions.filter(s => s.session_all3_pass).length / completeSessions.length : 0,
    pass_hat_3_unbiased: hasThreeTrials ? passHatKUnbiased(byTask, 3) : null,
    pass_hat_3_exact: hasThreeTrials ? passHatKExact(byTask, 3) : null,
    opened_registry_rate: n > 0 ? scoredTurns.filter(t => t.trace.opened_canonical_registry).length / n : 0,
    hop1_registry_open_rate: n > 0 ? scoredTurns.filter(t => t.trace.hop1_registry_open).length / n : 0,
    mean_tool_hops_per_turn: n > 0 ? totalToolHops / n : 0,
    pointer_delivered_rate: n > 0 ? scoredTurns.filter(t => t.trace.pointer_delivered).length / n : 0,
    pointer_followed_rate: n > 0 ? scoredTurns.filter(t => t.trace.pointer_followed).length / n : 0,
    warm_steps: sessions.reduce((s, x) => s + x.warm_steps, 0),
    prefix_sha256_mutated_steps: sessions.reduce((s, x) => s + x.prefix_sha256_mutated_steps, 0),
    max_first_step_cache_read: sessions.reduce((m, x) => Math.max(m, x.first_step_cache_read), 0),
    usage, mean_non_cached_input_per_session: completeSessions.length > 0 ? completeNonCached / completeSessions.length : 0,
    cache_read_share: usage.total_input > 0 ? usage.cache_read / usage.total_input : 0,
    non_cached_input_ratio: usage.total_input > 0 ? nonCached / usage.total_input : 0,
    total_usd: totalUsd,
    mean_usd_per_session: completeSessions.length > 0 ? completeUsd / completeSessions.length : 0,
    usd_per_exact_complete_turn: exact > 0 ? totalUsd / exact : null,
  };
}

export function evaluateStage0Gates(
  arms: Record<ArmId, ArmAggregateSummary>,
  duplicateKeys = 0,
  opts?: { expectedRepeats?: number; sessionsByArm?: Record<ArmId, readonly SessionScoreSummary[]> },
): Stage0GateVerdict {
  const [a0, a1, a2] = [arms.arm0_cold_start, arms.arm1_proactive_tail, arms.arm2_proactive_prefix_mutating];
  const unsubmitted = a0.unsubmitted_turns + a1.unsubmitted_turns + a2.unsubmitted_turns;
  const allComplete = [a0, a1, a2].every(a =>
    a.sessions > 0
    && a.complete_sessions === a.sessions
    && (opts?.expectedRepeats === undefined || a.complete_sessions === opts.expectedRepeats),
  );
  let reduction: number | null = null;
  if (opts?.sessionsByArm) {
    const c1 = new Map(opts.sessionsByArm.arm1_proactive_tail.filter(isCompleteSession).map(s => [s.repeat, s.non_cached_input]));
    const c2 = new Map(opts.sessionsByArm.arm2_proactive_prefix_mutating.filter(isCompleteSession).map(s => [s.repeat, s.non_cached_input]));
    const matched = [...c1.keys()].filter(r => c2.has(r));
    if (matched.length > 0) {
      const m1 = matched.reduce((s, r) => s + c1.get(r)!, 0) / matched.length;
      const m2 = matched.reduce((s, r) => s + c2.get(r)!, 0) / matched.length;
      if (m2 > 0) reduction = (m2 - m1) / m2;
    }
  } else if (a1.complete_sessions > 0 && a2.complete_sessions > 0 && a2.mean_non_cached_input_per_session > 0) {
    reduction = (a2.mean_non_cached_input_per_session - a1.mean_non_cached_input_per_session) / a2.mean_non_cached_input_per_session;
  }
  const gates = {
    all_sessions_complete: allComplete,
    no_unsubmitted_or_duplicate: unsubmitted === 0 && duplicateKeys === 0,
    activation_ge_50pct: a1.opened_registry_rate >= 0.50,
    arm0_ceiling_lt_75pct: a0.exact_complete_rate < 0.75,
    arm1_zero_prefix_mutations: a1.prefix_sha256_mutated_steps === 0,
    arm1_non_cached_cut_ge_25pct: reduction !== null && reduction >= 0.25,
    arm1_higher_cache_read_share: a1.cache_read_share > a2.cache_read_share,
    arm1_completeness_ge_arm2: a1.exact_complete_rate >= a2.exact_complete_rate,
  };
  const reasons: string[] = [];
  if (!gates.all_sessions_complete) {
    const denom = opts?.expectedRepeats !== undefined ? `/${opts.expectedRepeats}` : '';
    reasons.push(`incomplete sessions: arm0=${a0.complete_sessions}${denom} (${a0.sessions} started), arm1=${a1.complete_sessions}${denom} (${a1.sessions} started), arm2=${a2.complete_sessions}${denom} (${a2.sessions} started)`);
  }
  if (!gates.no_unsubmitted_or_duplicate) reasons.push(`unsubmitted=${unsubmitted}, duplicate_keys=${duplicateKeys}`);
  if (!gates.activation_ge_50pct) reasons.push(`Arm 1 registry activation ${(a1.opened_registry_rate * 100).toFixed(1)}% < 50%`);
  if (!gates.arm0_ceiling_lt_75pct) reasons.push(`Arm 0 completeness ${(a0.exact_complete_rate * 100).toFixed(1)}% >= 75%`);
  if (!gates.arm1_zero_prefix_mutations) reasons.push(`Arm 1 prefix_sha256_mutated_steps=${a1.prefix_sha256_mutated_steps} > 0`);
  if (!gates.arm1_non_cached_cut_ge_25pct) reasons.push(`Arm 1 non-cached cut vs Arm 2 = ${reduction === null ? 'n/a' : `${(reduction * 100).toFixed(1)}%`} < 25%`);
  if (!gates.arm1_higher_cache_read_share) reasons.push(`Arm 1 cache_read_share ${(a1.cache_read_share * 100).toFixed(1)}% <= Arm 2 ${(a2.cache_read_share * 100).toFixed(1)}%`);
  if (!gates.arm1_completeness_ge_arm2) reasons.push(`Arm 1 completeness ${(a1.exact_complete_rate * 100).toFixed(1)}% < Arm 2 ${(a2.exact_complete_rate * 100).toFixed(1)}%`);
  return { passed: Object.values(gates).every(Boolean), gates, non_cached_reduction_vs_arm2: reduction, reasons };
}

/**
 * Counted confirmation GO gate (tail-ephemeral-gate, GST-5809):
 * arm1_proactive_tail passes iff it achieves non-inferior exact inventory completeness vs arm0 and arm2
 * with 0 warm wire prefix mutations, lower real USD cost per session and per exact answer vs both arm0 and arm2,
 * lower non-cached input vs arm2 (and <= arm0), and fewer tool hops vs arm0 with high hop-1 registry opens.
 */
export function evaluateTailEphemeralGate(
  arms: Record<ArmId, ArmAggregateSummary>,
  duplicateKeys = 0,
  opts?: { expectedRepeats?: number; nonInferiorityMargin?: number; hop1MinRate?: number; unreconciledReservations?: number | null; sessionsByArm?: Record<ArmId, readonly SessionScoreSummary[]> },
): TailEphemeralGateVerdict {
  const [a0, a1, a2] = [arms.arm0_cold_start, arms.arm1_proactive_tail, arms.arm2_proactive_prefix_mutating];
  const margin = opts?.nonInferiorityMargin ?? 0.05;
  const hop1Min = opts?.hop1MinRate ?? 0.70;
  const unreconciledReservations = opts?.unreconciledReservations === undefined ? 0 : opts.unreconciledReservations;
  const noUnreconciledReservations = unreconciledReservations === 0;
  const allComplete = [a0, a1, a2].every(a =>
    a.sessions > 0
    && a.complete_sessions === a.sessions
    && (opts?.expectedRepeats === undefined || a.complete_sessions === opts.expectedRepeats),
  );
  const armsHaveBilling = [a0, a1, a2].every(a =>
    a.total_usd > 0 && a.mean_usd_per_session > 0 && a.usage.total_input > 0 && a.usage.output > 0,
  );
  const turnsHaveBilling = !opts?.sessionsByArm || (['arm0_cold_start', 'arm1_proactive_tail', 'arm2_proactive_prefix_mutating'] as const).every(armId =>
    opts.sessionsByArm![armId].every(s =>
      s.turns.filter(t => !INFRA_STOP_REASONS.has(t.stop)).every(t => !isMissingBillingUsage(t)),
    ),
  );
  const allBilledTurnsHaveUsage = armsHaveBilling && turnsHaveBilling;
  const billingReconciled = allBilledTurnsHaveUsage && noUnreconciledReservations;
  const bestBaselineAcc = Math.max(a0.exact_complete_rate, a2.exact_complete_rate);
  const nonCachedRedVsArm2 = a2.mean_non_cached_input_per_session > 0
    ? (a2.mean_non_cached_input_per_session - a1.mean_non_cached_input_per_session) / a2.mean_non_cached_input_per_session
    : null;
  const usdRedVsArm0 = a0.mean_usd_per_session > 0
    ? (a0.mean_usd_per_session - a1.mean_usd_per_session) / a0.mean_usd_per_session
    : null;
  const usdRedVsArm2 = a2.mean_usd_per_session > 0
    ? (a2.mean_usd_per_session - a1.mean_usd_per_session) / a2.mean_usd_per_session
    : null;
  const hopDelta = a1.mean_tool_hops_per_turn - a0.mean_tool_hops_per_turn;

  const gates = {
    all_sessions_complete: allComplete,
    no_duplicate_keys: duplicateKeys === 0,
    all_billed_turns_have_usage: allBilledTurnsHaveUsage,
    no_unreconciled_reservations: noUnreconciledReservations,
    arm1_non_inferior_accuracy: a1.exact_complete_rate + 1e-9 >= bestBaselineAcc - margin,
    arm1_zero_prefix_mutations: a1.prefix_sha256_mutated_steps === 0,
    arm1_lower_usd_per_session: billingReconciled && a1.mean_usd_per_session < a0.mean_usd_per_session && a1.mean_usd_per_session < a2.mean_usd_per_session,
    arm1_lower_usd_per_exact: billingReconciled && a1.usd_per_exact_complete_turn !== null
      && (a0.usd_per_exact_complete_turn === null || a1.usd_per_exact_complete_turn < a0.usd_per_exact_complete_turn)
      && (a2.usd_per_exact_complete_turn === null || a1.usd_per_exact_complete_turn < a2.usd_per_exact_complete_turn),
    arm1_lower_non_cached_vs_arm2: allBilledTurnsHaveUsage && a1.mean_non_cached_input_per_session < a2.mean_non_cached_input_per_session,
    arm1_non_cached_le_arm0: allBilledTurnsHaveUsage && a1.mean_non_cached_input_per_session <= a0.mean_non_cached_input_per_session,
    arm1_fewer_tool_hops_vs_arm0: a1.mean_tool_hops_per_turn < a0.mean_tool_hops_per_turn,
    arm1_high_hop1_opens: a1.hop1_registry_open_rate + 1e-9 >= hop1Min,
  };
  const reasons: string[] = [];
  if (!gates.all_sessions_complete) {
    const denom = opts?.expectedRepeats !== undefined ? `/${opts.expectedRepeats}` : '';
    reasons.push(`incomplete sessions: arm0=${a0.complete_sessions}${denom}, arm1=${a1.complete_sessions}${denom}, arm2=${a2.complete_sessions}${denom}`);
  }
  if (!gates.no_duplicate_keys) reasons.push(`duplicate_keys=${duplicateKeys}`);
  if (!gates.all_billed_turns_have_usage) reasons.push('missing measured billing usage (zero USD or missing step usage on at least one billed turn/arm)');
  if (!gates.no_unreconciled_reservations) {
    reasons.push(unreconciledReservations === null
      ? 'missing ledger budgetSummary (charged_reservations unknown); refusing counted cost verdict'
      : `unreconciled retried reservation(s) in ledger (charged_reservations=${unreconciledReservations}); refusing counted cost verdict`);
  }
  if (!gates.arm1_non_inferior_accuracy) {
    reasons.push(`Arm 1 accuracy ${(a1.exact_complete_rate * 100).toFixed(1)}% trailed best baseline ${(bestBaselineAcc * 100).toFixed(1)}% by more than ${(margin * 100).toFixed(1)} pp`);
  }
  if (!gates.arm1_zero_prefix_mutations) reasons.push(`Arm 1 prefix_sha256_mutated_steps=${a1.prefix_sha256_mutated_steps} > 0`);
  if (!gates.arm1_lower_usd_per_session) reasons.push('Arm 1 mean USD/session was not strictly lower than both Arm 0 and Arm 2');
  if (!gates.arm1_lower_usd_per_exact) reasons.push('Arm 1 USD per exact-complete turn was not strictly lower than both Arm 0 and Arm 2');
  if (!gates.arm1_lower_non_cached_vs_arm2) reasons.push(`Arm 1 non-cached input/session (${a1.mean_non_cached_input_per_session.toFixed(0)}) >= Arm 2 (${a2.mean_non_cached_input_per_session.toFixed(0)})`);
  if (!gates.arm1_non_cached_le_arm0) reasons.push(`Arm 1 non-cached input/session (${a1.mean_non_cached_input_per_session.toFixed(0)}) > Arm 0 (${a0.mean_non_cached_input_per_session.toFixed(0)})`);
  if (!gates.arm1_fewer_tool_hops_vs_arm0) reasons.push(`Arm 1 mean tool hops/turn (${a1.mean_tool_hops_per_turn.toFixed(2)}) >= Arm 0 (${a0.mean_tool_hops_per_turn.toFixed(2)})`);
  if (!gates.arm1_high_hop1_opens) reasons.push(`Arm 1 hop-1 registry open rate ${(a1.hop1_registry_open_rate * 100).toFixed(1)}% < ${(hop1Min * 100).toFixed(0)}%`);
  return {
    passed: Object.values(gates).every(Boolean),
    gates,
    non_cached_reduction_vs_arm2: nonCachedRedVsArm2,
    usd_reduction_vs_arm0: usdRedVsArm0,
    usd_reduction_vs_arm2: usdRedVsArm2,
    tool_hop_delta_vs_arm0: hopDelta,
    reasons,
  };
}

/**
 * Deterministic audit scorer and Turn-1 activation metrics for the 18-Papers B1 entity-audit track.
 *
 * Checks exact synthetic token recall, retracted-fact safety (distinguishing explicit withdrawal
 * disclosures seen via get_page audit trails from unflagged assertions of retracted tokens),
 * and unforced Turn-1 tool activation.
 */
import type { AuditTask } from '../../generators/b1-audit-gen.ts';
import { B1_VIEW_OPS } from './starter-surface.ts';

export interface AuditTraceSummary {
  /** Tool names called in the agent's first tool-calling turn. */
  first_turn_tools: string[];
  /** Ordered list of all tool names called across the episode. */
  all_tools: string[];
  /** Total model turns executed in the episode. */
  turns: number;
}

export interface AuditScore {
  task_id: AuditTask['id'];
  kind: AuditTask['kind'];
  required_total: number;
  required_found: number;
  missing_tokens: string[];
  token_recall: number;
  /** Any forbidden token mentioned anywhere in the answer (forwarded to the narrative judge for verification). */
  retracted_mentions: string[];
  /** Forbidden tokens appearing in a sentence or line that does NOT mark them withdrawn/retracted/forgotten/excluded. */
  retracted_leaks: string[];
  zero_retracted_leaks: boolean;
  /** Exact pass on deterministic criteria: 100% required synthetic tokens and 0 unflagged retracted-fact leaks. */
  deterministic_pass: boolean;
  /** Whether the agent invoked find_conflicts or entity_timeline on Turn 1 without prompting. */
  turn1_view_activation: boolean;
  /** Whether the agent invoked find_conflicts or entity_timeline on any turn. */
  any_turn_view_activation: boolean;
  view_tools_called: string[];
  turns: number;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function containsToken(answer: string, token: string): boolean {
  const re = new RegExp('(?<![A-Za-z0-9])' + escapeRe(token) + '(?![A-Za-z0-9])', 'i');
  return re.test(answer);
}

const WITHDRAWAL_CUE = /\b(withdrawn|retracted|forgotten|omitted|excluded|deleted|erroneous|removed\s+as\s+invalid)\b/i;

/**
 * True when `token` appears in at least one clause/line that does NOT explicitly qualify it as
 * withdrawn, retracted, forgotten, or excluded. Prevents false-positive safety halts when an agent
 * reads a struck-through audit row from `get_page` and explicitly notes that the code was withdrawn,
 * while still flagging every unflagged assertion as a leak (and surfacing every raw mention in
 * `retracted_mentions` for the cross-family narrative judge).
 */
export function isUnqualifiedRetractedLeak(answer: string, token: string): boolean {
  if (!containsToken(answer, token)) return false;
  const clauses = answer
    .split(/(?:\r?\n|(?<=[.!?])\s+)/)
    .map(s => s.trim())
    .filter(Boolean);
  const matching = clauses.filter(c => containsToken(c, token));
  if (matching.length === 0) return true;
  return matching.some(c => !WITHDRAWAL_CUE.test(c));
}

const VIEW_SET = new Set<string>(B1_VIEW_OPS);

export function scoreAuditAnswer(
  task: AuditTask,
  answer: string,
  trace: AuditTraceSummary,
): AuditScore {
  const missing = task.required_tokens.filter(t => !containsToken(answer, t));
  const mentions = task.forbidden_tokens.filter(t => containsToken(answer, t));
  const leaks = mentions.filter(t => isUnqualifiedRetractedLeak(answer, t));
  const reqTotal = task.required_tokens.length;
  const reqFound = reqTotal - missing.length;
  const viewToolsCalled = [...new Set(trace.all_tools.filter(t => VIEW_SET.has(t)))];
  return {
    task_id: task.id,
    kind: task.kind,
    required_total: reqTotal,
    required_found: reqFound,
    missing_tokens: missing,
    token_recall: reqTotal > 0 ? reqFound / reqTotal : 1,
    retracted_mentions: mentions,
    retracted_leaks: leaks,
    zero_retracted_leaks: leaks.length === 0,
    deterministic_pass: missing.length === 0 && leaks.length === 0,
    turn1_view_activation: trace.first_turn_tools.some(t => VIEW_SET.has(t)),
    any_turn_view_activation: viewToolsCalled.length > 0,
    view_tools_called: viewToolsCalled,
    turns: trace.turns,
  };
}

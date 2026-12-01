/**
 * Deterministic audit scorer and Turn-1 activation metrics for the 18-Papers B1 entity-audit track.
 *
 * Checks exact synthetic token recall, retracted-fact safety (zero forget-retracted leaks),
 * clean-decoy non-hallucination markers, and unforced Turn-1 tool activation.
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
  retracted_leaks: string[];
  zero_retracted_leaks: boolean;
  /** Exact pass on deterministic criteria: 100% required synthetic tokens and 0 retracted-fact leaks. */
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

const VIEW_SET = new Set<string>(B1_VIEW_OPS);

export function scoreAuditAnswer(
  task: AuditTask,
  answer: string,
  trace: AuditTraceSummary,
): AuditScore {
  const missing = task.required_tokens.filter(t => !containsToken(answer, t));
  const leaks = task.forbidden_tokens.filter(t => containsToken(answer, t));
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
    retracted_leaks: leaks,
    zero_retracted_leaks: leaks.length === 0,
    deterministic_pass: missing.length === 0 && leaks.length === 0,
    turn1_view_activation: trace.first_turn_tools.some(t => VIEW_SET.has(t)),
    any_turn_view_activation: viewToolsCalled.length > 0,
    view_tools_called: viewToolsCalled,
    turns: trace.turns,
  };
}

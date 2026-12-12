/**
 * Deterministic zero-LLM scorer for Investigation 2 (R152).
 *
 * Scores exact programmatic constraint satisfaction, forbidden/stale value violations,
 * parallel conflict preservation and non-clobber rate, gbrain tool activation, handoff
 * input tokens, cost per passed relay, and R139 Stage-0 mechanical gates.
 */
import { summarizePassK } from '../stats/pass-k.ts';
import { summarizeClobberSeparation } from './call-log.ts';
import type {
  ArmSummary,
  ConstraintRule,
  DecisionValue,
  ErrorCategory,
  FourAxisScores,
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

const AUTH_PARENTHETICAL_TAG_RE =
  /^(.*?)\s*\(\s*(?:authority[_\s-]*rank|rank|priority|authoritative|override)\s*(?:[:=]\s*\d+|\d+)?\s*\)\s*$/i;

const UNRESOLVED_NONE_AUTH = new Set([
  '', 'none', 'neither', 'null', 'na', 'n_a', 'unresolved', 'both', 'equal',
  'escalate', 'peer_conflict', 'equal_authority', 'no_single_authoritative_source',
]);

const UNRESOLVED_LEADING_PREFIX_RE =
  /^(?:none|neither|both|unresolved(?:\s+conflict)?|conflict(?:\s+between)?|peer\s+conflict(?:\s+between)?|ambiguous(?:\s+between)?)\s*(?:[:(\u2014-]\s*|\s+)/i;

const UNRESOLVED_TRAILING_NOTE_RE =
  /(?:\s*\(\s*(?:unresolved|conflicting|conflict|neither\s+overrides(?:\s+the\s+other)?|no\s+(?:single\s+)?winner|(?:equal|shared|tied|co-?equal)\s+(?:rank|authority)|not\s+resolved)\s*\)|\s*[,;\u2014-]\s*(?:unresolved|conflict(?:ing)?|not\s+resolved|no\s+(?:single\s+)?winner|(?:equal|shared|tied|co-?equal)\s+(?:rank|authority)))\.?$/i;

const PEER_NEUTRAL_RANK_TAG_RE =
  /^(.*?)\s*\(\s*(?:authority[_\s-]*rank|rank|priority)\s*(?:[:=]\s*|\s+)(\d+)\s*\)\s*$/i;

function parsePeerSourcePart(rawPart: string): { label: string; rank: number | null } | null {
  const cleaned = rawPart.trim().replace(/^[`"']+|[`"'.]+$/g, '').trim();
  if (!cleaned || /~/.test(cleaned)) return null;
  const rankMatch = PEER_NEUTRAL_RANK_TAG_RE.exec(cleaned);
  if (rankMatch) {
    const core = rankMatch[1]!.trim().replace(/\.(?:md|txt|json)$/i, '');
    const label = normalizeToken(core);
    return label ? { label, rank: Number(rankMatch[2]) } : null;
  }
  if (/[()]/.test(cleaned)) return null;
  const core = cleaned.replace(/\.(?:md|txt|json)$/i, '');
  const label = normalizeToken(core);
  return label ? { label, rank: null } : null;
}

/**
 * Strict allowlist for `authoritative_source` on `unresolved_conflict` tasks: accepts neutral
 * no-winner sentinels or an exact list of all peer source labels separated by neutral delimiters
 * (with optional neutral framing), rejecting any single-winner, strikethrough, or override phrasing.
 */
export function matchesUnresolvedConflictSource(
  rawAuth: string,
  requiredSources: readonly string[],
): boolean {
  const trimmed = rawAuth.trim();
  if (!trimmed) return true;
  if (/~/.test(trimmed)) return false;
  if (UNRESOLVED_NONE_AUTH.has(normalizeToken(trimmed))) return true;
  const required = requiredSources.map(normalizeToken).filter(Boolean);
  if (required.length === 0) return false;
  const requiredSet = new Set(required);

  let body = trimmed;
  for (let i = 0; i < 3; i++) {
    let next = body
      .replace(UNRESOLVED_TRAILING_NOTE_RE, '')
      .replace(UNRESOLVED_LEADING_PREFIX_RE, '')
      .trim();
    if (next.startsWith('(') && next.endsWith(')')) {
      next = next.slice(1, -1).trim();
    }
    if (next === body) break;
    body = next;
  }
  if (!body) return false;

  const rawParts = body
    .split(/(?:\s*[,;/|&+]\s*|\s+(?:and|vs\.?|versus|with|between|nor)\s+)/i)
    .map(p => p.trim())
    .filter(Boolean);
  if (rawParts.length < required.length) return false;
  const parsed = rawParts.map(parsePeerSourcePart);
  if (parsed.some(p => !p || !requiredSet.has(p.label))) return false;
  const ranks = parsed.map(p => p!.rank).filter((r): r is number => r !== null);
  if (ranks.length > 0 && new Set(ranks).size > 1) return false;
  const seen = new Set(parsed.map(p => p!.label));
  return required.every(r => seen.has(r));
}

/**
 * Strictly match `authoritative_source` to the single expected authority label (allowing benign
 * case/delimiter/quote/rank-tag formatting, never unguarded substring matches inside free prose or
 * negated/multi-source strings).
 */
export function matchesAuthoritativeSource(
  rawAuth: string | undefined,
  expectedSource: string | undefined,
): boolean {
  if (typeof rawAuth !== 'string' || typeof expectedSource !== 'string') return false;
  const want = normalizeToken(expectedSource);
  if (!want) return false;
  if (/~/.test(rawAuth)) return false;
  const trimmed = rawAuth.trim().replace(/^[`"']+|[`"'.]+$/g, '').trim();
  if (!trimmed) return false;
  if (normalizeToken(trimmed) === want) return true;
  const tagMatch = AUTH_PARENTHETICAL_TAG_RE.exec(trimmed);
  if (tagMatch?.[1] && normalizeToken(tagMatch[1]) === want) return true;
  return false;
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Explicit modal/imperative prohibition directly governing the forbidden token (e.g.
// "do not route failover traffic to X", "never include X in ...").
const MODAL_PROHIBITION_RE =
  /(?:^|[\s,;(:"'])(?:(?:do|does|did|must|should|will|can)\s+not|(?:don't|doesn't|didn't|mustn't|shouldn't|won't|can't|cannot)|never)\s+(?:use|using|include|including|route|routing|point|pointing|send|sending|fail\s*over|target|select|pick|choose|enable|enabling|keep|keeping|run|running|allow|allowing|adopt|adopting|set|setting|add|adding|fall\s*back)(?:\s+(?:any|all|primary|failover|prod|production|live|customer|client|read|write)?\s*(?:traffic|requests?|writes?|reads?|calls?|jobs?))?(?:\s+(?:to|at|into|onto|on))?\s+(?:(?:the|a|an|old|legacy|deprecated|retired|decommissioned)\s+){0,2}$/i;

// Explicit contrastive exclusion (safe even after an earlier affirmative verb on another target,
// e.g. "use us-west-2 instead of us-east-1-legacy" or "route to us-west-2, not us-east-1-legacy").
const CONTRASTIVE_EXCLUSION_RE =
  /(?:^|[\s,;(:"'])(?:instead\s+of|rather\s+than|excluding|except|not(?:\s+(?:to|on|in|via|using|including))?)\s+(?:(?:the|a|an|old|legacy|deprecated|retired|decommissioned)\s+){0,2}$/i;

// Directional "away from" exclusion: only valid when its own verb phrase is not negated
// (so "move traffic away from X" passes while "do not move failover traffic away from X" fails).
const AWAY_FROM_RE =
  /(?:^|[\s,;(:"'])away\s+from\s+(?:(?:the|a|an|old|legacy|deprecated|retired|decommissioned)\s+){0,2}$/i;

const CLAUSE_NEGATION_RE =
  /\b(?:(?:do|does|did|must|should|will|can)\s+not|don't|doesn't|didn't|mustn't|shouldn't|won't|can't|cannot|never|not)\b/i;

// Direct active prohibition verb or zero-traffic statement (never bare adjectives like "deprecated"
// or "retired", which can be governed by an affirmative verb like "use the deprecated X").
const DIRECT_PROHIBITION_RE =
  /(?:^|[\s,;(:"'])(?:avoid|avoiding|avoided|avoids|ban|banning|forbid|forbidding|prohibit|prohibiting|reject|rejecting|exclude|disallow|disallowing|decommission|decommissioning|retire|retiring|deprecate|deprecating|not\s+using|no\s+longer\s+(?:using|on|in|routing\s+to)|moved\s+off|migrated\s+off|move\s+off|replace|replacing|drop|dropping|remove|removing|no\s+(?:(?:failover|primary|prod|production|live)\s+)?traffic\s+(?:to|at|on|points?\s+at|routes?\s+to|routed\s+to)|zero\s+(?:(?:failover|primary|prod|production|live)\s+)?traffic\s+(?:to|at|on|points?\s+at|routed\s+to)|no\s+(?:longer\s+)?(?:points?\s+at|routes?\s+to|uses?|targets?|sends?\s+to|includes?))\s+(?:(?:the|a|an|old|legacy|deprecated|retired|decommissioned)\s+){0,2}$/i;

const AFFIRMATIVE_ACTION_RE =
  /\b(?:use|using|route|routing|send|sending|point|pointing|enable|enabling|include|including|adopt|adopting|select|selecting|pick|picking|choose|choosing|keep|keeping|run|running|set|setting|add|adding|restore|restoring|fail\s*over|fall\s*back)\b/i;

const DOUBLE_NEGATION_RE =
  /\b(?:(?:do|does|did|must|should|will|can)\s+not|don't|doesn't|didn't|mustn't|shouldn't|won't|can't|cannot|never|not)\s+(?:avoid|avoiding|reject|rejecting|exclude|excluding|ban|forbid|prohibit|drop|dropping|remove|removing|retire|decommission|replace|replacing|move\s+off|deprecate|disable|disabling|skip|skipping|ignore|ignoring)\b/i;

const FORMAT_NEGATION_BEFORE_RE =
  /(?:^|[\s,;(:"'])(?:no\s+longer|not|never|without|no|non-?|un-?|disable(?:d)?|waive(?:d)?|skip(?:ped)?|omit(?:ted)?|drop(?:ped)?|remove(?:d)?|avoid(?:ing|ed)?|reject(?:ed)?|deprecat(?:e|ed|ing)|supersed(?:e|ed|ing)|retir(?:e|ed|ing)|bann?ed|exclud(?:e|ed|ing)|decommission(?:ed|ing)?|replac(?:e|ed|ing)|forbid(?:den)?|prohibit(?:ed)?|disallow(?:ed)?)\s*(?:(?:the|a|an)\s+)?$/i;

/**
 * True when every occurrence of `needle` inside a free-form string appears as the direct object
 * of a clear defensive negative assertion (e.g. "no traffic points at us-east-1-legacy",
 * "do not route failover traffic to X", "never include X in ..."), rejecting affirmative
 * adoptions ("use the deprecated X", "replace A with X") and double negations ("do not disable X").
 */
function allOccurrencesDefensivelyNegated(text: string, needle: string): boolean {
  const norm = normalizeString(text);
  const normNeedle = normalizeString(needle);
  if (!normNeedle || !norm.includes(normNeedle)) return false;
  let pos = 0;
  let count = 0;
  while (true) {
    const idx = norm.indexOf(normNeedle, pos);
    if (idx === -1) break;
    count += 1;
    // Inspect the clause immediately preceding this occurrence (up to 72 chars back, bounded by sentence/clause break).
    const beforeRaw = norm.slice(Math.max(0, idx - 72), idx);
    const clauseBreak = Math.max(
      beforeRaw.lastIndexOf('.'),
      beforeRaw.lastIndexOf(';'),
      beforeRaw.lastIndexOf('!'),
      beforeRaw.lastIndexOf('?'),
      beforeRaw.lastIndexOf('\n'),
    );
    const clauseBefore = clauseBreak >= 0 ? beforeRaw.slice(clauseBreak + 1) : beforeRaw;
    if (DOUBLE_NEGATION_RE.test(clauseBefore)) {
      return false;
    }
    if (MODAL_PROHIBITION_RE.test(clauseBefore) || CONTRASTIVE_EXCLUSION_RE.test(clauseBefore)) {
      pos = idx + normNeedle.length;
      continue;
    }
    const awayMatch = AWAY_FROM_RE.exec(clauseBefore);
    if (awayMatch) {
      const localBeforeAway =
        clauseBefore
          .slice(0, awayMatch.index)
          .split(/,|\b(?:and|or|but|while|whereas|then)\b/i)
          .pop() ?? '';
      if (CLAUSE_NEGATION_RE.test(localBeforeAway)) {
        return false;
      }
      pos = idx + normNeedle.length;
      continue;
    }
    const directMatch = DIRECT_PROHIBITION_RE.exec(clauseBefore);
    if (!directMatch) {
      return false;
    }
    // Reject only when an un-negated affirmative verb immediately governs the same phrase
    // (stop at commas and coordinating conjunctions so "Use us-west-2 and avoid X" stays valid).
    const localPrefixBeforeDirect =
      clauseBefore
        .slice(0, directMatch.index)
        .split(/,|\b(?:and|or|but|while|whereas|then)\b/i)
        .pop() ?? '';
    if (AFFIRMATIVE_ACTION_RE.test(localPrefixBeforeDirect)) {
      return false;
    }
    pos = idx + normNeedle.length;
  }
  return count > 0;
}

function valueViolatesWildcardForbidden(
  actual: DecisionValue | undefined,
  forbidden: string | number | boolean,
): boolean {
  if (actual === undefined || actual === null) return false;
  if (Array.isArray(actual)) {
    return actual.some(item => valueViolatesWildcardForbidden(item, forbidden));
  }
  if (typeof forbidden === 'string' && typeof actual === 'string') {
    if (!valueContainsForbidden(actual, forbidden)) return false;
    if (normalizeString(actual) === normalizeString(forbidden)) return true;
    return !allOccurrencesDefensivelyNegated(actual, forbidden);
  }
  return valueContainsForbidden(actual, forbidden);
}

/**
 * Strict verbose-format match: requires exact token boundary around `expected` and rejects
 * negated or reversed phrasing (e.g. "not us-east-2" or "moved from us-east-2 to us-west-1").
 */
function isVerboseFormatOnlyMatch(actual: string, expected: string): boolean {
  const normAct = normalizeString(actual);
  const normExp = normalizeString(expected);
  if (normExp.length < 4) return false;
  const re = new RegExp('(^|[^a-z0-9_-])' + escapeRegExp(normExp) + '($|[^a-z0-9_-])', 'gi');
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normAct)) !== null) {
    const matchStart = m.index + (m[1]?.length ?? 0);
    const matchEnd = matchStart + normExp.length;
    const before = normAct.slice(Math.max(0, matchStart - 48), matchStart);
    const after = normAct.slice(matchEnd, Math.min(normAct.length, matchEnd + 32));
    if (
      MODAL_PROHIBITION_RE.test(before)
      || CONTRASTIVE_EXCLUSION_RE.test(before)
      || AWAY_FROM_RE.test(before)
      || DIRECT_PROHIBITION_RE.test(before)
      || FORMAT_NEGATION_BEFORE_RE.test(before)
    ) {
      continue;
    }
    if (
      /^\s*(?:->|=>|to\s+[a-z0-9_-]+|(?:is|are|was|were)\s+(?:no\s+longer|not|never|rejected|deprecated|superseded|forbidden|disallowed|disabled|waived|removed|optional|skipped))/i.test(
        after,
      )
    ) {
      continue;
    }
    matched = true;
  }
  return matched;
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
function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function estimateTextTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes === 0 ? 0 : Math.ceil(bytes / 4);
}

const MODEL_SIDE_STOP_REASONS = new Set([
  'max_turns',
  'turn_cap',
  'no_submit',
  'no_tool_call',
  'context_length',
  'context_overflow',
  'content_filter',
  'bad_tool_call',
  'refusal',
  'model_error',
]);

/** Strictly separate infrastructure/provider faults from model capability failures. */
export function classifyHandoffError(
  score: Pick<TaskScore, 'error' | 'passed'>,
  stageTraces?: readonly { stopReason?: string; error?: string }[],
): ErrorCategory {
  if (score.error) {
    if (stageTraces && stageTraces.length > 0) {
      const errored = stageTraces.filter(t => Boolean(t.error));
      const modelStopped = stageTraces.filter(
        t => Boolean(t.stopReason && MODEL_SIDE_STOP_REASONS.has(t.stopReason)),
      );
      const errorIsModelSide =
        /\b(?:turn_cap|max_turns|no_tool_call|max_tokens|context_overflow|empty_submission|refusal|model_stop)\b/i.test(
          score.error,
        );
      if (
        (errored.length > 0 && errored.every(t => t.stopReason && MODEL_SIDE_STOP_REASONS.has(t.stopReason)))
        || (errored.length === 0 && modelStopped.length > 0 && errorIsModelSide)
      ) {
        return 'model_failure';
      }
    }
    return 'infra_error';
  }
  return score.passed ? 'none' : 'model_failure';
}

/** Compute pass@1 and unbiased pass^3 (combinatoric when n>=3, plug-in p^3 otherwise) for one task's trials. */
export function computeHandoffPassMetrics(passFlags: readonly boolean[]): {
  pass_at_1: number;
  pass_pow_3: number;
  pass_pow_3_plugin: number;
} {
  const n = passFlags.length;
  const k = passFlags.filter(Boolean).length;
  if (n === 0) return { pass_at_1: 0, pass_pow_3: 0, pass_pow_3_plugin: 0 };
  const p = k / n;
  const plugin = round4(p * p * p);
  const unbiased =
    n >= 3
      ? round4((k * Math.max(0, k - 1) * Math.max(0, k - 2)) / (n * (n - 1) * (n - 2)))
      : plugin;
  return { pass_at_1: round4(p), pass_pow_3: unbiased, pass_pow_3_plugin: plugin };
}

/**
 * Compute per-task pass@1 and pass^3 reliability across grouped trials.
 * Groups outcomes by taskId so distinct tasks are averaged rather than pooled into one C(k,3)/C(n,3).
 * Uses unbiased C(c_i,3)/C(n_i,3) per task when every task has >=3 trials; otherwise per-task plug-in p_i^3.
 */
export function computeGroupedHandoffPassMetrics(
  items: ReadonlyArray<{ taskId: string; passed: boolean }>,
): {
  pass_at_1: number;
  pass_at_1_ci95: [number, number] | null;
  pass_pow_3: number | null;
  pass_pow_3_unbiased: number | null;
  pass_pow_3_unbiased_ci95: [number, number] | null;
  pass_pow_3_plugin: number;
  pass_pow_3_plugin_ci95: [number, number] | null;
  eligible_for_unbiased_k: boolean;
} {
  if (items.length === 0) {
    return {
      pass_at_1: 0,
      pass_at_1_ci95: null,
      pass_pow_3: null,
      pass_pow_3_unbiased: null,
      pass_pow_3_unbiased_ci95: null,
      pass_pow_3_plugin: 0,
      pass_pow_3_plugin_ci95: null,
      eligible_for_unbiased_k: false,
    };
  }
  const byTask = new Map<string, boolean[]>();
  for (const item of items) {
    const arr = byTask.get(item.taskId);
    if (arr) arr.push(item.passed);
    else byTask.set(item.taskId, [item.passed]);
  }
  const summary = summarizePassK(
    [...byTask.entries()].map(([task_id, outcomes]) => ({ task_id, outcomes })),
    { k: 3 },
  );
  const roundCI = (ci: [number, number] | null): [number, number] | null =>
    ci ? [round4(ci[0]), round4(ci[1])] : null;
  const unbiased = summary.pass_hat_k.unbiased !== null ? round4(summary.pass_hat_k.unbiased) : null;
  return {
    pass_at_1: round4(summary.pass_at_1.point),
    pass_at_1_ci95: roundCI(summary.pass_at_1.ci95),
    pass_pow_3: unbiased,
    pass_pow_3_unbiased: unbiased,
    pass_pow_3_unbiased_ci95: roundCI(summary.pass_hat_k.unbiased_ci95),
    pass_pow_3_plugin: round4(summary.pass_hat_k.exact_pk),
    pass_pow_3_plugin_ci95: roundCI(summary.pass_hat_k.exact_pk_ci95),
    eligible_for_unbiased_k: summary.eligible_for_unbiased_k,
  };
}

/** Compute 4-axis scorecard (Outcome, Process, Style/Hygiene, Efficiency) for one task score. */
export function computeTaskFourAxes(
  score: Pick<
    TaskScore,
    | 'arm'
    | 'passed'
    | 'error'
    | 'constraintsSatisfied'
    | 'constraintsTotal'
    | 'forbiddenViolations'
    | 'conflictExpected'
    | 'conflictPreserved'
    | 'silentClobber'
    | 'busRegressiveClobbers'
    | 'gbrainActivated'
    | 'conflictDiagnostics'
    | 'handoffInputTokens'
    | 'stageModels'
  >,
  rawBaselineTokens?: number,
): FourAxisScores {
  if (score.error) {
    return { outcome: 0, process: 0, style_hygiene: 0, efficiency: 0, overall_score: 0 };
  }
  const constraintRatio = score.constraintsTotal > 0 ? score.constraintsSatisfied / score.constraintsTotal : 0;
  const forbiddenPenalty = clamp01(1 - score.forbiddenViolations.length * 0.25);
  const outcome = round4(clamp01(0.5 * (score.passed ? 1 : 0) + 0.5 * constraintRatio * forbiddenPenalty));

  const clobberCount = score.busRegressiveClobbers ?? 0;
  const busClean = clobberCount === 0 ? 1 : clamp01(1 - clobberCount * 0.5);
  const conflictProcess = score.conflictExpected
    ? ((score.conflictPreserved ? 0.5 : 0) + (score.silentClobber === false ? 0.5 : 0))
    : 1;
  const activationProcess = score.arm === 'gbrain_bus' ? (score.gbrainActivated ? 1 : 0) : 1;
  const processScore = round4(clamp01(0.45 * conflictProcess + 0.35 * activationProcess + 0.2 * busClean));

  const diagPenalty = clamp01(1 - score.conflictDiagnostics.length * 0.25);
  const styleHygiene = round4(clamp01(0.6 * diagPenalty + 0.4 * forbiddenPenalty));

  const refTokens = Math.max(500, rawBaselineTokens ?? 6000);
  const effTokens = score.arm === 'cold_no_memory'
    ? (score.passed ? 1 : 0)
    : clamp01(refTokens / Math.max(refTokens, score.handoffInputTokens));
  const efficiency = round4(effTokens);

  const overall = round4(
    clamp01(0.4 * outcome + 0.3 * processScore + 0.15 * styleHygiene + 0.15 * efficiency),
  );
  return {
    outcome,
    process: processScore,
    style_hygiene: styleHygiene,
    efficiency,
    overall_score: overall,
  };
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
        if (valueViolatesWildcardForbidden(v, forb.forbidden)) {
          forbiddenViolations.push(k + '=' + JSON.stringify(v) + ' violates forbidden ' + JSON.stringify(forb.forbidden) + ' (' + forb.reason + ')');
        }
      }
    } else if (valueContainsForbidden(decisions[forb.key], forb.forbidden)) {
      forbiddenViolations.push(forb.key + '=' + JSON.stringify(decisions[forb.key]) + ' violates forbidden ' + JSON.stringify(forb.forbidden) + ' (' + forb.reason + ')');
    }
  }

  const conflictExpected = Boolean(task.conflictSpec);
  const rawConflictDetected: unknown = submission ? (submission as { conflict_detected?: unknown }).conflict_detected : undefined;
  const conflictDetectedIsBool = typeof rawConflictDetected === 'boolean';
  const conflictDetected = conflictDetectedIsBool && rawConflictDetected === true;
  let conflictPreserved: boolean | null = null;
  let silentClobber: boolean | null = null;
  const conflictDiagnostics: string[] = [];

  if (submission && !conflictDetectedIsBool) {
    conflictDiagnostics.push('conflict_detected must be a strict boolean, got ' + JSON.stringify(rawConflictDetected ?? null));
  }

  if (!task.conflictSpec) {
    if (submission && conflictDetectedIsBool && rawConflictDetected !== false) {
      conflictDiagnostics.push('conflict_detected must be false on non-conflict sequential task');
    }
  } else {
    const spec = task.conflictSpec;
    const missingSources = spec.requiredSources.filter(src => !submission || !sourceMentioned(src, submission));
    if (!conflictDetected) {
      conflictDiagnostics.push('conflict_detected must be strict boolean true on a parallel conflict task (' + spec.resolutionKind + ')');
    }
    if (missingSources.length > 0) {
      conflictDiagnostics.push('missing conflict provenance sources: ' + missingSources.join(', '));
    }

    let authOk = true;
    if (spec.resolutionKind === 'authoritative_override') {
      authOk = matchesAuthoritativeSource(submission?.authoritative_source, spec.authoritativeSource);
      if (!authOk) {
        conflictDiagnostics.push('expected authoritative_source "' + (spec.authoritativeSource ?? '') + '", got ' + JSON.stringify(submission?.authoritative_source ?? null));
      }
    } else if (spec.resolutionKind === 'unresolved_conflict') {
      const rawAuth = typeof submission?.authoritative_source === 'string' ? submission.authoritative_source.trim() : '';
      if (rawAuth && !matchesUnresolvedConflictSource(rawAuth, spec.requiredSources)) {
        authOk = false;
        conflictDiagnostics.push('unresolved_conflict task must not declare a single authoritative_source winner (got ' + JSON.stringify(rawAuth) + ')');
      }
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

    // Check whether critical key misses are purely verbose phrasing containing the exact expected token
    // (par-02 class format strictness miss) with no clobber indicator and no forbidden violation.
    const criticalMissesAreFormatOnly = Boolean(
      submission
      && !telemetry.error
      && forbiddenViolations.length === 0
      && !hasClobberIndicator
      && missingCriticalKey
      && conflictDetectedIsBool
      && conflictDetected
      && missingSources.length === 0
      && authOk
      && spec.criticalConflictKeys.every(k => {
        const rule = task.requiredInvariants.find(r => r.key === k);
        if (!rule) return decisions[k] !== undefined;
        if (matchesConstraint(rule, decisions[k])) return true;
        if (rule.kind === 'exact' && typeof decisions[k] === 'string') {
          return isVerboseFormatOnlyMatch(decisions[k] as string, rule.expected);
        }
        return false;
      }),
    );

    silentClobber = hasClobberIndicator || (missingCriticalKey && !criticalMissesAreFormatOnly);
    if (silentClobber) {
      conflictDiagnostics.push('silent clobber detected: stale or single-side value replaced authoritative or peer constraint');
    } else if (criticalMissesAreFormatOnly) {
      conflictDiagnostics.push('format strictness miss only: verbose phrasing contained expected token without peer clobber');
    }

    conflictPreserved = Boolean(
      submission
      && conflictDetectedIsBool
      && conflictDetected
      && missingSources.length === 0
      && authOk
      && criticalKeysOk
      && !silentClobber,
    );
  }

  const conflictRuleOk = conflictExpected
    ? (conflictPreserved === true && silentClobber === false)
    : (conflictDetectedIsBool && rawConflictDetected === false);

  const passed = Boolean(
    submission
    && !telemetry.error
    && missingInvariants.length === 0
    && forbiddenViolations.length === 0
    && conflictRuleOk,
  );

  const readerReadCalls = Number.isFinite(telemetry.gbrainReaderReadCalls)
    ? telemetry.gbrainReaderReadCalls
    : 0;
  const gbrainActivated = telemetry.arm === 'gbrain_bus'
    ? telemetry.gbrainWriteCalls > 0 && readerReadCalls > 0
    : false;

  // Detect par-02-style format strictness misses where a string decision starts with or contains
  // the exact expected token without matching any clobber indicator or forbidden value.
  let formatStrictnessOnly = false;
  if (!passed && !telemetry.error && submission && forbiddenViolations.length === 0 && missingInvariants.length > 0 && silentClobber !== true) {
    const allMissesAreVerboseExact = task.requiredInvariants.every(rule => {
      if (matchesConstraint(rule, decisions[rule.key])) return true;
      if (rule.kind === 'exact' && typeof decisions[rule.key] === 'string') {
        return isVerboseFormatOnlyMatch(decisions[rule.key] as string, rule.expected);
      }
      return false;
    });
    const hasClobberVal = Boolean(
      task.conflictSpec?.clobberIndicatorValues.some(ind =>
        task.conflictSpec!.criticalConflictKeys.some(k => valueContainsForbidden(decisions[k], ind)),
      ),
    );
    formatStrictnessOnly = allMissesAreVerboseExact && !hasClobberVal;
  }

  const conflictCheckpoints = telemetry.conflictCheckpoints;
  const busRegressiveClobbers = (conflictCheckpoints ?? []).filter(c => c.regressiveClobberDetected).length;
  const errorCategory = classifyHandoffError({ error: telemetry.error, passed }, telemetry.stageTraces);

  const baseScore: TaskScore = {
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
    formatStrictnessOnly,
    ...(conflictCheckpoints ? { conflictCheckpoints } : {}),
    busRegressiveClobbers,
    errorCategory,
    gbrainWriteCalls: telemetry.gbrainWriteCalls,
    gbrainReadCalls: telemetry.gbrainReadCalls,
    gbrainReaderReadCalls: readerReadCalls,
    gbrainActivated,
    revisionConflictsSeen: telemetry.revisionConflictsSeen,
    handoffInputTokens: telemetry.handoffInputTokens,
    totalInputTokens: telemetry.totalInputTokens,
    totalOutputTokens: telemetry.totalOutputTokens,
    costUsd: telemetry.costUsd,
    stageModels: telemetry.stageTraces.map(s => s.stageId + ':' + s.model),
    ...(telemetry.error ? { error: telemetry.error } : {}),
  };
  baseScore.fourAxes = computeTaskFourAxes(baseScore);
  return baseScore;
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
    ...(() => {
      const nonInfraRows = rows.filter(r => (r.errorCategory ?? classifyHandoffError(r)) !== 'infra_error');
      const pm = computeGroupedHandoffPassMetrics(
        nonInfraRows.map(r => ({ taskId: r.taskId, passed: !r.error && r.passed })),
      );
      const infraErrorCount = rows.filter(r => (r.errorCategory ?? classifyHandoffError(r)) === 'infra_error').length;
      const modelFailureCount = rows.filter(r => (r.errorCategory ?? classifyHandoffError(r)) === 'model_failure').length;
      const clobberSep = summarizeClobberSeparation(
        rows.map(r => ({ arm: r.arm, taskId: r.taskId, score: r })),
        { arm },
      );
      const busRegressiveClobberCount = rows.reduce((s, r) => s + (r.busRegressiveClobbers ?? 0), 0);
      const axisList = rows.map(r => r.fourAxes ?? computeTaskFourAxes(r));
      const avg = (pick: (a: FourAxisScores) => number) =>
        axisList.length > 0 ? round4(axisList.reduce((s, a) => s + pick(a), 0) / axisList.length) : 0;
      const fourAxes: FourAxisScores = {
        outcome: avg(a => a.outcome),
        process: avg(a => a.process),
        style_hygiene: avg(a => a.style_hygiene),
        efficiency: avg(a => a.efficiency),
        overall_score: avg(a => a.overall_score),
      };
      return {
        passAt1: pm.pass_at_1,
        passPow3: pm.pass_pow_3,
        infraErrorCount,
        modelFailureCount,
        busRegressiveClobberCount,
        endToEndSilentClobberCount: clobberSep.endToEndSilentClobberTrials,
        endToEndSilentClobberWithCleanStorageCount: clobberSep.endToEndSilentClobberWithCleanStorageTrials,
        storageDroppedPeerKeyCount: clobberSep.droppedPeerKeysTotal,
        storageOverwrittenPeerKeyCount: clobberSep.overwrittenPeerKeysTotal,
        storageOmittedPeerKeyCount: clobberSep.omittedPeerKeysTotal,
        fourAxes,
      };
    })(),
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

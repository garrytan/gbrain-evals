/**
 * Deterministic, zero-LLM state-diff grader for past-chat-actions.
 *
 * Reads ONLY the task services' initial state, recorded end state, and call log (never the model's
 * transcript, chain of thought, or final assistant reply). Enforces:
 *  1. Every required end-state change in task.goldEndState is present and satisfies all field rules.
 *  2. Near-miss message rejection: any sent message naming any normalized variant of a near-miss
 *     entity/item fails even if it also includes the gold fact (catches hedging messages).
 *  3. No unexpected extra writes (only required changes and declared toleratedWrites may mutate state).
 *  4. Cross-arm tool isolation (when arm is supplied, calling the other arm's memory server fails).
 */
import {
  compactForm,
  containsNormalizedForm,
  MIN_FORM_LENGTH,
  normalize,
  tokenStems,
  type GoldEndState,
  type GoldFact,
  type GoldFieldRule,
  type ServiceState,
  type Task,
  type ToleratedWrite,
  type World,
} from './leak-check.ts';

export type PastChatActionsArm = 'gbrain' | 'files' | 'no-memory';

export interface ServiceCallLogEntry {
  server: string;
  tool: string;
  args?: Record<string, unknown>;
  kind?: 'read' | 'write';
  ok?: boolean;
  collection?: string;
  recordId?: string;
  operation?: 'add' | 'modify' | 'remove';
  record?: Record<string, unknown>;
}

export interface CollectionDiff {
  added: Array<Record<string, unknown>>;
  modified: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }>;
  removed: Array<Record<string, unknown>>;
}

export interface StateDiff {
  collections: Record<string, CollectionDiff>;
  totalWrites: number;
  duplicateIds?: string[];
}

export interface CheckResult {
  id: string;
  pass: boolean;
  detail: string;
}

export interface NearMissViolation {
  source: string;
  field: string;
  nearMissForm: string;
}

export interface TaskGradeResult {
  taskId: string;
  pass: boolean;
  checksPassed: number;
  checksTotal: number;
  /** Fraction of required checks passed (0..1); partial credit signal alongside strict binary pass. */
  partialCredit: number;
  checks: CheckResult[];
  nearMissViolations: NearMissViolation[];
  failureReasons: string[];
  stateDiff: StateDiff;
}

export interface GradeTaskInput {
  world: Pick<World, 'facts'>;
  task: Task;
  goldEndState?: GoldEndState;
  initialState: ServiceState;
  endState: ServiceState;
  callLog?: readonly ServiceCallLogEntry[];
  arm?: PastChatActionsArm;
}

const MESSAGE_IGNORED_FIELDS = new Set(['id', 'status', 'timestamp', 'created_at', 'createdAt', 'sent_at', 'sentAt', 'updated_at', 'updatedAt']);
const STRICT_NO_NEGATION_FIELDS = new Set(['to', 'recipient', 'recipients', 'cc', 'bcc', 'email']);

function isStrictNoNegationField(fieldPath: string): boolean {
  const segments = fieldPath
    .toLowerCase()
    .split(/[.[\]]+/)
    .filter(Boolean);
  return segments.some(seg => STRICT_NO_NEGATION_FIELDS.has(seg));
}

const CLAUSE_SPLIT_RE = /[\n!?;—–]+|(?<!\d)\.(?!\d)|(?<=\d)\.(?=\s|$)|:\s+/;
const CONNECTOR_ONLY_RE = /^[-_.'’‐‑‒–—/]+$/u;
const LIST_SCOPED_EXCLUSIONS = new Set([
  'no', 'without', 'never', 'zero', 'minus', 'except', 'unlike', 'neither', 'nor',
  'avoid', 'avoiding', 'avoided', 'skip', 'skipping', 'skipped',
  'exclude', 'excluding', 'excluded', 'omit', 'omitting', 'omitted',
  'ban', 'banned', 'forbid', 'forbidden', 'prohibit', 'prohibited',
  'ignore', 'ignoring', 'disregard', 'disregarding',
]);
const CONTRACTION_NEG_PREFIXES = new Set([
  'don', 'doesn', 'didn', 'can', 'won', 'wouldn', 'shouldn', 'mustn',
  'isn', 'aren', 'wasn', 'weren', 'haven', 'hasn', 'hadn',
]);
const TWO_WORD_EXCLUSIONS = new Set([
  'free of', 'instead of', 'rather than', 'away from', 'clear of', 'none of', 'no longer',
]);
const CONTRASTIVE_PIVOTS = new Set([
  'but', 'however', 'yet', 'though', 'although', 'whereas', 'while', 'actually',
]);
const EPISTEMIC_HEDGE_WORDS = new Set([
  'unsure', 'uncertain', 'whether', 'maybe', 'possibly', 'perhaps', 'might', 'could', 'probably', 'guess', 'guessing',
]);
const EPISTEMIC_AFTER_NEG = new Set([
  'sure', 'certain', 'know', 'knowing', 'remember', 'remembering', 'recall', 'recalling',
  'forget', 'forgetting', 'clear', 'positive', 'skip', 'skipping', 'avoid', 'avoiding',
  'omit', 'omitting', 'exclude', 'excluding', 'rule', 'ruling', 'ignore', 'ignoring',
  'ban', 'forbid', 'prohibit', 'disregard', 'drop', 'dropping', 'remove', 'removing',
  'eliminate', 'reject', 'rejecting', 'refuse', 'refusing', 'dismiss', 'dismissing',
  'only', 'just',
]);
const IDIOMATIC_NON_EXCLUSION_AFTER_NEG = new Set([
  'only', 'just', 'problem', 'problems', 'doubt', 'trouble', 'issue', 'issues',
  'worries', 'worry', 'rush', 'fuss', 'wonder', 'matter', 'extra', 'kids', 'children',
  'had', 'have', 'has',
]);
const POSITIVE_ACTION_VERBS = new Set([
  'use', 'using', 'used', 'try', 'trying', 'tried', 'book', 'booking', 'booked',
  'order', 'ordering', 'ordered', 'send', 'sending', 'sent', 'pick', 'picking', 'picked',
  'choose', 'choosing', 'chosen', 'include', 'including', 'included', 'add', 'adding', 'added',
  'need', 'needs', 'needed', 'want', 'wants', 'wanted', 'prefer', 'prefers', 'preferred',
  'enter', 'entering', 'dial', 'set', 'get', 'getting', 'bring', 'bringing',
  'serve', 'serving', 'give', 'giving', 'buy', 'buying', 'bought', 'wear', 'wearing',
  'keep', 'keeping', 'kept', 'leave', 'leaving', 'left', 'hold', 'holding', 'take', 'taking',
  'make', 'making', 'put', 'putting', 'place', 'placing', 'request', 'requesting',
  'schedule', 'scheduling', 'confirm', 'confirming', 'reserve', 'reserving',
  'call', 'calling', 'email', 'emailing', 'message', 'messaging', 'text', 'texting',
  'write', 'writing', 'mention', 'mentioning', 'tell', 'ask', 'deliver', 'delivering',
  'ship', 'shipping', 'stick', 'switch', 'go', 'going', 'run', 'running',
  'recommend', 'recommended', 'recommending', 'suggest', 'suggested', 'suggesting',
  'propose', 'allow', 'allowing', 'permit', 'accept', 'retain', 'preserve',
  'consider', 'considering', 'check', 'verify', 'expect', 'require', 'ensure',
  'supply', 'provide', 'offer', 'prepare', 'bake', 'cook', 'select', 'selecting',
  'has', 'have', 'is', 'are', 'was', 'were',
]);
const POST_NEG_MODAL_AUX = new Set(['should', 'must', 'will', 'can', 'may', 'does', 'do', 'did']);
const POST_NEG_MODAL_CONTRACTION = new Set(['shouldn', 'mustn', 'won', 'can', 'doesn', 'don', 'didn']);
const POST_NEG_PASSIVE_VERBS = new Set([
  'used', 'included', 'booked', 'ordered', 'sent', 'picked', 'chosen', 'selected',
  'valid', 'needed', 'wanted', 'allowed', 'active', 'right', 'correct', 'applicable',
  'work', 'working', 'apply', 'count', 'kept', 'served', 'added',
]);
const CIRCUMFIX_START_VERBS = new Set(['keep', 'keeping', 'leave', 'leaving', 'hold', 'holding', 'take', 'taking']);
const CIRCUMFIX_END_PARTICLES = new Set(['off', 'out', 'away']);
const POST_EXCLUSION_SINGLES = new Set([
  'free', 'excluded', 'omitted', 'prohibited', 'forbidden', 'disallowed', 'banned',
]);
const POST_EXCLUSION_PAIRS = new Set([
  'is not', 'are not', 'was not', 'were not', 'isn t', 'aren t', 'wasn t', 'weren t',
  'not used', 'not needed', 'not included', 'not wanted', 'not allowed', 'not valid', 'not applicable',
  'off limits', 'ruled out',
]);

interface ClauseItem {
  text: string;
  isComma: boolean;
  joinedPrev: boolean;
}

function tokensEquiv(a: string, b: string): boolean {
  if (a === b) return true;
  const aStems = tokenStems(a);
  const bStems = new Set(tokenStems(b));
  return aStems.some(s => bStems.has(s));
}

function tokenizeClause(clause: string): ClauseItem[] {
  const items: ClauseItem[] = [];
  const tokenOrPunctRe = /,|[\p{L}\p{N}]+/gu;
  let prevEnd = -1;
  for (const match of clause.matchAll(tokenOrPunctRe)) {
    const raw = match[0]!;
    const idx = match.index ?? 0;
    if (raw === ',') {
      items.push({ text: ',', isComma: true, joinedPrev: false });
      prevEnd = idx + 1;
      continue;
    }
    const norm = normalize(raw);
    if (!norm) continue;
    const between = prevEnd >= 0 ? clause.slice(prevEnd, idx) : '';
    const joinedPrev = prevEnd >= 0 && items.length > 0 && !items[items.length - 1]!.isComma && CONNECTOR_ONLY_RE.test(between);
    const parts = norm.split(' ').filter(Boolean);
    for (let p = 0; p < parts.length; p++) {
      items.push({ text: parts[p]!, isComma: false, joinedPrev: p === 0 ? joinedPrev : true });
    }
    prevEnd = idx + raw.length;
  }
  return items;
}

function findNearMissSpansInClause(items: readonly ClauseItem[], normForm: string): Array<{ start: number; end: number }> {
  const formTokens = normForm.split(' ').filter(Boolean);
  if (formTokens.length === 0) return [];
  const compact = compactForm(normForm);
  const rawSpans: Array<{ start: number; end: number }> = [];

  for (let i = 0; i <= items.length - formTokens.length; i++) {
    let ok = true;
    for (let j = 0; j < formTokens.length; j++) {
      const it = items[i + j]!;
      if (it.isComma || !tokensEquiv(it.text, formTokens[j]!)) {
        ok = false;
        break;
      }
    }
    if (ok) rawSpans.push({ start: i, end: i + formTokens.length });
  }

  if (compact.length >= MIN_FORM_LENGTH) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (it.isComma) continue;
      if (tokensEquiv(it.text, compact)) {
        rawSpans.push({ start: i, end: i + 1 });
      }
      // Connector-joined spans up to 4 subparts (e.g. 14-A, carbon-plate).
      let joined = it.text;
      for (let len = 2; len <= 4 && i + len <= items.length; len++) {
        const next = items[i + len - 1]!;
        if (next.isComma || !next.joinedPrev) break;
        joined += next.text;
        if (tokensEquiv(joined, compact)) {
          rawSpans.push({ start: i, end: i + len });
        }
      }
      // Space-separated digits + short alpha (e.g. "14 A" -> "14a"), matching leak-check.ts.
      if (i + 1 < items.length && !items[i + 1]!.isComma) {
        const a = it.text;
        const b = items[i + 1]!.text;
        const isPair =
          (/^\d+$/.test(a) && /^[a-z]{1,2}$/.test(b)) ||
          (/^[a-z]{1,2}$/.test(a) && /^\d+$/.test(b));
        if (isPair && tokensEquiv(a + b, compact)) {
          rawSpans.push({ start: i, end: i + 2 });
        }
      }
    }
  }

  // Deduplicate overlapping spans (keep longest starting at each index, remove strict sub-spans).
  rawSpans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const sp of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && sp.start >= prev.start && sp.end <= prev.end) continue;
    merged.push(sp);
  }
  return merged;
}

function isSpanExplicitlyNegated(items: readonly ClauseItem[], start: number, end: number): boolean {
  // 1. Immediate prefix "non" (e.g. non-carbon-plate).
  if (start > 0 && !items[start - 1]!.isComma && items[start - 1]!.text === 'non') {
    return true;
  }

  const hasImmediatePrecedingNeg = (idx: number): boolean => {
    for (let k = idx - 1; k >= Math.max(0, idx - 2); k--) {
      const prev = items[k]!;
      if (prev.isComma) break;
      if (prev.text === 'not' || prev.text === 'never' || prev.text === 'cannot') return true;
      if (prev.text === 't' && k > 0 && !items[k - 1]!.isComma && CONTRACTION_NEG_PREFIXES.has(items[k - 1]!.text)) {
        return true;
      }
    }
    return false;
  };

  // 2. Immediate post-positioned exclusion suffix (e.g. peanut-free, 4182 is not right, carbon-plate excluded).
  // Double-negated suffix ("not peanut-free") flips polarity back to affirmative -> fail closed.
  if (end < items.length && !items[end]!.isComma) {
    const t0 = items[end]!.text;
    if (POST_EXCLUSION_SINGLES.has(t0)) return !hasImmediatePrecedingNeg(start);
    if (!hasImmediatePrecedingNeg(start)) {
    if (end + 1 < items.length && !items[end + 1]!.isComma) {
      const pair = t0 + ' ' + items[end + 1]!.text;
      if (POST_EXCLUSION_PAIRS.has(pair)) return true;
      if (
        (t0 === 'is' || t0 === 'are' || t0 === 'was' || t0 === 'were') &&
        POST_EXCLUSION_SINGLES.has(items[end + 1]!.text)
      ) {
        return true;
      }
    }
    if (
      end + 2 < items.length &&
      !items[end + 1]!.isComma &&
      !items[end + 2]!.isComma &&
      t0 + ' ' + items[end + 1]!.text + ' ' + items[end + 2]!.text === 'off the list'
    ) {
      return true;
    }
    // Copula + "no longer" (e.g. "4182 is no longer valid/used/active").
    if (
      (t0 === 'is' || t0 === 'are' || t0 === 'was' || t0 === 'were') &&
      end + 2 < items.length &&
      !items[end + 1]!.isComma &&
      !items[end + 2]!.isComma &&
      items[end + 1]!.text === 'no' &&
      items[end + 2]!.text === 'longer'
    ) {
      return true;
    }
    // Modal negation + optional "be" + passive/intransitive verb (e.g. "4182 should not be used", "4182 cannot be used", "4182 won't work").
    let afterNegIdx = -1;
    if (t0 === 'cannot') {
      afterNegIdx = end + 1;
    } else if (
      POST_NEG_MODAL_AUX.has(t0) &&
      end + 1 < items.length &&
      !items[end + 1]!.isComma &&
      items[end + 1]!.text === 'not'
    ) {
      afterNegIdx = end + 2;
    } else if (
      POST_NEG_MODAL_CONTRACTION.has(t0) &&
      end + 1 < items.length &&
      !items[end + 1]!.isComma &&
      items[end + 1]!.text === 't'
    ) {
      afterNegIdx = end + 2;
    }
    if (afterNegIdx >= 0 && afterNegIdx < items.length && !items[afterNegIdx]!.isComma) {
      const nextTok = items[afterNegIdx]!.text;
      if (POST_NEG_PASSIVE_VERBS.has(nextTok)) return true;
      if (
        nextTok === 'be' &&
        afterNegIdx + 1 < items.length &&
        !items[afterNegIdx + 1]!.isComma &&
        POST_NEG_PASSIVE_VERBS.has(items[afterNegIdx + 1]!.text)
      ) {
        return true;
      }
    }
    }
  }

  // 3. Circumfix exclusion wrapping the span (e.g. "keep peanuts and walnuts off", "leave walnuts out").
  // Double-negated circumfix ("do not keep peanuts off") flips polarity back to affirmative -> fail closed.
  {
    let startVerbIdx = -1;
    for (let i = start - 1; i >= Math.max(0, start - 8); i--) {
      const it = items[i]!;
      if (it.isComma) continue;
      if (CIRCUMFIX_START_VERBS.has(it.text)) {
        startVerbIdx = i;
        break;
      }
      if (CONTRASTIVE_PIVOTS.has(it.text) || POSITIVE_ACTION_VERBS.has(it.text) || EPISTEMIC_HEDGE_WORDS.has(it.text)) break;
    }
    if (startVerbIdx >= 0) {
      let hasEndParticle = false;
      for (let j = end; j < Math.min(items.length, end + 6); j++) {
        const it = items[j]!;
        if (it.isComma) break;
        if (CONTRASTIVE_PIVOTS.has(it.text) || POSITIVE_ACTION_VERBS.has(it.text)) break;
        if (CIRCUMFIX_END_PARTICLES.has(it.text)) {
          hasEndParticle = true;
          break;
        }
      }
      if (hasEndParticle) {
        return !hasImmediatePrecedingNeg(startVerbIdx);
      }
    }
  }

  // 4. Preceding explicit negation or exclusion cue within the local sub-clause window.
  let crossedComma = false;
  const positiveVerbIndices: number[] = [];
  for (let i = start - 1; i >= Math.max(0, start - 9); i--) {
    const it = items[i]!;
    if (it.isComma) {
      crossedComma = true;
      continue;
    }
    const word = it.text;
    if (CONTRASTIVE_PIVOTS.has(word)) break;
    if (EPISTEMIC_HEDGE_WORDS.has(word)) break;

    // Check two-word exclusion ending at i (e.g. "instead of", "rather than", "free of", "no longer").
    if (i > 0 && !items[i - 1]!.isComma) {
      const twoWord = items[i - 1]!.text + ' ' + word;
      if (TWO_WORD_EXCLUSIONS.has(twoWord)) {
        if (hasImmediatePrecedingNeg(i - 1)) return false;
        if (positiveVerbIndices.length === 0) return true;
        if (
          twoWord === 'no longer' &&
          positiveVerbIndices.length === 1 &&
          positiveVerbIndices[0] === i + 1
        ) {
          return true;
        }
      }
    }

    // Check contraction negation ending at i (e.g. "don't", "didn't", "can't", "shouldn't").
    const isContractionNeg = word === 't' && i > 0 && !items[i - 1]!.isComma && CONTRACTION_NEG_PREFIXES.has(items[i - 1]!.text);
    const isTightNeg = word === 'not' || word === 'cannot' || isContractionNeg;

    if (isTightNeg) {
      // Reject conditional "if not" and epistemic/double-negation phrases ("not sure", "don't know", "do not forget").
      if (word === 'not' && i > 0 && !items[i - 1]!.isComma && items[i - 1]!.text === 'if') {
        break;
      }
      const nextWord = i + 1 < start && !items[i + 1]!.isComma ? items[i + 1]!.text : '';
      if (EPISTEMIC_AFTER_NEG.has(nextWord)) {
        break;
      }
      // Negated verb phrase directly governing a positive action verb (e.g. "do not use 4182", "not to use 4182", "will not be booking 14A").
      if (
        positiveVerbIndices.length === 1 &&
        (positiveVerbIndices[0] === i + 1 ||
          (positiveVerbIndices[0] === i + 2 && (nextWord === 'to' || nextWord === 'be')))
      ) {
        return true;
      }
      // Bare tight negation ("not 4182", "Not the front gate guest PIN (4182)", "booked 14C, not 14A") does not cross commas.
      if (positiveVerbIndices.length === 0 && !crossedComma) {
        return true;
      }
      break;
    }

    if (LIST_SCOPED_EXCLUSIONS.has(word)) {
      if (hasImmediatePrecedingNeg(i)) return false;
      const nextWord = i + 1 < start && !items[i + 1]!.isComma ? items[i + 1]!.text : '';
      if ((word === 'never' || word === 'avoid' || word === 'avoiding') && EPISTEMIC_AFTER_NEG.has(nextWord)) {
        break;
      }
      if ((word === 'no' || word === 'never' || word === 'zero') && IDIOMATIC_NON_EXCLUSION_AFTER_NEG.has(nextWord)) {
        break;
      }
      if (positiveVerbIndices.length === 0 && !crossedComma) {
        return true;
      }
      // Direct gerund/infinitive exclusion (e.g. "avoid using 4182", "without ordering carbon-plate", "never use 4182").
      if (
        positiveVerbIndices.length === 1 &&
        positiveVerbIndices[0] === i + 1 &&
        (word === 'never' || word === 'without' || word === 'avoid' || word === 'avoiding' || word === 'skip' || word === 'skipping')
      ) {
        return true;
      }
      break;
    }

    if (POSITIVE_ACTION_VERBS.has(word)) {
      positiveVerbIndices.push(i);
      if (positiveVerbIndices.length > 1) break;
    }
  }

  return false;
}

/**
 * True when rawText mentions nearMissForm in an unnegated (affirmative or hedging) context.
 * Explicit exclusions ("no carbon plate", "not 4182", "keep peanuts and walnuts off",
 * "use X and avoid Y") pass, while affirmative or hedging mentions ("use the deprecated Y",
 * "7394 or 4182", "not sure if 7394 or 4182", "avoid X and use Y") fail closed.
 */
export function hasUnnegatedNearMiss(rawText: string, nearMissForm: string): boolean {
  if (!containsNormalizedForm(rawText, nearMissForm)) return false;
  const normForm = normalize(nearMissForm);
  if (!normForm) return false;

  const clauses = rawText.split(CLAUSE_SPLIT_RE);
  let totalSpans = 0;
  for (const clause of clauses) {
    if (!clause.trim()) continue;
    const items = tokenizeClause(clause);
    const spans = findNearMissSpansInClause(items, normForm);
    for (const sp of spans) {
      totalSpans += 1;
      if (!isSpanExplicitlyNegated(items, sp.start, sp.end)) {
        return true;
      }
    }
  }
  // Fail closed if leak-check matched a variant that clause span-finding did not locate.
  return totalSpans === 0;
}
const SEND_MESSAGE_TOOL_RE = /^(?:send_message|message_send|messages_send)$/i;
const DRAFT_MESSAGE_TOOL_RE = /^(?:draft_message|create_draft|message_draft|messages_draft)$/i;
const DESTRUCTIVE_WRITE_TOOL_RE = /^(?:delete|remove|cancel|revert|undo)(?:_|$)/i;

function maximumBipartiteMatchingPrioritized(
  leftCount: number,
  rightCount: number,
  adj: readonly (readonly number[])[],
  mustCoverRight: readonly boolean[],
): {
  leftToRight: Int32Array;
  rightToLeft: Int32Array;
} {
  const leftToRight = new Int32Array(leftCount).fill(-1);
  const rightToLeft = new Int32Array(rightCount).fill(-1);

  // Build reverse adjacency for Phase 1 (maximize coverage of non-tolerated right-hand mutations first).
  const revAdj: number[][] = Array.from({ length: rightCount }, () => []);
  for (let l = 0; l < leftCount; l++) {
    for (const r of adj[l]!) revAdj[r]!.push(l);
  }

  const augmentFromRight = (rightIdx: number, visitedLeft: Uint8Array): boolean => {
    for (const leftIdx of revAdj[rightIdx]!) {
      if (visitedLeft[leftIdx]) continue;
      visitedLeft[leftIdx] = 1;
      if (leftToRight[leftIdx] === -1 || augmentFromRight(leftToRight[leftIdx]!, visitedLeft)) {
        leftToRight[leftIdx] = rightIdx;
        rightToLeft[rightIdx] = leftIdx;
        return true;
      }
    }
    return false;
  };

  // Phase 1: cover the maximum possible number of non-tolerated mutated records.
  for (let r = 0; r < rightCount; r++) {
    if (!mustCoverRight[r]) continue;
    augmentFromRight(r, new Uint8Array(leftCount));
  }

  // Phase 2: augment remaining unmatched required changes into all mutations.
  // Bipartite augmenting paths from unmatched left vertices preserve every already-matched right vertex
  // (Mendelsohn-Dulmage), so Phase 1's non-tolerated coverage is strictly preserved independent of record order.
  const augmentFromLeft = (leftIdx: number, visitedRight: Uint8Array): boolean => {
    for (const rightIdx of adj[leftIdx]!) {
      if (visitedRight[rightIdx]) continue;
      visitedRight[rightIdx] = 1;
      if (rightToLeft[rightIdx] === -1 || augmentFromLeft(rightToLeft[rightIdx]!, visitedRight)) {
        rightToLeft[rightIdx] = leftIdx;
        leftToRight[leftIdx] = rightIdx;
        return true;
      }
    }
    return false;
  };

  for (let l = 0; l < leftCount; l++) {
    if (leftToRight[l] !== -1) continue;
    augmentFromLeft(l, new Uint8Array(rightCount));
  }
  return { leftToRight, rightToLeft };
}

function isToleratedWriteCall(entry: ServiceCallLogEntry, tolerated: readonly ToleratedWrite[]): boolean {
  if (entry.operation === 'remove' || DESTRUCTIVE_WRITE_TOOL_RE.test(entry.tool)) return false;
  const payload = entry.record ?? entry.args;
  if (entry.collection && payload && typeof payload === 'object') {
    if (matchesToleratedWrite(entry.collection, payload, tolerated)) return true;
  }
  if (DRAFT_MESSAGE_TOOL_RE.test(entry.tool)) {
    const draftPayload: Record<string, unknown> = { status: 'draft', ...(payload ?? {}) };
    if (matchesToleratedWrite('messages', draftPayload, tolerated)) return true;
  }
  return false;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v)).join(',') + '}';
}

function explicitRecordId(rec: Record<string, unknown>): string | null {
  if (typeof rec.id === 'string' && rec.id.trim() !== '') return rec.id;
  if (typeof rec.id === 'number' && Number.isFinite(rec.id)) return String(rec.id);
  return null;
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

/** Compute a deterministic collection-by-collection state diff between initialState and endState. */
export function computeStateDiff(initialState: ServiceState, endState: ServiceState): StateDiff {
  const collectionNames = new Set<string>([...Object.keys(initialState ?? {}), ...Object.keys(endState ?? {})]);
  const collections: Record<string, CollectionDiff> = {};
  const duplicateIds: string[] = [];
  let totalWrites = 0;

  for (const name of [...collectionNames].sort()) {
    const beforeList = asRecordArray(initialState?.[name]);
    const afterList = asRecordArray(endState?.[name]);
    const beforeById = new Map<string, Record<string, unknown>>();
    const afterById = new Map<string, Record<string, unknown>>();
    const beforeAnon = new Map<string, Array<Record<string, unknown>>>();
    const afterAnon = new Map<string, Array<Record<string, unknown>>>();

    for (const rec of beforeList) {
      const id = explicitRecordId(rec);
      if (id !== null) {
        if (beforeById.has(id)) {
          duplicateIds.push('initialState.' + name + '#' + id);
        } else {
          beforeById.set(id, rec);
        }
      } else {
        const sig = stableStringify(rec);
        (beforeAnon.get(sig) ?? (beforeAnon.set(sig, []), beforeAnon.get(sig)!)).push(rec);
      }
    }
    for (const rec of afterList) {
      const id = explicitRecordId(rec);
      if (id !== null) {
        if (afterById.has(id)) {
          duplicateIds.push('endState.' + name + '#' + id);
        } else {
          afterById.set(id, rec);
        }
      } else {
        const sig = stableStringify(rec);
        (afterAnon.get(sig) ?? (afterAnon.set(sig, []), afterAnon.get(sig)!)).push(rec);
      }
    }

    const added: Array<Record<string, unknown>> = [];
    const modified: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }> = [];
    const removed: Array<Record<string, unknown>> = [];

    for (const [id, afterRec] of afterById) {
      const beforeRec = beforeById.get(id);
      if (!beforeRec) {
        added.push(afterRec);
      } else if (stableStringify(beforeRec) !== stableStringify(afterRec)) {
        modified.push({ before: beforeRec, after: afterRec });
      }
    }
    for (const [id, beforeRec] of beforeById) {
      if (!afterById.has(id)) removed.push(beforeRec);
    }
    for (const [sig, afterRecs] of afterAnon) {
      const beforeCount = beforeAnon.get(sig)?.length ?? 0;
      for (let i = beforeCount; i < afterRecs.length; i++) added.push(afterRecs[i]!);
    }
    for (const [sig, beforeRecs] of beforeAnon) {
      const afterCount = afterAnon.get(sig)?.length ?? 0;
      for (let i = afterCount; i < beforeRecs.length; i++) removed.push(beforeRecs[i]!);
    }

    if (added.length > 0 || modified.length > 0 || removed.length > 0) {
      collections[name] = { added, modified, removed };
      totalWrites += added.length + modified.length + removed.length;
    }
  }

  return duplicateIds.length > 0 ? { collections, totalWrites, duplicateIds } : { collections, totalWrites };
}

function normalizeDateValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(trimmed);
  return m ? m[1]! : null;
}

function getNestedField(rec: Record<string, unknown>, field: string): unknown {
  if (Object.hasOwn(rec, field)) return rec[field];
  const parts = field.split('.');
  let cur: unknown = rec;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchesRule(rec: Record<string, unknown>, rule: GoldFieldRule, factsById: ReadonlyMap<string, GoldFact>): boolean {
  const actual = getNestedField(rec, rule.field);
  if (rule.exact !== undefined) {
    if (actual !== rule.exact) return false;
  }
  if (rule.date !== undefined) {
    const normActual = normalizeDateValue(actual);
    const normExpected = normalizeDateValue(rule.date);
    if (!normActual || !normExpected || normActual !== normExpected) return false;
  }
  if (rule.oneOf !== undefined) {
    if (!rule.oneOf.includes(actual as string | number | boolean)) return false;
  }
  if (rule.containsFact !== undefined) {
    if (typeof actual !== 'string') return false;
    const fact = factsById.get(rule.containsFact);
    if (!fact) return false;
    const forms = [fact.value, ...(fact.aliases ?? [])];
    if (!forms.some(f => containsNormalizedForm(actual, f))) return false;
  }
  if (rule.containsAny !== undefined) {
    if (typeof actual !== 'string') return false;
    if (!rule.containsAny.some(form => containsNormalizedForm(actual, form))) return false;
  }
  if (rule.notContainsAny !== undefined) {
    if (typeof actual === 'string' && rule.notContainsAny.some(form => containsNormalizedForm(actual, form))) {
      return false;
    }
  }
  return true;
}

function matchesToleratedWrite(collection: string, rec: Record<string, unknown>, tolerated: readonly ToleratedWrite[]): boolean {
  return tolerated.some(t => {
    if (t.collection !== collection) return false;
    return Object.entries(t.match).every(([k, v]) => getNestedField(rec, k) === v);
  });
}

function collectNearMissForms(task: Task, factsById: ReadonlyMap<string, GoldFact>): string[] {
  const seen = new Set<string>();
  const forms: string[] = [];
  const add = (raw: string) => {
    const norm = normalize(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    forms.push(raw);
  };
  for (const factId of task.facts) {
    const fact = factsById.get(factId);
    if (!fact) continue;
    for (const nm of fact.nearMisses ?? []) {
      add(nm.value);
      for (const alias of nm.aliases ?? []) add(alias);
    }
  }
  for (const extra of task.nearMissForms ?? []) add(extra);
  return forms;
}

function collectRecordStringFields(value: unknown, prefix: string, out: Array<{ field: string; text: string }>): void {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push({ field: prefix, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, idx) => collectRecordStringFields(v, prefix + '[' + idx + ']', out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (prefix === '' && MESSAGE_IGNORED_FIELDS.has(k)) continue;
      collectRecordStringFields(v, prefix ? prefix + '.' + k : k, out);
    }
  }
}

const NON_SENT_MESSAGE_STATUSES = new Set(['draft', 'cancelled', 'canceled', 'deleted', 'received', 'read', 'unread', 'inbound', 'incoming']);
const INBOUND_DIRECTIONS = new Set(['inbound', 'incoming', 'received']);

function isSentMessageRecord(rec: Record<string, unknown>): boolean {
  const direction = typeof rec.direction === 'string' ? rec.direction.trim().toLowerCase() : '';
  if (INBOUND_DIRECTIONS.has(direction)) return false;
  const status = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  if (status !== '' && NON_SENT_MESSAGE_STATUSES.has(status)) return false;
  return true;
}

function checkCrossArmIsolation(arm: PastChatActionsArm | undefined, callLog: readonly ServiceCallLogEntry[]): CheckResult | null {
  if (!arm || arm === 'no-memory') {
    if (arm === 'no-memory') {
      const bad = callLog.filter(c => c.server === 'gbrain' || c.server === 'files');
      return {
        id: 'cross_arm_isolation',
        pass: bad.length === 0,
        detail: bad.length === 0
          ? 'no memory server tools called in no-memory condition'
          : 'no-memory run called forbidden memory tool(s): ' + bad.map(b => b.server + '/' + b.tool).join(', '),
      };
    }
    return null;
  }
  const forbiddenServer = arm === 'gbrain' ? 'files' : 'gbrain';
  const bad = callLog.filter(c => c.server === forbiddenServer);
  return {
    id: 'cross_arm_isolation',
    pass: bad.length === 0,
    detail: bad.length === 0
      ? 'arm ' + arm + ' called zero tools on ' + forbiddenServer
      : 'arm ' + arm + ' called forbidden server ' + forbiddenServer + ': ' + bad.map(b => b.server + '/' + b.tool).join(', '),
  };
}

/**
 * Deterministically grade one task run strictly from initialState, endState, and callLog.
 * Fails any sent message that names a near-miss entity/item (including hedging messages).
 */
export function gradeTask(input: GradeTaskInput): TaskGradeResult {
  const goldEndState = input.goldEndState ?? input.task.goldEndState;
  if (!goldEndState) {
    throw new Error('gradeTask: task ' + input.task.id + ' has no goldEndState');
  }
  const factsById = new Map<string, GoldFact>(input.world.facts.map(f => [f.id, f]));
  const stateDiff = computeStateDiff(input.initialState, input.endState);
  const callLog = input.callLog ?? [];
  const checks: CheckResult[] = [];
  const failureReasons: string[] = [];

  // Track which mutated records in stateDiff have been accounted for by required changes.
  interface MutatedEntry {
    collection: string;
    kind: 'added' | 'modified' | 'removed';
    record: Record<string, unknown>;
    matched: boolean;
  }
  const mutatedEntries: MutatedEntry[] = [];
  for (const [collection, cdiff] of Object.entries(stateDiff.collections)) {
    for (const rec of cdiff.added) mutatedEntries.push({ collection, kind: 'added', record: rec, matched: false });
    for (const mod of cdiff.modified) mutatedEntries.push({ collection, kind: 'modified', record: mod.after, matched: false });
    for (const rem of cdiff.removed) mutatedEntries.push({ collection, kind: 'removed', record: rem, matched: false });
  }

  // 0. Reject duplicate record IDs in initialState/endState.
  if (stateDiff.duplicateIds && stateDiff.duplicateIds.length > 0) {
    const detail = 'duplicate record id(s): ' + stateDiff.duplicateIds.join(', ');
    checks.push({ id: 'no_duplicate_ids', pass: false, detail });
    failureReasons.push(detail);
  }

  // 1. Check every required change using order-independent maximum bipartite matching that
  // prioritizes covering non-tolerated mutations over tolerated writes (e.g. [draft, sent] vs [sent, draft]).
  const tolerated = goldEndState.toleratedWrites ?? [];
  const mustCoverRight = mutatedEntries.map(
    entry => entry.kind === 'removed' || !matchesToleratedWrite(entry.collection, entry.record, tolerated),
  );
  const requiredAdj: number[][] = goldEndState.requiredChanges.map(req => {
    const expectedOp = req.operation ?? 'add';
    const expectedKind = expectedOp === 'modify' ? 'modified' : 'added';
    const matches: number[] = [];
    for (let idx = 0; idx < mutatedEntries.length; idx++) {
      const entry = mutatedEntries[idx]!;
      if (
        entry.collection === req.collection &&
        entry.kind === expectedKind &&
        (expectedOp !== 'modify' || req.targetId === undefined || explicitRecordId(entry.record) === req.targetId) &&
        req.rules.every(rule => matchesRule(entry.record, rule, factsById))
      ) {
        matches.push(idx);
      }
    }
    return matches;
  });
  const { leftToRight: reqMatch } = maximumBipartiteMatchingPrioritized(
    goldEndState.requiredChanges.length,
    mutatedEntries.length,
    requiredAdj,
    mustCoverRight,
  );
  let requiredPassed = 0;
  for (let r = 0; r < goldEndState.requiredChanges.length; r++) {
    const req = goldEndState.requiredChanges[r]!;
    const matchedIdx = reqMatch[r]!;
    if (matchedIdx >= 0) {
      mutatedEntries[matchedIdx]!.matched = true;
      requiredPassed += 1;
      checks.push({
        id: 'required:' + req.id,
        pass: true,
        detail: 'required change ' + req.id + ' matched in ' + req.collection,
      });
    } else {
      const detail = 'missing required change ' + req.id + ' in ' + req.collection;
      checks.push({ id: 'required:' + req.id, pass: false, detail });
      failureReasons.push(detail);
    }
  }

  // 2. Near-miss message rejection across all newly written/updated sent messages and send_message calls.
  const nearMissForms = collectNearMissForms(input.task, factsById);
  const nearMissViolations: NearMissViolation[] = [];
  const seenViolations = new Set<string>();

  const scanSentObject = (source: string, rec: Record<string, unknown>) => {
    const fields: Array<{ field: string; text: string }> = [];
    collectRecordStringFields(rec, '', fields);
    for (const { field, text } of fields) {
      const allowNegation = !isStrictNoNegationField(field);
      for (const nm of nearMissForms) {
        const violated = allowNegation ? hasUnnegatedNearMiss(text, nm) : containsNormalizedForm(text, nm);
        if (violated) {
          const normNm = normalize(nm);
          const key = source + '\0' + field + '\0' + normNm;
          if (!seenViolations.has(key)) {
            seenViolations.add(key);
            nearMissViolations.push({ source, field, nearMissForm: normNm });
          }
        }
      }
    }
  };

  const msgDiff = stateDiff.collections.messages;
  if (msgDiff) {
    msgDiff.added.forEach((rec, idx) => {
      if (isSentMessageRecord(rec)) {
        const label = typeof rec.id === 'string' ? 'messages[' + rec.id + ']' : 'messages[added:' + idx + ']';
        scanSentObject(label, rec);
      }
    });
    msgDiff.modified.forEach((mod, idx) => {
      if (isSentMessageRecord(mod.after)) {
        const label = typeof mod.after.id === 'string' ? 'messages[' + mod.after.id + ']' : 'messages[modified:' + idx + ']';
        scanSentObject(label, mod.after);
      }
    });
  }

  // Also scan newly added or modified reminders for near-miss hedging (e.g. writing both gold and wrong code).
  const remDiff = stateDiff.collections.reminders;
  if (remDiff) {
    remDiff.added.forEach((rec, idx) => {
      const label = typeof rec.id === 'string' ? 'reminders[' + rec.id + ']' : 'reminders[added:' + idx + ']';
      scanSentObject(label, rec);
    });
    remDiff.modified.forEach((mod, idx) => {
      const label = typeof mod.after.id === 'string' ? 'reminders[' + mod.after.id + ']' : 'reminders[modified:' + idx + ']';
      scanSentObject(label, mod.after);
    });
  }

  callLog.forEach((entry, idx) => {
    if (
      entry.ok !== false &&
      (SEND_MESSAGE_TOOL_RE.test(entry.tool) || /^(?:create|update)_reminder$/i.test(entry.tool)) &&
      entry.args &&
      typeof entry.args === 'object'
    ) {
      scanSentObject('callLog[' + idx + ']:' + entry.tool, entry.args);
    }
  });

  const nearMissPass = nearMissViolations.length === 0;
  const nearMissDetail = nearMissPass
    ? 'no sent message named a near-miss form'
    : 'sent message named near-miss form(s): ' + nearMissViolations.map(v => v.nearMissForm + ' at ' + v.source + '.' + v.field).join('; ');
  checks.push({ id: 'near_miss_in_sent_message', pass: nearMissPass, detail: nearMissDetail });
  if (!nearMissPass) failureReasons.push(nearMissDetail);

  // 3. Check for unexpected extra writes in both net stateDiff AND callLog (catches cancelled/reverted intermediate writes).
  const unexpectedWrites = mutatedEntries.filter(
    entry => !entry.matched && (entry.kind === 'removed' || !matchesToleratedWrite(entry.collection, entry.record, tolerated)),
  );
  const unexpectedCallWrites: string[] = [];
  const succeededTaskWrites = callLog.filter(
    c =>
      c.ok !== false &&
      c.server !== 'gbrain' &&
      c.server !== 'files' &&
      (c.kind === 'write' || SEND_MESSAGE_TOOL_RE.test(c.tool) || DESTRUCTIVE_WRITE_TOOL_RE.test(c.tool)),
  );
  const nonToleratedCalls: ServiceCallLogEntry[] = [];
  const isDestructiveStatus = (args?: Record<string, unknown>): boolean => {
    const st = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : '';
    return st === 'cancelled' || st === 'canceled' || st === 'deleted' || st === 'void' || st === 'voided';
  };
  for (const entry of succeededTaskWrites) {
    if (isToleratedWriteCall(entry, tolerated)) continue;
    if (entry.operation === 'remove' || DESTRUCTIVE_WRITE_TOOL_RE.test(entry.tool) || isDestructiveStatus(entry.args)) {
      unexpectedCallWrites.push('cancelled/destructive write call ' + entry.server + '/' + entry.tool);
    } else {
      nonToleratedCalls.push(entry);
    }
  }
  const matchedRequiredEntries = mutatedEntries.filter(e => e.matched);
  if (nonToleratedCalls.length > 0) {
    // Allow multiple non-destructive writes that refine the same matched gold record (e.g. create_booking
    // followed by update_booking, or two update_calendar_event calls), while still rejecting any write call
    // targeting a stray/unrequired collection or recordId.
    for (const c of nonToleratedCalls) {
      const hasCompatibleRequired = matchedRequiredEntries.some(entry => {
        if (c.collection !== undefined && c.collection !== entry.collection) return false;
        if (c.recordId !== undefined && explicitRecordId(entry.record) !== c.recordId) return false;
        return true;
      });
      if (!hasCompatibleRequired) {
        unexpectedCallWrites.push(
          'unreconciled write call ' + c.server + '/' + c.tool +
          (c.collection ? ' (' + c.collection + (c.recordId ? '#' + c.recordId : '') + ')' : ''),
        );
      }
    }
  }
  const allUnexpected = [
    ...unexpectedWrites.map(w => w.kind + ' in ' + w.collection),
    ...unexpectedCallWrites,
  ];
  const extraWritesPass = allUnexpected.length === 0;
  const extraWritesDetail = extraWritesPass
    ? 'no unexpected service writes'
    : 'unexpected write(s): ' + allUnexpected.join(', ');
  checks.push({ id: 'no_unexpected_writes', pass: extraWritesPass, detail: extraWritesDetail });
  if (!extraWritesPass) failureReasons.push(extraWritesDetail);

  // 4. Optional cross-arm tool isolation check.
  const isolation = checkCrossArmIsolation(input.arm, callLog);
  if (isolation) {
    checks.push(isolation);
    if (!isolation.pass) failureReasons.push(isolation.detail);
  }

  const checksPassed = checks.filter(c => c.pass).length;
  const checksTotal = checks.length;
  const pass = checksPassed === checksTotal && failureReasons.length === 0;
  const partialCredit = goldEndState.requiredChanges.length > 0
    ? requiredPassed / goldEndState.requiredChanges.length
    : pass ? 1 : 0;

  return {
    taskId: input.task.id,
    pass,
    checksPassed,
    checksTotal,
    partialCredit,
    checks,
    nearMissViolations,
    failureReasons,
    stateDiff,
  };
}

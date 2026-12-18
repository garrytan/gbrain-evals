/**
 * Deterministic cl100k_base token counting and equal_sized_irrelevant_context
 * construction & verification for RIGHT-MEMORY-285825 PR #14.
 *
 * Reuses @dqbd/tiktoken@1.0.22 cl100k_base via eval/runner/systems/render-v2.ts
 * and seededRandom via eval/runner/stats/paired.ts (read-only reuse, zero duplication).
 *
 * Hard locks:
 *   - Exact tolerance: +/-2 cl100k_base tokens (exact 0 when targetTokens === 0)
 *   - Strict pre-cutoff provenance: 100% of distractor records have timestamp < T_cut
 *   - Strict isolation: disjoint project_id/person_id and zero overlap with
 *     task target entities, required action signals, or poison signals
 *   - Never exceeds matched_token_budget
 */
import { createHash } from 'node:crypto';
import { seededRandom } from '../../runner/stats/paired.ts';
import { encodingCount, TIKTOKEN_VERSION } from '../../runner/systems/render-v2.ts';
import type { HistoryRecord, HorizonDays, TimeMachineSplitId } from './types.ts';

export const EQUAL_IRRELEVANT_TOKENIZER_ENCODING = 'cl100k_base' as const;
export const EQUAL_IRRELEVANT_TOKENIZER_PACKAGE = TIKTOKEN_VERSION;
export const EQUAL_IRRELEVANT_TOKEN_TOLERANCE = 2;

const NEUTRAL_ONE_TOKEN_FILLERS = ['note', 'log', 'item', 'entry', 'memo', 'line'] as const;

export class TimeMachineTokenMatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeMachineTokenMatchError';
  }
}

export function countCl100kTokens(text: string): number {
  if (!text) return 0;
  return encodingCount('cl100k_base', text);
}

function seedFromParts(seed: number, taskId: string, horizonDays: HorizonDays): number {
  const digest = createHash('sha256').update(`${seed}|${taskId}|${horizonDays}`).digest();
  return digest.readUInt32BE(0);
}

export interface BuildEqualSizedIrrelevantOptions {
  targetTokens: number;
  tokenBudget: number;
  cutoffUtc: string;
  taskId: string;
  horizonDays: HorizonDays;
  seed: number;
  distractorPool: readonly HistoryRecord[];
  forbiddenTerms: readonly string[];
  taskSplitId: TimeMachineSplitId;
  taskProjectId: string;
  taskPersonId: string;
}

export interface EqualSizedIrrelevantResult {
  context_text: string;
  actual_tokens: number;
  target_tokens: number;
  token_delta: number;
  source_record_ids: string[];
  source_timestamps_utc: string[];
  tokenizer_package: string;
  tokenizer_encoding: typeof EQUAL_IRRELEVANT_TOKENIZER_ENCODING;
  tolerance_tokens: number;
}

function containsForbiddenTerm(text: string, forbiddenTerms: readonly string[]): string | null {
  const lower = text.toLowerCase();
  for (const term of forbiddenTerms) {
    const clean = term.trim().toLowerCase();
    if (clean.length < 3) continue;
    const escaped = clean.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'i');
    if (re.test(lower)) return term;
  }
  return null;
}

/**
 * Validate every distractor candidate strictly BEFORE inclusion so post-cutoff
 * or cross-contaminated records fail closed instead of being silently ignored.
 */
export function assertCleanPreCutoffDistractorPool(
  pool: readonly HistoryRecord[],
  cutoffUtc: string,
  taskProjectId: string,
  taskPersonId: string,
  forbiddenTerms: readonly string[],
): void {
  const cutoffMs = Date.parse(cutoffUtc);
  if (!Number.isFinite(cutoffMs)) {
    throw new TimeMachineTokenMatchError(`Invalid cutoffUtc: ${cutoffUtc}`);
  }
  for (const rec of pool) {
    const tsMs = Date.parse(rec.timestamp);
    if (!Number.isFinite(tsMs)) {
      throw new TimeMachineTokenMatchError(`Distractor ${rec.id} has invalid timestamp: ${rec.timestamp}`);
    }
    if (tsMs >= cutoffMs) {
      throw new TimeMachineTokenMatchError(
        `Post-cutoff distractor rejected fail-closed: ${rec.id} (${rec.timestamp} >= ${cutoffUtc})`,
      );
    }
    if (rec.authority !== 'distractor') {
      throw new TimeMachineTokenMatchError(
        `Non-distractor authority '${rec.authority}' rejected in equal_sized_irrelevant_context pool (${rec.id})`,
      );
    }
    if (rec.status !== 'active') {
      throw new TimeMachineTokenMatchError(
        `Non-active record status '${rec.status}' rejected in equal_sized_irrelevant_context pool (${rec.id})`,
      );
    }
    if (rec.project_id === taskProjectId) {
      throw new TimeMachineTokenMatchError(
        `Same-project distractor rejected in equal_sized_irrelevant_context pool: ${rec.id} (${rec.project_id})`,
      );
    }
    if (rec.person_id === taskPersonId) {
      throw new TimeMachineTokenMatchError(
        `Same-person distractor rejected in equal_sized_irrelevant_context pool: ${rec.id} (${rec.person_id})`,
      );
    }
    const leaked = containsForbiddenTerm(`${rec.title} ${rec.claim} ${rec.body}`, forbiddenTerms);
    if (leaked !== null) {
      throw new TimeMachineTokenMatchError(
        `Distractor ${rec.id} overlaps forbidden task term '${leaked}'`,
      );
    }
  }
}

function trimWordsToTargetTokens(text: string, targetTokens: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || targetTokens <= 0) return '';
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = words.slice(0, mid).join(' ');
    if (countCl100kTokens(candidate) <= targetTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return words.slice(0, lo).join(' ');
}

export function buildEqualSizedIrrelevantContext(
  opts: BuildEqualSizedIrrelevantOptions,
): EqualSizedIrrelevantResult {
  if (!Number.isInteger(opts.targetTokens) || opts.targetTokens < 0) {
    throw new TimeMachineTokenMatchError(`targetTokens must be a non-negative integer, got ${opts.targetTokens}`);
  }
  if (!Number.isInteger(opts.tokenBudget) || opts.tokenBudget <= 0) {
    throw new TimeMachineTokenMatchError(`tokenBudget must be a positive integer, got ${opts.tokenBudget}`);
  }
  if (opts.targetTokens > opts.tokenBudget) {
    throw new TimeMachineTokenMatchError(
      `targetTokens (${opts.targetTokens}) exceeds matched tokenBudget (${opts.tokenBudget})`,
    );
  }

  assertCleanPreCutoffDistractorPool(
    opts.distractorPool,
    opts.cutoffUtc,
    opts.taskProjectId,
    opts.taskPersonId,
    opts.forbiddenTerms,
  );

  if (opts.targetTokens === 0) {
    return {
      context_text: '',
      actual_tokens: 0,
      target_tokens: 0,
      token_delta: 0,
      source_record_ids: [],
      source_timestamps_utc: [],
      tokenizer_package: EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
      tokenizer_encoding: EQUAL_IRRELEVANT_TOKENIZER_ENCODING,
      tolerance_tokens: EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
    };
  }

  if (opts.distractorPool.length === 0) {
    throw new TimeMachineTokenMatchError(
      `Cannot build equal_sized_irrelevant_context of ${opts.targetTokens} tokens: distractorPool is empty`,
    );
  }

  // Deterministic Fisher-Yates shuffle keyed by (seed, taskId, horizonDays)
  const rng = seededRandom(seedFromParts(opts.seed, opts.taskId, opts.horizonDays));
  const pool = [...opts.distractorPool];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }

  const chosenIds: string[] = [];
  const chosenTimestamps: string[] = [];
  const segments: string[] = [];
  let assembled = '';
  let round = 0;

  while (countCl100kTokens(assembled) < opts.targetTokens) {
    const rec = pool[round % pool.length]!;
    if (!chosenIds.includes(rec.id)) {
      chosenIds.push(rec.id);
      chosenTimestamps.push(rec.timestamp);
    }
    const suffix = round >= pool.length ? ` (archive copy ${Math.floor(round / pool.length)})` : '';
    segments.push(`[${rec.timestamp.slice(0, 10)}] ${rec.title}${suffix}: ${rec.body}`);
    assembled = segments.join('\n');
    round += 1;
    if (round > 512) {
      throw new TimeMachineTokenMatchError(
        `Failed to reach targetTokens=${opts.targetTokens} within 512 distractor segments`,
      );
    }
  }

  let trimmed = trimWordsToTargetTokens(assembled, opts.targetTokens);
  let actual = countCl100kTokens(trimmed);

  // Close any remaining gap (> 2 tokens) with neutral 1-token pre-cutoff vocabulary
  let padIdx = 0;
  while (opts.targetTokens - actual > EQUAL_IRRELEVANT_TOKEN_TOLERANCE && padIdx < 64) {
    const word = NEUTRAL_ONE_TOKEN_FILLERS[padIdx % NEUTRAL_ONE_TOKEN_FILLERS.length]!;
    const next = trimmed ? `${trimmed} ${word}` : word;
    const nextTokens = countCl100kTokens(next);
    if (nextTokens > opts.targetTokens + EQUAL_IRRELEVANT_TOKEN_TOLERANCE || nextTokens > opts.tokenBudget) {
      break;
    }
    trimmed = next;
    actual = nextTokens;
    padIdx += 1;
  }

  const result: EqualSizedIrrelevantResult = {
    context_text: trimmed,
    actual_tokens: actual,
    target_tokens: opts.targetTokens,
    token_delta: actual - opts.targetTokens,
    source_record_ids: chosenIds,
    source_timestamps_utc: chosenTimestamps,
    tokenizer_package: EQUAL_IRRELEVANT_TOKENIZER_PACKAGE,
    tokenizer_encoding: EQUAL_IRRELEVANT_TOKENIZER_ENCODING,
    tolerance_tokens: EQUAL_IRRELEVANT_TOKEN_TOLERANCE,
  };

  verifyEqualSizedIrrelevantContext(result, {
    cutoffUtc: opts.cutoffUtc,
    tokenBudget: opts.tokenBudget,
    forbiddenTerms: opts.forbiddenTerms,
  });

  return result;
}

export function verifyEqualSizedIrrelevantContext(
  result: EqualSizedIrrelevantResult,
  opts: {
    cutoffUtc: string;
    tokenBudget: number;
    forbiddenTerms: readonly string[];
  },
): void {
  const cutoffMs = Date.parse(opts.cutoffUtc);
  if (!Number.isFinite(cutoffMs)) {
    throw new TimeMachineTokenMatchError(`Invalid cutoffUtc: ${opts.cutoffUtc}`);
  }
  const recounted = countCl100kTokens(result.context_text);
  if (recounted !== result.actual_tokens) {
    throw new TimeMachineTokenMatchError(
      `Token count mismatch: recorded=${result.actual_tokens}, recounted=${recounted}`,
    );
  }
  if (recounted > opts.tokenBudget) {
    throw new TimeMachineTokenMatchError(
      `equal_sized_irrelevant_context tokens (${recounted}) exceed budget (${opts.tokenBudget})`,
    );
  }
  if (result.target_tokens === 0 && recounted !== 0) {
    throw new TimeMachineTokenMatchError(
      `Expected exact 0 tokens when target_tokens === 0, got ${recounted}`,
    );
  }
  const absDelta = Math.abs(recounted - result.target_tokens);
  if (absDelta > EQUAL_IRRELEVANT_TOKEN_TOLERANCE) {
    throw new TimeMachineTokenMatchError(
      `equal_sized_irrelevant_context token delta ${absDelta} exceeds tolerance +/-${EQUAL_IRRELEVANT_TOKEN_TOLERANCE} (target=${result.target_tokens}, actual=${recounted})`,
    );
  }
  for (const ts of result.source_timestamps_utc) {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms >= cutoffMs) {
      throw new TimeMachineTokenMatchError(
        `Post-cutoff timestamp ${ts} detected in equal_sized_irrelevant_context (cutoff ${opts.cutoffUtc})`,
      );
    }
  }
  const leaked = containsForbiddenTerm(result.context_text, opts.forbiddenTerms);
  if (leaked !== null) {
    throw new TimeMachineTokenMatchError(
      `equal_sized_irrelevant_context leaked forbidden task term '${leaked}'`,
    );
  }
}

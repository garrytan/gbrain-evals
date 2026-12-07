/**
 * Near-Duplicate IDF-Veto Rare-Word & Paraphrase Accuracy Benchmark (sb2-02 / GST-5459 / GST-5488).
 *
 * Evaluates all 4 deterministic near-duplicate veto arms from the approved sb2-02 autoplan
 * across gbrain's live cosine thresholds (0.85 same-page shadow, 0.92 capture near-duplicate,
 * 0.95 explicit/consolidate) and unconditional rule-level predicates on both
 * `voyage-4@1024` and `text-embedding-3-large@1536`:
 *
 *   - Arm 1 (baseline): pinned gbrain `claimsDiverge` (imported directly from node_modules/gbrain)
 *   - Arm 2 (narrow_technical): Arm 1 + signed-number fix + position-anchored comparison operators
 *     + narrow technical identifiers (paths, code extensions, technical hyphens, versions,
 *     camelCase, case-sensitive UPPER_CASE acronyms) + aligned paired slot labels
 *   - Arm 3 (step1_full): Arm 2 + mid-sentence proper-noun guard with subject-aware Title-Case
 *     exemption (sb2-02 Step 1 full rule)
 *   - Arm 4 (step2_corpus_idf): Arm 3 + saturating Fellegi-Sunter corpus-DF check swept over
 *     `maxDf in {1, 2, 3, 5}` over a 600-fact synthetic background corpus
 *
 * Reports 95% Wilson score CIs for distinct-pair preservation (overall, Step-1-targeted,
 * Step-2-gap, and per stratum), paraphrase false-veto rate, and common-word negative controls
 * (reported separately as the honest deterministic ceiling), and gates:
 *   1. Step 1 default-on bar: >= 90% distinct preservation AND <= 5% paraphrase false-veto
 *   2. Step 2 build trigger: >= 5% residual distinct misses eliminated by Arm 4 while staying
 *      <= 5% paraphrase false-veto
 *
 * Zero LLM calls, zero Particle calls, zero reranker calls, zero Ubicloud VMs.
 *
 * Usage:
 *   Keyless deterministic dry-run (CI / offline verification, zero network/keys):
 *     bun eval/runner/idf-veto-dedup.ts --keyless [--output <dir>]
 *
 *   Live paid embedding calibration (requires granted paid window + open SQLite budget ledger run):
 *     bun eval/runner/idf-veto-dedup.ts --output <dir> \
 *       --paid-window <unit> --window-cap-usd <n> \
 *       --budget-ledger <path> --budget-run-id <id>
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  EXPLICIT_DUPLICATE_THRESHOLD,
  NEAR_DUPLICATE_THRESHOLD,
  SAME_PAGE_REWORDING_THRESHOLD,
  claimsDiverge as gbrainClaimsDiverge,
} from '../../node_modules/gbrain/src/core/facts/capture-dedup.ts';
import { SUPERSESSION_CALIBRATIONS } from '../../node_modules/gbrain/src/core/facts/supersession-threshold.ts';
import {
  COMMITTED_DATASET_SHA256,
  DEFAULT_DATASET_PATH,
  DISTINCT_STRATA,
  IdfVetoDatasetValidationError,
  PARAPHRASE_STRATA,
  STEP1_TARGETED_STRATA,
  STEP2_GAP_STRATA,
  extractUniqueClaimTexts,
  loadIdfVetoDataset,
  type BackgroundFact,
  type DistinctStratum,
  type IdfVetoDataset,
  type IdfVetoPair,
  type PairClass,
  type PairStratum,
  type ParaphraseStratum,
} from '../benchmarks/idf-veto-dedup/loader.ts';
import {
  BudgetExceededError,
  budgetOptionsFrom,
  paidProvider,
  paidRequestGuardActive,
  receiptCost,
  startPaidRun,
} from './budget-ledger.ts';
import { percentile } from './metrics.ts';
import {
  PaidArmRefusal,
  WindowRefusal,
  ledgerCaps,
  requireRs1Window,
} from './paid-arm.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  productIdentity,
  writeReceipt,
  writeScrubbedJson,
  type Receipt,
} from './receipt.ts';

// ─── Constants, Thresholds & Model Roster ────────────────────────────

export type EmbeddingModelId = 'voyage-4@1024' | 'text-embedding-3-large@1536';

export interface EmbeddingModelSpec {
  id: EmbeddingModelId;
  provider: 'voyage' | 'openai';
  model: 'voyage-4' | 'text-embedding-3-large';
  dimensions: 1024 | 1536;
  envKey: 'VOYAGE_API_KEY' | 'OPENAI_API_KEY';
  defaultBaseUrl: string;
}

export const EMBEDDING_MODEL_SPECS: Readonly<Record<EmbeddingModelId, EmbeddingModelSpec>> = {
  'voyage-4@1024': {
    id: 'voyage-4@1024',
    provider: 'voyage',
    model: 'voyage-4',
    dimensions: 1024,
    envKey: 'VOYAGE_API_KEY',
    defaultBaseUrl: 'https://api.voyageai.com/v1',
  },
  'text-embedding-3-large@1536': {
    id: 'text-embedding-3-large@1536',
    provider: 'openai',
    model: 'text-embedding-3-large',
    dimensions: 1536,
    envKey: 'OPENAI_API_KEY',
    defaultBaseUrl: 'https://api.openai.com/v1',
  },
};

export const DEFAULT_EMBEDDING_MODELS: readonly EmbeddingModelId[] = [
  'voyage-4@1024',
  'text-embedding-3-large@1536',
];

export const MAX_DF_SWEEP = [1, 2, 3, 5] as const;
export type MaxDfValue = (typeof MAX_DF_SWEEP)[number];

export const DEFAULT_MIN_CORPUS_N = 50;

export const STEP1_MIN_DISTINCT_PRESERVATION = 0.90;
export const STEP1_MAX_PARAPHRASE_FALSE_VETO = 0.05;
export const STEP2_MIN_RESIDUAL_RECOVERY = 0.05;
export const STEP2_MAX_PARAPHRASE_FALSE_VETO = 0.05;

export const LIVE_GBRAIN_THRESHOLDS = Object.freeze({
  same_page_shadow: SAME_PAGE_REWORDING_THRESHOLD,
  capture_near_duplicate: NEAR_DUPLICATE_THRESHOLD,
  consolidate_untyped: EXPLICIT_DUPLICATE_THRESHOLD,
});

export type ThresholdKey = 'same_page_shadow' | 'capture_near_duplicate' | 'consolidate_untyped';

export const THRESHOLD_KEYS: readonly ThresholdKey[] = [
  'same_page_shadow',
  'capture_near_duplicate',
  'consolidate_untyped',
];

export const ARM_IDS = [
  'arm1_baseline',
  'arm2_narrow_technical',
  'arm3_step1_full',
  'arm4_corpus_df_1',
  'arm4_corpus_df_2',
  'arm4_corpus_df_3',
  'arm4_corpus_df_5',
] as const;

export type ArmId = (typeof ARM_IDS)[number];

export const DEFAULT_OUTPUT_DIR = resolve('eval/reports/idf-veto-dedup');
export const DEFAULT_KEYLESS_OUTPUT_DIR = resolve('eval/reports/idf-veto-dedup-ci');

const REPORT_SCHEMA_VERSION = 'idf-veto-dedup-report/v1' as const;
const HANDOFF_SCHEMA_VERSION = 'gbrain-sb2-02-idf-veto-eval/v1' as const;
const EMBED_CHECKPOINT_SCHEMA_VERSION = 'idf-veto-dedup-embeddings-checkpoint/v1' as const;

// ─── Safety & Governance Helpers ─────────────────────────────────────

export function isGovernanceRefusalError(err: unknown): err is BudgetExceededError | WindowRefusal | PaidArmRefusal {
  return err instanceof BudgetExceededError || err instanceof WindowRefusal || err instanceof PaidArmRefusal;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/** Enumerated safe provider diagnostic error codes (allowlist only, never echoes arbitrary bodies). */
const ALLOWED_HTTP_ERROR_CODES: ReadonlySet<string> = new Set([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'rate_limit_exceeded',
  'insufficient_quota',
  'server_error',
  'service_unavailable',
  'overloaded_error',
  'timeout',
  'context_length_exceeded',
  'model_not_found',
  'bad_request',
  'unauthorized',
  'forbidden',
  'too_many_requests',
  'internal_server_error',
]);

export function sanitizeDiagnosticCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return ALLOWED_HTTP_ERROR_CODES.has(norm) ? norm : null;
}

export async function summarizeHttpErrorSafely(resp: Response): Promise<string> {
  const status = `HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText.slice(0, 40)}` : ''}`;
  try {
    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('json')) {
      return `${status} (response body redacted)`;
    }
    const text = await resp.text();
    const parsed = JSON.parse(text) as { error?: { type?: unknown; code?: unknown } | string; code?: unknown };
    const code =
      typeof parsed?.error === 'object' && parsed.error !== null
        ? (sanitizeDiagnosticCode(parsed.error.code) ?? sanitizeDiagnosticCode(parsed.error.type))
        : sanitizeDiagnosticCode(parsed?.code);
    return code ? `${status} (${code}; body redacted)` : `${status} (body redacted)`;
  } catch {
    return `${status} (body redacted)`;
  }
}

export function assertSecureProviderBaseUrl(
  rawUrl: string,
  label: string,
): { url: URL; origin: string; isLoopback: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(`${label} must use https:// for remote hosts (got protocol ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed userinfo credentials`);
  }
  return { url: parsed, origin: parsed.origin, isLoopback: loopback };
}

function checkOriginBlocker(origin: string | undefined, expectedProvider: 'voyage' | 'openai', label: string): string | null {
  if (!origin) return `missing_origin_${label}`;
  try {
    const parsed = new URL(origin);
    if (isLoopbackHostname(parsed.hostname)) return `loopback_origin_${label}`;
    if (paidProvider(parsed.hostname) !== expectedProvider) return `unmetered_origin_${label}`;
    return null;
  } catch {
    return `invalid_origin_${label}`;
  }
}

// ─── Arm 1..4 Deterministic Veto Predicates (sb2-02 §4.1) ────────────

export type VetoReason =
  | 'none'
  | 'baseline_claims_diverge'
  | 'signed_number'
  | 'comparison_operator'
  | 'technical_identifier'
  | 'aligned_slot_label'
  | 'mid_sentence_proper_noun'
  | 'corpus_idf_rare_token';

export interface VetoDecision {
  diverges: boolean;
  reason: VetoReason;
  detail: string | null;
}

export interface VetoToken {
  raw: string;
  lower: string;
  index: number;
  afterSentenceEnd: boolean;
}

const OUTER_LEADING_WRAP = /^[(\[{"'‘“«]+/;
const OUTER_TRAILING_WRAP = /[.,;:!?()\]}"'’”»]+$/;
const SENTENCE_END_PUNCT = /[.!?:;—][)"'’”»\]]*$/;

/** Case-preserving tokenization for Tier A structural and proper-noun veto checks (sb2-02 §4.1 item 2). */
export function tokenizeForVeto(text: string): VetoToken[] {
  const parts = text.normalize('NFKC').trim().split(/\s+/u).filter(Boolean);
  const out: VetoToken[] = [];
  let prevEndedSentence = true;
  for (let i = 0; i < parts.length; i++) {
    const piece = parts[i]!;
    const stripped = piece.replace(OUTER_LEADING_WRAP, '').replace(OUTER_TRAILING_WRAP, '');
    if (stripped.length > 0) {
      out.push({
        raw: stripped,
        lower: stripped.toLowerCase(),
        index: out.length,
        afterSentenceEnd: prevEndedSentence,
      });
    }
    prevEndedSentence = SENTENCE_END_PUNCT.test(piece);
  }
  return out;
}

// Signed-number guard regex from sb2-02 §4.1 item 1
const SIGNED_NUMBER_TOKENS = /(?:(?<![\p{L}\p{N}])[+-])?[$€£¥]?\d[\d,.:/-]*\s?(?:k|m|bn|b|%|percent)?\b/gu;

function extractSignedNumbers(text: string): string[] {
  const t = text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'");
  return (t.match(SIGNED_NUMBER_TOKENS) ?? [])
    .map(s => s.replace(/\s+/g, '').replace(/[.,]+$/, ''))
    .sort();
}

export function signedNumberDiverges(a: string, b: string): boolean {
  const numsA = extractSignedNumbers(a);
  const numsB = extractSignedNumbers(b);
  if (numsA.length !== numsB.length) return true;
  for (let i = 0; i < numsA.length; i++) {
    if (numsA[i] !== numsB[i]) return true;
  }
  return false;
}

// Position-anchored comparison & equality operator extractor (spaced and tight, ignoring arrows -> / =>)
const COMPARISON_OP_RE =
  /([a-z0-9_.-]+)\s*(===|!==|<=|>=|==|!=|<|(?<![=-])>)\s*([+-]?[a-z0-9_.-]+)/gu;

function cleanOperand(raw: string): string {
  return raw.replace(/^[.,;:]+|[.,;:]+$/g, '');
}

export function extractOperatorTriples(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase();
  const triples = new Set<string>();
  for (const match of norm.matchAll(COMPARISON_OP_RE)) {
    const left = cleanOperand(match[1] ?? '');
    const op = match[2] ?? '';
    const right = cleanOperand(match[3] ?? '');
    if (left.length > 0 && right.length > 0) {
      triples.add(`${left}|${op}|${right}`);
    }
  }
  return [...triples].sort();
}

export function operatorTriplesDiverge(a: string, b: string): string | null {
  const tA = extractOperatorTriples(a);
  const tB = extractOperatorTriples(b);
  const setA = new Set(tA);
  const setB = new Set(tB);
  for (const item of tA) {
    if (!setB.has(item)) return item;
  }
  for (const item of tB) {
    if (!setA.has(item)) return item;
  }
  return null;
}

const SLASH_PROSE_EXCLUSIONS = new Set(['and/or', 'either/or', 'w/', 'n/a']);
const SLASH_DATE_RE = /^\d{1,4}\/\d{1,2}(?:\/\d{1,4})?$/;
const TECH_HYPHEN_SEGMENT_RE = /(?:^|-)(?:api|plugin|cli|sdk|svc|db|worker|proxy|mcp|core)(?:-|$)/i;
const CODE_EXTENSION_RE = /\.(?:ts|js|rs|py|go|sql|json|yaml|toml|md|conf)$/i;
const CAMEL_CASE_RE = /[a-z][A-Z]/;
const UPPER_ACRONYM_RE = /^[A-Z]{2,}[0-9]*$/;
const EXCLUDED_UPPER_ACRONYMS = new Set(['OK', 'AM', 'PM']);

export function isUpperAcronymToken(raw: string): boolean {
  return UPPER_ACRONYM_RE.test(raw) && !EXCLUDED_UPPER_ACRONYMS.has(raw);
}

/** Narrow technical identifier test per sb2-02 §4.1 item 3. */
export function isNarrowTechnicalToken(raw: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();

  // 1. Path / namespace / symbol markers (excluding English slash-prose & slash-dates)
  if (/[/\\_+#@]|::/.test(raw)) {
    if (SLASH_PROSE_EXCLUSIONS.has(lower)) return false;
    if (SLASH_DATE_RE.test(raw)) return false;
    return true;
  }

  // 2. Technical hyphenated tokens (excluding plain English 1-hyphen prose compounds)
  if (/^[^\s-]+(?:-[^\s-]+)+$/.test(raw)) {
    if (/\d/.test(raw)) return true;
    const hyphenCount = (raw.match(/-/g) ?? []).length;
    if (hyphenCount >= 2) return true;
    if (TECH_HYPHEN_SEGMENT_RE.test(raw)) return true;
    return false;
  }

  // 3. Dotted code / version tokens
  if (/^[^\s.]+(?:\.[^\s.]+)+$/.test(raw)) {
    if (/\d/.test(raw)) return true;
    if (CODE_EXTENSION_RE.test(raw)) return true;
    return false;
  }

  // 4. Internal camelCase
  if (CAMEL_CASE_RE.test(raw)) return true;

  // 5. Case-sensitive UPPER_CASE acronyms (excluding OK, AM, PM)
  if (isUpperAcronymToken(raw)) return true;

  return false;
}

function collectSymmetricDiffTokens(tokensA: readonly VetoToken[], tokensB: readonly VetoToken[]): {
  onlyInA: VetoToken[];
  onlyInB: VetoToken[];
} {
  const lowerA = new Set(tokensA.map(t => t.lower));
  const lowerB = new Set(tokensB.map(t => t.lower));
  const rawA = new Set(tokensA.map(t => t.raw));
  const rawB = new Set(tokensB.map(t => t.raw));

  const isMatched = (tok: VetoToken, partnerLower: Set<string>, partnerRaw: Set<string>): boolean => {
    if (isUpperAcronymToken(tok.raw)) {
      return partnerRaw.has(tok.raw);
    }
    return partnerLower.has(tok.lower);
  };

  return {
    onlyInA: tokensA.filter(t => !isMatched(t, lowerB, rawB)),
    onlyInB: tokensB.filter(t => !isMatched(t, lowerA, rawA)),
  };
}

const SLOT_LABEL_RE = /^(?:[A-Z]|II|III|IV|VI|VII|VIII|IX)$/;
const SLOT_ANCHOR_RE = /^[\p{L}\p{N}_-]+$/u;

function collectAlignedSlots(tokens: readonly VetoToken[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (let i = 1; i < tokens.length; i++) {
    const prev = tokens[i - 1]!;
    const curr = tokens[i]!;
    if (curr.afterSentenceEnd) continue;
    if (!SLOT_LABEL_RE.test(curr.raw)) continue;
    if (!SLOT_ANCHOR_RE.test(prev.lower)) continue;
    let set = map.get(prev.lower);
    if (!set) {
      set = new Set<string>();
      map.set(prev.lower, set);
    }
    set.add(curr.raw);
  }
  return map;
}

export function alignedSlotDiverges(tokensA: readonly VetoToken[], tokensB: readonly VetoToken[]): string | null {
  const slotsA = collectAlignedSlots(tokensA);
  const slotsB = collectAlignedSlots(tokensB);
  for (const [anchor, setA] of slotsA) {
    const setB = slotsB.get(anchor);
    if (!setB) continue;
    if (setA.size !== setB.size || [...setA].some(v => !setB.has(v))) {
      return `${anchor}:{${[...setA].sort().join(',')}}!={${[...setB].sort().join(',')}}`;
    }
  }
  return null;
}

const DAY_OR_MONTH_WORDS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'sat', 'sun',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

const TITLE_CASE_MINOR_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'in', 'nor', 'of', 'off', 'on', 'or', 'out', 'per', 'so', 'the', 'to', 'up', 'via', 'yet',
]);

const ALPHA_WORD_RE = /^\p{L}+$/u;
const STARTS_UPPER_RE = /^\p{Lu}/u;
const MID_SENTENCE_PROPER_NOUN_RE = /^\p{Lu}\p{Ll}+$/u;

/**
 * Subject-aware Title-Case guard (sb2-02 §4.1 item 3):
 * Classifies a sentence as Title Case only when >= 3 alpha words exist, >= 2 words of >= 4 letters
 * exist, every word of >= 4 letters is capitalized, and every lowercase word is a short Title-Case
 * minor word (never a lowercase verb like "lives", "prefers", or "is").
 * Thus "Alice Example lives in Lisbon" (3/5 caps), "Alice Example prefers Stripe" (3/4 caps), and
 * "Alice Example is at Goldman Sachs" are NOT Title Case, while "The Office Moved To Lisbon" and
 * "The Migration of Data to Postgres" ARE Title Case.
 */
export function isTitleCaseSentence(tokens: readonly VetoToken[]): boolean {
  const alphaWords = tokens.map(t => t.raw).filter(w => ALPHA_WORD_RE.test(w));
  if (alphaWords.length < 3) return false;
  const longWords = alphaWords.filter(w => w.length >= 4);
  if (longWords.length < 2) return false;
  for (const w of longWords) {
    if (!STARTS_UPPER_RE.test(w)) return false;
  }
  for (const w of alphaWords) {
    if (!STARTS_UPPER_RE.test(w) && !TITLE_CASE_MINOR_WORDS.has(w.toLowerCase())) {
      return false;
    }
  }
  return true;
}

export function isMidSentenceProperNounToken(tok: VetoToken): boolean {
  if (tok.afterSentenceEnd) return false;
  if (!MID_SENTENCE_PROPER_NOUN_RE.test(tok.raw)) return false;
  if (DAY_OR_MONTH_WORDS.has(tok.lower)) return false;
  return true;
}

/** Arm 1: exact pinned gbrain baseline `claimsDiverge`. */
export function arm1BaselineDiverges(a: string, b: string): VetoDecision {
  if (gbrainClaimsDiverge(a, b)) {
    return { diverges: true, reason: 'baseline_claims_diverge', detail: null };
  }
  return { diverges: false, reason: 'none', detail: null };
}

/** Arm 2: Arm 1 + signed numbers + position-anchored operators + narrow technical identifiers + aligned slots. */
export function arm2NarrowTechnicalDiverges(a: string, b: string): VetoDecision {
  const base = arm1BaselineDiverges(a, b);
  if (base.diverges) return base;

  if (signedNumberDiverges(a, b)) {
    return { diverges: true, reason: 'signed_number', detail: null };
  }

  const opDiff = operatorTriplesDiverge(a, b);
  if (opDiff) {
    return { diverges: true, reason: 'comparison_operator', detail: opDiff };
  }

  const tokensA = tokenizeForVeto(a);
  const tokensB = tokenizeForVeto(b);
  const { onlyInA, onlyInB } = collectSymmetricDiffTokens(tokensA, tokensB);

  for (const tok of [...onlyInA, ...onlyInB]) {
    if (isNarrowTechnicalToken(tok.raw)) {
      return { diverges: true, reason: 'technical_identifier', detail: tok.raw };
    }
  }

  const slotDiff = alignedSlotDiverges(tokensA, tokensB);
  if (slotDiff) {
    return { diverges: true, reason: 'aligned_slot_label', detail: slotDiff };
  }

  return { diverges: false, reason: 'none', detail: null };
}

/** Arm 3: Arm 2 + mid-sentence proper-noun guard with subject-aware Title-Case exemption (= Step 1 full rule). */
export function arm3Step1FullDiverges(a: string, b: string): VetoDecision {
  const tech = arm2NarrowTechnicalDiverges(a, b);
  if (tech.diverges) return tech;

  const tokensA = tokenizeForVeto(a);
  const tokensB = tokenizeForVeto(b);
  const { onlyInA, onlyInB } = collectSymmetricDiffTokens(tokensA, tokensB);

  if (!isTitleCaseSentence(tokensA)) {
    for (const tok of onlyInA) {
      if (isMidSentenceProperNounToken(tok)) {
        return { diverges: true, reason: 'mid_sentence_proper_noun', detail: tok.raw };
      }
    }
  }
  if (!isTitleCaseSentence(tokensB)) {
    for (const tok of onlyInB) {
      if (isMidSentenceProperNounToken(tok)) {
        return { diverges: true, reason: 'mid_sentence_proper_noun', detail: tok.raw };
      }
    }
  }

  return { diverges: false, reason: 'none', detail: null };
}

// ─── Tier B: Saturating Fellegi-Sunter Corpus-IDF Predicate (Arm 4) ──

/** Closed-class English function-word stopwords exempt from corpus-IDF veto (~80 words, sb2-02 §4.1 item 4). */
export const IDF_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'for', 'yet', 'so',
  'in', 'on', 'at', 'to', 'from', 'by', 'with', 'of', 'off', 'into',
  'onto', 'out', 'over', 'under', 'up', 'down', 'about', 'above', 'after', 'before',
  'during', 'through', 'between', 'across', 'behind', 'near', 'prior', 'within', 'without', 'against',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did',
  'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'i', 'me', 'my', 'we', 'us', 'our', 'you', 'your',
  'he', 'him', 'his', 'she', 'her', 'it', 'its', 'they', 'them', 'their',
  'this', 'that', 'these', 'those', 'all', 'any', 'both', 'each', 'every', 'some',
  'no', 'not', 'only', 'also', 'very', 'just', 'now', 'then', 'when', 'where', 'while', 'as', 'if', 'than',
]);

export function tokenizeForIdf(text: string): Set<string> {
  const norm = text.normalize('NFKC').toLowerCase();
  const tokens = norm.match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (const tok of tokens) {
    if (tok.length < 2) continue;
    if (IDF_STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

export interface BackgroundDfIndex {
  docCount: number;
  dfMap: ReadonlyMap<string, number>;
}

/** Build exact per-fact document-frequency index over a background fact corpus. */
export function buildBackgroundDfIndex(facts: readonly BackgroundFact[]): BackgroundDfIndex {
  const dfMap = new Map<string, number>();
  for (const entry of facts) {
    const unique = tokenizeForIdf(entry.fact);
    for (const tok of unique) {
      dfMap.set(tok, (dfMap.get(tok) ?? 0) + 1);
    }
  }
  return { docCount: facts.length, dfMap };
}

/** Fellegi-Sunter smoothed IDF formula from sb2-02 §4.1 item 4. */
export function fellegiSunterIdf(df: number, corpusN: number): number {
  return Math.log(1 + corpusN / (df + 0.5));
}

export interface IdfVetoOptions {
  maxDf: number;
  minCorpusN?: number;
  /** Saturate DF lookups at maxDf + 1 (sb2-02 §4.2 exact privacy-preserving optimization). */
  saturate?: boolean;
}

/**
 * Pure Fellegi-Sunter corpus-IDF predicate (sb2-02 §4.1 item 4 & §4.2 item 1).
 * Evaluates tokens in the symmetric difference of `a` and `b`: fires iff corpusN >= minCorpusN
 * and any non-stopword differing token has `idf(cappedDf, corpusN) > idf(maxDf + 1, corpusN)`.
 */
export function idfVetoFires(
  a: string,
  b: string,
  corpusN: number,
  dfLookup: (token: string) => number,
  opts: IdfVetoOptions,
): VetoDecision {
  const minCorpusN = opts.minCorpusN ?? DEFAULT_MIN_CORPUS_N;
  if (corpusN < minCorpusN) {
    return { diverges: false, reason: 'none', detail: null };
  }
  const tokensA = tokenizeForIdf(a);
  const tokensB = tokenizeForIdf(b);
  const symDiff: string[] = [];
  for (const tok of tokensA) {
    if (!tokensB.has(tok)) symDiff.push(tok);
  }
  for (const tok of tokensB) {
    if (!tokensA.has(tok)) symDiff.push(tok);
  }
  symDiff.sort();

  const cap = opts.maxDf + 1;
  const thetaIdf = fellegiSunterIdf(cap, corpusN);
  const saturate = opts.saturate ?? true;

  for (const tok of symDiff) {
    const rawDf = Math.max(0, Math.floor(dfLookup(tok)));
    const effectiveDf = saturate ? Math.min(rawDf, cap) : rawDf;
    const score = fellegiSunterIdf(effectiveDf, corpusN);
    if (score > thetaIdf) {
      return {
        diverges: true,
        reason: 'corpus_idf_rare_token',
        detail: `${tok}(df=${effectiveDf})`,
      };
    }
  }
  return { diverges: false, reason: 'none', detail: null };
}

/**
 * Arm 4: Arm 3 + saturating Fellegi-Sunter corpus-DF check.
 * Models live write-time semantics where existing `claim_a` is already stored in the brain
 * alongside the background corpus (`corpusN = bg.docCount + 1`, `df(tok) = bgDf(tok) + (inA ? 1 : 0)`),
 * saturated at `cap = maxDf + 1`.
 */
export function arm4CorpusIdfDiverges(
  a: string,
  b: string,
  bgIndex: BackgroundDfIndex,
  maxDf: MaxDfValue,
  minCorpusN = DEFAULT_MIN_CORPUS_N,
): VetoDecision {
  const step1 = arm3Step1FullDiverges(a, b);
  if (step1.diverges) return step1;

  const tokensA = tokenizeForIdf(a);
  const corpusN = bgIndex.docCount + 1;
  const cap = maxDf + 1;
  return idfVetoFires(
    a,
    b,
    corpusN,
    tok => Math.min((bgIndex.dfMap.get(tok) ?? 0) + (tokensA.has(tok) ? 1 : 0), cap),
    { maxDf, minCorpusN, saturate: true },
  );
}

export function evaluateAllArmsOnPair(
  a: string,
  b: string,
  bgIndex: BackgroundDfIndex,
): Record<ArmId, VetoDecision> {
  return {
    arm1_baseline: arm1BaselineDiverges(a, b),
    arm2_narrow_technical: arm2NarrowTechnicalDiverges(a, b),
    arm3_step1_full: arm3Step1FullDiverges(a, b),
    arm4_corpus_df_1: arm4CorpusIdfDiverges(a, b, bgIndex, 1),
    arm4_corpus_df_2: arm4CorpusIdfDiverges(a, b, bgIndex, 2),
    arm4_corpus_df_3: arm4CorpusIdfDiverges(a, b, bgIndex, 3),
    arm4_corpus_df_5: arm4CorpusIdfDiverges(a, b, bgIndex, 5),
  };
}

// ─── Math & Statistical Helpers ──────────────────────────────────────

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(`cosineSimilarity dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface WilsonRate {
  count: number;
  total: number;
  rate: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

/** Wilson 95% score confidence interval for a binomial proportion (null bounds when total <= 0). */
export function wilsonInterval(
  successes: number,
  total: number,
  z = 1.959963984540054,
): [number | null, number | null] {
  if (total <= 0) return [null, null];
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return [round6(Math.max(0, center - margin)), round6(Math.min(1, center + margin))];
}

export function computeWilsonRate(count: number, total: number): WilsonRate {
  if (total <= 0) {
    return { count, total, rate: null, ci_low: null, ci_high: null };
  }
  const [ci_low, ci_high] = wilsonInterval(count, total);
  return {
    count,
    total,
    rate: round6(count / total),
    ci_low,
    ci_high,
  };
}

export interface CosineDistribution {
  n: number;
  min: number;
  p5: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  max: number;
  mean: number;
  std: number;
}

export function summarizeCosineDistribution(values: readonly number[]): CosineDistribution {
  if (values.length === 0) {
    return { n: 0, min: 0, p5: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, p95: 0, max: 0, mean: 0, std: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / sorted.length;
  return {
    n: sorted.length,
    min: round6(sorted[0]!),
    p5: round6(percentile(sorted, 5)),
    p10: round6(percentile(sorted, 10)),
    p25: round6(percentile(sorted, 25)),
    p50: round6(percentile(sorted, 50)),
    p75: round6(percentile(sorted, 75)),
    p90: round6(percentile(sorted, 90)),
    p95: round6(percentile(sorted, 95)),
    max: round6(sorted[sorted.length - 1]!),
    mean: round6(mean),
    std: round6(Math.sqrt(variance)),
  };
}

// ─── Embedder Interface, Keyless Deterministic Embedder & Live Clients ─

export interface Embedder {
  readonly spec: EmbeddingModelSpec;
  readonly mode: 'keyless' | 'live';
  embed(texts: readonly string[]): Promise<number[][]>;
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic offline feature-hashed embedder for keyless CI verification (zero network/keys). */
export function createKeylessEmbedder(spec: EmbeddingModelSpec): Embedder {
  const dim = spec.dimensions;
  const seedOffset = spec.provider === 'voyage' ? 17 : 53;
  const sharedContextWeight = spec.provider === 'voyage' ? 1.35 : 1.05;

  const embedOne = (text: string): number[] => {
    const vec = new Float64Array(dim);
    const tokens = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const h1 = fnv1a32(`u:${seedOffset}:${tok}`);
      const sign1 = (h1 & 1) === 0 ? 1 : -1;
      vec[h1 % dim] += sign1 * sharedContextWeight;
      if (i + 1 < tokens.length) {
        const bg = `${tok}_${tokens[i + 1]!}`;
        const h2 = fnv1a32(`b:${seedOffset}:${bg}`);
        const sign2 = (h2 & 1) === 0 ? 1 : -1;
        vec[h2 % dim] += sign2 * 0.45;
      }
    }
    // Add a light domain-shared base component so minimal pairs land near 0.86-0.96 in keyless mode.
    const baseBucket = fnv1a32(`len:${seedOffset}:${Math.floor(tokens.length / 4)}`) % dim;
    vec[baseBucket] += spec.provider === 'voyage' ? 2.6 : 1.9;
    let normSq = 0;
    for (let i = 0; i < dim; i++) normSq += vec[i]! * vec[i]!;
    const norm = Math.sqrt(normSq) || 1;
    const out = new Array<number>(dim);
    for (let i = 0; i < dim; i++) out[i] = vec[i]! / norm;
    return out;
  };

  return {
    spec,
    mode: 'keyless',
    async embed(texts: readonly string[]): Promise<number[][]> {
      return texts.map(embedOne);
    },
  };
}

/** Live HTTP embedder for voyage-4@1024 and text-embedding-3-large@1536 with call-time paid guard check. */
export function createLiveEmbedder(
  spec: EmbeddingModelSpec,
  options: {
    env?: Record<string, string | undefined>;
    baseUrl?: string;
    batchSize?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    allowUnmeteredLoopbackTest?: boolean;
  } = {},
): Embedder {
  const env = options.env ?? process.env;
  const apiKey = env[spec.envKey]?.trim();
  if (!apiKey) {
    throw new Error(`${spec.id} live embedding requires ${spec.envKey} to be set`);
  }
  const baseUrlEnv = spec.provider === 'voyage' ? env.VOYAGE_BASE_URL : env.OPENAI_BASE_URL;
  const rawBaseUrl = options.baseUrl ?? baseUrlEnv ?? spec.defaultBaseUrl;
  const checked = assertSecureProviderBaseUrl(rawBaseUrl, `${spec.id} embedding base URL`);
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const batchSize = options.batchSize ?? 64;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const customFetch = options.fetchImpl;

  if (customFetch && !checked.isLoopback) {
    throw new PaidArmRefusal(
      `${spec.id} remote embedding refused: custom fetchImpl is restricted to loopback test endpoints so remote calls always route through the budget-ledger paid request guard`,
    );
  }
  if (checked.isLoopback && !customFetch && !options.allowUnmeteredLoopbackTest) {
    throw new PaidArmRefusal(
      `${spec.id} loopback embedding refused: budget-ledger does not meter loopback forwarding proxies; pass fetchImpl or --allow-loopback-test only for offline local test servers`,
    );
  }

  return {
    spec,
    mode: 'live',
    async embed(texts: readonly string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (let offset = 0; offset < texts.length; offset += batchSize) {
        const batch = texts.slice(offset, offset + batchSize);
        const payload: Record<string, unknown> =
          spec.provider === 'voyage'
            ? { model: spec.model, input: batch, output_dimension: spec.dimensions, input_type: 'document' }
            : { model: spec.model, input: batch, dimensions: spec.dimensions };

        // Defense-in-depth (GST-5433 #1): every live call routed through globalThis.fetch — including
        // loopback forwarding proxies — must have budget-ledger's paid request guard active; only an
        // explicitly injected loopback test transport (fetchImpl) is exempt.
        const useCustomLoopbackTransport = checked.isLoopback && Boolean(customFetch);
        if (!useCustomLoopbackTransport && !paidRequestGuardActive()) {
          throw new PaidArmRefusal(
            `${spec.id} live embedding refused: budget-ledger paid request guard is not active on globalThis.fetch`,
          );
        }

        const fetchFn = useCustomLoopbackTransport ? customFetch! : globalThis.fetch;
        const resp = await fetchFn(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) {
          const safeMeta = await summarizeHttpErrorSafely(resp);
          throw new Error(`${spec.id} embeddings ${safeMeta}`);
        }
        const json = (await resp.json()) as {
          model?: unknown;
          data?: Array<{ index?: unknown; embedding?: unknown }>;
        };
        if (typeof json.model === 'string' && json.model.trim().length > 0) {
          const returnedModel = json.model.trim();
          const prefixed = `${spec.provider}:${spec.model}`;
          if (returnedModel !== spec.model && returnedModel !== prefixed) {
            throw new Error(
              `${spec.id} embeddings returned unexpected model "${returnedModel}" (expected "${spec.model}")`,
            );
          }
        }
        const dataItems = json.data;
        if (!Array.isArray(dataItems) || dataItems.length !== batch.length) {
          throw new Error(
            `${spec.id} embeddings returned ${Array.isArray(dataItems) ? dataItems.length : 'non-array'} vectors for batch of ${batch.length}`,
          );
        }
        const ordered = new Array<number[] | undefined>(batch.length);
        for (let i = 0; i < dataItems.length; i++) {
          const item = dataItems[i]!;
          if (!item || typeof item !== 'object' || typeof item.index !== 'number' || !Number.isInteger(item.index)) {
            throw new Error(`${spec.id} embeddings returned non-integer or missing index ${JSON.stringify(item?.index)}`);
          }
          const idx = item.index;
          if (idx < 0 || idx >= batch.length || ordered[idx] !== undefined) {
            throw new Error(`${spec.id} embeddings returned invalid or duplicate index ${String(item.index)}`);
          }
          if (!Array.isArray(item.embedding) || item.embedding.length !== spec.dimensions) {
            throw new Error(
              `${spec.id} embeddings vector at index ${idx} has length ${Array.isArray(item.embedding) ? item.embedding.length : 'non-array'} (expected ${spec.dimensions})`,
            );
          }
          const vec = item.embedding as number[];
          let normSq = 0;
          for (let j = 0; j < vec.length; j++) {
            const val = vec[j];
            if (typeof val !== 'number' || !Number.isFinite(val)) {
              throw new Error(`${spec.id} embeddings vector at index ${idx}[${j}] is non-finite`);
            }
            normSq += val * val;
          }
          if (normSq === 0) {
            throw new Error(`${spec.id} embeddings vector at index ${idx} is an all-zero vector`);
          }
          ordered[idx] = vec;
        }
        for (let i = 0; i < batch.length; i++) {
          if (ordered[i] === undefined) {
            throw new Error(`${spec.id} embeddings missing vector for index ${i}`);
          }
          out.push(ordered[i]!);
        }
      }
      return out;
    },
  };
}

// ─── Atomic Per-Model Embedding Checkpoints ──────────────────────────

interface EmbeddingsCheckpoint {
  schema_version: typeof EMBED_CHECKPOINT_SCHEMA_VERSION;
  mode: 'keyless' | 'paid';
  dataset_sha256: string;
  model_id: EmbeddingModelId;
  dimensions: number;
  embedder_mode: 'keyless' | 'live';
  benchmark_version: string;
  gbrain_pin: string;
  source_run_ids: string[];
  provider_origin?: string;
  provenance_blockers?: string[];
  texts: string[];
  vectors: number[][];
}

export function checkpointModelSlug(modelId: EmbeddingModelId): string {
  return modelId.replace(/[^a-z0-9._-]+/gi, '_');
}

function writeAtomicCheckpoint(dir: string, filename: string, payload: unknown): void {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, filename);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(payload) + '\n', 'utf8');
  renameSync(tmp, target);
}

export function validateResumeCheckpointsDir(dir: string): void {
  if (!existsSync(dir)) {
    throw new Error(`--resume-checkpoints directory does not exist: ${dir}`);
  }
  if (!statSync(dir).isDirectory()) {
    throw new Error(`--resume-checkpoints path is not a directory: ${dir}`);
  }
  const files = readdirSync(dir).sort().filter(f => f.endsWith('.embeddings.json'));
  if (files.length === 0) {
    throw new Error(`--resume-checkpoints directory contains no *.embeddings.json checkpoint files: ${dir}`);
  }
}

function loadEmbeddingsCheckpoint(params: {
  dir: string;
  mode: 'keyless' | 'paid';
  datasetSha256: string;
  spec: EmbeddingModelSpec;
  embedderMode: 'keyless' | 'live';
  benchmarkVersion: string;
  gbrainPin: string;
  expectedTexts: readonly string[];
}): EmbeddingsCheckpoint | null {
  const path = join(params.dir, `${checkpointModelSlug(params.spec.id)}.embeddings.json`);
  if (!existsSync(path)) return null;
  let parsed: Partial<EmbeddingsCheckpoint>;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<EmbeddingsCheckpoint>;
  } catch (err) {
    throw new Error(
      `Corrupt embedding checkpoint at ${path} (refusing silent paid re-embed): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const mismatches: string[] = [];
  if (parsed.schema_version !== EMBED_CHECKPOINT_SCHEMA_VERSION) mismatches.push('schema_version');
  if (parsed.mode !== params.mode) mismatches.push('mode');
  if (parsed.dataset_sha256 !== params.datasetSha256) mismatches.push('dataset_sha256');
  if (parsed.model_id !== params.spec.id) mismatches.push('model_id');
  if (parsed.dimensions !== params.spec.dimensions) mismatches.push('dimensions');
  if (parsed.embedder_mode !== params.embedderMode) mismatches.push('embedder_mode');
  if (parsed.benchmark_version !== params.benchmarkVersion) mismatches.push('benchmark_version');
  if (parsed.gbrain_pin !== params.gbrainPin) mismatches.push('gbrain_pin');
  if (!Array.isArray(parsed.texts) || parsed.texts.length !== params.expectedTexts.length) mismatches.push('texts_length');
  if (!Array.isArray(parsed.vectors) || parsed.vectors.length !== params.expectedTexts.length) mismatches.push('vectors_length');
  if (mismatches.length > 0) {
    throw new Error(
      `Incompatible embedding checkpoint at ${path} (mismatches: ${mismatches.join(', ')}; refusing silent paid re-embed)`,
    );
  }
  for (let i = 0; i < params.expectedTexts.length; i++) {
    if (parsed.texts![i] !== params.expectedTexts[i]) {
      throw new Error(`Incompatible embedding checkpoint at ${path}: text mismatch at index ${i}`);
    }
    const vec = parsed.vectors![i];
    if (!Array.isArray(vec) || vec.length !== params.spec.dimensions) {
      throw new Error(`Corrupt embedding checkpoint at ${path}: invalid vector dimensions at index ${i}`);
    }
    let normSq = 0;
    for (let j = 0; j < vec.length; j++) {
      const val = vec[j];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new Error(`Corrupt embedding checkpoint at ${path}: non-finite value at [${i}][${j}]`);
      }
      normSq += val * val;
    }
    if (normSq === 0) {
      throw new Error(`Corrupt embedding checkpoint at ${path}: zero-norm vector at index ${i}`);
    }
  }
  return parsed as EmbeddingsCheckpoint;
}

// ─── Report Types & Evaluation Engine ────────────────────────────────

export interface PairEvaluationRow {
  id: string;
  class: PairClass;
  stratum: PairStratum;
  entity: string;
  domain: string;
  cosine: number;
  arms: Record<ArmId, { diverges: boolean; reason: VetoReason; detail: string | null }>;
}

export interface ArmThresholdMetrics {
  arm_id: ArmId;
  /** End-to-end distinct preservation across all 120 distinct pairs: P(cosine < T OR veto). */
  distinct_preservation: WilsonRate;
  /** Distinct preservation on the 94 Step-1-targeted pairs: P(cosine < T OR veto). */
  distinct_step1_targeted_preservation: WilsonRate;
  /** Distinct preservation on the 26 Step-2-gap pairs (lowercase rare + sentence-initial): P(cosine < T OR veto). */
  distinct_step2_gap_preservation: WilsonRate;
  /** Conditional collision rescue rate among distinct pairs colliding at cosine >= T: P(veto | cosine >= T). */
  distinct_collision_rescue: WilsonRate;
  /** Per-stratum end-to-end distinct preservation across all 8 distinct strata. */
  distinct_by_stratum: Record<DistinctStratum, WilsonRate>;
  /** Per-stratum conditional collision rescue among pairs with cosine >= T. */
  distinct_collision_rescue_by_stratum: Record<DistinctStratum, WilsonRate>;
  /** End-to-end paraphrase false-veto rate across all 110 true paraphrases: P(cosine >= T AND veto). */
  paraphrase_false_veto: WilsonRate;
  /** Conditional paraphrase false-veto rate among colliding true paraphrases: P(veto | cosine >= T). */
  paraphrase_collision_false_veto: WilsonRate;
  /** Per-stratum end-to-end paraphrase false-veto rate across all 5 paraphrase strata. */
  paraphrase_by_stratum: Record<ParaphraseStratum, WilsonRate>;
  /** Separate honest deterministic ceiling: preservation on the 20 common-word negative controls. */
  negative_control_preservation: WilsonRate;
  /** Conditional rescue on colliding common-word negative controls (cosine >= T). */
  negative_control_collision_rescue: WilsonRate;
}

export interface Step2SweepGate {
  max_df: MaxDfValue;
  arm_id: ArmId;
  step1_residual_miss_rate: number;
  /** Absolute percentage-point preservation lift over all distinct pairs: arm4 - arm3 (sb2-02 §6 >= 0.05 bar). */
  arm4_incremental_recovery: number;
  /** Fraction of Step 1 residual distinct misses eliminated by Arm 4 (null when Step 1 has zero misses). */
  arm4_residual_miss_fraction_recovered: number | null;
  arm4_step2_gap_recovery: number;
  arm4_paraphrase_false_veto: number;
  arm4_paraphrase_collision_false_veto: number | null;
  meets_recovery_bar: boolean;
  meets_false_veto_bar: boolean;
  triggered: boolean;
}

export interface ThresholdGateSummary {
  threshold_name: ThresholdKey | 'unconditional';
  threshold: number | null;
  distinct_colliding_count: number;
  distinct_step1_targeted_colliding_count: number;
  distinct_step2_gap_colliding_count: number;
  paraphrase_colliding_count: number;
  negative_control_colliding_count: number;
  arms: Record<ArmId, ArmThresholdMetrics>;
  step1_gate: {
    distinct_preservation: number;
    distinct_step1_targeted_preservation: number;
    distinct_collision_rescue: number | null;
    paraphrase_false_veto: number;
    paraphrase_collision_false_veto: number | null;
    meets_distinct_bar_overall: boolean;
    meets_distinct_bar_step1_targeted: boolean;
    meets_paraphrase_bar: boolean;
    /** null when paraphrase_colliding_count === 0 (unestimable; never silently treated as passing). */
    meets_paraphrase_collision_bar: boolean | null;
    passes_default_on_overall: boolean;
    passes_default_on_step1_targeted: boolean;
  };
  step2_gate: {
    sweep: Step2SweepGate[];
    any_max_df_triggered: boolean;
    best_triggered_max_df: MaxDfValue | null;
  };
}

export interface ModelEvaluationReport {
  model_id: EmbeddingModelId;
  provider: 'voyage' | 'openai';
  model: string;
  dimensions: number;
  gbrain_calibrated_supersession_threshold: number | null;
  cosine_distributions: {
    distinct_all: CosineDistribution;
    distinct_step1_targeted: CosineDistribution;
    distinct_step2_gap: CosineDistribution;
    true_paraphrase_all: CosineDistribution;
    negative_control_all: CosineDistribution;
    by_stratum: Record<PairStratum, CosineDistribution>;
  };
  thresholds: Record<ThresholdKey, ThresholdGateSummary>;
  unconditional: ThresholdGateSummary;
  pairs: PairEvaluationRow[];
}

export interface BenchmarkRunReport {
  schema_version: typeof REPORT_SCHEMA_VERSION;
  benchmark_version: string;
  mode: 'keyless' | 'paid';
  publishable: boolean;
  publishable_blockers: string[];
  gbrain_version: string;
  gbrain_pin: string;
  dataset_sha256: string;
  dataset_counts: IdfVetoDataset['counts'];
  live_gbrain_thresholds: typeof LIVE_GBRAIN_THRESHOLDS;
  gbrain_supersession_calibrations: Record<string, number | null>;
  background_corpus_stats: {
    doc_count: number;
    unique_non_stopword_tokens: number;
    sample_high_df_tokens: Record<string, number>;
  };
  unconditional_rule_summary: ThresholdGateSummary;
  models: Record<string, ModelEvaluationReport>;
  overall_verdict: {
    models_evaluated: string[];
    has_full_model_roster: boolean;
    step1_paraphrase_false_veto_unconditional: number;
    step1_passes_paraphrase_bar_all_models: boolean;
    step1_failing_collision_cells: string[];
    step1_unestimable_collision_cells: string[];
    step1_passes_distinct_bar_overall_at_095: Record<string, boolean>;
    step1_passes_distinct_bar_overall_at_092: Record<string, boolean>;
    step1_passes_distinct_bar_overall_at_085: Record<string, boolean>;
    step1_passes_distinct_bar_step1_targeted_unconditional: boolean;
    step2_triggered_any_model_at_085: boolean;
    step2_triggered_any_model_at_092: boolean;
    step2_triggered_any_model_at_095: boolean;
    step2_triggered_unconditional: boolean;
    step2_recommended_action: 'skip_step2' | 'build_step2' | 'narrow_step2_before_build' | 'incomplete_evidence';
    step1_recommended_action: 'ship_default_on' | 'narrow_or_shadow' | 'incomplete_evidence';
    rationale: string;
  };
}

const STEP1_TARGETED_SET = new Set<string>(STEP1_TARGETED_STRATA);
const STEP2_GAP_SET = new Set<string>(STEP2_GAP_STRATA);

export function evaluateThresholdSlice(
  rows: readonly PairEvaluationRow[],
  thresholdKey: ThresholdKey | 'unconditional',
  threshold: number | null,
): ThresholdGateSummary {
  const collides = (r: PairEvaluationRow): boolean => threshold === null || r.cosine >= threshold;

  const distinctRows = rows.filter(r => r.class === 'distinct');
  const step1TargetedRows = distinctRows.filter(r => STEP1_TARGETED_SET.has(r.stratum));
  const step2GapRows = distinctRows.filter(r => STEP2_GAP_SET.has(r.stratum));
  const paraphraseRows = rows.filter(r => r.class === 'true_paraphrase');
  const controlRows = rows.filter(r => r.class === 'negative_control');

  const distinctColliding = distinctRows.filter(collides);
  const step1TargetedColliding = step1TargetedRows.filter(collides);
  const step2GapColliding = step2GapRows.filter(collides);
  const paraphraseColliding = paraphraseRows.filter(collides);
  const controlColliding = controlRows.filter(collides);

  const arms = {} as Record<ArmId, ArmThresholdMetrics>;

  for (const armId of ARM_IDS) {
    const preserved = (r: PairEvaluationRow): boolean => !collides(r) || r.arms[armId].diverges;
    const falseVetoed = (r: PairEvaluationRow): boolean => collides(r) && r.arms[armId].diverges;

    const distinctByStratum = {} as Record<DistinctStratum, WilsonRate>;
    const distinctCollisionRescueByStratum = {} as Record<DistinctStratum, WilsonRate>;
    for (const s of DISTINCT_STRATA) {
      const sRows = distinctRows.filter(r => r.stratum === s);
      const sColl = sRows.filter(collides);
      distinctByStratum[s] = computeWilsonRate(sRows.filter(preserved).length, sRows.length);
      distinctCollisionRescueByStratum[s] = computeWilsonRate(
        sColl.filter(r => r.arms[armId].diverges).length,
        sColl.length,
      );
    }

    const paraphraseByStratum = {} as Record<ParaphraseStratum, WilsonRate>;
    for (const s of PARAPHRASE_STRATA) {
      const sRows = paraphraseRows.filter(r => r.stratum === s);
      paraphraseByStratum[s] = computeWilsonRate(sRows.filter(falseVetoed).length, sRows.length);
    }

    arms[armId] = {
      arm_id: armId,
      distinct_preservation: computeWilsonRate(distinctRows.filter(preserved).length, distinctRows.length),
      distinct_step1_targeted_preservation: computeWilsonRate(
        step1TargetedRows.filter(preserved).length,
        step1TargetedRows.length,
      ),
      distinct_step2_gap_preservation: computeWilsonRate(
        step2GapRows.filter(preserved).length,
        step2GapRows.length,
      ),
      distinct_collision_rescue: computeWilsonRate(
        distinctColliding.filter(r => r.arms[armId].diverges).length,
        distinctColliding.length,
      ),
      distinct_by_stratum: distinctByStratum,
      distinct_collision_rescue_by_stratum: distinctCollisionRescueByStratum,
      paraphrase_false_veto: computeWilsonRate(paraphraseRows.filter(falseVetoed).length, paraphraseRows.length),
      paraphrase_collision_false_veto: computeWilsonRate(
        paraphraseColliding.filter(r => r.arms[armId].diverges).length,
        paraphraseColliding.length,
      ),
      paraphrase_by_stratum: paraphraseByStratum,
      negative_control_preservation: computeWilsonRate(controlRows.filter(preserved).length, controlRows.length),
      negative_control_collision_rescue: computeWilsonRate(
        controlColliding.filter(r => r.arms[armId].diverges).length,
        controlColliding.length,
      ),
    };
  }

  const arm3 = arms.arm3_step1_full;
  const arm3DistinctRate = arm3.distinct_preservation.rate ?? 0;
  const arm3TargetedRate = arm3.distinct_step1_targeted_preservation.rate ?? 0;
  const arm3GapRate = arm3.distinct_step2_gap_preservation.rate ?? 0;
  const arm3ParaRate = arm3.paraphrase_false_veto.rate ?? 0;
  const arm3ParaCollRate = arm3.paraphrase_collision_false_veto.rate;

  const meetsDistinctOverall = arm3DistinctRate >= STEP1_MIN_DISTINCT_PRESERVATION;
  const meetsDistinctTargeted = arm3TargetedRate >= STEP1_MIN_DISTINCT_PRESERVATION;
  const meetsParaBar = arm3ParaRate <= STEP1_MAX_PARAPHRASE_FALSE_VETO;
  const meetsParaCollBar: boolean | null =
    arm3ParaCollRate === null ? null : arm3ParaCollRate <= STEP1_MAX_PARAPHRASE_FALSE_VETO;

  const step1MissCount = arm3.distinct_preservation.total - arm3.distinct_preservation.count;

  const sweep: Step2SweepGate[] = MAX_DF_SWEEP.map(maxDf => {
    const armId = `arm4_corpus_df_${maxDf}` as ArmId;
    const arm4 = arms[armId];
    const arm4DistinctRate = arm4.distinct_preservation.rate ?? 0;
    const arm4GapRate = arm4.distinct_step2_gap_preservation.rate ?? 0;
    const arm4ParaRate = arm4.paraphrase_false_veto.rate ?? 0;
    const arm4ParaCollRate = arm4.paraphrase_collision_false_veto.rate;

    const residualMiss = round6(1 - arm3DistinctRate);
    const incRecovery = round6(arm4DistinctRate - arm3DistinctRate);
    const recoveredCount = arm4.distinct_preservation.count - arm3.distinct_preservation.count;
    const residualMissFraction = step1MissCount > 0 ? round6(recoveredCount / step1MissCount) : null;
    const gapRecovery = round6(arm4GapRate - arm3GapRate);
    const meetsRecovery = incRecovery >= STEP2_MIN_RESIDUAL_RECOVERY;
    const meetsFalseVeto =
      arm4ParaRate <= STEP2_MAX_PARAPHRASE_FALSE_VETO &&
      arm4ParaCollRate !== null &&
      arm4ParaCollRate <= STEP2_MAX_PARAPHRASE_FALSE_VETO;
    return {
      max_df: maxDf,
      arm_id: armId,
      step1_residual_miss_rate: residualMiss,
      arm4_incremental_recovery: incRecovery,
      arm4_residual_miss_fraction_recovered: residualMissFraction,
      arm4_step2_gap_recovery: gapRecovery,
      arm4_paraphrase_false_veto: arm4ParaRate,
      arm4_paraphrase_collision_false_veto: arm4ParaCollRate,
      meets_recovery_bar: meetsRecovery,
      meets_false_veto_bar: meetsFalseVeto,
      triggered: meetsRecovery && meetsFalseVeto,
    };
  });

  const triggeredEntries = sweep.filter(s => s.triggered);
  const bestTriggered =
    triggeredEntries.length > 0
      ? triggeredEntries.sort(
          (a, b) =>
            b.arm4_incremental_recovery - a.arm4_incremental_recovery ||
            a.arm4_paraphrase_false_veto - b.arm4_paraphrase_false_veto ||
            a.max_df - b.max_df,
        )[0]!.max_df
      : null;

  return {
    threshold_name: thresholdKey,
    threshold,
    distinct_colliding_count: distinctColliding.length,
    distinct_step1_targeted_colliding_count: step1TargetedColliding.length,
    distinct_step2_gap_colliding_count: step2GapColliding.length,
    paraphrase_colliding_count: paraphraseColliding.length,
    negative_control_colliding_count: controlColliding.length,
    arms,
    step1_gate: {
      distinct_preservation: arm3DistinctRate,
      distinct_step1_targeted_preservation: arm3TargetedRate,
      distinct_collision_rescue: arm3.distinct_collision_rescue.rate,
      paraphrase_false_veto: arm3ParaRate,
      paraphrase_collision_false_veto: arm3ParaCollRate,
      meets_distinct_bar_overall: meetsDistinctOverall,
      meets_distinct_bar_step1_targeted: meetsDistinctTargeted,
      meets_paraphrase_bar: meetsParaBar,
      meets_paraphrase_collision_bar: meetsParaCollBar,
      passes_default_on_overall: meetsDistinctOverall && meetsParaBar && meetsParaCollBar === true,
      passes_default_on_step1_targeted: meetsDistinctTargeted && meetsParaBar && meetsParaCollBar === true,
    },
    step2_gate: {
      sweep,
      any_max_df_triggered: bestTriggered !== null,
      best_triggered_max_df: bestTriggered,
    },
  };
}

export function deriveOverallVerdict(
  unconditional: ThresholdGateSummary,
  models: Readonly<Record<string, ModelEvaluationReport>>,
): BenchmarkRunReport['overall_verdict'] {
  const modelIds = Object.keys(models).sort();
  const hasFullModelRoster = DEFAULT_EMBEDDING_MODELS.every(id => Object.hasOwn(models, id));
  const step1ParaUncond = unconditional.step1_gate.paraphrase_false_veto;

  const failingCollisionCells: string[] = [];
  const unestimableCollisionCells: string[] = [];
  for (const id of modelIds) {
    for (const tk of THRESHOLD_KEYS) {
      const slice = models[id]!.thresholds[tk];
      const g = slice.step1_gate;
      if (g.meets_paraphrase_collision_bar === null) {
        unestimableCollisionCells.push(`${id}@${slice.threshold?.toFixed(2)}(0/0)`);
      } else if (!g.meets_paraphrase_bar || g.meets_paraphrase_collision_bar === false) {
        const coll = slice.arms.arm3_step1_full.paraphrase_collision_false_veto;
        const pct = g.paraphrase_collision_false_veto !== null ? (g.paraphrase_collision_false_veto * 100).toFixed(1) : 'n/a';
        failingCollisionCells.push(`${id}@${slice.threshold?.toFixed(2)}(${coll.count}/${coll.total}=${pct}%)`);
      }
    }
  }
  const passesParaAll =
    hasFullModelRoster &&
    step1ParaUncond <= STEP1_MAX_PARAPHRASE_FALSE_VETO &&
    failingCollisionCells.length === 0 &&
    unestimableCollisionCells.length === 0;

  const passesAt095: Record<string, boolean> = {};
  const passesAt092: Record<string, boolean> = {};
  const passesAt085: Record<string, boolean> = {};
  for (const id of modelIds) {
    passesAt095[id] = models[id]!.thresholds.consolidate_untyped.step1_gate.meets_distinct_bar_overall;
    passesAt092[id] = models[id]!.thresholds.capture_near_duplicate.step1_gate.meets_distinct_bar_overall;
    passesAt085[id] = models[id]!.thresholds.same_page_shadow.step1_gate.meets_distinct_bar_overall;
  }

  const passesTargetedUncond = unconditional.step1_gate.meets_distinct_bar_step1_targeted;
  const step2At085 = modelIds.some(id => models[id]!.thresholds.same_page_shadow.step2_gate.any_max_df_triggered);
  const step2At092 = modelIds.some(id => models[id]!.thresholds.capture_near_duplicate.step2_gate.any_max_df_triggered);
  const step2At095 = modelIds.some(id => models[id]!.thresholds.consolidate_untyped.step2_gate.any_max_df_triggered);
  const step2Uncond = unconditional.step2_gate.any_max_df_triggered;

  const anyArm4RecoveryUncond = unconditional.step2_gate.sweep.some(s => s.meets_recovery_bar);
  const anyArm4RecoveryLive = modelIds.some(id =>
    THRESHOLD_KEYS.some(tk => models[id]!.thresholds[tk].step2_gate.sweep.some(s => s.meets_recovery_bar)),
  );
  const step2TriggeredLive = step2At085 || step2At092 || step2At095;

  const failingMaxDfs = MAX_DF_SWEEP.filter(maxDf => {
    const uncondEntry = unconditional.step2_gate.sweep.find(s => s.max_df === maxDf);
    const liveAnyFails = modelIds.some(id =>
      THRESHOLD_KEYS.some(tk => {
        const entry = models[id]!.thresholds[tk].step2_gate.sweep.find(s => s.max_df === maxDf);
        return entry ? !entry.meets_false_veto_bar : false;
      }),
    );
    return (uncondEntry ? !uncondEntry.meets_false_veto_bar : false) || liveAnyFails;
  });

  const step1Action: 'ship_default_on' | 'narrow_or_shadow' | 'incomplete_evidence' = !hasFullModelRoster
    ? 'incomplete_evidence'
    : passesParaAll && passesTargetedUncond
      ? 'ship_default_on'
      : 'narrow_or_shadow';

  let step2Action: 'skip_step2' | 'build_step2' | 'narrow_step2_before_build' | 'incomplete_evidence';
  if (!hasFullModelRoster) {
    step2Action = 'incomplete_evidence';
  } else if (step2TriggeredLive || step2Uncond) {
    step2Action = 'build_step2';
  } else if (anyArm4RecoveryLive || anyArm4RecoveryUncond) {
    step2Action = 'narrow_step2_before_build';
  } else {
    step2Action = 'skip_step2';
  }

  const missingModels = DEFAULT_EMBEDDING_MODELS.filter(id => !Object.hasOwn(models, id));
  const rationaleParts: string[] = [];
  if (!hasFullModelRoster) {
    rationaleParts.push(
      `Partial run (${modelIds.join(', ')}; missing ${missingModels.join(', ')}): cannot issue a cross-model shipping decision without the full calibration pair.`,
    );
  } else if (step1Action === 'ship_default_on') {
    rationaleParts.push(
      `Step 1 (Arm 3) holds unconditional paraphrase false-veto at ${(step1ParaUncond * 100).toFixed(1)}% (<= 5.0%), clears <= 5.0% colliding paraphrase false-veto across every evaluated embedder (${modelIds.join(', ')}) and live threshold, and preserves ${(unconditional.step1_gate.distinct_step1_targeted_preservation * 100).toFixed(1)}% of Step-1-targeted distinct pairs (${(unconditional.step1_gate.distinct_preservation * 100).toFixed(1)}% overall including Step-2-gap strata).`,
    );
  } else {
    const reasons: string[] = [];
    if (step1ParaUncond > STEP1_MAX_PARAPHRASE_FALSE_VETO) {
      reasons.push(`unconditional paraphrase false-veto ${(step1ParaUncond * 100).toFixed(1)}% > 5.0%`);
    }
    if (!passesTargetedUncond) {
      reasons.push(
        `Step-1-targeted preservation ${(unconditional.step1_gate.distinct_step1_targeted_preservation * 100).toFixed(1)}% < 90.0%`,
      );
    }
    if (failingCollisionCells.length > 0) {
      reasons.push(`colliding paraphrase false-veto > 5.0% at ${failingCollisionCells.join(', ')}`);
    }
    if (unestimableCollisionCells.length > 0) {
      reasons.push(`unestimable colliding paraphrase slices at ${unestimableCollisionCells.join(', ')}`);
    }
    rationaleParts.push(
      `Step 1 (Arm 3) holds unconditional paraphrase false-veto at ${(step1ParaUncond * 100).toFixed(1)}% and Step-1-targeted preservation at ${(unconditional.step1_gate.distinct_step1_targeted_preservation * 100).toFixed(1)}% (${(unconditional.step1_gate.distinct_preservation * 100).toFixed(1)}% overall including Step-2-gap strata)${reasons.length > 0 ? `; ${reasons.join('; ')}` : ''}.`,
    );
  }

  if (hasFullModelRoster) {
    if (step2Action === 'build_step2') {
      rationaleParts.push(
        'Arm 4 (saturating corpus-DF) recovers >= 5.0 pp of all distinct pairs while staying <= 5.0% paraphrase false-veto; Step 2 trigger met.',
      );
    } else if (step2Action === 'narrow_step2_before_build') {
      const dfList = failingMaxDfs.length > 0 ? `maxDf in {${failingMaxDfs.join(',')}}` : 'tested maxDf values';
      rationaleParts.push(
        `Arm 4 recovers >= 5.0 pp of all distinct pairs on Step-2-gap misses, but breaches the <= 5.0% paraphrase false-veto ceiling for ${dfList}; do not ship unconstrained corpus-DF without narrowing.`,
      );
    } else {
      rationaleParts.push(
        'Arm 4 does not recover >= 5.0 pp of all distinct pairs at live cosine thresholds; Step 2 corpus-DF is not triggered.',
      );
    }
  }

  return {
    models_evaluated: modelIds,
    has_full_model_roster: hasFullModelRoster,
    step1_paraphrase_false_veto_unconditional: step1ParaUncond,
    step1_passes_paraphrase_bar_all_models: passesParaAll,
    step1_failing_collision_cells: failingCollisionCells,
    step1_unestimable_collision_cells: unestimableCollisionCells,
    step1_passes_distinct_bar_overall_at_095: passesAt095,
    step1_passes_distinct_bar_overall_at_092: passesAt092,
    step1_passes_distinct_bar_overall_at_085: passesAt085,
    step1_passes_distinct_bar_step1_targeted_unconditional: passesTargetedUncond,
    step2_triggered_any_model_at_085: step2At085,
    step2_triggered_any_model_at_092: step2At092,
    step2_triggered_any_model_at_095: step2At095,
    step2_triggered_unconditional: step2Uncond,
    step2_recommended_action: step2Action,
    step1_recommended_action: step1Action,
    rationale: rationaleParts.join(' '),
  };
}

export async function runIdfVetoBenchmark(params: {
  dataset: IdfVetoDataset;
  embedders: readonly Embedder[];
  mode: 'keyless' | 'paid';
  benchmarkVersion?: string;
  gbrainVersion?: string;
  gbrainPin?: string;
  sourceRunId?: string;
  checkpointDir?: string;
  resumeCheckpointsDir?: string;
  providerOrigins?: Readonly<Record<string, string>>;
  onCheckpointBlocker?: (blocker: string) => void;
  onEmbeddingsResumed?: (modelId: EmbeddingModelId, sourceRunIds: readonly string[]) => void;
}): Promise<BenchmarkRunReport> {
  const benchmarkVersion = params.benchmarkVersion ?? BENCHMARK_VERSION;
  const gbrainVersion = params.gbrainVersion ?? 'unknown';
  const gbrainPin = params.gbrainPin ?? 'unknown';

  const bgIndex = buildBackgroundDfIndex(params.dataset.background_corpus);
  const uniqueTexts = extractUniqueClaimTexts(params.dataset);

  // Precompute all 4 deterministic arms once per pair (pure lexical/IDF predicates are embedder-independent).
  const pairArmDecisions = new Map<string, Record<ArmId, VetoDecision>>();
  for (const p of params.dataset.pairs) {
    pairArmDecisions.set(p.id, evaluateAllArmsOnPair(p.claim_a, p.claim_b, bgIndex));
  }

  const unconditionalRows: PairEvaluationRow[] = params.dataset.pairs.map(p => ({
    id: p.id,
    class: p.class,
    stratum: p.stratum,
    entity: p.entity,
    domain: p.domain,
    cosine: 1,
    arms: pairArmDecisions.get(p.id)!,
  }));
  const unconditionalRuleSummary = evaluateThresholdSlice(unconditionalRows, 'unconditional', null);

  const models: Record<string, ModelEvaluationReport> = {};

  for (const embedder of params.embedders) {
    let vectors: number[][];
    const resumed = params.resumeCheckpointsDir
      ? loadEmbeddingsCheckpoint({
          dir: params.resumeCheckpointsDir,
          mode: params.mode,
          datasetSha256: params.dataset.dataset_sha256,
          spec: embedder.spec,
          embedderMode: embedder.mode,
          benchmarkVersion,
          gbrainPin,
          expectedTexts: uniqueTexts,
        })
      : null;

    if (resumed) {
      vectors = resumed.vectors;
      const runIdsUnion = [...new Set([...(resumed.source_run_ids ?? [])])];
      params.onEmbeddingsResumed?.(embedder.spec.id, runIdsUnion);
      const blockers = new Set<string>(resumed.provenance_blockers ?? []);
      if (params.mode === 'paid') {
        const originBlocker = checkOriginBlocker(
          resumed.provider_origin,
          embedder.spec.provider,
          `${embedder.spec.provider}_embed`,
        );
        if (originBlocker) blockers.add(originBlocker);
      }
      for (const b of blockers) params.onCheckpointBlocker?.(b);
      if (params.checkpointDir) {
        const nextRunIds = [...new Set([...runIdsUnion, ...(params.sourceRunId ? [params.sourceRunId] : [])])];
        writeAtomicCheckpoint(params.checkpointDir, `${checkpointModelSlug(embedder.spec.id)}.embeddings.json`, {
          ...resumed,
          source_run_ids: nextRunIds,
          ...(blockers.size > 0 ? { provenance_blockers: [...blockers] } : {}),
        } satisfies EmbeddingsCheckpoint);
      }
    } else {
      vectors = await embedder.embed(uniqueTexts);
      if (vectors.length !== uniqueTexts.length) {
        throw new Error(
          `${embedder.spec.id} returned ${vectors.length} embeddings for ${uniqueTexts.length} texts`,
        );
      }
      if (params.checkpointDir) {
        const origin = params.providerOrigins?.[embedder.spec.provider];
        const blockers: string[] = [];
        if (params.mode === 'paid') {
          const originBlocker = checkOriginBlocker(origin, embedder.spec.provider, `${embedder.spec.provider}_embed`);
          if (originBlocker) blockers.push(originBlocker);
        }
        writeAtomicCheckpoint(params.checkpointDir, `${checkpointModelSlug(embedder.spec.id)}.embeddings.json`, {
          schema_version: EMBED_CHECKPOINT_SCHEMA_VERSION,
          mode: params.mode,
          dataset_sha256: params.dataset.dataset_sha256,
          model_id: embedder.spec.id,
          dimensions: embedder.spec.dimensions,
          embedder_mode: embedder.mode,
          benchmark_version: benchmarkVersion,
          gbrain_pin: gbrainPin,
          source_run_ids: params.sourceRunId ? [params.sourceRunId] : [],
          ...(origin ? { provider_origin: origin } : {}),
          ...(blockers.length > 0 ? { provenance_blockers: blockers } : {}),
          texts: uniqueTexts,
          vectors,
        } satisfies EmbeddingsCheckpoint);
      }
    }

    const vectorByText = new Map<string, number[]>();
    for (let i = 0; i < uniqueTexts.length; i++) {
      vectorByText.set(uniqueTexts[i]!, vectors[i]!);
    }

    const rows: PairEvaluationRow[] = params.dataset.pairs.map(p => {
      const vecA = vectorByText.get(p.claim_a)!;
      const vecB = vectorByText.get(p.claim_b)!;
      return {
        id: p.id,
        class: p.class,
        stratum: p.stratum,
        entity: p.entity,
        domain: p.domain,
        cosine: round6(cosineSimilarity(vecA, vecB)),
        arms: pairArmDecisions.get(p.id)!,
      };
    });

    const distinctAll = rows.filter(r => r.class === 'distinct').map(r => r.cosine);
    const distinctTargeted = rows
      .filter(r => r.class === 'distinct' && STEP1_TARGETED_SET.has(r.stratum))
      .map(r => r.cosine);
    const distinctGap = rows
      .filter(r => r.class === 'distinct' && STEP2_GAP_SET.has(r.stratum))
      .map(r => r.cosine);
    const paraAll = rows.filter(r => r.class === 'true_paraphrase').map(r => r.cosine);
    const ctrlAll = rows.filter(r => r.class === 'negative_control').map(r => r.cosine);

    const byStratum = {} as Record<PairStratum, CosineDistribution>;
    for (const s of [...DISTINCT_STRATA, ...PARAPHRASE_STRATA, 'common_word_negative_control' as const]) {
      byStratum[s] = summarizeCosineDistribution(rows.filter(r => r.stratum === s).map(r => r.cosine));
    }

    const thresholds = {
      same_page_shadow: evaluateThresholdSlice(rows, 'same_page_shadow', LIVE_GBRAIN_THRESHOLDS.same_page_shadow),
      capture_near_duplicate: evaluateThresholdSlice(
        rows,
        'capture_near_duplicate',
        LIVE_GBRAIN_THRESHOLDS.capture_near_duplicate,
      ),
      consolidate_untyped: evaluateThresholdSlice(
        rows,
        'consolidate_untyped',
        LIVE_GBRAIN_THRESHOLDS.consolidate_untyped,
      ),
    };
    const unconditionalModel = evaluateThresholdSlice(rows, 'unconditional', null);

    const calKey = `${embedder.spec.provider}:${embedder.spec.model}@${embedder.spec.dimensions}`;
    const calibratedEntry = SUPERSESSION_CALIBRATIONS[calKey];

    models[embedder.spec.id] = {
      model_id: embedder.spec.id,
      provider: embedder.spec.provider,
      model: embedder.spec.model,
      dimensions: embedder.spec.dimensions,
      gbrain_calibrated_supersession_threshold: calibratedEntry ? calibratedEntry.threshold : null,
      cosine_distributions: {
        distinct_all: summarizeCosineDistribution(distinctAll),
        distinct_step1_targeted: summarizeCosineDistribution(distinctTargeted),
        distinct_step2_gap: summarizeCosineDistribution(distinctGap),
        true_paraphrase_all: summarizeCosineDistribution(paraAll),
        negative_control_all: summarizeCosineDistribution(ctrlAll),
        by_stratum: byStratum,
      },
      thresholds,
      unconditional: unconditionalModel,
      pairs: rows,
    };
  }

  const sampleHighDfTokens: Record<string, number> = {};
  for (const tok of [
    'postgres', 'sqlite', 'redis', 'stripe', 'adyen', 'lisbon', 'porto', 'frankfurt', 'dublin',
    'approved', 'rejected', 'email', 'phone', 'buyer', 'seller',
    'beryllium', 'vanadium', 'kestrel', 'osprey', 'relocated', 'postponed',
  ]) {
    sampleHighDfTokens[tok] = bgIndex.dfMap.get(tok) ?? 0;
  }

  const gbrainCals: Record<string, number | null> = {};
  for (const id of DEFAULT_EMBEDDING_MODELS) {
    const spec = EMBEDDING_MODEL_SPECS[id];
    const key = `${spec.provider}:${spec.model}@${spec.dimensions}`;
    gbrainCals[id] = SUPERSESSION_CALIBRATIONS[key]?.threshold ?? null;
  }

  return {
    schema_version: REPORT_SCHEMA_VERSION,
    benchmark_version: benchmarkVersion,
    mode: params.mode,
    publishable: false,
    publishable_blockers: [],
    gbrain_version: gbrainVersion,
    gbrain_pin: gbrainPin,
    dataset_sha256: params.dataset.dataset_sha256,
    dataset_counts: params.dataset.counts,
    live_gbrain_thresholds: LIVE_GBRAIN_THRESHOLDS,
    gbrain_supersession_calibrations: gbrainCals,
    background_corpus_stats: {
      doc_count: bgIndex.docCount,
      unique_non_stopword_tokens: bgIndex.dfMap.size,
      sample_high_df_tokens: sampleHighDfTokens,
    },
    unconditional_rule_summary: unconditionalRuleSummary,
    models,
    overall_verdict: deriveOverallVerdict(unconditionalRuleSummary, models),
  };
}

// ─── Public Redaction, Machine-Readable Verdict & Summary Markdown ───

export interface PublicRedactedReceipt {
  schema_version: number;
  benchmark_version: string;
  category: string;
  run_status: string;
  verdict?: string;
  n_total: number;
  n_scored: number;
  completion_rate: number;
  errors: unknown[];
  publishable: boolean;
  gbrain_version: string;
  gbrain_pin: string;
  resolved_config: Record<string, unknown>;
  hashes: {
    dataset_sha256: string;
    report_sha256: string;
    raw_receipt_sha256: string;
  };
  started_at: string;
  finished_at: string;
  usage_tokens: {
    run_id: string | null;
    paid_requests: number;
    input_tokens: number;
    output_tokens: number;
    usage_unavailable_reservations: number;
  };
  public_redaction_note: string;
  data: Record<string, unknown>;
  accounting?: unknown;
  latency_ms?: unknown;
  execution?: unknown;
}

const PUBLIC_RESOLVED_CONFIG_ALLOWLIST = [
  'mode',
  'models',
  'max_df_sweep',
  'min_corpus_n',
  'dataset_matches_committed',
  'provider_origins',
  'resumed_models',
  'resumed_source_run_ids',
  'publishable_blockers',
] as const;

const PUBLIC_DATA_ALLOWLIST = [
  'mode',
  'dataset_sha256',
  'dataset_matches_committed',
  'dataset_counts',
  'live_gbrain_thresholds',
  'unconditional_arms',
  'overall_verdict',
] as const;

const PUBLIC_EXECUTION_ALLOWLIST = [
  'source_tree',
  'product',
] as const;

const PUBLIC_ACCOUNTING_ALLOWLIST = [
  'planned',
  'attempted',
  'scored',
  'errors',
  'misses',
  'source',
] as const;

function pickAllowlisted(
  source: unknown,
  allowlist: readonly string[],
): Record<string, unknown> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const src = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of allowlist) {
    if (Object.hasOwn(src, key) && src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  return out;
}

/**
 * Redact all R79 spend, cap, and local ledger path fields from a raw receipt for public commits
 * using a strict field allowlist so future cost/budget fields cannot leak through.
 */
export function buildPublicRedactedReceipt(params: {
  rawReceipt: Record<string, unknown>;
  reportSha256: string;
  rawReceiptSha256: string;
}): PublicRedactedReceipt {
  const raw = params.rawReceipt;
  const rawCost = (raw.cost ?? {}) as Record<string, unknown>;
  const safeConfig = pickAllowlisted(raw.resolved_config, PUBLIC_RESOLVED_CONFIG_ALLOWLIST);
  const safeData = pickAllowlisted(raw.data, PUBLIC_DATA_ALLOWLIST);
  const safeExecution = pickAllowlisted(raw.execution, PUBLIC_EXECUTION_ALLOWLIST);
  const safeAccounting = pickAllowlisted(raw.accounting, PUBLIC_ACCOUNTING_ALLOWLIST);

  return {
    schema_version: Number(raw.schema_version ?? RECEIPT_SCHEMA_VERSION),
    benchmark_version: String(raw.benchmark_version ?? BENCHMARK_VERSION),
    category: String(raw.category ?? 'idf-veto-dedup'),
    run_status: String(raw.run_status ?? 'completed'),
    ...(raw.verdict !== undefined ? { verdict: String(raw.verdict) } : {}),
    n_total: Number(raw.n_total ?? 0),
    n_scored: Number(raw.n_scored ?? 0),
    completion_rate: Number(raw.completion_rate ?? 0),
    errors: Array.isArray(raw.errors) ? raw.errors : [],
    publishable: Boolean(raw.publishable),
    gbrain_version: String(raw.gbrain_version ?? 'unknown'),
    gbrain_pin: String(raw.gbrain_pin ?? 'unknown'),
    resolved_config: safeConfig,
    hashes: {
      dataset_sha256: String(((raw.hashes ?? {}) as Record<string, unknown>).dataset_sha256 ?? ''),
      report_sha256: params.reportSha256,
      raw_receipt_sha256: params.rawReceiptSha256,
    },
    started_at: String(raw.started_at ?? ''),
    finished_at: String(raw.finished_at ?? ''),
    usage_tokens: (() => {
      const basis = typeof rawCost.basis === 'string' ? rawCost.basis : '';
      const basisMatch = basis.match(
        /^budget ledger ([^:]+): (\d+) paid requests, (\d+) charged at their reservation/,
      );
      return {
        run_id:
          typeof rawCost.run_id === 'string'
            ? rawCost.run_id
            : (basisMatch ? basisMatch[1]! : null),
        paid_requests:
          typeof rawCost.requests === 'number'
            ? rawCost.requests
            : (basisMatch ? Number(basisMatch[2]) : 0),
        input_tokens: Number(rawCost.input_tokens ?? 0),
        output_tokens: Number(rawCost.output_tokens ?? 0),
        usage_unavailable_reservations:
          typeof rawCost.usage_unavailable_reservations === 'number'
            ? rawCost.usage_unavailable_reservations
            : (basisMatch ? Number(basisMatch[3]) : 0),
      };
    })(),
    public_redaction_note:
      'Spend totals, cap fields, and local ledger paths from the raw receipt are omitted via an explicit allowlist for public repository hygiene; the unredacted receipt is archived privately with matching raw_receipt_sha256.',
    data: safeData,
    ...(Object.keys(safeAccounting).length > 0 ? { accounting: safeAccounting } : {}),
    ...(raw.latency_ms === null || typeof raw.latency_ms === 'number' || (raw.latency_ms && typeof raw.latency_ms === 'object')
      ? { latency_ms: raw.latency_ms }
      : {}),
    ...(Object.keys(safeExecution).length > 0 ? { execution: safeExecution } : {}),
  };
}

function canonicalizePath(target: string): string {
  let cur = resolve(target);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const base = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? join(base, ...tail) : base;
}

export function pathsOverlap(a: string, b: string): boolean {
  const ra = canonicalizePath(a);
  const rb = canonicalizePath(b);
  if (ra === rb) return true;
  const isInside = (parent: string, child: string): boolean => {
    const rel = relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return isInside(ra, rb) || isInside(rb, ra);
}

/**
 * Write public-safe report.json, receipt-public.json, verdict.json, and summary.md from a completed
 * publishable paid run directory into a non-existent, disjoint publication directory via one atomic rename.
 */
export function publishBenchmarkArtifacts(params: {
  runDir: string;
  publishDir: string;
}): {
  reportSha256: string;
  publicReceiptSha256: string;
  rawReceiptSha256: string;
  verdictSha256: string;
} {
  const runDir = resolve(params.runDir);
  const publishDir = resolve(params.publishDir);
  if (pathsOverlap(runDir, publishDir)) {
    throw new PaidArmRefusal(
      `refusing to publish into overlapping directory: --output (${runDir}) and --publish-dir (${publishDir}) must be disjoint so raw receipt.json and checkpoints never sit inside the public folder`,
    );
  }
  if (existsSync(publishDir)) {
    throw new PaidArmRefusal(
      `refusing to publish into existing path ${publishDir}; pass a brand-new non-existent --publish-dir so installation is a single atomic rename`,
    );
  }

  const rawReceiptPath = join(runDir, 'receipt.json');
  const rawReportPath = join(runDir, 'report.json');
  const rawReceiptStr = readFileSync(rawReceiptPath, 'utf8');
  const rawReceipt = JSON.parse(rawReceiptStr) as Record<string, unknown>;
  const reportStr = readFileSync(rawReportPath, 'utf8');
  const report = JSON.parse(reportStr) as BenchmarkRunReport;

  if (report.mode !== 'paid' || report.publishable !== true || rawReceipt.publishable !== true) {
    throw new PaidArmRefusal(
      `refusing to publish non-publishable run (mode=${String(report.mode)}, report.publishable=${String(report.publishable)}, receipt.publishable=${String(rawReceipt.publishable)})`,
    );
  }

  const rawReceiptSha256 = createHash('sha256').update(rawReceiptStr, 'utf8').digest('hex');
  const reportSha256 = createHash('sha256').update(reportStr, 'utf8').digest('hex');
  const expectedReportSha = ((rawReceipt.hashes ?? {}) as Record<string, unknown>).report_sha256;
  if (typeof expectedReportSha !== 'string' || expectedReportSha !== reportSha256) {
    throw new PaidArmRefusal(
      `refusing to publish mismatched bundle: raw receipt hashes.report_sha256 (${String(expectedReportSha)}) !== computed report.json SHA-256 (${reportSha256})`,
    );
  }

  const publicReceipt = buildPublicRedactedReceipt({
    rawReceipt,
    rawReceiptSha256,
    reportSha256,
  });
  const publicReceiptStr = JSON.stringify(publicReceipt, null, 2) + '\n';
  const publicReceiptSha256 = createHash('sha256').update(publicReceiptStr, 'utf8').digest('hex');

  const gbrainCommit = String(report.gbrain_pin).split('#')[1] ?? 'unknown';
  const verdict = buildVerdictHandoff({
    report,
    publicReceipt,
    reportSha256,
    publicReceiptSha256,
    rawReceiptSha256,
    gbrainCommit,
  });
  const verdictStr = JSON.stringify(verdict, null, 2) + '\n';
  const verdictSha256 = createHash('sha256').update(verdictStr, 'utf8').digest('hex');

  const summaryMd = renderSummaryMarkdown(report, {
    reportSha256,
    publicReceiptSha256,
    rawReceiptSha256,
    runId: publicReceipt.usage_tokens.run_id,
  });

  // Stage full bundle into a sibling temporary directory, then move atomically into publishDir.
  const parentDir = dirname(publishDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(parentDir, `.idf-veto-publish-stage-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  mkdirSync(stageDir, { recursive: false });
  try {
    writeFileSync(join(stageDir, 'report.json'), reportStr, 'utf8');
    writeFileSync(join(stageDir, 'receipt-public.json'), publicReceiptStr, 'utf8');
    writeFileSync(join(stageDir, 'verdict.json'), verdictStr, 'utf8');
    writeFileSync(join(stageDir, 'summary.md'), summaryMd, 'utf8');

    if (existsSync(publishDir)) {
      throw new PaidArmRefusal(`refusing to publish into existing path ${publishDir}`);
    }
    renameSync(stageDir, publishDir);
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }

  return { reportSha256, publicReceiptSha256, rawReceiptSha256, verdictSha256 };
}

/** Build the machine-readable verdict JSON (committed + mirrored to org Drive for GBRA-108) strictly from report.json. */
export function buildVerdictHandoff(params: {
  report: BenchmarkRunReport;
  publicReceipt: PublicRedactedReceipt;
  reportSha256: string;
  publicReceiptSha256: string;
  rawReceiptSha256: string;
  gbrainCommit: string;
}): Record<string, unknown> {
  const { report, publicReceipt } = params;
  const embedders: Record<string, unknown> = {};
  for (const modelId of Object.keys(report.models).sort()) {
    const m = report.models[modelId]!;
    const thresholdSummaries: Record<string, unknown> = {};
    for (const tk of THRESHOLD_KEYS) {
      const slice = m.thresholds[tk];
      thresholdSummaries[tk] = {
        threshold: slice.threshold,
        distinct_colliding_count: slice.distinct_colliding_count,
        distinct_step1_targeted_colliding_count: slice.distinct_step1_targeted_colliding_count,
        distinct_step2_gap_colliding_count: slice.distinct_step2_gap_colliding_count,
        paraphrase_colliding_count: slice.paraphrase_colliding_count,
        negative_control_colliding_count: slice.negative_control_colliding_count,
        arms: slice.arms,
        step1_gate: slice.step1_gate,
        step2_gate: slice.step2_gate,
      };
    }
    embedders[modelId] = {
      embedding_dimensions: m.dimensions,
      gbrain_calibrated_supersession_threshold: m.gbrain_calibrated_supersession_threshold,
      cosine_distributions: m.cosine_distributions,
      thresholds: thresholdSummaries,
    };
  }

  return {
    schema_version: HANDOFF_SCHEMA_VERSION,
    run_id: publicReceipt.usage_tokens.run_id,
    derived_from: 'report.json',
    report_sha256: params.reportSha256,
    public_receipt_sha256: params.publicReceiptSha256,
    raw_receipt_sha256: params.rawReceiptSha256,
    gbrain_version: report.gbrain_version,
    gbrain_commit: params.gbrainCommit,
    dataset_sha256: report.dataset_sha256,
    dataset_counts: report.dataset_counts,
    calibrated_at: publicReceipt.finished_at,
    publishable: report.publishable,
    live_gbrain_thresholds: report.live_gbrain_thresholds,
    gbrain_supersession_calibrations: report.gbrain_supersession_calibrations,
    background_corpus_stats: report.background_corpus_stats,
    unconditional_rule_summary: report.unconditional_rule_summary,
    embedders,
    overall_verdict: report.overall_verdict,
  };
}

function fmtPct(rate: number | null | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return 'n/a';
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtWilson(w: WilsonRate | undefined): string {
  if (!w) return 'n/a';
  if (w.total <= 0 || w.rate === null) return `n/a (${w.count}/${w.total})`;
  return `${fmtPct(w.rate)} (${w.count}/${w.total}, 95% CI [${fmtPct(w.ci_low)}, ${fmtPct(w.ci_high)}])`;
}

const ARM_LABELS: Record<ArmId, string> = {
  arm1_baseline: 'Arm 1: Baseline `claimsDiverge`',
  arm2_narrow_technical: 'Arm 2: + Narrow Technical',
  arm3_step1_full: 'Arm 3: + Mid-Sentence Proper Noun (Step 1)',
  arm4_corpus_df_1: 'Arm 4: + Corpus-DF (`maxDf=1`)',
  arm4_corpus_df_2: 'Arm 4: + Corpus-DF (`maxDf=2`)',
  arm4_corpus_df_3: 'Arm 4: + Corpus-DF (`maxDf=3`)',
  arm4_corpus_df_5: 'Arm 4: + Corpus-DF (`maxDf=5`)',
};

/** Render public-safe summary.md directly from report.json (zero R79 spend/cap strings, exact disclosures). */
export function renderSummaryMarkdown(
  report: BenchmarkRunReport,
  hashes?: { reportSha256?: string; publicReceiptSha256?: string; rawReceiptSha256?: string; runId?: string | null },
): string {
  const lines: string[] = [];
  const modelIds = Object.keys(report.models).sort();
  const uncond = report.unconditional_rule_summary;
  const ov = report.overall_verdict;

  lines.push('# Near-Duplicate IDF-Veto Rare-Word and Paraphrase Accuracy Benchmark (sb2-02)');
  lines.push('');
  lines.push('## Takeaways');
  lines.push('');
  const arm1Uncond = uncond?.arms?.arm1_baseline;
  const arm3Uncond = uncond?.arms?.arm3_step1_full;
  const arm4Df2Uncond = uncond?.arms?.arm4_corpus_df_2;
  const bt = '`';
  const firstModel = modelIds.length > 0 ? report.models[modelIds[0]!] : undefined;
  const paraTotal = report.dataset_counts?.true_paraphrase_pairs ?? 0;
  const arm3FalseVetoPairs = firstModel
    ? firstModel.pairs.filter(p => p.class === 'true_paraphrase' && p.arms.arm3_step1_full.diverges)
    : [];
  const baselineFalseVetoPairs = arm3FalseVetoPairs.filter(p => p.arms.arm1_baseline.diverges);
  const step1AddedFalseVetoPairs = arm3FalseVetoPairs.filter(p => !p.arms.arm1_baseline.diverges);
  const step1AddedDetails = [
    ...new Set(step1AddedFalseVetoPairs.map(p => p.arms.arm3_step1_full.detail ?? p.arms.arm3_step1_full.reason)),
  ].sort();
  const allStep1AddedAreHyphenIdioms =
    step1AddedFalseVetoPairs.length > 0 &&
    step1AddedFalseVetoPairs.every(p => p.stratum === 'hyphenated_english_compound');
  const passingEmbedders = modelIds.filter(id => {
    const m = report.models[id];
    if (!m) return false;
    return THRESHOLD_KEYS.every(tk => {
      const g = m.thresholds?.[tk]?.step1_gate;
      return Boolean(g?.meets_paraphrase_bar && g?.meets_paraphrase_collision_bar === true);
    });
  });

  const hintClauses: string[] = [];
  if (baselineFalseVetoPairs.length > 0) {
    hintClauses.push(
      `${baselineFalseVetoPairs.length}/${paraTotal} inherited from pinned gbrain baseline ${bt}claimsDiverge${bt}`,
    );
  }
  if (step1AddedFalseVetoPairs.length > 0) {
    hintClauses.push(
      `${step1AddedFalseVetoPairs.length}/${paraTotal} added by Step 1 sub-rules (${step1AddedDetails.map(d => bt + d + bt).join(', ')}, with 0/${paraTotal} across all other Step 1 sub-rules)`,
    );
  }
  const narrowHint =
    hintClauses.length > 0 ? ` Arm 3 paraphrase false-veto breakdown: ${hintClauses.join('; ')}.` : '';
  let step1ActionAdvice: string;
  if (ov?.step1_recommended_action === 'ship_default_on') {
    step1ActionAdvice = 'You should ship Step 1 default-on under B1.';
  } else if (ov?.step1_recommended_action === 'incomplete_evidence') {
    step1ActionAdvice =
      'Run the complete two-embedder calibration roster before deciding whether to enable Step 1 by default.';
  } else if (allStep1AddedAreHyphenIdioms) {
    const passNote =
      passingEmbedders.length > 0
        ? ` (${passingEmbedders.join(', ')} already clears <= 5.0% colliding false vetoes at every live threshold)`
        : '';
    step1ActionAdvice = `You should exempt plain-English multi-hyphen idioms before enabling Step 1 default-on across every embedder threshold${passNote}.`;
  } else {
    step1ActionAdvice = 'You should narrow Step 1 or start in shadow mode before enabling by default.';
  }

  lines.push(
    `- **We learned that Step 1 (Arm 3: narrow technical discriminators + subject-aware mid-sentence proper nouns) lifts unconditional distinct-pair preservation from ${fmtPct(arm1Uncond?.distinct_preservation.rate)} to ${fmtPct(arm3Uncond?.distinct_preservation.rate)} overall (${fmtPct(arm3Uncond?.distinct_step1_targeted_preservation.rate)} on Step-1-targeted strata) while holding true-paraphrase false vetoes at ${fmtPct(arm3Uncond?.paraphrase_false_veto.rate)} (target <= 5.0%, checked on point estimates; Wilson 95% CIs are listed in every table below).**${narrowHint} ${step1ActionAdvice}`,
  );
  lines.push(
    '- **We learned that Arm 4 (saturating corpus-DF over ' +
      String(report.dataset_counts?.background_facts ?? 0) +
      ' background facts) recovers Step-2-gap strata (' +
      fmtPct(arm4Df2Uncond?.distinct_preservation.rate) +
      ' overall at ' + bt + 'maxDf=2' + bt + '), with an unconditional paraphrase false-veto rate of ' +
      fmtPct(arm4Df2Uncond?.paraphrase_false_veto.rate) +
      '.** Recommendation for Step 2: **' + bt + (ov?.step2_recommended_action ?? 'unknown') + bt + '**: ' +
      (ov?.rationale ?? ''),
  );
  lines.push(
    '- **Synthetic in-sample scope & corpus-DF caveat:** these ' +
      String(report.dataset_counts?.pairs_total ?? 0) +
      ' pairs are synthetic and were authored alongside the Step 1 predicate spec (' + bt + 'sb2-02' + bt +
      ' §4.1), so Step-1-targeted preservation is an in-sample upper bound rather than held-out production recall. The ' +
      String(report.dataset_counts?.background_facts ?? 0) +
      '-fact synthetic background corpus includes repeated phrasing templates to stress-test document-frequency decay; Arm 4 false-veto rates depend on corpus term frequencies (removing repeated background templates increases Arm 4 false vetoes further).',
  );
  lines.push(
    '- **Honest deterministic ceiling:** common-word opposites (' +
      bt + 'approved' + bt + '/' + bt + 'rejected' + bt + ', ' +
      bt + 'email' + bt + '/' + bt + 'phone' + bt + ', ' +
      bt + 'buyer' + bt + '/' + bt + 'seller' + bt + ', etc., n=' +
      String(report.dataset_counts?.negative_control_pairs ?? 0) +
      ') remain untouched at ' +
      fmtPct(arm3Uncond?.negative_control_preservation.rate) +
      ' unconditionally under Step 1 (and ' +
      fmtPct(arm4Df2Uncond?.negative_control_preservation.rate) +
      ' under Arm 4 ' + bt + 'maxDf=2' + bt +
      '), confirming that common-word semantic opposites still belong to optional background LLM conflict review.',
  );
  lines.push('');

  lines.push('## Experiment Metadata');
  lines.push('');
  lines.push('- **Mode:** ' + bt + report.mode + bt + ' (publishable: ' + bt + String(report.publishable) + bt + ')');
  lines.push('- **Pinned gbrain:** ' + bt + report.gbrain_version + bt + ' (' + bt + report.gbrain_pin + bt + ')');
  lines.push(
    '- **Dataset:** ' +
      String(report.dataset_counts?.distinct_pairs ?? 0) + ' distinct pairs (8 strata) + ' +
      String(report.dataset_counts?.true_paraphrase_pairs ?? 0) + ' true paraphrases (5 strata) + ' +
      String(report.dataset_counts?.negative_control_pairs ?? 0) + ' common-word negative controls + ' +
      String(report.dataset_counts?.background_facts ?? 0) + ' background facts (' +
      bt + 'dataset_sha256=' + report.dataset_sha256 + bt + ')',
  );
  lines.push(
    '- **Live gbrain thresholds measured (' + bt + 'claimsDiverge' + bt + ' call sites):** same-page shadow ' +
      bt + (report.live_gbrain_thresholds?.same_page_shadow?.toFixed(2) ?? 'n/a') + bt +
      ', capture near-duplicate ' +
      bt + (report.live_gbrain_thresholds?.capture_near_duplicate?.toFixed(2) ?? 'n/a') + bt +
      ', untyped consolidation ' +
      bt + (report.live_gbrain_thresholds?.consolidate_untyped?.toFixed(2) ?? 'n/a') + bt +
      ' (' + bt + 'EXPLICIT_DUPLICATE_THRESHOLD' + bt + ' in ' + bt + 'consolidate.ts' + bt +
      '; explicit supersession in ' + bt + 'capture-dedup.ts' + bt + ' uses per-model ' + bt +
      'SUPERSESSION_CALIBRATIONS' + bt + ' and does not invoke ' + bt + 'claimsDiverge' + bt + ').',
  );
  if (hashes?.runId) lines.push('- **Run ID:** ' + bt + hashes.runId + bt);
  if (hashes?.reportSha256) lines.push('- **Committed report SHA-256:** ' + bt + hashes.reportSha256 + bt);
  if (hashes?.publicReceiptSha256) lines.push('- **Public receipt SHA-256:** ' + bt + hashes.publicReceiptSha256 + bt);
  if (hashes?.rawReceiptSha256) lines.push('- **Private raw receipt SHA-256:** ' + bt + hashes.rawReceiptSha256 + bt);
  lines.push('');

  lines.push('## Unconditional Predicate Comparison (Threshold-Free Upper Bound)');
  lines.push('');
  lines.push('| Arm | Distinct Overall (n=120) | Step-1 Targeted (n=94) | Step-2 Gap (n=26) | Paraphrase False-Veto (n=110) | Negative Controls (n=20) |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const armId of ARM_IDS) {
    const a = uncond?.arms?.[armId];
    lines.push(
      '| ' + ARM_LABELS[armId] + ' | ' +
        fmtWilson(a?.distinct_preservation) + ' | ' +
        fmtWilson(a?.distinct_step1_targeted_preservation) + ' | ' +
        fmtWilson(a?.distinct_step2_gap_preservation) + ' | ' +
        fmtWilson(a?.paraphrase_false_veto) + ' | ' +
        fmtWilson(a?.negative_control_preservation) + ' |',
    );
  }
  lines.push('');

  for (const modelId of modelIds) {
    const m = report.models[modelId]!;
    lines.push('## Embedder: ' + bt + modelId + bt + ' (dim=' + String(m.dimensions) + ')');
    lines.push('');
    const calLabel =
      m.gbrain_calibrated_supersession_threshold === null
        ? 'null (uncalibrated)'
        : m.gbrain_calibrated_supersession_threshold.toFixed(2);
    lines.push('Pinned ' + bt + 'gbrain' + bt + ' explicit-lane calibrated supersession threshold: ' + bt + calLabel + bt + '.');
    lines.push('');
    lines.push('### Cosine Similarity Distributions');
    lines.push('');
    lines.push('| Slice | n | min | p10 | p25 | p50 | p75 | p90 | max | mean |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    const distRows: Array<[string, CosineDistribution]> = [
      ['distinct_all', m.cosine_distributions.distinct_all],
      ['distinct_step1_targeted', m.cosine_distributions.distinct_step1_targeted],
      ['distinct_step2_gap', m.cosine_distributions.distinct_step2_gap],
      ['true_paraphrase_all', m.cosine_distributions.true_paraphrase_all],
      ['negative_control_all', m.cosine_distributions.negative_control_all],
    ];
    for (const [label, d] of distRows) {
      lines.push(
        '| ' + bt + label + bt + ' | ' + String(d.n) + ' | ' +
          d.min.toFixed(3) + ' | ' + d.p10.toFixed(3) + ' | ' + d.p25.toFixed(3) + ' | ' +
          d.p50.toFixed(3) + ' | ' + d.p75.toFixed(3) + ' | ' + d.p90.toFixed(3) + ' | ' +
          d.max.toFixed(3) + ' | ' + d.mean.toFixed(3) + ' |',
      );
    }
    lines.push('');

    for (const tk of THRESHOLD_KEYS) {
      const slice = m.thresholds[tk];
      lines.push('### Live Threshold ' + bt + tk + bt + ' (cosine >= ' + (slice.threshold?.toFixed(2) ?? 'n/a') + ')');
      lines.push('');
      lines.push(
        'Colliding pairs at cosine >= ' + (slice.threshold?.toFixed(2) ?? 'n/a') + ': ' +
          String(slice.distinct_colliding_count) + '/' + String(report.dataset_counts.distinct_pairs) + ' distinct (' +
          String(slice.distinct_step1_targeted_colliding_count) + ' Step-1 targeted, ' +
          String(slice.distinct_step2_gap_colliding_count) + ' Step-2 gap), ' +
          String(slice.paraphrase_colliding_count) + '/' + String(report.dataset_counts.true_paraphrase_pairs) + ' true paraphrases, ' +
          String(slice.negative_control_colliding_count) + '/' + String(report.dataset_counts.negative_control_pairs) + ' negative controls.',
      );
      lines.push('');
      lines.push('| Arm | Distinct Preservation (E2E) | Collision Rescue (cos>=T) | Paraphrase False-Veto (E2E) | Colliding Para False-Veto | Neg Controls (E2E) |');
      lines.push('|---|---:|---:|---:|---:|---:|');
      for (const armId of ARM_IDS) {
        const a = slice.arms[armId];
        lines.push(
          '| ' + ARM_LABELS[armId] + ' | ' +
            fmtWilson(a.distinct_preservation) + ' | ' +
            fmtWilson(a.distinct_collision_rescue) + ' | ' +
            fmtWilson(a.paraphrase_false_veto) + ' | ' +
            fmtWilson(a.paraphrase_collision_false_veto) + ' | ' +
            fmtWilson(a.negative_control_preservation) + ' |',
        );
      }
      lines.push('');
    }
  }

  lines.push('## Per-Stratum Unconditional Breakdown (Arms 1-3 vs Arm 4 maxDf=2)');
  lines.push('');
  lines.push('| Distinct Stratum | n | Arm 1 Baseline | Arm 2 Narrow Tech | Arm 3 Step 1 Full | Arm 4 Corpus-DF (maxDf=2) |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const s of DISTINCT_STRATA) {
    const a1 = uncond?.arms?.arm1_baseline?.distinct_by_stratum?.[s];
    const a2 = uncond?.arms?.arm2_narrow_technical?.distinct_by_stratum?.[s];
    const a3 = uncond?.arms?.arm3_step1_full?.distinct_by_stratum?.[s];
    const a4 = uncond?.arms?.arm4_corpus_df_2?.distinct_by_stratum?.[s];
    lines.push(
      '| ' + bt + s + bt + ' | ' + String(a3?.total ?? 0) + ' | ' +
        fmtPct(a1?.rate) + ' | ' + fmtPct(a2?.rate) + ' | ' + fmtPct(a3?.rate) + ' | ' + fmtPct(a4?.rate) + ' |',
    );
  }
  lines.push('');

  lines.push('| Paraphrase Stratum | n | Arm 1 Baseline | Arm 2 Narrow Tech | Arm 3 Step 1 Full | Arm 4 Corpus-DF (maxDf=2) |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const s of PARAPHRASE_STRATA) {
    const a1 = uncond?.arms?.arm1_baseline?.paraphrase_by_stratum?.[s];
    const a2 = uncond?.arms?.arm2_narrow_technical?.paraphrase_by_stratum?.[s];
    const a3 = uncond?.arms?.arm3_step1_full?.paraphrase_by_stratum?.[s];
    const a4 = uncond?.arms?.arm4_corpus_df_2?.paraphrase_by_stratum?.[s];
    lines.push(
      '| ' + bt + s + bt + ' | ' + String(a3?.total ?? 0) + ' | ' +
        fmtPct(a1?.rate) + ' | ' + fmtPct(a2?.rate) + ' | ' + fmtPct(a3?.rate) + ' | ' + fmtPct(a4?.rate) + ' |',
    );
  }
  lines.push('');

  lines.push('## Disclosures');
  lines.push('');
  lines.push("gbrain is Garry Tan's own project.");
  lines.push('');
  lines.push(
    'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
  );
  lines.push('');
  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

export interface IdfVetoCliOptions {
  keyless: boolean;
  allowLoopbackTest: boolean;
  datasetPath: string;
  outputDir: string;
  publishDir: string | null;
  resumeCheckpointsDir: string | null;
  models: EmbeddingModelId[];
  help: boolean;
}

const VALUE_FLAGS = new Set([
  '--dataset',
  '--output',
  '--publish-dir',
  '--resume-checkpoints',
  '--models',
  '--paid-window',
  '--window-cap-usd',
  '--budget-ledger',
  '--budget-run-id',
]);

const BOOLEAN_FLAGS = new Set(['--keyless', '--allow-loopback-test', '--help', '-h']);

function readFlag(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return undefined;
      return next;
    }
  }
  return undefined;
}

export function parseIdfVetoCli(argv: readonly string[]): IdfVetoCliOptions {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (BOOLEAN_FLAGS.has(flag)) {
      if (eq >= 0) throw new Error(`${flag} does not take a value`);
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      if (eq < 0) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`${flag} requires a value`);
        }
        i++;
      }
      continue;
    }
    throw new Error(`unknown flag ${JSON.stringify(flag)}`);
  }

  const help = argv.includes('--help') || argv.includes('-h');
  const keyless = argv.includes('--keyless');
  const allowLoopbackTest = argv.includes('--allow-loopback-test');
  const datasetPath = readFlag(argv, '--dataset') ?? DEFAULT_DATASET_PATH;
  const outputDir = resolve(readFlag(argv, '--output') ?? (keyless ? DEFAULT_KEYLESS_OUTPUT_DIR : DEFAULT_OUTPUT_DIR));
  const rawPublish = readFlag(argv, '--publish-dir');
  const publishDir = rawPublish ? resolve(rawPublish) : null;
  const rawResume = readFlag(argv, '--resume-checkpoints');
  const resumeCheckpointsDir = rawResume ? resolve(rawResume) : null;

  const rawModels = readFlag(argv, '--models');
  const models: EmbeddingModelId[] = rawModels
    ? rawModels
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(id => {
          if (!Object.hasOwn(EMBEDDING_MODEL_SPECS, id)) {
            throw new Error(
              `unsupported embedding model "${id}" (supported: ${DEFAULT_EMBEDDING_MODELS.join(', ')})`,
            );
          }
          return id as EmbeddingModelId;
        })
    : [...DEFAULT_EMBEDDING_MODELS];

  if (models.length === 0) throw new Error('--models must select at least one embedding model');
  const seen = new Set<EmbeddingModelId>();
  for (const id of models) {
    if (seen.has(id)) throw new Error(`duplicate embedding model "${id}" in --models`);
    seen.add(id);
  }

  return { keyless, allowLoopbackTest, datasetPath, outputDir, publishDir, resumeCheckpointsDir, models, help };
}

export const USAGE = `usage: bun eval/runner/idf-veto-dedup.ts [options]

  --keyless                             deterministic offline dry-run (zero network calls, zero API keys)
  --dataset <path>                      dataset JSON path (default: eval/benchmarks/idf-veto-dedup/dataset.json)
  --output <dir>                        output directory for receipt.json, report.json, summary.md
  --publish-dir <dir>                   optional public artifact directory for redacted receipt-public.json, report.json, verdict.json, summary.md
  --resume-checkpoints <dir>            optional checkpoint directory containing *.embeddings.json from a prior run
  --models <id1,id2>                    embedding models (default: voyage-4@1024,text-embedding-3-large@1536)

Live paid calibration additionally requires:
  --paid-window <unit>                  granted paid window identifier
  --window-cap-usd <n>                  granted paid window cap
  --budget-ledger <path>                SQLite budget ledger path
  --budget-run-id <id>                  open run id in the budget ledger`;

/** Conservative upper-bound estimate for ~500 short statements across selected embedding models. */
export function estimateLiveSpendUsd(models: readonly EmbeddingModelId[]): number {
  let usd = 0;
  for (const id of models) {
    usd += id === 'voyage-4@1024' ? 0.01 : 0.02;
  }
  return Number(Math.max(0.05, usd * 2).toFixed(2));
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let opts: IdfVetoCliOptions;
  try {
    opts = parseIdfVetoCli(argv);
  } catch (err) {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (opts.resumeCheckpointsDir) {
    try {
      validateResumeCheckpointsDir(opts.resumeCheckpointsDir);
    } catch (err) {
      process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  }

  const startedAt = new Date().toISOString();
  const product = productIdentity('gbrain');

  let dataset: IdfVetoDataset | null = null;
  let paidSession: ReturnType<typeof startPaidRun> | null = null;
  let paidClosed = false;
  let paidWindowUnit: string | null = null;
  let lockFilePath: string | null = null;
  const providerOrigins: Record<string, string> = {};
  const publishableBlockers: string[] = [];
  const checkpointBlockers = new Set<string>();
  const resumedModels: EmbeddingModelId[] = [];
  const resumedSourceRunIds: Record<string, string[]> = {};
  let anyResumedCheckpoint = false;
  let explicitRunId: string | undefined;

  const hasExistingCheckpoints = (dir: string): boolean => {
    const ckptDir = join(dir, 'checkpoints');
    if (!existsSync(ckptDir)) return false;
    try {
      return readdirSync(ckptDir).sort().some(name => name.endsWith('.json'));
    } catch {
      return true;
    }
  };

  /**
   * Positive-ownership allowlist for --keyless overwrite protection:
   * Refuse overwriting any directory containing checkpoints, an unrecognized/foreign receipt.json
   * or report.json, or any paid/publishable artifact. Only previously written keyless artifacts
   * positively owned by idf-veto-dedup-ci may be replaced in place.
   */
  const isProtectedNonKeylessDir = (dir: string): boolean => {
    if (hasExistingCheckpoints(dir)) return true;
    const existingReceipt = join(dir, 'receipt.json');
    if (existsSync(existingReceipt)) {
      try {
        const parsed = JSON.parse(readFileSync(existingReceipt, 'utf8')) as {
          category?: unknown;
          data?: { mode?: unknown };
          publishable?: unknown;
          cost?: { usd?: unknown };
        };
        const isOwnKeylessReceipt =
          parsed?.category === 'idf-veto-dedup-ci' &&
          parsed?.data?.mode === 'keyless' &&
          parsed?.publishable === false &&
          (parsed?.cost === undefined || parsed?.cost?.usd === 0);
        if (!isOwnKeylessReceipt) return true;
      } catch {
        return true;
      }
    }
    const existingReport = join(dir, 'report.json');
    if (existsSync(existingReport)) {
      try {
        const parsed = JSON.parse(readFileSync(existingReport, 'utf8')) as {
          schema_version?: unknown;
          mode?: unknown;
          publishable?: unknown;
        };
        const isOwnKeylessReport =
          parsed?.schema_version === REPORT_SCHEMA_VERSION &&
          parsed?.mode === 'keyless' &&
          parsed?.publishable === false;
        if (!isOwnKeylessReport) return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  const acquireOutputLock = (dir: string, payload: Record<string, unknown>): void => {
    mkdirSync(dir, { recursive: true });
    const candidate = join(dir, '.idf-veto-dedup.lock');
    try {
      writeFileSync(candidate, JSON.stringify(payload) + '\n', { encoding: 'utf8', flag: 'wx' });
      lockFilePath = candidate;
    } catch (lockErr) {
      const code = (lockErr as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new PaidArmRefusal(
          `output directory ${dir} is already claimed by another run (${candidate}); pass a fresh --output directory (or remove the stale lock manually after confirming no run is active)`,
        );
      }
      throw lockErr;
    }
  };

  const closePaidOnce = () => {
    if (!paidSession || paidClosed) return null;
    paidClosed = true;
    return paidSession.run.close();
  };

  try {
    if (opts.publishDir) {
      if (opts.keyless) {
        throw new PaidArmRefusal('--publish-dir is only permitted for publishable paid runs, never --keyless mode');
      }
      if (pathsOverlap(opts.outputDir, opts.publishDir)) {
        throw new PaidArmRefusal(
          `--output (${opts.outputDir}) and --publish-dir (${opts.publishDir}) must be disjoint directories so unredacted receipt.json and checkpoints never land in the public directory`,
        );
      }
      if (existsSync(opts.publishDir)) {
        throw new PaidArmRefusal(
          `--publish-dir (${opts.publishDir}) already exists; pass a non-existent destination path for atomic publication`,
        );
      }
    }

    dataset = loadIdfVetoDataset(opts.datasetPath);
    const datasetMatchesCommitted = dataset.dataset_sha256 === COMMITTED_DATASET_SHA256;

    if (opts.keyless) {
      if (isProtectedNonKeylessDir(opts.outputDir)) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid or foreign artifacts in ${opts.outputDir} from --keyless mode; pass a fresh --output directory`,
        );
      }
      acquireOutputLock(opts.outputDir, { pid: process.pid, started_at: startedAt, mode: 'keyless' });
      if (isProtectedNonKeylessDir(opts.outputDir)) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid or foreign artifacts in ${opts.outputDir} from --keyless mode; pass a fresh --output directory`,
        );
      }
      publishableBlockers.push('keyless_mode');
    } else {
      explicitRunId = readFlag(argv, '--budget-run-id');
      if (!explicitRunId) {
        throw new PaidArmRefusal(
          'idf-veto-dedup live mode requires explicit --budget-run-id <id> alongside --paid-window <unit> --window-cap-usd <n>',
        );
      }
      const budgetOpts = budgetOptionsFrom(argv);
      const window = requireRs1Window(argv, {
        what: 'idf-veto-dedup',
        keyless: false,
        caps: () => ledgerCaps(budgetOpts.ledgerPath, explicitRunId),
      })!;
      paidWindowUnit = window.unit;

      acquireOutputLock(opts.outputDir, {
        pid: process.pid,
        started_at: startedAt,
        mode: 'paid',
        run_id: explicitRunId,
      });

      if (
        existsSync(join(opts.outputDir, 'receipt.json')) ||
        existsSync(join(opts.outputDir, 'report.json')) ||
        hasExistingCheckpoints(opts.outputDir)
      ) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid artifacts in ${opts.outputDir}; pass a fresh --output directory (use --resume-checkpoints to resume)`,
        );
      }

      if (!datasetMatchesCommitted) {
        publishableBlockers.push('non_canonical_dataset_sha256');
      }
      if (!DEFAULT_EMBEDDING_MODELS.every(id => opts.models.includes(id))) {
        publishableBlockers.push('incomplete_model_roster');
      }

      for (const id of opts.models) {
        const spec = EMBEDDING_MODEL_SPECS[id];
        const rawBase =
          spec.provider === 'voyage'
            ? (process.env.VOYAGE_BASE_URL ?? spec.defaultBaseUrl)
            : (process.env.OPENAI_BASE_URL ?? spec.defaultBaseUrl);
        const checked = assertSecureProviderBaseUrl(rawBase, `${spec.provider.toUpperCase()}_BASE_URL`);
        providerOrigins[spec.provider] = checked.origin;
        if (checked.isLoopback) {
          if (!opts.allowLoopbackTest) {
            throw new PaidArmRefusal(
              `${spec.provider.toUpperCase()}_BASE_URL points to loopback (${checked.origin}), which budget-ledger cannot meter; pass --allow-loopback-test only for offline local test servers`,
            );
          }
          publishableBlockers.push(`loopback_${spec.provider}_base_url`);
        } else if (paidProvider(checked.url.hostname) !== spec.provider) {
          publishableBlockers.push(`unmetered_${spec.provider}_base_url`);
        }
        if (!process.env[spec.envKey]?.trim()) {
          throw new Error(`${spec.id} live embedding requires ${spec.envKey} to be set`);
        }
      }
      if (opts.publishDir && publishableBlockers.length > 0) {
        throw new PaidArmRefusal(
          `refusing paid run with --publish-dir because publishable blockers are already known: ${publishableBlockers.join(', ')}`,
        );
      }

      paidSession = startPaidRun('idf-veto-dedup', {
        ...budgetOpts,
        runId: explicitRunId,
        programCapMaxUsd: window.cap_usd,
        estimateUsd: estimateLiveSpendUsd(opts.models),
      });
    }

    const embedders: Embedder[] = opts.models.map(id =>
      opts.keyless
        ? createKeylessEmbedder(EMBEDDING_MODEL_SPECS[id])
        : createLiveEmbedder(EMBEDDING_MODEL_SPECS[id], { allowUnmeteredLoopbackTest: opts.allowLoopbackTest }),
    );

    const report = await runIdfVetoBenchmark({
      dataset,
      embedders,
      mode: opts.keyless ? 'keyless' : 'paid',
      benchmarkVersion: BENCHMARK_VERSION,
      gbrainVersion: product.version ?? 'unknown',
      gbrainPin: product.declared_pin ?? 'unknown',
      ...(explicitRunId ? { sourceRunId: explicitRunId } : {}),
      ...(opts.keyless ? {} : { checkpointDir: join(opts.outputDir, 'checkpoints') }),
      ...(opts.resumeCheckpointsDir ? { resumeCheckpointsDir: opts.resumeCheckpointsDir } : {}),
      ...(Object.keys(providerOrigins).length > 0 ? { providerOrigins } : {}),
      onCheckpointBlocker: blocker => {
        checkpointBlockers.add(blocker);
      },
      onEmbeddingsResumed: (modelId, sourceRunIds) => {
        resumedModels.push(modelId);
        anyResumedCheckpoint = true;
        if (sourceRunIds.length > 0) resumedSourceRunIds[modelId] = [...sourceRunIds];
      },
    });

    const finishedAt = new Date().toISOString();
    const paidSummary = closePaidOnce();
    for (const b of checkpointBlockers) publishableBlockers.push(b);
    if (!opts.keyless && anyResumedCheckpoint) {
      publishableBlockers.push('cost_from_resumed_runs_not_included');
    }
    if (!opts.keyless && (!paidSummary || paidSummary.requests <= 0) && resumedModels.length === 0) {
      publishableBlockers.push('zero_paid_ledger_requests');
    }
    const publishable = !opts.keyless && publishableBlockers.length === 0;
    report.publishable = publishable;
    report.publishable_blockers = [...publishableBlockers];

    mkdirSync(opts.outputDir, { recursive: true });
    const reportPath = join(opts.outputDir, 'report.json');
    writeScrubbedJson(reportPath, report);
    const reportSha256 = createHash('sha256').update(readFileSync(reportPath, 'utf8'), 'utf8').digest('hex');

    const costBlock = paidSummary
      ? { cost: receiptCost(paidSummary), delivered_tokens: null }
      : noModelSpend('keyless deterministic dry-run (synthetic embeddings; zero provider requests)');

    const receiptVerdict = opts.keyless
      ? (report.unconditional_rule_summary.step1_gate.meets_distinct_bar_step1_targeted &&
          report.unconditional_rule_summary.step1_gate.meets_paraphrase_bar
          ? 'pass'
          : 'fail')
      : (publishable ? 'pass' : 'fail');

    const receipt: Receipt = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: opts.keyless ? 'idf-veto-dedup-ci' : 'idf-veto-dedup',
      run_status: 'completed',
      verdict: receiptVerdict,
      n_total: dataset.counts.pairs_total * opts.models.length,
      n_scored: dataset.counts.pairs_total * opts.models.length,
      completion_rate: 1,
      errors: [],
      publishable,
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? 'unknown',
      resolved_config: {
        mode: opts.keyless ? 'keyless' : 'paid',
        models: opts.models,
        max_df_sweep: [...MAX_DF_SWEEP],
        min_corpus_n: DEFAULT_MIN_CORPUS_N,
        dataset_matches_committed: datasetMatchesCommitted,
        ...(Object.keys(providerOrigins).length > 0 ? { provider_origins: providerOrigins } : {}),
        ...(resumedModels.length > 0 ? { resumed_models: resumedModels } : {}),
        ...(Object.keys(resumedSourceRunIds).length > 0 ? { resumed_source_run_ids: resumedSourceRunIds } : {}),
        ...(publishableBlockers.length > 0 ? { publishable_blockers: publishableBlockers } : {}),
        ...(paidWindowUnit ? { paid_window: paidWindowUnit } : {}),
      },
      hashes: {
        dataset_sha256: dataset.dataset_sha256,
        report_sha256: reportSha256,
      },
      started_at: startedAt,
      finished_at: finishedAt,
      ...costBlock,
      data: {
        mode: report.mode,
        dataset_sha256: report.dataset_sha256,
        dataset_matches_committed: datasetMatchesCommitted,
        dataset_counts: report.dataset_counts,
        live_gbrain_thresholds: report.live_gbrain_thresholds,
        unconditional_arms: {
          arm1_distinct_preservation: report.unconditional_rule_summary.arms.arm1_baseline.distinct_preservation.rate,
          arm2_distinct_preservation:
            report.unconditional_rule_summary.arms.arm2_narrow_technical.distinct_preservation.rate,
          arm3_distinct_preservation: report.unconditional_rule_summary.arms.arm3_step1_full.distinct_preservation.rate,
          arm3_step1_targeted_preservation:
            report.unconditional_rule_summary.arms.arm3_step1_full.distinct_step1_targeted_preservation.rate,
          arm3_paraphrase_false_veto: report.unconditional_rule_summary.arms.arm3_step1_full.paraphrase_false_veto.rate,
          arm4_df2_distinct_preservation:
            report.unconditional_rule_summary.arms.arm4_corpus_df_2.distinct_preservation.rate,
          arm4_df2_paraphrase_false_veto:
            report.unconditional_rule_summary.arms.arm4_corpus_df_2.paraphrase_false_veto.rate,
        },
        overall_verdict: report.overall_verdict,
      },
    };
    const receiptPath = join(opts.outputDir, 'receipt.json');
    writeReceipt(receiptPath, receipt);
    writeFileSync(join(opts.outputDir, 'summary.md'), renderSummaryMarkdown(report, { reportSha256 }), 'utf8');
    if (opts.publishDir) {
      publishBenchmarkArtifacts({ runDir: opts.outputDir, publishDir: opts.publishDir });
    }

    process.stdout.write(
      `idf-veto-dedup (${report.mode}): completed ${opts.models.length} model(s), ${dataset.counts.pairs_total} pairs/model, step1=${report.overall_verdict.step1_recommended_action}, step2=${report.overall_verdict.step2_recommended_action} -> ${receiptPath}\n`,
    );
    return 0;
  } catch (err) {
    if (isGovernanceRefusalError(err)) {
      process.stderr.write(`REFUSED: ${err.message}\n`);
      return 2;
    }
    if (err instanceof IdfVetoDatasetValidationError) {
      process.stderr.write(`ERROR: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    if (paidSession) {
      paidSession.guard.uninstall();
      closePaidOnce();
    }
    if (lockFilePath && existsSync(lockFilePath)) {
      try {
        unlinkSync(lockFilePath);
      } catch {
        /* ignore lock cleanup failure */
      }
    }
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}

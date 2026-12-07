/**
 * Loader and validator for the sb2-02 Near-Duplicate IDF-Veto Rare-Word & Paraphrase Accuracy dataset.
 *
 * Schema invariants enforced on every load:
 *   - Exact 250 evaluation pairs:
 *       * 120 distinct pairs across 8 strata (technical_identifier: 20, version_identifier: 12,
 *         signed_number: 12, comparison_operator: 14, aligned_slot_label: 12,
 *         mid_sentence_proper_noun: 24, lowercase_rare_word: 14, sentence_initial_proper_noun: 12)
 *       * 110 true-paraphrase pairs across 5 strata (ordinary_prose_paraphrase: 35,
 *         hyphenated_english_compound: 20, common_acronym_and_slash_prose: 15,
 *         shared_proper_noun_paraphrase: 25, title_case_paraphrase: 15)
 *       * 20 common-word negative controls (common_word_negative_control: 20)
 *   - Exact 600 unique synthetic background facts (>= 500) with realistic high DF for common tools
 *     and common-word control tokens so Arm 4 corpus-DF rarity decay is evaluated honestly.
 *   - Deterministic canonical SHA-256 dataset digest verification.
 *   - Public-safety & R79/R133 hygiene checks (no personal identifiers, no spend/budget strings,
 *     no disallowed fixture names).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const IDF_VETO_DEDUP_SCHEMA_VERSION = 'idf-veto-dedup/v1' as const;

/** Canonical SHA-256 digest of the committed dataset.json (pinned so paid runs detect custom/edited corpora). */
export const COMMITTED_DATASET_SHA256 = '754dea54f7c6adead0198394ef14c3e37512e013acdf17831eb0908dafeaebb2' as const;

export const DISTINCT_STRATA = [
  'technical_identifier',
  'version_identifier',
  'signed_number',
  'comparison_operator',
  'aligned_slot_label',
  'mid_sentence_proper_noun',
  'lowercase_rare_word',
  'sentence_initial_proper_noun',
] as const;

export type DistinctStratum = (typeof DISTINCT_STRATA)[number];

export const STEP1_TARGETED_STRATA: readonly DistinctStratum[] = [
  'technical_identifier',
  'version_identifier',
  'signed_number',
  'comparison_operator',
  'aligned_slot_label',
  'mid_sentence_proper_noun',
];

export const STEP2_GAP_STRATA: readonly DistinctStratum[] = [
  'lowercase_rare_word',
  'sentence_initial_proper_noun',
];

export const PARAPHRASE_STRATA = [
  'ordinary_prose_paraphrase',
  'hyphenated_english_compound',
  'common_acronym_and_slash_prose',
  'shared_proper_noun_paraphrase',
  'title_case_paraphrase',
] as const;

export type ParaphraseStratum = (typeof PARAPHRASE_STRATA)[number];

export const NEGATIVE_CONTROL_STRATA = ['common_word_negative_control'] as const;
export type NegativeControlStratum = (typeof NEGATIVE_CONTROL_STRATA)[number];

export type PairClass = 'distinct' | 'true_paraphrase' | 'negative_control';
export type PairStratum = DistinctStratum | ParaphraseStratum | NegativeControlStratum;

export const EXPECTED_STRATUM_COUNTS: Readonly<Record<PairStratum, number>> = Object.freeze({
  technical_identifier: 20,
  version_identifier: 12,
  signed_number: 12,
  comparison_operator: 14,
  aligned_slot_label: 12,
  mid_sentence_proper_noun: 24,
  lowercase_rare_word: 14,
  sentence_initial_proper_noun: 12,
  ordinary_prose_paraphrase: 35,
  hyphenated_english_compound: 20,
  common_acronym_and_slash_prose: 15,
  shared_proper_noun_paraphrase: 25,
  title_case_paraphrase: 15,
  common_word_negative_control: 20,
});

export const EXPECTED_COUNTS = Object.freeze({
  pairs_total: 250,
  distinct_pairs: 120,
  true_paraphrase_pairs: 110,
  negative_control_pairs: 20,
  background_facts: 600,
});

export const DEFAULT_DATASET_PATH = join(import.meta.dir, 'dataset.json');

export interface IdfVetoPair {
  id: string;
  class: PairClass;
  stratum: PairStratum;
  entity: string;
  domain: string;
  claim_a: string;
  claim_b: string;
  notes: string;
}

export interface BackgroundFact {
  id: string;
  domain: string;
  entity: string;
  fact: string;
}

export interface IdfVetoDataset {
  schema_version: typeof IDF_VETO_DEDUP_SCHEMA_VERSION;
  name: string;
  description: string;
  dataset_sha256: string;
  counts: {
    pairs_total: number;
    distinct_pairs: number;
    true_paraphrase_pairs: number;
    negative_control_pairs: number;
    background_facts: number;
    strata: Record<PairStratum, number>;
  };
  pairs: IdfVetoPair[];
  background_corpus: BackgroundFact[];
}

export class IdfVetoDatasetValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `invalid idf-veto-dedup dataset (${problems.length} issue${problems.length === 1 ? '' : 's'}): ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? ` (+${problems.length - 8} more)` : ''}`,
    );
    this.name = 'IdfVetoDatasetValidationError';
  }
}

/** SHA-256 digests of lowercased fixture names disallowed in public synthetic corpora. */
export const BLOCKED_FIXTURE_NAME_DIGESTS: ReadonlySet<string> = new Set([
  'a1df6dffb5e4869e2f750c4121219699b9f6d748d16b7118494d1f7dcf1585e5',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const R79_SPEND_RE = /\$\s?\d|\b(?:usd|budget)\b/i;

const DISTINCT_STRATUM_SET = new Set<string>(DISTINCT_STRATA);
const PARAPHRASE_STRATUM_SET = new Set<string>(PARAPHRASE_STRATA);
const NEGATIVE_CONTROL_STRATUM_SET = new Set<string>(NEGATIVE_CONTROL_STRATA);

/** High-DF tokens expected in background_corpus so Arm 4 rarity decay and negative controls are tested honestly. */
export const EXPECTED_HIGH_DF_BACKGROUND_TOKENS: readonly string[] = [
  'postgres',
  'sqlite',
  'redis',
  'stripe',
  'adyen',
  'lisbon',
  'porto',
  'frankfurt',
  'dublin',
  'approved',
  'rejected',
  'email',
  'phone',
  'buyer',
  'seller',
];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic sorted-key JSON encoding over dataset content (excluding the digest itself). */
export function canonicalDatasetPayload(dataset: {
  schema_version: string;
  pairs: readonly IdfVetoPair[];
  background_corpus: readonly BackgroundFact[];
}): string {
  return JSON.stringify(
    canonicalValue({
      schema_version: dataset.schema_version,
      pairs: dataset.pairs,
      background_corpus: dataset.background_corpus,
    }),
  );
}

/** Compute the deterministic SHA-256 hex digest of a dataset's canonical content. */
export function computeDatasetSha256(dataset: {
  schema_version: string;
  pairs: readonly IdfVetoPair[];
  background_corpus: readonly BackgroundFact[];
}): string {
  return sha256Hex(canonicalDatasetPayload(dataset));
}

/** Returns SHA-256 digests of any blocked synthetic fixture name tokens found in text. */
export function findBlockedFixtureTokens(text: string): string[] {
  const hits: string[] = [];
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  for (const word of words) {
    const digest = sha256Hex(word);
    if (BLOCKED_FIXTURE_NAME_DIGESTS.has(digest)) {
      hits.push(digest);
    }
  }
  return hits;
}

function checkTextSafety(label: string, text: string, problems: string[]): void {
  if (EMAIL_RE.test(text)) problems.push(`${label}: contains email-like personal identifier`);
  if (SSN_RE.test(text)) problems.push(`${label}: contains SSN-like personal identifier`);
  if (PHONE_RE.test(text)) problems.push(`${label}: contains phone-number-like personal identifier`);
  if (R79_SPEND_RE.test(text)) problems.push(`${label}: contains disallowed spend/currency token`);
  const blocked = findBlockedFixtureTokens(text);
  if (blocked.length > 0) {
    problems.push(`${label}: contains disallowed fixture name token (digest ${blocked[0]!.slice(0, 12)})`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stratumMatchesClass(pairClass: PairClass, stratum: string): boolean {
  if (pairClass === 'distinct') return DISTINCT_STRATUM_SET.has(stratum);
  if (pairClass === 'true_paraphrase') return PARAPHRASE_STRATUM_SET.has(stratum);
  return NEGATIVE_CONTROL_STRATUM_SET.has(stratum);
}

/** Validate a parsed dataset object against all schema, count, stratum, safety, DF, and SHA-256 invariants. */
export function validateIdfVetoDataset(raw: unknown): IdfVetoDataset {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new IdfVetoDatasetValidationError(['dataset root must be a JSON object']);
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema_version !== IDF_VETO_DEDUP_SCHEMA_VERSION) {
    problems.push(
      `schema_version must be "${IDF_VETO_DEDUP_SCHEMA_VERSION}" (got ${JSON.stringify(obj.schema_version)})`,
    );
  }
  if (!isNonEmptyString(obj.name)) problems.push('name must be a non-empty string');
  if (!isNonEmptyString(obj.description)) problems.push('description must be a non-empty string');
  else checkTextSafety('description', obj.description, problems);

  if (typeof obj.dataset_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.dataset_sha256)) {
    problems.push('dataset_sha256 must be a 64-char lowercase hex SHA-256 digest');
  }

  const pairsRaw = Array.isArray(obj.pairs) ? obj.pairs : null;
  const bgRaw = Array.isArray(obj.background_corpus) ? obj.background_corpus : null;
  if (!pairsRaw) problems.push('pairs must be an array');
  if (!bgRaw) problems.push('background_corpus must be an array');
  if (!pairsRaw || !bgRaw) throw new IdfVetoDatasetValidationError(problems);

  const pairIds = new Set<string>();
  const seenPairs = new Set<string>();
  const classCounts: Record<PairClass, number> = {
    distinct: 0,
    true_paraphrase: 0,
    negative_control: 0,
  };
  const stratumCounts: Record<string, number> = {};

  for (let i = 0; i < pairsRaw.length; i++) {
    const entry = pairsRaw[i];
    const prefix = `pairs[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${prefix}: must be an object`);
      continue;
    }
    const p = entry as Record<string, unknown>;

    const id = isNonEmptyString(p.id) ? p.id : '';
    if (!id) problems.push(`${prefix}.id: must be a non-empty string`);
    else if (pairIds.has(id)) problems.push(`${prefix}.id: duplicate id "${id}"`);
    else pairIds.add(id);

    const pairClass = p.class;
    if (pairClass !== 'distinct' && pairClass !== 'true_paraphrase' && pairClass !== 'negative_control') {
      problems.push(`${prefix}.class: invalid class ${JSON.stringify(pairClass)}`);
    } else {
      classCounts[pairClass]++;
      const stratum = p.stratum;
      if (!isNonEmptyString(stratum) || !stratumMatchesClass(pairClass, stratum)) {
        problems.push(`${prefix}.stratum: invalid stratum ${JSON.stringify(stratum)} for class "${pairClass}"`);
      } else {
        stratumCounts[stratum] = (stratumCounts[stratum] ?? 0) + 1;
      }
    }

    for (const field of ['entity', 'domain', 'claim_a', 'claim_b', 'notes'] as const) {
      const val = p[field];
      if (!isNonEmptyString(val)) {
        problems.push(`${prefix}.${field}: must be a non-empty string`);
      } else {
        checkTextSafety(`${prefix}.${field}`, val, problems);
      }
    }

    if (isNonEmptyString(p.claim_a) && isNonEmptyString(p.claim_b)) {
      const aNorm = p.claim_a.trim();
      const bNorm = p.claim_b.trim();
      if (aNorm === bNorm) {
        problems.push(`${prefix}: claim_a and claim_b must differ`);
      }
      const pairKey = [aNorm.toLowerCase(), bNorm.toLowerCase()].sort().join(' || ');
      if (seenPairs.has(pairKey)) {
        problems.push(`${prefix}: duplicate claim pair`);
      }
      seenPairs.add(pairKey);
    }
  }

  const bgIds = new Set<string>();
  const bgTexts = new Set<string>();
  const bgTokenDf = new Map<string, number>();

  for (let i = 0; i < bgRaw.length; i++) {
    const entry = bgRaw[i];
    const prefix = `background_corpus[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${prefix}: must be an object`);
      continue;
    }
    const f = entry as Record<string, unknown>;
    const id = isNonEmptyString(f.id) ? f.id : '';
    if (!id) problems.push(`${prefix}.id: must be a non-empty string`);
    else if (bgIds.has(id)) problems.push(`${prefix}.id: duplicate id "${id}"`);
    else bgIds.add(id);

    for (const field of ['domain', 'entity', 'fact'] as const) {
      const val = f[field];
      if (!isNonEmptyString(val)) problems.push(`${prefix}.${field}: must be a non-empty string`);
      else checkTextSafety(`${prefix}.${field}`, val, problems);
    }

    if (isNonEmptyString(f.fact)) {
      const norm = f.fact.trim().toLowerCase();
      if (bgTexts.has(norm)) problems.push(`${prefix}: duplicate background fact text`);
      bgTexts.add(norm);
      const uniqueTokens = new Set(norm.match(/[\p{L}\p{N}]+/gu) ?? []);
      for (const tok of uniqueTokens) {
        bgTokenDf.set(tok, (bgTokenDf.get(tok) ?? 0) + 1);
      }
    }
  }

  if (pairsRaw.length !== EXPECTED_COUNTS.pairs_total) {
    problems.push(`pairs length must be ${EXPECTED_COUNTS.pairs_total} (got ${pairsRaw.length})`);
  }
  if (classCounts.distinct !== EXPECTED_COUNTS.distinct_pairs) {
    problems.push(`distinct pairs must be ${EXPECTED_COUNTS.distinct_pairs} (got ${classCounts.distinct})`);
  }
  if (classCounts.true_paraphrase !== EXPECTED_COUNTS.true_paraphrase_pairs) {
    problems.push(
      `true_paraphrase pairs must be ${EXPECTED_COUNTS.true_paraphrase_pairs} (got ${classCounts.true_paraphrase})`,
    );
  }
  if (classCounts.negative_control !== EXPECTED_COUNTS.negative_control_pairs) {
    problems.push(
      `negative_control pairs must be ${EXPECTED_COUNTS.negative_control_pairs} (got ${classCounts.negative_control})`,
    );
  }
  if (bgRaw.length !== EXPECTED_COUNTS.background_facts) {
    problems.push(`background_corpus length must be ${EXPECTED_COUNTS.background_facts} (got ${bgRaw.length})`);
  }

  for (const [stratum, expected] of Object.entries(EXPECTED_STRATUM_COUNTS)) {
    const actual = stratumCounts[stratum] ?? 0;
    if (actual !== expected) {
      problems.push(`stratum "${stratum}" count must be ${expected} (got ${actual})`);
    }
  }

  for (const tok of EXPECTED_HIGH_DF_BACKGROUND_TOKENS) {
    const df = bgTokenDf.get(tok) ?? 0;
    if (df < 6) {
      problems.push(`background_corpus token "${tok}" must have DF >= 6 for realistic rarity-decay evaluation (got ${df})`);
    }
  }

  const counts = obj.counts as Record<string, unknown> | undefined;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) {
    problems.push('counts block missing');
  } else {
    for (const [k, expected] of Object.entries(EXPECTED_COUNTS)) {
      if (counts[k] !== expected) {
        problems.push(`counts.${k} must be ${expected} (got ${JSON.stringify(counts[k])})`);
      }
    }
    const strataBlock = counts.strata as Record<string, unknown> | undefined;
    if (!strataBlock || typeof strataBlock !== 'object' || Array.isArray(strataBlock)) {
      problems.push('counts.strata block missing');
    } else {
      for (const [stratum, expected] of Object.entries(EXPECTED_STRATUM_COUNTS)) {
        if (strataBlock[stratum] !== expected) {
          problems.push(`counts.strata.${stratum} must be ${expected} (got ${JSON.stringify(strataBlock[stratum])})`);
        }
      }
    }
  }

  if (problems.length === 0) {
    const dataset = obj as unknown as IdfVetoDataset;
    const expectedSha = computeDatasetSha256(dataset);
    if (dataset.dataset_sha256 !== expectedSha) {
      problems.push(`dataset_sha256 mismatch: file declares ${dataset.dataset_sha256}, computed ${expectedSha}`);
    }
  }

  if (problems.length > 0) {
    throw new IdfVetoDatasetValidationError(problems);
  }

  return obj as unknown as IdfVetoDataset;
}

/** Load and validate the committed idf-veto-dedup dataset from disk. */
export function loadIdfVetoDataset(path = DEFAULT_DATASET_PATH): IdfVetoDataset {
  const rawText = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new IdfVetoDatasetValidationError([
      `failed to parse JSON at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  return validateIdfVetoDataset(parsed);
}

/** Extract all unique claim texts (deduplicated preserving deterministic order) for batched embedding. */
export function extractUniqueClaimTexts(dataset: IdfVetoDataset): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of dataset.pairs) {
    for (const text of [p.claim_a, p.claim_b]) {
      if (!seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
  }
  return out;
}

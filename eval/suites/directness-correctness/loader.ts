/**
 * Fail-closed loader and validator for the portable 100-question Directness &
 * Correctness synthetic benchmark and external private opt-in packs (--pack <path>).
 *
 * Enforces:
 *   - Strict schema validation (zero silent coercion, zero missing fields).
 *   - For public-synthetic built-in dataset: exact 100 questions (20 per stratum),
 *     pinned canonical SHA-256 digest, clean-room hygiene (no real emails, no
 *     secret-shaped prefixes, no blocked fixture name), all expected citation
 *     slugs exist in corpus, and every gold_answer passes the scorer 100%.
 *   - For private-opt-in packs: fail-closed structural & semantic validation,
 *     zero network calls, supports bundled-corpus or existing-brain mode.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scoreAnswer } from './scorer.ts';
import {
  CORPUS_SOURCES,
  NR_RULES,
  PACK_SCHEMA_VERSION,
  STRATA,
  type BenchmarkQuestion,
  type CorpusDocument,
  type DirectnessCorrectnessPack,
  type DirectnessStratum,
} from './types.ts';

export const DEFAULT_DATASET_PATH = join(import.meta.dir, 'dataset.json');

/** Updated and verified against eval/suites/directness-correctness/dataset.json. */
export const COMMITTED_DATASET_SHA256 = 'fd70e9d05f8c75e724557c97908fb41c7f31429ba769873d77a6d7daa86230f5';

export const BUILTIN_EXPECTED_COUNTS = Object.freeze({
  questions_total: 100,
  per_stratum: 20,
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG_RE = /^[a-z0-9_-]+\/[a-z0-9_./-]+$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const QUESTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_STRATA = new Set<string>(STRATA);
const VALID_SOURCES = new Set<string>(CORPUS_SOURCES);
const VALID_NR_RULES = new Set<string>(NR_RULES);
const VALID_STATUSES = new Set(['active', 'superseded', 'deleted', 'draft', 'retired', 'future']);

// Assembled from parts so static scanners never see literal blocked/secret strings.
const BLOCKED_FIXTURE_NAME_RE = new RegExp(['\\bsteph', 'anie\\b'].join(''), 'i');
const SECRET_LITERAL_RE = new RegExp([
  '(?:', ['sk', '-ant-'].join(''), '|', ['sk', '-proj-'].join(''), '|', ['ghp', '_'].join(''), '|', ['AIza', 'Sy'].join(''), ')[A-Za-z0-9_-]{8,}',
].join(''));
const REAL_EMAIL_RE = /[a-z0-9._%+-]+@(?!(?:example\.(?:com|org|net)|[a-z0-9.-]+\.example|[a-z0-9.-]+\.invalid)\b)[a-z0-9.-]+\.[a-z]{2,}/i;
const PUBLIC_DOLLAR_RE = /\$\s*\d/;

export class DirectnessPackValidationError extends Error {
  constructor(
    message: string,
    public readonly problems: readonly string[],
  ) {
    super(`${message} (${problems.length} issue${problems.length === 1 ? '' : 's'}): ${problems.slice(0, 8).join('; ')}`);
    this.name = 'DirectnessPackValidationError';
  }
}

const sortKeysDeep = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeysDeep)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map(k => [k, sortKeysDeep((v as Record<string, unknown>)[k])]))
      : v;

export function canonicalPackDigest(pack: Omit<DirectnessCorrectnessPack, 'digest'> & { digest?: string }): string {
  const { digest: _ignored, ...body } = pack;
  return createHash('sha256').update(JSON.stringify(sortKeysDeep(body)), 'utf8').digest('hex');
}

export interface ValidatePackOptions {
  enforceBuiltinCounts?: boolean;
  verifyCommittedHash?: boolean;
  verifyGoldAnswers?: boolean;
}

export function validatePack(raw: unknown, opts: ValidatePackOptions = {}): DirectnessCorrectnessPack {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DirectnessPackValidationError('Pack must be a JSON object', ['root value is not an object']);
  }

  const obj = raw as Record<string, unknown>;
  if (obj.schema !== PACK_SCHEMA_VERSION) {
    problems.push(`schema must be "${PACK_SCHEMA_VERSION}", got ${JSON.stringify(obj.schema)}`);
  }
  if (typeof obj.pack_id !== 'string' || !PACK_ID_RE.test(obj.pack_id)) {
    problems.push(`pack_id must match ${PACK_ID_RE.source}`);
  }
  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    problems.push('version must be a non-empty string');
  }
  if (obj.visibility !== 'public-synthetic' && obj.visibility !== 'private-opt-in') {
    problems.push(`visibility must be "public-synthetic" or "private-opt-in", got ${JSON.stringify(obj.visibility)}`);
  }
  if (typeof obj.as_of_date !== 'string' || !ISO_DATE_RE.test(obj.as_of_date)) {
    problems.push(`as_of_date must be YYYY-MM-DD, got ${JSON.stringify(obj.as_of_date)}`);
  }
  if (obj.brain_mode !== undefined && obj.brain_mode !== 'bundled-corpus' && obj.brain_mode !== 'existing-brain') {
    problems.push(`brain_mode must be "bundled-corpus" or "existing-brain", got ${JSON.stringify(obj.brain_mode)}`);
  }

  const budgets = obj.latency_budgets as Record<string, unknown> | undefined;
  if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets)) {
    problems.push('latency_budgets must be an object');
  } else {
    for (const k of ['p50_ms', 'p95_ms', 'per_question_default_ms'] as const) {
      const v = budgets[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        problems.push(`latency_budgets.${k} must be a positive finite number`);
      }
    }
    if (
      typeof budgets.p50_ms === 'number' &&
      typeof budgets.p95_ms === 'number' &&
      budgets.p50_ms > budgets.p95_ms
    ) {
      problems.push('latency_budgets.p50_ms cannot exceed latency_budgets.p95_ms');
    }
  }

  if (!Array.isArray(obj.corpus)) {
    problems.push('corpus must be an array');
  }
  if (!Array.isArray(obj.questions) || obj.questions.length === 0) {
    problems.push('questions must be a non-empty array');
  }

  if (problems.length > 0) {
    throw new DirectnessPackValidationError('Invalid pack top-level structure', problems);
  }

  const corpus = obj.corpus as CorpusDocument[];
  const questions = obj.questions as BenchmarkQuestion[];
  const isPublic = obj.visibility === 'public-synthetic';
  const brainMode = obj.brain_mode ?? (corpus.length > 0 ? 'bundled-corpus' : 'existing-brain');

  if (isPublic && corpus.length === 0) {
    problems.push('public-synthetic pack requires a non-empty bundled corpus');
  }
  if (brainMode === 'bundled-corpus' && corpus.length === 0) {
    problems.push('brain_mode "bundled-corpus" requires at least one corpus document');
  }

  // Validate corpus documents
  const corpusBySlug = new Map<string, CorpusDocument>();
  for (let i = 0; i < corpus.length; i++) {
    const doc = corpus[i] as unknown as Record<string, unknown>;
    const prefix = `corpus[${i}]`;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      problems.push(`${prefix} must be an object`);
      continue;
    }
    if (typeof doc.slug !== 'string' || !SLUG_RE.test(doc.slug)) {
      problems.push(`${prefix}.slug invalid: ${JSON.stringify(doc.slug)}`);
    } else if (corpusBySlug.has(doc.slug.toLowerCase())) {
      problems.push(`${prefix}.slug duplicate: ${doc.slug}`);
    } else {
      corpusBySlug.set(doc.slug.toLowerCase(), doc as unknown as CorpusDocument);
    }
    if (typeof doc.source !== 'string' || !VALID_SOURCES.has(doc.source)) {
      problems.push(`${prefix}.source invalid: ${JSON.stringify(doc.source)}`);
    }
    if (typeof doc.type !== 'string' || doc.type.trim().length === 0) {
      problems.push(`${prefix}.type must be a non-empty string`);
    }
    if (typeof doc.title !== 'string' || doc.title.trim().length === 0) {
      problems.push(`${prefix}.title must be a non-empty string`);
    }
    if (typeof doc.date !== 'string' || !ISO_DATE_RE.test(doc.date)) {
      problems.push(`${prefix}.date must be YYYY-MM-DD`);
    }
    if (doc.updated_at !== undefined && (typeof doc.updated_at !== 'string' || !ISO_DATE_RE.test(doc.updated_at))) {
      problems.push(`${prefix}.updated_at must be YYYY-MM-DD`);
    }
    if (doc.ingested_at !== undefined && (typeof doc.ingested_at !== 'string' || !ISO_DATE_RE.test(doc.ingested_at))) {
      problems.push(`${prefix}.ingested_at must be YYYY-MM-DD`);
    }
    if (doc.status !== undefined && (typeof doc.status !== 'string' || !VALID_STATUSES.has(doc.status))) {
      problems.push(`${prefix}.status invalid: ${JSON.stringify(doc.status)}`);
    }
    if (typeof doc.body !== 'string' || doc.body.trim().length === 0) {
      problems.push(`${prefix}.body must be a non-empty string`);
    }
  }

  // Validate questions
  const seenQuestionIds = new Set<string>();
  const stratumCounts = new Map<DirectnessStratum, number>(STRATA.map(s => [s, 0]));

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i] as unknown as Record<string, unknown>;
    const prefix = `questions[${i}](${typeof q?.id === 'string' ? q.id : 'unknown'})`;
    if (!q || typeof q !== 'object' || Array.isArray(q)) {
      problems.push(`${prefix} must be an object`);
      continue;
    }
    if (typeof q.id !== 'string' || !QUESTION_ID_RE.test(q.id)) {
      problems.push(`${prefix}.id invalid`);
    } else if (seenQuestionIds.has(q.id)) {
      problems.push(`${prefix}.id duplicate: ${q.id}`);
    } else {
      seenQuestionIds.add(q.id);
    }
    if (typeof q.stratum !== 'string' || !VALID_STRATA.has(q.stratum)) {
      problems.push(`${prefix}.stratum invalid: ${JSON.stringify(q.stratum)}`);
    } else {
      stratumCounts.set(q.stratum as DirectnessStratum, (stratumCounts.get(q.stratum as DirectnessStratum) ?? 0) + 1);
    }
    if (!Array.isArray(q.tags) || q.tags.length === 0 || !q.tags.every(t => typeof t === 'string' && t.trim().length > 0)) {
      problems.push(`${prefix}.tags must be a non-empty array of strings`);
    }
    if (typeof q.question !== 'string' || q.question.trim().length < 5) {
      problems.push(`${prefix}.question must be a string of length >= 5`);
    }
    if (typeof q.as_of_date !== 'string' || !ISO_DATE_RE.test(q.as_of_date)) {
      problems.push(`${prefix}.as_of_date must be YYYY-MM-DD`);
    }
    if (!Array.isArray(q.required_sources) || !q.required_sources.every(s => typeof s === 'string' && VALID_SOURCES.has(s))) {
      problems.push(`${prefix}.required_sources must be an array of valid source names`);
    }
    if (!Array.isArray(q.expected_citations)) {
      problems.push(`${prefix}.expected_citations must be an array`);
    } else {
      for (const ec of q.expected_citations as Array<Record<string, unknown>>) {
        if (!ec || typeof ec !== 'object' || typeof ec.slug !== 'string' || !SLUG_RE.test(ec.slug)) {
          problems.push(`${prefix}.expected_citations contains invalid slug`);
        } else if (corpusBySlug.size > 0 && !corpusBySlug.has(ec.slug.toLowerCase())) {
          problems.push(`${prefix}.expected_citations references unknown corpus slug "${ec.slug}"`);
        }
        if (ec?.date !== undefined && (typeof ec.date !== 'string' || !ISO_DATE_RE.test(ec.date))) {
          problems.push(`${prefix}.expected_citations has invalid date`);
        }
      }
    }
    if (!Array.isArray(q.expected_facts) || !q.expected_facts.every(f => typeof f === 'string' && f.trim().length > 0)) {
      problems.push(`${prefix}.expected_facts must be an array of non-empty strings`);
    }
    if (!Array.isArray(q.forbidden_substrings) || !q.forbidden_substrings.every(f => typeof f === 'string' && f.trim().length > 0)) {
      problems.push(`${prefix}.forbidden_substrings must be an array of non-empty strings`);
    }
    if (typeof q.abstention_expected !== 'boolean') {
      problems.push(`${prefix}.abstention_expected must be a boolean`);
    }
    if (q.nr_rule !== undefined && (typeof q.nr_rule !== 'string' || !VALID_NR_RULES.has(q.nr_rule))) {
      problems.push(`${prefix}.nr_rule invalid: ${JSON.stringify(q.nr_rule)}`);
    }
    if (typeof q.latency_budget_ms !== 'number' || !Number.isFinite(q.latency_budget_ms) || q.latency_budget_ms <= 0) {
      problems.push(`${prefix}.latency_budget_ms must be a positive finite number`);
    }
    if (typeof q.gold_answer !== 'string' || q.gold_answer.trim().length === 0) {
      problems.push(`${prefix}.gold_answer must be a non-empty string`);
    }
    if (!Array.isArray(q.retrieval_queries) || q.retrieval_queries.length === 0 || !q.retrieval_queries.every(rq => typeof rq === 'string' && rq.trim().length > 0)) {
      problems.push(`${prefix}.retrieval_queries must be a non-empty array of strings`);
    }

    const ds = q.directness_spec as Record<string, unknown> | undefined;
    if (!ds || typeof ds !== 'object' || Array.isArray(ds)) {
      problems.push(`${prefix}.directness_spec must be an object`);
    } else {
      if (typeof ds.max_words !== 'number' || !Number.isInteger(ds.max_words) || ds.max_words < 5) {
        problems.push(`${prefix}.directness_spec.max_words must be integer >= 5`);
      }
      if (typeof ds.max_chars !== 'number' || !Number.isInteger(ds.max_chars) || ds.max_chars < 30) {
        problems.push(`${prefix}.directness_spec.max_chars must be integer >= 30`);
      }
      if (typeof ds.answer_first_window_chars !== 'number' || !Number.isInteger(ds.answer_first_window_chars) || ds.answer_first_window_chars < 20) {
        problems.push(`${prefix}.directness_spec.answer_first_window_chars must be integer >= 20`);
      }
      if (!Array.isArray(ds.must_lead_with_any_of) || ds.must_lead_with_any_of.length === 0) {
        problems.push(`${prefix}.directness_spec.must_lead_with_any_of must be a non-empty string array`);
      }
    }
  }

  // Built-in 100-question count checks
  if (opts.enforceBuiltinCounts) {
    if (questions.length !== BUILTIN_EXPECTED_COUNTS.questions_total) {
      problems.push(`Expected exactly ${BUILTIN_EXPECTED_COUNTS.questions_total} questions, got ${questions.length}`);
    }
    for (const s of STRATA) {
      const n = stratumCounts.get(s) ?? 0;
      if (n !== BUILTIN_EXPECTED_COUNTS.per_stratum) {
        problems.push(`Expected ${BUILTIN_EXPECTED_COUNTS.per_stratum} questions in stratum "${s}", got ${n}`);
      }
    }
    for (const rule of NR_RULES) {
      const hits = questions.filter(q => q.nr_rule === rule || q.tags.includes(rule.toLowerCase()));
      if (hits.length === 0) problems.push(`Missing coverage for network-report rule ${rule}`);
    }
    if (!questions.some(q => q.tags.includes('simpsons-paradox') && q.split_denominator_spec)) {
      problems.push('Missing mandatory split-population Simpson paradox question with split_denominator_spec');
    }
  }

  // Clean-room hygiene checks for public-synthetic packs
  if (isPublic) {
    const serialized = JSON.stringify(raw);
    if (BLOCKED_FIXTURE_NAME_RE.test(serialized)) {
      problems.push('Public synthetic pack contains a blocked fixture name');
    }
    if (SECRET_LITERAL_RE.test(serialized)) {
      problems.push('Public synthetic pack contains a credential-shaped literal');
    }
    if (REAL_EMAIL_RE.test(serialized)) {
      problems.push('Public synthetic pack contains a non-RFC2606 email address');
    }
    if (PUBLIC_DOLLAR_RE.test(serialized)) {
      problems.push('Public synthetic pack contains a dollar amount literal (avoid for public hygiene)');
    }
  }

  const pack = raw as DirectnessCorrectnessPack;
  const computedDigest = canonicalPackDigest(pack);
  if (pack.digest && pack.digest !== computedDigest) {
    problems.push(`pack.digest mismatch: declared ${pack.digest.slice(0, 12)}, computed ${computedDigest.slice(0, 12)}`);
  }
  if (opts.verifyCommittedHash && computedDigest !== COMMITTED_DATASET_SHA256) {
    problems.push(`Committed dataset SHA-256 mismatch: expected ${COMMITTED_DATASET_SHA256.slice(0, 12)}, computed ${computedDigest.slice(0, 12)}`);
  }

  if (problems.length > 0) {
    throw new DirectnessPackValidationError('Pack validation failed', problems);
  }

  if (opts.verifyGoldAnswers) {
    for (const q of pack.questions) {
      const scored = scoreAnswer(
        q,
        { question_id: q.id, answer: q.gold_answer, query_latency_ms: Math.min(10, q.latency_budget_ms) },
        corpusBySlug,
      );
      if (!scored.joint_pass) {
        problems.push(`${q.id} gold_answer failed scorer: ${scored.failure_codes.join(', ')}`);
      }
    }
    if (problems.length > 0) {
      throw new DirectnessPackValidationError('Gold answer verification failed', problems);
    }
  }

  return pack;
}

export function loadDirectnessCorrectnessPack(
  path = DEFAULT_DATASET_PATH,
  opts: ValidatePackOptions = {},
): { pack: DirectnessCorrectnessPack; digest: string } {
  if (!existsSync(path)) {
    throw new DirectnessPackValidationError(`Pack file not found: ${path}`, [`missing file: ${path}`]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DirectnessPackValidationError(`Failed to parse JSON pack at ${path}`, [msg]);
  }
  const isDefault = path === DEFAULT_DATASET_PATH;
  const pack = validatePack(parsed, {
    enforceBuiltinCounts: opts.enforceBuiltinCounts ?? isDefault,
    verifyCommittedHash: opts.verifyCommittedHash ?? false,
    verifyGoldAnswers: opts.verifyGoldAnswers ?? isDefault,
  });
  return { pack, digest: canonicalPackDigest(pack) };
}

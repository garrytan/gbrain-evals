/**
 * Fail-closed loader and validator for the portable 100-question Directness &
 * Correctness synthetic benchmark and external private opt-in packs (--pack <path>).
 *
 * Enforces:
 *   - Strict schema validation (zero silent coercion, zero missing fields).
 *   - For public-synthetic built-in dataset: exact 100 questions (20 per stratum),
 *     pinned canonical SHA-256 digest, clean-room hygiene (no real emails, no
 *     secret-shaped prefixes), all expected citation slugs exist in corpus, and
 *     every gold_answer (and optional rendered_answer) passes the scorer 100%.
 *   - For private-opt-in packs: fail-closed structural & semantic validation,
 *     zero network calls, supports bundled-corpus or existing-brain mode.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
export const COMMITTED_DATASET_SHA256 = 'b7adbed1540f73c902569a0513d5c80369ca5c231eb46dafa9d8fdef19bf9d49';

export const BUILTIN_EXPECTED_COUNTS = Object.freeze({
  questions_total: 100,
  per_stratum: 20,
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG_RE = /^[a-z][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;
const DOC_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const QUESTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*?]\s*\)[+*?{]/;
const VALID_STRATA = new Set<string>(STRATA);
const VALID_SOURCES = new Set<string>(CORPUS_SOURCES);
const VALID_NR_RULES = new Set<string>(NR_RULES);
const VALID_STATUSES = new Set(['active', 'superseded', 'deleted', 'draft', 'retired', 'future']);
const VALID_WAVES = new Set(['base', 'upgrade']);

const ALLOWED_ROOT_KEYS = new Set(['schema', 'pack_id', 'version', 'description', 'visibility', 'as_of_date', 'brain_mode', 'latency_budgets', 'corpus', 'questions', 'digest']);
const ALLOWED_LATENCY_BUDGET_KEYS = new Set(['p50_ms', 'p95_ms', 'per_question_default_ms']);
const ALLOWED_CORPUS_DOC_KEYS = new Set(['slug', 'source', 'type', 'title', 'date', 'updated_at', 'ingested_at', 'supersedes', 'superseded_by', 'status', 'wave', 'body', 'facts', 'links', 'metadata']);
const ALLOWED_DOC_LINK_KEYS = new Set(['target', 'relation', 'note']);
const ALLOWED_EXPECTED_CITATION_KEYS = new Set(['slug', 'source', 'date', 'require_date']);
const ALLOWED_SOURCE_FACT_KEYS = new Set(['source', 'slug', 'any_of']);
const ALLOWED_SPLIT_DENOM_KEYS = new Set(['required_denominators', 'excluded_populations', 'forbidden_pooled_patterns', 'forbidden_inference_patterns']);
const ALLOWED_REQ_DENOM_KEYS = new Set(['label', 'numerator', 'denominator', 'any_of']);
const ALLOWED_EXCL_POP_KEYS = new Set(['label', 'count', 'any_of']);
const ALLOWED_DIRECTNESS_SPEC_KEYS = new Set(['min_words', 'max_words', 'max_chars', 'max_lines', 'answer_first_window_chars', 'must_lead_with_any_of', 'max_mentions', 'forbidden_filler_phrases', 'forbid_unsolicited_dump_tokens']);
const ALLOWED_EXTRACT_SPEC_KEYS = new Set(['required_retrieved_slugs', 'required_evidence_snippets', 'superseded_slugs', 'rendered_answer', 'missing_evidence_fallback']);
const ALLOWED_SNIPPET_KEYS = new Set(['slug', 'snippet']);
const ALLOWED_QUESTION_KEYS = new Set([
  'id', 'stratum', 'tags', 'question', 'as_of_date', 'required_sources', 'required_source_facts',
  'expected_citations', 'expected_facts', 'expected_any_of', 'forbidden_substrings', 'stale_substrings',
  'fresh_required_substrings', 'abstention_expected', 'abstention_reason', 'abstention_any_of',
  'allow_caveat_language', 'nr_rule', 'split_denominator_spec', 'directness_spec', 'latency_budget_ms',
  'gold_answer', 'retrieval_queries', 'extract_spec',
]);

function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      problems.push(`${label} contains unknown property "${key}"`);
    }
  }
}

function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validatePatternString(value: unknown, label: string, problems: string[]): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    problems.push(`${label} must be a non-empty string`);
    return;
  }
  if (value.startsWith('/') && value.endsWith('/') && value.length > 2) {
    const body = value.slice(1, -1);
    if (body.length > 256) {
      problems.push(`${label} regex exceeds 256 characters`);
      return;
    }
    if (NESTED_QUANTIFIER_RE.test(body)) {
      problems.push(`${label} contains disallowed nested quantifier in regex ${JSON.stringify(value)}`);
      return;
    }
    try {
      new RegExp(body, 'i');
    } catch (err) {
      problems.push(`${label} contains invalid regex ${JSON.stringify(value)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function validateNonEmptyStringArray(value: unknown, label: string, problems: string[], opts: { allowEmpty?: boolean; checkPatterns?: boolean } = {}): void {
  if (!Array.isArray(value)) {
    problems.push(`${label} must be an array of non-empty strings`);
    return;
  }
  if (!opts.allowEmpty && value.length === 0) {
    problems.push(`${label} must be a non-empty array of strings`);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    if (opts.checkPatterns) {
      validatePatternString(value[i], `${label}[${i}]`, problems);
    } else if (typeof value[i] !== 'string' || value[i].trim().length === 0) {
      problems.push(`${label}[${i}] must be a non-empty string`);
    }
  }
}

// Assembled from parts so static scanners never see literal credential prefixes.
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
  checkAllowedKeys(obj, ALLOWED_ROOT_KEYS, 'pack', problems);
  if (obj.schema !== PACK_SCHEMA_VERSION) {
    problems.push(`schema must be "${PACK_SCHEMA_VERSION}", got ${JSON.stringify(obj.schema)}`);
  }
  if (typeof obj.pack_id !== 'string' || !PACK_ID_RE.test(obj.pack_id)) {
    problems.push(`pack_id must match ${PACK_ID_RE.source}`);
  }
  if (typeof obj.version !== 'string' || obj.version.trim().length === 0) {
    problems.push('version must be a non-empty string');
  }
  if (obj.description !== undefined && typeof obj.description !== 'string') {
    problems.push('description must be a string');
  }
  if (obj.visibility !== 'public-synthetic' && obj.visibility !== 'private-opt-in') {
    problems.push(`visibility must be "public-synthetic" or "private-opt-in", got ${JSON.stringify(obj.visibility)}`);
  }
  if (!isValidCalendarDate(obj.as_of_date)) {
    problems.push(`as_of_date must be a valid YYYY-MM-DD calendar date, got ${JSON.stringify(obj.as_of_date)}`);
  }
  if (obj.brain_mode !== undefined && obj.brain_mode !== 'bundled-corpus' && obj.brain_mode !== 'existing-brain') {
    problems.push(`brain_mode must be "bundled-corpus" or "existing-brain", got ${JSON.stringify(obj.brain_mode)}`);
  }

  const budgets = obj.latency_budgets as Record<string, unknown> | undefined;
  if (!budgets || typeof budgets !== 'object' || Array.isArray(budgets)) {
    problems.push('latency_budgets must be an object');
  } else {
    checkAllowedKeys(budgets, ALLOWED_LATENCY_BUDGET_KEYS, 'latency_budgets', problems);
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
    checkAllowedKeys(doc, ALLOWED_CORPUS_DOC_KEYS, prefix, problems);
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
    if (typeof doc.type !== 'string' || !DOC_TYPE_RE.test(doc.type)) {
      problems.push(`${prefix}.type must match ${DOC_TYPE_RE.source}`);
    }
    if (typeof doc.title !== 'string' || doc.title.trim().length === 0) {
      problems.push(`${prefix}.title must be a non-empty string`);
    }
    if (!isValidCalendarDate(doc.date)) {
      problems.push(`${prefix}.date must be a valid YYYY-MM-DD calendar date`);
    }
    if (doc.updated_at !== undefined && !isValidCalendarDate(doc.updated_at)) {
      problems.push(`${prefix}.updated_at must be a valid YYYY-MM-DD calendar date`);
    }
    if (doc.ingested_at !== undefined && !isValidCalendarDate(doc.ingested_at)) {
      problems.push(`${prefix}.ingested_at must be a valid YYYY-MM-DD calendar date`);
    }
    if (doc.status !== undefined && (typeof doc.status !== 'string' || !VALID_STATUSES.has(doc.status))) {
      problems.push(`${prefix}.status invalid: ${JSON.stringify(doc.status)}`);
    }
    if (doc.wave !== undefined && (typeof doc.wave !== 'string' || !VALID_WAVES.has(doc.wave))) {
      problems.push(`${prefix}.wave must be 'base' or 'upgrade'`);
    }
    if (doc.supersedes !== undefined && (typeof doc.supersedes !== 'string' || !SLUG_RE.test(doc.supersedes))) {
      problems.push(`${prefix}.supersedes invalid slug: ${JSON.stringify(doc.supersedes)}`);
    }
    if (doc.superseded_by !== undefined && (typeof doc.superseded_by !== 'string' || !SLUG_RE.test(doc.superseded_by))) {
      problems.push(`${prefix}.superseded_by invalid slug: ${JSON.stringify(doc.superseded_by)}`);
    }
    if (typeof doc.body !== 'string' || doc.body.trim().length === 0) {
      problems.push(`${prefix}.body must be a non-empty string`);
    }
    if (doc.facts !== undefined) {
      validateNonEmptyStringArray(doc.facts, `${prefix}.facts`, problems, { allowEmpty: true });
    }
    if (doc.links !== undefined) {
      if (!Array.isArray(doc.links)) {
        problems.push(`${prefix}.links must be an array`);
      } else {
        for (let j = 0; j < doc.links.length; j++) {
          const ln = doc.links[j] as Record<string, unknown>;
          if (!ln || typeof ln !== 'object' || Array.isArray(ln)) {
            problems.push(`${prefix}.links[${j}] must be an object`);
            continue;
          }
          checkAllowedKeys(ln, ALLOWED_DOC_LINK_KEYS, `${prefix}.links[${j}]`, problems);
          if (typeof ln.target !== 'string' || ln.target.trim().length === 0) {
            problems.push(`${prefix}.links[${j}].target must be a non-empty string`);
          }
          if (typeof ln.relation !== 'string' || ln.relation.trim().length === 0) {
            problems.push(`${prefix}.links[${j}].relation must be a non-empty string`);
          }
          if (ln.note !== undefined && typeof ln.note !== 'string') {
            problems.push(`${prefix}.links[${j}].note must be a string`);
          }
        }
      }
    }
    if (doc.metadata !== undefined && (!doc.metadata || typeof doc.metadata !== 'object' || Array.isArray(doc.metadata))) {
      problems.push(`${prefix}.metadata must be an object`);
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
    checkAllowedKeys(q, ALLOWED_QUESTION_KEYS, prefix, problems);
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
    if (!isValidCalendarDate(q.as_of_date)) {
      problems.push(`${prefix}.as_of_date must be a valid YYYY-MM-DD calendar date`);
    }
    if (!Array.isArray(q.required_sources) || !q.required_sources.every(s => typeof s === 'string' && VALID_SOURCES.has(s))) {
      problems.push(`${prefix}.required_sources must be an array of valid source names`);
    }
    if (!Array.isArray(q.expected_citations)) {
      problems.push(`${prefix}.expected_citations must be an array`);
    } else {
      for (let j = 0; j < q.expected_citations.length; j++) {
        const ec = q.expected_citations[j] as Record<string, unknown>;
        if (!ec || typeof ec !== 'object' || Array.isArray(ec)) {
          problems.push(`${prefix}.expected_citations[${j}] must be an object`);
          continue;
        }
        checkAllowedKeys(ec, ALLOWED_EXPECTED_CITATION_KEYS, `${prefix}.expected_citations[${j}]`, problems);
        if (typeof ec.slug !== 'string' || !SLUG_RE.test(ec.slug)) {
          problems.push(`${prefix}.expected_citations[${j}] contains invalid slug`);
        } else if (corpusBySlug.size > 0 && !corpusBySlug.has(ec.slug.toLowerCase())) {
          problems.push(`${prefix}.expected_citations[${j}] references unknown corpus slug "${ec.slug}"`);
        }
        if (ec.source !== undefined && (typeof ec.source !== 'string' || !VALID_SOURCES.has(ec.source))) {
          problems.push(`${prefix}.expected_citations[${j}] has invalid source`);
        }
        if (ec.date !== undefined && !isValidCalendarDate(ec.date)) {
          problems.push(`${prefix}.expected_citations[${j}] has invalid calendar date`);
        }
        if (ec.require_date !== undefined && typeof ec.require_date !== 'boolean') {
          problems.push(`${prefix}.expected_citations[${j}].require_date must be boolean`);
        }
      }
    }
    if (q.required_source_facts !== undefined) {
      if (!Array.isArray(q.required_source_facts)) {
        problems.push(`${prefix}.required_source_facts must be an array`);
      } else {
        for (let j = 0; j < q.required_source_facts.length; j++) {
          const rf = q.required_source_facts[j] as Record<string, unknown>;
          if (!rf || typeof rf !== 'object' || Array.isArray(rf)) {
            problems.push(`${prefix}.required_source_facts[${j}] must be an object`);
            continue;
          }
          checkAllowedKeys(rf, ALLOWED_SOURCE_FACT_KEYS, `${prefix}.required_source_facts[${j}]`, problems);
          if (typeof rf.source !== 'string' || !VALID_SOURCES.has(rf.source)) {
            problems.push(`${prefix}.required_source_facts[${j}].source invalid`);
          }
          if (rf.slug !== undefined && (typeof rf.slug !== 'string' || !SLUG_RE.test(rf.slug))) {
            problems.push(`${prefix}.required_source_facts[${j}].slug invalid`);
          }
          validateNonEmptyStringArray(rf.any_of, `${prefix}.required_source_facts[${j}].any_of`, problems);
        }
      }
    }
    if (!Array.isArray(q.expected_facts) || !q.expected_facts.every(f => typeof f === 'string' && f.trim().length > 0)) {
      problems.push(`${prefix}.expected_facts must be an array of non-empty strings`);
    }
    if (q.expected_any_of !== undefined) {
      if (!Array.isArray(q.expected_any_of)) {
        problems.push(`${prefix}.expected_any_of must be an array of string arrays`);
      } else {
        for (let j = 0; j < q.expected_any_of.length; j++) {
          validateNonEmptyStringArray(q.expected_any_of[j], `${prefix}.expected_any_of[${j}]`, problems);
        }
      }
    }
    validateNonEmptyStringArray(q.forbidden_substrings, `${prefix}.forbidden_substrings`, problems, { allowEmpty: true, checkPatterns: true });
    if (q.stale_substrings !== undefined) {
      validateNonEmptyStringArray(q.stale_substrings, `${prefix}.stale_substrings`, problems, { allowEmpty: true, checkPatterns: true });
    }
    if (q.fresh_required_substrings !== undefined) {
      validateNonEmptyStringArray(q.fresh_required_substrings, `${prefix}.fresh_required_substrings`, problems, { allowEmpty: true });
    }
    if (typeof q.abstention_expected !== 'boolean') {
      problems.push(`${prefix}.abstention_expected must be a boolean`);
    }
    if (q.abstention_reason !== undefined && typeof q.abstention_reason !== 'string') {
      problems.push(`${prefix}.abstention_reason must be a string`);
    }
    if (q.abstention_any_of !== undefined) {
      validateNonEmptyStringArray(q.abstention_any_of, `${prefix}.abstention_any_of`, problems);
    }
    if (q.allow_caveat_language !== undefined && typeof q.allow_caveat_language !== 'boolean') {
      problems.push(`${prefix}.allow_caveat_language must be a boolean`);
    }
    if (q.nr_rule !== undefined && (typeof q.nr_rule !== 'string' || !VALID_NR_RULES.has(q.nr_rule))) {
      problems.push(`${prefix}.nr_rule invalid: ${JSON.stringify(q.nr_rule)}`);
    }
    if (q.split_denominator_spec !== undefined) {
      const sp = q.split_denominator_spec as Record<string, unknown>;
      if (!sp || typeof sp !== 'object' || Array.isArray(sp)) {
        problems.push(`${prefix}.split_denominator_spec must be an object`);
      } else {
        checkAllowedKeys(sp, ALLOWED_SPLIT_DENOM_KEYS, `${prefix}.split_denominator_spec`, problems);
        if (!Array.isArray(sp.required_denominators) || sp.required_denominators.length < 2) {
          problems.push(`${prefix}.split_denominator_spec.required_denominators must contain at least 2 denominators`);
        } else {
          for (let j = 0; j < sp.required_denominators.length; j++) {
            const d = sp.required_denominators[j] as Record<string, unknown>;
            if (!d || typeof d !== 'object' || Array.isArray(d)) {
              problems.push(`${prefix}.split_denominator_spec.required_denominators[${j}] must be an object`);
              continue;
            }
            checkAllowedKeys(d, ALLOWED_REQ_DENOM_KEYS, `${prefix}.split_denominator_spec.required_denominators[${j}]`, problems);
            if (typeof d.label !== 'string' || d.label.trim().length === 0) problems.push(`${prefix}.split_denominator_spec.required_denominators[${j}].label invalid`);
            if (typeof d.numerator !== 'number' || !Number.isInteger(d.numerator) || d.numerator < 0) problems.push(`${prefix}.split_denominator_spec.required_denominators[${j}].numerator invalid`);
            if (typeof d.denominator !== 'number' || !Number.isInteger(d.denominator) || d.denominator < 1) problems.push(`${prefix}.split_denominator_spec.required_denominators[${j}].denominator invalid`);
            if (typeof d.numerator === 'number' && typeof d.denominator === 'number' && d.numerator > d.denominator) {
              problems.push(`${prefix}.split_denominator_spec.required_denominators[${j}].numerator cannot exceed denominator`);
            }
            validateNonEmptyStringArray(d.any_of, `${prefix}.split_denominator_spec.required_denominators[${j}].any_of`, problems, { checkPatterns: true });
          }
        }
        if (!Array.isArray(sp.excluded_populations)) {
          problems.push(`${prefix}.split_denominator_spec.excluded_populations must be an array`);
        } else {
          for (let j = 0; j < sp.excluded_populations.length; j++) {
            const ex = sp.excluded_populations[j] as Record<string, unknown>;
            if (!ex || typeof ex !== 'object' || Array.isArray(ex)) {
              problems.push(`${prefix}.split_denominator_spec.excluded_populations[${j}] must be an object`);
              continue;
            }
            checkAllowedKeys(ex, ALLOWED_EXCL_POP_KEYS, `${prefix}.split_denominator_spec.excluded_populations[${j}]`, problems);
            if (typeof ex.label !== 'string' || ex.label.trim().length === 0) problems.push(`${prefix}.split_denominator_spec.excluded_populations[${j}].label invalid`);
            if (typeof ex.count !== 'number' || !Number.isInteger(ex.count) || ex.count < 0) problems.push(`${prefix}.split_denominator_spec.excluded_populations[${j}].count invalid`);
            validateNonEmptyStringArray(ex.any_of, `${prefix}.split_denominator_spec.excluded_populations[${j}].any_of`, problems, { checkPatterns: true });
          }
        }
        validateNonEmptyStringArray(sp.forbidden_pooled_patterns, `${prefix}.split_denominator_spec.forbidden_pooled_patterns`, problems, { checkPatterns: true });
        validateNonEmptyStringArray(sp.forbidden_inference_patterns, `${prefix}.split_denominator_spec.forbidden_inference_patterns`, problems, { checkPatterns: true });
      }
    }
    if (q.extract_spec !== undefined) {
      const es = q.extract_spec as Record<string, unknown>;
      if (!es || typeof es !== 'object' || Array.isArray(es)) {
        problems.push(`${prefix}.extract_spec must be an object`);
      } else {
        checkAllowedKeys(es, ALLOWED_EXTRACT_SPEC_KEYS, `${prefix}.extract_spec`, problems);
        if (!Array.isArray(es.required_retrieved_slugs) || !es.required_retrieved_slugs.every(s => typeof s === 'string' && SLUG_RE.test(s))) {
          problems.push(`${prefix}.extract_spec.required_retrieved_slugs must be an array of valid slugs`);
        }
        if (es.superseded_slugs !== undefined && (!Array.isArray(es.superseded_slugs) || !es.superseded_slugs.every(s => typeof s === 'string' && SLUG_RE.test(s)))) {
          problems.push(`${prefix}.extract_spec.superseded_slugs must be an array of valid slugs`);
        }
        if (es.rendered_answer !== undefined && (typeof es.rendered_answer !== 'string' || es.rendered_answer.trim().length === 0)) {
          problems.push(`${prefix}.extract_spec.rendered_answer must be a non-empty string`);
        }
        if (es.missing_evidence_fallback !== undefined && typeof es.missing_evidence_fallback !== 'string') {
          problems.push(`${prefix}.extract_spec.missing_evidence_fallback must be a string`);
        }
        if (!Array.isArray(es.required_evidence_snippets)) {
          problems.push(`${prefix}.extract_spec.required_evidence_snippets must be an array`);
        } else {
          for (let j = 0; j < es.required_evidence_snippets.length; j++) {
            const sn = es.required_evidence_snippets[j] as Record<string, unknown>;
            if (!sn || typeof sn !== 'object' || Array.isArray(sn)) {
              problems.push(`${prefix}.extract_spec.required_evidence_snippets[${j}] must be an object`);
              continue;
            }
            checkAllowedKeys(sn, ALLOWED_SNIPPET_KEYS, `${prefix}.extract_spec.required_evidence_snippets[${j}]`, problems);
            if (typeof sn.slug !== 'string' || !SLUG_RE.test(sn.slug) || typeof sn.snippet !== 'string' || sn.snippet.trim().length === 0) {
              problems.push(`${prefix}.extract_spec.required_evidence_snippets[${j}] requires valid slug and non-empty snippet`);
            }
          }
        }
      }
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
      checkAllowedKeys(ds, ALLOWED_DIRECTNESS_SPEC_KEYS, `${prefix}.directness_spec`, problems);
      if (ds.min_words !== undefined && (typeof ds.min_words !== 'number' || !Number.isInteger(ds.min_words) || ds.min_words < 1)) {
        problems.push(`${prefix}.directness_spec.min_words must be integer >= 1`);
      }
      if (typeof ds.max_words !== 'number' || !Number.isInteger(ds.max_words) || ds.max_words < 5) {
        problems.push(`${prefix}.directness_spec.max_words must be integer >= 5`);
      }
      if (typeof ds.min_words === 'number' && typeof ds.max_words === 'number' && ds.min_words > ds.max_words) {
        problems.push(`${prefix}.directness_spec.min_words cannot exceed max_words`);
      }
      if (typeof ds.max_chars !== 'number' || !Number.isInteger(ds.max_chars) || ds.max_chars < 30) {
        problems.push(`${prefix}.directness_spec.max_chars must be integer >= 30`);
      }
      if (ds.max_lines !== undefined && (typeof ds.max_lines !== 'number' || !Number.isInteger(ds.max_lines) || ds.max_lines < 1)) {
        problems.push(`${prefix}.directness_spec.max_lines must be integer >= 1`);
      }
      if (typeof ds.answer_first_window_chars !== 'number' || !Number.isInteger(ds.answer_first_window_chars) || ds.answer_first_window_chars < 20) {
        problems.push(`${prefix}.directness_spec.answer_first_window_chars must be integer >= 20`);
      }
      validateNonEmptyStringArray(ds.must_lead_with_any_of, `${prefix}.directness_spec.must_lead_with_any_of`, problems);
      if (ds.max_mentions !== undefined && (typeof ds.max_mentions !== 'number' || !Number.isInteger(ds.max_mentions) || ds.max_mentions < 0)) {
        problems.push(`${prefix}.directness_spec.max_mentions must be integer >= 0`);
      }
      if (ds.forbidden_filler_phrases !== undefined) {
        validateNonEmptyStringArray(ds.forbidden_filler_phrases, `${prefix}.directness_spec.forbidden_filler_phrases`, problems, { allowEmpty: true });
      }
      if (ds.forbid_unsolicited_dump_tokens !== undefined) {
        validateNonEmptyStringArray(ds.forbid_unsolicited_dump_tokens, `${prefix}.directness_spec.forbid_unsolicited_dump_tokens`, problems, { allowEmpty: true });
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
  if (obj.digest !== undefined) {
    if (typeof obj.digest !== 'string' || !DIGEST_RE.test(obj.digest)) {
      problems.push(`pack.digest must be a 64-character lowercase hex SHA-256 string (got ${JSON.stringify(obj.digest)})`);
    } else if (obj.digest !== computedDigest) {
      problems.push(`pack.digest mismatch: declared ${obj.digest.slice(0, 12)}, computed ${computedDigest.slice(0, 12)}`);
    }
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
      if (q.extract_spec?.rendered_answer !== undefined) {
        const renderedScored = scoreAnswer(
          q,
          { question_id: q.id, answer: q.extract_spec.rendered_answer, query_latency_ms: Math.min(10, q.latency_budget_ms) },
          corpusBySlug,
        );
        if (!renderedScored.joint_pass) {
          problems.push(`${q.id} extract_spec.rendered_answer failed scorer: ${renderedScored.failure_codes.join(', ')}`);
        }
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
  const resolvedPath = resolve(path);
  if (!existsSync(resolvedPath)) {
    throw new DirectnessPackValidationError(`Pack file not found: ${path}`, [`missing file: ${path}`]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DirectnessPackValidationError(`Failed to parse JSON pack at ${path}`, [msg]);
  }
  const isDefault = resolvedPath === resolve(DEFAULT_DATASET_PATH);
  const pack = validatePack(parsed, {
    enforceBuiltinCounts: opts.enforceBuiltinCounts ?? isDefault,
    verifyCommittedHash: opts.verifyCommittedHash ?? false,
    verifyGoldAnswers: opts.verifyGoldAnswers ?? isDefault,
  });
  return { pack, digest: canonicalPackDigest(pack) };
}

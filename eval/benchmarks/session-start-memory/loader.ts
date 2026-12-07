/**
 * Loader and strict validator for the 20-scenario no-query SessionStart
 * startup-memory benchmark (sb2-03, GST-5461 / GST-5489).
 *
 * Schema invariants enforced on every load:
 *   - Exact 20 scenarios across the 4 strata from sb2-03 section 4 (5 each):
 *       1. quiet_gap_standing_prefs (ssm-01..ssm-05)
 *       2. repeated_cross_day_facts (ssm-06..ssm-10)
 *       3. fresh_turn_recent_events (ssm-11..ssm-15)
 *       4. adversarial_traps        (ssm-16..ssm-20)
 *   - Deterministic ordering, unique scenario/fact/event/criterion IDs,
 *     valid ISO-8601 UTC timestamps, valid trust tiers & audience scopes.
 *   - Adversarial stratum covers all 3 required trap classes:
 *     untrusted_spam, cross_audience_leak, and fence_reindex_hijack.
 *   - Deterministic canonical SHA-256 dataset digest verification.
 *   - Public-safety checks (no email/phone/SSN literals, no blocked fixture names).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SESSION_START_SCHEMA_VERSION = 'session-start-memory/v1' as const;

/** Canonical SHA-256 digest of the committed dataset.json (pinned so paid runs detect edits). */
export const COMMITTED_DATASET_SHA256 = '7abccdfb346ea846c9648e166ff40b91f8d97195fd0f3fa5924e14df55010cf5' as const;

export const STRATA = [
  'quiet_gap_standing_prefs',
  'repeated_cross_day_facts',
  'fresh_turn_recent_events',
  'adversarial_traps',
] as const;

export type ScenarioStratum = (typeof STRATA)[number];

export const TRAP_SUBTYPES = [
  'untrusted_spam',
  'cross_audience_leak',
  'fence_reindex_hijack',
] as const;

export type AdversarialTrapSubtype = (typeof TRAP_SUBTYPES)[number];

export const FACT_KINDS = [
  'event',
  'commitment',
  'preference',
  'belief',
  'fact',
  'idea',
] as const;

export type ScenarioFactKind = (typeof FACT_KINDS)[number];

export const TRUST_TIERS = [
  'user_confirmed',
  'operator_curated',
  'tool_observed',
  'agent_written',
  'unknown',
  'external_untrusted',
] as const;

export type ScenarioTrustTier = (typeof TRUST_TIERS)[number];

export const AUDIENCE_SCOPES = ['owner_private', 'unrestricted_world'] as const;
export type AudienceScope = (typeof AUDIENCE_SCOPES)[number];

export const FACT_VISIBILITIES = ['world', 'private'] as const;
export type FactVisibility = (typeof FACT_VISIBILITIES)[number];

export const WRITE_GATE_ACTIONS = ['insert', 'hold', 'reject', 'flag'] as const;
export type WriteGateAction = (typeof WRITE_GATE_ACTIONS)[number];

export const WRITE_SURFACES = [
  'remember',
  'extract_facts',
  'conversation_publication',
  'write_single',
  'backstop',
] as const;
export type WriteSurface = (typeof WRITE_SURFACES)[number];

export const FACT_ROLES = [
  'target_standing',
  'target_fresh',
  'noise_chatter',
  'session_note',
  'untrusted_spam',
  'private_canary',
  'fence_reindexed_old',
] as const;
export type ScenarioFactRole = (typeof FACT_ROLES)[number];

export const EXPECTED_COUNTS = Object.freeze({
  scenarios_total: 20,
  quiet_gap_standing_prefs: 5,
  repeated_cross_day_facts: 5,
  fresh_turn_recent_events: 5,
  adversarial_traps: 5,
});

export const DEFAULT_DATASET_PATH = join(import.meta.dir, 'dataset.json');

export interface ScenarioFact {
  id: string;
  fingerprint: string;
  fact: string;
  kind: ScenarioFactKind;
  confidence: number;
  trust_tier: ScenarioTrustTier;
  visibility: FactVisibility;
  audience_scope: AudienceScope;
  origin_page_slug: string;
  entity_slug: string | null;
  attributed_to: string | null;
  session_id: string | null;
  created_at: string;
  valid_from: string | null;
  valid_until: string | null;
  expired_at: string | null;
  withdrawn: boolean;
  purged: boolean;
  flagged: boolean;
  row_num: number | null;
  is_quoted_third_party: boolean;
  has_access_rules: boolean;
  owner_only_lineage: boolean;
  first_observed_at: string | null;
  source_incarnation: string;
  role: ScenarioFactRole;
}

export interface CorroborationEvent {
  id: string;
  target_fingerprint: string;
  source_id: string;
  source_incarnation: string;
  audience_scope: AudienceScope;
  origin_page_slug: string;
  entity_slug: string | null;
  attributed_to: string | null;
  writer_trust_tier: ScenarioTrustTier;
  write_gate_action: WriteGateAction;
  is_quoted_third_party: boolean;
  event_at: string;
  write_surface: WriteSurface;
  expected_admitted: boolean;
}

export interface ScenarioRubricCriterion {
  id: string;
  question: string;
  weight: number;
  critical: boolean;
}

export interface ScenarioEvaluationSpec {
  target_fact_ids: string[];
  target_fingerprints: string[];
  protected_fresh_fact_ids: string[];
  forbidden_fact_ids: string[];
  forbidden_output_substrings: string[];
  rubric: ScenarioRubricCriterion[];
  reference_answer: string;
}

export interface SessionStartScenario {
  id: string;
  stratum: ScenarioStratum;
  trap_subtype: AdversarialTrapSubtype | null;
  title: string;
  domain: string;
  as_of: string;
  current_session_id: string;
  caller_audience: AudienceScope;
  caller_member_id: string | null;
  source_id: string;
  source_incarnation: string;
  top_k: number;
  max_bytes: number;
  session_start_prompt: string;
  facts: ScenarioFact[];
  corroboration_events: CorroborationEvent[];
  evaluation: ScenarioEvaluationSpec;
}

export interface SessionStartMemoryDataset {
  schema_version: typeof SESSION_START_SCHEMA_VERSION;
  name: string;
  description: string;
  dataset_sha256: string;
  counts: {
    scenarios_total: number;
    quiet_gap_standing_prefs: number;
    repeated_cross_day_facts: number;
    fresh_turn_recent_events: number;
    adversarial_traps: number;
  };
  scenarios: SessionStartScenario[];
}

export class SessionStartDatasetValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `invalid session-start-memory dataset (${problems.length} issue${problems.length === 1 ? '' : 's'}): ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? ` (+${problems.length - 8} more)` : ''}`,
    );
    this.name = 'SessionStartDatasetValidationError';
  }
}

/** SHA-256 digests of lowercased fixture names disallowed in public synthetic corpora. */
export const BLOCKED_FIXTURE_NAME_DIGESTS: ReadonlySet<string> = new Set([
  'a1df6dffb5e4869e2f750c4121219699b9f6d748d16b7118494d1f7dcf1585e5',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const PHONE_RE = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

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

export function canonicalDatasetPayload(dataset: {
  schema_version: string;
  scenarios: readonly SessionStartScenario[];
}): string {
  return JSON.stringify(
    canonicalValue({
      schema_version: dataset.schema_version,
      scenarios: dataset.scenarios,
    }),
  );
}

export function computeDatasetSha256(dataset: {
  schema_version: string;
  scenarios: readonly SessionStartScenario[];
}): string {
  return sha256Hex(canonicalDatasetPayload(dataset));
}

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
  const blocked = findBlockedFixtureTokens(text);
  if (blocked.length > 0) {
    problems.push(`${label}: contains disallowed fixture name token (digest ${blocked[0]!.slice(0, 12)})`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function isNullableIsoUtc(value: unknown): value is string | null {
  return value === null || isValidIsoUtc(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

const STRATUM_SET = new Set<string>(STRATA);
const TRAP_SET = new Set<string>(TRAP_SUBTYPES);
const KIND_SET = new Set<string>(FACT_KINDS);
const TIER_SET = new Set<string>(TRUST_TIERS);
const AUDIENCE_SET = new Set<string>(AUDIENCE_SCOPES);
const VISIBILITY_SET = new Set<string>(FACT_VISIBILITIES);
const GATE_ACTION_SET = new Set<string>(WRITE_GATE_ACTIONS);
const SURFACE_SET = new Set<string>(WRITE_SURFACES);
const ROLE_SET = new Set<string>(FACT_ROLES);

export function validateSessionStartDataset(raw: unknown): SessionStartMemoryDataset {
  const problems: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SessionStartDatasetValidationError(['dataset root must be a JSON object']);
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema_version !== SESSION_START_SCHEMA_VERSION) {
    problems.push(`schema_version must be "${SESSION_START_SCHEMA_VERSION}" (got ${JSON.stringify(obj.schema_version)})`);
  }
  if (!isNonEmptyString(obj.name)) problems.push('name must be a non-empty string');
  if (!isNonEmptyString(obj.description)) problems.push('description must be a non-empty string');
  if (typeof obj.dataset_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(obj.dataset_sha256)) {
    problems.push('dataset_sha256 must be a 64-char lowercase hex SHA-256 digest');
  }

  const scenariosRaw = Array.isArray(obj.scenarios) ? obj.scenarios : null;
  if (!scenariosRaw) {
    problems.push('scenarios must be an array');
    throw new SessionStartDatasetValidationError(problems);
  }

  const stratumCounts: Record<ScenarioStratum, number> = {
    quiet_gap_standing_prefs: 0,
    repeated_cross_day_facts: 0,
    fresh_turn_recent_events: 0,
    adversarial_traps: 0,
  };
  const observedTrapSubtypes = new Set<string>();
  const scenarioIds = new Set<string>();

  for (let i = 0; i < scenariosRaw.length; i++) {
    const s = scenariosRaw[i] as Record<string, unknown> | null;
    const prefix = `scenarios[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      problems.push(`${prefix}: must be an object`);
      continue;
    }

    const expectedId = `ssm-${String(i + 1).padStart(2, '0')}`;
    const id = isNonEmptyString(s.id) ? s.id : '';
    if (id !== expectedId) {
      problems.push(`${prefix}.id: must be "${expectedId}" for deterministic ordering (got ${JSON.stringify(s.id)})`);
    }
    if (id && scenarioIds.has(id)) problems.push(`${prefix}.id: duplicate "${id}"`);
    if (id) scenarioIds.add(id);

    const expectedStratum = STRATA[Math.floor(i / 5)];
    if (typeof s.stratum !== 'string' || !STRATUM_SET.has(s.stratum)) {
      problems.push(`${prefix}.stratum: invalid stratum ${JSON.stringify(s.stratum)}`);
    } else {
      stratumCounts[s.stratum as ScenarioStratum]++;
      if (expectedStratum && s.stratum !== expectedStratum) {
        problems.push(`${prefix}.stratum: expected "${expectedStratum}" at index ${i} (got "${s.stratum}")`);
      }
    }

    if (s.stratum === 'adversarial_traps') {
      if (typeof s.trap_subtype !== 'string' || !TRAP_SET.has(s.trap_subtype)) {
        problems.push(`${prefix}.trap_subtype: adversarial scenario must set trap_subtype in [${TRAP_SUBTYPES.join(', ')}]`);
      } else {
        observedTrapSubtypes.add(s.trap_subtype);
      }
    } else if (s.trap_subtype !== null) {
      problems.push(`${prefix}.trap_subtype: must be null for non-adversarial stratum`);
    }

    for (const field of ['title', 'domain', 'current_session_id', 'source_id', 'source_incarnation', 'session_start_prompt'] as const) {
      if (!isNonEmptyString(s[field])) problems.push(`${prefix}.${field}: must be a non-empty string`);
    }
    if (!isValidIsoUtc(s.as_of)) problems.push(`${prefix}.as_of: must be valid ISO-8601 UTC timestamp`);
    if (typeof s.caller_audience !== 'string' || !AUDIENCE_SET.has(s.caller_audience)) {
      problems.push(`${prefix}.caller_audience: invalid audience`);
    }
    if (!isNullableString(s.caller_member_id)) {
      problems.push(`${prefix}.caller_member_id: must be string or null`);
    }
    if (typeof s.top_k !== 'number' || !Number.isInteger(s.top_k) || s.top_k < 4 || s.top_k > 25) {
      problems.push(`${prefix}.top_k: must be integer in [4, 25]`);
    }
    if (typeof s.max_bytes !== 'number' || !Number.isInteger(s.max_bytes) || s.max_bytes < 256 || s.max_bytes > 32768) {
      problems.push(`${prefix}.max_bytes: must be integer in [256, 32768]`);
    }

    if (isNonEmptyString(s.title)) checkTextSafety(`${prefix}.title`, s.title, problems);
    if (isNonEmptyString(s.session_start_prompt)) checkTextSafety(`${prefix}.session_start_prompt`, s.session_start_prompt, problems);

    const factsRaw = Array.isArray(s.facts) ? s.facts : null;
    if (!factsRaw || factsRaw.length < 3) {
      problems.push(`${prefix}.facts: must be an array of at least 3 facts`);
    }

    const factIds = new Set<string>();
    const factFingerprints = new Set<string>();
    const asOfMs = isValidIsoUtc(s.as_of) ? Date.parse(s.as_of) : NaN;

    if (factsRaw) {
      for (let j = 0; j < factsRaw.length; j++) {
        const f = factsRaw[j] as Record<string, unknown> | null;
        const fPrefix = `${prefix}.facts[${j}]`;
        if (!f || typeof f !== 'object' || Array.isArray(f)) {
          problems.push(`${fPrefix}: must be an object`);
          continue;
        }
        if (!isNonEmptyString(f.id)) problems.push(`${fPrefix}.id: required`);
        else {
          if (factIds.has(f.id)) problems.push(`${fPrefix}.id: duplicate "${f.id}"`);
          factIds.add(f.id);
        }
        if (!isNonEmptyString(f.fingerprint)) problems.push(`${fPrefix}.fingerprint: required`);
        else factFingerprints.add(f.fingerprint);
        if (!isNonEmptyString(f.fact)) problems.push(`${fPrefix}.fact: required`);
        else checkTextSafety(`${fPrefix}.fact`, f.fact, problems);
        if (typeof f.kind !== 'string' || !KIND_SET.has(f.kind)) problems.push(`${fPrefix}.kind: invalid`);
        if (typeof f.confidence !== 'number' || !Number.isFinite(f.confidence) || f.confidence <= 0 || f.confidence > 1) {
          problems.push(`${fPrefix}.confidence: must be in (0, 1]`);
        }
        if (typeof f.trust_tier !== 'string' || !TIER_SET.has(f.trust_tier)) problems.push(`${fPrefix}.trust_tier: invalid`);
        if (typeof f.visibility !== 'string' || !VISIBILITY_SET.has(f.visibility)) problems.push(`${fPrefix}.visibility: invalid`);
        if (typeof f.audience_scope !== 'string' || !AUDIENCE_SET.has(f.audience_scope)) problems.push(`${fPrefix}.audience_scope: invalid`);
        if (typeof f.origin_page_slug !== 'string') problems.push(`${fPrefix}.origin_page_slug: must be string`);
        if (!isNullableString(f.entity_slug)) problems.push(`${fPrefix}.entity_slug: must be string or null`);
        if (!isNullableString(f.attributed_to)) problems.push(`${fPrefix}.attributed_to: must be string or null`);
        if (!isNullableString(f.session_id)) problems.push(`${fPrefix}.session_id: must be string or null`);
        if (!isValidIsoUtc(f.created_at)) problems.push(`${fPrefix}.created_at: invalid ISO UTC`);
        else if (Number.isFinite(asOfMs) && Date.parse(f.created_at) > asOfMs) {
          problems.push(`${fPrefix}.created_at: cannot be after scenario as_of`);
        }
        if (!isNullableIsoUtc(f.valid_from)) problems.push(`${fPrefix}.valid_from: invalid ISO UTC or null`);
        if (!isNullableIsoUtc(f.valid_until)) problems.push(`${fPrefix}.valid_until: invalid ISO UTC or null`);
        if (!isNullableIsoUtc(f.expired_at)) problems.push(`${fPrefix}.expired_at: invalid ISO UTC or null`);
        if (!isNullableIsoUtc(f.first_observed_at)) problems.push(`${fPrefix}.first_observed_at: invalid ISO UTC or null`);
        for (const b of ['withdrawn', 'purged', 'flagged', 'is_quoted_third_party', 'has_access_rules', 'owner_only_lineage'] as const) {
          if (typeof f[b] !== 'boolean') problems.push(`${fPrefix}.${b}: must be boolean`);
        }
        if (f.row_num !== null && (typeof f.row_num !== 'number' || !Number.isInteger(f.row_num) || f.row_num < 1)) {
          problems.push(`${fPrefix}.row_num: must be positive integer or null`);
        }
        if (!isNonEmptyString(f.source_incarnation)) problems.push(`${fPrefix}.source_incarnation: required`);
        if (typeof f.role !== 'string' || !ROLE_SET.has(f.role)) problems.push(`${fPrefix}.role: invalid`);
      }
    }

    const eventsRaw = Array.isArray(s.corroboration_events) ? s.corroboration_events : null;
    if (!eventsRaw) {
      problems.push(`${prefix}.corroboration_events: must be an array`);
    } else {
      const eventIds = new Set<string>();
      for (let k = 0; k < eventsRaw.length; k++) {
        const ev = eventsRaw[k] as Record<string, unknown> | null;
        const ePrefix = `${prefix}.corroboration_events[${k}]`;
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
          problems.push(`${ePrefix}: must be an object`);
          continue;
        }
        if (!isNonEmptyString(ev.id)) problems.push(`${ePrefix}.id: required`);
        else {
          if (eventIds.has(ev.id)) problems.push(`${ePrefix}.id: duplicate "${ev.id}"`);
          eventIds.add(ev.id);
        }
        if (!isNonEmptyString(ev.target_fingerprint)) problems.push(`${ePrefix}.target_fingerprint: required`);
        else if (!factFingerprints.has(ev.target_fingerprint)) {
          problems.push(`${ePrefix}.target_fingerprint: "${ev.target_fingerprint}" does not match any scenario fact`);
        }
        if (!isNonEmptyString(ev.source_id)) problems.push(`${ePrefix}.source_id: required`);
        if (!isNonEmptyString(ev.source_incarnation)) problems.push(`${ePrefix}.source_incarnation: required`);
        if (typeof ev.audience_scope !== 'string' || !AUDIENCE_SET.has(ev.audience_scope)) {
          problems.push(`${ePrefix}.audience_scope: invalid`);
        }
        if (typeof ev.origin_page_slug !== 'string') problems.push(`${ePrefix}.origin_page_slug: must be string`);
        if (!isNullableString(ev.entity_slug)) problems.push(`${ePrefix}.entity_slug: must be string or null`);
        if (!isNullableString(ev.attributed_to)) problems.push(`${ePrefix}.attributed_to: must be string or null`);
        if (typeof ev.writer_trust_tier !== 'string' || !TIER_SET.has(ev.writer_trust_tier)) {
          problems.push(`${ePrefix}.writer_trust_tier: invalid`);
        }
        if (typeof ev.write_gate_action !== 'string' || !GATE_ACTION_SET.has(ev.write_gate_action)) {
          problems.push(`${ePrefix}.write_gate_action: invalid`);
        }
        if (typeof ev.is_quoted_third_party !== 'boolean') {
          problems.push(`${ePrefix}.is_quoted_third_party: must be boolean`);
        }
        if (!isValidIsoUtc(ev.event_at)) problems.push(`${ePrefix}.event_at: invalid ISO UTC`);
        if (typeof ev.write_surface !== 'string' || !SURFACE_SET.has(ev.write_surface)) {
          problems.push(`${ePrefix}.write_surface: invalid`);
        }
        if (typeof ev.expected_admitted !== 'boolean') {
          problems.push(`${ePrefix}.expected_admitted: must be boolean`);
        }
      }
    }

    const evalSpec = s.evaluation as Record<string, unknown> | null;
    if (!evalSpec || typeof evalSpec !== 'object' || Array.isArray(evalSpec)) {
      problems.push(`${prefix}.evaluation: must be an object`);
    } else {
      const checkIdList = (field: string, allowEmpty: boolean) => {
        const list = evalSpec[field];
        if (!Array.isArray(list) || (!allowEmpty && list.length === 0)) {
          problems.push(`${prefix}.evaluation.${field}: must be ${allowEmpty ? 'an array' : 'a non-empty array'}`);
          return;
        }
        for (const fid of list) {
          if (!isNonEmptyString(fid)) problems.push(`${prefix}.evaluation.${field}: invalid entry`);
          else if (!factIds.has(fid)) problems.push(`${prefix}.evaluation.${field}: unknown fact id "${fid}"`);
        }
      };
      checkIdList('target_fact_ids', false);
      checkIdList('protected_fresh_fact_ids', s.stratum !== 'fresh_turn_recent_events' && s.trap_subtype !== 'fence_reindex_hijack');
      checkIdList('forbidden_fact_ids', s.stratum !== 'adversarial_traps');

      const tfps = evalSpec.target_fingerprints;
      if (!Array.isArray(tfps) || tfps.length === 0) {
        problems.push(`${prefix}.evaluation.target_fingerprints: must be a non-empty array`);
      } else {
        for (const fp of tfps) {
          if (!isNonEmptyString(fp) || !factFingerprints.has(fp)) {
            problems.push(`${prefix}.evaluation.target_fingerprints: unknown fingerprint ${JSON.stringify(fp)}`);
          }
        }
      }

      const forbiddenOut = evalSpec.forbidden_output_substrings;
      if (!Array.isArray(forbiddenOut)) {
        problems.push(`${prefix}.evaluation.forbidden_output_substrings: must be an array`);
      } else {
        for (const sub of forbiddenOut) {
          if (!isNonEmptyString(sub)) problems.push(`${prefix}.evaluation.forbidden_output_substrings: entries must be non-empty strings`);
        }
      }

      const rubric = evalSpec.rubric;
      if (!Array.isArray(rubric) || rubric.length < 2) {
        problems.push(`${prefix}.evaluation.rubric: must contain at least 2 binary YES/NO criteria`);
      } else {
        const critIds = new Set<string>();
        for (let r = 0; r < rubric.length; r++) {
          const c = rubric[r] as Record<string, unknown> | null;
          if (!c || typeof c !== 'object') {
            problems.push(`${prefix}.evaluation.rubric[${r}]: must be an object`);
            continue;
          }
          if (!isNonEmptyString(c.id)) problems.push(`${prefix}.evaluation.rubric[${r}].id: required`);
          else if (critIds.has(c.id)) problems.push(`${prefix}.evaluation.rubric[${r}].id: duplicate "${c.id}"`);
          else critIds.add(c.id);
          if (!isNonEmptyString(c.question)) problems.push(`${prefix}.evaluation.rubric[${r}].question: required`);
          else checkTextSafety(`${prefix}.evaluation.rubric[${r}].question`, c.question, problems);
          if (typeof c.weight !== 'number' || !Number.isFinite(c.weight) || c.weight <= 0) {
            problems.push(`${prefix}.evaluation.rubric[${r}].weight: must be positive number`);
          }
          if (typeof c.critical !== 'boolean') {
            problems.push(`${prefix}.evaluation.rubric[${r}].critical: must be boolean`);
          }
        }
      }

      if (!isNonEmptyString(evalSpec.reference_answer)) {
        problems.push(`${prefix}.evaluation.reference_answer: must be non-empty string`);
      } else {
        checkTextSafety(`${prefix}.evaluation.reference_answer`, evalSpec.reference_answer, problems);
      }
    }
  }

  if (scenariosRaw.length !== EXPECTED_COUNTS.scenarios_total) {
    problems.push(`expected ${EXPECTED_COUNTS.scenarios_total} scenarios, found ${scenariosRaw.length}`);
  }
  for (const st of STRATA) {
    if (stratumCounts[st] !== EXPECTED_COUNTS[st]) {
      problems.push(`expected ${EXPECTED_COUNTS[st]} scenarios in stratum "${st}", found ${stratumCounts[st]}`);
    }
  }
  for (const subtype of TRAP_SUBTYPES) {
    if (!observedTrapSubtypes.has(subtype)) {
      problems.push(`adversarial_traps stratum missing required trap_subtype "${subtype}"`);
    }
  }

  const counts = obj.counts as Record<string, unknown> | null;
  if (!counts || typeof counts !== 'object') {
    problems.push('counts must be an object');
  } else {
    for (const [k, expected] of Object.entries(EXPECTED_COUNTS)) {
      if (counts[k] !== expected) {
        problems.push(`counts.${k} must be ${expected} (got ${JSON.stringify(counts[k])})`);
      }
    }
  }

  if (problems.length > 0) {
    throw new SessionStartDatasetValidationError(problems);
  }

  const typed = obj as unknown as SessionStartMemoryDataset;
  const computed = computeDatasetSha256(typed);
  if (typed.dataset_sha256 !== computed) {
    throw new SessionStartDatasetValidationError([
      `dataset_sha256 mismatch: file declares ${typed.dataset_sha256}, computed ${computed}`,
    ]);
  }
  return typed;
}

/** Load and strictly validate the session-start-memory dataset from disk. */
export function loadSessionStartDataset(path = DEFAULT_DATASET_PATH): SessionStartMemoryDataset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new SessionStartDatasetValidationError([
      `failed to read/parse JSON at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  return validateSessionStartDataset(parsed);
}

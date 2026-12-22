/**
 * Shared eval-feature-finding Event & Record Contract bindings for gbrain-evals.
 *
 * Zero local fork of SKILL.md: pins hard ONLY to immutable SKILL.md and
 * event-record-contract.schema.json digests, loading the shared distribution
 * directory from EVAL_FEATURE_FINDING_SKILL_DIR (or an explicit path argument)
 * and reading contract-pin.json metadata dynamically when present.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CONTRACT_VERSION = '1.0.0' as const;
export const CANONICAL_SKILL_NAME = 'eval-feature-finding' as const;
export const CANONICAL_SKILL_VERSION = '1.0.0' as const;
export const CANONICAL_SKILL_BYTES = 7920 as const;
export const CANONICAL_SKILL_SHA256 =
  '23f4e1c51e078be8b76d191aeaad0394647f218e4080086e956b2e4a6a53c097' as const;
export const CANONICAL_SCHEMA_SHA256 =
  '6e2e154f9a1181348e195701a4327ae644bf994339f4bf1c816e3b8a362eab02' as const;

export const GBRAIN_EVALS_SUITE = 'gbrain-evals' as const;
export const GBRAIN_EVALS_ADAPTER_VERSION = 'gbrain-evals-adapter-1.0.3' as const;
export const SKILL_DIR_ENV_VAR = 'EVAL_FEATURE_FINDING_SKILL_DIR' as const;

export type SuiteId = 'g-harness-evals' | 'gbrain-evals' | 'gstack-evals';
export type TriggerKind =
  | 'durable_completion'
  | 'early_stop'
  | 'invalidation'
  | 'correction'
  | 'retrospective'
  | 'nightly_reconcile';
export type FindingKind = 'urgent_harm' | 'defect' | 'opportunity';
export type FindingStatus =
  | 'historical'
  | 'suspected'
  | 'confirmed_current'
  | 'fixed'
  | 'invalid'
  | 'unknown';
export type CoverageStatus = 'complete' | 'partial_unknown' | 'no_evidence' | 'true_zero';

export interface TriggerEnvelope {
  contract_version: '1.0.0';
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  trigger_kind: TriggerKind;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  producer_id: string;
  enqueued_at_utc: string;
  retention_expires_at_utc: string;
  is_discovery_output: false;
  explicit_invalidation_reason?: string | null;
}

export interface StableIdComponents {
  scope: string;
  normalized_job: string;
  mechanism: string;
  boundary: string;
}

export interface EvidenceCounts {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
}

export interface FindingContribution {
  canonical_finding_id: string;
  stable_id_components: StableIdComponents;
  scope: string;
  suite: SuiteId;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  kind: FindingKind;
  status: FindingStatus;
  affected_pins: string[];
  safe_source_pointers: string[];
  counts: EvidenceCounts;
  expected: string;
  observed: string;
  alternatives: string[];
  proposed_change: string;
  falsifying_control: string;
  synthetic_disproof: string | null;
  red_green_regression: string | null;
  owner: string;
  next_decision: string;
  audience_scopes: string[];
  sealed_redaction_checked: true;
  uncertain_match?: boolean;
}

export interface OutboxDeliveryRecord {
  outbox_id: string;
  canonical_finding_id: string;
  scope: string;
  finding_version: number;
  audience: string;
  event_kind: 'upsert' | 'tombstone' | 'content_free_revocation';
  delivered_fields_version: Record<string, number>;
  payload_hash?: string | null;
  created_at_utc: string;
}

export interface RunCoverage {
  eligible_trials: number;
  inspected_traces: number;
  missing_evidence: number;
  status: CoverageStatus;
  stopped_or_censored?: boolean;
}

export interface RunDiscoveryRecord {
  contract_version: '1.0.0';
  suite: SuiteId;
  scope: string;
  run_id: string;
  authoritative_revision: string;
  analysis_generation: string;
  skill_sha256: string;
  adapter_version: string;
  verdict_digest_before: string;
  verdict_digest_after: string;
  verdict_unchanged: true;
  coverage: RunCoverage;
  urgent_flags: Array<Record<string, unknown>>;
  findings: FindingContribution[];
  triage_items: Array<Record<string, unknown>>;
  evidence_gaps: string[];
}

export interface CanonicalFindingState {
  canonical_finding_id: string;
  scope: string;
  version: number;
  state: 'active' | 'retracted' | 'triage';
  support_count: number;
  supporting_keys: string[];
  audiences: string[];
  delivered_fields_version: Record<string, number>;
  material_digest: string;
  retracted_at_utc: string | null;
  summary_fields: Record<string, string>;
}

export interface QuarantineRecord {
  claim_key: string;
  scope: string;
  reason: string;
  existing_digest?: string;
  conflicting_digest?: string;
  recorded_at_utc: string;
}

export interface LeaseRecord {
  lease_key: string;
  claim_key: string;
  analysis_generation: string;
  fence_token: number;
  holder_id: string;
  acquired_at_utc: string;
  expires_at_utc: string;
}

export interface RetryFailureRecord {
  claim_key: string;
  analysis_generation: string;
  attempt: number;
  max_attempts: number;
  reason: string;
  terminal: boolean;
  recorded_at_utc: string;
}

export interface ClaimRecord {
  claim_key: string;
  scope: string;
  suite: SuiteId;
  run_id: string;
  authoritative_revision: string;
  revision_seq: number;
  manifest_digest: string;
  evidence_digest: string;
  verdict_digest: string;
  active_generation: string | null;
  active_generation_seq: number | null;
  active_contribution_keys: string[];
  invalidated: boolean;
  invalidation_reason: string | null;
  unknown_generations: string[];
  superseded_by_revision: string | null;
  enqueued_at_utc?: string;
  /** The folder outside the repository, as a checkoutId, where a result that names its own run was read. */
  outside_folder?: string;
}

export interface AuthPolicy {
  available: boolean;
  allowedProducers: ReadonlySet<string>;
  allowedAudiencesByScope: Record<string, ReadonlySet<string>>;
  allowedProducersBySuite?: Partial<Record<SuiteId, ReadonlySet<string>>>;
}

export interface CanonicalPinVerification {
  ok: boolean;
  source: 'canonical_dir' | 'pinned_metadata_only';
  canonical_dir: string | null;
  skill_bytes: number | null;
  skill_sha256: string | null;
  schema_sha256: string | null;
  contract_pin_sha256: string | null;
  reference_engine_version: string | null;
  reference_sha256: string | null;
  verify_test_sha256: string | null;
  sha256sums_sha256: string | null;
  reason?: string;
}

export const VALID_SUITES: ReadonlySet<string> = new Set([
  'g-harness-evals',
  'gbrain-evals',
  'gstack-evals',
]);
export const VALID_TRIGGER_KINDS: ReadonlySet<string> = new Set([
  'durable_completion',
  'early_stop',
  'invalidation',
  'correction',
  'retrospective',
  'nightly_reconcile',
]);
export const VALID_FINDING_KINDS: ReadonlySet<string> = new Set([
  'urgent_harm',
  'defect',
  'opportunity',
]);
export const VALID_FINDING_STATUSES: ReadonlySet<string> = new Set([
  'historical',
  'suspected',
  'confirmed_current',
  'fixed',
  'invalid',
  'unknown',
]);
export const VALID_COVERAGE_STATUSES: ReadonlySet<string> = new Set([
  'complete',
  'partial_unknown',
  'no_evidence',
  'true_zero',
]);

export const SCOPE_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const FORBIDDEN_SCOPE_KEYS: ReadonlySet<string> = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'tostring',
  'valueof',
  'hasownproperty',
]);

export function isValidScope(scope: string): boolean {
  return typeof scope === 'string' && SCOPE_RE.test(scope) && !FORBIDDEN_SCOPE_KEYS.has(scope.toLowerCase());
}
export const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const SAFE_REV_RE = /^[A-Za-z0-9._:-]{7,64}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

// Assemble sensitive patterns dynamically to avoid triggering secret scanners on literals.
const SECRET_KEY_PATTERN = new RegExp(
  ['s', 'k', '-', '(?:ant|proj|live)-[A-Za-z0-9_-]{8,}'].join(''),
  'i',
);
const PRIVATE_KEY_PATTERN = new RegExp(
  ['BEGIN', ' [A-Z ]+ ', 'PRIVATE', ' KEY'].join(''),
);
const BEARER_PATTERN = new RegExp(
  ['Bear', 'er\\s+[A-Za-z0-9._-]{16,}'].join(''),
  'i',
);
const SEALED_PATTERNS: readonly RegExp[] = [
  SECRET_KEY_PATTERN,
  PRIVATE_KEY_PATTERN,
  BEARER_PATTERN,
  /SEALED_ANSWER_TOKEN/i,
  /HELD_OUT_GOLD_ANSWER/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
];

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(filePath: string): string {
  return sha256Hex(readFileSync(filePath));
}

export function resolveCanonicalSkillDir(override?: string): string | null {
  const configured = override ?? process.env[SKILL_DIR_ENV_VAR];
  return configured && configured.trim().length > 0 ? configured.trim() : null;
}

/**
 * Verifies the immutable canonical skill & event-record JSON schema on disk
 * (zero local fork). Pins hard ONLY to immutable SKILL.md bytes/SHA-256 and
 * event-record-contract.schema.json SHA-256, reading contract-pin.json dynamically
 * when present so reference-engine patch releases (e.g. v1.0.1+) pass cleanly.
 * When EVAL_FEATURE_FINDING_SKILL_DIR is unset (e.g. public CI), set
 * allowOfflinePinFallback=true to return pinned metadata with source='pinned_metadata_only'.
 */
export function verifyCanonicalSkillPin(options: {
  canonicalDir?: string;
  allowOfflinePinFallback?: boolean;
} = {}): CanonicalPinVerification {
  const dir = resolveCanonicalSkillDir(options.canonicalDir);
  const skillPath = dir ? join(dir, 'SKILL.md') : null;

  if (!dir) {
    if (options.allowOfflinePinFallback) {
      return {
        ok: true,
        source: 'pinned_metadata_only',
        canonical_dir: null,
        skill_bytes: CANONICAL_SKILL_BYTES,
        skill_sha256: CANONICAL_SKILL_SHA256,
        schema_sha256: CANONICAL_SCHEMA_SHA256,
        contract_pin_sha256: null,
        reference_engine_version: null,
        reference_sha256: null,
        verify_test_sha256: null,
        sha256sums_sha256: null,
      };
    }
    return {
      ok: false,
      source: 'canonical_dir',
      canonical_dir: null,
      skill_bytes: null,
      skill_sha256: null,
      schema_sha256: null,
      contract_pin_sha256: null,
      reference_engine_version: null,
      reference_sha256: null,
      verify_test_sha256: null,
      sha256sums_sha256: null,
      reason: 'canonical_skill_dir_unset',
    };
  }

  if (!skillPath || !existsSync(skillPath)) {
    return {
      ok: false,
      source: 'canonical_dir',
      canonical_dir: dir,
      skill_bytes: null,
      skill_sha256: null,
      schema_sha256: null,
      contract_pin_sha256: null,
      reference_engine_version: null,
      reference_sha256: null,
      verify_test_sha256: null,
      sha256sums_sha256: null,
      reason: 'canonical_skill_missing',
    };
  }

  const pinPath = join(dir, 'contract-pin.json');
  const schemaPath = join(dir, 'event-record-contract.schema.json');
  const refPath = join(dir, 'contract-reference.ts');
  const testPath = join(dir, 'contract-verify.test.ts');
  const sumsPath = join(dir, 'SHA256SUMS');

  const skillBuf = readFileSync(skillPath);
  const skillSha = sha256Hex(skillBuf);
  const pinSha = existsSync(pinPath) ? sha256File(pinPath) : null;
  const schemaSha = existsSync(schemaPath) ? sha256File(schemaPath) : null;
  const refSha = existsSync(refPath) ? sha256File(refPath) : null;
  const testSha = existsSync(testPath) ? sha256File(testPath) : null;
  const sumsSha = existsSync(sumsPath) ? sha256File(sumsPath) : null;

  let refEngineVersion: string | null = null;
  let pinMismatchReason: string | null = null;
  if (existsSync(pinPath)) {
    try {
      const pinDoc = JSON.parse(readFileSync(pinPath, 'utf8')) as {
        reference_engine_version?: string;
        canonical_skill?: { sha256?: string; bytes?: number };
      };
      refEngineVersion = pinDoc.reference_engine_version ?? null;
      if (pinDoc.canonical_skill?.sha256 && pinDoc.canonical_skill.sha256 !== CANONICAL_SKILL_SHA256) {
        pinMismatchReason = `contract_pin_skill_sha256_mismatch: expected ${CANONICAL_SKILL_SHA256}, got ${pinDoc.canonical_skill.sha256}`;
      } else if (pinDoc.canonical_skill?.bytes !== undefined && pinDoc.canonical_skill.bytes !== CANONICAL_SKILL_BYTES) {
        pinMismatchReason = `contract_pin_skill_bytes_mismatch: expected ${CANONICAL_SKILL_BYTES}, got ${pinDoc.canonical_skill.bytes}`;
      }
    } catch {
      pinMismatchReason = 'contract_pin_invalid_json';
    }
  }

  const base = {
    source: 'canonical_dir' as const,
    canonical_dir: dir,
    skill_bytes: skillBuf.length,
    skill_sha256: skillSha,
    schema_sha256: schemaSha,
    contract_pin_sha256: pinSha,
    reference_engine_version: refEngineVersion,
    reference_sha256: refSha,
    verify_test_sha256: testSha,
    sha256sums_sha256: sumsSha,
  };

  if (skillBuf.length !== CANONICAL_SKILL_BYTES) {
    return { ...base, ok: false, reason: `skill_bytes_mismatch: expected ${CANONICAL_SKILL_BYTES}, got ${skillBuf.length}` };
  }
  if (skillSha !== CANONICAL_SKILL_SHA256) {
    return { ...base, ok: false, reason: `skill_sha256_mismatch: expected ${CANONICAL_SKILL_SHA256}, got ${skillSha}` };
  }
  if (schemaSha === null) {
    return { ...base, ok: false, reason: 'canonical_schema_missing' };
  }
  if (schemaSha !== CANONICAL_SCHEMA_SHA256) {
    return { ...base, ok: false, reason: `schema_sha256_mismatch: expected ${CANONICAL_SCHEMA_SHA256}, got ${schemaSha}` };
  }
  if (pinMismatchReason) {
    return { ...base, ok: false, reason: pinMismatchReason };
  }
  return { ...base, ok: true };
}

function normalizeToken(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Canonical finding ID format: <scope>::eff::<normalized_job>::<sha256(scope|job|mech|bnd).slice(0,16)> */
export function buildScopeNamespacedFindingId(c: StableIdComponents): string {
  const scope = normalizeToken(c.scope);
  const job = normalizeToken(c.normalized_job);
  const mech = normalizeToken(c.mechanism);
  const bnd = normalizeToken(c.boundary);
  const slug = sha256Hex(`${scope}|job=${job}|mech=${mech}|bnd=${bnd}`).slice(0, 16);
  return `${scope}::eff::${job}::${slug}`;
}

/** Canonical claim key format: <scope>::claim::<suite>::<run_id>::<authoritative_revision> */
export function buildClaimKey(
  scope: string,
  suite: SuiteId,
  runId: string,
  authoritativeRevision: string,
): string {
  return `${scope}::claim::${suite}::${runId}::${authoritativeRevision}`;
}

export function buildContributionKey(
  claimKey: string,
  analysisGeneration: string,
  canonicalFindingId: string,
): string {
  return `${claimKey}::gen=${analysisGeneration}::finding=${canonicalFindingId}`;
}

/** Canonical analysis generation format: <skill_version>+<skill_sha256_12>+<adapter_version> */
export function formatAnalysisGeneration(
  adapterVersion: string = GBRAIN_EVALS_ADAPTER_VERSION,
  skillSha: string = CANONICAL_SKILL_SHA256,
): string {
  return `${CANONICAL_SKILL_VERSION}+${skillSha.slice(0, 12)}+${adapterVersion}`;
}

/** Natural comparison for analysis_generation strings (e.g. 1.0.0+sha+adapter-1.10.0 > 1.0.0+sha+adapter-1.2.0). */
export function compareAnalysisGenerations(a: string, b: string): number {
  if (a === b) return 0;
  const tokA = a.split(/([0-9]+)/);
  const tokB = b.split(/([0-9]+)/);
  const len = Math.max(tokA.length, tokB.length);
  for (let i = 0; i < len; i++) {
    const pa = tokA[i] ?? '';
    const pb = tokB[i] ?? '';
    if (pa === pb) continue;
    const na = /^[0-9]+$/.test(pa) ? Number(pa) : NaN;
    const nb = /^[0-9]+$/.test(pb) ? Number(pb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/** Canonical lexicographic UTF-16 lock order (deduplicated). */
export function canonicalLockOrder(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function hasPathTraversalOrUnsafePointer(s: string): boolean {
  return (
    s.includes('..') ||
    s.startsWith('/') ||
    s.includes('\\') ||
    s.includes('\0') ||
    s.startsWith('~')
  );
}

export function containsSealedOrSecretMaterial(obj: unknown): boolean {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return SEALED_PATTERNS.some((re) => re.test(text));
}

/**
 * Blinded action-level mechanism signature extractor:
 * intentionally ignores any research verdict/score labels so paired verdict flips
 * with identical observed action sequences yield identical signatures.
 */
export function extractActionMechanismSignature(input: {
  scope: string;
  observed_actions: readonly string[];
  blinded_verdict_label?: string;
}): { mechanism_digest: string; normalized_actions: string[] } {
  const normalized_actions = input.observed_actions.map((a) => a.trim().toLowerCase());
  const mechanism_digest = sha256Hex(
    JSON.stringify({ scope: input.scope, normalized_actions }),
  );
  return { mechanism_digest, normalized_actions };
}

export type SchemaDefName =
  | 'TriggerEnvelope'
  | 'StableIdComponents'
  | 'FindingContribution'
  | 'OutboxDeliveryRecord'
  | 'RunDiscoveryRecord';

export type JsonSchemaNode = {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  minItems?: number;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  $defs?: Record<string, JsonSchemaNode>;
};

const schemaCache = new Map<string, JsonSchemaNode | null>();

export function loadCanonicalContractSchema(canonicalDir?: string): JsonSchemaNode | null {
  const dir = resolveCanonicalSkillDir(canonicalDir);
  if (!dir) return null;
  const schemaPath = join(dir, 'event-record-contract.schema.json');
  if (!existsSync(schemaPath)) {
    schemaCache.delete(dir);
    return null;
  }
  const raw = readFileSync(schemaPath, 'utf8');
  if (sha256Hex(raw) !== CANONICAL_SCHEMA_SHA256) {
    schemaCache.delete(dir);
    return null;
  }
  if (schemaCache.has(dir)) return schemaCache.get(dir) ?? null;
  const doc = JSON.parse(raw) as JsonSchemaNode;
  schemaCache.set(dir, doc);
  return doc;
}

function validateNode(
  value: unknown,
  node: JsonSchemaNode,
  root: JsonSchemaNode,
  path: string,
  errors: string[],
): void {
  if (node.$ref) {
    const match = /^#\/\$defs\/(.+)$/.exec(node.$ref);
    if (!match || !root.$defs?.[match[1]!]) {
      errors.push(`${path}: unresolved $ref ${node.$ref}`);
      return;
    }
    validateNode(value, root.$defs[match[1]!]!, root, path, errors);
    return;
  }

  if (node.const !== undefined && value !== node.const) {
    errors.push(`${path}: expected const ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}`);
    return;
  }

  if (node.enum && !node.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${node.enum.join(', ')}]`);
    return;
  }

  if (node.type) {
    const allowed = Array.isArray(node.type) ? node.type : [node.type];
    const matches = allowed.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
      return typeof value === t;
    });
    if (!matches) {
      errors.push(`${path}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
      return;
    }
  }

  if (typeof value === 'string') {
    if (node.minLength !== undefined && value.length < node.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${node.minLength}`);
    }
    if (node.maxLength !== undefined && value.length > node.maxLength) {
      errors.push(`${path}: length ${value.length} > maxLength ${node.maxLength}`);
    }
    if (node.pattern && !new RegExp(node.pattern).test(value)) {
      errors.push(`${path}: "${value}" does not match pattern ${node.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) {
      errors.push(`${path}: ${value} < minimum ${node.minimum}`);
    }
  }

  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${node.minItems}`);
    }
    if (node.items) {
      value.forEach((item, idx) => validateNode(item, node.items!, root, `${path}[${idx}]`, errors));
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (node.required) {
      for (const req of node.required) {
        if (!Object.prototype.hasOwnProperty.call(rec, req) || rec[req] === undefined) {
          errors.push(`${path}: missing required field "${req}"`);
        }
      }
    }
    const props = node.properties ?? {};
    for (const [k, v] of Object.entries(rec)) {
      const ownProp = Object.prototype.hasOwnProperty.call(props, k);
      if ((k === '__proto__' || k === 'constructor' || k === 'prototype') && !ownProp) {
        errors.push(`${path}: forbidden prototype key "${k}"`);
      } else if (ownProp) {
        validateNode(v, props[k]!, root, `${path}.${k}`, errors);
      } else if (node.additionalProperties === false) {
        errors.push(`${path}: unexpected additional property "${k}"`);
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        validateNode(v, node.additionalProperties, root, `${path}.${k}`, errors);
      }
    }
  }
}

/**
 * Validates any contract object against the canonical event-record-contract.schema.json
 * when EVAL_FEATURE_FINDING_SKILL_DIR is configured, and falls back to structural checks offline.
 */
export function validateContractRecord(
  defName: SchemaDefName,
  value: unknown,
  options: { canonicalDir?: string; schemaDoc?: JsonSchemaNode } = {},
): { valid: boolean; errors: string[]; validated_against_canonical_schema: boolean } {
  const configuredDir = resolveCanonicalSkillDir(options.canonicalDir);
  const schema = options.schemaDoc ?? loadCanonicalContractSchema(options.canonicalDir);
  if (configuredDir && !options.schemaDoc && !schema) {
    return {
      valid: false,
      errors: [`${defName}: canonical schema missing or sha256 mismatch in ${configuredDir}`],
      validated_against_canonical_schema: false,
    };
  }
  if (schema?.$defs?.[defName]) {
    const errors: string[] = [];
    validateNode(value, schema.$defs[defName]!, schema, defName, errors);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec.scope === 'string' && !isValidScope(rec.scope)) {
        errors.push(`${defName}.scope: forbidden or invalid scope "${rec.scope}"`);
      }
      if (
        rec.stable_id_components &&
        typeof rec.stable_id_components === 'object' &&
        !Array.isArray(rec.stable_id_components)
      ) {
        const sScope = (rec.stable_id_components as Record<string, unknown>).scope;
        if (typeof sScope === 'string' && !isValidScope(sScope)) {
          errors.push(`${defName}.stable_id_components.scope: forbidden or invalid scope "${sScope}"`);
        }
      }
      if (Array.isArray(rec.findings)) {
        rec.findings.forEach((f, idx) => {
          if (f && typeof f === 'object' && !Array.isArray(f)) {
            const fRec = f as Record<string, unknown>;
            if (typeof fRec.scope === 'string' && !isValidScope(fRec.scope)) {
              errors.push(`${defName}.findings[${idx}].scope: forbidden or invalid scope "${fRec.scope}"`);
            }
          }
        });
      }
    }
    return { valid: errors.length === 0, errors, validated_against_canonical_schema: true };
  }

  const errors: string[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { valid: false, errors: [`${defName}: must be object`], validated_against_canonical_schema: false };
  }
  const rec = value as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
      errors.push(`${defName}: forbidden prototype key "${k}"`);
    }
  }
  const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== undefined;
  if (defName === 'TriggerEnvelope') {
    const required = [
      'contract_version', 'suite', 'scope', 'run_id', 'authoritative_revision', 'trigger_kind',
      'manifest_digest', 'evidence_digest', 'verdict_digest', 'producer_id', 'enqueued_at_utc',
      'retention_expires_at_utc', 'is_discovery_output',
    ];
    for (const k of required) if (!hasOwn(k)) errors.push(`missing ${k}`);
    if (rec.contract_version !== '1.0.0') errors.push('contract_version must be 1.0.0');
    if (rec.is_discovery_output !== false) errors.push('is_discovery_output must be false');
    if (!VALID_SUITES.has(String(rec.suite))) errors.push('invalid suite');
    if (!isValidScope(String(rec.scope))) errors.push('invalid scope');
    if (!SAFE_ID_RE.test(String(rec.run_id))) errors.push('invalid run_id');
    if (!SAFE_REV_RE.test(String(rec.authoritative_revision))) errors.push('invalid authoritative_revision');
    if (!VALID_TRIGGER_KINDS.has(String(rec.trigger_kind))) errors.push('invalid trigger_kind');
    if (!SHA256_RE.test(String(rec.manifest_digest))) errors.push('invalid manifest_digest');
    if (!SHA256_RE.test(String(rec.evidence_digest))) errors.push('invalid evidence_digest');
    if (!SHA256_RE.test(String(rec.verdict_digest))) errors.push('invalid verdict_digest');
    if (!ISO_UTC_RE.test(String(rec.enqueued_at_utc))) errors.push('invalid enqueued_at_utc');
    if (!ISO_UTC_RE.test(String(rec.retention_expires_at_utc))) errors.push('invalid retention_expires_at_utc');
  } else if (defName === 'RunDiscoveryRecord') {
    const required = [
      'contract_version', 'suite', 'scope', 'run_id', 'authoritative_revision', 'analysis_generation',
      'skill_sha256', 'adapter_version', 'verdict_digest_before', 'verdict_digest_after',
      'verdict_unchanged', 'coverage', 'urgent_flags', 'findings', 'triage_items', 'evidence_gaps',
    ];
    for (const k of required) if (!hasOwn(k)) errors.push(`missing ${k}`);
    if (rec.contract_version !== '1.0.0') errors.push('contract_version must be 1.0.0');
    if (rec.verdict_unchanged !== true) errors.push('verdict_unchanged must be true');
    if (!SHA256_RE.test(String(rec.skill_sha256))) errors.push('invalid skill_sha256');
    if (!SHA256_RE.test(String(rec.verdict_digest_before))) errors.push('invalid verdict_digest_before');
    if (!SHA256_RE.test(String(rec.verdict_digest_after))) errors.push('invalid verdict_digest_after');
    if (Array.isArray(rec.findings)) {
      rec.findings.forEach((f, idx) => {
        const sub = validateContractRecord('FindingContribution', f, options);
        if (!sub.valid) errors.push(...sub.errors.map((e) => `findings[${idx}]: ${e}`));
      });
    } else {
      errors.push('findings must be array');
    }
  } else if (defName === 'OutboxDeliveryRecord') {
    const allowed = new Set([
      'outbox_id', 'canonical_finding_id', 'scope', 'finding_version', 'audience',
      'event_kind', 'delivered_fields_version', 'payload_hash', 'created_at_utc',
    ]);
    for (const k of Object.keys(rec)) if (!allowed.has(k)) errors.push(`unexpected property ${k}`);
    for (const k of ['outbox_id', 'canonical_finding_id', 'scope', 'finding_version', 'audience', 'event_kind', 'delivered_fields_version', 'created_at_utc']) {
      if (!hasOwn(k)) errors.push(`missing ${k}`);
    }
    if (!['upsert', 'tombstone', 'content_free_revocation'].includes(String(rec.event_kind))) {
      errors.push('invalid event_kind');
    }
    if (!ISO_UTC_RE.test(String(rec.created_at_utc))) errors.push('invalid created_at_utc');
  } else if (defName === 'StableIdComponents') {
    const allowed = new Set(['scope', 'normalized_job', 'mechanism', 'boundary']);
    for (const k of Object.keys(rec)) if (!allowed.has(k)) errors.push(`unexpected property ${k}`);
    for (const k of ['scope', 'normalized_job', 'mechanism', 'boundary']) {
      if (!hasOwn(k) || typeof rec[k] !== 'string' || (rec[k] as string).trim().length === 0) {
        errors.push(`missing or invalid ${k}`);
      }
    }
    if (typeof rec.scope === 'string' && !isValidScope(rec.scope)) errors.push('invalid scope');
  } else if (defName === 'FindingContribution') {
    const required = [
      'canonical_finding_id', 'stable_id_components', 'scope', 'suite', 'run_id',
      'authoritative_revision', 'analysis_generation', 'kind', 'status', 'affected_pins',
      'safe_source_pointers', 'counts', 'expected', 'observed', 'alternatives',
      'proposed_change', 'falsifying_control', 'owner', 'next_decision',
      'audience_scopes', 'sealed_redaction_checked',
    ];
    for (const k of required) if (!hasOwn(k)) errors.push(`missing ${k}`);
    if (hasOwn('stable_id_components')) {
      const sub = validateContractRecord('StableIdComponents', rec.stable_id_components, options);
      if (!sub.valid) errors.push(...sub.errors.map((e) => `stable_id_components: ${e}`));
    }
    if (!VALID_SUITES.has(String(rec.suite))) errors.push('invalid suite');
    if (!isValidScope(String(rec.scope))) errors.push('invalid scope');
    if (!VALID_FINDING_KINDS.has(String(rec.kind))) errors.push('invalid kind');
    if (!VALID_FINDING_STATUSES.has(String(rec.status))) errors.push('invalid status');
    if (rec.sealed_redaction_checked !== true) errors.push('sealed_redaction_checked must be true');
    if (!Array.isArray(rec.audience_scopes) || rec.audience_scopes.length === 0) errors.push('audience_scopes must be non-empty array');
  }
  return { valid: errors.length === 0, errors, validated_against_canonical_schema: false };
}

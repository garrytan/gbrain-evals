/**
 * Scoped Ledger, Canonical Finding Registry, Fenced Leases, Outbox, ACL Revocation,
 * and Weekly Cross-Suite Synthesis Coordinator for gbrain-evals.
 */

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isPlainFileOrMissing, withFileLock } from '../receipt.ts';
import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  ISO_UTC_RE,
  SAFE_ID_RE,
  SAFE_REV_RE,
  SHA256_RE,
  VALID_FINDING_KINDS,
  VALID_FINDING_STATUSES,
  VALID_SUITES,
  VALID_TRIGGER_KINDS,
  buildClaimKey,
  buildContributionKey,
  buildScopeNamespacedFindingId,
  canonicalLockOrder,
  compareAnalysisGenerations,
  containsSealedOrSecretMaterial,
  hasPathTraversalOrUnsafePointer,
  isValidScope,
  sha256Hex,
  type AuthPolicy,
  type CanonicalFindingState,
  type ClaimRecord,
  type FindingContribution,
  type FindingKind,
  type FindingStatus,
  type LeaseRecord,
  type OutboxDeliveryRecord,
  type QuarantineRecord,
  type RetryFailureRecord,
  type SuiteId,
  type TriggerEnvelope,
} from './contract.ts';

export interface AccessControllerRevocation {
  scope: string;
  finding_id: string;
  audience: string;
  content_free: true;
  at_utc: string;
}

export interface LocalGapRecord {
  claim_key: string;
  scope: string;
  reason: string;
  at_utc: string;
}

export interface CoordinatorSnapshot {
  schema_version: '1.0.0';
  state_revision?: number;
  outbox_seq: number;
  lease_seq: number;
  consumer_enabled: boolean;
  revoked_audiences?: string[];
  claims: Array<[string, ClaimRecord]>;
  contributions: Array<[string, FindingContribution]>;
  findings: Array<[string, CanonicalFindingState]>;
  outbox: OutboxDeliveryRecord[];
  cancelled_outbox_ids: string[];
  quarantine: QuarantineRecord[];
  access_controller_revocations: AccessControllerRevocation[];
  local_gaps: LocalGapRecord[];
  leases: Array<[string, LeaseRecord]>;
  retry_failures: RetryFailureRecord[];
  consumer_applied_version: Array<[string, number]>;
  consumer_state: Array<[string, { version: number; kind: string; finding_id: string }]>;
  latest_revision_by_run: Array<[string, { revision: string; seq: number; claim_key: string; enqueued_at_utc?: string }]>;
  /** The note about a queue file from an earlier version was given. */
  old_queue_reported?: true;
}

export interface WeeklySynthesisRow {
  canonical_finding_id: string;
  scope: string;
  suites: SuiteId[];
  support_count: number;
  finding_version: number;
  summary_fields: Record<string, string>;
  common_audience: string;
}

const KIND_RANK: Record<FindingKind, number> = {
  urgent_harm: 3,
  defect: 2,
  opportunity: 1,
};

const STATUS_RANK: Record<FindingStatus, number> = {
  confirmed_current: 5,
  suspected: 4,
  unknown: 3,
  historical: 2,
  fixed: 1,
  invalid: 0,
};

const SNAPSHOT_NUMBER_KEYS = ['state_revision', 'outbox_seq', 'lease_seq'] as const;
const SNAPSHOT_ARRAY_KEYS = [
  'revoked_audiences', 'claims', 'contributions', 'findings', 'outbox', 'cancelled_outbox_ids', 'quarantine',
  'access_controller_revocations', 'local_gaps', 'leases', 'retry_failures', 'consumer_applied_version',
  'consumer_state', 'latest_revision_by_run',
] as const;

/** Reads an existing state file, refusing any file this coordinator did not write so a receipt is never replaced. */
function readStateSnapshot(filePath: string): CoordinatorSnapshot {
  // Reading a pipe could block forever.
  if (!statSync(filePath).isFile()) throw new Error(`state_path_not_a_regular_file:${filePath}`);
  let snap: Record<string, unknown> | null = null;
  try {
    snap = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown> | null;
  } catch {
    throw new Error(`invalid_state_file:${filePath}`);
  }
  const valid =
    typeof snap === 'object' &&
    snap !== null &&
    snap.schema_version === '1.0.0' &&
    typeof snap.consumer_enabled === 'boolean' &&
    SNAPSHOT_NUMBER_KEYS.every((k) => typeof snap[k] === 'number') &&
    SNAPSHOT_ARRAY_KEYS.every((k) => Array.isArray(snap[k]));
  if (!valid) throw new Error(`invalid_state_file:${filePath}`);
  return snap as unknown as CoordinatorSnapshot;
}

function isValidIsoUtc(ts: string): boolean {
  return ISO_UTC_RE.test(ts) && Number.isFinite(Date.parse(ts));
}

function getScopeAllowedAudiences(auth: AuthPolicy, scope: string): ReadonlySet<string> | undefined {
  if (!isValidScope(scope)) return undefined;
  if (!auth?.allowedAudiencesByScope || !Object.prototype.hasOwnProperty.call(auth.allowedAudiencesByScope, scope)) {
    return undefined;
  }
  const val = auth.allowedAudiencesByScope[scope];
  return val && typeof val.has === 'function' ? val : undefined;
}

function parseNumberedRevision(rev: string): { prefix: string; num: number } | null {
  const m = /^([a-zA-Z0-9._:-]*?[a-zA-Z_-])(\d+)$/.exec(rev);
  if (!m) return null;
  const num = Number(m[2]!);
  if (!Number.isFinite(num)) return null;
  return { prefix: m[1]!, num };
}

/** The number at the end of a revision such as attempt-2, or 0 for one that is not numbered. */
export function revisionNumber(rev: string): number {
  return parseNumberedRevision(rev)?.num ?? 0;
}

/** True when both revisions count the same thing and `a` has the higher number, as attempt-2 has over attempt-1. */
export function isNewerRevision(a: string, b: string): boolean {
  const newer = parseNumberedRevision(a);
  const older = parseNumberedRevision(b);
  return newer !== null && older !== null && newer.prefix === older.prefix && newer.num > older.num;
}

export class GBrainFeatureFindingCoordinator {
  public claims = new Map<string, ClaimRecord>();
  public contributions = new Map<string, FindingContribution>();
  public findings = new Map<string, CanonicalFindingState>();
  public outbox: OutboxDeliveryRecord[] = [];
  public cancelledOutboxIds = new Set<string>();
  public quarantine: QuarantineRecord[] = [];
  public lockHistory: string[][] = [];
  public accessControllerRevocations: AccessControllerRevocation[] = [];
  public localGaps: LocalGapRecord[] = [];
  public leases = new Map<string, LeaseRecord>();
  public retryFailures: RetryFailureRecord[] = [];
  public consumerEnabled = true;
  public consumerAppliedVersion = new Map<string, number>();
  public consumerState = new Map<string, { version: number; kind: string; finding_id: string }>();
  public latestRevisionByRun = new Map<string, { revision: string; seq: number; claim_key: string; enqueued_at_utc?: string }>();
  public revokedAudiences = new Set<string>();
  public oldQueueReported = false;

  private outboxSeq = 0;
  private leaseSeq = 0;
  private stateRevision = 0;

  private isAudienceRevoked(scope: string, audience: string): boolean {
    return this.revokedAudiences.has(`${scope}::${audience}`);
  }

  validateTrigger(env: TriggerEnvelope, auth: AuthPolicy): { ok: true } | { ok: false; reason: string } {
    if (!auth || !auth.available) return { ok: false, reason: 'auth_unavailable_fail_closed' };
    if (env.contract_version !== CONTRACT_VERSION) return { ok: false, reason: 'unsupported_contract_version' };
    if (env.is_discovery_output !== false) return { ok: false, reason: 'recursive_discovery_output_forbidden' };
    if (!VALID_SUITES.has(env.suite)) return { ok: false, reason: 'invalid_suite' };
    if (!isValidScope(env.scope)) return { ok: false, reason: 'invalid_scope' };
    if (!SAFE_ID_RE.test(env.run_id) || hasPathTraversalOrUnsafePointer(env.run_id)) {
      return { ok: false, reason: 'malformed_run_id' };
    }
    if (!SAFE_REV_RE.test(env.authoritative_revision) || hasPathTraversalOrUnsafePointer(env.authoritative_revision)) {
      return { ok: false, reason: 'malformed_revision' };
    }
    if (!VALID_TRIGGER_KINDS.has(env.trigger_kind)) return { ok: false, reason: 'invalid_trigger_kind' };
    if (
      !SHA256_RE.test(env.manifest_digest) ||
      !SHA256_RE.test(env.evidence_digest) ||
      !SHA256_RE.test(env.verdict_digest)
    ) {
      return { ok: false, reason: 'invalid_digest' };
    }
    if (!isValidIsoUtc(env.enqueued_at_utc) || !isValidIsoUtc(env.retention_expires_at_utc)) {
      return { ok: false, reason: 'invalid_timestamp' };
    }
    if (!auth.allowedProducers.has(env.producer_id)) {
      return { ok: false, reason: 'unauthorized_producer' };
    }
    const suiteProducers =
      auth.allowedProducersBySuite &&
      Object.prototype.hasOwnProperty.call(auth.allowedProducersBySuite, env.suite)
        ? auth.allowedProducersBySuite[env.suite]
        : undefined;
    if (suiteProducers && !suiteProducers.has(env.producer_id)) {
      return { ok: false, reason: 'unauthorized_producer_for_suite' };
    }
    return { ok: true };
  }

  claimRun(
    env: TriggerEnvelope,
    auth: AuthPolicy,
    nowUtc: string,
    revisionSeq?: number,
  ): { status: 'claimed' | 'existing' | 'quarantined' | 'rejected' | 'stale_revision'; claim_key?: string; reason?: string } {
    const v = this.validateTrigger(env, auth);
    if (!v.ok) {
      this.quarantine.push({
        claim_key: `${env.scope || 'invalid'}::rejected`,
        scope: env.scope || 'invalid',
        reason: v.reason,
        recorded_at_utc: nowUtc,
      });
      return { status: 'rejected', reason: v.reason };
    }

    const runKey = `${env.scope}::run::${env.suite}::${env.run_id}`;
    const latestForRun = this.latestRevisionByRun.get(runKey);
    const claimKey = buildClaimKey(env.scope, env.suite, env.run_id, env.authoritative_revision);
    const existing = this.claims.get(claimKey);

    if (
      existing &&
      (existing.superseded_by_revision !== null ||
        (latestForRun && existing.revision_seq < latestForRun.seq))
    ) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'stale_authoritative_revision',
        recorded_at_utc: nowUtc,
      });
      return { status: 'stale_revision', claim_key: claimKey, reason: 'stale_authoritative_revision' };
    }

    if (latestForRun && revisionSeq !== undefined) {
      const sameCommitted = latestForRun.claim_key === claimKey;
      if ((!sameCommitted && revisionSeq <= latestForRun.seq) || (sameCommitted && revisionSeq < latestForRun.seq)) {
        this.quarantine.push({
          claim_key: claimKey,
          scope: env.scope,
          reason: 'stale_authoritative_revision',
          recorded_at_utc: nowUtc,
        });
        return { status: 'stale_revision', claim_key: claimKey, reason: 'stale_authoritative_revision' };
      }
    }

    let maxSiblingSeq = latestForRun?.seq ?? 0;
    let maxSiblingEnqueuedMs = latestForRun?.enqueued_at_utc ? Date.parse(latestForRun.enqueued_at_utc) : -1;
    let collidingSeqSibling = false;
    for (const c of this.claims.values()) {
      if (c.scope === env.scope && c.suite === env.suite && c.run_id === env.run_id) {
        if (c.revision_seq > maxSiblingSeq) maxSiblingSeq = c.revision_seq;
        if (c.claim_key !== claimKey) {
          if (revisionSeq !== undefined && c.revision_seq === revisionSeq) {
            collidingSeqSibling = true;
          }
          if (c.enqueued_at_utc) {
            const ms = Date.parse(c.enqueued_at_utc);
            if (Number.isFinite(ms) && ms > maxSiblingEnqueuedMs) maxSiblingEnqueuedMs = ms;
          }
        }
      }
    }

    if (!existing && collidingSeqSibling) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'stale_authoritative_revision',
        recorded_at_utc: nowUtc,
      });
      return { status: 'stale_revision', claim_key: claimKey, reason: 'stale_authoritative_revision' };
    }

    // When revisionSeq is omitted, reject out-of-order older revisions unconditionally
    // by numbered revision identity (attempt-N, rev-NNNN, week-YYYY-WNN) AND by
    // enqueued_at_utc timestamp so delayed stale revisions can never supersede newer claims.
    if (!existing && revisionSeq === undefined && (latestForRun || maxSiblingSeq > 0)) {
      const envEnqueuedMs = Date.parse(env.enqueued_at_utc);
      const olderByTimestamp =
        maxSiblingEnqueuedMs > 0 && Number.isFinite(envEnqueuedMs) && envEnqueuedMs < maxSiblingEnqueuedMs;
      let olderByNumberedRev = false;
      const curNum = parseNumberedRevision(env.authoritative_revision);
      if (curNum) {
        if (latestForRun) {
          const latNum = parseNumberedRevision(latestForRun.revision);
          if (latNum && curNum.prefix === latNum.prefix && curNum.num <= latNum.num) {
            olderByNumberedRev = true;
          }
        }
        if (!olderByNumberedRev) {
          for (const c of this.claims.values()) {
            if (c.scope === env.scope && c.suite === env.suite && c.run_id === env.run_id) {
              const sibNum = parseNumberedRevision(c.authoritative_revision);
              if (sibNum && curNum.prefix === sibNum.prefix && curNum.num <= sibNum.num) {
                olderByNumberedRev = true;
                break;
              }
            }
          }
        }
      }
      // A higher number is newer whatever the clock says: an attempt can be queued before an older one is found on disk.
      const newerByNumberedRev = latestForRun
        ? isNewerRevision(env.authoritative_revision, latestForRun.revision)
        : [...this.claims.values()].every((c) => c.scope !== env.scope || c.suite !== env.suite || c.run_id !== env.run_id || isNewerRevision(env.authoritative_revision, c.authoritative_revision));
      if (olderByNumberedRev || (olderByTimestamp && !newerByNumberedRev)) {
        this.quarantine.push({
          claim_key: claimKey,
          scope: env.scope,
          reason: 'stale_authoritative_revision',
          recorded_at_utc: nowUtc,
        });
        return { status: 'stale_revision', claim_key: claimKey, reason: 'stale_authoritative_revision' };
      }
    }

    const effectiveSeq =
      revisionSeq !== undefined
        ? revisionSeq
        : existing
          ? existing.revision_seq
          : maxSiblingSeq > 0
            ? maxSiblingSeq + 1
            : 1;

    if (!existing) {
      this.claims.set(claimKey, {
        claim_key: claimKey,
        scope: env.scope,
        suite: env.suite,
        run_id: env.run_id,
        authoritative_revision: env.authoritative_revision,
        revision_seq: effectiveSeq,
        manifest_digest: env.manifest_digest,
        evidence_digest: env.evidence_digest,
        verdict_digest: env.verdict_digest,
        active_generation: null,
        active_generation_seq: null,
        active_contribution_keys: [],
        invalidated: false,
        invalidation_reason: null,
        unknown_generations: [],
        superseded_by_revision: null,
        enqueued_at_utc: env.enqueued_at_utc,
      });
      return { status: 'claimed', claim_key: claimKey };
    }

    if (existing.evidence_digest !== env.evidence_digest) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'conflicting_evidence_digest',
        existing_digest: existing.evidence_digest,
        conflicting_digest: env.evidence_digest,
        recorded_at_utc: nowUtc,
      });
      return { status: 'quarantined', claim_key: claimKey, reason: 'conflicting_evidence_digest' };
    }
    if (existing.verdict_digest !== env.verdict_digest) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'conflicting_verdict_digest',
        existing_digest: existing.verdict_digest,
        conflicting_digest: env.verdict_digest,
        recorded_at_utc: nowUtc,
      });
      return { status: 'quarantined', claim_key: claimKey, reason: 'conflicting_verdict_digest' };
    }
    if (existing.manifest_digest !== env.manifest_digest) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'conflicting_manifest_digest',
        existing_digest: existing.manifest_digest,
        conflicting_digest: env.manifest_digest,
        recorded_at_utc: nowUtc,
      });
      return { status: 'quarantined', claim_key: claimKey, reason: 'conflicting_manifest_digest' };
    }
    return { status: 'existing', claim_key: claimKey };
  }

  /**
   * Claims an analysis generation before work/re-enqueue starts.
   * Rejects an older semantic analysis_generation (e.g. adapter-1.0.2 after adapter-1.0.10)
   * on out-of-order re-enqueue without mutating active support or verdict state.
   */
  claimAnalysisGeneration(params: {
    claim_key: string;
    analysis_generation: string;
    nowUtc: string;
    generation_seq?: number;
  }): { ok: boolean; status: 'claimed' | 'rejected'; reason?: string } {
    const claim = this.claims.get(params.claim_key);
    if (!claim) return { ok: false, status: 'rejected', reason: 'unknown_claim' };
    if (claim.invalidated) return { ok: false, status: 'rejected', reason: 'source_explicitly_invalidated' };
    if (claim.superseded_by_revision !== null) {
      return { ok: false, status: 'rejected', reason: 'stale_authoritative_revision' };
    }
    if (claim.active_generation !== null) {
      const staleBySeq =
        params.generation_seq !== undefined &&
        claim.active_generation_seq !== null &&
        params.generation_seq < claim.active_generation_seq;
      const staleBySemanticOrder =
        params.generation_seq === undefined &&
        compareAnalysisGenerations(params.analysis_generation, claim.active_generation) < 0;
      if (staleBySeq || staleBySemanticOrder) {
        this.quarantine.push({
          claim_key: params.claim_key,
          scope: claim.scope,
          reason: 'stale_analysis_generation_reenqueue',
          recorded_at_utc: params.nowUtc,
        });
        return { ok: false, status: 'rejected', reason: 'stale_analysis_generation_reenqueue' };
      }
    }
    return { ok: true, status: 'claimed' };
  }

  acquireLease(params: {
    claim_key: string;
    analysis_generation: string;
    holder_id: string;
    nowUtc: string;
    ttlSeconds?: number;
  }): LeaseRecord {
    if (!isValidIsoUtc(params.nowUtc)) {
      throw new Error(`invalid_lease_timestamp:${params.nowUtc}`);
    }
    const leaseKey = `${params.claim_key}::gen=${params.analysis_generation}`;
    const nextToken = ++this.leaseSeq;
    const ttlMs = (params.ttlSeconds ?? 300) * 1000;
    const expiresAt = new Date(Date.parse(params.nowUtc) + ttlMs).toISOString().replace(/\.000Z$/, 'Z');
    const lease: LeaseRecord = {
      lease_key: leaseKey,
      claim_key: params.claim_key,
      analysis_generation: params.analysis_generation,
      fence_token: nextToken,
      holder_id: params.holder_id,
      acquired_at_utc: params.nowUtc,
      expires_at_utc: expiresAt,
    };
    this.leases.set(leaseKey, lease);
    return lease;
  }

  recordRetryFailure(params: {
    claim_key: string;
    analysis_generation: string;
    reason: string;
    nowUtc: string;
    maxAttempts?: number;
  }): RetryFailureRecord {
    const maxAttempts = params.maxAttempts ?? 3;
    const prior = this.retryFailures.filter(
      (f) => f.claim_key === params.claim_key && f.analysis_generation === params.analysis_generation,
    ).length;
    const attempt = prior + 1;
    const rec: RetryFailureRecord = {
      claim_key: params.claim_key,
      analysis_generation: params.analysis_generation,
      attempt,
      max_attempts: maxAttempts,
      reason: params.reason,
      terminal: attempt >= maxAttempts,
      recorded_at_utc: params.nowUtc,
    };
    this.retryFailures.push(rec);
    return rec;
  }

  commitAnalysis(params: {
    claim_key: string;
    analysis_generation: string;
    skill_sha256: string;
    verdict_digest_after: string;
    trace_available: boolean;
    partial_evidence?: boolean;
    contributions: FindingContribution[];
    auth: AuthPolicy;
    nowUtc: string;
    fence_token?: number;
    generation_seq?: number;
    budget_or_permission_gap?: string | null;
  }): { ok: boolean; status: string; reason?: string } {
    const {
      claim_key,
      analysis_generation,
      skill_sha256,
      verdict_digest_after,
      trace_available,
      partial_evidence = false,
      contributions,
      auth,
      nowUtc,
      fence_token,
      generation_seq,
      budget_or_permission_gap,
    } = params;

    if (!auth || !auth.available) return { ok: false, status: 'failed_closed', reason: 'auth_unavailable_fail_closed' };
    if (!isValidIsoUtc(nowUtc)) {
      return { ok: false, status: 'rejected', reason: 'invalid_timestamp' };
    }
    if (skill_sha256 !== CANONICAL_SKILL_SHA256) {
      return { ok: false, status: 'rejected', reason: 'skill_sha256_mismatch' };
    }
    const claim = this.claims.get(claim_key);
    if (!claim) return { ok: false, status: 'rejected', reason: 'unknown_claim' };
    if (verdict_digest_after !== claim.verdict_digest) {
      return { ok: false, status: 'rejected', reason: 'verdict_mutated_forbidden' };
    }

    const leaseKey = `${claim_key}::gen=${analysis_generation}`;
    const activeLease = this.leases.get(leaseKey);
    if (activeLease) {
      if (fence_token === undefined) {
        return { ok: false, status: 'rejected', reason: 'missing_lease_fence_token' };
      }
      if (fence_token !== activeLease.fence_token) {
        return { ok: false, status: 'rejected', reason: 'stale_lease_fence_token' };
      }
      const nowMs = Date.parse(nowUtc);
      const expMs = Date.parse(activeLease.expires_at_utc);
      if (!Number.isFinite(nowMs) || !Number.isFinite(expMs) || nowMs > expMs) {
        return { ok: false, status: 'rejected', reason: 'expired_lease' };
      }
    } else if (fence_token !== undefined) {
      return { ok: false, status: 'rejected', reason: 'no_active_lease' };
    }

    if (budget_or_permission_gap) {
      this.localGaps.push({
        claim_key,
        scope: claim.scope,
        reason: budget_or_permission_gap,
        at_utc: nowUtc,
      });
      return { ok: true, status: 'gap_recorded_local' };
    }
    if (claim.invalidated) {
      return { ok: false, status: 'rejected', reason: 'source_explicitly_invalidated' };
    }
    if (claim.superseded_by_revision !== null) {
      return { ok: false, status: 'rejected', reason: 'stale_authoritative_revision' };
    }

    const runKey = `${claim.scope}::run::${claim.suite}::${claim.run_id}`;
    const latestForRun = this.latestRevisionByRun.get(runKey);
    if (
      latestForRun &&
      (claim.revision_seq < latestForRun.seq ||
        (latestForRun.claim_key !== claim_key && claim.revision_seq <= latestForRun.seq))
    ) {
      return { ok: false, status: 'rejected', reason: 'stale_authoritative_revision' };
    }

    // Out-of-order older analysis_generation finishing after a newer generation
    // MUST be rejected and NEVER overwrite newer support or withdraw valid findings.
    if (claim.active_generation !== null) {
      const staleBySeq =
        generation_seq !== undefined &&
        claim.active_generation_seq !== null &&
        generation_seq < claim.active_generation_seq;
      const staleByGenOrder =
        generation_seq === undefined &&
        compareAnalysisGenerations(analysis_generation, claim.active_generation) < 0;
      if (staleBySeq || staleByGenOrder) {
        return { ok: false, status: 'rejected', reason: 'stale_analysis_generation' };
      }
    }

    if (!trace_available || (partial_evidence && contributions.length === 0)) {
      if (!claim.unknown_generations.includes(analysis_generation)) {
        claim.unknown_generations.push(analysis_generation);
      }
      return { ok: true, status: 'unknown_trace_preserved_prior_support' };
    }

    const rawAllowed = getScopeAllowedAudiences(auth, claim.scope);
    if (!rawAllowed) return { ok: false, status: 'failed_closed', reason: 'scope_acl_unavailable' };
    const allowedAudiences = new Set([...rawAllowed].filter((a) => !this.isAudienceRevoked(claim.scope, a)));

    for (const c of contributions) {
      if (
        c.scope !== claim.scope ||
        c.stable_id_components.scope !== claim.scope ||
        c.canonical_finding_id !== buildScopeNamespacedFindingId(c.stable_id_components)
      ) {
        return { ok: false, status: 'rejected', reason: 'cross_scope_merge_forbidden' };
      }
      const existingFinding = this.findings.get(c.canonical_finding_id);
      if (existingFinding && existingFinding.scope !== claim.scope) {
        return { ok: false, status: 'rejected', reason: 'cross_scope_merge_forbidden' };
      }
      if (
        c.suite !== claim.suite ||
        c.run_id !== claim.run_id ||
        c.authoritative_revision !== claim.authoritative_revision
      ) {
        return { ok: false, status: 'rejected', reason: 'contribution_claim_identity_mismatch' };
      }
      if (!VALID_FINDING_KINDS.has(c.kind) || !VALID_FINDING_STATUSES.has(c.status)) {
        return { ok: false, status: 'rejected', reason: 'invalid_finding_kind_or_status' };
      }
      if (!c.sealed_redaction_checked || containsSealedOrSecretMaterial(c)) {
        return { ok: false, status: 'rejected', reason: 'sealed_or_secret_disclosure_blocked' };
      }
      if (c.safe_source_pointers.some(hasPathTraversalOrUnsafePointer)) {
        return { ok: false, status: 'rejected', reason: 'unsafe_source_pointer' };
      }
      if (c.kind === 'opportunity' && (!c.synthetic_disproof || !c.synthetic_disproof.trim())) {
        return { ok: false, status: 'rejected', reason: 'opportunity_missing_synthetic_disproof' };
      }
      if (c.kind === 'defect' && (!c.red_green_regression || !c.red_green_regression.trim())) {
        return { ok: false, status: 'rejected', reason: 'defect_missing_red_green_regression' };
      }
      if (c.audience_scopes.length === 0 || c.audience_scopes.some((a) => !allowedAudiences.has(a))) {
        return { ok: false, status: 'rejected', reason: 'unauthorized_audience_scope' };
      }
    }

    // Supersede strictly older prior revisions of the same (scope, suite, run_id)
    // when this commit has complete evidence. For partial_evidence runs (stopped/censored
    // or missing_evidence > 0), commit positive findings additively: replace matching
    // finding IDs without double-counting and preserve prior unobserved findings untouched.
    const priorClaims: ClaimRecord[] = [];
    for (const prior of this.claims.values()) {
      if (
        prior.claim_key !== claim_key &&
        prior.scope === claim.scope &&
        prior.suite === claim.suite &&
        prior.run_id === claim.run_id &&
        prior.revision_seq < claim.revision_seq
      ) {
        priorClaims.push(prior);
      }
    }

    const newFindingIds = new Set(contributions.map((c) => c.canonical_finding_id));
    const affectedIds = new Set<string>(newFindingIds);
    if (!partial_evidence) {
      for (const prior of priorClaims) {
        for (const prevKey of prior.active_contribution_keys) {
          const prev = this.contributions.get(prevKey);
          if (prev) affectedIds.add(prev.canonical_finding_id);
        }
      }
      for (const oldKey of claim.active_contribution_keys) {
        const prev = this.contributions.get(oldKey);
        if (prev) affectedIds.add(prev.canonical_finding_id);
      }
    }

    const locks = canonicalLockOrder([...affectedIds]);
    this.lockHistory.push(locks);

    const preservedClaimKeys: string[] = [];
    if (partial_evidence) {
      for (const prior of priorClaims) {
        const kept: string[] = [];
        for (const prevKey of prior.active_contribution_keys) {
          const prev = this.contributions.get(prevKey);
          if (prev && newFindingIds.has(prev.canonical_finding_id)) {
            this.contributions.delete(prevKey);
          } else {
            kept.push(prevKey);
          }
        }
        prior.active_contribution_keys = kept;
      }
      for (const oldKey of claim.active_contribution_keys) {
        const prev = this.contributions.get(oldKey);
        if (prev && newFindingIds.has(prev.canonical_finding_id)) {
          this.contributions.delete(oldKey);
        } else {
          preservedClaimKeys.push(oldKey);
        }
      }
    } else {
      for (const prior of priorClaims) {
        for (const prevKey of prior.active_contribution_keys) {
          this.contributions.delete(prevKey);
        }
        prior.active_contribution_keys = [];
        prior.superseded_by_revision = claim.authoritative_revision;
      }
      for (const oldKey of claim.active_contribution_keys) {
        this.contributions.delete(oldKey);
      }
    }

    const newKeys: string[] = [...preservedClaimKeys];
    for (const c of contributions) {
      const k = buildContributionKey(claim_key, analysis_generation, c.canonical_finding_id);
      this.contributions.set(k, {
        ...c,
        audience_scopes: [...new Set(c.audience_scopes)].sort(),
        analysis_generation,
      });
      newKeys.push(k);
    }
    claim.active_generation = analysis_generation;
    claim.active_generation_seq =
      generation_seq !== undefined ? generation_seq : (claim.active_generation_seq ?? 0) + 1;
    claim.active_contribution_keys = newKeys;
    this.latestRevisionByRun.set(runKey, {
      revision: claim.authoritative_revision,
      seq: claim.revision_seq,
      claim_key,
      enqueued_at_utc: claim.enqueued_at_utc,
    });

    for (const fid of locks) {
      this.recomputeFinding(fid, claim.scope, allowedAudiences, nowUtc);
    }

    return { ok: true, status: contributions.length === 0 ? 'committed_true_zero' : 'committed' };
  }

  recordLocalGap(gap: LocalGapRecord): void {
    if (this.localGaps.some((g) => g.claim_key === gap.claim_key && g.reason === gap.reason)) return;
    this.localGaps.push(gap);
  }

  invalidateSource(
    claimKey: string,
    reason: string,
    auth: AuthPolicy,
    nowUtc: string,
  ): { ok: boolean; affected: string[] } {
    if (!auth || !auth.available) return { ok: false, affected: [] };
    const claim = this.claims.get(claimKey);
    if (!claim) return { ok: false, affected: [] };
    const rawAllowed = getScopeAllowedAudiences(auth, claim.scope);
    if (!rawAllowed) return { ok: false, affected: [] };
    const allowedAudiences = new Set([...rawAllowed].filter((a) => !this.isAudienceRevoked(claim.scope, a)));

    const affected = new Set<string>();
    for (const k of claim.active_contribution_keys) {
      const c = this.contributions.get(k);
      if (c) affected.add(c.canonical_finding_id);
      this.contributions.delete(k);
    }
    claim.active_contribution_keys = [];
    claim.invalidated = true;
    claim.invalidation_reason = reason;

    const locks = canonicalLockOrder([...affected]);
    this.lockHistory.push(locks);
    for (const fid of locks) {
      this.recomputeFinding(fid, claim.scope, allowedAudiences, nowUtc);
    }
    return { ok: true, affected: locks };
  }

  /** Takes findings already on file away from readers their source no longer allows, pending deliveries included. */
  narrowAudiences(scope: string, readersOf: (c: FindingContribution) => readonly string[], auth: AuthPolicy, nowUtc: string): void {
    const allowed = getScopeAllowedAudiences(auth, scope);
    if (!allowed) return;
    this.readersAsked?.add(scope);
    const affected = new Set<string>();
    for (const c of this.contributions.values()) {
      if (c.scope !== scope) continue;
      const readers = readersOf(c);
      if (c.audience_scopes.every((a) => readers.includes(a))) continue;
      c.audience_scopes = c.audience_scopes.filter((a) => readers.includes(a));
      affected.add(c.canonical_finding_id);
    }
    for (const id of canonicalLockOrder([...affected])) this.recomputeFinding(id, scope, allowed, nowUtc);
  }

  revokeAudience(
    scope: string,
    removedAudience: string,
    auth: AuthPolicy,
    nowUtc: string,
  ): { ok: boolean; revoked_findings: string[]; cancelled_deliveries: number } {
    if (!auth || !auth.available) return { ok: false, revoked_findings: [], cancelled_deliveries: 0 };
    const rawAllowed = getScopeAllowedAudiences(auth, scope);
    if (!rawAllowed) return { ok: false, revoked_findings: [], cancelled_deliveries: 0 };

    this.revokedAudiences.add(`${scope}::${removedAudience}`);
    const effectiveAllowed = new Set(
      [...rawAllowed].filter((a) => a !== removedAudience && !this.isAudienceRevoked(scope, a)),
    );

    const affected = new Set<string>();
    for (const f of this.findings.values()) {
      if (f.scope === scope && f.audiences.includes(removedAudience)) {
        affected.add(f.canonical_finding_id);
      }
    }
    for (const c of this.contributions.values()) {
      if (c.scope === scope && c.audience_scopes.includes(removedAudience)) {
        c.audience_scopes = c.audience_scopes.filter((a) => a !== removedAudience);
        affected.add(c.canonical_finding_id);
      }
    }

    const locks = canonicalLockOrder([...affected]);
    this.lockHistory.push(locks);

    let cancelled = 0;
    for (const ob of this.outbox) {
      if (
        ob.scope === scope &&
        ob.audience === removedAudience &&
        ob.event_kind !== 'content_free_revocation' &&
        !this.cancelledOutboxIds.has(ob.outbox_id)
      ) {
        this.cancelledOutboxIds.add(ob.outbox_id);
        cancelled += 1;
      }
    }

    for (const fid of locks) {
      this.accessControllerRevocations.push({
        scope,
        finding_id: fid,
        audience: removedAudience,
        content_free: true,
        at_utc: nowUtc,
      });
      const existing = this.findings.get(fid);
      if (existing && existing.state === 'retracted') {
        const nextVersion = existing.version + 1;
        const nextFieldVersions = {
          ...existing.delivered_fields_version,
          audiences: (existing.delivered_fields_version.audiences ?? 0) + 1,
        };
        this.findings.set(fid, {
          ...existing,
          version: nextVersion,
          audiences: existing.audiences.filter((a) => a !== removedAudience),
          delivered_fields_version: nextFieldVersions,
        });
        this.outbox.push({
          outbox_id: `ob_${++this.outboxSeq}`,
          canonical_finding_id: fid,
          scope,
          finding_version: nextVersion,
          audience: removedAudience,
          event_kind: 'content_free_revocation',
          delivered_fields_version: { ...nextFieldVersions },
          payload_hash: null,
          created_at_utc: nowUtc,
        });
      } else {
        this.recomputeFinding(fid, scope, effectiveAllowed, nowUtc);
      }
    }
    return { ok: true, revoked_findings: locks, cancelled_deliveries: cancelled };
  }

  private cancelPendingNonRevocationOutbox(scope: string, findingId: string, audience: string): void {
    for (const ob of this.outbox) {
      if (
        ob.scope === scope &&
        ob.canonical_finding_id === findingId &&
        ob.audience === audience &&
        ob.event_kind !== 'content_free_revocation'
      ) {
        this.cancelledOutboxIds.add(ob.outbox_id);
      }
    }
  }

  private recomputeFinding(
    findingId: string,
    scope: string,
    allowedAudiences: ReadonlySet<string>,
    nowUtc: string,
  ): void {
    const surviving: Array<[string, FindingContribution]> = [];
    for (const [k, c] of this.contributions.entries()) {
      if (c.canonical_finding_id === findingId && c.scope === scope) {
        surviving.push([k, c]);
      }
    }
    const prev = this.findings.get(findingId);

    if (surviving.length === 0) {
      if (!prev || prev.state === 'retracted') return;
      const nextVersion = prev.version + 1;
      const nextFieldVersions = {
        ...prev.delivered_fields_version,
        state: (prev.delivered_fields_version.state ?? 0) + 1,
        support_count: (prev.delivered_fields_version.support_count ?? 0) + 1,
      };
      const retractedSummary = {
        ...prev.summary_fields,
        state: 'retracted',
        support_count: '0',
      };
      const retracted: CanonicalFindingState = {
        ...prev,
        version: nextVersion,
        state: 'retracted',
        support_count: 0,
        supporting_keys: [],
        audiences: prev.audiences.filter((a) => !this.isAudienceRevoked(scope, a) && allowedAudiences.has(a)),
        delivered_fields_version: nextFieldVersions,
        material_digest: sha256Hex(`retracted:${findingId}:${nextVersion}`),
        retracted_at_utc: nowUtc,
        summary_fields: retractedSummary,
      };
      this.findings.set(findingId, retracted);
      for (const aud of prev.audiences) {
        if (this.isAudienceRevoked(scope, aud) || !allowedAudiences.has(aud)) {
          this.cancelPendingNonRevocationOutbox(scope, findingId, aud);
          this.outbox.push({
            outbox_id: `ob_${++this.outboxSeq}`,
            canonical_finding_id: findingId,
            scope,
            finding_version: nextVersion,
            audience: aud,
            event_kind: 'content_free_revocation',
            delivered_fields_version: { ...nextFieldVersions },
            payload_hash: null,
            created_at_utc: nowUtc,
          });
          continue;
        }
        this.outbox.push({
          outbox_id: `ob_${++this.outboxSeq}`,
          canonical_finding_id: findingId,
          scope,
          finding_version: nextVersion,
          audience: aud,
          event_kind: 'tombstone',
          delivered_fields_version: { ...nextFieldVersions },
          payload_hash: null,
          created_at_utc: nowUtc,
        });
      }
      return;
    }

    // Sort by highest severity, highest active status, newest generation, then deterministic key.
    surviving.sort(([ka, ca], [kb, cb]) => {
      const kd = (KIND_RANK[cb.kind] ?? 0) - (KIND_RANK[ca.kind] ?? 0);
      if (kd !== 0) return kd;
      const sd = (STATUS_RANK[cb.status] ?? 0) - (STATUS_RANK[ca.status] ?? 0);
      if (sd !== 0) return sd;
      const gd = compareAnalysisGenerations(cb.analysis_generation, ca.analysis_generation);
      if (gd !== 0) return gd;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    const anyUncertain = surviving.some(([, c]) => c.uncertain_match === true);

    // Fail-closed audience INTERSECTION across all surviving contributions:
    // adding a restricted contribution to a previously public finding narrows readership
    // rather than broadening restricted text/pointers to unauthorized audiences.
    const perContribAudiences = surviving.map(([, c]) => new Set(c.audience_scopes));
    const audiences = [...perContribAudiences[0]!]
      .filter(
        (a) =>
          perContribAudiences.every((s) => s.has(a)) &&
          allowedAudiences.has(a) &&
          !this.isAudienceRevoked(scope, a),
      )
      .sort();

    const supportingKeys = surviving.map(([k]) => k).sort();
    const lead = surviving[0]![1];
    let topKind: FindingKind = lead.kind;
    let topStatus: FindingStatus = lead.status;
    for (const [, c] of surviving) {
      if ((KIND_RANK[c.kind] ?? 0) > (KIND_RANK[topKind] ?? 0)) topKind = c.kind;
      if ((STATUS_RANK[c.status] ?? 0) > (STATUS_RANK[topStatus] ?? 0)) topStatus = c.status;
    }

    // Digest every surviving contribution's delivered fields so an update to any non-first
    // supporting contribution increments delivered_fields_version and emits an outbox record.
    const allContribsFingerprint = sha256Hex(
      JSON.stringify(
        surviving
          .map(([k, c]) => ({
            k,
            kind: c.kind,
            status: c.status,
            expected: c.expected,
            observed: c.observed,
            alternatives: c.alternatives,
            proposed_change: c.proposed_change,
            falsifying_control: c.falsifying_control,
            synthetic_disproof: c.synthetic_disproof,
            red_green_regression: c.red_green_regression,
            owner: c.owner,
            next_decision: c.next_decision,
            counts: c.counts,
            affected_pins: [...c.affected_pins].sort(),
            safe_source_pointers: [...c.safe_source_pointers].sort(),
            audience_scopes: [...c.audience_scopes].sort(),
          }))
          .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0)),
      ),
    );

    const summaryFields: Record<string, string> = {
      kind: topKind,
      status: topStatus,
      expected: lead.expected,
      observed: lead.observed,
      alternatives: JSON.stringify(lead.alternatives),
      proposed_change: lead.proposed_change,
      falsifying_control: lead.falsifying_control,
      synthetic_disproof: lead.synthetic_disproof ?? '',
      red_green_regression: lead.red_green_regression ?? '',
      owner: lead.owner,
      next_decision: lead.next_decision,
      affected_pins: JSON.stringify([...new Set(surviving.flatMap(([, c]) => c.affected_pins))].sort()),
      safe_source_pointers: JSON.stringify([...new Set(surviving.flatMap(([, c]) => c.safe_source_pointers))].sort()),
      counts: JSON.stringify(lead.counts),
      support_count: String(surviving.length),
      state: anyUncertain ? 'triage' : 'active',
      contributors_digest: allContribsFingerprint,
    };
    const materialDigest = sha256Hex(JSON.stringify({ supportingKeys, audiences, summaryFields }));

    if (prev && prev.material_digest === materialDigest) {
      return;
    }

    const nextVersion = (prev?.version ?? 0) + 1;
    const fieldVersions: Record<string, number> = { ...(prev?.delivered_fields_version ?? {}) };
    for (const [fk, fv] of Object.entries(summaryFields)) {
      if (!prev || prev.summary_fields[fk] !== fv) {
        fieldVersions[fk] = (fieldVersions[fk] ?? 0) + 1;
      }
    }

    const droppedAudiences = (prev?.audiences ?? []).filter((a) => !audiences.includes(a));
    if (droppedAudiences.length > 0) {
      fieldVersions.audiences = (fieldVersions.audiences ?? 0) + 1;
    }

    const nextState: CanonicalFindingState = {
      canonical_finding_id: findingId,
      scope,
      version: nextVersion,
      state: anyUncertain ? 'triage' : 'active',
      support_count: surviving.length,
      supporting_keys: supportingKeys,
      audiences,
      delivered_fields_version: fieldVersions,
      material_digest: materialDigest,
      retracted_at_utc: null,
      summary_fields: summaryFields,
    };
    this.findings.set(findingId, nextState);

    // Emit content_free_revocation for every audience removed by narrowing, withdrawal, or ACL revocation.
    for (const droppedAud of droppedAudiences) {
      this.cancelPendingNonRevocationOutbox(scope, findingId, droppedAud);
      this.outbox.push({
        outbox_id: `ob_${++this.outboxSeq}`,
        canonical_finding_id: findingId,
        scope,
        finding_version: nextVersion,
        audience: droppedAud,
        event_kind: 'content_free_revocation',
        delivered_fields_version: { ...fieldVersions },
        payload_hash: null,
        created_at_utc: nowUtc,
      });
    }

    for (const aud of audiences) {
      this.outbox.push({
        outbox_id: `ob_${++this.outboxSeq}`,
        canonical_finding_id: findingId,
        scope,
        finding_version: nextVersion,
        audience: aud,
        event_kind: 'upsert',
        delivered_fields_version: { ...fieldVersions },
        payload_hash: materialDigest,
        created_at_utc: nowUtc,
      });
    }
  }

  applyOutboxRecord(
    rec: OutboxDeliveryRecord,
    auth: AuthPolicy,
  ): 'applied' | 'ignored_stale_or_duplicate' | 'ignored_cancelled' | 'consumer_disabled' | 'failed_closed' {
    if (!this.consumerEnabled) return 'consumer_disabled';
    if (this.cancelledOutboxIds.has(rec.outbox_id)) return 'ignored_cancelled';
    if (!auth || !auth.available) return 'failed_closed';
    const allowed = getScopeAllowedAudiences(auth, rec.scope);
    if (!allowed) return 'failed_closed';

    // Content-free revocations MUST settle even after the audience was stripped from allowedAudiencesByScope.
    if (rec.event_kind !== 'content_free_revocation') {
      if (!allowed.has(rec.audience) || this.isAudienceRevoked(rec.scope, rec.audience)) {
        return 'failed_closed';
      }
    }

    const key = `${rec.audience}::${rec.canonical_finding_id}`;
    const last = this.consumerAppliedVersion.get(key) ?? 0;
    if (rec.finding_version <= last) return 'ignored_stale_or_duplicate';
    if (rec.event_kind === 'upsert') {
      if (!this.readersKnown(rec.scope)) return 'failed_closed';
      // An upsert that waited is sent only while the finding is still what it announces, for a reader it still has.
      const now = this.findings.get(rec.canonical_finding_id);
      if (!now || now.state === 'retracted' || now.material_digest !== rec.payload_hash || !now.audiences.includes(rec.audience)) return 'ignored_cancelled';
    }
    this.consumerAppliedVersion.set(key, rec.finding_version);
    this.consumerState.set(key, {
      version: rec.finding_version,
      kind: rec.event_kind,
      finding_id: rec.canonical_finding_id,
    });
    return 'applied';
  }

  /** Replays all unapplied, non-cancelled outbox records idempotently (e.g. after rollback ends). */
  drainPendingOutbox(
    auth: AuthPolicy,
    scopeFilter?: string,
  ): { applied: number; skipped: number; failed_closed: number } {
    if (!auth || !auth.available) {
      const relevant = scopeFilter
        ? this.outbox.filter((ob) => ob.scope === scopeFilter).length
        : this.outbox.length;
      return { applied: 0, skipped: 0, failed_closed: Math.max(1, relevant) };
    }
    let applied = 0;
    let skipped = 0;
    let failedClosed = 0;
    for (const ob of this.outbox) {
      if (scopeFilter && ob.scope !== scopeFilter) {
        skipped += 1;
        continue;
      }
      if (this.cancelledOutboxIds.has(ob.outbox_id)) {
        skipped += 1;
        continue;
      }
      const key = `${ob.audience}::${ob.canonical_finding_id}`;
      const last = this.consumerAppliedVersion.get(key) ?? 0;
      if (ob.finding_version <= last) {
        skipped += 1;
        continue;
      }
      const res = this.applyOutboxRecord(ob, auth);
      if (res === 'applied') applied += 1;
      else if (res === 'failed_closed') failedClosed += 1;
      else skipped += 1;
    }
    return { applied, skipped, failed_closed: failedClosed };
  }

  weeklyCrossSuiteSynthesis(
    scope: string,
    requiredCommonAudience: string,
    auth: AuthPolicy,
  ): WeeklySynthesisRow[] {
    if (!auth || !auth.available || !this.readersKnown(scope)) return [];
    const allowed = getScopeAllowedAudiences(auth, scope);
    if (!allowed || !allowed.has(requiredCommonAudience) || this.isAudienceRevoked(scope, requiredCommonAudience)) {
      return [];
    }
    const out: WeeklySynthesisRow[] = [];
    for (const f of this.findings.values()) {
      if (f.scope !== scope || f.state !== 'active') continue;
      if (!f.audiences.includes(requiredCommonAudience)) continue;

      const clearedContributions: FindingContribution[] = [];
      const suites = new Set<SuiteId>();
      for (const k of f.supporting_keys) {
        const c = this.contributions.get(k);
        if (c && c.scope === scope && c.audience_scopes.includes(requiredCommonAudience)) {
          clearedContributions.push(c);
          suites.add(c.suite);
        }
      }
      // Require >=2 distinct suites strictly over contributions cleared for requiredCommonAudience,
      // and never surface pointers from any contribution that did not clear this audience.
      if (suites.size >= 2 && clearedContributions.length === f.supporting_keys.length) {
        out.push({
          canonical_finding_id: f.canonical_finding_id,
          scope,
          suites: ([...suites].sort() as SuiteId[]),
          support_count: clearedContributions.length,
          finding_version: f.version,
          summary_fields: {
            ...f.summary_fields,
            safe_source_pointers: JSON.stringify(
              [...new Set(clearedContributions.flatMap((c) => c.safe_source_pointers))].sort(),
            ),
          },
          common_audience: requiredCommonAudience,
        });
      }
    }
    return out.sort((a, b) => a.canonical_finding_id.localeCompare(b.canonical_finding_id));
  }

  toSnapshot(): CoordinatorSnapshot {
    return {
      schema_version: '1.0.0',
      state_revision: this.stateRevision,
      outbox_seq: this.outboxSeq,
      lease_seq: this.leaseSeq,
      consumer_enabled: this.consumerEnabled,
      revoked_audiences: [...this.revokedAudiences].sort(),
      claims: [...this.claims.entries()],
      contributions: [...this.contributions.entries()],
      findings: [...this.findings.entries()],
      outbox: [...this.outbox],
      cancelled_outbox_ids: [...this.cancelledOutboxIds].sort(),
      quarantine: [...this.quarantine],
      access_controller_revocations: [...this.accessControllerRevocations],
      local_gaps: [...this.localGaps],
      leases: [...this.leases.entries()],
      retry_failures: [...this.retryFailures],
      consumer_applied_version: [...this.consumerAppliedVersion.entries()],
      consumer_state: [...this.consumerState.entries()],
      latest_revision_by_run: [...this.latestRevisionByRun.entries()],
      ...(this.oldQueueReported ? { old_queue_reported: true as const } : {}),
    };
  }

  saveToFile(filePath: string): void {
    if (existsSync(filePath)) readStateSnapshot(filePath);
    mkdirSync(dirname(filePath), { recursive: true });
    this.stateRevision += 1;
    const nonce = randomBytes(6).toString('hex');
    const tmp = `${filePath}.tmp-${process.pid}-${nonce}`;
    writeFileSync(tmp, JSON.stringify(this.toSnapshot(), null, 2) + '\n');
    renameSync(tmp, filePath);
  }

  static loadFromFile(filePath: string): GBrainFeatureFindingCoordinator {
    return existsSync(filePath) ? GBrainFeatureFindingCoordinator.fromSnapshot(readStateSnapshot(filePath)) : new GBrainFeatureFindingCoordinator();
  }

  /** The same state, which can change without changing this one. */
  copy(): GBrainFeatureFindingCoordinator {
    return GBrainFeatureFindingCoordinator.fromSnapshot(structuredClone(this.toSnapshot()));
  }

  /** Scopes whose findings were narrowed to their present readers, or null while nothing here came from anywhere else. */
  private readersAsked: Set<string> | null = null;

  /** From now on nothing is delivered or synthesized from a scope until narrowAudiences has asked who may read it. */
  forgetReaders(): void {
    this.readersAsked = new Set();
  }

  private readersKnown(scope: string): boolean {
    return this.readersAsked === null || this.readersAsked.has(scope);
  }

  private static fromSnapshot(snap: Partial<CoordinatorSnapshot>): GBrainFeatureFindingCoordinator {
    const coord = new GBrainFeatureFindingCoordinator();
    coord.stateRevision = snap.state_revision ?? 0;
    coord.outboxSeq = snap.outbox_seq ?? 0;
    coord.leaseSeq = snap.lease_seq ?? 0;
    coord.consumerEnabled = snap.consumer_enabled ?? true;
    coord.revokedAudiences = new Set(snap.revoked_audiences ?? []);
    coord.claims = new Map(snap.claims ?? []);
    coord.contributions = new Map(snap.contributions ?? []);
    coord.findings = new Map(snap.findings ?? []);
    coord.outbox = snap.outbox ?? [];
    coord.cancelledOutboxIds = new Set(snap.cancelled_outbox_ids ?? []);
    coord.quarantine = snap.quarantine ?? [];
    coord.accessControllerRevocations = snap.access_controller_revocations ?? [];
    coord.localGaps = snap.local_gaps ?? [];
    coord.leases = new Map(snap.leases ?? []);
    coord.retryFailures = snap.retry_failures ?? [];
    coord.consumerAppliedVersion = new Map(snap.consumer_applied_version ?? []);
    coord.consumerState = new Map(snap.consumer_state ?? []);
    coord.latestRevisionByRun = new Map(snap.latest_revision_by_run ?? []);
    coord.oldQueueReported = snap.old_queue_reported ?? false;
    coord.forgetReaders();
    return coord;
  }

  /** Serializes concurrent load -> mutate -> save transactions via an exclusive lockfile. */
  static withStateLock<T>(
    filePath: string,
    fn: (coord: GBrainFeatureFindingCoordinator) => { result: T; persist: boolean },
  ): T {
    const unsafe = [`${filePath}.lock`, `${filePath}.lock.guard`].find((path) => !isPlainFileOrMissing(path));
    if (unsafe) throw new Error(`state_path_not_a_regular_file:${unsafe}`);
    return withFileLock(`${filePath}.lock`, () => {
      const coord = GBrainFeatureFindingCoordinator.loadFromFile(filePath);
      const { result, persist } = fn(coord);
      if (persist) {
        coord.saveToFile(filePath);
      }
      return result;
    });
  }
}

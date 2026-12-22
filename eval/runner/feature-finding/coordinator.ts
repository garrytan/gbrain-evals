/**
 * Scoped Ledger, Canonical Finding Registry, Fenced Leases, Outbox, ACL Revocation,
 * and Weekly Cross-Suite Synthesis Coordinator for gbrain-evals.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CANONICAL_SKILL_SHA256,
  CONTRACT_VERSION,
  ISO_UTC_RE,
  SAFE_ID_RE,
  SAFE_REV_RE,
  SCOPE_RE,
  SHA256_RE,
  VALID_SUITES,
  VALID_TRIGGER_KINDS,
  buildClaimKey,
  buildContributionKey,
  canonicalLockOrder,
  compareAnalysisGenerations,
  containsSealedOrSecretMaterial,
  hasPathTraversalOrUnsafePointer,
  sha256Hex,
  type AuthPolicy,
  type CanonicalFindingState,
  type ClaimRecord,
  type FindingContribution,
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
  outbox_seq: number;
  lease_seq: number;
  consumer_enabled: boolean;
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
  latest_revision_by_run: Array<[string, { revision: string; seq: number; claim_key: string }]>;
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
  public latestRevisionByRun = new Map<string, { revision: string; seq: number; claim_key: string }>();

  private outboxSeq = 0;
  private leaseSeq = 0;

  validateTrigger(env: TriggerEnvelope, auth: AuthPolicy): { ok: true } | { ok: false; reason: string } {
    if (!auth.available) return { ok: false, reason: 'auth_unavailable_fail_closed' };
    if (env.contract_version !== CONTRACT_VERSION) return { ok: false, reason: 'unsupported_contract_version' };
    if (env.is_discovery_output !== false) return { ok: false, reason: 'recursive_discovery_output_forbidden' };
    if (!VALID_SUITES.has(env.suite)) return { ok: false, reason: 'invalid_suite' };
    if (!SCOPE_RE.test(env.scope)) return { ok: false, reason: 'invalid_scope' };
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
    if (!ISO_UTC_RE.test(env.enqueued_at_utc) || !ISO_UTC_RE.test(env.retention_expires_at_utc)) {
      return { ok: false, reason: 'invalid_timestamp' };
    }
    if (!auth.allowedProducers.has(env.producer_id)) {
      return { ok: false, reason: 'unauthorized_producer' };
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

    if (latestForRun && revisionSeq !== undefined && revisionSeq < latestForRun.seq) {
      this.quarantine.push({
        claim_key: claimKey,
        scope: env.scope,
        reason: 'stale_authoritative_revision',
        recorded_at_utc: nowUtc,
      });
      return { status: 'stale_revision', reason: 'stale_authoritative_revision' };
    }

    const effectiveSeq =
      revisionSeq !== undefined
        ? revisionSeq
        : existing
          ? existing.revision_seq
          : latestForRun && latestForRun.revision !== env.authoritative_revision
            ? latestForRun.seq + 1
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
      contributions,
      auth,
      nowUtc,
      fence_token,
      generation_seq,
      budget_or_permission_gap,
    } = params;

    if (!auth.available) return { ok: false, status: 'failed_closed', reason: 'auth_unavailable_fail_closed' };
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
    if (activeLease && fence_token !== undefined && fence_token < activeLease.fence_token) {
      return { ok: false, status: 'rejected', reason: 'stale_lease_fence_token' };
    }
    if (activeLease && fence_token !== undefined && Date.parse(nowUtc) > Date.parse(activeLease.expires_at_utc)) {
      return { ok: false, status: 'rejected', reason: 'expired_lease' };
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

    const runKey = `${claim.scope}::run::${claim.suite}::${claim.run_id}`;
    const latestForRun = this.latestRevisionByRun.get(runKey);
    if (latestForRun && claim.revision_seq < latestForRun.seq) {
      return { ok: false, status: 'rejected', reason: 'stale_authoritative_revision' };
    }

    // Bug-3 guard: out-of-order older analysis_generation finishing after a newer generation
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

    if (!trace_available) {
      claim.unknown_generations.push(analysis_generation);
      return { ok: true, status: 'unknown_trace_preserved_prior_support' };
    }

    const allowedAudiences = auth.allowedAudiencesByScope[claim.scope];
    if (!allowedAudiences) return { ok: false, status: 'failed_closed', reason: 'scope_acl_unavailable' };

    for (const c of contributions) {
      if (c.scope !== claim.scope || !c.canonical_finding_id.startsWith(`${claim.scope}::`)) {
        return { ok: false, status: 'rejected', reason: 'cross_scope_merge_forbidden' };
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

    // Bug-1 guard: supersede ALL prior revisions of the same (scope, suite, run_id)
    // so corrected revisions r1 -> r2 NEVER double-count support.
    const supersededPriorClaims: ClaimRecord[] = [];
    for (const prior of this.claims.values()) {
      if (
        prior.claim_key !== claim_key &&
        prior.scope === claim.scope &&
        prior.suite === claim.suite &&
        prior.run_id === claim.run_id &&
        prior.active_contribution_keys.length > 0
      ) {
        supersededPriorClaims.push(prior);
      }
    }

    const affectedIds = new Set<string>();
    for (const prior of supersededPriorClaims) {
      for (const prevKey of prior.active_contribution_keys) {
        const prev = this.contributions.get(prevKey);
        if (prev) affectedIds.add(prev.canonical_finding_id);
      }
    }
    for (const oldKey of claim.active_contribution_keys) {
      const prev = this.contributions.get(oldKey);
      if (prev) affectedIds.add(prev.canonical_finding_id);
    }
    for (const c of contributions) affectedIds.add(c.canonical_finding_id);

    const locks = canonicalLockOrder([...affectedIds]);
    this.lockHistory.push(locks);

    for (const prior of supersededPriorClaims) {
      for (const prevKey of prior.active_contribution_keys) {
        this.contributions.delete(prevKey);
      }
      prior.active_contribution_keys = [];
      prior.superseded_by_revision = claim.authoritative_revision;
    }
    for (const oldKey of claim.active_contribution_keys) {
      this.contributions.delete(oldKey);
    }

    const newKeys: string[] = [];
    for (const c of contributions) {
      const k = buildContributionKey(claim_key, analysis_generation, c.canonical_finding_id);
      this.contributions.set(k, { ...c, analysis_generation });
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
    });

    for (const fid of locks) {
      this.recomputeFinding(fid, claim.scope, allowedAudiences, nowUtc);
    }

    return { ok: true, status: contributions.length === 0 ? 'committed_true_zero' : 'committed' };
  }

  invalidateSource(
    claimKey: string,
    reason: string,
    auth: AuthPolicy,
    nowUtc: string,
  ): { ok: boolean; affected: string[] } {
    if (!auth.available) return { ok: false, affected: [] };
    const claim = this.claims.get(claimKey);
    if (!claim) return { ok: false, affected: [] };
    const allowedAudiences = auth.allowedAudiencesByScope[claim.scope] ?? new Set<string>();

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

  revokeAudience(
    scope: string,
    removedAudience: string,
    auth: AuthPolicy,
    nowUtc: string,
  ): { ok: boolean; revoked_findings: string[]; cancelled_deliveries: number } {
    if (!auth.available) return { ok: false, revoked_findings: [], cancelled_deliveries: 0 };
    const affected: string[] = [];
    for (const f of this.findings.values()) {
      if (f.scope === scope && f.audiences.includes(removedAudience)) {
        affected.push(f.canonical_finding_id);
      }
    }
    const locks = canonicalLockOrder(affected);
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

    const allowedAudiences = auth.allowedAudiencesByScope[scope] ?? new Set<string>();
    for (const fid of locks) {
      this.accessControllerRevocations.push({
        scope,
        finding_id: fid,
        audience: removedAudience,
        content_free: true,
        at_utc: nowUtc,
      });
      this.recomputeFinding(fid, scope, allowedAudiences, nowUtc);
    }
    return { ok: true, revoked_findings: locks, cancelled_deliveries: cancelled };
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
      const retracted: CanonicalFindingState = {
        ...prev,
        version: nextVersion,
        state: 'retracted',
        support_count: 0,
        supporting_keys: [],
        delivered_fields_version: nextFieldVersions,
        material_digest: sha256Hex(`retracted:${findingId}:${nextVersion}`),
        retracted_at_utc: nowUtc,
      };
      this.findings.set(findingId, retracted);
      for (const aud of prev.audiences) {
        if (!allowedAudiences.has(aud)) continue;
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

    surviving.sort(([ka], [kb]) => (ka < kb ? -1 : ka > kb ? 1 : 0));
    const anyUncertain = surviving.some(([, c]) => c.uncertain_match === true);
    const audiences = [...new Set(surviving.flatMap(([, c]) => c.audience_scopes))]
      .filter((a) => allowedAudiences.has(a))
      .sort();
    const supportingKeys = surviving.map(([k]) => k);
    // Bug-2 guard: track EVERY delivered field so changing observed, expected, kind,
    // proposed_change, status, owner, falsifying_control, disproof/regression, pins, or counts
    // increments both delivered_fields_version[field] and finding.version and emits a new outbox record.
    const first = surviving[0]![1];
    const summaryFields: Record<string, string> = {
      kind: first.kind,
      status: first.status,
      expected: first.expected,
      observed: first.observed,
      alternatives: JSON.stringify(first.alternatives),
      proposed_change: first.proposed_change,
      falsifying_control: first.falsifying_control,
      synthetic_disproof: first.synthetic_disproof ?? '',
      red_green_regression: first.red_green_regression ?? '',
      owner: first.owner,
      next_decision: first.next_decision,
      affected_pins: JSON.stringify([...new Set(surviving.flatMap(([, c]) => c.affected_pins))].sort()),
      safe_source_pointers: JSON.stringify([...new Set(surviving.flatMap(([, c]) => c.safe_source_pointers))].sort()),
      counts: JSON.stringify(first.counts),
      support_count: String(surviving.length),
      state: anyUncertain ? 'triage' : 'active',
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
    auth?: AuthPolicy,
  ): 'applied' | 'ignored_stale_or_duplicate' | 'ignored_cancelled' | 'consumer_disabled' | 'failed_closed' {
    if (!this.consumerEnabled) return 'consumer_disabled';
    if (this.cancelledOutboxIds.has(rec.outbox_id)) return 'ignored_cancelled';
    if (auth) {
      if (!auth.available) return 'failed_closed';
      const allowed = auth.allowedAudiencesByScope[rec.scope];
      if (!allowed || !allowed.has(rec.audience)) return 'failed_closed';
    }
    const key = `${rec.audience}::${rec.canonical_finding_id}`;
    const last = this.consumerAppliedVersion.get(key) ?? 0;
    if (rec.finding_version <= last) return 'ignored_stale_or_duplicate';
    this.consumerAppliedVersion.set(key, rec.finding_version);
    this.consumerState.set(key, {
      version: rec.finding_version,
      kind: rec.event_kind,
      finding_id: rec.canonical_finding_id,
    });
    return 'applied';
  }

  weeklyCrossSuiteSynthesis(
    scope: string,
    requiredCommonAudience: string,
    auth?: AuthPolicy,
  ): WeeklySynthesisRow[] {
    if (auth) {
      if (!auth.available) return [];
      const allowed = auth.allowedAudiencesByScope[scope];
      if (!allowed || !allowed.has(requiredCommonAudience)) return [];
    }
    const out: WeeklySynthesisRow[] = [];
    for (const f of this.findings.values()) {
      if (f.scope !== scope || f.state !== 'active') continue;
      if (!f.audiences.includes(requiredCommonAudience)) continue;
      const suites = new Set<SuiteId>();
      for (const k of f.supporting_keys) {
        const c = this.contributions.get(k);
        if (c) suites.add(c.suite);
      }
      if (suites.size >= 2) {
        out.push({
          canonical_finding_id: f.canonical_finding_id,
          scope,
          suites: ([...suites].sort() as SuiteId[]),
          support_count: f.support_count,
          finding_version: f.version,
          summary_fields: { ...f.summary_fields },
          common_audience: requiredCommonAudience,
        });
      }
    }
    return out.sort((a, b) => a.canonical_finding_id.localeCompare(b.canonical_finding_id));
  }

  toSnapshot(): CoordinatorSnapshot {
    return {
      schema_version: '1.0.0',
      outbox_seq: this.outboxSeq,
      lease_seq: this.leaseSeq,
      consumer_enabled: this.consumerEnabled,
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
    };
  }

  saveToFile(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.toSnapshot(), null, 2) + '\n');
    renameSync(tmp, filePath);
  }

  static loadFromFile(filePath: string): GBrainFeatureFindingCoordinator {
    const coord = new GBrainFeatureFindingCoordinator();
    if (!existsSync(filePath)) return coord;
    const snap = JSON.parse(readFileSync(filePath, 'utf8')) as CoordinatorSnapshot;
    coord.outboxSeq = snap.outbox_seq ?? 0;
    coord.leaseSeq = snap.lease_seq ?? 0;
    coord.consumerEnabled = snap.consumer_enabled ?? true;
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
    return coord;
  }
}

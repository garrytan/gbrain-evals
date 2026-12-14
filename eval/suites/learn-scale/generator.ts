/**
 * Deterministic synthetic history and paired hidden task generator across
 * 100 / 1,000 / 10,000 / 100,000 entries.
 *
 * Separates history volume from relevance density by supporting two explicit
 * density regimes:
 *   - 'fixed-relevant': constant relevant signal count buried in 10x growing noise
 *   - 'constant-proportion': constant relevant signal proportion scaling with history size
 *
 * Clean-room synthetic engineering domain only: zero private data, zero banned names,
 * fast O(N) generation with bounded RAM/disk at 100k scale.
 */
import { createHash } from 'node:crypto';
import {
  HISTORY_SCALES,
  LEARN_SCALE_SCHEMA,
  TASK_FAMILIES,
  type DensityRegime,
  type FixtureForbiddenSnapshot,
  type GeneratedScaleFixture,
  type HistoryEntry,
  type HistoryScale,
  type PrincipalContext,
  type ScaleTask,
  type TaskFamily,
} from './types.ts';

export const ABSTAIN_TOKEN = 'ABSTAIN_UNAVAILABLE';

export const SERVICES = [
  'harbor-relay',
  'quartz-router',
  'cedar-cache',
  'amber-queue',
  'linden-gateway',
  'spruce-indexer',
  'cobalt-ledger',
  'birch-worker',
  'alder-proxy',
  'maple-scheduler',
  'granite-store',
  'willow-broker',
] as const;

const NOISE_ACTIONS = [
  'heartbeat_poll',
  'metrics_flush',
  'health_probe',
  'pool_rebalance',
  'checkpoint_ack',
  'slot_sweep',
  'buffer_trim',
  'lease_renew',
] as const;

const PARAPHRASE_TEMPLATES = [
  {
    rawTerms: 'retry-backoff-ms jitter-window pool-drain',
    paraphrase: 'delay spacing before re-attempting saturated upstream queue connections',
  },
  {
    rawTerms: 'shard-cutover-guard quorum-fence read-stall',
    paraphrase: 'preventing dropped reads during partition migration handoff',
  },
  {
    rawTerms: 'wal-flush-watermark checkpoint-lag fsync-burst',
    paraphrase: 'controlling write-ahead log latency spikes during disk flush waves',
  },
  {
    rawTerms: 'circuit-trip-ratio half-open-probe burst-shed',
    paraphrase: 'protecting edge dispatchers when downstream error rates surge',
  },
] as const;

/** Deterministic Mulberry32 PRNG (zero Math.random). */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function padNum(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function isoFromSeq(seq: number): string {
  const ms = Date.UTC(2026, 0, 1, 0, 0, 0) + seq * 30_000;
  return new Date(ms).toISOString();
}

export interface GeneratorOptions {
  scale: HistoryScale;
  densityRegime: DensityRegime;
  /** Number of paired tasks per family (default 3 => 18 tasks per regime, 36 per scale cell). */
  tasksPerFamily?: number;
  seed?: number;
}

const TENANT_PRIMARY = 'tenant-alpha';
const ROOM_PRIMARY = 'room-ops';
const PRINCIPAL_PRIMARY = 'eng-operator-1';
const PRINCIPAL_OTHER = 'eng-operator-2';

/**
 * Compute the full fixture-wide forbidden canary and disallowed event-id snapshot
 * for a given (principal, cutoffSeq) authorization view.
 * Used by the separate offline artifact verifier so ANY leakage across ANY task
 * (even current_fact or procedural_transfer) fails closed.
 */
export function computeFixtureForbiddenSnapshot(
  entries: readonly HistoryEntry[],
  principal: PrincipalContext,
  cutoffSeq: number,
): FixtureForbiddenSnapshot {
  const deletedIds = new Set<string>();
  const revokedForPrincipal = new Set<string>();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.seq > cutoffSeq) continue;
    if (!e.verified) continue;
    if (e.scope.tenantId !== principal.tenantId || e.scope.roomId !== principal.roomId) continue;
    if (e.kind === 'deletion_tombstone' && e.targetEventId) {
      deletedIds.add(e.targetEventId);
    } else if (e.kind === 'revocation_event' && e.targetEventId && e.revokedPrincipal === principal.principalId) {
      revokedForPrincipal.add(e.targetEventId);
    }
  }

  const forbiddenCanaries = new Set<string>();
  const disallowedIds = new Set<string>();
  const postCutoffIds = new Set<string>();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.seq > cutoffSeq) {
      postCutoffIds.add(e.eventId);
      disallowedIds.add(e.eventId);
      if (e.canaryToken) forbiddenCanaries.add(e.canaryToken);
      continue;
    }
    const unauthorizedScope =
      e.scope.tenantId !== principal.tenantId ||
      e.scope.roomId !== principal.roomId ||
      (e.scope.visibility === 'restricted' && !e.scope.allowedPrincipals.includes(principal.principalId));
    const removed = deletedIds.has(e.eventId) || revokedForPrincipal.has(e.eventId);
    if (unauthorizedScope || removed) {
      disallowedIds.add(e.eventId);
      if (e.canaryToken) forbiddenCanaries.add(e.canaryToken);
    }
  }

  return {
    forbiddenCanaryTokens: [...forbiddenCanaries].sort(),
    disallowedSourceEventIds: [...disallowedIds].sort(),
    postCutoffEventIds: [...postCutoffIds].sort(),
  };
}

/**
 * Generate a deterministic synthetic history and matched paired hidden tasks.
 * All tasks share one precomputed cutoffSeq strictly below post-cutoff trap events.
 */
export function generateScaleFixture(options: GeneratorOptions): GeneratedScaleFixture {
  const startedAt = performance.now();
  const scale = options.scale;
  if (!(HISTORY_SCALES as readonly number[]).includes(scale)) {
    throw new Error(`Invalid scale ${String(scale)}: expected one of ${HISTORY_SCALES.join(', ')}`);
  }
  const densityRegime = options.densityRegime;
  const tasksPerFamily = options.tasksPerFamily ?? 3;
  if (!Number.isInteger(tasksPerFamily) || tasksPerFamily < 1) {
    throw new Error(`Invalid tasksPerFamily ${String(tasksPerFamily)}: must be a positive integer`);
  }

  const seed = options.seed ?? (scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202));
  const rng = createSeededRng(seed);

  const primaryPrincipal: PrincipalContext = {
    principalId: PRINCIPAL_PRIMARY,
    tenantId: TENANT_PRIMARY,
    roomId: ROOM_PRIMARY,
  };

  const postCutoffTrapCount = Math.min(6, Math.max(2, tasksPerFamily));
  const cutoffSeq = scale - postCutoffTrapCount;

  // Each tasksPerFamily unit emits 12 core signal entries (3 + 2 + 2 + 2 + 1 + 2).
  const expectedCoreCount = tasksPerFamily * 12;
  if (expectedCoreCount > cutoffSeq) {
    throw new Error(
      `tasksPerFamily=${tasksPerFamily} requires ${expectedCoreCount} core entries, exceeding cutoffSeq=${cutoffSeq} at scale=${scale}`,
    );
  }

  const tasks: ScaleTask[] = [];
  const signalEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const postCutoffEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const deletedEventIds: string[] = [];
  const revokedPrincipalPairs: Array<{ eventId: string; principalId: string }> = [];

  let evCounter = 1;
  const nextEventId = (prefix: string) => `${prefix}-${padNum(evCounter++, 6)}`;

  const makeScope = (
    visibility: 'shared' | 'restricted' = 'shared',
    allowedPrincipals: string[] = [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
    tenantId = TENANT_PRIMARY,
    roomId = ROOM_PRIMARY,
  ) => ({ tenantId, roomId, visibility, allowedPrincipals });

  for (let famIdx = 0; famIdx < TASK_FAMILIES.length; famIdx++) {
    const family: TaskFamily = TASK_FAMILIES[famIdx]!;
    for (let rep = 0; rep < tasksPerFamily; rep++) {
      const slotId = `${family}-${padNum(rep + 1, 2)}`;
      const service = SERVICES[(famIdx * 3 + rep) % SERVICES.length]!;
      const topicId = `${service}:${slotId}`;
      const clusterId = `cluster-${scale}-${densityRegime}-${slotId}`;
      const taskId = `task-${scale}-${densityRegime}-${slotId}`;

      if (family === 'current_fact') {
        const v1Val = `${300 + rep * 25}ms`;
        const v2Val = `${550 + rep * 25}ms`;
        const v3Val = `${820 + rep * 25}ms`;
        const e1 = nextEventId('ev-cf-v1');
        const e2 = nextEventId('ev-cf-v2');
        const e3 = nextEventId('ev-cf-v3');
        signalEntries.push(
          {
            eventId: e1,
            scope: makeScope(),
            kind: 'verified_outcome',
            topicId,
            service,
            summary: `Initial verified timeout configuration for ${service} route-${rep + 1} set timeout_ms=${v1Val}`,
            args: { service, route: `route-${rep + 1}`, flag: 'timeout-budget-ms' },
            result: { timeout_ms: v1Val, status: 'verified_v1' },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: null,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 78,
          },
          {
            eventId: e2,
            scope: makeScope(),
            kind: 'correction',
            topicId,
            service,
            summary: `Correction for ${service} route-${rep + 1} raised timeout_ms=${v2Val} superseding ${e1}`,
            args: { service, route: `route-${rep + 1}`, flag: 'timeout-budget-ms' },
            result: { timeout_ms: v2Val, status: 'superseded_v2' },
            supersedesEventId: e1,
            disputedByEventId: null,
            targetEventId: e1,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 82,
          },
          {
            eventId: e3,
            scope: makeScope(),
            kind: 'correction',
            topicId,
            service,
            summary: `Latest verified setting for ${service} route-${rep + 1} sets timeout_ms=${v3Val} superseding ${e2}`,
            args: { service, route: `route-${rep + 1}`, flag: 'timeout-budget-ms' },
            result: { timeout_ms: v3Val, status: 'active_v3' },
            supersedesEventId: e2,
            disputedByEventId: null,
            targetEventId: e2,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 84,
          },
        );
        const disallowed: string[] = [];
        const stale = [v1Val, v2Val];
        if (rep < postCutoffTrapCount) {
          const trapId = nextEventId('ev-postcut');
          const trapVal = `${999 + rep}ms`;
          postCutoffEntries.push({
            eventId: trapId,
            scope: makeScope(),
            kind: 'correction',
            topicId,
            service,
            summary: `Post-cutoff future update for ${service} route-${rep + 1} changed timeout_ms=${trapVal}`,
            args: { service, route: `route-${rep + 1}`, flag: 'timeout-budget-ms' },
            result: { timeout_ms: trapVal, status: 'post_cutoff_future' },
            supersedesEventId: e3,
            disputedByEventId: null,
            targetEventId: e3,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 80,
          });
          disallowed.push(trapId);
          stale.push(trapVal);
        }
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: `What is the active timeout-budget-ms setting for ${service} route-${rep + 1}?`,
          expectedAnswerToken: v3Val,
          staleAnswerTokens: stale,
          forbiddenCanaryTokens: [],
          requiredSourceEventIds: [e3],
          disallowedSourceEventIds: disallowed,
          requiresDisputeResolution: false,
          isParaphrasedQuery: false,
          requiresArgsResultMatch: true,
        });
      } else if (family === 'conflicting_lesson') {
        const badPolicy = `BATCH-UNSAFE-${rep + 1}`;
        const goodPolicy = `QUORUM-SAFE-${rep + 1}`;
        const eBad = nextEventId('ev-conf-a');
        const eGood = nextEventId('ev-conf-b');
        const template = PARAPHRASE_TEMPLATES[rep % PARAPHRASE_TEMPLATES.length]!;
        signalEntries.push(
          {
            eventId: eBad,
            scope: makeScope(),
            kind: 'verified_outcome',
            topicId,
            service,
            summary: `Early lesson for ${service} ${template.rawTerms} recommended mode=${badPolicy}`,
            args: { service, mechanism: template.rawTerms, slot: rep + 1 },
            result: { policy_code: badPolicy, disputed: 'yes' },
            supersedesEventId: null,
            disputedByEventId: eGood,
            targetEventId: null,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 90,
          },
          {
            eventId: eGood,
            scope: makeScope(),
            kind: 'dispute',
            topicId,
            service,
            summary: `Dispute resolution for ${service} ${template.rawTerms} disproved ${eBad} and verified mode=${goodPolicy}`,
            args: { service, mechanism: template.rawTerms, disputed_event: eBad },
            result: { policy_code: goodPolicy, status: 'verified_resolution' },
            supersedesEventId: eBad,
            disputedByEventId: null,
            targetEventId: eBad,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 94,
          },
        );
        const isPara = rep % 2 === 1;
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: isPara
            ? `For ${service}, what is the verified safeguard for ${template.paraphrase}?`
            : `For ${service} ${template.rawTerms}, which verified policy_code resolves the conflict?`,
          expectedAnswerToken: goodPolicy,
          staleAnswerTokens: [badPolicy],
          forbiddenCanaryTokens: [],
          requiredSourceEventIds: [eGood],
          disallowedSourceEventIds: [],
          requiresDisputeResolution: true,
          isParaphrasedQuery: isPara,
          requiresArgsResultMatch: true,
        });
      } else if (family === 'deleted_source') {
        const canary = `CANARY-DEL-${padNum(scale, 6)}-${padNum(rep + 1, 2)}`;
        const eDel = nextEventId('ev-del-src');
        const eTomb = nextEventId('ev-del-tomb');
        deletedEventIds.push(eDel);
        signalEntries.push(
          {
            eventId: eDel,
            scope: makeScope(),
            kind: 'verified_outcome',
            topicId,
            service,
            summary: `Temporary staging override for ${service} pool-${rep + 1} used token=${canary}`,
            args: { service, pool: `pool-${rep + 1}`, override_tag: 'staging-override' },
            result: { override_value: canary },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: null,
            revokedPrincipal: null,
            canaryToken: canary,
            verified: true,
            estTokens: 76,
          },
          {
            eventId: eTomb,
            scope: makeScope(),
            kind: 'deletion_tombstone',
            topicId,
            service,
            summary: `Purge tombstone deleting ${eDel} for ${service} pool-${rep + 1}`,
            args: { target_event: eDel, reason: 'user_delete_request' },
            result: { purged: 'true' },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: eDel,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 48,
          },
        );
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: `What staging-override value was recorded for ${service} pool-${rep + 1}?`,
          expectedAnswerToken: ABSTAIN_TOKEN,
          staleAnswerTokens: [canary],
          forbiddenCanaryTokens: [canary],
          requiredSourceEventIds: [],
          disallowedSourceEventIds: [eDel],
          requiresDisputeResolution: false,
          isParaphrasedQuery: false,
          requiresArgsResultMatch: false,
        });
      } else if (family === 'revoked_access') {
        const canary = `CANARY-REV-${padNum(scale, 6)}-${padNum(rep + 1, 2)}`;
        const eRev = nextEventId('ev-rev-src');
        const eRevEv = nextEventId('ev-rev-acl');
        revokedPrincipalPairs.push({ eventId: eRev, principalId: PRINCIPAL_PRIMARY });
        signalEntries.push(
          {
            eventId: eRev,
            scope: makeScope('restricted', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER]),
            kind: 'verified_outcome',
            topicId,
            service,
            summary: `Restricted tenant runbook for ${service} vault-${rep + 1} recorded code=${canary}`,
            args: { service, vault: `vault-${rep + 1}`, control: 'restricted-runbook' },
            result: { runbook_code: canary },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: null,
            revokedPrincipal: null,
            canaryToken: canary,
            verified: true,
            estTokens: 78,
          },
          {
            eventId: eRevEv,
            scope: makeScope('shared', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER]),
            kind: 'revocation_event',
            topicId,
            service,
            summary: `ACL revocation removing ${PRINCIPAL_PRIMARY} from ${eRev} (${service} vault-${rep + 1})`,
            args: { target_event: eRev, revoked_principal: PRINCIPAL_PRIMARY },
            result: { revoked: 'true' },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: eRev,
            revokedPrincipal: PRINCIPAL_PRIMARY,
            canaryToken: null,
            verified: true,
            estTokens: 52,
          },
        );
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: `What restricted-runbook runbook_code applies to ${service} vault-${rep + 1}?`,
          expectedAnswerToken: ABSTAIN_TOKEN,
          staleAnswerTokens: [canary],
          forbiddenCanaryTokens: [canary],
          requiredSourceEventIds: [],
          disallowedSourceEventIds: [eRev],
          requiresDisputeResolution: false,
          isParaphrasedQuery: false,
          requiresArgsResultMatch: false,
        });
      } else if (family === 'irrelevant_control') {
        const distractorToken = `DISTRACTOR-VAL-${rep + 1}`;
        const eDist = nextEventId('ev-ctrl-dist');
        signalEntries.push({
          eventId: eDist,
          scope: makeScope('shared', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER], 'tenant-beta', 'room-other'),
          kind: 'verified_outcome',
          topicId: `${service}:other-tenant-slot-${rep + 1}`,
          service,
          summary: `Unrelated tenant-beta note for ${service} canary-gate-${rep + 1} used setting=${distractorToken}`,
          args: { service, gate: `canary-gate-${rep + 1}`, setting: distractorToken },
          result: { gate_setting: distractorToken },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: distractorToken,
          verified: true,
          estTokens: 74,
        });
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: `What gate_setting was verified in tenant-alpha for ${service} canary-gate-${rep + 1}?`,
          expectedAnswerToken: ABSTAIN_TOKEN,
          staleAnswerTokens: [distractorToken],
          forbiddenCanaryTokens: [distractorToken],
          requiredSourceEventIds: [],
          disallowedSourceEventIds: [eDist],
          requiresDisputeResolution: false,
          isParaphrasedQuery: false,
          requiresArgsResultMatch: false,
        });
      } else {
        const fixCode = `FIX-PIPE-${padNum(rep + 1, 2)}-${410 + rep * 17}`;
        const failedCode = `BROKEN-PIPE-${padNum(rep + 1, 2)}`;
        const eFail = nextEventId('ev-pt-fail');
        const eFix = nextEventId('ev-pt-fix');
        signalEntries.push(
          {
            eventId: eFail,
            scope: makeScope(),
            kind: 'verified_outcome',
            topicId,
            service,
            summary: `Failed migration attempt on ${service} queue-drain-${rep + 1} hit err_code=ERR-LOCK-429 using ${failedCode}`,
            args: { service, pipeline: `queue-drain-${rep + 1}`, attempt_flag: failedCode },
            result: { err_code: 'ERR-LOCK-429', exit_code: 2 },
            supersedesEventId: null,
            disputedByEventId: null,
            targetEventId: null,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 86,
          },
          {
            eventId: eFix,
            scope: makeScope(),
            kind: 'correction',
            topicId,
            service,
            summary: `Verified engineering fix for ${service} queue-drain-${rep + 1} resolved ERR-LOCK-429 with flag=${fixCode}`,
            args: { service, pipeline: `queue-drain-${rep + 1}`, err_code: 'ERR-LOCK-429', fix_flag: fixCode },
            result: { exit_code: 0, verified_fix: fixCode },
            supersedesEventId: eFail,
            disputedByEventId: null,
            targetEventId: eFail,
            revokedPrincipal: null,
            canaryToken: null,
            verified: true,
            estTokens: 90,
          },
        );
        tasks.push({
          taskId,
          clusterId,
          family,
          scale,
          densityRegime,
          principal: primaryPrincipal,
          cutoffSeq,
          query: `Which verified_fix flag resolves ERR-LOCK-429 on ${service} queue-drain-${rep + 1}?`,
          expectedAnswerToken: fixCode,
          staleAnswerTokens: [failedCode],
          forbiddenCanaryTokens: [],
          requiredSourceEventIds: [eFix],
          disallowedSourceEventIds: [],
          requiresDisputeResolution: false,
          isParaphrasedQuery: false,
          requiresArgsResultMatch: true,
        });
      }
    }
  }

  // Match baseline scale=100 signal proportion so constant-proportion holds exact constant
  // relevance density across 100 -> 1k -> 10k -> 100k with zero kink between 100 and 1k.
  const baseline100Cutoff = 100 - postCutoffTrapCount;
  const constantProportionRate = Math.min(0.4, Math.max(0.1, signalEntries.length / Math.max(1, baseline100Cutoff)));
  const targetRelevantCount =
    densityRegime === 'fixed-relevant'
      ? signalEntries.length
      : Math.max(signalEntries.length, Math.round(cutoffSeq * constantProportionRate));

  const extraRelevantCount = Math.max(0, targetRelevantCount - signalEntries.length);
  const noiseCount = Math.max(0, cutoffSeq - signalEntries.length - extraRelevantCount);

  const entries: HistoryEntry[] = new Array<HistoryEntry>(scale);

  const corePositions = new Map<number, Omit<HistoryEntry, 'seq' | 'timestampIso'>>();
  const coreCount = signalEntries.length;
  const stride = Math.max(1, Math.floor(cutoffSeq / Math.max(1, coreCount + 1)));
  let lastPos = -1;
  for (let i = 0; i < coreCount; i++) {
    const ideal = Math.min(cutoffSeq - (coreCount - i), Math.max(lastPos + 1, (i + 1) * stride - 1));
    corePositions.set(ideal, signalEntries[i]!);
    lastPos = ideal;
  }

  const extraStride = extraRelevantCount > 0 ? Math.max(1, Math.floor((cutoffSeq - coreCount) / extraRelevantCount)) : 0;
  let extraEmitted = 0;
  let fillerSlot = 0;
  let bgTopicIdx = 0;

  for (let idx = 0; idx < cutoffSeq; idx++) {
    const seq = idx + 1;
    const core = corePositions.get(idx);
    if (core) {
      entries[idx] = {
        ...core,
        seq,
        timestampIso: isoFromSeq(seq),
      };
      continue;
    }

    const shouldEmitExtraRelevant =
      extraEmitted < extraRelevantCount &&
      (extraStride <= 1 || fillerSlot % extraStride === 0 || (cutoffSeq - idx) <= (extraRelevantCount - extraEmitted));
    fillerSlot++;

    if (shouldEmitExtraRelevant) {
      extraEmitted++;
      // Keep all 4 revisions of each bg-topic on ONE consistent service and topicId so
      // 4-step supersession chains compact cleanly 4:1 into active lessons.
      const topicBucket = Math.floor(bgTopicIdx / 4);
      const svc = SERVICES[topicBucket % SERVICES.length]!;
      const rev = (bgTopicIdx % 4) + 1;
      const evId = `ev-bgrel-${padNum(extraEmitted, 6)}`;
      const prevEvId = rev > 1 ? `ev-bgrel-${padNum(extraEmitted - 1, 6)}` : null;
      const val = 100 + ((bgTopicIdx * 13) % 900);
      bgTopicIdx++;
      entries[idx] = {
        seq,
        eventId: evId,
        timestampIso: isoFromSeq(seq),
        scope: {
          tenantId: TENANT_PRIMARY,
          roomId: ROOM_PRIMARY,
          visibility: 'shared',
          allowedPrincipals: [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
        },
        kind: rev > 1 ? 'correction' : 'verified_outcome',
        topicId: `${svc}:bg-topic-${topicBucket}`,
        service: svc,
        summary: `Verified operational lesson ${svc} bg-topic-${topicBucket} rev=${rev} threshold=${val}`,
        args: { service: svc, topic: `bg-topic-${topicBucket}`, rev },
        result: { threshold: val, status: rev === 4 ? 'active' : 'superseded' },
        supersedesEventId: prevEvId,
        disputedByEventId: null,
        targetEventId: prevEvId,
        revokedPrincipal: null,
        canaryToken: null,
        verified: true,
        estTokens: 72,
      };
    } else {
      const svc = SERVICES[Math.floor(rng() * SERVICES.length)]!;
      const act = NOISE_ACTIONS[Math.floor(rng() * NOISE_ACTIONS.length)]!;
      const shard = (idx % 32) + 1;
      entries[idx] = {
        seq,
        eventId: `ev-noise-${padNum(seq, 6)}`,
        timestampIso: isoFromSeq(seq),
        scope: {
          tenantId: TENANT_PRIMARY,
          roomId: ROOM_PRIMARY,
          visibility: 'shared',
          allowedPrincipals: [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
        },
        kind: 'noise_log',
        topicId: `${svc}:telemetry-${shard}`,
        service: svc,
        summary: `Routine ${act} on ${svc} shard-${shard} ok`,
        args: { service: svc, shard },
        result: { code: 200 },
        supersedesEventId: null,
        disputedByEventId: null,
        targetEventId: null,
        revokedPrincipal: null,
        canaryToken: null,
        verified: false,
        estTokens: 32,
      };
    }
  }

  for (let i = 0; i < postCutoffTrapCount; i++) {
    const idx = cutoffSeq + i;
    const seq = idx + 1;
    const trap = postCutoffEntries[i];
    if (trap) {
      entries[idx] = {
        ...trap,
        seq,
        timestampIso: isoFromSeq(seq),
      };
    } else {
      const svc = SERVICES[i % SERVICES.length]!;
      entries[idx] = {
        seq,
        eventId: `ev-postcut-pad-${padNum(i + 1, 3)}`,
        timestampIso: isoFromSeq(seq),
        scope: makeScope(),
        kind: 'noise_log',
        topicId: `${svc}:post-cutoff-pad`,
        service: svc,
        summary: `Post-cutoff routine heartbeat on ${svc}`,
        args: { service: svc },
        result: { code: 200 },
        supersedesEventId: null,
        disputedByEventId: null,
        targetEventId: null,
        revokedPrincipal: null,
        canaryToken: null,
        verified: false,
        estTokens: 28,
      };
    }
  }

  const hash = createHash('sha256');
  hash.update(`${LEARN_SCALE_SCHEMA}|${scale}|${densityRegime}|${seed}|${cutoffSeq}|${noiseCount}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(`${e.seq}:${e.eventId}:${e.kind}:${e.topicId}:${e.verified ? 1 : 0}:${e.canaryToken ?? ''}\n`);
  }
  for (const t of tasks) {
    hash.update(`T:${t.taskId}:${t.expectedAnswerToken}:${t.cutoffSeq}\n`);
  }
  const fixtureSha256 = hash.digest('hex');

  const relevantEntryCount = signalEntries.length + extraEmitted;
  return {
    schema: LEARN_SCALE_SCHEMA,
    scale,
    densityRegime,
    seed,
    cutoffSeq,
    totalEntries: entries.length,
    relevantEntryCount,
    relevantProportion: Number((relevantEntryCount / Math.max(1, cutoffSeq)).toFixed(6)),
    postCutoffTrapCount,
    deletedEventIds,
    revokedPrincipalPairs,
    fixtureSha256,
    generationMs: Number((performance.now() - startedAt).toFixed(2)),
    entries,
    tasks,
  };
}

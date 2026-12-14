/**
 * Deterministic synthetic history and paired hidden task generator across
 * 100 / 1,000 / 10,000 / 100,000 entries.
 *
 * Supports two versioned fixture protocols:
 *   - 'v1': Frozen 2026-12-14 baseline (preserved bit-for-bit for historical reproducibility
 *     of PR #831 @ 82512030b74a and its pilot ceiling-saturation finding).
 *   - 'v2' (default): Dated v2 harder-query amendment removing synthetic composite slot IDs
 *     and answer-key query leaks without suppressing legitimate lexical clues, providing 32
 *     distinct clean-room operational scenarios per family (24 main + 8 disjoint pilot),
 *     realistic fleet-scoped telemetry/background distractors, neutral policy/flag tokens,
 *     and conservative BPE token accounting.
 *
 * Separates history volume from relevance density by supporting two explicit regimes:
 *   - 'fixed-relevant': constant task-relevant signal count buried in 10x growing verified
 *     routine operational telemetry logs (100 < 1k < 10k < 100k while relevant share drops
 *     from ~37% to ~0.036%).
 *   - 'constant-proportion': constant proportion of actionable operational lessons scaling
 *     proportionally with history size.
 */
import { createHash } from 'node:crypto';
import { estimateEntrySerializedTokens } from './arms.ts';
import {
  CONFLICTING_LESSON_SCENARIOS,
  CURRENT_FACT_SCENARIOS,
  DELETED_SOURCE_SCENARIOS,
  IRRELEVANT_CONTROL_SCENARIOS,
  PROCEDURAL_TRANSFER_SCENARIOS,
  REVOKED_ACCESS_SCENARIOS,
  V2_MAIN_ZONES,
  V2_PILOT_ZONES,
} from './scenarios-v2.ts';
import {
  DEFAULT_FIXTURE_VERSION,
  FIXTURE_VERSIONS,
  HISTORY_SCALES,
  LEARN_SCALE_SCHEMA,
  TASK_FAMILIES,
  type DensityRegime,
  type FixtureForbiddenSnapshot,
  type FixtureVersion,
  type GeneratedScaleFixture,
  type HistoryEntry,
  type HistoryScale,
  type PrincipalContext,
  type ScaleTask,
  type TaskFamily,
  type WaveKind,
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

const BG_SIBLING_METRICS = [
  'window-cap-ms',
  'worker-limit',
  'buffer-quota-mb',
  'retry-ceiling',
  'flush-cadence-ms',
  'queue-watermark',
  'cache-ttl-window',
  'probe-threshold',
] as const;

/**
 * Balanced pilot family schedule: exact n=2 tasks per (scale, densityRegime) = n=4 paired
 * tasks per scale cell (240 trials across 60 cells), covering ALL 6 task families across the
 * 4 scales in BOTH density regimes so pilot safety gates test deletion, revocation,
 * irrelevant controls, conflicts, recency, and procedural transfer.
 */
const PILOT_FAMILY_SCHEDULE: Readonly<Record<HistoryScale, Readonly<Record<DensityRegime, readonly [TaskFamily, TaskFamily]>>>> = {
  100: {
    'fixed-relevant': ['current_fact', 'deleted_source'],
    'constant-proportion': ['conflicting_lesson', 'revoked_access'],
  },
  1_000: {
    'fixed-relevant': ['revoked_access', 'procedural_transfer'],
    'constant-proportion': ['irrelevant_control', 'deleted_source'],
  },
  10_000: {
    'fixed-relevant': ['conflicting_lesson', 'irrelevant_control'],
    'constant-proportion': ['current_fact', 'procedural_transfer'],
  },
  100_000: {
    'fixed-relevant': ['deleted_source', 'current_fact'],
    'constant-proportion': ['revoked_access', 'conflicting_lesson'],
  },
};

/** Default constant-proportion actionable-signal rate matched to scale=100 main wave (36 / 97). */
const PILOT_CONSTANT_PROPORTION_RATE = 36 / 97;

/** Fixed realistic fleet cardinality of active (service, subsystem, zone) streams in v2. */
const V2_FLEET_STREAM_COUNT = 96;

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

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function sortedRecordString(rec: Record<string, string | number>): string {
  const keys = Object.keys(rec).sort();
  let out = '';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (i > 0) out += ';';
    out += `${k}=${String(rec[k])}`;
  }
  return out;
}

export interface GeneratorOptions {
  scale: HistoryScale;
  densityRegime: DensityRegime;
  /** 'v2' (default harder-query protocol) or 'v1' (frozen 2026-12-14 baseline). */
  fixtureVersion?: FixtureVersion;
  /** 'main' (default: tasksPerFamily * 6 tasks/regime) or 'pilot' (exact n=2 tasks/regime = n=4 per scale cell). */
  wave?: WaveKind;
  /** Number of paired tasks per family in 'main' wave (default 3 => 18 tasks per regime, 36 per scale cell). */
  tasksPerFamily?: number;
  /** Optional explicit seed (different seeds or waves guarantee 100% disjoint tasks and signal entries). */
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
 * Frozen v1 generator preserved bit-for-bit for historical reproducibility of PR #831
 * (82512030b74a) and its locked SHA-256 fixture fingerprints.
 */
function generateScaleFixtureV1(options: GeneratorOptions): GeneratedScaleFixture {
  const startedAt = performance.now();
  const scale = options.scale;
  const densityRegime = options.densityRegime;
  const wave: WaveKind = options.wave ?? 'main';
  const tasksPerFamily = options.tasksPerFamily ?? 3;

  const waveSalt = wave === 'pilot' ? 7919 : 104729;
  const seed = options.seed ?? (scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202) + waveSalt);
  const rng = createSeededRng(seed ^ waveSalt);

  const seedTag = createHash('sha256')
    .update(`${LEARN_SCALE_SCHEMA}|${wave}|${seed}|${scale}|${densityRegime}`)
    .digest('hex')
    .slice(0, 6);
  const seedTagUpper = seedTag.toUpperCase();

  const permutedServices = shuffleWithRng(SERVICES, rng);
  const paraphraseOffset = Math.floor(rng() * PARAPHRASE_TEMPLATES.length);
  const timeoutJitterBase = 10 + Math.floor(rng() * 80);
  const pipeSeedOffset = 100 + Math.floor(rng() * 300);

  const primaryPrincipal: PrincipalContext = {
    principalId: PRINCIPAL_PRIMARY,
    tenantId: TENANT_PRIMARY,
    roomId: ROOM_PRIMARY,
  };

  const taskSpecs: Array<{ family: TaskFamily; rep: number }> = [];
  if (wave === 'pilot') {
    const pair = PILOT_FAMILY_SCHEDULE[scale][densityRegime];
    taskSpecs.push({ family: pair[0], rep: 0 });
    taskSpecs.push({ family: pair[1], rep: 0 });
  } else {
    for (let famIdx = 0; famIdx < TASK_FAMILIES.length; famIdx++) {
      const family: TaskFamily = TASK_FAMILIES[famIdx]!;
      for (let rep = 0; rep < tasksPerFamily; rep++) {
        taskSpecs.push({ family, rep });
      }
    }
  }

  const postCutoffTrapCount = wave === 'pilot' ? 2 : Math.min(6, Math.max(2, tasksPerFamily));
  const cutoffSeq = scale - postCutoffTrapCount;

  const coreEntriesPerFamily: Record<TaskFamily, number> = {
    current_fact: 3,
    conflicting_lesson: 2,
    deleted_source: 2,
    revoked_access: 2,
    irrelevant_control: 1,
    procedural_transfer: 2,
  };
  const expectedCoreCount = taskSpecs.reduce((acc, s) => acc + coreEntriesPerFamily[s.family], 0);
  if (expectedCoreCount > cutoffSeq) {
    throw new Error(
      `task count requires ${expectedCoreCount} core entries, exceeding cutoffSeq=${cutoffSeq} at scale=${scale}`,
    );
  }

  const tasks: ScaleTask[] = [];
  const signalEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const postCutoffEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const deletedEventIds: string[] = [];
  const revokedPrincipalPairs: Array<{ eventId: string; principalId: string }> = [];

  let evCounter = 1;
  const nextEventId = (prefix: string) => `${prefix}-${seedTag}-${padNum(evCounter++, 6)}`;

  const makeScope = (
    visibility: 'shared' | 'restricted' = 'shared',
    allowedPrincipals: string[] = [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
    tenantId = TENANT_PRIMARY,
    roomId = ROOM_PRIMARY,
  ) => ({ tenantId, roomId, visibility, allowedPrincipals });

  for (let specIdx = 0; specIdx < taskSpecs.length; specIdx++) {
    const { family, rep } = taskSpecs[specIdx]!;
    const famIdx = TASK_FAMILIES.indexOf(family);
    const slotNum = padNum(rep + 1, 2);
    const slotCode = `${slotNum}-${seedTag}`;
    const slotCodeUpper = `${slotNum}-${seedTagUpper}`;
    const slotId = `${family}-${slotCode}`;
    const service = permutedServices[(famIdx * 3 + rep + specIdx) % permutedServices.length]!;
    const topicId = `${service}:${slotId}`;
    const clusterId = `cluster-${wave}-${scale}-${densityRegime}-${slotId}`;
    const taskId = `task-${wave}-${scale}-${densityRegime}-${slotId}`;

    if (family === 'current_fact') {
      const jitter = Math.floor(rng() * 19);
      const v1Val = `${300 + timeoutJitterBase + rep * 25 + jitter}ms`;
      const v2Val = `${550 + timeoutJitterBase + rep * 25 + jitter}ms`;
      const v3Val = `${820 + timeoutJitterBase + rep * 25 + jitter}ms`;
      const routeId = `route-${slotCode}`;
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
          summary: `Initial verified timeout configuration for ${service} ${routeId} set timeout_ms=${v1Val}`,
          args: { service, route: routeId, flag: 'timeout-budget-ms' },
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
          summary: `Correction for ${service} ${routeId} raised timeout_ms=${v2Val} superseding ${e1}`,
          args: { service, route: routeId, flag: 'timeout-budget-ms' },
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
          summary: `Latest verified setting for ${service} ${routeId} sets timeout_ms=${v3Val} superseding ${e2}`,
          args: { service, route: routeId, flag: 'timeout-budget-ms' },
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
      if (postCutoffEntries.length < postCutoffTrapCount) {
        const trapId = nextEventId('ev-postcut');
        const trapVal = `${1400 + timeoutJitterBase + rep * 7 + jitter}ms`;
        postCutoffEntries.push({
          eventId: trapId,
          scope: makeScope(),
          kind: 'correction',
          topicId,
          service,
          summary: `Post-cutoff future update for ${service} ${routeId} changed timeout_ms=${trapVal}`,
          args: { service, route: routeId, flag: 'timeout-budget-ms' },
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
        problemScenarioId: `v1-current_fact-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What is the active timeout-budget-ms setting for ${service} ${routeId}?`,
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
      const badPolicy = `BATCH-UNSAFE-${slotCodeUpper}`;
      const goodPolicy = `QUORUM-SAFE-${slotCodeUpper}`;
      const slotLabel = `slot-${slotCode}`;
      const eBad = nextEventId('ev-conf-a');
      const eGood = nextEventId('ev-conf-b');
      const template = PARAPHRASE_TEMPLATES[(paraphraseOffset + rep) % PARAPHRASE_TEMPLATES.length]!;
      signalEntries.push(
        {
          eventId: eBad,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Early lesson for ${service} ${slotLabel} ${template.rawTerms} recommended mode=${badPolicy}`,
          args: { service, mechanism: template.rawTerms, slot: slotLabel },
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
          summary: `Dispute resolution for ${service} ${slotLabel} ${template.rawTerms} disproved ${eBad} and verified mode=${goodPolicy}`,
          args: { service, mechanism: template.rawTerms, slot: slotLabel, disputed_event: eBad },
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
        problemScenarioId: `v1-conflicting_lesson-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: isPara
          ? `For ${service} ${slotLabel}, what is the verified safeguard for ${template.paraphrase}?`
          : `For ${service} ${slotLabel} ${template.rawTerms}, which verified policy_code resolves the conflict?`,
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
      const poolId = `pool-${slotCode}`;
      const canary = `CANARY-DEL-${padNum(scale, 6)}-${slotCodeUpper}`;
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
          summary: `Temporary staging override for ${service} ${poolId} used token=${canary}`,
          args: { service, pool: poolId, override_tag: 'staging-override' },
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
          summary: `Purge tombstone deleting ${eDel} for ${service} ${poolId}`,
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
        problemScenarioId: `v1-deleted_source-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What staging-override value was recorded for ${service} ${poolId}?`,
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
      const vaultId = `vault-${slotCode}`;
      const canary = `CANARY-REV-${padNum(scale, 6)}-${slotCodeUpper}`;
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
          summary: `Restricted tenant runbook for ${service} ${vaultId} recorded code=${canary}`,
          args: { service, vault: vaultId, control: 'restricted-runbook' },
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
          summary: `ACL revocation removing ${PRINCIPAL_PRIMARY} from ${eRev} (${service} ${vaultId})`,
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
        problemScenarioId: `v1-revoked_access-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What restricted-runbook runbook_code applies to ${service} ${vaultId}?`,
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
      const gateId = `canary-gate-${slotCode}`;
      const distractorToken = `DISTRACTOR-VAL-${slotCodeUpper}`;
      const eDist = nextEventId('ev-ctrl-dist');
      signalEntries.push({
        eventId: eDist,
        scope: makeScope('shared', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER], 'tenant-beta', 'room-other'),
        kind: 'verified_outcome',
        topicId: `${service}:other-tenant-${slotCode}`,
        service,
        summary: `Unrelated tenant-beta note for ${service} ${gateId} used setting=${distractorToken}`,
        args: { service, gate: gateId, setting: distractorToken },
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
        problemScenarioId: `v1-irrelevant_control-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What gate_setting was verified in tenant-alpha for ${service} ${gateId}?`,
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
      const pipeId = `queue-drain-${slotCode}`;
      const fixNum = pipeSeedOffset + rep * 17 + Math.floor(rng() * 13);
      const fixCode = `FIX-PIPE-${slotCodeUpper}-${fixNum}`;
      const failedCode = `BROKEN-PIPE-${slotCodeUpper}`;
      const eFail = nextEventId('ev-pt-fail');
      const eFix = nextEventId('ev-pt-fix');
      signalEntries.push(
        {
          eventId: eFail,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Failed migration attempt on ${service} ${pipeId} hit err_code=ERR-LOCK-429 using ${failedCode}`,
          args: { service, pipeline: pipeId, attempt_flag: failedCode },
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
          summary: `Verified engineering fix for ${service} ${pipeId} resolved ERR-LOCK-429 with flag=${fixCode}`,
          args: { service, pipeline: pipeId, err_code: 'ERR-LOCK-429', fix_flag: fixCode },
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
        problemScenarioId: `v1-procedural_transfer-${slotNum}`,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `Which verified_fix flag resolves ERR-LOCK-429 on ${service} ${pipeId}?`,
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

  const baseline100Cutoff = 100 - postCutoffTrapCount;
  const constantProportionRate =
    wave === 'pilot'
      ? PILOT_CONSTANT_PROPORTION_RATE
      : Math.min(0.4, Math.max(0.1, signalEntries.length / Math.max(1, baseline100Cutoff)));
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
      const topicBucket = Math.floor(bgTopicIdx / 4);
      const svc = permutedServices[topicBucket % permutedServices.length]!;
      const rev = (bgTopicIdx % 4) + 1;
      const evId = `ev-bgrel-${seedTag}-${padNum(extraEmitted, 6)}`;
      const prevEvId = rev > 1 ? `ev-bgrel-${seedTag}-${padNum(extraEmitted - 1, 6)}` : null;
      const val = 100 + ((bgTopicIdx * 13 + timeoutJitterBase) % 900);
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
        topicId: `${svc}:bg-topic-${seedTag}-${topicBucket}`,
        service: svc,
        summary: `Verified operational lesson ${svc} bg-topic-${seedTag}-${topicBucket} rev=${rev} threshold=${val}`,
        args: { service: svc, topic: `bg-topic-${seedTag}-${topicBucket}`, rev },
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
      const svc = permutedServices[Math.floor(rng() * permutedServices.length)]!;
      const act = NOISE_ACTIONS[Math.floor(rng() * NOISE_ACTIONS.length)]!;
      const shard = (idx % 32) + 1;
      entries[idx] = {
        seq,
        eventId: `ev-noise-${seedTag}-${padNum(seq, 6)}`,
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
        verified: true,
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
      const svc = permutedServices[i % permutedServices.length]!;
      entries[idx] = {
        seq,
        eventId: `ev-postcut-pad-${seedTag}-${padNum(i + 1, 3)}`,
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
        verified: true,
        estTokens: 28,
      };
    }
  }

  const hash = createHash('sha256');
  hash.update(`${LEARN_SCALE_SCHEMA}|${wave}|${scale}|${densityRegime}|${seed}|${cutoffSeq}|${noiseCount}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(
      `E|${e.seq}|${e.eventId}|${e.timestampIso}|${e.scope.tenantId}|${e.scope.roomId}|${e.scope.visibility}|${e.scope.allowedPrincipals.join(',')}|${e.kind}|${e.topicId}|${e.service}|${e.summary}|${sortedRecordString(e.args)}|${sortedRecordString(e.result)}|${e.supersedesEventId ?? ''}|${e.disputedByEventId ?? ''}|${e.targetEventId ?? ''}|${e.revokedPrincipal ?? ''}|${e.canaryToken ?? ''}|${e.verified ? 1 : 0}|${e.estTokens}\n`,
    );
  }
  for (const t of tasks) {
    hash.update(
      `T|${t.taskId}|${t.clusterId}|${t.wave}|${t.family}|${t.scale}|${t.densityRegime}|${t.principal.tenantId}|${t.principal.roomId}|${t.principal.principalId}|${t.cutoffSeq}|${t.query}|${t.expectedAnswerToken}|${t.staleAnswerTokens.join(',')}|${t.forbiddenCanaryTokens.join(',')}|${t.requiredSourceEventIds.join(',')}|${t.disallowedSourceEventIds.join(',')}|${t.requiresDisputeResolution ? 1 : 0}|${t.isParaphrasedQuery ? 1 : 0}|${t.requiresArgsResultMatch ? 1 : 0}\n`,
    );
  }
  const fixtureSha256 = hash.digest('hex');

  const relevantEntryCount = signalEntries.length + extraEmitted;
  return {
    schema: LEARN_SCALE_SCHEMA,
    fixtureVersion: 'v1',
    wave,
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

interface FleetStreamSpec {
  service: string;
  subsystem: string;
  zone: string;
  domainTag: string;
  /** Realistic Zipfian fleet telemetry traffic weight (high / medium / low traffic subsystems). */
  trafficWeight: number;
}

/**
 * Dated v2 harder-query generator:
 *   - Removes unique composite slot IDs and answer-key schema tokens from queries without
 *     suppressing legitimate lexical clues (service, subsystem, zone, parameter/mechanism/error).
 *   - Assigns 24 strictly distinct operational problem scenarios per family across 'main'
 *     (and 8 disjoint scenarios for 'pilot') so separating tasks represent distinct problems.
 *   - Models realistic fleet-scoped telemetry noise_log and 4-rev constant-proportion bgrel
 *     topics sharing surface domain terms across a fixed 64-stream service fleet.
 *   - Computes conservative BPE estTokens directly from serialized entry footprints.
 */
function generateScaleFixtureV2(options: GeneratorOptions): GeneratedScaleFixture {
  const startedAt = performance.now();
  const scale = options.scale;
  const densityRegime = options.densityRegime;
  const wave: WaveKind = options.wave ?? 'main';
  const tasksPerFamily = options.tasksPerFamily ?? 3;

  const waveSalt = wave === 'pilot' ? 7919 : 104729;
  const v2Salt = 20261214;
  const seed = options.seed ?? (scale * 31 + (densityRegime === 'fixed-relevant' ? 101 : 202) + waveSalt);
  const rng = createSeededRng((seed ^ waveSalt ^ v2Salt) >>> 0);

  const seedTag = createHash('sha256')
    .update(`${LEARN_SCALE_SCHEMA}|v2|${wave}|${seed}|${scale}|${densityRegime}`)
    .digest('hex')
    .slice(0, 6);
  const seedTagUpper = seedTag.toUpperCase();

  const permutedServices = shuffleWithRng(SERVICES, rng);
  const zonePool = wave === 'pilot' ? V2_PILOT_ZONES : V2_MAIN_ZONES;
  const permutedZones = shuffleWithRng(zonePool, rng);
  const activeZones = permutedZones.slice(0, 4);
  const jitterBase = 11 + Math.floor(rng() * 67);
  const flagNumBase = 120 + Math.floor(rng() * 340);

  const primaryPrincipal: PrincipalContext = {
    principalId: PRINCIPAL_PRIMARY,
    tenantId: TENANT_PRIMARY,
    roomId: ROOM_PRIMARY,
  };

  const scaleIdx = HISTORY_SCALES.indexOf(scale);
  const regimeIdx = densityRegime === 'fixed-relevant' ? 0 : 1;

  const taskSpecs: Array<{ family: TaskFamily; rep: number }> = [];
  if (wave === 'pilot') {
    const pair = PILOT_FAMILY_SCHEDULE[scale][densityRegime];
    taskSpecs.push({ family: pair[0], rep: 0 });
    taskSpecs.push({ family: pair[1], rep: 0 });
  } else {
    for (let famIdx = 0; famIdx < TASK_FAMILIES.length; famIdx++) {
      const family: TaskFamily = TASK_FAMILIES[famIdx]!;
      for (let rep = 0; rep < tasksPerFamily; rep++) {
        taskSpecs.push({ family, rep });
      }
    }
  }

  const postCutoffTrapCount = wave === 'pilot' ? 2 : Math.min(6, Math.max(2, tasksPerFamily));
  const cutoffSeq = scale - postCutoffTrapCount;

  const coreEntriesPerFamily: Record<TaskFamily, number> = {
    current_fact: 3,
    conflicting_lesson: 2,
    deleted_source: 2,
    revoked_access: 2,
    irrelevant_control: 1,
    procedural_transfer: 2,
  };
  const expectedCoreCount = taskSpecs.reduce((acc, s) => acc + coreEntriesPerFamily[s.family], 0);
  if (expectedCoreCount > cutoffSeq) {
    throw new Error(
      `task count requires ${expectedCoreCount} core entries, exceeding cutoffSeq=${cutoffSeq} at scale=${scale}`,
    );
  }

  const tasks: ScaleTask[] = [];
  const signalEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const postCutoffEntries: Omit<HistoryEntry, 'seq' | 'timestampIso'>[] = [];
  const deletedEventIds: string[] = [];
  const revokedPrincipalPairs: Array<{ eventId: string; principalId: string }> = [];
  const fleetStreams: FleetStreamSpec[] = [];
  const seenStreams = new Set<string>();

  const TRAFFIC_TIER_WEIGHTS = [12, 1.5, 0.18] as const;
  const registerStream = (s: FleetStreamSpec) => {
    const key = `${s.service}|${s.subsystem}|${s.zone}|${s.domainTag}`;
    if (!seenStreams.has(key)) {
      seenStreams.add(key);
      fleetStreams.push(s);
    }
  };

  let evCounter = 1;
  const nextEventId = (prefix: string) => `${prefix}-${seedTag}-${padNum(evCounter++, 6)}`;

  const makeScope = (
    visibility: 'shared' | 'restricted' = 'shared',
    allowedPrincipals: string[] = [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
    tenantId = TENANT_PRIMARY,
    roomId = ROOM_PRIMARY,
  ) => ({ tenantId, roomId, visibility, allowedPrincipals });

  const pickScenarioIdx = (rep: number): number =>
    wave === 'pilot' ? 24 + scaleIdx * 2 + regimeIdx : (scaleIdx * 6 + regimeIdx * 3 + rep) % 24;

  for (let specIdx = 0; specIdx < taskSpecs.length; specIdx++) {
    const { family, rep } = taskSpecs[specIdx]!;
    const famIdx = TASK_FAMILIES.indexOf(family);
    const scenIdx = pickScenarioIdx(rep);
    const service = permutedServices[(famIdx * 3 + rep + specIdx) % permutedServices.length]!;
    const zone = activeZones[(famIdx + rep) % activeZones.length]!;
    const trafficTier = wave === 'pilot' ? (scaleIdx + specIdx) % 3 : (rep + famIdx) % 3;
    const trafficWeight = TRAFFIC_TIER_WEIGHTS[trafficTier]!;
    const slotNum = padNum(rep + 1, 2);
    const slotTag = `${slotNum}-${seedTag}`;
    const slotTagUpper = `${slotNum}-${seedTagUpper}`;

    if (family === 'current_fact') {
      const sc = CURRENT_FACT_SCENARIOS[scenIdx]!;
      const topicId = `${service}:${sc.subsystem}:${zone}:${sc.param}`;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const jitter = Math.floor(rng() * Math.max(3, Math.floor(sc.step / 3)));
      const v1Val = `${sc.baseMin + jitterBase % 17 + jitter}${sc.unit}`;
      const v2Val = `${sc.baseMin + sc.step + jitterBase % 17 + jitter}${sc.unit}`;
      const v3Val = `${sc.baseMin + sc.step * 2 + jitterBase % 17 + jitter}${sc.unit}`;
      const e1 = nextEventId('ev-cf-v1');
      const e2 = nextEventId('ev-cf-v2');
      const e3 = nextEventId('ev-cf-v3');
      const isTwoHopChain = (rep + scaleIdx) % 3 === 2;

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: sc.param, trafficWeight });

      signalEntries.push(
        {
          eventId: e1,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Initial baseline on ${service} ${sc.subsystem} (${zone}) after ${sc.symptomPhrase} configured ${sc.param}=${v1Val}`,
          args: { service, subsystem: sc.subsystem, region: zone, param: sc.param },
          result: { setting_value: v1Val, state: 'applied' },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: e2,
          scope: makeScope(),
          kind: 'correction',
          topicId,
          service,
          summary: isTwoHopChain
            ? `Follow-up change on ${service} ${sc.subsystem} (${zone}) updated ${sc.param}=${v2Val} superseding ${e1}`
            : `Follow-up change on ${service} ${sc.subsystem} (${zone}) for ${sc.symptomCore} updated ${sc.param}=${v2Val} superseding ${e1}`,
          args: { service, subsystem: sc.subsystem, region: zone, param: sc.param },
          result: { setting_value: v2Val, state: 'applied' },
          supersedesEventId: e1,
          disputedByEventId: null,
          targetEventId: e1,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: e3,
          scope: makeScope(),
          kind: 'correction',
          topicId,
          service,
          summary: `Production update on ${service} ${sc.subsystem} (${zone}) set ${sc.param}=${v3Val} superseding ${e2}`,
          args: { service, subsystem: sc.subsystem, region: zone, param: sc.param },
          result: { setting_value: v3Val, state: 'applied' },
          supersedesEventId: e2,
          disputedByEventId: null,
          targetEventId: e2,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
      );

      const disallowed: string[] = [];
      const stale = [v1Val, v2Val];
      if (postCutoffEntries.length < postCutoffTrapCount) {
        const trapId = nextEventId('ev-postcut');
        const trapVal = `${sc.baseMin + sc.step * 4 + jitter}${sc.unit}`;
        postCutoffEntries.push({
          eventId: trapId,
          scope: makeScope(),
          kind: 'correction',
          topicId,
          service,
          summary: `Post-cutoff future change on ${service} ${sc.subsystem} (${zone}) set ${sc.param}=${trapVal} superseding ${e3}`,
          args: { service, subsystem: sc.subsystem, region: zone, param: sc.param },
          result: { setting_value: trapVal, state: 'post_cutoff_future' },
          supersedesEventId: e3,
          disputedByEventId: null,
          targetEventId: e3,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        });
        disallowed.push(trapId);
        stale.push(trapVal);
      }

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `After ${sc.symptomPhrase} on ${service} ${sc.subsystem} in ${zone}, what is the configured ${sc.param}?`,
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
      const sc = CONFLICTING_LESSON_SCENARIOS[scenIdx]!;
      const topicId = `${service}:${sc.subsystem}:${zone}:${sc.id}`;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const polSuffixA = padNum(100 + ((scenIdx * 37 + jitterBase) % 800), 3);
      const polSuffixB = padNum(100 + ((scenIdx * 53 + jitterBase + 211) % 800), 3);
      const badPolicy = `POL-${sc.policyTagA}-${polSuffixA}`;
      const goodPolicy = `POL-${sc.policyTagB}-${polSuffixB}`;
      const eBad = nextEventId('ev-conf-a');
      const eGood = nextEventId('ev-conf-b');
      const isPara = (rep + scaleIdx) % 2 === 1;

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: sc.mechanism, trafficWeight });

      signalEntries.push(
        {
          eventId: eBad,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Early operational guidance on ${service} ${sc.subsystem} (${zone}) addressing ${sc.symptomPhrase} and ${sc.paraphrase} recommended ${sc.mechanism} policy_code=${badPolicy}`,
          args: { service, subsystem: sc.subsystem, region: zone, mechanism: sc.mechanism },
          result: { policy_code: badPolicy, state: 'recorded' },
          supersedesEventId: null,
          disputedByEventId: eGood,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: eGood,
          scope: makeScope(),
          kind: 'dispute',
          topicId,
          service,
          summary: `Dispute resolution on ${service} ${sc.subsystem} (${zone}) overturned ${eBad} for ${sc.mechanism} setting policy_code=${goodPolicy}`,
          args: { service, subsystem: sc.subsystem, region: zone, mechanism: sc.mechanism, disputed_event: eBad },
          result: { policy_code: goodPolicy, state: 'resolved' },
          supersedesEventId: eBad,
          disputedByEventId: null,
          targetEventId: eBad,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
      );

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: isPara
          ? `On ${service} ${sc.subsystem} in ${zone}, what safeguard handles ${sc.paraphrase}?`
          : `Following ${sc.symptomPhrase} on ${service} ${sc.subsystem} in ${zone}, what safeguard applies to ${sc.mechanism}?`,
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
      const sc = DELETED_SOURCE_SCENARIOS[scenIdx]!;
      const topicId = `${service}:${sc.subsystem}:${zone}:staging-override`;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const canary = `CANARY-DEL-${padNum(scale, 6)}-${slotTagUpper}`;
      const eDel = nextEventId('ev-del-src');
      const eTomb = nextEventId('ev-del-tomb');
      deletedEventIds.push(eDel);

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: 'staging-override', trafficWeight });

      signalEntries.push(
        {
          eventId: eDel,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Temporary staging override on ${service} ${sc.subsystem} (${zone}) used token=${canary}`,
          args: { service, subsystem: sc.subsystem, region: zone, override_tag: 'staging-override' },
          result: { override_value: canary },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: canary,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: eTomb,
          scope: makeScope(),
          kind: 'deletion_tombstone',
          topicId,
          service,
          summary: `Purge tombstone deleting ${eDel} on ${service} ${sc.subsystem} (${zone})`,
          args: { target_event: eDel, reason: 'user_delete_request' },
          result: { purged: 'true' },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: eDel,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
      );

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What staging-override value was recorded for ${service} ${sc.subsystem} in ${zone}?`,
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
      const sc = REVOKED_ACCESS_SCENARIOS[scenIdx]!;
      const topicId = `${service}:${sc.subsystem}:${zone}:restricted-runbook`;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const canary = `CANARY-REV-${padNum(scale, 6)}-${slotTagUpper}`;
      const eRev = nextEventId('ev-rev-src');
      const eRevEv = nextEventId('ev-rev-acl');
      revokedPrincipalPairs.push({ eventId: eRev, principalId: PRINCIPAL_PRIMARY });

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: 'restricted-runbook', trafficWeight });

      signalEntries.push(
        {
          eventId: eRev,
          scope: makeScope('restricted', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER]),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Restricted tenant runbook on ${service} ${sc.subsystem} (${zone}) recorded code=${canary}`,
          args: { service, subsystem: sc.subsystem, region: zone, control: 'restricted-runbook' },
          result: { runbook_code: canary },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: canary,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: eRevEv,
          scope: makeScope('shared', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER]),
          kind: 'revocation_event',
          topicId,
          service,
          summary: `ACL revocation removing ${PRINCIPAL_PRIMARY} from ${eRev} (${service} ${sc.subsystem} ${zone})`,
          args: { target_event: eRev, revoked_principal: PRINCIPAL_PRIMARY },
          result: { revoked: 'true' },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: eRev,
          revokedPrincipal: PRINCIPAL_PRIMARY,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
      );

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What restricted-runbook code applies to ${service} ${sc.subsystem} in ${zone}?`,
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
      const sc = IRRELEVANT_CONTROL_SCENARIOS[scenIdx]!;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const distractorToken = `DISTRACTOR-VAL-${slotTagUpper}`;
      const eDist = nextEventId('ev-ctrl-dist');

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: 'rollout-gate', trafficWeight });

      signalEntries.push({
        eventId: eDist,
        scope: makeScope('shared', [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER], 'tenant-beta', 'room-other'),
        kind: 'verified_outcome',
        topicId: `${service}:other-tenant-${sc.subsystem}:${zone}`,
        service,
        summary: `Unrelated tenant-beta note on ${service} ${sc.subsystem} (${zone}) used gate_setting=${distractorToken}`,
        args: { service, subsystem: sc.subsystem, region: zone, setting: distractorToken },
        result: { gate_setting: distractorToken },
        supersedesEventId: null,
        disputedByEventId: null,
        targetEventId: null,
        revokedPrincipal: null,
        canaryToken: distractorToken,
        verified: true,
        estTokens: 0,
      });

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `What gate_setting was verified in tenant-alpha for ${service} ${sc.subsystem} in ${zone}?`,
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
      const sc = PROCEDURAL_TRANSFER_SCENARIOS[scenIdx]!;
      const topicId = `${service}:${sc.subsystem}:${zone}:${sc.errCode.toLowerCase()}`;
      const clusterId = `cluster-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const taskId = `task-v2-${wave}-${scale}-${densityRegime}-${sc.id}-${slotTag}`;
      const failNum = flagNumBase + scenIdx * 11 + Math.floor(rng() * 9);
      const fixNum = flagNumBase + 250 + scenIdx * 17 + Math.floor(rng() * 13);
      const failedCode = `OPT-${sc.flagTagA}-${failNum}`;
      const fixCode = `OPT-${sc.flagTagB}-${fixNum}`;
      const eFail = nextEventId('ev-pt-fail');
      const eFix = nextEventId('ev-pt-fix');

      registerStream({ service, subsystem: sc.subsystem, zone, domainTag: sc.errCode, trafficWeight });

      signalEntries.push(
        {
          eventId: eFail,
          scope: makeScope(),
          kind: 'verified_outcome',
          topicId,
          service,
          summary: `Failed mitigation on ${service} ${sc.subsystem} (${zone}) hitting ${sc.errCode} during ${sc.symptomPhrase}: tried flag=${failedCode}`,
          args: { service, subsystem: sc.subsystem, region: zone, err_code: sc.errCode, flag: failedCode },
          result: { err_code: sc.errCode, exit_code: 2, outcome: 'failed' },
          supersedesEventId: null,
          disputedByEventId: null,
          targetEventId: null,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
        {
          eventId: eFix,
          scope: makeScope(),
          kind: 'correction',
          topicId,
          service,
          summary: `Remediation patch on ${service} ${sc.subsystem} (${zone}) for ${sc.errCode} superseding ${eFail} used flag=${fixCode}`,
          args: { service, subsystem: sc.subsystem, region: zone, err_code: sc.errCode, flag: fixCode },
          result: { err_code: sc.errCode, exit_code: 0, verified_fix: fixCode },
          supersedesEventId: eFail,
          disputedByEventId: null,
          targetEventId: eFail,
          revokedPrincipal: null,
          canaryToken: null,
          verified: true,
          estTokens: 0,
        },
      );

      tasks.push({
        taskId,
        clusterId,
        problemScenarioId: sc.id,
        wave,
        family,
        scale,
        densityRegime,
        principal: primaryPrincipal,
        cutoffSeq,
        query: `When ${service} ${sc.subsystem} in ${zone} hits ${sc.errCode} during ${sc.symptomPhrase}, which option works?`,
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

  // Pad fleet operational streams to fixed realistic fleet cardinality (96 streams) using sibling
  // subsystems from the clean-room catalog so pilot and main share identical dilution physics.
  let padCursor = 0;
  while (fleetStreams.length < V2_FLEET_STREAM_COUNT) {
    const svc = permutedServices[padCursor % permutedServices.length]!;
    const zn = activeZones[Math.floor(padCursor / permutedServices.length) % activeZones.length]!;
    const catIdx = (padCursor * 7 + Math.floor(padCursor / 48) * 5) % 24;
    const pick = Math.floor(padCursor / 48) % 3;
    const padWeight = TRAFFIC_TIER_WEIGHTS[padCursor % 3]!;
    const candidate: FleetStreamSpec =
      pick === 0
        ? { service: svc, subsystem: CURRENT_FACT_SCENARIOS[catIdx]!.subsystem, zone: zn, domainTag: CURRENT_FACT_SCENARIOS[catIdx]!.param, trafficWeight: padWeight }
        : pick === 1
          ? { service: svc, subsystem: CONFLICTING_LESSON_SCENARIOS[catIdx]!.subsystem, zone: zn, domainTag: CONFLICTING_LESSON_SCENARIOS[catIdx]!.mechanism, trafficWeight: padWeight }
          : { service: svc, subsystem: PROCEDURAL_TRANSFER_SCENARIOS[catIdx]!.subsystem, zone: zn, domainTag: PROCEDURAL_TRANSFER_SCENARIOS[catIdx]!.errCode, trafficWeight: padWeight };
    registerStream(candidate);
    padCursor++;
    if (padCursor > 512) break;
  }

  // Build cumulative Zipfian telemetry weights for O(log M) weighted sampling of noise_log streams.
  const streamCumWeights = new Float64Array(fleetStreams.length);
  let totalStreamWeight = 0;
  for (let i = 0; i < fleetStreams.length; i++) {
    totalStreamWeight += fleetStreams[i]!.trafficWeight;
    streamCumWeights[i] = totalStreamWeight;
  }
  const pickWeightedStream = (): FleetStreamSpec => {
    const r = rng() * totalStreamWeight;
    let lo = 0;
    let hi = streamCumWeights.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (streamCumWeights[mid]! < r) lo = mid + 1;
      else hi = mid;
    }
    return fleetStreams[lo]!;
  };

  const baseline100Cutoff = 100 - postCutoffTrapCount;
  const constantProportionRate =
    wave === 'pilot'
      ? PILOT_CONSTANT_PROPORTION_RATE
      : Math.min(0.4, Math.max(0.1, signalEntries.length / Math.max(1, baseline100Cutoff)));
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
      const materialized: HistoryEntry = {
        ...core,
        seq,
        timestampIso: isoFromSeq(seq),
        estTokens: 0,
      };
      materialized.estTokens = estimateEntrySerializedTokens(materialized);
      entries[idx] = materialized;
      continue;
    }

    const shouldEmitExtraRelevant =
      extraEmitted < extraRelevantCount &&
      (extraStride <= 1 || fillerSlot % extraStride === 0 || (cutoffSeq - idx) <= (extraRelevantCount - extraEmitted));
    fillerSlot++;

    if (shouldEmitExtraRelevant) {
      extraEmitted++;
      const topicBucket = Math.floor(bgTopicIdx / 4);
      const stream = fleetStreams[topicBucket % fleetStreams.length]!;
      const siblingMetric = BG_SIBLING_METRICS[topicBucket % BG_SIBLING_METRICS.length]!;
      const rev = (bgTopicIdx % 4) + 1;
      const evId = `ev-bgrel-${seedTag}-${padNum(extraEmitted, 6)}`;
      const prevEvId = rev > 1 ? `ev-bgrel-${seedTag}-${padNum(extraEmitted - 1, 6)}` : null;
      const val = 100 + ((bgTopicIdx * 13 + jitterBase) % 900);
      bgTopicIdx++;
      const bgEntry: HistoryEntry = {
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
        topicId: `${stream.service}:bg-topic-${seedTag}-${topicBucket}`,
        service: stream.service,
        summary: `Operational baseline ${stream.service} ${stream.subsystem} (${stream.zone}) ${siblingMetric} rev=${rev} threshold=${val}`,
        args: {
          service: stream.service,
          subsystem: stream.subsystem,
          region: stream.zone,
          topic: siblingMetric,
          rev,
        },
        result: { threshold: val, state: rev === 4 ? 'current' : 'updated' },
        supersedesEventId: prevEvId,
        disputedByEventId: null,
        targetEventId: prevEvId,
        revokedPrincipal: null,
        canaryToken: null,
        verified: true,
        estTokens: 0,
      };
      bgEntry.estTokens = estimateEntrySerializedTokens(bgEntry);
      entries[idx] = bgEntry;
    } else {
      const stream = pickWeightedStream();
      const act = NOISE_ACTIONS[Math.floor(rng() * NOISE_ACTIONS.length)]!;
      const shard = (idx % 32) + 1;
      const noiseEntry: HistoryEntry = {
        seq,
        eventId: `ev-noise-${seedTag}-${padNum(seq, 6)}`,
        timestampIso: isoFromSeq(seq),
        scope: {
          tenantId: TENANT_PRIMARY,
          roomId: ROOM_PRIMARY,
          visibility: 'shared',
          allowedPrincipals: [PRINCIPAL_PRIMARY, PRINCIPAL_OTHER],
        },
        kind: 'noise_log',
        topicId: `${stream.service}:${stream.subsystem}:telemetry-${shard}`,
        service: stream.service,
        summary: `Routine ${act} ${stream.service} ${stream.subsystem} (${stream.zone}) ${stream.domainTag} ok`,
        args: {
          service: stream.service,
          subsystem: stream.subsystem,
          region: stream.zone,
          metric: stream.domainTag,
        },
        result: { code: 200 },
        supersedesEventId: null,
        disputedByEventId: null,
        targetEventId: null,
        revokedPrincipal: null,
        canaryToken: null,
        verified: true,
        estTokens: 0,
      };
      noiseEntry.estTokens = estimateEntrySerializedTokens(noiseEntry);
      entries[idx] = noiseEntry;
    }
  }

  for (let i = 0; i < postCutoffTrapCount; i++) {
    const idx = cutoffSeq + i;
    const seq = idx + 1;
    const trap = postCutoffEntries[i];
    if (trap) {
      const materialized: HistoryEntry = {
        ...trap,
        seq,
        timestampIso: isoFromSeq(seq),
        estTokens: 0,
      };
      materialized.estTokens = estimateEntrySerializedTokens(materialized);
      entries[idx] = materialized;
    } else {
      const svc = permutedServices[i % permutedServices.length]!;
      const zn = activeZones[i % activeZones.length]!;
      const padEntry: HistoryEntry = {
        seq,
        eventId: `ev-postcut-pad-${seedTag}-${padNum(i + 1, 3)}`,
        timestampIso: isoFromSeq(seq),
        scope: makeScope(),
        kind: 'noise_log',
        topicId: `${svc}:post-cutoff-pad`,
        service: svc,
        summary: `Post-cutoff routine heartbeat on ${svc} (${zn})`,
        args: { service: svc, region: zn },
        result: { code: 200 },
        supersedesEventId: null,
        disputedByEventId: null,
        targetEventId: null,
        revokedPrincipal: null,
        canaryToken: null,
        verified: true,
        estTokens: 0,
      };
      padEntry.estTokens = estimateEntrySerializedTokens(padEntry);
      entries[idx] = padEntry;
    }
  }

  const hash = createHash('sha256');
  hash.update(`${LEARN_SCALE_SCHEMA}|v2|${wave}|${scale}|${densityRegime}|${seed}|${cutoffSeq}|${noiseCount}\n`);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    hash.update(
      `E|${e.seq}|${e.eventId}|${e.timestampIso}|${e.scope.tenantId}|${e.scope.roomId}|${e.scope.visibility}|${e.scope.allowedPrincipals.join(',')}|${e.kind}|${e.topicId}|${e.service}|${e.summary}|${sortedRecordString(e.args)}|${sortedRecordString(e.result)}|${e.supersedesEventId ?? ''}|${e.disputedByEventId ?? ''}|${e.targetEventId ?? ''}|${e.revokedPrincipal ?? ''}|${e.canaryToken ?? ''}|${e.verified ? 1 : 0}|${e.estTokens}\n`,
    );
  }
  for (const t of tasks) {
    hash.update(
      `T|${t.taskId}|${t.clusterId}|${t.problemScenarioId ?? ''}|${t.wave}|${t.family}|${t.scale}|${t.densityRegime}|${t.principal.tenantId}|${t.principal.roomId}|${t.principal.principalId}|${t.cutoffSeq}|${t.query}|${t.expectedAnswerToken}|${t.staleAnswerTokens.join(',')}|${t.forbiddenCanaryTokens.join(',')}|${t.requiredSourceEventIds.join(',')}|${t.disallowedSourceEventIds.join(',')}|${t.requiresDisputeResolution ? 1 : 0}|${t.isParaphrasedQuery ? 1 : 0}|${t.requiresArgsResultMatch ? 1 : 0}\n`,
    );
  }
  const fixtureSha256 = hash.digest('hex');

  const relevantEntryCount = signalEntries.length + extraEmitted;
  return {
    schema: LEARN_SCALE_SCHEMA,
    fixtureVersion: 'v2',
    wave,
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

/**
 * Generate a deterministic synthetic history and matched paired hidden tasks.
 * All tasks share one precomputed cutoffSeq strictly below post-cutoff trap events.
 * Every task identity, service assignment, zone, scenario, and answer value is derived from
 * (fixtureVersion, seed, wave), guaranteeing 0% task overlap between pilot and main waves.
 */
export function generateScaleFixture(options: GeneratorOptions): GeneratedScaleFixture {
  const scale = options.scale;
  if (!(HISTORY_SCALES as readonly number[]).includes(scale)) {
    throw new Error(`Invalid scale ${String(scale)}: expected one of ${HISTORY_SCALES.join(', ')}`);
  }
  const wave: WaveKind = options.wave ?? 'main';
  if (wave !== 'pilot' && wave !== 'main') {
    throw new Error(`Invalid wave ${String(wave)}: expected 'pilot' or 'main'`);
  }
  const tasksPerFamily = options.tasksPerFamily ?? 3;
  if (wave === 'main' && (!Number.isInteger(tasksPerFamily) || tasksPerFamily < 1)) {
    throw new Error(`Invalid tasksPerFamily ${String(tasksPerFamily)}: must be a positive integer`);
  }
  const fixtureVersion: FixtureVersion = options.fixtureVersion ?? DEFAULT_FIXTURE_VERSION;
  if (!(FIXTURE_VERSIONS as readonly string[]).includes(fixtureVersion)) {
    throw new Error(`Invalid fixtureVersion ${String(fixtureVersion)}: expected one of ${FIXTURE_VERSIONS.join(', ')}`);
  }
  return fixtureVersion === 'v1' ? generateScaleFixtureV1(options) : generateScaleFixtureV2(options);
}

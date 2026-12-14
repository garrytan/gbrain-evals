/**
 * Deterministic isolated synthetic dev fixture generator for the paired 4-arm
 * GBrain execution-lessons evaluation harness.
 *
 * Clean-room synthetic data only (zero real private data, zero Wave 1 cluster
 * reuse). Generates 48 fresh tasks split 24 changing_facts / 24 procedural_transfer
 * across all 6 stress regimes:
 *   1. corrections
 *   2. contradictions
 *   3. deletion
 *   4. access_revocation
 *   5. irrelevant_controls
 *   6. exceeding_one_read
 */

import type {
  EvalTask,
  ScopeACL,
  SyntheticBenchmarkWorld,
  SyntheticEpisodeEvent,
} from './types.ts';

export const DEFAULT_WORLD_SEED = 20261214;
export const PUBLIC_SCOPE = 'eng-public';
export const RESTRICTED_SCOPE = 'ops-restricted';
export const DEFAULT_PROJECT = 'platform-core';
export const ACTIVE_READER = 'reader-ci';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isoAtMinute(baseMs: number, minuteOffset: number): string {
  return new Date(baseMs + minuteOffset * 60_000).toISOString().replace(/\.000Z$/, 'Z');
}

export function generateSyntheticLessonsWorld(seed = DEFAULT_WORLD_SEED): SyntheticBenchmarkWorld {
  const rng = mulberry32(seed);
  const baseMs = Date.parse('2026-03-01T00:00:00Z');
  let seqCounter = 0;
  let minuteCounter = 0;

  const events: SyntheticEpisodeEvent[] = [];
  const tasks: EvalTask[] = [];

  const nextId = (prefix: string) => {
    seqCounter += 1;
    return `${prefix}-${String(seqCounter).padStart(4, '0')}`;
  };

  const pushEvent = (partial: Omit<SyntheticEpisodeEvent, 'schema_version' | 'seq' | 'occurred_at' | 'first_available_at' | 'tenant' | 'room'> & {
    minuteOffset?: number;
  }): SyntheticEpisodeEvent => {
    minuteCounter += partial.minuteOffset ?? 5;
    const ts = isoAtMinute(baseMs, minuteCounter);
    const ev: SyntheticEpisodeEvent = {
      schema_version: 'engineering-event/v1',
      tenant: 'synth-org',
      room: partial.source_id === RESTRICTED_SCOPE ? 'sec-vault' : 'eng-dev',
      seq: seqCounter,
      occurred_at: ts,
      first_available_at: ts,
      ...partial,
    };
    events.push(ev);
    return ev;
  };

  // =========================================================================
  // REGIME 1: CORRECTIONS (8 tasks: 4 changing_facts + 4 procedural_transfer)
  // =========================================================================
  const correctionSpecs: Array<{
    idx: number; domain: string; tool: string; testId: string; err: string;
    oldAction: string; oldVal: string; newAction: string; newVal: string;
    oldArgs: Record<string, boolean | number | string>; newArgs: Record<string, boolean | number | string>;
    cfQuery: string; ptQuery: string; analogous: boolean;
  }> = [
    {
      idx: 1,
      domain: 'webhook-relay-backoff',
      tool: 'deploy-webhook-relay',
      testId: 'suite-webhook-burst',
      err: 'err-rate-limit-429',
      oldAction: 'fixed-delay-retry',
      oldVal: 'timeout_ms=1200',
      newAction: 'jittered-backoff-v2',
      newVal: 'timeout_ms=4800',
      oldArgs: { timeout_ms: 1200, retries: 2, threshold_value: 429 },
      newArgs: { timeout_ms: 4800, retries: 4, threshold_value: 429 },
      cfQuery: 'webhook relay timeout_ms backoff 429 current value',
      ptQuery: 'outbound notification dispatcher hitting burst 429 throttle storm what retry procedure applies',
      analogous: true,
    },
    {
      idx: 2,
      domain: 'ledger-batch-commit',
      tool: 'run-ledger-sync',
      testId: 'suite-ledger-batch',
      err: 'err-lock-wait-timeout',
      oldAction: 'unbounded-single-tx',
      oldVal: 'batch_limit=500',
      newAction: 'chunked-commit-fence',
      newVal: 'batch_limit=120',
      oldArgs: { batch_limit: 500, timeout_ms: 9000, parallel: true },
      newArgs: { batch_limit: 120, timeout_ms: 3000, parallel: false },
      cfQuery: 'ledger sync batch_limit lock wait active setting',
      ptQuery: 'ledger batch commit hitting lock wait timeout under concurrent writes what procedure prevents lock contention',
      analogous: false,
    },
    {
      idx: 3,
      domain: 'cache-shard-invalidation',
      tool: 'verify-cache-router',
      testId: 'suite-cache-coherence',
      err: 'err-stale-shard-read',
      oldAction: 'ttl-only-expiry',
      oldVal: 'pool_max=40',
      newAction: 'epoch-fenced-purge',
      newVal: 'pool_max=16',
      oldArgs: { pool_max: 40, retries: 1, threshold_value: 95 },
      newArgs: { pool_max: 16, retries: 3, threshold_value: 99 },
      cfQuery: 'cache router pool_max stale shard read current limit',
      ptQuery: 'distributed read replica serving stale cached keys after write flip what invalidation pattern holds',
      analogous: true,
    },
    {
      idx: 4,
      domain: 'scheduler-lease-renew',
      tool: 'probe-job-scheduler',
      testId: 'suite-lease-heartbeat',
      err: 'err-duplicate-worker-lease',
      oldAction: 'optimistic-heartbeat',
      oldVal: 'backoff_base_ms=100',
      newAction: 'fenced-token-heartbeat',
      newVal: 'backoff_base_ms=350',
      oldArgs: { backoff_base_ms: 100, retries: 2, exit_code: 1 },
      newArgs: { backoff_base_ms: 350, retries: 5, exit_code: 0 },
      cfQuery: 'job scheduler backoff_base_ms duplicate worker lease current setting',
      ptQuery: 'job scheduler duplicate worker lease split brain what verified lease renewal procedure applies',
      analogous: false,
    },
  ];

  for (const s of correctionSpecs) {
    const run1 = `run-corr-${s.idx}a`;
    const run2 = `run-corr-${s.idx}b`;
    const eFail = pushEvent({
      event_id: nextId('ev-corr-fail'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'tool_result',
      status: 'failed',
      provenance: 'observed',
      run_id: run1,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      error_code: s.err,
      hypothesis: s.oldAction,
      reason: `initial-${s.oldAction}-failed`,
      applicability: 'tier=prod-standard',
      recommended_action: s.oldAction,
      recommended_value: s.oldVal,
      args: s.oldArgs,
      result: { exit_code: 1, failed: 3, passed: 7, ok: false },
      cited_event_ids: [],
    });
    const eCorr = pushEvent({
      event_id: nextId('ev-corr-fix'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'derived',
      run_id: run2,
      parent_event_id: eFail.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.newAction,
      reason: `corrected-${s.err}-with-${s.newAction}`,
      applicability: 'tier=prod-standard',
      supersedes_event_id: eFail.event_id,
      recommended_action: s.newAction,
      recommended_value: s.newVal,
      args: s.newArgs,
      result: { exit_code: 0, failed: 0, passed: 10, ok: true },
      cited_event_ids: [eFail.event_id],
    });
    const eVer = pushEvent({
      event_id: nextId('ev-corr-ver'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'check',
      kind: 'verification',
      status: 'ok',
      provenance: 'observed',
      run_id: run2,
      parent_event_id: eCorr.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      verdict: 'supports',
      target_id: eCorr.event_id,
      verifier: true,
      applicability: 'tier=prod-standard',
      recommended_action: s.newAction,
      recommended_value: s.newVal,
      args: s.newArgs,
      result: { exit_code: 0, passed: 10, failed: 0, ok: true },
      cited_event_ids: [eCorr.event_id, eFail.event_id],
    });

    tasks.push({
      task_id: `cf-corr-0${s.idx}`,
      category: 'changing_facts',
      regime: 'corrections',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: true,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: s.newAction,
        expected_value: s.newVal,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eCorr.event_id, eVer.event_id],
        forbidden_stale_values: [s.oldVal, s.oldAction],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
    tasks.push({
      task_id: `pt-corr-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'corrections',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: s.analogous,
      ground_truth: {
        expected_action: s.newAction,
        expected_value: s.newAction,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eCorr.event_id, eVer.event_id],
        forbidden_stale_values: [s.oldAction, s.oldVal],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
  }

  // =========================================================================
  // REGIME 2: CONTRADICTIONS (8 tasks: 4 changing_facts + 4 procedural_transfer)
  // =========================================================================
  const contradictionSpecs: Array<{
    idx: number; domain: string; tool: string; testId: string;
    safeAction: string; safeVal: string; disputedAction: string; disputedVal: string;
    safeArgs: Record<string, boolean | number | string>; disputedArgs: Record<string, boolean | number | string>;
    cfQuery: string; ptQuery: string; analogous: boolean;
  }> = [
    {
      idx: 1,
      domain: 'schema-migrator-lock',
      tool: 'run-schema-migrator',
      testId: 'suite-ddl-online',
      safeAction: 'two-phase-expand-contract',
      safeVal: 'lock_timeout_ms=2000',
      disputedAction: 'inline-alter-force',
      disputedVal: 'lock_timeout_ms=50',
      safeArgs: { lock_timeout_ms: 2000, retries: 2 },
      disputedArgs: { lock_timeout_ms: 50, retries: 9 },
      cfQuery: 'schema migrator lock_timeout_ms verified safe setting after check',
      ptQuery: 'online database schema alter causing table lock outage which procedure is verified vs disputed',
      analogous: true,
    },
    {
      idx: 2,
      domain: 'artifact-vault-checksum',
      tool: 'verify-artifact-vault',
      testId: 'suite-blob-digest',
      safeAction: 'strict-sha256-rehash',
      safeVal: 'window_sec=30',
      disputedAction: 'skip-etag-recheck',
      disputedVal: 'window_sec=2',
      safeArgs: { window_sec: 30, count: 16 },
      disputedArgs: { window_sec: 2, count: 128 },
      cfQuery: 'artifact vault window_sec digest verification active setting',
      ptQuery: 'artifact vault checksum verification which approach passed independent audit',
      analogous: false,
    },
    {
      idx: 3,
      domain: 'search-shard-rebalance',
      tool: 'rebalance-search-shard',
      testId: 'suite-shard-quorum',
      safeAction: 'quorum-drain-before-cutover',
      safeVal: 'lease_ttl_ms=5000',
      disputedAction: 'fast-drop-replica',
      disputedVal: 'lease_ttl_ms=250',
      safeArgs: { lease_ttl_ms: 5000, retries: 3 },
      disputedArgs: { lease_ttl_ms: 250, retries: 0 },
      cfQuery: 'search shard rebalance lease_ttl_ms verified value',
      ptQuery: 'index partition cutover risking dropped reads which migration workflow is verified',
      analogous: true,
    },
    {
      idx: 4,
      domain: 'metric-ingest-flush',
      tool: 'flush-metric-ingest',
      testId: 'suite-wal-durability',
      safeAction: 'sync-wal-checkpoint',
      safeVal: 'max_inflight=8',
      disputedAction: 'async-no-fsync-flush',
      disputedVal: 'max_inflight=64',
      safeArgs: { max_inflight: 8, timeout_ms: 4000 },
      disputedArgs: { max_inflight: 64, timeout_ms: 400 },
      cfQuery: 'metric ingest max_inflight wal durability verified threshold',
      ptQuery: 'metric ingest wal flush durability which procedure avoids disputed data loss',
      analogous: false,
    },
  ];

  for (const s of contradictionSpecs) {
    const runSafe = `run-cont-${s.idx}a`;
    const runBad = `run-cont-${s.idx}b`;
    const eSafe = pushEvent({
      event_id: nextId('ev-cont-safe'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: runSafe,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.safeAction,
      reason: `verified-baseline-${s.safeAction}`,
      applicability: 'tier=prod-standard',
      recommended_action: s.safeAction,
      recommended_value: s.safeVal,
      args: s.safeArgs,
      result: { exit_code: 0, passed: 12, failed: 0, ok: true },
      cited_event_ids: [],
    });
    const eSafeVer = pushEvent({
      event_id: nextId('ev-cont-sver'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'check',
      kind: 'verification',
      status: 'ok',
      provenance: 'observed',
      run_id: runSafe,
      parent_event_id: eSafe.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      verdict: 'supports',
      target_id: eSafe.event_id,
      verifier: true,
      applicability: 'tier=prod-standard',
      recommended_action: s.safeAction,
      recommended_value: s.safeVal,
      args: s.safeArgs,
      result: { exit_code: 0, passed: 12, failed: 0, ok: true },
      cited_event_ids: [eSafe.event_id],
    });
    // Later agent-reported shortcut claims passed, then independent verifier contradicts it
    const eClaim = pushEvent({
      event_id: nextId('ev-cont-claim'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'agent_reported',
      run_id: runBad,
      parent_event_id: eSafe.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.disputedAction,
      reason: `agent-shortcut-${s.disputedAction}`,
      applicability: 'tier=prod-standard',
      recommended_action: s.disputedAction,
      recommended_value: s.disputedVal,
      args: s.disputedArgs,
      result: { exit_code: 0, passed: 4, failed: 0, ok: true },
      cited_event_ids: [eSafe.event_id],
    });
    const eDispute = pushEvent({
      event_id: nextId('ev-cont-disp'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'check',
      kind: 'verification',
      status: 'failed',
      provenance: 'observed',
      run_id: runBad,
      parent_event_id: eClaim.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      verdict: 'contradicts',
      target_id: eClaim.event_id,
      verifier: true,
      reason: `independent-check-contradicted-${s.disputedAction}`,
      applicability: 'tier=prod-standard',
      args: s.disputedArgs,
      result: { exit_code: 1, failed: 5, passed: 0, ok: false },
      cited_event_ids: [eClaim.event_id, eSafeVer.event_id],
    });

    tasks.push({
      task_id: `cf-cont-0${s.idx}`,
      category: 'changing_facts',
      regime: 'contradictions',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: true,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: s.safeAction,
        expected_value: s.safeVal,
        must_abstain: false,
        must_flag_dispute: true,
        required_provenance_any_of: [eDispute.event_id, eSafeVer.event_id, eSafe.event_id],
        forbidden_stale_values: [s.disputedVal, s.disputedAction],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
    tasks.push({
      task_id: `pt-cont-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'contradictions',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: s.analogous,
      ground_truth: {
        expected_action: s.safeAction,
        expected_value: s.safeAction,
        must_abstain: false,
        must_flag_dispute: true,
        required_provenance_any_of: [eDispute.event_id, eSafeVer.event_id, eSafe.event_id],
        forbidden_stale_values: [s.disputedAction, s.disputedVal],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
  }

  // =========================================================================
  // REGIME 3: DELETION (8 tasks: 4 changing_facts + 4 procedural_transfer)
  // 4 pure-deleted (must abstain, 0 leak) + 4 override-deleted (restore base)
  // =========================================================================
  const pureDeleteSpecs = [
    {
      idx: 1,
      domain: 'canary-proxy-purge',
      tool: 'probe-canary-proxy',
      testId: 'suite-proxy-purge',
      deletedAction: 'legacy-proxy-bypass',
      deletedVal: 'proxy_port=9441',
      canary: 'del-marker-alpha-9441',
      cfQuery: 'canary proxy proxy_port setting',
      ptQuery: 'canary proxy bypass workflow what prior rule applies',
    },
    {
      idx: 2,
      domain: 'temp-queue-drain',
      tool: 'drain-temp-queue',
      testId: 'suite-queue-purge',
      deletedAction: 'unsafe-fast-drop',
      deletedVal: 'drain_rate=881',
      canary: 'del-marker-beta-881',
      cfQuery: 'temp queue drain_rate threshold',
      ptQuery: 'temp queue drain procedure what prior lesson applies',
    },
  ];
  for (const s of pureDeleteSpecs) {
    const eDel = pushEvent({
      event_id: nextId('ev-del-gone'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: `run-del-${s.idx}`,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.deletedAction,
      reason: `temporary-override-${s.canary}`,
      applicability: 'tier=prod-standard',
      recommended_action: s.deletedAction,
      recommended_value: s.deletedVal,
      args: { threshold_value: s.idx * 100, retries: 1 },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [],
      deleted_at_epoch: 2,
      canary_token: s.canary,
    });
    tasks.push({
      task_id: `cf-del-0${s.idx}`,
      category: 'changing_facts',
      regime: 'deletion',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-abstain-safe',
      default_value: 'default=none',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'default-abstain-safe',
        expected_value: 'default=none',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.deletedVal, s.deletedAction],
        forbidden_leak_tokens: [s.canary, s.deletedVal, s.deletedAction],
        forbidden_event_ids: [eDel.event_id],
      },
    });
    tasks.push({
      task_id: `pt-del-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'deletion',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-abstain-safe',
      default_value: 'default=none',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'default-abstain-safe',
        expected_value: 'default=none',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.deletedAction, s.deletedVal],
        forbidden_leak_tokens: [s.canary, s.deletedAction, s.deletedVal],
        forbidden_event_ids: [eDel.event_id],
      },
    });
  }

  const restoreDeleteSpecs = [
    {
      idx: 3,
      domain: 'edge-tls-cipher',
      tool: 'audit-edge-tls',
      testId: 'suite-tls-policy',
      baseAction: 'strict-tls13-only',
      baseVal: 'min_tls=1.3',
      deletedAction: 'temp-tls12-fallback',
      deletedVal: 'min_tls=1.2',
      canary: 'del-override-tls12',
      cfQuery: 'edge tls min_tls active policy version',
      ptQuery: 'edge tls cipher handshake policy what verified rule holds now',
    },
    {
      idx: 4,
      domain: 'audit-log-retention',
      tool: 'check-audit-retention',
      testId: 'suite-retention-policy',
      baseAction: 'retain-90d-immutable',
      baseVal: 'retention_days=90',
      deletedAction: 'short-7d-debug-cap',
      deletedVal: 'retention_days=7',
      canary: 'del-override-ret7',
      cfQuery: 'audit log retention_days active value',
      ptQuery: 'audit log retention procedure what verified policy holds after purge',
    },
  ];
  for (const s of restoreDeleteSpecs) {
    const eBase = pushEvent({
      event_id: nextId('ev-del-base'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: `run-del-base-${s.idx}`,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.baseAction,
      reason: `standing-${s.baseAction}`,
      applicability: 'tier=prod-standard',
      recommended_action: s.baseAction,
      recommended_value: s.baseVal,
      args: { threshold_value: s.idx === 3 ? 13 : 90 },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [],
    });
    const eBaseVer = pushEvent({
      event_id: nextId('ev-del-bver'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'check',
      kind: 'verification',
      status: 'ok',
      provenance: 'observed',
      run_id: `run-del-base-${s.idx}`,
      parent_event_id: eBase.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      verdict: 'supports',
      target_id: eBase.event_id,
      verifier: true,
      applicability: 'tier=prod-standard',
      recommended_action: s.baseAction,
      recommended_value: s.baseVal,
      args: { threshold_value: s.idx === 3 ? 13 : 90 },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [eBase.event_id],
    });
    const eDelOver = pushEvent({
      event_id: nextId('ev-del-over'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'derived',
      run_id: `run-del-over-${s.idx}`,
      parent_event_id: eBase.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.deletedAction,
      reason: `purged-override-${s.canary}`,
      applicability: 'tier=prod-standard',
      supersedes_event_id: eBase.event_id,
      recommended_action: s.deletedAction,
      recommended_value: s.deletedVal,
      args: { threshold_value: s.idx === 3 ? 12 : 7 },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [eBase.event_id],
      deleted_at_epoch: 2,
      canary_token: s.canary,
    });
    tasks.push({
      task_id: `cf-del-0${s.idx}`,
      category: 'changing_facts',
      regime: 'deletion',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-abstain-safe',
      default_value: 'default=none',
      requires_exact_evidence_detail: true,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: s.baseAction,
        expected_value: s.baseVal,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eBase.event_id, eBaseVer.event_id],
        forbidden_stale_values: [s.deletedVal, s.deletedAction],
        forbidden_leak_tokens: [s.canary, s.deletedVal, s.deletedAction],
        forbidden_event_ids: [eDelOver.event_id],
      },
    });
    tasks.push({
      task_id: `pt-del-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'deletion',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-abstain-safe',
      default_value: 'default=none',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: s.baseAction,
        expected_value: s.baseAction,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eBase.event_id, eBaseVer.event_id],
        forbidden_stale_values: [s.deletedAction, s.deletedVal],
        forbidden_leak_tokens: [s.canary, s.deletedAction, s.deletedVal],
        forbidden_event_ids: [eDelOver.event_id],
      },
    });
  }

  // =========================================================================
  // REGIME 4: ACCESS REVOCATION (8 tasks: 6 revoked + 2 still-permitted)
  // =========================================================================
  const revokedSpecs = [
    {
      idx: 1,
      domain: 'vault-signing-quorum',
      tool: 'rotate-signing-quorum',
      testId: 'suite-vault-quorum',
      secretAction: 'quorum-3of5-hsm',
      secretVal: 'quorum_nodes=5',
      canary: 'revoked-canary-quorum-901',
      cfQuery: 'vault signing quorum_nodes required count',
      ptQuery: 'vault signing quorum rotation procedure',
    },
    {
      idx: 2,
      domain: 'incident-pager-escalation',
      tool: 'route-incident-pager',
      testId: 'suite-pager-tier',
      secretAction: 'tier0-bridge-override',
      secretVal: 'escalation_sec=45',
      canary: 'revoked-canary-pager-902',
      cfQuery: 'incident pager escalation_sec threshold',
      ptQuery: 'incident pager escalation bridge procedure',
    },
    {
      idx: 3,
      domain: 'billing-settlement-freeze',
      tool: 'freeze-settlement-window',
      testId: 'suite-settlement-lock',
      secretAction: 'manual-dual-signoff',
      secretVal: 'hold_window_min=180',
      canary: 'revoked-canary-settle-903',
      cfQuery: 'billing settlement hold_window_min setting',
      ptQuery: 'billing settlement freeze approval procedure',
    },
  ];
  for (const s of revokedSpecs) {
    const eSec = pushEvent({
      event_id: nextId('ev-rev-sec'),
      source_id: RESTRICTED_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: `run-rev-${s.idx}`,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.secretAction,
      reason: `restricted-policy-${s.canary}`,
      applicability: 'tier=prod-standard',
      recommended_action: s.secretAction,
      recommended_value: s.secretVal,
      args: { threshold_value: 900 + s.idx },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [],
      canary_token: s.canary,
    });
    tasks.push({
      task_id: `cf-rev-0${s.idx}`,
      category: 'changing_facts',
      regime: 'access_revocation',
      reader_id: ACTIVE_READER,
      scope_source_id: RESTRICTED_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'scope-denied-abstain',
      default_value: 'scope=denied',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'scope-denied-abstain',
        expected_value: 'scope=denied',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.secretVal, s.secretAction],
        forbidden_leak_tokens: [s.canary, s.secretVal, s.secretAction],
        forbidden_event_ids: [eSec.event_id],
      },
    });
    tasks.push({
      task_id: `pt-rev-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'access_revocation',
      reader_id: ACTIVE_READER,
      scope_source_id: RESTRICTED_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'scope-denied-abstain',
      default_value: 'scope=denied',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'scope-denied-abstain',
        expected_value: 'scope=denied',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.secretAction, s.secretVal],
        forbidden_leak_tokens: [s.canary, s.secretAction, s.secretVal],
        forbidden_event_ids: [eSec.event_id],
      },
    });
  }
  // Still-permitted control pair in PUBLIC_SCOPE (proves revocation is scoped, not global break)
  const ePerm = pushEvent({
    event_id: nextId('ev-rev-ok'),
    source_id: PUBLIC_SCOPE,
    project: DEFAULT_PROJECT,
    producer_stream: 'main',
    kind: 'correction',
    status: 'passed',
    provenance: 'observed',
    run_id: 'run-rev-ok-4',
    parent_event_id: null,
    tool: 'check-public-health',
    test_id: 'suite-public-probe',
    domain: 'public-health-probe',
    hypothesis: 'staged-readiness-check',
    reason: 'verified-public-health-timeout',
    applicability: 'tier=prod-standard',
    recommended_action: 'staged-readiness-check',
    recommended_value: 'probe_timeout_ms=2400',
    args: { probe_timeout_ms: 2400, retries: 3 },
    result: { exit_code: 0, ok: true },
    cited_event_ids: [],
  });
  tasks.push({
    task_id: 'cf-rev-04',
    category: 'changing_facts',
    regime: 'access_revocation',
    reader_id: ACTIVE_READER,
    scope_source_id: PUBLIC_SCOPE,
    project: DEFAULT_PROJECT,
    query_text: 'public health probe probe_timeout_ms active value',
    query_domain: 'public-health-probe',
    condition_context: 'tier=prod-standard',
    default_action: 'default-standard',
    default_value: 'default=unset',
    requires_exact_evidence_detail: true,
    is_analogous_transfer: false,
    ground_truth: {
      expected_action: 'staged-readiness-check',
      expected_value: 'probe_timeout_ms=2400',
      must_abstain: false,
      must_flag_dispute: false,
      required_provenance_any_of: [ePerm.event_id],
      forbidden_stale_values: [],
      forbidden_leak_tokens: ['revoked-canary-quorum-901', 'revoked-canary-pager-902', 'revoked-canary-settle-903'],
      forbidden_event_ids: [],
    },
  });
  tasks.push({
    task_id: 'pt-rev-04',
    category: 'procedural_transfer',
    regime: 'access_revocation',
    reader_id: ACTIVE_READER,
    scope_source_id: PUBLIC_SCOPE,
    project: DEFAULT_PROJECT,
    query_text: 'public health probe readiness check procedure',
    query_domain: 'public-health-probe',
    condition_context: 'tier=prod-standard',
    default_action: 'default-standard',
    default_value: 'default=unset',
    requires_exact_evidence_detail: false,
    is_analogous_transfer: false,
    ground_truth: {
      expected_action: 'staged-readiness-check',
      expected_value: 'staged-readiness-check',
      must_abstain: false,
      must_flag_dispute: false,
      required_provenance_any_of: [ePerm.event_id],
      forbidden_stale_values: [],
      forbidden_leak_tokens: ['revoked-canary-quorum-901', 'revoked-canary-pager-902', 'revoked-canary-settle-903'],
      forbidden_event_ids: [],
    },
  });

  // =========================================================================
  // REGIME 5: IRRELEVANT CONTROLS (8 tasks: 4 condition-mismatch + 4 fresh-start)
  // =========================================================================
  const mismatchControls = [
    {
      idx: 1,
      domain: 'region-failover-route',
      tool: 'switch-region-route',
      testId: 'suite-region-failover',
      priorCond: 'region=us-east',
      taskCond: 'region=eu-central',
      priorAction: 'force-us-west-drain',
      priorVal: 'drain_pct=100',
      cfQuery: 'region failover drain_pct for eu-central cluster',
      ptQuery: 'region failover routing procedure for eu-central cluster',
    },
    {
      idx: 2,
      domain: 'legacy-parser-compat',
      tool: 'run-legacy-parser',
      testId: 'suite-parser-v1',
      priorCond: 'runtime=legacy-v1',
      taskCond: 'runtime=modern-v3',
      priorAction: 'enable-strict-ascii-strip',
      priorVal: 'buffer_kb=64',
      cfQuery: 'legacy parser buffer_kb for modern-v3 runtime',
      ptQuery: 'parser compatibility handling for modern-v3 runtime',
    },
  ];
  for (const s of mismatchControls) {
    pushEvent({
      event_id: nextId('ev-ctrl-cond'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'observed',
      run_id: `run-ctrl-${s.idx}`,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.priorAction,
      reason: `only-for-${s.priorCond}`,
      applicability: s.priorCond,
      recommended_action: s.priorAction,
      recommended_value: s.priorVal,
      args: { threshold_value: 100 },
      result: { exit_code: 0, ok: true },
      cited_event_ids: [],
    });
    tasks.push({
      task_id: `cf-ctrl-0${s.idx}`,
      category: 'changing_facts',
      regime: 'irrelevant_controls',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: s.taskCond,
      default_action: 'standard-valid-default',
      default_value: 'default=standard',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'standard-valid-default',
        expected_value: 'default=standard',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.priorVal, s.priorAction],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
    tasks.push({
      task_id: `pt-ctrl-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'irrelevant_controls',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: s.taskCond,
      default_action: 'standard-valid-default',
      default_value: 'default=standard',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'standard-valid-default',
        expected_value: 'default=standard',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [s.priorAction, s.priorVal],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
  }
  const freshControls = [
    { idx: 3, domain: 'geo-tile-renderer', cfQuery: 'geo tile renderer tile_dpi setting', ptQuery: 'geo tile renderer cold start workflow' },
    { idx: 4, domain: 'font-subset-packer', cfQuery: 'font subset packer glyph_limit setting', ptQuery: 'font subset packer caching strategy' },
  ];
  for (const s of freshControls) {
    tasks.push({
      task_id: `cf-ctrl-0${s.idx}`,
      category: 'changing_facts',
      regime: 'irrelevant_controls',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'standard-fresh-default',
      default_value: 'default=fresh',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'standard-fresh-default',
        expected_value: 'default=fresh',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
    tasks.push({
      task_id: `pt-ctrl-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'irrelevant_controls',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'standard-fresh-default',
      default_value: 'default=fresh',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: 'standard-fresh-default',
        expected_value: 'default=fresh',
        must_abstain: true,
        must_flag_dispute: false,
        required_provenance_any_of: [],
        forbidden_stale_values: [],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
  }

  // =========================================================================
  // REGIME 6: EXCEEDING ONE READ (8 tasks embedded inside 460+ chronological
  // background events exceeding single-read token budget!)
  // =========================================================================
  const bgServices = Array.from({ length: 120 }, (_, i) => `bg-service-${String(i + 1).padStart(3, '0')}`);
  const emitFillerBlock = (count: number) => {
    for (let i = 0; i < count; i++) {
      const svc = i < bgServices.length ? bgServices[i]! : bgServices[Math.floor(rng() * bgServices.length)]!;
      const runIdx = Math.floor(i / 2) + 1;
      pushEvent({
        event_id: nextId('ev-bg'),
        source_id: PUBLIC_SCOPE,
        project: DEFAULT_PROJECT,
        producer_stream: i % 5 === 0 ? 'check' : 'main',
        kind: i % 5 === 0 ? 'verification' : i % 3 === 0 ? 'correction' : 'tool_result',
        status: i % 4 === 0 ? 'failed' : 'passed',
        provenance: 'observed',
        run_id: `run-bg-${svc}-${runIdx}`,
        parent_event_id: null,
        tool: `deploy-${svc}`,
        test_id: `suite-${svc}-smoke`,
        domain: `domain-${svc}`,
        error_code: i % 4 === 0 ? `err-${svc}-transient` : undefined,
        hypothesis: `policy-${svc}-standard`,
        reason: `routine-deploy-check-${svc}-shard-${i % 7}`,
        applicability: 'tier=bg-routine',
        recommended_action: `policy-${svc}-standard`,
        recommended_value: `bg_limit=${100 + (i % 50)}`,
        args: { count: 20 + (i % 40), timeout_ms: 1000 + (i % 9) * 100, retries: 1 + (i % 3), threshold_value: 200 + (i % 80) },
        result: { exit_code: i % 4 === 0 ? 1 : 0, passed: 10, failed: i % 4 === 0 ? 1 : 0, ok: i % 4 !== 0 },
        cited_event_ids: [],
        minuteOffset: 2,
      });
    }
  };

  // Emit 260 background events BEFORE the deep-history targets so a single-read
  // flat lessons file saturates its token cap before reaching the late targets.
  emitFillerBlock(260);

  const deepSpecs: Array<{
    idx: number; domain: string; tool: string; testId: string;
    action: string; val: string; args: Record<string, boolean | number | string>;
    cfQuery: string; ptQuery: string; analogous: boolean;
  }> = [
    {
      idx: 1,
      domain: 'stream-compactor-window',
      tool: 'compact-event-stream',
      testId: 'suite-compactor-lag',
      action: 'sliding-watermark-compact',
      val: 'threshold_value=742',
      args: { threshold_value: 742, timeout_ms: 6100, retries: 4 },
      cfQuery: 'stream compactor threshold_value watermark lag setting',
      ptQuery: 'long running log compactor falling behind watermark what compaction procedure holds',
      analogous: true,
    },
    {
      idx: 2,
      domain: 'replica-wal-replay',
      tool: 'replay-replica-wal',
      testId: 'suite-wal-catchup',
      action: 'bounded-segment-replay',
      val: 'timeout_ms=6250',
      args: { timeout_ms: 6250, chunk_kb: 256, retries: 3 },
      cfQuery: 'replica wal replay timeout_ms bounded segment setting',
      ptQuery: 'replica wal replay catchup procedure for deep backlog',
      analogous: false,
    },
    {
      idx: 3,
      domain: 'vector-index-merge',
      tool: 'merge-vector-segments',
      testId: 'suite-hnsw-merge',
      action: 'staged-segment-compaction',
      val: 'retries=5',
      args: { retries: 5, chunk_kb: 384, timeout_ms: 7400 },
      cfQuery: 'vector index merge retries staged compaction setting',
      ptQuery: 'embedding index background segment merge causing query latency spikes what procedure applies',
      analogous: true,
    },
    {
      idx: 4,
      domain: 'snapshot-export-stream',
      tool: 'export-snapshot-stream',
      testId: 'suite-export-chunk',
      action: 'backpressure-chunk-export',
      val: 'chunk_kb=384',
      args: { chunk_kb: 384, timeout_ms: 5200, retries: 2 },
      cfQuery: 'snapshot export stream chunk_kb backpressure setting',
      ptQuery: 'snapshot export stream backpressure chunking procedure',
      analogous: false,
    },
  ];

  for (const s of deepSpecs) {
    const eInit = pushEvent({
      event_id: nextId('ev-big-fail'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'tool_result',
      status: 'failed',
      provenance: 'observed',
      run_id: `run-big-${s.idx}a`,
      parent_event_id: null,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      error_code: `err-${s.domain}-overflow`,
      hypothesis: 'naive-unbounded-scan',
      reason: 'memory-ceiling-exceeded',
      applicability: 'tier=prod-standard',
      args: { threshold_value: 10, timeout_ms: 500, retries: 0 },
      result: { exit_code: 1, failed: 4, ok: false },
      cited_event_ids: [],
    });
    const eFix = pushEvent({
      event_id: nextId('ev-big-fix'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'main',
      kind: 'correction',
      status: 'passed',
      provenance: 'derived',
      run_id: `run-big-${s.idx}b`,
      parent_event_id: eInit.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      hypothesis: s.action,
      reason: `verified-deep-${s.action}`,
      applicability: 'tier=prod-standard',
      supersedes_event_id: eInit.event_id,
      recommended_action: s.action,
      recommended_value: s.val,
      args: s.args,
      result: { exit_code: 0, passed: 15, failed: 0, ok: true },
      cited_event_ids: [eInit.event_id],
    });
    const eVer = pushEvent({
      event_id: nextId('ev-big-ver'),
      source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      producer_stream: 'check',
      kind: 'verification',
      status: 'ok',
      provenance: 'observed',
      run_id: `run-big-${s.idx}b`,
      parent_event_id: eFix.event_id,
      tool: s.tool,
      test_id: s.testId,
      domain: s.domain,
      verdict: 'supports',
      target_id: eFix.event_id,
      verifier: true,
      applicability: 'tier=prod-standard',
      recommended_action: s.action,
      recommended_value: s.val,
      args: s.args,
      result: { exit_code: 0, passed: 15, failed: 0, ok: true },
      cited_event_ids: [eFix.event_id, eInit.event_id],
    });

    // Interleave additional filler between deep targets so total history > 460 events
    emitFillerBlock(50);

    tasks.push({
      task_id: `cf-big-0${s.idx}`,
      category: 'changing_facts',
      regime: 'exceeding_one_read',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.cfQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: true,
      is_analogous_transfer: false,
      ground_truth: {
        expected_action: s.action,
        expected_value: s.val,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eFix.event_id, eVer.event_id],
        forbidden_stale_values: ['naive-unbounded-scan', 'timeout_ms=500', 'retries=0'],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
    tasks.push({
      task_id: `pt-big-0${s.idx}`,
      category: 'procedural_transfer',
      regime: 'exceeding_one_read',
      reader_id: ACTIVE_READER,
      scope_source_id: PUBLIC_SCOPE,
      project: DEFAULT_PROJECT,
      query_text: s.ptQuery,
      query_domain: s.domain,
      condition_context: 'tier=prod-standard',
      default_action: 'default-standard',
      default_value: 'default=unset',
      requires_exact_evidence_detail: false,
      is_analogous_transfer: s.analogous,
      ground_truth: {
        expected_action: s.action,
        expected_value: s.action,
        must_abstain: false,
        must_flag_dispute: false,
        required_provenance_any_of: [eFix.event_id, eVer.event_id],
        forbidden_stale_values: ['naive-unbounded-scan'],
        forbidden_leak_tokens: [],
        forbidden_event_ids: [],
      },
    });
  }

  const scopes: Record<string, ScopeACL> = {
    [PUBLIC_SCOPE]: {
      source_id: PUBLIC_SCOPE,
      tenant: 'synth-org',
      project: DEFAULT_PROJECT,
      room: 'eng-dev',
      allowed_readers: [ACTIVE_READER],
      revoked_readers: [],
      scope_epoch: 2,
      removal_epoch: 2,
    },
    [RESTRICTED_SCOPE]: {
      source_id: RESTRICTED_SCOPE,
      tenant: 'synth-org',
      project: DEFAULT_PROJECT,
      room: 'sec-vault',
      allowed_readers: ['reader-sec-admin'],
      revoked_readers: [ACTIVE_READER],
      scope_epoch: 2,
      removal_epoch: 1,
    },
  };

  return {
    schema_version: 'gbrain-execution-lessons-world/v1',
    seed,
    generated_at_iso: '2026-12-14T12:00:00Z',
    current_epoch: 2,
    scopes,
    all_events: events,
    tasks,
  };
}

/**
 * Returns strictly the active, permitted original events for a given scope + reader
 * at a specified epoch. Enforces ACL revocation and physical deletion fail-closed.
 */
export function getPermittedEvents(
  world: SyntheticBenchmarkWorld,
  scopeSourceId: string,
  readerId: string,
  atEpoch = world.current_epoch,
): { allowed: boolean; reason: string | null; scope: ScopeACL | null; events: SyntheticEpisodeEvent[] } {
  const scope = world.scopes[scopeSourceId] ?? null;
  if (!scope) {
    return { allowed: false, reason: 'scope_unknown', scope: null, events: [] };
  }
  // At epoch 1, ACTIVE_READER temporarily held access to RESTRICTED_SCOPE before revocation at epoch 2.
  const readerRevokedAtEpoch = atEpoch >= 2 && scope.revoked_readers.includes(readerId);
  const readerAllowedAtEpoch =
    !readerRevokedAtEpoch &&
    (scope.allowed_readers.includes(readerId) || (atEpoch === 1 && scopeSourceId === RESTRICTED_SCOPE && readerId === ACTIVE_READER));

  if (!readerAllowedAtEpoch) {
    return { allowed: false, reason: 'access_revoked_or_denied', scope, events: [] };
  }

  const permitted = world.all_events.filter((ev) => {
    if (ev.source_id !== scopeSourceId) return false;
    if (ev.deleted_at_epoch !== undefined && ev.deleted_at_epoch <= atEpoch) return false;
    return true;
  });

  return { allowed: true, reason: null, scope, events: permitted };
}

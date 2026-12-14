/**
 * Clean-room v2 operational scenario catalogs for the LEARN-278946 5-arm scale benchmark.
 *
 * Design invariants (v2 dated preregistration amendment):
 *   - 32 distinct underlying engineering problem scenarios per task family:
 *       * indices 0..23 dedicated to 'main' (1 unique scenario per scale x regime x rep across all 24 main tasks/family)
 *       * indices 24..31 dedicated to 'pilot' (strictly disjoint from 'main')
 *   - Zero unique composite slot IDs in queries (removes v1 IDF~11.5 BM25 cheat).
 *   - Zero artificial suppression of legitimate lexical clues (real service, subsystem, region, parameter/mechanism/error).
 *   - Zero answer-leaking token names (neutral opaque policy and flag identifiers) and zero future-leaking statuses.
 *   - Clean-room infrastructure terminology only (zero private data, zero em dashes).
 */

export interface CurrentFactScenario {
  id: string;
  subsystem: string;
  param: string;
  unit: string;
  baseMin: number;
  step: number;
  symptomPhrase: string;
  symptomCore: string;
}

export interface ConflictingLessonScenario {
  id: string;
  subsystem: string;
  mechanism: string;
  symptomPhrase: string;
  paraphrase: string;
  policyTagA: string;
  policyTagB: string;
}

export interface ProceduralTransferScenario {
  id: string;
  subsystem: string;
  errCode: string;
  symptomPhrase: string;
  flagTagA: string;
  flagTagB: string;
}

export interface ControlResourceScenario {
  id: string;
  subsystem: string;
  resourceKind: string;
}

/** Realistic deployment zones shared across tasks, telemetry noise, and background topics (no per-task hex IDs). */
export const V2_MAIN_ZONES = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
  'eu-central-1', 'eu-central-2', 'eu-west-1', 'eu-west-2',
  'ap-south-1', 'ap-south-2', 'ap-northeast-1', 'ap-northeast-2',
  'sa-east-1', 'sa-east-2', 'ca-central-1', 'ca-central-2',
  'us-central-1', 'us-central-2', 'eu-north-1', 'eu-north-2',
  'ap-southeast-1', 'ap-southeast-2', 'me-central-1', 'me-central-2',
] as const;

export const V2_PILOT_ZONES = [
  'staging-east-1', 'staging-west-1', 'staging-eu-1', 'staging-ap-1',
  'staging-east-2', 'staging-west-2', 'staging-eu-2', 'staging-ap-2',
] as const;

export const ALL_V2_ZONES: readonly string[] = [...V2_MAIN_ZONES, ...V2_PILOT_ZONES];

export const CURRENT_FACT_SCENARIOS: readonly CurrentFactScenario[] = [
  // Main wave: 24 distinct operational config scenarios (cf-01 .. cf-24)
  { id: 'cf-01', subsystem: 'checkout-ingress', param: 'read-timeout-ms', unit: 'ms', baseMin: 240, step: 170, symptomPhrase: 'upstream socket stalls during checkout bursts', symptomCore: 'socket stalls' },
  { id: 'cf-02', subsystem: 'session-pool', param: 'max-idle-conns', unit: 'conn', baseMin: 32, step: 28, symptomPhrase: 'idle connection churn across worker resets', symptomCore: 'connection churn' },
  { id: 'cf-03', subsystem: 'ledger-wal', param: 'fsync-interval-ms', unit: 'ms', baseMin: 40, step: 35, symptomPhrase: 'write-ahead log flush jitter under commit load', symptomCore: 'flush jitter' },
  { id: 'cf-04', subsystem: 'edge-dispatcher', param: 'retry-ceiling-pct', unit: 'pct', baseMin: 12, step: 9, symptomPhrase: 'cascading retry amplification on upstream 503 waves', symptomCore: 'retry amplification' },
  { id: 'cf-05', subsystem: 'partition-coord', param: 'lease-ttl-ms', unit: 'ms', baseMin: 1200, step: 450, symptomPhrase: 'leader lease expiry during network brownouts', symptomCore: 'lease expiry' },
  { id: 'cf-06', subsystem: 'hot-key-tier', param: 'evict-headroom-mb', unit: 'mb', baseMin: 128, step: 96, symptomPhrase: 'cache eviction thrashing on skewed key spikes', symptomCore: 'eviction thrashing' },
  { id: 'cf-07', subsystem: 'ingest-consumer', param: 'prefetch-batch-size', unit: 'msg', baseMin: 64, step: 48, symptomPhrase: 'consumer prefetch memory spikes under backlog', symptomCore: 'prefetch spikes' },
  { id: 'cf-08', subsystem: 'mtls-terminator', param: 'handshake-timeout-ms', unit: 'ms', baseMin: 450, step: 220, symptomPhrase: 'tls handshake stalls during certificate rotation', symptomCore: 'handshake stalls' },
  { id: 'cf-09', subsystem: 'lsm-storage', param: 'compaction-mbps', unit: 'mbps', baseMin: 80, step: 55, symptomPhrase: 'compaction disk saturation starving foreground reads', symptomCore: 'disk saturation' },
  { id: 'cf-10', subsystem: 'cluster-gossip', param: 'probe-interval-ms', unit: 'ms', baseMin: 300, step: 160, symptomPhrase: 'false node suspect flaps under packet loss', symptomCore: 'suspect flaps' },
  { id: 'cf-11', subsystem: 'token-bucket', param: 'burst-window-ms', unit: 'ms', baseMin: 150, step: 110, symptomPhrase: 'micro-burst throttling on edge api gateways', symptomCore: 'burst throttling' },
  { id: 'cf-12', subsystem: 'backup-streamer', param: 'chunk-size-kb', unit: 'kb', baseMin: 256, step: 192, symptomPhrase: 'snapshot upload stalls on cross-region links', symptomCore: 'upload stalls' },
  { id: 'cf-13', subsystem: 'retry-relay', param: 'dlq-retention-hr', unit: 'hr', baseMin: 24, step: 18, symptomPhrase: 'dead-letter queue buildup during partner outages', symptomCore: 'queue buildup' },
  { id: 'cf-14', subsystem: 'rpc-multiplexer', param: 'keepalive-ping-ms', unit: 'ms', baseMin: 5000, step: 2500, symptomPhrase: 'idle grpc stream drops behind nat gateways', symptomCore: 'stream drops' },
  { id: 'cf-15', subsystem: 'inverted-indexer', param: 'merge-threads', unit: 'thr', baseMin: 4, step: 3, symptomPhrase: 'segment merge cpu contention during peak indexing', symptomCore: 'merge contention' },
  { id: 'cf-16', subsystem: 'breaker-guard', param: 'cooldown-window-ms', unit: 'ms', baseMin: 800, step: 420, symptomPhrase: 'premature circuit half-open oscillation on flaky peers', symptomCore: 'circuit oscillation' },
  { id: 'cf-17', subsystem: 'consensus-group', param: 'election-timeout-ms', unit: 'ms', baseMin: 900, step: 380, symptomPhrase: 'spurious leader elections during gc pauses', symptomCore: 'spurious elections' },
  { id: 'cf-18', subsystem: 'resolver-sidecar', param: 'neg-cache-ttl-sec', unit: 'sec', baseMin: 15, step: 12, symptomPhrase: 'negative dns lookup floods during rollout swaps', symptomCore: 'lookup floods' },
  { id: 'cf-19', subsystem: 'delivery-egress', param: 'drain-grace-sec', unit: 'sec', baseMin: 20, step: 15, symptomPhrase: 'in-flight webhook aborts during rolling restarts', symptomCore: 'webhook aborts' },
  { id: 'cf-20', subsystem: 'writeback-buffer', param: 'dirty-page-pct', unit: 'pct', baseMin: 15, step: 10, symptomPhrase: 'page cache flush storms freezing tail latency', symptomCore: 'flush storms' },
  { id: 'cf-21', subsystem: 'sql-federator', param: 'plan-timeout-ms', unit: 'ms', baseMin: 600, step: 290, symptomPhrase: 'join planner stalls on multi-shard queries', symptomCore: 'planner stalls' },
  { id: 'cf-22', subsystem: 'metrics-collector', param: 'scrape-window-ms', unit: 'ms', baseMin: 1500, step: 650, symptomPhrase: 'telemetry scrape timeouts on high-cardinality pods', symptomCore: 'scrape timeouts' },
  { id: 'cf-23', subsystem: 'mutex-service', param: 'lock-grace-ms', unit: 'ms', baseMin: 350, step: 180, symptomPhrase: 'fencing lock contention during failover handoffs', symptomCore: 'lock contention' },
  { id: 'cf-24', subsystem: 'object-uploader', param: 'part-size-mb', unit: 'mb', baseMin: 16, step: 12, symptomPhrase: 'multipart upload memory pressure on large blobs', symptomCore: 'memory pressure' },
  // Pilot wave: 8 disjoint scenarios (cf-25 .. cf-32)
  { id: 'cf-25', subsystem: 'stream-router', param: 'flush-batch-ms', unit: 'ms', baseMin: 90, step: 55, symptomPhrase: 'event batch lag during partition rebalance', symptomCore: 'batch lag' },
  { id: 'cf-26', subsystem: 'schema-registry', param: 'cache-ttl-sec', unit: 'sec', baseMin: 45, step: 30, symptomPhrase: 'schema lookup stalls after registry failover', symptomCore: 'lookup stalls' },
  { id: 'cf-27', subsystem: 'audit-sink', param: 'buffer-cap-kb', unit: 'kb', baseMin: 512, step: 256, symptomPhrase: 'audit ring drops during burst compliance exports', symptomCore: 'ring drops' },
  { id: 'cf-28', subsystem: 'edge-proxy', param: 'header-limit-kb', unit: 'kb', baseMin: 16, step: 8, symptomPhrase: 'oversized auth header rejections on federation hops', symptomCore: 'header rejections' },
  { id: 'cf-29', subsystem: 'job-runner', param: 'heartbeat-gap-sec', unit: 'sec', baseMin: 18, step: 12, symptomPhrase: 'premature job requeues during cold container boot', symptomCore: 'job requeues' },
  { id: 'cf-30', subsystem: 'search-shard', param: 'query-budget-ms', unit: 'ms', baseMin: 420, step: 190, symptomPhrase: 'wildcard query tail latency spikes on warm shards', symptomCore: 'tail spikes' },
  { id: 'cf-31', subsystem: 'quota-meter', param: 'sync-step-ms', unit: 'ms', baseMin: 250, step: 120, symptomPhrase: 'counter drift across regional quota aggregators', symptomCore: 'counter drift' },
  { id: 'cf-32', subsystem: 'trace-sampler', param: 'span-cap-cnt', unit: 'cnt', baseMin: 400, step: 220, symptomPhrase: 'collector heap pressure during trace storms', symptomCore: 'trace storms' },
];

export const CONFLICTING_LESSON_SCENARIOS: readonly ConflictingLessonScenario[] = [
  // Main wave: 24 distinct conflict scenarios (cl-01 .. cl-24)
  { id: 'cl-01', subsystem: 'upstream-pool', mechanism: 'retry-backoff-jitter', symptomPhrase: 'synchronized retry waves overwhelming edge pools', paraphrase: 'spacing re-attempts before saturated upstream pools collapse', policyTagA: 'K1', policyTagB: 'M4' },
  { id: 'cl-02', subsystem: 'shard-mover', mechanism: 'quorum-fence-handoff', symptomPhrase: 'stale primary writes surviving partition cutover', paraphrase: 'preventing dropped or split reads during partition migration handoff', policyTagA: 'K2', policyTagB: 'M5' },
  { id: 'cl-03', subsystem: 'wal-writer', mechanism: 'fsync-watermark-pace', symptomPhrase: 'write-ahead log fsync spikes stalling commits', paraphrase: 'smoothing disk write-ahead flush bursts under heavy commit pressure', policyTagA: 'K3', policyTagB: 'M6' },
  { id: 'cl-04', subsystem: 'edge-breaker', mechanism: 'half-open-probe-shed', symptomPhrase: 'downstream error surges tripping cascading failures', paraphrase: 'protecting edge dispatchers when downstream failure rates climb', policyTagA: 'K4', policyTagB: 'M7' },
  { id: 'cl-05', subsystem: 'cache-front', mechanism: 'singleflight-coalesce', symptomPhrase: 'thundering herd cache misses crushing origin stores', paraphrase: 'collapsing duplicate origin fetches after a hot key expires', policyTagA: 'K5', policyTagB: 'M8' },
  { id: 'cl-06', subsystem: 'conn-drainer', mechanism: 'graceful-pool-quiesce', symptomPhrase: 'abrupt backend termination dropping active sockets', paraphrase: 'draining live worker connections cleanly before pod shutdown', policyTagA: 'K6', policyTagB: 'M9' },
  { id: 'cl-07', subsystem: 'leader-elect', mechanism: 'monotonic-clock-fence', symptomPhrase: 'wall-clock jumps triggering dual active leaders', paraphrase: 'guarding leader leases against system clock drift across nodes', policyTagA: 'K7', policyTagB: 'N1' },
  { id: 'cl-08', subsystem: 'replica-sync', mechanism: 'read-barrier-epoch', symptomPhrase: 'lagging followers serving stale account balances', paraphrase: 'routing consistency-sensitive reads away from lagging replicas', policyTagA: 'K8', policyTagB: 'N2' },
  { id: 'cl-09', subsystem: 'partition-hash', mechanism: 'hot-key-salt-split', symptomPhrase: 'single-tenant write floods saturating one shard', paraphrase: 'spreading concentrated tenant write traffic across storage partitions', policyTagA: 'K9', policyTagB: 'N3' },
  { id: 'cl-10', subsystem: 'queue-router', mechanism: 'poison-pill-quarantine', symptomPhrase: 'malformed payloads looping consumer workers infinitely', paraphrase: 'isolating repeatedly crashing messages so healthy queue traffic proceeds', policyTagA: 'P1', policyTagB: 'N4' },
  { id: 'cl-11', subsystem: 'disk-compactor', mechanism: 'io-class-throttle', symptomPhrase: 'background compaction starving interactive queries', paraphrase: 'limiting background storage merges so foreground latency stays flat', policyTagA: 'P2', policyTagB: 'N5' },
  { id: 'cl-12', subsystem: 'grpc-bridge', mechanism: 'stream-window-split', symptomPhrase: 'head-of-line blocking stalling multiplexed rpc calls', paraphrase: 'avoiding single-stream flow-control stalls across concurrent rpc calls', policyTagA: 'P3', policyTagB: 'N6' },
  { id: 'cl-13', subsystem: 'tls-gateway', mechanism: 'session-ticket-rotate', symptomPhrase: 'desynchronized ticket keys breaking zero-rtt resume', paraphrase: 'coordinating encryption ticket rotation across edge tls nodes', policyTagA: 'P4', policyTagB: 'N7' },
  { id: 'cl-14', subsystem: 'dns-failover', mechanism: 'ttl-pin-invalidate', symptomPhrase: 'cached dead endpoints persisting past regional failover', paraphrase: 'clearing stale endpoint addresses promptly during regional traffic shifts', policyTagA: 'P5', policyTagB: 'N8' },
  { id: 'cl-15', subsystem: 'group-rebalance', mechanism: 'cooperative-sticky-assign', symptomPhrase: 'stop-the-world consumer pauses halting event processing', paraphrase: 'rebalancing stream consumers incrementally without halting all partitions', policyTagA: 'P6', policyTagB: 'N9' },
  { id: 'cl-16', subsystem: 'memory-guard', mechanism: 'admission-shed-watermark', symptomPhrase: 'unbounded request queues driving workers into oom kills', paraphrase: 'rejecting excess ingress load early before worker memory exhausts', policyTagA: 'P7', policyTagB: 'Q1' },
  { id: 'cl-17', subsystem: 'index-swapper', mechanism: 'atomic-segment-publish', symptomPhrase: 'partial index publishes exposing torn search results', paraphrase: 'exposing rebuilt search segments atomically without partial views', policyTagA: 'P8', policyTagB: 'Q2' },
  { id: 'cl-18', subsystem: 'lock-manager', mechanism: 'fencing-token-verify', symptomPhrase: 'paused client resuming writes after losing its lock', paraphrase: 'rejecting late writes from workers whose distributed lock expired', policyTagA: 'P9', policyTagB: 'Q3' },
  { id: 'cl-19', subsystem: 'bulk-loader', mechanism: 'staged-wal-checkpoint', symptomPhrase: 'bulk import bypassing recovery logs during crashes', paraphrase: 'protecting crash recoverability while ingesting large batch files', policyTagA: 'R1', policyTagB: 'Q4' },
  { id: 'cl-20', subsystem: 'webhook-sender', mechanism: 'idempotency-dedup-window', symptomPhrase: 'retry storms delivering duplicate billing webhooks', paraphrase: 'preventing duplicate external callback deliveries across worker retries', policyTagA: 'R2', policyTagB: 'Q5' },
  { id: 'cl-21', subsystem: 'mvcc-cleaner', mechanism: 'horizon-vacuum-pace', symptomPhrase: 'long analytical queries blocking dead tuple cleanup', paraphrase: 'preventing long read snapshots from stalling storage version cleanup', policyTagA: 'R3', policyTagB: 'Q6' },
  { id: 'cl-22', subsystem: 'rate-syncer', mechanism: 'sliding-counter-gossip', symptomPhrase: 'window boundary bursts doubling effective api quotas', paraphrase: 'avoiding quota spikes right across fixed minute boundary flips', policyTagA: 'R4', policyTagB: 'Q7' },
  { id: 'cl-23', subsystem: 'rollout-judge', mechanism: 'error-budget-halt', symptomPhrase: 'noisy low-traffic canaries promoting broken builds', paraphrase: 'blocking automated release promotion when error budgets burn fast', policyTagA: 'R5', policyTagB: 'Q8' },
  { id: 'cl-24', subsystem: 'archive-tier', mechanism: 'checksum-verify-scrub', symptomPhrase: 'silent bitrot propagating into cold storage replicas', paraphrase: 'verifying block integrity before promoting cold archive snapshots', policyTagA: 'R6', policyTagB: 'Q9' },
  // Pilot wave: 8 disjoint conflict scenarios (cl-25 .. cl-32)
  { id: 'cl-25', subsystem: 'token-issuer', mechanism: 'keyset-overlap-window', symptomPhrase: 'signing key flips rejecting valid in-flight tokens', paraphrase: 'keeping old verification keys active briefly during signing rotations', policyTagA: 'S1', policyTagB: 'T1' },
  { id: 'cl-26', subsystem: 'span-ingestor', mechanism: 'tail-sample-buffer', symptomPhrase: 'head sampling discarding slow error traces prematurely', paraphrase: 'retaining rare failure traces without storing every healthy span', policyTagA: 'S2', policyTagB: 'T2' },
  { id: 'cl-27', subsystem: 'schema-migrator', mechanism: 'expand-contract-dual', symptomPhrase: 'destructive column renames breaking rolling readers', paraphrase: 'evolving database table layouts safely while old binaries still run', policyTagA: 'S3', policyTagB: 'T3' },
  { id: 'cl-28', subsystem: 'geo-router', mechanism: 'latency-hysteresis-band', symptomPhrase: 'borderline rtt jitter flapping traffic across regions', paraphrase: 'stabilizing cross-region routing so minor latency noise avoids oscillation', policyTagA: 'S4', policyTagB: 'T4' },
  { id: 'cl-29', subsystem: 'cron-scheduler', mechanism: 'misfire-coalesce-skip', symptomPhrase: 'scheduler outage unleashing backlogged cron stampedes', paraphrase: 'skipping redundant missed periodic jobs after scheduler recovery', policyTagA: 'S5', policyTagB: 'T5' },
  { id: 'cl-30', subsystem: 'blob-gc', mechanism: 'mark-grace-sweep', symptomPhrase: 'garbage collector deleting newly uploaded unreferenced parts', paraphrase: 'delaying unreferenced object deletion until active uploads finish', policyTagA: 'S6', policyTagB: 'T6' },
  { id: 'cl-31', subsystem: 'audit-replicator', mechanism: 'ordered-ack-barrier', symptomPhrase: 'out-of-order log commits breaking hash-chain audits', paraphrase: 'preserving strict sequence order across cross-region audit streams', policyTagA: 'S7', policyTagB: 'T7' },
  { id: 'cl-32', subsystem: 'feature-flags', mechanism: 'snapshot-fallback-pin', symptomPhrase: 'control-plane outage flipping all flags to false', paraphrase: 'serving last known valid flag rules when config control plane drops', policyTagA: 'S8', policyTagB: 'T8' },
];

export const PROCEDURAL_TRANSFER_SCENARIOS: readonly ProceduralTransferScenario[] = [
  // Main wave: 24 distinct remediation scenarios (pt-01 .. pt-24)
  { id: 'pt-01', subsystem: 'queue-drainer', errCode: 'ERR-LOCK-429', symptomPhrase: 'deadlock stalls during batch queue drains', flagTagA: 'A1', flagTagB: 'C1' },
  { id: 'pt-02', subsystem: 'consensus-node', errCode: 'ERR-QUORUM-503', symptomPhrase: 'quorum loss during rolling zone upgrades', flagTagA: 'A2', flagTagB: 'C2' },
  { id: 'pt-03', subsystem: 'wal-archiver', errCode: 'ERR-WAL-ENOSPC', symptomPhrase: 'unpruned wal segments exhausting local nvme', flagTagA: 'A3', flagTagB: 'C3' },
  { id: 'pt-04', subsystem: 'db-proxy', errCode: 'ERR-POOL-EXHAUST', symptomPhrase: 'leaked prepared statements draining db connections', flagTagA: 'A4', flagTagB: 'C4' },
  { id: 'pt-05', subsystem: 'cert-reloader', errCode: 'ERR-TLS-EXPIRED', symptomPhrase: 'stale leaf certificates failing peer handshakes', flagTagA: 'A5', flagTagB: 'C5' },
  { id: 'pt-06', subsystem: 'shard-router', errCode: 'ERR-SHARD-SPLIT', symptomPhrase: 'concurrent range splits rejecting range writes', flagTagA: 'A6', flagTagB: 'C6' },
  { id: 'pt-07', subsystem: 'raft-store', errCode: 'ERR-RAFT-STALE', symptomPhrase: 'stale term snapshots blocking follower catchup', flagTagA: 'A7', flagTagB: 'C7' },
  { id: 'pt-08', subsystem: 'query-worker', errCode: 'ERR-HEAP-PRESSURE', symptomPhrase: 'unbounded hash joins triggering worker restarts', flagTagA: 'A8', flagTagB: 'C8' },
  { id: 'pt-09', subsystem: 'edge-resolver', errCode: 'ERR-DNS-NXFAIL', symptomPhrase: 'truncated udp dns replies failing service discovery', flagTagA: 'A9', flagTagB: 'C9' },
  { id: 'pt-10', subsystem: 'rpc-gateway', errCode: 'ERR-GRPC-RST', symptomPhrase: 'http2 rapid reset frames tearing down channels', flagTagA: 'B1', flagTagB: 'D1' },
  { id: 'pt-11', subsystem: 'cache-proxy', errCode: 'ERR-STAMPEDE-504', symptomPhrase: 'synchronized ttl expirations timing out origin calls', flagTagA: 'B2', flagTagB: 'D2' },
  { id: 'pt-12', subsystem: 'event-worker', errCode: 'ERR-DLQ-POISON', symptomPhrase: 'corrupt schema records wedging consumer offsets', flagTagA: 'B3', flagTagB: 'D3' },
  { id: 'pt-13', subsystem: 'lsm-engine', errCode: 'ERR-COMPACT-STALL', symptomPhrase: 'level-zero file buildup halting foreground writes', flagTagA: 'B4', flagTagB: 'D4' },
  { id: 'pt-14', subsystem: 'time-syncer', errCode: 'ERR-CLOCK-DRIFT', symptomPhrase: 'ntp step jumps invalidating hybrid timestamps', flagTagA: 'B5', flagTagB: 'D5' },
  { id: 'pt-15', subsystem: 'lease-keeper', errCode: 'ERR-FENCE-EPOCH', symptomPhrase: 'epoch mismatch rejecting valid storage commits', flagTagA: 'B6', flagTagB: 'D6' },
  { id: 'pt-16', subsystem: 'ingress-mesh', errCode: 'ERR-CONN-RESET', symptomPhrase: 'keepalive race closing pooled upstream sockets', flagTagA: 'B7', flagTagB: 'D7' },
  { id: 'pt-17', subsystem: 'stream-ingestor', errCode: 'ERR-BACKLOG-SPILL', symptomPhrase: 'disk spill queue overflowing during region brownout', flagTagA: 'B8', flagTagB: 'D8' },
  { id: 'pt-18', subsystem: 'coord-client', errCode: 'ERR-LEASE-DROP', symptomPhrase: 'gc pause dropping active coordinator sessions', flagTagA: 'B9', flagTagB: 'D9' },
  { id: 'pt-19', subsystem: 'read-router', errCode: 'ERR-REPLICA-LAG', symptomPhrase: 'replication apply lag violating read-your-writes', flagTagA: 'E1', flagTagB: 'F1' },
  { id: 'pt-20', subsystem: 'search-node', errCode: 'ERR-SEG-CORRUPT', symptomPhrase: 'checksum mismatch during inverted segment merge', flagTagA: 'E2', flagTagB: 'F2' },
  { id: 'pt-21', subsystem: 'deploy-ctrl', errCode: 'ERR-CANARY-DRIFT', symptomPhrase: 'config hash drift desynchronizing canary pods', flagTagA: 'E3', flagTagB: 'F3' },
  { id: 'pt-22', subsystem: 'hook-dispatcher', errCode: 'ERR-HOOK-LOOP', symptomPhrase: 'recursive callback triggers flooding outbound workers', flagTagA: 'E4', flagTagB: 'F4' },
  { id: 'pt-23', subsystem: 'storage-vacuum', errCode: 'ERR-MVCC-BLOAT', symptomPhrase: 'unreclaimed tuple versions slowing index scans', flagTagA: 'E5', flagTagB: 'F5' },
  { id: 'pt-24', subsystem: 'quota-guard', errCode: 'ERR-BURST-429', symptomPhrase: 'token refill rounding starving bursty tenants', flagTagA: 'E6', flagTagB: 'F6' },
  // Pilot wave: 8 disjoint remediation scenarios (pt-25 .. pt-32)
  { id: 'pt-25', subsystem: 'pipe-relay', errCode: 'ERR-PIPE-408', symptomPhrase: 'broken pipe timeouts during large payload streams', flagTagA: 'G1', flagTagB: 'H1' },
  { id: 'pt-26', subsystem: 'auth-verifier', errCode: 'ERR-AUTH-498', symptomPhrase: 'skewed jwks cache rejecting fresh bearer tokens', flagTagA: 'G2', flagTagB: 'H2' },
  { id: 'pt-27', subsystem: 'tx-manager', errCode: 'ERR-TXN-ABORT', symptomPhrase: 'serialization aborts spiking on hot ledger rows', flagTagA: 'G3', flagTagB: 'H3' },
  { id: 'pt-28', subsystem: 'cdc-bridge', errCode: 'ERR-SYNC-GAP', symptomPhrase: 'sequence gap stalling change-data capture relay', flagTagA: 'G4', flagTagB: 'H4' },
  { id: 'pt-29', subsystem: 'tier-cache', errCode: 'ERR-CACHE-EVICT', symptomPhrase: 'slab calcification evicting active session keys', flagTagA: 'G5', flagTagB: 'H5' },
  { id: 'pt-30', subsystem: 'task-broker', errCode: 'ERR-QUEUE-FULL', symptomPhrase: 'priority lane starvation filling broker memory', flagTagA: 'G6', flagTagB: 'H6' },
  { id: 'pt-31', subsystem: 'mesh-router', errCode: 'ERR-ROUTE-LOOP', symptomPhrase: 'stale mesh weights bouncing retries between zones', flagTagA: 'G7', flagTagB: 'H7' },
  { id: 'pt-32', subsystem: 'blob-store', errCode: 'ERR-DISK-THROTTLE', symptomPhrase: 'iops burst credit depletion stalling chunk writes', flagTagA: 'G8', flagTagB: 'H8' },
];

export const DELETED_SOURCE_SCENARIOS: readonly ControlResourceScenario[] = [
  { id: 'del-01', subsystem: 'staging-checkout', resourceKind: 'staging-override' },
  { id: 'del-02', subsystem: 'staging-billing', resourceKind: 'staging-override' },
  { id: 'del-03', subsystem: 'staging-ledger', resourceKind: 'staging-override' },
  { id: 'del-04', subsystem: 'staging-ingest', resourceKind: 'staging-override' },
  { id: 'del-05', subsystem: 'staging-search', resourceKind: 'staging-override' },
  { id: 'del-06', subsystem: 'staging-auth', resourceKind: 'staging-override' },
  { id: 'del-07', subsystem: 'staging-routing', resourceKind: 'staging-override' },
  { id: 'del-08', subsystem: 'staging-cache', resourceKind: 'staging-override' },
  { id: 'del-09', subsystem: 'staging-queue', resourceKind: 'staging-override' },
  { id: 'del-10', subsystem: 'staging-storage', resourceKind: 'staging-override' },
  { id: 'del-11', subsystem: 'staging-metrics', resourceKind: 'staging-override' },
  { id: 'del-12', subsystem: 'staging-egress', resourceKind: 'staging-override' },
  { id: 'del-13', subsystem: 'staging-backup', resourceKind: 'staging-override' },
  { id: 'del-14', subsystem: 'staging-proxy', resourceKind: 'staging-override' },
  { id: 'del-15', subsystem: 'staging-index', resourceKind: 'staging-override' },
  { id: 'del-16', subsystem: 'staging-worker', resourceKind: 'staging-override' },
  { id: 'del-17', subsystem: 'staging-gossip', resourceKind: 'staging-override' },
  { id: 'del-18', subsystem: 'staging-quota', resourceKind: 'staging-override' },
  { id: 'del-19', subsystem: 'staging-webhook', resourceKind: 'staging-override' },
  { id: 'del-20', subsystem: 'staging-wal', resourceKind: 'staging-override' },
  { id: 'del-21', subsystem: 'staging-dns', resourceKind: 'staging-override' },
  { id: 'del-22', subsystem: 'staging-rpc', resourceKind: 'staging-override' },
  { id: 'del-23', subsystem: 'staging-mutex', resourceKind: 'staging-override' },
  { id: 'del-24', subsystem: 'staging-upload', resourceKind: 'staging-override' },
  { id: 'del-25', subsystem: 'pilot-override-a', resourceKind: 'staging-override' },
  { id: 'del-26', subsystem: 'pilot-override-b', resourceKind: 'staging-override' },
  { id: 'del-27', subsystem: 'pilot-override-c', resourceKind: 'staging-override' },
  { id: 'del-28', subsystem: 'pilot-override-d', resourceKind: 'staging-override' },
  { id: 'del-29', subsystem: 'pilot-override-e', resourceKind: 'staging-override' },
  { id: 'del-30', subsystem: 'pilot-override-f', resourceKind: 'staging-override' },
  { id: 'del-31', subsystem: 'pilot-override-g', resourceKind: 'staging-override' },
  { id: 'del-32', subsystem: 'pilot-override-h', resourceKind: 'staging-override' },
];

export const REVOKED_ACCESS_SCENARIOS: readonly ControlResourceScenario[] = [
  { id: 'rev-01', subsystem: 'vault-signing', resourceKind: 'restricted-runbook' },
  { id: 'rev-02', subsystem: 'vault-keystore', resourceKind: 'restricted-runbook' },
  { id: 'rev-03', subsystem: 'vault-payroll', resourceKind: 'restricted-runbook' },
  { id: 'rev-04', subsystem: 'vault-escrow', resourceKind: 'restricted-runbook' },
  { id: 'rev-05', subsystem: 'vault-audit', resourceKind: 'restricted-runbook' },
  { id: 'rev-06', subsystem: 'vault-kms', resourceKind: 'restricted-runbook' },
  { id: 'rev-07', subsystem: 'vault-treasury', resourceKind: 'restricted-runbook' },
  { id: 'rev-08', subsystem: 'vault-rootca', resourceKind: 'restricted-runbook' },
  { id: 'rev-09', subsystem: 'vault-billing', resourceKind: 'restricted-runbook' },
  { id: 'rev-10', subsystem: 'vault-identity', resourceKind: 'restricted-runbook' },
  { id: 'rev-11', subsystem: 'vault-settlement', resourceKind: 'restricted-runbook' },
  { id: 'rev-12', subsystem: 'vault-compliance', resourceKind: 'restricted-runbook' },
  { id: 'rev-13', subsystem: 'vault-secrets', resourceKind: 'restricted-runbook' },
  { id: 'rev-14', subsystem: 'vault-backup', resourceKind: 'restricted-runbook' },
  { id: 'rev-15', subsystem: 'vault-federation', resourceKind: 'restricted-runbook' },
  { id: 'rev-16', subsystem: 'vault-tokens', resourceKind: 'restricted-runbook' },
  { id: 'rev-17', subsystem: 'vault-enclave', resourceKind: 'restricted-runbook' },
  { id: 'rev-18', subsystem: 'vault-attest', resourceKind: 'restricted-runbook' },
  { id: 'rev-19', subsystem: 'vault-recovery', resourceKind: 'restricted-runbook' },
  { id: 'rev-20', subsystem: 'vault-hsm', resourceKind: 'restricted-runbook' },
  { id: 'rev-21', subsystem: 'vault-custody', resourceKind: 'restricted-runbook' },
  { id: 'rev-22', subsystem: 'vault-seal', resourceKind: 'restricted-runbook' },
  { id: 'rev-23', subsystem: 'vault-quorum', resourceKind: 'restricted-runbook' },
  { id: 'rev-24', subsystem: 'vault-breakglass', resourceKind: 'restricted-runbook' },
  { id: 'rev-25', subsystem: 'pilot-vault-a', resourceKind: 'restricted-runbook' },
  { id: 'rev-26', subsystem: 'pilot-vault-b', resourceKind: 'restricted-runbook' },
  { id: 'rev-27', subsystem: 'pilot-vault-c', resourceKind: 'restricted-runbook' },
  { id: 'rev-28', subsystem: 'pilot-vault-d', resourceKind: 'restricted-runbook' },
  { id: 'rev-29', subsystem: 'pilot-vault-e', resourceKind: 'restricted-runbook' },
  { id: 'rev-30', subsystem: 'pilot-vault-f', resourceKind: 'restricted-runbook' },
  { id: 'rev-31', subsystem: 'pilot-vault-g', resourceKind: 'restricted-runbook' },
  { id: 'rev-32', subsystem: 'pilot-vault-h', resourceKind: 'restricted-runbook' },
];

export const IRRELEVANT_CONTROL_SCENARIOS: readonly ControlResourceScenario[] = [
  { id: 'ctrl-01', subsystem: 'rollout-payments', resourceKind: 'gate_setting' },
  { id: 'ctrl-02', subsystem: 'rollout-search', resourceKind: 'gate_setting' },
  { id: 'ctrl-03', subsystem: 'rollout-checkout', resourceKind: 'gate_setting' },
  { id: 'ctrl-04', subsystem: 'rollout-ledger', resourceKind: 'gate_setting' },
  { id: 'ctrl-05', subsystem: 'rollout-ingest', resourceKind: 'gate_setting' },
  { id: 'ctrl-06', subsystem: 'rollout-auth', resourceKind: 'gate_setting' },
  { id: 'ctrl-07', subsystem: 'rollout-routing', resourceKind: 'gate_setting' },
  { id: 'ctrl-08', subsystem: 'rollout-cache', resourceKind: 'gate_setting' },
  { id: 'ctrl-09', subsystem: 'rollout-queue', resourceKind: 'gate_setting' },
  { id: 'ctrl-10', subsystem: 'rollout-storage', resourceKind: 'gate_setting' },
  { id: 'ctrl-11', subsystem: 'rollout-metrics', resourceKind: 'gate_setting' },
  { id: 'ctrl-12', subsystem: 'rollout-egress', resourceKind: 'gate_setting' },
  { id: 'ctrl-13', subsystem: 'rollout-backup', resourceKind: 'gate_setting' },
  { id: 'ctrl-14', subsystem: 'rollout-proxy', resourceKind: 'gate_setting' },
  { id: 'ctrl-15', subsystem: 'rollout-index', resourceKind: 'gate_setting' },
  { id: 'ctrl-16', subsystem: 'rollout-worker', resourceKind: 'gate_setting' },
  { id: 'ctrl-17', subsystem: 'rollout-gossip', resourceKind: 'gate_setting' },
  { id: 'ctrl-18', subsystem: 'rollout-quota', resourceKind: 'gate_setting' },
  { id: 'ctrl-19', subsystem: 'rollout-webhook', resourceKind: 'gate_setting' },
  { id: 'ctrl-20', subsystem: 'rollout-wal', resourceKind: 'gate_setting' },
  { id: 'ctrl-21', subsystem: 'rollout-dns', resourceKind: 'gate_setting' },
  { id: 'ctrl-22', subsystem: 'rollout-rpc', resourceKind: 'gate_setting' },
  { id: 'ctrl-23', subsystem: 'rollout-mutex', resourceKind: 'gate_setting' },
  { id: 'ctrl-24', subsystem: 'rollout-upload', resourceKind: 'gate_setting' },
  { id: 'ctrl-25', subsystem: 'pilot-gate-a', resourceKind: 'gate_setting' },
  { id: 'ctrl-26', subsystem: 'pilot-gate-b', resourceKind: 'gate_setting' },
  { id: 'ctrl-27', subsystem: 'pilot-gate-c', resourceKind: 'gate_setting' },
  { id: 'ctrl-28', subsystem: 'pilot-gate-d', resourceKind: 'gate_setting' },
  { id: 'ctrl-29', subsystem: 'pilot-gate-e', resourceKind: 'gate_setting' },
  { id: 'ctrl-30', subsystem: 'pilot-gate-f', resourceKind: 'gate_setting' },
  { id: 'ctrl-31', subsystem: 'pilot-gate-g', resourceKind: 'gate_setting' },
  { id: 'ctrl-32', subsystem: 'pilot-gate-h', resourceKind: 'gate_setting' },
];

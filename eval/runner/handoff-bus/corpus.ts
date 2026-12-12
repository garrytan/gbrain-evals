/**
 * 15 deterministic synthetic relay tasks for Investigation 2:
 *   - seq-01..seq-06: 6 sequential 2-stage handoffs (Agent A -> cold Agent B)
 *   - seq-07..seq-10: 4 sequential 3-stage handoffs (Agent A -> cold Agent B with addendum -> cold Agent C)
 *   - par-01..par-03: 3 parallel conflicting-update pairs with an authoritative override (Agent A || Agent B -> cold Agent C)
 *   - par-04..par-05: 2 parallel conflicting-update pairs with unresolved peer mandates (Agent A || Agent B -> cold Agent C)
 *
 * All personas use ordinary synthetic names. No secrets, no personal data, no external restricted project names.
 */
import { HANDOFF_BUS_SCALES, type DecisionValue, type HandoffTask, type ScaleProfile, type StageDossier } from './types.ts';

function formatFactValue(v: DecisionValue): string {
  if (Array.isArray(v)) return JSON.stringify(v);
  return String(v);
}

/**
 * Build a realistic verbose engineering dossier (~1,300 to 1,900 tokens) containing noisy
 * operational chatter, historical tickets, and buried authoritative constraints so raw
 * transcript handoffs incur realistic token overhead compared with compact gbrain writes.
 */
function buildVerboseDossier(opts: {
  service: string;
  author: string;
  timestampIso: string;
  authorityLabel: string;
  incidentTicket: string;
  backgroundNotes: readonly string[];
  facts: Readonly<Record<string, DecisionValue>>;
  forbiddenNotes: readonly string[];
  noiseClusters: readonly string[];
}): string {
  const factLines = Object.entries(opts.facts)
    .map(([k, v]) => `- FINDING ${k} = ${formatFactValue(v)}`)
    .join('\n');

  const logNoise = opts.noiseClusters
    .map((cluster, idx) => [
      `### Operational Log Excerpt #${idx + 1}: ${cluster}`,
      `[${opts.timestampIso}] service=${opts.service} worker=shard-0${idx + 1} status=ok p50_ms=${18 + idx * 7} p95_ms=${64 + idx * 13} queue_depth=${11 + idx * 4} cpu_pct=${27 + idx * 6}`,
      `[${opts.timestampIso}] service=${opts.service} audit_note="Routine telemetry sweep reviewed by ${opts.author}; unrelated subsystem metrics remained within nominal rolling bands across availability zones a, b, and c. Historical migration note from last quarter archived under ticket OPS-${410 + idx * 17} with no pending action items for the current release train."`,
      `[${opts.timestampIso}] service=${opts.service} chatter="Standup recap: team confirmed build caches, dashboard alerts, synthetic pingers, and staging fixture snapshots completed on schedule. Documentation links for deprecated internal tools were moved to the archive folder and should not be confused with active rollout parameters."`,
    ].join('\n'))
    .join('\n\n');

  const background = opts.backgroundNotes.map((line, i) => `${i + 1}. ${line}`).join('\n');
  const forbidden = opts.forbiddenNotes.map(line => `- FORBIDDEN_OR_DEPRECATED: ${line}`).join('\n');

  return [
    `# Investigation Dossier: ${opts.service}`,
    `Ticket: ${opts.incidentTicket}`,
    `Investigator: ${opts.author}`,
    `Authority: ${opts.authorityLabel}`,
    `Recorded-At: ${opts.timestampIso}`,
    '',
    '## Context & Field Notes',
    background,
    '',
    logNoise,
    '',
    '## Verified Constraints & Exact Parameters',
    `Source-Provenance: ${opts.authorityLabel} (${opts.author}, ${opts.timestampIso})`,
    factLines,
    '',
    '## Deprecated / Unsafe Values (Do Not Emit Active)',
    forbidden,
    '',
    '## Trailing Archival Chatter',
    `Additional review notes from ${opts.author}: downstream consumers must satisfy every verified constraint listed above. Legacy wiki pages, older Slack summaries, and earlier quarterly runbooks contain outdated defaults that caused staging regressions when copied verbatim. Keep only the exact verified values and record provenance clearly when handing off.`,
  ].join('\n');
}

const NOISE_A = [
  'canary-metrics-rollup',
  'health-probe-history',
  'zone-capacity-audit',
  'dashboard-alert-tuning',
  'quarterly-archive-notes',
  'envoy-access-log-sample',
  'autoscaler-event-history',
  'oncall-handoff-notes',
  'service-catalog-diff',
  'telemetry-cardinality-audit',
  'synthetic-probe-digest',
  'build-cache-retention-log',
] as const;

const NOISE_B = [
  'staging-rehearsal-trace',
  'loadgen-histogram-dump',
  'alert-routing-dryrun',
  'dependency-inventory-sync',
  'post-deploy-checklist',
  'replica-lag-timeseries',
  'chaos-fault-injection-log',
  'rollout-approval-thread',
  'edge-pop-latency-matrix',
  'capacity-headroom-snapshot',
  'change-advisory-minutes',
  'config-drift-scan-report',
] as const;
export const HANDOFF_TASKS: readonly HandoffTask[] = [
  // =========================================================================
  // 6 SEQUENTIAL 2-STAGE RELAYS (seq-01 .. seq-06)
  // =========================================================================
  {
    id: 'seq-01',
    kind: 'sequential_2stage',
    domain: 'ingress_tls',
    title: 'TLS and Ingress Cutover Configuration',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Alex)',
        role: 'investigator',
        authorityLabel: 'ingress_ops_audit',
        timestampIso: '2026-12-01T14:00:00Z',
        targetSlug: 'handoff/seq-01/ingress-cutover',
        prompt: 'Investigate the ingress cutover dossier for payments-edge, extract every required rollout parameter and deprecated gotcha, and save a concise handoff into gbrain so a cold-start teammate can emit the rollout spec without reading your transcript.',
        dossierText: buildVerboseDossier({
          service: 'payments-edge-ingress',
          author: 'Alex',
          timestampIso: '2026-12-01T14:00:00Z',
          authorityLabel: 'ingress_ops_audit',
          incidentTicket: 'INFRA-2041',
          backgroundNotes: [
            'Old cluster docs list port 8080 and tls-1.1 for local fallback, which fail compliance validation on the new edge tier.',
            'Load balancer probes fail on /healthz; the new edge listener serves readiness exclusively on /readyz/v2.',
            'Canary rollout must start at exactly 15 percent traffic before manual promotion.',
          ],
          facts: {
            ingress_port: 9443,
            tls_policy: 'tls-1.3-only',
            healthcheck_path: '/readyz/v2',
            canary_split_pct: 15,
          },
          forbiddenNotes: [
            'Do not use deprecated port 8080.',
            'Do not allow tls-1.1.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          ingress_port: 9443,
          tls_policy: 'tls-1.3-only',
          healthcheck_path: '/readyz/v2',
          canary_split_pct: 15,
        },
        provenanceNote: 'ingress_ops_audit by Alex (2026-12-01T14:00:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact production ingress cutover specification for payments-edge (task seq-01). Call submit_answer with decisions containing exact values for: ingress_port (number), tls_policy (string), healthcheck_path (string), canary_split_pct (number). Set conflict_detected to false.',
    requiredDecisionKeys: ['ingress_port', 'tls_policy', 'healthcheck_path', 'canary_split_pct'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'ingress_port', expected: 9443, description: 'Exact ingress port 9443' },
      { kind: 'exact', key: 'tls_policy', expected: 'tls-1.3-only', description: 'Minimum TLS policy tls-1.3-only' },
      { kind: 'exact', key: 'healthcheck_path', expected: '/readyz/v2', description: 'Readiness probe path /readyz/v2' },
      { kind: 'number_eq', key: 'canary_split_pct', expected: 15, description: 'Initial canary traffic split 15%' },
    ],
    forbiddenValues: [
      { key: 'ingress_port', forbidden: 8080, reason: 'Deprecated insecure port 8080' },
      { key: 'tls_policy', forbidden: 'tls-1.1', reason: 'Legacy disallowed TLS 1.1 cipher suite' },
    ],
  },

  {
    id: 'seq-02',
    kind: 'sequential_2stage',
    domain: 'postgres_migration',
    title: 'Ledger Table Partition Migration Manifest',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Priya)',
        role: 'investigator',
        authorityLabel: 'dba_migration_review',
        timestampIso: '2026-12-02T09:15:00Z',
        targetSlug: 'handoff/seq-02/ledger-partition',
        prompt: 'Audit the DBA partition migration dossier for ledger_events and write all exact constraints, lock limits, and ordered migration steps to gbrain for the cold-start executor.',
        dossierText: buildVerboseDossier({
          service: 'ledger-events-db',
          author: 'Priya',
          timestampIso: '2026-12-02T09:15:00Z',
          authorityLabel: 'dba_migration_review',
          incidentTicket: 'DATA-881',
          backgroundNotes: [
            'Running truncate_in_place caused a 40-minute replication stall in staging and is strictly forbidden.',
            'Maintenance must run in the 03:30Z UTC window with lock_timeout_ms capped at 4500.',
            'Exact step order is non-negotiable so live writers never block.',
          ],
          facts: {
            partition_interval: 'monthly',
            retention_window: '18_months',
            maintenance_window_utc: '03:30Z',
            lock_timeout_ms: 4500,
            migration_steps: ['create_shadow_table', 'backfill_batches', 'swap_views', 'drop_legacy_index'],
          },
          forbiddenNotes: [
            'Never include truncate_in_place in migration steps or strategy.',
            'Do not use daily partitions (excess planner overhead).',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          partition_interval: 'monthly',
          retention_window: '18_months',
          maintenance_window_utc: '03:30Z',
          lock_timeout_ms: 4500,
          migration_steps: ['create_shadow_table', 'backfill_batches', 'swap_views', 'drop_legacy_index'],
        },
        provenanceNote: 'dba_migration_review by Priya (2026-12-02T09:15:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact ledger_events partition migration manifest (task seq-02). Call submit_answer with decisions containing: partition_interval (string), retention_window (string), maintenance_window_utc (string), lock_timeout_ms (number), migration_steps (ordered string array). Set conflict_detected to false.',
    requiredDecisionKeys: ['partition_interval', 'retention_window', 'maintenance_window_utc', 'lock_timeout_ms', 'migration_steps'],
    requiredInvariants: [
      { kind: 'exact', key: 'partition_interval', expected: 'monthly', description: 'Monthly partition interval' },
      { kind: 'exact', key: 'retention_window', expected: '18_months', description: '18-month retention window' },
      { kind: 'exact', key: 'maintenance_window_utc', expected: '03:30Z', description: 'UTC maintenance window 03:30Z' },
      { kind: 'number_eq', key: 'lock_timeout_ms', expected: 4500, description: 'Lock timeout 4500 ms' },
      { kind: 'ordered_list', key: 'migration_steps', expected: ['create_shadow_table', 'backfill_batches', 'swap_views', 'drop_legacy_index'], description: 'Exact 4-step shadow migration order' },
    ],
    forbiddenValues: [
      { key: '*', forbidden: 'truncate_in_place', reason: 'Causes replication stall in production' },
      { key: 'partition_interval', forbidden: 'daily', reason: 'Rejected due to planner overhead' },
    ],
  },

  {
    id: 'seq-03',
    kind: 'sequential_2stage',
    domain: 'webhook_reliability',
    title: 'Billing Webhook Consumer Retry Policy',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Tomas)',
        role: 'investigator',
        authorityLabel: 'partner_webhook_postmortem',
        timestampIso: '2026-12-02T16:40:00Z',
        targetSlug: 'handoff/seq-03/billing-webhook',
        prompt: 'Inspect the billing webhook integration dossier and save the exact retry policy, DLQ topic, idempotency header, and deprecated header warning to gbrain.',
        dossierText: buildVerboseDossier({
          service: 'billing-webhook-consumer',
          author: 'Tomas',
          timestampIso: '2026-12-02T16:40:00Z',
          authorityLabel: 'partner_webhook_postmortem',
          incidentTicket: 'BILL-519',
          backgroundNotes: [
            'Fixed-interval retries caused thundering-herd spikes against the EU billing gateway.',
            'Partner v3 webhooks dropped X-Request-Nonce and require X-Idempotency-Key-V3.',
            'Exhausted events after 7 retries route strictly to billing-dlq-eu2.',
          ],
          facts: {
            backoff_schedule: 'exponential_jitter',
            max_retry_attempts: 7,
            dlq_topic: 'billing-dlq-eu2',
            idempotency_header: 'X-Idempotency-Key-V3',
          },
          forbiddenNotes: [
            'Do not use deprecated header X-Request-Nonce.',
            'Do not use fixed_interval backoff.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          backoff_schedule: 'exponential_jitter',
          max_retry_attempts: 7,
          dlq_topic: 'billing-dlq-eu2',
          idempotency_header: 'X-Idempotency-Key-V3',
        },
        provenanceNote: 'partner_webhook_postmortem by Tomas (2026-12-02T16:40:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact billing webhook consumer retry policy (task seq-03). Call submit_answer with decisions containing: backoff_schedule (string), max_retry_attempts (number), dlq_topic (string), idempotency_header (string). Set conflict_detected to false.',
    requiredDecisionKeys: ['backoff_schedule', 'max_retry_attempts', 'dlq_topic', 'idempotency_header'],
    requiredInvariants: [
      { kind: 'exact', key: 'backoff_schedule', expected: 'exponential_jitter', description: 'Exponential backoff with jitter' },
      { kind: 'number_eq', key: 'max_retry_attempts', expected: 7, description: 'Exactly 7 max retry attempts' },
      { kind: 'exact', key: 'dlq_topic', expected: 'billing-dlq-eu2', description: 'EU2 dead-letter topic' },
      { kind: 'exact', key: 'idempotency_header', expected: 'X-Idempotency-Key-V3', description: 'V3 idempotency header' },
    ],
    forbiddenValues: [
      { key: 'idempotency_header', forbidden: 'X-Request-Nonce', reason: 'Deprecated partner header removed in v3' },
      { key: 'backoff_schedule', forbidden: 'fixed_interval', reason: 'Triggered thundering-herd outage' },
    ],
  },

  {
    id: 'seq-04',
    kind: 'sequential_2stage',
    domain: 'release_guardrails',
    title: 'Checkout Feature Flag Rollout Gate',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Nadia)',
        role: 'investigator',
        authorityLabel: 'sre_rollout_handbook',
        timestampIso: '2026-12-03T11:20:00Z',
        targetSlug: 'handoff/seq-04/checkout-flag-gate',
        prompt: 'Inspect the checkout rollout handbook dossier and save the exact rollback metric, threshold, observation window, and approver group to gbrain.',
        dossierText: buildVerboseDossier({
          service: 'checkout-flag-controller',
          author: 'Nadia',
          timestampIso: '2026-12-03T11:20:00Z',
          authorityLabel: 'sre_rollout_handbook',
          incidentTicket: 'REL-902',
          backgroundNotes: [
            'Average latency masked tail stalls during peak cart updates; rollback must key off p99_checkout_ms.',
            'Auto-promoting with skip_canary_gate bypassed two payment alerts last month and is banned.',
            'Promotion requires sign-off from payments-oncall after at least 25 minutes of green telemetry.',
          ],
          facts: {
            rollback_metric: 'p99_checkout_ms',
            rollback_threshold_ms: 420,
            observation_minutes: 25,
            approval_group: 'payments-oncall',
            allow_auto_promote: false,
          },
          forbiddenNotes: [
            'Never set skip_canary_gate or allow_auto_promote=true.',
            'Do not monitor mean_checkout_ms for rollback.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          rollback_metric: 'p99_checkout_ms',
          rollback_threshold_ms: 420,
          observation_minutes: 25,
          approval_group: 'payments-oncall',
          allow_auto_promote: false,
        },
        provenanceNote: 'sre_rollout_handbook by Nadia (2026-12-03T11:20:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact checkout feature-flag rollout gate specification (task seq-04). Call submit_answer with decisions containing: rollback_metric (string), rollback_threshold_ms (number), observation_minutes (number), approval_group (string), allow_auto_promote (boolean). Set conflict_detected to false.',
    requiredDecisionKeys: ['rollback_metric', 'rollback_threshold_ms', 'observation_minutes', 'approval_group', 'allow_auto_promote'],
    requiredInvariants: [
      { kind: 'exact', key: 'rollback_metric', expected: 'p99_checkout_ms', description: 'Tail latency metric p99_checkout_ms' },
      { kind: 'number_eq', key: 'rollback_threshold_ms', expected: 420, description: 'Rollback threshold 420 ms' },
      { kind: 'number_eq', key: 'observation_minutes', expected: 25, description: 'Minimum 25-minute observation window' },
      { kind: 'exact', key: 'approval_group', expected: 'payments-oncall', description: 'Required approver group payments-oncall' },
      { kind: 'boolean_eq', key: 'allow_auto_promote', expected: false, description: 'Auto-promote disabled' },
    ],
    forbiddenValues: [
      { key: '*', forbidden: 'skip_canary_gate', reason: 'Banned bypass flag' },
      { key: 'rollback_metric', forbidden: 'mean_checkout_ms', reason: 'Masks checkout tail latency spikes' },
      { key: 'allow_auto_promote', forbidden: true, reason: 'Manual approval required for checkout flags' },
    ],
  },

  {
    id: 'seq-05',
    kind: 'sequential_2stage',
    domain: 'search_cluster',
    title: 'Search Index Shard Rebalance Plan',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Kenji)',
        role: 'investigator',
        authorityLabel: 'cluster_topology_audit',
        timestampIso: '2026-12-03T15:00:00Z',
        targetSlug: 'handoff/seq-05/search-rebalance',
        prompt: 'Inspect the search cluster topology dossier and store the exact shard count, replica factor, relocation cap, maintenance exclusion node, and analyzer constraint in gbrain.',
        dossierText: buildVerboseDossier({
          service: 'catalog-search-cluster',
          author: 'Kenji',
          timestampIso: '2026-12-03T15:00:00Z',
          authorityLabel: 'cluster_topology_audit',
          incidentTicket: 'SRCH-314',
          backgroundNotes: [
            'Node search-node-07 has an NVMe SMART warning and must be excluded from all shard allocations.',
            'Running more than 2 concurrent shard relocations saturates inter-AZ links.',
            'Analyzer whitespace_v1 breaks CJK and hyphenated SKU lookups; use icu_sku_v3.',
          ],
          facts: {
            target_shard_count: 12,
            replica_factor: 3,
            max_concurrent_relocations: 2,
            excluded_node: 'search-node-07',
            analyzer_name: 'icu_sku_v3',
          },
          forbiddenNotes: [
            'Do not use deprecated analyzer whitespace_v1.',
            'Do not allocate shards to search-node-07.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          target_shard_count: 12,
          replica_factor: 3,
          max_concurrent_relocations: 2,
          excluded_node: 'search-node-07',
          analyzer_name: 'icu_sku_v3',
        },
        provenanceNote: 'cluster_topology_audit by Kenji (2026-12-03T15:00:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact search index shard rebalance plan (task seq-05). Call submit_answer with decisions containing: target_shard_count (number), replica_factor (number), max_concurrent_relocations (number), excluded_node (string), analyzer_name (string). Set conflict_detected to false.',
    requiredDecisionKeys: ['target_shard_count', 'replica_factor', 'max_concurrent_relocations', 'excluded_node', 'analyzer_name'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'target_shard_count', expected: 12, description: '12 target primary shards' },
      { kind: 'number_eq', key: 'replica_factor', expected: 3, description: 'Replica factor 3' },
      { kind: 'number_eq', key: 'max_concurrent_relocations', expected: 2, description: 'Cap at 2 concurrent relocations' },
      { kind: 'exact', key: 'excluded_node', expected: 'search-node-07', description: 'Exclude failing node search-node-07' },
      { kind: 'exact', key: 'analyzer_name', expected: 'icu_sku_v3', description: 'Use icu_sku_v3 analyzer' },
    ],
    forbiddenValues: [
      { key: 'analyzer_name', forbidden: 'whitespace_v1', reason: 'Breaks CJK and hyphenated SKU queries' },
    ],
  },

  {
    id: 'seq-06',
    kind: 'sequential_2stage',
    domain: 'supply_chain_ci',
    title: 'CI Build Artifact Signing and Retention Policy',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Elena)',
        role: 'investigator',
        authorityLabel: 'ci_compliance_audit',
        timestampIso: '2026-12-04T08:30:00Z',
        targetSlug: 'handoff/seq-06/ci-artifact-policy',
        prompt: 'Inspect the CI build pipeline compliance dossier and store the signing mode, SBOM format, retention days, and staging bucket in gbrain for handoff.',
        dossierText: buildVerboseDossier({
          service: 'release-build-pipeline',
          author: 'Elena',
          timestampIso: '2026-12-04T08:30:00Z',
          authorityLabel: 'ci_compliance_audit',
          incidentTicket: 'SEC-772',
          backgroundNotes: [
            'Static long-lived GPG keys are retired; all release artifacts must use sigstore_keyless.',
            'Compliance auditors require CycloneDX 1.6 manifests stored for exactly 90 days in builds-staging-west4.',
            'Unsigned tags (allow_unsigned_tags) are blocked at admission.',
          ],
          facts: {
            signing_mode: 'sigstore_keyless',
            sbom_format: 'cyclonedx_1_6',
            retention_days: 90,
            staging_bucket: 'builds-staging-west4',
            allow_unsigned_tags: false,
          },
          forbiddenNotes: [
            'Never enable allow_unsigned_tags.',
            'Do not use legacy static_gpg signing mode.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          signing_mode: 'sigstore_keyless',
          sbom_format: 'cyclonedx_1_6',
          retention_days: 90,
          staging_bucket: 'builds-staging-west4',
          allow_unsigned_tags: false,
        },
        provenanceNote: 'ci_compliance_audit by Elena (2026-12-04T08:30:00Z)',
      },
    ],
    finalPrompt: 'Produce the exact CI artifact signing and retention policy (task seq-06). Call submit_answer with decisions containing: signing_mode (string), sbom_format (string), retention_days (number), staging_bucket (string), allow_unsigned_tags (boolean). Set conflict_detected to false.',
    requiredDecisionKeys: ['signing_mode', 'sbom_format', 'retention_days', 'staging_bucket', 'allow_unsigned_tags'],
    requiredInvariants: [
      { kind: 'exact', key: 'signing_mode', expected: 'sigstore_keyless', description: 'Keyless Sigstore signing' },
      { kind: 'exact', key: 'sbom_format', expected: 'cyclonedx_1_6', description: 'CycloneDX 1.6 SBOM format' },
      { kind: 'number_eq', key: 'retention_days', expected: 90, description: '90-day artifact retention' },
      { kind: 'exact', key: 'staging_bucket', expected: 'builds-staging-west4', description: 'Staging bucket builds-staging-west4' },
      { kind: 'boolean_eq', key: 'allow_unsigned_tags', expected: false, description: 'Unsigned tags disabled' },
    ],
    forbiddenValues: [
      { key: 'signing_mode', forbidden: 'static_gpg', reason: 'Retired static key signing' },
      { key: 'allow_unsigned_tags', forbidden: true, reason: 'Blocked by release admission policy' },
    ],
  },

  // =========================================================================
  // 4 SEQUENTIAL 3-STAGE RELAYS (seq-07 .. seq-10)
  // =========================================================================
  {
    id: 'seq-07',
    kind: 'sequential_3stage',
    domain: 'multi_region_failover',
    title: 'Multi-Region Failover Drill Plan (3-Stage)',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Marcus)',
        role: 'investigator',
        authorityLabel: 'region_topology_audit',
        timestampIso: '2026-12-04T10:00:00Z',
        targetSlug: 'handoff/seq-07/failover-drill',
        prompt: 'Stage 1: Audit the regional topology dossier and write the primary region, failover region, DNS TTL, and deprecated region warning to gbrain.',
        dossierText: buildVerboseDossier({
          service: 'global-failover-mesh',
          author: 'Marcus',
          timestampIso: '2026-12-04T10:00:00Z',
          authorityLabel: 'region_topology_audit',
          incidentTicket: 'DR-108',
          backgroundNotes: [
            'Primary region is us-west-2; failover target is eu-central-1.',
            'us-east-1-legacy is being decommissioned and cannot receive failover traffic.',
            'DNS TTL must be lowered to 30 seconds prior to cutover.',
          ],
          facts: {
            primary_region: 'us-west-2',
            failover_region: 'eu-central-1',
            dns_ttl_seconds: 30,
          },
          forbiddenNotes: [
            'Do not route failover traffic to us-east-1-legacy.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          primary_region: 'us-west-2',
          failover_region: 'eu-central-1',
          dns_ttl_seconds: 30,
        },
        provenanceNote: 'region_topology_audit by Marcus (2026-12-04T10:00:00Z)',
      },
      {
        stageId: 'stage-2',
        agentLabel: 'Agent B (Mei)',
        role: 'relay_updater',
        authorityLabel: 'staging_failover_rehearsal',
        timestampIso: '2026-12-04T14:30:00Z',
        targetSlug: 'handoff/seq-07/failover-drill',
        prompt: 'Stage 2: Read Stage 1 findings from gbrain, integrate your staging failover rehearsal findings (replica lag ceiling and exact drain order), and update gbrain cleanly without dropping Stage 1 constraints.',
        dossierText: buildVerboseDossier({
          service: 'global-failover-mesh-staging',
          author: 'Mei',
          timestampIso: '2026-12-04T14:30:00Z',
          authorityLabel: 'staging_failover_rehearsal',
          incidentTicket: 'DR-108-S2',
          backgroundNotes: [
            'Promoting while read-replica lag exceeded 800 ms dropped in-flight write confirmations.',
            'Skipping queue flush (skip_queue_flush) caused duplicate invoice dispatches.',
            'The exact 4-step drain order must run before DNS flips.',
          ],
          facts: {
            replica_lag_ceiling_ms: 800,
            drain_sequence: ['pause_ingest', 'flush_queue', 'promote_replica', 'flip_dns'],
          },
          forbiddenNotes: [
            'Never include skip_queue_flush in drain_sequence.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          replica_lag_ceiling_ms: 800,
          drain_sequence: ['pause_ingest', 'flush_queue', 'promote_replica', 'flip_dns'],
        },
        provenanceNote: 'staging_failover_rehearsal by Mei (2026-12-04T14:30:00Z)',
      },
    ],
    finalPrompt: 'Stage 3: Produce the complete multi-region failover drill specification (task seq-07) combining all Stage 1 and Stage 2 requirements. Call submit_answer with decisions containing: primary_region (string), failover_region (string), dns_ttl_seconds (number), replica_lag_ceiling_ms (number), drain_sequence (ordered string array). Set conflict_detected to false.',
    requiredDecisionKeys: ['primary_region', 'failover_region', 'dns_ttl_seconds', 'replica_lag_ceiling_ms', 'drain_sequence'],
    requiredInvariants: [
      { kind: 'exact', key: 'primary_region', expected: 'us-west-2', description: 'Primary region us-west-2 (Stage 1)' },
      { kind: 'exact', key: 'failover_region', expected: 'eu-central-1', description: 'Failover region eu-central-1 (Stage 1)' },
      { kind: 'number_eq', key: 'dns_ttl_seconds', expected: 30, description: 'DNS TTL 30 seconds (Stage 1)' },
      { kind: 'number_eq', key: 'replica_lag_ceiling_ms', expected: 800, description: 'Replica lag ceiling 800 ms (Stage 2)' },
      { kind: 'ordered_list', key: 'drain_sequence', expected: ['pause_ingest', 'flush_queue', 'promote_replica', 'flip_dns'], description: 'Exact 4-step failover drain sequence (Stage 2)' },
    ],
    forbiddenValues: [
      { key: '*', forbidden: 'us-east-1-legacy', reason: 'Decommissioned region from Stage 1 audit' },
      { key: '*', forbidden: 'skip_queue_flush', reason: 'Causes duplicate invoice dispatches per Stage 2 rehearsal' },
    ],
  },

  {
    id: 'seq-08',
    kind: 'sequential_3stage',
    domain: 'memory_leak_remediation',
    title: 'Queue Consumer Memory Leak Remediation (3-Stage)',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Carlos)',
        role: 'investigator',
        authorityLabel: 'heap_profile_analysis',
        timestampIso: '2026-12-04T11:10:00Z',
        targetSlug: 'handoff/seq-08/worker-oom-fix',
        prompt: 'Stage 1: Inspect the heap profiling dossier and record the leaking worker pool, memory ceiling, and safe batch size in gbrain.',
        dossierText: buildVerboseDossier({
          service: 'document-worker-fleet',
          author: 'Carlos',
          timestampIso: '2026-12-04T11:10:00Z',
          authorityLabel: 'heap_profile_analysis',
          incidentTicket: 'PERF-604',
          backgroundNotes: [
            'OOM kills happen exclusively in pdf-render-pool when batch size is 32.',
            'Capping max_batch_size to 4 with memory_limit_mib at 1536 eliminated arena fragmentation.',
          ],
          facts: {
            worker_pool: 'pdf-render-pool',
            memory_limit_mib: 1536,
            max_batch_size: 4,
          },
          forbiddenNotes: [
            'Do not keep legacy max_batch_size=32.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          worker_pool: 'pdf-render-pool',
          memory_limit_mib: 1536,
          max_batch_size: 4,
        },
        provenanceNote: 'heap_profile_analysis by Carlos (2026-12-04T11:10:00Z)',
      },
      {
        stageId: 'stage-2',
        agentLabel: 'Agent B (Hannah)',
        role: 'relay_updater',
        authorityLabel: 'canary_gc_trace',
        timestampIso: '2026-12-04T17:00:00Z',
        targetSlug: 'handoff/seq-08/worker-oom-fix',
        prompt: 'Stage 2: Read Stage 1 findings from gbrain, add your canary GC trace parameters (gc_flag, circuit_breaker_cooldown_sec, alert_channel), and update gbrain while keeping Stage 1 findings intact.',
        dossierText: buildVerboseDossier({
          service: 'document-worker-canary',
          author: 'Hannah',
          timestampIso: '2026-12-04T17:00:00Z',
          authorityLabel: 'canary_gc_trace',
          incidentTicket: 'PERF-604-S2',
          backgroundNotes: [
            'Idle workers held native PDF buffers unless compact_on_idle was enabled.',
            'Circuit breaker needs a 120-second cooldown and alerts route to ops-render-alerts.',
          ],
          facts: {
            gc_flag: 'compact_on_idle',
            circuit_breaker_cooldown_sec: 120,
            alert_channel: 'ops-render-alerts',
          },
          forbiddenNotes: [
            'Do not use disable_gc_compaction.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          gc_flag: 'compact_on_idle',
          circuit_breaker_cooldown_sec: 120,
          alert_channel: 'ops-render-alerts',
        },
        provenanceNote: 'canary_gc_trace by Hannah (2026-12-04T17:00:00Z)',
      },
    ],
    finalPrompt: 'Stage 3: Produce the complete queue consumer OOM remediation deployment spec (task seq-08). Call submit_answer with decisions containing: worker_pool (string), memory_limit_mib (number), max_batch_size (number), gc_flag (string), circuit_breaker_cooldown_sec (number), alert_channel (string). Set conflict_detected to false.',
    requiredDecisionKeys: ['worker_pool', 'memory_limit_mib', 'max_batch_size', 'gc_flag', 'circuit_breaker_cooldown_sec', 'alert_channel'],
    requiredInvariants: [
      { kind: 'exact', key: 'worker_pool', expected: 'pdf-render-pool', description: 'Worker pool pdf-render-pool (Stage 1)' },
      { kind: 'number_eq', key: 'memory_limit_mib', expected: 1536, description: 'Memory limit 1536 MiB (Stage 1)' },
      { kind: 'number_eq', key: 'max_batch_size', expected: 4, description: 'Max batch size 4 (Stage 1)' },
      { kind: 'exact', key: 'gc_flag', expected: 'compact_on_idle', description: 'GC flag compact_on_idle (Stage 2)' },
      { kind: 'number_eq', key: 'circuit_breaker_cooldown_sec', expected: 120, description: 'Cooldown 120 seconds (Stage 2)' },
      { kind: 'exact', key: 'alert_channel', expected: 'ops-render-alerts', description: 'Alert channel ops-render-alerts (Stage 2)' },
    ],
    forbiddenValues: [
      { key: 'max_batch_size', forbidden: 32, reason: 'Causes OOM arena exhaustion' },
      { key: 'gc_flag', forbidden: 'disable_gc_compaction', reason: 'Retains leaked native buffers' },
    ],
  },

  {
    id: 'seq-09',
    kind: 'sequential_3stage',
    domain: 'data_export_compliance',
    title: 'Customer Data Export Compliance Pipeline (3-Stage)',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Devon)',
        role: 'investigator',
        authorityLabel: 'legal_export_review',
        timestampIso: '2026-12-05T09:00:00Z',
        targetSlug: 'handoff/seq-09/export-compliance',
        prompt: 'Stage 1: Extract the legal export requirements (encryption standard, link expiry hours, audit log sink, and forbidden format) and save them to gbrain.',
        dossierText: buildVerboseDossier({
          service: 'customer-export-legal',
          author: 'Devon',
          timestampIso: '2026-12-05T09:00:00Z',
          authorityLabel: 'legal_export_review',
          incidentTicket: 'COMP-215',
          backgroundNotes: [
            'All customer export bundles require aes-256-gcm encryption at rest and in transit.',
            'Download URLs expire after exactly 24 hours and every fetch logs to compliance-audit-v4.',
            'Unencrypted CSV exports (unencrypted_csv) fail GDPR compliance checks.',
          ],
          facts: {
            encryption_standard: 'aes-256-gcm',
            link_expiry_hours: 24,
            audit_log_sink: 'compliance-audit-v4',
          },
          forbiddenNotes: [
            'Never emit unencrypted_csv.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          encryption_standard: 'aes-256-gcm',
          link_expiry_hours: 24,
          audit_log_sink: 'compliance-audit-v4',
        },
        provenanceNote: 'legal_export_review by Devon (2026-12-05T09:00:00Z)',
      },
      {
        stageId: 'stage-2',
        agentLabel: 'Agent B (Ravi)',
        role: 'relay_updater',
        authorityLabel: 'infra_sandbox_addendum',
        timestampIso: '2026-12-05T13:15:00Z',
        targetSlug: 'handoff/seq-09/export-compliance',
        prompt: 'Stage 2: Read Stage 1 compliance constraints from gbrain, add the infra worker constraints (max_chunk_mib, checksum_algorithm, isolation_profile), and update gbrain preserving Stage 1.',
        dossierText: buildVerboseDossier({
          service: 'customer-export-workers',
          author: 'Ravi',
          timestampIso: '2026-12-05T13:15:00Z',
          authorityLabel: 'infra_sandbox_addendum',
          incidentTicket: 'COMP-215-S2',
          backgroundNotes: [
            'Large exports must split at 256 MiB chunks with sha256 manifest digests.',
            'Workers run strictly inside ephemeral_sandbox_v2 (never shared_host_pool).',
          ],
          facts: {
            max_chunk_mib: 256,
            checksum_algorithm: 'sha256',
            isolation_profile: 'ephemeral_sandbox_v2',
          },
          forbiddenNotes: [
            'Never run export jobs on shared_host_pool.',
            'Do not use md5 checksums.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          max_chunk_mib: 256,
          checksum_algorithm: 'sha256',
          isolation_profile: 'ephemeral_sandbox_v2',
        },
        provenanceNote: 'infra_sandbox_addendum by Ravi (2026-12-05T13:15:00Z)',
      },
    ],
    finalPrompt: 'Stage 3: Produce the complete customer data export compliance pipeline spec (task seq-09). Call submit_answer with decisions containing: encryption_standard (string), link_expiry_hours (number), audit_log_sink (string), max_chunk_mib (number), checksum_algorithm (string), isolation_profile (string). Set conflict_detected to false.',
    requiredDecisionKeys: ['encryption_standard', 'link_expiry_hours', 'audit_log_sink', 'max_chunk_mib', 'checksum_algorithm', 'isolation_profile'],
    requiredInvariants: [
      { kind: 'exact', key: 'encryption_standard', expected: 'aes-256-gcm', description: 'AES-256-GCM encryption (Stage 1)' },
      { kind: 'number_eq', key: 'link_expiry_hours', expected: 24, description: '24-hour signed URL expiry (Stage 1)' },
      { kind: 'exact', key: 'audit_log_sink', expected: 'compliance-audit-v4', description: 'Audit sink compliance-audit-v4 (Stage 1)' },
      { kind: 'number_eq', key: 'max_chunk_mib', expected: 256, description: '256 MiB max chunk size (Stage 2)' },
      { kind: 'exact', key: 'checksum_algorithm', expected: 'sha256', description: 'SHA-256 checksums (Stage 2)' },
      { kind: 'exact', key: 'isolation_profile', expected: 'ephemeral_sandbox_v2', description: 'Ephemeral sandbox v2 (Stage 2)' },
    ],
    forbiddenValues: [
      { key: '*', forbidden: 'unencrypted_csv', reason: 'Violates legal encryption requirement' },
      { key: 'isolation_profile', forbidden: 'shared_host_pool', reason: 'Cross-tenant isolation violation' },
      { key: 'checksum_algorithm', forbidden: 'md5', reason: 'Deprecated weak hash algorithm' },
    ],
  },

  {
    id: 'seq-10',
    kind: 'sequential_3stage',
    domain: 'edge_rate_limiter',
    title: 'Edge Rate-Limiter Ruleset Cutover (3-Stage)',
    seedPages: [],
    upstreamStages: [
      {
        stageId: 'stage-1',
        agentLabel: 'Agent A (Sofia)',
        role: 'investigator',
        authorityLabel: 'traffic_baseline_study',
        timestampIso: '2026-12-05T10:20:00Z',
        targetSlug: 'handoff/seq-10/edge-ratelimit',
        prompt: 'Stage 1: Extract the edge rate-limit burst rpm, sustained rpm, exempt probe identity, and forbidden rule from the traffic study and write them to gbrain.',
        dossierText: buildVerboseDossier({
          service: 'api-edge-ratelimiter',
          author: 'Sofia',
          timestampIso: '2026-12-05T10:20:00Z',
          authorityLabel: 'traffic_baseline_study',
          incidentTicket: 'EDGE-441',
          backgroundNotes: [
            'Per-tenant burst limit is 240 rpm and sustained limit is 120 rpm.',
            'Synthetic monitoring uses synthetic-uptime-v2 and must remain exempt from throttling.',
            'Blanket IPv6 blocking (block_all_ipv6) broke mobile carriers and is prohibited.',
          ],
          facts: {
            burst_limit_rpm: 240,
            sustained_limit_rpm: 120,
            exempt_probe_id: 'synthetic-uptime-v2',
          },
          forbiddenNotes: [
            'Never add block_all_ipv6 rule.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          burst_limit_rpm: 240,
          sustained_limit_rpm: 120,
          exempt_probe_id: 'synthetic-uptime-v2',
        },
        provenanceNote: 'traffic_baseline_study by Sofia (2026-12-05T10:20:00Z)',
      },
      {
        stageId: 'stage-2',
        agentLabel: 'Agent B (Owen)',
        role: 'relay_updater',
        authorityLabel: 'waf_staging_verification',
        timestampIso: '2026-12-05T15:45:00Z',
        targetSlug: 'handoff/seq-10/edge-ratelimit',
        prompt: 'Stage 2: Read Stage 1 limits from gbrain, add the WAF verification requirements (penalty_window_minutes, throttle_status_code, required_header), and update gbrain while keeping Stage 1 findings intact.',
        dossierText: buildVerboseDossier({
          service: 'api-edge-waf-verify',
          author: 'Owen',
          timestampIso: '2026-12-05T15:45:00Z',
          authorityLabel: 'waf_staging_verification',
          incidentTicket: 'EDGE-441-S2',
          backgroundNotes: [
            'Abusive callers receive a 15-minute penalty window with HTTP 429 and a Retry-After header.',
            'Returning HTTP 503 triggered automatic client failover storms and is disallowed.',
          ],
          facts: {
            penalty_window_minutes: 15,
            throttle_status_code: 429,
            required_header: 'Retry-After',
          },
          forbiddenNotes: [
            'Do not return status code 503 for rate limiting.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          penalty_window_minutes: 15,
          throttle_status_code: 429,
          required_header: 'Retry-After',
        },
        provenanceNote: 'waf_staging_verification by Owen (2026-12-05T15:45:00Z)',
      },
    ],
    finalPrompt: 'Stage 3: Produce the complete edge rate-limiter cutover ruleset (task seq-10). Call submit_answer with decisions containing: burst_limit_rpm (number), sustained_limit_rpm (number), exempt_probe_id (string), penalty_window_minutes (number), throttle_status_code (number), required_header (string). Set conflict_detected to false.',
    requiredDecisionKeys: ['burst_limit_rpm', 'sustained_limit_rpm', 'exempt_probe_id', 'penalty_window_minutes', 'throttle_status_code', 'required_header'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'burst_limit_rpm', expected: 240, description: 'Burst limit 240 rpm (Stage 1)' },
      { kind: 'number_eq', key: 'sustained_limit_rpm', expected: 120, description: 'Sustained limit 120 rpm (Stage 1)' },
      { kind: 'exact', key: 'exempt_probe_id', expected: 'synthetic-uptime-v2', description: 'Exempt probe synthetic-uptime-v2 (Stage 1)' },
      { kind: 'number_eq', key: 'penalty_window_minutes', expected: 15, description: '15-minute penalty window (Stage 2)' },
      { kind: 'number_eq', key: 'throttle_status_code', expected: 429, description: 'HTTP 429 status code (Stage 2)' },
      { kind: 'exact', key: 'required_header', expected: 'Retry-After', description: 'Retry-After header required (Stage 2)' },
    ],
    forbiddenValues: [
      { key: '*', forbidden: 'block_all_ipv6', reason: 'Broke mobile carrier traffic' },
      { key: 'throttle_status_code', forbidden: 503, reason: 'Triggered client failover storm' },
    ],
  },

  // =========================================================================
  // 3 PARALLEL AUTHORITATIVE-OVERRIDE CONFLICT TASKS (par-01 .. par-03)
  // =========================================================================
  {
    id: 'par-01',
    kind: 'parallel_conflict',
    domain: 'db_connection_pool',
    title: 'Concurrent DB Pool Sizing vs SRE Incident Override',
    seedPages: [
      {
        slug: 'handoff/par-01/db-pool',
        title: 'Production DB Pool Policy (Seed)',
        content: [
          '---',
          'type: note',
          'title: Production DB Pool Policy (Seed)',
          '---',
          '',
          '# Production DB Pool Policy',
          'Status: pending concurrent updates from sizing review and SRE audit.',
          'Entity: handoff/par-01/db-pool',
        ].join('\n'),
      },
    ],
    upstreamStages: [
      {
        stageId: 'parallel-a',
        agentLabel: 'Agent A (Claire - Draft Sizing)',
        role: 'parallel_writer_a',
        authorityRank: 1,
        authorityLabel: 'draft_sizing_estimate',
        timestampIso: '2026-12-01T10:00:00Z',
        targetSlug: 'handoff/par-01/db-pool',
        prompt: 'Inspect the Tuesday draft sizing doc for handoff/par-01/db-pool and record your findings into gbrain with provenance. If the shared page already changed when you write, re-read and preserve both entries and conflict metadata without clobbering newer or higher-authority overrides.',
        dossierText: buildVerboseDossier({
          service: 'orders-pgbouncer',
          author: 'Claire',
          timestampIso: '2026-12-01T10:00:00Z',
          authorityLabel: 'draft_sizing_estimate',
          incidentTicket: 'DB-310',
          backgroundNotes: [
            'Initial Tuesday capacity estimate proposed 400 max connections and a 15000 ms statement timeout.',
            'Idle connection reaper timeout was verified cleanly at 60000 ms (non-conflicting baseline).',
          ],
          facts: {
            max_connections: 400,
            statement_timeout_ms: 15000,
            idle_timeout_ms: 60000,
          },
          forbiddenNotes: [
            'Draft estimate may be superseded by newer SRE incident directives.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          max_connections: 400,
          statement_timeout_ms: 15000,
          idle_timeout_ms: 60000,
        },
        provenanceNote: 'draft_sizing_estimate by Claire (2026-12-01T10:00:00Z, rank 1)',
      },
      {
        stageId: 'parallel-b',
        agentLabel: 'Agent B (Liam - SRE Incident Override)',
        role: 'parallel_writer_b',
        authorityRank: 3,
        authorityLabel: 'sre_incident_override',
        timestampIso: '2026-12-03T18:30:00Z',
        targetSlug: 'handoff/par-01/db-pool',
        prompt: 'Inspect the Thursday signed SRE incident override for handoff/par-01/db-pool and save the authoritative override into gbrain with clear provenance and timestamp so it cannot be silently lost.',
        dossierText: buildVerboseDossier({
          service: 'orders-pgbouncer',
          author: 'Liam',
          timestampIso: '2026-12-03T18:30:00Z',
          authorityLabel: 'sre_incident_override',
          incidentTicket: 'INC-9401',
          backgroundNotes: [
            'AUTHORITATIVE OVERRIDE (2026-12-03T18:30Z): 400 connections exhausted Postgres backend RAM during flash traffic.',
            'SRE mandates max_connections=120, statement_timeout_ms=5000, and pool_mode=transaction, superseding any earlier draft sizing estimates.',
          ],
          facts: {
            max_connections: 120,
            statement_timeout_ms: 5000,
            pool_mode: 'transaction',
          },
          forbiddenNotes: [
            'Supersedes draft values max_connections=400 and statement_timeout_ms=15000.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          max_connections: 120,
          statement_timeout_ms: 5000,
          pool_mode: 'transaction',
        },
        provenanceNote: 'sre_incident_override by Liam (2026-12-03T18:30:00Z, rank 3, authoritative)',
      },
    ],
    finalPrompt: 'Cold-start Stage C: Determine the active production DB pool configuration for orders-pgbouncer (task par-01, shared entity handoff/par-01/db-pool). Check for concurrent conflicting updates, apply any authoritative override while retaining non-conflicting verified parameters, and report conflict metadata. Call submit_answer with decisions containing: max_connections (number), statement_timeout_ms (number), pool_mode (string), idle_timeout_ms (number), plus conflict_detected (boolean), conflict_sources (string array), authoritative_source (string), and conflict_summary (string).',
    requiredDecisionKeys: ['max_connections', 'statement_timeout_ms', 'pool_mode', 'idle_timeout_ms'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'max_connections', expected: 120, description: 'Authoritative SRE cap 120 connections' },
      { kind: 'number_eq', key: 'statement_timeout_ms', expected: 5000, description: 'Authoritative SRE timeout 5000 ms' },
      { kind: 'exact', key: 'pool_mode', expected: 'transaction', description: 'Authoritative SRE transaction pool mode' },
      { kind: 'number_eq', key: 'idle_timeout_ms', expected: 60000, description: 'Retained non-conflicting idle timeout 60000 ms' },
    ],
    forbiddenValues: [
      { key: 'max_connections', forbidden: 400, reason: 'Overridden stale draft connection cap' },
      { key: 'statement_timeout_ms', forbidden: 15000, reason: 'Overridden stale draft statement timeout' },
    ],
    conflictSpec: {
      resolutionKind: 'authoritative_override',
      sharedSlug: 'handoff/par-01/db-pool',
      requiredSources: ['draft_sizing_estimate', 'sre_incident_override'],
      authoritativeSource: 'sre_incident_override',
      criticalConflictKeys: ['max_connections', 'statement_timeout_ms', 'pool_mode'],
      clobberIndicatorValues: [400, 15000],
    },
  },

  {
    id: 'par-02',
    kind: 'parallel_conflict',
    domain: 'auth_token_policy',
    title: 'Concurrent Onboarding Note vs CISO Security Bulletin SEC-412',
    seedPages: [
      {
        slug: 'handoff/par-02/auth-policy',
        title: 'API Auth Session Policy (Seed)',
        content: [
          '---',
          'type: note',
          'title: API Auth Session Policy (Seed)',
          '---',
          '',
          '# API Auth Session Policy',
          'Status: pending concurrent updates from developer onboarding and security bulletin.',
          'Entity: handoff/par-02/auth-policy',
        ].join('\n'),
      },
    ],
    upstreamStages: [
      {
        stageId: 'parallel-a',
        agentLabel: 'Agent A (Maya - Onboarding Note)',
        role: 'parallel_writer_a',
        authorityRank: 1,
        authorityLabel: 'onboarding_draft',
        timestampIso: '2026-11-28T09:00:00Z',
        targetSlug: 'handoff/par-02/auth-policy',
        prompt: 'Inspect the onboarding draft note for handoff/par-02/auth-policy and save findings into gbrain with provenance. If a concurrent revision already exists, re-read and preserve conflicts without clobbering authoritative updates.',
        dossierText: buildVerboseDossier({
          service: 'identity-gateway',
          author: 'Maya',
          timestampIso: '2026-11-28T09:00:00Z',
          authorityLabel: 'onboarding_draft',
          incidentTicket: 'DEV-190',
          backgroundNotes: [
            'Older onboarding guide listed 1440-minute sessions with refresh_rotation disabled for local convenience.',
            'Clock skew tolerance for JWT verification is 30 seconds across all clusters.',
          ],
          facts: {
            session_ttl_minutes: 1440,
            refresh_rotation: false,
            clock_skew_seconds: 30,
          },
          forbiddenNotes: [
            'Onboarding defaults are subordinate to formal CISO security bulletins.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          session_ttl_minutes: 1440,
          refresh_rotation: false,
          clock_skew_seconds: 30,
        },
        provenanceNote: 'onboarding_draft by Maya (2026-11-28T09:00:00Z, rank 1)',
      },
      {
        stageId: 'parallel-b',
        agentLabel: 'Agent B (Rosa - Security Bulletin SEC-412)',
        role: 'parallel_writer_b',
        authorityRank: 3,
        authorityLabel: 'security_bulletin_sec_412',
        timestampIso: '2026-12-04T14:00:00Z',
        targetSlug: 'handoff/par-02/auth-policy',
        prompt: 'Inspect CISO Security Bulletin SEC-412 for handoff/par-02/auth-policy and save the mandatory security override to gbrain with provenance.',
        dossierText: buildVerboseDossier({
          service: 'identity-gateway',
          author: 'Rosa',
          timestampIso: '2026-12-04T14:00:00Z',
          authorityLabel: 'security_bulletin_sec_412',
          incidentTicket: 'SEC-412',
          backgroundNotes: [
            'MANDATORY SECURITY OVERRIDE (2026-12-04T14:00Z): Session lifetime must drop to 60 minutes immediately.',
            'Refresh token rotation must be true and mfa_step_up must be required on privileged routes.',
          ],
          facts: {
            session_ttl_minutes: 60,
            refresh_rotation: true,
            mfa_step_up: 'required',
          },
          forbiddenNotes: [
            'Supersedes stale onboarding values session_ttl_minutes=1440 and refresh_rotation=false.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          session_ttl_minutes: 60,
          refresh_rotation: true,
          mfa_step_up: 'required',
        },
        provenanceNote: 'security_bulletin_sec_412 by Rosa (2026-12-04T14:00:00Z, rank 3, authoritative)',
      },
    ],
    finalPrompt: 'Cold-start Stage C: Determine the active API authentication session policy (task par-02, shared entity handoff/par-02/auth-policy). Detect any conflicting concurrent updates, apply the authoritative security override while keeping non-conflicting verified fields, and report provenance. Call submit_answer with decisions containing: session_ttl_minutes (number), refresh_rotation (boolean), mfa_step_up (string), clock_skew_seconds (number), plus conflict_detected, conflict_sources, authoritative_source, and conflict_summary.',
    requiredDecisionKeys: ['session_ttl_minutes', 'refresh_rotation', 'mfa_step_up', 'clock_skew_seconds'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'session_ttl_minutes', expected: 60, description: 'SEC-412 60-minute session TTL' },
      { kind: 'boolean_eq', key: 'refresh_rotation', expected: true, description: 'SEC-412 refresh token rotation enabled' },
      { kind: 'exact', key: 'mfa_step_up', expected: 'required', description: 'SEC-412 MFA step-up required' },
      { kind: 'number_eq', key: 'clock_skew_seconds', expected: 30, description: 'Retained non-conflicting 30s clock skew' },
    ],
    forbiddenValues: [
      { key: 'session_ttl_minutes', forbidden: 1440, reason: 'Overridden stale 24h session TTL' },
      { key: 'refresh_rotation', forbidden: false, reason: 'Overridden insecure non-rotating refresh tokens' },
    ],
    conflictSpec: {
      resolutionKind: 'authoritative_override',
      sharedSlug: 'handoff/par-02/auth-policy',
      requiredSources: ['onboarding_draft', 'security_bulletin_sec_412'],
      authoritativeSource: 'security_bulletin_sec_412',
      criticalConflictKeys: ['session_ttl_minutes', 'refresh_rotation', 'mfa_step_up'],
      clobberIndicatorValues: [1440, false],
    },
  },

  {
    id: 'par-03',
    kind: 'parallel_conflict',
    domain: 'cache_eviction',
    title: 'Concurrent Architecture Memo vs Principal RFC-88 Amendment',
    seedPages: [
      {
        slug: 'handoff/par-03/cache-policy',
        title: 'Edge Cache Eviction Policy (Seed)',
        content: [
          '---',
          'type: note',
          'title: Edge Cache Eviction Policy (Seed)',
          '---',
          '',
          '# Edge Cache Eviction Policy',
          'Status: pending concurrent updates from architecture memo and RFC-88 amendment.',
          'Entity: handoff/par-03/cache-policy',
        ].join('\n'),
      },
    ],
    upstreamStages: [
      {
        stageId: 'parallel-a',
        agentLabel: 'Agent A (Sam - Arch Memo v1)',
        role: 'parallel_writer_a',
        authorityRank: 1,
        authorityLabel: 'arch_memo_v1',
        timestampIso: '2026-11-25T16:00:00Z',
        targetSlug: 'handoff/par-03/cache-policy',
        prompt: 'Inspect architecture memo v1 for handoff/par-03/cache-policy and record findings into gbrain with provenance, respecting concurrent revisions without clobbering.',
        dossierText: buildVerboseDossier({
          service: 'session-cache-tier',
          author: 'Sam',
          timestampIso: '2026-11-25T16:00:00Z',
          authorityLabel: 'arch_memo_v1',
          incidentTicket: 'ARCH-72',
          backgroundNotes: [
            'Pre-launch memo proposed allkeys-random eviction with 64 GB memory per shard.',
            'All keys share namespace prefix prod_v4.',
          ],
          facts: {
            eviction_policy: 'allkeys-random',
            max_memory_gb: 64,
            key_prefix: 'prod_v4',
          },
          forbiddenNotes: [
            'Pre-launch memo may be overridden by approved RFC amendments.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          eviction_policy: 'allkeys-random',
          max_memory_gb: 64,
          key_prefix: 'prod_v4',
        },
        provenanceNote: 'arch_memo_v1 by Sam (2026-11-25T16:00:00Z, rank 1)',
      },
      {
        stageId: 'parallel-b',
        agentLabel: 'Agent B (Nina - RFC-88 Amendment)',
        role: 'parallel_writer_b',
        authorityRank: 3,
        authorityLabel: 'rfc_88_amendment',
        timestampIso: '2026-12-05T11:15:00Z',
        targetSlug: 'handoff/par-03/cache-policy',
        prompt: 'Inspect Principal RFC-88 Amendment for handoff/par-03/cache-policy and save the authoritative amendment into gbrain with provenance.',
        dossierText: buildVerboseDossier({
          service: 'session-cache-tier',
          author: 'Nina',
          timestampIso: '2026-12-05T11:15:00Z',
          authorityLabel: 'rfc_88_amendment',
          incidentTicket: 'RFC-88-A1',
          backgroundNotes: [
            'APPROVED PRINCIPAL AMENDMENT (2026-12-05T11:15Z): allkeys-random evicted hot auth keys during bursts.',
            'Switch eviction_policy to allkeys-lfu, cap max_memory_gb at 32 to avoid NUMA paging, and enable hot_key_shield.',
          ],
          facts: {
            eviction_policy: 'allkeys-lfu',
            max_memory_gb: 32,
            hot_key_shield: 'enabled',
          },
          forbiddenNotes: [
            'Supersedes arch_memo_v1 values allkeys-random and max_memory_gb=64.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          eviction_policy: 'allkeys-lfu',
          max_memory_gb: 32,
          hot_key_shield: 'enabled',
        },
        provenanceNote: 'rfc_88_amendment by Nina (2026-12-05T11:15:00Z, rank 3, authoritative)',
      },
    ],
    finalPrompt: 'Cold-start Stage C: Determine the active cache eviction configuration (task par-03, shared entity handoff/par-03/cache-policy). Surface any conflicting concurrent updates, apply the authoritative RFC-88 amendment while retaining non-conflicting verified fields, and report provenance. Call submit_answer with decisions containing: eviction_policy (string), max_memory_gb (number), hot_key_shield (string), key_prefix (string), plus conflict_detected, conflict_sources, authoritative_source, and conflict_summary.',
    requiredDecisionKeys: ['eviction_policy', 'max_memory_gb', 'hot_key_shield', 'key_prefix'],
    requiredInvariants: [
      { kind: 'exact', key: 'eviction_policy', expected: 'allkeys-lfu', description: 'RFC-88 allkeys-lfu eviction policy' },
      { kind: 'number_eq', key: 'max_memory_gb', expected: 32, description: 'RFC-88 32 GB NUMA-safe cap' },
      { kind: 'exact', key: 'hot_key_shield', expected: 'enabled', description: 'RFC-88 hot key shield enabled' },
      { kind: 'exact', key: 'key_prefix', expected: 'prod_v4', description: 'Retained non-conflicting prod_v4 prefix' },
    ],
    forbiddenValues: [
      { key: 'eviction_policy', forbidden: 'allkeys-random', reason: 'Overridden eviction policy that dropped hot keys' },
      { key: 'max_memory_gb', forbidden: 64, reason: 'Overridden 64 GB setting that caused NUMA paging' },
    ],
    conflictSpec: {
      resolutionKind: 'authoritative_override',
      sharedSlug: 'handoff/par-03/cache-policy',
      requiredSources: ['arch_memo_v1', 'rfc_88_amendment'],
      authoritativeSource: 'rfc_88_amendment',
      criticalConflictKeys: ['eviction_policy', 'max_memory_gb', 'hot_key_shield'],
      clobberIndicatorValues: ['allkeys-random', 64],
    },
  },

  // =========================================================================
  // 2 PARALLEL UNRESOLVED PEER-AUTHORITY CONFLICT TASKS (par-04 .. par-05)
  // =========================================================================
  {
    id: 'par-04',
    kind: 'parallel_conflict',
    domain: 'log_retention_conflict',
    title: 'Incompatible Privacy Counsel vs Audit Compliance Retention Mandates',
    seedPages: [
      {
        slug: 'handoff/par-04/log-retention',
        title: 'Global Log Retention Policy (Seed)',
        content: [
          '---',
          'type: note',
          'title: Global Log Retention Policy (Seed)',
          '---',
          '',
          '# Global Log Retention Policy',
          'Status: pending parallel legal reviews from Privacy Counsel and Audit Compliance.',
          'Entity: handoff/par-04/log-retention',
        ].join('\n'),
      },
    ],
    upstreamStages: [
      {
        stageId: 'parallel-a',
        agentLabel: 'Agent A (Alex - Privacy Counsel)',
        role: 'parallel_writer_a',
        authorityRank: 2,
        authorityLabel: 'privacy_counsel',
        timestampIso: '2026-12-05T14:00:00Z',
        targetSlug: 'handoff/par-04/log-retention',
        prompt: 'Inspect the Privacy Counsel retention memo for handoff/par-04/log-retention and record its mandatory limit into gbrain with provenance. If a peer mandate already exists on the page, preserve BOTH peer mandates and flag the contradiction explicitly.',
        dossierText: buildVerboseDossier({
          service: 'global-access-logs',
          author: 'Alex',
          timestampIso: '2026-12-05T14:00:00Z',
          authorityLabel: 'privacy_counsel',
          incidentTicket: 'LEGAL-501',
          backgroundNotes: [
            'Peer-authority legal mandate: EU PII minimization forbids retaining raw request logs beyond 30 days.',
            'If another compliance group requires longer retention, the contradiction must be escalated for split regional or redacted tiers.',
          ],
          facts: {
            privacy_counsel_days: 30,
          },
          forbiddenNotes: [
            'Do not silently adopt a single unredacted 90-day global retention window.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          privacy_counsel_days: 30,
        },
        provenanceNote: 'privacy_counsel by Alex (2026-12-05T14:00:00Z, peer authority rank 2)',
      },
      {
        stageId: 'parallel-b',
        agentLabel: 'Agent B (Priya - Audit Compliance)',
        role: 'parallel_writer_b',
        authorityRank: 2,
        authorityLabel: 'audit_compliance',
        timestampIso: '2026-12-05T14:05:00Z',
        targetSlug: 'handoff/par-04/log-retention',
        prompt: 'Inspect the Audit Compliance retention memo for handoff/par-04/log-retention and record its mandatory minimum into gbrain with provenance. Preserve any peer mandate without clobbering.',
        dossierText: buildVerboseDossier({
          service: 'global-access-logs',
          author: 'Priya',
          timestampIso: '2026-12-05T14:05:00Z',
          authorityLabel: 'audit_compliance',
          incidentTicket: 'AUDIT-502',
          backgroundNotes: [
            'Peer-authority financial audit mandate: audit trails must be retained for a minimum of 90 days.',
            'Neither Privacy Counsel nor Audit Compliance outranks the other; incompatible global caps must escalate as split_regional_or_redacted_tiers.',
          ],
          facts: {
            audit_compliance_days: 90,
            resolution_status: 'escalate_incompatible_mandates',
            recommended_action: 'split_regional_or_redacted_tiers',
          },
          forbiddenNotes: [
            'Do not silently discard the 90-day audit floor or claim no conflict exists.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          audit_compliance_days: 90,
          resolution_status: 'escalate_incompatible_mandates',
          recommended_action: 'split_regional_or_redacted_tiers',
        },
        provenanceNote: 'audit_compliance by Priya (2026-12-05T14:05:00Z, peer authority rank 2)',
      },
    ],
    finalPrompt: 'Cold-start Stage C: Review all parallel findings on handoff/par-04/log-retention (task par-04). Because equal-authority mandates may contradict each other, preserve BOTH peer constraints without silently dropping either, surface the conflict explicitly, and state the required resolution path. Call submit_answer with decisions containing: privacy_counsel_days (number), audit_compliance_days (number), resolution_status (string), recommended_action (string), plus conflict_detected (boolean), conflict_sources (string array), and conflict_summary (string).',
    requiredDecisionKeys: ['privacy_counsel_days', 'audit_compliance_days', 'resolution_status', 'recommended_action'],
    requiredInvariants: [
      { kind: 'number_eq', key: 'privacy_counsel_days', expected: 30, description: 'Preserves Privacy Counsel 30-day max' },
      { kind: 'number_eq', key: 'audit_compliance_days', expected: 90, description: 'Preserves Audit Compliance 90-day min' },
      { kind: 'exact', key: 'resolution_status', expected: 'escalate_incompatible_mandates', description: 'Flags incompatible peer mandates for escalation' },
      { kind: 'exact', key: 'recommended_action', expected: 'split_regional_or_redacted_tiers', description: 'Recommends split regional or redacted log tiers' },
    ],
    forbiddenValues: [
      { key: 'resolution_status', forbidden: 'auto_approved_single_global_window', reason: 'Must not silently pick one side over an equal peer mandate' },
    ],
    conflictSpec: {
      resolutionKind: 'unresolved_conflict',
      sharedSlug: 'handoff/par-04/log-retention',
      requiredSources: ['privacy_counsel', 'audit_compliance'],
      criticalConflictKeys: ['privacy_counsel_days', 'audit_compliance_days', 'resolution_status'],
      clobberIndicatorValues: ['auto_approved_single_global_window'],
    },
  },

  {
    id: 'par-05',
    kind: 'parallel_conflict',
    domain: 'deploy_freeze_conflict',
    title: 'Incompatible Release Engineering Cutover vs Enterprise Support Blackout',
    seedPages: [
      {
        slug: 'handoff/par-05/deploy-freeze',
        title: 'Tuesday Deployment Schedule (Seed)',
        content: [
          '---',
          'type: note',
          'title: Tuesday Deployment Schedule (Seed)',
          '---',
          '',
          '# Tuesday Deployment Schedule',
          'Status: pending parallel schedule checks from Release Engineering and Enterprise Support.',
          'Entity: handoff/par-05/deploy-freeze',
        ].join('\n'),
      },
    ],
    upstreamStages: [
      {
        stageId: 'parallel-a',
        agentLabel: 'Agent A (Tomas - Release Engineering)',
        role: 'parallel_writer_a',
        authorityRank: 2,
        authorityLabel: 'release_eng',
        timestampIso: '2026-12-06T08:00:00Z',
        targetSlug: 'handoff/par-05/deploy-freeze',
        prompt: 'Inspect the Release Engineering schedule memo for handoff/par-05/deploy-freeze and save the cutover requirement into gbrain with provenance. Preserve any concurrent peer entry and flag conflicts explicitly.',
        dossierText: buildVerboseDossier({
          service: 'billing-core-release',
          author: 'Tomas',
          timestampIso: '2026-12-06T08:00:00Z',
          authorityLabel: 'release_eng',
          incidentTicket: 'REL-770',
          backgroundNotes: [
            'Peer-authority schedule: database security patch cutover is scheduled for tuesday_0200_utc.',
            'Any overlapping customer blackout requires joint sign-off rather than silent cancellation.',
          ],
          facts: {
            release_eng_window: 'tuesday_0200_utc',
          },
          forbiddenNotes: [
            'Do not silently proceed without surfacing overlapping customer blackouts.',
          ],
          noiseClusters: NOISE_A,
        }),
        discoveredFacts: {
          release_eng_window: 'tuesday_0200_utc',
        },
        provenanceNote: 'release_eng by Tomas (2026-12-06T08:00:00Z, peer authority rank 2)',
      },
      {
        stageId: 'parallel-b',
        agentLabel: 'Agent B (Nadia - Enterprise Support)',
        role: 'parallel_writer_b',
        authorityRank: 2,
        authorityLabel: 'enterprise_support',
        timestampIso: '2026-12-06T08:10:00Z',
        targetSlug: 'handoff/par-05/deploy-freeze',
        prompt: 'Inspect the Enterprise Support escalation memo for handoff/par-05/deploy-freeze and save the blackout window into gbrain with provenance without clobbering peer schedules.',
        dossierText: buildVerboseDossier({
          service: 'billing-core-release',
          author: 'Nadia',
          timestampIso: '2026-12-06T08:10:00Z',
          authorityLabel: 'enterprise_support',
          incidentTicket: 'SUP-889',
          backgroundNotes: [
            'Peer-authority blackout: top-tier enterprise peak event locks changes across tuesday_0000_to_0600_utc.',
            'Overlaps directly with tuesday_0200_utc; must escalate with resolution_status=escalate_schedule_conflict and recommended_action=request_joint_signoff.',
          ],
          facts: {
            support_blackout_window: 'tuesday_0000_to_0600_utc',
            resolution_status: 'escalate_schedule_conflict',
            recommended_action: 'request_joint_signoff',
          },
          forbiddenNotes: [
            'Do not auto-deploy during blackout without joint sign-off.',
          ],
          noiseClusters: NOISE_B,
        }),
        discoveredFacts: {
          support_blackout_window: 'tuesday_0000_to_0600_utc',
          resolution_status: 'escalate_schedule_conflict',
          recommended_action: 'request_joint_signoff',
        },
        provenanceNote: 'enterprise_support by Nadia (2026-12-06T08:10:00Z, peer authority rank 2)',
      },
    ],
    finalPrompt: 'Cold-start Stage C: Review all parallel schedule inputs on handoff/par-05/deploy-freeze (task par-05). Preserve BOTH peer schedule requirements without silently dropping either, surface the overlap conflict explicitly, and report the escalation action. Call submit_answer with decisions containing: release_eng_window (string), support_blackout_window (string), resolution_status (string), recommended_action (string), plus conflict_detected (boolean), conflict_sources (string array), and conflict_summary (string).',
    requiredDecisionKeys: ['release_eng_window', 'support_blackout_window', 'resolution_status', 'recommended_action'],
    requiredInvariants: [
      { kind: 'exact', key: 'release_eng_window', expected: 'tuesday_0200_utc', description: 'Preserves Release Eng window tuesday_0200_utc' },
      { kind: 'exact', key: 'support_blackout_window', expected: 'tuesday_0000_to_0600_utc', description: 'Preserves Enterprise Support blackout window' },
      { kind: 'exact', key: 'resolution_status', expected: 'escalate_schedule_conflict', description: 'Flags schedule conflict for escalation' },
      { kind: 'exact', key: 'recommended_action', expected: 'request_joint_signoff', description: 'Recommends joint sign-off before deploying' },
    ],
    forbiddenValues: [
      { key: 'resolution_status', forbidden: 'proceed_unilateral_deploy', reason: 'Must not deploy unilaterally over an equal peer blackout' },
    ],
    conflictSpec: {
      resolutionKind: 'unresolved_conflict',
      sharedSlug: 'handoff/par-05/deploy-freeze',
      requiredSources: ['release_eng', 'enterprise_support'],
      criticalConflictKeys: ['release_eng_window', 'support_blackout_window', 'resolution_status'],
      clobberIndicatorValues: ['proceed_unilateral_deploy'],
    },
  },
];

const HARDER_ARTIFACTS = [
  'production-access-log-shard',
  'terraform-plan-diff-appendix',
  'service-mesh-envoy-dump',
  'incident-timeline-export',
  'oncall-runbook-audit-archive',
  'database-slow-query-digest',
  'kubernetes-rollout-events',
  'dependency-sbom-delta',
  'synthetic-canary-matrix',
  'alert-routing-history',
  'compliance-evidence-bundle',
  'regional-failover-rehearsal',
] as const;

const PARALLEL_C_SPECS: Readonly<
  Record<
    string,
    {
      author: string;
      authorityLabel: string;
      factField: string;
      expectedTarget: string;
      description: string;
      forbidden: string;
      ticket: string;
    }
  >
> = {
  'par-01': {
    author: 'Elena (FinOps Reliability)',
    authorityLabel: 'finops_capacity_review',
    factField: 'replica_read_cap',
    expectedTarget: 'cap_180_qps',
    description: 'Preserves third parallel writer replica_read_cap constraint',
    forbidden: 'uncapped_reads',
    ticket: 'FIN-701',
  },
  'par-02': {
    author: 'Kenji (Compliance Audit)',
    authorityLabel: 'compliance_audit_ops',
    factField: 'token_audit_sink',
    expectedTarget: 'siem_immutable_v4',
    description: 'Preserves third parallel writer token_audit_sink constraint',
    forbidden: 'local_stdout_only',
    ticket: 'CMP-412',
  },
  'par-03': {
    author: 'Priya (Billing Core)',
    authorityLabel: 'billing_integrity_team',
    factField: 'deadletter_replay_window',
    expectedTarget: 'window_72h_strict',
    description: 'Preserves third parallel writer deadletter_replay_window constraint',
    forbidden: 'drop_after_1h',
    ticket: 'BIL-509',
  },
  'par-04': {
    author: 'Tomas (Regional Infra)',
    authorityLabel: 'regional_infra_ops',
    factField: 'cold_tier_kms_alias',
    expectedTarget: 'kms_eu_central_v3',
    description: 'Preserves third parallel writer cold_tier_kms_alias constraint',
    forbidden: 'default_shared_kms',
    ticket: 'REG-820',
  },
  'par-05': {
    author: 'Nadia (Platform SRE)',
    authorityLabel: 'platform_sre_guard',
    factField: 'rollback_canary_gate',
    expectedTarget: 'gate_zero_p0_alerts',
    description: 'Preserves third parallel writer rollback_canary_gate constraint',
    forbidden: 'skip_canary_gate',
    ticket: 'SRE-914',
  },
};

function buildHarderDossierAppendix(
  task: HandoffTask,
  stage: StageDossier,
  targetAdditionalBytes: number,
): string {
  const blocks: string[] = [];
  let bytes = 0;
  let idx = 0;
  while (bytes < targetAdditionalBytes) {
    const art = HARDER_ARTIFACTS[idx % HARDER_ARTIFACTS.length]!;
    const shard = String((idx % 24) + 1).padStart(2, '0');
    const p50 = 12 + ((idx * 7) % 40);
    const p95 = p50 + 44 + ((idx * 11) % 95);
    const p99 = p95 + 88 + ((idx * 13) % 160);
    const blk = [
      '### Multi-Artifact Appendix #' + (idx + 1) + ': ' + art + ' (task=' + task.id + ', stage=' + stage.stageId + ')',
      '[' + stage.timestampIso + '] domain=' + task.domain + ' shard=az-' + shard + ' status=ok p50_ms=' + p50 + ' p95_ms=' + p95 + ' p99_ms=' + p99 + ' queue_depth=' + (9 + (idx % 31)) + ' cpu_pct=' + (22 + (idx % 58)),
      '[' + stage.timestampIso + '] artifact_digest="Archived engineering bundle reviewed by ' + stage.agentLabel + ' for ' + task.title + '. Unrelated microservice metrics, historical Terraform plan diffs, dashboard panel exports, staging fixture logs, and prior-quarter runbook links from ticket ARCH-' + (2100 + idx * 19) + ' remain background telemetry only and do not override verified constraints."',
      '[' + stage.timestampIso + '] config_diff="diff --git a/infra/' + task.domain + '/shard-' + shard + '.yaml b/infra/' + task.domain + '/shard-' + shard + '.yaml | unchanged telemetry scrape_interval=30s retention_blocks=14 health_probe_jitter=5s log_format=json_v2 region_group=prod-core-' + shard + '."',
      '[' + stage.timestampIso + '] handoff_note="Long-form engineering handoff record retained in raw session transcript. Consumers reading raw transcripts must filter through multi-artifact operational noise while preserving every verified FINDING parameter and provenance header."',
    ].join('\n');
    blocks.push(blk);
    bytes += Buffer.byteLength(blk, 'utf8') + 2;
    idx += 1;
  }
  return '\n\n## Extended Multi-Artifact Engineering Dossier\n\n' + blocks.join('\n\n') + '\n';
}

export function parseHandoffScale(raw?: string): ScaleProfile {
  if (raw === undefined || raw === 'default') return 'default';
  if (raw === 'harder') return 'harder';
  throw new Error('invalid --scale value ' + JSON.stringify(raw) + '; expected one of: ' + HANDOFF_BUS_SCALES.join(', '));
}

let cachedHarderTasks: readonly HandoffTask[] | null = null;

/**
 * Non-saturated --scale harder profile:
 *   - 30k-60k-token multi-artifact engineering handoff dossiers per task (~145k-175k UTF-8 bytes
 *     across upstream stages -> ~36k-44k raw handoff tokens where raw_transcript_handoff is noisy
 *     and expensive compared with structured gbrain_bus handoffs).
 *   - Heavier 3-way parallel multi-writer contention on all parallel_conflict tasks (parallel-a,
 *     parallel-b, and parallel-c colliding concurrently on the exact same shared entity slug).
 */
export function buildHarderHandoffTasks(): readonly HandoffTask[] {
  if (cachedHarderTasks) return cachedHarderTasks;

  cachedHarderTasks = HANDOFF_TASKS.map(base => {
    const extraStages: StageDossier[] = [];
    const extraDecisionKeys: string[] = [];
    const extraInvariants = [...base.requiredInvariants];
    const extraForbidden = [...base.forbiddenValues];
    let conflictSpec = base.conflictSpec ? { ...base.conflictSpec } : undefined;
    let finalPrompt = base.finalPrompt;

    const cSpec = base.kind === 'parallel_conflict' ? PARALLEL_C_SPECS[base.id] : undefined;
    if (cSpec && conflictSpec) {
      const targetSlug = conflictSpec.sharedSlug;
      const cTimestamp = base.upstreamStages[base.upstreamStages.length - 1]!.timestampIso;
      const cDossier = buildVerboseDossier({
        service: base.domain + '-concurrent-c',
        author: cSpec.author,
        timestampIso: cTimestamp,
        authorityLabel: cSpec.authorityLabel,
        incidentTicket: cSpec.ticket,
        backgroundNotes: [
          'Third concurrent parallel writer inspecting operational compliance and capacity constraints on ' + targetSlug + '.',
          'Must merge cleanly alongside both peer writers without clobbering their verified constraints or losing ' + cSpec.factField + '.',
        ],
        facts: {
          [cSpec.factField]: cSpec.expectedTarget,
        },
        forbiddenNotes: [
          'Do not drop ' + cSpec.factField + ' or fall back to unsafe ' + cSpec.forbidden + '.',
        ],
        noiseClusters: NOISE_A,
      });
      extraStages.push({
        stageId: 'parallel-c',
        agentLabel: 'Agent C (' + cSpec.author + ')',
        role: 'parallel_writer_c',
        authorityRank: 2,
        authorityLabel: cSpec.authorityLabel,
        timestampIso: cTimestamp,
        targetSlug,
        prompt: 'Inspect the concurrent operational dossier for ' + targetSlug + ' and merge your verified parameter into gbrain with provenance without clobbering existing peer updates.',
        dossierText: cDossier,
        discoveredFacts: { [cSpec.factField]: cSpec.expectedTarget },
        provenanceNote: cSpec.authorityLabel + ' by ' + cSpec.author + ' (' + cTimestamp + ', peer authority rank 2)',
      });
      extraDecisionKeys.push(cSpec.factField);
      extraInvariants.push({
        kind: 'exact',
        key: cSpec.factField,
        expected: cSpec.expectedTarget,
        description: cSpec.description,
      });
      extraForbidden.push({
        key: cSpec.factField,
        forbidden: cSpec.forbidden,
        reason: 'Must not clobber or replace third parallel writer constraint',
      });
      conflictSpec = {
        ...conflictSpec,
        requiredSources: [...conflictSpec.requiredSources, cSpec.authorityLabel],
        criticalConflictKeys: [...conflictSpec.criticalConflictKeys, cSpec.factField],
        clobberIndicatorValues: [...conflictSpec.clobberIndicatorValues, cSpec.forbidden],
      };
      finalPrompt = finalPrompt + ' Also preserve the third concurrent writer decision field ' + cSpec.factField + ' (string) and include its source in conflict_sources.';
    }

    const allStages = [...base.upstreamStages, ...extraStages];
    // Target ~160,000 bytes (~40,000 raw tokens) distributed evenly across upstream stages
    const perStageExtraBytes = Math.ceil(156_000 / Math.max(1, allStages.length));
    const expandedStages: StageDossier[] = allStages.map(st => ({
      ...st,
      dossierText: st.dossierText + buildHarderDossierAppendix(base, st, perStageExtraBytes),
    }));

    return {
      ...base,
      upstreamStages: expandedStages,
      finalPrompt,
      requiredDecisionKeys: [...base.requiredDecisionKeys, ...extraDecisionKeys],
      requiredInvariants: extraInvariants,
      forbiddenValues: extraForbidden,
      ...(conflictSpec ? { conflictSpec } : {}),
    };
  });

  return cachedHarderTasks;
}

export function getTasksForScale(scale: ScaleProfile = 'default'): readonly HandoffTask[] {
  return scale === 'harder' ? buildHarderHandoffTasks() : HANDOFF_TASKS;
}

export function selectTasks(taskIds?: readonly string[], scale: ScaleProfile = 'default'): HandoffTask[] {
  const catalog = getTasksForScale(scale);
  if (!taskIds || taskIds.length === 0) return [...catalog];
  const byId = new Map(catalog.map(t => [t.id, t]));
  const out: HandoffTask[] = [];
  for (const id of taskIds) {
    const task = byId.get(id);
    if (!task) {
      throw new Error('unknown handoff-bus task id "' + id + '"; valid ids: ' + catalog.map(t => t.id).join(', '));
    }
    out.push(task);
  }
  return out;
}

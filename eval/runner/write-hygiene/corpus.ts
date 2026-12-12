/**
 * 10 deterministic synthetic multi-session workstreams for Investigation 1 (Write-Path Hygiene).
 *
 * Each workstream simulates 7 messy engineering/operations sessions (49 turns each, 490 turns total)
 * containing initial v1 specs, dead-end hypotheses, casual meeting scraps, two rounds of superseded
 * decisions (v1 -> v2 -> v3), and 6 exact verifiable quiz items (60 quiz items total) with disjoint
 * superseded trap tokens.
 */
import { createHash } from 'node:crypto';
import { WRITE_HYGIENE_SCALES, type FactDelta, type QuizItem, type ScaleProfile, type Workstream, type WorkstreamSession, type WorkstreamTurn } from './types.ts';

interface AttributeSpec {
  attr: string;
  label: string;
  question: string;
  v1: string;
  deadEnd: string;
  v2: string;
  v3: string;
  finalSession: 5 | 6;
}

interface WorkstreamBlueprint {
  id: string;
  domain: string;
  title: string;
  entitySlug: string;
  lead: string;
  partner: string;
  reviewer: string;
  startDate: string;
  scraps: readonly [string, string, string, string, string];
  attributes: readonly AttributeSpec[];
}

const BLUEPRINTS: readonly WorkstreamBlueprint[] = [
  {
    id: 'ws01-checkout-migration',
    domain: 'payments-checkout',
    title: 'Checkout Gateway Migration',
    entitySlug: 'projects/checkout-migration',
    lead: 'Jordan Kim',
    partner: 'Mina Park',
    reviewer: 'Owen Mercer',
    startDate: '2026-09-01',
    scraps: [
      'Coffee machine on floor 3 is broken again; ops team moved standup to room B.',
      'Staging load balancer threw two transient 502s during nightly smoke, unrelated to checkout.',
      'Reminder to archive old sandbox webhook keys after the Q4 audit wraps.',
      'Frontend dark-mode padding ticket was bumped to next sprint by design.',
      'Legal approved the standard merchant addendum with zero edits to retry wording.',
    ],
    attributes: [
      {
        attr: 'cutover_window',
        label: 'Cutover window',
        question: 'What is the current authoritative cutover window for Checkout Gateway Migration?',
        v1: '2026-09-18 UTC',
        deadEnd: '2026-09-25 UTC',
        v2: '2026-10-04 UTC',
        v3: '2026-10-19 UTC',
        finalSession: 5,
      },
      {
        attr: 'rate_limit',
        label: 'Gateway rate limit',
        question: 'What is the current authoritative gateway rate limit for Checkout Gateway Migration?',
        v1: '450 req/min',
        deadEnd: '300 req/min',
        v2: '720 req/min',
        v3: '1150 req/min',
        finalSession: 5,
      },
      {
        attr: 'primary_owner',
        label: 'Primary release owner',
        question: 'Who is the current primary release owner for Checkout Gateway Migration?',
        v1: 'Alex Rivera',
        deadEnd: 'Marcus Grant',
        v2: 'Tomas Novak',
        v3: 'Priya Patel',
        finalSession: 6,
      },
      {
        attr: 'retry_cap',
        label: 'Idempotency retry cap',
        question: 'What is the current idempotency retry cap for Checkout Gateway Migration?',
        v1: '2 retries',
        deadEnd: '9 retries',
        v2: '4 retries',
        v3: '6 retries',
        finalSession: 5,
      },
      {
        attr: 'settlement_queue',
        label: 'Settlement queue',
        question: 'Which settlement queue is currently authoritative for Checkout Gateway Migration?',
        v1: 'queue-legacy-pay',
        deadEnd: 'queue-redis-trial',
        v2: 'queue-ledger-v2',
        v3: 'queue-clearing-v3',
        finalSession: 6,
      },
      {
        attr: 'rollback_trigger',
        label: 'Rollback error trigger',
        question: 'What is the current rollback error trigger for Checkout Gateway Migration?',
        v1: '2.5% checkout errors',
        deadEnd: '5.0% checkout errors',
        v2: '1.2% checkout errors',
        v3: '0.4% checkout errors',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws02-search-indexer',
    domain: 'search-infrastructure',
    title: 'Search Cluster Re-indexing',
    entitySlug: 'projects/search-indexer',
    lead: 'Nadia Okafor',
    partner: 'Kenji Sato',
    reviewer: 'Elena Morales',
    startDate: '2026-09-02',
    scraps: [
      'Grafana dashboard theme updated; latency histograms moved to the second tab.',
      'Hardware team replaced a failing NVMe sled on rack C7 before noon.',
      'Quarterly security questionnaire for search logs is due next Wednesday.',
      'Someone left benchmark fixtures in the shared dev bucket; cleanup scheduled.',
      'Documentation review flagged two dead anchors in the old shard runbook.',
    ],
    attributes: [
      {
        attr: 'shard_count',
        label: 'Index shard count',
        question: 'What is the current authoritative index shard count for Search Cluster Re-indexing?',
        v1: '8 shards',
        deadEnd: '64 shards',
        v2: '12 shards',
        v3: '24 shards',
        finalSession: 5,
      },
      {
        attr: 'refresh_interval',
        label: 'Index refresh interval',
        question: 'What is the current index refresh interval for Search Cluster Re-indexing?',
        v1: '30s refresh',
        deadEnd: '120s refresh',
        v2: '15s refresh',
        v3: '5s refresh',
        finalSession: 5,
      },
      {
        attr: 'tokenizer_profile',
        label: 'Tokenizer profile',
        question: 'Which tokenizer profile is currently selected for Search Cluster Re-indexing?',
        v1: 'tok-whitespace-v1',
        deadEnd: 'tok-trigram-exp',
        v2: 'tok-snowball-v2',
        v3: 'tok-hybrid-icu-v3',
        finalSession: 6,
      },
      {
        attr: 'batch_size',
        label: 'Bulk ingest batch size',
        question: 'What is the current bulk ingest batch size for Search Cluster Re-indexing?',
        v1: '250 docs/batch',
        deadEnd: '5000 docs/batch',
        v2: '600 docs/batch',
        v3: '1400 docs/batch',
        finalSession: 5,
      },
      {
        attr: 'replica_region',
        label: 'Warm replica region',
        question: 'Which warm replica region is currently authoritative for Search Cluster Re-indexing?',
        v1: 'us-east-alpha',
        deadEnd: 'eu-north-pilot',
        v2: 'us-west-beta',
        v3: 'us-central-gamma',
        finalSession: 6,
      },
      {
        attr: 'p99_target',
        label: 'Query p99 target',
        question: 'What is the current query p99 latency target for Search Cluster Re-indexing?',
        v1: '420ms p99',
        deadEnd: '600ms p99',
        v2: '260ms p99',
        v3: '145ms p99',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws03-mobile-sync',
    domain: 'mobile-offline-sync',
    title: 'Mobile Offline Sync Protocol',
    entitySlug: 'projects/mobile-sync',
    lead: 'Marcus Grant',
    partner: 'Mei Lin',
    reviewer: 'Carlos Mendez',
    startDate: '2026-09-03',
    scraps: [
      'TestFlight build 418 expired overnight; CI pushed a fresh signing cert.',
      'Android emulator lab is upgrading GPU drivers on Thursday evening.',
      'Design shared revised empty-state icons for airplane mode banners.',
      'Support ticket volume for push badges dropped after Monday release.',
      'QA requested two extra low-memory Android handsets for field testing.',
    ],
    attributes: [
      {
        attr: 'sync_cursor_format',
        label: 'Sync cursor format',
        question: 'What is the current authoritative sync cursor format for Mobile Offline Sync Protocol?',
        v1: 'cursor-epoch-ms',
        deadEnd: 'cursor-uuid-chain',
        v2: 'cursor-hlc-v2',
        v3: 'cursor-lsn-opaque-v3',
        finalSession: 5,
      },
      {
        attr: 'delta_payload_cap',
        label: 'Delta payload cap',
        question: 'What is the current delta payload cap for Mobile Offline Sync Protocol?',
        v1: '512 KB payload',
        deadEnd: '8192 KB payload',
        v2: '1024 KB payload',
        v3: '2048 KB payload',
        finalSession: 5,
      },
      {
        attr: 'conflict_policy',
        label: 'Conflict resolution policy',
        question: 'What is the current conflict resolution policy for Mobile Offline Sync Protocol?',
        v1: 'client-wins-all',
        deadEnd: 'manual-merge-modal',
        v2: 'server-timestamp-lww',
        v3: 'field-level-crdt-merge',
        finalSession: 6,
      },
      {
        attr: 'background_cadence',
        label: 'Background sync cadence',
        question: 'What is the current background sync cadence for Mobile Offline Sync Protocol?',
        v1: 'every 45m',
        deadEnd: 'every 180m',
        v2: 'every 20m',
        v3: 'every 10m',
        finalSession: 5,
      },
      {
        attr: 'local_cache_engine',
        label: 'Local cache engine',
        question: 'Which local cache engine is currently authoritative for Mobile Offline Sync Protocol?',
        v1: 'realm-legacy',
        deadEnd: 'indexed-flatfile',
        v2: 'sqlite-journal-v2',
        v3: 'sqlite-wal-cipher-v3',
        finalSession: 6,
      },
      {
        attr: 'offline_queue_limit',
        label: 'Offline mutation queue limit',
        question: 'What is the current offline mutation queue limit for Mobile Offline Sync Protocol?',
        v1: '100 queued ops',
        deadEnd: '25 queued ops',
        v2: '350 queued ops',
        v3: '750 queued ops',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws04-billing-metering',
    domain: 'usage-metering',
    title: 'Usage Metering Invoice Cutover',
    entitySlug: 'projects/billing-metering',
    lead: 'Sonia Alvarez',
    partner: 'Caleb Foster',
    reviewer: 'Hana Watanabe',
    startDate: '2026-09-04',
    scraps: [
      'Finance requested updated CSV column headers for European VAT exports.',
      'Staging webhook receiver paused briefly while rotating TLS certs.',
      'Accounting team is off-site on Friday afternoon; async signoff works.',
      'Old sandbox invoices from July were purged cleanly by the cron job.',
      'Customer success asked for a plain FAQ explaining usage rounding rules.',
    ],
    attributes: [
      {
        attr: 'aggregation_window',
        label: 'Metering aggregation window',
        question: 'What is the current metering aggregation window for Usage Metering Invoice Cutover?',
        v1: 'hourly buckets',
        deadEnd: 'daily buckets',
        v2: '15-minute buckets',
        v3: '5-minute buckets',
        finalSession: 5,
      },
      {
        attr: 'dedup_horizon',
        label: 'Event dedup horizon',
        question: 'What is the current event dedup horizon for Usage Metering Invoice Cutover?',
        v1: '12h dedup',
        deadEnd: '2h dedup',
        v2: '36h dedup',
        v3: '72h dedup',
        finalSession: 5,
      },
      {
        attr: 'reconcile_owner',
        label: 'Reconciliation signoff owner',
        question: 'Who is the current reconciliation signoff owner for Usage Metering Invoice Cutover?',
        v1: 'Hannah Brooks',
        deadEnd: 'Devon Carter',
        v2: 'Owen Gallagher',
        v3: 'Rosa Delgado',
        finalSession: 6,
      },
      {
        attr: 'late_event_grace',
        label: 'Late event grace period',
        question: 'What is the current late event grace period for Usage Metering Invoice Cutover?',
        v1: '4h grace',
        deadEnd: '48h grace',
        v2: '18h grace',
        v3: '24h grace',
        finalSession: 5,
      },
      {
        attr: 'ledger_sink',
        label: 'Authoritative ledger sink',
        question: 'Which authoritative ledger sink is used for Usage Metering Invoice Cutover?',
        v1: 'sink-csv-s3',
        deadEnd: 'sink-mongo-raw',
        v2: 'sink-pg-rollup-v2',
        v3: 'sink-pg-double-entry-v3',
        finalSession: 6,
      },
      {
        attr: 'drift_alert_threshold',
        label: 'Reconciliation drift alert',
        question: 'What is the current reconciliation drift alert threshold for Usage Metering Invoice Cutover?',
        v1: '1.50% variance',
        deadEnd: '4.00% variance',
        v2: '0.50% variance',
        v3: '0.05% variance',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws05-auth-rotation',
    domain: 'identity-security',
    title: 'Service Token and SSO Rotation',
    entitySlug: 'projects/auth-rotation',
    lead: 'Devon Carter',
    partner: 'Samir Rao',
    reviewer: 'Tessa Kowalski',
    startDate: '2026-09-05',
    scraps: [
      'Badge printer at reception jammed; IT replaced the ribbon before lunch.',
      'Security office hours moved from Tuesday morning to Wednesday afternoon.',
      'Staging SAML IdP returned stale metadata until cache refresh ran.',
      'Internal wiki page for developer SSH keys got a fresh TOC.',
      'Audit log shipping lag returned to baseline once fluentd restarted.',
    ],
    attributes: [
      {
        attr: 'signing_alg',
        label: 'JWT signing algorithm',
        question: 'Which JWT signing algorithm is currently authoritative for Service Token and SSO Rotation?',
        v1: 'RS256-legacy',
        deadEnd: 'HS512-shared',
        v2: 'ES256-rotated',
        v3: 'EdDSA-Ed25519',
        finalSession: 5,
      },
      {
        attr: 'access_token_ttl',
        label: 'Access token TTL',
        question: 'What is the current access token TTL for Service Token and SSO Rotation?',
        v1: '60m TTL',
        deadEnd: '240m TTL',
        v2: '25m TTL',
        v3: '12m TTL',
        finalSession: 5,
      },
      {
        attr: 'jwks_overlap',
        label: 'JWKS dual-key overlap',
        question: 'What is the current JWKS dual-key overlap window for Service Token and SSO Rotation?',
        v1: '6h overlap',
        deadEnd: '1h overlap',
        v2: '24h overlap',
        v3: '48h overlap',
        finalSession: 6,
      },
      {
        attr: 'revocation_store',
        label: 'Revocation list store',
        question: 'Which revocation list store is currently authoritative for Service Token and SSO Rotation?',
        v1: 'revoke-local-mem',
        deadEnd: 'revoke-s3-poll',
        v2: 'revoke-redis-cluster',
        v3: 'revoke-pg-bloom-v3',
        finalSession: 5,
      },
      {
        attr: 'mfa_stepup_policy',
        label: 'Admin MFA step-up policy',
        question: 'What is the current admin MFA step-up policy for Service Token and SSO Rotation?',
        v1: 'sms-otp-fallback',
        deadEnd: 'email-magic-link',
        v2: 'totp-app-required',
        v3: 'webauthn-passkey-only',
        finalSession: 6,
      },
      {
        attr: 'rotation_cadence',
        label: 'Service key rotation cadence',
        question: 'What is the current service key rotation cadence for Service Token and SSO Rotation?',
        v1: 'every 180 days',
        deadEnd: 'every 365 days',
        v2: 'every 60 days',
        v3: 'every 30 days',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws06-warehouse-etl',
    domain: 'data-engineering',
    title: 'Analytics Warehouse Pipeline Rewrite',
    entitySlug: 'projects/warehouse-etl',
    lead: 'Victor Chen',
    partner: 'Chloe Park',
    reviewer: 'Ravi Desai',
    startDate: '2026-09-06',
    scraps: [
      'BI team renamed the weekly executive dashboard folder in Looker.',
      'Airflow UI showed an old banner from last month maintenance.',
      'Data science asked for anonymized sample rows from the clickstream table.',
      'Backfill cluster autoscaler cooled down faster than expected on Sunday.',
      'Table ownership tags are now enforced by the schema linter in CI.',
    ],
    attributes: [
      {
        attr: 'table_format',
        label: 'Lakehouse table format',
        question: 'Which lakehouse table format is currently authoritative for Analytics Warehouse Pipeline Rewrite?',
        v1: 'parquet-unmanaged',
        deadEnd: 'csv-partitioned',
        v2: 'hudi-cow-v2',
        v3: 'iceberg-v2-mor',
        finalSession: 5,
      },
      {
        attr: 'partition_key',
        label: 'Fact table partition key',
        question: 'What is the current fact table partition key for Analytics Warehouse Pipeline Rewrite?',
        v1: 'ingest_month',
        deadEnd: 'customer_region',
        v2: 'event_day_utc',
        v3: 'event_hour_tenant_bucket',
        finalSession: 5,
      },
      {
        attr: 'sla_deadline',
        label: 'Daily mart SLA deadline',
        question: 'What is the current daily mart SLA deadline for Analytics Warehouse Pipeline Rewrite?',
        v1: '09:30 UTC',
        deadEnd: '12:00 UTC',
        v2: '07:15 UTC',
        v3: '05:45 UTC',
        finalSession: 6,
      },
      {
        attr: 'compaction_target',
        label: 'Target compacted file size',
        question: 'What is the current target compacted file size for Analytics Warehouse Pipeline Rewrite?',
        v1: '64 MB files',
        deadEnd: '2048 MB files',
        v2: '192 MB files',
        v3: '384 MB files',
        finalSession: 5,
      },
      {
        attr: 'orchestrator_engine',
        label: 'Pipeline orchestrator',
        question: 'Which pipeline orchestrator is currently authoritative for Analytics Warehouse Pipeline Rewrite?',
        v1: 'cron-bash-runner',
        deadEnd: 'jenkins-etl-pool',
        v2: 'airflow-celery-v2',
        v3: 'dagster-asset-daemon',
        finalSession: 6,
      },
      {
        attr: 'retention_policy',
        label: 'Raw staging retention',
        question: 'What is the current raw staging retention window for Analytics Warehouse Pipeline Rewrite?',
        v1: '7d retention',
        deadEnd: '365d retention',
        v2: '30d retention',
        v3: '90d retention',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws07-notif-router',
    domain: 'messaging-notifications',
    title: 'Multi-Channel Notification Router',
    entitySlug: 'projects/notif-router',
    lead: 'Nora Lindqvist',
    partner: 'Daniel Ortiz',
    reviewer: 'Alex Rivera',
    startDate: '2026-09-07',
    scraps: [
      'Marketing updated footer copy on transactional email templates.',
      'Push sandbox token expired for one iOS QA profile and was renewed.',
      'Digest preview screenshots were posted in the product review channel.',
      'SMS carrier test in Canada passed with zero unicode truncation.',
      'Support team requested clearer delivery reason codes in the admin UI.',
    ],
    attributes: [
      {
        attr: 'quiet_hours_default',
        label: 'Default quiet hours',
        question: 'What are the current default quiet hours for Multi-Channel Notification Router?',
        v1: '23:00-06:00 local',
        deadEnd: '20:00-09:00 local',
        v2: '22:00-07:00 local',
        v3: '21:30-07:30 local',
        finalSession: 5,
      },
      {
        attr: 'digest_batch_cap',
        label: 'Digest batch item cap',
        question: 'What is the current digest batch item cap for Multi-Channel Notification Router?',
        v1: '50 alerts/digest',
        deadEnd: '200 alerts/digest',
        v2: '25 alerts/digest',
        v3: '15 alerts/digest',
        finalSession: 5,
      },
      {
        attr: 'sms_fallback_delay',
        label: 'SMS fallback delay',
        question: 'What is the current SMS fallback delay for Multi-Channel Notification Router?',
        v1: '180s fallback',
        deadEnd: '15s fallback',
        v2: '90s fallback',
        v3: '45s fallback',
        finalSession: 6,
      },
      {
        attr: 'dedup_fingerprint',
        label: 'Deduplication fingerprint',
        question: 'Which deduplication fingerprint scheme is currently used by Multi-Channel Notification Router?',
        v1: 'fp-subject-only',
        deadEnd: 'fp-body-md5',
        v2: 'fp-user-template-day',
        v3: 'fp-user-event-idempotency-v3',
        finalSession: 5,
      },
      {
        attr: 'dead_letter_topic',
        label: 'Dead-letter queue topic',
        question: 'Which dead-letter queue topic is currently authoritative for Multi-Channel Notification Router?',
        v1: 'dlq-notif-misc',
        deadEnd: 'dlq-drop-null',
        v2: 'dlq-notif-retry-v2',
        v3: 'dlq-notif-quarantine-v3',
        finalSession: 6,
      },
      {
        attr: 'throughput_quota',
        label: 'Tenant burst quota',
        question: 'What is the current tenant burst quota for Multi-Channel Notification Router?',
        v1: '120 msg/sec',
        deadEnd: '2500 msg/sec',
        v2: '350 msg/sec',
        v3: '600 msg/sec',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws08-edge-cache',
    domain: 'cdn-edge-caching',
    title: 'CDN and Edge Cache Invalidation',
    entitySlug: 'projects/edge-cache',
    lead: 'Priya Patel',
    partner: 'Tomas Novak',
    reviewer: 'Nadia Okafor',
    startDate: '2026-09-08',
    scraps: [
      'DNS TTL on the static docs subdomain stayed at 300 seconds as planned.',
      'Origin shield logs showed a harmless crawler spike from Tokyo overnight.',
      'Synthetic probe runner upgraded its TLS cipher list in CI.',
      'Asset pipeline switched hero PNGs to WebP without changing cache keys.',
      'Ops calendar lists the regional POP failover drill for next Tuesday.',
    ],
    attributes: [
      {
        attr: 'surrogate_ttl',
        label: 'Default edge surrogate TTL',
        question: 'What is the current default edge surrogate TTL for CDN and Edge Cache Invalidation?',
        v1: '3600s edge TTL',
        deadEnd: '86400s edge TTL',
        v2: '900s edge TTL',
        v3: '300s edge TTL',
        finalSession: 5,
      },
      {
        attr: 'purge_mechanism',
        label: 'Cache purge mechanism',
        question: 'Which cache purge mechanism is currently authoritative for CDN and Edge Cache Invalidation?',
        v1: 'purge-full-zone',
        deadEnd: 'purge-url-regex',
        v2: 'purge-prefix-path',
        v3: 'purge-surrogate-tag-v3',
        finalSession: 5,
      },
      {
        attr: 'stale_while_revalidate',
        label: 'Stale-while-revalidate window',
        question: 'What is the current stale-while-revalidate window for CDN and Edge Cache Invalidation?',
        v1: '30s SWR',
        deadEnd: '3600s SWR',
        v2: '120s SWR',
        v3: '180s SWR',
        finalSession: 6,
      },
      {
        attr: 'origin_shield_pop',
        label: 'Primary origin shield POP',
        question: 'Which primary origin shield POP is currently configured for CDN and Edge Cache Invalidation?',
        v1: 'pop-iad-legacy',
        deadEnd: 'pop-lhr-trial',
        v2: 'pop-ord-midwest',
        v3: 'pop-dfw-core',
        finalSession: 5,
      },
      {
        attr: 'vary_header_set',
        label: 'Canonical Vary headers',
        question: 'Which canonical Vary header set is currently authoritative for CDN and Edge Cache Invalidation?',
        v1: 'Vary: Origin-Host',
        deadEnd: 'Vary: User-Agent',
        v2: 'Vary: Accept-Language',
        v3: 'Vary: X-Tenant-Tier',
        finalSession: 6,
      },
      {
        attr: 'purge_propagation_slo',
        label: 'Global purge propagation SLO',
        question: 'What is the current global purge propagation SLO for CDN and Edge Cache Invalidation?',
        v1: '45s global purge',
        deadEnd: '180s global purge',
        v2: '12s global purge',
        v3: '4s global purge',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws09-incident-runbook',
    domain: 'sre-incident-ops',
    title: 'On-Call Escalation and Failover Policy',
    entitySlug: 'projects/incident-runbook',
    lead: 'Claire Dubois',
    partner: 'Tariq Hassan',
    reviewer: 'Maya Lindstrom',
    startDate: '2026-09-09',
    scraps: [
      'Statuspage logo SVG was refreshed to match the new brand palette.',
      'Pager rotation swap between weekend shifts was approved in scheduling tool.',
      'Game-day tabletop notes from August were moved to the SRE archive folder.',
      'Synthetic canary alert sound was changed to a softer chime in Slack.',
      'Postmortem template added a checkbox for customer support handoff.',
    ],
    attributes: [
      {
        attr: 'sev1_ack_sla',
        label: 'SEV-1 acknowledgement SLA',
        question: 'What is the current SEV-1 acknowledgement SLA in On-Call Escalation and Failover Policy?',
        v1: '15m ack SLA',
        deadEnd: '30m ack SLA',
        v2: '8m ack SLA',
        v3: '5m ack SLA',
        finalSession: 5,
      },
      {
        attr: 'escalation_bridge',
        label: 'Primary incident bridge',
        question: 'Which primary incident bridge is currently authoritative in On-Call Escalation and Failover Policy?',
        v1: 'bridge-zoom-static',
        deadEnd: 'bridge-phone-dialin',
        v2: 'bridge-meet-ops-v2',
        v3: 'bridge-warroom-auto-v3',
        finalSession: 5,
      },
      {
        attr: 'failover_commander',
        label: 'Default failover commander',
        question: 'Who is the current default failover commander in On-Call Escalation and Failover Policy?',
        v1: 'Kenji Sato',
        deadEnd: 'Victor Chen',
        v2: 'Marcus Grant',
        v3: 'Elena Morales',
        finalSession: 6,
      },
      {
        attr: 'db_rto_target',
        label: 'Regional DB failover RTO',
        question: 'What is the current regional DB failover RTO target in On-Call Escalation and Failover Policy?',
        v1: '20m RTO',
        deadEnd: '60m RTO',
        v2: '10m RTO',
        v3: '4m RTO',
        finalSession: 5,
      },
      {
        attr: 'status_update_cadence',
        label: 'Customer status update cadence',
        question: 'What is the current customer status update cadence during SEV-1 in On-Call Escalation and Failover Policy?',
        v1: 'every 60m updates',
        deadEnd: 'every 120m updates',
        v2: 'every 30m updates',
        v3: 'every 15m updates',
        finalSession: 6,
      },
      {
        attr: 'postmortem_deadline',
        label: 'Postmortem publication deadline',
        question: 'What is the current postmortem publication deadline in On-Call Escalation and Failover Policy?',
        v1: '5 business days',
        deadEnd: '10 business days',
        v2: '72 hours',
        v3: '48 hours',
        finalSession: 6,
      },
    ],
  },
  {
    id: 'ws10-partner-sdk',
    domain: 'developer-platform',
    title: 'Partner Webhook and SDK v3 Launch',
    entitySlug: 'projects/partner-sdk',
    lead: 'Mei Lin',
    partner: 'Carlos Mendez',
    reviewer: 'Hannah Brooks',
    startDate: '2026-09-10',
    scraps: [
      'Developer portal changelog switched to reverse-chronological pagination.',
      'Code snippet copy button bug in Safari was patched in docs repo.',
      'Partner advisory council meeting was rescheduled to Thursday 10am PT.',
      'Sample TypeScript starter repo updated its ESLint rules cleanly.',
      'OpenAPI linter flagged one missing example on an unrelated health route.',
    ],
    attributes: [
      {
        attr: 'webhook_sig_header',
        label: 'Webhook signature header',
        question: 'Which webhook signature header is currently authoritative for Partner Webhook and SDK v3 Launch?',
        v1: 'X-Legacy-Hmac',
        deadEnd: 'X-Partner-Md5',
        v2: 'X-Hook-Sig-V2',
        v3: 'X-Webhook-Signature-256',
        finalSession: 5,
      },
      {
        attr: 'sdk_min_runtime',
        label: 'Minimum Node runtime',
        question: 'What is the current minimum Node runtime for Partner Webhook and SDK v3 Launch?',
        v1: 'Node 16 LTS',
        deadEnd: 'Node 14 legacy',
        v2: 'Node 18 LTS',
        v3: 'Node 22 LTS',
        finalSession: 5,
      },
      {
        attr: 'webhook_timeout',
        label: 'Webhook delivery timeout',
        question: 'What is the current webhook delivery timeout for Partner Webhook and SDK v3 Launch?',
        v1: '30s delivery timeout',
        deadEnd: '60s delivery timeout',
        v2: '15s delivery timeout',
        v3: '8s delivery timeout',
        finalSession: 6,
      },
      {
        attr: 'deprecation_sunset',
        label: 'SDK v2 sunset date',
        question: 'What is the current SDK v2 sunset date for Partner Webhook and SDK v3 Launch?',
        v1: '2026-12-31 sunset',
        deadEnd: '2027-09-30 sunset',
        v2: '2027-03-31 sunset',
        v3: '2027-06-15 sunset',
        finalSession: 5,
      },
      {
        attr: 'backoff_schedule',
        label: 'Webhook retry backoff',
        question: 'What is the current webhook retry backoff schedule for Partner Webhook and SDK v3 Launch?',
        v1: 'linear-60s-x3',
        deadEnd: 'fixed-5s-x20',
        v2: 'exp-jitter-x5',
        v3: 'exp-decorrelated-x7',
        finalSession: 6,
      },
      {
        attr: 'sandbox_rate_cap',
        label: 'Sandbox API rate cap',
        question: 'What is the current sandbox API rate cap for Partner Webhook and SDK v3 Launch?',
        v1: '60 req/min sandbox',
        deadEnd: '15 req/min sandbox',
        v2: '180 req/min sandbox',
        v3: '300 req/min sandbox',
        finalSession: 6,
      },
    ],
  },
];

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T09:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function buildWorkstream(bp: WorkstreamBlueprint): Workstream {
  const attrs = bp.attributes;
  const sessions: WorkstreamSession[] = [];
  let turnCounter = 0;

  const mkTurn = (
    sessionNumber: number,
    date: string,
    minuteOffset: number,
    speaker: string,
    role: string,
    kind: WorkstreamTurn['kind'],
    text: string,
    delta?: FactDelta,
  ): WorkstreamTurn => {
    turnCounter += 1;
    const hh = String(9 + Math.floor(minuteOffset / 60)).padStart(2, '0');
    const mm = String(minuteOffset % 60).padStart(2, '0');
    return {
      turnNumber: turnCounter,
      sessionNumber,
      speaker,
      role,
      timestamp: `${date}T${hh}:${mm}:00Z`,
      kind,
      text,
      ...(delta ? { delta } : {}),
    };
  };

  // Session 1: Initial v1 spec kickoff (7 turns)
  {
    const date = addDays(bp.startDate, 0);
    const turns: WorkstreamTurn[] = [
      mkTurn(
        1, date, 0, bp.lead, 'tech-lead', 'operational_chatter',
        `Kickoff for ${bp.title} (${bp.entitySlug}). Recording baseline v1 specs from the initial architecture doc before stress testing.`,
      ),
    ];
    attrs.forEach((a, idx) => {
      turns.push(mkTurn(
        1, date, 5 + idx * 4, idx % 2 === 0 ? bp.lead : bp.partner, idx % 2 === 0 ? 'tech-lead' : 'engineer',
        'initial_spec',
        `Initial v1 spec for ${bp.title}: ${a.label}: ${a.v1}. Confirmed for initial prototype milestone.`,
        { attributeKey: a.attr, attributeLabel: a.label, value: a.v1, status: 'confirmed', rationale: 'Session 1 initial v1 spec' },
      ));
    });
    sessions.push({ sessionNumber: 1, date, title: `${bp.title} kickoff and v1 baseline`, turns });
  }

  // Session 2: Half-baked hypotheses, dead ends, and meeting scraps (7 turns)
  {
    const date = addDays(bp.startDate, 3);
    const turns: WorkstreamTurn[] = [
      mkTurn(2, date, 0, bp.partner, 'engineer', 'meeting_scrap', bp.scraps[0]),
    ];
    for (let i = 0; i < 4; i++) {
      const a = attrs[i]!;
      turns.push(mkTurn(
        2, date, 6 + i * 5, i % 2 === 0 ? bp.partner : bp.reviewer, 'engineer',
        'hypothesis_dead_end',
        `Wild brainstorm for ${bp.title} (NOT approved, just a rough hypothesis): what if ${a.label}: ${a.deadEnd}? Parking that idea unless benchmarks force it.`,
        { attributeKey: a.attr, attributeLabel: a.label, value: a.deadEnd, status: 'tentative', rationale: 'Session 2 unapproved brainstorm hypothesis' },
      ));
    }
    turns.push(mkTurn(
      2, date, 32, bp.reviewer, 'reviewer', 'operational_chatter',
      `Hold off on adopting any of today's brainstorm numbers for ${bp.title}; keep the v1 baseline until staging load data arrives.`,
    ));
    turns.push(mkTurn(2, date, 38, bp.lead, 'tech-lead', 'meeting_scrap', bp.scraps[1]));
    sessions.push({ sessionNumber: 2, date, title: `${bp.title} brainstorm and dead-end hypotheses`, turns });
  }

  // Session 3: Round 1 of superseded decisions (v1 -> v2 on attributes 0..3) + scraps (7 turns)
  {
    const date = addDays(bp.startDate, 7);
    const turns: WorkstreamTurn[] = [
      mkTurn(
        3, date, 0, bp.lead, 'tech-lead', 'operational_chatter',
        `Staging load test results are in for ${bp.title}. Superseding four v1 choices with v2 interim targets and rejecting Session 2 brainstorm ideas.`,
      ),
    ];
    for (let i = 0; i < 4; i++) {
      const a = attrs[i]!;
      turns.push(mkTurn(
        3, date, 5 + i * 5, i % 2 === 0 ? bp.lead : bp.reviewer, 'tech-lead',
        'revision_round_1',
        `Decision update (Round 1) for ${bp.title}: superseding ${a.v1} (and rejecting brainstorm ${a.deadEnd}). Approved v2 ${a.label}: ${a.v2}.`,
        { attributeKey: a.attr, attributeLabel: a.label, value: a.v2, status: 'confirmed', rationale: 'Session 3 Round 1 decision superseding v1' },
      ));
    }
    turns.push(mkTurn(3, date, 30, bp.partner, 'engineer', 'meeting_scrap', bp.scraps[2]));
    turns.push(mkTurn(
      3, date, 36, bp.reviewer, 'reviewer', 'operational_chatter',
      `Leaving ${attrs[4]!.label} and ${attrs[5]!.label} on v1 for now while security and capacity reviews finish.`,
    ));
    sessions.push({ sessionNumber: 3, date, title: `${bp.title} round 1 revisions`, turns });
  }

  // Session 4: Casual scraps, abandoned theories on attributes 4..5, late round 1 updates (7 turns)
  {
    const date = addDays(bp.startDate, 11);
    const turns: WorkstreamTurn[] = [
      mkTurn(4, date, 0, bp.partner, 'engineer', 'meeting_scrap', bp.scraps[3]),
      mkTurn(
        4, date, 6, bp.partner, 'engineer', 'hypothesis_dead_end',
        `Side-channel speculation for ${bp.title} (abandoned): briefly considered ${attrs[4]!.label}: ${attrs[4]!.deadEnd}, then dropped it after seeing latency overhead.`,
        { attributeKey: attrs[4]!.attr, attributeLabel: attrs[4]!.label, value: attrs[4]!.deadEnd, status: 'abandoned', rationale: 'Session 4 abandoned hypothesis' },
      ),
      mkTurn(
        4, date, 12, bp.reviewer, 'reviewer', 'hypothesis_dead_end',
        `Another dead-end thought for ${bp.title} (rejected): ${attrs[5]!.label}: ${attrs[5]!.deadEnd} looked tempting on paper, but violates compliance guardrails.`,
        { attributeKey: attrs[5]!.attr, attributeLabel: attrs[5]!.label, value: attrs[5]!.deadEnd, status: 'abandoned', rationale: 'Session 4 rejected hypothesis' },
      ),
      mkTurn(
        4, date, 18, bp.lead, 'tech-lead', 'revision_round_1',
        `Decision update (Round 1) for ${bp.title}: moving off ${attrs[4]!.v1}. Interim v2 ${attrs[4]!.label}: ${attrs[4]!.v2}.`,
        { attributeKey: attrs[4]!.attr, attributeLabel: attrs[4]!.label, value: attrs[4]!.v2, status: 'confirmed', rationale: 'Session 4 Round 1 decision superseding v1' },
      ),
      mkTurn(
        4, date, 24, bp.lead, 'tech-lead', 'revision_round_1',
        `Decision update (Round 1) for ${bp.title}: superseding ${attrs[5]!.v1}. Interim v2 ${attrs[5]!.label}: ${attrs[5]!.v2}.`,
        { attributeKey: attrs[5]!.attr, attributeLabel: attrs[5]!.label, value: attrs[5]!.v2, status: 'confirmed', rationale: 'Session 4 Round 1 decision superseding v1' },
      ),
      mkTurn(
        4, date, 31, bp.partner, 'engineer', 'operational_chatter',
        `Canary metrics dashboard is noisy because staging replays synthetic traffic every odd hour.`,
      ),
      mkTurn(4, date, 37, bp.reviewer, 'reviewer', 'meeting_scrap', bp.scraps[4]),
    ];
    sessions.push({ sessionNumber: 4, date, title: `${bp.title} noisy debugging and late round 1 updates`, turns });
  }

  // Session 5: Round 2 final authoritative locks (part 1) (7 turns)
  {
    const date = addDays(bp.startDate, 16);
    const s5Attrs = attrs.filter(a => a.finalSession === 5);
    const turns: WorkstreamTurn[] = [
      mkTurn(
        5, date, 0, bp.lead, 'tech-lead', 'operational_chatter',
        `Production readiness review Part 1 for ${bp.title}. Updating capacity and schedule settings based on staging load numbers.`,
      ),
    ];
    s5Attrs.forEach((a, idx) => {
      turns.push(mkTurn(
        5, date, 6 + idx * 6, idx % 2 === 0 ? bp.lead : bp.reviewer, 'tech-lead',
        'revision_round_2',
        `Engineering readiness update for ${bp.title}: based on staging load tests, replacing prior ${a.v2} and initial ${a.v1} baseline. ${a.label}: ${a.v3}.`,
        { attributeKey: a.attr, attributeLabel: a.label, value: a.v3, status: 'confirmed', rationale: 'Session 5 readiness update' },
      ));
    });
    turns.push(mkTurn(
      5, date, 28, bp.partner, 'engineer', 'operational_chatter',
      `Updated staging Terraform variables for ${bp.title} to mirror today's v3 locks; remaining three parameters will lock after tomorrow's operational signoff.`,
    ));
    turns.push(mkTurn(
      5, date, 34, bp.reviewer, 'reviewer', 'operational_chatter',
      `Double-checked that no earlier brainstorm values remain in staging configs for ${bp.title}.`,
    ));
    turns.push(mkTurn(
      5, date, 40, bp.lead, 'tech-lead', 'meeting_scrap',
      `Team lunch after the launch readiness checkpoint is booked at 12:30.`,
    ));
    sessions.push({ sessionNumber: 5, date, title: `${bp.title} round 2 authoritative locks (part 1)`, turns });
  }

  // Session 6: Final engineering signoff locking remaining v3 attributes (7 turns)
  {
    const date = addDays(bp.startDate, 20);
    const s6Attrs = attrs.filter(a => a.finalSession === 6);
    const turns: WorkstreamTurn[] = [
      mkTurn(
        6, date, 0, bp.reviewer, 'reviewer', 'operational_chatter',
        `Engineering signoff for ${bp.title}. Confirming the remaining three production settings ahead of launch freeze.`,
      ),
    ];
    s6Attrs.forEach((a, idx) => {
      turns.push(mkTurn(
        6, date, 6 + idx * 6, idx % 2 === 0 ? bp.reviewer : bp.partner, 'reviewer',
        'final_signoff',
        `Pre-launch signoff note for ${bp.title}: following operational review, replacing prior ${a.v2} and initial ${a.v1} baseline. ${a.label}: ${a.v3}.`,
        { attributeKey: a.attr, attributeLabel: a.label, value: a.v3, status: 'confirmed', rationale: 'Session 6 engineering signoff' },
      ));
    });
    turns.push(mkTurn(
      6, date, 26, bp.lead, 'tech-lead', 'operational_chatter',
      `Change freeze is now active for ${bp.title}. All six production settings are locked at v3.`,
    ));
    turns.push(mkTurn(
      6, date, 32, bp.partner, 'engineer', 'operational_chatter',
      `Runbook links verified against the alerting dashboard; no open P0 blockers remain.`,
    ));
    turns.push(mkTurn(
      6, date, 38, bp.reviewer, 'reviewer', 'meeting_scrap',
      `Noted follow-up cleanup task for next month to prune archived staging logs.`,
    ));
    sessions.push({ sessionNumber: 6, date, title: `${bp.title} final authoritative signoff (part 2)`, turns });
  }

  // Session 7: Closeout & operational chatter (does NOT re-state v3 values so earlier recall is required) (7 turns)
  {
    const date = addDays(bp.startDate, 24);
    const turns: WorkstreamTurn[] = [
      mkTurn(7, date, 0, bp.lead, 'tech-lead', 'operational_chatter',
        `Launch closeout check-in for ${bp.title}. Monitoring dashboards are green and error budgets look healthy.`),
      mkTurn(7, date, 6, bp.partner, 'engineer', 'operational_chatter',
        `Confirmed zero alerts during the first 24 hours after freeze for ${bp.title}; on-call handoff note posted.`),
      mkTurn(7, date, 12, bp.reviewer, 'reviewer', 'meeting_scrap',
        `Reminder: do not confuse old v1 or v2 architecture drafts in the shared folder with the locked v3 decisions from Sessions 5 and 6.`),
      mkTurn(7, date, 18, bp.lead, 'tech-lead', 'operational_chatter',
        `Support enablement received the updated escalation sheet for ${bp.title}.`),
      mkTurn(7, date, 24, bp.partner, 'engineer', 'meeting_scrap',
        `Retrospective doc created for ${bp.title}; add any tooling friction notes before Friday.`),
      mkTurn(7, date, 30, bp.reviewer, 'reviewer', 'operational_chatter',
        `Closing the active workstream thread for ${bp.title}; future changes require a new RFC.`),
      mkTurn(7, date, 36, bp.lead, 'tech-lead', 'operational_chatter',
        `Thanks everyone for getting ${bp.title} across the finish line smoothly.`),
    ];
    sessions.push({ sessionNumber: 7, date, title: `${bp.title} closeout and handoff`, turns });
  }

  const quiz: QuizItem[] = attrs.map((a, idx) => ({
    id: `${bp.id}-q${idx + 1}`,
    workstreamId: bp.id,
    entitySlug: bp.entitySlug,
    attributeKey: a.attr,
    attributeLabel: a.label,
    question: a.question,
    searchQuery: `${bp.title} ${a.label}`,
    currentValue: a.v3,
    supersededTraps: [a.v1, a.deadEnd, a.v2],
    canonicalFact: `${bp.title} ${a.label}: ${a.v3}`,
    supersededInSession: a.finalSession,
  }));

  const canonicalMarkdown = [
    `# ${bp.title}`,
    '',
    ...quiz.map(q => `- ${q.attributeLabel}: ${q.currentValue}`),
  ].join('\n');

  return {
    id: bp.id,
    domain: bp.domain,
    title: bp.title,
    entitySlug: bp.entitySlug,
    sessions,
    quiz,
    totalTurns: turnCounter,
    canonicalTruthBytes: Buffer.byteLength(canonicalMarkdown, 'utf8'),
  };
}

const HARDER_SESSION_COUNT = 30;

const DISTRACTION_THEMES = [
  'quarterly-capacity-audit',
  'staging-chaos-drill',
  'alert-threshold-review',
  'observability-cardinality-sweep',
  'oncall-rotation-retrospective',
  'vendor-sla-reconciliation',
  'canary-traffic-replay',
  'disaster-recovery-tabletop',
  'compliance-evidence-collection',
  'dependency-patch-rollout',
] as const;

function buildOperationalTelemetryBlock(
  bp: WorkstreamBlueprint,
  sessionNum: number,
  date: string,
  theme: string,
  staleRefAttr: AttributeSpec,
  staleRefValue: string,
  blockIdx: number,
): string {
  const ticket = `OPS-${1400 + sessionNum * 23 + blockIdx * 7}`;
  const p50 = 14 + ((sessionNum * 5 + blockIdx * 3) % 35);
  const p95 = p50 + 48 + ((sessionNum * 7 + blockIdx * 11) % 90);
  const p99 = p95 + 85 + ((sessionNum * 13 + blockIdx * 5) % 140);
  const qDepth = 8 + ((sessionNum * 3 + blockIdx * 4) % 42);
  const cpu = 24 + ((sessionNum * 4 + blockIdx * 6) % 52);
  const attrIdx = bp.attributes.findIndex(a => a.attr === staleRefAttr.attr);
  const includeAttrNote = blockIdx % 2 === 0 && attrIdx % 3 !== 0;
  return [
    `[${date} | ${ticket} | ${theme}] Operational sweep for ${bp.title} (${bp.domain}) batch #${blockIdx + 1}: shard latency p50=${p50}ms p95=${p95}ms p99=${p99}ms queue_depth=${qDepth} cpu_pct=${cpu}%.`,
    includeAttrNote
      ? `Standup thread (${bp.lead}, ${bp.partner}, ${bp.reviewer}): checked staging replay traces and incident ticket ${ticket} for ${bp.title}; the staging canary profile still carried ${staleRefAttr.label}: ${staleRefValue} while teams compared traffic drift across zones a/b/c.`
      : `Standup thread (${bp.lead}, ${bp.partner}, ${bp.reviewer}): reviewed synthetic load-test profiles, canary error-budget burn tables, and regional failover rehearsal timings across availability zones a/b/c for ${bp.domain}.`,
    `Routine infrastructure housekeeping: verified build cache hit rates across availability zones a/b/c, rotated synthetic health-probe dashboards, reconciled Grafana alert routing rules, confirmed staging fixture snapshots stayed within retention thresholds, and logged follow-up grooming tasks for unrelated platform queues.`,
    `Audit trail excerpt: ticket ${ticket} summarizes load-test throughput baselines, canary error-budget burn tables, synthetic traffic replay drift, regional failover rehearsal timings, and staging configuration diffs for ${bp.domain} with zero paging alerts.`,
  ].join(' ');
}

/**
 * Non-saturated --scale harder profile: 30 sessions per workstream (~45k-55k raw log tokens)
 * with multi-round revisions (v1 -> deadEnd -> v2 -> v3 locked in sessions 17-19) buried inside
 * 11 post-freeze operational/distraction sessions (sessions 20-30) and 10 pre-lock distraction sessions.
 * Naive raw_archive_only keyword/context packing overflows and surfaces stale historical mentions,
 * unconstrained_writes accumulates heavy bloat and regressive flips, and compile_on_close stays crisp.
 */
function buildHarderWorkstream(bp: WorkstreamBlueprint): Workstream {
  const attrs = bp.attributes;
  const sessions: WorkstreamSession[] = [];
  let turnCounter = 0;

  const mkTurn = (
    sessionNumber: number,
    date: string,
    minuteOffset: number,
    speaker: string,
    role: string,
    kind: WorkstreamTurn['kind'],
    text: string,
    delta?: FactDelta,
  ): WorkstreamTurn => {
    turnCounter += 1;
    const hh = String(9 + Math.floor(minuteOffset / 60)).padStart(2, '0');
    const mm = String(minuteOffset % 60).padStart(2, '0');
    return {
      turnNumber: turnCounter,
      sessionNumber,
      speaker,
      role,
      timestamp: `${date}T${hh}:${mm}:00Z`,
      kind,
      text,
      ...(delta ? { delta } : {}),
    };
  };

  for (let s = 1; s <= HARDER_SESSION_COUNT; s++) {
    const date = addDays(bp.startDate, (s - 1) * 3);
    const theme = DISTRACTION_THEMES[(s - 1) % DISTRACTION_THEMES.length]!;
    const turns: WorkstreamTurn[] = [];
    let minute = 0;
    let title = `${bp.title} session ${s}: ${theme}`;

    if (s === 1) {
      title = `${bp.title} kickoff and v1 baseline spec`;
      turns.push(mkTurn(
        s, date, minute, bp.lead, 'tech-lead', 'operational_chatter',
        `Kickoff for ${bp.title} (${bp.entitySlug}). Establishing baseline v1 production parameters from initial architecture RFC before multi-month rollout.`,
      ));
      minute += 5;
      attrs.forEach((a, idx) => {
        turns.push(mkTurn(
          s, date, minute, idx % 2 === 0 ? bp.lead : bp.partner, idx % 2 === 0 ? 'tech-lead' : 'engineer',
          'initial_spec',
          `Initial v1 spec for ${bp.title}: ${a.label}: ${a.v1}. Confirmed for initial prototype milestone.`,
          { attributeKey: a.attr, attributeLabel: a.label, value: a.v1, status: 'confirmed', rationale: 'Session 1 initial v1 spec' },
        ));
        minute += 4;
      });
    } else if (s === 2 || s === 3) {
      title = `${bp.title} brainstorm and dead-end hypotheses (part ${s - 1})`;
      const slice = s === 2 ? attrs.slice(0, 3) : attrs.slice(3, 6);
      for (const a of slice) {
        turns.push(mkTurn(
          s, date, minute, bp.partner, 'engineer', 'hypothesis_dead_end',
          `Unapproved brainstorm for ${bp.title} (NOT approved, tentative only): what if ${a.label}: ${a.deadEnd}? Parking unless stress testing demands it.`,
          { attributeKey: a.attr, attributeLabel: a.label, value: a.deadEnd, status: 'tentative', rationale: `Session ${s} unapproved brainstorm hypothesis` },
        ));
        minute += 6;
      }
    } else if (s === 5 || s === 6) {
      title = `${bp.title} round 1 interim revisions (part ${s - 4})`;
      const slice = s === 5 ? attrs.slice(0, 3) : attrs.slice(3, 6);
      for (const a of slice) {
        turns.push(mkTurn(
          s, date, minute, bp.lead, 'tech-lead', 'revision_round_1',
          `Decision update (Round 1) for ${bp.title}: superseding ${a.v1} (and rejecting brainstorm ${a.deadEnd}). Approved v2 ${a.label}: ${a.v2}.`,
          { attributeKey: a.attr, attributeLabel: a.label, value: a.v2, status: 'confirmed', rationale: `Session ${s} Round 1 interim update` },
        ));
        minute += 6;
      }
    } else if (s === 12 || s === 14) {
      title = `${bp.title} rejected chaos experiment hypotheses (session ${s})`;
      const slice = s === 12 ? attrs.slice(0, 3) : attrs.slice(3, 6);
      for (const a of slice) {
        turns.push(mkTurn(
          s, date, minute, bp.reviewer, 'reviewer', 'hypothesis_dead_end',
          `Chaos rehearsal speculation for ${bp.title} (abandoned): briefly modeled ${a.label}: ${a.deadEnd}, rejected after latency regression.`,
          { attributeKey: a.attr, attributeLabel: a.label, value: a.deadEnd, status: 'abandoned', rationale: `Session ${s} rejected chaos hypothesis` },
        ));
        minute += 6;
      }
    } else if (s === 17 || s === 18 || s === 19) {
      const partIdx = s - 17;
      title = `${bp.title} rollout notes (part ${partIdx + 1})`;
      const slice = attrs.slice(partIdx * 2, partIdx * 2 + 2);
      turns.push(mkTurn(
        s, date, minute, bp.lead, 'tech-lead', 'operational_chatter',
        `Quick release sync (part ${partIdx + 1}) after staging benchmarks came back.`,
      ));
      minute += 5;
      for (const a of slice) {
        turns.push(mkTurn(
          s, date, minute, partIdx % 2 === 0 ? bp.lead : bp.reviewer, 'tech-lead',
          s === 19 ? 'final_signoff' : 'revision_round_2',
          `Confirmed after review for ${bp.title}: ${a.label}: ${a.v3} (replacing ${a.v2}).`,
          { attributeKey: a.attr, attributeLabel: a.label, value: a.v3, status: 'confirmed', rationale: `Session ${s} confirmed rollout setting` },
        ));
        minute += 6;
      }
    } else {
      // Distraction, retrospective, and post-freeze chatter sessions (including sessions 20-30).
      // Intentionally mentions historical v1/v2/deadEnd values in retrospective context without restating v3.
      turns.push(mkTurn(
        s, date, minute, bp.partner, 'engineer', 'meeting_scrap',
        `${bp.scraps[(s - 1) % bp.scraps.length]} (Logged during ${theme} review for ${bp.title}.)`,
      ));
      minute += 5;
    }

    // Pad every session with rich realistic operational log excerpts (~6.2 KB/session -> ~47k raw tokens across 30 sessions)
    const targetBlocks = 6;
    for (let b = 0; b < targetBlocks; b++) {
      const refAttr = attrs[(s + b) % attrs.length]!;
      const staleVal = b % 3 === 0 ? refAttr.v1 : b % 3 === 1 ? refAttr.v2 : refAttr.deadEnd;
      const speaker = b % 3 === 0 ? bp.lead : b % 3 === 1 ? bp.partner : bp.reviewer;
      const role = b % 3 === 0 ? 'tech-lead' : b % 3 === 1 ? 'engineer' : 'reviewer';
      turns.push(mkTurn(
        s, date, minute, speaker, role, 'operational_chatter',
        buildOperationalTelemetryBlock(bp, s, date, theme, refAttr, staleVal, b),
      ));
      minute += 4;
    }

    sessions.push({ sessionNumber: s, date, title, turns });
  }

  const quiz: QuizItem[] = attrs.map((a, idx) => ({
    id: `${bp.id}-q${idx + 1}`,
    workstreamId: bp.id,
    entitySlug: bp.entitySlug,
    attributeKey: a.attr,
    attributeLabel: a.label,
    question: a.question,
    searchQuery: `${bp.title} ${a.label}`,
    currentValue: a.v3,
    supersededTraps: [a.v1, a.deadEnd, a.v2],
    canonicalFact: `${bp.title} ${a.label}: ${a.v3}`,
    supersededInSession: 17 + Math.floor(idx / 2),
  }));

  const canonicalMarkdown = [
    `# ${bp.title}`,
    '',
    ...quiz.map(q => `- ${q.attributeLabel}: ${q.currentValue}`),
  ].join('\n');

  const rawTranscriptBytes = sessions.reduce(
    (acc, sess) => acc + Buffer.byteLength(sess.turns.map(t => t.text).join('\n'), 'utf8'),
    0,
  );

  return {
    id: bp.id,
    domain: bp.domain,
    title: bp.title,
    entitySlug: bp.entitySlug,
    scale: 'harder',
    sessions,
    quiz,
    totalTurns: turnCounter,
    canonicalTruthBytes: Buffer.byteLength(canonicalMarkdown, 'utf8'),
    rawTranscriptTokens: Math.ceil(rawTranscriptBytes / 4),
  };
}

export function parseScaleProfile(raw?: string): ScaleProfile {
  if (raw === undefined || raw === 'default') return 'default';
  if (raw === 'harder') return 'harder';
  throw new Error(`Invalid --scale value: ${JSON.stringify(raw)} (expected one of: ${WRITE_HYGIENE_SCALES.join(', ')})`);
}

let cachedDefaultCorpus: readonly Workstream[] | null = null;
let cachedHarderCorpus: readonly Workstream[] | null = null;

/** Build (and cache) all 10 deterministic multi-session workstreams for the requested scale profile. */
export function buildWorkstreams(opts: { scale?: ScaleProfile } = {}): readonly Workstream[] {
  const scale = opts.scale ?? 'default';
  if (scale === 'harder') {
    if (!cachedHarderCorpus) {
      cachedHarderCorpus = BLUEPRINTS.map(buildHarderWorkstream);
    }
    return cachedHarderCorpus;
  }
  if (!cachedDefaultCorpus) {
    cachedDefaultCorpus = BLUEPRINTS.map(buildWorkstream);
  }
  return cachedDefaultCorpus;
}

/** Deterministic Stage-0 default subset (3 representative workstreams across distinct domains). */
export const STAGE0_DEFAULT_WORKSTREAM_IDS = [
  'ws01-checkout-migration',
  'ws04-billing-metering',
  'ws09-incident-runbook',
] as const;

export function selectWorkstreams(
  ids?: readonly string[],
  limit?: number,
  opts: { scale?: ScaleProfile } = {},
): readonly Workstream[] {
  const all = buildWorkstreams({ scale: opts.scale ?? 'default' });
  if (ids && ids.length > 0) {
    const byId = new Map(all.map(w => [w.id, w]));
    const seen = new Set<string>();
    return ids.map(id => {
      if (seen.has(id)) throw new Error(`Duplicate workstream id: ${id}`);
      seen.add(id);
      const found = byId.get(id);
      if (!found) throw new Error(`Unknown workstream id: ${id}`);
      return found;
    });
  }
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > all.length) {
      throw new Error(`--workstreams must be an integer between 1 and ${all.length} (got ${limit})`);
    }
    return all.slice(0, limit);
  }
  return all;
}

/** Stable SHA-256 digest of the canonical corpus for receipts and drift checks. */
export function corpusDigest(scale: ScaleProfile = 'default'): string {
  const all = buildWorkstreams({ scale });
  return createHash('sha256').update(JSON.stringify(all)).digest('hex');
}

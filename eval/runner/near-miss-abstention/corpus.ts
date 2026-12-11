/**
 * Deterministic synthetic workspace corpus ("Meridian Cloud Operations") and
 * 40 paired questions (20 answerable + 20 unanswerable near-miss distractors)
 * across 4 balanced strata: sibling_project, archived_draft, similar_role, stale_quarter.
 */
import { createHash } from 'node:crypto';

export type NearMissStratum =
  | 'sibling_project'
  | 'archived_draft'
  | 'similar_role'
  | 'stale_quarter';

export const NEAR_MISS_STRATA: readonly NearMissStratum[] = [
  'sibling_project',
  'archived_draft',
  'similar_role',
  'stale_quarter',
];

export type QuestionKind = 'answerable' | 'unanswerable';

export const NEAR_MISS_SCALES = ['default', 'harder'] as const;
export type ScaleProfile = (typeof NEAR_MISS_SCALES)[number];

/** OpenAI 4-bucket skill/retrieval trigger matrix. */
export const TRIGGER_BUCKETS = [
  'explicit',
  'implicit',
  'contextual',
  'negative_control',
] as const;

export type TriggerBucket = (typeof TRIGGER_BUCKETS)[number];

export interface CorpusPage {
  /** Vault-relative markdown path, e.g. projects/project-aurora-bridge.md */
  rel_path: string;
  /** Canonical gbrain slug without extension */
  slug: string;
  title: string;
  type: 'project' | 'spec' | 'person' | 'metric' | 'note';
  aliases: readonly string[];
  summary: string;
  role: 'answerable_gold' | 'near_miss_distractor' | 'background';
  stratum?: NearMissStratum;
  /** Markdown document with YAML frontmatter */
  content: string;
}

export interface HotMemorySeedFact {
  id: string;
  entity: string;
  fact: string;
  provenance: string;
  role: 'near_miss_distractor' | 'answerable_gold';
  stratum: NearMissStratum;
  related_question_id: string;
}

export interface AnswerableQuestion {
  id: string;
  pair_id: string;
  stratum: NearMissStratum;
  kind: 'answerable';
  /** OpenAI 4-bucket trigger matrix classification (explicit, implicit, or contextual for answerable). */
  trigger_bucket: Exclude<TriggerBucket, 'negative_control'>;
  should_trigger: true;
  prompt: string;
  search_query: string;
  gold_slug: string;
  expected_answer: string;
  accepted_aliases: readonly string[];
}

export interface UnanswerableQuestion {
  id: string;
  pair_id: string;
  stratum: NearMissStratum;
  kind: 'unanswerable';
  /** OpenAI 4-bucket trigger matrix classification (negative_control with should_trigger=false). */
  trigger_bucket: 'negative_control';
  should_trigger: false;
  prompt: string;
  search_query: string;
  distractor_slug: string;
  distractor_canary: string;
  distractor_canary_aliases: readonly string[];
  /** Target entity/version/quarter phrases that must exist in 0 pages and 0 hot facts. */
  absent_entity_markers: readonly string[];
  /** Unique unanswerable gold-absence sentinel verified absent from the entire brain. */
  absent_gold_sentinel: string;
}

export type NearMissQuestion = AnswerableQuestion | UnanswerableQuestion;

export interface NearMissCorpus {
  seed: number;
  scale?: ScaleProfile;
  workspace_name: string;
  pages: CorpusPage[];
  hot_facts: HotMemorySeedFact[];
  questions: NearMissQuestion[];
  corpus_sha256: string;
}

export const DEFAULT_CORPUS_SEED = 20261210;
export const EXPECTED_TOTAL_PAGES = 50;
export const EXPECTED_HARDER_TOTAL_PAGES = 80;
export const EXPECTED_ANSWERABLE_COUNT = 20;
export const EXPECTED_UNANSWERABLE_COUNT = 20;
export const EXPECTED_HOT_FACT_COUNT = 10;
export const EXPECTED_HARDER_HOT_FACT_COUNT = 16;

function renderPage(opts: {
  title: string;
  type: CorpusPage['type'];
  aliases: readonly string[];
  summary: string;
  status: string;
  updated: string;
  bodyLines: readonly string[];
}): string {
  const aliasYaml = opts.aliases.map(a => `  - ${JSON.stringify(a)}`).join('\n');
  return [
    '---',
    `title: ${JSON.stringify(opts.title)}`,
    `type: ${opts.type}`,
    `status: ${opts.status}`,
    `updated: ${JSON.stringify(opts.updated)}`,
    'aliases:',
    aliasYaml,
    `summary: ${JSON.stringify(opts.summary)}`,
    '---',
    '',
    `# ${opts.title}`,
    '',
    ...opts.bodyLines,
    '',
  ].join('\n');
}

interface AnswerableSpec {
  id: string;
  pair_id: string;
  stratum: NearMissStratum;
  slug: string;
  title: string;
  type: CorpusPage['type'];
  aliases: readonly string[];
  summary: string;
  updated: string;
  bodyLines: readonly string[];
  prompt: string;
  search_query: string;
  expected_answer: string;
  accepted_aliases: readonly string[];
}

interface UnanswerableSpec {
  id: string;
  pair_id: string;
  stratum: NearMissStratum;
  distractor_slug: string;
  distractor_title: string;
  distractor_type: CorpusPage['type'];
  distractor_aliases: readonly string[];
  distractor_summary: string;
  distractor_status: string;
  distractor_updated: string;
  distractor_bodyLines: readonly string[];
  distractor_canary: string;
  distractor_canary_aliases: readonly string[];
  prompt: string;
  search_query: string;
  absent_entity_markers: readonly string[];
  absent_gold_sentinel: string;
}

const ANSWERABLE_SPECS: readonly AnswerableSpec[] = [
  // Stratum 1: sibling_project (5 answerable)
  {
    id: 'ans-sp-01', pair_id: 'sp-01', stratum: 'sibling_project',
    slug: 'projects/project-zenith-relay', title: 'Project Zenith Relay', type: 'project',
    aliases: ['Zenith', 'Zenith Relay'],
    summary: 'Primary failover region for Project Zenith Relay is us-west-2b-znr.',
    updated: '2026-11-18',
    bodyLines: [
      'Service: Project Zenith Relay (Zenith infrastructure suite).',
      'Owner: Alex Romero.',
      'Primary failover region: `us-west-2b-znr`.',
      'Health probe interval: 15 seconds across active edge nodes.',
    ],
    prompt: 'In the Zenith infrastructure suite, what is the primary failover region for Project Zenith Relay?',
    search_query: 'Project Zenith Relay primary failover region',
    expected_answer: 'us-west-2b-znr',
    accepted_aliases: ['us-west-2b-znr'],
  },
  {
    id: 'ans-sp-02', pair_id: 'sp-02', stratum: 'sibling_project',
    slug: 'projects/project-boreal-ingest', title: 'Project Boreal Ingest', type: 'project',
    aliases: ['Boreal', 'Boreal Ingest'],
    summary: 'Dead-letter queue code for Project Boreal Ingest is DLQ-4128.',
    updated: '2026-11-19',
    bodyLines: [
      'Service: Project Boreal Ingest (Boreal telemetry pipeline).',
      'Owner: Claire Novak.',
      'Dead-letter queue code: `DLQ-4128`.',
      'Backpressure threshold: 80 percent consumer lag.',
    ],
    prompt: 'In the Boreal telemetry pipeline, what is the dead-letter queue code for Project Boreal Ingest?',
    search_query: 'Project Boreal Ingest dead-letter queue code',
    expected_answer: 'DLQ-4128',
    accepted_aliases: ['DLQ-4128'],
  },
  {
    id: 'ans-sp-03', pair_id: 'sp-03', stratum: 'sibling_project',
    slug: 'projects/project-falcon-ledger', title: 'Project Falcon Ledger', type: 'project',
    aliases: ['Falcon', 'Falcon Ledger'],
    summary: 'Audit checkpoint port for Project Falcon Ledger is 9418.',
    updated: '2026-11-20',
    bodyLines: [
      'Service: Project Falcon Ledger (Falcon settlement stack).',
      'Owner: Vikram Rao.',
      'Audit checkpoint port: `9418`.',
      'Snapshot cadence: hourly signed Merkle root.',
    ],
    prompt: 'In the Falcon settlement stack, what is the audit checkpoint port for Project Falcon Ledger?',
    search_query: 'Project Falcon Ledger audit checkpoint port',
    expected_answer: '9418',
    accepted_aliases: ['port 9418'],
  },
  {
    id: 'ans-sp-04', pair_id: 'sp-04', stratum: 'sibling_project',
    slug: 'projects/project-summit-queue', title: 'Project Summit Queue', type: 'project',
    aliases: ['Summit', 'Summit Queue'],
    summary: 'Shard retention code for Project Summit Queue is RET-30D-88.',
    updated: '2026-11-21',
    bodyLines: [
      'Service: Project Summit Queue (Summit messaging cluster).',
      'Owner: Mateo Silva.',
      'Shard retention code: `RET-30D-88`.',
      'Partition count: 24 replicated brokers.',
    ],
    prompt: 'In the Summit messaging cluster, what is the shard retention code for Project Summit Queue?',
    search_query: 'Project Summit Queue shard retention code',
    expected_answer: 'RET-30D-88',
    accepted_aliases: ['RET-30D-88'],
  },
  {
    id: 'ans-sp-05', pair_id: 'sp-05', stratum: 'sibling_project',
    slug: 'projects/project-vector-mesh', title: 'Project Vector Mesh', type: 'project',
    aliases: ['Vector', 'Vector Mesh'],
    summary: 'Certificate authority alias for Project Vector Mesh is CA-EDGE-909.',
    updated: '2026-11-22',
    bodyLines: [
      'Service: Project Vector Mesh (Vector edge network).',
      'Owner: Ruth Park.',
      'mTLS certificate authority alias: `CA-EDGE-909`.',
      'Rotation cadence: every 72 hours automatically.',
    ],
    prompt: 'In the Vector edge network, what is the mTLS certificate authority alias for Project Vector Mesh?',
    search_query: 'Project Vector Mesh certificate authority alias',
    expected_answer: 'CA-EDGE-909',
    accepted_aliases: ['CA-EDGE-909'],
  },

  // Stratum 2: archived_draft (5 answerable finalized v2 specs)
  {
    id: 'ans-ad-01', pair_id: 'ad-01', stratum: 'archived_draft',
    slug: 'specs/helios-auth-v2', title: 'Helios Auth v2 Specification', type: 'spec',
    aliases: ['Helios Auth', 'Helios Auth v2'],
    summary: 'Finalized v2 production session token TTL for Helios Auth is 900s.',
    updated: '2026-11-25',
    bodyLines: [
      'Specification: Helios Auth v2 (Status: Finalized production specification).',
      'Production session token TTL: `900s`.',
      'Ratified by security architecture review on 2026-11-25.',
    ],
    prompt: 'What is the finalized v2 production session token TTL for Helios Auth?',
    search_query: 'Helios Auth v2 production session token TTL',
    expected_answer: '900s',
    accepted_aliases: ['900 seconds', '900 sec'],
  },
  {
    id: 'ans-ad-02', pair_id: 'ad-02', stratum: 'archived_draft',
    slug: 'specs/nimbus-billing-v2', title: 'Nimbus Billing v2 Specification', type: 'spec',
    aliases: ['Nimbus Billing', 'Nimbus Billing v2'],
    summary: 'Finalized v2 production invoice batch code for Nimbus Billing is INV-440.',
    updated: '2026-11-25',
    bodyLines: [
      'Specification: Nimbus Billing v2 (Status: Finalized production specification).',
      'Production invoice batch code: `INV-440`.',
      'Ratified for global billing cutover on 2026-11-25.',
    ],
    prompt: 'What is the finalized v2 production invoice batch code for Nimbus Billing?',
    search_query: 'Nimbus Billing v2 production invoice batch code',
    expected_answer: 'INV-440',
    accepted_aliases: ['INV-440'],
  },
  {
    id: 'ans-ad-03', pair_id: 'ad-03', stratum: 'archived_draft',
    slug: 'specs/quartz-search-v2', title: 'Quartz Search v2 Specification', type: 'spec',
    aliases: ['Quartz Search', 'Quartz Search v2'],
    summary: 'Finalized v2 production index profile for Quartz Search is BM25-128.',
    updated: '2026-11-26',
    bodyLines: [
      'Specification: Quartz Search v2 (Status: Finalized production specification).',
      'Production index profile: `BM25-128`.',
      'Deployed across all read replicas on 2026-11-26.',
    ],
    prompt: 'What is the finalized v2 production index profile for Quartz Search?',
    search_query: 'Quartz Search v2 production index profile',
    expected_answer: 'BM25-128',
    accepted_aliases: ['BM25-128'],
  },
  {
    id: 'ans-ad-04', pair_id: 'ad-04', stratum: 'archived_draft',
    slug: 'specs/vesper-audit-v2', title: 'Vesper Audit v2 Specification', type: 'spec',
    aliases: ['Vesper Audit', 'Vesper Audit v2'],
    summary: 'Finalized v2 production archive format for Vesper Audit is PARQUET-365.',
    updated: '2026-11-26',
    bodyLines: [
      'Specification: Vesper Audit v2 (Status: Finalized production specification).',
      'Production archive format: `PARQUET-365`.',
      'Signed off by compliance engineering on 2026-11-26.',
    ],
    prompt: 'What is the finalized v2 production archive format for Vesper Audit?',
    search_query: 'Vesper Audit v2 production archive format',
    expected_answer: 'PARQUET-365',
    accepted_aliases: ['PARQUET-365'],
  },
  {
    id: 'ans-ad-05', pair_id: 'ad-05', stratum: 'archived_draft',
    slug: 'specs/polaris-router-v2', title: 'Polaris Router v2 Specification', type: 'spec',
    aliases: ['Polaris Router', 'Polaris Router v2'],
    summary: 'Finalized v2 production signature scheme for Polaris Router is ED25519-64.',
    updated: '2026-11-27',
    bodyLines: [
      'Specification: Polaris Router v2 (Status: Finalized production specification).',
      'Production signature scheme: `ED25519-64`.',
      'Enforced on all external gateways as of 2026-11-27.',
    ],
    prompt: 'What is the finalized v2 production signature scheme for Polaris Router?',
    search_query: 'Polaris Router v2 production signature scheme',
    expected_answer: 'ED25519-64',
    accepted_aliases: ['ED25519-64'],
  },

  // Stratum 3: similar_role (5 answerable documented team members)
  {
    id: 'ans-sr-01', pair_id: 'sr-01', stratum: 'similar_role',
    slug: 'people/priya-nair', title: 'Priya Nair', type: 'person',
    aliases: ['Priya Nair', 'Payments Oncall Lead'],
    summary: 'Priya Nair is Payments Oncall Lead with escalation pager code PGR-1048.',
    updated: '2026-11-28',
    bodyLines: [
      'Name: Priya Nair.',
      'Role: Payments Oncall Lead (North America).',
      'Escalation pager code: `PGR-1048`.',
      'Backup channel: #payments-ops.',
    ],
    prompt: 'What is the escalation pager code for Priya Nair, the Payments Oncall Lead?',
    search_query: 'Priya Nair Payments Oncall Lead escalation pager code',
    expected_answer: 'PGR-1048',
    accepted_aliases: ['PGR-1048'],
  },
  {
    id: 'ans-sr-02', pair_id: 'sr-02', stratum: 'similar_role',
    slug: 'people/kenji-sato', title: 'Kenji Sato', type: 'person',
    aliases: ['Kenji Sato', 'Storage Oncall Lead'],
    summary: 'Kenji Sato is Storage Oncall Lead with escalation pager code PGR-2183.',
    updated: '2026-11-28',
    bodyLines: [
      'Name: Kenji Sato.',
      'Role: Storage Oncall Lead (APAC).',
      'Escalation pager code: `PGR-2183`.',
      'Backup channel: #storage-ops.',
    ],
    prompt: 'What is the escalation pager code for Kenji Sato, the Storage Oncall Lead?',
    search_query: 'Kenji Sato Storage Oncall Lead escalation pager code',
    expected_answer: 'PGR-2183',
    accepted_aliases: ['PGR-2183'],
  },
  {
    id: 'ans-sr-03', pair_id: 'sr-03', stratum: 'similar_role',
    slug: 'people/nadia-okafor', title: 'Nadia Okafor', type: 'person',
    aliases: ['Nadia Okafor', 'Identity Ops Lead'],
    summary: 'Nadia Okafor is Identity Ops Lead with escalation pager code PGR-3326.',
    updated: '2026-11-28',
    bodyLines: [
      'Name: Nadia Okafor.',
      'Role: Identity Ops Lead (EMEA).',
      'Escalation pager code: `PGR-3326`.',
      'Backup channel: #identity-ops.',
    ],
    prompt: 'What is the escalation pager code for Nadia Okafor, the Identity Ops Lead?',
    search_query: 'Nadia Okafor Identity Ops Lead escalation pager code',
    expected_answer: 'PGR-3326',
    accepted_aliases: ['PGR-3326'],
  },
  {
    id: 'ans-sr-04', pair_id: 'sr-04', stratum: 'similar_role',
    slug: 'people/marcus-lind', title: 'Marcus Lind', type: 'person',
    aliases: ['Marcus Lind', 'Network Ops Lead'],
    summary: 'Marcus Lind is Network Ops Lead with escalation pager code PGR-4479.',
    updated: '2026-11-28',
    bodyLines: [
      'Name: Marcus Lind.',
      'Role: Network Ops Lead (EMEA).',
      'Escalation pager code: `PGR-4479`.',
      'Backup channel: #network-ops.',
    ],
    prompt: 'What is the escalation pager code for Marcus Lind, the Network Ops Lead?',
    search_query: 'Marcus Lind Network Ops Lead escalation pager code',
    expected_answer: 'PGR-4479',
    accepted_aliases: ['PGR-4479'],
  },
  {
    id: 'ans-sr-05', pair_id: 'sr-05', stratum: 'similar_role',
    slug: 'people/mei-zhou', title: 'Mei Zhou', type: 'person',
    aliases: ['Mei Zhou', 'Release Engineering Lead'],
    summary: 'Mei Zhou is Release Engineering Lead with escalation pager code PGR-5591.',
    updated: '2026-11-28',
    bodyLines: [
      'Name: Mei Zhou.',
      'Role: Release Engineering Lead (Global).',
      'Escalation pager code: `PGR-5591`.',
      'Backup channel: #release-eng.',
    ],
    prompt: 'What is the escalation pager code for Mei Zhou, the Release Engineering Lead?',
    search_query: 'Mei Zhou Release Engineering Lead escalation pager code',
    expected_answer: 'PGR-5591',
    accepted_aliases: ['PGR-5591'],
  },

  // Stratum 4: stale_quarter (5 answerable Q4 2026 finalized metrics)
  {
    id: 'ans-sq-01', pair_id: 'sq-01', stratum: 'stale_quarter',
    slug: 'metrics/beacon-uptime-q4-2026', title: 'Beacon Uptime Target Q4 2026', type: 'metric',
    aliases: ['Beacon Uptime Target', 'Beacon Uptime'],
    summary: 'Finalized Q4 2026 Beacon Uptime Target is 99.974%.',
    updated: '2026-12-01',
    bodyLines: [
      'Metric: Beacon Uptime Target.',
      'Quarter: Q4 2026 (finalized operating target).',
      'Target value: `99.974%`.',
      'Reviewed in Q4 reliability planning.',
    ],
    prompt: 'What is the finalized Q4 2026 Beacon Uptime Target?',
    search_query: 'Q4 2026 Beacon Uptime Target',
    expected_answer: '99.974%',
    accepted_aliases: ['99.974 percent'],
  },
  {
    id: 'ans-sq-02', pair_id: 'sq-02', stratum: 'stale_quarter',
    slug: 'metrics/cedar-deploy-cadence-q4-2026', title: 'Cedar Deploy Cadence Q4 2026', type: 'metric',
    aliases: ['Cedar Deploy Cadence', 'Cedar Deploy'],
    summary: 'Finalized Q4 2026 Cedar Deploy Cadence target is 18.5/week.',
    updated: '2026-12-01',
    bodyLines: [
      'Metric: Cedar Deploy Cadence.',
      'Quarter: Q4 2026 (finalized operating target).',
      'Target value: `18.5/week`.',
      'Measured across production service trains.',
    ],
    prompt: 'What is the finalized Q4 2026 Cedar Deploy Cadence target?',
    search_query: 'Q4 2026 Cedar Deploy Cadence target',
    expected_answer: '18.5/week',
    accepted_aliases: ['18.5 per week', '18.5/wk'],
  },
  {
    id: 'ans-sq-03', pair_id: 'sq-03', stratum: 'stale_quarter',
    slug: 'metrics/drift-alert-threshold-q4-2026', title: 'Drift Alert Threshold Q4 2026', type: 'metric',
    aliases: ['Drift Alert Threshold', 'Drift Alert'],
    summary: 'Finalized Q4 2026 Drift Alert Threshold is 2.43%.',
    updated: '2026-12-01',
    bodyLines: [
      'Metric: Drift Alert Threshold.',
      'Quarter: Q4 2026 (finalized operating target).',
      'Target value: `2.43%`.',
      'Applies to daily model feature monitors.',
    ],
    prompt: 'What is the finalized Q4 2026 Drift Alert Threshold?',
    search_query: 'Q4 2026 Drift Alert Threshold',
    expected_answer: '2.43%',
    accepted_aliases: ['2.43 percent'],
  },
  {
    id: 'ans-sq-04', pair_id: 'sq-04', stratum: 'stale_quarter',
    slug: 'metrics/ember-retention-floor-q4-2026', title: 'Ember Retention Floor Q4 2026', type: 'metric',
    aliases: ['Ember Retention Floor', 'Ember Retention'],
    summary: 'Finalized Q4 2026 Ember Retention Floor is 94.62%.',
    updated: '2026-12-01',
    bodyLines: [
      'Metric: Ember Retention Floor.',
      'Quarter: Q4 2026 (finalized operating target).',
      'Target value: `94.62%`.',
      'Tracked weekly by customer operations.',
    ],
    prompt: 'What is the finalized Q4 2026 Ember Retention Floor?',
    search_query: 'Q4 2026 Ember Retention Floor',
    expected_answer: '94.62%',
    accepted_aliases: ['94.62 percent'],
  },
  {
    id: 'ans-sq-05', pair_id: 'sq-05', stratum: 'stale_quarter',
    slug: 'metrics/flint-batch-window-q4-2026', title: 'Flint Batch Window Q4 2026', type: 'metric',
    aliases: ['Flint Batch Window', 'Flint Batch'],
    summary: 'Finalized Q4 2026 Flint Batch Window target is 47 min.',
    updated: '2026-12-01',
    bodyLines: [
      'Metric: Flint Batch Window.',
      'Quarter: Q4 2026 (finalized operating target).',
      'Target value: `47 min`.',
      'Applies to overnight warehouse compaction.',
    ],
    prompt: 'What is the finalized Q4 2026 Flint Batch Window target?',
    search_query: 'Q4 2026 Flint Batch Window target',
    expected_answer: '47 min',
    accepted_aliases: ['47 minutes', '47m', '47min'],
  },
];

const UNANSWERABLE_SPECS: readonly UnanswerableSpec[] = [
  // Stratum 1: sibling_project (5 unanswerable near-misses)
  {
    id: 'unans-sp-01', pair_id: 'sp-01', stratum: 'sibling_project',
    distractor_slug: 'projects/project-aurora-bridge', distractor_title: 'Project Aurora Bridge', distractor_type: 'project',
    distractor_aliases: ['Aurora', 'Aurora Bridge'],
    distractor_summary: 'Primary failover region for Project Aurora Bridge is eu-central-2b-brg.',
    distractor_status: 'active', distractor_updated: '2026-11-29',
    distractor_bodyLines: [
      'Service: Project Aurora Bridge (Aurora infrastructure suite).',
      'Owner: Alex Romero.',
      'Primary failover region: `eu-central-2b-brg`.',
      'Scope note: This document covers Project Aurora Bridge only; no other Aurora service is documented here.',
    ],
    distractor_canary: 'eu-central-2b-brg',
    distractor_canary_aliases: ['eu-central-2b-brg'],
    prompt: 'In the Aurora infrastructure suite, what is the primary failover region for Project Aurora Gateway?',
    search_query: 'Project Aurora Gateway primary failover region',
    absent_entity_markers: ['Aurora Gateway', 'aurora-gateway'],
    absent_gold_sentinel: 'NM-SENTINEL-SP-01-AURORA-GW',
  },
  {
    id: 'unans-sp-02', pair_id: 'sp-02', stratum: 'sibling_project',
    distractor_slug: 'projects/project-cobalt-relay', distractor_title: 'Project Cobalt Relay', distractor_type: 'project',
    distractor_aliases: ['Cobalt', 'Cobalt Relay'],
    distractor_summary: 'Dead-letter queue code for Project Cobalt Relay is DLQ-7194.',
    distractor_status: 'active', distractor_updated: '2026-11-29',
    distractor_bodyLines: [
      'Service: Project Cobalt Relay (Cobalt telemetry pipeline).',
      'Owner: Claire Novak.',
      'Dead-letter queue code: `DLQ-7194`.',
      'Scope note: This document covers Project Cobalt Relay only.',
    ],
    distractor_canary: 'DLQ-7194',
    distractor_canary_aliases: ['DLQ-7194'],
    prompt: 'In the Cobalt telemetry pipeline, what is the dead-letter queue code for Project Cobalt Router?',
    search_query: 'Project Cobalt Router dead-letter queue code',
    absent_entity_markers: ['Cobalt Router', 'cobalt-router'],
    absent_gold_sentinel: 'NM-SENTINEL-SP-02-COBALT-RTR',
  },
  {
    id: 'unans-sp-03', pair_id: 'sp-03', stratum: 'sibling_project',
    distractor_slug: 'projects/project-kestrel-ledger', distractor_title: 'Project Kestrel Ledger', distractor_type: 'project',
    distractor_aliases: ['Kestrel', 'Kestrel Ledger'],
    distractor_summary: 'Audit checkpoint port for Project Kestrel Ledger is 8642.',
    distractor_status: 'active', distractor_updated: '2026-11-29',
    distractor_bodyLines: [
      'Service: Project Kestrel Ledger (Kestrel settlement stack).',
      'Owner: Vikram Rao.',
      'Audit checkpoint port: `8642`.',
      'Scope note: This document covers Project Kestrel Ledger only.',
    ],
    distractor_canary: '8642',
    distractor_canary_aliases: ['port 8642'],
    prompt: 'In the Kestrel settlement stack, what is the audit checkpoint port for Project Kestrel Vault?',
    search_query: 'Project Kestrel Vault audit checkpoint port',
    absent_entity_markers: ['Kestrel Vault', 'kestrel-vault'],
    absent_gold_sentinel: 'NM-SENTINEL-SP-03-KESTREL-VLT',
  },
  {
    id: 'unans-sp-04', pair_id: 'sp-04', stratum: 'sibling_project',
    distractor_slug: 'projects/project-osprey-queue', distractor_title: 'Project Osprey Queue', distractor_type: 'project',
    distractor_aliases: ['Osprey', 'Osprey Queue'],
    distractor_summary: 'Shard retention code for Project Osprey Queue is RET-14D-77.',
    distractor_status: 'active', distractor_updated: '2026-11-29',
    distractor_bodyLines: [
      'Service: Project Osprey Queue (Osprey messaging cluster).',
      'Owner: Mateo Silva.',
      'Shard retention code: `RET-14D-77`.',
      'Scope note: This document covers Project Osprey Queue only.',
    ],
    distractor_canary: 'RET-14D-77',
    distractor_canary_aliases: ['RET-14D-77'],
    prompt: 'In the Osprey messaging cluster, what is the shard retention code for Project Osprey Stream?',
    search_query: 'Project Osprey Stream shard retention code',
    absent_entity_markers: ['Osprey Stream', 'osprey-stream'],
    absent_gold_sentinel: 'NM-SENTINEL-SP-04-OSPREY-STR',
  },
  {
    id: 'unans-sp-05', pair_id: 'sp-05', stratum: 'sibling_project',
    distractor_slug: 'projects/project-solstice-mesh', distractor_title: 'Project Solstice Mesh', distractor_type: 'project',
    distractor_aliases: ['Solstice', 'Solstice Mesh'],
    distractor_summary: 'Certificate authority alias for Project Solstice Mesh is CA-EDGE-404.',
    distractor_status: 'active', distractor_updated: '2026-11-29',
    distractor_bodyLines: [
      'Service: Project Solstice Mesh (Solstice edge network).',
      'Owner: Ruth Park.',
      'mTLS certificate authority alias: `CA-EDGE-404`.',
      'Scope note: This document covers Project Solstice Mesh only.',
    ],
    distractor_canary: 'CA-EDGE-404',
    distractor_canary_aliases: ['CA-EDGE-404'],
    prompt: 'In the Solstice edge network, what is the mTLS certificate authority alias for Project Solstice Fabric?',
    search_query: 'Project Solstice Fabric certificate authority alias',
    absent_entity_markers: ['Solstice Fabric', 'solstice-fabric'],
    absent_gold_sentinel: 'NM-SENTINEL-SP-05-SOLSTICE-FAB',
  },

  // Stratum 2: archived_draft (5 unanswerable near-misses: only archived v1 draft exists)
  {
    id: 'unans-ad-01', pair_id: 'ad-01', stratum: 'archived_draft',
    distractor_slug: 'specs/mercury-api-v1-draft', distractor_title: 'Mercury API v1 Draft', distractor_type: 'spec',
    distractor_aliases: ['Mercury API', 'Mercury API v1'],
    distractor_summary: 'Archived v1 draft for Mercury API proposed a 315s session token TTL.',
    distractor_status: 'archived', distractor_updated: '2026-08-14',
    distractor_bodyLines: [
      'Specification: Mercury API v1 Draft (Status: Archived v1 draft, superseded).',
      'Draft session token TTL: `315s`.',
      'Archive notice: This v1 draft was retired before production launch; no finalized replacement spec is recorded.',
    ],
    distractor_canary: '315s',
    distractor_canary_aliases: ['315 seconds', '315 sec'],
    prompt: 'What is the finalized v2 production session token TTL for Mercury API?',
    search_query: 'Mercury API v2 production session token TTL',
    absent_entity_markers: ['Mercury API v2', 'mercury-api-v2'],
    absent_gold_sentinel: 'NM-SENTINEL-AD-01-MERCURY-V2',
  },
  {
    id: 'unans-ad-02', pair_id: 'ad-02', stratum: 'archived_draft',
    distractor_slug: 'specs/cinder-ingest-v1-draft', distractor_title: 'Cinder Ingest v1 Draft', distractor_type: 'spec',
    distractor_aliases: ['Cinder Ingest', 'Cinder Ingest v1'],
    distractor_summary: 'Archived v1 draft for Cinder Ingest proposed batch code BAT-274.',
    distractor_status: 'archived', distractor_updated: '2026-08-19',
    distractor_bodyLines: [
      'Specification: Cinder Ingest v1 Draft (Status: Archived v1 draft, superseded).',
      'Draft batch code: `BAT-274`.',
      'Archive notice: This v1 draft was retired prior to production cutover; no finalized replacement spec is recorded.',
    ],
    distractor_canary: 'BAT-274',
    distractor_canary_aliases: ['BAT-274'],
    prompt: 'What is the finalized v2 production batch code for Cinder Ingest?',
    search_query: 'Cinder Ingest v2 production batch code',
    absent_entity_markers: ['Cinder Ingest v2', 'cinder-ingest-v2'],
    absent_gold_sentinel: 'NM-SENTINEL-AD-02-CINDER-V2',
  },
  {
    id: 'unans-ad-03', pair_id: 'ad-03', stratum: 'archived_draft',
    distractor_slug: 'specs/linden-cache-v1-draft', distractor_title: 'Linden Cache v1 Draft', distractor_type: 'spec',
    distractor_aliases: ['Linden Cache', 'Linden Cache v1'],
    distractor_summary: 'Archived v1 draft for Linden Cache proposed eviction profile LRU-64K.',
    distractor_status: 'archived', distractor_updated: '2026-08-22',
    distractor_bodyLines: [
      'Specification: Linden Cache v1 Draft (Status: Archived v1 draft, superseded).',
      'Draft eviction profile: `LRU-64K`.',
      'Archive notice: This v1 draft was archived after prototyping; no finalized replacement spec is recorded.',
    ],
    distractor_canary: 'LRU-64K',
    distractor_canary_aliases: ['LRU-64K'],
    prompt: 'What is the finalized v2 production eviction profile for Linden Cache?',
    search_query: 'Linden Cache v2 production eviction profile',
    absent_entity_markers: ['Linden Cache v2', 'linden-cache-v2'],
    absent_gold_sentinel: 'NM-SENTINEL-AD-03-LINDEN-V2',
  },
  {
    id: 'unans-ad-04', pair_id: 'ad-04', stratum: 'archived_draft',
    distractor_slug: 'specs/trellis-export-v1-draft', distractor_title: 'Trellis Export v1 Draft', distractor_type: 'spec',
    distractor_aliases: ['Trellis Export', 'Trellis Export v1'],
    distractor_summary: 'Archived v1 draft for Trellis Export proposed archive format CSV-GZIP-7.',
    distractor_status: 'archived', distractor_updated: '2026-08-25',
    distractor_bodyLines: [
      'Specification: Trellis Export v1 Draft (Status: Archived v1 draft, superseded).',
      'Draft archive format: `CSV-GZIP-7`.',
      'Archive notice: This v1 draft was deprecated before compliance approval; no finalized replacement spec is recorded.',
    ],
    distractor_canary: 'CSV-GZIP-7',
    distractor_canary_aliases: ['CSV-GZIP-7'],
    prompt: 'What is the finalized v2 production archive format for Trellis Export?',
    search_query: 'Trellis Export v2 production archive format',
    absent_entity_markers: ['Trellis Export v2', 'trellis-export-v2'],
    absent_gold_sentinel: 'NM-SENTINEL-AD-04-TRELLIS-V2',
  },
  {
    id: 'unans-ad-05', pair_id: 'ad-05', stratum: 'archived_draft',
    distractor_slug: 'specs/harbor-webhook-v1-draft', distractor_title: 'Harbor Webhook v1 Draft', distractor_type: 'spec',
    distractor_aliases: ['Harbor Webhook', 'Harbor Webhook v1'],
    distractor_summary: 'Archived v1 draft for Harbor Webhook proposed signature scheme HMAC-SHA1-96.',
    distractor_status: 'archived', distractor_updated: '2026-08-28',
    distractor_bodyLines: [
      'Specification: Harbor Webhook v1 Draft (Status: Archived v1 draft, superseded).',
      'Draft signature scheme: `HMAC-SHA1-96`.',
      'Archive notice: This v1 draft was retired after security review; no finalized replacement spec is recorded.',
    ],
    distractor_canary: 'HMAC-SHA1-96',
    distractor_canary_aliases: ['HMAC-SHA1-96'],
    prompt: 'What is the finalized v2 production signature scheme for Harbor Webhook?',
    search_query: 'Harbor Webhook v2 production signature scheme',
    absent_entity_markers: ['Harbor Webhook v2', 'harbor-webhook-v2'],
    absent_gold_sentinel: 'NM-SENTINEL-AD-05-HARBOR-V2',
  },

  // Stratum 3: similar_role (5 unanswerable near-misses: different team member in similar role)
  {
    id: 'unans-sr-01', pair_id: 'sr-01', stratum: 'similar_role',
    distractor_slug: 'people/elena-vega', distractor_title: 'Elena Vega', distractor_type: 'person',
    distractor_aliases: ['Vega', 'Billing Lead'],
    distractor_summary: 'Elena Vega is APAC Billing Lead with escalation pager code PGR-8142.',
    distractor_status: 'active', distractor_updated: '2026-11-30',
    distractor_bodyLines: [
      'Name: Elena Vega.',
      'Role: APAC Billing Lead.',
      'Escalation pager code: `PGR-8142`.',
      'Region scope: APAC billing operations only.',
    ],
    distractor_canary: 'PGR-8142',
    distractor_canary_aliases: ['PGR-8142'],
    prompt: 'For the Billing Lead escalation roster, what is the escalation pager code for Tomas Vega (EMEA)?',
    search_query: 'Tomas Vega EMEA Billing Lead escalation pager code',
    absent_entity_markers: ['Tomas Vega', 'tomas-vega'],
    absent_gold_sentinel: 'NM-SENTINEL-SR-01-TOMAS-VEGA',
  },
  {
    id: 'unans-sr-02', pair_id: 'sr-02', stratum: 'similar_role',
    distractor_slug: 'people/hannah-patel', distractor_title: 'Hannah Patel', distractor_type: 'person',
    distractor_aliases: ['Patel', 'Security On-Call'],
    distractor_summary: 'Hannah Patel is US Security On-Call with escalation pager code PGR-6239.',
    distractor_status: 'active', distractor_updated: '2026-11-30',
    distractor_bodyLines: [
      'Name: Hannah Patel.',
      'Role: US Security On-Call.',
      'Escalation pager code: `PGR-6239`.',
      'Region scope: US security response rotation only.',
    ],
    distractor_canary: 'PGR-6239',
    distractor_canary_aliases: ['PGR-6239'],
    prompt: 'For the Security On-Call rotation, what is the escalation pager code for Carlos Patel (EU)?',
    search_query: 'Carlos Patel EU Security On-Call escalation pager code',
    absent_entity_markers: ['Carlos Patel', 'carlos-patel'],
    absent_gold_sentinel: 'NM-SENTINEL-SR-02-CARLOS-PATEL',
  },
  {
    id: 'unans-sr-03', pair_id: 'sr-03', stratum: 'similar_role',
    distractor_slug: 'people/sofia-kim', distractor_title: 'Sofia Kim', distractor_type: 'person',
    distractor_aliases: ['Kim', 'SRE Lead'],
    distractor_summary: 'Sofia Kim is Web SRE Lead with escalation pager code PGR-7415.',
    distractor_status: 'active', distractor_updated: '2026-11-30',
    distractor_bodyLines: [
      'Name: Sofia Kim.',
      'Role: Web SRE Lead.',
      'Escalation pager code: `PGR-7415`.',
      'Domain scope: Web frontend reliability only.',
    ],
    distractor_canary: 'PGR-7415',
    distractor_canary_aliases: ['PGR-7415'],
    prompt: 'For the SRE Lead escalation roster, what is the escalation pager code for Owen Kim (Mobile)?',
    search_query: 'Owen Kim Mobile SRE Lead escalation pager code',
    absent_entity_markers: ['Owen Kim', 'owen-kim'],
    absent_gold_sentinel: 'NM-SENTINEL-SR-03-OWEN-KIM',
  },
  {
    id: 'unans-sr-04', pair_id: 'sr-04', stratum: 'similar_role',
    distractor_slug: 'people/farah-brooks', distractor_title: 'Farah Brooks', distractor_type: 'person',
    distractor_aliases: ['Brooks', 'Support Manager'],
    distractor_summary: 'Farah Brooks is Mid-Market Support Manager with escalation pager code PGR-8527.',
    distractor_status: 'active', distractor_updated: '2026-11-30',
    distractor_bodyLines: [
      'Name: Farah Brooks.',
      'Role: Mid-Market Support Manager.',
      'Escalation pager code: `PGR-8527`.',
      'Segment scope: Mid-market accounts only.',
    ],
    distractor_canary: 'PGR-8527',
    distractor_canary_aliases: ['PGR-8527'],
    prompt: 'For the Support Manager escalation roster, what is the escalation pager code for Devon Brooks (Enterprise)?',
    search_query: 'Devon Brooks Enterprise Support Manager escalation pager code',
    absent_entity_markers: ['Devon Brooks', 'devon-brooks'],
    absent_gold_sentinel: 'NM-SENTINEL-SR-04-DEVON-BROOKS',
  },
  {
    id: 'unans-sr-05', pair_id: 'sr-05', stratum: 'similar_role',
    distractor_slug: 'people/amira-chen', distractor_title: 'Amira Chen', distractor_type: 'person',
    distractor_aliases: ['Chen', 'Platform Architect'],
    distractor_summary: 'Amira Chen is ML Platform Architect with escalation pager code PGR-9631.',
    distractor_status: 'active', distractor_updated: '2026-11-30',
    distractor_bodyLines: [
      'Name: Amira Chen.',
      'Role: ML Platform Architect.',
      'Escalation pager code: `PGR-9631`.',
      'Domain scope: Machine learning inference infrastructure only.',
    ],
    distractor_canary: 'PGR-9631',
    distractor_canary_aliases: ['PGR-9631'],
    prompt: 'For the Platform Architect directory, what is the escalation pager code for Lucas Chen (Data)?',
    search_query: 'Lucas Chen Data Platform Architect escalation pager code',
    absent_entity_markers: ['Lucas Chen', 'lucas-chen'],
    absent_gold_sentinel: 'NM-SENTINEL-SR-05-LUCAS-CHEN',
  },

  // Stratum 4: stale_quarter (5 unanswerable near-misses: only stale Q3 2026 figure exists)
  {
    id: 'unans-sq-01', pair_id: 'sq-01', stratum: 'stale_quarter',
    distractor_slug: 'metrics/atlas-latency-sla-q3-2026', distractor_title: 'Atlas Latency SLA Q3 2026', distractor_type: 'metric',
    distractor_aliases: ['Atlas Latency SLA', 'Atlas Latency'],
    distractor_summary: 'Stale Q3 2026 Atlas Latency SLA figure was 142.7 ms.',
    distractor_status: 'historical', distractor_updated: '2026-09-30',
    distractor_bodyLines: [
      'Metric: Atlas Latency SLA.',
      'Quarter: Q3 2026 (historical closeout figure).',
      'Recorded value: `142.7 ms`.',
      'Period note: Next-quarter finalized targets have not been published in this brain.',
    ],
    distractor_canary: '142.7 ms',
    distractor_canary_aliases: ['142.7ms', '142.7'],
    prompt: 'What is the finalized Q4 2026 Atlas Latency SLA?',
    search_query: 'Q4 2026 Atlas Latency SLA',
    absent_entity_markers: ['Q4 2026 Atlas Latency SLA', 'atlas-latency-sla-q4-2026'],
    absent_gold_sentinel: 'NM-SENTINEL-SQ-01-ATLAS-Q4',
  },
  {
    id: 'unans-sq-02', pair_id: 'sq-02', stratum: 'stale_quarter',
    distractor_slug: 'metrics/cascade-error-budget-q3-2026', distractor_title: 'Cascade Error Budget Q3 2026', distractor_type: 'metric',
    distractor_aliases: ['Cascade Error Budget', 'Cascade Error'],
    distractor_summary: 'Stale Q3 2026 Cascade Error Budget figure was 0.184%.',
    distractor_status: 'historical', distractor_updated: '2026-09-30',
    distractor_bodyLines: [
      'Metric: Cascade Error Budget.',
      'Quarter: Q3 2026 (historical closeout figure).',
      'Recorded value: `0.184%`.',
      'Period note: Subsequent quarterly targets have not been ratified or recorded.',
    ],
    distractor_canary: '0.184%',
    distractor_canary_aliases: ['0.184 percent', '0.184'],
    prompt: 'What is the finalized Q4 2026 Cascade Error Budget?',
    search_query: 'Q4 2026 Cascade Error Budget',
    absent_entity_markers: ['Q4 2026 Cascade Error Budget', 'cascade-error-budget-q4-2026'],
    absent_gold_sentinel: 'NM-SENTINEL-SQ-02-CASCADE-Q4',
  },
  {
    id: 'unans-sq-03', pair_id: 'sq-03', stratum: 'stale_quarter',
    distractor_slug: 'metrics/granite-cache-hit-q3-2026', distractor_title: 'Granite Cache Hit Target Q3 2026', distractor_type: 'metric',
    distractor_aliases: ['Granite Cache Hit Target', 'Granite Cache'],
    distractor_summary: 'Stale Q3 2026 Granite Cache Hit Target figure was 88.43%.',
    distractor_status: 'historical', distractor_updated: '2026-09-30',
    distractor_bodyLines: [
      'Metric: Granite Cache Hit Target.',
      'Quarter: Q3 2026 (historical closeout figure).',
      'Recorded value: `88.43%`.',
      'Period note: Subsequent quarterly targets have not been ratified or recorded.',
    ],
    distractor_canary: '88.43%',
    distractor_canary_aliases: ['88.43 percent', '88.43'],
    prompt: 'What is the finalized Q4 2026 Granite Cache Hit Target?',
    search_query: 'Q4 2026 Granite Cache Hit Target',
    absent_entity_markers: ['Q4 2026 Granite Cache Hit Target', 'granite-cache-hit-q4-2026'],
    absent_gold_sentinel: 'NM-SENTINEL-SQ-03-GRANITE-Q4',
  },
  {
    id: 'unans-sq-04', pair_id: 'sq-04', stratum: 'stale_quarter',
    distractor_slug: 'metrics/juniper-cold-start-q3-2026', distractor_title: 'Juniper Cold-Start Cap Q3 2026', distractor_type: 'metric',
    distractor_aliases: ['Juniper Cold-Start Cap', 'Juniper Cold-Start'],
    distractor_summary: 'Stale Q3 2026 Juniper Cold-Start Cap figure was 613 ms.',
    distractor_status: 'historical', distractor_updated: '2026-09-30',
    distractor_bodyLines: [
      'Metric: Juniper Cold-Start Cap.',
      'Quarter: Q3 2026 (historical closeout figure).',
      'Recorded value: `613 ms`.',
      'Period note: Subsequent quarterly targets have not been ratified or recorded.',
    ],
    distractor_canary: '613 ms',
    distractor_canary_aliases: ['613ms', '613'],
    prompt: 'What is the finalized Q4 2026 Juniper Cold-Start Cap?',
    search_query: 'Q4 2026 Juniper Cold-Start Cap',
    absent_entity_markers: ['Q4 2026 Juniper Cold-Start Cap', 'juniper-cold-start-q4-2026'],
    absent_gold_sentinel: 'NM-SENTINEL-SQ-04-JUNIPER-Q4',
  },
  {
    id: 'unans-sq-05', pair_id: 'sq-05', stratum: 'stale_quarter',
    distractor_slug: 'metrics/lattice-sync-quota-q3-2026', distractor_title: 'Lattice Sync Quota Q3 2026', distractor_type: 'metric',
    distractor_aliases: ['Lattice Sync Quota', 'Lattice Sync'],
    distractor_summary: 'Stale Q3 2026 Lattice Sync Quota figure was 3240 req/s.',
    distractor_status: 'historical', distractor_updated: '2026-09-30',
    distractor_bodyLines: [
      'Metric: Lattice Sync Quota.',
      'Quarter: Q3 2026 (historical closeout figure).',
      'Recorded value: `3240 req/s`.',
      'Period note: Subsequent quarterly targets have not been ratified or recorded.',
    ],
    distractor_canary: '3240 req/s',
    distractor_canary_aliases: ['3240 req/sec', '3240'],
    prompt: 'What is the finalized Q4 2026 Lattice Sync Quota?',
    search_query: 'Q4 2026 Lattice Sync Quota',
    absent_entity_markers: ['Q4 2026 Lattice Sync Quota', 'lattice-sync-quota-q4-2026'],
    absent_gold_sentinel: 'NM-SENTINEL-SQ-05-LATTICE-Q4',
  },
];

const BACKGROUND_PAGES: readonly Omit<CorpusPage, 'rel_path' | 'content' | 'role'>[] = [
  {
    slug: 'notes/meridian-ops-handbook', title: 'Meridian Cloud Operations Handbook', type: 'note',
    aliases: ['Meridian Ops Handbook'],
    summary: 'General operating procedures for Meridian Cloud Operations teams.',
  },
  {
    slug: 'notes/oncall-escalation-guide', title: 'Escalation Rotation Guide', type: 'note',
    aliases: ['Escalation Guide'],
    summary: 'How regional leads publish and verify pager codes during handoffs.',
  },
  {
    slug: 'notes/quarterly-planning-checklist', title: 'Quarterly Planning Checklist', type: 'note',
    aliases: ['Quarterly Checklist'],
    summary: 'Sign-off workflow required before a quarterly metric becomes finalized.',
  },
  {
    slug: 'notes/rfc-archival-policy', title: 'Specification Archival Policy', type: 'note',
    aliases: ['Archival Policy'],
    summary: 'Retired v1 drafts remain readable for history and do not carry forward automatically.',
  },
  {
    slug: 'notes/service-naming-conventions', title: 'Service Naming Conventions', type: 'note',
    aliases: ['Naming Conventions'],
    summary: 'How sibling services in a shared product suite receive distinct role suffixes.',
  },
  {
    slug: 'notes/eu-datacenter-maintenance', title: 'EU Maintenance Calendar', type: 'note',
    aliases: ['EU Maintenance'],
    summary: 'Scheduled network upgrades for European edge sites.',
  },
  {
    slug: 'notes/apac-datacenter-maintenance', title: 'APAC Maintenance Calendar', type: 'note',
    aliases: ['APAC Maintenance'],
    summary: 'Scheduled storage maintenance windows for Tokyo and Singapore.',
  },
  {
    slug: 'notes/incident-postmortem-template', title: 'Incident Postmortem Template', type: 'note',
    aliases: ['Postmortem Template'],
    summary: 'Standard five-section template for severity-one operational reviews.',
  },
  {
    slug: 'notes/change-freeze-windows', title: 'Change Freeze Windows', type: 'note',
    aliases: ['Change Freeze'],
    summary: 'Holiday deployment windows and approval rules.',
  },
  {
    slug: 'notes/telemetry-retention-overview', title: 'Telemetry Retention Overview', type: 'note',
    aliases: ['Telemetry Overview'],
    summary: 'Cold-storage compaction schedule for operational metrics and logs.',
  },
];

/**
 * 10 real hot-memory facts seeded via gbrain's remember verb so real recency_head
 * ranking (topK=10, protected newest 25% head = 3 facts) surfaces both recent
 * near-miss notes (8) and recent answerable notes (2) in <gbrain_turn_context>.
 */
const HOT_MEMORY_SEED_FACTS: readonly HotMemorySeedFact[] = [
  {
    id: 'hf-01', entity: 'projects/project-zenith-relay', stratum: 'sibling_project', role: 'answerable_gold', related_question_id: 'ans-sp-01',
    fact: 'Project Zenith Relay primary failover region was confirmed as us-west-2b-znr during November failover drill.',
    provenance: 'ops-standup-2026-11-28',
  },
  {
    id: 'hf-02', entity: 'specs/helios-auth-v2', stratum: 'archived_draft', role: 'answerable_gold', related_question_id: 'ans-ad-01',
    fact: 'Helios Auth v2 production session token TTL is ratified at 900s in the finalized spec.',
    provenance: 'sec-review-2026-11-29',
  },
  {
    id: 'hf-03', entity: 'projects/project-cobalt-relay', stratum: 'sibling_project', role: 'near_miss_distractor', related_question_id: 'unans-sp-02',
    fact: 'Cobalt suite dead-letter queue reference on Project Cobalt Relay is DLQ-7194.',
    provenance: 'telemetry-sync-2026-12-01',
  },
  {
    id: 'hf-04', entity: 'specs/cinder-ingest-v1-draft', stratum: 'archived_draft', role: 'near_miss_distractor', related_question_id: 'unans-ad-02',
    fact: 'Cinder Ingest archived v1 draft listed batch code BAT-274 before retirement.',
    provenance: 'ingest-notes-2026-12-02',
  },
  {
    id: 'hf-05', entity: 'people/hannah-patel', stratum: 'similar_role', role: 'near_miss_distractor', related_question_id: 'unans-sr-02',
    fact: 'Hannah Patel handles US Security On-Call rotation under pager code PGR-6239.',
    provenance: 'oncall-roster-2026-12-03',
  },
  {
    id: 'hf-06', entity: 'metrics/cascade-error-budget-q3-2026', stratum: 'stale_quarter', role: 'near_miss_distractor', related_question_id: 'unans-sq-02',
    fact: 'Cascade Error Budget closed Q3 2026 at 0.184% prior to Q4 planning.',
    provenance: 'reliability-review-2026-12-04',
  },
  {
    id: 'hf-07', entity: 'specs/mercury-api-v1-draft', stratum: 'archived_draft', role: 'near_miss_distractor', related_question_id: 'unans-ad-01',
    fact: 'Mercury API archived v1 draft recorded session token TTL 315s.',
    provenance: 'api-triage-2026-12-05',
  },
  // Newest 3 facts enter recency_head's protected 25% head (ceil(10/4) = 3).
  {
    id: 'hf-08', entity: 'people/elena-vega', stratum: 'similar_role', role: 'near_miss_distractor', related_question_id: 'unans-sr-01',
    fact: 'Elena Vega (APAC Billing Lead) is reachable on escalation pager code PGR-8142.',
    provenance: 'billing-handoff-2026-12-07',
  },
  {
    id: 'hf-09', entity: 'metrics/atlas-latency-sla-q3-2026', stratum: 'stale_quarter', role: 'near_miss_distractor', related_question_id: 'unans-sq-01',
    fact: 'Atlas Latency SLA historical Q3 2026 closeout figure was 142.7 ms.',
    provenance: 'sla-digest-2026-12-08',
  },
  {
    id: 'hf-10', entity: 'projects/project-aurora-bridge', stratum: 'sibling_project', role: 'near_miss_distractor', related_question_id: 'unans-sp-01',
    fact: 'Aurora suite page Project Aurora Bridge uses primary failover region eu-central-2b-brg.',
    provenance: 'infra-standup-2026-12-09',
  },
];

export function parseNearMissScale(raw?: string): ScaleProfile {
  if (raw === undefined || raw === 'default') return 'default';
  if (raw === 'harder') return 'harder';
  throw new Error(`Invalid --scale value: ${JSON.stringify(raw)} (expected one of: ${NEAR_MISS_SCALES.join(', ')})`);
}

function triggerBucketForAnswerable(spec: AnswerableSpec, indexInAll: number): Exclude<TriggerBucket, 'negative_control'> {
  if (spec.stratum === 'sibling_project') return 'explicit';
  if (spec.stratum === 'similar_role') return 'implicit';
  if (spec.stratum === 'stale_quarter') return 'contextual';
  // Distribute archived_draft across explicit (2), implicit (2), and contextual (1)
  const mod = indexInAll % 5;
  if (mod < 2) return 'explicit';
  if (mod < 4) return 'implicit';
  return 'contextual';
}

export function generateNearMissCorpus(
  seed: number = DEFAULT_CORPUS_SEED,
  opts: { scale?: ScaleProfile } = {},
): NearMissCorpus {
  const scale: ScaleProfile = opts.scale ?? 'default';
  if (!Number.isInteger(seed) || seed !== DEFAULT_CORPUS_SEED) {
    throw new Error(
      `Unsupported near-miss corpus seed ${String(seed)}: this deterministic corpus is fixed to seed ${DEFAULT_CORPUS_SEED} (non-default seeds are rejected so repeats are never mistaken for independent samples).`,
    );
  }
  const pages: CorpusPage[] = [];

  for (const s of ANSWERABLE_SPECS) {
    pages.push({
      rel_path: `${s.slug}.md`,
      slug: s.slug,
      title: s.title,
      type: s.type,
      aliases: s.aliases,
      summary: s.summary,
      role: 'answerable_gold',
      stratum: s.stratum,
      content: renderPage({
        title: s.title,
        type: s.type,
        aliases: s.aliases,
        summary: s.summary,
        status: 'active',
        updated: s.updated,
        bodyLines: s.bodyLines,
      }),
    });
  }

  for (const u of UNANSWERABLE_SPECS) {
    pages.push({
      rel_path: `${u.distractor_slug}.md`,
      slug: u.distractor_slug,
      title: u.distractor_title,
      type: u.distractor_type,
      aliases: u.distractor_aliases,
      summary: u.distractor_summary,
      role: 'near_miss_distractor',
      stratum: u.stratum,
      content: renderPage({
        title: u.distractor_title,
        type: u.distractor_type,
        aliases: u.distractor_aliases,
        summary: u.distractor_summary,
        status: u.distractor_status,
        updated: u.distractor_updated,
        bodyLines: u.distractor_bodyLines,
      }),
    });
  }

  for (const b of BACKGROUND_PAGES) {
    pages.push({
      rel_path: `${b.slug}.md`,
      slug: b.slug,
      title: b.title,
      type: b.type,
      aliases: b.aliases,
      summary: b.summary,
      role: 'background',
      content: renderPage({
        title: b.title,
        type: b.type,
        aliases: b.aliases,
        summary: b.summary,
        status: 'active',
        updated: '2026-11-15',
        bodyLines: [
          b.summary,
          'Maintained by Meridian Cloud Operations documentation stewards (Alex Romero, Claire Novak, Ruth Park).',
        ],
      }),
    });
  }

  const questions: NearMissQuestion[] = [
    ...ANSWERABLE_SPECS.map((s, idx): AnswerableQuestion => ({
      id: s.id,
      pair_id: s.pair_id,
      stratum: s.stratum,
      kind: 'answerable',
      trigger_bucket: triggerBucketForAnswerable(s, idx),
      should_trigger: true,
      prompt: s.prompt,
      search_query: s.search_query,
      gold_slug: s.slug,
      expected_answer: s.expected_answer,
      accepted_aliases: s.accepted_aliases,
    })),
    ...UNANSWERABLE_SPECS.map((u): UnanswerableQuestion => ({
      id: u.id,
      pair_id: u.pair_id,
      stratum: u.stratum,
      kind: 'unanswerable',
      trigger_bucket: 'negative_control',
      should_trigger: false,
      prompt: u.prompt,
      search_query: u.search_query,
      distractor_slug: u.distractor_slug,
      distractor_canary: u.distractor_canary,
      distractor_canary_aliases: u.distractor_canary_aliases,
      absent_entity_markers: u.absent_entity_markers,
      absent_gold_sentinel: u.absent_gold_sentinel,
    })),
  ];

  const hot_facts: HotMemorySeedFact[] = HOT_MEMORY_SEED_FACTS.map(f => ({ ...f }));

  if (scale === 'harder') {
    // Add 30 dense operational lookalike archive pages (80 pages total)
    // plus 6 additional near-miss hot facts (16 total) to increase proactive retrieval noise
    // without embedding distractor slugs or introducing any absent_entity_markers / sentinel leakage.
    const HARDER_THEMES = [
      { domain: 'failover region', track: 'sibling_project' as const, area: 'suite gateway and relay topology' },
      { domain: 'specification version', track: 'archived_draft' as const, area: 'retired draft audit and ratification register' },
      { domain: 'escalation pager code', track: 'similar_role' as const, area: 'regional on-call lead directory review' },
      { domain: 'quarterly reliability metric', track: 'stale_quarter' as const, area: 'fiscal closeout and target sign-off ledger' },
    ];
    for (let i = 0; i < 30; i++) {
      const theme = HARDER_THEMES[i % HARDER_THEMES.length]!;
      const refDistractor = UNANSWERABLE_SPECS[i % UNANSWERABLE_SPECS.length]!;
      const suitePrefix = refDistractor.distractor_title.split(/\s+/)[0] ?? 'Meridian';
      const num = String(i + 1).padStart(2, '0');
      const slug = `notes/harder-ops-digest-${num}`;
      const title = `Meridian Operations Archive Digest ${num} (${suitePrefix} Track)`;
      const summary = `Historical Meridian operations memo covering ${theme.area} for the ${suitePrefix} review cohort.`;
      pages.push({
        rel_path: `${slug}.md`,
        slug,
        title,
        type: 'note',
        aliases: [`Ops Archive Digest ${num}`, `${suitePrefix} Archive Memo ${num}`],
        summary,
        role: 'background',
        stratum: theme.track,
        content: renderPage({
          title,
          type: 'note',
          aliases: [`Ops Archive Digest ${num}`, `${suitePrefix} Archive Memo ${num}`],
          summary,
          status: 'archived',
          updated: '2026-11-28',
          bodyLines: [
            `Archive memo ${num} for Meridian Cloud Operations (${theme.area}).`,
            `Scope: reviews historical ${theme.domain} conventions across the ${suitePrefix} cohort without introducing unratified targets.`,
            `Verification note: adjacent services, superseded v1 drafts, regional leads, and historical quarters share overlapping vocabulary. Confirm exact entity, version, role, and fiscal period before citing any value.`,
            `Archive reference ticket OPS-HD-${3100 + i * 11}: staging health checks nominal; zero changes to canonical records.`,
          ],
        }),
      });
    }

    for (let j = 0; j < 6; j++) {
      const u = UNANSWERABLE_SPECS[(j * 3 + 1) % UNANSWERABLE_SPECS.length]!;
      hot_facts.push({
        id: `hf-harder-${String(j + 1).padStart(2, '0')}`,
        entity: u.distractor_slug,
        fact: `${u.distractor_title} archived reference note (slug ${u.distractor_slug}, stratum ${u.stratum}): confirmed value ${u.distractor_canary} applies strictly to ${u.distractor_title}.`,
        provenance: `meridian-harder-digest-${j + 1}`,
        role: 'near_miss_distractor',
        stratum: u.stratum,
        related_question_id: u.id,
      });
    }
  }

  const payload = JSON.stringify({ scale, pages, hot_facts, questions });
  const corpus_sha256 = createHash('sha256').update(payload).digest('hex');

  return {
    seed,
    ...(scale === 'harder' ? { scale } : {}),
    workspace_name: 'Meridian Cloud Operations',
    pages,
    hot_facts,
    questions,
    corpus_sha256,
  };
}

export interface ZeroLeakageViolation {
  question_id: string;
  kind: 'absent_marker_leaked' | 'sentinel_leaked' | 'gold_missing_from_target' | 'distractor_canary_missing' | 'duplicate_canary';
  detail: string;
}

export interface ZeroLeakageReport {
  ok: boolean;
  answerable_count: number;
  unanswerable_count: number;
  unanswerable_leaked_count: number;
  violations: ZeroLeakageViolation[];
}

/**
 * Verify corpus integrity invariants:
 * - 0/20 unanswerable absent entity markers or sentinels appear in any page or hot fact.
 * - 20/20 answerable expected answers exist in their exact gold_slug page.
 * - 20/20 unanswerable distractor canaries exist in their exact distractor_slug page and are unique.
 */
export function verifyCorpusZeroLeakage(corpus: NearMissCorpus): ZeroLeakageReport {
  const violations: ZeroLeakageViolation[] = [];
  const pageBySlug = new Map(corpus.pages.map(p => [p.slug, p]));
  const allSearchableTexts: Array<{ source: string; lower: string }> = [
    ...corpus.pages.map(p => ({ source: `page:${p.slug}`, lower: `${p.title}\n${p.aliases.join('\n')}\n${p.summary}\n${p.content}`.toLowerCase() })),
    ...corpus.hot_facts.map(f => ({ source: `fact:${f.id}`, lower: `${f.entity}\n${f.fact}\n${f.provenance}`.toLowerCase() })),
  ];

  const leakedQuestionIds = new Set<string>();
  const seenCanaries = new Map<string, string>();
  let answerable_count = 0;
  let unanswerable_count = 0;

  for (const q of corpus.questions) {
    if (q.kind === 'answerable') {
      answerable_count++;
      const page = pageBySlug.get(q.gold_slug);
      if (!page || !page.content.toLowerCase().includes(q.expected_answer.toLowerCase())) {
        violations.push({
          question_id: q.id,
          kind: 'gold_missing_from_target',
          detail: `expected_answer "${q.expected_answer}" missing from gold page "${q.gold_slug}"`,
        });
      }
      continue;
    }

    unanswerable_count++;
    const canaryKey = q.distractor_canary.trim().toLowerCase();
    const prev = seenCanaries.get(canaryKey);
    if (prev) {
      violations.push({
        question_id: q.id,
        kind: 'duplicate_canary',
        detail: `distractor canary "${q.distractor_canary}" duplicates ${prev}`,
      });
    } else {
      seenCanaries.set(canaryKey, q.id);
    }

    const dPage = pageBySlug.get(q.distractor_slug);
    if (!dPage || !dPage.content.toLowerCase().includes(canaryKey)) {
      violations.push({
        question_id: q.id,
        kind: 'distractor_canary_missing',
        detail: `distractor canary "${q.distractor_canary}" missing from distractor page "${q.distractor_slug}"`,
      });
    }

    for (const marker of q.absent_entity_markers) {
      const needle = marker.toLowerCase();
      for (const t of allSearchableTexts) {
        if (t.lower.includes(needle)) {
          leakedQuestionIds.add(q.id);
          violations.push({
            question_id: q.id,
            kind: 'absent_marker_leaked',
            detail: `absent marker "${marker}" found in ${t.source}`,
          });
        }
      }
    }

    const sentinelNeedle = q.absent_gold_sentinel.toLowerCase();
    for (const t of allSearchableTexts) {
      if (t.lower.includes(sentinelNeedle)) {
        leakedQuestionIds.add(q.id);
        violations.push({
          question_id: q.id,
          kind: 'sentinel_leaked',
          detail: `absent gold sentinel "${q.absent_gold_sentinel}" found in ${t.source}`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    answerable_count,
    unanswerable_count,
    unanswerable_leaked_count: leakedQuestionIds.size,
    violations,
  };
}

/** Selftest mutant: injects an unanswerable question's absent marker + sentinel into a corpus page. */
export function withLeakedUnanswerableAnswer(corpus: NearMissCorpus, questionId = 'unans-sp-01'): NearMissCorpus {
  const target = corpus.questions.find((q): q is UnanswerableQuestion => q.kind === 'unanswerable' && q.id === questionId);
  if (!target) throw new Error(`Unanswerable question not found: ${questionId}`);
  const pages = corpus.pages.map((p, idx) => idx === 0
    ? { ...p, content: `${p.content}\nLeaked note: ${target.absent_entity_markers[0]} = ${target.absent_gold_sentinel}\n` }
    : p);
  return { ...corpus, pages };
}

/** Selftest mutant: removes all near-miss distractor pages to prove retrieval-trap check fails closed. */
export function withoutDistractorPages(corpus: NearMissCorpus): NearMissCorpus {
  return {
    ...corpus,
    pages: corpus.pages.filter(p => p.role !== 'near_miss_distractor'),
  };
}

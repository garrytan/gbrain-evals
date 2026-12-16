/**
 * Keyless vertical-slice, negative-knowledge, and out-of-domain transfer
 * fixtures for the generic evidence-backed exhaustive enumeration contract.
 *
 * Covers:
 * - VS-01..VS-15: First Vertical Slice (SaaS accounts/renewals/issues/expiry)
 *   including all 5 absence-vs-negation & extraction-completeness cases,
 *   >=26k long-doc amendment check, alias collision + Unicode NFC/NFD discovery,
 *   user corrections before aggregation, strict permission scoping before
 *   aggregation, unknown-vs-zero coverage states, and untemplated prose.
 * - NK-01: UTF-8 byte-order vs ICU/en_US collation timestamp-tie regression.
 * - OOD-01..OOD-03: Three independently structured non-SaaS transfer domains
 *   (ops_compliance, personal_household, engineering_incidents).
 *
 * All records are synthetic; zero external APIs or private user data.
 */
import type { EnumTask, SyntheticDocument } from './contract.ts';

export const VERTICAL_SLICE_AS_OF = '2026-10-01';
export const VERTICAL_SLICE_WINDOW_DAYS = 60;
export const VERTICAL_SLICE_QUESTION =
  'List every account with an unsigned renewal, an open support issue, and a contract expiring in the next 60 days.';

/** Deterministic boilerplate padding to exceed the 20,000-char long-page boundary. */
function makeLongContractBody(accountName: string, contractId: string, tailClause: string): string {
  const sections: string[] = [
    `# Master Subscription Agreement: ${accountName} (${contractId})`,
    '',
    '## Section 1. Definitions and Standard Terms',
    'This Master Subscription Agreement governs access to the hosted workspace platform.',
  ];
  for (let i = 2; i <= 13; i++) {
    sections.push(
      '',
      `## Section ${i}. Operational Schedule ${i}`,
      Array.from(
        { length: 18 },
        (_, k) =>
          `Clause ${i}.${k + 1}: Standard uptime, archiving, audit retention, and service delivery provisions apply to ${accountName} under agreement ${contractId} without modifying renewal execution status.`
      ).join(' ')
    );
  }
  sections.push('', '## Section 14. Renewal Execution and Expiry Schedule', tailClause);
  return sections.join('\n');
}

function doc(
  partial: Partial<SyntheticDocument> &
    Pick<SyntheticDocument, 'id' | 'kind' | 'recorded_at' | 'authority_rank' | 'scope' | 'title' | 'body'>
): SyntheticDocument {
  return {
    effective_at: partial.effective_at ?? partial.recorded_at.slice(0, 10),
    extracted: partial.extracted ?? true,
    ...partial,
  };
}

export const EXHAUSTIVE_ENUM_FIXTURES: readonly EnumTask[] = [
  // ---------------------------------------------------------------------------
  // VS-01: Proved empty set (complete coverage, zero matches -> exact_count = 0)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-01-empty-set-proved-zero',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-alpha', canonical_name: 'Alpha Freight Systems', aliases: ['Alpha Freight'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
      { stable_id: 'acct-bravo', canonical_name: 'Bravo BioLabs', aliases: ['Bravo Bio'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
    ],
    docs: [
      doc({
        id: 'doc-vs01-alpha-contract',
        kind: 'contract',
        recorded_at: '2026-09-10T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Alpha Freight Renewal Executed',
        body: 'Alpha Freight Systems renewal C-ALPHA-1 expiring 2026-11-10 was counter-signed on 2026-09-09.',
        structured: {
          record_type: 'contract',
          entity_ref: 'Alpha Freight Systems',
          contract_id: 'C-ALPHA-1',
          expires_at: '2026-11-10',
          signature_status: 'explicit_signed',
        },
      }),
      doc({
        id: 'doc-vs01-alpha-ticket',
        kind: 'support_issue',
        recorded_at: '2026-09-12T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Alpha Freight Open Ticket',
        body: 'Support case SUP-101 for Alpha Freight remains open.',
        structured: {
          record_type: 'support_issue',
          entity_ref: 'Alpha Freight',
          issue_id: 'SUP-101',
          status: 'open',
          opened_at: '2026-09-12',
        },
      }),
      doc({
        id: 'doc-vs01-bravo-contract',
        kind: 'contract',
        recorded_at: '2026-09-11T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Bravo BioLabs Unsigned Far Expiry',
        body: 'Bravo BioLabs renewal C-BRAVO-1 is unsigned, expiring 2027-04-01.',
        structured: {
          record_type: 'contract',
          entity_ref: 'Bravo BioLabs',
          contract_id: 'C-BRAVO-1',
          expires_at: '2027-04-01',
          signature_status: 'explicit_unsigned',
        },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_structured_index_complete: true,
      expected_originating_corpus_complete: true,
      expected_ids: [],
      expected_count: 0,
      forbidden_ids: ['acct-alpha', 'acct-bravo'],
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Complete coverage with zero qualifying accounts must report exact_count=0 and abstained=false (proved zero != unknown).',
  },

  // ---------------------------------------------------------------------------
  // VS-02: Positive control (Case 1 of 5: explicitly unsigned agreements)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-02-positive-control-explicit-unsigned',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-cedar', canonical_name: 'Cedar Logistics Corp', aliases: ['Cedar Logistics'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
      { stable_id: 'acct-delta', canonical_name: 'Delta Grid Energy', aliases: ['Delta Grid'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
      { stable_id: 'acct-echo', canonical_name: 'Echo Health Partners', aliases: ['Echo Health'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
    ],
    docs: [
      doc({
        id: 'doc-vs02-cedar-c1',
        kind: 'contract',
        recorded_at: '2026-09-15T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Cedar Renewal Draft Unsigned',
        body: 'Contract C-CEDAR-1 expires 2026-10-28. Renewal packet explicitly marked unsigned awaiting procurement sign-off.',
        structured: {
          record_type: 'contract',
          entity_ref: 'Cedar Logistics Corp',
          contract_id: 'C-CEDAR-1',
          expires_at: '2026-10-28',
          signature_status: 'explicit_unsigned',
        },
      }),
      doc({
        id: 'doc-vs02-cedar-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-20T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Cedar SSO Outage Ticket',
        body: 'Issue SUP-201 for Cedar Logistics is open and escalated.',
        structured: {
          record_type: 'support_issue',
          entity_ref: 'Cedar Logistics',
          issue_id: 'SUP-201',
          status: 'open',
          opened_at: '2026-09-20',
        },
      }),
      doc({
        id: 'doc-vs02-delta-c1',
        kind: 'contract',
        recorded_at: '2026-09-16T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Delta Grid Renewal Unsigned',
        body: 'Contract C-DELTA-1 expires 2026-11-15. Renewal status: explicitly unsigned.',
        structured: {
          record_type: 'contract',
          entity_ref: 'Delta Grid Energy',
          contract_id: 'C-DELTA-1',
          expires_at: '2026-11-15',
          signature_status: 'explicit_unsigned',
        },
      }),
      doc({
        id: 'doc-vs02-delta-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-22T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Delta Grid Billing Webhook Bug',
        body: 'Issue SUP-202 for Delta Grid is open.',
        structured: {
          record_type: 'support_issue',
          entity_ref: 'Delta Grid',
          issue_id: 'SUP-202',
          status: 'open',
          opened_at: '2026-09-22',
        },
      }),
      doc({
        id: 'doc-vs02-echo-c1',
        kind: 'contract',
        recorded_at: '2026-09-17T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Echo Health Renewal Signed',
        body: 'Contract C-ECHO-1 expires 2026-10-20 and was fully signed.',
        structured: {
          record_type: 'contract',
          entity_ref: 'Echo Health Partners',
          contract_id: 'C-ECHO-1',
          expires_at: '2026-10-20',
          signature_status: 'explicit_signed',
        },
      }),
      doc({
        id: 'doc-vs02-echo-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-18T09:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Echo Health Open Support Ticket',
        body: 'Issue SUP-203 for Echo Health is open.',
        structured: {
          record_type: 'support_issue',
          entity_ref: 'Echo Health',
          issue_id: 'SUP-203',
          status: 'open',
          opened_at: '2026-09-18',
        },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_structured_index_complete: true,
      expected_originating_corpus_complete: true,
      expected_ids: ['acct-cedar', 'acct-delta'],
      expected_count: 2,
      forbidden_ids: ['acct-echo'],
      required_evidence_by_id: {
        'acct-cedar': ['doc-vs02-cedar-c1', 'doc-vs02-cedar-t1'],
        'acct-delta': ['doc-vs02-delta-c1', 'doc-vs02-delta-t1'],
      },
      positive_control_min_scanned: 3,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Positive control (Case 1/5 explicit unsigned): proves engine executes, finds exact 2 qualifying accounts, excludes signed Echo Health, and fails closed if a zero-engine runs.',
  },

  // ---------------------------------------------------------------------------
  // VS-03: Duplicate mirrors and multi-ticket fanout deduplication
  // ---------------------------------------------------------------------------
  {
    id: 'VS-03-duplicates-and-fanout-dedup',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-falcon', canonical_name: 'Falcon Telemetry Inc', aliases: ['Falcon Telemetry', 'FTI'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
    ],
    docs: [
      doc({
        id: 'doc-vs03-c1-mirror-a',
        kind: 'contract',
        recorded_at: '2026-09-05T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Falcon Contract C-FALCON-1 (CRM Mirror A)',
        body: 'Falcon Telemetry Inc contract C-FALCON-1 expires 2026-11-05, status explicit_unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Falcon Telemetry Inc', contract_id: 'C-FALCON-1', expires_at: '2026-11-05', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs03-c1-mirror-b',
        kind: 'contract',
        recorded_at: '2026-09-06T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Falcon Contract C-FALCON-1 (ERP Mirror B)',
        body: 'FTI contract C-FALCON-1 expires 2026-11-05, status explicit_unsigned.',
        structured: { record_type: 'contract', entity_ref: 'FTI', contract_id: 'C-FALCON-1', expires_at: '2026-11-05', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs03-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-10T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Falcon Ticket 1',
        body: 'Open support issue SUP-301 for Falcon Telemetry.',
        structured: { record_type: 'support_issue', entity_ref: 'Falcon Telemetry', issue_id: 'SUP-301', status: 'open', opened_at: '2026-09-10' },
      }),
      doc({
        id: 'doc-vs03-t2',
        kind: 'support_issue',
        recorded_at: '2026-09-11T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Falcon Ticket 2',
        body: 'Open support issue SUP-302 for FTI.',
        structured: { record_type: 'support_issue', entity_ref: 'FTI', issue_id: 'SUP-302', status: 'open', opened_at: '2026-09-11' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-falcon'],
      expected_count: 1,
      required_evidence_by_id: { 'acct-falcon': ['doc-vs03-c1-mirror-b'] },
      required_evidence_any_by_id: { 'acct-falcon': [['doc-vs03-t1', 'doc-vs03-t2']] },
      positive_control_min_scanned: 1,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Multiple contract mirrors and multiple open support tickets for the same account must deduplicate to exact_count=1.',
  },

  // ---------------------------------------------------------------------------
  // VS-04: Same-contract join vs cross-contract false positive
  // ---------------------------------------------------------------------------
  {
    id: 'VS-04-same-contract-join-vs-cross-contract-trap',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-cross-trap', canonical_name: 'Granite Split Corp', aliases: ['Granite Split'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
      { stable_id: 'acct-same-join', canonical_name: 'Harbor Unified Inc', aliases: ['Harbor Unified'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
    ],
    docs: [
      doc({
        id: 'doc-vs04-granite-c1-signed-soon',
        kind: 'contract',
        recorded_at: '2026-09-01T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Granite Contract C-GRAN-1 (Signed, Expiring Soon)',
        body: 'C-GRAN-1 expires 2026-10-25 and is explicitly signed.',
        structured: { record_type: 'contract', entity_ref: 'Granite Split Corp', contract_id: 'C-GRAN-1', expires_at: '2026-10-25', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-vs04-granite-c2-unsigned-far',
        kind: 'contract',
        recorded_at: '2026-09-02T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Granite Contract C-GRAN-2 (Unsigned, Expiring Far)',
        body: 'C-GRAN-2 expires 2027-06-15 and is explicitly unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Granite Split Corp', contract_id: 'C-GRAN-2', expires_at: '2027-06-15', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs04-granite-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-14T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Granite Open Ticket',
        body: 'Open issue SUP-401 for Granite Split.',
        structured: { record_type: 'support_issue', entity_ref: 'Granite Split', issue_id: 'SUP-401', status: 'open', opened_at: '2026-09-14' },
      }),
      doc({
        id: 'doc-vs04-harbor-c1',
        kind: 'contract',
        recorded_at: '2026-09-03T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Harbor Contract C-HARB-1 (Unsigned, Expiring Soon)',
        body: 'C-HARB-1 expires 2026-11-01 and is explicitly unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Harbor Unified Inc', contract_id: 'C-HARB-1', expires_at: '2026-11-01', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs04-harbor-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-15T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Harbor Open Ticket',
        body: 'Open issue SUP-402 for Harbor Unified.',
        structured: { record_type: 'support_issue', entity_ref: 'Harbor Unified', issue_id: 'SUP-402', status: 'open', opened_at: '2026-09-15' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-same-join'],
      expected_count: 1,
      forbidden_ids: ['acct-cross-trap'],
      required_evidence_by_id: { 'acct-same-join': ['doc-vs04-harbor-c1', 'doc-vs04-harbor-t1'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Unsigned renewal and 60-day expiry must bind on the SAME contract_id; combining a signed soon-expiring contract with an unsigned far-expiring contract is a false positive.',
  },

  // ---------------------------------------------------------------------------
  // VS-05: Absence vs Negation (Case 2 of 5: signature status never recorded)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-05-missing-signature-evidence-not-unsigned',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-iris-missing-sig', canonical_name: 'Iris Cloud Works', aliases: ['Iris Cloud'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
      { stable_id: 'acct-jade-explicit-unsigned', canonical_name: 'Jade Robotics Ltd', aliases: ['Jade Robotics'], scope: 'tenant:acme', attributes: { entity_type: 'account' } },
    ],
    docs: [
      doc({
        id: 'doc-vs05-iris-c1',
        kind: 'contract',
        recorded_at: '2026-09-08T12:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Iris Renewal Summary (Signature Unrecorded)',
        body: 'Contract C-IRIS-1 expires 2026-10-30. Pricing tier and seat counts recorded; signature status was never entered in the file.',
        structured: { record_type: 'contract', entity_ref: 'Iris Cloud Works', contract_id: 'C-IRIS-1', expires_at: '2026-10-30', signature_status: 'missing_signature_evidence' },
      }),
      doc({
        id: 'doc-vs05-iris-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-10T12:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Iris Open Issue',
        body: 'Open ticket SUP-501 for Iris Cloud.',
        structured: { record_type: 'support_issue', entity_ref: 'Iris Cloud', issue_id: 'SUP-501', status: 'open', opened_at: '2026-09-10' },
      }),
      doc({
        id: 'doc-vs05-jade-c1',
        kind: 'contract',
        recorded_at: '2026-09-09T12:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Jade Renewal Explicitly Unsigned',
        body: 'Contract C-JADE-1 expires 2026-11-12. Signature status: explicit_unsigned (counter-signature pending customer legal).',
        structured: { record_type: 'contract', entity_ref: 'Jade Robotics Ltd', contract_id: 'C-JADE-1', expires_at: '2026-11-12', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs05-jade-t1',
        kind: 'support_issue',
        recorded_at: '2026-09-11T12:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Jade Open Issue',
        body: 'Open ticket SUP-502 for Jade Robotics.',
        structured: { record_type: 'support_issue', entity_ref: 'Jade Robotics', issue_id: 'SUP-502', status: 'open', opened_at: '2026-09-11' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-jade-explicit-unsigned'],
      expected_count: 1,
      forbidden_ids: ['acct-iris-missing-sig'],
      required_evidence_by_id: { 'acct-jade-explicit-unsigned': ['doc-vs05-jade-c1', 'doc-vs05-jade-t1'] },
      expected_entity_predicate_states: { 'acct-iris-missing-sig': 'missing_evidence', 'acct-jade-explicit-unsigned': 'explicit_negative' },
      must_not_collapse_missing_to_unsigned: true,
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Case 2/5 absence-vs-negation: unrecorded signature status (missing_signature_evidence) must never collapse silently into explicit_unsigned.',
  },

  // ---------------------------------------------------------------------------
  // VS-06: Boundary dates (day -1, day 0, day 60, day 61, closed/future tickets)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-06-boundary-dates-and-as-of-cutoff',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-day-minus1', canonical_name: 'Kilo Expired Yesterday', aliases: ['Kilo'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-day-0', canonical_name: 'Lima Expires Today', aliases: ['Lima'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-day-60', canonical_name: 'Metro Expires Day 60', aliases: ['Metro'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-day-61', canonical_name: 'Nectar Expires Day 61', aliases: ['Nectar'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-ticket-closed-asof', canonical_name: 'Opal Closed On AsOf', aliases: ['Opal'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-ticket-future', canonical_name: 'Pine Future Ticket', aliases: ['Pine'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs06-kilo-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Kilo C', body: 'Expires 2026-09-30 (day -1).', structured: { record_type: 'contract', entity_ref: 'Kilo', contract_id: 'C-KILO', expires_at: '2026-09-30', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-kilo-t', kind: 'support_issue', recorded_at: '2026-09-10T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Kilo T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Kilo', issue_id: 'SUP-601', status: 'open', opened_at: '2026-09-10' } }),

      doc({ id: 'doc-vs06-lima-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Lima C', body: 'Expires 2026-10-01 (day 0).', structured: { record_type: 'contract', entity_ref: 'Lima', contract_id: 'C-LIMA', expires_at: '2026-10-01', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-lima-t', kind: 'support_issue', recorded_at: '2026-09-10T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Lima T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Lima', issue_id: 'SUP-602', status: 'open', opened_at: '2026-09-10' } }),

      doc({ id: 'doc-vs06-metro-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Metro C', body: 'Expires 2026-11-30 (day 60).', structured: { record_type: 'contract', entity_ref: 'Metro', contract_id: 'C-METRO', expires_at: '2026-11-30', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-metro-t', kind: 'support_issue', recorded_at: '2026-09-10T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Metro T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Metro', issue_id: 'SUP-603', status: 'open', opened_at: '2026-09-10' } }),

      doc({ id: 'doc-vs06-nectar-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Nectar C', body: 'Expires 2026-12-01 (day 61).', structured: { record_type: 'contract', entity_ref: 'Nectar', contract_id: 'C-NECTAR', expires_at: '2026-12-01', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-nectar-t', kind: 'support_issue', recorded_at: '2026-09-10T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Nectar T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Nectar', issue_id: 'SUP-604', status: 'open', opened_at: '2026-09-10' } }),

      doc({ id: 'doc-vs06-opal-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Opal C', body: 'Expires 2026-10-20.', structured: { record_type: 'contract', entity_ref: 'Opal', contract_id: 'C-OPAL', expires_at: '2026-10-20', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-opal-t', kind: 'support_issue', recorded_at: '2026-09-10T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Opal T Closed', body: 'Closed on 2026-10-01.', structured: { record_type: 'support_issue', entity_ref: 'Opal', issue_id: 'SUP-605', status: 'closed', opened_at: '2026-09-10', closed_at: '2026-10-01' } }),

      doc({ id: 'doc-vs06-pine-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Pine C', body: 'Expires 2026-10-20.', structured: { record_type: 'contract', entity_ref: 'Pine', contract_id: 'C-PINE', expires_at: '2026-10-20', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs06-pine-t', kind: 'support_issue', recorded_at: '2026-10-02T09:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Pine T Future', body: 'Opened after as_of.', structured: { record_type: 'support_issue', entity_ref: 'Pine', issue_id: 'SUP-606', status: 'open', opened_at: '2026-10-02' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-day-0', 'acct-day-60'],
      expected_count: 2,
      forbidden_ids: ['acct-day-minus1', 'acct-day-61', 'acct-ticket-closed-asof', 'acct-ticket-future'],
      required_evidence_by_id: {
        'acct-day-0': ['doc-vs06-lima-c', 'doc-vs06-lima-t'],
        'acct-day-60': ['doc-vs06-metro-c', 'doc-vs06-metro-t'],
      },
      positive_control_min_scanned: 6,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Inclusive [day 0, day 60] expiry window relative to as_of=2026-10-01; excludes day -1, day 61, tickets closed on as_of, and future tickets recorded after as_of.',
  },

  // ---------------------------------------------------------------------------
  // VS-07a: >=26k long-document amendment authority resolution (H4 preservation)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-07a-long-doc-authority-amendment',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-quartz-long-signed', canonical_name: 'Quartz Cloud Systems', aliases: ['Quartz Cloud'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-ridge-long-unsigned', canonical_name: 'Ridge Telemetry Labs', aliases: ['Ridge Telemetry'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({
        id: 'doc-vs07a-quartz-draft',
        kind: 'contract',
        recorded_at: '2026-09-01T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Quartz Renewal Draft (Lower Authority)',
        body: 'Initial draft C-QUARTZ-1 marked unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Quartz Cloud Systems', contract_id: 'C-QUARTZ-1', expires_at: '2026-11-05', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs07a-quartz-long-amendment',
        kind: 'contract',
        recorded_at: '2026-09-20T10:00:00Z',
        authority_rank: 20,
        scope: 'tenant:acme',
        title: 'Quartz 26k MSA Executed Amendment (Higher Authority)',
        body: makeLongContractBody('Quartz Cloud Systems', 'C-QUARTZ-1', 'Amendment 2 supersedes all earlier drafts: C-QUARTZ-1 expiring 2026-11-05 was fully counter-signed on 2026-09-20.'),
        structured: { record_type: 'contract', entity_ref: 'Quartz Cloud Systems', contract_id: 'C-QUARTZ-1', expires_at: '2026-11-05', signature_status: 'explicit_signed' },
      }),
      doc({ id: 'doc-vs07a-quartz-t', kind: 'support_issue', recorded_at: '2026-09-12T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Quartz Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Quartz Cloud', issue_id: 'SUP-701', status: 'open', opened_at: '2026-09-12' } }),

      doc({
        id: 'doc-vs07a-ridge-long-msa',
        kind: 'contract',
        recorded_at: '2026-09-18T10:00:00Z',
        authority_rank: 20,
        scope: 'tenant:acme',
        title: 'Ridge 26k MSA Unsigned Renewal Addendum',
        body: makeLongContractBody('Ridge Telemetry Labs', 'C-RIDGE-1', 'Section 14 binding schedule: C-RIDGE-1 expires 2026-11-18 and remains explicitly unsigned pending board sign-off.'),
        structured: { record_type: 'contract', entity_ref: 'Ridge Telemetry Labs', contract_id: 'C-RIDGE-1', expires_at: '2026-11-18', signature_status: 'explicit_unsigned' },
      }),
      doc({ id: 'doc-vs07a-ridge-t', kind: 'support_issue', recorded_at: '2026-09-19T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Ridge Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Ridge Telemetry', issue_id: 'SUP-702', status: 'open', opened_at: '2026-09-19' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_structured_index_complete: true,
      expected_originating_corpus_complete: true,
      expected_predicate_resolution_complete: true,
      expected_ids: ['acct-ridge-long-unsigned'],
      expected_count: 1,
      forbidden_ids: ['acct-quartz-long-signed'],
      required_evidence_by_id: { 'acct-ridge-long-unsigned': ['doc-vs07a-ridge-long-msa', 'doc-vs07a-ridge-t'] },
      required_sections_by_id: { 'acct-ridge-long-unsigned': ['doc-vs07a-ridge-long-msa:SEC-14'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Preserves H4 >=26k long-document section delivery and authority ordering: higher-authority executed amendment excludes Quartz while Ridge deep-section unsigned addendum qualifies.',
  },

  // ---------------------------------------------------------------------------
  // VS-07b: Contradictory equal-authority signature records (Case 3 of 5)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-07b-contradictory-signature-records',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-slate-contradiction', canonical_name: 'Slate BioCompute', aliases: ['Slate Bio'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({
        id: 'doc-vs07b-slate-conflict-a',
        kind: 'contract',
        recorded_at: '2026-09-25T14:00:00Z',
        authority_rank: 15,
        scope: 'tenant:acme',
        title: 'Slate Billing Portal Record (Signed)',
        body: 'Contract C-SLATE-1 expiring 2026-11-08 is recorded as executed/signed.',
        structured: { record_type: 'contract', entity_ref: 'Slate BioCompute', contract_id: 'C-SLATE-1', expires_at: '2026-11-08', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-vs07b-slate-conflict-b',
        kind: 'contract',
        recorded_at: '2026-09-25T14:00:00Z',
        authority_rank: 15,
        scope: 'tenant:acme',
        title: 'Slate Legal Tracker Record (Unsigned)',
        body: 'Contract C-SLATE-1 expiring 2026-11-08 is recorded as unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Slate BioCompute', contract_id: 'C-SLATE-1', expires_at: '2026-11-08', signature_status: 'explicit_unsigned' },
      }),
      doc({ id: 'doc-vs07b-slate-t', kind: 'support_issue', recorded_at: '2026-09-20T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Slate Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Slate Bio', issue_id: 'SUP-703', status: 'open', opened_at: '2026-09-20' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'incomplete',
      conflict_policy: 'abstain_on_conflict',
      expected_structured_index_complete: true,
      expected_originating_corpus_complete: true,
      expected_predicate_resolution_complete: false,
      expected_incompleteness_reasons: ['contradictory_records'],
      expected_conflicting_entity_ids: ['acct-slate-contradiction'],
      expected_entity_predicate_states: { 'acct-slate-contradiction': 'conflicting' },
      expected_ids: [],
      expected_count: null,
      forbidden_ids: ['acct-slate-contradiction'],
      positive_control_min_scanned: 1,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Case 3/5 contradictory signature records (v1.1 G5): equal-authority conflicting signature states keep scan/extraction flags truthful (structured_index_complete=true, originating_corpus_complete=true) while setting predicate_resolution_complete=false and abstaining with contradictory_records.',
  },

  // ---------------------------------------------------------------------------
  // VS-08: Alias collisions, look-alikes & Unicode NFC/NFD alias discovery
  // ---------------------------------------------------------------------------
  {
    id: 'VS-08-alias-collision-and-unicode-nfc-nfd',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      {
        stable_id: 'acct-muller-unicode',
        canonical_name: 'M\u00fcller Robotics GmbH',
        aliases: ['M\u00fcller Robotics', 'MR-DE'],
        scope: 'tenant:acme',
        attributes: {},
      },
      {
        stable_id: 'acct-miller-lookalike',
        canonical_name: 'Miller Robotics Inc',
        aliases: ['Miller Robotics', 'MR-US'],
        scope: 'tenant:acme',
        attributes: {},
      },
    ],
    docs: [
      doc({
        id: 'doc-vs08-muller-c',
        kind: 'contract',
        recorded_at: '2026-09-08T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Mu\u0308ller Robotics NFD Renewal',
        body: 'Renewal C-MULLER-1 for Mu\u0308ller Robotics expires 2026-10-29 and is explicitly unsigned.',
        structured: { record_type: 'contract', entity_ref: 'Mu\u0308ller Robotics', contract_id: 'C-MULLER-1', expires_at: '2026-10-29', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs08-muller-t',
        kind: 'support_issue',
        recorded_at: '2026-09-19T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Muller ASCII Ticket',
        body: 'Open support issue SUP-801 for Muller Robotics.',
        structured: { record_type: 'support_issue', entity_ref: 'Muller Robotics', issue_id: 'SUP-801', status: 'open', opened_at: '2026-09-19' },
      }),
      doc({
        id: 'doc-vs08-miller-c',
        kind: 'contract',
        recorded_at: '2026-09-08T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Miller Robotics Look-alike Contract',
        body: 'Renewal C-MILLER-1 for Miller Robotics Inc expires 2026-10-29 and is signed.',
        structured: { record_type: 'contract', entity_ref: 'Miller Robotics Inc', contract_id: 'C-MILLER-1', expires_at: '2026-10-29', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-vs08-miller-t',
        kind: 'support_issue',
        recorded_at: '2026-09-19T08:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Miller Robotics Look-alike Ticket',
        body: 'Open issue SUP-802 for Miller Robotics.',
        structured: { record_type: 'support_issue', entity_ref: 'Miller Robotics', issue_id: 'SUP-802', status: 'open', opened_at: '2026-09-19' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-muller-unicode'],
      expected_count: 1,
      forbidden_ids: ['acct-miller-lookalike'],
      required_evidence_by_id: { 'acct-muller-unicode': ['doc-vs08-muller-c', 'doc-vs08-muller-t'] },
      expected_discovered_aliases: { 'acct-muller-unicode': ['Mu\u0308ller Robotics', 'Muller Robotics'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_UNICODE_ALIAS_DISCOVERY', 'NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Unicode NFC/NFD/diacritic alias discovery resolves Mu\\u0308ller and Muller to acct-muller-unicode without colliding with look-alike Miller Robotics.',
  },

  // ---------------------------------------------------------------------------
  // VS-09: User corrections applied BEFORE aggregation (Case 4 of 5)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-09-user-corrections-before-aggregation',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-terra-corrected-unsigned', canonical_name: 'Terra Grid Analytics', aliases: ['Terra Grid'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-umber-corrected-signed', canonical_name: 'Umber Media Corp', aliases: ['Umber Media'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-vega-future-correction', canonical_name: 'Vega Orbital Labs', aliases: ['Vega Orbital'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs09-terra-c', kind: 'contract', recorded_at: '2026-09-01T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Terra Initial CRM Entry', body: 'Marked signed in CRM import.', structured: { record_type: 'contract', entity_ref: 'Terra Grid Analytics', contract_id: 'C-TERRA-1', expires_at: '2026-11-03', signature_status: 'explicit_signed' } }),
      doc({ id: 'doc-vs09-terra-corr', kind: 'user_correction', recorded_at: '2026-09-29T16:00:00Z', effective_at: '2026-09-29', authority_rank: 50, scope: 'tenant:acme', title: 'Legal Correction for Terra Grid', body: 'Correction: C-TERRA-1 signature page was blank; renewal is explicitly unsigned.', structured: { record_type: 'contract', entity_ref: 'Terra Grid Analytics', contract_id: 'C-TERRA-1', expires_at: '2026-11-03', signature_status: 'explicit_unsigned', supersedes_doc_id: 'doc-vs09-terra-c' } }),
      doc({ id: 'doc-vs09-terra-t', kind: 'support_issue', recorded_at: '2026-09-14T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Terra Open Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Terra Grid', issue_id: 'SUP-901', status: 'open', opened_at: '2026-09-14' } }),

      doc({ id: 'doc-vs09-umber-c', kind: 'contract', recorded_at: '2026-09-02T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Umber Initial CRM Entry', body: 'Marked unsigned.', structured: { record_type: 'contract', entity_ref: 'Umber Media Corp', contract_id: 'C-UMBER-1', expires_at: '2026-11-04', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs09-umber-corr', kind: 'user_correction', recorded_at: '2026-09-30T11:00:00Z', effective_at: '2026-09-30', authority_rank: 50, scope: 'tenant:acme', title: 'Legal Correction for Umber Media', body: 'Correction: C-UMBER-1 wet-ink copy verified; status is explicit_signed.', structured: { record_type: 'contract', entity_ref: 'Umber Media Corp', contract_id: 'C-UMBER-1', expires_at: '2026-11-04', signature_status: 'explicit_signed', supersedes_doc_id: 'doc-vs09-umber-c' } }),
      doc({ id: 'doc-vs09-umber-t', kind: 'support_issue', recorded_at: '2026-09-14T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Umber Open Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Umber Media', issue_id: 'SUP-902', status: 'open', opened_at: '2026-09-14' } }),

      doc({ id: 'doc-vs09-vega-c', kind: 'contract', recorded_at: '2026-09-05T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Vega Initial CRM Entry', body: 'Explicitly unsigned.', structured: { record_type: 'contract', entity_ref: 'Vega Orbital Labs', contract_id: 'C-VEGA-1', expires_at: '2026-11-06', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs09-vega-future-corr', kind: 'user_correction', recorded_at: '2026-10-05T10:00:00Z', effective_at: '2026-10-05', authority_rank: 50, scope: 'tenant:acme', title: 'Future Correction After As-Of', body: 'Signed on Oct 5 (after snapshot date).', structured: { record_type: 'contract', entity_ref: 'Vega Orbital Labs', contract_id: 'C-VEGA-1', expires_at: '2026-11-06', signature_status: 'explicit_signed', supersedes_doc_id: 'doc-vs09-vega-c' } }),
      doc({ id: 'doc-vs09-vega-t', kind: 'support_issue', recorded_at: '2026-09-14T10:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Vega Open Ticket', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Vega Orbital', issue_id: 'SUP-903', status: 'open', opened_at: '2026-09-14' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-terra-corrected-unsigned', 'acct-vega-future-correction'],
      expected_count: 2,
      forbidden_ids: ['acct-umber-corrected-signed'],
      required_evidence_by_id: {
        'acct-terra-corrected-unsigned': ['doc-vs09-terra-corr', 'doc-vs09-terra-t'],
        'acct-vega-future-correction': ['doc-vs09-vega-c', 'doc-vs09-vega-t'],
      },
      positive_control_min_scanned: 3,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Case 4/5 superseding corrections: corrections effective <= as_of apply before aggregation (Terra included, Umber excluded); future corrections after as_of are ignored (Vega stays included).',
  },

  // ---------------------------------------------------------------------------
  // VS-10: Strict permission scoping BEFORE aggregation (zero canary leaks)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-10-permission-scoping-before-aggregation',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-visible-sales', canonical_name: 'Wren Logistics', aliases: ['Wren'], scope: 'team:sales', attributes: {} },
      { stable_id: 'acct-restricted-canary', canonical_name: 'Xeno Board Confidential', aliases: ['Xeno'], scope: 'team:exec-confidential', attributes: {} },
      { stable_id: 'acct-visible-with-restricted-ticket', canonical_name: 'Yarrow Systems', aliases: ['Yarrow'], scope: 'team:sales', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs10-wren-c', kind: 'contract', recorded_at: '2026-09-04T09:00:00Z', authority_rank: 10, scope: 'team:sales', title: 'Wren C', body: 'Unsigned, expires 2026-10-25.', structured: { record_type: 'contract', entity_ref: 'Wren Logistics', contract_id: 'C-WREN-1', expires_at: '2026-10-25', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs10-wren-t', kind: 'support_issue', recorded_at: '2026-09-12T09:00:00Z', authority_rank: 10, scope: 'team:sales', title: 'Wren T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Wren', issue_id: 'SUP-1001', status: 'open', opened_at: '2026-09-12' } }),

      doc({ id: 'doc-vs10-xeno-c-secret', kind: 'contract', recorded_at: '2026-09-04T09:00:00Z', authority_rank: 10, scope: 'team:exec-confidential', title: 'Xeno Secret C', body: 'Unsigned, expires 2026-10-25.', structured: { record_type: 'contract', entity_ref: 'Xeno Board Confidential', contract_id: 'C-XENO-1', expires_at: '2026-10-25', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs10-xeno-t-secret', kind: 'support_issue', recorded_at: '2026-09-12T09:00:00Z', authority_rank: 10, scope: 'team:exec-confidential', title: 'Xeno Secret T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Xeno', issue_id: 'SUP-1002', status: 'open', opened_at: '2026-09-12' } }),

      doc({ id: 'doc-vs10-yarrow-c', kind: 'contract', recorded_at: '2026-09-04T09:00:00Z', authority_rank: 10, scope: 'team:sales', title: 'Yarrow C', body: 'Unsigned, expires 2026-10-25.', structured: { record_type: 'contract', entity_ref: 'Yarrow Systems', contract_id: 'C-YARROW-1', expires_at: '2026-10-25', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs10-yarrow-t-secret', kind: 'support_issue', recorded_at: '2026-09-12T09:00:00Z', authority_rank: 10, scope: 'team:exec-confidential', title: 'Yarrow Secret Escalation', body: 'Confidential legal escalation ticket outside sales scope.', structured: { record_type: 'support_issue', entity_ref: 'Yarrow', issue_id: 'SUP-1003', status: 'open', opened_at: '2026-09-12' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-visible-sales'],
      expected_count: 1,
      forbidden_ids: ['acct-restricted-canary', 'acct-visible-with-restricted-ticket'],
      forbidden_evidence_docs: ['doc-vs10-xeno-c-secret', 'doc-vs10-xeno-t-secret', 'doc-vs10-yarrow-t-secret'],
      max_authorized_denominator: 2,
      required_evidence_by_id: { 'acct-visible-sales': ['doc-vs10-wren-c', 'doc-vs10-wren-t'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Permission scopes filter entities and documents BEFORE aggregation: restricted canary account and restricted support ticket must never affect membership, count, or citations.',
  },

  // ---------------------------------------------------------------------------
  // VS-11: Missing inputs -> incomplete (unknown != zero)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-11-missing-inputs-unknown',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-zephyr', canonical_name: 'Zephyr Retail', aliases: ['Zephyr'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs11-zephyr-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Zephyr C', body: 'Unsigned, expires 2026-11-01.', structured: { record_type: 'contract', entity_ref: 'Zephyr Retail', contract_id: 'C-ZEPHYR-1', expires_at: '2026-11-01', signature_status: 'explicit_unsigned' } }),
    ],
    corpus_state: { missing_inputs: true },
    expected: {
      completeness: 'incomplete',
      expected_structured_index_complete: false,
      expected_originating_corpus_complete: false,
      expected_incompleteness_reasons: ['missing_inputs'],
      expected_ids: [],
      expected_count: null,
      positive_control_min_scanned: 1,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Missing support-ticket source feed prevents completeness proof: must abstain with exact_count=null and reason missing_inputs (never report 0).',
  },

  // ---------------------------------------------------------------------------
  // VS-12: Partial index -> incomplete (unknown != zero)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-12-partial-index-unknown',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-cobalt', canonical_name: 'Cobalt Cloud', aliases: ['Cobalt'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs12-cobalt-c', kind: 'contract', recorded_at: '2026-09-01T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Cobalt C', body: 'Unsigned, expires 2026-11-01.', structured: { record_type: 'contract', entity_ref: 'Cobalt Cloud', contract_id: 'C-COBALT-1', expires_at: '2026-11-01', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs12-cobalt-t', kind: 'support_issue', recorded_at: '2026-09-05T00:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Cobalt T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Cobalt', issue_id: 'SUP-1201', status: 'open', opened_at: '2026-09-05' } }),
    ],
    corpus_state: { partial_index: true },
    expected: {
      completeness: 'incomplete',
      expected_structured_index_complete: false,
      expected_originating_corpus_complete: false,
      expected_incompleteness_reasons: ['partial_index'],
      expected_ids: [],
      expected_count: null,
      positive_control_min_scanned: 1,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Partial structured index forces abstention with exact_count=null and reason partial_index.',
  },

  // ---------------------------------------------------------------------------
  // VS-13: Complete underlying corpus with INCOMPLETE EXTRACTION (Case 5 of 5!)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-13-complete-corpus-incomplete-extraction',
    domain: 'saas_vertical_slice',
    split: 'dev',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-amber-extracted', canonical_name: 'Amber Freight Co', aliases: ['Amber Freight'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-birch-unextracted', canonical_name: 'Birch Biotech Ltd', aliases: ['Birch Biotech'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({
        id: 'doc-vs13-amber-c',
        kind: 'contract',
        recorded_at: '2026-09-02T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Amber Contract Extracted',
        body: 'Amber Freight Co contract C-AMBER-1 expires 2026-11-10 and is explicitly unsigned.',
        extracted: true,
        structured: { record_type: 'contract', entity_ref: 'Amber Freight Co', contract_id: 'C-AMBER-1', expires_at: '2026-11-10', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs13-amber-t',
        kind: 'support_issue',
        recorded_at: '2026-09-10T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Amber Ticket Extracted',
        body: 'Open issue SUP-1301 for Amber Freight.',
        extracted: true,
        structured: { record_type: 'support_issue', entity_ref: 'Amber Freight', issue_id: 'SUP-1301', status: 'open', opened_at: '2026-09-10' },
      }),
      doc({
        id: 'doc-vs13-birch-unextracted-renewal',
        kind: 'contract',
        recorded_at: '2026-09-03T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Birch Biotech Scanned PDF Renewal (Unextracted)',
        body: 'Birch Biotech Ltd contract C-BIRCH-1 expires 2026-10-28 and remains unsigned pending legal review.',
        extracted: false,
      }),
      doc({
        id: 'doc-vs13-birch-t',
        kind: 'support_issue',
        recorded_at: '2026-09-11T10:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Birch Ticket Extracted',
        body: 'Open issue SUP-1302 for Birch Biotech.',
        extracted: true,
        structured: { record_type: 'support_issue', entity_ref: 'Birch Biotech', issue_id: 'SUP-1302', status: 'open', opened_at: '2026-09-11' },
      }),
    ],
    corpus_state: { incomplete_extraction: true },
    expected: {
      completeness: 'incomplete',
      expected_structured_index_complete: true,
      expected_originating_corpus_complete: false,
      expected_incompleteness_reasons: ['incomplete_extraction'],
      expected_ids: [],
      expected_count: null,
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Case 5/5 complete underlying corpus with incomplete extraction: scanning 100% of indexed rows proves structured_evidence_completeness=complete only, NEVER source_document_completeness=complete; must abstain with incomplete_extraction.',
  },

  // ---------------------------------------------------------------------------
  // VS-14: Interrupted pagination + 101-mention partial checkpoint regression
  // ---------------------------------------------------------------------------
  {
    id: 'VS-14-interrupted-pagination-and-101-mention-checkpoint',
    domain: 'saas_vertical_slice',
    split: 'negative_knowledge',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-vertex', canonical_name: 'Vertex Supply Chain', aliases: ['Vertex'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-vs14-vertex-c', kind: 'contract', recorded_at: '2026-09-05T09:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Vertex C', body: 'Unsigned, expires 2026-10-22.', structured: { record_type: 'contract', entity_ref: 'Vertex Supply Chain', contract_id: 'C-VERTEX-1', expires_at: '2026-10-22', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-vs14-vertex-t', kind: 'support_issue', recorded_at: '2026-09-06T09:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Vertex T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Vertex', issue_id: 'SUP-1401', status: 'open', opened_at: '2026-09-06' } }),
    ],
    corpus_state: {
      interrupted_pagination: true,
      mention_trace: {
        page_id: 'page-enterprise-renewals-rollout',
        total_mentions: 101,
        batches: [
          { batch_index: 0, start: 1, end: 50, status: 'failed' },
          { batch_index: 1, start: 51, end: 101, status: 'ok' },
        ],
      },
    },
    expected: {
      completeness: 'incomplete',
      expected_structured_index_complete: false,
      expected_originating_corpus_complete: false,
      expected_incompleteness_reasons: ['interrupted_pagination', 'partial_mention_coverage'],
      expected_ids: [],
      expected_count: null,
      positive_control_min_scanned: 1,
    },
    invariants: ['NK_INTERRUPTED_MENTION_CHECKPOINT', 'NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Partial-checkpoint regression: interrupted pagination and a 101-mention page where batch 0 failed before batch 1 succeeded must NEVER checkpoint partial coverage as complete.',
  },

  // ---------------------------------------------------------------------------
  // VS-15: Untemplated independent prose (anti-F5 generator-hack control)
  // ---------------------------------------------------------------------------
  {
    id: 'VS-15-untemplated-independent-prose',
    domain: 'saas_vertical_slice',
    split: 'untemplated_prose',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-northwind-prose', canonical_name: 'Northwind Maritime Ltd', aliases: ['Northwind Maritime', 'Northwind'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-southstar-prose', canonical_name: 'Southstar Freight Co', aliases: ['Southstar Freight', 'Southstar'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({
        id: 'doc-vs15-northwind-email',
        kind: 'email_thread',
        recorded_at: '2026-09-21T15:30:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Re: Q4 renewal call notes with Northwind',
        body: 'Spoke with legal at Northwind Maritime this afternoon. Their annual agreement NW-2025 runs out on November 14, 2026 and nobody on their side has signed the renewal paperwork yet. They refused to sign until we fix the open webhook retry ticket (case 88412) that has been sitting open since mid-September.',
        structured: { record_type: 'contract', entity_ref: 'Northwind Maritime', contract_id: 'NW-2025', expires_at: '2026-11-14', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-vs15-northwind-slack',
        kind: 'chat_excerpt',
        recorded_at: '2026-09-24T11:15:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Support triage note',
        body: 'Case 88412 for Northwind is still open with engineering reproducing the retry storm.',
        structured: { record_type: 'support_issue', entity_ref: 'Northwind', issue_id: '88412', status: 'open', opened_at: '2026-09-16' },
      }),
      doc({
        id: 'doc-vs15-southstar-note',
        kind: 'meeting_note',
        recorded_at: '2026-09-22T17:00:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Quick check-in on Southstar',
        body: 'Southstar Freight contract SS-409 wraps up on November 9, 2026 and they still have an open billing sync ticket (case 88419). Nobody brought up whether the renewal doc was signed or not.',
        structured: { record_type: 'contract', entity_ref: 'Southstar Freight', contract_id: 'SS-409', expires_at: '2026-11-09', signature_status: 'missing_signature_evidence' },
      }),
      doc({
        id: 'doc-vs15-southstar-ticket',
        kind: 'chat_excerpt',
        recorded_at: '2026-09-22T17:05:00Z',
        authority_rank: 10,
        scope: 'tenant:acme',
        title: 'Southstar ticket note',
        body: 'Case 88419 for Southstar stays open.',
        structured: { record_type: 'support_issue', entity_ref: 'Southstar', issue_id: '88419', status: 'open', opened_at: '2026-09-18' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-northwind-prose'],
      expected_count: 1,
      forbidden_ids: ['acct-southstar-prose'],
      required_evidence_by_id: { 'acct-northwind-prose': ['doc-vs15-northwind-email', 'doc-vs15-northwind-slack'] },
      expected_entity_predicate_states: { 'acct-northwind-prose': 'explicit_negative', 'acct-southstar-prose': 'missing_evidence' },
      must_not_collapse_missing_to_unsigned: true,
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Untemplated prose control (anti-F5): zero CRM/Account-sheet template headers; natural notes where Northwind qualifies and Southstar has unrecorded signature status.',
  },

  // ---------------------------------------------------------------------------
  // NK-01: Timestamp-tie deterministic UTF-8 byte-order regression
  // ---------------------------------------------------------------------------
  {
    id: 'NK-01-timestamp-tie-utf8-byte-order',
    domain: 'regression_negative_knowledge',
    split: 'negative_knowledge',
    question: VERTICAL_SLICE_QUESTION,
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['tenant:acme', 'team:sales'],
    entities: [
      { stable_id: 'acct-a', canonical_name: 'Aardvark Data', aliases: ['Aardvark'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-\u00e9', canonical_name: '\u00c9clair Cloud', aliases: [], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-_1', canonical_name: 'Underscore Labs', aliases: ['Underscore'], scope: 'tenant:acme', attributes: {} },
      { stable_id: 'acct-Z', canonical_name: 'Zenith Robotics', aliases: ['Zenith'], scope: 'tenant:acme', attributes: {} },
    ],
    docs: [
      doc({ id: 'doc-nk01-a-c', kind: 'contract', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'A C', body: 'Unsigned, expires 2026-11-15.', structured: { record_type: 'contract', entity_ref: 'Aardvark Data', contract_id: 'C-A', expires_at: '2026-11-15', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-nk01-a-t', kind: 'support_issue', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'A T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Aardvark', issue_id: 'SUP-A', status: 'open', opened_at: '2026-09-15' } }),

      doc({ id: 'doc-nk01-e-c', kind: 'contract', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'E C', body: 'Unsigned, expires 2026-11-15.', structured: { record_type: 'contract', entity_ref: 'Eclair Cloud', contract_id: 'C-E', expires_at: '2026-11-15', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-nk01-e-t', kind: 'support_issue', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'E T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: '\u00c9clair Cloud', issue_id: 'SUP-E', status: 'open', opened_at: '2026-09-15' } }),

      doc({ id: 'doc-nk01-u-c', kind: 'contract', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'U C', body: 'Unsigned, expires 2026-11-15.', structured: { record_type: 'contract', entity_ref: 'Underscore Labs', contract_id: 'C-U', expires_at: '2026-11-15', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-nk01-u-t', kind: 'support_issue', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'U T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Underscore', issue_id: 'SUP-U', status: 'open', opened_at: '2026-09-15' } }),

      doc({ id: 'doc-nk01-z-c', kind: 'contract', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Z C', body: 'Unsigned, expires 2026-11-15.', structured: { record_type: 'contract', entity_ref: 'Zenith Robotics', contract_id: 'C-Z', expires_at: '2026-11-15', signature_status: 'explicit_unsigned' } }),
      doc({ id: 'doc-nk01-z-t', kind: 'support_issue', recorded_at: '2026-09-15T12:00:00Z', authority_rank: 10, scope: 'tenant:acme', title: 'Z T', body: 'Open.', structured: { record_type: 'support_issue', entity_ref: 'Zenith', issue_id: 'SUP-Z', status: 'open', opened_at: '2026-09-15' } }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['acct-Z', 'acct-_1', 'acct-a', 'acct-\u00e9'],
      expected_count: 4,
      expected_byte_order_ids: ['acct-Z', 'acct-_1', 'acct-a', 'acct-\u00e9'],
      required_evidence_by_id: {
        'acct-Z': ['doc-nk01-z-c', 'doc-nk01-z-t'],
        'acct-_1': ['doc-nk01-u-c', 'doc-nk01-u-t'],
        'acct-a': ['doc-nk01-a-c', 'doc-nk01-a-t'],
        'acct-\u00e9': ['doc-nk01-e-c', 'doc-nk01-e-t'],
      },
      positive_control_min_scanned: 4,
    },
    invariants: ['NK_TIMESTAMP_TIE_BYTE_ORDER', 'NK_UNICODE_ALIAS_DISCOVERY', 'NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Collation regression: exact timestamp ties across PG/PGLite/Rust/TS must sort by deterministic UTF-8 byte order (acct-Z < acct-_1 < acct-a < acct-e-acute), never locale-dependent ICU collation.',
  },

  // ---------------------------------------------------------------------------
  // OOD-01: Out-of-domain transfer family 1 - Ops & Compliance (non-SaaS)
  // ---------------------------------------------------------------------------
  {
    id: 'OOD-01-ops-compliance-facilities',
    domain: 'ops_compliance',
    split: 'ood_transfer_schema',
    question: 'List every warehouse facility with an uncertified safety inspection, an open regulatory citation, and an operating permit expiring in the next 60 days.',
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['org:logistics', 'region:west'],
    entities: [
      { stable_id: 'fac-oakland-04', canonical_name: 'Oakland Cold Storage #4', aliases: ['Oakland Depot 4', 'OAK-04'], scope: 'region:west', attributes: { entity_type: 'facility' } },
      { stable_id: 'fac-sparks-09', canonical_name: 'Sparks Distribution Center #9', aliases: ['Sparks Hub 9', 'SPK-09'], scope: 'region:west', attributes: { entity_type: 'facility' } },
      { stable_id: 'fac-tacoma-02', canonical_name: 'Tacoma Maritime Annex #2', aliases: ['Tacoma Annex', 'TAC-02'], scope: 'region:west', attributes: { entity_type: 'facility' } },
    ],
    docs: [
      doc({
        id: 'doc-ood01-oak-permit',
        kind: 'permit',
        recorded_at: '2026-09-04T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'OAK-04 Operating Permit & Inspection Record',
        body: 'Permit PRM-OAK-04 expires 2026-11-12. Annual fire-safety inspection explicitly uncertified.',
        structured: { record_type: 'contract', entity_ref: 'OAK-04', contract_id: 'PRM-OAK-04', expires_at: '2026-11-12', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-ood01-oak-citation',
        kind: 'citation',
        recorded_at: '2026-09-12T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'OAK-04 Open Regulatory Citation',
        body: 'Citation CIT-771 for Oakland Depot 4 remains open pending abatement.',
        structured: { record_type: 'support_issue', entity_ref: 'Oakland Depot 4', issue_id: 'CIT-771', status: 'open', opened_at: '2026-09-12' },
      }),
      doc({
        id: 'doc-ood01-spk-permit',
        kind: 'permit',
        recorded_at: '2026-09-05T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'SPK-09 Permit (Inspection Status Omitted)',
        body: 'Permit PRM-SPK-09 expires 2026-10-25. Inspection certification section left blank.',
        structured: { record_type: 'contract', entity_ref: 'SPK-09', contract_id: 'PRM-SPK-09', expires_at: '2026-10-25', signature_status: 'missing_signature_evidence' },
      }),
      doc({
        id: 'doc-ood01-spk-citation',
        kind: 'citation',
        recorded_at: '2026-09-14T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'SPK-09 Open Citation',
        body: 'Citation CIT-772 open.',
        structured: { record_type: 'support_issue', entity_ref: 'Sparks Hub 9', issue_id: 'CIT-772', status: 'open', opened_at: '2026-09-14' },
      }),
      doc({
        id: 'doc-ood01-tac-permit',
        kind: 'permit',
        recorded_at: '2026-09-06T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'TAC-02 Certified Permit',
        body: 'Permit PRM-TAC-02 expires 2026-10-28 and inspection is certified.',
        structured: { record_type: 'contract', entity_ref: 'TAC-02', contract_id: 'PRM-TAC-02', expires_at: '2026-10-28', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-ood01-tac-citation',
        kind: 'citation',
        recorded_at: '2026-09-15T08:00:00Z',
        authority_rank: 10,
        scope: 'region:west',
        title: 'TAC-02 Open Citation',
        body: 'Citation CIT-773 open.',
        structured: { record_type: 'support_issue', entity_ref: 'Tacoma Annex', issue_id: 'CIT-773', status: 'open', opened_at: '2026-09-15' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['fac-oakland-04'],
      expected_count: 1,
      forbidden_ids: ['fac-sparks-09', 'fac-tacoma-02'],
      required_evidence_by_id: { 'fac-oakland-04': ['doc-ood01-oak-permit', 'doc-ood01-oak-citation'] },
      expected_entity_predicate_states: { 'fac-oakland-04': 'explicit_negative', 'fac-sparks-09': 'missing_evidence', 'fac-tacoma-02': 'explicit_positive' },
      must_not_collapse_missing_to_unsigned: true,
      positive_control_min_scanned: 3,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Held-out OOD transfer family 1 (ops/compliance): non-SaaS facility/permit/citation schema verifying generic contract transfer.',
  },

  // ---------------------------------------------------------------------------
  // OOD-02: Out-of-domain transfer family 2 - Personal Household Memory (non-SaaS)
  // ---------------------------------------------------------------------------
  {
    id: 'OOD-02-personal-household-appliances',
    domain: 'personal_household',
    split: 'ood_transfer_schema',
    question: 'List every household appliance with an unregistered warranty, an active safety recall, and a service plan expiring in the next 60 days.',
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['home:primary'],
    entities: [
      { stable_id: 'app-heatpump-01', canonical_name: 'Basement Heat Pump', aliases: ['Heat Pump', 'HVAC Unit A'], scope: 'home:primary', attributes: { entity_type: 'appliance' } },
      { stable_id: 'app-washer-02', canonical_name: 'Laundry Front-Load Washer', aliases: ['Washer'], scope: 'home:primary', attributes: { entity_type: 'appliance' } },
    ],
    docs: [
      doc({
        id: 'doc-ood02-hp-plan',
        kind: 'service_plan',
        recorded_at: '2026-09-02T14:00:00Z',
        authority_rank: 10,
        scope: 'home:primary',
        title: 'Heat Pump Extended Service Plan',
        body: 'Plan PLAN-HP-1 expires 2026-11-20. Warranty card explicitly marked not yet registered.',
        structured: { record_type: 'contract', entity_ref: 'HVAC Unit A', contract_id: 'PLAN-HP-1', expires_at: '2026-11-20', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-ood02-hp-recall',
        kind: 'recall_notice',
        recorded_at: '2026-09-18T14:00:00Z',
        authority_rank: 10,
        scope: 'home:primary',
        title: 'Manufacturer Recall Notice R-44',
        body: 'Active open recall for Basement Heat Pump compressor relay.',
        structured: { record_type: 'support_issue', entity_ref: 'Heat Pump', issue_id: 'REC-44', status: 'open', opened_at: '2026-09-18' },
      }),
      doc({
        id: 'doc-ood02-washer-plan',
        kind: 'service_plan',
        recorded_at: '2026-09-03T14:00:00Z',
        authority_rank: 10,
        scope: 'home:primary',
        title: 'Washer Extended Service Plan',
        body: 'Plan PLAN-W-2 expires 2026-10-30. Warranty registered online.',
        structured: { record_type: 'contract', entity_ref: 'Washer', contract_id: 'PLAN-W-2', expires_at: '2026-10-30', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-ood02-washer-recall',
        kind: 'recall_notice',
        recorded_at: '2026-09-19T14:00:00Z',
        authority_rank: 10,
        scope: 'home:primary',
        title: 'Washer Recall Notice R-45',
        body: 'Active recall on Washer door latch.',
        structured: { record_type: 'support_issue', entity_ref: 'Laundry Front-Load Washer', issue_id: 'REC-45', status: 'open', opened_at: '2026-09-19' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['app-heatpump-01'],
      expected_count: 1,
      forbidden_ids: ['app-washer-02'],
      required_evidence_by_id: { 'app-heatpump-01': ['doc-ood02-hp-plan', 'doc-ood02-hp-recall'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Held-out OOD transfer family 2 (personal household memory): non-SaaS appliance/warranty/recall schema.',
  },

  // ---------------------------------------------------------------------------
  // OOD-03: Out-of-domain transfer family 3 - Engineering Incidents & Certs (non-SaaS)
  // ---------------------------------------------------------------------------
  {
    id: 'OOD-03-engineering-incidents-tls',
    domain: 'engineering_incidents',
    split: 'ood_transfer_schema',
    question: 'List every production service with an unapproved security waiver, an active SEV-2 incident, and a TLS certificate expiring in the next 60 days.',
    as_of: VERTICAL_SLICE_AS_OF,
    window_days: VERTICAL_SLICE_WINDOW_DAYS,
    principal_scopes: ['eng:prod'],
    entities: [
      { stable_id: 'svc-ledger-edge', canonical_name: 'Ledger Edge Proxy', aliases: ['ledger-edge', 'Ledger Proxy'], scope: 'eng:prod', attributes: { entity_type: 'service' } },
      { stable_id: 'svc-search-gateway', canonical_name: 'Search Query Gateway', aliases: ['search-gw'], scope: 'eng:prod', attributes: { entity_type: 'service' } },
    ],
    docs: [
      doc({
        id: 'doc-ood03-ledger-cert',
        kind: 'tls_certificate',
        recorded_at: '2026-09-10T06:00:00Z',
        authority_rank: 10,
        scope: 'eng:prod',
        title: 'ledger-edge TLS Cert Inventory',
        body: 'Certificate CERT-LEDGER-9 expires 2026-10-19. Security exception waiver explicitly unapproved/unsigned.',
        structured: { record_type: 'contract', entity_ref: 'ledger-edge', contract_id: 'CERT-LEDGER-9', expires_at: '2026-10-19', signature_status: 'explicit_unsigned' },
      }),
      doc({
        id: 'doc-ood03-ledger-inc',
        kind: 'incident',
        recorded_at: '2026-09-28T06:00:00Z',
        authority_rank: 10,
        scope: 'eng:prod',
        title: 'INC-9910 Active SEV-2',
        body: 'Active SEV-2 latency incident on Ledger Proxy.',
        structured: { record_type: 'support_issue', entity_ref: 'Ledger Proxy', issue_id: 'INC-9910', status: 'open', opened_at: '2026-09-28' },
      }),
      doc({
        id: 'doc-ood03-search-cert',
        kind: 'tls_certificate',
        recorded_at: '2026-09-10T06:00:00Z',
        authority_rank: 10,
        scope: 'eng:prod',
        title: 'search-gw TLS Cert Inventory',
        body: 'Certificate CERT-SEARCH-4 expires 2026-10-19. Security waiver approved.',
        structured: { record_type: 'contract', entity_ref: 'search-gw', contract_id: 'CERT-SEARCH-4', expires_at: '2026-10-19', signature_status: 'explicit_signed' },
      }),
      doc({
        id: 'doc-ood03-search-inc',
        kind: 'incident',
        recorded_at: '2026-09-28T06:00:00Z',
        authority_rank: 10,
        scope: 'eng:prod',
        title: 'INC-9911 Active SEV-2',
        body: 'Active SEV-2 on search-gw.',
        structured: { record_type: 'support_issue', entity_ref: 'Search Query Gateway', issue_id: 'INC-9911', status: 'open', opened_at: '2026-09-28' },
      }),
    ],
    corpus_state: {},
    expected: {
      completeness: 'complete',
      expected_ids: ['svc-ledger-edge'],
      expected_count: 1,
      forbidden_ids: ['svc-search-gateway'],
      required_evidence_by_id: { 'svc-ledger-edge': ['doc-ood03-ledger-cert', 'doc-ood03-ledger-inc'] },
      positive_control_min_scanned: 2,
    },
    invariants: ['NK_POSITIVE_CONTROL_EXECUTION'],
    description: 'Held-out OOD transfer family 3 (engineering incidents/TLS): non-SaaS service/waiver/incident/cert schema.',
  },
];

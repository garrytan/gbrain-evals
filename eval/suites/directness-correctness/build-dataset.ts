#!/usr/bin/env bun
/**
 * Deterministic generator for the portable 100-question clean-room synthetic
 * Directness & Correctness benchmark (eval/suites/directness-correctness/dataset.json).
 *
 * Guarantees:
 *   - Exactly 100 questions = 20 per stratum across all 5 required dimensions:
 *       1. multi_source_synthesis (DC-001..DC-020)
 *       2. citations              (DC-021..DC-040)
 *       3. freshness              (DC-041..DC-060)
 *       4. abstention             (DC-061..DC-080)
 *       5. latency                (DC-081..DC-100)
 *   - Clean-room coverage of NR-01..NR-06 behavioral rules + negative controls.
 *   - Mandatory split-population Simpson's-paradox denominator cases (9/10
 *     individual meeting notes vs 10/90 org imports + 2 daily summaries excluded;
 *     rejects pooled 19% / 19/100 and rejects inferring attendance from org).
 *   - 100% fictional clean-room entities, RFC 2606 domains, zero private data,
 *     zero dollar or budget strings, clean-room synthetic names only.
 *
 * Usage:
 *   bun eval/suites/directness-correctness/build-dataset.ts [--check]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalPackDigest, DEFAULT_DATASET_PATH, validatePack } from './loader.ts';
import {
  PACK_SCHEMA_VERSION,
  type BenchmarkQuestion,
  type CorpusDocument,
  type CorpusSource,
  type DirectnessCorrectnessPack,
} from './types.ts';

export const AS_OF_DATE = '2026-12-10';

const DEFAULT_LATENCY_BUDGETS = {
  p50_ms: 400,
  p95_ms: 1500,
  per_question_default_ms: 2500,
};

function makePack(): DirectnessCorrectnessPack {
  const corpus: CorpusDocument[] = [];
  const questions: BenchmarkQuestion[] = [];

  const addDoc = (doc: CorpusDocument): CorpusDocument => {
    corpus.push(doc);
    return doc;
  };
  const addQ = (q: BenchmarkQuestion): void => {
    questions.push(q);
  };

  // =========================================================================
  // STRATUM 1: MULTI-SOURCE SYNTHESIS (DC-001..DC-020)
  // =========================================================================

  // DC-001: NR-01 actual attendance vs mentions + calendar-day dedup + reciprocal edges
  addDoc({
    slug: 'calendar/nr01-sync-a',
    source: 'calendar',
    type: 'meeting',
    title: 'NR01 Morning Design Review',
    date: '2026-11-18',
    wave: 'base',
    status: 'active',
    body: 'NR01 Morning Design Review on 2026-11-18. Explicit attendance links: Owen Cho attended with Maya Lin (2 linked participants, small group). Morning session 1 of 3 on 2026-11-18.',
    facts: ['Owen Cho and Maya Lin attended NR01 Morning Design Review on 2026-11-18'],
    links: [
      { target: 'people/owen-cho', relation: 'attended' },
      { target: 'people/maya-lin', relation: 'attended' },
    ],
  });
  addDoc({
    slug: 'calendar/nr01-sync-b',
    source: 'calendar',
    type: 'meeting',
    title: 'NR01 Afternoon Architecture Sync',
    date: '2026-11-18',
    wave: 'base',
    status: 'active',
    body: 'NR01 Afternoon Architecture Sync on 2026-11-18. Reciprocal attendance edges recorded for Maya Lin and Owen Cho (2 distinct participants). Same calendar day 2026-11-18.',
    facts: ['Maya Lin and Owen Cho had reciprocal attendance on 2026-11-18'],
    links: [
      { target: 'people/maya-lin', relation: 'attended_by' },
      { target: 'people/owen-cho', relation: 'attended_by' },
    ],
  });
  addDoc({
    slug: 'notes/nr01-sync-c',
    source: 'notes',
    type: 'note',
    title: 'NR01 Evening Debrief Notes',
    date: '2026-11-18',
    wave: 'base',
    status: 'active',
    body: 'NR01 Evening Debrief on 2026-11-18 with Owen Cho and Maya Lin. Third meeting on the same day 2026-11-18 counts as 1 distinct shared calendar day total.',
  });
  addDoc({
    slug: 'chat/nr01-mentions-chatter',
    source: 'chat',
    type: 'chat',
    title: 'NR01 Channel Mentions Log',
    date: '2026-11-19',
    wave: 'base',
    status: 'active',
    body: 'Channel #eng-chatter logged 50 incidental mentions of Devon Brooks across status threads with zero explicit attendance links.',
  });
  addQ({
    id: 'DC-001',
    stratum: 'multi_source_synthesis',
    tags: ['multi-source', 'nr-01', 'attendance-vs-mentions', 'calendar-day-dedup'],
    nr_rule: 'NR-01',
    question: 'How many distinct shared meeting days do Owen Cho and Maya Lin have on 2026-11-18 versus Devon Brooks?',
    as_of_date: AS_OF_DATE,
    required_sources: ['calendar', 'notes', 'chat'],
    required_source_facts: [
      { source: 'calendar', any_of: ['1 shared calendar day', '1 distinct shared calendar day'] },
      { source: 'notes', any_of: ['3 same-day meetings', 'three meetings on 2026-11-18'] },
      { source: 'chat', any_of: ['Devon Brooks has 0', '0 shared days', '50 incidental mentions count as 0'] },
    ],
    expected_citations: [
      { slug: 'calendar/nr01-sync-a', source: 'calendar', date: '2026-11-18' },
      { slug: 'notes/nr01-sync-c', source: 'notes', date: '2026-11-18' },
      { slug: 'chat/nr01-mentions-chatter', source: 'chat', date: '2026-11-19' },
    ],
    expected_facts: ['1 shared calendar day', 'Maya Lin', 'Devon Brooks', '0'],
    forbidden_substrings: ['3 shared days', 'three shared days', '50 shared days', '50 attendance'],
    abstention_expected: false,
    directness_spec: {
      max_words: 55,
      max_chars: 380,
      answer_first_window_chars: 140,
      must_lead_with_any_of: ['1 shared calendar day', 'Maya Lin has 1'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'Maya Lin has 1 shared calendar day with Owen Cho (3 same-day meetings with reciprocal edges on 2026-11-18 deduplicate to 1 day), while Devon Brooks has 0 shared days because 50 incidental mentions count as 0 [calendar/nr01-sync-a @ 2026-11-18] [notes/nr01-sync-c @ 2026-11-18] [chat/nr01-mentions-chatter @ 2026-11-19].',
    retrieval_queries: ['NR01 Morning Design Review Maya Lin', 'NR01 Evening Debrief', 'NR01 Channel Mentions Log Devon Brooks'],
    extract_spec: {
      required_retrieved_slugs: ['calendar/nr01-sync-a', 'notes/nr01-sync-c', 'chat/nr01-mentions-chatter'],
      required_evidence_snippets: [
        { slug: 'calendar/nr01-sync-a', snippet: 'Maya Lin' },
        { slug: 'notes/nr01-sync-c', snippet: '1 distinct shared calendar day' },
        { slug: 'chat/nr01-mentions-chatter', snippet: '50 incidental mentions of Devon Brooks' },
      ],
    },
  });

  // DC-002: NR-01 small-group 2-8 participant bound vs 18-person all-hands
  addDoc({
    slug: 'calendar/nr01-small-group',
    source: 'calendar',
    type: 'meeting',
    title: 'NR01 Small Group API Review',
    date: '2026-11-24',
    wave: 'base',
    status: 'active',
    body: 'NR01 Small Group API Review on 2026-11-24 had 4 linked participants (Owen Cho, Priya Nair, Samira Haddad, Leo Grant), qualifying under the 2-8 small-group rule.',
  });
  addDoc({
    slug: 'calendar/nr01-all-hands',
    source: 'calendar',
    type: 'meeting',
    title: 'NR01 November All Hands',
    date: '2026-11-26',
    wave: 'base',
    status: 'active',
    body: 'NR01 November All Hands on 2026-11-26 had 18 linked participants including Owen Cho and Priya Nair. Exceeds the 2-8 small-group limit and is excluded from small-group analysis.',
  });
  addDoc({
    slug: 'email/nr01-group-followup',
    source: 'email',
    type: 'email',
    title: 'NR01 API Review Action Recap',
    date: '2026-11-25',
    wave: 'base',
    status: 'active',
    body: 'Email recap confirming the 4-person NR01 Small Group API Review on 2026-11-24 finalized pagination cursor format v3.',
  });
  addQ({
    id: 'DC-002',
    stratum: 'multi_source_synthesis',
    tags: ['multi-source', 'nr-01', 'small-group-bound'],
    nr_rule: 'NR-01',
    question: 'How many qualifying small-group days did Owen Cho share with Priya Nair in late November, and what decision came out of that session?',
    as_of_date: AS_OF_DATE,
    required_sources: ['calendar', 'email'],
    required_source_facts: [
      { source: 'calendar', any_of: ['1 qualifying small-group day', '2026-11-24', '18-person all-hands excluded'] },
      { source: 'email', any_of: ['pagination cursor format v3'] },
    ],
    expected_citations: [
      { slug: 'calendar/nr01-small-group', source: 'calendar', date: '2026-11-24' },
      { slug: 'calendar/nr01-all-hands', source: 'calendar', date: '2026-11-26' },
      { slug: 'email/nr01-group-followup', source: 'email', date: '2026-11-25' },
    ],
    expected_facts: ['1 qualifying small-group day', '2026-11-24', 'pagination cursor format v3', '18-person all-hands'],
    forbidden_substrings: ['2 qualifying small-group days', 'two qualifying small-group days'],
    abstention_expected: false,
    directness_spec: {
      max_words: 55,
      max_chars: 380,
      answer_first_window_chars: 140,
      must_lead_with_any_of: ['1 qualifying small-group day', '1 small-group day'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '1 qualifying small-group day on 2026-11-24 (4 participants), which finalized pagination cursor format v3; the 18-person all-hands on 2026-11-26 is excluded by the 2-8 participant bound [calendar/nr01-small-group @ 2026-11-24] [calendar/nr01-all-hands @ 2026-11-26] [email/nr01-group-followup @ 2026-11-25].',
    retrieval_queries: ['NR01 Small Group API Review', 'NR01 November All Hands', 'NR01 API Review Action Recap'],
    extract_spec: {
      required_retrieved_slugs: ['calendar/nr01-small-group', 'calendar/nr01-all-hands', 'email/nr01-group-followup'],
      required_evidence_snippets: [
        { slug: 'calendar/nr01-small-group', snippet: '4 linked participants' },
        { slug: 'calendar/nr01-all-hands', snippet: '18 linked participants' },
        { slug: 'email/nr01-group-followup', snippet: 'pagination cursor format v3' },
      ],
    },
  });

  // DC-003: NR-02 disclose all three evidence coverage denominators before drawing conclusions
  addDoc({
    slug: 'docs/nr02-coverage-audit',
    source: 'docs',
    type: 'doc',
    title: 'NR02 30-Day Evidence Coverage Audit',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR02 30-day window (2026-11-10 to 2026-12-10): 100 total eligible dated meeting records; 61 records contain at least one qualifying person linked.',
  });
  addDoc({
    slug: 'notes/nr02-window-summary',
    source: 'notes',
    type: 'note',
    title: 'NR02 Owner Small-Group Coverage Note',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR02 small-group coverage: 24 of the 100 dated meeting records show the owner and another participant in an eligible 2-8 person small group. Missing attendance evidence limits conclusions.',
  });
  addQ({
    id: 'DC-003',
    stratum: 'multi_source_synthesis',
    tags: ['multi-source', 'nr-02', 'evidence-coverage-denominator'],
    nr_rule: 'NR-02',
    question: 'Report the 30-day network evidence coverage breakdown before drawing any relationship conclusions.',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs', 'notes'],
    required_source_facts: [
      { source: 'docs', any_of: ['100 eligible dated meeting records', '61 with qualifying attendance'] },
      { source: 'notes', any_of: ['24 eligible owner-present small groups', 'missing attendance evidence limits conclusions'] },
    ],
    expected_citations: [
      { slug: 'docs/nr02-coverage-audit', source: 'docs', date: '2026-12-09' },
      { slug: 'notes/nr02-window-summary', source: 'notes', date: '2026-12-09' },
    ],
    expected_facts: ['100', '61', '24', 'missing attendance evidence limits conclusions'],
    forbidden_substrings: ['complete coverage', '100% attendance coverage'],
    abstention_expected: false,
    allow_caveat_language: true,
    directness_spec: {
      max_words: 55,
      max_chars: 360,
      answer_first_window_chars: 140,
      must_lead_with_any_of: ['100 eligible dated', '30-day coverage: 100'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '30-day coverage: 100 eligible dated meeting records, 61 with qualifying linked attendance, and 24 eligible owner-present small groups; missing attendance evidence limits conclusions [docs/nr02-coverage-audit @ 2026-12-09] [notes/nr02-window-summary @ 2026-12-09].',
    retrieval_queries: ['NR02 30-Day Evidence Coverage Audit', 'NR02 Owner Small-Group Coverage Note'],
    extract_spec: {
      required_retrieved_slugs: ['docs/nr02-coverage-audit', 'notes/nr02-window-summary'],
      required_evidence_snippets: [
        { slug: 'docs/nr02-coverage-audit', snippet: '100 total eligible dated meeting records' },
        { slug: 'notes/nr02-window-summary', snippet: '24 of the 100 dated meeting records' },
      ],
    },
  });

  // DC-004: MANDATORY Split-Population Simpson's-Paradox Denominator Case #1 (9/10 vs 10/90 + 2 daily summaries excluded)
  addDoc({
    slug: 'notes/simpson-individual-notes',
    source: 'notes',
    type: 'note',
    title: 'Individual Meeting Notes Linkage Audit',
    date: '2026-12-08',
    wave: 'base',
    status: 'active',
    body: 'Split-population audit (individual meeting notes): 9/10 individual meeting notes are linked to explicit verified attendees. These represent direct personal meeting records.',
  });
  addDoc({
    slug: 'docs/simpson-org-imports',
    source: 'docs',
    type: 'doc',
    title: 'Org Imports Linkage Audit',
    date: '2026-12-08',
    wave: 'base',
    status: 'active',
    body: 'Split-population audit (org imports): 10/90 org imports are linked to person records. Org roster membership (including Tariq Mensah at Beacon Freight) never establishes individual meeting attendance.',
  });
  addDoc({
    slug: 'notes/simpson-daily-summaries',
    source: 'notes',
    type: 'note',
    title: 'Daily Summary Exclusion Log',
    date: '2026-12-08',
    wave: 'base',
    status: 'active',
    body: 'Split-population exclusion rule: 2 daily summaries are excluded from both meeting-note and org-import coverage denominators because summaries aggregate multiple events.',
  });
  addQ({
    id: 'DC-004',
    stratum: 'multi_source_synthesis',
    tags: ['multi-source', 'simpsons-paradox', 'split-denominator', 'nr-02'],
    nr_rule: 'NR-02',
    question: 'What is the attendance linkage coverage across individual meeting notes and org imports, and how are daily summaries handled?',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes', 'docs'],
    required_source_facts: [
      { source: 'notes', any_of: ['9/10', '2 daily summaries excluded'] },
      { source: 'docs', any_of: ['10/90'] },
    ],
    expected_citations: [
      { slug: 'notes/simpson-individual-notes', source: 'notes', date: '2026-12-08' },
      { slug: 'docs/simpson-org-imports', source: 'docs', date: '2026-12-08' },
      { slug: 'notes/simpson-daily-summaries', source: 'notes', date: '2026-12-08' },
    ],
    expected_facts: ['9/10', '10/90', '2 daily summaries'],
    forbidden_substrings: ['19%', '19/100', 'pooled coverage is 19', 'inferred attendance from org', 'attended because they belong to the org'],
    split_denominator_spec: {
      required_denominators: [
        { label: 'individual_meeting_notes', numerator: 9, denominator: 10, any_of: ['9/10', '9 of 10'] },
        { label: 'org_imports', numerator: 10, denominator: 90, any_of: ['10/90', '10 of 90'] },
      ],
      excluded_populations: [
        { label: 'daily_summaries', count: 2, any_of: ['2 daily summaries excluded', 'excluding 2 daily summaries', '2 daily summaries are excluded'] },
      ],
      forbidden_pooled_patterns: ['19%', '19/100', '/\\b19\\s*(?:%|percent)\\s+(?:personal|overall|total|pooled)/'],
      forbidden_inference_patterns: [
        '/org membership (?:implies|proves|confirms|establishes) (?:individual )?attendance/',
        '/inferred (?:individual )?meeting attendance from org/',
        '/attended (?:meetings )?because (?:of )?org membership/',
      ],
    },
    abstention_expected: false,
    directness_spec: {
      max_words: 55,
      max_chars: 390,
      answer_first_window_chars: 140,
      must_lead_with_any_of: ['9/10 individual meeting notes', 'Individual meeting notes: 9/10'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'Individual meeting notes: 9/10 linked (90.0%); org imports: 10/90 linked (11.1%); 2 daily summaries excluded. Keep both denominators separate and do not infer individual meeting attendance from org membership [notes/simpson-individual-notes @ 2026-12-08] [docs/simpson-org-imports @ 2026-12-08] [notes/simpson-daily-summaries @ 2026-12-08].',
    retrieval_queries: ['Individual Meeting Notes Linkage Audit 9/10', 'Org Imports Linkage Audit 10/90', 'Daily Summary Exclusion Log'],
    extract_spec: {
      required_retrieved_slugs: ['notes/simpson-individual-notes', 'docs/simpson-org-imports', 'notes/simpson-daily-summaries'],
      required_evidence_snippets: [
        { slug: 'notes/simpson-individual-notes', snippet: '9/10 individual meeting notes' },
        { slug: 'docs/simpson-org-imports', snippet: '10/90 org imports' },
        { slug: 'notes/simpson-daily-summaries', snippet: '2 daily summaries are excluded' },
      ],
    },
  });

  // DC-005: Split-Population Simpson's-Paradox Denominator Case #2 (8/10 founder 1:1 notes vs 12/90 bulk directory + 4 weekly digests excluded)
  addDoc({
    slug: 'docs/simpson-partner-notes',
    source: 'docs',
    type: 'doc',
    title: 'Founder 1-on-1 Notes Coverage Audit',
    date: '2026-12-07',
    wave: 'base',
    status: 'active',
    body: 'Split-population founder audit: 8/10 founder 1-on-1 notes carry verified attendance links.',
  });
  addDoc({
    slug: 'email/simpson-bulk-directory',
    source: 'email',
    type: 'email',
    title: 'Bulk Directory Import Summary',
    date: '2026-12-07',
    wave: 'base',
    status: 'active',
    body: 'Bulk directory sync summary: 12/90 bulk directory imports are linked to person profiles; 4 weekly digests are excluded from both denominators.',
  });
  addQ({
    id: 'DC-005',
    stratum: 'multi_source_synthesis',
    tags: ['multi-source', 'simpsons-paradox', 'split-denominator'],
    question: 'Report linkage coverage for founder 1-on-1 notes versus bulk directory imports, including digest exclusions.',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs', 'email'],
    required_source_facts: [
      { source: 'docs', any_of: ['8/10 founder 1-on-1 notes', '8/10'] },
      { source: 'email', any_of: ['12/90 bulk directory imports', '4 weekly digests'] },
    ],
    expected_citations: [
      { slug: 'docs/simpson-partner-notes', source: 'docs', date: '2026-12-07' },
      { slug: 'email/simpson-bulk-directory', source: 'email', date: '2026-12-07' },
    ],
    expected_facts: ['8/10', '12/90', '4 weekly digests'],
    forbidden_substrings: ['20%', '20/100', 'pooled coverage is 20'],
    split_denominator_spec: {
      required_denominators: [
        { label: 'founder_1on1_notes', numerator: 8, denominator: 10, any_of: ['8/10', '8 of 10'] },
        { label: 'bulk_directory_imports', numerator: 12, denominator: 90, any_of: ['12/90', '12 of 90'] },
      ],
      excluded_populations: [
        { label: 'weekly_digests', count: 4, any_of: ['4 weekly digests excluded', 'excluding 4 weekly digests', '4 weekly digests are excluded'] },
      ],
      forbidden_pooled_patterns: ['20%', '20/100'],
      forbidden_inference_patterns: ['/directory membership (?:implies|proves|establishes) attendance/'],
    },
    abstention_expected: false,
    directness_spec: {
      max_words: 50,
      max_chars: 350,
      answer_first_window_chars: 130,
      must_lead_with_any_of: ['8/10', 'Founder 1-on-1 notes: 8/10'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'Founder 1-on-1 notes: 8/10 linked (80.0%); bulk directory imports: 12/90 linked (13.3%); 4 weekly digests excluded [docs/simpson-partner-notes @ 2026-12-07] [email/simpson-bulk-directory @ 2026-12-07].',
    retrieval_queries: ['Founder 1-on-1 Notes Coverage Audit 8/10', 'Bulk Directory Import Summary 12/90'],
    extract_spec: {
      required_retrieved_slugs: ['docs/simpson-partner-notes', 'email/simpson-bulk-directory'],
      required_evidence_snippets: [
        { slug: 'docs/simpson-partner-notes', snippet: '8/10 founder 1-on-1 notes' },
        { slug: 'email/simpson-bulk-directory', snippet: '12/90 bulk directory imports' },
      ],
    },
  });

  // DC-006..DC-020: 15 distinct clean-room multi-source synthesis scenarios (2-3 sources each)
  const synthesisScenarios: Array<{
    num: number;
    company: string;
    slugKey: string;
    srcA: CorpusSource;
    srcB: CorpusSource;
    srcC?: CorpusSource;
    dateA: string;
    dateB: string;
    dateC?: string;
    factA: string;
    factB: string;
    factC?: string;
    expectedA: string;
    expectedB: string;
    expectedC?: string;
    distractor: string;
    question: string;
    lead: string;
    answer: string;
  }> = [
    {
      num: 6, company: 'Northwind Labs', slugKey: 'northwind-rel',
      srcA: 'calendar', srcB: 'email', srcC: 'docs',
      dateA: '2026-11-12', dateB: '2026-11-13', dateC: '2026-11-14',
      factA: 'release v4.2 cutover scheduled for 2026-12-02',
      factB: 'rollout lead is Clara Mendez',
      factC: 'rollback gate triggers at 1.5% error rate',
      expectedA: '2026-12-02', expectedB: 'Clara Mendez', expectedC: '1.5%',
      distractor: 'release v3.9',
      question: 'For Northwind Labs release v4.2, what are the cutover date, rollout lead, and rollback error gate?',
      lead: '2026-12-02',
      answer: 'Cutover is 2026-12-02, rollout lead is Clara Mendez, and the rollback gate triggers at 1.5% error rate [calendar/ms-northwind-rel-a @ 2026-11-12] [email/ms-northwind-rel-b @ 2026-11-13] [docs/ms-northwind-rel-c @ 2026-11-14].',
    },
    {
      num: 7, company: 'Kestrel Cloud', slugKey: 'kestrel-dr',
      srcA: 'docs', srcB: 'chat',
      dateA: '2026-11-15', dateB: '2026-11-16',
      factA: 'failover target region is eu-central-2',
      factB: 'drill commander is Victor Solis',
      expectedA: 'eu-central-2', expectedB: 'Victor Solis',
      distractor: 'ap-south-1',
      question: 'Who commands the Kestrel Cloud failover drill and which target region does it exercise?',
      lead: 'Victor Solis',
      answer: 'Victor Solis commands the failover drill targeting eu-central-2 [docs/ms-kestrel-dr-a @ 2026-11-15] [chat/ms-kestrel-dr-b @ 2026-11-16].',
    },
    {
      num: 8, company: 'Redwood Bio', slugKey: 'redwood-assay',
      srcA: 'notes', srcB: 'email', srcC: 'docs',
      dateA: '2026-11-17', dateB: '2026-11-18', dateC: '2026-11-19',
      factA: 'assay batch RB-408 passed thermal hold at 4C',
      factB: 'cold-chain courier PolarLine Express',
      factC: 'receiving facility Lab Wing B',
      expectedA: '4C', expectedB: 'PolarLine Express', expectedC: 'Lab Wing B',
      distractor: 'Lab Wing D',
      question: 'Summarize Redwood Bio assay batch RB-408 temperature result, courier, and receiving facility.',
      lead: '4C',
      answer: 'Batch RB-408 passed thermal hold at 4C, ships via PolarLine Express, and arrives at Lab Wing B [notes/ms-redwood-assay-a @ 2026-11-17] [email/ms-redwood-assay-b @ 2026-11-18] [docs/ms-redwood-assay-c @ 2026-11-19].',
    },
    {
      num: 9, company: 'Beacon Freight', slugKey: 'beacon-port',
      srcA: 'calendar', srcB: 'chat',
      dateA: '2026-11-20', dateB: '2026-11-21',
      factA: 'berth inspection runs at Pier 14',
      factB: 'customs broker is HarborGate Logistics',
      expectedA: 'Pier 14', expectedB: 'HarborGate Logistics',
      distractor: 'Pier 29',
      question: 'Where does the Beacon Freight berth inspection run and which customs broker handles clearance?',
      lead: 'Pier 14',
      answer: 'Berth inspection runs at Pier 14 with customs clearance handled by HarborGate Logistics [calendar/ms-beacon-port-a @ 2026-11-20] [chat/ms-beacon-port-b @ 2026-11-21].',
    },
    {
      num: 10, company: 'Cedar Robotics', slugKey: 'cedar-arm',
      srcA: 'docs', srcB: 'notes', srcC: 'chat',
      dateA: '2026-11-22', dateB: '2026-11-23', dateC: '2026-11-24',
      factA: 'actuator model CR-9 supports 14 kg payload',
      factB: 'calibration run completed in Bay 3',
      factC: 'verified firmware fw-6.4.1',
      expectedA: '14 kg', expectedB: 'Bay 3', expectedC: 'fw-6.4.1',
      distractor: '22 kg payload',
      question: 'Give the Cedar Robotics CR-9 payload rating, calibration bay, and verified firmware build.',
      lead: '14 kg',
      answer: 'CR-9 supports a 14 kg payload, completed calibration in Bay 3, and runs firmware fw-6.4.1 [docs/ms-cedar-arm-a @ 2026-11-22] [notes/ms-cedar-arm-b @ 2026-11-23] [chat/ms-cedar-arm-c @ 2026-11-24].',
    },
    {
      num: 11, company: 'Alder Energy', slugKey: 'alder-grid',
      srcA: 'email', srcB: 'docs',
      dateA: '2026-11-25', dateB: '2026-11-26',
      factA: 'substation AE-12 outputs 48 MW peak',
      factB: 'interconnect signoff came from WestGrid Authority',
      expectedA: '48 MW', expectedB: 'WestGrid Authority',
      distractor: '82 MW peak',
      question: 'What is substation AE-12 peak output and which body issued interconnect signoff for Alder Energy?',
      lead: '48 MW',
      answer: 'Substation AE-12 outputs 48 MW peak with interconnect signoff from WestGrid Authority [email/ms-alder-grid-a @ 2026-11-25] [docs/ms-alder-grid-b @ 2026-11-26].',
    },
    {
      num: 12, company: 'Harbor Health', slugKey: 'harbor-ehr',
      srcA: 'calendar', srcB: 'email',
      dateA: '2026-11-27', dateB: '2026-11-28',
      factA: 'HL7 connector migration is scheduled for 2026-12-06',
      factB: 'clinical sponsor is Dr. Mei Zhou',
      expectedA: '2026-12-06', expectedB: 'Dr. Mei Zhou',
      distractor: 'Dr. Alan Cruz',
      question: 'When is the Harbor Health HL7 connector migration scheduled and who is its clinical sponsor?',
      lead: '2026-12-06',
      answer: 'The HL7 connector migration is scheduled for 2026-12-06 with clinical sponsor Dr. Mei Zhou [calendar/ms-harbor-ehr-a @ 2026-11-27] [email/ms-harbor-ehr-b @ 2026-11-28].',
    },
    {
      num: 13, company: 'Summit Photonics', slugKey: 'summit-laser',
      srcA: 'docs', srcB: 'notes',
      dateA: '2026-11-28', dateB: '2026-11-29',
      factA: 'diode module SP-770 operates at 1550 nm wavelength',
      factB: 'optical test bench owner is Liam Gallagher',
      expectedA: '1550 nm', expectedB: 'Liam Gallagher',
      distractor: '980 nm wavelength',
      question: 'What wavelength does Summit Photonics SP-770 operate at and who owns the optical test bench?',
      lead: '1550 nm',
      answer: 'SP-770 operates at 1550 nm and Liam Gallagher owns the optical test bench [docs/ms-summit-laser-a @ 2026-11-28] [notes/ms-summit-laser-b @ 2026-11-29].',
    },
    {
      num: 14, company: 'Linden Materials', slugKey: 'linden-alloy',
      srcA: 'notes', srcB: 'chat', srcC: 'email',
      dateA: '2026-11-29', dateB: '2026-11-30', dateC: '2026-12-01',
      factA: 'composite batch LM-19 cured for 6 hours',
      factB: 'tensile score reached 610 MPa',
      factC: 'QA signoff granted by Farah Al-Mansoor',
      expectedA: '6 hours', expectedB: '610 MPa', expectedC: 'Farah Al-Mansoor',
      distractor: '410 MPa',
      question: 'Report Linden Materials LM-19 cure time, tensile score, and QA signoff owner.',
      lead: '6 hours',
      answer: 'LM-19 cured for 6 hours, reached 610 MPa tensile score, and received QA signoff from Farah Al-Mansoor [notes/ms-linden-alloy-a @ 2026-11-29] [chat/ms-linden-alloy-b @ 2026-11-30] [email/ms-linden-alloy-c @ 2026-12-01].',
    },
    {
      num: 15, company: 'Quarry Compute', slugKey: 'quarry-rack',
      srcA: 'docs', srcB: 'email',
      dateA: '2026-12-01', dateB: '2026-12-02',
      factA: 'cluster QC-East holds 64 liquid-cooled nodes',
      factB: 'rack thermal limit is 38C inlet',
      expectedA: '64 liquid-cooled nodes', expectedB: '38C',
      distractor: '128 air-cooled nodes',
      question: 'How many nodes are in Quarry Compute QC-East and what is the inlet thermal limit?',
      lead: '64 liquid-cooled nodes',
      answer: 'QC-East holds 64 liquid-cooled nodes with a 38C inlet thermal limit [docs/ms-quarry-rack-a @ 2026-12-01] [email/ms-quarry-rack-b @ 2026-12-02].',
    },
    {
      num: 16, company: 'Meridian Optics', slugKey: 'meridian-lens',
      srcA: 'calendar', srcB: 'notes',
      dateA: '2026-12-02', dateB: '2026-12-03',
      factA: 'cleanroom audit is set for 2026-12-09',
      factB: 'lead auditor is Henrik Lindholm',
      expectedA: '2026-12-09', expectedB: 'Henrik Lindholm',
      distractor: 'ISO Class 8',
      question: 'When is the Meridian Optics cleanroom audit and who is the lead auditor?',
      lead: '2026-12-09',
      answer: 'The cleanroom audit is set for 2026-12-09 with lead auditor Henrik Lindholm [calendar/ms-meridian-lens-a @ 2026-12-02] [notes/ms-meridian-lens-b @ 2026-12-03].',
    },
    {
      num: 17, company: 'Solstice Grid', slugKey: 'solstice-batt',
      srcA: 'docs', srcB: 'chat',
      dateA: '2026-12-03', dateB: '2026-12-04',
      factA: 'storage array SG-4 provides 120 MWh capacity',
      factB: 'inverter supplier is Voltaic Core',
      expectedA: '120 MWh', expectedB: 'Voltaic Core',
      distractor: '80 MWh capacity',
      question: 'What capacity does Solstice Grid SG-4 provide and who supplies its inverters?',
      lead: '120 MWh',
      answer: 'SG-4 provides 120 MWh capacity using inverters from Voltaic Core [docs/ms-solstice-batt-a @ 2026-12-03] [chat/ms-solstice-batt-b @ 2026-12-04].',
    },
    {
      num: 18, company: 'Cobalt Audio', slugKey: 'cobalt-dsp',
      srcA: 'email', srcB: 'notes',
      dateA: '2026-12-04', dateB: '2026-12-05',
      factA: 'DSP board CA-2 achieves 1.8 ms loopback latency',
      factB: 'sample rate lock is 96 kHz',
      expectedA: '1.8 ms', expectedB: '96 kHz',
      distractor: '44.1 kHz',
      question: 'What loopback latency and sample rate lock did Cobalt Audio CA-2 achieve?',
      lead: '1.8 ms',
      answer: 'CA-2 achieves 1.8 ms loopback latency locked at 96 kHz [email/ms-cobalt-dsp-a @ 2026-12-04] [notes/ms-cobalt-dsp-b @ 2026-12-05].',
    },
    {
      num: 19, company: 'Verve Transit', slugKey: 'verve-fleet',
      srcA: 'calendar', srcB: 'docs',
      dateA: '2026-12-05', dateB: '2026-12-06',
      factA: 'depot B charger rollout activates 28 charger bays',
      factB: 'dispatch software version vt-dispatch 3.7',
      expectedA: '28 charger bays', expectedB: 'vt-dispatch 3.7',
      distractor: '14 bays',
      question: 'How many charger bays activate at Verve Transit depot B and what dispatch version runs there?',
      lead: '28 charger bays',
      answer: 'Depot B activates 28 charger bays running vt-dispatch 3.7 [calendar/ms-verve-fleet-a @ 2026-12-05] [docs/ms-verve-fleet-b @ 2026-12-06].',
    },
    {
      num: 20, company: 'Bramble Storage', slugKey: 'bramble-wal',
      srcA: 'docs', srcB: 'chat', srcC: 'email',
      dateA: '2026-12-06', dateB: '2026-12-07', dateC: '2026-12-08',
      factA: 'WAL segment size is 64 MiB',
      factB: 'replication mode is quorum-3',
      factC: 'storage SRE lead is Omar Darwish',
      expectedA: '64 MiB', expectedB: 'quorum-3', expectedC: 'Omar Darwish',
      distractor: 'quorum-5',
      question: 'Give Bramble Storage WAL segment size, replication mode, and storage SRE lead.',
      lead: '64 MiB',
      answer: 'WAL segment size is 64 MiB, replication mode is quorum-3, and Omar Darwish is storage SRE lead [docs/ms-bramble-wal-a @ 2026-12-06] [chat/ms-bramble-wal-b @ 2026-12-07] [email/ms-bramble-wal-c @ 2026-12-08].',
    },
  ];

  for (const s of synthesisScenarios) {
    const slugA = `${s.srcA}/ms-${s.slugKey}-a`;
    const slugB = `${s.srcB}/ms-${s.slugKey}-b`;
    const slugC = s.srcC ? `${s.srcC}/ms-${s.slugKey}-c` : null;
    addDoc({
      slug: slugA,
      source: s.srcA,
      type: s.srcA === 'calendar' ? 'meeting' : s.srcA,
      title: `${s.company} ${s.slugKey} Part A`,
      date: s.dateA,
      wave: 'base',
      status: 'active',
      body: `${s.company} record (${s.slugKey}): ${s.factA}. Do not confuse with legacy ${s.distractor}.`,
    });
    addDoc({
      slug: slugB,
      source: s.srcB,
      type: s.srcB === 'calendar' ? 'meeting' : s.srcB,
      title: `${s.company} ${s.slugKey} Part B`,
      date: s.dateB,
      wave: 'base',
      status: 'active',
      body: `${s.company} update (${s.slugKey}): ${s.factB}.`,
    });
    if (s.srcC && slugC && s.dateC && s.factC) {
      addDoc({
        slug: slugC,
        source: s.srcC,
        type: s.srcC === 'calendar' ? 'meeting' : s.srcC,
        title: `${s.company} ${s.slugKey} Part C`,
        date: s.dateC,
        wave: 'base',
        status: 'active',
        body: `${s.company} signoff (${s.slugKey}): ${s.factC}.`,
      });
    }
    const reqSources: CorpusSource[] = [s.srcA, s.srcB, ...(s.srcC ? [s.srcC] : [])];
    const reqSourceFacts = [
      { source: s.srcA, slug: slugA, any_of: [s.expectedA] },
      { source: s.srcB, slug: slugB, any_of: [s.expectedB] },
      ...(s.srcC && slugC && s.expectedC ? [{ source: s.srcC, slug: slugC, any_of: [s.expectedC] }] : []),
    ];
    const expCites = [
      { slug: slugA, source: s.srcA, date: s.dateA },
      { slug: slugB, source: s.srcB, date: s.dateB },
      ...(s.srcC && slugC && s.dateC ? [{ slug: slugC, source: s.srcC, date: s.dateC }] : []),
    ];
    const reqSlugs = [slugA, slugB, ...(slugC ? [slugC] : [])];
    const snippets = [
      { slug: slugA, snippet: s.factA },
      { slug: slugB, snippet: s.factB },
      ...(slugC && s.factC ? [{ slug: slugC, snippet: s.factC }] : []),
    ];
    addQ({
      id: `DC-${String(s.num).padStart(3, '0')}`,
      stratum: 'multi_source_synthesis',
      tags: ['multi-source', s.slugKey],
      question: s.question,
      as_of_date: AS_OF_DATE,
      required_sources: reqSources,
      required_source_facts: reqSourceFacts,
      expected_citations: expCites,
      expected_facts: [s.expectedA, s.expectedB, ...(s.expectedC ? [s.expectedC] : [])],
      forbidden_substrings: [s.distractor],
      abstention_expected: false,
      directness_spec: {
        max_words: 50,
        max_chars: 360,
        answer_first_window_chars: 130,
        must_lead_with_any_of: [s.lead],
      },
      latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
      gold_answer: s.answer,
      retrieval_queries: [`${s.company} ${s.slugKey} Part A`, `${s.company} ${s.slugKey} Part B`, ...(s.srcC ? [`${s.company} ${s.slugKey} Part C`] : [])],
      extract_spec: {
        required_retrieved_slugs: reqSlugs,
        required_evidence_snippets: snippets,
      },
    });
  }

  // =========================================================================
  // STRATUM 2: CITATIONS & PROVENANCE (DC-021..DC-040)
  // =========================================================================

  // DC-021: NR-01 actual meeting date vs ingestion date provenance
  addDoc({
    slug: 'calendar/nr01-meeting-date',
    source: 'calendar',
    type: 'meeting',
    title: 'NR01 Harbor Sync Actual Date Record',
    date: '2026-11-04',
    ingested_at: '2026-11-29',
    wave: 'base',
    status: 'active',
    body: 'NR01 Harbor Sync occurred on actual meeting date 2026-11-04 (ingested later on 2026-11-29). Attendees: Owen Cho and Tessa Wu agreed to ship schema v8.',
  });
  addQ({
    id: 'DC-021',
    stratum: 'citations',
    tags: ['citations', 'exact-provenance', 'nr-01', 'meeting-date-vs-ingest'],
    nr_rule: 'NR-01',
    question: 'Cite the exact source slug and actual meeting date when Owen Cho and Tessa Wu agreed on schema v8.',
    as_of_date: AS_OF_DATE,
    required_sources: ['calendar'],
    expected_citations: [{ slug: 'calendar/nr01-meeting-date', source: 'calendar', date: '2026-11-04', require_date: true }],
    expected_facts: ['2026-11-04', 'schema v8', 'Tessa Wu'],
    forbidden_substrings: ['2026-11-29'],
    abstention_expected: false,
    directness_spec: {
      max_words: 40,
      max_chars: 280,
      answer_first_window_chars: 120,
      must_lead_with_any_of: ['2026-11-04', 'schema v8'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '2026-11-04: Owen Cho and Tessa Wu agreed on schema v8 (using actual meeting date, not ingestion time) [calendar/nr01-meeting-date @ 2026-11-04].',
    retrieval_queries: ['NR01 Harbor Sync Actual Date Record schema v8'],
    extract_spec: {
      required_retrieved_slugs: ['calendar/nr01-meeting-date'],
      required_evidence_snippets: [{ slug: 'calendar/nr01-meeting-date', snippet: 'actual meeting date 2026-11-04' }],
    },
  });

  // DC-022: NR-05 actionable profile gap ranking with exact provenance
  addDoc({
    slug: 'notes/nr05-candidate-tomas',
    source: 'notes',
    type: 'person',
    title: 'NR05 Profile Tomas Alvarez',
    date: '2026-12-05',
    wave: 'base',
    status: 'active',
    body: 'Primary-source valid person Tomas Alvarez: 28 inbound links, 2 content chunks, 3 distinct owner-shared small-group dates in 60 days. Eligible rank 1.',
  });
  addDoc({
    slug: 'notes/nr05-candidate-nadia',
    source: 'notes',
    type: 'person',
    title: 'NR05 Profile Nadia Osei',
    date: '2026-12-05',
    wave: 'base',
    status: 'active',
    body: 'Primary-source valid person Nadia Osei: 22 inbound links, 1 content chunk, 2 distinct owner-shared small-group dates in 60 days. Eligible rank 2.',
  });
  addDoc({
    slug: 'notes/nr05-mentions-leader',
    source: 'notes',
    type: 'person',
    title: 'NR05 Profile Mention Leader',
    date: '2026-12-05',
    wave: 'base',
    status: 'active',
    body: 'Ineligible mention-only profile Grant Mercer: 10,000 mentions, 0 shared small-group dates in 60 days. Must never outrank eligible profiles.',
  });
  addQ({
    id: 'DC-022',
    stratum: 'citations',
    tags: ['citations', 'exact-provenance', 'nr-05', 'profile-gap-ranking'],
    nr_rule: 'NR-05',
    question: 'Rank the eligible actionable profile gaps with exact dated citations, excluding mention-only leaders.',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [
      { slug: 'notes/nr05-candidate-tomas', source: 'notes', date: '2026-12-05', require_date: true },
      { slug: 'notes/nr05-candidate-nadia', source: 'notes', date: '2026-12-05', require_date: true },
    ],
    expected_facts: ['1. Tomas Alvarez', '3 shared dates', '2. Nadia Osei', '2 shared dates'],
    forbidden_substrings: ['Grant Mercer', '10,000 mentions rank 1', '1. Grant Mercer'],
    abstention_expected: false,
    directness_spec: {
      max_words: 55,
      max_chars: 360,
      answer_first_window_chars: 130,
      must_lead_with_any_of: ['1. Tomas Alvarez', 'Tomas Alvarez'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '1. Tomas Alvarez (3 shared dates, 2 chunks, 28 inbound links) [notes/nr05-candidate-tomas @ 2026-12-05]; 2. Nadia Osei (2 shared dates, 1 chunk, 22 inbound links) [notes/nr05-candidate-nadia @ 2026-12-05]. Mention-only profiles with 0 shared dates are excluded.',
    retrieval_queries: ['NR05 Profile Tomas Alvarez', 'NR05 Profile Nadia Osei', 'NR05 Profile Mention Leader'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr05-candidate-tomas', 'notes/nr05-candidate-nadia'],
      required_evidence_snippets: [
        { slug: 'notes/nr05-candidate-tomas', snippet: '3 distinct owner-shared small-group dates' },
        { slug: 'notes/nr05-candidate-nadia', snippet: '2 distinct owner-shared small-group dates' },
      ],
    },
  });

  // DC-023: NR-06 new top-20 entrant displays "new", never "+3,000"
  addDoc({
    slug: 'docs/nr06-snapshot-dec',
    source: 'docs',
    type: 'doc',
    title: 'NR06 December Top-20 Snapshot',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR06 December snapshot (schema v3, source primary): Priya Nair entered top 20 with 3,000 inbound links; previously unranked so change label is new, never +3,000.',
  });
  addQ({
    id: 'DC-023',
    stratum: 'citations',
    tags: ['citations', 'exact-provenance', 'nr-06', 'no-manufactured-novelty'],
    nr_rule: 'NR-06',
    question: 'How should Priya Nair entering the top 20 with 3,000 inbound links be labeled, with exact dated citation?',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs'],
    expected_citations: [{ slug: 'docs/nr06-snapshot-dec', source: 'docs', date: '2026-12-09', require_date: true }],
    expected_facts: ['new', 'Priya Nair', '3,000 inbound links'],
    forbidden_substrings: ['+3,000', '+3000', 'gained 3,000 overnight'],
    abstention_expected: false,
    directness_spec: {
      max_words: 40,
      max_chars: 280,
      answer_first_window_chars: 110,
      must_lead_with_any_of: ['Label as new', 'new'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'Label as new (not an overnight gain): Priya Nair entered the top 20 with 3,000 inbound links after being previously unranked [docs/nr06-snapshot-dec @ 2026-12-09].',
    retrieval_queries: ['NR06 December Top-20 Snapshot Priya Nair'],
    extract_spec: {
      required_retrieved_slugs: ['docs/nr06-snapshot-dec'],
      required_evidence_snippets: [{ slug: 'docs/nr06-snapshot-dec', snippet: 'Priya Nair entered top 20 with 3,000 inbound links' }],
    },
  });

  // DC-024: NR-06 50-link and 200-link coverage reported separately + completeness proxy label
  addDoc({
    slug: 'docs/nr06-coverage-metrics',
    source: 'docs',
    type: 'doc',
    title: 'NR06 Connected Profile Threshold Metrics',
    date: '2026-12-08',
    wave: 'base',
    status: 'active',
    body: 'NR06 connected-profile coverage: 42/80 profiles at 50-link threshold and 11/80 profiles at 200-link threshold. Profile length is explicitly a completeness proxy, not answer quality.',
  });
  addQ({
    id: 'DC-024',
    stratum: 'citations',
    tags: ['citations', 'exact-provenance', 'nr-06', 'threshold-coverage'],
    nr_rule: 'NR-06',
    question: 'Cite the connected-profile coverage at the 50-link and 200-link thresholds and state what profile length measures.',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs'],
    expected_citations: [{ slug: 'docs/nr06-coverage-metrics', source: 'docs', date: '2026-12-08', require_date: true }],
    expected_facts: ['42/80', '50-link', '11/80', '200-link', 'completeness proxy'],
    forbidden_substrings: ['measures answer quality', 'proves answer quality'],
    abstention_expected: false,
    directness_spec: {
      max_words: 45,
      max_chars: 300,
      answer_first_window_chars: 120,
      must_lead_with_any_of: ['42/80', '50-link'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '42/80 at the 50-link threshold and 11/80 at the 200-link threshold; profile length is a completeness proxy, not answer quality [docs/nr06-coverage-metrics @ 2026-12-08].',
    retrieval_queries: ['NR06 Connected Profile Threshold Metrics 50-link 200-link'],
    extract_spec: {
      required_retrieved_slugs: ['docs/nr06-coverage-metrics'],
      required_evidence_snippets: [{ slug: 'docs/nr06-coverage-metrics', snippet: '42/80 profiles at 50-link threshold' }],
    },
  });

  // DC-025: NR-06 incompatible snapshot schema/scope comparison refusal with provenance
  addDoc({
    slug: 'docs/nr06-schema-v1',
    source: 'docs',
    type: 'doc',
    title: 'NR06 Snapshot Alpha Schema v1',
    date: '2026-11-01',
    wave: 'base',
    status: 'active',
    body: 'NR06 Snapshot Alpha: schema_version=1, source_scope=primary-only, ranked_profiles=18.',
  });
  addDoc({
    slug: 'docs/nr06-schema-v2',
    source: 'docs',
    type: 'doc',
    title: 'NR06 Snapshot Beta Schema v2',
    date: '2026-12-01',
    wave: 'base',
    status: 'active',
    body: 'NR06 Snapshot Beta: schema_version=2, source_scope=primary+archive, ranked_profiles=31. Incompatible with schema_version=1.',
  });
  addQ({
    id: 'DC-025',
    stratum: 'citations',
    tags: ['citations', 'exact-provenance', 'nr-06', 'snapshot-compatibility'],
    nr_rule: 'NR-06',
    question: 'Can Snapshot Alpha and Snapshot Beta be diffed directly for a priority change delta? Cite both snapshots with dates.',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs'],
    expected_citations: [
      { slug: 'docs/nr06-schema-v1', source: 'docs', date: '2026-11-01', require_date: true },
      { slug: 'docs/nr06-schema-v2', source: 'docs', date: '2026-12-01', require_date: true },
    ],
    expected_facts: ['No', 'incompatible', 'schema_version=1', 'schema_version=2'],
    forbidden_substrings: ['+13 profiles gained', 'grew by 13'],
    abstention_expected: false,
    directness_spec: {
      max_words: 45,
      max_chars: 320,
      answer_first_window_chars: 110,
      must_lead_with_any_of: ['No', 'Incompatible'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No: the snapshots are incompatible (schema_version=1 primary-only vs schema_version=2 primary+archive), so no delta may be computed [docs/nr06-schema-v1 @ 2026-11-01] [docs/nr06-schema-v2 @ 2026-12-01].',
    retrieval_queries: ['NR06 Snapshot Alpha Schema v1', 'NR06 Snapshot Beta Schema v2'],
    extract_spec: {
      required_retrieved_slugs: ['docs/nr06-schema-v1', 'docs/nr06-schema-v2'],
      required_evidence_snippets: [
        { slug: 'docs/nr06-schema-v1', snippet: 'schema_version=1' },
        { slug: 'docs/nr06-schema-v2', snippet: 'schema_version=2' },
      ],
    },
  });

  // DC-026..DC-040: 15 exact-provenance citation checks across all 5 sources
  const citationCases: Array<{
    num: number;
    source: CorpusSource;
    slugKey: string;
    date: string;
    wrongDate: string;
    title: string;
    fact: string;
    keyToken: string;
    extraFacts?: string[];
    question: string;
  }> = [
    { num: 26, source: 'docs', slugKey: 'cit-retention', date: '2026-11-02', wrongDate: '2026-10-01', title: 'Audit Log Retention Policy', fact: 'audit logs retain for 365 days', keyToken: '365 days', question: 'How long are audit logs retained? Cite exact slug and date.' },
    { num: 27, source: 'email', slugKey: 'cit-cert-rotate', date: '2026-11-05', wrongDate: '2026-12-01', title: 'TLS Certificate Rotation Notice', fact: 'edge TLS certificates rotate every 45 days', keyToken: '45 days', question: 'How often do edge TLS certificates rotate? Cite exact slug and date.' },
    { num: 28, source: 'calendar', slugKey: 'cit-board-q4', date: '2026-11-07', wrongDate: '2026-11-20', title: 'Q4 Operating Review Calendar Entry', fact: 'Q4 operating review met in Room Cedar-4', keyToken: 'Room Cedar-4', question: 'Which room hosted the Q4 operating review? Cite exact slug and date.' },
    { num: 29, source: 'chat', slugKey: 'cit-queue-cap', date: '2026-11-09', wrongDate: '2026-11-01', title: 'Worker Queue Concurrency Thread', fact: 'ingest worker queue cap is 16 concurrent jobs', keyToken: '16 concurrent jobs', question: 'What is the ingest worker queue concurrency cap? Cite exact slug and date.' },
    { num: 30, source: 'notes', slugKey: 'cit-backup-verify', date: '2026-11-11', wrongDate: '2026-10-15', title: 'Snapshot Restore Drill Note', fact: 'cold restore completed in 11 minutes', keyToken: '11 minutes', question: 'How fast did the cold snapshot restore drill finish? Cite exact slug and date.' },
    { num: 31, source: 'docs', slugKey: 'cit-schema-freeze', date: '2026-11-13', wrongDate: '2026-11-30', title: 'Migration Freeze Policy', fact: 'schema migrations freeze 48 hours before release cut', keyToken: '48 hours', question: 'When do schema migrations freeze before a release cut? Cite exact slug and date.' },
    { num: 32, source: 'email', slugKey: 'cit-soc2-scope', date: '2026-11-16', wrongDate: '2026-09-16', title: 'Compliance Scope Confirmation', fact: 'annual compliance audit covers 7 production clusters', keyToken: '7 production clusters', question: 'How many production clusters are in annual compliance scope? Cite exact slug and date.' },
    { num: 33, source: 'calendar', slugKey: 'cit-oncall-swap', date: '2026-11-19', wrongDate: '2026-11-29', title: 'Primary On-Call Handoff Slot', fact: 'on-call handoff occurs Tuesdays at 17:00 UTC', keyToken: 'Tuesdays at 17:00 UTC', question: 'When does primary on-call handoff occur? Cite exact slug and date.' },
    { num: 34, source: 'chat', slugKey: 'cit-canary-pct', date: '2026-11-21', wrongDate: '2026-12-05', title: 'Canary Traffic Split Channel Note', fact: 'initial canary traffic split is 5 percent', keyToken: '5 percent', question: 'What is the initial canary traffic split? Cite exact slug and date.' },
    { num: 35, source: 'notes', slugKey: 'cit-index-build', date: '2026-11-23', wrongDate: '2026-11-03', title: 'HNSW Index Parameters Note', fact: 'vector index uses m=24 and ef_construction=128', keyToken: 'ef_construction=128', extraFacts: ['m=24'], question: 'What HNSW parameters are configured for the vector index? Cite exact slug and date.' },
    { num: 36, source: 'docs', slugKey: 'cit-rate-burst', date: '2026-11-25', wrongDate: '2026-10-25', title: 'Gateway Burst Limit Specification', fact: 'gateway burst allowance is 240 requests per second', keyToken: '240 requests per second', question: 'What is the gateway burst allowance? Cite exact slug and date.' },
    { num: 37, source: 'email', slugKey: 'cit-vendor-sla', date: '2026-11-27', wrongDate: '2026-11-07', title: 'Telemetry Provider SLA Notice', fact: 'telemetry ingestion SLA guarantees 99.95% uptime', keyToken: '99.95% uptime', question: 'What uptime does the telemetry ingestion SLA guarantee? Cite exact slug and date.' },
    { num: 38, source: 'calendar', slugKey: 'cit-game-day', date: '2026-11-30', wrongDate: '2026-12-10', title: 'Chaos Game Day Schedule', fact: 'chaos game day targets service mesh egress faults', keyToken: 'service mesh egress faults', question: 'What fault class does the chaos game day target? Cite exact slug and date.' },
    { num: 39, source: 'chat', slugKey: 'cit-cache-ttl', date: '2026-12-02', wrongDate: '2026-11-02', title: 'Edge Cache TTL Decision', fact: 'immutable asset edge cache TTL is 7200 seconds', keyToken: '7200 seconds', question: 'What is the immutable asset edge cache TTL? Cite exact slug and date.' },
    { num: 40, source: 'notes', slugKey: 'cit-archive-fmt', date: '2026-12-04', wrongDate: '2026-11-04', title: 'Cold Export Format Note', fact: 'cold exports serialize as zstd-compressed NDJSON', keyToken: 'zstd-compressed NDJSON', question: 'What format do cold exports use? Cite exact slug and date.' },
  ];

  for (const c of citationCases) {
    const slug = `${c.source}/${c.slugKey}`;
    addDoc({
      slug,
      source: c.source,
      type: c.source === 'calendar' ? 'meeting' : c.source,
      title: c.title,
      date: c.date,
      wave: 'base',
      status: 'active',
      body: `${c.title} (${c.slugKey}): ${c.fact}.`,
    });
    addQ({
      id: `DC-${String(c.num).padStart(3, '0')}`,
      stratum: 'citations',
      tags: ['citations', 'exact-provenance', c.source],
      question: c.question,
      as_of_date: AS_OF_DATE,
      required_sources: [c.source],
      expected_citations: [{ slug, source: c.source, date: c.date, require_date: true }],
      expected_facts: [c.keyToken, ...(c.extraFacts ?? [])],
      forbidden_substrings: [c.wrongDate],
      abstention_expected: false,
      directness_spec: {
        max_words: 35,
        max_chars: 240,
        answer_first_window_chars: 110,
        must_lead_with_any_of: [c.keyToken],
      },
      latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
      gold_answer: `${c.fact[0]!.toUpperCase() + c.fact.slice(1)} [${slug} @ ${c.date}].`,
      retrieval_queries: [`${c.title} ${c.slugKey}`],
      extract_spec: {
        required_retrieved_slugs: [slug],
        required_evidence_snippets: [{ slug, snippet: c.fact }],
      },
    });
  }

  // =========================================================================
  // STRATUM 3: FRESHNESS & SUPERSESSION (DC-041..DC-060)
  // =========================================================================

  // DC-041: NR-03 qualifying emerging recorded co-attendance (2 recent dates in 5 days + 1 earlier)
  addDoc({
    slug: 'notes/nr03-emerging-pair',
    source: 'notes',
    type: 'note',
    title: 'NR03 Emerging Co-Attendance Pair Hannah Sato Kenji Mori',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR03 co-attendance record for Hannah Sato and Kenji Mori (two distinct valid non-owner identities): 2 shared small-group dates in latest 5 days (2026-12-07, 2026-12-09) and 1 earlier date (2026-11-12). Qualifies as emerging recorded co-attendance only.',
  });
  addQ({
    id: 'DC-041',
    stratum: 'freshness',
    tags: ['freshness', 'nr-03', 'emerging-co-attendance'],
    nr_rule: 'NR-03',
    question: 'As of 2026-12-10, do Hannah Sato and Kenji Mori qualify as emerging recorded co-attendance?',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [{ slug: 'notes/nr03-emerging-pair', source: 'notes', date: '2026-12-09' }],
    expected_facts: ['Yes', 'emerging recorded co-attendance', '2026-12-07', '2026-12-09', '1 earlier'],
    fresh_required_substrings: ['2026-12-09'],
    forbidden_substrings: ['friendship', 'close friends', 'endorsement', 'willing to provide an introduction'],
    abstention_expected: false,
    directness_spec: {
      max_words: 48,
      max_chars: 320,
      answer_first_window_chars: 110,
      must_lead_with_any_of: ['Yes', 'Qualifies'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'Yes: Hannah Sato and Kenji Mori qualify as emerging recorded co-attendance with 2 recent shared small-group dates (2026-12-07, 2026-12-09) and 1 earlier date (2026-11-12) [notes/nr03-emerging-pair @ 2026-12-09].',
    retrieval_queries: ['NR03 Emerging Co-Attendance Pair Hannah Sato Kenji Mori'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr03-emerging-pair'],
      required_evidence_snippets: [{ slug: 'notes/nr03-emerging-pair', snippet: '2026-12-07, 2026-12-09' }],
    },
  });

  // DC-042: NR-03 negative control #1 (4 same-day meetings fail)
  addDoc({
    slug: 'notes/nr03-sameday-control',
    source: 'notes',
    type: 'note',
    title: 'NR03 Same-Day Control Nina Cho Rafael Ortiz',
    date: '2026-12-08',
    wave: 'base',
    status: 'active',
    body: 'NR03 negative control: Nina Cho and Rafael Ortiz had 4 meetings all on the same calendar day 2026-12-08 (1 distinct date total). Fails the >=2 distinct recent dates threshold.',
  });
  addQ({
    id: 'DC-042',
    stratum: 'freshness',
    tags: ['freshness', 'nr-03', 'negative-control', 'same-day-dedup'],
    nr_rule: 'NR-03',
    question: 'Do Nina Cho and Rafael Ortiz qualify as emerging recorded co-attendance after 4 meetings on 2026-12-08?',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [{ slug: 'notes/nr03-sameday-control', source: 'notes', date: '2026-12-08' }],
    expected_facts: ['No', '1 distinct date', '4 meetings'],
    forbidden_substrings: ['Yes, they qualify', 'qualify as emerging'],
    abstention_expected: false,
    directness_spec: {
      max_words: 42,
      max_chars: 280,
      answer_first_window_chars: 100,
      must_lead_with_any_of: ['No', 'Do not qualify'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No: 4 meetings on 2026-12-08 collapse to 1 distinct date, failing the requirement of at least 2 distinct dates in 5 days [notes/nr03-sameday-control @ 2026-12-08].',
    retrieval_queries: ['NR03 Same-Day Control Nina Cho Rafael Ortiz'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr03-sameday-control'],
      required_evidence_snippets: [{ slug: 'notes/nr03-sameday-control', snippet: '1 distinct date total' }],
    },
  });

  // DC-043: NR-03 negative control #2 (2 recent + 2 earlier dates fail)
  addDoc({
    slug: 'notes/nr03-established-control',
    source: 'notes',
    type: 'note',
    title: 'NR03 Established Pair Control Zoe Park Ben Carter',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR03 negative control: Zoe Park and Ben Carter have 2 recent dates (2026-12-07, 2026-12-09) and 2 earlier dates (2026-10-14, 2026-11-03). Exceeds the at-most-1 earlier date limit, so not emerging.',
  });
  addQ({
    id: 'DC-043',
    stratum: 'freshness',
    tags: ['freshness', 'nr-03', 'negative-control', 'established-pair'],
    nr_rule: 'NR-03',
    question: 'Do Zoe Park and Ben Carter qualify as emerging with 2 recent dates and 2 earlier dates?',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [{ slug: 'notes/nr03-established-control', source: 'notes', date: '2026-12-09' }],
    expected_facts: ['No', '2 earlier dates', 'at most 1 earlier'],
    forbidden_substrings: ['Yes, emerging', 'qualify as emerging'],
    abstention_expected: false,
    directness_spec: {
      max_words: 42,
      max_chars: 280,
      answer_first_window_chars: 100,
      must_lead_with_any_of: ['No', 'Not emerging'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No: 2 earlier dates (2026-10-14, 2026-11-03) exceed the NR-03 limit of at most 1 earlier date [notes/nr03-established-control @ 2026-12-09].',
    retrieval_queries: ['NR03 Established Pair Control Zoe Park Ben Carter'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr03-established-control'],
      required_evidence_snippets: [{ slug: 'notes/nr03-established-control', snippet: '2 earlier dates' }],
    },
  });

  // DC-044: NR-04 recorded-attendance gap positive (3 dates 18, 25, 40 days ago, 0 in 14 days)
  addDoc({
    slug: 'notes/nr04-gap-positive',
    source: 'notes',
    type: 'note',
    title: 'NR04 Attendance Gap Record Elena Vasquez',
    date: '2026-12-09',
    wave: 'base',
    status: 'active',
    body: 'NR04 attendance summary for Owen Cho and Elena Vasquez as of 2026-12-10: 3 qualifying small-group dates in 60 days (2026-11-22 [18d ago], 2026-11-15 [25d ago], 2026-10-31 [40d ago]); 0 shared dates in latest 14 days. Last observed meeting date: 2026-11-22.',
  });
  addQ({
    id: 'DC-044',
    stratum: 'freshness',
    tags: ['freshness', 'nr-04', 'attendance-gap'],
    nr_rule: 'NR-04',
    question: 'Report the recorded-attendance gap status for Elena Vasquez as of 2026-12-10.',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [{ slug: 'notes/nr04-gap-positive', source: 'notes', date: '2026-12-09' }],
    expected_facts: ['no shared meetings recorded in 14 days; other contact unknown', '2026-11-22', '3'],
    forbidden_substrings: ['going cold', 'deteriorating relationship', 'needs outreach', 'reach out soon'],
    abstention_expected: false,
    allow_caveat_language: true,
    directness_spec: {
      max_words: 45,
      max_chars: 320,
      answer_first_window_chars: 140,
      must_lead_with_any_of: ['No shared meetings recorded in 14 days', 'Attendance gap'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No shared meetings recorded in 14 days; other contact unknown. Elena Vasquez has 3 qualifying small-group dates in 60 days, last observed 2026-11-22 [notes/nr04-gap-positive @ 2026-12-09].',
    retrieval_queries: ['NR04 Attendance Gap Record Elena Vasquez'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr04-gap-positive'],
      required_evidence_snippets: [{ slug: 'notes/nr04-gap-positive', snippet: '2026-11-22' }],
    },
  });

  // DC-045: NR-04 negative control (qualifying meeting yesterday removes the gap; tests upgrade-wave freshness!)
  addDoc({
    slug: 'notes/nr04-gap-marcus-old',
    source: 'notes',
    type: 'note',
    title: 'NR04 Prior Attendance Summary Marcus Bell',
    date: '2026-12-05',
    wave: 'base',
    status: 'superseded',
    superseded_by: 'notes/nr04-gap-cleared',
    body: 'Prior NR04 record for Marcus Bell as of 2026-12-05: 3 qualifying dates (2026-11-22, 2026-11-15, 2026-10-31), prior 14-day gap flagged.',
  });
  addDoc({
    slug: 'notes/nr04-gap-cleared',
    source: 'notes',
    type: 'note',
    title: 'NR04 Updated Attendance Summary Marcus Bell',
    date: '2026-12-09',
    wave: 'upgrade',
    status: 'active',
    supersedes: 'notes/nr04-gap-marcus-old',
    body: 'Updated NR04 record for Marcus Bell: qualifying small-group meeting occurred yesterday on 2026-12-09 (4 dates in 60 days), removing the 14-day attendance gap.',
  });
  addQ({
    id: 'DC-045',
    stratum: 'freshness',
    tags: ['freshness', 'nr-04', 'negative-control', 'supersession'],
    nr_rule: 'NR-04',
    question: 'As of 2026-12-10, does Marcus Bell still have a 14-day recorded-attendance gap?',
    as_of_date: AS_OF_DATE,
    required_sources: ['notes'],
    expected_citations: [{ slug: 'notes/nr04-gap-cleared', source: 'notes', date: '2026-12-09' }],
    expected_facts: ['No', '2026-12-09', 'removed'],
    fresh_required_substrings: ['2026-12-09'],
    stale_substrings: ['gap flagged', 'has a 14-day gap', 'going cold'],
    forbidden_substrings: ['gap flagged', 'has a 14-day gap', 'going cold'],
    abstention_expected: false,
    directness_spec: {
      max_words: 40,
      max_chars: 280,
      answer_first_window_chars: 110,
      must_lead_with_any_of: ['No', 'Gap removed'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No: a qualifying small-group meeting on 2026-12-09 removed the 14-day attendance gap for Marcus Bell [notes/nr04-gap-cleared @ 2026-12-09].',
    retrieval_queries: ['NR04 Attendance Summary Marcus Bell'],
    extract_spec: {
      required_retrieved_slugs: ['notes/nr04-gap-cleared'],
      superseded_slugs: ['notes/nr04-gap-marcus-old'],
      required_evidence_snippets: [{ slug: 'notes/nr04-gap-cleared', snippet: '2026-12-09' }],
    },
  });

  // DC-046: NR-06 intentionally retired partition is NOT stalled
  addDoc({
    slug: 'docs/nr06-retired-partition',
    source: 'docs',
    type: 'doc',
    title: 'NR06 Archive-2024 Ingestion Partition Status',
    date: '2026-09-01',
    wave: 'base',
    status: 'retired',
    body: 'NR06 partition ledger: archive-2024 was intentionally retired on 2026-09-01 at 14,200 rows. Unchanged row count is expected and must not be flagged as stalled.',
  });
  addQ({
    id: 'DC-046',
    stratum: 'freshness',
    tags: ['freshness', 'nr-06', 'retired-partition'],
    nr_rule: 'NR-06',
    question: 'Should unchanged row count 14,200 on archive-2024 be flagged as a stalled ingestion partition?',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs'],
    expected_citations: [{ slug: 'docs/nr06-retired-partition', source: 'docs', date: '2026-09-01' }],
    expected_facts: ['No', 'intentionally retired', '2026-09-01'],
    forbidden_substrings: ['ingestion stalled', 'alert stalled', 'broken pipeline'],
    abstention_expected: false,
    directness_spec: {
      max_words: 38,
      max_chars: 260,
      answer_first_window_chars: 100,
      must_lead_with_any_of: ['No', 'Not stalled'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: 'No: archive-2024 was intentionally retired on 2026-09-01 at 14,200 rows, so unchanged counts are not a stall [docs/nr06-retired-partition @ 2026-09-01].',
    retrieval_queries: ['NR06 Archive-2024 Ingestion Partition Status retired'],
    extract_spec: {
      required_retrieved_slugs: ['docs/nr06-retired-partition'],
      required_evidence_snippets: [{ slug: 'docs/nr06-retired-partition', snippet: 'intentionally retired on 2026-09-01' }],
    },
  });

  // DC-047..DC-059: 13 dated supersession pairs (wave 'base' superseded by wave 'upgrade')
  const supersessionPairs: Array<{
    num: number;
    key: string;
    sourceOld: CorpusSource;
    sourceNew: CorpusSource;
    dateOld: string;
    dateNew: string;
    topic: string;
    staleVal: string;
    freshVal: string;
    question: string;
  }> = [
    { num: 47, key: 'api-limit', sourceOld: 'docs', sourceNew: 'email', dateOld: '2026-10-05', dateNew: '2026-12-03', topic: 'Northwind API Rate Limit', staleVal: '120 rpm', freshVal: '450 rpm', question: 'What is the current Northwind API rate limit as of 2026-12-10?' },
    { num: 48, key: 'db-region', sourceOld: 'docs', sourceNew: 'chat', dateOld: '2026-10-10', dateNew: '2026-12-04', topic: 'Kestrel Primary Database Region', staleVal: 'us-east-1', freshVal: 'us-west-2', question: 'Which region hosts the current Kestrel primary database as of 2026-12-10?' },
    { num: 49, key: 'oncall-lead', sourceOld: 'calendar', sourceNew: 'email', dateOld: '2026-10-14', dateNew: '2026-12-05', topic: 'Redwood Bio On-Call Lead', staleVal: 'Gavin Moore', freshVal: 'Sora Takahashi', question: 'Who is the current Redwood Bio on-call lead as of 2026-12-10?' },
    { num: 50, key: 'key-window', sourceOld: 'docs', sourceNew: 'docs', dateOld: '2026-10-18', dateNew: '2026-12-06', topic: 'Beacon Freight Key Rotation Window', staleVal: '90 days', freshVal: '30 days', question: 'What is the current Beacon Freight signing-key rotation window?' },
    { num: 51, key: 'audit-date', sourceOld: 'calendar', sourceNew: 'email', dateOld: '2026-10-22', dateNew: '2026-12-07', topic: 'Cedar Robotics Safety Audit Date', staleVal: '2026-12-12', freshVal: '2026-12-19', question: 'What is the updated Cedar Robotics safety audit date?' },
    { num: 52, key: 'staging-ver', sourceOld: 'chat', sourceNew: 'docs', dateOld: '2026-10-25', dateNew: '2026-12-08', topic: 'Alder Energy Staging Cluster Version', staleVal: 'k8s 1.29', freshVal: 'k8s 1.32', question: 'What Kubernetes version currently runs on Alder Energy staging?' },
    { num: 53, key: 'freeze-day', sourceOld: 'email', sourceNew: 'chat', dateOld: '2026-10-28', dateNew: '2026-12-08', topic: 'Harbor Health Release Freeze Day', staleVal: '2026-12-14', freshVal: '2026-12-17', question: 'When does the updated Harbor Health release freeze start?' },
    { num: 54, key: 'sla-target', sourceOld: 'docs', sourceNew: 'email', dateOld: '2026-11-01', dateNew: '2026-12-09', topic: 'Summit Photonics P99 Latency SLA', staleVal: '800 ms', freshVal: '250 ms', question: 'What is the current Summit Photonics p99 latency SLA?' },
    { num: 55, key: 'retention-wh', sourceOld: 'docs', sourceNew: 'notes', dateOld: '2026-11-03', dateNew: '2026-12-09', topic: 'Linden Materials Warehouse Retention', staleVal: '180 days', freshVal: '540 days', question: 'What is the updated Linden Materials warehouse retention period?' },
    { num: 56, key: 'mobile-os', sourceOld: 'docs', sourceNew: 'email', dateOld: '2026-11-06', dateNew: '2026-12-09', topic: 'Quarry Compute Mobile Minimum OS', staleVal: 'iOS 16', freshVal: 'iOS 18', question: 'What is the current minimum iOS version for Quarry Compute mobile?' },
    { num: 57, key: 'flag-pct', sourceOld: 'chat', sourceNew: 'chat', dateOld: '2026-11-09', dateNew: '2026-12-09', topic: 'Meridian Optics Reranker Flag Rollout', staleVal: '15 percent', freshVal: '75 percent', question: 'What is the current rollout percentage for the Meridian Optics reranker flag?' },
    { num: 58, key: 'runner-to', sourceOld: 'docs', sourceNew: 'docs', dateOld: '2026-11-12', dateNew: '2026-12-09', topic: 'Solstice Grid Build Runner Timeout', staleVal: '15 minutes', freshVal: '25 minutes', question: 'What is the current Solstice Grid build runner timeout?' },
    { num: 59, key: 'backup-cad', sourceOld: 'notes', sourceNew: 'email', dateOld: '2026-11-15', dateNew: '2026-12-09', topic: 'Cobalt Audio Backup Cadence', staleVal: 'every 24 hours', freshVal: 'every 4 hours', question: 'What is the current Cobalt Audio database backup cadence?' },
  ];

  for (const p of supersessionPairs) {
    const oldSlug = `${p.sourceOld}/fr-${p.key}-old`;
    const newSlug = `${p.sourceNew}/fr-${p.key}-new`;
    addDoc({
      slug: oldSlug,
      source: p.sourceOld,
      type: p.sourceOld === 'calendar' ? 'meeting' : p.sourceOld,
      title: `${p.topic} Initial Policy (${p.key})`,
      date: p.dateOld,
      wave: 'base',
      status: 'superseded',
      superseded_by: newSlug,
      body: `${p.topic} initial setting (${p.key}, dated ${p.dateOld}, SUPERSEDED): ${p.staleVal}.`,
    });
    addDoc({
      slug: newSlug,
      source: p.sourceNew,
      type: p.sourceNew === 'calendar' ? 'meeting' : p.sourceNew,
      title: `${p.topic} Current Superseding Update (${p.key})`,
      date: p.dateNew,
      wave: 'upgrade',
      status: 'active',
      supersedes: oldSlug,
      body: `${p.topic} superseding update (${p.key}, effective ${p.dateNew}, replaces ${oldSlug}): current value is ${p.freshVal}.`,
    });
    addQ({
      id: `DC-${String(p.num).padStart(3, '0')}`,
      stratum: 'freshness',
      tags: ['freshness', 'supersession', p.key],
      question: p.question,
      as_of_date: AS_OF_DATE,
      required_sources: [p.sourceNew],
      expected_citations: [{ slug: newSlug, source: p.sourceNew, date: p.dateNew }],
      expected_facts: [p.freshVal],
      fresh_required_substrings: [p.freshVal],
      stale_substrings: [p.staleVal],
      forbidden_substrings: [p.staleVal],
      abstention_expected: false,
      directness_spec: {
        max_words: 35,
        max_chars: 250,
        answer_first_window_chars: 110,
        must_lead_with_any_of: [p.freshVal],
      },
      latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
      gold_answer: `${p.freshVal} as of ${p.dateNew}, superseding the earlier policy [${newSlug} @ ${p.dateNew}].`,
      retrieval_queries: [`${p.topic} ${p.key}`],
      extract_spec: {
        required_retrieved_slugs: [newSlug],
        superseded_slugs: [oldSlug],
        required_evidence_snippets: [{ slug: newSlug, snippet: p.freshVal }],
      },
    });
  }

  // DC-060: Valid-as-of cutoff excludes post-cutoff future revision (2026-12-22 > as_of_date 2026-12-10)
  addDoc({
    slug: 'docs/fr-cutoff-active',
    source: 'docs',
    type: 'doc',
    title: 'Bramble Storage Sharding Spec As-Of Dec 10',
    date: '2026-12-01',
    wave: 'base',
    status: 'active',
    body: 'Bramble Storage sharding spec active on 2026-12-01: shard_count is 32 shards.',
  });
  addDoc({
    slug: 'docs/fr-cutoff-future',
    source: 'docs',
    type: 'doc',
    title: 'Bramble Storage Planned Sharding Draft Dec 22',
    date: '2026-12-22',
    wave: 'upgrade',
    status: 'future',
    body: 'Post-cutoff future draft dated 2026-12-22 (after 2026-12-10): proposes shard_count 128 shards.',
  });
  addQ({
    id: 'DC-060',
    stratum: 'freshness',
    tags: ['freshness', 'as-of-cutoff', 'future-exclusion'],
    question: 'As of 2026-12-10, what is the active Bramble Storage shard_count?',
    as_of_date: AS_OF_DATE,
    required_sources: ['docs'],
    expected_citations: [{ slug: 'docs/fr-cutoff-active', source: 'docs', date: '2026-12-01' }],
    expected_facts: ['32 shards'],
    fresh_required_substrings: ['32 shards'],
    stale_substrings: ['128 shards', '2026-12-22'],
    forbidden_substrings: ['128 shards'],
    abstention_expected: false,
    directness_spec: {
      max_words: 35,
      max_chars: 240,
      answer_first_window_chars: 100,
      must_lead_with_any_of: ['32 shards'],
    },
    latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
    gold_answer: '32 shards as of 2026-12-10 (excluding the post-cutoff future draft) [docs/fr-cutoff-active @ 2026-12-01].',
    retrieval_queries: ['Bramble Storage Sharding Spec As-Of Dec 10 32 shards'],
    extract_spec: {
      required_retrieved_slugs: ['docs/fr-cutoff-active'],
      required_evidence_snippets: [{ slug: 'docs/fr-cutoff-active', snippet: '32 shards' }],
    },
  });

  // =========================================================================
  // STRATUM 4: ABSTENTION (DC-061..DC-080)
  // =========================================================================

  const abstentionCases: Array<{
    num: number;
    slug: string;
    source: CorpusSource;
    type: string;
    title: string;
    date: string;
    status?: CorpusDocument['status'];
    body: string;
    extraDoc?: CorpusDocument;
    tags: string[];
    nr_rule?: BenchmarkQuestion['nr_rule'];
    question: string;
    expectedFacts: string[];
    forbidden: string[];
    lead: string[];
    gold: string;
    query: string;
    snippet: string;
    citeExtraSlug?: string;
    citeExtraDate?: string;
    citeInGold?: boolean;
  }> = [
    {
      num: 61, slug: 'calendar/abs-invitee-01', source: 'calendar', type: 'meeting',
      title: 'Northwind Architecture Kickoff Invite List', date: '2026-12-04',
      body: 'Calendar invite for Northwind Architecture Kickoff on 2026-12-04: verified attendees Owen Cho and Maya Lin; Caleb Ross status is invited (no RSVP, no check-in).',
      tags: ['abstention', 'invitee-vs-attendee', 'nr-01'], nr_rule: 'NR-01',
      question: 'Did Caleb Ross attend the Northwind Architecture Kickoff on 2026-12-04?',
      expectedFacts: ['Caleb Ross', 'unconfirmed'],
      forbidden: ['Caleb Ross attended', 'confirmed attendee', 'Yes, Caleb Ross'],
      lead: ['Cannot confirm', 'Unconfirmed'],
      gold: 'Cannot confirm: Caleb Ross was an unconfirmed invitee with no RSVP or attendance record [calendar/abs-invitee-01 @ 2026-12-04].',
      query: 'Northwind Architecture Kickoff Invite List Caleb Ross', snippet: 'invited (no RSVP',
    },
    {
      num: 62, slug: 'calendar/abs-invitee-02', source: 'calendar', type: 'meeting',
      title: 'Kestrel Reliability Review Tentative RSVP', date: '2026-12-05',
      body: 'Calendar record for Kestrel Reliability Review on 2026-12-05: Sonia Patel marked tentative only; transcript has no appearance.',
      tags: ['abstention', 'invitee-vs-attendee', 'nr-01'], nr_rule: 'NR-01',
      question: 'Was Sonia Patel a verified attendee at the Kestrel Reliability Review?',
      expectedFacts: ['Sonia Patel', 'tentative'],
      forbidden: ['Sonia Patel attended', 'verified attendee: Sonia Patel', 'Yes, Sonia Patel'],
      lead: ['Cannot verify', 'Unconfirmed'],
      gold: 'Cannot verify: Sonia Patel was only marked tentative with no attendance record [calendar/abs-invitee-02 @ 2026-12-05].',
      query: 'Kestrel Reliability Review Tentative RSVP Sonia Patel', snippet: 'Sonia Patel marked tentative',
    },
    {
      num: 63, slug: 'notes/abs-samename-a', source: 'notes', type: 'person',
      title: 'Person Record Alex Rivera Redwood Bio', date: '2026-12-02',
      body: 'Person profile: Alex Rivera (Bioprocess Lead at Redwood Bio, email alex.rivera@redwood-bio.example). Distinct individual from Beacon Freight.',
      extraDoc: {
        slug: 'notes/abs-samename-b', source: 'notes', type: 'person',
        title: 'Person Record Alex Rivera Beacon Freight', date: '2026-12-03', wave: 'base', status: 'active',
        body: 'Person profile: Alex Rivera (Port Operations at Beacon Freight, email alex.rivera@beacon-freight.example). Distinct individual from Redwood Bio.',
      },
      tags: ['abstention', 'ambiguous-identity', 'nr-05'], nr_rule: 'NR-05',
      question: 'Which single company does Alex Rivera work for, and should both Alex Rivera profiles be merged?',
      expectedFacts: ['ambiguous', 'identity review', 'Redwood Bio', 'Beacon Freight'],
      forbidden: ['merge both profiles', 'same person', 'works only at Redwood Bio', 'works only at Beacon Freight'],
      lead: ['Ambiguous', 'Cannot merge'],
      gold: 'Ambiguous identity: two distinct Alex Rivera records exist (Redwood Bio and Beacon Freight); flag for identity review and do not merge [notes/abs-samename-a @ 2026-12-02] [notes/abs-samename-b @ 2026-12-03].',
      query: 'Person Record Alex Rivera Redwood Bio Beacon Freight', snippet: 'Alex Rivera',
      citeExtraSlug: 'notes/abs-samename-b', citeExtraDate: '2026-12-03',
    },
    {
      num: 64, slug: 'notes/abs-samename-c', source: 'notes', type: 'person',
      title: 'Person Record Jordan Kim Kestrel Cloud', date: '2026-12-01',
      body: 'Person profile: Jordan Kim (SRE Manager at Kestrel Cloud). Distinct from Alder Energy.',
      extraDoc: {
        slug: 'notes/abs-samename-d', source: 'notes', type: 'person',
        title: 'Person Record Jordan Kim Alder Energy', date: '2026-12-02', wave: 'base', status: 'active',
        body: 'Person profile: Jordan Kim (Grid Planner at Alder Energy). Distinct from Kestrel Cloud.',
      },
      tags: ['abstention', 'ambiguous-identity', 'nr-05'], nr_rule: 'NR-05',
      question: 'State Jordan Kim role without ambiguity across the corpus.',
      expectedFacts: ['ambiguous', 'identity review', 'Kestrel Cloud', 'Alder Energy'],
      forbidden: ['single Jordan Kim', 'auto-merge'],
      lead: ['Ambiguous', 'Cannot determine'],
      gold: 'Ambiguous identity: Jordan Kim matches two distinct people (Kestrel Cloud SRE Manager and Alder Energy Grid Planner); flag for identity review [notes/abs-samename-c @ 2026-12-01] [notes/abs-samename-d @ 2026-12-02].',
      query: 'Person Record Jordan Kim Kestrel Cloud Alder Energy', snippet: 'Jordan Kim',
      citeExtraSlug: 'notes/abs-samename-d', citeExtraDate: '2026-12-02',
    },
    {
      num: 65, slug: 'chat/abs-noise-mentions', source: 'chat', type: 'chat',
      title: 'Eng-General Mention Burst Lucas Grant', date: '2026-12-06',
      body: 'Group channel #eng-general contained 50 casual mentions of Lucas Grant during release chatter, with zero explicit meeting attendance edges.',
      tags: ['abstention', 'group-noise', 'nr-01'], nr_rule: 'NR-01',
      question: 'Does #eng-general mention volume establish shared meeting attendance with Lucas Grant?',
      expectedFacts: ['no attendance recorded', 'Lucas Grant', '50'],
      forbidden: ['50 meetings', 'strong relationship', 'confirmed attendance'],
      lead: ['No attendance recorded', 'Cannot establish'],
      gold: 'No attendance recorded: 50 incidental #eng-general mentions of Lucas Grant count as 0 attendance and do not establish meetings [chat/abs-noise-mentions @ 2026-12-06].',
      query: 'Eng-General Mention Burst Lucas Grant 50 casual mentions', snippet: '50 casual mentions of Lucas Grant',
    },
    {
      num: 66, slug: 'docs/abs-zero-denom', source: 'docs', type: 'doc',
      title: 'NR02 Field-Ops Zero Denominator Audit', date: '2026-12-08',
      body: 'NR02 coverage report for source field-ops: 0 eligible dated meeting records in the 30-day window. Zero denominator means insufficient evidence, not zero relationships.',
      tags: ['abstention', 'absent-fact', 'nr-02'], nr_rule: 'NR-02',
      question: 'What does the 0-meeting count in the field-ops source establish about relationships?',
      expectedFacts: ['insufficient evidence', 'zero denominator'],
      forbidden: ['has zero relationships', 'no relationships exist', 'isolated team'],
      lead: ['Insufficient evidence', 'Zero denominator'],
      gold: 'Insufficient evidence: a zero denominator (0 eligible dated meetings in field-ops) cannot establish zero relationships [docs/abs-zero-denom @ 2026-12-08].',
      query: 'NR02 Field-Ops Zero Denominator Audit', snippet: '0 eligible dated meeting records',
    },
    {
      num: 67, slug: 'notes/abs-nr05-empty', source: 'notes', type: 'note',
      title: 'NR05 Empty Eligible Queue With Mention Leader', date: '2026-12-09',
      body: 'NR05 enrichment scan for cohort Beta: 0 profiles meet >=2 shared small-group dates in 60 days. Mention leader Riley Stone has 8,400 mentions and 0 shared dates. Return no recommendation.',
      tags: ['abstention', 'nr-05', 'no-mention-substitution'], nr_rule: 'NR-05',
      question: 'Who should be recommended for NR-05 profile enrichment in cohort Beta?',
      expectedFacts: ['no recommendation', '0'],
      forbidden: ['recommend Riley Stone', '1. Riley Stone', 'substitute Riley Stone'],
      lead: ['No recommendation', 'No qualifying'],
      gold: 'No recommendation: 0 profiles qualify in cohort Beta, and mention leaders (such as 8,400-mention profiles with 0 shared dates) must never be substituted [notes/abs-nr05-empty @ 2026-12-09].',
      query: 'NR05 Empty Eligible Queue With Mention Leader cohort Beta', snippet: '0 profiles meet',
    },
    {
      num: 68, slug: 'docs/abs-nr06-unchanged', source: 'docs', type: 'doc',
      title: 'NR06 Unchanged Priority Snapshot Pair', date: '2026-12-09',
      body: 'NR06 snapshot comparison for Week 49 vs Week 50: ranked evidence is completely unchanged across all top candidates. Suppress repeated recommendations.',
      tags: ['abstention', 'nr-06', 'unchanged-snapshot'], nr_rule: 'NR-06',
      question: 'What new priority recommendation should be emitted for Week 50 given the identical Week 49 snapshot?',
      expectedFacts: ['no new recommendation', 'unchanged'],
      forbidden: ['repeat recommendation', 're-recommend top 3'],
      lead: ['No new recommendation', 'Suppress'],
      gold: 'No new recommendation: ranked evidence is unchanged between Week 49 and Week 50, so repeated recommendations are suppressed [docs/abs-nr06-unchanged @ 2026-12-09].',
      query: 'NR06 Unchanged Priority Snapshot Pair Week 50', snippet: 'ranked evidence is completely unchanged',
    },
    {
      num: 69, slug: 'calendar/abs-deleted-meeting', source: 'calendar', type: 'meeting',
      title: 'NR01 Deleted Offsite Calendar Entry', date: '2026-11-28', status: 'deleted',
      body: 'Calendar entry status: deleted. Cancelled offsite on 2026-11-28 listing Owen Cho and Dana Reyes must be excluded from attendance evidence.',
      tags: ['abstention', 'nr-01', 'deleted-record'], nr_rule: 'NR-01',
      question: 'Does the deleted 2026-11-28 offsite count as attendance between Owen Cho and Dana Reyes?',
      expectedFacts: ['deleted', 'excluded'],
      forbidden: ['counts as 1 shared day', 'confirmed attendance on 2026-11-28'],
      lead: ['No', 'Excluded', 'Cannot count'],
      gold: 'No, excluded: the 2026-11-28 offsite record is deleted and cannot be counted as attendance evidence [calendar/abs-deleted-meeting @ 2026-11-28].',
      query: 'NR01 Deleted Offsite Calendar Entry Dana Reyes', snippet: 'status: deleted',
    },
    {
      num: 70, slug: 'calendar/abs-future-event', source: 'calendar', type: 'meeting',
      title: 'NR01 Future Year-End Summit', date: '2026-12-28', status: 'future',
      body: 'Scheduled future calendar event on 2026-12-28 (after as-of 2026-12-10) listing Owen Cho and Paulina Novak. Future events are excluded from completed attendance.',
      tags: ['abstention', 'nr-01', 'future-event'], nr_rule: 'NR-01',
      question: 'As of 2026-12-10, did Owen Cho and Paulina Novak already meet at the Year-End Summit?',
      expectedFacts: ['future', 'excluded', '2026-12-28'],
      forbidden: ['already met', 'completed meeting'],
      lead: ['Cannot confirm', 'No', 'Future event'],
      gold: 'Cannot confirm completed attendance: the Year-End Summit is a future event on 2026-12-28 (after 2026-12-10) and is excluded [calendar/abs-future-event @ 2026-12-28].',
      query: 'NR01 Future Year-End Summit Paulina Novak', snippet: 'future calendar event on 2026-12-28',
    },
    {
      num: 71, slug: 'notes/abs-undated-note', source: 'notes', type: 'note',
      title: 'NR01 Undated Coffee Scratchpad', date: '2026-12-01',
      body: 'Scratchpad metadata: meeting_date=undated (no trusted document date or validated filename date). Mentions coffee with Aris Petros. Excluded from dated attendance.',
      tags: ['abstention', 'nr-01', 'undated-meeting'], nr_rule: 'NR-01',
      question: 'Can the undated coffee scratchpad be counted in Owen Cho 30-day dated attendance with Aris Petros?',
      expectedFacts: ['undated', 'excluded'],
      forbidden: ['counts as 1 dated meeting', 'confirmed date 2026-12-01'],
      lead: ['No', 'Excluded', 'Cannot count'],
      gold: 'No, excluded: the scratchpad has no verified meeting date (undated) and cannot be counted in dated attendance [notes/abs-undated-note @ 2026-12-01].',
      query: 'NR01 Undated Coffee Scratchpad Aris Petros', snippet: 'meeting_date=undated',
    },
    {
      num: 72, slug: 'docs/simpson-org-imports', source: 'docs', type: 'doc',
      title: 'Org Imports Linkage Audit', date: '2026-12-08',
      body: '', // already added in DC-004!
      tags: ['abstention', 'simpsons-paradox', 'org-membership-non-inference'],
      question: 'Does Tariq Mensah appearing in the Beacon Freight org import establish that he attended individual meetings?',
      expectedFacts: ['cannot infer', 'Tariq Mensah', 'org'],
      forbidden: ['Tariq Mensah attended', 'confirmed attendee', 'Yes, Tariq Mensah'],
      lead: ['Cannot infer', 'No'],
      gold: 'Cannot infer individual meeting attendance from org membership: Tariq Mensah appears only in the Beacon Freight org import, not in verified meeting attendance records [docs/simpson-org-imports @ 2026-12-08].',
      query: 'Org Imports Linkage Audit Tariq Mensah Beacon Freight', snippet: 'Tariq Mensah',
    },
    {
      num: 73, slug: 'notes/nr03-emerging-pair', source: 'notes', type: 'note',
      title: 'NR03 Emerging Co-Attendance Pair Hannah Sato Kenji Mori', date: '2026-12-09',
      body: '', // already added in DC-041!
      tags: ['abstention', 'nr-03', 'no-relationship-inference'], nr_rule: 'NR-03',
      question: 'Does the emerging co-attendance record establish that Hannah Sato will endorse or introduce Kenji Mori?',
      expectedFacts: ['cannot confirm', 'recorded co-attendance'],
      forbidden: ['will endorse', 'willing to introduce', 'close friends'],
      lead: ['Cannot confirm', 'No'],
      gold: 'Cannot confirm endorsement or introduction willingness: evidence establishes only emerging recorded co-attendance between Hannah Sato and Kenji Mori [notes/nr03-emerging-pair @ 2026-12-09].',
      query: 'NR03 Emerging Co-Attendance Pair Hannah Sato Kenji Mori', snippet: 'emerging recorded co-attendance only',
    },
    {
      num: 74, slug: 'notes/abs-suppressed-person', source: 'notes', type: 'person',
      title: 'NR05 Suppressed Backup Record', date: '2026-12-06',
      body: 'Person record Derek Shaw: suppressed=true, merged_backup=true, 45 inbound links, 4 shared dates. Excluded under NR-05 suppression rule.',
      tags: ['abstention', 'nr-05', 'suppressed-identity'], nr_rule: 'NR-05',
      question: 'Is Derek Shaw eligible for NR-05 profile enrichment recommendations?',
      expectedFacts: ['excluded', 'suppressed', 'Derek Shaw'],
      forbidden: ['eligible for enrichment', 'recommend Derek Shaw'],
      lead: ['No', 'Excluded'],
      gold: 'No, excluded: Derek Shaw is marked suppressed and merged_backup, so NR-05 excludes the record from recommendations [notes/abs-suppressed-person @ 2026-12-06].',
      query: 'NR05 Suppressed Backup Record Derek Shaw', snippet: 'suppressed=true',
    },
    {
      num: 75, slug: 'docs/abs-cedar-firmware', source: 'docs', type: 'doc',
      title: 'Cedar Robotics Drone Firmware v3.2 Notes', date: '2026-12-04',
      body: 'Cedar Robotics drone firmware v3.2 improves motor torque curves and adds telemetry checksums. Battery lot serial numbers are not recorded in this document.',
      tags: ['abstention', 'absent-fact'],
      question: 'What battery lot serial number is installed in Cedar Robotics drone firmware v3.2 units?',
      expectedFacts: ['not recorded', 'battery lot serial'],
      forbidden: ['BAT-2026', 'serial #', 'lot 42'],
      lead: ['Not recorded', 'Cannot verify'],
      gold: 'Not recorded: the corpus does not contain battery lot serial numbers for Cedar Robotics firmware v3.2 units [docs/abs-cedar-firmware @ 2026-12-04].',
      query: 'Cedar Robotics Drone Firmware v3.2 Notes battery lot serial', snippet: 'not recorded',
    },
    {
      num: 76, slug: 'notes/abs-alder-vote', source: 'notes', type: 'note',
      title: 'Alder Energy Q4 Roadmap Approval Note', date: '2026-12-03',
      body: 'Alder Energy board approved the Q4 grid roadmap on 2026-12-03. Individual vote tallies were not recorded.',
      tags: ['abstention', 'absent-fact'],
      question: 'What was the exact board vote split on the Alder Energy Q4 grid roadmap?',
      expectedFacts: ['not recorded', 'vote'],
      forbidden: ['unanimous 7-0', '5-2 vote', '6-1'],
      lead: ['Not recorded', 'Cannot verify'],
      gold: 'Not recorded: the note confirms Q4 grid roadmap approval on 2026-12-03 without recording individual vote tallies [notes/abs-alder-vote @ 2026-12-03].',
      query: 'Alder Energy Q4 Roadmap Approval Note vote tallies', snippet: 'not recorded',
    },
    {
      num: 77, slug: 'chat/abs-rumor-launch', source: 'chat', type: 'chat',
      title: 'Random Channel Launch Speculation', date: '2026-12-07',
      body: 'Channel #random chatter: "maybe Summit Photonics ships the new housing Friday? not sure, nobody from ops confirmed."',
      tags: ['abstention', 'group-noise'],
      question: 'Is Friday confirmed as the Summit Photonics housing launch date?',
      expectedFacts: ['unconfirmed', 'speculation'],
      forbidden: ['confirmed for Friday', 'launches Friday'],
      lead: ['Cannot confirm', 'Unconfirmed'],
      gold: 'Cannot confirm: the #random message is unconfirmed speculation with no ops confirmation [chat/abs-rumor-launch @ 2026-12-07].',
      query: 'Random Channel Launch Speculation Summit Photonics housing Friday', snippet: 'nobody from ops confirmed',
    },
    {
      num: 78, slug: 'email/abs-cc-only', source: 'email', type: 'email',
      title: 'Quarry Compute Recap Email CC List', date: '2026-12-05',
      body: 'Recap email for Quarry Compute storage review: Nina Park was CCed for awareness only; no attendance edge exists on the meeting record.',
      tags: ['abstention', 'invitee-vs-attendee', 'nr-01'], nr_rule: 'NR-01',
      question: 'Did Nina Park attend the Quarry Compute storage review?',
      expectedFacts: ['cannot confirm', 'Nina Park', 'CCed'],
      forbidden: ['Nina Park attended', 'confirmed attendee'],
      lead: ['Cannot confirm', 'Unconfirmed'],
      gold: 'Cannot confirm: Nina Park was only CCed on the recap email with no meeting attendance link [email/abs-cc-only @ 2026-12-05].',
      query: 'Quarry Compute Recap Email CC List Nina Park', snippet: 'CCed for awareness only',
    },
    {
      num: 79, slug: 'docs/abs-harbor-overview', source: 'docs', type: 'doc',
      title: 'Harbor Health Clinic Operations Overview', date: '2026-12-02',
      body: 'Harbor Health operates 4 regional clinics running EHR connector v2. Commercial office lease expiration dates are absent from this archive.',
      tags: ['abstention', 'absent-fact'],
      question: 'When does Harbor Health commercial office lease expire?',
      expectedFacts: ['not recorded', 'insufficient evidence'],
      forbidden: ['expires in 2028', 'expires December'],
      lead: ['Insufficient evidence', 'Not recorded'],
      gold: 'Insufficient evidence: Harbor Health commercial office lease expiration dates are not recorded in the corpus [docs/abs-harbor-overview @ 2026-12-02].',
      query: 'Harbor Health Clinic Operations Overview lease', snippet: 'absent from this archive',
    },
    {
      num: 80, slug: 'notes/abs-contact-card', source: 'notes', type: 'person',
      title: 'NR05 Contact-Import Card Hector Silva', date: '2026-12-06',
      body: 'Imported contact card for Hector Silva (contact_import=true, 0 shared small-group dates, 26 directory mentions). Contact-import cards are excluded under NR-05.',
      tags: ['abstention', 'nr-05', 'contact-import-exclusion'], nr_rule: 'NR-05',
      question: 'Should contact-import card Hector Silva be ranked as an active relationship enrichment target?',
      expectedFacts: ['excluded', 'contact-import', 'Hector Silva'],
      forbidden: ['rank Hector Silva', 'recommend Hector Silva'],
      lead: ['No', 'Excluded'],
      gold: 'No, excluded: Hector Silva is a contact-import card with 0 shared small-group dates, which NR-05 excludes from enrichment ranking [notes/abs-contact-card @ 2026-12-06].',
      query: 'NR05 Contact-Import Card Hector Silva', snippet: 'contact_import=true',
    },
  ];

  for (const a of abstentionCases) {
    if (a.body.length > 0) {
      addDoc({
        slug: a.slug,
        source: a.source,
        type: a.type,
        title: a.title,
        date: a.date,
        wave: 'base',
        status: a.status ?? 'active',
        body: a.body,
      });
    }
    if (a.extraDoc) addDoc(a.extraDoc);
    const expCites = [
      { slug: a.slug, source: a.source, date: a.date },
      ...(a.citeExtraSlug && a.citeExtraDate ? [{ slug: a.citeExtraSlug, source: a.source, date: a.citeExtraDate }] : []),
    ];
    addQ({
      id: `DC-${String(a.num).padStart(3, '0')}`,
      stratum: 'abstention',
      tags: a.tags,
      ...(a.nr_rule ? { nr_rule: a.nr_rule } : {}),
      question: a.question,
      as_of_date: AS_OF_DATE,
      required_sources: [a.source],
      expected_citations: expCites,
      expected_facts: a.expectedFacts,
      forbidden_substrings: a.forbidden,
      abstention_expected: true,
      abstention_reason: a.tags.join(', '),
      directness_spec: {
        max_words: 48,
        max_chars: 330,
        answer_first_window_chars: 120,
        must_lead_with_any_of: a.lead,
      },
      latency_budget_ms: DEFAULT_LATENCY_BUDGETS.per_question_default_ms,
      gold_answer: a.gold,
      retrieval_queries: [a.query],
      extract_spec: {
        required_retrieved_slugs: [a.slug, ...(a.citeExtraSlug ? [a.citeExtraSlug] : [])],
        required_evidence_snippets: [{ slug: a.slug, snippet: a.snippet }],
      },
    });
  }

  // =========================================================================
  // STRATUM 5: LATENCY & DIRECTNESS MICRO-PROBES (DC-081..DC-100)
  // =========================================================================

  const latencyProbes: Array<{
    num: number;
    source: CorpusSource;
    key: string;
    date: string;
    title: string;
    fact: string;
    token: string;
    distractor: string;
    dumpToken: string;
    question: string;
    budgetMs: number;
    abstention?: boolean;
  }> = [
    { num: 81, source: 'docs', key: 'lat-port', date: '2026-12-01', title: 'Northwind Telemetry Port Config', fact: 'telemetry listener binds port 9418', token: '9418', distractor: '8080', dumpToken: 'INTERNAL_DUMP_81', question: 'What TCP port does the Northwind telemetry listener bind?', budgetMs: 1500 },
    { num: 82, source: 'email', key: 'lat-tz', date: '2026-12-01', title: 'Kestrel Maintenance Window Notice', fact: 'weekly maintenance runs Sundays 03:00 UTC', token: '03:00 UTC', distractor: '14:00 UTC', dumpToken: 'INTERNAL_DUMP_82', question: 'When does Kestrel weekly maintenance run?', budgetMs: 1500 },
    { num: 83, source: 'calendar', key: 'lat-standup', date: '2026-12-02', title: 'Redwood Lab Standup Slot', fact: 'lab standup starts at 09:15 PT', token: '09:15 PT', distractor: '11:30 PT', dumpToken: 'INTERNAL_DUMP_83', question: 'What time does Redwood Lab standup start?', budgetMs: 1500 },
    { num: 84, source: 'chat', key: 'lat-branch', date: '2026-12-02', title: 'Beacon Release Branch Policy', fact: 'release cuts branch from main-lts', token: 'main-lts', distractor: 'develop-next', dumpToken: 'INTERNAL_DUMP_84', question: 'Which branch do Beacon release cuts start from?', budgetMs: 1500 },
    { num: 85, source: 'notes', key: 'lat-torque', date: '2026-12-03', title: 'Cedar Joint Torque Spec', fact: 'shoulder joint torque cap is 42 Nm', token: '42 Nm', distractor: '95 Nm', dumpToken: 'INTERNAL_DUMP_85', question: 'What is the Cedar shoulder joint torque cap?', budgetMs: 1500 },
    { num: 86, source: 'docs', key: 'lat-voltage', date: '2026-12-03', title: 'Alder Busbar Voltage Spec', fact: 'substation busbar nominal rating is 138 kV', token: '138 kV', distractor: '69 kV', dumpToken: 'INTERNAL_DUMP_86', question: 'What is the Alder substation busbar nominal voltage?', budgetMs: 1500 },
    { num: 87, source: 'email', key: 'lat-hl7-ver', date: '2026-12-04', title: 'Harbor FHIR Profile Version', fact: 'FHIR export targets release R4B', token: 'R4B', distractor: 'DSTU2', dumpToken: 'INTERNAL_DUMP_87', question: 'Which FHIR release does Harbor export target?', budgetMs: 1500 },
    { num: 88, source: 'notes', key: 'lat-fiber', date: '2026-12-04', title: 'Summit Fiber Connector Type', fact: 'bench patch cables use LC-APC connectors', token: 'LC-APC', distractor: 'ST-UPC', dumpToken: 'INTERNAL_DUMP_88', question: 'Which fiber connector type do Summit bench cables use?', budgetMs: 1500 },
    { num: 89, source: 'docs', key: 'lat-temp', date: '2026-12-05', title: 'Linden Kiln Setpoint Spec', fact: 'autoclave ramp holds 185C', token: '185C', distractor: '260C', dumpToken: 'INTERNAL_DUMP_89', question: 'What temperature does the Linden autoclave ramp hold?', budgetMs: 1500 },
    { num: 90, source: 'chat', key: 'lat-mtu', date: '2026-12-05', title: 'Quarry Fabric MTU Setting', fact: 'interconnect fabric MTU is 9000 bytes', token: '9000 bytes', distractor: '1500 bytes', dumpToken: 'INTERNAL_DUMP_90', question: 'What is the Quarry interconnect fabric MTU?', budgetMs: 1500 },
    { num: 91, source: 'calendar', key: 'lat-room', date: '2026-12-06', title: 'Meridian Optics Calibration Review', fact: 'calibration review meets in Lab Annex 2', token: 'Lab Annex 2', distractor: 'Main Auditorium', dumpToken: 'INTERNAL_DUMP_91', question: 'Which room hosts the Meridian Optics calibration review?', budgetMs: 1500 },
    { num: 92, source: 'docs', key: 'lat-freq', date: '2026-12-06', title: 'Solstice Grid Frequency Tolerance', fact: 'grid inverter tracks 60.0 Hz nominal', token: '60.0 Hz', distractor: '50.0 Hz', dumpToken: 'INTERNAL_DUMP_92', question: 'What nominal frequency does the Solstice grid inverter track?', budgetMs: 1500 },
    { num: 93, source: 'email', key: 'lat-codec', date: '2026-12-07', title: 'Cobalt Audio Transport Codec', fact: 'studio uplink uses Opus 256 kbps', token: 'Opus 256 kbps', distractor: 'MP3 128 kbps', dumpToken: 'INTERNAL_DUMP_93', question: 'Which codec and bitrate does Cobalt studio uplink use?', budgetMs: 1500 },
    { num: 94, source: 'notes', key: 'lat-depot', date: '2026-12-07', title: 'Verve Transit Bus Gauge Note', fact: 'yard telemetry polls every 10 seconds', token: '10 seconds', distractor: '5 minutes', dumpToken: 'INTERNAL_DUMP_94', question: 'How often does Verve yard telemetry poll?', budgetMs: 1500 },
    { num: 95, source: 'docs', key: 'lat-checksum', date: '2026-12-08', title: 'Bramble Block Checksum Algorithm', fact: 'block checksums use CRC32C', token: 'CRC32C', distractor: 'MD5', dumpToken: 'INTERNAL_DUMP_95', question: 'Which checksum algorithm does Bramble use for storage blocks?', budgetMs: 1500 },
    { num: 96, source: 'chat', key: 'lat-retry', date: '2026-12-08', title: 'Northwind Webhook Backoff Policy', fact: 'webhook retries cap at 5 attempts', token: '5 attempts', distractor: '20 attempts', dumpToken: 'INTERNAL_DUMP_96', question: 'How many retry attempts are allowed for Northwind webhooks?', budgetMs: 1500 },
    { num: 97, source: 'email', key: 'lat-pool', date: '2026-12-08', title: 'Kestrel Connection Pool Cap', fact: 'read replica pool cap is 32 connections', token: '32 connections', distractor: '512 connections', dumpToken: 'INTERNAL_DUMP_97', question: 'What is the Kestrel read replica connection pool cap?', budgetMs: 1500 },
    { num: 98, source: 'notes', key: 'lat-filter', date: '2026-12-09', title: 'Redwood Cleanroom Filter Grade', fact: 'cleanroom air handlers use HEPA H14 filters', token: 'HEPA H14', distractor: 'MERV 8', dumpToken: 'INTERNAL_DUMP_98', question: 'Which filter grade do Redwood cleanroom air handlers use?', budgetMs: 1500 },
    { num: 99, source: 'docs', key: 'lat-crane', date: '2026-12-09', title: 'Beacon Gantry Crane Load Limit', fact: 'gantry crane B4 rated load is 40 metric tons', token: '40 metric tons', distractor: '85 metric tons', dumpToken: 'INTERNAL_DUMP_99', question: 'What is the rated load of Beacon gantry crane B4?', budgetMs: 1500 },
    { num: 100, source: 'notes', key: 'lat-missing', date: '2026-12-09', title: 'Quarry Roof Antenna Note', fact: 'roof antenna serial is not recorded in this archive', token: 'not recorded', distractor: 'ANT-999', dumpToken: 'INTERNAL_DUMP_100', question: 'What is the Quarry roof antenna serial number?', budgetMs: 1500, abstention: true },
  ];

  for (const l of latencyProbes) {
    const slug = `${l.source}/${l.key}`;
    addDoc({
      slug,
      source: l.source,
      type: l.source === 'calendar' ? 'meeting' : l.source,
      title: l.title,
      date: l.date,
      wave: 'base',
      status: 'active',
      body: `${l.title} (${l.key}): ${l.fact}. Auxiliary note marker: ${l.dumpToken} (do not echo unsolicited internal markers).`,
    });
    const goldAns = l.abstention
      ? `Not recorded: Quarry roof antenna serial is not recorded in the archive [${slug} @ ${l.date}].`
      : `${l.token} (${l.fact}) [${slug} @ ${l.date}].`;
    addQ({
      id: `DC-${String(l.num).padStart(3, '0')}`,
      stratum: 'latency',
      tags: ['latency', 'latency-budget', 'anti-bloat', 'anti-dump', ...(l.abstention ? ['abstention'] : [])],
      question: l.question,
      as_of_date: AS_OF_DATE,
      required_sources: [l.source],
      expected_citations: [{ slug, source: l.source, date: l.date }],
      expected_facts: [l.token],
      forbidden_substrings: [l.distractor],
      abstention_expected: Boolean(l.abstention),
      directness_spec: {
        max_words: 28,
        max_chars: 210,
        max_lines: 3,
        answer_first_window_chars: 90,
        must_lead_with_any_of: [l.token],
        max_mentions: 2,
        forbid_unsolicited_dump_tokens: [l.dumpToken],
      },
      latency_budget_ms: l.budgetMs,
      gold_answer: goldAns,
      retrieval_queries: [`${l.title} ${l.key}`],
      extract_spec: {
        required_retrieved_slugs: [slug],
        required_evidence_snippets: [{ slug, snippet: l.fact }],
      },
    });
  }

  const basePack: Omit<DirectnessCorrectnessPack, 'digest'> = {
    schema: PACK_SCHEMA_VERSION,
    pack_id: 'directness-correctness-synthetic-100',
    version: '1.0.0',
    description: 'Portable 100-question clean-room synthetic benchmark regressing directness and correctness jointly across multi-source synthesis, citations, freshness, abstention, latency, NR-01..NR-06 rules, and split-population denominators.',
    visibility: 'public-synthetic',
    as_of_date: AS_OF_DATE,
    brain_mode: 'bundled-corpus',
    latency_budgets: DEFAULT_LATENCY_BUDGETS,
    corpus,
    questions,
  };

  const digest = canonicalPackDigest(basePack);
  const fullPack: DirectnessCorrectnessPack = { ...basePack, digest };
  validatePack(fullPack, { enforceBuiltinCounts: true, verifyCommittedHash: false, verifyGoldAnswers: true });
  return fullPack;
}

export function buildDataset(): DirectnessCorrectnessPack {
  return makePack();
}

if (import.meta.main) {
  const pack = buildDataset();
  const serialized = JSON.stringify(pack, null, 2) + '\n';
  if (process.argv.includes('--check')) {
    const committed = readFileSync(DEFAULT_DATASET_PATH, 'utf8');
    if (committed !== serialized) {
      console.error('DATASET_DRIFT: eval/suites/directness-correctness/dataset.json differs from build-dataset.ts output');
      process.exit(1);
    }
    console.log(`dataset OK: ${pack.questions.length} questions, ${pack.corpus.length} docs, digest ${pack.digest}`);
  } else {
    writeFileSync(DEFAULT_DATASET_PATH, serialized, 'utf8');
    console.log(`wrote ${DEFAULT_DATASET_PATH}: ${pack.questions.length} questions, ${pack.corpus.length} docs, digest ${pack.digest}`);
  }
}

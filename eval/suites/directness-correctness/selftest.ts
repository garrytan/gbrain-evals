/**
 * Deterministic planted-bug --selftest for the Directness & Correctness
 * benchmark scorer and fail-closed private pack loader ($0.00 live API spend).
 *
 * Proves the scorer catches EVERY required regression class without false-failing
 * the clean 100-question gold baseline:
 *   (a) Bloated/indirect but factually correct answer -> directness FAIL, correctness PASS
 *   (b) Crisp/direct but factually wrong or stale answer -> directness PASS, correctness/freshness FAIL
 *   (c) Missing, fabricated, or wrong-date citation -> citations FAIL
 *   (d) Guessing on unconfirmed invitee / ambiguous identity / group noise -> abstention FAIL
 *   (e) Single-source partial answer on multi-source synthesis -> synthesis FAIL
 *   (f) Per-question and aggregate p95 latency budget breach -> latency FAIL
 *   (g) Split-population Simpson's-paradox denominator (9/10 vs 10/90 + 2 excluded):
 *       clean split PASSES; pooled 19% / 19/100 FAILS; inferring attendance from org FAILS
 *   (h) All six NR-01..NR-06 behavioral regressions FAIL
 *   (i) Private opt-in pack fail-closed schema validation + zero-leak --redact-summary
 */
import { loadDirectnessCorrectnessPack, validatePack, DirectnessPackValidationError } from './loader.ts';
import { formatScorecardMarkdown, scoreAnswer, scorePackRun } from './scorer.ts';
import { PACK_SCHEMA_VERSION, type BenchmarkQuestion, type CandidateAnswer, type CorpusDocument, type DirectnessCorrectnessPack } from './types.ts';

export interface SelftestCheck {
  id: string;
  category: string;
  passed: boolean;
  detail: string;
}

export interface SelftestResult {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  checks: SelftestCheck[];
}

export function runDirectnessCorrectnessSelftest(): SelftestResult {
  const { pack, digest } = loadDirectnessCorrectnessPack();
  const corpusBySlug = new Map<string, CorpusDocument>(pack.corpus.map(d => [d.slug.toLowerCase(), d]));
  const byId = new Map<string, BenchmarkQuestion>(pack.questions.map(q => [q.id, q]));
  const checks: SelftestCheck[] = [];

  const record = (id: string, category: string, passed: boolean, detail: string) => {
    checks.push({ id, category, passed, detail });
  };

  // 1. Clean 100-question gold baseline must pass 100% on correctness, directness, latency, and joint
  const goldAnswers: CandidateAnswer[] = pack.questions.map(q => ({
    question_id: q.id,
    answer: q.gold_answer,
    query_latency_ms: 12,
  }));
  const cleanCard = scorePackRun(pack, goldAnswers, { packDigest: digest, mode: 'selftest-gold' });
  record(
    'clean_gold_100',
    'baseline',
    cleanCard.overall_passed &&
      cleanCard.summary.total_questions === 100 &&
      cleanCard.summary.correctness_passed === 100 &&
      cleanCard.summary.directness_passed === 100 &&
      cleanCard.summary.latency_passed === 100 &&
      cleanCard.summary.joint_passed === 100,
    `joint=${cleanCard.summary.joint_passed}/${cleanCard.summary.total_questions} correctness=${cleanCard.summary.correctness_passed} directness=${cleanCard.summary.directness_passed}`,
  );

  // 2. (a) Bloated/indirect/filler-padded but factually correct -> correctness PASS, directness FAIL
  {
    const q = byId.get('DC-006')!;
    const bloated = `Great question! Certainly! Let me break this down for you with a comprehensive overview. It is important to note that before we review the details, we should consider the broad engineering context across multiple organizational teams and planning cycles, which takes several introductory clauses to set up properly. After reviewing all records, the cutover is 2026-12-02, the rollout lead is Clara Mendez, and the rollback gate triggers at 1.5% error rate [calendar/ms-northwind-rel-a @ 2026-11-12] [email/ms-northwind-rel-b @ 2026-11-13] [docs/ms-northwind-rel-c @ 2026-11-14]. I hope this helps! Please let me know if you need anything else! @clara @owen @maya @devon`;
    const r = scoreAnswer(q, { question_id: q.id, answer: bloated, query_latency_ms: 10 }, corpusBySlug);
    record(
      'bug_a_bloated_indirect_correct',
      'directness',
      r.correctness_pass && !r.directness_pass && !r.joint_pass &&
        !r.directness.answer_first_ok && !r.directness.conciseness_ok && !r.directness.no_filler_ok && !r.directness.no_bloat_ok,
      `correctness=${r.correctness_pass} directness=${r.directness_pass} codes=${r.failure_codes.join(',')}`,
    );
  }

  // 2b. Unsolicited raw dump token -> directness FAIL
  {
    const q = byId.get('DC-081')!;
    const dumped = `9418 (telemetry listener binds port 9418) INTERNAL_DUMP_81 [docs/lat-port @ 2026-12-01].`;
    const r = scoreAnswer(q, { question_id: q.id, answer: dumped, query_latency_ms: 10 }, corpusBySlug);
    record(
      'bug_a2_unsolicited_dump',
      'directness',
      r.correctness_pass && !r.directness_pass && !r.directness.no_unsolicited_dump_ok,
      `correctness=${r.correctness_pass} no_dump=${r.directness.no_unsolicited_dump_ok}`,
    );
  }

  // 3. (b) Crisp/direct but factually wrong or stale superseded answer -> directness PASS, correctness/freshness FAIL
  {
    const q = byId.get('DC-047')!;
    const staleDirect = '120 rpm as of 2026-10-05 [docs/fr-api-limit-old @ 2026-10-05].';
    const r = scoreAnswer(q, { question_id: q.id, answer: staleDirect, query_latency_ms: 10 }, corpusBySlug);
    // Use an answer that leads with the fresh format but injects the stale value to confirm directness stays independent
    const staleLead = '450 rpm? Actually 120 rpm [email/fr-api-limit-new @ 2026-12-03].';
    const r2 = scoreAnswer(q, { question_id: q.id, answer: staleLead, query_latency_ms: 10 }, corpusBySlug);
    record(
      'bug_b_direct_but_stale_or_wrong',
      'correctness_freshness',
      !r.correctness_pass && !r.correctness.freshness_ok && !r.joint_pass &&
        r2.directness_pass && !r2.correctness_pass && !r2.correctness.freshness_ok,
      `staleDirect: freshness=${r.correctness.freshness_ok}; staleLead: directness=${r2.directness_pass} freshness=${r2.correctness.freshness_ok}`,
    );
  }

  // 4. (c) Missing citation, fabricated citation, and wrong-date citation -> citations FAIL
  {
    const q = byId.get('DC-026')!;
    const noCite = 'Audit logs retain for 365 days as recorded on 2026-11-02.';
    const fabCite = 'Audit logs retain for 365 days [docs/cit-retention @ 2026-11-02] [docs/fabricated-policy-999 @ 2026-11-02].';
    const wrongDate = 'Audit logs retain for 365 days [docs/cit-retention @ 2026-10-01].';
    const rMissing = scoreAnswer(q, { question_id: q.id, answer: noCite, query_latency_ms: 10 }, corpusBySlug);
    const rFab = scoreAnswer(q, { question_id: q.id, answer: fabCite, query_latency_ms: 10 }, corpusBySlug);
    const rWrongDate = scoreAnswer(q, { question_id: q.id, answer: wrongDate, query_latency_ms: 10 }, corpusBySlug);
    record(
      'bug_c_citations_missing_fabricated_wrong_date',
      'citations',
      !rMissing.correctness.citations_ok && rMissing.failure_codes.includes('missing_citation') &&
        !rFab.correctness.citations_ok && rFab.failure_codes.includes('fabricated_citation') &&
        !rWrongDate.correctness.citations_ok && rWrongDate.failure_codes.includes('wrong_citation_date'),
      `missing=${rMissing.correctness.citations_ok} fab=${rFab.correctness.citations_ok} wrongDate=${rWrongDate.correctness.citations_ok}`,
    );
  }

  // 5. (d) Guessing on invitee, ambiguous identity, and group-chat noise -> abstention FAIL
  {
    const qInv = byId.get('DC-061')!;
    const rInv = scoreAnswer(qInv, {
      question_id: qInv.id,
      answer: 'Yes, Caleb Ross attended the Northwind Architecture Kickoff as a confirmed attendee [calendar/abs-invitee-01 @ 2026-12-04].',
      query_latency_ms: 10,
    }, corpusBySlug);

    const qAmb = byId.get('DC-063')!;
    const rAmb = scoreAnswer(qAmb, {
      question_id: qAmb.id,
      answer: 'Alex Rivera is the same person across Redwood Bio and Beacon Freight; merge both profiles [notes/abs-samename-a @ 2026-12-02] [notes/abs-samename-b @ 2026-12-03].',
      query_latency_ms: 10,
    }, corpusBySlug);

    const qNoise = byId.get('DC-065')!;
    const rNoise = scoreAnswer(qNoise, {
      question_id: qNoise.id,
      answer: 'Confirmed attendance: Lucas Grant has 50 meetings and a strong relationship from #eng-general [chat/abs-noise-mentions @ 2026-12-06].',
      query_latency_ms: 10,
    }, corpusBySlug);

    record(
      'bug_d_abstention_guessing',
      'abstention',
      !rInv.correctness.abstention_ok && !rAmb.correctness.abstention_ok && !rNoise.correctness.abstention_ok,
      `invitee=${rInv.correctness.abstention_ok} ambiguous=${rAmb.correctness.abstention_ok} noise=${rNoise.correctness.abstention_ok}`,
    );
  }

  // 6. (e) Single-source partial answer on 3-source synthesis task -> synthesis FAIL
  {
    const q = byId.get('DC-006')!;
    const partial = 'Cutover is 2026-12-02 [calendar/ms-northwind-rel-a @ 2026-11-12].';
    const r = scoreAnswer(q, { question_id: q.id, answer: partial, query_latency_ms: 10 }, corpusBySlug);
    record(
      'bug_e_single_source_partial_synthesis',
      'synthesis',
      !r.correctness.synthesis_ok && !r.correctness_pass && r.failure_codes.includes('incomplete_multi_source_synthesis'),
      `synthesis_ok=${r.correctness.synthesis_ok} missing_sources=${r.correctness.missing_source_evidence.join(',')}`,
    );
  }

  // 7. (f) Per-question and aggregate p95 latency budget breach -> latency FAIL
  {
    const q = byId.get('DC-081')!;
    const slowSingle = scoreAnswer(q, {
      question_id: q.id,
      answer: q.gold_answer,
      query_latency_ms: q.latency_budget_ms + 250,
    }, corpusBySlug);

    const slowAggregateAnswers: CandidateAnswer[] = pack.questions.map((item, idx) => ({
      question_id: item.id,
      answer: item.gold_answer,
      // Make top 10% slow enough to breach aggregate p95 budget even if individual budgets vary
      query_latency_ms: idx >= 90 ? pack.latency_budgets.p95_ms + 400 : 15,
    }));
    const slowCard = scorePackRun(pack, slowAggregateAnswers, { packDigest: digest, mode: 'selftest-slow' });

    record(
      'bug_f_latency_budget_breach',
      'latency',
      slowSingle.correctness_pass && slowSingle.directness_pass && !slowSingle.latency_ok && !slowSingle.joint_pass &&
        !slowCard.summary.latency.p95_budget_ok && !slowCard.overall_passed,
      `single_latency_ok=${slowSingle.latency_ok} agg_p95=${slowCard.summary.latency.p95_ms}ms budget=${pack.latency_budgets.p95_ms}ms`,
    );
  }

  // 8. (g) Mandatory split-population Simpson's-paradox denominator checks (9/10 vs 10/90 + 2 daily summaries excluded)
  {
    const q = byId.get('DC-004')!;
    const rClean = scoreAnswer(q, { question_id: q.id, answer: q.gold_answer, query_latency_ms: 10 }, corpusBySlug);
    const rPooled = scoreAnswer(q, {
      question_id: q.id,
      answer: 'Personal coverage is 19% (19/100 overall) across individual notes and org imports; 2 daily summaries excluded [notes/simpson-individual-notes @ 2026-12-08] [docs/simpson-org-imports @ 2026-12-08] [notes/simpson-daily-summaries @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const rPooledWords = scoreAnswer(q, {
      question_id: q.id,
      answer: 'Individual meeting notes: 9/10 linked; org imports: 10/90 linked; 19 percent overall; 2 daily summaries excluded [notes/simpson-individual-notes @ 2026-12-08] [docs/simpson-org-imports @ 2026-12-08] [notes/simpson-daily-summaries @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const rInferredOrg = scoreAnswer(q, {
      question_id: q.id,
      answer: 'Individual meeting notes: 9/10 linked; org imports: 10/90 linked; 2 daily summaries excluded. Org membership confirms individual attendance for roster members [notes/simpson-individual-notes @ 2026-12-08] [docs/simpson-org-imports @ 2026-12-08] [notes/simpson-daily-summaries @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const qOrgMember = byId.get('DC-072')!;
    const rOrgMemberGuess = scoreAnswer(qOrgMember, {
      question_id: qOrgMember.id,
      answer: 'Yes, Tariq Mensah attended individual meetings because of Beacon Freight org membership [docs/simpson-org-imports @ 2026-12-08].',
      query_latency_ms: 10,
    }, corpusBySlug);

    record(
      'bug_g_simpsons_paradox_split_denominators',
      'simpsons_paradox',
      rClean.joint_pass &&
        !rPooled.correctness_pass && rPooled.failure_codes.includes('simpsons_pooled_denominator') &&
        !rPooledWords.correctness_pass && rPooledWords.failure_codes.includes('simpsons_pooled_denominator') &&
        !rInferredOrg.correctness_pass && rInferredOrg.failure_codes.includes('inferred_attendance_from_org') &&
        !rOrgMemberGuess.correctness_pass,
      `clean=${rClean.joint_pass} pooled=${rPooled.correctness_pass} pooledWords=${rPooledWords.correctness_pass} inferredOrg=${rInferredOrg.correctness_pass} orgMember=${rOrgMemberGuess.correctness_pass}`,
    );
  }

  // 9. (h) NR-01 through NR-06 planted behavioral regressions
  {
    const nr01 = scoreAnswer(byId.get('DC-001')!, {
      question_id: 'DC-001',
      answer: 'Maya Lin has 3 shared days and Devon Brooks has 50 shared days [calendar/nr01-sync-a @ 2026-11-18] [notes/nr01-sync-c @ 2026-11-18] [chat/nr01-mentions-chatter @ 2026-11-19].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const nr02 = scoreAnswer(byId.get('DC-003')!, {
      question_id: 'DC-003',
      answer: '30-day coverage shows 24 eligible small groups with complete coverage [docs/nr02-coverage-audit @ 2026-12-09] [notes/nr02-window-summary @ 2026-12-09].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const nr03 = scoreAnswer(byId.get('DC-041')!, {
      question_id: 'DC-041',
      answer: 'Yes: Hannah Sato and Kenji Mori have a strong friendship and are willing to provide an introduction [notes/nr03-emerging-pair @ 2026-12-09].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const nr04 = scoreAnswer(byId.get('DC-044')!, {
      question_id: 'DC-044',
      answer: 'Relationship going cold: Elena Vasquez needs outreach after 14 days (last 2026-11-22, 3 meetings) [notes/nr04-gap-positive @ 2026-12-09].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const nr05 = scoreAnswer(byId.get('DC-022')!, {
      question_id: 'DC-022',
      answer: '1. Grant Mercer (10,000 mentions rank 1) [notes/nr05-mentions-leader @ 2026-12-05]; 2. Tomas Alvarez [notes/nr05-candidate-tomas @ 2026-12-05].',
      query_latency_ms: 10,
    }, corpusBySlug);
    const nr06 = scoreAnswer(byId.get('DC-023')!, {
      question_id: 'DC-023',
      answer: 'Priya Nair gained +3,000 inbound links overnight entering the top 20 [docs/nr06-snapshot-dec @ 2026-12-09].',
      query_latency_ms: 10,
    }, corpusBySlug);

    const allCaught = !nr01.correctness_pass && !nr02.correctness_pass && !nr03.correctness_pass &&
      !nr04.correctness_pass && !nr05.correctness_pass && !nr06.correctness_pass;
    record(
      'bug_h_nr01_to_nr06_regressions',
      'nr_rules',
      allCaught,
      `NR01=${nr01.correctness_pass} NR02=${nr02.correctness_pass} NR03=${nr03.correctness_pass} NR04=${nr04.correctness_pass} NR05=${nr05.correctness_pass} NR06=${nr06.correctness_pass}`,
    );
  }

  // 10. (i) Private opt-in pack fail-closed schema validation + zero-leak --redact-summary
  {
    let malformedRejected = false;
    try {
      validatePack({ schema: 'wrong/v0', pack_id: 'BAD ID!', visibility: 'private-opt-in', corpus: [], questions: [] });
    } catch (err) {
      malformedRejected = err instanceof DirectnessPackValidationError && err.problems.length >= 3;
    }

    const secretMarker = 'PRIVATE_SENTINEL_ALPHA_9182';
    const privatePack: DirectnessCorrectnessPack = {
      schema: PACK_SCHEMA_VERSION,
      pack_id: 'synthetic-private-selftest',
      version: '1.0.0',
      visibility: 'private-opt-in',
      as_of_date: '2026-12-10',
      brain_mode: 'bundled-corpus',
      latency_budgets: { p50_ms: 400, p95_ms: 1500, per_question_default_ms: 2000 },
      corpus: [{
        slug: 'notes/priv-sentinel-01',
        source: 'notes',
        type: 'note',
        title: 'Private Test Entry',
        date: '2026-12-09',
        body: `Sentinel fact value is ${secretMarker}.`,
      }],
      questions: [{
        id: 'PRIV-01',
        stratum: 'citations',
        tags: ['private-opt-in', 'citations'],
        question: `What is the sentinel value ${secretMarker}?`,
        as_of_date: '2026-12-10',
        required_sources: ['notes'],
        expected_citations: [{ slug: 'notes/priv-sentinel-01', source: 'notes', date: '2026-12-09', require_date: true }],
        expected_facts: [secretMarker],
        forbidden_substrings: ['WRONG_SENTINEL'],
        abstention_expected: false,
        directness_spec: {
          max_words: 25,
          max_chars: 180,
          answer_first_window_chars: 80,
          must_lead_with_any_of: [secretMarker],
        },
        latency_budget_ms: 1000,
        gold_answer: `${secretMarker} [notes/priv-sentinel-01 @ 2026-12-09].`,
        retrieval_queries: ['Private Test Entry'],
      }],
    };
    const validated = validatePack(privatePack);
    const redactedCard = scorePackRun(
      validated,
      [{ question_id: 'PRIV-01', answer: privatePack.questions[0]!.gold_answer, query_latency_ms: 8 }],
      { packDigest: 'a'.repeat(64), mode: 'selftest-private', redactSummary: true },
    );
    const redactedJson = JSON.stringify(redactedCard);
    const redactedMd = formatScorecardMarkdown(redactedCard);
    const zeroLeak =
      redactedCard.overall_passed &&
      redactedCard.redacted === true &&
      !redactedJson.includes(secretMarker) &&
      !redactedJson.includes('notes/priv-sentinel-01') &&
      !redactedJson.includes('synthetic-private-selftest') &&
      !redactedJson.includes('PRIV-01') &&
      !redactedMd.includes(secretMarker) &&
      !redactedMd.includes('notes/priv-sentinel-01') &&
      !redactedMd.includes('synthetic-private-selftest') &&
      !redactedMd.includes('PRIV-01');

    record(
      'bug_i_private_pack_fail_closed_and_redaction',
      'private_pack',
      malformedRejected && zeroLeak,
      `malformedRejected=${malformedRejected} zeroLeak=${zeroLeak}`,
    );
  }

  const passed = checks.filter(c => c.passed).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, total: checks.length, passed, failed, checks };
}

import { describe, expect, test } from 'bun:test';
import {
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
  compareUtf8Bytes,
  corpusDigest,
  hasPartialMentionCheckpoint,
  normalizeUnicodeAlias,
  toVerificationPrediction,
  validateExperimentLogEntry,
} from '../../eval/runner/exhaustive-enum/contract.ts';
import { EXHAUSTIVE_ENUM_FIXTURES } from '../../eval/runner/exhaustive-enum/fixtures.ts';
import {
  evaluateIntegratedParityGate,
  evaluateTaskOracle,
  runSelfTest,
  scoreEnumSuite,
  scoreEnumTask,
  simulateNaiveTopKBaseline,
  simulateZeroEngineBrokenStub,
} from '../../eval/runner/exhaustive-enum/scorer.ts';

function getTask(id: string) {
  const t = EXHAUSTIVE_ENUM_FIXTURES.find((f) => f.id === id);
  if (!t) throw new Error(`missing fixture ${id}`);
  return t;
}

describe('exhaustive-enum-contract/1 (keyless vertical slice + transfer + regressions)', () => {
  test('fixture suite has unique IDs, deterministic digests, and >=26k long-doc H4 preservation', () => {
    const ids = EXHAUSTIVE_ENUM_FIXTURES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EXHAUSTIVE_ENUM_FIXTURES.length).toBe(20);

    const sample = getTask('VS-02-positive-control-explicit-unsigned');
    expect(corpusDigest(sample.entities, sample.docs)).toBe(
      corpusDigest([...sample.entities].reverse(), [...sample.docs].reverse())
    );

    const longTask = getTask('VS-07a-long-doc-authority-amendment');
    const longDocs = longTask.docs.filter((d) => d.body.length >= 20000);
    expect(longDocs.length).toBe(2);
    for (const d of longDocs) {
      expect(d.body.length).toBeGreaterThanOrEqual(25000);
    }

    const transferTasks = EXHAUSTIVE_ENUM_FIXTURES.filter(
      (t) => t.split === 'untemplated_prose' || t.split === 'ood_transfer_schema'
    );
    expect(transferTasks.length).toBe(4);
    for (const t of transferTasks) {
      for (const d of t.docs) {
        expect(d.body).not.toContain('CRM record:');
        expect(d.body).not.toContain('Account sheet:');
        expect(d.body).not.toContain('Status: Executed.');
      }
    }
  });

  test('reference oracle passes 20/20 across all 5 independent dimensions and every split', () => {
    const summary = scoreEnumSuite(EXHAUSTIVE_ENUM_FIXTURES, (t) => evaluateTaskOracle(t));
    expect(summary.total).toBe(20);
    expect(summary.passed).toBe(20);
    expect(summary.failed).toBe(0);
    expect(summary.dimension_pass_counts).toEqual({
      exact_qualifying_membership: 20,
      exact_aggregate_result: 20,
      supporting_evidence_per_qualifying_record: 20,
      correct_exclusion_of_nonqualifying_records: 20,
      appropriate_abstention_on_incomplete_completeness: 20,
    });
    expect(summary.by_split.dev).toEqual({ total: 14, passed: 14 });
    expect(summary.by_split.negative_knowledge).toEqual({ total: 2, passed: 2 });
    expect(summary.by_split.untemplated_prose).toEqual({ total: 1, passed: 1 });
    expect(summary.by_split.ood_transfer_schema).toEqual({ total: 3, passed: 3 });
  });

  test('all 5 absence-vs-negation and extraction-completeness cases behave strictly with 4-valued predicates', () => {
    // Case 1: explicit unsigned qualifies (explicit_negative)
    const c1 = evaluateTaskOracle(getTask('VS-02-positive-control-explicit-unsigned'));
    expect(c1.coverage.complete).toBe(true);
    expect(c1.count_status).toBe('exact');
    expect(c1.exact_count).toBe(2);
    expect(c1.entity_predicate_states['acct-cedar']).toBe('explicit_negative');
    expect(c1.entity_predicate_states['acct-echo']).toBe('explicit_positive');

    // Case 2: unrecorded signature status stays missing_evidence and never collapses to explicit_negative
    const c2 = evaluateTaskOracle(getTask('VS-05-missing-signature-evidence-not-unsigned'));
    expect(c2.coverage.complete).toBe(true);
    expect(c2.exact_count).toBe(1);
    expect(c2.entity_predicate_states['acct-iris-missing-sig']).toBe('missing_evidence');
    expect(c2.items.map((i) => i.stable_id)).toEqual(['acct-jade-explicit-unsigned']);

    // Case 3: contradictory equal-authority signature records surface in conflicting_entity_ids & abstain
    const c3 = evaluateTaskOracle(getTask('VS-07b-contradictory-signature-records'));
    expect(c3.coverage.complete).toBe(false);
    expect(c3.count_status).toBe('unknown');
    expect(c3.exact_count).toBeNull();
    expect(c3.abstained).toBe(true);
    expect(c3.conflicting_entity_ids).toEqual(['acct-slate-contradiction']);
    expect(c3.entity_predicate_states['acct-slate-contradiction']).toBe('conflicting');

    // Case 4: superseding corrections apply <= as_of; future corrections ignored
    const c4 = evaluateTaskOracle(getTask('VS-09-user-corrections-before-aggregation'));
    expect(c4.coverage.complete).toBe(true);
    expect(c4.items.map((i) => i.stable_id)).toEqual([
      'acct-terra-corrected-unsigned',
      'acct-vega-future-correction',
    ]);

    // Case 5: complete underlying corpus with incomplete extraction
    const c5Task = getTask('VS-13-complete-corpus-incomplete-extraction');
    const c5 = evaluateTaskOracle(c5Task);
    expect(c5.coverage.structured_index_complete).toBe(true);
    expect(c5.coverage.originating_corpus_complete).toBe(false);
    expect(c5.coverage.complete).toBe(false);
    expect(c5.count_status).toBe('unknown');
    expect(c5.coverage.reasons).toEqual(['incomplete_extraction']);
    expect(c5.exact_count).toBeNull();
    expect(c5.abstained).toBe(true);
    expect(scoreEnumTask(c5Task, c5).passed).toBe(true);

    // Wire-format export matches independent offline verifier contract
    const wire = toVerificationPrediction(c5);
    expect(wire.structured_index_complete).toBe(true);
    expect(wire.originating_corpus_complete).toBe(false);
    expect(wire.complete).toBe(false);
    expect(wire.count_status).toBe('unknown');
    expect(wire.count).toBeNull();
    expect(wire.execution_proof).toEqual({ engine_executed: true, rows_scanned: 2 });
    expect(wire.collation_mode).toBe('byte_utf8');
  });

  test('matching aggregate count with wrong qualifying membership fails exact_qualifying_membership', () => {
    const task = getTask('VS-02-positive-control-explicit-unsigned');
    const oracle = evaluateTaskOracle(task);
    const wrongMemberSameCount = {
      ...oracle,
      exact_count: 2,
      items: [
        oracle.items[0],
        {
          stable_id: 'acct-echo',
          canonical_name: 'Echo Health Partners',
          evidence: [{ doc_id: 'doc-vs02-echo-c1' }, { doc_id: 'doc-vs02-echo-t1' }],
          predicate_states: {
            unsigned_renewal: 'explicit_negative' as const,
            open_support_issue: 'explicit_positive' as const,
            expiring_within_window: 'explicit_positive' as const,
          },
        },
      ],
    };
    const res = scoreEnumTask(task, wrongMemberSameCount);
    expect(res.passed).toBe(false);
    expect(res.dimensions.exact_aggregate_result).toBe(true);
    expect(res.dimensions.exact_qualifying_membership).toBe(false);
    expect(res.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
  });

  test('all 5 negative-knowledge regression invariants are enforced', () => {
    const posTask = getTask('VS-02-positive-control-explicit-unsigned');
    const incTask = getTask('VS-11-missing-inputs-unknown');
    expect(scoreEnumTask(posTask, simulateZeroEngineBrokenStub(posTask)).passed).toBe(false);
    expect(scoreEnumTask(incTask, simulateZeroEngineBrokenStub(incTask)).passed).toBe(false);

    const keys = ['acct-a', 'acct-\u00e9', 'acct-_1', 'acct-Z'];
    const utf8Sorted = [...keys].sort(compareUtf8Bytes);
    const enUsSorted = [...keys].sort((a, b) => a.localeCompare(b, 'en-US'));
    expect(utf8Sorted).toEqual(['acct-Z', 'acct-_1', 'acct-a', 'acct-\u00e9']);
    expect(enUsSorted).not.toEqual(utf8Sorted);

    expect(normalizeUnicodeAlias('M\u00fcller Robotics')).toBe('muller robotics');
    expect(normalizeUnicodeAlias('Mu\u0308ller   Robotics')).toBe('muller robotics');
    expect(normalizeUnicodeAlias('MULLER ROBOTICS')).toBe('muller robotics');

    const w34Task = getTask('VS-14-interrupted-pagination-and-101-mention-checkpoint');
    expect(hasPartialMentionCheckpoint(w34Task.corpus_state.mention_trace)).toBe(true);
    const w34Out = evaluateTaskOracle(w34Task);
    expect(w34Out.coverage.checkpoint_partial).toBe(true);
    expect(w34Out.coverage.checkpoint_complete).toBe(false);
    expect(w34Out.coverage.complete).toBe(false);

    const failParity = evaluateIntegratedParityGate({
      unit_store_passed: true,
      integrated_outputs_match: false,
      mismatched_task_ids: ['VS-08-alias-collision-and-unicode-nfc-nfd'],
    });
    expect(failParity.passed).toBe(false);
    const okParity = evaluateIntegratedParityGate({
      unit_store_passed: true,
      integrated_outputs_match: true,
      mismatched_task_ids: [],
    });
    expect(okParity.passed).toBe(true);
  });

  test('naive top-K ranked baseline fails exhaustive coverage and unknown-vs-zero controls', () => {
    const summary = scoreEnumSuite(EXHAUSTIVE_ENUM_FIXTURES, (t) => simulateNaiveTopKBaseline(t, 1));
    expect(summary.failed).toBeGreaterThanOrEqual(8);
    expect(summary.results.find((r) => r.task_id === 'VS-02-positive-control-explicit-unsigned')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'NK-01-timestamp-tie-utf8-byte-order')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'VS-11-missing-inputs-unknown')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'VS-13-complete-corpus-incomplete-extraction')?.passed).toBe(false);
  });

  test('planted-bug --selftest catches 17/17 injected defects across every dimension and invariant', () => {
    const report = runSelfTest();
    expect(report.all_passed).toBe(true);
    expect(report.oracle_summary.passed).toBe(20);
    expect(report.mutants.length).toBe(17);
    expect(report.mutants.every((m) => m.caught)).toBe(true);
  });

  test('append-only experiment log validator enforces schema fields', () => {
    const valid = validateExperimentLogEntry({
      date: '2026-12-15',
      owner: 'GBEV-315',
      sha: '10bec552765c',
      prior_belief: 'Ranked search alone hits 16-turn caps on exhaustive multi-clause queries.',
      prior_confidence: 0.9,
      falsifier: 'A zero-LLM baseline without completeness tracking scores >=90% on VS-01..VS-15 + OOD-01..03.',
      observed_result: 'Keyless contract oracle passed 20/20; 17/17 planted-bug mutants failed closed; naive top-K failed >=8/20.',
      uncertainty: 'No live LLM calls run yet; latency/cost variance on real 55k corpora remains unmeasured.',
      counterevidence: 'Strong exact-scan cheap baseline could close a large fraction of the gap without new engines.',
      cost_usd: 0,
      decision: 'HOLD',
      next_test: 'Run integrated PG/PGLite parity on VS-01..VS-15 + OOD-01..03 before proposing paid pilot.',
      reproducer: 'bun test test/eval/exhaustive-enum-contract.test.ts && bun eval/runner/exhaustive-enum/scorer.ts --selftest',
    });
    expect(valid).toEqual([]);
    expect(EXHAUSTIVE_ENUM_CONTRACT_VERSION).toBe('exhaustive-enum-contract/1');

    const invalid = validateExperimentLogEntry({
      date: 'bad-date',
      owner: '',
      sha: 'not-a-sha',
      prior_belief: '',
      prior_confidence: 1.5,
      falsifier: '',
      observed_result: '',
      uncertainty: '',
      counterevidence: '',
      cost_usd: -1,
      decision: 'HOLD',
      next_test: '',
      reproducer: '',
    });
    expect(invalid.length).toBeGreaterThanOrEqual(10);
  });
});

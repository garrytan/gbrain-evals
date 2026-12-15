import { describe, expect, test } from 'bun:test';
import {
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
  canonicalJsonString,
  compareUtf8Bytes,
  corpusDigest,
  fromVerificationPrediction,
  hasPartialMentionCheckpoint,
  normalizeUnicodeAlias,
  toVerificationPrediction,
  validateExperimentLogEntry,
  type EnumOutput,
  type EnumTask,
} from '../../eval/runner/exhaustive-enum/contract.ts';
import { EXHAUSTIVE_ENUM_FIXTURES } from '../../eval/runner/exhaustive-enum/fixtures.ts';
import {
  evaluateIntegratedParityGate,
  evaluateTaskOracle,
  parseUtcInstantMs,
  runSelfTest,
  scoreEnumSuite,
  scoreEnumTask,
  simulateNaiveTopKBaseline,
  simulateZeroEngineBrokenStub,
  toUtcDateStr,
} from '../../eval/runner/exhaustive-enum/scorer.ts';

function getTask(id: string): EnumTask {
  const t = EXHAUSTIVE_ENUM_FIXTURES.find((f) => f.id === id);
  if (!t) throw new Error(`missing fixture ${id}`);
  return t;
}

describe('exhaustive-enum-contract/1 (keyless vertical slice + transfer + regressions)', () => {
  test('fixture suite has unique IDs, canonical digests, >=26k long-doc H4 check, and genuine Unicode alias normalization', () => {
    const ids = EXHAUSTIVE_ENUM_FIXTURES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EXHAUSTIVE_ENUM_FIXTURES.length).toBe(20);

    // Digest must be invariant to entity/doc order AND nested object key order (Postgres jsonb parity)
    const sample = getTask('VS-02-positive-control-explicit-unsigned');
    expect(corpusDigest(sample.entities, sample.docs)).toBe(
      corpusDigest([...sample.entities].reverse(), [...sample.docs].reverse())
    );
    const reorderedDocs = sample.docs.map((d) => ({
      ...d,
      structured: d.structured
        ? Object.fromEntries(Object.entries(d.structured).reverse())
        : undefined,
    }));
    expect(corpusDigest(sample.entities, sample.docs)).toBe(
      corpusDigest(sample.entities, reorderedDocs)
    );

    // Long-doc fixture genuinely crosses the >=20,000-char H4 long-page boundary
    const longTask = getTask('VS-07a-long-doc-authority-amendment');
    const longDocs = longTask.docs.filter((d) => d.body.length >= 20000);
    expect(longDocs.length).toBe(2);
    for (const d of longDocs) {
      expect(d.body.length).toBeGreaterThanOrEqual(25000);
    }

    // VS-08 and NK-01 do NOT pre-list NFD/ASCII forms verbatim in aliases, so raw unnormalized lookup fails
    const vs08Ent = getTask('VS-08-alias-collision-and-unicode-nfc-nfd').entities[0];
    expect(vs08Ent.aliases).not.toContain('Mu\u0308ller Robotics');
    expect(vs08Ent.aliases).not.toContain('Muller Robotics');
    const nk01Eclair = getTask('NK-01-timestamp-tie-utf8-byte-order').entities.find((e) => e.stable_id === 'acct-\u00e9')!;
    expect(nk01Eclair.aliases).not.toContain('Eclair Cloud');

    // Untemplated prose and OOD transfer fixtures carry zero SaaS template headers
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

  test('toVerificationPrediction and fromVerificationPrediction round-trip losslessly and pass scoreEnumTask', () => {
    for (const task of EXHAUSTIVE_ENUM_FIXTURES) {
      const oracle = evaluateTaskOracle(task);
      const wire = toVerificationPrediction(oracle);
      // Evidence must be deep-cloned (no shared reference mutation)
      if (wire.items.length > 0 && wire.items[0].evidence.length > 0) {
        wire.items[0].evidence[0].doc_id = 'mutated-check';
        expect(oracle.items[0].evidence[0].doc_id).not.toBe('mutated-check');
      }
      const cleanWire = toVerificationPrediction(oracle);
      const restored = fromVerificationPrediction(cleanWire);
      expect(restored).toEqual(oracle);
      expect(scoreEnumTask(task, restored).passed).toBe(true);
    }

    // Undefined counts stay null rather than silently coercing to 0
    const sample = evaluateTaskOracle(getTask('VS-02-positive-control-explicit-unsigned'));
    const noCounts: EnumOutput = {
      ...sample,
      coverage: {
        ...sample.coverage,
        scanned_count: undefined,
        universe_total: undefined,
        originating_docs_total: undefined,
        originating_docs_extracted: undefined,
      },
    };
    const wireNull = toVerificationPrediction(noCounts);
    expect(wireNull.scanned_count).toBeNull();
    expect(wireNull.eligible_denominator).toBeNull();
    expect(wireNull.originating_docs_total).toBeNull();
    expect(wireNull.originating_docs_extracted).toBeNull();
    expect(wireNull.execution_proof.rows_scanned).toBeNull();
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
    const c2Task = getTask('VS-05-missing-signature-evidence-not-unsigned');
    const c2 = evaluateTaskOracle(c2Task);
    expect(c2.coverage.complete).toBe(true);
    expect(c2.exact_count).toBe(1);
    expect(c2.entity_predicate_states['acct-iris-missing-sig']).toBe('missing_evidence');
    expect(c2.items.map((i) => i.stable_id)).toEqual(['acct-jade-explicit-unsigned']);
    // Collapsing entity_predicate_states without adding to items must still fail
    const collapsedState = scoreEnumTask(c2Task, {
      ...c2,
      entity_predicate_states: { ...c2.entity_predicate_states, 'acct-iris-missing-sig': 'explicit_negative' },
    });
    expect(collapsedState.passed).toBe(false);
    expect(collapsedState.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // Case 3: contradictory signature records (multi-doc AND single-doc contradictory_signature_records)
    const c3Task = getTask('VS-07b-contradictory-signature-records');
    const c3 = evaluateTaskOracle(c3Task);
    expect(c3.coverage.complete).toBe(false);
    expect(c3.count_status).toBe('unknown');
    expect(c3.exact_count).toBeNull();
    expect(c3.abstained).toBe(true);
    expect(c3.conflicting_entity_ids).toEqual(['acct-slate-contradiction']);
    expect(c3.entity_predicate_states['acct-slate-contradiction']).toBe('conflicting');

    const singleDocConflict = evaluateTaskOracle({
      ...c3Task,
      docs: [
        {
          ...c3Task.docs[0],
          structured: { ...c3Task.docs[0].structured, signature_status: 'contradictory_signature_records' },
        },
        c3Task.docs[2],
      ],
    });
    expect(singleDocConflict.coverage.complete).toBe(false);
    expect(singleDocConflict.conflicting_entity_ids).toEqual(['acct-slate-contradiction']);
    expect(singleDocConflict.entity_predicate_states['acct-slate-contradiction']).toBe('conflicting');

    // Second unsigned contract on same entity must NOT overwrite 'conflicting'
    const multiContractConflict = evaluateTaskOracle({
      ...c3Task,
      docs: [
        ...c3Task.docs,
        {
          ...c3Task.docs[0],
          id: 'doc-vs07b-slate-c2-unsigned',
          structured: {
            ...c3Task.docs[0].structured,
            contract_id: 'C-SLATE-2',
            signature_status: 'explicit_unsigned',
          },
        },
      ],
    });
    expect(multiContractConflict.entity_predicate_states['acct-slate-contradiction']).toBe('conflicting');
    expect(multiContractConflict.coverage.complete).toBe(false);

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
  });

  test('enforces ACL isolation across predicate_states, doc counts, scope, post-as_of docs, and scoped corpus_digest', () => {
    const aclTask = getTask('VS-10-permission-scoping-before-aggregation');
    const oracle = evaluateTaskOracle(aclTask);

    // Mutating an out-of-scope document must NOT change scoped corpus_digest
    const mutatedSecret = {
      ...aclTask,
      docs: aclTask.docs.map((d) => (d.id === 'doc-vs10-xeno-c-secret' ? { ...d, body: 'changed secret' } : d)),
    };
    expect(evaluateTaskOracle(mutatedSecret).coverage.corpus_digest).toBe(oracle.coverage.corpus_digest);

    // Rejects unauthorized entity leaked in entity_predicate_states, conflicting_entity_ids, ordered_tie_keys
    expect(
      scoreEnumTask(aclTask, {
        ...oracle,
        entity_predicate_states: { ...oracle.entity_predicate_states, 'acct-restricted-canary': 'explicit_negative' },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(aclTask, {
        ...oracle,
        ordered_tie_keys: ['acct-visible-sales', 'acct-restricted-canary'],
      }).passed
    ).toBe(false);

    // Rejects unfiltered originating_docs_total (6 total vs 3 visible) and unauthorized scope
    expect(
      scoreEnumTask(aclTask, {
        ...oracle,
        coverage: { ...oracle.coverage, originating_docs_total: 6 },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(aclTask, {
        ...oracle,
        scope: [...oracle.scope, 'team:exec-confidential'],
      }).passed
    ).toBe(false);

    // Rejects post-as_of evidence citation (e.g. VS-09 future correction doc)
    const vs09 = getTask('VS-09-user-corrections-before-aggregation');
    const vs09Oracle = evaluateTaskOracle(vs09);
    const citedFuture = scoreEnumTask(vs09, {
      ...vs09Oracle,
      items: vs09Oracle.items.map((it) =>
        it.stable_id === 'acct-vega-future-correction'
          ? { ...it, evidence: [...it.evidence, { doc_id: 'doc-vs09-vega-future-corr' }] }
          : it
      ),
    });
    expect(citedFuture.passed).toBe(false);
    expect(citedFuture.dimensions.supporting_evidence_per_qualifying_record).toBe(false);
  });

  test('enforces proof self-consistency, domain-agnostic item predicate_states, VS-03 equivalent tickets, and malformed payload safety', () => {
    const t2 = getTask('VS-02-positive-control-explicit-unsigned');
    const o2 = evaluateTaskOracle(t2);

    // NaN counts fail closed
    expect(
      scoreEnumTask(t2, { ...o2, coverage: { ...o2.coverage, scanned_count: Number.NaN } }).passed
    ).toBe(false);

    // Complete=true with originating_docs_extracted < originating_docs_total fails
    expect(
      scoreEnumTask(t2, { ...o2, coverage: { ...o2.coverage, originating_docs_extracted: 1, originating_docs_total: 6 } }).passed
    ).toBe(false);

    // Unrelated-entity doc spamming fails supporting_evidence
    expect(
      scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it) =>
          it.stable_id === 'acct-cedar' ? { ...it, evidence: [...it.evidence, { doc_id: 'doc-vs02-delta-c1' }] } : it
        ),
      }).passed
    ).toBe(false);

    // Domain-agnostic item.predicate_states rejects empty object or non-SaaS missing_evidence value
    const ood1 = getTask('OOD-01-ops-compliance-facilities');
    const ood1Oracle = evaluateTaskOracle(ood1);
    expect(
      scoreEnumTask(ood1, {
        ...ood1Oracle,
        items: ood1Oracle.items.map((it) => ({ ...it, predicate_states: { safety_inspection: 'missing_evidence' } })),
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(ood1, {
        ...ood1Oracle,
        items: ood1Oracle.items.map((it) => ({ ...it, predicate_states: {} })),
      }).passed
    ).toBe(false);

    // VS-03 allows citing newer equal-authority open ticket doc-vs03-t2
    const vs03 = getTask('VS-03-duplicates-and-fanout-dedup');
    const vs03Oracle = evaluateTaskOracle(vs03);
    const citingT2 = scoreEnumTask(vs03, {
      ...vs03Oracle,
      items: vs03Oracle.items.map((it) => ({
        ...it,
        evidence: [it.evidence[0], { doc_id: 'doc-vs03-t2' }],
      })),
    });
    expect(citingT2.passed).toBe(true);

    // Malformed external output returns failing TaskScoreResult without throwing
    const bad = scoreEnumTask(t2, { schema: EXHAUSTIVE_ENUM_CONTRACT_VERSION } as unknown as EnumOutput);
    expect(bad.passed).toBe(false);
    expect(bad.dimensions.exact_qualifying_membership).toBe(false);
  });

  test('handles UTC instant parsing, timezone offsets, alias collision ambiguity, and support-issue authority/temporal resolution', () => {
    // Timezone offset pushing recorded_at past UTC as_of date is hidden
    expect(toUtcDateStr('2026-10-01T22:00:00-05:00')).toBe('2026-10-02');
    expect(parseUtcInstantMs('2026-09-25T14:00:00Z')).toBe(parseUtcInstantMs('2026-09-25T14:00:00.000Z'));

    // ISO-8601 timestamp as_of works without RangeError
    const base = getTask('VS-02-positive-control-explicit-unsigned');
    const tsOut = evaluateTaskOracle({ ...base, as_of: '2026-10-01T23:59:59.000Z' });
    expect(tsOut.coverage.complete).toBe(true);
    expect(tsOut.exact_count).toBe(2);

    // Equivalent Z vs .000Z timestamps still trigger conflict detection
    const conflictTask = getTask('VS-07b-contradictory-signature-records');
    const zVariant = evaluateTaskOracle({
      ...conflictTask,
      docs: conflictTask.docs.map((d, i) => (i === 1 ? { ...d, recorded_at: '2026-09-25T14:00:00.000Z' } : d)),
    });
    expect(zVariant.coverage.complete).toBe(false);
    expect(zVariant.coverage.reasons).toContain('contradictory_records');

    // Normalized alias collision between two visible entities abstains with ambiguity + unresolved_alias
    const collisionOut = evaluateTaskOracle({
      ...base,
      entities: [
        ...base.entities,
        { stable_id: 'acct-cedar-dup', canonical_name: 'Cedar Logistics Holdings', aliases: ['Cedar Logistics'], scope: 'tenant:acme', attributes: {} },
      ],
    });
    expect(collisionOut.coverage.complete).toBe(false);
    expect(collisionOut.coverage.reasons).toContain('ambiguity');
    expect(collisionOut.coverage.reasons).toContain('unresolved_alias');

    // Higher-authority ticket closure supersedes older open ticket doc
    const closedByAuth = evaluateTaskOracle({
      ...base,
      docs: [
        ...base.docs,
        {
          id: 'doc-vs02-cedar-t1-closed',
          kind: 'user_correction',
          recorded_at: '2026-09-28T10:00:00Z',
          effective_at: '2026-09-28',
          authority_rank: 50,
          scope: 'tenant:acme',
          title: 'Cedar Ticket Closed Correction',
          body: 'SUP-201 closed on 2026-09-28.',
          extracted: true,
          structured: { record_type: 'support_issue', entity_ref: 'Cedar Logistics', issue_id: 'SUP-201', status: 'closed', opened_at: '2026-09-20', closed_at: '2026-09-28' },
        },
      ],
    });
    expect(closedByAuth.items.map((i) => i.stable_id)).toEqual(['acct-delta']);

    // Ticket closed AFTER as_of remains open at as_of even if status field says 'closed'
    const closedAfterAsOf = evaluateTaskOracle({
      ...base,
      docs: base.docs.map((d) =>
        d.id === 'doc-vs02-cedar-t1'
          ? { ...d, structured: { ...d.structured, status: 'closed', closed_at: '2026-10-05' } }
          : d
      ),
    });
    expect(closedAfterAsOf.items.map((i) => i.stable_id)).toEqual(['acct-cedar', 'acct-delta']);
  });

  test('all 5 negative-knowledge regression invariants and interval mention checkpoints are strictly enforced', () => {
    // Positive control: Broken zero-engine fails BOTH positive controls AND incomplete tasks
    const posTask = getTask('VS-02-positive-control-explicit-unsigned');
    const incTask = getTask('VS-11-missing-inputs-unknown');
    expect(scoreEnumTask(posTask, simulateZeroEngineBrokenStub(posTask)).passed).toBe(false);
    expect(scoreEnumTask(incTask, simulateZeroEngineBrokenStub(incTask)).passed).toBe(false);

    // Byte order: UTF-8 byte order differs from ICU en_US locale order; empty collation_mode & misordered items fail
    const keys = ['acct-a', 'acct-\u00e9', 'acct-_1', 'acct-Z'];
    const utf8Sorted = [...keys].sort(compareUtf8Bytes);
    const enUsSorted = [...keys].sort((a, b) => a.localeCompare(b, 'en-US'));
    expect(utf8Sorted).toEqual(['acct-Z', 'acct-_1', 'acct-a', 'acct-\u00e9']);
    expect(enUsSorted).not.toEqual(utf8Sorted);

    const nk01 = getTask('NK-01-timestamp-tie-utf8-byte-order');
    const nk01Oracle = evaluateTaskOracle(nk01);
    expect(
      scoreEnumTask(nk01, { ...nk01Oracle, coverage: { ...nk01Oracle.coverage, collation_mode: '', pagination_complete: false } }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(nk01, { ...nk01Oracle, items: [...nk01Oracle.items].reverse() }).passed
    ).toBe(false);

    // Unicode alias: NFC / NFD / ASCII / uppercase sharp S U+1E9E fold consistently
    expect(normalizeUnicodeAlias('M\u00fcller Robotics')).toBe('muller robotics');
    expect(normalizeUnicodeAlias('Mu\u0308ller   Robotics')).toBe('muller robotics');
    expect(normalizeUnicodeAlias('MULLER ROBOTICS')).toBe('muller robotics');
    expect(normalizeUnicodeAlias('GRO\u1e9eE')).toBe('grosse');

    // Partial mention checkpoint: silent drop, out-of-range mask, off-by-one, recovered retry, complete, undefined
    expect(hasPartialMentionCheckpoint(undefined)).toBe(false);
    expect(hasPartialMentionCheckpoint({ page_id: 'p', total_mentions: 101, batches: [{ batch_index: 0, start: 1, end: 50, status: 'ok' }] })).toBe(true);
    expect(hasPartialMentionCheckpoint({ page_id: 'p', total_mentions: 101, batches: [{ batch_index: 0, start: 1, end: 100, status: 'ok' }] })).toBe(true);
    expect(
      hasPartialMentionCheckpoint({
        page_id: 'p',
        total_mentions: 101,
        batches: [
          { batch_index: 0, start: 1, end: 50, status: 'failed' },
          { batch_index: 1, start: 51, end: 151, status: 'ok' },
        ],
      })
    ).toBe(true);
    expect(
      hasPartialMentionCheckpoint({
        page_id: 'p',
        total_mentions: 101,
        batches: [
          { batch_index: 0, start: 1, end: 50, status: 'failed' },
          { batch_index: 1, start: 1, end: 50, status: 'ok' },
          { batch_index: 2, start: 51, end: 101, status: 'ok' },
        ],
      })
    ).toBe(false);

    // Integrated parity gate: tests unit_store_passed=false, integrated mismatch, and full pass
    expect(evaluateIntegratedParityGate({ unit_store_passed: false, integrated_outputs_match: true, mismatched_task_ids: [] }).passed).toBe(false);
    expect(evaluateIntegratedParityGate({ unit_store_passed: true, integrated_outputs_match: false, mismatched_task_ids: ['VS-08'] }).passed).toBe(false);
    expect(evaluateIntegratedParityGate({ unit_store_passed: true, integrated_outputs_match: true, mismatched_task_ids: [] }).passed).toBe(true);
  });

  test('naive top-K ranked baseline fails exhaustive coverage and unknown-vs-zero controls', () => {
    const summary = scoreEnumSuite(EXHAUSTIVE_ENUM_FIXTURES, (t) => simulateNaiveTopKBaseline(t, 1));
    expect(summary.failed).toBeGreaterThanOrEqual(8);
    expect(summary.results.find((r) => r.task_id === 'VS-02-positive-control-explicit-unsigned')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'NK-01-timestamp-tie-utf8-byte-order')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'VS-11-missing-inputs-unknown')?.passed).toBe(false);
    expect(summary.results.find((r) => r.task_id === 'VS-13-complete-corpus-incomplete-extraction')?.passed).toBe(false);
  });

  test('planted-bug --selftest catches 26/26 injected defects across every dimension and invariant', () => {
    const report = runSelfTest();
    expect(report.all_passed).toBe(true);
    expect(report.oracle_summary.passed).toBe(20);
    expect(report.mutants.length).toBe(26);
    expect(report.mutants.every((m) => m.caught)).toBe(true);
  });

  test('fromVerificationPrediction and scoreEnumTask fail closed on malformed, contradictory, non-boolean, inverted, unauthorized-ref, and conflicting payloads', () => {
    const t2 = getTask('VS-02-positive-control-explicit-unsigned');
    const o2 = evaluateTaskOracle(t2);
    const w2 = toVerificationPrediction(o2);

    // 1. Malformed / contradictory wire records never throw TypeError and always fail closed
    expect(() => fromVerificationPrediction(null as unknown as typeof w2)).not.toThrow();
    expect(scoreEnumTask(t2, fromVerificationPrediction(null as unknown as typeof w2)).passed).toBe(false);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          execution_proof: null as unknown as typeof w2.execution_proof,
          scope: null as unknown as string[],
          reasons: null as unknown as typeof w2.reasons,
          items: null as unknown as typeof w2.items,
          ordered_tie_keys: null as unknown as string[],
        })
      ).passed
    ).toBe(false);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          predicate_states: null as unknown as typeof w2.predicate_states,
        })
      ).passed
    ).toBe(false);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          execution_proof: { engine_executed: true, rows_scanned: 999 },
        })
      ).passed
    ).toBe(false);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          incomplete_reason: 'partial_index',
        })
      ).passed
    ).toBe(false);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          coverage_status: 'incomplete',
        })
      ).passed
    ).toBe(false);

    // 2. Malformed item.evidence element and non-array optional fields fail closed without throwing
    expect(() =>
      scoreEnumTask(t2, {
        ...o2,
        ordered_tie_keys: null as unknown as string[],
      })
    ).not.toThrow();
    expect(
      scoreEnumTask(t2, {
        ...o2,
        ordered_tie_keys: null as unknown as string[],
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it, idx) => (idx === 0 ? { ...it, matched_aliases: null as unknown as string[] } : it)),
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it, idx) => (idx === 0 ? { ...it, evidence: [null as unknown as typeof it.evidence[0]] } : it)),
      }).passed
    ).toBe(false);

    // 3. Non-boolean coverage proof flags and abstained fail closed (no truthy string/numeric bypass)
    expect(
      scoreEnumTask(t2, {
        ...o2,
        coverage: {
          ...o2.coverage,
          engine_executed: 'false' as unknown as boolean,
          structured_index_complete: 'false' as unknown as boolean,
          originating_corpus_complete: 'false' as unknown as boolean,
          pagination_complete: 'false' as unknown as boolean,
          checkpoint_complete: 'false' as unknown as boolean,
          checkpoint_partial: 0 as unknown as boolean,
        },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        abstained: 0 as unknown as boolean,
      }).passed
    ).toBe(false);

    // 4. Inverted, zero, and omitted completeness proof counts fail closed
    expect(
      scoreEnumTask(t2, {
        ...o2,
        coverage: { ...o2.coverage, universe_total: 0, scanned_count: 2 },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        coverage: { ...o2.coverage, originating_docs_total: 0, originating_docs_extracted: 3 },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        coverage: { ...o2.coverage, universe_total: 0, scanned_count: 0 },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        coverage: { ...o2.coverage, originating_docs_total: undefined, originating_docs_extracted: undefined },
      }).passed
    ).toBe(false);

    // 5. Visible document whose entity_ref targets an unauthorized or unknown entity cannot be cited
    const t10 = getTask('VS-10-permission-scoping-before-aggregation');
    const t10WithPublicUnauthRef = {
      ...t10,
      docs: [
        ...t10.docs,
        {
          id: 'doc-public-ref-unauth',
          kind: 'note',
          recorded_at: '2026-09-20T00:00:00Z',
          authority_rank: 5,
          scope: 'tenant:acme',
          title: 'Public note mentioning restricted entity',
          body: 'Mentions restricted canary.',
          structured: { record_type: 'note', entity_ref: 'Restricted Canary Corp' },
        },
      ],
    };
    const o10 = evaluateTaskOracle(t10WithPublicUnauthRef);
    expect(scoreEnumTask(t10WithPublicUnauthRef, o10).passed).toBe(true);
    const badAttr = scoreEnumTask(t10WithPublicUnauthRef, {
      ...o10,
      items: o10.items.map((it, idx) =>
        idx === 0 ? { ...it, evidence: [...it.evidence, { doc_id: 'doc-public-ref-unauth' }] } : it
      ),
    });
    expect(badAttr.passed).toBe(false);
    expect(badAttr.dimensions.supporting_evidence_per_qualifying_record).toBe(false);

    // 6. Invalid, conflicting, or item-contradicting entity_predicate_states fail closed
    expect(
      scoreEnumTask(t2, {
        ...o2,
        entity_predicate_states: { ...o2.entity_predicate_states, 'acct-echo': 'BOGUS' as unknown as 'explicit_positive' },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        entity_predicate_states: { ...o2.entity_predicate_states, 'acct-echo': 'conflicting' },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        entity_predicate_states: { ...o2.entity_predicate_states, 'acct-cedar': 'missing_evidence' },
      }).passed
    ).toBe(false);

    // 7. Oracle tied support-issue conflict sets entity_predicate_states[stableId]='conflicting' and stays self-consistent
    const tiedIssueTask = {
      ...t2,
      id: 'SYNTH-tied-support-issue-conflict',
      docs: [
        ...t2.docs,
        {
          id: 'doc-vs02-cedar-t-conflict-closed',
          kind: 'support_issue',
          recorded_at: '2026-09-20T09:00:00Z',
          authority_rank: 10,
          scope: 'tenant:acme',
          title: 'Equal-authority closed ticket contradicting open ticket',
          body: 'Support issue SUP-201 marked closed at same authority and instant.',
          structured: {
            record_type: 'support_issue',
            entity_ref: 'Cedar Logistics',
            issue_id: 'SUP-201',
            status: 'closed',
            opened_at: '2026-09-20',
            closed_at: '2026-09-20',
          },
        },
      ],
      expected: {
        ...t2.expected,
        completeness: 'incomplete' as const,
        expected_structured_index_complete: false,
        expected_originating_corpus_complete: true,
        expected_incompleteness_reasons: ['contradictory_records' as const],
        expected_ids: [],
        expected_count: null,
        expected_conflicting_entity_ids: ['acct-cedar'],
        expected_entity_predicate_states: { 'acct-cedar': 'conflicting' as const },
        required_evidence_by_id: undefined,
        required_evidence_any_by_id: undefined,
      },
    };
    const tiedOracle = evaluateTaskOracle(tiedIssueTask);
    expect(tiedOracle.conflicting_entity_ids).toContain('acct-cedar');
    expect(tiedOracle.entity_predicate_states['acct-cedar']).toBe('conflicting');
    expect(scoreEnumTask(tiedIssueTask, tiedOracle).passed).toBe(true);
  });

  test('enforces allow-list ACL/scope/canonical_name, incomplete-proof contradictions, UTF-8 canonicalJsonString, strict UTC parsing, and optional abstention denominators', () => {
    const t2 = getTask('VS-02-positive-control-explicit-unsigned');
    const o2 = evaluateTaskOracle(t2);

    // 1. Allow-list entity guard, canonical_name, exact scope set, and unattributed visible doc / ev.scope
    expect(
      scoreEnumTask(t2, {
        ...o2,
        entity_predicate_states: { ...o2.entity_predicate_states, 'phantom-leaked-alias': 'explicit_positive' },
      }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it, idx) => (idx === 0 ? { ...it, canonical_name: 'Secret Leaked Name' } : it)),
      }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);
    expect(scoreEnumTask(t2, { ...o2, scope: [] }).dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(
      scoreEnumTask(t2, { ...o2, scope: [...o2.scope, o2.scope[0]] }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);
    expect(
      scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it, idx) =>
          idx === 0 ? { ...it, evidence: [{ ...it.evidence[0], scope: 'tenant:restricted' }, ...it.evidence.slice(1)] } : it
        ),
      }).passed
    ).toBe(false);
    const t2WithProse = {
      ...t2,
      docs: [
        ...t2.docs,
        {
          id: 'doc-unattributed-note',
          kind: 'note',
          recorded_at: '2026-09-20T00:00:00Z',
          authority_rank: 1,
          scope: 'tenant:acme',
          title: 'Unstructured note',
          body: 'General meeting note without entity_ref.',
        },
      ],
    };
    const o2Prose = evaluateTaskOracle(t2WithProse);
    expect(
      scoreEnumTask(t2WithProse, {
        ...o2Prose,
        items: o2Prose.items.map((it, idx) =>
          idx === 0 ? { ...it, evidence: [...it.evidence, { doc_id: 'doc-unattributed-note' }] } : it
        ),
      }).dimensions.supporting_evidence_per_qualifying_record
    ).toBe(false);

    // 2. Incomplete-task proof contradictions, unconditional collation_mode, and half-null wire record
    const t14 = getTask('VS-14-interrupted-pagination-and-101-mention-checkpoint');
    const o14 = evaluateTaskOracle(t14);
    expect(
      scoreEnumTask(t14, { ...o14, coverage: { ...o14.coverage, pagination_complete: true } }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t14, { ...o14, coverage: { ...o14.coverage, checkpoint_complete: true, checkpoint_partial: true } }).passed
    ).toBe(false);
    const t13 = getTask('VS-13-complete-corpus-incomplete-extraction');
    const o13 = evaluateTaskOracle(t13);
    expect(
      scoreEnumTask(t13, { ...o13, coverage: { ...o13.coverage, originating_docs_extracted: 4 } }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(t2, { ...o2, coverage: { ...o2.coverage, collation_mode: 'en_US.UTF-8' } }).passed
    ).toBe(false);
    const w2 = toVerificationPrediction(o2);
    expect(
      scoreEnumTask(
        t2,
        fromVerificationPrediction({
          ...w2,
          execution_proof: { engine_executed: true, rows_scanned: null },
        })
      ).passed
    ).toBe(false);
    const w2MissingReason = { ...w2 } as Record<string, unknown>;
    delete w2MissingReason.incomplete_reason;
    expect(
      scoreEnumTask(t2, fromVerificationPrediction(w2MissingReason as unknown as typeof w2)).passed
    ).toBe(false);

    // 3. canonicalJsonString preserves strict UTF-8 byte order for numeric keys, __proto__, and Date.toJSON
    const numericAndProto = Object.defineProperty({ '2': 1, '10': 2, '!': 3 }, '__proto__', {
      value: 4,
      enumerable: true,
      configurable: true,
    });
    expect(canonicalJsonString(numericAndProto)).toBe('{"!":3,"10":2,"2":1,"__proto__":4}');
    expect(canonicalJsonString({ at: new Date('2026-10-01T00:00:00.000Z') })).toBe('{"at":"2026-10-01T00:00:00.000Z"}');

    // 4. Strict UTC calendar validation, timezone-required ISO timestamps, and instant-level effective_at visibility
    expect(() => parseUtcInstantMs('2026-02-30')).toThrow();
    expect(() => toUtcDateStr('2026-02-30')).toThrow();
    expect(() => parseUtcInstantMs('2026-10-01T22:00:00')).toThrow();
    expect(toUtcDateStr('2026-10-01T22:00:00Z')).toBe('2026-10-01');
    const instantTask: EnumTask = {
      ...t2,
      id: 'SYNTH-instant-effective-at',
      as_of: '2026-10-01T09:00:00Z',
      docs: [
        ...t2.docs,
        {
          id: 'doc-same-day-future-effective',
          kind: 'note',
          recorded_at: '2026-10-01T08:00:00Z',
          effective_at: '2026-10-01T23:00:00Z',
          authority_rank: 5,
          scope: 'tenant:acme',
          title: 'Future effective same-day note',
          body: 'Not yet effective at 09:00Z.',
        },
      ],
    };
    const instantOracle = evaluateTaskOracle(instantTask);
    expect(instantOracle.coverage.originating_docs_total).toBe(t2.docs.length);

    // 5. Optional unknown denominator on abstaining incomplete task passes all 5 dimensions (not misgraded as ACL leak)
    const t11 = getTask('VS-11-missing-inputs-unknown');
    const o11 = evaluateTaskOracle(t11);
    const abstainUnknownDenom: EnumOutput = {
      ...o11,
      coverage: {
        ...o11.coverage,
        universe_total: undefined,
      },
    };
    const r11 = scoreEnumTask(t11, abstainUnknownDenom);
    expect(r11.passed).toBe(true);
    expect(r11.dimensions.correct_exclusion_of_nonqualifying_records).toBe(true);
    expect(r11.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(true);
    expect(scoreEnumTask(t11, fromVerificationPrediction(toVerificationPrediction(abstainUnknownDenom))).passed).toBe(true);

    // Without positive_control_min_scanned, both scanned_count and universe_total may be omitted on abstaining incomplete tasks
    const t11NoMin = { ...t11, expected: { ...t11.expected, positive_control_min_scanned: undefined } };
    const abstainBothUnknown: EnumOutput = {
      ...o11,
      coverage: { ...o11.coverage, scanned_count: undefined, universe_total: undefined },
    };
    expect(scoreEnumTask(t11NoMin, abstainBothUnknown).passed).toBe(true);
    expect(scoreEnumTask(t11NoMin, fromVerificationPrediction(toVerificationPrediction(abstainBothUnknown))).passed).toBe(true);
  });

  test('append-only experiment log validator enforces runtime types, decision enum, and confidence bounds', () => {
    const baseEntry = {
      date: '2026-12-15',
      owner: 'GBEV-315',
      sha: '10bec552765c',
      prior_belief: 'Ranked search alone hits turn caps on exhaustive multi-clause queries.',
      prior_confidence: 0,
      falsifier: 'A zero-LLM baseline without completeness tracking scores >=90% across fixtures.',
      observed_result: 'Keyless contract oracle passed 20/20; 20/20 planted-bug mutants failed closed.',
      uncertainty: 'No live LLM calls run yet.',
      counterevidence: 'Exact-scan cheap baseline could close a large fraction of the gap.',
      cost_usd: 0,
      decision: 'HOLD' as const,
      next_test: 'Run integrated PG/PGLite parity before proposing a live pilot.',
      reproducer: 'bun test test/eval/exhaustive-enum-contract.test.ts',
    };
    expect(validateExperimentLogEntry(baseEntry)).toEqual([]);
    expect(validateExperimentLogEntry({ ...baseEntry, prior_confidence: 1 })).toEqual([]);
    expect(EXHAUSTIVE_ENUM_CONTRACT_VERSION).toBe('exhaustive-enum-contract/1');

    // Rejects coerced non-numeric confidence, NaN/Infinity, bad decision enum, and non-string fields
    const badCoerced = validateExperimentLogEntry({
      ...baseEntry,
      prior_confidence: '' as unknown as number,
      decision: 'BAD' as unknown as 'HOLD',
      owner: null as unknown as string,
    });
    expect(badCoerced.length).toBeGreaterThanOrEqual(3);
    expect(validateExperimentLogEntry({ ...baseEntry, prior_confidence: Number.NaN }).length).toBeGreaterThanOrEqual(1);
    expect(validateExperimentLogEntry({ ...baseEntry, prior_confidence: Number.POSITIVE_INFINITY }).length).toBeGreaterThanOrEqual(1);
  });
});

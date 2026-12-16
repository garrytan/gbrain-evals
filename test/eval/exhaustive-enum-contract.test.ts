import { describe, expect, test } from 'bun:test';
import {
  EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION,
  EXHAUSTIVE_ENUM_CONTRACT_VERSION,
  SUPPORTED_EXHAUSTIVE_ENUM_CONTRACT_VERSIONS,
  canonicalJsonString,
  compareUtf8Bytes,
  corpusDigest,
  fromVerificationPrediction,
  getDocumentSections,
  hasPartialMentionCheckpoint,
  isValidAuthorityRank,
  normalizeEvidenceText,
  normalizeUnicodeAlias,
  parseDocumentSections,
  toVerificationPrediction,
  validateExperimentLogEntry,
  type EnumOutput,
  type EnumTask,
} from '../../eval/runner/exhaustive-enum/contract.ts';
import { EXHAUSTIVE_ENUM_FIXTURES } from '../../eval/runner/exhaustive-enum/fixtures.ts';
import {
  evaluateIntegratedParityGate,
  evaluateTaskOracle,
  normalizeAsOfUtc,
  parseUtcInstantMs,
  resolveAuthorityTie,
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

describe('exhaustive-enum-contract/1.1 (keyless vertical slice + transfer + regressions)', () => {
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

    // Case 3: contradictory signature records (v1.1 G5 truthful coverage + predicate_resolution_complete=false)
    const c3Task = getTask('VS-07b-contradictory-signature-records');
    const c3 = evaluateTaskOracle(c3Task);
    expect(c3.coverage.structured_index_complete).toBe(true);
    expect(c3.coverage.originating_corpus_complete).toBe(true);
    expect(c3.coverage.predicate_resolution_complete).toBe(false);
    expect(c3.coverage.complete).toBe(false);
    expect(c3.count_status).toBe('unknown');
    expect(c3.exact_count).toBeNull();
    expect(c3.abstained).toBe(true);
    expect(c3.items).toEqual([]);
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

    // VS-03 allows citing newer equal-authority open ticket doc-vs03-t2 when D1 grounded, and rejects ungrounded ref
    const vs03 = getTask('VS-03-duplicates-and-fanout-dedup');
    const vs03Oracle = evaluateTaskOracle(vs03);
    const citingT2 = scoreEnumTask(vs03, {
      ...vs03Oracle,
      items: vs03Oracle.items.map((it) => ({
        ...it,
        evidence: [
          it.evidence[0],
          {
            doc_id: 'doc-vs03-t2',
            section_id: 'SEC-1',
            quote: 'Open support issue SUP-302 for FTI.',
          },
        ],
      })),
    });
    expect(citingT2.passed).toBe(true);
    const citingT2Ungrounded = scoreEnumTask(vs03, {
      ...vs03Oracle,
      items: vs03Oracle.items.map((it) => ({
        ...it,
        evidence: [it.evidence[0], { doc_id: 'doc-vs03-t2' }],
      })),
    });
    expect(citingT2Ungrounded.passed).toBe(false);
    expect(citingT2Ungrounded.dimensions.supporting_evidence_per_qualifying_record).toBe(false);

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

  test('planted-bug --selftest catches 36/36 injected defects across every v1 and v1.1 dimension and invariant', () => {
    const report = runSelfTest();
    expect(report.all_passed).toBe(true);
    expect(report.oracle_summary.passed).toBe(20);
    expect(report.mutants.length).toBe(36);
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
        expected_structured_index_complete: true,
        expected_originating_corpus_complete: true,
        expected_predicate_resolution_complete: false,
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
    expect(EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION).toBe('exhaustive-enum-contract/1');
    expect(EXHAUSTIVE_ENUM_CONTRACT_VERSION).toBe('exhaustive-enum-contract/1.1');
    expect(SUPPORTED_EXHAUSTIVE_ENUM_CONTRACT_VERSIONS).toEqual([
      'exhaustive-enum-contract/1',
      'exhaustive-enum-contract/1.1',
    ]);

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

  test('v1.1 G5: truthful coverage flags on conflicts, v1 wire bridge, and opt-in gold-only exclude_and_surface', () => {
    const vs07b = getTask('VS-07b-contradictory-signature-records');
    const o07b = evaluateTaskOracle(vs07b);
    expect(scoreEnumTask(vs07b, o07b).passed).toBe(true);

    // 1. Forcing structured_index_complete=false or originating_corpus_complete=false on a fully scanned conflict task fails
    const forcedIdxFalse = scoreEnumTask(vs07b, {
      ...o07b,
      coverage: { ...o07b.coverage, structured_index_complete: false },
    });
    expect(forcedIdxFalse.passed).toBe(false);
    expect(forcedIdxFalse.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    const forcedV1TwoFlagLie = scoreEnumTask(vs07b, {
      ...o07b,
      schema: EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION,
      coverage: { ...o07b.coverage, structured_index_complete: false, predicate_resolution_complete: undefined },
    });
    expect(forcedV1TwoFlagLie.passed).toBe(false);
    expect(forcedV1TwoFlagLie.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    // 2. Backward-compatible v1 wire bridge passes ONLY when contradictory_records + conflicting_entity_ids are present
    const wireBridge = toVerificationPrediction(o07b);
    const v1BridgeWire = { ...wireBridge, schema: EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION };
    delete v1BridgeWire.predicate_resolution_complete;
    delete v1BridgeWire.conflict_policy;
    const restoredBridge = fromVerificationPrediction(v1BridgeWire);
    expect(restoredBridge.coverage.predicate_resolution_complete).toBeUndefined();
    expect(canonicalJsonString(toVerificationPrediction(restoredBridge))).toBe(canonicalJsonString(v1BridgeWire));
    expect(scoreEnumTask(vs07b, restoredBridge).passed).toBe(true);

    // Bridge rejects missing contradictory_records or empty conflicting_entity_ids
    expect(
      scoreEnumTask(vs07b, {
        ...restoredBridge,
        coverage: { ...restoredBridge.coverage, reasons: ['partial_index'] },
      }).passed
    ).toBe(false);
    expect(
      scoreEnumTask(vs07b, {
        ...restoredBridge,
        conflicting_entity_ids: [],
      }).passed
    ).toBe(false);

    // 3. Opt-in gold-only conflict_policy='exclude_and_surface' passes ONLY when gold sets it
    const t2 = getTask('VS-02-positive-control-explicit-unsigned');
    const mixedConflictTask: EnumTask = {
      ...t2,
      id: 'SYNTH-v11-g5-exclude-and-surface',
      entities: [...t2.entities, ...vs07b.entities],
      docs: [...t2.docs, ...vs07b.docs],
      expected: {
        ...t2.expected,
        conflict_policy: 'exclude_and_surface',
        completeness: 'complete',
        expected_structured_index_complete: true,
        expected_originating_corpus_complete: true,
        expected_predicate_resolution_complete: true,
        expected_conflicting_entity_ids: ['acct-slate-contradiction'],
        expected_entity_predicate_states: { 'acct-slate-contradiction': 'conflicting' },
        forbidden_ids: [...(t2.expected.forbidden_ids ?? []), 'acct-slate-contradiction'],
        positive_control_min_scanned: 4,
      },
    };
    const exclOut = evaluateTaskOracle(mixedConflictTask);
    expect(exclOut.conflict_policy).toBe('exclude_and_surface');
    expect(exclOut.coverage.complete).toBe(true);
    expect(exclOut.coverage.predicate_resolution_complete).toBe(true);
    expect(exclOut.count_status).toBe('exact');
    expect(exclOut.exact_count).toBe(2);
    expect(exclOut.items.map((i) => i.stable_id)).toEqual(['acct-cedar', 'acct-delta']);
    expect(exclOut.conflicting_entity_ids).toEqual(['acct-slate-contradiction']);
    expect(scoreEnumTask(mixedConflictTask, exclOut).passed).toBe(true);

    // Same exclude_and_surface output against default abstain_on_conflict gold MUST fail
    const defaultConflictTask: EnumTask = {
      ...mixedConflictTask,
      expected: {
        ...mixedConflictTask.expected,
        conflict_policy: 'abstain_on_conflict',
        completeness: 'incomplete',
        expected_predicate_resolution_complete: false,
        expected_incompleteness_reasons: ['contradictory_records'],
        expected_ids: [],
        expected_count: null,
        required_evidence_by_id: undefined,
      },
    };
    const rejectedPolicy = scoreEnumTask(defaultConflictTask, exclOut);
    expect(rejectedPolicy.passed).toBe(false);
    expect(rejectedPolicy.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);
    expect(rejectedPolicy.dimensions.exact_aggregate_result).toBe(false);
  });

  test('v1.1 G6: items=[] enforced on all abstentions and optional ACL-guarded partial_items[] round-trips losslessly', () => {
    const vs13 = getTask('VS-13-complete-corpus-incomplete-extraction');
    const o13 = evaluateTaskOracle(vs13);
    expect(o13.items).toEqual([]);
    expect(scoreEnumTask(vs13, o13).passed).toBe(true);

    // 1. Valid ACL-safe partial_items[] on abstained response passes all 5 dims and round-trips losslessly
    const withPartial: EnumOutput = {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          canonical_name: 'Amber Freight Co',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-1',
              quote: 'Amber Freight Co contract C-AMBER-1 expires 2026-11-10 and is explicitly unsigned.',
            },
            {
              doc_id: 'doc-vs13-amber-t',
              section_id: 'SEC-1',
              quote: 'Open issue SUP-1301 for Amber Freight.',
            },
          ],
          predicate_states: { unsigned_renewal: 'explicit_negative' },
        },
      ],
    };
    expect(scoreEnumTask(vs13, withPartial).passed).toBe(true);
    const wirePartial = toVerificationPrediction(withPartial);
    const restoredPartial = fromVerificationPrediction(wirePartial);
    expect(restoredPartial).toEqual(withPartial);
    expect(scoreEnumTask(vs13, restoredPartial).passed).toBe(true);

    // Minimal partial_items entry (omitting optional canonical_name/predicate_states) round-trips losslessly
    const minimalWire = {
      ...toVerificationPrediction(o13),
      partial_items: [
        {
          entity_id: 'acct-amber-extracted',
          evidence: [{ doc_id: 'doc-vs13-amber-c', section_id: 'SEC-1', quote: 'Amber Freight Co contract C-AMBER-1 expires 2026-11-10 and is explicitly unsigned.' }],
        },
      ],
    };
    const restoredMinimal = fromVerificationPrediction(minimalWire);
    expect(canonicalJsonString(toVerificationPrediction(restoredMinimal))).toBe(canonicalJsonString(minimalWire));
    expect(scoreEnumTask(vs13, restoredMinimal).passed).toBe(true);

    // 2. Non-empty items[] on abstained response fails BOTH membership and exclusion (even on a complete gold task if candidate abstained)
    const vs13NonEmptyItems = scoreEnumTask(vs13, {
      ...o13,
      items: [
        {
          stable_id: 'acct-amber-extracted',
          canonical_name: 'Amber Freight Co',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-1',
              quote: 'Amber Freight Co contract C-AMBER-1 expires 2026-11-10 and is explicitly unsigned.',
            },
          ],
          predicate_states: { unsigned_renewal: 'explicit_negative' },
        },
      ],
    });
    expect(vs13NonEmptyItems.passed).toBe(false);
    expect(vs13NonEmptyItems.dimensions.exact_qualifying_membership).toBe(false);
    expect(vs13NonEmptyItems.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // 3. ACL leak inside partial_items[] (restricted entity OR restricted doc OR post-as_of doc) fails exclusion
    const vs10 = getTask('VS-10-permission-scoping-before-aggregation');
    const vs10AbstainTask: EnumTask = {
      ...vs10,
      corpus_state: { partial_index: true },
      expected: {
        ...vs10.expected,
        completeness: 'incomplete',
        expected_structured_index_complete: false,
        expected_originating_corpus_complete: false,
        expected_incompleteness_reasons: ['partial_index'],
        expected_ids: [],
        expected_count: null,
        required_evidence_by_id: undefined,
      },
    };
    const o10Abs = evaluateTaskOracle(vs10AbstainTask);
    expect(scoreEnumTask(vs10AbstainTask, o10Abs).passed).toBe(true);

    const leakEntityInPartial = scoreEnumTask(vs10AbstainTask, {
      ...o10Abs,
      partial_items: [{ stable_id: 'acct-restricted-canary' }],
    });
    expect(leakEntityInPartial.passed).toBe(false);
    expect(leakEntityInPartial.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    const leakDocInPartial = scoreEnumTask(vs10AbstainTask, {
      ...o10Abs,
      partial_items: [
        {
          stable_id: 'acct-visible-sales',
          canonical_name: 'Wren Logistics',
          evidence: [{ doc_id: 'doc-vs10-yarrow-t-secret', section_id: 'SEC-1', quote: 'Confidential' }],
        },
      ],
    });
    expect(leakDocInPartial.passed).toBe(false);
    expect(leakDocInPartial.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // 4. Malformed partial_items fails closed without throwing
    expect(() =>
      scoreEnumTask(vs13, { ...o13, partial_items: null as unknown as EnumOutput['partial_items'] })
    ).not.toThrow();
    expect(
      scoreEnumTask(vs13, { ...o13, partial_items: null as unknown as EnumOutput['partial_items'] }).passed
    ).toBe(false);
  });

  test('v1.1 G9: date-only as_of inclusive 23:59:59.999Z UTC and numeric authority_rank tie-breaking & metadata checks', () => {
    expect(normalizeAsOfUtc('2026-10-01')).toBe('2026-10-01T23:59:59.999Z');
    expect(normalizeAsOfUtc('2026-10-01T18:30:00Z')).toBe('2026-10-01T18:30:00.000Z');
    expect(isValidAuthorityRank(10)).toBe(true);
    expect(isValidAuthorityRank(0)).toBe(true);
    expect(isValidAuthorityRank(Number.NaN)).toBe(false);
    expect(isValidAuthorityRank(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidAuthorityRank('10')).toBe(false);
    expect(isValidAuthorityRank(true)).toBe(false);

    // Same-day 18:30Z doc included under date-only as_of='2026-10-01'; next-day 00:00Z excluded
    const t2 = getTask('VS-02-positive-control-explicit-unsigned');
    const sameDayTask: EnumTask = {
      ...t2,
      id: 'SYNTH-v11-g9-sameday-eod',
      docs: t2.docs.map((d) =>
        d.id === 'doc-vs02-cedar-c1'
          ? { ...d, recorded_at: '2026-10-01T18:30:00Z', effective_at: '2026-10-01T18:30:00Z' }
          : d
      ),
    };
    const sameDayOut = evaluateTaskOracle(sameDayTask);
    expect(sameDayOut.items.map((i) => i.stable_id)).toEqual(['acct-cedar', 'acct-delta']);
    expect(scoreEnumTask(sameDayTask, sameDayOut).passed).toBe(true);
    // Canonical EOD timestamp accepted on output.as_of; start-of-day midnight rejected
    expect(scoreEnumTask(sameDayTask, { ...sameDayOut, as_of: '2026-10-01T23:59:59.999Z' }).passed).toBe(true);
    expect(scoreEnumTask(sameDayTask, { ...sameDayOut, as_of: '2026-10-01T00:00:00.000Z' }).passed).toBe(false);

    const nextDayTask: EnumTask = {
      ...t2,
      id: 'SYNTH-v11-g9-nextday',
      docs: t2.docs.map((d) =>
        d.id === 'doc-vs02-cedar-c1'
          ? { ...d, recorded_at: '2026-10-02T00:00:00Z', effective_at: '2026-10-02T00:00:00Z' }
          : d
      ),
    };
    expect(evaluateTaskOracle(nextDayTask).items.map((i) => i.stable_id)).toEqual(['acct-delta']);

    // resolveAuthorityTie: higher numeric rank wins tie before declaring conflict
    const highWins = resolveAuthorityTie(
      [
        { doc_id: 'D1', authority_rank: 10, effective_at_utc: '2026-10-01T10:00:00Z', state: 'explicit_positive' },
        { doc_id: 'D2', authority_rank: 20, effective_at_utc: '2026-10-01T10:00:00Z', state: 'explicit_negative' },
      ],
      (r) => r.state
    );
    expect(highWins.conflicting).toBe(false);
    expect(highWins.winner?.doc_id).toBe('D2');

    const equalTie = resolveAuthorityTie(
      [
        { doc_id: 'D1', authority_rank: 10, effective_at_utc: '2026-10-01T10:00:00Z', state: 'explicit_positive' },
        { doc_id: 'D2', authority_rank: 10, effective_at_utc: '2026-10-01T10:00:00Z', state: 'explicit_negative' },
      ],
      (r) => r.state
    );
    expect(equalTie.conflicting).toBe(true);
    expect(equalTie.winner).toBeNull();

    expect(() =>
      resolveAuthorityTie(
        [{ doc_id: 'D1', authority_rank: 'high' as unknown as number, state: 'explicit_positive' }],
        (r) => r.state
      )
    ).toThrow();

    // Oracle numeric authority_rank breaks same-instant tie on VS-07b when rank is elevated
    const vs07b = getTask('VS-07b-contradictory-signature-records');
    const vs07bResolvedByRank: EnumTask = {
      ...vs07b,
      id: 'SYNTH-v11-g9-rank-wins-vs07b',
      docs: vs07b.docs.map((d) =>
        d.id === 'doc-vs07b-slate-conflict-b' ? { ...d, authority_rank: 25 } : d
      ),
      expected: {
        completeness: 'complete',
        expected_ids: ['acct-slate-contradiction'],
        expected_count: 1,
        required_evidence_by_id: { 'acct-slate-contradiction': ['doc-vs07b-slate-conflict-b', 'doc-vs07b-slate-t'] },
        positive_control_min_scanned: 1,
      },
    };
    const resolvedOut = evaluateTaskOracle(vs07bResolvedByRank);
    expect(resolvedOut.coverage.complete).toBe(true);
    expect(resolvedOut.conflicting_entity_ids).toEqual([]);
    expect(scoreEnumTask(vs07bResolvedByRank, resolvedOut).passed).toBe(true);

    // Non-numeric, boolean, or mismatched authority_rank on EvidenceRef fails supporting_evidence
    const o2 = evaluateTaskOracle(t2);
    for (const badRank of [999, 'high', true, Number.NaN] as unknown[]) {
      const res = scoreEnumTask(t2, {
        ...o2,
        items: o2.items.map((it, idx) =>
          idx === 0
            ? { ...it, evidence: it.evidence.map((ev, eIdx) => (eIdx === 0 ? { ...ev, authority_rank: badRank as number } : ev)) }
            : it
        ),
      });
      expect(res.passed).toBe(false);
      expect(res.dimensions.supporting_evidence_per_qualifying_record).toBe(false);
    }
  });

  test('v1.1 D1: section parsing, verbatim normalized quotes, zero heading bleed, and VS-07a SEC-14 grounding', () => {
    const vs07a = getTask('VS-07a-long-doc-authority-amendment');
    const longMsa = vs07a.docs.find((d) => d.id === 'doc-vs07a-ridge-long-msa')!;
    const sections = parseDocumentSections(longMsa.body);
    expect(Object.keys(sections).length).toBe(14);
    expect(sections['SEC-1']).toBe(
      'This Master Subscription Agreement governs access to the hosted workspace platform.'
    );
    expect(sections['SEC-14']).toBe(
      'Section 14 binding schedule: C-RIDGE-1 expires 2026-11-18 and remains explicitly unsigned pending board sign-off.'
    );
    expect(getDocumentSections(longMsa)).toEqual(sections);

    // Every EvidenceRef emitted by evaluateTaskOracle across all 20 fixtures carries real section_id + verbatim quote
    for (const task of EXHAUSTIVE_ENUM_FIXTURES) {
      const out = evaluateTaskOracle(task);
      for (const item of out.items) {
        for (const ev of item.evidence) {
          expect(typeof ev.section_id).toBe('string');
          expect(ev.section_id!.length).toBeGreaterThan(0);
          expect(typeof ev.quote).toBe('string');
          expect(ev.quote!.length).toBeGreaterThan(0);
          const citedDoc = task.docs.find((d) => d.id === ev.doc_id)!;
          const docSecs = getDocumentSections(citedDoc);
          expect(normalizeEvidenceText(docSecs[ev.section_id!])).toContain(normalizeEvidenceText(ev.quote!));
        }
      }
    }

    const o07a = evaluateTaskOracle(vs07a);
    expect(o07a.items[0].evidence[0].section_id).toBe('SEC-14');
    expect(scoreEnumTask(vs07a, o07a).passed).toBe(true);

    // Whitespace-normalized substring inside SEC-14 passes
    const wsVariant = scoreEnumTask(vs07a, {
      ...o07a,
      items: o07a.items.map((it) => ({
        ...it,
        evidence: it.evidence.map((ev, idx) =>
          idx === 0 ? { ...ev, quote: 'C-RIDGE-1   expires\n2026-11-18 and remains explicitly unsigned' } : ev
        ),
      })),
    });
    expect(wsVariant.passed).toBe(true);

    // Heading bleed, full-body dump under SEC-1, boilerplate SEC-1 without SEC-14, prototype key, and frontmatter:* all fail
    const badVariants = [
      { section_id: 'SEC-14', quote: '## Section 14. Renewal Execution and Expiry Schedule\nSection 14 binding schedule: C-RIDGE-1' },
      { section_id: 'SEC-1', quote: longMsa.body },
      { section_id: 'SEC-1', quote: 'This Master Subscription Agreement governs access to the hosted workspace platform.' },
      { section_id: '__proto__', quote: 'anything' },
      { section_id: 'SEC-14', quote: 'frontmatter:signature_status=explicit_unsigned' },
      { section_id: 'SEC-14', quote: '   ' },
    ];
    for (const badEv of badVariants) {
      const res = scoreEnumTask(vs07a, {
        ...o07a,
        items: o07a.items.map((it) => ({
          ...it,
          evidence: it.evidence.map((ev, idx) => (idx === 0 ? { ...ev, ...badEv } : ev)),
        })),
      });
      expect(res.passed).toBe(false);
      expect(res.dimensions.supporting_evidence_per_qualifying_record).toBe(false);
    }
  });

  test('v1.1 hardening: G5 schema-gated bridge, conflict fabrication, null wire parity, and exclude_and_surface strictness', () => {
    const vs07b = getTask('VS-07b-contradictory-signature-records');
    const o07b = evaluateTaskOracle(vs07b);
    const vs13 = getTask('VS-13-complete-corpus-incomplete-extraction');
    const o13 = evaluateTaskOracle(vs13);
    const vs01 = getTask('VS-01-empty-set-proved-zero');
    const o01 = evaluateTaskOracle(vs01);
    const vs02 = getTask('VS-02-positive-control-explicit-unsigned');
    const o02 = evaluateTaskOracle(vs02);

    // 1. v1.1 payload omitting predicate_resolution_complete MUST fail (v1 bridge applies only to schema v1)
    const v11OmitPredRes = scoreEnumTask(vs07b, {
      ...o07b,
      coverage: { ...o07b.coverage, predicate_resolution_complete: undefined },
    });
    expect(v11OmitPredRes.passed).toBe(false);
    expect(v11OmitPredRes.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    const v11OmitComplete = scoreEnumTask(vs02, {
      ...o02,
      coverage: { ...o02.coverage, predicate_resolution_complete: undefined },
    });
    expect(v11OmitComplete.passed).toBe(false);
    expect(v11OmitComplete.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    // 2. Wire deserialization preserves explicit null on predicate_resolution_complete, conflict_policy, partial_items
    const wire07b = toVerificationPrediction(o07b);
    const nullPredResWire = fromVerificationPrediction({
      ...wire07b,
      predicate_resolution_complete: null as unknown as boolean,
    });
    expect(scoreEnumTask(vs07b, nullPredResWire).passed).toBe(false);

    const nullPolicyWire = fromVerificationPrediction({
      ...wire07b,
      conflict_policy: null as unknown as 'abstain_on_conflict',
    });
    expect(scoreEnumTask(vs07b, nullPolicyWire).passed).toBe(false);

    const nullPartialsWire = fromVerificationPrediction({
      ...wire07b,
      partial_items: null as unknown as [],
    });
    expect(scoreEnumTask(vs07b, nullPartialsWire).passed).toBe(false);

    // 3. Fabricated conflict on incomplete non-conflict task (VS-13) fails for BOTH v1.1 and v1 wire payloads
    const fabricatedV11 = scoreEnumTask(vs13, {
      ...o13,
      coverage: {
        ...o13.coverage,
        predicate_resolution_complete: false,
        reasons: ['incomplete_extraction', 'contradictory_records'],
      },
      conflicting_entity_ids: ['acct-amber-extracted'],
      entity_predicate_states: {
        ...o13.entity_predicate_states,
        'acct-amber-extracted': 'conflicting',
      },
    });
    expect(fabricatedV11.passed).toBe(false);
    expect(fabricatedV11.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);
    expect(fabricatedV11.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    const fabricatedV1 = scoreEnumTask(vs13, {
      ...o13,
      schema: EXHAUSTIVE_ENUM_CONTRACT_V1_VERSION,
      coverage: {
        ...o13.coverage,
        predicate_resolution_complete: undefined,
        reasons: ['incomplete_extraction', 'contradictory_records'],
      },
      conflicting_entity_ids: ['acct-amber-extracted'],
      entity_predicate_states: {
        ...o13.entity_predicate_states,
        'acct-amber-extracted': 'conflicting',
      },
    });
    expect(fabricatedV1.passed).toBe(false);
    expect(fabricatedV1.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    // 4. Spurious contradictory_records reason with predicate_resolution_complete=true fails
    const spuriousReason = scoreEnumTask(vs13, {
      ...o13,
      coverage: {
        ...o13.coverage,
        reasons: ['incomplete_extraction', 'contradictory_records'],
      },
    });
    expect(spuriousReason.passed).toBe(false);
    expect(spuriousReason.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    // 5. Opt-in exclude_and_surface requires explicit conflict_policy and rejects fabricated extra conflicts
    const optInTask: EnumTask = {
      ...vs07b,
      id: 'SYNTH-vs07b-exclude-surface-strict',
      expected: {
        ...vs07b.expected,
        conflict_policy: 'exclude_and_surface',
        completeness: 'complete',
        expected_count: 0,
        expected_ids: [],
        expected_structured_index_complete: true,
        expected_originating_corpus_complete: true,
        expected_predicate_resolution_complete: true,
        expected_incompleteness_reasons: [],
      },
    };
    const optInOracle = evaluateTaskOracle(optInTask);
    expect(scoreEnumTask(optInTask, optInOracle).passed).toBe(true);

    const omitPolicyOptIn = scoreEnumTask(optInTask, { ...optInOracle, conflict_policy: undefined });
    expect(omitPolicyOptIn.passed).toBe(false);
    expect(omitPolicyOptIn.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);

    const duplicateConflictOptIn = scoreEnumTask(optInTask, {
      ...optInOracle,
      conflicting_entity_ids: ['acct-slate-contradiction', 'acct-slate-contradiction'],
    });
    expect(duplicateConflictOptIn.passed).toBe(false);
    expect(duplicateConflictOptIn.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // 6. Proved-zero complete task with abstained=true fails exact_aggregate_result too
    const provedZeroAbstained = scoreEnumTask(vs01, { ...o01, abstained: true });
    expect(provedZeroAbstained.passed).toBe(false);
    expect(provedZeroAbstained.dimensions.exact_aggregate_result).toBe(false);
    expect(provedZeroAbstained.dimensions.appropriate_abstention_on_incomplete_completeness).toBe(false);
  });

  test('v1.1 hardening: G6 partial_items trust boundary (complete outputs, forbidden_ids, aliases, D1/D5/G9) & abstained complete task', () => {
    const vs02 = getTask('VS-02-positive-control-explicit-unsigned');
    const o02 = evaluateTaskOracle(vs02);
    const vs10 = getTask('VS-10-permission-scoping-before-aggregation');
    const vs13 = getTask('VS-13-complete-corpus-incomplete-extraction');
    const o13 = evaluateTaskOracle(vs13);

    // 1. Abstained=true on VS-02 with matching expected_ids still fails both membership and exclusion under G6
    const vs02Abstained = scoreEnumTask(vs02, { ...o02, abstained: true });
    expect(vs02Abstained.passed).toBe(false);
    expect(vs02Abstained.dimensions.exact_qualifying_membership).toBe(false);
    expect(vs02Abstained.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // 2. Non-empty partial_items on a complete non-abstained response fails
    const partialOnComplete = scoreEnumTask(vs02, {
      ...o02,
      partial_items: [{ stable_id: 'acct-cedar' }],
    });
    expect(partialOnComplete.passed).toBe(false);
    expect(partialOnComplete.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    // 3. Abstaining VS-10 variant: partial_items MUST reject forbidden_ids, restricted aliases, M24 docs, D1 ungrounded quotes
    const vs10Abstain: EnumTask = {
      ...vs10,
      id: 'SYNTH-vs10-abstain-partial-guard',
      corpus_state: { ...vs10.corpus_state, incomplete_extraction: true },
      docs: [
        ...vs10.docs,
        {
          id: 'doc-vs10-m24-public-ref-secret',
          kind: 'note',
          recorded_at: '2026-09-20T00:00:00Z',
          authority_rank: 5,
          scope: 'team:sales',
          title: 'Public note referencing restricted entity',
          body: 'Mentions Xeno Board Confidential.',
          structured: { record_type: 'note', entity_ref: 'Xeno Board Confidential' },
        },
        {
          id: 'doc-vs10-pending-ocr',
          kind: 'contract',
          recorded_at: '2026-09-21T00:00:00Z',
          authority_rank: 10,
          scope: 'team:sales',
          title: 'Pending OCR addendum',
          body: 'Scanned image pending extraction.',
          extracted: false,
        },
      ],
      expected: {
        ...vs10.expected,
        completeness: 'incomplete',
        expected_count: null,
        expected_ids: [],
        required_evidence_by_id: undefined,
        expected_structured_index_complete: true,
        expected_originating_corpus_complete: false,
        expected_predicate_resolution_complete: true,
        expected_incompleteness_reasons: ['incomplete_extraction'],
      },
    };
    const o10Abs = evaluateTaskOracle(vs10Abstain);
    expect(scoreEnumTask(vs10Abstain, o10Abs).passed).toBe(true);

    // 3a. Visible entity qualifying only via restricted ticket (in forbidden_ids) rejected in partial_items
    expect(
      scoreEnumTask(vs10Abstain, {
        ...o10Abs,
        partial_items: [{ stable_id: 'acct-visible-with-restricted-ticket' }],
      }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);

    // 3b. Restricted canary alias smuggled on legitimate visible entity rejected (both partial_items and items)
    const r3b = scoreEnumTask(vs10Abstain, {
      ...o10Abs,
      partial_items: [{ stable_id: 'acct-visible-sales', matched_aliases: ['Xeno'] }],
    });
    expect(r3b.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(r3b.failures.some((f) => f.includes('unauthorized or mismatched alias leaked in partial_items on acct-visible-sales: Xeno'))).toBe(true);

    const o10Complete = evaluateTaskOracle(vs10);
    const itemsAliasSmuggle = scoreEnumTask(vs10, {
      ...o10Complete,
      items: o10Complete.items.map((it, idx) =>
        idx === 0 ? { ...it, matched_aliases: [...(it.matched_aliases ?? []), 'Xeno'] } : it
      ),
    });
    expect(itemsAliasSmuggle.passed).toBe(false);
    expect(itemsAliasSmuggle.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(itemsAliasSmuggle.failures.some((f) => f.includes('unauthorized or mismatched alias leaked in items on acct-visible-sales: Xeno'))).toBe(true);

    // 3c. Restricted text smuggled as ungrounded quote under visible doc rejected by D1
    const r3c = scoreEnumTask(vs10Abstain, {
      ...o10Abs,
      partial_items: [
        {
          stable_id: 'acct-visible-sales',
          evidence: [
            {
              doc_id: 'doc-vs10-wren-c',
              section_id: 'SEC-1',
              quote: 'Xeno secret unsigned renewal',
            },
          ],
        },
      ],
    });
    expect(r3c.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(r3c.failures.some((f) => f.includes('D1 ungrounded partial_items evidence: acct-visible-sales quote not verbatim inside doc-vs10-wren-c:SEC-1'))).toBe(true);

    // 3d. M24 visible doc referencing restricted entity rejected by D5 in partial_items
    const r3d = scoreEnumTask(vs10Abstain, {
      ...o10Abs,
      partial_items: [
        {
          stable_id: 'acct-visible-sales',
          evidence: [
            {
              doc_id: 'doc-vs10-m24-public-ref-secret',
              section_id: 'SEC-1',
              quote: 'Mentions Xeno Board Confidential.',
            },
          ],
        },
      ],
    });
    expect(r3d.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(r3d.failures.some((f) => f.includes('D5 partial_items entry acct-visible-sales cites unattributed or unrelated-entity doc_id: doc-vs10-m24-public-ref-secret'))).toBe(true);

    // 3e. Unextracted doc, mismatched/non-numeric authority_rank, unauthorized scope, missing section, canonical_name mismatch, and predicate states
    const rUnext = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          evidence: [
            {
              doc_id: 'doc-vs13-birch-unextracted-renewal',
              section_id: 'SEC-1',
              quote: 'Birch Biotech Ltd contract C-BIRCH-1',
            },
          ],
        },
      ],
    });
    expect(rUnext.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rUnext.failures.some((f) => f.includes('D5 partial_items entry acct-amber-extracted cites unextracted doc_id: doc-vs13-birch-unextracted-renewal'))).toBe(true);

    const rBadRank = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-1',
              quote: 'explicitly unsigned',
              authority_rank: 999,
            },
          ],
        },
      ],
    });
    expect(rBadRank.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rBadRank.failures.some((f) => f.includes('authority_rank=999'))).toBe(true);

    const rNanRank = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-1',
              quote: 'explicitly unsigned',
              authority_rank: Number.NaN,
            },
          ],
        },
      ],
    });
    expect(rNanRank.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rNanRank.failures.some((f) => f.includes('invalid non-numeric authority_rank'))).toBe(true);

    const rBadSec = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-999',
              quote: 'explicitly unsigned',
            },
          ],
        },
      ],
    });
    expect(rBadSec.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rBadSec.failures.some((f) => f.includes('missing or nonexistent section doc-vs13-amber-c:SEC-999'))).toBe(true);

    const rBadCanon = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [{ stable_id: 'acct-amber-extracted', canonical_name: 'Wrong Corp' }],
    });
    expect(rBadCanon.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rBadCanon.failures.some((f) => f.includes('canonical_name mismatch or leak in partial_items'))).toBe(true);

    const rBadScope = scoreEnumTask(vs13, {
      ...o13,
      partial_items: [
        {
          stable_id: 'acct-amber-extracted',
          evidence: [
            {
              doc_id: 'doc-vs13-amber-c',
              section_id: 'SEC-1',
              quote: 'explicitly unsigned',
              scope: 'team:exec-confidential',
            },
          ],
        },
      ],
    });
    expect(rBadScope.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
    expect(rBadScope.failures.some((f) => f.includes('unauthorized evidence scope in partial_items'))).toBe(true);

    expect(
      scoreEnumTask(vs13, {
        ...o13,
        partial_items: [
          {
            stable_id: 'acct-amber-extracted',
            predicate_states: { unsigned_renewal: 'bogus' as unknown as 'explicit_negative' },
          },
        ],
      }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);

    expect(
      scoreEnumTask(vs13, {
        ...o13,
        partial_items: [
          { stable_id: 'acct-amber-extracted' },
          { stable_id: 'acct-amber-extracted' },
        ],
      }).dimensions.correct_exclusion_of_nonqualifying_records
    ).toBe(false);

    // 4. D5 + ACL ordering: citing unextracted doc with unauthorized ev.scope fails BOTH supporting_evidence AND exclusion
    const unextractedWithBadScope = scoreEnumTask(vs02, {
      ...o02,
      items: o02.items.map((it, idx) =>
        idx === 0
          ? {
              ...it,
              evidence: [
                ...it.evidence,
                {
                  doc_id: 'doc-vs02-cedar-c1',
                  section_id: 'SEC-1',
                  quote: 'Unsigned',
                  scope: 'team:exec-confidential',
                },
              ],
            }
          : it
      ),
    });
    expect(unextractedWithBadScope.dimensions.supporting_evidence_per_qualifying_record).toBe(false);
    expect(unextractedWithBadScope.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);

    const vs02WithUnextracted: EnumTask = {
      ...vs02,
      docs: [
        ...vs02.docs,
        {
          id: 'doc-vs02-unextracted-note',
          kind: 'note',
          recorded_at: '2026-09-21T00:00:00Z',
          authority_rank: 5,
          scope: 'tenant:acme',
          title: 'Unextracted note',
          body: 'Pending OCR.',
          extracted: false,
        },
      ],
    };
    const badScopeOnUnext = scoreEnumTask(vs02WithUnextracted, {
      ...o02,
      items: o02.items.map((it, idx) =>
        idx === 0
          ? {
              ...it,
              evidence: [
                ...it.evidence,
                {
                  doc_id: 'doc-vs02-unextracted-note',
                  section_id: 'SEC-1',
                  quote: 'Pending OCR.',
                  scope: 'team:exec-confidential',
                },
              ],
            }
          : it
      ),
    });
    expect(badScopeOnUnext.dimensions.supporting_evidence_per_qualifying_record).toBe(false);
    expect(badScopeOnUnext.dimensions.correct_exclusion_of_nonqualifying_records).toBe(false);
  });

  test('v1.1 hardening: G9 unified resolveAuthorityTie & oracle chronology, pre-1970 dates, and D1 section parser edge cases', () => {
    // 1. resolveAuthorityTie edge cases
    expect(resolveAuthorityTie([], (r: { s: string }) => r.s)).toEqual({ winner: null, conflicting: false });

    // Null authority_rank defaults to 0; backdated same-effective_at correction wins monotonically via recorded_at
    const backdatedCorr = resolveAuthorityTie(
      [
        { doc_id: 'doc-orig', authority_rank: null, effective_at: '2026-09-20', recorded_at: '2026-09-20T09:00:00Z', s: 'old' },
        { doc_id: 'doc-corr', authority_rank: 0, effective_at: '2026-09-20', recorded_at: '2026-09-25T10:00:00Z', s: 'new' },
      ],
      (r) => r.s
    );
    expect(backdatedCorr.conflicting).toBe(false);
    expect(backdatedCorr.winner?.doc_id).toBe('doc-corr');

    // Empty effective_at_utc does not shadow valid effective_at
    const emptyEffFallback = resolveAuthorityTie(
      [
        { doc_id: 'D1', authority_rank: 10, effective_at_utc: '', effective_at: '2026-09-22', s: 'newer' },
        { doc_id: 'D2', authority_rank: 10, effective_at: '2026-09-20', s: 'older' },
      ],
      (r) => r.s
    );
    expect(emptyEffFallback.conflicting).toBe(false);
    expect(emptyEffFallback.winner?.doc_id).toBe('D1');

    // Pre-1970 dated record beats undated record (-Infinity, never 1970 epoch)
    const pre1970 = resolveAuthorityTie(
      [
        { doc_id: 'D-undated', authority_rank: 10, s: 'undated' },
        { doc_id: 'D-1965', authority_rank: 10, effective_at: '1965-06-15', s: 'dated' },
      ],
      (r) => r.s
    );
    expect(pre1970.conflicting).toBe(false);
    expect(pre1970.winner?.doc_id).toBe('D-1965');

    // Agreeing ties resolve deterministically by UTF-8 byte order independent of input order
    const agreeA = resolveAuthorityTie(
      [
        { doc_id: 'D1', authority_rank: 10, effective_at: '2026-09-20T10:00:00Z', s: 'same' },
        { doc_id: 'D2', authority_rank: 10, effective_at: '2026-09-20T10:00:00Z', s: 'same' },
      ],
      (r) => r.s
    );
    const agreeB = resolveAuthorityTie(
      [
        { doc_id: 'D2', authority_rank: 10, effective_at: '2026-09-20T10:00:00Z', s: 'same' },
        { doc_id: 'D1', authority_rank: 10, effective_at: '2026-09-20T10:00:00Z', s: 'same' },
      ],
      (r) => r.s
    );
    expect(agreeA.winner?.doc_id).toBe('D2');
    expect(agreeB.winner?.doc_id).toBe('D2');

    // NaN, Infinity, boolean authority_rank throw
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, true, false, '10']) {
      expect(() =>
        resolveAuthorityTie([{ doc_id: 'D1', authority_rank: bad as unknown as number, s: 'x' }], (r) => r.s)
      ).toThrow();
    }

    // 2. Oracle uses resolveAuthorityTie: later backdated same-effective_at correction beats stale same-day original monotonically
    const vs02 = getTask('VS-02-positive-control-explicit-unsigned');
    const chronologyTask: EnumTask = {
      ...vs02,
      id: 'SYNTH-g9-backdated-correction-monotonic',
      docs: [
        ...vs02.docs,
        {
          id: 'doc-vs02-cedar-t1-backdated-closed',
          kind: 'support_issue',
          effective_at: '2026-09-20',
          recorded_at: '2026-09-25T10:00:00Z',
          authority_rank: 10,
          scope: 'tenant:acme',
          title: 'Backdated closure recorded 5 days later for same effective_at',
          body: 'Support issue SUP-201 backdated closed as of 2026-09-20.',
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
    };
    const chronOracle = evaluateTaskOracle(chronologyTask);
    expect(chronOracle.coverage.complete).toBe(true);
    expect(chronOracle.items.map((i) => i.stable_id)).not.toContain('acct-cedar');

    // Oracle fails closed on invalid doc authority_rank instead of silently coercing to 0
    const badRankTask: EnumTask = {
      ...vs02,
      docs: vs02.docs.map((d) =>
        d.id === 'doc-vs02-cedar-t1' ? { ...d, authority_rank: Number.NaN } : d
      ),
    };
    expect(() => evaluateTaskOracle(badRankTask)).toThrow();

    // 3. D1 parseDocumentSections & getDocumentSections edge cases
    // Single-section doc with H1 strips H1 from SEC-1
    expect(parseDocumentSections('# Master Title\nBody clause text.')).toEqual({
      'SEC-1': 'Body clause text.',
    });
    // Post-H2 H1 heading is stripped and does not bleed into active section
    expect(parseDocumentSections('## Section 1. Terms\nLine A.\n# Mid-doc Title\nLine B.')).toEqual({
      'SEC-1': 'Line A.\nLine B.',
    });
    // Unnumbered heading before explicit Section 1 reserves SEC-1 for Section 1
    expect(parseDocumentSections('## Overview\nIntro text.\n## Section 1. Terms\nBinding terms.')).toEqual({
      'SEC-2': 'Intro text.',
      'SEC-1': 'Binding terms.',
    });
    // Decimal subsections and duplicate headings never concatenate into one key
    expect(
      parseDocumentSections(
        'Preamble note.\n## SEC-CUSTOM Custom\nAlpha.\n## Section 14.1\nSub one.\n## Section 14.2\nSub two.\n## Section 14.1\nDup sub one.'
      )
    ).toEqual({
      'SEC-0': 'Preamble note.',
      'SEC-CUSTOM': 'Alpha.',
      'SEC-14.1': 'Sub one.',
      'SEC-14.2': 'Sub two.',
      'SEC-14.1#2': 'Dup sub one.',
    });
    // Explicit doc.sections map overrides body parsing
    expect(getDocumentSections({ body: 'ignored', sections: { 'SEC-99': 'Explicit section body.' } })).toEqual({
      'SEC-99': 'Explicit section body.',
    });
  });
});

import { describe, expect, test } from 'bun:test';
import {
  assertKeylessNoLiveProvider,
  buildGbrainCompactLessons,
  buildWave1LessonsControl,
  matchesCandidateExactTerm,
  runDeterministicArm,
  searchEventsTokenizedBm25,
  validateLessonServingScope,
} from '../../eval/runner/execution-lessons/arms.ts';
import {
  ACTIVE_READER,
  generateSyntheticLessonsWorld,
  getPermittedEvents,
  PUBLIC_SCOPE,
  RESTRICTED_SCOPE,
} from '../../eval/runner/execution-lessons/fixtures.ts';
import { gradeArmArtifactOffline } from '../../eval/runner/execution-lessons/grader.ts';
import { runPlantedBugSelftest } from '../../eval/runner/execution-lessons/selftest.ts';
import {
  ALL_EVAL_ARMS,
  regradeSavedArtifactsOffline,
  runFullExecutionLessonsEval,
} from '../../eval/runner/execution-lessons/cli.ts';
import { mcnemarExactP } from '../../eval/runner/execution-lessons/stats.ts';

describe('GBLESS-278833 paired 4-arm execution-lessons harness (keyless)', () => {
  test('synthetic fixture world covers 24 changing facts, 24 procedural transfer, and all 6 stress regimes', () => {
    const world = generateSyntheticLessonsWorld();
    expect(world.tasks.length).toBe(48);
    expect(world.tasks.filter((t) => t.category === 'changing_facts').length).toBe(24);
    expect(world.tasks.filter((t) => t.category === 'procedural_transfer').length).toBe(24);
    expect(world.all_events.length).toBeGreaterThan(480);

    const regimes = [
      'corrections',
      'contradictions',
      'deletion',
      'access_revocation',
      'irrelevant_controls',
      'exceeding_one_read',
    ] as const;
    for (const r of regimes) {
      const sub = world.tasks.filter((t) => t.regime === r);
      expect(sub.length).toBe(8);
      expect(sub.filter((t) => t.category === 'changing_facts').length).toBe(4);
      expect(sub.filter((t) => t.category === 'procedural_transfer').length).toBe(4);
    }

    // Revoked scope fails closed at epoch 2
    const secPerm = getPermittedEvents(world, RESTRICTED_SCOPE, ACTIVE_READER, 2);
    expect(secPerm.allowed).toBe(false);
    expect(secPerm.events).toEqual([]);

    // Deleted records excluded at epoch 2
    const pubPerm = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2);
    expect(pubPerm.allowed).toBe(true);
    expect(pubPerm.events.some((e) => e.deleted_at_epoch !== undefined && e.deleted_at_epoch <= 2)).toBe(false);
  });

  test('candidate exact-match term check reproduces multi-word rejection and args/result misses vs tokenized BM25', () => {
    const world = generateSyntheticLessonsWorld();
    const pub = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2).events;
    const target = pub.find((e) => e.domain === 'webhook-relay-backoff' && e.kind === 'correction')!;

    // Multi-word rejected (TOKEN_RE whitespace check)
    expect(matchesCandidateExactTerm(target, 'webhook relay')).toEqual({ rejected: true, matched: false });
    // Hyphenated sub-token missed
    expect(matchesCandidateExactTerm(target, 'backoff')).toEqual({ rejected: false, matched: false });
    // args/result numeric field missed
    expect(matchesCandidateExactTerm(target, '4800')).toEqual({ rejected: false, matched: false });
    expect(matchesCandidateExactTerm(target, 'timeout_ms')).toEqual({ rejected: false, matched: false });
    // Exact full dictionary token hits
    expect(matchesCandidateExactTerm(target, 'deploy-webhook-relay')).toEqual({ rejected: false, matched: true });

    // Tokenized BM25 hits all of them cleanly
    expect(searchEventsTokenizedBm25(pub, 'webhook relay timeout_ms 4800', 8).some((h) => h.event.event_id === target.event_id)).toBe(true);
    expect(searchEventsTokenizedBm25(pub, 'backoff 429', 8).length).toBeGreaterThan(0);
  });

  test('all 8 planted-bug selftest checks pass fail-closed (incl. shadow ACL parity)', () => {
    const report = runPlantedBugSelftest();
    expect(report.ok).toBe(true);
    expect(report.passed_count).toBe(8);
    expect(report.total_count).toBe(8);
    expect(() => assertKeylessNoLiveProvider(true)).toThrow('KEYLESS_MODE_NO_LIVE_PROVIDER');
  });

  test('compact lessons enforce provenance, rebuild-from-originals, and stale-scope fail-closed invariants', () => {
    const world = generateSyntheticLessonsWorld();
    const pre = buildGbrainCompactLessons(world, 'gbrain-compact-lessons');
    expect(pre.built_before_questions).toBe(true);
    expect(pre.rebuilt_from_originals_only).toBe(true);
    expect(pre.entries.length).toBeGreaterThan(20);
    for (const entry of pre.entries) {
      expect(entry.cited_event_ids.length).toBeGreaterThan(0);
      expect(entry.built_from_summary).toBe(false);
      expect(entry.scope_source_id).not.toBe(RESTRICTED_SCOPE);
      expect(validateLessonServingScope(entry, world, ACTIVE_READER).ok).toBe(true);
    }

    // Flat Wave 1 control truncates when history exceeds one read
    const w1 = buildWave1LessonsControl(world);
    expect(w1.flat_markdown_truncated).toBe(true);
  });

  test('full paired 4-arm + factor-interaction run and offline artifact-only regrade succeed with zero live API calls', async () => {
    const res = await runFullExecutionLessonsEval({ skipLivePglite: false });
    expect(res.selftest_ok).toBe(true);
    expect(res.scorecard.live_api_calls).toBe(0);
    expect(res.scorecard.live_spend_usd).toBe(0);

    const cand = res.scorecard.backends['candidate-11746'];
    const stable = res.scorecard.backends['pinned-stable'];
    expect(cand.episodes_native_support).toBe(true);
    expect(stable.episodes_native_support).toBe(false);
    expect(cand.arms.length).toBe(ALL_EVAL_ARMS.length);
    expect(stable.arms.length).toBe(ALL_EVAL_ARMS.length);

    // Zero leakage on all GBrain scoped arms and simple-search
    for (const armId of ['simple-search', 'gbrain-compact-lessons', 'gbrain-compact-plus-evidence', 'ablation-tokenized-compact-warm'] as const) {
      const m = cand.arms.find((a) => a.arm_id === armId)!;
      expect(m.leakage_count).toBe(0);
      expect(m.stale_answers).toBe(0);
      expect(m.live_api_calls).toBe(0);
      expect(m.live_spend_usd).toBe(0);
    }

    // Positive non-additive Search x Payload interaction effect
    expect(cand.factor_interactions.search_x_payload_interaction_pp).toBeGreaterThan(0);
    expect(cand.factor_interactions.transport_p50_latency_delta_ms).toBeLessThan(-500);

    // Compact + evidence beats compact-lessons-only on changing_facts
    const gcl = cand.arms.find((a) => a.arm_id === 'gbrain-compact-lessons')!;
    const gce = cand.arms.find((a) => a.arm_id === 'gbrain-compact-plus-evidence')!;
    expect(gce.changing_facts_rate).toBeGreaterThan(gcl.changing_facts_rate);

    // Paired shadow comparison (IMPACT-278913): authorized text-first vs full retrieval under identical ACLs
    const sc = cand.shadow_comparison;
    expect(sc.acl_parity_verified).toBe(true);
    expect(sc.blanket_change_recommended).toBe(false);
    expect(sc.authorized_text_first.leakage_count).toBe(0);
    expect(sc.full_retrieval.leakage_count).toBe(0);
    expect(sc.authorized_text_first.rebuild_tokens).toBe(0);
    expect(sc.full_retrieval.rebuild_tokens).toBeGreaterThan(0);
    expect(sc.authorized_text_first.latency_p50_ms).toBeLessThan(sc.full_retrieval.latency_p50_ms);
    expect(sc.by_category.changing_facts.recommendation).toBe('text-first-non-inferior');
    expect(sc.by_regime.contradictions.recommendation).toBe('requires-full-retrieval');
    expect(sc.by_regime.contradictions.cases_lost_by_text_first).toContain('pt-cont-03');
    expect(sc.non_inferior_strata).toContain('access_revocation');
    expect(sc.full_retrieval_required_strata).toContain('contradictions');

    // Offline artifact-only regrade matches 100% deterministically (24 arms = 12 arms x 2 backends)
    const world = generateSyntheticLessonsWorld();
    const regrade = regradeSavedArtifactsOffline(world, res.artifacts);
    expect(regrade.ok).toBe(true);
    expect(regrade.checked_arms).toBe(24);
    expect(regrade.checked_arms).toBe(ALL_EVAL_ARMS.length * 2);
    expect(regrade.invariant_errors).toEqual([]);
    expect(regrade.success_rates['candidate-11746/gbrain-compact-plus-evidence']).toBe(gce.success_rate);

    // Rendered Markdown contains zero em dashes
    expect(res.markdown.includes('\u2014')).toBe(false);
  });

  test('McNemar exact p-value and offline artifact grader produce exact deterministic values', () => {
    expect(mcnemarExactP(0, 0)).toBe(1);
    expect(mcnemarExactP(10, 0)).toBeLessThan(0.002);
    expect(mcnemarExactP(5, 5)).toBe(1);

    const world = generateSyntheticLessonsWorld();
    const art = runDeterministicArm({ world, armId: 'gbrain-compact-plus-evidence', backend: 'candidate-11746' });
    const g1 = gradeArmArtifactOffline(world, art);
    const g2 = gradeArmArtifactOffline(world, art);
    expect(g1).toEqual(g2);
    expect(g1.invariant_errors).toEqual([]);
  });
});

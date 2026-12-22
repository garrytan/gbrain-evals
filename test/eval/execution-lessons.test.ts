import { describe, expect, test } from 'bun:test';
import {
  assertKeylessNoLiveProvider,
  buildGbrainCompactLessons,
  buildWave1LessonsControl,
  estimateTokens,
  expandAuthorizedCitationGraph,
  matchesCandidateExactTerm,
  resolveDomainFromOriginals,
  runDeterministicArm,
  searchEventsTokenizedBm25,
  validateLessonServingScope,
  verifyOptionalCandidateCheckout,
  withKeylessFetchGuard,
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
  parseCliArgs,
  regradeSavedArtifactsOffline,
  runFullExecutionLessonsEval,
} from '../../eval/runner/execution-lessons/cli.ts';
import { mcnemarExactP } from '../../eval/runner/execution-lessons/stats.ts';
import { warnOnDashes } from '../support/wording.ts';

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

    const secPerm = getPermittedEvents(world, RESTRICTED_SCOPE, ACTIVE_READER, 2);
    expect(secPerm.allowed).toBe(false);
    expect(secPerm.events).toEqual([]);

    const pubPerm = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2);
    expect(pubPerm.allowed).toBe(true);
    expect(pubPerm.events.some((e) => e.deleted_at_epoch !== undefined && e.deleted_at_epoch <= 2)).toBe(false);
  });

  test('candidate exact-match term check reproduces multi-word rejection and args/result misses vs tokenized BM25', () => {
    const world = generateSyntheticLessonsWorld();
    const pub = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2).events;
    const target = pub.find((e) => e.domain === 'webhook-relay-backoff' && e.kind === 'correction')!;

    expect(matchesCandidateExactTerm(target, 'webhook relay')).toEqual({ rejected: true, matched: false });
    expect(matchesCandidateExactTerm(target, 'backoff')).toEqual({ rejected: false, matched: false });
    expect(matchesCandidateExactTerm(target, '4800')).toEqual({ rejected: false, matched: false });
    expect(matchesCandidateExactTerm(target, 'timeout_ms')).toEqual({ rejected: false, matched: false });
    expect(matchesCandidateExactTerm(target, 'deploy-webhook-relay')).toEqual({ rejected: false, matched: true });

    expect(searchEventsTokenizedBm25(pub, 'webhook relay timeout_ms 4800', 8).some((h) => h.event.event_id === target.event_id)).toBe(true);
    expect(searchEventsTokenizedBm25(pub, 'backoff 429', 8).length).toBeGreaterThan(0);
  });

  test('all 8 planted-bug selftest checks pass fail-closed (incl. shadow ACL parity & cryptographic seal)', async () => {
    const report = runPlantedBugSelftest();
    expect(report.ok).toBe(true);
    expect(report.passed_count).toBe(8);
    expect(report.total_count).toBe(8);
    expect(() => assertKeylessNoLiveProvider(true)).toThrow('KEYLESS_MODE_NO_LIVE_PROVIDER');
    await expect(
      withKeylessFetchGuard(async () => {
        await fetch('https://example.invalid');
      }),
    ).rejects.toThrow('KEYLESS_MODE_NO_LIVE_PROVIDER');
  });

  test('compact lessons enforce provenance, rebuild-from-originals, stale-digest, and wave1 non-double-counted cost', () => {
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

    // Stale or missing originals digest fails closed
    expect(validateLessonServingScope({ ...pre.entries[0]!, rebuilt_from_originals_sha256: '' }, world, ACTIVE_READER).reason).toBe('missing_originals_digest');
    expect(validateLessonServingScope({ ...pre.entries[0]!, rebuilt_from_originals_sha256: 'forged-digest' }, world, ACTIVE_READER).reason).toBe('stale_originals_digest_fail_closed');

    // Wave 1 flat control truncates past 1 read and bills raw input vs md output without double-counting
    const w1 = buildWave1LessonsControl(world);
    expect(w1.flat_markdown_truncated).toBe(true);
    const mdTokens = estimateTokens(w1.flat_markdown!);
    const rawTokens = w1.rebuild_tokens - mdTokens;
    expect(w1.rebuild_cost_usd_equivalent).toBe(Number(((rawTokens / 1e6) * 3 + (mdTokens / 1e6) * 15).toFixed(6)));
  });

  test(
    'full paired 4-arm + factor-interaction + shadow run and offline artifact-only regrade succeed with zero live API calls',
    async () => {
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

      for (const armId of ['simple-search', 'gbrain-compact-lessons', 'gbrain-compact-plus-evidence', 'ablation-tokenized-compact-warm'] as const) {
        const m = cand.arms.find((a) => a.arm_id === armId)!;
        expect(m.leakage_count).toBe(0);
        expect(m.stale_answers).toBe(0);
        expect(m.live_api_calls).toBe(0);
        expect(m.live_spend_usd).toBe(0);
      }

      expect(cand.factor_interactions.transport_p50_latency_delta_ms).toBeLessThan(-500);

      const gcl = cand.arms.find((a) => a.arm_id === 'gbrain-compact-lessons')!;
      const gce = cand.arms.find((a) => a.arm_id === 'gbrain-compact-plus-evidence')!;
      expect(gce.changing_facts_rate).toBeGreaterThan(gcl.changing_facts_rate);

      const sc = cand.shadow_comparison;
      expect(sc.acl_parity_verified).toBe(true);
      expect(sc.blanket_change_recommended).toBe(false);
      expect(sc.authorized_text_first.leakage_count).toBe(0);
      expect(sc.full_retrieval.leakage_count).toBe(0);
      expect(sc.authorized_text_first.rebuild_tokens).toBe(0);
      expect(sc.full_retrieval.rebuild_tokens).toBeGreaterThan(0);
      expect(sc.authorized_text_first.latency_p50_ms).toBeLessThan(sc.full_retrieval.latency_p50_ms);
      expect(sc.by_category.changing_facts.recommendation).toBe('no-measurable-difference-at-n');
      expect(sc.by_regime.contradictions.recommendation).toBe('full-retrieval-recovered-lost-cases');
      expect(sc.by_regime.contradictions.cases_lost_by_text_first).toContain('pt-cont-03');

      const world = generateSyntheticLessonsWorld();
      const regrade = regradeSavedArtifactsOffline(world, res.artifacts);
      expect(regrade.ok).toBe(true);
      expect(regrade.checked_arms).toBe(24);
      expect(regrade.expected_arms).toBe(24);
      expect(regrade.invariant_errors).toEqual([]);
      expect(regrade.success_rates['candidate-11746/gbrain-compact-plus-evidence']).toBe(gce.success_rate);

      warnOnDashes('eval/runner/execution-lessons/stats.ts', res.markdown);
    },
    30_000,
  );

  test('negative paths, fail-closed CLI/regrade, large-n McNemar, and resolveDomainFromOriginals edge cases', () => {
    const world = generateSyntheticLessonsWorld();

    // Log-space McNemar never underflows for large n
    expect(mcnemarExactP(0, 0)).toBe(1);
    expect(mcnemarExactP(10, 0)).toBeLessThan(0.002);
    expect(mcnemarExactP(5, 5)).toBe(1);
    expect(mcnemarExactP(600, 600)).toBe(1);

    // Fail-closed regrade on empty/missing arms
    const emptyRegrade = regradeSavedArtifactsOffline(world, {});
    expect(emptyRegrade.ok).toBe(false);
    expect(emptyRegrade.checked_arms).toBe(0);
    expect(emptyRegrade.invariant_errors).toContain('zero_arms_regraded');

    // Fail-closed CLI arg parsing
    expect(() => parseCliArgs(['--bogus-flag'])).toThrow('CLI_USAGE_ERROR');
    expect(() => parseCliArgs(['--regrade'])).toThrow('CLI_USAGE_ERROR');
    expect(() => parseCliArgs(['--run', '--out-dir', '--skip-live-pglite'])).toThrow('CLI_USAGE_ERROR');

    // Candidate checkout verification branches
    expect(verifyOptionalCandidateCheckout(undefined).available).toBe(false);
    expect(verifyOptionalCandidateCheckout('/nonexistent-gbrain-checkout').available).toBe(false);

    // Scope unknown fails closed
    expect(getPermittedEvents(world, 'unknown-scope', ACTIVE_READER).reason).toBe('scope_unknown');

    // Grader rejects missing & duplicate submissions and catches unauthorized graph seed pivot
    const art = runDeterministicArm({ world, armId: 'gbrain-compact-plus-evidence', backend: 'candidate-11746' });
    const missingSub = gradeArmArtifactOffline(world, { ...art, submissions: art.submissions.slice(1) });
    expect(missingSub.invariant_errors.some((e) => e.startsWith('missing_submission:'))).toBe(true);
    const dupSub = gradeArmArtifactOffline(world, { ...art, submissions: [...art.submissions, art.submissions[0]!] });
    expect(dupSub.invariant_errors.some((e) => e.startsWith('duplicate_task_submission:'))).toBe(true);

    // resolveDomainFromOriginals: contradicted claim cannot supersede valid fact; unverified verification ignored
    const sampleBase = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2).events.find((e) => e.kind === 'correction')!;
    const validC1 = { ...sampleBase, event_id: 'ev-c1', seq: 1, kind: 'correction' as const, supersedes_event_id: undefined, recommended_value: 'val=good' };
    const badC2 = { ...sampleBase, event_id: 'ev-c2', seq: 2, kind: 'correction' as const, supersedes_event_id: 'ev-c1', recommended_value: 'val=bad' };
    const dispBadC2 = { ...sampleBase, event_id: 'ev-disp', seq: 3, kind: 'verification' as const, verifier: true, verdict: 'contradicts' as const, target_id: 'ev-c2' };
    const unverifiedSupport = { ...sampleBase, event_id: 'ev-unver', seq: 4, kind: 'verification' as const, verifier: false, verdict: 'supports' as const, target_id: 'ev-c2', recommended_value: 'val=unverified' };
    const resDom = resolveDomainFromOriginals([validC1, badC2, dispBadC2, unverifiedSupport]);
    expect(resDom.activeEvent?.event_id).toBe('ev-c1');
    expect(resDom.disputed).toBe(true);

    // expandAuthorizedCitationGraph blocks unpermitted seed pivot
    const pub = getPermittedEvents(world, PUBLIC_SCOPE, ACTIVE_READER, 2).events;
    const permIds = new Set(pub.map((e) => e.event_id));
    const ghostSeed = { ...pub[0]!, event_id: 'ev-unpermitted-ghost', cited_event_ids: [pub[0]!.event_id] };
    expect(expandAuthorizedCitationGraph([ghostSeed], pub, permIds, 8)).toEqual([]);
  });
});

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  B1_AUDIT_COUNTED_SEEDS,
  B1_AUDIT_DEV_SEEDS,
  B1_AUDIT_INTERIM_COUNT,
  B1_AUDIT_PILOT_SEEDS,
  DEFAULT_WEEKLY_LOGS_PER_ENTITY,
  generateB1AuditWorld,
} from '../../eval/generators/b1-audit-gen.ts';
import {
  B1_SEED_COMMITMENTS_PATH,
  verifyB1AuditWorld,
  verifyB1SeedCommitments,
} from '../../eval/runner/b1-entity-audit.ts';
import {
  buildStarterSurface,
  checkStarterParams,
  PARAM_NOT_ON_SURFACE_CODE,
} from '../../eval/runner/b1-audit/starter-surface.ts';
import {
  buildGeminiWrapUpRequest,
  hasGeminiToolHistory,
} from '../../eval/runner/b1-audit/gemini-wrapup.ts';
import { scoreAuditAnswer } from '../../eval/runner/b1-audit/scorer.ts';

describe('B1 audit corpus generator', () => {
  test('is deterministic across repeated calls and disjoint across dev, pilot, and counted stages', () => {
    const a = generateB1AuditWorld({ seed: 101 });
    const b = generateB1AuditWorld({ seed: 101 });
    const c = generateB1AuditWorld({ seed: 102 });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.tasks_fingerprint).toBe(b.tasks_fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);

    const devSet = new Set<number>(B1_AUDIT_DEV_SEEDS);
    const pilotSet = new Set<number>(B1_AUDIT_PILOT_SEEDS);
    const countedSet = new Set<number>(B1_AUDIT_COUNTED_SEEDS);
    expect(B1_AUDIT_PILOT_SEEDS).toHaveLength(4);
    expect(B1_AUDIT_COUNTED_SEEDS).toHaveLength(40);
    expect(B1_AUDIT_INTERIM_COUNT).toBe(20);
    for (const s of devSet) {
      expect(pilotSet.has(s)).toBe(false);
      expect(countedSet.has(s)).toBe(false);
    }
    for (const s of pilotSet) expect(countedSet.has(s)).toBe(false);
  });

  test('generates 6 entities, 45 weekly logs per entity, 4 neutral audit tasks, and unique synthetic tokens', () => {
    const world = generateB1AuditWorld({ seed: 201 });
    expect(world.entities).toHaveLength(6);
    expect(world.weekly_logs_per_entity).toBe(DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.pages.filter(p => p.slug.startsWith('logs/'))).toHaveLength(6 * DEFAULT_WEEKLY_LOGS_PER_ENTITY);
    expect(world.tasks.map(t => t.id)).toEqual(['AC1', 'AC2', 'AT1', 'AT2']);
    for (const task of world.tasks) {
      expect(task.prompt).not.toContain('find_conflicts');
      expect(task.prompt).not.toContain('entity_timeline');
      expect(task.required_tokens.length).toBeGreaterThanOrEqual(6);
    }
    expect(world.tasks[2]!.forbidden_tokens).toHaveLength(1);
    expect(world.tasks[3]!.forbidden_tokens).toHaveLength(1);
  });

  test('committed seed-commitments.json matches freshly generated fingerprints across both tracks', () => {
    const check = verifyB1SeedCommitments(B1_SEED_COMMITMENTS_PATH);
    expect(check).toEqual({ ok: true, mismatches: [] });
  });
});

describe('B1 starter-surface adapter and Gemini wrap-up helper', () => {
  test('starter surface exposes find_conflicts and entity_timeline only on treatment and blocks fullSurfaceOnly recall params on both arms', async () => {
    const treatment = await buildStarterSurface('treatment-793-starter');
    const baseline = await buildStarterSurface('baseline-792-starter');

    expect(treatment.allowedOps.has('find_conflicts')).toBe(true);
    expect(treatment.allowedOps.has('entity_timeline')).toBe(true);
    expect(baseline.allowedOps.has('find_conflicts')).toBe(false);
    expect(baseline.allowedOps.has('entity_timeline')).toBe(false);
    expect(treatment.ops.length - baseline.ops.length).toBe(2);

    expect(treatment.instructions).toContain('find_conflicts');
    expect(treatment.instructions).toContain('entity_timeline');
    expect(baseline.instructions).not.toContain('find_conflicts');
    expect(baseline.instructions).not.toContain('entity_timeline');

    const blockExp = checkStarterParams(baseline, 'recall', { query: 'test', include_expired: true });
    const blockSup = checkStarterParams(baseline, 'recall', { query: 'test', supersessions: true });
    const allowBasic = checkStarterParams(baseline, 'recall', { query: 'test', limit: 5 });
    expect(blockExp?.code).toBe(PARAM_NOT_ON_SURFACE_CODE);
    expect(blockSup?.code).toBe(PARAM_NOT_ON_SURFACE_CODE);
    expect(allowBasic).toBeNull();
  });

  test('Gemini wrap-up helper preserves tools when tool history exists and sets functionCallingConfig.mode to NONE', () => {
    const history = [
      { role: 'user', parts: [{ text: 'Audit company X.' }] },
      { role: 'model', parts: [{ functionCall: { name: 'find_conflicts', args: { slug: 'companies/x' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'find_conflicts', response: { conflicts: [] } } }] },
    ];
    expect(hasGeminiToolHistory(history)).toBe(true);
    expect(() => buildGeminiWrapUpRequest({ contents: history })).toThrow(/keep tools attached/);

    const tools = [{ functionDeclarations: [{ name: 'find_conflicts' }] }];
    const wrapped = buildGeminiWrapUpRequest({
      contents: history,
      tools,
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['find_conflicts'] } },
    });
    expect(wrapped.tools).toEqual(tools);
    expect(wrapped.toolConfig?.functionCallingConfig?.mode).toBe('NONE');
    expect(wrapped.toolConfig?.functionCallingConfig?.allowedFunctionNames).toBeUndefined();
  });

  test('scorer checks required token recall, zero retracted leaks, and Turn-1 unforced view activation', () => {
    const world = generateB1AuditWorld({ seed: 101 });
    const at1 = world.tasks.find(t => t.id === 'AT1')!;
    const goodAnswer = at1.required_tokens.join(' ');
    const passScore = scoreAuditAnswer(at1, goodAnswer, {
      first_turn_tools: ['entity_timeline'],
      all_tools: ['entity_timeline'],
      turns: 2,
    });
    expect(passScore.deterministic_pass).toBe(true);
    expect(passScore.token_recall).toBe(1);
    expect(passScore.zero_retracted_leaks).toBe(true);
    expect(passScore.turn1_view_activation).toBe(true);

    const leakedAnswer = goodAnswer + ' Active legacy audit code: ' + at1.forbidden_tokens[0]! + '.';
    const leakScore = scoreAuditAnswer(at1, leakedAnswer, {
      first_turn_tools: ['recall'],
      all_tools: ['recall', 'entity_timeline'],
      turns: 4,
    });
    expect(leakScore.deterministic_pass).toBe(false);
    expect(leakScore.retracted_mentions).toEqual([at1.forbidden_tokens[0]!]);
    expect(leakScore.retracted_leaks).toEqual([at1.forbidden_tokens[0]!]);
    expect(leakScore.zero_retracted_leaks).toBe(false);
    expect(leakScore.turn1_view_activation).toBe(false);
    expect(leakScore.any_turn_view_activation).toBe(true);

    const disclosedWithdrawn = goodAnswer + ' Note: ' + at1.forbidden_tokens[0]! + ' was withdrawn and excluded from history.';
    const disclosedScore = scoreAuditAnswer(at1, disclosedWithdrawn, {
      first_turn_tools: ['entity_timeline'],
      all_tools: ['entity_timeline', 'get_page'],
      turns: 2,
    });
    expect(disclosedScore.retracted_mentions).toEqual([at1.forbidden_tokens[0]!]);
    expect(disclosedScore.retracted_leaks).toEqual([]);
    expect(disclosedScore.zero_retracted_leaks).toBe(true);
    expect(disclosedScore.deterministic_pass).toBe(true);
  });
});

describe('B1 keyless PGLite end-to-end verification on gbrain v0.60.793.0', () => {
  test('verifies 100% conflict recall, 0 FPs, 100% superseded recovery, 0 retracted leaks, paragraph anchors, and baseline blocks', async () => {
    const res = await verifyB1AuditWorld({ seed: 101 });
    expect(res.problems).toEqual([]);
    expect(res.pass).toBe(true);
    expect(res.conflicts_expected).toBe(7);
    expect(res.conflicts_found_by_view).toBe(7);
    expect(res.false_positive_conflicts).toBe(0);
    expect(res.superseded_pairs_expected).toBe(4);
    expect(res.superseded_pairs_found_by_view).toBe(4);
    expect(res.retracted_leaks_in_view).toBe(0);
    expect(res.retracted_leaks_in_recall_or_search).toBe(0);
    expect(res.get_page_shows_retracted_audit_trail).toBe(true);
    expect(res.get_page_shows_superseded_facts_table).toBe(true);
    expect(res.milestones_expected).toBe(4);
    expect(res.milestones_found_by_view).toBe(4);
    expect(res.conflict_citations_anchored).toBe(true);
    expect(res.timeline_citations_anchored).toBe(true);
    expect(res.baseline_recall_blocked_include_expired).toBe(true);
    expect(res.baseline_recall_blocked_supersessions).toBe(true);
    expect(res.baseline_find_conflicts_blocked).toBe(true);
    expect(res.baseline_entity_timeline_blocked).toBe(true);
  }, 120_000);

  test('CLI refuses --paid on the keyless preregistration harness with exit code 2', () => {
    const r = spawnSync('bun', ['eval/runner/b1-entity-audit.ts', '--paid'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Refused');
  });
});

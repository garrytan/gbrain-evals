/**
 * New runs use the newest model of every family (eval/runner/frontier-models.json) in every role: readers, judges and
 * panel seats read the list, no judge grades its own family, and older profiles keep the models their runs used.
 */
import { describe, expect, test } from 'bun:test';
import { NEWEST, NEWEST_ID, newestJudgeFor, newestJudgeIdFor } from '../../eval/runner/frontier-models.ts';
import { defaultModelsFor, judgeFor, secondJudgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { primariesFor } from '../../eval/runner/live-recall/task-scorecard.ts';
import { COUNTED_MODELS, defaultJudgeFor, isCountedModel, modelsFrom, validateJudgeModel } from '../../eval/runner/memory-trust/models.ts';
import { ACTIVE_BACKUP_PANEL, ACTIVE_PANEL, familyOf, panelFor, panelPreset } from '../../eval/runner/stats/panel.ts';

const READERS = [NEWEST.opus, NEWEST.gemini, NEWEST.gpt, NEWEST.particle];

describe('newest models', () => {
  test('the judge for a model is the newest one of another family, never particle', () => {
    for (const m of [...READERS, ...Object.values(NEWEST_ID), 'openrouter:openai/gpt-6.2-sol']) {
      expect(familyOf(newestJudgeFor(m))).not.toBe(familyOf(m));
      expect(newestJudgeIdFor(m).split(':')[1]).toBe(newestJudgeFor(m));
      expect(Object.values<string>(NEWEST)).toContain(newestJudgeFor(m));
      expect(newestJudgeFor(m)).not.toBe(NEWEST.particle);
    }
  });

  test('live recall: a newest run reads and judges with the newest models and has no second judge; r138 and legacy keep theirs', () => {
    expect(defaultModelsFor('newest')).toEqual([NEWEST.opus, NEWEST.gemini, NEWEST.particle]);
    for (const m of READERS) expect([m, judgeFor(m, 'newest'), secondJudgeFor(m, 'newest')]).toEqual([m, newestJudgeFor(m), null]);
    expect([judgeFor('claude-opus-5-5', 'r138'), judgeFor('claude-opus-5-5', 'legacy')]).toEqual(['gpt-6.2-astra', 'gpt-6-astra']);
    expect(new Set(primariesFor(defaultModelsFor('newest')).map(p => p.model))).toEqual(new Set([NEWEST.opus, 'particle-1']));
    expect(new Set(primariesFor(['claude-opus-5-5', 'particle-1']).map(p => p.model))).toEqual(new Set(['claude-opus-5-5', 'particle-1']));
  });

  test('memory trust: the default models count, Fable and the stub do not, and the default judge passes the family check', () => {
    expect(modelsFrom([])).toEqual([...COUNTED_MODELS]);
    expect(COUNTED_MODELS.every(isCountedModel)).toBe(true);
    expect([NEWEST.fable, 'stub'].some(isCountedModel)).toBe(false);
    for (const readers of [COUNTED_MODELS, [NEWEST.gpt]]) expect(() => validateJudgeModel(defaultJudgeFor(readers), readers)).not.toThrow();
    expect(() => validateJudgeModel(defaultJudgeFor([...COUNTED_MODELS, NEWEST.gpt]), [...COUNTED_MODELS, NEWEST.gpt])).toThrow(/same-family/);
  });

  test('--panel active seats three families from the newest models and the backups, with the answering family left out', () => {
    const known = [...ACTIVE_PANEL, ...ACTIVE_BACKUP_PANEL].map(m => m.model);
    for (const excluded of ['anthropic', 'google']) {
      const seats = panelFor(NEWEST_ID.gpt, 'family', { ...panelPreset('active'), excludeFamilies: [excluded] });
      expect(new Set(seats.map(m => m.family)).size).toBeGreaterThanOrEqual(3);
      expect(seats.every(m => known.includes(m.model) && m.family !== excluded && m.family !== 'openai')).toBe(true);
    }
    expect(() => panelPreset('newest')).toThrow('active or r131');
  });
});

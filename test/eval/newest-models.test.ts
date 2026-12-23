/**
 * New runs use the newest model of every family (eval/runner/frontier-models.json) in every role: readers, judges and
 * panel seats read the list, no judge grades its own family, and older profiles keep the models their runs used.
 */
import { describe, expect, test } from 'bun:test';
import { COMPARED, COMPARED_IDS, NEWEST, NEWEST_ID, UNDER_TEST, UNDER_TEST_IDS, newestJudgeFor, newestJudgeIdFor } from '../../eval/runner/frontier-models.ts';
import { defaultModelsFor, judgeFor, secondJudgeFor } from '../../eval/runner/live-recall/task-judge.ts';
import { primariesFor } from '../../eval/runner/live-recall/task-scorecard.ts';
import { COUNTED_MODELS, isCountedModel, judgesFor, modelsFrom } from '../../eval/runner/memory-trust/models.ts';
import { READERS as DEV_LOOP } from '../../eval/runner/multi-evidence/dev-loop.ts';
import { PRIMARY_MODELS } from '../../eval/runner/providers/openai-compatible.ts';
import { DEFAULT_MODELS as SAVE_NOTES } from '../../eval/runner/save-notes-dedup.ts';
import { FRONTIER_READERS } from '../../eval/runner/systems/baselines.ts';
import { DEFAULT_READERS as T0_READERS } from '../../eval/runner/t0-program-primary.ts';
import { CAT8_FRONTIER_ROSTER } from '../../eval/runner/cat8/model-router.ts';
import { MODEL_CONFIG as WORKLOAD } from '../../eval/workload-suites/run-config.ts';
import { ACTIVE_BACKUP_PANEL, ACTIVE_PANEL, familyOf, panelFor, panelPreset } from '../../eval/runner/stats/panel.ts';

const READERS = [NEWEST.opus, NEWEST.gemini, NEWEST.gpt, NEWEST.particle];

describe('newest models', () => {
  test('every default list of a model comparison holds the newest Opus, Gemini Neon and GPT', () => {
    expect([COMPARED, COMPARED_IDS]).toEqual([[NEWEST.opus, NEWEST.gemini, NEWEST.gpt], [NEWEST_ID.opus, NEWEST_ID.gemini, NEWEST_ID.gpt]]);
    const lists: Record<string, readonly string[]> = {
      UNDER_TEST, UNDER_TEST_IDS, FRONTIER_READERS, PRIMARY_MODELS, CAT8_FRONTIER_ROSTER, COUNTED_MODELS, SAVE_NOTES, DEV_LOOP, T0_READERS,
      live_recall: defaultModelsFor('newest'), workload_suites: WORKLOAD.frontier_sweep.map(m => m.id),
    };
    for (const [name, list] of Object.entries(lists)) expect([name, COMPARED.filter(m => !list.some(l => l === m || l.endsWith(`:${m}`)))]).toEqual([name, []]);
  });

  test('the judge for a model is the newest one of another family, never particle', () => {
    for (const m of [...READERS, ...Object.values(NEWEST_ID), 'openrouter:openai/gpt-6.2-sol']) {
      expect(familyOf(newestJudgeFor(m))).not.toBe(familyOf(m));
      expect(newestJudgeIdFor(m).split(':')[1]).toBe(newestJudgeFor(m));
      expect(Object.values<string>(NEWEST)).toContain(newestJudgeFor(m));
      expect(newestJudgeFor(m)).not.toBe(NEWEST.particle);
    }
  });

  test('live recall: a newest run reads and judges with the newest models and has no second judge; r138 and legacy keep theirs', () => {
    expect(defaultModelsFor('newest')).toEqual([NEWEST.opus, NEWEST.gemini, NEWEST.gpt, NEWEST.particle]);
    for (const m of READERS) expect([m, judgeFor(m, 'newest'), secondJudgeFor(m, 'newest')]).toEqual([m, newestJudgeFor(m), null]);
    expect([judgeFor('claude-opus-5-5', 'r138'), judgeFor('claude-opus-5-5', 'legacy')]).toEqual(['gpt-6.2-astra', 'gpt-6-astra']);
    expect(new Set(primariesFor(defaultModelsFor('newest')).map(p => p.model))).toEqual(new Set([NEWEST.opus, 'particle-1']));
    expect(new Set(primariesFor(['claude-opus-5-5', 'particle-1']).map(p => p.model))).toEqual(new Set(['claude-opus-5-5', 'particle-1']));
  });

  test('memory trust: the default models count, Fable and the stub do not, and each model gets a judge of another family', () => {
    expect(modelsFrom([])).toEqual([...COUNTED_MODELS]);
    expect(COUNTED_MODELS.every(isCountedModel)).toBe(true);
    expect([NEWEST.fable, 'stub'].some(isCountedModel)).toBe(false);
    expect(COUNTED_MODELS.map(judgesFor(COUNTED_MODELS))).toEqual([NEWEST_ID.gpt, NEWEST_ID.gpt, NEWEST_ID.opus, NEWEST_ID.gpt]);
    expect(() => judgesFor(COUNTED_MODELS, NEWEST.gpt)).toThrow(/same-family/);
    expect(judgesFor([NEWEST.opus, NEWEST.gemini], NEWEST.gpt)(NEWEST.gemini)).toBe(NEWEST_ID.gpt);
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

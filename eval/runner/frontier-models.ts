/**
 * The newest model of every family, read from frontier-models.json, for every role a new run fills: the model under
 * test, reader, judge, agent, labeller or panel seat (CLAUDE.md "Choose models"). Live defaults import NEWEST (bare ids)
 * or NEWEST_ID (provider-prefixed ids) from here, so a new model is one edit to that file. A finished or preregistered
 * study keeps the ids it ran, written out in its own file.
 */
import list from './frontier-models.json';

/** When the list was last compared with the providers' own model lists. */
export const NEWEST_CHECKED: string = list.checked;

export const NEWEST = {
  opus: list.models['anthropic/opus'],
  sonnet: list.models['anthropic/sonnet'],
  haiku: list.models['anthropic/haiku'],
  /** Small smoke tests only, never a counted cell. */
  fable: list.models['anthropic/fable'],
  gpt: list.models['openai/frontier'],
  gemini: list.models['google/frontier'],
  /** Google's second panel seat. */
  geminiJudge: list.models['google/judge'],
  /** The low-cost model. It never judges a counted cell. */
  particle: list.models['particle/low-cost'],
} as const;

export const NEWEST_ID = {
  opus: `anthropic:${NEWEST.opus}`,
  sonnet: `anthropic:${NEWEST.sonnet}`,
  haiku: `anthropic:${NEWEST.haiku}`,
  fable: `anthropic:${NEWEST.fable}`,
  gpt: `openai:${NEWEST.gpt}`,
  gemini: `gemini:${NEWEST.gemini}`,
  geminiJudge: `gemini:${NEWEST.geminiJudge}`,
  particle: `particle:${NEWEST.particle}`,
} as const;

/** The models a new comparison tests equally, with the same questions and the same repeats: the newest Opus, Gemini Neon and GPT (CLAUDE.md "Choose models"). */
export const COMPARED: readonly string[] = [NEWEST.opus, NEWEST.gemini, NEWEST.gpt];
/** COMPARED with provider prefixes. */
export const COMPARED_IDS: readonly string[] = [NEWEST_ID.opus, NEWEST_ID.gemini, NEWEST_ID.gpt];
/** COMPARED and the low-cost model: what a new comparison runs without a list of its own. */
export const UNDER_TEST: readonly string[] = [...COMPARED, NEWEST.particle];
/** UNDER_TEST with provider prefixes. */
export const UNDER_TEST_IDS: readonly string[] = [...COMPARED_IDS, NEWEST_ID.particle];

const isOpenAI = (model: string) => /(?:^|[:/])(?:openai[:/]|gpt-|o\d)/i.test(model.trim());

/** The judge for a model's answers, never from its own family: the newest Opus for OpenAI models, the newest GPT for every other. */
export const newestJudgeFor = (model: string): string => (isOpenAI(model) ? NEWEST.opus : NEWEST.gpt);
/** newestJudgeFor with its provider prefix. */
export const newestJudgeIdFor = (model: string): string => (isOpenAI(model) ? NEWEST_ID.opus : NEWEST_ID.gpt);

/** The newest models that borrow an older model's row somewhere, in words. Empty when every table has its own rows. */
export const STAND_INS: Array<{ id: string; note: string }> = [];

const shape = (id: string) => id.replace(/\d+(?:[.-]\d+)*/, '#');

/**
 * `table` (keyed by model id) with a row for every newest model that has none yet, copied from its family's latest row
 * (`gpt-6.4-astra` from `gpt-6.3-astra`), so a new entry in frontier-models.json runs before its own price, window or
 * tokenizer is written. Each copy is noted in STAND_INS, which a paid call to that model prints.
 */
export function withNewest<T>(what: string, table: Record<string, T>, copy: (row: T, id: string, from: string) => T = row => row): Record<string, T> {
  const ids = Object.keys(table);
  for (const id of Object.values<string>(ids.some(k => k.includes(':')) ? NEWEST_ID : NEWEST)) {
    if (Object.hasOwn(table, id)) continue;
    const from = ids.filter(k => shape(k) === shape(id)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
    if (!from) continue;
    table[id] = copy(table[from]!, id, from);
    STAND_INS.push({ id, note: `${id} has no ${what} of its own yet and uses ${from}'s` });
  }
  return table;
}

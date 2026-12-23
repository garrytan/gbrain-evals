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

const isOpenAI = (model: string) => /(?:^|[:/])(?:openai[:/]|gpt-|o\d)/i.test(model.trim());

/** The judge for a model's answers, never from its own family: the newest Opus for OpenAI models, the newest GPT for every other. */
export const newestJudgeFor = (model: string): string => (isOpenAI(model) ? NEWEST.opus : NEWEST.gpt);
/** newestJudgeFor with its provider prefix. */
export const newestJudgeIdFor = (model: string): string => (isOpenAI(model) ? NEWEST_ID.opus : NEWEST_ID.gpt);

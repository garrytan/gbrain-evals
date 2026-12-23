/**
 * Which models a live category may name as its default (CLAUDE.md "Choose models"): the newest of each family, from
 * frontier-models.json. DEFAULT_MODEL_EXCEPTIONS lists the defaults that keep an older or cheaper model on purpose.
 *
 * test/eval/model-defaults.test.ts reads every registered default and warns when one outside the exceptions isn't on
 * the newest list. A new model starts a new series: never pool its results with the old model's.
 */

import { NEWEST } from './frontier-models.ts';

/** Minimum per-call timeout for frontier reasoning models (300s floor). */
export const REASONING_TIMEOUT_FLOOR_MS = 300_000;

/** Maximum safe signed 32-bit timer delay in Bun/Node (values above this wrap to 1ms). */
export const MAX_SAFE_TIMER_MS = 2_147_483_647;

/** Strict minimum output budget above the 16K silent-truncation cliff. */
export const REASONING_MIN_OUTPUT_TOKENS = 20_480;

/** Gemini 4 Neon minimum output budget (matches providers/openai-compatible.ts output_floor and CLAUDE.md). */
export const GEMINI_NEON_MIN_OUTPUT_TOKENS = 32_768;

export type FrontierReasoningModelId =
  | 'claude-opus-5-6'
  | 'claude-opus-5-5'
  | 'gemini-4-neon'
  | 'gemini-4-carbon'
  | 'gpt-6.3-astra'
  | 'gpt-6.2-astra'
  | 'particle-1';

export interface ReasoningLoopDefaults {
  model: string;
  /** Safe default per-call timeout in milliseconds (>= 300_000). */
  timeout_ms: number;
  /** Minimum permitted per-call timeout in milliseconds. */
  min_timeout_ms: number;
  /** Safe default max_output_tokens (avoids 16K silent truncation and uncapped 65K+ blowups). */
  max_output_tokens: number;
  /** Minimum permitted max_output_tokens (strictly above 16,384). */
  min_output_tokens: number;
  /** Maximum permitted max_output_tokens to prevent runaway loops. */
  max_output_tokens_ceiling: number;
  /** Safe default explicit thinking_budget in tokens. */
  thinking_budget: number;
  /** Maximum permitted explicit thinking_budget in tokens. */
  thinking_budget_ceiling: number;
}

export const FRONTIER_REASONING_DEFAULTS: Readonly<Record<FrontierReasoningModelId, ReasoningLoopDefaults>> = {
  'claude-opus-5-6': {
    model: 'claude-opus-5-6',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 64_000,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 48_000,
  },
  'claude-opus-5-5': {
    model: 'claude-opus-5-5',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 64_000,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 48_000,
  },
  'gemini-4-neon': {
    model: 'gemini-4-neon',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: GEMINI_NEON_MIN_OUTPUT_TOKENS,
    min_output_tokens: GEMINI_NEON_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 49_152,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 32_768,
  },
  'gemini-4-carbon': {
    model: 'gemini-4-carbon',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 49_152,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 32_768,
  },
  'gpt-6.3-astra': {
    model: 'gpt-6.3-astra',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 64_000,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 48_000,
  },
  'gpt-6.2-astra': {
    model: 'gpt-6.2-astra',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 64_000,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 48_000,
  },
  'particle-1': {
    model: 'particle-1',
    timeout_ms: 300_000,
    min_timeout_ms: REASONING_TIMEOUT_FLOOR_MS,
    max_output_tokens: 24_576,
    min_output_tokens: REASONING_MIN_OUTPUT_TOKENS,
    max_output_tokens_ceiling: 65_536,
    thinking_budget: 16_384,
    thinking_budget_ceiling: 49_152,
  },
};

/** A newest model without a row above yet takes its family's. */
const NEWEST_REASONING_LIKE: Readonly<Record<string, FrontierReasoningModelId>> = {
  [NEWEST.opus]: 'claude-opus-5-6', [NEWEST.gpt]: 'gpt-6.3-astra', [NEWEST.gemini]: 'gemini-4-neon', [NEWEST.geminiJudge]: 'gemini-4-carbon', [NEWEST.particle]: 'particle-1',
};

export interface ReasoningLoopConfig {
  model: string;
  timeout_ms?: number;
  max_output_tokens?: number;
  thinking_budget?: number;
}

export interface ResolvedReasoningLoopConfig {
  model: string;
  bare_model: string;
  is_reasoning_model: boolean;
  timeout_ms: number;
  max_output_tokens: number;
  thinking_budget: number | null;
}

/** Normalize known provider prefixes (anthropic:, google/, openrouter:google/) and trailing :variant, @version, -YYYYMMDD, -latest, -preview, or -exp aliases. */
export function normalizeReasoningModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:(?:anthropic|google|openai|openrouter|gemini|particle|vertex|bedrock|azure|xai|meta|deepseek|models)[:/])+/, '')
    .replace(/(?::[a-z0-9._-]+|@[a-z0-9._-]+|-\d{8}|-(?:latest|preview|exp))+$/, '');
}

export function isFrontierReasoningModel(model: string): boolean {
  return getFrontierReasoningDefaults(model) !== null;
}

export function getFrontierReasoningDefaults(model: string): ReasoningLoopDefaults | null {
  const id = normalizeReasoningModelId(model);
  if (Object.hasOwn(FRONTIER_REASONING_DEFAULTS, id)) return FRONTIER_REASONING_DEFAULTS[id as FrontierReasoningModelId];
  return Object.hasOwn(NEWEST_REASONING_LIKE, id) ? { ...FRONTIER_REASONING_DEFAULTS[NEWEST_REASONING_LIKE[id]!], model: id } : null;
}

/** Validate reasoning-model loop timeouts and explicit output/thinking token bounds. */
export function validateReasoningLoopConfig(config: unknown): string[] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return ['reasoning loop config must be an object'];
  }
  const c = config as Record<string, unknown>;
  const violations: string[] = [];
  if (typeof c.model !== 'string' || c.model.trim() === '') {
    return ['model must be a non-empty string'];
  }
  const bare = normalizeReasoningModelId(c.model);
  const defaults = getFrontierReasoningDefaults(c.model);

  const timeout = c.timeout_ms;
  const maxOut = c.max_output_tokens;
  const thinking = c.thinking_budget;

  if (defaults) {
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < defaults.min_timeout_ms) {
      violations.push(
        `${bare}: timeout_ms must be >= ${defaults.min_timeout_ms} (300s floor for reasoning models; got ${String(timeout)})`,
      );
    } else if (timeout > MAX_SAFE_TIMER_MS) {
      violations.push(
        `${bare}: timeout_ms=${timeout} exceeds 32-bit timer max ${MAX_SAFE_TIMER_MS} (would wrap to 1ms in Bun/Node timers)`,
      );
    }
    if (typeof maxOut !== 'number' || !Number.isInteger(maxOut)) {
      violations.push(
        `${bare}: max_output_tokens must be an explicit integer in [${defaults.min_output_tokens}, ${defaults.max_output_tokens_ceiling}] (got ${String(maxOut)})`,
      );
    } else if (maxOut < defaults.min_output_tokens) {
      violations.push(
        `${bare}: max_output_tokens=${maxOut} is below ${defaults.min_output_tokens} (risks silent 16K truncation)`,
      );
    } else if (maxOut > defaults.max_output_tokens_ceiling) {
      violations.push(
        `${bare}: max_output_tokens=${maxOut} exceeds ceiling ${defaults.max_output_tokens_ceiling} (risks uncapped runaway loop)`,
      );
    }
    if (typeof thinking !== 'number' || !Number.isInteger(thinking) || thinking < 1) {
      violations.push(
        `${bare}: thinking_budget must be an explicit positive integer <= ${defaults.thinking_budget_ceiling} (unbounded thinking loops are disallowed; got ${String(thinking)})`,
      );
    } else {
      if (thinking > defaults.thinking_budget_ceiling) {
        violations.push(`${bare}: thinking_budget=${thinking} exceeds ceiling ${defaults.thinking_budget_ceiling}`);
      }
      if (typeof maxOut === 'number' && Number.isInteger(maxOut) && thinking >= maxOut) {
        violations.push(
          `${bare}: thinking_budget=${thinking} must be strictly less than max_output_tokens=${maxOut} so reasoning cannot starve final output`,
        );
      }
    }
    return violations;
  }

  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
    violations.push(`${bare}: timeout_ms must be a finite positive number (got ${String(timeout)})`);
  } else if (timeout > MAX_SAFE_TIMER_MS) {
    violations.push(
      `${bare}: timeout_ms=${timeout} exceeds 32-bit timer max ${MAX_SAFE_TIMER_MS} (would wrap to 1ms in Bun/Node timers)`,
    );
  }
  if (typeof maxOut !== 'number' || !Number.isInteger(maxOut) || maxOut < 1) {
    violations.push(`${bare}: max_output_tokens must be a positive integer (got ${String(maxOut)})`);
  }
  if (thinking !== undefined) {
    if (typeof thinking !== 'number' || !Number.isInteger(thinking) || thinking < 1) {
      violations.push(`${bare}: thinking_budget must be a positive integer when set (got ${String(thinking)})`);
    } else if (typeof maxOut === 'number' && Number.isInteger(maxOut) && thinking >= maxOut) {
      violations.push(`${bare}: thinking_budget=${thinking} must be strictly less than max_output_tokens=${maxOut}`);
    }
  }
  return violations;
}

/** Fail-closed guard for reasoning-model runner loops. */
export function assertReasoningLoopConfig(config: ReasoningLoopConfig): ResolvedReasoningLoopConfig {
  const violations = validateReasoningLoopConfig(config);
  if (violations.length > 0) {
    throw new Error(`invalid reasoning loop config: ${violations.join('; ')}`);
  }
  const bare = normalizeReasoningModelId(config.model);
  return {
    model: config.model,
    bare_model: bare,
    is_reasoning_model: isFrontierReasoningModel(config.model),
    timeout_ms: config.timeout_ms!,
    max_output_tokens: config.max_output_tokens!,
    thinking_budget: config.thinking_budget ?? null,
  };
}

/** Safe reasoning-model defaults (timeout_ms >= 300s, explicit max_output_tokens & thinking_budget) for a model, or null if non-reasoning. */
export function defaultReasoningLoopConfig(model: string): ReasoningLoopConfig | null {
  const defaults = getFrontierReasoningDefaults(model);
  if (!defaults) return null;
  return {
    model,
    timeout_ms: defaults.timeout_ms,
    max_output_tokens: defaults.max_output_tokens,
    thinking_budget: defaults.thinking_budget,
  };
}

/** The ids a default may name, without provider prefix or dated snapshot suffix: the newest list less Fable. */
export const CURRENT_GENERATION: readonly string[] = Object.values(NEWEST).filter(id => id !== NEWEST.fable);

/** Models no default may name, whatever their generation. */
export const BANNED_DEFAULTS: Readonly<Record<string, string>> = {
  'gpt-5.4-mini': 'gpt-5.4-mini is never run',
  'claude-fable-5-1': 'Fable runs only in smoke tests, never in counted cells',
  [NEWEST.fable]: 'Fable runs only in smoke tests, never in counted cells',
};

/**
 * gpt-4o and gpt-4o-mini are suspended (Garry, 2026-11-21: "suspend tests with gpt-4o ... we should be using frontier
 * models"). No campaign registered on or after SUSPENDED_SINCE may use a gpt-4o model in a role we choose: an arm, a
 * reader or agent, a judge, a simulator, an extractor or embedder we configure, or a bridge. A competitor's or product's
 * shipped default (its own extraction or embedding model) is tested as shipped, so a registry entry declares it with
 * role `system-internal`. Campaigns registered before the date and published rows keep the models they ran.
 */
export const SUSPENDED_SINCE = '2026-11-21';
export const SUSPENSION_RULE = 'gpt-4o and gpt-4o-mini are suspended for new campaigns from 2026-11-21 (CLAUDE.md "Choose models")';

/**
 * Why `model` is suspended for new campaigns, or null when it is not. Covers every gpt-4o variant and snapshot behind any
 * provider prefix or suffix (`openrouter:openai/gpt-4o`, `gpt-4o:free`, `ft:gpt-4o-mini-2024-07-18:org::id`).
 */
export function suspendedModelProblem(model: string): string | null {
  const segments = model.trim().toLowerCase().split(/[:/]/);
  return segments.some(s => /^(?:chatgpt-4o|gpt-4o)(?:$|-)/.test(s)) ? `${model}: ${SUSPENSION_RULE}` : null;
}

/** `anthropic:claude-haiku-4-5-20251001` → `claude-haiku-4-5`. */
export function bareModelId(model: string): string {
  return model.trim().toLowerCase().replace(/^[a-z0-9_-]+:/, '').replace(/-\d{8}$/, '');
}

/** Why `model` cannot be a live category's default, or null when it can. */
export function defaultModelProblem(model: string): string | null {
  const id = bareModelId(model);
  if (BANNED_DEFAULTS[id]) return `${model}: ${BANNED_DEFAULTS[id]}`;
  return CURRENT_GENERATION.includes(id) ? null : `${model} is not the newest model of its family (eval/runner/frontier-models.json)`;
}

/** Why `model` is out of date for a new run, or null: a chat model of a family on the newest list that isn't the listed one. */
export function supersededModelProblem(model: string): string | null {
  const id = normalizeReasoningModelId(model).replace(/^.*\//, '');
  if (!/^(?:claude-|(?:chat)?gpt-|o\d|gemini-|particle-)/.test(id) || /embed/.test(id)) return null;
  return Object.values<string>(NEWEST).includes(id) ? null : `${model} is not one of the newest models (eval/runner/frontier-models.json)`;
}

/**
 * Why `model` cannot be a live category's default model under test (an agent, reader, answer, think or extraction
 * model, an optimizer or an optimization target), or null when it can. gbrain and gstack are built for frontier
 * models, so Sonnet and Haiku are never models under test (Garry, 2026-11-01). Judges are not models under test.
 */
export function underTestModelProblem(model: string): string | null {
  return /^claude-(?:sonnet|haiku)-/.test(bareModelId(model)) ? `${model}: Sonnet and Haiku are never models under test` : null;
}

/** Why `model` cannot be a live category's default judge, or null when it can: particle-1 never judges a counted cell. */
export function judgeModelProblem(model: string): string | null {
  return /^particle-\d/.test(bareModelId(model)) ? `${model}: ${bareModelId(model)} never judges a counted cell` : null;
}

export interface DefaultModelException {
  kind: 'dated-study' | 'product-default-mirror' | 'pinned-harness' | 'weak-on-purpose';
  reason: string;
}

const dated = (reason: string): DefaultModelException => ({ kind: 'dated-study', reason });

/**
 * The defaults that aren't the newest model on purpose, keyed by the names test/eval/model-defaults.test.ts gives them:
 * a finished or preregistered study keeps the models it ran so its results can be recounted, a product-default mirror
 * follows gbrain's own default, a pinned outside harness fixes its model, and an eval that measures room to improve starts
 * from a weaker model. A new run of a dated study registers the newest models first.
 */
export const DEFAULT_MODEL_EXCEPTIONS: Readonly<Record<string, DefaultModelException>> = {
  'Cats 30-33 SkillOpt weak target and B-pre optimizer': { kind: 'weak-on-purpose', reason: 'deprecated categories whose target is the newest Haiku, so an optimized skill has room to improve; the B-pre validity run also optimizes with it' },
  'N2 contradiction judge': { kind: 'product-default-mirror', reason: "measures gbrain's contradiction judge with the model gbrain picks by default (TIER_DEFAULTS.utility); it moves when gbrain's default moves" },
  'N7 open-loop extractor': { kind: 'product-default-mirror', reason: "measures gbrain's default chat model (the gateway default); it moves when gbrain's default moves" },
  'harness dev lane BEAM judge': { kind: 'pinned-harness', reason: "moves before the next BEAM run; until then the pinned agent-memory harness fixes BEAM's rubric judge to gemini-3.5-flash, and harness-cell.ts refuses a BEAM cell whose spec names another judge" },
  'ontology-sql BEAM protocol judge': { kind: 'pinned-harness', reason: "runs as cells of the pinned agent-memory harness, which fixes BEAM's rubric judge to gemini-3.5-flash" },
  'sealed confirmation reader and judge': dated('sealed confirmation protocol: frozen request payloads'),
  'lifecycle-lite reader and judge': dated('docs/benchmarks/2026-10-06-oss-memory-shootout-lifecycle-lite-preregistration.md freezes the runner file by hash; its gpt-4o defaults are refused, so a new run passes --reader and --judge'),
  'pilot judge': dated('docs/benchmarks/2026-10-08-evidence-architecture-pilot-preregistration.md, finished'),
  'pilot and evidence-brief confirmation models': dated('docs/benchmarks/2026-10-08-evidence-architecture-pilot-preregistration.md and docs/benchmarks/2026-10-08-evidence-brief-confirmation-preregistration.md, both finished'),
  'external-ideas wave A decision model': dated('docs/benchmarks/2026-10-21-external-ideas-wave-a-preregistration.md'),
  'facts-absorb gate baseline': dated("the preregistered baseline is gbrain's shipped facts extraction model (docs/benchmarks/2026-10-08-facts-extraction-model/PREREGISTRATION.md)"),
  'facts-absorb gate candidate arms': dated('cheap extraction models are what this gate compares (docs/benchmarks/2026-10-08-facts-extraction-model/PREREGISTRATION.md)'),
  'evidence-delivery E1 readers': dated('docs/benchmarks/2026-09-30-evidence-delivery/decision-manifest.json, finished: it fixes the readers, both judges and the gbrain commit, so a new run needs its own registered manifest'),
  'budgeted-delivery E2 frontier readers': dated('docs/benchmarks/2026-10-09-gbrain-budgeted-delivery-e2-preregistration.md: $0 readings over published cells'),
  'T0 counted readers': dated('docs/benchmarks/2026-10-08-program-primary-preregistration.md: the paired recount reads these; a run without --readers uses the newest models'),
  'memory-trust October judge and utility-guard readers': dated('docs/benchmarks/2026-10-07-memory-trust-preregistration.md: utility-guard pairs each reader with its published rows, and the October panel check reads its judge'),
  'Q1 scoreboard readers and anchor': dated('docs/benchmarks/2026-10-06-scoreboard-preregistration.md, sealed and published'),
  'Cat 40 Hard models': dated('docs/benchmarks/cat40-hard/PREREGISTRATION.md (freeze.json); a new run passes --models and --judge'),
  'Cat 40 next-confirm models': dated('docs/benchmarks/2026-10-15-cat40-next-confirm, finished'),
  'live-recall phase 2 and r138 rosters': dated('finished runs that resume and replay under their own profile; a new run uses the newest profile'),
  'ontology-sql models, ontology builder and BEAM co-judges': dated('docs/benchmarks/2026-11-29-ontology-sql-preregistration.md'),
  'bitter-lesson-memory primary readers and cross-family judges': dated('the bitter-lesson-memory manifest (eval/runner/blm/manifest.ts)'),
  'pinned-questions paid arm models and judges': dated('the pinned-questions preregistration, finished'),
  'B1 pinned-questions models under test': dated('the B1 pinned-questions preregistration, finished'),
  'N15 SkillOpt method targets and proposer': dated('the N15 preregistration, finished'),
  'predictive measures G1, G3 and G4 agents': dated('the predictive-measures preregistration, finished'),
  'conditions-recall paraphrase writer (G2)': dated('its paraphrases are committed data'),
  'session-start-memory Stage-0 subjects and cross-family judges': dated('the session-start preregistration; its panel check takes the newest panel'),
  'fixed-card-synthesize frontier models under test': dated('the fixed-card preregistration'),
  'harness-loading-registry Stage-0 subject': dated('the harness-loading preregistration'),
  'inventory-proactive Stage-0 subject and frontier roster': dated('the inventory-proactive preregistration'),
};

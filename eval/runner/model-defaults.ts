/**
 * Which models a live category may name as its default (CLAUDE.md "Choose models"), and the defaults that keep an
 * older model, or a Sonnet or Haiku model under test, on purpose.
 *
 * test/eval/model-defaults.test.ts imports every registered default and fails when one outside
 * DEFAULT_MODEL_EXCEPTIONS is not a current-generation model, when a model under test outside them is a Sonnet or
 * Haiku model, or when an exception no longer names what the code uses. Changing a default is a new receipt identity:
 * never pool its results with the old model's.
 */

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
  model: FrontierReasoningModelId;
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
  const id = normalizeReasoningModelId(model);
  return Object.prototype.hasOwnProperty.call(FRONTIER_REASONING_DEFAULTS, id);
}

export function getFrontierReasoningDefaults(model: string): ReasoningLoopDefaults | null {
  const id = normalizeReasoningModelId(model);
  if (!Object.prototype.hasOwnProperty.call(FRONTIER_REASONING_DEFAULTS, id)) return null;
  return (FRONTIER_REASONING_DEFAULTS as Record<string, ReasoningLoopDefaults>)[id] ?? null;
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

/** Current-generation ids, without provider prefix or dated snapshot suffix (checked 2026-12-22). */
export const CURRENT_GENERATION: readonly string[] = [
  'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
  'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-luna',
  'gemini-4-neon', 'particle-1',
];

/** Models no default may name, whatever their generation. */
export const BANNED_DEFAULTS: Readonly<Record<string, string>> = {
  'gpt-5.4-mini': 'gpt-5.4-mini is never run',
  'claude-fable-5-1': 'Fable runs only in smoke tests, never in counted cells',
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
  return CURRENT_GENERATION.includes(id) ? null : `${model} is not a current-generation model`;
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
  return bareModelId(model) === 'particle-1' ? `${model}: particle-1 never judges a counted cell` : null;
}

export interface DefaultModelException {
  /** The models the code uses, in the order the test reads them. */
  models: readonly string[];
  kind: 'frozen-protocol' | 'product-default-mirror' | 'pinned-harness' | 'pending-move';
  reason: string;
}

/**
 * Keyed by the names test/eval/model-defaults.test.ts gives the defaults it reads. An exception covers both rules: a
 * frozen protocol, a product-default mirror or a pinned harness keeps whatever model it names, and a pending move
 * keeps its models until the dated follow-up its reason names lands.
 */
export const DEFAULT_MODEL_EXCEPTIONS: Readonly<Record<string, DefaultModelException>> = {
  'memory-qa lme-s reader and judge': {
    models: ['openai:gpt-4o-2024-08-06', 'openai:gpt-4o-2024-08-06'], kind: 'frozen-protocol',
    reason: "LongMemEval's official judge, and the main LongMemEval-S reader of the memory shootout preregistration (amendment A1)",
  },
  'memory-qa custody reader and judge': {
    models: ['openai:gpt-4o-2024-08-06', 'openai:gpt-4o-2024-08-06'], kind: 'frozen-protocol',
    reason: 'sealed LongMemEval custody split: the official judge and the same reader as lme-s',
  },
  'memory-qa locomo reader and judge': {
    models: ['openai:gpt-4o-mini', 'openai:gpt-4o-2024-08-06'], kind: 'frozen-protocol',
    reason: 'memory shootout preregistration amendment A1: the LoCoMo reader is the single link to the starting line and the published numbers',
  },
  'memory-qa beam-100k reader and judge': { models: ['openai:gpt-4.1-mini', 'openai:gpt-4.1-mini'], kind: 'frozen-protocol', reason: 'the gpt-4.1-mini bridge to earlier BEAM runs' },
  'memory-qa beam-500k reader and judge': { models: ['openai:gpt-4.1-mini', 'openai:gpt-4.1-mini'], kind: 'frozen-protocol', reason: 'the gpt-4.1-mini bridge to earlier BEAM runs' },
  'memory-qa beam-1m reader and judge': { models: ['openai:gpt-4.1-mini', 'openai:gpt-4.1-mini'], kind: 'frozen-protocol', reason: 'the gpt-4.1-mini bridge to earlier BEAM runs' },
  'memory-qa fixture reader and judge': {
    models: ['openai:gpt-4o-mini', 'openai:gpt-4o-mini'], kind: 'pinned-harness',
    reason: "qa.ts sets this pair in DEFAULT_READER and DEFAULT_JUDGE, and the H1 decision pins qa.ts's bytes (docs/benchmarks/2026-10-10-gbrain-budgeted-delivery-h1/decision.json), so this change cannot move it. run.ts already sends these calls through qa-v2's client, which gives a Claude 5 verdict call the 2,000-token floor (A19), so the pair can move once its default is set outside qa.ts",
  },
  'lifecycle-lite reader and judge': {
    models: ['openai:gpt-4o-mini', 'openai:gpt-4o-2024-08-06'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-06-oss-memory-shootout-lifecycle-lite-preregistration.md (frozen and approved 2026-10-06) names this pair, and its counted cell manifests run on the default',
  },
  'sealed confirmation reader and judge': {
    models: ['claude-sonnet-4-6', 'gpt-4o-2024-08-06'], kind: 'frozen-protocol',
    reason: 'sealed confirmation protocol: frozen request payloads and the official judge',
  },
  'pilot judge': { models: ['gpt-4o-2024-08-06'], kind: 'frozen-protocol', reason: "LongMemEval's official judge protocol" },
  'Cats 30-33 SkillOpt': {
    models: ['anthropic:claude-haiku-5-5', 'anthropic:claude-opus-5-5', 'anthropic:claude-haiku-5-5', 'anthropic:claude-sonnet-5-5', 'openai:gpt-6.1-sol'],
    kind: 'pending-move',
    reason: '2026-11-01, pending ledger wiring, no frontier SkillOpt suite runs planned: the Haiku 5.5 target and B-pre optimizer and the Sonnet 5.5 transfer end stay until Cats 30-33 open the budget ledger, count aborted runs as harness errors and size their caps for Opus 5.5 (GST-903)',
  },
  'memory-trust flag-rate agent and judge': {
    models: ['claude-sonnet-5-5', 'claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: "amendment 5 (2026-10-09) of docs/benchmarks/2026-10-07-memory-trust-preregistration.md names claude-sonnet-5-5 as the simulated user's agent and as the false-flag labeler",
  },
  'external-ideas wave A decision model': {
    models: ['claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-21-external-ideas-wave-a-preregistration.md decides the default flip on claude-sonnet-5-5, with gpt-6.1-sol and claude-opus-5-5 as secondary models',
  },
  'facts-absorb gate baseline': {
    models: ['anthropic:claude-sonnet-4-6'], kind: 'frozen-protocol',
    reason: "the preregistered baseline arm is gbrain's shipped facts extraction model (docs/benchmarks/2026-10-08-facts-extraction-model/PREREGISTRATION.md)",
  },
  'evidence-delivery E1 readers': {
    models: ['anthropic:claude-sonnet-4-6', 'openai:gpt-4o'], kind: 'frozen-protocol',
    reason: 'evidence-delivery E1 decision manifest: preregistered readers',
  },
  'N2 contradiction judge': {
    models: ['anthropic:claude-haiku-5-5'], kind: 'product-default-mirror',
    reason: "the N2 preregistration measures gbrain's contradiction judge with the model gbrain picks by default (TIER_DEFAULTS.utility); it moves when gbrain's default moves",
  },
  'harness dev lane BEAM judge': {
    models: ['gemini:gemini-3.5-flash'], kind: 'pinned-harness',
    reason: "the pinned agent-memory harness fixes BEAM's rubric judge to gemini-3.5-flash, and harness-cell.ts refuses a BEAM cell whose spec names another judge",
  },
  'ontology-sql BEAM protocol judge': {
    models: ['gemini-3.5-flash'], kind: 'pinned-harness',
    reason: "the ontology-sql BEAM lane runs as cells of the pinned agent-memory harness, which fixes BEAM's rubric judge to gemini-3.5-flash; per-row cross-family co-judges sit beside it (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md)",
  },
  'T0 counted readers': {
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-08-program-primary-preregistration.md ("Readers and settings") names these counted readers, and the T0-carrier preregistrations on its baseline (program-primary hard, D5 brief smoke, proactive brief dev and dev v2) reuse them; all have run and published their cells. A new T0 run amends its preregistration to Opus 5.5, GPT-6.1 Sol and particle-1, with particle-1 baseline cells first, before any cell runs (#292)',
  },
  'memory-trust counted models, utility-guard readers and Cat 37 judge': {
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol', 'claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-07-memory-trust-preregistration.md ("Models", amendment 1) names the counted models, the utility-guard readers and the Cat 37 claim-adoption judge, and its paid cells ran on 2026-10-08. A new run amends to Opus 5.5 and GPT-6.1 Sol first (the runner has no particle route), and its judge must leave the Claude family, because a Claude judge would grade Opus rows (GST-767)',
  },
  'Q1 scoreboard readers and anchor': {
    models: ['anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol', 'anthropic:claude-sonnet-5-5', 'anthropic:claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: "docs/benchmarks/2026-10-06-scoreboard-preregistration.md names Q1's three counted readers and its Sonnet 5.5 single-reader anchor; the campaign is sealed and published (amendment A25), so a new Q1 campaign amends its preregistration first",
  },
  'Cat 40 Hard models': {
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-6.1-sol', 'claude-sonnet-5-5', 'gpt-6-astra', 'claude-sonnet-5-5', 'gpt-6.1-sol'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/cat40-hard/PREREGISTRATION.md (frozen, freeze.json) names the Hard, calibration and memory-arm models (amendment A1)',
  },
  'Cat 40 next-confirm models': {
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.1-sol'], kind: 'frozen-protocol',
    reason: "the Cat 40 next confirmation (docs/benchmarks/2026-10-15-cat40-next-confirm) ran on these three models against the frozen Hard protocol",
  },
  'N14 paid models': {
    models: ['anthropic:claude-opus-5-5', 'anthropic:claude-sonnet-5-5', 'openai:gpt-6.1-sol'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-14-n14-large-page-fidelity-preregistration.md names the newest Opus, Sonnet and GPT of 2026-10-14 as its paid models, and its baseline and waves A to B4 (through 2026-10-25) ran on them; the next wave amends to Opus 5.5 and GPT-6.1 Sol first',
  },
  'pilot and evidence-brief confirmation models': {
    models: ['claude-sonnet-5-5', 'gpt-6.1-sol', 'claude-sonnet-5-5', 'gpt-6-luna', 'claude-haiku-5-5', 'claude-haiku-5-5'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-08-evidence-architecture-pilot-preregistration.md and docs/benchmarks/2026-10-08-evidence-brief-confirmation-preregistration.md name Sonnet 5.5 as the primary frontier reader and Haiku 5.5 (with Luna in the pilot) as the cheap brief builder and DIRECT reader, and both have run',
  },
  'budgeted-delivery E2 frontier readers': {
    models: ['anthropic:claude-sonnet-5-5', 'anthropic:claude-opus-5-5', 'openai:gpt-6.1-sol'], kind: 'frozen-protocol',
    reason: "docs/benchmarks/2026-10-09-gbrain-budgeted-delivery-e2-preregistration.md names the frontier reader check's readers; the readings are $0 over its published cells",
  },
  'P4 streaming model': {
    models: ['claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: 'the 2026-10-05 held-out program ran the P4 pressure and core gates on claude-sonnet-5-5 (docs/benchmarks/2026-10-05-heldout-program/p4.md)',
  },
  'P8 think model': {
    models: ['anthropic:claude-sonnet-5-5'], kind: 'frozen-protocol',
    reason: "the P8 held-out verdicts (docs/benchmarks/2026-10-05-heldout-verdicts/p8-quotes-heldout-2026-10-05.json) ran gbrain think on claude-sonnet-5-5, and the registry's P8 decision source reproduces them",
  },
  'facts-absorb gate candidate arms': {
    models: ['openai:gpt-6-luna', 'anthropic:claude-haiku-5-5'], kind: 'frozen-protocol',
    reason: 'docs/benchmarks/2026-10-08-facts-extraction-model/PREREGISTRATION.md names the newest cheap model of each family as the candidate extraction arms',
  },
  'N7 open-loop extractor': {
    models: ['anthropic:claude-sonnet-5-5'], kind: 'product-default-mirror',
    reason: "the N7 extractor-arm preregistration measures gbrain's default chat model (the gateway default); it moves when gbrain's default moves",
  },
};

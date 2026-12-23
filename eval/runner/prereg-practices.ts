/**
 * Eval-loop practices for new preregistrations.
 *
 * The org's eval-loop practices page (software-factory/evals/eval-loop-practices.md) asks every new plan to carry four
 * things before it spends: the decision each outcome changes (R97), a pilot per arm on at most a tenth of that arm's
 * budget (R111), a checked cross-family judge read per arm (R78) and, above $500 paid, one interim look at half the
 * units (R113). A quick look (R112) needs only its three-line plan.
 *
 * `checkPractices` runs in CI beside `checkOrder`. It reads structured fields on each registry entry and checks their
 * presence and minimal shape, never the meaning of prose. Entries and preregistration files that existed when this
 * check landed are listed in `docs/benchmarks/preregistrations-grandfathered.json` and keep the rules they were written
 * under. Every other entry is new: it carries a `registered` date on or after the cutoff and the fields below, and every
 * new preregistration file needs a registry entry. Cost never appears here: the paid tier is a band, not a figure (R79).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { SUSPENDED_SINCE, SUSPENSION_RULE, supersededModelProblem, suspendedModelProblem } from './model-defaults.ts';
import type { ManifestEntry, OrderProblem } from './prereg.ts';

export const PRACTICES_CUTOFF = '2026-11-19';
export const JUDGE_LABELS_RAISED_FROM = '2026-11-22';
export const GRANDFATHERED_PATH = 'docs/benchmarks/preregistrations-grandfathered.json';
export const TEMPLATE_PATH = 'docs/benchmarks/PREREGISTRATION-TEMPLATE.md';
export const PAID_TIERS = ['quick-look', 'under-500', 'over-500'] as const;
export const INTERIM_BOUNDS = ['obrien-fleming', 'futility-only'] as const;
export const MODEL_ROLES = ['under-test', 'judge', 'simulator', 'extractor', 'embedder', 'bridge', 'protocol-fixed', 'system-internal'] as const;
export const SETTLED_CALL = /^\s*(?:[-*]\s+)?(?:\*\*)?Settled call:(?:\*\*)?[ \t]*(.*)$/m;

const MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/^claude-/, 'anthropic'],
  [/^(gpt-|o\d|chatgpt-)/, 'openai'],
  [/^gemini-/, 'google'],
  [/^particle-/, 'particle'],
  [/^grok-/, 'xai'],
  [/^(muse-|llama-)/, 'meta'],
  [/^deepseek-/, 'deepseek'],
  [/^qwen/, 'alibaba'],
  [/^kimi-/, 'moonshot'],
  [/^glm-/, 'zai'],
];

export interface Grandfathered {
  ids: string[];
  unlisted_preregistrations: string[];
}

export type PracticeEntry = ManifestEntry & Record<string, unknown>;

/** Every Markdown file under docs/ whose name says it is a preregistration or a protocol, except the template. */
export function isPreregistrationFile(path: string): boolean {
  const lower = path.toLowerCase();
  if (!lower.startsWith('docs/') || !lower.endsWith('.md') || path === TEMPLATE_PATH) return false;
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  return name.includes('prereg') || name.endsWith('-protocol.md');
}

export function modelFamily(model: string): string | null {
  const bare = model.trim().toLowerCase().replace(/^[^:/]*[:/]/, '');
  return MODEL_FAMILIES.find(([pattern]) => pattern.test(bare))?.[1] ?? null;
}

export function loadGrandfathered(root = process.cwd()): Grandfathered {
  return JSON.parse(readFileSync(join(root, GRANDFATHERED_PATH), 'utf8')) as Grandfathered;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function missingText(obj: Record<string, unknown>, keys: string[]): string[] {
  return keys.filter(k => !isText(obj[k]));
}

function checkDecision(decision: unknown): string[] {
  if (!Array.isArray(decision) || decision.length < 2) {
    return ['decision must list at least two outcomes as [{ "if": "<outcome>", "then": "<what we do differently>" }] (R97)'];
  }
  return decision.flatMap((d, i) =>
    isObject(d) && missingText(d, ['if', 'then']).length === 0 ? [] : [`decision[${i}] needs non-empty "if" and "then"`],
  );
}

function checkPilots(arms: unknown, pilots: unknown): string[] {
  if (!Array.isArray(arms) || arms.length === 0 || !arms.every(isText)) return ['arms must list every arm by name'];
  if (new Set(arms).size !== arms.length) return ['arms has duplicate names'];
  if (!Array.isArray(pilots)) return ['pilots must list one pilot per arm (R111)'];
  const problems: string[] = [];
  const piloted = new Set<string>();
  pilots.forEach((p, i) => {
    if (!isObject(p)) {
      problems.push(`pilots[${i}] must be an object`);
      return;
    }
    if (!isText(p.arm) || !arms.includes(p.arm)) problems.push(`pilots[${i}].arm must name one of arms`);
    else if (piloted.has(p.arm)) problems.push(`pilots[${i}] pilots ${p.arm} twice`);
    else piloted.add(p.arm);
    const f = p.max_budget_fraction;
    if (typeof f !== 'number' || !(f > 0 && f <= 0.1)) problems.push(`pilots[${i}].max_budget_fraction must be above 0 and at most 0.1 of the arm's budget`);
    for (const k of missingText(p, ['part_under_test_ran', 'judge_passes', 'units_supplied_at_rate'])) {
      problems.push(`pilots[${i}].${k} must say how the pilot shows it`);
    }
  });
  for (const arm of arms) if (!piloted.has(arm)) problems.push(`arm ${arm} has no pilot (R111)`);
  return problems;
}

/** Labelled outputs a model judge is checked on before its numbers count: 100 for plans frozen on or after JUDGE_LABELS_RAISED_FROM, 40 before (R78). */
export function judgeLabelMinimum(registered: unknown): number {
  return isText(registered) && registered >= JUDGE_LABELS_RAISED_FROM ? 100 : 40;
}

function checkJudge(judge: unknown, registered: unknown): string[] {
  if (!isObject(judge)) return ['judge_check is required: { "model_judge": false, "reason": "..." } or { "judges": [...], "read_per_arm": true } (R78)'];
  if (judge.model_judge === false) return isText(judge.reason) ? [] : ['judge_check.reason must say why no model judge is used'];
  const problems: string[] = [];
  const minLabels = judgeLabelMinimum(registered);
  if (!Array.isArray(judge.judges) || judge.judges.length === 0) problems.push('judge_check.judges must list each model judge');
  if (judge.read_per_arm !== true) problems.push('judge_check.read_per_arm must be true: the judge\'s errors are read per arm, not pooled (R78)');
  (Array.isArray(judge.judges) ? judge.judges : []).forEach((j: unknown, i: number) => {
    if (!isObject(j)) {
      problems.push(`judge_check.judges[${i}] must be an object`);
      return;
    }
    const family = isText(j.model) ? modelFamily(j.model) : null;
    if (!isText(j.model)) problems.push(`judge_check.judges[${i}].model is required`);
    else if (!family) problems.push(`judge_check.judges[${i}].model ${j.model} has no known family; add it to MODEL_FAMILIES in eval/runner/prereg-practices.ts`);
    else if (family === 'particle') problems.push(`judge_check.judges[${i}]: particle-1 never judges a counted cell`);
    if (!Number.isInteger(j.labelled_outputs) || (j.labelled_outputs as number) < minLabels) problems.push(`judge_check.judges[${i}].labelled_outputs must be at least ${minLabels} (R78)`);
    if (typeof j.kappa_min !== 'number' || j.kappa_min < 0.6 || j.kappa_min > 1) problems.push(`judge_check.judges[${i}].kappa_min must be at least 0.6 (R78)`);
    if (!Array.isArray(j.grades) || j.grades.length === 0 || !j.grades.every(isText)) {
      problems.push(`judge_check.judges[${i}].grades must list the models whose outputs it scores`);
      return;
    }
    for (const graded of j.grades as string[]) {
      const gradedFamily = modelFamily(graded);
      if (!gradedFamily) problems.push(`judge_check.judges[${i}].grades: ${graded} has no known family; add it to MODEL_FAMILIES in eval/runner/prereg-practices.ts`);
      else if (family && gradedFamily === family) problems.push(`judge_check.judges[${i}]: ${j.model} grades its own family's model ${graded}; use a cross-family judge (R78)`);
    }
  });
  return problems;
}

/**
 * From SUSPENDED_SINCE every entry lists the models it runs, each with its role, and none may be a suspended model
 * except a compared system's shipped default (`system-internal`, naming the system), which is tested as shipped.
 */
export function checkModels(entry: PracticeEntry): string[] {
  if (!isText(entry.registered) || entry.registered < SUSPENDED_SINCE) return [];
  const models = entry.models;
  if (!Array.isArray(models) || models.length === 0) {
    return [`models must list every model the campaign runs as [{ "model": "<id>", "role": "<${MODEL_ROLES.join('|')}>" }], so the ${SUSPENDED_SINCE} suspension can be checked`];
  }
  const problems: string[] = [];
  models.forEach((m, i) => {
    if (!isObject(m) || !isText(m.model)) {
      problems.push(`models[${i}].model is required`);
      return;
    }
    if (!MODEL_ROLES.includes(m.role as (typeof MODEL_ROLES)[number])) problems.push(`models[${i}].role must be one of ${MODEL_ROLES.join(', ')}`);
    if (m.role === 'system-internal') {
      if (!isText(m.system)) problems.push(`models[${i}].system must name the compared system that ships ${m.model} as its default`);
      return;
    }
    const suspended = suspendedModelProblem(m.model);
    if (suspended) problems.push(`models[${i}]: ${suspended}`);
  });
  const judges = isObject(entry.judge_check) && Array.isArray(entry.judge_check.judges) ? entry.judge_check.judges : [];
  judges.forEach((j: unknown, i: number) => {
    if (!isObject(j)) return;
    for (const model of [j.model, ...(Array.isArray(j.grades) ? j.grades : [])]) {
      if (isText(model) && suspendedModelProblem(model)) problems.push(`judge_check.judges[${i}]: ${model}: ${SUSPENSION_RULE}`);
    }
  });
  return problems;
}

/** From this date a new campaign's models are the newest of each family (Garry, 2026-12-23). */
export const NEWEST_SINCE = '2026-12-23';

/**
 * The models of an entry registered from NEWEST_SINCE on that are not on the newest list. A compared system's own
 * default is not judged here. These only warn (docs/warn-only-checks.json,
 * `newest-models`): a new model can come out while a campaign runs.
 */
export function outdatedModels(entry: PracticeEntry): string[] {
  if (!isText(entry.registered) || entry.registered < NEWEST_SINCE || !Array.isArray(entry.models)) return [];
  return entry.models.flatMap((m: unknown) => {
    if (!isObject(m) || !isText(m.model) || m.role === 'system-internal') return [];
    const problem = supersededModelProblem(m.model);
    return problem ? [`${problem}; a new campaign uses the newest`] : [];
  });
}

function checkInterim(tier: string, look: unknown): string[] {
  if (isObject(look) && 'not_required' in look) {
    if (tier === 'over-500') return ['interim_look is required above $500 paid: one look at half the units (R113)'];
    return isText(look.not_required) ? [] : ['interim_look.not_required must give the reason'];
  }
  if (!isObject(look)) {
    return [tier === 'over-500'
      ? 'interim_look is required above $500 paid: { "at_units_fraction": 0.5, "bounds": "obrien-fleming", "alpha": <the plan\'s alpha>, "futility_stop": "..." } (R113)'
      : 'interim_look must be a planned look or { "not_required": "<reason>" }'];
  }
  const problems: string[] = [];
  if (look.at_units_fraction !== 0.5) problems.push('interim_look.at_units_fraction must be 0.5: one look at half the units (R113)');
  const allowedBounds: readonly string[] = tier === 'over-500' ? ['obrien-fleming'] : INTERIM_BOUNDS;
  if (typeof look.bounds !== 'string' || !allowedBounds.includes(look.bounds)) {
    problems.push(tier === 'over-500'
      ? 'interim_look.bounds must be "obrien-fleming" for over-500 plans (R113)'
      : 'interim_look.bounds must be "obrien-fleming" or "futility-only" (R113)');
  }
  if (typeof look.alpha !== 'number' || !(look.alpha > 0 && look.alpha < 0.5)) problems.push('interim_look.alpha must be the plan\'s own alpha, above 0 and below 0.5 (R113)');
  if (!isText(look.futility_stop)) problems.push('interim_look.futility_stop must state the futility rule (R113)');
  return problems;
}

function checkResultsPage(entry: PracticeEntry, required: boolean, cwd: string): string[] {
  const page = entry.results_page;
  if (page === undefined && !required) return [];
  if (!isText(page) || !page.endsWith('.md')) return ['results_page must name the Markdown results page'];
  if (!entry.results.some(glob => new Bun.Glob(glob).match(page))) return [`results_page ${page} must match one of the results globs`];
  if (!existsSync(join(cwd, page))) return [];
  const line = readFileSync(join(cwd, page), 'utf8').match(SETTLED_CALL);
  if (!line || !isText(line[1])) return [`${page} needs one line "Settled call: <the ship-or-kill call this result settled, or none>"`];
  if (/\$\s?\d/.test(line[1])) return [`${page}: the settled-call line names a cost; cost goes in the private ledger, not the repo (R79)`];
  return [];
}

export const STAGE0_TRANSCRIPT_AUDIT_SCHEMA = 'gbrain-evals/stage0-transcript-audit/v1' as const;
export const STAGE0_AUDIT_DEFAULT_MAX_SAMPLES = 10;
export const STAGE0_AUDIT_MIN_TARGET_SAMPLES = 5;

export type Stage0SignalKind =
  | 'infra_error'
  | 'regressive_flip'
  | 'unexpected_pass'
  | 'failed_trial'
  | 'passing_sample';

export type Stage0AuditDisposition =
  | 'pending'
  | 'grader_bug'
  | 'grader_exploit'
  | 'infra_issue'
  | 'valid_model_failure'
  | 'valid_pass';

export interface Stage0AuditChecklistItem {
  trial_id: string;
  task_id: string;
  arm: string;
  model: string | null;
  signals: Stage0SignalKind[];
  priority_score: number;
  binary_pass: boolean;
  partial_score: number | null;
  infra_error: boolean;
  regressive_flip_count: number;
  unexpected_pass: boolean;
  error_summary: string | null;
  transcript_excerpt: string | null;
  transcript_path: string | null;
  reviewed: boolean;
  disposition: Stage0AuditDisposition;
  notes: string;
}

export interface Stage0AuditGateChecks {
  no_grader_false_rejections: boolean;
  no_grader_exploits: boolean;
  treatment_activation_verified: boolean;
  no_truncation_or_runaway_loops: boolean;
}

export interface Stage0TranscriptAuditJson {
  schema: typeof STAGE0_TRANSCRIPT_AUDIT_SCHEMA;
  run_id: string;
  created_at: string;
  total_trials: number;
  signal_trial_count: number;
  selected_count: number;
  max_samples: number;
  signal_counts: {
    infra_error: number;
    regressive_flip: number;
    unexpected_pass: number;
    failed_trial: number;
    passing_sample?: number;
  };
  gate_checks: Stage0AuditGateChecks;
  audit_completed: boolean;
  auditor: string | null;
  items: Stage0AuditChecklistItem[];
}

export interface Stage0AuditReadinessOptions {
  /** Minimum reviewed high-signal items required when signal trials exist (1..10; floor is min(option, signal_trial_count), never lowered by max_samples; default 5). */
  min_reviewed_when_signals_exist?: number;
  /** Require non-empty auditor name (default true). */
  require_auditor?: boolean;
  /** Block scaling when any audited item has disposition grader_bug or grader_exploit (default true). */
  block_on_grader_defects?: boolean;
  /** Optional expected Stage-0 run_id binding: when provided, audit.run_id must match exactly. */
  expected_run_id?: string;
}

export interface Stage0AuditReadinessResult {
  ready: boolean;
  problems: string[];
  selected_count: number;
  reviewed_count: number;
  unresolved_grader_defects: number;
}

const AUDIT_MACHINE_PATH_RE =
  /(?:(?:^|[\s"'\x60=(:,\[])|[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?)(?:\/home\/[^/\s"'\x60<>):,\]]+\/|\/Users\/[^/\s"'\x60<>):,\]]+\/|\/root\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|\/workspace\/|~\/\.capy\/|\/?[A-Za-z]:[\\/]Users[\\/])/;

const REDACT_HOME_UNIX_RE =
  /(?:[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?|(?<![A-Za-z0-9_./-]))\/(?:home|Users)\/[^/\s"'\x60<>):,\]]+(?=\/|[\s"'\x60<>):,\]]|$)/g;
const REDACT_ROOT_UNIX_RE =
  /(?:[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?|(?<![A-Za-z0-9_./-]))\/root(?=\/|[\s"'\x60<>):,\]]|$)/g;
const REDACT_TMP_UNIX_RE =
  /(?:[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?|(?<![A-Za-z0-9_./-]))\/(?:private\/var\/folders\/[^\s"'\x60<>):,\]]+|private\/var|var\/folders\/[^\s"'\x60<>):,\]]+|tmp)(?=\/|[\s"'\x60<>):,\]]|$)/g;
const REDACT_WORKSPACE_RE =
  /(?:[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?|(?<![A-Za-z0-9_./-]))\/workspace\/(?:[^/\s"'\x60<>):,\]]+\/)?/g;
const REDACT_CAPY_WORK_RE = /~\/\.capy\/work\//g;
const REDACT_CAPY_DIR_RE = /~\/\.capy\//g;
const REDACT_WIN_HOME_RE =
  /(?:[Ff][Ii][Ll][Ee]:\/\/(?:[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt])?\/?|(?<![A-Za-z0-9_]))[A-Za-z]:[\\/]Users[\\/][^\\/\s"'\x60<>):,\]]+/g;
const REDACT_URL_CRED_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"']+):([^/\s@"']+)@/gi;
const REDACT_PEM_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const REDACT_BEARER_RE =
  /(?<![A-Za-z0-9_-])(Bearer|Basic)\s+(?!\[REDACTED\])(?=[A-Za-z0-9._~+/=-]*(?:[\d._~+/=-]|[a-z][A-Z]|[A-Z]{2,}[a-z]))[A-Za-z0-9._~+/=-]{8,}/g;
const REDACT_TOKEN_PREFIX_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|pa-[A-Za-z0-9_-]{20,}|AQ\.[0-9A-Za-z_-][0-9A-Za-z_.-]{19,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16})\b/g;

// Anchored linear-time KV secret patterns (single prefix quantifier -> O(N), zero backtracking):
// 1) Escaped JSON quotes inside serialized strings: \"password\": \"...\"
const REDACT_ESCAPED_JSON_SECRET_RE =
  /(?<![A-Za-z0-9_.-])(\\"[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)\\"\s*[:=]\s*\\")(?:\\\\.|[^"\\])*(\\")/gi;
// 2) Double-quoted values (permits apostrophes inside double-quoted credentials)
const REDACT_DQUOTED_SECRET_RE =
  /(?<![A-Za-z0-9_.-])((?:"|')?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)(?:"|')?\s*[:=]\s*")((?:\\.|[^"\\])*)(")/gi;
// 3) Single-quoted values (permits double quotes inside single-quoted credentials)
const REDACT_SQUOTED_SECRET_RE =
  /(?<![A-Za-z0-9_.-])((?:"|')?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)(?:"|')?\s*[:=]\s*')((?:\\.|[^'\\])*)(')/gi;
// 4) Unquoted Authorization / Proxy-Authorization headers (redacts entire scheme + credential value)
const REDACT_AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_.-])((?:"|'|\\")?(?:proxy-)?authorization(?:"|'|\\")?\s*[:=]\s*)(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',;}{)\]]))[^\s"',;}{)\]][^\r\n"',;}{)\]]*/gi;
// 5) Unquoted Cookie / Set-Cookie headers (redacts entire semicolon-delimited cookie value across pairs)
const REDACT_COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_.-])((?:"|'|\\")?[A-Za-z0-9_.-]*cookie(?:"|'|\\")?\s*[:=]\s*)(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',}{)\]]))[^\s"',}{)\]][^\r\n"',}{)\]]*/gi;
// 6) Unquoted key=value or Header: value (matches *_key/*-key, cookie, and optional quoted keys; preserves plural *_tokens)
const REDACT_UNQUOTED_SECRET_RE =
  /(?<![A-Za-z0-9_.-])((?:"|'|\\")?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)(?:"|'|\\")?\s*[:=]\s*)(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\s"',;}{)\]]))([^\s"',;}{)\]]+)/gi;
const TRAILING_PARTIAL_REDACT_MARKER_RE = /\[(?:R(?:E(?:D(?:A(?:C(?:T(?:E(?:D(?:_(?:K(?:E(?:Y)?)?)?)?)?)?)?)?)?)?)?)?$/;
const TRAILING_DANGLING_SECRET_KEY_RE =
  /(?<![A-Za-z0-9_.-])(?:"|'|\\")?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)(?:"|'|\\")?\s*[:=]\s*$/i;

/** Redact credentials and machine-local paths from audit excerpts before persisting to JSON/Markdown. */
export function redactAuditText(raw: string, maxLength = 400): string {
  let out = raw
    .replace(REDACT_PEM_KEY_RE, '[REDACTED_KEY]')
    .replace(REDACT_URL_CRED_RE, '$1[REDACTED]@')
    .replace(REDACT_ESCAPED_JSON_SECRET_RE, '$1[REDACTED]$2')
    .replace(REDACT_DQUOTED_SECRET_RE, '$1[REDACTED]$3')
    .replace(REDACT_SQUOTED_SECRET_RE, '$1[REDACTED]$3')
    .replace(REDACT_AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(REDACT_COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(REDACT_BEARER_RE, '$1 [REDACTED]')
    .replace(REDACT_TOKEN_PREFIX_RE, '[REDACTED_KEY]')
    .replace(REDACT_UNQUOTED_SECRET_RE, '$1[REDACTED]')
    .replace(REDACT_WIN_HOME_RE, '~')
    .replace(REDACT_WORKSPACE_RE, '')
    .replace(REDACT_HOME_UNIX_RE, '~')
    .replace(REDACT_ROOT_UNIX_RE, '~')
    .replace(REDACT_CAPY_WORK_RE, '<work>/')
    .replace(REDACT_CAPY_DIR_RE, '<capy>/')
    .replace(REDACT_TMP_UNIX_RE, '<tmp>')
    .replace(/((?<![A-Za-z0-9_.-])(?:"|'|\\")?[A-Za-z0-9_.-]*cookie(?:"|'|\\")?\s*[:=]\s*\[REDACTED(?:_KEY)?\])[ \t]*[\r\n]+(?=\s*\S)/gi, '$1, ')
    .replace(/(\[REDACTED\])[ \t]*[\r\n]+(?=\s*\S)/g, '$1; ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (out.length > maxLength) {
    let cut = out.slice(0, Math.max(0, maxLength - 3));
    cut = cut.replace(TRAILING_PARTIAL_REDACT_MARKER_RE, '').trimEnd();
    cut = cut.replace(TRAILING_DANGLING_SECRET_KEY_RE, '').trimEnd();
    out = cut + '...';
  }
  return out;
}

const AUDIT_RAW_SECRET_CHECKS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"']+):([^/\s@"']+)@/i,
  /(?<![A-Za-z0-9_-])(?:Bearer|Basic)[ \t]+(?!\[REDACTED\])(?=[A-Za-z0-9._~+/=-]*(?:[\d._~+/=-]|[a-z][A-Z]|[A-Z]{2,}[a-z]))[A-Za-z0-9._~+/=-]{8,}/,
  /\b(?:sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|pa-[A-Za-z0-9_-]{20,}|AQ\.[0-9A-Za-z_-][0-9A-Za-z_.-]{19,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16})\b/,
  /(?<![A-Za-z0-9_.-])(?:"|'|\\")?(?:proxy-)?authorization(?:"|'|\\")?[ \t]*[:=][ \t]*(?:"|'|\\")?(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',;}{)\]]))(?!Bearer[ \t]+\[REDACTED\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',;}{)\]]))(?!Basic[ \t]+\[REDACTED\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',;}{)\]]))(?!\\")[^\s"',;}{)\]][^\r\n"',;}{)\]]*/i,
  /(?<![A-Za-z0-9_.-])(?:"|'|\\")?[A-Za-z0-9_.-]*cookie(?:"|'|\\")?[ \t]*[:=][ \t]*(?:"|'|\\")?(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\r\n"',}{)\]]))(?!\\")[^\s"',}{)\]][^\r\n"',}{)\]]*/i,
  /(?<![A-Za-z0-9_.-])(?:"|'|\\")?[A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?key)?|token|password|passwd|auth[_-]?key|authorization|cookie|[_-]key)(?:"|'|\\")?[ \t]*[:=][ \t]*(?:"|'|\\")?(?!\[REDACTED(?:_KEY)?\](?:$|\\"|\.\.\.(?:$|[\r\n])|[\s"',;}{)\]]))(?!\\")[^\s"',;}{)\]]+/i,
];

function hasUnredactedSecret(text: string): boolean {
  return AUDIT_RAW_SECRET_CHECKS.some(re => re.test(text));
}

/** Check whether an identifier or free-text string contains a machine-local path or unredacted credential. */
export function hasAuditSensitiveContent(text: string): { machine_path: boolean; secret: boolean } {
  return {
    machine_path: AUDIT_MACHINE_PATH_RE.test(text),
    secret: hasUnredactedSecret(text),
  };
}

const VALID_STAGE0_DISPOSITIONS = new Set<Stage0AuditDisposition>([
  'pending',
  'grader_bug',
  'grader_exploit',
  'infra_issue',
  'valid_model_failure',
  'valid_pass',
]);

const VALID_STAGE0_SIGNALS = new Set<Stage0SignalKind>([
  'infra_error',
  'regressive_flip',
  'unexpected_pass',
  'failed_trial',
  'passing_sample',
]);

const ALLOWED_STAGE0_AUDIT_KEYS = new Set([
  'schema',
  'run_id',
  'created_at',
  'total_trials',
  'signal_trial_count',
  'selected_count',
  'max_samples',
  'signal_counts',
  'gate_checks',
  'audit_completed',
  'auditor',
  'items',
]);

const ALLOWED_STAGE0_SIGNAL_COUNT_KEYS = new Set([
  'infra_error',
  'regressive_flip',
  'unexpected_pass',
  'failed_trial',
  'passing_sample',
]);

const ALLOWED_STAGE0_GATE_CHECK_KEYS = new Set([
  'no_grader_false_rejections',
  'no_grader_exploits',
  'treatment_activation_verified',
  'no_truncation_or_runaway_loops',
]);

const ALLOWED_STAGE0_ITEM_KEYS = new Set([
  'trial_id',
  'task_id',
  'arm',
  'model',
  'signals',
  'priority_score',
  'binary_pass',
  'partial_score',
  'infra_error',
  'regressive_flip_count',
  'unexpected_pass',
  'error_summary',
  'transcript_excerpt',
  'transcript_path',
  'reviewed',
  'disposition',
  'notes',
]);

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function safeAuditKeyLabel(key: string): string {
  return AUDIT_MACHINE_PATH_RE.test(key) || hasUnredactedSecret(key) ? '[redacted-key]' : JSON.stringify(key);
}

/**
 * Pre-counted wave launch check verifying a Stage-0 transcript audit is complete,
 * non-empty, redacted (no machine paths or credentials), and free of unresolved
 * grader defects before scaling past Stage-0.
 */
export function checkStage0TranscriptAuditReady(
  audit: unknown,
  options: Stage0AuditReadinessOptions = {},
): Stage0AuditReadinessResult {
  const problems: string[] = [];
  if (!isObject(audit)) {
    return {
      ready: false,
      problems: ['stage0 transcript audit must be a JSON object'],
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }

  for (const key of Object.keys(audit)) {
    if (!ALLOWED_STAGE0_AUDIT_KEYS.has(key)) {
      problems.push('stage0 transcript audit contains undeclared key ' + safeAuditKeyLabel(key));
    }
  }

  const minTarget = options.min_reviewed_when_signals_exist ?? STAGE0_AUDIT_MIN_TARGET_SAMPLES;
  if (!Number.isInteger(minTarget) || minTarget < 1 || minTarget > STAGE0_AUDIT_DEFAULT_MAX_SAMPLES) {
    problems.push('min_reviewed_when_signals_exist must be an integer in [1, ' + STAGE0_AUDIT_DEFAULT_MAX_SAMPLES + ']');
  }

  if (audit.schema !== STAGE0_TRANSCRIPT_AUDIT_SCHEMA) {
    problems.push('stage0 transcript audit schema must be "' + STAGE0_TRANSCRIPT_AUDIT_SCHEMA + '"');
  }
  if (typeof audit.run_id !== 'string' || audit.run_id.trim() === '') {
    problems.push('stage0 transcript audit run_id is required');
  } else {
    if (AUDIT_MACHINE_PATH_RE.test(audit.run_id)) {
      problems.push('stage0 transcript audit run_id contains an unredacted machine-local path');
    }
    if (hasUnredactedSecret(audit.run_id)) {
      problems.push('stage0 transcript audit run_id contains an unredacted credential');
    }
    if (options.expected_run_id !== undefined && audit.run_id !== options.expected_run_id) {
      problems.push('stage0 transcript audit run_id does not match expected_run_id');
    }
  }

  if (audit.created_at !== undefined) {
    if (typeof audit.created_at !== 'string') {
      problems.push('created_at must be a string when present');
    } else {
      if (AUDIT_MACHINE_PATH_RE.test(audit.created_at)) {
        problems.push('created_at contains an unredacted machine-local path');
      }
      if (hasUnredactedSecret(audit.created_at)) {
        problems.push('created_at contains an unredacted credential');
      }
    }
  }

  if (!isNonNegInt(audit.total_trials)) {
    problems.push('total_trials must be a non-negative integer');
  } else if (audit.total_trials < 1) {
    problems.push('total_trials must be >= 1: an empty Stage-0 run cannot unlock a counted wave');
  }
  if (!isNonNegInt(audit.signal_trial_count)) problems.push('signal_trial_count must be a non-negative integer');
  if (!isNonNegInt(audit.selected_count)) problems.push('selected_count must be a non-negative integer');
  if (isNonNegInt(audit.total_trials) && isNonNegInt(audit.signal_trial_count) && audit.signal_trial_count > audit.total_trials) {
    problems.push('signal_trial_count cannot exceed total_trials');
  }
  if (
    !isNonNegInt(audit.max_samples) ||
    (audit.max_samples as number) < 1 ||
    (audit.max_samples as number) > STAGE0_AUDIT_DEFAULT_MAX_SAMPLES
  ) {
    problems.push('max_samples must be an integer in [1, ' + STAGE0_AUDIT_DEFAULT_MAX_SAMPLES + ']');
  }

  const signalCounts = audit.signal_counts;
  let declaredPassingSamples = 0;
  if (!isObject(signalCounts)) {
    problems.push('signal_counts object is required');
  } else {
    for (const key of Object.keys(signalCounts)) {
      if (!ALLOWED_STAGE0_SIGNAL_COUNT_KEYS.has(key)) {
        problems.push('signal_counts contains undeclared key ' + safeAuditKeyLabel(key));
      }
    }
    let bucketSum = 0;
    let allBucketsValid = true;
    for (const key of ['infra_error', 'regressive_flip', 'unexpected_pass', 'failed_trial'] as const) {
      const val = signalCounts[key];
      if (!isNonNegInt(val)) {
        problems.push('signal_counts.' + key + ' must be a non-negative integer');
        allBucketsValid = false;
      } else {
        bucketSum += val;
        if (isNonNegInt(audit.signal_trial_count) && val > audit.signal_trial_count) {
          problems.push('signal_counts.' + key + ' (' + val + ') cannot exceed signal_trial_count (' + audit.signal_trial_count + ')');
        }
        if (isNonNegInt(audit.total_trials) && val > audit.total_trials) {
          problems.push('signal_counts.' + key + ' (' + val + ') cannot exceed total_trials (' + audit.total_trials + ')');
        }
      }
    }
    if (allBucketsValid && isNonNegInt(audit.signal_trial_count) && bucketSum < audit.signal_trial_count) {
      problems.push('sum of signal_counts (' + bucketSum + ') cannot be less than signal_trial_count (' + audit.signal_trial_count + ')');
    }
    if (signalCounts.passing_sample !== undefined) {
      if (!isNonNegInt(signalCounts.passing_sample)) {
        problems.push('signal_counts.passing_sample must be a non-negative integer');
      } else {
        declaredPassingSamples = signalCounts.passing_sample;
        if (
          isNonNegInt(audit.total_trials) &&
          isNonNegInt(audit.signal_trial_count) &&
          declaredPassingSamples > audit.total_trials - audit.signal_trial_count
        ) {
          problems.push('signal_counts.passing_sample cannot exceed non-signal passing trials');
        }
      }
    }
  }

  if (
    isNonNegInt(audit.signal_trial_count) &&
    isNonNegInt(audit.selected_count) &&
    audit.selected_count > audit.signal_trial_count + declaredPassingSamples
  ) {
    problems.push(
      declaredPassingSamples > 0
        ? 'selected_count cannot exceed signal_trial_count + signal_counts.passing_sample'
        : 'selected_count cannot exceed signal_trial_count',
    );
  }

  if (audit.audit_completed !== true) {
    problems.push('audit_completed must be true before launching a counted wave');
  }
  if (audit.auditor !== undefined && audit.auditor !== null && typeof audit.auditor !== 'string') {
    problems.push('auditor must be a string or null');
  } else if ((options.require_auditor ?? true) && (typeof audit.auditor !== 'string' || audit.auditor.trim() === '')) {
    problems.push('auditor must name who completed the Stage-0 transcript audit');
  } else if (typeof audit.auditor === 'string') {
    if (AUDIT_MACHINE_PATH_RE.test(audit.auditor)) problems.push('auditor contains an unredacted machine-local path');
    if (hasUnredactedSecret(audit.auditor)) problems.push('auditor contains an unredacted credential');
  }

  const gateChecks = audit.gate_checks;
  if (!isObject(gateChecks)) {
    problems.push('gate_checks object is required');
  } else {
    for (const key of Object.keys(gateChecks)) {
      if (!ALLOWED_STAGE0_GATE_CHECK_KEYS.has(key)) {
        problems.push('gate_checks contains undeclared key ' + safeAuditKeyLabel(key));
      }
    }
    for (const key of [
      'no_grader_false_rejections',
      'no_grader_exploits',
      'treatment_activation_verified',
      'no_truncation_or_runaway_loops',
    ] as const) {
      if (gateChecks[key] !== true) {
        problems.push('gate_checks.' + key + ' must be true before scaling past Stage-0');
      }
    }
  }

  if (!Array.isArray(audit.items)) {
    problems.push('items must be an array');
    return {
      ready: false,
      problems,
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }

  const items = audit.items as unknown[];
  if (isNonNegInt(audit.selected_count) && items.length !== audit.selected_count) {
    problems.push('selected_count (' + audit.selected_count + ') does not match items.length (' + items.length + ')');
  }
  if (isNonNegInt(audit.max_samples) && items.length > audit.max_samples) {
    problems.push('items.length (' + items.length + ') exceeds max_samples (' + audit.max_samples + ')');
  }

  const blockOnDefects = options.block_on_grader_defects ?? true;
  let reviewedCount = 0;
  let graderDefects = 0;
  let passingSampleItemCount = 0;
  const seenAuditTrialIds = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isObject(item) || typeof item.trial_id !== 'string' || item.trial_id.trim() === '') {
      problems.push('items[' + i + '] must be an object with non-empty trial_id');
      continue;
    }
    const idSensitive = AUDIT_MACHINE_PATH_RE.test(item.trial_id) || hasUnredactedSecret(item.trial_id);
    const itemLabel = idSensitive ? 'items[' + i + ']' : 'items[' + i + '] (' + item.trial_id + ')';
    for (const key of Object.keys(item)) {
      if (!ALLOWED_STAGE0_ITEM_KEYS.has(key)) {
        problems.push(itemLabel + ' contains undeclared key ' + safeAuditKeyLabel(key));
      }
    }
    if (seenAuditTrialIds.has(item.trial_id)) {
      problems.push(itemLabel + ' duplicates an earlier audited trial_id');
    } else {
      seenAuditTrialIds.add(item.trial_id);
    }
    let evidenceValid = true;
    if (typeof item.task_id !== 'string' || item.task_id.trim() === '') {
      problems.push(itemLabel + '.task_id must be a non-empty string');
      evidenceValid = false;
    }
    if (typeof item.arm !== 'string' || item.arm.trim() === '') {
      problems.push(itemLabel + '.arm must be a non-empty string');
      evidenceValid = false;
    }
    if (typeof item.binary_pass !== 'boolean') {
      problems.push(itemLabel + '.binary_pass must be boolean');
      evidenceValid = false;
    }
    if (
      !Array.isArray(item.signals) ||
      item.signals.length === 0 ||
      !item.signals.every(s => typeof s === 'string' && VALID_STAGE0_SIGNALS.has(s as Stage0SignalKind))
    ) {
      problems.push(itemLabel + '.signals must be a non-empty array of valid signal kinds');
      evidenceValid = false;
    } else if (item.signals.includes('passing_sample')) {
      passingSampleItemCount += 1;
      const hasFlip = typeof item.regressive_flip_count === 'number' && item.regressive_flip_count > 0;
      if (item.signals.length !== 1 || item.binary_pass !== true || item.infra_error === true || item.unexpected_pass === true || hasFlip) {
        problems.push(itemLabel + ' with passing_sample signal must be a clean passing trial');
        evidenceValid = false;
      }
    } else {
      if (item.signals.includes('failed_trial') && item.binary_pass !== false) {
        problems.push(itemLabel + ' with failed_trial signal must have binary_pass === false');
        evidenceValid = false;
      }
      if (item.signals.includes('infra_error') && item.infra_error !== true) {
        problems.push(itemLabel + ' with infra_error signal must have infra_error === true');
        evidenceValid = false;
      }
      if (item.signals.includes('regressive_flip') && !(isNonNegInt(item.regressive_flip_count) && item.regressive_flip_count > 0)) {
        problems.push(itemLabel + ' with regressive_flip signal must have regressive_flip_count > 0');
        evidenceValid = false;
      }
      if (item.signals.includes('unexpected_pass') && item.unexpected_pass !== true) {
        problems.push(itemLabel + ' with unexpected_pass signal must have unexpected_pass === true');
        evidenceValid = false;
      }
    }
    if (item.priority_score !== undefined && (typeof item.priority_score !== 'number' || !Number.isFinite(item.priority_score))) {
      problems.push(itemLabel + '.priority_score must be a finite number');
    }
    if (
      item.partial_score !== undefined &&
      item.partial_score !== null &&
      (typeof item.partial_score !== 'number' || !Number.isFinite(item.partial_score) || item.partial_score < 0 || item.partial_score > 1)
    ) {
      problems.push(itemLabel + '.partial_score must be a finite number in [0, 1] or null');
    }
    if (item.infra_error !== undefined && typeof item.infra_error !== 'boolean') {
      problems.push(itemLabel + '.infra_error must be boolean');
    }
    if (item.regressive_flip_count !== undefined && !isNonNegInt(item.regressive_flip_count)) {
      problems.push(itemLabel + '.regressive_flip_count must be a non-negative integer');
    }
    if (item.unexpected_pass !== undefined && typeof item.unexpected_pass !== 'boolean') {
      problems.push(itemLabel + '.unexpected_pass must be boolean');
    }
    const disp = item.disposition as Stage0AuditDisposition;
    if (!VALID_STAGE0_DISPOSITIONS.has(disp)) {
      problems.push(itemLabel + ' has invalid disposition');
    }
    if (evidenceValid && item.reviewed === true && disp !== 'pending' && VALID_STAGE0_DISPOSITIONS.has(disp)) {
      reviewedCount += 1;
    } else if (item.reviewed !== true || disp === 'pending' || !VALID_STAGE0_DISPOSITIONS.has(disp)) {
      problems.push(itemLabel + ' is not yet reviewed with a non-pending disposition');
    }
    if (disp === 'grader_bug' || disp === 'grader_exploit') {
      graderDefects += 1;
      if (blockOnDefects) {
        problems.push(
          itemLabel + ' flagged ' + disp + ': fix grader defect and rerun Stage-0 before scaling',
        );
      }
    }
    for (const field of ['model', 'error_summary', 'transcript_excerpt', 'transcript_path', 'notes'] as const) {
      const val = item[field];
      if (val !== undefined && val !== null && typeof val !== 'string') {
        problems.push(itemLabel + '.' + field + ' must be a string or null');
      }
    }
    for (const field of ['trial_id', 'task_id', 'arm', 'model', 'error_summary', 'transcript_excerpt', 'transcript_path', 'notes'] as const) {
      const val = item[field];
      if (typeof val === 'string') {
        if (AUDIT_MACHINE_PATH_RE.test(val)) {
          problems.push(itemLabel + '.' + field + ' contains an unredacted machine-local path');
        }
        if (hasUnredactedSecret(val)) {
          problems.push(itemLabel + '.' + field + ' contains an unredacted credential');
        }
      }
    }
  }

  if (passingSampleItemCount !== declaredPassingSamples) {
    problems.push(
      'passing_sample item count (' + passingSampleItemCount + ') does not match signal_counts.passing_sample (' + declaredPassingSamples + ')',
    );
  }
  const highSignalItemCount = items.length - passingSampleItemCount;
  if (isNonNegInt(audit.signal_trial_count) && audit.signal_trial_count > 0 && Number.isInteger(minTarget) && minTarget >= 1) {
    const requiredFloor = Math.min(minTarget, audit.signal_trial_count);
    if (highSignalItemCount < requiredFloor) {
      problems.push(
        'stage0 transcript audit selected ' + highSignalItemCount + ' high-signal item(s), below required minimum ' + requiredFloor + ' for ' + audit.signal_trial_count + ' high-signal trial(s)',
      );
    }
  }

  return {
    ready: problems.length === 0,
    problems,
    selected_count: items.length,
    reviewed_count: reviewedCount,
    unresolved_grader_defects: graderDefects,
  };
}

/** Read and validate a Stage-0 transcript-audit.json file before launching a counted wave. */
export function checkStage0TranscriptAuditFile(
  filePath: string,
  options?: Stage0AuditReadinessOptions,
): Stage0AuditReadinessResult {
  if (!existsSync(filePath)) {
    return {
      ready: false,
      problems: [`stage0_transcript_audit file not found: ${filePath}`],
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      ready: false,
      problems: [`stage0_transcript_audit is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
      selected_count: 0,
      reviewed_count: 0,
      unresolved_grader_defects: 0,
    };
  }
  return checkStage0TranscriptAuditReady(parsed, options);
}

const MAX_STAGE0_AUDIT_FILE_BYTES = 5 * 1024 * 1024;

function checkStage0Audit(entry: PracticeEntry, cwd: string): string[] {
  const audit = entry.stage0_transcript_audit;
  if (audit === undefined) return [];
  const expectedRunId = entry.stage0_run_id;
  if (!isText(expectedRunId)) {
    return ['stage0_run_id is required when stage0_transcript_audit is declared so the audit binds to this campaign'];
  }
  const boundOptions: Stage0AuditReadinessOptions = { expected_run_id: expectedRunId.trim() };
  if (isText(audit)) {
    if (audit.startsWith('/') || audit.startsWith('~') || audit.includes('..') || audit.includes('\\') || /^[A-Za-z]:/.test(audit)) {
      return ['stage0_transcript_audit path must be repo-relative without ".." or machine-local prefixes'];
    }
    const candidatePath = resolve(cwd, audit);
    if (!existsSync(candidatePath)) {
      return [`stage0_transcript_audit: file not found: ${audit}`];
    }
    let rootReal: string;
    let targetReal: string;
    let st: ReturnType<typeof statSync>;
    try {
      rootReal = realpathSync(cwd);
      targetReal = realpathSync(candidatePath);
      st = statSync(targetReal);
    } catch (err) {
      return [`stage0_transcript_audit: unable to stat file: ${err instanceof Error ? err.message : String(err)}`];
    }
    const rel = relative(rootReal, targetReal);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      return ['stage0_transcript_audit resolves outside the repository root'];
    }
    if (!st.isFile()) {
      return ['stage0_transcript_audit must be a regular file'];
    }
    if (st.size > MAX_STAGE0_AUDIT_FILE_BYTES) {
      return [`stage0_transcript_audit exceeds maximum size (${MAX_STAGE0_AUDIT_FILE_BYTES} bytes)`];
    }
    const res = checkStage0TranscriptAuditFile(targetReal, boundOptions);
    return res.problems.map(p => `stage0_transcript_audit: ${p}`);
  }
  if (isObject(audit)) {
    const res = checkStage0TranscriptAuditReady(audit, boundOptions);
    return res.problems.map(p => `stage0_transcript_audit: ${p}`);
  }
  return ['stage0_transcript_audit must be a repo-relative path to transcript-audit.json or a Stage-0 audit object'];
}

export function checkEntry(entry: PracticeEntry, cwd = process.cwd()): string[] {
  const problems: string[] = [];
  const registered = entry.registered;
  if (!isText(registered) || !/^\d{4}-\d{2}-\d{2}$/.test(registered) || registered < PRACTICES_CUTOFF) {
    problems.push(`registered must be the YYYY-MM-DD date the entry was added, on or after ${PRACTICES_CUTOFF}`);
  }
  const tier = entry.paid_tier;
  if (!PAID_TIERS.includes(tier as (typeof PAID_TIERS)[number])) {
    return [...problems, `paid_tier must be one of ${PAID_TIERS.join(', ')}; it is a band, never a dollar figure`];
  }
  if (tier === 'quick-look') {
    const plan = entry.quick_look;
    if (!isObject(plan)) problems.push('quick_look must carry the three-line plan: { "question", "decision", "stop_rule" } (R112)');
    else for (const k of missingText(plan, ['question', 'decision', 'stop_rule'])) problems.push(`quick_look.${k} is required (R112)`);
    return [...problems, ...checkModels(entry), ...checkStage0Audit(entry, cwd), ...checkResultsPage(entry, false, cwd)];
  }
  return [
    ...problems,
    ...checkDecision(entry.decision),
    ...checkPilots(entry.arms, entry.pilots),
    ...checkJudge(entry.judge_check, registered),
    ...checkModels(entry),
    ...checkInterim(tier as string, entry.interim_look),
    ...checkStage0Audit(entry, cwd),
    ...checkResultsPage(entry, true, cwd),
  ];
}

export function checkPractices(entries: PracticeEntry[], grandfathered: Grandfathered, cwd = process.cwd()): OrderProblem[] {
  const oldIds = new Set(grandfathered.ids);
  const problems: OrderProblem[] = entries
    .filter(entry => !oldIds.has(entry.id))
    .flatMap(entry => checkEntry(entry, cwd).map(problem => ({ id: entry.id, file: entry.preregistration, problem })));
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) problems.push({ id: entry.id, file: entry.preregistration, problem: 'id is already used by another registry entry; a new experiment needs its own id' });
    seen.add(entry.id);
  }
  const listed = new Set([...entries.map(e => e.preregistration), ...grandfathered.unlisted_preregistrations]);
  const tracked = git(cwd, ['ls-files', '--', ':(glob,icase)docs/**/*prereg*.md', ':(glob,icase)docs/**/*-protocol.md']).split('\n').filter(isPreregistrationFile);
  for (const file of tracked) {
    if (listed.has(file) || listed.has(file.replace(/-addenda\.md$/i, '.md'))) continue;
    problems.push({ id: '*', file, problem: 'new preregistration has no registry entry; add one under docs/benchmarks/preregistrations.d/' });
  }
  return problems;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

/**
 * The grandfather list may only name experiments and files that existed in the commit that first added it, so a new
 * plan can't join the list to skip the practices check. Removing a name is always allowed.
 */
export function checkGrandfatheredFrozen(grandfathered: Grandfathered, cwd = process.cwd()): OrderProblem[] {
  const hasCommits = execFileSync('git', ['rev-list', '-n', '1', '--all'], { cwd, encoding: 'utf8' }).trim() !== '';
  const adds = hasCommits ? git(cwd, ['log', '--diff-filter=A', '--format=%H', '--', GRANDFATHERED_PATH]).split('\n').filter(Boolean) : [];
  const created = adds[adds.length - 1];
  if (!created) return [{ id: '*', file: GRANDFATHERED_PATH, problem: 'grandfather list is not committed' }];
  const filesThen = new Set(git(cwd, ['ls-tree', '-r', '--name-only', created, '--', ...grandfathered.unlisted_preregistrations]).split('\n').filter(Boolean));
  const registry = git(cwd, ['ls-tree', '-r', '--name-only', created, '--', 'docs/benchmarks/preregistrations.json', 'docs/benchmarks/preregistrations.d']).split('\n').filter(f => f.endsWith('.json'));
  const idsThen = new Set(registry.flatMap(f => (JSON.parse(git(cwd, ['show', `${created}:${f}`])) as { experiments: ManifestEntry[] }).experiments.map(e => e.id)));
  const at = created.slice(0, 12);
  return [
    ...grandfathered.ids.filter(id => !idsThen.has(id)).map(id => ({ id, file: GRANDFATHERED_PATH, problem: `grandfathered id was not in the registry when the list was created (${at}); new plans can't be grandfathered` })),
    ...grandfathered.unlisted_preregistrations.filter(f => !filesThen.has(f)).map(f => ({ id: '*', file: f, problem: `grandfathered file did not exist when the list was created (${at}); new plans can't be grandfathered` })),
  ];
}

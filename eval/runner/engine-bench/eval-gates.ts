/**
 * engine-bench eval gates: one file, eval-gates.json, that answers gbrain's design plan for the Rust engine
 * (docs/designs/RUST_ENGINE.md, "Eval gates" E1 to E3 and "Swap readiness" criterion 8) from one wave's stage receipts.
 *
 * Each gate carries the plan's threshold as it is written, a verdict (PASS, FAIL or NOT_RUN), what was measured, one
 * row per benchmark the gate names, and the rows that lost. E1's LongMemEval-S rows come from stage 3 (lme-recall.ts),
 * scored by the D24 rule that stage applies (the 95% paired lower bound of Rust minus each TypeScript engine at least
 * -0.018 at N = 470, identical top-5 ids counted as ties). Every other row comes from that suite's
 * engine-bench.gate-suite/1 file (gate-suites.ts emit), passed with --suite: the suite's verdict, its own rows (a strict
 * or reported-beside row next to the gate row) and its losses, read as that file states them. A suite with no file is
 * NOT_RUN. Cat 7 is reported, and Cat 13 is reported, not gating, for Dec 1 (plan D24), so neither decides its gate. A
 * gate passes only when every gating row passes, fails when any gating row fails, and is NOT_RUN otherwise.
 *
 * Criterion 8 (paired speed, reported and never a gate) comes from the speed stage (perf.ts): for each operation class,
 * quantile and TypeScript engine, Rust is worse when the 95% paired interval of its latency ratio lies above 1, better
 * when it lies below 1, and not shown either way otherwise; a class with fewer than 100 pairs, or one Rust refused, is
 * never counted as no worse.
 *
 * `status` is FINAL only for a counted wave on a gbrain release tag (no -rc) that garrytan/gbrain publishes and that
 * peels to the receipts' commit, with every input counted and on one gbrain commit and one Rust addon digest; a FINAL file is written once, at eval/results/engine-bench/eval-gates/<tag>/
 * <evals commit>.json, and never rewritten (a correction is a new file). Every release-candidate or branch build is
 * PROVISIONAL (--provisional): development receipts are allowed, `gbrain_tag` is left out, and the file is refused
 * anywhere under eval/results, because provisional files never go on main. `rust_addon_sha256` is the digest the
 * receipts recorded for the addon bytes they loaded, the CI artifact as downloaded.
 *
 * --floors applies an absolute floor table (absolute-floors.ts) to Rust and both TypeScript engines. A FINAL file
 * applies it only when every preregistration the counted receipts attest, read at the commit they attest and found on
 * origin, names the table's canonical digest as absolute-floors table_sha256: `<hex>` and names no later one; any other
 * table fails closed. A FINAL file whose attested preregistration names a table must pass that table with --floors.
 *
 *   bun eval/runner/engine-bench/eval-gates.ts [--out <eval-gates.json>] [--provisional]
 *     [--answers <lme-recall receipt or aggregate>] [--speed <speed receipt>] [--correctness <receipt>]
 *     [--surface-parity <receipt>] [--suite <gate-suite file>]... [--receipt <other receipt>]...
 *     [--floors <absolute-floors.json>] [--prereg <preregistration.md>] [--preregistered-judge <model>]...
 *     [--engine-format-version <n>]
 */

import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EVAL_ENGINES, engineModesProblem, requireEngineModes, type EngineMode } from '../eval-engine.ts';
import {
  matchJudgeModelId,
  matchesPreregisteredJudges,
  resolvePreregisteredJudges,
  verifyRegistryFileOnOrigin,
  type JudgeModelCheck,
  type ResolvedPreregisteredJudges,
} from '../prereg.ts';
import { writeScrubbedJson } from '../receipt.ts';
import {
  activeAbsoluteFloorsReport,
  canonicalFloorTableSha256,
  evaluateAbsoluteFloors,
  inactiveAbsoluteFloorsReport,
  parseAbsoluteFloorTable,
  preregisteredFloorDigests,
  validateAbsoluteFloorTable,
  type AbsoluteFloorTable,
  type AbsoluteFloorsReport,
  type FloorAnswersInput,
} from './absolute-floors.ts';
import { ENGINE_BENCH_NO_JUDGE_REASON } from './counted.ts';
import { PAIRED_OPS } from './perf.ts';

export {
  ABSOLUTE_FLOORS_SCHEMA_VERSION,
  FLOOR_ENGINES,
  activeAbsoluteFloorsReport,
  canonicalFloorTableSha256,
  evaluateAbsoluteFloors,
  inactiveAbsoluteFloorsReport,
  parseAbsoluteFloorTable,
  preregisteredFloorDigests,
  validateAbsoluteFloorTable,
  type AbsoluteFloorBreach,
  type AbsoluteFloorRule,
  type AbsoluteFloorTable,
  type AbsoluteFloorsReport,
  type AnswersEngineRecall,
  type AnswersEngineSummary,
  type FloorAnswersInput,
  type FloorBreachKind,
  type FloorEngine,
  type MetricFloorConstraint,
} from './absolute-floors.ts';

export const EVAL_GATES_SCHEMA_VERSION = 'engine-bench.eval-gates/1';
export const DESIGN_SOURCE = 'docs/designs/RUST_ENGINE.md at garrytan/gbrain 09b9ac5c, "Eval gates" and "Swap readiness"';
export const MIN_PAIRS = 100;
/** Stage 3's scored questions: the 500 LongMemEval-S questions less the 30 abstention ones. D24's -0.018 is defined at this N. */
export const PLANNED_N = 470;
export const TARGET = 'linux-x64-glibc';
export const FINAL_DIR = 'eval/results/engine-bench/eval-gates';
const RELEASE_TAG = /^v\d+(\.\d+)+$/;
export const GBRAIN_REMOTE = 'https://github.com/garrytan/gbrain.git';
const GATE_SUITE_SCHEMA = 'engine-bench.gate-suite/1';
const REPO_ROOT = resolve(import.meta.dir, '../../..');
const ANSWERS_SCHEMA = 'engine-bench.lme-recall/3';
const ARMS = ['keyword', 'vector', 'hybrid'] as const;
const TS_ENGINES = ['pglite', 'postgres'] as const;

export type GateVerdict = 'PASS' | 'FAIL' | 'NOT_RUN';
type Loss = { id: string; reason: string };
export interface GateRow { id: string; benchmark: string; gating: boolean; verdict: GateVerdict; reason?: string; measured?: Record<string, unknown>; reading?: string; losses?: Loss[] }
export interface Gate { verdict: GateVerdict; threshold: string; measured: unknown; rows: GateRow[]; losses: Array<Loss & { gating: boolean }> }

const NO_SUITE_FILE = 'no gate-suite file was given for this suite';
const notRun = (id: string, benchmark: string, gating = true, reason = NO_SUITE_FILE): GateRow => ({ id, benchmark, gating, verdict: 'NOT_RUN', reason });

/** The suites each gate names, beside E1's LongMemEval-S rows, in the plan's order; `gating: false` rows are reported. */
export const SUITES: Record<'E1' | 'E2' | 'E3', Array<{ id: string; benchmark: string; gating: boolean }>> = {
  E1: [
    { id: 'cat13/ndcg5', benchmark: 'gbrain-evals Cat 13 nDCG@5 at least both values; reported, not gating, for Dec 1 (plan D24)', gating: false },
    { id: 'cat13b/top1', benchmark: 'gbrain-evals Cat 13b top-1 at least both values', gating: true },
    { id: 'cat10', benchmark: 'gbrain-evals Cat 10 133/133', gating: true },
    { id: 'cat12', benchmark: 'gbrain-evals Cat 12 50/50', gating: true },
    { id: 'cat7', benchmark: 'gbrain-evals Cat 7, reported', gating: false },
  ],
  E2: [
    { id: 'brainbench/cats-1-2', benchmark: 'BrainBench Cats 1+2 (graph on), P@5 and R@5 at least both values', gating: true },
    { id: 'brainbench/cat3', benchmark: 'BrainBench Cat 3, P@5 and R@5 at least both values', gating: true },
    { id: 'brainbench/cat4', benchmark: 'BrainBench Cat 4 100%', gating: true },
    { id: 'brainbench/type-accuracy', benchmark: 'type-accuracy, at least both values', gating: true },
    { id: 'brainbench/cat24', benchmark: 'Cat 24 5/5', gating: true },
    { id: 'memory-verb-conformance', benchmark: 'memory-verb conformance 24/24', gating: true },
  ],
  E3: [
    { id: 'cat22', benchmark: 'Cat 22 zero leaks', gating: true },
    { id: 'cat19', benchmark: 'Cat 19 within 0.5 points or equal counts', gating: true },
    { id: 'cat27', benchmark: 'Cat 27 within 0.5 points or equal counts', gating: true },
    { id: 'cat23', benchmark: 'Cat 23 within 0.5 points or equal counts (scored against PGLite pg_trgm behavior)', gating: true },
  ],
};

interface SuiteFile {
  schema: string; suite: string; gate: string; counted: boolean; verdict: GateVerdict; reason?: string | null; amendment_text?: string;
  gbrain: unknown; losses: Loss[];
  rows: Array<{ id: string; benchmark: string; verdict: GateVerdict; reason?: string | null; measured?: Record<string, unknown>; secondary?: unknown; divergences?: unknown }>;
}

/**
 * One suite's rows: its gate row, decided by the suite's verdict, then the rows it reports beside it, which never gate.
 * Each loss belongs to the row whose id it is or starts with (`<row>:...`, the longest such row), so it carries that
 * row's gating; a FAIL row with no loss of its own lists one from its reason.
 */
function suiteRows(def: { id: string; benchmark: string; gating: boolean }, file: SuiteFile | undefined): GateRow[] {
  if (!file) return [notRun(def.id, def.benchmark, def.gating)];
  const owner = (id: string) => file.rows.map(r => r.id).filter(x => id === x || id.startsWith(x + ':')).sort((a, b) => b.length - a.length)[0] ?? def.id;
  return file.rows.map((r): GateRow => {
    const main = r.id === def.id;
    const measured = { ...(r.measured ?? {}), ...(r.secondary ? { secondary: r.secondary } : {}), ...(r.divergences ? { divergences: r.divergences } : {}) };
    const verdict = main ? file.verdict : r.verdict;
    const own = file.losses.filter(l => owner(l.id) === r.id);
    const losses = own.length || verdict !== 'FAIL' ? own : [{ id: r.id, reason: r.reason ?? (main ? file.reason : null) ?? 'failed' }];
    return { id: r.id, benchmark: main ? def.benchmark : r.benchmark, gating: main && def.gating, verdict, ...(r.reason ? { reason: r.reason } : {}), measured, ...(main && file.amendment_text ? { reading: file.amendment_text } : {}), losses };
  });
}

/** Reads each --suite file against SUITES: one file per suite, at the gate the plan puts it under, with its gate row. */
export function readSuites(files: Array<{ path: string; json: any }>): Map<string, SuiteFile> {
  const out = new Map<string, SuiteFile>();
  for (const { path, json } of files) {
    if (json?.schema !== GATE_SUITE_SCHEMA) throw new Error(`${path} is ${json?.schema ?? 'not a gate-suite file'}; --suite reads ${GATE_SUITE_SCHEMA}`);
    const gate = (Object.keys(SUITES) as Array<keyof typeof SUITES>).find(g => SUITES[g].some(d => d.id === json.suite));
    if (!gate) throw new Error(`${path}: suite ${json.suite} is not one the design plan's gates name`);
    if (json.gate !== gate) throw new Error(`${path}: suite ${json.suite} says gate ${json.gate}; the plan puts it under ${gate}`);
    if (out.has(json.suite)) throw new Error(`more than one --suite file for ${json.suite}`);
    if (!Array.isArray(json.rows) || !json.rows.some((r: any) => r.id === json.suite)) throw new Error(`${path}: no row for its own suite ${json.suite}`);
    if (!Array.isArray(json.losses)) throw new Error(`${path}: no losses list`);
    const verdicts = ['PASS', 'FAIL', 'NOT_RUN'];
    const bad = [json.verdict, ...json.rows.map((r: any) => r.verdict)].filter(v => !verdicts.includes(v));
    if (bad.length) throw new Error(`${path}: verdict ${bad[0]} is not PASS, FAIL or NOT_RUN`);
    const own = json.rows.find((r: any) => r.id === json.suite);
    if (own.verdict !== json.verdict) throw new Error(`${path}: the suite's verdict ${json.verdict} and its own row's ${own.verdict} disagree`);
    const taken = json.rows.find((r: any) => r.id !== json.suite && Object.values(SUITES).flat().some(d => d.id === r.id));
    if (taken) throw new Error(`${path}: row ${taken.id} beside ${json.suite} is another suite's id`);
    if (!json.gbrain && json.verdict !== 'NOT_RUN') throw new Error(`${path}: a ${json.verdict} suite must name the gbrain build it ran`);
    out.set(json.suite, json);
  }
  return out;
}

export const THRESHOLDS = {
  E1: 'R@5 per adapter at least both the PGLite and the Postgres value, per-question top-5 differences listed; Cat 13 nDCG@5 and Cat 13b top-1 at least both values; Cat 10 133/133; Cat 12 50/50; Cat 7 reported. For ranked-search recall, "at least both" is D24: the 95% paired lower bound against each TypeScript engine is at least -0.018 (N = 470); identical top-k ids count as exact ties; the point estimate is reported and does not gate.',
  E2: 'P@5 and R@5 at least both the PGLite and the Postgres value; Cat 4 100%; Cat 24 5/5; conformance 24/24',
  E3: 'Cat 22 zero leaks; others within 0.5 points or equal counts',
  criterion_8: 'In paired bench samples (at least 100 pairs each, with confidence intervals), Rust p50 and p99 are no worse than the primary\'s on every operation class, and better on filtered vector search by the margin D14 sets. Measured and reported, not gating (D23).',
} as const;

interface Comparison {
  arm: string; a: string; b: string; n_questions: number;
  rust_errors?: string[]; rust_verdict?: 'pass' | 'fail' | 'unmeasured'; rust_point_estimate?: number | null;
  rust_secondary?: Record<string, string>; exact_ties?: number;
  recall_all_delta: { n_pairs: number; delta: number; ci95: [number, number] | null } | null;
  differences?: unknown[];
}

const VERDICT: Record<string, GateVerdict> = { pass: 'PASS', fail: 'FAIL', unmeasured: 'NOT_RUN' };

/** E1's LongMemEval-S rows: one per arm and TypeScript engine, from stage 3's Rust comparisons. */
export function answersRows(answers: { comparisons?: Comparison[] } | null): GateRow[] {
  return ARMS.flatMap(arm => TS_ENGINES.map((engine): GateRow => {
    const id = `lme-s/${arm}/vs-${engine}`;
    const benchmark = `LongMemEval-S recall_all@5, ${arm} arm, Rust against ${engine}`;
    if (!answers) return notRun(id, benchmark, true, 'no answers-stage receipt was given');
    const c = answers.comparisons?.find(x => x.arm === arm && ((x.a === 'rust' && x.b === engine) || (x.b === 'rust' && x.a === engine)));
    if (!c || !c.rust_verdict) return notRun(id, benchmark, true, `the answers stage has no Rust comparison against ${engine} on the ${arm} arm`);
    const d = c.recall_all_delta;
    const rustIsB = c.b === 'rust';
    const lower = d?.ci95 ? (rustIsB ? d.ci95[0] : 0 - d.ci95[1]) : null;
    const measured = {
      point_estimate: c.rust_point_estimate ?? null, lower_bound_95: lower, n: d?.n_pairs ?? 0, exact_ties: c.exact_ties ?? null,
      rust_errors: c.rust_errors?.length ?? 0, top5_differences: c.differences?.length ?? null, top5_difference_list: c.differences ?? null, secondary: c.rust_secondary ?? null,
    };
    const errored = (c.rust_errors?.length ?? 0) > 0;
    const short = !errored && (d?.n_pairs ?? 0) < PLANNED_N;
    const verdict = short ? 'NOT_RUN' : VERDICT[c.rust_verdict];
    const reason = errored ? `Rust errored on ${c.rust_errors!.length} question(s) ${engine} answered`
      : short ? `measured on ${d?.n_pairs ?? 0} scored questions; the gate is defined at N = ${PLANNED_N}`
      : verdict === 'FAIL' ? `95% lower bound ${lower?.toFixed(4)} is below -0.018` : undefined;
    return { id, benchmark, gating: true, verdict, ...(reason ? { reason } : {}), measured };
  }));
}

function gate(threshold: string, rows: GateRow[], measured: unknown): Gate {
  const gating = rows.filter(r => r.gating);
  const verdict: GateVerdict = gating.some(r => r.verdict === 'FAIL') ? 'FAIL' : gating.length > 0 && gating.every(r => r.verdict === 'PASS') ? 'PASS' : 'NOT_RUN';
  const losses = rows.flatMap(r => (r.losses ?? (r.verdict === 'FAIL' ? [{ id: r.id, reason: r.reason ?? 'failed' }] : [])).map(l => ({ ...l, gating: r.gating })));
  return { verdict, threshold, measured, rows, losses };
}

export interface AnswersInput extends FloorAnswersInput {
  comparisons?: Comparison[];
}

export function evalGates(
  answers: AnswersInput | null,
  suites: Map<string, SuiteFile> = new Map(),
  options: { floors?: AbsoluteFloorTable | null } = {},
): Record<'E1' | 'E2' | 'E3', Gate> {
  const lme = answersRows(answers);
  const rows = (g: keyof typeof SUITES) => SUITES[g].flatMap(d => suiteRows(d, suites.get(d.id)));
  const base: Record<'E1' | 'E2' | 'E3', Gate> = {
    E1: gate(THRESHOLDS.E1, [...lme, ...rows('E1')], lme.filter(r => r.measured).map(r => ({ id: r.id, ...r.measured }))),
    E2: gate(THRESHOLDS.E2, rows('E2'), null),
    E3: gate(THRESHOLDS.E3, rows('E3'), null),
  };
  return options.floors ? evaluateAbsoluteFloors(base, answers, options.floors).gates : base;
}

type Ratio = { ratio: number; ci95: [number, number] | null };
type SpeedPair = { reference: string; other: string; latency?: Record<string, { n: number; p50_ratio: Ratio; p99_ratio: Ratio }>; missing?: unknown };
export type ClassStatus = 'better' | 'worse' | 'not_shown' | 'too_few_pairs' | 'missing';

/** Criterion 8 from the speed stage: every operation class and quantile, Rust against each TypeScript engine. */
export function criterion8(speed: { pairs?: Record<string, SpeedPair>; core_ops?: string[]; speed?: { verdict?: string } } | null, ops: readonly string[]) {
  const found = Object.values(speed?.pairs ?? {}).filter(p => p.other === 'rust' && (TS_ENGINES as readonly string[]).includes(p.reference));
  const pairs = TS_ENGINES.map((reference): SpeedPair => found.find(p => p.reference === reference) ?? { reference, other: 'rust' });
  if (!speed || found.length === 0) return { gating: false, threshold: THRESHOLDS.criterion_8, verdict: 'not_run' as const, reason: speed ? 'the speed stage has no Rust pair' : 'no speed-stage receipt was given', rows: [], losing_classes: [], unmeasured_classes: [] };
  const rows = pairs.flatMap(p => ops.flatMap(op => (['p50', 'p99'] as const).map(quantile => {
    const l = p.latency?.[op];
    const r = l?.[`${quantile}_ratio`];
    const status: ClassStatus = !l ? 'missing' : l.n < MIN_PAIRS || !r?.ci95 ? 'too_few_pairs' : r.ci95[0] > 1 ? 'worse' : r.ci95[1] < 1 ? 'better' : 'not_shown';
    return { op, quantile, against: p.reference, n_pairs: l?.n ?? 0, ratio: r?.ratio ?? null, ci95: r?.ci95 ?? null, status };
  })));
  const named = (s: ClassStatus[]) => [...new Set(rows.filter(r => s.includes(r.status)).map(r => `${r.op} ${r.quantile} vs ${r.against}`))];
  const losing = named(['worse']);
  const unmeasured = named(['missing', 'too_few_pairs']);
  return {
    gating: false, threshold: THRESHOLDS.criterion_8,
    verdict: losing.length ? 'some_class_worse' as const : unmeasured.length ? 'incomplete' as const : 'no_class_worse' as const,
    filtered_vector_margin: 'not set: the design plan leaves D14\'s margin for filtered vector search open, so its ratio and interval are reported without one',
    speed_stage_verdict: speed.speed?.verdict ?? null,
    rows, losing_classes: losing, unmeasured_classes: unmeasured,
  };
}

interface Identity { commit: string | null; ref: string | null; addon: string | null; target: string | null; counted: boolean | null; dirty: boolean }
function identityOf(r: any): Identity {
  const overlay = r?.gbrain?.overlay;
  return {
    dirty: overlay?.checkout_dirty === true,
    commit: overlay?.commit ?? r?.gbrain?.product?.loaded_git_head ?? null,
    ref: overlay?.ref ?? null,
    addon: r?.gbrain?.rust_addon?.sha256 ?? null,
    target: r?.gbrain?.rust_addon?.target ?? null,
    counted: typeof r?.counted === 'boolean' ? r.counted : null,
  };
}

export interface EvalGatesInput { path: string; role: 'answers' | 'speed' | 'correctness' | 'surface-parity' | 'suite' | 'receipt'; json: any; sha256: string }

/** The commit a tag on garrytan/gbrain peels to (an annotated tag's target, else the tag itself), or null when the remote has no such tag. */
export function peelReleaseTag(tag: string): string | null {
  const r = spawnSync('git', ['ls-remote', GBRAIN_REMOTE, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.status !== 0) throw new Error(`could not read gbrain's tags from ${GBRAIN_REMOTE}: ${(r.stderr || r.error?.message || '').trim()}`);
  const lines = r.stdout.trim().split('\n').filter(Boolean).map(l => l.split('\t'));
  return (lines.find(([, ref]) => ref === `refs/tags/${tag}^{}`) ?? lines.find(([, ref]) => ref === `refs/tags/${tag}`))?.[0] ?? null;
}

export interface BuildEvalGatesOptions {
  provisional: boolean;
  evalsCommit: string;
  engineFormatVersion: string | null;
  generatedAt: string;
  ops: readonly string[];
  peelTag?: (tag: string) => string | null;
  /** Optional explicit E1-E3 absolute score floor table (defaults to null / inactive). */
  floors?: AbsoluteFloorTable | null;
  /** Source path or label for the active floor table. */
  floorsSource?: string | null;
  /** SHA-256 of the raw --floors JSON file bytes when loaded from disk. */
  floorsSourceSha256?: string | null;
  /** Optional wave-level preregistered judge model IDs (omit or pass [] when no LLM judge is preregistered). */
  preregisteredJudges?: readonly string[];
  /** Optional preregistration file path to resolve preregistered judge model IDs from the manifest. */
  preregPath?: string | null;
  /** Optional manifest entry ID to disambiguate preregistration files shared by multiple experiments. */
  preregEntryId?: string;
  /** Optional repository root override for resolving preregPath against docs/benchmarks/preregistrations.json. */
  repoRoot?: string;
  /** Allow provider-returned dated snapshot suffixes when verifying observed judge IDs. Default: true. */
  allowJudgeSnapshotSuffix?: boolean;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function dedupe(xs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of xs) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

function readJudgeField(path: string, field: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${path}: ${field} must not be empty; failing closed`);
    return trimmed;
  }
  if (isPlainRecord(value) && typeof value.model_id === 'string') {
    const trimmed = value.model_id.trim();
    if (!trimmed) throw new Error(`${path}: ${field}.model_id must not be empty; failing closed`);
    return trimmed;
  }
  throw new Error(`${path}: ${field} has unsupported shape; failing closed`);
}

function validateReceiptJudgeCheck(path: string, raw: unknown, allowSnapshotSuffix: boolean): JudgeModelCheck {
  if (!isPlainRecord(raw)) throw new Error(`${path}: judge_model_check must be an object; failing closed`);
  if (typeof raw.model_judge !== 'boolean') throw new Error(`${path}: judge_model_check.model_judge must be a boolean; failing closed`);
  if (raw.matched !== true) throw new Error(`${path}: judge_model_check.matched must be true (got ${JSON.stringify(raw.matched)}); failing closed`);
  if (!Array.isArray(raw.preregistered_judges) || !raw.preregistered_judges.every(x => typeof x === 'string' && x.trim() !== '')) {
    throw new Error(`${path}: judge_model_check.preregistered_judges must be an array of non-empty strings; failing closed`);
  }
  if (!Array.isArray(raw.observed_judges) || !raw.observed_judges.every(x => typeof x === 'string' && x.trim() !== '')) {
    throw new Error(`${path}: judge_model_check.observed_judges must be an array of non-empty strings; failing closed`);
  }
  const prereg = dedupe((raw.preregistered_judges as string[]).map(s => s.trim()));
  const observed = dedupe((raw.observed_judges as string[]).map(s => s.trim()));
  if (!raw.model_judge && observed.length > 0) {
    throw new Error(`${path}: judge_model_check sets model_judge=false but lists observed_judges [${observed.join(', ')}]; failing closed`);
  }
  if (raw.model_judge) {
    if (prereg.length === 0) throw new Error(`${path}: judge_model_check sets model_judge=true with empty preregistered_judges; failing closed`);
    if (observed.length === 0) throw new Error(`${path}: judge_model_check sets model_judge=true with empty observed_judges; failing closed`);
    const bad = observed.filter(obs => !matchesPreregisteredJudges(prereg, obs, { allowSnapshotSuffix }).matched);
    if (bad.length > 0) {
      throw new Error(`${path}: judge_model_check observed_judges [${bad.join(', ')}] do not match its preregistered_judges [${prereg.join(', ')}]; failing closed`);
    }
  }
  return {
    model_judge: raw.model_judge,
    preregistered_judges: prereg,
    observed_judges: observed,
    matched: true,
    checked_at: typeof raw.checked_at === 'string' ? raw.checked_at : '',
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function judgeSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  return (
    a.length === b.length &&
    a.every(x => b.some(y => matchJudgeModelId(x, y) === 'exact')) &&
    b.every(y => a.some(x => matchJudgeModelId(y, x) === 'exact'))
  );
}

function assertExpectedJudgesAgree(
  labelA: string,
  a: { model_judge: boolean; preregistered_judges: readonly string[] },
  labelB: string,
  b: { model_judge: boolean; preregistered_judges: readonly string[] },
): void {
  if (a.model_judge !== b.model_judge) {
    throw new Error(
      `${labelA} (model_judge=${a.model_judge}) disagrees with ${labelB} (model_judge=${b.model_judge}); failing closed`,
    );
  }
  if (!judgeSetsEqual(a.preregistered_judges, b.preregistered_judges)) {
    throw new Error(
      `${labelA} [${a.preregistered_judges.join(', ')}] disagrees with ${labelB} [${b.preregistered_judges.join(', ')}]; failing closed`,
    );
  }
}

function isGitWorktree(cwd: string): boolean {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, encoding: 'utf8' });
  return res.status === 0 && res.stdout.trim() === 'true';
}

function readResolvedModelsField(path: string, field: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const m of value) {
      const val = readJudgeField(path, `${field}[]`, m);
      if (val) out.push(val);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: string[] = [];
    for (const [key, count] of Object.entries(value)) {
      if (key.trim() === '') throw new Error(`${path}: ${field} contains empty model key; failing closed`);
      if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        throw new Error(`${path}: ${field}[${key}] must be a non-negative finite call count; failing closed`);
      }
      if (count > 0) out.push(key.trim());
    }
    return out;
  }
  throw new Error(`${path}: ${field} has unsupported shape; failing closed`);
}

function extractReceiptJudgeChecks(
  path: string,
  json: Record<string, unknown>,
  allowSnapshotSuffix: boolean,
): JudgeModelCheck | null {
  const checks: Array<{ label: string; check: JudgeModelCheck }> = [];
  if (json.judge_model_check !== undefined && json.judge_model_check !== null) {
    checks.push({
      label: 'judge_model_check',
      check: validateReceiptJudgeCheck(path, json.judge_model_check, allowSnapshotSuffix),
    });
  }
  const att = json.preregistration_attestation;
  const attItems = Array.isArray(att) ? att : att ? [att] : [];
  for (let i = 0; i < attItems.length; i++) {
    const item = attItems[i];
    if (!isPlainRecord(item)) continue;
    if (item.judge_model_check !== undefined && item.judge_model_check !== null) {
      const label = Array.isArray(att)
        ? `preregistration_attestation[${i}].judge_model_check`
        : 'preregistration_attestation.judge_model_check';
      checks.push({
        label,
        check: validateReceiptJudgeCheck(`${path} (${label})`, item.judge_model_check, allowSnapshotSuffix),
      });
    }
  }
  if (checks.length === 0) return null;
  const first = checks[0]!;
  for (const other of checks.slice(1)) {
    const agrees =
      other.check.model_judge === first.check.model_judge &&
      judgeSetsEqual(other.check.preregistered_judges, first.check.preregistered_judges) &&
      judgeSetsEqual(other.check.observed_judges, first.check.observed_judges);
    if (!agrees) {
      throw new Error(
        `${path}: ${first.label} disagrees with ${other.label}; failing closed`,
      );
    }
  }
  return first.check;
}

function verifyWaveJudgeModels(inputs: EvalGatesInput[], o: BuildEvalGatesOptions): JudgeModelCheck {
  const allowSnapshotSuffix = o.allowJudgeSnapshotSuffix ?? true;
  const cwd = o.repoRoot ?? REPO_ROOT;

  // Always resolve ALL attested preregistrations from receipts first — including entries that declare
  // no judges (model_judge=false) — so explicit CLI/API overrides can never authorize judges that a
  // receipt's committed preregistration did not declare.
  const attestedPaths = dedupe(
    inputs
      .filter(i => i.role !== 'receipt' && isPlainRecord(i.json))
      .flatMap(i => {
        const att = (i.json as Record<string, unknown>).preregistration_attestation;
        const items = Array.isArray(att) ? att : att ? [att] : [];
        return items
          .filter(isPlainRecord)
          .map(a => a.preregistration)
          .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
          .map(p => p.trim());
      }),
  );
  const attestedResolutions: Array<{ path: string; resolved: ResolvedPreregisteredJudges }> = attestedPaths.map(p => ({
    path: p,
    resolved: resolvePreregisteredJudges(p, { cwd, entryId: o.preregEntryId }),
  }));

  if (attestedResolutions.length > 1) {
    const first = attestedResolutions[0]!;
    for (const other of attestedResolutions.slice(1)) {
      assertExpectedJudgesAgree(
        `attested preregistration ${first.path}`,
        first.resolved,
        `attested preregistration ${other.path}`,
        other.resolved,
      );
    }
  }
  const attestedCanonical = attestedResolutions[0] ?? null;

  let explicitPrereg: ResolvedPreregisteredJudges | null = null;
  if (o.preregPath) {
    explicitPrereg = resolvePreregisteredJudges(o.preregPath, { cwd, entryId: o.preregEntryId });
    if (!existsSync(resolve(cwd, o.preregPath)) && explicitPrereg.entryId === null) {
      throw new Error(
        `explicit preregPath "${o.preregPath}" does not exist and has no manifest entry; failing closed`,
      );
    }
    if (attestedCanonical) {
      assertExpectedJudgesAgree(
        `preregPath ${o.preregPath}`,
        explicitPrereg,
        `attested preregistration ${attestedCanonical.path}`,
        attestedCanonical.resolved,
      );
    }
  }

  let waveModelJudge = false;
  let wavePrereg: string[] = [];
  let waveReason: string | undefined = ENGINE_BENCH_NO_JUDGE_REASON;
  let waveRegistryPath: string | undefined;
  let waveRegistrySha256: string | undefined;

  if (o.preregisteredJudges !== undefined) {
    const cleaned = o.preregisteredJudges.map(m => {
      if (typeof m !== 'string' || m.trim() === '') throw new Error('preregisteredJudges entries must be non-empty model IDs');
      return m.trim();
    });
    wavePrereg = dedupe(cleaned);
    waveModelJudge = wavePrereg.length > 0;
    waveReason = waveModelJudge ? undefined : ENGINE_BENCH_NO_JUDGE_REASON;
    if (explicitPrereg) {
      assertExpectedJudgesAgree(
        'preregisteredJudges',
        { model_judge: waveModelJudge, preregistered_judges: wavePrereg },
        `preregPath ${o.preregPath}`,
        explicitPrereg,
      );
      waveRegistryPath = explicitPrereg.registry_path;
      waveRegistrySha256 = explicitPrereg.registry_sha256;
    }
    if (attestedCanonical) {
      assertExpectedJudgesAgree(
        'preregisteredJudges',
        { model_judge: waveModelJudge, preregistered_judges: wavePrereg },
        `attested preregistration ${attestedCanonical.path}`,
        attestedCanonical.resolved,
      );
      waveRegistryPath ??= attestedCanonical.resolved.registry_path;
      waveRegistrySha256 ??= attestedCanonical.resolved.registry_sha256;
    }
    const registryDeclared = explicitPrereg ?? attestedCanonical?.resolved;
    if (registryDeclared) wavePrereg = registryDeclared.preregistered_judges;
    else if (waveModelJudge && !o.provisional) {
      throw new Error('preregisteredJudges without a committed preregistration registry entry cannot build a FINAL file; pass --prereg or --provisional');
    }
  } else if (explicitPrereg) {
    waveModelJudge = explicitPrereg.model_judge;
    wavePrereg = explicitPrereg.preregistered_judges;
    waveReason = explicitPrereg.model_judge ? undefined : (explicitPrereg.reason ?? ENGINE_BENCH_NO_JUDGE_REASON);
    waveRegistryPath = explicitPrereg.registry_path;
    waveRegistrySha256 = explicitPrereg.registry_sha256;
  } else if (attestedCanonical) {
    waveModelJudge = attestedCanonical.resolved.model_judge;
    wavePrereg = attestedCanonical.resolved.preregistered_judges;
    waveReason = attestedCanonical.resolved.model_judge
      ? undefined
      : (attestedCanonical.resolved.reason ?? ENGINE_BENCH_NO_JUDGE_REASON);
    waveRegistryPath = attestedCanonical.resolved.registry_path;
    waveRegistrySha256 = attestedCanonical.resolved.registry_sha256;
  }

  let waveRegistryCommit: string | undefined;
  if (!o.provisional && waveRegistryPath) {
    if (!isGitWorktree(cwd)) {
      throw new Error(
        `FINAL eval-gates cannot verify registry provenance for ${waveRegistryPath} outside a git checkout; pass --provisional for unverified trees`,
      );
    }
    waveRegistryCommit = verifyRegistryFileOnOrigin(cwd, waveRegistryPath);
  }

  const allObserved: string[] = [];
  const inspected = inputs.filter(i => i.role !== 'receipt');

  for (const input of inspected) {
    const json = input.json;
    if (!isPlainRecord(json)) continue;
    const isCounted = !o.provisional || json.counted === true;

    const topRequested = readJudgeField(input.path, 'judge_model', json.judge_model);
    const topObserved = readJudgeField(input.path, 'judge_model_observed', json.judge_model_observed);
    const cfg = isPlainRecord(json.resolved_config) ? json.resolved_config : null;
    const cfgRequested = cfg ? readJudgeField(input.path, 'resolved_config.judge_model', cfg.judge_model) : null;
    const cfgObserved = cfg ? readJudgeField(input.path, 'resolved_config.judge_model_observed', cfg.judge_model_observed) : null;

    const resolvedMapModels = [
      ...readResolvedModelsField(input.path, 'judge_models_resolved', json.judge_models_resolved),
      ...(cfg ? readResolvedModelsField(input.path, 'resolved_config.judge_models_resolved', cfg.judge_models_resolved) : []),
    ];

    const rowDetails: Array<{ idx: number; usesLlm: boolean; requested: string | null; observed: string | null; observedList: string[] }> = [];
    let rowUsesLlmJudge = false;
    if (Array.isArray(json.rows)) {
      for (let idx = 0; idx < json.rows.length; idx++) {
        const r = json.rows[idx];
        if (!isPlainRecord(r)) continue;
        const rUsesLlm = r.uses_llm_judge === true;
        if (rUsesLlm) rowUsesLlmJudge = true;
        const rReq = readJudgeField(input.path, `rows[${idx}].judge_model`, r.judge_model);
        const rObs = readJudgeField(input.path, `rows[${idx}].judge_model_observed`, r.judge_model_observed);
        const rResolved = readResolvedModelsField(input.path, `rows[${idx}].judge_models_resolved`, r.judge_models_resolved);
        resolvedMapModels.push(...rResolved);
        const rObservedList = dedupe([...(rObs ? [rObs] : []), ...rResolved]);
        if (rUsesLlm || rReq || rObservedList.length > 0) {
          rowDetails.push({ idx, usesLlm: rUsesLlm, requested: rReq, observed: rObs, observedList: rObservedList });
        }
      }
    }

    const usesLlmJudge = json.uses_llm_judge === true || cfg?.uses_llm_judge === true || rowUsesLlmJudge;

    // If both requested and provider-observed model IDs appear on the same receipt or row, they must agree.
    const pairsToCrossCheck: Array<{ requested: string | null; observed: string | null; label: string }> = [
      { requested: topRequested, observed: topObserved, label: 'top-level' },
      { requested: cfgRequested, observed: cfgObserved, label: 'resolved_config' },
      ...rowDetails.map(d => ({ requested: d.requested, observed: d.observed, label: `rows[${d.idx}]` })),
    ];
    for (const pair of pairsToCrossCheck) {
      if (pair.requested && pair.observed && !matchesPreregisteredJudges([pair.requested], pair.observed, { allowSnapshotSuffix }).matched) {
        throw new Error(
          `${input.path} (${pair.label}): judge_model_observed "${pair.observed}" disagrees with requested judge_model "${pair.requested}"; failing closed`,
        );
      }
    }
    for (const d of rowDetails) {
      if (d.requested && d.observedList.length > 0) {
        const badRowObs = d.observedList.filter(obs => !matchesPreregisteredJudges([d.requested!], obs, { allowSnapshotSuffix }).matched);
        if (badRowObs.length > 0) {
          throw new Error(
            `${input.path} (rows[${d.idx}]): observed judge model(s) [${badRowObs.join(', ')}] disagree with requested judge_model "${d.requested}"; failing closed`,
          );
        }
      }
    }

    const receiptCheck = extractReceiptJudgeChecks(input.path, json, allowSnapshotSuffix);

    const directRequested = [topRequested, cfgRequested, ...rowDetails.map(d => d.requested)].filter((v): v is string => v !== null);
    const directObserved = [topObserved, cfgObserved, ...resolvedMapModels, ...rowDetails.flatMap(d => d.observedList)].filter((v): v is string => v !== null);
    const checkObserved = receiptCheck?.observed_judges ?? [];

    // Reject a receipt that claims model_judge=false while simultaneously carrying LLM judge evidence.
    if (receiptCheck?.model_judge === false && (usesLlmJudge || directRequested.length > 0 || directObserved.length > 0)) {
      throw new Error(
        `${input.path}: receipt carries contradictory judge_model_check(model_judge=false) alongside LLM judge evidence; failing closed`,
      );
    }

    // Requested model IDs are never substituted as observed provider evidence.
    const receiptObserved = dedupe([...directObserved, ...checkObserved]);
    const allMentioned = dedupe([...directRequested, ...receiptObserved]);

    if (!waveModelJudge) {
      if (receiptCheck?.model_judge === true) {
        throw new Error(
          `${input.path}: receipt records model_judge=true ([${receiptCheck.observed_judges.join(', ')}]), but this wave is configured with model_judge=false (no preregistered LLM judge); failing closed`,
        );
      }
      if (usesLlmJudge) {
        throw new Error(
          `${input.path}: receipt sets uses_llm_judge=true on a wave with model_judge=false (no preregistered LLM judge); failing closed`,
        );
      }
      if (allMentioned.length > 0) {
        throw new Error(
          `${input.path}: carries unexpected judge model(s) [${allMentioned.join(', ')}] on a wave with model_judge=false; failing closed`,
        );
      }
      continue;
    }

    // Wave declares preregistered LLM judge(s).
    if (receiptCheck && receiptCheck.model_judge === false && allMentioned.length === 0 && !usesLlmJudge) {
      // Explicitly attested deterministic receipt in a mixed wave.
      continue;
    }

    if (receiptCheck && receiptCheck.preregistered_judges.length > 0) {
      const badPrereg = receiptCheck.preregistered_judges.filter(
        j => !wavePrereg.some(w => matchJudgeModelId(w, j) === 'exact'),
      );
      if (badPrereg.length > 0) {
        throw new Error(
          `${input.path}: receipt judge_model_check preregistered_judges [${badPrereg.join(', ')}] disagrees with wave preregistered judges [${wavePrereg.join(', ')}]; failing closed`,
        );
      }
      const addedSinceRun = wavePrereg.filter(w => !receiptCheck.preregistered_judges.some(j => matchJudgeModelId(w, j) === 'exact'));
      if (addedSinceRun.length > 0) {
        throw new Error(
          `${input.path}: wave preregistered judges [${addedSinceRun.join(', ')}] are missing from the receipt's judge_model_check [${receiptCheck.preregistered_judges.join(', ')}]; failing closed`,
        );
      }
    }

    const mismatched = allMentioned.filter(m => !matchesPreregisteredJudges(wavePrereg, m, { allowSnapshotSuffix }).matched);
    if (mismatched.length > 0) {
      throw new Error(
        `${input.path}: judge model(s) [${mismatched.join(', ')}] do not match preregistered judge(s) [${wavePrereg.join(', ')}]; failing closed`,
      );
    }

    if (!o.provisional && !(Array.isArray(json.preregistration_attestation) ? json.preregistration_attestation : [json.preregistration_attestation]).some(a => isPlainRecord(a) && typeof a.preregistration === 'string' && a.preregistration.trim() !== '')) {
      throw new Error(`${input.path}: judged receipt carries no preregistration_attestation, so a FINAL file cannot bind its judges to the registry; failing closed`);
    }

    if ((json.uses_llm_judge === true || cfg?.uses_llm_judge === true || rowDetails.length > 0) && Array.isArray(json.rows)) {
      const bare = json.rows.findIndex((r, idx) => isPlainRecord(r) && r.uses_llm_judge !== false && !rowDetails.some(d => d.idx === idx));
      if (bare >= 0) {
        throw new Error(`${input.path} (rows[${bare}]): judged receipt row carries no judge evidence and does not declare uses_llm_judge=false; failing closed`);
      }
    }

    // Validate per-row observed evidence: every judged row must carry its own observed judge model ID.
    for (const d of rowDetails) {
      if ((d.usesLlm || d.requested !== null) && d.observedList.length === 0) {
        throw new Error(
          `${input.path} (rows[${d.idx}]): row declares judge_model / uses_llm_judge without row-level observed judge model (requested: ${d.requested ?? 'none'}); failing closed`,
        );
      }
    }

    if (receiptObserved.length === 0 && (usesLlmJudge || directRequested.length > 0)) {
      throw new Error(
        `${input.path}: receipt declares judge_model / uses_llm_judge without judge_model_observed or verified judge_model_check (requested: [${dedupe(directRequested).join(', ')}]); requested model ID is not observed evidence; failing closed`,
      );
    }

    // Every receipt-level requested model must be backed by a matching observed model ID.
    for (const req of [topRequested, cfgRequested].filter((v): v is string => v !== null)) {
      if (!receiptObserved.some(obs => matchesPreregisteredJudges([req], obs, { allowSnapshotSuffix }).matched)) {
        throw new Error(
          `${input.path}: requested judge_model "${req}" has no matching observed judge model ID in [${receiptObserved.join(', ')}]; failing closed`,
        );
      }
    }

    if (isCounted && receiptObserved.length === 0) {
      throw new Error(
        `${input.path}: counted receipt omits judge_model_observed / judge_model_check, but wave preregistered judge(s) [${wavePrereg.join(', ')}] are required; failing closed`,
      );
    }

    allObserved.push(...receiptObserved);
  }

  const finalObserved = dedupe(allObserved);
  if (waveModelJudge && finalObserved.length === 0) {
    throw new Error(
      `wave preregistration requires model judge(s) [${wavePrereg.join(', ')}], but no receipt recorded observed judge model IDs; failing closed`,
    );
  }
  if (waveModelJudge && !o.provisional) {
    throw new Error('a judged wave cannot build a FINAL eval-gates file yet: per-entry judge pairing and launch-time registry provenance are not checked; pass --provisional');
  }

  return {
    model_judge: waveModelJudge,
    preregistered_judges: wavePrereg,
    observed_judges: finalObserved,
    matched: true,
    checked_at: o.generatedAt,
    ...(waveReason ? { reason: waveReason } : {}),
    ...(waveRegistryPath ? { registry_path: waveRegistryPath, registry_sha256: waveRegistrySha256 } : {}),
    ...(waveRegistryCommit ? { registry_commit: waveRegistryCommit } : {}),
  };
}

interface AttestedPreregistration { preregistration: string; preregistration_commit: string | null }

function attestedPreregistrations(inputs: EvalGatesInput[]): AttestedPreregistration[] {
  const seen = new Map<string, AttestedPreregistration>();
  for (const i of inputs) {
    if (i.role === 'receipt' || !isPlainRecord(i.json)) continue;
    const att = (i.json as Record<string, unknown>).preregistration_attestation;
    for (const a of Array.isArray(att) ? att : att ? [att] : []) {
      if (!isPlainRecord(a) || typeof a.preregistration !== 'string' || a.preregistration.trim() === '') continue;
      const commit = typeof a.preregistration_commit === 'string' ? a.preregistration_commit.trim() : null;
      const entry = { preregistration: a.preregistration.trim(), preregistration_commit: commit };
      seen.set(`${entry.preregistration}\0${commit ?? ''}`, entry);
    }
  }
  return [...seen.values()];
}

/** The preregistration's text at the commit a receipt attested, required to be a full commit on origin. */
function readAttestedPreregistration(cwd: string, a: AttestedPreregistration): string {
  const label = `${a.preregistration} at ${a.preregistration_commit ?? 'no commit'}`;
  if (!a.preregistration_commit || !/^[0-9a-f]{40}$/.test(a.preregistration_commit)) {
    throw new Error(`${label}: the attestation names no full preregistration commit`);
  }
  const shown = spawnSync('git', ['show', `${a.preregistration_commit}:${a.preregistration}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (shown.status !== 0) throw new Error(`${label}: git cannot read the attested preregistration`);
  const remotes = spawnSync('git', ['branch', '-r', '--contains', a.preregistration_commit], { cwd, encoding: 'utf8' });
  if (remotes.status !== 0 || !remotes.stdout.split('\n').some(line => line.trim().startsWith('origin/'))) {
    throw new Error(`${label}: the attested preregistration commit is not on origin`);
  }
  return shown.stdout;
}

/** A FINAL file applies a floor table only when every attested preregistration names its digest last. */
function bindFloorsToPreregistration(inputs: EvalGatesInput[], tableSha256: string, cwd: string): Array<{ preregistration: string; preregistration_commit: string }> {
  const attested = attestedPreregistrations(inputs);
  if (attested.length === 0) {
    throw new Error('no counted receipt attests a preregistration that names this absolute floor table, so a FINAL file cannot apply them; failing closed');
  }
  return attested.map(a => {
    let text: string;
    try {
      text = readAttestedPreregistration(cwd, a);
    } catch (e) {
      throw new Error(`${(e as Error).message}, so a FINAL file cannot apply absolute floors; failing closed`);
    }
    const named = preregisteredFloorDigests(text);
    if (!named.includes(tableSha256)) {
      throw new Error(`${a.preregistration} at ${a.preregistration_commit} does not name absolute floor table ${tableSha256}, so a FINAL file cannot apply them; failing closed`);
    }
    if (named.at(-1) !== tableSha256) {
      throw new Error(`${a.preregistration} at ${a.preregistration_commit} supersedes absolute floor table ${tableSha256} with ${named.at(-1)}, so a FINAL file cannot apply them; failing closed`);
    }
    return { preregistration: a.preregistration, preregistration_commit: a.preregistration_commit! };
  });
}

/** The current floor-table digest each attested preregistration names at its attested commit; one git cannot read fails closed. */
function floorDigestsNamedByAttested(inputs: EvalGatesInput[], cwd: string): string[] {
  return [...new Set(attestedPreregistrations(inputs).flatMap(a => {
    let text: string;
    try {
      text = readAttestedPreregistration(cwd, a);
    } catch (e) {
      throw new Error(`${(e as Error).message}, so a FINAL file cannot check whether it requires absolute floors; failing closed`);
    }
    return preregisteredFloorDigests(text).slice(-1);
  }))];
}

export function buildEvalGates(inputs: EvalGatesInput[], o: BuildEvalGatesOptions) {
  const suites = readSuites(inputs.filter(i => i.role === 'suite'));
  const unbuilt = inputs.filter(i => i.role === 'suite' && !i.json.gbrain);
  const stages = inputs.filter(i => i.role !== 'receipt' && !unbuilt.includes(i));
  if (stages.length === 0 && unbuilt.length === 0) throw new Error('eval-gates needs at least one stage receipt or gate-suite file; --receipt files are links only');
  for (const role of ['answers', 'speed'] as const) if (stages.filter(i => i.role === role).length > 1) throw new Error(`more than one --${role} receipt; pass the one ${role === 'answers' ? 'aggregate' : 'receipt'} the stage produced`);
  const answers = inputs.find(i => i.role === 'answers')?.json ?? null;
  if (answers && answers.schema !== ANSWERS_SCHEMA) throw new Error(`the answers receipt is ${answers.schema}; eval-gates reads ${ANSWERS_SCHEMA}, the schema that applies the D24 rule`);
  const ids = stages.map(i => ({ path: i.path, ...identityOf(i.json) }));
  const one = (k: 'commit' | 'addon') => {
    const seen = [...new Set(ids.map(x => x[k]).filter((v): v is string => !!v))];
    if (seen.length > 1) throw new Error(`stage receipts disagree on the gbrain ${k === 'commit' ? 'commit' : 'Rust addon digest'}: ${ids.filter(x => x[k]).map(x => `${x.path}=${x[k]}`).join(', ')}`);
    return seen[0] ?? null;
  };
  const commit = one('commit');
  const addon = one('addon');
  const targets = [...new Set(ids.map(x => x.target).filter(Boolean))];
  if (targets.some(t => t !== TARGET)) throw new Error(`the Rust addon target is ${targets.join(', ')}; eval-gates covers ${TARGET} only`);
  if (!o.provisional) {
    if (!commit) throw new Error('no stage receipt names its gbrain commit; a counted eval-gates file needs one');
    if (!addon) throw new Error('no stage receipt records the Rust addon digest; a counted eval-gates file needs one');
    const dev = [...ids, ...unbuilt.map(i => ({ path: i.path, counted: i.json.counted }))].filter(x => x.counted !== true);
    if (dev.length) throw new Error(`not counted: ${dev.map(x => x.path).join(', ')}; pass --provisional for development receipts`);
    const blank = ids.filter(x => !x.commit || !x.addon || x.target !== TARGET);
    if (blank.length) throw new Error(`every counted stage receipt must name its own gbrain commit and Rust addon digest for ${TARGET}; missing in ${blank.map(x => x.path).join(', ')}`);
    const dirty = ids.filter(x => x.dirty);
    if (dirty.length) throw new Error(`ran from a gbrain checkout with uncommitted changes: ${dirty.map(x => x.path).join(', ')}`);
    if (answers && answers.dataset?.matches_published_sha256 !== true) throw new Error('the answers receipt does not record the published LongMemEval-S dataset digest; a counted E1 row needs it');
  }
  const tags = [...new Set(ids.map(x => x.ref).filter((r): r is string => !!r && RELEASE_TAG.test(r)))];
  if (tags.length > 1) throw new Error(`stage receipts name more than one gbrain release tag: ${tags.join(', ')}`);
  const tag = tags[0] ?? null;
  if (!o.provisional && !tag) throw new Error(`no stage receipt ran a gbrain release tag (vX.Y.Z, no -rc; saw ${[...new Set(ids.map(x => x.ref))].join(', ')}); a release candidate or branch build is --provisional`);
  const moded = inputs.filter(i => i.role !== 'receipt');
  const unrecorded = moded.flatMap(i => { const p = engineModesProblem(i.json); return p ? [`${i.path} (${p})`] : []; });
  if (unrecorded.length) throw new Error(`every stage receipt and gate-suite file must record its engines and whether Rust ran in multi-user mode; not in ${unrecorded.join(', ')}`);
  const recorded = moded.flatMap(i => (i.json.engine_modes as EngineMode[]).map(m => ({ path: i.path, m })));
  const rust = recorded.filter(x => x.m.engine === 'rust') as Array<{ path: string; m: Extract<EngineMode, { engine: 'rust' }> }>;
  if (new Set(rust.map(x => x.m.multi_user)).size > 1) throw new Error(`stage receipts disagree on the Rust engine's multi-user mode: ${rust.map(x => `${x.path}=${x.m.multi_user ? 'on' : 'off'}`).join(', ')}`);
  if (!o.provisional) {
    if (!o.peelTag) throw new Error('a FINAL file checks its release tag against garrytan/gbrain; no tag check was given');
    const peeled = o.peelTag(tag!);
    if (!peeled) throw new Error(`${tag} is not a tag on garrytan/gbrain; a FINAL file needs a published release tag`);
    if (peeled !== commit) throw new Error(`${tag} on garrytan/gbrain is commit ${peeled}, but the receipts ran ${commit}`);
  }
  const judge_model_check = verifyWaveJudgeModels(inputs, o);
  const baseGates = evalGates(answers, suites);
  let gates = baseGates;
  let absolute_floors: AbsoluteFloorsReport = inactiveAbsoluteFloorsReport();
  const cwd = o.repoRoot ?? REPO_ROOT;
  if (o.floors) {
    const validated = validateAbsoluteFloorTable(o.floors);
    const preregisteredIn = o.provisional ? null : bindFloorsToPreregistration(inputs, canonicalFloorTableSha256(validated), cwd);
    const evaluated = evaluateAbsoluteFloors(baseGates, answers, validated);
    gates = evaluated.gates;
    const report = activeAbsoluteFloorsReport(
      validated,
      o.floorsSource ?? 'inline',
      evaluated.breaches,
      o.floorsSourceSha256 ?? null,
    );
    absolute_floors = preregisteredIn && report.active ? { ...report, preregistered_in: preregisteredIn } : report;
  } else if (!o.provisional) {
    const named = floorDigestsNamedByAttested(inputs, cwd);
    if (named.length > 0) {
      throw new Error(`the attested preregistration names absolute floor table(s) [${named.join(', ')}]; a FINAL file for this wave must apply them with --floors; failing closed`);
    }
  }
  return {
    schema_version: EVAL_GATES_SCHEMA_VERSION,
    status: o.provisional ? 'PROVISIONAL' as const : 'FINAL' as const,
    provisional: o.provisional,
    ...(o.provisional ? { provisional_note: 'Built from development receipts of a build that is not a gbrain release; a diagnostic, not a result.' } : {}),
    gbrain_commit: commit,
    ...(o.provisional ? {} : { gbrain_tag: tag }),
    target: TARGET,
    rust_addon_sha256: addon,
    engine_modes: EVAL_ENGINES.flatMap(k => recorded.find(x => x.m.engine === k)?.m ?? []),
    engine_format_version: o.engineFormatVersion,
    evals_commit: o.evalsCommit,
    generated_at: o.generatedAt,
    design_source: DESIGN_SOURCE,
    judge_model_check,
    absolute_floors,
    gates,
    swap_readiness_criterion_8: criterion8(inputs.find(i => i.role === 'speed')?.json ?? null, o.ops),
    receipt_links: inputs.map(i => ({ role: i.role, path: i.path, sha256: i.sha256 })),
  };
}

/** Where a file goes: a FINAL file at its one path on main, never over an existing file; a PROVISIONAL file anywhere outside eval/results. */
export function outputPath(file: { status: 'PROVISIONAL' | 'FINAL'; gbrain_tag?: string | null; evals_commit: string }, out: string | undefined, repoRoot = REPO_ROOT): string {
  const results = resolve(repoRoot, 'eval/results');
  if (file.status === 'FINAL') {
    const path = resolve(repoRoot, FINAL_DIR, file.gbrain_tag!, `${file.evals_commit}.json`);
    if (out && resolve(out) !== path) throw new Error(`a FINAL file goes to ${relative(repoRoot, path)}, not ${out}`);
    if (existsSync(path)) throw new Error(`${relative(repoRoot, path)} exists and is never rewritten; a correction is a new file from a new evals commit`);
    if (!/^[0-9a-f]{40}$/.test(file.evals_commit)) throw new Error(`evals_commit "${file.evals_commit}" is not a full git commit`);
    return path;
  }
  if (!out) throw new Error('a PROVISIONAL file needs --out, outside eval/results');
  const abs = resolve(out);
  if (abs === results || abs.startsWith(results + sep)) throw new Error('provisional files never go on main: write it outside eval/results');
  return abs;
}

/** Writes a FINAL file in one step that never replaces an existing file, and leaves no temporary file behind. */
export function writeFinal(path: string, file: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeScrubbedJson(tmp, file);
    linkSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const values = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []));
  const out = values('--out')[0];
  if (argv.length === 0) { process.stderr.write('usage: bun eval/runner/engine-bench/eval-gates.ts [--out <file>] [--provisional] [--answers f] [--speed f] [--correctness f] [--surface-parity f] [--suite f]... [--receipt f]... [--floors f] [--prereg f] [--preregistered-judge model]... [--engine-format-version n]\n'); return 2; }
  const roles = ['answers', 'speed', 'correctness', 'surface-parity', 'suite', 'receipt'] as const;
  const inputs: EvalGatesInput[] = roles.flatMap(role => values(`--${role}`).map(p => {
    const bytes = readFileSync(p);
    const abs = resolve(p);
    const rel = relative(REPO_ROOT, abs);
    return { role, path: rel.startsWith('..') ? abs : rel, json: JSON.parse(bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const strictValues = (name: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === name) {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) throw new Error(`${name} requires a value`);
        out.push(next);
        i++;
      } else if (a.startsWith(`${name}=`)) {
        const val = a.slice(name.length + 1);
        if (!val) throw new Error(`${name} requires a non-empty value`);
        out.push(val);
      }
    }
    return out;
  };
  const floorsArgs = strictValues('--floors');
  if (floorsArgs.length > 1) throw new Error('more than one --floors file; pass a single absolute-floors JSON file');
  let floors: AbsoluteFloorTable | null = null;
  let floorsSource: string | null = null;
  let floorsSourceSha256: string | null = null;
  if (floorsArgs.length === 1) {
    const absFloors = resolve(floorsArgs[0]!);
    const relFloors = relative(REPO_ROOT, absFloors);
    floorsSource = relFloors.startsWith('..') ? absFloors : relFloors;
    const floorsBytes = readFileSync(absFloors);
    floorsSourceSha256 = createHash('sha256').update(floorsBytes).digest('hex');
    floors = parseAbsoluteFloorTable(JSON.parse(floorsBytes.toString('utf8')));
  }
  const preregArgs = strictValues('--prereg');
  if (preregArgs.length > 1) throw new Error('more than one --prereg file; pass a single preregistration path');
  const preregPath = preregArgs[0] ?? null;
  const preregEntryArgs = strictValues('--prereg-entry');
  if (preregEntryArgs.length > 1) throw new Error('more than one --prereg-entry value; pass a single entry ID');
  const preregEntryId = preregEntryArgs[0];
  const preregJudgesArgs = strictValues('--preregistered-judge');
  const preregisteredJudges = preregJudgesArgs.length > 0 ? preregJudgesArgs : undefined;
  const evalsCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
  const file = buildEvalGates(inputs, {
    provisional: argv.includes('--provisional'),
    evalsCommit,
    engineFormatVersion: values('--engine-format-version')[0] ?? null,
    generatedAt: new Date().toISOString(),
    ops: PAIRED_OPS,
    peelTag: peelReleaseTag,
    floors,
    floorsSource,
    floorsSourceSha256,
    preregPath,
    preregEntryId,
    preregisteredJudges,
  });
  const path = outputPath(file, out);
  if (file.status === 'FINAL') writeFinal(path, requireEngineModes(file));
  else writeScrubbedJson(path, requireEngineModes(file));
  process.stdout.write(`E1 ${file.gates.E1.verdict}, E2 ${file.gates.E2.verdict}, E3 ${file.gates.E3.verdict}; criterion 8 ${file.swap_readiness_criterion_8.verdict}\n`);
  return 0;
}

if (import.meta.main) process.exit(main());

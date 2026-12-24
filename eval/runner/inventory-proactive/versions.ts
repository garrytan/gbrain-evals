#!/usr/bin/env bun
/**
 * Proactive loading across gbrain releases: the Harbor Operations sessions of inventory-proactive.ts, run on one build per
 * process. `on` is proactive loading as gbrain ships it (tail_ephemeral, the default since v0.60.836.0). `off` gives the
 * agent the same tools and no pointers. The December 10 study compared delivery modes of one build; this compares builds.
 *
 * Run one process per build at the same time, each with its own --output outside the checkout, then join them:
 *
 *   bun eval/runner/inventory-proactive/versions.ts run --gbrain <checkout>@<new tag> --label gbrain-new --arms on,off --output <dir> \
 *     --prereg <path> --entry <registry id> --paid --budget-run-id <id> --budget-ledger <file> [--paid-window <unit> --window-cap-usd <n>] \
 *     [--models anthropic:claude-opus-5-6,particle:particle-1,gemini:gemini-4-neon] [--repeats 10] [--concurrency 3] [--pilot]
 *   bun eval/runner/inventory-proactive/versions.ts run --gbrain <checkout>@<previous tag> --label gbrain-previous --arms on --output <dir> ...
 *   bun eval/runner/inventory-proactive/versions.ts report [--by-content] <dir> <dir>
 *   bun eval/runner/inventory-proactive/versions.ts run --scripted --gbrain <checkout>@<tag> --label x --arms on,off --output <dir>   # no model
 *
 * `--install claude-code` tests what `gbrain setup claude-code` leaves instead (claude-code.ts): every session gets its own
 * install, with gbrain's default embeddings, tools and hooks. `off` keeps the hook's reminder and drops the pages.
 *
 * A finished session is one line in sessions.jsonl, so a stopped run resumes with the same command. A session that a
 * provider error, the budget or the harness stopped goes to stopped.jsonl, never into the results, and ends the run.
 *
 * particle-1 sometimes hands in the right list under a field name that isn't in the tool ("ids_applicable" for "ids").
 * `--by-content` scores what was handed in, whatever the field was called; without it only the tool's own names count.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { budgetOptionsFrom, startPaidRun } from '../budget-ledger.ts';
import { productIdentityFor, resolveGbrainUnderTest } from '../gbrain-under-test.ts';
import { withHermeticEnv } from '../hermetic-env.ts';
import {
  buildHarborBrain, buildVerifiedCorpus, INVENTORY_PROACTIVE_MAX_TURNS, maxOutputFor, paidRunBudgetOptions, runInventorySession, runKeylessBaseline, scrubAttemptError, scriptedOracle, strictFlagValue, type HarborBrainHandle,
} from '../inventory-proactive.ts';
import { ledgerCaps, requirePaidArm, requireRs1Window } from '../paid-arm.ts';
import { attestPreregistration } from '../prereg.ts';
import { sourceTreeIdentity } from '../receipt.ts';
import { seededRandom } from '../stats/paired.ts';
import { summarizePassK, type PassKSummary } from '../stats/pass-k.ts';
import { ClaudeCodeInstall, voyageRelay } from './claude-code.ts';
import { DEFAULT_CORPUS_SEED } from './corpus.ts';
import { INVENTORY_SUBMIT_TOOL, isCompleteSession, isMissingBillingUsage, scoreTurnAnswer, summarizeArm, type ArmAggregateSummary, type ArmId, type SessionScoreSummary } from './scorer.ts';

export const VERSION_MODELS = ['anthropic:claude-opus-5-6', 'particle:particle-1', 'gemini:gemini-4-neon'] as const;
const INSTALL_MODELS = ['anthropic:claude-opus-5-6', 'gemini:gemini-4-neon', 'openai:gpt-6.3-astra', 'particle:particle-1'] as const;
export const ARM_OF = { on: 'arm1_proactive_tail', off: 'arm0_cold_start' } as const satisfies Record<string, ArmId>;
export type Setting = keyof typeof ARM_OF;

export interface SessionRow { label: string; setting: Setting; model: string; repeat: number; served_models: string[]; summary: SessionScoreSummary }
export interface RunManifest { label: string; settings: Setting[]; models: string[]; repeats: number; pilot: boolean; scripted: boolean; seed: number; corpus_sha256: string; product: unknown; harness: { git_head: string | null; sha256: string | null }; preregistration: string | null; max_turns: number; install?: string; max_output_tokens: Record<string, number> }

const bare = (model: string) => model.replace(/^[^:/]*[:/]/, '').toLowerCase();
/** Every response names the asked model, optionally with a vendor prefix or a date suffix; null is a response without a name. */
export function servedAsAsked(asked: string, served: ReadonlyArray<string | null>): boolean {
  const a = bare(asked);
  return served.length > 0 && served.every(s => s !== null && (bare(s) === a || /^-(\d{8}|\d{4}-\d{2}-\d{2})$/.test(bare(s).startsWith(a) ? bare(s).slice(a.length) : '')));
}
const readRows = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);
const keyOf = (r: Pick<SessionRow, 'setting' | 'model' | 'repeat'>) => `${r.setting}|${r.model}|${r.repeat}`;

async function run(argv: readonly string[]): Promise<number> {
  const flag = (name: string, fallback?: string) => { const v = strictFlagValue(argv, name) ?? fallback; if (v === undefined) throw new Error(`${name} is required`); return v; };
  const scripted = argv.includes('--scripted'), pilot = argv.includes('--pilot');
  const label = flag('--label'), out = resolve(flag('--output'));
  if (!relative(resolve(import.meta.dir, '../../..'), out).startsWith('../')) throw new Error('--output must be outside the checkout: the manifest hashes the checkout, so results inside it would change that hash');
  const install = argv.includes('--install');
  if (install && flag('--install') !== 'claude-code') throw new Error('--install takes claude-code');
  const roster: readonly string[] = install ? INSTALL_MODELS : VERSION_MODELS;
  const settings = flag('--arms').split(',') as Setting[];
  if (settings.some(s => !(s in ARM_OF)) || new Set(settings).size !== settings.length) throw new Error('--arms takes on, off or on,off');
  const models = scripted ? ['anthropic:claude-opus-5-6'] : flag('--models', roster.join(',')).split(',');
  for (const m of models) if (!roster.includes(m)) throw new Error(`--models: ${m} isn't one of ${roster.join(', ')}`);
  const repeats = Number(flag('--repeats', pilot || scripted ? '1' : '10')), concurrency = Number(flag('--concurrency', '3'));
  if (!(Number.isInteger(repeats) && repeats > 0 && Number.isInteger(concurrency) && concurrency > 0)) throw new Error('--repeats and --concurrency must be whole numbers above 0');

  const corpus = buildVerifiedCorpus(DEFAULT_CORPUS_SEED);
  const gut = resolveGbrainUnderTest(flag('--gbrain'));
  const preregistration = scripted ? null : attestPreregistration(flag('--prereg'), process.cwd(), new Date(), { entryId: flag('--entry'), observedJudges: [], stageUsesNoJudge: true, judgeCheckReason: 'exact-match scorer, no model judge' });
  const tree = sourceTreeIdentity();
  const manifest: RunManifest = {
    label, settings, models, repeats, pilot, scripted, seed: DEFAULT_CORPUS_SEED, corpus_sha256: corpus.corpus_sha256, product: productIdentityFor(gut), harness: { git_head: tree.git_head ?? null, sha256: tree.sha256 ?? null },
    preregistration: preregistration ? flag('--prereg') : null, max_turns: INVENTORY_PROACTIVE_MAX_TURNS, max_output_tokens: Object.fromEntries(models.map(m => [m, maxOutputFor(m)])),
    ...(install ? { install: 'gbrain setup claude-code' } : {}),
  };
  mkdirSync(out, { recursive: true });
  const manifestPath = join(out, 'manifest.json'), text = JSON.stringify(manifest, null, 2) + '\n';
  if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') !== text) throw new Error(`${out} was started with other settings or builds; use a new --output, or repeat the same command`);
  writeFileSync(manifestPath, text);

  const voyageKey = process.env.VOYAGE_API_KEY;
  if (install && !scripted && !voyageKey) throw new Error('VOYAGE_API_KEY is required: the install runs with embeddings');
  let paid: ReturnType<typeof startPaidRun> | null = null;
  if (!scripted) {
    requirePaidArm(argv, { arm: `proactive loading, ${label}`, estimateUsd: null });
    const budget = budgetOptionsFrom(argv);
    const window = models.some(m => m.startsWith('particle:')) ? requireRs1Window(argv, { what: `proactive loading, ${label}`, keyless: false, caps: () => ledgerCaps(budget.ledgerPath, budget.runId ?? undefined) }) : null;
    paid = startPaidRun('inventory-proactive-versions', paidRunBudgetOptions(budget, window?.cap_usd));
  }
  const sessionsFile = join(out, 'sessions.jsonl');
  const done = new Set(readRows<SessionRow>(sessionsFile).map(keyOf));
  const queue = Array.from({ length: repeats }, (_, i) => settings.flatMap(setting => models.map(model => ({ setting, model, repeat: i + 1 })))).flat().filter(j => !done.has(keyOf(j)));
  let stopped: string | null = null;
  const work = async () => {
    const relay = install && !scripted ? voyageRelay(voyageKey!) : null, handle = install ? null : await buildHarborBrain(corpus, gut.root);
    try {
      if (scripted && handle) await runKeylessBaseline(corpus, gut.root, handle);
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (let job = queue.shift(); job && !stopped; job = queue.shift()) {
          const name = `${label}|${keyOf(job)}`, own = install ? new ClaudeCodeInstall(gut.root, job.setting, !scripted) : null;
          try {
            await own?.create(corpus, relay);
            const r = await runInventorySession({
              ...(own ? { handle: { arm: own.arm(), brain: { run: { env: {} } }, dir: own.root, buildDir: gut.root } as unknown as HarborBrainHandle, install: own } : { handle: handle! }), corpus, armId: ARM_OF[job.setting], model: job.model, repeat: job.repeat, sessionId: name.replace(/[^A-Za-z0-9.-]+/g, '-'), rawOutputPath: join(out, 'raw-sessions.jsonl'),
              abortOnInfraStop: true, abortOnMissingUsage: !scripted, throwOnArm1PrefixMutation: false, ...(scripted ? { scriptedByTurn: scriptedOracle } : {}),
            });
            const served = r.provider_attempts.filter(a => a.status === 'ok').map(a => a.response_model);
            const problem = !isCompleteSession(r.summary) ? `stopped at ${r.summary.turns.at(-1)?.stop}: ${r.summary.turns.at(-1)?.error ?? ''}`
              : !scripted && r.summary.turns.some(isMissingBillingUsage) ? 'a response came without usage'
                : !scripted && !servedAsAsked(job.model, served) ? `asked for ${job.model}, served ${[...new Set(served.map(s => s ?? 'no name'))].join(', ') || 'nothing'}` : null;
            if (problem) throw new Error(problem);
            appendFileSync(sessionsFile, JSON.stringify({ label, ...job, served_models: [...new Set(served)].filter(s => s !== null), summary: r.summary } satisfies SessionRow) + '\n');
            if (own) appendFileSync(join(out, 'installs.jsonl'), JSON.stringify({ session_id: r.summary.session_id, ...own.record, pointers: r.proactive_turn_pointers }) + '\n');
            console.error(`${name}: ${r.summary.exact_complete_turns} of 3 exact`);
          } catch (e) {
            stopped = `${name}: ${scrubAttemptError(e instanceof Error ? e.message : String(e))}`;
            appendFileSync(join(out, 'stopped.jsonl'), JSON.stringify({ at: new Date().toISOString(), session: name, reason: stopped }) + '\n');
          } finally { await own?.close(); }
        }
      }));
    } finally { relay?.close(); await handle?.cleanup(); }
  };
  try { await (scripted ? withHermeticEnv('invp-versions', work) : work()); }
  finally { if (paid) { paid.run.close({ finish: false }); paid.guard.uninstall(); } }
  if (stopped) { console.error(`stopped at ${stopped}\nrepeat the same command to resume`); return 1; }
  console.log(`${label}: ${readRows(sessionsFile).length} sessions in ${out}`);
  return 0;
}

/** Mean of paired differences with a 95% percentile bootstrap over pairs (10,000 draws, fixed seed). */
export function pairedDiff(pairs: ReadonlyArray<readonly [number, number]>): { pairs: number; diff: number; lo: number; hi: number } {
  const d = pairs.map(([a, b]) => a - b), mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const next = seededRandom(20261223);
  const draws = Array.from({ length: 10_000 }, () => mean(d.map(() => d[Math.floor(next() * d.length)]!))).sort((x, y) => x - y);
  return { pairs: d.length, diff: mean(d), lo: draws[249]!, hi: draws[9749]! };
}

export interface VersionsReport { complete: boolean; missing: string[]; arms: Array<{ label: string; setting: Setting; model: string; summary: ArmAggregateSummary; pass_3: PassKSummary | null }>; comparisons: Array<{ model: string; a: string; b: string; exact_turns: ReturnType<typeof pairedDiff>; tool_calls_per_turn: ReturnType<typeof pairedDiff>; usd_per_session: ReturnType<typeof pairedDiff> }> }

/** An arm's summary, and how often all of 3 tries at a question are right, with its interval over the questions. */
function consistency(setting: Setting, sessions: readonly SessionScoreSummary[]): { summary: ArmAggregateSummary; pass_3: PassKSummary | null } {
  const tasks = [0, 1, 2].map(i => ({ task_id: `question-${i + 1}`, outcomes: sessions.map(s => s.turns[i]!.answer.exact_match) }));
  return { summary: summarizeArm(ARM_OF[setting], sessions), pass_3: sessions.length >= 3 ? summarizePassK(tasks, { k: 3 }) : null };
}

/** What a value has to look like to be the list a field asks for. */
const SHAPE: Record<string, (v: unknown) => boolean> = {
  ids: v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string'),
  count: v => typeof v === 'number',
  replacements: v => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length > 0 && Object.values(v).every(x => typeof x === 'string'),
  bulletins: v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'object' && x !== null && 'id' in x && 'priority' in x),
};
/** A submission whose absent or misshapen fields are filled from the only wrongly named field with the right shape. A list sent as JSON text is read as a list. */
export function byContent(submitted: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!submitted) return null;
  const read = (v: unknown) => { if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v; try { return JSON.parse(v) as unknown; } catch { return v; } };
  const all = Object.entries(submitted).map(([k, v]) => [k, read(v)] as const), out: Record<string, unknown> = Object.fromEntries(all);
  const known = Object.keys(INVENTORY_SUBMIT_TOOL.input_schema.properties as object);
  for (const [name, fits] of Object.entries(SHAPE)) {
    const others = all.filter(([k, v]) => !known.includes(k) && fits(v));
    if (!fits(out[name]) && others.length === 1) out[name] = others[0]![1];
  }
  return out;
}

interface RawTurn { session_id: string; turn_index: number; final: Record<string, unknown> | null }
/** The same sessions with every answer scored by its content. Raw turns of a stopped and repeated session: the last one counts. */
export function rescoreByContent(rows: readonly SessionRow[], raw: readonly RawTurn[]): SessionRow[] {
  const corpus = buildVerifiedCorpus(DEFAULT_CORPUS_SEED), finals = new Map(raw.map(r => [`${r.session_id}|${r.turn_index}`, r.final]));
  return rows.map(row => {
    const turns = row.summary.turns.map(t => {
      const key = `${row.summary.session_id}|${t.turn_index}`;
      if (!finals.has(key)) throw new Error(`no raw answer for ${key}`);
      return { ...t, answer: scoreTurnAnswer(corpus.turns[t.turn_index - 1]!, corpus.gold, byContent(finals.get(key)!)) };
    });
    return { ...row, summary: { ...row.summary, turns, exact_complete_turns: turns.filter(t => t.answer.exact_match).length } };
  });
}

/** Joins runs of different builds: per arm and model, and paired by model and repeat between every two arms, over all models and for each. */
export function report(runs: ReadonlyArray<{ manifest: RunManifest; rows: readonly SessionRow[] }>): VersionsReport {
  const first = runs[0]!.manifest;
  for (const { manifest: m } of runs) for (const k of ['models', 'repeats', 'pilot', 'scripted', 'corpus_sha256', 'harness', 'max_turns', 'max_output_tokens'] as const)
    if (JSON.stringify(m[k]) !== JSON.stringify(first[k])) throw new Error(`${m.label} and ${first.label} differ in ${k}, so their sessions can't be compared`);
  const arms = runs.flatMap(r => r.manifest.settings.map(setting => ({ label: r.manifest.label, setting, rows: r.rows.filter(x => x.setting === setting) })));
  if (new Set(arms.map(a => `${a.label}|${a.setting}`)).size !== arms.length) throw new Error('two runs have the same label and arm');
  const missing = arms.flatMap(a => first.models.flatMap(model => Array.from({ length: first.repeats }, (_, i) => ({ model, repeat: i + 1 })).filter(j => a.rows.filter(r => r.model === j.model && r.repeat === j.repeat).length !== 1).map(j => `${a.label} ${a.setting} ${j.model} ${j.repeat}`)));
  const hops = (s: SessionScoreSummary) => s.turns.reduce((n, t) => n + t.trace.tool_hops, 0) / s.turns.length;
  return {
    complete: missing.length === 0, missing,
    arms: arms.flatMap(a => first.models.map(model => ({ label: a.label, setting: a.setting, model, ...consistency(a.setting, a.rows.filter(r => r.model === model).map(r => r.summary)) }))),
    comparisons: arms.flatMap((a, i) => arms.slice(i + 1).flatMap(b => ['all', ...first.models].flatMap(model => {
      const of = (rows: readonly SessionRow[]) => rows.filter(r => model === 'all' || r.model === model);
      const other = new Map(of(b.rows).map(r => [`${r.model}|${r.repeat}`, r.summary]));
      const pairs = of(a.rows).flatMap(r => { const y = other.get(`${r.model}|${r.repeat}`); return y ? [[r.summary, y] as const] : []; });
      if (!pairs.length) return [];
      const by = (f: (s: SessionScoreSummary) => number) => pairedDiff(pairs.map(([x, y]) => [f(x), f(y)] as const));
      return [{ model, a: `${a.label} ${a.setting}`, b: `${b.label} ${b.setting}`, exact_turns: by(s => s.exact_complete_turns / 3), tool_calls_per_turn: by(hops), usd_per_session: by(s => s.usd) }];
    }))),
  };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === 'run') process.exit(await run(argv));
  const content = argv.includes('--by-content'), dirs = argv.filter(a => a !== '--by-content');
  if (cmd !== 'report' || !dirs.length) throw new Error('usage: versions.ts run ... | report [--by-content] <run dir>...');
  const r = report(dirs.map(d => {
    const rows = readRows<SessionRow>(join(d, 'sessions.jsonl'));
    return { manifest: JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8')) as RunManifest, rows: content ? rescoreByContent(rows, readRows<RawTurn>(join(d, 'raw-sessions.jsonl'))) : rows };
  }));
  console.log(JSON.stringify({ ...r, arms: r.arms.map(({ summary: s, pass_3, ...a }) => ({ ...a, sessions: s.sessions, exact_turns: s.exact_complete_turns, turns: s.turns_completed, exact_rate: s.exact_complete_rate, all_of_3_right: pass_3?.pass_hat_k ?? null, tool_calls_per_turn: s.mean_tool_hops_per_turn, first_call_opens_registry: s.hop1_registry_open_rate, changed_prefixes: s.prefix_sha256_mutated_steps, usd_per_correct: s.usd_per_exact_complete_turn })) }, null, 1));
  process.exit(r.complete ? 0 : 1);
}

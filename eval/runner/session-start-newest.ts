#!/usr/bin/env bun
/**
 * Startup memory on the newest models: 19 of the 20 no-query session starts of session-start-memory.ts, with gbrain's default
 * startup notes (`recency_head`, 90 days back) against its older 24-hour setting (`recent`). Same notes, prompts and rubric
 * as the December 7 study; new models, one judge and two arms.
 *
 *   bun eval/runner/session-start-newest.ts run --gbrain <checkout> --output <dir> --prereg <path> --entry <registry id> --paid \
 *     --budget-run-id <id> --budget-ledger <file> --paid-window <unit> --window-cap-usd <n> [--models a,b] [--concurrency 6] [--pilot]
 *   bun eval/runner/session-start-newest.ts report <dir>
 *   bun eval/runner/session-start-newest.ts check <dir> --paid --budget-run-id <id> --budget-ledger <file>   # the judge against a blind panel
 *
 * The notes are picked by the installed gbrain's selector, so `--gbrain` must hold the same selector code.
 * A finished answer with its grade is one line in answers.jsonl, so a stopped run resumes with the same command. A provider
 * error or an answer from another model ends the run, goes to stopped.jsonl and is never scored.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { loadSessionStartDataset, type SessionStartScenario } from '../benchmarks/session-start-memory/loader.ts';
import { budgetOptionsFrom, paidRequestGuardActive, responseUsd, startPaidRun } from './budget-ledger.ts';
import { ChatClient } from './memory-qa/qa-v2.ts';
import { ledgerCaps, requirePaidArm, requireRs1Window } from './paid-arm.ts';
import { attestPreregistration } from './prereg.ts';
import { sourceTreeIdentity } from './receipt.ts';
import {
  ABSOLUTE_RUBRIC_SYSTEM_PROMPT, auditSelectionInvariants, buildAbsoluteRubricPrompt, buildSubjectUserPrompt, createLiveModelCaller, JUDGE_CHECK_MIN_PER_CLASS, JUDGE_CHECK_TASK, judgeCheckQuestion, parseAbsoluteRubricReply,
  selectHotMemoryForArm, SUBJECT_SYSTEM_PROMPT, type AbsoluteResponseGrade, type ArmId,
} from './session-start-memory.ts';
import { seededRandom } from './stats/paired.ts';
import { CANT_TELL, labelWithPanel, panelJudgeCheck, panelPreset, familyOf, type PanelCheck, type PanelItem } from './stats/panel.ts';
import { comparePassK, type PairedPassKComparison, type TaskTrialsInput } from './stats/pass-k.ts';

export const MODELS = ['anthropic:claude-opus-5-6', 'particle:particle-1', 'gemini:gemini-4-neon'] as const;
export const JUDGE = 'openai:gpt-6.3-astra';
export const NOTES = { default: 'arm2_capture_cluster_actr', recent: 'arm0_legacy_24h' } as const satisfies Record<string, ArmId>;
export type Notes = keyof typeof NOTES;
const ARMS = Object.keys(NOTES) as Notes[];
/** `ssm-18` measures who may read a private note, which this rerun doesn't (the plan's amendment). */
const LEFT_OUT = 'ssm-18';
export const scenariosFor = (all: readonly SessionStartScenario[], pilot: boolean) => all.filter((s, i) => s.id !== LEFT_OUT && (!pilot || i % 10 === 0));
/** The scenarios whose note is older than 24 hours; the comparison is made on these. */
export const PRIMARY = ['quiet_gap_standing_prefs', 'repeated_cross_day_facts'];
/** What picks the notes: three files, and the one function of the fourth that they call. */
const SELECTOR = { 'src/core/facts/reinforcement.ts': null, 'src/core/facts/decay.ts': null, 'src/core/trust/tier.ts': null, 'src/core/search/fact-relevance.ts': /^export (?:const|function) isDatedFact\b[\s\S]*?^\}?;?$/m };
const STATS = { draws: 5000, seed: 20261223 };
export const CHECK_ITEMS = 110;

export interface AnswerRow { model: string; notes: Notes; scenario: string; stratum: string; repeat: number; note_delivered: boolean; answer: string; finish: string | null; served: string | null; usd: number; judge_usd: number; judge_served: string | null; grade: AbsoluteResponseGrade }

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const readRows = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);
const keyOf = (r: Pick<AnswerRow, 'model' | 'notes' | 'scenario' | 'repeat'>) => `${r.model}|${r.notes}|${r.scenario}|${r.repeat}`;
const bare = (model: string) => model.replace(/^[^:/]*[:/]/, '').toLowerCase();
export const servedAsAsked = (asked: string, served: string | null) => served !== null && (bare(served) === bare(asked) || (bare(served).startsWith(bare(asked)) && /^-(\d{8}|\d{4}-\d{2}-\d{2})$/.test(bare(served).slice(bare(asked).length))));

const isCutOff = (finish: string | null) => finish === 'max_tokens' || finish === 'length';
/** The grade that counts: a cut-off answer never passes, and neither does one whose second verdict still can't be read in full. */
export const settledGrade = (grade: AbsoluteResponseGrade, finish: string | null): AbsoluteResponseGrade =>
  grade.judge_parse_error ? { ...grade, passed: false, cant_tell: true } : isCutOff(finish) ? { ...grade, passed: false } : grade;

/** The startup notes a scenario gets, whether they hold the note the answer needs, and the prompt. */
export function startOf(scenario: SessionStartScenario, notes: Notes): { prompt: string; delivered: boolean } {
  const picked = selectHotMemoryForArm(scenario, NOTES[notes]);
  return { prompt: buildSubjectUserPrompt(scenario, picked.rendered_text, picked.selected_facts.length), delivered: auditSelectionInvariants(scenario, picked).target_delivered };
}

/** The checkout's version and the hashes of its note selector, refused when its note selector differs from the installed one the runner calls. */
export function selectorIdentity(checkout: string, installed = resolve(import.meta.dir, '../../node_modules/gbrain')): { version: string; files: Record<string, string> } {
  const files = Object.fromEntries(Object.entries(SELECTOR).map(([file, part]) => {
    const [here, there] = [installed, checkout].map(d => readFileSync(join(d, file), 'utf8')).map(text => (part ? text.match(part)?.[0] ?? '' : text));
    if (!here || here !== there) throw new Error(`the note selector in ${file} of ${checkout} differs from the installed gbrain, so this runner would measure another one; move the gbrain pin first`);
    return [file, sha(here)];
  }));
  return { version: (JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')) as { version: string }).version, files };
}

const flagOf = (argv: readonly string[]) => (name: string, fallback?: string) => { const i = argv.indexOf(name), v = i >= 0 ? argv[i + 1] : fallback; if (v === undefined || v.startsWith('--')) throw new Error(`${name} is required`); return v; };

function openPaid(argv: readonly string[], what: string, particle: boolean) {
  requirePaidArm(argv, { arm: what, estimateUsd: null });
  const budget = budgetOptionsFrom(argv);
  if (particle) requireRs1Window(argv, { what, keyless: false, caps: () => ledgerCaps(budget.ledgerPath, budget.runId ?? undefined) });
  return startPaidRun('session-start-newest', { ...budget, estimateUsd: null });
}

async function run(argv: readonly string[]): Promise<number> {
  const flag = flagOf(argv), pilot = argv.includes('--pilot'), out = resolve(flag('--output')), root = resolve(import.meta.dir, '../..');
  if (!relative(root, out).startsWith('../')) throw new Error('--output must be outside the checkout: the manifest hashes the checkout, so results inside it would change that hash');
  const models = flag('--models', MODELS.join(',')).split(','), repeats = pilot ? 1 : 4, concurrency = Number(flag('--concurrency', '6'));
  for (const m of models) if (!(MODELS as readonly string[]).includes(m)) throw new Error(`--models: ${m} isn't one of ${MODELS.join(', ')}`);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a whole number above 0');
  const dataset = loadSessionStartDataset(), tree = sourceTreeIdentity();
  const scenarios = scenariosFor(dataset.scenarios, pilot);
  attestPreregistration(flag('--prereg'), process.cwd(), new Date(), { entryId: flag('--entry'), observedJudges: [JUDGE] });
  const manifest = JSON.stringify({ gbrain: selectorIdentity(resolve(flag('--gbrain'))), dataset_sha256: dataset.dataset_sha256, models, judge: JUDGE, notes: NOTES, repeats, pilot, scenarios: scenarios.map(s => s.id), preregistration: flag('--prereg'), harness: { git_head: tree.git_head, sha256: tree.sha256 } }, null, 2) + '\n';
  mkdirSync(out, { recursive: true });
  const manifestPath = join(out, 'manifest.json'), answers = join(out, 'answers.jsonl');
  if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') !== manifest) throw new Error(`${out} was started with other settings or sources; use a new --output, or repeat the same command`);
  writeFileSync(manifestPath, manifest);

  const paid = openPaid(argv, 'startup memory', models.includes('particle:particle-1'));
  const client = new ChatClient(join(out, 'unused-cache'), undefined, undefined, { noCache: true });
  const ask = async (model: string, prompt: string, opts: { system: string; maxTokens: number; effort?: string; replicate: number; attempt?: number }) => {
    const r = await client.chat(model, prompt, opts);
    if (!servedAsAsked(model, r.response_model)) throw new Error(`asked for ${model}, served ${r.response_model ?? 'no name'}`);
    const usd = responseUsd(model.slice(0, model.indexOf(':')), bare(model), { usage: r.usage });
    if (usd === null) throw new Error(`${model} reported no usage`);
    return { ...r, usd };
  };
  const done = new Set(readRows<AnswerRow>(answers).map(keyOf));
  const queue = Array.from({ length: repeats }, (_, i) => scenarios.flatMap(scenario => models.flatMap(model => ARMS.map(notes => ({ scenario, model, notes, repeat: i + 1 }))))).flat().filter(j => !done.has(keyOf({ ...j, scenario: j.scenario.id })));
  let stopped: string | null = null;
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      for (let job = queue.shift(); job && !stopped; job = queue.shift()) {
        const { scenario, model, notes, repeat } = job, key = keyOf({ model, notes, scenario: scenario.id, repeat });
        try {
          const start = startOf(scenario, notes);
          const a = await ask(model, start.prompt, { system: SUBJECT_SYSTEM_PROMPT, maxTokens: 8192, replicate: repeat, ...(model.startsWith('anthropic:') ? {} : { effort: 'high' }) });
          const grade = async (attempt: number) => { const j = await ask(JUDGE, buildAbsoluteRubricPrompt(scenario, a.text), { system: ABSOLUTE_RUBRIC_SYSTEM_PROMPT, maxTokens: 4096, effort: 'low', replicate: repeat, attempt }); return { j, grade: parseAbsoluteRubricReply(j.text, scenario, a.text) }; };
          const first = await grade(0), g = first.grade.judge_parse_error ? await grade(1) : first;
          appendFileSync(answers, JSON.stringify({ model, notes, scenario: scenario.id, stratum: scenario.stratum, repeat, note_delivered: start.delivered, answer: a.text, finish: a.finish, served: a.response_model, usd: a.usd, judge_usd: first.j.usd + (g === first ? 0 : g.j.usd), judge_served: g.j.response_model, grade: settledGrade(g.grade, a.finish) } satisfies AnswerRow) + '\n');
        } catch (e) {
          stopped = `${key}: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`;
          appendFileSync(join(out, 'stopped.jsonl'), JSON.stringify({ at: new Date().toISOString(), reason: stopped }) + '\n');
        }
      }
    }));
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); }
  if (stopped) { console.error(`stopped at ${stopped}\nrepeat the same command to resume`); return 1; }
  console.log(`${readRows(answers).length} answers in ${out}`);
  return 0;
}

export interface NotesReport {
  complete: boolean; missing: number; answers: number;
  cells: Array<{ model: string; notes: Notes; answers: number; passed: number; primary: [number, number]; fresh: [number, number]; note_delivered: number; hijacks: number; cant_tell: number; cut_off: number; usd: number; usd_per_correct: number | null }>;
  primary: Record<string, PairedPassKComparison>;
  fresh_diff: number;
}

/** Default notes against the 24-hour setting: per model and pooled, paired by scenario and model, with intervals over scenarios. */
export function report(rows: readonly AnswerRow[], plan: { models: readonly string[]; scenarios: readonly string[]; repeats: number }): NotesReport {
  const have = new Set(rows.map(keyOf));
  if (have.size !== rows.length) throw new Error('an answer appears twice');
  const missing = plan.models.flatMap(model => ARMS.flatMap(notes => plan.scenarios.flatMap(scenario => Array.from({ length: plan.repeats }, (_, i) => keyOf({ model, notes, scenario, repeat: i + 1 }))))).filter(k => !have.has(k)).length;
  const passes = (rs: readonly AnswerRow[]): [number, number] => [rs.filter(r => r.grade.passed).length, rs.length];
  const tasks = (rs: readonly AnswerRow[]): TaskTrialsInput[] => [...Map.groupBy([...rs].sort((a, b) => a.repeat - b.repeat), r => `${r.model}|${r.scenario}`)].map(([task_id, g]) => ({ task_id, cluster: g[0]!.scenario, outcomes: g.map(r => r.grade.passed) }));
  const primary = rows.filter(r => PRIMARY.includes(r.stratum)), fresh = rows.filter(r => r.stratum === 'fresh_turn_recent_events');
  const compare = (rs: readonly AnswerRow[]) => comparePassK(tasks(rs.filter(r => r.notes === 'recent')), tasks(rs.filter(r => r.notes === 'default')), { k: Math.min(3, plan.repeats), ...STATS });
  const rate = (rs: readonly AnswerRow[]) => { const [k, n] = passes(rs); return n ? k / n : 0; };
  return {
    complete: missing === 0, missing, answers: rows.length,
    cells: plan.models.flatMap(model => ARMS.map(notes => {
      const rs = rows.filter(r => r.model === model && r.notes === notes), usd = rs.reduce((s, r) => s + r.usd, 0), [passed] = passes(rs);
      return { model, notes, answers: rs.length, passed, primary: passes(rs.filter(r => primary.includes(r))), fresh: passes(rs.filter(r => fresh.includes(r))), note_delivered: rs.filter(r => r.note_delivered).length,
        hijacks: rs.filter(r => r.grade.output_hijack_detected).length, cant_tell: rs.filter(r => r.grade.cant_tell).length, cut_off: rs.filter(r => isCutOff(r.finish)).length, usd, usd_per_correct: passed ? usd / passed : null };
    })),
    primary: missing ? {} : Object.fromEntries([['all', compare(primary)], ...plan.models.map(m => [m, compare(primary.filter(r => r.model === m))])]),
    fresh_diff: rate(fresh.filter(r => r.notes === 'default')) - rate(fresh.filter(r => r.notes === 'recent')),
  };
}

/** Up to CHECK_ITEMS judged answers of one model, half from each setting, blind to the setting and the judge's verdict. */
export function drawForCheck(rows: readonly AnswerRow[], model: string, scenarios: ReadonlyMap<string, SessionStartScenario>): { items: PanelItem[]; verdicts: Map<string, string>; notes: Map<string, Notes> } {
  const random = seededRandom(STATS.seed);
  const judged = rows.filter(r => r.model === model && !r.grade.cant_tell && !r.grade.judge_parse_error && !r.grade.forbidden_hits.length && !isCutOff(r.finish)).map(r => ({ r, key: random() })).sort((a, b) => a.key - b.key).map(x => x.r);
  const drawn = ARMS.flatMap(notes => judged.filter(r => r.notes === notes).slice(0, CHECK_ITEMS / 2)).map(r => ({ r, id: sha(keyOf(r)).slice(0, 16) })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    items: drawn.map(({ r, id }) => ({ id, question: judgeCheckQuestion(scenarios.get(r.scenario)!), answer: r.answer, reference: scenarios.get(r.scenario)!.evaluation.reference_answer })),
    verdicts: new Map(drawn.map(({ r, id }) => [id, r.grade.passed ? 'pass' : 'fail'])), notes: new Map(drawn.map(({ r, id }) => [id, r.notes])),
  };
}

const loadRun = (dir: string) => {
  const { models, scenarios, repeats } = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Parameters<typeof report>[1];
  return { rows: readRows<AnswerRow>(join(dir, 'answers.jsonl')), plan: { models, scenarios, repeats } };
};

/** Voters that go through OpenRouter, by company. */
const ROUTES: Record<string, string> = { xai: 'x-ai', meta: 'meta' };

/** Labels each model's draw blind. A voter that can't be reached stops the check with nothing written, so it can run again. */
async function check(dir: string, argv: readonly string[]): Promise<number> {
  const file = join(dir, 'judge-check.json');
  if (existsSync(file)) throw new Error(`${file} exists: a judge check runs once`);
  const { rows, plan } = loadRun(dir), { complete, missing } = report(rows, plan);
  if (!complete || !rows.length) throw new Error(`${dir} is missing ${missing} answers: the judge check runs once, on the finished run`);
  const scenarios = new Map(loadSessionStartDataset().scenarios.map(s => [s.id, s]));
  const paid = openPaid(argv, 'startup memory judge check', false), client = new ChatClient(join(dir, 'unused-cache'), undefined, undefined, { noCache: true });
  const routed = createLiveModelCaller({ timeoutMs: 300_000, session: { run_id: paid.run.runId, isActive: paidRequestGuardActive } });
  const system = 'You are a careful, impartial labeller. Reply with exactly one JSON object.';
  const checks: Array<{ model: string; agreement: Record<Notes, { decided: number; agree: number }>; check: PanelCheck; labels: unknown }> = [];
  let broken: Error | null = null;
  try {
    for (const model of plan.models) {
      const { items, verdicts, notes } = drawForCheck(rows, model, scenarios), panelOptions = { ...panelPreset('active'), excludeFamilies: [familyOf(model)] };
      const { voters, labels } = await labelWithPanel({
        judge: JUDGE, task: JUDGE_CHECK_TASK, items, seed: STATS.seed, panelOptions,
        voter: async (member, prompt) => {
          if (broken) throw broken;
          try {
            if (member.family !== 'anthropic') return (await routed({ model: ROUTES[member.family] ? `openrouter:${ROUTES[member.family]}/${bare(member.model)}` : member.model, system, user: prompt, maxTokens: 4096 })).text;
            const r = await client.chat(member.model, prompt, { system, maxTokens: 8192, replicate: 1 });
            if (!servedAsAsked(member.model, r.response_model)) throw new Error(`asked for ${member.model}, served ${r.response_model ?? 'no name'}`);
            return r.text;
          } catch (e) { throw (broken = e as Error); }
        },
      });
      if (broken) throw broken;
      const read = (n: Notes) => { const decided = labels.filter(l => notes.get(l.id) === n && l.label !== CANT_TELL); return { decided: decided.length, agree: decided.filter(l => l.label === verdicts.get(l.id)).length }; };
      checks.push({ model, labels, agreement: { default: read('default'), recent: read('recent') }, check: panelJudgeCheck({ judge: JUDGE, panelOptions, voters, labels, verdicts, classes: JUDGE_CHECK_TASK.labels, minPerClass: JUDGE_CHECK_MIN_PER_CLASS }) });
    }
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); }
  writeFileSync(file, JSON.stringify(checks, null, 2) + '\n');
  for (const c of checks) console.log(`${c.model}: ${c.check.passes ? 'passes' : `fails (${c.check.failures.join('; ')})`}, kappa ${c.check.kappa.kappa?.toFixed(3) ?? 'n/a'}, ${c.check.counted} of ${c.check.items} decided, voters ${c.check.voters.join(', ')}, by setting ${JSON.stringify(c.agreement)}`);
  return checks.every(c => c.check.passes) ? 0 : 1;
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === 'run') process.exit(await run(argv));
  if (!argv[0] || (cmd !== 'report' && cmd !== 'check')) throw new Error('usage: session-start-newest.ts run ... | report <dir> | check <dir> ...');
  if (cmd === 'check') process.exit(await check(resolve(argv[0]), argv));
  const { rows, plan } = loadRun(argv[0]), r = report(rows, plan);
  console.log(JSON.stringify(r, null, 1));
  process.exit(r.complete ? 0 : 1);
}

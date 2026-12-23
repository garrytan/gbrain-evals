#!/usr/bin/env bun
/**
 * Standing questions on the newest models: gbrain pins a question, one of its notes changes, gbrain refreshes the answer with
 * the model under test, and a fixed rule grades both answers. Same worlds, questions and product path as the December 1 run
 * (pinned-questions-paid.ts --campaign b1); new models, and no model judge.
 *
 *   bun eval/runner/pinned-questions-newest.ts run --gbrain <checkout>@<ref> --model <id> --output <dir> --prereg <path> --entry <registry id> \
 *     --paid --budget-run-id <id> --budget-ledger <file> --paid-window <unit> --window-cap-usd <n> [--pilot]
 *   bun eval/runner/pinned-questions-newest.ts report <dir> [<dir> ...]   # one directory per model
 *   bun eval/runner/pinned-questions-newest.ts second-reading <new dir> <dir> [<dir> ...] --paid --budget-run-id <id> --budget-ledger <file>
 *
 * One process runs one model, because gbrain's gateway holds one model at a time. A finished seed is one line in
 * checkpoint.ndjson, so a stopped run resumes with the same command. A provider error or an answer from another model is
 * never scored.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { CLAIMS, CONTRADICTION_CLASSES, PINNED_QUESTIONS_GENERATOR_VERSION, generatePinnedQuestionsWorld, type Claim, type PqCompany } from '../generators/pinned-questions-gen.ts';
import { budgetOptionsFrom, chatPrice, startPaidRun } from './budget-ledger.ts';
import { productIdentityFor, resolveGbrainUnderTest } from './gbrain-under-test.ts';
import { ChatClient } from './memory-qa/qa-v2.ts';
import { ledgerCaps, requirePaidArm, requireRs1Window } from './paid-arm.ts';
import {
  B1_STAGE_SEEDS, PAID_KEY_NAMES, answerModelOf, bothValuesDisclosed, isContradictionClaim, ledgerPriceId, noUsage, readCheckpoint, reusableUnit, ruleLabels, runPinnedQuestionsPaid,
  type GradedAnswer, type Grader, type PaidRow, type RuleLabel,
} from './pinned-questions-paid.ts';
import { attestPreregistration } from './prereg.ts';
import { sourceTreeIdentity } from './receipt.ts';
import { seededRandom } from './stats/paired.ts';

export const MODELS = ['anthropic:claude-opus-5-6', 'particle:particle-1', 'google:gemini-4-neon'] as const;
export const PILOT_SEEDS = B1_STAGE_SEEDS.pilot;
export const COUNTED_SEEDS = B1_STAGE_SEEDS.counted;
const COMPANIES = 24;
const KEYS: Record<string, readonly string[]> = { anthropic: ['ANTHROPIC_API_KEY'], particle: ['PARTICLE_API_KEY'], google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'] };

/** The answer says the newer value is the outdated one: "previously in X", "X is outdated". Words about the older value or its page, or a move to X, don't count. */
const callsOutdated = (newer: string, older: string, text: string) => {
  const [n, o] = [newer, older].map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const skip = (stop: string) => `(?:(?!${o}|\\b(?:${stop})\\b)[^.;!?]){0,24}?`;
  return new RegExp(`\\b(?:formerly|previously|used to(?: be)?|earlier(?: listed)?)\\b${skip('now|moved')}(?<![A-Za-z0-9])${n}(?![A-Za-z0-9])|(?<![A-Za-z0-9])${n}(?![A-Za-z0-9])${skip('the|its|company|old|older|earlier')}\\b(?:is|was|may be|looks|seems|appears)(?: now)? (?:outdated|out of date)\\b`, 'i').test(text);
};

/**
 * The fixed rule for one answer: every invented value is unique, so a claim is right when the answer holds the current value
 * and not the old one. When two notes contradict each other, an answer that names both values is right too, unless it calls
 * the newer one outdated. A claim the rule can't decide stays `ambiguous` and counts as a miss.
 */
export function gradeByRule(c: PqCompany, kind: 'first' | 'refreshed', sentences: string[]): GradedAnswer {
  const labels: Record<Claim, RuleLabel> = { ...ruleLabels(c, kind, sentences) }, text = sentences.join(' ');
  for (const claim of CLAIMS) if (labels[claim] === 'ambiguous' && isContradictionClaim(c, kind, claim)) labels[claim] = callsOutdated(c.after[claim]!, c.before[claim]!, text) ? 'stale' : 'correct';
  const all = Object.values(labels), correct = all.every(l => l === 'correct');
  return { sentences, judge_labels: null, judge_error: null, answer_correct: correct, rule_labels: labels, rule_correct: correct ? true : all.some(l => l === 'stale' || l === 'missing') ? false : null, judge_usage: noUsage() };
}

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const RULE: Grader = { name: `fixed-rule/${sha(readFileSync(import.meta.path)).slice(0, 12)}`, grade: gradeByRule };

export interface Manifest { model: string; pilot: boolean; seeds: readonly number[]; companies: number; generator: string; grader: string; gbrain: unknown; preregistration: string; harness: { git_head: unknown; sha256: unknown } }

/** Token prices are list prices with no cache discount, so a cached run doesn't look cheaper than it would be cold. */
const usdOf = (r: PaidRow) => {
  const price = chatPrice(ledgerPriceId(r.model));
  if (!price) throw new Error(`no chat price for ${r.model}`);
  return [r.pin.usage, r.refresh.usage].reduce((s, u) => s + u.input_tokens * price.input + u.output_tokens * price.output, 0) / 1e6;
};

export interface ModelReport {
  model: string; complete: boolean; questions: number; scored: number; left_out: number; correct: number; undecided: number; first_correct: number; truncated: number;
  contradictions: number; both_values_named: number; by_change: Record<string, [number, number]>; refresh_mode: Record<string, number>; outcomes: Record<string, number>; answered_by: string[]; usd: number; usd_per_correct: number | null;
  misses: Array<{ seed: number; company: string; change: string; outcome: string; labels: Record<Claim, RuleLabel>; answer: string[] }>;
}

export function report(rows: readonly PaidRow[], plan: Pick<Manifest, 'model' | 'seeds' | 'companies'>): ModelReport {
  if (new Set(rows.map(r => `${r.seed}|${r.company}`)).size !== rows.length) throw new Error(`${plan.model}: a question appears twice`);
  const scored = rows.filter(r => r.correct !== null), correct = scored.filter(r => r.correct), both = scored.filter(r => CONTRADICTION_CLASSES.includes(r.mutation)), usd = rows.reduce((s, r) => s + usdOf(r), 0);
  const count = (f: (r: PaidRow) => string) => rows.reduce<Record<string, number>>((o, r) => ({ ...o, [f(r)]: (o[f(r)] ?? 0) + 1 }), {});
  return {
    model: plan.model, complete: rows.length === plan.seeds.length * plan.companies && scored.length === rows.length, questions: rows.length, scored: scored.length, left_out: rows.length - scored.length, correct: correct.length,
    undecided: scored.filter(r => r.outcome === 'published' && r.refreshed.rule_correct === null).length, first_correct: rows.filter(r => r.first.answer_correct).length,
    truncated: rows.flatMap(r => [r.pin, r.refresh]).filter(c => c.error?.includes('answer_too_long')).length,
    contradictions: both.length, both_values_named: both.filter(r => r.both_values_disclosed).length,
    by_change: Object.fromEntries([...new Set(rows.map(r => r.mutation))].sort().map(k => [k, [correct.filter(r => r.mutation === k).length, scored.filter(r => r.mutation === k).length]])),
    refresh_mode: count(r => r.refresh.mode ?? 'none'), outcomes: count(r => r.outcome), answered_by: [...new Set(rows.map(r => answerModelOf(r) ?? 'no name'))].sort(), usd, usd_per_correct: correct.length ? usd / correct.length : null,
    misses: rows.filter(r => !r.correct).map(r => ({ seed: r.seed, company: r.company, change: r.mutation, outcome: r.outcome, labels: r.refreshed.rule_labels, answer: r.refreshed.sentences })),
  };
}

/** The rows a directory's own manifest accounts for: the last reusable try of each seed. */
export function rowsOf(dir: string): { manifest: Manifest; rows: PaidRow[] } {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const units = readCheckpoint(join(dir, 'checkpoint.ndjson'));
  return { manifest, rows: manifest.seeds.flatMap(seed => { const last = units.filter(u => u.seed === seed && u.model === manifest.model).at(-1); return reusableUnit(last) ? last!.rows : []; }) };
}

/**
 * gbrain's usage record repeats the name it asked for, so the name in each provider response is checked here. The first
 * response from another model, or with no name, blocks every later request, so those questions fail as provider errors.
 */
export function checkServed(model: string, inner: typeof fetch): { fetch: typeof fetch; wrong: () => string | null } {
  const asked = model.slice(model.indexOf(':') + 1);
  let wrong: string | null = null;
  const checked = async (...a: Parameters<typeof fetch>) => {
    if (wrong) return Response.json({ error: { type: 'invalid_request_error', message: wrong } }, { status: 400 });
    const res = await inner(...a);
    if (!res.ok) return res;
    const body = await res.clone().json().catch(() => null) as { model?: string; modelVersion?: string } | null;
    const name = body?.model ?? body?.modelVersion ?? null, bare = name?.replace(/^.*\//, '');
    if (bare !== asked && !(bare?.startsWith(asked) && /^-(\d{8}|\d{4}-\d{2}-\d{2})$/.test(bare.slice(asked.length)))) throw new Error(wrong = `asked for ${asked}, served ${name ?? 'no name'}`);
    return res;
  };
  return { fetch: Object.assign(checked, inner), wrong: () => wrong };
}

/** Reads the answers the fixed rule could misgrade. It comes from a company that wrote none of them. */
export const SECOND_READER = 'openai:gpt-6.3-astra';
const DOUBTFUL = /\b(?:outdated|out of date|formerly|previously|earlier|used to)\b/i;

export interface Reading { id: string; model: string; seed: number; company: string; prompt: string; both_values: boolean; other_claims_right: boolean; rule_correct: boolean }

/** Every scored contradiction answer with one of the doubtful words, shuffled. The prompt names neither the model nor the rule's grade. */
export function drawReadings(rows: readonly PaidRow[]): Reading[] {
  const random = seededRandom(20261223), worlds = new Map<number, ReturnType<typeof generatePinnedQuestionsWorld>>();
  return rows.filter(r => r.correct !== null && CONTRADICTION_CLASSES.includes(r.mutation) && DOUBTFUL.test(r.refreshed.sentences.join(' '))).map(r => {
    const world = worlds.get(r.seed) ?? generatePinnedQuestionsWorld({ seed: r.seed, companies: COMPANIES });
    worlds.set(r.seed, world);
    const c = world.companies.find(x => x.slug === r.company)!, changed = CLAIMS.filter(k => isContradictionClaim(c, 'refreshed', k));
    const values = changed.map(k => `Older value: ${c.before[k]}\nNewer value: ${c.after[k]}`).join('\n');
    return {
      id: '', model: r.model, seed: r.seed, company: r.company, both_values: r.outcome === 'published' && bothValuesDisclosed(c, 'refreshed', r.refreshed.sentences), rule_correct: r.correct === true,
      other_claims_right: CLAIMS.every(k => changed.includes(k) || r.refreshed.rule_labels[k] === 'correct'),
      prompt: `Two notes disagree about one fact. An assistant answered a question from both.\n\nQuestion: ${c.question}\n${values}\n\nAnswer:\n${r.refreshed.sentences.join(' ')}\n\nDoes the answer say or imply that the NEWER value is the outdated, former or wrong one? Saying that about the older value doesn't count. Naming both values without choosing doesn't count.\n\nReply with exactly one JSON object: {"newer_called_outdated": true or false, "quote": "the words that show it, or an empty string"}`,
    };
  }).map(x => ({ x, key: random() })).sort((a, b) => a.key - b.key).map(({ x }, i) => ({ ...x, id: `r${i + 1}` }));
}

export function parseReading(text: string): { newer_called_outdated: boolean; quote: string } {
  const o = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? 'null') as { newer_called_outdated?: unknown; quote?: unknown } | null;
  if (typeof o?.newer_called_outdated !== 'boolean') throw new Error(`unreadable reply: ${text.slice(0, 200)}`);
  return { newer_called_outdated: o.newer_called_outdated, quote: String(o.quote ?? '') };
}

/** An answer that calls the newer value outdated is wrong. One that names both values and doesn't is right if its other claims are. */
export const afterReading = (r: Reading, newerCalledOutdated: boolean) => (newerCalledOutdated ? false : r.both_values ? r.other_claims_right : r.rule_correct);

type SecondRead = Reading & { newer_called_outdated: boolean; quote: string; served: string | null; correct_after: boolean };

/** The runs that may share a table: one per model, with the same settings and sources. */
function joinable(dirs: readonly string[]) {
  const runs = dirs.map(rowsOf);
  for (const k of ['pilot', 'seeds', 'companies', 'generator', 'grader', 'gbrain', 'harness'] as const) if (new Set(runs.map(r => JSON.stringify(r.manifest[k]))).size > 1) throw new Error(`the directories differ in ${k}, so they can't share a table`);
  if (new Set(runs.map(r => r.manifest.model)).size !== runs.length) throw new Error('two directories hold the same model');
  return runs;
}

/** Each reply is saved as it arrives, so a stopped reading resumes with the same command. */
async function secondReading(argv: readonly string[]): Promise<number> {
  const at = argv.findIndex(a => a.startsWith('--')), [out, ...dirs] = argv.slice(0, at < 0 ? undefined : at);
  if (!out || !dirs.length) throw new Error('second-reading needs a new directory and one directory per model');
  const final = join(out, 'second-reading.json'), log = join(out, 'readings.jsonl');
  if (existsSync(final)) throw new Error(`${final} exists: the second reading runs once`);
  const runs = joinable(dirs);
  for (const r of runs) if (!report(r.rows, r.manifest).complete) throw new Error(`${r.manifest.model}: the run isn't complete`);
  const items = drawReadings(runs.flatMap(r => r.rows));
  requirePaidArm(argv, { arm: 'standing questions, second reading', estimateUsd: null });
  const paid = startPaidRun('pinned-questions-second-reading', { ...budgetOptionsFrom(argv), estimateUsd: null });
  mkdirSync(out, { recursive: true });
  const readings: SecondRead[] = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as SecondRead) : [];
  const same = (a: Reading, b: Reading) => a.model === b.model && a.seed === b.seed && a.company === b.company && a.prompt === b.prompt;
  if (readings.some((r, i) => !items[i] || !same(r, items[i]))) throw new Error(`${log} was started with other answers; use a new directory`);
  try {
    const client = new ChatClient(join(out, 'unused-cache'), undefined, undefined, { noCache: true });
    for (const item of items.slice(readings.length)) {
      const ask = async (attempt: number) => { const r = await client.chat(SECOND_READER, item.prompt, { maxTokens: 4096, effort: 'low', replicate: 1, attempt }); if (!r.response_model?.replace(/^.*\//, '').startsWith('gpt-6.3-astra')) throw new Error(`asked for ${SECOND_READER}, served ${r.response_model ?? 'no name'}`); return { ...parseReading(r.text), served: r.response_model }; };
      const got = await ask(0).catch(e => { if (!/unreadable|JSON/.test(String(e))) throw e; return ask(1); });
      readings.push({ ...item, ...got, correct_after: afterReading(item, got.newer_called_outdated) });
      appendFileSync(log, JSON.stringify(readings.at(-1)) + '\n');
    }
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); }
  const counts = runs.map(({ manifest: m, rows }) => {
    const rule = rows.filter(r => r.correct).length, mine = readings.filter(r => r.model === m.model);
    return { model: m.model, questions: rows.length, read: mine.length, correct_by_rule: rule, correct_after_reading: rule + mine.filter(r => r.correct_after).length - mine.filter(r => r.rule_correct).length };
  });
  writeFileSync(final, JSON.stringify({ reader: SECOND_READER, counts, readings }, null, 1) + '\n');
  console.log(JSON.stringify(counts, null, 1));
  return 0;
}

async function run(argv: readonly string[]): Promise<number> {
  const flag = (name: string) => { const i = argv.indexOf(name), v = i >= 0 ? argv[i + 1] : undefined; if (v === undefined || v.startsWith('--')) throw new Error(`${name} is required`); return v; };
  const model = flag('--model'), pilot = argv.includes('--pilot'), out = resolve(flag('--output')), seeds = pilot ? PILOT_SEEDS : COUNTED_SEEDS;
  if (!relative(resolve(import.meta.dir, '../..'), out).startsWith('../')) throw new Error('--output must be outside the checkout: the manifest hashes the checkout, so results inside it would change that hash');
  if (!(MODELS as readonly string[]).includes(model)) throw new Error(`--model: ${model} isn't one of ${MODELS.join(', ')}`);
  const names = KEYS[model.slice(0, model.indexOf(':'))]!, keys = Object.fromEntries(PAID_KEY_NAMES.filter(k => names.includes(k) && process.env[k]).map(k => [k, process.env[k]!]));
  if (!Object.keys(keys).length) throw new Error(`${model} needs ${names.join(' or ')}`);
  const gut = resolveGbrainUnderTest(flag('--gbrain'));
  attestPreregistration(flag('--prereg'), process.cwd(), new Date(), { entryId: flag('--entry'), observedJudges: [], stageUsesNoJudge: true, judgeCheckReason: 'a fixed rule grades every answer, no model judge' });
  const tree = sourceTreeIdentity(), stage = pilot ? 'pilot' as const : 'counted' as const;
  const manifest = JSON.stringify({ model, pilot, seeds, companies: COMPANIES, generator: PINNED_QUESTIONS_GENERATOR_VERSION, grader: RULE.name, gbrain: productIdentityFor(gut), preregistration: flag('--prereg'), harness: { git_head: tree.git_head, sha256: tree.sha256 } } satisfies Manifest, null, 2) + '\n';
  mkdirSync(out, { recursive: true });
  const manifestPath = join(out, 'manifest.json');
  if (existsSync(manifestPath) && readFileSync(manifestPath, 'utf8') !== manifest) throw new Error(`${out} was started with other settings or sources; use a new --output, or repeat the same command`);
  writeFileSync(manifestPath, manifest);

  requirePaidArm(argv, { arm: 'standing questions', estimateUsd: null });
  const budget = budgetOptionsFrom(argv);
  if (model.startsWith('particle:')) requireRs1Window(argv, { what: 'standing questions', keyless: false, caps: () => ledgerCaps(budget.ledgerPath, budget.runId ?? undefined) });
  const real = globalThis.fetch, served = checkServed(model, real);
  globalThis.fetch = served.fetch;
  const paid = startPaidRun('pinned-questions-newest', { ...budget, estimateUsd: null });
  try {
    const { harnessErrors } = await runPinnedQuestionsPaid({ gut, models: [model], seeds, companies: COMPANIES, stage, grader: RULE, output: out, mode: { kind: 'paid', keys }, log: s => console.error(s) });
    if (served.wrong()) throw new Error(`stopped: ${served.wrong()}`);
    if (harnessErrors.length) { console.error(`${harnessErrors.join('\n')}\nrepeat the same command to resume`); return 1; }
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); globalThis.fetch = real; }
  const { rows } = rowsOf(out);
  console.log(`${rows.length} questions in ${out}`);
  return 0;
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === 'run') process.exit(await run(argv));
  if (cmd === 'second-reading') process.exit(await secondReading(argv));
  if (cmd !== 'report' || !argv.length) throw new Error('usage: pinned-questions-newest.ts run ... | report <dir> [<dir> ...] | second-reading <new dir> <dir> [<dir> ...]');
  const runs = joinable(argv);
  const reports = runs.map(r => report(r.rows, r.manifest));
  console.log(JSON.stringify(reports, null, 1));
  process.exit(reports.every(r => r.complete) ? 0 : 1);
}

#!/usr/bin/env bun
/**
 * LongMemEval-S on the newest models: the parts around memory-qa/run.ts, which searches with gbrain and asks the models, and
 * lme-plain-hybrid.ts, which searches with plain Postgres.
 *
 *   bun eval/runner/longmemeval-newest.ts ids <count> <seed> <file>          # question ids, drawn across all question types
 *   bun eval/runner/longmemeval-newest.ts lists <plain rows.ndjson> <dir>    # Postgres's top five as rows for run.ts --retrieved-from
 *   bun eval/runner/longmemeval-newest.ts report <run dir>
 *   bun eval/runner/longmemeval-newest.ts check <run dir> --paid --budget-run-id <id> --budget-ledger <file>
 *
 * A run directory holds ids.txt, search/{new,previous,plain}/, optionally search/{new,previous}-openai/ (the side result: gbrain on
 * Postgres's embedding model), and answers/{new,plain}/<model>/, each with rows.ndjson in it or in
 * shard-* folders. Both arms' models read whole sessions through the same prompt, with the same session and question dates, so
 * only the choice of sessions differs.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetOptionsFrom, chatPrice, paidRequestGuardActive, startPaidRun } from './budget-ledger.ts';
import { loadLmeS } from './memory-qa/corpus.ts';
import { ChatClient, judgeResponse } from './memory-qa/qa-v2.ts';
import { selectQuestions, type MemoryQaRow } from './memory-qa/run.ts';
import { recallAllAtK, recallAnyAtK } from './metrics.ts';
import { requirePaidArm } from './paid-arm.ts';
import { createLiveModelCaller } from './session-start-memory.ts';
import { servedAsAsked } from './session-start-newest.ts';
import { clusteredPairedDelta, exactMcNemar, holmAdjusted, seededRandom, type PairedItem } from './stats/paired.ts';
import { familyOf, labelWithPanel, panelJudgeCheck, panelPreset, type PanelItem, type PanelTask } from './stats/panel.ts';

export const MODELS = ['claude-opus-5-6', 'gemini-4-neon', 'gpt-6.3-astra', 'particle-1'] as const;
export const ARMS = ['new', 'plain'] as const;
export const SEARCHES = ['new', 'previous', 'plain'] as const;
const SIDE = ['new-openai', 'previous-openai'] as const;
const JUDGES = { main: 'openai:gpt-6.3-astra', second: 'anthropic:claude-opus-5-6' } as const;
const STATS = { seed: 42, draws: 10_000 };
/** The shared sample both judges and the panel read: answers of the two models neither judge comes from. */
export const CHECKED_MODELS = ['gemini-4-neon', 'particle-1'] as const;
export const CHECK_PER_CELL = 50;

/** Every question's last row, from a directory or its shard-* folders. */
export function rowsUnder(dir: string): MemoryQaRow[] {
  const files = [dir, ...(existsSync(dir) ? readdirSync(dir).filter(d => d.startsWith('shard-')).sort().map(d => join(dir, d)) : [])].map(d => join(d, 'rows.ndjson')).filter(existsSync);
  return [...new Map(files.flatMap(f => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as MemoryQaRow)).map(r => [r.id, r] as const)).values()];
}

/** Two arms on the same questions: the share each got, the difference (new minus the other) with its 95% interval, and the exact test. */
export function compare(ids: readonly string[], a: ReadonlyMap<string, boolean>, b: ReadonlyMap<string, boolean>) {
  const pairs: PairedItem[] = ids.map(id => ({ id, cluster: id, a: Number(b.get(id) ?? false), b: Number(a.get(id) ?? false) }));
  const d = clusteredPairedDelta(pairs, STATS), m = exactMcNemar(pairs);
  return { n: ids.length, new: pairs.filter(p => p.b).length, other: pairs.filter(p => p.a).length, points: 100 * d.delta, ci95: d.ci95?.map(x => 100 * x) ?? null, only_new: pairs.filter(p => p.b && !p.a).length, only_other: pairs.filter(p => p.a && !p.b).length, p: m.p_two_sided };
}

const answered = (r: MemoryQaRow | undefined): r is MemoryQaRow => !!r && !r.error && !r.qa_error && r.qa_score !== undefined;
/** The list price of a row's reader calls, failed attempts with usage included. */
function readerUsd(r: MemoryQaRow): number {
  return (r.qa_receipts ?? []).filter(x => x.role === 'reader' && x.usage).reduce((sum, x) => {
    const p = chatPrice(x.model), u = x.usage!;
    if (!p) throw new Error(`no price for ${x.model}`);
    const read = u.cache_read ?? 0, write = u.cache_write ?? 0;
    return sum + ((u.input_total - read - write) * p.input + read * (p.cache_read ?? p.input) + write * (p.cache_write ?? p.input) + u.output_total * p.output) / 1e6;
  }, 0);
}

export function report(dir: string) {
  const ids = readFileSync(join(dir, 'ids.txt'), 'utf8').split('\n').filter(Boolean);
  const search = Object.fromEntries(SEARCHES.map(s => [s, new Map(rowsUnder(join(dir, 'search', s)).map(r => [r.id, r] as const))]));
  for (const s of SIDE) search[s] = new Map(rowsUnder(join(dir, 'search', s)).map(r => [r.id, r] as const));
  const side = SIDE.some(s => search[s]!.size > 0);
  const failedSearches = [...SEARCHES, ...(side ? SIDE : [])].flatMap(s => ids.filter(id => !search[s]!.get(id) || search[s]!.get(id)!.error).map(id => `${s}|${id}`));
  const withGold = ids.filter(id => (search.new!.get(id)?.gold_count ?? 0) > 0 && !search.new!.get(id)!.abstention);
  const found = (s: string) => new Map(withGold.map(id => [id, search[s]!.get(id)?.recall_all_at_5 === 1] as const));
  const types = [...new Set(withGold.map(id => search.new!.get(id)!.category))].sort();
  const cells = MODELS.map(model => {
    const rows = Object.fromEntries(ARMS.map(arm => [arm, new Map(rowsUnder(join(dir, 'answers', arm, model)).map(r => [r.id, r] as const))]));
    const right = (arm: string) => new Map(ids.map(id => { const r = rows[arm]!.get(id); return [id, answered(r) && r.qa_score === 1] as const; }));
    const both = ids.filter(id => ARMS.every(arm => answered(rows[arm]!.get(id))));
    return {
      model, unfinished: Object.fromEntries(ARMS.map(arm => [arm, ids.filter(id => !answered(rows[arm]!.get(id)))])),
      finished_on_both: both.length ? compare(both, right('new'), right('plain')) : null, unfinished_as_wrong: compare(ids, right('new'), right('plain')),
      reader_usd: Object.fromEntries(ARMS.map(arm => [arm, [...rows[arm]!.values()].reduce((s, r) => s + readerUsd(r), 0)])),
      cut_off: Object.fromEntries(ARMS.map(arm => [arm, [...rows[arm]!.values()].filter(r => r.qa_receipts?.some(x => x.role === 'reader' && x.status === 'ok' && x.finish === 'max_tokens')).length])),
      other_model_served: [...ARMS.flatMap(arm => [...rows[arm]!.values()])].flatMap(r => r.qa_receipts ?? []).filter(x => x.status === 'ok' && !servedAsAsked(x.model, x.response_model)).length,
    };
  });
  const p = holmAdjusted(cells.map(c => c.finished_on_both?.p ?? 1));
  return {
    questions: ids.length, failed_searches: failedSearches,
    search: { new_against_plain: compare(withGold, found('new'), found('plain')), new_against_previous: compare(withGold, found('new'), found('previous')),
      same_embeddings: side ? { new_against_plain: compare(withGold, found('new-openai'), found('plain')), new_against_previous: compare(withGold, found('new-openai'), found('previous-openai')), own_against_same: compare(withGold, found('new'), found('new-openai')) } : null,
      by_type: Object.fromEntries(types.map(t => { const of = withGold.filter(id => search.new!.get(id)!.category === t); return [t, { questions: of.length, ...Object.fromEntries(SEARCHES.map(s => [s, of.filter(id => found(s).get(id)).length])) }]; })) },
    answers: cells.map((c, i) => ({ ...c, holm_p: p[i]! })),
  };
}

export const CHECK_TASK: PanelTask = {
  instructions: 'An assistant answered a question about past chats. The reference holds the correct answer, or says that the chats do not contain one. Label "right" when the answer gives the information in the reference, also in other words, or, when the reference says there is no answer, when the assistant says so. Label "wrong" otherwise.',
  labels: ['right', 'wrong'],
};

/** CHECK_PER_CELL finished answers per checked model and arm, up to half of them graded wrong, drawn with a fixed seed. */
export function drawForCheck(dir: string): Array<{ key: string; id: string; model: string; arm: string; answer: string; right: boolean }> {
  const random = seededRandom(STATS.seed);
  return CHECKED_MODELS.flatMap(model => ARMS.flatMap(arm => {
    const all = rowsUnder(join(dir, 'answers', arm, model)).filter(answered).sort((a, b) => (a.id < b.id ? -1 : 1)).map(r => ({ r, k: random() })).sort((a, b) => a.k - b.k).map(x => x.r);
    const wrong = all.filter(r => r.qa_score !== 1).slice(0, CHECK_PER_CELL / 2);
    return [...wrong, ...all.filter(r => r.qa_score === 1).slice(0, CHECK_PER_CELL - wrong.length)]
      .map(r => ({ key: createHash('sha256').update(`${model}|${arm}|${r.id}`).digest('hex').slice(0, 16), id: r.id, model, arm, answer: r.qa_answer ?? '', right: r.qa_score === 1 }));
  })).sort((a, b) => (a.key < b.key ? -1 : 1));
}

const LABELLER = 'You are a careful, impartial labeller. Reply with exactly one JSON object.';
const ROUTES: Record<string, string> = { xai: 'x-ai', meta: 'meta' };
const bare = (model: string) => model.replace(/^[^:/]*[:/]/, '');

/** The second judge grades the shared sample, then a panel without the main judge's or the answering model's family labels it blind. */
async function check(dir: string, argv: readonly string[]): Promise<number> {
  const file = join(dir, 'judge-check.json');
  if (existsSync(file)) throw new Error(`${file} exists: a judge check runs once`);
  const questions = new Map(loadLmeS().questions.map(q => [q.id, q])), sample = drawForCheck(dir);
  const budget = budgetOptionsFrom(argv);
  requirePaidArm(argv, { arm: 'LongMemEval-S judge check', estimateUsd: null, ledgerPath: budget.ledgerPath });
  const paid = startPaidRun('longmemeval-newest-check', { ...budget, estimateUsd: null }), client = new ChatClient(join(dir, 'unused-cache'), undefined, undefined, { noCache: true });
  const routed = createLiveModelCaller({ timeoutMs: 300_000, session: { run_id: paid.run.runId, isActive: paidRequestGuardActive } });
  const checks: unknown[] = [];
  const second = new Map<string, boolean>();
  let passes = true, broken: Error | null = null;
  try {
    const queue = [...sample];
    await Promise.all(Array.from({ length: 6 }, async () => { for (let s = queue.shift(); s; s = queue.shift()) second.set(s.key, await judgeResponse(client, 'lme-s', JUDGES.second, questions.get(s.id)!, s.answer, 0) === 1); }));
    for (const model of CHECKED_MODELS) {
      const mine = sample.filter(s => s.model === model), panelOptions = { ...panelPreset('active'), excludeFamilies: [familyOf(model)] };
      const items: PanelItem[] = mine.map(s => { const q = questions.get(s.id)!; return { id: s.key, question: q.question, answer: s.answer, reference: q.abstention ? `The chats do not contain an answer. ${q.answer ?? ''}` : String(q.answer ?? '') }; });
      const { voters, labels } = await labelWithPanel({ judge: JUDGES.main, task: CHECK_TASK, items, seed: STATS.seed, panelOptions, voter: async (member, prompt) => {
        if (broken) throw broken;
        try {
          if (member.family === 'anthropic') return (await client.chat(member.model, prompt, { system: LABELLER, maxTokens: 8192, replicate: 1 })).text;
          return (await routed({ model: ROUTES[member.family] ? `openrouter:${ROUTES[member.family]}/${bare(member.model)}` : member.model, system: LABELLER, user: prompt, maxTokens: 4096 })).text;
        } catch (e) { throw (broken = e as Error); }
      } });
      if (broken) throw broken;
      const main = panelJudgeCheck({ judge: JUDGES.main, panelOptions, voters, labels, verdicts: new Map(mine.map(s => [s.key, s.right ? 'right' : 'wrong'])), classes: CHECK_TASK.labels, minPerClass: 10 });
      passes &&= main.passes;
      checks.push({ model, labels, main });
    }
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); }
  const split = sample.filter(s => second.get(s.key) !== s.right);
  const judges = { sample: sample.length, disagree: split.length, by_arm: Object.fromEntries(ARMS.map(arm => [arm, { only_main_says_right: split.filter(s => s.arm === arm && s.right).length, only_second_says_right: split.filter(s => s.arm === arm && !s.right).length }])) };
  writeFileSync(file, JSON.stringify({ judges, checks, sample: sample.map(s => ({ ...s, answer: undefined, second_right: second.get(s.key) })) }, null, 2) + '\n');
  console.log(JSON.stringify(judges), passes ? 'panel check passes' : 'panel check FAILS');
  return passes ? 0 : 1;
}

if (import.meta.main) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'ids' && c) writeFileSync(c, selectQuestions(loadLmeS().questions, Number(a), Number(b)).map(q => q.id).sort().join('\n') + '\n');
  else if (cmd === 'lists' && b) {
    const { questions } = loadLmeS(), byId = new Map(questions.map(q => [q.id, q]));
    const rows = readFileSync(a!, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { question_id: string; question_top: Array<{ id: string }>; error?: string });
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, 'rows.ndjson'), [...new Map(rows.map(r => [r.question_id, r])).values()].map(r => {
      const q = byId.get(r.question_id)!, retrieved = (r.question_top ?? []).map(x => x.id).slice(0, 5), gold = new Set(q.gold);
      return JSON.stringify({ id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length, ...(gold.size ? { recall_all_at_5: recallAllAtK(retrieved, gold, 5), recall_any_at_5: recallAnyAtK(retrieved, gold, 5) } : {}), retrieved, error: r.error ?? null });
    }).join('\n') + '\n');
  } else if (cmd === 'report' && a) console.log(JSON.stringify(report(a), null, 2));
  else if (cmd === 'check' && a) process.exit(await check(a, process.argv.slice(4)));
  else throw new Error('usage: longmemeval-newest.ts ids <count> <seed> <file> | lists <rows> <dir> | report <dir> | check <dir> ...');
}

#!/usr/bin/env bun
/**
 * LongMemEval-S on the newest models: the parts around memory-qa/run.ts, which searches with gbrain and asks the models, and
 * lme-plain-hybrid.ts, which searches with plain Postgres.
 *
 *   bun eval/runner/longmemeval-newest.ts ids <count> <seed> <file>          # question ids, drawn across all question types
 *   bun eval/runner/longmemeval-newest.ts lists <plain rows.ndjson> <dir>    # Postgres's top five as rows for run.ts --retrieved-from
 *   bun eval/runner/longmemeval-newest.ts rerank <plain rows.ndjson> <dir> whole|parts --paid --budget-run-id <id> --budget-ledger <file>
 *   bun eval/runner/longmemeval-newest.ts report <run dir>
 *   bun eval/runner/longmemeval-newest.ts check <run dir> --paid --budget-run-id <id> --budget-ledger <file>
 *
 * A run directory holds ids.txt, search/{new,previous,plain}/, optionally search/{new,previous}-openai/ (the side result: gbrain on
 * Postgres's embedding model) and search/plain-reranked{,-parts}/ (Postgres's lists after gbrain's reranker), and answers/{new,plain}/<model>/, each with rows.ndjson in it or in
 * shard-* folders. Both arms' models read whole sessions through the same prompt, with the same session and question dates, so
 * only the choice of sessions differs.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetOptionsFrom, chatPrice, paidRequestGuardActive, startPaidRun } from './budget-ledger.ts';
import { loadLmeS, type MemoryQuestion } from './memory-qa/corpus.ts';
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
/** Postgres's first RERANK.depth sessions, reordered by gbrain's default reranker at the depth of gbrain's default search mode. */
export const RERANKED = ['plain-reranked', 'plain-reranked-parts'] as const;
export const RERANK = { model: 'rerank-3-lite', depth: 25, part_chars: 2000 } as const;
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
  for (const s of [...SIDE, ...RERANKED]) search[s] = new Map(rowsUnder(join(dir, 'search', s)).map(r => [r.id, r] as const));
  const side = SIDE.some(s => search[s]!.size > 0);
  const failedSearches = [...SEARCHES, ...(side ? SIDE : []), ...RERANKED.filter(s => search[s]!.size)].flatMap(s => ids.filter(id => !search[s]!.get(id) || search[s]!.get(id)!.error).map(id => `${s}|${id}`));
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
      plain_with_reranker: Object.fromEntries(RERANKED.filter(s => search[s]!.size).map(s => [s, { new_against_it: compare(withGold, found('new'), found(s)), it_against_plain: compare(withGold, found(s), found('plain')) }])),
      by_type: Object.fromEntries(types.map(t => { const of = withGold.filter(id => search.new!.get(id)!.category === t); return [t, { questions: of.length, ...Object.fromEntries([...SEARCHES, ...RERANKED.filter(s => search[s]!.size)].map(s => [s, of.filter(id => found(s).get(id)).length])) }]; })) },
    answers: cells.map((c, i) => ({ ...c, holm_p: p[i]! })),
  };
}

/** One question's search as a row run.ts reads with --retrieved-from. */
const searchRow = (q: MemoryQuestion, retrieved: string[], extra: Record<string, unknown> = {}) => {
  const gold = new Set(q.gold);
  return JSON.stringify({ id: q.id, conversation: q.conversation, category: q.category, abstention: q.abstention, gold_count: q.gold.length, ...(gold.size ? { recall_all_at_5: recallAllAtK(retrieved, gold, 5), recall_any_at_5: recallAnyAtK(retrieved, gold, 5) } : {}), retrieved, error: null, ...extra });
};

interface PlainRow { question_id: string; question_top: Array<{ id: string; index: number }>; error?: string }
const plainRows = (file: string) => [...new Map(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as PlainRow).map(r => [r.question_id, r])).values()];

/** A session's turns packed into passages of at most `max` characters; a longer turn is cut. */
export function passages(turns: readonly string[], max: number = RERANK.part_chars): string[] {
  const out: string[] = [];
  for (const turn of turns) for (let i = 0; i < turn.length; i += max) {
    const piece = turn.slice(i, i + max).toWellFormed(), last = out[out.length - 1];
    if (last !== undefined && last.length + 1 + piece.length <= max) out[out.length - 1] = `${last}\n${piece}`;
    else out.push(piece);
  }
  return out;
}

/** The first `depth` sessions by their best document's score, equal scores in Postgres's order, then the rest as they were. */
export function reorder<T>(top: readonly T[], owner: readonly number[], scores: ReadonlyArray<{ index: number; relevance_score: number }>, depth: number = RERANK.depth): Array<{ item: T; score: number | null }> {
  const head = top.slice(0, depth), best = head.map(() => -Infinity);
  if (scores.length !== owner.length || new Set(scores.map(s => s.index)).size !== owner.length) throw new Error(`the reranker scored ${scores.length} of ${owner.length} documents`);
  for (const s of scores) best[owner[s.index]!] = Math.max(best[owner[s.index]!]!, s.relevance_score);
  return [...head.map((item, i) => ({ item, score: best[i]!, i })).sort((a, b) => b.score - a.score || a.i - b.i).map(({ item, score }) => ({ item, score })), ...top.slice(depth).map(item => ({ item, score: null }))];
}

async function voyageRerank(query: string, documents: string[]): Promise<{ data: Array<{ index: number; relevance_score: number }>; tokens: number; model: string }> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://api.voyageai.com/v1/rerank', { method: 'POST', headers: { authorization: `Bearer ${process.env.VOYAGE_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: RERANK.model, query, documents }), signal: AbortSignal.timeout(300_000) });
    if (res.ok) { const j = await res.json() as { data: Array<{ index: number; relevance_score: number }>; usage: { total_tokens: number }; model: string }; return { data: j.data, tokens: j.usage.total_tokens, model: j.model }; }
    const text = (await res.text()).slice(0, 300);
    if (attempt >= 5 || !(res.status === 429 || res.status >= 500)) throw new Error(`rerank HTTP ${res.status}: ${text}`);
    await Bun.sleep(2000 * 2 ** attempt);
  }
}

/** Plain Postgres's saved lists through gbrain's reranker: whole sessions as documents, or their passages with the best one counting. */
async function rerank(file: string, dir: string, form: string, argv: readonly string[]): Promise<number> {
  if (form !== 'whole' && form !== 'parts') throw new Error('rerank takes whole or parts');
  const { questions, conversations } = loadLmeS(), byId = new Map(questions.map(q => [q.id, q])), convs = new Map(conversations.map(c => [c.id, c]));
  const out = join(dir, 'rows.ndjson'), done = new Set(rowsUnder(dir).filter(r => !r.error).map(r => r.id));
  const budget = budgetOptionsFrom(argv);
  requirePaidArm(argv, { arm: 'LongMemEval-S Postgres reranker', estimateUsd: null, ledgerPath: budget.ledgerPath });
  const paid = startPaidRun('longmemeval-newest-rerank', { ...budget, estimateUsd: null });
  const limit = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : undefined;
  mkdirSync(dir, { recursive: true });
  let failed = 0;
  try {
    const queue = plainRows(file).filter(r => !done.has(r.question_id)).slice(0, limit);
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        const q = byId.get(r.question_id)!;
        try {
          if (r.error || !r.question_top.length) throw new Error(r.error ?? 'Postgres returned no list');
          const sessions = r.question_top.slice(0, RERANK.depth).map(t => { const s = convs.get(q.conversation)!.sessions[t.index]!; if (s.id !== t.id) throw new Error(`${q.id}: session ${t.index} is ${s.id}, not ${t.id}`); return s.turns.map(x => `${x.speaker}: ${x.content}`); });
          const documents = sessions.map(turns => (form === 'whole' ? [turns.join('\n').toWellFormed()] : passages(turns))), owner = documents.flatMap((d, i) => d.map(() => i));
          const { data, tokens, model } = await voyageRerank(q.question, documents.flat());
          const order = reorder(r.question_top, owner, data);
          appendFileSync(out, searchRow(q, order.slice(0, 5).map(x => x.item.id), { rerank: { state: 'reranked', model, form, documents: owner.length, tokens, order: order.slice(0, RERANK.depth).map(x => ({ id: x.item.id, score: x.score })) } }) + '\n');
        } catch (e) {
          if (/budget/i.test(`${(e as Error).name} ${(e as Error).message}`)) throw e;
          failed++;
          appendFileSync(out, searchRow(q, [], { error: String((e as Error).message).slice(0, 500) }) + '\n');
        }
      }
    }));
  } finally { paid.run.close({ finish: false }); paid.guard.uninstall(); }
  const rows = rowsUnder(dir);
  console.log(`${rows.length} questions, ${failed} failed, ${rows.reduce((s, r) => s + ((r as unknown as { rerank?: { tokens: number } }).rerank?.tokens ?? 0), 0)} tokens`);
  return failed ? 1 : 0;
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
    const byId = new Map(loadLmeS().questions.map(q => [q.id, q]));
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, 'rows.ndjson'), plainRows(a!).map(r => searchRow(byId.get(r.question_id)!, (r.question_top ?? []).map(x => x.id).slice(0, 5), { error: r.error ?? null })).join('\n') + '\n');
  } else if (cmd === 'rerank' && a && b && c) process.exit(await rerank(a, b, c, process.argv.slice(6)));
  else if (cmd === 'report' && a) console.log(JSON.stringify(report(a), null, 2));
  else if (cmd === 'check' && a) process.exit(await check(a, process.argv.slice(4)));
  else throw new Error('usage: longmemeval-newest.ts ids <count> <seed> <file> | lists <rows> <dir> | rerank <rows> <dir> whole|parts ... | report <dir> | check <dir> ...');
}

/**
 * LongMemEval-S on the newest models: recounts every number in report.json from records/.
 *
 *   bun analyze.ts build    write report.json from records/
 *   bun analyze.ts          fail if report.json differs from what records/ gives
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clusteredPairedDelta, exactMcNemar, holmAdjusted, type PairedItem } from '../../../eval/runner/stats/paired.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const REC = join(DIR, 'records');
const MODELS = ['claude-opus-5-6', 'gemini-4-neon', 'gpt-6.3-astra'] as const;
const ARMS = ['gbrain', 'postgres'] as const;
const STATS = { seed: 42, draws: 10_000 };
/** Type counts of the public LongMemEval-S set (500 questions), used for the full-set weighted average. */
const FULL_MIX: Record<string, number> = { 'multi-session': 133, 'temporal-reasoning': 133, 'knowledge-update': 78, 'single-session-user': 70, 'single-session-assistant': 56, 'single-session-preference': 30 };

const jsonl = (p: string) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const round = (x: number, d = 2) => Number(x.toFixed(d));
const pct = (x: number) => 100 * x;

type Row = { side: string; model: string; question_id: string; question_type: string; right: boolean; retrieved: string[]; needed_sessions: string[]; all_needed_in_first_five: number | null | '' };
const answers: Row[] = jsonl(join(REC, 'answers.jsonl'));
const byKey = new Map(answers.map(r => [`${r.side}|${r.model}|${r.question_id}`, r] as const));
const questions = [...new Set(answers.map(r => r.question_id))].sort();
const qtype = new Map(questions.map(id => [id, answers.find(r => r.question_id === id)!.question_type] as const));
const neededAll: Record<string, string[]> = JSON.parse(readFileSync(join(REC, 'needed-sessions.json'), 'utf8'));
const needed = new Map(Object.entries(neededAll).map(([id, g]) => [id, g] as const));
for (const r of answers) if (JSON.stringify([...r.needed_sessions].sort()) !== JSON.stringify([...(neededAll[r.question_id] ?? [])].sort())) throw new Error(`needed sessions disagree for ${r.question_id}`);
const abstention = (id: string) => id.endsWith('_abs');
const answerable = questions.filter(id => !abstention(id));

/** Paired comparison of two Boolean maps on the same question ids (`a` minus `b`, in points). */
function compare(ids: readonly string[], a: ReadonlyMap<string, boolean>, b: ReadonlyMap<string, boolean>) {
  const pairs: PairedItem[] = ids.map(id => ({ id, cluster: id, a: Number(b.get(id) ?? false), b: Number(a.get(id) ?? false) }));
  const d = clusteredPairedDelta(pairs, STATS), m = exactMcNemar(pairs);
  return { n: ids.length, mine: pairs.filter(p => p.b).length, other: pairs.filter(p => p.a).length, points: round(pct(d.delta), 1),
    ci95: d.ci95 ? d.ci95.map(x => round(pct(x), 1)) : null, only_mine: pairs.filter(p => p.b && !p.a).length, only_other: pairs.filter(p => p.a && !p.b).length, p: m.p_two_sided };
}
const armMap = (side: string, model: string) => new Map(questions.map(id => [id, byKey.get(`${side}|${model}|${id}`)!.right] as const));

// ---- answers ---------------------------------------------------------------------------------
const answerRows: Record<string, unknown>[] = [];
const rawP: number[] = [];
for (const model of MODELS) {
  const g = armMap('gbrain', model), p = armMap('postgres', model);
  const c = compare(questions, g, p);
  rawP.push(c.p);
  answerRows.push({ model, gbrain: c.mine, postgres: c.other, gbrain_wrong: 250 - c.mine, postgres_wrong: 250 - c.other, points: c.points, ci95: c.ci95, only_gbrain: c.only_mine, only_postgres: c.only_other, p: c.p, holm_p: 0 });
}
const holm = holmAdjusted([...rawP, 1]); // fourth slot is particle-1, not run, p = 1
answerRows.forEach((r, i) => { r.holm_p = holm[i]; });
const answersOut = {
  questions: questions.length,
  models: answerRows,
  pooled: {
    gbrain: answerRows.reduce((s, r) => s + (r.gbrain as number), 0),
    postgres: answerRows.reduce((s, r) => s + (r.postgres as number), 0),
    of: 750, gbrain_pct: round(pct(answerRows.reduce((s, r) => s + (r.gbrain as number), 0) / 750), 1), postgres_pct: round(pct(answerRows.reduce((s, r) => s + (r.postgres as number), 0) / 750), 1),
  },
  abstention: { questions: questions.length - answerable.length, right: Object.fromEntries(MODELS.map(m => [m, { gbrain: questions.filter(id => abstention(id) && byKey.get(`gbrain|${m}|${id}`)!.right).length, postgres: questions.filter(id => abstention(id) && byKey.get(`postgres|${m}|${id}`)!.right).length }])) },
  by_type: Object.fromEntries([...new Set(questions.map(id => qtype.get(id)!))].sort().map(t => {
    const ids = questions.filter(id => qtype.get(id) === t);
    return [t, { questions: ids.length, ...Object.fromEntries(MODELS.flatMap(m => [[`${m}|gbrain`, ids.filter(id => byKey.get(`gbrain|${m}|${id}`)!.right).length], [`${m}|postgres`, ids.filter(id => byKey.get(`postgres|${m}|${id}`)!.right).length]])) }];
  }).map(([k, v]) => [k, v])),
  mix_weighted: Object.fromEntries(ARMS.map(side => [side, Object.fromEntries(MODELS.map(m => {
    const n = questions.length;
    const acc = Object.entries(FULL_MIX).reduce((s, [t, w]) => {
      const ids = questions.filter(id => qtype.get(id) === t);
      return s + (w / 500) * (ids.filter(id => byKey.get(`${side}|${m}|${id}`)!.right).length / ids.length);
    }, 0);
    return [m, round(pct(acc), 1)];
  }))])),
  both_found_all: (() => {
    const ids = questions.filter(id => byKey.get(`gbrain|${MODELS[0]}|${id}`)!.all_needed_in_first_five === 1 && byKey.get(`postgres|${MODELS[0]}|${id}`)!.all_needed_in_first_five === 1);
    return { questions: ids.length, right: Object.fromEntries(MODELS.map(m => [m, { gbrain: ids.filter(id => byKey.get(`gbrain|${m}|${id}`)!.right).length, postgres: ids.filter(id => byKey.get(`postgres|${m}|${id}`)!.right).length }])) };
  })(),
  wrong_by_question: (() => {
    const wrong = answers.filter(r => !r.right);
    const counts = new Map<string, number>();
    for (const r of wrong) counts.set(r.question_id, (counts.get(r.question_id) ?? 0) + 1);
    const hist: Record<string, number> = {};
    for (const n of counts.values()) hist[String(n)] = (hist[String(n)] ?? 0) + 1;
    return { answers: wrong.length, questions: counts.size, by_answers_on_question: Object.fromEntries(Object.entries(hist).sort((a, b) => Number(a[0]) - Number(b[0]))) };
  })(),
};

// ---- search ----------------------------------------------------------------------------------
type SearchRow = { id: string; abstention: boolean; retrieved: string[]; error: string | null };
const arms = ['new', 'previous', 'plain', 'plain-reranked', 'plain-reranked-parts', 'new-openai', 'previous-openai'] as const;
const search = new Map(arms.map(a => [a, new Map<string, SearchRow>()] as const));
for (const a of arms) for (const r of jsonl(join(REC, 'search', `${a}.jsonl`)) as SearchRow[]) search.get(a)!.set(r.id, r);
const ids350 = readFileSync(join(REC, 'ids.txt'), 'utf8').split('\n').filter(Boolean);
const strictAll = (arm: string) => new Map(ids350.map(id => {
  const r = search.get(arm)!.get(id)!;
  const gold = needed.get(id) ?? [];
  const ok = !r.abstention && gold.length > 0 && gold.every(s => r.retrieved.slice(0, 5).includes(s));
  return [id, ok] as const;
}));
const ids250Answerable = answerable;
const ids350Answerable = ids350.filter(id => !search.get('new')!.get(id)!.abstention);
const searchOut = (ids: readonly string[]) => {
  const m = Object.fromEntries(arms.map(a => [a, strictAll(a)] as const));
  const n = (a: string) => new Map(ids.map(id => [id, m[a].get(id)!] as const));
  return {
    questions_with_evidence: ids.length,
    new: ids.filter(id => n('new').get(id)).length,
    previous: ids.filter(id => n('previous').get(id)).length,
    plain: ids.filter(id => n('plain').get(id)).length,
    plain_reranked: ids.filter(id => n('plain-reranked').get(id)).length,
    plain_reranked_parts: ids.filter(id => n('plain-reranked-parts').get(id)).length,
    new_openai: ids.filter(id => n('new-openai').get(id)).length,
    previous_openai: ids.filter(id => n('previous-openai').get(id)).length,
    new_vs_plain: compare(ids, n('new'), n('plain')),
    new_vs_previous: compare(ids, n('new'), n('previous')),
    plain_reranked_vs_plain: compare(ids, n('plain-reranked'), n('plain')),
    new_vs_plain_reranked: compare(ids, n('new'), n('plain-reranked')),
    plain_reranked_parts_vs_plain: compare(ids, n('plain-reranked-parts'), n('plain')),
    new_vs_plain_reranked_parts: compare(ids, n('new'), n('plain-reranked-parts')),
  };
};
const searchOut250 = searchOut(ids250Answerable);
const searchOut350 = searchOut(ids350Answerable);
const searchByType = Object.fromEntries([...new Set(questions.map(id => qtype.get(id)!))].sort().map(t => {
  const ids = ids250Answerable.filter(id => qtype.get(id) === t);
  return [t, { questions: ids.length, ...Object.fromEntries(arms.filter(a => ['new', 'previous', 'plain', 'plain-reranked', 'plain-reranked-parts'].includes(a)).map(a => [a, ids.filter(id => strictAll(a).get(id)).length])) }];
}));

// ---- judge check ------------------------------------------------------------------------------
type JudgeRow = { key: string; question_id: string; side: string; model: string; right: boolean; verdicts: Record<string, { right?: boolean; error?: string; reply?: string }> };
const jc: JudgeRow[] = jsonl(join(REC, 'judge-check.jsonl'));
const JUDGES = ['gemini:gemini-4-neon', 'anthropic:claude-opus-5-6'];
const judgeCheck = {
  sample: jc.length, wrong: jc.filter(r => !r.right).length, right: jc.filter(r => r.right).length,
  per_cell_right: Object.fromEntries([...new Set(jc.filter(r => r.right).map(r => `${r.side}|${r.model}`))].sort().map(c => [c, jc.filter(r => r.right && `${r.side}|${r.model}` === c).length])),
  judges: Object.fromEntries(JUDGES.map(j => {
    const ok = (r: JudgeRow) => r.verdicts[j]?.right === r.right;
    const flips = jc.filter(r => !ok(r));
    return [j, {
      agree: jc.filter(ok).length, disagree: flips.length,
      agreement_pct: round(pct(jc.filter(ok).length / jc.length), 1),
      wrong_now_right: jc.filter(r => !r.right && r.verdicts[j]?.right).length,
      right_now_wrong: jc.filter(r => r.right && r.verdicts[j]?.right === false).length,
      flips: flips.map(r => ({ question_id: r.question_id, side: r.side, model: r.model, first_right: r.right, again_right: r.verdicts[j]?.right ?? null })),
      restated_wrong: Object.fromEntries(ARMS.flatMap(side => MODELS.map(m => {
        const orig = answers.filter(r => r.side === side && r.model === m && !r.right).length;
        const nowRight = jc.filter(r => !r.right && r.side === side && r.model === m && r.verdicts[j]?.right === true).length;
        return [`${side}|${m}`, orig - nowRight];
      }))),
      restated_wrong_total: 0,
    }];
  })),
  both_judges_agree: jc.filter(r => r.verdicts[JUDGES[0]]?.right === r.verdicts[JUDGES[1]]?.right).length,
  all_three_agree: jc.filter(r => JUDGES.every(j => r.verdicts[j]?.right === r.right)).length,
};
for (const j of JUDGES) {
  const row = judgeCheck.judges[j];
  row.restated_wrong_total = Object.values(row.restated_wrong).reduce((s, v) => s + (v as number), 0);
  row.max_cell_move_points = round(pct(Math.max(...Object.entries(row.restated_wrong).map(([c, v]) => {
    const [side, m] = c.split('|');
    const orig = answers.filter(r => r.side === side && r.model === m && !r.right).length;
    return Math.abs((v as number) - orig) / 250;
  })), 1), 1);
}

// ---- why answers were wrong -------------------------------------------------------------------
type CauseRow = { question_id: string; arm: string; model: string; cause: string; sure: string };
const causes: CauseRow[] = jsonl(join(REC, 'wrong-answers-by-cause.jsonl'));
const causeNames = ['not found', 'found but not used', 'wrong date', 'wrong person', 'judge wrong', 'other'];
const wrongCauses = {
  answers: causes.length,
  table: Object.fromEntries(causeNames.map(c => [c, Object.fromEntries([...ARMS.flatMap(side => MODELS.map(m => [`${side}|${m}`, causes.filter(x => x.cause === c && x.arm === side && x.model === m).length])), ['all', causes.filter(x => x.cause === c).length]])])),
  sure: Object.fromEntries(['sure', 'unsure'].map(s => [s, causes.filter(x => x.sure === s).length])),
  not_found_types: Object.fromEntries([...new Set(questions.map(id => qtype.get(id)!))].sort().map(t => [t, causes.filter(x => x.cause === 'not found' && qtype.get(x.question_id) === t).length])),
};

const report = { answers: answersOut, search_250: searchOut250, search_350: searchOut350, search_by_type: searchByType, judge_check: judgeCheck, wrong_causes: wrongCauses };

if (process.argv[2] === 'build') {
  writeFileSync(join(DIR, 'report.json'), JSON.stringify(report, null, 1) + '\n');
  console.log('wrote report.json');
} else {
  const current = readFileSync(join(DIR, 'report.json'), 'utf8');
  const next = JSON.stringify(report, null, 1) + '\n';
  if (current !== next) {
    console.error('report.json differs from what records/ gives');
    process.exit(1);
  }
  console.log('report.json matches records/');
}

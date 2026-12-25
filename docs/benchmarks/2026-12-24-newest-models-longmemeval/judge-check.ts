/**
 * The LongMemEval-S grading check for the 2026-12-24 newest-models report: re-grades all 107 answers the first judge
 * called wrong plus 150 it called right (25 per arm and model, fixed seed), with Gemini 4 Neon and Claude Opus 5.6.
 * The judges see only the question, the reference answer and the model's answer: never the arm, the answering model or
 * the first grade. Writes records/judge-check.jsonl. Needs GEMINI_API_KEY and ANTHROPIC_API_KEY, and the public
 * longmemeval_s_cleaned.json (this run was the sha in run.json; this script holds no question text).
 *
 *   LME_S=/path/to/longmemeval_s_cleaned.json bun docs/benchmarks/2026-12-24-newest-models-longmemeval/judge-check.ts
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatClient, judgeResponse } from '../../../eval/runner/memory-qa/qa-v2.ts';
import type { MemoryQuestion } from '../../../eval/runner/memory-qa/corpus.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const REC = join(DIR, 'records');
const SEED = '2026-12-24-lme-judge-check';
const PER_CELL_RIGHT = 25;
const JUDGES = ['gemini:gemini-4-neon', 'anthropic:claude-opus-5-6'];
const datasetPath = process.env.LME_S;
if (!datasetPath) throw new Error('set LME_S to the public longmemeval_s_cleaned.json');
const questions = new Map<string, any>((JSON.parse(readFileSync(datasetPath, 'utf8')) as any[]).map(q => [q.question_id, q]));
const rows = readFileSync(join(REC, 'answers.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const keyOf = (r: { side: string; model: string; question_id: string }) => createHash('sha256').update(`${SEED}|${r.side}|${r.model}|${r.question_id}`).digest('hex');
const cells = [...new Set(rows.map(r => `${r.side}|${r.model}`))].sort();
const wrong = rows.filter(r => !r.right);
const right = cells.flatMap(c => {
  const [side, model] = c.split('|');
  return rows.filter(r => r.right && r.side === side && r.model === model).sort((a, b) => keyOf(a).localeCompare(keyOf(b))).slice(0, PER_CELL_RIGHT);
});
const sample = [...wrong, ...right].map(r => ({ ...r, key: keyOf(r) })).sort((a, b) => a.key.localeCompare(b.key));
const client = new ChatClient(join(DIR, '.judge-cache'));
const out: unknown[] = [];
for (const r of sample) {
  const q = questions.get(r.question_id);
  if (!q) throw new Error(`no question ${r.question_id}`);
  const mq: MemoryQuestion = { id: q.question_id, conversation: q.question_id, question: q.question, question_date: q.question_date, category: q.question_type,
    gold: [], abstention: q.question_id.endsWith('_abs'), answer: String(q.answer ?? '') };
  const verdicts: Record<string, unknown> = {};
  for (const judge of JUDGES) {
    const receipts: any[] = [];
    const v = await judgeResponse(client, 'lme-s', judge, mq, r.answer, 0, receipts);
    verdicts[judge] = { right: v === 1, reply: receipts.at(-1)?.answer, finish: receipts.at(-1)?.finish };
  }
  out.push({ key: r.key, question_id: r.question_id, side: r.side, model: r.model, right: r.right, verdicts });
}
writeFileSync(join(REC, 'judge-check.jsonl'), out.map(r => JSON.stringify(r)).join('\n') + '\n');
console.log(`${out.length} answers re-graded`);

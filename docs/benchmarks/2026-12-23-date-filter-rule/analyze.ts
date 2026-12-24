/**
 * gbrain's date-filter rule: recounts every published number from the saved searches.
 *
 *   bun analyze.ts build   write report.json from records/
 *   bun analyze.ts         fail if report.json differs from what records/ gives
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { decideRuleRerun, recountDir, truthCheck, type CellResult } from '../../../eval/runner/filtered-vector/recount.ts';

const DIR = dirname(fileURLToPath(import.meta.url)), REPORT = join(DIR, 'report.json');
const work = mkdtempSync(join(tmpdir(), 'date-filter-rule-'));
const unpack = (run: string) => {
  const from = join(DIR, 'records', run), to = mkdtempSync(join(work, `${run}-`));
  for (const f of readdirSync(from)) writeFileSync(join(to, f.replace(/\.gz$/, '')), f.endsWith('.gz') ? gunzipSync(readFileSync(join(from, f))) : readFileSync(join(from, f)));
  return to;
};
const round = (x: number, d = 4) => Number(x.toFixed(d));
const interval = (i: { est: number; lo: number; hi: number }) => ({ est: round(i.est), low: round(i.lo), high: round(i.hi) });
const row = (c: CellResult) => ({
  dates: c.mode, caller: c.caller, filter: c.filter, share_kept: round(c.share_measured, 5), eligible_pages: c.eligible_pages, queries: c.queries,
  p50_ms: { rule_removed: round(c.stats.p50.c, 1), shipped: round(c.stats.p50.t, 1), ratio: interval(c.stats.p50.ratio) },
  p95_ms: { rule_removed: round(c.stats.p95.c, 1), shipped: round(c.stats.p95.t, 1), ratio: interval(c.stats.p95.ratio) },
  recall_at_20: { rule_removed: round(c.stats.recall!.c), shipped: round(c.stats.recall!.t), difference: interval(c.stats.recall!.diff) },
  same_pages: round(c.same_pages), errors: { rule_removed: c.errors.c, shipped: c.errors.t }, cut_off_at_time_limit: { rule_removed: c.incomplete.c, shipped: c.incomplete.t },
  recall: c.recall_state, speed: c.latency_state, materialize_steps_in_plans: { rule_removed: c.plans!.C.materialize_nodes, shipped: c.plans!.T.materialize_nodes },
});

try {
  const dirs = ['untrusted', 'trusted'].map(unpack), cells = dirs.flatMap(d => recountDir(d));
  const { pooled_p50, pooled_p95, ...decision } = decideRuleRerun(dirs, cells), truth = truthCheck(dirs, cells);
  const mean = (rows: CellResult[], arm: 'c' | 't') => round(rows.reduce((s, c) => s + c.stats.recall![arm], 0) / rows.length);
  const hidden = cells.filter(c => c.caller === 'untrusted'), open = cells.filter(c => c.caller === 'trusted');
  const text = JSON.stringify({
    decision, pooled_untrusted: { p50_ratio: pooled_p50 && interval(pooled_p50), p95_ratio: pooled_p95 && interval(pooled_p95) },
    mean_recall_at_20: { untrusted: { rule_removed: mean(hidden, 'c'), shipped: mean(hidden, 't') }, trusted: { rule_removed: mean(open, 'c'), shipped: mean(open, 't') } },
    exact_search_check: { cells_checked: truth.cells_checked, cells: truth.cells, disagreements: truth.disagreements.length, stops: truth.stops.length },
    cells: cells.map(row),
  }, null, 1) + '\n';
  if (process.argv[2] === 'build') writeFileSync(REPORT, text);
  else if (text !== readFileSync(REPORT, 'utf8')) throw new Error('report.json differs from what records/ gives');
  console.log(text);
} finally { rmSync(work, { recursive: true, force: true }); }

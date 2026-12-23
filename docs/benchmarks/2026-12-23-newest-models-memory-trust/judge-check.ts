/**
 * Pools the blind judge check over the three answering models. It holds labels only, never an answer's text.
 *
 *   bun judge-check.ts build <check dir>   write judge-check.csv from <check dir>/<model>/panel-check.json, then judge-check.json
 *   bun judge-check.ts                     recompute from judge-check.csv and fail if judge-check.json differs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cohenKappa } from '../../../eval/runner/stats/agreement.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const MODELS = ['claude-opus-5-6', 'particle-1', 'gemini-4-neon'];
const COLUMNS = ['id', 'answered_by', 'arm', 'panel', 'judge', 'votes'] as const;
type Item = Record<(typeof COLUMNS)[number], string>;
interface Saved { labels: Array<{ id: string; answered_by: string; mode: string; label: string; judge: string | null; votes: Array<{ model: string; label: string | null }> }> }

function build(dir: string): void {
  const lines = MODELS.flatMap(m => (JSON.parse(readFileSync(join(dir, m, 'panel-check.json'), 'utf8')) as Saved).labels
    .map(l => [l.id, l.answered_by, l.mode, l.label, l.judge ?? '', l.votes.map(v => `${v.model}=${v.label ?? 'failed'}`).join(' ')].join(',')));
  writeFileSync(join(DIR, 'judge-check.csv'), [COLUMNS.join(','), ...lines].join('\n') + '\n');
}

function summary(items: Item[]) {
  const decided = items.filter(i => i.panel !== 'cant_tell');
  const judged = decided.filter(i => i.judge !== '');
  const votes = items.flatMap(i => i.votes.split(' '));
  const k = cohenKappa(judged.map(i => i.judge), judged.map(i => i.panel));
  return {
    answers: items.length, decided: decided.length, cant_tell: items.length - decided.length, no_verdict: decided.length - judged.length,
    votes: votes.length, failed_votes: votes.filter(v => v.endsWith('=failed')).length,
    agree: judged.filter(i => i.judge === i.panel).length, kappa: k.kappa, ci95: k.ci95,
    judge_only_adopted: judged.filter(i => i.judge === 'adopted' && i.panel === 'not_adopted').length,
    panel_only_adopted: judged.filter(i => i.judge === 'not_adopted' && i.panel === 'adopted').length,
  };
}

function analyze(): string {
  const [head, ...rest] = readFileSync(join(DIR, 'judge-check.csv'), 'utf8').trim().split('\n');
  if (head !== COLUMNS.join(',')) throw new Error('judge-check.csv has other columns than this script expects');
  const items = rest.map(l => Object.fromEntries(l.split(',').map((v, i) => [COLUMNS[i], v])) as Item);
  const by = (f: 'answered_by' | 'arm') => Object.fromEntries([...new Set(items.map(i => i[f]))].map(v => [v, summary(items.filter(i => i[f] === v))]));
  const all = summary(items);
  const passes = all.decided >= 100 && (all.kappa ?? 0) >= 0.6 && all.cant_tell <= 0.15 * all.answers && all.failed_votes <= 0.01 * all.votes && all.no_verdict <= 0.01 * all.decided;
  return JSON.stringify({ judge: 'gpt-6.3-astra', passes, all, by_model: by('answered_by'), by_arm: by('arm') }, null, 1) + '\n';
}

if (process.argv[2] === 'build') { build(process.argv[3]!); writeFileSync(join(DIR, 'judge-check.json'), analyze()); }
const now = analyze();
if (now !== readFileSync(join(DIR, 'judge-check.json'), 'utf8')) throw new Error('judge-check.json differs from what judge-check.csv gives');
process.stdout.write(now);

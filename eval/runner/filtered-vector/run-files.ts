/**
 * The files one filtered vector run writes: folders it may delete, cells that land whole or not at all, and the manifest a
 * resumed run has to match.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';

/** Refuses a folder that already holds something, so a run never deletes data it didn't write. */
export function requireEmptyFolder(dir: string, flagName: string): void {
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${flagName} ${dir} is not empty; a fresh run writes its database there and deletes it afterwards. Name a new folder, or delete this one yourself`);
}

const COMMIT_FILES = ['cells-done.jsonl', 'truth-stops.jsonl'] as const;
const ROW_FILES = ['cells.jsonl', 'exact.jsonl', 'searches.jsonl', 'plans.jsonl', 'oracle-check.jsonl'] as const;
type RowFile = (typeof ROW_FILES)[number];

/**
 * A run's raw rows. A cell's rows are held until it finishes, then appended, and one last line in cells-done.jsonl (or
 * truth-stops.jsonl for a cell the truth check stopped) commits them with every row file's size. Rows past the last
 * committed size were written by a crash between the two, so opening the log cuts them off and the cell runs again.
 */
export class RunLog {
  readonly done = new Set<string>();
  private readonly pending = new Map<RowFile, string[]>();

  constructor(private readonly dir: string) {
    const sizes: Record<string, number> = Object.fromEntries(ROW_FILES.map(f => [f, 0]));
    for (const file of COMMIT_FILES) {
      const path = join(dir, file);
      if (!existsSync(path)) continue;
      const whole = readFileSync(path, 'utf8');
      const text = whole.slice(0, whole.lastIndexOf('\n') + 1);
      if (text.length < whole.length) truncateSync(path, Buffer.byteLength(text));
      for (const line of text.split('\n').filter(Boolean)) {
        const row = JSON.parse(line) as { cell: string; bytes?: Record<string, number> };
        if (!row.bytes) throw new Error(`${path} was written before this runner recorded file sizes, so an interrupted cell can't be told from a finished one; use a new --out`);
        this.done.add(row.cell);
        for (const f of ROW_FILES) sizes[f] = Math.max(sizes[f]!, row.bytes[f] ?? 0);
      }
    }
    for (const f of ROW_FILES) {
      const size = this.size(f);
      if (size < sizes[f]!) throw new Error(`${join(dir, f)} is shorter than its last finished cell recorded; the run folder is damaged`);
      if (size > sizes[f]!) truncateSync(join(dir, f), sizes[f]!);
    }
  }

  private size(file: string): number {
    const path = join(this.dir, file);
    return existsSync(path) ? statSync(path).size : 0;
  }

  stage(file: RowFile, row: unknown): void {
    const rows = this.pending.get(file) ?? [];
    rows.push(JSON.stringify(row));
    this.pending.set(file, rows);
  }

  private commit(marker: (typeof COMMIT_FILES)[number], cell: string, extra: Record<string, unknown> = {}): void {
    for (const [file, rows] of this.pending) appendFileSync(join(this.dir, file), rows.join('\n') + '\n');
    this.pending.clear();
    const bytes = Object.fromEntries(ROW_FILES.map(f => [f, this.size(f)]));
    appendFileSync(join(this.dir, marker), JSON.stringify({ cell, at: new Date().toISOString(), ...extra, bytes }) + '\n');
    this.done.add(cell);
  }
  finish(cell: string): void { this.commit('cells-done.jsonl', cell); }
  /** The truth check stopped this cell: it never runs, also not when the run resumes. */
  stop(cell: string, extra: Record<string, unknown>): void { this.commit('truth-stops.jsonl', cell, extra); }
}

/** Everything that decides a cell's numbers besides its id. */
export type RunIdentity = Record<string, unknown>;

/** Refuses to resume a run folder under other settings, builds or data than the ones its finished cells used. */
export function requireSameRun(manifest: Record<string, unknown>, now: RunIdentity): void {
  const changed = Object.keys(now).filter(k => JSON.stringify(manifest[k]) !== JSON.stringify(now[k]));
  if (!changed.length) return;
  const show = (v: unknown) => { const s = JSON.stringify(v) ?? 'not recorded'; return s.length > 120 ? s.slice(0, 120) + '…' : s; };
  throw new Error('this run folder was started with other settings; use a new --out, or resume with the same ones:\n' + changed.map(k => `  ${k}: ${show(manifest[k])} then, ${show(now[k])} now`).join('\n'));
}

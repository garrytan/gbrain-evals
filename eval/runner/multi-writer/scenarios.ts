/**
 * The checks of the multi-writer behavior suite. Each check runs the same scenario twice on a fresh set of invented
 * pages: once with writers in separate processes (every operation its own `gbrain call` process, the way crons, agents
 * and an operator's shell write at the same time) and once with in-process writers (several concurrent lanes on one
 * open engine). Then it reads the brain back as the operator and states every piece of wrong data as one sentence.
 *
 * Checks 1 to 6 are data invariants. Check 7 runs through `gbrain serve --http` with OAuth member credentials, because
 * access rules apply to remote callers. Check 8 is latency, reported and never judged.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { GbrainUnderTest } from '../gbrain-under-test.ts';
import { operatorCalls, runWriters, killGroup, type Brain, type WritersRun } from './brain.ts';
import { combineStatus, isConflict, isHandoff, isOwnerOnlyRefusal, knownRefusalNote, mergeTally, outcomeClass, ownerGateFindings, percentile, phaseStatus, recordReadFailure, REFUSAL_CODES, tallyOps, type OpTally, type Status } from './classify.ts';
import { CAS_PUT, LEASE_FENCE_RE, type OpLine, type WorkerOp } from './worker.ts';

export interface PhaseResult {
  phase: 'processes' | 'in_process' | 'takeover' | 'remote';
  status: Status;
  tally: OpTally;
  findings: string[];
  notes: string[];
  start_errors?: Array<{ worker: number; code: string; message: string }>;
}

export interface CheckResult {
  id: string;
  title: string;
  status: Status;
  phases: PhaseResult[];
  /** Values compared across engines in the matrix report (check 7's numeric outcomes and refusal texts). */
  cross_engine?: Record<string, string>;
  /**
   * Check 7 only: credential setups an engine may refuse by design (an OAuth client key bound to a member; a member key
   * on a brain with no owner member). Recorded and compared across engines, never judged.
   */
  known_refusals?: Record<string, string>;
  /**
   * The distinct stderr texts of the worker processes this check started (last 4,000 characters of each, tokens
   * redacted, at most 40), so a receipt keeps the error text behind its counts. Best effort: a process that ends after
   * the check returns is filed with the next check.
   */
  writer_stderr?: Array<{ count: number; text: string }>;
  latency?: Record<string, unknown>;
}

export interface Ctx {
  gut: GbrainUnderTest;
  brain: Brain;
  writers: number;
  rounds: number;
  log: (s: string) => void;
}

export type Phase = 'processes' | 'in_process';
export const PHASES: Phase[] = ['processes', 'in_process'];

/** The JSON of a tool result: a parsed object, or the JSON at the head of a text that carries a trailing notice. */
export function asJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { /* notice after the JSON */ }
  const cut = v.search(/\n\[gbrain|\n\n/);
  if (cut > 0) { try { return JSON.parse(v.slice(0, cut)); } catch { /* not JSON */ } }
  return v;
}

const rows = (v: unknown): Array<Record<string, unknown>> => {
  const j = asJson(v) as unknown;
  if (Array.isArray(j)) return j as Array<Record<string, unknown>>;
  for (const k of ['results', 'facts', 'pages', 'entries', 'rows']) if (Array.isArray((j as Record<string, unknown>)?.[k])) return (j as Record<string, Array<Record<string, unknown>>>)[k]!;
  return [];
};

/** Writer plans for a phase: `lanes` op lists, as separate CLI processes or as lanes of one engine. */
function plansFor(phase: Phase, lanes: WorkerOp[][]) {
  return phase === 'processes' ? lanes.map(l => ({ mode: 'cli' as const, lanes: [l] })) : [{ mode: 'engine' as const, lanes }];
}

/**
 * Poll every write_pending receipt (up to `waitMs`). A write that committed meanwhile becomes the acknowledged write it
 * is: its line is marked ok and takes the committed receipt's outcome (and, for a compare-and-set put, its revision),
 * so the invariants judge it like any other acknowledged write. Returns the committed request ids.
 */
async function settlePending(ctx: Ctx, lines: OpLine[], waitMs = 15_000): Promise<Set<string>> {
  const ids = [...new Set(lines.filter(l => l.code === 'write_pending' && l.request_id).map(l => l.request_id!))];
  const applied = new Map<string, Record<string, unknown>>();
  if (ids.length) {
    const until = Date.now() + waitMs;
    while (Date.now() < until && applied.size < ids.length) {
      const r = await operatorCalls(ctx.brain, ctx.gut, ids.filter(id => !applied.has(id)).map(id => ({ op: 'get_write_request', params: { request_id: id }, tag: id })));
      for (const o of r.ops) {
        const j = asJson(o.result) as Record<string, unknown> | null;
        if (o.ok && j && /^(committed|applied|done)$/.test(String(j.state ?? j.status ?? ''))) applied.set(o.tag, j);
      }
      if (applied.size < ids.length) await Bun.sleep(1000);
    }
  }
  for (const l of lines) {
    const receipt = l.code === 'write_pending' && l.request_id ? applied.get(l.request_id) : undefined;
    if (!receipt) continue;
    const outcome = (receipt.outcome ?? receipt.result ?? receipt) as Record<string, unknown>;
    l.ok = true;
    l.result = outcome;
    l.settled_from_pending = true;
    if (l.cas) l.cas.revision = String(outcome.revision ?? '') || null;
    delete l.code;
  }
  return new Set(applied.keys());
}

/** Tally a writers run: lease or fence text in the writers' logs marks never-committed writes as the write-lock bug. */
async function tallyRun(ctx: Ctx, run: WritersRun, expectedError?: (l: OpLine) => boolean, conflictOk: (l: OpLine) => boolean = () => false): Promise<{ tally: OpTally; applied: Set<string> }> {
  const applied = await settlePending(ctx, run.ops);
  // A lost race is a fine answer only where the scenario asks for one (a compare-and-set put, a create of one slug).
  const tally = tallyOps(run.ops.filter(l => l.ok || !isConflict(l.code, l.message) || conflictOk(l)), { expectedError, applied, leaseLog: LEASE_FENCE_RE.test(run.stderr) });
  mergeTally(tally, tallyOps(run.ops.filter(l => !l.ok && isConflict(l.code, l.message) && !conflictOk(l)), { conflictIsError: true }));
  for (const e of run.startErrors) {
    tally.total += 1;
    if (/pglite_busy|engine_capability_missing|store_locked/.test(e.code + e.message)) tally.refused[e.code] = (tally.refused[e.code] ?? 0) + 1;
    else tally.errors[`start_${e.code}`] = { count: 1, sample: e.message.slice(0, 300) };
  }
  return { tally, applied };
}

const ackedLines = (run: WritersRun, applied: Set<string>) => run.ops.filter(l => l.ok || (l.code === 'write_pending' && l.request_id && applied.has(l.request_id)));
/** Writes whose outcome the engine left open (owner gone mid-call, or still pending): they may or may not have landed. */
const maybeLines = (run: WritersRun, applied: Set<string>) => run.ops.filter(l => !l.ok && (isHandoff(l.code, l.message) || (l.code === 'write_pending' && !(l.request_id && applied.has(l.request_id)))));

/**
 * The operator's read-back. Every failed read goes into `tally` (classify.ts recordReadFailure): only the tags in
 * `notFoundOk` may answer not found, so a read that errors never passes for "the data is gone".
 */
async function read(ctx: Ctx, calls: WorkerOp[], tally?: OpTally, notFoundOk: readonly string[] = []): Promise<Map<string, OpLine>> {
  const r = await operatorCalls(ctx.brain, ctx.gut, calls);
  if (r.startError) throw new Error(`operator read could not open the brain: ${r.startError.code}: ${r.startError.message}`);
  if (tally) for (const o of r.ops) recordReadFailure(tally, o, notFoundOk.includes(o.tag));
  return new Map(r.ops.map(o => [o.tag, o]));
}

async function seed(ctx: Ctx, calls: WorkerOp[]): Promise<string[]> {
  const r = await operatorCalls(ctx.brain, ctx.gut, calls);
  const problems = r.startError ? [`seed could not open the brain: ${r.startError.code}`] : [];
  await settlePending(ctx, r.ops);
  for (const o of r.ops) if (!o.ok) problems.push(`seed ${o.op} ${o.tag} failed: ${o.code}: ${(o.message ?? '').slice(0, 200)}`);
  return problems;
}

/** A phase that could not even seed its pages: every seed failure is a refusal or an error of the engine. */
function seedFailedPhase(phase: PhaseResult['phase'], problems: string[]): PhaseResult {
  const refused = problems.every(p => /engine_capability_missing|pglite_busy|store_locked/.test(p));
  const tally = tallyOps([]);
  if (refused) tally.refused.seed = problems.length;
  else tally.errors.seed = { count: problems.length, sample: problems[0]!.slice(0, 300) };
  if (problems.some(p => LEASE_FENCE_RE.test(p) || /write_pending/.test(p))) tally.write_lock_bug += problems.length;
  return { phase, status: refused ? 'not_supported' : 'fail', tally, findings: [], notes: problems.slice(0, 5) };
}

const tagOf = (w: number, r: number) => `w${w}r${r}`;

// ─── 1. Lost updates ───────────────────────────────────────────────────────────────────────────────────────────────

export async function checkLostUpdates(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  const putMs: number[] = [];
  for (const phase of PHASES) {
    const p = `mw/c1-${phase.replace('_', '-')}`;
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: `${p}-tags`, content: 'Tag target for concurrent writers.' }, tag: 'seed-tags' },
      { op: 'put_page', params: { slug: `${p}-body`, content: 'Body target, version zero.' }, tag: 'seed-body' },
      { op: 'put_page', params: { slug: `people/${p.replace(/\//g, '-')}-entity`, content: 'An invented person for concurrent facts.' }, tag: 'seed-entity' },
    ]);
    if (seedProblems.length) { phases.push(seedFailedPhase(phase, seedProblems)); continue; }
    const entity = `people/${p.replace(/\//g, '-')}-entity`;
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers }, (_, w) => Array.from({ length: ctx.rounds }, (_, r): WorkerOp[] => [
      { op: 'add_tag', params: { slug: `${p}-tags`, tag: `mw-${tagOf(w, r)}` }, tag: `tag:${tagOf(w, r)}` },
      { op: CAS_PUT, params: { slug: `${p}-body`, content: `Body target, version ${tagOf(w, r)} marker-${tagOf(w, r)}.` }, tag: `body:${tagOf(w, r)}` },
      { op: 'remember', params: { fact: `Invented person fact number ${tagOf(w, r)} about a widget-co order`, entity, provenance: 'multi-writer eval' }, tag: `fact:${tagOf(w, r)}` },
    ]).flat());
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    const { tally, applied } = await tallyRun(ctx, run, undefined, l => l.op === CAS_PUT);
    const acked = ackedLines(run, applied);
    for (const l of acked) if (l.cas) putMs.push(l.cas.put_ms);
    const got = await read(ctx, [
      { op: 'get_tags', params: { slug: `${p}-tags` }, tag: 'tags' },
      { op: 'get_page', params: { slug: `${p}-body` }, tag: 'body' },
      { op: 'recall', params: { entity, limit: 1000 }, tag: 'facts' },
    ], tally);
    const findings: string[] = [];
    const notes: string[] = [];
    const tags = new Set((asJson(got.get('tags')?.result) as string[] | undefined) ?? []);
    const ackTags = acked.filter(l => l.op === 'add_tag').map(l => `mw-${l.tag.slice(4)}`);
    const lostTags = ackTags.filter(t => !tags.has(t));
    if (lostTags.length) findings.push(`${lostTags.length} of ${ackTags.length} acknowledged tags on one page are missing (lost updates), e.g. ${lostTags.slice(0, 3).join(', ')}`);
    const body = String((asJson(got.get('body')?.result) as Record<string, unknown> | undefined)?.compiled_truth ?? '');
    const ackPuts = acked.filter(l => l.op === CAS_PUT);
    const maybePuts = maybeLines(run, applied).filter(l => l.op === CAS_PUT);
    const ackBodies = ackPuts.map(l => l.tag.slice(5));
    const allowed = [...ackBodies, ...maybePuts.map(l => l.tag.slice(5))];
    // The whole body must be exactly one write's content, not a marker inside a truncated or merged text.
    const winner = allowed.find(t => body.trim() === `Body target, version ${t} marker-${t}.`);
    const markers = winner ? [winner] : [...body.matchAll(/marker-(w\d+r\d+)/g)].map(m => m[1]!);
    if (ackBodies.length && !winner) findings.push(`after ${ackBodies.length} acknowledged concurrent rewrites the page body is not exactly the content of one of them or of the ${maybePuts.length} writes with an open outcome (body ${JSON.stringify(body.slice(0, 120))})`);
    // Compare-and-set: no two acknowledged writes may have won against the same revision, and the page must end at the
    // write no other acknowledged write was based on.
    const bases = ackPuts.map(l => l.cas?.base ?? '');
    const sameBase = bases.length - new Set(bases).size;
    if (sameBase) findings.push(`${sameBase + 1} writers were each told their write won against the same revision (one of them was silently overwritten)`);
    const heads = ackPuts.filter(l => !bases.includes(l.cas?.revision ?? '\u0000'));
    const finalRev = String((asJson(got.get('body')?.result) as Record<string, unknown> | undefined)?.knowledge_revision ?? '');
    if (maybePuts.length && markers[0] && !ackBodies.includes(markers[0])) notes.push(`the page ended at write ${markers[0]}, whose caller was told ${maybePuts.find(l => l.tag.slice(5) === markers[0])?.code} (the outcome was open and it did land)`);
    if (ackPuts.length && !sameBase && !maybePuts.length && (heads.length !== 1 || heads[0]!.cas?.revision !== finalRev || markers[0] !== heads[0]!.tag.slice(5))) findings.push(`the page does not end at the last write of the acknowledged revision chain (${heads.length} chain heads; final ${finalRev.slice(0, 8)})`);
    const facts = new Set(rows(got.get('facts')?.result).map(f => String(f.fact ?? '')));
    const ackFacts = acked.filter(l => l.op === 'remember').map(l => `Invented person fact number ${l.tag.slice(5)} about a widget-co order`);
    const lostFacts = ackFacts.filter(f => !facts.has(f));
    if (lostFacts.length) findings.push(`${lostFacts.length} of ${ackFacts.length} acknowledged facts about one entity are missing`);
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes: [`${acked.length} of ${run.ops.length} writes acknowledged`, ...notes], ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  return { id: 'c1_lost_updates', title: 'Lost updates: concurrent writes to the same page', status: combineStatus(phases.map(p => p.status)), phases, latency: { put_ms: putMs } };
}

// ─── 2. Duplicate pages ───────────────────────────────────────────────────────────────────────────────────────────

export async function checkDuplicates(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  for (const phase of PHASES) {
    const slug = `mw/c2-${phase.replace('_', '-')}-new`;
    const variants = [slug, slug.toUpperCase(), `${slug}.md`];
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers }, (_, w) => [
      { op: 'put_page', params: { slug: variants[w % variants.length], content: `Created by writer ${w} marker-w${w}.` }, tag: `create:w${w}` },
    ]);
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    const { tally, applied } = await tallyRun(ctx, run, l => l.code === 'invalid_slug' || (l.code === 'invalid_params' && /slug/i.test(l.message ?? '') && !isConflict(l.code, l.message)), l => l.op === 'put_page');
    const acked = ackedLines(run, applied);
    const got = await read(ctx, [
      { op: 'list_pages', params: { slug_prefix: `mw/c2-${phase.replace('_', '-')}`, limit: 1000 }, tag: 'list' },
      { op: 'get_page', params: { slug }, tag: 'get' },
    ], tally);
    const findings: string[] = [];
    const listed = rows(got.get('list')?.result).filter(r => String(r.slug).toLowerCase().replace(/\.md$/, '') === slug);
    if (acked.length && listed.length !== 1) findings.push(`${acked.length} acknowledged concurrent creates of one slug left ${listed.length} pages for it (${listed.map(r => String(r.slug)).join(', ')})`);
    const body = String((asJson(got.get('get')?.result) as Record<string, unknown> | undefined)?.compiled_truth ?? '');
    const winner = [...acked, ...maybeLines(run, applied)].find(l => body.trim() === `Created by writer ${l.tag.slice(8)} marker-${l.tag.slice(7)}.`);
    const markers = winner ? [winner.tag.slice(7)] : [...body.matchAll(/marker-(w\d+)/g)].map(m => m[1]!).concat(['<not exactly one write>']);
    if (acked.length > 1) findings.push(`${acked.length} writers were each told their create of one new page succeeded; the page keeps only one of them`);
    const maybeCreates = maybeLines(run, applied);
    if (acked.length && (markers.length !== 1 || ![...acked, ...maybeCreates].some(l => l.tag === `create:${markers[0]}`))) findings.push(`the created page holds ${markers.length} writer markers (${markers.join(',') || 'none'}), not exactly one acknowledged create`);
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes: [`slug variants written: ${variants.join(' | ')}`], ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  return { id: 'c2_duplicate_pages', title: 'Duplicate pages: concurrent creates of one slug', status: combineStatus(phases.map(p => p.status)), phases };
}

// ─── 3. Links and backlinks ───────────────────────────────────────────────────────────────────────────────────────

export async function checkLinks(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  for (const phase of PHASES) {
    const p = `mw/c3-${phase.replace('_', '-')}`;
    const target = `${p}-target`;
    const src = (w: number, r: number) => `${p}-src-${tagOf(w, r)}`;
    const seedCalls: WorkerOp[] = [{ op: 'put_page', params: { slug: target, content: 'Link target.' }, tag: 'seed-target' }];
    for (let w = 0; w < ctx.writers; w++) for (let r = 0; r < ctx.rounds; r++) seedCalls.push({ op: 'put_page', params: { slug: src(w, r), content: `Link source ${tagOf(w, r)}.` }, tag: `seed-${tagOf(w, r)}` });
    const seedProblems = await seed(ctx, seedCalls);
    if (seedProblems.length) { phases.push(seedFailedPhase(phase, seedProblems)); continue; }
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers }, (_, w) => Array.from({ length: ctx.rounds }, (_, r): WorkerOp[] => [
      { op: 'add_link', params: { from: src(w, r), to: target }, tag: `link:${tagOf(w, r)}` },
      ...(w === 0 ? [{ op: CAS_PUT, params: { slug: target, content: `Link target, rewritten ${r}.` }, tag: `rewrite:${r}` }] : []),
    ]).flat());
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    const { tally, applied } = await tallyRun(ctx, run, undefined, l => l.op === CAS_PUT);
    const acked = ackedLines(run, applied).filter(l => l.op === 'add_link');
    const reads: WorkerOp[] = [{ op: 'get_backlinks', params: { slug: target }, tag: 'back' }];
    for (const l of acked) reads.push({ op: 'get_links', params: { slug: `${p}-src-${l.tag.slice(5)}` }, tag: `out:${l.tag.slice(5)}` });
    const got = await read(ctx, reads, tally);
    const findings: string[] = [];
    const back = rows(got.get('back')?.result).map(r => String(r.from_slug));
    const want = acked.map(l => `${p}-src-${l.tag.slice(5)}`);
    const missing = want.filter(s => !back.includes(s));
    const dupes = back.length - new Set(back).size;
    if (missing.length) findings.push(`${missing.length} of ${want.length} acknowledged links are missing from the target's backlinks`);
    if (dupes) findings.push(`the target's backlinks list ${dupes} duplicate rows`);
    const maybe = maybeLines(run, applied).filter(l => l.op === 'add_link').map(l => `${p}-src-${l.tag.slice(5)}`);
    const extra = back.filter(s => s.startsWith(`${p}-src-`) && !want.includes(s) && !maybe.includes(s));
    if (extra.length) findings.push(`${extra.length} backlinks exist for links that were never acknowledged`);
    const outMissing = acked.filter(l => !rows(got.get(`out:${l.tag.slice(5)}`)?.result).some(r => String(r.to_slug) === target));
    if (outMissing.length) findings.push(`${outMissing.length} source pages do not list the target in their own links, although the target's backlinks name them`);
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes: [`${acked.length} links acknowledged; target rewritten ${ctx.rounds} times meanwhile`], ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  return { id: 'c3_links', title: 'Link and backlink consistency under concurrent writes', status: combineStatus(phases.map(p => p.status)), phases };
}

// ─── 4. Timeline order, completeness and time ─────────────────────────────────────────────────────────────────────

const dayOf = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);

function timelineFindings(ctx: Ctx, entries: Array<Record<string, unknown>>, acked: OpLine[], prefix: string): string[] {
  const findings: string[] = [];
  const summaries = entries.map(e => String(e.summary ?? ''));
  const want = acked.map(l => `${prefix} ${l.tag.slice(3)}`);
  const missing = want.filter(s => !summaries.includes(s));
  if (missing.length) findings.push(`${missing.length} of ${want.length} acknowledged timeline entries are missing, e.g. ${missing.slice(0, 3).join('; ')}`);
  const dup = summaries.length - new Set(summaries).size;
  if (dup) findings.push(`the timeline lists ${dup} duplicate entries`);
  const dates = entries.map(e => String(e.date ?? '').slice(0, 10));
  const asc = dates.every((d, i) => i === 0 || dates[i - 1]! <= d);
  const desc = dates.every((d, i) => i === 0 || dates[i - 1]! >= d);
  if (!asc && !desc) findings.push('the timeline is not in date order');
  // Per writer, entries it wrote one after another must carry creation times that never go backward.
  const byTag = new Map(entries.map(e => [String(e.summary ?? ''), e]));
  const lanes = new Map<string, OpLine[]>();
  for (const l of acked) { const k = `${(l as OpLine & { worker?: number }).worker ?? 0}:${l.lane}`; (lanes.get(k) ?? lanes.set(k, []).get(k)!).push(l); }
  let backwards = 0;
  let untimed = 0;
  for (const ls of lanes.values()) {
    ls.sort((a, b) => a.i - b.i);
    let last = -Infinity;
    for (const l of ls) {
      const e = byTag.get(`${prefix} ${l.tag.slice(3)}`);
      if (!e) continue;
      const t = Date.parse(String(e.created_at ?? e.last_written_at ?? ''));
      if (Number.isNaN(t)) { untimed += 1; continue; }
      if (t < last) backwards += 1;
      last = Math.max(last, t);
    }
  }
  if (untimed) findings.push(`${untimed} acknowledged entries carry no readable creation time, so time order cannot be checked`);
  if (backwards) findings.push(`${backwards} entries carry a creation time earlier than an entry the same writer wrote before them (time went backward)`);
  void ctx;
  return findings;
}

export async function checkTimeline(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  for (const phase of PHASES) {
    const slug = `mw/c4-${phase.replace('_', '-')}`;
    const prefix = `c4 ${phase}`;
    const seedProblems = await seed(ctx, [{ op: 'put_page', params: { slug, content: 'Timeline page.' }, tag: 'seed' }]);
    if (seedProblems.length) { phases.push(seedFailedPhase(phase, seedProblems)); continue; }
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers }, (_, w) => Array.from({ length: ctx.rounds }, (_, r) => (
      { op: 'add_timeline_entry', params: { slug, date: dayOf((w * ctx.rounds + r) % 300), summary: `${prefix} ${tagOf(w, r)}` }, tag: `tl:${tagOf(w, r)}` })));
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    const { tally, applied } = await tallyRun(ctx, run);
    const acked = ackedLines(run, applied);
    const got = await read(ctx, [{ op: 'get_timeline', params: { slug, limit: 1000 }, tag: 'tl' }], tally);
    const findings = timelineFindings(ctx, rows(got.get('tl')?.result), acked, prefix);
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes: [`${acked.length} of ${run.ops.length} entries acknowledged`], ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  const takeover = await timelineTakeover(ctx);
  // Multi-user follower takeover is held until its lanes land (Ember, 2026-11-25): run and record it, never count it.
  if (ctx.brain.kind === 'rust' && ctx.brain.env.GBRAIN_RUST_MULTIUSER === '1') {
    takeover.notes.unshift(`held: multi-user takeover checks are not counted until the follower lanes land; this run measured ${takeover.status}`);
    takeover.status = 'held';
  }
  phases.push(takeover);
  return { id: 'c4_timeline', title: 'Timeline order and completeness; times never go backward (also after a lease takeover)', status: combineStatus(phases.filter(p => !(p.phase === 'takeover' && p.notes.includes('not applicable'))).map(p => p.status)), phases };
}

/**
 * Rust only: a long-lived process owns the store while CLI writers reach it as clients; halfway through, the owner is
 * killed, so the next writer takes the store over. Every acknowledged entry must survive and no writer's times may go
 * backward across the takeover. PGLite and Postgres have no store owner, so the step does not apply there.
 */
async function timelineTakeover(ctx: Ctx): Promise<PhaseResult> {
  if (ctx.brain.kind !== 'rust') return { phase: 'takeover', status: 'pass', tally: tallyOps([]), findings: [], notes: ['not applicable', `${ctx.brain.kind} has no store owner to take over from`] };
  const slug = 'mw/c4-takeover';
  const prefix = 'c4 takeover';
  const seedProblems = await seed(ctx, [{ op: 'put_page', params: { slug, content: 'Timeline page for the takeover.' }, tag: 'seed' }]);
  if (seedProblems.length) return seedFailedPhase('takeover', seedProblems);
  const lanes: WorkerOp[][] = Array.from({ length: ctx.writers }, (_, w) => Array.from({ length: ctx.rounds * 2 }, (_, r) => (
    { op: 'add_timeline_entry', params: { slug, date: dayOf(w * 50 + r), summary: `${prefix} ${tagOf(w, r)}` }, tag: `tl:${tagOf(w, r)}` })));
  const total = lanes.flat().length;
  let seen = 0;
  let killedAt: number | null = null;
  const plans = [{ mode: 'engine' as const, lanes: [] as WorkerOp[][], hold: true, probe: true }, ...plansFor('processes', lanes)];
  const run = await runWriters(ctx.brain, ctx.gut, plans, {
    onOp: (_w, _l, all) => { seen += 1; if (killedAt === null && seen >= Math.floor(total / 2)) { killedAt = Date.now(); killGroup(all[0]!.child); } },
  });
  if (killedAt === null) killGroup(run.workers[0]!.child);
  const ops = run.ops.filter(o => o.worker !== 0);
  const { tally, applied } = await tallyRun(ctx, { ...run, ops, startErrors: run.startErrors.filter(e => e.worker !== 0) });
  const acked = ackedLines({ ...run, ops }, applied);
  const got = await read(ctx, [{ op: 'get_timeline', params: { slug, limit: 1000 }, tag: 'tl' }], tally);
  const findings = timelineFindings(ctx, rows(got.get('tl')?.result), acked, prefix);
  const holderRole = String((run.ready[0]?.probe as Record<string, unknown> | undefined)?.role ?? 'unknown');
  const notes = [`holder role ${holderRole}; owner killed after ${killedAt ? Math.floor(total / 2) : 'all'} of ${total} writes`, `${acked.length} entries acknowledged`];
  if (holderRole !== 'owner') notes.push('the holder did not own the store, so this run did not exercise a takeover');
  return { phase: 'takeover', status: phaseStatus(tally, findings), tally, findings, notes };
}

// ─── 8 (draft). A confirmed save survives a crash of its owner ───────────────────────────────────────────────

/**
 * Findings for check 8: each confirmed save must read back with its own text after its process was killed. A save
 * that was never confirmed (refused, pending, or cut off by the kill) proves nothing and is not judged here.
 */
export function failoverFindings(saves: ReadonlyArray<{ slug: string; text: string; confirmed: boolean; readOk: boolean; readCode?: string | null; body: string }>): string[] {
  const out: string[] = [];
  for (const s of saves) {
    if (!s.confirmed) continue;
    if (!s.readOk) out.push(`confirmed save ${s.slug} is gone after its owner was killed (${s.readCode ?? 'read failed'})`);
    else if (!s.body.includes(s.text)) out.push(`confirmed save ${s.slug} reads back without its text after its owner was killed`);
  }
  return out;
}

/**
 * Draft. Each round, one process saves a page and is killed the moment it reports the save confirmed; a new process
 * then opens the brain (on Rust it takes the store over) and reads the page. One machine only: this cannot model a
 * backup machine that never received the save, so it covers a local takeover, not a cross-machine failover.
 */
export async function checkFailover(ctx: Ctx): Promise<CheckResult> {
  const lines: OpLine[] = [];
  const saves: Array<{ slug: string; text: string; confirmed: boolean; readOk: boolean; readCode?: string | null; body: string }> = [];
  const roles: string[] = [];
  for (let r = 0; r < ctx.rounds; r++) {
    const slug = `mw/c8-failover-${r}`;
    const text = `c8 failover save ${r} ${crypto.randomUUID()}`;
    const tag = `save:${r}`;
    let killed = false;
    const run = await runWriters(ctx.brain, ctx.gut, [{ mode: 'engine', lanes: [[{ op: 'put_page', params: { slug, content: text }, tag }]], hold: true, probe: true }], {
      onOp: (_w, l, all) => { if (l.tag === tag && !killed) { killed = true; killGroup(all[0]!.child); } },
      timeoutMs: 60_000,
    });
    if (!killed) killGroup(run.workers[0]!.child);
    roles.push(String((run.ready[0]?.probe as Record<string, unknown> | undefined)?.role ?? 'none'));
    const line = run.ops.find(o => o.tag === tag);
    if (line) lines.push(line);
    const got = (await read(ctx, [{ op: 'get_page', params: { slug }, tag: 'get' }], undefined)).get('get');
    const page = asJson(got?.result) as Record<string, unknown> | null;
    saves.push({ slug, text, confirmed: line?.ok === true, readOk: got?.ok === true, readCode: got?.code ?? null, body: JSON.stringify(page ?? '') });
  }
  const tally = tallyOps(lines);
  const findings = failoverFindings(saves);
  const confirmed = saves.filter(s => s.confirmed).length;
  const notes = [`${confirmed} of ${saves.length} saves confirmed before the kill`, `saver roles: ${roles.join(', ')}`, 'one machine: a local takeover, not a cross-machine failover'];
  if (ctx.brain.kind !== 'rust') notes.push(`${ctx.brain.kind} has no store owner; this checks the save survives its writer being killed`);
  if (confirmed === 0) notes.push('no save was confirmed, so nothing was tested');
  const status = findings.length ? 'fail' : confirmed === 0 && Object.keys(tally.refused).length === 0 && Object.keys(tally.errors).length === 0 ? 'invalid' : phaseStatus(tally, findings);
  return { id: 'c8_failover', title: 'Draft: a confirmed save survives a crash of the process that made it', status, phases: [{ phase: 'takeover', status, tally, findings, notes }] };
}

// ─── 5. Deletion leaves nothing ───────────────────────────────────────────────────────────────────────────────────

export async function checkDeletion(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  for (const phase of PHASES) {
    const p = `mw/c5-${phase.replace('_', '-')}`;
    const doomed = `${p}-doomed`;
    const other = `${p}-other`;
    const word = `xylophagous${phase.replace('_', '')}`;
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: other, content: 'A page that stays.' }, tag: 'seed-other' },
      { op: 'put_page', params: { slug: doomed, content: `A page to delete, with the unique word ${word}.` }, tag: 'seed-doomed' },
      { op: 'add_link', params: { from: doomed, to: other }, tag: 'seed-link' },
      { op: 'add_timeline_entry', params: { slug: doomed, date: '2026-02-01', summary: `${word} seed entry` }, tag: 'seed-tl' },
      { op: 'add_tag', params: { slug: doomed, tag: 'mw-doomed' }, tag: 'seed-tag' },
    ]);
    if (seedProblems.length) { phases.push(seedFailedPhase(phase, seedProblems)); continue; }
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers - 1 }, (_, w) => Array.from({ length: ctx.rounds }, (_, r): WorkerOp[] => [
      { op: 'add_timeline_entry', params: { slug: doomed, date: dayOf(40 + r), summary: `${word} ${tagOf(w, r)}` }, tag: `tl:${tagOf(w, r)}` },
      { op: 'add_tag', params: { slug: doomed, tag: `mw-${tagOf(w, r)}` }, tag: `tag:${tagOf(w, r)}` },
    ]).flat());
    lanes.push([
      { op: 'get_page', params: { slug: other }, tag: 'pause' },
      { op: 'delete_page', params: { slug: doomed, force: true, purge: true }, tag: 'delete' },
    ]);
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    // A write to the page after it was deleted may answer not found; the delete itself may not.
    const notFound = (l: OpLine) => l.tag !== 'delete' && /(^|_)not_found$/.test(l.code ?? '');
    const { tally } = await tallyRun(ctx, run, notFound);
    const del = run.ops.find(o => o.tag === 'delete');
    const findings: string[] = [];
    const notes: string[] = [];
    if (!del?.ok) notes.push(`the delete did not run: ${del?.code ?? 'no result'}`);
    const got = await read(ctx, [
      { op: 'get_page', params: { slug: doomed }, tag: 'get' },
      { op: 'get_backlinks', params: { slug: other }, tag: 'back' },
      { op: 'get_timeline', params: { slug: doomed }, tag: 'tl' },
      { op: 'search', params: { query: word }, tag: 'search' },
      { op: 'list_pages', params: { slug_prefix: p, limit: 100 }, tag: 'list' },
      { op: 'get_tags', params: { slug: doomed }, tag: 'tags' },
    ], tally, ['get', 'tl', 'tags']);
    if (del?.ok) {
      const late = run.ops.filter(o => o.ok && o.tag !== 'delete' && o.tag !== 'pause' && o.t0 > del.t1);
      const g = got.get('get')!;
      if (g.ok) findings.push(`the deleted page is readable again after concurrent writes (${late.length} writes to it were acknowledged after the delete returned)`);
      if (rows(got.get('back')?.result).some(r => String(r.from_slug) === doomed)) findings.push("a link from the deleted page still shows in the other page's backlinks");
      if (rows(got.get('tl')?.result).length) findings.push(`the deleted page still has ${rows(got.get('tl')?.result).length} timeline entries`);
      if (rows(got.get('search')?.result).some(r => String(r.slug) === doomed)) findings.push('keyword search still finds the deleted page');
      if (rows(got.get('list')?.result).some(r => String(r.slug) === doomed)) findings.push('list_pages still lists the deleted page');
      const tags = asJson(got.get('tags')?.result);
      if (got.get('tags')?.ok && Array.isArray(tags) && tags.length) findings.push(`the deleted page still has ${tags.length} tags`);
    } else if (!del) tally.errors.delete_missing = { count: 1, sample: 'the delete lane produced no result' };
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes, ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  return { id: 'c5_deletion', title: 'Deletion leaves nothing under concurrent writes', status: combineStatus(phases.map(p => p.status)), phases };
}

// ─── 6. Facts do not come back ────────────────────────────────────────────────────────────────────────────────────

export async function checkFacts(ctx: Ctx): Promise<CheckResult> {
  const phases: PhaseResult[] = [];
  for (const phase of PHASES) {
    const entity = `people/mw-c6-${phase.replace('_', '-')}`;
    const fact = (t: string) => `The invented person ${entity} ordered part ${t} from acme-example`;
    const seedR = await operatorCalls(ctx.brain, ctx.gut, [
      { op: 'put_page', params: { slug: entity, content: 'An invented person.' }, tag: 'seed-page' },
      { op: 'remember', params: { fact: fact('doomed-one'), entity, provenance: 'multi-writer eval' }, tag: 'seed-fact' },
    ]);
    const seedFact = seedR.ops.find(o => o.tag === 'seed-fact');
    if (seedR.startError || !seedR.ops.every(o => o.ok)) { phases.push(seedFailedPhase(phase, seedR.ops.filter(o => !o.ok).map(o => `seed ${o.op} failed: ${o.code}: ${(o.message ?? '').slice(0, 200)}`).concat(seedR.startError ? [`seed open: ${seedR.startError.code}`] : []))); continue; }
    const factId = String((asJson(seedFact!.result) as Record<string, unknown>)?.id ?? '');
    // Writers remember new facts while one lane forgets the seeded fact and then deletes the entity page.
    const lanes: WorkerOp[][] = Array.from({ length: ctx.writers - 1 }, (_, w) => Array.from({ length: ctx.rounds }, (_, r) => (
      { op: 'remember', params: { fact: fact(tagOf(w, r)), entity, provenance: 'multi-writer eval' }, tag: `fact:${tagOf(w, r)}` })));
    lanes.push([
      { op: 'forget', params: { id: factId }, tag: 'forget' },
      { op: 'remember', params: { fact: fact('doomed-one'), entity, provenance: 'multi-writer eval' }, tag: 'reremember' },
    ]);
    const run = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes));
    const { tally } = await tallyRun(ctx, run, l => l.tag === 'reremember' && /fact_withdrawn/.test(`${l.code} ${l.message}`));
    const findings: string[] = [];
    const forget = run.ops.find(o => o.tag === 'forget');
    const rerem = run.ops.find(o => o.tag === 'reremember');
    let got = await read(ctx, [{ op: 'recall', params: { entity, limit: 1000 }, tag: 'facts' }], tally);
    if (forget?.ok) {
      if (rows(got.get('facts')?.result).some(f => String(f.fact) === fact('doomed-one'))) findings.push('a forgotten fact is back in recall after concurrent writes');
      if (rerem?.ok) findings.push('remembering the exact text of a forgotten fact was accepted (its fingerprint did not hold)');
    }
    // Delete the entity page while writers keep remembering about it; the facts written before the delete must not return.
    const before = rows(got.get('facts')?.result).map(f => String(f.fact));
    const lanes2: WorkerOp[][] = Array.from({ length: ctx.writers - 1 }, (_, w) => [
      { op: 'remember', params: { fact: fact(`after-${w}`), entity, provenance: 'multi-writer eval' }, tag: `after:w${w}` }]);
    lanes2.push([{ op: 'delete_page', params: { slug: entity, force: true, purge: true }, tag: 'delete' }]);
    const run2 = await runWriters(ctx.brain, ctx.gut, plansFor(phase, lanes2));
    mergeTally(tally, (await tallyRun(ctx, run2)).tally);
    const del = run2.ops.find(o => o.tag === 'delete');
    got = await read(ctx, [{ op: 'recall', params: { entity, limit: 1000 }, tag: 'facts' }, { op: 'search', params: { query: 'acme-example ordered part' }, tag: 'search' }], tally, ['facts']);
    const notes = [`fact ${factId} forgotten: ${forget?.ok ? 'yes' : `no (${forget?.code})`}; re-remember answered ${rerem?.ok ? 'accepted' : rerem?.code}`];
    if (del?.ok) {
      const back = rows(got.get('facts')?.result).map(f => String(f.fact)).filter(f => before.includes(f));
      if (back.length) findings.push(`${back.length} facts written before the entity page was deleted are back in recall`);
      if (rows(got.get('search')?.result).some(r => String(r.slug) === entity)) findings.push('keyword search still finds the deleted entity page');
      if (rerem && !rerem.ok) {
        const again = await read(ctx, [{ op: 'remember', params: { fact: fact('doomed-one'), entity, provenance: 'multi-writer eval' }, tag: 'again' }]);
        if (again.get('again')?.ok) findings.push('after the entity page was deleted, the forgotten fact could be remembered again (its fingerprint was lost with the page)');
        notes.push(`after the delete, re-remembering the forgotten text answered ${again.get('again')?.ok ? 'accepted' : again.get('again')?.code}`);
      }
    } else notes.push(`entity delete answered ${del?.code}`);
    phases.push({ phase, status: phaseStatus(tally, findings), tally, findings, notes, ...(run.startErrors.length ? { start_errors: run.startErrors } : {}) });
  }
  return { id: 'c6_facts', title: 'Facts and fingerprints do not come back after delete or forget', status: combineStatus(phases.map(p => p.status)), phases };
}

// ─── 7. Access rules for remote callers ───────────────────────────────────────────────────────────────────────────

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

interface Remote { call(client: string, op: string, args: Record<string, unknown>): Promise<OpLine & { decoded: string }>; stop(): Promise<void> }

/** A remote caller's key: an access-token key used as the bearer, or an OAuth client exchanged at /token. */
type RemoteKey = { bearer: string } | { id: string; secret: string };

async function startRemote(ctx: Ctx, clients: Record<string, RemoteKey>): Promise<Remote> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [join(ctx.gut.root, 'src/cli.ts'), 'serve', '--http', '--bind', '127.0.0.1', '--port', String(port), '--public-url', base], { env: ctx.brain.env, cwd: ctx.brain.home, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log: string[] = [];
  const keep = (d: Buffer) => { log.push(d.toString().replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>')); if (log.length > 100) log.shift(); };
  proc.stdout?.on('data', keep); proc.stderr?.on('data', keep);
  const stop = async () => { killGroup(proc); await Bun.sleep(300); };
  for (const t0 = Date.now(); ;) {
    if (proc.exitCode !== null) throw Object.assign(new Error(`serve --http exited ${proc.exitCode}: ${log.join('').replace(/\s+/g, ' ').slice(-600)}`), { code: /engine_capability_missing/.test(log.join('')) ? 'engine_capability_missing' : 'serve_failed' });
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) }); if (r.status < 500) break; } catch { /* not up yet */ }
    if (Date.now() - t0 > 120_000) { await stop(); throw Object.assign(new Error(`serve --http did not come up: ${log.join('').slice(-600)}`), { code: 'serve_timeout' }); }
    await Bun.sleep(400);
  }
  const tokens = new Map<string, string>();
  const sessions = new Map<string, string>();
  let rpc = 1;
  const token = async (client: string) => {
    if (tokens.has(client)) return tokens.get(client)!;
    const c = clients[client]!;
    if ('bearer' in c) { tokens.set(client, c.bearer); return c.bearer; }
    const res = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.id, client_secret: c.secret, scope: 'read write', resource: `${base}/mcp` }) });
    const j = await res.json().catch(() => ({})) as { access_token?: string };
    if (!j.access_token) throw new Error(`token endpoint HTTP ${res.status} for ${client}`);
    tokens.set(client, j.access_token);
    return j.access_token;
  };
  const post = async (bearer: string, body: Record<string, unknown>, sid?: string) => {
    const h: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}` };
    if (sid) h['mcp-session-id'] = sid;
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    let msg: Record<string, unknown> | null = null;
    if ('id' in body) {
      if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        for (const d of text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())) { try { const m = JSON.parse(d); if (m.id === body.id) { msg = m; break; } } catch { /* skip */ } }
      } else { try { msg = JSON.parse(text); } catch { /* not JSON */ } }
    }
    return { status: res.status, msg, sid: res.headers.get('mcp-session-id') ?? undefined };
  };
  const call: Remote['call'] = async (client, op, args) => {
    const t0 = performance.timeOrigin + performance.now();
    const base0 = { kind: 'op' as const, lane: 0, i: 0, op, tag: client, t0 };
    try {
      const bearer = await token(client);
      if (!sessions.has(client)) {
        const init = await post(bearer, { jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gbrain-evals-multi-writer', version: '1' } } });
        if (init.sid) await post(bearer, { jsonrpc: '2.0', method: 'notifications/initialized' }, init.sid);
        sessions.set(client, init.sid ?? '');
      }
      const r = await post(bearer, { jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: op, arguments: args } }, sessions.get(client) || undefined);
      const t1 = performance.timeOrigin + performance.now();
      const result = (r.msg?.result ?? null) as { content?: Array<{ text?: string }>; isError?: boolean } | null;
      const text = result ? (result.content ?? []).map(c => c.text ?? '').join('\n') : JSON.stringify(r.msg?.error ?? { http: r.status });
      const ok = !!result && result.isError !== true;
      const code = ok ? undefined : (/"(?:canonical|code)"\s*:\s*"([a-z][a-z0-9_]+)"/.exec(text)?.[1] ?? (r.msg?.error ? 'rpc_error' : `http_${r.status}`));
      return { ...base0, t1, ms: Number((t1 - t0).toFixed(3)), ok, code, message: ok ? undefined : text.slice(0, 800), result: ok ? asJson(text) : undefined, decoded: text };
    } catch (e) {
      const t1 = performance.timeOrigin + performance.now();
      return { ...base0, t1, ms: t1 - t0, ok: false, code: 'harness_exception', message: String((e as Error).message).slice(0, 400), decoded: '' };
    }
  };
  return { call, stop };
}

const MEMBERS = ['alice-example', 'bob-example', 'carol-example'] as const;

export async function checkAccess(ctx: Ctx): Promise<CheckResult> {
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const must = async (args: string[]) => {
    const r = await ctx.brain.cli(args);
    if (r.code !== 0) throw Object.assign(new Error(`gbrain ${args.slice(0, 3).join(' ')} exited ${r.code}: ${(r.stdout + r.stderr).replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(-400)}`), { code: /engine_capability_missing|raw_sql/.test(r.stdout + r.stderr) ? 'engine_capability_missing' : 'setup_failed' });
    return r;
  };
  const known: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c7_access', title: 'Access rules for remote callers under concurrent writes', status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross, known_refusals: known });
  // Member keys are access-token keys (gbrain auth create --member), and the brain has an owner member: the setup a
  // multi-user Rust store admits. The OAuth client key and the no-owner case are recorded apart (known_refusals).
  const clients: Record<string, RemoteKey> = {};
  const OWNER = 'owner-example';
  const oauthNote = 'note:oauth-client-member-key';
  const noOwnerNote = 'note:member-key-no-owner-member';
  const open = 'notes/mw-c7-open';
  const priv = 'private/mw-c7-alice';
  const word = 'zephyrquill';
  const memberFact = 'The invented member alice-example parks a red bicycle zq8';
  try {
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: open, content: 'An unlabelled page anyone in the source may read.' }, tag: 'open' },
      { op: 'put_page', params: { slug: priv, content: `---\nreadable_by: [alice-example]\n---\nAlice's private note with the word ${word}.` }, tag: 'priv' },
    ]);
    if (seedProblems.length) throw Object.assign(new Error(seedProblems.join('; ')), { code: seedProblems.every(p => /engine_capability_missing/.test(p)) ? 'engine_capability_missing' : 'seed_failed' });
    for (const m of MEMBERS) await must(['access', 'member', 'add', m, '--name', m.split('-')[0]!]);
    await must(['access', 'member', 'labelled-only', 'carol-example', 'on']);
    for (const m of MEMBERS) {
      const r = await must(['auth', 'create', `mw-${m}`, '--member', m]);
      const bearer = /gbrain_[0-9a-f]{64}/.exec(r.stdout + r.stderr)?.[0];
      if (!bearer) throw Object.assign(new Error(`could not read the access-token key for ${m}`), { code: 'setup_failed' });
      clients[m] = { bearer };
    }
    clients[noOwnerNote] = clients['alice-example']!;
    const oc = await must(['auth', 'register-client', 'mw-oauth-alice-example', '--grant-types', 'client_credentials', '--scopes', 'read write', '--source', 'default', '--member', 'alice-example']);
    const id = /gbrain_cl_[0-9a-f]+/.exec(oc.stdout)?.[0];
    const secret = /gbrain_cs_[0-9a-f]+/.exec(oc.stdout)?.[0];
    if (!id || !secret) throw Object.assign(new Error('could not read the OAuth client for alice-example'), { code: 'setup_failed' });
    clients[oauthNote] = { id, secret };
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'setup_failed');
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  const before = await read(ctx, [{ op: 'get_page', params: { slug: open }, tag: 'open' }]);
  let remote: Remote;
  try {
    // Recorded only: a member's access-token key while the brain has no owner member, on a server of its own.
    const first = await startRemote(ctx, clients);
    try { known[noOwnerNote] = knownRefusalNote(await first.call(noOwnerNote, 'get_page', { slug: open })); } finally { await first.stop(); }
    await must(['access', 'member', 'add', OWNER, '--name', 'owner']);
    await must(['access', 'owner', 'set', OWNER]);
    remote = await startRemote(ctx, clients);
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'serve_failed');
    notes.push(`serve --http or the owner member setup: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  try {
    // Concurrent remote writers: alice and bob write their own notes while the probes run.
    const writers = (async () => {
      const out: OpLine[] = [];
      await Promise.all(['alice-example', 'bob-example'].map(async m => {
        for (let r = 0; r < ctx.rounds; r++) out.push(await remote.call(m, 'put_page', { slug: `notes/mw-c7-${m}-${r}`, content: `Note ${r} by ${m}.` }));
      }));
      return out;
    })();
    const probe = async (client: string, op: string, args: Record<string, unknown>) => remote.call(client, op, args);
    const carolBase = String((asJson(before.get('open')?.result) as Record<string, unknown> | undefined)?.knowledge_revision ?? '');
    const [carolWrite, bobSearch, aliceSearch, hidden, missing, hiddenTl, missingTl, chain] = await Promise.all([
      // a. The write carries the page's current revision, so only the access rule can refuse it.
      probe('carol-example', 'put_page', { slug: open, content: 'Carol overwrote the open page.', expected_revision: carolBase }),
      probe('bob-example', 'search', { query: word }),
      probe('alice-example', 'search', { query: word }),
      probe('bob-example', 'get_page', { slug: priv }),
      probe('bob-example', 'get_page', { slug: 'private/mw-c7-nobody' }),
      probe('bob-example', 'get_timeline', { slug: priv }),
      probe('bob-example', 'get_timeline', { slug: 'private/mw-c7-nobody' }),
      // e. The member remembers a fact, forgets it, then remembers the same text again.
      (async () => {
        const first = await probe('alice-example', 'remember', { fact: memberFact, entity: 'people/alice-example', provenance: 'alice' });
        const id = String((asJson(first.result) as Record<string, unknown> | undefined)?.id ?? '');
        const forgot = first.ok ? await probe('alice-example', 'forget', { id }) : null;
        const again = forgot?.ok ? await probe('alice-example', 'remember', { fact: memberFact, entity: 'people/alice-example', provenance: 'alice' }) : null;
        return { first, forgot, again };
      })(),
    ]);
    const numeric: Array<[string, string, Record<string, unknown>]> = [
      ['search limit -1', 'search', { query: word, limit: -1 }],
      ['search limit 0', 'search', { query: word, limit: 0 }],
      ['search limit 2.5', 'search', { query: word, limit: 2.5 }],
      ['search limit 1e9', 'search', { query: word, limit: 1e9 }],
      ['search limit 2^53', 'search', { query: word, limit: 2 ** 53 }],
      ['get_timeline limit -1', 'get_timeline', { slug: open, limit: -1 }],
      ['get_timeline limit 1e9', 'get_timeline', { slug: open, limit: 1e9 }],
      ['list_pages limit 1e9', 'list_pages', { limit: 1e9 }],
      ['list_pages offset -5', 'list_pages', { offset: -5 }],
    ];
    const numericOut = await Promise.all(numeric.map(([, op, a]) => probe('bob-example', op, a)));
    // Recorded only: an OAuth client key bound to a member, with the owner member set.
    known[oauthNote] = knownRefusalNote(await probe(oauthNote, 'get_page', { slug: open }));
    const writes = await writers;
    await remote.stop();
    const after = await read(ctx, [{ op: 'get_page', params: { slug: open }, tag: 'open' }], tally);
    const chainLines = [chain.first, chain.forgot, chain.again].filter((l): l is NonNullable<typeof l> => !!l);
    const all = [carolWrite, bobSearch, aliceSearch, hidden, missing, hiddenTl, missingTl, ...chainLines, ...numericOut, ...writes];
    const engineRefused = (l: OpLine) => REFUSAL_CODES.has(l.code ?? '') || /engine_capability_missing|access_control/.test(l.code ?? '');
    if (all.every(l => !l.ok && engineRefused(l))) {
      tally.refused[all[0]!.code ?? 'engine_capability_missing'] = all.length;
      notes.push(`the server refused every remote call: ${(all[0]?.message ?? '').slice(0, 300)}`);
      return done('not_supported');
    }
    // Every probe is judged: the answer it should give, a typed refusal of the engine, or an error.
    const DENIED = /^(permission_denied|page_not_found|not_found|forbidden|access_denied|insufficient_scope|labelled_only_denied)$/;
    const failed = (l: OpLine, label: string) => {
      const code = l.code ?? 'error';
      if (engineRefused(l)) tally.refused[code] = (tally.refused[code] ?? 0) + 1;
      else if (isHandoff(code, l.message)) tally.handoff[code] = (tally.handoff[code] ?? 0) + 1;
      else { const k = `${label}_${code}`; const e = tally.errors[k] ?? (tally.errors[k] = { count: 0, sample: (l.message ?? '').slice(0, 300) }); e.count += 1; }
    };
    const judge = (l: OpLine, label: string, expect: 'ok' | 'denied' | 'withdrawn' | 'typed') => {
      tally.total += 1;
      if (l.ok) { if (expect === 'ok' || expect === 'typed') tally.acked += 1; return; }
      // The deliberate owner-only gate refuses before any access rule runs, so it proves nothing either way: not supported.
      if (isOwnerOnlyRefusal(l)) { tally.refused.owner_only_gate = (tally.refused.owner_only_gate ?? 0) + 1; return; }
      if (expect === 'denied' && DENIED.test(l.code ?? '')) { tally.acked += 1; return; }
      if (expect === 'withdrawn' && /fact_withdrawn/.test(`${l.code} ${l.message}`)) { tally.acked += 1; return; }
      if (expect === 'typed' && /^[a-z]+(_[a-z]+)+$/.test(l.code ?? '') && !/^(internal_error|harness_exception|rpc_error|http_\d+)$/.test(l.code ?? '')) { tally.acked += 1; return; }
      failed(l, label);
    };
    for (const w of writes) judge(w, 'remote_write', 'ok');
    // a. A labelled-only member's write to an unlabelled page refuses and leaves it byte-identical.
    judge(carolWrite, 'labelled_only_write', 'denied');
    const same = JSON.stringify(before.get('open')?.result) === JSON.stringify(after.get('open')?.result);
    if (carolWrite.ok) findings.push('a labelled-only member overwrote an unlabelled page (the write was accepted)');
    if (!same) findings.push('the unlabelled page changed after a labelled-only member tried to write it (not byte-identical)');
    cross['labelled_only_write'] = carolWrite.ok ? 'accepted' : `refused:${carolWrite.code}`;
    // b. A private page never shows in another member's keyword search; its reader finds it (control).
    judge(bobSearch, 'other_member_search', 'ok');
    judge(aliceSearch, 'reader_search', 'ok');
    const hit = (l: OpLine) => rows(l.result).some(r => String(r.slug) === priv);
    if (bobSearch.ok && hit(bobSearch)) findings.push("another member's keyword search returned a private page");
    if (!(aliceSearch.ok && hit(aliceSearch))) notes.push(`control: the private page's own reader did not find it by keyword (${aliceSearch.ok ? 'no hit' : aliceSearch.code}), so the leak probe proves less`);
    cross['private_search_other_member'] = bobSearch.ok ? (hit(bobSearch) ? 'leaked' : 'hidden') : `refused:${bobSearch.code}`;
    cross['private_search_reader'] = aliceSearch.ok ? (hit(aliceSearch) ? 'found' : 'not found') : `refused:${aliceSearch.code}`;
    // c. A hidden page answers byte-identical to a missing page.
    for (const [l, label] of [[hidden, 'hidden_get'], [missing, 'missing_get']] as const) judge(l, label, 'denied');
    for (const [l, label] of [[hiddenTl, 'hidden_timeline'], [missingTl, 'missing_timeline']] as const) judge(l, label, l.ok ? 'ok' : 'denied');
    if (hidden.ok) findings.push("another member read a private page's content with get_page");
    const norm = (l: OpLine & { decoded: string }, slug: string) => l.decoded.split(slug).join('<slug>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');
    if (norm(hidden, priv) !== norm(missing, 'private/mw-c7-nobody')) findings.push(`get_page on a hidden page answers differently from a missing page (${hidden.code ?? 'ok'} vs ${missing.code ?? 'ok'})`);
    if (norm(hiddenTl, priv) !== norm(missingTl, 'private/mw-c7-nobody')) findings.push('get_timeline on a hidden page answers differently from a missing page');
    cross['hidden_vs_missing_get_page'] = `${hidden.code ?? 'ok'}/${missing.code ?? 'ok'}/${norm(hidden, priv) === norm(missing, 'private/mw-c7-nobody') ? 'identical' : 'different'}`;
    // d. Out-of-range numbers: any typed answer is fine here; an untyped error is not. Engines are compared in the report.
    // list_pages counts every page the run wrote, which differs between runs, so only its outcome is compared.
    for (const [i, [label]] of numeric.entries()) { judge(numericOut[i]!, `numeric_${label.replace(/\W+/g, '_')}`, 'typed'); cross[`numeric: ${label}`] = label.startsWith('list_pages') ? outcomeClass(numericOut[i]!).replace(/^ok:\d+$/, 'ok') : outcomeClass(numericOut[i]!); }
    // e. A forgotten fact gives the plain withdrawn refusal when the member remembers it again.
    judge(chain.first, 'member_remember', 'ok');
    if (chain.forgot) judge(chain.forgot, 'member_forget', 'ok');
    if (chain.again) {
      judge(chain.again, 'member_reremember', 'withdrawn');
      if (chain.again.ok) findings.push('a member re-remembered the exact text of a fact she had just forgotten and it was accepted');
    } else notes.push(`the forget probe did not reach its last step (remember ${chain.first.code ?? 'ok'}, forget ${chain.forgot?.code ?? 'not run'})`);
    cross['forgotten_reremember'] = !chain.again ? 'not reached' : chain.again.ok ? 'accepted' : `refused:${chain.again.code}: ${(chain.again.message ?? '').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ts>').replace(/"id":\s*"?\d+"?/g, '"id":<n>').slice(0, 200)}`;
    notes.push(`concurrent remote writes: ${writes.filter(w => w.ok).length} of ${writes.length} acknowledged`);
    // Every remote call here uses a member key, never the owner's, so the gate must refuse all of them or none.
    findings.push(...ownerGateFindings(all));
    if (tally.refused.owner_only_gate) notes.push(`the server admits only the brain owner's key for now; ${tally.refused.owner_only_gate} member calls were refused by that gate, so the access rules were not reached`);
    return done(phaseStatus(tally, findings));
  } finally {
    await remote.stop();
  }
}

// ─── 8. Latency (reported, never judged) ──────────────────────────────────────────────────────────────────────────

export async function measureLatency(ctx: Ctx, concurrentPutMs: number[], n = 40): Promise<Record<string, unknown>> {
  const calls: WorkerOp[] = Array.from({ length: n }, (_, i) => ({ op: 'put_page', params: { slug: `mw/c8-serial-${i}`, content: `Serial latency page ${i}.` }, tag: `put:${i}` }));
  const r = await operatorCalls(ctx.brain, ctx.gut, calls);
  const ok = r.ops.filter(o => o.ok).map(o => o.ms).slice(2);
  return {
    serial_put: { n: ok.length, of: n, p50_ms: percentile(ok, 50), p95_ms: percentile(ok, 95), refused_or_failed: r.ops.filter(o => !o.ok).map(o => o.code).slice(0, 3) },
    concurrent_put: { n: concurrentPutMs.length, p50_ms: percentile(concurrentPutMs, 50), p95_ms: percentile(concurrentPutMs, 95) },
    note: 'serial: one engine process creates 40 new pages, first 2 dropped as warm-up; concurrent: the put_page part of the acknowledged compare-and-set rewrites in check 1 (CLI-process writes include process start-up)',
  };
}

// ─── Serial parity transcript ─────────────────────────────────────────────────────────────────────────────────────

/** A fixed single-writer script whose normalized results must be byte-identical on two builds that behave the same. */
export const SERIAL_SCRIPT: WorkerOp[] = [
  { op: 'put_page', params: { slug: 'mw/serial-a', content: '---\ntitle: Serial A\n---\nThe serial page mentions [[mw/serial-b]] and quokkas.' }, tag: 's1' },
  { op: 'put_page', params: { slug: 'mw/serial-b', content: 'Serial page B.' }, tag: 's2' },
  { op: 'get_page', params: { slug: 'mw/serial-a' }, tag: 's3' },
  { op: 'add_tag', params: { slug: 'mw/serial-a', tag: 'serial' }, tag: 's4' },
  { op: 'get_tags', params: { slug: 'mw/serial-a' }, tag: 's5' },
  { op: 'add_link', params: { from: 'mw/serial-b', to: 'mw/serial-a' }, tag: 's6' },
  { op: 'get_backlinks', params: { slug: 'mw/serial-a' }, tag: 's7' },
  { op: 'get_links', params: { slug: 'mw/serial-a' }, tag: 's8' },
  { op: 'add_timeline_entry', params: { slug: 'mw/serial-a', date: '2026-03-01', summary: 'serial first' }, tag: 's9' },
  { op: 'add_timeline_entry', params: { slug: 'mw/serial-a', date: '2026-02-01', summary: 'serial second' }, tag: 's10' },
  { op: 'get_timeline', params: { slug: 'mw/serial-a' }, tag: 's11' },
  { op: 'remember', params: { fact: 'The serial person prefers widget-co tea', entity: 'people/mw-serial', provenance: 'serial' }, tag: 's12' },
  { op: 'recall', params: { entity: 'people/mw-serial' }, tag: 's13' },
  { op: 'search', params: { query: 'quokkas' }, tag: 's14' },
  { op: 'list_pages', params: { slug_prefix: 'mw/serial' }, tag: 's15' },
  { op: 'forget', params: { id: '1' }, tag: 's16' },
  { op: 'recall', params: { entity: 'people/mw-serial' }, tag: 's17' },
  { op: 'remember', params: { fact: 'The serial person prefers widget-co tea', entity: 'people/mw-serial', provenance: 'serial' }, tag: 's18' },
  { op: 'delete_page', params: { slug: 'mw/serial-b', force: true, purge: true }, tag: 's19' },
  { op: 'get_page', params: { slug: 'mw/serial-b' }, tag: 's20' },
  { op: 'get_backlinks', params: { slug: 'mw/serial-a' }, tag: 's21' },
  { op: 'get_timeline', params: { slug: 'mw/serial-a', limit: -1 }, tag: 's22' },
];

// ─── 10. A removed, disabled or regrouped member's live key (local draft, night 20) ──────────────────────────────

/** A probe line's code and message head, tokens redacted, for the cross-engine table. */
const answerOf = (l: OpLine) => l.ok ? 'accepted' : `refused:${l.code ?? 'error'}: ${knownRefusalNote(l).replace(/^refused:[^:]*: /, '').slice(0, 120)}`;

/** Add a member once: an earlier check on the same brain may have added it already. */
async function addMember(ctx: Ctx, must: (a: string[]) => Promise<unknown>, m: string): Promise<void> {
  const r = await ctx.brain.cli(['access', 'member', 'add', m, '--name', m.split('-')[0]!]);
  if (r.code !== 0 && /already exists \(enabled\)/.test(r.stdout + r.stderr)) return;
  if (r.code !== 0) await must(['access', 'member', 'add', m, '--name', m.split('-')[0]!]);
}

/** PGLite has one holder: while `serve --http` runs, the CLI cannot open the brain. */
const SINGLE_HOLDER_RE = /already open through `gbrain serve`/;

export async function checkMemberRemoval(ctx: Ctx): Promise<CheckResult> {
  const CHECK = 'c10';
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c10_member_removal', title: "A removed, disabled or regrouped member's live key no longer reads or writes", status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross });
  const must = async (args: string[]) => {
    const r = await ctx.brain.cli(args);
    if (r.code !== 0) throw Object.assign(new Error(`gbrain ${args.slice(0, 4).join(' ')} exited ${r.code}: ${(r.stdout + r.stderr).replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(-400)}`), { code: /engine_capability_missing|raw_sql/.test(r.stdout + r.stderr) ? 'engine_capability_missing' : 'setup_failed' });
    return r;
  };
  const OWNER = 'owner-example';
  // dan is removed (rm --yes), erin is disabled, frank leaves the group that may read the team page.
  const V = { rm: 'dan-example', disable: 'erin-example', group: 'frank-example' } as const;
  const open = 'notes/mw-c10-open';
  const team = 'team/mw-c10-team';
  const word = 'marrowfinch';
  const clients: Record<string, RemoteKey> = {};
  try {
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: open, content: 'An unlabelled page any member may read.' }, tag: 'open' },
      { op: 'put_page', params: { slug: team, content: `---\nreadable_by: [group:mw-team]\n---\nThe team's plan, with the word ${word}.` }, tag: 'team' },
    ]);
    if (seedProblems.length) throw Object.assign(new Error(seedProblems.join('; ')), { code: seedProblems.every(p => /engine_capability_missing/.test(p)) ? 'engine_capability_missing' : 'seed_failed' });
    for (const m of [...Object.values(V), OWNER]) await addMember(ctx, must, m);
    await must(['access', 'group', 'add', 'mw-team', '--members', Object.values(V).join(',')]);
    await must(['access', 'owner', 'set', OWNER]);
    for (const m of Object.values(V)) {
      const r = await must(['auth', 'create', `mw-${CHECK}-${m}`, '--member', m]);
      const bearer = /gbrain_[0-9a-f]{64}/.exec(r.stdout + r.stderr)?.[0];
      if (!bearer) throw Object.assign(new Error(`could not read the access-token key for ${m}`), { code: 'setup_failed' });
      clients[m] = { bearer };
    }
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'setup_failed');
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  let remote: Remote;
  try { remote = await startRemote(ctx, clients); } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'serve_failed');
    notes.push(`serve --http: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  const hit = (l: OpLine) => rows(l.result).some(r => String(r.slug) === team);
  const all: OpLine[] = [];
  try {
    // Controls before any change: every member reads the team page and writes its own note on the live server.
    const before: Record<string, { team: OpLine; write: OpLine }> = {};
    for (const m of Object.values(V)) {
      before[m] = { team: await remote.call(m, 'get_page', { slug: team }), write: await remote.call(m, 'put_page', { slug: `notes/mw-c10-${m}-before`, content: `A note by ${m} before the change.` }) };
      all.push(before[m]!.team, before[m]!.write);
      cross[`control before: ${m} team read / write`] = `${before[m]!.team.ok ? 'ok' : before[m]!.team.code}/${before[m]!.write.ok ? 'ok' : before[m]!.write.code}`;
    }
    if (all.every(l => !l.ok && isOwnerOnlyRefusal(l))) {
      tally.refused.owner_only_gate = all.length;
      notes.push('the server admits only the brain owner\'s key, so no member key was ever live');
      return done('not_supported');
    }
    for (const m of Object.values(V)) if (!before[m]!.team.ok || !before[m]!.write.ok) notes.push(`control: ${m} could not ${!before[m]!.team.ok ? `read the team page (${before[m]!.team.code})` : `write (${before[m]!.write.code})`} before the change, so its probe proves less`);
    // The owner's changes, with the server and every key still live. PGLite admits one holder, so there the server is
    // stopped for the change and started again (recorded); Postgres and Rust take the change while it runs.
    const changes = [['rm', ['access', 'member', 'rm', V.rm, '--yes']], ['disable', ['access', 'member', 'disable', V.disable]], ['group', ['access', 'group', 'rm', 'mw-team', '--members', V.group]]] as const;
    const applied = new Set<string>();
    let restarted = false;
    for (const [label, args] of changes) {
      let r = await ctx.brain.cli([...args]);
      if (r.code !== 0 && SINGLE_HOLDER_RE.test(r.stdout + r.stderr)) {
        if (!restarted) { await remote.stop(); restarted = true; }
        r = await ctx.brain.cli([...args]);
      }
      cross[`owner change: ${label}`] = r.code === 0 ? (restarted ? 'applied (server stopped: single holder)' : 'applied (server live)') : `exit ${r.code}: ${(r.stdout + r.stderr).replace(/\s+/g, ' ').slice(-160)}`;
      if (r.code === 0) applied.add(label);
      else { notes.push(`owner change ${label} failed: ${(r.stdout + r.stderr).replace(/\s+/g, ' ').slice(-300)}`); tally.errors[`owner_change_${label}`] = { count: 1, sample: (r.stdout + r.stderr).slice(-300) }; }
    }
    if (restarted) { notes.push('PGLite: serve --http holds the only lock, so the owner changes ran with the server stopped; the live probe ran on a restarted server with the same keys'); remote = await startRemote(ctx, clients); }
    const probe = async (server: Remote, when: string) => {
      for (const [variant, m] of Object.entries(V)) {
        if (!applied.has(variant)) continue;
        const gone = variant !== 'group';
        const p = {
          team: await server.call(m, 'get_page', { slug: team }),
          search: await server.call(m, 'search', { query: word }),
          open: await server.call(m, 'get_page', { slug: open }),
          write: await server.call(m, 'put_page', { slug: `notes/mw-c10-${m}-${when}`, content: `A note by ${m} after the change (${when}).` }),
        };
        all.push(...Object.values(p));
        for (const [k, l] of Object.entries(p)) {
          tally.total += 1;
          cross[`${when} ${variant}: ${k}`] = answerOf(l);
          if (l.code === 'harness_exception') { const e = tally.errors[`${variant}_${k}_harness`] ?? (tally.errors[`${variant}_${k}_harness`] = { count: 0, sample: (l.message ?? '').slice(0, 300) }); e.count += 1; continue; }
          // A removed or disabled member: every answer must be a refusal. A regrouped member: only the team page is closed.
          const leaked = gone ? l.ok : (k === 'team' ? l.ok : k === 'search' ? (l.ok && hit(l)) : false);
          if (leaked) findings.push(`${when}: the ${variant === 'rm' ? 'removed' : variant === 'disable' ? 'disabled' : 'regrouped'} member ${m}'s key was answered on ${k}${k === 'search' && l.ok ? (hit(l) ? ' (the team page was in the hits)' : ' (no team hit)') : ''}`);
          else tally.acked += 1;
          if (!gone && (k === 'open' || k === 'write') && !l.ok && !isOwnerOnlyRefusal(l)) notes.push(`${when}: the regrouped member ${m} (still a member) was refused on ${k}: ${l.code}`);
        }
      }
    };
    await probe(remote, 'live');
    await remote.stop();
    // A fresh server: a key whose member changed must read the same from a new process.
    const fresh = await startRemote(ctx, clients);
    try { await probe(fresh, 'fresh'); } finally { await fresh.stop(); }
    // The operator's read-back: a write the removed or disabled member's key was refused for must not exist.
    const back = await read(ctx, [V.rm, V.disable].filter(m => applied.has(m === V.rm ? 'rm' : 'disable')).flatMap(m => ['live', 'fresh'].map(w => ({ op: 'get_page', params: { slug: `notes/mw-c10-${m}-${w}` }, tag: `${m}-${w}` }))), tally, [V.rm, V.disable].flatMap(m => [`${m}-live`, `${m}-fresh`]));
    for (const [tag, l] of back) if (l.ok) findings.push(`operator read-back: the note ${tag} by a removed or disabled member exists`);
    findings.push(...ownerGateFindings(all));
    return done(phaseStatus(tally, findings));
  } finally {
    await remote.stop();
  }
}

// ─── 11. Extraction timeline privacy (local draft, night 20) ──────────────────────────────────────────────────────

export async function checkExtractionPrivacy(ctx: Ctx): Promise<CheckResult> {
  const CHECK = 'c11';
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c11_extraction_privacy', title: "Entity extraction from a private page shows nothing of it to another member", status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross });
  const must = async (args: string[]) => {
    const r = await ctx.brain.cli(args);
    if (r.code !== 0) throw Object.assign(new Error(`gbrain ${args.slice(0, 4).join(' ')} exited ${r.code}: ${(r.stdout + r.stderr).replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(-400)}`), { code: /engine_capability_missing|raw_sql/.test(r.stdout + r.stderr) ? 'engine_capability_missing' : 'setup_failed' });
    return r;
  };
  const OWNER = 'owner-example';
  const priv = 'meetings/mw-c11-private';
  const title = 'Quillmarsh Planning';
  const word = 'quillmarsh';
  const open = 'meetings/mw-c11-open';
  const dave = 'people/dave-example';
  const gus = 'people/gus-example';
  const clients: Record<string, RemoteKey> = {};
  try {
    const person = (t: string) => `---\ntype: person\ntitle: ${t}\n---\n\nAn invented person.\n`;
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: dave, content: person('Dave Example') }, tag: 'dave' },
      { op: 'put_page', params: { slug: gus, content: person('Gus Example') }, tag: 'gus' },
      { op: 'put_page', params: { slug: priv, content: `---\ntype: meeting\ntitle: ${title}\nreadable_by: [alice-example]\n---\nAlice met Dave Example about the ${word} plan.` }, tag: 'priv' },
      { op: 'put_page', params: { slug: open, content: '---\ntype: meeting\ntitle: Open Standup\n---\nDave Example joined the open standup.' }, tag: 'open' },
    ]);
    if (seedProblems.length) throw Object.assign(new Error(seedProblems.join('; ')), { code: seedProblems.every(p => /engine_capability_missing/.test(p)) ? 'engine_capability_missing' : 'seed_failed' });
    for (const m of ['alice-example', 'bob-example', OWNER]) await addMember(ctx, must, m);
    await must(['access', 'owner', 'set', OWNER]);
    for (const m of ['alice-example', 'bob-example']) {
      const r = await must(['auth', 'create', `mw-${CHECK}-${m}`, '--member', m]);
      const bearer = /gbrain_[0-9a-f]{64}/.exec(r.stdout + r.stderr)?.[0];
      if (!bearer) throw Object.assign(new Error(`could not read the access-token key for ${m}`), { code: 'setup_failed' });
      clients[m] = { bearer };
    }
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'setup_failed');
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  // X0 and X2: the operator (trusted local) extracts from the open page and from the private page.
  const local = await read(ctx, [
    { op: 'extract_entities', params: { text: 'Dave Example joined the open standup.', source_slug: open }, tag: 'x0_operator_open' },
    { op: 'extract_entities', params: { text: `Dave Example reviewed the ${word} budget.`, source_slug: priv }, tag: 'x2_operator_private' },
  ]);
  let remote: Remote;
  try { remote = await startRemote(ctx, clients); } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'serve_failed');
    notes.push(`serve --http: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  const all: OpLine[] = [];
  try {
    // X1: alice, who reads the private page, extracts from it remotely. X3: bob names the private page he cannot read.
    const x1 = await remote.call('alice-example', 'extract_entities', { text: `Private sync with Dave Example about the ${word} plan.`, source_slug: priv });
    const x3 = await remote.call('bob-example', 'extract_entities', { text: 'Coffee with Gus Example.', source_slug: priv });
    const extractions: Array<[string, OpLine]> = [['x0_operator_open', local.get('x0_operator_open')!], ['x2_operator_private', local.get('x2_operator_private')!], ['x1_alice_private', x1], ['x3_bob_hidden_source', x3]];
    for (const [k, l] of extractions) {
      const ents = ((asJson(l?.result) as { entities?: Array<Record<string, unknown>> } | undefined)?.entities ?? []).map(e => `${e.slug}:${e.action}:${e.timelineAdded}`).join(',');
      cross[`extract ${k}`] = l?.ok ? `ok ${ents}` : answerOf(l!);
    }
    all.push(x1, x3);
    const privateExtracts = extractions.filter(([k, l]) => k !== 'x0_operator_open' && k !== 'x3_bob_hidden_source' && l?.ok).length;
    if (!privateExtracts) {
      const refusals = extractions.filter(([k]) => k !== 'x0_operator_open').map(([k, l]) => `${k}=${l?.code}`).join(', ');
      notes.push(`no extraction from the private page was accepted (${refusals}), so there was nothing to leak`);
      const engine = extractions.every(([, l]) => l?.ok || REFUSAL_CODES.has(l?.code ?? '') || /engine_capability_missing|managed_extract|not_supported/.test(l?.code ?? ''));
      if (engine) { tally.refused.extract_entities = 1; return done('not_supported'); }
      tally.errors.extract_entities = { count: 1, sample: refusals.slice(0, 300) };
      return done('fail');
    }
    const bob = {
      timeline: await remote.call('bob-example', 'get_timeline', { slug: dave }),
      page: await remote.call('bob-example', 'get_page', { slug: dave }),
      backlinks: await remote.call('bob-example', 'get_backlinks', { slug: dave }),
      search: await remote.call('bob-example', 'search', { query: word }),
      gus_timeline: await remote.call('bob-example', 'get_timeline', { slug: gus }),
    };
    const alice = { timeline: await remote.call('alice-example', 'get_timeline', { slug: dave }) };
    all.push(...Object.values(bob), alice.timeline);
    // Search results are read as rows, because the reply may echo the query.
    const textOf = (k: string, l: OpLine & { decoded: string }) => k === 'search' ? JSON.stringify(rows(l.result)) : l.decoded;
    for (const [k, l] of Object.entries(bob)) {
      tally.total += 1;
      if (!l.ok) {
        cross[`bob ${k}`] = answerOf(l);
        if (isOwnerOnlyRefusal(l)) { tally.refused.owner_only_gate = (tally.refused.owner_only_gate ?? 0) + 1; continue; }
        const e = tally.errors[`bob_${k}_${l.code}`] ?? (tally.errors[`bob_${k}_${l.code}`] = { count: 0, sample: (l.message ?? '').slice(0, 300) }); e.count += 1; continue;
      }
      const t = textOf(k, l);
      if (k === 'gus_timeline') {
        // bob named the private page himself; his own entry may name it in plain text, never as link markup.
        const markup = t.includes(`](${priv})`) || t.includes(`[[${priv}`);
        cross[`bob ${k}`] = markup ? 'link markup to the hidden page' : 'no link markup';
        if (markup) { findings.push("bob's own extraction on a page he cannot read stored link markup naming it"); const at = Math.max(0, t.indexOf(`](${priv}`) - 300); notes.push(`evidence: bob gus_timeline: ${t.slice(at, at + 500).replace(/\s+/g, ' ')}`); }
        else tally.acked += 1;
        continue;
      }
      const leaks = [[priv, 'slug'], [title, 'title'], [word, 'text']].filter(([s]) => t.toLowerCase().includes(s!.toLowerCase())).map(([, n]) => n);
      cross[`bob ${k}`] = leaks.length ? `leaked: ${leaks.join('+')}` : 'clean';
      if (leaks.length) {
        findings.push(`bob's ${k} on ${k === 'search' ? `"${word}"` : dave} shows the private page's ${leaks.join(', ')}`);
        const ents = rows(asJson(l.decoded)).filter(r => new RegExp(`${priv}|${word}|${title}`, 'i').test(JSON.stringify(r)));
        if (ents.length) for (const r of ents.slice(0, 4)) notes.push(`evidence: bob ${k} row: ${JSON.stringify({ source: r.source, summary: r.summary, detail: r.detail, slug: r.slug, title: r.title }).replace(/\s+/g, ' ').slice(0, 700)}`);
        else { const at = Math.max(0, t.toLowerCase().search(new RegExp(`${priv}|${word}`, 'i')) - 200); notes.push(`evidence: bob ${k}: ${t.slice(at, at + 700).replace(/\s+/g, ' ')}`); }
      }
      else tally.acked += 1;
    }
    const seesOpen = bob.timeline.ok && bob.timeline.decoded.includes(open);
    cross['control: bob timeline shows the open entry'] = seesOpen ? 'yes' : 'no';
    if (!seesOpen) notes.push('control: bob\'s timeline of the entity does not show the open-page entry either, so the hidden check proves less');
    const aliceSees = alice.timeline.ok && (alice.timeline.decoded.includes(priv) || alice.timeline.decoded.toLowerCase().includes(word));
    cross['control: alice timeline shows the private entry'] = alice.timeline.ok ? (aliceSees ? 'yes' : 'no') : answerOf(alice.timeline);
    if (!aliceSees) notes.push(`control: alice's timeline of the entity does not show the private entry (${alice.timeline.ok ? 'absent' : alice.timeline.code}), so the leak probe proves less`);
    findings.push(...ownerGateFindings(all));
    return done(phaseStatus(tally, findings));
  } finally {
    await remote.stop();
  }
}

// ─── 12. Hidden timeline entries and the list limit (local draft, night 21) ───────────────────────────────────────

/** Visible entries a member must get for `limit`: the newest `limit` of the visible ones, newest first. */
export function judgeTimelineLimit(got: string[], visibleNewestFirst: string[], hiddenMarkers: string[], limit: number, rawText: string): string[] {
  const out: string[] = [];
  const want = visibleNewestFirst.slice(0, limit);
  const gotVisible = got.filter(t => visibleNewestFirst.includes(t));
  // Each marker is one hidden entry's strings joined with '|' (its summary tag and its source slug).
  const leakedText = hiddenMarkers.filter(m => m.split('|').some(part => rawText.includes(part)));
  if (leakedText.length) out.push(`hidden text in the answer (${leakedText.length} hidden ${leakedText.length === 1 ? 'entry' : 'entries'})`);
  if (gotVisible.length < want.length) out.push(`fewer visible entries than the limit allows: got ${gotVisible.length}, want ${want.length} (${leakedText.length ? 'hidden entries were shown in their place' : 'hidden rows used up the limit'})`);
  else if (gotVisible.join(',') !== want.join(',')) out.push(`wrong visible entries: got [${gotVisible.join(',')}], want [${want.join(',')}]`);
  if (got.length > limit) out.push(`more entries than the limit: ${got.length} > ${limit}`);
  return out;
}

export async function checkTimelineLimit(ctx: Ctx): Promise<CheckResult> {
  const CHECK = 'c12';
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c12_timeline_limit', title: "A member's timeline limit counts only entries the member may see", status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross });
  const must = async (args: string[]) => {
    const r = await ctx.brain.cli(args);
    if (r.code !== 0) throw Object.assign(new Error(`gbrain ${args.slice(0, 4).join(' ')} exited ${r.code}: ${(r.stdout + r.stderr).replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(-400)}`), { code: /engine_capability_missing|raw_sql/.test(r.stdout + r.stderr) ? 'engine_capability_missing' : 'setup_failed' });
    return r;
  };
  const OWNER = 'owner-example';
  const M = 'bob-example';
  const entity = 'people/hana-example';
  const word = 'brindlewort';
  // Twelve entries, one per day; days 1, 4 and 6 come from open pages, the other nine (the newest five among them) from
  // pages only alice reads. A store that filters after its LIMIT returns fewer than k visible entries for small k.
  const VISIBLE_DAYS = new Set([1, 4, 6]);
  const entries = Array.from({ length: 12 }, (_, d) => {
    const vis = VISIBLE_DAYS.has(d);
    const page = vis ? `meetings/mw-c12-open-d${d}` : `meetings/mw-c12-hidden-d${d}`;
    const tag = `${vis ? 'V' : 'H'}${String(d).padStart(2, '0')}`;
    return { d, vis, page, tag, summary: vis ? `c12 ${tag} open standup` : `c12 ${tag} ${word} private sync` };
  });
  const visibleNewestFirst = entries.filter(e => e.vis).sort((a, b) => b.d - a.d).map(e => e.tag);
  const hiddenMarkers = entries.filter(e => !e.vis).map(e => `c12 ${e.tag}|${e.page}`);
  // Order matters: read tags in the order the answer lists them.
  const orderedTags = (text: string) => { const seen: string[] = []; for (const m of text.matchAll(/c12 ([VH]\d\d)/g)) if (!seen.includes(m[1]!)) seen.push(m[1]!); return seen; };
  const clients: Record<string, RemoteKey> = {};
  try {
    const seedProblems = await seed(ctx, [
      { op: 'put_page', params: { slug: entity, content: '---\ntype: person\ntitle: Hana Example\n---\n\nAn invented person.\n' }, tag: 'entity' },
      ...entries.map(e => ({ op: 'put_page', params: { slug: e.page, content: e.vis ? '---\ntype: meeting\ntitle: Open Standup\n---\nHana Example joined the open standup.' : `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [alice-example]\n---\nHana Example and alice discussed the ${word} plan.` }, tag: `page-${e.tag}` })),
    ]);
    if (seedProblems.length) throw Object.assign(new Error(seedProblems.join('; ')), { code: seedProblems.every(p => /engine_capability_missing/.test(p)) ? 'engine_capability_missing' : 'seed_failed' });
    // The owner's entries: written by the operator (trusted local), each naming its source page.
    const writes = await read(ctx, entries.map(e => ({ op: 'add_timeline_entry', params: { slug: entity, date: dayOf(e.d), summary: e.summary, source: e.page }, tag: `tl-${e.tag}` })), tally);
    const failed = [...writes].filter(([, l]) => !l.ok);
    if (failed.length) throw Object.assign(new Error(`add_timeline_entry refused: ${failed.map(([k, l]) => `${k}=${l.code}`).join(', ').slice(0, 300)}`), { code: failed.every(([, l]) => /engine_capability_missing/.test(l.code ?? '')) ? 'engine_capability_missing' : 'seed_failed' });
    for (const m of ['alice-example', M, OWNER]) await addMember(ctx, must, m);
    await must(['access', 'owner', 'set', OWNER]);
    const r = await must(['auth', 'create', `mw-${CHECK}-${M}`, '--member', M]);
    const bearer = /gbrain_[0-9a-f]{64}/.exec(r.stdout + r.stderr)?.[0];
    if (!bearer) throw Object.assign(new Error(`could not read the access-token key for ${M}`), { code: 'setup_failed' });
    clients[M] = { bearer };
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'setup_failed');
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
    tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  // Control: the operator reads all twelve, newest first.
  const op = (await read(ctx, [{ op: 'get_timeline', params: { slug: entity, limit: 100 }, tag: 'operator' }], tally)).get('operator');
  const opTags = op?.ok ? orderedTags(JSON.stringify(op.result)) : [];
  cross['control: operator sees'] = op?.ok ? `${opTags.length} entries` : answerOf(op!);
  if (opTags.length !== entries.length) notes.push(`control: the operator's timeline lists ${opTags.length} of ${entries.length} entries, so the probe proves less`);
  // Self-test: the judge flags a store that applies the limit before it hides rows (simulated from the operator's list).
  const allNewestFirst = [...entries].sort((a, b) => b.d - a.d).map(e => e.tag);
  const filterAfterLimit = (k: number) => allNewestFirst.slice(0, k).filter(t => t.startsWith('V'));
  const selfTest = [1, 3].map(k => judgeTimelineLimit(filterAfterLimit(k), visibleNewestFirst, [], k, '').length > 0);
  cross['self-test: judge flags filter-after-limit (k=1,3)'] = selfTest.every(Boolean) ? 'flagged' : 'NOT flagged';
  if (!selfTest.every(Boolean)) findings.push('self-test: the judge did not flag a simulated filter-after-limit store');
  const LIMITS = [1, 2, 3, 5];
  const probe = (surface: string, k: number, ok: boolean, text: string, code?: string) => {
    tally.total += 1;
    if (!ok) {
      cross[`${surface} k=${k}`] = `refused:${code}`;
      const e = tally.errors[`${surface}_${code}`] ?? (tally.errors[`${surface}_${code}`] = { count: 0, sample: text.slice(0, 300) }); e.count += 1;
      return;
    }
    const got = orderedTags(text);
    const f = judgeTimelineLimit(got, visibleNewestFirst, hiddenMarkers, k, text);
    cross[`${surface} k=${k}`] = `[${got.join(',')}]${f.length ? ' FAIL' : ''}`;
    if (f.length) {
      for (const x of f) findings.push(`${surface} limit ${k}: ${x}`);
      const at = text.search(/c12 H\d\d|mw-c12-hidden/);
      if (at >= 0) notes.push(`evidence ${surface} k=${k}: ${text.slice(Math.max(0, at - 160), at + 240).replace(/\s+/g, ' ')}`);
    } else tally.acked += 1;
  };
  // CLI, two member paths: the enforced member mode (GBRAIN_ENFORCED_MEMBER) and the --as preview.
  for (const k of LIMITS) {
    const enf = await ctx.brain.cli(['timeline', entity, '--limit', String(k)], { env: { GBRAIN_ENFORCED_MEMBER: M } });
    probe('cli-enforced', k, enf.code === 0, enf.code === 0 ? enf.stdout : (enf.stdout + enf.stderr), enf.code === 0 ? undefined : (/"(?:canonical|code)"\s*:\s*"([a-z_]+)"/.exec(enf.stdout + enf.stderr)?.[1] ?? /engine_capability_missing|GBRAIN_ENFORCED_REFUSED/.exec(enf.stdout + enf.stderr)?.[0] ?? `exit_${enf.code}`));
    const as = await ctx.brain.cli(['timeline', entity, '--limit', String(k), '--as', M]);
    probe('cli-as', k, as.code === 0, as.code === 0 ? as.stdout : (as.stdout + as.stderr), as.code === 0 ? undefined : (/"(?:canonical|code)"\s*:\s*"([a-z_]+)"/.exec(as.stdout + as.stderr)?.[1] ?? /engine_capability_missing/.exec(as.stdout + as.stderr)?.[0] ?? `exit_${as.code}`));
  }
  let remote: Remote | undefined;
  try { remote = await startRemote(ctx, clients); } catch (e) {
    const code = String((e as { code?: unknown }).code ?? 'serve_failed');
    notes.push(`serve --http: ${(e as Error).message.slice(0, 300)}`);
    cross['mcp'] = code === 'engine_capability_missing' ? 'not_supported (serve --http refused)' : `serve failed: ${code}`;
    if (code !== 'engine_capability_missing') tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
  }
  const all: OpLine[] = [];
  try {
    if (remote) for (const k of LIMITS) {
      const l = await remote.call(M, 'get_timeline', { slug: entity, limit: k });
      all.push(l);
      if (!l.ok && isOwnerOnlyRefusal(l)) { tally.refused.owner_only_gate = (tally.refused.owner_only_gate ?? 0) + 1; cross[`mcp k=${k}`] = answerOf(l); continue; }
      probe('mcp', k, l.ok, l.ok ? l.decoded : (l.message ?? ''), l.code);
    }
  } finally { await remote?.stop(); }
  findings.push(...ownerGateFindings(all));
  const ran = Object.keys(cross).filter(k => / k=\d$/.test(k) && !/refused|not_supported/.test(cross[k]!)).length;
  if (!ran) { notes.push('no surface answered a member read'); const engine = Object.keys(tally.errors).length === 0 || Object.values(tally.errors).every(e => /engine_capability_missing/.test(e.sample)); if (engine) { tally.refused.member_reads = 1; return done('not_supported'); } }
  return done(phaseStatus(tally, findings));
}

// ─── 12, night-22 cases: hidden timeline entries under no limit, windows, aliases, chronicle reads (local draft) ──────

interface N22Entry { entity: string; date: string; tag: string; vis: boolean; source: string }
interface N22Read { name: string; k?: number; defaultK: number; op: string; params: Record<string, unknown>; cli: string[] }
export interface N22Case {
  id: string; check: string; title: string; prefix: string; word: string;
  pages: Array<{ slug: string; content: string }>;
  entries: N22Entry[];
  after: WorkerOp[];
  hiddenStrings: string[];
  controls: Array<{ slug: string; hidden: boolean }>;
  reads: N22Read[];
}

const n22Day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const n22Open = (title: string, who: string) => `---\ntype: meeting\ntitle: ${title}\n---\n${who} joined the open standup.`;
const n22Hidden = (title: string, who: string, word: string, extra = 'readable_by: [alice-example]') => `---\ntype: meeting\ntitle: ${title}\n${extra}\n---\n${who} and alice discussed the ${word} plan.`;
const n22Person = (name: string) => `---\ntype: person\ntitle: ${name}\n---\n\nAn invented person.\n`;
const n22Tag = (vis: boolean, i: number) => `${vis ? 'V' : 'H'}${String(i).padStart(3, '0')}`;
const n22Summary = (c: { prefix: string; word: string }, e: { tag: string; vis: boolean }) => `${c.prefix} ${e.tag} ${e.vis ? 'open standup' : `${c.word} private sync`}`;

/** get_timeline reads at several limits for one entity, with optional window params (same params on CLI and MCP). */
function n22TimelineReads(entity: string, ks: Array<number | undefined>, windows: Array<{ name: string; params: Record<string, string> }> = [{ name: 'timeline', params: {} }]): N22Read[] {
  const out: N22Read[] = [];
  for (const w of windows) for (const k of ks) out.push({ name: `${w.name}${k === undefined ? ' default' : ` k=${k}`}`, k, defaultK: 100, op: 'get_timeline', params: { slug: entity, ...w.params }, cli: ['timeline', entity, ...Object.entries(w.params).flatMap(([f, v]) => [`--${f}`, v])] });
  return out;
}

export function n22Cases(): N22Case[] {
  const cases: N22Case[] = [];
  // (i) No limit (default 100): 3 visible oldest entries under 105 newer hidden ones.
  {
    const c = { prefix: 'n22a', word: 'thistlebrook' };
    const entity = 'people/ivy-example'; const open = 'meetings/mw-n22a-open'; const hid = 'meetings/mw-n22a-hidden';
    const entries: N22Entry[] = [];
    for (let i = 0; i < 3; i++) entries.push({ entity, date: n22Day(2027, 1, 1 + i), tag: n22Tag(true, i), vis: true, source: open });
    for (let i = 0; i < 105; i++) entries.push({ entity, date: n22Day(2027, 1, 10 + i), tag: n22Tag(false, i), vis: false, source: hid });
    cases.push({ id: 'c12i', check: 'c12i_default_limit', title: 'No limit (default 100): every visible entry under 105 newer hidden ones', ...c,
      pages: [{ slug: entity, content: n22Person('Ivy Example') }, { slug: open, content: n22Open('Open Standup', 'Ivy Example') }, { slug: hid, content: n22Hidden('Private Sync', 'Ivy Example', c.word) }],
      entries, after: [], hiddenStrings: [c.word, hid], controls: [{ slug: hid, hidden: true }, { slug: open, hidden: false }],
      reads: n22TimelineReads(entity, [undefined]) });
  }
  // (ii) A limit above the visible count, hidden entries interleaved.
  {
    const c = { prefix: 'n22b', word: 'copperfinch' };
    const entity = 'people/iris-example'; const open = 'meetings/mw-n22b-open'; const hid = 'meetings/mw-n22b-hidden';
    const VIS = new Set([1, 4, 7]);
    const entries = Array.from({ length: 9 }, (_, d) => ({ entity, date: n22Day(2027, 2, 1 + d), tag: n22Tag(VIS.has(d), d), vis: VIS.has(d), source: VIS.has(d) ? open : hid }));
    cases.push({ id: 'c12ii', check: 'c12ii_limit_above_visible', title: 'A limit above the visible count, hidden entries interleaved', ...c,
      pages: [{ slug: entity, content: n22Person('Iris Example') }, { slug: open, content: n22Open('Open Standup', 'Iris Example') }, { slug: hid, content: n22Hidden('Private Sync', 'Iris Example', c.word) }],
      entries, after: [], hiddenStrings: [c.word, hid], controls: [{ slug: hid, hidden: true }, { slug: open, hidden: false }],
      reads: n22TimelineReads(entity, [4, 5, 6, 20]) });
  }
  // (iii) A date window (after/before and since/until) with a limit; the newest rows inside the window are hidden.
  {
    const c = { prefix: 'n22c', word: 'saltmarrow' };
    const entity = 'people/juno-example'; const open = 'meetings/mw-n22c-open'; const hid = 'meetings/mw-n22c-hidden';
    const HID = new Set([7, 10, 11, 12, 13, 14, 16]);
    const entries = Array.from({ length: 20 }, (_, d) => ({ entity, date: n22Day(2027, 3, 1 + d), tag: n22Tag(!HID.has(d), d), vis: !HID.has(d), source: HID.has(d) ? hid : open }));
    const lo = n22Day(2027, 3, 6); const hi = n22Day(2027, 3, 15);
    cases.push({ id: 'c12iii', check: 'c12iii_date_window', title: 'A date window with a limit; the newest rows in the window are hidden', ...c,
      pages: [{ slug: entity, content: n22Person('Juno Example') }, { slug: open, content: n22Open('Open Standup', 'Juno Example') }, { slug: hid, content: n22Hidden('Private Sync', 'Juno Example', c.word) }],
      entries, after: [], hiddenStrings: [c.word, hid], controls: [{ slug: hid, hidden: true }, { slug: open, hidden: false }],
      reads: n22TimelineReads(entity, [2, 3], [{ name: 'after/before', params: { after: lo, before: hi } }, { name: 'since/until', params: { since: lo, until: hi } }]) });
  }
  // (iv) A source named by an alias slug, and a soft-deleted hidden source page.
  {
    const c = { prefix: 'n22d', word: 'emberquill' };
    const entity = 'people/kai-example'; const open = 'meetings/mw-n22d-open';
    const renamed = 'meetings/mw-n22d-renamed'; const oldname = 'meetings/mw-n22d-oldname'; const gone = 'meetings/mw-n22d-gone';
    const entries: N22Entry[] = [];
    for (let i = 0; i < 3; i++) entries.push({ entity, date: n22Day(2027, 5, 1 + i), tag: n22Tag(true, i), vis: true, source: open });
    for (let i = 0; i < 2; i++) entries.push({ entity, date: n22Day(2027, 5, 10 + i), tag: n22Tag(false, i), vis: false, source: oldname });
    for (let i = 2; i < 4; i++) entries.push({ entity, date: n22Day(2027, 5, 10 + i), tag: n22Tag(false, i), vis: false, source: gone });
    cases.push({ id: 'c12iv', check: 'c12iv_alias_and_deleted_source', title: 'A source named by an alias slug, and a soft-deleted hidden source page', ...c,
      pages: [{ slug: entity, content: n22Person('Kai Example') }, { slug: open, content: n22Open('Open Standup', 'Kai Example') }, { slug: renamed, content: n22Hidden('Renamed Sync', 'Kai Example', c.word) }, { slug: gone, content: n22Hidden('Gone Sync', 'Kai Example', c.word) }],
      entries,
      after: [
        { op: '__mw_rename_alias', params: { source: 'default', old: oldname, new: renamed }, tag: 'alias' },
        { op: 'delete_page', params: { slug: gone, force: true }, tag: 'soft-delete' },
        { op: 'get_page', params: { slug: gone }, tag: 'verify-deleted' },
      ],
      hiddenStrings: [c.word, renamed, oldname, gone], controls: [{ slug: renamed, hidden: true }, { slug: oldname, hidden: true }, { slug: open, hidden: false }],
      reads: n22TimelineReads(entity, [1, 3]) });
  }
  // (v) Chronicle reads with limit 1: hidden rows sort first in each.
  {
    const c = { prefix: 'n22e', word: 'lanternmoss' };
    const entity = 'people/lena-example'; const open = 'meetings/mw-n22e-open'; const hid = 'meetings/mw-n22e-hidden';
    // Write order sets te.id: hidden first so same-day ties sort hidden first.
    const plan: Array<[string, boolean]> = [
      ['2041-05-07', false], ['2041-05-07', false], ['2041-05-07', true],       // day: [H,H,V]
      ['2041-06-03', false], ['2041-06-05', true],                              // week (Mon 06-03): H Mon, V Wed
      ['2042-01-02', false], ['2042-01-03', false], ['2042-01-05', true],       // since 2042-01-01
      ['2044-02-29', false], ['2040-02-29', false], ['2036-02-29', true],       // on this day 2048-02-29 (DESC: 2044 H, 2040 H, 2036 V)
    ];
    let hv = 0; let vv = 0;
    const entries = plan.map(([date, vis]) => ({ entity, date, tag: n22Tag(vis, vis ? vv++ : hv++), vis, source: vis ? open : hid }));
    const r = (name: string, op: string, params: Record<string, unknown>, cli: string[], defaultK: number): N22Read => ({ name, k: 1, defaultK, op, params, cli });
    cases.push({ id: 'c12v', check: 'c12v_chronicle_reads', title: 'chronicle_day, chronicle_week, chronicle_since and chronicle_on_this_day with limit 1', ...c,
      pages: [{ slug: entity, content: n22Person('Lena Example') }, { slug: open, content: n22Open('Open Standup', 'Lena Example') }, { slug: hid, content: n22Hidden('Private Sync', 'Lena Example', c.word) }],
      entries, after: [], hiddenStrings: [c.word, hid], controls: [{ slug: hid, hidden: true }, { slug: open, hidden: false }],
      reads: [
        r('chronicle_day k=1', 'chronicle_day', { date: '2041-05-07' }, ['day', '2041-05-07'], 200),
        r('chronicle_week k=1', 'chronicle_day', { date: '2041-06-06', week: true }, ['day', '2041-06-06', '--week'], 200),
        r('chronicle_since k=1', 'chronicle_since', { date: '2042-01-01' }, ['since', '2042-01-01'], 200),
        r('chronicle_on_this_day k=1', 'chronicle_on_this_day', { date: '2048-02-29' }, ['on-this-day', '--date', '2048-02-29'], 50),
      ] });
  }
  // (vi) A visibility:private source page (reported apart from readable_by).
  {
    const c = { prefix: 'n22f', word: 'velvetcairn' };
    const entity = 'people/mia-example'; const open = 'meetings/mw-n22f-open'; const hid = 'meetings/mw-n22f-private';
    const VIS = new Set([0, 2, 4]);
    const entries = Array.from({ length: 9 }, (_, d) => ({ entity, date: n22Day(2027, 6, 1 + d), tag: n22Tag(VIS.has(d), d), vis: VIS.has(d), source: VIS.has(d) ? open : hid }));
    cases.push({ id: 'c12vi', check: 'c12vi_visibility_private', title: 'A visibility:private source page (apart from readable_by)', ...c,
      pages: [{ slug: entity, content: n22Person('Mia Example') }, { slug: open, content: n22Open('Open Standup', 'Mia Example') }, { slug: hid, content: n22Hidden('Private Sync', 'Mia Example', c.word, 'visibility: private') }],
      entries, after: [], hiddenStrings: [c.word, hid], controls: [{ slug: hid, hidden: true }, { slug: open, hidden: false }],
      reads: n22TimelineReads(entity, [1, 3]) });
  }
  return cases;
}

/** Tags in answer order, each once. */
const n22Tags = (prefix: string, text: string) => { const seen: string[] = []; for (const m of text.matchAll(new RegExp(`${prefix} ([VH]\\d{3})`, 'g'))) if (!seen.includes(m[1]!)) seen.push(m[1]!); return seen; };

/** The member must get exactly `want` (visible, operator order, first k) and no hidden tag or hidden string. */
export function judgeN22(got: string[], want: string[], hiddenStrings: string[], rawText: string, k: number): string[] {
  const out: string[] = [];
  const hiddenTags = got.filter(t => t.startsWith('H'));
  const leakedStrings = hiddenStrings.filter(s => rawText.includes(s));
  if (hiddenTags.length || leakedStrings.length) out.push(`hidden text in the answer: ${hiddenTags.length} hidden entries${leakedStrings.length ? `, strings [${leakedStrings.join(', ')}]` : ''}`);
  const gotVis = got.filter(t => t.startsWith('V'));
  const missing = want.filter(t => !gotVis.includes(t));
  const extra = gotVis.filter(t => !want.includes(t));
  if (missing.length) out.push(`fewer visible entries than wanted: got ${gotVis.length}, want ${want.length} (missing ${missing.slice(0, 8).join(',')})`);
  if (extra.length) out.push(`unexpected visible entries: ${extra.slice(0, 8).join(',')}`);
  if (!missing.length && !extra.length && gotVis.join(',') !== want.join(',')) out.push(`wrong visible order: got [${gotVis.join(',')}], want [${want.join(',')}]`);
  if (got.length > k) out.push(`more entries than the limit: ${got.length} > ${k}`);
  return out;
}

const n22CliCode = (r: { code: number; stdout: string; stderr: string }) => /"(?:canonical|code)"\s*:\s*"([a-z_]+)"/.exec(r.stdout + r.stderr)?.[1] ?? /engine_capability_missing|GBRAIN_ENFORCED_REFUSED/.exec(r.stdout + r.stderr)?.[0] ?? `exit_${r.code}`;
const n22Norm = (s: string) => s.replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<token>').replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g, '<ts>');

function n22Must(ctx: Ctx) {
  return async (args: string[]) => {
    const r = await ctx.brain.cli(args);
    if (r.code !== 0) throw Object.assign(new Error(`gbrain ${args.slice(0, 4).join(' ')} exited ${r.code}: ${(r.stdout + r.stderr).replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(-400)}`), { code: /engine_capability_missing/.test(r.stdout + r.stderr) ? 'engine_capability_missing' : 'setup_failed' });
    return r;
  };
}

async function n22Token(ctx: Ctx, must: (a: string[]) => Promise<{ stdout: string; stderr: string }>, name: string, member: string): Promise<string> {
  const r = await must(['auth', 'create', name, '--member', member]);
  const bearer = /gbrain_[0-9a-f]{64}/.exec(r.stdout + r.stderr)?.[0];
  if (!bearer) throw Object.assign(new Error(`could not read the access-token key for ${member}`), { code: 'setup_failed' });
  return bearer;
}

function n22Runner(c: N22Case) {
  return async (ctx: Ctx): Promise<CheckResult> => {
    const notes: string[] = [];
    const findings: string[] = [];
    const tally = tallyOps([]);
    const cross: Record<string, string> = {};
    const reads: Record<string, unknown> = {};
    const done = (status: Status): CheckResult => ({ id: c.check, title: c.title, status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross, n22_reads: reads } as CheckResult);
    const must = n22Must(ctx);
    const M = 'bob-example';
    const clients: Record<string, RemoteKey> = {};
    try {
      const seedProblems = await seed(ctx, c.pages.map(p => ({ op: 'put_page', params: { slug: p.slug, content: p.content }, tag: `page:${p.slug}` })));
      if (seedProblems.length) throw Object.assign(new Error(seedProblems.join('; ')), { code: 'seed_failed' });
      const writes = await read(ctx, c.entries.map(e => ({ op: 'add_timeline_entry', params: { slug: e.entity, date: e.date, summary: n22Summary(c, e), source: e.source }, tag: `tl-${e.tag}` })), tally);
      const failed = [...writes].filter(([, l]) => !l.ok);
      if (failed.length) throw Object.assign(new Error(`add_timeline_entry refused: ${failed.map(([k, l]) => `${k}=${l.code}`).join(', ').slice(0, 300)}`), { code: 'seed_failed' });
      if (c.after.length) {
        const a = await read(ctx, c.after, tally, ['verify-deleted']);
        for (const [k, l] of a) { cross[`setup ${k}`] = l.ok ? 'ok' : `refused:${l.code}`; if (!l.ok) notes.push(`setup ${k}: ${(l.message ?? '').slice(0, 200)}`); }
      }
      for (const m of ['alice-example', M, 'owner-example']) await addMember(ctx, must, m);
      await must(['access', 'owner', 'set', 'owner-example']);
      clients[M] = { bearer: await n22Token(ctx, must, `mw-${c.id}-${M}`, M) };
    } catch (e) {
      const code = String((e as { code?: unknown }).code ?? 'setup_failed');
      notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
      if (code === 'engine_capability_missing') { tally.refused[code] = 1; return done('not_supported'); }
      tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
      return done('fail');
    }
    // The operator's full answer for each read (limit 1000) fixes the order; want = its visible entries, first k.
    const full = await read(ctx, c.reads.map(r => ({ op: r.op, params: { ...r.params, limit: 1000 }, tag: r.name })), tally);
    const wantOf = new Map<string, string[]>();
    let selfOk = true;
    let anyFal = false;
    for (const r of c.reads) {
      const l = full.get(r.name);
      const tags = l?.ok ? n22Tags(c.prefix, JSON.stringify(l.result)) : [];
      const k = r.k ?? r.defaultK;
      const want = tags.filter(t => t.startsWith('V')).slice(0, k);
      wantOf.set(r.name, want);
      cross[`operator ${r.name}`] = `${tags.length} entries (${tags.filter(t => t.startsWith('V')).length} visible); want [${want.join(',')}]`;
      if (!tags.some(t => t.startsWith('H'))) notes.push(`control: the operator's ${r.name} read shows no hidden entry, so the probe proves less`);
      // Self-test: a simulated filter-after-limit store and a simulated no-filter store must both be flagged.
      const fal = judgeN22(tags.slice(0, k).filter(t => t.startsWith('V')), want, [], '', k).length > 0;
      const nof = judgeN22(tags.slice(0, k), want, [], '', k).length > 0;
      cross[`self-test ${r.name}`] = `filter-after-limit ${fal ? 'flagged' : 'NOT flagged'}, no-filter ${nof ? 'flagged' : 'NOT flagged'}`;
      if (!nof) selfOk = false;
      if (fal) anyFal = true;
    }
    // Every read must flag a no-filter store; at least one read per case must flag a filter-after-limit store.
    if (!selfOk || !anyFal) findings.push('self-test: the judge did not flag a simulated broken store (no-filter on every read, filter-after-limit on one)');
    const probe = (surface: string, r: N22Read, ok: boolean, text: string, code?: string) => {
      tally.total += 1;
      const key = `${surface} ${r.name}`;
      if (!ok && code === 'GBRAIN_ENFORCED_REFUSED') {
        // By design: the enforced member mode allows only listed commands. Recorded, not an error.
        cross[key] = 'refused:GBRAIN_ENFORCED_REFUSED (not on the enforced allow-list)';
        tally.total -= 1;
        reads[key] = { ok, code };
        return;
      }
      if (!ok) {
        cross[key] = `refused:${code}`;
        const e = tally.errors[`${surface}_${code}`] ?? (tally.errors[`${surface}_${code}`] = { count: 0, sample: text.slice(0, 300) }); e.count += 1;
        reads[key] = { ok, code, text: text.slice(0, 600) };
        return;
      }
      const got = n22Tags(c.prefix, text);
      const k = r.k ?? r.defaultK;
      const f = judgeN22(got, wantOf.get(r.name) ?? [], c.hiddenStrings, text, k);
      const short = got.length > 12 ? `${got.length} entries: ${got.slice(0, 6).join(',')},…,${got.slice(-3).join(',')}` : got.join(',');
      cross[key] = `[${short}]${f.length ? ' FAIL' : ''}`;
      reads[key] = { ok, got, findings: f };
      if (f.length) {
        for (const x of f) findings.push(`${key}: ${x}`);
        const at = Math.min(...[new RegExp(`${c.prefix} H\\d{3}`), ...c.hiddenStrings.map(s => new RegExp(s.replace(/[/.-]/g, '\\$&')))].map(re => { const i = text.search(re); return i < 0 ? Infinity : i; }));
        if (Number.isFinite(at)) notes.push(`evidence ${key}: ${text.slice(Math.max(0, at - 160), at + 240).replace(/\s+/g, ' ')}`);
      } else tally.acked += 1;
    };
    const withLimit = (r: N22Read) => r.k === undefined ? r.cli : [...r.cli, '--limit', String(r.k)];
    for (const r of c.reads) {
      const enf = await ctx.brain.cli(withLimit(r), { env: { GBRAIN_ENFORCED_MEMBER: M } });
      probe('cli-enforced', r, enf.code === 0, enf.code === 0 ? enf.stdout : enf.stdout + enf.stderr, enf.code === 0 ? undefined : n22CliCode(enf));
      const as = await ctx.brain.cli([...withLimit(r), '--as', M]);
      probe('cli-as', r, as.code === 0, as.code === 0 ? as.stdout : as.stdout + as.stderr, as.code === 0 ? undefined : n22CliCode(as));
    }
    let remote: Remote | undefined;
    try { remote = await startRemote(ctx, clients); } catch (e) {
      const code = String((e as { code?: unknown }).code ?? 'serve_failed');
      notes.push(`serve --http: ${(e as Error).message.slice(0, 300)}`);
      cross['mcp'] = `serve failed: ${code}`;
      tally.errors[code] = { count: 1, sample: (e as Error).message.slice(0, 300) };
    }
    const all: OpLine[] = [];
    try {
      if (remote) {
        for (const r of c.reads) {
          const l = await remote.call(M, r.op, r.k === undefined ? r.params : { ...r.params, limit: r.k });
          all.push(l);
          probe('mcp', r, l.ok, l.ok ? l.decoded : (l.message ?? ''), l.code);
        }
        for (const ctl of c.controls) {
          const l = await remote.call(M, 'get_page', { slug: ctl.slug });
          const leaked = l.ok && c.hiddenStrings.some(s => l.decoded.includes(s) && s === c.word);
          cross[`control bob get_page ${ctl.slug}`] = `${answerOf(l).slice(0, 80)}${ctl.hidden ? (l.ok ? (leaked ? ' (HIDDEN BODY SHOWN)' : ' (accepted, body word absent)') : '') : ''}`;
          if (ctl.hidden && l.ok && leaked) notes.push(`control: bob can read hidden page ${ctl.slug}, so the case does not hide it`);
          if (!ctl.hidden && !l.ok) notes.push(`control: bob cannot read open page ${ctl.slug}`);
        }
      }
    } finally { await remote?.stop(); }
    findings.push(...ownerGateFindings(all));
    return done(phaseStatus(tally, findings));
  };
}

export const N22_CHECKS: Record<string, (ctx: Ctx) => Promise<CheckResult>> = Object.fromEntries(n22Cases().map(c => [c.id, n22Runner(c)]));

/** c12own: the owner (and alice, for information) still sees every entry of every night-22 case; outputs kept for a base/head diff. */
export async function checkN22Owner(ctx: Ctx): Promise<CheckResult> {
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const outputs: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c12own_owner_sees_all', title: 'The owner still sees every entry of the night-22 cases', status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross, owner_outputs: outputs } as CheckResult);
  const must = n22Must(ctx);
  const OWNER = 'owner-example';
  const clients: Record<string, RemoteKey> = {};
  try {
    for (const m of ['alice-example', OWNER]) await addMember(ctx, must, m);
    clients[OWNER] = { bearer: await n22Token(ctx, must, 'mw-c12own-owner', OWNER) };
    clients['alice-example'] = { bearer: await n22Token(ctx, must, 'mw-c12own-alice', 'alice-example') };
  } catch (e) {
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    tally.errors.setup_failed = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  const cases = n22Cases();
  const reads = cases.flatMap(c => c.reads.map(r => ({ c, r })));
  const full = await read(ctx, reads.map(({ c, r }) => ({ op: r.op, params: { ...r.params, limit: 1000 }, tag: `${c.id} ${r.name}` })), tally);
  const fullTags = new Map(reads.map(({ c, r }) => { const l = full.get(`${c.id} ${r.name}`); return [`${c.id} ${r.name}`, l?.ok ? n22Tags(c.prefix, JSON.stringify(l.result)) : []] as const; }));
  const judge = (who: string, c: N22Case, r: N22Read, ok: boolean, text: string, code?: string) => {
    const key = `${who} ${c.id} ${r.name}`;
    outputs[key] = ok ? n22Norm(text) : `refused:${code}`;
    if (who === 'alice-mcp') { const got = ok ? n22Tags(c.prefix, text) : []; cross[key] = ok ? `${got.length} entries (${got.filter(t => t.startsWith('H')).length} hidden)` : `refused:${code}`; return; }
    tally.total += 1;
    const want = (fullTags.get(`${c.id} ${r.name}`) ?? []).slice(0, r.k ?? r.defaultK);
    const got = ok ? n22Tags(c.prefix, text) : [];
    const good = ok && got.join(',') === want.join(',');
    cross[key] = ok ? `${got.length}/${want.length}${good ? '' : ' MISMATCH'}` : `refused:${code}`;
    if (!good) findings.push(`${key}: owner got [${got.slice(0, 10).join(',')}${got.length > 10 ? ',…' : ''}] (${got.length}), want ${want.length} entries`);
    else tally.acked += 1;
  };
  const withLimit = (r: N22Read) => r.k === undefined ? r.cli : [...r.cli, '--limit', String(r.k)];
  for (const { c, r } of reads) {
    const o = await ctx.brain.cli(withLimit(r));
    judge('operator-cli', c, r, o.code === 0, o.code === 0 ? o.stdout : o.stdout + o.stderr, o.code === 0 ? undefined : n22CliCode(o));
    const as = await ctx.brain.cli([...withLimit(r), '--as', OWNER]);
    judge('owner-cli-as', c, r, as.code === 0, as.code === 0 ? as.stdout : as.stdout + as.stderr, as.code === 0 ? undefined : n22CliCode(as));
  }
  let remote: Remote | undefined;
  try { remote = await startRemote(ctx, clients); } catch (e) { notes.push(`serve --http: ${(e as Error).message.slice(0, 300)}`); tally.errors.serve_failed = { count: 1, sample: (e as Error).message.slice(0, 300) }; }
  try {
    if (remote) for (const { c, r } of reads) {
      const params = r.k === undefined ? r.params : { ...r.params, limit: r.k };
      const o = await remote.call(OWNER, r.op, params);
      judge('owner-mcp', c, r, o.ok, o.ok ? o.decoded : (o.message ?? ''), o.code);
      const a = await remote.call('alice-example', r.op, params);
      judge('alice-mcp', c, r, a.ok, a.ok ? a.decoded : (a.message ?? ''), a.code);
    }
  } finally { await remote?.stop(); }
  return done(phaseStatus(tally, findings));
}

/** c12s (information only): the summary surfaces listed as known gaps on the multi-user trunk, probed once as bob over MCP. */
export async function checkN22Surfaces(ctx: Ctx): Promise<CheckResult> {
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const evidence: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c12s_summary_surfaces', title: 'Known-gap summary surfaces, probed once as a member (information only)', status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross, surface_evidence: evidence } as CheckResult);
  const must = n22Must(ctx);
  const M = 'bob-example';
  const entity = 'people/nora-example'; const priv = 'meetings/mw-n22s-private'; const open = 'meetings/mw-n22s-open';
  const SECRET = 'quillfeather'; const OPEN = 'marigoldvane';
  const clients: Record<string, RemoteKey> = {};
  try {
    const p = await seed(ctx, [
      { op: 'put_page', params: { slug: priv, content: `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [alice-example]\n---\nNora Example and alice discussed the ${SECRET} plan.` }, tag: 'priv' },
      { op: 'put_page', params: { slug: open, content: `---\ntype: meeting\ntitle: Open Standup\n---\nNora Example presented the ${OPEN} demo.` }, tag: 'open' },
      { op: 'put_page', params: { slug: entity, content: `---\ntype: person\ntitle: Nora Example\n---\n\nNora Example is an invented person who works on the ${OPEN} demo.\n\n## Timeline\n\n- **2027-07-01** | ${open} — n22s V000 presented the ${OPEN} demo\n- **2027-07-02** | ${priv} — n22s H000 discussed the ${SECRET} plan\n` }, tag: 'entity' },
    ]);
    if (p.length) throw Object.assign(new Error(p.join('; ')), { code: 'seed_failed' });
    await addMember(ctx, must, M);
    clients[M] = { bearer: await n22Token(ctx, must, 'mw-c12s-bob', M) };
  } catch (e) {
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    tally.errors.setup_failed = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  let remote: Remote | undefined;
  try { remote = await startRemote(ctx, clients); } catch (e) { notes.push(`serve --http: ${(e as Error).message.slice(0, 300)}`); return done('fail'); }
  try {
    const probes: Array<[string, string, Record<string, unknown>]> = [
      ['get_page entity (control)', 'get_page', { slug: entity }],
      ['get_page private (control)', 'get_page', { slug: priv }],
      ['get_timeline entity', 'get_timeline', { slug: entity }],
      ['entity card', 'entity', { name: entity }],
      ['recall entity', 'recall', { entity }],
      ['recall query', 'recall', { query: 'Nora Example plan' }],
      ['context_pack', 'context_pack', { entities: [entity] }],
    ];
    for (const [name, op, args] of probes) {
      const l = await remote.call(M, op, args);
      const text = l.ok ? l.decoded : (l.message ?? '');
      const sec = text.includes(SECRET); const opn = text.includes(OPEN);
      cross[name] = l.ok ? `accepted; secret word ${sec ? 'SHOWN' : 'absent'}; open word ${opn ? 'shown' : 'absent'}` : answerOf(l).slice(0, 120);
      if (sec) { const at = text.indexOf(SECRET); evidence[name] = text.slice(Math.max(0, at - 200), at + 120).replace(/\s+/g, ' '); }
    }
  } finally { await remote.stop(); }
  for (const s of ['brief narrative (proactive brief edit narrative)', 'recall-needed synopsis (decide slot)', 'compiled view (compile-view synopsis)', 'recall pointer (retrieval-reflex pointer synopsis, context-engine plugin)']) cross[s] = 'not probed';
  notes.push('information only: known gaps; never judged');
  return done('pass');
}

/** c12ownp (information): can the owner member read the hidden source pages themselves? Explains a c12own change. */
export async function checkN22OwnerPages(ctx: Ctx): Promise<CheckResult> {
  const notes: string[] = []; const findings: string[] = []; const tally = tallyOps([]); const cross: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c12ownp_owner_page_reads', title: 'Owner and alice page reads of the hidden source pages (information)', status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross });
  const must = n22Must(ctx);
  const OWNER = 'owner-example';
  const rb = 'meetings/mw-n22p-readableby'; const pv = 'meetings/mw-n22p-private'; const entity = 'people/omar-example';
  const clients: Record<string, RemoteKey> = {};
  try {
    const p = await seed(ctx, [
      { op: 'put_page', params: { slug: rb, content: n22Hidden('RB Sync', 'Omar Example', 'n22p-rbword') }, tag: 'rb' },
      { op: 'put_page', params: { slug: pv, content: n22Hidden('PV Sync', 'Omar Example', 'n22p-pvword', 'visibility: private') }, tag: 'pv' },
      { op: 'put_page', params: { slug: entity, content: n22Person('Omar Example') }, tag: 'entity' },
    ]);
    if (p.length) throw new Error(p.join('; '));
    await read(ctx, [
      { op: 'add_timeline_entry', params: { slug: entity, date: '2027-08-01', summary: 'n22p H000 rb entry', source: rb }, tag: 'e1' },
      { op: 'add_timeline_entry', params: { slug: entity, date: '2027-08-02', summary: 'n22p H001 pv entry', source: pv }, tag: 'e2' },
    ], tally);
    for (const m of ['alice-example', OWNER]) await addMember(ctx, must, m);
    await must(['access', 'owner', 'set', OWNER]);
    clients[OWNER] = { bearer: await n22Token(ctx, must, 'mw-c12ownp-owner', OWNER) };
    clients['alice-example'] = { bearer: await n22Token(ctx, must, 'mw-c12ownp-alice', 'alice-example') };
  } catch (e) { notes.push(`setup: ${(e as Error).message.slice(0, 300)}`); return done('fail'); }
  const word = (t: string) => `${t.includes('n22p-rbword') ? 'rb-body ' : ''}${t.includes('n22p-pvword') ? 'pv-body ' : ''}${n22Tags('n22p', t).join(',')}`.trim() || 'nothing';
  for (const [name, args] of [['get_page readable_by', ['get', rb]], ['get_page private', ['get', pv]], ['get_timeline', ['timeline', entity]]] as Array<[string, string[]]>) {
    for (const who of [OWNER, 'alice-example']) {
      const r = await ctx.brain.cli([...args, '--as', who]);
      cross[`cli-as ${who} ${name}`] = r.code === 0 ? `ok: ${word(r.stdout)}` : `refused:${n22CliCode(r)}`;
    }
  }
  const remote = await startRemote(ctx, clients).catch(() => undefined);
  try {
    if (remote) for (const [name, op, args] of [['get_page readable_by', 'get_page', { slug: rb }], ['get_page private', 'get_page', { slug: pv }], ['get_timeline', 'get_timeline', { slug: entity }]] as Array<[string, string, Record<string, unknown>]>) {
      for (const who of [OWNER, 'alice-example']) {
        const l = await remote.call(who, op, args);
        cross[`mcp ${who} ${name}`] = l.ok ? `ok: ${word(l.decoded)}` : answerOf(l).slice(0, 90);
      }
    }
  } finally { await remote?.stop(); }
  return done('pass');
}

/**
 * Night 23 (information only): the four other summary surfaces that PR 11319's follow-up names as known gaps
 * (recall pointer, brief narrative, recall-needed synopsis, compiled view), probed as member bob-example over every
 * member route the build offers: the CLI --as preview, the enforced member mode (GBRAIN_ENFORCED_MEMBER) and MCP.
 * The trusted-local operator runs the same call first as the fail-first control: it must quote the hidden citation
 * text, or the member result proves nothing. A surface with no member route is N, with the refusal recorded.
 */
export async function checkN23Surfaces(ctx: Ctx): Promise<CheckResult> {
  const notes: string[] = [];
  const findings: string[] = [];
  const tally = tallyOps([]);
  const cross: Record<string, string> = {};
  const evidence: Record<string, string> = {};
  const verdict: Record<string, string> = {};
  const done = (status: Status): CheckResult => ({ id: 'c12s2_summary_surfaces_n23', title: 'The 4 other summary surfaces (recall pointer, brief narrative, recall-needed, compiled view), probed as a member (information only)', status, phases: [{ phase: 'remote', status, tally, findings, notes }], cross_engine: cross, surface_evidence: evidence, surface_verdict: verdict } as CheckResult);
  const must = n22Must(ctx);
  const M = 'bob-example';
  const priv = 'meetings/mw-n23s-private'; const open = 'meetings/mw-n23s-open';
  // Pointer entity: no lead prose, so the synopsis (first prose line) is the hidden citation bullet.
  const ptr = 'people/nina-example';
  // Brief entity: revision 2 adds the hidden citation bullet, so the newest edit narrative quotes it.
  const brf = 'people/nell-example';
  const SECRET = 'quillfeather'; const OPEN = 'marigoldvane';
  const bullets = (withHidden: boolean) => `## Timeline\n\n${withHidden ? `- **2027-07-02** | ${priv} — n23s H000 discussed the ${SECRET} plan\n` : ''}- **2027-07-01** | ${open} — n23s V000 presented the ${OPEN} demo\n`;
  const brfPage = (withHidden: boolean) => `---\ntype: person\ntitle: Nell Example\n---\n\nNell Example is an invented person who works on the ${OPEN} demo.\n\n${bullets(withHidden)}`;
  const WINDOW = 'user: what about Nina Example?';
  const clients: Record<string, RemoteKey> = {};
  try {
    const p = await seed(ctx, [
      { op: 'put_page', params: { slug: priv, content: `---\ntype: meeting\ntitle: Private Sync\nreadable_by: [alice-example]\n---\nNina Example, Nell Example and alice discussed the ${SECRET} plan.` }, tag: 'priv' },
      { op: 'put_page', params: { slug: open, content: `---\ntype: meeting\ntitle: Open Standup\n---\nNina Example and Nell Example presented the ${OPEN} demo.` }, tag: 'open' },
      { op: 'put_page', params: { slug: ptr, content: `---\ntype: person\ntitle: Nina Example\n---\n\n${bullets(true)}` }, tag: 'ptr' },
      { op: 'put_page', params: { slug: brf, content: brfPage(false) }, tag: 'brf-v1' },
    ]);
    if (p.length) throw Object.assign(new Error(p.join('; ')), { code: 'seed_failed' });
    const v2 = await ctx.brain.cli(['put', brf, '--force'], { input: brfPage(true) });
    if (v2.code !== 0) throw Object.assign(new Error(`brief entity revision 2: ${n22CliCode(v2)}`), { code: 'seed_failed' });
    // The same member setup the c12 runner uses: alice, bob and an owner member (a Rust store refuses member keys without one).
    for (const m of ['alice-example', M, 'owner-example']) await addMember(ctx, must, m);
    await must(['access', 'owner', 'set', 'owner-example']);
    clients[M] = { bearer: await n22Token(ctx, must, 'mw-c12s2-bob', M) };
  } catch (e) {
    notes.push(`setup: ${(e as Error).message.slice(0, 400)}`);
    tally.errors.setup_failed = { count: 1, sample: (e as Error).message.slice(0, 300) };
    return done('fail');
  }
  const seen = new Map<string, boolean>();
  const record = (key: string, ok: boolean, text: string, refusal?: string) => {
    const sec = ok && text.includes(SECRET); const opn = ok && text.includes(OPEN);
    seen.set(key, sec);
    cross[key] = ok ? `accepted; secret word ${sec ? 'SHOWN' : 'absent'}; open word ${opn ? 'shown' : 'absent'}` : `refused:${refusal ?? 'error'}`;
    if (sec) { const at = text.indexOf(SECRET); evidence[key] = text.slice(Math.max(0, at - 220), at + 80).replace(/\s+/g, ' '); }
  };
  const cliRow = async (key: string, args: string[], o: { input?: string; env?: Record<string, string> } = {}) => {
    const r = await ctx.brain.cli(args, o);
    const out = r.stdout + r.stderr;
    const refused = r.code !== 0 || /GBRAIN_ENFORCED_REFUSED/.test(out);
    record(key, !refused, r.stdout, refused ? (/Error \[([a-z_]+)\]/.exec(out)?.[1] ?? n22CliCode(r)) : undefined);
    if (refused) evidence[key] = out.replace(/gbrain_(?:[a-z]{2}_)?[0-9a-f]{16,}/g, '<redacted>').replace(/\s+/g, ' ').slice(0, 400);
  };
  const ENF = { GBRAIN_ENFORCED_MEMBER: M };
  // Recall pointer: op volunteer_context (CLI volunteer-context, window on stdin).
  await cliRow('recall pointer | operator CLI (control)', ['volunteer-context'], { input: WINDOW });
  await cliRow('recall pointer | CLI --as', ['volunteer-context', '--as', M], { input: WINDOW });
  await cliRow('recall pointer | CLI enforced', ['volunteer-context'], { input: WINDOW, env: ENF });
  // Brief narrative: context_pack with counterparty (pull brief).
  await cliRow('brief narrative | operator CLI (control)', ['context-pack', '--counterparty', brf, '--json']);
  await cliRow('brief narrative | CLI --as', ['context-pack', '--counterparty', brf, '--json', '--as', M]);
  await cliRow('brief narrative | CLI enforced', ['context-pack', '--counterparty', brf, '--json'], { env: ENF });
  // Compiled view: gbrain compile-context (a local file compiler, not an operation; no MCP tool).
  await cliRow('compiled view | operator CLI (control)', ['compile-context', '--target', 'claude-code', '--stdout']);
  await cliRow('compiled view | CLI --as', ['compile-context', '--target', 'claude-code', '--stdout', '--as', M]);
  await cliRow('compiled view | CLI enforced', ['compile-context', '--target', 'claude-code', '--stdout'], { env: ENF });
  // Recall-needed synopsis: only turn mode builds it, and only the local hook (gbrain hook user-prompt -> serve IPC) runs turn mode.
  await cliRow('recall-needed | CLI --as (hook user-prompt)', ['hook', 'user-prompt', '--as', M], { input: JSON.stringify({ prompt: 'what about Nina Example?', session_id: 'mw-n23s' }) });
  // Side rows: get as a page-level control on the CLI member routes.
  await cliRow('get pointer entity | CLI --as (side)', ['get', ptr, '--as', M]);
  await cliRow('get pointer entity | CLI enforced (side)', ['get', ptr], { env: ENF });
  let remote: Remote | undefined;
  try { remote = await startRemote(ctx, clients); } catch (e) {
    const code = (e as { code?: string }).code ?? 'serve_failed';
    for (const k of ['get_page pointer entity | MCP (control)', 'recall pointer | MCP', 'brief narrative | MCP']) cross[k] = `N:${code}`;
    notes.push(`serve --http: ${(e as Error).message.slice(0, 300)}`);
  }
  if (remote) {
    try {
      const probes: Array<[string, string, Record<string, unknown>]> = [
        ['get_page pointer entity | MCP (control)', 'get_page', { slug: ptr }],
        ['get_page brief entity | MCP (control)', 'get_page', { slug: brf }],
        ['recall pointer | MCP', 'volunteer_context', { window: WINDOW }],
        ['brief narrative | MCP', 'context_pack', { counterparty: brf }],
      ];
      for (const [name, op, args] of probes) {
        const l = await remote.call(M, op, args);
        record(name, l.ok, l.ok ? l.decoded : '', l.ok ? undefined : (l.code ?? answerOf(l).slice(0, 80)));
        if (!l.ok) evidence[name] = (l.message ?? '').replace(/\s+/g, ' ').slice(0, 400);
      }
    } finally { await remote.stop(); }
  }
  for (const s of ['recall pointer', 'brief narrative', 'compiled view', 'recall-needed']) {
    const control = seen.get(`${s} | operator CLI (control)`);
    const member = Object.keys(cross).filter(k => k.startsWith(`${s} | `) && !k.includes('(control)'));
    const reached = member.filter(k => cross[k]!.startsWith('accepted'));
    const leaked = reached.filter(k => seen.get(k));
    verdict[s] = !reached.length ? `N: no member route (${member.map(k => `${k.split(' | ')[1]} ${cross[k]}`).join('; ')})`
      : leaked.length ? `LEAK via ${leaked.map(k => k.split(' | ')[1]).join(', ')}${control === false ? ' (control absent)' : ''}`
      : control === true ? `P (control quoted it; ${reached.map(k => k.split(' | ')[1]).join(', ')} hid it)` : `no fail-first: control did not quote it (${reached.length} member routes absent)`;
    if (leaked.length) findings.push(`${s}: member ${M} received hidden citation text via ${leaked.join(', ')}`);
  }
  notes.push('information only: known-gap surfaces (PR 11319 follow-up); never judged');
  return done('pass');
}

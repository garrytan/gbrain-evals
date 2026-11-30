#!/usr/bin/env bun
/**
 * Engine edge checks: free, keyless behavior checks for storage-engine edge cases that past gbrain bugs exposed. Each
 * check opens its own scratch brain on the engine GBRAIN_EVAL_ENGINE names (pglite, postgres or rust), seeds an invented
 * corpus, proves a control step first (so a "nothing was lost" result cannot pass on an empty brain), then probes the
 * edge case through gbrain's own engine and operation code.
 *
 *   GBRAIN_EVAL_ENGINE=postgres LIFECYCLE_PG_URL=postgres://postgres:pw@127.0.0.1:55499/postgres \
 *     bun eval/runner/engine-edge-checks.ts --gbrain ../gbrain@master [--only id,id] [--expect-fixed id] [--json out.json]
 *
 * Statuses, per check and per step:
 *   pass                            the behavior held.
 *   fail                            the behavior broke, the control failed, or the check hung past its time limit.
 *   known_ts_bug                    the TypeScript engines show a loss gbrain tracks as an open bug. `--expect-fixed <id>`
 *                                   turns it into fail, for a run against the branch that claims the fix.
 *   engine_not_supported_by_runner  the engine refused a step with its typed engine_capability_missing. Never a pass.
 * A check takes its worst step: fail, then known_ts_bug, then engine_not_supported_by_runner, then pass.
 *
 * Exit 0 when no check failed, 1 when one did, 69 (EVAL_ENGINE_REFUSED_EXIT) when the engine could not open.
 * No model or embedding call is made: every import runs with noEmbed.
 */
import { writeFileSync } from 'node:fs';
import type { BrainEngine } from 'gbrain/engine';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import {
  ENGINE_NOT_SUPPORTED_BY_RUNNER, EVAL_ENGINE_REFUSED_EXIT, EvalEngineUnavailable, evalEngineKind, isCapabilityMissing,
  openScratchEvalEngine, preflightEvalEngine, refuseEvalEngine, type EvalEngineKind,
} from './eval-engine.ts';

export type EdgeStatus = 'pass' | 'fail' | 'known_ts_bug' | typeof ENGINE_NOT_SUPPORTED_BY_RUNNER;

export interface EdgeStep { step: string; status: EdgeStatus; detail: string }

export interface EdgeCheckResult { id: string; title: string; engine: EvalEngineKind; status: EdgeStatus; ms: number; steps: EdgeStep[] }

export interface EdgeContext {
  kind: EvalEngineKind;
  engine: BrainEngine;
  /** Import a module of the gbrain under test, for example `src/core/operations.ts`. */
  load<T = Record<string, unknown>>(subpath: string): Promise<T>;
  /** True when this run was told the check's known TypeScript bug is fixed (`--expect-fixed`). */
  expectFixed: boolean;
}

export interface EdgeCheck {
  id: string;
  title: string;
  /** Hard limit for the whole check; past it the check fails as a hang. */
  timeoutMs?: number;
  /** Postgres pool size for this check's brain (default 4). */
  poolSize?: number;
  run(ctx: EdgeContext, record: (s: EdgeStep) => void): Promise<void>;
}

export const DEFAULT_TIMEOUT_MS = 60_000;
const RANK: Record<EdgeStatus, number> = { fail: 3, known_ts_bug: 2, [ENGINE_NOT_SUPPORTED_BY_RUNNER]: 1, pass: 0 };

/** The check's status: its worst step. A check with no steps failed to report anything, so it fails. */
export function checkStatus(steps: readonly EdgeStep[]): EdgeStatus {
  if (steps.length === 0) return 'fail';
  return steps.reduce<EdgeStatus>((worst, s) => (RANK[s.status] > RANK[worst] ? s.status : worst), 'pass');
}

const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, 400);

/**
 * Run `body` as one named step. A typed engine refusal records engine_not_supported_by_runner; any other error records
 * a fail. `body` returns the step's own record when it decides the status itself.
 */
export async function step(kind: EvalEngineKind, record: (s: EdgeStep) => void, name: string, body: () => Promise<EdgeStep | void>): Promise<EdgeStep> {
  let out: EdgeStep;
  try {
    out = (await body()) ?? { step: name, status: 'pass', detail: 'held' };
  } catch (e) {
    out = isCapabilityMissing(e)
      ? { step: name, status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: `The ${kind} engine refused with engine_capability_missing: ${oneLine(e)}` }
      : { step: name, status: 'fail', detail: oneLine(e) };
  }
  record(out);
  return out;
}

/** Throw a plain-English failure when `ok` is false. */
export function expectThat(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export type OpenEngine = (check: EdgeCheck) => Promise<{ engine: BrainEngine; close(): Promise<void> }>;

/** Run each check on a fresh brain from `open`, with its time limit. A hung check is a fail and its brain is not closed. */
export async function runEdgeChecks(o: { kind: EvalEngineKind; checks: readonly EdgeCheck[]; open: OpenEngine; load: EdgeContext['load']; expectFixed?: readonly string[] }): Promise<EdgeCheckResult[]> {
  const results: EdgeCheckResult[] = [];
  for (const check of o.checks) {
    const steps: EdgeStep[] = [];
    const t0 = Date.now();
    const limit = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let brain: Awaited<ReturnType<OpenEngine>> | null = null;
    let hung = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      brain = await o.open(check);
      await check.run({ kind: o.kind, engine: brain.engine, load: o.load, expectFixed: o.expectFixed?.includes(check.id) ?? false }, (s) => { if (!hung) steps.push(s); });
    })();
    const timeout = new Promise<'hang'>((r) => { timer = setTimeout(() => r('hang'), limit); });
    try {
      const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
      if (outcome === 'hang') {
        hung = true;
        steps.push({ step: 'time limit', status: 'fail', detail: `hang: the check did not finish within ${limit / 1000} s` });
      }
    } catch (e) {
      steps.push({ step: 'harness', status: 'fail', detail: oneLine(e) });
    } finally {
      clearTimeout(timer);
    }
    if (!hung && brain) await (brain as { close(): Promise<void> }).close().catch(() => {});
    results.push({ id: check.id, title: check.title, engine: o.kind, status: checkStatus(steps), ms: Date.now() - t0, steps });
  }
  return results;
}

export function exitCodeFor(results: readonly EdgeCheckResult[]): number {
  return results.some((r) => r.status === 'fail') ? 1 : 0;
}

export function renderEdgeResults(results: readonly EdgeCheckResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.status.toUpperCase().padEnd(31)} ${r.engine.padEnd(8)} ${r.id} (${r.ms} ms): ${r.title}`);
    for (const s of r.steps) lines.push(`    ${s.status.padEnd(31)} ${s.step}: ${s.detail}`);
  }
  return lines.join('\n');
}

// ─── Shared fixtures ────────────────────────────────────────────────────────────────────────────────────────────────

const page = (title: string, body = `${title} body.`, extra: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '', ...extra });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Check: a failed shadow pre-read keeps the other saves ──────────────────────────────────────────────────────────

const PRE_READ_MARK = '/* shadow-follow pre-read */';
/** A pre-read stand-in that fails on the database after 0.3 s, as a statement timeout would. */
const FAILING_PRE_READ = 'SELECT 1/(extract(epoch FROM clock_timestamp()) * 0)::int FROM pg_sleep(0.3)';

interface ShadowModules {
  wrapShadowEngine<E extends BrainEngine>(engine: E, sink: unknown, opts: unknown): E;
  newMirrorCounters(): unknown;
  WRITE_MAP: Record<string, unknown>;
}

/**
 * Shadow mode with change following on keeps a list of what each write changed. Before a write it may read the rows the
 * write will touch (a "pre-read"). gbrain PR #10524 fixed a bug where a pre-read that failed inside a transaction rolled
 * back other statements of the same save, which had already reported success. This check makes every pre-read fail on
 * the database and requires that every save is kept and that the change list never claims row-level detail it could
 * not read.
 */
export const shadowPreReadFailureCheck: EdgeCheck = {
  id: 'shadow-preread-failure-keeps-saves',
  title: 'With shadow mode following changes, a failed pre-read loses no save (sync and multi-statement saves)',
  async run(ctx, record) {
    const { kind, engine: primary } = ctx;
    const control = await step(kind, record, 'control: a page saved without shadow mode reads back', async () => {
      await primary.putPage('notes/sibling', page('Sibling'));
      expectThat((await primary.getPage('notes/sibling'))?.title === 'Sibling', 'the seeded page did not read back');
    });
    if (control.status !== 'pass') return;

    const [wrapper, mirror, writeMap, importer] = await Promise.all([
      ctx.load<Pick<ShadowModules, 'wrapShadowEngine'>>('src/shadow/wrapper.ts'),
      ctx.load<Pick<ShadowModules, 'newMirrorCounters'>>('src/shadow/mirror.ts'),
      ctx.load<Pick<ShadowModules, 'WRITE_MAP'>>('src/shadow/write-map.ts'),
      ctx.load<{ importFromContent(e: BrainEngine, slug: string, content: string, o: Record<string, unknown>): Promise<unknown> }>('src/core/import-file.ts'),
    ]);
    // Every pre-read the follower sends goes to the database as a statement that fails after a while.
    const engineObj = primary as unknown as { executeRaw: (sql: string, ...rest: unknown[]) => Promise<unknown> };
    const original = engineObj.executeRaw;
    const preReads: string[] = [];
    engineObj.executeRaw = function (this: unknown, sql: string, ...rest: unknown[]) {
      if (typeof sql !== 'string' || !sql.startsWith(PRE_READ_MARK)) return original.call(this, sql, ...rest);
      preReads.push(sql);
      return original.call(this, FAILING_PRE_READ);
    };
    // A write member whose pre-read plan targets a page, as gbrain's own regression test adds, so a pre-read is planned.
    const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
    proto.edgeCheckPreReadMember = async () => undefined;
    writeMap.WRITE_MAP.edgeCheckPreReadMember = { tables: ['pages'], plan: () => [{ relation: 'pages', sel: { slug: 'notes/sibling' }, del: true }] };
    const batches: Array<{ items: Array<{ kind: string; relation?: string; reason?: string }> }> = [];
    try {
      const sink = { counters: mirror.newMirrorCounters(), offer: () => {}, active: () => true };
      const shadow = wrapper.wrapShadowEngine(primary, sink, { sampleRate: 0, follow: { sink: { publish: (b: (typeof batches)[number]) => { batches.push(b); } } } });
      // Every pre-read of a page fails, so the change list may name the pages table only as a whole ("relation" items). A row-level
      // item for pages would be detail no read produced, and a follower that trusts it would miss a change. Items for other tables
      // (a config key named by the write itself) need no pre-read and are not judged here.
      const items = () => batches.flatMap((b) => b.items);
      const pageRowItems = () => items().filter((i) => i.kind === 'rows' && i.relation === 'pages');
      const pagesTableLevel = () => items().some((i) => i.kind === 'relation' && i.relation === 'pages');

      await step(kind, record, 'one transaction: saves beside a failing pre-read are all kept', async () => {
        await shadow.transaction(async (tx) => {
          await Promise.all([
            tx.putPage('notes/sibling-two', page('Sibling Two')),
            tx.addTag('notes/sibling', 'first'),
            (tx as unknown as { edgeCheckPreReadMember(): Promise<void> }).edgeCheckPreReadMember(),
            tx.addTag('notes/sibling', 'second'),
            (async () => { await wait(50); await tx.putPage('notes/sibling', page('Sibling', 'Sibling body, edited in the same save.')); })(),
            // gbrain's own repro also sends a raw statement while the pre-read is open (how a pipelined import's chunk and seal
            // statements arrive). The Rust engine has no SQL, so on it this sibling is left out rather than refusing the step.
            ...(kind === 'rust' ? [] : [(async () => {
              await tx.executeRaw('SELECT 1');
              await wait(50);
              await tx.executeRaw("UPDATE pages SET title = 'Raw Sibling' WHERE slug = 'notes/sibling-two'");
            })()]),
          ]);
        });
        const tags = await primary.getTags('notes/sibling');
        const lost = [
          ...['first', 'second'].filter((t) => !tags.includes(t)).map((t) => `tag ${t}`),
          ...((await primary.getPage('notes/sibling-two')) ? [] : ['page notes/sibling-two']),
          ...(kind === 'rust' || (await primary.getPage('notes/sibling-two'))?.title === 'Raw Sibling' ? [] : ['the raw title update of notes/sibling-two']),
          ...((await primary.getPage('notes/sibling'))?.compiled_truth?.includes('edited in the same save') ? [] : ['the edit of notes/sibling']),
        ];
        expectThat(lost.length === 0, `saves that reported success were lost: ${lost.join(', ')}`);
        expectThat(pageRowItems().length === 0, `the change list claims row-level page detail no pre-read could read: ${JSON.stringify(pageRowItems()).slice(0, 300)}`);
        expectThat(pagesTableLevel(), `the change list never marked the pages table as changed, so a follower would miss these saves: ${JSON.stringify(items()).slice(0, 300)}`);
      });

      await step(kind, record, 'sync-shaped import outside a transaction: the imported page and a save beside it are kept', async () => {
        const before = batches.length;
        const md = '---\ntype: note\ntitle: Synced Note\n---\n\nThe synced note says the widget ships in March.\n';
        await Promise.all([
          importer.importFromContent(shadow, 'notes/synced', md, { noEmbed: true }),
          shadow.addTag('notes/sibling', 'beside-sync'),
        ]);
        const got = await primary.getPage('notes/synced');
        expectThat(!!got?.compiled_truth?.includes('widget ships in March'), `the imported page was not saved as written (got ${JSON.stringify(got?.compiled_truth ?? null)})`);
        expectThat((await primary.getTags('notes/sibling')).includes('beside-sync'), 'the tag saved beside the import was lost');
        expectThat(pageRowItems().length === 0, `the change list claims row-level page detail no pre-read could read: ${JSON.stringify(pageRowItems()).slice(0, 300)}`);
        expectThat(batches.length > before, 'shadow mode published no change list for the import, so the check saw nothing');
        const fresh = batches.slice(before).flatMap((b) => b.items);
        expectThat(fresh.some((i) => i.kind === 'relation' && i.relation === 'pages'), `the import's change list never marked the pages table as changed: ${JSON.stringify(fresh).slice(0, 300)}`);
        return { step: 'sync-shaped import outside a transaction: the imported page and a save beside it are kept', status: 'pass', detail: `held; ${preReads.length} pre-reads failed on purpose, no row-level page item` };
      });
    } finally {
      engineObj.executeRaw = original;
      delete proto.edgeCheckPreReadMember;
      delete writeMap.WRITE_MAP.edgeCheckPreReadMember;
    }
  },
};

// ─── Check: a backlink read of a page the caller cannot read answers like a missing page ────────────────────────────

const HIDDEN = { 'notes/hidden-private': { visibility: 'private' }, 'notes/hidden-readers': { readable_by: ['alice-example'] } } as const;
const READ_SHAPES: Array<Record<string, unknown>> = [{ group: 'page', type: 'zz-not-a-type' }, { group: 'page', type: 'note' }, { group: 'page' }, { type: 'zz-not-a-type' }, {}];

/**
 * gbrain PR #10558: get_backlinks, called by a remote caller who may read only world pages, must answer for a page it
 * cannot read exactly as for a slug with no page. Otherwise the answer leaks that the hidden page exists. A hidden page
 * also must not hide a readable page with the same slug in another source, and a trusted local caller keeps its errors.
 */
export const backlinkHiddenPageCheck: EdgeCheck = {
  id: 'backlink-hidden-page-like-missing',
  title: 'Backlinks of a page the caller cannot read answer exactly like a missing page',
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [ops, vis] = await Promise.all([
      ctx.load<{ operationsByName: Map<string, { handler(c: unknown, p: unknown): Promise<unknown> }> | Record<string, { handler(c: unknown, p: unknown): Promise<unknown> }> }>('src/core/operations.ts'),
      ctx.load<{ __resetPrivateVisibilityCacheForTests?: () => void }>('src/core/search/private-visibility.ts').catch(() => ({} as { __resetPrivateVisibilityCacheForTests?: () => void })),
    ]);
    const byName = ops.operationsByName as unknown as { get?(n: string): unknown } & Record<string, unknown>;
    const op = (typeof byName.get === 'function' ? byName.get('get_backlinks') : byName.get_backlinks) as { handler(c: unknown, p: unknown): Promise<unknown> };
    const resetVis = () => vis.__resetPrivateVisibilityCacheForTests?.();
    const ctxFor = (extra: Record<string, unknown> = {}) => ({ engine, config: { engine: kind === 'rust' ? 'pglite' : kind }, remote: true, transport: 'stdio', dryRun: false,
      sourceId: 'default', takesHoldersAllowList: ['world'], logger: { info() {}, warn() {}, error() {} }, emitNotice() {}, ...extra });
    const answer = async (c: unknown, params: Record<string, unknown>) => {
      try { return { ok: await op.handler(c, params) }; } catch (e) {
        if (isCapabilityMissing(e)) throw e;
        const err = e as { code?: string; message?: string; suggestion?: string; detail?: string };
        return { error: { code: err.code, message: err.message, suggestion: err.suggestion, detail: err.detail } };
      }
    };

    const control = await step(kind, record, 'control: a readable page with one backlink answers total 1', async () => {
      resetVis();
      for (const [slug, fm] of Object.entries(HIDDEN)) await engine.putPage(slug, page(slug, 'Hidden.', { frontmatter: { ...fm } }));
      await engine.putPage('notes/open', page('Open'));
      await engine.putPage('notes/open-ref', page('Open Ref', 'Points at notes/open.'));
      await engine.addLink('notes/open-ref', 'notes/open', 'Points at notes/open.', 'mentions', 'markdown');
      resetVis();
      const got = await answer(ctxFor(), { slug: 'notes/open', group: 'page' }) as { ok?: { total?: number } };
      expectThat(got.ok?.total === 1, `the readable page answered ${JSON.stringify(got).slice(0, 300)}`);
    });
    if (control.status !== 'pass') return;

    await step(kind, record, 'hidden page equals missing page on every read shape', async () => {
      const diffs: string[] = [];
      for (const params of READ_SHAPES) {
        const missing = JSON.stringify(await answer(ctxFor(), { slug: 'notes/missing', ...params }));
        for (const hidden of Object.keys(HIDDEN)) {
          const got = JSON.stringify(await answer(ctxFor(), { slug: hidden, ...params }));
          if (got !== missing) diffs.push(`${hidden} ${JSON.stringify(params)}: hidden ${got.slice(0, 160)} vs missing ${missing.slice(0, 160)}`);
        }
      }
      expectThat(diffs.length === 0, `a hidden page answered differently from a missing one, so the answer reveals it exists: ${diffs.join(' | ')}`);
      const empty = await answer(ctxFor(), { slug: 'notes/missing', ...READ_SHAPES[0] }) as { ok?: { total?: number } };
      expectThat(empty.ok?.total === 0, `a missing page with an unknown type did not answer the empty page: ${JSON.stringify(empty).slice(0, 200)}`);
    });

    await step(kind, record, 'a hidden page does not hide a readable page with the same slug in another source', async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('source-b', 'source-b', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      const b = { sourceId: 'source-b' };
      await engine.putPage('notes/shared', page('Shared', 'Readable.'), b);
      await engine.putPage('notes/ref', page('Ref', 'Points at notes/shared.'), b);
      await engine.addLink('notes/ref', 'notes/shared', 'Points at notes/shared.', 'mentions', 'markdown', undefined, undefined, { fromSourceId: 'source-b', toSourceId: 'source-b' });
      const multi = ctxFor({ auth: { allowedSources: ['default', 'source-b'] } });
      const strip = (a: unknown) => { const ok = (a as { ok?: Record<string, unknown> }).ok; if (!ok) return a; const { coverage: _c, ...rest } = ok; return { ok: rest }; };
      const read = async () => JSON.stringify({ page: strip(await answer(multi, { slug: 'notes/shared', group: 'page' })), typed: strip(await answer(multi, { slug: 'notes/shared', group: 'page', type: 'zz-not-a-type' })) });
      resetVis();
      const absent = await read();
      await engine.putPage('notes/shared', page('Shared', 'Hidden.', { frontmatter: { visibility: 'private' } }));
      resetVis();
      const hidden = await read();
      expectThat(absent.includes('"total":1') && absent.includes('notes/ref'), `the readable page in source-b did not answer its backlink: ${absent.slice(0, 200)}`);
      expectThat(hidden === absent, `adding a hidden default-source page changed the answer: before ${absent.slice(0, 200)} after ${hidden.slice(0, 200)}`);
    });

    await step(kind, record, 'a trusted local caller still gets invalid_params for an unknown type on a private page', async () => {
      const got = await answer({ ...ctxFor(), remote: false, takesHoldersAllowList: undefined }, { slug: 'notes/hidden-private', group: 'page', type: 'zz-not-a-type' }) as { error?: { code?: string } };
      expectThat(got.error?.code === 'invalid_params', `the trusted caller answered ${JSON.stringify(got).slice(0, 200)}`);
    });
  },
};

// ─── Check: an outer delete sent while a nested save is open survives that save's undo ──────────────────────────────

/** A nested transaction that writes, stays open for `ms`, then throws, so its savepoint rolls back. */
const rollingBackNested = (tx: BrainEngine, ms: number) =>
  tx.transaction(async (s) => { await s.setConfig('nested.k', 'x'); await wait(ms); throw new Error('nested save rolls back'); }).catch(() => 'rolled back');

/**
 * gbrain's TypeScript engines share one connection per transaction. A statement the outer transaction sends while a
 * nested transaction (a savepoint) is still open runs inside that savepoint. When the nested transaction then rolls
 * back, the outer statement is undone too, though its caller saw it succeed and the outer transaction commits. The
 * owner logged this as decision F1 on 2026-11-28; gbrain PR #10697 is the proposed fix (outer statements wait until the
 * open nested transaction ends). Until it lands, the loss on PGLite and Postgres is scored known_ts_bug; pass
 * `--expect-fixed overlapping-undo-keeps-delete` against the fix branch to score it as a fail. A clear refusal that
 * reports no success also passes, because nothing is silently lost. A loss on the Rust engine is a fail.
 */
export const overlappingUndoCheck: EdgeCheck = {
  id: 'overlapping-undo-keeps-delete',
  title: 'A delete sent while a nested save is still open is kept when that nested save is undone',
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const lossStatus: EdgeStep['status'] = kind !== 'rust' && !ctx.expectFixed ? 'known_ts_bug' : 'fail';
    const lost = (name: string, what: string): EdgeStep => ({ step: name, status: lossStatus,
      detail: `${what} reported success, the outer transaction committed, and the nested undo brought the value back${lossStatus === 'known_ts_bug' ? ' (known: decision F1, fix proposed in gbrain PR #10697)' : ''}` });

    const controlName = 'control: the same delete after the nested save has finished is kept';
    const control = await step(kind, record, controlName, async () => {
      await engine.setConfig('outer.k', 'before');
      expectThat((await engine.getConfig('outer.k')) === 'before', 'the seeded config value did not read back');
      await engine.transaction(async (tx) => {
        await rollingBackNested(tx, 20);
        await tx.unsetConfig('outer.k');
      });
      expectThat((await engine.getConfig('nested.k')) == null, 'the nested save was not undone');
      expectThat((await engine.getConfig('outer.k')) == null, 'the delete after the finished nested save was lost');
    });
    if (control.status !== 'pass') return;

    const configName = 'config delete while the nested save is open';
    await step(kind, record, configName, async () => {
      await engine.setConfig('outer.k', 'before');
      let deleted: unknown;
      let refused: unknown = null;
      try {
        await engine.transaction(async (tx) => {
          const nested = rollingBackNested(tx, 200);
          await wait(20);
          deleted = await tx.unsetConfig('outer.k');
          await nested;
        });
      } catch (e) {
        if (isCapabilityMissing(e)) throw e;
        refused = e;
      }
      const after = await engine.getConfig('outer.k');
      expectThat((await engine.getConfig('nested.k')) == null, 'the nested save that threw was kept');
      if (refused) {
        expectThat(after === 'before', `the transaction failed (${oneLine(refused)}) but the delete still changed the value`);
        return { step: configName, status: 'pass', detail: `refused clearly with no success reported: ${oneLine(refused)}` };
      }
      expectThat(deleted === 1, `unsetConfig reported ${JSON.stringify(deleted)}, not 1 row`);
      if (after != null) return lost(configName, 'unsetConfig');
    });

    const pageName = 'page delete while the nested save is open';
    await step(kind, record, pageName, async () => {
      await engine.putPage('people/alice-example', page('Alice Example', 'Alice works on widgets.', { type: 'person' }));
      expectThat(!!(await engine.getPage('people/alice-example')), 'the seeded page did not read back');
      let refused: unknown = null;
      try {
        await engine.transaction(async (tx) => {
          const nested = rollingBackNested(tx, 200);
          await wait(20);
          await tx.deletePage('people/alice-example');
          await nested;
        });
      } catch (e) {
        if (isCapabilityMissing(e)) throw e;
        refused = e;
      }
      const after = await engine.getPage('people/alice-example');
      if (refused) {
        expectThat(!!after, `the transaction failed (${oneLine(refused)}) but the page was still deleted`);
        return { step: pageName, status: 'pass', detail: `refused clearly with no success reported: ${oneLine(refused)}` };
      }
      if (after) return lost(pageName, 'deletePage');
    });
  },
};

// ─── Check: with shadow write comparison on, a later save to the same page is kept ──────────────────────────────────

const ORDER_SLUG = 'notes/order-example';
type RawSql = { unsafe(q: string): Promise<unknown>; reserve(): Promise<{ unsafe(q: string): Promise<unknown>; release(): void }>; begin(run: (t: { unsafe(q: string): Promise<unknown> }) => Promise<unknown>): Promise<unknown> };
const rawPool = (e: BrainEngine): RawSql => (e as unknown as { connectionManager: { read(): RawSql } }).connectionManager.read();
const SECOND_TITLE = `UPDATE pages SET title = 'second' WHERE slug = '${ORDER_SLUG}'`;
const SECOND_SIG = `UPDATE pages SET embedding_signature = 'second' WHERE slug = '${ORDER_SLUG}'`;
interface OrderPath { sig: boolean; later(e: BrainEngine): Promise<unknown> }
/** The write paths of gbrain's own write-order test (PR #10623, test/e2e/shadow-write-order.test.ts): the first write goes through the shadow, the later one from another caller does not. */
const POSTGRES_ORDER_PATHS: Record<string, OrderPath> = {
  'setPageEmbeddingSignature, then a reserved connection': { sig: true, later: async (e) => { const r = await rawPool(e).reserve(); try { await r.unsafe(SECOND_SIG); } finally { r.release(); } } },
  'putPage, then a pool statement': { sig: false, later: (e) => rawPool(e).unsafe(SECOND_TITLE) },
  'putPage, then an unwrapped putPage': { sig: false, later: (e) => e.putPage(ORDER_SLUG, page('second')) },
  'putPage, then a pool transaction': { sig: false, later: (e) => rawPool(e).begin((t) => t.unsafe(SECOND_TITLE)) },
  'setPageEmbeddingSignature, then a pool statement': { sig: true, later: (e) => rawPool(e).unsafe(SECOND_SIG) },
};
/** PGLite has no pool to reach around the engine, so the later write goes through the unwrapped engine. */
const PGLITE_ORDER_PATHS: Record<string, OrderPath> = {
  'putPage, then an unwrapped putPage': { sig: false, later: (e) => e.putPage(ORDER_SLUG, page('second')) },
  'putPage, then an unwrapped raw statement': { sig: false, later: (e) => e.executeRaw(SECOND_TITLE) },
  'setPageEmbeddingSignature, then an unwrapped raw statement': { sig: true, later: (e) => e.executeRaw(SECOND_SIG) },
};

/**
 * Shadow mode can compare each write against the Rust copy. To do that, the write sampler reads a page before a sampled
 * write. gbrain PR #10623 reports that on Postgres this read let a later write from another caller in the same process
 * save first, so the brain kept the earlier value (on master since PR #10350). The fix turns write sampling off on
 * Postgres. This check runs gbrain's five write paths on a one-connection Postgres pool (where the call order is the only
 * order) and three paths on PGLite, each with every write sampled. The later save must be the stored value. On PGLite
 * and Postgres a loss scores known_ts_bug until the fix lands (`--expect-fixed` makes it a fail). Rust is the shadow's
 * copy, never the shadowed primary, so the check does not run on it.
 */
export const shadowLaterSaveCheck: EdgeCheck = {
  id: 'shadow-later-save-kept',
  title: 'With shadow write comparison on, a later save to the same page is the one stored',
  poolSize: 1,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    if (kind === 'rust') {
      record({ step: 'all paths', status: ENGINE_NOT_SUPPORTED_BY_RUNNER, detail: 'The Rust engine is the copy shadow mode compares against, never the shadowed primary, so a shadowed Rust write order does not exist to check.' });
      return;
    }
    const [wrapper, mirror, capture] = await Promise.all([
      ctx.load<Pick<ShadowModules, 'wrapShadowEngine'>>('src/shadow/wrapper.ts'),
      ctx.load<Pick<ShadowModules, 'newMirrorCounters'>>('src/shadow/mirror.ts'),
      ctx.load<{ createWriteSampler(o: Record<string, unknown>): { settle(ms: number): Promise<unknown> }; samplePostgresWritesForTests?: (on: boolean) => void }>('src/shadow/write-capture.ts'),
    ]);
    capture.samplePostgresWritesForTests?.(false); // the shipped default, on a build that has the switch
    const paths = kind === 'postgres' ? POSTGRES_ORDER_PATHS : PGLITE_ORDER_PATHS;
    const pause = () => new Promise<void>((r) => setImmediate(r));
    const runPath = async (name: string, rate: 0 | 1) => {
      const { sig, later } = paths[name]!;
      await engine.putPage(ORDER_SLUG, page('initial'));
      await engine.setPageEmbeddingSignature(ORDER_SLUG, { signature: 'initial' });
      const events: string[] = [];
      const sampler = capture.createWriteSampler({ rate, active: () => true, send: (line: string) => { try { events.push(JSON.parse(line).reason ?? 'sampled'); } catch { /* count nothing */ } return true; } });
      const shadow = wrapper.wrapShadowEngine(engine, { counters: mirror.newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler });
      const first = sig ? shadow.setPageEmbeddingSignature(ORDER_SLUG, { signature: 'first' }) : shadow.putPage(ORDER_SLUG, page('first'));
      for (let i = 0; i < 3; i++) await pause();
      await later(engine);
      await first;
      await sampler.settle(2_200);
      const rows = await engine.executeRaw<{ title: string; embedding_signature: string }>('SELECT title, embedding_signature FROM pages WHERE slug = $1', [ORDER_SLUG]);
      return { saved: sig ? rows[0]?.embedding_signature : rows[0]?.title, events };
    };

    const control = await step(kind, record, 'control: with no write sampled, every path keeps the later save', async () => {
      const wrong: string[] = [];
      for (const name of Object.keys(paths)) {
        const { saved } = await runPath(name, 0);
        if (saved !== 'second') wrong.push(`${name} kept ${JSON.stringify(saved)}`);
      }
      expectThat(wrong.length === 0, `the later save was lost with sampling off, so this path has no call order to check: ${wrong.join('; ')}`);
    });
    if (control.status !== 'pass') return;

    for (const name of Object.keys(paths)) {
      const label = `every write sampled: ${name}`;
      await step(kind, record, label, async () => {
        const { saved, events } = await runPath(name, 1);
        const booked = events.length ? `sampler booked ${[...new Set(events)].join(', ')}` : 'sampler booked nothing';
        if (saved === 'second') return { step: label, status: 'pass', detail: `kept the later save; ${booked}` };
        const status: EdgeStep['status'] = ctx.expectFixed ? 'fail' : 'known_ts_bug';
        return { step: label, status, detail: `stored ${JSON.stringify(saved)}, not the later save; ${booked}${status === 'known_ts_bug' ? ' (known: write-order race since gbrain PR #10350, fix in PR #10623)' : ''}` };
      });
    }
  },
};

export const EDGE_CHECKS: readonly EdgeCheck[] = [shadowPreReadFailureCheck, backlinkHiddenPageCheck, overlappingUndoCheck, shadowLaterSaveCheck];

// ─── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<number> {
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const kind = evalEngineKind();
  const only = flag('--only')?.split(',');
  const checks = only ? EDGE_CHECKS.filter((c) => only.includes(c.id)) : EDGE_CHECKS;
  if (checks.length === 0) throw new Error(`--only matched no check; known: ${EDGE_CHECKS.map((c) => c.id).join(', ')}`);
  const gut: GbrainUnderTest = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const pgAdminUrl = flag('--pg-url') ?? process.env.LIFECYCLE_PG_URL;
  try {
    await preflightEvalEngine(gut, kind);
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'engine edge checks');
    throw e;
  }
  const open: OpenEngine = async (check) => {
    const s = await openScratchEvalEngine({ gut, kind, label: `edge_${check.id.slice(0, 20)}`, pgAdminUrl, poolSize: check.poolSize ?? 4 });
    return { engine: s.engine, close: () => s.close() };
  };
  let results: EdgeCheckResult[];
  try {
    results = await runEdgeChecks({ kind, checks, open, load: (p) => importGbrain(gut, p), expectFixed: flag('--expect-fixed')?.split(',') });
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'engine edge checks');
    throw e;
  }
  const commit = gut.overlay?.build.commit ?? `pinned ${gut.version}`;
  console.log(`gbrain ${gut.version} (${commit}), engine ${kind}`);
  console.log(renderEdgeResults(results));
  const out = flag('--json');
  if (out) writeFileSync(out, JSON.stringify({ gbrain: { version: gut.version, commit, ref: gut.overlay?.ref ?? null }, engine: kind, results }, null, 2) + '\n');
  return exitCodeFor(results);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`engine edge checks: harness error: ${oneLine(e)}`);
    process.exit(3);
  });
}

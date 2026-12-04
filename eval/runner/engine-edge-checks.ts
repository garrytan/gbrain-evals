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

type FollowItem = { kind: string; relation?: string; reason?: string; selector?: Record<string, string> };

/**
 * Whether a change list tells a follower to recheck one saved row: a table-level item for the relation, or a row-level item
 * for the relation whose selector names that row (`match` holds the selector values the row must have, for example its slug).
 * A row-level item with `before_keys: null` is a valid answer: the follower re-reads the rows the selector names.
 */
export function changeListCovers(items: readonly FollowItem[], relation: string, match: Record<string, string>): boolean {
  return items.some((i) => i.relation === relation && (i.kind === 'relation'
    || (i.kind === 'rows' && !!i.selector && Object.entries(match).every(([k, v]) => i.selector![k] === v))));
}

/** The saves of a step the change list does not cover, as readable labels (empty when every save is covered). */
export function uncoveredSaves(items: readonly FollowItem[], saves: ReadonlyArray<{ label: string; relation: string; match: Record<string, string> }>): string[] {
  return saves.filter((s) => !changeListCovers(items, s.relation, s.match)).map((s) => s.label);
}

/**
 * Shadow mode with change following on keeps a list of what each write changed, so the Rust copy can recheck those rows.
 * gbrain PR #10524 fixed a bug where a read the follower sent inside a transaction (a "pre-read") failed and rolled back
 * other statements of the same save, which had already reported success. gbrain PR #10801 then removed the pre-read on
 * purpose: a row-level item now carries `before_keys: null`, and the follower re-reads the rows its selector names.
 *
 * This check tests what a user sees on either design. It still makes any pre-read fail on the database (on a build with
 * no pre-read nothing is sent, and the count says so), then requires that every save is kept and that the change list
 * covers every saved row, by a table-level item or a row-level item whose selector names the row. It does not judge
 * `before_keys` or whether an item is row-level or table-level.
 */
export const shadowPreReadFailureCheck: EdgeCheck = {
  id: 'shadow-preread-failure-keeps-saves',
  title: 'With shadow mode following changes, every save is kept and the change list covers it, even when a pre-read fails',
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
    // Every pre-read the follower sends goes to the database as a statement that fails after a while. A build without
    // pre-reads (gbrain PR #10801 and later) sends none, and the count in the step detail is 0.
    const engineObj = primary as unknown as { executeRaw: (sql: string, ...rest: unknown[]) => Promise<unknown> };
    const original = engineObj.executeRaw;
    const preReads: string[] = [];
    engineObj.executeRaw = function (this: unknown, sql: string, ...rest: unknown[]) {
      if (typeof sql !== 'string' || !sql.startsWith(PRE_READ_MARK)) return original.call(this, sql, ...rest);
      preReads.push(sql);
      return original.call(this, FAILING_PRE_READ);
    };
    // A write member whose plan targets a page, as gbrain's own regression test adds. On a build with pre-reads, a pre-read is
    // planned for it; on a later build it is one more write the change list must cover.
    const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
    proto.edgeCheckPreReadMember = async () => undefined;
    writeMap.WRITE_MAP.edgeCheckPreReadMember = { tables: ['pages'], plan: () => [{ relation: 'pages', sel: { slug: 'notes/sibling' }, del: true }] };
    const batches: Array<{ items: FollowItem[] }> = [];
    const pageRow = (slug: string) => ({ label: `page ${slug}`, relation: 'pages', match: { slug } });
    const tagRow = (slug: string, tag: string) => ({ label: `tag ${tag} on ${slug}`, relation: 'tags', match: { tag } });
    try {
      const sink = { counters: mirror.newMirrorCounters(), offer: () => {}, active: () => true };
      const shadow = wrapper.wrapShadowEngine(primary, sink, { sampleRate: 0, follow: { sink: { publish: (b: (typeof batches)[number]) => { batches.push(b); } } } });
      const itemsSince = (n: number) => batches.slice(n).flatMap((b) => b.items);

      await step(kind, record, 'one transaction: every save is kept and the change list covers it', async () => {
        const before = batches.length;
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
        const items = itemsSince(before);
        // The raw SQL update goes around the wrapper, so it is the caller's to report; only the wrapped saves are judged.
        const missing = uncoveredSaves(items, [pageRow('notes/sibling-two'), pageRow('notes/sibling'), tagRow('notes/sibling', 'first'), tagRow('notes/sibling', 'second')]);
        expectThat(missing.length === 0, `the change list does not cover ${missing.join(', ')}, so a follower would miss these saves: ${JSON.stringify(items).slice(0, 300)}`);
        return { step: 'one transaction: every save is kept and the change list covers it', status: 'pass', detail: `held; ${items.length} change-list items cover all 4 saved rows; ${preReads.length} pre-reads sent (each failed on purpose)` };
      });

      await step(kind, record, 'sync-shaped import outside a transaction: the imported page and a save beside it are kept and covered', async () => {
        const before = batches.length;
        const sent = preReads.length;
        const md = '---\ntype: note\ntitle: Synced Note\n---\n\nThe synced note says the widget ships in March.\n';
        await Promise.all([
          importer.importFromContent(shadow, 'notes/synced', md, { noEmbed: true }),
          shadow.addTag('notes/sibling', 'beside-sync'),
        ]);
        const got = await primary.getPage('notes/synced');
        expectThat(!!got?.compiled_truth?.includes('widget ships in March'), `the imported page was not saved as written (got ${JSON.stringify(got?.compiled_truth ?? null)})`);
        expectThat((await primary.getTags('notes/sibling')).includes('beside-sync'), 'the tag saved beside the import was lost');
        // A row-level item is published once its write resolves, so give the follower a moment before reading the list.
        await wait(100);
        expectThat(batches.length > before, 'shadow mode published no change list for the import, so the check saw nothing');
        const items = itemsSince(before);
        const missing = uncoveredSaves(items, [pageRow('notes/synced'), tagRow('notes/sibling', 'beside-sync')]);
        expectThat(missing.length === 0, `the change list does not cover ${missing.join(', ')}, so a follower would miss these saves: ${JSON.stringify(items).slice(0, 300)}`);
        return { step: 'sync-shaped import outside a transaction: the imported page and a save beside it are kept and covered', status: 'pass', detail: `held; ${items.length} change-list items cover both saved rows; ${preReads.length - sent} pre-reads sent (each failed on purpose)` };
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

// ─── Check: a member's read of a rewritten page hides what the member may not read ─────────────────────────────────

const FACTS_BEGIN = '<!--- gbrain:facts:begin -->';
const FACTS_END = '<!--- gbrain:facts:end -->';
const FACTS_HEAD = ['| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|---|---|---|---|---|---|---|---|---|'];
const factsFence = (rows: ReadonlyArray<[string, 'world' | 'private']>) =>
  [FACTS_BEGIN, ...FACTS_HEAD, ...rows.map(([claim, vis], i) => `| ${i + 1} | ${claim} | fact | 1.0 | ${vis} | high | 2026-01-01 |  | note |  |`), FACTS_END].join('\n');
const takesFence = (claim: string) =>
  ['<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|', `| 1 | ${claim} | take | owner-example | 0.8 | 2026-04 | note |`, '<!--- gbrain:takes:end -->'].join('\n');

/** Invented canary words: every reader may see the first group, only the owner the second. */
export const MEMBER_READ_SHOWN = ['canaryopen', 'canaryworld', 'canaryevent', 'canarytlworld'] as const;
export const MEMBER_READ_HIDDEN = ['canarypriv', 'canarytake', 'canarytlpriv'] as const;

/** The page body at one version: open text, one world and one private fact, and one take; the timeline has the same split. */
export function memberReadPage(v: string) {
  return {
    compiled_truth: `Open text ${v}canaryopen.\n\n${factsFence([[`world claim ${v}canaryworld`, 'world'], [`private claim ${v}canarypriv`, 'private']])}\n\n${takesFence(`take ${v}canarytake`)}\n`,
    timeline: `- 2026-01-02 event ${v}canaryevent\n\n${factsFence([[`timeline world ${v}canarytlworld`, 'world'], [`timeline private ${v}canarytlpriv`, 'private']])}\n`,
  };
}

/** The claims of every facts-fence row in `text`, with their visibility column, in order. */
export function factRows(text: string): Array<{ claim: string; visibility: string }> {
  const out: Array<{ claim: string; visibility: string }> = [];
  let inside = false;
  for (const line of text.split('\n')) {
    if (line.includes(FACTS_BEGIN)) { inside = true; continue; }
    if (line.includes(FACTS_END)) { inside = false; continue; }
    const cells = inside ? line.split('|').map((c) => c.trim()) : [];
    if (cells.length > 5 && /^\d+$/.test(cells[1])) out.push({ claim: cells[2], visibility: cells[5] });
  }
  return out;
}

/**
 * What a member's read shows that it should not, or misses that it should: hidden canaries present, shown canaries
 * missing, text from the version before the rewrite, and fact rows that differ from the owner's world rows. Empty when the
 * member view is the owner view minus the hidden parts.
 */
export function memberViewProblems(ownerText: string, memberText: string, version: string, stale: string): string[] {
  const problems: string[] = [];
  for (const c of MEMBER_READ_HIDDEN) if (memberText.includes(`${version}${c}`)) problems.push(`shows hidden ${version}${c}`);
  for (const c of MEMBER_READ_SHOWN) if (!memberText.includes(`${version}${c}`)) problems.push(`misses allowed ${version}${c}`);
  if (memberText.includes(`${stale}canary`)) problems.push(`shows text from before the rewrite (${stale})`);
  // A read can return the body twice (page fields and Markdown content), so rows compare as sets.
  const want = [...new Set(factRows(ownerText).filter((r) => r.visibility === 'world').map((r) => r.claim))].sort();
  const got = [...new Set(factRows(memberText).map((r) => r.claim))].sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`fact rows ${JSON.stringify(got)} instead of the owner's world rows ${JSON.stringify(want)}`);
  return problems;
}

type OpHandler = { handler(c: unknown, p: unknown): Promise<unknown> };
type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };

/**
 * A page that names its readers (`readable_by`) is read by a member on three paths: a remote credential bound to the
 * member (an access token or OAuth client after `gbrain auth rescope --member`), a stdio MCP server bound to the member
 * (config `mcp.stdio_member`), and the owner's local preview `gbrain get <slug> --as <member>`. Each must apply the
 * member's view: the body as the owner reads it, minus private fact rows and takes, in both the page text and the
 * timeline. The owner first writes the page and then rewrites it, so a read that returns the earlier text also fails.
 * A member the page does not name must get page_not_found and no text. Leaked or missing text is a fail; an engine
 * refusal is engine_not_supported_by_runner.
 */
export const memberReadRewriteCheck: EdgeCheck = {
  id: 'member-read-hides-private',
  title: 'A member reading a rewritten page sees the owner view minus private facts and takes, on every member read path',
  timeoutMs: 120_000,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [ops, members, dispatch, preview] = await Promise.all([
      ctx.load<{ operationsByName: Map<string, OpHandler> | Record<string, OpHandler> }>('src/core/operations.ts'),
      ctx.load<{ addMember(e: BrainEngine, id: string, o?: Record<string, unknown>): Promise<unknown> }>('src/core/access/members.ts'),
      ctx.load<{ dispatchToolCall(e: BrainEngine, name: string, p: Record<string, unknown>, o: Record<string, unknown>): Promise<ToolResult> }>('src/mcp/dispatch.ts'),
      ctx.load<{ openAsPreview(e: BrainEngine, member: string, command: string, readOnly: boolean): Promise<{ run<T>(fn: () => Promise<T>): Promise<T>; context<C>(c: C): C }> }>('src/cli/as-preview.ts'),
    ]);
    const byName = ops.operationsByName as unknown as { get?(n: string): OpHandler } & Record<string, OpHandler>;
    const getPage = (typeof byName.get === 'function' ? byName.get('get_page') : byName.get_page) as OpHandler;
    const config = { engine: kind === 'rust' ? 'pglite' : kind };
    const local = { engine, config, remote: false, transport: 'cli', dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} }, emitNotice() {} };
    const slug = 'notes/shared-plan';
    const params = { slug, include_content: true, include_timeline_entries: true };
    const text = (x: unknown) => JSON.stringify(x);
    const viaTool = async (opts: Record<string, unknown>) => {
      const r = await dispatch.dispatchToolCall(engine, 'get_page', { ...params }, { remote: true, config, sourceId: 'default', ...opts });
      const body = (r.content ?? []).map((c) => c.text ?? '').join('\n');
      if (r.isError) {
        let code = 'error';
        try { code = (JSON.parse(body) as { code?: string }).code ?? code; } catch { /* plain text error */ }
        if (code === 'engine_capability_missing') throw Object.assign(new Error(body.slice(0, 300)), { code });
        return { error: code, text: body };
      }
      return { text: body };
    };
    const readers: Record<string, (m: string) => Promise<{ error?: string; text: string }>> = {
      'member-bound access token': (m) => viaTool({ transport: 'http', auth: { token: 'eval-token', clientId: `eval-${m}`, principal: { kind: 'legacy_token', id: `eval-${m}` }, member: { id: m, groups: [] }, scopes: ['read'], mayActFor: null, attest: null } }),
      'stdio server bound to the member': (m) => viaTool({ transport: 'stdio', stdioMember: m }),
      'local preview get --as <member>': async (m) => {
        const pv = await preview.openAsPreview(engine, m, 'get', true);
        try { return { text: text(await pv.run(() => getPage.handler(pv.context({ ...local }), { ...params }))) }; } catch (e) {
          if (isCapabilityMissing(e)) throw e;
          return { error: (e as { code?: string }).code ?? 'error', text: oneLine(e) };
        }
      },
    };

    let owner = '';
    const control = await step(kind, record, 'control: the owner reads the rewritten page with every part', async () => {
      for (const id of ['alice-example', 'bob-example']) await members.addMember(engine, id, {});
      for (const v of ['v1', 'v2']) await engine.putPage(slug, page('Shared plan', '', { ...memberReadPage(v), frontmatter: { readable_by: ['alice-example'] } }), { sourceId: 'default' });
      owner = text(await getPage.handler(local, { ...params }));
      const missing = [...MEMBER_READ_SHOWN, ...MEMBER_READ_HIDDEN].filter((c) => !owner.includes(`v2${c}`));
      expectThat(missing.length === 0 && !owner.includes('v1canary'), `the owner read is not the rewritten page: missing ${missing.join(', ') || 'none'}; earlier text ${owner.includes('v1canary')}`);
    });
    if (control.status !== 'pass') return;
    const ownerText = JSON.parse(owner) as { compiled_truth?: string; timeline?: string };
    const ownerBody = `${ownerText.compiled_truth ?? ''}\n${ownerText.timeline ?? ''}`;

    for (const [path, read] of Object.entries(readers)) {
      await step(kind, record, `the named reader through the ${path} sees the owner view minus private facts and takes`, async () => {
        const got = await read('alice-example');
        expectThat(!got.error, `the named reader got ${got.error}: ${got.text.slice(0, 200)}`);
        // Tool results quote each text field and escape newlines once more than the local JSON does.
        const body = got.text.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n');
        const problems = memberViewProblems(ownerBody, body, 'v2', 'v1');
        expectThat(problems.length === 0, `the member view is wrong: ${problems.join('; ')}`);
      });
      await step(kind, record, `a member the page does not name gets page_not_found through the ${path}`, async () => {
        const got = await read('bob-example');
        expectThat(got.error === 'page_not_found' && !got.text.includes('canary'), `the unnamed member got ${got.error ?? 'the page'}: ${got.text.slice(0, 200)}`);
      });
    }
  },
};

export const EDGE_CHECKS: readonly EdgeCheck[] = [shadowPreReadFailureCheck, backlinkHiddenPageCheck, overlappingUndoCheck, shadowLaterSaveCheck, memberReadRewriteCheck];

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

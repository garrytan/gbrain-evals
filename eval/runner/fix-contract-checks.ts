#!/usr/bin/env bun
/**
 * Fix contract checks: free, keyless behavior checks for two gbrain fixes that landed on master with no eval check.
 * Each check opens its own scratch brain on the engine GBRAIN_EVAL_ENGINE names (pglite, postgres or rust), seeds an
 * invented corpus, proves a control step first (so a "hidden" or "closed" result cannot pass on an empty brain), then
 * probes the fixed behavior through gbrain's own operation and search code.
 *
 *   GBRAIN_EVAL_ENGINE=postgres LIFECYCLE_PG_URL=postgres://postgres:pw@127.0.0.1:55499/postgres \
 *     bun eval/runner/fix-contract-checks.ts --gbrain ../gbrain@master [--only id,id] [--json out.json]
 *
 * Checks:
 *   extraction-pending-reader-policy   gbrain PR #11233: the extraction review queue shows a remote caller only the
 *                                      pages it may read, and an explicit empty source list reads nothing.
 *   slot-close-at-unslotted-transition gbrain PR #11084: an unslotted job-change fact closes the earlier slotted stint,
 *                                      a private one does not close it for a remote reader.
 *
 * Statuses, per check and per step:
 *   pass                            the behavior held.
 *   fail                            the behavior broke, the control failed, or the check hung past its time limit.
 *   engine_not_supported_by_runner  the engine refused a step with its typed engine_capability_missing, or skips the
 *                                   behavior because it has no raw SQL. Never a pass.
 * A check takes its worst step: fail, then engine_not_supported_by_runner, then pass.
 *
 * Exit 0 when every check passed, 1 when one failed, 69 (EVAL_ENGINE_REFUSED_EXIT) when none failed but the engine
 * could not open or refused a check, 3 on a harness error. No model or embedding call is made: the gateway is configured with no provider keys, every import
 * runs with noEmbed, and a fetch guard refuses any request that leaves the machine (the count is printed).
 */
import { writeFileSync } from 'node:fs';
import type { BrainEngine } from 'gbrain/engine';
import { gbrainSpecFrom, importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import {
  EVAL_ENGINE_REFUSED_EXIT, EvalEngineUnavailable, evalEngineKind, isCapabilityMissing, openScratchEvalEngine, preflightEvalEngine, refuseEvalEngine,
  type EvalEngineKind,
} from './eval-engine.ts';

export const ENGINE_NOT_SUPPORTED_BY_RUNNER = 'engine_not_supported_by_runner' as const;
export type CheckStatus = 'pass' | 'fail' | typeof ENGINE_NOT_SUPPORTED_BY_RUNNER;

export interface CheckStep { step: string; status: CheckStatus; detail: string }

export interface CheckResult { id: string; title: string; engine: EvalEngineKind; status: CheckStatus; ms: number; steps: CheckStep[] }

export interface CheckContext {
  kind: EvalEngineKind;
  engine: BrainEngine;
  /** Import a module of the gbrain under test, for example `src/core/operations.ts`. */
  load<T = Record<string, unknown>>(subpath: string): Promise<T>;
}

export interface ContractCheck {
  id: string;
  title: string;
  /** gbrain pull request whose contract the check pins. */
  pr: number;
  /** Hard limit for the whole check; past it the check fails as a hang. */
  timeoutMs?: number;
  run(ctx: CheckContext, record: (s: CheckStep) => void): Promise<void>;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
const RANK: Record<CheckStatus, number> = { fail: 2, [ENGINE_NOT_SUPPORTED_BY_RUNNER]: 1, pass: 0 };

/** The check's status: its worst step. A check with no steps failed to report anything, so it fails. */
export function checkStatus(steps: readonly CheckStep[]): CheckStatus {
  if (steps.length === 0) return 'fail';
  return steps.reduce<CheckStatus>((worst, s) => (RANK[s.status] > RANK[worst] ? s.status : worst), 'pass');
}

export const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim().slice(0, 400);

/**
 * Run `body` as one named step. A typed engine refusal records engine_not_supported_by_runner; any other error records
 * a fail. `body` returns the step's own record when it decides the status itself.
 */
export async function step(kind: EvalEngineKind, record: (s: CheckStep) => void, name: string, body: () => Promise<CheckStep | void>): Promise<CheckStep> {
  let out: CheckStep;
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

export type OpenEngine = (check: ContractCheck) => Promise<{ engine: BrainEngine; close(): Promise<void> }>;

/** Run each check on a fresh brain from `open`, with its time limit. A hung check is a fail and its brain is not closed. */
export async function runContractChecks(o: { kind: EvalEngineKind; checks: readonly ContractCheck[]; open: OpenEngine; load: CheckContext['load'] }): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of o.checks) {
    const steps: CheckStep[] = [];
    const t0 = Date.now();
    const limit = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let brain: Awaited<ReturnType<OpenEngine>> | null = null;
    let hung = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      brain = await o.open(check);
      await check.run({ kind: o.kind, engine: brain.engine, load: o.load }, (s) => { if (!hung) steps.push(s); });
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

/** 1 when a check failed; else 69 when the engine refused a check (so a refused run never reads as a pass); else 0. */
export function exitCodeFor(results: readonly CheckResult[]): number {
  if (results.some((r) => r.status === 'fail')) return 1;
  return results.some((r) => r.status === ENGINE_NOT_SUPPORTED_BY_RUNNER) ? EVAL_ENGINE_REFUSED_EXIT : 0;
}

export function renderResults(results: readonly CheckResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.status.toUpperCase().padEnd(31)} ${r.engine.padEnd(8)} ${r.id} (${r.ms} ms): ${r.title}`);
    for (const s of r.steps) lines.push(`    ${s.status.padEnd(31)} ${s.step}: ${s.detail}`);
  }
  return lines.join('\n');
}

// ─── Shared helpers ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Loopback hosts the fetch guard lets through (a local Postgres never goes through fetch, but a local stub might). */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  } catch {
    return false;
  }
}

/** Refuse every fetch that leaves the machine, so no model or embedding provider can be called. Returns the counter. */
export function installNetworkGuard(): { blocked: string[] } {
  const state = { blocked: [] as string[] };
  const real = globalThis.fetch;
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (!isLoopbackUrl(url)) {
      let host = 'unparsable';
      try { host = new URL(url).hostname; } catch { /* keep the placeholder */ }
      state.blocked.push(host);
      throw new Error(`fix-contract-checks: network call to ${host} refused (keyless run)`);
    }
    return real(input, init);
  }) as typeof fetch;
  globalThis.fetch = Object.assign(guarded, real);
  return state;
}

interface ToolResult { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
type Dispatch = (e: BrainEngine, name: string, p: Record<string, unknown>, o: Record<string, unknown>) => Promise<ToolResult>;

/** The JSON body of a tool result. A tool error throws; a typed engine refusal keeps its code, so step() reads it. */
export function toolJson<T>(r: ToolResult): T {
  const body = (r.content ?? []).map((c) => c.text ?? '').join('');
  if (r.isError) {
    let code = 'tool_error';
    try { code = (JSON.parse(body) as { code?: string; error?: string }).code ?? (JSON.parse(body) as { error?: string }).error ?? code; } catch { /* plain text error */ }
    if (code === 'engine_capability_missing' || /engine_capability_missing/.test(body)) throw Object.assign(new Error(body.slice(0, 300)), { code: 'engine_capability_missing' });
    throw new Error(`the tool returned ${code}: ${body.slice(0, 300)}`);
  }
  return JSON.parse(body) as T;
}

const day = (d: Date | string | null | undefined) => (d == null ? 'open' : new Date(d).toISOString().slice(0, 10));

// ─── Check: extraction_pending reader policy (gbrain PR #11233) ─────────────────────────────────────────────────────

/**
 * Contract derived from gbrain PR #11233 (squash ebcc38de8f0764903ba1e1ff8ab2dc17110b261b, parent fc290d86dc), cited at
 * gbrain master fed2c62b85aae8bf6297b3686c02262a80496259:
 *
 * - A page is pending review when its frontmatter has both `provenance: auto-extracted` and `status: unverified`
 *   (src/core/extraction-review.ts:46-74, isUnverifiedExtraction and unverifiedExtractionFragment).
 * - `extraction_pending` is a read-scope operation that lists those pages with slug, title, type, source_id,
 *   `extracted_from` (the frontmatter `source`) and created_at, newest first; `count` is the number of rows returned
 *   (src/core/ops/extraction.ts:117-162; src/core/engine-sql/cli-reads-ops.ts:80-93).
 * - A remote caller gets only the pages its page-read policy allows, the same pages list_pages and get_page show it:
 *   no private page, no page under a folder rule or readable_by list that does not name it, and no page in an
 *   owner-only source. `count` does not count the hidden pages (src/core/ops/extraction.ts:134-145, resolveExcludePrivatePages
 *   then listExtractionPendingPages with excludePrivate; behavior-changes.d/extraction_pending_reader_policy.md).
 * - A member that a folder rule or readable_by names still sees that page.
 * - The trusted local caller sees the queue it saw before the fix: every source under the all-sources sentinel, or one
 *   named source (test/extraction-pending-privacy.test.ts:111-136).
 * - An explicit empty source list reads no rows; it never widens to every source (src/core/engine-sql/fragment.ts:105-109,
 *   sourceScopeFragment; test/extraction-pending-privacy.test.ts:138-143). Before the fix the inline statement used
 *   `sourceIds.length > 0`, so `[]` added no source filter.
 * - Rust: the operation reads through executeRaw, which the Rust engine refuses as raw_sql
 *   (src/core/rust-engine/members.ts:31-32), so the check records engine_not_supported_by_runner there.
 */
const SRC = 'team-src';
const OWNER_SRC = 'owner-src';
const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';
const PUBLIC = 'people/public-stub';
const PRIVATE = 'people/private-stub';
const FOLDER = 'member-b-vault/folder-stub';
const READERS = 'people/readers-stub';
const OWNER_ONLY = 'people/owner-only-stub';
export const PENDING_ALL = [FOLDER, OWNER_ONLY, PRIVATE, PUBLIC, READERS].sort();

export const extractionStub = (title: string, extra: string[] = []) => ['---', 'type: person', `title: ${title}`, 'provenance: auto-extracted',
  'status: unverified', 'source: meetings/2026-12-01-example', ...extra, '---', `# ${title}`, '', 'Auto-extracted stub.'].join('\n');

type PendingRow = { slug: string; title: string; type: string; source_id: string; extracted_from: string | null; created_at: string };
type Pending = { count: number; pending: PendingRow[] };
const slugsOf = (r: Pending | PendingRow[]) => (Array.isArray(r) ? r : r.pending).map((p) => p.slug).sort();

export const extractionPendingCheck: ContractCheck = {
  id: 'extraction-pending-reader-policy',
  title: 'The extraction review queue shows a remote caller only pages it may read, and an empty source list reads nothing',
  pr: 11233,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [dispatch, importer, oauth, sqlq, mint, resolver, owner, members, policy, privacy, persistence, sourceIds] = await Promise.all([
      ctx.load<{ dispatchToolCall: Dispatch }>('src/mcp/dispatch.ts'),
      ctx.load<{ importFromContent(e: BrainEngine, slug: string, md: string, o: Record<string, unknown>): Promise<unknown> }>('src/core/import-file.ts'),
      ctx.load<{ GBrainOAuthProvider: new (o: Record<string, unknown>) => { verifyAccessToken(t: string): Promise<Record<string, unknown>> } }>('src/core/oauth-provider.ts'),
      ctx.load<{ sqlQueryForEngine(e: BrainEngine): unknown }>('src/core/sql-query.ts'),
      ctx.load<{ mintLegacyToken(e: BrainEngine, o: Record<string, unknown>): Promise<{ id: string; token: string }> }>('src/core/token-mint.ts'),
      ctx.load<{ noGrantFederatedScope(e: BrainEngine, hasGrant: unknown, sourceId: string): Promise<string[] | null | undefined> }>('src/core/source-resolver.ts'),
      ctx.load<{ setOwner(e: BrainEngine, id: string): Promise<unknown> }>('src/core/access/owner.ts'),
      ctx.load<{ bindCredential(e: BrainEngine, t: { kind: 'token'; id: string }, p: { member: string }): Promise<unknown> }>('src/core/access/members.ts'),
      ctx.load<{ proposeRevision(e: BrainEngine, src: string, rules: unknown[], meta: Record<string, unknown>): Promise<unknown> }>('src/core/access/policy.ts'),
      ctx.load<{ __resetPrivateVisibilityCacheForTests?(): void }>('src/core/search/private-visibility.ts'),
      ctx.load<{ withWriteTrust<T>(e: BrainEngine, trust: Record<string, unknown>, fn: () => Promise<T>): Promise<T> }>('src/core/persistence/context.ts'),
      ctx.load<{ ALL_SOURCES: string }>('src/core/source-id.ts'),
    ]);
    privacy.__resetPrivateVisibilityCacheForTests?.();
    const local = async (sourceId: string) => toolJson<Pending>(await dispatch.dispatchToolCall(engine, 'extraction_pending', { include: ['pending'] }, { remote: false, sourceId }));

    const served = await step(kind, record, 'the extraction_pending operation answers a local caller on an empty brain', async () => {
      const got = await local('default');
      expectThat(got.count === 0 && got.pending.length === 0, `an empty brain listed ${got.count} pending pages`);
    });
    if (served.status !== 'pass') return;

    const tokens: Record<string, string> = {};
    const control = await step(kind, record, 'control: the trusted local caller sees all five pending stubs across both sources', async () => {
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [SRC, '{}']);
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [OWNER_SRC, JSON.stringify({ owner_only: true })]);
      for (const id of [OWNER, ALICE, BOB]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      await owner.setOwner(engine, OWNER);
      await policy.proposeRevision(engine, SRC, [{ id: 'member-b-vault', prefix: 'member-b-vault/', readable_by: [`member:${BOB}`] }], { origin: 'cli', store: 'database' });
      for (const member of [ALICE, BOB]) {
        // Both sources granted, so the owner-only source is hidden by its policy and not by the grant.
        const minted = await mint.mintLegacyToken(engine, { name: `pending-${member}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: [SRC, OWNER_SRC] });
        await members.bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        tokens[member] = minted.token;
      }
      // Writes at the owner's tier, as a sync of the owner's own files stamps them (gbrain test/helpers/owner-tier.ts).
      const put = (slug: string, md: string, sourceId = SRC) => engine.transaction((tx) =>
        persistence.withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'sync' } }, () => importer.importFromContent(tx, slug, md, { sourceId, noEmbed: true })));
      await put(PUBLIC, extractionStub('Public Stub'));
      await put(PRIVATE, extractionStub('Private Stub', ['visibility: private']));
      await put(FOLDER, extractionStub('Folder Stub'));
      await put(READERS, extractionStub('Readers Stub', [`readable_by: [${BOB}]`]));
      await put(OWNER_ONLY, extractionStub('Owner Only Stub'), OWNER_SRC);
      const all = await local(sourceIds.ALL_SOURCES);
      expectThat(JSON.stringify(slugsOf(all)) === JSON.stringify(PENDING_ALL) && all.count === 5, `the local all-sources queue is ${JSON.stringify(slugsOf(all))} (count ${all.count}), not the five stubs`);
    });
    if (control.status !== 'pass') return;

    const remoteAs = async (member: string): Promise<Pending> => {
      const sql = sqlq.sqlQueryForEngine(engine);
      const provider = new oauth.GBrainOAuthProvider({ sql, transaction: (fn: (q: unknown) => Promise<unknown>) => engine.transaction((tx) => fn(sqlq.sqlQueryForEngine(tx)) as Promise<never>) });
      const auth = await provider.verifyAccessToken(tokens[member]!);
      const sourceId = (auth.sourceId as string | undefined) ?? SRC;
      const federated = await resolver.noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
      return toolJson<Pending>(await dispatch.dispatchToolCall(engine, 'extraction_pending', { include: ['pending'] }, {
        remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'], ...(federated ? { localFederatedSourceIds: federated } : {}),
      }));
    };

    await step(kind, record, 'a remote member no restriction names sees only the public stub, and count agrees', async () => {
      const got = await remoteAs(ALICE);
      expectThat(JSON.stringify(slugsOf(got)) === JSON.stringify([PUBLIC]) && got.count === 1,
        `the member saw ${JSON.stringify(slugsOf(got))} with count ${got.count}; expected only ${PUBLIC} with count 1`);
      const row = got.pending[0]!;
      expectThat(row.title === 'Public Stub' && row.type === 'person' && row.source_id === SRC && row.extracted_from === 'meetings/2026-12-01-example',
        `the row fields are wrong: ${JSON.stringify(row)}`);
    });
    await step(kind, record, 'a remote member a folder rule and readable_by name sees those stubs, never the private or owner-only one', async () => {
      const got = await remoteAs(BOB);
      const want = [FOLDER, PUBLIC, READERS].sort();
      expectThat(JSON.stringify(slugsOf(got)) === JSON.stringify(want) && got.count === 3,
        `the member saw ${JSON.stringify(slugsOf(got))} with count ${got.count}; expected ${JSON.stringify(want)} with count 3`);
    });
    await step(kind, record, 'the trusted local caller naming one source sees its four stubs', async () => {
      const team = await local(SRC);
      const want = [FOLDER, PRIVATE, PUBLIC, READERS].sort();
      expectThat(JSON.stringify(slugsOf(team)) === JSON.stringify(want) && team.count === 4, `the local team-src queue is ${JSON.stringify(slugsOf(team))} (count ${team.count})`);
    });
    await step(kind, record, 'an explicit empty source list reads no rows, and a one-source list reads that source', async () => {
      let ops: { listExtractionPendingPages?: (raw: unknown, o: Record<string, unknown>) => Promise<PendingRow[]> };
      try {
        ops = await ctx.load('src/core/engine-sql/cli-reads-ops.ts');
      } catch (e) {
        throw new Error(`this build has no shared pending read (src/core/engine-sql/cli-reads-ops.ts did not load: ${oneLine(e)})`);
      }
      expectThat(typeof ops.listExtractionPendingPages === 'function', 'this build has no listExtractionPendingPages, the shared pending read the fix added; its inline statement treats [] as every source');
      const raw = (sql: string, params: unknown[]) => engine.executeRaw(sql, params);
      const none = await ops.listExtractionPendingPages(raw, { sourceIds: [], limit: 100, offset: 0 });
      expectThat(none.length === 0, `sourceIds [] read ${none.length} rows: ${JSON.stringify(slugsOf(none))}`);
      const one = await ops.listExtractionPendingPages(raw, { sourceIds: [SRC], limit: 100, offset: 0 });
      expectThat(one.length === 4, `sourceIds [${SRC}] read ${one.length} rows, not 4`);
    });
  },
};

// ─── Check: a slot closes at an unslotted transition (gbrain PR #11084) ─────────────────────────────────────────────

/**
 * Contract derived from gbrain PR #11084 (squash f3589f3ee20b279b0f3d0f175e2f172bda999e99, parent 3519bdd670), cited at
 * gbrain master fed2c62b85aae8bf6297b3686c02262a80496259:
 *
 * - A slotted fact carries a dimension (employer, location, role, ...) and a value; consecutive rows of one value are
 *   one stint, and a stint ends where the next distinct value starts (src/core/facts/slots.ts:482-492, deriveSlotEnds).
 * - New rule: an unslotted fact (no dimension) on the same entity that is a clear, non-speculative, non-assistant state
 *   change in the same dimension, including one reported by someone else (`attributed_to: 'other'`), also ends the
 *   earlier stint, so an old employer never spans past a later job change (src/core/facts/slots.ts:486-494 and 506-563;
 *   test/facts-bg1c-sota-gst5166.test.ts:176-190).
 * - The readers apply it: slotWindows for the query facts block and applySlotEnds for the other fact readers both read
 *   the unslotted transitions under the caller's scope (src/core/search/slot-history.ts:1257;
 *   src/core/search/slot-ends.ts:76-98; src/core/search/fact-relevance.ts:456, readUnslottedTransitionRows).
 * - The query facts block shows the closed window, `valid 2025-12-30 to 2026-03-30`, never one spanning to the next
 *   slotted value (src/core/search/evidence-date.ts:94; test/facts-bg1c-sota-gst5166.test.ts:462-473).
 * - An as-of question for a date after the transition leads with the transition fact (test/facts-bg1c-sota-gst5166.test.ts:475-478).
 * - A private transition does not close a stint for a remote reader (worldOnly, excludePrivate): the remote reader still
 *   sees the stint end at the next slotted value (test/facts-bg1c-sota-gst5166.test.ts:480-482).
 * - A later slotted value stays open when nothing follows it.
 * - Rust: applySlotEnds returns the rows unchanged on an engine without raw SQL (src/core/search/slot-ends.ts:22) and
 *   slotted facts are seeded here through raw SQL, so the check records engine_not_supported_by_runner there.
 */
const ALICE_SLUG = 'alice-example';
const FACT_SOURCE = 'cli:extract-conversation-facts';
export const SLOT_FACTS = {
  A: { fact: 'Alice Example works at Org A.', day: '2025-06-06', value: 'Org A' },
  B: { fact: "User's cousin reported that Alice Example started a new job at Org B.", day: '2025-12-30', value: 'Org B' },
  C: { fact: 'User heard in office chatter on 2026-03-30 that Alice Example started a new job at Org C.', day: '2026-03-30', value: null },
  D: { fact: 'Alice Example started a new job at Org D.', day: '2026-06-15', value: 'Org D' },
} as const;

type SlotRowIn = { id: number; source_id: string; entity_slug: string; dimension: string; value: string; value_hash: string; valid_from: Date; source_markdown_slug: string; fact: string; kind: string; attributed_to?: string };

export const slotCloseCheck: ContractCheck = {
  id: 'slot-close-at-unslotted-transition',
  title: 'An unslotted job-change fact closes the earlier employer stint, and a private one does not close it for a remote reader',
  pr: 11084,
  async run(ctx, record) {
    const { kind, engine } = ctx;
    const [slots, ontology, history, ends, server] = await Promise.all([
      ctx.load<{ deriveSlotEnds(rows: unknown[], unslotted?: unknown[]): Map<number, Date> }>('src/core/facts/slots.ts'),
      ctx.load<{ valueHash(v: string): string }>('src/core/chronicle/ontology.ts'),
      ctx.load<{
        slotWindows(e: BrainEngine, scope: unknown, readScope: unknown, facts: unknown[], known: null): Promise<Map<number, Date>>;
        readSlotHistory(e: BrainEngine, q: string, scope: unknown, readScope: unknown, now: string): Promise<{ rows: Array<{ fact: string }> } | null>;
      }>('src/core/search/slot-history.ts'),
      ctx.load<{ applySlotEnds<T>(e: BrainEngine, scope: unknown, rows: T[], o: { activeOnly: boolean }): Promise<T[]> }>('src/core/search/slot-ends.ts'),
      ctx.load<{ handleToolCall(e: BrainEngine, name: string, p: Record<string, unknown>): Promise<unknown> }>('src/mcp/server.ts'),
    ]);
    const scope = { sourceIds: ['default'], worldOnly: false, excludePrivate: false };
    const readScope = { sourceIds: ['default'], excludePrivate: false };
    const remoteScope = { sourceIds: ['default'], worldOnly: true, excludePrivate: true };
    const remoteReadScope = { sourceIds: ['default'], excludePrivate: true };

    await step(kind, record, 'pure rule: an unslotted attributed_to=other job change between two slotted stints ends the earlier one (no engine)', async () => {
      const row = (id: number, f: { fact: string; day: string; value: string }): SlotRowIn => ({
        id, source_id: 'default', entity_slug: ALICE_SLUG, dimension: 'employer', value: f.value, value_hash: ontology.valueHash(f.value),
        valid_from: new Date(`${f.day}T00:00:00Z`), source_markdown_slug: `conversations/${f.day}/chat`, fact: f.fact, kind: 'event',
      });
      const transition = { id: 3, source_id: 'default', entity_slug: ALICE_SLUG, valid_from: new Date(`${SLOT_FACTS.C.day}T00:00:00Z`),
        source_markdown_slug: `conversations/${SLOT_FACTS.C.day}/chat`, fact: SLOT_FACTS.C.fact, attributed_to: 'other', kind: 'event' };
      const got = slots.deriveSlotEnds([row(1, SLOT_FACTS.A), row(2, SLOT_FACTS.B), row(4, SLOT_FACTS.D)], [transition]);
      const seen = `Org A ${day(got.get(1))}, Org B ${day(got.get(2))}, Org D ${day(got.get(4))}`;
      expectThat(day(got.get(1)) === '2025-12-30' && day(got.get(2)) === '2026-03-30' && !got.has(4), `ends: ${seen}; expected Org A 2025-12-30, Org B 2026-03-30, Org D open`);
      return { step: 'pure rule: an unslotted attributed_to=other job change between two slotted stints ends the earlier one (no engine)', status: 'pass', detail: seen };
    });

    if (kind === 'rust') {
      await step(kind, record, 'applySlotEnds is served on this engine', async () => {
        const caps = (engine as unknown as { capabilities?: { has?(c: string): boolean } }).capabilities;
        const rawSql = typeof caps?.has === 'function' ? caps.has('raw_sql') : true;
        const probe = [{ id: 1, source_id: 'default', entity_slug: ALICE_SLUG, dimension: 'employer', valid_until: null as Date | null }];
        const out = await ends.applySlotEnds(engine, scope, probe, { activeOnly: false });
        if (!rawSql && out === probe) {
          return { step: 'applySlotEnds is served on this engine', status: ENGINE_NOT_SUPPORTED_BY_RUNNER,
            detail: 'The rust engine reports no raw_sql capability, and applySlotEnds returned the same rows unchanged with no error or notice (src/core/search/slot-ends.ts:22, `if (lacksRawSql(engine)) return rows;`), so the slot-close rule is not applied on it.' };
        }
      });
    }

    const ids: Record<'A' | 'B' | 'C' | 'D', number> = { A: 0, B: 0, C: 0, D: 0 };
    const seedFact = async (f: { fact: string; day: string; value: string | null }, attributedTo: 'user' | 'other') => {
      const slug = `conversations/${f.day}/chat`;
      await engine.putPage(slug, {
        type: 'conversation' as never, title: `Chat ${f.day}`, timeline: '', frontmatter: { date: f.day },
        compiled_truth: `**user** (${f.day} 10:00 AM): ${f.fact}\n**assistant** (${f.day} 10:01 AM): Noted.`,
      } as never, { sourceId: 'default' } as never);
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source, source_markdown_slug, valid_from, dimension, value, value_hash, dim_status, attributed_to)
         VALUES ('default', $1, $2, 'event', 'world', 0.9, 'medium', $3, $4, $5::timestamptz, $6, $7, $8, $9, $10)
         RETURNING id`,
        [ALICE_SLUG, f.fact, FACT_SOURCE, slug, `${f.day}T10:00:00Z`, f.value ? 'employer' : null, f.value, f.value ? ontology.valueHash(f.value) : null, f.value ? 'active' : null, attributedTo]);
      return Number(row!.id);
    };
    const shown = () => (['A', 'B', 'D'] as const).map((k) => ({
      id: ids[k], source_id: 'default', entity_slug: ALICE_SLUG, dimension: 'employer', value: SLOT_FACTS[k].value, value_hash: ontology.valueHash(SLOT_FACTS[k].value),
      valid_from: new Date(`${SLOT_FACTS[k].day}T10:00:00Z`), valid_until: null as Date | null, claim_metric: null, claim_period: null,
      fact: SLOT_FACTS[k].fact, kind: 'event', source: FACT_SOURCE, entity: true,
    }));

    const control = await step(kind, record, 'control: with the facts seeded, the slotted Org B start still ends the Org A stint', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('facts.default_visibility', 'world');
      ids.A = await seedFact(SLOT_FACTS.A, 'user');
      ids.B = await seedFact(SLOT_FACTS.B, 'user');
      ids.C = await seedFact(SLOT_FACTS.C, 'other');
      ids.D = await seedFact(SLOT_FACTS.D, 'user');
      const got = await history.slotWindows(engine, scope, readScope, shown(), null);
      expectThat(day(got.get(ids.A)) === '2025-12-30', `Org A ends ${day(got.get(ids.A))}, not 2025-12-30`);
    });
    if (control.status !== 'pass') return;

    await step(kind, record, 'the query facts block window (slotWindows) ends Org B at the unslotted Org C change and leaves Org D open', async () => {
      const got = await history.slotWindows(engine, scope, readScope, shown(), null);
      const seen = `Org B ${day(got.get(ids.B))}, Org D ${day(got.get(ids.D))}`;
      expectThat(day(got.get(ids.B)) === '2026-03-30' && !got.has(ids.D), `ends: ${seen}; expected Org B 2026-03-30, Org D open`);
      return { step: 'the query facts block window (slotWindows) ends Org B at the unslotted Org C change and leaves Org D open', status: 'pass', detail: seen };
    });
    await step(kind, record, 'the other fact readers (applySlotEnds) set Org B valid_until to 2026-03-30', async () => {
      const out = await ends.applySlotEnds(engine, scope, shown(), { activeOnly: false });
      const b = out.find((r) => r.id === ids.B);
      expectThat(day(b?.valid_until) === '2026-03-30', `Org B valid_until is ${day(b?.valid_until)}, not 2026-03-30`);
    });
    await step(kind, record, 'the query tool shows Org B as valid 2025-12-30 to 2026-03-30, never spanning to 2026-06-15', async () => {
      const rows = await server.handleToolCall(engine, 'query', { query: 'List the employers Alice Example has worked for, oldest first.', expand: false, use_cache: false, limit: 50, token_budget: 5500 }) as Array<{ result_type?: string; chunk_text?: string }>;
      expectThat(Array.isArray(rows), `the query returned ${typeof rows}, not a row list`);
      const b = rows.find((r) => r.result_type === 'fact' && r.chunk_text?.includes('Org B'));
      expectThat(!!b, `no fact row names Org B among ${rows.length} rows`);
      const window = b!.chunk_text!.match(/valid [0-9-]+ to [0-9a-z-]+/)?.[0] ?? 'no window';
      expectThat(b!.chunk_text!.includes('valid 2025-12-30 to 2026-03-30') && !b!.chunk_text!.includes('2026-06-15'), `the Org B row shows "${window}"`);
      return { step: 'the query tool shows Org B as valid 2025-12-30 to 2026-03-30, never spanning to 2026-06-15', status: 'pass', detail: window };
    });
    await step(kind, record, 'an as-of May 2026 history read leads with the Org C change', async () => {
      const got = await history.readSlotHistory(engine, 'Where did Alice Example work as of May 2026?', scope, readScope, '2026-10-01');
      expectThat(!!got && got.rows.length > 0, 'the history read returned no rows');
      expectThat(got!.rows[0]!.fact.includes('Org C'), `the first row is "${got!.rows[0]!.fact}"`);
    });
    await step(kind, record, 'a private Org C change does not close Org B for a remote reader, and still closes it for the owner', async () => {
      await engine.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = $1", [ids.C]);
      const remote = await history.slotWindows(engine, remoteScope, remoteReadScope, shown(), null);
      const owner = await history.slotWindows(engine, scope, readScope, shown(), null);
      const seen = `remote Org B ${day(remote.get(ids.B))}, owner Org B ${day(owner.get(ids.B))}`;
      expectThat(day(remote.get(ids.B)) === '2026-06-15' && day(owner.get(ids.B)) === '2026-03-30', `${seen}; expected remote 2026-06-15, owner 2026-03-30`);
      return { step: 'a private Org C change does not close Org B for a remote reader, and still closes it for the owner', status: 'pass', detail: seen };
    });
  },
};

export const CONTRACT_CHECKS: readonly ContractCheck[] = [extractionPendingCheck, slotCloseCheck];

// ─── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────

async function main(argv: string[]): Promise<number> {
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const kind = evalEngineKind();
  const only = flag('--only')?.split(',');
  // Loaded here, not at the top, so a check module that imports these helpers never meets a half-built module.
  const all: readonly ContractCheck[] = [...CONTRACT_CHECKS, ...(await import('./fix-contract/index.ts')).EXTRA_CONTRACT_CHECKS];
  const checks = only ? all.filter((c) => only.includes(c.id)) : all;
  if (checks.length === 0) throw new Error(`--only matched no check; known: ${all.map((c) => c.id).join(', ')}`);
  const guard = installNetworkGuard();
  const gut: GbrainUnderTest = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const pgAdminUrl = flag('--pg-url') ?? process.env.LIFECYCLE_PG_URL;
  // No provider keys reach the gateway, so search runs keyword-only and nothing can call a paid model.
  const gateway = await importGbrain<{ configureGateway(c: Record<string, unknown>): void }>(gut, 'src/core/ai/gateway.ts');
  gateway.configureGateway({ env: {} });
  try {
    await preflightEvalEngine(gut, kind);
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'fix contract checks');
    throw e;
  }
  const open: OpenEngine = async (check) => {
    const s = await openScratchEvalEngine({ gut, kind, label: `fixc_${check.id.slice(0, 20)}`, pgAdminUrl });
    return { engine: s.engine, close: () => s.close() };
  };
  let results: CheckResult[];
  try {
    results = await runContractChecks({ kind, checks, open, load: (p) => importGbrain(gut, p) });
  } catch (e) {
    if (e instanceof EvalEngineUnavailable) refuseEvalEngine(e, 'fix contract checks');
    throw e;
  }
  const commit = gut.overlay?.build.commit ?? `pinned ${gut.version}`;
  console.log(`gbrain ${gut.version} (${commit}), engine ${kind}`);
  console.log(renderResults(results));
  console.log(`network calls refused: ${guard.blocked.length}${guard.blocked.length ? ` (${[...new Set(guard.blocked)].join(', ')})` : ''}`);
  const out = flag('--json');
  if (out) {
    writeFileSync(out, JSON.stringify({
      gbrain: { version: gut.version, commit, ref: gut.overlay?.ref ?? null }, engine: kind,
      network_calls_refused: guard.blocked.length, results: results.map((r) => ({ ...r, pr: all.find((c) => c.id === r.id)?.pr })),
    }, null, 2) + '\n');
  }
  return exitCodeFor(results);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`fix contract checks: harness error: ${oneLine(e)}`);
    process.exit(3);
  });
}

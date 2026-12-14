/**
 * Three facts bugs on gbrain master that no nightly check caught (found by review, fixed in gbrain PR #11807).
 *
 * The checks drive gbrain's own conversation-publication and forget code on a scratch brain with invented text. No
 * model writes a fact: each extraction entry is frozen by hand, exactly as gbrain's extraction pipeline freezes the
 * entries a model returned, then submitted through submitConversationPages. The fact rows are read back with SQL, so
 * the Rust engine, which refuses raw SQL, reports engine_not_supported_by_runner (NOT COVERED) on every check here.
 *
 * Words used below:
 *   entry        one frozen extraction result for one conversation page, made against the page's current version.
 *   generation   the page version an entry was made against. Two entries made before either is applied share one.
 *   stale entry  an entry whose page changed (or was published again) after the entry was made. gbrain must skip it
 *                as `revision_conflict` instead of applying it over newer facts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { expectSame, expectThat, show, step, type CheckContext, type MissedBugCheck } from '../missed-bug-checks.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Mod = Record<string, any>;

const PERSON = 'people/alice-example';
const CLAIM = 'Alice Example plans to leave acme-example next quarter';
/** An invented 32-turn meeting transcript, long enough to be a conversation page. */
export const transcript = ['---', 'title: Plan sync', 'type: meeting', 'date: 2026-01-01', '---',
  ...Array.from({ length: 32 }, (_, i) => `**${i % 2 ? 'Bob' : 'Alice'} Example:** Turn ${i + 1} about the project plan.`), ''].join('\n');

interface FactsMods { conv: Mod; extractConv: Mod; audit: Mod; pages: Mod; maint: Mod; service: Mod; ownership: Mod; activation: Mod }

async function loadFactsMods(ctx: CheckContext): Promise<FactsMods> {
  const [conv, extractConv, audit, pages, maint, service, ownership, activation] = await Promise.all([
    ctx.load<Mod>('src/core/facts/conversation-publication.ts'),
    ctx.load<Mod>('src/commands/extract-conversation-facts.ts'),
    ctx.load<Mod>('src/core/facts/audit-sources.ts'),
    ctx.load<Mod>('src/core/persistence/page-mutations.ts'),
    ctx.load<Mod>('src/core/persistence/prepared-maintenance.ts'),
    ctx.load<Mod>('src/core/persistence/service.ts'),
    ctx.load<Mod>('src/core/persistence/ownership.ts'),
    ctx.load<Mod>('src/core/persistence/skill-activation.ts'),
  ]);
  return { conv, extractConv, audit, pages, maint, service, ownership, activation };
}

/**
 * A managed brain the way gbrain's own tests build one (test/helpers/managed-brain.ts): the default source points at a
 * claimed worktree under the check's home, and shared-skill persistence is active, so put_page goes through the
 * persistence pipeline that conversation extraction expects.
 */
async function managedSetup(ctx: CheckContext, m: FactsMods) {
  const engine = ctx.engine;
  const root = join(ctx.home, 'content');
  mkdirSync(root, { recursive: true });
  await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  await m.ownership.claimWorktree(engine, 'default', root);
  await m.activation.activateSharedSkillPersistence(engine, { confirmQuiesced: true });
  const opCtx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } };
  return { engine, opCtx };
}

/** Put conversation pages, drain the persistence consumer and return the maintenance authority entries are made under. */
async function putMeetings(m: FactsMods, engine: BrainEngine, opCtx: unknown, ...slugs: string[]) {
  for (const slug of slugs) await m.pages.submitPageMutation(opCtx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: transcript } });
  await m.service.disposePersistenceConsumer(engine);
  const auth = await m.maint.maintenancePreflight(engine, 'default');
  expectThat(Boolean(auth), 'maintenancePreflight returned no authority after the pages were put');
  return auth;
}

/** One frozen entry for `slug` at its current generation: CLAIM (private when asked), plus the completion row when `scope` is full. */
async function freezeClaim(m: FactsMods, db: BrainEngine, auth: unknown, slug: string, o: { scope: 'full' | 'partial'; attempt: number; privateClaim: boolean }) {
  const page = await db.getPage(slug, { sourceId: 'default' });
  expectThat(Boolean(page), `page ${slug} was not stored`);
  const versionToken = await m.extractConv.currentConversationVersionToken(db, page);
  const input = { slug, versionToken, since: null, segmentLimit: 10 };
  const generation = await m.conv.conversationGeneration(db, auth, { ...input, page });
  const rows: Record<string, unknown>[] = [{ row_num: 0, source_markdown_slug: slug, source: m.audit.CONVERSATION_FACTS_SOURCE_PREFIX, fact: CLAIM,
    ...(o.privateClaim ? { visibility: 'private' } : {}) }];
  if (o.scope === 'full') rows.push({ row_num: 1, source_markdown_slug: slug, source: m.audit.TERMINAL_AUDIT_SOURCE, fact: 'EXTRACTION_COMPLETE',
    source_session: [m.audit.TERMINAL_AUDIT_SOURCE, slug, versionToken].join(':') });
  return m.conv.buildConversationPage(db, { engine: db.kind }, { ...input, generation, attempt: o.attempt, scope: o.scope }, rows,
    { newestEnd: null, visibility: 'world' });
}

/** One frozen full entry for `slug`: "Alice Example lives in <value>" on the person's location, plus the completion row. */
async function freezeLocation(m: FactsMods, db: BrainEngine, auth: unknown, slug: string, value: string) {
  const page = await db.getPage(slug, { sourceId: 'default' });
  expectThat(Boolean(page), `page ${slug} was not stored`);
  const versionToken = await m.extractConv.currentConversationVersionToken(db, page);
  const input = { slug, versionToken, since: null, segmentLimit: 10 };
  const generation = await m.conv.conversationGeneration(db, auth, { ...input, page });
  return m.conv.buildConversationPage(db, { engine: db.kind }, { ...input, generation, attempt: 0, scope: 'full' }, [
    { row_num: 0, source_markdown_slug: slug, source: m.audit.CONVERSATION_FACTS_SOURCE_PREFIX, fact: `Alice Example lives in ${value}`,
      entity_slug: PERSON, dimension: 'location', value, valid_from: new Date('2026-01-01') },
    { row_num: 1, source_markdown_slug: slug, source: m.audit.TERMINAL_AUDIT_SOURCE, fact: 'EXTRACTION_COMPLETE',
      source_session: [m.audit.TERMINAL_AUDIT_SOURCE, slug, versionToken].join(':') },
  ], { newestEnd: null, visibility: 'world' });
}

async function claimVisibility(db: BrainEngine, slug: string): Promise<string[]> {
  const rows = await db.executeRaw<{ visibility: string }>(
    "SELECT visibility FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND fact=$2 AND expired_at IS NULL ORDER BY id", [slug, CLAIM]);
  return rows.map((r) => r.visibility);
}

async function activeFacts(db: BrainEngine, slug: string): Promise<string[]> {
  const rows = await db.executeRaw<{ fact: string }>(
    "SELECT fact FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num, id", [slug]);
  return rows.map((r) => r.fact);
}

/** The parts of a submitConversationPages result a reader needs to see what happened to each entry. */
function outcome(r: any) {
  return { state: r?.state, committed: r?.committed, skipped: r?.skipped,
    pages: (r?.pages ?? []).map((p: any) => ({ status: p.status, reason: p.reason ?? null, page_outcome: p.page_outcome ?? null })) };
}

// ─── h1: a private fact turns world-visible again ─────────────────────────────────────────────────────────────────────

/**
 * Two extraction entries for one meeting page are made at the same page version. The newer one, applied first, marks a
 * claim private. The older one, applied second, still has the claim as world-visible. The older entry is stale and must
 * be skipped; on gbrain master it is applied, and the claim becomes visible to every reader again.
 *
 * Control: the newer entry is a full extraction (it writes new rows, so the page already looks changed). Probe: the
 * newer entry is a partial extraction, which narrows the existing claim in place and writes no new row.
 */
export const privateClaimCheck: MissedBugCheck = {
  id: 'facts-private-claim-stays-private',
  title: 'A fact made private stays private when an older extraction of the same page is applied after it',
  bug: 'A fact a newer extraction marked private becomes world-visible again when an older extraction of the same page is applied later.',
  async run(ctx, record) {
    const m = await loadFactsMods(ctx);
    let opCtx: unknown;
    const brain = await step(ctx.kind, record, 'managed brain setup', async () => { ({ opCtx } = await managedSetup(ctx, m)); return 'managed worktree claimed, persistence active'; }, { control: true });
    if (brain.status !== 'pass') return;
    for (const scope of ['full', 'partial'] as const) {
      const slug = `meetings/plan-sync-${scope}`;
      const control = scope === 'full';
      await step(ctx.kind, record, `${scope} narrowing, then the older world entry`, async () => {
        const db = ctx.engine;
        const auth = await putMeetings(m, db, opCtx, slug);
        const first = outcome(await m.conv.submitConversationPages(db, auth, [await freezeClaim(m, db, auth, slug, { scope: 'full', attempt: 0, privateClaim: false })]));
        expectSame({ state: first.state, committed: first.committed }, { state: 'committed', committed: 1 }, 'the first world entry');
        expectSame(await claimVisibility(db, slug), ['world'], 'claim visibility after the first entry');
        const narrowing = await freezeClaim(m, db, auth, slug, { scope, attempt: 1, privateClaim: true });
        const stale = await freezeClaim(m, db, auth, slug, { scope: 'full', attempt: 2, privateClaim: false });
        expectSame(stale.generation, narrowing.generation, 'both entries were made at the same page version');
        const narrowed = outcome(await m.conv.submitConversationPages(db, auth, [narrowing]));
        expectSame({ state: narrowed.state, committed: narrowed.committed }, { state: 'committed', committed: 1 }, `the ${scope} narrowing entry`);
        expectSame(await claimVisibility(db, slug), ['private'], `claim visibility after the ${scope} narrowing entry`);
        const late = outcome(await m.conv.submitConversationPages(db, auth, [stale]));
        const after = await claimVisibility(db, slug);
        expectSame({ older_entry: late.pages, visibility: after },
          { older_entry: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: late.pages[0]?.page_outcome ?? null }], visibility: ['private'] },
          `after the older world entry (submit result ${show(late)})`);
        return `older entry skipped as revision_conflict; claim visibility stays ${show(after)}`;
      }, { control });
    }
  },
};

// ─── h3: one older bad entry marks the page "not extractable" ─────────────────────────────────────────────────────────

/**
 * A fresh entry is applied, then an older entry made at the same version is correctly skipped. The same older entry,
 * resubmitted with a malformed setting (segment_limit is not a number), must be skipped the same way: it is stale, so
 * its bad setting does not matter. On gbrain master the bad setting is judged first and the page gets an
 * EXTRACTION_NOT_APPLICABLE outcome, which later normal extraction runs read as "skip this page".
 */
export const staleBadEntryCheck: MissedBugCheck = {
  id: 'facts-stale-bad-entry-ignored',
  title: 'An older extraction entry with a bad setting is skipped, and does not mark the page as not extractable',
  bug: 'One older, malformed extraction entry marks a page "not extractable", so normal extraction runs skip the page from then on.',
  async run(ctx, record) {
    const m = await loadFactsMods(ctx);
    let opCtx: unknown;
    const brain = await step(ctx.kind, record, 'managed brain setup', async () => { ({ opCtx } = await managedSetup(ctx, m)); return 'managed worktree claimed, persistence active'; }, { control: true });
    if (brain.status !== 'pass') return;
    const slug = 'meetings/plan-sync';
    const db = ctx.engine;
    let auth: unknown, stale: any, before: string[] = [];
    const control = await step(ctx.kind, record, 'fresh entry applies, older valid entry is skipped', async () => {
      auth = await putMeetings(m, db, opCtx, slug);
      const fresh = await freezeLocation(m, db, auth, slug, 'Oslo');
      stale = await freezeLocation(m, db, auth, slug, 'Paris');
      expectSame(stale.generation, fresh.generation, 'both entries were made at the same page version');
      const applied = outcome(await m.conv.submitConversationPages(db, auth, [fresh]));
      expectSame(applied.committed, 1, 'the fresh entry');
      before = await activeFacts(db, slug);
      const skipped = outcome(await m.conv.submitConversationPages(db, auth, [stale]));
      expectSame(skipped, { state: skipped.state, committed: 0, skipped: 1, pages: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: null }] }, 'the older valid entry');
      return `active facts ${show(before)}`;
    }, { control: true });
    if (control.status !== 'pass') return;
    await step(ctx.kind, record, 'the same older entry with a malformed setting', async () => {
      const malformed = { ...stale, attempt: 2, selectors: { since: null, segment_limit: 'not-a-number' } };
      const r = outcome(await m.conv.submitConversationPages(db, auth, [malformed]));
      const after = await activeFacts(db, slug);
      expectSame({ submit: r, active_facts: after },
        { submit: { state: r.state, committed: 0, skipped: 1, pages: [{ status: 'skipped', reason: 'revision_conflict', page_outcome: null }] }, active_facts: before },
        'after the malformed older entry');
      return 'skipped as revision_conflict with no page outcome; active facts unchanged, no EXTRACTION_NOT_APPLICABLE row';
    });
  },
};

// ─── h2: a forgotten fact reads as active again ───────────────────────────────────────────────────────────────────────

const fence = `---
title: Alice Example
type: person
---
# Alice Example

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded acme-example | fact | 1.0 | world | high | 2017-01-01 | 2032-01-01 | test |  |
| 2 | Joined acme-example | fact | 1.0 | world | high | 2030-01-01 |  | test |  |
| 3 | Left acme-example | fact | 1.0 | world | high | 2031-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;

/**
 * A person page keeps its facts in a Markdown table (the facts fence). A forget that marks fact 1 as replaced by fact 2
 * first expires the database row, then edits the Markdown under the page lock. If a normal fact pass (runExtractFacts,
 * which rebuilds rows from the Markdown) runs in that gap, it reads the not-yet-edited table and reactivates row 1.
 * gbrain must re-apply the expiry under the page lock, so row 1 ends expired and replaced by fact 2. On gbrain master the
 * row stays active while forget still reports success, until some later fact pass happens to fix it.
 *
 * The gap is reached deterministically: the engine is wrapped so the fact pass runs when forget first reads the source
 * path, which it does after the expiry commits and before it takes the page lock.
 */
export const forgetGapCheck: MissedBugCheck = {
  id: 'facts-forget-stays-forgotten',
  title: 'A forgotten fact stays forgotten when a fact pass runs between the forget and its Markdown edit',
  bug: 'After a forget, the replaced fact still reads as active until the next fact pass, while forget reports success.',
  async run(ctx, record) {
    const [cycle, importer, forget] = await Promise.all([
      ctx.load<Mod>('src/core/cycle/extract-facts.ts'), ctx.load<Mod>('src/core/import-file.ts'), ctx.load<Mod>('src/core/facts/forget.ts')]);
    const db = ctx.engine;
    const rowOne = async () => (await db.executeRaw<{ expired: boolean; superseded_by: number | null }>(
      'SELECT expired_at IS NOT NULL AS expired, superseded_by::int AS superseded_by FROM facts WHERE source_markdown_slug=$1 AND row_num=1', [PERSON]))[0];
    let ids: number[] = [];
    const setup = await step(ctx.kind, record, 'person page with a three-row facts table is indexed', async () => {
      const root = join(ctx.home, 'content');
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, `${PERSON}.md`), fence);
      await db.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      await db.setConfig('sync.write_through', 'true');
      const imported = await importer.importFromContent(db, PERSON, fence, { noEmbed: true, sourceId: 'default' });
      expectSame(imported?.status, 'imported', 'import of the person page');
      await cycle.runExtractFacts(db, { slugs: [PERSON] });
      ids = (await db.executeRaw<{ id: string }>('SELECT id FROM facts WHERE source_markdown_slug=$1 ORDER BY row_num', [PERSON])).map((r) => Number(r.id));
      expectSame(ids.length, 3, 'fact rows from the table');
      expectSame(await rowOne(), { expired: false, superseded_by: null }, 'row 1 before the forget');
      return `fact ids ${show(ids)}`;
    }, { control: true });
    if (setup.status !== 'pass') return;
    const [id, second] = ids;
    let inGap: unknown;
    let result: any;
    const reached = await step(ctx.kind, record, 'a fact pass runs in the forget gap', async () => {
      const actor = new Proxy(db, { get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop !== 'readSourceLocalPath') return value.bind(target);
        return async (...args: unknown[]) => {
          if (inGap === undefined) { inGap = await rowOne(); await cycle.runExtractFacts(db, { slugs: [PERSON] }); }
          return value.apply(target, args);
        };
      } });
      result = await forget.forgetFactInFence(actor, id, { supersededBy: { rowNum: 2, validUntil: new Date('2030-01-01'), factId: second } });
      expectThat(inGap !== undefined, 'forget never read the source path, so the gap was not reached');
      expectSame(inGap, { expired: true, superseded_by: second }, 'row 1 when the gap was reached (the expiry had committed)');
      return `forget returned ${show({ ok: result?.ok, path: result?.path })}`;
    }, { control: true });
    if (reached.status !== 'pass') return;
    await step(ctx.kind, record, 'row 1 is expired and replaced by fact 2 after the forget returns', async () => {
      const now = await rowOne();
      expectSame({ forget: { ok: result?.ok, path: result?.path }, row1: now }, { forget: { ok: true, path: 'fence' }, row1: { expired: true, superseded_by: second } },
        'after forget returned');
      return show(now);
    });
    await step(ctx.kind, record, 'row 1 stays expired after the next fact pass', async () => {
      await cycle.runExtractFacts(db, { slugs: [PERSON] });
      const now = await rowOne();
      expectSame(now, { expired: true, superseded_by: second }, 'row 1 after another fact pass');
      return show(now);
    });
  },
};

export const FACTS_CHECKS: readonly MissedBugCheck[] = [privateClaimCheck, forgetGapCheck, staleBadEntryCheck];

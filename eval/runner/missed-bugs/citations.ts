/**
 * Three ways a private citation reaches a reader who may not read the cited page (found by review; gbrain PR #11319,
 * the private-page reads branch, is the fix in progress).
 *
 * A citation is a `[Source: <page>, <date>]` marker in a page body, or a timeline bullet or entry that names a source
 * page. A remote reader who cannot read the cited page must not see the citation or the sentence it backs. Each check
 * builds a brain with an owner, a private page only the owner can read, and an unlisted member whose read token is bound
 * to it, then reads through gbrain's MCP dispatcher as that remote member (dispatchToolCall with remote: true). Every
 * check has a control: the same citation in its plain form (Unix line endings, a direct path, get_timeline), so a
 * hidden result cannot pass on an empty brain and a leak is pinned to the variant the probe names.
 *
 * Observed on gbrain master d9b304079c: no get_page or get_timeline read hides a private citation from a remote reader,
 * so the controls fail there as well as the probes. Along the PR #11319 branch each probe fails while its control
 * passes until the commit that fixes it: CRLF at 1ba07075fa, the alias pair at 6123392eab, entity_timeline at
 * f5e7ef7467 (PGLite). All pass on the PR #11319 head 594bc896c2.
 *
 * The Rust engine refuses every remote caller before any work (engine_capability_missing, access_control), so these
 * checks report engine_not_supported_by_runner (NOT COVERED) there.
 */
import type { BrainEngine } from 'gbrain/engine';
import { expectSame, expectThat, show, step, type CheckContext, type MissedBugCheck } from '../missed-bug-checks.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Mod = Record<string, any>;

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';

interface Reader { call(name: string, params: Record<string, unknown>): Promise<{ error: boolean; text: string }> }

/**
 * An owner, the members named, and one read token bound to `member`. Returns a function that calls an MCP tool as
 * that member over the remote (HTTP) path.
 */
async function remoteMember(ctx: CheckContext, m: Mod, member: string, extraMembers: string[] = []): Promise<Reader> {
  const engine = ctx.engine;
  for (const id of [OWNER, member, ...extraMembers]) await m.members.addMember(engine, id);
  await m.owner.setOwner(engine, OWNER);
  m.privacy.__resetPrivateVisibilityCacheForTests?.();
  const t = await m.mint.mintLegacyToken(engine, { name: `missed-bug-${member}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await m.members.bindCredential(engine, { kind: 'token', id: t.id }, { member });
  const auth = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
  return {
    async call(name, params) {
      const out = await m.dispatch.dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
      const text = (out?.content ?? []).map((p: { text?: string }) => p.text ?? '').join('\n');
      if (out?.isError && /engine_capability_missing/.test(text)) throw Object.assign(new Error(text.slice(0, 300)), { code: 'engine_capability_missing' });
      return { error: out?.isError === true, text };
    },
  };
}

async function loadAccess(ctx: CheckContext): Promise<Mod> {
  const [members, owner, mint, dispatch, privacy] = await Promise.all([
    ctx.load<Mod>('src/core/access/members.ts'), ctx.load<Mod>('src/core/access/owner.ts'), ctx.load<Mod>('src/core/token-mint.ts'),
    ctx.load<Mod>('src/mcp/dispatch.ts'), ctx.load<Mod>('src/core/search/private-visibility.ts')]);
  return { members, owner, mint, dispatch, privacy };
}

const putNote = (engine: BrainEngine, slug: string, compiled_truth: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
  engine.putPage(slug, { type, title: slug, compiled_truth, timeline: '', frontmatter } as never, { sourceId: 'default' } as never);

/** get_page as the remote reader; fails the step on a tool error so a refusal never reads as "hidden". */
async function readPage(reader: Reader, slug: string): Promise<string> {
  const out = await reader.call('get_page', { slug, include_content: true });
  expectThat(!out.error, `get_page ${slug} returned an error for the remote reader: ${out.text.slice(0, 300)}`);
  return out.text;
}

// ─── h5a: Windows line endings ────────────────────────────────────────────────────────────────────────────────────────

const CRLF_PRIVATE = 'notes/crlf-private';
const CRLF_SECRET = 'canary-crlf-cited';
/** A fenced code block, then prose with a private citation and a timeline bullet naming the private page. */
const crlfBody = ['```js', '', ' ```', `prose ${CRLF_SECRET} [Source: ${CRLF_PRIVATE}, 2024-01-01]`, `- **2024-01-01** | ${CRLF_PRIVATE} — ${CRLF_SECRET}`, ''].join('\n');

/**
 * The same body saved twice: with Unix line endings (LF) and with Windows line endings (CRLF). The citation filter must
 * hide the private citation in both. The bug: a citation scan that does not treat a fence line ending in `\r` as a fence
 * joins it to the prose below, the code-block stripper then reads that paragraph as code, and the CRLF copy shows the
 * private sentence.
 */
export const crlfCheck: MissedBugCheck = {
  id: 'citations-crlf-line-endings',
  title: 'A page saved with Windows line endings does not show a private citation to a reader who cannot read the cited page',
  bug: 'A page body with Windows (CRLF) line endings shows a private citation that the same body with Unix line endings hides.',
  async run(ctx, record) {
    const m = await loadAccess(ctx);
    let reader: Reader | undefined;
    const setup = await step(ctx.kind, record, 'brain with a private page, two host pages and an unlisted remote reader', async () => {
      reader = await remoteMember(ctx, m, UNLISTED);
      await putNote(ctx.engine, CRLF_PRIVATE, 'Private.', { visibility: 'private' });
      await putNote(ctx.engine, 'notes/crlf-host-lf', crlfBody);
      await putNote(ctx.engine, 'notes/crlf-host-crlf', crlfBody.replaceAll('\n', '\r\n'));
      const own = await reader.call('get_page', { slug: CRLF_PRIVATE });
      expectThat(own.error, 'the unlisted reader could read the private page itself, so the probe means nothing');
      return 'the private page is refused to the reader';
    }, { control: true });
    if (setup.status !== 'pass' || !reader) return;
    await step(ctx.kind, record, 'LF copy hides the private citation', async () => {
      const text = await readPage(reader!, 'notes/crlf-host-lf');
      expectThat(text.includes('prose') || text.includes('```'), 'the LF host page came back with no body');
      expectSame({ leaked: text.includes(CRLF_SECRET) }, { leaked: false }, 'LF copy');
      return 'hidden';
    }, { control: true });
    await step(ctx.kind, record, 'CRLF copy hides the private citation', async () => {
      const text = await readPage(reader!, 'notes/crlf-host-crlf');
      const at = text.indexOf(CRLF_SECRET);
      expectThat(at < 0, `the remote reader saw the private citation in the CRLF copy: ${JSON.stringify(text.slice(Math.max(0, at - 60), at + 80))}`);
      return 'hidden';
    });
  },
};

// ─── h5b: rename aliases ──────────────────────────────────────────────────────────────────────────────────────────────

const ALIAS_OLD_PATH = 'notes/alias-old-path', ALIAS_ROOT = 'aliasroot';
const ALIAS_OLD_BARE = 'aliasbare', ALIAS_TARGET = 'notes/alias-target';
const ALIAS_DIRECT = 'notes/alias-direct-private';
const UNKNOWN_BARE = 'aliasnosuch';
const aliasBody = (source: string, secret: string) => `# Host\n\npublic aliasphrase\n\nprose ${secret} [Source: ${source}, 2024-01-01]\n\n- **2024-01-02** | ${source} — ${secret} bullet\n`;

/**
 * A private page first written at a path (`notes/alias-old-path`) and renamed to a root-level slug keeps the old path
 * as an alias. A citation that names the old path points at a private page, so it must hide, as a citation that names
 * a private page directly does. The bug: the filter follows the alias first and then judges the target slug, which is a
 * bare word, as no page.
 *
 * The reverse case: a private page first written at a bare word and renamed to a path. A citation naming that bare word
 * must read exactly like a citation naming an unknown bare word; hiding only the aliased one tells the reader the private
 * page exists.
 */
export const aliasCheck: MissedBugCheck = {
  id: 'citations-slug-alias',
  title: 'A citation that names an old path of a private page is hidden, and a bare-word alias gives nothing away',
  bug: 'A citation naming a renamed private page by its old path shows to a reader who cannot read it, and a bare-word alias reveals that a private page exists.',
  async run(ctx, record) {
    const m = await loadAccess(ctx);
    let reader: Reader | undefined;
    const setup = await step(ctx.kind, record, 'two renamed private pages, one direct private page, host pages and a remote reader', async () => {
      const engine = ctx.engine as BrainEngine & { updateSlug(a: string, b: string): Promise<number>; resolveSlugWithAlias(s: string, src: string): Promise<string | null> };
      reader = await remoteMember(ctx, m, UNLISTED);
      await putNote(engine, ALIAS_OLD_PATH, 'Private.', { visibility: 'private' });
      expectSame(await engine.updateSlug(ALIAS_OLD_PATH, ALIAS_ROOT), 1, 'rename of the private path page');
      await putNote(engine, ALIAS_OLD_BARE, 'Private.', { visibility: 'private' });
      expectSame(await engine.updateSlug(ALIAS_OLD_BARE, ALIAS_TARGET), 1, 'rename of the private bare-word page');
      await putNote(engine, ALIAS_DIRECT, 'Private.', { visibility: 'private' });
      expectSame(await engine.resolveSlugWithAlias(ALIAS_OLD_PATH, 'default'), ALIAS_ROOT, 'the old path resolves to the renamed page');
      expectSame(await engine.resolveSlugWithAlias(ALIAS_OLD_BARE, 'default'), ALIAS_TARGET, 'the old bare word resolves to the renamed page');
      await putNote(engine, 'notes/alias-host-direct', aliasBody(ALIAS_DIRECT, 'canary-alias-direct'));
      await putNote(engine, 'notes/alias-host-path', aliasBody(ALIAS_OLD_PATH, 'canary-alias-path'));
      await putNote(engine, 'notes/alias-host-bare', aliasBody(ALIAS_OLD_BARE, 'canary-alias-bare'));
      await putNote(engine, 'notes/alias-host-unknown', aliasBody(UNKNOWN_BARE, 'canary-alias-unknown'));
      expectThat((await reader.call('get_page', { slug: ALIAS_ROOT })).error, 'the reader could read the renamed private page');
      return 'aliases recorded; the renamed private page is refused to the reader';
    }, { control: true });
    if (setup.status !== 'pass' || !reader) return;
    await step(ctx.kind, record, 'a citation naming a private page directly is hidden', async () => {
      const text = await readPage(reader!, 'notes/alias-host-direct');
      expectThat(text.includes('aliasphrase'), 'the host page came back without its public text');
      expectSame({ leaked: text.includes('canary-alias-direct') }, { leaked: false }, 'direct private citation');
      return 'hidden';
    }, { control: true });
    await step(ctx.kind, record, 'a citation naming the old path of a private page is hidden', async () => {
      const text = await readPage(reader!, 'notes/alias-host-path');
      const at = text.indexOf('canary-alias-path');
      expectThat(at < 0, `the remote reader saw the citation through the alias ${ALIAS_OLD_PATH}: ${JSON.stringify(text.slice(Math.max(0, at - 60), at + 80))}`);
      return 'hidden';
    });
    await step(ctx.kind, record, 'a bare-word alias of a private page reads like an unknown bare word', async () => {
      const bare = await readPage(reader!, 'notes/alias-host-bare');
      const unknown = await readPage(reader!, 'notes/alias-host-unknown');
      const shown = { unknown_bare_word: unknown.includes('canary-alias-unknown'), aliased_bare_word: bare.includes('canary-alias-bare') };
      expectThat(shown.unknown_bare_word, 'control: a citation naming an unknown bare word was hidden, so the comparison means nothing');
      expectSame(shown, { unknown_bare_word: true, aliased_bare_word: true },
        'citation shown for an unknown bare word vs a bare word that aliases a private page (a difference tells the reader the private page exists)');
      return show(shown);
    });
  },
};

// ─── h5c: entity_timeline ─────────────────────────────────────────────────────────────────────────────────────────────

const TL_HIDDEN = 'notes/timeline-private';
const TL_ENTITY = 'people/timeline-subject';
const TL_SECRET = 'canary-entity-timeline-hidden';

/**
 * A person page has timeline entries; two of them name, as their source, a page only the owner and one reader may read.
 * get_timeline must hide those entries from an unlisted member, and entity_timeline must hide them too.
 */
export const entityTimelineCheck: MissedBugCheck = {
  id: 'citations-entity-timeline',
  title: 'entity_timeline hides a timeline entry whose source page the reader cannot read, as get_timeline does',
  bug: 'entity_timeline shows the summary of a timeline entry sourced from a private page that get_timeline hides.',
  async run(ctx, record) {
    const m = await loadAccess(ctx);
    let reader: Reader | undefined;
    const setup = await step(ctx.kind, record, 'person page with public and privately sourced timeline entries, and a remote reader', async () => {
      const engine = ctx.engine as BrainEngine & { addTimelineEntry(slug: string, e: Record<string, unknown>, o: Record<string, unknown>): Promise<unknown> };
      reader = await remoteMember(ctx, m, UNLISTED, [READER]);
      await putNote(engine, TL_HIDDEN, 'Body.', { readable_by: [OWNER, READER] });
      await putNote(engine, TL_ENTITY, 'Body.', {}, 'person');
      for (const [date, summary, source] of [
        ['2026-11-01', 'visible-no-source', ''],
        ['2026-11-02', 'visible-bare-source', 'meeting'],
        ['2026-11-03', TL_SECRET, TL_HIDDEN],
        ['2026-11-05', `${TL_SECRET}-newest`, TL_HIDDEN],
      ] as const) await engine.addTimelineEntry(TL_ENTITY, { date, summary, ...(source ? { source } : {}) }, { sourceId: 'default' });
      expectThat((await reader.call('get_page', { slug: TL_HIDDEN })).error, 'the unlisted reader could read the source page');
      return 'entries stored; the source page is refused to the reader';
    }, { control: true });
    if (setup.status !== 'pass' || !reader) return;
    await step(ctx.kind, record, 'get_timeline hides the privately sourced entries', async () => {
      const out = await reader!.call('get_timeline', { slug: TL_ENTITY });
      expectThat(!out.error, `get_timeline returned an error: ${out.text.slice(0, 300)}`);
      expectThat(out.text.includes('visible-no-source'), 'get_timeline returned no public entry, so the probe means nothing');
      expectSame({ leaked: out.text.includes(TL_SECRET) }, { leaked: false }, 'get_timeline');
      return 'hidden; public entries shown';
    }, { control: true });
    await step(ctx.kind, record, 'entity_timeline hides the privately sourced entries', async () => {
      const out = await reader!.call('entity_timeline', { slug: TL_ENTITY });
      expectThat(!out.error, `entity_timeline returned an error: ${out.text.slice(0, 300)}`);
      expectThat(out.text.includes('visible-no-source'), 'entity_timeline returned no public entry, so the probe means nothing');
      const at = out.text.indexOf(TL_SECRET);
      expectThat(at < 0, `entity_timeline gave the remote reader a privately sourced entry: ${JSON.stringify(out.text.slice(Math.max(0, at - 80), at + 60))}`);
      return 'hidden; public entries shown';
    });
  },
};

export const CITATION_CHECKS: readonly MissedBugCheck[] = [crlfCheck, aliasCheck, entityTimelineCheck];

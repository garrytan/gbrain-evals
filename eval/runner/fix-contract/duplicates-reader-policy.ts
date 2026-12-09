/**
 * Contract derived from gbrain PR #11244 (squash fc290d86dcb1310d9beebcad4e363650d32f8abc, parent 308325ac69), cited at gbrain master 8b5bce24d40bac71b29835c872f3c9ad873e6fa9:
 *
 * - `extraction_pending` with `include: ['possible_duplicates']` lists recently created entity pages whose name (title, alias or slug
 *   basename) is one edit or one acronym letter from another entity's name; each row carries slug, name, source_id, created_at and the
 *   `near` pages, and the list's own `count` is the number of rows returned (src/core/ops/extraction.ts:153-158; src/core/review-lists.ts:83-122,
 *   `count: rows.length` at review-lists.ts:149).
 * - A remote caller reads only the pages its page-read policy allows (private, folder rules, readable_by, owner-only), here too: the
 *   entity names come from the read gated by `remoteReadFloorSql` when `excludePrivate` is set, so a hidden page never appears as a
 *   flagged row, a near match or an alias (src/core/ops/extraction.ts:136-142 and 156; src/core/entities/near-name.ts:158-168, the
 *   `${privacy}` conjunct at line 165). The trusted local caller sees the whole list.
 * - Known limit at master, not asserted: a remote member that a folder rule or readable_by names does NOT see that page in this list.
 *   `remoteReadFloorSql` (src/core/search/private-visibility.ts:617) tests access with an empty identity, unlike the per-caller
 *   `privatePagesFilterForCaller` (private-visibility.ts:682), so the list over-hides restricted pages and fails closed. The check
 *   asserts only that nothing hidden leaks; it does not claim that a named member sees its pages.
 * - The fix (the part that fails before it): the entity-name read also applies search's page gate for EVERY caller, remote and local,
 *   `buildVisibilityClause('p', 's', { minTrust })` (src/core/entities/near-name.ts:164-165; src/core/search/sql-ranking.ts:179). So a page
 *   marked in needs_rederive, a quarantined page, a page whose text projection is not served, a pinned-question page and a page of an
 *   archived source never shape the list. Before the fix the read was `p.deleted_at IS NULL` only, so these pages were flagged, named
 *   as `near` matches, and their aliases were matched, for remote callers and the local owner alike (PR test/review-lists.test.ts:249-266
 *   and 276-286; test/e2e/extraction-review-postgres.test.ts:130-182).
 * - The read floor applies as well: `listPossibleDuplicates` resolves it with `resolveReadEligibility(ctx)`, which is the connection's
 *   `minTrust` (a token that sets one) plus the `trust.read_policy = filter` floor, and hands it to `loadEntityNames` as `minTrust`
 *   (src/core/review-lists.ts:88-89). Inside the list a page below it is left out, and a remote caller with no floor still sees the
 *   page (PR test/review-lists.test.ts:305-330; test/e2e/extraction-review-postgres.test.ts:202-217). The brain-wide `filter` policy
 *   reaches that internal filter, and the check asserts the filtered list for it. A remote token that sets its own `minTrust` does
 *   not get a filtered list at master: the dispatcher refuses the call first with permission_denied ("extraction_pending cannot
 *   enforce this connection's trust floor", src/core/eligibility/registry.ts:82). The check accepts either a filtered list or that
 *   refusal for a floored token, and in both cases the untrusted page must not be shown.
 * - A page on the activation-served text revision still counts as served text (PR test/review-lists.test.ts:268-274), so the gate must
 *   not over-hide it.
 * - Rust: the operation reads through executeRaw, which the Rust engine refuses as raw_sql (src/core/rust-engine/members.ts:31-32), so the
 *   check records engine_not_supported_by_runner there.
 *
 * Fixture rule: a readable restricted page is modeled with `readable_by` only; adding `visibility: private` hides it from every member.
 */
import type { BrainEngine } from 'gbrain/engine';
import { expectThat, oneLine, step, toolJson, type ContractCheck } from '../fix-contract-checks.ts';

const SRC = 'team-src';
const OWNER_SRC = 'owner-src';
const ARCH_SRC = 'arch-src';
const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';
const ACTIVATION_SERVED_REVISION = '00000000-0000-0000-0000-000000000153';

const PUBLIC_A = 'companies/widgetco';
const PUBLIC_X = 'companies/widgetcx';
// The private page's slug and title are unrelated to Widgetco; only its alias Widgetcw makes it a near-name match.
const PRIVATE = 'companies/hidden-holdings';
const READERS = 'companies/widgetcr';
const FOLDER = 'member-b-vault/widgetcf';
const OWNER_A = 'companies/gadgetco';
const OWNER_X = 'companies/gadgetcx';

const page = (title: string, extra: string[] = []) => ['---', 'type: company', `title: ${title}`, ...extra, '---', `# ${title}`, '', 'Invented company page.'].join('\n');

interface ToolResult { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
type Dispatch = (e: BrainEngine, name: string, p: Record<string, unknown>, o: Record<string, unknown>) => Promise<ToolResult>;
type Dup = { count: number; rows: Array<{ slug: string; name: string; source_id: string; near: Array<{ slug: string; name: string }> }> };
type Listing = { count: number; rows: number; slugs: string[]; text: string };

export const duplicatesReaderPolicyCheck: ContractCheck = {
  id: 'duplicates-reader-policy',
  title: 'The possible-duplicates review list shows a remote caller only pages it may read and leaves out hidden pages for every caller',
  pr: 11244,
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

    const listing = (r: ToolResult, label: string): Listing => {
      const out = toolJson<{ possible_duplicates: Dup }>(r).possible_duplicates;
      expectThat(!!out && Array.isArray(out.rows), `${label}: the response has no possible_duplicates list`);
      const slugs = [...new Set(out.rows.flatMap((x) => [x.slug, ...x.near.map((n) => n.slug)]))].sort();
      return { count: out.count, rows: out.rows.length, slugs, text: JSON.stringify(out) };
    };
    const local = async (sourceId: string) => listing(await dispatch.dispatchToolCall(engine, 'extraction_pending', { include: ['possible_duplicates'] }, { remote: false, sourceId }), 'the local caller');

    const served = await step(kind, record, 'the possible-duplicates list answers a local caller on an empty brain', async () => {
      const got = await local('default');
      expectThat(got.count === 0 && got.rows === 0, `an empty brain listed ${got.count} possible duplicates`);
    });
    if (served.status !== 'pass') return;

    const tokens: Record<string, string> = {};
    const put = (slug: string, md: string, sourceId = SRC) => engine.transaction((tx) =>
      persistence.withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'sync' } }, () => importer.importFromContent(tx, slug, md, { sourceId, noEmbed: true })));
    // A real write (import) seals each page's text projection; a later frontmatter write clears it, so each hider reseals it and only the gate under test hides the page.
    const reseal = (slug: string) => engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1', [slug]);
    const projectionCurrent = async (slug: string) => {
      const [row] = await engine.executeRaw<{ current: boolean | null }>('SELECT text_projection_revision = knowledge_revision AS current FROM pages WHERE slug = $1', [slug]);
      return row?.current === true;
    };
    const remoteAs = async (token: string, sourceId: string, extraAuth: Record<string, unknown> = {}): Promise<Listing> => {
      const sql = sqlq.sqlQueryForEngine(engine);
      const provider = new oauth.GBrainOAuthProvider({ sql, transaction: (fn: (q: unknown) => Promise<unknown>) => engine.transaction((tx) => fn(sqlq.sqlQueryForEngine(tx)) as Promise<never>) });
      const auth = { ...(await provider.verifyAccessToken(token)), ...extraAuth };
      const federated = await resolver.noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
      return listing(await dispatch.dispatchToolCall(engine, 'extraction_pending', { include: ['possible_duplicates'] }, {
        remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'], ...(federated ? { localFederatedSourceIds: federated } : {}),
      }), 'the remote caller');
    };
    const shows = (got: Listing, slug: string) => got.slugs.includes(slug);
    const same = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

    const control = await step(kind, record, 'control: the trusted local caller sees the near-name pairs of both sources, including every restricted page', async () => {
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [SRC, '{}']);
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [OWNER_SRC, JSON.stringify({ owner_only: true })]);
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO NOTHING', [ARCH_SRC, '{}']);
      for (const id of [OWNER, ALICE, BOB]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      await owner.setOwner(engine, OWNER);
      await policy.proposeRevision(engine, SRC, [{ id: 'member-b-vault', prefix: 'member-b-vault/', readable_by: [`member:${BOB}`] }], { origin: 'cli', store: 'database' });
      const grants: Array<[string, string, string[]]> = [['alice', ALICE, [SRC]], ['bob', BOB, [SRC]], ['alice-owner-src', ALICE, [OWNER_SRC]]];
      for (const [key, member, sourceGrant] of grants) {
        const minted = await mint.mintLegacyToken(engine, { name: `dups-${key}`, scopes: ['read'], takesHolders: ['world'], sourceGrant });
        await members.bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        tokens[key] = minted.token;
      }
      // Five company pages in the team source, each one letter from Widgetco; the private page is near only through its alias.
      await put(PUBLIC_A, page('Widgetco'));
      await put(PUBLIC_X, page('Widgetcx'));
      await put(PRIVATE, page('Hidden Holdings', ['visibility: private', 'aliases: [Widgetcw]']));
      await put(READERS, page('Widgetcr', [`readable_by: [${BOB}]`]));
      await put(FOLDER, page('Widgetcf'));
      await put(OWNER_A, page('Gadgetco'), OWNER_SRC);
      await put(OWNER_X, page('Gadgetcx'), OWNER_SRC);
      const team = await local(SRC);
      const want = [PUBLIC_A, PUBLIC_X, PRIVATE, READERS, FOLDER];
      expectThat(same(team.slugs, want) && team.count === team.rows && team.rows > 0,
        `the local team-src list names ${JSON.stringify(team.slugs)} (count ${team.count}, rows ${team.rows}), not the five company pages ${JSON.stringify(want)}`);
      const own = await local(OWNER_SRC);
      expectThat(same(own.slugs, [OWNER_A, OWNER_X]), `the local owner-src list names ${JSON.stringify(own.slugs)}, not the two owner-only pages`);
    });
    if (control.status !== 'pass') return;

    await step(kind, record, 'a remote member a folder rule and readable_by name never sees the private page or its alias, and sees the public pair', async () => {
      // Observation, not asserted: at master this member does not see the readable_by or folder pages in this list either (the name read uses
      // remoteReadFloorSql, which tests access with an empty identity), so the check pins only what the PR's own tests pin: nothing hidden leaks.
      const got = await remoteAs(tokens.bob!, SRC);
      expectThat(shows(got, PUBLIC_A) && shows(got, PUBLIC_X), `the member saw ${JSON.stringify(got.slugs)}, not the public pair ${PUBLIC_A} and ${PUBLIC_X}`);
      expectThat(!shows(got, PRIVATE) && !got.text.includes('Hidden Holdings') && !got.text.includes('Widgetcw'), `the member's list names the private page or its alias: ${JSON.stringify(got.slugs)}`);
      expectThat(got.count === got.rows, `the member's count is ${got.count} for ${got.rows} rows`);
      return { step: 'a remote member a folder rule and readable_by name never sees the private page or its alias, and sees the public pair', status: 'pass', detail: `saw ${got.slugs.map((x) => x.split('/').pop()).join(',')}` };
    });
    await step(kind, record, 'a remote member no restriction names sees only the public pair, never the private, folder or readable_by page or the alias', async () => {
      const got = await remoteAs(tokens.alice!, SRC);
      expectThat(same(got.slugs, [PUBLIC_A, PUBLIC_X]), `the member saw ${JSON.stringify(got.slugs)}; expected only ${PUBLIC_A} and ${PUBLIC_X}`);
      expectThat(got.count === got.rows && got.rows > 0, `the member's count is ${got.count} for ${got.rows} rows`);
      for (const hidden of ['Hidden Holdings', 'hidden-holdings', 'Widgetcw', 'Widgetcr', 'Widgetcf', 'widgetcr', 'widgetcf']) expectThat(!got.text.includes(hidden), `the member's list names the hidden page text "${hidden}"`);
    });
    await step(kind, record, 'a remote member reading the owner-only source sees no duplicates and a count of 0', async () => {
      const got = await remoteAs(tokens['alice-owner-src']!, OWNER_SRC);
      expectThat(got.rows === 0 && got.count === 0 && !got.text.includes('adgetc'), `the member saw ${JSON.stringify(got.slugs)} (count ${got.count}, rows ${got.rows}) in the owner-only source`);
    });
    await step(kind, record, 'the trusted local caller still sees the full list in one source and in the all-sources sentinel read of the team source', async () => {
      const team = await local(SRC);
      expectThat(same(team.slugs, [PUBLIC_A, PUBLIC_X, PRIVATE, READERS, FOLDER]) && team.count === team.rows, `the local list names ${JSON.stringify(team.slugs)} (count ${team.count}, rows ${team.rows})`);
      const all = await local(sourceIds.ALL_SOURCES);
      expectThat(all.count === all.rows, `the all-sources count ${all.count} does not match its ${all.rows} rows`);
    });

    // ─── The pages search hides (buildVisibilityClause): the part of the fix that fails before it ───────────────────
    // Each gate gets its own trio: <name>a and <name>x are visible and near each other. The third page, <name>-holdings titled
    // "<Name> Holdings", is near them only through its alias <Name>q, so the control proves the alias match before the gate hides it.
    const trio = async (name: string, sourceId = SRC, qExtra: string[] = []) => {
      const T = name.charAt(0).toUpperCase() + name.slice(1);
      const slugs = { a: `companies/${name}a`, x: `companies/${name}x`, q: `companies/${name}-holdings` };
      await put(slugs.a, page(`${T}a`), sourceId);
      await put(slugs.x, page(`${T}x`), sourceId);
      await put(slugs.q, page(`${T} Holdings`, [`aliases: [${T}q]`, ...qExtra]), sourceId);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE text_projection_revision IS NULL');
      return { ...slugs, T };
    };
    const readers = (sourceId: string, extraAuth: Record<string, unknown> = {}): Array<[string, () => Promise<Listing>]> => [
      ['the local owner', () => local(sourceId)],
      ['a remote member', () => remoteAs(tokens.alice!, sourceId, extraAuth)],
    ];
    const hiddenFor = async (name: string, t: Awaited<ReturnType<typeof trio>>, hide: () => Promise<void>, o: { sourceId?: string; remote?: boolean; floor?: boolean } = {}) => {
      const sourceId = o.sourceId ?? SRC;
      const callers = readers(sourceId).filter(([who]) => o.remote !== false || who === 'the local owner');
      // Control first: every caller lists the page while it is not hidden.
      for (const [who, read] of callers) {
        const before = await read();
        expectThat(shows(before, t.q) && shows(before, t.a) && shows(before, t.x) && before.text.includes(t.q),
          `control: before ${name}, ${who} saw ${JSON.stringify(before.slugs)}; expected ${t.a}, ${t.x} and ${t.q}`);
      }
      await hide();
      const seen: string[] = [];
      for (const [who, read] of callers) {
        const after = await read();
        const leaked = [t.q, `${t.T} Holdings`, `${t.T}q`].filter((s) => after.text.includes(s));
        expectThat(leaked.length === 0, `${who} still sees the ${name} page after it is hidden: ${JSON.stringify(leaked)} in ${JSON.stringify(after.slugs)}`);
        expectThat(shows(after, t.a) && shows(after, t.x) && after.count === after.rows, `${who} lost the visible pair after ${name}: ${JSON.stringify(after.slugs)} (count ${after.count}, rows ${after.rows})`);
        seen.push(`${who}: ${after.slugs.map((s) => s.split('/').pop()).join(',')}`);
      }
      return seen.join('; ');
    };

    await step(kind, record, 'a page marked needs_rederive, with its alias, never shapes the list for the local owner or a remote member', async () => {
      const t = await trio('nimbus');
      const detail = await hiddenFor('needs_rederive', t, async () => {
        const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [t.q]);
        await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, $2, 'test')", [String(row!.id), SRC]);
      });
      return { step: 'a page marked needs_rederive, with its alias, never shapes the list for the local owner or a remote member', status: 'pass', detail };
    });
    await step(kind, record, 'a quarantined page never shapes the list for the local owner or a remote member', async () => {
      const t = await trio('quasar');
      const detail = await hiddenFor('quarantine', t, async () => {
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"junk_pattern","detail":"test"}}'::jsonb WHERE slug = $1`, [t.q]);
        await reseal(t.q);
        expectThat(await projectionCurrent(t.q), 'the quarantined page lost its sealed text projection, so another gate would hide it');
      });
      return { step: 'a quarantined page never shapes the list for the local owner or a remote member', status: 'pass', detail };
    });
    await step(kind, record, 'a page holding a pinned question never shapes the list for the local owner or a remote member', async () => {
      const t = await trio('pylon');
      const detail = await hiddenFor('pinned question', t, async () => {
        await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"pinned_question":{"text":"test"}}'::jsonb WHERE slug = $1`, [t.q]);
        await reseal(t.q);
        expectThat(await projectionCurrent(t.q), 'the pinned-question page lost its sealed text projection, so another gate would hide it');
      });
      return { step: 'a page holding a pinned question never shapes the list for the local owner or a remote member', status: 'pass', detail };
    });
    await step(kind, record, 'a page whose served text projection is not current never shapes the list, and one on the activation-served revision still does', async () => {
      const t = await trio('zephyr');
      const act = await trio('argent');
      const detail = await hiddenFor('unserved text projection', t, async () => {
        await engine.executeRaw('UPDATE pages SET text_projection_revision = NULL WHERE slug = $1', [t.q]);
      });
      await engine.executeRaw('UPDATE pages SET text_projection_revision = $1::uuid WHERE slug = $2', [ACTIVATION_SERVED_REVISION, act.q]);
      for (const [who, read] of readers(SRC)) {
        const got = await read();
        expectThat(shows(got, act.q) && shows(got, act.a), `${who} lost the page on the activation-served revision: ${JSON.stringify(got.slugs)}`);
      }
      return { step: 'a page whose served text projection is not current never shapes the list, and one on the activation-served revision still does', status: 'pass', detail };
    });
    await step(kind, record, 'pages of an archived source never shape the list for the local owner', async () => {
      const [a, x] = [`companies/ember-a`, `companies/ember-x`];
      await put(a, page('Embera'), ARCH_SRC);
      await put(x, page('Emberx'), ARCH_SRC);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE text_projection_revision IS NULL');
      const live = await local(ARCH_SRC);
      expectThat(live.slugs.length === 2 && live.count === live.rows, `control: the live source listed ${JSON.stringify(live.slugs)}, not its two near-name pages`);
      await engine.executeRaw('UPDATE sources SET archived = true, archived_at = now() WHERE id = $1', [ARCH_SRC]);
      const after = await local(ARCH_SRC);
      expectThat(after.rows === 0 && after.count === 0 && !after.text.includes('ember'), `the archived source still lists ${JSON.stringify(after.slugs)} (count ${after.count}, rows ${after.rows})`);
      return { step: 'pages of an archived source never shape the list for the local owner', status: 'pass', detail: `live ${live.slugs.length} pages, archived ${after.rows} rows` };
    });
    await step(kind, record, 'a page below a remote token read floor never shapes the list, and a member without a floor still sees it', async () => {
      const t = await trio('tundra');
      await engine.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug = $1", [t.q]);
      await reseal(t.q);
      const open = await remoteAs(tokens.alice!, SRC);
      expectThat(shows(open, t.q), `control: a member with no floor saw ${JSON.stringify(open.slugs)} without ${t.q}`);
      // At master a connection that sets a read floor is refused outright (extraction_pending cannot enforce it); the PR's own test saw the
      // list filtered instead. Either way the untrusted page must not be shown, so a permission_denied answer is the safe form of this contract.
      let floored: Listing | null = null;
      let refusal = '';
      try {
        floored = await remoteAs(tokens.alice!, SRC, { minTrust: 'unknown' });
      } catch (e) {
        refusal = oneLine(e);
        expectThat(/permission_denied/.test(refusal), `the floored member's read failed with something other than a refusal: ${refusal}`);
      }
      if (floored) {
        expectThat(!floored.text.includes(t.q) && !floored.text.includes(`${t.T}q`) && !floored.text.includes(`${t.T} Holdings`), `the floored member still sees the untrusted page: ${JSON.stringify(floored.slugs)}`);
        expectThat(shows(floored, t.a) && shows(floored, t.x) && floored.count === floored.rows, `the floored member lost the trusted pair: ${JSON.stringify(floored.slugs)}`);
      }
      return { step: 'a page below a remote token read floor never shapes the list, and a member without a floor still sees it', status: 'pass',
        detail: floored ? `open ${open.slugs.length} pages, floored ${floored.slugs.length}` : `open ${open.slugs.length} pages, floored member refused: ${refusal.slice(0, 120)}` };
    });
    await step(kind, record, 'a page below the brain-wide filter read policy never shapes the list for the local owner or a remote member', async () => {
      const t = await trio('vortex');
      await engine.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug = $1", [t.q]);
      await reseal(t.q);
      let detail = '';
      try {
        await engine.setConfig('trust.read_policy', 'label');
        for (const [who, read] of readers(SRC)) expectThat(shows(await read(), t.q), `control: ${who} does not see ${t.q} under the label policy`);
        await engine.setConfig('trust.read_policy', 'filter');
        const seen: string[] = [];
        for (const [who, read] of readers(SRC)) {
          const got = await read();
          expectThat(!got.text.includes(t.q) && !got.text.includes(`${t.T}q`) && !got.text.includes(`${t.T} Holdings`), `${who} still sees the untrusted page under the filter policy: ${JSON.stringify(got.slugs)}`);
          expectThat(shows(got, t.a) && shows(got, t.x) && got.count === got.rows, `${who} lost the trusted pair under the filter policy: ${JSON.stringify(got.slugs)}`);
          seen.push(`${who}: ${got.slugs.length} pages`);
        }
        detail = seen.join('; ');
      } finally {
        await engine.setConfig('trust.read_policy', 'label');
      }
      return { step: 'a page below the brain-wide filter read policy never shapes the list for the local owner or a remote member', status: 'pass', detail };
    });
  },
};

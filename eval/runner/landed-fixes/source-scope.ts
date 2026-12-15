/**
 * Source-scope and optional-timeline privacy checks for gbrain's remote read path. Three checks:
 *
 * An empty allowed-source list (`auth.allowedSources: []`) must read nothing, on the two paths a remote credential's
 * grant travels:
 *  - `source-scope-empty-grant-ops`: the operation path. `sourceScopeOpts` (src/core/ops/context.ts) turns a
 *    credential's `auth.allowedSources` into the `sourceIds` filter of every read op. The engines read an EMPTY
 *    `sourceIds` list as "no filter", so a grant of `[]` that reached the engine unguarded would read every source.
 *  - `source-scope-empty-grant-delegated`: the delegated tools path. `guardDelegatedTools`
 *    (src/core/minions/delegated-tools.ts) hands `effectiveDelegation(...).readSources` (src/core/minions/delegated-policy.ts)
 *    to `buildBrainTools` as `allowedSources`. A job whose read-source list ends up empty must be refused, not
 *    run with an empty (unfiltered, or bound-source-only) list.
 *
 * `get-page-timeline-entries-privacy` (gbrain PR #11481): get_page with `include_timeline_entries` must apply the secret
 * redaction, the quarantine omission and the room marks that get_timeline and the page body already apply. Its pre-fix
 * build is the fix commit's parent, b1ec66219681.
 *
 * There is no recent fix pull request for either empty-list guard, and the pull requests that introduced them are too old for the
 * harness to load as a parent build (they sit under hundreds of later commits). The pre-fix build for those two checks is
 * gbrain master 90bbfb930e with only the guards reverted, local branch `vorflux/revert-empty-sources`; its commit message
 * lists exactly what it reverts.
 *
 * On the Rust engine the seeding step (addSource, importFromContent) stops at engine_capability_missing (raw SQL), and the
 * delegated check also creates its OAuth client through raw SQL, so both checks report engine_not_supported_by_runner
 * (NOT COVERED) there.
 */
import { expectSame, expectThat, show, step, type CheckContext, type LandedFixCheck } from '../landed-fix-checks.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Mod = Record<string, any>;

const ALPHA = 'alpha', BETA = 'beta';
const ALPHA_SLUG = 'notes/alpha-roadmap', BETA_SLUG = 'notes/beta-roadmap';
const ALPHA_CANARY = 'canaryalphaquokka', BETA_CANARY = 'canarybetawombat';

/** Two sources, each holding one page with its own canary word that the other source's page never mentions. */
async function seedTwoSources(ctx: CheckContext): Promise<void> {
  const [{ addSource }, { importFromContent }] = await Promise.all([ctx.load<Mod>('src/core/sources-ops.ts'), ctx.load<Mod>('src/core/import-file.ts')]);
  for (const id of [ALPHA, BETA]) await addSource(ctx.engine, { id, name: id, federated: true });
  await importFromContent(ctx.engine, ALPHA_SLUG, `---\ntitle: Alpha roadmap\ntype: note\n---\nThe alpha roadmap mentions ${ALPHA_CANARY} and the shared word planning.`, { noEmbed: true, sourceId: ALPHA });
  await importFromContent(ctx.engine, BETA_SLUG, `---\ntitle: Beta roadmap\ntype: note\n---\nThe beta roadmap mentions ${BETA_CANARY} and the shared word planning.`, { noEmbed: true, sourceId: BETA });
}

interface Caller { call(name: string, params: Record<string, unknown>): Promise<{ error: boolean; text: string }> }

/**
 * A remote (HTTP) caller whose credential carries `allowedSources` and resolved write source `sourceId`, calling through
 * gbrain's MCP dispatcher the way serve-http does. A typed engine refusal becomes engine_capability_missing.
 */
function remoteCaller(ctx: CheckContext, dispatch: Mod, grant: { sourceId: string; allowedSources: string[] }): Caller {
  const auth = {
    token: '', clientId: 'landed-fix-client', clientName: 'landed-fix-client', scopes: ['read'],
    principal: { kind: 'oauth_client', id: 'landed-fix-client' },
    sourceId: grant.sourceId, allowedSources: grant.allowedSources, hasSourceGrant: true,
  };
  return {
    async call(name, params) {
      const out = await dispatch.dispatchToolCall(ctx.engine, name, params, { remote: true, transport: 'http', auth, sourceId: grant.sourceId, takesHoldersAllowList: ['world'] });
      const text = (out?.content ?? []).map((p: { text?: string }) => p.text ?? '').join('\n');
      if (out?.isError && /engine_capability_missing/.test(text)) throw Object.assign(new Error(text.slice(0, 300)), { code: 'engine_capability_missing' });
      return { error: out?.isError === true, text };
    },
  };
}

/** The reads that must stay inside the grant. */
const READS: ReadonlyArray<{ name: string; tool: string; params: Record<string, unknown> }> = [
  { name: 'search', tool: 'search', params: { query: 'planning', limit: 20 } },
  { name: 'query', tool: 'query', params: { query: 'planning roadmap', limit: 20, expand: false } },
  { name: 'list_pages', tool: 'list_pages', params: { limit: 50 } },
  { name: 'get_page alpha', tool: 'get_page', params: { slug: ALPHA_SLUG } },
  { name: 'get_page beta', tool: 'get_page', params: { slug: BETA_SLUG } },
];

const leaks = (text: string) => ({ alpha: text.includes(ALPHA_CANARY) || text.includes(ALPHA_SLUG), beta: text.includes(BETA_CANARY) || text.includes(BETA_SLUG) });

/** Run every read as `caller`; return what each one showed. A tool error is a refusal (nothing shown), reported as such. */
async function readAll(caller: Caller): Promise<Record<string, { refused: boolean; alpha: boolean; beta: boolean }>> {
  const out: Record<string, { refused: boolean; alpha: boolean; beta: boolean }> = {};
  for (const r of READS) {
    const got = await caller.call(r.tool, r.params);
    // A refusal's text may name the slug that was asked for; only a result that came back can show a page.
    out[r.name] = { refused: got.error, ...(got.error ? { alpha: false, beta: false } : leaks(got.text)) };
  }
  return out;
}

const fixCommit996 = '488e4824e84d749a075bd3761b36c13e526bfbf8';
const fixCommit5006 = '1fc8b6c2d8c3cf10e7a3d86fc9a6c5ab4075e5f0';
const REVERT_BRANCH = 'vorflux/revert-empty-sources';
const REVERT_COMMIT = '1bd78132ec2736eb5301fd66de335128da686344';

export const emptyGrantOpsCheck: LandedFixCheck = {
  id: 'source-scope-empty-grant-ops',
  title: 'A remote credential whose allowed-source list is empty reads no page from any source',
  bug: 'A remote credential granting an empty list of readable sources reads pages from every source, because the empty list is taken as "no filter".',
  fix: {
    pr: 996,
    fix_commit: fixCommit996,
    pre_fix: `${REVERT_COMMIT} (local branch ${REVERT_BRANCH}: gbrain master 90bbfb930e with the empty-list guards of sourceScopeOpts reverted; the introducing pull request #996 is too old to load)`,
  },
  async run(ctx, record) {
    const dispatch = await ctx.load<Mod>('src/mcp/dispatch.ts');
    const setup = await step(ctx.kind, record, 'two sources each hold one canary page', async () => {
      await seedTwoSources(ctx);
      const rows = await ctx.engine.listPages({ sourceIds: [ALPHA, BETA], limit: 50 } as never);
      expectSame(rows.map(p => p.slug).sort(), [ALPHA_SLUG, BETA_SLUG], 'pages stored in the two sources');
      return 'alpha and beta each hold their canary page';
    }, { control: true });
    if (setup.status !== 'pass') return;

    const both = await step(ctx.kind, record, 'a credential granting both sources reads both canary pages', async () => {
      const seen = await readAll(remoteCaller(ctx, dispatch, { sourceId: ALPHA, allowedSources: [ALPHA, BETA] }));
      for (const name of ['search', 'list_pages', 'get_page alpha', 'get_page beta']) {
        expectThat(!seen[name].refused, `control: ${name} was refused for a credential that grants both sources: ${show(seen)}`);
      }
      expectThat(seen.search.alpha && seen.search.beta, `control: search did not show both canary pages: ${show(seen.search)}`);
      expectThat(seen.list_pages.alpha && seen.list_pages.beta, `control: list_pages did not show both pages: ${show(seen.list_pages)}`);
      expectThat(seen['get_page alpha'].alpha && seen['get_page beta'].beta, `control: get_page did not return the pages: ${show(seen)}`);
      return 'both canary pages come back through search, list_pages and get_page';
    }, { control: true });
    const one = await step(ctx.kind, record, 'a credential granting only alpha reads alpha and nothing of beta', async () => {
      const seen = await readAll(remoteCaller(ctx, dispatch, { sourceId: ALPHA, allowedSources: [ALPHA] }));
      expectThat(seen.search.alpha && seen.list_pages.alpha && seen['get_page alpha'].alpha, `control: the alpha-only credential did not read alpha: ${show(seen)}`);
      for (const [name, v] of Object.entries(seen)) expectThat(!v.beta, `control: the alpha-only credential saw beta through ${name}: ${show(seen)}`);
      return 'alpha only';
    }, { control: true });
    if (both.status !== 'pass' || one.status !== 'pass') return;

    // The shape a scoped grant with no live source takes in scope-middleware: write source '__denied__', empty list.
    await step(ctx.kind, record, 'a credential with an empty allowed-source list reads no page (resolved source __denied__)', async () => {
      const seen = await readAll(remoteCaller(ctx, dispatch, { sourceId: '__denied__', allowedSources: [] }));
      const shown = Object.entries(seen).filter(([, v]) => v.alpha || v.beta).map(([k, v]) => `${k}: ${show(v)}`);
      expectThat(shown.length === 0, `an empty allowed-source list read pages: ${shown.join('; ')}`);
      return `nothing shown (${Object.entries(seen).map(([k, v]) => `${k}${v.refused ? ' refused' : ' empty'}`).join(', ')})`;
    });
    // A programmatic caller that resolved no write source at all (sourceScopeOpts's last guard): call the op handlers
    // directly, since the dispatcher refuses a remote call with no source before it gets that far.
    await step(ctx.kind, record, 'a remote context with an empty allowed-source list and no resolved source reads no page', async () => {
      const ops = await ctx.load<Mod>('src/core/operations.ts');
      const shown: string[] = [];
      const noSource = { engine: ctx.engine, config: { engine: ctx.kind }, dryRun: false, remote: true, transport: 'http',
        logger: { info() {}, warn() {}, error() {} }, auth: { token: '', scopes: ['read'], allowedSources: [] as string[] } };
      for (const r of READS) {
        const op = ops.operationsByName[r.tool];
        expectThat(!!op, `control: operation ${r.tool} is missing`);
        let text = '';
        try { text = JSON.stringify(await op.handler({ ...noSource }, r.params)); } catch { continue; }  // a thrown refusal reads nothing
        const seen = leaks(text);
        if (seen.alpha || seen.beta) shown.push(`${r.name}: ${show(seen)}`);
      }
      expectThat(shown.length === 0, `an empty allowed-source list with no resolved source read pages: ${shown.join('; ')}`);
      return 'every read refused';
    });
  },
};

// ─── delegated tools path ─────────────────────────────────────────────────────────────────────────────────────────────

const CLIENT = 'landed-fix-agent';
const DELEGATED_TOOLS = ['get_page', 'search', 'list_pages'];

/**
 * A delegated agent job as the queue runs it: an OAuth client bound to `alpha` that may read only `alpha`, a submission
 * snapshot taken from its grant, and the production tool registry (`guardDelegatedTools` over `buildBrainTools`).
 * `readSources` replaces the snapshot's frozen read-source list, which is how a stored job ends up with a list that no
 * longer names the source it is bound to.
 */
async function delegatedTools(ctx: CheckContext, readSources?: string[]): Promise<Map<string, (params: Record<string, unknown>) => Promise<string>>> {
  const engine = ctx.engine;
  await engine.executeRaw(`INSERT INTO oauth_clients
    (client_id, client_name, client_secret_hash, scope, grant_types, redirect_uris, token_endpoint_auth_method,
     source_id, bound_source_id, federated_read, bound_tools, delegated_namespace, delegated_slug_prefixes)
    VALUES ($1,$1,'','agent',ARRAY['client_credentials'],ARRAY[]::text[],'client_secret_post',
      'alpha','alpha',ARRAY['alpha'],$2::text[],'prefixes',ARRAY['wiki/agents/*'])`, [CLIENT, DELEGATED_TOOLS]);
  const [policy, tools, brain] = await Promise.all([
    ctx.load<Mod>('src/core/minions/delegated-policy.ts'), ctx.load<Mod>('src/core/minions/delegated-tools.ts'), ctx.load<Mod>('src/core/minions/tools/brain-allowlist.ts')]);
  const taken = policy.submissionSnapshot(await policy.currentDelegationGrant(engine, CLIENT), {});
  // A stored job cannot hold an empty list (snapshotFromJob rejects it), so an empty list goes in as the snapshot itself.
  const stored = readSources?.length === 0 ? { ...taken, readSources }
    : policy.snapshotFromJob({ __owner_client_id: CLIENT, __delegation_grant: readSources ? { ...taken, readSources } : taken });
  const config = { engine: ctx.kind };
  const jobId = 7001;
  const guarded = tools.guardDelegatedTools(engine, config, stored, jobId, brain.buildBrainTools({ engine, config, subagentId: jobId }), false, true) as Array<{ name: string; execute(i: unknown, c: unknown): Promise<unknown> }>;
  const out = new Map<string, (params: Record<string, unknown>) => Promise<string>>();
  for (const t of guarded) out.set(t.name, async params => JSON.stringify(await t.execute(params, { engine, jobId, remote: true })));
  return out;
}

const DELEGATED_READS: ReadonlyArray<{ name: string; tool: string; params: Record<string, unknown> }> = [
  { name: 'brain_search', tool: 'brain_search', params: { query: 'planning', limit: 20 } },
  { name: 'brain_list_pages', tool: 'brain_list_pages', params: { limit: 50 } },
  { name: 'brain_get_page alpha', tool: 'brain_get_page', params: { slug: ALPHA_SLUG } },
  { name: 'brain_get_page beta', tool: 'brain_get_page', params: { slug: BETA_SLUG } },
];

export const emptyGrantDelegatedCheck: LandedFixCheck = {
  id: 'source-scope-empty-grant-delegated',
  title: 'A delegated job whose read-source list is empty is refused, and reads no page through brain_* tools',
  bug: 'A delegated agent job whose granted read sources came to nothing still ran its brain_* tools with the empty list and read pages.',
  fix: {
    pr: 5006,
    fix_commit: fixCommit5006,
    pre_fix: `${REVERT_COMMIT} (local branch ${REVERT_BRANCH}: gbrain master 90bbfb930e with the read-source clause of effectiveDelegation reverted; the introducing pull request #5006 is too old to load)`,
  },
  async run(ctx, record) {
    const setup = await step(ctx.kind, record, 'two sources each hold one canary page', async () => {
      await seedTwoSources(ctx);
      return 'alpha and beta each hold their canary page';
    }, { control: true });
    if (setup.status !== 'pass') return;

    const control = await step(ctx.kind, record, 'a job whose read sources are [alpha] reads alpha and nothing of beta', async () => {
      const tools = await delegatedTools(ctx);
      const seen: Record<string, { alpha: boolean; beta: boolean; refused: boolean }> = {};
      for (const r of DELEGATED_READS) {
        try { seen[r.name] = { refused: false, ...leaks(await tools.get(r.tool)!(r.params)) }; } catch { seen[r.name] = { refused: true, alpha: false, beta: false }; }
      }
      expectThat(seen.brain_search.alpha && seen.brain_list_pages.alpha && seen['brain_get_page alpha'].alpha, `control: the granted job did not read alpha: ${show(seen)}`);
      for (const [name, v] of Object.entries(seen)) expectThat(!v.beta, `control: the job bound to alpha read beta through ${name}: ${show(seen)}`);
      await ctx.engine.executeRaw('DELETE FROM oauth_clients WHERE client_id = $1', [CLIENT]);
      return 'alpha read, beta not';
    }, { control: true });
    if (control.status !== 'pass') return;

    const cases: ReadonlyArray<{ name: string; readSources: string[] }> = [
      { name: 'a job whose read-source list is empty reads no page', readSources: [] },
      { name: 'a stored job whose read-source list names only beta, not its bound source alpha, reads no page', readSources: [BETA] },
    ];
    for (const c of cases) {
      await step(ctx.kind, record, c.name, async () => {
        const tools = await delegatedTools(ctx, c.readSources);
        const ran: string[] = [];
        let refusals = 0;
        for (const r of DELEGATED_READS) {
          try {
            ran.push(`${r.name} ran and returned ${show(leaks(await tools.get(r.tool)!(r.params)))}`);
          } catch (e) {
            const message = String((e as Error)?.message ?? e);
            // The fixed build refuses the job with a typed denial before any tool touches a page.
            if (/agent_bindings_invalid|submitted_grant_no_longer_usable/.test(message)) refusals++;
            else ran.push(`${r.name} ran and failed with: ${message.slice(0, 120)}`);
          }
        }
        expectThat(ran.length === 0, `a delegated job with an unusable read-source list was not refused: ${ran.join('; ')}`);
        return `all ${refusals} reads refused with the delegation denial`;
      });
      await ctx.engine.executeRaw('DELETE FROM oauth_clients WHERE client_id = $1', [CLIENT]);
    }
  },
};

// ─── get_page with optional timeline entries (gbrain PR #11481) ───────────────────────────────────────────────────────

const TL_OWNER = 'owner-example', TL_BOB = 'bob-example';
/** Synthetic vendor-style credentials built at run time from fixed letters, never a literal that looks like a real key. */
const vendorToken = (seed: string) => ['gh', 'p_'].join('') + seed.repeat(36).slice(0, 36);
const ECHO_TOKEN = vendorToken('Qz7LmX2v'), DETAIL_TOKEN = vendorToken('Rk4NwB9s');
const QUARANTINED_SENTINEL = 'Quarantined synthetic timeline sentinel row';

interface Member { call(name: string, params: Record<string, unknown>, room?: string): Promise<{ error: boolean; text: string; json: any }> }

/** Remote member `member` (token bound to it, read scope), calling through the MCP dispatcher; `room` names a room header. */
async function remoteMemberCaller(ctx: CheckContext, m: Mod, member: string): Promise<Member> {
  const t = await m.mint.mintLegacyToken(ctx.engine, { name: `landed-fix-${member}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await m.members.bindCredential(ctx.engine, { kind: 'token', id: t.id }, { member });
  const auth = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] as string[] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
  return {
    async call(name, params, room) {
      const out = await m.dispatch.dispatchToolCall(ctx.engine, name, { ...params }, {
        remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], config: { engine: ctx.kind === 'postgres' ? 'postgres' : 'pglite' },
        ...(room ? { room: { header: room } } : {}),
      });
      const text = (out?.content ?? []).map((p: { text?: string }) => p.text ?? '').join('\n');
      if (out?.isError && /engine_capability_missing/.test(text)) throw Object.assign(new Error(text.slice(0, 300)), { code: 'engine_capability_missing' });
      let json: unknown = null;
      try { json = JSON.parse(out?.content?.[0]?.text ?? ''); } catch { /* prose */ }
      return { error: out?.isError === true, text, json };
    },
  };
}

export const getPageTimelineCheck: LandedFixCheck = {
  id: 'get-page-timeline-entries-privacy',
  title: 'get_page with include_timeline_entries redacts secrets, omits a quarantined page\'s entries and marks rooms, like get_timeline',
  bug: 'get_page with optional timeline entries showed raw secrets, a quarantined page\'s hidden timeline and no room marks, which get_timeline and the page body already handled.',
  fix: {
    pr: 11481,
    fix_commit: 'e59f336b92e6eaf121cb63475ac489262e562714',
    pre_fix: 'b1ec66219681726e274dabcfa29db5be33ff1f49 (the parent of the fix commit)',
  },
  async run(ctx, record) {
    const [members, owner, mint, dispatch, privacy, quarantine, importer] = await Promise.all([
      ctx.load<Mod>('src/core/access/members.ts'), ctx.load<Mod>('src/core/access/owner.ts'), ctx.load<Mod>('src/core/token-mint.ts'),
      ctx.load<Mod>('src/mcp/dispatch.ts'), ctx.load<Mod>('src/core/search/private-visibility.ts'), ctx.load<Mod>('src/core/quarantine.ts'),
      ctx.load<Mod>('src/core/import-file.ts')]);
    const m = { members, owner, mint, dispatch };
    const engine = ctx.engine as typeof ctx.engine & { addTimelineEntry(slug: string, e: Record<string, unknown>, o: Record<string, unknown>): Promise<unknown>;
      upsertEventProjection(o: Record<string, unknown>): Promise<unknown> };
    const put = (slug: string, body: string, front = '') => importer.importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n${front}---\n\n${body}\n`, { sourceId: 'default', noEmbed: true });
    let bob: Member | undefined, ownerCaller: Member | undefined;
    const setup = await step(ctx.kind, record, 'a page with secrets in its timeline, a quarantined page with a timeline, a room page, and two remote members', async () => {
      for (const id of [TL_OWNER, TL_BOB]) await members.addMember(engine, id);
      await members.addGroup(engine, 'team-a', [TL_BOB, TL_OWNER]);
      await owner.setOwner(engine, TL_OWNER);
      privacy.__resetPrivateVisibilityCacheForTests?.();
      bob = await remoteMemberCaller(ctx, m, TL_BOB);
      ownerCaller = await remoteMemberCaller(ctx, m, TL_OWNER);
      await put('notes/secret-timeline', 'Plain page body.');
      await engine.addTimelineEntry('notes/secret-timeline', { date: '2026-09-01', source: `notes/ref-${ECHO_TOKEN}`, summary: `Harbor milestone alpha using ${ECHO_TOKEN}`, detail: `Primary secret ${DETAIL_TOKEN} and echoed ${ECHO_TOKEN}` }, { sourceId: 'default' });
      await engine.addTimelineEntry('notes/secret-timeline', { date: '2026-09-02', source: 'meeting', summary: `Harbor milestone beta echoing ${ECHO_TOKEN}`, detail: 'Allowed detail without secrets.' }, { sourceId: 'default' });
      await put('notes/quarantined-page', 'Scraper notes: Cloudflare Ray ID: 8f2a before content.');
      await engine.addTimelineEntry('notes/quarantined-page', { date: '2026-09-03', source: 'web', summary: QUARANTINED_SENTINEL, detail: 'Should never surface when the body is omitted' }, { sourceId: 'default' });
      await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb) WHERE source_id = 'default' AND slug = $3`,
        [quarantine.QUARANTINE_KEY, JSON.stringify(quarantine.buildQuarantineMarker('junk_pattern', 'cloudflare_ray_id')), 'notes/quarantined-page']);
      await put('notes/open-plan', 'Open team roadmap notes.');
      await put('meetings/owner-sync', 'Owner-only leadership review.', `readable_by: [${TL_OWNER}]\n`);
      await engine.addTimelineEntry('notes/open-plan', { date: '2026-09-10', source: 'meeting', summary: 'Public roadmap checkpoint', detail: 'Visible to team-a.' }, { sourceId: 'default' });
      await engine.upsertEventProjection({ depthSlug: 'notes/open-plan', eventSlug: 'meetings/owner-sync', date: '2026-09-11', summary: 'Owner leadership review', sourceId: 'default' });
      return 'pages, timeline entries, quarantine marker and members stored';
    }, { control: true });
    if (setup.status !== 'pass' || !bob || !ownerCaller) return;
    const reader = bob, room = ownerCaller;

    // Controls: the standalone timeline read already applies the three rules, so a difference is about get_page alone.
    await step(ctx.kind, record, 'get_timeline redacts the secrets and keeps the clean entries', async () => {
      const out = await reader.call('get_timeline', { slug: 'notes/secret-timeline' });
      expectThat(!out.error && Array.isArray(out.json) && out.json.length === 2, `control: get_timeline did not return the two entries: ${out.text.slice(0, 300)}`);
      expectThat(out.text.includes('Harbor milestone alpha') && out.text.includes('Allowed detail without secrets.'), 'control: get_timeline dropped the clean text');
      expectThat(!out.text.includes(ECHO_TOKEN) && !out.text.includes(DETAIL_TOKEN) && out.text.includes('<REDACTED:'), `control: get_timeline did not redact the secrets: ${out.text.slice(0, 300)}`);
      return 'two entries, secrets redacted';
    }, { control: true });
    await step(ctx.kind, record, 'get_page on the quarantined page omits its body for the member, and without timeline entries has none', async () => {
      const out = await reader.call('get_page', { slug: 'notes/quarantined-page' });
      expectThat(!out.error && out.json?.quarantined?.body_omitted === true, `control: the quarantined page body was not omitted for a member: ${out.text.slice(0, 300)}`);
      expectThat(!out.text.includes(QUARANTINED_SENTINEL), 'control: the sentinel showed without include_timeline_entries');
      return 'body omitted';
    }, { control: true });
    await step(ctx.kind, record, 'get_page without include_timeline_entries returns the room page, and with them returns its entries', async () => {
      const plain = await reader.call('get_page', { slug: 'notes/open-plan' });
      expectThat(!plain.error && !('timeline_entries' in (plain.json ?? {})), `control: get_page returned timeline entries unasked: ${plain.text.slice(0, 200)}`);
      const withTl = await room.call('get_page', { slug: 'notes/open-plan', include_timeline_entries: true });
      const rows = withTl.json?.timeline_entries;
      expectThat(!withTl.error && Array.isArray(rows) && rows.length === 2, `control: get_page with include_timeline_entries did not return both entries: ${withTl.text.slice(0, 300)}`);
      return 'two entries';
    }, { control: true });

    await step(ctx.kind, record, 'get_page timeline_entries redacts secrets exactly as get_timeline does', async () => {
      const page = await reader.call('get_page', { slug: 'notes/secret-timeline', include_timeline_entries: true });
      const standalone = await reader.call('get_timeline', { slug: 'notes/secret-timeline' });
      expectThat(!page.error, `get_page returned an error: ${page.text.slice(0, 300)}`);
      const rows = page.json?.timeline_entries;
      expectThat(Array.isArray(rows) && rows.length === 2, `get_page returned no timeline entries: ${page.text.slice(0, 300)}`);
      const shown = JSON.stringify(rows);
      const at = Math.max(shown.indexOf(ECHO_TOKEN), shown.indexOf(DETAIL_TOKEN));
      // The planted credentials are fake, but the message names them by label so no key-shaped string reaches a log.
      const label = (t: string) => t.replaceAll(ECHO_TOKEN, '<echo-credential>').replaceAll(DETAIL_TOKEN, '<detail-credential>');
      expectThat(at < 0, `get_page timeline_entries showed a raw credential: ${JSON.stringify(label(shown.slice(Math.max(0, at - 60), at + 120)))}`);
      expectSame(rows, standalone.json, 'get_page timeline_entries vs get_timeline');
      return 'redacted, same rows as get_timeline';
    });
    await step(ctx.kind, record, 'get_page on a quarantined page with include_timeline_entries omits its timeline entries', async () => {
      const page = await reader.call('get_page', { slug: 'notes/quarantined-page', include_timeline_entries: true });
      expectThat(!page.error && page.json?.quarantined?.body_omitted === true, `control: the body was not omitted: ${page.text.slice(0, 300)}`);
      expectThat(!page.text.includes(QUARANTINED_SENTINEL) && !('timeline_entries' in page.json), `get_page gave a member the timeline of a page whose body is omitted: ${page.text.slice(0, 300)}`);
      return 'no timeline_entries on an omitted page';
    });
    await step(ctx.kind, record, 'get_page with a room marks each timeline entry like get_timeline', async () => {
      const page = await room.call('get_page', { slug: 'notes/open-plan', include_timeline_entries: true }, 'group:team-a');
      const standalone = await room.call('get_timeline', { slug: 'notes/open-plan' }, 'group:team-a');
      expectThat(!page.error && !standalone.error, `a read with a room failed: ${page.text.slice(0, 200)} / ${standalone.text.slice(0, 200)}`);
      // A remote reader's summaries come wrapped in a quote envelope, so name each entry by the phrase it contains.
      const phrases = ['Public roadmap checkpoint', 'Owner leadership review'];
      const marks = (rows: any) => Object.fromEntries(phrases.map(t =>
        [t, (Array.isArray(rows) ? rows : []).find((r: any) => String(r.summary).includes(t))?.room_access ?? null]));
      expectSame(marks(standalone.json), { 'Public roadmap checkpoint': { readable: true }, 'Owner leadership review': { readable: false, reason: 'readers' } }, 'control: get_timeline room marks');
      expectSame(marks(page.json?.timeline_entries), marks(standalone.json), 'room marks on get_page timeline_entries vs get_timeline');
      return 'marked like get_timeline';
    });
  },
};

export const SOURCE_SCOPE_CHECKS: LandedFixCheck[] = [emptyGrantOpsCheck, emptyGrantDelegatedCheck, getPageTimelineCheck];

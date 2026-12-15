/**
 * Landed-fix checks for gbrain facts fixes of night 26 (see eval/runner/landed-fix-checks.ts for the runner and the
 * status words). Every check writes invented text only, makes no model call, and probes gbrain's own modules.
 *
 * Words used below:
 *   fact fence    the Markdown table a person page keeps its facts in; a fact pass (runExtractFacts) rebuilds database rows from it.
 *   forget        gbrain's way to retire a fact row: expire it, then strike its line in the fence under the page lock.
 *   supersede     a forget that says which later fact replaced the row, and the date the row ends.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { SQL } from 'bun';
import { join } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import { expectSame, expectThat, show, step, type CheckContext, type CliBrain, type CliResult, type LandedFixCheck } from '../landed-fix-checks.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Mod = Record<string, any>;

// ─── gbrain #11568: a losing concurrent supersession cannot overwrite the winner's end date ───────────────────────────

const fenceFor = (name: string) => `---
title: ${name}
type: person
---
# ${name}

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded acme-example | fact | 1.0 | world | high | 2017-01-01 | 2032-01-01 | test |  |
| 2 | Joined acme-example | fact | 1.0 | world | high | 2030-01-01 |  | test |  |
| 3 | Left acme-example | fact | 1.0 | world | high | 2031-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;

const WINNER = { rowNum: 2, validUntil: new Date('2030-01-01') };
const LOSER = { rowNum: 3, validUntil: new Date('2031-01-01') };

/** One indexed person page with a three-row fact fence; returns the file path and the three fact row ids. */
async function indexedFencePage(ctx: CheckContext, mods: { importer: Mod; cycle: Mod }, slug: string, name: string) {
  const db = ctx.engine;
  const root = join(ctx.home, 'content');
  const file = join(root, `${slug}.md`);
  mkdirSync(join(root, 'people'), { recursive: true });
  writeFileSync(file, fenceFor(name));
  await db.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  await db.setConfig('sync.write_through', 'true');
  const imported = await mods.importer.importFromContent(db, slug, fenceFor(name), { noEmbed: true, sourceId: 'default' });
  expectSame(imported?.status, 'imported', `import of ${slug}`);
  await mods.cycle.runExtractFacts(db, { slugs: [slug] });
  const ids = (await db.executeRaw<{ id: string }>('SELECT id FROM facts WHERE source_markdown_slug=$1 ORDER BY row_num', [slug])).map((r) => Number(r.id));
  expectSame(ids.length, 3, `fact rows read from the fence of ${slug}`);
  return { file, ids };
}

async function rowOne(db: BrainEngine, slug: string) {
  return (await db.executeRaw<{ until: string | null; expired: boolean }>(
    `SELECT to_char(valid_until AT TIME ZONE 'UTC','YYYY-MM-DD') AS until, expired_at IS NOT NULL AS expired FROM facts WHERE source_markdown_slug=$1 AND row_num=1`, [slug]))[0];
}

async function storedStrike(db: BrainEngine, slug: string): Promise<string> {
  const [page] = await db.executeRaw<{ compiled_truth: string }>(`SELECT compiled_truth FROM pages WHERE source_id='default' AND slug=$1`, [slug]);
  return (page?.compiled_truth ?? '').split('\n').find((l) => l.includes('~~Founded acme-example~~')) ?? '';
}

/** The fence line of row 1, as the page file on disk shows it. */
const fileStrike = (file: string) => readFileSync(file, 'utf8').split('\n').find((l) => l.includes('~~Founded acme-example~~')) ?? '';

/**
 * Runs `run` against `db` wrapped so that, the first time it reads the fact row it is about to forget (the SELECT that
 * names `source_markdown_slug, expired_at, visibility`), `intervene` runs to completion first. That is a forced race:
 * the second forget has already read the row as active when the first one expires it.
 */
async function afterFactRead<T>(db: BrainEngine, intervene: () => Promise<void>, run: (actor: BrainEngine) => Promise<T>): Promise<{ result: T; fired: boolean }> {
  let fired = false;
  const actor = new Proxy(db, { get(target, prop) {
    if (prop === 'executeRaw') return async (...args: Parameters<BrainEngine['executeRaw']>) => {
      const rows = await target.executeRaw(...args);
      if (!fired && args[0].includes('source_markdown_slug, expired_at, visibility')) { fired = true; await intervene(); }
      return rows;
    };
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const result = await run(actor);
  return { result, fired };
}

export const forgetRaceCheck: LandedFixCheck = {
  id: 'facts-losing-supersession-keeps-winner',
  title: 'A forget that loses a race to another forget of the same fact reports already-expired and leaves the winner\'s end date and strike alone',
  bug: 'When two workers retire the same fact at once, the slower one reports success and overwrites the winner\'s end date and struck line in the page.',
  fix: {
    pr: 11568,
    fix_commit: '132233567b13bd20a260b4af45bcf1b6a8183e63',
    pre_fix: '1798513af32df6eadbb6f4c79aff94b90d6b0f25 (the fix commit\'s parent)',
  },
  async run(ctx, record) {
    const [cycle, importer, forget] = await Promise.all([
      ctx.load<Mod>('src/core/cycle/extract-facts.ts'), ctx.load<Mod>('src/core/import-file.ts'), ctx.load<Mod>('src/core/facts/forget.ts')]);
    const db = ctx.engine;
    const A = 'people/alice-example', B = 'people/bob-example';
    let a: { file: string; ids: number[] } | undefined, b: { file: string; ids: number[] } | undefined;
    const setup = await step(ctx.kind, record, 'two person pages with a three-row fact fence are indexed', async () => {
      a = await indexedFencePage(ctx, { importer, cycle }, A, 'Alice Example');
      b = await indexedFencePage(ctx, { importer, cycle }, B, 'Bob Example');
      return `fact ids ${show(a.ids)} and ${show(b.ids)}`;
    }, { control: true });
    if (setup.status !== 'pass' || !a || !b) return;
    const control = await step(ctx.kind, record, 'a lone supersession expires the row at its end date and strikes the fence (no race)', async () => {
      const r = await forget.forgetFactInFence(db, a!.ids[0], { supersededBy: WINNER });
      expectSame({ ok: r?.ok, path: r?.path }, { ok: true, path: 'fence' }, 'the lone forget');
      expectSame(await rowOne(db, A), { until: '2030-01-01', expired: true }, 'row 1 after the lone forget');
      expectThat(fileStrike(a!.file).includes('2030-01-01') && fileStrike(a!.file).includes('superseded by #2'), `the fence line is not struck as superseded by #2 until 2030-01-01: ${fileStrike(a!.file)}`);
      return 'row 1 expired until 2030-01-01; fence line struck "superseded by #2"';
    }, { control: true });
    if (control.status !== 'pass') return;
    await step(ctx.kind, record, 'a second forget that read the row as active before the first one finished', async () => {
      const [id] = b!.ids;
      const { result, fired } = await afterFactRead(db, async () => {
        const first = await forget.forgetFactInFence(db, id, { supersededBy: WINNER });
        expectSame({ ok: first?.ok, path: first?.path }, { ok: true, path: 'fence' }, 'the winning forget');
      }, (actor) => forgetFactInFenceAs(forget, actor, id));
      expectThat(fired, 'the losing forget never read the fact row, so the race was not forced');
      const row = await rowOne(db, B);
      const lost = result as { ok?: boolean; path?: string } | null | undefined;
      const loserSawWinner = { ok: lost?.ok, path: lost?.path };
      expectSame({ losing_forget: loserSawWinner, row1: row, db_strike: (await storedStrike(db, B)).includes('2030-01-01'), file_strike: fileStrike(b!.file).includes('2030-01-01') },
        { losing_forget: { ok: false, path: 'already_expired' }, row1: { until: '2030-01-01', expired: true }, db_strike: true, file_strike: true },
        'after the losing forget returned (it asked for end date 2031-01-01, the winner\'s was 2030-01-01)');
      return `loser reported ${show(loserSawWinner)}; row 1 keeps ${show(row)}`;
    });
  },
};

const forgetFactInFenceAs = (forget: Mod, actor: BrainEngine, id: number) => forget.forgetFactInFence(actor, id, { supersededBy: LOSER });

// ─── gbrain #11502: facts extracted from a restricted page stay inside that page's restrictions ──────────────────────

const OWNER = 'owner-example', ALICE = 'alice-example', BOB = 'bob-example';

const TARGET = 'people/target-example';
const RESTRICTED_PAGE = 'notes/restricted-harbor-brief';
const OPEN_PAGE = 'notes/open-harbor-brief';
const SECRET_CROSS = 'canary6589restrictedcross';
const SECRET_SELF = 'canary6589restrictedself';
const OPEN_CROSS = 'canary6589opencross';

interface MemberReader { call(name: string, params: Record<string, unknown>): Promise<{ error: boolean; text: string }> }

/** Members `OWNER`, `ALICE`, `BOB`; one read token bound to `member`; returns a caller of MCP tools over the remote (HTTP) path. */
async function remoteMemberReader(ctx: CheckContext, mods: Record<'members' | 'owner' | 'mint' | 'dispatch' | 'privacy', Mod>, member: string): Promise<MemberReader> {
  const engine = ctx.engine;
  for (const id of [OWNER, ALICE, BOB]) await mods.members.addMember(engine, id);
  await mods.owner.setOwner(engine, OWNER);
  mods.privacy.__resetPrivateVisibilityCacheForTests?.();
  const t = await mods.mint.mintLegacyToken(engine, { name: `landed-fix-${member}`, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await mods.members.bindCredential(engine, { kind: 'token', id: t.id }, { member });
  const auth = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
  return {
    async call(name, params) {
      mods.privacy.__resetPrivateVisibilityCacheForTests?.();
      const out = await mods.dispatch.dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
      const text = (out?.content ?? []).map((p: { text?: string }) => p.text ?? '').join('\n');
      if (out?.isError && /engine_capability_missing/.test(text)) throw Object.assign(new Error(text.slice(0, 300)), { code: 'engine_capability_missing' });
      return { error: out?.isError === true, text };
    },
  };
}

/** One extraction of `page` by the facts backstop, where the "model" is a canned reply (gbrain's own chat-transport test seam; no network). */
async function extractWithCannedModel(m: { backstop: Mod; gateway: Mod }, engine: BrainEngine, page: { slug: string; frontmatter: Record<string, unknown> },
  facts: Array<{ fact: string; entity: string | null }>) {
  m.gateway.__setChatTransportForTests(async () => ({
    text: JSON.stringify({ facts: facts.map((f) => ({ fact: f.fact, kind: 'fact', entity: f.entity, confidence: 1, notability: 'high', valid_from: '2026-05-01' })) }),
    blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test',
  }));
  try {
    return await m.backstop.runFactsBackstop(
      { slug: page.slug, type: 'note', compiled_truth: 'Harbor synthetic body text exceeding eighty characters for extraction eligibility. '.repeat(3), frontmatter: page.frontmatter },
      { engine, sourceId: 'default', sessionId: `sync:${page.slug}`, source: 'sync:import', mode: 'inline' });
  } finally { m.gateway.__setChatTransportForTests(null); }
}

export const restrictedFactOriginCheck: LandedFixCheck = {
  id: 'facts-from-restricted-page-stay-restricted',
  title: 'Facts extracted from a page a remote member cannot read do not show up for that member on an open entity page',
  bug: 'A fact extracted from a member-restricted page about an open person landed world-visible on that person, so a remote member (the owner, with owner access to restricted pages off) who cannot open the restricted page could still read it.',
  fix: {
    pr: 11502,
    fix_commit: '60489e6678dcbb62e2a8ce15ca79046dcec66dfe',
    pre_fix: '1cbb948a859aa3be1b278fef97e79e5251b34557 (the fix commit\'s parent)',
  },
  async run(ctx, record) {
    const [members, owner, mint, dispatch, privacy, backstop, gateway] = await Promise.all([
      ctx.load<Mod>('src/core/access/members.ts'), ctx.load<Mod>('src/core/access/owner.ts'), ctx.load<Mod>('src/core/token-mint.ts'),
      ctx.load<Mod>('src/mcp/dispatch.ts'), ctx.load<Mod>('src/core/search/private-visibility.ts'),
      ctx.load<Mod>('src/core/facts/backstop.ts'), ctx.load<Mod>('src/core/ai/gateway.ts')]);
    const db = ctx.engine;
    let reader: MemberReader | undefined;
    const setup = await step(ctx.kind, record, 'an open person page, a page only alice may read, an open page, and the brain owner with a read token (owner access to restricted pages is off, the default)', async () => {
      reader = await remoteMemberReader(ctx, { members, owner, mint, dispatch, privacy }, OWNER);
      await db.setConfig('facts.default_visibility', 'world');
      const put = (slug: string, type: string, compiled_truth: string, frontmatter: Record<string, unknown> = {}) =>
        db.putPage(slug, { type, title: slug, compiled_truth, timeline: '', frontmatter } as never, { sourceId: 'default' } as never);
      await put(TARGET, 'person', 'Target Example is an open entity profile.');
      await put(RESTRICTED_PAGE, 'note', 'Harbor restricted brief discussing target-example budget.', { readable_by: [`member:${ALICE}`] });
      await put(OPEN_PAGE, 'note', 'Harbor open brief discussing target-example schedule.');
      const hidden = await reader.call('get_page', { slug: RESTRICTED_PAGE });
      expectThat(hidden.error && /not_found/.test(hidden.text), `the owner could open the restricted page, so the probe means nothing: ${hidden.text.slice(0, 200)}`);
      return 'the restricted page is not_found for the owner';
    }, { control: true });
    if (setup.status !== 'pass' || !reader) return;
    const extracted = await step(ctx.kind, record, 'the facts backstop extracts facts from the restricted page and from the open page', async () => {
      const restricted = await extractWithCannedModel({ backstop, gateway }, db, { slug: RESTRICTED_PAGE, frontmatter: { date: '2026-05-01', readable_by: [`member:${ALICE}`] } }, [
        { fact: `Restricted brief sets the harbor Q4 target ${SECRET_SELF}.`, entity: RESTRICTED_PAGE },
        { fact: `Target Example oversees the restricted harbor budget ${SECRET_CROSS}.`, entity: TARGET },
      ]);
      expectSame(restricted?.inserted, 2, `facts inserted from the restricted page (${show(restricted)})`);
      const open = await extractWithCannedModel({ backstop, gateway }, db, { slug: OPEN_PAGE, frontmatter: { date: '2026-05-01' } },
        [{ fact: `Target Example owns the open harbor schedule ${OPEN_CROSS}.`, entity: TARGET }]);
      expectSame(open?.inserted, 1, `facts inserted from the open page (${show(open)})`);
      const stored = await db.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE fact LIKE '%canary6589%' AND expired_at IS NULL`);
      expectSame(stored.length, 3, 'stored canary facts');
      return 'three facts stored: two from the restricted page, one from the open page';
    }, { control: true });
    if (extracted.status !== 'pass') return;
    const surfaces: Array<[string, string, Record<string, unknown>]> = [
      ['recall entity', 'recall', { entity: TARGET, limit: 50 }], ['recall since', 'recall', { since: '2020-01-01', limit: 50 }], ['entity card', 'entity', { name: TARGET }]];
    await step(ctx.kind, record, 'the owner reads the fact from the open page about the same person', async () => {
      const seen: Record<string, boolean> = {};
      for (const [label, op, params] of surfaces) {
        const out = await reader!.call(op, params);
        expectThat(!out.error, `${label} returned an error for the owner: ${out.text.slice(0, 200)}`);
        seen[label] = out.text.includes(OPEN_CROSS);
      }
      const missing = Object.entries(seen).filter(([, found]) => !found).map(([label]) => label);
      expectThat(missing.length === 0, `the owner did not read the open page's fact on ${missing.join(', ')}, so a hidden restricted fact there proves nothing: ${show(seen)}`);
      return show(seen);
    }, { control: true });
    await step(ctx.kind, record, 'the owner cannot read the facts extracted from the restricted page', async () => {
      const leaks: Record<string, string[]> = {};
      for (const [label, op, params] of surfaces) {
        const out = await reader!.call(op, params);
        expectThat(!out.error, `${label} returned an error for the owner: ${out.text.slice(0, 200)}`);
        const found = [SECRET_CROSS, SECRET_SELF].filter((c) => out.text.includes(c));
        if (found.length) leaks[label] = found;
      }
      expectSame(leaks, {}, 'restricted facts the owner could read, by surface');
      return 'neither restricted fact shows on recall (entity or since) or the entity card';
    });
  },
};

// ─── gbrain #11466: a fresh solo `gbrain init` declares the brain personal, so the conversation archive survives clients ──

const lastLines = (r: CliResult) => `exit ${r.code}: ${`${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-6).join(' | ').slice(0, 600)}`;

function mustRunCli(brain: CliBrain, what: string, args: readonly string[], env: Record<string, string>): CliResult {
  const r = brain.run(args, { env, timeoutMs: 300_000 });
  expectThat(r.code === 0, `${what} failed, ${lastLines(r)}`);
  return r;
}

/** The first line `gbrain transcripts archive status` prints, for example `conversation archive: on (source: conversations ...)`. */
const archiveLine = (brain: CliBrain, env: Record<string, string>) => mustRunCli(brain, 'gbrain transcripts archive status', ['transcripts', 'archive', 'status'], env).stdout.split('\n')[0] ?? '';

export const soloAudienceCheck: LandedFixCheck = {
  id: 'init-fresh-brain-stays-personal-with-many-clients',
  title: 'A brain made by a fresh `gbrain init` keeps its conversation archive on when three or more MCP clients connect',
  bug: 'A fresh solo brain never recorded that it is personal, so once three different MCP clients had used it the usage guess flipped it to shared and the default-on conversation archive switched itself off.',
  fix: {
    pr: 11466,
    fix_commit: '81632caf908aac504a594036f1d2fea731eb6d78',
    pre_fix: '1e6fb5f1df3f0b06f62a4797947583d8733eb2cc (the fix commit\'s parent, no revert)',
  },
  cliOnly: true,
  notCoveredOn: { rust: '`gbrain init` has no way to create a Rust brain (a Rust config is only reported back as kept), so a fresh Rust brain cannot be set up by the command the fix changed.' },
  async run(ctx, record) {
    const cli = await ctx.cliBrain();
    const fresh = join(ctx.home, 'fresh-init');
    mkdirSync(fresh, { recursive: true });
    const env = { HOME: fresh, GBRAIN_HOME: fresh };
    let dropDb = async () => {};
    let connect: Record<string, string>;
    let initArgs: string[];
    if (ctx.kind === 'postgres') {
      const base = new URL(String(cli.config.database_url));
      const name = `fresh_init_${process.pid}_${Date.now()}`;
      const admin = new SQL(base.toString());
      await admin.unsafe(`CREATE DATABASE ${name}`);
      dropDb = async () => { await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {}); await admin.close().catch(() => {}); };
      const url = new URL(base.toString());
      url.pathname = `/${name}`;
      connect = { engine: 'postgres', database_url: url.toString() };
      initArgs = ['init', '--url', url.toString(), '--no-embedding', '--non-interactive'];
    } else {
      const path = join(fresh, 'fresh.pglite');
      connect = { engine: 'pglite', database_path: path };
      initArgs = ['init', '--pglite', '--path', path, '--no-embedding', '--non-interactive'];
    }
    try {
      await step(ctx.kind, record, 'a fresh `gbrain init` makes an empty brain whose conversation archive is on', async () => {
        mustRunCli(cli, `gbrain ${initArgs[0]} on a fresh ${ctx.kind} database`, initArgs, env);
        const line = archiveLine(cli, env);
        expectThat(/^conversation archive: on\b/.test(line), `the archive is not on right after a fresh init: ${line}`);
        return line;
      }, { control: true });
      await step(ctx.kind, record, 'the new brain records that it is personal', async () => {
        const got = cli.run(['config', 'get', 'brain.audience'], { env });
        expectThat(got.code === 0 && got.stdout.trim() === 'personal', `brain.audience after a fresh solo init is not "personal": ${lastLines(got)}`);
        return 'brain.audience is personal';
      });
      await step(ctx.kind, record, 'three different clients use the brain and the conversation archive stays on', async () => {
        const gbrain = await ctx.load<Mod>('src/core/engine-factory.ts');
        const engine: BrainEngine = await gbrain.createEngine(connect);
        await engine.connect(connect as never);
        try {
          for (const client of ['client-a-example', 'client-b-example', 'client-c-example']) {
            for (const op of ['search', 'get_page']) {
              await engine.executeRaw(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ($1, $1, $2, 'success')`, [client, op]);
            }
          }
        } finally {
          await engine.disconnect();
        }
        const line = archiveLine(cli, env);
        expectThat(/^conversation archive: on\b/.test(line), `with three clients in the request log the archive reads: ${line}`);
        return line;
      });
      await step(ctx.kind, record, 'an explicit shared declaration still turns the archive off', async () => {
        mustRunCli(cli, 'gbrain config set brain.audience shared', ['config', 'set', 'brain.audience', 'shared'], env);
        const line = archiveLine(cli, env);
        expectThat(/^conversation archive: off\b/.test(line), `after brain.audience=shared the archive reads: ${line}`);
        return line;
      }, { control: true });
    } finally {
      await dropDb();
    }
  },
};

// ─── gbrain #11626: `remember` confirms promptly when the duplicate check is slow ────────────────────────────────────

const unitVec = (dims: number, a: number, b: number): string => {
  const arr = new Array<number>(dims).fill(0);
  const norm = Math.hypot(a, b);
  arr[0] = a / norm;
  arr[1] = b / norm;
  return `[${arr.join(',')}]`;
};

/** An operation context for `remember` on the check's brain, with an optional list that collects the notices it emits. */
function rememberContext(ctx: CheckContext, notices?: Array<{ code: string; why: string }>, remote = false): Mod {
  return {
    engine: ctx.engine, config: { engine: ctx.kind, embedding_disabled: true }, sourceId: 'default', remote, dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    ...(notices ? { emitNotice: (n: { code: string; why: string } | undefined) => { if (n) notices.push(n); } } : {}),
  };
}

/** The brain's default source is bound to a throwaway folder and the managed write path is on, as for a user's brain. */
async function managedSource(ctx: CheckContext): Promise<void> {
  const [ownership, activation] = await Promise.all([ctx.load<Mod>('src/core/persistence/ownership.ts'), ctx.load<Mod>('src/core/persistence/skill-activation.ts')]);
  const root = join(ctx.home, 'content');
  mkdirSync(root, { recursive: true });
  await ctx.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
  await ownership.claimWorktree(ctx.engine, 'default', root);
  await activation.activateSharedSkillPersistence(ctx.engine, { confirmQuiesced: true });
}

export const slowDuplicateCheck: LandedFixCheck = {
  id: 'remember-confirms-promptly-when-duplicate-check-stalls',
  title: '`remember` confirms a saved memory within seconds even when its look-for-the-same-fact check stalls on the server',
  bug: 'A memory was saved in a fraction of a second but `remember` took as long as the slow near-duplicate lookup (minutes in the field) to confirm it.',
  fix: {
    pr: 11626,
    fix_commit: 'c643da363d33c64b7406547ba1333bbf2f322c4d',
    pre_fix: '3e081cd2436f27fcab437e2b91920a3317115fe9 (the fix commit\'s parent, no revert)',
  },
  notCoveredOn: {
    pglite: 'PGLite has one in-process connection and no server-side statement timeout, so the fixed code returns the engine unchanged there and a stalled lookup cannot be ended.',
    rust: 'The Rust engine refuses raw SQL, which the duplicate lookup and the stall injection both need.',
  },
  timeoutMs: 120_000,
  async run(ctx, record) {
    const engine = ctx.engine;
    const ops = await ctx.load<Mod>('src/core/operations.ts');
    const remember = (c: Mod, params: Record<string, unknown>) => ops.operationsByName.remember.handler(c, { request_id: crypto.randomUUID(), ...params }) as Promise<Record<string, any>>;
    const FACT = 'Keep all weekly summaries in a single paragraph.';
    const STALL_S = 6;
    const BUDGET_MS = 4_500;
    let earlier: Record<string, any> = {};
    await step(ctx.kind, record, 'a memory is saved on one entity, and the same fact saved on a second entity reports the first as a duplicate', async () => {
      await managedSource(ctx);
      earlier = await remember(rememberContext(ctx), { fact: FACT, entity: 'projects/first-example', visibility: 'world', provenance: 'first session' });
      expectThat(earlier.status === 'inserted', `the first remember returned ${show(earlier)}`);
      const notices: Array<{ code: string; why: string }> = [];
      const second = await remember(rememberContext(ctx, notices, true), { fact: FACT, entity: 'projects/second-example', visibility: 'world', provenance: 'second session' });
      expectThat(second.status === 'inserted', `the second remember returned ${show(second)}`);
      const dup = notices.find((n) => n.code === 'cross_entity_duplicate');
      expectThat(!!dup && dup.why.includes(`#${earlier.id}`), `no cross_entity_duplicate notice naming fact #${earlier.id}: ${show(notices.map((n) => n.code))}`);
      return `fact #${earlier.id} saved, then #${second.id} saved with a duplicate notice naming #${earlier.id}`;
    }, { control: true });
    const stalledSql = (sql: string) => `WITH stall AS (SELECT 0 FROM pg_sleep(${STALL_S})) ${sql} OFFSET (SELECT * FROM stall)`;
    const isLookup = (sql: string) => sql.includes('f.embedding <=>') && sql.includes('withdrawal_covers_survivor');
    const raw = engine.executeRaw;
    // 'record' passes the near-duplicate query through and keeps it; 'stall' rewrites it to sleep first and notes how it ended.
    let mode: 'off' | 'record' | 'stall' = 'off';
    let recorded: { sql: string; params?: unknown[] } | undefined;
    const stallRuns: Array<{ ended: 'completed' | string; ms: number }> = [];
    const seedEmbeddings = async () => {
      const [col] = await engine.executeRaw<{ dims: number | string }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'`);
      const dims = Number(col?.dims);
      expectThat(dims > 1, `the facts.embedding column has no fixed size (${show(col)})`);
      await engine.executeRaw(`CREATE FUNCTION seed_test_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.embedding := '${unitVec(dims, 1, 0)}'::vector;
          NEW.embedding_model := 'test:local';
          NEW.embedded_text_hash := md5(NEW.fact);
          RETURN NEW;
        END $$`);
      await engine.executeRaw('CREATE TRIGGER seed_embedding BEFORE INSERT ON facts FOR EACH ROW EXECUTE FUNCTION seed_test_embedding()');
    };
    const install = () => {
      engine.executeRaw = async function <T>(this: BrainEngine, sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) {
        if (mode !== 'off' && isLookup(sql)) {
          if (mode === 'record') { recorded ??= { sql, params }; return raw.call(this, sql, params, opts) as Promise<T[]>; }
          const entered = performance.now();
          try {
            const rows = await raw.call(this, stalledSql(sql), params, opts) as T[];
            stallRuns.push({ ended: 'completed', ms: performance.now() - entered });
            return rows;
          } catch (err) {
            stallRuns.push({ ended: String((err as { code?: string }).code ?? (err as Error).name ?? 'error'), ms: performance.now() - entered });
            throw err;
          }
        }
        return raw.call(this, sql, params, opts) as Promise<T[]>;
      } as BrainEngine['executeRaw'];
    };
    const savedRow = async (id: unknown) => (await raw.call(engine, 'SELECT fact, entity_slug FROM facts WHERE id = $1', [id]))[0] as { fact: string; entity_slug: string } | undefined;
    try {
      await step(ctx.kind, record, `the near-duplicate query, rewritten to stall ${STALL_S} s and given no time bound, runs to completion`, async () => {
        await seedEmbeddings();
        install();
        // A different fact: the lookup stops at three matches, so each fact is saved at most three times.
        const FACT_B = 'Send the monthly digest on the first Monday.';
        await remember(rememberContext(ctx, [], true), { fact: FACT_B, entity: 'projects/digest-first-example', visibility: 'world', provenance: 'digest session one' });
        mode = 'record';
        const third = await remember(rememberContext(ctx, [], true), { fact: FACT_B, entity: 'projects/digest-second-example', visibility: 'world', provenance: 'digest session two' });
        mode = 'off';
        expectThat(third.status === 'inserted', `the digest remember returned ${show(third)}`);
        expectThat(!!recorded, 'the near-duplicate query was never issued, so there is nothing to stall');
        const entered = performance.now();
        const rows = await raw.call(engine, stalledSql(recorded!.sql), recorded!.params) as unknown[];
        const ms = performance.now() - entered;
        expectThat(Array.isArray(rows) && ms >= STALL_S * 1000 - 500, `the stalled query came back after ${Math.round(ms)} ms, expected about ${STALL_S * 1000} ms`);
        return `the stalled query completed after ${Math.round(ms)} ms with ${rows.length} row(s)`;
      }, { control: true });
      await step(ctx.kind, record, `with the near-duplicate lookup stalled ${STALL_S} s on the server, the third save is confirmed within ${BUDGET_MS / 1000} s and the stalled query is cancelled`, async () => {
        mode = 'stall';
        const notices: Array<{ code: string; why: string }> = [];
        const t0 = performance.now();
        const saved = await remember(rememberContext(ctx, notices, true), { fact: FACT, entity: 'projects/third-example', visibility: 'world', provenance: 'third session' });
        const ms = Math.round(performance.now() - t0);
        mode = 'off';
        expectThat(stallRuns.length > 0, `the near-duplicate lookup never ran, so nothing was stalled (remember returned ${show(saved)} in ${ms} ms, notices ${show(notices.map((n) => n.code))})`);
        const run = stallRuns[0]!;
        expectThat(saved.status === 'inserted', `the third remember returned ${show(saved)}`);
        const row = await savedRow(saved.id);
        expectThat(row?.fact === FACT && row.entity_slug === 'projects/third-example', `the saved row #${saved.id} reads ${show(row)}`);
        expectThat(run.ended === '57014' || run.ended === '55P03', `the stalled query ${run.ended === 'completed' ? `ran to completion after ${Math.round(run.ms)} ms` : `ended with ${run.ended}`} instead of being cancelled by the server (statement timeout 57014)`);
        expectThat(run.ms < STALL_S * 1000 - 1500, `the stalled query was cancelled only after ${Math.round(run.ms)} ms`);
        expectThat(ms <= BUDGET_MS, `the third remember took ${ms} ms with the lookup stalled ${STALL_S} s (limit ${BUDGET_MS} ms)`);
        const active = await raw.call(engine, `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND query LIKE '%pg_sleep%'`, []) as unknown[];
        expectThat(active.length === 0, `${active.length} stalled statement(s) still run on the server`);
        return `fact #${saved.id} confirmed in ${ms} ms; the stalled query was cancelled with ${run.ended} after ${Math.round(run.ms)} ms`;
      });
    } finally { engine.executeRaw = raw; }
  },
};

export const slotReadCheck: LandedFixCheck = {
  id: 'duplicate-check-drops-hints-when-slot-read-fails',
  title: 'A failed look-up of which facts a later fact replaced does not turn into a false "same fact saved elsewhere" hint',
  bug: 'When the read that finds a fact already replaced by a later one (an old employer) timed out, the duplicate check swallowed the error and offered the replaced fact as a current duplicate.',
  fix: {
    pr: 11626,
    fix_commit: 'c643da363d33c64b7406547ba1333bbf2f322c4d',
    pre_fix: '3e081cd2436f27fcab437e2b91920a3317115fe9 (the fix commit\'s parent, no revert)',
  },
  notCoveredOn: { rust: 'The Rust engine refuses raw SQL, and the slot-end reader returns its rows unchanged there (known issue 28), so the failing read is never issued.' },
  async run(ctx, record) {
    const engine = ctx.engine;
    const dup = await ctx.load<Mod>('src/core/facts/cross-entity-duplicate.ts');
    const OLD = 'Works at Acme Example as staff engineer.';
    const EXTRACTED_SOURCE = 'cli:extract-conversation-facts'; // the source name gbrain gives facts it extracts from a conversation
    const insert = async (entity: string, fact: string, extra: { dimension?: string; value?: string; validFrom?: string; source?: string } = {}) => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, trust_tier, dimension, value, value_hash, valid_from)
         VALUES ('default', $1, $2, 'fact', 'world', $6, 'owner', $3, $4, md5(lower($4)), $5) RETURNING id`,
        [entity, fact, extra.dimension ?? null, extra.value ?? null, extra.validFrom ?? null, extra.source ?? 'remember']);
      return Number(row!.id);
    };
    const lookup = (savedId: number, fact: string, entitySlug: string) => dup.findCrossEntityDuplicates(engine, { sourceId: 'default', savedId, fact, entitySlug, visibility: 'world', remote: false }) as Promise<Array<{ id: number; entitySlug: string | null; match: string }>>;
    let savedOld = 0, savedLive = 0;
    await step(ctx.kind, record, 'a current fact on one entity is reported when the same fact is saved on another', async () => {
      await insert('people/live-example', 'Keeps the weekly report in a single paragraph.');
      savedLive = await insert('people/other-live-example', 'Keeps the weekly report in a single paragraph.');
      const matches = await lookup(savedLive, 'Keeps the weekly report in a single paragraph.', 'people/other-live-example');
      expectThat(matches.length === 1 && matches[0]!.entitySlug === 'people/live-example', `the duplicate lookup returned ${show(matches)}`);
      return `reported ${show(matches)}`;
    }, { control: true });
    await step(ctx.kind, record, 'a fact a later fact replaced is not reported when the slot read works', async () => {
      await insert('people/slot-example', OLD, { dimension: 'employer', value: 'Acme Example', validFrom: '2024-01-01T00:00:00Z', source: `${EXTRACTED_SOURCE}:meetings/chat-a` });
      await insert('people/slot-example', 'Joined Globex Example as staff engineer.', { dimension: 'employer', value: 'Globex Example', validFrom: '2025-06-01T00:00:00Z', source: `${EXTRACTED_SOURCE}:meetings/chat-b` });
      savedOld = await insert('people/other-slot-example', OLD);
      const matches = await lookup(savedOld, OLD, 'people/other-slot-example');
      expectThat(matches.length === 0, `the replaced employer fact was reported as a current duplicate: ${show(matches)}`);
      return 'nothing reported';
    }, { control: true });
    await step(ctx.kind, record, 'when the slot read times out the lookup reports nothing instead of the replaced fact', async () => {
      const raw = engine.executeRaw;
      let slotReadFailed = false;
      engine.executeRaw = async function <T>(this: BrainEngine, sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) {
        if (sql.includes('WITH cand AS MATERIALIZED') && sql.includes('f.dimension IS NOT NULL')) {
          slotReadFailed = true;
          throw Object.assign(new Error('slot read timed out'), { code: '57014' });
        }
        return raw.call(this, sql, params, opts) as Promise<T[]>;
      } as BrainEngine['executeRaw'];
      try {
        const matches = await lookup(savedOld, OLD, 'people/other-slot-example');
        expectThat(slotReadFailed, 'the slot read was never issued, so the failure was never injected');
        expectThat(matches.length === 0, `with the slot read failing the lookup reported the replaced fact: ${show(matches)}`);
        return 'nothing reported';
      } finally { engine.executeRaw = raw; }
    });
  },
};

export const FACTS_CHECKS: LandedFixCheck[] = [restrictedFactOriginCheck, forgetRaceCheck, soloAudienceCheck, slowDuplicateCheck, slotReadCheck];

/**
 * Landed-fix checks for the context pack, the local Git exclude, serve teardown and checkout rebind (gbrain #11462,
 * #11457, #11459). Every check drives the gbrain CLI of the build under test against an on-disk brain of the chosen
 * engine, with invented text only and no model, embedding or network call.
 *
 * Words used below:
 *   context pack    `gbrain call context_pack`: the pages a coding agent is handed for the topics it names.
 *   source          a registered folder gbrain syncs; a managed source is one whose checkout gbrain owns (claimed and
 *                   activated through `gbrain sources writer`), so it stamps the checkout with an ownership marker.
 *   rebuild         the checkout directory is deleted and recreated at the same path (a rebuilt container or worktree),
 *                   which gives it a new inode, so the ownership stamp no longer identifies the directory.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliChildEnv, expectThat, step, type CheckContext, type CliBrain, type CliResult, type LandedFixCheck } from '../landed-fix-checks.ts';

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Eval Author', GIT_AUTHOR_EMAIL: 'eval@example.com', GIT_COMMITTER_NAME: 'Eval Author', GIT_COMMITTER_EMAIL: 'eval@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const git = (cwd: string, args: readonly string[]): string => execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8').trim();

/** The last lines of a CLI result, for failure text. Carries engine_capability_missing through so a refusal reads as NOT COVERED. */
const tail = (r: CliResult) => `exit ${r.code}: ${`${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-6).join(' | ').slice(0, 700)}`;

/** Run a CLI call that must exit 0; the thrown text names the call and carries its output. */
function mustRun(brain: CliBrain, what: string, args: readonly string[], o: { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): CliResult {
  const r = brain.run(args, o);
  expectThat(r.code === 0, `${what} failed, ${tail(r)}`);
  return r;
}

/** The JSON document a CLI call printed (everything from its first `{`). */
function jsonOf(r: CliResult, what: string): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  const at = r.stdout.indexOf('{');
  expectThat(at >= 0, `${what} printed no JSON, ${tail(r)}`);
  try { return JSON.parse(r.stdout.slice(at)); } catch (e) { throw new Error(`${what} printed unparsable JSON (${(e as Error).message}): ${r.stdout.slice(at, at + 200)}`); }
}

function initRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  commitFiles(dir, files, 'initial commit');
}

function commitFiles(dir: string, files: Record<string, string>, message: string): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', message]);
}

// ─── #11462 (a): context pack returns relevant pages for a topic name ───────────────────────────────────────────────

const TOPIC_PAGE = 'notes/quartzmint-ledger-design';
const BODY_PAGE = 'meetings/weekly-sync';
const OTHER_PAGE = 'notes/harborlight-rota';
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;

export const contextPackTopicCheck: LandedFixCheck = {
  id: 'context-pack-topic-fallback',
  title: 'A context pack for a topic or repo name returns the pages about it, not an empty pack',
  bug: 'Asking for a context pack with a repository or topic name that is not an exact page title, alias or slug returned no pages at all, so code and topic brains looked empty.',
  fix: {
    pr: 11462,
    fix_commit: '509054b0be1bd1e62d41df5076ad24e3c68595cb',
    pre_fix: 'd61ec4d5f38a1ef2f1f73a243514662a2dc92db0 (the fix commit\'s parent, no revert)',
  },
  cliOnly: true,
  async run(ctx, record) {
    const brain = await ctx.cliBrain();
    const pack = (entities: string[]) => {
      const out = jsonOf(mustRun(brain, `context_pack ${JSON.stringify(entities)}`, ['call', 'context_pack', JSON.stringify({ entities })]), 'context_pack');
      return (out.cards ?? []).map((c: { slug: string }) => c.slug) as string[];
    };
    const setup = await step(ctx.kind, record, 'three pages written, and a pack naming the exact slug returns that page', async () => {
      mustRun(brain, `put ${TOPIC_PAGE}`, ['put', TOPIC_PAGE], { input: page('Quartzmint Ledger Design Notes', 'The invoice reconciler runs nightly and Dana owns it.') });
      mustRun(brain, `put ${BODY_PAGE}`, ['put', BODY_PAGE], { input: page('Weekly sync', 'We agreed to retire the zephyrfield exporter before March.') });
      mustRun(brain, `put ${OTHER_PAGE}`, ['put', OTHER_PAGE], { input: page('Harborlight Rota', 'Who covers the pager on which night.') });
      const slugs = pack([TOPIC_PAGE]);
      expectThat(slugs.includes(TOPIC_PAGE), `the pack for the exact slug ${TOPIC_PAGE} returned ${JSON.stringify(slugs)}`);
      return `exact slug pack returned ${JSON.stringify(slugs)}`;
    }, { control: true });
    if (setup.status !== 'pass') return;
    await step(ctx.kind, record, 'a topic name matching the page title returns that page', async () => {
      const slugs = pack(['quartzmint ledger']);
      expectThat(slugs.includes(TOPIC_PAGE), `the pack for "quartzmint ledger" returned ${JSON.stringify(slugs)}, not ${TOPIC_PAGE}`);
      expectThat(!slugs.includes(OTHER_PAGE), `the pack for "quartzmint ledger" also returned the unrelated page ${OTHER_PAGE}: ${JSON.stringify(slugs)}`);
      return `returned ${JSON.stringify(slugs)}`;
    });
    await step(ctx.kind, record, 'a topic name found only in a page body returns that page', async () => {
      const slugs = pack(['zephyrfield']);
      expectThat(slugs.includes(BODY_PAGE), `the pack for "zephyrfield" returned ${JSON.stringify(slugs)}, not ${BODY_PAGE}`);
      return `returned ${JSON.stringify(slugs)}`;
    });
    await step(ctx.kind, record, 'a topic nothing mentions still returns an empty pack', async () => {
      const slugs = pack(['nonexistent gizmo']);
      expectThat(slugs.length === 0, `the pack for a topic no page mentions returned pages: ${JSON.stringify(slugs)}`);
    });
  },
};

// ─── #11462 (b): `sources attach` records .gbrain-source in the local git exclude ───────────────────────────────────

export const localExcludeCheck: LandedFixCheck = {
  id: 'sources-attach-local-git-exclude',
  title: '`gbrain sources attach` keeps its .gbrain-source file out of `git status` through the local exclude file',
  bug: 'Attaching a repository to a source left an untracked .gbrain-source file that showed up in `git status` and could be committed by accident.',
  fix: {
    pr: 11462,
    fix_commit: '509054b0be1bd1e62d41df5076ad24e3c68595cb',
    pre_fix: 'd61ec4d5f38a1ef2f1f73a243514662a2dc92db0 (the fix commit\'s parent, no revert)',
  },
  cliOnly: true,
  async run(ctx, record) {
    const brain = await ctx.cliBrain();
    const repo = join(ctx.home, 'attach-repo');
    const worktree = join(ctx.home, 'attach-worktree');
    const dirty = (dir: string) => git(dir, ['status', '--porcelain', '--untracked-files=all']);
    const setup = await step(ctx.kind, record, 'a clean repository with a subdirectory and a linked worktree', async () => {
      initRepo(repo, { 'README.md': '# demo\n', 'pkg/lib.ts': 'export const a = 1;\n' });
      git(repo, ['worktree', 'add', '-q', worktree, '-b', 'feature']);
      expectThat(dirty(repo) === '' && dirty(worktree) === '', `the fixtures are not clean: ${JSON.stringify([dirty(repo), dirty(worktree)])}`);
    }, { control: true });
    if (setup.status !== 'pass') return;
    await step(ctx.kind, record, 'attach at the repository root writes .gbrain-source and keeps it out of git status', async () => {
      mustRun(brain, 'sources attach', ['sources', 'attach', 'demo-src'], { cwd: repo });
      expectThat(readFileSync(join(repo, '.gbrain-source'), 'utf8').trim() === 'demo-src', 'attach did not write .gbrain-source naming the source');
      const status = dirty(repo);
      expectThat(status === '', `git status lists the attach file: ${JSON.stringify(status)}`);
      const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
      expectThat(/^\/?\.gbrain-source$/m.test(exclude), `.git/info/exclude does not name .gbrain-source: ${JSON.stringify(exclude.slice(-120))}`);
      expectThat(!existsSync(join(repo, '.gitignore')), 'attach created a tracked .gitignore instead of using the local exclude file');
    });
    await step(ctx.kind, record, 'attach from a subdirectory and from a linked worktree is ignored too', async () => {
      mustRun(brain, 'sources attach (subdirectory)', ['sources', 'attach', 'demo-sub'], { cwd: join(repo, 'pkg') });
      mustRun(brain, 'sources attach (worktree)', ['sources', 'attach', 'demo-wt'], { cwd: worktree });
      expectThat(existsSync(join(repo, 'pkg', '.gbrain-source')) && existsSync(join(worktree, '.gbrain-source')), 'attach did not write both .gbrain-source files');
      const status = JSON.stringify([dirty(repo), dirty(worktree)]);
      expectThat(status === '["",""]', `git status lists an attach file after a subdirectory or worktree attach: ${status}`);
    });
  },
};

// ─── #11457: archiving right after serve shuts down waits for the database lock ─────────────────────────────────────

const SERVE_FACT = 'Alpha gateway listens on port 8443';

/** Collects a child's output and lets a caller wait for a line, with a time limit. */
function lineReader(child: ChildProcess) {
  let buf = '';
  const waiters: Array<() => void> = [];
  child.stdout?.on('data', (d: Buffer) => { buf += d.toString('utf8'); for (const w of waiters.splice(0)) w(); });
  return async (needle: string, ms = 30_000): Promise<string> => {
    const end = Date.now() + ms;
    for (;;) {
      const nl = buf.split('\n').find((l) => l.includes(needle));
      if (nl) return nl;
      if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for a line containing ${needle}; got: ${buf.slice(-200)}`);
      await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 200); });
    }
  };
}

/** Spawn a gbrain CLI call without blocking this process (the serve child's stdin only closes when the event loop runs). */
function spawnCli(ctx: CheckContext, args: readonly string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [join(ctx.root, 'src/cli.ts'), ...args], { env: cliChildEnv(ctx.home, env), cwd: ctx.home, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
  child.stderr?.on('data', (d: Buffer) => { out += d.toString('utf8'); });
  const done = new Promise<{ code: number | null; out: string }>((resolve) => { child.on('close', (code) => resolve({ code, out })); });
  return { child, done, output: () => out };
}

export const serveTeardownCheck: LandedFixCheck = {
  id: 'serve-teardown-archive-waits',
  title: 'Conversation archiving started while the local server shuts down waits for it instead of failing with a busy database',
  bug: 'Running `gbrain transcripts archive run` right after an agent session ended, while its `gbrain serve` was still closing, failed with pglite_busy instead of waiting for the server to release the database.',
  fix: {
    pr: 11457,
    fix_commit: '60bcf1e389e95e8817e82afeca97db3b0fb8e9c5',
    pre_fix: '509054b0be1bd1e62d41df5076ad24e3c68595cb (the fix commit\'s parent, no revert)',
  },
  cliOnly: true,
  timeoutMs: 150_000,
  notCoveredOn: {
    postgres: 'the busy-database refusal is PGLite\'s file lock on the local data directory; a Postgres brain has no such lock, so the same steps pass on the pre-fix build and cannot show the fix',
    rust: 'the fix changes only the PGLite lock and serve teardown timing; the Rust engine opens its store through its own lock that this change does not touch, so the steps would not exercise the fixed code',
  },
  async run(ctx, record) {
    const brain = await ctx.cliBrain();
    const dataDir = String(brain.config.database_path ?? '');
    const lockDir = join(dataDir, '.gbrain-lock');
    const archiveArgs = ['transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json'];
    const serve = spawnCli(ctx, ['serve', '--surface', 'starter', '--advertise', 'verbs']);
    const read = lineReader(serve.child);
    const send = (msg: object) => serve.child.stdin?.write(`${JSON.stringify(msg)}\n`);
    try {
      const live = await step(ctx.kind, record, 'a live stdio serve answers a remember call and holds the database lock', async () => {
        expectThat(dataDir !== '', 'the PGLite brain config has no database_path');
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'landed-fix-check', version: '1' } } });
        await read('"id":1');
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'remember', arguments: { fact: SERVE_FACT, provenance: 'landed-fix-check' } } });
        const reply = await read('"id":2');
        expectThat(!/"isError":\s*true/.test(reply), `remember returned an error: ${reply.slice(0, 300)}`);
        expectThat(existsSync(lockDir), `the serve holds no lock directory at ${lockDir}`);
      }, { control: true });
      if (live.status !== 'pass') return;
      await step(ctx.kind, record, 'while serve stays open, an archive run with no wait is refused as busy', async () => {
        const arch = spawnCli(ctx, archiveArgs, { GBRAIN_SERVE_TEARDOWN_WAIT_MS: '300' });
        const r = await arch.done;
        expectThat(r.code !== 0 && /pglite_busy/.test(r.out), `an archive run against a live serve should be refused as pglite_busy, got exit ${r.code}: ${r.out.slice(-300)}`);
      }, { control: true });
      await step(ctx.kind, record, 'an archive run started while serve is open and serve closing 2 s later archives cleanly', async () => {
        const arch = spawnCli(ctx, archiveArgs);
        const serveExit = new Promise<number | null>((resolve) => { serve.child.on('close', (code) => resolve(code)); });
        // Cold Bun start takes about 0.7 s, so the archive run reaches the lock while serve still holds it.
        await new Promise((r) => setTimeout(r, 2_000));
        serve.child.stdin?.end();
        const [r, serveCode] = await Promise.all([arch.done, serveExit]);
        expectThat(serveCode === 0, `serve exited ${serveCode} instead of 0 after its input closed: ${serve.output().slice(-300)}`);
        expectThat(!/pglite_busy/.test(r.out), `the archive run hit a busy database while serve was closing: ${r.out.slice(-300)}`);
        expectThat(r.code === 0, `the archive run exited ${r.code}: ${r.out.slice(-300)}`);
        return `archive run exited 0 and serve exited ${serveCode}`;
      });
      await step(ctx.kind, record, 'the lock is released and the fact written through serve is readable', async () => {
        expectThat(!existsSync(lockDir), `the lock directory ${lockDir} is still there after serve and the archive run ended`);
        const out = mustRun(brain, 'recall 8443', ['recall', '8443', '--json']).stdout;
        expectThat(out.includes('8443'), `recall did not find the fact written through serve: ${out.slice(0, 200)}`);
      }, { control: true });
    } finally {
      if (serve.child.exitCode === null) serve.child.kill('SIGKILL');
    }
  },
};

// ─── #11459: sync rebinds a rebuilt local checkout ──────────────────────────────────────────────────────────────────

/** Rebuild a checkout the way a rebuilt container does: recreate the directory at the same path (new inode), dropping its ownership stamp, with one new commit. `keepStamp` leaves the ownership stamp in place. */
function rebuildCheckout(root: string, file: string, body: string, message: string, keepStamp = false): { before: number; after: number } {
  const before = Number(execFileSync('stat', ['-c', '%i', root]).toString().trim());
  const staging = `${root}.rebuild`;
  execFileSync('cp', ['-a', root, staging]);
  if (!keepStamp) execFileSync('rm', ['-f', join(staging, '.gbrain-owner.json')]);
  execFileSync('rm', ['-rf', root]);
  execFileSync('mv', [staging, root]);
  commitFiles(root, { [file]: body }, message);
  return { before, after: Number(execFileSync('stat', ['-c', '%i', root]).toString().trim()) };
}

/** Register `id` over `root` as a managed source: claimed checkout, persistence activated. The admin state is read fresh before each step. */
function manageSource(brain: CliBrain, id: string, root: string, strategy: 'code' | 'markdown'): void {
  mustRun(brain, `sources add ${id}`, ['sources', 'add', id, '--path', root]);
  if (strategy === 'code') mustRun(brain, `set-strategy ${id}`, ['sources', 'set-strategy', id, 'code']);
  const adminState = () => String(jsonOf(mustRun(brain, 'writer status', ['sources', 'writer', 'status', '--json']), 'writer status').admin_state);
  mustRun(brain, `writer claim ${id}`, ['sources', 'writer', 'claim', id, '--path', root, '--admin-intent', 'writer_claim', '--expected-state', adminState()]);
  const status = jsonOf(mustRun(brain, 'writer status', ['sources', 'writer', 'status', '--json']), 'writer status');
  if (status.enabled !== true) mustRun(brain, 'writer activate', ['sources', 'writer', 'activate', '--confirm-quiesced', '--admin-intent', 'writer_activate', '--expected-state', adminState()]);
}

const sync = (brain: CliBrain, id: string, extra: string[] = []) => brain.run(['sync', '--source', id, '--no-pull', '--no-embed', '--no-extract', ...extra], { timeoutMs: 120_000 });

export const checkoutRebindCheck: LandedFixCheck = {
  id: 'sync-rebinds-rebuilt-checkout',
  title: '`gbrain sync` rebinds a managed checkout that was rebuilt at the same path',
  bug: 'After a container or worktree rebuild recreated a managed source\'s checkout at the same path, every `gbrain sync` stopped with recovery_required (exit 16) and no way forward.',
  fix: {
    pr: 11459,
    fix_commit: '3e8ae6933ea231fd0168977e4188961a40936d4b',
    pre_fix: '60bcf1e389e95e8817e82afeca97db3b0fb8e9c5 (the fix commit\'s parent, no revert)',
  },
  cliOnly: true,
  timeoutMs: 240_000,
  async run(ctx, record) {
    const brain = await ctx.cliBrain();
    const work = join(ctx.home, 'work');
    const codeRoot = join(work, 'code-repo');
    const noteRoot = join(work, 'notes-repo');
    const setup = await step(ctx.kind, record, 'a managed code source and a managed notes source each sync once', async () => {
      mkdirSync(work, { recursive: true });
      initRepo(codeRoot, { 'src/index.ts': 'export const version = 1;\n' });
      initRepo(noteRoot, { 'notes/a.md': '# Alpha\n\nfirst version\n' });
      manageSource(brain, 'code-src', codeRoot, 'code');
      manageSource(brain, 'notes-src', noteRoot, 'markdown');
      for (const id of ['code-src', 'notes-src']) {
        const r = sync(brain, id);
        expectThat(r.code === 0, `the first sync of ${id} failed, ${tail(r)}`);
      }
      expectThat(existsSync(join(codeRoot, '.gbrain-owner.json')) && existsSync(join(noteRoot, '.gbrain-owner.json')), 'a managed checkout has no ownership stamp after its first sync');
    }, { control: true });
    if (setup.status !== 'pass') return;
    await step(ctx.kind, record, 'the read-only code checkout is rebuilt at the same path and the next sync rebinds it', async () => {
      const ino = rebuildCheckout(codeRoot, 'src/index.ts', 'export const version = 2;\n', 'version 2');
      expectThat(ino.before !== ino.after, `the rebuilt checkout kept inode ${ino.before}, so it is not a rebuild`);
      const r = sync(brain, 'code-src');
      expectThat(r.code === 0, `sync after the rebuild did not recover, ${tail(r)}`);
      expectThat(/synced|Synced/.test(r.stdout + r.stderr), `sync exited 0 but reported no synced entries: ${tail(r)}`);
      expectThat(existsSync(join(codeRoot, '.gbrain-owner.json')), 'sync did not re-stamp the rebuilt checkout');
      const again = sync(brain, 'code-src');
      expectThat(again.code === 0, `a second sync after the rebind failed, ${tail(again)}`);
    });
    await step(ctx.kind, record, 'the writable notes checkout is refused without --rebind-checkout (control for the flag step)', async () => {
      const ino = rebuildCheckout(noteRoot, 'notes/a.md', '# Alpha\n\nsecond version\n', 'second version', true);
      // The stamp is kept on purpose: only the directory identity changed, as when a backup is restored over the path.
      expectThat(ino.before !== ino.after, `the rebuilt notes checkout kept inode ${ino.before}`);
      const r = sync(brain, 'notes-src');
      expectThat(r.code !== 0, `a writable source must not rebind by itself, but sync exited 0: ${tail(r)}`);
    }, { control: true });
    await step(ctx.kind, record, 'sync --rebind-checkout re-stamps the writable notes checkout and syncs it', async () => {
      const r = sync(brain, 'notes-src', ['--rebind-checkout']);
      expectThat(r.code === 0, `sync --rebind-checkout did not recover, ${tail(r)}`);
      const again = sync(brain, 'notes-src');
      expectThat(again.code === 0, `a plain sync after the explicit rebind failed, ${tail(again)}`);
    });
  },
};

export const CONTEXT_AND_SERVE_CHECKS: LandedFixCheck[] = [contextPackTopicCheck, localExcludeCheck, serveTeardownCheck, checkoutRebindCheck];

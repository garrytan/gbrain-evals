/**
 * Landed-fix checks for gbrain pull requests #11440 (markdown fences), #11444 (backup verification of a detached-HEAD
 * worktree) and #11450 (skill resolver: composed skills and the gemini/muse harnesses). Invented text only; no model,
 * no embedding and no network call (the git remote in the #11444 check is a bare repository on local disk).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expectSame, expectThat, oneLine, show, step, type CheckContext, type CliResult, type LandedFixCheck } from '../landed-fix-checks.ts';

const out = (r: CliResult) => `exit ${r.code}; stdout: ${r.stdout.trim().slice(0, 300)}; stderr: ${r.stderr.trim().slice(0, 300)}`;

function jsonOf(r: CliResult, what: string): Record<string, any> {
  expectThat(r.code === 0, `${what} did not succeed: ${out(r)}`);
  const text = r.stdout.trim();
  const start = text.indexOf('{');
  expectThat(start >= 0, `${what} printed no JSON: ${out(r)}`);
  try { return JSON.parse(text.slice(start)); } catch (e) { throw new Error(`${what} printed unreadable JSON (${oneLine(e)}): ${out(r)}`); }
}

// ─── #11440: a body whose first H1-looking line is inside a nested code fence ──────────────────────────────────────────

const NESTED_FENCE_PAGE = [
  '---', 'type: note', '---', '',
  '````markdown', '```sh', '# Example command', '```', '````', '',
  '# Actual guide', '', 'Notes on the quokka feeding schedule.', '',
].join('\n');
// Both pages carry frontmatter without a title: a page with none gets a title from the importer's separate frontmatter inference, which is not what #11440 changed.
const TILDE_NESTED_PAGE = ['---', 'type: note', '---', '', '~~~~markdown', '````sh', '# Inner shell comment', '````', '~~~~', '', '# Outer guide title', '', 'Zebra crossing notes.', ''].join('\n');
const PLAIN_PAGE = ['---', 'type: note', '---', '', '# Plain heading', '', 'Walrus tusk notes.', ''].join('\n');

const NESTED_FENCE_TITLES: LandedFixCheck = {
  id: 'markdown-nested-fence-title',
  title: 'A page whose first heading-looking line sits inside a nested code fence still takes its real H1 as its title',
  bug: 'A shell comment such as "# Example command" inside a ``` block nested in a ```` block became the page title, so the page imported under the wrong title.',
  fix: {
    pr: 11440,
    fix_commit: '0b0608721b8d1242b63a86e812d67e78c07c3f1f',
    pre_fix: '143a41dc001fb588a636df2793263ae4be9d5af6 (the fix commit\'s parent; PR 11440 bundles ten fixes; the markdown fence hunk is the only one this check reads, and the parent runs it unchanged)',
  },
  // The page parse is engine-independent; the CLI import and read-back is the user-visible path on each engine.
  cliOnly: true,
  async run(ctx: CheckContext, record) {
    const md = await ctx.load<{ parseMarkdown(content: string, path: string): { title: string }; explicitMarkdownTitle(content: string): string }>('src/core/markdown.ts');
    const brain = await ctx.cliBrain();
    const dir = join(ctx.home, 'pages');
    mkdirSync(join(dir, 'notes'), { recursive: true });
    const pages = { 'plain-page': PLAIN_PAGE, 'nested-fence': NESTED_FENCE_PAGE, 'tilde-nested': TILDE_NESTED_PAGE };
    for (const [name, text] of Object.entries(pages)) writeFileSync(join(dir, 'notes', `${name}.md`), text);

    await step(ctx.kind, record, 'control: a plain page parses to its own H1', async () => {
      expectSame(md.parseMarkdown(PLAIN_PAGE, 'notes/plain-page.md').title, 'Plain heading', 'parseMarkdown title of the plain page');
    }, { control: true });

    await step(ctx.kind, record, 'parseMarkdown: nested fences hide the shell comments, the real H1 is the title', async () => {
      expectSame(md.parseMarkdown(NESTED_FENCE_PAGE, 'notes/nested-fence.md').title, 'Actual guide', 'title of the 4-backtick page');
      expectSame(md.explicitMarkdownTitle(NESTED_FENCE_PAGE), 'Actual guide', 'explicit title of the 4-backtick page');
      expectSame(md.parseMarkdown(TILDE_NESTED_PAGE, 'notes/tilde-nested.md').title, 'Outer guide title', 'title of the tilde-nested page');
    });

    const imp = await step(ctx.kind, record, 'control: gbrain import reads the three pages and the plain one carries its own title', async () => {
      const r = brain.run(['import', dir, '--no-embed'], { timeoutMs: 150_000 });
      expectThat(r.code === 0, `gbrain import failed: ${out(r)}`);
      const plain = jsonOf(brain.run(['get', 'notes/plain-page', '--json']), 'gbrain get notes/plain-page');
      expectSame(String(plain.title ?? plain.page?.title), 'Plain heading', 'imported title of the plain page');
    }, { control: true });
    if (imp.status !== 'pass') return;

    await step(ctx.kind, record, 'gbrain import: the nested-fence pages are stored under their real titles', async () => {
      const nested = jsonOf(brain.run(['get', 'notes/nested-fence', '--json']), 'gbrain get notes/nested-fence');
      expectSame(String(nested.title ?? nested.page?.title), 'Actual guide', 'stored title of the 4-backtick page');
      const tilde = jsonOf(brain.run(['get', 'notes/tilde-nested', '--json']), 'gbrain get notes/tilde-nested');
      expectSame(String(tilde.title ?? tilde.page?.title), 'Outer guide title', 'stored title of the tilde-nested page');
    });
  },
};

// ─── #11444: backup verification of a worktree that sits on a detached HEAD ────────────────────────────────────────────

type BackupVerdict = { state: string; detail?: string; verification?: { state?: string; local_commit?: string; remote_commit?: string } };
type AssessBackup = (root: string, kind: 'source_repo', id: string, now: Date, budget: { remaining: number; timeoutMs?: number }) => Promise<BackupVerdict>;

/**
 * Fixture git with an allowlisted environment: only PATH and a scratch HOME are passed on, so no inherited GIT_DIR,
 * GIT_WORK_TREE, GIT_INDEX_FILE or user/system git config can move the fixture's add, commit or push out of its
 * directory. Identity comes from -c, and the only transport allowed is a local file path.
 */
function fixtureGit(scratchHome: string) {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratchHome, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const flags = ['-c', 'user.name=Check', '-c', 'user.email=check@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];
  return (cwd: string, ...args: string[]): string => execFileSync('git', [...flags, '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
}

const DETACHED_WORKTREE_BACKUP: LandedFixCheck = {
  id: 'backup-detached-worktree',
  title: 'A source worktree on a detached HEAD whose commit is already pushed verifies as backed up, and an unpushed one does not',
  bug: 'Backup coverage asked git for the current branch name; on a detached-HEAD worktree that failed, so the repository was reported as unknown and never verified against its remote, even when every commit was pushed.',
  fix: {
    pr: 11444,
    fix_commit: '99493d498c640d12128ce664351d4d0e53e49a9b',
    pre_fix: '3278f93095c45e038f3cc14c3e215a3f11b74887 (the fix commit\'s parent; PR 11444 bundles ten fixes; the backup repository hunk is the only one this check reads, and the parent runs it unchanged)',
  },
  // assessBackupRepository is the function `gbrain doctor` and `gbrain backup status` call for every source repo; it reads git only, so the brain engine does not matter.
  cliOnly: true,
  async run(ctx: CheckContext, record) {
    const mod = await ctx.load<{ assessBackupRepository: AssessBackup }>('src/core/backup/repository.ts');
    const now = new Date('2026-12-01T12:00:00Z');
    const base = join(ctx.home, 'backup');
    const scratchHome = join(ctx.home, 'git-home');
    mkdirSync(scratchHome, { recursive: true });
    const git = fixtureGit(scratchHome);
    const remote = join(base, 'origin.git');
    const main = join(base, 'main');
    const detached = join(base, 'detached');
    mkdirSync(base, { recursive: true });
    git(base, 'init', '--bare', '-b', 'main', remote);
    git(base, 'init', '-b', 'main', main);
    writeFileSync(join(main, 'note.md'), '# Pangolin memo\n');
    git(main, 'add', '.');
    git(main, 'commit', '-m', 'first');
    git(main, 'remote', 'add', 'origin', remote);
    git(main, 'push', '-u', 'origin', 'main');
    git(main, 'worktree', 'add', '--detach', detached, 'HEAD');
    const head = git(detached, 'rev-parse', 'HEAD');
    const assess = (root: string) => mod.assessBackupRepository(root, 'source_repo', 'fixture', now, { remaining: 4, timeoutMs: 20_000 });

    await step(ctx.kind, record, 'control: the branch checkout verifies as backed up, and the second worktree really is detached', async () => {
      const v = await assess(main);
      expectThat(v.state === 'ok' && v.verification?.state === 'verified', `the branch checkout should verify as ok/verified, got ${show(v)}`);
      let branchName = '';
      try { branchName = git(detached, 'symbolic-ref', '--quiet', '--short', 'HEAD'); } catch { /* detached: no symbolic ref */ }
      expectSame(branchName, '', 'branch name of the detached worktree');
    }, { control: true });

    await step(ctx.kind, record, 'a detached-HEAD worktree on a pushed commit verifies as ok against origin', async () => {
      const v = await assess(detached);
      expectThat(v.state === 'ok', `detached worktree on a pushed commit: expected state ok, got ${show(v)}`);
      expectThat(v.verification?.state === 'verified' && v.verification.local_commit === head, `expected verification verified at ${head}, got ${show(v.verification)}`);
    });

    await step(ctx.kind, record, 'a detached-HEAD worktree with an unpushed commit is never certified as backed up', async () => {
      writeFileSync(join(detached, 'local-only.md'), '# Not pushed\n');
      git(detached, 'add', '.');
      git(detached, 'commit', '-m', 'local only');
      const v = await assess(detached);
      expectThat(v.state === 'unpushed', `detached worktree with an unpushed commit: expected state unpushed, got ${show(v)}`);
      expectThat(v.verification?.state === 'mismatch', `expected verification mismatch, got ${show(v.verification)}`);
    });
  },
};

// ─── #11450: composed skills and the gemini / muse harnesses in the skill resolver ─────────────────────────────────────

function writeSkill(root: string, id: string, description: string, composes = ''): void {
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(join(root, id, 'SKILL.md'), `---\nname: ${id}\ndescription: ${description}\n${composes}---\nRun ${id}.\n`);
}

const SKILL_RESOLVER_COMPOSED: LandedFixCheck = {
  id: 'skill-resolver-composed-and-harnesses',
  title: 'The skill resolver suggests a composed dependency alongside the matching skill, and accepts the gemini and muse harnesses',
  bug: 'A skill that declared `composes: helper-dep` never brought its required helper into the suggestions, and `--harness gemini` / `--harness muse` were refused as unknown harnesses.',
  fix: {
    pr: 11450,
    fix_commit: '8db241f31063be2f58f951191e03793f365f2459',
    pre_fix: 'c8c73aa13f4f11660b931eb7f8c9fca75d1020b8 (the fix commit\'s parent; the fix is the @gskills/core 1.0.0 -> 1.1.1 bump plus the harness help text and the OpenClaw and Pi adapter code; the bump is the behavior under test, so a revert of src/ alone cannot reproduce it and the parent is used)',
  },
  // `gbrain skills index|resolve` read skill files and GBRAIN_HOME only and need no brain connection: the engine does not matter here.
  // The CLI brain is only the runner's way to run the CLI under a throwaway GBRAIN_HOME.
  cliOnly: true,
  async run(ctx: CheckContext, record) {
    const brain = await ctx.cliBrain();
    const root = join(ctx.home, 'skills');
    for (let i = 1; i <= 3; i++) writeSkill(root, `task-${i}`, `Deploy task-${i}`, i === 1 ? 'composes:\n  - skill: helper-dep\n    mode: required\n' : '');
    writeSkill(root, 'helper-dep', 'Helper dependency');
    const plain = join(ctx.home, 'plain-skills');
    for (let i = 1; i <= 3; i++) writeSkill(plain, `task-${i}`, `Deploy task-${i}`);
    const resolve = (catalog: string, harness: string, topK: number) =>
      brain.run(['skills', 'resolve', '--catalog', catalog, '--text', 'deploy task', '--harness', harness, '--top-k', String(topK), '--top-gate', '0', '--json']);
    const ids = (doc: Record<string, any>) => (Array.isArray(doc.suggestions) ? doc.suggestions : []).map((s: { id: string; match_strength?: string }) => `${s.id}:${s.match_strength}`);

    await step(ctx.kind, record, 'control: a catalog with no composition builds and resolves a deploy turn', async () => {
      const b = brain.run(['skills', 'index', 'build', '--catalog', 'plain', '--dir', plain, '--harness', 'qm', '--json']);
      expectThat(b.code === 0, `index build (plain) failed: ${out(b)}`);
      const doc = jsonOf(resolve('plain', 'qm', 3), 'skills resolve (plain)');
      expectThat(ids(doc).some((s: string) => s.startsWith('task-')), `no task skill was suggested: ${show(ids(doc))}`);
    }, { control: true });

    await step(ctx.kind, record, 'a required composed dependency is suggested next to its parent skill', async () => {
      const b = brain.run(['skills', 'index', 'build', '--catalog', 'comp', '--dir', root, '--harness', 'qm', '--json']);
      expectThat(b.code === 0, `index build (comp) failed: ${out(b)}`);
      const doc = jsonOf(resolve('comp', 'qm', 3), 'skills resolve (comp)');
      expectThat(ids(doc).includes('helper-dep:composed'), `expected helper-dep:composed among the suggestions, got ${show(ids(doc))}`);
      expectThat(ids(doc).some((s: string) => s.startsWith('task-1:')), `the parent skill task-1 is missing: ${show(ids(doc))}`);
    });

    for (const harness of ['gemini', 'muse']) {
      await step(ctx.kind, record, `the ${harness} harness is accepted by index build and resolve (its own catalog)`, async () => {
        const catalog = `h-${harness}`;
        const b = brain.run(['skills', 'index', 'build', '--catalog', catalog, '--dir', plain, '--harness', harness, '--json']);
        expectThat(b.code === 0, `index build --harness ${harness} failed: ${out(b)}`);
        const doc = jsonOf(resolve(catalog, harness, 3), `skills resolve --harness ${harness}`);
        expectThat(ids(doc).some((s: string) => s.startsWith('task-')), `--harness ${harness} suggested no task skill: ${show(doc).slice(0, 300)}`);
      });
    }
  },
};

export const SYNC_AND_SKILLS_CHECKS: LandedFixCheck[] = [NESTED_FENCE_TITLES, DETACHED_WORKTREE_BACKUP, SKILL_RESOLVER_COMPOSED];
